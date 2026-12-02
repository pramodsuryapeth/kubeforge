import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
const cwd = process.cwd();
const REPORT_DIR = 'coverage';
const SUMMARY = path.join(cwd, REPORT_DIR, 'coverage-summary.json');

const GLOBAL = { lines: 55, funcs: 55, branches: 50 };

// Per-directory floors (percent). Conservative baseline, not an aspiration.
const DIR_FLOORS = {
  'src/install': { lines: 45, funcs: 38, branches: 40 },
  'src/services': { lines: 55, funcs: 45, branches: 45 },
  'src/routes': { lines: 25, funcs: 25, branches: 25 },
  'src/middleware': { lines: 60, funcs: 60, branches: 60 },
  'src/models': { lines: 80, funcs: 45, branches: 60 },
};

// Specific safety-critical modules.
const FILE_FLOORS = {
  'src/services/remediationEngine.ts': { lines: 18, branches: 45 },
  'src/services/evidenceEngine.ts': { lines: 45, funcs: 45, branches: 45 },
  'src/services/safetyEngine.ts': { lines: 70, funcs: 70, branches: 55 },
  'src/install/installer.ts': { lines: 10 },
};

const KEY = ['src/services/remediationEngine.ts', 'src/services/evidenceEngine.ts', 'src/services/safetyEngine.ts'];

function testFiles() {
  return readdirSync('test')
    .filter((name) => name.endsWith('.test.cts') || name.endsWith('.test.mts') || name === 'e2e-routes.cts')
    .map((name) => `test/${name}`)
    .sort();
}

function run() {
  rmSync(path.join(cwd, REPORT_DIR), { recursive: true, force: true });
  const c8 = path.join(cwd, 'node_modules', '.bin', 'c8');
  const res = spawnSync(c8, [
    '--all',
    '--clean',
    '--reporter=text',
    '--reporter=json-summary',
    `--report-dir=${REPORT_DIR}`,
    '--include=src/**',
    process.execPath, '--experimental-strip-types', '--experimental-test-module-mocks', '--test', ...testFiles(),
  ], { cwd, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024 });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  process.stdout.write(out);
  return { testStatus: res.status };
}

function pct(entry) {
  const total = Number(entry?.total) || 0;
  const covered = Number(entry?.covered) || 0;
  if (total === 0) return 100;
  return (covered / total) * 100;
}

function loadCoverage() {
  if (!existsSync(SUMMARY)) return { files: [], global: null };
  const raw = JSON.parse(readFileSync(SUMMARY, 'utf8'));
  const files = [];
  for (const [absolute, summary] of Object.entries(raw)) {
    if (absolute === 'total') continue;
    const rel = path.relative(cwd, absolute).split(path.sep).join('/');
    files.push({
      path: rel,
      lines: pct(summary.lines),
      branches: pct(summary.branches),
      funcs: pct(summary.functions),
      // retain raw totals for accurate directory aggregation
      raw: {
        lines: { total: Number(summary.lines?.total) || 0, covered: Number(summary.lines?.covered) || 0 },
        branches: { total: Number(summary.branches?.total) || 0, covered: Number(summary.branches?.covered) || 0 },
        funcs: { total: Number(summary.functions?.total) || 0, covered: Number(summary.functions?.covered) || 0 },
      },
    });
  }
  const t = raw.total || {};
  const global = {
    lines: Number(t.lines?.pct ?? pct(t.lines)),
    branches: Number(t.branches?.pct ?? pct(t.branches)),
    funcs: Number(t.functions?.pct ?? pct(t.functions)),
  };
  return { files, global };
}

function accumulate(files, prefix) {
  const matching = files.filter((f) => f.path.startsWith(`${prefix}/`) || f.path === prefix);
  if (matching.length === 0) return null;
  const sum = (metric) => matching.reduce((acc, f) => {
    acc.total += f.raw[metric].total;
    acc.covered += f.raw[metric].covered;
    return acc;
  }, { total: 0, covered: 0 });
  const ratio = ({ total, covered }) => (total === 0 ? 100 : (covered / total) * 100);
  return {
    lines: ratio(sum('lines')),
    branches: ratio(sum('branches')),
    funcs: ratio(sum('funcs')),
  };
}

function check(label, actual, floor, failures) {
  if (!actual) return;
  for (const metric of ['lines', 'branches', 'funcs']) {
    const need = floor[metric];
    if (need == null) continue;
    if (actual[metric] + 1e-9 < need) failures.push(`${label}: ${metric} ${actual[metric].toFixed(2)}% < ${need}%`);
  }
}

const { testStatus } = run();
const { files, global } = loadCoverage();
const failures = [];

if (global) check('all files', global, GLOBAL, failures);
else failures.push('could not find global coverage summary');

for (const [dir, floor] of Object.entries(DIR_FLOORS)) check(dir, accumulate(files, dir), floor, failures);

for (const [file, floor] of Object.entries(FILE_FLOORS)) {
  const hit = files.find((f) => f.path === file);
  if (hit) check(file, hit, floor, failures);
}

process.stdout.write('\nCoverage floors (backend, c8 --all):\n');
if (global) process.stdout.write(`  all files: lines ${global.lines.toFixed(2)}% branch ${global.branches.toFixed(2)}% funcs ${global.funcs.toFixed(2)}%\n`);
for (const key of KEY) {
  const hit = files.find((f) => f.path === key);
  if (hit) process.stdout.write(`  ${key}: lines ${hit.lines.toFixed(2)}% branch ${hit.branches.toFixed(2)}% funcs ${hit.funcs.toFixed(2)}%\n`);
}

if (testStatus !== 0) process.stderr.write(`\nNote: tests exited ${testStatus}; coverage floors evaluated independently.\n`);

if (failures.length > 0) {
  process.stderr.write('\nCoverage floors not met:\n' + failures.map((f) => `  - ${f}`).join('\n') + '\n');
  process.exit(testStatus || 1);
}
if (testStatus !== 0) process.exit(testStatus);

process.stdout.write('\nAll coverage floors met.\n');
process.exit(0);
