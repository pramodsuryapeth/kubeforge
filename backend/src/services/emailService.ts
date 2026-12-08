import { createRequire } from 'node:module';

/**
 * Invitation email delivery.
 *
 * Uses nodemailer + SMTP when available and configured. If email transport
 * isn't set up, returns clear status WITHOUT marking invitation as delivered.
 * Never logs invitation tokens or secrets.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const req = createRequire(import.meta.url);

// Required env vars for SMTP invitation email
const SMTP_CONFIG_KEYS = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'] as const;
type SmtpConfigKey = typeof SMTP_CONFIG_KEYS[number];

function env(name: string): string {
  return String(process.env[name] || '').trim();
}

function envAny(...names: string[]): string {
  for (const n of names) { const v = env(n); if (v) return v; }
  return '';
}

export function emailConfigStatus(): { configured: boolean; missing: SmtpConfigKey[]; transportAvailable: boolean } {
  const missing: SmtpConfigKey[] = [];
  // Check primary SMTP_* names, plus common MAIL_* aliases.
  const checks: Array<[SmtpConfigKey, string[]]> = [
    ['SMTP_HOST', ['SMTP_HOST', 'MAIL_SERVER']],
    ['SMTP_USER', ['SMTP_USER', 'MAIL_USERNAME']],
    ['SMTP_PASSWORD', ['SMTP_PASSWORD', 'MAIL_PASSWORD']],
    ['SMTP_FROM', ['SMTP_FROM', 'MAIL_FROM']],
  ];
  for (const [key, aliases] of checks) {
    if (!envAny(...aliases)) missing.push(key);
  }
  // Check if nodemailer is available
  let transportAvailable = false;
  try { req('nodemailer'); transportAvailable = true; } catch { transportAvailable = false; }
  
  return { configured: missing.length === 0 && transportAvailable, missing, transportAvailable };
}

function invitationEmailHtml(opts: {
  orgName: string; inviterName: string; role: string; acceptLink: string; expiresAt: Date;
}): string {
  const expiresStr = new Date(opts.expiresAt).toLocaleString();
  const safeOrg = String(opts.orgName).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const safeInviter = String(opts.inviterName).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const safeRole = String(opts.role).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const safeLink = String(opts.acceptLink).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const safeExpires = String(expiresStr).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Invitation to ${safeOrg}</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f5f5f5;padding:24px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;border:1px solid #e5e5e5;">
    <h1 style="margin:0 0 16px;font-size:22px;color:#1a1a1a;">You're invited to ${safeOrg}</h1>
    <p style="margin:0 0 16px;color:#444;line-height:1.5;">${safeInviter} has invited you to join <strong>${safeOrg}</strong> as <strong>${safeRole}</strong>.</p>
    <p style="margin:0 0 24px;color:#444;line-height:1.5;">Click the button below to accept your invitation.</p>
    <p style="margin:0 0 24px;">
      <a href="${safeLink}" style="display:inline-block;background:#1a1a1a;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:600;">Accept Invitation</a>
    </p>
    <p style="margin:0 0 16px;color:#666;font-size:13px;line-height:1.5;">This invitation expires on <strong>${safeExpires}</strong>. If you weren't expecting this, you can safely ignore this email.</p>
    <p style="margin:0;color:#999;font-size:12px;line-height:1.5;word-break:break-all;">Acceptance link: ${safeLink}</p>
  </div>
</body>
</html>`;
}

export interface InvitationEmailInput {
  to: string;
  orgName: string;
  inviterName: string;
  role: string;
  acceptLink: string;
  expiresAt: Date;
}

export interface EmailSendResult {
  sent: boolean;
  reason?: string;
  missingConfig?: string[];
  transportAvailable?: boolean;
}

/**
 * Send invitation email. Returns clear failure if SMTP/transport not configured
 * or send fails. Never logs token.
 */
export async function sendInvitationEmail(input: InvitationEmailInput): Promise<EmailSendResult> {
  const status = emailConfigStatus();
  
  if (!status.transportAvailable) {
    return {
      sent: false,
      reason: 'Email transport package (nodemailer) is not installed. Add it and configure SMTP.',
      transportAvailable: false,
      missingConfig: status.missing,
    };
  }
  
  if (!status.configured) {
    return {
      sent: false,
      reason: `SMTP not configured. Missing environment variables: ${status.missing.join(', ')}`,
      transportAvailable: true,
      missingConfig: status.missing,
    };
  }
  
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodemailer = req('nodemailer');
    const transporter = nodemailer.createTransport({
      host: envAny('SMTP_HOST', 'MAIL_SERVER'),
      port: Number(envAny('SMTP_PORT', 'MAIL_PORT')) || 587,
      secure: env('SMTP_SECURE') === 'true',
      requireTLS: env('SMTP_REQUIRE_TLS').toLowerCase() === 'true' || env('MAIL_USE_TLS').toLowerCase() === 'true',
      auth: envAny('SMTP_USER', 'MAIL_USERNAME') ? { user: envAny('SMTP_USER', 'MAIL_USERNAME'), pass: envAny('SMTP_PASSWORD', 'MAIL_PASSWORD') } : undefined,
    });
    
    const html = invitationEmailHtml(input);
    const from = envAny('SMTP_FROM', 'MAIL_FROM') || envAny('SMTP_USER', 'MAIL_USERNAME');
    await transporter.sendMail({
      from,
      to: input.to,
      subject: `You're invited to ${input.orgName}`,
      html,
      text: `${input.inviterName} has invited you to join ${input.orgName} as ${input.role}. Accept: ${input.acceptLink} (expires ${new Date(input.expiresAt).toLocaleString()})`,
    });
    
    return { sent: true };
  } catch (err) {
    // Never log token or secret contents
    const msg = err instanceof Error ? err.message : 'Email delivery failed';
    return { sent: false, reason: `Email delivery failed: ${msg.slice(0, 200)}` };
  }
}

export function buildAcceptLink(token: string, baseUrl?: string): string {
  const base = (baseUrl || env('PUBLIC_BASE_URL') || env('FRONTEND_URL') || '').replace(/\/+$/, '');
  return `${base}/accept-invitation?token=${encodeURIComponent(token)}`;
}