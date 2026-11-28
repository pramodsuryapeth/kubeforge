#!/usr/bin/env bash
# Stops and removes Harbor containers and installation files. Data is removed
# only with --purge-data. Pass the same config used by HarborInstallation.sh.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init harbor /opt/kubeforge/harbor/config/worker-config.json "$@"
kf_remove_symlinks '.harbor.symlink? // empty'
kf_remove_instance_ports

INSTALL_DIR="$(kf_json '.harbor.install_dir // "/opt/harbor"')"
[[ -n "$INSTALL_DIR" && "$INSTALL_DIR" != null ]] || INSTALL_DIR=/opt/harbor
DATA_DIR="$(kf_json '.harbor.data_dir // "/data/harbor"')"
[[ -n "$DATA_DIR" && "$DATA_DIR" != null ]] || DATA_DIR=/data/harbor

if [[ -d "$INSTALL_DIR" ]]; then
  if command -v docker >/dev/null; then
    (cd "$INSTALL_DIR" && docker compose down -v --remove-orphans 2>/dev/null) || kf_log "docker compose down reported a problem; continuing with file removal."
  else
    kf_log "docker not available; skipped compose down."
  fi
fi
kf_remove_paths "$INSTALL_DIR"
if [[ "$KF_PURGE_DATA" == true ]]; then kf_remove_paths "$DATA_DIR"; fi
kf_remove_paths /var/log/harbor-automation /opt/kubeforge/harbor
kf_finish
