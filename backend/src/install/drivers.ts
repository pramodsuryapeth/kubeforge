import path from 'path';
import { fileURLToPath } from 'node:url';
import mod_2 from './remote.ts';
import store from './store.ts';
import mod_3 from './wrapper.ts';
import mod_4 from './winrm.ts';
import mod_5 from '../services/shellQuote.ts';
import mod_6 from './winwrapper.ts';
import mod_7 from '../services/remediationEngine.ts';
import mod_8 from '../services/winRemediationEngine.ts';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const { withVm } = mod_2;
const { runnerScript } = mod_3;
const { withWinVm, psq } = mod_4;
const { shellSingleQuote } = mod_5;
const { winRunnerScript, uninstallPaths } = mod_6;

/** State roots are built from the software id; never let an id escape its own directory. */
function assertSafeId(id: any) {
  if (!/^[a-z][a-z0-9-]*$/.test(String(id || ''))) throw new Error(`Unsafe software id: ${id}`);
}

const { applyRemediation } = mod_7;
const { applyWindowsRemediation } = mod_8;

const sleep = (ms: any) => new Promise((r) => setTimeout(r, ms));

/* ================================================================== Linux */
const linux = {
  os: 'linux',
  fixes: true,
  runnerName: 'kf-run.sh',
  scriptDir: () => process.env.KF_SCRIPT_DIR || path.join(__dirname, '..', '..', 'scripts', 'linux'),
  root: (id: any) => store.rootOf(id),
  withRemote: (vm: any, fn: any) => withVm(vm, fn),
  runner: (id: any, entry: any, built: any) => runnerScript(id, entry, built.args),
  /** The one command KubeForge runs for this software (shown in the UI; no secrets in it). */
  describeCommand(id: any, entry: any, built: any) {
    const script = `${store.rootOf(id)}/script/${entry.script}`;
    const extra = built.args && built.args.length ? ` ${built.args.join(' ')}` : '';
    if (entry.configArg === 'positional') return `sudo bash ${script} <decrypted config>${extra}`;
    if (entry.configArg === 'env:CONFIG_PATH') return `sudo CONFIG_PATH=<decrypted config> bash ${script}`;
    return `sudo bash ${script}`;
  },

  async ensureDirs(r: any, id: any) {
    const R = store.rootOf(id);
    const mk = await r.sh(`mkdir -p ${R}/script ${R}/config ${R}/logs ${R}/audit ${R}/status && chmod 700 ${R}/config`);
    if (mk.code !== 0) throw new Error(`Cannot create ${R} (is sudo available for this user?): ${mk.stderr}`);
  },
  putFile: (r: any, id: any, rel: any, content: any, mode = '0600') => r.writeFile(`${store.rootOf(id)}/${rel}`, content, mode),
  putAbs: (r: any, abs: any, content: any, mode = '0644') => r.writeFile(abs, content, mode),
  getFile: (r: any, id: any, rel: any) => r.readFile(`${store.rootOf(id)}/${rel}`),
  readInstallation: (r: any, id: any) => store.readInstallation(r, id),
  listInstallations: (r: any) => store.listInstallations(r),
  writeMeta: (r: any, id: any, meta: any) => store.writeMeta(r, id, meta),
  appendHistory: (r: any, id: any, type: any, message: any, data: any = {}) => store.appendHistory(r, id, type, message, data),
  writeSolution: (r: any, id: any, record: any) => store.writeSolution(r, id, record),

  /** Remove ONLY the script directory (installer, uninstaller, helpers). All JSON/state stays. */
  async removeScripts(r: any, id: any) {
    assertSafeId(id);
    const p = `${store.rootOf(id)}/script`;
    const x = await r.sh(`rm -rf -- ${shellSingleQuote(p)}`);
    if (x.code !== 0) throw new Error(`Could not remove scripts for ${id}: ${x.stderr || x.stdout}`);
  },

  /** After a successful uninstall: delete every trace of THIS software, nothing else. */
  async cleanup(r: any, id: any) {
    assertSafeId(id);
    const root = store.rootOf(id);
    // The glob must stay outside the quotes, or rm looks for a file literally
    // named "<id>-uninstall-*.log" and the logs are never removed.
    const logs = `/var/log/kubeforge-uninstall/${shellSingleQuote(`${id}-uninstall-`)}*.log`;
    const x = await r.sh(`rm -rf -- ${shellSingleQuote(root)} && rm -f -- ${logs}`);
    if (x.code !== 0) throw new Error(`Could not remove KubeForge state for ${id}: ${x.stderr || x.stdout}`);
  },

  async execute(r: any, vm: any, id: any, entry: any, built: any, pass: any, emit: any, redact: any, env: any) {
    let stdin = `KFKEY:${pass}\n`;
    for (const [k, v] of Object.entries(env)) stdin += `KFENV:${k}:${Buffer.from(String(v)).toString('base64')}\n`;
    stdin += 'KFEND\n';
    const tail: string[] = [];
    const res = await r.sh(`bash ${store.rootOf(id)}/kf-run.sh`, {
      stdin,
      onLine: (raw: any) => { const line = redact(raw); tail.push(line); if (tail.length > 300) tail.shift(); emit({ type: 'log', line }); },
    });
    return { code: res.code, tail };
  },

  applyFix: (project: any, issue: any, diagnosis: any) => applyRemediation(issue, diagnosis, project),
};

/* ================================================================== Windows */
const BASE = process.env.KF_WIN_BASE || 'C:\\ProgramData\\KubeForge';
const SEP = BASE.includes('\\') ? '\\' : '/'; // '/' only in tests that run the generated PowerShell on Linux
const j = (...p: string[]) => p.join(SEP);
const winRoot = (id: any) => j(BASE, id);

const winOptions = { startMode: 'task', pollMs: 3000, maxMinutes: 120, exe: 'powershell.exe' }; // tests override

const readScript = (R: any) => `$R=${psq(R)}
function KfJ($a,$b){ Join-Path $a $b }
function KfRead($p){ if(Test-Path -LiteralPath $p -PathType Leaf){ [IO.File]::ReadAllText($p) } else { '' } }
function KfTail($p,$n){ if(Test-Path -LiteralPath $p -PathType Leaf){ (Get-Content -LiteralPath $p -Tail $n -ErrorAction SilentlyContinue) -join [Environment]::NewLine } else { '' } }
if(-not (Test-Path -LiteralPath (KfJ $R 'meta.json'))){ '{"none":true}'; return }
$st=KfJ $R 'status'; $au=KfJ $R 'audit'; $lg=KfJ $R 'logs'
$sf=Get-ChildItem -LiteralPath $st -Filter *.json -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'runner.json' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$af=@(Get-ChildItem -LiteralPath $au -File -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $lg -Filter *.jsonl -File -ErrorAction SilentlyContinue) | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$lf=Get-ChildItem -LiteralPath $lg -Filter *.log -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$ports=@(); try { $ports=@(Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object { $_.LocalPort } | Sort-Object -Unique) } catch { }
[ordered]@{
  meta=(KfRead (KfJ $R 'meta.json'))
  status=$(if($sf){ KfRead $sf.FullName } else { '' })
  runner=(KfRead (KfJ $st 'runner.json'))
  solution=(KfRead (KfJ $R 'solution.json'))
  history=(KfTail (KfJ $R 'history.jsonl') 200)
  auditfile=$(if($af){ $af.FullName } else { '' })
  audit=$(if($af){ KfTail $af.FullName 300 } else { '' })
  logfile=$(if($lf){ $lf.FullName } else { '' })
  log=$(if($lf){ KfTail $lf.FullName 120 } else { '' })
  ports=$ports
} | ConvertTo-Json -Compress -Depth 4`;

const listScript = () => `$B=${psq(BASE)}
$o=@(); $ports=@()
try { $ports=@(Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object { $_.LocalPort } | Sort-Object -Unique) } catch { }
if(Test-Path -LiteralPath $B){ foreach($d in Get-ChildItem -LiteralPath $B -Directory){
  $m=Join-Path $d.FullName 'meta.json'
  if(Test-Path -LiteralPath $m){ $r=Join-Path (Join-Path $d.FullName 'status') 'runner.json'
    $o += [ordered]@{ software=$d.Name; meta=[IO.File]::ReadAllText($m); runner=$(if(Test-Path -LiteralPath $r){ [IO.File]::ReadAllText($r) } else { '' }) } } } }
[ordered]@{ items=@($o); ports=$ports } | ConvertTo-Json -Compress -Depth 5`;

interface SoftwarePort { port?: number; [key: string]: unknown }
interface SoftwareMeta { ports?: SoftwarePort[]; [key: string]: unknown }
interface WindowsReadOutput {
  none?: boolean;
  meta?: string;
  status?: string;
  runner?: string;
  solution?: string;
  history?: string;
  auditfile?: string;
  audit?: string;
  logfile?: string;
  log?: string;
  ports?: number[];
}
interface WindowsListOutput {
  items?: Array<{ software?: string; meta?: string; runner?: string }>;
  ports?: number[];
}
interface PollOutput { offset: number; text: string; done: string; task: string }
interface RunnerResult { exit_code?: number }

const parseJson = <T,>(t: unknown, f: T): T => { try { return JSON.parse(String(t).replace(/^\uFEFF/, '')) as T; } catch { return f; } };

const windows = {
  os: 'windows',
  fixes: true,
  runnerName: 'kf-run.ps1',
  scriptDir: () => process.env.KF_SCRIPT_DIR || path.join(__dirname, '..', '..', 'scripts', 'windows'),
  root: winRoot,
  withRemote: (vm: any, fn: any) => withWinVm(vm, fn),
  describeCommand(id: any, entry: any, built: any) {
    const args = (built.winArgs || entry.winArgs || ['-ConfigPath', '@cfg']).map((a: any) => (a === '@cfg' ? '<decrypted config>' : /^@env:/.test(a) ? `$env:${a.slice(5)}` : a)).join(' ');
    return `powershell.exe -File ${winRoot(id)}${SEP}script${SEP}${entry.script} ${args}`;
  },
  runner: (id: any, entry: any, built: any) => winRunnerScript(id, winRoot(id), entry, built.winArgs || entry.winArgs || ['-ConfigPath', '@cfg'], winOptions.exe),

  async ensureDirs(r: any, id: any) {
    const up = uninstallPaths(id, winRoot(id));
    const x = await r.ps(`$R=${psq(winRoot(id))}
foreach($d in 'script','config','logs','audit','status','run'){ [IO.Directory]::CreateDirectory((Join-Path $R $d)) | Out-Null }
foreach($d in 'config','run'){ $p=Join-Path $R $d; try { icacls $p /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null } catch { } }
$ud=${up.dirExpr}; [IO.Directory]::CreateDirectory($ud) | Out-Null
try { icacls $ud /grant 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null } catch { }`);
    if (x.code !== 0) throw new Error(`Cannot create ${winRoot(id)} on the Windows VM (is this an Administrator account?): ${x.stdout}`);
  },
  putFile: (r: any, id: any, rel: any, content: any) => r.writeFile(j(winRoot(id), ...rel.split('/')), content),
  putAbs: (r: any, abs: any, content: any) => r.writeFile(abs, content),
  getFile: (r: any, id: any, rel: any) => r.readFile(j(winRoot(id), ...rel.split('/'))),

  async readInstallation(r: any, id: any) {
    const x = await r.ps(readScript(winRoot(id)));
    if (x.code !== 0) throw new Error(`Could not read ${winRoot(id)}: ${x.stdout}`);
    const o = parseJson<WindowsReadOutput | null>(x.stdout, null);
    if (!o || o.none || !o.meta) return null;
    const meta = parseJson<SoftwareMeta>(o.meta, {});
    const listening = new Set<number>(o.ports || []);
    return {
      software: id,
      meta,
      status: parseJson<unknown>(o.status ?? '', null),
      runner: parseJson<unknown>(o.runner ?? '', null),
      solution: parseJson<unknown>(o.solution ?? '', null),
      history: store.parseHistory ? store.parseHistory(o.history ?? '') : [],
      steps: store.parseAudit(o.audit ?? ''),
      auditFile: o.auditfile || null,
      logFile: o.logfile || null,
      logTail: o.log ? o.log.split(/\r?\n/) : [],
      ports: (meta.ports || []).map((p) => ({ ...p, listening: listening.has(Number(p.port)) })),
    };
  },

  async listInstallations(r: any) {
    const x = await r.ps(listScript());
    if (x.code !== 0) throw new Error(`Could not list installations: ${x.stdout}`);
    const o = parseJson<WindowsListOutput>(x.stdout, { items: [], ports: [] });
    const listening = new Set<number>(o.ports || []);
    return (o.items || []).map((it) => {
      const meta = parseJson<SoftwareMeta>(it.meta ?? '', {});
      return { software: it.software, meta, runner: parseJson<unknown>(it.runner ?? '', null), ports: (meta.ports || []).map((p) => ({ ...p, listening: listening.has(Number(p.port)) })) };
    });
  },

  writeMeta: (r: any, id: any, meta: any) => r.writeFile(j(winRoot(id), 'meta.json'), `${JSON.stringify({ ...meta, updatedAt: new Date().toISOString() }, null, 2)}\n`),
  writeSolution: (r: any, id: any, record: any) => r.writeFile(j(winRoot(id), 'solution.json'), `${JSON.stringify(record, null, 2)}\n`),

  async appendHistory(r: any, id: any, type: any, message: any, data = {}) {
    const line = `${JSON.stringify({ time: new Date().toISOString(), type, message, ...data })}\n`;
    const x = await r.ps(`$p=Join-Path ${psq(winRoot(id))} 'history.jsonl'
$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psq(Buffer.from(line).toString('base64'))}))
[IO.File]::AppendAllText($p,$t,(New-Object Text.UTF8Encoding($false)))`);
    if (x.code !== 0) throw new Error(`Could not write history: ${x.stdout}`);
  },

  /** Remove ONLY the script directory (installer, uninstaller, helpers). All JSON/state stays. */
  async removeScripts(r: any, id: any) {
    assertSafeId(id);
    const p = j(winRoot(id), 'script');
    const x = await r.ps(`$p=${psq(p)}
if(Test-Path -LiteralPath $p){ for($i=0;$i -lt 4;$i++){ try { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop; break } catch { if($i -eq 3){ throw }; Start-Sleep -Milliseconds 500 } } }`);
    if (x.code !== 0) throw new Error(`Could not remove scripts for ${id}: ${x.stdout}`);
  },

  /** After a successful uninstall: delete every trace of THIS software, nothing else. */
  async cleanup(r: any, id: any) {
    assertSafeId(id);
    const up = uninstallPaths(id, winRoot(id));
    const baseExpr = `(Split-Path -Parent ${psq(winRoot(id))})`;
    const logsExpr = `(Join-Path ${baseExpr} ${psq('UninstallLogs')})`;
    const x = await r.ps(`$ErrorActionPreference='Stop'
$paths=@(${psq(winRoot(id))},${up.dirExpr})
try { Unregister-ScheduledTask -TaskName ${psq(`KubeForge-${id}`)} -Confirm:$false -ErrorAction SilentlyContinue } catch { }
foreach($p in $paths){
  for($i=0;$i -lt 4;$i++){
    if(-not (Test-Path -LiteralPath $p)){ break }
    try { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop; break }
    catch { if($i -eq 3){ throw }; Start-Sleep -Milliseconds 500 }
  }
}
$ul=${logsExpr}
if(Test-Path -LiteralPath $ul){ Get-ChildItem -LiteralPath $ul -Filter ${psq(`${id}-uninstall-*.log`)} -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue }
`);
    if (x.code !== 0) throw new Error(`Could not remove KubeForge state for ${id}: ${x.stdout}`);
  },

  /** Starts kf-run.ps1 detached (SYSTEM scheduled task) and follows its log until it writes status\runner.json. */
  async execute(r: any, vm: any, id: any, entry: any, built: any, pass: any, emit: any, redact: any, env: any, opts: { uninstall?: boolean } = {}) {
    const R = winRoot(id);
    // An uninstall removes R before the runner finishes; keep its log/status in a shared
    // sibling directory that both the SYSTEM task and the WinRM poll can read.
    const up = opts.uninstall ? uninstallPaths(id, R) : null;
    // Embedded as PowerShell expressions resolved on the guest, not Node-side paths.
    const logPathExpr = up ? up.logExpr : psq(j(R, 'logs', 'kf-run.log'));
    const statusPathExpr = up ? up.statusExpr : psq(j(R, 'status', 'runner.json'));
    await r.writeFile(j(R, 'run', 'payload.json'), JSON.stringify({ key: pass, env }));
    const run = j(R, 'kf-run.ps1');
    const start = winOptions.startMode === 'task'
      ? `$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $run + '"')
$pr=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName ${psq(`KubeForge-${id}`)} -Action $a -Principal $pr -Force | Out-Null
Start-ScheduledTask -TaskName ${psq(`KubeForge-${id}`)}`
      : `Start-Process -FilePath ${psq(winOptions.exe)} -ArgumentList @('-NoProfile','-File',$run) | Out-Null`;
    const st = await r.ps(`$R=${psq(R)};$run=${psq(run)}
$log=${logPathExpr};$ld=Split-Path -Parent $log;if($ld -and -not (Test-Path -LiteralPath $ld)){New-Item -ItemType Directory -Force -Path $ld | Out-Null}
$rj=${statusPathExpr}; if(Test-Path -LiteralPath $rj){ Remove-Item -LiteralPath $rj -Force }
[IO.File]::WriteAllText($log,'')
${start}`);
    // Return a failed attempt instead of throwing: KubeForge AI must be able to
    // diagnose a task that could not start (stale task, access denied, etc.).
    if (st.code !== 0) return { code: 1, tail: [`ERROR: Could not start the install task: ${st.stdout}`] };

    const tail: string[] = [];
    let offset = 0;
    let missing = 0;
    const deadline = Date.now() + winOptions.maxMinutes * 60000;
    const pending = { text: '' };
    const pollScript = () => `$R=${psq(R)};$off=[long]${offset}
$log=${logPathExpr};$text='';$new=$off
if(Test-Path -LiteralPath $log){ $fs=[IO.File]::Open($log,'Open','Read','ReadWrite'); try{ if($fs.Length -gt $off){ $len=[int][Math]::Min($fs.Length-$off,65536); [void]$fs.Seek($off,'Begin'); $buf=New-Object byte[] $len; $n=$fs.Read($buf,0,$len); $text=[Convert]::ToBase64String($buf,0,$n); $new=$off+$n } } finally { $fs.Close() } }
$rj=${statusPathExpr};$done='';if(Test-Path -LiteralPath $rj){ $done=[IO.File]::ReadAllText($rj) }
$ts='';try{ $ts=[string](Get-ScheduledTask -TaskName ${psq(`KubeForge-${id}`)} -ErrorAction Stop).State }catch{}
[ordered]@{offset=$new;text=$text;done=$done;task=$ts} | ConvertTo-Json -Compress`;
    const take = (o: any) => {
      offset = o.offset;
      if (!o.text) return;
      pending.text += Buffer.from(o.text, 'base64').toString('utf8');
      const lines = pending.text.split(/\r?\n/);
      pending.text = lines.pop() ?? '';
      for (const raw of lines) { const line = redact(raw); tail.push(line); if (tail.length > 300) tail.shift(); emit({ type: 'log', line }); }
    };
    while (Date.now() < deadline) {
      await sleep(winOptions.pollMs);
      const x = await r.ps(pollScript());
      const o = x.code === 0 ? parseJson<PollOutput | null>(x.stdout, null) : null;
      if (!o) { missing += 1; if (missing >= 20) throw new Error(`Lost contact with the VM: ${x.stdout}`); continue; }
      take(o);
      if (o.done) {
        // the runner writes runner.json after its last log line, but we read the log first: drain once more
        const last = parseJson<PollOutput | null>((await r.ps(pollScript())).stdout, null);
        if (last) take(last);
        if (pending.text) { const line = redact(pending.text); tail.push(line); emit({ type: 'log', line }); }
        return { code: Number(parseJson<RunnerResult>(o.done, {}).exit_code), tail };
      }
      if (winOptions.startMode === 'task' && o.task !== 'Running' && o.task !== 'Queued') {
        missing += 1;
        if (missing >= 5) {
          const hint = tail.slice(-3).filter(Boolean).join(' | ');
          return { code: 1, tail: [...tail, `The install task ended without reporting a result (task state: ${o.task || 'gone'}${hint ? `; last log: ${hint}` : ''})`] };
        }
      } else {
        missing = 0;
      }
    }
    return { code: 1, tail: [...tail, `Timed out after ${winOptions.maxMinutes} minutes`] };
  },

  applyFix: (project: any, issue: any, diagnosis: any) => applyWindowsRemediation(issue, diagnosis, project),
};

function forVm(vm: any) { return vm && vm.os === 'windows' ? windows : linux; }

export default { forVm, linux, windows, winOptions, winRoot };

export { forVm };
export { linux };
export { windows };
export { winOptions };
export { winRoot };
