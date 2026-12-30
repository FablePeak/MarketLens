[CmdletBinding()]
param(
  [switch]$SkipMT5PythonSetup,
  [switch]$BackendOnly,
  [switch]$StageApi,
  # Only check that this computer can compile the backend; builds nothing.
  [switch]$CheckToolchain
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

# The ring and aws-lc-sys crates contain C code, so Rust for MSVC also needs Microsoft's cl.exe.
function Test-MsvcCompiler {
  if (Get-Command cl.exe -ErrorAction SilentlyContinue) { return $true }
  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
  if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { return $false }
  foreach ($installation in @(& $vswhere -all -products * -property installationPath)) {
    if (Get-Item -Path (Join-Path $installation "VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe") -ErrorAction SilentlyContinue) { return $true }
  }
  return $false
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
    if ((Get-CargoHost $cargo.Source) -notlike "*-msvc" -or (Test-MsvcCompiler)) {
      return @{ Path = $cargo.Source; Prefix = @() }
    }
    if (-not $hasPortable) {
      throw ("Rust on this computer needs Microsoft's C++ compiler (cl.exe), which is not installed. " +
        "Install it once (several GB, asks for administrator rights), open a new PowerShell and run this again:`n`n" +
        "winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --force --override " +
        "`"--passive --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended`"`n")
    }
    Write-Host "No Microsoft C++ compiler here; using the Rust toolchain in .tools." -ForegroundColor Yellow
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
  return @{ Path = $portableCargo; Prefix = @("+stable-x86_64-pc-windows-gnu") }
}

# Before anything is installed or built: a missing compiler should not show up after minutes.
$goPath = Resolve-GoPath
$rust = Resolve-RustToolchain
$cargoPath = $rust.Path
$cargoPrefix = $rust.Prefix
if ($CheckToolchain) {
  Write-Host "This computer can compile the backend (Go: $goPath, Rust: $cargoPath $cargoPrefix)." -ForegroundColor Green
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
& $cargoPath @cargoPrefix build --manifest-path $executionManifest --workspace --locked --release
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
