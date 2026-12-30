"""Scripts that install the managed MT5 worker: real Windows PowerShell on throw-away files.

No MT5, scheduled task or network. The Options step needs a real MT5 and is proved by
``tools/Setup-ManagedMT5.ps1`` itself, which only succeeds after an EA has reached the gateway.
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PRELUDE = r"""
$ErrorActionPreference = 'Stop'
$repo = $env:SETUP_TEST_REPO
$temp = $env:SETUP_TEST_TEMP
function Require([bool]$Ok, [string]$Why) { if (-not $Ok) { throw "FAILED: $Why" } }
function Get-Failure([scriptblock]$Code) { try { $null = & $Code; '' } catch { [string]$_.Exception.Message } }
"""
SETUP = ". (Join-Path $repo 'tools\\Setup-ManagedMT5.ps1')\n"
WRAPPER = ". (Join-Path $repo 'tools\\Install-ProductionManagedWorker.ps1')\n"
INSTALLER = ". (Join-Path $repo 'tools\\mt5-baremetal\\Install-MT5BareMetalWorker.ps1')\n"


@unittest.skipUnless(os.name == "nt", "Windows PowerShell scripts")
class ManagedSetupTests(unittest.TestCase):
    def check(self, body: str) -> None:
        # PowerShell 7 hands down a module path that Windows PowerShell cannot use.
        env = {key: value for key, value in os.environ.items() if key.upper() != "PSMODULEPATH"}
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "check.ps1"
            script.write_text(PRELUDE + body + "\n'CHECK=PASS'\n", encoding="utf-8-sig")
            result = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script)],
                env={**env, "SETUP_TEST_REPO": str(ROOT), "SETUP_TEST_TEMP": temp},
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
            )
        self.assertEqual(0, result.returncode, result.stderr + result.stdout)
        self.assertIn("CHECK=PASS", result.stdout)

    def test_env_update_changes_only_the_named_keys(self) -> None:
        self.check(SETUP + r"""
$path = Join-Path $temp 'fixture.env'
$utf8 = New-Object Text.UTF8Encoding($false)
foreach ($newline in "`n", "`r`n") {
  [IO.File]::WriteAllText($path, ('# keep', 'EXECUTION_MT5_MANAGED_WORKER_ENABLED=false', 'LAST=x y' -join $newline), $utf8)
  Set-ProvisionDotEnv -Path $path -Assignments @{ EXECUTION_MT5_MANAGED_WORKER_ENABLED = 'true' }
  Require ([IO.File]::ReadAllText($path) -ceq ('# keep', 'EXECUTION_MT5_MANAGED_WORKER_ENABLED=true', 'LAST=x y' -join $newline)) 'other bytes changed'
}
Require ((Get-Failure { Set-ProvisionDotEnv -Path $path -Assignments @{ DATABASE_URL = 'x' } }) -ne '') 'a foreign key was accepted'
[IO.File]::WriteAllText($path, "EXECUTION_MT5_VM_BOOTSTRAP_TOKEN=a`nEXECUTION_MT5_VM_BOOTSTRAP_TOKEN=b", $utf8)
Require ((Get-Failure { Set-ProvisionDotEnv -Path $path -Assignments @{ EXECUTION_MT5_VM_BOOTSTRAP_TOKEN = 'c' } }) -ne '') 'a doubled key was accepted'
""")

    def test_algo_trading_edit_keeps_everything_else_in_common_ini(self) -> None:
        self.check(SETUP + r"""
New-Item -ItemType Directory -Path (Join-Path $temp 'Config') | Out-Null
$path = Join-Path $temp 'Config\common.ini'
$utf16 = New-Object Text.UnicodeEncoding($false, $true)
$text = "[Common]`r`nEnabled=7`r`nProfileLast=x`r`n[Experts]`r`nEnabled=0`r`nAccount=1`r`nProfile=1`r`nWebRequest=1`r`nWebRequestUrl=8DDA`r`n[Objects]`r`nAccount=5`r`n"
[IO.File]::WriteAllText($path, $text, $utf16)
Set-MT5AlgoTradingAllowed -StateRoot $temp
$expected = $text.Replace("Enabled=0`r`nAccount=1`r`nProfile=1", "Enabled=1`r`nAccount=0`r`nProfile=0")
Require ([IO.File]::ReadAllText($path) -ceq $expected) 'common.ini differs'
$bytes = [IO.File]::ReadAllBytes($path)
Require ($bytes[0] -eq 255 -and $bytes[1] -eq 254) 'MT5 needs UTF-16 with a byte order mark'
Require ((Get-MT5ExpertSetting -StateRoot $temp -Name 'WebRequestUrl') -ceq '8DDA') 'setting not read'
Require ((Get-MT5ExpertSetting -StateRoot $temp -Name 'ProfileLast') -ceq '') 'read another section'
[IO.File]::WriteAllText($path, "[Common]`r`nEnabled=0`r`n", $utf16)
Require ((Get-Failure { Set-MT5AlgoTradingAllowed -StateRoot $temp }) -ne '') 'missing section accepted'
""")

    def test_program_copy_takes_no_account_files_and_needs_the_bundled_history(self) -> None:
        self.check(SETUP + r"""
function Assert-MetaQuotesFile { param($Path) if (-not (Test-Path -LiteralPath $Path)) { throw "missing $Path" } }
$source = Join-Path $temp 'source'
foreach ($name in 'terminal64.exe', 'MetaEditor64.exe', 'Config\terminal.lic', 'Config\servers.dat', 'Config\accounts.dat',
    'Config\common.ini', 'Bases\Default\Symbols\symbols-0.dat', 'Bases\Broker-Live\trades\1.dat', 'MQL5\Files\private.txt') {
  $file = Join-Path $source $name
  New-Item -ItemType Directory -Path (Split-Path -Parent $file) -Force | Out-Null
  [IO.File]::WriteAllText($file, $name)
}
$target = Join-Path $temp 'slot'
Require ((Get-Failure { Copy-MT5ProgramFiles -SourceRoot $source -InstallRoot $target }) -like '*bundled EURUSD history*') 'copied an MT5 whose check cannot run'
New-Item -ItemType Directory -Path (Join-Path $source 'Bases\Default\History\EURUSD') | Out-Null
[IO.File]::WriteAllText((Join-Path $source 'Bases\Default\History\EURUSD\2024.hcc'), 'prices')
$null = Copy-MT5ProgramFiles -SourceRoot $source -InstallRoot $target
$copied = @(Get-ChildItem -LiteralPath $target -Recurse -File | ForEach-Object { $_.FullName.Substring($target.Length + 1) } | Sort-Object)
$expected = @('Bases\Default\History\EURUSD\2024.hcc', 'Bases\Default\Symbols\symbols-0.dat', 'Config\servers.dat',
  'Config\terminal.lic', 'MetaEditor64.exe', 'terminal64.exe')
Require (($copied -join '|') -ceq ($expected -join '|')) ('copied ' + ($copied -join '|'))
""")

    def test_the_slot_follows_the_market_data_mt5_and_never_updates_itself(self) -> None:
        # MT5 asks for administrator rights before it installs its own update; nobody answers on a server.
        self.check(SETUP + r"""
function Assert-MetaQuotesFile { param($Path) if (-not (Test-Path -LiteralPath $Path)) { throw "missing $Path" } }
function Get-AuthenticodeSignature { param($LiteralPath) [pscustomobject]@{ Status = 'Valid' } }
function Get-MT5Build { param($TerminalPath) [int][IO.File]::ReadAllText($TerminalPath) }
$source = Join-Path $temp 'source'
$target = Join-Path $temp 'slot'
foreach ($name in 'MetaEditor64.exe', 'Config\terminal.lic', 'Bases\Default\Symbols\symbols-0.dat', 'Bases\Default\History\EURUSD\2024.hcc') {
  $file = Join-Path $source $name
  New-Item -ItemType Directory -Path (Split-Path -Parent $file) -Force | Out-Null
  [IO.File]::WriteAllText($file, $name)
}
foreach ($step in @(@('6333', '6333'), @('6410', '6410'), @('6333', '6410'))) {
  [IO.File]::WriteAllText((Join-Path $source 'terminal64.exe'), $step[0])
  $terminal = Copy-MT5ProgramFiles -SourceRoot $source -InstallRoot $target
  Require ([IO.File]::ReadAllText($terminal) -ceq $step[1]) "source $($step[0]) left the slot at $([IO.File]::ReadAllText($terminal))"
}

$env:APPDATA = $temp
$state = Get-MT5StateRoot -InstallRoot $target
Remove-MT5PendingUpdate -TerminalPath $terminal
New-Item -ItemType Directory -Path (Join-Path $state 'liveupdate') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $state 'liveupdate\mt5clw64.6410'), 'package')
[IO.File]::WriteAllText((Join-Path $state 'origin.txt'), 'kept')
Remove-MT5PendingUpdate -TerminalPath $terminal
Require (-not (Test-Path -LiteralPath (Join-Path $state 'liveupdate'))) 'the pending update is still there'
Require (Test-Path -LiteralPath (Join-Path $state 'origin.txt')) 'removed more than the update'
""")

    def test_setup_inputs_are_accepted_by_the_installers_own_checks(self) -> None:
        self.check(SETUP + INSTALLER + r"""
New-Item -ItemType Directory -Path (Join-Path $temp 'state\Config') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $temp 'state\Config\common.ini'), "[Experts]`r`nEnabled=1`r`nAccount=0`r`nProfile=0`r`nWebRequest=1`r`nWebRequestUrl=8DDA`r`n", (New-Object Text.UnicodeEncoding($false, $true)))
$origin = 'http://127.0.0.1:8790'
$files = Write-MT5SlotInputs -InputRoot (Join-Path $temp 'inputs') -StateRoot (Join-Path $temp 'state') -GatewayOrigin $origin
$hash = { param($path) (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
$null = Assert-MT5BareMetalEaChartTemplateBoundary -Path $files.chart -ExpectedSha256 (& $hash $files.chart) `
  -BootstrapPipe 'marketlens-slot-01' -GatewayOrigin $origin
$null = Assert-MT5BareMetalWebRequestAttestationBoundary -Path $files.attestation -ExpectedSha256 (& $hash $files.attestation) `
  -ExpectedSettingsSha256 (& $hash $files.settings) -GatewayOrigin $origin
""")

    def test_the_wrapper_really_installs_when_asked_to(self) -> None:
        # Loading the installer inside the wrapper once reset -Execute, so production only did dry runs.
        self.check(WRAPPER + r"""
function Read-ProductionManagedWorkerInstallInputBoundary { [pscustomobject]@{} }
function Update-ProductionManagedWorkerSlotPinsBoundary {}
function Get-ProductionManagedWorkerInstallArgumentsBoundary { @{ AgentSha256 = 'a' } }
function Invoke-ProductionManagedWorkerAutoInstallCore { param([Parameter(ValueFromRemainingArguments = $true)]$Rest, [switch]$Execute) [bool]$Execute }
$call = @{ InstallInputPath = 'x'; BackendEnvPath = 'x'; RepoRoot = $temp; AgentPath = 'x'; GatewayUrl = 'x'; CredentialApiUrl = 'x' }
Require (Invoke-ProductionManagedWorkerAutoInstall @call -Execute) 'the install became a dry run'
Require (-not (Invoke-ProductionManagedWorkerAutoInstall @call)) 'a dry run became an install'
""")

    def test_the_wrapper_adopts_a_current_install_and_replaces_an_outdated_one(self) -> None:
        self.check(WRAPPER + r"""
$worker = [pscustomobject]@{ worker_root = $temp }
[IO.File]::WriteAllText((Join-Path $temp 'managed-worker-installation.json'), '{}')
$script:steps = @(); $script:outdated = $false
$call = @{
  InputObject = $worker; InstallerArguments = @{}; BackendEnvPath = 'x'
  InstallerInvoker = { param($a, $execute) $script:steps += "install:$execute"
    if ($execute) { [pscustomobject]@{ receipt_path = 'r' } } else { [pscustomobject]@{ status = 'DRY_RUN'; dry_run = $true } } }
  ReceiptValidator = { param($path) 'receipt' }
  AdoptionValidator = { param($receipt) if ($script:outdated) { throw 'MANAGED_MT5_WORKER_AUTOINSTALL_OUTDATED' } }
  ReceiptPersister = { param($env, $path) $path }
  Resetter = { $script:steps += 'reset' }
}
Require ((Invoke-ProductionManagedWorkerAutoInstallCore @call -Execute).status -ceq 'ADOPTED') 'current install not adopted'
Require ($script:steps.Count -eq 0) 'a current install was touched'
$script:outdated = $true
Require ((Get-Failure { Invoke-ProductionManagedWorkerAutoInstallCore @call }) -ceq 'MANAGED_MT5_WORKER_AUTOINSTALL_OUTDATED') 'dry run changed something'
Require ($script:steps.Count -eq 0) 'a dry run touched the install'
Require ((Invoke-ProductionManagedWorkerAutoInstallCore @call -Execute).status -ceq 'INSTALLED') 'outdated install kept'
Require (($script:steps -join ',') -ceq 'reset,install:False,install:True') ($script:steps -join ',')
""")

    def test_a_normal_user_can_protect_the_worker_folder_again(self) -> None:
        # Set-Acl needs administrator rights the second time, which broke every reinstall.
        self.check(INSTALLER + r"""
$worker = Join-Path $temp 'worker'
New-Item -ItemType Directory -Path (Join-Path $worker 'logs') -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $worker 'logs\worker.log'), 'x')
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($round in 1, 2) { Protect-MT5BareMetalRootBoundary -Path $worker -WorkerSid $sid }
foreach ($path in $worker, (Join-Path $worker 'logs\worker.log')) {
  Require (Get-Acl -LiteralPath $path).AreAccessRulesProtected "$path is open to others"
}
""")

    def test_the_launcher_restarts_the_worker_and_stops_on_a_changed_file(self) -> None:
        self.check(r"""
$agent = Join-Path $temp 'agent.ps1'
[IO.File]::WriteAllText($agent, @'
$count = Join-Path $PSScriptRoot 'count.txt'
Add-Content -LiteralPath $count -Value 'run'
[Console]::Error.WriteLine('mt5-vm-agent blocked: SOME_REASON')
exit $(if (@(Get-Content -LiteralPath $count).Count -ge 3) { 0 } else { 2 })
'@)
$hash = { param($path) (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
$config = Join-Path $temp 'managed-worker.json'
[IO.File]::WriteAllText($config, (@{ worker_substrate = 'bare_metal'; process = @{ terminal_slots = @(@{ slot_id = 'slot-01' }); artifact_pins = @{ agent_sha256 = (& $hash $agent) } } } | ConvertTo-Json -Depth 5))
$launcher = Join-Path $repo 'tools\mt5-baremetal\Start-MT5BareMetalWorker.ps1'
$call = @{ AgentPath = $agent; ConfigPath = $config; ExpectedAgentSha256 = (& $hash $agent); ExpectedConfigSha256 = (& $hash $config); FirstRestartSeconds = 0; MaximumRestartSeconds = 0 }
& $launcher @call
Require (@(Get-Content (Join-Path $temp 'count.txt')).Count -eq 3) 'worker was not restarted until it ended cleanly'
$log = [IO.File]::ReadAllText((Join-Path $temp 'logs\worker.log'))
Require ($log -like '*SOME_REASON*' -and $log -like '*exited with code 2*' -and $log -like '*worker stopped*') $log
Add-Content -LiteralPath $config -Value ' '
Require ((Get-Failure { & $launcher @call }) -ceq 'BAREMETAL_LAUNCH_CONFIG_HASH_MISMATCH') 'started with a changed config'
""")


if __name__ == "__main__":
    unittest.main()
