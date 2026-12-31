#!/usr/bin/env bash
# MySQL setup automation for Linux. Run as root; configuration is read from decrypted JSON.
set -Eeuo pipefail
umask 077

CONFIG_PATH="${1:-/opt/kubeforge/mysql/config/worker-config.json}"
BASE="/opt/kubeforge/mysql"
LOG_DIR="$BASE/logs"; AUDIT_DIR="$BASE/audit"; STATUS_DIR="$BASE/status"
mkdir -p "$LOG_DIR" "$AUDIT_DIR" "$STATUS_DIR"
RUN_ID="$(cat /proc/sys/kernel/random/uuid | tr -d '-')"
LOG_FILE="$LOG_DIR/mysql-$RUN_ID.log"
AUDIT_FILE="$AUDIT_DIR/mysql-$RUN_ID.json"
STATUS_FILE="$STATUS_DIR/status.json"
STARTED_AT="$(date -u +%FT%TZ)"
exec > >(tee -a "$LOG_FILE") 2>&1

log(){ printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*"; }
# The backend reads vendor status from status/*.json; write it on every exit path.
write_status(){
  python3 - "$STATUS_FILE" "$1" "$2" <<'PY' || true
import json,sys,os,datetime,socket
p,state,msg=sys.argv[1:]
data={"software":"mysql","status":state,"message":msg,"hostname":socket.gethostname(),"completed_at":datetime.datetime.now(datetime.timezone.utc).isoformat()}
tmp=p+".tmp"
with open(tmp,"w",encoding="utf-8") as f: json.dump(data,f,indent=2)
os.replace(tmp,p)
PY
}
fail(){ log "ERROR: $*"; write_status failed "$*"; exit 1; }
command -v python3 >/dev/null || fail 'python3 is required to parse JSON configuration.'
[[ -r "$CONFIG_PATH" ]] || fail "Config file not found/readable: $CONFIG_PATH"

cfg(){ python3 - "$CONFIG_PATH" "$1" <<'PY'
import json,sys
obj=json.load(open(sys.argv[1]))
cur=obj
for part in sys.argv[2].split('.'):
    if isinstance(cur,dict): cur=cur.get(part)
    else: cur=None
if cur is None: print('')
elif isinstance(cur,(dict,list)): print(json.dumps(cur))
else: print(cur)
PY
}
MYSQL_VERSION="$(cfg mysql.version)"; DB_NAME="$(cfg mysql.database)"; APP_USER="$(cfg mysql.app_user)"
PORT="$(cfg mysql.port)"; DATA_DIR="$(cfg mysql.data_directory)"; REQUIRED="$(cfg mysql.storage_required_bytes)"
ROOT_ENV="$(cfg mysql.root_password_env)"; APP_ENV="$(cfg mysql.app_password_env)"
# Optional: report the result to a backend URL (config or environment). Without it the result stays local.
BACKEND_URL="${BACKEND_STATUS_ENDPOINT:-$(cfg backend.status_endpoint)}"; TOKEN_ENV="$(cfg backend.api_token_env)"
ALLOW_REMOTE="$(cfg mysql.firewall.allow_remote)"
SYMLINK_SOURCE="$(cfg mysql.symlink.source_path)"; SYMLINK_LINK="$(cfg mysql.symlink.link_path)"
ROOT_PASSWORD="${!ROOT_ENV-}"; APP_PASSWORD="${!APP_ENV-}"; API_TOKEN="${API_TOKEN:-${TOKEN_ENV:+${!TOKEN_ENV-}}}"
DB_NAME="${DB_NAME:-sampledb}"; APP_USER="${APP_USER:-cloudhedge}"; PORT="${PORT:-3306}"; DATA_DIR="${DATA_DIR:-/var/lib/mysql}"
[[ "$DB_NAME" =~ ^[A-Za-z0-9_]{1,32}$ ]] || fail 'Invalid mysql.database identifier.'
[[ "$APP_USER" =~ ^[A-Za-z0-9_]{1,32}$ ]] || fail 'Invalid mysql.app_user identifier.'
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1024 && PORT <= 65535 )) || fail 'mysql.port must be between 1024 and 65535.'
[[ "$ALLOW_REMOTE" != "true" ]] || fail 'Remote MySQL access is not enabled by this script; configure bind-address and grants explicitly before opening firewall.'
[[ "$DATA_DIR" == '/var/lib/mysql' ]] || fail 'This Linux adaptation preserves the package-managed data directory /var/lib/mysql; custom datadir migration is not performed.'
INSTANCES="$(cfg mysql.instances)"
if [[ -n "$INSTANCES" ]]; then
  COUNT="$(python3 -c 'import json,sys; print(len(json.loads(sys.argv[1])))' "$INSTANCES")"
  (( COUNT <= 1 )) || fail 'This uploaded setup workflow configures one Linux MySQL instance per run.'
fi

# Audit only meaningful milestones; no passwords or tokens are recorded.
audit(){ python3 - "$AUDIT_FILE" "$RUN_ID" "$STARTED_AT" "$1" "$2" <<'PY'
import json,sys,datetime,os
p,rid,start,status,msg=sys.argv[1:]
obj={'run_id':rid,'started_at':start,'completed_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'status':status,'message':msg}
with open(p,'w') as f: json.dump(obj,f,indent=2)
os.chmod(p,0o600)
PY
  write_status "$1" "$2"
}
backend(){ local status="$1" message="$2"; [[ -n "$BACKEND_URL" ]] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  local body; body="$(python3 - "$RUN_ID" "$status" "$message" <<'PY'
import json,sys,datetime
print(json.dumps({'product':'mysql','run_id':sys.argv[1],'status':sys.argv[2],'message':sys.argv[3],'completed_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}))
PY
)"
  curl -fsS --max-time 20 ${API_TOKEN:+-H "Authorization: Bearer $API_TOKEN"} -H 'Content-Type: application/json' -d "$body" "$BACKEND_URL" >/dev/null || log 'WARN: Backend completion callback failed.'
}
# A re-run must leave what is already right untouched. Skips go to the log and
# the run's audit record; status "running" keeps status.json meaningful mid-run.
skip(){ log "$1: already done; skipping ($2)"; audit running "$1 skipped: $2"; }
# cmp lives in diffutils, which minimal RHEL-family images lack; sha256sum is coreutils.
same_file(){ if command -v cmp >/dev/null 2>&1; then cmp -s "$1" "$2"; else [[ "$(sha256sum < "$1")" == "$(sha256sum < "$2")" ]]; fi; }
# Writes stdin to $1 only when the content differs. Returns 0 when it wrote, 1 when unchanged.
put_file(){ local p="$1" m="${2:-0644}" t; t="$(mktemp)"; cat > "$t"; if [[ -f "$p" ]] && same_file "$t" "$p"; then rm -f "$t"; return 1; fi; install -D -m "$m" "$t" "$p"; rm -f "$t"; return 0; }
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
on_error(){ local rc=$?; audit failed "MySQL setup failed (exit $rc). See local log."; backend failed 'MySQL setup failed; detailed audit remains on the worker.'; [[ -n "${ADMIN_CNF:-}" ]] && rm -f -- "$ADMIN_CNF"; [[ -n "${APP_CNF:-}" ]] && rm -f -- "$APP_CNF"; unset ROOT_PASSWORD APP_PASSWORD API_TOKEN; exit "$rc"; }
trap on_error ERR

[[ $EUID -eq 0 ]] || fail 'Run this script as root (sudo).'
if [[ "$REQUIRED" =~ ^[0-9]+$ ]] && (( REQUIRED > 0 )); then
  NEED=$(( REQUIRED + REQUIRED / 5 ))
  # Before the first install $DATA_DIR does not exist: df fails, and under
  # pipefail + the ERR trap that aborted the run. Let the / fallback below handle it.
  AVAIL="$({ df -PB1 "$DATA_DIR" 2>/dev/null || true; } | awk 'NR==2{print $4}')"
  [[ "$AVAIL" =~ ^[0-9]+$ ]] || AVAIL="$(df -PB1 / | awk 'NR==2{print $4}')"
  (( AVAIL >= NEED )) || fail "Insufficient storage. Estimated requirement plus 20% headroom: $NEED bytes; available: $AVAIL bytes."
fi

if command -v mysqld >/dev/null 2>&1; then
  MYSQLD="$(command -v mysqld)"
  skip package_install "mysqld present at $MYSQLD; no apt-get update or package install"
elif command -v mariadbd >/dev/null 2>&1; then fail 'MariaDB detected; this automation requires Oracle MySQL.'
else
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    # Use the distribution MySQL package. On Debian variants that resolve to MariaDB, validation below stops safely.
    apt-get install -y mysql-server
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y mysql-community-server
  elif command -v yum >/dev/null 2>&1; then
    yum install -y mysql-community-server
  else fail 'Unsupported package manager. Supported: apt-get, dnf, yum.'; fi
  MYSQLD="$(command -v mysqld || true)"
fi
[[ -n "$MYSQLD" ]] || fail 'mysqld binary was not found after package installation.'
VERSION_OUT="$("$MYSQLD" --version 2>&1)"
[[ "$VERSION_OUT" != *MariaDB* ]] || fail 'Installed server is MariaDB, not Oracle MySQL.'
log "MySQL binary detected: $VERSION_OUT"
if [[ -n "$MYSQL_VERSION" ]]; then
  ACTUAL_SERIES="$("$MYSQLD" --version | grep -oE '[0-9]+\.[0-9]+' | sed -n 1p || true)"
  [[ "$ACTUAL_SERIES" == "$MYSQL_VERSION" ]] || fail "Configured MySQL version series $MYSQL_VERSION does not match installed server series ${ACTUAL_SERIES:-unknown}. This Linux script uses the configured OS package repository and will not silently substitute versions."
fi

# Use the native service when package-managed. Do not overwrite existing configuration or data.
SERVICE="mysql"
if ! systemctl list-unit-files | awk '{print $1}' | grep -x 'mysql.service' >/dev/null; then
  SERVICE='mysqld'
fi
# Manage only this automation-owned drop-in; do not rewrite vendor configuration files.
if [[ -d /etc/mysql/mysql.conf.d ]]; then CONF_DIR=/etc/mysql/mysql.conf.d
elif [[ -d /etc/my.cnf.d ]]; then CONF_DIR=/etc/my.cnf.d
else CONF_DIR=/etc/mysql/conf.d; mkdir -p "$CONF_DIR"; fi
MANAGED_CNF="$CONF_DIR/zz-software-installation-mysql.cnf"
# Write the drop-in only when it differs; restart only then (or start if stopped).
CNF_CHANGED=0
if put_file "$MANAGED_CNF" 0644 <<CNF
[mysqld]
port=$PORT
bind-address=127.0.0.1
CNF
then CNF_CHANGED=1; log "Wrote $MANAGED_CNF (port=$PORT)."
else skip managed_config "$MANAGED_CNF already has port=$PORT"; fi
if systemctl is-enabled --quiet "$SERVICE" 2>/dev/null; then skip enable_service "$SERVICE already enabled"
else systemctl enable "$SERVICE" >/dev/null 2>&1 || true; fi
if (( ! CNF_CHANGED )) && stale_service "$SERVICE" "$MANAGED_CNF"; then CNF_CHANGED=1; fi
if ! systemctl is-active --quiet "$SERVICE"; then systemctl start "$SERVICE"; log "Started $SERVICE."
elif (( CNF_CHANGED )); then systemctl restart "$SERVICE"; log "Restarted $SERVICE to apply $MANAGED_CNF."
else skip restart_service "$SERVICE already active with current config"; fi
for _ in $(seq 1 45); do mysqladmin --protocol=socket ping >/dev/null 2>&1 && break; sleep 2; done
mysqladmin --protocol=socket ping >/dev/null 2>&1 || fail 'MySQL did not become ready on its local socket.'
if command -v ss >/dev/null 2>&1; then
  for _ in $(seq 1 20); do ss -lnt "sport = :$PORT" | grep LISTEN >/dev/null && break; sleep 1; done
  ss -lnt "sport = :$PORT" | grep LISTEN >/dev/null || fail "MySQL is not listening on configured port $PORT."
fi

# Prefer socket-authenticated local administration. Password is only applied when explicitly supplied.
ADMIN_CNF=""
mysql_admin(){
  if [[ -n "$ADMIN_CNF" ]]; then mysql --defaults-extra-file="$ADMIN_CNF" "$@";
  else mysql --protocol=socket -uroot "$@"; fi
}
sql_quote(){ python3 - "$1" <<'PY'
import sys
print("'" + sys.argv[1].replace('\\','\\\\').replace("'","\\'") + "'")
PY
}
if ! mysql_admin -e 'SELECT 1' >/dev/null 2>&1; then
  [[ -n "$ROOT_PASSWORD" ]] || fail 'Root socket authentication failed; set the configured root password environment variable.'
  [[ "$ROOT_PASSWORD" =~ ^[A-Za-z0-9_.!@#-]{12,}$ ]] || fail 'Root password does not satisfy the supported safe-character policy (12+ characters).'
  ADMIN_CNF="$(mktemp)"; chmod 0600 "$ADMIN_CNF"
  printf '[client]\nuser=root\npassword=%s\nhost=localhost\nprotocol=socket\n' "$ROOT_PASSWORD" > "$ADMIN_CNF"
  mysql_admin -e 'SELECT 1' >/dev/null 2>&1 || fail 'Could not authenticate using the supplied root password.'
fi
QDB="$(sql_quote "$DB_NAME")"; QU="$(sql_quote "$APP_USER")"
DB_EXISTS="$(mysql_admin -Nse "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name=$QDB;")"
if [[ "$DB_EXISTS" == '0' ]]; then mysql_admin -e "CREATE DATABASE IF NOT EXISTS $DB_NAME;"; log "Created database $DB_NAME."
else skip database "Database $DB_NAME exists"; fi
# Exit 0 when the app user can log in with the configured password (env
# KF_MYSQL_CHECK_PASS). The password goes in a 0600 option file, quoted so # and ;
# are not read as comments; never on a command line.
app_password_works(){
  local rc=0
  APP_CNF="$(mktemp)"; chmod 0600 "$APP_CNF"
  python3 - "$APP_CNF" "$APP_USER" <<'PY'
import os,sys
pw=os.environ['KF_MYSQL_CHECK_PASS'].replace('\\','\\\\').replace('"','\\"')
with open(sys.argv[1],'w') as f:
    f.write('[client]\nuser=%s\npassword="%s"\nhost=localhost\nprotocol=socket\n' % (sys.argv[2], pw))
PY
  mysql --defaults-extra-file="$APP_CNF" -e 'SELECT 1' >/dev/null 2>&1 || rc=1
  rm -f -- "$APP_CNF"; APP_CNF=""
  return "$rc"
}
USER_EXISTS="$(mysql_admin -Nse "SELECT COUNT(*) FROM mysql.user WHERE User='$APP_USER' AND Host='localhost';")"
if [[ "$USER_EXISTS" == '0' ]]; then
  [[ -n "$APP_PASSWORD" ]] || fail 'Application user does not exist and its password environment variable is empty.'
  QAPP="$(sql_quote "$APP_PASSWORD")"
  # SQL through stdin so the password never shows in a process listing.
  mysql_admin <<<"CREATE USER $QU@'localhost' IDENTIFIED BY $QAPP;"
  log "Created application user $APP_USER@localhost."
elif [[ -z "$APP_PASSWORD" ]]; then
  log "Application user $APP_USER@localhost already exists; preserving its password."
elif KF_MYSQL_CHECK_PASS="$APP_PASSWORD" app_password_works; then
  skip app_user "Application user $APP_USER@localhost already exists and the configured password works"
else
  # The configured password changed: apply it.
  QAPP="$(sql_quote "$APP_PASSWORD")"
  mysql_admin <<<"ALTER USER $QU@'localhost' IDENTIFIED BY $QAPP;"
  log "Application user $APP_USER@localhost already existed; password updated to the configured value."
fi
GRANTED="$(mysql_admin -Nse "SELECT COUNT(DISTINCT PRIVILEGE_TYPE) FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=CONCAT(QUOTE($QU),'@',QUOTE('localhost')) AND TABLE_SCHEMA=$QDB AND PRIVILEGE_TYPE IN ('SELECT','INSERT','UPDATE','DELETE');")"
if [[ "$GRANTED" == '4' ]]; then skip grants "SELECT, INSERT, UPDATE, DELETE on $DB_NAME.* already granted to $APP_USER@localhost"
else mysql_admin -e "GRANT SELECT, INSERT, UPDATE, DELETE ON $DB_NAME.* TO $QU@'localhost'; FLUSH PRIVILEGES;"; fi
TABLE_EXISTS="$(mysql_admin -Nse "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=$QDB AND table_name='employee';")"
if [[ "$TABLE_EXISTS" == '0' ]]; then mysql_admin "$DB_NAME" -e "CREATE TABLE IF NOT EXISTS employee (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(100) NOT NULL, department VARCHAR(100));"
else skip sample_table "$DB_NAME.employee exists"; fi
ROWS="$(mysql_admin -Nse "SELECT COUNT(*) FROM $DB_NAME.employee WHERE name='Setup Test' AND department='IT';")"
if (( ROWS == 0 )); then mysql_admin "$DB_NAME" -e "INSERT INTO employee (name,department) VALUES ('Setup Test','IT');"
else skip sample_row "Test row present in $DB_NAME.employee"; fi

if [[ -n "$SYMLINK_SOURCE" && -n "$SYMLINK_LINK" ]]; then
  [[ -e "$SYMLINK_SOURCE" ]] || fail "Symlink source does not exist: $SYMLINK_SOURCE"
  if [[ -L "$SYMLINK_LINK" ]]; then
    [[ "$(readlink -f "$SYMLINK_LINK")" == "$(readlink -f "$SYMLINK_SOURCE")" ]] || fail "Symlink destination points elsewhere: $SYMLINK_LINK"
    skip symlink "Symlink already exists: $SYMLINK_LINK"
  elif [[ -e "$SYMLINK_LINK" ]]; then fail "Symlink destination already exists: $SYMLINK_LINK"
  else ln -s "$SYMLINK_SOURCE" "$SYMLINK_LINK"; log "Created symlink $SYMLINK_LINK -> $SYMLINK_SOURCE"; fi
fi

# This configuration keeps MySQL local-only; therefore no inbound firewall rule is required.
log "MySQL is ready. Service=$SERVICE Port=$PORT Database=$DB_NAME User=$APP_USER"
audit success 'MySQL setup completed successfully.'
backend success 'MySQL setup completed successfully; detailed audit remains on the worker.'
trap - ERR
[[ -n "$ADMIN_CNF" ]] && rm -f -- "$ADMIN_CNF"
unset ROOT_PASSWORD APP_PASSWORD API_TOKEN
exit 0
