import mod_42 from 'crypto';
import mod_43 from './kubernetesAdapters.ts';
import __catalog from '../install/catalog.ts';
const { normalize: catalogNormalize } = __catalog;
const { randomUUID } = mod_42;
const { PROVISIONING_METHODS, SELECTABLE_PROVISIONING_METHODS, CNI_OPTIONS, validateDistribution } = mod_43;

const VALID_PROVISIONING_METHODS = PROVISIONING_METHODS;
const VALID_CNI = CNI_OPTIONS;
const VALID_ROLES = ['Control Plane', 'Worker'];
// One diagnosis engine is wired up today. Both the browser dropdown and the API use these lists so
// adding another AI later is a single change here plus the ai-service routing.
const AI_MODELS = ['KubeForge AI'];
const KERBEROS_ROLES = ['Worker', 'DC'];
const CIDR_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const IP_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function validateCIDR(cidr: any) {
  if (typeof cidr !== 'string' || !CIDR_REGEX.test(cidr)) return false;
  const match = cidr.match(CIDR_REGEX);
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return false;
  const p = Number(match[5]);
  return p >= 0 && p <= 32;
}

function validateProvisioningMethod(method: any) {
  return VALID_PROVISIONING_METHODS.includes(method);
}

function validateCNI(cni: any) {
  return VALID_CNI.includes(cni);
}

function validateVMConfig(vms: any) {
  const errors: string[] = [];
  if (!Array.isArray(vms) || vms.length === 0) {
    return ['At least one VM/host is required'];
  }
  vms.forEach((vm, i) => {
    if (!vm.name) errors.push(`VM #${i + 1}: name is required`);
    if (!vm.ip || !IP_REGEX.test(vm.ip)) errors.push(`VM #${i + 1}: a valid IP address is required`);
    if (!vm.credentialRef) errors.push(`VM #${i + 1}: a Vault credential reference is required`);
    if (!vm.role || !VALID_ROLES.includes(vm.role)) errors.push(`VM #${i + 1}: role must be one of ${VALID_ROLES.join(', ')}`);
    if (vm.os && !['linux', 'windows'].includes(vm.os)) errors.push(`VM #${i + 1}: os must be linux or windows`);
  });
  return errors;
}

function validateRoles(vms: any) {
  const errors: string[] = [];
  const controlPlaneCount = (vms || []).filter((v: any) => v.role === 'Control Plane').length;
  if (controlPlaneCount === 0) errors.push('At least one VM must have the Control Plane role');
  return errors;
}

function validateProjectConfig(payload: any, { existingMethod = null }: { existingMethod?: string | null } = {}) {
  const errors: string[] = [];
  // A retired method is kept only by projects that already use it.
  if (payload.provisioningMethod && PROVISIONING_METHODS.includes(payload.provisioningMethod)
    && !SELECTABLE_PROVISIONING_METHODS.includes(payload.provisioningMethod)
    && payload.provisioningMethod !== existingMethod) {
    errors.push(`${payload.provisioningMethod} is no longer offered; choose ${SELECTABLE_PROVISIONING_METHODS.join(' or ')}`);
  }
  if (!payload.name || !payload.name.trim()) errors.push('Project name is required');
  if (!payload.kubernetesVersion) errors.push('Kubernetes version is required');
  errors.push(...validateDistribution(payload));
  if (!validateCIDR(payload.podCidr)) errors.push('Pod CIDR must be a valid CIDR block (e.g. 10.244.0.0/16)');
  if (!validateCIDR(payload.serviceCidr)) errors.push('Service CIDR must be a valid CIDR block (e.g. 10.96.0.0/12)');
  if (payload.podCidr && payload.serviceCidr && payload.podCidr === payload.serviceCidr) {
    errors.push('Pod CIDR and Service CIDR must not be identical');
  }
  return errors;
}

/**
 * Runs every validation stage from the "PROJECT SERVICE" block of the
 * architecture doc and, if everything passes, builds the stored project.
 * Throws a { status, message, errors } object on failure.
 */
function buildProject(payload: any) {
  const errors: string[] = [
    ...validateProjectConfig(payload),
    ...validateVMConfig(payload.vms),
    ...validateRoles(payload.vms),
  ];

  if (errors.length > 0) {
    const err = new Error('Project configuration failed validation');
    err.status = 400;
    err.errors = errors;
    throw err;
  }

  const now = new Date().toISOString();

  return {
    id: randomUUID(),
    name: payload.name.trim(),
    description: payload.description || '',
    environment: payload.environment || 'On-Premise',
    tags: payload.tags || [],
    kubernetesVersion: payload.kubernetesVersion,
    provisioningMethod: payload.provisioningMethod,
    cni: payload.cni,
    podCidr: payload.podCidr,
    serviceCidr: payload.serviceCidr,
    aiModel: payload.aiModel || 'KubeForge AI',
    vms: payload.vms.map((vm: any) => ({
      name: vm.name,
      ip: vm.ip,
      // Optional cloud private address (AWS/Azure); empty = discovered automatically.
      privateIp: String(vm.privateIp || '').trim().match(/^\d{1,3}(\.\d{1,3}){3}$/) ? String(vm.privateIp).trim() : '',
      credentialRef: vm.credentialRef,
      username: vm.username || 'cloudhedge',
      role: vm.role,
      os: vm.os === 'windows' ? 'windows' : 'linux',
      port: Number(vm.port) > 0 ? Number(vm.port) : (vm.os === 'windows' ? 5986 : 22),
      // WinRM settings (Windows VMs only): HTTPS on 5986 by default; TLS verification on
      // by default. Opt out explicitly for self-signed labs; prefer winrmCaPath/winrmCertFingerprint.
      winrmHttps: vm.winrmHttps !== false,
      winrmVerifyTls: vm.winrmVerifyTls !== false,
      winrmCaPath: vm.winrmCaPath || undefined,
      winrmCertFingerprint: vm.winrmCertFingerprint || undefined,
      winrmTlsServerName: vm.winrmTlsServerName || undefined,
      sshHostKeyFingerprint: vm.sshHostKeyFingerprint || undefined,
      sshHostKeyPolicy: vm.sshHostKeyPolicy === 'strict' ? 'strict' : 'tofu',
    })),
    status: 'Draft',
    discovery: {},
    issues: [],
    diagnoses: [],
    remediations: [],
    provisioningLog: [],
    validation: [],
    createdAt: now,
    updatedAt: now,
    createdBy: 'Demo User',
  };
}

const MAX_HOSTS = 100;
const HOST_NAME_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const PROJECT_TYPES = ['kubernetes', 'kerberos', 'software'];

function normalizeAiModel(value: any) {
  return AI_MODELS.includes(value) ? value : AI_MODELS[0];
}

/** Roles that may be chosen for a host in each kind of project. */
function rolesFor(projectType: any) {
  if (projectType === 'kerberos') return KERBEROS_ROLES;
  if (projectType === 'kubernetes') return VALID_ROLES;
  return ['Host'];
}

/** Kerberos details collected on the New Project form, validated with the same rules as the wizard. */
function validateKerberosSetup(setup: any, { requirePassword = true } = {}) {
  const errors: string[] = [];
  const s = setup || {};
  try {
    catalogNormalize('kerberos', { domain_fqdn: s.domain_fqdn, netbios_name: s.netbios_name });
  } catch (err) {
    errors.push(...(err.details || [err.message]));
  }
  if (requirePassword && String(s.dsrm_password || '').length < 8) errors.push('Directory Services Restore Mode password must be at least 8 characters');
  if (s.backend_url && !/^https?:\/\/\S+$/i.test(String(s.backend_url).trim())) errors.push('Backend URL must start with http:// or https://');
  return errors;
}

export interface HostLike {
  name?: string;
  ip?: string;
  role?: string;
  os?: string;
  credentialRef?: string;
  port?: unknown;
  [key: string]: unknown;
}

/** Validation for editing one existing host (name changes must not collide with another host). */
function validateHostPatch(patch: any, projectType: any, existing: HostLike[] = [], currentName: string | null = null) {
  const errors: string[] = [];
  if (!patch || typeof patch !== 'object') return ['No host changes were supplied'];
  if (patch.name !== undefined) {
    if (!HOST_NAME_RE.test(String(patch.name))) errors.push('Host name must be 1-48 characters: letters, digits, _ . -');
    if (String(patch.name) !== currentName && existing.some((v) => v.name === patch.name)) errors.push('That host name is already used in this project');
  }
  if (patch.ip !== undefined) {
    if (!IP_REGEX.test(String(patch.ip)) || String(patch.ip).split('.').some((o) => Number(o) > 255)) errors.push('A valid IPv4 address is required');
    if (String(patch.ip) !== (existing.find((v) => v.name === currentName) || {}).ip && existing.some((v) => v.ip === patch.ip)) errors.push('That IP address is already used in this project');
  }
  if (patch.credentialRef !== undefined && !patch.credentialRef) errors.push('Choose a Vault credential');
  if (patch.os !== undefined && !['linux', 'windows'].includes(patch.os)) errors.push('OS must be linux or windows');
  if (patch.port !== undefined && !(Number.isInteger(Number(patch.port)) && Number(patch.port) >= 1 && Number(patch.port) <= 65535)) errors.push('Port must be 1-65535');
  if (patch.role !== undefined && !rolesFor(projectType).includes(patch.role)) errors.push(`Role must be one of ${rolesFor(projectType).join(', ')}`);
  if (projectType === 'kerberos') {
    const current = existing.find((v) => v.name === currentName) || {};
    const role = patch.role !== undefined ? patch.role : current.role;
    const os = patch.os !== undefined ? patch.os : current.os;
    if (role === 'DC' && os !== 'windows') errors.push('A domain controller must be a Windows host');
    if (role === 'Worker' && os === 'windows') errors.push('Kerberos workers must be Linux hosts');
  }
  if (projectType === 'kubernetes') {
    const roles = existing.map((v) => (v.name === currentName && patch.role !== undefined ? patch.role : v.role));
    if (!roles.includes('Control Plane')) errors.push('At least one VM must keep the Control Plane role');
  }
  return errors;
}

/** Hosts of a Software/Kerberos project. `existing` = hosts already in the project. */
function validateHosts(hosts: any, existing: HostLike[] = [], projectType = 'software') {
  const errors: string[] = [];
  if (!Array.isArray(hosts) || hosts.length === 0) return ['Add at least one host'];
  if (existing.length + hosts.length > MAX_HOSTS) errors.push(`A project can hold at most ${MAX_HOSTS} hosts (it has ${existing.length}, you are adding ${hosts.length})`);
  const names = new Set(existing.map((v) => v.name));
  const ips = new Set(existing.map((v) => v.ip));
  hosts.forEach((h, i) => {
    const tag = `Host #${i + 1}${h && h.name ? ` (${h.name})` : ''}`;
    if (!h || !HOST_NAME_RE.test(String(h.name || ''))) errors.push(`${tag}: name must be 1-48 characters: letters, digits, _ . -`);
    if (!h || !IP_REGEX.test(String(h.ip || '')) || String(h.ip).split('.').some((o) => Number(o) > 255)) errors.push(`${tag}: a valid IPv4 address is required`);
    if (!h || !h.credentialRef) errors.push(`${tag}: choose a Vault credential`);
    if (h && h.os && !['linux', 'windows'].includes(h.os)) errors.push(`${tag}: os must be linux or windows`);
    if (h && projectType === 'kerberos' && h.role && !KERBEROS_ROLES.includes(h.role)) errors.push(`${tag}: role must be one of ${KERBEROS_ROLES.join(', ')}`);
    if (h && projectType === 'kerberos' && h.role === 'DC' && h.os && h.os !== 'windows') errors.push(`${tag}: a domain controller must be a Windows host`);
    if (h && projectType === 'kerberos' && h.role === 'Worker' && h.os && h.os !== 'linux') errors.push(`${tag}: a Kerberos worker must be a Linux host`);
    if (h && h.port !== undefined && h.port !== '' && !(Number.isInteger(Number(h.port)) && Number(h.port) >= 1 && Number(h.port) <= 65535)) errors.push(`${tag}: port must be 1-65535`);
    if (h && names.has(h.name)) errors.push(`${tag}: the name is already used in this project`);
    if (h && ips.has(h.ip)) errors.push(`${tag}: the IP address is already used in this project`);
    if (h) { names.add(h.name); ips.add(h.ip); }
  });
  return errors;
}

export default {
  MAX_HOSTS,
  PROJECT_TYPES,
  AI_MODELS,
  KERBEROS_ROLES,
  normalizeAiModel,
  rolesFor,
  validateKerberosSetup,
  validateHostPatch,
  validateHosts,
  VALID_PROVISIONING_METHODS,
  VALID_CNI,
  VALID_ROLES,
  validateCIDR,
  validateProvisioningMethod,
  validateCNI,
  validateVMConfig,
  validateRoles,
  validateProjectConfig,
  buildProject,
};

export { MAX_HOSTS };
export { PROJECT_TYPES };
export { AI_MODELS };
export { KERBEROS_ROLES };
export { normalizeAiModel };
export { rolesFor };
export { validateKerberosSetup };
export { validateHostPatch };
export { validateHosts };
export { VALID_PROVISIONING_METHODS };
export { VALID_CNI };
export { VALID_ROLES };
export { validateCIDR };
export { validateProvisioningMethod };
export { validateCNI };
export { validateVMConfig };
export { validateRoles };
export { validateProjectConfig };
export { buildProject };
