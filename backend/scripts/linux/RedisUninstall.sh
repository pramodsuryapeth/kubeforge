#!/usr/bin/env bash
# Removes everything RedisInstallation.sh created: per-instance systemd units,
# instance config/logs, symlinks, firewall rules, the installer's own log/state
# directories and the Redis OS package itself. The installer stops with
# KF_ALREADY_INSTALLED whenever a redis-server binary exists, so the package
# must go for a re-install to work. Instance data (RDB/AOF files) is deleted
# only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init redis /opt/kubeforge/redis/config/worker-config.json "$@"
kf_add_audit_dir /var/log/redis-automation

# Instance names: from the config, plus any instance directory or unit left on disk.
mapfile -t NAMES < <(
  { kf_query 'instances[].name'
    for d in /etc/redis-instances/*; do [[ -d "$d" ]] && basename "$d"; done
    for f in $(kf_unit_files redis-); do n="$(basename "$f" .service)"; printf '%s\n' "${n#redis-}"; done
  } 2>/dev/null | grep -E '^[A-Za-z0-9_-]{1,32}$' | grep -vx server | sort -u || true)

kf_remove_units redis-
kf_remove_symlinks 'instances[].symlink'
kf_remove_instance_ports

for name in "${NAMES[@]}"; do
  kf_remove_paths "/etc/redis-instances/$name"
  if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths "/var/log/redis-instances/$name"; fi
done
kf_remove_empty_dirs /etc/redis-instances /var/log/redis-instances

if [[ "$KF_PURGE_DATA" == true ]]; then
  mapfile -t DATA_DIRS < <(kf_query 'instances[].data_dir')
  for base in "${DATA_DIRS[@]}" /var/lib/redis-instances; do
    [[ -n "$base" ]] || continue
    for name in "${NAMES[@]}"; do kf_remove_paths "$base/$name"; done
  done
  kf_remove_empty_dirs /var/lib/redis-instances
fi

# Redis itself (Debian/Ubuntu, RPM, Amazon Linux and valkey names; only installed ones are touched).
kf_remove_packages purge redis-server redis-tools redis redis6 valkey
# The installer creates a redis account only when no package provided one (home /var/lib/redis-instances).
kf_remove_account redis /var/lib/redis-instances

kf_remove_paths /var/lib/redis-automation
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/redis-automation; fi
kf_remove_paths /opt/kubeforge/redis

kf_verify_gone "redis-* systemd units" kf_units_exist redis-
if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_verify_gone "redis-server binary ($(command -v redis-server 2>/dev/null))" kf_cmd_exists redis-server; fi
kf_finish
