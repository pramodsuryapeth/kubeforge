#!/usr/bin/env bash
# Removes WildFly instances, systemd units and symlinks created by WildFlyInstallation.sh.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init wildfly /opt/kubeforge/wildfly/config/worker-config.json "$@"
kf_remove_units wildfly-
kf_remove_symlinks '.wildfly.symlink? // empty'
kf_remove_instance_ports

INSTALL_BASE="$(kf_json '.wildfly.install_base // "/opt"')"
[[ -n "$INSTALL_BASE" && "$INSTALL_BASE" != null ]] || INSTALL_BASE=/opt
if [[ "$KF_PURGE_DATA" == true ]]; then
  while IFS= read -r base; do
    [[ -n "$base" ]] && kf_remove_paths "$base"
  done < <(jq -r '.wildfly.instances[]?.base_dir // empty' "$KF_CONFIG" 2>/dev/null || true)
  kf_remove_paths "$INSTALL_BASE/wildfly-instances"
  DATA_ROOT="$(kf_json '.wildfly.data_root // empty')"
  [[ -n "$DATA_ROOT" ]] && kf_remove_paths "$DATA_ROOT"
fi
kf_remove_paths /opt/kubeforge/wildfly
kf_finish
