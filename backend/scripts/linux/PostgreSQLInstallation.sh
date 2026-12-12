#!/usr/bin/env bash
set -Eeuo pipefail

CONFIG_PATH="${CONFIG_PATH:-/opt/kubeforge/postgresql/config/worker-config.json}"
# Optional: report the result to a backend URL. Without it the result stays in the local status file.
BACKEND_STATUS_ENDPOINT="${BACKEND_STATUS_ENDPOINT:-}"
API_TOKEN="${API_TOKEN:-}"
ROOT="/opt/kubeforge/postgresql"
STATUS_DIR="$ROOT/status"; LOG_DIR="$ROOT/logs"; AUDIT_DIR="$ROOT/audit"
STATUS_FILE="$STATUS_DIR/status.json"; LOG_FILE="$LOG_DIR/installation.log"; AUDIT_FILE="$AUDIT_DIR/audit.json"
mkdir -p "$STATUS_DIR" "$LOG_DIR" "$AUDIT_DIR" "$(dirname "$CONFIG_PATH")"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
COMPLETED=(); SKIPPED=(); FAILED=(); ERROR_MESSAGE=""
AUDIT_TMP="$(mktemp)"
printf '[]' > "$AUDIT_FILE"

log(){ printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${2:-INFO}" "$1" | tee -a "$LOG_FILE"; }
json_escape(){ python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'; }
audit(){
  local step="$1" command="$2" status="$3" details="${4:-}" err="${5:-}"
  python3 - "$AUDIT_FILE" "$step" "$command" "$status" "$details" "$err" <<'PY'
import json,sys,datetime,os
p,step,cmd,status,details,err=sys.argv[1:]
try:
    with open(p) as f: a=json.load(f)
except Exception: a=[]
a.append({"timestamp_utc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"step":step,"command":cmd,"status":status,"details":details,"error":err})
tmp=p+".tmp"
with open(tmp,"w") as f: json.dump(a,f,indent=2)
os.replace(tmp,p)
PY
}
result(){
  local step="$1" state="$2" reason="${3:-}"
  case "$state" in COMPLETED) COMPLETED+=("$step");; SKIPPED) SKIPPED+=("$step");; FAILED) FAILED+=("$step");; esac
  audit "$step" "$step" "$state" "$reason" ""
  log "$step : $state $reason"
}
run_step(){
  local step="$1" cmd="$2"; shift 2
  local output rc
  if output="$("$@" 2>&1)"; then
    audit "$step" "$cmd" "COMPLETED" "$output" ""
    COMPLETED+=("$step"); log "$step completed."
  else
    rc=$?; audit "$step" "$cmd" "FAILED" "$output" "exit=$rc"
    FAILED+=("$step"); return "$rc"
  fi
}
cfg(){ python3 - "$CONFIG_PATH" "$1" "${2-}" <<'PY'
import json,sys
p,path,default=sys.argv[1:]
try:
    obj=json.load(open(p))
    for key in path.split("."):
        if not isinstance(obj,dict) or key not in obj or obj[key] is None: raise KeyError
        obj=obj[key]
    if isinstance(obj,(dict,list)): print(json.dumps(obj))
    elif isinstance(obj,bool): print("true" if obj else "false")
    else: print(obj)
except Exception:
    print(default)
PY
}
cfg_json(){ python3 - "$CONFIG_PATH" "$1" <<'PY'
import json,sys
o=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."): o=o[k]
print(json.dumps(o))
PY
}
as_bool(){ [[ "${1,,}" == "true" || "$1" == "1" || "${1,,}" == "yes" ]]; }
need_cmd(){ command -v "$1" >/dev/null 2>&1 || { log "Required command missing: $1" ERROR; return 1; }; }
is_root(){ [[ "$(id -u)" -eq 0 ]]; }
sudo_run(){ if is_root; then "$@"; else sudo "$@"; fi; }
find_pg_bin(){
  local major="$1"
  # The server needs initdb + pg_ctl; a client-only psql (e.g. /usr/bin/psql)
  # must never be mistaken for a server installation.
  for p in "/usr/lib/postgresql/$major/bin" "/usr/pgsql-$major/bin" "/usr/local/pgsql/bin"; do
    [[ -x "$p/initdb" && -x "$p/pg_ctl" && -x "$p/psql" ]] && { echo "$p"; return; }
  done
  if command -v initdb >/dev/null 2>&1 && command -v pg_ctl >/dev/null 2>&1 && command -v psql >/dev/null 2>&1; then
    dirname "$(command -v initdb)"; return
  fi
  return 1
}
get_free_bytes(){ df -PB1 "$1" | awk 'NR==2 {print $4}'; }
ensure_symlink(){
  local enabled="$1" src="$2" dst="$3"
  if ! as_bool "$enabled"; then result symlink SKIPPED "Disabled in JSON."; return; fi
  [[ -n "$src" && -n "$dst" ]] || { echo "symlink.source_path and symlink.link_path required when enabled" >&2; return 1; }
  [[ -e "$src" ]] || { echo "Symlink source does not exist: $src" >&2; return 1; }
  if [[ -L "$dst" && "$(readlink -f "$dst")" == "$(readlink -f "$src")" ]]; then result symlink SKIPPED "Correct symlink already exists."; return; fi
  [[ ! -e "$dst" && ! -L "$dst" ]] || { echo "Symlink destination already exists and is not the requested link: $dst" >&2; return 1; }
  ln -s "$src" "$dst"; result symlink COMPLETED "Created $dst -> $src"
}
detect_distro(){
  [[ -r /etc/os-release ]] || return 1
  . /etc/os-release
  # The trailing newline matters: `read` returns 1 on EOF even after filling the
  # variables, which aborts the whole script under `set -e`.
  printf '%s|%s|%s\n' "${ID:-}" "${VERSION_CODENAME:-}" "${VERSION_ID:-}"
}
install_postgres(){
  local major="$1" distro codename version package
  IFS='|' read -r distro codename version < <(detect_distro) || { echo "Could not detect the OS from /etc/os-release." >&2; return 1; }
  if command -v apt-get >/dev/null 2>&1; then
    [[ "$distro" == ubuntu || "$distro" == debian ]] || { echo "APT install branch supports Ubuntu and Debian only; detected $distro" >&2; return 1; }
    export DEBIAN_FRONTEND=noninteractive
    case "$distro:$codename" in
      ubuntu:jammy|ubuntu:noble|ubuntu:resolute|debian:bullseye|debian:bookworm|debian:trixie) ;;
      *) echo "Unsupported $distro codename for PGDG: $codename" >&2; return 1;;
    esac
    sudo_run apt-get update
    sudo_run apt-get install -y postgresql-common ca-certificates
    local setup="/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh"
    [[ -x "$setup" ]] || { echo "PGDG setup script missing: $setup" >&2; return 1; }
    # The PGDG helper is interactive ("Press Enter to continue") and runs under
    # `set -e`. The runner supplies /dev/null on stdin, so its `read` fails and
    # the helper aborts with exit 1. Feed it the newline it waits for.
    printf '\n' | sudo_run "$setup" || { ERROR_MESSAGE="PGDG repository setup failed (the helper prompts for confirmation and stdin is not a terminal). Check /etc/apt/sources.list.d/pgdg.list, then re-run."; return 1; }
    sudo_run apt-get update
    package="postgresql-$major"
    local candidate
    # Read apt-cache's whole output. `awk '... {print; exit}'` closes the pipe
    # early, apt-cache then dies of SIGPIPE, and under `set -o pipefail` the
    # assignment fails with exit 141 even though the candidate was found.
    candidate="$(apt-cache policy "$package" 2>/dev/null | awk '/Candidate:/ && c == "" {c = $2} END {print c}')"
    [[ -n "$candidate" && "$candidate" != "(none)" ]] || { echo "Package $package unavailable for $codename" >&2; return 1; }
    sudo_run apt-get install -y "$package"
  elif command -v dnf >/dev/null 2>&1; then
    sudo_run dnf install -y "postgresql${major}-server" "postgresql${major}"
  elif command -v yum >/dev/null 2>&1; then
    sudo_run yum install -y "postgresql${major}-server" "postgresql${major}"
  else
    echo "Supported package managers: apt-get (Ubuntu, Debian), dnf, yum." >&2; return 1
  fi
}
write_systemd_unit(){
  local name="$1" data="$2" bin="$3" port="$4" unit="/etc/systemd/system/postgresql-${name}.service"
  sudo_run tee "$unit" >/dev/null <<EOF
[Unit]
Description=PostgreSQL instance ${name}
After=network.target

[Service]
Type=forking
User=postgres
Group=postgres
ExecStart=${bin}/pg_ctl -D ${data} -l ${data}/server.log -o "-p ${port}" start
ExecStop=${bin}/pg_ctl -D ${data} stop -m fast
ExecReload=${bin}/pg_ctl -D ${data} reload
PIDFile=${data}/postmaster.pid
TimeoutStartSec=120
TimeoutStopSec=120

[Install]
WantedBy=multi-user.target
EOF
  sudo_run systemctl daemon-reload
  sudo_run systemctl enable "postgresql-${name}.service"
}
run_psql_as_postgres(){
  local bin="$1" port="$2" db="$3" sql="$4"
  if command -v runuser >/dev/null 2>&1; then sudo_run runuser -u postgres -- "$bin/psql" -h localhost -p "$port" -d "$db" -tAc "$sql"
  else
    # Shell-escape every value: SQL contains single quotes, which would break
    # (and make injectable) a hand-built single-quoted command string.
    local qbin qport qdb qsql
    printf -v qbin '%q' "$bin/psql"; printf -v qport '%q' "$port"
    printf -v qdb '%q' "$db"; printf -v qsql '%q' "$sql"
    sudo_run su -s /bin/sh postgres -c "$qbin -h localhost -p $qport -d $qdb -tAc $qsql"
  fi
}
save_status(){
  local state="$1"
  python3 - "$STATUS_FILE" "$state" "$STARTED_AT" "$ERROR_MESSAGE" "${COMPLETED[*]}" "${SKIPPED[*]}" "${FAILED[*]}" <<'PY'
import json,sys,datetime,socket,os
p,state,start,error,done,skip,failed=sys.argv[1:]
obj={"software":"PostgreSQL","status":state,"host_name":socket.gethostname(),"started_at_utc":start,"finished_at_utc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"completed_steps":done.split() if done else [],"skipped_steps":skip.split() if skip else [],"failed_steps":failed.split() if failed else [],"error":error or None}
tmp=p+".tmp"
with open(tmp,"w") as f: json.dump(obj,f,indent=2)
os.replace(tmp,p)
PY
}
callback(){
  local state="$1"
  [[ -n "$BACKEND_STATUS_ENDPOINT" ]] || return 0
  command -v curl >/dev/null 2>&1 || { log "curl missing; backend summary skipped." WARN; return 0; }
  local payload
  payload="$(python3 - "$state" "$STARTED_AT" "$ERROR_MESSAGE" "${COMPLETED[*]}" "${SKIPPED[*]}" "${FAILED[*]}" <<'PY'
import json,sys,datetime,socket
s,start,err,done,skip,failed=sys.argv[1:]
print(json.dumps({"software":"PostgreSQL","status":s,"host_name":socket.gethostname(),"started_at_utc":start,"completed_at_utc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"completed_steps":done.split() if done else [],"skipped_steps":skip.split() if skip else [],"failed_steps":failed.split() if failed else [],"error":err or None}))
PY
)"
  curl -fsS --max-time 20 -X POST "$BACKEND_STATUS_ENDPOINT" ${API_TOKEN:+-H "Authorization: Bearer $API_TOKEN"} -H "Content-Type: application/json" -d "$payload" >/dev/null || return 1
  audit backend_callback "POST completion summary" COMPLETED
}

main(){
  need_cmd python3; need_cmd systemctl; need_cmd df
  [[ -f "$CONFIG_PATH" ]] || { echo "Config file not found: $CONFIG_PATH" >&2; return 1; }
  python3 -m json.tool "$CONFIG_PATH" >/dev/null
  local major db_name db_user db_pass_env admin_pass_env db_password admin_password default_port multi count storage
  major="$(cfg postgresql.version 0)"; db_name="$(cfg postgresql.database.name cloudhedge)"; db_user="$(cfg postgresql.database.user cloudhedge)"
  db_pass_env="$(cfg postgresql.database.password_env PG_APP_PASSWORD)"; admin_pass_env="$(cfg postgresql.admin_password_env PG_ADMIN_PASSWORD)"
  default_port="$(cfg postgresql.default_port 5432)"; multi="$(cfg postgresql.multiple_instances.enabled false)"; count="$(cfg postgresql.multiple_instances.count 1)"
  storage="$(cfg postgresql.storage_required_bytes 0)"
  [[ "$major" =~ ^(14|15|16|17|18)$ ]] || { echo "postgresql.version must be 14,15,16,17,18" >&2; return 1; }
  [[ "$count" =~ ^[1-9][0-9]*$ ]] || { echo "multiple_instances.count must be >= 1" >&2; return 1; }
  as_bool "$multi" || count=1
  db_password="${!db_pass_env:-}"; admin_password="${!admin_pass_env:-}"
  [[ -n "$db_password" ]] || { echo "Set application role secret in environment variable $db_pass_env." >&2; return 1; }
  [[ "$db_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && "$db_user" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "database.name and database.user must be simple PostgreSQL identifiers." >&2; return 1; }
  local instances_json
  instances_json="$(cfg_json postgresql.instances 2>/dev/null || echo '[]')"
  mapfile -t names < <(python3 - "$instances_json" "$count" "$default_port" <<'PY'
import json,sys
a=json.loads(sys.argv[1]); n=int(sys.argv[2]); default=int(sys.argv[3])
if len(a)<n:
    if n==1 and not a: a=[{"name":"main","port":default,"data_directory":"/var/lib/postgresql/data"}]
    else: raise SystemExit(f"instances array must contain {n} entries")
for x in a[:n]:
    print(x.get("name",""))
PY
)
  mapfile -t ports < <(python3 - "$instances_json" "$count" "$default_port" <<'PY'
import json,sys
a=json.loads(sys.argv[1]); n=int(sys.argv[2]); default=int(sys.argv[3])
if len(a)<n:
    if n==1 and not a: a=[{"name":"main","port":default}]
    else: raise SystemExit(1)
for x in a[:n]: print(int(x.get("port") or default))
PY
)
  mapfile -t data_dirs < <(python3 - "$instances_json" "$count" <<'PY'
import json,sys
a=json.loads(sys.argv[1]); n=int(sys.argv[2])
if len(a)<n:
    if n==1 and not a: a=[{"data_directory":"/var/lib/postgresql/data"}]
    else: raise SystemExit(1)
for x in a[:n]: print(x.get("data_directory",""))
PY
)
  mapfile -t svc_names < <(python3 - "$instances_json" "$count" "$major" <<'PY'
import json,sys
a=json.loads(sys.argv[1]); n=int(sys.argv[2]); m=sys.argv[3]
if len(a)<n:
    if n==1 and not a: a=[{"name":"main"}]
    else: raise SystemExit(1)
for x in a[:n]: print(x.get("service_name",f"postgresql-{x.get('name','instance')}"))
PY
)
  [[ "${#names[@]}" -eq "$count" && "${#ports[@]}" -eq "$count" && "${#data_dirs[@]}" -eq "$count" ]] || { echo "Invalid instances configuration." >&2; return 1; }
  local unique_count; unique_count="$(printf '%s\n' "${ports[@]}"|sort -u|wc -l)"
  [[ "$unique_count" -eq "$count" ]] || { echo "Multiple instances require unique ports. Omitted ports use default $default_port; specify distinct ports to avoid collision." >&2; return 1; }

  local server_bin=""
  for p in "/usr/lib/postgresql/$major/bin" "/usr/pgsql-$major/bin" "/usr/local/pgsql/bin"; do
    if [[ -x "$p/initdb" && -x "$p/pg_ctl" && -x "$p/psql" ]]; then server_bin="$p"; break; fi
  done
  if [[ -z "$server_bin" ]]; then
    [[ "$storage" =~ ^[0-9]+$ && "$storage" -gt 0 ]] || { echo "postgresql.storage_required_bytes must be supplied by Backend." >&2; return 1; }
    local system_free required
    system_free="$(get_free_bytes /)"; required=$((storage + storage/5))
    [[ "$system_free" -ge "$required" ]] || { echo "Insufficient free space. Required with 20% headroom=$required bytes; available=$system_free bytes." >&2; return 1; }
    result storage_precheck COMPLETED "required=$storage; free=$system_free"
    install_postgres "$major"
  else
    # Deliberately avoid the phrase "already installed": a client-only psql used
    # to make this branch fire and the AI then told users to keep a server that
    # did not exist.
    result storage_precheck SKIPPED "PostgreSQL $major server binaries present at $server_bin; package installation not required."
  fi
  local bin; bin="$(find_pg_bin "$major")" || { echo "Could not locate PostgreSQL binaries for major $major." >&2; return 1; }
  [[ -x "$bin/initdb" && -x "$bin/pg_ctl" && -x "$bin/psql" ]] || { echo "initdb/pg_ctl/psql missing from $bin." >&2; return 1; }

  ensure_symlink "$(cfg postgresql.symlink.enabled false)" "$(cfg postgresql.symlink.source_path '')" "$(cfg postgresql.symlink.link_path '')"

  local idx name port data svc password_escaped exists role_exists db_exists
  for ((idx=0; idx<count; idx++)); do
    name="${names[$idx]}"; port="${ports[$idx]}"; data="${data_dirs[$idx]}"; svc="${svc_names[$idx]}"
    [[ -n "$name" && -n "$data" ]] || { echo "Each instance needs name and data_directory." >&2; return 1; }
    [[ "$svc" =~ ^[A-Za-z0-9_.@-]+$ ]] || { echo "Invalid service_name: $svc" >&2; return 1; }
    if [[ ! -f "$data/PG_VERSION" ]]; then
      [[ ! -e "$data" || -z "$(ls -A "$data" 2>/dev/null)" ]] || { echo "Data directory exists but is not an initialized cluster: $data" >&2; return 1; }
      sudo_run install -d -o postgres -g postgres "$data"
      local data_need data_free
      data_need="$(cfg postgresql.data_storage_required_bytes 0)"
      if [[ "$data_need" =~ ^[0-9]+$ && "$data_need" -gt 0 ]]; then
        data_free="$(get_free_bytes "$(dirname "$data")")"
        local data_required=$((data_need + data_need/5))
        [[ "$data_free" -ge "$data_required" ]] || { echo "Insufficient space for instance data directory $data. Required with 20% headroom=$data_required; available=$data_free." >&2; return 1; }
        result "data_storage_precheck_$name" COMPLETED "path=$data; required=$data_need; free=$data_free"
      fi
      run_step "initdb_$name" "initdb -D $data" sudo_run runuser -u postgres -- "$bin/initdb" -D "$data" -U postgres --encoding=UTF8
    else
      result "initdb_$name" SKIPPED "Existing initialized cluster preserved."
    fi
    sudo_run chown -R postgres:postgres "$data"
    local conf="$data/postgresql.conf"
    if grep -Eq '^[[:space:]]*port[[:space:]]*=' "$conf"; then
      sudo_run sed -i -E "s/^[[:space:]]*port[[:space:]]*=.*/port = $port/" "$conf"
    else
      echo "port = $port" | sudo_run tee -a "$conf" >/dev/null
    fi
    write_systemd_unit "$name" "$data" "$bin" "$port"
    if systemctl is-active --quiet "postgresql-${name}.service"; then
      result "start_service_$name" SKIPPED "Instance service already active."
    else
      run_step "start_service_$name" "systemctl enable --now postgresql-$name" sudo_run systemctl start "postgresql-${name}.service"
    fi
    # Confirm server is responding on the configured port.
    local attempt=0
    until sudo_run runuser -u postgres -- "$bin/pg_isready" -h 127.0.0.1 -p "$port" >/dev/null 2>&1; do
      ((attempt+=1)); [[ "$attempt" -lt 30 ]] || { echo "PostgreSQL instance $name did not become ready on port $port." >&2; return 1; }; sleep 2
    done
    role_exists="$(run_psql_as_postgres "$bin" "$port" postgres "SELECT 1 FROM pg_roles WHERE rolname='$db_user';" | tr -d '[:space:]')"
    if [[ "$role_exists" == 1 ]]; then
      result "db_user_$name" SKIPPED "Role exists; password preserved."
    else
      password_escaped="${db_password//\'/\'\'}"
      run_psql_as_postgres "$bin" "$port" postgres "CREATE ROLE \"$db_user\" LOGIN PASSWORD '$password_escaped';" >/dev/null
      result "db_user_$name" COMPLETED "Created role $db_user."
    fi
    db_exists="$(run_psql_as_postgres "$bin" "$port" postgres "SELECT 1 FROM pg_database WHERE datname='$db_name';" | tr -d '[:space:]')"
    if [[ "$db_exists" == 1 ]]; then
      result "database_$name" SKIPPED "Database exists; preserved."
    else
      run_psql_as_postgres "$bin" "$port" postgres "CREATE DATABASE \"$db_name\" OWNER \"$db_user\";" >/dev/null
      result "database_$name" COMPLETED "Created database $db_name."
    fi
    # Verify admin connectivity and application database existence without resetting existing role password.
    run_psql_as_postgres "$bin" "$port" "$db_name" "SELECT 1;" >/dev/null
    result "verify_$name" COMPLETED "service=postgresql-$name; port=$port; database=$db_name"
    local remote; remote="$(cfg postgresql.firewall.allow_remote false)"
    if as_bool "$remote"; then
      if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
        if firewall-cmd --query-port="$port/tcp" >/dev/null 2>&1; then result "firewall_$name" SKIPPED "Firewalld rule already exists."
        else sudo_run firewall-cmd --permanent --add-port="$port/tcp"; sudo_run firewall-cmd --reload; result "firewall_$name" COMPLETED "Opened TCP $port in active firewalld."; fi
      elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null|grep '^Status: active' >/dev/null; then
        if ufw status | grep -E "^${port}/tcp" >/dev/null; then result "firewall_$name" SKIPPED "UFW rule already exists."
        else sudo_run ufw allow "$port/tcp"; result "firewall_$name" COMPLETED "Opened TCP $port in active UFW."; fi
      else
        result "firewall_$name" SKIPPED "No active supported firewall detected; no rule added."
      fi
    else
      result "firewall_$name" SKIPPED "Remote access not requested; no inbound rule required."
    fi
  done
  result final_verification COMPLETED "Verified $count PostgreSQL instance(s), database and service readiness."
}

STATE="FAILED"
trap 'rc=$?; if [[ $rc -ne 0 ]]; then ERROR_MESSAGE="${ERROR_MESSAGE:-Command failed: ${BASH_COMMAND} (exit $rc)}"; log "$ERROR_MESSAGE" ERROR; audit workflow "PostgreSQL setup workflow" FAILED "" "$ERROR_MESSAGE"; fi; save_status "$STATE"; callback "$STATE" || log "Backend callback failed; local status retained." WARN; exit $rc' EXIT
# Call main outside a conditional: when a function is used as an `if` test,
# bash disables errexit for its entire dynamic scope and failing commands
# inside it would be silently ignored.
main
STATE="COMPLETED"
log "PostgreSQL setup completed successfully."
exit 0
