import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Boxes } from 'lucide-react';
import { useAuth } from '../auth/AuthContext.jsx';

/**
 * Multi-tenant company registration.
 *
 * Creates the first user + organization. The registrant becomes the
 * organization's first Tenant Admin — NOT a Platform Owner. No role/tenant/
 * platform injection. Confirm password client-side; backend re-validates.
 */
export function RegisterCompany() {
  const { registerCompany, register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '', companyName: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Check registration open? reuse authConfig.
  // Keep simple; backend enforces.

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (form.password !== form.confirm) { setError('The two passwords do not match'); return; }
    if (form.password.length < 8) { setError('Password must be at least 8 characters'); return; }
    setBusy(true); setError('');
    try {
      if (registerCompany) await registerCompany(form.name, form.email, form.password, form.companyName);
      else { await register(form.name, form.email, form.password); }
      navigate('/', { replace: true });
    } catch (err) {
      const e2 = err as { message?: string; details?: string[] };
      setError([e2.message, ...(e2.details || [])].join(' — '));
    } finally { setBusy(false); }
  }
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  return (
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_1fr]">
      <aside className="relative hidden flex-col justify-between overflow-hidden bg-gradient-to-br from-mocha-700 via-mocha-800 to-lavender-900 p-12 text-platinum-100 lg:flex">
        <div className="kf-grid-overlay absolute inset-0 opacity-40" aria-hidden />
        <Link to="/" className="relative flex items-center gap-3 transition hover:opacity-80">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 text-white ring-1 ring-inset ring-white/20"><Boxes size={22} /></span>
          <span><span className="block text-xl font-semibold text-white">KubeForge</span><span className="block text-[10px] uppercase tracking-[0.18em] text-platinum-300">Infrastructure studio</span></span>
        </Link>
        <div className="relative">
          <h2 className="text-3xl font-semibold leading-tight text-white">Your own organization.<br />Full control. Team-ready.</h2>
          <p className="mt-4 text-sm text-platinum-200">Create your workspace, invite teammates, and manage infrastructure securely — separate from every other company.</p>
        </div>
      </aside>

      <main className="flex items-center justify-center bg-gradient-to-br from-platinum-50 via-white to-lavender-50 px-6 py-12">
        <div className="w-full max-w-sm">
          <Link to="/" className="mb-8 flex items-center gap-2.5 transition hover:opacity-80 lg:hidden">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-mocha-600 text-white"><Boxes size={18} /></span>
            <span className="text-lg font-semibold text-mocha-800">KubeForge</span>
          </Link>

          <div className="kf-card p-6 sm:p-7">
            <h1 className="text-2xl font-semibold text-mocha-900">Create your organization</h1>
            <p className="mt-1 text-sm text-platinum-600">Register a company and become its first Tenant Admin.</p>

            <form onSubmit={submit} className="mt-6">
              {error && <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">{error}</div>}

              <label className="kf-label" htmlFor="full-name">Full name</label>
              <input id="full-name" autoComplete="name" required autoFocus value={form.name} onChange={set('name')} className="kf-input" maxLength={80} />

              <label className="kf-label mt-4" htmlFor="work-email">Work email</label>
              <input id="work-email" type="email" autoComplete="email" required value={form.email} onChange={set('email')} className="kf-input" />

              <label className="kf-label mt-4" htmlFor="company-name">Company / Organization name</label>
              <input id="company-name" autoComplete="organization" required value={form.companyName} onChange={set('companyName')} className="kf-input" maxLength={100} />

              <label className="kf-label mt-4" htmlFor="password">Password</label>
              <input id="password" type="password" required minLength={8} autoComplete="new-password" value={form.password} onChange={set('password')} className="kf-input" />
              <p className="mt-1 text-xs text-platinum-500">At least 8 characters.</p>

              <label className="kf-label mt-4" htmlFor="confirm-password">Confirm password</label>
              <input id="confirm-password" type="password" required autoComplete="new-password" value={form.confirm} onChange={set('confirm')} className="kf-input" />

              <button type="submit" disabled={busy} className="kf-btn-primary mt-6 w-full py-2.5">{busy ? 'Creating organization…' : 'Create organization'}</button>
            </form>
          </div>

          <p className="mt-6 text-center text-sm text-platinum-600">
            Personal workspace instead? <Link to="/register" className="font-medium text-mocha-700 hover:underline">Create personal account</Link>
          </p>
          <p className="mt-2 text-center text-sm text-platinum-600">
            Already registered? <Link to="/login" className="font-medium text-mocha-700 hover:underline">Sign in</Link>
          </p>
        </div>
      </main>
    </div>
  );
}

export default RegisterCompany;