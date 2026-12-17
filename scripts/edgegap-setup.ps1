# Edgegap setup through the API (registry, app, version, matchmaker). Options: see edgegap-setup.mjs.
#   $env:EDGEGAP_API_TOKEN = "token <your API token>"
#   ./scripts/edgegap-setup.ps1
node (Join-Path $PSScriptRoot "edgegap-setup.mjs") @args
exit $LASTEXITCODE
