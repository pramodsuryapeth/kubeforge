import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Check } from 'lucide-react';

const LEVELS: Array<[RegExp, string]> = [
  [/(^|\s)(ERROR|FATAL)\b|\bfailed\b|\bFAILED\b|cannot |not found|denied|refused/i, 'text-red-300'],
  [/\bWARN(ING)?\b/i, 'text-amber-300'],
  [/^\[fix\]|^»|Diagnosis:|Applying fix/i, 'text-lavender-300'],
  [/\b(completed|installed|success|done|ok)\b/i, 'text-green-300'],
];
const colorFor = (line: string) => LEVELS.find(([re]) => re.test(line))?.[1] ?? 'text-platinum-200';

/** Terminal-style log: colour by meaning, auto-scroll (pauses when you scroll up), copy, "problems only" filter. */
export default function LogViewer({ lines, title = 'Log', height = 'h-72', empty = 'Waiting for output…' }: {
  lines: string[];
  title?: string;
  height?: string;
  empty?: string;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [stick, setStick] = useState(true);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [copied, setCopied] = useState(false);
  const shown = useMemo(() => (onlyProblems ? lines.filter((l) => colorFor(l) === 'text-red-300' || colorFor(l) === 'text-amber-300') : lines), [lines, onlyProblems]);

  useEffect(() => { if (stick && box.current) box.current.scrollTop = box.current.scrollHeight; }, [shown.length, stick]);
  const onScroll = () => { const el = box.current; if (el) setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24); };
  const copy = async () => { try { await navigator.clipboard.writeText(lines.join('\n')); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard unavailable */ } };

  return (
    <div className="overflow-hidden rounded-xl border border-mocha-800 bg-mocha-900">
      <div className="flex items-center gap-3 border-b border-white/10 px-3.5 py-2 text-xs text-platinum-300">
        <span className="font-medium text-platinum-100">{title}</span>
        <span>{lines.length} line{lines.length === 1 ? '' : 's'}</span>
        <label className="ml-auto flex cursor-pointer items-center gap-1.5"><input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> Problems only</label>
        <button onClick={copy} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-white/10" aria-label="Copy log">{copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy'}</button>
      </div>
      <div ref={box} onScroll={onScroll} className={`${height} overflow-auto px-3.5 py-3 font-mono-log text-xs leading-relaxed`} role="log" aria-live="polite">
        {shown.length === 0 ? <p className="text-platinum-400">{onlyProblems ? 'No problems logged.' : empty}</p> : shown.map((l: any, i: any) => <div key={i} className={`whitespace-pre-wrap break-words ${colorFor(l)}`}>{l || ' '}</div>)}
      </div>
    </div>
  );
}
