import { useState } from 'react';
import { X } from 'lucide-react';
import { AI_MODELS, CNI_OPTIONS, describeCniSupport, PROVISIONING_METHODS } from '../config/options.js';

/** Modal behind the project three-dot menu's "Edit project" action. */
export default function EditProject({ project, onSave, onClose }: any) {
  const [form, setForm] = useState({
    name: project.name,
    description: project.description || '',
    aiModel: project.aiModel || AI_MODELS[0],
    kubernetesVersion: project.kubernetesVersion || 'v1.34.1',
    provisioningMethod: project.provisioningMethod || PROVISIONING_METHODS[0],
    cni: project.cni || CNI_OPTIONS[0],
    podCidr: project.podCidr || '10.244.0.0/16',
    serviceCidr: project.serviceCidr || '10.96.0.0/12',
  });
  const [errors, setErrors] = useState([]);
  const [busy, setBusy] = useState(false);
  const isKubernetes = project.type === 'kubernetes';

  async function submit(e: any) {
    e.preventDefault();
    setBusy(true); setErrors([]);
    const payload = {
      name: form.name.trim(),
      description: form.description,
      aiModel: form.aiModel,
    };
    if (isKubernetes) {
      Object.assign(payload, {
        kubernetesVersion: form.kubernetesVersion,
        provisioningMethod: form.provisioningMethod,
        cni: form.cni,
        podCidr: form.podCidr.trim(),
        serviceCidr: form.serviceCidr.trim(),
      });
    }
    try {
      await onSave(payload);
      onClose();
    } catch (err) {
      setErrors(err.details?.length ? err.details : [err.message]);
    } finally { setBusy(false); }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-mocha-900/50 p-4" role="dialog" aria-modal="true" aria-label="Edit project">
      <form onSubmit={submit} className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-soft">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-mocha-900">Edit project</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-platinum-500 hover:bg-platinum-100"><X size={18} /></button>
        </div>
        <div className="mt-5 space-y-4">
          <label><span className="kf-label">Project name</span><input required maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="kf-input" /></label>
          <label><span className="kf-label">Description</span><input maxLength={500} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className="kf-input" /></label>
          <label><span className="kf-label">AI assistant</span>
            <select value={form.aiModel} onChange={(e) => setForm({ ...form, aiModel: e.target.value })} className="kf-input">
              {AI_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select></label>

          {isKubernetes && (
            <>
              <label><span className="kf-label">Kubernetes version</span><input value={form.kubernetesVersion} onChange={(e) => setForm({ ...form, kubernetesVersion: e.target.value })} className="kf-input" /></label>
              <label><span className="kf-label">Provisioning method</span>
                <select value={form.provisioningMethod} onChange={(e) => setForm({ ...form, provisioningMethod: e.target.value })} className="kf-input">
                  {PROVISIONING_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                  {project.provisioningMethod && !PROVISIONING_METHODS.includes(project.provisioningMethod) && (
                    <option value={project.provisioningMethod}>{project.provisioningMethod} (retired)</option>
                  )}
                </select></label>
              <label><span className="kf-label">CNI plugin</span>
                <select value={form.cni} onChange={(e) => setForm({ ...form, cni: e.target.value })} className="kf-input">
                  {CNI_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select></label>
              <p className="rounded-lg bg-platinum-100 px-3 py-2 text-xs text-platinum-600">{describeCniSupport(form.provisioningMethod, form.cni) || 'Choose a supported method and CNI.'}</p>
              <div className="grid grid-cols-2 gap-3">
                <label><span className="kf-label">Pod CIDR</span><input value={form.podCidr} onChange={(e) => setForm({ ...form, podCidr: e.target.value })} className="kf-input" /></label>
                <label><span className="kf-label">Service CIDR</span><input value={form.serviceCidr} onChange={(e) => setForm({ ...form, serviceCidr: e.target.value })} className="kf-input" /></label>
              </div>
              <p className="text-xs text-platinum-500">Changing the distribution, CNI or CIDRs resets cluster setup state so a stale repair plan cannot be reused.</p>
            </>
          )}
        </div>
        {errors.length > 0 && <ul role="alert" className="mt-4 list-disc space-y-0.5 rounded-lg bg-red-50 p-3 pl-7 text-sm text-red-700">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="kf-btn-ghost">Cancel</button>
          <button type="submit" disabled={busy} className="kf-btn-primary">{busy ? 'Saving…' : 'Save project'}</button>
        </div>
      </form>
    </div>
  );
}
