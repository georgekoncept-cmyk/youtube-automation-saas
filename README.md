# YouTube Automation SaaS

Full-stack YouTube automation product for creators: a production dashboard plus a built-in automation engine (no n8n) that moves each video from idea to published, with approval gates, quotas, retries, and per-video cost tracking.

> **Status: admin dashboard + creator portal + database + worker queue.** The Next.js dashboard, admin login, Postgres/Supabase data layer, and the built-in worker queue are built and deployed (Vercel + Supabase, free tiers). The worker claims jobs from the Postgres `jobs` table — no Redis or paid queue — runs one stage per video per pass with **mock providers ($0, clearly labeled)**, pauses at the script approval gate, retries failures up to 3 attempts, and logs every transition to `activity`. Creators get their own login and dashboard at `/portal` (invite-only, scoped to their channel). Real AI providers, YouTube OAuth upload, and Stripe billing are the next milestones in [`docs/architecture.md`](docs/architecture.md). Nothing here calls a paid API or uploads a video yet.

## Run locally (demo mode, no setup)

Requires Node.js 20+.

```bash
npm install
npm run dev
```

Open http://localhost:3000 and choose **Enter demo dashboard**. Without `DATABASE_URL`, the app uses clearly labeled in-memory demo data (sample clients/revenue) that resets on restart.

## Run with Postgres (real records)

```bash
cp .env.example .env.local   # fill in the values below, never commit them
npm install
npm run db:migrate           # applies db/schema.sql
npm run dev                  # or: npm run build && npm start
```

Required environment variables in production:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Unset = labeled demo data. |
| `ADMIN_PASSWORD` | Admin login password. |
| `AUTH_SECRET` | Long random secret used to sign the session cookie. |
| `APP_URL` | Public URL of the deployed app. |
| `CRON_SECRET` | Optional but recommended: protects `/api/cron/worker` so only Vercel Cron (or the logged-in admin) can trigger the engine. |

If `ADMIN_PASSWORD`/`AUTH_SECRET` are missing in production, the login page shows a setup notice and the dashboard stays locked. Provider, YouTube, and Stripe variables in `.env.example` are for later milestones.

## Deploy

Deploy the Next.js app to Vercel connected to this GitHub repo, connect Supabase Postgres, set the environment variables above in Vercel, and run the schema once (the app also auto-creates tables on first run if the database is empty). GitHub hosts the code; Vercel runs the live app and the cron trigger; Supabase holds the data and the job queue.

## The worker queue (how the engine runs)

The Postgres `jobs` table **is** the queue — no Redis, nothing paid. Three ways to run a pass (each pass advances every queued video by one stage; script completion pauses for approval):

1. **Dashboard button** — Overview → **Run engine now** (the everyday trigger on free tiers).
2. **Vercel Cron** — `vercel.json` schedules `/api/cron/worker` daily (14:00 UTC). The free Hobby plan only allows daily cron, so this is a safety sweep, not the main driver. Set `CRON_SECRET` in Vercel env to protect it.
3. **Standalone worker** — `npm run worker` (loop) or `npm run worker -- --once` on any long-running host, against `DATABASE_URL`.

Claims are atomic (`FOR UPDATE SKIP LOCKED`), so overlapping triggers never double-run a job. Stale `running` jobs are requeued after 15 minutes. Failed stages retry up to 3 attempts, then land as `failed` with `last_error` kept. Providers are mock for now: outputs are labeled mock, cost is $0, and the mock "published" stage uploads nothing.

## Creator portal (the creators' end)

Admin and creators are separate logins with separate session cookies; a
creator session can never call admin APIs and vice versa. Every portal
query is scoped server-side by the session's client id — creators only
ever see their own channel, videos, approvals, schedule, plan, and
settings.

**Inviting a creator (George's flow):**

1. In the admin dashboard, add the client with their email (Clients tab).
2. Click **Invite creator** on their card. An invite link is shown once —
   copy it and send it to the creator yourself (email/WhatsApp). Only a
   hash of the token is stored; it expires in 7 days and works once.
3. The creator opens `/portal/invite/<token>`, sets a password (scrypt
   hashed, never stored plain), and lands in their dashboard at `/portal`.
4. Later visits: `/portal/login` with email + password. **Reset invite**
   in admin issues a fresh link and clears the old password.

Creator views: Overview (quota, in production, approvals, upcoming),
My videos (8-stage pipeline + job status), Approvals (approve sends the
script to voiceover and resumes the worker job; request changes with a
note), Schedule/Published, Plan (price/quota/founding; billing honestly
marked not connected), Settings (channel name/URL, niche, voice/style,
topics to avoid, approval mode; YouTube connect and billing marked not
connected yet).

**Local demo creator login** (demo mode only, no `DATABASE_URL`):
`maya@demo.local` / `demo-creator` at `/portal/login`. These credentials
exist only in the in-memory demo seed and never work against a real
database.

## The 8-stage pipeline

`idea → script → voiceover → images → video → editing → keywords_captions → published`

- Approving a script in the dashboard advances the video to voiceover and requeues its job.
- A failed stage retries up to a limit, then surfaces as `failed` with the error kept on the job — never silently dropped.
- Plan quotas cap how many videos a client can start each month.
- Every stage can record its cost, so margin per video is visible before pricing promises are made.

## Plans (approved pricing)

| Plan | Price | Videos/month |
| --- | ---: | ---: |
| Launch | $250/mo | 4 |
| Growth | $500/mo | 8 |
| Scale | $1,000/mo | 16 |
| Founding (first 3 clients) | $350/mo for 3 months, setup waived | per chosen plan |

Standard setup fee: $250. Founding is a pricing overlay, not a separate quota.

## Tests

```bash
npm test
npm run build
```

## Layout

```text
app/                       Next.js pages (dashboard, login) and API routes
components/Dashboard.js    Admin UI: overview, clients (+ creator invites), pipeline, approvals, plans, settings
components/Portal.js       Creator UI: overview, my videos, approvals, schedule, plan, settings
lib/portal-auth.js         Creator passwords (scrypt), invite tokens (hashed, 7-day, single-use), client sessions
lib/domain.js              Plans, stages, pricing, MRR/quota calculations
lib/db.js                  Repository layer: Postgres, or labeled demo data without DATABASE_URL
lib/worker.js              Job queue worker: atomic claims, one stage/pass, approval pause, retries
scripts/worker.mjs         Standalone worker loop (npm run worker)
vercel.json                Daily Vercel Cron -> /api/cron/worker (Hobby free limit)
lib/auth.js                Admin password check + signed session cookie
db/schema.sql              Postgres schema (clients, videos, jobs, activity, settings, admin users)
scripts/migrate.mjs        Applies db/schema.sql using DATABASE_URL
src/engine/                Engine core: stages, job state machine, providers, runner, economics
test/engine.test.mjs       Node test suite for the engine core
docs/architecture.md       Production architecture and build order
.env.example               Environment variable names only — never commit real keys
```

## Safety rules baked in

- API keys live in environment variables / secure vault only, never in GitHub.
- Client YouTube access uses OAuth consent, never a client's password.
- No view or subscriber guarantees anywhere in the product copy.
- Uploads follow YouTube policy and AI-disclosure rules.
