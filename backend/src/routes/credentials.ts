import express from 'express';
import mod_22 from '../services/cryptoVault.ts';
const {
  storeCredential, listCredentialRefs, getCredentialMeta,
  updateCredential, deleteCredential,
} = mod_22;

const router = express.Router();
const AUTH_TYPES = ['password', 'ssh-key', 'windows-password'];
const REF_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DOMAIN_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function validate({ username, authType, domain, ref = null }: any) {
  if (ref !== null && !REF_RE.test(String(ref))) return 'ref must be 1-64 characters: letters, digits, _ . -';
  if (!username || !String(username).trim()) return 'username is required';
  if (!AUTH_TYPES.includes(authType)) return 'authType must be "password", "ssh-key" or "windows-password"';
  if (authType === 'windows-password' && domain && !DOMAIN_RE.test(String(domain))) {
    return 'domain must be 1-64 characters: letters, digits, _ . -';
  }
  return null;
}

// GET /api/vault/credentials — refs + usernames only, never secrets
router.get('/', async (req, res, next) => {
  try {
    const credentials = await listCredentialRefs(req.user.id);
    res.json({ credentials });
  } catch (err) {
    next(err);
  }
});

// POST /api/vault/credentials — register a new credential
router.post('/', async (req, res, next) => {
  try {
    const { ref, username, authType, secret, passphrase, domain } = req.body || {};
    const error = validate({ ref, username, authType, domain });
    if (error) return res.status(400).json({ error });
    if (!secret) return res.status(400).json({ error: 'secret is required' });

    await storeCredential(ref, { username, authType, secret, passphrase, domain }, req.user.id);
    // Secret is never echoed back. Windows credentials carry their domain so the
    // WinRM transport can build DOMAIN\user without storing it in the project.
    return res.status(201).json({
      ref, username, authType,
      domain: authType === 'windows-password' ? String(domain || '').trim() : undefined,
    });
  } catch (err) {
    if (err.message.includes('CREDENTIAL_ENCRYPTION_KEY')) {
      return res.status(500).json({ error: err.message });
    }
    return next(err);
  }
});

// PUT /api/vault/credentials/:ref — edit one credential. A blank secret keeps the stored one.
router.put('/:ref', async (req, res, next) => {
  try {
    const ref = req.params.ref;
    const current = await getCredentialMeta(ref, req.user.id);
    if (!current) return res.status(404).json({ error: 'Credential not found' });

    const { username, authType, secret, passphrase, domain, clearPassphrase } = req.body || {};
    const nextAuthType = authType || current.authType;
    const error = validate({ username: username ?? current.username, authType: nextAuthType, domain });
    if (error) return res.status(400).json({ error });
    if (nextAuthType !== current.authType && !secret) {
      return res.status(400).json({ error: 'Enter a new secret when changing the authentication type' });
    }

    await updateCredential(ref, {
      username: username ?? current.username,
      authType: nextAuthType,
      domain: domain ?? current.domain,
      secret: secret || null,
      passphrase: passphrase || null,
      clearPassphrase: Boolean(clearPassphrase),
    }, req.user.id);

    return res.json({
      ref,
      username: String(username ?? current.username).trim(),
      authType: nextAuthType,
      domain: nextAuthType === 'windows-password' ? String(domain ?? current.domain ?? '').trim() : undefined,
    });
  } catch (err) {
    if (err.message.includes('CREDENTIAL_ENCRYPTION_KEY')) {
      return res.status(500).json({ error: err.message });
    }
    return next(err);
  }
});

// DELETE /api/vault/credentials/:ref — remove a credential. Hosts referencing it must be re-pointed.
router.delete('/:ref', async (req, res, next) => {
  try {
    const removed = await deleteCredential(req.params.ref, req.user.id);
    if (!removed) return res.status(404).json({ error: 'Credential not found' });
    return res.status(204).end();
  } catch (err) {
    return next(err);
  }
});

export default router;
