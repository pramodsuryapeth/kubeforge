import mod_15 from '../services/shellQuote.ts';
const { shellSingleQuote } = mod_15;

const BASE = '/opt/kubeforge';
const rootOf = (id: any) => `${BASE}/${id}`;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function parseJson(text: string, fallback: unknown = null): unknown {
  try { return JSON.parse(text); } catch { return fallback; }
}

/** Splits "@@KF:name\n...body..." output into { name: body }. */
function sections(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let name: string | null = null;
  let buf: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^@@KF:(.+)$/.exec(line);
    if (m) { if (name) out[name] = buf.join('\n').trim(); name = m[1] ?? ''; buf = []; } else buf.push(line);
  }
  if (name) out[name] = buf.join('\n').trim();
  return out;
}

interface AuditStep {
  step: string;
  status: string;
  detail: string;
  time: unknown;
}

/** Every vendor script audits differently (jsonl, JSON array, single object). Normalise to steps. */
function parseAudit(text: string): AuditStep[] {
  if (!text) return [];
  let items: unknown[] = [];
  const whole = parseJson(text);
  if (Array.isArray(whole)) items = whole;
  else if (whole && typeof whole === 'object') items = [whole];
  else items = text.split('\n').map((l) => parseJson(l.trim())).filter(Boolean);
  return items.map((e) => {
    const obj = asRecord(e);
    return {
      step: String(obj.step || obj.event || obj.command || obj.action || obj.name || 'step').slice(0, 200),
      status: String(obj.result || obj.status || obj.outcome || 'info').toLowerCase(),
      detail: String(obj.detail || obj.details || obj.message || obj.error || obj.output || '').slice(0, 400),
      time: obj.time || obj.timestamp || obj.timestamp_utc || obj.started_at || null,
    };
  });
}

function parseHistory(text: string): unknown[] {
  return (text || '').split('\n').map((l) => parseJson(l.trim())).filter(Boolean);
}

function listeningPorts(text: string): Set<number> {
  const set = new Set<number>();
  for (const l of (text || '').split('\n')) {
    const m = /:(\d+)\s*$/.exec(l.trim());
    if (m) set.add(Number(m[1]));
  }
  return set;
}

function withListeningPorts(meta: Record<string, unknown>, listening: Set<number>) {
  const ports = Array.isArray(meta.ports) ? meta.ports : [];
  return ports.map((p) => {
    const port = asRecord(p);
    return { ...port, listening: listening.has(Number(port.port)) };
  });
}

/** Full picture of one installation. Returns null when nothing has ever been prepared for it. */
async function readInstallation(r: any, id: any) {
  const R = rootOf(id);
  const q = shellSingleQuote(R);
  const cmd = `
R=${q}
sec(){ echo "@@KF:$1"; }
[ -f "$R/meta.json" ] || { echo "@@KF:none"; exit 0; }
sec meta; cat "$R/meta.json"; echo
sec status; f="$(ls -1t "$R"/status/*.json 2>/dev/null | grep -v '/runner.json$' | head -1)"; [ -n "$f" ] && cat "$f"; echo
sec runner; cat "$R/status/runner.json" 2>/dev/null; echo
sec solution; cat "$R/solution.json" 2>/dev/null; echo
sec history; tail -n 200 "$R/history.jsonl" 2>/dev/null
sec auditfile; ls -1t "$R"/audit/* "$R"/logs/*.jsonl 2>/dev/null | head -1
sec audit; f="$(ls -1t "$R"/audit/* "$R"/logs/*.jsonl 2>/dev/null | head -1)"; [ -n "$f" ] && tail -n 300 "$f"
sec logfile; ls -1t "$R"/logs/*.log 2>/dev/null | head -1
sec log; f="$(ls -1t "$R"/logs/*.log 2>/dev/null | head -1)"; [ -n "$f" ] && tail -n 120 "$f"
sec ports; ss -ltnH 2>/dev/null | awk '{print $4}'
`;
  const res = await r.sh(cmd);
  const s = sections(res.stdout);
  if (s.none !== undefined || !s.meta) return null;
  const meta = asRecord(parseJson(s.meta, {}));
  const status = parseJson(s.status ?? '', null);
  const listening = listeningPorts(s.ports ?? '');
  return {
    software: id,
    meta,
    status,
    runner: parseJson(s.runner ?? '', null),
    solution: parseJson(s.solution ?? '', null),
    history: parseHistory(s.history ?? ''),
    steps: parseAudit(s.audit ?? ''),
    auditFile: s.auditfile || null,
    logFile: s.logfile || null,
    logTail: s.log ? s.log.split('\n') : [],
    ports: withListeningPorts(meta, listening),
  };
}

/** Light listing for the VM overview: meta + last exit code for every software ever prepared on the VM. */
async function listInstallations(r: any) {
  const cmd = `
for d in ${BASE}/*/; do
  [ -f "$d/meta.json" ] || continue
  echo "@@KF:$(basename "$d")"; cat "$d/meta.json"; echo
  echo "@@KF:runner:$(basename "$d")"; cat "$d/status/runner.json" 2>/dev/null; echo
done
echo "@@KF:ports"; ss -ltnH 2>/dev/null | awk '{print $4}'
`;
  const s = sections((await r.sh(cmd)).stdout);
  const listening = listeningPorts(s.ports ?? '');
  return Object.keys(s)
    .filter((k) => k !== 'ports' && !k.startsWith('runner:'))
    .map((id) => {
      const meta = asRecord(parseJson(s[id] ?? '', {}));
      return { software: id, meta, runner: parseJson(s[`runner:${id}`] ?? '', null), ports: withListeningPorts(meta, listening) };
    });
}

async function writeMeta(r: any, id: any, meta: any) {
  await r.writeFile(`${rootOf(id)}/meta.json`, `${JSON.stringify({ ...meta, updatedAt: new Date().toISOString() }, null, 2)}\n`, '0644');
}

async function appendHistory(r: any, id: any, type: any, message: any, data = {}) {
  const line = `${JSON.stringify({ time: new Date().toISOString(), type, message, ...data })}\n`;
  const q = shellSingleQuote(`${rootOf(id)}/history.jsonl`);
  await r.sh(`mkdir -p ${shellSingleQuote(rootOf(id))} && base64 -d >> ${q}`, { stdin: `${Buffer.from(line).toString('base64')}\n` });
}

/** Latest AI error/solution record. Kept on the VM so operators can audit what happened without MongoDB. */
async function writeSolution(r: any, id: any, record: any) {
  await r.writeFile(`${rootOf(id)}/solution.json`, `${JSON.stringify(record, null, 2)}\n`, '0644');
}

export default { BASE, rootOf, readInstallation, listInstallations, writeMeta, appendHistory, writeSolution, parseAudit, parseHistory, sections, parseJson };

export { BASE };
export { rootOf };
export { readInstallation };
export { listInstallations };
export { writeMeta };
export { appendHistory };
export { writeSolution };
export { parseAudit };
export { parseHistory };
export { sections };
export { parseJson };
