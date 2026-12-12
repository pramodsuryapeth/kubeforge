#!/usr/bin/env bash
# Removes everything NginxInstallation.sh created: per-site systemd units,
# instance config/state/logs, symlinks, firewall rules, the installer's own
# log/state directories and the NGINX OS package itself. The installer stops
# with KF_ALREADY_INSTALLED whenever an nginx binary exists, so the package
# must go for a re-install to work. Web roots are deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init nginx /opt/kubeforge/nginx/config/worker-config.json "$@"
kf_add_audit_dir /var/log/nginx-automation

# Instance names: from the config, plus any instance directory left on disk
# (covers a missing config and sites from earlier runs).
mapfile -t NAMES < <(
  { kf_query 'instances[].name'
    for d in /etc/nginx-instances/* /var/lib/nginx-instances/*; do [[ -d "$d" ]] && basename "$d"; done
    for f in $(kf_unit_files nginx-); do n="$(basename "$f" .service)"; printf '%s\n' "${n#nginx-}"; done
  } 2>/dev/null | grep -E '^[A-Za-z0-9_-]{1,32}$' | sort -u || true)

kf_remove_units nginx-
kf_remove_symlinks 'instances[].symlink'
kf_remove_instance_ports

for name in "${NAMES[@]}"; do
  kf_remove_paths "/var/lib/nginx-instances/$name" "/etc/nginx-instances/$name"
  if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths "/var/log/nginx-instances/$name"; fi
done
kf_remove_empty_dirs /var/lib/nginx-instances /etc/nginx-instances /var/log/nginx-instances

if [[ "$KF_PURGE_DATA" == true ]]; then
  mapfile -t ROOTS < <(kf_query 'instances[].web_root')
  kf_remove_paths "${ROOTS[@]}"
fi

# NGINX itself (Debian/Ubuntu and RPM names; only installed ones are touched).
kf_remove_packages purge nginx nginx-core nginx-full nginx-light nginx-extras nginx-common \
  'libnginx-mod-*' 'nginx-mod-*' nginx-all-modules

kf_remove_paths /var/lib/nginx-automation
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/nginx-automation; fi
kf_remove_paths /opt/kubeforge/nginx

kf_verify_gone "nginx-* systemd units" kf_units_exist nginx-
if [[ "$KF_REMOVE_PACKAGES" == true ]]; then kf_verify_gone "nginx binary ($(command -v nginx 2>/dev/null))" kf_cmd_exists nginx; fi
kf_finish
