[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$AgentPath,
  [Parameter(Mandatory = $true)][string]$ConfigPath,
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Fa-f0-9]{64}$')]
  [string]$ExpectedAgentSha256,
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Fa-f0-9]{64}$')]
  [string]$ExpectedConfigSha256,
  [ValidateRange(0, 3600)][int]$FirstRestartSeconds = 15,
  [ValidateRange(0, 3600)][int]$MaximumRestartSeconds = 300
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$agent = [IO.Path]::GetFullPath($AgentPath)
$config = [IO.Path]::GetFullPath($ConfigPath)
foreach ($path in @($agent, $config)) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'BAREMETAL_LAUNCH_ARTIFACT_MISSING' }
  if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'BAREMETAL_LAUNCH_REPARSE_POINT'
  }
}
$logPath = Join-Path (Split-Path -Parent $config) 'logs\worker.log'
New-Item -ItemType Directory -Path (Split-Path -Parent $logPath) -Force | Out-Null
function Write-WorkerLog {
  param([string]$Text)
  if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 1MB) {
    Move-Item -LiteralPath $logPath -Destination ($logPath + '.1') -Force
  }
  Add-Content -LiteralPath $logPath -Encoding UTF8 -Value ('{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Text)
}

function Assert-WorkerArtifacts {
  $agentHash = (Get-FileHash -LiteralPath $agent -Algorithm SHA256).Hash
  if (-not [string]::Equals(
      $agentHash,
      $ExpectedAgentSha256,
      [StringComparison]::OrdinalIgnoreCase
    )) {
    throw 'BAREMETAL_LAUNCH_AGENT_HASH_MISMATCH'
  }
  $configHash = (Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash
  if (-not [string]::Equals(
      $configHash,
      $ExpectedConfigSha256,
      [StringComparison]::OrdinalIgnoreCase
    )) {
    throw 'BAREMETAL_LAUNCH_CONFIG_HASH_MISMATCH'
  }
}
Assert-WorkerArtifacts
$raw = Get-Content -LiteralPath $config -Raw
$parsed = $raw | ConvertFrom-Json
if ($parsed.worker_substrate -ne 'bare_metal' -or $parsed.process.terminal_slots.Count -lt 1 -or
    $parsed.process.terminal_slots.Count -gt 4 -or
    -not [string]::Equals(
      [string]$parsed.process.artifact_pins.agent_sha256,
      $ExpectedAgentSha256,
      [StringComparison]::OrdinalIgnoreCase
    )) {
  throw 'BAREMETAL_LAUNCH_CONFIG_INVALID'
}

# The worker ends whenever it cannot trust its state: the gateway was away for a minute during a
# deployment, or MT5 stopped answering. The task's own restart setting gives up after three tries, so
# the restart is here. Only a clean exit or a changed file ends the task.
$delay = $FirstRestartSeconds
while ($true) {
  Write-WorkerLog 'worker starting'
  $startedAt = Get-Date
  # Windows PowerShell turns a native program's stderr line into a terminating error under 'Stop'.
  $ErrorActionPreference = 'Continue'
  if ([IO.Path]::GetExtension($agent) -ieq '.ps1') {
    $raw | & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive `
      -ExecutionPolicy Bypass -File $agent --managed-worker 2>&1 |
      ForEach-Object { Write-WorkerLog ([string]$_) }
  } else {
    $raw | & $agent --managed-worker 2>&1 | ForEach-Object { Write-WorkerLog ([string]$_) }
  }
  $exitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($exitCode -eq 0) { Write-WorkerLog 'worker stopped'; break }
  if (((Get-Date) - $startedAt).TotalMinutes -ge 10) { $delay = $FirstRestartSeconds }
  Write-WorkerLog "worker exited with code $exitCode; restarting in $delay s"
  Start-Sleep -Seconds $delay
  $delay = [Math]::Min([Math]::Max($delay, 1) * 2, $MaximumRestartSeconds)
  Assert-WorkerArtifacts
}
