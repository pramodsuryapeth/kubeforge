/**
 * kf-run.ps1 — Windows counterpart of kf-run.sh. Runs as a one-shot SYSTEM scheduled task, started by the backend over WinRM:
 *   1. reads run\payload.json (passphrase + environment) and DELETES it immediately,
 *   2. decrypts config\worker-config.json.enc (AES-256-CBC, PBKDF2-SHA256 100000, openssl "Salted__" format) to a temp file in run\,
 *   3. runs the vendor .ps1 with its arguments, appending all output to logs\kf-run.log,
 *   4. deletes the temp config, writes status\runner.json {exit_code,...}, and unregisters its own task.
 * Needs .NET Framework 4.7.2+ (Windows Server 2019+), which Rfc2898DeriveBytes with SHA-256 requires.
 */
const { psq } = require('./winrm');

/**
 * Uninstallers delete their own state root, so their runner keeps status/log outside it.
 *
 * These are PowerShell EXPRESSIONS resolved on the Windows host, not Node-side paths.
 * Do NOT use $env:TEMP here: the SYSTEM scheduled task and the WinRM user have different
 * TEMP folders, so the poll would watch a file the runner never writes ("task ended
 * without reporting a result"). Use a fixed sibling of the state root, created and ACL'd
 * for both SYSTEM and Administrators by drivers.ensureDirs().
 */
const uninstallPaths = (id, root) => {
  // Every nested Join-Path MUST be parenthesised. Without them PowerShell sees
  // `Join-Path Join-Path (...) 'name'` and errors with "positional parameter cannot
  // be found that accepts argument ...".
  const parentExpr = root ? `(Split-Path -Parent ${psq(root)})` : `(Join-Path $env:ProgramData ${psq('KubeForge')})`;
  const dirExpr = `(Join-Path ${parentExpr} ${psq(`kf-${id}-runner`)})`;
  return {
    dirExpr,
    logExpr: `(Join-Path ${dirExpr} ${psq(`kf-${id}-uninstall.log`)})`,
    statusExpr: `(Join-Path ${dirExpr} ${psq(`kf-${id}-uninstall-runner.json`)})`,
  };
};

const DECRYPT = `
  $encFile = Join-Path (Join-Path $ROOT 'config') 'worker-config.json.enc'
  $enc = [IO.File]::ReadAllBytes($encFile)
  if ($enc.Length -lt 17 -or [Text.Encoding]::ASCII.GetString($enc, 0, 8) -ne 'Salted__') { throw 'worker-config.json.enc is not in the expected encrypted format' }
  $salt = [byte[]]$enc[8..15]
  $kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new([string]$payload.key, $salt, 100000, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $kiv = $kdf.GetBytes(48)
  $aes = [Security.Cryptography.Aes]::Create()
  $aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'
  $aes.Key = [byte[]]$kiv[0..31]; $aes.IV = [byte[]]$kiv[32..47]
  $plain = $aes.CreateDecryptor().TransformFinalBlock($enc, 16, $enc.Length - 16)
  $cfg = Join-Path (Join-Path $ROOT 'run') ('cfg-' + [guid]::NewGuid().ToString('N') + '.json')
  [IO.File]::WriteAllBytes($cfg, $plain)
`;

/** args: array of strings; '@cfg' becomes the decrypted config path, '@env:NAME' becomes $env:NAME (keeps secrets off the command line). */
function winRunnerScript(id, root, entry, args, exe = 'powershell.exe') {
  const argv = args.map((a) => (a === '@cfg' ? '$cfg' : /^@env:[A-Za-z_][A-Za-z0-9_]*$/.test(a) ? `$env:${a.slice(5)}` : psq(a))).join(', ');
  const up = entry.uninstall ? uninstallPaths(id, root) : null;
  return `$ErrorActionPreference = 'Stop'
$ROOT = ${psq(root)}
$utf8 = New-Object System.Text.UTF8Encoding($false)
$logFile = ${up ? up.logExpr : "Join-Path (Join-Path $ROOT 'logs') 'kf-run.log'"}
$logDir = Split-Path -Parent $logFile
if($logDir -and -not (Test-Path -LiteralPath $logDir)){ [IO.Directory]::CreateDirectory($logDir) | Out-Null }
function Log([string]$m) { [IO.File]::AppendAllText($logFile, $m + [Environment]::NewLine, $utf8) }
$started = (Get-Date).ToUniversalTime().ToString('o')
$rc = 1
$cfg = $null
try {
  $payloadFile = Join-Path (Join-Path $ROOT 'run') 'payload.json'
  $payload = [IO.File]::ReadAllText($payloadFile) | ConvertFrom-Json
  Remove-Item -LiteralPath $payloadFile -Force
  foreach ($p in $payload.env.PSObject.Properties) { [Environment]::SetEnvironmentVariable($p.Name, [string]$p.Value, 'Process') }
${entry.noDecrypt ? '' : DECRYPT}
  $script = Join-Path (Join-Path $ROOT 'script') ${psq(entry.script)}
  if(-not (Test-Path -LiteralPath $script)){ throw ('Install script was not found at ' + $script + ' (upload/download failed)') }
  try { Unblock-File -LiteralPath $script -ErrorAction SilentlyContinue } catch { }
  $argv = @(${argv})
  $all = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $script) + $argv
  $global:LASTEXITCODE = 0
  & ${psq(exe)} $all *>&1 | ForEach-Object { Log ([string]$_) }
  $rc = $LASTEXITCODE
  if($rc -ne 0){ Log ('ERROR: Installer script exited with code ' + $rc) }
} catch {
  Log ('ERROR: ' + $_.Exception.Message)
  $rc = 1
} finally {
  if ($cfg) { Remove-Item -LiteralPath $cfg -Force -ErrorAction SilentlyContinue }
  $runner = '{"exit_code":' + $rc + ',"started_at":"' + $started + '","finished_at":"' + (Get-Date).ToUniversalTime().ToString('o') + '","script":' + (ConvertTo-Json ${psq(entry.script)}) + '}'
  [IO.File]::WriteAllText(${up ? up.statusExpr : "(Join-Path (Join-Path $ROOT 'status') 'runner.json')"}, $runner, $utf8)
  try { Unregister-ScheduledTask -TaskName ${psq(`KubeForge-${id}`)} -Confirm:$false -ErrorAction Stop } catch { }
}
exit $rc
`;
}

module.exports = { winRunnerScript, uninstallPaths };
