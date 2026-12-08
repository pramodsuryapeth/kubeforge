/**
 * Invitation email dispatch verification with nodemailer transport MOCKED
 * (no real SMTP server, no secrets printed). Proves sendInvitationEmail
 * constructs professional invitation emails + dispatches correctly when
 * nodemailer + SMTP config are present; returns clear failure when not.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');

const SMTP_KEYS = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'];
function clearSmtp() { for (const k of SMTP_KEYS) delete process.env[k]; }
function setSmtp() {
  process.env.SMTP_HOST = 'smtp.test.invalid';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASSWORD = 'smtp-pass-secret';
  process.env.SMTP_FROM = 'KubeForge <no-reply@example.com>';
}

const invitation = {
  to: 'invited@x.com',
  orgName: 'Acme Co',
  inviterName: 'Alice Admin',
  role: 'operator',
  acceptLink: 'https://app.example.com/accept-invitation?token=SECRET-TOKEN-123',
  expiresAt: new Date(Date.now() + 86400000),
};

test('emailConfigStatus reflects transport + required env', async () => {
  const { emailConfigStatus } = await import('../src/services/emailService.ts');
  clearSmtp();
  let s = emailConfigStatus();
  assert.equal(s.transportAvailable, true); // nodemailer installed
  assert.equal(s.configured, false);
  assert.ok(s.missing.includes('SMTP_HOST')); assert.ok(s.missing.includes('SMTP_PASSWORD'));
  setSmtp(); s = emailConfigStatus(); assert.equal(s.configured, true); assert.equal(s.missing.length, 0);
  clearSmtp();
});

test('returns clear failure (no marking delivered) when SMTP not configured', async () => {
  const { sendInvitationEmail } = await import('../src/services/emailService.ts');
  clearSmtp();
  const result = await sendInvitationEmail(invitation);
  assert.equal(result.sent, false);
  assert.ok(result.reason && result.reason.includes('SMTP not configured'));
  assert.ok(!result.sent); // never mark delivered
});

test('constructs + dispatches professional invitation email when configured (transport mocked)', async () => {
  const { sendInvitationEmail } = await import('../src/services/emailService.ts');
  setSmtp();
  
  const nodemailer = require('nodemailer');
  const origCreateTransport = nodemailer.createTransport;
  let capturedConfig = null;
  let capturedMsg = null;
  nodemailer.createTransport = (config) => ({ sendMail: async (msg) => { capturedConfig = config; capturedMsg = msg; } });
  try {
    const result = await sendInvitationEmail(invitation);
    assert.equal(result.sent, true, JSON.stringify(result));
    
    // transport configured from env
    assert.equal(capturedConfig.host, 'smtp.test.invalid');
    assert.equal(capturedConfig.auth.user, 'smtp-user');
    // secret not printed anywhere in returned result
    assert.ok(!JSON.stringify(result).includes('smtp-pass-secret'));
    
    // message fields
    assert.equal(capturedMsg.to, 'invited@x.com');
    assert.equal(capturedMsg.from, 'KubeForge <no-reply@example.com>');
    assert.ok(capturedMsg.subject.includes('Acme Co'));
    // HTML body contains org, inviter, role, accept link, expiry
    assert.ok(capturedMsg.html.includes('Acme Co'));
    assert.ok(capturedMsg.html.includes('Alice Admin'));
    assert.ok(capturedMsg.html.includes('operator'));
    assert.ok(capturedMsg.html.includes('https://app.example.com/accept-invitation?token=')); // link in email
    assert.ok(/Accept Invitation/.test(capturedMsg.html));
    assert.ok(capturedMsg.text.includes('Acme Co'));
    // accept link includes token in EMAIL only; we don't test token secrecy in email
  } finally {
    nodemailer.createTransport = origCreateTransport;
    clearSmtp();
  }
});

test('returns meaningful error when transport sendMail throws (no leaking secrets)', async () => {
  const { sendInvitationEmail } = await import('../src/services/emailService.ts');
  setSmtp();
  const nodemailer = require('nodemailer');
  const origCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ sendMail: async () => { throw new Error('connection refused'); } });
  try {
    const result = await sendInvitationEmail(invitation);
    assert.equal(result.sent, false);
    assert.ok(result.reason && result.reason.includes('connection refused'));
    assert.ok(!result.reason.includes('SECRET-TOKEN-123'));
    assert.ok(!result.reason.includes('smtp-pass-secret'));
  } finally { nodemailer.createTransport = origCreateTransport; clearSmtp(); }
});

test('HTML-escapes user-controlled content (org, inviter, role, link)', async () => {
  const { sendInvitationEmail } = await import('../src/services/emailService.ts');
  setSmtp();
  const nodemailer = require('nodemailer');
  const origCreateTransport = nodemailer.createTransport;
  let capturedMsg = null;
  nodemailer.createTransport = () => ({ sendMail: async (msg) => { capturedMsg = msg; } });
  try {
    await sendInvitationEmail({
      ...invitation,
      orgName: '<script>alert(1)</script>Co',
      inviterName: '<img src=x onerror=1>',
      acceptLink: 'https://app.example.com/accept-invitation?token=1&x="><script>',
    });
    assert.ok(!capturedMsg.html.includes('<script>alert(1)</script>'));
    assert.ok(!capturedMsg.html.includes('<img src=x onerror=1>'));
    assert.ok(!capturedMsg.html.includes('"><script>'));
  } finally { nodemailer.createTransport = origCreateTransport; clearSmtp(); }
});

test('buildAcceptLink produces accept-invitation link with encoded token + base', async () => {
  const { buildAcceptLink } = await import('../src/services/emailService.ts');
  process.env.PUBLIC_BASE_URL = 'https://app.example.com/';
  const link = buildAcceptLink('abc123_-xyz');
  assert.equal(link, 'https://app.example.com/accept-invitation?token=abc123_-xyz');
  const link2 = buildAcceptLink('a b&c'); assert.ok(link2.includes(encodeURIComponent('a b&c')));
  delete process.env.PUBLIC_BASE_URL;
});