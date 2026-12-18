# YouTube Automation SaaS

Private, full-stack YouTube automation product for creators: a client dashboard plus a built-in automation engine (no n8n) that moves each video from idea to published, with approval gates, quotas, retries, and per-video cost tracking.

> **Status: foundation starter, not a live product yet.** This repo contains the tested engine core (stage machine, approval gate, retries, plan quotas, margin guardrail) and mock providers for demo mode. The production web app, database, real AI providers, YouTube OAuth upload, Stripe billing, and deployment are the next build steps in [`docs/architecture.md`](docs/architecture.md). Nothing here calls a paid API or publishes a video.

## The 8-stage pipeline

`idea → script → voiceover → images → video → editing → keywords_captions → published`

- A job can pause for approval after the script stage (or any stage) before expensive steps run.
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

## Run the tests

Requires Node.js 20+ (no dependencies to install).

```bash
npm test
```

## Layout

```text
src/engine/stages.mjs      Stage list and plan quotas
src/engine/job.mjs         Job state machine: create, complete, approve, fail/retry, cancel
src/engine/providers.mjs   Provider interface + deterministic mock providers (demo mode)
src/engine/runner.mjs      Runs a job through providers until approval, failure, or published
src/engine/economics.mjs   Quota check and margin guardrail
test/engine.test.mjs       Node test suite for the engine core
docs/architecture.md       Production architecture and build order
docs/github-setup.md       Exact steps to put this on GitHub and deploy later
.env.example               Environment variable names only — never commit real keys
```

## Safety rules baked in

- API keys live in environment variables / secure vault only, never in GitHub.
- Client YouTube access uses OAuth consent, never a client's password.
- No view or subscriber guarantees anywhere in the product copy.
- Uploads follow YouTube policy and AI-disclosure rules.
