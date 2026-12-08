import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { MoreVertical } from 'lucide-react';

/**
 * Small three-dot menu used on host rows and project headers. It is positioned with `fixed` so it is
 * never clipped by a scrolling host list, and it stops click propagation so a row's own click handler
 * (opening the host drawer) does not fire.
 */
export default function Menu({ items, label = 'Actions' }: {
  items: Array<{ label: string; icon?: ReactNode; disabled?: boolean | undefined; danger?: boolean | undefined; onClick: () => void }>;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  function toggle() {
    if (!open && ref.current) {
      const r = ref.current.getBoundingClientRect();
      setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.right - 176, window.innerWidth - 184)) });
    }
    setOpen((o) => !o);
  }

  return (
    <div ref={ref} className="relative shrink-0" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
      <button type="button" onClick={toggle} aria-label={label} aria-haspopup="menu" aria-expanded={open}
        className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-200 hover:text-mocha-800">
        <MoreVertical size={16} />
      </button>
      {open && (
        <div role="menu" style={{ top: pos.top, left: pos.left }} className="fixed z-50 w-44 rounded-lg border border-platinum-200 bg-white p-1 shadow-soft">
          {items.map((item: any) => (
            <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick(); }}
              className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50 ${item.danger ? 'text-red-700 hover:bg-red-50' : 'text-mocha-800'} ${item.disabled ? '' : 'hover:bg-platinum-100'}`}>
              {item.icon}{item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
