/**
 * Stable provisioning facade used by the setup orchestrator and tests.
 *
 * The implementation lives in provisioningAdapters.js, where each supported
 * distribution owns its own install/uninstall/cleanup/repair behaviour. This
 * file keeps the public API small and preserves the existing import paths.
 */
const adapters = require('./provisioningAdapters');

const {
  ADAPTERS,
  getAdapter,
  ProvisionError,
  COMMON_PREP,
  deriveClusterDNS,
  mapCniForRke2,
  mapCniForKubespray,
  buildRke2ServerConfig,
  buildRke2NodeConfig,
  buildKubeadmCniCommands,
  buildManifestCniCommands,
  buildKubesprayGroupVars,
  writeKubesprayInventory,
  provisionCluster,
  uninstallCluster,
  cleanupBeforeRetry,
} = adapters;

module.exports = {
  provisionCluster,
  uninstallCluster,
  cleanupBeforeRetry,
  ProvisionError,
  getAdapter,
  ADAPTERS,
  COMMON_PREP,
  deriveClusterDNS,
  mapCniForRke2,
  mapCniForKubespray,
  buildRke2ServerConfig,
  buildRke2NodeConfig,
  buildKubeadmCniCommands,
  buildManifestCniCommands,
  buildKubesprayGroupVars,
  writeKubesprayInventory,
};
