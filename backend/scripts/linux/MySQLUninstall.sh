#!/usr/bin/env bash
# Removes MySQL managed state. Data (/var/lib/mysql) is deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init mysql /opt/kubeforge/mysql/config/worker-config.json "$@"
kf_remove_unit mysql
kf_remove_unit mysqld
kf_remove_symlinks '.mysql.symlink? // empty'
kf_remove_instance_ports

if [[ "$KF_PURGE_DATA" == true ]]; then
  DATA_DIR="$(kf_json '.mysql.data_directory // "/var/lib/mysql"')"
  [[ -n "$DATA_DIR" ]] && kf_remove_paths "$DATA_DIR"
fi
kf_remove_paths /opt/kubeforge/mysql
kf_finish
