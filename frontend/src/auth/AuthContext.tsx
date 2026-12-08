import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api/client.js';
import type { AuthContextValue, User } from '../types.js';

const AuthCtx = createContext<AuthContextValue | null>(null);

/** user: undefined while we ask the server, null when signed out, User when signed in. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    api.me().then((d) => setUser(d.user as User)).catch(() => setUser(null));
    const onExpired = () => setUser(null);
    window.addEventListener('kf:unauthorized', onExpired);
    return () => window.removeEventListener('kf:unauthorized', onExpired);
  }, []);

  const login = useCallback(async (email: string, password: string) => { const d = await api.login(email, password); setUser(d.user as User); }, []);
  const register = useCallback(async (name: string, email: string, password: string) => { const d = await api.register(name, email, password); setUser(d.user as User); }, []);
  const registerCompany = useCallback(async (name: string, email: string, password: string, companyName: string) => { const d = await api.registerCompany(name, email, password, companyName); setUser(d.user as User); return d; }, []);
  const googleSignIn = useCallback(async (credential: string, password?: string) => { const d = await api.googleSignIn(credential, password); setUser(d.user as User); }, []);
  const logout = useCallback(async () => { try { await api.logout(); } finally { setUser(null); } }, []);

  const listTeamInvitations = useCallback(async () => { const d = await api.listTeamInvitations(); return d.invitations; }, []);
  const inviteTeamMember = useCallback(async (email: string, role: string) => { const d = await api.inviteTeamMember(email, role); return d; }, []);
  const revokeTeamInvitation = useCallback(async (id: string) => { const d = await api.revokeTeamInvitation(id); return d; }, []);
  const acceptInvitation = useCallback(async (token: string, name?: string, password?: string) => { const d = await api.acceptInvitation(token, name, password); if (d?.user) setUser(d.user as User); return d; }, []);
  const teamMembers = useCallback(async () => { const d = await api.teamMembers(); return d.members; }, []);

  const value = useMemo<AuthContextValue>(() => ({ user, login, register, registerCompany, googleSignIn, logout, listTeamInvitations, inviteTeamMember, revokeTeamInvitation, acceptInvitation, teamMembers }), [user, login, register, registerCompany, googleSignIn, logout]);
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
