import express from 'express';
import Project from '../models/Project.ts';
import { getTenantId } from '../services/tenant.ts';
import projectService, { type HostLike } from '../services/projectService.ts';
import mod_29 from '../services/projectAccess.ts';
import mod_30 from '../services/cryptoVault.ts';
import mod_31 from '../install/crypto.ts';
import mod_32 from '../services/requirementEngine.ts';
const { findOwnedForRequest } = mod_29;
const { internalRef, credentialExists } = mod_30;
const { derivePassphrase, encrypt } = mod_31;
const { ensureDesiredState } = mod_32;

const router = express.Router();

const IN_PROGRESS_STATUSES = ['Connected', 'Discovered', 'Setting Up', 'Awaiting Approval'];

function summarize(project: any) {
  const base = {
    id: project.id,
    type: project.type || 'kubernetes',
    name: project.name,
    description: project.description || '',
    status: project.status,
    aiModel: project.aiModel || 'KubeForge AI',
    updatedAt: project.updatedAt,
    hostCount: (project.vms || []).length,
    openIssues: (project.issues || []).length,
  };
  if (base.type !== 'kubernetes') {
    return { ...base, nodeSummary: `${base.hostCount} host${base.hostCount === 1 ? '' : 's'}` };
  }
  const controlPlanes = (project.vms || []).filter((v: any) => v.role === 'Control Plane').length;
  const workers = (project.vms || []).filter((v: any) => v.role === 'Worker').length;
  return {
    ...base,
    kubernetesVersion: project.kubernetesVersion,
    provisioningMethod: project.provisioningMethod,
    cni: project.cni,
    nodeSummary: `${controlPlanes + workers} Nodes (${controlPlanes} CP + ${workers} Workers)`,
  };
}

/** Every VM credential must exist in THIS user's vault; returns validation messages and rewrites refs to their internal (namespaced) form. */
async function resolveCredentials(vms: any, userId: any, errors: any) {
  const refs = [...new Set(vms.map((v: any) => v.credentialRef).filter(Boolean))];
  const missing = [];
  for (const ref of refs) { if (!(await credentialExists(internalRef(userId, ref)))) missing.push(ref); }
  if (missing.length) errors.push(`Vault credential not found: ${missing.join(', ')}. Add it on the Vault page first.`);
  return vms.map((v: any) => ({ ...v, credentialRef: internalRef(userId, v.credentialRef) }));
}

const cleanHost = (h: any, projectType: unknown = 'software') => {
  const os = h.os === 'windows' ? 'windows' : 'linux';
  return {
    name: String(h.name).trim(),
    ip: String(h.ip).trim(),
    privateIp: String(h.privateIp || '').trim().match(/^\d{1,3}(\.\d{1,3}){3}$/) ? String(h.privateIp).trim() : '',
    credentialRef: h.credentialRef,
    username: h.username || undefined,
    // Kerberos hosts carry their DC/Worker role; Software hosts are plain hosts.
    role: projectType === 'kerberos' ? (h.role === 'DC' ? 'DC' : 'Worker') : 'Host',
    os,
    port: Number(h.port) > 0 ? Number(h.port) : (os === 'windows' ? 5986 : 22),
    winrmHttps: h.winrmHttps !== false,
    winrmVerifyTls: h.winrmVerifyTls !== false,
    winrmCaPath: h.winrmCaPath || undefined,
    winrmCertFingerprint: h.winrmCertFingerprint || undefined,
    winrmTlsServerName: h.winrmTlsServerName || undefined,
    sshHostKeyFingerprint: h.sshHostKeyFingerprint || undefined,
    sshHostKeyPolicy: h.sshHostKeyPolicy === 'strict' ? 'strict' : 'tofu',
  };
};

/** Store the Kerberos details from the creation form; the DSRM password is encrypted with the project id. */
function applyKerberosSetup(project: any, setup: any) {
  if (!setup) return;
  const { dsrm_password, backend_url, domain_fqdn, netbios_name } = setup;
  project.kerberosSetup = {
    domain_fqdn: String(domain_fqdn || '').trim(),
    netbios_name: String(netbios_name || '').trim(),
    baseUrl: String(backend_url || process.env.PUBLIC_BASE_URL || '').trim(),
  };
  if (dsrm_password) {
    project.kerberosSetup.dsrm = encrypt(String(dsrm_password), derivePassphrase(`kerberos-dsrm:${project.id}`)).toString('base64');
  }
  project.markModified('kerberosSetup');
}

/** Keep the Kerberos session, provision list, saved host snapshot and discovery caches pointing at a renamed/removed host. */
function rekeyProjectHost(project: any, oldName: any, newName = null) {
  if (project.kerberos) {
    if (project.kerberos.dcVm === oldName) project.kerberos.dcVm = newName || '';
    if (Array.isArray(project.kerberos.workers)) {
      project.kerberos.workers = project.kerberos.workers.filter((w: any) => w.name !== oldName || newName);
      project.kerberos.workers.forEach((w: any) => { if (w.name === oldName) w.name = newName; });
    }
    project.markModified('kerberos');
  }
  if (Array.isArray(project.provisionedVMs)) project.provisionedVMs = project.provisionedVMs.filter((n: any) => n !== oldName).concat(newName ? [newName] : []);
  for (const key of ['connection', 'discovery', 'hostStatus']) {
    const bag = project[key];
    if (bag && bag[oldName] !== undefined) {
      if (newName) bag[newName] = bag[oldName];
      delete bag[oldName];
      project.markModified(key);
    }
  }
}

// GET /api/projects
router.get('/', async (req, res, next) => {
  try {
    const tenantId = getTenantId(req);
    const userId = req.user.id || req.user._id || req.user.sub;
    let projects = await Project.find({ owner: userId }).sort({ updatedAt: -1 });
    if (tenantId) {
      // Scope to current tenant while preserving legacy per-user / null-tenant projects.
      // Post-filter in JS for compatibility; per-resource findOwnedForRequest re-verifies tenant.
      projects = projects.filter((p: any) => {
        const pt = p.tenantId;
        return !pt || pt === tenantId || pt === userId || pt === null;
      });
    }
    res.json({
      projects: projects.map(summarize),
      stats: {
        total: projects.length,
        completed: projects.filter((p) => p.status === 'Ready').length,
        inProgress: projects.filter((p) => IN_PROGRESS_STATUSES.includes(String(p.status))).length,
        issues: projects.filter((p) => p.status === 'Failed' || p.status === 'Awaiting Approval').length,
        byType: {
          kubernetes: projects.filter((p) => (p.type || 'kubernetes') === 'kubernetes').length,
          kerberos: projects.filter((p) => p.type === 'kerberos').length,
          software: projects.filter((p) => p.type === 'software').length,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/projects  { type: 'kubernetes' | 'kerberos' | 'software', name, ... }
router.post('/', async (req, res, next) => {
  try {
    const body = req.body || {};
    const type = body.type || 'kubernetes';
    if (!projectService.PROJECT_TYPES.includes(type)) return res.status(400).json({ error: 'Project configuration failed validation', details: [`type must be one of ${projectService.PROJECT_TYPES.join(', ')}`] });

    // Software and Kerberos projects can now take their hosts at creation time,
    // like Kubernetes nodes. Hosts may still be added later on the project page.
    if (type !== 'kubernetes') {
      const name = String(body.name || '').trim();
      const nameErrors = !name || name.length > 80 ? ['Project name is required (80 characters at most)'] : [];
      const requestedHosts = Array.isArray(body.vms) ? body.vms : [];
      const errors = [
        ...nameErrors,
        ...(requestedHosts.length ? projectService.validateHosts(requestedHosts, [], type) : []),
        ...(type === 'kerberos' ? projectService.validateKerberosSetup(body.kerberosSetup) : []),
      ];
      const vms = errors.length === 0 && requestedHosts.length
        ? await resolveCredentials(requestedHosts.map((h: any) => cleanHost(h, type)), req.user.id, errors)
        : [];
      if (errors.length > 0) {
        return res.status(400).json({ error: 'Project configuration failed validation', details: errors });
      }
      const project = await Project.create({
        owner: req.user.id, type, name,
        description: String(body.description || '').slice(0, 500),
        aiModel: projectService.normalizeAiModel(body.aiModel),
        vms, status: 'Draft',
        tenantId: getTenantId(req),
      });
      if (type === 'kerberos') {
        applyKerberosSetup(project, body.kerberosSetup);
        await project.save();
      }
      return res.status(201).json(project);
    }

    const errors = [
      ...projectService.validateProjectConfig(body),
      ...projectService.validateVMConfig(body.vms),
      ...projectService.validateRoles(body.vms),
    ];
    const vms = Array.isArray(body.vms) ? await resolveCredentials(body.vms, req.user.id, errors) : [];
    if (errors.length > 0) {
      return res.status(400).json({ error: 'Project configuration failed validation', details: errors });
    }

    const project = await Project.create({
      owner: req.user.id,
      type: 'kubernetes',
      name: body.name.trim(),
      description: body.description || '',
      environment: body.environment || 'On-Premise',
      tags: body.tags || [],
      kubernetesVersion: body.kubernetesVersion,
      provisioningMethod: body.provisioningMethod,
      cni: body.cni,
      podCidr: body.podCidr,
      serviceCidr: body.serviceCidr,
      aiModel: projectService.normalizeAiModel(body.aiModel),
      vms,
      autoApproveRisky: Boolean(body.autoApproveRisky),
      tenantId: getTenantId(req),
    });

    return res.status(201).json(project);
  } catch (err) {
    return next(err);
  }
});

// GET /api/projects/:id
router.get('/:id', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    return res.json(project);
  } catch (err) {
    return next(err);
  }
});

// POST /api/projects/:id/vms  { hosts: [{ name, ip, credentialRef, os?, port?, winrmHttps? }] }  (Software and Kerberos projects, 100 hosts max)
router.post('/:id/vms', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (project.type === 'kubernetes') return res.status(400).json({ error: 'Kubernetes projects define their nodes when the project is created' });
    const hosts = (req.body || {}).hosts;
    const existingHosts = project.vms as unknown as HostLike[];
    const errors = projectService.validateHosts(hosts, existingHosts, project.type as string | undefined);
    const prepared = errors.length === 0 ? await resolveCredentials(hosts.map((h: any) => cleanHost(h, project.type)), req.user.id, errors) : [];
    if (errors.length > 0) return res.status(400).json({ error: 'Host validation failed', details: errors });
    project.vms.push(...prepared);
    await project.save();
    return res.status(201).json(project);
  } catch (err) {
    return next(err);
  }
});

// PUT /api/projects/:id/vms/:name  — edit one host in any project type (the three-dot menu's "Update host").
router.put('/:id/vms/:name', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const host = project.vms.find((v) => v.name === req.params.name);
    if (!host) return res.status(404).json({ error: 'Host not found' });

    const patch = { ...(req.body || {}) };
    const errors = projectService.validateHostPatch(patch, project.type, project.vms as unknown as HostLike[], host.name);
    if (errors.length > 0) return res.status(400).json({ error: 'Host validation failed', details: errors });
    if (patch.credentialRef && patch.credentialRef !== host.credentialRef) {
      const credentialErrors: string[] = [];
      const [resolved] = await resolveCredentials([{ credentialRef: patch.credentialRef }], req.user.id, credentialErrors);
      if (credentialErrors.length > 0) return res.status(400).json({ error: 'Host validation failed', details: credentialErrors });
      patch.credentialRef = resolved.credentialRef;
    }

    const oldName = host.name;
    for (const key of ['name', 'ip', 'privateIp', 'credentialRef', 'username', 'role', 'os', 'port', 'winrmHttps', 'winrmVerifyTls', 'winrmCaPath', 'winrmCertFingerprint', 'winrmTlsServerName', 'sshHostKeyFingerprint', 'sshHostKeyPolicy']) {
      if (patch[key] !== undefined) host[key] = patch[key];
    }
    host.name = String(host.name).trim();
    host.ip = String(host.ip).trim();
    host.privateIp = String(host.privateIp || '').trim().match(/^\d{1,3}(\.\d{1,3}){3}$/) ? String(host.privateIp).trim() : '';
    if (patch.port !== undefined) host.port = Number(patch.port);
    if (host.os === 'windows' && host.winrmHttps === undefined) host.winrmHttps = true;
    if (oldName !== host.name) rekeyProjectHost(project, oldName, host.name);
    await project.save();
    return res.json(project);
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/projects/:id/vms/:name  (only removes the host from KubeForge; nothing is uninstalled on the machine)
router.delete('/:id/vms/:name', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const host = project.vms.find((v) => v.name === req.params.name);
    if (!host) return res.status(404).json({ error: 'Host not found' });
    if (project.type === 'kubernetes' && host.role === 'Control Plane'
      && project.vms.filter((v) => v.role === 'Control Plane').length === 1) {
      return res.status(400).json({ error: 'Host validation failed', details: ['At least one VM must keep the Control Plane role'] });
    }
    const before = project.vms.length;
    project.vms = project.vms.filter((v) => v.name !== req.params.name);
    if (project.vms.length === before) return res.status(404).json({ error: 'Host not found' });
    rekeyProjectHost(project, req.params.name);
    await project.save();
    return res.json(project);
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/projects/:id — edit project metadata and, for Kubernetes, the
// distribution/CNI/CIDRs that drive desired state and the repair harness.
router.patch('/:id', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const patch = req.body || {};
    const errors = [];
    if (patch.name !== undefined && (!String(patch.name).trim() || String(patch.name).trim().length > 80)) errors.push('Project name is required (80 characters at most)');
    if (patch.description !== undefined && String(patch.description).length > 500) errors.push('Description must be 500 characters at most');

    const configKeys = ['kubernetesVersion', 'provisioningMethod', 'cni', 'podCidr', 'serviceCidr'];
    let configChanged = false;
    if (project.type === 'kubernetes' && configKeys.some((key) => patch[key] !== undefined)) {
      const candidate = {
        name: patch.name !== undefined ? String(patch.name).trim() : project.name,
        kubernetesVersion: patch.kubernetesVersion !== undefined ? patch.kubernetesVersion : project.kubernetesVersion,
        provisioningMethod: patch.provisioningMethod !== undefined ? patch.provisioningMethod : project.provisioningMethod,
        cni: patch.cni !== undefined ? patch.cni : project.cni,
        podCidr: patch.podCidr !== undefined ? patch.podCidr : project.podCidr,
        serviceCidr: patch.serviceCidr !== undefined ? patch.serviceCidr : project.serviceCidr,
        vms: project.vms,
      };
      errors.push(...projectService.validateProjectConfig(candidate, { existingMethod: project.provisioningMethod as string }));
      configChanged = configKeys.some((key) => patch[key] !== undefined && String(patch[key]) !== String((project as unknown as Record<string, unknown>)[key] || ''));
    }
    if (errors.length > 0) return res.status(400).json({ error: 'Project validation failed', details: errors });

    if (patch.name !== undefined) project.name = String(patch.name).trim();
    if (patch.description !== undefined) project.description = String(patch.description);
    if (patch.aiModel !== undefined) project.aiModel = projectService.normalizeAiModel(patch.aiModel);
    if (patch.autoApproveRisky !== undefined) project.autoApproveRisky = Boolean(patch.autoApproveRisky);
    if (project.type === 'kubernetes') {
      for (const key of configKeys) {
        if (patch[key] !== undefined) (project as unknown as Record<string, unknown>)[key] = patch[key];
      }
      if (configChanged) {
        // A different installer/CNI/CIDR invalidates any prior cluster state.
        project.provisioned = false;
        project.provisionedVMs = [];
        project.validation = [];
        project.issues = [];
        project.pendingApproval = null;
        project.status = 'Draft';
      }
      ensureDesiredState(project);
    }
    await project.save();
    return res.json(project);
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/projects/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const project = await findOwnedForRequest(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    await Project.deleteOne({ _id: project._id });
    return res.status(204).end();
  } catch (err) {
    return next(err);
  }
});

export default router;
