#!/usr/bin/env bash
# Docker Installation - Linux (Debian/Ubuntu/RHEL-family and other distributions
# supported by Docker's official convenience installer).
# Expected decrypted worker-config.json:
# {
#   "docker": {
#     "install": true,
#     "storage_required_bytes": 2147483648,
#     "symlink": { "enabled": false, "source_path": "", "link_path": "" }
#   }
# }
# storage_required_bytes is supplied by Backend's package/storage planning.
# Script adds a 20% working-space margin; it does not use a fixed GB threshold.

set -Eeuo pipefail

BASE="${BASE:-/opt/kubeforge/docker}"
CONFIG_PATH="${CONFIG_PATH:-$BASE/config/worker-config.json}"
# Optional: report the result to a backend URL. Without it the result stays in the local status file.
BACKEND_STATUS_ENDPOINT="${BACKEND_STATUS_ENDPOINT:-}"
API_TOKEN="${API_TOKEN:-}"
LOG="$BASE/logs/docker-install.log"
AUDIT="$BASE/audit/docker-install-audit.json"
STATUS="$BASE/status/docker-install-status.json"
TMP_DIR="$BASE/tmp"

mkdir -p "$BASE"/{config,status,logs,audit,tmp}
touch "$LOG"
exec > >(tee -a "$LOG") 2>&1

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
FINAL_STATUS="FAILED"
ERROR_MESSAGE=""
DOCKER_VERSION=""
EVENTS_FILE="$(mktemp)"
trap 'rm -f "$EVENTS_FILE"' EXIT

audit_event() {
    local command="$1" state="$2" exit_code="$3" output="$4" started="$5" ended="$6" error="${7:-}"
    python3 - "$AUDIT" "$command" "$state" "$exit_code" "$output" "$started" "$ended" "$error" <<'PY'
import json,sys,os
path,cmd,state,code,out,start,end,err=sys.argv[1:]
events=[]
if os.path.exists(path):
    try:
        with open(path,encoding="utf-8") as f: events=json.load(f)
    except Exception: pass
events.append({
  "command":cmd,"status":state,
  "exit_code":None if code=="null" else int(code),
  "output":out[-3000:],"error":err,
  "started_at":start,"ended_at":end
})
tmp=path+".tmp"
with open(tmp,"w",encoding="utf-8") as f: json.dump(events,f,indent=2)
os.replace(tmp,path)
PY
}

write_status() {
    local state="$1" message="$2"
    python3 - "$STATUS" "$state" "$message" "$STARTED_AT" "$DOCKER_VERSION" "$AUDIT" <<'PY'
import json,sys,socket,platform,datetime,os
path,state,msg,start,version,audit=sys.argv[1:]
try:
    import subprocess
    ips=subprocess.check_output(["hostname","-I"],text=True,stderr=subprocess.DEVNULL).split()
except Exception: ips=[]
try:
    events=json.load(open(audit,encoding="utf-8"))
except Exception: events=[]
data={
 "component":"DOCKER","hostname":socket.gethostname(),"host_ip":ips,
 "os":platform.platform(),"status":state,"message":msg,
 "docker_version":version or None,"started_at":start,
 "completed_at":datetime.datetime.now(datetime.timezone.utc).isoformat(),
 "commands_executed":events
}
tmp=path+".tmp"
with open(tmp,"w",encoding="utf-8") as f: json.dump(data,f,indent=2)
os.replace(tmp,path)
PY
}

send_backend_response() {
    [[ -n "$BACKEND_STATUS_ENDPOINT" ]] || return 0
    command -v curl >/dev/null 2>&1 || { echo "WARNING: curl missing; backend response skipped."; return 0; }
    python3 - "$STATUS" "$AUDIT" "$FINAL_STATUS" "$ERROR_MESSAGE" <<'PY' > "$TMP_DIR/backend-response.json"
import json,sys,socket,datetime,platform
status_path,audit_path,state,error=sys.argv[1:]
try: status=json.load(open(status_path,encoding="utf-8"))
except Exception: status={}
try: events=json.load(open(audit_path,encoding="utf-8"))
except Exception: events=[]
payload={
 "component":"DOCKER","hostname":socket.gethostname(),
 "host_ip":status.get("host_ip",[]),"os":platform.platform(),
 "status":state,"docker_version":status.get("docker_version"),
 "error":error or None,
 "completed_at":datetime.datetime.now(datetime.timezone.utc).isoformat(),
 "audit_file":audit_path,"status_file":status_path,
 "commands_executed":[{
   "command":e.get("command"),"status":e.get("status"),
   "exit_code":e.get("exit_code"),"started_at":e.get("started_at"),
   "ended_at":e.get("ended_at")
 } for e in events]
}
print(json.dumps(payload))
PY
    if ! curl --fail --silent --show-error --max-time 20 \
        -X POST "$BACKEND_STATUS_ENDPOINT" \
        ${API_TOKEN:+-H "Authorization: Bearer $API_TOKEN"} \
        -H "Content-Type: application/json" \
        --data-binary @"$TMP_DIR/backend-response.json" >/dev/null; then
        echo "WARNING: Backend completion response failed. Local JSON status/audit are retained."
        return 1
    fi
    echo "Backend completion response sent."
}

fail_handler() {
    local rc=$?
    ERROR_MESSAGE="${ERROR_MESSAGE:-Script failed with exit code $rc}"
    FINAL_STATUS="FAILED"
    write_status "$FINAL_STATUS" "$ERROR_MESSAGE" || true
    send_backend_response || true
    exit "$rc"
}
trap fail_handler ERR

run_tracked() {
    local label="$1"; shift
    local started ended output rc
    started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # The ERR trap fires even with errexit disabled for a command substitution.
    # Disable it while capturing a possibly-failing command so the audit record
    # is always written; the caller still receives the non-zero return code.
    trap - ERR
    set +e
    output="$("$@" 2>&1)"
    rc=$?
    set -e
    trap fail_handler ERR
    ended="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    audit_event "$label" "$([[ $rc -eq 0 ]] && echo COMPLETED || echo FAILED)" "$rc" "$output" "$started" "$ended" "$([[ $rc -eq 0 ]] || echo "$output")"
    printf '%s\n' "$output"
    return "$rc"
}

# Optional symlink. Both docker.symlink.source_path and .link_path must be set;
# an existing, conflicting destination is never replaced.
ensure_symlink() {
    local paths source link
    paths="$(python3 - "$CONFIG_PATH" <<'PY'
import json,sys
s=json.load(open(sys.argv[1],encoding='utf-8')).get('docker',{}).get('symlink',{}) or {}
print((s.get('source_path') or '')+'\t'+(s.get('link_path') or ''))
PY
)"
    IFS=$'\t' read -r source link <<<"$paths"
    [[ -n "$source" && -n "$link" ]] || return 0
    [[ -e "$source" ]] || { ERROR_MESSAGE="Symlink source does not exist: $source"; false; }
    if [[ -L "$link" ]]; then
        if [[ "$(readlink -f "$link")" == "$(readlink -f "$source")" ]]; then
            echo "Symlink already correct: $link -> $source; already done; skipping."
            audit_event "Optional symlink creation" "SKIPPED_ALREADY_DONE" "0" "$link -> $source already correct" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
            return 0
        fi
        ERROR_MESSAGE="Symlink destination points elsewhere: $link"; false
    fi
    [[ ! -e "$link" ]] || { ERROR_MESSAGE="Symlink destination already exists: $link"; false; }
    mkdir -p "$(dirname "$link")"
    ln -s "$source" "$link"
    audit_event "Optional symlink creation" "COMPLETED" "0" "$link -> $source" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "Created symlink: $link -> $source"
}

echo "========== Docker Installation (Linux) =========="

# Require Python for safe JSON parsing and audit files.
command -v python3 >/dev/null 2>&1 || { ERROR_MESSAGE="python3 is required to read JSON configuration and write audit logs"; false; }
command -v curl >/dev/null 2>&1 || { ERROR_MESSAGE="curl is required to download Docker's official installer and send Backend response"; false; }

[[ -s "$CONFIG_PATH" ]] || { ERROR_MESSAGE="Configuration JSON missing or empty: $CONFIG_PATH"; false; }

# Read only Docker-specific settings from decrypted JSON.
DOCKER_INSTALL="$(python3 - "$CONFIG_PATH" <<'PY'
import json,sys
d=json.load(open(sys.argv[1],encoding="utf-8"))
docker=d.get("docker")
if not isinstance(docker,dict):
    raise SystemExit("Configuration JSON must contain a 'docker' object.")
print("false" if docker.get("install") is False else "true")
PY
)"

if [[ "$DOCKER_INSTALL" == "false" ]]; then
    FINAL_STATUS="SKIPPED"
    write_status "$FINAL_STATUS" "Docker installation disabled in configuration JSON."
    send_backend_response || true
    trap - ERR
    exit 0
fi

# Detect OS family for audit and diagnostics. Official get.docker.com installer
# performs its own supported-distribution validation.
if [[ ! -r /etc/os-release ]]; then
    ERROR_MESSAGE="/etc/os-release is unavailable; cannot identify Linux distribution."
    false
fi
. /etc/os-release
OS_NAME="${PRETTY_NAME:-${ID:-unknown}}"
echo "Detected OS: $OS_NAME"

# Idempotency: Docker already installed -> verify and skip installation.
if command -v docker >/dev/null 2>&1; then
    started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    version_output="$(docker --version 2>&1)"
    ended="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    DOCKER_VERSION="$version_output"
    # Nothing below (storage precheck, installer download/run, package install)
    # is repeated: Docker is already present.
    echo "Docker already installed ($version_output); already done; skipping installation."
    audit_event "docker --version (already installed check)" "SKIPPED_ALREADY_INSTALLED" "0" "$version_output" "$started" "$ended"
    FINAL_STATUS="COMPLETED"
    write_status "$FINAL_STATUS" "Docker is already installed; installation skipped."
else
    # Dynamic storage requirement comes from Backend's package planning.
    REQUIRED_BYTES="$(python3 - "$CONFIG_PATH" <<'PY'
import json,sys
d=json.load(open(sys.argv[1],encoding="utf-8"))
v=d.get("docker",{}).get("storage_required_bytes")
if not isinstance(v,(int,float)) or v <= 0:
    raise SystemExit("docker.storage_required_bytes missing/invalid; cannot safely estimate installation storage.")
print(int(v))
PY
)"
    REQUIRED_WITH_MARGIN=$(( REQUIRED_BYTES + (REQUIRED_BYTES * 20 / 100) ))

    # Docker package/data installation uses root filesystem and may use /var
    # separately. Check both; duplicate mounts are de-duplicated by device ID.
    declare -A checked_devices=()
    for path in / /var /usr "$BASE"; do
        [[ -e "$path" ]] || continue
        device="$(df -P "$path" | awk 'NR==2 {print $1}')"
        available_kb="$(df -Pk "$path" | awk 'NR==2 {print $4}')"
        [[ "$available_kb" =~ ^[0-9]+$ ]] || {
            ERROR_MESSAGE="Unable to determine free storage for $path"; false;
        }
        if [[ -n "${checked_devices[$device]:-}" ]]; then continue; fi
        checked_devices[$device]=1
        available_bytes=$(( available_kb * 1024 ))
        echo "$path ($device): available $((available_bytes / 1024 / 1024)) MB; required with 20% margin $((REQUIRED_WITH_MARGIN / 1024 / 1024)) MB"
        if (( available_bytes < REQUIRED_WITH_MARGIN )); then
            ERROR_MESSAGE="Insufficient storage on filesystem containing $path. Available bytes=$available_bytes; required bytes=$REQUIRED_WITH_MARGIN"
            false
        fi
    done
    started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    audit_event "Dynamic storage precheck (df)" "COMPLETED" "0" "Required bytes including 20% margin: $REQUIRED_WITH_MARGIN" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

    # Inspect firewall state. Docker Engine local Unix socket does not require
    # an inbound firewall rule. Do not add/open any ports automatically.
    firewall_state="not-detected"
    if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
        firewall_state="firewalld-active"
    elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -i "Status: active" >/dev/null; then
        firewall_state="ufw-active"
    elif systemctl is-active --quiet nftables 2>/dev/null; then
        firewall_state="nftables-active"
    elif command -v iptables >/dev/null 2>&1; then
        firewall_state="iptables-present-state-not-assumed"
    else
        firewall_state="inactive-or-no-firewall-manager-detected"
    fi
    echo "Firewall inspection: $firewall_state; no inbound Docker rule is required for local Docker socket; no firewall rules changed."
    audit_event "Firewall state inspection (no rules changed)" "COMPLETED" "0" "$firewall_state; Docker local socket only; no inbound rule required" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

    SUDO=""
    if (( EUID != 0 )); then
        command -v sudo >/dev/null 2>&1 || {
            ERROR_MESSAGE="Run as root or install sudo to install Docker."; false;
        }
        SUDO="sudo"
    fi
    # Cloud images whose distro get.docker.com rejects ("Unsupported distribution")
    # ship Docker in their own repository: Amazon Linux (AWS) and Azure Linux / CBL-Mariner.
    case "${ID:-}" in
        amzn)
            if command -v dnf >/dev/null 2>&1; then
                run_tracked "Install Docker from the Amazon Linux repository" $SUDO dnf install -y docker
            else
                run_tracked "Install Docker from the Amazon Linux extras repository" $SUDO yum install -y docker
            fi
            run_tracked "Enable and start Docker" $SUDO systemctl enable --now docker
            ;;
        azurelinux|mariner)
            run_tracked "Install Docker (moby) from the Azure Linux repository" $SUDO tdnf install -y moby-engine moby-cli
            run_tracked "Enable and start Docker" $SUDO systemctl enable --now docker
            ;;
        *)
            installer="$TMP_DIR/get-docker.sh"
            run_tracked "Download official Docker convenience installer" curl -fsSL https://get.docker.com -o "$installer"
            chmod 700 "$installer"
            # The official convenience script detects supported distro/package manager
            # (apt/dnf/yum and supported derivatives) and installs the Docker Engine.
            if [[ -z "$SUDO" ]]; then
                run_tracked "Execute official Docker installer" sh "$installer"
            else
                run_tracked "Execute official Docker installer via sudo" sudo sh "$installer"
            fi
            ;;
    esac

    command -v docker >/dev/null 2>&1 || {
        ERROR_MESSAGE="Docker installation could not be verified: docker command is unavailable."; false;
    }
    started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    DOCKER_VERSION="$(docker --version 2>&1)"
    ended="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    audit_event "docker --version (post-install verification)" "COMPLETED" "0" "$DOCKER_VERSION" "$started" "$ended"

    FINAL_STATUS="COMPLETED"
    write_status "$FINAL_STATUS" "Docker installation and verification completed."
fi

ensure_symlink "$CONFIG_PATH"

# A backend/network problem must not turn an already-completed install into FAILED.
send_backend_response || true
trap - ERR
echo "Docker setup status: $FINAL_STATUS"
