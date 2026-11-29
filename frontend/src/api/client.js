const BASE_URL = '/api';

async function request(path, options = {}) {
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
    const err = new Error(body.error || `Request failed with ${res.status}`);
    err.details = body.details; // validation messages from the install forms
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
export function streamAction(id, action, { onLog, onStep, onStatus, onDone, onError } = {}, params = {}) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    query.set(key, Array.isArray(value) ? value.join(',') : value);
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
export function streamInstall(path, { onLog, onStep, onStatus, onDone, onError } = {}) {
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

// Saved host details rarely change between two clicks. Keep them briefly in the browser so the
// drawer's terminal and overview panels do not ask the backend for the same snapshot twice.
const DETAIL_TTL_MS = 10000;
const detailMemo = new Map();
const detailPending = new Map();

function cachedDetail(key, load) {
  const hit = detailMemo.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  if (detailPending.has(key)) return detailPending.get(key);
  const promise = load()
    .then((value) => { detailMemo.set(key, { expires: Date.now() + DETAIL_TTL_MS, promise }); return value; })
    .catch((err) => { detailMemo.delete(key); throw err; })
    .finally(() => detailPending.delete(key));
  detailPending.set(key, promise);
  return promise;
}

export const api = {
  authConfig: () => request('/auth/config'),
  me: () => request('/auth/me'),
  login: (email, password) => request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (name, email, password) => request('/auth/register', { method: 'POST', body: JSON.stringify({ name, email, password }) }),
  logout: () => request('/auth/logout', { method: 'POST' }),

  addHosts: (id, hosts) => request(`/projects/${id}/vms`, { method: 'POST', body: JSON.stringify({ hosts }) }),
  updateHost: (id, name, patch) => request(`/projects/${id}/vms/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  removeHost: (id, name) => request(`/projects/${id}/vms/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  hostInstallations: (id, vm) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations`),

  listProjects: () => request('/projects'),
  getProject: (id) => request(`/projects/${id}`),
  createProject: (payload) => request('/projects', { method: 'POST', body: JSON.stringify({ type: 'kubernetes', ...payload }) }),
  updateProject: (id, patch) => request(`/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),

  installCatalog: () => request('/install/catalog'),
  installOverview: (id) => request(`/projects/${id}/installations`),
  installDetails: (id, vm, sw, reveal = false) => {
    const path = `/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}${reveal ? '?reveal=1' : ''}`;
    // Reveal is an explicit live read with passwords; never keep it in the browser cache.
    return reveal ? request(path) : cachedDetail(`detail:${id}:${vm}:${sw}`, () => request(path));
  },
  clearInstallCache: (id, vm = null) => {
    const prefix = `detail:${id}:${vm === null ? '' : `${vm}:`}`;
    for (const key of detailMemo.keys()) if (key.startsWith(prefix)) detailMemo.delete(key);
  },
  prepareInstall: (id, vm, sw, values) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}`, { method: 'POST', body: JSON.stringify({ values }) }),
  // Port choices are sent as explicit paths into the saved form values. No passwords are re-sent.
  retryInstallPorts: (id, vm, sw, ports) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/retry-port`, { method: 'POST', body: JSON.stringify({ ports }) }),
  // The user chose to keep the port. The backend re-checks the PID and only
  // then stops it; no password or saved value is re-submitted.
  clearInstalledPort: (id, vm, sw, holders) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/clear-port`, { method: 'POST', body: JSON.stringify({ holders, confirmed: true }) }),
  // External change done outside the host session; backend re-verifies automatically.
  ackManualAction: (id, vm, sw) => request(`/projects/${id}/vms/${encodeURIComponent(vm)}/installations/${sw}/ack-manual`, { method: 'POST', body: JSON.stringify({ confirmed: true }) }),
  startKerberos: (id, payload) => request(`/projects/${id}/kerberos`, { method: 'POST', body: JSON.stringify(payload) }),
  getKerberos: (id) => request(`/projects/${id}/kerberos`),

  listCredentials: () => request('/vault/credentials'),
  createCredential: (payload) => request('/vault/credentials', { method: 'POST', body: JSON.stringify(payload) }),
  updateCredential: (ref, payload) => request(`/vault/credentials/${encodeURIComponent(ref)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteCredential: (ref) => request(`/vault/credentials/${encodeURIComponent(ref)}`, { method: 'DELETE' }),
};
