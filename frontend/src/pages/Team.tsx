import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Users, Mail, AlertCircle, Check, Copy } from 'lucide-react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type TenantRole = 'admin' | 'operator' | 'approver' | 'reviewer' | 'viewer';
type MembershipStatus = 'active' | 'invited' | 'deactivated';

interface TeamMember {
  userId: string;
  name: string;
  email: string;
  role: TenantRole;
  status: MembershipStatus;
  joinedAt: string;
}

interface TeamInvitation {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  createdAt: string;
}

type Confirming =
  | { kind: 'deactivate'; member: TeamMember }
  | { kind: 'reactivate'; member: TeamMember }
  | { kind: 'remove'; member: TeamMember }
  | { kind: 'roleChange'; member: TeamMember; newRole: TenantRole }
  | { kind: 'revokeInvitation'; invitation: TeamInvitation }
  | { kind: 'resendInvitation'; invitation: TeamInvitation }
  | null;

const ROLES: { value: TenantRole; label: string }[] = [
  { value: 'viewer', label: 'Viewer' },
  { value: 'reviewer', label: 'Reviewer' },
  { value: 'approver', label: 'Approver' },
  { value: 'operator', label: 'Operator' },
  { value: 'admin', label: 'Admin' },
];

const roleLabel = (role: string) => ROLES.find((r) => r.value === role)?.label || role;

function fullInvitationUrl(link: string): string {
  if (!link) return '';
  return new URL(link, window.location.origin).toString();
}

function ConfirmDialog({
  message, onConfirm, onCancel, busy, danger,
}: { message: string; onConfirm: () => void; onCancel: () => void; busy: boolean; danger?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true">
      <div className="kf-card max-w-sm w-full p-6 space-y-4">
        <p className="text-sm text-platinum-800">{message}</p>
        <div className="flex gap-2 justify-end">
          <button className="kf-btn-ghost px-3 py-2" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className={danger ? 'kf-btn-primary px-3 py-2 bg-red-600' : 'kf-btn-primary px-3 py-2'} onClick={onConfirm} disabled={busy}>
            {busy ? 'Working…' : 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Team() {
  const { user } = useAuth();
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invitations, setInvitations] = useState<TeamInvitation[]>([]);
  const [form, setForm] = useState<{ email: string; role: TenantRole }>({ email: '', role: 'viewer' });
  const [saving, setSaving] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [invitationLink, setInvitationLink] = useState('');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ id: string; role: TenantRole } | null>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);

  const isAdmin = user?.role === 'admin';
  const myUserId = user?.id ? String(user.id) : '';

  async function loadTeam() {
    setError('');
    try {
      const [m, i] = await Promise.all([api.teamMembers(), api.listTeamInvitations().catch(() => ({ invitations: [] }))]);
      setMembers((m.members || []) as TeamMember[]);
      setInvitations((i.invitations || []) as TeamInvitation[]);
    } catch (e) {
      const err = e as { message?: string };
      setError(err.message || 'Failed to load team data');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    ;(async () => { if (!cancelled) await loadTeam(); })();
    return () => { cancelled = true; };
  }, [user]);

  async function run(key: string, fn: () => Promise<unknown>, okMsg: string) {
    setError(''); setMsg(''); setSaving(key);
    try { await fn(); setMsg(okMsg); await loadTeam(); }
    catch (e) { const err = e as { message?: string }; setError(err.message || 'Action failed'); }
    finally { setSaving(''); }
  }

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setMsg(''); setSaving('invite');
    try {
      const result = await api.inviteTeamMember(form.email, form.role) as { acceptLink?: string; emailSent?: boolean; emailError?: string };
      setForm({ email: '', role: 'viewer' });
      setSaving('');
      setInvitationLink(fullInvitationUrl(result.acceptLink || ''));
      if (result.emailSent) setMsg('Invitation sent. You can also copy the secure link.');
      else if (result.emailError) setMsg(`Invitation created but email was not sent: ${result.emailError} Copy the secure link to share it.`);
      else setMsg('Invitation created. Copy the secure link to share it.');
      await loadTeam();
    } catch (e) { const err = e as { message?: string }; setError(err.message || 'Failed to send invitation'); setSaving(''); }
  }

  async function copyInvitationLink() {
    if (!invitationLink) return;
    setError('');
    try { await navigator.clipboard.writeText(invitationLink); setMsg('Invitation link copied.'); }
    catch { setError('Could not copy automatically. Select the invitation link field and copy it manually.'); }
  }

  async function handleEditRole(memberId: string, newRole: TenantRole) {
    await run('edit', () => api.updateTeamMemberRole(memberId, newRole), 'Member role updated.');
    setEditing(null);
  }

  async function handleDeactivate(member: TeamMember) { await run('deactivate', () => api.deactivateTeamMember(member.userId), 'Member deactivated.'); }
  async function handleReactivate(member: TeamMember) { await run('reactivate', () => api.reactivateTeamMember(member.userId), 'Member reactivated.'); }
  async function handleRevokeInvitation(invitation: TeamInvitation) {
    await run('revoke', () => api.revokeTeamInvitation(invitation.id), 'Invitation revoked.');
    setInvitationLink('');
  }
  async function handleResendInvitation(invitation: TeamInvitation) {
    setError(''); setMsg(''); setSaving('resend');
    try {
      const result = await api.resendTeamInvitation(invitation.id) as { acceptLink?: string; emailSent?: boolean; emailError?: string };
      setInvitationLink(fullInvitationUrl(result.acceptLink || ''));
      if (result.emailSent) setMsg('Invitation resent. Previous link is invalid; new link + email sent. You can copy the new link.');
      else if (result.emailError) setMsg(`Invitation link renewed but email was not sent: ${result.emailError} Copy the new secure link to share it. Previous link no longer works.`);
      else setMsg('Invitation link renewed. Copy the new secure link. Previous link no longer works.');
      await loadTeam();
    } catch (e) { const err = e as { message?: string }; setError(err.message || 'Failed to resend invitation'); }
    finally { setSaving(''); }
  }

  async function handleConfirmed() {
    if (!confirming) return;
    const kind = confirming.kind;
    if (kind === 'deactivate') { await handleDeactivate(confirming.member); }
    else if (kind === 'reactivate') { await handleReactivate(confirming.member); }
    else if (kind === 'remove') { await handleDeactivate(confirming.member); }
    else if (kind === 'roleChange') { await handleEditRole(confirming.member.userId, confirming.newRole); }
    else if (kind === 'revokeInvitation') { await handleRevokeInvitation(confirming.invitation); }
    else if (kind === 'resendInvitation') { await handleResendInvitation(confirming.invitation); }
    setConfirming(null);
  }

  if (!user) return null;

  return (
    <div className="w-full space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-platinum-900">Team</h1>
          <p className="text-sm text-platinum-600">Manage your organization's members, invitations, and roles.</p>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700 flex items-start gap-2" role="alert">
          <AlertCircle size={16} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      )}
      {msg && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800 flex items-start gap-2" role="status">
          <Check size={16} className="mt-0.5 shrink-0" /> <span>{msg}</span>
        </div>
      )}

      {/* Invite form */}
      {isAdmin && (
        <section className="kf-card p-4 space-y-3">
          <h2 className="font-semibold text-platinum-900 flex items-center gap-2"><Mail size={16} /> Invite team member</h2>
          <form onSubmit={handleInvite} className="grid gap-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
            <input
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              autoComplete="email"
              className="kf-input"
              placeholder="Enter email address"
              required
              aria-label="Invite email address"
            />
            <select
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value as TenantRole })}
              className="kf-input"
              aria-label="Assigned role"
            >
              {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
            <button type="submit" disabled={saving === 'invite' || !form.email} className="kf-btn-primary py-2">
              {saving === 'invite' ? 'Sending…' : 'Send invitation'}
            </button>
          </form>

          {invitationLink && (
            <div className="rounded-lg border border-lavender-200 bg-lavender-50 px-3.5 py-3 space-y-2" role="region" aria-label="Secure invitation link">
              <p className="text-sm font-medium text-platinum-900">Secure invitation link</p>
              <p className="text-xs text-platinum-600">
                Email may not have been sent. Share this one-time, expiring link with the invited recipient through a trusted channel.
                {msg.includes('renewed') ? ' The previous link no longer works.' : ''}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="Copyable invitation link"
                  className="kf-input min-w-[16rem] flex-1"
                  readOnly
                  value={invitationLink}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button type="button" className="kf-btn-primary px-3 py-2" onClick={copyInvitationLink} disabled={saving !== ''}>
                  <Copy size={14} /> Copy invitation link
                </button>
                <button type="button" className="kf-btn-ghost px-3 py-2" onClick={() => setInvitationLink('')} disabled={saving !== ''}>
                  Hide
                </button>
              </div>
              <p className="text-xs text-platinum-500">Only the hash is stored server-side; share the raw link only with the intended recipient. Do not paste it into logs.</p>
            </div>
          )}
        </section>
      )}

      {/* Pending invitations */}
      {isAdmin && (
        <section className="kf-card p-4">
          <h2 className="font-semibold text-platinum-900 mb-3">Pending invitations</h2>
          {invitations.length === 0 ? (
            <p className="text-sm text-platinum-500">No pending invitations. Invite someone above.</p>
          ) : (
            <ul className="divide-y divide-platinum-100">
              {invitations.map((inv) => (
                <li key={inv.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm text-platinum-900 truncate">{inv.email}</p>
                    <p className="text-xs text-platinum-500">
                      {roleLabel(inv.role)} · expires {new Date(inv.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button className="kf-btn-ghost px-3 py-1.5 text-xs" onClick={() => setConfirming({ kind: 'resendInvitation', invitation: inv })} disabled={saving !== ''}>
                      Resend
                    </button>
                    <button className="kf-btn-ghost px-3 py-1.5 text-xs text-red-600" onClick={() => setConfirming({ kind: 'revokeInvitation', invitation: inv })} disabled={saving !== ''}>
                      Revoke
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* Members */}
      <section className="kf-card p-4">
        <h2 className="font-semibold text-platinum-900 mb-3 flex items-center gap-2"><Users size={16} /> Members</h2>
        {loading ? (
          <p className="text-sm text-platinum-500">Loading…</p>
        ) : members.length === 0 ? (
          <p className="text-sm text-platinum-500">No team members yet.</p>
        ) : (
          <ul className="divide-y divide-platinum-100">
            {members.map((m) => {
              const isSelf = myUserId && String(m.userId) === myUserId;
              return (
                <li key={m.userId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-platinum-100 text-xs font-semibold text-platinum-700">
                      {(m.name || m.email || '?').slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-platinum-900 truncate">{m.name || m.email || 'Unknown'} {isSelf ? <span className="text-xs text-platinum-400">(you)</span> : null}</p>
                      <p className="text-xs text-platinum-500 truncate">{m.email}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {/* Role select for admins on active members */}
                    {isAdmin ? (
                      <select
                        value={m.role}
                        onChange={(e) => {
                          const newRole = e.target.value as TenantRole;
                          if (newRole !== m.role) setConfirming({ kind: 'roleChange', member: m, newRole });
                        }}
                        className="kf-input kf-input-sm max-w-[10rem]"
                        aria-label={`Role for ${m.name || m.email}`}
                        disabled={m.status !== 'active' || saving !== ''}
                      >
                        {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                      </select>
                    ) : (
                      <span className="text-xs uppercase tracking-wide text-platinum-500">{m.role}</span>
                    )}
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                      m.status === 'active' ? 'bg-emerald-100 text-emerald-700'
                        : m.status === 'invited' ? 'bg-amber-100 text-amber-700'
                          : 'bg-platinum-200 text-platinum-600'
                    }`}>
                      {m.status}
                    </span>
                    {isAdmin && (
                      m.status === 'active' ? (
                        <button
                          className="kf-btn-ghost px-3 py-1.5 text-xs text-red-600"
                          onClick={() => setConfirming({ kind: 'deactivate', member: m })}
                          disabled={saving !== ''}
                        >
                          Deactivate
                        </button>
                      ) : m.status === 'deactivated' ? (
                        <button className="kf-btn-ghost px-3 py-1.5 text-xs" onClick={() => setConfirming({ kind: 'reactivate', member: m })} disabled={saving !== ''}>
                          Reactivate
                        </button>
                      ) : null
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Confirmation dialog */}
      {confirming && (
        <ConfirmDialog
          message={
            confirming.kind === 'deactivate' ? `Deactivate ${confirming.member.name || confirming.member.email}? They will lose access to this organization.`
              : confirming.kind === 'reactivate' ? `Reactivate ${confirming.member.name || confirming.member.email}?`
                : confirming.kind === 'remove' ? `Remove ${confirming.member.name || confirming.member.email} from this organization?`
                  : confirming.kind === 'roleChange' ? `Change ${confirming.member.name || confirming.member.email}'s role to ${roleLabel(confirming.newRole)}?`
                    : confirming.kind === 'revokeInvitation' ? `Revoke the pending invitation for ${confirming.invitation.email}?`
                      : confirming.kind === 'resendInvitation' ? `Resend invitation to ${confirming.invitation.email}? The previous link will no longer work.`
                        : 'Confirm action?'
          }
          onConfirm={() => { void handleConfirmed(); }}
          onCancel={() => setConfirming(null)}
          busy={saving !== ''}
          danger={confirming.kind === 'deactivate' || confirming.kind === 'remove' || confirming.kind === 'revokeInvitation'}
        />
      )}
    </div>
  );
}