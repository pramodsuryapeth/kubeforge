import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Boxes, ShieldCheck, Sparkles } from 'lucide-react';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { GoogleSignIn } from '../components/GoogleSignIn.jsx';
import { TYPE_META } from '../components/ui.jsx';

function Shell({ title, subtitle, children, footer }: any) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_1fr]">
      <aside className="relative hidden flex-col justify-between overflow-hidden bg-gradient-to-br from-mocha-700 via-mocha-800 to-lavender-900 p-12 text-platinum-100 lg:flex">
        <div className="kf-grid-overlay absolute inset-0 opacity-40" aria-hidden />
        <Link to="/" className="relative flex items-center gap-3 transition hover:opacity-80">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 text-white ring-1 ring-inset ring-white/20"><Boxes size={22} /></span>
          <span>
            <span className="block text-xl font-semibold text-white">KubeForge</span>
            <span className="block text-[10px] uppercase tracking-[0.18em] text-platinum-300">Infrastructure studio</span>
          </span>
        </Link>
        <div className="relative">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-platinum-100 ring-1 ring-inset ring-white/15"><Sparkles size={12} /> Built for operators</span>
          <h2 className="mt-4 text-3xl font-semibold leading-tight text-white">Set up clusters, domains and software.<br />Automatically. Verified.</h2>
          <ul className="mt-8 space-y-3">
            {Object.entries(TYPE_META).map(([key, m]) => (
              <li key={key} className="flex items-start gap-3 rounded-xl bg-white/10 p-3.5 ring-1 ring-inset ring-white/10">
                <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${m.tile}`}><m.icon size={16} /></span>
                <span><span className="block text-sm font-medium text-white">{m.label}</span><span className="block text-xs text-platinum-200">{m.blurb}</span></span>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative flex items-center gap-1.5 text-xs text-platinum-300"><ShieldCheck size={13} /> Vault credentials are encrypted and only decrypted while a workflow runs.</p>
      </aside>
      <main className="flex items-center justify-center bg-gradient-to-br from-platinum-50 via-white to-lavender-50 px-6 py-12">
        <div className="w-full max-w-sm">
          <Link to="/" className="mb-8 flex items-center gap-2.5 transition hover:opacity-80 lg:hidden">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-mocha-600 text-white"><Boxes size={18} /></span>
            <span className="text-lg font-semibold text-mocha-800">KubeForge</span>
          </Link>
          <div className="kf-card p-6 sm:p-7">
            <h1 className="text-2xl font-semibold text-mocha-900">{title}</h1>
            <p className="mt-1 text-sm text-platinum-600">{subtitle}</p>
            <div className="mt-6">{children}</div>
          </div>
          <p className="mt-6 text-center text-sm text-platinum-600">{footer}</p>
        </div>
      </main>
    </div>
  );
}

const Err = ({ children }: any) => (children ? <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">{children}</div> : null);

export function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ email: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  useEffect(() => { api.authConfig().then((c) => setOpen(c.registrationOpen)).catch(() => {}); }, []);

  async function submit(e: any) {
    e.preventDefault();
    setBusy(true); setError('');
    try { await login(form.email, form.password); navigate('/', { replace: true }); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  return (
    <Shell title="Welcome back" subtitle="Sign in to manage your projects." footer={open ? <>New to KubeForge? <Link to="/register" className="font-medium text-mocha-700 hover:underline">Create an account</Link></> : null}>
      <form onSubmit={submit}>
        <Err>{error}</Err>
        <label className="kf-label" htmlFor="email">Email</label>
        <input id="email" type="email" autoComplete="email" required autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="kf-input" />
        <label className="kf-label mt-4" htmlFor="password">Password</label>
        <input id="password" type="password" autoComplete="current-password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className="kf-input" />
        <button type="submit" disabled={busy} className="kf-btn-primary mt-6 w-full py-2.5">{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <GoogleSignIn />
    </Shell>
  );
}

export function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: any) {
    e.preventDefault();
    if (form.password !== form.confirm) { setError('The two passwords do not match'); return; }
    setBusy(true); setError('');
    try { await register(form.name, form.email, form.password); navigate('/', { replace: true }); } catch (err) { setError([err.message, ...(err.details || [])].join(' — ')); } finally { setBusy(false); }
  }
  const set = (k: any) => (e: any) => setForm({ ...form, [k]: e.target.value });

  return (
    <Shell title="Create your account" subtitle="Your projects and vault credentials stay private to you." footer={<><Link to="/register-company" className="font-medium text-mocha-700 hover:underline">Create a company workspace</Link> · {/* or personal */}Already registered? <Link to="/login" className="font-medium text-mocha-700 hover:underline">Sign in</Link></>}>
      <form onSubmit={submit}>
        <Err>{error}</Err>
        <label className="kf-label" htmlFor="name">Name</label>
        <input id="name" required autoFocus autoComplete="name" value={form.name} onChange={set('name')} className="kf-input" />
        <label className="kf-label mt-4" htmlFor="email">Email</label>
        <input id="email" type="email" required autoComplete="email" value={form.email} onChange={set('email')} className="kf-input" />
        <label className="kf-label mt-4" htmlFor="password">Password</label>
        <input id="password" type="password" required minLength={8} autoComplete="new-password" value={form.password} onChange={set('password')} className="kf-input" />
        <p className="mt-1 text-xs text-platinum-500">At least 8 characters.</p>
        <label className="kf-label mt-4" htmlFor="confirm">Confirm password</label>
        <input id="confirm" type="password" required autoComplete="new-password" value={form.confirm} onChange={set('confirm')} className="kf-input" />
        <button type="submit" disabled={busy} className="kf-btn-primary mt-6 w-full py-2.5">{busy ? 'Creating account…' : 'Create account'}</button>
      </form>
      <GoogleSignIn />
    </Shell>
  );
}
