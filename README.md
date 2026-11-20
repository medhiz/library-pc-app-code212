# Library PC Session Management System

Manages a configurable number of Windows PCs (currently about 200). Patrons sign in with Google on their phone, get a randomly assigned free PC and a time slot, and unlock that PC with a 6-digit code (or by scanning its QR code). When the time is up, the PC logs off, wipes the patron's data and locks itself again.

```
 phone ──HTTPS──►  ┌─────────────────────────┐  ◄──WSS── 200 × PC client (Electron)
                   │  Central server (Node)  │             lock screen · timer · wipe
 admin ──HTTPS──►  │ PostgreSQL · Google OAuth│
 dashboard  ◄─WSS─ └─────────────────────────┘
```

| Part | Folder | What it does |
|---|---|---|
| Central server | `server/` | Node.js + PostgreSQL. Google OAuth, random PC assignment, reservations, sessions, queue, timers, phone pages, admin API, WebSockets to every PC, per-PC device tokens |
| Phone web pages | `server/public/` | `/r` (entrance QR), `/p/<pc>` (PC lock-screen QR), `/kiosk` (entrance screen), `/` |
| Admin dashboard | `server/public/admin/` | Live floor map, per-PC actions, history + CSV, patrons, settings, activity log, printable poster |
| PC client | `client/` | Windows service (SYSTEM) + full-screen lock UI it starts and watches: QR + keypad, timer, warnings, key blocking, log-off + wipe, maintenance mode |
| PC setup | `deploy/setup-pc.ps1` | Patron account, auto sign-in, service install + recovery, lockdown policies, optional reset-on-reboot |

## Deliverables

| Deliverable | Where |
|---|---|
| Source: server, Windows client, admin dashboard | `server/`, `client/`, `server/public/admin/` |
| Client installer (MSI) for Group Policy or script deployment | `release/LibraryPC-1.14.0.msi` (per-machine x64). Rebuild with `client/installer/build-msi.ps1` (WiX 3.11+) → `client/dist/LibraryPC-<version>.msi`. Source: [client/installer/LibraryPC.wxs](client/installer/LibraryPC.wxs). Mass deployment: Group Policy Software Installation + [ADMX template](client/installer/admx/LibraryPC.admx), or [deploy/deploy-msi.ps1](deploy/deploy-msi.ps1) |
| Setup guide (Google OAuth, server, client installation, Group Policy) | [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md) |
| Privacy notice for users | [docs/PRIVACY-NOTICE.md](docs/PRIVACY-NOTICE.md) (printable), and live at `/privacy` on the server, with the current retention period filled in |

## The patron flow

1. **Entrance.** The patron scans the QR code on the poster or kiosk screen. It opens `/r`.
2. **Sign in.** Google OAuth 2.0 (`openid email profile`), handled by the server.
3. **Assignment.** The server picks a random PC that is free, online and not disabled. The phone shows *"Your PC: #47 · Time: 60 min · Start before 14:35"* and a 6-digit code.
4. **At the PC.** The patron types the code on the lock screen, or scans that PC's QR code with the same Google account.
5. **Session.** The PC unlocks and shows a small always-on-top timer (it can be moved, collapsed, or used to end the session early).
6. **Warnings** at 10, 5 and 1 minute left (you can change these in Settings).
7. **End.** The PC locks at once, logs the Windows account off, and wipes everything the patron left: **apps they installed** (WhatsApp, Facebook, Instagram, Messenger, TikTok from the Store; Telegram, Zoom, Discord… installed into the account) with their sign-ins and data, browser profiles (history, cookies, saved passwords, Facebook/WhatsApp Web sign-ins), Microsoft/work accounts added in Windows, temp files, Downloads/Desktop/Documents/etc., startup programs, other programs' settings in the registry, the Recycle Bin and saved Windows credentials. Apps the PC had before patrons used it stay. Then the lock screen comes back. See [setup guide 6.2b](docs/SETUP-GUIDE.md).
8. **No-show.** If the patron doesn't unlock the PC within 10 minutes, the reservation is cancelled and the PC is free again.

Extras:
- **Walk-up.** Scanning the QR code on a free PC books and unlocks that PC directly (you can turn this off). This is not allowed while people are waiting, except for the person first in line.
- **Staff guest sessions** for patrons without a Google account.
- **Messages** from staff to one PC or all PCs.
- The patron's phone shows a live countdown and can end the session, extend it, cancel the reservation or leave the waiting line.

## PCs, floor plan and TV map

**Any number of PCs** (1 to 500 and more). On the dashboard's **PCs** tab you can:
- set the total ("the library has N PCs");
- add named PCs in a zone (e.g. `A-01 … A-12` in "Silent room");
- rename them (`PC-01`, `A-12`, …), change their zone/room, disable them for maintenance without deleting them, or remove them.

Patrons see the PC's **name** everywhere: on the phone, the lock screen, the timer and in notifications.

**New PCs register themselves.** A PC whose client starts without an enrollment code appears under **PCs → New PCs waiting for approval**. Staff check its computer name and approve it, giving it a name, a zone and a number. The PC picks up its own device token within a minute, and staff then place it on the map. Enrollment codes are still there for unattended mass rollouts.

**Map editor** (dashboard → **Map**):
- **Plan:** upload a floor-plan image (PNG/JPEG/WebP) and set its width in metres, or draw rooms and walls.
- **PCs:** drag them from the "PCs not on this map" list onto the plan, and rotate them (R).
- **Row tool:** e.g. "Row B, 10 PCs, horizontal, 1 m apart" creates the PCs and places them in one action. Move, copy (Ctrl+C/V creates new PCs) or delete the whole row; double-click a PC to select its row.
- **Labels and objects:** entrance, exit, help desk, printer, toilets, stairs, lift, info, "You are here", and free text.
- **Editing:** snap to grid (10 cm – 1 m), zoom (wheel), pan (Space+drag), undo/redo, and multi-select (Shift+click or drag a box). Several PCs move, rotate, align and delete together.
- **Layouts:** keep several, e.g. "Normal" and "Exam period"; **Show on TV** switches the active one in one click.

**TV display:** open `https://<server>/display` full-screen on any screen (a smart TV's browser, a mini-PC, a Chromecast with a browser). The old `/tv` address redirects there.
- Live map: 🟢 free, 🟡 reserved, 🔴 in use with the minutes left on the icon, ⚫ offline / maintenance.
- **By default it shows only the map**, with counters at the top ("Free: 34 / 200 · In use: 158"), a clock and opening hours. The admin decides per screen (**TV screens → Edit**) whether to add the large QR code and the waiting list (the "go to your computer" list, waiting tickets and the queue counter).
- When a PC is assigned, it flashes and a banner shows "Youssef → B-07" (first name only), or "#042 → B-07" (ticket number), or nothing. You choose in **TV screens**.
- The waiting list works like at a bank counter. Every reservation and waiting place gets a daily ticket number.
- **TV screens** tab: logo, accent colour, light/dark, languages (English, Français, العربية; tick several to rotate), opening-hours text, and messages that scroll along the bottom.
- **Several TVs:** add a screen (e.g. "First floor TV") and open `/display/first-floor-tv`. It shows only the zones you tick (the map zooms to them) and can use a different layout.
- Live over a WebSocket with automatic reconnect. Saving or switching a layout redraws every TV instantly. No emails are ever sent to the TV.

**Phone:** after booking, the patron's phone shows their ticket number and a "Find your PC" map with their PC highlighted and a walking line from the entrance (place an **Entrance** object on the map).
The **Floor** tab has the same live map (Grid / Map switch): click a PC for its panel, or select several on the map for bulk actions.

**First start of a new PC:** a PC installed without an enrollment code shows a **setup QR code** on its locked screen. Staff scan it with their phone (`/setup/<code>`, staff sign-in), tap the PC's place on the floor map, and within seconds the PC becomes that place (name, zone, position). Tapping a place that already has a computer replaces it, e.g. for broken hardware. Details are in [setup guide 5, option D](docs/SETUP-GUIDE.md).

**Install page:** `https://<server>/install` is a public page where staff download the PC app. It offers the newest MSI from the downloads folder, a ready-made install command with this server's address, and a SHA-256 checksum. A PC installed from it waits for staff approval, so the page can safely be public. It can be turned off in Settings.

**Power, lock and unlock:** every PC's panel has **Turn on** (Wake-on-LAN, see [setup guide 6.5](docs/SETUP-GUIDE.md)), **Shut down** and **Restart**, plus **Lock now**, **Unlock for a guest** (a timed session) and **Unlock for staff** (maintenance). With **Select PCs** you can do all of them for many PCs at once, or for every PC.

**Peripheral alerts:** each PC registers the library's own devices (keyboard, mouse, monitor, webcam, USB audio, printer, card readers) while nobody uses it. If one is unplugged, every dashboard shows an alert with a sound, the PC's tile gets a ⚠, and the Activity log records it. Devices patrons bring are never reported. Details are in [setup guide 6.6](docs/SETUP-GUIDE.md).

**History:** click a PC to see *who used it* (date, time, minutes, how it ended). Click a person to see their own history, and use ← to go back.

**Apps and websites (optional, off by default):** with **Settings → Privacy → Record app and website names** on, each session keeps the names of the programs used (minutes in front) and the websites visited (for example `wikipedia.org`, with visits), shown under **Apps & sites** in the history. Names only, no addresses, titles or typing. Kept 30 days by default, admins only, every look logged; patrons are told on the lock screen and the privacy page. See [setup guide 6.6a](docs/SETUP-GUIDE.md).

**Online exams:** a super admin opens the **Exams** tab, sets the exam link, start time, duration and candidates, and reserves PCs. One shared 6-digit code is shown. During the exam window a candidate types that code at any reserved PC and the exam opens. The PC can be **locked** to the exam page only, allow the **exam page plus a few websites**, or stay **free** with the exam opened. Reserved PCs are never given to other patrons. See [setup guide 6.8](docs/SETUP-GUIDE.md).

**Super admins and admins:** super admins (`ADMIN_EMAILS`) can do everything. They add admins in the **Staff** tab and tick what each admin may do. Blocking a patron needs a reason and a written report. Admins can't block: they send a report, and a super admin decides (**Reports** tab). See [setup guide 6.7](docs/SETUP-GUIDE.md).

**Task Manager without ending Library PC:** patrons may open Task Manager (a dashboard setting), where the app shows as **Library PC** with its logo. Ending it is refused with *Access is denied*: the service protects the app processes, and runs as SYSTEM itself. See [setup guide 6.2a](docs/SETUP-GUIDE.md).

**Accounts: guest + admin only:** the guest account has **no password** (any password someone puts on it is removed within a minute). Every account change on a PC (password changed, account created or enabled, someone made administrator) is reported live **with who did it**. Optionally the server **manages the admin password**: a random one per PC, shown to admins (logged), and replaced at once if someone changes it on the PC. See [setup guide 6.6b](docs/SETUP-GUIDE.md).

**Live screen and remote control:** in a PC's panel, **🖥 Live screen & control** shows that PC's screen live (about 3–4 pictures a second). **Take control** lets you use its mouse and keyboard; typed text, shortcuts (Ctrl+C, arrows, F-keys…), clicks and the wheel all work. **Full screen** enlarges the viewer.
- **Privacy (Settings → Privacy):** *Ask the patron first* (default). During a session the patron gets "Library staff would like to see your screen – Allow / Don't allow" on the PC, and again before you take control; no answer within 30 s counts as no. Free, locked and maintenance PCs connect straight away. *Don't ask* skips the question but still shows the red bar. *Silent* skips the question and shows **no bar** – the person at the PC is not told (the dashboard still logs every view, and warns you to disclose this in your policy and check local law). *Off* disables the feature.
- Except in *Silent* mode, while staff are connected the PC shows a **red bar** ("Ada (library staff) can see this screen") with a **Stop** button.
- One staff member per PC at a time. Pictures and input are only relayed by the server, never stored. Every request, start, control change, refusal and stop is written to the **Activity** log.
- How it works: the lock-screen app captures the screen (Electron), the server relays it to the dashboard over the existing WebSockets, and `LibraryPCService.exe --input` replays mouse and keyboard with `SendInput` as the patron. Ctrl+Alt+Del and Windows security prompts (UAC) can't be controlled remotely; that is a Windows protection.

## Admin dashboard (`/admin/`)

| Tab | What staff can do |
|---|---|
| **Floor** | Live map of every PC, color-coded: free / reserved / in use / ending soon / offline / maintenance / out of service / closed. Click a PC for its panel: **lock now** (ends the session or maintenance; the PC logs off and is wiped), **unlock** (guest session, or maintenance mode), **add/remove time**, **end session**, **restart PC**, send a message, out of service, rename, device token. **Select PCs** turns on multi-select: pick PCs on the map (or *Select all shown*, combined with the filters and search) and message, lock, restart, put in or take out of maintenance, or put out of / back in service, all at once. **Message all PCs** broadcasts to everyone. The waiting line and today's numbers are shown here too. |
| **Statistics** | Pick 7 / 30 / 90 days, a year, or any date range. Totals: sessions, different patrons, average and median session length, hours used, % of opening hours in use, busiest time, busiest day, most PCs in use at once, no-show rate, average wait. Charts: sessions per day, average session length per day, sessions by hour of day, **busiest times** (heatmap of average PCs in use by weekday × hour), use per PC. Every chart has a hover tooltip and a *Table* view. |
| **Sessions** | Full session history, searchable by patron or PC and filterable by date. |
| **Patrons** | Search patrons. Click one for their history, totals, current status, and **their own daily limits** (sessions/day, minutes/day; empty = library default, 0 = unlimited). Block or unblock. |
| **Settings** | All the rules below, opening hours, privacy (history retention) and the lock-screen message. |
| **PCs** | Enrollment codes, the PC list with device-token status, add PCs. |
| **Activity** | Every staff and system action. |

**CSV reports** (*Export CSV* on Statistics, Sessions, Patrons and Activity): daily usage, busiest times (weekday × hour), use per PC, all sessions, patrons, activity log. Times are in the library's local time. Files are UTF-8 with a byte-order mark so Excel shows accents correctly, and cells that start with `=`, `+`, `-` or `@` are neutralized to prevent spreadsheet formula injection.

## Rules (admin → Settings)

| Rule | Setting | How it works |
|---|---|---|
| Maximum session length | *Maximum session length* (default 60 min) | Every session gets this length, shortened if needed to end by closing time or to fit the patron's daily minutes. |
| Maximum sessions per day | *Maximum sessions per patron per day* (0 = unlimited) | Counts sessions started today by the Google account. Once reached, booking and joining the line are refused until tomorrow. Staff can give one patron different limits (Patrons tab). |
| Maximum minutes per day | *Maximum minutes per patron per day* (0 = unlimited) | Optional second limit, based on minutes actually used. |
| One active session per account | always on | An account can hold only one of: a reservation, a session, or a place in the line. Scanning again just shows the current one. |
| Extend if nobody is waiting | *Extensions*: on/off, minutes per extension (30), extensions per session (1), offered in the last N minutes (15) | A **+30 min** button appears on the PC timer and on the phone. It works only when **nobody is in the waiting line**, the patron has extensions left, and closing time and the daily limit allow it. Otherwise the reason is shown. Staff can always add or remove time from the dashboard. |
| Waiting line | *Waiting line* on/off | When every PC is busy, booking adds the patron to a first-come-first-served line. The phone shows their place and an estimated wait. When a PC frees up, the first person gets it at once with a normal reservation (code + 10-minute arrival window). Their phone gets a **push notification**, and an open page also rings and vibrates. If they don't arrive in time, the next person gets the PC. Staff see the line on the Floor tab and can remove people. With the line turned off, a full house gets "all busy, try later". |
| Block/ban accounts | Patrons tab → *Block* | A blocked account can't book, scan or queue. Any current session, reservation or place in line ends immediately. |
| Opening hours | *PCs open at* / *PCs lock at (closing)* | Outside opening hours no bookings are accepted. Sessions are shortened so they end exactly at closing time, so the usual 10/5/1-minute warnings count down to closing. **At closing time every PC locks** and shows "The library is closed, computers open at 09:00". Remaining sessions end and are wiped, reservations are cancelled, and the waiting line is cleared (patrons are notified). If the closing time is moved earlier during the day, running sessions are cut to the new time right away. |

### Phone notifications (waiting line)
The server uses the standard **Web Push** protocol. VAPID keys are created automatically on first start and stored in the database; to set your own, use `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`. In the line, the patron taps **Notify me when my PC is ready**.
- **Android** (Chrome, Edge, Firefox): works directly in the browser, even with the screen locked.
- **iPhone/iPad** (iOS 16.4+): Apple only allows web notifications for sites added to the Home Screen. The page explains this (Share → Add to Home Screen).
- **Without notifications:** while the page is open it rings, vibrates and flashes its title when the PC is ready.

Push needs HTTPS (any real deployment has it; `localhost` also works for testing).

## Rules and safety built in

- One active reservation or session per Google account.
- Lock-screen QR codes carry a token that changes every 2 minutes, so a photo of the screen stops working soon after.
- After 5 wrong codes on a PC, code entry is blocked on that PC for 60 seconds.
- **Every PC has its own device token** (`lpc_…`, 256 random bits). The server stores only its SHA-256, checks it *before* accepting the WebSocket (`Authorization: Bearer …`), and the token alone decides which PC is connecting. Tokens are issued through time-limited **enrollment codes** (dashboard → PCs → Enroll PCs, used by `setup-pc.ps1`), and can be **revoked or rotated per PC**, which disconnects that PC at once. Wrong enrollment codes and bad tokens are rate-limited per IP.
- **HTTPS/WSS only.** In production the server refuses to start without `https://` and TLS (its own certificate or an HTTPS reverse proxy). Plain-HTTP requests are refused (pages are redirected to https://), WebSocket upgrades over plain HTTP are refused, and HSTS is sent. The PC client refuses `http://` server URLs outside dev mode and can trust a private CA (`caFile`).
- **PostgreSQL enforces the core rules too:** unique indexes allow only one pending reservation per PC and per patron, one running session per PC and per patron, one place in line per patron, and unique live codes. Every change runs in a transaction under one lock.
- **Random assignment** only picks PCs that are online (connected now), enabled, not in maintenance, not reserved and not in use.
- **Data minimization:** a patron account holds only **email and name** (no Google ID, no photo), plus the session history. Login cookies and tokens are stored only as hashes. Phone-notification endpoints are deleted once the patron no longer waits for a PC. Session history, the activity log and accounts unused for *N* days (Settings → Privacy, default 365) are deleted automatically.
- The PC enforces the session itself: it keeps counting down and ends the session even if the server can't be reached. It uses a monotonic clock, so changing the Windows clock doesn't add time. If the app crashes it gets its session back from disk, so a crash won't unlock the PC.
- The wipe only runs for the configured patron account, and only if it is a standard (non-admin) user, `devMode` is off and `wipe.enabled` is true. Every path must be inside that user's profile. This means a misconfigured install can't erase a staff account.
- Every staff action is recorded in the Activity log.

---

## 1. Server setup

Requires **Node.js 22.13 or newer** and **PostgreSQL 13 or newer** (`DATABASE_URL=postgres://…`). The schema is created and upgraded automatically on start.

```bash
cd server
npm install
cp .env.example .env     # then edit: DATABASE_URL, PUBLIC_URL (https), Google OAuth, ADMIN_EMAILS, SESSION_SECRET
npm start
```

The easiest production setup is the Docker Compose stack in [deploy/docker-compose.yml](deploy/docker-compose.yml). It runs PostgreSQL, the server, and Caddy with automatic HTTPS certificates:

```bash
cd deploy
cp ../server/.env.example .env      # fill it in
POSTGRES_PASSWORD=… DOMAIN=pc.mylibrary.org docker compose up -d
```

### Google OAuth client
1. Google Cloud Console → *APIs & Services* → *OAuth consent screen*. Choose External, then add the app name and the library's logo.
2. *Credentials* → *Create credentials* → *OAuth client ID* → **Web application**.
3. Authorized redirect URI: `https://<your PUBLIC_URL>/auth/google/callback`
4. Copy the client ID and secret into `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

### HTTPS / WSS (required)
All traffic is encrypted; in production the server will not start otherwise. Choose one:
- **Reverse proxy** (Caddy, nginx, IIS ARR) terminating TLS: set `PUBLIC_URL=https://…` and `TRUST_PROXY=1`. The proxy must forward WebSocket upgrades for `/ws/` and set `X-Forwarded-Proto`.
- **Built-in TLS:** set `TLS_CERT_FILE` and `TLS_KEY_FILE` (PEM). The server then listens with HTTPS/WSS itself (TLS 1.2 or newer).

Minimal Caddy config:

```
pc.mylibrary.org {
  reverse_proxy localhost:8080
}
```

PCs can reach the server over the LAN, or over the same public URL (`wss://`).

### First steps in the dashboard
- Open `https://<PUBLIC_URL>/admin/` and sign in with a Google account listed in `ADMIN_EMAILS`.
- **PCs** tab → **Enroll PCs**: create an enrollment code (e.g. valid 24 h for 250 PCs) and use it with `setup-pc.ps1` on every PC. Each PC receives its own device token. Unknown PCs can no longer register themselves.
- **Settings**: session length (default 60), arrival window (default 10), daily session/minute limits, extensions, waiting line, warnings, opening hours, lock-screen text. See [Rules](#rules-admin--settings).
- **Entrance poster**: printable A4 with the entrance QR code. **Kiosk**: `/kiosk` for a screen at the door, showing a live count of free PCs.

## 2. PC client (tamper-resistant)

### How it is built
```
 boot ─► LibraryPC service (LocalSystem, automatic start, Windows recovery = restart)
           LibraryPCService.exe ── starts & restarts ──► agent (Library PC.exe in Node mode, as SYSTEM)
                                                          │  • server connection, heartbeat every 30 s
                                                          │  • session timer, enforced offline too
                                                          │  • log-off + profile wipe as SYSTEM
                                                          │  • maintenance mode, staff password check
                                                          │
                                       launches into the patron's desktop, restarts if killed
                                                          ▼
 patron signs in (automatically) ─► lock UI (Library PC.exe, runs as the patron)
                                     full-screen lock · timer · warnings · key blocker
```

| Requirement | How |
|---|---|
| Windows service under SYSTEM + lock UI it starts and watches | `LibraryPCService.exe` (small C# service, compiled with the C# compiler built into .NET Framework 4.x, so nothing extra to install) runs the agent as **LocalSystem**. The agent starts the UI on the patron's desktop with `WTSQueryUserToken` + `CreateProcessAsUser`. |
| UI killed → restarted right away | The agent notices the moment the UI's local connection drops or its process exits, and starts it again. If the PC should be locked and the UI can't be kept running for 10 s, the agent **logs the patron off**, so an unlocked desktop is never left behind. The agent only accepts a UI connection from the installed `Library PC.exe` (checked by process path). |
| Service stopped → restarted | Windows service recovery: restart after 1 s on every failure (`sc failure … restart/1000`, `failureflag 1`). Inside the service, the agent process is also restarted whenever it exits. Patrons can't stop the service: that needs admin rights. |
| Standard account + Group Policy / registry | `setup-pc.ps1` creates a standard **Patron** account. It disables Task Manager and the Ctrl+Alt+Del options (Lock, Switch user, Sign out, Change password), Run, Command Prompt, PowerShell, Windows Terminal, Registry Editor, Control Panel/Settings, Windows-key shortcuts and shutdown from Start (registry policies plus a *DisallowRun* list). |
| Block Alt+Tab, Alt+F4, Windows key while locked | While the lock screen is shown, the UI runs `LibraryPCService.exe --keyblock`, a low-level keyboard hook that blocks both Windows keys, Alt+Tab, Alt+Esc, Alt+F4, Ctrl+Esc and Ctrl+Shift+Esc. It stops when the PC unlocks. The lock window is also kiosk-mode, always on top, and takes focus back if something steals it. Ctrl+Alt+Del can't be blocked by any program (it's a Windows security key), but its options are disabled by policy. |
| Start at boot, before sign-in | The service starts at boot (`start= auto`), connects to the server and shows the PC as online before anyone signs in. Automatic sign-in then logs in the patron account, and the agent shows the lock screen. |
| Heartbeat every 30 s, offline enforcement | The agent sends a heartbeat every 30 s. The server drops a PC after 90 s of silence. The session timer runs in the SYSTEM agent on a monotonic clock, with state saved in a folder only SYSTEM can write. So while offline, killing the UI, changing the clock or editing files doesn't add time: the session still ends, logs off and wipes on time. |
| Staff unlock / maintenance mode | Three ways: **(1) staff password** on the lock screen (*Staff* button or Ctrl+Alt+Shift+F12). It is checked by the agent against a salted PBKDF2 hash that only SYSTEM can read, works offline, and after 5 wrong tries is blocked for 5 min (doubling each time). **(2) Admin QR:** an admin scans the PC's lock-screen QR code with an admin Google account and taps *Start maintenance mode*. **(3) Dashboard:** *Maintenance mode…* in the PC panel. During maintenance the PC is unlocked with an orange bar showing the time left and an *End* button, and patrons are never assigned to it. When it ends (button, dashboard or timeout), the PC logs off and is wiped like after a session. For real admin work, sign in with an admin account instead: the agent doesn't lock or wipe non-patron accounts. |
| Kiosk Mode / Deep Freeze-style reset (optional) | See below: nightly reboot, Unified Write Filter, Assigned Access, Reboot Restore/Deep Freeze. |

### Build the installer (once)
```bash
cd client
npm install
npm run dist        # compiles LibraryPCService.exe, then builds client/dist/Library PC Setup 1.0.0.exe
```

### Prepare each PC (as Administrator)
1. Install `Library PC Setup.exe` (per-machine, into `C:\Program Files\Library PC`).
2. Run:
   ```powershell
   .\deploy\setup-pc.ps1 -ServerUrl https://pc.mylibrary.org -EnrollmentCode ABCD-EFGH-JKLM -PcNumber 47 -NightlyRebootAt 03:30
   ```
   The script asks for the **staff password** (or pass `-StaffPassword`). If the computer names end in the PC number (`LIB-PC-047`), leave out `-PcNumber`. Then one image works for all 200 PCs.
3. Reboot. The service starts, the PC signs in as **Patron** and shows the lock screen. Run the script once more after this first sign-in so it can apply the account policies to the new profile.

Files on each PC:

| Path | Who can read it | Contents |
|---|---|---|
| `%ProgramData%\LibraryPC\config.json` | everyone (read only) | server URL, PC number, patron account, wipe options |
| `%ProgramData%\LibraryPC\secrets.json` | SYSTEM + Administrators | this PC's device token, staff password hash |
| `%ProgramData%\LibraryPC\state\` | SYSTEM + Administrators | current session / maintenance (survives restarts) |
| `%ProgramData%\LibraryPC\logs\agent.log` | SYSTEM + Administrators | service log |

### Optional: reset on reboot and kiosk modes
- **Nightly reboot** (`-NightlyRebootAt 03:30`): a fresh start every day.
- **Unified Write Filter** (`-EnableUwf`, Windows Enterprise/Education): every change to C: is discarded at reboot, like Deep Freeze. Keep `C:\ProgramData\LibraryPC` excluded, and turn the filter off while installing updates (`uwfmgr filter disable`).
- **Reboot Restore Rx / Deep Freeze**: third-party tools that do the same on any edition. Exclude `C:\ProgramData\LibraryPC`.
- **Assigned Access / Shell Launcher** (Windows Kiosk Mode): if patrons only need a browser, set up a *multi-app kiosk* for the Patron account that allows only Edge/Chrome, Office and `Library PC.exe`. The LibraryPC service works the same way on top of it.
- **AppLocker / WDAC**: the strongest way to block PowerShell, scripts and programs downloaded into the user profile. *DisallowRun* only covers programs started from Explorer.
- Browser policies: clear data on exit and turn off password saving (the wipe deletes browser profiles anyway).

### Client config
| Key | Meaning |
|---|---|
| `serverUrl` | Server base URL (`https://…`) |
| `deviceToken` | This PC's own token (in `secrets.json`). `setup-pc.ps1` gets it with an enrollment code; staff can also issue one in the PC panel |
| `caFile` | Optional PEM file of a private certificate authority, if the server's certificate isn't from a public CA |
| `staffPasswordHash` | `pbkdf2-sha256$…` hash of the staff password (keep it in `secrets.json`). Make one with `node client/tools/hash-password.js "<password>"`, or let the setup script do it |
| `pcNumber` / `pcId` / `pcName` | `pcNumber` is optional if the computer name ends in a number; `pcId` defaults to `PC-047` |
| `mode` | `service` (normal install) or leave out for standalone mode (the app does everything itself, without the service; for development or simple setups) |
| `patronAccount` | Windows account the service locks and wipes (default `Patron`). It must be a standard user: the wipe refuses to run for an administrator |
| `wipe.enabled`, `wipe.userFolders`, `wipe.extraPaths` | What to erase. Paths must be inside the patron's profile |
| `uiPort` | Local port between service and UI (default 47800, bound to 127.0.0.1) |
| `devMode` | Test mode: full screen but not kiosk or always-on-top (Ctrl+Shift+Q quits, F11 switches to a window), no key blocking, never wipes. Only for development |
| `protectProcesses` | Default `true`: patrons see Library PC in Task Manager but "End task" is refused. `false` turns this off |

## 3. Development and testing

```bash
cd server && npm install
npm test                          # end-to-end tests: real server + simulated PCs, on PGlite
DEV_LOGIN=1 npm start             # Google sign-in replaced by a test form; data in ./data/pg (PGlite)
node tools/simulate-pcs.js 200    # 200 virtual PCs that enroll and connect with their own tokens
```

Without `DATABASE_URL`, development and tests use **PGlite**, the real PostgreSQL engine running inside Node, so nothing needs installing. To run the tests against a real PostgreSQL server, use a throwaway database whose name contains `test` (its schema is reset):

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/library_test npm test
```

To run the real client in a window against the local server: `cd client && npm install && npm run dev` (uses `config.dev.json`: windowed, never wipes). To preview the lock screen without Electron, open `client/src/ui/lock.html?demo=free|reserved|offline|disabled|ending` through any static file server.

## Project layout
```
server/
  src/config.js      env loading
  src/db.js          PostgreSQL schema, transactions (pg in production, PGlite in tests/dev)
  src/library.js     all business rules (assignment, codes, sessions, limits, extensions, queue, opening hours, QR tokens, stats)
  src/push.js        Web Push phone notifications
  public/sw.js       service worker that shows the notifications
  src/auth.js        Google OAuth 2.0 + cookie sessions (+ dev login)
  src/realtime.js    WebSockets for PCs and admin dashboards
  src/app.js         HTTP routes
  public/            phone pages, kiosk, admin dashboard
  test/e2e.test.js   end-to-end tests
  tools/simulate-pcs.js
client/
  service/LibraryPCService.cs  Windows service host, UI launcher (CreateProcessAsUser), log-off, keyboard blocker
  src/service/agent.js   SYSTEM agent: supervision, session end, log-off + wipe, maintenance
  src/service/ipc.js     local link between agent and UI
  src/main.js        Electron windows: lock screen, timer, notices
  src/core.js        connection + session state machine (no Electron, shared with simulator/tests)
  src/cleanup.js     log off / close apps / wipe (with safety guards)
  src/ui/            lock screen, timer, notice
deploy/setup-pc.ps1  per-PC setup (enrollment, service, policies)
deploy/docker-compose.yml  PostgreSQL + server + Caddy (HTTPS)
```
