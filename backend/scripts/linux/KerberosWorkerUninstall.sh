#!/usr/bin/env bash
# Removes KubeForge Kerberos worker state from this VM. KerberosWorker.sh is a
# precheck only: it estimates package space and verifies the encrypted config,
# but installs no packages and joins no domain, so its state directory is all
# there is to remove. Domain membership created outside KubeForge is NOT
# undone (use 'realm leave'); /etc/krb5.keytab is deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init kerberos-worker /opt/kubeforge/kerberos/config/worker-config.json "$@"
kf_remove_symlinks 'kerberos.symlink'

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths /etc/krb5.keytab
  kf_log "Removed /etc/krb5.keytab. Domain membership was left intact (run 'realm leave' if required)."
fi
kf_remove_paths /opt/kubeforge/kerberos

kf_verify_gone "KubeForge Kerberos state /opt/kubeforge/kerberos" kf_path_exists /opt/kubeforge/kerberos
kf_finish
