# Build and install the Windows sandbox launcher (native/orbis-sandbox).
#
# Why a separate script: pack-windows.ps1 stays pure ASCII, offline, and
# toolchain-free. Compiling Rust needs cargo + MSVC build tools. Keeping the
# two apart means the pack machine does not need Rust -- the launcher can be
# built (and signed) ahead of time and shipped alongside the repo/release.
#
# Usage:
#   .\scripts\build-sandbox-win.ps1                    # build into server/resources/
#   .\scripts\build-sandbox-win.ps1 -Check             # only verify toolchain + artifact
#   .\scripts\build-sandbox-win.ps1 -Out D:\somewhere  # custom output dir

param(
  [string]$Out = "",
  [switch]$Check,
  [switch]$Help
)

$ErrorActionPreference = "Stop"

function Fail([string]$message) {
  Write-Host "ERROR: $message" -ForegroundColor Red
  exit 1
}

if ($Help) {
  Write-Host "build-sandbox-win.ps1 [-Out <dir>] [-Check]"
  Write-Host ""
  Write-Host "  -Out    output directory (default: server/resources)"
  Write-Host "  -Check  verify toolchain and existing artifact only, do not build"
  exit 0
}
if ($args.Count -gt 0) { Fail "unknown parameter" }

$root = Split-Path -Parent $PSScriptRoot
$crate = Join-Path $root "native\orbis-sandbox"
$cargoToml = Join-Path $crate "Cargo.toml"
if (-not (Test-Path -LiteralPath $cargoToml)) { Fail "missing native/orbis-sandbox/Cargo.toml" }

if (-not $Out) { $Out = Join-Path $root "server\resources" }
$exe = Join-Path $Out "orbis-sandbox.exe"
$sha = Join-Path $Out "orbis-sandbox.sha256"

function Get-ExpectedVersion {
  $line = Select-String -LiteralPath $cargoToml -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1
  if (-not $line) { Fail "cannot read version from Cargo.toml" }
  return $line.Matches[0].Groups[1].Value
}
$version = Get-ExpectedVersion
Write-Host "launcher version: $version"

if ($Check) {
  try {
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { Fail "launcher not built: $exe" }
    if (-not (Test-Path -LiteralPath $sha -PathType Leaf)) { Fail "missing sha256 manifest: $sha" }
    $manifest = Get-Content -LiteralPath $sha -Raw
    if ([string]::IsNullOrWhiteSpace($manifest)) { Fail "empty sha256 manifest: $sha" }
    $expected = ($manifest.Trim() -split '\s+', 2)[0]
    if ($expected -cnotmatch '\A[0-9a-fA-F]{64}\z') { Fail "invalid sha256 in manifest: $sha" }
    $actual = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    if ($actual -ine $expected) { Fail "sha256 mismatch" }

    $reported = (& $exe version 2>&1) -join " "
    Write-Host "reported: $reported"
    if ($reported -notmatch [regex]::Escape($version)) { Fail "version mismatch" }
  } catch {
    Fail "artifact check failed: $($_.Exception.Message)"
  }
  Write-Host "sha256 ok"
  Write-Host "OK"
  exit 0
}

$cargo = Get-Command cargo -ErrorAction SilentlyContinue
if (-not $cargo) { Fail "cargo is not on PATH; install Rust (winget install Rustlang.Rustup) and reopen the shell" }

# rustup installs the msvc toolchain, which needs the MSVC linker. Failing
# here is friendlier than failing halfway through with "linker not found".
$linkers = @(
  "C:\Program Files\Microsoft Visual Studio\2022\*\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe",
  "C:\Program Files (x86)\Microsoft Visual Studio\2022\*\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe"
)
$hasLinker = $false
foreach ($pattern in $linkers) {
  if (Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue) { $hasLinker = $true; break }
}
if (-not $hasLinker) {
  Fail "MSVC link.exe not found; install Visual Studio 2022 Build Tools with the C++ desktop workload"
}

Push-Location $crate
try {
  Write-Host "== cargo build --release =="
  & cargo build --release
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
  Write-Host "== version self check =="
  $reported = (& (Join-Path $crate "target\release\orbis-sandbox.exe") version 2>&1) -join " "
  if ($reported -notmatch [regex]::Escape($version)) { throw "version mismatch: $reported" }
  # Keep the Node side in sync: it refuses to use a launcher whose version
  # differs from LAUNCHER_VERSION.
  & node (Join-Path $root "server\tools\check-launcher-version.mjs") (Join-Path $crate "target\release\orbis-sandbox.exe")
  if ($LASTEXITCODE -ne 0) { throw "launcher version does not match server/src/sandbox-win.js" }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Path $Out -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $crate "target\release\orbis-sandbox.exe") -Destination $exe -Force
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLower()
# Manifest format matches `sha256sum`: <hash>  <name>
Set-Content -LiteralPath $sha -Value "$hash  orbis-sandbox.exe" -Encoding ASCII -NoNewline

# Drop the 1.7 artifact names: pack-windows.ps1 copies this whole directory into
# the release, so a stale launcher would ship and nobody would ever read it.
foreach ($stale in @('pibot-sandbox.exe', 'pibot-sandbox.sha256')) {  # legacy-guard-ok: drop 1.7 artifact names (2.1)
  $stalePath = Join-Path $Out $stale
  if (Test-Path -LiteralPath $stalePath) {
    Remove-Item -LiteralPath $stalePath -Force
    Write-Host "removed stale $stale"
  }
}

Write-Host "wrote $exe"
Write-Host "wrote $sha ($hash)"
