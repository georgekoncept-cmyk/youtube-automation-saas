import { clientAccess, isPlaceholderVideoTitle, normalizeApprovalMode, PAST_DUE_GRACE_DAYS, PLACEHOLDER_VIDEO_TITLE, queueDiagnostics, recentVideoTitles, requiresScriptReview, STAGES, STAGE_LABELS, videoWithinQuota } from "./domain.js";
import {
  dbMode, getPool, ensureSchema, demoStore, ensureDemoJobs, jobCounts,
  getAppSetting, repairPlaceholderVideos, setAppSetting, PLACEHOLDER_REPAIR_MESSAGE,
} from "./db.js";
import { createMockProviders } from "../src/engine/providers.mjs";
import { aiStatus, generateIdea, generateScript, generateSeo, isTransientAiError, sanitizeAiError } from "./ai.js";
import { generateVoiceover, storeVoiceoverAudio } from "./voiceover.js";
import { generateImages, storeImages } from "./images.js";
import { isServerlessRuntime, renderVideo } from "./render.js";

/**
 * Built-in automation worker (no Redis, no paid queue — free-tier safe).
 *
 * The `jobs` table in Postgres IS the queue. Each pass claims queued jobs
 * atomically (FOR UPDATE SKIP LOCKED, so concurrent runs never double-claim)
 * and advances each video through as many stages as fit in the pass time
 * budget (hands-off by default: no approval pause unless the creator
 * opted in to script review), persisting every transition to jobs + videos +
 * activity. Idea, script, voiceover (Gemini TTS), and keywords/captions
 * stages use real Gemini AI when GEMINI_API_KEY is set and a clearly
 * labeled mock otherwise; scene images use free Pexels stock when
 * PEXELS_API_KEY is set (Gemini image models are paid-tier only, so
 * auto never burns a doomed Gemini image call). Editing assembles a
 * real MP4 with FFmpeg (Ken Burns scenes + crossfades + burned
 * captions + voiceover): Shorts render in-serverless, long-form is
 * queued for the worker host (60s function cap). Video generation
 * and publish stay mock; nothing is uploaded to YouTube by the mock
 * "published" stage.
 *
 * Triggers: dashboard "Run engine now" button, daily Vercel Cron
 * (/api/cron/worker), or `npm run worker` on a long-running host.
 */

export const MAX_ATTEMPTS = 3;
/**
 * Transient provider failures (Gemini 503 high demand / 429 /
 * timeout — live 2026-12-19: jobs exhausted all 3 attempts in
 * minutes while the model was overloaded) requeue with delayed
 * backoff and do NOT burn MAX_ATTEMPTS. Separate cap so a provider
 * outage lasting hours still eventually fails visibly.
 */
export const MAX_TRANSIENT_ATTEMPTS = 8;
export const TRANSIENT_BACKOFF_MINUTES = [1, 5, 15];
export function transientBackoffMinutes(transientAttempts) {
  const idx = Math.min(Math.max(transientAttempts, 1), TRANSIENT_BACKOFF_MINUTES.length) - 1;
  return TRANSIENT_BACKOFF_MINUTES[idx];
}

/**
 * Failure classification shared by transition() and the per-job
 * isolation catches. job.attempts/transientAttempts are post-claim
 * values (claim increments attempts; transientAttempts counts prior
 * transient failures). Transient: attempts handed back, delayed
 * next_attempt_at. Non-transient: normal attempt cap.
 */
export function failureOutcome(job, error, now = new Date()) {
  const message = sanitizeAiError(error);
  if (isTransientAiError(error)) {
    const transientAttempts = Number(job.transientAttempts || 0) + 1;
    const exhausted = transientAttempts >= MAX_TRANSIENT_ATTEMPTS;
    const delayMinutes = transientBackoffMinutes(transientAttempts);
    return {
      transient: true, exhausted, message,
      outcome: exhausted ? "failed" : "retried",
      jobStatus: exhausted ? "failed" : "queued",
      attempts: Math.max(0, Number(job.attempts || 0) - 1),
      transientAttempts,
      nextAttemptAt: exhausted
        ? null
        : new Date(now.getTime() + delayMinutes * 60_000).toISOString(),
      delayMinutes,
    };
  }
  const exhausted = Number(job.attempts || 0) >= MAX_ATTEMPTS;
  return {
    transient: false, exhausted, message,
    outcome: exhausted ? "failed" : "retried",
    jobStatus: exhausted ? "failed" : "queued",
    attempts: Number(job.attempts || 0),
    transientAttempts: 0,
    nextAttemptAt: null,
    delayMinutes: null,
  };
}
/** A `running` job older than this is assumed killed mid-stage.
 *  Serverless functions cap at 60s, so 2 minutes is safely dead
 *  there (the old 15 left George's queue stuck after a timeout);
 *  a worker host rendering long-form legitimately runs longer. */
export const staleRunningMinutes = () => (isServerlessRuntime() ? 2 : 30);
/** Stage-steps per pass by default (a full video is 8 stages). */
export const DEFAULT_STEP_LIMIT = 40;
/** Serverless pass budget: stop claiming new stages after this so the
 *  function returns inside Vercel's 60s cap. A stage already running
 *  (e.g. an FFmpeg Short render, own 50s timeout) may use the rest. */
export const SERVERLESS_TIME_BUDGET_MS = 40_000;
/** Don't START an editing render in serverless after this much of the
 *  pass has elapsed — a Short render measured ~35s, so starting later
 *  risks the 60s cap. The job stays queued for the next pass. */
export const SERVERLESS_RENDER_START_DEADLINE_MS = 15_000;
/** Slow stages (long-form TTS chunks, scene images, render) must not
 *  START late in a serverless pass: one such stage previously hung
 *  past the 60s cap, Vercel killed the function with a non-JSON
 *  error (admin saw only "Engine run failed"), and the job stayed
 *  `running`. The claim is handed back and other queued jobs run. */
export const SERVERLESS_SLOW_STAGE_DEADLINE_MS = 20_000;
export const SLOW_STAGES = ["voiceover", "images", "editing"];
/** Gemini text stages can now take up to 45s (script under load);
 *  don't START one after this much of a serverless pass or the call
 *  + fallback cannot fit the 60s cap. Handed back for the next pass. */
export const SERVERLESS_AI_STAGE_DEADLINE_MS = 10_000;
export const AI_TEXT_STAGES = ["idea", "script", "keywords_captions"];
/** Absolute pass deadline handed to providers so provider timeouts
 *  shrink to fit: 55s of the 60s function cap, rest for persisting. */
export const SERVERLESS_PASS_DEADLINE_MS = 55_000;

const nextStage = (stage) => STAGES[STAGES.indexOf(stage) + 1] || null;

/**
 * Pure transition: given a claimed job + its video and a provider result
 * (or error), decide the persisted outcome. Exported for tests.
 * job.attempts is already incremented by the claim.
 */
export function transition(job, video, result, client = {}, now = new Date()) {
  const stage = video.stage;
  const label = result.label || "Mock";
  if (result.error) {
    const f = failureOutcome(job, result.error, now);
    return {
      outcome: f.outcome,
      jobStatus: f.jobStatus,
      jobStage: stage,
      attempts: f.attempts,
      transientAttempts: f.transientAttempts,
      nextAttemptAt: f.nextAttemptAt,
      lastError: f.message,
      costDelta: 0,
      videoStage: stage,
      approvalStatus: video.approvalStatus,
      published: false,
      activityType: "stage_failed",
      activity: f.transient
        ? f.exhausted
          ? `${label} ${STAGE_LABELS[stage]} failed for "${video.title}" after ${f.transientAttempts} transient provider errors: ${f.message}`
          : `${label} ${STAGE_LABELS[stage]} hit a transient provider error for "${video.title}" (retry ${f.transientAttempts}/${MAX_TRANSIENT_ATTEMPTS}, next try in ~${f.delayMinutes}m; normal attempts not consumed): ${f.message}`
        : f.exhausted
          ? `${label} ${STAGE_LABELS[stage]} failed for "${video.title}" after ${job.attempts} attempts: ${f.message}`
          : `${label} ${STAGE_LABELS[stage]} failed for "${video.title}" (attempt ${job.attempts}/${MAX_ATTEMPTS}), will retry: ${f.message}`,
      videoPatch: stage === "editing"
        ? { renderedVideoStatus: "failed", renderedVideoError: f.message }
        : {},
    };
  }
  if (result.queuedForWorker) {
    // Long-form render cannot finish inside the 60s serverless cap:
    // stay queued at editing; claim queries skip it in serverless so
    // it neither blocks other jobs nor spams activity, and the worker
    // host (npm run worker) renders it there.
    return {
      outcome: "queued",
      jobStatus: "queued",
      jobStage: stage,
      attempts: 0,
      transientAttempts: 0,
      nextAttemptAt: null,
      lastError: null,
      costDelta: 0,
      videoStage: stage,
      approvalStatus: video.approvalStatus,
      published: false,
      activityType: "render_queued",
      activity: `Editing queued for the worker host for "${video.title}" — long-form renders exceed the 60s serverless limit; run npm run worker to assemble the MP4.`,
      videoPatch: result.videoPatch || {},
    };
  }

  const costDelta = Number(result.costUsd || 0);
  const videoPatch = result.videoPatch || {};
  // Placeholder guard: a video whose title was never generated must
  // never advance past idea — least of all to Published (George's
  // screenshot). Send it back to idea with the reason visible.
  const effectiveTitle = videoPatch.title || video.title;
  if (stage !== "idea" && isPlaceholderVideoTitle(effectiveTitle)
    && isPlaceholderVideoTitle(video.ideaTitle)) {
    return {
      outcome: "retried",
      jobStatus: "queued",
      jobStage: "idea",
      attempts: 0,
      transientAttempts: 0,
      nextAttemptAt: null,
      lastError: PLACEHOLDER_REPAIR_MESSAGE,
      costDelta,
      videoStage: "idea",
      approvalStatus: "not_needed",
      published: false,
      activityType: "stage_failed",
      activity: `"${video.title}" sent back to Video idea — title was still the placeholder at ${STAGE_LABELS[stage]}.`,
      videoPatch,
    };
  }
  if (stage === "script" && requiresScriptReview(client)) {
    // Opt-in review only: the creator asked to approve scripts before
    // voiceover (portal Settings). Default "auto" never pauses here,
    // and admin approval is never required either way.
    return {
      outcome: "paused",
      jobStatus: "paused_approval",
      jobStage: "script",
      attempts: 0,
      transientAttempts: 0,
      nextAttemptAt: null,
      lastError: null,
      costDelta,
      videoStage: "script",
      approvalStatus: "pending",
      published: false,
      activityType: "awaiting_approval",
      activity: `${label} script ready for "${videoPatch.ideaTitle || video.title}" — waiting on the creator's optional script review.`,
      videoPatch,
    };
  }
  if (stage === "published") {
    return {
      outcome: "done",
      jobStatus: "done",
      jobStage: "published",
      attempts: 0,
      transientAttempts: 0,
      nextAttemptAt: null,
      lastError: null,
      costDelta,
      videoStage: "published",
      approvalStatus: video.approvalStatus,
      published: true,
      activityType: "published",
      activity: `Mock publish complete for "${video.title}" — nothing was uploaded to YouTube yet (real upload is a later milestone).`,
      videoPatch,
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
    // Hands-off script completion needs no approval; other stages keep
    // whatever status they had (e.g. "approved" after an opt-in review).
    approvalStatus: stage === "script" ? "not_needed" : video.approvalStatus,
    published: false,
    activityType: "stage_completed",
    activity: `${label} ${STAGE_LABELS[stage]} complete for "${videoPatch.title || video.title}" → ${STAGE_LABELS[upcoming]}.`,
    videoPatch,
  };
}

/**
 * Default providers: real Gemini idea/script/voiceover/keywords when
 * GEMINI_API_KEY is set, labeled mock otherwise; images use free
 * Pexels stock when PEXELS_API_KEY is set (Gemini image generation is
 * paid-tier only, IMAGE_PROVIDER=gemini), labeled mock fallback; video,
 * editing, and publish stay mock this milestone. AI results carry a
 * videoPatch the worker persists. Voiceover audio is stored in
 * private Supabase Storage (DB base64 fallback for small files).
 */
export function createProviders({ fetchImpl = fetch, env = process.env, renderExecImpl = null } = {}) {
  const providers = createMockProviders();
  providers.idea = async (job) => {
    const result = await generateIdea(job.context, { fetchImpl, env, deadlineAt: job.deadlineAt || null });
    const o = result.output;
    // Title is optional at request time: the generated title replaces
    // only the placeholder. A title the creator typed is kept exactly
    // (the AI's alternatives stay as title options), and a typed
    // keyword is likewise never overwritten.
    const typedTitle = isPlaceholderVideoTitle(job.context.video.title)
      ? "" : String(job.context.video.title).trim();
    const finalTitle = typedTitle || o.title;
    if (isPlaceholderVideoTitle(finalTitle)) {
      throw new Error("Idea stage returned no real title — will retry.");
    }
    const titleOptions = [...new Set([finalTitle, ...(o.titleOptions || [])])].slice(0, 5);
    return {
      ...result,
      videoPatch: {
        title: finalTitle, ideaTitle: finalTitle, titleOptions,
        hook: o.hook, outline: o.outline,
        ...(o.keyword && !job.context.video.keyword ? { keyword: o.keyword } : {}),
      },
    };
  };
  providers.script = async (job) => {
    const result = await generateScript(job.context, { fetchImpl, env, deadlineAt: job.deadlineAt || null });
    const o = result.output;
    return {
      ...result,
      videoPatch: {
        ideaTitle: o.title || job.context.video.ideaTitle || job.context.video.title,
        hook: o.hook || job.context.video.hook || "",
        scriptText: o.scriptText,
        scriptProvider: result.provider,
        scriptModel: result.model,
        scriptTokens: result.tokens,
        scriptCostUsd: result.costUsd,
        scriptGeneratedAt: new Date().toISOString(),
        changeNote: "",
        seoTitle: o.title || "",
        description: o.description || "",
        tags: o.tags || [],
      },
    };
  };
  providers.voiceover = async (job) => {
    const result = await generateVoiceover(job.context, { fetchImpl, env, deadlineAt: job.deadlineAt || null });
    const stored = await storeVoiceoverAudio(
      { clientId: job.context.video.clientId, videoId: job.context.video.id, audio: result.audio },
      { fetchImpl, env },
    );
    return {
      ...result,
      output: {
        provider: result.provider, voice: result.voice,
        durationSeconds: result.durationSeconds, characters: result.characters,
        chunks: result.chunks, audioStorage: stored.audioStorage,
      },
      videoPatch: {
        voiceoverProvider: result.provider,
        voiceoverModel: result.model,
        voiceoverVoice: result.voice,
        voiceoverDurationSeconds: result.durationSeconds,
        voiceoverCharacters: result.characters,
        voiceoverCostUsd: result.costUsd,
        voiceoverGeneratedAt: new Date().toISOString(),
        audioPath: stored.audioPath,
        audioData: stored.audioData,
        audioStorage: stored.audioStorage,
        audioBytes: stored.audioBytes,
      },
    };
  };
  providers.images = async (job) => {
    const result = await generateImages(job.context, { fetchImpl, env, deadlineAt: job.deadlineAt || null });
    const stored = await storeImages(
      { clientId: job.context.video.clientId, videoId: job.context.video.id, images: result.images },
      { fetchImpl, env },
    );
    return {
      ...result,
      output: {
        provider: result.provider, scenes: stored.length,
        promptProvider: result.promptProvider, visualStyle: result.visualStyle,
        fallbackReason: result.fallbackReason,
      },
      videoPatch: {
        images: stored,
        imagesProvider: result.provider,
        imagesModel: result.model,
        imagesCostUsd: result.costUsd,
        imagesGeneratedAt: new Date().toISOString(),
        imagesFallbackReason: result.fallbackReason,
        thumbnailImageIndex: 0,
      },
    };
  };
  providers.editing = async (job) => renderVideo(job.context, {
    fetchImpl, env, execImpl: renderExecImpl,
  });
  providers.keywords_captions = async (job) => {
    const result = await generateSeo(job.context, { fetchImpl, env, deadlineAt: job.deadlineAt || null });
    const o = result.output;
    return {
      ...result,
      videoPatch: {
        seoTitle: o.seoTitle,
        description: o.description,
        tags: o.tags,
        captionsText: o.captionsText,
        pinnedComment: o.pinnedComment,
        thumbnailTexts: o.thumbnailTexts,
        seoProvider: result.provider,
        seoModel: result.model,
        seoTokens: result.tokens,
        seoCostUsd: result.costUsd,
        seoGeneratedAt: new Date().toISOString(),
      },
    };
  };
  return providers;
}

async function runProvider(providers, job, video, client, recentTitles = [], deadlineAt = null) {
  const provider = providers[video.stage];
  if (!provider) return { error: new Error(`No provider for stage "${video.stage}"`) };
  try {
    const result = await provider({
      id: job.id, videoId: video.id, title: video.title, deadlineAt,
      keyword: video.keyword, stage: video.stage,
      context: { client: client || {}, video, recentTitles },
    });
    return {
      output: result.output, costUsd: result.costUsd || 0,
      label: result.label || "Mock", videoPatch: result.videoPatch || {},
      queuedForWorker: Boolean(result.queuedForWorker),
    };
  } catch (error) {
    const status = aiStatus();
    return { error, label: video.stage === "images"
      ? (status.imageLabel || "Mock")
      : video.stage === "editing" ? "FFmpeg render"
      : status.connected && ["idea", "script", "voiceover", "keywords_captions"].includes(video.stage) ? "Gemini" : "Mock" };
  }
}

const VIDEO_PATCH_COLUMNS = {
  title: "title", keyword: "keyword", ideaTitle: "idea_title",
  titleOptions: "title_options", hook: "hook", outline: "outline",
  scriptText: "script_text", scriptProvider: "script_provider",
  scriptModel: "script_model", scriptTokens: "script_tokens",
  scriptCostUsd: "script_cost_usd", scriptGeneratedAt: "script_generated_at",
  changeNote: "change_note", seoTitle: "seo_title",
  description: "description", tags: "tags", captionsText: "captions_text",
  pinnedComment: "pinned_comment", thumbnailTexts: "thumbnail_texts",
  seoProvider: "seo_provider", seoModel: "seo_model",
  seoTokens: "seo_tokens", seoCostUsd: "seo_cost_usd",
  seoGeneratedAt: "seo_generated_at",
  voiceoverProvider: "voiceover_provider", voiceoverModel: "voiceover_model",
  voiceoverVoice: "voiceover_voice",
  voiceoverDurationSeconds: "voiceover_duration_seconds",
  voiceoverCharacters: "voiceover_characters",
  voiceoverCostUsd: "voiceover_cost_usd",
  voiceoverGeneratedAt: "voiceover_generated_at",
  audioPath: "audio_path", audioData: "audio_data",
  audioStorage: "audio_storage", audioBytes: "audio_bytes",
  images: "images", imagesProvider: "images_provider",
  imagesModel: "images_model", imagesCostUsd: "images_cost_usd",
  imagesGeneratedAt: "images_generated_at",
  imagesFallbackReason: "images_fallback_reason",
  thumbnailImageIndex: "thumbnail_image_index",
  renderedVideoPath: "rendered_video_path",
  renderedVideoData: "rendered_video_data",
  renderedVideoStorage: "rendered_video_storage",
  renderedVideoBytes: "rendered_video_bytes",
  renderedVideoDurationSeconds: "rendered_video_duration_seconds",
  renderedVideoProvider: "rendered_video_provider",
  renderedVideoStatus: "rendered_video_status",
  renderedVideoError: "rendered_video_error",
  renderedVideoGeneratedAt: "rendered_video_generated_at",
  renderedCaptionsPath: "rendered_captions_path",
};

function emptySummary(mode) {
  return {
    mode, processed: 0, advanced: 0, paused: 0, retried: 0, failed: 0,
    done: 0, gated: 0, queued: 0, errors: [],
  };
}

/** Record a per-job error in the summary so the admin run result and
 *  last-run card show the exact failure, not a bare banner. */
function noteError(summary, video, stage, message, outcome, nextAttemptAt = null) {
  summary.errors.push({
    videoId: video?.id ?? null,
    title: video?.title || null,
    stage, message: sanitizeAiError(message), outcome,
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
  });
}

function tally(summary, outcome) {
  summary.processed += 1;
  if (outcome in summary) summary[outcome] += 1;
}

/* ---------------- queue diagnostics ---------------- */

/** Light rows for queueDiagnostics from Postgres. */
async function postgresDiagnostics(db) {
  const [clients, videos, jobs] = await Promise.all([
    db.query("SELECT id, status, quota, email_verified_at, current_period_end FROM clients"),
    db.query("SELECT id, client_id, stage, approval_status, rendered_video_status, created_at FROM videos"),
    db.query("SELECT video_id, status, next_attempt_at FROM jobs"),
  ]);
  return queueDiagnostics({
    clients: clients.rows.map((r) => ({
      id: Number(r.id), status: r.status, quota: r.quota,
      emailVerifiedAt: r.email_verified_at ? new Date(r.email_verified_at).toISOString() : null,
      currentPeriodEnd: r.current_period_end ? new Date(r.current_period_end).toISOString() : null,
    })),
    videos: videos.rows.map((r) => ({
      id: Number(r.id), clientId: Number(r.client_id), stage: r.stage,
      approvalStatus: r.approval_status, renderedVideoStatus: r.rendered_video_status,
      createdAt: new Date(r.created_at).toISOString(),
    })),
    jobs: jobs.rows.map((r) => ({
      videoId: Number(r.video_id), status: r.status,
      nextAttemptAt: r.next_attempt_at ? new Date(r.next_attempt_at).toISOString() : null,
    })),
  }, { serverless: isServerlessRuntime() });
}

function demoDiagnostics(store) {
  return queueDiagnostics(
    { clients: store.clients, videos: store.videos, jobs: store.jobs },
    { serverless: isServerlessRuntime() },
  );
}

/* ---------------- Postgres queue ---------------- */

async function processPostgres(limit, providers, { videoId = null, timeBudgetMs = null } = {}) {
  const db = getPool();
  await ensureSchema(db);
  const summary = emptySummary("postgres");
  await repairPlaceholderVideos(db);

  // Recover jobs a crashed/timed-out run left in `running`.
  await db.query(
    `UPDATE jobs SET status='queued', updated_at=now()
     WHERE status='running' AND updated_at < now() - ($1 || ' minutes')::interval`,
    [String(staleRunningMinutes())],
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

  // Multi-stage chaining: a job that advances stays claimable in the
  // same pass, so one engine run can take a video idea -> published.
  // Jobs that pause (opt-in review), retry, fail, finish, or queue for
  // the worker host are excluded for the rest of the pass. `limit`
  // caps total stage-steps; the time budget caps wall-clock.
  const startedAt = Date.now();
  const budgetMs = timeBudgetMs ?? (isServerlessRuntime() ? SERVERLESS_TIME_BUDGET_MS : Infinity);
  const deadlineAt = isServerlessRuntime() ? startedAt + SERVERLESS_PASS_DEADLINE_MS : null;
  const excludedIds = [];
  for (let i = 0; i < limit; i += 1) {
    if (Date.now() - startedAt > budgetMs) break;
    // Atomic claim: one queued job, locked so parallel runs skip it.
    // Ordered by job updated_at (round-robin): a job that just
    // advanced goes behind untouched queued jobs, so one slow
    // long-form video cannot starve newer idea-stage jobs.
    // Videos awaiting the creator's opt-in script review never run.
    const { rows } = await db.query(
      `UPDATE jobs SET status='running', attempts=attempts+1, updated_at=now()
       WHERE id = (
         SELECT j.id FROM jobs j
         JOIN videos v ON v.id = j.video_id
         JOIN clients c ON c.id = v.client_id
         WHERE j.status='queued'
           AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
           AND v.approval_status <> 'pending'
           AND NOT ($3::boolean AND v.stage='editing'
                    AND COALESCE(v.rendered_video_status, '')='queued_for_worker')
           AND NOT (j.id = ANY($1::bigint[]))
           AND ($4::bigint IS NULL OR v.id = $4)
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
         ORDER BY j.updated_at, j.id
         FOR UPDATE OF j SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [excludedIds, String(PAST_DUE_GRACE_DAYS), isServerlessRuntime(), videoId],
    );
    const claimed = rows[0];
    if (!claimed) break;

    // Per-job isolation: one job's unexpected failure (provider,
    // persist, missing column…) is recorded on that job and the pass
    // continues with the others — it never fails the whole run.
    let videoForError = null;
    try {
    const videoRow = (await db.query("SELECT * FROM videos WHERE id=$1", [claimed.video_id])).rows[0];
    if (!videoRow) {
      await db.query(
        "UPDATE jobs SET status='failed', last_error='Video row missing', updated_at=now() WHERE id=$1",
        [claimed.id],
      );
      tally(summary, "failed");
      noteError(summary, { id: Number(claimed.video_id) }, claimed.current_stage, "Video row missing", "failed");
      excludedIds.push(Number(claimed.id));
      continue;
    }
    const video = {
      id: Number(videoRow.id), clientId: Number(videoRow.client_id),
      title: videoRow.title, keyword: videoRow.keyword, stage: videoRow.stage,
      approvalStatus: videoRow.approval_status,
      format: videoRow.format || "long",
      topicDirection: videoRow.topic_direction || "",
      ideaTitle: videoRow.idea_title || "", hook: videoRow.hook || "",
      outline: videoRow.outline || [], scriptText: videoRow.script_text || "",
      changeNote: videoRow.change_note || "", notes: videoRow.notes || "",
      seoTitle: videoRow.seo_title || "", description: videoRow.description || "",
      tags: videoRow.tags || [], captionsText: videoRow.captions_text || "",
      voiceoverProvider: videoRow.voiceover_provider || null,
      voiceoverDurationSeconds: videoRow.voiceover_duration_seconds == null
        ? null : Number(videoRow.voiceover_duration_seconds),
      audioPath: videoRow.audio_path || null,
      audioData: videoRow.audio_data || null,
      audioStorage: videoRow.audio_storage || null,
      images: videoRow.images || [],
      imagesProvider: videoRow.images_provider || null,
      renderedVideoStatus: videoRow.rendered_video_status || null,
    };
    videoForError = video;
    const clientRow = (await db.query(
      "SELECT name, channel_name, niche, voice_style, voice_name, visual_style, topics_to_avoid, approval_mode FROM clients WHERE id=$1",
      [video.clientId],
    )).rows[0] || {};
    const clientContext = {
      name: clientRow.name || "", channelName: clientRow.channel_name || "",
      niche: clientRow.niche || "", voiceStyle: clientRow.voice_style || "",
      voiceName: clientRow.voice_name || "Kore",
      visualStyle: clientRow.visual_style || "cinematic",
      topicsToAvoid: clientRow.topics_to_avoid || "",
      approvalMode: normalizeApprovalMode(clientRow.approval_mode),
    };
    // Slow-stage start guard: don't begin voiceover/images/editing
    // too late in a serverless pass to finish inside the 60s cap
    // (editing gets the stricter render deadline). Hand the claim
    // back (attempt not consumed), exclude it this pass, and let
    // other queued jobs use the remaining budget.
    const slowDeadline = video.stage === "editing"
      ? SERVERLESS_RENDER_START_DEADLINE_MS
      : AI_TEXT_STAGES.includes(video.stage)
        ? SERVERLESS_AI_STAGE_DEADLINE_MS
        : SERVERLESS_SLOW_STAGE_DEADLINE_MS;
    if (isServerlessRuntime()
      && (SLOW_STAGES.includes(video.stage) || AI_TEXT_STAGES.includes(video.stage))
      && Date.now() - startedAt > slowDeadline) {
      await db.query(
        "UPDATE jobs SET status='queued', attempts=GREATEST(attempts-1, 0), updated_at=now() WHERE id=$1",
        [claimed.id],
      );
      excludedIds.push(Number(claimed.id));
      continue;
    }
    const job = { id: Number(claimed.id), attempts: claimed.attempts, transientAttempts: claimed.transient_attempts || 0 };
    // Idea stage: recent titles so the AI invents a fresh topic
    // instead of repeating what the channel just covered.
    let recentTitles = [];
    if (video.stage === "idea") {
      const { rows: recentRows } = await db.query(
        `SELECT title FROM videos
         WHERE client_id=$1 AND id<>$2 AND title<>$3 AND title<>''
         ORDER BY created_at DESC, id DESC LIMIT 10`,
        [video.clientId, video.id, PLACEHOLDER_VIDEO_TITLE],
      );
      recentTitles = recentRows.map((r) => r.title);
    }
    const result = await runProvider(providers, job, video, clientContext, recentTitles, deadlineAt);
    const t = transition(job, video, result, clientContext);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE jobs SET status=$2, current_stage=$3, attempts=$4, last_error=$5,
           cost_usd=cost_usd+$6, transient_attempts=$7, next_attempt_at=$8,
           updated_at=now() WHERE id=$1`,
        [claimed.id, t.jobStatus, t.jobStage, t.attempts, t.lastError, t.costDelta,
         t.transientAttempts || 0, t.nextAttemptAt || null],
      );
      await client.query(
        `UPDATE videos SET stage=$2, approval_status=$3,
           published_at=CASE WHEN $4 THEN COALESCE(published_at, now()) WHEN $2='idea' THEN NULL ELSE published_at END,
           updated_at=now() WHERE id=$1`,
        [video.id, t.videoStage, t.approvalStatus, t.published],
      );
      const patchEntries = Object.entries(t.videoPatch || {})
        .filter(([key]) => VIDEO_PATCH_COLUMNS[key]);
      if (patchEntries.length) {
        const sets = patchEntries.map(([key], i) => `${VIDEO_PATCH_COLUMNS[key]}=$${i + 2}`);
        const values = patchEntries.map(([key, value]) =>
          ["titleOptions", "outline", "tags", "thumbnailTexts", "images"].includes(key) ? JSON.stringify(value || []) : value);
        await client.query(
          `UPDATE videos SET ${sets.join(", ")}, updated_at=now() WHERE id=$1`,
          [video.id, ...values],
        );
      }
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
    if (["retried", "failed"].includes(t.outcome) && t.lastError) {
      noteError(summary, video, video.stage, t.lastError, t.outcome, t.nextAttemptAt);
    }
    if (t.outcome !== "advanced") excludedIds.push(Number(claimed.id));
    // One FFmpeg render per serverless pass: a Short render can take
    // most of the 60s function budget on its own.
    if (isServerlessRuntime() && video.stage === "editing"
      && ["advanced", "queued"].includes(t.outcome)) break;
    } catch (error) {
      const f = failureOutcome(
        { attempts: claimed.attempts, transientAttempts: claimed.transient_attempts || 0 },
        error,
      );
      const { message, outcome } = f;
      console.error("[engine] job failed", {
        jobId: Number(claimed.id), videoId: Number(claimed.video_id),
        stage: videoForError?.stage || claimed.current_stage, message,
      });
      await db.query(
        `UPDATE jobs SET status=$2, last_error=$3, attempts=$4,
           transient_attempts=$5, next_attempt_at=$6, updated_at=now() WHERE id=$1`,
        [claimed.id, f.jobStatus, message, f.attempts, f.transientAttempts, f.nextAttemptAt],
      );
      if (videoForError) {
        await db.query(
          "INSERT INTO activity (client_id, video_id, type, message) VALUES ($1,$2,'stage_failed',$3)",
          [videoForError.clientId, videoForError.id,
           f.transient && !f.exhausted
             ? `${STAGE_LABELS[videoForError.stage] || videoForError.stage} hit a transient provider error for "${videoForError.title}" (retry ${f.transientAttempts}/${MAX_TRANSIENT_ATTEMPTS}, next try in ~${f.delayMinutes}m): ${message}`
             : `${STAGE_LABELS[videoForError.stage] || videoForError.stage} failed for "${videoForError.title}" (attempt ${claimed.attempts}/${MAX_ATTEMPTS})${f.exhausted ? "" : ", will retry"}: ${message}`],
        ).catch(() => null);
      }
      tally(summary, outcome);
      noteError(summary, videoForError || { id: Number(claimed.video_id) },
        videoForError?.stage || claimed.current_stage, message, outcome, f.nextAttemptAt);
      excludedIds.push(Number(claimed.id));
    }
  }
  summary.diagnostics = await postgresDiagnostics(db);
  return summary;
}

/* ---------------- Demo queue (in-memory, labeled) ---------------- */

async function processDemo(limit, providers, { videoId = null, timeBudgetMs = null } = {}) {
  const store = ensureDemoJobs(demoStore());
  await repairPlaceholderVideos();
  const summary = emptySummary("demo");
  summary.gated = store.jobs.filter((j) => {
    if (j.status !== "queued") return false;
    const video = store.videos.find((v) => v.id === j.videoId);
    if (!video || video.approvalStatus === "pending") return false;
    const client = store.clients.find((c) => c.id === video.clientId);
    return !client || clientAccess(client).locked
      || !videoWithinQuota(video, store.videos, client.quota);
  }).length;
  const startedAt = Date.now();
  const budgetMs = timeBudgetMs ?? (isServerlessRuntime() ? SERVERLESS_TIME_BUDGET_MS : Infinity);
  const deadlineAt = isServerlessRuntime() ? startedAt + SERVERLESS_PASS_DEADLINE_MS : null;
  const excludedIds = new Set();
  for (let i = 0; i < limit; i += 1) {
    if (Date.now() - startedAt > budgetMs) break;
    // Round-robin by job updatedAt, mirroring the Postgres claim.
    const job = [...store.jobs]
      .sort((a, b) => String(a.updatedAt || "").localeCompare(String(b.updatedAt || ""))
        || a.id - b.id)
      .find((j) => {
      if (j.status !== "queued" || excludedIds.has(j.id)) return false;
      if (j.nextAttemptAt && new Date(j.nextAttemptAt).getTime() > Date.now()) return false;
      if (videoId != null && String(j.videoId) !== String(videoId)) return false;
      const video = store.videos.find((v) => v.id === j.videoId);
      if (!video || video.approvalStatus === "pending") return false;
      if (isServerlessRuntime() && video.stage === "editing"
        && video.renderedVideoStatus === "queued_for_worker") return false;
      const client = store.clients.find((c) => c.id === video.clientId);
      if (!client || clientAccess(client).locked) return false;
      return videoWithinQuota(video, store.videos, client.quota);
      });
    if (!job) break;
    const video = store.videos.find((v) => v.id === job.videoId);
    const slowDeadline = video.stage === "editing"
      ? SERVERLESS_RENDER_START_DEADLINE_MS
      : AI_TEXT_STAGES.includes(video.stage)
        ? SERVERLESS_AI_STAGE_DEADLINE_MS
        : SERVERLESS_SLOW_STAGE_DEADLINE_MS;
    if (isServerlessRuntime()
      && (SLOW_STAGES.includes(video.stage) || AI_TEXT_STAGES.includes(video.stage))
      && Date.now() - startedAt > slowDeadline) {
      excludedIds.add(job.id);
      continue;
    }
    const stageBefore = video.stage;
    const clientContext = store.clients.find((c) => c.id === video.clientId) || {};
    try {
    job.status = "running";
    job.attempts += 1;
    job.updatedAt = new Date().toISOString();
    const recentTitles = video.stage === "idea"
      ? recentVideoTitles(store.videos, video.clientId, video.id)
      : [];
    const result = await runProvider(providers, job, video, clientContext, recentTitles, deadlineAt);
    const t = transition(job, video, result, clientContext);
    job.status = t.jobStatus;
    job.currentStage = t.jobStage;
    job.attempts = t.attempts;
    job.transientAttempts = t.transientAttempts || 0;
    job.nextAttemptAt = t.nextAttemptAt || null;
    job.lastError = t.lastError;
    job.costUsd = Math.round((Number(job.costUsd || 0) + t.costDelta) * 10000) / 10000;
    job.updatedAt = new Date().toISOString();
    Object.assign(video, t.videoPatch || {});
    video.stage = t.videoStage;
    video.approvalStatus = t.approvalStatus;
    if (t.published && !video.publishedAt) video.publishedAt = new Date().toISOString();
    if (t.videoStage === "idea" && stageBefore !== "idea") video.publishedAt = null;
    store.activity.push({
      id: store.nextActivityId++, videoId: video.id, type: t.activityType,
      message: `[Demo] ${t.activity}`, createdAt: new Date().toISOString(),
    });
    tally(summary, t.outcome);
    if (["retried", "failed"].includes(t.outcome) && t.lastError) {
      noteError(summary, video, stageBefore, t.lastError, t.outcome, t.nextAttemptAt);
    }
    if (t.outcome !== "advanced") excludedIds.add(job.id);
    if (isServerlessRuntime() && stageBefore === "editing"
      && ["advanced", "queued"].includes(t.outcome)) break;
    } catch (error) {
      const f = failureOutcome(job, error);
      const { message, outcome } = f;
      console.error("[engine] job failed", {
        jobId: job.id, videoId: video.id, stage: stageBefore, message,
      });
      job.status = f.jobStatus;
      job.attempts = f.attempts;
      job.transientAttempts = f.transientAttempts;
      job.nextAttemptAt = f.nextAttemptAt;
      job.lastError = message;
      job.updatedAt = new Date().toISOString();
      try { store.activity.push({
        id: store.nextActivityId++, videoId: video.id, type: "stage_failed",
        message: f.transient && !f.exhausted
          ? `[Demo] ${STAGE_LABELS[stageBefore] || stageBefore} hit a transient provider error for "${video.title}" (retry ${f.transientAttempts}/${MAX_TRANSIENT_ATTEMPTS}, next try in ~${f.delayMinutes}m): ${message}`
          : `[Demo] ${STAGE_LABELS[stageBefore] || stageBefore} failed for "${video.title}" (attempt ${job.attempts}/${MAX_ATTEMPTS})${f.exhausted ? "" : ", will retry"}: ${message}`,
        createdAt: new Date().toISOString(),
      }); } catch { /* activity is best-effort */ }
      tally(summary, outcome);
      noteError(summary, video, stageBefore, message, outcome, f.nextAttemptAt);
      excludedIds.add(job.id);
    }
  }
  summary.diagnostics = demoDiagnostics(store);
  return summary;
}

/**
 * Run one bounded pass over the queue: at most `limit` stage-steps,
 * chaining each video through multiple stages (idea -> ... ->
 * published) until it pauses for the creator's opt-in script review,
 * retries/fails, queues for the worker host, or the pass time budget
 * runs out. `videoId` restricts the pass to one video (the immediate
 * trigger after Generate). Returns
 * { mode, processed, advanced, paused, retried, failed, done, gated,
 *   queued, diagnostics } where `processed` counts stage-steps.
 */
export async function processQueue({
  limit = DEFAULT_STEP_LIMIT, providers = createProviders(),
  videoId = null, timeBudgetMs = null,
} = {}) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || DEFAULT_STEP_LIMIT));
  const options = { videoId: videoId == null ? null : Number(videoId), timeBudgetMs };
  const startedAt = new Date().toISOString();
  try {
    const summary = dbMode() === "postgres"
      ? await processPostgres(bounded, providers, options)
      : await processDemo(bounded, providers, options);
    await recordEngineLastRun({
      at: startedAt, ok: summary.errors.length === 0,
      processed: summary.processed, advanced: summary.advanced,
      paused: summary.paused, retried: summary.retried,
      failed: summary.failed, done: summary.done, gated: summary.gated,
      errors: summary.errors.slice(0, 10), fatalError: null,
    }).catch(() => null); // recording must never fail a completed run
    return summary;
  } catch (error) {
    // Fatal (queue itself unreachable etc.): persist the exact error
    // for the admin card, log safely, then rethrow so the route can
    // return it verbatim instead of a bare "Engine run failed".
    const message = sanitizeAiError(error);
    console.error("[engine] run failed", { message });
    await recordEngineLastRun({
      at: startedAt, ok: false, processed: 0, advanced: 0, paused: 0,
      retried: 0, failed: 0, done: 0, gated: 0, errors: [],
      fatalError: message,
    }).catch(() => null);
    throw error;
  }
}

/** Persist last engine pass outcome (settings table / demo store). */
async function recordEngineLastRun(record) {
  await setAppSetting("engine_last_run", record);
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
    const ai = aiStatus();
    return { mode: "postgres", counts, activity, providers: ai.provider, ai, diagnostics: await postgresDiagnostics(db), engineLastRun: await getAppSetting("engine_last_run").catch(() => null) };
  }
  const store = ensureDemoJobs(demoStore());
  const ai = aiStatus();
  return {
    mode: "demo",
    counts: jobCounts(store.jobs),
    diagnostics: demoDiagnostics(store),
    activity: [...store.activity].slice(-12).reverse(),
    providers: ai.provider,
    ai,
    engineLastRun: store.appSettings?.engine_last_run || null,
  };
}

/**
 * Immediate trigger after Generate video: run a bounded pass for the
 * new video so subscribed creators see production start at once, with
 * no admin step. Returns the engine summary, or null when the pass
 * could not run — the job stays queued for cron / Run engine either
 * way, so generation is never lost.
 */
export async function triggerVideoProcessing(videoId) {
  try {
    return await processQueue({ videoId });
  } catch {
    return null;
  }
}
