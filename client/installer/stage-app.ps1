<#
.SYNOPSIS
  Assembles the files that go into the MSI:  installer\stage\app\  and  installer\stage\service\
  (Electron runtime renamed to "Library PC.exe", the client source in resources\app, and LibraryPCService.exe).
  Uses only what `npm install` already put in node_modules; nothing is downloaded.
#>
param(
  # Short path on purpose: Electron's files are nested deeply and Windows limits paths to 260 characters.
  [string] $StageDir = (Join-Path $env:TEMP 'LibraryPC-msi\stage')
)
$ErrorActionPreference = 'Stop'
$client = Split-Path $PSScriptRoot -Parent
$stage = $StageDir
$electronDist = Join-Path $client 'node_modules\electron\dist'
if (-not (Test-Path (Join-Path $electronDist 'electron.exe'))) { throw "Electron runtime not found in $electronDist. Run 'npm install' in client\ first." }

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
$app = Join-Path $stage 'app'
$svc = Join-Path $stage 'service'
New-Item -ItemType Directory -Force $app, $svc | Out-Null

# 1. Electron runtime -> "Library PC.exe"
Copy-Item "$electronDist\*" $app -Recurse
Rename-Item (Join-Path $app 'electron.exe') 'Library PC.exe'
Remove-Item (Join-Path $app 'resources\default_app.asar') -ErrorAction SilentlyContinue
# Name and logo shown in Task Manager ("Library PC" instead of "Electron"). rcedit comes with npm install.
$version = (Get-Content (Join-Path $client 'package.json') -Raw | ConvertFrom-Json).version
$rcedit = Join-Path $client 'node_modules\rcedit\bin\rcedit-x64.exe'
if (-not (Test-Path $rcedit)) { throw "rcedit not found. Run 'npm install' in client\ first." }
& $rcedit (Join-Path $app 'Library PC.exe') --set-icon (Join-Path $client 'build\icon.ico') `
  --set-version-string FileDescription 'Library PC' --set-version-string ProductName 'Library PC' `
  --set-version-string InternalName 'Library PC' --set-version-string OriginalFilename 'Library PC.exe' `
  --set-version-string CompanyName 'Library PC' --set-file-version $version --set-product-version $version
if ($LASTEXITCODE -ne 0) { throw "rcedit failed ($LASTEXITCODE)" }

# 2. The client app (unpacked, like electron-builder with asar=false)
$res = Join-Path $app 'resources\app'
New-Item -ItemType Directory -Force $res | Out-Null
Copy-Item (Join-Path $client 'src') $res -Recurse
Copy-Item (Join-Path $client 'package.json') $res
New-Item -ItemType Directory -Force (Join-Path $res 'node_modules') | Out-Null
Copy-Item (Join-Path $client 'node_modules\ws') (Join-Path $res 'node_modules') -Recurse
# SQLite reader (WebAssembly) for website names from browser history – only its runtime files.
$sqljs = Join-Path $res 'node_modules\sql.js'
New-Item -ItemType Directory -Force (Join-Path $sqljs 'dist') | Out-Null
Copy-Item (Join-Path $client 'node_modules\sql.js\package.json'), (Join-Path $client 'node_modules\sql.js\LICENSE') $sqljs -ErrorAction SilentlyContinue
Copy-Item (Join-Path $client 'node_modules\sql.js\dist\sql-wasm.js'), (Join-Path $client 'node_modules\sql.js\dist\sql-wasm.wasm') (Join-Path $sqljs 'dist')
Copy-Item (Join-Path $client 'config.example.json') $res

# 3. The Windows service host
& (Join-Path $client 'service\build-service.ps1')
Copy-Item (Join-Path $client 'service\bin\LibraryPCService.exe') $svc

$files = (Get-ChildItem $stage -Recurse -File).Count
$mb = [math]::Round(((Get-ChildItem $stage -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "Staged $files files ($mb MB) in $stage"
