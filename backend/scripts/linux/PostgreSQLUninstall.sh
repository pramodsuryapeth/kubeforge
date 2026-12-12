#!/usr/bin/env bash
# Removes everything PostgreSQLInstallation.sh set up: per-instance systemd
# units and processes, symlinks, firewall rules, the PostgreSQL server/client
# packages for the installed major version, the PGDG repository it enabled
# (when no other PostgreSQL version still needs it) and the KubeForge state.
# Without --purge-data the instance data directories are kept and the
# packages are removed (not purged), so a re-install finds the existing
# clusters, roles and databases. --purge-data deletes all of it.
set -Eeuo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=UninstallCommon.sh
source "$SCRIPT_DIR/UninstallCommon.sh"

kf_uninstall_init postgresql /opt/kubeforge/postgresql/config/worker-config.json "$@"

# Data directories: from the config, plus those named in the installed units.
mapfile -t DATA_DIRS < <(
  { kf_query 'postgresql.instances[].data_directory'
    for f in $(kf_unit_files postgresql-); do
      grep -oE -- 'pg_ctl -D [^[:space:]]+' "$f" 2>/dev/null | sed -n '1s/^pg_ctl -D //p'
    done
  } | sort -u || true)

MAJOR="$(kf_json postgresql.version)"
if ! [[ "$MAJOR" =~ ^[0-9]+$ ]]; then
  # No config: take the major version from the binaries the units run.
  MAJOR="$(grep -hoE '/usr/(lib/postgresql/|pgsql-)[0-9]+' $(kf_unit_files postgresql-) /dev/null 2>/dev/null | grep -oE '[0-9]+$' | sort -u | sed -n '$p' || true)"
fi

kf_remove_units postgresql-
for d in "${DATA_DIRS[@]}"; do kf_kill_using "$d"; done
kf_remove_symlinks 'postgresql.symlink'
kf_remove_instance_ports

MODE=remove
[[ "$KF_PURGE_DATA" == true ]] && MODE=purge
if [[ "$MAJOR" =~ ^[0-9]+$ ]]; then
  kf_remove_packages "$MODE" "postgresql-$MAJOR" "postgresql-client-$MAJOR" "postgresql-contrib-$MAJOR" \
    "postgresql$MAJOR-server" "postgresql$MAJOR" "postgresql$MAJOR-contrib" "postgresql$MAJOR-libs"
else
  kf_warn "PostgreSQL major version unknown (no config and no instance units); server packages left in place."
fi

# postgresql-common (and the PGDG repository its helper enabled) is shared by
# every PostgreSQL version: remove it only when no other server/client remains.
if [[ "$KF_REMOVE_PACKAGES" == true ]] && command -v dpkg-query >/dev/null 2>&1; then
  OTHERS="$(kf_installed_packages remove 'postgresql-[0-9]*' 'postgresql-client-[0-9]*' || true)"
  if [[ -z "$OTHERS" || "$KF_DRY_RUN" == 1 ]]; then
    kf_remove_packages "$MODE" postgresql postgresql-client postgresql-common postgresql-client-common
    kf_remove_paths /etc/apt/sources.list.d/pgdg.sources /etc/apt/sources.list.d/pgdg.list \
      /etc/apt/trusted.gpg.d/apt.postgresql.org.gpg
  else
    kf_log "Other PostgreSQL versions remain ($(tr '\n' ' ' <<<"$OTHERS")); postgresql-common and the PGDG repository kept."
  fi
fi

if [[ "$KF_PURGE_DATA" == true ]]; then
  kf_remove_paths "${DATA_DIRS[@]}"
fi
kf_remove_paths /opt/kubeforge/postgresql

kf_verify_gone "postgresql-* instance units" kf_units_exist postgresql-
if [[ "$KF_REMOVE_PACKAGES" == true && "$MAJOR" =~ ^[0-9]+$ ]]; then
  kf_verify_gone "PostgreSQL $MAJOR server binaries" bash -c "[[ -x /usr/lib/postgresql/$MAJOR/bin/initdb || -x /usr/pgsql-$MAJOR/bin/initdb ]]"
fi
kf_finish
