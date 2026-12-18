# YouTube Automation SaaS

Full-stack YouTube automation product for creators: a production dashboard plus a built-in automation engine (no n8n) that moves each video from idea to published, with approval gates, quotas, retries, and per-video cost tracking.

> **Status: dashboard + database milestone.** The Next.js dashboard, admin login, Postgres schema/data layer, clients, 8-stage pipeline, approvals, and plans/revenue are built. The background worker, real AI providers, YouTube OAuth upload, and Stripe billing are the next milestones in [`docs/architecture.md`](docs/architecture.md). Nothing here calls a paid API or publishes a video yet, and the Settings screen marks those integrations honestly as not connected.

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

If `ADMIN_PASSWORD`/`AUTH_SECRET` are missing in production, the login page shows a setup notice and the dashboard stays locked. Provider, YouTube, and Stripe variables in `.env.example` are for later milestones.

## Deploy

Deploy the Next.js app to any Node host connected to this GitHub repo (for example Vercel, Railway, Render, or Fly.io), provision Postgres, set the environment variables above in the host's settings, and run `npm run db:migrate` once against the production database. GitHub hosts the code; the deployment host runs the live app (and later, the worker).

## The 8-stage pipeline

`idea → script → voiceover → images → video → editing → keywords_captions → published`

- Approving a script in the dashboard advances the video to voiceover.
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
components/Dashboard.js    Dashboard UI: overview, clients, pipeline, approvals, plans, settings
lib/domain.js              Plans, stages, pricing, MRR/quota calculations
lib/db.js                  Repository layer: Postgres, or labeled demo data without DATABASE_URL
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
