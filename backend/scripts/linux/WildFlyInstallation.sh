#!/usr/bin/env bash
# WildFly Linux installation automation
# Supports systemd-based APT/DNF/YUM Linux distributions.
set -Eeuo pipefail
IFS=$'\n\t'
umask 027

CONFIG="${1:-/opt/kubeforge/wildfly/config/worker-config.json}"
ROOT="/opt/kubeforge/wildfly"
mkdir -p "$ROOT"/{logs,audit,status}
LOG="$ROOT/logs/install-$(date +%Y%m%d-%H%M%S).log"
AUDIT="$ROOT/audit/audit-$(date +%Y%m%d-%H%M%S).jsonl"
STATUS="$ROOT/status/status.json"
exec > >(tee -a "$LOG") 2>&1

log(){ printf '[%s] [%s] %s\n' "$(date -Is)" "$1" "$2"; }
audit(){
  python3 - "$1" "$2" "$3" <<'PY' >> "$AUDIT"
import json,sys,datetime
print(json.dumps({"time":datetime.datetime.now(datetime.timezone.utc).isoformat(),"step":sys.argv[1],"result":sys.argv[2],"detail":sys.argv[3]},ensure_ascii=False))
PY
}
status(){ python3 - "$STATUS" "$1" "$2" <<'PY'
import json,sys,datetime
p,s,m=sys.argv[1:]
with open(p,'w') as f: json.dump({"status":s,"message":m,"updated_at":datetime.datetime.now(datetime.timezone.utc).isoformat()},f,indent=2)
PY
}
fail(){ log ERROR "$*"; audit execution failed "$*"; status failed "$*"; exit 1; }
# Writes stdin to $1 only when the content differs. Returns 0 when it wrote, 1 when unchanged.
# Re-runs must not rewrite identical files: an unchanged file means no restart.
# Content comparison uses sha256sum (coreutils): cmp (diffutils) is missing on
# minimal RHEL-family images, which made every file look changed.
same_file(){ [[ -f "$1" && -f "$2" ]] && [[ "$(sha256sum < "$1")" == "$(sha256sum < "$2")" ]]; }
put_file(){ local p="$1" m="${2:-0644}" t; t="$(mktemp)"; cat > "$t"; if same_file "$t" "$p"; then rm -f "$t"; return 1; fi; install -D -m "$m" "$t" "$p"; rm -f "$t"; return 0; }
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
# chown -R only when something below a path is not owned yet; a blanket chown
# on every re-run touches every file of the WildFly tree for nothing.
ensure_owner(){
  local owner="$1" d; shift
  for d in "$@"; do
    if [[ -n "$(find "$d" \( ! -user "${owner%%:*}" -o ! -group "${owner##*:}" \) -print -quit 2>/dev/null)" ]]; then
      chown -R "$owner" "$d"; audit "chown $d" success "$owner"
    else
      audit "chown $d" skipped already_owned
    fi
  done
}
# chmod only when the mode differs (chmod updates ctime even when it is a no-op).
ensure_mode(){ local m="$1" p; shift; for p in "$@"; do [[ "$(stat -c %a "$p")" == "${m#0}" ]] || chmod "$m" "$p"; done; }
[[ $EUID -eq 0 ]] || fail "Run as root or through sudo."
[[ -r /etc/os-release ]] || fail "/etc/os-release not found."
command -v python3 >/dev/null || fail "python3 is required to read JSON configuration."
command -v systemctl >/dev/null || fail "systemd is required; non-systemd systems are unsupported."
command -v curl >/dev/null || fail "curl is required."
command -v tar >/dev/null || fail "tar is required."
command -v sha256sum >/dev/null || fail "sha256sum is required."
[[ -f "$CONFIG" ]] || fail "Config file not found: $CONFIG"

# JSON helper: values are read from the decrypted worker config.
cfg(){ python3 - "$CONFIG" "$1" <<'PY'
import json,sys
v=json.load(open(sys.argv[1]))
for k in sys.argv[2].split('.'):
    v=v.get(k) if isinstance(v,dict) else None
if isinstance(v,(dict,list)): print(json.dumps(v))
elif isinstance(v,bool): print(str(v).lower())
elif v is not None: print(v)
PY
}
cfg_default(){ local v; v="$(cfg "$1")"; if [[ -z "$v" || "$v" == "null" ]]; then printf '%s' "$2"; else printf '%s' "$v"; fi; }

. /etc/os-release
log INFO "Detected OS: ${PRETTY_NAME:-${NAME:-Linux}} / $(uname -m)"
if command -v apt-get >/dev/null 2>&1; then PKG=apt
elif command -v dnf >/dev/null 2>&1; then PKG=dnf
elif command -v yum >/dev/null 2>&1; then PKG=yum
else fail "Supported package manager not found (apt-get, dnf, yum)."; fi
log INFO "Package manager: $PKG"

VERSION="$(cfg wildfly.version)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?\.Final$ ]] || fail "wildfly.version must be an explicit Final release, e.g. 35.0.1.Final."
INSTALL_BASE="$(cfg_default wildfly.install_base /opt)"
JAVA_MAJOR="$(cfg_default wildfly.java_major 17)"
HTTP_BIND="$(cfg_default wildfly.http_bind 0.0.0.0)"
MGMT_BIND="$(cfg_default wildfly.management_bind 127.0.0.1)"
REMOTE="$(cfg_default wildfly.firewall.allow_remote false)"
STORAGE="$(cfg_default wildfly.storage_required_bytes 0)"
DATA_STORAGE="$(cfg_default wildfly.data_storage_required_bytes 0)"
DATA_ROOT="$(cfg wildfly.data_root)"
MGMT_USER="$(cfg_default wildfly.management.username cloudhedge)"
MGMT_PASS_ENV="$(cfg wildfly.management.password_env)"
MGMT_PASS="${!MGMT_PASS_ENV:-}"
BACKEND_ENDPOINT_ENV="$(cfg backend.endpoint_env)"
BACKEND_TOKEN_ENV="$(cfg backend.token_env)"
BACKEND_ENDPOINT="${!BACKEND_ENDPOINT_ENV:-}"
BACKEND_TOKEN="${!BACKEND_TOKEN_ENV:-}"

[[ "$JAVA_MAJOR" =~ ^[0-9]+$ ]] || fail "wildfly.java_major must be numeric."
[[ "$STORAGE" =~ ^[0-9]+$ && "$DATA_STORAGE" =~ ^[0-9]+$ ]] || fail "Storage estimates must be integer bytes."
[[ "$REMOTE" == true || "$REMOTE" == false ]] || fail "wildfly.firewall.allow_remote must be true or false."
[[ -n "$MGMT_PASS_ENV" && -n "$MGMT_PASS" ]] || fail "Set the management password in the configured environment variable; password is not stored in JSON."

ARCHIVE="wildfly-${VERSION}.tar.gz"
DOWNLOAD_URL="https://github.com/wildfly/wildfly/releases/download/${VERSION}/${ARCHIVE}"
FINAL_HOME="$INSTALL_BASE/wildfly-$VERSION"
mkdir -p "$INSTALL_BASE"
free_bytes="$(df -PB1 "$INSTALL_BASE" | awk 'NR==2{print $4}')"
need=$(( STORAGE + STORAGE / 5 ))
(( free_bytes >= need )) || fail "Insufficient free storage: ${free_bytes} bytes available; ${need} required (estimate plus 20% headroom)."
if (( DATA_STORAGE > 0 )); then
  [[ -n "$DATA_ROOT" && "$DATA_ROOT" != null ]] || fail "wildfly.data_root is required when data_storage_required_bytes is set."
  mkdir -p "$DATA_ROOT"
  data_free="$(df -PB1 "$DATA_ROOT" | awk 'NR==2{print $4}')"
  data_need=$(( DATA_STORAGE + DATA_STORAGE / 5 ))
  (( data_free >= data_need )) || fail "Insufficient data volume space."
fi

# Java precheck/install. Existing compatible Java is retained.
if command -v java >/dev/null 2>&1; then
  java_bin="$(readlink -f "$(command -v java)")"
  java_ver="$(java -version 2>&1 | awk -F'"' '/version/ && !d {print $2; d=1}')"
  java_found="${java_ver%%.*}"
  [[ "$java_found" == 1 ]] && java_found="$(echo "$java_ver" | cut -d. -f2)"
else java_found=0; fi
if ! [[ "$java_found" =~ ^[0-9]+$ ]] || (( java_found < JAVA_MAJOR )); then
  log INFO "Installing OpenJDK $JAVA_MAJOR."
  case "$PKG" in
    apt) export DEBIAN_FRONTEND=noninteractive; apt-get update; apt-get install -y "openjdk-${JAVA_MAJOR}-jdk" ;;
    dnf) dnf install -y "java-${JAVA_MAJOR}-openjdk-devel" ;;
    yum) yum install -y "java-${JAVA_MAJOR}-openjdk-devel" ;;
  esac
  command -v java >/dev/null || fail "Java install did not provide java in PATH."
  java_bin="$(readlink -f "$(command -v java)")"
  java_ver="$(java -version 2>&1 | awk -F'"' '/version/ && !d {print $2; d=1}')"
  java_found="${java_ver%%.*}"; [[ "$java_found" == 1 ]] && java_found="$(echo "$java_ver" | cut -d. -f2)"
  [[ "$java_found" =~ ^[0-9]+$ ]] && (( java_found >= JAVA_MAJOR )) || fail "Java version validation failed."
  audit java installed "Java $java_found"
else
  log INFO "Compatible Java $java_found already installed; already done; skipping."
  audit java skipped "Compatible Java $java_found already installed"
fi
JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")"
[[ -x "$JAVA_HOME/bin/java" ]] || fail "JAVA_HOME validation failed."

# WildFly binaries: reuse only a valid matching version; never overwrite an invalid directory.
if [[ -x "$FINAL_HOME/bin/standalone.sh" ]]; then
  log INFO "WildFly $VERSION already exists; reusing it."
  audit wildfly_download skipped existing
else
  [[ ! -e "$FINAL_HOME" ]] || fail "$FINAL_HOME exists but is not a valid WildFly installation; refusing to overwrite."
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  curl --fail --location --show-error --retry 3 --connect-timeout 15 -o "$work/$ARCHIVE" "$DOWNLOAD_URL" || fail "WildFly download failed."
  [[ -s "$work/$ARCHIVE" ]] || fail "Downloaded archive is empty."
  expected="$(curl -fsSL --connect-timeout 10 --max-time 20 "${DOWNLOAD_URL}.sha256" 2>/dev/null | awk '!d {print $1; d=1}' || true)"
  actual="$(sha256sum "$work/$ARCHIVE" | awk '{print $1}')"
  if [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]]; then
    [[ "${actual,,}" == "${expected,,}" ]] || fail "WildFly SHA256 mismatch."
  else log WARN "Upstream SHA256 sidecar unavailable; archive fetched over HTTPS but checksum not independently verified."; fi
  stage="$(mktemp -d "$INSTALL_BASE/.wildfly-stage.XXXXXX")"
  tar -tzf "$work/$ARCHIVE" >/dev/null || fail "Archive integrity check failed."
  tar --no-same-owner -xzf "$work/$ARCHIVE" -C "$stage"
  [[ -x "$stage/wildfly-$VERSION/bin/standalone.sh" ]] || fail "Archive layout did not match expected WildFly home."
  mv "$stage/wildfly-$VERSION" "$FINAL_HOME"
  rmdir "$stage" 2>/dev/null || true
  audit wildfly_download success "$VERSION"
fi

# Dedicated service identity; existing account/group is preserved.
if getent group wildfly >/dev/null && id wildfly >/dev/null 2>&1; then
  log INFO "wildfly service account already exists; already done; skipping."
  audit wildfly_user skipped exists
else
  getent group wildfly >/dev/null || groupadd --system wildfly
  id wildfly >/dev/null 2>&1 || useradd --system --gid wildfly --home-dir "$INSTALL_BASE/wildfly" --no-create-home --shell /usr/sbin/nologin wildfly
  audit wildfly_user success created
fi
ensure_owner wildfly:wildfly "$FINAL_HOME"
ensure_mode 0750 "$FINAL_HOME" "$FINAL_HOME/bin/standalone.sh"

# Validate independent instance definitions and unique names/ports.
INSTANCES="$(cfg wildfly.instances)"
python3 - "$INSTANCES" <<'PY' || fail "Invalid wildfly.instances configuration."
import json,sys
items=json.loads(sys.argv[1])
if not isinstance(items,list) or not items: raise SystemExit("wildfly.instances must be a non-empty array")
names=set(); ports=set()
for x in items:
 n=x.get("name"); p=x.get("http_port")
 if not n or not isinstance(p,int) or p<1 or p>65535: raise SystemExit("Every instance requires a name and valid http_port")
 if n in names or p in ports: raise SystemExit("Instance names and HTTP ports must be unique")
 names.add(n); ports.add(p)
 if p < 8080: raise SystemExit("http_port must be >= 8080 because WildFly uses a non-negative socket port offset.")
PY

# Optional symlink. Both paths must be configured; never replace a conflicting path.
LINK_SOURCE="$(cfg wildfly.symlink.source_path)"
LINK_DEST="$(cfg wildfly.symlink.link_path)"
if [[ -n "$LINK_SOURCE" || -n "$LINK_DEST" ]]; then
  [[ -n "$LINK_SOURCE" && "$LINK_SOURCE" != null && -n "$LINK_DEST" && "$LINK_DEST" != null ]] || fail "Both symlink.source_path and symlink.link_path are required."
  [[ -e "$LINK_SOURCE" ]] || fail "Symlink source does not exist: $LINK_SOURCE"
  if [[ -L "$LINK_DEST" && "$(readlink -f "$LINK_DEST")" == "$(readlink -f "$LINK_SOURCE")" ]]; then
    audit symlink skipped already_correct
  elif [[ -e "$LINK_DEST" || -L "$LINK_DEST" ]]; then
    fail "Symlink destination exists and is not the requested link; refusing to replace it."
  else
    mkdir -p "$(dirname "$LINK_DEST")"
    ln -s "$LINK_SOURCE" "$LINK_DEST"
    audit symlink success "$LINK_DEST -> $LINK_SOURCE"
  fi
fi

# A previous run or a manual start can leave the same WildFly instance listening
# on its configured port. Confirm the listener belongs to this installation
# before treating the port as a foreign conflict; otherwise a re-run would fail
# even though the requested service is already up.
port_owned_by_this_instance() {
  local port="$1" base="$2" pid args
  pid="$(ss -ltnp 2>/dev/null | awk -v p=":${port}" '$4 ~ (p "$") && !d { print; d=1 }' | grep -oE 'pid=[0-9]+' | sed -n 1p | cut -d= -f2)"
  [[ -n "$pid" ]] || return 1
  args="$(tr '\0' '\n' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  # Require the exact server base dir this instance uses. A WildFly installed
  # under $FINAL_HOME but started on some other base/default is not this
  # instance and must stay a reported port conflict.
  grep -qxF -- "-Djboss.server.base.dir=$base" <<<"$args" || return 1
  grep -qi 'java' <<<"$args" || return 1
  return 0
}

# Configure each instance with isolated JBOSS_BASE and port offset; per-instance service.
while IFS= read -r item; do
  name="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["name"])' "$item")"
  port="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["http_port"])' "$item")"
  base="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get("base_dir",""))' "$item")"
  offset=$((port-8080))
  [[ -n "$base" ]] || base="$INSTALL_BASE/wildfly-instances/$name"
  svc="wildfly-${name}.service"
  [[ "$name" =~ ^[A-Za-z0-9_.-]+$ ]] || fail "Invalid instance name: $name"
  already_running=no
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -E "[:.]${port}$" >/dev/null; then
    if systemctl is-active --quiet "$svc"; then
      already_running=yes
    elif port_owned_by_this_instance "$port" "$base"; then
      log INFO "WildFly instance $name is already listening on $port; reusing the running process."
      audit "instance_$name" skipped already_running
      already_running=yes
    else
      fail "HTTP port $port is already in use by another process."
    fi
  fi
  # Any change to this instance's unit or management realm sets changed=1,
  # which is the only thing that restarts an already-running instance.
  changed=0; unit_changed=0
  # The standalone tree is copied INTO $base, so its configuration lives at
  # $base/configuration (the old check looked for $base/standalone/configuration,
  # never found it, and re-copied the pristine tree over the instance config on
  # every re-run, wiping the management user).
  if [[ ! -d "$base/configuration" ]]; then
    mkdir -p "$base"
    cp -a "$FINAL_HOME/standalone/." "$base/"
    changed=1
  else
    log INFO "Existing instance data/configuration for $name will be preserved; already done; skipping copy."
    audit "instance_copy_$name" skipped exists
  fi
  mkdir -p "$base"/{data,log,tmp,deployments}
  # umask 027 creates the default instances folder as 0750 root:root, so the
  # wildfly user could not reach its own base dir and every start failed.
  inst_parent="$INSTALL_BASE/wildfly-instances"
  if [[ "$base" == "$inst_parent/$name" ]]; then ensure_mode 0755 "$inst_parent"; fi
  ensure_owner wildfly:wildfly "$base"
  # Add management user to this instance's own management realm if absent.
  users_file="$base/configuration/mgmt-users.properties"
  user_state=missing
  if grep -Eq "^${MGMT_USER//./\\.}=" "$users_file" 2>/dev/null; then
    # The realm stores HEX(MD5(user:ManagementRealm:password)). Compare it so a
    # re-run with a new password updates it and an unchanged one is skipped.
    # The password reaches python through the environment, never argv.
    if KF_MGMT_PASS="$MGMT_PASS" python3 - "$users_file" "$MGMT_USER" <<'PY'
import hashlib,os,sys
path,user=sys.argv[1:]
want=hashlib.md5(f"{user}:ManagementRealm:{os.environ['KF_MGMT_PASS']}".encode()).hexdigest()
for line in open(path,encoding="utf-8"):
    k,sep,v=line.strip().partition("=")
    if sep and k==user and v.lower()==want: raise SystemExit(0)
raise SystemExit(1)
PY
    then user_state=current; else user_state=stale; fi
  fi
  if [[ "$user_state" == current ]]; then
    log INFO "Management user already exists for $name with the configured password; already done; skipping."
    audit "mgmt_user_$name" skipped already_configured
  else
    [[ "$user_state" == stale ]] && log INFO "Management user exists for $name with a different password; updating it."
    # add-user.sh receives the password through a short-lived protected file, not JSON.
    secret_file="$(mktemp "$ROOT/status/.mgmt-secret.XXXXXX")"
    chmod 0600 "$secret_file"
    printf '%s\n' "$MGMT_PASS" > "$secret_file"
    if ! "$FINAL_HOME/bin/add-user.sh" -u "$MGMT_USER" -p "$(cat "$secret_file")" -sc "$base/configuration" -r ManagementRealm -s; then
      rm -f "$secret_file"; fail "Management user creation failed for instance $name."
    fi
    rm -f "$secret_file"
    changed=1
    audit "mgmt_user_$name" success "$user_state"
  fi
  ensure_owner wildfly:wildfly "$base"
  ensure_mode 0750 "$base/configuration"
  unit_file="/etc/systemd/system/$svc"
  unit_tmp="$(mktemp)"
  cat > "$unit_tmp" <<UNIT
[Unit]
Description=WildFly instance $name
Wants=network-online.target
After=network-online.target
[Service]
Type=simple
User=wildfly
Group=wildfly
Environment="JAVA_HOME=$JAVA_HOME"
Environment="JBOSS_HOME=$FINAL_HOME"
WorkingDirectory=$FINAL_HOME
ExecStart=$FINAL_HOME/bin/standalone.sh -Djboss.server.base.dir=$base -Djboss.socket.binding.port-offset=$offset -b=$HTTP_BIND -bmanagement=$MGMT_BIND
Restart=on-failure
RestartSec=5
TimeoutStartSec=180
TimeoutStopSec=60
SuccessExitStatus=143
UMask=0027
LimitNOFILE=65536
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
  # Back up the previous unit only when it is about to be replaced; keep its mode.
  unit_mode=0640
  if [[ -f "$unit_file" ]]; then
    unit_mode="$(stat -c %a "$unit_file")"
    same_file "$unit_tmp" "$unit_file" || cp "$unit_file" "$ROOT/status/${svc}.previous"
  fi
  if put_file "$unit_file" "$unit_mode" < "$unit_tmp"; then
    changed=1; unit_changed=1
    audit "unit_$name" success "$svc written"
  else
    log INFO "$svc unit already up to date; already done; skipping."
    audit "unit_$name" skipped unchanged
  fi
  rm -f "$unit_tmp"
  if (( unit_changed )); then systemctl daemon-reload; else audit "daemon_reload_$name" skipped "unit unchanged"; fi
  if systemctl is-enabled --quiet "$svc" 2>/dev/null; then
    log INFO "$svc already enabled; already done; skipping."
    audit "enable_$name" skipped already_enabled
  else
    systemctl enable "$svc"
  fi
  if (( ! changed )) && stale_service "$svc" "$unit_file" "$base/configuration/mgmt-users.properties"; then changed=1; fi
  wait_service=yes
  if [[ "$already_running" == yes ]]; then
    if systemctl is-active --quiet "$svc" && (( changed )); then
      systemctl restart "$svc"
    elif systemctl is-active --quiet "$svc"; then
      log INFO "$svc already active with current configuration; already done; skipping restart."
      audit "service_$name" skipped "active, configuration unchanged"
    else
      # The listener was started outside this unit (manual start or a previous
      # unit). Do not kill it: the requested instance is already serving.
      wait_service=no
      log INFO "Instance $name will keep its existing process on port $port."
    fi
  elif systemctl is-active --quiet "$svc"; then
    # Active but not listening on the configured port (port changed, or the
    # process is not serving): a restart applies the unit / recovers it.
    systemctl restart "$svc"
  else systemctl start "$svc"; fi
  ready=no
  for _ in $(seq 1 60); do
    if [[ "$wait_service" == yes ]] && ! systemctl is-active --quiet "$svc"; then sleep 2; continue; fi
    if ss -ltn 2>/dev/null | grep -E ":${port}[[:space:]]" >/dev/null; then ready=yes; break; fi
    sleep 2
  done
  [[ "$ready" == yes ]] || { journalctl -u "$svc" -n 60 --no-pager || true; fail "Instance $name failed to become ready on port $port."; }
  audit "instance_$name" success "service=$svc port=$port base=$base offset=$offset"
  log PASS "WildFly instance $name is listening on $port."
done < <(python3 -c 'import json,sys;[print(json.dumps(x)) for x in json.loads(sys.argv[1])]' "$INSTANCES")

# Firewall: only when explicitly requested, only if firewall is already active, only missing HTTP rules.
if [[ "$REMOTE" == true ]]; then
  while IFS= read -r port; do
    if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
      if firewall-cmd --query-port="${port}/tcp" >/dev/null 2>&1; then
        log INFO "Firewall already allows ${port}/tcp; already done; skipping."; audit firewall skipped "http_port=$port already allowed"
      else
        firewall-cmd --permanent --add-port="${port}/tcp"; firewall-cmd --reload
        audit firewall success "http_port=$port"
      fi
    elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep '^Status: active' >/dev/null; then
      if ufw status | grep -E "^${port}/tcp[[:space:]]+ALLOW" >/dev/null; then
        log INFO "Firewall already allows ${port}/tcp; already done; skipping."; audit firewall skipped "http_port=$port already allowed"
      else
        ufw allow "${port}/tcp"
        audit firewall success "http_port=$port"
      fi
    else
      log INFO "No active supported firewall found; skipping firewall rule."
      audit firewall skipped "http_port=$port no active firewall"
    fi
  done < <(python3 -c 'import json,sys;[print(x["http_port"]) for x in json.loads(sys.argv[1])]' "$INSTANCES")
else
  log INFO "Remote HTTP access disabled; firewall unchanged."
  audit firewall skipped remote_access_disabled
fi

status success "WildFly $VERSION instances completed."
log PASS "WildFly installation automation completed."
if [[ -n "$BACKEND_ENDPOINT" ]]; then
  payload="$(python3 - "$VERSION" "$INSTANCES" <<'PY'
import json,sys
print(json.dumps({"status":"completed","software":"WildFly","version":sys.argv[1],"instances":[{"name":x["name"],"http_port":x["http_port"]} for x in json.loads(sys.argv[2])]}))
PY
)"
  if [[ -n "$BACKEND_TOKEN" ]]; then
    curl -fsS -X POST "$BACKEND_ENDPOINT" -H "Content-Type: application/json" -H "Authorization: Bearer $BACKEND_TOKEN" -d "$payload" >/dev/null || log WARN "Backend callback failed; local status retained."
  else
    curl -fsS -X POST "$BACKEND_ENDPOINT" -H "Content-Type: application/json" -d "$payload" >/dev/null || log WARN "Backend callback failed; local status retained."
  fi
fi
unset MGMT_PASS BACKEND_TOKEN
