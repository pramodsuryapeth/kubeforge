#!/usr/bin/env bash
# Removes KubeForge Kerberos worker state and keytables from this VM.
# Domain membership itself is NOT undone: use 'realm leave' explicitly.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init kerberos-worker /opt/kubeforge/kerberos/config/worker-config.enc "$@"
kf_remove_symlinks '.kerberos.symlink? // empty'

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths /etc/krb5.keytab
  kf_log "Removed /etc/krb5.keytab. Domain membership was left intact (run 'realm leave' if required)."
fi
kf_remove_paths /opt/kubeforge/kerberos
kf_finish
