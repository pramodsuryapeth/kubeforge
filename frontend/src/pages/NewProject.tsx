import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check } from 'lucide-react';
import { api } from '../api/client.js';
import type { ApiRecord, Project, ProjectType } from '../types.js';
import { TYPE_META } from '../components/ui.jsx';

const PROJECT_TYPES: ProjectType[] = ['kubernetes', 'kerberos', 'software'];
const isProjectType = (value: string | null): value is ProjectType => value !== null && PROJECT_TYPES.includes(value as ProjectType);
import VMTable from '../components/VMTable.jsx';
import CreateProject from './CreateProject.jsx';
import { AI_MODELS, KERBEROS_HOST_ROLES } from '../config/options.js';

export default function NewProject() {
  const [searchParams] = useSearchParams();
  const requestedType = searchParams.get('type');
  const [type, setType] = useState<ProjectType | null>(isProjectType(requestedType) ? requestedType : null);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [aiModel, setAiModel] = useState(AI_MODELS[0]);
  const [hosts, setHosts] = useState<ApiRecord[]>([]);
  const [credentialOptions, setCredentialOptions] = useState<ApiRecord[]>([]);
  const [kerberosSetup, setKerberosSetup] = useState({ domain_fqdn: 'corp.example.com', netbios_name: 'CORP', dsrm_password: '', backend_url: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.listCredentials().then((data) => setCredentialOptions(data.credentials)).catch(() => {});
    api.installCatalog().then((data) => {
      if (data.publicBaseUrl) setKerberosSetup((s) => ({ ...s, backend_url: s.backend_url || data.publicBaseUrl }));
    }).catch(() => {});
  }, []);

  const setSetup = (field: any) => (e: any) => setKerberosSetup((s) => ({ ...s, [field]: e.target.value }));

  async function createSimple(e: any) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      // Software/Kerberos hosts are entered here, the same way Kubernetes nodes
      // are entered on the Create Project form. They can still be added later.
      const payload: ApiRecord = { type, name, description, aiModel, vms: hosts };
      if (type === 'kerberos') payload.kerberosSetup = kerberosSetup;
      const p = await api.createProject(payload);
      navigate(`/projects/${p.id}`);
    } catch (err) { setError([err.message, ...(err.details || [])].join(' — ')); } finally { setBusy(false); }
  }

  return (
    <div className="w-full px-4 py-8 sm:px-6 lg:px-8">
      <Link to="/" className="inline-flex items-center gap-1 text-sm text-platinum-600 hover:text-mocha-700"><ArrowLeft size={14} /> Projects</Link>
      <h1 className="mt-2 text-2xl font-semibold text-mocha-900">New project</h1>
      <p className="mt-1 text-sm text-platinum-600">What do you want to set up?</p>

      <div className="mt-6 grid gap-4 md:grid-cols-3" role="radiogroup" aria-label="Project type">
        {Object.entries(TYPE_META).map(([key, m]) => {
          const active = type === key;
          return (
            <button key={key} role="radio" aria-checked={active} onClick={() => { if (isProjectType(key)) setType(key); }}
              className={`relative rounded-2xl border bg-white p-5 text-left shadow-soft transition hover:-translate-y-0.5 ${active ? `border-transparent ring-2 ${m.ring}` : 'border-platinum-200'}`}>
              {active && <span className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-mocha-600 text-white"><Check size={12} /></span>}
              <span className={`flex h-11 w-11 items-center justify-center rounded-xl ${m.tile}`}><m.icon size={22} /></span>
              <h2 className="mt-4 text-base font-semibold text-mocha-900">{m.label}</h2>
              <p className="mt-1 text-sm text-platinum-600">{m.blurb}</p>
            </button>
          );
        })}
      </div>

      {type && type !== 'kubernetes' && (
        <form onSubmit={createSimple} className="kf-card mt-6 space-y-6 p-6">
          <div>
            <h2 className="text-sm font-semibold text-mocha-900">Project details</h2>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label><span className="kf-label">Project name</span>
                <input id="pname" required autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={type === 'software' ? 'prod-web-tier' : 'corp-ad-production'} className="kf-input" /></label>
              <label><span className="kf-label">AI assistant</span>
                <select value={aiModel} onChange={(e) => setAiModel(e.target.value)} className="kf-input" aria-label="AI assistant">
                  {AI_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
                </select></label>
              <label className="sm:col-span-2"><span className="kf-label">Description <span className="font-normal text-platinum-500">(optional)</span></span>
                <input id="pdesc" maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} className="kf-input" /></label>
            </div>
          </div>

          {type === 'kerberos' && (
            <section>
              <h2 className="text-sm font-semibold text-mocha-900">Kerberos setup</h2>
              <p className="mb-3 mt-1 text-xs text-platinum-500">Saved with the project — the setup wizard reuses these details, so you only enter them once.</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <label><span className="kf-label">Domain (FQDN) <span className="text-red-600">*</span></span>
                  <input required value={kerberosSetup.domain_fqdn} onChange={setSetup('domain_fqdn')} placeholder="corp.example.com" className="kf-input" /></label>
                <label><span className="kf-label">NetBIOS name <span className="text-red-600">*</span></span>
                  <input required maxLength={15} value={kerberosSetup.netbios_name} onChange={setSetup('netbios_name')} placeholder="CORP" className="kf-input" /></label>
                <label><span className="kf-label">DSRM (safe-mode) password <span className="text-red-600">*</span></span>
                  <input required type="password" minLength={8} autoComplete="new-password" value={kerberosSetup.dsrm_password} onChange={setSetup('dsrm_password')} className="kf-input" /></label>
                <label><span className="kf-label">Backend URL, as the DC can reach it</span>
                  <input value={kerberosSetup.backend_url} onChange={setSetup('backend_url')} placeholder="http://10.0.0.5:5000" className="kf-input" /></label>
              </div>
              <p className="mt-2 text-xs text-platinum-500">The DSRM password is encrypted before it is stored and is never sent back to the browser.</p>
            </section>
          )}

          <section>
            <h2 className="text-sm font-semibold text-mocha-900">Hosts</h2>
            <p className="mb-3 mt-1 text-xs text-platinum-500">
              Add hosts now, just like the Kubernetes node table. You can also add more on the project page later (up to 100).
            </p>
            <VMTable simple vms={hosts} onChange={setHosts} credentialOptions={credentialOptions} roles={type === 'kerberos' ? KERBEROS_HOST_ROLES : null} />
          </section>
          <p className="text-xs text-platinum-500">
            {type === 'software' ? 'After creating the project, tick the hosts you want and pick what to install.' : 'Pick each host’s role here — the DC role is the one shown in the domain controller dropdown.'}
          </p>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <button type="submit" disabled={busy || !name.trim()} className="kf-btn-primary">{busy ? 'Creating…' : 'Create project'}</button>
        </form>
      )}

      {type === 'kubernetes' && <div className="mt-6"><CreateProject embedded /></div>}
    </div>
  );
}
