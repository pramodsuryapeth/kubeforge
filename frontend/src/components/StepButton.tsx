import { Check, Loader2, X } from 'lucide-react';

/** Shared step-style action used by the Kubernetes, Kerberos and software project pages. */
export default function StepButton({ number, label, description, state = 'pending', disabled, onClick, className = 'flex-1' }: {
  number?: number;
  label?: string;
  description?: string;
  state?: 'pending' | 'active' | 'done' | 'failed';
  disabled?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const circles: Record<string, string> = {
    pending: 'border-2 border-gray-300 text-gray-400',
    active: 'border-2 border-brand-600 text-brand-600',
    done: 'bg-green-500 text-white',
    failed: 'bg-red-500 text-white',
  };
  const circle = circles[state] ?? circles.pending;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || state === 'active'}
      className={`flex ${className} flex-col items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-5 text-center transition hover:border-brand-300 hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-gray-200 disabled:hover:shadow-none`}
    >
      <span className={`flex h-10 w-10 items-center justify-center rounded-full text-sm font-semibold ${circle}`}>
        {state === 'done' ? <Check size={18} /> : state === 'active' ? <Loader2 size={18} className="animate-spin" /> : state === 'failed' ? <X size={18} /> : number}
      </span>
      <span className="text-sm font-semibold text-gray-900">{label}</span>
      <span className="text-xs text-gray-400">{description}</span>
    </button>
  );
}
