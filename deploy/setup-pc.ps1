<#
.SYNOPSIS
  Prepares one library PC: patron account, automatic sign-in, the LibraryPC Windows service
  (LocalSystem, starts at boot, auto-restart) and lockdown policies.

.DESCRIPTION
  Run as Administrator AFTER installing "Library PC Setup.exe" (built with `npm run dist` in /client).
  Safe to re-run. Test on one PC before rolling out to the fleet.

  What it sets up
    1. A standard (non-admin) local account "Patron" with automatic sign-in.
    2. %ProgramData%\LibraryPC\config.json  (patron: read only)
       %ProgramData%\LibraryPC\secrets.json (this PC's device token + staff password hash: SYSTEM/Administrators only)
       %ProgramData%\LibraryPC\state\       (session timer state: SYSTEM/Administrators only, so it can't be edited)
    3. The "LibraryPC" service: LocalSystem, automatic start at boot (before anyone signs in),
       Windows service recovery = restart after 1 s on every failure. The service starts the lock UI on the
       patron's desktop and restarts it immediately if it is killed.
    4. Policies for the patron account: no Task Manager, no Ctrl+Alt+Del options (lock, switch user, sign out,
       change password), no Run dialog, no Command Prompt / PowerShell / Windows Terminal, no Registry Editor,
       no Control Panel / Settings, no Windows-key shortcuts, no shutdown from Start.
    5. Optional: nightly reboot, Unified Write Filter (reset on reboot).

.EXAMPLE
  .\setup-pc.ps1 -ServerUrl https://pc.mylibrary.org -EnrollmentCode ABCD-EFGH-JKLM -PcNumber 47
  (create the enrollment code in the dashboard: PCs tab > Enroll PCs. The script exchanges it for this PC's own device token.)
  (you are asked for the staff password; or pass -StaffPassword)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $ServerUrl,
  [Parameter(Mandatory)] [string] $EnrollmentCode,     # from the dashboard (PCs > Enroll PCs); exchanged for this PC's device token
  [int]    $PcNumber = 0,                       # 0 = derive from the computer name (e.g. LIB-PC-047)
  [string] $PatronAccount = 'Patron',
  [string] $StaffPassword = '',                 # staff password for maintenance mode (asked if empty)
  [string] $InstallDir = "$env:ProgramFiles\Library PC",
  [string] $NightlyRebootAt = '',               # e.g. "03:30" - reboot every night (fresh start, applies updates)
  [switch] $EnableUwf                           # Unified Write Filter: discard all disk changes on reboot (Enterprise/Education)
)
$ErrorActionPreference = 'Stop'

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script as Administrator.'
}
$uiExe = Join-Path $InstallDir 'Library PC.exe'
# MSI layout: service\LibraryPCService.exe ; electron-builder layout: resources\LibraryPCService.exe
$serviceExe = @((Join-Path $InstallDir 'service\LibraryPCService.exe'), (Join-Path $InstallDir 'resources\LibraryPCService.exe')) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not (Test-Path $uiExe) -or -not $serviceExe) { throw "Library PC is not installed in $InstallDir. Install LibraryPC.msi first." }

# ---------------------------------------------------------------- 1. Patron account
$patronPassword = 'Library-' + [guid]::NewGuid().ToString('N').Substring(0, 12)   # not secret; only for auto sign-in
$secure = ConvertTo-SecureString $patronPassword -AsPlainText -Force
if (Get-LocalUser -Name $PatronAccount -ErrorAction SilentlyContinue) {
  Set-LocalUser -Name $PatronAccount -Password $secure -PasswordNeverExpires $true -UserMayChangePassword $false
} else {
  New-LocalUser -Name $PatronAccount -Password $secure -FullName 'Library Patron' -Description 'Public PC account' -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
}
# Standard user only: in Users, never in Administrators (groups by well-known SID, so this works on any language).
$users = Get-LocalGroup -SID 'S-1-5-32-545'; $admins = Get-LocalGroup -SID 'S-1-5-32-544'
if (-not (Get-LocalGroupMember -Group $users -Member $PatronAccount -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group $users -Member $PatronAccount }
if (Get-LocalGroupMember -Group $admins -Member $PatronAccount -ErrorAction SilentlyContinue) {
  Remove-LocalGroupMember -Group $admins -Member $PatronAccount
  Write-Warning "$PatronAccount was an administrator - removed from Administrators."
}
Write-Host "Patron account '$PatronAccount' ready (standard user)."

# ---------------------------------------------------------------- 2. Automatic sign-in
# (Sysinternals Autologon stores the password as an LSA secret instead of plain text - use it if you prefer.)
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-ItemProperty $winlogon -Name AutoAdminLogon -Value '1'
Set-ItemProperty $winlogon -Name DefaultUserName -Value $PatronAccount
Set-ItemProperty $winlogon -Name DefaultPassword -Value $patronPassword
Set-ItemProperty $winlogon -Name DefaultDomainName -Value $env:COMPUTERNAME
Set-ItemProperty $winlogon -Name ForceAutoLogon -Value '1'   # sign straight back in after every log-off
Write-Host 'Automatic sign-in configured.'

# ---------------------------------------------------------------- 3. Config, secrets, state
if (-not $StaffPassword) {
  $sp = Read-Host -AsSecureString 'Staff password for maintenance mode (min. 8 characters)'
  $StaffPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sp))
}
if ($StaffPassword.Length -lt 8) { throw 'Staff password must be at least 8 characters.' }
$salt = New-Object byte[] 16
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)
$kdf = New-Object Security.Cryptography.Rfc2898DeriveBytes($StaffPassword, $salt, 200000, [Security.Cryptography.HashAlgorithmName]::SHA256)
$staffHash = 'pbkdf2-sha256$200000$' + [Convert]::ToBase64String($salt) + '$' + [Convert]::ToBase64String($kdf.GetBytes(32))

$dir = Join-Path $env:ProgramData 'LibraryPC'
$stateDir = Join-Path $dir 'state'
$logDir = Join-Path $dir 'logs'
New-Item -ItemType Directory -Force $dir, $stateDir, $logDir | Out-Null
$config = [ordered]@{
  serverUrl     = $ServerUrl
  mode          = 'service'
  patronAccount = $PatronAccount
  endAction     = 'logoff'
  wipe          = @{ enabled = $true }
  devMode       = $false
}
if ($PcNumber -le 0 -and $env:COMPUTERNAME -match '(\d+)$') { $PcNumber = [int]$Matches[1] }
if ($PcNumber -le 0) { throw 'Pass -PcNumber, or give the computer a name ending in its number (e.g. LIB-PC-047).' }
$config.pcNumber = $PcNumber

# Enroll: exchange the enrollment code for this PC's own device token (HTTPS only).
if (-not $ServerUrl.StartsWith('https://')) { throw 'ServerUrl must start with https:// (all traffic is encrypted).' }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$body = @{ code = $EnrollmentCode; pcNumber = $PcNumber; pcName = "PC $PcNumber" } | ConvertTo-Json
try {
  $enrolled = Invoke-RestMethod -Method Post -Uri "$($ServerUrl.TrimEnd('/'))/api/devices/enroll" -ContentType 'application/json' -Body $body
} catch {
  throw "Enrollment failed: $($_.Exception.Message). Check the enrollment code (it may have expired) and the server URL."
}
$config.pcId = $enrolled.pcId
Write-Host "Enrolled as $($enrolled.pcId) (#$($enrolled.number)); device token received."
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $dir 'config.json'), ($config | ConvertTo-Json -Depth 4), $utf8)
[IO.File]::WriteAllText((Join-Path $dir 'secrets.json'), (@{ deviceToken = $enrolled.deviceToken; staffPasswordHash = $staffHash } | ConvertTo-Json), $utf8)

# Folder: SYSTEM + Administrators full, patron read. secrets.json and state\ + logs\: SYSTEM + Administrators only.
icacls $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "${PatronAccount}:(OI)(CI)RX" | Out-Null
foreach ($p in (Join-Path $dir 'secrets.json'), $stateDir, $logDir) {
  icacls $p /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
}
Write-Host "Config written to $dir (secrets readable by SYSTEM/Administrators only)."

# ---------------------------------------------------------------- 4. The LibraryPC service
Get-ScheduledTask -TaskName 'LibraryPC Client' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false  # older versions
$svc = Get-Service -Name LibraryPC -ErrorAction SilentlyContinue
if ($svc) {
  # Installed by the MSI: keep it (the MSI owns it), just restart it so it reads the new config.
  if ($svc.Status -ne 'Stopped') { Stop-Service LibraryPC -Force }
} else {
  sc.exe create LibraryPC binPath= "`"$serviceExe`"" start= auto obj= LocalSystem DisplayName= "Library PC" | Out-Null
}
sc.exe description LibraryPC "Library PC session manager: lock screen, session timer, log-off and wipe." | Out-Null
# Recovery: restart after 1 s on every failure; also when the process ends with an error code.
sc.exe failure LibraryPC reset= 86400 actions= restart/1000/restart/1000/restart/1000 | Out-Null
sc.exe failureflag LibraryPC 1 | Out-Null
# Only Administrators/SYSTEM may stop or reconfigure it (default), patrons can't.
Start-Service LibraryPC
Write-Host 'Service LibraryPC installed (LocalSystem, automatic start, auto-restart) and started.'

# ---------------------------------------------------------------- 5. Machine-wide policies
$sys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
New-ItemProperty -Path $sys -Name HideFastUserSwitching -Value 1 -PropertyType DWord -Force | Out-Null   # no "Switch user"

# ---------------------------------------------------------------- 6. Patron account policies
# Applied to the patron's registry hive. On a domain, prefer Group Policy (User Configuration, loopback processing).
$sid = (Get-LocalUser -Name $PatronAccount).SID.Value
$hiveLoaded = $false
if (-not (Test-Path "Registry::HKEY_USERS\$sid")) {
  $profilePath = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid" -ErrorAction SilentlyContinue).ProfileImagePath
  if (-not $profilePath -or -not (Test-Path "$profilePath\NTUSER.DAT")) {
    Write-Warning "The patron profile does not exist yet. Reboot (the PC signs in as '$PatronAccount' automatically), then sign out with Shift held / sign in as admin and re-run this script to apply the account policies."
    return
  }
  reg load "HKU\$sid" "$profilePath\NTUSER.DAT" | Out-Null
  $hiveLoaded = $true
}
try {
  $root = "Registry::HKEY_USERS\$sid\Software"
  function Set-Policy($path, $name, $value, $type = 'DWord') {
    $full = "$root\$path"
    if (-not (Test-Path $full)) { New-Item -Path $full -Force | Out-Null }
    New-ItemProperty -Path $full -Name $name -Value $value -PropertyType $type -Force | Out-Null
  }
  $pSys = 'Microsoft\Windows\CurrentVersion\Policies\System'
  $pExp = 'Microsoft\Windows\CurrentVersion\Policies\Explorer'
  # Ctrl+Alt+Del screen: no Task Manager, Lock, Change password, Sign out
  Set-Policy $pSys 'DisableTaskMgr' 1
  Set-Policy $pSys 'DisableLockWorkstation' 1
  Set-Policy $pSys 'DisableChangePassword' 1
  Set-Policy $pExp 'NoLogoff' 1
  # Tools
  Set-Policy $pSys 'DisableRegistryTools' 1                       # Registry Editor
  Set-Policy 'Policies\Microsoft\Windows\System' 'DisableCMD' 1   # Command Prompt and .bat/.cmd scripts
  Set-Policy $pExp 'NoControlPanel' 1                             # Control Panel and Settings
  Set-Policy $pExp 'NoRun' 1                                      # Win+R / Run
  Set-Policy $pExp 'NoWinKeys' 1                                  # Windows-key shortcuts
  Set-Policy $pExp 'NoClose' 1                                    # Shut down / restart from Start
  Set-Policy $pExp 'NoDriveTypeAutoRun' 255
  # Don't run these programs (applies to programs started from Explorer/Start; use AppLocker for full coverage)
  Set-Policy $pExp 'DisallowRun' 1
  $list = 'powershell.exe', 'powershell_ise.exe', 'pwsh.exe', 'cmd.exe', 'wt.exe', 'regedit.exe', 'regedt32.exe', 'mmc.exe',
          'taskmgr.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'msconfig.exe', 'control.exe'
  $i = 1; foreach ($exe in $list) { Set-Policy "$pExp\DisallowRun" "$i" $exe 'String'; $i++ }
  Write-Host 'Lockdown policies applied to the patron account.'
} finally {
  if ($hiveLoaded) { [gc]::Collect(); Start-Sleep -Milliseconds 500; reg unload "HKU\$sid" | Out-Null }
}

# ---------------------------------------------------------------- 7. Optional extras
if ($NightlyRebootAt) {
  $action = New-ScheduledTaskAction -Execute 'shutdown.exe' -Argument '/r /f /t 60 /c "Nightly restart"'
  $trigger = New-ScheduledTaskTrigger -Daily -At $NightlyRebootAt
  Register-ScheduledTask -TaskName 'LibraryPC Nightly Reboot' -Action $action -Trigger $trigger -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  Write-Host "Nightly reboot at $NightlyRebootAt."
}
if ($EnableUwf) {
  # Unified Write Filter (Windows Enterprise/Education/IoT): every change to C: is thrown away at reboot.
  # Exclusions keep the Library PC state and logs. Apply Windows updates by disabling UWF temporarily (uwfmgr filter disable).
  Enable-WindowsOptionalFeature -Online -FeatureName Client-UnifiedWriteFilter -All -NoRestart | Out-Null
  Write-Warning 'UWF feature enabled. After the next reboot, run:  uwfmgr filter enable;  uwfmgr volume protect C:;  uwfmgr file add-exclusion C:\ProgramData\LibraryPC  then reboot again.'
}

Write-Host "`nDone. Reboot to test: the service starts at boot, the PC signs in as '$PatronAccount' and shows the lock screen."
