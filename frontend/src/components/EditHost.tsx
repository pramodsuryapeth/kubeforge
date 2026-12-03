import { useState } from 'react';
import { X } from 'lucide-react';
import { rolesForType } from '../config/options.js';

/** Modal behind the host three-dot menu's "Update host" action. */
export default function EditHost({ host, type, credentials, onSave, onClose }: any) {
  const roles = rolesForType(type);
  const [form, setForm] = useState({
    name: host.name,
    ip: host.ip,
    credentialRef: host.credentialRef || '',
    username: host.username || '',
    role: host.role || (roles ? roles[0] : 'Host'),
    os: host.os || 'linux',
    port: host.port || (host.os === 'windows' ? 5986 : 22),
    winrmHttps: host.winrmHttps !== false,
    winrmCaPath: host.winrmCaPath || '',
    winrmCertFingerprint: host.winrmCertFingerprint || '',
    winrmTlsServerName: host.winrmTlsServerName || '',
    sshHostKeyFingerprint: host.sshHostKeyFingerprint || '',
    sshHostKeyPolicy: host.sshHostKeyPolicy === 'strict' ? 'strict' : 'tofu',
    winrmVerifyTls: host.winrmVerifyTls !== false,
  });
  const [errors, setErrors] = useState([]);
  const [busy, setBusy] = useState(false);

  function chooseCredential(e: any) {
    const credentialRef = e.target.value;
    const cred = credentials.find((c: any) => c.ref === credentialRef);
    setForm((f) => {
      const os = cred?.authType === 'windows-password' ? 'windows' : f.os;
      return {
        ...f, credentialRef, username: cred?.username || f.username, os,
        role: roles?.includes('DC') ? (os === 'windows' ? 'DC' : 'Worker') : f.role,
        ...(os === 'windows' ? { port: 5986, winrmHttps: true } : {}),
      };
    });
  }

  function chooseRole(e: any) {
    const role = e.target.value;
    const isDc = roles?.includes('DC');
    setForm((f) => ({
      ...f, role,
      ...(isDc ? (role === 'DC' ? { os: 'windows', port: 5986, winrmHttps: true } : { os: 'linux', port: 22 }) : {}),
    }));
  }

  function chooseOs(e: any) {
    const os = e.target.value;
    setForm((f) => ({
      ...f, os,
      role: roles?.includes('DC') ? (os === 'windows' ? 'DC' : 'Worker') : f.role,
      port: os === 'windows' ? 5986 : 22,
      winrmHttps: true,
    }));
  }

  async function submit(e: any) {
    e.preventDefault();
    setBusy(true); setErrors([]);
    try {
      await onSave({ ...form, port: Number(form.port) });
      onClose();
    } catch (err) {
      setErrors(((err as { details?: any }).details)?.length ? ((err as { details?: any }).details) : [(err instanceof Error ? err.message : String(err))]);
    } finally { setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-mocha-900/50 p-4" role="dialog" aria-modal="true" aria-label="Update host">
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-xl overflow-auto rounded-2xl bg-white p-6 shadow-soft">
        <div className="flex items-center justify-between">
          <div><h2 className="text-lg font-semibold text-mocha-900">Update host</h2><p className="text-xs text-platinum-500">Changes only affect KubeForge&apos;s record — nothing is changed on the machine itself.</p></div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-100"><X size={18} /></button>
        </div>

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <label><span className="kf-label">Host name</span><input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="kf-input" /></label>
          <label><span className="kf-label">IPv4 address</span><input required value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} className="kf-input" /></label>
          <label className="sm:col-span-2"><span className="kf-label">Vault credential</span>
            <select value={form.credentialRef} onChange={chooseCredential} className="kf-input">
              {!credentials.some((c: any) => c.ref === form.credentialRef) && form.credentialRef && <option value={form.credentialRef}>{form.credentialRef} (current)</option>}
              {credentials.map((c: any) => <option key={c.ref} value={c.ref}>{c.ref} ({c.username}){c.authType === 'windows-password' ? ' — Windows' : ''}</option>)}
            </select></label>
          <span className="self-center text-xs text-platinum-500">Login: {form.username || '—'}</span>
          {roles && <label><span className="kf-label">Role</span>
            <select value={form.role} onChange={chooseRole} className="kf-input">{roles.map((r) => <option key={r} value={r}>{r}</option>)}</select></label>}
          <label><span className="kf-label">System</span>
            <select value={form.os} onChange={chooseOs} className="kf-input"><option value="linux">Linux (SSH)</option><option value="windows">Windows (WinRM)</option></select></label>
          <label><span className="kf-label">{form.os === 'windows' ? 'WinRM port' : 'SSH port'}</span>
            <input type="number" min={1} max={65535} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} className="kf-input" /></label>
          {form.os === 'windows' && (
            <label className="flex items-center gap-2 self-end pb-2 text-sm text-platinum-700">
              <input type="checkbox" checked={form.winrmHttps} onChange={(e) => setForm({ ...form, winrmHttps: e.target.checked })} /> Use HTTPS for WinRM
            </label>
          )}
          {form.os === 'windows' && (
            <label className="flex items-center gap-2 self-end pb-2 text-sm text-platinum-700">
              <input type="checkbox" checked={form.winrmVerifyTls} onChange={(e) => setForm({ ...form, winrmVerifyTls: e.target.checked })} /> Verify WinRM TLS certificate
            </label>
          )}
          {form.os === 'windows' && !form.winrmVerifyTls && (
            <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 sm:col-span-2">
              WinRM TLS verification is OFF. Use only for self-signed labs; prefer a custom CA or certificate pin. KubeForge keeps the explicit off setting.
            </div>
          )}
          {form.os === 'windows' && (
            <>
              <label className="sm:col-span-2"><span className="kf-label">WinRM custom CA PEM path</span><input value={form.winrmCaPath} onChange={(e) => setForm({ ...form, winrmCaPath: e.target.value })} className="kf-input" placeholder="/etc/ssl/certs/lab-ca.pem" /></label>
              <label className="sm:col-span-2"><span className="kf-label">WinRM certificate SHA-256 pin</span><input value={form.winrmCertFingerprint} onChange={(e) => setForm({ ...form, winrmCertFingerprint: e.target.value })} className="kf-input" placeholder="hex or SHA256 fingerprint" /></label>
              <label className="sm:col-span-2"><span className="kf-label">WinRM TLS server name</span><input value={form.winrmTlsServerName} onChange={(e) => setForm({ ...form, winrmTlsServerName: e.target.value })} className="kf-input" /></label>
            </>
          )}
          {form.os !== 'windows' && (
            <>
              <label className="sm:col-span-2"><span className="kf-label">Pinned SSH host-key SHA-256</span><input value={form.sshHostKeyFingerprint} readOnly className="kf-input" /></label>
              <label><span className="kf-label">SSH host-key policy</span><select value={form.sshHostKeyPolicy} onChange={(e) => setForm({ ...form, sshHostKeyPolicy: e.target.value })} className="kf-input"><option value="tofu">Trust on first use</option><option value="strict">Strict (pinned only)</option></select></label>
              <button type="button" className="kf-btn-ghost self-end" onClick={async () => { await onSave({ ...form, port: Number(form.port), sshHostKeyFingerprint: '', sshHostKeyTrustedAt: '' }); onClose(); }}>Re-trust this host key</button>
            </>
          )}
        </div>

        {errors.length > 0 && <ul role="alert" className="mt-4 list-disc space-y-0.5 rounded-lg bg-red-50 p-3 pl-7 text-sm text-red-700">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="kf-btn-ghost">Cancel</button>
          <button type="submit" disabled={busy} className="kf-btn-primary">{busy ? 'Saving…' : 'Save host'}</button>
        </div>
      </form>
    </div>
  );
}
