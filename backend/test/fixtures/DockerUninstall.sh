#!/usr/bin/env bash
# Stand-in for DockerUninstall.sh used by the route test: records that the matching
# uninstaller ran with the decrypted config, then removes its own state directory.
set -Eeuo pipefail
# The route test drops this marker to simulate a failed first attempt; the retry must still work.
if [[ -f /tmp/kf-route-uninstall-fail-once ]]; then
  rm -f /tmp/kf-route-uninstall-fail-once
  echo "simulated uninstall failure" >&2
  exit 1
fi
echo "uninstall config: ${1:-}" > /tmp/kf-route-uninstall-marker
# The route test can ask us to leave state behind, to prove the backend cleans it up itself.
if [[ ! -f /tmp/kf-route-uninstall-keep-state ]]; then rm -rf /opt/kubeforge/docker; fi
