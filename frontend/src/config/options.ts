/**
 * Choices shown in project forms. KubeForge ships one diagnosis engine today; keep the list here so a
 * second AI is a single frontend change (plus its ai-service route and the same entry in
 * backend/src/services/projectService.js). Selection is stored per project as `aiModel`.
 */
export const AI_MODELS = ['KubeForge AI'];

export const KERBEROS_HOST_ROLES = ['Worker', 'DC'];
export const KUBERNETES_HOST_ROLES = ['Control Plane', 'Worker'];

// Keep in sync with backend/src/services/kubernetesAdapters.js. The browser
// shows the real effective CNI so a compatibility path is never a surprise.
// Kubespray was retired on 2026-12-12; existing Kubespray projects still show it.
export const PROVISIONING_METHODS = ['RKE2', 'kubeadm'];
export const CNI_OPTIONS = ['Calico', 'Cilium', 'Flannel', 'Weave', 'Canal'];
const CNI_SUPPORT: Record<string, Record<string, string>> = {
  RKE2: {
    Calico: 'calico', Cilium: 'cilium', Canal: 'canal',
    Flannel: 'none (Flannel manifest)', Weave: 'none (Weave manifest)',
  },
  kubeadm: {
    Calico: 'Calico operator', Cilium: 'Cilium CLI', Flannel: 'Flannel manifest',
    Weave: 'Weave manifest (legacy)', Canal: 'Calico operator, VXLAN',
  },
  Kubespray: {
    Calico: 'calico', Cilium: 'cilium', Flannel: 'flannel', Canal: 'canal',
    Weave: 'none (Weave manifest after Ansible)',
  },
};

export function describeCniSupport(method: string, cni: string) {
  const value = (CNI_SUPPORT[method] || {})[cni];
  if (!value) return null;
  return `${method} → ${value}`;
}

export function rolesForType(type: string) {
  if (type === 'kerberos') return KERBEROS_HOST_ROLES;
  if (type === 'kubernetes') return KUBERNETES_HOST_ROLES;
  return null; // plain Software hosts have no role to choose
}
