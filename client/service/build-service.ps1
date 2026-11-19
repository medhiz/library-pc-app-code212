# Compiles LibraryPCService.exe with the C# compiler included in .NET Framework 4.x (no SDK needed).
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw ".NET Framework 4.x compiler not found at $csc" }
$out = Join-Path $PSScriptRoot 'bin'
New-Item -ItemType Directory -Force $out | Out-Null
& $csc /nologo /target:exe /platform:anycpu /optimize+ `
  /out:"$out\LibraryPCService.exe" /win32icon:"$PSScriptRoot\..\build\icon.ico" `
  /reference:System.ServiceProcess.dll /reference:System.Management.dll /reference:System.DirectoryServices.AccountManagement.dll /reference:System.DirectoryServices.dll /reference:System.Xml.dll /reference:System.Core.dll /reference:System.Windows.Forms.dll `
  "$PSScriptRoot\LibraryPCService.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
Write-Host "Built $out\LibraryPCService.exe"
