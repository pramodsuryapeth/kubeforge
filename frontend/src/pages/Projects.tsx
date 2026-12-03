import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, Boxes, Check, CheckCircle2, KeyRound,
  Plus, Search, Server, Sparkles,
} from 'lucide-react';
import { api } from '../api/client.js';
import ProjectCard from '../components/ProjectCard.jsx';
import { TYPE_META, Spinner } from '../components/ui.jsx';
import { useAuth } from '../auth/AuthContext.jsx';

function Stat({ icon: Icon, label, value, tone = 'mocha', hint }: any) {
  const tones: Record<string, string> = {
    mocha: 'bg-mocha-50 text-mocha-700',
    lavender: 'bg-lavender-100 text-lavender-800',
    green: 'bg-green-50 text-green-700',
    amber: 'bg-amber-50 text-amber-700',
  };
  return (
    <div className="kf-card flex items-center gap-3 p-4 transition hover:-translate-y-0.5 hover:shadow-md">
      <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tones[tone] ?? ''}`}><Icon size={18} /></span>
      <div className="min-w-0">
        <p className="text-2xl font-semibold leading-none text-mocha-900">{value}</p>
        <p className="mt-1 truncate text-xs font-medium text-platinum-700">{label}</p>
        {hint && <p className="truncate text-[11px] text-platinum-400">{hint}</p>}
      </div>
    </div>
  );
}

function Onboarding({ projects, credentialCount }: any) {
  const steps = [
    { label: 'Add a Vault credential', hint: 'Encrypted SSH or WinRM login', to: '/vault', done: credentialCount > 0 },
    { label: 'Create your first project', hint: 'Kubernetes, Kerberos or software', to: '/projects/new', done: projects.length > 0 },
    { label: 'Check a connection', hint: 'Verify access before you run anything', to: projects[0] ? `/projects/${projects[0].id}` : '/projects/new', done: projects.some((p: any) => p.status !== 'Draft') },
  ];
  const done = steps.filter((s) => s.done).length;
  if (done === steps.length) return null;

  return (
    <section className="kf-card overflow-hidden">
      <div className="flex items-center justify-between border-b border-platinum-100 px-5 py-3.5">
        <div className="flex items-center gap-2"><Sparkles size={16} className="text-lavender-600" /><h2 className="text-sm font-semibold text-mocha-900">Getting started</h2></div>
        <span className="text-xs font-medium text-platinum-500">{done} of {steps.length}</span>
      </div>
      <div className="h-1 bg-platinum-100"><div className="h-full bg-gradient-to-r from-mocha-600 to-lavender-500 transition-all" style={{ width: `${(done / steps.length) * 100}%` }} /></div>
      <ul className="divide-y divide-platinum-100">
        {steps.map((step, i) => (
          <li key={step.label}>
            <Link to={step.to} className="flex items-center gap-3 px-5 py-3 transition hover:bg-lavender-50">
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${step.done ? 'bg-green-100 text-green-700' : 'bg-platinum-100 text-platinum-600'}`}>
                {step.done ? <Check size={13} /> : i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-sm font-medium ${step.done ? 'text-platinum-500 line-through' : 'text-mocha-900'}`}>{step.label}</span>
                <span className="block text-xs text-platinum-500">{step.hint}</span>
              </span>
              <ArrowRight size={14} className="text-platinum-400" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface ProjectItem { id?: string; name?: string; type?: string; hostCount?: number; [key: string]: unknown; }
export interface ProjectStats { completed?: number; inProgress?: number; total?: number; issues?: number; byType?: Record<string, number>; [key: string]: unknown; }

export default function Projects() {
  const { user } = useAuth();
  const [data, setData] = useState<{ projects: ProjectItem[]; stats: ProjectStats }>({ projects: [], stats: { byType: {} } });
  const [credentials, setCredentials] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [type, setType] = useState('all');

  useEffect(() => {
    Promise.all([api.listProjects(), api.listCredentials().catch(() => ({ credentials: [] }))])
      .then(([projects, creds]) => { setData(projects); setCredentials(creds.credentials); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const projects = data.projects || [];
  const filtered = useMemo(() => projects.filter((p) => (type === 'all' || (p.type || 'kubernetes') === type) && (!query.trim() || (p.name || '').toLowerCase().includes(query.toLowerCase()))), [projects, type, query]);
  const counts: Record<string, number> = (data.stats?.byType as Record<string, number>) || {};
  const stats = data.stats || ({} as ProjectStats);
  const hostCount = projects.reduce((sum, p) => sum + (p.hostCount || 0), 0);

  const pill = (key: any, label: any, count: any) => (
    <button key={key} onClick={() => setType(key)} aria-pressed={type === key}
      className={`rounded-full px-3.5 py-1.5 text-sm font-medium transition ${type === key ? 'bg-mocha-600 text-white shadow-sm' : 'bg-white text-platinum-700 ring-1 ring-inset ring-platinum-300 hover:bg-lavender-100'}`}>
      {label} <span className={type === key ? 'text-platinum-200' : 'text-platinum-400'}>{count}</span>
    </button>
  );

  return (
    <div className="w-full px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
      <section className="kf-hero relative overflow-hidden rounded-3xl bg-gradient-to-br from-mocha-700 via-mocha-800 to-lavender-900 px-6 py-7 text-white shadow-soft sm:px-8 sm:py-9">
        <div className="kf-grid-overlay absolute inset-0 opacity-30" aria-hidden />
        <div className="relative z-10 flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-platinum-100 ring-1 ring-inset ring-white/20"><Sparkles size={12} /> Your infrastructure workspace</span>
            <h1 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">Hello, {user?.name?.split(' ')[0]}</h1>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-platinum-200">Connect hosts, choose a workflow, and let KubeForge AI repair, install and verify — without losing visibility of what ran.</p>
            <div className="mt-5 flex flex-wrap gap-2.5">
              <Link to="/projects/new" className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-mocha-800 transition hover:bg-lavender-100"><Plus size={15} /> New project</Link>
              <Link to="/vault" className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-4 py-2.5 text-sm font-medium text-white ring-1 ring-inset ring-white/20 transition hover:bg-white/15"><KeyRound size={15} /> Manage Vault</Link>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 text-xs text-platinum-200">
            <span className="rounded-full bg-white/10 px-3 py-1.5 ring-1 ring-inset ring-white/15">{stats.completed || 0} ready</span>
            <span className="rounded-full bg-white/10 px-3 py-1.5 ring-1 ring-inset ring-white/15">{stats.inProgress || 0} in progress</span>
            <span className="rounded-full bg-white/10 px-3 py-1.5 ring-1 ring-inset ring-white/15">{credentials.length} credential{credentials.length === 1 ? '' : 's'}</span>
          </div>
        </div>
      </section>

      <div className="mt-5 grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Stat icon={Boxes} label="Projects" value={stats.total || 0} tone="mocha" hint="Across all workflows" />
        <Stat icon={Server} label="Hosts managed" value={hostCount} tone="lavender" hint="Configured in projects" />
        <Stat icon={CheckCircle2} label="Ready" value={stats.completed || 0} tone="green" hint="Completed successfully" />
        <Stat icon={AlertTriangle} label="Needs attention" value={stats.issues || 0} tone="amber" hint="Failed or awaiting approval" />
      </div>

      <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap gap-2">
              {pill('all', 'All', stats.total || 0)}
              {Object.entries(TYPE_META).map(([k, m]) => pill(k, m.short, (counts[k] ?? 0)))}
            </div>
            <div className="relative w-full lg:w-72">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-platinum-400" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects, e.g. production-k8s" aria-label="Search projects" className="kf-input pl-9" />
            </div>
          </div>

          {error && <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">Couldn&apos;t load projects: {error}</div>}

          {loading ? (
            <div className="mt-10 flex justify-center"><Spinner size={22} /></div>
          ) : filtered.length === 0 ? (
            <div className="mt-5 rounded-2xl border border-dashed border-platinum-300 bg-white px-6 py-16 text-center">
              <p className="text-base font-medium text-mocha-900">{projects.length === 0 ? 'No projects yet' : 'Nothing matches'}</p>
              <p className="mt-1 text-sm text-platinum-600">{projects.length === 0 ? 'Start with a Kubernetes setup, a Kerberos setup, or a software installation.' : 'Try another filter or search term.'}</p>
              {projects.length === 0 && <Link to="/projects/new" className="kf-btn-primary mt-5"><Plus size={16} /> Create your first project</Link>}
            </div>
          ) : (
            <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-3">
              {filtered.map((p) => <ProjectCard key={p.id} project={p} />)}
            </div>
          )}
        </div>

        <aside className="space-y-5">
          <Onboarding projects={projects} credentialCount={credentials.length} />
          <section className="kf-card overflow-hidden">
            <div className="border-b border-platinum-100 px-5 py-3.5"><h2 className="text-sm font-semibold text-mocha-900">Quick launch</h2></div>
            <div className="divide-y divide-platinum-100">
              {Object.entries(TYPE_META).map(([key, m]) => (
                <Link key={key} to={`/projects/new?type=${key}`} className="flex items-center gap-3 px-5 py-3 transition hover:bg-lavender-50">
                  <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${m.tile}`}><m.icon size={17} /></span>
                  <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-mocha-900">{m.short}</span><span className="block truncate text-xs text-platinum-500">{m.blurb}</span></span>
                  <ArrowRight size={14} className="text-platinum-400" />
                </Link>
              ))}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
