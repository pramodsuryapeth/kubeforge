#!/usr/bin/env bash
# Removes PostgreSQL instances, systemd units and symlinks created by PostgreSQLInstallation.sh.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init postgresql /opt/kubeforge/postgresql/config/worker-config.json "$@"
kf_remove_units postgresql-
kf_remove_symlinks '.postgresql.symlink? // empty'
kf_remove_instance_ports

if [[ "$KF_PURGE_DATA" == true ]]; then
  while IFS= read -r dir; do
    [[ -n "$dir" ]] && kf_remove_paths "$dir"
  done < <(jq -r '.postgresql.instances[]?.data_directory // empty' "$KF_CONFIG" 2>/dev/null || true)
fi
kf_remove_paths /opt/kubeforge/postgresql
kf_finish
