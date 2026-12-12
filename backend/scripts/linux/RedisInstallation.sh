#!/usr/bin/env bash
# Redis native Linux installer: Redis from the OS repository, one systemd
# service per instance (redis-<name>.service) with its own config, data
# directory and port. Same layout and conventions as NginxInstallation.sh.
set -Eeuo pipefail
IFS=$'\n\t'
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${1:-$SCRIPT_DIR/../config/redis-config.example.json}"
LOG_DIR="${REDIS_AUTOMATION_LOG_DIR:-/var/log/redis-automation}"
STATE_DIR="${REDIS_AUTOMATION_STATE_DIR:-/var/lib/redis-automation}"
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
    if (( rc == 0 )); then status completed "Redis installation and validation completed."; audit run_completed success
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
[[ -n "$PKG" ]] || fail "Unsupported package manager. Supported: apt, dnf, yum, zypper, tdnf."
pkg_install(){
  case "$PKG" in
    apt-get) apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    dnf) dnf install -y "$@" ;;
    yum) yum install -y "$@" ;;
    zypper) zypper --non-interactive install "$@" ;;
    tdnf) tdnf install -y "$@" ;;
  esac
}
# jq is the only JSON helper; install it from the OS repository if absent.
command -v jq >/dev/null || pkg_install jq
command -v jq >/dev/null || fail "jq is required to read JSON configuration."
mkdir -p "$LOG_DIR" "$STATE_DIR"; chmod 750 "$LOG_DIR" "$STATE_DIR"
LOG="$LOG_DIR/redis-$STAMP.log"; AUDIT="$LOG_DIR/redis-$STAMP.jsonl"; STATUS="$STATE_DIR/status.json"
touch "$LOG" "$AUDIT"; chmod 640 "$LOG" "$AUDIT"
status running "Prechecks started."; audit run_started "config=$CONFIG"
log "OS: ${PRETTY_NAME:-$ID}; package manager: $PKG"
audit platform_detected "${PRETTY_NAME:-$ID};$PKG"

# Validate configuration before installing or changing services.
jq -e '
  (.storage_required_bytes // 0) >= 0 and
  (.instances|type=="array" and length>0) and
  ([.instances[].name] | length == (unique|length)) and
  ([.instances[].port] | length == (unique|length)) and
  all(.instances[];
    (.name|test("^[A-Za-z0-9_-]{1,32}$")) and
    (.port|type=="number" and floor==. and .>=1024 and .<=65535) and
    ((.maxmemory_mb // 0)|type=="number" and .>=0) and
    ((.data_dir // "/var/lib/redis-instances")|startswith("/"))
  )
' "$CONFIG" >/dev/null || fail "Invalid config: check unique instance names and ports (1024-65535), maxmemory_mb and absolute data_dir."
PASSWORD_ENV="$(jq -r '.password_env // empty' "$CONFIG")"
PASSWORD=""
if [[ -n "$PASSWORD_ENV" ]]; then PASSWORD="${!PASSWORD_ENV:-}"; fi
[[ "$PASSWORD" != *$'\n'* && "$PASSWORD" != *'"'* ]] || fail "Redis password must not contain double quotes or newlines."

EST="$(jq -r '.storage_required_bytes // 0' "$CONFIG")"
[[ "$EST" =~ ^[0-9]+$ ]] || fail "Storage estimate must be a non-negative integer."
NEED=$(( (EST*120+99)/100 ))
CHECK_PATH="$(jq -r '.instances[0].data_dir // "/var/lib/redis-instances"' "$CONFIG")"
mkdir -p "$CHECK_PATH"
FREE="$(df -PB1 "$CHECK_PATH" | awk 'NR==2{print $4}')"
[[ "$FREE" =~ ^[0-9]+$ ]] || fail "Unable to determine free storage."
log "Backend/planning storage estimate: $EST bytes; required with 20% headroom: $NEED; available: $FREE."
audit storage_precheck "path=$CHECK_PATH;estimate=$EST;required=$NEED;available=$FREE"
(( FREE >= NEED )) || fail "Insufficient storage: estimate plus 20% headroom is required."

# Check every requested port BEFORE installing anything (same reason as NGINX:
# a port failure after the package install turns a retry into "already installed").
COUNT="$(jq '.instances|length' "$CONFIG")"
for ((i=0;i<COUNT;i++)); do
  P_NAME="$(jq -r ".instances[$i].name" "$CONFIG")"; P_PORT="$(jq -r ".instances[$i].port" "$CONFIG")"
  if command -v ss >/dev/null && ss -H -ltn "sport = :$P_PORT" 2>/dev/null | grep . >/dev/null; then
    systemctl cat "redis-$P_NAME.service" >/dev/null 2>&1 \
      || fail "KF_PORT_IN_USE: Port $P_PORT is already in use by another process. Choose a different port for Redis instance $P_NAME; nothing was installed."
  fi
done

# Redis installed by an earlier KubeForge run is ours: reuse it and (re)configure instances.
OWNED_MARKER="$STATE_DIR/kubeforge-installed-package"
owned_by_kubeforge() {
  [[ -f "$OWNED_MARKER" ]] && return 0
  grep -ls '"event":"redis_installed"' "$LOG_DIR"/*.jsonl >/dev/null 2>&1
}
find_bin(){ local b; for b in "$@"; do command -v "$b" 2>/dev/null && return 0; done; return 1; }
# Amazon Linux 2023 ships redis6-server/redis6-cli; newer Fedora ships valkey.
SERVER_BIN="$(find_bin redis-server redis6-server valkey-server || true)"
# The distro package starts its own service on 6379. KubeForge runs
# redis-<instance>.service units, so the default one is stopped when KubeForge installed Redis.
quiet_distro_service() {
  local unit
  for unit in redis-server.service redis.service redis6.service valkey.service; do
    if systemctl cat "$unit" >/dev/null 2>&1; then
      systemctl disable --now "$unit" >/dev/null 2>&1 || true
      log "Stopped and disabled the distro default $unit (KubeForge runs redis-<instance>.service units)."
      audit distro_service_disabled "$unit"
    fi
  done
}

if [[ -n "$SERVER_BIN" ]] && owned_by_kubeforge; then
  log "Redis at $SERVER_BIN was installed by an earlier KubeForge run; reusing it."
  audit redis_reused "$SERVER_BIN"
  touch "$OWNED_MARKER"
  quiet_distro_service
elif [[ -z "$SERVER_BIN" ]]; then
  log "Installing Redis from the operating-system repository."
  case "$PKG" in
    apt-get) pkg_install redis-server ;;
    dnf|yum)
      if [[ "${ID:-}" == amzn ]]; then pkg_install redis6
      else pkg_install redis || pkg_install valkey; fi ;;
    zypper) pkg_install redis ;;
    tdnf) pkg_install redis ;;
  esac
  SERVER_BIN="$(find_bin redis-server redis6-server valkey-server || true)"
  [[ -n "$SERVER_BIN" ]] || fail "Redis package installation did not provide a redis-server binary."
  audit redis_installed "$("$SERVER_BIN" --version 2>&1 | head -1)"
  touch "$OWNED_MARKER"
  quiet_distro_service
else
  STOP_MESSAGE="KF_ALREADY_INSTALLED: Redis is already installed/present on this VM at $SERVER_BIN. KubeForge stopped before changing ports, config, services or firewall rules. Use the existing Redis installation, or uninstall it first and re-run."
  log "$STOP_MESSAGE"
  audit redis_already_installed "$SERVER_BIN"
  fail "$STOP_MESSAGE"
fi
CLI_BIN="$(find_bin redis-cli redis6-cli valkey-cli || true)"
[[ -n "$CLI_BIN" ]] || fail "redis-cli was not found after installation."
if getent passwd redis >/dev/null 2>&1; then RUN_USER=redis
elif getent passwd redis6 >/dev/null 2>&1; then RUN_USER=redis6
elif getent passwd valkey >/dev/null 2>&1; then RUN_USER=valkey
else
  useradd --system --home-dir /var/lib/redis-instances --shell /usr/sbin/nologin redis
  RUN_USER=redis; audit service_account_created redis
fi

for ((i=0;i<COUNT;i++)); do
  ITEM="$(jq -c ".instances[$i]" "$CONFIG")"
  NAME="$(jq -r '.name' <<<"$ITEM")"; PORT="$(jq -r '.port' <<<"$ITEM")"
  BASE_DATA="$(jq -r '.data_dir // "/var/lib/redis-instances"' <<<"$ITEM")"
  MAXMEM="$(jq -r '.maxmemory_mb // 0' <<<"$ITEM")"
  POLICY="$(jq -r '.maxmemory_policy // "allkeys-lru"' <<<"$ITEM")"
  PERSIST="$(jq -r '.appendonly // true' <<<"$ITEM")"
  REMOTE="$(jq -r '.remote_access // false' <<<"$ITEM")"
  ENABLE_LINK="$(jq -r '.symlink.enabled // false' <<<"$ITEM")"
  SOURCE_LINK="$(jq -r '.symlink.source_path // empty' <<<"$ITEM")"
  DEST_LINK="$(jq -r '.symlink.link_path // empty' <<<"$ITEM")"
  [[ "$POLICY" =~ ^(noeviction|allkeys-lru|allkeys-lfu|volatile-lru|volatile-lfu|allkeys-random|volatile-random|volatile-ttl)$ ]] || fail "Invalid maxmemory_policy for $NAME: $POLICY"
  SERVICE="redis-$NAME.service"; DATA="$BASE_DATA/$NAME"
  CONF_DIR="/etc/redis-instances/$NAME"; CONF="$CONF_DIR/redis.conf"
  LOG_PATH="/var/log/redis-instances/$NAME"; UNIT="/etc/systemd/system/$SERVICE"
  if [[ "$REMOTE" == true && -z "$PASSWORD" ]]; then
    fail "Instance $NAME: remote access needs a Redis password. Set one, or keep remote access off."
  fi
  mkdir -p "$DATA" "$CONF_DIR" "$LOG_PATH"
  chown "$RUN_USER": "$DATA" "$LOG_PATH"; chown root:"$RUN_USER" "$CONF_DIR"; chmod 750 "$DATA" "$LOG_PATH" "$CONF_DIR"
  # Data kept by an uninstall may belong to an older account with another uid.
  if [[ -n "$(find "$DATA" -mindepth 1 \( ! -user "$RUN_USER" -o ! -group "$RUN_USER" \) -print -quit 2>/dev/null)" ]]; then
    chown -R "$RUN_USER": "$DATA"; audit data_reowned "$DATA"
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
  if [[ "$REMOTE" == true ]]; then BIND="0.0.0.0"; else BIND="127.0.0.1"; fi
  if [[ ! -f "$CONF" ]]; then
    {
      echo "# Managed by KubeForge (RedisInstallation.sh) - instance $NAME"
      echo "bind $BIND"
      echo "protected-mode yes"
      echo "port $PORT"
      echo "daemonize no"
      echo "supervised no"
      echo "dir $DATA"
      echo "logfile $LOG_PATH/redis.log"
      echo "appendonly $([[ "$PERSIST" == true ]] && echo yes || echo no)"
      if (( MAXMEM > 0 )); then echo "maxmemory ${MAXMEM}mb"; fi
      echo "maxmemory-policy $POLICY"
      # Under set -e a group must not end on a failed test, so use if, not &&.
      if [[ -n "$PASSWORD" ]]; then echo "requirepass \"$PASSWORD\""; fi
    } > "$CONF"
    chown root:"$RUN_USER" "$CONF"; chmod 640 "$CONF"
    audit redis_config_created "instance=$NAME;port=$PORT;bind=$BIND"
  else log "Existing config $CONF preserved."; audit redis_config_preserved "$CONF"; fi
  if [[ ! -f "$UNIT" ]]; then
    cat > "$UNIT" <<EOF
[Unit]
Description=Redis instance $NAME
After=network.target
[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
ExecStart=$SERVER_BIN $CONF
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
  ok=false
  for _ in $(seq 1 20); do
    if REDISCLI_AUTH="$PASSWORD" "$CLI_BIN" -h 127.0.0.1 -p "$PORT" ping 2>/dev/null | grep -q PONG; then ok=true; break; fi
    sleep 1
  done
  [[ "$ok" == true ]] || fail "Redis instance $NAME did not answer PING on port $PORT: systemctl status $SERVICE; journalctl -u $SERVICE"
  # Firewall is opt-in and only modified if an already-active supported firewall exists.
  if [[ "$REMOTE" == true ]]; then
    if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
      firewall-cmd --query-port="$PORT/tcp" >/dev/null 2>&1 || { firewall-cmd --permanent --add-port="$PORT/tcp"; firewall-cmd --reload; audit firewall_rule_added "firewalld:$PORT/tcp"; }
    elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
      ufw status | grep -E "^$PORT/tcp[[:space:]]" >/dev/null || { ufw allow "$PORT/tcp"; audit firewall_rule_added "ufw:$PORT/tcp"; }
    else log "No supported active firewall detected; leaving firewall unchanged."; audit firewall_skipped "inactive or unsupported"; fi
  else audit firewall_skipped "remote_access=false"; fi
  log "Instance $NAME active: redis://$BIND:$PORT ($SERVICE)"; audit instance_ready "name=$NAME;port=$PORT;service=$SERVICE"
done
unset PASSWORD

# Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
CALLBACK="${BACKEND_STATUS_ENDPOINT:-}"; TOKEN="${API_TOKEN:-}"
if [[ -n "$CALLBACK" ]] && command -v curl >/dev/null; then
  BODY="$(jq -cn --arg status completed --arg os "${PRETTY_NAME:-Linux}" --argjson count "$COUNT" '{software:"redis",status:$status,platform:$os,instance_count:$count}')"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' ${TOKEN:+-H "Authorization: Bearer $TOKEN"} -d "$BODY" "$CALLBACK" >/dev/null || log "Callback failed; local status retained."
fi
log "Installation completed."
echo "Logs: $LOG"; echo "Audit: $AUDIT"; echo "Status: $STATUS"
