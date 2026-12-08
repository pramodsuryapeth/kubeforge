import { Boxes, KeyRound, Package } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export interface TypeMeta {
  label: string;
  short: string;
  icon: LucideIcon;
  chip: string;
  stripe: string;
  tile: string;
  ring: string;
  blurb: string;
}

/**
 * The three project kinds and how each is labelled everywhere (cards, headers, chooser):
 *   Kubernetes -> solid mocha, Kerberos -> pale lavender, Software -> platinum silver.
 */
export const TYPE_META: {
  kubernetes: TypeMeta;
  kerberos: TypeMeta;
  software: TypeMeta;
  [key: string]: TypeMeta;
} = {
  kubernetes: {
    label: 'Kubernetes setup', short: 'Kubernetes', icon: Boxes,
    chip: 'bg-mocha-600 text-white', stripe: 'bg-mocha-600', tile: 'bg-mocha-600 text-white', ring: 'ring-mocha-600',
    blurb: 'Provision a cluster on your VMs. The AI finds problems and applies safe fixes.',
  },
  kerberos: {
    label: 'Kerberos setup', short: 'Kerberos', icon: KeyRound,
    chip: 'bg-lavender-200 text-mocha-800 ring-1 ring-inset ring-lavender-300', stripe: 'bg-lavender-400', tile: 'bg-lavender-200 text-mocha-800', ring: 'ring-lavender-400',
    blurb: 'Promote a Windows domain controller and prepare Linux workers.',
  },
  software: {
    label: 'Software installation', short: 'Software', icon: Package,
    chip: 'bg-platinum-200 text-mocha-800 ring-1 ring-inset ring-platinum-300', stripe: 'bg-platinum-400', tile: 'bg-platinum-200 text-mocha-800', ring: 'ring-platinum-400',
    blurb: 'Install Tomcat, PostgreSQL, Docker and more on up to 100 hosts at once.',
  },
};

export function TypeBadge({ type = 'kubernetes', className = '' }: { type?: string | undefined; className?: string | undefined }) {
  const meta = TYPE_META[type] || TYPE_META.kubernetes;
  const Icon = meta.icon;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${meta.chip} ${className}`}>
      <Icon size={12} /> {meta.label}
    </span>
  );
}

export function Spinner({ size = 16, className = '' }: { size?: number; className?: string }) {
  return <span style={{ width: size, height: size }} className={`inline-block animate-spin rounded-full border-2 border-mocha-300 border-t-mocha-700 ${className}`} role="status" aria-label="Loading" />;
}

export function Logo({ size = 18 }: { size?: number }) {
  return <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-platinum-200 text-mocha-700"><Boxes size={size} /></span>;
}
