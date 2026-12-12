#!/usr/bin/env bash
# Shared helpers for KubeForge software uninstallers.
#
# Source this from a <Software>Uninstall.sh wrapper, then call:
#   kf_uninstall_init <software> <default-config-path> "$@"
#   kf_remove_units <unit-name-prefix>...      stop/disable/delete matching units
#   kf_remove_symlinks <query>                 e.g. 'tomcat.symlink' or 'instances[].symlink'
#   kf_remove_instance_ports                   firewall rules the installer recorded
#   kf_remove_packages <remove|purge> <pkg>... OS packages the installer added
#   kf_remove_paths <path>...
#   kf_verify_gone <description> <cmd>...      <cmd> succeeds while the item still exists
#   kf_finish
#
# Optional arguments accepted by every wrapper:
#   [config.json]      same config used during installation (optional)
#   --purge-data       also delete application data (databases, web roots, registry data)
#   --keep-packages    leave the OS packages / binaries the installer added
#   --keep-symlinks    preserve configured symlinks (default: remove matching ones)
#   --keep-logs        preserve per-instance logs
#   -y, --yes          skip confirmation
#   -h, --help         show usage
#
# Default behaviour removes everything the installer created -- services,
# binaries/packages, users, repositories, firewall rules, config and logs -- so
# the installer can be run again from a clean state. Application data is only
# deleted with --purge-data. Nothing outside the recorded configuration and
# the software's own locations is touched.
#
# Every cleanup step is best-effort: a step that fails is logged as a warning
# and the uninstall continues. The run fails only when the final verification
# finds the software still present, and the error says exactly what is left.
#
# Test hooks (never set in production): KF_DRY_RUN=1 logs every change instead
# of making it and skips the root check; KF_SYSTEMD_DIR overrides the unit
# directory; KF_FAKE_INSTALLED lists packages to treat as installed.
set -Eeuo pipefail
IFS=$'\n\t'

KF_SOFTWARE=""
KF_CONFIG="${KF_CONFIG:-}"
KF_PURGE_DATA=false
KF_REMOVE_SYMLINKS=true
KF_REMOVE_LOGS=true
KF_REMOVE_PACKAGES=true
KF_ASSUME_YES=false
KF_DRY_RUN="${KF_DRY_RUN:-0}"
KF_SYSTEMD_DIR="${KF_SYSTEMD_DIR:-/etc/systemd/system}"
KF_LOG_DIR="${KF_UNINSTALL_LOG_DIR:-/var/log/kubeforge-uninstall}"
KF_LOG=""
KF_STAMP="$(date +%Y%m%d-%H%M%S)"
KF_WARNINGS=0
KF_REMAINING=()
KF_AUDIT_DIRS=()
KF_CONFIG_COPY=""

kf_log() {
  local line
  line="[$(date -Is)] $*"
  if [[ -n "$KF_LOG" ]]; then printf '%s\n' "$line" >>"$KF_LOG" 2>/dev/null || true; fi
  printf '%s\n' "$line"
}
kf_warn() { KF_WARNINGS=$((KF_WARNINGS + 1)); kf_log "WARN: $*"; }
kf_fail() { kf_log "ERROR: $*" >&2; exit 1; }

kf_usage() {
  cat <<EOF
Usage: sudo $0 [config.json] [options]

Uninstalls ${KF_SOFTWARE:-this software} from this VM: services, binaries and
packages, service accounts, repositories, firewall rules, config and logs.

Options:
  --purge-data       Delete application data too (databases, web roots, registry data).
  --keep-packages    Leave the binaries / OS packages the installer added.
  --keep-symlinks    Leave configured symlinks in place.
  --keep-logs        Leave per-instance logs in place.
  -y, --yes          Do not ask for confirmation.
  -h, --help         Show this help.

Pass the same JSON config used during installation to remove per-instance
units, ports, symlinks and data precisely. Without it, the software's standard
KubeForge locations and the installed systemd units are used.
EOF
}

# Run a change. Failures become warnings: one broken step (an already-stopped
# service, a missing firewall rule) must not leave the rest of the software
# behind. Final verification decides whether the uninstall succeeded.
kf_run() {
  local IFS=$' \t\n'
  if [[ "$KF_DRY_RUN" == 1 ]]; then kf_log "DRY-RUN: $*"; return 0; fi
  local rc=0
  "$@" || rc=$?
  ((rc == 0)) || kf_warn "Step failed (exit $rc), continuing: $*"
  return 0
}

kf_uninstall_init() {
  KF_SOFTWARE="$1"; local default_config="$2"; shift 2
  while (($#)); do
    case "$1" in
      --purge-data) KF_PURGE_DATA=true ;;
      --keep-packages) KF_REMOVE_PACKAGES=false ;;
      --keep-symlinks) KF_REMOVE_SYMLINKS=false ;;
      --keep-logs) KF_REMOVE_LOGS=false ;;
      -y|--yes) KF_ASSUME_YES=true ;;
      -h|--help) kf_usage; exit 0 ;;
      -*) kf_fail "Unknown option: $1" ;;
      "") ;;  # the runner passes an empty config path when decryption was unavailable
      *) [[ -z "$KF_CONFIG" ]] || kf_fail "Only one config path may be supplied"; KF_CONFIG="$1" ;;
    esac
    shift
  done
  [[ -n "$KF_CONFIG" ]] || KF_CONFIG="$default_config"
  if [[ "$KF_DRY_RUN" != 1 ]]; then
    [[ $EUID -eq 0 ]] || kf_fail "Run with sudo: sudo $0 [config.json] [options]"
  fi
  mkdir -p "$KF_LOG_DIR" && chmod 750 "$KF_LOG_DIR" || true
  KF_LOG="$KF_LOG_DIR/${KF_SOFTWARE,,}-uninstall-$KF_STAMP.log"
  { touch "$KF_LOG" && chmod 640 "$KF_LOG"; } 2>/dev/null || KF_LOG=""
  KF_AUDIT_DIRS=("/opt/kubeforge/${KF_SOFTWARE,,}")
  kf_log "Starting $KF_SOFTWARE uninstall. Config: $KF_CONFIG"

  if [[ -f "$KF_CONFIG" && "$KF_CONFIG" == *.enc ]]; then
    kf_log "Encrypted config detected; per-instance values are unavailable. Using standard paths and installed units."
    KF_CONFIG=""
  elif [[ -f "$KF_CONFIG" ]]; then
    if ! command -v python3 >/dev/null 2>&1; then
      kf_warn "python3 is unavailable, so $KF_CONFIG cannot be read. Using standard paths and installed units."
      KF_CONFIG=""
    elif ! python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$KF_CONFIG" 2>/dev/null; then
      kf_warn "Config file is not valid JSON: $KF_CONFIG. Using standard paths and installed units."
      KF_CONFIG=""
    else
      # The wrappers delete /opt/kubeforge/<software> (where the config lives)
      # before they finish; keep a private copy so later lookups still work.
      KF_CONFIG_COPY="$(mktemp /dev/shm/kf-uninstall-cfg.XXXXXX 2>/dev/null || mktemp)"
      chmod 600 "$KF_CONFIG_COPY"
      cp -- "$KF_CONFIG" "$KF_CONFIG_COPY"
      KF_CONFIG="$KF_CONFIG_COPY"
      trap 'rm -f -- "$KF_CONFIG_COPY"' EXIT
    fi
  else
    kf_log "Config file not found; using standard paths and installed units: $KF_CONFIG"
    KF_CONFIG=""
  fi

  echo "About to uninstall: $KF_SOFTWARE"
  echo "  packages:  $([[ "$KF_REMOVE_PACKAGES" == true ]] && echo 'removed' || echo 'preserved (--keep-packages)')"
  echo "  data:      $([[ "$KF_PURGE_DATA" == true ]] && echo 'WILL BE DELETED' || echo 'preserved (use --purge-data)')"
  echo "  symlinks:  $([[ "$KF_REMOVE_SYMLINKS" == true ]] && echo 'matching links removed' || echo 'preserved')"
  echo "  logs:      $([[ "$KF_REMOVE_LOGS" == true ]] && echo 'removed' || echo 'preserved')"
  if [[ "$KF_ASSUME_YES" != true ]]; then
    local answer
    read -r -p "Continue? [y/N] " answer || kf_fail "Confirmation cancelled"
    [[ "$answer" =~ ^[Yy]$ ]] || { kf_log "Cancelled by user."; exit 0; }
  fi
}

kf_add_audit_dir() { KF_AUDIT_DIRS+=("$@"); }

# Query the config JSON with a dotted path; "[]" iterates an array.
#   kf_query 'postgresql.instances[].data_directory'
# Prints one value per line (objects/arrays as JSON). Empty without a config.
kf_query() {
  [[ -n "$KF_CONFIG" && -f "$KF_CONFIG" ]] || return 0
  python3 - "$KF_CONFIG" "$1" <<'PY' 2>/dev/null || true
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
current = [data]
for part in [p for p in sys.argv[2].lstrip(".").split(".") if p]:
    each = part.endswith("[]")
    key = part[:-2] if each else part
    found = []
    for value in current:
        if key:
            value = value.get(key) if isinstance(value, dict) else None
        if value is None:
            continue
        if each:
            if isinstance(value, list):
                found.extend(v for v in value if v is not None)
        else:
            found.append(value)
    current = found
for value in current:
    if isinstance(value, bool):
        print("true" if value else "false")
    elif isinstance(value, (dict, list)):
        print(json.dumps(value))
    elif str(value).strip() != "":
        print(value)
PY
}

# First value of a config path, or the supplied default.
kf_json() {
  local out
  out="$(kf_query "$1")"
  out="${out%%$'\n'*}"
  if [[ -z "$out" || "$out" == null ]]; then out="${2:-}"; fi
  printf '%s' "$out"
}

# Value of NAME=... in a unit file's Environment= lines (quoted or not).
kf_unit_env() {
  local file="$1" name="$2"
  [[ -f "$file" ]] || return 0
  sed -n -E "s/^Environment=\"?${name}=([^\"]*)\"?[[:space:]]*$/\\1/p" "$file" 2>/dev/null | sed -n '$p'
}

# Value of -Dkey=value from a unit's ExecStart line.
kf_unit_sysprop() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  grep -oE -- "-D${key//./\\.}=[^[:space:]]+" "$file" 2>/dev/null | sed -n '$p' | cut -d= -f2-
}

kf_unit_files() {
  local prefix f
  shopt -s nullglob
  for prefix in "$@"; do
    for f in "$KF_SYSTEMD_DIR/${prefix}"*.service; do printf '%s\n' "$f"; done
  done
  shopt -u nullglob
}

kf_remove_unit() {
  local unit="$1"
  [[ -n "$unit" ]] || return 0
  [[ "$unit" == *.service || "$unit" == *.socket ]] || unit="$unit.service"
  if [[ "$KF_DRY_RUN" == 1 ]]; then kf_log "DRY-RUN: stop/disable/remove unit $unit"; return 0; fi
  systemctl stop "$unit" >/dev/null 2>&1 || true
  systemctl disable "$unit" >/dev/null 2>&1 || true
  local f
  for f in "$KF_SYSTEMD_DIR/$unit" "$KF_SYSTEMD_DIR/$unit.d"; do
    if [[ -e "$f" ]]; then rm -rf -- "$f"; kf_log "Removed $f"; fi
  done
  systemctl reset-failed "$unit" >/dev/null 2>&1 || true
}

# Stop, disable and delete every unit whose name starts with a prefix.
kf_remove_units() {
  local f units=()
  mapfile -t units < <(kf_unit_files "$@")
  for f in "${units[@]}"; do kf_remove_unit "$(basename "$f")"; done
  [[ "$KF_DRY_RUN" == 1 ]] || { systemctl daemon-reload >/dev/null 2>&1 || true; }
}

# Terminate processes still running from a removed location: an argv element
# equal to <path>, or ending in "=<path>" (-Dcatalina.base=..., -D <datadir>).
# Covers instances started by hand or by an older unit that no longer exists.
kf_kill_using() {
  local IFS=$' \t\n'
  local path="$1" pid arg hit pids=()
  [[ -n "$path" ]] || return 0
  for pid in /proc/[0-9]*; do
    pid="${pid#/proc/}"
    [[ "$pid" != "$$" && "$pid" != "$BASHPID" ]] || continue
    hit=false
    while IFS= read -r -d '' arg; do
      if [[ "$arg" == "$path" || "$arg" == *"=$path" ]]; then hit=true; break; fi
    done 2>/dev/null < "/proc/$pid/cmdline" || true
    [[ "$hit" == true ]] && pids+=("$pid")
  done
  ((${#pids[@]})) || return 0
  kf_log "Stopping leftover process(es) using $path: ${pids[*]}"
  [[ "$KF_DRY_RUN" == 1 ]] && return 0
  kill -TERM "${pids[@]}" 2>/dev/null || true
  local _
  for _ in $(seq 1 20); do
    local alive=false
    for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null && alive=true; done
    [[ "$alive" == true ]] || return 0
    sleep 0.5
  done
  kill -KILL "${pids[@]}" 2>/dev/null || true
}

kf_is_protected_path() {
  case "${1%/}" in
    ""|/|/bin|/boot|/data|/dev|/etc|/home|/lib|/lib32|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/usr/bin|/usr/lib|/usr/local|/usr/sbin|/usr/share|/var|/var/lib|/var/log|/var/tmp|/var/www|/opt/kubeforge) return 0 ;;
  esac
  return 1
}

# Delete only the explicit paths supplied; system roots are refused (warned, skipped).
kf_remove_paths() {
  local p
  for p in "$@"; do
    [[ -n "$p" ]] || continue
    if [[ "$p" != /* ]]; then kf_warn "Skipped relative path: $p"; continue; fi
    if kf_is_protected_path "$p"; then kf_warn "Refused to delete protected path: $p"; continue; fi
    p="${p%/}"
    if [[ "$KF_DRY_RUN" == 1 ]]; then kf_log "DRY-RUN: rm -rf -- $p"; continue; fi
    if [[ -L "$p" || -e "$p" ]]; then
      kf_run rm -rf -- "$p"
      if [[ ! -e "$p" && ! -L "$p" ]]; then kf_log "Removed $p"; fi
    fi
  done
}

# Remove directories only if they are now empty (shared parents like tomcat-instances).
kf_remove_empty_dirs() {
  local d
  for d in "$@"; do
    [[ -d "$d" ]] || continue
    kf_is_protected_path "$d" && continue
    if [[ -z "$(ls -A -- "$d" 2>/dev/null)" ]]; then kf_run rmdir -- "$d"; kf_log "Removed empty directory $d"; fi
  done
}

# Remove configured symlinks only when they still point at the configured
# source (never a foreign link). A dangling link is removed when its literal
# target is the configured source, even if that source is already gone.
kf_remove_symlinks() {
  [[ "$KF_REMOVE_SYMLINKS" == true && -n "$KF_CONFIG" ]] || return 0
  local item src dst items=()
  mapfile -t items < <(kf_query "$1")
  for item in "${items[@]}"; do
    [[ "$item" == "{"* ]] || continue
    src="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("source_path") or "")' "$item" 2>/dev/null || true)"
    dst="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("link_path") or "")' "$item" 2>/dev/null || true)"
    [[ -n "$src" && -n "$dst" && -L "$dst" ]] || continue
    local raw resolved_dst resolved_src
    raw="$(readlink -- "$dst" 2>/dev/null || true)"
    resolved_dst="$(readlink -f -- "$dst" 2>/dev/null || true)"
    resolved_src="$(readlink -f -- "$src" 2>/dev/null || true)"
    if [[ "$raw" == "$src" || ( -n "$resolved_dst" && -n "$resolved_src" && "$resolved_dst" == "$resolved_src" ) ]]; then
      kf_run rm -f -- "$dst"; kf_log "Removed symlink $dst -> $src"
    else
      kf_log "Preserved $dst: it no longer points to $src"
    fi
  done
}

# ------------------------------------------------------------------ packages
kf_pkg_manager() {
  local p
  for p in apt-get dnf yum zypper; do command -v "$p" >/dev/null 2>&1 && { printf '%s' "$p"; return 0; }; done
  return 0
}

# Print the packages (names or shell globs) that are present on this host.
# With mode "purge", Debian packages left in config-files state count too.
kf_installed_packages() {
  local IFS=$' \t\n'
  local mode="$1"; shift
  local pattern name status
  if [[ -n "${KF_FAKE_INSTALLED:-}" ]]; then
    local fake
    for pattern in "$@"; do
      for fake in $(tr ' ' '\n' <<<"$KF_FAKE_INSTALLED"); do
        # shellcheck disable=SC2053
        if [[ "$fake" == $pattern ]]; then printf '%s\n' "$fake"; fi
      done
    done | sort -u || true
    return 0
  fi
  if command -v dpkg-query >/dev/null 2>&1; then
    for pattern in "$@"; do
      while IFS=' ' read -r name status; do
        [[ -n "$name" ]] || continue
        case "$status" in
          ?n*) ;;                                                 # not installed
          ?c*) [[ "$mode" == purge ]] && printf '%s\n' "$name" ;; # config files only
          *) printf '%s\n' "$name" ;;
        esac
      done < <(dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' "$pattern" 2>/dev/null || true)
    done | sort -u || true
  elif command -v rpm >/dev/null 2>&1; then
    for pattern in "$@"; do rpm -qa --qf '%{NAME}\n' "$pattern" 2>/dev/null || true; done | sort -u || true
  fi
}

# Remove OS packages the installer added. Only packages actually present are
# passed to the package manager, so distro-specific name lists are safe.
kf_remove_packages() {
  local IFS=$' \t\n'
  local mode="$1"; shift
  if [[ "$KF_REMOVE_PACKAGES" != true ]]; then kf_log "Packages preserved (--keep-packages): $*"; return 0; fi
  local pm present=()
  pm="$(kf_pkg_manager)"
  mapfile -t present < <(kf_installed_packages "$mode" "$@")
  if ((${#present[@]} == 0)); then kf_log "No matching packages installed: $*"; return 0; fi
  kf_log "Removing packages ($mode): ${present[*]}"
  case "$pm" in
    apt-get)
      kf_run env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y -o DPkg::Lock::Timeout=300 "$mode" "${present[@]}" ;;
    dnf) kf_run dnf -y remove "${present[@]}" ;;
    yum) kf_run yum -y remove "${present[@]}" ;;
    zypper) kf_run zypper --non-interactive remove "${present[@]}" ;;
    *) kf_warn "No supported package manager found; packages left in place: ${present[*]}" ;;
  esac
}

# ------------------------------------------------------------------ firewall
# Did this software's installer record opening <port>? Each installer logs it
# differently, so all known formats are accepted. Only this software's own
# audit/log directories are searched: another product's rule for the same
# port is never taken as evidence.
kf_firewall_evidence() {
  local port="$1" d
  local pattern="firewall_rule_added.*:${port}/tcp|Opened TCP ${port} in active|\"firewall\".*port=${port}([^0-9]|$)|Added (UFW|firewalld) rule: ${port}/tcp|accept rule for TCP ${port}([^0-9]|$)"
  for d in "${KF_AUDIT_DIRS[@]}"; do
    [[ -d "$d" ]] || continue
    if grep -rEqs -- "$pattern" "$d" 2>/dev/null; then return 0; fi
  done
  return 1
}

kf_remove_firewall_ports() {
  local IFS=$' \t\n'
  local port out
  for port in "$@"; do
    [[ "$port" =~ ^[0-9]+$ ]] || continue
    if ! kf_firewall_evidence "$port"; then kf_log "Port $port: no installer record of a firewall rule; firewall unchanged"; continue; fi
    if command -v ufw >/dev/null 2>&1; then
      out="$(ufw status 2>/dev/null || true)"
      if [[ "$out" == *"Status: active"* ]] && grep -Eq "^${port}(/tcp)?[[:space:]]" <<<"$out"; then
        kf_run ufw --force delete allow "$port/tcp"; kf_log "Removed UFW rule for $port/tcp"
      fi
    fi
    if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
      if firewall-cmd --permanent --query-port="$port/tcp" >/dev/null 2>&1 || firewall-cmd --query-port="$port/tcp" >/dev/null 2>&1; then
        kf_run firewall-cmd --permanent --remove-port="$port/tcp"
        kf_run firewall-cmd --reload
        kf_log "Removed firewalld rule for $port/tcp"
      fi
    fi
    if command -v iptables >/dev/null 2>&1 && iptables -C INPUT -p tcp --dport "$port" -j ACCEPT >/dev/null 2>&1; then
      kf_run iptables -D INPUT -p tcp --dport "$port" -j ACCEPT
      if command -v netfilter-persistent >/dev/null 2>&1; then kf_run netfilter-persistent save
      elif [[ -d /etc/iptables ]]; then
        [[ "$KF_DRY_RUN" == 1 ]] || iptables-save > /etc/iptables/rules.v4 2>/dev/null || kf_warn "Could not persist iptables rules"
      fi
      kf_log "Removed iptables INPUT rule for TCP $port"
    fi
  done
}

kf_remove_instance_ports() {
  [[ -n "$KF_CONFIG" && -f "$KF_CONFIG" ]] || return 0
  local ports=()
  mapfile -t ports < <(python3 - "$KF_CONFIG" <<'PY' 2>/dev/null || true
import json, sys
keys = {"port", "listen_port", "http_port", "https_port"}
found = set()
def walk(node):
    if isinstance(node, dict):
        for k, v in node.items():
            if k in keys and isinstance(v, int) and not isinstance(v, bool):
                found.add(v)
            walk(v)
    elif isinstance(node, list):
        for v in node:
            walk(v)
try:
    walk(json.load(open(sys.argv[1], encoding="utf-8")))
except Exception:
    pass
for p in sorted(found):
    print(p)
PY
)
  # Called as a plain command under `set -e`; never end on a failed test.
  if ((${#ports[@]})); then kf_remove_firewall_ports "${ports[@]}"; fi
  return 0
}

# ------------------------------------------------------------------ service accounts
# Delete a system account only when its home is a location this uninstall
# owns (the installer creates it that way); a pre-existing account is kept.
kf_remove_account() {
  local user="$1"; shift
  local entry home allowed match=false
  entry="$(getent passwd "$user" 2>/dev/null || true)"
  if [[ -n "$entry" ]]; then
    home="$(cut -d: -f6 <<<"$entry")"
    for allowed in "$@"; do
      # shellcheck disable=SC2053
      [[ -n "$allowed" && "$home" == $allowed ]] && match=true
    done
    if [[ "$match" == true ]]; then
      kf_kill_user "$user"
      kf_run userdel "$user"; kf_log "Removed service account $user"
    else
      kf_log "Kept account $user: its home ($home) is not a KubeForge location"
    fi
  fi
  if getent group "$user" >/dev/null 2>&1 && [[ -z "$(getent group "$user" | cut -d: -f4)" ]] \
     && ! getent passwd "$user" >/dev/null 2>&1; then
    kf_run groupdel "$user"
  fi
  return 0
}

kf_kill_user() {
  [[ "$KF_DRY_RUN" == 1 ]] && return 0
  pkill -TERM -u "$1" >/dev/null 2>&1 || true
  sleep 1
  pkill -KILL -u "$1" >/dev/null 2>&1 || true
}

# ------------------------------------------------------------------ verification
# Record anything still present. <cmd> must succeed while the item exists.
kf_verify_gone() {
  local what="$1"; shift
  [[ "$KF_DRY_RUN" == 1 ]] && return 0
  if "$@" >/dev/null 2>&1; then KF_REMAINING+=("$what"); kf_log "STILL PRESENT: $what"; fi
  return 0
}

kf_path_exists() { [[ -e "$1" || -L "$1" ]]; }
kf_units_exist() { [[ -n "$(kf_unit_files "$@")" ]]; }
kf_cmd_exists() { command -v "$1" >/dev/null 2>&1; }

kf_finish() {
  [[ "$KF_DRY_RUN" == 1 ]] || { systemctl daemon-reload >/dev/null 2>&1 || true; }
  if ((${#KF_REMAINING[@]})); then
    local joined
    printf -v joined '%s; ' "${KF_REMAINING[@]}"
    kf_fail "$KF_SOFTWARE uninstall incomplete. Still present: ${joined%; }. See $KF_LOG"
  fi
  if ((KF_WARNINGS > 0)); then
    kf_log "$KF_SOFTWARE uninstallation completed with $KF_WARNINGS warning(s); nothing the installer checks for is left."
  else
    kf_log "$KF_SOFTWARE uninstallation completed."
  fi
  echo "Uninstalled $KF_SOFTWARE. Log: ${KF_LOG:-<none>}"
}
