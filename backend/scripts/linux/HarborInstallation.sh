#!/usr/bin/env bash
# Idempotent Harbor installer for supported Linux distributions.
# Supports Ubuntu/Debian and RHEL-family distributions with apt/dnf/yum.
# Windows is intentionally not supported; run this script on native Linux.

set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_NAME="install-harbor.sh"
DEFAULT_DATA_DIR="/data/harbor"
DEFAULT_INSTALL_DIR="/opt/harbor"
MIN_DISK_GB=40
MIN_RAM_GB=4
MIN_CPUS=2
LOG_DIR="${KF_LOG_DIR:-/var/log/harbor-automation}"

# --- KubeForge: non-interactive answers. With KF_NONINTERACTIVE=1 each prompt is answered from env KF_<VAR> (empty = default).
kf_read() { local v="$1"; shift; if [[ -n "${KF_NONINTERACTIVE:-}" ]]; then local e="KF_$v"; printf -v "$v" '%s' "${!e:-}"; else read -rp "$@" "$v"; fi; }
kf_read_secret() { local v="$1"; shift; if [[ -n "${KF_NONINTERACTIVE:-}" ]]; then local e="KF_$v"; printf -v "$v" '%s' "${!e:-}"; else read -rsp "$@" "$v"; fi; }

log()  { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
warn() { printf '[%s] WARNING: %s\n' "$(date '+%F %T')" "$*" >&2; }
die()  { printf '[%s] ERROR: %s\n' "$(date '+%F %T')" "$*" >&2; exit 1; }

[[ "$(uname -s)" == Linux ]] || die "This installer supports Linux only. Windows/native PowerShell installation is not supported by Harbor's Docker Compose installer."
[[ $EUID -eq 0 ]] || die "Run as root: sudo bash ${SCRIPT_NAME}"

mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/install-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG_FILE") 2>&1

for cmd in awk sed grep df free nproc uname date sort head seq sleep; do command -v "$cmd" >/dev/null 2>&1 || die "Required base command missing: $cmd"; done

# Avoid running concurrently with another copy.
LOCK_FILE=/var/lock/harbor-automation.lock
exec 9>"$LOCK_FILE"
flock -n 9 || die "Another Harbor automation process is running."

read_os_release() {
  [[ -r /etc/os-release ]] || die "/etc/os-release is missing; cannot identify Linux distribution."
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_VERSION="${VERSION_ID:-unknown}"
  OS_LIKE="${ID_LIKE:-}"
  log "Detected OS: ${PRETTY_NAME:-$OS_ID $OS_VERSION}"
}

check_os_support() {
  case "$OS_ID" in
    ubuntu|debian|rhel|rocky|almalinux|centos|ol|fedora) ;;
    *)
      case " $OS_LIKE " in
        *" debian "*|*" ubuntu "*|*" rhel "*|*" fedora "*) warn "Unlisted derivative '$OS_ID' detected (ID_LIKE=$OS_LIKE). Will proceed only if its package manager and Docker installation path are recognized." ;;
        *) die "Unsupported Linux distribution: $OS_ID. Supported/tested families: Ubuntu, Debian, RHEL, Rocky, AlmaLinux, CentOS, Oracle Linux and Fedora." ;;
      esac
      ;;
  esac
  if command -v apt-get >/dev/null 2>&1; then PKG_MGR=apt
  elif command -v dnf >/dev/null 2>&1; then PKG_MGR=dnf
  elif command -v yum >/dev/null 2>&1; then PKG_MGR=yum
  else die "No supported package manager found (apt-get, dnf or yum)."; fi
  log "Package manager: $PKG_MGR"
}

check_hardware() {
  local cpus ram_kb ram_gb
  cpus=$(nproc)
  ram_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
  ram_gb=$((ram_kb / 1024 / 1024))
  log "CPU cores: $cpus (minimum $MIN_CPUS)"
  log "RAM: ${ram_gb} GiB (minimum ${MIN_RAM_GB} GiB)"
  (( cpus >= MIN_CPUS )) || die "Insufficient CPU cores: need at least $MIN_CPUS."
  (( ram_gb >= MIN_RAM_GB )) || die "Insufficient RAM: need at least $MIN_RAM_GB GiB."
}

free_gb_for_path() {
  local path="$1"
  df -Pk "$path" | awk 'NR==2 {printf "%d", $4/1024/1024}'
}

check_storage() {
  local data_dir="$1" docker_root="/var/lib/docker" data_free root_free docker_free
  mkdir -p "$data_dir"
  data_free=$(free_gb_for_path "$data_dir")
  root_free=$(free_gb_for_path /)
  log "Free space on Harbor data filesystem ($data_dir): ${data_free} GiB"
  log "Free space on root filesystem (/): ${root_free} GiB"
  (( data_free >= MIN_DISK_GB )) || die "Harbor data filesystem has less than ${MIN_DISK_GB} GiB free. No installation changes were made."
  if command -v docker >/dev/null 2>&1; then
    docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || printf '%s' "$docker_root")
    [[ -n "$docker_root" && -d "$docker_root" ]] || docker_root="/var/lib/docker"
    docker_free=$(free_gb_for_path "$docker_root")
    log "Docker data root: $docker_root (free: ${docker_free} GiB)"
    (( docker_free >= MIN_DISK_GB )) || die "Docker data filesystem has less than ${MIN_DISK_GB} GiB free."
  else
    log "Docker is not installed yet; Docker storage filesystem will be checked again after installation."
  fi
}

# Harbor is already deployed? Never overwrite an existing installation or its data.
find_existing_harbor() {
  local candidate
  for candidate in "$DEFAULT_INSTALL_DIR" /opt/harbor-* /usr/local/harbor; do
    [[ -d "$candidate" ]] || continue
    if [[ -f "$candidate/harbor.yml" || -f "$candidate/docker-compose.yml" ]]; then
      EXISTING_HARBOR_DIR="$candidate"
      return 0
    fi
  done
  if command -v docker >/dev/null 2>&1 && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^(harbor-|harbor_)' >/dev/null; then
    EXISTING_HARBOR_DIR="<docker-containers-detected>"
    return 0
  fi
  return 1
}

check_firewall() {
  FIREWALL_KIND=none
  FIREWALL_ACTIVE=false
  if command -v ufw >/dev/null 2>&1; then
    if ufw status 2>/dev/null | grep '^Status: active' >/dev/null; then FIREWALL_KIND=ufw; FIREWALL_ACTIVE=true; fi
  fi
  if [[ "$FIREWALL_ACTIVE" == false ]] && command -v firewall-cmd >/dev/null 2>&1; then
    if firewall-cmd --state >/dev/null 2>&1; then FIREWALL_KIND=firewalld; FIREWALL_ACTIVE=true; fi
  fi
  if [[ "$FIREWALL_ACTIVE" == false ]] && command -v nft >/dev/null 2>&1; then
    # Do not infer that nftables is actively enforcing policy merely because nft exists.
    if nft list ruleset 2>/dev/null | grep -E 'hook input|chain input' >/dev/null; then FIREWALL_KIND=nftables; FIREWALL_ACTIVE=true; fi
  fi
  if [[ "$FIREWALL_ACTIVE" == true ]]; then
    log "Active firewall detected: $FIREWALL_KIND"
  else
    log "No active supported firewall detected; firewall rules will be skipped."
  fi
}

apply_firewall_rules() {
  [[ "$FIREWALL_ACTIVE" == true ]] || { log "Firewall inactive; skipping firewall changes."; return 0; }
  local port
  case "$FIREWALL_KIND" in
    ufw)
      local ports=("$HTTP_PORT")
      [[ "${HTTPS_ENABLED:-n}" =~ ^[Yy]$ ]] && ports+=("$HTTPS_PORT")
      for port in "${ports[@]}"; do
        [[ "$port" =~ ^[0-9]+$ ]] || die "Invalid port: $port"
        if ! ufw status | grep -E "^${port}(/tcp)?[[:space:]]+ALLOW" >/dev/null; then
          ufw allow "${port}/tcp" comment 'Harbor registry' || die "Failed to add UFW rule for $port/tcp"
          log "Added UFW rule: ${port}/tcp"
        else log "UFW rule ${port}/tcp already exists; skipping."; fi
      done
      ;;
    firewalld)
      local ports=("$HTTP_PORT")
      [[ "${HTTPS_ENABLED:-n}" =~ ^[Yy]$ ]] && ports+=("$HTTPS_PORT")
      for port in "${ports[@]}"; do
        if ! firewall-cmd --query-port="${port}/tcp" >/dev/null 2>&1; then
          firewall-cmd --permanent --add-port="${port}/tcp" || die "Failed to add firewalld rule for $port/tcp"
          log "Added firewalld rule: ${port}/tcp"
        else log "firewalld rule ${port}/tcp already exists; skipping."; fi
      done
      firewall-cmd --reload
      ;;
    nftables)
      command -v iptables >/dev/null 2>&1 || die "nftables is active but the iptables compatibility command is unavailable. Add the Harbor TCP ports in your managed nftables policy, then rerun."
      local ports=("$HTTP_PORT")
      [[ "${HTTPS_ENABLED:-n}" =~ ^[Yy]$ ]] && ports+=("$HTTPS_PORT")
      for port in "${ports[@]}"; do
        if ! iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null; then
          iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT || die "Failed to add active firewall rule for TCP $port"
          log "Added nftables-compatible INPUT accept rule for TCP $port"
        else log "Firewall rule TCP $port already exists; skipping."; fi
      done
      if command -v netfilter-persistent >/dev/null 2>&1; then
        netfilter-persistent save || warn "Could not persist firewall rules; verify persistence after reboot."
      elif [[ -d /etc/iptables ]]; then
        iptables-save > /etc/iptables/rules.v4 || warn "Could not save firewall rules persistently."
      else
        warn "Added runtime firewall rules. This host has no detected iptables persistence helper; rules may not survive reboot."
      fi
      ;;
  esac
}

version_ge() { # true if $1 >= $2, numeric dotted versions
  [[ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | sed -n 1p)" == "$2" ]];
}

get_releases() {
  command -v curl >/dev/null 2>&1 || {
    case "$PKG_MGR" in
      apt) apt-get update -y && apt-get install -y curl ca-certificates ;;
      dnf) dnf install -y curl ca-certificates ;;
      yum) yum install -y curl ca-certificates ;;
    esac
  }
  command -v python3 >/dev/null 2>&1 || {
    case "$PKG_MGR" in
      apt) apt-get update -y && apt-get install -y python3 ;;
      dnf) dnf install -y python3 ;;
      yum) yum install -y python3 ;;
    esac
  }
  RELEASE_JSON=$(mktemp)
  curl -fsSL --retry 3 'https://api.github.com/repos/goharbor/harbor/releases?per_page=30' -o "$RELEASE_JSON" || die "Cannot retrieve Harbor releases from GitHub API. Check network/proxy access."
  mapfile -t RELEASES < <(python3 - "$RELEASE_JSON" <<'PY'
import json, re, sys
with open(sys.argv[1], encoding='utf-8') as f: data=json.load(f)
for r in data:
    tag=r.get('tag_name','').lstrip('v')
    if not r.get('draft') and not r.get('prerelease') and re.fullmatch(r'\d+\.\d+\.\d+', tag):
        print(tag)
PY
)
  rm -f "$RELEASE_JSON"
  ((${#RELEASES[@]} > 0)) || die "No stable Harbor releases found through GitHub API."
}

select_version() {
  get_releases
  LATEST_VERSION="${RELEASES[0]}"
  echo
  echo "Available stable Harbor releases (latest first):"
  local i=1
  for v in "${RELEASES[@]:0:10}"; do printf '  %2d) %s\n' "$i" "$v"; ((i+=1)); done
  echo "  C) Enter a specific version"
  kf_read VERSION_CHOICE "Select Harbor version [default: $LATEST_VERSION]: "
  if [[ -z "$VERSION_CHOICE" ]]; then HARBOR_VERSION="$LATEST_VERSION"
  elif [[ "$VERSION_CHOICE" =~ ^[0-9]+$ ]] && (( VERSION_CHOICE >= 1 && VERSION_CHOICE <= 10 && VERSION_CHOICE <= ${#RELEASES[@]} )); then HARBOR_VERSION="${RELEASES[VERSION_CHOICE-1]}"
  else
    if [[ "$VERSION_CHOICE" =~ ^[cC]$ ]]; then kf_read HARBOR_VERSION "Enter Harbor version (e.g. 2.14.6): "
    else HARBOR_VERSION="$VERSION_CHOICE"; fi
    HARBOR_VERSION="${HARBOR_VERSION#v}"
    printf '%s\n' "${RELEASES[@]}" | grep -Fx "$HARBOR_VERSION" >/dev/null || die "Version $HARBOR_VERSION is not in the stable releases list."
  fi
  log "Selected Harbor version: $HARBOR_VERSION"
}

set_version_requirements() {
  # Conservative Engine baselines based on Harbor's published versioned prerequisites.
  # Harbor 2.14 docs: Engine >20.10; Harbor 2.9 docs: Engine >=20.10.10;
  # older 2.x docs list Engine 17.06+. Compose v2.3.1+ is used consistently here.
  if version_ge "$HARBOR_VERSION" "2.14.0"; then
    MIN_DOCKER_ENGINE="20.10.1"
  elif version_ge "$HARBOR_VERSION" "2.9.0"; then
    MIN_DOCKER_ENGINE="20.10.10"
  else
    MIN_DOCKER_ENGINE="17.6.0"
  fi
  MIN_DOCKER_COMPOSE="2.3.1"
  log "Compatibility baseline for Harbor $HARBOR_VERSION: Docker Engine >= $MIN_DOCKER_ENGINE; Docker Compose >= $MIN_DOCKER_COMPOSE (Compose v2 plugin)."
}

check_docker_compatibility() {
  local docker_ver compose_ver
  docker_ver=$(docker version --format '{{.Server.Version}}' 2>/dev/null | sed 's/-.*//') || return 1
  compose_ver=$(docker compose version --short 2>/dev/null | sed 's/^v//;s/-.*//') || return 1
  log "Docker Engine version: $docker_ver"
  log "Docker Compose version: $compose_ver"
  version_ge "$docker_ver" "$MIN_DOCKER_ENGINE" || return 1
  version_ge "$compose_ver" "$MIN_DOCKER_COMPOSE" || return 1
  return 0
}

install_docker_if_needed() {
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && check_docker_compatibility; then
    log "Compatible Docker Engine and Compose already installed; skipping Docker installation."
  else
    if command -v docker >/dev/null 2>&1; then
      die "Docker is present but unavailable or below the selected Harbor version's compatibility baseline. To protect existing containers and workloads, this installer will not replace/upgrade Docker automatically. Upgrade Docker Engine and Compose, then rerun."
    else
      kf_read answer "Docker is missing. Install Docker Engine and Compose using Docker's official convenience script? [Y/n]: "
      [[ "$answer" =~ ^[Nn]$ ]] && die "Docker installation declined."
    fi
    curl -fsSL https://get.docker.com -o /tmp/get-docker.sh || die "Failed to download Docker installer."
    sh /tmp/get-docker.sh || die "Docker installation failed."
    rm -f /tmp/get-docker.sh
    systemctl enable --now docker 2>/dev/null || service docker start 2>/dev/null || true
    docker info >/dev/null 2>&1 || die "Docker daemon is not running after installation."
    if ! docker compose version >/dev/null 2>&1; then
      log "Docker Compose plugin is missing; installing it from the configured Docker repository."
      case "$PKG_MGR" in
        apt) apt-get update -y && apt-get install -y docker-compose-plugin ;;
        dnf) dnf install -y docker-compose-plugin ;;
        yum) yum install -y docker-compose-plugin ;;
      esac
    fi
    check_docker_compatibility || die "Installed Docker/Compose does not meet the selected Harbor version's compatibility baseline. See the versions printed above."
  fi
}

configure_yaml() {
  local config="$1" hostname admin_password db_password data_dir
  kf_read hostname "Harbor hostname/FQDN or IP [$(hostname -f 2>/dev/null || hostname)]: "
  hostname=${hostname:-$(hostname -f 2>/dev/null || hostname)}
  kf_read HTTP_PORT "Harbor HTTP port [80]: "; HTTP_PORT=${HTTP_PORT:-80}
  kf_read enable_https "Enable HTTPS? [y/N]: "
  if [[ "$enable_https" =~ ^[Yy]$ ]]; then
    HTTPS_ENABLED=y
    kf_read HTTPS_PORT "Harbor HTTPS port [443]: "; HTTPS_PORT=${HTTPS_PORT:-443}
    kf_read TLS_CERT "TLS certificate absolute path: "
    kf_read TLS_KEY "TLS private key absolute path: "
    [[ -r "$TLS_CERT" && -r "$TLS_KEY" ]] || die "TLS certificate or private key is not readable."
  else HTTPS_ENABLED=n; HTTPS_PORT=443; fi
  kf_read data_dir "Harbor data directory [$DEFAULT_DATA_DIR]: "; data_dir=${data_dir:-$DEFAULT_DATA_DIR}
  mkdir -p "$data_dir"
  kf_read_secret admin_password "Set Harbor admin password (input hidden): "; echo
  [[ ${#admin_password} -ge 8 ]] || die "Admin password must contain at least 8 characters."
  kf_read_secret db_password "Set Harbor database password (input hidden): "; echo
  [[ ${#db_password} -ge 8 ]] || die "Database password must contain at least 8 characters."

  HOSTNAME_VALUE="$hostname" HTTP_PORT_VALUE="$HTTP_PORT" HTTPS_ENABLED="$HTTPS_ENABLED" HTTPS_PORT_VALUE="$HTTPS_PORT" TLS_CERT_VALUE="${TLS_CERT:-}" TLS_KEY_VALUE="${TLS_KEY:-}" ADMIN_PASSWORD_VALUE="$admin_password" DB_PASSWORD_VALUE="$db_password" DATA_DIR_VALUE="$data_dir" CONFIG_FILE="$config" python3 <<'PY'
import os, re, json
p=os.environ['CONFIG_FILE']
with open(p, encoding='utf-8') as f: lines=f.readlines()
vals={
 'hostname': os.environ['HOSTNAME_VALUE'],
 'harbor_admin_password': os.environ['ADMIN_PASSWORD_VALUE'],
 'data_volume': os.environ['DATA_DIR_VALUE'],
}
# Replace only top-level scalar settings, preserving the rest of the vendor template.
for key, value in vals.items():
    pattern=re.compile(r'^'+re.escape(key)+r'\s*:')
    # JSON string literals are valid YAML double-quoted scalars and escape
    # backslashes, quotes, control characters and non-ASCII safely.
    replacement=f'{key}: {json.dumps(value, ensure_ascii=False)}\n'
    for i,line in enumerate(lines):
        if pattern.match(line): lines[i]=replacement; break
    else: raise SystemExit(f'Required top-level key not found in template: {key}')
# HTTP port: update nested port under http: only.
for i,line in enumerate(lines):
    if re.match(r'^http\s*:', line):
        for j in range(i+1, min(i+8,len(lines))):
            if re.match(r'^\S', lines[j]): break
            if re.match(r'^\s+port\s*:', lines[j]): lines[j]=re.sub(r'(:\s*).*', r'\g<1>'+os.environ['HTTP_PORT_VALUE']+'\n', lines[j]); break
        break
# Database password nested key.
for i,line in enumerate(lines):
    if re.match(r'^database\s*:', line):
        for j in range(i+1, min(i+12,len(lines))):
            if re.match(r'^\S', lines[j]): break
            if re.match(r'^\s+password\s*:', lines[j]):
                v=json.dumps(os.environ['DB_PASSWORD_VALUE'], ensure_ascii=False)
                lines[j]=re.sub(r'(:\s*).*', lambda m:m.group(1)+v+'\n', lines[j]); break
        break
# HTTPS configuration: enable existing section only when requested; otherwise leave template's disabled section untouched.
if os.environ['HTTPS_ENABLED'].lower() in ('y','yes','true'):
    cert=os.environ['TLS_CERT_VALUE']; key=os.environ['TLS_KEY_VALUE']; port=os.environ['HTTPS_PORT_VALUE']
    # Harbor's standard template comments out the HTTPS block and its child keys.
    out=[]; in_https=False
    for line in lines:
        if re.match(r'^\s*#?\s*https\s*:', line):
            in_https=True; out.append('https:\n'); continue
        if in_https and re.match(r'^\S', line) and not line.lstrip().startswith('#'):
            in_https=False
        if in_https:
            m=re.match(r'^\s*#\s*(port|certificate|private_key)\s*:',line)
            if m:
                k=m.group(1); value={'port':port,'certificate':cert,'private_key':key}[k]
                out.append(f'  {k}: {json.dumps(value, ensure_ascii=False)}\n'); continue
        out.append(line)
    lines=out
with open(p,'w',encoding='utf-8') as f: f.writelines(lines)
os.chmod(p,0o600)
PY
  unset admin_password db_password
  log "Configured $config (permissions 600)."
  DATA_DIR="$data_dir"
}

main() {
  log "Starting Harbor automated installation. Log: $LOG_FILE"
  read_os_release
  check_os_support
  check_hardware

  if find_existing_harbor; then
    warn "Existing Harbor installation detected at: $EXISTING_HARBOR_DIR"
    if [[ "$EXISTING_HARBOR_DIR" == "<docker-containers-detected>" ]]; then
      docker ps -a --format 'table {{.Names}}\t{{.Status}}' | grep -Ei 'harbor|registry' || true
    elif command -v docker >/dev/null 2>&1 && [[ -f "$EXISTING_HARBOR_DIR/docker-compose.yml" ]]; then
      (cd "$EXISTING_HARBOR_DIR" && docker compose ps) || true
    fi
    die "Existing Harbor detected. To protect existing configuration and registry data, this installer will not reinstall or overwrite it. Use Harbor's documented upgrade/reconfigure procedure instead."
  fi

  kf_read DATA_DIR "Harbor data directory [$DEFAULT_DATA_DIR]: "
  DATA_DIR=${DATA_DIR:-$DEFAULT_DATA_DIR}
  check_storage "$DATA_DIR"
  check_firewall
  select_version
  set_version_requirements
  install_docker_if_needed
  # Re-check Docker storage after Docker installation.
  check_storage "$DATA_DIR"

  kf_read INSTALL_DIR "Harbor installation directory [$DEFAULT_INSTALL_DIR]: "
  INSTALL_DIR=${INSTALL_DIR:-$DEFAULT_INSTALL_DIR}
  [[ ! -e "$INSTALL_DIR" ]] || die "Install directory already exists: $INSTALL_DIR. Refusing to overwrite it."
  mkdir -p "$(dirname "$INSTALL_DIR")"

  echo
  echo "Installer package type:"
  echo "  1) Online installer (downloads component images during installation)"
  echo "  2) Offline installer (large package includes component images)"
  kf_read package_choice "Choose [1/2, default 1]: "
  package_choice=${package_choice:-1}
  case "$package_choice" in 1) PACKAGE_KIND=online;; 2) PACKAGE_KIND=offline;; *) die "Invalid package selection.";; esac

  TARBALL="harbor-${PACKAGE_KIND}-installer-v${HARBOR_VERSION}.tgz"
  DOWNLOAD_URL="https://github.com/goharbor/harbor/releases/download/v${HARBOR_VERSION}/${TARBALL}"
  TMP_DIR=$(mktemp -d)
  trap 'rm -rf "${TMP_DIR:-}"' EXIT
  log "Downloading $TARBALL"
  curl -fL --retry 3 "$DOWNLOAD_URL" -o "$TMP_DIR/$TARBALL" || die "Download failed: $DOWNLOAD_URL"
  tar -xzf "$TMP_DIR/$TARBALL" -C "$TMP_DIR" || die "Cannot extract Harbor installer archive."
  [[ -d "$TMP_DIR/harbor" ]] || die "Archive did not contain expected harbor/ directory."
  mv "$TMP_DIR/harbor" "$INSTALL_DIR"
  trap - EXIT
  rm -rf "$TMP_DIR"

  [[ -f "$INSTALL_DIR/harbor.yml.tmpl" ]] || die "harbor.yml.tmpl not found in extracted installer."
  cp "$INSTALL_DIR/harbor.yml.tmpl" "$INSTALL_DIR/harbor.yml"
  configure_yaml "$INSTALL_DIR/harbor.yml"
  # Ensure configured data path meets the minimum before preparation/startup.
  check_storage "$DATA_DIR"
  apply_firewall_rules

  cd "$INSTALL_DIR"
  log "Preparing Harbor configuration."
  ./prepare || die "Harbor prepare step failed. Review the log and harbor.yml."
  log "Starting Harbor containers with Docker Compose."
  docker compose up -d || die "docker compose up -d failed."

  log "Waiting for Harbor containers to initialize (up to 5 minutes)."
  local attempt healthy=false
  for attempt in $(seq 1 30); do
    if docker compose ps --format json 2>/dev/null | grep '"State":"running"' >/dev/null; then
      # Check all compose services report running; health status may be absent for some services.
      if ! docker compose ps --format json 2>/dev/null | grep -Ei '"State":"(exited|restarting|dead)"' >/dev/null; then healthy=true; break; fi
    fi
    sleep 10
  done
  docker compose ps
  [[ "$healthy" == true ]] || die "Harbor containers did not all reach running state. Inspect: cd '$INSTALL_DIR' && docker compose logs"

  log "Harbor deployment started successfully."
  log "Install directory: $INSTALL_DIR"
  log "Harbor data directory: $DATA_DIR"
  if [[ "${HTTPS_ENABLED:-n}" =~ ^[Yy]$ ]]; then log "URL: https://${HOSTNAME_VALUE}:${HTTPS_PORT_VALUE}"; else log "URL: http://${HOSTNAME_VALUE}:${HTTP_PORT_VALUE}"; fi
  log "Admin username: admin (password was entered interactively; not written to this log)."
  log "Validation: run 'cd $INSTALL_DIR && docker compose ps' and test the Harbor UI/API."
}

# Optional symlink: both KF_SYMLINK_SOURCE and KF_SYMLINK_LINK must be set.
# Conflicting destinations are never replaced.
ensure_symlink() {
  local source="${KF_SYMLINK_SOURCE:-}" link="${KF_SYMLINK_LINK:-}"
  [[ -n "$source" && -n "$link" ]] || return 0
  [[ -e "$source" ]] || die "Symlink source does not exist: $source"
  if [[ -L "$link" ]]; then
    if [[ "$(readlink -f "$link")" == "$(readlink -f "$source")" ]]; then log "Symlink already correct: $link"; return 0; fi
    die "Symlink destination points elsewhere: $link"
  fi
  [[ ! -e "$link" ]] || die "Symlink destination already exists: $link"
  mkdir -p "$(dirname "$link")"
  ln -s "$source" "$link"
  log "Created symlink: $link -> $source"
}

main "$@"
ensure_symlink
