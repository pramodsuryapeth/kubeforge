import { useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, Info, Lock } from 'lucide-react';
import { api } from '../api/client.js';
import VMTable from '../components/VMTable.jsx';
import { AI_MODELS, CNI_OPTIONS, describeCniSupport, KUBERNETES_HOST_ROLES, PROVISIONING_METHODS } from '../config/options.js';

const ENVIRONMENTS = ['On-Premise', 'AWS', 'Azure', 'GCP', 'VMware'];

const initialForm = {
  name: '',
  description: '',
  kubernetesVersion: 'v1.34.1',
  provisioningMethod: 'RKE2',
  cni: 'Calico',
  podCidr: '10.244.0.0/16',
  serviceCidr: '10.96.0.0/12',
  aiModel: AI_MODELS[0],
  environment: ENVIRONMENTS[0],
  tags: '',
  autoApproveRisky: false,
};

export default function CreateProject({ embedded = false }) {
  const navigate = useNavigate();
  const [form, setForm] = useState(initialForm);
  const [credentialOptions, setCredentialOptions] = useState([]);
  const [vms, setVms] = useState([
    { name: 'master-01', ip: '', credentialRef: '', username: '', role: 'Control Plane', os: 'linux', port: 22, winrmHttps: true },
    { name: 'worker-01', ip: '', credentialRef: '', username: '', role: 'Worker', os: 'linux', port: 22, winrmHttps: true },
  ]);
  const [errors, setErrors] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    api.listCredentials().then((data) => {
      setCredentialOptions(data.credentials);
      if (data.credentials.length > 0) {
        const first = data.credentials[0];
        setVms((prev) => prev.map((vm) => ({ ...vm, credentialRef: first.ref, username: first.username })));
      }
    }).catch(() => {});
  }, []);

  const set = (field: any) => (e: any) => setForm((f) => ({ ...f, [field]: e.target.value }));

  async function handleSubmit(e: any) {
    e.preventDefault();
    setSubmitting(true);
    setErrors([]);
    try {
      const payload = {
        ...form,
        tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
        vms,
      };
      const project = await api.createProject(payload);
      navigate(`/projects/${project.id}`);
    } catch (err) {
      setErrors(((err as { details?: any }).details) && ((err as { details?: any }).details).length ? ((err as { details?: any }).details) : [(err instanceof Error ? err.message : String(err))]);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={embedded ? '' : 'w-full px-4 py-8 sm:px-6 lg:px-8'}>
      {!embedded && (
        <>
          <div className="flex items-center gap-2 text-sm text-gray-400">
            <Link to="/" className="inline-flex items-center gap-1 hover:text-gray-600">
              <ArrowLeft size={14} /> Projects
            </Link>
            <span>/</span>
            <span className="text-gray-600">Create Project</span>
          </div>
          <h1 className="mt-2 text-xl font-semibold text-gray-900">Create Kubernetes Setup Project</h1>
          <p className="mt-1 text-sm text-gray-500">Configure your project details and cluster requirements.</p>
        </>
      )}

      {errors.length > 0 && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <ul className="list-disc space-y-0.5 pl-5">
            {errors.map((err) => <li key={err}>{err}</li>)}
          </ul>
        </div>
      )}

      <form onSubmit={handleSubmit} className="mt-6 space-y-6">
        <section className="rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="text-sm font-semibold text-gray-900">1. Project Information</h2>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Project Name" required>
              <input required value={form.name} onChange={set('name')} placeholder="Production-K8s" className={inputClass} />
            </Field>
            <Field label="Cloud / Environment">
              <select value={form.environment} onChange={set('environment')} className={inputClass}>
                {ENVIRONMENTS.map((e) => <option key={e} value={e}>{e}</option>)}
              </select>
            </Field>

            <Field label="Description" full>
              <input value={form.description} onChange={set('description')} placeholder="Production Kubernetes cluster using RKE2" className={inputClass} />
            </Field>

            <Field label="Kubernetes Version" required>
              <input required value={form.kubernetesVersion} onChange={set('kubernetesVersion')} className={inputClass} />
            </Field>
            <Field label="Provisioning Method" required>
              <select value={form.provisioningMethod} onChange={set('provisioningMethod')} className={inputClass}>
                {PROVISIONING_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </Field>

            <Field label="CNI Plugin" required>
              <select value={form.cni} onChange={set('cni')} className={inputClass}>
                {CNI_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <p className="mt-1 text-xs text-slate-500">{describeCniSupport(form.provisioningMethod, form.cni)}</p>
            </Field>
            <Field label="AI Model">
              <select value={form.aiModel} onChange={set('aiModel')} className={inputClass}>
                {AI_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </Field>

            <Field label="Pod CIDR" required>
              <input required value={form.podCidr} onChange={set('podCidr')} className={inputClass} />
            </Field>
            <Field label="Service CIDR" required>
              <input required value={form.serviceCidr} onChange={set('serviceCidr')} className={inputClass} />
            </Field>

            <Field label="Tags (optional)" full>
              <input value={form.tags} onChange={set('tags')} placeholder="production, payments, eu-west" className={inputClass} />
            </Field>
          </div>

          <div className="mt-4 flex gap-2 rounded-lg bg-brand-50 p-3 text-xs text-brand-800">
            <Info size={15} className="mt-0.5 shrink-0" />
            <p><span className="font-medium">KubeForge AI</span> analyzes infrastructure state, helps solve software-installation and Kerberos setup failures, and suggests safe remediation.</p>
          </div>

          <label className="mt-3 flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <input
              type="checkbox"
              checked={form.autoApproveRisky}
              onChange={(e) => setForm((f) => ({ ...f, autoApproveRisky: e.target.checked }))}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
            />
            <span>
              <span className="font-medium">Fully automatic — auto-apply non-destructive high-risk fixes too.</span> Off by default. Low and medium-risk fixes apply automatically with the command shown; hard-blocked actions such as wipe, delete and reboot always require approval.
            </span>
          </label>
        </section>

        <section className="rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-900">
            <Lock size={14} className="text-gray-400" /> 2. Cluster VMs / Hosts
          </h2>
          <div className="mt-4">
            <VMTable vms={vms} onChange={setVms} credentialOptions={credentialOptions} roles={KUBERNETES_HOST_ROLES} />
          </div>
        </section>

        <div className="flex items-center justify-end gap-3">
          <Link to="/" className="rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50">
            Cancel
          </Link>
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60"
          >
            {submitting ? 'Creating…' : 'Create Project'}
          </button>
        </div>
      </form>
    </div>
  );
}

const inputClass = 'w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

function Field({ label, required, full, children }: any) {
  return (
    <label className={`block text-sm ${full ? 'sm:col-span-2' : ''}`}>
      <span className="mb-1 block font-medium text-gray-700">
        {label} {required && <span className="text-red-500">*</span>}
      </span>
      {children}
    </label>
  );
}
