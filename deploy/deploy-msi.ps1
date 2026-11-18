<#
.SYNOPSIS
  Installs the Library PC MSI on many PCs at once over PowerShell remoting (WinRM), in parallel.
  Alternative to Group Policy Software Installation - see docs/SETUP-GUIDE.md.

.EXAMPLE
  # PCs named LIB-PC-001 ... LIB-PC-200, enrollment code from the dashboard (PCs > Enroll PCs):
  $pcs = 1..200 | ForEach-Object { 'LIB-PC-{0:D3}' -f $_ }
  .\deploy-msi.ps1 -ComputerName $pcs -Msi \\fileserver\deploy\LibraryPC-1.0.0.msi `
                   -ServerUrl https://pc.mylibrary.org -EnrollmentCode ABCD-EFGH-JKLM

.NOTES
  Run as a domain admin (or an account that is local admin on the PCs). WinRM must be enabled on the PCs
  (Group Policy: Computer > Policies > Administrative Templates > Windows Components > Windows Remote Management).
  The MSI must be on a share the PCs' computer accounts can read, or it is copied first (-CopyLocal).
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string[]] $ComputerName,
  [Parameter(Mandatory)] [string] $Msi,
  [Parameter(Mandatory)] [string] $ServerUrl,
  [Parameter(Mandatory)] [string] $EnrollmentCode,
  [string] $StaffPasswordHash = '',
  [string] $PatronAccount = '',
  [switch] $CopyLocal,
  [int] $ThrottleLimit = 25
)
$ErrorActionPreference = 'Stop'
if (-not $ServerUrl.StartsWith('https://')) { throw 'ServerUrl must start with https://' }
if (-not (Test-Path $Msi)) { throw "MSI not found: $Msi" }

$props = "SERVERURL=`"$ServerUrl`" ENROLLMENTCODE=`"$EnrollmentCode`""
if ($StaffPasswordHash) { $props += " STAFFPASSWORDHASH=`"$StaffPasswordHash`"" }
if ($PatronAccount) { $props += " PATRONACCOUNT=`"$PatronAccount`"" }

$results = Invoke-Command -ComputerName $ComputerName -ThrottleLimit $ThrottleLimit -ErrorAction Continue -ArgumentList $Msi, $props, $CopyLocal.IsPresent -ScriptBlock {
  param($msi, $props, $copyLocal)
  $src = $msi
  if ($copyLocal) { $src = Join-Path $env:TEMP 'LibraryPC.msi'; Copy-Item $msi $src -Force }
  $log = Join-Path $env:ProgramData 'LibraryPC-install.log'
  $p = Start-Process msiexec.exe -ArgumentList "/i `"$src`" /qn /norestart $props /l*v `"$log`"" -Wait -PassThru
  [pscustomobject]@{ Computer = $env:COMPUTERNAME; ExitCode = $p.ExitCode; Service = (Get-Service LibraryPC -ErrorAction SilentlyContinue).Status }
}
$results | Sort-Object Computer | Format-Table Computer, ExitCode, Service -AutoSize
$ok = @($results | Where-Object { $_.ExitCode -in 0, 3010 }).Count
Write-Host "Installed on $ok of $($ComputerName.Count) PCs. Exit code 3010 = reboot needed; failures: see %ProgramData%\LibraryPC-install.log on that PC."
Write-Host 'Each PC enrolls itself within a minute (dashboard > PCs). Reboot them to start the automatic patron sign-in.'
