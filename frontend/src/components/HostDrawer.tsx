import { useCallback, useEffect, useRef, useState } from 'react';
import { X, Server, Play, ShieldAlert, Eye, EyeOff, ChevronDown, ChevronUp, ChevronRight, Lock, Unlock, KeyRound, Copy, Check, Trash2, RefreshCw, Terminal, History, ExternalLink } from 'lucide-react';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import StatusBadge from './StatusBadge.jsx';
import LogViewer from './LogViewer.jsx';
import { Spinner } from './ui.jsx';
import type { InstallDetails, WebLink } from '../types.js';

const Section = ({ title, children }: any) => <div><h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-platinum-500">{title}</h4>{children}</div>;
const runKey = (name: any, sw: any) => `${name}::${sw}`;

/** The record installer.js writes to solution.json on the VM after an AI-assisted failure. */
function SolutionPanel({ solution }: any) {
  if (!solution) return null;
  const outcome = String(solution.outcome || '').replace(/_/g, ' ');
  const bad = /fail|stopped|manual|unavailable|unsupported/.test(outcome);
  return (
    <div className={`rounded-lg border p-3 text-xs ${bad ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-green-200 bg-green-50 text-green-900'}`}>
      <p className="mb-1 flex flex-wrap items-center gap-2 font-medium"><span>AI solution · {outcome}</span><span className="font-normal opacity-70">{solution.platform || 'linux'} · attempt {solution.attempt || '-'}</span></p>
      {(solution.diagnosis?.matchedId || solution.diagnosis?.confidence !== undefined) && (
        <p className="mb-1 opacity-80">Matched pattern: {solution.diagnosis?.matchedId || 'none'} · confidence {Math.round((solution.diagnosis?.confidence || 0) * 100)}%</p>
      )}
      {solution.error && <p className="mb-1"><b>Error faced:</b> <span className="font-mono-log">{solution.error}</span></p>}
      {solution.diagnosis?.rootCause && <p className="mb-1"><b>Diagnosis:</b> {solution.diagnosis.rootCause}</p>}
      {solution.manualAction && <p className="mb-1"><b>Manual action:</b> {solution.manualAction}</p>}
      {solution.diagnosis?.plan?.length > 0 && (
        <div className="mt-2">
          <b>Proposed fix:</b>
          <ul className="mt-1 space-y-1">
            {solution.diagnosis.plan.map((step: any, i: any) => (
              <li key={i} className="rounded bg-white/70 p-1.5">
                <span>{step.description || step.action || 'Change'}</span>
                {step.command && <code className="mt-1 block break-all font-mono-log">{step.command}</code>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {solution.commands?.length > 0 && solution.outcome === 'awaiting_approval' && (
        <p className="mt-2"><b>Commands waiting for approval:</b> {solution.commands.map((c: any, i: any) => <code key={i} className="ml-1 break-all font-mono-log">{c}</code>)}</p>
      )}
      {solution.fix?.commands?.length > 0 && (
        <div className="mt-2">
          <b>Commands applied on the VM:</b>
          <ol className="mt-1 space-y-1">
            {solution.fix.commands.map((c: any, i: any) => (
              <li key={i} className="rounded bg-white/70 p-1.5">
                <code className="block break-all font-mono-log">{c.command || c.note || 'no command'}</code>
                <span className="opacity-70">exit {c.exitCode === null || c.exitCode === undefined ? '—' : c.exitCode} · {c.success ? 'ok' : 'failed'}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {solution.retry && <p className="mt-2"><b>Retry:</b> exit {solution.retry.exitCode} · {solution.retry.state}</p>}
      {solution.detail && <p className="mt-1 opacity-80">{solution.detail}</p>}
    </div>
  );
}

/**
 * Port conflicts stay a user decision. KubeForge never picks a port and never
 * kills a process by itself: the user either supplies a free port, or explicitly
 * confirms that the exact PID(s) holding the configured port may be stopped.
 */
function PortPrompt({ prompt, busy, onSubmit, onTakeover }: any) {
  const initial = () => Object.fromEntries(prompt.fields.map((f: any) => [f.key, String(f.value ?? '')]));
  const [ports, setPorts] = useState(initial);
  const [error, setError] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  useEffect(() => { setPorts(initial()); setError(''); setAcknowledged(false); }, [prompt]);

  const holders = Array.isArray(prompt.holders) ? prompt.holders : [];
  const stoppable = holders.filter((h: any) => !h.protected);
  const blocked = holders.filter((h: any) => h.protected);

  const submitPorts = () => {
    const next: Record<string, number> = {};
    for (const f of prompt.fields) {
      const raw = String(ports[f.key] ?? '').trim();
      const value = Number(raw);
      if (!raw || !Number.isInteger(value) || value < f.min || value > f.max) {
        setError(`${f.label} must be a whole number between ${f.min} and ${f.max}.`);
        return;
      }
      next[f.key] = value;
    }
    if (prompt.fields.every((f: any) => next[f.key] === Number(f.value))) {
      setError('Choose a different port before retrying.');
      return;
    }
    setError('');
    onSubmit(next);
  };

  const takeOver = () => {
    if (!stoppable.length || !acknowledged) return;
    const detail = stoppable.map((h: any) => `PID ${h.pid} (${h.name || 'unknown'}) on port ${h.port}`).join('\n');
    if (!window.confirm(`Stop the following process(es) and continue the install?\n\n${detail}\n\nKubeForge will re-check these PIDs immediately before stopping them. Protected system and remote-access processes are never touched.`)) return;
    setError('');
    onTakeover?.(stoppable);
  };

  return (
    <div className="mx-4 mb-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900" role="status">
      <p className="mb-1 font-medium">KubeForge AI needs a port decision</p>
      <p className="mb-2 opacity-90">{prompt.message}</p>
      {prompt.reason && <p className="mb-2"><b>Error:</b> <span className="font-mono-log">{prompt.reason}</span></p>}
      {error && <p className="mb-2 font-medium text-red-700">{error}</p>}

      <div className="rounded-lg border border-blue-100 bg-white/70 p-2.5">
        <p className="mb-1.5 font-medium text-blue-800">Option 1 — change the port</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {prompt.fields.map((f: any) => (
            <label key={f.key} className="block">
              <span className="mb-1 block font-medium text-blue-800">{f.label}</span>
              <input
                type="number"
                min={f.min}
                max={f.max}
                value={ports[f.key] ?? ''}
                onChange={(e) => setPorts((p) => ({ ...p, [f.key]: e.target.value }))}
                className="kf-input py-1.5"
              />
              <span className="mt-0.5 block text-[10px] text-blue-700">Currently {f.value ?? 'unset'} · allowed {f.min}–{f.max}</span>
            </label>
          ))}
        </div>
        <button onClick={submitPorts} disabled={busy} className="kf-btn-primary mt-3 py-1.5"><Play size={13} /> Use this port &amp; retry install</button>
        <p className="mt-1.5 text-[10px] opacity-80">Only this software’s saved settings change. No process is stopped.</p>
      </div>

      <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-amber-900">
        <p className="mb-1.5 font-medium">Option 2 — keep the current port</p>
        {prompt.holderInspectError ? (
          <p className="text-[11px]">KubeForge could not read the process holding the port ({prompt.holderInspectError}). Choose a different port or refresh the page.</p>
        ) : holders.length === 0 ? (
          <p className="text-[11px]">No process is listening on the configured port now. Re-run the install, or choose a different port if it fails again.</p>
        ) : (
          <>
            <div className="space-y-1.5">
              {holders.map((h: any) => (
                <div key={`${h.port}:${h.pid}`} className="rounded border border-amber-100 bg-white/80 p-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <b>Port {h.port}</b><span>PID {h.pid}</span><span className="font-mono-log">{h.name || 'unknown'}</span>{h.user && <span className="opacity-70">as {h.user}</span>}
                  </div>
                  {h.command && <code className="mt-1 block break-all font-mono-log text-[10px] opacity-80">{h.command}</code>}
                  {h.protected ? (
                    <p className="mt-1 font-medium text-red-700">Not offered: {h.protectedReason}.</p>
                  ) : (
                    <p className="mt-1 text-[10px]"><b>Command(s) KubeForge will run:</b> {(h.commands || []).map((c: any) => <code key={c} className="ml-1 break-all font-mono-log">{c}</code>)}</p>
                  )}
                </div>
              ))}
            </div>
            {blocked.length > 0 && <p className="mt-1.5 text-[10px] font-medium text-red-700">KubeForge will not stop protected system/remote-access processes. Use Option 1 for those ports.</p>}
            {stoppable.length > 0 && (
              <>
                <label className="mt-2 flex cursor-pointer items-start gap-1.5 text-[11px]">
                  <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} className="mt-0.5" />
                  <span>I understand KubeForge will terminate only the listed process(es), and that service may be in use by something else.</span>
                </label>
                <button onClick={takeOver} disabled={busy || !acknowledged} className="kf-btn mt-2 border-amber-300 bg-amber-500 py-1.5 text-white hover:bg-amber-600 disabled:opacity-50"><ShieldAlert size={13} /> Stop listed process &amp; continue install</button>
                <p className="mt-1.5 text-[10px] opacity-80">KubeForge re-checks the PID immediately before stopping it. Nothing is killed until you confirm.</p>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Exact commands KubeForge AI executed, from the VM solution record or the fix history. */
function aiCommandsFor(details: any) {
  const fromSolution = (details?.solution?.fix?.commands || [])
    .map((c: any) => ({ command: c.command || c.note || null, exitCode: c.exitCode, success: c.success }))
    .filter((c: any) => c.command);
  if (fromSolution.length) return fromSolution;
  return (details?.history || [])
    .filter((h: any) => h.type === 'fix_applied')
    .flatMap((h: any) => (h.commands || []).map((c: any) => ({
      command: typeof c === 'string' ? c : (c?.command || c?.note || null),
      exitCode: null, success: null,
    })))
    .filter((c: any) => c.command);
}

const REPAIR_OPEN_KEY = 'kf.drawer.repair-history-open';
const DRAWER_WIDTH_KEY = 'kf.drawer.width';
const DRAWER_DEFAULT_WIDTH = 576;

/** Bounded per-VM record written by repairHarness after verification succeeds. */
function RepairHistory({ entries }: any) {
  // Collapsed by default: on hosts with many verified repairs this section used
  // to eat most of the drawer and leave too little room for the overview. The
  // user's choice is remembered so it stays the way they left it.
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(REPAIR_OPEN_KEY) === '1'; } catch { return false; }
  });
  if (!entries?.length) return null;
  const toggle = () => setOpen((v: boolean) => {
    const next = !v;
    try { localStorage.setItem(REPAIR_OPEN_KEY, next ? '1' : '0'); } catch { /* storage may be unavailable */ }
    return next;
  });
  return (
    <section className="rounded-lg border border-lavender-200 bg-lavender-50/60">
      <button type="button" onClick={toggle} aria-expanded={open} title={open ? 'Collapse verified AI repairs' : 'Expand verified AI repairs'} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-mocha-700 hover:bg-lavender-100/60">
        <History size={13} /> Verified AI repairs
        <span className="rounded-full bg-lavender-200 px-1.5 py-0.5 text-[10px] font-medium normal-case text-mocha-700">{entries.length}</span>
        <span className="ml-auto inline-flex items-center gap-1 text-[10px] font-normal normal-case text-platinum-500">{open ? 'Hide' : 'Show'}{open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</span>
      </button>
      {open && (
        <ol className="max-h-[35vh] space-y-2 overflow-auto px-3 pb-3">
          {entries.map((r: any, i: any) => (
            <li key={`${r.at}-${i}`} className="rounded-md border border-platinum-200 bg-white p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-mocha-900">{r.label || r.issueKey || 'AI repair'}</b>
                <span className="text-platinum-500">{r.at ? new Date(r.at).toLocaleString() : ''}</span>
              </div>
              {r.failure && <p className="mt-1"><span className="text-platinum-500">Failure:</span> <code className="font-mono-log text-mocha-800">{r.failure}</code></p>}
              {r.rootCause && <p className="mt-1 text-platinum-700">{r.rootCause}</p>}
              <p className="mt-1 text-platinum-500">Pattern: {r.matchedId || 'manual'} · {r.phase || 'repair'}{r.confidence !== null && r.confidence !== undefined ? ` · ${Math.round(r.confidence * 100)}% confidence` : ''}</p>
              {r.commands?.length > 0 && (
                <ul className="mt-1.5 space-y-1">
                  {r.commands.map((c: any, j: any) => (
                    <li key={j} className="rounded bg-mocha-900 px-2 py-1.5">
                      <code className="block break-all font-mono-log text-platinum-100">{c.command}</code>
                      <span className="text-[10px] text-platinum-400">exit {c.exitCode ?? 0} · verified</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function CopyLine({ text }: any) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-start gap-2 rounded-lg bg-mocha-900 px-3 py-2">
      <Terminal size={13} className="mt-0.5 shrink-0 text-platinum-400" />
      <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono-log text-xs text-platinum-100">{text}</code>
      <button onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* ignore */ } }} aria-label="Copy command" className="rounded p-1 text-platinum-300 hover:bg-white/10">{done ? <Check size={13} /> : <Copy size={13} />}</button>
    </div>
  );
}

/**
 * External-only manual cases (VM size, credentials, CIDR, firewall) cannot be
 * executed from a host shell. KubeForge collected inspection evidence itself;
 * the operator confirms the external change is done and KubeForge re-verifies.
 * The browser never offers a command to copy or run.
 */
function ManualPrompt({ prompt, busy, onConfirm }: any) {
  const [acknowledged, setAcknowledged] = useState(false);
  useEffect(() => { setAcknowledged(false); }, [prompt]);
  return (
    <div className="mx-4 mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" role="status">
      <p className="mb-1 font-medium">{prompt.title || 'KubeForge AI needs an external change'}</p>
      <p className="mb-2 opacity-90">{prompt.reason}</p>
      {prompt.matchedId && <p className="mb-2 opacity-70">Matched pattern: <span className="font-mono-log">{prompt.matchedId}</span></p>}
      {prompt.inspection?.length > 0 && (
        <div className="mb-2 rounded border border-amber-100 bg-white/70 p-2">
          <b>Read-only checks KubeForge ran automatically:</b>
          {prompt.inspection.map((c: any, i: any) => <code key={i} className="mt-1 block break-all font-mono-log text-[10px] opacity-80">{c}</code>)}
          {prompt.inspectionEvidence?.length > 0 && (
            <p className="mt-1 text-[10px] opacity-70">{prompt.inspectionEvidence.map((e: any) => `${e.command} → exit ${e.exitCode ?? '—'}`).join(' · ')}</p>
          )}
        </div>
      )}
      <label className="flex cursor-pointer items-start gap-1.5">
        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} className="mt-0.5" />
        <span>I have completed this change outside KubeForge. No command will be run in the browser.</span>
      </label>
      <button onClick={() => onConfirm?.()} disabled={busy || !acknowledged} className="kf-btn mt-2 border-amber-300 bg-amber-500 py-1.5 text-white hover:bg-amber-600 disabled:opacity-50">
        <ShieldAlert size={13} /> Confirm &amp; verify automatically
      </button>
    </div>
  );
}

/**
 * "Open in browser" links so the user can verify a completed web install
 * (Tomcat welcome page and /manager/html, WildFly, NGINX, Harbor...).
 * Shown only once the install has completed: before that the URLs would 404.
 */
function WebLinks({ links, state, className = '' }: { links?: WebLink[]; state?: string; className?: string }) {
  if (state !== 'completed' || !Array.isArray(links) || links.length === 0) return null;
  return (
    <div className={className}>
      <p className="mb-1.5 text-xs font-medium text-mocha-800">Verify in your browser</p>
      <ul className="space-y-1">
        {links.map((l) => (
          <li key={l.url} className="text-xs">
            <a href={l.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-medium text-lavender-700 hover:underline">
              <ExternalLink size={12} /> {l.label}
            </a>
            <span className="ml-1.5 break-all font-mono text-platinum-500">{l.url}</span>
            {l.note && <p className="ml-5 text-platinum-500">{l.note}</p>}
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-[11px] text-platinum-500">If a link does not open from your machine, make sure the VM firewall allows the port (install with “Allow remote access”) and that your network can reach {links[0] ? new URL(links[0].url).hostname : 'the VM'}.</p>
    </div>
  );
}

function InstallCard({ projectId, vm, inst, busy, onRun, onApprove, onRetryPorts, onTakeoverPort, onAckManual, onReconfigure, onUninstall, onSyncScript }: any) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<InstallDetails | null>(null);
  const [detailError, setDetailError] = useState('');
  const [reveal, setReveal] = useState(false);
  const [decrypted, setDecrypted] = useState(false);
  const { user } = useAuth();
  // SECURITY + UX: reveal=1 exposes generated account passwords; only authorized
  // roles see the button. Backend re-checks; hiding isn't sufficient.
  const canReveal = ['operator', 'approver', 'reviewer', 'admin'].includes(String((user as { role?: string } | null)?.role || 'viewer'));
  const state = inst.meta.state;
  // A failed uninstall leaves the software installed, so keep the action available as a retry.
  // The backend re-checks that this exact script is installed before running again.
  const uninstallFailed = inst.meta.uninstallFailed === true;
  const canUninstall = (state === 'completed' || uninstallFailed) && inst.uninstallable !== false;
  // The saved snapshot is authoritative after a run. Fall back to the detail
  // record only for older snapshots that predate the prompt field.
  const portPrompt = Object.prototype.hasOwnProperty.call(inst.meta, 'portPrompt')
    ? inst.meta.portPrompt
    : details?.meta?.portPrompt;

  const load = useCallback(async (r: any) => {
    setDetailError('');
    try { setDetails(await api.installDetails(projectId, vm, inst.software, r)); }
    catch (err) { setDetails(null); setDetailError(err.message || 'Could not read the saved detail record'); }
  }, [projectId, vm, inst.software]);
  useEffect(() => { if (open || reveal) load(reveal); }, [open, reveal, state, load]);

  return (
    <div className="kf-card">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-mocha-900">{inst.meta.label || inst.software} <span className="font-normal text-platinum-500">{inst.meta.version}</span></p>
          <p className="text-xs text-platinum-500">{(inst.meta.instances || []).join(', ') || '-'} · {inst.meta.attempts || 0} attempt{inst.meta.attempts === 1 ? '' : 's'}{inst.meta.completedAt ? ` · finished ${new Date(inst.meta.completedAt).toLocaleString()}` : ''}</p>
        </div>
        <StatusBadge status={state} />
      </div>

      {inst.meta.command && <div className="px-4 pb-3"><CopyLine text={inst.meta.command} /></div>}

      {inst.ports.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-4 pb-3">
          {inst.ports.map((p: any) => (
            <span key={p.port} className="inline-flex items-center gap-1.5 rounded-full bg-lavender-100 px-2.5 py-1 text-xs text-mocha-800">
              <span className={`h-1.5 w-1.5 rounded-full ${p.listening ? 'bg-green-500' : 'bg-platinum-400'}`} title={p.listening ? 'listening' : 'not listening'} /> <b>{p.port}</b> <span className="text-platinum-600">{p.label}</span>
            </span>
          ))}
        </div>
      )}

      <WebLinks links={inst.links} state={state} className="px-4 pb-3" />

      {(inst.meta.accounts || []).length > 0 && (
        <div className="space-y-1 px-4 pb-3">
          {inst.meta.accounts.map((a: any, i: any) => {
            const d = details?.accounts?.[i];
            return (
              <div key={a.label} className="flex items-center gap-2 text-xs">
                <KeyRound size={12} className="text-platinum-400" /><span className="text-platinum-500">{a.label}</span><b className="text-mocha-900">{a.username}</b>
                {a.database && <span className="text-platinum-500">db {a.database}</span>}
                <span className="font-mono-log text-platinum-700">{reveal && d ? (d.password ?? '-') : '••••••••'}</span>
              </div>
            );
          })}
          {canReveal ? (
            <button onClick={() => setReveal(!reveal)} className="inline-flex items-center gap-1 text-xs font-medium text-mocha-700 hover:underline">{reveal ? <EyeOff size={12} /> : <Eye size={12} />} {reveal ? 'Hide passwords' : 'Reveal passwords'}</button>
          ) : null}
        </div>
      )}

      {inst.meta.lastError && (state !== 'completed' || uninstallFailed) && <p className="px-4 pb-3 text-xs text-red-700">{uninstallFailed ? 'Last uninstall failed' : 'Last error'}: {inst.meta.lastError}</p>}
      {inst.meta.scriptOutdated && (
        <div className="mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <span className="min-w-0 flex-1">This host still holds an older copy of the KubeForge installer script. Replace it with the version bundled in this backend before running again.</span>
          <button onClick={() => onSyncScript?.(inst.software)} disabled={busy} className="kf-btn border-amber-300 bg-amber-500 py-1.5 text-white hover:bg-amber-600"><RefreshCw size={13} /> Update script on VM</button>
        </div>
      )}
      {inst.solution && state !== 'completed' && <div className="px-4 pb-3"><SolutionPanel solution={inst.solution} /></div>}
      {state === 'failed' && portPrompt && <PortPrompt prompt={portPrompt} busy={busy} onSubmit={(ports: any) => onRetryPorts(inst.software, ports)} onTakeover={(holders: any) => onTakeoverPort?.(inst.software, holders)} />}
      {state === 'failed' && !portPrompt && inst.meta.manualPrompt && <ManualPrompt prompt={inst.meta.manualPrompt} busy={busy} onConfirm={() => onAckManual?.(inst.software)} />}
      {state === 'awaiting_approval' && inst.meta.pendingFix && (
        <div className="mx-4 mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <b>KubeForge AI diagnosis:</b> {inst.meta.pendingFix.diagnosis.root_cause}<br />
          <span className="opacity-80">Matched pattern: {inst.meta.pendingFix.diagnosis.matched_id || 'none'} · confidence {Math.round((inst.meta.pendingFix.diagnosis.confidence || 0) * 100)}%</span><br />
          {inst.meta.pendingFix.manualPrompt?.destructive && <><b className="text-red-700">Destructive change — approve only if you have reviewed the exact commands below.</b><br /></>}
          <b>Proposed fix:</b> {(inst.meta.pendingFix.diagnosis.remediation_plan || []).map((s: any) => s.description).join('; ')}
          {(inst.meta.pendingFix.commands || []).length > 0 && (
            <div className="mt-2">
              <b>Command that will run:</b>
              {inst.meta.pendingFix.commands.map((c: any, i: any) => <code key={i} className="mt-1 block break-all rounded bg-amber-100 p-1.5 font-mono-log text-[11px]">{c}</code>)}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-platinum-100 px-4 py-2.5">
        {state === 'awaiting_approval' && <button onClick={onApprove} disabled={busy} className="kf-btn bg-amber-500 py-1.5 text-white hover:bg-amber-600"><ShieldAlert size={14} /> Apply fix &amp; re-run</button>}
        {state === 'awaiting_approval' && (
          <button onClick={() => onRun(inst.software, false)} disabled={busy} className="kf-btn-ghost py-1.5"><Play size={14} /> Re-run without fix</button>
        )}
        {['failed', 'prepared', 'running'].includes(state) && (
          <button
            onClick={() => {
              if (state === 'running' && !window.confirm(`Restart ${inst.meta.label || inst.software} on ${vm}? Continue only if no install script is still active on this host.`)) return;
              onRun(inst.software, state === 'running');
            }}
            disabled={busy}
            className="kf-btn-primary py-1.5"
          ><Play size={14} /> {state === 'prepared' ? 'Run' : 'Re-run'}</button>
        )}
        {canUninstall && <button onClick={() => onUninstall(inst.software, inst.meta.label || inst.software, false)} disabled={busy} className="kf-btn-ghost py-1.5 text-red-700 hover:bg-red-50"><Trash2 size={14} /> {uninstallFailed ? 'Retry uninstall' : 'Uninstall'}</button>}
        {state !== 'running' && (
          <button onClick={() => onSyncScript?.(inst.software)} disabled={busy} title="Replace the installer script on this VM with the copy shipped by this KubeForge backend" className="kf-btn-ghost py-1.5"><RefreshCw size={14} /> Update script on VM</button>
        )}
        {inst.software !== 'kerberos' && <button onClick={() => onReconfigure(details?.values)} className="kf-btn-ghost py-1.5">Reconfigure</button>}
        <button onClick={() => setOpen(!open)} className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-platinum-600 hover:text-mocha-700">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Details</button>
      </div>

      {open && (
        <div className="space-y-4 border-t border-platinum-100 px-4 py-4 text-sm">
          {!details ? (detailError ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <b>Saved detail is missing.</b><br />{detailError}
              <button onClick={() => load(reveal)} className="kf-btn-ghost mt-2 py-1.5">Retry</button>
            </div>
          ) : <Spinner />) : (
            <>
              <Section title="Stored on the host"><code className="text-xs text-platinum-700">{details.root}</code></Section>
              <Section title="Steps from the script">
                {(details.steps ?? []).length === 0 ? <p className="text-xs text-platinum-500">This script does not write a step audit; see the log.</p> : (
                  <ul className="space-y-1">{(details.steps ?? []).map((s: any, i: any) => (
                    <li key={i} className="flex gap-2 text-xs"><span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${/fail|error/.test(s.status) ? 'bg-red-500' : /ok|success|pass|complete|done|skipped|info/.test(s.status) ? 'bg-green-500' : 'bg-platinum-400'}`} /><span className="font-mono-log text-mocha-900">{s.step}</span><span className="text-platinum-500">{s.status}</span>{s.detail && <span className="truncate text-platinum-600">{s.detail}</span>}</li>
                  ))}</ul>
                )}
              </Section>
              <Section title="History">
                <ol className="space-y-2">{(details.history ?? []).map((h: any, i: any) => (
                  <li key={i} className="text-xs">
                    <div><span className="text-platinum-500">{new Date(h.time).toLocaleTimeString()}</span> <b className="text-mocha-900">{h.type.replace(/_/g, ' ')}</b> <span className="text-platinum-600">{h.message}</span></div>
                    {h.commands?.length > 0 && (
                      <ul className="mt-1 space-y-1 pl-2">
                        {h.commands.map((c: any, j: any) => (
                          <li key={j} className="rounded bg-mocha-900 px-2 py-1">
                            <code className="block break-all font-mono-log text-platinum-100">{typeof c === 'string' ? c : (c?.command || c?.note || 'no command')}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}</ol>
              </Section>
              <Section title="Commands KubeForge AI ran">
                {aiCommandsFor(details).length ? (
                  <ol className="space-y-1">
                    {aiCommandsFor(details).map((c: any, i: any) => (
                      <li key={i} className="rounded bg-mocha-900 px-2 py-1.5">
                        <code className="block break-all font-mono-log text-xs text-platinum-100">{c.command}</code>
                        {c.exitCode !== null && c.exitCode !== undefined && <span className="text-[10px] text-platinum-400">exit {c.exitCode} · {c.success ? 'ok' : 'failed'}</span>}
                      </li>
                    ))}
                  </ol>
                ) : <p className="text-xs text-platinum-500">No automatic fix command was run for this installation.</p>}
              </Section>
              <Section title="Config">
                <button onClick={() => setDecrypted(!decrypted)} className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-mocha-700">{decrypted ? <Lock size={12} /> : <Unlock size={12} />} {decrypted ? 'Show encrypted' : 'Show decrypted'}</button>
                <pre className="max-h-48 overflow-auto rounded-lg bg-mocha-900 p-3 font-mono-log text-xs text-platinum-100">{decrypted ? JSON.stringify(details.config, null, 2) : `worker-config.json.enc (AES-256, openssl format)\n${details.encryptedPreview || ''}…`}</pre>
                <p className="mt-1 text-xs text-platinum-500">Passwords are not in this file; it only names the environment variables that carry them.</p>
              </Section>
              <Section title="KubeForge AI solution"><SolutionPanel solution={details.solution} /></Section>
              <Section title="Latest log"><LogViewer lines={details.logTail ?? []} title="Host log" height="h-48" empty="No log file yet" /></Section>
              {canUninstall && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                  <p className="font-medium">{uninstallFailed ? 'Retry this uninstall' : 'Uninstall this installation'}</p>
                  <p className="mt-1">Only the uninstaller that matches this script is offered. Data is kept unless you choose to delete it.</p>
                  <button onClick={() => onUninstall(inst.software, inst.meta.label || inst.software, true)} disabled={busy} className="kf-btn-ghost mt-2 py-1.5 text-red-700 hover:bg-red-100"><Trash2 size={13} /> {uninstallFailed ? 'Retry uninstall and delete data' : 'Uninstall and delete data'}</button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Slide-over for one host: installation cards plus tabbed, per-script terminal output. */
export default function HostDrawer({ projectId, projectName, projectType, vm, info, runs = {}, busy, canRemove, onClose, onRefresh, onRun, onApprove, onRetryPorts, onTakeoverPort, onAckManual, onUninstall, onReconfigure, onRemove, onSyncScript }: any) {
  const installations = info?.installations || [];
  const [view, setView] = useState<'overview' | 'terminal'>('terminal');
  const [activeSoftware, setActiveSoftware] = useState(installations[0]?.software || null);
  const [terminalDetails, setTerminalDetails] = useState<InstallDetails | null>(null);
  // The drawer is user-resizable (drag the left edge, double-click to reset) so
  // the Overview can be made wider or narrower and the choice is remembered.
  const [width, setWidth] = useState<number>(() => {
    try { const n = Number(localStorage.getItem(DRAWER_WIDTH_KEY)); if (Number.isFinite(n) && n >= 320) return n; } catch { /* storage may be unavailable */ }
    return DRAWER_DEFAULT_WIDTH;
  });
  const widthRef = useRef(width);
  useEffect(() => { widthRef.current = width; }, [width]);
  const clampWidth = (w: number) => Math.round(Math.max(320, Math.min(w, typeof window === 'undefined' ? 1400 : window.innerWidth - 16)));
  const startResize = (e: any) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthRef.current;
    const onMove = (ev: any) => setWidth(clampWidth(startW + (startX - ev.clientX)));
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.style.userSelect = '';
      try { localStorage.setItem(DRAWER_WIDTH_KEY, String(widthRef.current)); } catch { /* storage may be unavailable */ }
    };
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const resetWidth = () => {
    setWidth(DRAWER_DEFAULT_WIDTH);
    try { localStorage.setItem(DRAWER_WIDTH_KEY, String(DRAWER_DEFAULT_WIDTH)); } catch { /* storage may be unavailable */ }
  };

  useEffect(() => {
    if (!installations.length) { setActiveSoftware(null); return; }
    if (!installations.some((i: any) => i.software === activeSoftware)) setActiveSoftware(installations[0].software);
  }, [info]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeInst = installations.find((i: any) => i.software === activeSoftware) || null;
  const activeState = activeInst?.meta?.state;
  useEffect(() => {
    if (view !== 'terminal' || !activeSoftware) { setTerminalDetails(null); return undefined; }
    let alive = true;
    api.installDetails(projectId, vm.name, activeSoftware)
      .then((d: any) => { if (alive) setTerminalDetails(d); })
      .catch(() => { if (alive) setTerminalDetails(null); });
    return () => { alive = false; };
  }, [view, activeSoftware, activeState, projectId, vm.name]);

  const live = runs[runKey(vm.name, activeSoftware)];
  const lines = live?.lines?.length ? live.lines : (terminalDetails?.logTail || []);

  return (
    <div className="fixed inset-0 z-30 flex justify-end bg-mocha-900/40" role="dialog" aria-modal="true" aria-label={`Host ${vm.name}`} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="relative flex h-full w-full flex-col overflow-hidden bg-platinum-100 shadow-soft" style={{ width: `${width}px`, maxWidth: 'calc(100vw - 16px)' }}>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize host panel"
          aria-valuenow={width}
          tabIndex={0}
          title="Drag to resize · double-click to reset"
          onPointerDown={startResize}
          onDoubleClick={resetWidth}
          onKeyDown={(e: any) => {
            if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth((w: number) => clampWidth(w + 40)); }
            if (e.key === 'ArrowRight') { e.preventDefault(); setWidth((w: number) => clampWidth(w - 40)); }
            if (e.key === 'Home') { e.preventDefault(); resetWidth(); }
          }}
          className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none bg-lavender-300/40 transition-colors hover:bg-lavender-400/80 focus:bg-lavender-400/80 focus:outline-none"
        />
        <div className="flex items-start gap-3 border-b border-platinum-200 bg-white px-5 py-4">
          <span className="mt-0.5 flex h-9 w-9 items-center justify-center rounded-lg bg-lavender-200 text-mocha-700"><Server size={18} /></span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-semibold text-mocha-900">{vm.name}</h2>
            <p className="text-xs text-platinum-600">{vm.ip} · {vm.os === 'windows' ? `Windows · WinRM ${vm.port}${vm.winrmHttps === false ? '' : ' (TLS)'}` : `Linux · SSH ${vm.port || 22}`}</p>
            {projectName && <p className="mt-0.5 text-[11px] text-platinum-500">Viewing in {projectName} · {projectType === 'kerberos' ? 'Kerberos installs only' : projectType === 'kubernetes' ? 'No software install data in this project' : 'Software installs only'}</p>}
          </div>
          <button onClick={onRefresh} aria-label="Refresh" className="rounded-lg p-2 text-platinum-500 hover:bg-platinum-100"><RefreshCw size={16} /></button>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-2 text-platinum-500 hover:bg-platinum-100"><X size={18} /></button>
        </div>

        {(vm.repairHistory?.length > 0) && (
          <div className="border-b border-platinum-200 bg-white px-4 py-3"><RepairHistory entries={vm.repairHistory} /></div>
        )}

        {info?.reachable && installations.length > 0 && (
          <div className="flex gap-1 border-b border-platinum-200 bg-white px-5" role="tablist">
            {([['overview', 'Overview'], ['terminal', 'Terminal']] as const).map(([key, label]) => (
              <button key={key} role="tab" aria-selected={view === key} onClick={() => setView(key)} className={`-mb-px border-b-2 px-3 py-2 text-xs font-medium ${view === key ? 'border-mocha-600 text-mocha-800' : 'border-transparent text-platinum-500 hover:text-mocha-700'}`}>{label}</button>
            ))}
          </div>
        )}

        <div className="flex-1 overflow-auto p-5">
          {!info || info.loading ? <div className="flex justify-center py-10"><Spinner size={22} /></div>
            : !info.reachable ? <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><b>Cannot reach this host.</b><br />{info.error || info.connection?.reason}</div>
              : info.installError ? <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><b>Connection is fine, but install data could not be read.</b><br />{info.installError}<p className="mt-2 text-xs">The SSH/WinRM account needs sudo/admin access to read KubeForge state. Fix that and run Check Connection again.</p></div>
                : installations.length === 0 ? <p className="py-8 text-center text-sm text-platinum-600">Nothing installed through KubeForge on this host yet.</p>
                : view === 'overview' ? (
                  <div className="space-y-4">
                    {installations.map((inst: any) => (
                      <InstallCard key={inst.software} projectId={projectId} vm={vm.name} inst={inst} busy={busy}
                        onRun={onRun} onApprove={() => onApprove(inst.software)} onRetryPorts={(ports: any) => onRetryPorts?.(inst.software, ports)}
                        onTakeoverPort={(holders: any) => onTakeoverPort?.(inst.software, holders)}
                        onAckManual={() => onAckManual?.(inst.software)}
                        onSyncScript={onSyncScript}
                        onReconfigure={(values: any) => onReconfigure(inst.software, values)}
                        onUninstall={(sw: any, label: any, purge: any) => onUninstall?.(sw, label, purge)} />
                    ))}
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex flex-wrap gap-2">
                      {installations.map((i: any) => (
                        <button key={i.software} onClick={() => setActiveSoftware(i.software)} className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs ${activeSoftware === i.software ? 'bg-mocha-600 text-white' : 'bg-platinum-200 text-mocha-800 hover:bg-lavender-100'}`}>
                          {i.meta.label || i.software}
                          <span className={`h-1.5 w-1.5 rounded-full ${i.meta.state === 'completed' ? 'bg-green-400' : i.meta.state === 'failed' ? 'bg-red-400' : i.meta.state === 'running' ? 'bg-amber-300 animate-pulse' : 'bg-platinum-300'}`} />
                        </button>
                      ))}
                    </div>
                    {activeInst && (
                      <>
                        <div className="kf-card p-4">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="min-w-0 flex-1 truncate font-medium text-mocha-900">{activeInst.meta.label || activeSoftware}</p>
                            <StatusBadge status={activeState} />
                            {activeState === 'awaiting_approval' && <button onClick={() => onApprove(activeSoftware)} disabled={busy} className="kf-btn bg-amber-500 py-1.5 text-white hover:bg-amber-600"><ShieldAlert size={14} /> Approve fix</button>}
                            {activeState === 'awaiting_approval' && (
                              <button onClick={() => onRun(activeSoftware, false)} disabled={busy} className="kf-btn-ghost py-1.5"><Play size={14} /> Re-run without fix</button>
                            )}
                            {activeState !== 'awaiting_approval' && (
                              <button
                                onClick={() => {
                                  if (activeState === 'running' && !window.confirm(`Restart ${activeInst.meta.label || activeSoftware} on ${vm.name}? Continue only if no install script is still active on this host.`)) return;
                                  onRun(activeSoftware, activeState === 'running');
                                }}
                                disabled={busy}
                                className="kf-btn-primary py-1.5"
                              ><Play size={14} /> {['completed', 'running'].includes(activeState) ? 'Re-run' : 'Run'}</button>
                            )}
                            {activeState === 'completed' && activeInst?.uninstallable !== false && <button onClick={() => onUninstall?.(activeSoftware, activeInst.meta.label || activeSoftware, false)} disabled={busy} className="kf-btn-ghost py-1.5 text-red-700 hover:bg-red-50"><Trash2 size={14} /> Uninstall</button>}
                          </div>
                          {activeInst.meta.command && <div className="mt-3"><CopyLine text={activeInst.meta.command} /></div>}
                          <WebLinks links={activeInst.links} state={activeState} className="mt-3" />
                          {activeInst.meta.lastError && activeState !== 'completed' && <p className="mt-2 text-xs text-red-700">Last error: {activeInst.meta.lastError}</p>}
                        </div>
                        <SolutionPanel solution={terminalDetails?.solution} />
                        {activeState === 'failed' && activeInst.meta.portPrompt && (
                          <PortPrompt prompt={activeInst.meta.portPrompt} busy={busy} onSubmit={(ports: any) => onRetryPorts?.(activeSoftware, ports)} onTakeover={(holders: any) => onTakeoverPort?.(activeSoftware, holders)} />
                        )}
                        {activeState === 'failed' && !activeInst.meta.portPrompt && activeInst.meta.manualPrompt && (
                          <ManualPrompt prompt={activeInst.meta.manualPrompt} busy={busy} onConfirm={() => onAckManual?.(activeSoftware)} />
                        )}
                        <LogViewer lines={lines} title={`${activeInst.meta.label || activeSoftware} — ${vm.name}`} height="h-96" empty="Waiting for installer output…" />
                        {live?.message && <p className="text-xs text-platinum-600">{live.message}</p>}
                      </>
                    )}
                  </div>
                )}
        </div>

        {canRemove && (
          <div className="border-t border-platinum-200 bg-white px-5 py-3">
            <button onClick={onRemove} className="inline-flex items-center gap-1.5 text-sm text-red-700 hover:underline"><Trash2 size={14} /> Remove host from project</button>
            <span className="ml-2 text-xs text-platinum-500">Only removes it from KubeForge; nothing is uninstalled.</span>
          </div>
        )}
      </div>
    </div>
  );
}
