#!/usr/bin/env bash
# Grafana OSS native Linux installer: the "grafana" package from Grafana's
# official signed repository (apt.grafana.com / rpm.grafana.com), the packaged
# grafana-server.service with a KubeForge drop-in for port and bind address,
# the admin password set through the HTTP API (never on a command line), and an
# optional Prometheus data source provisioned from a file.
# Same conventions as RedisInstallation.sh.
set -Eeuo pipefail
IFS=$'\n\t'
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="${1:-$SCRIPT_DIR/../config/grafana-config.example.json}"
LOG_DIR="${GRAFANA_AUTOMATION_LOG_DIR:-/var/log/grafana-automation}"
STATE_DIR="${GRAFANA_AUTOMATION_STATE_DIR:-/var/lib/grafana-automation}"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG=""; AUDIT=""; STATUS=""; STOP_MESSAGE=""; TMP=""
STARTED="$(date -Is)"
SERVICE=grafana-server.service
DROPIN_DIR="/etc/systemd/system/$SERVICE.d"
DROPIN="$DROPIN_DIR/kubeforge.conf"
DS_FILE=/etc/grafana/provisioning/datasources/kubeforge-prometheus.yaml
fail(){ echo "ERROR: $*" >&2; exit 1; }
log(){ printf '[%s] %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }
audit(){ jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg event "$1" --arg detail "${2:-}" '{timestamp:$ts,event:$event,detail:$detail}' >> "$AUDIT"; }
status(){ jq -n --arg status "$1" --arg message "$2" --arg started "$STARTED" --arg updated "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{status:$status,message:$message,started_at:$started,updated_at:$updated}' > "$STATUS"; }
cleanup(){
  rc=$?
  [[ -n "$TMP" ]] && rm -rf -- "$TMP"
  if [[ -n "$STATUS" && -n "$AUDIT" ]]; then
    if (( rc == 0 )); then status completed "Grafana installation and validation completed."; audit run_completed success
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
for tool in jq curl; do
  command -v "$tool" >/dev/null || pkg_install "$tool" || fail "$tool is required and could not be installed."
done
mkdir -p "$LOG_DIR" "$STATE_DIR"; chmod 750 "$LOG_DIR" "$STATE_DIR"
LOG="$LOG_DIR/grafana-$STAMP.log"; AUDIT="$LOG_DIR/grafana-$STAMP.jsonl"; STATUS="$STATE_DIR/status.json"
touch "$LOG" "$AUDIT"; chmod 640 "$LOG" "$AUDIT"
status running "Prechecks started."; audit run_started "config=$CONFIG"
log "OS: ${PRETTY_NAME:-$ID}; package manager: $PKG"
audit platform_detected "${PRETTY_NAME:-$ID};$PKG"

# Validate configuration before installing or changing anything.
jq -e '
  (.port|type=="number" and floor==. and .>=1 and .<=65535) and
  ((.storage_required_bytes // 0) >= 0) and
  (.admin_password_env|type=="string" and test("^[A-Z_][A-Z0-9_]{0,63}$")) and
  ((.prometheus_url // "")|type=="string" and (.=="" or test("^https?://[A-Za-z0-9._\\[\\]:-]+(/[A-Za-z0-9._~/-]*)?$")))
' "$CONFIG" >/dev/null || fail "Invalid config: port 1-65535, admin_password_env must name an environment variable, prometheus_url must be empty or http(s)://host:port."
PORT="$(jq -r '.port' "$CONFIG")"
REMOTE="$(jq -r '.remote_access // false' "$CONFIG")"
PROM_URL="$(jq -r '.prometheus_url // ""' "$CONFIG")"
PASSWORD_ENV="$(jq -r '.admin_password_env' "$CONFIG")"
PASSWORD="${!PASSWORD_ENV:-}"
[[ ${#PASSWORD} -ge 8 ]] || fail "The Grafana admin password (environment variable $PASSWORD_ENV) must be at least 8 characters."
[[ "$PASSWORD" != *[\"\\$'\n'$'\r']* ]] || fail "The Grafana admin password must not contain double quotes, backslashes or line breaks."
[[ "$PASSWORD" != admin ]] || fail "Choose an admin password other than the Grafana default."

EST="$(jq -r '.storage_required_bytes // 0' "$CONFIG")"
NEED=$(( (EST*120+99)/100 ))
PROBE=/var/lib/grafana; while [[ ! -d "$PROBE" && "$PROBE" != / ]]; do PROBE="$(dirname "$PROBE")"; done
FREE="$(df -PB1 "$PROBE" | awk 'NR==2{print $4}')"
[[ "$FREE" =~ ^[0-9]+$ ]] || fail "Unable to determine free storage."
log "Storage estimate: $EST bytes; required with 20% headroom: $NEED; available at $PROBE: $FREE."
audit storage_precheck "path=$PROBE;estimate=$EST;required=$NEED;available=$FREE"
(( FREE >= NEED )) || fail "Insufficient storage: estimate plus 20% headroom is required."

# Grafana installed by an earlier KubeForge run is ours: reuse it and reconfigure.
OWNED_MARKER="$STATE_DIR/kubeforge-installed-package"
owned_by_kubeforge(){
  [[ -f "$OWNED_MARKER" ]] && return 0
  grep -ls '"event":"grafana_installed"' "$LOG_DIR"/*.jsonl >/dev/null 2>&1
}
EXISTING=""
for b in grafana-server grafana; do
  command -v "$b" >/dev/null 2>&1 && { EXISTING="$(command -v "$b")"; break; }
done
[[ -z "$EXISTING" && -x /usr/share/grafana/bin/grafana ]] && EXISTING=/usr/share/grafana/bin/grafana
if [[ -n "$EXISTING" ]] && ! owned_by_kubeforge; then
  STOP_MESSAGE="KF_ALREADY_INSTALLED: Grafana is already installed/present on this VM at $EXISTING. KubeForge stopped before changing ports, config, services or firewall rules. Use the existing Grafana, or uninstall it first and re-run."
  log "$STOP_MESSAGE"; audit grafana_already_installed "$EXISTING"
  fail "$STOP_MESSAGE"
fi

# Port check before anything is installed (a late failure turns a retry into "already installed").
if command -v ss >/dev/null && ss -H -ltn "sport = :$PORT" 2>/dev/null | grep . >/dev/null; then
  holder="$(ss -H -ltnp "sport = :$PORT" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2 || true)"
  if ! { [[ -n "$holder" ]] && grep -q "$SERVICE" "/proc/$holder/cgroup" 2>/dev/null; }; then
    fail "KF_PORT_IN_USE: Port $PORT is already in use by another process. Choose a different Grafana port; nothing was installed."
  fi
fi

if [[ -n "$EXISTING" ]]; then
  log "Grafana at $EXISTING was installed by an earlier KubeForge run; reusing it."
  audit grafana_reused "$EXISTING"
else
  log "Adding the Grafana package repository."
  case "$PKG" in
    apt-get)
      command -v gpg >/dev/null || pkg_install gnupg
      pkg_install ca-certificates
      mkdir -p /etc/apt/keyrings
      TMP="$(mktemp -d)"
      curl -fsSL --retry 3 --max-time 60 -o "$TMP/grafana.key" https://apt.grafana.com/gpg.key || fail "Could not download https://apt.grafana.com/gpg.key. Check outbound HTTPS (cloud VMs in a private subnet need a NAT gateway)."
      gpg --dearmor < "$TMP/grafana.key" > /etc/apt/keyrings/grafana.gpg
      chmod 644 /etc/apt/keyrings/grafana.gpg
      echo "deb [signed-by=/etc/apt/keyrings/grafana.gpg] https://apt.grafana.com stable main" > /etc/apt/sources.list.d/grafana.list
      ;;
    dnf|yum|tdnf|zypper)
      if [[ "$PKG" == zypper ]]; then REPO=/etc/zypp/repos.d/grafana.repo; else REPO=/etc/yum.repos.d/grafana.repo; fi
      mkdir -p "$(dirname "$REPO")"
      cat > "$REPO" <<'EOF'
[grafana]
name=grafana
baseurl=https://rpm.grafana.com
repo_gpgcheck=1
enabled=1
gpgcheck=1
gpgkey=https://rpm.grafana.com/gpg.key
sslverify=1
sslcacert=/etc/pki/tls/certs/ca-bundle.crt
EOF
      [[ -f /etc/pki/tls/certs/ca-bundle.crt ]] || sed -i '/^sslcacert=/d' "$REPO"
      if [[ "$PKG" == zypper ]]; then rpm --import https://rpm.grafana.com/gpg.key; zypper --non-interactive --gpg-auto-import-keys refresh grafana; fi
      ;;
  esac
  audit repository_added "grafana"
  log "Installing Grafana OSS from the Grafana repository."
  pkg_install grafana || fail "Installing the grafana package failed; see $LOG."
  EXISTING="$(command -v grafana-server 2>/dev/null || command -v grafana 2>/dev/null || true)"
  [[ -n "$EXISTING" ]] || fail "The grafana package did not provide a grafana-server binary."
  touch "$OWNED_MARKER"
  audit grafana_installed "$(dpkg-query -W -f='${Version}' grafana 2>/dev/null || rpm -q --qf '%{VERSION}' grafana 2>/dev/null || echo unknown)"
fi
touch "$OWNED_MARKER"
systemctl cat "$SERVICE" >/dev/null 2>&1 || fail "The grafana package did not provide $SERVICE."

if [[ "$REMOTE" == true ]]; then BIND="0.0.0.0"; else BIND="127.0.0.1"; fi
mkdir -p "$DROPIN_DIR"
cat > "$DROPIN" <<EOF
# Managed by KubeForge (GrafanaInstallation.sh)
[Service]
Environment=GF_SERVER_HTTP_PORT=$PORT
Environment=GF_SERVER_HTTP_ADDR=$BIND
Environment=GF_ANALYTICS_CHECK_FOR_UPDATES=false
EOF
audit systemd_dropin_written "$DROPIN;port=$PORT;bind=$BIND"

if [[ -n "$PROM_URL" ]]; then
  mkdir -p "$(dirname "$DS_FILE")"
  cat > "$DS_FILE" <<EOF
# Managed by KubeForge (GrafanaInstallation.sh)
apiVersion: 1
datasources:
  - name: Prometheus
    uid: kubeforge-prometheus
    type: prometheus
    access: proxy
    url: $PROM_URL
    isDefault: true
    editable: true
EOF
  chown root:grafana "$DS_FILE" 2>/dev/null || true; chmod 640 "$DS_FILE"
  audit datasource_provisioned "$PROM_URL"
elif [[ -f "$DS_FILE" ]]; then
  rm -f -- "$DS_FILE"; audit datasource_removed "$DS_FILE"
fi

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
ok=false
for _ in $(seq 1 90); do
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)"
  if [[ "$(jq -r '.database // empty' <<<"$body" 2>/dev/null)" == ok ]]; then ok=true; break; fi
  sleep 1
done
[[ "$ok" == true ]] || fail "Grafana did not become healthy on port $PORT: systemctl status $SERVICE; journalctl -u $SERVICE"

# Admin password through the API. curl reads the credentials from a 0600 file,
# so the password never appears in a process list.
TMP="${TMP:-$(mktemp -d)}"; chmod 700 "$TMP"
api(){ # api <user:password> <method> <path> [json]
  local cfg="$TMP/curl.cfg"
  ( umask 077
    printf 'user = "%s"\n' "$1"
    printf 'request = "%s"\n' "$2"
    printf 'url = "http://127.0.0.1:%s%s"\n' "$PORT" "$3"
    printf 'header = "Content-Type: application/json"\n'
    if [[ -n "${4:-}" ]]; then printf 'data = "%s"\n' "$(sed 's/["\\]/\\&/g' <<<"$4")"; fi
  ) > "$cfg"
  curl -fsS --max-time 10 -o /dev/null -w '%{http_code}' -K "$cfg" 2>/dev/null || true
  rm -f -- "$cfg"
}
if [[ "$(api "admin:$PASSWORD" GET /api/user)" == 200 ]]; then
  log "Admin password already set."
  audit admin_password_verified admin
else
  BODY="$(jq -cn --arg new "$PASSWORD" '{oldPassword:"admin",newPassword:$new,confirmNew:$new}')"
  code="$(api admin:admin PUT /api/user/password "$BODY")"
  [[ "$code" == 200 ]] || fail "Could not set the Grafana admin password (HTTP ${code:-none}). If this Grafana already had another admin password, reset it with: grafana cli admin reset-admin-password"
  [[ "$(api "admin:$PASSWORD" GET /api/user)" == 200 ]] || fail "The new Grafana admin password was not accepted."
  audit admin_password_set admin
fi
unset PASSWORD BODY

if [[ "$REMOTE" == true ]]; then
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --query-port="$PORT/tcp" >/dev/null 2>&1 || { firewall-cmd --permanent --add-port="$PORT/tcp"; firewall-cmd --reload; audit firewall_rule_added "firewalld:$PORT/tcp"; }
  elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
    ufw status | grep -E "^$PORT/tcp[[:space:]]" >/dev/null || { ufw allow "$PORT/tcp"; audit firewall_rule_added "ufw:$PORT/tcp"; }
  else log "No supported active firewall detected; leaving firewall unchanged."; audit firewall_skipped "inactive or unsupported"; fi
else audit firewall_skipped "remote_access=false"; fi
log "Grafana ready at http://<vm>:$PORT/ ($SERVICE, bind $BIND). Sign in as admin."
audit instance_ready "port=$PORT;service=$SERVICE"

# Optional callback: runs only when a URL is given; sends a summary, never logs or credentials.
CALLBACK="${BACKEND_STATUS_ENDPOINT:-}"; TOKEN="${API_TOKEN:-}"
if [[ -n "$CALLBACK" ]]; then
  BODY="$(jq -cn --arg status completed --argjson port "$PORT" '{software:"grafana",status:$status,port:$port}')"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' ${TOKEN:+-H "Authorization: Bearer $TOKEN"} -d "$BODY" "$CALLBACK" >/dev/null || log "Callback failed; local status retained."
fi
log "Installation completed."
echo "Logs: $LOG"; echo "Audit: $AUDIT"; echo "Status: $STATUS"
