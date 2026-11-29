#!/usr/bin/env bash
# Shared helpers for KubeForge software uninstallers.
#
# Source this from a <Software>Uninstall.sh wrapper, then call:
#   kf_uninstall_init <software> <default-config-path> "$@"
#   kf_remove_units <unit-name-prefix>...
#   kf_remove_paths <path>...
#   kf_remove_symlinks <jq-expression-for-symlink-objects>
#   kf_remove_firewall_ports <port>...
#   kf_finish
#
# Optional arguments accepted by every wrapper:
#   [config.json]      same config used during installation (optional)
#   --purge-data       also delete application data / web roots / databases
#   --keep-symlinks    preserve configured symlinks (default: remove matching ones)
#   --keep-logs        preserve per-instance logs
#   -y, --yes          skip confirmation
#   -h, --help         show usage
#
# Default behaviour removes everything the installer created EXCEPT data,
# which is only deleted with --purge-data. Nothing outside the recorded
# configuration and the software's own directories is touched.
set -Eeuo pipefail
IFS=$'\n\t'

KF_SOFTWARE=""
KF_CONFIG=""
KF_PURGE_DATA=false
KF_REMOVE_SYMLINKS=true
KF_REMOVE_LOGS=true
KF_ASSUME_YES=false
KF_LOG_DIR="${KF_UNINSTALL_LOG_DIR:-/var/log/kubeforge-uninstall}"
KF_LOG=""
KF_STAMP="$(date +%Y%m%d-%H%M%S)"

kf_fail() { echo "ERROR: $*" >&2; exit 1; }

kf_log() {
  local line
  line="[$(date -Is)] $*"
  if [[ -n "$KF_LOG" ]]; then printf '%s\n' "$line" | tee -a "$KF_LOG"; else printf '%s\n' "$line"; fi
}

kf_usage() {
  cat <<EOF
Usage: sudo $0 [config.json] [options]

Uninstalls ${KF_SOFTWARE:-this software} from this VM.

Options:
  --purge-data       Delete application data too (databases, web roots, Harbor data).
  --keep-symlinks    Leave configured symlinks in place.
  --keep-logs        Leave per-instance logs in place.
  -y, --yes          Do not ask for confirmation.
  -h, --help         Show this help.

Pass the same JSON config used during installation to remove per-instance
units, ports, symlinks and data precisely. Without it, only the software's
standard KubeForge directories and unit-name prefixes are removed.
EOF
}

kf_uninstall_init() {
  KF_SOFTWARE="$1"; local default_config="$2"; shift 2
  while (($#)); do
    case "$1" in
      --purge-data) KF_PURGE_DATA=true ;;
      --keep-symlinks) KF_REMOVE_SYMLINKS=false ;;
      --keep-logs) KF_REMOVE_LOGS=false ;;
      -y|--yes) KF_ASSUME_YES=true ;;
      -h|--help) kf_usage; exit 0 ;;
      -*) kf_fail "Unknown option: $1" ;;
      *) [[ -z "$KF_CONFIG" ]] || kf_fail "Only one config path may be supplied"; KF_CONFIG="$1" ;;
    esac
    shift
  done
  [[ -z "$KF_CONFIG" ]] && KF_CONFIG="$default_config"
  [[ $EUID -eq 0 ]] || kf_fail "Run with sudo: sudo $0 [config.json] [options]"
  mkdir -p "$KF_LOG_DIR"; chmod 750 "$KF_LOG_DIR"
  KF_LOG="$KF_LOG_DIR/${KF_SOFTWARE,,}-uninstall-$KF_STAMP.log"
  touch "$KF_LOG"; chmod 640 "$KF_LOG"
  kf_log "Starting $KF_SOFTWARE uninstall. Config: $KF_CONFIG"
  if [[ -f "$KF_CONFIG" && "$KF_CONFIG" == *.enc ]]; then
    kf_log "Encrypted config detected; per-instance values are unavailable. Using standard paths only."
    KF_CONFIG=""
  elif [[ -f "$KF_CONFIG" ]]; then
    command -v jq >/dev/null || kf_fail "jq is required to read $KF_CONFIG"
    jq -e . "$KF_CONFIG" >/dev/null || kf_fail "Config file is not valid JSON: $KF_CONFIG"
  else
    kf_log "Config file not found; using standard paths only: $KF_CONFIG"
    KF_CONFIG=""
  fi
  echo "About to uninstall: $KF_SOFTWARE"
  echo "  data:      $([[ "$KF_PURGE_DATA" == true ]] && echo 'WILL BE DELETED' || echo 'preserved (use --purge-data)')"
  echo "  symlinks:  $([[ "$KF_REMOVE_SYMLINKS" == true ]] && echo 'matching links removed' || echo 'preserved')"
  echo "  logs:      $([[ "$KF_REMOVE_LOGS" == true ]] && echo 'removed' || echo 'preserved')"
  if [[ "$KF_ASSUME_YES" != true ]]; then
    local answer
    read -r -p "Continue? [y/N] " answer || kf_fail "Confirmation cancelled"
    [[ "$answer" =~ ^[Yy]$ ]] || { kf_log "Cancelled by user."; exit 0; }
  fi
}

# Read a value from the config JSON. Returns empty when there is no config.
kf_json() {
  [[ -n "$KF_CONFIG" ]] || return 0
  jq -r "$1 // empty" "$KF_CONFIG" 2>/dev/null || true
}

# Iterate over objects matched by a jq expression and remove only symlinks
# whose resolved target is the configured source (never a foreign link).
kf_remove_symlinks() {
  [[ "$KF_REMOVE_SYMLINKS" == true && -n "$KF_CONFIG" ]] || return 0
  local expression="$1" item src dst
  while IFS= read -r item; do
    [[ -n "$item" ]] || continue
    src="$(jq -r '.source_path // empty' <<<"$item")"
    dst="$(jq -r '.link_path // empty' <<<"$item")"
    [[ -n "$src" && -n "$dst" && -e "$src" ]] || continue
    local resolved_dst resolved_src
    resolved_dst="$(readlink -f -- "$dst" 2>/dev/null || true)"
    resolved_src="$(readlink -f -- "$src" 2>/dev/null || true)"
    # Never delete a link when resolution failed: two empty strings must not
    # be treated as a match.
    if [[ -L "$dst" && -n "$resolved_dst" && -n "$resolved_src" && "$resolved_dst" == "$resolved_src" ]]; then
      rm -f -- "$dst"; kf_log "Removed symlink $dst -> $src"
    elif [[ -L "$dst" ]]; then
      kf_log "Preserved $dst: it no longer points to $src"
    fi
  done < <(jq -c "$expression | if type==\"array\" then .[] else . end" "$KF_CONFIG" 2>/dev/null || true)
}

kf_remove_unit() {
  local unit="$1"
  [[ -n "$unit" ]] || return 0
  systemctl stop "$unit" >/dev/null 2>&1 || true
  systemctl disable "$unit" >/dev/null 2>&1 || true
  local f
  for f in "/etc/systemd/system/$unit" "/etc/systemd/system/${unit}.service" "/etc/systemd/system/${unit}.socket"; do
    [[ -f "$f" ]] && { rm -f -- "$f"; kf_log "Removed unit file $f"; }
  done
}

# Remove unit files whose name starts with any of the supplied prefixes.
kf_remove_units() {
  local prefix unit files=()
  systemctl daemon-reload >/dev/null 2>&1 || true
  for prefix in "$@"; do
    shopt -s nullglob
    for f in /etc/systemd/system/"${prefix}"*.service /etc/systemd/system/"${prefix}"*.socket; do
      files+=("$(basename "$f")")
    done
    shopt -u nullglob
  done
  for unit in "${files[@]}"; do kf_remove_unit "$unit"; done
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl reset-failed >/dev/null 2>&1 || true
}

# Delete only the explicit paths supplied; protected system roots are refused.
kf_remove_paths() {
  local p
  for p in "$@"; do
    [[ -n "$p" ]] || continue
    case "$p" in
      /|/etc|/usr|/var|/opt|/home|/root|/boot|/dev|/proc|/sys|/var/lib|/var/log) kf_fail "Refusing to delete protected path: $p" ;;
    esac
    if [[ -L "$p" ]]; then rm -f -- "$p"; kf_log "Removed symlink $p"
    elif [[ -d "$p" ]]; then rm -rf -- "$p"; kf_log "Removed directory $p"
    elif [[ -e "$p" ]]; then rm -f -- "$p"; kf_log "Removed file $p"
    fi
  done
}

# Remove firewall rules only when an installer audit recorded adding them.
KF_AUDIT_DIRS="${KF_AUDIT_DIRS:-/var/log/kubeforge-uninstall /var/log/nginx-automation /opt/kubeforge}"
kf_remove_firewall_ports() {
  # The global IFS is newline/tab (so path lists keep spaces). Restore the
  # default word splitting here so the space-separated audit-dir list expands
  # into individual directories and callers can pass several ports at once.
  local IFS=$' \t\n'
  local port evidence=false d f entry
  for port in "$@"; do
    [[ "$port" =~ ^[0-9]+$ ]] || continue
    evidence=false
    for d in $KF_AUDIT_DIRS; do
      [[ -d "$d" ]] || continue
      while IFS= read -r -d '' f; do
        if grep -Eq "firewall_rule_added.*:${port}/tcp" "$f" 2>/dev/null; then evidence=true; fi
      done < <(find "$d" -type f -name '*.jsonl' -print0 2>/dev/null || true)
    done
    if [[ "$evidence" != true ]]; then kf_log "Port $port: no installer audit record, firewall unchanged"; continue; fi
    if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
      ufw status | grep -Eq "^${port}/tcp[[:space:]]" && { ufw --force delete allow "$port/tcp" || true; kf_log "Removed UFW rule for $port/tcp"; }
    fi
    if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
      firewall-cmd --query-port="$port/tcp" >/dev/null 2>&1 && { firewall-cmd --permanent --remove-port="$port/tcp" >/dev/null || true; firewall-cmd --reload >/dev/null || true; kf_log "Removed firewalld rule for $port/tcp"; }
    fi
  done
}

kf_remove_instance_ports() {
  [[ -n "$KF_CONFIG" ]] || return 0
  local ports=()
  mapfile -t ports < <(jq -r '[.. | objects | .listen_port? // .port? // .http_port? // empty] | unique[]' "$KF_CONFIG" 2>/dev/null || true)
  # This helper is called as a plain command from wrappers running under
  # `set -e`. Ending with a failed `&&` list would abort the whole uninstall
  # before any paths were removed when the config has no ports.
  if ((${#ports[@]})); then kf_remove_firewall_ports "${ports[@]}"; fi
  return 0
}

kf_finish() {
  systemctl daemon-reload >/dev/null 2>&1 || true
  kf_log "$KF_SOFTWARE uninstallation completed."
  echo "Uninstalled $KF_SOFTWARE. Log: $KF_LOG"
}
