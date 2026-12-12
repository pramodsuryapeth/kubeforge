#!/usr/bin/env bash
# Removes everything MySQLInstallation.sh set up: the MySQL server and client
# packages, the managed my.cnf drop-in, symlinks and the KubeForge state.
# Without --purge-data the packages are removed but their data and config
# (/var/lib/mysql, /etc/mysql) stay, so a re-install keeps the existing
# databases and users. With --purge-data both are deleted.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init mysql /opt/kubeforge/mysql/config/worker-config.json "$@"
kf_remove_unit mysql
kf_remove_unit mysqld
kf_remove_symlinks 'mysql.symlink'
kf_remove_instance_ports

# The automation-owned drop-in (the installer never edits vendor files).
kf_remove_paths \
  /etc/mysql/mysql.conf.d/zz-software-installation-mysql.cnf \
  /etc/my.cnf.d/zz-software-installation-mysql.cnf \
  /etc/mysql/conf.d/zz-software-installation-mysql.cnf

MODE=remove
if [[ "$KF_PURGE_DATA" == true ]]; then
  MODE=purge
  # Let the Debian package delete its databases without prompting.
  if command -v debconf-set-selections >/dev/null 2>&1; then
    for v in $(kf_installed_packages purge 'mysql-server-[0-9]*' | grep -vE 'core' || true); do
      [[ "$KF_DRY_RUN" == 1 ]] || printf '%s %s/postrm_remove_databases boolean true\n' "$v" "$v" | debconf-set-selections || true
    done
  fi
fi
# mysql-common is deliberately absent: other client libraries depend on it.
kf_remove_packages "$MODE" mysql-server 'mysql-server-*' mysql-client 'mysql-client-*' \
  mysql-community-server mysql-community-server-core mysql-community-client mysql-community-client-core

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths "$(kf_json mysql.data_directory /var/lib/mysql)" /var/log/mysql
fi
kf_remove_paths /opt/kubeforge/mysql

if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_verify_gone "mysqld binary ($(command -v mysqld 2>/dev/null))" kf_cmd_exists mysqld; fi
kf_finish
