#!/usr/bin/env bash
# Removes KubeForge Docker installation state. The OS Docker package and
# /var/lib/docker are left in place unless --purge-data is supplied (Harbor
# and other software may depend on them).
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init docker /opt/kubeforge/docker/config/worker-config.json "$@"
kf_remove_symlinks '.docker.symlink? // empty'

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_fail "--purge-data is not supported for Docker: use the OS package manager to remove Docker Engine and its data deliberately."
fi
kf_remove_paths /opt/kubeforge/docker
kf_finish
