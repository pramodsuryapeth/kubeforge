import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Boxes, AlertCircle } from 'lucide-react';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import type { ApiError } from '../types.js';

/**
 * Invitation acceptance page reached via secure email link:
 *   /accept-invitation?token=<secure-token>
 *
 * Handles existing user (password link) + new user (name + password creation),
 * expired/revoked/reused tokens, wrong recipient, server errors. Backend
 * verifies token + expiry + single-use + recipient + tenant + server role.
 */
export function AcceptInvitation() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, acceptInvitation, logout } = useAuth();

  const token = new URLSearchParams(location.search).get('token') || '';
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [linkRequired, setLinkRequired] = useState(false);
  const [linkEmail, setLinkEmail] = useState('');
  const [mode, setMode] = useState<'checking' | 'accept' | 'password' | 'done'>('checking');
  const [existingAccount, setExistingAccount] = useState(false);

  // Validate token shape + decide which form to show.
  useEffect(() => {
    if (!token) { setError('This invitation link is missing a token. Ask your team admin to resend.'); setMode('accept'); return; }
    // We can't verify expiry client-side without querying; show form. Server validates.
    setMode('accept');
  }, [token]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (password && password.length < 8) { setError('Password must be at least 8 characters'); return; }
    if (password && confirm && password !== confirm) { setError('The two passwords do not match'); return; }

    setBusy(true);
    try {
      // If not linking existing account, send name + password for new user creation.
      const sendName = !linkRequired && !user ? (name || undefined) : undefined;
      const sendPassword = password || undefined;
      const fn = acceptInvitation || ((t: string, n?: string, p?: string) => api.acceptInvitation(t, n, p));
      await fn(token, sendName, sendPassword);
      setMode('done');
      navigate('/', { replace: true });
    } catch (err) {
      const e2 = err as ApiError;
      if (e2.code === 'LINK_REQUIRED') {
        // Existing account for invited email; require that account's password to link.
        setLinkRequired(true);
        setLinkEmail(e2.email || '');
        setMode('password');
        setError('An account for this email already exists. Enter its password to link your invitation.');
      } else {
        setError(e2.message || 'Could not accept invitation');
      }
    } finally { setBusy(false); }
  }

  if (mode === 'done') return null;

  return (
    <div className="grid min-h-screen place-items-center bg-gradient-to-br from-platinum-50 via-white to-lavender-50 px-6 py-12">
      <div className="w-full max-w-sm">
        <Link to="/" className="mb-8 flex items-center justify-center gap-2.5 transition hover:opacity-80">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-mocha-600 text-white"><Boxes size={18} /></span>
          <span className="text-lg font-semibold text-mocha-800">KubeForge</span>
        </Link>

        <div className="kf-card p-6 sm:p-7">
          <h1 className="text-2xl font-semibold text-mocha-900">Accept invitation</h1>
          <p className="mt-1 text-sm text-platinum-600">Join your team on KubeForge.</p>

          <form onSubmit={submit} className="mt-6">
            {error && (
              <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 flex items-start gap-2">
                <AlertCircle size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
              </div>
            )}

            {!token ? (
              <p className="text-sm text-platinum-600">This invitation link has no token. Please use the full link from your email or ask an admin to resend.</p>
            ) : user ? (
              // Signed-in user accepting; verify their account email matches server-side.
              <div className="space-y-4">
                <p className="text-sm text-platinum-600">
                  Signed in as <strong className="text-platinum-900">{user.email}</strong>. Accepting adds you to this organization if your email matches the invitation.
                </p>
                <button type="submit" disabled={busy} className="kf-btn-primary w-full py-2.5">{busy ? 'Accepting…' : 'Accept invitation'}</button>
              </div>
            ) : linkRequired ? (
              // Existing user linking; require password for the invited email account
              <div className="space-y-4">
                <p className="text-sm text-platinum-600">An account for <strong>{linkEmail}</strong> already exists. Enter its password once to link your invitation.</p>
                <label className="kf-label" htmlFor="inv-password">Password</label>
                <input id="inv-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="kf-input" />
                <button type="submit" disabled={busy} className="kf-btn-primary w-full py-2.5">{busy ? 'Linking…' : 'Link and accept'}</button>
                <button type="button" className="kf-btn-ghost w-full py-2" onClick={() => { setLinkRequired(false); setError(''); setPassword(''); }}>Back</button>
              </div>
            ) : (
              // New user accepting invitation; create verified account + membership.
              <div className="space-y-4">
                <label className="kf-label" htmlFor="inv-name">Full name</label>
                <input id="inv-name" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} className="kf-input" maxLength={80} />

                <label className="kf-label" htmlFor="inv-password-new">Password</label>
                <input id="inv-password-new" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} className="kf-input" />
                <p className="text-xs text-platinum-500">At least 8 characters.</p>

                <label className="kf-label" htmlFor="inv-confirm">Confirm password</label>
                <input id="inv-confirm" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} className="kf-input" />

                <button type="submit" disabled={busy} className="kf-btn-primary w-full py-2.5">{busy ? 'Creating account…' : 'Accept & create account'}</button>
              </div>
            )}

            {user && (
              <p className="mt-4 text-center text-xs text-platinum-500">
                Wrong account? <button type="button" className="underline" onClick={() => { void logout(); }}>Sign out</button>
              </p>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

export default AcceptInvitation;