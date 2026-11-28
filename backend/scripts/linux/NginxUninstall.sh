#!/usr/bin/env bash
# Removes NGINX website instances, systemd units, symlinks and firewall rules
# created by NginxInstallation.sh. Use the same JSON config as the installer.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init nginx /opt/kubeforge/nginx/config/worker-config.json "$@"
kf_remove_units nginx-
kf_remove_symlinks '.instances[]?.symlink? // empty'
kf_remove_instance_ports

while IFS= read -r name; do
  [[ -n "$name" ]] || continue
  kf_remove_paths "/var/lib/nginx-instances/$name" "/etc/nginx-instances/$name"
  if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths "/var/log/nginx-instances/$name"; fi
done < <(jq -r '.instances[]?.name // empty' "$KF_CONFIG" 2>/dev/null || true)

if [[ "$KF_PURGE_DATA" == true ]]; then
  while IFS= read -r root; do
    [[ -n "$root" ]] && kf_remove_paths "$root"
  done < <(jq -r '.instances[]?.web_root // empty' "$KF_CONFIG" 2>/dev/null || true)
fi
kf_remove_paths /opt/kubeforge/nginx
kf_finish
