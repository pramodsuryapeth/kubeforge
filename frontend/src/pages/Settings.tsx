import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';

type BoolKey =
  | 'enabled'
  | 'dynamicInvestigationEnabled'
  | 'dynamicApplyEnabled'
  | 'dynamicKbEnabled'
  | 'highLevelReasoningEnabled'
  | 'highLevelModelReviewEnabled'
  | 'localModelEnabled'
  | 'localEmbeddingsEnabled'
  | 'casesEnabled'
  | 'allowDynamicProbes'
  | 'allowModelReviewLowerConfidenceOnly';

type NumKey = 'maxCases' | 'maxDynamicKbEntries';

type AiSettings = {
  enabled: boolean;
  dynamicInvestigationEnabled: boolean;
  dynamicApplyEnabled: boolean;
  dynamicKbEnabled: boolean;
  highLevelReasoningEnabled: boolean;
  highLevelModelReviewEnabled: boolean;
  localModelEnabled: boolean;
  localModel: string;
  localEmbeddingsEnabled: boolean;
  casesEnabled: boolean;
  maxCases: number;
  maxDynamicKbEntries: number;
  allowDynamicProbes: boolean;
  allowModelReviewLowerConfidenceOnly: boolean;
};

type AiSource = 'mandatory' | 'tenant' | 'platform' | 'env' | 'default';

type SettingsPayload = {
  tenantId: string;
  ai: AiSettings;
  source: Record<string, AiSource>;
  version: number;
  tenantOverrides: Partial<AiSettings>;
  platformDefaults: Partial<AiSettings>;
  mandatoryRestrictions: Partial<AiSettings>;
  envKeys: string[];
  canEditTenant: boolean;
  canEditPlatform: boolean;
};

const DEFAULTS: AiSettings = {
  enabled: true,
  dynamicInvestigationEnabled: true,
  dynamicApplyEnabled: true,
  dynamicKbEnabled: true,
  highLevelReasoningEnabled: true,
  highLevelModelReviewEnabled: false,
  localModelEnabled: true,
  localModel: 'qwen2.5:3b-instruct',
  localEmbeddingsEnabled: false,
  casesEnabled: true,
  maxCases: 250,
  maxDynamicKbEntries: 200,
  allowDynamicProbes: true,
  allowModelReviewLowerConfidenceOnly: true,
};

const BOOL_FIELDS: Array<{ key: BoolKey; label: string; hint: string }> = [
  { key: 'enabled', label: 'AI assistant enabled', hint: 'AI enabled preference. Checks extra-probe gating; not yet a full kill-switch for every diagnosis call.' },
  { key: 'dynamicInvestigationEnabled', label: 'Dynamic investigation', hint: 'Permit model-written read-only probes. Built-in read-only evidence can still run. (env DYNAMIC_INVESTIGATION_ENABLED)' },
  { key: 'dynamicApplyEnabled', label: 'Dynamic apply', hint: 'Allow reversible allow-listed fixes. Still safety-gated + approved. (env DYNAMIC_APPLY_ENABLED)' },
  { key: 'dynamicKbEnabled', label: 'Dynamic knowledge base', hint: 'Approval-gated learned fixes. (env DYNAMIC_KB_ENABLED)' },
  { key: 'highLevelReasoningEnabled', label: 'High-level reasoning', hint: 'Rank hypotheses + extra read-only probe. (env HIGH_LEVEL_REASONING_ENABLED)' },
  { key: 'highLevelModelReviewEnabled', label: 'Model review', hint: 'Model may only pick another retrieved hypothesis / lower confidence. (env HIGH_LEVEL_MODEL_REVIEW_ENABLED)' },
  { key: 'localModelEnabled', label: 'Local model', hint: 'Ollama local model; falls back to retrieval. (env LOCAL_MODEL_ENABLED)' },
  { key: 'localEmbeddingsEnabled', label: 'Local embeddings', hint: 'Semantic reranking. (env LOCAL_EMBEDDINGS_ENABLED)' },
  { key: 'casesEnabled', label: 'Verified cases', hint: 'Sanitised local case learning. (env CASES_ENABLED)' },
  { key: 'allowDynamicProbes', label: 'Allow dynamic probes', hint: 'Permit model-suggested read-only probes. Read-only fallback probes can still run. Safety allow-list still applies.' },
  { key: 'allowModelReviewLowerConfidenceOnly', label: 'Model review may only lower confidence', hint: 'Safety invariant; never writes commands or bypasses safety.' },
];

const NUMBER_FIELDS: Array<{ key: NumKey; label: string; hint: string; max: number }> = [
  { key: 'maxCases', label: 'Max verified cases', hint: 'Per-tenant local learning store cap.', max: 100000 },
  { key: 'maxDynamicKbEntries', label: 'Max dynamic KB entries', hint: 'Approval-gated dynamic knowledge cap.', max: 100000 },
];

const SOURCE_LABEL: Record<AiSource, string> = {
  mandatory: 'mandatory',
  tenant: 'tenant override',
  platform: 'platform default',
  env: 'env default',
  default: 'built-in default',
};

const SOURCE_CLASS: Record<AiSource, string> = {
  mandatory: 'bg-red-100 text-red-700 ring-red-200',
  tenant: 'bg-lavender-200 text-mocha-800 ring-lavender-300',
  platform: 'bg-mocha-600 text-white ring-mocha-600',
  env: 'bg-platinum-200 text-platinum-700 ring-platinum-300',
  default: 'bg-platinum-100 text-platinum-600 ring-platinum-200',
};

function sourceOf(data: SettingsPayload, key: keyof AiSettings): AiSource {
  return data.source?.[key] || 'env';
}

function SourceBadge({ source }: { source: AiSource }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ring-inset ${SOURCE_CLASS[source]}`}>
      {SOURCE_LABEL[source]}
    </span>
  );
}

function effectiveLabel(key: keyof AiSettings, value: unknown) {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return String(value ?? '—');
}

/** Tri-state editor: inherit (key omitted) / on / off. */
function BoolEditor({ value, onChange, disabled, onLabel = 'On', offLabel = 'Off', inheritLabel = 'Inherit' }: {
  value: boolean | undefined;
  onChange: (next: boolean | undefined) => void;
  disabled: boolean;
  onLabel?: string;
  offLabel?: string;
  inheritLabel?: string;
}) {
  return (
    <select
      className="kf-input max-w-[11rem]"
      disabled={disabled}
      value={value === undefined ? 'inherit' : value ? 'on' : 'off'}
      onChange={(e) => {
        const v = e.target.value;
        onChange(v === 'inherit' ? undefined : v === 'on');
      }}
    >
      <option value="inherit">{inheritLabel}</option>
      <option value="on">{onLabel}</option>
      <option value="off">{offLabel}</option>
    </select>
  );
}

export default function Settings() {
  const { user }: any = useAuth();
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [tenantDraft, setTenantDraft] = useState<Partial<AiSettings>>({});
  const [platformDraft, setPlatformDraft] = useState<Partial<AiSettings>>({});
  const [mandatoryDraft, setMandatoryDraft] = useState<Partial<AiSettings>>({});
  const [tab, setTab] = useState<'tenant' | 'platform'>('tenant');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const applyPayload = useCallback((d: SettingsPayload) => {
    setData({ ...d, ai: { ...DEFAULTS, ...(d.ai || {}) } });
    setTenantDraft({ ...(d.tenantOverrides || {}) });
    setPlatformDraft({ ...(d.platformDefaults || {}) });
    setMandatoryDraft({ ...(d.mandatoryRestrictions || {}) });
  }, []);

  const reload = useCallback(async () => {
    const d = await api.aiSettings();
    applyPayload(d as SettingsPayload);
  }, [applyPayload]);

  useEffect(() => {
    let cancelled = false;
    api.aiSettings()
      .then((d: SettingsPayload) => { if (!cancelled) applyPayload(d); })
      .catch((e: any) => { if (!cancelled) setError(e.message || 'Failed to load settings'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [applyPayload]);

  const canEditPlatform = Boolean(data?.canEditPlatform);
  const canEditTenant = Boolean(data?.canEditTenant);

  const tenantDirty = useMemo(() => JSON.stringify(tenantDraft) !== JSON.stringify(data?.tenantOverrides || {}), [tenantDraft, data]);
  const platformDirty = useMemo(
    () => JSON.stringify(platformDraft) !== JSON.stringify(data?.platformDefaults || {})
      || JSON.stringify(mandatoryDraft) !== JSON.stringify(data?.mandatoryRestrictions || {}),
    [platformDraft, mandatoryDraft, data],
  );

  function setDraftValue(
    setter: (updater: (prev: Partial<AiSettings>) => Partial<AiSettings>) => void,
    key: keyof AiSettings,
    value: unknown,
  ) {
    setter((prev) => {
      const next: Partial<AiSettings> = { ...prev };
      (next as Record<string, unknown>)[key] = value;
      return next;
    });
  }

  function clearDraftValue(
    setter: (updater: (prev: Partial<AiSettings>) => Partial<AiSettings>) => void,
    key: keyof AiSettings,
  ) {
    setter((prev) => {
      const next: Partial<AiSettings> = { ...prev };
      delete (next as Record<string, unknown>)[key];
      return next;
    });
  }

  async function saveTenant() {
    setSaving('tenant'); setMsg(''); setError('');
    try {
      await api.saveAiSettings(tenantDraft);
      await reload();
      setMsg('Tenant overrides saved. They apply to all members of this tenant immediately.');
    } catch (e: any) { setError(e.message || 'Save failed'); }
    finally { setSaving(''); }
  }

  async function resetTenant() {
    setSaving('tenant'); setMsg(''); setError('');
    try {
      await api.resetAiSettings();
      await reload();
      setMsg('Tenant overrides cleared. This tenant now inherits platform/env defaults.');
    } catch (e: any) { setError(e.message || 'Reset failed'); }
    finally { setSaving(''); }
  }

  async function savePlatform() {
    setSaving('platform'); setMsg(''); setError('');
    try {
      await api.savePlatformAiSettings({ defaults: platformDraft, mandatoryRestrictions: mandatoryDraft });
      await reload();
      setMsg('Platform defaults saved. Tenants without overrides inherit them immediately.');
    } catch (e: any) { setError(e.message || 'Save failed'); }
    finally { setSaving(''); }
  }

  if (loading) return <div className="kf-card p-6">Loading…</div>;
  if (!data) return <div className="kf-card border-red-200 p-6 text-sm text-red-700">{error || 'Settings unavailable.'}</div>;

  const editorDisabled = saving !== '';

  return (
    <div className="w-full space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-platinum-900">AI settings</h1>
          <p className="text-sm text-platinum-600">
            Effective configuration for tenant <code className="rounded bg-platinum-100 px-1.5 py-0.5">{data.tenantId}</code>.
            Secrets stay in <code>.env</code>/Vercel and are never sent to the AI service.
          </p>
        </div>
        <span className="rounded-full bg-platinum-100 px-3 py-1 text-xs font-medium text-platinum-700">version {data.version}</span>
      </div>

      <div className="flex gap-2">
        <button
          className={tab === 'tenant' ? 'kf-btn-primary' : 'kf-btn-ghost'}
          onClick={() => { setTab('tenant'); setMsg(''); setError(''); }}
        >
          This tenant
        </button>
        {canEditPlatform && (
          <button
            className={tab === 'platform' ? 'kf-btn-primary' : 'kf-btn-ghost'}
            onClick={() => { setTab('platform'); setMsg(''); setError(''); }}
          >
            Platform defaults
          </button>
        )}
      </div>

      {!canEditTenant && tab === 'tenant' && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          You have read-only access. An operator, approver, reviewer or admin can change tenant overrides.
        </div>
      )}

      {tab === 'tenant' && (
        <section className="kf-card p-4 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
            <div>
              <h2 className="font-semibold">Tenant overrides</h2>
              <p className="text-xs text-platinum-500">Leave a field on “Inherit” to use the platform/env value. Explicit off/0 is respected.</p>
            </div>
            {tenantDirty && <span className="text-xs font-medium text-amber-700">Unsaved changes</span>}
          </div>

          {BOOL_FIELDS.map((f) => {
            const effective = data.ai[f.key];
            const source = sourceOf(data, f.key);
            return (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective <strong className="text-platinum-900">{effectiveLabel(f.key, effective)}</strong></span>
                  <SourceBadge source={source} />
                </div>
                <BoolEditor
                  value={tenantDraft[f.key]}
                  disabled={!canEditTenant || editorDisabled}
                  onChange={(next) => (next === undefined ? clearDraftValue(setTenantDraft, f.key) : setDraftValue(setTenantDraft, f.key, next))}
                />
              </div>
            );
          })}

          {NUMBER_FIELDS.map((f) => {
            const effective = data.ai[f.key];
            const source = sourceOf(data, f.key);
            const draft = tenantDraft[f.key];
            return (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective <strong className="text-platinum-900">{effectiveLabel(f.key, effective)}</strong></span>
                  <SourceBadge source={source} />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    className="kf-input"
                    type="number"
                    min={0}
                    max={f.max}
                    placeholder={`inherit (${effective})`}
                    disabled={!canEditTenant || editorDisabled}
                    value={draft === undefined ? '' : String(draft)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw === '') return clearDraftValue(setTenantDraft, f.key);
                      setDraftValue(setTenantDraft, f.key, Number(raw));
                    }}
                  />
                </div>
              </div>
            );
          })}

          <div className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
            <div>
              <p className="text-sm font-medium text-platinum-900">Local model</p>
              <p className="text-xs text-platinum-500">Model name forwarded to the AI service. No URL or secret can be set here.</p>
            </div>
            <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
              <span>effective <strong className="text-platinum-900">{effectiveLabel('localModel', data.ai.localModel)}</strong></span>
              <SourceBadge source={sourceOf(data, 'localModel')} />
            </div>
            <input
              className="kf-input"
              placeholder={`inherit (${data.ai.localModel})`}
              disabled={!canEditTenant || editorDisabled}
              value={tenantDraft.localModel === undefined ? '' : tenantDraft.localModel}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw.trim() === '') return clearDraftValue(setTenantDraft, 'localModel');
                setDraftValue(setTenantDraft, 'localModel', raw);
              }}
            />
          </div>

          {canEditTenant && (
            <div className="flex flex-wrap items-center gap-2 border-t border-platinum-100 pt-4">
              <button className="kf-btn-primary" onClick={saveTenant} disabled={editorDisabled}>
                {saving === 'tenant' ? 'Saving…' : 'Save tenant overrides'}
              </button>
              <button className="kf-btn-ghost" onClick={resetTenant} disabled={editorDisabled}>Reset to inherited</button>
            </div>
          )}
        </section>
      )}

      {tab === 'platform' && canEditPlatform && (
        <div className="space-y-4">
          <section className="kf-card p-4 space-y-1">
            <div className="pb-2">
              <h2 className="font-semibold">Platform defaults</h2>
              <p className="text-xs text-platinum-500">Global defaults for every tenant that has no override. Fields on “Inherit” use the env/default value.</p>
            </div>
            {BOOL_FIELDS.map((f) => (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective here <strong className="text-platinum-900">{effectiveLabel(f.key, data.ai[f.key])}</strong></span>
                  <SourceBadge source={sourceOf(data, f.key)} />
                </div>
                <BoolEditor
                  value={platformDraft[f.key]}
                  disabled={editorDisabled}
                  inheritLabel="Inherit env"
                  onChange={(next) => (next === undefined ? clearDraftValue(setPlatformDraft, f.key) : setDraftValue(setPlatformDraft, f.key, next))}
                />
              </div>
            ))}
            {NUMBER_FIELDS.map((f) => (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective here <strong className="text-platinum-900">{effectiveLabel(f.key, data.ai[f.key])}</strong></span>
                  <SourceBadge source={sourceOf(data, f.key)} />
                </div>
                <input
                  className="kf-input"
                  type="number"
                  min={0}
                  max={f.max}
                  placeholder={`inherit (${data.ai[f.key]})`}
                  disabled={editorDisabled}
                  value={platformDraft[f.key] === undefined ? '' : String(platformDraft[f.key])}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === '') return clearDraftValue(setPlatformDraft, f.key);
                    setDraftValue(setPlatformDraft, f.key, Number(raw));
                  }}
                />
              </div>
            ))}
            <div className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
              <div>
                <p className="text-sm font-medium text-platinum-900">Local model</p>
                <p className="text-xs text-platinum-500">Platform default model name. No URL or secret can be set here.</p>
              </div>
              <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                <span>effective here <strong className="text-platinum-900">{data.ai.localModel}</strong></span>
                <SourceBadge source={sourceOf(data, 'localModel')} />
              </div>
              <input
                className="kf-input"
                placeholder={`inherit (${data.ai.localModel})`}
                disabled={editorDisabled}
                value={platformDraft.localModel === undefined ? '' : platformDraft.localModel}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw.trim() === '') return clearDraftValue(setPlatformDraft, 'localModel');
                  setDraftValue(setPlatformDraft, 'localModel', raw);
                }}
              />
            </div>
          </section>

          <section className="kf-card p-4 space-y-1">
            <div className="pb-2">
              <h2 className="font-semibold">Mandatory restrictions</h2>
              <p className="text-xs text-platinum-500">
                Applied last and cannot be overridden by any tenant. Use only for hard platform policy
                (for example force dynamic apply off everywhere).
              </p>
            </div>
            {BOOL_FIELDS.map((f) => (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective here <strong className="text-platinum-900">{effectiveLabel(f.key, data.ai[f.key])}</strong></span>
                  <SourceBadge source={sourceOf(data, f.key)} />
                </div>
                <BoolEditor
                  value={mandatoryDraft[f.key]}
                  disabled={editorDisabled}
                  inheritLabel="Not enforced"
                  onLabel="Force on"
                  offLabel="Force off"
                  onChange={(next) => (next === undefined ? clearDraftValue(setMandatoryDraft, f.key) : setDraftValue(setMandatoryDraft, f.key, next))}
                />
              </div>
            ))}
            {NUMBER_FIELDS.map((f) => (
              <div key={f.key} className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
                <div>
                  <p className="text-sm font-medium text-platinum-900">{f.label}</p>
                  <p className="text-xs text-platinum-500">{f.hint}</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                  <span>effective here <strong className="text-platinum-900">{effectiveLabel(f.key, data.ai[f.key])}</strong></span>
                  <SourceBadge source={sourceOf(data, f.key)} />
                </div>
                <input
                  className="kf-input"
                  type="number"
                  min={0}
                  max={f.max}
                  placeholder="not enforced"
                  disabled={editorDisabled}
                  value={mandatoryDraft[f.key] === undefined ? '' : String(mandatoryDraft[f.key])}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === '') return clearDraftValue(setMandatoryDraft, f.key);
                    setDraftValue(setMandatoryDraft, f.key, Number(raw));
                  }}
                />
              </div>
            ))}
            <div className="grid gap-3 border-t border-platinum-100 py-3 sm:grid-cols-[1fr_auto_11rem] sm:items-center">
              <div>
                <p className="text-sm font-medium text-platinum-900">Local model</p>
                <p className="text-xs text-platinum-500">Force a model name for every tenant.</p>
              </div>
              <div className="flex items-center gap-2 text-xs text-platinum-600 sm:justify-end">
                <span>effective here <strong className="text-platinum-900">{data.ai.localModel}</strong></span>
                <SourceBadge source={sourceOf(data, 'localModel')} />
              </div>
              <input
                className="kf-input"
                placeholder="not enforced"
                disabled={editorDisabled}
                value={mandatoryDraft.localModel === undefined ? '' : mandatoryDraft.localModel}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw.trim() === '') return clearDraftValue(setMandatoryDraft, 'localModel');
                  setDraftValue(setMandatoryDraft, 'localModel', raw);
                }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-platinum-100 pt-4">
              <button className="kf-btn-primary" onClick={savePlatform} disabled={editorDisabled}>
                {saving === 'platform' ? 'Saving…' : 'Save platform settings'}
              </button>
              {platformDirty && <span className="text-xs font-medium text-amber-700">Unsaved changes</span>}
            </div>
          </section>
        </div>
      )}

      {msg && <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{msg}</p>}
      {error && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <section className="kf-card p-4">
        <h2 className="font-semibold">Where values come from</h2>
        <p className="text-xs text-platinum-500">
          Precedence: mandatory restriction → tenant override → platform default → <code>.env</code> → built-in default.
          Infrastructure secrets (<code>AI_ADMIN_TOKEN</code>, <code>JWT_SECRET</code>, vault keys, URLs) are never configurable here.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {(['mandatory', 'tenant', 'platform', 'env', 'default'] as AiSource[]).map((s) => (
            <span key={s} className="flex items-center gap-1.5 text-xs text-platinum-600"><SourceBadge source={s} /> {SOURCE_LABEL[s]}</span>
          ))}
        </div>
      </section>

      <section className="kf-card p-4">
        <h2 className="font-semibold">Environment keys (non-secret; set in .env / Vercel)</h2>
        <p className="text-xs text-platinum-500">Secrets are not exposed by this API.</p>
        <ul className="mt-2 grid gap-1 text-xs text-platinum-700 sm:grid-cols-2 lg:grid-cols-3">
          {data.envKeys.map((k) => <li key={k}><code>{k}</code></li>)}
        </ul>
      </section>
    </div>
  );
}
