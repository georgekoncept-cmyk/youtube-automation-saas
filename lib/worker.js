import { clientAccess, PAST_DUE_GRACE_DAYS, STAGES, STAGE_LABELS, videoWithinQuota } from "./domain.js";
import {
  dbMode, getPool, ensureSchema, demoStore, ensureDemoJobs, jobCounts,
} from "./db.js";
import { createMockProviders } from "../src/engine/providers.mjs";

/**
 * Built-in automation worker (no Redis, no paid queue — free-tier safe).
 *
 * The `jobs` table in Postgres IS the queue. Each pass claims queued jobs
 * atomically (FOR UPDATE SKIP LOCKED, so concurrent runs never double-claim),
 * runs ONE stage per job, and persists every transition to jobs + videos +
 * activity. Providers are mock/demo for now ($0, clearly labeled); real AI
 * providers plug into the same shape next milestone. Nothing is uploaded
 * to YouTube by the mock "published" stage.
 *
 * Triggers: dashboard "Run engine now" button, daily Vercel Cron
 * (/api/cron/worker), or `npm run worker` on a long-running host.
 */

export const MAX_ATTEMPTS = 3;
const STALE_RUNNING_MINUTES = 15;

const nextStage = (stage) => STAGES[STAGES.indexOf(stage) + 1] || null;

/**
 * Pure transition: given a claimed job + its video and a provider result
 * (or error), decide the persisted outcome. Exported for tests.
 * job.attempts is already incremented by the claim.
 */
export function transition(job, video, result) {
  const stage = video.stage;
  if (result.error) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    const exhausted = job.attempts >= MAX_ATTEMPTS;
    return {
      outcome: exhausted ? "failed" : "retried",
      jobStatus: exhausted ? "failed" : "queued",
      jobStage: stage,
      attempts: job.attempts,
      lastError: message,
      costDelta: 0,
      videoStage: stage,
      approvalStatus: video.approvalStatus,
      published: false,
      activityType: "stage_failed",
      activity: exhausted
        ? `Mock ${STAGE_LABELS[stage]} failed for "${video.title}" after ${job.attempts} attempts: ${message}`
        : `Mock ${STAGE_LABELS[stage]} failed for "${video.title}" (attempt ${job.attempts}/${MAX_ATTEMPTS}), will retry: ${message}`,
    };
  }

  const costDelta = Number(result.costUsd || 0);
  if (stage === "script") {
    // Approval gate: script is ready, pause until George approves.
    return {
      outcome: "paused",
      jobStatus: "paused_approval",
      jobStage: "script",
      attempts: 0,
      lastError: null,
      costDelta,
      videoStage: "script",
      approvalStatus: "pending",
      published: false,
      activityType: "awaiting_approval",
      activity: `Mock script ready for "${video.title}" — waiting on approval.`,
    };
  }
  if (stage === "published") {
    return {
      outcome: "done",
      jobStatus: "done",
      jobStage: "published",
      attempts: 0,
      lastError: null,
      costDelta,
      videoStage: "published",
      approvalStatus: video.approvalStatus,
      published: true,
      activityType: "published",
      activity: `Mock publish complete for "${video.title}" — nothing was uploaded to YouTube yet (real upload is a later milestone).`,
    };
  }
  const upcoming = nextStage(stage);
  return {
    outcome: "advanced",
    jobStatus: "queued",
    jobStage: upcoming,
    attempts: 0,
    lastError: null,
    costDelta,
    videoStage: upcoming,
    approvalStatus: video.approvalStatus,
    published: false,
    activityType: "stage_completed",
    activity: `Mock ${STAGE_LABELS[stage]} complete for "${video.title}" → ${STAGE_LABELS[upcoming]}.`,
  };
}

async function runProvider(providers, job, video) {
  const provider = providers[video.stage];
  if (!provider) return { error: new Error(`No provider for stage "${video.stage}"`) };
  try {
    const { output, costUsd } = await provider({
      id: job.id, videoId: video.id, title: video.title,
      keyword: video.keyword, stage: video.stage,
    });
    return { output, costUsd };
  } catch (error) {
    return { error };
  }
}

function emptySummary(mode) {
  return { mode, processed: 0, advanced: 0, paused: 0, retried: 0, failed: 0, done: 0, gated: 0 };
}

function tally(summary, outcome) {
  summary.processed += 1;
  if (outcome in summary) summary[outcome] += 1;
}

/* ---------------- Postgres queue ---------------- */

async function processPostgres(limit, providers) {
  const db = getPool();
  await ensureSchema(db);
  const summary = emptySummary("postgres");

  // Recover jobs a crashed/timed-out run left in `running`.
  await db.query(
    `UPDATE jobs SET status='queued', updated_at=now()
     WHERE status='running' AND updated_at < now() - ($1 || ' minutes')::interval`,
    [String(STALE_RUNNING_MINUTES)],
  );
  // Backfill jobs for videos that don't have one yet.
  await db.query(
    `INSERT INTO jobs (video_id, status, current_stage)
     SELECT v.id,
       CASE WHEN v.stage='published' THEN 'done'
            WHEN v.approval_status='pending' THEN 'paused_approval'
            ELSE 'queued' END,
       v.stage
     FROM videos v
     WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.video_id = v.id)`,
  );

  const gatedRows = await db.query(
    `SELECT count(*)::int AS n FROM jobs j
     JOIN videos v ON v.id = j.video_id
     JOIN clients c ON c.id = v.client_id
     WHERE j.status='queued' AND v.approval_status <> 'pending'
       AND NOT (
         c.email_verified_at IS NOT NULL AND (
         c.status = 'active'
         OR (c.status = 'past_due'
             AND (c.current_period_end IS NULL
                  OR c.current_period_end > now() - ($1 || ' days')::interval))
         OR (c.status = 'cancelled' AND c.current_period_end > now())
         )
       )`,
    [String(PAST_DUE_GRACE_DAYS)],
  );
  summary.gated = gatedRows.rows[0].n;

  const processedIds = [];
  for (let i = 0; i < limit; i += 1) {
    // Atomic claim: one queued job, locked so parallel runs skip it.
    // Jobs already processed this pass are excluded (one stage per pass),
    // and videos awaiting approval never run.
    const { rows } = await db.query(
      `UPDATE jobs SET status='running', attempts=attempts+1, updated_at=now()
       WHERE id = (
         SELECT j.id FROM jobs j
         JOIN videos v ON v.id = j.video_id
         JOIN clients c ON c.id = v.client_id
         WHERE j.status='queued'
           AND v.approval_status <> 'pending'
           AND NOT (j.id = ANY($1::bigint[]))
           AND c.email_verified_at IS NOT NULL
           AND (
             c.status = 'active'
             OR (c.status = 'past_due'
                 AND (c.current_period_end IS NULL
                      OR c.current_period_end > now() - ($2 || ' days')::interval))
             OR (c.status = 'cancelled' AND c.current_period_end > now())
           )
           AND (
             date_trunc('month', v.created_at) <> date_trunc('month', now())
             OR (
               SELECT count(*) FROM videos v2
               WHERE v2.client_id = v.client_id
                 AND date_trunc('month', v2.created_at) = date_trunc('month', now())
                 AND (v2.created_at, v2.id) <= (v.created_at, v.id)
             ) <= c.quota
           )
         ORDER BY j.created_at, j.id
         FOR UPDATE OF j SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [processedIds, String(PAST_DUE_GRACE_DAYS)],
    );
    const claimed = rows[0];
    if (!claimed) break;
    processedIds.push(Number(claimed.id));

    const videoRow = (await db.query("SELECT * FROM videos WHERE id=$1", [claimed.video_id])).rows[0];
    if (!videoRow) {
      await db.query(
        "UPDATE jobs SET status='failed', last_error='Video row missing', updated_at=now() WHERE id=$1",
        [claimed.id],
      );
      tally(summary, "failed");
      continue;
    }
    const video = {
      id: Number(videoRow.id), clientId: Number(videoRow.client_id),
      title: videoRow.title, keyword: videoRow.keyword, stage: videoRow.stage,
      approvalStatus: videoRow.approval_status,
    };
    const job = { id: Number(claimed.id), attempts: claimed.attempts };
    const result = await runProvider(providers, job, video);
    const t = transition(job, video, result);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE jobs SET status=$2, current_stage=$3, attempts=$4, last_error=$5,
           cost_usd=cost_usd+$6, updated_at=now() WHERE id=$1`,
        [claimed.id, t.jobStatus, t.jobStage, t.attempts, t.lastError, t.costDelta],
      );
      await client.query(
        `UPDATE videos SET stage=$2, approval_status=$3,
           published_at=CASE WHEN $4 THEN COALESCE(published_at, now()) ELSE published_at END,
           updated_at=now() WHERE id=$1`,
        [video.id, t.videoStage, t.approvalStatus, t.published],
      );
      await client.query(
        "INSERT INTO activity (client_id, video_id, type, message) VALUES ($1,$2,$3,$4)",
        [video.clientId, video.id, t.activityType, t.activity],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    tally(summary, t.outcome);
  }
  return summary;
}

/* ---------------- Demo queue (in-memory, labeled) ---------------- */

async function processDemo(limit, providers) {
  const store = ensureDemoJobs(demoStore());
  const summary = emptySummary("demo");
  summary.gated = store.jobs.filter((j) => {
    if (j.status !== "queued") return false;
    const video = store.videos.find((v) => v.id === j.videoId);
    if (!video || video.approvalStatus === "pending") return false;
    const client = store.clients.find((c) => c.id === video.clientId);
    return !client || clientAccess(client).locked
      || !videoWithinQuota(video, store.videos, client.quota);
  }).length;
  const processedIds = new Set();
  for (let i = 0; i < limit; i += 1) {
    const job = store.jobs.find((j) => {
      if (j.status !== "queued" || processedIds.has(j.id)) return false;
      const video = store.videos.find((v) => v.id === j.videoId);
      if (!video || video.approvalStatus === "pending") return false;
      const client = store.clients.find((c) => c.id === video.clientId);
      if (!client || clientAccess(client).locked) return false;
      return videoWithinQuota(video, store.videos, client.quota);
    });
    if (!job) break;
    processedIds.add(job.id);
    const video = store.videos.find((v) => v.id === job.videoId);
    job.status = "running";
    job.attempts += 1;
    job.updatedAt = new Date().toISOString();
    const result = await runProvider(providers, job, video);
    const t = transition(job, video, result);
    job.status = t.jobStatus;
    job.currentStage = t.jobStage;
    job.attempts = t.attempts;
    job.lastError = t.lastError;
    job.costUsd = Math.round((Number(job.costUsd || 0) + t.costDelta) * 10000) / 10000;
    job.updatedAt = new Date().toISOString();
    video.stage = t.videoStage;
    video.approvalStatus = t.approvalStatus;
    if (t.published && !video.publishedAt) video.publishedAt = new Date().toISOString();
    store.activity.push({
      id: store.nextActivityId++, videoId: video.id, type: t.activityType,
      message: `[Demo] ${t.activity}`, createdAt: new Date().toISOString(),
    });
    tally(summary, t.outcome);
  }
  return summary;
}

/**
 * Run one bounded pass over the queue: at most `limit` jobs, one stage each.
 * Returns { mode, processed, advanced, paused, retried, failed, done }.
 */
export async function processQueue({ limit = 25, providers = createMockProviders() } = {}) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 25));
  return dbMode() === "postgres"
    ? processPostgres(bounded, providers)
    : processDemo(bounded, providers);
}

export async function workerStatus() {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query("SELECT status, count(*)::int AS n FROM jobs GROUP BY status");
    const counts = jobCounts([]);
    for (const row of rows) if (row.status in counts) counts[row.status] = row.n;
    const activity = (await db.query(
      "SELECT * FROM activity ORDER BY id DESC LIMIT 12",
    )).rows.map((r) => ({
      id: Number(r.id), videoId: r.video_id ? Number(r.video_id) : null,
      type: r.type, message: r.message,
      createdAt: new Date(r.created_at).toISOString(),
    }));
    return { mode: "postgres", counts, activity, providers: "mock" };
  }
  const store = ensureDemoJobs(demoStore());
  return {
    mode: "demo",
    counts: jobCounts(store.jobs),
    activity: [...store.activity].slice(-12).reverse(),
    providers: "mock",
  };
}
