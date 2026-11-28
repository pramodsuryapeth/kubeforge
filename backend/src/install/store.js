/**
 * The VM is the database. Everything KubeForge knows about an installation is read back from
 * /opt/kubeforge/<software>/ on that VM in a single SSH round trip:
 *   meta.json            – what was requested (no secrets): version, instances, ports, accounts, state, attempts
 *   history.jsonl        – append-only record of every attempt, AI diagnosis, fix and outcome
 *   status/*.json        – written by the vendor script itself (name differs per script)
 *   status/runner.json   – exit code of the last run (written by kf-run.sh)
 *   audit/*, logs/*      – the script's own step audit and log
 *   config/*.enc         – encrypted worker-config.json and the full form values
 */
const { shellSingleQuote } = require('../services/shellQuote');

const BASE = '/opt/kubeforge';
const rootOf = (id) => `${BASE}/${id}`;

function parseJson(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}

/** Splits "@@KF:name\n...body..." output into { name: body }. */
function sections(text) {
  const out = {};
  let name = null;
  let buf = [];
  for (const line of text.split('\n')) {
    const m = /^@@KF:(.+)$/.exec(line);
    if (m) { if (name) out[name] = buf.join('\n').trim(); name = m[1]; buf = []; } else buf.push(line);
  }
  if (name) out[name] = buf.join('\n').trim();
  return out;
}

/** Every vendor script audits differently (jsonl, JSON array, single object). Normalise to steps. */
function parseAudit(text) {
  if (!text) return [];
  let items = null;
  const whole = parseJson(text);
  if (Array.isArray(whole)) items = whole;
  else if (whole && typeof whole === 'object') items = [whole];
  else items = text.split('\n').map((l) => parseJson(l.trim())).filter(Boolean);
  return items.map((e) => ({
    step: String(e.step || e.event || e.command || e.action || e.name || 'step').slice(0, 200),
    status: String(e.result || e.status || e.outcome || 'info').toLowerCase(),
    detail: String(e.detail || e.details || e.message || e.error || e.output || '').slice(0, 400),
    time: e.time || e.timestamp || e.timestamp_utc || e.started_at || null,
  }));
}

function parseHistory(text) {
  return (text || '').split('\n').map((l) => parseJson(l.trim())).filter(Boolean);
}

function listeningPorts(text) {
  const set = new Set();
  for (const l of (text || '').split('\n')) {
    const m = /:(\d+)\s*$/.exec(l.trim());
    if (m) set.add(Number(m[1]));
  }
  return set;
}

/** Full picture of one installation. Returns null when nothing has ever been prepared for it. */
async function readInstallation(r, id) {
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
  const meta = parseJson(s.meta, {});
  const status = parseJson(s.status, null);
  const listening = listeningPorts(s.ports);
  return {
    software: id,
    meta,
    status,
    runner: parseJson(s.runner, null),
    solution: parseJson(s.solution, null),
    history: parseHistory(s.history),
    steps: parseAudit(s.audit),
    auditFile: s.auditfile || null,
    logFile: s.logfile || null,
    logTail: s.log ? s.log.split('\n') : [],
    ports: (meta.ports || []).map((p) => ({ ...p, listening: listening.has(p.port) })),
  };
}

/** Light listing for the VM overview: meta + last exit code for every software ever prepared on the VM. */
async function listInstallations(r) {
  const cmd = `
for d in ${BASE}/*/; do
  [ -f "$d/meta.json" ] || continue
  echo "@@KF:$(basename "$d")"; cat "$d/meta.json"; echo
  echo "@@KF:runner:$(basename "$d")"; cat "$d/status/runner.json" 2>/dev/null; echo
done
echo "@@KF:ports"; ss -ltnH 2>/dev/null | awk '{print $4}'
`;
  const s = sections((await r.sh(cmd)).stdout);
  const listening = listeningPorts(s.ports);
  return Object.keys(s)
    .filter((k) => k !== 'ports' && !k.startsWith('runner:'))
    .map((id) => {
      const meta = parseJson(s[id], {});
      return { software: id, meta, runner: parseJson(s[`runner:${id}`], null), ports: (meta.ports || []).map((p) => ({ ...p, listening: listening.has(p.port) })) };
    });
}

async function writeMeta(r, id, meta) {
  await r.writeFile(`${rootOf(id)}/meta.json`, `${JSON.stringify({ ...meta, updatedAt: new Date().toISOString() }, null, 2)}\n`, '0644');
}

async function appendHistory(r, id, type, message, data = {}) {
  const line = `${JSON.stringify({ time: new Date().toISOString(), type, message, ...data })}\n`;
  const q = shellSingleQuote(`${rootOf(id)}/history.jsonl`);
  await r.sh(`mkdir -p ${shellSingleQuote(rootOf(id))} && base64 -d >> ${q}`, { stdin: `${Buffer.from(line).toString('base64')}\n` });
}

/** Latest AI error/solution record. Kept on the VM so operators can audit what happened without MongoDB. */
async function writeSolution(r, id, record) {
  await r.writeFile(`${rootOf(id)}/solution.json`, `${JSON.stringify(record, null, 2)}\n`, '0644');
}

module.exports = { BASE, rootOf, readInstallation, listInstallations, writeMeta, appendHistory, writeSolution, parseAudit, parseHistory, sections, parseJson };
