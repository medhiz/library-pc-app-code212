# Library PC – Setup guide

This guide takes you from nothing to a configurable number of locked-down library PCs (currently about 200) that patrons book with their phone.
Plan about half a day for the server and Google, plus the time Group Policy needs to reach every PC.

| Step | What | Who |
|---|---|---|
| [1](#1-google-oauth) | Google OAuth client (patron sign-in) | Google Workspace / Cloud admin |
| [2](#2-server) | Server: PostgreSQL, HTTPS, the app | IT / server admin |
| [3](#3-first-start-in-the-dashboard) | Dashboard: rules, enrollment code | Library staff lead |
| [4](#4-client-installer-msi) | Build the MSI (once per version) | IT |
| [5](#5-deploy-to-all-pcs) | Deploy to all PCs: Group Policy **or** script | Windows / AD admin |
| [6](#6-group-policy-settings) | Group Policy settings reference | Windows / AD admin |
| [7](#7-check-the-rollout) | Check the rollout | IT + staff |
| [8](#8-day-to-day-operation) | Day-to-day operation, updates, re-imaging | IT |

---

## 1. Google OAuth

Patrons sign in with any Google (Gmail) account. The server needs an OAuth 2.0 client.

1. Open **https://console.cloud.google.com/** with the library's Google account and create a project, e.g. *Library PCs*.
2. **APIs & Services → OAuth consent screen**
   - User type: **External** (any Gmail account can sign in).
   - App name: *Library Computers*. Support email: the help desk address. Logo: optional.
   - App domain: your server's address. **Privacy policy:** `https://pc.mylibrary.org/privacy`.
   - Scopes: add only **`openid`**, **`.../auth/userinfo.email`** and **`.../auth/userinfo.profile`**. These are "non-sensitive" scopes, so Google doesn't require verification.
   - Publishing status: **In production**. While it says "Testing", only listed test users can sign in.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type: **Web application**, name *Library PC server*.
   - **Authorized redirect URIs:** `https://pc.mylibrary.org/auth/google/callback` (your `PUBLIC_URL` + `/auth/google/callback`, exactly).
4. Copy the **Client ID** and **Client secret** into the server's `.env` (next step) as `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

The server stores only the email and name it gets from Google: no Google ID, no photo.

---

## 2. Server

### Requirements
- A Linux or Windows server (2 CPU, 2 GB RAM is plenty for 200 PCs) that **phones can reach over HTTPS** and **PCs can reach over HTTPS/WSS**. Usually a public DNS name like `pc.mylibrary.org`.
- **PostgreSQL 13+**.
- Ports 80 and 443 open if you use the bundled Caddy (automatic Let's Encrypt certificates).

### Option A – Docker Compose (recommended)
```bash
git clone <your copy of this project> library-pc && cd library-pc/deploy
cp ../server/.env.example .env
# edit .env: PUBLIC_URL, GOOGLE_CLIENT_ID/SECRET, ADMIN_EMAILS, SESSION_SECRET (32+ random chars),
#            DATABASE_URL=postgres://library:<password>@db:5432/library, LIBRARY_NAME, PRIVACY_CONTACT
POSTGRES_PASSWORD='<same password>' DOMAIN=pc.mylibrary.org docker compose up -d
docker compose logs -f server      # "Library PC server listening …  Database: postgres"
```
Caddy gets a certificate for `DOMAIN` automatically and forwards HTTPS and WebSockets to the server.

### Option B – Without Docker
1. Install Node.js 22.13+ and PostgreSQL. Create a database and user:
   ```sql
   CREATE USER library WITH PASSWORD '…';
   CREATE DATABASE library OWNER library;
   ```
2. `cd server && npm ci --omit=dev`, `cp .env.example .env`, and edit it (see the table below).
3. HTTPS, choose one:
   - a reverse proxy (Caddy, nginx, IIS with ARR) that terminates TLS and forwards `/` and the WebSocket path `/ws/`, with `TRUST_PROXY=1`; or
   - built-in TLS: `TLS_CERT_FILE` / `TLS_KEY_FILE` (PEM).
4. Run it as a service: systemd (`ExecStart=/usr/bin/node /opt/library-pc/server/src/index.js`, `Restart=always`), or NSSM on Windows.

### `.env` reference
| Variable | Example | Notes |
|---|---|---|
| `NODE_ENV` | `production` | Production refuses to start without HTTPS, PostgreSQL and the Google keys |
| `PUBLIC_URL` | `https://pc.mylibrary.org` | Must be `https://` |
| `DATABASE_URL` | `postgres://library:…@db:5432/library` | Add `?sslmode=require` for a remote database |
| `TRUST_PROXY` / `TLS_CERT_FILE`+`TLS_KEY_FILE` | `1` | One of the two TLS options |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | | From step 1 |
| `ADMIN_EMAILS` | `librarian@mylibrary.org,it@mylibrary.org` | **Super admins**: Google accounts that can do everything in `/admin/`. Other staff are added in the dashboard (**Staff** tab, see 6.7) |
| `SESSION_SECRET` | 32+ random characters | `openssl rand -base64 48` |
| `LIBRARY_NAME`, `PRIVACY_CONTACT`, `PRIVACY_UPDATED` | `City Library`, `privacy@mylibrary.org`, `2026-11-16` | Shown in the privacy notice at `/privacy` |

### Backups
Back up PostgreSQL daily (`pg_dump library > library-$(date +%F).sql`). Everything is in the database: settings, PCs, history. Losing it means re-enrolling the PCs.

---

## 3. First start in the dashboard

1. Open `https://pc.mylibrary.org/admin/` and sign in with an account from `ADMIN_EMAILS`.
2. **Settings:** session length, arrival time, daily limits, extensions, waiting line, opening hours (all PCs lock at closing), privacy retention, lock-screen message.
3. **PCs → Enroll PCs → Create enrollment code.** For the rollout: valid **24–48 h**, max PCs **220** (200 plus spares). Note the code; it is shown only once.
4. **Entrance poster:** print it (top-right link), or put `/kiosk` on a screen at the door.
5. Make a **staff password hash** for maintenance mode, on any PC with Node.js:
   ```bash
   node client/tools/hash-password.js "a long staff password"
   # pbkdf2-sha256$200000$…   <- paste this into Group Policy / the MSI property; never the password itself
   ```

6. **PCs:** set **Number of PCs** (any number), or add named PCs per zone (`A-01 … A-12`, "Silent room"). You can skip this: PCs can also register themselves (section 5, option D).
7. **Map:**
   - Upload the floor plan (or draw rooms and walls), and set the image width in metres.
   - Place the PCs: drag from the list, or use the **Row of PCs** tool.
   - Add the entrance, desk, printers, toilets and "You are here".
   - **Save**. Make extra layouts (e.g. "Exam period") with **New**, and switch with **Show on TV**.
8. **TV:** on the screen near the entrance, open `https://pc.mylibrary.org/display` in full-screen/kiosk mode, e.g. `msedge --kiosk https://pc.mylibrary.org/display --edge-kiosk-type=fullscreen` on a mini-PC, or the TV's own browser. It reconnects by itself and redraws instantly when you save or switch a layout. For a TV per floor, add screens in the **TV screens** tab and open `/display/<screen-address>` on each. Set the logo, colours, languages (EN/FR/AR, rotating), scrolling messages, and whether an assigned PC is announced with the first name, the ticket number or not at all. No emails are ever shown.

---

## 4. Client installer (MSI)

Build it once per version, on an IT workstation (not on the library PCs):

1. Install Node.js 22+ and the **WiX Toolset 3.11 or newer** (https://wixtoolset.org/; or unzip the official `wix314-binaries.zip` somewhere).
2. In `client\`: `npm install`, then:
   ```powershell
   powershell -ExecutionPolicy Bypass -File installer\build-msi.ps1 -Manufacturer "City Library"
   # optional: -WixDir C:\tools\wix314
   ```
3. Result: `client\dist\LibraryPC-1.0.0.msi`. It is a per-machine x64 MSI that installs:
   - `C:\Program Files\Library PC\` – the lock screen (Electron) and the agent;
   - `C:\Program Files\Library PC\service\LibraryPCService.exe` – registered as the **LibraryPC** service: LocalSystem, automatic start at boot, Windows service recovery = restart after 1 second on every failure;
   - optional deployment settings from MSI properties into `HKLM\SOFTWARE\LibraryPC`.

**MSI properties** (for script deployment; Group Policy uses the ADMX settings instead):

| Property | Meaning |
|---|---|
| `SERVERURL` | `https://pc.mylibrary.org` |
| `ENROLLMENTCODE` | Code from step 3. The service deletes its copy after enrolling |
| `PCNUMBER` | Optional. Default: the number at the end of the computer name (`LIB-PC-047` → 47) |
| `PATRONACCOUNT` | Default `Patron` |
| `STAFFPASSWORDHASH` | `pbkdf2-sha256$…` from step 3 |
| `MANAGEPATRON` | `1` (default) = the service creates the Patron account and automatic sign-in |
| `APPLYPOLICIES` | `1` (default) = the service applies the patron restrictions at every sign-in |
| `CAFILE` | Only for a private certificate authority |

**Name your PCs with their number at the end** (`LIB-PC-001` … `LIB-PC-200`). Then one MSI and one set of settings work for all 200, and each PC knows its own number.

### Public install page
The server offers the installer at **`https://pc.mylibrary.org/install`**. It has a download button, a ready-made install command with your server's address, the steps, and the file's SHA-256 checksum. Staff can install a new PC from there without hunting for the file. The start page has a small "Library staff" link to it.
- Put the MSI in the downloads folder and the page always offers the newest version (`LibraryPC-1.10.0` is newer than `1.9.0`). The default folder is `release/` in the project. With Docker Compose it is `../release`, mounted at `/app/downloads`. Elsewhere, set `DOWNLOADS_DIR`.
- It is safe to be public: the installer contains no secrets, and a PC installed from it only appears as *waiting for approval* until staff approve it (or it has an enrollment code). Never put a real enrollment code on a public page.
- Turn it off in **Settings → Install page** if you prefer. The page and downloads then return "Not found".

---

## 5. Deploy to all PCs

What happens on each PC, whichever way you deploy:

```
MSI installed ─► service starts (as SYSTEM, at every boot)
               ─► reads settings (Group Policy > MSI properties)
               ─► enrolls: exchanges the enrollment code for this PC's own device token
               ─► creates the standard "Patron" account + automatic sign-in   (only after enrolling)
reboot        ─► Windows signs in as Patron ─► service shows the lock screen, applies the restrictions
```
An unenrolled PC stays at the normal Windows sign-in screen, so no open desktop is ever shown.

### Option A – Group Policy (Active Directory)
1. Put the MSI on a share that **Domain Computers** can read, e.g. `\\fs01\deploy$\LibraryPC\LibraryPC-1.0.0.msi`.
2. Copy the policy template: `client\installer\admx\LibraryPC.admx` to `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions\`, and `en-US\LibraryPC.adml` to `...\PolicyDefinitions\en-US\`.
3. Put the library PCs in their own OU, e.g. `OU=Library PCs`. Create a GPO **"Library PC"** linked to that OU.
4. In the GPO, **Computer Configuration → Policies:**
   - **Software Settings → Software installation → New → Package** → the MSI's **UNC path** → **Assigned**. The MSI installs at the next reboot.
   - **Administrative Templates → Library PC:** set **Server address**, **Enrollment code** and **Staff password (hash)**. Leave *Create the patron account* and *Apply the patron account restrictions* Not configured (= on) unless you use domain patron accounts (see 6.3).
   - The other recommended computer settings are in [section 6](#6-group-policy-settings).
5. Reboot the PCs twice: the first reboot installs the MSI and enrolls, the second signs in as Patron. Or run `gpupdate /force` and reboot.
6. After the rollout: dashboard → PCs → **revoke the enrollment code**, and remove the Enrollment code setting from the GPO. Enrolled PCs keep working.

### Option B – Script (PowerShell remoting, PDQ, Intune, SCCM, …)
From an admin workstation, in parallel on all PCs:
```powershell
$pcs = 1..200 | ForEach-Object { 'LIB-PC-{0:D3}' -f $_ }
.\deploy\deploy-msi.ps1 -ComputerName $pcs -Msi \\fs01\deploy$\LibraryPC\LibraryPC-1.0.0.msi `
    -ServerUrl https://pc.mylibrary.org -EnrollmentCode ABCD-EFGH-JKLM -StaffPasswordHash 'pbkdf2-sha256$…'
```
Or the plain command for any deployment tool:
```
msiexec /i LibraryPC-1.0.0.msi /qn /norestart SERVERURL=https://pc.mylibrary.org ENROLLMENTCODE=ABCD-EFGH-JKLM STAFFPASSWORDHASH="pbkdf2-sha256$…" /l*v C:\ProgramData\LibraryPC-install.log
```
Then reboot the PCs. **Intune:** upload the MSI as a *Line-of-business app* with the same command-line arguments.

### Option D – Let PCs register themselves (no enrollment code)
Install the MSI with only `SERVERURL` (MSI property or Group Policy *Server address*), without an enrollment code. Each new PC then shows a **setup QR code** on its (locked) screen:
1. Draw the places first (Map tab → **Desks**), so each desk exists on the map without a computer yet.
2. Install the MSI on the PC and restart it. The lock screen shows **"Set up this computer"** with a QR code and a short code such as `K7M-Q3R`. The PC is locked meanwhile.
3. Scan the QR with your phone (sign in with your staff Google account). The map opens: **green** places have no computer yet, **blue/grey** ones do. Tap the place where this PC stands and confirm.
4. Within a few seconds the PC gets its own device token and becomes that place (name, zone, position on the map, e.g. `A03-L`). It switches to its normal lock screen and registers its peripherals.

No camera? Open `https://pc.mylibrary.org/setup` and type the code. The dashboard also lists waiting PCs under **PCs → New PCs waiting for approval**, with their code and a **Place on map…** button (or **Approve…** to type a name, zone and number instead).

**Replacing a broken PC:** install the new one, scan its QR and tap the old PC's place. It asks "Replace?". The old computer is disconnected and the new one takes over the name and place. Its network card and peripherals are recorded fresh.

Rejected PCs ask again after an hour. This suits adding PCs a few at a time. For 200 at once, an enrollment code (options A/B) saves the scanning.

### Option C – One PC by hand
Install the MSI, then run `deploy\setup-pc.ps1 -ServerUrl … -EnrollmentCode … -PcNumber 47` as Administrator. This does the same steps interactively and asks for the staff password.

---

## 6. Group Policy settings

### 6.1 Computer settings (GPO linked to the Library PCs OU)
| Setting | Path (Computer Configuration → Policies → …) | Value |
|---|---|---|
| Install the client | Software Settings → Software installation | Assigned: `LibraryPC-x.y.z.msi` |
| Server address / Enrollment code / Staff password hash | Administrative Templates → **Library PC** | see section 5 |
| Hide "Switch user" | Administrative Templates → System → Logon → **Hide entry points for Fast User Switching** | Enabled |
| Don't show the last signed-in user | Windows Settings → Security Settings → Local Policies → Security Options → **Interactive logon: Don't display last signed-in** | Enabled |
| No shutdown from the sign-in screen | Security Options → **Shutdown: Allow system to be shut down without having to log on** | Disabled |
| Disable AutoPlay | Administrative Templates → Windows Components → AutoPlay Policies → **Turn off AutoPlay** | Enabled, All drives |
| Remote management (for deploy-msi.ps1) | Administrative Templates → Windows Components → Windows Remote Management → WinRM Service → **Allow remote server management** | Enabled, staff subnet only |
| Optional: block programs from the user profile | Windows Settings → Security Settings → **Application Control Policies → AppLocker** | Executable rules: allow `%PROGRAMFILES%\*` and `%WINDIR%\*`, deny everything else for *Users* |
| Optional: nightly restart | Preferences → Control Panel Settings → Scheduled Tasks | `shutdown /r /t 60` daily at 03:30 as SYSTEM |

### 6.2 Patron account restrictions
For the local **Patron** account the service applies these itself at every sign-in (*Apply the patron account restrictions* = on). Domain Group Policy user settings don't apply to local accounts. The list, for reference and audits:

| Restriction | Registry value (HKCU) |
|---|---|
| No Task Manager (only when *Settings → Privacy → Patrons may open Task Manager* is off; see 6.2a) | `Software\Microsoft\Windows\CurrentVersion\Policies\System\DisableTaskMgr = 1` |
| Ctrl+Alt+Del screen: no Lock | `…\Policies\System\DisableLockWorkstation = 1` |
| Ctrl+Alt+Del screen: no Change password | `…\Policies\System\DisableChangePassword = 1` |
| Ctrl+Alt+Del screen / Start: no Sign out | `…\Policies\Explorer\NoLogoff = 1` |
| No Registry Editor | `…\Policies\System\DisableRegistryTools = 1` |
| No Command Prompt (and batch files) | `Software\Policies\Microsoft\Windows\System\DisableCMD = 1` |
| No Run dialog (Win+R) | `…\Policies\Explorer\NoRun = 1` |
| No Control Panel / Settings | `…\Policies\Explorer\NoControlPanel = 1` |
| No Windows-key shortcuts | `…\Policies\Explorer\NoWinKeys = 1` |
| No Shut down / Restart in Start | `…\Policies\Explorer\NoClose = 1` |
| No AutoRun from USB/CD | `…\Policies\Explorer\NoDriveTypeAutoRun = 255` |
| Don't run PowerShell, cmd, Terminal, regedit, mmc, taskmgr, wscript, cscript, mshta, msconfig, control | `…\Policies\Explorer\DisallowRun = 1` + list under `…\Explorer\DisallowRun` |

Also, while the lock screen is showing, the client blocks Alt+Tab, Alt+F4, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc and both Windows keys with a keyboard hook. Ctrl+Alt+Del itself can't be blocked by any program; with the settings above its screen offers nothing useful.

### 6.2-sec Security level (how locked down the PCs are)
**Settings → Security level on the PCs** — change it any time; it applies at each PC's next sign-in.
- **High** (default): full lockdown — no Task Manager, Settings/Control Panel, Run, Command Prompt/PowerShell, registry editor, shutdown from the Start menu, or Windows-key shortcuts.
- **Low**: relaxed — patrons may open Task Manager, Settings and so on.
- **At every level**, patrons still **cannot install apps** (the Microsoft Store is blocked and they are standard users), and the **Library PC app can be removed only two ways**: from the dashboard (a PC's panel → *Uninstall Library PC*) or with the **uninstall code** typed at the PC (Staff tab). The Windows Uninstall button is disabled and the app can't be ended in Task Manager — these never relax, whatever the level.

### 6.2a Task Manager, and why patrons can't end Library PC
- **Settings → Privacy → Patrons may open Task Manager** (on by default). When it is on, patrons can open Task Manager and end their own programs (a frozen browser, for example). Each PC applies the change within 30 seconds, or at the next sign-in.
- **Library PC can't be ended by patrons.** Every 10 seconds the service gives the Library PC processes in the patron's session (`Library PC.exe`, and the keyboard helper `LibraryPCService.exe`) Windows permissions that let patrons *see* them but not end, suspend or change them. **End task** answers *Access is denied*, and so does `taskkill`. If a page of the app stops, it reloads at once. The service itself runs as SYSTEM in the background, so patrons can't end it either.
- In Task Manager the app shows as **Library PC** with the library logo, and the service as **Library PC Service**. Admins can still end them from Task Manager started *as administrator*, for example while troubleshooting.
- To turn the protection off on a PC, add `"protectProcesses": false` to `C:\ProgramData\LibraryPC\config.json`.

### 6.2b What is deleted when a patron leaves
After every session (and again at the next automatic sign-in) the service logs the guest account off and deletes:
- **Apps the patron installed**: Store apps such as WhatsApp, Facebook, Instagram, Messenger or TikTok are uninstalled for the guest account, with their data and sign-ins. Programs installed into the account (Telegram, Zoom, Discord, games…) are closed and deleted with their Start-menu shortcuts.
- **Accounts and sign-ins**: browser profiles (history, cookies, saved passwords, so Facebook, WhatsApp Web, Gmail and so on are signed out), Microsoft, work or school accounts added in Windows, Teams and OneDrive sign-ins, saved Windows credentials.
- **Files**: Desktop, Downloads, Documents, Pictures, Videos, Music, temp files, the Recycle Bin.
- **Settings**: programs started at sign-in, and every other program's settings in the guest account's registry (Windows' own settings and the library's restrictions stay).

**Apps the PC had before patrons are kept.** The first time it runs, the service records the apps installed on the PC (`C:\ProgramData\LibraryPC\state\apps-baseline.json`) and never removes those. Apps installed for all users, and apps staff install **during maintenance mode**, are kept too: when maintenance ends, the list is updated. To keep more apps, list their package names in `config.json` → `wipe.keepApps`. Folders in AppData to keep: `wipe.keepAppData`. Registry keys under Software to keep: `wipe.keepRegistry`.

Everything is limited to the guest account (a standard, non-admin user, checked by its SID). Staff and admin accounts are never wiped.

### 6.3 Domain patron accounts (optional)
If patrons should sign in with a domain account (e.g. `LIBRARY\libpatron`) instead of the local Patron account:
1. Set **Patron account name** = `libpatron`, and turn **Create the patron account** and **Apply the patron account restrictions** to **Disabled**.
2. Configure automatic sign-in with Group Policy Preferences (Registry, `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon`: `AutoAdminLogon=1`, `DefaultUserName`, `DefaultDomainName`, `DefaultPassword`, `ForceAutoLogon=1`). The password ends up readable in SYSVOL, so give the account no rights beyond signing in to these PCs.
3. In the GPO enable **Computer → Administrative Templates → System → Group Policy → Configure user Group Policy loopback processing mode = Merge**, and set every item of 6.2 under **User Configuration → Administrative Templates**:
   - System → Ctrl+Alt+Del Options → **Remove Task Manager**, **Remove Lock Computer**, **Remove Change Password**, **Remove Logoff**: Enabled
   - System → **Prevent access to the command prompt** (also disable script processing): Enabled
   - System → **Prevent access to registry editing tools**: Enabled
   - System → **Don't run specified Windows applications**: the list from 6.2
   - Start Menu and Taskbar → **Remove Run menu from Start Menu**, **Remove and prevent access to the Shut Down… commands**: Enabled
   - Control Panel → **Prohibit access to Control Panel and PC settings**: Enabled
   - Windows Components → File Explorer → **Turn off Windows Key hotkeys**: Enabled

### 6.4 Reset on reboot (optional)
For an extra layer on top of the wipe after every session:
- **Unified Write Filter** (Windows Enterprise/Education): `setup-pc.ps1 -EnableUwf`, or `uwfmgr` commands. Exclude `C:\ProgramData\LibraryPC`.
- **Deep Freeze / Reboot Restore Rx**: exclude `C:\ProgramData\LibraryPC`.
- **Assigned Access (multi-app kiosk)**: allow only the browser, Office and `Library PC.exe` for the Patron account.

### 6.5 Turning PCs on from the dashboard (Wake-on-LAN)
**Turn on** in the dashboard sends a Wake-on-LAN signal. The server sends it itself (when it is in the library's network), and it also asks up to 3 PCs that are already on in the same network to send it. So it works even with a hosted server, as long as one PC per network is on. Each PC needs, once:
1. **BIOS/UEFI:** enable *Wake on LAN* (sometimes *Power On by PCI-E*, *Remote Wake Up*), and disable *Deep Sleep / ErP*. The PC must stay plugged in and connected by cable (Wi-Fi wake is unreliable).
2. **Network card** (Device Manager → network adapter → *Power Management*): tick *Allow this device to wake the computer* and *Only allow a magic packet*. In *Advanced*, set *Wake on Magic Packet* = Enabled. To script it: `powercfg /deviceenablewake "<adapter name>"`.
3. **Fast Startup off**, because it blocks wake from "shut down": `powercfg /hibernate off`, or Group Policy → Computer → Administrative Templates → System → Shutdown → *Require use of fast startup* = Disabled.
4. The PC must have been **on once with client 1.2 or later**, so it has told the server its network card. Until then, *Turn on* is greyed out.

If the server is in the library's network but on another subnet, routers usually block broadcasts. The helper PCs in each subnet take care of it, or set `WOL_DIRECT=0` to send only through helper PCs.

### 6.6a Apps and website names (optional, off by default)
**Settings → Privacy → Record the names of the apps used and websites visited** (kept 30 days by default, 1–365).
- **Apps:** during a session, the lock-screen app notes which program is in front every 15 seconds and sends totals every minute, for example "Microsoft Word – 25 min". Program names only, never window titles.
- **Websites:** when a session ends, after the patron is logged off and before the wipe, the service reads the session's history from Edge, Chrome, Brave and Firefox in the patron account and keeps only the site names, for example `wikipedia.org`, with the number of visits. No full addresses, page titles, typing or files.
- **Where to see it:** dashboard → click a PC → *Who used this PC* → **Apps & sites** (or the same from a patron's history). Admins only. Every look is written to the Activity log (`activity.view`).
- **Deleted** automatically after the chosen days, when the session's history is deleted, or when the patron deletes their data.
- **Patrons are told:** the lock screen shows a line saying it is recorded, and the privacy page (/privacy) describes it automatically while the setting is on.
- **Before turning it on**, check your local data-protection rules (for example a declaration to your data-protection authority) and say why you record it.
- Browsers in private/InPrivate mode don't keep history, so their sites are not seen. Disable private browsing with browser policies if needed.

### 6.8 Online exams
A super admin can reserve PCs for an exam and lock them to the exam page.
1. **Exams** tab → **New online exam**. Fill in the title, the **exam link** (the page candidates open), when it **opens**, optionally **open until** (the window may last all day or several days — leave empty for a single sitting), and **minutes each candidate has** (their own time, counted from when *they* start, e.g. 60). Add the **candidates** (one per line: name and email, for example `Sara Ait, sara@school.org`). Pick the PCs — type to filter the **List**, or switch to **Map** and click PCs on the floor plan — choose the lockdown, then **Create exam**.
2. **Lockdown** (what the PC allows during the exam):
   - **Locked to the exam page only** – a full-screen browser shows just the exam page; no address bar, no other websites, no desktop and no other programs. (Other sites and pop-ups are blocked.)
   - **The exam page plus a few allowed websites** – same locked browser, but you list extra sites candidates may open (a dictionary, a calculator…). One domain per line.
   - **Free** – the normal (restricted) desktop, with the exam page opened for the candidate.
3. **Codes.** By default **one shared code** (6 digits, teal) is shown; give it to the candidates or the invigilator. Tick **"Give each candidate their own code"** to generate a **separate code per candidate** instead — and then each candidate may also have **their own link** (add it on their line, e.g. `Sara, sara@x, https://exam/sara`); candidates without their own link use the main exam link. A per-candidate code works **once**. The codes are shown in the exam list (super admins only).
4. During the exam window a candidate types their code at any reserved PC and the exam opens for their **own duration** (not until the window end — so in a day-long window each person still gets, say, 60 minutes). Before the window opens the PC shows a countdown; a used code, or a code entered before the window, is refused with a message. The window end always wins: a candidate who starts near the end gets only the time left.
5. **Reserved PCs** show teal "Exam" on the floor and are **never given to other patrons** from the moment the exam is created until its window ends (which may be days later).
6. **Cancel** frees the PCs and signs out anyone currently in the exam. Ending a candidate early: end their session from the PC's panel (**lock now**).
- The exam link must be reachable from the PCs. For the locked modes the exam site should work in a single window (the candidate can't open new tabs or windows).
- Exams are a **super-admin** feature; other staff can see the schedule but not the code.
- **Staff can use a reserved PC too.** On the dashboard, open the PC's panel: it shows a notice about the exam. "Unlock for a guest" / "Unlock for staff" asks you to confirm (you're opening it without the exam), or use **▶ Open the exam now** to open the exam on that PC yourself (no code needed).

### 6.9 Install software on a PC (keep the apps)
To add programs to a PC so they are **not wiped**:
1. **Floor** tab → **Select PCs** → pick the PC(s) on the map → **Install apps…** (or a single PC's panel → **Install apps…**). This needs the *Add/remove PCs* permission (super admins always have it).
2. The PC unlocks for staff. **Install the software for all users** — sign in with (or elevate using) the PC's **admin account** (its password is in the PC panel, *Accounts → Show admin password*). Apps installed for all users live outside the guest account, so the per-session wipe never touches them.
3. Press **Finish install** (the panel) or **End maintenance**. **Nothing is wiped** — the apps and changes are kept, and the PC goes back to normal for patrons.
- Difference from plain maintenance: normal *maintenance* logs off and **wipes** at the end; *install mode* **keeps everything**.

### 6.10 Remove apps patrons added
- A PC's panel has an **Apps** section (needs the *Add/remove PCs* permission). It lists the apps in the guest account; the ones patrons added (Microsoft Store apps such as WhatsApp, Facebook, Instagram) have an **Uninstall** button. Windows' own apps are hidden and can't be removed here. **Refresh list** asks the PC for an up-to-date list.
- Uninstalling removes the app from the guest account straight away (the PC must be on). It is also written to the Activity log.

### 6.11 Switch to the admin account at the PC
On the lock screen, press **Staff** (or Ctrl+Alt+Shift+F12), type the **staff password**, then **Sign in as admin**: the guest is signed out and Windows shows the sign-in screen, where staff sign in as the PC's **admin account** (its password is in the dashboard, a PC panel → *Accounts → Show admin password*). The guest's automatic sign-in comes back as soon as someone signs in, so the normal guest returns when the admin signs out.

### 6.12 Remove the Library PC software from a PC
Two ways:
1. **From the dashboard** (super admin): the PC's panel → **Uninstall Library PC…** (type the PC name to confirm). The PC must be on.
2. **At the PC with a code** (works offline): a super admin sets a secret **uninstall code** in **Staff → PC uninstall code**. Typing that code into the **staff-password box** on a PC's lock screen removes the Library PC software from that computer. The code is stored on each PC, so it works even when the PC can't reach the server. Change or clear it any time in the dashboard.

**No other uninstall.** The ordinary Windows **Uninstall** button (Settings → Apps, Control Panel) is **disabled** for Library PC, and patrons are standard (non-admin) users who can't uninstall it, so these are the only ways to remove it. (A computer administrator can still remove it from a command line with `msiexec /x` — that is how the dashboard and the code do it.) Uninstalling turns off the guest auto-sign-in and removes the app and its service; the PC returns to a normal Windows sign-in. (The guest account and its leftover settings can then be cleaned up or the PC re-imaged.) Every uninstall is written to the Activity log. Keep the uninstall code secret — anyone who types it at a PC removes the software there.
- Apps from the Microsoft Store that you add are remembered automatically too, so later sessions keep them.

### 6.7 Staff roles: super admins and admins
- **Super admins** can do everything: change settings, manage PCs, **block and unblock patrons, delete patron data**, and add or remove staff. The accounts in `ADMIN_EMAILS` are always super admins. Others can be made super admins in the **Staff** tab.
- **Admins** are added by a super admin in the **Staff** tab with their Google account. They can look at the dashboard, and do only what a super admin ticked for them: control PCs, add or remove PCs, edit maps, live screen, TV screens, settings, patrons' limits, see apps and websites, PC admin passwords, CSV exports, the activity log. The server checks every request, so an admin can't get around this.
- **Blocking a patron** always needs a **reason** (misuse, damage, behaviour, illegal content, library rules, other) and a **written report**: what happened, when and where. It is kept with the block, and the block is written to the Activity log.
- **Admins can't block.** They tap **Report…** on the patron, choose why and write the report. Super admins get a live alert and a red number on the **Reports** tab, and decide there: **Block** or **Dismiss**, with an optional note. The admin sees the decision in their own Reports tab.
- Removing a staff member signs them out of the dashboard at once.

### 6.6b Accounts on the PCs: guest + admin only
Each PC should have only two accounts: the **guest** account that patrons use (no password) and your **admin** account.
- **Guest without a password:** the service creates the guest account (default name `Patron`) without a password and signs it in automatically. The guest can't set a password. If anyone else puts one on it, the service removes it within a minute and reports **who did it**. Windows only allows blank-password accounts at the PC itself, never over the network.
- **Account changes are reported with who did them**, from the Windows Security log: password changed or reset, account created, enabled, disabled or deleted, someone added to Administrators. They appear as a live alert with a sound on every open dashboard, in the PC's dialog (**Accounts**), in the red box on the Floor tab (last 24 h), and in the Activity log. A new enabled account that is neither the guest nor the admin account is flagged ⚠ on the PC's tile.
- **Managed admin password (Settings → Privacy → Manage the PCs' admin password):** each PC gets its own strong random password (20 characters), stored encrypted on the server. Admins see it with **🔑 Show admin password** in the PC's dialog, and each look is logged. **New password** sets a fresh one. If someone changes the admin password on the PC, you are alerted with who did it, and the PC sets a new random password that the dashboard shows.
  - Windows never reveals a password someone typed, so the password you can use is always the one the service set.
  - The admin account is the PC's only enabled admin account, or the name you enter in Settings.
  - A new password is only set while the PC can reach the server. It is kept in the protected SYSTEM-only folder until the server confirms it, so it can't get lost.
- **Requirement:** auditing of *User Account Management* (on by default in Windows 10/11). To make sure: Group Policy → Computer → Windows Settings → Security Settings → Advanced Audit Policy → Account Management → *Audit User Account Management* = Success.
- **Microsoft LAPS** does a similar job for the admin password in Active Directory or Entra ID. Use one or the other.

### 6.6 Peripheral alerts
The dashboard warns as soon as one of the **library's own** devices is unplugged: keyboard, mouse, monitor, webcam, USB headset or speakers, printer, card or fingerprint reader. Each PC registers what is plugged in **the first time it starts** (while nobody is using it). Staff can register again at any time in the PC's panel (**Peripherals → Register again**), or for many PCs at once (**Select PCs → Register peripherals**). Registration is refused while someone is using the PC.
- After registration the PC checks **the moment Windows reports a device plugged in or out** (usually 1–3 seconds), and every 15 seconds as a backup. It reports only *which registered devices are missing*. Devices patrons bring (USB sticks, their own headphones, phones) are never sent to the server, stored or shown.
- A device moved to another USB port still counts as the same device. Two identical monitors count as two.
- **Written into the patron's history:** an unplug (and plugging back in) is linked to the session running on that PC, or to the session that ended less than 3 minutes before (a cable pulled while leaving). It shows as a red **⚠ Keyboard unplugged** under the person in the PC's *Who used this PC*, on the patron's own history, in the session's **Apps & sites** view (section *Peripherals*), in the alert dialog ("during Ana's session") and in the Activity log.
- Alerts: a **dialog with a sound** that pops up on every open dashboard and stays until someone presses OK (several unplugged devices collect in the same dialog, with **Show PC**; a device plugged back in is marked green), a red box on the Floor tab, a ⚠ on the PC's tile, and a line in **Activity** (`device.removed` / `device.returned`).
- Analog headphones on the jack can't be detected (Windows doesn't see them as devices). USB headsets can.

---

## 7. Check the rollout

1. Dashboard → **PCs**: every PC shows *Device token: issued* and a client version; **Floor**: green tiles.
2. On one PC: the lock screen shows its number and a QR code. Scan the entrance poster with a phone, sign in, go to the assigned PC, type the code: it unlocks with the timer.
3. Try to break it as the patron: Alt+Tab, the Windows key, Ctrl+Alt+Del (only Cancel and power are offered), and killing the lock screen (Task Manager is disabled; if you do it as admin, it comes back within a second).
4. **Staff** button on the lock screen → staff password → orange maintenance bar. End it: the PC logs off and wipes.
5. Pull the network cable during a session: the timer keeps running and the session still ends on time. The PC goes back online within about 30 seconds after you plug it in.
6. End a session: the PC logs off, and after the automatic sign-in the patron's Downloads, Desktop, browser data and so on are empty.

**Logs:** `C:\ProgramData\LibraryPC\logs\agent.log` (admins only) on the PC; `docker compose logs server` on the server; dashboard → Activity.

| Symptom | Likely cause |
|---|---|
| PC never appears in the dashboard | Code expired or used up, wrong `ServerUrl`, or no HTTPS route to the server. Check `agent.log` |
| "already enrolled" in `agent.log` | Re-imaged PC: dashboard → select the PC → **Allow re-enrollment**, then reboot it |
| PC stays at the Windows sign-in screen | Not enrolled yet (see above); automatic sign-in is turned on only after enrolling |
| Lock screen says "Starting…" | The service isn't running: `Get-Service LibraryPC`, `agent.log` |
| Google says "redirect_uri_mismatch" | The redirect URI in step 1 must equal `PUBLIC_URL/auth/google/callback` exactly |

---

## 8. Day-to-day operation

- **Updates:** build the new MSI (bump `version` in `client/package.json`) and replace the package in the GPO (*Upgrade* tab, or deploy-msi.ps1 again). It's a major upgrade; settings and enrollment are kept.
- **Re-imaging PCs:** dashboard → Floor → **Select PCs** → **Allow re-enrollment** (revokes their tokens), create a fresh enrollment code, and set it in the GPO for the duration.
- **Replacing one PC:** give it the same computer name, then *Allow re-enrollment* for that number.
- **Removing the client from a PC:** uninstall "Library PC" as an administrator. Then delete `C:\ProgramData\LibraryPC`, the Patron account and the automatic sign-in values if you no longer need them.
- **Privacy requests:** dashboard → Patrons → the patron → **Delete data**. Patrons can also do it themselves on the booking page.


## Automatic app updates
Settings → App updates → keep "Update the PC app automatically" on. Put a newer LibraryPC-x.y.z.msi in the server's release folder and each PC installs it by itself while free.
