# Production architecture

Decision (2026-12-18): no n8n. The automation engine is built into the product, and the code lives in George's GitHub. GitHub hosts the code; a deployment host runs the live app and worker.

```text
Dashboard (web app)  ->  job queue  ->  automation engine (worker)  ->  YouTube
        ^                                      |
        +---------- stage status, costs, errors-+
```

## Components

- **Web app:** Next.js + TypeScript — dashboard screens from the V1 demo (overview/MRR, clients, pipeline, approvals, plans, settings), API routes, auth (George first, client logins later, role-based).
- **Database:** Postgres — clients, channels, videos/jobs, approvals, usage and per-stage costs. The engine job object in `src/engine/job.mjs` is the shape to persist.
- **Queue + worker:** background worker running one stage at a time with retries and logs, so long renders never block the dashboard. `src/engine/runner.mjs` is the demo-mode loop; production persists after every transition.
- **Storage:** object storage for scripts, audio, images, clips, renders, thumbnails. Media never goes in git.
- **Rendering:** FFmpeg pipeline (captions, music, pacing, final render).
- **AI providers (modular, swappable by cost/quality):** LLM for ideas/scripts/SEO, text-to-speech for voiceover, image generation, optional video generation, keyword/caption research. Each implements the provider shape in `src/engine/providers.mjs`: `async (job) => ({ output, costUsd })`.
- **YouTube:** YouTube Data API with each client's OAuth consent for upload/schedule. Never a client's password.
- **Billing:** Stripe subscriptions — Launch $250 / Growth $500 / Scale $1,000, founding $350 (first 3, 3 months, setup waived), $250 setup otherwise.
- **Secrets:** environment variables / secure vault only. See `.env.example` for names.

## Build order

1. ✅ **Repo + dashboard + database** — public GitHub repo; Next.js dashboard (overview/MRR, clients, pipeline, approvals, plans, settings), admin login, Postgres schema + repository layer with labeled demo fallback when `DATABASE_URL` is unset.
2. **Engine core in production** — queue, worker, stage machine (this code), logs/retries, demo mode with mock providers. The `jobs` table already exists for the worker to claim.
3. **Real providers** — LLM + TTS + images first, video generation next, FFmpeg render.
4. **YouTube OAuth + upload/schedule.**
5. **Stripe billing + client logins.**
6. **Deploy** — web app + worker + database + storage, auto-deploying from GitHub.

## Decisions still needed from George

- Video format/length the engine produces (long-form minutes and/or Shorts) — this drives provider choice and cost per video.
- Monthly tool/API budget per video (working guardrail: direct cost under ~$20/video; see `estimateMargin`).
- Provider accounts/API keys when we reach step 3 (entered securely, never in chat or GitHub).
- Deployment host, Stripe account, Google Cloud project for the YouTube API when we reach steps 4–6.

## Honest limits

- The engine depends on paid AI providers and YouTube API rules/quotas; it does not guarantee views or subscribers.
- Uploads follow YouTube policy and AI-disclosure rules.
