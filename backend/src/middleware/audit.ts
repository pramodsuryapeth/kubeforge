import { recordAudit } from '../services/audit.ts';
import { getTenantId } from '../services/tenant.ts';
const SAFE_READ_METHODS = new Set(['GET','HEAD','OPTIONS']);
export function auditMiddleware(req: any, res: any, next: any) {
  const action = `${req.method} ${req.originalUrl || req.url}`;
  res.on('finish', () => {
    const status = res.statusCode || 200;
    let tenantId = '';
    try { if (req.user) tenantId = getTenantId(req); } catch { tenantId = ''; }
    void recordAudit({
      actor: req.user,
      action,
      tenantId,
      target: { id: req.params?.id || '', project: req.params?.id || '', vmName: req.params?.name || '' },
      result: status >= 400 ? (status===401||status===403?'denied':'error') : 'ok',
      status,
      requestId: req.headers['x-request-id'] || '',
    });
  });
  next();
}
export function readOnlySafeWrites(roles: string[], requireRoleFn: any) { return (req: any, res: any, next: any) => SAFE_READ_METHODS.has(req.method) ? next() : requireRoleFn(roles)(req,res,next); }
export default { auditMiddleware, readOnlySafeWrites };
