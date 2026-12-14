# HydroGuard SCADA — Full-Stack Storm Basin Control & Alert Dispatch

A full-stack SCADA monitoring, closed-loop control, and emergency alert dispatch application built with a **responsive Web/Capacitor Android frontend** and a **Supabase backend** (PostgreSQL + Row Level Security + Realtime + Deno Edge Functions).

---

## Architecture Overview

```text
┌─────────────────────────────┐         HTTPS / JWT          ┌──────────────────────────────────┐
│  Frontend (Web / Android)   │ ───────────────────────────► │ Supabase Edge Function           │
│  www/index.html             │                              │ supabase/functions/process-scada │
│  www/js/app.js (2D/3D UI)   │ ◄─────────────────────────── │  • Closed-loop S1–S5 state logic │
│  www/js/backend.js          │     Authoritative state      │  • Dry-run interlock & takeover  │
│  www/js/config.js           │                              │  • Persists telemetry & logs     │
└─────────────┬───────────────┘                              └────────────────┬─────────────────┘
              │                                                               │
              │ Supabase Realtime (WebSocket)                                 │ Auto-alert (>90%)
              ▼                                                               ▼
┌─────────────────────────────┐                              ┌──────────────────────────────────┐
│  Supabase PostgreSQL + RLS  │ ◄─────────────────────────── │ Supabase Edge Function           │
│  • basins                   │       Logs every attempt     │ supabase/functions/dispatch-alert│
│  • telemetry_history        │                              │  • Formats team/auth/citizen msg │
│  • audit_logs               │ ◄─────────────────────────── │  • Sends via Twilio / Webhook    │
│  • alert_contacts           │   Manual dispatch from UI    │    or built-in backend simulator │
│  • alert_dispatches         │                              └──────────────────────────────────┘
└─────────────────────────────┘
```

### Key Features
- **Backend SCADA Processing (`process-scada`)**:
  - Executes the closed-loop 5-state controller (`S1 NORMAL` → `S2 THRESHOLD` → `S3 ACTUATION` → `S4 DISPATCH` → `S5 RECOVERY`) on the backend.
  - Enforces safety interlocks server-side: dry-run pump cutoff (`≤ 10%`), automatic flood takeover (`100%`), and storm inflow simulation.
  - Persists authoritative basin state, time-series telemetry (`telemetry_history`), and audit entries (`audit_logs`).
- **Backend Alert Dispatcher (`dispatch-alert`)**:
  - Invoked automatically by `process-scada` when water exceeds `90%` (with Auto-Alert armed) or manually by operators for **Team**, **Authorities**, and **Citizen Broadcast**.
  - Supports **Twilio SMS / WhatsApp** or **Webhook** delivery via Supabase Secrets, with an automatic **backend simulator** mode so demos work end-to-end without paid keys.
  - Records every dispatch attempt, recipient, channel, and delivery status in `alert_dispatches`.
- **Full-App Frontend (`www/`)**:
  - Operator authentication (Sign Up / Sign In via Supabase Auth).
  - Live 3D WebGL (Three.js) & 2D SVG process flow, level gauge, trend chart, and manual override controls.
  - Supabase Realtime sync across connected clients + live Backend Dispatch History panel.
  - Capacitor Android APK build pipeline via `.github/workflows/build.yml`.

---

## Repository Structure

```text
HydroGuard-SCADA-FullStack/
├── .github/workflows/build.yml               # GitHub Actions Android APK build
├── supabase/
│   ├── config.toml                           # Supabase project & function config
│   ├── migrations/001_init.sql               # Postgres tables, RLS, Realtime, seed data
│   └── functions/
│       ├── _shared/cors.ts                   # Auth & CORS helper
│       ├── _shared/scada.ts                  # Shared SCADA rules & message formatter
│       ├── process-scada/index.ts            # Backend SCADA processor Edge Function
│       └── dispatch-alert/index.ts           # Backend alert dispatcher Edge Function
├── www/
│   ├── index.html
│   ├── manifest.json
│   ├── css/styles.css
│   └── js/
│       ├── config.js                         # Supabase URL & Anon Key configuration
│       ├── app.js                            # SCADA UI, 3D/2D visuals, local fallback
│       ├── backend.js                        # Supabase Auth, Realtime, Edge Function client
│       └── vendor/
│           ├── supabase.js                   # @supabase/supabase-js bundle
│           └── three.min.js                  # Three.js bundle
├── capacitor.config.json                     # Capacitor Android wrapper config
├── package.json
├── .env.example
└── README.md
```

---

## Setup & Deployment Guide

### 1. Create a Supabase Project & Apply the Schema
1. Create a project at [supabase.com](https://supabase.com).
2. Open **SQL Editor** in the Supabase Dashboard, paste [supabase/migrations/001_init.sql](supabase/migrations/001_init.sql), and run it (or run `supabase db push` with the Supabase CLI).

### 2. Deploy the Backend Edge Functions
Using the [Supabase CLI](https://supabase.com/docs/guides/cli):
```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase functions deploy process-scada
supabase functions deploy dispatch-alert
```

*(Optional)* Configure real SMS/WhatsApp delivery via Twilio or a webhook:
```bash
supabase secrets set TWILIO_ACCOUNT_SID=ACxxxx TWILIO_AUTH_TOKEN=xxxx TWILIO_FROM_NUMBER=+1xxxx
# Optional WhatsApp or Webhook:
# supabase secrets set TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
# supabase secrets set DISPATCH_WEBHOOK_URL=https://your-webhook-endpoint
```
If no Twilio/Webhook secret is set, `dispatch-alert` runs in **backend-simulator** mode and still persists full dispatch records into `alert_dispatches`.

### 3. Link the Frontend
Open `www/js/config.js` and replace `SUPABASE_URL` and `SUPABASE_ANON_KEY` with your project's keys from **Supabase Dashboard → Project Settings → API**:
```js
window.HYDROGUARD_CONFIG = {
  SUPABASE_URL: "https://YOUR_PROJECT_REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR_SUPABASE_ANON_KEY",
  BASIN_ID: "SECTOR-04",
  BACKEND_TICK_MS: 2000,
  STORM_TICK_MS: 1200,
};
```
*(You can also enter or update these credentials inside the app by tapping the top-right status chip → **Supabase project connection settings**.)*

### 4. Run Locally
Serve `www/` over HTTP (do not open `file://` directly if testing Supabase Auth/ES requests):
```bash
npm run dev
# Opens on http://localhost:8080
```
Click **SIGN IN** in the header, create an operator account, and verify:
- Header badge switches to `SUPABASE · <latency>ms`.
- Toggling **Storm**, **Pumps**, or **Gate** executes on `process-scada` and writes to `basins`, `telemetry_history`, and `audit_logs`.
- Sending an alert (or triggering `>90%` with **Auto-alert** armed) calls `dispatch-alert` and appears under **Logs & Code → Backend dispatch history**.

### 5. Build Android APK (GitHub Actions)
Push this repository to GitHub. The workflow in `.github/workflows/build.yml` automatically packages `www/` with Capacitor and uploads `HydroGuard-SCADA-APK` (`app-debug.apk`) under the repository **Actions** tab.
