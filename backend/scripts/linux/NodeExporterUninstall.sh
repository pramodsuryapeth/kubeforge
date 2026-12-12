#!/usr/bin/env bash
# Removes everything NodeExporterInstallation.sh created: node-exporter.service,
# the /usr/local/bin/node_exporter binary, the node_exporter system account,
# firewall rules and the installer's own log/state directories. The textfile
# collector directory is deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init node-exporter /opt/kubeforge/node-exporter/config/worker-config.json "$@"
kf_add_audit_dir /var/log/node-exporter-automation

kf_remove_unit node-exporter.service
[[ "$KF_DRY_RUN" == 1 ]] || { systemctl daemon-reload >/dev/null 2>&1 || true; }
kf_remove_instance_ports

if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_remove_paths /usr/local/bin/node_exporter; fi
kf_remove_account node_exporter /var/lib/node-exporter

if [[ "$KF_PURGE_DATA" == true ]]; then
  mapfile -t TEXTFILE < <(kf_query 'textfile_dir')
  kf_remove_paths "${TEXTFILE[@]:-/var/lib/node-exporter/textfile}"
  kf_remove_empty_dirs /var/lib/node-exporter
fi

kf_remove_paths /var/lib/node-exporter-automation
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/node-exporter-automation; fi
kf_remove_paths /opt/kubeforge/node-exporter

kf_verify_gone "node-exporter.service" kf_path_exists /etc/systemd/system/node-exporter.service
if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_verify_gone "/usr/local/bin/node_exporter" kf_path_exists /usr/local/bin/node_exporter; fi
kf_finish
