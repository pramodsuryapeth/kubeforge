import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, Plus, Play, Search, Trash2, Pencil, ChevronRight, RefreshCw, Radio, CheckCircle2, XCircle } from 'lucide-react';
import { api, streamAction, streamInstall } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import DynamicForm from '../components/DynamicForm.jsx';
import AddHosts from '../components/AddHosts.jsx';
import HostDrawer from '../components/HostDrawer.jsx';
import LogViewer from '../components/LogViewer.jsx';
import Menu from '../components/HostMenu.jsx';
import EditHost from '../components/EditHost.jsx';
import EditProject from '../components/EditProject.jsx';
import StepButton from '../components/StepButton.jsx';
import { TypeBadge, Spinner } from '../components/ui.jsx';
import { KERBEROS_HOST_ROLES } from '../config/options.js';

const MAX_HOSTS = 100;
// One terminal stream per host + software, so the Host drawer can show tabbed output.
const runKey = (name: any, sw: any) => `${name}::${sw}`;
const fieldsFor = (entry: any, os: any) => (os === 'windows' ? entry.windowsFields : entry.fields) || [];
const defaultsFor = (entry: any, os: any) => Object.fromEntries(fieldsFor(entry, os).map((f: any) => [f.key, f.default !== undefined ? JSON.parse(JSON.stringify(f.default)) : (f.type === 'boolean' ? false : '')]));

async function pool(items: any, limit: any, fn: any) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next; next += 1; await fn(items[i]); }
  }));
}

const OsChip = ({ os }: any) => <span className="rounded bg-platinum-200 px-1.5 py-0.5 text-[11px] font-medium text-mocha-800">{os === 'windows' ? 'Windows' : 'Linux'}</span>;

export default function HostsProject({ project, onProject }: any) {
  const isSoftware = project.type === 'software';
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<{ software: any[]; publicBaseUrl: string }>({ software: [], publicBaseUrl: '' });
  const [credentials, setCredentials] = useState<unknown[]>([]);
  const [hostInfo, setHostInfo] = useState<Record<string, any>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [drawer, setDrawer] = useState<any | null>(null);
  const [editingHost, setEditingHost] = useState<any | null>(null);
  const [editingProject, setEditingProject] = useState(false);
  const [software, setSoftware] = useState('');
  const [values, setValues] = useState<Record<string, any>>({});
  const [runs, setRuns] = useState<Record<string, any>>({});
  const [logHost, setLogHost] = useState<{ host: string; software: string } | null>(null); // { host, software }
  const [error, setError] = useState('');
  const [connectionBusy, setConnectionBusy] = useState('');
  const [connectionLog, setConnectionLog] = useState<any[]>([]);
  const [stepBusy, setStepBusy] = useState('');
  const streams = useRef<Set<EventSource>>(new Set());
  const connectionStream = useRef<EventSource | null>(null);
  const stepStream = useRef<EventSource | null>(null);

  const vms = project.vms;
  const busy = Object.values(runs).some((r) => !r.finished);

  useEffect(() => {
    api.installCatalog().then(setCatalog).catch((e) => setError(e instanceof Error ? (e instanceof Error ? e.message : String(e)) : String(e)));
    api.listCredentials().then((d) => setCredentials(d.credentials)).catch(() => {});
    const open = streams.current;
    return () => open.forEach((es) => es.close());
  }, []);

  // Host data is captured by Check Connection and saved on this project. Opening a page reads that
  // snapshot; it never contacts a machine, and another project's host list stays invisible.
  const snapshot = useMemo(() => Object.fromEntries(Object.entries(project.hostStatus || {}).map(([name, row]) => [name, row])), [project.hostStatus]);
  useEffect(() => { setSelected(new Set()); setDrawer(null); setRuns({}); }, [project.id]);
  useEffect(() => { setHostInfo(snapshot); }, [project.id, snapshot]);

  // Re-read saved data (no host contact) after an action or when the user asks for it.
  const loadHost = useCallback(async (name: any) => {
    api.clearInstallCache(project.id, name);
    try { const r = await api.hostInstallations(project.id, name); setHostInfo((h) => ({ ...h, [name]: r })); } catch (e) { setHostInfo((h) => ({ ...h, [name]: { reachable: false, error: (e instanceof Error ? e.message : String(e)), installations: [], loading: false } })); }
  }, [project.id]);
  const loadAll = useCallback(() => pool(project.vms.map((v: any) => v.name), 6, loadHost), [project.vms, loadHost]);

  const filtered = useMemo(() => vms.filter((v: any) => !query.trim() || `${v.name} ${v.ip}`.toLowerCase().includes(query.toLowerCase())), [vms, query]);
  const catalogById = useMemo(() => Object.fromEntries(catalog.software.map((s) => [s.id, s])), [catalog]);
  const selectedVms = vms.filter((v: any) => selected.has(v.name));
  const osSet = new Set<string>(selectedVms.map((v: any) => v.os || 'linux'));
  const selOs = osSet.size === 1 ? ([...osSet][0] ?? null) : null;
  const available = selOs ? catalog.software.filter((s) => !s.special && s.os.includes(selOs)) : [];
  const entry = catalogById[software];

  function toggle(name: any) { setSelected((s) => { const n = new Set(s); if (n.has(name)) n.delete(name); else n.add(name); return n; }); }
  const selectWhere = (pred: any) => setSelected(new Set(vms.filter(pred).map((v: any) => v.name)));
  function chooseSoftware(id: any) { setSoftware(id); setValues(id ? defaultsFor(catalogById[id], selOs) : {}); }
  useEffect(() => { if (software && selOs && !available.some((s) => s.id === software)) chooseSoftware(''); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [selOs]);

  const patchRun = (name: any, sw: any, fn: any) => setRuns((r) => {
    const key = runKey(name, sw);
    return { ...r, [key]: fn(r[key] || { lines: [], steps: [], state: 'queued' }) };
  });

  function stream(name: any, sw: any, action: any) {
    return new Promise<void>((resolve) => {
      const es = streamInstall(`/projects/${project.id}/vms/${encodeURIComponent(name)}/installations/${sw}/${action}`, {
        onLog: (line: any) => patchRun(name, sw, (r: any) => ({ ...r, lines: [...r.lines.slice(-600), line] })),
        onStep: (m: any) => patchRun(name, sw, (r: any) => ({ ...r, lines: [...r.lines, `» ${m}`] })),
        onStatus: (s: any) => patchRun(name, sw, (r: any) => ({ ...r, state: s.state, message: s.message })),
        onDone: (res: any) => { patchRun(name, sw, (r: any) => ({ ...r, state: res.state, message: res.message, finished: true })); streams.current.delete(es); resolve(); },
        onError: (m: any) => { patchRun(name, sw, (r: any) => ({ ...r, state: 'failed', message: m, finished: true, lines: [...r.lines, `ERROR: ${m}`] })); streams.current.delete(es); resolve(); },
      });
      streams.current.add(es);
    });
  }

  async function installOnSelected() {
    setError('');
    const targets = selectedVms.map((v: any) => v.name);
    setRuns(Object.fromEntries(targets.map((n: any) => [runKey(n, software), { lines: [], steps: [], state: 'queued' }])));
    setLogHost({ host: targets[0], software });
    await pool(targets, 3, async (name: any) => {
      patchRun(name, software, (r: any) => ({ ...r, state: 'preparing' }));
      try { await api.prepareInstall(project.id, name, software, values); } catch (err) {
        patchRun(name, software, (r: any) => ({ ...r, state: 'failed', finished: true, message: [(err instanceof Error ? err.message : String(err)), ...(((err as { details?: any }).details) || [])].join(' — '), lines: [`ERROR: ${[(err instanceof Error ? err.message : String(err)), ...(((err as { details?: any }).details) || [])].join(' — ')}`] }));
        return;
      }
      await stream(name, software, 'run');
      await loadHost(name);
    });
  }

  async function runOne(name: any, sw: any, action: any) {
    setRuns((r) => ({ ...r, [runKey(name, sw)]: { lines: [], steps: [], state: 'running' } }));
    setLogHost({ host: name, software: sw });
    await stream(name, sw, action);
    await loadHost(name);
  }

  // A port conflict is a user decision. KubeForge AI asks for a new port, we
  // patch only the saved values, then run the same normal install flow again.
  async function retryPorts(name: any, sw: any, ports: any) {
    setError('');
    setRuns((r) => ({ ...r, [runKey(name, sw)]: { lines: [], steps: [], state: 'preparing' } }));
    setLogHost({ host: name, software: sw });
    try {
      const meta = await api.retryInstallPorts(project.id, name, sw, ports);
      const changes = (meta.portsChanged || []).map((c: any) => `${c.label}: ${c.from} → ${c.to}`).join(', ');
      if (changes) patchRun(name, sw, (r: any) => ({ ...r, lines: [...r.lines, `» Using your port choice — ${changes}`] }));
    } catch (err) {
      const message = [(err instanceof Error ? err.message : String(err)), ...(((err as { details?: any }).details) || [])].join(' — ');
      patchRun(name, sw, (r: any) => ({ ...r, state: 'failed', finished: true, message, lines: [...r.lines, `ERROR: ${message}`] }));
      return;
    }
    await loadHost(name);
    await stream(name, sw, 'run');
    await loadHost(name);
  }

  // The second port-conflict choice: keep the port and stop the holder only
  // after the user confirmed the exact PIDs shown by KubeForge AI.
  async function takeoverPort(name: any, sw: any, holders: any) {
    setError('');
    setRuns((r) => ({ ...r, [runKey(name, sw)]: { lines: [], steps: [], state: 'preparing' } }));
    setLogHost({ host: name, software: sw });
    try {
      const meta = await api.clearInstalledPort(project.id, name, sw, holders);
      const cleared = (meta.portsCleared || []).map((h: any) => `PID ${h.pid} (${h.name || 'unknown'}) on port ${h.port}`).join(', ');
      patchRun(name, sw, (r: any) => ({
        ...r,
        lines: [...r.lines, cleared ? `» You chose to keep the port — stopped ${cleared}` : '» You chose to keep the port; it was already free'],
      }));
    } catch (err) {
      const message = [(err instanceof Error ? err.message : String(err)), ...(((err as { details?: any }).details) || [])].join(' — ');
      patchRun(name, sw, (r: any) => ({ ...r, state: 'failed', finished: true, message, lines: [...r.lines, `ERROR: ${message}`] }));
      return;
    }
    await loadHost(name);
    await stream(name, sw, 'run');
    await loadHost(name);
  }

  // External manual case: the operator has made the change outside KubeForge.
  // The backend records that decision and immediately re-verifies by re-running.
  async function acknowledgeManual(name: any, sw: any) {
    setError('');
    setRuns((r) => ({ ...r, [runKey(name, sw)]: { lines: [], steps: [], state: 'verifying' } }));
    setLogHost({ host: name, software: sw });
    try {
      await api.ackManualAction(project.id, name, sw);
      patchRun(name, sw, (r: any) => ({ ...r, lines: [...r.lines, '» External change confirmed by user; KubeForge will verify automatically'] }));
    } catch (err) {
      const message = [(err instanceof Error ? err.message : String(err)), ...(((err as { details?: any }).details) || [])].join(' — ');
      patchRun(name, sw, (r: any) => ({ ...r, state: 'failed', finished: true, message, lines: [...r.lines, `ERROR: ${message}`] }));
      return;
    }
    await loadHost(name);
    await stream(name, sw, 'run');
    await loadHost(name);
  }

  // The backend only accepts this when that exact script has a completed installation on the host.
  async function uninstallOne(name: any, sw: any, { purgeData = false, label = sw } = {}) {
    const detail = purgeData ? ' This also deletes the application data recorded in the install config.' : ' Application data is kept.';
    if (!window.confirm(`Uninstall ${label} from ${name} in "${project.name}"?${detail}`)) return;
    setError('');
    setRuns((r) => ({ ...r, [runKey(name, sw)]: { lines: [], steps: [], state: 'uninstalling' } }));
    setLogHost({ host: name, software: sw });
    await stream(name, sw, `uninstall${purgeData ? '?purgeData=1' : ''}`);
    await loadHost(name);
  }

  // Connection checks start from the step button. Ticked hosts are checked when
  // there is a selection, otherwise every host in the project is checked.
  function checkConnections(names: string[] | null = null) {
    if (connectionBusy) return;
    const only = names && names.length ? names : null;
    const targets = only || vms.map((v: any) => v.name);
    if (!targets.length) { setError('There are no hosts to check.'); return; }

    if (connectionStream.current) {
      connectionStream.current.close();
      streams.current.delete(connectionStream.current as EventSource);
      connectionStream.current = null;
    }
    setError('');
    setConnectionBusy(targets.length === 1 ? targets[0] : `${targets.length} hosts`);
    setConnectionLog([]);

    const es = streamAction(project.id, 'connection/check', {
      onLog: (entry: any) => setConnectionLog((prev) => [...prev.slice(-300), entry]),
      onDone: (updated: any) => {
        streams.current.delete(connectionStream.current as EventSource);
        connectionStream.current = null;
        // The stream result includes the newly saved, project-scoped host snapshot.
        setHostInfo(Object.fromEntries(Object.entries(updated.hostStatus || {}).map(([name, row]) => [name, row])));
        onProject(updated);
        setConnectionBusy('');
      },
      onError: (message: any) => {
        streams.current.delete(connectionStream.current as EventSource);
        connectionStream.current = null;
        setError(message);
        setConnectionBusy('');
      },
    }, only ? { hosts: only } : {});
    connectionStream.current = es;
    streams.current.add(es);
  }

  // Kerberos gets the same three-step flow as Kubernetes: connection -> discover -> setup.
  function runKerberosStep(action: any, path: any) {
    if (stepBusy) return;
    if (stepStream.current) {
      stepStream.current.close();
      streams.current.delete(stepStream.current as EventSource);
      stepStream.current = null;
    }
    setError('');
    setStepBusy(action);

    const es = streamAction(project.id, path, {
      onLog: () => {},
      onDone: (updated: any) => {
        streams.current.delete(stepStream.current as EventSource);
        stepStream.current = null;
        onProject(updated);
        setStepBusy('');
      },
      onError: (message: any) => {
        streams.current.delete(stepStream.current as EventSource);
        stepStream.current = null;
        setError(message);
        setStepBusy('');
      },
    });
    stepStream.current = es;
    streams.current.add(es);
  }

  async function addHosts(hosts: any) { onProject(await api.addHosts(project.id, hosts)); }
  async function removeHost(name: any) {
    if (!window.confirm(`Remove ${name} from this project? Nothing is uninstalled on the machine.`)) return;
    onProject(await api.removeHost(project.id, name)); setDrawer(null);
    setSelected((s) => { const n = new Set(s); n.delete(name); return n; });
  }

  async function updateHost(name: any, patch: any) {
    onProject(await api.updateHost(project.id, name, patch));
    setEditingHost(null); setDrawer(null);
  }

  async function saveProject(patch: any) { onProject(await api.updateProject(project.id, patch)); }
  async function deleteProject() {
    if (!window.confirm(`Delete project "${project.name}"? Its hosts are not touched.`)) return;
    await api.deleteProject(project.id);
    navigate('/');
  }

  const editingVm = editingHost && vms.find((v: any) => v.name === editingHost);
  const drawerVm = drawer && vms.find((v: any) => v.name === drawer);
  const connectionEntries = Object.entries((project.connection || {}) as Record<string, { result?: string; reason?: string; checkedAt?: string }>);
  const connectedCount = connectionEntries.filter(([, c]) => c.result === 'Connected').length;
  const hasConnection = connectionEntries.length > 0;
  const anyConnectionFailed = connectionEntries.some(([, c]) => c.result !== 'Connected');
  const allHostsChecked = vms.length > 0 && connectionEntries.length === vms.length;
  const hasDiscovery = Object.keys(project.discovery || {}).length > 0;
  const summary = (name: any) => {
    const info = hostInfo[name];
    const conn = project.connection?.[name];
    const connected = conn?.result === 'Connected';
    const connectionLabel = conn ? (
      <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${connected ? 'text-green-700' : 'text-red-700'}`}
        title={conn.reason || conn.checkedAt}>
        {connected ? <CheckCircle2 size={12} /> : <XCircle size={12} />}{conn.result}
      </span>
    ) : null;

    if (!info) return connectionLabel || <span className="text-xs text-platinum-400">connection not checked</span>;
    if (info.loading && !info.installations) return <Spinner size={12} />;
    if (!info.reachable) return <span className="text-xs text-red-700" title={info.error || info.connection?.reason}>unreachable</span>;
    if (info.installError) return (
      <span className="flex flex-wrap items-center gap-1.5">{connectionLabel}<span className="text-xs text-amber-700" title={info.installError}>install data unavailable</span></span>
    );
    if (info.installations.length === 0) return (
      <span className="flex flex-wrap items-center gap-1.5">{connectionLabel}<span className="text-xs text-platinum-400">nothing installed</span></span>
    );
    return (
      <span className="flex flex-wrap items-center gap-1.5">
        {connectionLabel}
        {info.installations.slice(0, 4).map((i: any) => <span key={i.software} className="inline-flex items-center gap-1 rounded-full bg-lavender-100 px-2 py-0.5 text-[11px] text-mocha-800"><span className={`h-1.5 w-1.5 rounded-full ${i.meta.state === 'completed' ? 'bg-green-500' : i.meta.state === 'failed' ? 'bg-red-500' : i.meta.state === 'running' ? 'bg-mocha-500 animate-pulse' : 'bg-amber-500'}`} />{i.meta.label || i.software}</span>)}
        {info.installations.length > 4 && <span className="text-[11px] text-platinum-500">+{info.installations.length - 4}</span>}
      </span>
    );
  };

  return (
    <div className="w-full px-4 py-8 sm:px-6 lg:px-8">
      <Link to="/" className="inline-flex items-center gap-1 text-sm text-platinum-600 hover:text-mocha-700"><ArrowLeft size={14} /> Projects</Link>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-mocha-900">{project.name}</h1>
        <TypeBadge type={project.type} />
        {project.type === 'kerberos' && <StatusBadge status={project.status} />}
        <span className="text-sm text-platinum-500">{vms.length} / {MAX_HOSTS} hosts</span>
        {project.aiModel && <span className="rounded-full bg-lavender-100 px-2.5 py-1 text-[11px] font-medium text-mocha-800">AI: {project.aiModel}</span>}
        <button onClick={() => setAddOpen(true)} disabled={vms.length >= MAX_HOSTS} className="kf-btn-primary ml-auto"><Plus size={16} /> Add hosts</button>
        <Menu label="Project actions" items={[
          { label: 'Edit project', icon: <Pencil size={14} />, onClick: () => setEditingProject(true) },
          { label: 'Delete project', icon: <Trash2 size={14} />, danger: true, onClick: deleteProject },
        ]} />
      </div>
      {project.description && <p className="mt-1 text-sm text-platinum-600">{project.description}</p>}

      {project.type === 'kerberos' && (
        <>
          <div className="mt-5 flex flex-wrap gap-2">
            <StepButton
              number={1}
              label="Check Connection"
              description="Verify SSH for workers and WinRM for the DC"
              state={stepBusy === 'connection' || connectionBusy ? 'active' : connectedCount === vms.length && vms.length > 0 ? (project.status === 'Failed' && !hasDiscovery ? 'failed' : 'done') : hasConnection ? 'failed' : 'pending'}
              disabled={Boolean(stepBusy) || Boolean(connectionBusy)}
              onClick={() => runKerberosStep('connection', 'connection/check')}
            />
            <StepButton
              number={2}
              label="Discover"
              description="Read-only inspection of the DC and workers"
              state={stepBusy === 'discovery' ? 'active' : hasDiscovery ? 'done' : 'pending'}
              disabled={connectedCount !== vms.length || vms.length === 0 || Boolean(stepBusy) || Boolean(connectionBusy)}
              onClick={() => runKerberosStep('discovery', 'kerberos/discovery/run')}
            />
            <StepButton
              number={3}
              label="Start Kerberos Setup"
              description="Promote the DC, prepare workers, join the domain"
              state={stepBusy === 'setup' ? 'active' : project.status === 'Ready' ? 'done' : project.status === 'Failed' && hasDiscovery ? 'failed' : 'pending'}
              disabled={!hasDiscovery || Boolean(stepBusy) || Boolean(connectionBusy)}
              onClick={() => runKerberosStep('setup', 'kerberos/setup/start')}
            />
          </div>

          {stepBusy && (
            <div className="mt-5 flex items-center gap-2.5 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800">
              <Spinner size={14} />
              {stepBusy === 'setup' ? 'Starting Kerberos — preparing the domain controller and workers.'
                : stepBusy === 'discovery' ? 'Running read-only discovery on the DC and workers.'
                  : 'Checking SSH and WinRM connectivity.'}
            </div>
          )}
        </>
      )}

      {error && <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      <div className={`mt-5 grid gap-5 ${isSoftware ? 'lg:grid-cols-[minmax(0,1fr)_26rem]' : ''}`}>
          <div className="space-y-5">
            {isSoftware && (
              <div className="flex flex-wrap items-stretch gap-3">
                <StepButton
                  number={1}
                  label="Check Connection"
                  description={vms.length === 0 ? 'Add hosts to get started' : selected.size ? `Verify ${selected.size} ticked host${selected.size === 1 ? '' : 's'}` : 'Verify SSH / WinRM access to every host'}
                  state={connectionBusy ? 'active' : anyConnectionFailed ? 'failed' : allHostsChecked ? 'done' : 'pending'}
                  disabled={Boolean(connectionBusy) || vms.length === 0}
                  onClick={() => checkConnections(selected.size ? [...selected] : null)}
                  className="w-full sm:w-72 sm:flex-none"
                />
                <div className="kf-card flex min-w-[15rem] flex-1 flex-col justify-center px-4 py-3">
                  <p className="flex items-center gap-1.5 text-sm font-medium text-mocha-800"><Radio size={14} /> Ready to install?</p>
                  <p className="mt-1 text-xs text-platinum-600">Tick the hosts you want to verify, or leave them unticked to check them all. This is the only time host data is read; the result is saved to this project.</p>
                </div>
              </div>
            )}
            <section className="kf-card">
              <div className="flex flex-wrap items-center gap-2 border-b border-platinum-100 px-4 py-3">
                {(isSoftware || project.type === 'kerberos') && (
                  <label className="flex items-center gap-2 text-sm text-platinum-700">
                    <input type="checkbox" checked={vms.length > 0 && selected.size === vms.length} onChange={(e) => setSelected(e.target.checked ? new Set(vms.map((v: any) => v.name)) : new Set())} aria-label="Select all hosts" /> Select all
                  </label>
                )}
                {isSoftware && vms.some((v: any) => v.os === 'windows') && vms.some((v: any) => (v.os || 'linux') === 'linux') && (
                  <span className="flex gap-1 text-xs"><button onClick={() => selectWhere((v: any) => (v.os || 'linux') === 'linux')} className="rounded-full bg-lavender-100 px-2.5 py-1 text-mocha-800 hover:bg-lavender-200">All Linux</button><button onClick={() => selectWhere((v: any) => v.os === 'windows')} className="rounded-full bg-lavender-100 px-2.5 py-1 text-mocha-800 hover:bg-lavender-200">All Windows</button></span>
                )}
                <div className="relative ml-auto w-full sm:w-56"><Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-platinum-400" /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter hosts, e.g. worker-01" aria-label="Filter hosts" className="kf-input py-1.5 pl-8" /></div>
                <button onClick={loadAll} className="kf-btn-ghost py-1.5" title="Reload the saved host data without contacting any machine"><RefreshCw size={14} /> Reload saved status</button>
              </div>

              {vms.length === 0 ? (
                <div className="px-6 py-14 text-center"><p className="text-sm font-medium text-mocha-900">No hosts yet</p><p className="mt-1 text-sm text-platinum-600">Add up to {MAX_HOSTS} hosts. You will choose what to install on them afterwards.</p><button onClick={() => setAddOpen(true)} className="kf-btn-primary mt-4"><Plus size={16} /> Add hosts</button></div>
              ) : (
                <ul className="divide-y divide-platinum-100">
                  {filtered.map((v: any) => {
                    const current = Object.entries(runs).filter(([k]) => k.startsWith(`${v.name}::`)).map(([, r]) => r).pop();
                    return (
                      <li key={v.name} className={`flex items-center gap-3 px-4 py-2.5 ${selected.has(v.name) ? 'bg-lavender-50' : ''}`}>
                        {(isSoftware || project.type === 'kerberos') && <input type="checkbox" checked={selected.has(v.name)} onChange={() => toggle(v.name)} aria-label={`Select ${v.name}`} />}
                        <button onClick={() => setDrawer(v.name)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                          <span className="min-w-0"><span className="block truncate text-sm font-medium text-mocha-900">{v.name}</span><span className="block text-xs text-platinum-500">{v.ip}</span></span>
                          <OsChip os={v.os} />
                          {project.type === 'kerberos' && <span className="rounded bg-lavender-200 px-1.5 py-0.5 text-[11px] font-medium text-mocha-800">{v.role === 'DC' ? 'DC' : 'Worker'}</span>}
                          <span className="min-w-0 flex-1">{summary(v.name)}</span>
                          {current && <StatusBadge status={current.state} />}
                          <ChevronRight size={15} className="shrink-0 text-platinum-400" />
                        </button>
                        <Menu label={`Actions for ${v.name}`} items={[
                          { label: 'Check connection', icon: <CheckCircle2 size={14} />, onClick: () => checkConnections([v.name]) },
                          { label: 'Update host', icon: <Pencil size={14} />, onClick: () => setEditingHost(v.name) },
                          { label: 'Delete host', icon: <Trash2 size={14} />, danger: true, onClick: () => removeHost(v.name) },
                        ]} />
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {project.type !== 'kerberos' && (connectionBusy || connectionLog.length > 0 || connectionEntries.length > 0) && (
              <section className="kf-card p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-mocha-900">Connection check</h2>
                  <span className="text-xs text-platinum-500">
                    {connectionBusy ? `Checking ${connectionBusy}…` : connectionEntries.length ? `${connectedCount}/${connectionEntries.length} connected` : ''}
                  </span>
                </div>
                {connectionEntries.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {connectionEntries.map(([name, c]) => (
                      <span key={name} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${c.result === 'Connected' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}
                        title={c.reason || c.checkedAt}>
                        {c.result === 'Connected' ? <CheckCircle2 size={11} /> : <XCircle size={11} />} {name}: {c.result}
                      </span>
                    ))}
                  </div>
                )}
                {connectionLog.length > 0 && (
                  <div className="mt-3 max-h-40 overflow-auto rounded-lg bg-platinum-100 p-3 font-mono-log text-xs text-mocha-800" role="log" aria-live="polite">
                    {connectionLog.map((entry, i) => <div key={i} className="whitespace-pre-wrap break-words"><span className="text-platinum-500">{entry.host} · </span>{entry.output}</div>)}
                  </div>
                )}
              </section>
            )}

            {isSoftware && Object.keys(runs).length > 0 && (
              <section className="kf-card p-4">
                <h2 className="text-sm font-semibold text-mocha-900">Install progress</h2>
                <div className="mt-3 flex flex-wrap gap-2">
                  {Object.entries(runs).map(([key, r]) => {
                    const [n, sw] = key.split('::');
                    const active = logHost && logHost.host === n && logHost.software === sw;
                    return (
                      <button key={key} onClick={() => setLogHost({ host: n ?? '', software: sw ?? '' })} className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs ${active ? 'bg-mocha-600 text-white' : 'bg-platinum-100 text-mocha-800 hover:bg-lavender-100'}`}>
                        {!r.finished && <Spinner size={10} />} {n} · {sw} <span className="opacity-80">{r.state.replace(/_/g, ' ')}</span>
                      </button>
                    );
                  })}
                </div>
                {logHost && runs[runKey(logHost.host, logHost.software)] && (
                  <div className="mt-3">
                    <LogViewer lines={runs[runKey(logHost.host, logHost.software)].lines} title={`${logHost.host} · ${logHost.software}`} />
                    {runs[runKey(logHost.host, logHost.software)].message && <p className="mt-2 text-xs text-platinum-600">{runs[runKey(logHost.host, logHost.software)].message}</p>}
                  </div>
                )}
              </section>
            )}
          </div>

          {isSoftware && (
            <aside className="lg:sticky lg:top-20 lg:self-start">
              <section className="kf-card p-5">
                <h2 className="text-base font-semibold text-mocha-900">Install software</h2>
                {selected.size === 0 ? <p className="mt-2 text-sm text-platinum-600">Tick the hosts on the left, then choose what to install on them.</p> : (
                  <p className="mt-1 text-sm text-platinum-600"><b>{selected.size}</b> host{selected.size === 1 ? '' : 's'} selected{selOs ? ` · ${selOs === 'windows' ? 'Windows' : 'Linux'}` : ''}</p>
                )}
                {selected.size > 0 && !selOs && <p className="mt-3 rounded-lg bg-lavender-100 p-3 text-sm text-mocha-800">You selected both Linux and Windows hosts. Pick one kind at a time: the installers and their settings differ.</p>}

                {selOs && (
                  <>
                    <label className="kf-label mt-4" htmlFor="sw">Software</label>
                    <select id="sw" value={software} onChange={(e) => chooseSoftware(e.target.value)} className="kf-input"><option value="">Choose…</option>{available.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
                    {entry && (
                      <div className="mt-4 border-t border-platinum-100 pt-4">
                        <p className="mb-3 text-xs text-platinum-600">{entry.description}</p>
                        <DynamicForm fields={fieldsFor(entry, selOs)} values={values} onChange={setValues} />
                        <button onClick={installOnSelected} disabled={busy} className="kf-btn-primary mt-5 w-full py-2.5"><Play size={14} /> Install on {selected.size} host{selected.size === 1 ? '' : 's'}</button>
                        <p className="mt-2 text-xs text-platinum-500">Passwords are encrypted before they leave the server and only decrypted on each host while the script runs.</p>
                      </div>
                    )}
                  </>
                )}
              </section>
            </aside>
          )}
      </div>

      {addOpen && <AddHosts existing={vms.length} credentials={credentials} onAdd={addHosts} onClose={() => setAddOpen(false)} roles={project.type === 'kerberos' ? KERBEROS_HOST_ROLES : null} />}
      {editingVm && <EditHost host={editingVm} type={project.type} credentials={credentials} onSave={(patch: any) => updateHost(editingVm.name, patch)} onClose={() => setEditingHost(null)} />}
      {editingProject && <EditProject project={project} onSave={saveProject} onClose={() => setEditingProject(false)} />}
      {drawerVm && (
        <HostDrawer projectId={project.id} projectName={project.name} projectType={project.type} vm={drawerVm} info={hostInfo[drawerVm.name]} runs={runs} busy={busy} canRemove onClose={() => setDrawer(null)}
          onRefresh={() => loadHost(drawerVm.name)}
          onRun={(sw: any, restart: any) => runOne(drawerVm.name, sw, restart ? 'run?restart=1' : 'run')} onApprove={(sw: any) => runOne(drawerVm.name, sw, 'approve')}
          onRetryPorts={(sw: any, ports: any) => retryPorts(drawerVm.name, sw, ports)}
          onTakeoverPort={(sw: any, holders: any) => takeoverPort(drawerVm.name, sw, holders)}
          onAckManual={(sw: any) => acknowledgeManual(drawerVm.name, sw)}
          onUninstall={(sw: any, label: any, purgeData: any) => uninstallOne(drawerVm.name, sw, { purgeData, label })}
          onReconfigure={(sw: any, v: any) => { setSelected(new Set([drawerVm.name])); setDrawer(null); const os = drawerVm.os || 'linux'; setSoftware(sw); setValues({ ...defaultsFor(catalogById[sw], os), ...(v || {}) }); }}
          onRemove={() => removeHost(drawerVm.name)} />
      )}
    </div>
  );
}
