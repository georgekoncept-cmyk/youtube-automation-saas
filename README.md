# YouTube Automation SaaS

Full-stack YouTube automation product for creators: a production dashboard plus a built-in automation engine (no n8n) that moves each video from idea to published, with hands-off generation (optional creator script review), quotas, retries, and per-video cost tracking.

> **Status: self-serve signup with email confirmation + preview dashboard + Polar subscribe + admin + creator portal + database + worker queue + real AI idea/script/voiceover generation (Gemini).** The Next.js dashboard, admin login, Postgres/Supabase data layer, and the built-in worker queue are built and deployed (Vercel + Supabase, free tiers). The worker claims jobs from the Postgres `jobs` table — no Redis or paid queue — advances each video through multiple stages per pass within a time budget — **idea, script, and voiceover stages call real Gemini AI when `GEMINI_API_KEY` is set (free tier), and a clearly labeled mock otherwise; later stages stay mock for now** — never pauses for approval by default (creators may opt in to script review in portal Settings), retries failures up to 3 attempts (transient Gemini 503/429/timeout errors instead fall back to `gemini-3.5-flash-lite` in-pass, then requeue with 1/5/15-minute backoff without consuming attempts, cap 8), and logs every transition to `activity`. Creators find the public landing page at `/` (only **Get started** and **Creator login** are shown — there is no admin button or link anywhere public; the admin dashboard is reachable only by its direct URL `/admin`), sign up at `/signup`, confirm their email with a 6-digit code, explore their full dashboard at `/portal` in preview, and subscribe via Polar checkout (merchant of record — USD worldwide, tax handled; Stripe is unavailable in Nigeria) and production unlocks **automatically** on the Polar webhook (`subscription.active` / `order.paid`) — the admin never grants access or approves videos; they appear in the admin dashboard automatically. Invite links remain as a secondary door. Image/video providers and YouTube OAuth upload are the next milestones in [`docs/architecture.md`](docs/architecture.md). Nothing uploads a video yet.

## Run locally (demo mode, no setup)

Requires Node.js 20+.

```bash
npm install
npm run dev
```

Open http://localhost:3000 for the public landing page, or go directly to http://localhost:3000/admin (redirects to the unlisted login page) and choose **Enter demo dashboard**. Demo signup at `/signup` shows the 6-digit confirmation code on the verify screen (demo only — production emails it and never displays it), then opens the preview dashboard where the clearly-labeled **Simulate payment (demo only)** button unlocks full use — that button refuses to run against a real database. Without `DATABASE_URL`, the app uses clearly labeled in-memory demo data (sample clients/revenue) that resets on restart.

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
| `POLAR_ACCESS_TOKEN` | Polar organization access token for checkout/customer portal. Unset = signup, email confirmation, and preview work; checkout reports payments not connected and accounts stay `pending_payment` in preview. |
| `POLAR_ENVIRONMENT` | `sandbox` for testing (sandbox.polar.sh) or `production` (default) for real payments. Tokens are environment-specific. |
| `BREVO_API_KEY` | Brevo API key for emailing 6-digit confirmation codes (primary provider, free tier 300/day). Unset (and no Resend fallback) = signup works but no code can be sent; the confirmation page honestly says email sending is not connected yet and the code is never shown in the UI. |
| `EMAIL_FROM_EMAIL` | Verified sender address for confirmation emails (e.g. George's Gmail, verified as a single sender in Brevo). Required for Brevo sending. |
| `EMAIL_FROM_NAME` | Sender display name. Defaults to `Studio`. |
| `RESEND_API_KEY` / `EMAIL_FROM` | Optional Resend fallback, used only when `BREVO_API_KEY` is unset. `EMAIL_FROM="Name <email>"` is also parsed for the sender when the split vars are unset. |
| `POLAR_WEBHOOK_SECRET` | Signing secret for `POST /api/billing/webhook` — the only path that activates a subscription. |
| `CRON_SECRET` | Optional but recommended: protects `/api/cron/worker` so only Vercel Cron (or the logged-in admin) can trigger the engine. |
| `GEMINI_API_KEY` | Google Gemini API key (free from Google AI Studio) for real idea + script + voiceover (TTS) generation, long-form and Shorts. Unset = those stages run a clearly labeled mock. |
| `GEMINI_MODEL` | Optional model override. Defaults to `gemini-3.8-flash`. |
| `GEMINI_FALLBACK_MODEL` | Transient-failure (503 high demand / 429 / timeout) fallback text model. Defaults to `gemini-3.5-flash-lite` (no 3.8 flash-lite text model exists); `off` disables. TTS fallback `GEMINI_TTS_FALLBACK_MODEL` defaults to `gemini-3.8-flash-tts`. |
| `GEMINI_TTS_MODEL` | Optional voiceover model override. Defaults to `gemini-3.8-flash-lite-tts` (free tier); `gemini-3.8-flash-tts` is the higher-fidelity option. |
| `PEXELS_API_KEY` | Free Pexels API key (pexels.com/api) for real stock scene photos. Default images provider when set — Gemini image models have no free tier. Free limits 200 searches/hour, 20,000/month. Unset = Gemini generation attempt (paid tier) or labeled mock placeholders. |
| `IMAGE_PROVIDER` | Optional scene-images provider: `auto` (default; Pexels first when its key is set), `pexels`, `gemini` (paid-tier generation; quota-0 falls back to Pexels/mock), or `mock`. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role secret (Supabase → Settings → API) so voiceover audio can be stored in a private Storage bucket. Vercel only — never chat/GitHub/browser. Unset = small voiceovers (Shorts) fall back to the database; long-form voiceover fails honestly until set. |
| `SUPABASE_URL` | Supabase project URL (`https://<project-ref>.supabase.co`). Usually derived automatically from `POSTGRES_URL`; set it explicitly if Settings → Media storage says not configured. |
| `SUPABASE_MEDIA_BUCKET` | Optional private bucket name for media. Defaults to `media` (auto-created private on first upload). |
| `FFMPEG_PATH` / `RENDER_RUNTIME` / `RENDER_TIMEOUT_MS` / `RENDER_CROSSFADE` | Optional editing-stage overrides. FFmpeg is bundled (`ffmpeg-static`); Shorts render in-serverless, long-form queues for `npm run worker`. `RENDER_CROSSFADE=0` disables scene crossfades. |

If `ADMIN_PASSWORD`/`AUTH_SECRET` are missing in production, the login page shows a setup notice and the dashboard stays locked. Provider and YouTube variables in `.env.example` are for later milestones.

## Deploy

Deploy the Next.js app to Vercel connected to this GitHub repo, connect Supabase Postgres, set the environment variables above in Vercel, and run the schema once (the app also auto-creates tables on first run if the database is empty). GitHub hosts the code; Vercel runs the live app and the cron trigger; Supabase holds the data and the job queue.

## Self-serve signup, email confirmation, preview, then subscribe

The public front door is `/` (landing + pricing) and shows only
**Get started** and **Creator login** — no admin button or link exists
on any public page. The admin dashboard is unlisted: George opens
`/admin` directly (it redirects to `/login` when signed out).

1. **Sign up** at `/signup?plan=launch|growth|scale`. This creates a
   `pending_payment`, email-unverified client immediately — visible in
   admin (badged "Email unverified"), excluded from MRR, worker gated.
   Checkout does **not** start yet.
2. **Confirm email.** The system emails a 6-digit code (Brevo; only an
   HMAC hash is stored, 10-minute expiry, max 5 wrong attempts, resend
   with a 60-second cooldown and hourly cap). Until the code is entered
   at `/verify-email`, the creator sees only that screen — no dashboard
   data. Logging in unverified returns them to the same screen.
   Clients that existed before this feature were backfilled as verified
   by the database migration, and accepting an invite link also counts
   as verified, so nobody pre-existing is locked out.
3. **Preview dashboard.** Once verified, the creator sees their full
   dashboard — Overview, My videos, Approvals, Schedule, Plan,
   Settings — with their real channel/plan data and empty states.
   Every feature is visible, but actions (approve, request changes,
   save settings, connect YouTube) are disabled with "Subscribe to
   unlock" prompts, and the server rejects mutations with
   `403 subscription_required`. A prominent banner shows the plan price
   and a **Subscribe** button. Past-due clients inside the 7-day grace
   period keep full use with an update-card banner; past grace or
   cancelled/expired drops back to preview.
4. **Subscribe.** The banner starts Polar checkout in USD (Polar is
   the merchant of record: it charges clients worldwide and handles
   sales tax/VAT). Polar checkout products are options, not bundles,
   so the one-time $250 setup fee is folded into a first-month product
   (plan + setup); on activation the app schedules the regular plan
   price from month 2 with no proration charge. Founding Growth is
   $350/mo for 3 months via a 30%-off repeating discount on the $500
   price, setup waived, then $500/mo automatically. Full access
   unlocks **only** when the signature-verified webhook
   (`subscription.active` / `order.paid`) confirms payment — never
   from the browser redirect. Founding spots (3, Growth only) are
   reserved atomically for 30 minutes so they cannot be oversold.
   Products and the founding discount are auto-created in Polar by the
   app on first checkout and cached in the settings table.

**George's Brevo setup (one time, free tier — 300 emails/day):**

Brevo is used because it lets you verify a **single sender address**
(your Gmail) with no domain, so confirmation codes can be emailed to
any creator right away.

1. Create a free account at brevo.com.
2. Verify your sender: Brevo → Settings → Senders (Senders & IPs) →
   add your email address as a sender → Brevo emails you a
   confirmation link → click it. The address must show as verified.
3. Create an API key: Brevo → SMTP & API → API Keys → generate a key.
4. In Vercel → project → Settings → Environment Variables (Production),
   add `BREVO_API_KEY` (the key from step 3) and `EMAIL_FROM_EMAIL`
   (your verified sender address from step 2), optionally
   `EMAIL_FROM_NAME` (display name, defaults to `Studio`), then
   redeploy. Never put the key in chat or GitHub.
5. Test: sign up on the live site using a **different** email address
   than your sender — the 6-digit code should arrive there, proving
   codes can reach any creator. Enter it and the preview dashboard
   opens.

**If a code email fails** ("The confirmation email could not be
sent"), open admin → Settings → **Email sending**: it shows the
provider, sender, last send result, and Brevo's exact error (also in
Vercel logs as `[email] verification send failed`). Use **Send test
email** there (recipient prefilled with your sender address) to get an
immediate sent/failed result with Brevo's exact rejection reason,
without waiting on a signup/resend (resends inside the 60-second
cooldown never reach Brevo, so they record no attempt). If the test
says sent but nothing arrives, check spam/promotions and Brevo →
Transactional → Logs. Common causes: sender not verified in Brevo,
`EMAIL_FROM_EMAIL` not matching the verified sender, or an SMTP key
pasted instead of a transactional API key (`xkeysib-…`). Creators
only ever see the generic message.

Later, when you own a domain, authenticate it in Brevo (DKIM/SPF DNS
records) and switch `EMAIL_FROM_EMAIL` to an address on it for better
deliverability and a more professional sender. Resend remains wired
as a fallback only if `BREVO_API_KEY` is unset.

Until `BREVO_API_KEY` + `EMAIL_FROM_EMAIL` are set, signup still works
and the confirmation page honestly says email sending is not
connected yet (contact support) — the code is never displayed in the
UI, API, or logs outside demo mode.

**George's Polar setup (one time):**

Polar replaces Stripe (unavailable in Nigeria). Clients worldwide pay
in USD; Polar is the merchant of record, handles sales tax/VAT, and
pays out to George in Nigeria. You do **not** need to create products
by hand — the app auto-creates the plan products, first-month
(plan + setup) variants, and the founding discount on first checkout.

1. **Sandbox first (free test):** create an account and organization
   at sandbox.polar.sh. In the sandbox dashboard go to
   Settings → API tokens (Developers) and create an access token.
2. In Vercel → project → Settings → Environment Variables
   (Production), add `POLAR_ACCESS_TOKEN` (the sandbox token) and
   `POLAR_ENVIRONMENT=sandbox`, then redeploy. Never put tokens in
   chat or GitHub.
3. Add the webhook: Polar sandbox dashboard → Settings → Webhooks →
   Add endpoint with URL
   `https://youtube-automation-saas-xi.vercel.app/api/billing/webhook`
   and events `subscription.active`, `subscription.updated`,
   `subscription.cycled`, `subscription.past_due`,
   `subscription.canceled`, `subscription.uncanceled`,
   `subscription.revoked`, `subscription.paused`,
   `subscription.resumed`, `order.paid`. Copy the endpoint's signing
   secret into Vercel as `POLAR_WEBHOOK_SECRET` and redeploy.
4. Test the whole flow: sign up on the live site, confirm the emailed
   code, explore the preview, click **Subscribe**, pay in Polar
   sandbox checkout with test card `4242 4242 4242 4242`, any future
   expiry/CVC — the dashboard should unlock full use within seconds
   and the client should show active (Polar) in admin. Check the
   subscription in Polar shows a scheduled switch to the regular plan
   price next cycle (setup fee only in month 1; founding has no setup
   and shows the 30% discount for 3 months).
5. **Go live:** create the production organization at polar.sh,
   complete identity/payout setup for Nigeria (bank details for
   payouts), create a production access token and a production
   webhook endpoint (same URL and events), then in Vercel replace
   `POLAR_ACCESS_TOKEN` and `POLAR_WEBHOOK_SECRET` with the production
   values, set `POLAR_ENVIRONMENT=production`, and redeploy. The app
   auto-creates the catalog in the production organization on first
   checkout. Optional overrides `POLAR_PRODUCT_LAUNCH/GROWTH/SCALE`
   exist if you ever create plan products by hand.

Until the Polar token is set, verified creators stay in preview with
an honest "payments are not connected yet" message when they click
Subscribe — nobody is charged and no production unlocks. (Stripe code
remains only as a dormant fallback if Polar is unset and Stripe keys
are set; it is not used in production.)

Known limits: no password-reset email yet (admin Reset invite covers
resets), no CAPTCHA yet (basic rate limiting is in), Polar setup-fee switch and founding discount are documented in `lib/billing.js`.

## The worker queue (how the engine runs)

The Postgres `jobs` table **is** the queue — no Redis, nothing paid. Generation also starts immediately when a creator (or admin) taps **Generate video** — that request runs a bounded engine pass for the new video, and anything unfinished stays queued. Three other ways to run a pass (each pass chains videos through multiple stages until the time budget runs out; no approval pause unless the creator opted in to script review):

1. **Dashboard button** — Overview → **Run engine now** (the everyday trigger on free tiers).
2. **Vercel Cron** — `vercel.json` schedules `/api/cron/worker` daily (14:00 UTC). The free Hobby plan only allows daily cron, so this is a safety sweep, not the main driver. Set `CRON_SECRET` in Vercel env to protect it.
3. **Standalone worker** — `npm run worker` (loop) or `npm run worker -- --once` on any long-running host, against `DATABASE_URL`.

Claims are atomic (`FOR UPDATE SKIP LOCKED`), so overlapping triggers never double-run a job. Stale `running` jobs are requeued after 15 minutes. Failed stages retry up to 3 attempts, then land as `failed` with `last_error` kept, and the mock "published" stage uploads nothing.

### Real AI ideas, scripts, voiceover, images*, editing (FFmpeg MP4) + keywords/captions (Gemini, long-form and Shorts)

Videos have a **format**: `long` (8–12 min, ~1200–1600-word script with timestamped sections) or `short` (45–60 sec, ~130–160 words, hook in the first 3 seconds). Admin picks it in **Generate video**; creators pick it in **My videos → Generate my video** (full access only — preview stays locked). **Title and idea are optional** (George, 2026-12-19): the creator just picks a format and taps Generate — an optional topic direction can steer it, and a typed title is kept exactly — otherwise the video starts as “Untitled — generating idea…” and the idea stage invents a fresh idea/title from the channel niche, avoiding the channel's recent titles.

- **Idea stage** generates title + title options + hook + outline from the channel's niche, voice/style, and topics to avoid.
- **Script stage** generates the full spoken script (+ description/tags for later), stores it on the video with provider/model/token count, and flows straight to voiceover — fully hands-off by default. Only creators who opt in to **Review scripts before voiceover** (portal Settings) pause here, for their own approval; the admin Approvals tab is an optional override queue, never a requirement. Existing clients were moved to hands-off once by a marker-guarded migration (the old `script` default was indistinguishable from an explicit opt-in; scripts paused at approval resumed at voiceover).
- **Request changes** (admin or creator, with a note) requeues regeneration with the note and previous script in the prompt, capped at 3 regenerations per video.
- Output tokens are capped per format (4096 long / 1024 short); free-tier cost is recorded as $0 with tokens kept. Provider errors are sanitized (the key never appears in logs or UI) and retry through the normal attempt cap — free-tier 429 rate limits simply retry later.
- **Keywords & captions stage** generates the SEO package from the approved script: SEO title (≤100 chars, keyword front-loaded; Shorts titles end with `#Shorts`), description (hook lines, chapters from script timestamps for long-form, CTA, hashtags), 15–25 tags within YouTube's 500-character budget, a pinned-comment suggestion, and 3 thumbnail-text ideas (≤4 words each). Captions are deterministic **SRT** built locally from the script with estimated timings (~150 wpm long-form, ~160 wpm Shorts, ≤8 words per cue) — download the `.srt` or copy any field from the video card in admin Pipeline/Approvals or the creator portal. Without `GEMINI_API_KEY` (or without a script) the package is a clearly labeled **Mock SEO** fallback. Output tokens capped (2048 long / 1024 short); regeneration happens only by re-running the stage, never in a loop.
- **Voiceover stage** speaks the approved script with Gemini TTS (`gemini-3.8-flash-lite-tts` by default, same `GEMINI_API_KEY`, free tier). Each client picks a voice (30 prebuilt voices, default **Kore**) in portal Settings or the admin Clients tab; pacing instructions adapt to long-form vs Shorts plus the channel's style notes. Long scripts are chunked at sentence boundaries (~3,000 chars/chunk, synthesized sequentially for free-tier limits) and concatenated into one WAV (16-bit PCM, 24 kHz mono ≈ 2.9 MB/minute — a 10-minute voiceover is ~29 MB). Audio is stored in a **private** Supabase Storage bucket and served only through the authenticated `/api/media/[videoId]/audio` route (admin or owning creator, range/seek supported, download button on the video card) — never a public URL. Without media storage, small files (≤4 MB, i.e. Shorts) fall back to base64 in the database and larger ones fail with an honest "media storage is not connected" error. Without `GEMINI_API_KEY` the stage is a labeled **Mock voiceover** with no audio.
- **Images stage** splits the approved script into scenes (long-form 6–10, Shorts 3–5), writes a visual prompt + a short stock search query per scene with the free Gemini text model (consistent channel visual style — cinematic / photorealistic / illustration / 3D animation, picked in portal Settings or admin Clients; no text, logos, or copyrighted characters in prompts), and fills each scene with one image (16:9 long, 9:16 Short) stored in the private media bucket, shown as a gallery on the video card with download + "Use as thumbnail" per scene (thumbnail text ideas come from the SEO package). **Provider:** free **Pexels stock photos** by default when `PEXELS_API_KEY` is set (`IMAGE_PROVIDER=auto`) — Gemini image models have **no free tier** (quota limit 0), so auto never burns a doomed Gemini image call. Each scene searches Pexels in the right orientation, picks the best unused photo (no repeats across scenes), downloads a capped size into the media bucket, and stores photographer attribution shown in the gallery ("Photo by … on Pexels" + "Photos provided by Pexels", per the Pexels API guidelines). A scene with no usable stock result broadens its query, then falls back to a labeled **Mock** placeholder for that scene only. `IMAGE_PROVIDER=gemini` forces paid Gemini generation (`gemini-3.1-flash-lite-image` by default, override with `GEMINI_IMAGE_MODEL`); a quota-0 response falls back to Pexels when a key is set, else mock. Without any image key the stage produces labeled mock placeholders with the real prompts saved. Test a **Short first** (3–5 scenes) before long-form (6–10).
- **Editing stage** assembles the final MP4 with bundled FFmpeg (`ffmpeg-static`, ~77 MB binary traced only into the worker functions — inside Vercel's 250 MB function limit): scene images with a slow Ken Burns zoom, 0.4s crossfades, burned-in captions (SRT rescaled to the real voiceover duration, bundled DejaVu font so text renders on Vercel too), and the voiceover WAV as audio. H.264/AAC, 30fps, faststart; scene durations are proportional to scene text. **Shorts render in-serverless** (720×1280; a 50s Short took ~35s in local testing, inside the 60s Hobby function cap, and each pass runs at most one render). **Long-form** (1920×1080, 8–12 min) cannot finish in 60s, so in serverless it is marked **queued for worker host** — the job stays queued, serverless passes skip it, and `npm run worker` on any long-running host renders it there. The MP4 (+ sidecar `.srt`) lands in the private media bucket and plays/downloads from the video card via authenticated `/api/media/[videoId]/video` (range/seek). Without media storage only small MP4s (≤4 MB, mock previews/short Shorts) fall back to the database. Mock voiceover/images still produce a real, playable, labeled **Mock render preview** (placeholder color scenes — mock SVG has no FFmpeg decoder — silent track, capped length/resolution); a *real* upstream asset that is missing (Gemini voiceover with no audio, stock images with no files) fails honestly and retries. Caption burn-in falls back to no-captions, then plain concat, if FFmpeg rejects a filter; the sidecar SRT is stored either way. Optional env: `FFMPEG_PATH`, `RENDER_RUNTIME=serverless|worker`, `RENDER_TIMEOUT_MS`, `RENDER_CROSSFADE=0`.
- Video generation and publish remain mock until their milestones; Settings shows the honest engine status (script/voiceover/keywords via Gemini, scene images **Stock · Pexels** / Real AI · Gemini / Mock, editing **FFmpeg MP4**) and whether media storage is configured.

**George's Gemini setup (one time, free):**

1. Go to **aistudio.google.com**, sign in with your Google account → **Get API key** → **Create API key** (no card, free tier).
2. In Vercel → project → Settings → Environment Variables (Production), add `GEMINI_API_KEY` with that key, then redeploy. Never put the key in chat or GitHub. (`GEMINI_MODEL` is optional.)
**Engine run failed / a video is stuck queued?** Provider calls (Gemini text/TTS/image, Pexels, Supabase Storage) have hard timeouts, slow stages don't start late in a serverless pass, jobs claim round-robin so one slow long-form video can't starve newer queued jobs, and a job killed mid-stage is recovered after 2 minutes in serverless. One job's failure never fails the run: the exact error lands in the run result, the Overview **Last engine run** card, the video card's **Last error** line, and the job retries up to 3 attempts — except transient provider errors (Gemini 503 high demand / 429 / timeout), which first fall back in-pass to `gemini-3.5-flash-lite` (TTS: `gemini-3.8-flash-tts`) after a short backoff, and if that also fails requeue with delayed backoff (next try ~1m, then 5m, then 15m; cap 8) without consuming normal attempts. The video card badge shows “retrying, next try ~Xm”; **Retry this stage** tries immediately. Gemini calls are paced ~350ms apart and text timeout is 45s bounded by the pass deadline. A video whose title is still the "Untitled — generating idea…" placeholder past the idea stage (e.g. manual Next clicks) is automatically sent back to Video idea to generate a real title — it can never reach Published untitled, and manual Next is blocked until the engine generates the title.

**Engine says nothing to process?** The Overview engine card now explains why (no videos, waiting on a creator's optional script review, client not active/pending_payment, email unverified, quota reached, failed jobs, or long-form queued for the worker host) and the run result repeats the reason. Preview/unsubscribed clients cannot produce videos — to test with your own signup before Polar is live, use **Clients → Activate for testing** (pre-launch testing only — paying subscribers activate automatically via the Polar webhook; no payment taken; Deactivate parks them as paused).

3. Test: admin → Pipeline → **+ Generate video** (choose Long-form or Short; leave title/topic blank to see the AI invent the idea) → generation starts immediately and chains through stages hands-off (idea, script, voiceover, …) with no approval step; **Run engine now** on Overview continues anything still queued. The video card shows the real script with a **Real AI · Gemini** badge. To see the optional review flow, switch on **Review scripts before voiceover** in the creator's Settings first. Keep going through images (free Pexels stock once `PEXELS_API_KEY` is set, mock placeholders until then) through video (still mock) and **Editing** — the video card then shows the rendered MP4 player + **Download MP4** (test a **Short first**; long-form will show **Render queued for worker host** until `npm run worker` runs somewhere) — to **Keywords & captions** — the video card then shows the SEO package with copy buttons and a **Download .srt** captions file.
4. Free-tier limits: requests per minute/day are capped; if a stage fails with a quota/429 error it retries automatically — wait a bit and run the engine again.

**George's voiceover storage setup (one time, free):**

1. Open your **Supabase** project → **Settings → API** → copy the **`service_role`** secret key (the one marked secret — not the anon/public key). Never paste it in chat or GitHub.
2. In **Vercel** → project → Settings → Environment Variables (Production), add `SUPABASE_SERVICE_ROLE_KEY` with that key. Also add `SUPABASE_URL` with your project URL (`https://<project-ref>.supabase.co`, shown on the same Supabase Settings → API page) — the app usually derives it from the database connection, but explicit is safest.
3. Redeploy in Vercel (Deployments → ⋯ → Redeploy). The private `media` bucket is created automatically on the first voiceover upload; if you prefer, create it manually in Supabase → Storage → New bucket → name `media`, **Public bucket OFF**.
4. Check admin → Settings → **Media storage** says **Configured**.
5. Test a **Short first**: add a Short video → run idea + script → approve → run engine (voiceover) → the video card shows an audio player + **Download voiceover (.wav)**. Pick the channel's voice in Clients (admin) or portal Settings. Then try long-form.


**George's Pexels setup for scene images (one time, free):**

1. Go to **pexels.com/api** → sign up / log in → **Get started** / **Your API Key** and copy the free API key (instant; 200 searches/hour and 20,000/month free — a Short uses ~3–5 searches, long-form ~6–10).
2. In **Vercel** → project → Settings → Environment Variables (Production), add `PEXELS_API_KEY` with that key, then redeploy. Never put the key in chat or GitHub. (`IMAGE_PROVIDER` can stay unset/`auto` — Pexels is then preferred automatically; media storage from the voiceover setup above is reused for the photos.)
3. Test a **Short first**: add a Short, run idea/script, approve, then run the engine through voiceover to **Images** — the video card gallery should show a **Stock · Pexels** badge, real photos per scene, and photographer credit under each photo. Admin → Settings → **Scene images** should also say **Stock · Pexels**.
4. Stock photos are real photography, not AI-generated scenes: they match the topic/mood per scene but won't show a consistent cast. If you later enable Gemini billing and prefer generated scenes, set `IMAGE_PROVIDER=gemini` in Vercel and redeploy — no code change.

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

Creator views: Overview (quota, in production, optional reviews, upcoming),
My videos (8-stage pipeline + job status + add a long-form/Short video),
Approvals (read the actual script; approve sends it to voiceover and
resumes the worker job; request changes with a note regenerates it), Schedule/Published, Plan (price/quota/founding, subscribe/manage
billing), Settings (channel name/URL, niche, voice/style, topics to
avoid, approval mode; YouTube connect honestly marked not connected
yet). Unsubscribed creators see all of this in preview with actions
disabled until they subscribe.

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
components/Portal.js       Creator UI: preview/full dashboard — overview, my videos, approvals, schedule, plan, settings
lib/portal-auth.js         Creator passwords (scrypt), invite tokens (hashed, 7-day, single-use), client sessions
lib/email-verification.js  6-digit email codes (HMAC-hashed, expiry/attempts) + Brevo sending (Resend fallback)
lib/domain.js              Plans, stages, pricing, MRR/quota calculations
lib/db.js                  Repository layer: Postgres, or labeled demo data without DATABASE_URL
lib/worker.js              Job queue worker: atomic claims, multi-stage hands-off passes, optional-review pause, retries
lib/ai.js                  Gemini idea/script/keywords generation (real AI) + labeled mock fallback
lib/voiceover.js           Gemini TTS voiceover: chunking, WAV concat, storage orchestration
lib/media-storage.js       Private Supabase Storage (REST): bucket ensure, upload/download, ranges
lib/voiceover-media.js     Authenticated audio handler behind /api/media/[videoId]/audio
lib/images.js              Scene split/prompts, Pexels stock + Gemini/mock image providers, storage
lib/render.js              Editing stage: FFmpeg MP4 assembly (Ken Burns, xfade, burned captions)
lib/render-media.js        Authenticated MP4 handler behind /api/media/[videoId]/video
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
