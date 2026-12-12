#!/usr/bin/env bash
# NGINX + EdgeCraft native Linux installer. No Python runtime required.
set -Eeuo pipefail
IFS=$'\n\t'
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${1:-$SCRIPT_DIR/../config/nginx-config.example.json}"
SITE_OVERRIDE="${2:-}"
LOG_DIR="${NGINX_AUTOMATION_LOG_DIR:-/var/log/nginx-automation}"
STATE_DIR="${NGINX_AUTOMATION_STATE_DIR:-/var/lib/nginx-automation}"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG=""; AUDIT=""; STATUS=""; STOP_MESSAGE=""
STARTED="$(date -Is)"
fail(){ echo "ERROR: $*" >&2; exit 1; }
log(){ printf '[%s] %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }
audit(){ jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg event "$1" --arg detail "${2:-}" '{timestamp:$ts,event:$event,detail:$detail}' >> "$AUDIT"; }
status(){ jq -n --arg status "$1" --arg message "$2" --arg started "$STARTED" --arg updated "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{status:$status,message:$message,started_at:$started,updated_at:$updated}' > "$STATUS"; }
cleanup(){
  rc=$?
  if [[ -n "$STATUS" && -n "$AUDIT" ]]; then
    if (( rc == 0 )); then status completed "NGINX installation and validation completed."; audit run_completed success
    elif [[ -n "$STOP_MESSAGE" ]]; then status failed "$STOP_MESSAGE"; audit run_failed "$STOP_MESSAGE"
    else status failed "Installer failed with exit code $rc."; audit run_failed "exit=$rc"; fi
  fi
}
trap cleanup EXIT
[[ $EUID -eq 0 ]] || fail "Run with sudo: sudo $0 [config.json] [website-folder]"
[[ -f "$CONFIG" ]] || fail "Config file not found: $CONFIG"
[[ -r /etc/os-release ]] || fail "Cannot identify Linux distribution."
. /etc/os-release
command -v systemctl >/dev/null || fail "This script requires systemd."
PKG=""
for p in apt-get dnf yum zypper pacman; do command -v "$p" >/dev/null && { PKG="$p"; break; }; done
[[ -n "$PKG" ]] || fail "Unsupported package manager. Supported: apt, dnf, yum, zypper, pacman."
# jq is the only JSON helper; install it from the OS repository if absent.
if ! command -v jq >/dev/null; then
  case "$PKG" in
    apt-get) apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y jq ;;
    dnf) dnf install -y jq ;;
    yum) yum install -y jq ;;
    zypper) zypper --non-interactive install jq ;;
    pacman) pacman -Sy --noconfirm jq ;;
  esac
fi
command -v jq >/dev/null || fail "jq is required to read JSON configuration."
jq -e '.instances | type=="array" and length>0' "$CONFIG" >/dev/null || fail "Config must contain a non-empty instances array."
mkdir -p "$LOG_DIR" "$STATE_DIR"; chmod 750 "$LOG_DIR" "$STATE_DIR"
LOG="$LOG_DIR/nginx-$STAMP.log"; AUDIT="$LOG_DIR/nginx-$STAMP.jsonl"; STATUS="$STATE_DIR/status.json"
touch "$LOG" "$AUDIT"; chmod 640 "$LOG" "$AUDIT"
status running "Prechecks started."; audit run_started "config=$CONFIG"
log "OS: ${PRETTY_NAME:-$ID}; package manager: $PKG"
audit platform_detected "${PRETTY_NAME:-$ID};$PKG"

# Validate configuration before installing or changing services.
jq -e '
  (.storage_required_bytes // 0) >= 0 and
  (.data_storage_required_bytes // 0) >= 0 and
  (.instances|length)>0 and
  ([.instances[].name] | length == (unique|length)) and
  ([.instances[].listen_port] | length == (unique|length)) and
  all(.instances[];
    (.name|test("^[A-Za-z0-9_-]{1,32}$")) and
    (.listen_port|type=="number" and floor==. and .>=1 and .<=65535) and
    (.web_root|type=="string" and startswith("/"))
  )
' "$CONFIG" >/dev/null || fail "Invalid config: check unique names/ports, names, ports and absolute web_root paths."
EST="$(jq -r '(.storage_required_bytes//0)+(.data_storage_required_bytes//0)' "$CONFIG")"
[[ "$EST" =~ ^[0-9]+$ ]] || fail "Storage estimates must be non-negative integers."
NEED=$(( (EST*120+99)/100 ))
CHECK_PATH="$(jq -r '.storage_check_path // "/"' "$CONFIG")"
[[ -d "$CHECK_PATH" ]] || fail "storage_check_path does not exist: $CHECK_PATH"
FREE="$(df -PB1 "$CHECK_PATH" | awk 'NR==2{print $4}')"
[[ "$FREE" =~ ^[0-9]+$ ]] || fail "Unable to determine free storage."
log "Backend/planning storage estimate: $EST bytes; required with 20% headroom: $NEED; available: $FREE."
audit storage_precheck "path=$CHECK_PATH;estimate=$EST;required=$NEED;available=$FREE"
(( FREE >= NEED )) || fail "Insufficient storage: estimate plus 20% headroom is required."

# Check every requested port BEFORE installing anything. A port failure after
# the package install left NGINX on the host, so the retry with a new port
# then stopped as "already installed" and the new port was never configured.
COUNT="$(jq '.instances|length' "$CONFIG")"
for ((i=0;i<COUNT;i++)); do
  P_NAME="$(jq -r ".instances[$i].name" "$CONFIG")"; P_PORT="$(jq -r ".instances[$i].listen_port" "$CONFIG")"
  if command -v ss >/dev/null && ss -H -ltn "sport = :$P_PORT" 2>/dev/null | grep . >/dev/null; then
    # The managed unit of this instance may own it (re-run); anything else is a conflict.
    systemctl cat "nginx-$P_NAME.service" >/dev/null 2>&1 \
      || fail "Port $P_PORT is already in use by another process. Choose a different port for instance $P_NAME; nothing was installed."
  fi
done

# NGINX installed by an earlier KubeForge run (marker, or the audit event from
# an older script version) is ours: reuse it and (re)configure the instances.
OWNED_MARKER="$STATE_DIR/kubeforge-installed-package"
owned_by_kubeforge() {
  [[ -f "$OWNED_MARKER" ]] && return 0
  grep -ls '"event":"nginx_installed"' "$LOG_DIR"/*.jsonl >/dev/null 2>&1
}
# The distro package starts its own nginx.service on port 80. It is not used by
# KubeForge (each instance has nginx-<name>.service), and it would hold port 80
# and make instance startup fail. Only touched when KubeForge installed NGINX.
quiet_distro_service() {
  if systemctl list-unit-files nginx.service >/dev/null 2>&1 && systemctl cat nginx.service >/dev/null 2>&1; then
    systemctl disable --now nginx.service >/dev/null 2>&1 || true
    log "Stopped and disabled the distro default nginx.service (KubeForge runs nginx-<instance>.service units)."
    audit distro_service_disabled nginx.service
  fi
}

# Install only if NGINX is absent.
NGINX="$(command -v nginx || true)"
if [[ -n "$NGINX" ]] && owned_by_kubeforge; then
  log "NGINX at $NGINX was installed by an earlier KubeForge run; reusing it."
  audit nginx_reused "$NGINX"
  touch "$OWNED_MARKER"
  quiet_distro_service
elif [[ -z "$NGINX" ]]; then
  log "Installing NGINX from the operating-system repository."
  case "$PKG" in
    apt-get) apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y nginx ;;
    dnf) dnf install -y nginx ;;
    yum) yum install -y nginx ;;
    zypper) zypper --non-interactive install nginx ;;
    pacman) pacman -Sy --noconfirm nginx ;;
  esac
  NGINX="$(command -v nginx || true)"
  [[ -n "$NGINX" ]] || fail "NGINX package installation did not provide nginx binary."
  audit nginx_installed "$("$NGINX" -v 2>&1)"
  touch "$OWNED_MARKER"
  quiet_distro_service
else
  # Do not take over a host that already has NGINX. Earlier versions only
  # skipped the package install and then failed later on a port bind, which
  # made KubeForge AI suggest changing the port instead of recognising that
  # the software was already present.
  STOP_MESSAGE="KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM at $NGINX. KubeForge stopped before changing ports, sites, services or firewall rules. Use the existing NGINX installation, or uninstall it first and re-run."
  log "$STOP_MESSAGE"
  audit nginx_already_installed "$NGINX"
  fail "$STOP_MESSAGE"
fi
if getent passwd www-data >/dev/null 2>&1; then WORKER=www-data
elif getent passwd nginx >/dev/null 2>&1; then WORKER=nginx
else WORKER=""; fi
[[ -n "$WORKER" ]] || fail "No www-data or nginx worker account exists."
MIME="/etc/nginx/mime.types"
[[ -f "$MIME" ]] || MIME="/usr/share/nginx/conf/mime.types"
[[ -f "$MIME" ]] || fail "Could not locate nginx mime.types."

SITE_SOURCE="$SITE_OVERRIDE"
if [[ -z "$SITE_SOURCE" ]]; then SITE_SOURCE="$(jq -r '.website_source_dir // empty' "$CONFIG")"; fi
if [[ -z "$SITE_SOURCE" ]]; then SITE_SOURCE="$SCRIPT_DIR/../website"
elif [[ "$SITE_SOURCE" != /* ]]; then SITE_SOURCE="$SCRIPT_DIR/../$SITE_SOURCE"; fi
[[ -d "$SITE_SOURCE" ]] || fail "Website directory not found: $SITE_SOURCE. Pass a folder containing index.html."
[[ -f "$SITE_SOURCE/index.html" ]] || fail "Website directory must contain index.html."
SITE_SOURCE="$(cd "$SITE_SOURCE" && pwd)"

COUNT="$(jq '.instances|length' "$CONFIG")"
for ((i=0;i<COUNT;i++)); do
  ITEM="$(jq -c ".instances[$i]" "$CONFIG")"
  NAME="$(jq -r '.name' <<<"$ITEM")"; PORT="$(jq -r '.listen_port' <<<"$ITEM")"
  ROOT="$(jq -r '.web_root' <<<"$ITEM")"; SERVER="$(jq -r '.server_name // "_"' <<<"$ITEM")"
  REMOTE="$(jq -r '.remote_access // false' <<<"$ITEM")"
  OVERWRITE="$(jq -r '.overwrite_website // false' <<<"$ITEM")"
  ENABLE_LINK="$(jq -r '.symlink.enabled // false' <<<"$ITEM")"
  SOURCE_LINK="$(jq -r '.symlink.source_path // empty' <<<"$ITEM")"
  DEST_LINK="$(jq -r '.symlink.link_path // empty' <<<"$ITEM")"
  SERVICE="nginx-$NAME.service"; PREFIX="/var/lib/nginx-instances/$NAME"
  CONF_DIR="/etc/nginx-instances/$NAME"; CONF="$CONF_DIR/nginx.conf"
  LOG_PATH="/var/log/nginx-instances/$NAME"; UNIT="/etc/systemd/system/$SERVICE"
  mkdir -p "$ROOT" "$PREFIX" "$CONF_DIR" "$LOG_PATH"; chmod 755 "$ROOT"; chmod 750 "$PREFIX" "$CONF_DIR" "$LOG_PATH"
  # Do not take over an occupied port unless this exact managed unit already owns it.
  if command -v ss >/dev/null && ss -H -ltn "sport = :$PORT" 2>/dev/null | grep . >/dev/null; then
    systemctl cat "$SERVICE" >/dev/null 2>&1 || fail "Port $PORT is already in use by another process."
  fi
  if [[ -f "$ROOT/index.html" && "$OVERWRITE" != true ]]; then
    log "Website already exists at $ROOT; preserving existing files."
    audit website_deploy_skipped "instance=$NAME;root=$ROOT"
  else
    if [[ "$OVERWRITE" != true ]] && find "$ROOT" -mindepth 1 -maxdepth 1 -print -quit | grep . >/dev/null; then
      fail "Web root $ROOT is non-empty but has no index.html. Set overwrite_website=true only after backing up/reviewing its contents."
    fi
    cp -a "$SITE_SOURCE/." "$ROOT/"
    log "Deployed website to $ROOT"; audit website_deployed "instance=$NAME;root=$ROOT"
  fi
  if [[ "$ENABLE_LINK" == true ]]; then
    [[ -n "$SOURCE_LINK" && -n "$DEST_LINK" ]] || fail "Both symlink source_path and link_path are required for $NAME."
    [[ -e "$SOURCE_LINK" ]] || fail "Symlink source does not exist: $SOURCE_LINK"
    mkdir -p "$(dirname "$DEST_LINK")"
    if [[ -L "$DEST_LINK" ]]; then
      [[ "$(readlink -f "$DEST_LINK")" == "$(readlink -f "$SOURCE_LINK")" ]] || fail "Symlink destination points elsewhere: $DEST_LINK"
      log "Correct symlink exists; skipping $DEST_LINK."
    elif [[ -e "$DEST_LINK" ]]; then fail "Symlink destination exists and is not a symlink: $DEST_LINK"
    else ln -s "$SOURCE_LINK" "$DEST_LINK"; audit symlink_created "$DEST_LINK -> $SOURCE_LINK"; fi
  fi
  if [[ ! -f "$CONF" ]]; then
    cat > "$CONF" <<EOF
user $WORKER;
worker_processes auto;
pid $PREFIX/nginx.pid;
error_log $LOG_PATH/error.log warn;
events { worker_connections 1024; }
http {
  include $MIME;
  default_type application/octet-stream;
  sendfile on;
  access_log $LOG_PATH/access.log;
  server {
    listen $PORT;
    server_name $SERVER;
    root "$ROOT";
    index index.html;
    location / { try_files \$uri \$uri/ =404; }
    location = /health { default_type text/plain; return 200 "ok\n"; }
  }
}
EOF
    audit nginx_config_created "instance=$NAME;port=$PORT;root=$ROOT"
  else log "Existing config $CONF preserved."; audit nginx_config_preserved "$CONF"; fi
  "$NGINX" -t -c "$CONF" -p "$PREFIX/"
  if [[ ! -f "$UNIT" ]]; then
    cat > "$UNIT" <<EOF
[Unit]
Description=NGINX website instance $NAME
After=network.target
[Service]
Type=simple
ExecStartPre=$NGINX -t -c $CONF -p $PREFIX/
ExecStart=$NGINX -g "daemon off;" -c $CONF -p $PREFIX/
ExecReload=$NGINX -s reload -c $CONF -p $PREFIX/
ExecStop=$NGINX -s quit -c $CONF -p $PREFIX/
Restart=on-failure
RestartSec=3
LimitNOFILE=65535
[Install]
WantedBy=multi-user.target
EOF
    audit systemd_unit_created "$SERVICE"
  else log "Existing unit $SERVICE preserved."; audit systemd_unit_preserved "$SERVICE"; fi
  systemctl daemon-reload
  systemctl enable --now "$SERVICE"
  systemctl is-active --quiet "$SERVICE" || fail "NGINX service did not become active: $SERVICE"
  # Firewall is opt-in and only modified if an already-active supported firewall exists.
  if [[ "$REMOTE" == true ]]; then
    if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
      firewall-cmd --query-port="$PORT/tcp" >/dev/null 2>&1 || { firewall-cmd --permanent --add-port="$PORT/tcp"; firewall-cmd --reload; audit firewall_rule_added "firewalld:$PORT/tcp"; }
    elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
      ufw status | grep -E "^$PORT/tcp[[:space:]]" >/dev/null || { ufw allow "$PORT/tcp"; audit firewall_rule_added "ufw:$PORT/tcp"; }
    else log "No supported active firewall detected; leaving firewall unchanged."; audit firewall_skipped "inactive or unsupported"; fi
  else audit firewall_skipped "remote_access=false"; fi
  # Local HTTP smoke test; do not mistake an unavailable curl binary for a failed install.
  if command -v curl >/dev/null; then
    curl --fail --silent --show-error --max-time 8 "http://127.0.0.1:$PORT/health" >/dev/null || fail "Health endpoint check failed for $NAME."
  else log "curl unavailable; HTTP smoke test skipped."; fi
  log "Instance $NAME active: http://localhost:$PORT"; audit instance_ready "name=$NAME;port=$PORT;service=$SERVICE"
done

# Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
CALLBACK="${NGINX_BACKEND_CALLBACK_URL:-${BACKEND_STATUS_ENDPOINT:-}}"; TOKEN="${NGINX_BACKEND_CALLBACK_TOKEN:-${API_TOKEN:-}}"
if [[ -n "$CALLBACK" ]] && command -v curl >/dev/null; then
  BODY="$(jq -cn --arg status completed --arg os "${PRETTY_NAME:-Linux}" --argjson count "$COUNT" '{software:"nginx",status:$status,platform:$os,instance_count:$count}')"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' ${TOKEN:+-H "Authorization: Bearer $TOKEN"} -d "$BODY" "$CALLBACK" >/dev/null || log "Callback failed; local status retained."
fi
log "Installation completed."
echo "Website: http://localhost:<configured-port>"
echo "Logs: $LOG"; echo "Audit: $AUDIT"; echo "Status: $STATUS"
