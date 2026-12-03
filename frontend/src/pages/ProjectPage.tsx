import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { Spinner } from '../components/ui.jsx';
import ProjectDetail from './ProjectDetail.jsx';
import HostsProject from './HostsProject.jsx';

/** One URL per project; the page shown depends on what the project sets up. */
export default function ProjectPage() {
  const { id } = useParams();
  const [project, setProject] = useState<{ type?: string } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => { api.getProject(id!).then(setProject).catch((e) => setError(e instanceof Error ? e.message : String(e))); }, [id]);

  if (error) return <div className="w-full px-4 py-16 text-center"><p className="text-sm text-red-700">{error}</p><Link to="/" className="kf-btn-ghost mt-4">Back to projects</Link></div>;
  if (!project) return <div className="flex justify-center py-20"><Spinner size={24} /></div>;
  if ((project.type || 'kubernetes') === 'kubernetes') return <ProjectDetail />;
  return <HostsProject project={project} onProject={setProject} />;
}
