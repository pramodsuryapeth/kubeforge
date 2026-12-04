import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';

/** Load the official GIS script once, directly from Google (never self-hosted). */
let gisLoad: Promise<void> | null = null;
function loadGIS() {
  const w: any = window;
  if (w.google?.accounts?.id) return Promise.resolve();
  if (!gisLoad) {
    gisLoad = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => (w.google?.accounts?.id ? resolve() : reject(new Error('Google sign-in is unavailable')));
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
  const { googleSignIn }: any = useAuth();
  const navigate = useNavigate();
  const buttonRef = useRef<HTMLDivElement>(null);
  const credentialRef = useRef<string | null>(null);
  const signInRef = useRef<(credential: string, password?: string) => Promise<void>>(async () => {});
  const [config, setConfig] = useState<any>(null);
  const [linkEmail, setLinkEmail] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.authConfig().then((c: any) => { if (alive) setConfig(c); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  async function signIn(credential: string, password?: string) {
    setBusy(true);
    setError('');
    try {
      await googleSignIn(credential, password);
      navigate('/', { replace: true });
    } catch (err: any) {
      if (err.code === 'LINK_REQUIRED') {
        credentialRef.current = credential;
        setLinkEmail(err.email || '');
        return;
      }
      setError(err.message || 'Google sign-in failed');
    } finally {
      setBusy(false);
    }
  }
  signInRef.current = signIn;

  useEffect(() => {
    if (!config?.googleEnabled || !config.googleClientId || !buttonRef.current) return;
    let cancelled = false;
    loadGIS().then(() => {
      const google: any = (window as any).google;
      if (cancelled || !google?.accounts?.id || !buttonRef.current) return;
      buttonRef.current.innerHTML = '';
      google.accounts.id.initialize({
        client_id: config.googleClientId,
        callback: (response: any) => { void signInRef.current(response.credential); },
      });
      google.accounts.id.renderButton(buttonRef.current, {
        theme: 'outline',
        size: 'large',
        shape: 'rectangular',
        text: 'signin_with',
        width: 320,
      });
    }).catch((err: any) => { if (!cancelled) setError(err.message || 'Google sign-in is unavailable'); });
    return () => { cancelled = true; };
  }, [config]);

  if (!config?.googleEnabled) return null;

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
