# Putting Library PC on a host

This package has everything the **server** needs. The PCs only get the installer (`release/LibraryPC-1.15.0.msi`), which the server offers on its `/install` page.

```
library-pc-hosting/
├── server/          the web server (Node.js) – dashboard, phone pages, TV screen, PC connections
├── deploy/          docker-compose.yml (server + PostgreSQL + automatic HTTPS)
├── release/         LibraryPC-1.15.0.msi – offered on https://<your-domain>/install
├── docs/            SETUP-GUIDE.md (full guide), PRIVACY-NOTICE.md
└── README.md
```

## What the host needs
- A **Linux server or VPS** (1–2 CPU, 2 GB RAM is enough for 200 PCs) with **Docker** installed. A simple shared "PHP/website" hosting is **not** enough: the server must run Node.js all the time and keep live connections (WebSockets).
- A **domain name** pointing to the server, for example `pc.mylibrary.org`. HTTPS is required and set up automatically.
- Ports **80** and **443** open.
- A **Google sign-in client** (Google Cloud Console → OAuth client, "Web application"). Redirect URI: `https://pc.mylibrary.org/auth/google/callback`. See SETUP-GUIDE.md section 1.

## Steps (Docker, recommended)
1. Upload the whole `library-pc-hosting` folder to the server (for example with `scp` or WinSCP), say to `/opt/library-pc`.
2. Create the settings file:
   ```
   cd /opt/library-pc/deploy
   cp ../server/.env.example .env
   nano .env
   ```
   Fill in at least:
   - `PUBLIC_URL=https://pc.mylibrary.org`
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
   - `ADMIN_EMAILS=you@gmail.com` (the super admins: they can do everything, and add other admins in the dashboard's Staff tab)
   - `SESSION_SECRET=` 32+ random characters (`openssl rand -base64 48`)
   - `DATABASE_URL=postgres://library:<a strong password>@db:5432/library`
   - `LIBRARY_NAME`, `PRIVACY_CONTACT`
   - leave `DEV_LOGIN=0` (the test sign-in must never be on in production)
3. Start everything:
   ```
   POSTGRES_PASSWORD='<the same strong password>' DOMAIN=pc.mylibrary.org docker compose up -d
   ```
4. Open `https://pc.mylibrary.org/admin/` and sign in with your Google account.
5. Install the PCs from `https://pc.mylibrary.org/install` (SETUP-GUIDE.md sections 4–5).

## Without Docker
Node.js 20 or newer and PostgreSQL 14 or newer:
```
cd server
npm install --omit=dev
cp .env.example .env    # fill it in as above; DATABASE_URL points to your PostgreSQL
node src/index.js
```
Put it behind a reverse proxy with HTTPS (Caddy, nginx), and keep it running with systemd or pm2. Set `DOWNLOADS_DIR` to the folder that holds `LibraryPC-1.15.0.msi`.

## Updating later
Replace `server/` with the new version and run `docker compose up -d --build`. Put new installers (`LibraryPC-x.y.z.msi`) in `release/`; the `/install` page always offers the newest. With **automatic updates** on (Settings → App updates, the default), every PC then installs that newer version by itself while it is free.

## Backups
Back up the PostgreSQL database daily (SETUP-GUIDE.md, "Backups"). The `.env` file holds your secrets: keep a copy somewhere safe, never in a public place.
