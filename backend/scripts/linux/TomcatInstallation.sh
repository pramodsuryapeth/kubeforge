#!/usr/bin/env bash
set -Eeuo pipefail

CONFIG="${1:-/opt/kubeforge/tomcat/config/worker-config.json}"
ROOT="/opt/kubeforge/tomcat"
LOG_DIR="$ROOT/logs"
AUDIT_DIR="$ROOT/audit"
STATUS_DIR="$ROOT/status"
mkdir -p "$LOG_DIR" "$AUDIT_DIR" "$STATUS_DIR"
LOG="$LOG_DIR/install-$(date +%Y%m%d-%H%M%S).log"
AUDIT="$AUDIT_DIR/audit-$(date +%Y%m%d-%H%M%S).jsonl"
STATUS="$STATUS_DIR/status.json"
exec > >(tee -a "$LOG") 2>&1

log(){ echo "[$(date -Is)] [$1] $2"; }
audit(){
  python3 - "$1" "$2" "$3" <<'PY' >> "$AUDIT"
import json,sys,datetime
print(json.dumps({"time":datetime.datetime.now(datetime.timezone.utc).isoformat(),"step":sys.argv[1],"result":sys.argv[2],"detail":sys.argv[3]},ensure_ascii=False))
PY
}
fail(){ log ERROR "$*"; audit execution FAILED "$*"; write_status failed "$*"; exit 1; }
run(){ "$@"; local rc=$?; audit "$(printf '%q ' "$@")" "$([ "$rc" -eq 0 ] && echo success || echo failed)" "exit=$rc"; return "$rc"; }
write_status(){
  local state="$1" message="$2"
  python3 - "$STATUS" "$state" "$message" <<'PY'
import json,sys,datetime
p,state,msg=sys.argv[1:]
with open(p,'w') as f: json.dump({"status":state,"message":msg,"updated_at":datetime.datetime.now(datetime.timezone.utc).isoformat()},f,indent=2)
PY
}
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
# on every re-run touches every file of the Tomcat tree for nothing.
ensure_owner(){
  local owner="$1" d; shift
  for d in "$@"; do
    if [[ -n "$(find "$d" \( ! -user "${owner%%:*}" -o ! -group "${owner##*:}" \) -print -quit 2>/dev/null)" ]]; then
      chown -R "$owner" "$d"; audit "chown $d" success "$owner"
    else
      log INFO "Ownership of $d already $owner; already done; skipping."
      audit "chown $d" skipped already_owned
    fi
  done
}
[[ $EUID -eq 0 ]] || fail "Run as root or through sudo."
command -v python3 >/dev/null || fail "python3 is required."
[[ -f "$CONFIG" ]] || fail "Configuration file not found: $CONFIG"
cfg="$(cat "$CONFIG")"
get(){ python3 - "$cfg" "$1" <<'PY'
import json,sys
d=json.loads(sys.argv[1])
v=d
for k in sys.argv[2].split('.'): v=v.get(k,{}) if isinstance(v,dict) else {}
if isinstance(v,dict) and not v: print("")
elif isinstance(v,(dict,list)): print(json.dumps(v))
elif v is not None: print(v)
PY
}
TOMCAT_VERSION="$(get tomcat.version)"
INSTALL_ROOT="$(get tomcat.install_root)"
[[ -n "$TOMCAT_VERSION" && "$TOMCAT_VERSION" != "null" ]] || fail "tomcat.version is required."
[[ -n "$INSTALL_ROOT" && "$INSTALL_ROOT" != "null" ]] || INSTALL_ROOT="/opt"
STORAGE_REQUIRED="$(get tomcat.storage_required_bytes)"
[[ "$STORAGE_REQUIRED" =~ ^[0-9]+$ ]] || STORAGE_REQUIRED=0
DATA_REQUIRED="$(get tomcat.data_storage_required_bytes)"
[[ "$DATA_REQUIRED" =~ ^[0-9]+$ ]] || DATA_REQUIRED=0
ALLOW_REMOTE="$(get tomcat.firewall.allow_remote)"; ALLOW_REMOTE="${ALLOW_REMOTE,,}"
MANAGER_USER="$(get tomcat.manager.username)"
# Tomcat ships the Manager app reachable from localhost only. KubeForge users
# open it from their own machine, so allow other hosts unless explicitly off;
# the app stays protected by the manager username/password.
MANAGER_REMOTE="$(get tomcat.manager.allow_remote)"; MANAGER_REMOTE="${MANAGER_REMOTE,,}"
[[ "$MANAGER_REMOTE" == false ]] || MANAGER_REMOTE=true
MANAGER_PASSWORD_ENV="$(get tomcat.manager.password_env)"
MANAGER_PASSWORD="${!MANAGER_PASSWORD_ENV:-}"
BACKEND_ENDPOINT_ENV="$(get backend.endpoint_env)"
BACKEND_TOKEN_ENV="$(get backend.token_env)"
BACKEND_ENDPOINT="${!BACKEND_ENDPOINT_ENV:-}"
BACKEND_TOKEN="${!BACKEND_TOKEN_ENV:-}"

mkdir -p "$INSTALL_ROOT"
free_bytes="$(df -PB1 "$INSTALL_ROOT" | awk 'NR==2{print $4}')"
required_with_headroom=$(( STORAGE_REQUIRED + STORAGE_REQUIRED / 5 ))
(( free_bytes >= required_with_headroom )) || fail "Insufficient free space: need ${required_with_headroom} bytes including 20% headroom."
if [[ "$DATA_REQUIRED" -gt 0 ]]; then
  data_root="$(get tomcat.data_root)"
  [[ -n "$data_root" && "$data_root" != "null" ]] || fail "tomcat.data_root required when data_storage_required_bytes is set."
  mkdir -p "$data_root"
  data_free="$(df -PB1 "$data_root" | awk 'NR==2{print $4}')"
  (( data_free >= DATA_REQUIRED + DATA_REQUIRED/5 )) || fail "Insufficient data volume space."
fi

command -v systemctl >/dev/null || fail "systemd is required."
REQUIRED_JAVA="$(get tomcat.java_required_major)"
[[ "$REQUIRED_JAVA" =~ ^[0-9]+$ ]] || REQUIRED_JAVA=17
if ! command -v java >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    run apt-get update || fail "apt metadata update failed."
    run apt-get install -y "openjdk-${REQUIRED_JAVA}-jdk" || fail "Java package installation failed."
  elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y "java-${REQUIRED_JAVA}-openjdk-devel" || fail "Java package installation failed."
  elif command -v yum >/dev/null 2>&1; then
    run yum install -y "java-${REQUIRED_JAVA}-openjdk-devel" || fail "Java package installation failed."
  else
    fail "Java is missing and no supported package manager (apt/dnf/yum) was found."
  fi
else
  log INFO "Java already installed; already done; skipping package install."
  audit java skipped "$(command -v java)"
fi
JAVA_BIN="$(readlink -f "$(command -v java)")"
JAVA_HOME="$(dirname "$(dirname "$JAVA_BIN")")"
JAVA_VERSION_RAW="$(java -version 2>&1 | sed -n '1s/.*version "\([^"]*\)".*/\1/p')"
JAVA_VERSION="${JAVA_VERSION_RAW%%.*}"
if [[ "$JAVA_VERSION_RAW" == 1.* ]]; then JAVA_VERSION="$(echo "$JAVA_VERSION_RAW" | cut -d. -f2)"; fi
[[ "$JAVA_VERSION" =~ ^[0-9]+$ ]] || fail "Could not determine Java version."
if (( JAVA_VERSION < REQUIRED_JAVA )); then
  fail "Java $JAVA_VERSION is below required Java $REQUIRED_JAVA. Install the required major version and rerun."
fi

# Tomcat archive URL is derived from the selected major/minor branch.
case "$TOMCAT_VERSION" in
  11.*) BRANCH=tomcat-11 ;;
  10.1.*|10.0.*) BRANCH=tomcat-10 ;;
  9.*) BRANCH=tomcat-9 ;;
  8.5.*|8.0.*) BRANCH=tomcat-8 ;;
  *) fail "Unsupported Tomcat version branch: $TOMCAT_VERSION" ;;
esac
ARCHIVE="apache-tomcat-${TOMCAT_VERSION}.tar.gz"
URL="https://archive.apache.org/dist/tomcat/${BRANCH}/v${TOMCAT_VERSION}/bin/${ARCHIVE}"
SHARED_HOME="$INSTALL_ROOT/apache-tomcat-${TOMCAT_VERSION}"
if [[ ! -x "$SHARED_HOME/bin/catalina.sh" ]]; then
  tmp="$(mktemp)"
  log INFO "Downloading $URL"
  curl -fL "$URL" -o "$tmp" || fail "Tomcat download failed."
  # Verify SHA512 when Apache publishes the checksum; fail closed on mismatch.
  if curl -fsSL "${URL}.sha512" -o "${tmp}.sha512"; then
    expected="$(awk '{print tolower($1); exit}' "${tmp}.sha512")"
    actual="$(sha512sum "$tmp" | awk '{print tolower($1)}')"
    [[ "$expected" == "$actual" ]] || fail "Tomcat SHA512 checksum mismatch."
  else
    log WARN "SHA512 checksum unavailable; continuing with HTTPS download."
  fi
  tar -xzf "$tmp" -C "$INSTALL_ROOT" || fail "Tomcat extraction failed."
  rm -f "$tmp" "${tmp}.sha512"
  audit download_extract success "$TOMCAT_VERSION"
else
  log INFO "Tomcat binaries already exist; skipping download."
  audit download_extract skipped "Existing $SHARED_HOME"
fi

# Ensure service account exists without changing an existing account.
if ! id tomcat >/dev/null 2>&1; then
  useradd --system --home-dir "$SHARED_HOME" --shell /usr/sbin/nologin tomcat
  audit tomcat_user success created
else
  log INFO "tomcat service account already exists."
  audit tomcat_user skipped exists
fi

instances="$(get tomcat.instances)"
python3 - "$instances" <<'PY' || fail "Invalid tomcat.instances configuration."
import json,sys
items=json.loads(sys.argv[1])
if not isinstance(items,list) or not items: raise SystemExit("tomcat.instances must be a non-empty array")
ports=[]
names=set()
for x in items:
    n=x.get("name"); p=x.get("port")
    if not n or not isinstance(p,int) or p<1024 or p>65535: raise SystemExit("Each instance needs name and valid TCP port")
    if n in names or p in ports: raise SystemExit("Instance names and ports must be unique")
    names.add(n); ports.append(p)
PY
while IFS= read -r inst; do
  name="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["name"])' "$inst")"
  port="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["port"])' "$inst")"
  base_dir="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1]).get("base_dir",""))' "$inst")"
  [[ -n "$base_dir" ]] || base_dir="$INSTALL_ROOT/tomcat-instances/$name"
  service="tomcat-${name}.service"
  # Any change to this instance's unit or config files sets changed=1, which
  # is the only thing that restarts an already-running instance.
  changed=0; unit_changed=0
  mkdir -p "$base_dir"/{conf,logs,temp,webapps,work}
  if [[ -f "$base_dir/conf/server.xml" ]]; then
    log INFO "Instance $name already has server.xml; preserving it (only the configured port is applied)."
  else
    cp -a "$SHARED_HOME/conf/." "$base_dir/conf/"
    changed=1
  fi
  # Exit 3 means server.xml already has these ports: the file is left untouched.
  # Tomcat's stock shutdown (8005) and redirect (8443) ports are always moved,
  # also when the wanted port is the stock 8080: a second instance would clash.
  # A port change on a re-run moves the connector and the ports derived from it.
  xml_rc=0
  python3 - "$base_dir/conf/server.xml" "$port" <<'PYXML' || xml_rc=$?
import sys, xml.etree.ElementTree as ET
path, port = sys.argv[1], int(sys.argv[2])
tree = ET.parse(path)
root = tree.getroot()
connectors = root.findall(".//Connector")
if not connectors:
    raise SystemExit("No Tomcat Connector found in server.xml")
old = connectors[0].get("port", "")
changed = old != str(port)
connectors[0].set("port", str(port))
server = root if root.tag == "Server" else root.find(".//Server")
if server is not None and server.get("port", "").isdigit() and (changed or server.get("port") == "8005") and server.get("port") != str(port + 1):
    server.set("port", str(port + 1))
    changed = True
old_redirect = {"8443"} | ({str(int(old) + 2)} if old.isdigit() else set())
for connector in connectors:
    if connector.get("redirectPort") in old_redirect and connector.get("redirectPort") != str(port + 2):
        connector.set("redirectPort", str(port + 2))
        changed = True
if not changed:
    raise SystemExit(3)
tree.write(path, encoding="UTF-8", xml_declaration=True)
PYXML
  case "$xml_rc" in
    0) changed=1; audit "server_xml_$name" success "port=$port" ;;
    3) log INFO "Instance $name server.xml already uses port $port; already done; skipping."; audit "server_xml_$name" skipped "port=$port already set" ;;
    *) fail "Could not set port $port in $base_dir/conf/server.xml." ;;
  esac
  if [[ ! -f "$base_dir/conf/tomcat-users.xml" ]]; then cp "$SHARED_HOME/conf/tomcat-users.xml" "$base_dir/conf/"; changed=1; fi
  if [[ -n "$MANAGER_USER" && -n "$MANAGER_PASSWORD" ]]; then
    # Build the XML with an XML library: sed interpolation breaks on passwords
    # containing &, \, # or quotes, and does not XML-escape special characters.
    # Exit 3 means the user and password are already in place (file untouched).
    users_rc=0
    python3 - "$base_dir/conf/tomcat-users.xml" "$MANAGER_USER" "$MANAGER_PASSWORD" <<'PYXML' || users_rc=$?
import re, sys, xml.etree.ElementTree as ET
path, user, password = sys.argv[1], sys.argv[2], sys.argv[3]
# Tomcat ships tomcat-users.xml in the http://tomcat.apache.org/xml default
# namespace. ElementTree rewrites that as <ns0:tomcat-users>, a name Tomcat's
# user database does not recognise: it then loads NO users and every Manager
# login fails with 401. Keep the default namespace and put users in it.
ns_match = re.match(r"\{([^}]*)\}", ET.parse(path).getroot().tag)
ns = ns_match.group(1) if ns_match else ""
ET.register_namespace("", ns or "http://tomcat.apache.org/xml")
ET.register_namespace("xsi", "http://www.w3.org/2001/XMLSchema-instance")
tree = ET.parse(path)
root = tree.getroot()
q = (lambda name: "{%s}%s" % (ns, name)) if ns else (lambda name: name)
# Repair files written by earlier KubeForge versions (un-namespaced children).
for node in list(root):
    if isinstance(node.tag, str) and node.tag in ("user", "role", "group") and ns:
        node.tag = q(node.tag)
# Tomcat's guidance: a manager-gui user must not also hold manager-script
# (CSRF protection only covers the HTML interface).
roles = "manager-gui,manager-status"
existing = [node for node in root.findall(q("user")) if node.get("username") == user]
if existing:
    # The form is the source of truth: a re-run with a new password must work.
    for node in existing:
        node.set("password", password)
        node.set("roles", roles)
else:
    ET.SubElement(root, q("user"), {"username": user, "password": password, "roles": roles})
import io
buf = io.BytesIO()
tree.write(buf, encoding="UTF-8", xml_declaration=True)
with open(path, "rb") as f:
    if f.read() == buf.getvalue():
        raise SystemExit(3)
tree.write(path, encoding="UTF-8", xml_declaration=True)
PYXML
    case "$users_rc" in
      0) changed=1; audit "manager_user_$name" success "user=$MANAGER_USER" ;;
      3) log INFO "Instance $name manager user already configured; already done; skipping."; audit "manager_user_$name" skipped already_configured ;;
      *) fail "Could not configure the Tomcat manager user for instance $name." ;;
    esac
  fi

  # Each instance has its own CATALINA_BASE whose webapps/ starts empty, so
  # nothing (not even the welcome page or /manager/html) was deployed: every
  # URL returned 404. Deploy the shipped ROOT and Manager apps from the shared
  # Tomcat home through context descriptors, without copying them.
  ctx_dir="$base_dir/conf/Catalina/localhost"
  mkdir -p "$ctx_dir"
  if [[ ! -e "$base_dir/webapps/ROOT" && ! -f "$ctx_dir/ROOT.xml" && -d "$SHARED_HOME/webapps/ROOT" ]]; then
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<Context docBase="%s/webapps/ROOT" />\n' "$SHARED_HOME" > "$ctx_dir/ROOT.xml"
    changed=1
    audit "root_app_$name" success "deployed welcome page"
  else
    log INFO "Instance $name welcome page already deployed or provided; already done; skipping."
    audit "root_app_$name" skipped present
  fi
  if [[ -n "$MANAGER_USER" && -n "$MANAGER_PASSWORD" ]]; then
    [[ -f "$SHARED_HOME/webapps/manager/META-INF/context.xml" ]] || fail "Tomcat Manager app is missing from $SHARED_HOME/webapps/manager."
    # Start from the context.xml Tomcat ships for this version, point it at the
    # shared app and drop the localhost-only valve when remote access is allowed.
    # Rendered to a temp file and installed only when it differs.
    mgr_tmp="$(mktemp)"
    python3 - "$SHARED_HOME/webapps/manager/META-INF/context.xml" "$mgr_tmp" "$SHARED_HOME/webapps/manager" "$MANAGER_REMOTE" <<'PYXML' || { rm -f "$mgr_tmp"; fail "Could not configure the Tomcat Manager app for instance $name."; }
import sys, xml.etree.ElementTree as ET
src, dest, doc_base, remote = sys.argv[1:]
tree = ET.parse(src)
ctx = tree.getroot()
ctx.set("docBase", doc_base)
for valve in list(ctx.findall("Valve")):
    if valve.get("className", "").endswith("RemoteAddrValve") and remote == "true":
        ctx.remove(valve)
tree.write(dest, encoding="UTF-8", xml_declaration=True)
PYXML
    if put_file "$ctx_dir/manager.xml" 0644 < "$mgr_tmp"; then
      changed=1
      audit "manager_app_$name" success "remote=$MANAGER_REMOTE"
    else
      log INFO "Instance $name Manager context already up to date; already done; skipping."
      audit "manager_app_$name" skipped "remote=$MANAGER_REMOTE unchanged"
    fi
    rm -f "$mgr_tmp"
  fi
  ensure_owner tomcat:tomcat "$base_dir" "$SHARED_HOME"
  if put_file "/etc/systemd/system/$service" 0644 <<EOF
[Unit]
Description=Apache Tomcat instance $name
After=network.target

[Service]
Type=forking
User=tomcat
Group=tomcat
Environment=JAVA_HOME=$JAVA_HOME
Environment=CATALINA_HOME=$SHARED_HOME
Environment=CATALINA_BASE=$base_dir
Environment=CATALINA_PID=$base_dir/temp/tomcat.pid
ExecStart=$SHARED_HOME/bin/startup.sh
ExecStop=$SHARED_HOME/bin/shutdown.sh
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
  then
    changed=1; unit_changed=1
    audit "unit_$name" success "$service written"
  else
    log INFO "$service unit already up to date; already done; skipping."
    audit "unit_$name" skipped unchanged
  fi
  if (( unit_changed )); then
    systemctl daemon-reload
  else
    audit "daemon_reload_$name" skipped "unit unchanged"
  fi
  if systemctl is-enabled --quiet "$service" 2>/dev/null; then
    log INFO "$service already enabled; already done; skipping."
    audit "enable_$name" skipped already_enabled
  else
    systemctl enable "$service"
  fi
  if (( ! changed )) && stale_service "$service" "$base_dir/conf/server.xml" "$base_dir/conf/tomcat-users.xml" "$ctx_dir" "$ctx_dir/manager.xml" "/etc/systemd/system/$service"; then changed=1; fi
  if systemctl is-active --quiet "$service"; then
    if (( changed )); then
      log INFO "$service already active; restarting to apply configuration."
      systemctl restart "$service"
    else
      log INFO "$service already active with current configuration; already done; skipping restart."
      audit "service_$name" skipped "active, configuration unchanged"
    fi
  else
    systemctl start "$service"
  fi
  for _ in $(seq 1 45); do
    if ss -ltn 2>/dev/null | grep ":${port}[[:space:]]" >/dev/null; then break; fi
    sleep 2
  done
  ss -ltn 2>/dev/null | grep ":${port}[[:space:]]" >/dev/null || fail "$service did not listen on port $port."
  # Listening is not enough: confirm the apps answer, so a broken Manager is
  # reported here instead of by the user's browser.
  if command -v curl >/dev/null 2>&1; then
    code=000
    for _ in $(seq 1 30); do
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${port}/" || true)"
      [[ "$code" == 200 ]] && break
      sleep 2
    done
    [[ "$code" == 200 ]] || log WARN "Instance $name welcome page returned HTTP $code on port $port."
    if [[ -n "$MANAGER_USER" && -n "$MANAGER_PASSWORD" ]]; then
      # Credentials go through a curl config on stdin, never the command line.
      esc_user="${MANAGER_USER//\\/\\\\}"; esc_user="${esc_user//\"/\\\"}"
      esc_pass="${MANAGER_PASSWORD//\\/\\\\}"; esc_pass="${esc_pass//\"/\\\"}"
      for _ in $(seq 1 30); do
        code="$(printf 'user = "%s:%s"\n' "$esc_user" "$esc_pass" | curl -s -K - -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${port}/manager/html" || true)"
        [[ "$code" == 200 || "$code" == 401 || "$code" == 403 ]] && break
        sleep 2
      done
      case "$code" in
        200) log PASS "Manager app answers on http://<vm-ip>:${port}/manager/html" ;;
        401) fail "Tomcat Manager rejected the configured username/password on port $port." ;;
        403) fail "Tomcat Manager on port $port denied access (HTTP 403): check the RemoteAddrValve in $ctx_dir/manager.xml and the manager-gui role." ;;
        *) fail "Tomcat Manager is not available on port $port (HTTP $code); it was not deployed." ;;
      esac
    fi
  fi
  audit "instance_$name" success "service=$service port=$port base=$base_dir"
  log PASS "Instance $name is running on port $port."
done < <(python3 -c 'import json,sys;[print(json.dumps(x)) for x in json.loads(sys.argv[1])]' "$instances")

# Symlink configuration is optional and entirely config-driven.
symlink_source="$(get tomcat.symlink.source_path)"
symlink_link="$(get tomcat.symlink.link_path)"
if [[ -n "$symlink_source" && "$symlink_source" != "null" && -n "$symlink_link" && "$symlink_link" != "null" ]]; then
  [[ -e "$symlink_source" ]] || fail "Symlink source does not exist: $symlink_source"
  if [[ -L "$symlink_link" && "$(readlink -f "$symlink_link")" == "$(readlink -f "$symlink_source")" ]]; then
    log INFO "Correct symlink already exists; skipping."
    audit symlink skipped already_correct
  elif [[ -e "$symlink_link" || -L "$symlink_link" ]]; then
    fail "Symlink destination exists and is not the requested link: $symlink_link"
  else
    mkdir -p "$(dirname "$symlink_link")"
    ln -s "$symlink_source" "$symlink_link"
    audit symlink success "$symlink_link -> $symlink_source"
  fi
elif [[ -n "$symlink_source" || -n "$symlink_link" ]]; then
  fail "Both symlink.source_path and symlink.link_path must be supplied together."
fi

# Only add the required instance port when remote access is explicitly requested and firewall is active.
if [[ "$ALLOW_REMOTE" == "true" ]]; then
  while IFS= read -r port; do
    if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
      if ! firewall-cmd --query-port="${port}/tcp" >/dev/null 2>&1; then
        firewall-cmd --permanent --add-port="${port}/tcp" && firewall-cmd --reload
        audit firewall success "port=$port remote=$ALLOW_REMOTE"
      else
        log INFO "Firewall already allows ${port}/tcp; already done; skipping."; audit firewall skipped "port=$port already allowed"
      fi
    elif command -v ufw >/dev/null 2>&1 && ufw status | grep 'Status: active' >/dev/null; then
      if ! ufw status | grep -E "^${port}/tcp[[:space:]]+ALLOW" >/dev/null; then
        ufw allow "${port}/tcp"
        audit firewall success "port=$port remote=$ALLOW_REMOTE"
      else
        log INFO "Firewall already allows ${port}/tcp; already done; skipping."; audit firewall skipped "port=$port already allowed"
      fi
    else
      log INFO "No active supported firewall detected; no rule added."
      audit firewall skipped "port=$port no active firewall"
    fi
  done < <(python3 -c 'import json,sys;[print(x["port"]) for x in json.loads(sys.argv[1])]' "$instances")
else
  log INFO "Remote access disabled; firewall unchanged."
  audit firewall skipped remote_disabled
fi

write_status success "Tomcat $TOMCAT_VERSION installation validated."
log PASS "Tomcat installation completed."
if [[ -n "$BACKEND_ENDPOINT" ]]; then
  payload="$(python3 - "$TOMCAT_VERSION" "$instances" <<'PY'
import json,sys
print(json.dumps({"status":"completed","software":"Tomcat","version":sys.argv[1],"instances":[{"name":x["name"],"port":x["port"]} for x in json.loads(sys.argv[2])]}))
PY
)"
  curl -fsS -X POST "$BACKEND_ENDPOINT" -H "Content-Type: application/json" ${BACKEND_TOKEN:+-H "Authorization: Bearer $BACKEND_TOKEN"} -d "$payload" >/dev/null || log WARN "Backend completion callback failed; local status is retained."
fi
