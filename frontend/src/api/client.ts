import type { ApiRecord, InstallStreamCallbacks, Project, StreamCallbacks } from '../types.js';

const BASE_URL = '/api';

async function request(path: string, options: RequestInit = {}): Promise<any> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin', // the session lives in an httpOnly cookie
    ...options,
  });

  // A session that expired mid-use sends the user back to the login page (the auth endpoints themselves handle their own 401s).
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('kf:unauthorized'));
  if (res.status === 204) return null;

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(body.error || `Request failed with ${res.status}`);
    err.details = body.details; // validation messages from the install forms
    err.code = body.code; // machine-readable auth outcomes (e.g. LINK_REQUIRED)
    err.email = body.email;
    throw err;
  }
  return body;
}

/**
 * Opens a live SSE stream for a pipeline action. `action` is one of
 * 'connection/check', 'discovery/run', 'setup/start', 'setup/approve',
 * 'rollback'. `params` are appended as query string (e.g. `{ hosts: ['a', 'b'] }`
 * to check only selected hosts). Callbacks fire as events arrive;
 * onDone/onError both close the connection for you. Returns the EventSource so
 * the caller can close it early (e.g. on unmount).
 */
export function streamAction(
  id: string | number,
  action: string,
  { onLog, onStep, onStatus, onDone, onError }: StreamCallbacks = {},
  params: Record<string, unknown> = {},
) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    query.set(key, Array.isArray(value) ? value.join(',') : String(value));
  });
  const suffix = query.toString();
  const es = new EventSource(`${BASE_URL}/projects/${id}/${action}/stream${suffix ? `?${suffix}` : ''}`);

  es.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'log') onLog?.(msg.entry);
    else if (msg.type === 'step') onStep?.(msg.message);
    else if (msg.type === 'status') onStatus?.(msg.status);
    else if (msg.type === 'done') {
      onDone?.(msg.project);
      es.close();
    } else if (msg.type === 'error') {
      onError?.(msg.message);
      es.close();
    }
  };

  es.onerror = () => {
    onError?.('Connection to the server was lost');
    es.close();
  };

  return es;
}

/**
 * SSE stream for software installs / Kerberos (GET .../run, .../approve). Events: log {line}, step {message},
 * status {state,message}, done {result}, error {message,details}. Closes itself on done/error.
 */
export function streamInstall(path: string, { onLog, onStep, onStatus, onDone, onError }: InstallStreamCallbacks = {}) {
  const es = new EventSource(`${BASE_URL}${path}`);
  es.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'log') onLog?.(msg.line);
    else if (msg.type === 'step') onStep?.(msg.message);
    else if (msg.type === 'status') onStatus?.(msg);
    else if (msg.type === 'done') { onDone?.(msg.result); es.close(); } else if (msg.type === 'error') { onError?.(msg.message, msg.details); es.close(); }
  };
  es.onerror = () => { onError?.('Connection to the server was lost'); es.close(); };
  return es;
}

/**
 * Follows a durable backend job (GET /jobs/:id/stream). The job keeps running
 * on the server if the page is closed; reopening the stream replays its events.
 */
export function streamJob(jobId: string, { onEvent, onDone, onError }: { onEvent?: (e: any) => void; onDone?: (job: any) => void; onError?: (m: string) => void } = {}) {
  const es = new EventSource(`${BASE_URL}/jobs/${encodeURIComponent(jobId)}/stream`);
  es.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'done' && msg.job) { onDone?.(msg.job); es.close(); } else onEvent?.(msg);
  };
  es.onerror = () => { onError?.('Connection to the server was lost; the plan keeps running on the server.'); es.close(); };
  return es;
}

// Saved host details rarely change between two clicks. Keep them briefly in the browser so the
// drawer's terminal and overview panels do not ask the backend for the same snapshot twice.
const DETAIL_TTL_MS = 10000;
const detailMemo = new Map<string, { expires: number; promise: Promise<ApiRecord> }>();
const detailPending = new Map<string, Promise<ApiRecord>>();

function cachedDetail(key: string, load: () => Promise<ApiRecord>): Promise<ApiRecord> {
  const hit = detailMemo.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  if (detailPending.has(key)) return detailPending.get(key) as Promise<ApiRecord>;
  const promise = load()
    .then((value: ApiRecord) => { detailMemo.set(key, { expires: Date.now() + DETAIL_TTL_MS, promise }); return value; })
    .catch((err: unknown) => { detailMemo.delete(key); throw err; })
    .finally(() => detailPending.delete(key));
  detailPending.set(key, promise);
  return promise;
}

export const api = {
  createJob: (projectId: any, type: string, payload: any) => request('/jobs', { method: 'POST', body: JSON.stringify({ projectId, type, payload }) }),
  cancelJob: (jobId: any) => request(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
  resumeJob: (jobId: any) => request(`/jobs/${encodeURIComponent(jobId)}/resume`, { method: 'POST' }),
  authConfig: () => request('/auth/config'),
  me: () => request('/auth/me'),
  login: (email: any, password: any) => request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (name: any, email: any, password: any) => request('/auth/register', { method: 'POST', body: JSON.stringify({ name, email, password }) }),
  registerCompany: (name: any, email: any, password: any, companyName: any) => request('/auth/register-company', { method: 'POST', body: JSON.stringify({ name, email, password, companyName }) }),
  // `credential` is the ID token issued by Google Identity Services. The backend verifies it.
  googleSignIn: (credential: any, password?: any) => request('/auth/google', { method: 'POST', body: JSON.stringify({ credential, password }) }),
  logout: () => request('/auth/logout', { method: 'POST' }),

  addHosts: (id: any, hosts: any) => request(`/projects/${id}/vms`, { method: 'POST', body: JSON.stringify({ hosts }) }),
  setHostnames: (id: any, names: Record<string, string>) => request(`/projects/${id}/hostnames`, { method: 'POST', body: JSON.stringify({ names }) }),
  updateHost: (id: any, name: any, patch: any) => request(`/projects/${id}/vms/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  removeHost: (id: any, name: any) => request(`/projects/${id}/vms/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  hostInstallations: (id: any, vm: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations`),

  listProjects: () => request('/projects'),
  getProject: (id: any) => request(`/projects/${id}`),
  createProject: (payload: any) => request('/projects', { method: 'POST', body: JSON.stringify({ type: 'kubernetes', ...payload }) }),
  updateProject: (id: any, patch: any) => request(`/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteProject: (id: any) => request(`/projects/${id}`, { method: 'DELETE' }),

  installCatalog: () => request('/install/catalog'),
  installOverview: (id: any) => request(`/projects/${id}/installations`),
  installDetails: (id: any, vm: any, sw: any, reveal = false) => {
    const path = `/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}${reveal ? '?reveal=1' : ''}`;
    // Reveal is an explicit live read with passwords; never keep it in the browser cache.
    return reveal ? request(path) : cachedDetail(`detail:${id}:${vm}:${sw}`, () => request(path));
  },
  clearInstallCache: (id: any, vm = null) => {
    const prefix = `detail:${id}:${vm === null ? '' : `${vm}:`}`;
    for (const key of detailMemo.keys()) if (key.startsWith(prefix)) detailMemo.delete(key);
  },
  prepareInstall: (id: any, vm: any, sw: any, values: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}`, { method: 'POST', body: JSON.stringify({ values }) }),
  // Replace the installer script on the VM with the copy shipped by this backend.
  syncInstallScript: (id: any, vm: any, sw: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/sync-script`, { method: 'POST' }),
  // Port choices are sent as explicit paths into the saved form values. No passwords are re-sent.
  retryInstallPorts: (id: any, vm: any, sw: any, ports: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/retry-port`, { method: 'POST', body: JSON.stringify({ ports }) }),
  // The user chose to keep the port. The backend re-checks the PID and only
  // then stops it; no password or saved value is re-submitted.
  clearInstalledPort: (id: any, vm: any, sw: any, holders: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/clear-port`, { method: 'POST', body: JSON.stringify({ holders, confirmed: true }) }),
  // External change done outside the host session; backend re-verifies automatically.
  ackManualAction: (id: any, vm: any, sw: any) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/ack-manual`, { method: 'POST', body: JSON.stringify({ confirmed: true }) }),
  startKerberos: (id: any, payload: any) => request(`/projects/${id}/kerberos`, { method: 'POST', body: JSON.stringify(payload) }),
  getKerberos: (id: any) => request(`/projects/${id}/kerberos`),

  searchCommands: (query: string, system: string) => request('/knowledge/commands/search', { method: 'POST', body: JSON.stringify({ query, system }) }),
  explainCommand: (command: string) => request('/knowledge/commands/explain', { method: 'POST', body: JSON.stringify({ command }) }),
  listCredentials: () => request('/vault/credentials'),
  createCredential: (payload: any) => request('/vault/credentials', { method: 'POST', body: JSON.stringify(payload) }),
  updateCredential: (ref: any, payload: any) => request(`/vault/credentials/${encodeURIComponent(ref)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteCredential: (ref: any) => request(`/vault/credentials/${encodeURIComponent(ref)}`, { method: 'DELETE' }),
  aiSettings: () => request('/settings/ai'),
  saveAiSettings: (overrides: any) => request('/settings/ai', { method: 'PUT', body: JSON.stringify({ ai: overrides }) }),
  resetAiSettings: () => request('/settings/ai', { method: 'DELETE' }),
  savePlatformAiSettings: (patch: any) => request('/settings/ai/platform', { method: 'PUT', body: JSON.stringify(patch) }),

  // Team & invitation methods
  teamMembers: () => request('/team/members'),
  listTeamInvitations: () => request('/team/invitations'),
  inviteTeamMember: (email: any, role: any) => request('/team/invitations', { method: 'POST', body: JSON.stringify({ email, role }) }),
  revokeTeamInvitation: (id: any) => request(`/team/invitations/${id}/revoke`, { method: 'POST' }),
  resendTeamInvitation: (id: any) => request(`/team/invitations/${id}/resend`, { method: 'POST' }),
  updateTeamMemberRole: (userId: any, role: any) => request(`/team/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
  deactivateTeamMember: (userId: any) => request(`/team/members/${userId}`, { method: 'DELETE' }),
  reactivateTeamMember: (userId: any) => request(`/team/members/${userId}/active`, { method: 'POST' }),
  acceptInvitation: (token: any, name?: any, password?: any) => request('/auth/accept-invitation', { method: 'POST', body: JSON.stringify({ token, name, password }) }),
  // Organization
  organizationInfo: () => request('/team/organization'),
  updateOrganization: (patch: any) => request('/team/organization', { method: 'PATCH', body: JSON.stringify(patch) }),
  memberships: () => request('/team/memberships'),
  switchTenant: (tenantId: any) => request('/team/switch', { method: 'POST', body: JSON.stringify({ tenantId }) }),
};
