#!/usr/bin/env bash
# Removes everything GrafanaInstallation.sh created: the KubeForge drop-in for
# grafana-server.service, the grafana package, the Grafana repository and its
# signing key, the provisioned data source, firewall rules and the installer's
# own log/state directories. The installer stops with KF_ALREADY_INSTALLED
# whenever Grafana exists, so the package must go for a re-install to work.
# Dashboards, users and plugins (/var/lib/grafana) are deleted only with
# --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init grafana /opt/kubeforge/grafana/config/worker-config.json "$@"
kf_add_audit_dir /var/log/grafana-automation

kf_remove_unit grafana-server.service    # stops it and removes the KubeForge drop-in directory
kf_remove_instance_ports
kf_remove_paths /etc/grafana/provisioning/datasources/kubeforge-prometheus.yaml

if [[ "$KF_REMOVE_PACKAGES" == true ]]; then
  kf_remove_packages purge grafana
  kf_remove_paths /etc/apt/sources.list.d/grafana.list /etc/apt/keyrings/grafana.gpg \
    /etc/yum.repos.d/grafana.repo /etc/zypp/repos.d/grafana.repo
  # Package removal leaves the account the package created (home /usr/share/grafana).
  kf_remove_account grafana /usr/share/grafana
  # RPM removal keeps a modified grafana.ini as .rpmsave; nothing else uses /etc/grafana.
  kf_remove_paths /etc/grafana
fi
if [[ "$KF_PURGE_DATA" == true ]]; then kf_remove_paths /var/lib/grafana; fi
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/grafana; fi

kf_remove_paths /var/lib/grafana-automation
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/grafana-automation; fi
kf_remove_paths /opt/kubeforge/grafana

kf_verify_gone "grafana-server.service KubeForge drop-in" kf_path_exists /etc/systemd/system/grafana-server.service.d/kubeforge.conf
if [[ "$KF_REMOVE_PACKAGES" == true ]]; then
  kf_verify_gone "grafana-server binary" kf_cmd_exists grafana-server
  kf_verify_gone "grafana package repository" kf_path_exists /etc/apt/sources.list.d/grafana.list
fi
kf_finish
