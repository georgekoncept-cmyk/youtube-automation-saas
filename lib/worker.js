import { clientAccess, isPlaceholderVideoTitle, PAST_DUE_GRACE_DAYS, PLACEHOLDER_VIDEO_TITLE, queueDiagnostics, recentVideoTitles, STAGES, STAGE_LABELS, videoWithinQuota } from "./domain.js";
import {
  dbMode, getPool, ensureSchema, demoStore, ensureDemoJobs, jobCounts,
} from "./db.js";
import { createMockProviders } from "../src/engine/providers.mjs";
import { aiStatus, generateIdea, generateScript, generateSeo, sanitizeAiError } from "./ai.js";
import { generateVoiceover, storeVoiceoverAudio } from "./voiceover.js";
import { generateImages, storeImages } from "./images.js";
import { isServerlessRuntime, renderVideo } from "./render.js";

/**
 * Built-in automation worker (no Redis, no paid queue — free-tier safe).
 *
 * The `jobs` table in Postgres IS the queue. Each pass claims queued jobs
 * atomically (FOR UPDATE SKIP LOCKED, so concurrent runs never double-claim),
 * runs ONE stage per job, and persists every transition to jobs + videos +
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
const STALE_RUNNING_MINUTES = 15;

const nextStage = (stage) => STAGES[STAGES.indexOf(stage) + 1] || null;

/**
 * Pure transition: given a claimed job + its video and a provider result
 * (or error), decide the persisted outcome. Exported for tests.
 * job.attempts is already incremented by the claim.
 */
export function transition(job, video, result) {
  const stage = video.stage;
  const label = result.label || "Mock";
  if (result.error) {
    const message = sanitizeAiError(result.error);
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
        ? `${label} ${STAGE_LABELS[stage]} failed for "${video.title}" after ${job.attempts} attempts: ${message}`
        : `${label} ${STAGE_LABELS[stage]} failed for "${video.title}" (attempt ${job.attempts}/${MAX_ATTEMPTS}), will retry: ${message}`,
      videoPatch: stage === "editing"
        ? { renderedVideoStatus: "failed", renderedVideoError: message }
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
      activity: `${label} script ready for "${videoPatch.ideaTitle || video.title}" — waiting on approval.`,
      videoPatch,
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
    approvalStatus: video.approvalStatus,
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
    const result = await generateIdea(job.context, { fetchImpl, env });
    const o = result.output;
    // Title is optional at request time: the generated title replaces
    // only the placeholder. A title the creator typed is kept exactly
    // (the AI's alternatives stay as title options), and a typed
    // keyword is likewise never overwritten.
    const typedTitle = isPlaceholderVideoTitle(job.context.video.title)
      ? "" : String(job.context.video.title).trim();
    const finalTitle = typedTitle || o.title;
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
    const result = await generateScript(job.context, { fetchImpl, env });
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
    const result = await generateVoiceover(job.context, { fetchImpl, env });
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
    const result = await generateImages(job.context, { fetchImpl, env });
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
    const result = await generateSeo(job.context, { fetchImpl, env });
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

async function runProvider(providers, job, video, client, recentTitles = []) {
  const provider = providers[video.stage];
  if (!provider) return { error: new Error(`No provider for stage "${video.stage}"`) };
  try {
    const result = await provider({
      id: job.id, videoId: video.id, title: video.title,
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
  return { mode, processed: 0, advanced: 0, paused: 0, retried: 0, failed: 0, done: 0, gated: 0, queued: 0 };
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
    db.query("SELECT video_id, status FROM jobs"),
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
    jobs: jobs.rows.map((r) => ({ videoId: Number(r.video_id), status: r.status })),
  }, { serverless: isServerlessRuntime() });
}

function demoDiagnostics(store) {
  return queueDiagnostics(
    { clients: store.clients, videos: store.videos, jobs: store.jobs },
    { serverless: isServerlessRuntime() },
  );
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
           AND NOT ($3::boolean AND v.stage='editing'
                    AND COALESCE(v.rendered_video_status, '')='queued_for_worker')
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
      [processedIds, String(PAST_DUE_GRACE_DAYS), isServerlessRuntime()],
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
    const clientRow = (await db.query(
      "SELECT name, channel_name, niche, voice_style, voice_name, visual_style, topics_to_avoid FROM clients WHERE id=$1",
      [video.clientId],
    )).rows[0] || {};
    const clientContext = {
      name: clientRow.name || "", channelName: clientRow.channel_name || "",
      niche: clientRow.niche || "", voiceStyle: clientRow.voice_style || "",
      voiceName: clientRow.voice_name || "Kore",
      visualStyle: clientRow.visual_style || "cinematic",
      topicsToAvoid: clientRow.topics_to_avoid || "",
    };
    const job = { id: Number(claimed.id), attempts: claimed.attempts };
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
    const result = await runProvider(providers, job, video, clientContext, recentTitles);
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
    // One FFmpeg render per serverless pass: a Short render can take
    // most of the 60s function budget on its own.
    if (isServerlessRuntime() && video.stage === "editing"
      && ["advanced", "queued"].includes(t.outcome)) break;
  }
  summary.diagnostics = await postgresDiagnostics(db);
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
      if (isServerlessRuntime() && video.stage === "editing"
        && video.renderedVideoStatus === "queued_for_worker") return false;
      const client = store.clients.find((c) => c.id === video.clientId);
      if (!client || clientAccess(client).locked) return false;
      return videoWithinQuota(video, store.videos, client.quota);
    });
    if (!job) break;
    processedIds.add(job.id);
    const video = store.videos.find((v) => v.id === job.videoId);
    const stageBefore = video.stage;
    const clientContext = store.clients.find((c) => c.id === video.clientId) || {};
    job.status = "running";
    job.attempts += 1;
    job.updatedAt = new Date().toISOString();
    const recentTitles = video.stage === "idea"
      ? recentVideoTitles(store.videos, video.clientId, video.id)
      : [];
    const result = await runProvider(providers, job, video, clientContext, recentTitles);
    const t = transition(job, video, result);
    job.status = t.jobStatus;
    job.currentStage = t.jobStage;
    job.attempts = t.attempts;
    job.lastError = t.lastError;
    job.costUsd = Math.round((Number(job.costUsd || 0) + t.costDelta) * 10000) / 10000;
    job.updatedAt = new Date().toISOString();
    Object.assign(video, t.videoPatch || {});
    video.stage = t.videoStage;
    video.approvalStatus = t.approvalStatus;
    if (t.published && !video.publishedAt) video.publishedAt = new Date().toISOString();
    store.activity.push({
      id: store.nextActivityId++, videoId: video.id, type: t.activityType,
      message: `[Demo] ${t.activity}`, createdAt: new Date().toISOString(),
    });
    tally(summary, t.outcome);
    if (isServerlessRuntime() && stageBefore === "editing"
      && ["advanced", "queued"].includes(t.outcome)) break;
  }
  summary.diagnostics = demoDiagnostics(store);
  return summary;
}

/**
 * Run one bounded pass over the queue: at most `limit` jobs, one stage each.
 * Returns { mode, processed, advanced, paused, retried, failed, done }.
 */
export async function processQueue({ limit = 25, providers = createProviders() } = {}) {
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
    const ai = aiStatus();
    return { mode: "postgres", counts, activity, providers: ai.provider, ai, diagnostics: await postgresDiagnostics(db) };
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
  };
}
