#!/usr/bin/env node
/**
 * KubeForge CLI — cookie login or scoped API token.
 *
 *   node backend/scripts/kf.mjs login --url http://localhost:5000 --email you@example.com
 *   node backend/scripts/kf.mjs token create --name ci --role operator --scopes jobs:read,jobs:write
 *   KF_TOKEN=kf_... node backend/scripts/kf.mjs jobs list
 *
 * Config (token/cookie) is stored in ~/.config/kubeforge/cli.json with 0600.
 * Prefer KF_TOKEN in CI; never commit a token.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) { flags[key] = inline; continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i += 1; }
    else flags[key] = true;
  }
  return { _: positional, flags };
}

export function configPath() {
  return process.env.KF_CONFIG || path.join(os.homedir(), '.config', 'kubeforge', 'cli.json');
}

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}

export function writeConfig(config) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function authHeaders(config = readConfig()) {
  if (process.env.KF_TOKEN) return { Authorization: `Bearer ${process.env.KF_TOKEN}` };
  if (config.token) return { Authorization: `Bearer ${config.token}` };
  if (config.cookie) return { Cookie: config.cookie };
  return {};
}

function baseUrl(flags = {}, config = readConfig()) {
  return String(flags.url || process.env.KF_URL || config.url || 'http://localhost:5000').replace(/\/+$/, '');
}

export async function request(method, route, { body, flags = {}, config = readConfig() } = {}) {
  const url = `${baseUrl(flags, config)}${route.startsWith('/') ? route : `/${route}`}`;
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders(config) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const message = data && data.error ? data.error : `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function login(flags) {
  const config = readConfig();
  const email = flags.email || process.env.KF_EMAIL;
  const password = flags.password || process.env.KF_PASSWORD;
  if (!email || !password) throw new Error('login requires --email and --password (or KF_EMAIL/KF_PASSWORD)');
  const url = baseUrl(flags, config);
  const res = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  const cookie = (cookies || []).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  writeConfig({ url, cookie, token: config.token });
  return { user: data.user, url, auth: 'cookie' };
}

function requireId(flags, args, index, label) {
  const value = flags.id || args[index];
  if (!value) throw new Error(`${label} id is required`);
  return value;
}

export async function run(argv = process.argv.slice(2)) {
  const { _: args, flags } = parseArgs(argv);
  const command = args[0];
  const config = readConfig();

  if (!command || command === 'help' || flags.help) {
    return {
      usage: [
        'kf login --url URL --email EMAIL --password PASSWORD',
        'kf logout',
        'kf whoami',
        'kf token create --name NAME [--role operator] [--scopes jobs:read,jobs:write] [--expires 30]',
        'kf token list [--all]',
        'kf token revoke ID',
        'kf projects list',
        'kf jobs list',
        'kf job run PROJECT_ID TYPE [--payload JSON]',
        'kf job get ID | cancel ID | resume ID',
        'kf audit list [--limit 100]',
        'kf registry list | template ID | plugin ID | reload',
      ],
    };
  }

  if (command === 'login') return login(flags);
  if (command === 'logout') { writeConfig({ ...config, cookie: undefined }); return { ok: true }; }
  if (command === 'whoami') return request('GET', '/api/auth/me', { flags, config });

  if (command === 'token') {
    const action = args[1];
    if (action === 'create') {
      const scopes = flags.scopes ? String(flags.scopes).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      return request('POST', '/api/tokens', {
        flags,
        config,
        body: { name: flags.name, role: flags.role || 'operator', scopes, expiresInDays: flags.expires ? Number(flags.expires) : undefined },
      });
    }
    if (action === 'list') return request('GET', `/api/tokens${flags.all ? '?all=true' : ''}`, { flags, config });
    if (action === 'revoke') return request('DELETE', `/api/tokens/${requireId(flags, args, 2, 'token')}`, { flags, config });
    throw new Error(`Unknown token action: ${action}`);
  }

  if (command === 'projects') {
    const action = args[1] || 'list';
    if (action === 'list') return request('GET', '/api/projects', { flags, config });
    throw new Error(`Unknown projects action: ${action}`);
  }

  if (command === 'jobs') {
    const action = args[1] || 'list';
    if (action === 'list') return request('GET', '/api/jobs', { flags, config });
    throw new Error(`Unknown jobs action: ${action}`);
  }

  if (command === 'job') {
    const action = args[1];
    if (action === 'run') {
      const projectId = requireId(flags, args, 2, 'project');
      const type = flags.type || args[3];
      if (!type) throw new Error('job type is required');
      const payload = flags.payload ? JSON.parse(String(flags.payload)) : {};
      return request('POST', '/api/jobs', { flags, config, body: { projectId, type, payload } });
    }
    if (action === 'get') return request('GET', `/api/jobs/${requireId(flags, args, 2, 'job')}`, { flags, config });
    if (action === 'cancel') return request('POST', `/api/jobs/${requireId(flags, args, 2, 'job')}/cancel`, { flags, config });
    if (action === 'resume') return request('POST', `/api/jobs/${requireId(flags, args, 2, 'job')}/resume`, { flags, config });
    throw new Error(`Unknown job action: ${action}`);
  }

  if (command === 'audit') return request('GET', `/api/audit?limit=${Number(flags.limit) || 100}`, { flags, config });
  if (command === 'metrics') return request('GET', '/api/metrics', { flags, config });

  if (command === 'registry') {
    const action = args[1] || 'list';
    if (action === 'list') return request('GET', '/api/registry', { flags, config });
    if (action === 'template') return request('GET', `/api/registry/templates/${requireId(flags, args, 2, 'template')}`, { flags, config });
    if (action === 'plugin') return request('GET', `/api/registry/plugins/${requireId(flags, args, 2, 'plugin')}`, { flags, config });
    if (action === 'reload') return request('POST', '/api/registry/reload', { flags, config });
    throw new Error(`Unknown registry action: ${action}`);
  }

  throw new Error(`Unknown command: ${command}`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  run().then((result) => {
    if (result) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((err) => {
    process.stderr.write(`kf: ${err && err.message ? err.message : err}\n`);
    if (err && err.status) process.stderr.write(`status: ${err.status}\n`);
    process.exit(1);
  });
}
