#!/usr/bin/env bash
# Prometheus native Linux installer: the official release from
# github.com/prometheus/prometheus (sha256-verified), one systemd service
# (prometheus.service) running as a locked system account, web UI and API on
# http://<vm>:<port>/. Scrape targets live in a file_sd file
# (/etc/prometheus/targets/kubeforge.json), so targets can be changed later
# without touching prometheus.yml. Same conventions as NodeExporterInstallation.sh.
set -Eeuo pipefail
IFS=$'\n\t'
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${1:-$SCRIPT_DIR/../config/prometheus-config.example.json}"
LOG_DIR="${PROMETHEUS_AUTOMATION_LOG_DIR:-/var/log/prometheus-automation}"
STATE_DIR="${PROMETHEUS_AUTOMATION_STATE_DIR:-/var/lib/prometheus-automation}"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG=""; AUDIT=""; STATUS=""; STOP_MESSAGE=""; TMP=""
STARTED="$(date -Is)"
BIN=/usr/local/bin/prometheus
PROMTOOL=/usr/local/bin/promtool
SERVICE=prometheus.service
UNIT="/etc/systemd/system/$SERVICE"
UNIT_MARK="Description=Prometheus (KubeForge)"
CONF_DIR=/etc/prometheus
CONF="$CONF_DIR/prometheus.yml"
TARGETS_DIR="$CONF_DIR/targets"
RUN_USER=prometheus
fail(){ echo "ERROR: $*" >&2; exit 1; }
log(){ printf '[%s] %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }
audit(){ jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg event "$1" --arg detail "${2:-}" '{timestamp:$ts,event:$event,detail:$detail}' >> "$AUDIT"; }
status(){ jq -n --arg status "$1" --arg message "$2" --arg started "$STARTED" --arg updated "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{status:$status,message:$message,started_at:$started,updated_at:$updated}' > "$STATUS"; }
cleanup(){
  rc=$?
  [[ -n "$TMP" ]] && rm -rf -- "$TMP"
  if [[ -n "$STATUS" && -n "$AUDIT" ]]; then
    if (( rc == 0 )); then status completed "Prometheus installation and validation completed."; audit run_completed success
    elif [[ -n "$STOP_MESSAGE" ]]; then status failed "$STOP_MESSAGE"; audit run_failed "$STOP_MESSAGE"
    else status failed "Installer failed with exit code $rc."; audit run_failed "exit=$rc"; fi
  fi
}
trap cleanup EXIT
# Idempotency helpers: a re-run with the same config changes nothing on the machine.
skip(){ log "$1: already done; skipping ($2)"; audit "$1" "skipped $2"; }
# same_content A B: true when B exists with A's bytes. cmp is in diffutils, which minimal
# RHEL-family images lack, so fall back to sha256sum (coreutils, always present).
same_content(){
  [[ -f "$2" ]] || return 1
  if command -v cmp >/dev/null; then cmp -s "$1" "$2"; else [[ "$(sha256sum < "$1")" == "$(sha256sum < "$2")" ]]; fi
}
# Writes stdin to $1 only when the content differs. Returns 0 when it wrote, 1 when unchanged.
put_file(){ local p="$1" m="${2:-0644}" t; t="$(mktemp)"; cat > "$t"; if same_content "$t" "$p"; then rm -f "$t"; return 1; fi; install -D -m "$m" "$t" "$p"; rm -f "$t"; return 0; }
# True when the running service started before one of these files was written: an earlier run stopped between
# writing and restarting. Without this, a retry would see identical files and never apply them.
stale_service(){
  local svc="$1" started f; shift
  if [[ "$(systemctl show -p NeedDaemonReload "$svc" 2>/dev/null)" == *=yes ]]; then systemctl daemon-reload; return 0; fi
  started="$(systemctl show -p ActiveEnterTimestamp "$svc" 2>/dev/null | cut -d= -f2-)"; [[ -n "$started" ]] || return 1
  started="$(date -d "$started" +%s 2>/dev/null)" || return 1
  for f in "$@"; do if [[ -e "$f" ]] && (( $(stat -c %Y "$f") > started )); then return 0; fi; done
  return 1
}
# Sets owner and mode only when they differ (always returns 0; sets PERM_CHANGED=1 when it changed something).
ensure_perm(){ # ensure_perm <path> <user:group> <octal mode without leading 0>
  [[ "$(stat -c '%U:%G %a' "$1")" == "$2 $3" ]] && return 0
  chown "$2" "$1"; chmod "$3" "$1"; PERM_CHANGED=1
}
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
LOG="$LOG_DIR/prometheus-$STAMP.log"; AUDIT="$LOG_DIR/prometheus-$STAMP.jsonl"; STATUS="$STATE_DIR/status.json"
touch "$LOG" "$AUDIT"; chmod 640 "$LOG" "$AUDIT"
status running "Prechecks started."; audit run_started "config=$CONFIG"
log "OS: ${PRETTY_NAME:-$ID}; package manager: ${PKG:-none}"
audit platform_detected "${PRETTY_NAME:-$ID};${PKG:-none}"

# Validate configuration before installing or changing anything.
jq -e '
  (.version|type=="string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and
  (.port|type=="number" and floor==. and .>=1 and .<=65535) and
  ((.storage_required_bytes // 0) >= 0) and
  ((.data_dir // "/var/lib/prometheus")|type=="string" and startswith("/")) and
  ((.retention // "15d")|type=="string" and test("^[0-9]{1,5}(h|d|w|y)$")) and
  ((.scrape_interval // "15s")|type=="string" and test("^[0-9]{1,4}(s|m)$")) and
  ((.targets // [])|type=="array" and all(.[];
     type=="object" and
     (.job|type=="string" and test("^[A-Za-z0-9_-]{1,40}$")) and
     (.targets|type=="array" and length>0 and all(.[]; type=="string" and test("^([A-Za-z0-9._-]{1,253}|\\[[0-9A-Fa-f:]{2,45}\\]):[0-9]{1,5}$"))))) and
  ([(.targets // [])[].job] | length == (unique|length)) and
  ([(.targets // [])[].job] | index("prometheus") == null)
' "$CONFIG" >/dev/null || fail "Invalid config: version like 3.13.7, port 1-65535, absolute data_dir, retention like 15d, scrape_interval like 15s, and targets as unique jobs (not \"prometheus\") of host:port entries."
VERSION="$(jq -r '.version' "$CONFIG")"; PORT="$(jq -r '.port' "$CONFIG")"
REMOTE="$(jq -r '.remote_access // false' "$CONFIG")"
DATA_DIR="$(jq -r '.data_dir // "/var/lib/prometheus"' "$CONFIG")"
RETENTION="$(jq -r '.retention // "15d"' "$CONFIG")"
INTERVAL="$(jq -r '.scrape_interval // "15s"' "$CONFIG")"

EST="$(jq -r '.storage_required_bytes // 0' "$CONFIG")"
NEED=$(( (EST*120+99)/100 ))
PROBE="$DATA_DIR"; while [[ ! -d "$PROBE" && "$PROBE" != / ]]; do PROBE="$(dirname "$PROBE")"; done
FREE="$(df -PB1 "$PROBE" | awk 'NR==2{print $4}')"
[[ "$FREE" =~ ^[0-9]+$ ]] || fail "Unable to determine free storage."
log "Storage estimate: $EST bytes; required with 20% headroom: $NEED; available at $PROBE: $FREE."
audit storage_precheck "path=$PROBE;estimate=$EST;required=$NEED;available=$FREE"
(( FREE >= NEED )) || fail "Insufficient storage for $DATA_DIR: estimate plus 20% headroom is required."

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l) ARCH=armv7 ;;
  *) fail "Unsupported CPU architecture: $(uname -m)" ;;
esac

# A Prometheus that KubeForge did not install is not ours: stop before changing anything.
OWNED_MARKER="$STATE_DIR/kubeforge-installed"
ours_unit(){ [[ -f "$UNIT" ]] && grep -qxF "$UNIT_MARK" "$UNIT"; }
FOREIGN=""
if systemctl cat "$SERVICE" >/dev/null 2>&1 && ! ours_unit; then FOREIGN="$SERVICE"; fi
for candidate in prometheus-server.service prometheus2.service; do
  systemctl cat "$candidate" >/dev/null 2>&1 && FOREIGN="$candidate"
done
if [[ -z "$FOREIGN" && ! -f "$OWNED_MARKER" ]]; then
  existing="$(command -v prometheus 2>/dev/null || true)"
  [[ -n "$existing" ]] && FOREIGN="$existing"
  [[ -z "$FOREIGN" && -f "$CONF" ]] && FOREIGN="$CONF"
fi
if [[ -n "$FOREIGN" ]]; then
  STOP_MESSAGE="KF_ALREADY_INSTALLED: Prometheus is already installed/present on this VM ($FOREIGN). KubeForge stopped before changing services, config or firewall rules. Use the existing Prometheus, or uninstall it first and re-run."
  log "$STOP_MESSAGE"; audit prometheus_already_installed "$FOREIGN"
  fail "$STOP_MESSAGE"
fi

# Port check before anything is installed (a late failure turns a retry into "already installed").
if command -v ss >/dev/null && ss -H -ltn "sport = :$PORT" 2>/dev/null | grep . >/dev/null; then
  holder="$(ss -H -ltnp "sport = :$PORT" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 || true)"
  if ! { [[ -n "$holder" ]] && grep -q "$SERVICE" "/proc/$holder/cgroup" 2>/dev/null; }; then
    fail "KF_PORT_IN_USE: Port $PORT is already in use by another process. Choose a different Prometheus port; nothing was installed."
  fi
fi

CURRENT=""
BIN_CHANGED=0
[[ -x "$BIN" ]] && CURRENT="$("$BIN" --version 2>&1 | sed -n 's/.*version \([0-9.]*\).*/\1/p' | head -1)"
if [[ "$CURRENT" == "$VERSION" && -x "$PROMTOOL" ]]; then
  log "Prometheus $VERSION already installed by KubeForge; reusing the binaries."
  audit prometheus_reused "$VERSION"
  skip binary_install "prometheus $VERSION already installed"
else
  BIN_CHANGED=1
  TMP="$(mktemp -d)"
  NAME="prometheus-$VERSION.linux-$ARCH"
  URL="https://github.com/prometheus/prometheus/releases/download/v$VERSION"
  log "Downloading $NAME.tar.gz from github.com/prometheus/prometheus."
  curl -fsSL --retry 3 --max-time 600 -o "$TMP/$NAME.tar.gz" "$URL/$NAME.tar.gz" \
    || fail "Download failed: $URL/$NAME.tar.gz. Check the version exists and outbound HTTPS to github.com (cloud VMs in a private subnet need a NAT gateway)."
  curl -fsSL --retry 3 --max-time 60 -o "$TMP/sha256sums.txt" "$URL/sha256sums.txt" || fail "Checksum list download failed: $URL/sha256sums.txt"
  (cd "$TMP" && grep " $NAME.tar.gz\$" sha256sums.txt | sha256sum -c -) >/dev/null || fail "Checksum mismatch for $NAME.tar.gz; nothing was installed."
  audit artifact_verified "$NAME.tar.gz"
  tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP"
  install -m 0755 "$TMP/$NAME/prometheus" "$BIN"
  install -m 0755 "$TMP/$NAME/promtool" "$PROMTOOL"
  audit prometheus_installed "$VERSION;$ARCH"
  if [[ -n "$CURRENT" ]]; then log "Upgraded Prometheus $CURRENT -> $VERSION."; fi
fi
# touch only when missing: rewriting its mtime on every run is a needless change.
[[ -f "$OWNED_MARKER" ]] || touch "$OWNED_MARKER"

if ! getent passwd "$RUN_USER" >/dev/null 2>&1; then
  # Home under a KubeForge-owned path so the uninstaller knows the account is ours.
  useradd --system --no-create-home --home-dir /var/lib/prometheus --shell /usr/sbin/nologin "$RUN_USER" 2>/dev/null \
    || useradd --system --no-create-home --home-dir /var/lib/prometheus --shell /sbin/nologin "$RUN_USER"
  audit service_account_created "$RUN_USER"
else
  skip service_account "$RUN_USER exists"
fi
PERM_CHANGED=0
for d in "$DATA_DIR" "$TARGETS_DIR"; do [[ -d "$d" ]] || { mkdir -p "$d"; PERM_CHANGED=1; }; done
RUN_GROUP="$(id -gn "$RUN_USER")"
ensure_perm "$DATA_DIR" "$RUN_USER:$RUN_GROUP" 750
# Data kept by an uninstall (without --purge-data) may belong to an older, deleted
# account with another uid: re-own it, or Prometheus cannot open its TSDB.
if [[ -n "$(find "$DATA_DIR" -mindepth 1 \( ! -user "$RUN_USER" -o ! -group "$RUN_USER" \) -print -quit 2>/dev/null)" ]]; then
  chown -R "$RUN_USER": "$DATA_DIR"; audit data_reowned "$DATA_DIR"; PERM_CHANGED=1
fi
ensure_perm "$CONF_DIR" "root:$RUN_USER" 750
ensure_perm "$TARGETS_DIR" "root:$RUN_USER" 750
if (( PERM_CHANGED )); then audit directories_prepared "$DATA_DIR;$CONF_DIR;$TARGETS_DIR"; else skip directories "owners and modes already correct"; fi

# Targets: one file_sd entry per job. Prometheus re-reads this file on its own.
# Both files are rendered to temp files in their own directory and compared: only a
# changed file is moved into place (rename keeps the file_sd watcher from seeing a
# half-written file), so a re-run leaves them, and their mtimes, untouched.
TARGETS_JSON="$(jq '[(.targets // [])[] | {targets: .targets, labels: {job: .job}}]' "$CONFIG")"
NEW_CONF="$(mktemp "$CONF_DIR/.prometheus.yml.XXXXXX")"
NEW_TARGETS="$(mktemp "$TARGETS_DIR/.kubeforge.json.XXXXXX")"
printf '%s\n' "$TARGETS_JSON" > "$NEW_TARGETS"
cat > "$NEW_CONF" <<EOF
# Managed by KubeForge (PrometheusInstallation.sh). Re-running the installer
# rewrites this file; add scrape targets in $TARGETS_DIR/*.json instead.
global:
  scrape_interval: $INTERVAL
  evaluation_interval: $INTERVAL
scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['127.0.0.1:$PORT']
  - job_name: kubeforge-targets
    file_sd_configs:
      - files: ['$TARGETS_DIR/*.json']
EOF
CONF_CHANGED=0; TARGETS_CHANGED=0
if same_content "$NEW_CONF" "$CONF"; then
  rm -f -- "$NEW_CONF"
else
  "$PROMTOOL" check config "$NEW_CONF" >>"$LOG" 2>&1 || { rm -f -- "$NEW_CONF" "$NEW_TARGETS"; fail "promtool rejected the generated configuration; see $LOG."; }
  CONF_CHANGED=1
fi
if same_content "$NEW_TARGETS" "$TARGETS_DIR/kubeforge.json"; then
  rm -f -- "$NEW_TARGETS"
else
  # Owner and mode before the rename: file_sd reads the file the moment it appears.
  chown root:"$RUN_USER" "$NEW_TARGETS"; chmod 640 "$NEW_TARGETS"
  mv -f -- "$NEW_TARGETS" "$TARGETS_DIR/kubeforge.json"; TARGETS_CHANGED=1
fi
if (( CONF_CHANGED )); then
  if [[ -f "$CONF" ]]; then cp -p -- "$CONF" "$CONF.bak-$STAMP"; fi
  chown root:"$RUN_USER" "$NEW_CONF"; chmod 640 "$NEW_CONF"
  mv -f -- "$NEW_CONF" "$CONF"
fi
PERM_CHANGED=0
ensure_perm "$CONF" "root:$RUN_USER" 640
ensure_perm "$TARGETS_DIR/kubeforge.json" "root:$RUN_USER" 640
if (( CONF_CHANGED || TARGETS_CHANGED || PERM_CHANGED )); then
  audit config_written "$CONF;jobs=$(jq -r '[(.targets // [])[].job]|join(",")' "$CONFIG")"
else
  skip config "$CONF and $TARGETS_DIR/kubeforge.json unchanged"
fi

if [[ "$REMOTE" == true ]]; then LISTEN=":$PORT"; else LISTEN="127.0.0.1:$PORT"; fi
UNIT_CHANGED=0
if put_file "$UNIT" 0644 <<EOF; then UNIT_CHANGED=1; fi
[Unit]
$UNIT_MARK
Documentation=https://prometheus.io/docs/
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
ExecStart=$BIN --config.file=$CONF --storage.tsdb.path=$DATA_DIR --storage.tsdb.retention.time=$RETENTION --web.listen-address=$LISTEN
ExecReload=/bin/kill -HUP \$MAINPID
Restart=on-failure
RestartSec=5
LimitNOFILE=65535
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=read-only
[Install]
WantedBy=multi-user.target
EOF
if (( UNIT_CHANGED )); then
  audit systemd_unit_written "$SERVICE;listen=$LISTEN;retention=$RETENTION"
  systemctl daemon-reload
else
  skip systemd_unit "$UNIT unchanged"
fi
if systemctl is-enabled --quiet "$SERVICE" 2>/dev/null; then skip service_enable "$SERVICE enabled"; else systemctl enable "$SERVICE" >/dev/null 2>&1; fi
# Restart only for a new binary, unit or prometheus.yml. A targets-only change needs
# none: file_sd re-reads kubeforge.json on its own.
if (( BIN_CHANGED || UNIT_CHANGED || CONF_CHANGED )) || stale_service "$SERVICE" "$BIN" "$CONF" "$UNIT"; then
  systemctl restart "$SERVICE"; audit service_restarted "$SERVICE"
elif ! systemctl is-active --quiet "$SERVICE"; then
  systemctl start "$SERVICE"; audit service_started "$SERVICE"
else
  skip service_restart "$SERVICE running with unchanged binary, unit and config"
fi
ok=false
for _ in $(seq 1 60); do
  # Capture first: with pipefail, curl | grep -q can fail on SIGPIPE.
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/-/ready" 2>/dev/null || true)"
  if grep -qi 'ready' <<<"$body"; then ok=true; break; fi
  sleep 1
done
[[ "$ok" == true ]] || fail "Prometheus did not become ready on port $PORT: systemctl status $SERVICE; journalctl -u $SERVICE"

if [[ "$REMOTE" == true ]]; then
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    if firewall-cmd --query-port="$PORT/tcp" >/dev/null 2>&1; then skip firewall "firewalld:$PORT/tcp open"
    else firewall-cmd --permanent --add-port="$PORT/tcp"; firewall-cmd --reload; audit firewall_rule_added "firewalld:$PORT/tcp"; fi
  elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
    if ufw status | grep -E "^$PORT/tcp[[:space:]]" >/dev/null; then skip firewall "ufw:$PORT/tcp allowed"
    else ufw allow "$PORT/tcp"; audit firewall_rule_added "ufw:$PORT/tcp"; fi
  else log "No supported active firewall detected; leaving firewall unchanged."; audit firewall_skipped "inactive or unsupported"; fi
else audit firewall_skipped "remote_access=false"; fi
log "Prometheus $VERSION ready at http://<vm>:$PORT/ ($SERVICE, listen $LISTEN, retention $RETENTION)"
audit instance_ready "port=$PORT;service=$SERVICE"

# Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
CALLBACK="${BACKEND_STATUS_ENDPOINT:-}"; TOKEN="${API_TOKEN:-}"
if [[ -n "$CALLBACK" ]]; then
  BODY="$(jq -cn --arg status completed --arg version "$VERSION" --argjson port "$PORT" '{software:"prometheus",status:$status,version:$version,port:$port}')"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' ${TOKEN:+-H "Authorization: Bearer $TOKEN"} -d "$BODY" "$CALLBACK" >/dev/null || log "Callback failed; local status retained."
fi
log "Installation completed."
echo "Logs: $LOG"; echo "Audit: $AUDIT"; echo "Status: $STATUS"
