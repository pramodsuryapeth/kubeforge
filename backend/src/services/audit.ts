import AuditEvent from '../models/AuditEvent.ts';
function safeTarget(value: any) {
  if (value == null) return {};
  if (typeof value === 'string') return { value: value.slice(0, 500) };
  if (typeof value !== 'object') return { value };
  const out: any = {};
  for (const key of ['id','name','type','action','project','host','vmName','reason','role','status']) if (value[key] != null) out[key] = String(value[key]).slice(0, 500);
  return out;
}
export async function recordAudit(event: { actor?: any; action: string; target?: any; result?: string; status?: number; requestId?: string; tenantId?: string }) {
  try {
    const user = event.actor || {};
    const tenantId = String(event.tenantId || user.tenantId || user.organizationId || user.id || user._id || '').slice(0, 120);
    await AuditEvent.create({ actor: { id: String(user.id || user._id || '').slice(0,80), name: String(user.name || '').slice(0,80), email: String(user.email || '').slice(0,120), role: String(user.role || 'viewer').slice(0,40) }, action: String(event.action).slice(0,120), tenantId, target: safeTarget(event.target), result: event.result || 'ok', status: event.status || 200, requestId: String(event.requestId || '').slice(0,80) });
  } catch (err) { if (String(process.env.AUDIT_REQUIRED || '').toLowerCase() === 'true') throw new Error('Audit append failed'); }
}
export default { recordAudit };
