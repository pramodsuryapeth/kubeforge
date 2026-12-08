import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import type { AuthContextValue } from '../types.js';

interface GoogleAccountsId {
  initialize: (options: { client_id: string; callback: (response: { credential: string }) => void }) => void;
  renderButton: (parent: HTMLElement, options: Record<string, string | number>) => void;
}

interface GoogleGlobal {
  accounts?: { id?: GoogleAccountsId };
}

interface AuthConfig {
  googleEnabled?: boolean;
  googleClientId?: string;
}

declare global {
  interface Window { google?: GoogleGlobal }
}

/** Load the official GIS script once, directly from Google (never self-hosted). */
let gisLoad: Promise<void> | null = null;
function loadGIS() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gisLoad) {
    gisLoad = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => (window.google?.accounts?.id ? resolve() : reject(new Error('Google sign-in is unavailable')));
      script.onerror = () => { gisLoad = null; reject(new Error('Could not load Google sign-in')); };
      document.head.appendChild(script);
    });
  }
  return gisLoad;
}

/**
 * Official "Sign in with Google" button. Renders only when the backend has a
 * GOOGLE_CLIENT_ID configured; the ID token is verified server side before a
 * KubeForge session is issued.
 */
export function GoogleSignIn() {
  const { googleSignIn } = useAuth() as AuthContextValue;
  const navigate = useNavigate();
  const buttonRef = useRef<HTMLDivElement>(null);
  const credentialRef = useRef<string | null>(null);
  const signInRef = useRef<(credential: string, password?: string) => Promise<void>>(async () => {});
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [linkEmail, setLinkEmail] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.authConfig().then((c: AuthConfig) => { if (alive) setConfig(c); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  async function signIn(credential: string, password?: string) {
    setBusy(true);
    setError('');
    try {
      await googleSignIn(credential, password);
      navigate('/', { replace: true });
    } catch (err: unknown) {
      const e = err as { code?: string; email?: string; message?: string };
      if (e.code === 'LINK_REQUIRED') {
        credentialRef.current = credential;
        setLinkEmail(e.email || '');
        return;
      }
      setError(e.message || 'Google sign-in failed');
    } finally {
      setBusy(false);
    }
  }
  signInRef.current = signIn;

  useEffect(() => {
    const clientId = config?.googleClientId;
    if (!config?.googleEnabled || !clientId || !buttonRef.current) return;
    let cancelled = false;
    loadGIS().then(() => {
      const google = window.google;
      const button = buttonRef.current;
      if (cancelled || !google?.accounts?.id || !button) return;
      button.innerHTML = '';
      google.accounts.id.initialize({
        client_id: clientId,
        callback: (response: { credential: string }) => { void signInRef.current(response.credential); },
      });
      google.accounts.id.renderButton(button, {
        theme: 'outline',
        size: 'large',
        shape: 'rectangular',
        text: 'signin_with',
        width: 320,
      });
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Google sign-in is unavailable');
    });
    return () => { cancelled = true; };
  }, [config]);

  if (!config) return null;

  // We always render the Google-authentication section. The OFFICIAL GIS button
  // (rendered into buttonRef) only appears when the backend has a client ID;
  // otherwise we show a clearly disabled placeholder, never a broken button.
  if (!config.googleEnabled) {
    return (
      <>
        <div className="my-5 flex items-center gap-3">
          <span className="h-px flex-1 bg-platinum-200" />
          <span className="text-xs uppercase tracking-wide text-platinum-500">or</span>
          <span className="h-px flex-1 bg-platinum-200" />
        </div>
        <button type="button" disabled title="Google sign-in is not configured on this server" className="kf-btn-ghost w-full cursor-not-allowed py-2.5 opacity-60">
          Sign in with Google
        </button>
        <p className="mt-2 text-center text-xs text-platinum-500">
          Google sign-in isn’t configured. Create a Google OAuth Web application client ID and set <code className="rounded bg-platinum-100 px-1">GOOGLE_CLIENT_ID</code>.
        </p>
      </>
    );
  }

  return (
    <>
      <div className="my-5 flex items-center gap-3">
        <span className="h-px flex-1 bg-platinum-200" />
        <span className="text-xs uppercase tracking-wide text-platinum-500">or</span>
        <span className="h-px flex-1 bg-platinum-200" />
      </div>
      <div className="flex justify-center" ref={buttonRef} />
      {error ? <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">{error}</div> : null}
      {linkEmail ? (
        <form
          className="mt-4 rounded-lg border border-platinum-200 bg-platinum-50 p-3.5"
          onSubmit={(e) => { e.preventDefault(); if (credentialRef.current) void signIn(credentialRef.current, password); }}
        >
          <p className="text-sm text-mocha-800">
            An account for <strong>{linkEmail}</strong> already exists. Enter its password once to link your Google account.
          </p>
          <label className="kf-label mt-3" htmlFor="google-link-password">Existing password</label>
          <input id="google-link-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="kf-input" />
          <div className="mt-3 flex gap-2">
            <button type="submit" disabled={busy} className="kf-btn-primary flex-1 py-2">{busy ? 'Linking…' : 'Link and sign in'}</button>
            <button type="button" onClick={() => { setLinkEmail(null); setPassword(''); setError(''); }} className="kf-btn-ghost px-3 py-2">Cancel</button>
          </div>
        </form>
      ) : null}
    </>
  );
}
