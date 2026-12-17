#!/usr/bin/env node
// Sets up the Edgegap side of the LightNet relay sample through the Edgegap API, no dashboard needed:
//   registry -> docker build -> short-lived credentials -> push -> app + version -> matchmaker (start + URL/token)
//
//   export EDGEGAP_API_TOKEN="token <your API token>"      # dashboard: User Settings > Tokens
//   node scripts/edgegap-setup.mjs
//
// Options:  --image <local image>    push this image instead of building relay-server/Dockerfile
//           --tag <version tag>      default: UTC YYYYMMDD-HHMM, used as image tag and app version name
//           --app <name>             default: lightnet-relay
//           --name <matchmaker name> default: lightnet-relay (reused when it already exists)
//           --only registry|matchmaker   run one half (default: both)
//           --no-matchmaker          relay only: registry, app and version, no matchmaker
//           --delete                 stop and delete the matchmaker instance
// Idempotent: reuses the registry, app, version and matchmaker. Needs Node 18+ and Docker.
// The matchmaker URL and token are printed only, never written to tracked files.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const utc = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
const { values: o } = parseArgs({
  options: {
    image: { type: "string", default: process.env.IMAGE },
    tag: { type: "string", default: process.env.EDGEGAP_TAG ?? utc },
    app: { type: "string", default: process.env.EDGEGAP_APP ?? "lightnet-relay" },
    name: { type: "string", default: process.env.EDGEGAP_NAME ?? "lightnet-relay" },
    only: { type: "string", default: "all" },
    "no-matchmaker": { type: "boolean", default: false },
    delete: { type: "boolean", default: false },
  },
});
if (!process.env.EDGEGAP_API_TOKEN) { console.error('Set EDGEGAP_API_TOKEN (the value starts with "token ").'); process.exit(1); }
let auth = process.env.EDGEGAP_API_TOKEN;
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`;

const API = process.env.EDGEGAP_API_URL ?? "https://api.edgegap.com";
const MMP = "/v3/managed-services/matchmaking/instances";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body, okStatuses = []) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) fail(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

async function registryAndVersion() {
  const reg = (await call("POST", "/v3/container-registry")).json;
  const host = reg.registry_host ?? "registry.edgegap.com";
  console.log(`Registry: ${host}/${reg.project}`);

  const icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await call("POST", "/v1/app", { name: o.app, is_active: true, image: icon }, [409]);
  console.log(`App: ${o.app}`);

  let image = o.image;
  if (!image) {
    image = `lightnet-relay:${o.tag}`;
    run("docker", ["build", "--platform", "linux/amd64", "-f", "relay-server/Dockerfile", "-t", image, "."], undefined, true, new URL("..", import.meta.url));
  }
  const cred = (await call("POST", "/v3/container-registry/short-lived-credentials", { label: "lightnet-relay-setup" })).json;
  const remote = `${host}/${reg.project}/${o.app}:${o.tag}`;
  try {
    run("docker", ["tag", image, remote]);
    for (let attempt = 1; ; attempt++) { // new credentials can take a few seconds to be accepted
      run("docker", ["login", host, "--username", cred.username, "--password-stdin"], cred.secret);
      if (run("docker", ["push", remote], undefined, attempt >= 4) === 0) break;
      await sleep(5000);
    }
  } finally {
    await call("DELETE", `/v3/container-registry/short-lived-credentials/${cred.id}`, undefined, [404]);
    spawnSync("docker", ["logout", host], { stdio: "ignore" });
  }

  // One port 7777 TCP/UDP (game), one 7778 WS with TLS upgrade (wss:// for browsers and encrypted play).
  const tagOnly = { docker_tag: o.tag, docker_image: `${reg.project}/${o.app}` };
  const upd = await call("PATCH", `/v1/app/${o.app}/version/${o.tag}`, tagOnly, [404]);
  if (upd.status === 404) {
    await call("POST", `/v1/app/${o.app}/version`, {
      name: o.tag, is_active: true, docker_repository: host, registry_profile: "Edgegap", ...tagOnly,
      req_cpu: 256, req_memory: 512, req_video: 0, max_duration: 30, envs: [],
      ports: [
        { port: 7777, protocol: "TCP/UDP", to_check: true, tls_upgrade: false, name: "relay" },
        { port: 7778, protocol: "WS", to_check: true, tls_upgrade: true, name: "relay-ws" },
      ],
    });
  }
  console.log(`Version: ${o.tag}`);
}

async function matchmaker() {
  const list = (await call("GET", `${MMP}?limit=100`)).json.data ?? [];
  let inst = list.find((i) => i.name === o.name);
  if (o.delete) {
    if (!inst) return console.log(`Matchmaker '${o.name}' not found`);
    if (inst.status !== "stopped") {
      await call("POST", `${MMP}/${inst.id}/stop`, undefined, [409]);
      for (let i = 0; i < 60; i++) {
        if ((await call("GET", `${MMP}/${inst.id}`)).json.status === "stopped") break;
        await sleep(5000);
      }
    }
    await call("DELETE", `${MMP}/${inst.id}`);
    return console.log(`Matchmaker '${o.name}' deleted`);
  }
  if (!inst) {
    const config = JSON.parse(await readFile(new URL("../matchmaker-config.json", import.meta.url), "utf8"));
    delete config.version; // the service version is set on the instance
    for (const p of Object.values(config.profiles)) { p.application.name = o.app; p.application.version = o.tag; }
    inst = (await call("POST", MMP, {
      name: o.name, description: "LightNet relay sample", config, tier: "free", location: null, service_version: "3.3.3",
    })).json;
    console.log(`Matchmaker '${o.name}' created`);
  } else console.log(`Matchmaker '${o.name}' reused`);
  if (inst.status !== "running") await call("POST", `${MMP}/${inst.id}/start`, undefined, [409]);
  let access = {};
  for (let i = 0; i < 60; i++) {
    access = (await call("GET", `${MMP}/${inst.id}/access`, undefined, [404, 409])).json;
    if (access.url && access.token) break;
    await sleep(5000);
  }
  if (!access.url) fail("The matchmaker did not start in time.");

  // The relay needs the matchmaker's URL and token to open backfills for late players.
  await call("PATCH", `/v1/app/${o.app}/version/${o.tag}`, {
    envs: [
      { key: "MATCHMAKER_URL", value: access.url, is_secret: false },
      { key: "MATCHMAKER_TOKEN", value: access.token, is_secret: true },
    ],
  });
  console.log(`Version ${o.tag}: MATCHMAKER_URL and MATCHMAKER_TOKEN set for backfill`);
  console.log(`\nMatchmaker URL:   ${access.url}`);
  console.log(`Matchmaker token: ${access.token}`);
  console.log("Put both in tanks/Assets/Tanks/Resources/TanksSettings.asset, or pass -matchmaker URL -matchmakerToken TOKEN -findMatch to the game.");
  console.log("Free-tier matchmakers run 3 hours; run this script again to start it again.");
}

function run(cmd, args, input, mustSucceed = true, cwd) {
  const r = spawnSync(cmd, args, { input, cwd, stdio: [input ? "pipe" : "inherit", "inherit", "inherit"] });
  if (r.status !== 0 && mustSucceed) fail(`${cmd} ${args[0]} failed`);
  return r.status;
}
function fail(msg) {
  throw new Error(msg); // thrown, so the `finally` that deletes the short-lived credentials still runs
}

try {
  if (o.delete) await matchmaker();
  else {
    if (o.only !== "matchmaker") await registryAndVersion();
    if (o.only !== "registry" && !o["no-matchmaker"]) await matchmaker();
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
