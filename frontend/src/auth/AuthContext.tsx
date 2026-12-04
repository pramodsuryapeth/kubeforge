import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';

const AuthCtx = createContext(null);

/** user: undefined while we ask the server, null when signed out, { id, name, email } when signed in. */
export function AuthProvider({ children }: any) {
  const [user, setUser] = useState(undefined);

  useEffect(() => {
    api.me().then((d) => setUser(d.user)).catch(() => setUser(null));
    const onExpired = () => setUser(null);
    window.addEventListener('kf:unauthorized', onExpired);
    return () => window.removeEventListener('kf:unauthorized', onExpired);
  }, []);

  const login = useCallback(async (email: any, password: any) => { const d = await api.login(email, password); setUser(d.user); }, []);
  const register = useCallback(async (name: any, email: any, password: any) => { const d = await api.register(name, email, password); setUser(d.user); }, []);
  const googleSignIn = useCallback(async (credential: any, password?: any) => { const d = await api.googleSignIn(credential, password); setUser(d.user); }, []);
  const logout = useCallback(async () => { try { await api.logout(); } finally { setUser(null); } }, []);

  const value = useMemo(() => ({ user, login, register, googleSignIn, logout }), [user, login, register, googleSignIn, logout]);
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export const useAuth = () => useContext(AuthCtx);
