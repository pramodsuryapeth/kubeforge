#!/usr/bin/env bash
# Removes Tomcat instances, systemd units and symlinks created by TomcatInstallation.sh.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init tomcat /opt/kubeforge/tomcat/config/worker-config.json "$@"
kf_remove_units tomcat-
kf_remove_symlinks '.tomcat.symlink? // empty'
kf_remove_instance_ports

INSTALL_ROOT="$(kf_json '.tomcat.install_root // "/opt"')"
[[ -n "$INSTALL_ROOT" && "$INSTALL_ROOT" != null ]] || INSTALL_ROOT=/opt
if [[ "$KF_PURGE_DATA" == true ]]; then
  while IFS= read -r base; do
    [[ -n "$base" ]] && kf_remove_paths "$base"
  done < <(jq -r '.tomcat.instances[]?.base_dir // empty' "$KF_CONFIG" 2>/dev/null || true)
  kf_remove_paths "$INSTALL_ROOT/tomcat-instances"
fi
kf_remove_paths /opt/kubeforge/tomcat
kf_finish
