<#
.SYNOPSIS
  Builds client\dist\LibraryPC-<version>.msi with the WiX Toolset 3.11+.

.DESCRIPTION
  Requirements on the build machine (not on the library PCs):
    - Node.js + `npm install` in client\ (provides the Electron runtime)
    - WiX Toolset 3.11 or newer: install it (https://wixtoolset.org), or unzip the official
      wix314-binaries.zip and pass -WixDir. The script also finds it via %WIX% or PATH.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File installer\build-msi.ps1
  powershell -ExecutionPolicy Bypass -File installer\build-msi.ps1 -WixDir C:\tools\wix314 -Manufacturer "City Library"
#>
param(
  [string] $WixDir = '',
  [string] $Manufacturer = 'Public Library',
  # The library server address baked into the installer (for the one-click download). Empty = ask for it on the command line.
  [string] $ServerUrl = ''
)
$ErrorActionPreference = 'Stop'
$client = Split-Path $PSScriptRoot -Parent

function Find-Wix {
  foreach ($d in @($WixDir, $(if ($env:WIX) { Join-Path $env:WIX 'bin' }), $env:WIX)) {
    if ($d -and (Test-Path (Join-Path $d 'candle.exe'))) { return (Resolve-Path $d).Path }
  }
  $c = Get-Command candle.exe -ErrorAction SilentlyContinue
  if ($c) { return Split-Path $c.Source }
  foreach ($d in Get-ChildItem "${env:ProgramFiles(x86)}\WiX Toolset v3*\bin" -ErrorAction SilentlyContinue) { return $d.FullName }
  throw 'WiX Toolset 3.11+ not found. Install it from https://wixtoolset.org or pass -WixDir <folder with candle.exe>.'
}
$wix = Find-Wix
Write-Host "WiX: $wix"

$version = (Get-Content (Join-Path $client 'package.json') -Raw | ConvertFrom-Json).version
$work = Join-Path $env:TEMP 'LibraryPC-msi'   # short path (Windows 260-character limit)
$stage = Join-Path $work 'stage'
& (Join-Path $PSScriptRoot 'stage-app.ps1') -StageDir $stage

$obj = Join-Path $work 'obj'
$dist = Join-Path $client 'dist'
New-Item -ItemType Directory -Force $obj, $dist | Out-Null

# Harvest the app folder into components (stable GUIDs derived from paths: -ag).
& "$wix\heat.exe" dir (Join-Path $stage 'app') -nologo -dr INSTALLDIR -cg AppFiles -ag -g1 -sfrag -srd -sreg -scom -var var.AppDir -out "$obj\AppFiles.wxs"
if ($LASTEXITCODE) { throw 'heat failed' }

# Quoted as whole strings: PowerShell does not expand variables inside an unquoted argument that starts with "-".
$appDir = Join-Path $stage 'app'
& "$wix\candle.exe" -nologo -arch x64 -ext WixUtilExtension `
  "-dVersion=$version" "-dManufacturer=$Manufacturer" "-dServerUrl=$ServerUrl" "-dStageDir=$stage" "-dAppDir=$appDir" `
  -out "$obj\" (Join-Path $PSScriptRoot 'LibraryPC.wxs') "$obj\AppFiles.wxs"
if ($LASTEXITCODE) { throw 'candle failed' }

$msi = Join-Path $dist "LibraryPC-$version.msi"
& "$wix\light.exe" -nologo -ext WixUtilExtension -spdb -sw1076 -out $msi "$obj\LibraryPC.wixobj" "$obj\AppFiles.wixobj"
if ($LASTEXITCODE) { throw 'light failed' }

Write-Host "`nBuilt $msi"
Write-Host "Silent install:  msiexec /i `"$msi`" /qn SERVERURL=https://pc.mylibrary.org ENROLLMENTCODE=XXXX-XXXX-XXXX"
