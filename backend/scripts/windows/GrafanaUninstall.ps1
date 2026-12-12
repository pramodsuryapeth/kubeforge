#requires -Version 5.1
# Removes Grafana installed by GrafanaInstallation.ps1: the MSI product (and so
# the Grafana service), KubeForge's custom.ini and provisioned data source, the
# firewall rules and state. Dashboards, users and plugins (the data folder) are
# deleted only with -PurgeData.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\grafana\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software grafana -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }

$root = Join-Path $env:ProgramData 'KubeForge\grafana'
$grafanaDir = Join-Path $env:ProgramFiles 'GrafanaLabs\grafana'
Stop-Service -Name Grafana -Force -ErrorAction SilentlyContinue

$keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$products = @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Grafana*' -and $_.Publisher -like 'Grafana*' })
foreach ($product in $products) {
  $code = [string]$product.PSChildName
  if ($code -match '^\{[0-9A-Fa-f-]+\}$') {
    Write-KfLog "Removing MSI product $($product.DisplayName) $($product.DisplayVersion) $code"
    $p = Start-Process -FilePath msiexec.exe -ArgumentList @('/x', $code, '/qn', '/norestart') -Wait -PassThru
    if ($p.ExitCode -notin 0,1605,3010) { Write-KfLog "WARN: msiexec /x returned $($p.ExitCode)" }
  }
}
Remove-KfService 'Grafana'   # a service left behind by a failed MSI removal
Remove-KfFirewallRules 'Grafana-TCP-'

# The MSI leaves files it did not install (custom.ini, provisioning, data, logs).
$paths = @((Join-Path $grafanaDir 'conf'), (Join-Path $grafanaDir 'bin'), (Join-Path $grafanaDir 'public'))
if ($PurgeData) { $paths += $grafanaDir }
elseif ($script:KfRemoveLogs) { $paths += (Join-Path $grafanaDir 'data\log') }
$paths += @((Join-Path $root 'config'), (Join-Path $root 'status'), (Join-Path $root 'audit'))
if ($script:KfRemoveLogs) { $paths += (Join-Path $root 'logs') }
Remove-KfPaths $paths
foreach ($dir in @($grafanaDir, (Split-Path $grafanaDir), $root)) {
  if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) { Remove-KfPaths @($dir) }
}

if (Get-Service -Name 'Grafana' -ErrorAction SilentlyContinue) { throw 'Grafana service is still present after uninstall.' }
Complete-KfUninstall
