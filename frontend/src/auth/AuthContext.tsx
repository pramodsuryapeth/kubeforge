import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';

export interface AuthUser { id?: string; name?: string; email?: string; role?: string; [key: string]: unknown; }

export interface AuthCtxValue {
  user: AuthUser | null | undefined;
  login: (email: any, password: any) => Promise<void>;
  register: (name: any, email: any, password: any) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthCtx = createContext<AuthCtxValue | null>(null);

/** user: undefined while we ask the server, null when signed out, { id, name, email } when signed in. */
export function AuthProvider({ children }: any) {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined);

  useEffect(() => {
    api.me().then((d: any) => setUser(d.user)).catch(() => setUser(null));
    const onExpired = () => setUser(null);
    window.addEventListener('kf:unauthorized', onExpired);
    return () => window.removeEventListener('kf:unauthorized', onExpired);
  }, []);

  const login = useCallback(async (email: any, password: any) => { const d: any = await api.login(email, password); setUser(d.user); }, []);
  const register = useCallback(async (name: any, email: any, password: any) => { const d: any = await api.register(name, email, password); setUser(d.user); }, []);
  const logout = useCallback(async () => { try { await api.logout(); } finally { setUser(null); } }, []);

  const value = useMemo(() => ({ user, login, register, logout }), [user, login, register, logout]);
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export const useAuth = (): AuthCtxValue => {
  const ctx = useContext(AuthCtx);
  return ctx ?? { user: undefined, login: async () => {}, register: async () => {}, logout: async () => {} };
};
