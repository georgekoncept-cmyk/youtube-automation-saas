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
- **Queue + worker:** ✅ built. The Postgres `jobs` table is the queue (no Redis — free-tier safe). `lib/worker.js` claims queued jobs atomically (`FOR UPDATE SKIP LOCKED`), runs one stage per job per pass, persists every transition to `jobs`/`videos`/`activity`, pauses at the script approval gate, retries failures up to 3 attempts, and requeues stale `running` jobs. Triggers: dashboard "Run engine now" (`POST /api/worker/run`, admin auth), daily Vercel Cron (`GET /api/cron/worker`, `CRON_SECRET`), or `npm run worker` on a long-running host. Idea/script/voiceover/keywords providers are real Gemini when `GEMINI_API_KEY` is set (labeled mock otherwise). Images use free Pexels stock photos by default (`PEXELS_API_KEY`, `IMAGE_PROVIDER=auto`): scene breakdown + Gemini text-model prompts/stock queries, per-scene Pexels search in the format orientation (16:9 landscape / 9:16 portrait), best-unused-photo selection, capped download into the private media bucket, photographer attribution stored + shown, served via authenticated `/api/media/[videoId]/image/[index]`; per-scene misses broaden the query then fall back to a labeled mock placeholder. Gemini image generation (`gemini-3.1-flash-lite-image`, paid tier only — no free tier, quota 0) is available via `IMAGE_PROVIDER=gemini`, with quota-0 falling back to Pexels/mock. Video/editing/publish stay mock and the mock publish uploads nothing.
- **Storage:** object storage for scripts, audio, images, clips, renders, thumbnails. Media never goes in git.
- **Rendering:** FFmpeg pipeline (captions, music, pacing, final render).
- **AI providers (modular, swappable by cost/quality):** ✅ ideas/scripts/keywords are real: `lib/ai.js` calls Google Gemini (`generateContent` REST, `GEMINI_API_KEY` free tier via AI Studio, `GEMINI_MODEL` default `gemini-3.8-flash`) with niche/voice/topics-to-avoid context, per-format prompts and output-token caps (long 8–12 min ~1200–1600 words; Short 45–60 sec ~130–160 words, hook in 3s), JSON parsing, token/cost recording ($0 on free tier), sanitized errors, and a clearly labeled mock fallback when no key is set. Videos carry `format` plus idea/script content columns; approvals (admin + portal) show the real script; request-changes requeues regeneration with the creator note (cap 3). Keywords stage builds the SEO package (title ≤100 chars, description with chapters, 15–25 tags ≤500 chars total, pinned comment, thumbnail texts) plus deterministic SRT captions from the script (~150 wpm long / ~160 wpm Shorts). Voiceover is real Gemini TTS (`lib/voiceover.js`: `gemini-3.8-flash-lite-tts` default, per-client prebuilt voice, sentence chunking, WAV concat, private Supabase Storage via `lib/media-storage.js`, authenticated `/api/media/[videoId]/audio`, DB base64 fallback ≤4 MB). Still mock: image/video generation, editing, publish. Each implements the provider shape `async (job) => ({ output, costUsd })`.
- **YouTube:** YouTube Data API with each client's OAuth consent for upload/schedule. Never a client's password.
- **Billing + onboarding:** ✅ built (self-serve). Public landing `/` shows only Get started + Creator login (no admin button/link anywhere public; admin is direct-URL `/admin` only). Signup `/signup` creates a `pending_payment`, email-unverified client and emails a 6-digit confirmation code (Brevo REST primary, Resend fallback, `lib/email-verification.js`; HMAC-hashed, 10-min expiry, 5 attempts, 60s resend cooldown). Unverified creators see only `/verify-email` — no dashboard data. After confirming, they get the full dashboard in **preview**: every view/feature visible with real data, actions disabled, mutations 403 `subscription_required`, worker gated. Subscribe (Polar checkout via REST, `lib/billing.js`, no SDK; merchant of record for USD worldwide from Nigeria, Stripe dormant fallback only) starts from the preview banner; activation only via signature-verified idempotent webhook (`payment_events`), past_due grace keeps full use, cancel-at-period-end, billing portal endpoint, founding Growth $350 for 3 months via 30% repeating discount then $500; $250 setup folded into first-month product with scheduled next-period switch to regular price (Polar checkout products are options, not bundles); catalog auto-created and cached in settings, atomic founding reservation, worker gating on verified email + subscription + quota. Pre-feature clients are backfilled as email-verified by the migration (only on first column add); invite acceptance also verifies. Degrades honestly when Polar/email-provider keys are unset (demo mode shows the code on screen, clearly labeled; production never exposes it).
- **Secrets:** environment variables / secure vault only. See `.env.example` for names.

## Build order

1. ✅ **Repo + dashboard + database** — public GitHub repo; Next.js dashboard (overview/MRR, clients, pipeline, approvals, plans, settings), admin login, Postgres schema + repository layer with labeled demo fallback when `DATABASE_URL` is unset.
2. ✅ **Worker queue + job runner** — Postgres-backed queue, atomic claims, approval pause/resume, retries, activity log, dashboard trigger + daily cron + standalone worker script, demo-mode parity, mock providers.
3. **Real providers** — LLM + TTS + images first, video generation next, FFmpeg render. (Next milestone.)
4. **YouTube OAuth + upload/schedule.**
5. ✅ **Self-serve signup + email confirmation + preview + Polar billing** — public landing/pricing (no public admin link), 6-digit email code, preview dashboard, subscribe-from-preview checkout, webhook activation, portal/worker gating.
6. ✅ **Client logins / creator portal** — invite links (hashed token, 7-day, single-use), scrypt passwords, scoped creator dashboard (overview, videos, approvals, schedule, plan, settings). Polar billing wired (see above).
6. ✅ **Deploy** — Vercel (app + daily cron) + Supabase Postgres, auto-deploying from GitHub, free tiers.

## Decisions still needed from George

- ~~Video format/length~~ — decided 2026-12-19: both long-form (8–12 min) and Shorts (45–60 sec); script AI built on Gemini free tier. Voiceover provider chosen: Gemini TTS free tier. Remaining: image/editing provider choice and cost per video.
- Monthly tool/API budget per video (working guardrail: direct cost under ~$20/video; see `estimateMargin`).
- Provider accounts/API keys when we reach step 3 (entered securely, never in chat or GitHub).
- Deployment host, Polar account (production organization + Nigeria payout setup), Google Cloud project for the YouTube API when we reach steps 4–6.

## Honest limits

- The engine depends on paid AI providers and YouTube API rules/quotas; it does not guarantee views or subscribers.
- Uploads follow YouTube policy and AI-disclosure rules.
