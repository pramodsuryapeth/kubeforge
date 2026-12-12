#!/usr/bin/env bash
# Prometheus Node Exporter native Linux installer: the official release from
# github.com/prometheus/node_exporter (sha256-verified), one systemd service
# (node-exporter.service) running as a locked system account, metrics on
# http://<vm>:<port>/metrics. Same conventions as NginxInstallation.sh.
set -Eeuo pipefail
IFS=$'\n\t'
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${1:-$SCRIPT_DIR/../config/node-exporter-config.example.json}"
LOG_DIR="${NODE_EXPORTER_AUTOMATION_LOG_DIR:-/var/log/node-exporter-automation}"
STATE_DIR="${NODE_EXPORTER_AUTOMATION_STATE_DIR:-/var/lib/node-exporter-automation}"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG=""; AUDIT=""; STATUS=""; STOP_MESSAGE=""; TMP=""
STARTED="$(date -Is)"
BIN=/usr/local/bin/node_exporter
SERVICE=node-exporter.service
UNIT="/etc/systemd/system/$SERVICE"
RUN_USER=node_exporter
fail(){ echo "ERROR: $*" >&2; exit 1; }
log(){ printf '[%s] %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }
audit(){ jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg event "$1" --arg detail "${2:-}" '{timestamp:$ts,event:$event,detail:$detail}' >> "$AUDIT"; }
status(){ jq -n --arg status "$1" --arg message "$2" --arg started "$STARTED" --arg updated "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{status:$status,message:$message,started_at:$started,updated_at:$updated}' > "$STATUS"; }
cleanup(){
  rc=$?
  [[ -n "$TMP" ]] && rm -rf -- "$TMP"
  if [[ -n "$STATUS" && -n "$AUDIT" ]]; then
    if (( rc == 0 )); then status completed "Node Exporter installation and validation completed."; audit run_completed success
    elif [[ -n "$STOP_MESSAGE" ]]; then status failed "$STOP_MESSAGE"; audit run_failed "$STOP_MESSAGE"
    else status failed "Installer failed with exit code $rc."; audit run_failed "exit=$rc"; fi
  fi
}
trap cleanup EXIT
[[ $EUID -eq 0 ]] || fail "Run with sudo: sudo $0 [config.json]"
[[ -f "$CONFIG" ]] || fail "Config file not found: $CONFIG"
[[ -r /etc/os-release ]] || fail "Cannot identify Linux distribution."
. /etc/os-release
command -v systemctl >/dev/null || fail "This script requires systemd."
PKG=""
for p in apt-get dnf yum zypper tdnf; do command -v "$p" >/dev/null && { PKG="$p"; break; }; done
pkg_install(){
  case "$PKG" in
    apt-get) apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    dnf) dnf install -y "$@" ;;
    yum) yum install -y "$@" ;;
    zypper) zypper --non-interactive install "$@" ;;
    tdnf) tdnf install -y "$@" ;;
    *) return 1 ;;
  esac
}
for tool in jq curl tar; do
  command -v "$tool" >/dev/null || pkg_install "$tool" || fail "$tool is required and could not be installed (package manager: ${PKG:-none})."
done
mkdir -p "$LOG_DIR" "$STATE_DIR"; chmod 750 "$LOG_DIR" "$STATE_DIR"
LOG="$LOG_DIR/node-exporter-$STAMP.log"; AUDIT="$LOG_DIR/node-exporter-$STAMP.jsonl"; STATUS="$STATE_DIR/status.json"
touch "$LOG" "$AUDIT"; chmod 640 "$LOG" "$AUDIT"
status running "Prechecks started."; audit run_started "config=$CONFIG"
log "OS: ${PRETTY_NAME:-$ID}; package manager: ${PKG:-none}"
audit platform_detected "${PRETTY_NAME:-$ID};${PKG:-none}"

jq -e '
  (.version|type=="string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and
  (.port|type=="number" and floor==. and .>=1 and .<=65535) and
  ((.storage_required_bytes // 0) >= 0) and
  ((.collectors_disable // [])|type=="array" and all(.[]; test("^[a-z_]{1,40}$")))
' "$CONFIG" >/dev/null || fail "Invalid config: version must look like 1.8.2, port 1-65535, collectors_disable a list of collector names."
VERSION="$(jq -r '.version' "$CONFIG")"; PORT="$(jq -r '.port' "$CONFIG")"
REMOTE="$(jq -r '.remote_access // false' "$CONFIG")"
TEXTFILE_DIR="$(jq -r '.textfile_dir // "/var/lib/node-exporter/textfile"' "$CONFIG")"
[[ "$TEXTFILE_DIR" == /* ]] || fail "textfile_dir must be an absolute path."
mapfile -t DISABLED < <(jq -r '.collectors_disable // [] | .[]' "$CONFIG")

EST="$(jq -r '.storage_required_bytes // 0' "$CONFIG")"
NEED=$(( (EST*120+99)/100 ))
FREE="$(df -PB1 /usr/local | awk 'NR==2{print $4}')"
[[ "$FREE" =~ ^[0-9]+$ ]] || fail "Unable to determine free storage."
log "Storage estimate: $EST bytes; required with 20% headroom: $NEED; available: $FREE."
audit storage_precheck "path=/usr/local;estimate=$EST;required=$NEED;available=$FREE"
(( FREE >= NEED )) || fail "Insufficient storage: estimate plus 20% headroom is required."

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l) ARCH=armv7 ;;
  *) fail "Unsupported CPU architecture: $(uname -m)" ;;
esac

if command -v ss >/dev/null && ss -H -ltn "sport = :$PORT" 2>/dev/null | grep . >/dev/null; then
  systemctl cat "$SERVICE" >/dev/null 2>&1 \
    || fail "KF_PORT_IN_USE: Port $PORT is already in use by another process. Choose a different Node Exporter port; nothing was installed."
fi

# A distro/other node_exporter is not ours: stop before changing anything.
OWNED_MARKER="$STATE_DIR/kubeforge-installed"
FOREIGN=""
for candidate in prometheus-node-exporter.service node_exporter.service; do
  systemctl cat "$candidate" >/dev/null 2>&1 && FOREIGN="$candidate"
done
if [[ -z "$FOREIGN" && ! -f "$OWNED_MARKER" ]]; then
  existing="$(command -v node_exporter prometheus-node-exporter 2>/dev/null | head -1 || true)"
  [[ -n "$existing" ]] && FOREIGN="$existing"
fi
if [[ -n "$FOREIGN" ]]; then
  STOP_MESSAGE="KF_ALREADY_INSTALLED: Node Exporter is already installed/present on this VM ($FOREIGN). KubeForge stopped before changing services or firewall rules. Use the existing exporter, or uninstall it first and re-run."
  log "$STOP_MESSAGE"; audit node_exporter_already_installed "$FOREIGN"
  fail "$STOP_MESSAGE"
fi

CURRENT=""
[[ -x "$BIN" ]] && CURRENT="$("$BIN" --version 2>&1 | sed -n 's/.*version \([0-9.]*\).*/\1/p' | head -1)"
if [[ "$CURRENT" == "$VERSION" ]]; then
  log "Node Exporter $VERSION already installed by KubeForge; reusing the binary."
  audit node_exporter_reused "$VERSION"
else
  TMP="$(mktemp -d)"
  NAME="node_exporter-$VERSION.linux-$ARCH"
  URL="https://github.com/prometheus/node_exporter/releases/download/v$VERSION"
  log "Downloading $NAME.tar.gz from github.com/prometheus/node_exporter."
  curl -fsSL --retry 3 --max-time 120 -o "$TMP/$NAME.tar.gz" "$URL/$NAME.tar.gz" \
    || fail "Download failed: $URL/$NAME.tar.gz. Check outbound HTTPS to github.com (cloud VMs in a private subnet need a NAT gateway)."
  curl -fsSL --retry 3 --max-time 60 -o "$TMP/sha256sums.txt" "$URL/sha256sums.txt" || fail "Checksum list download failed: $URL/sha256sums.txt"
  (cd "$TMP" && grep " $NAME.tar.gz\$" sha256sums.txt | sha256sum -c -) >/dev/null || fail "Checksum mismatch for $NAME.tar.gz; nothing was installed."
  audit artifact_verified "$NAME.tar.gz"
  tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP"
  install -m 0755 "$TMP/$NAME/node_exporter" "$BIN"
  audit node_exporter_installed "$VERSION;$ARCH"
fi
touch "$OWNED_MARKER"

if ! getent passwd "$RUN_USER" >/dev/null 2>&1; then
  # Home under a KubeForge-owned path so the uninstaller knows the account is ours.
  useradd --system --no-create-home --home-dir /var/lib/node-exporter --shell /usr/sbin/nologin "$RUN_USER" 2>/dev/null \
    || useradd --system --no-create-home --home-dir /var/lib/node-exporter --shell /sbin/nologin "$RUN_USER"
  audit service_account_created "$RUN_USER"
fi
mkdir -p "$TEXTFILE_DIR"; chown "$RUN_USER": "$TEXTFILE_DIR"; chmod 755 "$TEXTFILE_DIR"

ARGS="--web.listen-address=:$PORT --collector.textfile.directory=$TEXTFILE_DIR"
for c in "${DISABLED[@]}"; do ARGS="$ARGS --no-collector.$c"; done
cat > "$UNIT" <<EOF
[Unit]
Description=Prometheus Node Exporter (KubeForge)
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
ExecStart=$BIN $ARGS
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
[Install]
WantedBy=multi-user.target
EOF
audit systemd_unit_written "$SERVICE;port=$PORT"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
ok=false
for _ in $(seq 1 15); do
  # Capture first: with pipefail, curl | grep -q fails on SIGPIPE even when metrics are served.
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/metrics" 2>/dev/null || true)"
  if grep -q '^node_' <<<"$body"; then ok=true; break; fi
  sleep 1
done
[[ "$ok" == true ]] || fail "Node Exporter did not serve metrics on port $PORT: systemctl status $SERVICE; journalctl -u $SERVICE"

if [[ "$REMOTE" == true ]]; then
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --query-port="$PORT/tcp" >/dev/null 2>&1 || { firewall-cmd --permanent --add-port="$PORT/tcp"; firewall-cmd --reload; audit firewall_rule_added "firewalld:$PORT/tcp"; }
  elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
    ufw status | grep -E "^$PORT/tcp[[:space:]]" >/dev/null || { ufw allow "$PORT/tcp"; audit firewall_rule_added "ufw:$PORT/tcp"; }
  else log "No supported active firewall detected; leaving firewall unchanged."; audit firewall_skipped "inactive or unsupported"; fi
else audit firewall_skipped "remote_access=false"; fi
log "Node Exporter $VERSION serving http://<vm>:$PORT/metrics ($SERVICE)"
audit instance_ready "port=$PORT;service=$SERVICE"

# Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
CALLBACK="${BACKEND_STATUS_ENDPOINT:-}"; TOKEN="${API_TOKEN:-}"
if [[ -n "$CALLBACK" ]]; then
  BODY="$(jq -cn --arg status completed --arg version "$VERSION" --argjson port "$PORT" '{software:"node-exporter",status:$status,version:$version,port:$port}')"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' ${TOKEN:+-H "Authorization: Bearer $TOKEN"} -d "$BODY" "$CALLBACK" >/dev/null || log "Callback failed; local status retained."
fi
log "Installation completed."
echo "Logs: $LOG"; echo "Audit: $AUDIT"; echo "Status: $STATUS"
