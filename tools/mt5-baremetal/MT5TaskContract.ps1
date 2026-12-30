# The Scheduled Task of the worker: how it is called and what it must look like when Windows gives it back.

function Get-MT5BareMetalTaskArgumentsBoundary {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][string]$LauncherPath,
    [Parameter(Mandatory = $true)][string]$AgentPath,
    [Parameter(Mandatory = $true)][string]$ConfigPath,
    [Parameter(Mandatory = $true)][string]$ExpectedAgentSha256,
    [Parameter(Mandatory = $true)][string]$ExpectedConfigSha256
  )
  foreach ($value in @($LauncherPath, $AgentPath, $ConfigPath)) {
    if ([string]::IsNullOrWhiteSpace($value) -or $value.IndexOfAny([char[]]"`"`r`n`0") -ge 0) {
      throw 'BAREMETAL_TASK_ARGUMENT_INVALID'
    }
  }
  foreach ($hash in @($ExpectedAgentSha256, $ExpectedConfigSha256)) {
    if ($hash -notmatch '^[A-Fa-f0-9]{64}$') {
      throw 'BAREMETAL_TASK_ARGUMENT_INVALID'
    }
  }
  # Hidden: a worker window on the desktop would end the worker when somebody closes it.
  return '-WindowStyle Hidden -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -AgentPath "{1}" -ConfigPath "{2}" -ExpectedAgentSha256 {3} -ExpectedConfigSha256 {4}' -f `
    $LauncherPath, $AgentPath, $ConfigPath, `
    $ExpectedAgentSha256.ToLowerInvariant(), $ExpectedConfigSha256.ToLowerInvariant()
}

# Windows returns the user of a task without the computer name ("Duong" for "HOST\Duong"), so accounts
# are compared by their security id and not by their spelling.
function Test-MT5BareMetalSameAccountBoundary {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Actual,
    [Parameter(Mandatory = $true)][string]$Expected
  )
  if ([string]::IsNullOrWhiteSpace($Actual)) { return $false }
  if ([string]::Equals($Actual, $Expected, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  try {
    $ids = foreach ($name in $Actual, $Expected) {
      if ($name -match '^S-1-[0-9-]+$') { $name }
      else { ([Security.Principal.NTAccount]$name).Translate([Security.Principal.SecurityIdentifier]).Value }
    }
    return $ids[0] -ceq $ids[1]
  } catch {
    return $false
  }
}

function Assert-MT5BareMetalTaskContractBoundary {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][object]$Task,
    [Parameter(Mandatory = $true)][string]$WorkerIdentity,
    [Parameter(Mandatory = $true)][string]$PowerShellPath,
    [Parameter(Mandatory = $true)][string]$ExpectedArguments
  )
  $actions = @($Task.Actions)
  $triggers = @($Task.Triggers)
  if ($actions.Count -ne 1 -or $triggers.Count -ne 1 -or $null -eq $Task.Principal) {
    throw 'BAREMETAL_TASK_CONTRACT_INVALID'
  }
  $triggerClass = [string]$triggers[0].CimClass.CimClassName
  if (-not [string]::Equals(
        [string]$actions[0].Execute,
        $PowerShellPath,
        [StringComparison]::OrdinalIgnoreCase
      ) -or
      [string]$actions[0].Arguments -cne $ExpectedArguments -or
      -not (Test-MT5BareMetalSameAccountBoundary -Actual ([string]$Task.Principal.UserId) -Expected $WorkerIdentity) -or
      [string]$Task.Principal.LogonType -cne 'Interactive' -or
      [string]$Task.Principal.RunLevel -cne 'Limited' -or
      [bool]$Task.Settings.DisallowStartIfOnBatteries -or
      [bool]$Task.Settings.StopIfGoingOnBatteries -or
      -not [bool]$triggers[0].Enabled -or
      -not (Test-MT5BareMetalSameAccountBoundary -Actual ([string]$triggers[0].UserId) -Expected $WorkerIdentity) -or
      $triggerClass -cne 'MSFT_TaskLogonTrigger') {
    throw 'BAREMETAL_TASK_CONTRACT_INVALID'
  }
}
