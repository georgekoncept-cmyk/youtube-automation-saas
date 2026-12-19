# Production architecture

Decision (2026-12-18): no n8n. The automation engine is built into the product, and the code lives in George's GitHub. GitHub hosts the code; a deployment host runs the live app and worker.

```text
Dashboard (web app)  ->  job queue  ->  automation engine (worker)  ->  YouTube
        ^                                      |
        +---------- stage status, costs, errors-+
```

## Components

- **Web app:** Next.js + TypeScript — dashboard screens from the V1 demo (overview/MRR, clients, pipeline, approvals, plans, settings), API routes, auth (admin password for George; invite-only creator logins at `/portal`, separate session cookie, every portal query scoped by session clientId).
- **Database:** Postgres — clients, channels, videos/jobs, approvals, usage and per-stage costs. The engine job object in `src/engine/job.mjs` is the shape to persist.
- **Queue + worker:** ✅ built. The Postgres `jobs` table is the queue (no Redis — free-tier safe). `lib/worker.js` claims queued jobs atomically (`FOR UPDATE SKIP LOCKED`), runs one stage per job per pass, persists every transition to `jobs`/`videos`/`activity`, pauses at the script approval gate, retries failures up to 3 attempts, and requeues stale `running` jobs. Triggers: dashboard "Run engine now" (`POST /api/worker/run`, admin auth), daily Vercel Cron (`GET /api/cron/worker`, `CRON_SECRET`), or `npm run worker` on a long-running host. Providers are mock ($0, labeled) until the real-provider milestone; the mock publish uploads nothing.
- **Storage:** object storage for scripts, audio, images, clips, renders, thumbnails. Media never goes in git.
- **Rendering:** FFmpeg pipeline (captions, music, pacing, final render).
- **AI providers (modular, swappable by cost/quality):** LLM for ideas/scripts/SEO, text-to-speech for voiceover, image generation, optional video generation, keyword/caption research. Each implements the provider shape in `src/engine/providers.mjs`: `async (job) => ({ output, costUsd })`.
- **YouTube:** YouTube Data API with each client's OAuth consent for upload/schedule. Never a client's password.
- **Billing:** ✅ built (pay-first self-serve). Public landing `/`, signup `/signup` creates `pending_payment` client, Stripe Checkout via REST (`lib/billing.js`, no SDK), activation only via signature-verified idempotent webhook (`payment_events`), past_due grace, cancel-at-period-end, billing portal endpoint, founding Growth $350 for 3 months via 30% coupon then $500, atomic founding reservation, worker gating on subscription + quota. Degrades honestly when Stripe keys are unset.
- **Secrets:** environment variables / secure vault only. See `.env.example` for names.

## Build order

1. ✅ **Repo + dashboard + database** — public GitHub repo; Next.js dashboard (overview/MRR, clients, pipeline, approvals, plans, settings), admin login, Postgres schema + repository layer with labeled demo fallback when `DATABASE_URL` is unset.
2. ✅ **Worker queue + job runner** — Postgres-backed queue, atomic claims, approval pause/resume, retries, activity log, dashboard trigger + daily cron + standalone worker script, demo-mode parity, mock providers.
3. **Real providers** — LLM + TTS + images first, video generation next, FFmpeg render. (Next milestone.)
4. **YouTube OAuth + upload/schedule.**
5. ✅ **Self-serve signup + Stripe billing** — public landing/pricing, pay-first checkout, webhook activation, portal/worker gating.
6. ✅ **Client logins / creator portal** — invite links (hashed token, 7-day, single-use), scrypt passwords, scoped creator dashboard (overview, videos, approvals, schedule, plan, settings). Stripe billing still to come.
6. ✅ **Deploy** — Vercel (app + daily cron) + Supabase Postgres, auto-deploying from GitHub, free tiers.

## Decisions still needed from George

- Video format/length the engine produces (long-form minutes and/or Shorts) — this drives provider choice and cost per video.
- Monthly tool/API budget per video (working guardrail: direct cost under ~$20/video; see `estimateMargin`).
- Provider accounts/API keys when we reach step 3 (entered securely, never in chat or GitHub).
- Deployment host, Stripe account, Google Cloud project for the YouTube API when we reach steps 4–6.

## Honest limits

- The engine depends on paid AI providers and YouTube API rules/quotas; it does not guarantee views or subscribers.
- Uploads follow YouTube policy and AI-disclosure rules.
