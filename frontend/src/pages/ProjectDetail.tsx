import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Check, ChevronRight, ShieldAlert, CheckCircle2,
  XCircle, RotateCcw, Sparkles, Radio, Pencil, Trash2,
} from 'lucide-react';
import { api, streamAction } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import StepButton from '../components/StepButton.jsx';
import Menu from '../components/HostMenu.jsx';
import EditHost from '../components/EditHost.jsx';
import EditProject from '../components/EditProject.jsx';

const th = 'px-3 py-2 text-left font-medium text-gray-500';
const td = 'px-3 py-2 text-gray-600';

export interface Vm { name?: string; ip?: string; status?: string; role?: string; os?: string; connection?: string; discovery?: unknown; [key: string]: unknown; }
export interface Project {
  id?: string; name?: string; type?: string; status?: string; aiModel?: string; kubernetesVersion?: string;
  provisioningMethod?: string; cni?: string; provisioned?: boolean; executionLog?: string[]; pendingApproval?: any;
  validation?: unknown[]; vms?: Vm[]; discovery?: unknown; connection?: string; [key: string]: unknown;
}
interface LogEntry { time: string; host: string; command: string; output: unknown; stage: string; }

export default function ProjectDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState<Project | null>(null);
  const [credentials, setCredentials] = useState<unknown[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [liveLog, setLiveLog] = useState<LogEntry[]>([]);
  const [editingHost, setEditingHost] = useState<string | null>(null);
  const [editingProject, setEditingProject] = useState(false);
  const esRef = useRef<EventSource | null>(null);

  const load = useCallback(async () => {
    try {
      setProject(await api.getProject(id));
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)));
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.listCredentials().then((d) => setCredentials(d.credentials)).catch(() => {}); }, []);

  // Close any open stream if the user navigates away mid-action.
  useEffect(() => () => esRef.current?.close(), []);

  function runStream(action: any, path: any) {
    esRef.current?.close();
    setBusy(action);
    setError('');
    setLiveLog([]);

    esRef.current = streamAction(id, path, {
      onLog: (entry: any) => setLiveLog((prev) => [...prev, entry]),
      onStep: (message: any) => setLiveLog((prev) => [...prev, { time: new Date().toISOString(), host: 'KubeForge AI', command: '[AI]', output: message, stage: 'repair' }]),
      onStatus: (status: any) => setProject((prev) => (prev ? { ...prev, status } : prev)),
      onDone: (updatedProject: any) => {
        setProject(updatedProject);
        setLiveLog([]);
        setBusy('');
      },
      onError: (message: any) => {
        setError(message);
        setBusy('');
      },
    });
  }

  async function updateHost(name: any, patch: any) {
    setProject(await api.updateHost(id, name, patch));
    setEditingHost(null);
  }

  async function removeHost(name: any) {
    if (!window.confirm(`Remove ${name} from this project? Nothing is uninstalled on the VM.`)) return;
    setProject(await api.removeHost(id, name));
  }

  async function saveProject(patch: any) { setProject(await api.updateProject(id, patch)); }
  async function deleteProject() {
    if (!window.confirm(`Delete project "${project?.name}"? Its VMs are not touched.`)) return;
    await api.deleteProject(id);
    navigate('/');
  }

  if (!project) {
    return (
      <div className="w-full px-4 py-10 sm:px-6 lg:px-8">
        <Link to="/" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700"><ArrowLeft size={14} /> Projects</Link>
        {error ? (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
        ) : (
          <div className="mt-4 text-sm text-gray-400">Loading project…</div>
        )}
      </div>
    );
  }

  const hasConnection = Object.keys(project.connection || {}).length > 0;
  const hasDiscovery = Object.keys(project.discovery || {}).length > 0;
  const awaitingApproval = project.status === 'Awaiting Approval';
  const controlPlanes = (project.vms || []).filter((v: any) => v.role === 'Control Plane').length;
  const workers = (project.vms || []).filter((v: any) => v.role === 'Worker').length;
  const anyChanges = (project.executionLog || []).some((e: any) => e.stage === 'remediation' && e.success) || project.provisioned;
  const displayLog = [...(project.executionLog || []), ...liveLog];

  return (
    <div className="w-full px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex items-center gap-2 text-sm text-gray-400">
        <Link to="/" className="inline-flex items-center gap-1 hover:text-gray-600"><ArrowLeft size={14} /> Projects</Link>
        <span>/</span>
        <span className="text-gray-600">{project.name}</span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold text-gray-900">{project.name}</h1>
        <StatusBadge status={project.status} />
        {project.aiModel && <span className="rounded-full bg-brand-50 px-2.5 py-1 text-[11px] font-medium text-brand-800">AI: {project.aiModel}</span>}
        <Menu label="Project actions" items={[
          { label: 'Edit project', icon: <Pencil size={14} />, onClick: () => setEditingProject(true) },
          { label: 'Delete project', icon: <Trash2 size={14} />, danger: true, onClick: deleteProject },
        ]} />
      </div>
      <p className="mt-1 text-sm text-gray-500">
        {project.kubernetesVersion} &middot; {project.provisioningMethod} &middot; {project.cni} &middot; {(project.vms || []).length} Nodes ({controlPlanes} CP + {workers} Workers)
      </p>

      {error && <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      <div className="mt-6 flex items-stretch gap-2">
        <StepButton
          number={1}
          label="Check Connection"
          description="Verify SSH access to every host"
          state={busy === 'connection' ? 'active' : hasConnection ? (project.status === 'Failed' && !hasDiscovery ? 'failed' : 'done') : 'pending'}
          disabled={busy !== ''}
          onClick={() => runStream('connection', 'connection/check')}
        />
        <ChevronRight className="mt-8 shrink-0 text-gray-300" size={18} />
        <StepButton
          number={2}
          label="Discover"
          description="Read-only inspection of each host"
          state={busy === 'discovery' ? 'active' : hasDiscovery ? 'done' : 'pending'}
          disabled={!hasConnection || busy !== ''}
          onClick={() => runStream('discovery', 'discovery/run')}
        />
        <ChevronRight className="mt-8 shrink-0 text-gray-300" size={18} />
        <StepButton
          number={3}
          label="Start Kubernetes Setup"
          description="Fix issues, install, validate — automatically"
          state={busy === 'setup' ? 'active' : project.status === 'Ready' ? 'done' : project.status === 'Failed' && hasDiscovery ? 'failed' : 'pending'}
          disabled={!hasDiscovery || busy !== '' || awaitingApproval}
          onClick={() => runStream('setup', 'setup/start')}
        />
      </div>

      {(busy === 'connection' || busy === 'discovery' || busy === 'setup' || busy === 'approve') && (
        <div className="mt-5 flex items-center gap-2.5 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800">
          <Sparkles size={16} className="animate-pulse" />
          {busy === 'setup' || busy === 'approve'
            ? 'Setting up your cluster — checking readiness, applying fixes, installing Kubernetes, and validating the cluster automatically. Watch the activity log below for live progress.'
            : busy === 'discovery'
              ? 'Running discovery — watch the activity log below for live command output.'
              : 'Checking connectivity — watch the activity log below for live results.'}
        </div>
      )}

      {awaitingApproval && Boolean(project.pendingApproval) && (
        <ApprovalCard pending={project.pendingApproval} busy={busy === 'approve'} onApprove={() => runStream('approve', 'setup/approve')} />
      )}

      {project.status === 'Ready' && !awaitingApproval && (
        <div className="mt-5 flex items-center gap-2.5 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700">
          <CheckCircle2 size={16} /> Kubernetes cluster is up and validated — KubeForge complete.
        </div>
      )}

      {project.status === 'Failed' && !awaitingApproval && hasDiscovery && busy === '' && (
        <div className="mt-5 flex items-center gap-2.5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <XCircle size={16} /> Setup didn&apos;t complete — see the activity log below for what failed. You can fix it on the VM and try again, or roll back.
        </div>
      )}

      <div className="mt-6">
        <NodesPanel project={project} onEdit={setEditingHost} onRemove={removeHost} />
      </div>

      {project.validation && project.validation.length > 0 && (
        <div className="mt-6">
          <ValidationPanel checks={project.validation} />
        </div>
      )}

      <div className="mt-6">
        <ActivityLog entries={displayLog} live={busy !== ''} />
      </div>

      {anyChanges && busy === '' && (
        <div className="mt-6">
          <RollbackButton busy={busy} provisioned={project.provisioned} onRollback={() => runStream('rollback', 'rollback')} />
        </div>
      )}

      {editingHost && (project.vms || []).find((v: any) => v.name === editingHost) && (
        <EditHost host={(project.vms || []).find((v: any) => v.name === editingHost)} type="kubernetes" credentials={credentials}
          onSave={(patch: any) => updateHost(editingHost!, patch)} onClose={() => setEditingHost(null)} />
      )}
      {editingProject && <EditProject project={project} onSave={saveProject} onClose={() => setEditingProject(false)} />}
    </div>
  );
}

function ApprovalCard({ pending, busy, onApprove }: any) {
  return (
    <div className="mt-5 rounded-xl border border-amber-300 bg-amber-50 p-5">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 shrink-0 text-amber-600" size={20} />
        <div className="flex-1">
          <h3 className="text-sm font-semibold text-amber-900">{pending.external ? 'Action needed — an external change must be confirmed' : 'Action needed — a risky fix is waiting for your approval'}</h3>
          <p className="mt-1 text-sm text-amber-800">{pending.manualPrompt?.reason || pending.issue?.description || pending.root_cause}</p>
          {pending.manualPrompt?.inspection?.length > 0 && (
            <p className="mt-1 text-xs text-amber-700">KubeForge inspected automatically: {pending.manualPrompt.inspection.join(' · ')}</p>
          )}
          {pending.explanation && <p className="mt-1 text-sm text-amber-700">{pending.explanation}</p>}
          {(pending.matched_id || pending.confidence !== undefined) && (
            <p className="mt-1 text-xs text-amber-700">Matched pattern: {pending.matched_id || 'none'} · confidence {Math.round((pending.confidence || 0) * 100)}%</p>
          )}

          {pending.remediation_plan?.length > 0 && (
            <ul className="mt-3 space-y-1.5">
              {pending.remediation_plan.map((step: any, i: any) => (
                <li key={i} className="text-xs text-amber-800">
                  <span className="text-amber-400">&rsaquo;</span> {step.description}
                  {step.command && <code className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 font-mono-log text-[11px] text-amber-900">{step.command}</code>}
                </li>
              ))}
            </ul>
          )}

          {pending.safetyReason && <p className="mt-2 text-xs text-amber-600">Why this needs approval: {pending.safetyReason}</p>}

          <button
            type="button"
            onClick={onApprove}
            disabled={busy}
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-60"
          >
            <Check size={14} /> {busy ? 'Verifying…' : pending.external ? 'Confirm & Continue Setup' : 'Apply & Continue Setup'}
          </button>
        </div>
      </div>
    </div>
  );
}

function NodesPanel({ project, onEdit, onRemove }: any) {
  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
      <div className="border-b border-gray-200 px-4 py-3">
        <h3 className="text-sm font-semibold text-gray-900">Nodes</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th className={th}>VM</th><th className={th}>IP</th><th className={th}>Role</th>
              <th className={th}>Connection</th><th className={th}>Discovery</th><th className={th} />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {project.vms.map((vm: any) => {
              const conn = (project.connection || {})[vm.name];
              const disc = (project.discovery || {})[vm.name];
              const excluded = project.provisioned && project.provisionedVMs && !project.provisionedVMs.includes(vm.name);
              return (
                <tr key={vm.name}>
                  <td className={`${td} font-medium text-gray-900`}>{vm.name}</td>
                  <td className={td}>{vm.ip}</td>
                  <td className={td}>{vm.role}</td>
                  <td className={td}>
                    {!conn ? <span className="text-gray-400">&mdash;</span> : conn.result === 'Connected' ? (
                      <span className="inline-flex items-center gap-1 text-green-600"><CheckCircle2 size={13} /> Connected</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-red-600" title={conn.reason}><XCircle size={13} /> Failed</span>
                    )}
                  </td>
                  <td className={td}>
                    {!disc ? <span className="text-gray-400">&mdash;</span> : disc.connection === 'Connected' ? (
                      <>
                        {disc.os}
                        {excluded && <span className="ml-1.5 text-xs text-amber-600">(excluded from cluster)</span>}
                      </>
                    ) : (
                      <span className="text-red-600">{disc.error}</span>
                    )}
                  </td>
                  <td className={td}>
                    <Menu label={`Actions for ${vm.name}`} items={[
                      { label: 'Update host', icon: <Pencil size={14} />, onClick: () => onEdit(vm.name) },
                      { label: 'Delete host', icon: <Trash2 size={14} />, danger: true, onClick: () => onRemove(vm.name) },
                    ]} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ValidationPanel({ checks }: any) {
  return (
    <div className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
      <div className="px-4 py-3"><h3 className="text-sm font-semibold text-gray-900">Cluster Validation</h3></div>
      {checks.map((c: any, i: any) => (
        <div key={i} className="flex items-center justify-between px-4 py-3 text-sm">
          <span className="text-gray-700">{c.check}</span>
          <span className="flex items-center gap-2">
            <span className="text-xs text-gray-400">{c.detail}</span>
            {c.status === 'pass' ? <CheckCircle2 size={16} className="text-green-500" /> : <XCircle size={16} className="text-red-500" />}
          </span>
        </div>
      ))}
    </div>
  );
}

function ActivityLog({ entries, live }: any) {
  const list = entries || [];
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (live) bottomRef.current?.scrollIntoView({ block: 'nearest' });
  }, [entries.length, live]);

  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
      <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">Activity Log</h3>
          <p className="text-xs text-gray-400">Every command actually run on your VMs — this backs Rollback.</p>
        </div>
        {live && (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-brand-600">
            <Radio size={13} className="animate-pulse" /> Live
          </span>
        )}
      </div>
      <div className="max-h-96 overflow-y-auto bg-gray-900 p-3 font-mono-log text-xs">
        {list.length === 0 ? (
          <div className="p-2 text-gray-500">Nothing has run yet.</div>
        ) : (
          list.map((e: any, i: any) => {
            const time = e.time || e.appliedAt;
            const host = e.host || e.vmName;
            const output = e.output || e.stdout || e.stderr || '';
            return (
              <div key={i} className="border-b border-gray-800 py-1.5 last:border-0">
                <div className="flex flex-wrap items-baseline gap-1.5 text-gray-300">
                  <span className="text-gray-500">{time ? new Date(time).toLocaleTimeString() : ''}</span>
                  <StageTag stage={e.stage} />
                  <span className="text-blue-400">{host}</span>
                  <span className="whitespace-pre-wrap break-all">{e.command}</span>
                </div>
                {output && <div className="whitespace-pre-wrap break-all pl-1 text-green-400">&rarr; {String(output).slice(0, 400)}</div>}
                {e.rollbackCommand && <div className="pl-1 text-gray-500">rollback ready: {e.rollbackCommand}</div>}
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

function StageTag({ stage }: any) {
  const colors = {
    connection: 'text-cyan-400',
    discovery: 'text-purple-400',
    remediation: 'text-amber-400',
    provisioning: 'text-blue-400',
    rollback: 'text-red-400',
    setup: 'text-brand-400',
  };
  return <span className={`text-[10px] uppercase tracking-wide ${(colors as Record<string, string>)[stage] || 'text-gray-500'}`}>[{stage || 'log'}]</span>;
}

function RollbackButton({ busy, provisioned, onRollback }: any) {
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 px-3.5 py-2 text-sm font-medium text-red-600 hover:bg-red-50"
      >
        <RotateCcw size={14} /> Rollback
      </button>
    );
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm">
      <span className="text-red-700">Undo every applied fix{provisioned ? ' and uninstall the cluster' : ''}?</span>
      <button
        type="button"
        onClick={onRollback}
        disabled={busy === 'rollback'}
        className="rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60"
      >
        {busy === 'rollback' ? 'Rolling back…' : 'Confirm'}
      </button>
      <button type="button" onClick={() => setConfirming(false)} className="text-xs text-gray-500 hover:text-gray-700">Cancel</button>
    </div>
  );
}
