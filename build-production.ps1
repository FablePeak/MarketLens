[CmdletBinding()]
param(
  [switch]$SkipMT5PythonSetup,
  [switch]$BackendOnly,
  [switch]$StageApi,
  # Only check that this computer can compile the backend; builds nothing.
  [switch]$CheckToolchain,
  # Install Microsoft's C++ tools and the Windows SDK if they are missing; builds nothing.
  [switch]$InstallCompiler
)

$ErrorActionPreference = "Stop"

# Builds the deployable Go API and Next.js frontend without starting either
# service. Runtime secrets stay in ignored .env/.env.local files. By default it
# also provisions the Python runtime required by the private MT5 market-data
# sidecar. The Rust execution gateway is always part of the backend artifact.
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$backendDir = Join-Path $repoRoot "backend"
$frontendDir = Join-Path $repoRoot "frontend"
$mt5VenvDir = Join-Path $backendDir ".venv-mt5"
$mt5Python = Join-Path $mt5VenvDir "Scripts\python.exe"
$mt5Requirements = Join-Path $backendDir "bridge\mt5_stream\requirements.txt"
$apiArtifactName = if ($StageApi) { "api.next.exe" } else { "api.exe" }
$apiArtifact = Join-Path $backendDir "bin\$apiArtifactName"
$gatewayArtifactName = if ($StageApi) { "execution-gateway.next.exe" } else { "execution-gateway.exe" }
$gatewayArtifact = Join-Path $backendDir "bin\$gatewayArtifactName"
$executionManifest = Join-Path $backendDir "execution\Cargo.toml"
$builtGateway = Join-Path $backendDir "execution\target\release\execution-gateway.exe"
$builtAgent = Join-Path $backendDir "execution\target\release\mt5-vm-agent.exe"
$eaPublishScript = Join-Path $backendDir "bridge\mt5_ea\Publish-MarketLensExecutionEA.ps1"
$fxcmRequirements = Join-Path $backendDir "bridge\fxcm_stream\requirements.txt"

function Get-BackendSetting {
  param([Parameter(Mandatory = $true)][string]$Name)
  $processValue = [Environment]::GetEnvironmentVariable($Name)
  if (-not [string]::IsNullOrWhiteSpace($processValue)) { return $processValue.Trim() }
  $envFile = Join-Path $backendDir ".env"
  if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) { return "" }
  foreach ($line in Get-Content -LiteralPath $envFile) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#") -or -not $trimmed.Contains("=")) { continue }
    $parts = $trimmed.Split("=", 2)
    if ($parts[0].Trim() -eq $Name) { return $parts[1].Trim().Trim('"').Trim("'") }
  }
  return ""
}

function Resolve-GoPath {
  $go = Get-Command go -ErrorAction SilentlyContinue
  if ($go) { return $go.Source }
  if (Test-Path "C:\Program Files\Go\bin\go.exe") { return "C:\Program Files\Go\bin\go.exe" }
  throw "Go SDK not found. Install Go and rerun this script."
}

# Runs a script block with these environment variables, then puts the old ones back.
function Invoke-WithEnvironment {
  param(
    [Parameter(Mandatory = $true)][hashtable]$Environment,
    [Parameter(Mandatory = $true)][scriptblock]$Script
  )
  $previous = @{}
  foreach ($name in $Environment.Keys) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $Environment[$name])
  }
  try {
    & $Script
  } finally {
    foreach ($name in $previous.Keys) {
      # Not SetEnvironmentVariable with $null: PowerShell 7 would leave an empty variable behind.
      if ($null -eq $previous[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
      else { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    }
  }
}

function New-BuildCheckFolder {
  return (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("marketlens-build-" + [guid]::NewGuid().ToString("N")))).FullName
}

# What Microsoft's own vcvars64.bat sets for one version of the C++ tools.
function Get-MsvcEnvironment {
  param(
    [Parameter(Mandatory = $true)][string]$Installation,
    [Parameter(Mandatory = $true)][string]$Version
  )
  $folder = New-BuildCheckFolder
  try {
    $batch = Join-Path $folder "environment.cmd"
    # Values left by another Visual Studio window or a stale setting would win over the ones asked for.
    Set-Content -LiteralPath $batch -Encoding ASCII -Value @'
@echo off
for /f "delims==" %%v in ('set VSCMD_ 2^>nul') do set "%%v="
for /f "delims==" %%v in ('set __VSCMD_ 2^>nul') do set "%%v="
for %%v in (INCLUDE EXTERNAL_INCLUDE LIB LIBPATH VCINSTALLDIR VCToolsInstallDir VCToolsVersion VSINSTALLDIR WindowsSdkDir WindowsSDKVersion UniversalCRTSdkDir UCRTVersion) do set "%%v="
set "VSCMD_SKIP_SENDTELEMETRY=1"
call "%MARKETLENS_VCVARS%" -vcvars_ver=%MARKETLENS_VC_VERSION% > "%~dp0vcvars.txt" 2>&1
set > "%~dp0environment.txt"
'@
    Invoke-WithEnvironment -Environment @{
      MARKETLENS_VCVARS = Join-Path $Installation "VC\Auxiliary\Build\vcvars64.bat"
      MARKETLENS_VC_VERSION = $Version
    } -Script { & cmd.exe /u /d /c $batch | Out-Null }
    $environment = @{}
    foreach ($line in Get-Content -LiteralPath (Join-Path $folder "environment.txt") -Encoding Unicode) {
      $name, $value = $line.Split("=", 2)
      if (-not $name -or -not $value -or $name -like "MARKETLENS_VC*" -or $name -eq "PROMPT") { continue }
      if ([Environment]::GetEnvironmentVariable($name) -cne $value) { $environment[$name] = $value }
    }
    return $environment
  } finally {
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# Compiles and links a small Windows program. Returns "" or the reason why that failed.
function Test-MsvcEnvironment {
  param([Parameter(Mandatory = $true)][hashtable]$Environment)
  $folder = New-BuildCheckFolder
  try {
    Set-Content -LiteralPath (Join-Path $folder "check.c") -Encoding ASCII -Value @'
#include <stdio.h>
#include <windows.h>
int main(void) { printf("%lu", GetCurrentProcessId()); return 0; }
'@
    Push-Location -LiteralPath $folder
    try {
      Invoke-WithEnvironment -Environment $Environment -Script {
        & cmd.exe /d /c "cl.exe /nologo check.c /link /out:check.exe > output.txt 2>&1"
      }
    } finally {
      Pop-Location
    }
    if (Test-Path -LiteralPath (Join-Path $folder "check.exe") -PathType Leaf) { return "" }
    # Without an SDK vcvars64.bat sets this version to "\".
    if ($Environment.Count -gt 0 -and -not "$($Environment["WindowsSDKVersion"])".Trim("\")) { return "the Windows SDK is missing" }
    $output = @(Get-Content -LiteralPath (Join-Path $folder "output.txt") -ErrorAction SilentlyContinue | Where-Object { $_.Trim() })
    return "a test program does not compile: " + (($output | Select-Object -Last 2) -join " ")
  } finally {
    Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Get-VisualStudioInstallations {
  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
  if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { return @() }
  $found = (& $vswhere -all -products * -sort -include packages -format json | Out-String) | ConvertFrom-Json
  return @($found | ForEach-Object {
    [pscustomobject]@{
      Path = $_.installationPath
      Product = $_.productId
      Version = [version]$_.installationVersion
      HasSdkEntry = @($_.packages | Where-Object { $_.id -match "^Microsoft\.VisualStudio\.Component\.Windows1[01]SDK\.\d+$" }).Count -gt 0
    }
  })
}

# The ring and aws-lc-sys crates contain C code, so Rust for MSVC also needs Microsoft's C++ tools
# and the Windows SDK. Rust reports any missing part as "cl.exe not found", also when cl.exe is
# there. So do not look for files: load Microsoft's environment, compile something, build in it.
function Resolve-MsvcToolchain {
  $problems = @()
  $installations = @(Get-VisualStudioInstallations)
  foreach ($installation in $installations) {
    $versions = @(Get-Item -Path (Join-Path $installation.Path "VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe") -ErrorAction SilentlyContinue |
      ForEach-Object { $_.Directory.Parent.Parent.Parent.Name } | Sort-Object -Descending { [version]$_ })
    if ($versions.Count -eq 0) { $problems += "$($installation.Path): the C++ tools are missing" }
    foreach ($version in $versions) {
      $environment = Get-MsvcEnvironment -Installation $installation.Path -Version $version
      $problem = Test-MsvcEnvironment -Environment $environment
      if (-not $problem) { return @{ Environment = $environment; Name = "Microsoft C++ $version"; Error = "" } }
      $problems += "$($installation.Path), C++ tools ${version}: $problem"
    }
  }
  if ((Get-Command cl.exe -ErrorAction SilentlyContinue) -and -not (Test-MsvcEnvironment -Environment @{})) {
    return @{ Environment = @{}; Name = "cl.exe of this window"; Error = "" }
  }

  return @{ Environment = @{}; Name = ""; Error = ("Rust on this computer needs Microsoft's C++ compiler, and that does not work here:`n  " +
      ($problems -join "`n  ") + "`n`nInstall what is missing (several GB, Windows asks for administrator rights):`n`n" +
      "  .\build-production.ps1 -InstallCompiler`n") }
}

# The program that adds the missing C++ parts, for the first Visual Studio of this computer or a new one.
function Get-MsvcInstallCommand {
  $installation = @(Get-VisualStudioInstallations) | Select-Object -First 1
  if (-not $installation) {
    return @{ File = "winget.exe"; Elevate = $false; Arguments = "install --id Microsoft.VisualStudio.2022.BuildTools --exact --force --override " +
        "`"--passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended`"" }
  }
  $setup = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\setup.exe"
  $target = "--installPath `"$($installation.Path)`" --passive --norestart"
  $hasTools = Test-Path -Path (Join-Path $installation.Path "VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe")
  # Visual Studio lists an SDK whose files are gone: adding it again would do nothing.
  if ($hasTools -and $installation.HasSdkEntry) { return @{ File = $setup; Elevate = $true; Arguments = "repair $target" } }
  $workload = if ($installation.Product -like "*.BuildTools") { "VCTools" } else { "NativeDesktop" }
  $parts = "--add Microsoft.VisualStudio.Workload.$workload --includeRecommended"
  if ($installation.Version -ge [version]"17.13" -and $installation.Version.Major -eq 17) {
    $parts += " --add Microsoft.VisualStudio.Component.Windows11SDK.26100"
  }
  return @{ File = $setup; Elevate = $true; Arguments = "modify $target $parts" }
}

function Install-MsvcToolchain {
  $command = Get-MsvcInstallCommand
  Write-Host "Installing Microsoft's C++ tools and the Windows SDK. Say Yes when Windows asks, and wait until its window is done..." -ForegroundColor Cyan
  Write-Host "$($command.File) $($command.Arguments)"
  $options = @{ FilePath = $command.File; ArgumentList = $command.Arguments; Wait = $true; PassThru = $true }
  if ($command.Elevate) { $options.Verb = "RunAs" }
  $running = @(Get-Process -Name setup -ErrorAction SilentlyContinue | ForEach-Object Id)
  $process = Start-Process @options
  # The installer may first update itself and go on in a new process.
  do { Start-Sleep -Seconds 5 } while (Get-Process -Name setup -ErrorAction SilentlyContinue | Where-Object { $running -notcontains $_.Id })
  Write-Host "The installer ended with code $($process.ExitCode) (0 = done, 3010 = done, restart Windows)."
}

function Get-CargoHost {
  param([Parameter(Mandatory = $true)][string]$CargoPath)
  return [string](& $CargoPath -vV | Where-Object { $_ -like "host:*" } | ForEach-Object { $_.Substring(5).Trim() })
}

# Rust of this computer, else the repository's own (.tools, for Windows GNU with llvm-mingw as C compiler).
function Resolve-RustToolchain {
  $portableCargo = Join-Path $repoRoot ".tools\cargo\bin\cargo.exe"
  $portableRustupHome = Join-Path $repoRoot ".tools\rustup"
  $hasPortable = (Test-Path -LiteralPath $portableCargo -PathType Leaf) -and
    (Test-Path -LiteralPath $portableRustupHome -PathType Container)

  $cargo = Get-Command cargo.exe -ErrorAction SilentlyContinue
  if (-not $cargo) { $cargo = Get-Command cargo -ErrorAction SilentlyContinue }
  if ($cargo -and $cargo.Source -ne $portableCargo) {
    if ((Get-CargoHost $cargo.Source) -notlike "*-msvc") {
      return @{ Path = $cargo.Source; Prefix = @(); Environment = @{}; Compiler = "no Microsoft C++ needed" }
    }
    $msvc = Resolve-MsvcToolchain
    if (-not $msvc.Error) {
      return @{ Path = $cargo.Source; Prefix = @(); Environment = $msvc.Environment; Compiler = $msvc.Name }
    }
    if (-not $hasPortable) {
      throw $msvc.Error
    }
    Write-Host "No working Microsoft C++ compiler here; using the Rust toolchain in .tools." -ForegroundColor Yellow
  }
  if (-not $hasPortable) {
    throw "Rust Cargo was not found. Install stable Rust or provision the repository toolchain."
  }
  $env:CARGO_HOME = Join-Path $repoRoot ".tools\cargo"
  $env:RUSTUP_HOME = $portableRustupHome
  $llvmBin = Get-ChildItem -LiteralPath (Join-Path $repoRoot ".tools\llvm-mingw") -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName "bin" } |
    Where-Object { Test-Path -LiteralPath $_ -PathType Container } |
    Select-Object -First 1
  if ($llvmBin) {
    $env:PATH = "$llvmBin;$($env:CARGO_HOME)\bin;$env:PATH"
  }
  return @{ Path = $portableCargo; Prefix = @("+stable-x86_64-pc-windows-gnu"); Environment = @{}; Compiler = "llvm-mingw" }
}

if ($InstallCompiler) {
  $msvc = Resolve-MsvcToolchain
  if ($msvc.Error) {
    Install-MsvcToolchain
    $msvc = Resolve-MsvcToolchain
    if ($msvc.Error) { throw $msvc.Error }
  }
  Write-Host "The C++ compiler works ($($msvc.Name))." -ForegroundColor Green
  return
}

# Before anything is installed or built: a missing compiler should not show up after minutes.
$goPath = Resolve-GoPath
$rust = Resolve-RustToolchain
$cargoPath = $rust.Path
$cargoPrefix = $rust.Prefix
if ($CheckToolchain) {
  Write-Host "This computer can compile the backend (Go: $goPath, Rust: $cargoPath $cargoPrefix, C: $($rust.Compiler))." -ForegroundColor Green
  return
}

if (-not $SkipMT5PythonSetup) {
  if ($env:OS -ne "Windows_NT") {
    throw "MT5 Python setup requires Windows because the MetaTrader5 package is Windows-only. Use -SkipMT5PythonSetup only for a non-MT5 build."
  }

  if (-not (Test-Path -LiteralPath $mt5Python -PathType Leaf)) {
    Write-Host "Creating MT5 market-data Python environment..." -ForegroundColor Cyan
    $configuredPython = $env:MT5_STREAM_PYTHON
    if ($configuredPython -and (Test-Path -LiteralPath $configuredPython -PathType Leaf)) {
      & $configuredPython -m venv $mt5VenvDir
    } else {
      $pyLauncher = Get-Command py.exe -ErrorAction SilentlyContinue
      $pythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
      if ($pyLauncher) {
        & $pyLauncher.Source -3 -m venv $mt5VenvDir
      } elseif ($pythonCommand) {
        & $pythonCommand.Source -m venv $mt5VenvDir
      } else {
        throw "Python 3 was not found. Install 64-bit Python for Windows (or set MT5_STREAM_PYTHON to an existing python.exe) and rerun."
      }
    }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $mt5Python -PathType Leaf)) {
      throw "Failed to create backend\.venv-mt5."
    }
  }

  Write-Host "Installing MT5 market-data dependencies..." -ForegroundColor Cyan
  & $mt5Python -m pip install --disable-pip-version-check --requirement $mt5Requirements
  if ($LASTEXITCODE -ne 0) { throw "MT5 Python dependency install failed (exit $LASTEXITCODE)." }

  & $mt5Python -c "import MetaTrader5, websockets"
  if ($LASTEXITCODE -ne 0) { throw "MT5 Python dependency check failed (exit $LASTEXITCODE)." }

}

# FXCM market-data sidecar (opt-in, FXCM_FEED_ENABLED=true). ForexConnect ships
# Windows wheels only for 64-bit CPython 3.5-3.7, so it needs its own Python:
# FXCM_STREAM_PYTHON names that python.exe (an embeddable 3.7.9 with pip works).
if ((Get-BackendSetting "FXCM_FEED_ENABLED") -eq "true") {
  $fxcmPython = Get-BackendSetting "FXCM_STREAM_PYTHON"
  if (-not $fxcmPython -or -not (Test-Path -LiteralPath $fxcmPython -PathType Leaf)) {
    throw "FXCM_FEED_ENABLED=true needs FXCM_STREAM_PYTHON = a 64-bit Python 3.7 python.exe (ForexConnect has no wheel for newer Python)."
  }
  Write-Host "Installing FXCM market-data dependencies..." -ForegroundColor Cyan
  & $fxcmPython -m pip install --disable-pip-version-check --requirement $fxcmRequirements
  if ($LASTEXITCODE -ne 0) { throw "FXCM Python dependency install failed (exit $LASTEXITCODE)." }
  & $fxcmPython -c "import forexconnect, websockets"
  if ($LASTEXITCODE -ne 0) { throw "FXCM Python dependency check failed (exit $LASTEXITCODE)." }
}

Write-Host "Building Go API..." -ForegroundColor Cyan
Push-Location $backendDir
try {
  $env:GOTOOLCHAIN = "auto"
  $env:GOCACHE = Join-Path $repoRoot ".gocache"
  $env:GOTMPDIR = Join-Path $repoRoot ".gotmp"
  New-Item -ItemType Directory -Path $env:GOCACHE, $env:GOTMPDIR -Force | Out-Null
  New-Item -ItemType Directory -Path ".\bin" -Force | Out-Null
  & $goPath build -trimpath -ldflags="-s -w" -o $apiArtifact ".\cmd\api"
  if ($LASTEXITCODE -ne 0) { throw "Go API build failed (exit $LASTEXITCODE)." }
} finally {
  Pop-Location
}

Write-Host "Building Rust execution gateway and managed worker..." -ForegroundColor Cyan
Invoke-WithEnvironment -Environment $rust.Environment -Script {
  & $cargoPath @cargoPrefix build --manifest-path $executionManifest --workspace --locked --release
}
if ($LASTEXITCODE -ne 0) { throw "Rust execution gateway build failed (exit $LASTEXITCODE)." }
if (-not (Test-Path -LiteralPath $builtGateway -PathType Leaf)) {
  throw "Rust build did not produce backend\execution\target\release\execution-gateway.exe."
}
if (-not (Test-Path -LiteralPath $builtAgent -PathType Leaf)) {
  throw "Rust build did not produce backend\execution\target\release\mt5-vm-agent.exe."
}
Copy-Item -LiteralPath $builtGateway -Destination $gatewayArtifact -Force

if (-not $BackendOnly) {
  Write-Host "Verifying downloadable MT5 EA release..." -ForegroundColor Cyan
  & $eaPublishScript -VerifyOnly

  Write-Host "Building Next.js frontend..." -ForegroundColor Cyan
  Push-Location $frontendDir
  try {
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
    if (-not $npm) { throw "npm was not found. Install Node.js and rerun this script." }
    if (-not (Test-Path -LiteralPath ".\node_modules" -PathType Container)) {
      Write-Host "Installing frontend dependencies with npm ci..." -ForegroundColor Cyan
      & $npm.Source ci
      if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit $LASTEXITCODE)." }
    }
    & $npm.Source run build
    if ($LASTEXITCODE -ne 0) { throw "Next.js build failed (exit $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }
}

Write-Host "Production build complete." -ForegroundColor Green
Write-Host "Go artifact: backend\bin\$apiArtifactName"
Write-Host "Rust artifact: backend\bin\$gatewayArtifactName"
Write-Host "Managed worker artifact: backend\execution\target\release\mt5-vm-agent.exe"
if (-not $BackendOnly) { Write-Host "Next artifact: frontend\.next" }
if (-not $SkipMT5PythonSetup) {
  Write-Host "MT5 market-data Python: backend\.venv-mt5\Scripts\python.exe"
}
