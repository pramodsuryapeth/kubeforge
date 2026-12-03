import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, KeyRound, Pencil, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import { api } from '../api/client.js';
import { Spinner } from '../components/ui.jsx';

const KINDS = [
  { value: 'linux', label: 'Linux / SSH' },
  { value: 'windows', label: 'Windows / WinRM' },
];

export interface Credential {
  ref: string;
  username: string;
  authType: string;
  domain?: string;
  createdAt?: string;
  [key: string]: unknown;
}

interface CredentialForm { ref: string; username: string; authType: string; domain: string; secret: string; passphrase: string; clearPassphrase: boolean; }

const emptyForm: CredentialForm = { ref: '', username: '', authType: 'password', domain: '', secret: '', passphrase: '', clearPassphrase: false };

function formFrom(credential: any): CredentialForm {
  if (!credential) return { ...emptyForm };
  return {
    ...emptyForm,
    ref: credential.ref || '',
    username: credential.username || '',
    authType: credential.authType || 'password',
    domain: credential.domain || '',
  };
}

const authLabel = (authType: any) => (
  authType === 'windows-password' ? 'Windows' : authType === 'ssh-key' ? 'SSH key' : 'Password'
);

const authClass = (authType: any) => (
  authType === 'windows-password'
    ? 'bg-lavender-200 text-mocha-800'
    : authType === 'ssh-key'
      ? 'bg-platinum-200 text-mocha-800'
      : 'bg-green-50 text-green-700'
);

function CredentialDialog({ credential, onSave, onClose }: any) {
  const editing = Boolean(credential);
  const [kind, setKind] = useState(credential?.authType === 'windows-password' ? 'windows' : 'linux');
  const [form, setForm] = useState<CredentialForm>(() => formFrom(credential));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (field: keyof CredentialForm) => (e: any) => setForm((f) => ({ ...f, [field]: e.target.value }) as CredentialForm);

  useEffect(() => {
    const onKey = (e: any) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  function changeKind(e: any) {
    const next = e.target.value;
    setKind(next);
    setForm((f) => ({
      ...f,
      authType: next === 'windows'
        ? 'windows-password'
        : (f.authType === 'windows-password' ? 'password' : f.authType),
      domain: next === 'windows' ? f.domain : '',
    }));
  }

  async function submit(e: any) {
    e.preventDefault();
    setError('');
    if (editing && form.authType !== credential.authType && !form.secret) {
      setError('Enter a new secret when changing the authentication type.');
      return;
    }
    setBusy(true);
    try {
      const payload: { username: string; authType: string; secret: string; passphrase?: string; clearPassphrase?: boolean; domain?: string; ref?: string } = {
        username: form.username.trim(),
        authType: form.authType,
        secret: form.secret,
        ...(form.authType === 'ssh-key' ? { passphrase: form.passphrase, clearPassphrase: form.clearPassphrase } : {}),
        ...(form.authType === 'windows-password' ? { domain: form.domain.trim() } : {}),
      };
      if (!editing) payload.ref = form.ref.trim();
      await onSave(payload);
      onClose();
    } catch (err) {
      setError(((err as { details?: any }).details)?.length ? ((err as { details?: any }).details).join(' · ') : (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-mocha-900/50 p-4" role="dialog" aria-modal="true" aria-label={editing ? 'Edit credential' : 'Add credential'} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-md overflow-auto rounded-2xl bg-white p-6 shadow-soft">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-mocha-900">{editing ? 'Edit credential' : 'Add credential'}</h2>
            <p className="mt-0.5 text-xs text-platinum-500">Secrets are encrypted before they are stored and never shown again.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-100"><X size={18} /></button>
        </div>

        <div className="mt-5 space-y-3">
          <label className="block text-sm">
            <span className="kf-label">Reference name</span>
            <input required={!editing} readOnly={editing} value={form.ref} onChange={set('ref')} placeholder="prod-ssh-key" className={`kf-input ${editing ? 'bg-platinum-100 text-platinum-600' : ''}`} />
            {editing && <span className="mt-1 block text-xs text-platinum-500">The name is fixed so existing hosts keep pointing at this credential.</span>}
          </label>

          <label className="block text-sm">
            <span className="kf-label">Credential for</span>
            <select value={kind} onChange={changeKind} className="kf-input">
              {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
          </label>

          <label className="block text-sm">
            <span className="kf-label">{kind === 'windows' ? 'Windows username' : 'SSH username'}</span>
            <input required value={form.username} onChange={set('username')} placeholder={kind === 'windows' ? 'svc-deploy' : 'ubuntu'} className="kf-input" />
          </label>

          {kind === 'windows' ? (
            <label className="block text-sm">
              <span className="kf-label">Domain <span className="font-normal text-platinum-500">(optional)</span></span>
              <input value={form.domain} onChange={set('domain')} placeholder="CORP (blank for a local account)" className="kf-input" />
            </label>
          ) : (
            <label className="block text-sm">
              <span className="kf-label">Auth type</span>
              <select value={form.authType} onChange={set('authType')} className="kf-input">
                <option value="password">Password</option>
                <option value="ssh-key">SSH Private Key</option>
              </select>
            </label>
          )}

          <label className="block text-sm">
            <span className="kf-label">{kind === 'windows' || form.authType === 'password' ? 'Password' : 'Private key (PEM)'}</span>
            <input required={!editing} type={kind === 'windows' || form.authType === 'password' ? 'password' : 'text'} value={form.secret}
              onChange={set('secret')} className="kf-input" placeholder={editing ? 'Leave blank to keep the current secret' : 'Strong password or PEM private key'} />
            {editing && <span className="mt-1 block text-xs text-platinum-500">Leave blank to keep the current secret.</span>}
          </label>

          {kind === 'linux' && form.authType === 'ssh-key' && (
            <>
              <label className="block text-sm">
                <span className="kf-label">Key passphrase <span className="font-normal text-platinum-500">(optional)</span></span>
                <input type="password" value={form.passphrase} onChange={set('passphrase')} className="kf-input" placeholder={editing ? 'Blank keeps the current passphrase' : 'Key passphrase, if any'} />
              </label>
              {editing && (
                <label className="flex items-center gap-2 text-sm text-platinum-700">
                  <input type="checkbox" checked={form.clearPassphrase} onChange={(e) => setForm((f) => ({ ...f, clearPassphrase: e.target.checked }))} /> Remove the saved passphrase
                </label>
              )}
            </>
          )}

          {kind === 'windows' && (
            <p className="rounded-md bg-blue-50 p-2.5 text-xs text-blue-800">
              WinRM uses HTTPS (port 5986 by default). A domain is sent as <code>DOMAIN\user</code>; leave it blank for a local account.
            </p>
          )}
        </div>

        {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-2.5 text-sm text-red-700">{error}</p>}

        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="kf-btn-ghost">Cancel</button>
          <button type="submit" disabled={busy} className="kf-btn-primary">
            {busy ? <Spinner size={13} /> : editing ? <Pencil size={14} /> : <Plus size={14} />}
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Add credential'}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function Vault() {
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<{ credential?: Credential } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deleting, setDeleting] = useState('');

  useEffect(() => { load(); }, []);

  async function load() {
    setLoading(true);
    try {
      const data = await api.listCredentials();
      setCredentials(data.credentials);
    } catch (err) {
      setError(err instanceof Error ? (err instanceof Error ? err.message : String(err)) : String(err));
    } finally {
      setLoading(false);
    }
  }

  const filtered = useMemo(() => credentials.filter((c) => {
    const q = query.trim().toLowerCase();
    return !q || `${c.ref} ${c.username} ${c.domain || ''} ${authLabel(c.authType)}`.toLowerCase().includes(q);
  }), [credentials, query]);

  async function save(payload: any) {
    setError('');
    setNotice('');
    if (dialog?.credential) {
      await api.updateCredential(dialog.credential.ref, payload);
      setNotice(`Credential "${dialog.credential.ref}" updated.`);
    } else {
      await api.createCredential(payload);
      setNotice(`Credential "${payload.ref}" saved. Select it by that name when creating a project.`);
    }
    await load();
  }

  async function remove(credential: any) {
    if (!window.confirm(`Delete credential "${credential.ref}"? Hosts still using it must be re-pointed before their next connection.`)) return;
    setError('');
    setNotice('');
    setDeleting(credential.ref);
    try {
      await api.deleteCredential(credential.ref);
      setNotice(`Credential "${credential.ref}" deleted.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? (err instanceof Error ? err.message : String(err)) : String(err));
    } finally {
      setDeleting('');
    }
  }

  return (
    <div className="w-full px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-50 text-brand-600"><KeyRound size={18} /></span>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold text-mocha-900">Vault</h1>
          <p className="text-sm text-platinum-600">Credentials are encrypted at rest (AES-256-GCM) and decrypted only in memory, just before each SSH or WinRM connection.</p>
        </div>
        <button onClick={() => setDialog({})} className="kf-btn-primary"><Plus size={16} /> Add credential</button>
      </div>

      {error && <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
      {notice && (
        <div className="mt-4 flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700">
          <ShieldCheck size={16} /> <span className="flex-1">{notice}</span>
          <button onClick={() => setNotice('')} aria-label="Dismiss" className="rounded p-0.5 hover:bg-green-100"><X size={14} /></button>
        </div>
      )}

      <section className="kf-card mt-6 overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b border-platinum-100 px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-mocha-900">Registered credentials</h2>
            <p className="text-xs text-platinum-500">{credentials.length} saved · only names and usernames are shown</p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-platinum-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter credentials, e.g. prod-ssh-key" aria-label="Filter credentials" className="kf-input py-1.5 pl-8" />
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><Spinner size={20} /></div>
        ) : credentials.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <p className="text-sm font-medium text-mocha-900">No credentials yet</p>
            <p className="mt-1 text-sm text-platinum-600">Add one to use it when creating a project.</p>
            <button onClick={() => setDialog({})} className="kf-btn-primary mt-4"><Plus size={15} /> Add credential</button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-platinum-600">No credential matches “{query}”.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-platinum-100 text-sm">
              <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">Reference</th>
                  <th className="px-4 py-2.5 text-left font-medium">Username</th>
                  <th className="px-4 py-2.5 text-left font-medium">Domain</th>
                  <th className="px-4 py-2.5 text-left font-medium">Type</th>
                  <th className="px-4 py-2.5 text-left font-medium">Added</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-platinum-100">
                {filtered.map((c) => (
                  <tr key={c.ref} className="hover:bg-lavender-50/60">
                    <td className="px-4 py-3 font-medium text-mocha-900">{c.ref}</td>
                    <td className="px-4 py-3 text-mocha-800">{c.username}</td>
                    <td className="px-4 py-3 text-platinum-600">{c.domain || '—'}</td>
                    <td className="px-4 py-3"><span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${authClass(c.authType)}`}>{authLabel(c.authType)}</span></td>
                    <td className="px-4 py-3 text-xs text-platinum-500">{c.createdAt ? new Date(c.createdAt).toLocaleDateString() : '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1">
                        <button onClick={() => setDialog({ credential: c })} title={`Edit ${c.ref}`} aria-label={`Edit ${c.ref}`} className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-100 hover:text-mocha-800"><Pencil size={15} /></button>
                        <button onClick={() => remove(c)} disabled={deleting === c.ref} title={`Delete ${c.ref}`} aria-label={`Delete ${c.ref}`} className="rounded-lg p-1.5 text-platinum-500 hover:bg-red-50 hover:text-red-700 disabled:opacity-40">
                          {deleting === c.ref ? <Spinner size={14} /> : <Trash2 size={15} />}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="mt-3 flex items-center gap-1.5 text-xs text-platinum-500"><CheckCircle2 size={13} /> Secrets are never returned by the API or shown in this list.</p>

      {dialog && <CredentialDialog credential={dialog.credential} onSave={save} onClose={() => setDialog(null)} />}
    </div>
  );
}
