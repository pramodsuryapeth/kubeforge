#!/usr/bin/env bash
# Removes what DockerInstallation.sh installed: Docker Engine, CLI, containerd
# and plugins from Docker's official repository, that repository and its
# signing key, the optional symlink and the KubeForge state.
#
# Docker that was already on the VM before KubeForge ran (the installer then
# only verified it) is left in place. Harbor runs on Docker, so the uninstall
# stops if Harbor is still installed: uninstall Harbor first.
# Images, containers and volumes (/var/lib/docker, /var/lib/containerd) are
# deleted only with --purge-data.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init docker /opt/kubeforge/docker/config/worker-config.json "$@"

HARBOR_LEFT=""
[[ -d /opt/kubeforge/harbor ]] && HARBOR_LEFT="KubeForge Harbor state in /opt/kubeforge/harbor"
if command -v docker >/dev/null 2>&1; then
  names="$(docker ps -a --format '{{.Names}}' 2>/dev/null || true)"
  if grep -Eq '^(harbor-|harbor_)' <<<"$names"; then HARBOR_LEFT="Harbor containers"; fi
fi
if [[ -n "$HARBOR_LEFT" && "$KF_REMOVE_PACKAGES" == true ]]; then
  kf_fail "Harbor is still installed on this VM ($HARBOR_LEFT) and needs Docker. Uninstall Harbor first, then Docker."
fi

kf_remove_symlinks 'docker.symlink'

# Did KubeForge install Docker, or only find it? The installer appends every
# run to its audit file; one executed installer run means KubeForge owns it.
AUDIT=/opt/kubeforge/docker/audit/docker-install-audit.json
OWNED=true
if [[ -f "$AUDIT" ]] && ! grep -q 'Execute official Docker installer' "$AUDIT" 2>/dev/null \
   && grep -q 'SKIPPED_ALREADY_INSTALLED' "$AUDIT" 2>/dev/null; then
  OWNED=false
fi

if [[ "$OWNED" == true ]]; then
  if command -v docker >/dev/null 2>&1; then
    running="$(docker ps --format '{{.Names}}' 2>/dev/null | tr '\n' ' ' || true)"
    [[ -z "${running// /}" ]] || kf_warn "Stopping Docker also stops these running containers: $running"
  fi
  for unit in docker.socket docker.service containerd.service; do
    [[ "$KF_DRY_RUN" == 1 ]] || systemctl stop "$unit" >/dev/null 2>&1 || true
  done
  kf_remove_packages purge docker-ce docker-ce-cli containerd.io docker-buildx-plugin \
    docker-compose-plugin docker-ce-rootless-extras docker-model-plugin
  if [[ "$KF_REMOVE_PACKAGES" == true ]]; then
    kf_remove_paths /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources \
      /etc/apt/keyrings/docker.asc /etc/apt/keyrings/docker.gpg /etc/yum.repos.d/docker-ce.repo
  fi
  if [[ "$KF_PURGE_DATA" == true ]]; then
    kf_remove_paths /var/lib/docker /var/lib/containerd /etc/docker
  fi
else
  kf_log "Docker was already installed before KubeForge (the installer only verified it); Docker Engine left in place."
  [[ "$KF_PURGE_DATA" == true ]] && kf_warn "--purge-data ignored: Docker data belongs to the pre-existing installation."
fi
kf_remove_paths /opt/kubeforge/docker

if [[ "$OWNED" == true && "$KF_REMOVE_PACKAGES" == true ]]; then
  kf_verify_gone "docker binary ($(command -v docker 2>/dev/null))" kf_cmd_exists docker
fi
kf_finish
