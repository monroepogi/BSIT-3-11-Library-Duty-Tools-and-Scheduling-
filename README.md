# VITS — Integrated Library Tools & Scheduling System

Offline-first Student & Officer-in-Charge (OIC) Android mobile app (`apps/mobile`), online-only Admin Web portal (`apps/admin`), and NestJS REST API (`apps/api`) in a `pnpm` monorepo.

---

## Workspace Structure

```text
baionic/
├─ apps/
│  ├─ mobile/          # Ionic 9 + Angular 22 + Capacitor 8 Android app (Student & OIC)
│  ├─ admin/           # Angular 22 Admin Web console (online-only)
│  └─ api/             # NestJS REST API under /v1 (OpenAPI + Ed25519 + Dual-Supabase support)
├─ libs/
│  ├─ shared-types/    # Shared DTOs, enums, error envelope, sync contracts
│  ├─ shared-ui/       # Single-source SCSS tokens & utilities (styles/)
│  ├─ shared-network/  # ApiClient, 8-stage interceptor chain, ConnectivityService
│  └─ shared-crypto/   # Ed25519 keygen, canonical JSON signing/verification
├─ infra/
│  ├─ nginx/vits.conf  # TLS, HSTS, CSP, rate-limit gateway & static Admin SPA config
│  └─ supabase/        # 22-table SQL schema + Deny-All RLS + triggers + baseline seed
└─ tools/              # Portable Angular/Capacitor runners, SCSS token linter, OpenAPI & DB CLIs
```

---

## Quick Start (Local Development)

> Use `npm run <script>` or `corepack pnpm <script>` if `pnpm` is not shimmed on your `PATH`.

### 1. Environment Setup

```powershell
Copy-Item .env.example .env
corepack pnpm install
```

### 2. Run API, Mobile & Admin Web (3 Terminals)

```powershell
npm run dev:api        # NestJS API at http://localhost:3000/v1 (Swagger: /v1/docs)
npm run dev:mobile     # Mobile SPA at http://localhost:4200
npm run dev:admin      # Admin Web at http://localhost:4300
```

### Seeded Development Accounts (Password: `VitsDemo123!`)

| Role | Email | Allowed Client |
|---|---|---|
| Student #1 | `student@university.edu` | Mobile (`X-Client-Id: mobile`) |
| Student #2 | `liam.villanueva@university.edu` | Mobile (`X-Client-Id: mobile`) |
| Officer-in-Charge | `oic@university.edu` | Mobile (`X-Client-Id: mobile`) |
| Administrator | `admin@university.edu` | Admin Web (`X-Client-Id: admin`) |

---

## Verification & Quality Scripts

```powershell
npm run typecheck      # Angular template + strict TypeScript checks (mobile, admin, api)
npm run lint           # ESLint + design-token SCSS hygiene check
npm test               # Crypto/API E2E/Contract tests + Mobile & Admin unit tests
npm run build:api      # Production CommonJS bundle -> dist/apps/api/main.cjs
npm run build:mobile   # Mobile production build -> dist/apps/mobile
npm run build:admin    # Admin Web production build -> dist/apps/admin/browser
npm run api:openapi    # Export OpenAPI 3.0 spec -> apps/api/openapi.json
```

---

## Dual-Supabase Primary + Backup Setup (Phase 9 Runbook)

All database access is server-side inside `apps/api`; clients never receive Supabase keys or talk to Postgres directly. Every table enforces `ENABLE` + `FORCE ROW LEVEL SECURITY` with zero client policies.

1. Set `DATABASE_URL_PRIMARY` and `DATABASE_URL_BACKUP` in `.env` (keep `.env` gitignored).
2. Apply schema migrations (cleanly replaces conflicting prototype tables if present) and seed:
   ```powershell
   npm run db:migrate
   npm run db:seed
   ```
3. Sync data from Primary -> Backup:
   ```powershell
   npm run db:replicate
   ```
4. Failover: Set `ACTIVE_DB=backup` in `.env` and restart the API (or enable `DB_AUTO_FAILOVER=true`) and monitor `GET /v1/health`.

---

## OLAP Data Warehouse & ETL Pipeline (Backup Supabase `dw` Schema)

Operational traffic stays on `public.*` with real-time Primary → Backup HA failover, while analytics queries read pre-aggregated materialized views from the isolated `dw.*` star schema (`DW_TARGET=backup`):

1. Apply Data Warehouse schema and materialized views:
   ```powershell
   npm run dw:migrate
   ```
2. Run the idempotent ETL job (loads last `ETL_RELOAD_DAYS=14` days incrementally, or pass `--full` / `--dry-run`):
   ```powershell
   npm run etl:run
   ```
3. Weekly automation: GitHub Actions workflow [.github/workflows/nightly-etl.yml](.github/workflows/nightly-etl.yml) (or host cron [infra/cron/vits-etl](infra/cron/vits-etl)) runs every **Monday at 12:00 AM `Asia/Manila`**. Admin Portal (`OLAP Analytics`) queries `/v1/admin/analytics/*` and displays ETL freshness status.

---

## Android Release Build & Signing

Never commit `.jks` / `.keystore` files or passwords into Git.

1. Generate a release keystore locally (one time):
   ```powershell
   keytool -genkey -v -keystore vits-release.keystore -alias vits-key -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Build web assets, sync Capacitor, and assemble a signed APK with environment variables:
   ```powershell
   $env:VITS_KEYSTORE_PATH="C:\secure\vits-release.keystore"
   $env:VITS_KEY_ALIAS="vits-key"
   $env:VITS_KEYSTORE_PASSWORD="<store-pass>"
   $env:VITS_KEY_PASSWORD="<key-pass>"

   npm run build:mobile
   npm run cap:sync
   cd apps\mobile\android
   .\gradlew assembleRelease
   ```
   Signed APK output: `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`.

---

## Vercel Deployment (Admin Web + API) & Android APK Wiring

Vercel can host **both** the Admin Angular Web Portal (`/`) and the NestJS API (`/v1/*` via `api/index.mjs` + `vercel.json`), backed by Primary Supabase (database) and Backup Supabase (automatic failover + OLAP warehouse):

1. Import this repository in Vercel (`vercel.json` automatically runs `pnpm run build:vercel`, serves `dist/apps/admin/browser`, and routes `/v1/*` to `api/index.mjs`).
2. Add these **Environment Variables** in Vercel Project Settings (values from your local `.env`, rotated before public launch):
   - `NODE_ENV=production`
   - `LIBRARY_TIMEZONE=Asia/Manila`
   - `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`
   - `TRUST_KEY_KID`, `TRUST_PRIVATE_KEY_B64`, `TRUST_PUBLIC_KEY_B64`
   - `DATABASE_URL_PRIMARY` (Supabase Primary IPv4 Session Pooler URI)
   - `DATABASE_URL_BACKUP` (Supabase Backup IPv4 Session Pooler URI)
   - `ACTIVE_DB=primary`, `DB_AUTO_FAILOVER=true`, `DW_TARGET=backup`
   - `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_STORAGE_BUCKET=vits-private`
   - `CORS_ORIGIN=https://<your-project>.vercel.app,https://localhost,capacitor://localhost`
3. Point the Android APK to your deployed Vercel URL, rebuild, and sync Capacitor:
   ```powershell
   pnpm mobile:set-api https://<your-project>.vercel.app
   pnpm build:mobile
   pnpm cap:sync
   ```
   Then build your signed release APK in `apps/mobile/android` (`.\gradlew assembleRelease`).

---

## Nginx Production Gateway Deployment

Deploy `dist/apps/admin/browser` to `/var/www/vits-admin`, run `node dist/apps/api/main.cjs` behind PM2/systemd on `127.0.0.1:3000`, and install [infra/nginx/vits.conf](infra/nginx/vits.conf) with valid TLS certificates (`CORS_ORIGIN=https://vits.university.edu`).

---

## Security Summary & Known Gaps

- **Security Controls Active:** `argon2id` password hashing, JWT + single-flight refresh rotation with family-wide reuse revocation, bidirectional `X-Client-Id` enforcement, Ed25519 offline QR dual-signatures with `(student_id, qr_nonce)` dedupe, `helmet()`, route rate-limiting (`/v1/auth/login`, `/v1/auth/refresh`, `/v1`), MIME/5 MB upload checks, and Deny-All RLS SQL schema.
- **Known Gaps / Pending Cutover:**
  1. **Live Supabase Postgres Cutover (Phase 9 on hold):** `DATABASE_URL_PRIMARY` / `DATABASE_URL_BACKUP` await Postgres connection strings in `.env`; runtime controllers default to in-memory seed until cutover.
  2. **Native Android Hardware Checks:** Physical-device camera ML Kit scanning, native SQLCipher encryption, and Gradle signed `.apk` compilation require Android SDK/JDK tooling.
  3. **Licensed Fonts & Live FCM:** Place owner-supplied `Knockout Welterweight` & `Marjari` `.woff2` files in `libs/shared-ui/assets/fonts/`, `google-services.json` in `apps/mobile/android/app/`, and `FCM_SERVER_KEY` in `.env` for device push delivery.
