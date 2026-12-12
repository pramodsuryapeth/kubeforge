#!/usr/bin/env bash
# Removes everything PrometheusInstallation.sh created: prometheus.service, the
# /usr/local/bin/prometheus and promtool binaries, /etc/prometheus (config and
# scrape targets), the prometheus system account, firewall rules and the
# installer's own log/state directories. The TSDB data directory is deleted
# only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init prometheus /opt/kubeforge/prometheus/config/worker-config.json "$@"
kf_add_audit_dir /var/log/prometheus-automation

UNIT_FILE=/etc/systemd/system/prometheus.service
# Was this install KubeForge's? The distro package uses the same account name and
# home (/var/lib/prometheus), so account and data are only touched when it was.
OURS=false
if [[ -f "$UNIT_FILE" ]] && grep -qxF 'Description=Prometheus (KubeForge)' "$UNIT_FILE"; then OURS=true; fi
for marker in /opt/kubeforge/prometheus/status/kubeforge-installed /var/lib/prometheus-automation/kubeforge-installed; do
  [[ -f "$marker" ]] && OURS=true
done
# Only a unit the installer wrote is ours; a distro prometheus.service is left alone.
if [[ -f "$UNIT_FILE" ]] && grep -qxF 'Description=Prometheus (KubeForge)' "$UNIT_FILE"; then
  # Data directory from the unit itself, in case the config is unavailable.
  UNIT_DATA="$(grep -oE -- '--storage\.tsdb\.path=[^[:space:]]+' "$UNIT_FILE" | head -1 | cut -d= -f2- || true)"
  kf_remove_unit prometheus.service
  [[ "$KF_DRY_RUN" == 1 ]] || { systemctl daemon-reload >/dev/null 2>&1 || true; }
else
  UNIT_DATA=""
  [[ -f "$UNIT_FILE" ]] && kf_warn "$UNIT_FILE was not written by KubeForge; left in place."
fi
kf_remove_instance_ports

if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_remove_paths /usr/local/bin/prometheus /usr/local/bin/promtool; fi
if [[ ! -f /etc/prometheus/prometheus.yml ]] || grep -q 'Managed by KubeForge' /etc/prometheus/prometheus.yml; then
  kf_remove_paths /etc/prometheus
else
  kf_warn "/etc/prometheus/prometheus.yml was not written by KubeForge; left in place."
fi
if [[ "$OURS" == true ]]; then
  kf_remove_account prometheus /var/lib/prometheus
else
  kf_log "No KubeForge Prometheus install found; the prometheus account and data are left alone."
fi

if [[ "$KF_PURGE_DATA" == true && "$OURS" == true ]]; then
  DATA="$(kf_json data_dir "${UNIT_DATA:-/var/lib/prometheus}")"
  kf_remove_paths "$DATA"
  [[ "$DATA" == /var/lib/prometheus ]] || kf_remove_empty_dirs /var/lib/prometheus
fi

kf_remove_paths /var/lib/prometheus-automation
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/prometheus-automation; fi
kf_remove_paths /opt/kubeforge/prometheus

kf_verify_gone "prometheus.service (KubeForge)" grep -qxF 'Description=Prometheus (KubeForge)' "$UNIT_FILE"
if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_verify_gone "/usr/local/bin/prometheus" kf_path_exists /usr/local/bin/prometheus; fi
kf_finish
