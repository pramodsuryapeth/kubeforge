#!/usr/bin/env bash
# Stand-in vendor script with the same contract as the real ones: $1 = decrypted JSON config, secrets via env named in the JSON.
set -euo pipefail
CFG="$1"
ROOT=/opt/kubeforge/testsoft
mkdir -p "$ROOT"/{logs,audit,status}
echo "[test-script] reading $CFG"
MODE="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["testsoft"]["mode"])' "$CFG")"
PWENV="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["testsoft"]["password_env"])' "$CFG")"
echo "[test-script] password env $PWENV is ${!PWENV:+set}"
echo "[test-script] leaking secret on purpose: ${!PWENV}"
echo "[test-script] host user=${KF_HOST_USER:-unset} host password leak: ${KF_HOST_PASSWORD:-unset}"
echo '{"step":"read-config","result":"ok","time":"2026-01-01T00:00:00Z"}' >> "$ROOT/audit/audit.jsonl"
MARK=/tmp/kf-e2e-marker-$MODE
if [[ ! -f "$MARK" ]]; then
  touch "$MARK"
  echo '{"step":"download","result":"failed","detail":"first attempt"}' >> "$ROOT/audit/audit.jsonl"
  case "$MODE" in
    transient) echo "ERROR: WildFly download failed. curl: (28) Connection timed out" >&2; exit 1 ;;
    disk)      echo "ERROR: Insufficient free space: need 644245094 bytes including 20% headroom." >&2; exit 1 ;;
    installed) echo "ERROR: KF_ALREADY_INSTALLED: Test software is already installed/present on this VM. KubeForge stopped before changing the host." >&2; exit 1 ;;
    manual)    echo "ERROR: Preflight failed: insufficient CPU: VM does not meet the minimum vCPU requirement." >&2; exit 1 ;;
    playbook)  echo "ERROR: rke2-server service failed to start." >&2; exit 1 ;;
  esac
fi
case "$MODE" in
  port)
    PORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["testsoft"]["port"])' "$CFG")"
    # The E2E harness creates this marker to simulate another process holding
    # the port. The change-port scenario avoids the port; the takeover scenario
    # removes the marker after the user-authorized stop.
    if [[ "$PORT" == "8085" && -f /tmp/kf-e2e-port-holder ]]; then
      echo "ERROR: Port $PORT is already in use by another process." >&2; exit 1
    fi
    ;;
esac
echo '{"step":"install","result":"ok"}' >> "$ROOT/audit/audit.jsonl"
echo '{"status":"completed"}' > "$ROOT/status/status.json"
echo "[test-script] done"
