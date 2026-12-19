# YouTube Automation SaaS

Full-stack YouTube automation product for creators: a production dashboard plus a built-in automation engine (no n8n) that moves each video from idea to published, with approval gates, quotas, retries, and per-video cost tracking.

> **Status: self-serve signup with email confirmation + preview dashboard + Stripe subscribe + admin + creator portal + database + worker queue.** The Next.js dashboard, admin login, Postgres/Supabase data layer, and the built-in worker queue are built and deployed (Vercel + Supabase, free tiers). The worker claims jobs from the Postgres `jobs` table — no Redis or paid queue — runs one stage per video per pass with **mock providers ($0, clearly labeled)**, pauses at the script approval gate, retries failures up to 3 attempts, and logs every transition to `activity`. Creators find the public landing page at `/` (only **Get started** and **Creator login** are shown — there is no admin button or link anywhere public; the admin dashboard is reachable only by its direct URL `/admin`), sign up at `/signup`, confirm their email with a 6-digit code, explore their full dashboard at `/portal` in preview, and subscribe via Stripe Checkout to unlock production; they appear in the admin dashboard automatically. Invite links remain as a secondary door. Real AI providers and YouTube OAuth upload are the next milestones in [`docs/architecture.md`](docs/architecture.md). Nothing here calls a paid API or uploads a video yet.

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
| `STRIPE_SECRET_KEY` | Stripe secret key for Checkout/billing portal. Unset = signup, email confirmation, and preview work; checkout reports payments not connected and accounts stay `pending_payment` in preview. |
| `BREVO_API_KEY` | Brevo API key for emailing 6-digit confirmation codes (primary provider, free tier 300/day). Unset (and no Resend fallback) = signup works but no code can be sent; the confirmation page honestly says email sending is not connected yet and the code is never shown in the UI. |
| `EMAIL_FROM_EMAIL` | Verified sender address for confirmation emails (e.g. George's Gmail, verified as a single sender in Brevo). Required for Brevo sending. |
| `EMAIL_FROM_NAME` | Sender display name. Defaults to `Studio`. |
| `RESEND_API_KEY` / `EMAIL_FROM` | Optional Resend fallback, used only when `BREVO_API_KEY` is unset. `EMAIL_FROM="Name <email>"` is also parsed for the sender when the split vars are unset. |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for `POST /api/billing/webhook` — the only path that activates a subscription. |
| `CRON_SECRET` | Optional but recommended: protects `/api/cron/worker` so only Vercel Cron (or the logged-in admin) can trigger the engine. |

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
4. **Subscribe.** The banner starts Stripe Checkout (subscription +
   one-time $250 setup fee; founding Growth is $350/mo for 3 months via
   a 30%-off coupon on the $500 price, setup waived, then $500/mo
   automatically). Full access unlocks **only** when the
   signature-verified webhook (`checkout.session.completed`) confirms
   payment — never from the browser redirect. Founding spots (3, Growth
   only) are reserved atomically for 30 minutes so they cannot be
   oversold.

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

**George's Stripe setup (one time):**

1. Create a Stripe account at stripe.com and complete business/bank
   verification (use **test mode** first to try the whole flow free).
2. In Vercel → project → Settings → Environment Variables (Production),
   add `STRIPE_SECRET_KEY` (Developers → API keys → Secret key) and
   redeploy. Never put keys in chat or GitHub.
3. In Stripe → Developers → Webhooks → **Add endpoint**:
   `https://youtube-automation-saas-xi.vercel.app/api/billing/webhook`
   with events `checkout.session.completed`, `invoice.paid`,
   `invoice.payment_failed`, `customer.subscription.updated`,
   `customer.subscription.deleted`. Copy the endpoint's signing secret
   into Vercel as `STRIPE_WEBHOOK_SECRET` and redeploy.
4. Test in test mode: sign up on the live site, confirm the emailed
   code, explore the preview, click **Subscribe**, pay with test card
   `4242 4242 4242 4242`, any future expiry/CVC — the dashboard should
   unlock full use within seconds and the client should show active in
   admin.
5. Switch Stripe to live mode, swap both env vars for the live keys
   (new webhook endpoint + secret in live mode), redeploy.

Until Stripe keys are set, verified creators stay in preview with an
honest "payments are not connected yet" message when they click
Subscribe — nobody is charged and no production unlocks.

Known limits: no password-reset email yet (admin Reset invite covers
resets), no CAPTCHA yet (basic rate limiting is in), founding coupon
fallback is documented in `lib/billing.js`.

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
note), Schedule/Published, Plan (price/quota/founding, subscribe/manage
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
