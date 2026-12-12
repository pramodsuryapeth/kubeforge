#requires -Version 5.1
# Removes Prometheus installed by PrometheusInstallation.ps1: the
# KubeForge-Prometheus scheduled task and its prometheus.exe, the runtime and
# config folders, the firewall rules and state. The TSDB data folder is deleted
# only with -PurgeData.
[CmdletBinding()]
param(
  [string]$ConfigPath = 'C:\ProgramData\KubeForge\prometheus\config\worker-config.json',
  [switch]$PurgeData, [switch]$KeepSymlinks, [switch]$KeepLogs, [switch]$Yes
)
. (Join-Path $PSScriptRoot 'UninstallCommon.ps1')
if (-not (Initialize-KfUninstall -Software prometheus -DefaultConfig $ConfigPath -PurgeData:$PurgeData -KeepSymlinks:$KeepSymlinks -KeepLogs:$KeepLogs -Yes:$Yes)) { exit 0 }

$root = Join-Path $env:ProgramData 'KubeForge\prometheus'
$runtime = Join-Path $root 'runtime'
$cfg = Get-KfConfig
$dataDir = [string](Get-KfValue $cfg 'prometheus.data_dir' (Join-Path $root 'data'))

$task = Get-ScheduledTask -TaskName 'KubeForge-Prometheus' -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName 'KubeForge-Prometheus' -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName 'KubeForge-Prometheus' -Confirm:$false
  Write-KfLog 'Removed scheduled task KubeForge-Prometheus'
}
# Only processes started from the KubeForge runtime folder; another Prometheus is left alone.
Get-Process -Name prometheus -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $_.Path.StartsWith($runtime, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; Write-KfLog "Stopped prometheus.exe PID $($_.Id)" }
Start-Sleep -Seconds 2

Remove-KfFirewallRules 'Prometheus-TCP-'
$paths = @($runtime, (Join-Path $root 'config'), (Join-Path $root 'status'), (Join-Path $root 'audit'))
if ($script:KfRemoveLogs) { $paths += (Join-Path $root 'logs') }
if ($PurgeData) { $paths += $dataDir }
Remove-KfPaths $paths
if ((Test-Path -LiteralPath $root) -and -not (Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue)) { Remove-KfPaths @($root) }

if (Get-ScheduledTask -TaskName 'KubeForge-Prometheus' -ErrorAction SilentlyContinue) { throw 'Scheduled task KubeForge-Prometheus is still present after uninstall.' }
if (Get-Process -Name prometheus -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($runtime, [StringComparison]::OrdinalIgnoreCase) }) { throw 'A KubeForge prometheus.exe is still running after uninstall.' }
Complete-KfUninstall
