import { Plus, Trash2 } from 'lucide-react';

const input = 'w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

/** Example value for an empty field: an explicit catalog placeholder, otherwise a primitive default. */
const example = (explicit: any, fallback: any) => {
  if (explicit !== undefined && explicit !== null && explicit !== '') return explicit;
  if (fallback === undefined || fallback === null || typeof fallback === 'boolean' || typeof fallback === 'object' || typeof fallback === 'function') return undefined;
  return String(fallback);
};
const fieldExample = (f: any) => example(f?.placeholder, f?.default);

/** Renders the fields the backend catalog declares for one piece of software. `values` is a flat object keyed by field.key. */
export default function DynamicForm({ fields, values, onChange }: any) {
  const set = (key: any, value: any) => onChange({ ...values, [key]: value });

  return (
    <div className="space-y-4">
      {fields.filter((f: any) => !f.showIf || values[f.showIf]).map((f: any) => (
        <div key={f.key}>
          {f.type !== 'boolean' && <label className="mb-1 block text-sm font-medium text-gray-700">{f.label}{f.required && <span className="text-red-500"> *</span>}</label>}
          {f.type === 'boolean' && (
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={Boolean(values[f.key])} onChange={(e) => set(f.key, e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              {f.label}
            </label>
          )}
          {(f.type === 'text' || f.type === 'password') && (
            <input type={f.type} autoComplete={f.type === 'password' ? 'new-password' : 'off'} value={values[f.key] ?? ''} placeholder={fieldExample(f)} onChange={(e) => set(f.key, e.target.value)} className={input} />
          )}
          {f.type === 'number' && <input type="number" value={values[f.key] ?? ''} placeholder={fieldExample(f)} min={f.min} max={f.max} onChange={(e) => set(f.key, e.target.value)} className={input} />}
          {f.type === 'select' && (
            <select value={String(values[f.key] ?? '')} onChange={(e) => set(f.key, e.target.value)} className={input}>
              {f.options.map((o: any) => <option key={o} value={o}>{o}</option>)}
            </select>
          )}
          {f.type === 'textarea' && <textarea rows={4} value={values[f.key] ?? ''} placeholder={fieldExample(f)} onChange={(e) => set(f.key, e.target.value)} className={`${input} font-mono text-xs`} />}
          {f.type === 'instances' && <Instances field={f} rows={values[f.key] || []} onChange={(rows: any) => set(f.key, rows)} />}
          {f.help && <p className="mt-1 text-xs text-gray-400">{f.help}</p>}
        </div>
      ))}
    </div>
  );
}

function Instances({ field, rows, onChange }: any) {
  const extra = field.extra || [];
  const sample = Array.isArray(field.default) ? field.default[0] : undefined;
  const update = (i: any, key: any, value: any) => onChange(rows.map((r: any, n: any) => (n === i ? { ...r, [key]: value } : r)));
  const add = () => {
    const n = rows.length + 1;
    const last = rows[rows.length - 1];
    const next: { name: string; [key: string]: any } = { name: `inst${n}`, [field.portKey]: last ? Number(last[field.portKey]) + 10 : '' };
    extra.forEach((e: any) => { if (e.type === 'boolean') next[e.key] = false; else next[e.key] = ''; });
    onChange([...rows, next]);
  };
  return (
    <div className="space-y-2">
      {rows.map((r: any, i: any) => (
        <div key={i} className="flex flex-wrap items-end gap-2 rounded-md border border-gray-200 bg-gray-50 p-2">
          <div className="w-32"><span className="text-xs text-gray-500">Name</span><input value={r.name} placeholder={example(undefined, sample?.name)} onChange={(e) => update(i, 'name', e.target.value)} className={input} /></div>
          <div className="w-32"><span className="text-xs text-gray-500">{field.portLabel || 'Port'}</span><input type="number" value={r[field.portKey] ?? ''} placeholder={example(undefined, sample?.[field.portKey])} onChange={(e) => update(i, field.portKey, e.target.value)} className={input} /></div>
          {extra.map((e: any) => (e.type === 'boolean' ? (
            <label key={e.key} className="flex items-center gap-1.5 pb-2 text-xs text-gray-600"><input type="checkbox" checked={Boolean(r[e.key])} onChange={(ev) => update(i, e.key, ev.target.checked)} /> {e.label}</label>
          ) : (
            <div key={e.key} className="min-w-[10rem] flex-1"><span className="text-xs text-gray-500">{e.label}</span><input value={r[e.key] ?? ''} placeholder={fieldExample(e)} onChange={(ev) => update(i, e.key, ev.target.value)} className={input} /></div>
          )))}
          <button type="button" onClick={() => onChange(rows.filter((_: any, n: any) => n !== i))} disabled={rows.length <= 1} className="mb-1 rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-30" aria-label="Remove"><Trash2 size={14} /></button>
        </div>
      ))}
      <button type="button" onClick={add} className="inline-flex items-center gap-1 text-sm font-medium text-brand-600 hover:text-brand-700"><Plus size={14} /> Add</button>
    </div>
  );
}
