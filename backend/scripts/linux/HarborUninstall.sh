#!/usr/bin/env bash
# Removes everything HarborInstallation.sh created: the Harbor containers,
# networks and volumes (docker compose down), the goharbor/* images it pulled
# or loaded, the install directory (harbor.yml, docker-compose.yml, generated
# config), firewall rules it added, its logs and lock file and the KubeForge
# state. The installer refuses to run while the install directory or any
# harbor-* container exists, so both must go for a re-install to work.
#
# Docker itself is left installed (other workloads may use it; uninstall it
# separately). The registry data directory (default /data/harbor) is deleted
# only with --purge-data. NOTE: if you keep it, re-install with the same admin
# and database passwords, because Harbor will reuse that database.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init harbor /opt/kubeforge/harbor/config/worker-config.json "$@"
kf_add_audit_dir /var/log/harbor-automation

INSTALL_DIR="$(kf_json harbor.install_dir /opt/harbor)"
DATA_DIR="$(kf_json harbor.data_dir /data/harbor)"

kf_remove_symlinks 'harbor.symlink'
kf_remove_instance_ports

if command -v docker >/dev/null 2>&1; then
  if [[ -f "$INSTALL_DIR/docker-compose.yml" ]]; then
    kf_log "Stopping Harbor (docker compose down) in $INSTALL_DIR"
    if [[ "$KF_DRY_RUN" == 1 ]]; then kf_log "DRY-RUN: docker compose down -v --remove-orphans"
    else (cd "$INSTALL_DIR" && docker compose down -v --remove-orphans) || kf_warn "docker compose down reported a problem; removing containers directly."
    fi
  fi
  # Anything compose missed (deleted compose file, renamed project).
  # Harbor's nginx/redis/registry containers have generic names, so they are
  # matched by the compose project label only, never by name: a user's own
  # "nginx" or "redis" container must survive.
  mapfile -t CONTAINERS < <(
    { docker ps -a --filter "label=com.docker.compose.project=$(basename "$INSTALL_DIR")" --format '{{.Names}}' 2>/dev/null
      docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^(harbor-|harbor_)'
    } | sed '/^$/d' | sort -u || true)
  if ((${#CONTAINERS[@]})); then kf_run docker rm -f "${CONTAINERS[@]}"; fi
  mapfile -t IMAGES < <(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E '^goharbor/' || true)
  if ((${#IMAGES[@]})); then kf_run docker rmi -f "${IMAGES[@]}"; kf_log "Removed ${#IMAGES[@]} goharbor image(s)"; fi
  kf_run docker network prune -f --filter "label=com.docker.compose.project=$(basename "$INSTALL_DIR")"
else
  kf_log "docker not available; skipped container and image cleanup."
fi

kf_remove_paths "$INSTALL_DIR"
if [[ "$KF_PURGE_DATA" == true ]]; then kf_remove_paths "$DATA_DIR"
elif [[ -d "$DATA_DIR" ]]; then
  kf_log "Harbor data kept at $DATA_DIR. A re-install reuses its database: use the same admin/database passwords, or uninstall with --purge-data."
fi
kf_remove_paths /var/lock/harbor-automation.lock
if [[ "$KF_REMOVE_LOGS" == true ]]; then kf_remove_paths /var/log/harbor-automation; fi
kf_remove_paths /opt/kubeforge/harbor

kf_verify_gone "Harbor install directory $INSTALL_DIR" kf_path_exists "$INSTALL_DIR"
if command -v docker >/dev/null 2>&1; then
  kf_verify_gone "harbor-* containers" bash -c "docker ps -a --format '{{.Names}}' 2>/dev/null | grep -Eq '^(harbor-|harbor_)'"
fi
kf_finish
