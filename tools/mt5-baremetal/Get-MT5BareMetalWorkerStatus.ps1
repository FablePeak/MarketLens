[CmdletBinding()]
param(
  [string]$TaskName,
  [string]$WorkerIdentity,
  [string]$PowerShellPath,
  [string]$LauncherPath,
  [string]$AgentPath,
  [ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$AgentSha256,
  [string]$ConfigPath,
  [ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ConfigSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'MT5TaskContract.ps1')

function Get-MT5BareMetalWorkerStatusCore {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][string]$TaskName,
    [Parameter(Mandatory = $true)][string]$WorkerIdentity,
    [Parameter(Mandatory = $true)][string]$PowerShellPath,
    [Parameter(Mandatory = $true)][string]$LauncherPath,
    [Parameter(Mandatory = $true)][string]$AgentPath,
    [Parameter(Mandatory = $true)][string]$AgentSha256,
    [Parameter(Mandatory = $true)][string]$ConfigPath,
    [Parameter(Mandatory = $true)][string]$ConfigSha256
  )
  foreach ($entry in @(
    [pscustomobject]@{ path = $AgentPath; hash = $AgentSha256; code = 'BAREMETAL_STATUS_AGENT_INVALID' },
    [pscustomobject]@{ path = $ConfigPath; hash = $ConfigSha256; code = 'BAREMETAL_STATUS_CONFIG_INVALID' },
    [pscustomobject]@{ path = $LauncherPath; hash = $null; code = 'BAREMETAL_STATUS_LAUNCHER_INVALID' },
    [pscustomobject]@{ path = $PowerShellPath; hash = $null; code = 'BAREMETAL_STATUS_POWERSHELL_INVALID' }
  )) {
    $failureCode = [string]$entry.code
    try {
      if (-not [IO.Path]::IsPathRooted([string]$entry.path)) {
        throw $failureCode
      }
      $full = [IO.Path]::GetFullPath([string]$entry.path)
      if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        throw $failureCode
      }
      $cursor = Get-Item -LiteralPath $full -Force -ErrorAction Stop
      while ($null -ne $cursor) {
        if (($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
          throw $failureCode
        }
        $cursor = if ($cursor -is [IO.FileInfo]) { $cursor.Directory } else { $cursor.Parent }
      }
      if ($null -ne $entry.hash) {
        $actual = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
        if (-not [string]::Equals(
            $actual,
            [string]$entry.hash,
            [StringComparison]::OrdinalIgnoreCase
          )) {
          throw $failureCode
        }
      }
    } catch {
      throw $failureCode
    }
  }
  $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
  if ($config.worker_substrate -cne 'bare_metal' -or
      $config.process.worker_id -isnot [string] -or
      [string]$config.process.worker_id -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' -or
      $config.process.terminal_slots.Count -lt 1 -or
      $config.process.terminal_slots.Count -gt 4 -or
      -not [string]::Equals(
        [string]$config.process.artifact_pins.agent_sha256,
        $AgentSha256,
        [StringComparison]::OrdinalIgnoreCase
      )) {
    throw 'BAREMETAL_STATUS_CONFIG_INVALID'
  }
  $expectedArguments = Get-MT5BareMetalTaskArgumentsBoundary `
    -LauncherPath $LauncherPath -AgentPath $AgentPath -ConfigPath $ConfigPath `
    -ExpectedAgentSha256 $AgentSha256 -ExpectedConfigSha256 $ConfigSha256
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  Assert-MT5BareMetalTaskContractBoundary -Task $task `
    -WorkerIdentity $WorkerIdentity -PowerShellPath $PowerShellPath `
    -ExpectedArguments $expectedArguments
  $taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop
  # Failures are above the range of [int], for example 0xC000013A for a closed window.
  $lastTaskResult = [long]$taskInfo.LastTaskResult
  # Task Scheduler reports SCHED_S_TASK_RUNNING (0x00041301) while a
  # long-lived worker action is healthy and still executing.
  $healthyResults = @(0, 0x00041301)
  $healthy = [string]$task.State -ceq 'Running' -and $lastTaskResult -in $healthyResults
  [pscustomobject][ordered]@{
    status = if ($healthy) { 'HEALTHY' } else { 'DEGRADED' }
    task_state = [string]$task.State
    last_task_result = $lastTaskResult
    worker_id = [string]$config.process.worker_id
    slot_count = @($config.process.terminal_slots).Count
  }
}

if ($MyInvocation.InvocationName -ne '.') {
  Get-MT5BareMetalWorkerStatusCore @PSBoundParameters | ConvertTo-Json -Depth 4
}
