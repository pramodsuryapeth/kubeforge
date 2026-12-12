#!/usr/bin/env bash
# Removes everything TomcatInstallation.sh created: tomcat-* systemd units and
# their processes, every instance directory (conf, logs, webapps, work, temp),
# the downloaded Tomcat binaries (<install_root>/apache-tomcat-<version>), the
# 'tomcat' service account, symlinks, firewall rules and the KubeForge state.
# The installer skips the download whenever that binary directory exists, so
# it must go for a re-install to start clean.
# Java is shared with WildFly and other software and is left installed.
# tomcat.data_root is deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init tomcat /opt/kubeforge/tomcat/config/worker-config.json "$@"

INSTALL_ROOT="$(kf_json tomcat.install_root /opt)"
VERSION="$(kf_json tomcat.version)"

# Locations: from the config, and from the installed units (CATALINA_HOME /
# CATALINA_BASE), so a missing config still removes what is really there.
mapfile -t HOMES < <(
  { [[ -n "$VERSION" ]] && printf '%s\n' "$INSTALL_ROOT/apache-tomcat-$VERSION"
    for f in $(kf_unit_files tomcat-); do kf_unit_env "$f" CATALINA_HOME; done
  } | sort -u || true)
mapfile -t BASES < <(
  { while IFS= read -r inst; do
      [[ -n "$inst" ]] || continue
      b="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("base_dir") or "")' "$inst" 2>/dev/null || true)"
      n="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("name") or "")' "$inst" 2>/dev/null || true)"
      if [[ -n "$b" ]]; then printf '%s\n' "$b"; elif [[ -n "$n" ]]; then printf '%s\n' "$INSTALL_ROOT/tomcat-instances/$n"; fi
    done < <(kf_query 'tomcat.instances[]')
    for f in $(kf_unit_files tomcat-); do kf_unit_env "$f" CATALINA_BASE; done
  } | sort -u || true)

kf_remove_units tomcat-
for b in "${BASES[@]}"; do kf_kill_using "$b"; done
for h in "${HOMES[@]}"; do kf_kill_using "$h"; done
kf_remove_symlinks 'tomcat.symlink'
kf_remove_instance_ports

kf_remove_paths "${BASES[@]}"
kf_remove_empty_dirs "$INSTALL_ROOT/tomcat-instances"

# Only directories that really are a Tomcat home are deleted.
REMOVED_HOMES=()
for h in "${HOMES[@]}"; do
  [[ -n "$h" ]] || continue
  if [[ "$(basename "$h")" == apache-tomcat-* ]]; then
    REMOVED_HOMES+=("$h")
    kf_remove_paths "$h"
  else
    kf_warn "Not deleting $h: it does not look like a KubeForge Tomcat home (apache-tomcat-<version>)."
  fi
done

# The installer creates 'tomcat' with its home set to the shared Tomcat home.
kf_remove_account tomcat "${REMOVED_HOMES[@]}" "$INSTALL_ROOT/apache-tomcat-*"

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths "$(kf_json tomcat.data_root)"
fi
kf_remove_paths /opt/kubeforge/tomcat

kf_verify_gone "tomcat-* systemd units" kf_units_exist tomcat-
for h in "${REMOVED_HOMES[@]}"; do kf_verify_gone "Tomcat binaries at $h" kf_path_exists "$h"; done
for b in "${BASES[@]}"; do kf_verify_gone "Tomcat instance directory $b" kf_path_exists "$b"; done
kf_finish
