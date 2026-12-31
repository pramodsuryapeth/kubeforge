import { useState } from 'react';
import type { FormEvent } from 'react';
import { AlertTriangle, Copy, Search, SquareTerminal } from 'lucide-react';
import { api } from '../api/client.js';
import { Spinner } from '../components/ui.jsx';

interface Source { name: string; licence: string; url: string }
interface Example { task: string; command: string; effect: string }
interface Found { name: string; about: string; examples: Example[]; source: Source }
interface Step { command: string; name: string; about: string; known: boolean; effect: string; similar: { task: string; command: string } | null }
interface Explained { effect: string; steps: Step[]; problems: { message: string }[] }

const SYSTEMS = [['linux', 'Linux'], ['windows', 'Windows PowerShell'], ['kubernetes', 'Kubernetes']] as const;
const EFFECTS: Record<string, [string, string]> = {
  read: ['Only looks', 'bg-green-50 text-green-700'],
  change: ['Changes something', 'bg-amber-50 text-amber-800'],
  danger: ['Dangerous', 'bg-red-50 text-red-700'],
  unknown: ['Effect not known', 'bg-platinum-100 text-platinum-600'],
};

function Effect({ value }: { value: string }) {
  const [label, color] = EFFECTS[value] || EFFECTS.unknown!;
  return <span className={`inline-flex shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${color}`}>{label}</span>;
}

/** Search and explain documented commands. Nothing on this page runs on a host. */
export default function Commands() {
  const [mode, setMode] = useState<'search' | 'explain'>('search');
  const [system, setSystem] = useState('linux');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [explained, setExplained] = useState<Explained | null>(null);

  function change(next: 'search' | 'explain') {
    setMode(next); setText(''); setError(''); setFound(null); setExplained(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || text.trim().length < 2) return;
    setBusy(true); setError(''); setFound(null); setExplained(null);
    try {
      if (mode === 'search') setFound((await api.searchCommands(text.trim(), system)).commands);
      else setExplained(await api.explainCommand(text.trim()));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); setCopied(command); } catch { setError('Could not copy. Select the text and copy it yourself.'); }
  }

  const tab = (value: 'search' | 'explain', label: string) => (
    <button type="button" onClick={() => change(value)} aria-pressed={mode === value} className={`rounded-md px-3 py-1.5 text-sm font-medium ${mode === value ? 'bg-white text-mocha-900 shadow-sm' : 'text-platinum-600 hover:text-mocha-800'}`}>{label}</button>
  );

  return (
    <div className="w-full px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-50 text-brand-600"><SquareTerminal size={18} /></span>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold text-mocha-900">Commands</h1>
          <p className="text-sm text-platinum-600">Find the command for a task, or see what a command does. Nothing here runs on your hosts.</p>
        </div>
        <div className="flex rounded-lg bg-platinum-100 p-1">{tab('search', 'Find')}{tab('explain', 'Explain')}</div>
      </div>

      <form onSubmit={submit} className="kf-card mt-6 flex flex-wrap items-center gap-3 p-4">
        {mode === 'search' && (
          <select value={system} onChange={(e) => setSystem(e.target.value)} aria-label="System" className="kf-input w-full sm:w-52">
            {SYSTEMS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        )}
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={mode === 'search' ? 300 : 4000} aria-label={mode === 'search' ? 'Task' : 'Command'} placeholder={mode === 'search' ? 'e.g. which process is using port 8080' : 'e.g. Get-Service spooler | Restart-Service'} className={`kf-input min-w-0 flex-1 ${mode === 'explain' ? 'font-mono' : ''}`} />
        <button disabled={busy || text.trim().length < 2} className="kf-btn-primary">{busy ? <Spinner size={15} /> : <Search size={15} />} {mode === 'search' ? 'Find' : 'Explain'}</button>
      </form>

      {error && <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      {found && (found.length === 0
        ? <p className="mt-6 text-sm text-platinum-600">No command found. Try other words.</p>
        : <>
          <p className="mt-6 text-xs text-platinum-500">Best match first. Suggestions from documentation: replace names and paths, and check before you run one.</p>
          <div className="mt-2 space-y-3">
            {found.map((c) => (
              <section key={c.name} className="kf-card p-4">
                <h2 className="font-mono text-sm font-semibold text-mocha-900">{c.name}</h2>
                {c.about && <p className="mt-1 text-sm text-platinum-600">{c.about}</p>}
                <ul className="mt-3 space-y-2">
                  {c.examples.map((x) => (
                    <li key={x.command} className="rounded-lg bg-platinum-50 px-3 py-2">
                      <div className="flex items-start gap-2"><span className="min-w-0 flex-1 text-xs text-platinum-600">{x.task}</span><Effect value={x.effect} /></div>
                      <div className="mt-1 flex items-start gap-2">
                        <code className="min-w-0 flex-1 break-words font-mono text-[13px] text-mocha-900">{x.command}</code>
                        <button type="button" onClick={() => copy(x.command)} aria-label={`Copy ${x.command}`} title={copied === x.command ? 'Copied' : 'Copy'} className="rounded p-1 text-platinum-500 hover:bg-platinum-200 hover:text-mocha-800"><Copy size={14} /></button>
                      </div>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-[11px] text-platinum-500">Source: <a href={c.source.url} target="_blank" rel="noreferrer" className="underline">{c.source.name}</a> ({c.source.licence}), shortened</p>
              </section>
            ))}
          </div>
        </>)}

      {explained && (
        <section className="kf-card mt-6 p-4">
          <div className="flex items-center gap-2"><h2 className="text-sm font-semibold text-mocha-900">Whole line</h2><Effect value={explained.effect} /></div>
          {explained.problems.map((p) => <p key={p.message} className="mt-3 flex items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700"><AlertTriangle size={15} className="shrink-0" /> {p.message}</p>)}
          <ol className="mt-3 divide-y divide-platinum-100">
            {explained.steps.map((s, i) => (
              <li key={`${i}-${s.command}`} className="py-3">
                <div className="flex items-start gap-2"><code className="min-w-0 flex-1 break-words font-mono text-[13px] text-mocha-900">{s.command}</code><Effect value={s.effect} /></div>
                <p className="mt-1 text-sm text-platinum-600">{s.known ? s.about || s.name : 'This command is not in the documentation the AI learned from.'}</p>
                {s.similar && <p className="mt-1 text-xs text-platinum-500">Similar documented use: {s.similar.task} (<code className="font-mono">{s.similar.command}</code>)</p>}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
