import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Building2, Users, Settings, AlertCircle, Check } from 'lucide-react';

interface OrganizationDetails {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt?: string;
}

interface Membership {
  tenantId: string;
  tenantName: string;
  slug: string;
  role: string;
  status: string;
}

export default function Organization() {
  const { user } = useAuth();
  const [org, setOrg] = useState<OrganizationDetails | null>(null);
  const [myRole, setMyRole] = useState('');
  const [members, setMembers] = useState<number | null>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [form, setForm] = useState({ name: '' });
  const [saving, setSaving] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(true);

  const isAdmin = user?.role === 'admin';
  const currentTenantId = user?.tenantId ? String(user.tenantId) : '';

  async function load() {
    setError('');
    try {
      const orgResp = await api.organizationInfo().catch(() => null);
      if (orgResp?.organization) {
        setOrg(orgResp.organization as OrganizationDetails);
        setMyRole(orgResp.myRole || '');
        setForm({ name: orgResp.organization.name });
      }
      try { const m = await api.teamMembers(); setMembers((m.members || []).length); } catch { setMembers(null); }
      try { const mem = await api.memberships(); setMemberships((mem.memberships || []) as Membership[]); } catch { setMemberships([]); }
    } catch (e) { const err = e as { message?: string }; setError(err.message || 'Failed to load organization'); }
    finally { setLoading(false); }
  }

  useEffect(() => { if (user) void load(); }, [user]);

  async function saveName(e: React.FormEvent) {
    e.preventDefault(); setError(''); setMsg(''); setSaving('name');
    try { await api.updateOrganization({ name: form.name }); setMsg('Organization updated.'); await load(); }
    catch (e) { const err = e as { message?: string }; setError(err.message || 'Update failed'); }
    finally { setSaving(''); }
  }

  async function switchTenant(tenantId: string) {
    setError(''); setMsg(''); setSaving('switch');
    try { await api.switchTenant(tenantId); setMsg('Switched organization. Reloading…'); window.location.reload(); }
    catch (e) { const err = e as { message?: string }; setError(err.message || 'Could not switch organization'); setSaving(''); }
  }

  if (!user) return null;

  return (
    <div className="w-full space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-platinum-900">Organization</h1>
          <p className="text-sm text-platinum-600">Manage your organization workspace, team, and settings.</p>
        </div>
      </div>

      {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700" role="alert"><AlertCircle size={14} className="inline mr-1" />{error}</div>}
      {msg && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800" role="status"><Check size={14} className="inline mr-1" />{msg}</div>}

      {loading ? <p className="text-sm text-platinum-500">Loading…</p> : !org ? (
        <div className="kf-card p-4 text-sm text-platinum-600">
          No organization found. <Link to="/" className="text-mocha-700 underline">Go to projects</Link> or create a company workspace.
        </div>
      ) : (
        <>
          {/* Organization details + dashboard */}
          <section className="kf-card p-4 space-y-3">
            <h2 className="font-semibold text-platinum-900 flex items-center gap-2"><Building2 size={16} /> Organization details</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-platinum-200 p-3">
                <p className="text-[10px] uppercase tracking-wide text-platinum-500">Organization</p>
                <p className="text-sm font-medium text-platinum-900 truncate">{org.name}</p>
              </div>
              <div className="rounded-lg border border-platinum-200 p-3">
                <p className="text-[10px] uppercase tracking-wide text-platinum-500">Your role</p>
                <p className="text-sm font-medium text-platinum-900">{myRole || 'viewer'}</p>
              </div>
              <div className="rounded-lg border border-platinum-200 p-3">
                <p className="text-[10px] uppercase tracking-wide text-platinum-500">Members</p>
                <p className="text-sm font-medium text-platinum-900">{members ?? '—'}</p>
              </div>
            </div>
            <p className="text-xs text-platinum-500">
              Slug: <code>{org.slug}</code> · Status: {org.status}
              {org.createdAt ? ` · Created ${new Date(org.createdAt).toLocaleDateString()}` : ''}
            </p>
          </section>

          {/* Organization settings */}
          {isAdmin ? (
            <section className="kf-card p-4 space-y-3">
              <h2 className="font-semibold text-platinum-900 flex items-center gap-2"><Settings size={16} /> Organization settings</h2>
              <form onSubmit={saveName} className="flex flex-wrap items-end gap-3">
                <div className="flex-1 min-w-[12rem]">
                  <label className="kf-label" htmlFor="org-name">Organization name</label>
                  <input id="org-name" value={form.name} onChange={(e) => setForm({ name: e.target.value })} className="kf-input" maxLength={100} required />
                </div>
                <button type="submit" disabled={saving === 'name'} className="kf-btn-primary py-2">{saving === 'name' ? 'Saving…' : 'Save'}</button>
              </form>
              <p className="text-xs text-platinum-500">
                Tenant-level AI configuration is in <Link to="/settings" className="underline">AI settings</Link>. Team membership is in <Link to="/team" className="underline">Team</Link>.
              </p>
            </section>
          ) : (
            <section className="kf-card p-4 text-sm text-platinum-600">
              Only Tenant Admins can change organization settings. <Link to="/team" className="underline">View team</Link>.
            </section>
          )}

          {/* Quick links */}
          <section className="kf-card p-4">
            <h2 className="font-semibold text-platinum-900 mb-3">Organization dashboard</h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Link to="/team" className="kf-card p-3 hover:bg-platinum-50"><p className="text-sm font-medium flex items-center gap-2"><Users size={14} /> Team</p><p className="text-xs text-platinum-500">Members & invitations</p></Link>
              <Link to="/settings" className="kf-card p-3 hover:bg-platinum-50"><p className="text-sm font-medium flex items-center gap-2"><Settings size={14} /> AI settings</p><p className="text-xs text-platinum-500">Tenant configuration</p></Link>
              <Link to="/" className="kf-card p-3 hover:bg-platinum-50"><p className="text-sm font-medium">Projects</p><p className="text-xs text-platinum-500">Infrastructure workspaces</p></Link>
            </div>
          </section>

          {/* Tenant switcher */}
          {memberships.length > 0 && (
            <section className="kf-card p-4">
              <h2 className="font-semibold text-platinum-900 mb-3">Switch organization</h2>
              <ul className="space-y-2">
                {memberships.map((m) => (
                  <li key={m.tenantId} className="flex items-center justify-between gap-3 rounded-lg border border-platinum-200 p-3">
                    <div>
                      <p className="text-sm font-medium text-platinum-900">{m.tenantName}</p>
                      <p className="text-xs text-platinum-500">{m.role} · {m.status}</p>
                    </div>
                    <button
                      className={m.tenantId === currentTenantId ? 'kf-btn-ghost px-3 py-1.5 text-xs' : 'kf-btn-primary px-3 py-1.5 text-xs'}
                      onClick={() => switchTenant(m.tenantId)}
                      disabled={m.tenantId === currentTenantId || saving === 'switch'}
                    >
                      {m.tenantId === currentTenantId ? 'Active' : 'Switch'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}