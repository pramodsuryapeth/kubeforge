# Stand-in for kerberos-dc-setup.ps1: same parameters, writes the same status file (with a UTF-8 BOM, like Set-Content -Encoding UTF8 on PS 5.1).
param([string]$BackendConfigEndpoint, [string]$BackendReadyEndpoint, [string]$ApiToken, [string]$StateRoot)
Write-Host "DC stub: config=$BackendConfigEndpoint ready=$BackendReadyEndpoint token-length=$($ApiToken.Length) state=$StateRoot"
Write-Host "DC stub token echo (must be masked by the backend): $ApiToken"
$dir = Join-Path $StateRoot 'status'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$json = '{"status":"WAITING_FOR_REBOOT","message":"Promoting this server as a new forest; rerun script after reboot"}'
[IO.File]::WriteAllText((Join-Path $dir 'dc-setup-status.json'), $json, (New-Object Text.UTF8Encoding($true)))
exit 0
