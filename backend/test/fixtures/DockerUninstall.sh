#!/usr/bin/env bash
# Stand-in for DockerUninstall.sh used by the route test: records that the matching
# uninstaller ran with the decrypted config, then removes its own state directory.
set -Eeuo pipefail
echo "uninstall config: ${1:-}" > /tmp/kf-route-uninstall-marker
rm -rf /opt/kubeforge/docker
