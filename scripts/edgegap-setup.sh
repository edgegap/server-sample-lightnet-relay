#!/usr/bin/env bash
# Edgegap setup through the API (registry, app, version, matchmaker). Options: see edgegap-setup.mjs.
#   export EDGEGAP_API_TOKEN="token <your API token>"
#   ./scripts/edgegap-setup.sh
exec node "$(dirname "$0")/edgegap-setup.mjs" "$@"
