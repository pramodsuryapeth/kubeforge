import { Link } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import StatusBadge from './StatusBadge.jsx';
import { TYPE_META, TypeBadge } from './ui.jsx';

export default function ProjectCard({ project }: any) {
  const type = project.type || 'kubernetes';
  const meta = (TYPE_META as Record<string, typeof TYPE_META.kubernetes>)[type] || TYPE_META.kubernetes;
  const Icon = meta.icon;

  return (
    <Link to={`/projects/${project.id}`} className="group relative block overflow-hidden rounded-2xl border border-platinum-200 bg-white shadow-soft transition duration-200 hover:-translate-y-1 hover:border-lavender-300 hover:shadow-lg">
      <span className={`absolute inset-y-0 left-0 w-1.5 ${meta.stripe}`} aria-hidden />
      <div className="p-5 pl-6">
        <div className="flex items-start justify-between gap-2">
          <TypeBadge type={type} />
          <StatusBadge status={project.status} />
        </div>

        <div className="mt-4 flex items-start gap-3">
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${meta.tile}`}><Icon size={18} /></span>
          <div className="min-w-0">
            <h3 className="truncate text-base font-semibold text-mocha-900">{project.name}</h3>
            <p className="mt-0.5 truncate text-xs text-platinum-600">
              {type === 'kubernetes' ? `${project.kubernetesVersion} · ${project.provisioningMethod} · ${project.cni}` : (project.description || meta.blurb)}
            </p>
          </div>
        </div>

        <div className="mt-4 flex items-center justify-between gap-2 rounded-xl bg-platinum-50 px-3 py-2 text-xs">
          <span className="truncate font-medium text-mocha-700">{project.nodeSummary || `${project.hostCount || 0} host${project.hostCount === 1 ? '' : 's'}`}</span>
          {project.openIssues > 0 && <span className="shrink-0 font-medium text-amber-700">{project.openIssues} issue{project.openIssues > 1 ? 's' : ''}</span>}
        </div>

        <div className="mt-4 flex items-center justify-between border-t border-platinum-100 pt-3 text-[11px] text-platinum-500">
          <span>Updated {new Date(project.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-lavender-100 text-lavender-700 opacity-0 transition group-hover:opacity-100"><ArrowUpRight size={13} /></span>
        </div>
      </div>
    </Link>
  );
}
