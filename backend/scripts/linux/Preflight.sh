#!/usr/bin/env bash
# KubeForge Linux preflight. Runs BEFORE the real install script, as root,
# read-only: it changes nothing on the host (the only write is nothing at all;
# fixes are applied separately by KubeForge AI after this report).
#
# Why: an install script that fails late (for example on a busy port) has
# already installed packages. Re-running it with a new port then stops with
# "already installed" and the port is never configured. Everything a script
# would fail on and that needs a user decision or a host repair is checked here
# first, so it is resolved before anything is installed.
#
# Usage:
#   Preflight.sh --software ID
#                [--port PORT:OWNUNIT_REGEX ...]   (OWNUNIT_REGEX may be empty)
#                [--storage PATH:BYTES ...]
#                [--lock-wait SECONDS]
#
# Output: one line per finding, each beginning with "KF_PF " followed by a JSON
# object, and a final "KF_PF_DONE" line. The exit code is always 0 when the
# checks themselves ran; KubeForge decides what a finding means.
set -uo pipefail
IFS=$' \t\n'

SOFTWARE=""
PORTS=()
STORAGE=()
LOCK_WAIT=120

while (($#)); do
  case "$1" in
    --software) SOFTWARE="${2:-}"; shift 2 ;;
    --port) PORTS+=("${2:-}"); shift 2 ;;
    --storage) STORAGE+=("${2:-}"); shift 2 ;;
    --lock-wait) LOCK_WAIT="${2:-120}"; shift 2 ;;
    *) echo "Preflight: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$LOCK_WAIT" =~ ^[0-9]+$ ]] || LOCK_WAIT=120

# JSON string escaping without jq/python (neither is guaranteed on a new VM).
jstr() {
  local s="${1-}"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"; s="${s//$'\r'/ }"; s="${s//$'\t'/ }"
  s="$(printf '%s' "$s" | tr -d '\000-\037')"
  printf '"%s"' "$s"
}
emit() { printf 'KF_PF %s\n' "$1"; }

# ------------------------------------------------------------------ ports
unit_of_pid() {
  # systemd unit owning a PID, from its cgroup (e.g. tomcat-main.service).
  local pid="$1" line unit=""
  [[ -r "/proc/$pid/cgroup" ]] || { printf ''; return; }
  while IFS= read -r line; do
    unit="$(printf '%s' "$line" | grep -oE '[^/]+\.(service|scope)' | tail -n 1)"
    [[ -n "$unit" ]] && break
  done < "/proc/$pid/cgroup"
  printf '%s' "$unit"
}

listeners() {
  # Prints "pid name" for every process listening on TCP port $1.
  local port="$1" out
  if command -v ss >/dev/null 2>&1; then
    out="$(ss -H -ltnp "( sport = :$port )" 2>/dev/null || true)"
    if [[ -n "$out" ]]; then
      local pids
      pids="$(printf '%s\n' "$out" | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u)"
      if [[ -z "$pids" ]]; then printf '0 unknown\n'; return; fi
      local p
      for p in $pids; do printf '%s %s\n' "$p" "$(cat "/proc/$p/comm" 2>/dev/null || echo unknown)"; done
    fi
    return
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -F pc 2>/dev/null | awk '/^p/{p=substr($0,2)} /^c/{print p, substr($0,2)}' | sort -u
    return
  fi
  # Last resort: /proc/net/tcp* (state 0A = LISTEN). No PID available.
  local hex; hex="$(printf '%04X' "$port")"
  if cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v h="$hex" '{split($2,a,":"); if (a[2]==h && $4=="0A") f=1} END {exit f?0:1}'; then
    printf '0 unknown\n'
  fi
}

for spec in "${PORTS[@]}"; do
  port="${spec%%:*}"
  own="${spec#*:}"; [[ "$spec" == *:* ]] || own=""
  [[ "$port" =~ ^[0-9]+$ ]] || continue
  busy=0
  while read -r pid name; do
    [[ -n "${pid:-}" ]] || continue
    busy=1
    unit=""; [[ "$pid" != 0 ]] && unit="$(unit_of_pid "$pid")"
    owned=false
    if [[ -n "$own" && -n "$unit" && "$unit" =~ ^(${own})$ ]]; then owned=true; fi
    # Harbor publishes its ports through Docker, not a unit: ours when the container's folder has KubeForge's marker.
    if [[ "$own" == kubeforge-harbor ]] && command -v docker >/dev/null 2>&1; then
      dir="$(docker ps --filter "publish=$port" --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | sed -n 1p || true)"
      if [[ -n "$dir" && -f "$dir/.kubeforge-managed" ]]; then owned=true; fi
    fi
    emit "{\"check\":\"port\",\"port\":$port,\"status\":\"busy\",\"pid\":${pid:-0},\"process\":$(jstr "$name"),\"unit\":$(jstr "$unit"),\"owned\":$owned}"
  done < <(listeners "$port")
  (( busy )) || emit "{\"check\":\"port\",\"port\":$port,\"status\":\"free\"}"
done

# ---------------------------------------------------------------- storage
for spec in "${STORAGE[@]}"; do
  path="${spec%:*}"; need="${spec##*:}"
  [[ "$need" =~ ^[0-9]+$ && "$path" == /* ]] || continue
  probe="$path"
  while [[ ! -d "$probe" && "$probe" != "/" ]]; do probe="$(dirname "$probe")"; done
  free="$(df -PB1 "$probe" 2>/dev/null | awk 'NR==2 {print $4}')"
  [[ "$free" =~ ^[0-9]+$ ]] || { emit "{\"check\":\"storage\",\"path\":$(jstr "$path"),\"status\":\"unknown\"}"; continue; }
  status=ok; (( free >= need )) || status=low
  emit "{\"check\":\"storage\",\"path\":$(jstr "$path"),\"probe\":$(jstr "$probe"),\"required\":$need,\"free\":$free,\"status\":\"$status\"}"
done

# ------------------------------------------------------- package manager
if command -v apt-get >/dev/null 2>&1 && [[ "${KF_PF_SKIP_APT:-0}" != 1 ]]; then
  # 1. Stale installation-media source: every apt-get update fails on a new VM
  #    that was installed from an ISO which is no longer attached.
  APT_ETC="${KF_PF_APT_ETC:-/etc/apt}"   # test hook
  files=("$APT_ETC"/sources.list "$APT_ETC"/sources.list.d/*.list "$APT_ETC"/sources.list.d/*.sources)
  for f in "${files[@]}"; do
    [[ -f "$f" ]] || continue
    while IFS= read -r hit; do
      [[ -n "$hit" ]] || continue
      emit "{\"check\":\"apt_cdrom\",\"status\":\"bad\",\"file\":$(jstr "$f"),\"line\":$(jstr "$hit")}"
    done < <(grep -nE '^[[:space:]]*([Dd][Ee][Bb](-[Ss][Rr][Cc])?[[:space:]].*(cdrom:|file:/cdrom|file:///cdrom)|[Uu][Rr][Ii][Ss]:[[:space:]]*.*(cdrom:|file:/cdrom|file:///cdrom))' "$f" 2>/dev/null || true)
  done

  # 2. apt/dpkg lock: a fresh VM runs unattended-upgrades right after boot.
  #    Wait for it instead of failing the install half way.
  lock_holder() {
    local l p=""
    for l in /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock; do
      [[ -e "$l" ]] || continue
      if command -v fuser >/dev/null 2>&1; then
        p="$(fuser "$l" 2>/dev/null | tr -s ' \t' '\n\n' | grep -E '^[0-9]+$' | sed -n 1p || true)"
        [[ -n "$p" ]] && { printf '%s\n' "$p"; return 0; }
      fi
    done
    # Without fuser: a running apt/dpkg, or an unattended-upgrade run. The
    # permanent unattended-upgrade-shutdown daemon holds no lock; ignore it.
    for p in $(pgrep -x 'apt|apt-get|dpkg|unattended-upgr' 2>/dev/null || true); do
      tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -- 'unattended-upgrade-shutdown' >/dev/null && continue
      printf '%s\n' "$p"; return 0
    done
    return 0
  }
  waited=0
  holder="$(lock_holder || true)"
  while [[ -n "$holder" && $waited -lt $LOCK_WAIT ]]; do
    sleep 5; waited=$((waited + 5)); holder="$(lock_holder || true)"
  done
  if [[ -n "$holder" ]]; then
    emit "{\"check\":\"apt_lock\",\"status\":\"bad\",\"pid\":$holder,\"process\":$(jstr "$(cat "/proc/$holder/comm" 2>/dev/null || echo unknown)"),\"waited\":$waited}"
  elif (( waited > 0 )); then
    emit "{\"check\":\"apt_lock\",\"status\":\"ok\",\"waited\":$waited}"
  fi

  # 3. dpkg interrupted: every later apt-get install refuses to run.
  audit_out="$(dpkg --audit 2>/dev/null | head -n 5 || true)"
  if [[ -n "$audit_out" ]]; then
    emit "{\"check\":\"dpkg_interrupted\",\"status\":\"bad\",\"detail\":$(jstr "$audit_out")}"
  fi
fi

# ------------------------------------------------- software already present
# Only for scripts that deliberately refuse to take over an existing install.
case "$SOFTWARE" in
  nginx)
    nginx_bin="$(command -v nginx 2>/dev/null || true)"
    if [[ -n "$nginx_bin" ]]; then
      # Installed by an earlier KubeForge run? Then the script reuses it.
      owned=false
      # KubeForge runs the script with its own state and log folders; the
      # /var paths are the script's defaults when it is run by hand.
      if [[ -f /opt/kubeforge/nginx/status/kubeforge-installed-package || -f /var/lib/nginx-automation/kubeforge-installed-package ]] \
        || grep -hs '"event":"nginx_installed"' /opt/kubeforge/nginx/logs/*.jsonl /var/log/nginx-automation/*.jsonl | grep -q .; then
        owned=true
      fi
      emit "{\"check\":\"present\",\"software\":\"nginx\",\"status\":\"present\",\"path\":$(jstr "$nginx_bin"),\"owned\":$owned}"
    fi
    ;;
  harbor)
    for d in /opt/harbor /opt/harbor-* /usr/local/harbor; do
      [[ -d "$d" ]] || continue
      if [[ -f "$d/harbor.yml" || -f "$d/docker-compose.yml" ]]; then
        # The script continues an install that carries KubeForge's own marker.
        owned=false; [[ -f "$d/.kubeforge-managed" ]] && owned=true
        emit "{\"check\":\"present\",\"software\":\"harbor\",\"status\":\"present\",\"path\":$(jstr "$d"),\"owned\":$owned}"
      fi
    done
    ;;
esac

echo "KF_PF_DONE"
exit 0
