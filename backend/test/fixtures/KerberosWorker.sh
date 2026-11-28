#!/usr/bin/env bash
# Test stand-in for the Kerberos worker script (the real one installs realmd/sssd with the package manager).
set -euo pipefail
BASE=/opt/kubeforge/kerberos
[[ -s "$BASE/config/worker-config.enc" ]] || { echo "ERROR: worker-config.enc missing"; exit 1; }
mkdir -p "$BASE"/status
echo '{"setup":"KERBEROS_WORKER","status":"READY_FOR_BACKEND_EXECUTION"}' > "$BASE/status/worker-setup-status.json"
echo "worker precheck ok"
