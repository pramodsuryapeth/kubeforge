#!/usr/bin/env bash
# Cross-distro Kerberos Worker precheck.
# Calculates required disk space from the package manager's transaction estimate;
# no arbitrary fixed 20 GB threshold is used.
set -Eeuo pipefail

BASE="/opt/kubeforge/kerberos"
CONFIG="$BASE/config/worker-config.enc"
STATUS="$BASE/status/worker-setup-status.json"
LOG="$BASE/logs/worker-setup.log"
SAFETY_PERCENT="${STORAGE_SAFETY_PERCENT:-20}"

mkdir -p "$BASE"/{config,status,logs,audit}
exec > >(tee -a "$LOG") 2>&1

write_status() {
    local state="$1" message="$2" step="${3:-}"
    python3 - "$STATUS" "$state" "$message" "$step" <<'PY'
import json, sys, socket, datetime, platform, os
path, state, message, step = sys.argv[1:]
data = {}
if os.path.isfile(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        pass
data.update({
    "setup": "KERBEROS_WORKER",
    "hostname": socket.gethostname(),
    "host_ip": None,
    "os": platform.platform(),
    "status": state,
    "message": message,
    "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat()
})
try:
    import socket
    data["host_ip"] = socket.gethostbyname(socket.gethostname())
except Exception:
    pass
data.setdefault("steps", {})
if step:
    data["steps"][step] = state
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
os.replace(tmp, path)
PY
}

# write_status() and the storage estimate below need these tools before the
# first status write; the original check ran too late to be useful.
for cmd in python3 df awk; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "ERROR: Required command missing: $cmd"
        exit 11
    fi
done

# Avoid rerunning a completed precheck. Only the terminal marker is final:
# individual steps also write "COMPLETED" but must not suppress a retry.
if [[ -f "$STATUS" ]]; then
    CURRENT_STATUS=$(python3 - "$STATUS" <<'PY'
import json,sys
try:
    print(json.load(open(sys.argv[1])).get("status","UNKNOWN"))
except Exception:
    print("UNKNOWN")
PY
)
    if [[ "$CURRENT_STATUS" == "READY_FOR_BACKEND_EXECUTION" ]]; then
        echo "Kerberos worker precheck is already complete; skipping."
        exit 0
    fi
fi

# Determine distribution and package manager.
if [[ ! -r /etc/os-release ]]; then
    echo "ERROR: Cannot identify Linux distribution (/etc/os-release missing)."
    exit 2
fi
. /etc/os-release
OS_ID="${ID:-unknown}"
OS_LIKE="${ID_LIKE:-}"

if command -v apt-get >/dev/null 2>&1; then
    PM="apt"
    case "$OS_ID" in
        ubuntu|debian|linuxmint|pop) PACKAGES=(realmd sssd sssd-tools adcli krb5-user) ;;
        *) PACKAGES=(realmd sssd sssd-tools adcli krb5-user) ;;
    esac
elif command -v dnf >/dev/null 2>&1; then
    PM="dnf"
    PACKAGES=(realmd sssd adcli krb5-workstation oddjob oddjob-mkhomedir samba-common-tools)
elif command -v yum >/dev/null 2>&1; then
    PM="yum"
    PACKAGES=(realmd sssd adcli krb5-workstation oddjob oddjob-mkhomedir samba-common-tools)
elif command -v zypper >/dev/null 2>&1; then
    PM="zypper"
    PACKAGES=(realmd sssd adcli krb5-client samba-client oddjob)
else
    echo "ERROR: Unsupported Linux package manager. Supported: apt, dnf, yum, zypper."
    exit 3
fi

echo "Detected OS: ${PRETTY_NAME:-$OS_ID}"
echo "Package manager: $PM"
echo "Required Kerberos packages: ${PACKAGES[*]}"

# Estimate required space using the package manager's dry-run/simulation.
# The estimate includes installed-size where available and download-size where available.
estimate_required_kb() {
    local output="" rc=0

    case "$PM" in
        apt)
            # apt-get simulation does not install packages.
            output=$(apt-get -s --no-install-recommends install "${PACKAGES[@]}" 2>&1) || rc=$?
            ;;
        dnf)
            output=$(dnf --assumeno install "${PACKAGES[@]}" 2>&1) || rc=$?
            ;;
        yum)
            output=$(yum --assumeno install "${PACKAGES[@]}" 2>&1) || rc=$?
            ;;
        zypper)
            output=$(zypper --non-interactive --dry-run install --no-recommends "${PACKAGES[@]}" 2>&1) || rc=$?
            ;;
    esac

    printf '%s\n' "$output" > "$BASE/logs/storage-estimate.log"

    # Parse package manager's installed/additional disk usage estimate.
    # Return KB; if the package manager does not provide a reliable estimate,
    # stop rather than guessing.
    python3 - "$PM" "$BASE/logs/storage-estimate.log" <<'PY'
import re,sys
pm,path=sys.argv[1:]
text=open(path,errors="replace").read()

def kb(value, unit):
    n=float(value.replace(",",""))
    u=unit.lower()
    factor={"b":1/1024,"kb":1,"kib":1,"mb":1024,"mib":1024,
            "gb":1024*1024,"gib":1024*1024}
    return int(n*factor[u])

patterns = []
if pm == "apt":
    patterns = [
      r"After this operation,\s*([0-9.,]+)\s*(B|KB|MB|GB|KiB|MiB|GiB)\s+of additional disk space will be used"
    ]
elif pm in ("dnf","yum"):
    # Prefer installed size; add download size as temporary cache requirement.
    patterns = [
      r"Installed size:\s*([0-9.,]+)\s*(B|KB|MB|GB|KiB|MiB|GiB)",
      r"Total download size:\s*([0-9.,]+)\s*(B|KB|MB|GB|KiB|MiB|GiB)"
    ]
elif pm == "zypper":
    patterns = [
      r"After the operation,\s*([0-9.,]+)\s*(B|KB|MB|GB|KiB|MiB|GiB)\s+will be used"
    ]

values=[]
for pat in patterns:
    for m in re.finditer(pat,text,re.I):
        values.append(kb(m.group(1),m.group(2)))
if not values:
    print("Unable to parse package manager storage estimate.",file=sys.stderr)
    sys.exit(1)

# DNF/YUM installed size and download cache coexist during installation, so sum them.
# For apt/zypper, the reported additional disk space is the installed-space estimate.
print(max(1, sum(values) if pm in ("dnf","yum") else values[0]))
PY
}

echo "Calculating required storage from package manager metadata..."
if ! REQUIRED_KB=$(estimate_required_kb); then
    echo "ERROR: Could not calculate required storage safely."
    echo "No installation or setup execution will be started."
    write_status "FAILED" "Storage estimate unavailable; setup blocked" "storage_check"
    exit 20
fi

# Add a proportional safety margin for package cache/temp files, not a fixed GB amount.
REQUIRED_WITH_MARGIN_KB=$(( REQUIRED_KB + (REQUIRED_KB * SAFETY_PERCENT / 100) ))
echo "Estimated package storage: $((REQUIRED_KB / 1024)) MB"
echo "Safety margin: ${SAFETY_PERCENT}%"
echo "Required free space including margin: $((REQUIRED_WITH_MARGIN_KB / 1024)) MB"

# Check all relevant filesystems. /opt holds our config/logs; / and /var are
# where system packages and package-manager caches are normally written.
check_mount_space() {
    local path="$1" available
    available=$(df -Pk "$path" | awk 'NR==2 {print $4}')
    [[ "$available" =~ ^[0-9]+$ ]] || {
        echo "ERROR: Could not determine free space for $path"
        return 1
    }
    echo "$path: $((available / 1024)) MB available"
    if (( available < REQUIRED_WITH_MARGIN_KB )); then
        echo "ERROR: Insufficient free space on filesystem containing $path."
        return 1
    fi
}
if ! check_mount_space / || ! check_mount_space /var || ! check_mount_space /opt; then
    write_status "FAILED" "Insufficient storage for estimated Kerberos dependencies; setup blocked" "storage_check"
    exit 21
fi

write_status "COMPLETED" "Dynamic storage check passed; estimated package requirements plus safety margin are available" "storage_check"
echo "Storage check: PASSED"

# Do not proceed until encrypted config exists.
if [[ ! -s "$CONFIG" ]]; then
    write_status "FAILED" "Encrypted worker configuration is missing or empty" "configuration_check"
    echo "ERROR: Missing encrypted configuration: $CONFIG"
    exit 10
fi
write_status "COMPLETED" "Encrypted configuration file exists" "configuration_check"

# Check tools needed by this precheck.
for cmd in python3 openssl df awk; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        write_status "FAILED" "Required command missing: $cmd" "prerequisites_check"
        echo "ERROR: Required command missing: $cmd"
        exit 11
    fi
done
write_status "COMPLETED" "Required precheck commands are available" "prerequisites_check"

write_status "READY_FOR_BACKEND_EXECUTION" \
  "Dynamic storage, configuration and prerequisite checks passed; Backend may trigger worker setup" \
  "worker_precheck"

echo "Worker precheck completed successfully."
echo "Status: READY_FOR_BACKEND_EXECUTION"
echo "The Backend can now trigger the actual Kerberos setup script."

