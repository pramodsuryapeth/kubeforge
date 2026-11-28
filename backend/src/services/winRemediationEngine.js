const { withWinVm } = require('../install/winrm');

/**
 * Windows counterpart of remediationEngine.js. KubeForge AI remediation steps
 * for Windows are PowerShell snippets (see ai-service/app/knowledge_base.py).
 * They run through the same WinRM channel as the installer itself, so no extra
 * agent or open port is needed.
 *
 * Placeholders supplied by the installer become host-specific values without
 * ever appearing in the knowledge base:
 *   {{ROOT}}  - C:\ProgramData\KubeForge\<software>
 *   {{TASK}}  - KubeForge-<software> (the one-shot scheduled task)
 */
function fill(command, issue) {
  return String(command || '')
    .replaceAll('{{ROOT}}', issue.root || '')
    .replaceAll('{{TASK}}', issue.task || '');
}

function entry(step, result, issue) {
  return {
    vmName: issue.vmName,
    issueKey: issue.key,
    description: step.description,
    command: fill(step.command, issue),
    rollbackCommand: step.rollback ? fill(step.rollback, issue) : null,
    stdout: String(result.stdout || '').slice(0, 4000),
    stderr: String(result.stderr || '').slice(0, 4000),
    exitCode: result.code,
    success: result.code === 0,
    stage: 'remediation',
    appliedAt: new Date().toISOString(),
  };
}

/** Executes every PowerShell step in diagnosis.remediation_plan, in order. */
async function applyWindowsRemediation(issue, diagnosis, project) {
  const vm = project.vms.find((v) => v.name === issue.vmName);
  if (!vm) throw new Error(`VM "${issue.vmName}" not found on this project`);

  const steps = (diagnosis.remediation_plan || []).filter((s) => s.command);
  if (steps.length === 0) {
    return [{
      vmName: vm.name,
      issueKey: issue.key,
      description: issue.description,
      command: null,
      rollbackCommand: null,
      stdout: '',
      stderr: '',
      exitCode: null,
      success: false,
      requiresManualAction: true,
      note: (diagnosis.remediation_plan || []).map((s) => s.description).join('; ') || 'No automated fix available',
      stage: 'remediation',
      appliedAt: new Date().toISOString(),
    }];
  }

  return withWinVm(vm, async (r) => {
    const results = [];
    for (const step of steps) {
      // eslint-disable-next-line no-await-in-loop
      const result = await r.ps(fill(step.command, issue));
      results.push(entry(step, result, issue));
      if (result.code !== 0) break; // do not pile more changes on a failed fix
    }
    return results;
  });
}

module.exports = { applyWindowsRemediation, fill };
