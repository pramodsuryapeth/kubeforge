#!/usr/bin/env bash
# Removes everything WildFlyInstallation.sh created: wildfly-* systemd units
# and their processes (including an instance started outside its unit), every
# instance base directory, the downloaded WildFly binaries
# (<install_base>/wildfly-<version>), leftover staging directories, the
# 'wildfly' service account and group, symlinks, firewall rules and the
# KubeForge state. The installer refuses to overwrite an existing WildFly
# home, so it must go for a re-install to start clean.
# Java is shared with Tomcat and other software and is left installed.
# wildfly.data_root is deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init wildfly /opt/kubeforge/wildfly/config/worker-config.json "$@"

INSTALL_BASE="$(kf_json wildfly.install_base /opt)"
VERSION="$(kf_json wildfly.version)"

mapfile -t HOMES < <(
  { [[ -n "$VERSION" ]] && printf '%s\n' "$INSTALL_BASE/wildfly-$VERSION"
    for f in $(kf_unit_files wildfly-); do kf_unit_env "$f" JBOSS_HOME; done
  } | sort -u || true)
mapfile -t BASES < <(
  { while IFS= read -r inst; do
      [[ -n "$inst" ]] || continue
      b="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("base_dir") or "")' "$inst" 2>/dev/null || true)"
      n="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("name") or "")' "$inst" 2>/dev/null || true)"
      if [[ -n "$b" ]]; then printf '%s\n' "$b"; elif [[ -n "$n" ]]; then printf '%s\n' "$INSTALL_BASE/wildfly-instances/$n"; fi
    done < <(kf_query 'wildfly.instances[]')
    for f in $(kf_unit_files wildfly-); do kf_unit_sysprop "$f" jboss.server.base.dir; done
  } | sort -u || true)

kf_remove_units wildfly-
for b in "${BASES[@]}"; do kf_kill_using "$b"; done
for h in "${HOMES[@]}"; do kf_kill_using "$h"; done
kf_remove_symlinks 'wildfly.symlink'
kf_remove_instance_ports

kf_remove_paths "${BASES[@]}"
kf_remove_empty_dirs "$INSTALL_BASE/wildfly-instances"

REMOVED_HOMES=()
for h in "${HOMES[@]}"; do
  [[ -n "$h" ]] || continue
  if [[ "$(basename "$h")" == wildfly-* ]]; then
    REMOVED_HOMES+=("$h")
    kf_remove_paths "$h"
  else
    kf_warn "Not deleting $h: it does not look like a KubeForge WildFly home (wildfly-<version>)."
  fi
done
# An interrupted download leaves a staging directory next to the homes.
shopt -s nullglob
kf_remove_paths "$INSTALL_BASE"/.wildfly-stage.*
shopt -u nullglob

# The installer creates 'wildfly' with home <install_base>/wildfly (never created on disk).
kf_remove_account wildfly "$INSTALL_BASE/wildfly" "${REMOVED_HOMES[@]}"

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths "$(kf_json wildfly.data_root)"
fi
kf_remove_paths /opt/kubeforge/wildfly

kf_verify_gone "wildfly-* systemd units" kf_units_exist wildfly-
for h in "${REMOVED_HOMES[@]}"; do kf_verify_gone "WildFly binaries at $h" kf_path_exists "$h"; done
for b in "${BASES[@]}"; do kf_verify_gone "WildFly instance directory $b" kf_path_exists "$b"; done
kf_finish
