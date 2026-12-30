# Prepares this Windows host for managed MT5 accounts (users type login/password/server on the web and
# the worker runs MT5 for them). Run it once, as the Windows user that runs the backend, on the
# production host while the backend is up. It is safe to run again. See
# docs\MT5_BAREMETAL_MANAGED_EA_RUNBOOK.md.
#
#   .\tools\Setup-ManagedMT5.ps1
#
# It makes a second, separate MT5 for the worker (the market-data MT5 is only copied from, never
# changed), allows that MT5 to call the local gateway, proves it with a real request, writes the worker
# settings and then runs run-backend-production.ps1, which installs and starts the worker.
[CmdletBinding()]
param(
  # MT5 to copy the program files from. Default: MT5_TERMINAL_PATH in backend\.env.
  [string]$SourceTerminal,
  [string]$Root = 'C:\ProgramData\MarketLens\mt5',
  # Where the EA reaches the execution gateway (EXECUTION_GATEWAY_BIND).
  [string]$GatewayOrigin = 'http://127.0.0.1:8790',
  # Prepare everything, but do not restart the backend.
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$script:SetupRepoRoot = Split-Path -Parent $PSScriptRoot
$script:SlotId = 'slot-01'
$script:SlotProfile = 'MarketLens-slot-01'
$script:SlotPipe = 'marketlens-slot-01'
$script:ProbeProfile = 'MarketLens-probe'
$script:MetaQuotesPublisher = 'CN=MetaQuotes Ltd., O=MetaQuotes Ltd., S=Lemesos, C=CY'
. (Join-Path $PSScriptRoot 'mt5-baremetal\MT5ProvisioningState.ps1')
. (Join-Path $PSScriptRoot 'mt5-baremetal\MT5TerminalOptions.ps1')

function Write-SetupStep { param([string]$Text) Write-Host "==> $Text" -ForegroundColor Cyan }

function Assert-MetaQuotesFile {
  param([Parameter(Mandatory = $true)][string]$Path)
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  if ($signature.Status -ne 'Valid' -or [string]$signature.SignerCertificate.Subject -cne $script:MetaQuotesPublisher) {
    throw "This file is not signed by MetaQuotes: $Path"
  }
}

# MT5 keeps the data of an installation in a folder named after the installation path.
function Get-MT5StateRoot {
  param([Parameter(Mandatory = $true)][string]$InstallRoot)
  $md5 = [Security.Cryptography.MD5]::Create()
  try {
    $hash = $md5.ComputeHash([Text.Encoding]::Unicode.GetBytes($InstallRoot.TrimEnd('\').ToUpperInvariant()))
  } finally { $md5.Dispose() }
  return Join-Path $env:APPDATA ('MetaQuotes\Terminal\' + [BitConverter]::ToString($hash).Replace('-', ''))
}

function Get-MT5SlotProcess {
  param([Parameter(Mandatory = $true)][string]$TerminalPath)
  return @(Get-CimInstance Win32_Process -Filter "Name = 'terminal64.exe'" |
    Where-Object { [string]$_.ExecutablePath -ieq $TerminalPath })
}

function Get-MT5Build {
  param([Parameter(Mandatory = $true)][string]$TerminalPath)
  return [int](Get-Item -LiteralPath $TerminalPath).VersionInfo.FilePrivatePart
}

# MT5 downloads its updates while it runs and installs them at its next start, for which it asks for
# administrator rights. This MT5 gets newer program files from the market-data MT5 instead.
function Remove-MT5PendingUpdate {
  param([Parameter(Mandatory = $true)][string]$TerminalPath)
  $updates = Join-Path (Get-MT5StateRoot -InstallRoot (Split-Path -Parent $TerminalPath)) 'liveupdate'
  if (-not (Test-Path -LiteralPath $updates -PathType Container)) { return }
  if ((Get-Item -LiteralPath $updates -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "This folder is a link: $updates" }
  Remove-Item -LiteralPath $updates -Recurse -Force
}

function Stop-MT5Slot {
  param([Parameter(Mandatory = $true)][string]$TerminalPath, [switch]$Gently)
  foreach ($running in Get-MT5SlotProcess -TerminalPath $TerminalPath) {
    $process = Get-Process -Id $running.ProcessId -ErrorAction SilentlyContinue
    if ($null -eq $process) { continue }
    # A normal close is what makes MT5 write its options to common.ini.
    if ($Gently) { $null = $process.CloseMainWindow(); if ($process.WaitForExit(15000)) { continue } }
    $process.Kill()
    $null = $process.WaitForExit(10000)
  }
}

# Copies the program files by name. The source may be a portable installation, whose folder also holds
# account data; nothing of that may reach the worker's MT5.
function Copy-MT5ProgramFiles {
  param([Parameter(Mandatory = $true)][string]$SourceRoot, [Parameter(Mandatory = $true)][string]$InstallRoot)
  $terminal = Join-Path $InstallRoot 'terminal64.exe'
  $sourceTerminal = Join-Path $SourceRoot 'terminal64.exe'
  if ((Test-Path -LiteralPath $terminal -PathType Leaf) -and
    (Get-AuthenticodeSignature -LiteralPath $terminal).Status -eq 'Valid' -and
    (-not (Test-Path -LiteralPath $sourceTerminal -PathType Leaf) -or
      (Get-MT5Build $terminal) -ge (Get-MT5Build $sourceTerminal))) {
    Assert-MetaQuotesFile $terminal
    return $terminal
  }
  # The EURUSD history that comes with MT5. Without it the setup check cannot run: an EA does not start on
  # a chart without prices, and this MT5 has no account yet. "Default" is MT5 without an account.
  $bundled = @((Join-Path $SourceRoot 'Bases\Default'), (Join-Path (Get-MT5StateRoot -InstallRoot $SourceRoot) 'bases\Default')) |
    Where-Object { @(Get-ChildItem -Path (Join-Path $_ 'History\EURUSD\*.hcc') -File -ErrorAction SilentlyContinue).Count -gt 0 } |
    Select-Object -First 1
  if (-not $bundled) { throw "The MT5 installation at $SourceRoot has no bundled EURUSD history. Pass another one with -SourceTerminal." }
  foreach ($name in 'terminal64.exe', 'MetaEditor64.exe', 'Config\terminal.lic') {
    if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot $name) -PathType Leaf)) {
      throw "The MT5 installation at $SourceRoot has no $name."
    }
  }
  Assert-MetaQuotesFile $sourceTerminal
  Assert-MetaQuotesFile (Join-Path $SourceRoot 'MetaEditor64.exe')
  New-Item -ItemType Directory -Path (Join-Path $InstallRoot 'Config') -Force | Out-Null
  foreach ($name in 'MetaEditor64.exe', 'Terminal.ico', 'Config\terminal.lic', 'Config\servers.dat') {
    $source = Join-Path $SourceRoot $name
    if (Test-Path -LiteralPath $source -PathType Leaf) {
      Copy-Item -LiteralPath $source -Destination (Join-Path $InstallRoot $name) -Force
    }
  }
  if (Test-Path -LiteralPath (Join-Path $SourceRoot 'Sounds') -PathType Container) {
    Copy-Item -LiteralPath (Join-Path $SourceRoot 'Sounds') -Destination $InstallRoot -Recurse -Force
  }
  foreach ($pattern in 'History\EURUSD\*.hcc', 'Symbols\*.dat') {
    $destination = Join-Path $InstallRoot ('Bases\Default\' + (Split-Path -Parent $pattern))
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    Copy-Item -Path (Join-Path $bundled $pattern) -Destination $destination -Force
  }
  # Last, so that a copy that was cut short is made again.
  Copy-Item -LiteralPath $sourceTerminal -Destination $terminal -Force
  return $terminal
}

function New-MT5EaChart {
  param(
    [Parameter(Mandatory = $true)][string]$ExpertName,
    [Parameter(Mandatory = $true)][System.Collections.Specialized.OrderedDictionary]$Inputs
  )
  $lines = @('<chart>', 'symbol=EURUSD', 'period_type=0', 'period_size=1', '<expert>', "name=$ExpertName",
    "path=Experts\$ExpertName.ex5", 'expertmode=1', '<inputs>')
  $lines += @($Inputs.GetEnumerator() | ForEach-Object { '{0}={1}' -f $_.Key, $_.Value })
  $lines += @('</inputs>', '</expert>', '<window>', 'height=100', '<indicator>', 'name=Main', 'path=', 'apply=1',
    '</indicator>', '</window>', '</chart>', '')
  return $lines -join "`r`n"
}

# Algo trading on, and not switched off again when the worker logs in to an account or loads a profile.
# These three keys are plain text; everything else in the file, the encoded URL included, is kept.
function Set-MT5AlgoTradingAllowed {
  param([Parameter(Mandatory = $true)][string]$StateRoot)
  $path = Join-Path $StateRoot 'Config\common.ini'
  $text = [IO.File]::ReadAllText($path)
  $section = [regex]::Match($text, '(?ms)^\[Experts\]\r?\n.*?(?=^\[|\z)')
  if (-not $section.Success) { throw 'MT5 has not saved its Expert Advisors options yet.' }
  $updated = $section.Value
  foreach ($setting in @(@('Enabled', '1'), @('Account', '0'), @('Profile', '0'))) {
    $pattern = '(?m)^' + $setting[0] + '=[^\r\n]*'
    if ([regex]::Matches($updated, $pattern).Count -ne 1) { throw "MT5 options have no single $($setting[0]) setting." }
    $updated = [regex]::Replace($updated, $pattern, $setting[0] + '=' + $setting[1])
  }
  if ($updated -cne $section.Value) {
    [IO.File]::WriteAllText($path, $text.Remove($section.Index, $section.Length).Insert($section.Index, $updated),
      (New-Object Text.UnicodeEncoding($false, $true)))
  }
}

function Get-MT5ExpertSetting {
  param([Parameter(Mandatory = $true)][string]$StateRoot, [Parameter(Mandatory = $true)][string]$Name)
  $path = Join-Path $StateRoot 'Config\common.ini'
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return '' }
  $match = [regex]::Match([IO.File]::ReadAllText($path), '(?ms)^\[Experts\]\r?\n(?:(?!^\[).)*?^' + $Name + '=(?<v>[^\r\n]*)')
  return $match.Groups['v'].Value
}

function Install-MT5SlotProbe {
  param(
    [Parameter(Mandatory = $true)][string]$InstallRoot,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$GatewayOrigin
  )
  $experts = Join-Path $StateRoot 'MQL5\Experts'
  $profileRoot = Join-Path $StateRoot ('MQL5\Profiles\Charts\' + $script:ProbeProfile)
  foreach ($directory in $experts, $profileRoot) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
  $source = Join-Path $experts 'MarketLensSlotProbe.mq5'
  $binary = Join-Path $experts 'MarketLensSlotProbe.ex5'
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'mt5-baremetal\MarketLensSlotProbe.mq5') -Destination $source -Force
  if (Test-Path -LiteralPath $binary) { Remove-Item -LiteralPath $binary -Force }
  $log = Join-Path $experts 'MarketLensSlotProbe.log'
  $compiler = Start-Process -FilePath (Join-Path $InstallRoot 'MetaEditor64.exe') -PassThru -WindowStyle Hidden `
    -ArgumentList "/compile:`"$source`"", "/log:`"$log`""
  if (-not $compiler.WaitForExit(60000)) { $compiler.Kill(); throw 'MetaEditor did not finish compiling the setup check.' }
  if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "MetaEditor could not compile the setup check; see $log" }
  $chart = New-MT5EaChart -ExpertName 'MarketLensSlotProbe' -Inputs ([ordered]@{ GatewayUrl = $GatewayOrigin })
  Get-ChildItem -LiteralPath $profileRoot -Filter '*.chr' -File | Remove-Item -Force
  [IO.File]::WriteAllText((Join-Path $profileRoot 'chart01.chr'), $chart, (New-Object Text.UTF8Encoding($false)))
}

function Wait-MT5SlotReport {
  param([Parameter(Mandatory = $true)][string]$StateRoot, [int]$Seconds = 40, [scriptblock]$Until = { param($r) $r.gateway })
  $path = Join-Path $StateRoot 'MQL5\Files\marketlens-slot-probe.json'
  $deadline = (Get-Date).AddSeconds($Seconds)
  $report = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    try { $report = [IO.File]::ReadAllText($path) | ConvertFrom-Json } catch { continue }
    if ($null -ne $report -and (& $Until $report)) { break }
  }
  return $report
}

function Start-MT5SlotProbe {
  param([Parameter(Mandatory = $true)][string]$TerminalPath, [Parameter(Mandatory = $true)][string]$StateRoot)
  $report = Join-Path $StateRoot 'MQL5\Files\marketlens-slot-probe.json'
  if (Test-Path -LiteralPath $report) { Remove-Item -LiteralPath $report -Force }
  Remove-MT5PendingUpdate -TerminalPath $TerminalPath
  Start-Process -FilePath $TerminalPath -ArgumentList ('/profile:' + $script:ProbeProfile)
}

# Returns only when an EA in this MT5 has really reached the gateway and may trade after a restart.
function Enable-MT5SlotGatewayAccess {
  param(
    [Parameter(Mandatory = $true)][string]$TerminalPath,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$GatewayOrigin
  )
  Start-MT5SlotProbe -TerminalPath $TerminalPath -StateRoot $StateRoot
  # A new MT5 first compiles its examples, so the first report can take minutes.
  # Error 4014 means that MT5 refused the call because the URL is not allowed yet.
  $report = Wait-MT5SlotReport -StateRoot $StateRoot -Seconds 300 -Until { param($r) $r.gateway -or $r.error -eq 4014 }
  if ($null -eq $report) { Stop-MT5Slot -TerminalPath $TerminalPath; throw 'The setup check did not start in MT5.' }
  if (-not $report.gateway -and $report.error -eq 4014) {
    $problem = ''
    foreach ($attempt in 1..3) {
      try {
        $running = @(Get-MT5SlotProcess -TerminalPath $TerminalPath)
        if ($running.Count -eq 0) { throw 'MT5_NOT_RUNNING' }
        Set-MT5AllowedWebRequestUrl -ProcessId $running[0].ProcessId -Url $GatewayOrigin
        $problem = ''
        break
      } catch {
        $problem = $_.Exception.Message
        Start-Sleep -Seconds 3
      }
    }
    if ($problem) {
      if (@(Get-MT5SlotProcess -TerminalPath $TerminalPath).Count -eq 0) { Start-MT5SlotProbe -TerminalPath $TerminalPath -StateRoot $StateRoot }
      Write-Host "MT5's options could not be set automatically ($problem). Please do it in the MT5 window that is open now:" -ForegroundColor Yellow
      Write-Host "  1. Close any 'Open an Account' window. Press Ctrl+O and open the 'Expert Advisors' tab."
      Write-Host "  2. Tick 'Allow WebRequest for listed URL', double-click the empty row below it,"
      Write-Host "     type $GatewayOrigin and press Enter."
      Write-Host '  3. Press OK. This script goes on by itself (it waits up to 10 minutes).'
      $report = Wait-MT5SlotReport -StateRoot $StateRoot -Seconds 600
      if ($null -eq $report -or -not $report.gateway) {
        Stop-MT5Slot -TerminalPath $TerminalPath
        throw 'The URL was not allowed in MT5.'
      }
    }
  }
  Stop-MT5Slot -TerminalPath $TerminalPath -Gently
  Set-MT5AlgoTradingAllowed -StateRoot $StateRoot
  Start-MT5SlotProbe -TerminalPath $TerminalPath -StateRoot $StateRoot
  try {
    $report = Wait-MT5SlotReport -StateRoot $StateRoot -Until { param($r) $r.gateway -and $r.terminalTradeAllowed -and $r.expertTradeAllowed }
  } finally { Stop-MT5Slot -TerminalPath $TerminalPath }
  if ($null -eq $report) { throw 'The setup check did not start in MT5.' }
  if (-not $report.gateway) { throw "MT5 cannot reach $GatewayOrigin (HTTP $($report.status), MT5 error $($report.error))." }
  if (-not $report.terminalTradeAllowed -or -not $report.expertTradeAllowed) { throw 'Algo trading is still off in the MT5 of the worker.' }
  return $report
}

function Write-MT5SlotInputs {
  param(
    [Parameter(Mandatory = $true)][string]$InputRoot,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][string]$GatewayOrigin
  )
  New-Item -ItemType Directory -Path $InputRoot -Force | Out-Null
  $utf8 = New-Object Text.UTF8Encoding($false)
  $files = @{
    chart = Join-Path $InputRoot 'chart01.chr'
    settings = Join-Path $InputRoot 'experts.ini'
    attestation = Join-Path $InputRoot 'marketlens-webrequest-attestation.json'
  }
  [IO.File]::WriteAllText($files.chart, (New-MT5EaChart -ExpertName 'MarketLensExecutionEA' -Inputs ([ordered]@{
          GatewayUrl = $GatewayOrigin; PairingToken = ''; BootstrapPipe = $script:SlotPipe
        })), $utf8)
  # MT5 does not read experts.ini; it is this setup's record of the options that the check passed with.
  $record = @('[Experts]') + @('Enabled', 'Account', 'Profile', 'WebRequest', 'WebRequestUrl' | ForEach-Object {
      '{0}={1}' -f $_, (Get-MT5ExpertSetting -StateRoot $StateRoot -Name $_)
    })
  [IO.File]::WriteAllText($files.settings, ($record -join "`r`n") + "`r`n", $utf8)
  $attestation = [ordered]@{
    schemaVersion = 1
    settingsFileName = 'experts.ini'
    settingsSha256 = (Get-FileHash -LiteralPath $files.settings -Algorithm SHA256).Hash.ToLowerInvariant()
    allowedOrigins = @($GatewayOrigin)
    probeSucceeded = $true
  }
  [IO.File]::WriteAllText($files.attestation, ($attestation | ConvertTo-Json -Compress), $utf8)
  return $files
}

function New-MT5InstallInput {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$TerminalPath,
    [Parameter(Mandatory = $true)][string]$StateRoot,
    [Parameter(Mandatory = $true)][hashtable]$Files,
    [Parameter(Mandatory = $true)][string]$TokenPath,
    [Parameter(Mandatory = $true)][string]$GatewayOrigin
  )
  $hash = { param($path) (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
  $release = [IO.File]::ReadAllText((Join-Path $script:SetupRepoRoot 'frontend\public\downloads\MarketLensExecutionEA.release.json')) | ConvertFrom-Json
  return [ordered]@{
    schema_version = 1
    worker_root = Join-Path $Root 'worker'
    data_root = Join-Path $Root 'runtime'
    worker_identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    bootstrap_token_file = $TokenPath
    # MT5 downloads the broker's symbols on the first login, which can take longer than 30 seconds.
    startup_timeout_ms = 60000
    terminal_slots = @([ordered]@{
        slot_id = $script:SlotId
        terminal_path = $TerminalPath
        terminal_state_root = $StateRoot
        terminal_sha256 = & $hash $TerminalPath
        servers_sha256 = & $hash (Join-Path $StateRoot 'Config\servers.dat')
        terminal_license_sha256 = & $hash (Join-Path (Split-Path -Parent $TerminalPath) 'Config\terminal.lic')
        ea_path = Join-Path $StateRoot 'MQL5\Experts\MarketLensExecutionEA.ex5'
        ea_sha256 = ([string]$release.binarySha256).ToLowerInvariant()
        ea_bootstrap_pipe = $script:SlotPipe
        ea_profile = $script:SlotProfile
        ea_gateway_origin = $GatewayOrigin
        ea_chart_template_path = $Files.chart
        ea_chart_template_sha256 = & $hash $Files.chart
        ea_webrequest_settings_source_path = $Files.settings
        ea_webrequest_settings_sha256 = & $hash $Files.settings
        ea_topology_attestation_source_path = $Files.attestation
        ea_topology_attestation_sha256 = & $hash $Files.attestation
      })
  }
}

# The shared secret between the gateway and the worker. It is made here, stays on this host and is never
# printed. An existing one is kept.
function Set-MT5BootstrapToken {
  param([Parameter(Mandatory = $true)][string]$BackendEnvPath, [Parameter(Mandatory = $true)][string]$TokenPath)
  $token = Get-SetupEnvValue -BackendEnvPath $BackendEnvPath -Name 'EXECUTION_MT5_VM_BOOTSTRAP_TOKEN'
  if ($token.Length -lt 32) {
    $bytes = New-Object byte[] 32
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    $token = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    Set-ProvisionDotEnv -Path $BackendEnvPath -Assignments @{ EXECUTION_MT5_VM_BOOTSTRAP_TOKEN = $token }
  }
  # Only this user and SYSTEM may read it; the installer checks exactly that.
  $acl = New-Object Security.AccessControl.FileSecurity
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($identity in $user, (New-Object Security.Principal.SecurityIdentifier('S-1-5-18'))) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'Allow')))
  }
  if (Test-Path -LiteralPath $TokenPath) { Remove-Item -LiteralPath $TokenPath -Force }
  [IO.File]::Create($TokenPath).Dispose()
  [IO.File]::SetAccessControl($TokenPath, $acl)
  [IO.File]::WriteAllText($TokenPath, $token, (New-Object Text.UTF8Encoding($false)))
}

function Get-SetupEnvValue {
  param([Parameter(Mandatory = $true)][string]$BackendEnvPath, [Parameter(Mandatory = $true)][string]$Name)
  $match = [regex]::Match([IO.File]::ReadAllText($BackendEnvPath), '(?m)^[ \t]*' + [regex]::Escape($Name) + '[ \t]*=(?<v>[^\r\n]*)')
  return $match.Groups['v'].Value.Trim().Trim('"').Trim("'")
}

function Invoke-ManagedMT5Setup {
  $backendEnv = Join-Path $script:SetupRepoRoot 'backend\.env'
  if (-not (Test-Path -LiteralPath $backendEnv -PathType Leaf)) { throw 'backend\.env is missing: run this on the host that runs the backend.' }
  if (-not (Get-SetupEnvValue -BackendEnvPath $backendEnv -Name 'EXECUTION_MT5_IDENTITY_HMAC_KEY_FILE')) {
    throw 'EXECUTION_MT5_IDENTITY_HMAC_KEY_FILE is not set in backend\.env: run this on the production host.'
  }
  Write-SetupStep "Checking the execution gateway at $GatewayOrigin"
  try { $health = Invoke-RestMethod -Uri "$GatewayOrigin/health" -TimeoutSec 5 } catch {
    throw "The execution gateway does not answer at $GatewayOrigin. Start the backend first (.\run-backend-production.ps1), then run this again."
  }
  if ([string]$health.service -cne 'execution-gateway') { throw "Another program answers at $GatewayOrigin." }

  if (-not $NoStart) {
    Write-SetupStep 'Checking that this computer can compile the backend'
    & (Join-Path $script:SetupRepoRoot 'build-production.ps1') -CheckToolchain
  }

  if (-not $SourceTerminal) { $SourceTerminal = Get-SetupEnvValue -BackendEnvPath $backendEnv -Name 'MT5_TERMINAL_PATH' }
  if (-not $SourceTerminal) { $SourceTerminal = 'C:\Program Files\MetaTrader 5\terminal64.exe' }
  $installRoot = Join-Path $Root $script:SlotId
  $stateRoot = Get-MT5StateRoot -InstallRoot $installRoot
  if (Get-ScheduledTask -TaskName 'MarketLens MT5 Worker' -ErrorAction SilentlyContinue) {
    Write-SetupStep 'Stopping the installed worker'
    Stop-ScheduledTask -TaskName 'MarketLens MT5 Worker' -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name = 'mt5-vm-agent.exe'" |
      Where-Object { [string]$_.ExecutablePath -ieq (Join-Path $Root 'worker\mt5-vm-agent.exe') } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Write-SetupStep "Preparing the worker's own MT5 in $installRoot"
  Stop-MT5Slot -TerminalPath (Join-Path $installRoot 'terminal64.exe')
  $terminal = Copy-MT5ProgramFiles -SourceRoot (Split-Path -Parent $SourceTerminal) -InstallRoot $installRoot
  # An EA may not load in an MT5 that is older than the compiler it was made with.
  $release = [IO.File]::ReadAllText((Join-Path $script:SetupRepoRoot 'frontend\public\downloads\MarketLensExecutionEA.release.json')) | ConvertFrom-Json
  $neededBuild = ([version][string]$release.compilerVersion).Revision
  if ((Get-MT5Build $terminal) -lt $neededBuild) {
    throw "The EA needs MT5 build $neededBuild, but $SourceTerminal is build $(Get-MT5Build $terminal). Update that MT5 (Help > Check Desktop Updates, then restart it) and run this again."
  }
  # The market-data MT5 already knows the brokers in use; the list holds server addresses, no accounts.
  $servers = Join-Path $stateRoot 'Config\servers.dat'
  $knownServers = Join-Path (Get-MT5StateRoot -InstallRoot (Split-Path -Parent $SourceTerminal)) 'Config\servers.dat'
  if (-not (Test-Path -LiteralPath $servers) -and (Test-Path -LiteralPath $knownServers)) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $servers) -Force | Out-Null
    Copy-Item -LiteralPath $knownServers -Destination $servers
  }
  Install-MT5SlotProbe -InstallRoot $installRoot -StateRoot $stateRoot -GatewayOrigin $GatewayOrigin

  Write-SetupStep 'Allowing this MT5 to call the gateway'
  Write-Host '    An MT5 window opens and closes by itself, twice. Do not type or click in it, and do NOT log in there:' -ForegroundColor Yellow
  Write-Host '    you log in on the web after this script has finished.' -ForegroundColor Yellow
  $report = Enable-MT5SlotGatewayAccess -TerminalPath $terminal -StateRoot $stateRoot -GatewayOrigin $GatewayOrigin
  Write-Host "    MT5 build $($report.build) reached the gateway; algo trading is allowed." -ForegroundColor Green

  Write-SetupStep 'Writing the worker settings'
  $files = Write-MT5SlotInputs -InputRoot (Join-Path $Root 'inputs') -StateRoot $stateRoot -GatewayOrigin $GatewayOrigin
  $tokenPath = Join-Path $Root 'bootstrap.token'
  Set-MT5BootstrapToken -BackendEnvPath $backendEnv -TokenPath $tokenPath
  $installInput = New-MT5InstallInput -Root $Root -TerminalPath $terminal -StateRoot $stateRoot -Files $files `
    -TokenPath $tokenPath -GatewayOrigin $GatewayOrigin
  $inputPath = Join-Path $Root 'managed-worker-install-input.json'
  if (Test-Path -LiteralPath $inputPath) { Remove-Item -LiteralPath $inputPath -Force }
  Write-ProvisionCreateNew -Path $inputPath -Acl (New-ProvisionAcl) `
    -Bytes ((New-Object Text.UTF8Encoding($false)).GetBytes(($installInput | ConvertTo-Json -Depth 6)))
  Set-ProvisionDotEnv -Path $backendEnv -Assignments @{
    EXECUTION_MT5_MANAGED_WORKER_INSTALL_INPUT_FILE = $inputPath
    EXECUTION_MT5_MANAGED_WORKER_RECEIPT_FILE = ''
    EXECUTION_MT5_MANAGED_WORKER_ENABLED = 'true'
  }
  if ($NoStart) {
    Write-Host 'Ready. Run .\run-backend-production.ps1 to install and start the worker.' -ForegroundColor Green
    return
  }
  Write-SetupStep 'Restarting the backend with the worker'
  & (Join-Path $script:SetupRepoRoot 'run-backend-production.ps1')
  Write-Host 'Managed MT5 is on. Now log in, on the web and not in MT5: Trade > Add > Connect through the backend (demo account).' -ForegroundColor Green
}

if ($MyInvocation.InvocationName -ne '.') { Invoke-ManagedMT5Setup }
