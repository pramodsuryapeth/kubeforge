const STYLES: Record<string, string> = {
  Ready: 'bg-green-50 text-green-700 ring-green-200',
  Connected: 'bg-blue-50 text-blue-700 ring-blue-200',
  Discovered: 'bg-blue-50 text-blue-700 ring-blue-200',
  'Setting Up': 'bg-blue-50 text-blue-700 ring-blue-200',
  'Awaiting Approval': 'bg-amber-50 text-amber-700 ring-amber-200',
  'Awaiting Reboot': 'bg-amber-50 text-amber-700 ring-amber-200',
  Failed: 'bg-red-50 text-red-700 ring-red-200',
  Draft: 'bg-gray-100 text-gray-600 ring-gray-200',
  // software installs (state lives on the VM)
  completed: 'bg-green-50 text-green-700 ring-green-200',
  running: 'bg-blue-50 text-blue-700 ring-blue-200',
  prepared: 'bg-gray-100 text-gray-600 ring-gray-200',
  awaiting_approval: 'bg-amber-50 text-amber-700 ring-amber-200',
  failed: 'bg-red-50 text-red-700 ring-red-200',
  uninstalling: 'bg-blue-50 text-blue-700 ring-blue-200',
  uninstalled: 'bg-green-50 text-green-700 ring-green-200',
};

const DOT: Record<string, string> = {
  Ready: 'bg-green-500',
  Connected: 'bg-blue-500',
  Discovered: 'bg-blue-500',
  'Setting Up': 'bg-blue-500 animate-pulse',
  'Awaiting Approval': 'bg-amber-500',
  'Awaiting Reboot': 'bg-amber-500 animate-pulse',
  Failed: 'bg-red-500',
  Draft: 'bg-gray-400',
  completed: 'bg-green-500',
  running: 'bg-blue-500 animate-pulse',
  prepared: 'bg-gray-400',
  awaiting_approval: 'bg-amber-500',
  failed: 'bg-red-500',
  uninstalling: 'bg-blue-500 animate-pulse',
  uninstalled: 'bg-green-500',
};

export default function StatusBadge({ status }: { status?: string | undefined }) {
  const key = status ?? 'Draft';
  const style = STYLES[key] ?? STYLES.Draft;
  const dot = DOT[key] ?? DOT.Draft;

  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium capitalize ring-1 ring-inset ${style}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {String(status).replace(/_/g, ' ')}
    </span>
  );
}
