import { useMemo, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';

type HostDraft = { name: string; ip: string; role?: string | undefined };

const MAX = 100;
const MODES = [['rows', 'One by one'], ['paste', 'Paste a list']] as const;
const blank = (n: number, role?: string): HostDraft => ({ name: `host-${n}`, ip: '', role });

/**
 * Add hosts one by one, or paste many ("name,ip" or just "ip" per line). Credential / OS / port apply to
 * the whole batch; for Kerberos each row also has its own Worker/DC role (used to filter the DC dropdown).
 */
export default function AddHosts({ existing, credentials, onAdd, onClose, roles = null }: any) {
  const room = MAX - existing;
  const [mode, setMode] = useState<'rows' | 'paste'>('rows');
  const [rows, setRows] = useState<HostDraft[]>([blank(existing + 1, roles?.[0])]);
  const [paste, setPaste] = useState('');
  const [common, setCommon] = useState({ credentialRef: credentials[0]?.ref || '', os: 'linux', port: '', winrmHttps: true, role: roles?.[0] || '' });
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  const parsed = useMemo<HostDraft[]>(() => paste.split('\n').map((l) => l.trim()).filter(Boolean).map((l, i) => {
    const parts = l.split(/[,\s;]+/).filter(Boolean);
    const first = parts[0] ?? '';
    return parts.length === 1
      ? { name: `host-${existing + i + 1}`, ip: first }
      : { name: first, ip: parts[1] ?? '' };
  }), [paste, existing]);
  const list = mode === 'rows' ? rows.filter((r) => r.ip.trim() || r.name.trim()) : parsed;

  async function submit(e: any) {
    e.preventDefault();
    setBusy(true); setErrors([]);
    try {
      const { role: defaultRole, ...shared } = common;
      await onAdd(list.map((h) => ({ ...h, ...shared, role: h.role || defaultRole || 'Host', os: common.os, port: common.port || undefined })));
      onClose();
    } catch (err) { setErrors(err.details?.length ? err.details : [err.message]); } finally { setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-mocha-900/50 p-4" role="dialog" aria-modal="true" aria-label="Add hosts">
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-2xl bg-white p-6 shadow-soft">
        <div className="flex items-center justify-between">
          <div><h2 className="text-lg font-semibold text-mocha-900">Add hosts</h2><p className="text-xs text-platinum-500">{existing} of {MAX} used, room for {room} more</p></div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-100"><X size={18} /></button>
        </div>

        {credentials.length === 0 ? (
          <p className="mt-5 rounded-lg bg-lavender-100 p-4 text-sm text-mocha-800">You need a Vault credential first (the login KubeForge uses on the hosts). Open <b>Vault</b> in the top bar, add one, then come back.</p>
        ) : (
          <>
            <div className="mt-5 grid gap-3 sm:grid-cols-4">
              <label className="sm:col-span-2"><span className="kf-label">Login (Vault credential)</span>
                <select value={common.credentialRef} onChange={(e) => {
                  const cred = credentials.find((c: any) => c.ref === e.target.value);
                  const os = cred?.authType === 'windows-password' ? 'windows' : common.os;
                  const role = roles?.includes('DC') ? (os === 'windows' ? 'DC' : 'Worker') : common.role;
                  setCommon({ ...common, credentialRef: e.target.value, os, role, port: '' });
                  if (roles) setRows(rows.map((r) => ({ ...r, role })));
                }} className="kf-input">{credentials.map((c: any) => <option key={c.ref} value={c.ref}>{c.ref} ({c.username}){c.authType === 'windows-password' ? ' — Windows' : ''}</option>)}</select></label>
              {roles && <label className="sm:col-span-2"><span className="kf-label">Role <span className="font-normal text-platinum-500">(DC hosts must be Windows)</span></span>
                <select value={common.role} onChange={(e) => {
                  const role = e.target.value;
                  setCommon({ ...common, role, os: role === 'DC' ? 'windows' : 'linux', port: '' });
                  setRows(rows.map((r) => ({ ...r, role })));
                }} className="kf-input">{roles.map((r: any) => <option key={r} value={r}>{r}</option>)}</select></label>}
              <label><span className="kf-label">System</span>
                <select value={common.os} onChange={(e) => {
                  const os = e.target.value;
                  const role = roles?.includes('DC') ? (os === 'windows' ? 'DC' : 'Worker') : common.role;
                  setCommon({ ...common, os, role, port: '' });
                  if (roles) setRows(rows.map((r) => ({ ...r, role })));
                }} className="kf-input"><option value="linux">Linux (SSH)</option><option value="windows">Windows (WinRM)</option></select></label>
              <label><span className="kf-label">{common.os === 'windows' ? 'WinRM port' : 'SSH port'}</span>
                <input type="number" value={common.port} placeholder={common.os === 'windows' ? '5986' : '22'} onChange={(e) => setCommon({ ...common, port: e.target.value })} className="kf-input" /></label>
              {common.os === 'windows' && <label className="flex items-center gap-2 text-sm text-platinum-700 sm:col-span-4"><input type="checkbox" checked={common.winrmHttps} onChange={(e) => setCommon({ ...common, winrmHttps: e.target.checked })} /> Use HTTPS for WinRM (recommended)</label>}
            </div>

            <div className="mt-5 inline-flex rounded-lg bg-platinum-100 p-1 text-sm" role="tablist">
              {MODES.map(([k, l]) => (
                <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`rounded-md px-3 py-1 font-medium ${mode === k ? 'bg-white text-mocha-800 shadow-sm' : 'text-platinum-600'}`}>{l}</button>
              ))}
            </div>

            {mode === 'rows' ? (
              <div className="mt-3 space-y-2">
                {rows.map((r, i) => (
                  <div key={i} className="flex flex-wrap gap-2">
                    <input aria-label="Host name" value={r.name} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, name: e.target.value } : x)))} placeholder="web-01" className="kf-input w-40" />
                    {roles && <select aria-label={`Role for ${r.name || `host ${i + 1}`}`} value={r.role || common.role} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, role: e.target.value } : x)))} className="kf-input w-28">{roles.map((r: any) => <option key={r} value={r}>{r}</option>)}</select>}
                    <input aria-label="IP address" value={r.ip} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, ip: e.target.value } : x)))} placeholder="10.0.0.11" className="kf-input min-w-[8rem] flex-1" />
                    <button type="button" onClick={() => setRows(rows.filter((_, n) => n !== i))} disabled={rows.length === 1} aria-label="Remove row" className="rounded-lg p-2 text-platinum-400 hover:bg-platinum-100 hover:text-red-600 disabled:opacity-30"><Trash2 size={15} /></button>
                  </div>
                ))}
                <button type="button" onClick={() => setRows([...rows, blank(existing + rows.length + 1, common.role)])} disabled={rows.length >= room} className="inline-flex items-center gap-1 text-sm font-medium text-mocha-700 hover:underline disabled:opacity-40"><Plus size={14} /> Add another</button>
              </div>
            ) : (
              <div className="mt-3">
                <textarea rows={7} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={'k8s-worker-01, 10.0.0.11\nk8s-worker-02, 10.0.0.12\n10.0.0.13'} className="kf-input font-mono-log text-xs" aria-label="Hosts, one per line" />
                <p className="mt-1 text-xs text-platinum-500">One host per line: <code>name, ip</code> or just <code>ip</code> (a name is generated). {parsed.length} host{parsed.length === 1 ? '' : 's'} recognised.{roles ? ` All get the ${common.role} role.` : ''}</p>
              </div>
            )}
          </>
        )}

        {list.length > room && <p className="mt-3 text-sm text-red-700">That is {list.length} hosts but only {room} fit in this project.</p>}
        {errors.length > 0 && <ul role="alert" className="mt-3 list-disc space-y-0.5 rounded-lg bg-red-50 p-3 pl-7 text-sm text-red-700">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}

        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="kf-btn-ghost">Cancel</button>
          <button type="submit" disabled={busy || credentials.length === 0 || list.length === 0 || list.length > room} className="kf-btn-primary">{busy ? 'Adding…' : `Add ${list.length || ''} host${list.length === 1 ? '' : 's'}`}</button>
        </div>
      </form>
    </div>
  );
}
