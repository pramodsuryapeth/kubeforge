# Stand-in vendor .ps1 with the same contract as TomcatInstallation.ps1: -ConfigPath JSON, secret via the env var named in the JSON.
param([string]$ConfigPath)
$ErrorActionPreference = 'Stop'
$Root = if ($env:KF_TEST_ROOT) { $env:KF_TEST_ROOT } else { throw 'KF_TEST_ROOT not set' }
$cfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
$mode = $cfg.testwin.mode
$secret = [Environment]::GetEnvironmentVariable($cfg.testwin.password_env)
Write-Host "[test-ps1] mode=$mode secret-set=$([bool]$secret)"
Write-Host "[test-ps1] leaking secret on purpose: $secret"
Write-Host "[test-ps1] unicode check: caf$([char]0xE9) ✓"
Add-Content (Join-Path (Join-Path $Root 'audit') 'audit.jsonl') '{"step":"read-config","result":"ok"}'
if ($mode -eq 'fail') { Write-Host 'ERROR: Port 8085 is already in use by another process.'; exit 3 }
'{"status":"success"}' | Set-Content (Join-Path (Join-Path $Root 'status') 'status.json')
Add-Content (Join-Path (Join-Path $Root 'audit') 'audit.jsonl') '{"step":"install","result":"ok"}'
Write-Host '[test-ps1] done'
# padding so the script is larger than one upload chunk (3000 bytes) and exercises chunked WinRM uploads
# ------------------------------------------------------------------------------------------------------
# padding line 000: the quick brown fox jumps over the lazy dog 0123456789
# padding line 001: the quick brown fox jumps over the lazy dog 0123456789
# padding line 002: the quick brown fox jumps over the lazy dog 0123456789
# padding line 003: the quick brown fox jumps over the lazy dog 0123456789
# padding line 004: the quick brown fox jumps over the lazy dog 0123456789
# padding line 005: the quick brown fox jumps over the lazy dog 0123456789
# padding line 006: the quick brown fox jumps over the lazy dog 0123456789
# padding line 007: the quick brown fox jumps over the lazy dog 0123456789
# padding line 008: the quick brown fox jumps over the lazy dog 0123456789
# padding line 009: the quick brown fox jumps over the lazy dog 0123456789
# padding line 010: the quick brown fox jumps over the lazy dog 0123456789
# padding line 011: the quick brown fox jumps over the lazy dog 0123456789
# padding line 012: the quick brown fox jumps over the lazy dog 0123456789
# padding line 013: the quick brown fox jumps over the lazy dog 0123456789
# padding line 014: the quick brown fox jumps over the lazy dog 0123456789
# padding line 015: the quick brown fox jumps over the lazy dog 0123456789
# padding line 016: the quick brown fox jumps over the lazy dog 0123456789
# padding line 017: the quick brown fox jumps over the lazy dog 0123456789
# padding line 018: the quick brown fox jumps over the lazy dog 0123456789
# padding line 019: the quick brown fox jumps over the lazy dog 0123456789
# padding line 020: the quick brown fox jumps over the lazy dog 0123456789
# padding line 021: the quick brown fox jumps over the lazy dog 0123456789
# padding line 022: the quick brown fox jumps over the lazy dog 0123456789
# padding line 023: the quick brown fox jumps over the lazy dog 0123456789
# padding line 024: the quick brown fox jumps over the lazy dog 0123456789
# padding line 025: the quick brown fox jumps over the lazy dog 0123456789
# padding line 026: the quick brown fox jumps over the lazy dog 0123456789
# padding line 027: the quick brown fox jumps over the lazy dog 0123456789
# padding line 028: the quick brown fox jumps over the lazy dog 0123456789
# padding line 029: the quick brown fox jumps over the lazy dog 0123456789
# padding line 030: the quick brown fox jumps over the lazy dog 0123456789
# padding line 031: the quick brown fox jumps over the lazy dog 0123456789
# padding line 032: the quick brown fox jumps over the lazy dog 0123456789
# padding line 033: the quick brown fox jumps over the lazy dog 0123456789
# padding line 034: the quick brown fox jumps over the lazy dog 0123456789
# padding line 035: the quick brown fox jumps over the lazy dog 0123456789
# padding line 036: the quick brown fox jumps over the lazy dog 0123456789
# padding line 037: the quick brown fox jumps over the lazy dog 0123456789
# padding line 038: the quick brown fox jumps over the lazy dog 0123456789
# padding line 039: the quick brown fox jumps over the lazy dog 0123456789
# padding line 040: the quick brown fox jumps over the lazy dog 0123456789
# padding line 041: the quick brown fox jumps over the lazy dog 0123456789
# padding line 042: the quick brown fox jumps over the lazy dog 0123456789
# padding line 043: the quick brown fox jumps over the lazy dog 0123456789
# padding line 044: the quick brown fox jumps over the lazy dog 0123456789
# padding line 045: the quick brown fox jumps over the lazy dog 0123456789
# padding line 046: the quick brown fox jumps over the lazy dog 0123456789
# padding line 047: the quick brown fox jumps over the lazy dog 0123456789
# padding line 048: the quick brown fox jumps over the lazy dog 0123456789
# padding line 049: the quick brown fox jumps over the lazy dog 0123456789
# padding line 050: the quick brown fox jumps over the lazy dog 0123456789
# padding line 051: the quick brown fox jumps over the lazy dog 0123456789
# padding line 052: the quick brown fox jumps over the lazy dog 0123456789
# padding line 053: the quick brown fox jumps over the lazy dog 0123456789
# padding line 054: the quick brown fox jumps over the lazy dog 0123456789
# padding line 055: the quick brown fox jumps over the lazy dog 0123456789
# padding line 056: the quick brown fox jumps over the lazy dog 0123456789
# padding line 057: the quick brown fox jumps over the lazy dog 0123456789
# padding line 058: the quick brown fox jumps over the lazy dog 0123456789
# padding line 059: the quick brown fox jumps over the lazy dog 0123456789
# padding line 060: the quick brown fox jumps over the lazy dog 0123456789
# padding line 061: the quick brown fox jumps over the lazy dog 0123456789
# padding line 062: the quick brown fox jumps over the lazy dog 0123456789
# padding line 063: the quick brown fox jumps over the lazy dog 0123456789
# padding line 064: the quick brown fox jumps over the lazy dog 0123456789
# padding line 065: the quick brown fox jumps over the lazy dog 0123456789
# padding line 066: the quick brown fox jumps over the lazy dog 0123456789
# padding line 067: the quick brown fox jumps over the lazy dog 0123456789
# padding line 068: the quick brown fox jumps over the lazy dog 0123456789
# padding line 069: the quick brown fox jumps over the lazy dog 0123456789
# padding line 070: the quick brown fox jumps over the lazy dog 0123456789
# padding line 071: the quick brown fox jumps over the lazy dog 0123456789
# padding line 072: the quick brown fox jumps over the lazy dog 0123456789
# padding line 073: the quick brown fox jumps over the lazy dog 0123456789
# padding line 074: the quick brown fox jumps over the lazy dog 0123456789
# padding line 075: the quick brown fox jumps over the lazy dog 0123456789
# padding line 076: the quick brown fox jumps over the lazy dog 0123456789
# padding line 077: the quick brown fox jumps over the lazy dog 0123456789
# padding line 078: the quick brown fox jumps over the lazy dog 0123456789
# padding line 079: the quick brown fox jumps over the lazy dog 0123456789
# padding line 080: the quick brown fox jumps over the lazy dog 0123456789
# padding line 081: the quick brown fox jumps over the lazy dog 0123456789
# padding line 082: the quick brown fox jumps over the lazy dog 0123456789
# padding line 083: the quick brown fox jumps over the lazy dog 0123456789
# padding line 084: the quick brown fox jumps over the lazy dog 0123456789
# padding line 085: the quick brown fox jumps over the lazy dog 0123456789
# padding line 086: the quick brown fox jumps over the lazy dog 0123456789
# padding line 087: the quick brown fox jumps over the lazy dog 0123456789
# padding line 088: the quick brown fox jumps over the lazy dog 0123456789
# padding line 089: the quick brown fox jumps over the lazy dog 0123456789
# padding line 090: the quick brown fox jumps over the lazy dog 0123456789
# padding line 091: the quick brown fox jumps over the lazy dog 0123456789
# padding line 092: the quick brown fox jumps over the lazy dog 0123456789
# padding line 093: the quick brown fox jumps over the lazy dog 0123456789
# padding line 094: the quick brown fox jumps over the lazy dog 0123456789
# padding line 095: the quick brown fox jumps over the lazy dog 0123456789
# padding line 096: the quick brown fox jumps over the lazy dog 0123456789
# padding line 097: the quick brown fox jumps over the lazy dog 0123456789
# padding line 098: the quick brown fox jumps over the lazy dog 0123456789
# padding line 099: the quick brown fox jumps over the lazy dog 0123456789
# padding line 100: the quick brown fox jumps over the lazy dog 0123456789
# padding line 101: the quick brown fox jumps over the lazy dog 0123456789
# padding line 102: the quick brown fox jumps over the lazy dog 0123456789
# padding line 103: the quick brown fox jumps over the lazy dog 0123456789
# padding line 104: the quick brown fox jumps over the lazy dog 0123456789
# padding line 105: the quick brown fox jumps over the lazy dog 0123456789
# padding line 106: the quick brown fox jumps over the lazy dog 0123456789
# padding line 107: the quick brown fox jumps over the lazy dog 0123456789
# padding line 108: the quick brown fox jumps over the lazy dog 0123456789
# padding line 109: the quick brown fox jumps over the lazy dog 0123456789
# padding line 110: the quick brown fox jumps over the lazy dog 0123456789
# padding line 111: the quick brown fox jumps over the lazy dog 0123456789
# padding line 112: the quick brown fox jumps over the lazy dog 0123456789
# padding line 113: the quick brown fox jumps over the lazy dog 0123456789
# padding line 114: the quick brown fox jumps over the lazy dog 0123456789
# padding line 115: the quick brown fox jumps over the lazy dog 0123456789
# padding line 116: the quick brown fox jumps over the lazy dog 0123456789
# padding line 117: the quick brown fox jumps over the lazy dog 0123456789
# padding line 118: the quick brown fox jumps over the lazy dog 0123456789
# padding line 119: the quick brown fox jumps over the lazy dog 0123456789
