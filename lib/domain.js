export const STAGES = [
  "idea",
  "script",
  "voiceover",
  "images",
  "video",
  "editing",
  "keywords_captions",
  "published",
];

export const STAGE_LABELS = {
  idea: "Video idea",
  script: "Script",
  voiceover: "Voiceover",
  images: "Images",
  video: "Video generation",
  editing: "Editing",
  keywords_captions: "Keywords & captions",
  published: "Published",
};

export const PLANS = {
  launch: { label: "Launch", price: 250, quota: 4 },
  growth: { label: "Growth", price: 500, quota: 8 },
  scale: { label: "Scale", price: 1000, quota: 16 },
};

export const VIDEO_FORMATS = {
  long: { label: "Long-form", targetMinutes: "8-12 minutes", targetWords: "1200-1600 words", maxOutputTokens: 8192 },
  short: { label: "Short", targetMinutes: "45-60 seconds", targetWords: "130-160 words", maxOutputTokens: 4096 },
};

export function normalizeVideoFormat(value, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error("Choose a video format: long or short.");
    return "long";
  }
  const format = String(value).trim().toLowerCase();
  if (!VIDEO_FORMATS[format]) {
    throw new Error(`Unknown video format "${value}". Use "long" or "short".`);
  }
  return format;
}

/**
 * Creators do not need a title or idea to request a video (George,
 * 2026-12-19): the idea stage invents both from the channel niche.
 * Until it runs, the video carries this placeholder title so every
 * list/card has something honest to show. The idea stage replaces
 * the placeholder with the generated title; a title the creator
 * actually typed is never overwritten.
 */
export const PLACEHOLDER_VIDEO_TITLE = "Untitled — generating idea…";

export function isPlaceholderVideoTitle(title) {
  const value = String(title || "").trim();
  return !value || value === PLACEHOLDER_VIDEO_TITLE;
}

/** Null-safe display title for pipeline/approvals/portal/schedule. */
export function videoDisplayTitle(video) {
  if (!video) return PLACEHOLDER_VIDEO_TITLE;
  if (!isPlaceholderVideoTitle(video.title)) return String(video.title).trim();
  const idea = String(video.ideaTitle || "").trim();
  return idea || PLACEHOLDER_VIDEO_TITLE;
}

/**
 * Most recent real titles for a client (newest first), excluding the
 * video being generated and placeholders. Fed to the idea prompt so
 * the AI does not repeat topics the channel just covered.
 */
export function recentVideoTitles(videos, clientId, excludeVideoId = null, limit = 10) {
  return (videos || [])
    .filter((v) => String(v.clientId) === String(clientId)
      && String(v.id) !== String(excludeVideoId)
      && !isPlaceholderVideoTitle(v.title))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
      || Number(b.id || 0) - Number(a.id || 0))
    .slice(0, limit)
    .map((v) => String(v.title).trim());
}

/**
 * Gemini TTS prebuilt voices (30, verified against Google's official
 * Gemini TTS docs 2026-12-19). The client picks one per channel; the
 * worker passes it as speechConfig.voiceConfig.voice.
 */
export const GEMINI_VOICES = [
  { name: "Achernar", characteristic: "Soft" },
  { name: "Achird", characteristic: "Friendly" },
  { name: "Algenib", characteristic: "Gravelly" },
  { name: "Algieba", characteristic: "Smooth" },
  { name: "Alnilam", characteristic: "Firm" },
  { name: "Aoede", characteristic: "Breezy" },
  { name: "Autonoe", characteristic: "Bright" },
  { name: "Callirrhoe", characteristic: "Easy-going" },
  { name: "Charon", characteristic: "Informative" },
  { name: "Despina", characteristic: "Smooth" },
  { name: "Enceladus", characteristic: "Breathy" },
  { name: "Erinome", characteristic: "Clear" },
  { name: "Fenrir", characteristic: "Excitable" },
  { name: "Gacrux", characteristic: "Mature" },
  { name: "Iapetus", characteristic: "Clear" },
  { name: "Kore", characteristic: "Firm" },
  { name: "Laomedeia", characteristic: "Upbeat" },
  { name: "Leda", characteristic: "Youthful" },
  { name: "Orus", characteristic: "Firm" },
  { name: "Puck", characteristic: "Upbeat" },
  { name: "Pulcherrima", characteristic: "Forward" },
  { name: "Rasalgethi", characteristic: "Informative" },
  { name: "Sadachbia", characteristic: "Lively" },
  { name: "Sadaltager", characteristic: "Knowledgeable" },
  { name: "Schedar", characteristic: "Even" },
  { name: "Sulafat", characteristic: "Warm" },
  { name: "Umbriel", characteristic: "Easy-going" },
  { name: "Vindemiatrix", characteristic: "Gentle" },
  { name: "Zephyr", characteristic: "Bright" },
  { name: "Zubenelgenubi", characteristic: "Casual" },
];

export const DEFAULT_VOICE_NAME = "Kore";

export function normalizeVoiceName(value, { required = false } = {}) {
  const raw = String(value || "").trim();
  if (!raw) {
    if (required) throw new Error("Choose a voiceover voice.");
    return DEFAULT_VOICE_NAME;
  }
  const match = GEMINI_VOICES.find(
    (voice) => voice.name.toLowerCase() === raw.toLowerCase(),
  );
  if (!match) {
    throw new Error(
      `Unknown voice "${raw}". Choose one of: ${GEMINI_VOICES.map((v) => v.name).join(", ")}.`,
    );
  }
  return match.name;
}

/** Visual styles for generated scene images (consistent per channel). */
export const VISUAL_STYLES = {
  cinematic: { label: "Cinematic", prompt: "cinematic film still, dramatic natural lighting, shallow depth of field, rich color grade" },
  photo: { label: "Photorealistic", prompt: "photorealistic, natural daylight, sharp detail, editorial photography" },
  illustration: { label: "Illustration", prompt: "clean modern digital illustration, bold shapes, soft gradients, editorial style" },
  animation3d: { label: "3D animation", prompt: "polished 3D animation render, soft studio lighting, friendly stylized characters and props" },
};
export const DEFAULT_VISUAL_STYLE = "cinematic";
export function normalizeVisualStyle(value, { required = false } = {}) {
  const raw = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!raw) {
    if (required) throw new Error("Choose a visual style.");
    return DEFAULT_VISUAL_STYLE;
  }
  const key = raw === "3d_animation" || raw === "3d" ? "animation3d" : raw;
  if (!VISUAL_STYLES[key]) throw new Error(`Unknown visual style "${value}". Use one of: ${Object.keys(VISUAL_STYLES).join(", ")}.`);
  return key;
}

/**
 * Approval model (George, 2026-12-19): subscribed creators get their
 * plan features automatically and generation is fully hands-off by
 * default — the admin never approves videos or grants access.
 * "auto" (default): script flows straight to voiceover, no pause.
 * "script": creator opted IN to reviewing scripts before voiceover;
 * only then does the pipeline pause, for THEIR approval (admin
 * approval stays an optional override, never required).
 * Legacy values ("none", "final", missing) normalize to "auto".
 */
export const APPROVAL_MODES = ["auto", "script"];
export const DEFAULT_APPROVAL_MODE = "auto";

export function normalizeApprovalMode(value) {
  return String(value || "").trim().toLowerCase() === "script" ? "script" : "auto";
}

export function requiresScriptReview(client) {
  return normalizeApprovalMode(client?.approvalMode) === "script";
}

export const SETUP_FEE = 250;
export const FOUNDING_PRICE = 350;
export const FOUNDING_LIMIT = 3;
export const MRR_GOAL = 1000;

export function clientPricing(plan, founding) {
  const base = PLANS[plan] || PLANS.growth;
  // Founding pricing is a Growth-only offer. Never apply $350 to other plans.
  const isFounding = Boolean(founding) && plan === "growth";
  return {
    monthlyPrice: isFounding ? FOUNDING_PRICE : base.price,
    quota: base.quota,
    setupFee: isFounding ? 0 : SETUP_FEE,
  };
}

export const PAST_DUE_GRACE_DAYS = 7;
export const FOUNDING_RESERVATION_MINUTES = 30;

/**
 * Access state derived from email verification + subscription status.
 *
 * - level "unverified": self-serve signup that has not entered the
 *   6-digit email code yet. No dashboard data at all (enforced in
 *   getPortalState); only the verification screen.
 * - level "preview": verified but not subscribed (pending_payment,
 *   past_due past grace, cancelled/expired, prospect/paused). The full
 *   dashboard is visible with real data, but features cannot be used
 *   until they subscribe — mutations return 403 subscription_required
 *   and the worker stays gated.
 * - level "full": active, past_due within grace, or cancelled until
 *   period end. Everything usable.
 *
 * `locked`/`canUse` mean "cannot use features / produce videos" and are
 * what the worker gates on. Only an explicit emailVerifiedAt === null
 * counts as unverified: legacy/plain records without the field (and
 * pre-feature rows backfilled by the migration) are treated as verified
 * so existing clients are never locked out.
 */
export function clientAccess(client, now = new Date()) {
  if (!client) {
    return { locked: true, canUse: false, level: "preview", reason: "not_found", banner: null };
  }
  if (client.emailVerifiedAt === null) {
    return { locked: true, canUse: false, level: "unverified", reason: "email_unverified", banner: null };
  }
  if (client.status === "active") {
    return { locked: false, canUse: true, level: "full", reason: "active", banner: null };
  }
  if (client.status === "past_due") {
    const end = client.currentPeriodEnd ? new Date(client.currentPeriodEnd) : null;
    const graceEnd = end ? new Date(end.getTime() + PAST_DUE_GRACE_DAYS * 86400000) : null;
    if (!graceEnd || now <= graceEnd) {
      return { locked: false, canUse: true, level: "full", reason: "past_due_grace", banner: "Your last payment failed. Please update your card to keep videos publishing.", graceEndsAt: graceEnd?.toISOString() || null };
    }
    return { locked: true, canUse: false, level: "preview", reason: "past_due_expired", banner: null, graceEndsAt: graceEnd.toISOString() };
  }
  if (client.status === "cancelled" && client.currentPeriodEnd && now <= new Date(client.currentPeriodEnd)) {
    return { locked: false, canUse: true, level: "full", reason: "cancelled_until_period_end", banner: "Your subscription is cancelled and stays active until the end of the paid period." };
  }
  return { locked: true, canUse: false, level: "preview", reason: client.status || "inactive", banner: null };
}

export function foundingSpotTaken(client, now = new Date()) {
  if (!client?.founding) return false;
  if (["active", "past_due"].includes(client.status)) return true;
  return Boolean(client.foundingReservedUntil && new Date(client.foundingReservedUntil) > now);
}

/** Quota = videos started (created) in the current month; first `quota`
 *  such videos (by creation order) are eligible, older in-production
 *  videos from prior months are grandfathered. */
export function videoWithinQuota(video, videos, quota, now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  if (!String(video.createdAt || "").startsWith(month)) return true;
  const sameMonth = videos
    .filter((v) => String(v.clientId) === String(video.clientId) && String(v.createdAt || "").startsWith(month))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id - b.id);
  const rank = sameMonth.findIndex((v) => v.id === video.id) + 1;
  return rank > 0 && rank <= quota;
}

export function summarize(clients, videos, now = new Date()) {
  const active = clients.filter((c) => c.status === "active");
  const mrr = active.reduce((sum, c) => sum + Number(c.monthlyPrice || 0), 0);
  const month = now.toISOString().slice(0, 7);
  const publishedThisMonth = videos.filter(
    (v) => v.stage === "published" && String(v.publishedAt || v.scheduledDate || "").startsWith(month),
  ).length;
  const approvalsWaiting = videos.filter((v) => v.approvalStatus === "pending").length;
  const today = now.toISOString().slice(0, 10);
  const upcomingPublishes = videos.filter(
    (v) => v.stage !== "published" && v.scheduledDate && v.scheduledDate >= today,
  ).length;
  return {
    mrr,
    mrrGoal: MRR_GOAL,
    mrrPct: Math.min(100, Math.round((mrr / MRR_GOAL) * 100)),
    activeClients: active.length,
    totalClients: clients.length,
    publishedThisMonth,
    approvalsWaiting,
    upcomingPublishes,
    foundingUsed: clients.filter((c) => foundingSpotTaken(c, now)).length,
    foundingLimit: FOUNDING_LIMIT,
  };
}

export function quotaUsed(clientId, videos, now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  return videos.filter(
    (v) => String(v.clientId) === String(clientId) && String(v.createdAt || "").startsWith(month),
  ).length;
}

/**
 * Images-stage provider selection. Gemini image generation has no
 * free tier (quota limit 0), so when a free Pexels key is present the
 * default ("auto") prefers Pexels stock photos and never burns a
 * doomed Gemini image call. IMAGE_PROVIDER=gemini forces Gemini
 * (paid-tier projects; a quota-0 response then falls back to Pexels
 * when a key is set, else labeled mock). IMAGE_PROVIDER=pexels or
 * mock force those. Unknown values behave as auto.
 */
export const IMAGE_PROVIDERS = ["auto", "pexels", "gemini", "mock"];

export function normalizeImageProvider(value) {
  const raw = String(value || "").trim().toLowerCase();
  return IMAGE_PROVIDERS.includes(raw) ? raw : "auto";
}

export function selectImageProvider(env = process.env) {
  const requested = normalizeImageProvider(env.IMAGE_PROVIDER);
  const pexelsConfigured = Boolean(String(env.PEXELS_API_KEY || "").trim());
  const geminiConfigured = Boolean(String(env.GEMINI_API_KEY || "").trim());
  let provider;
  if (requested === "mock") provider = "mock";
  else if (requested === "pexels") provider = pexelsConfigured ? "pexels" : "mock";
  else if (requested === "gemini") provider = geminiConfigured ? "gemini" : (pexelsConfigured ? "pexels" : "mock");
  else provider = pexelsConfigured ? "pexels" : (geminiConfigured ? "gemini" : "mock");
  return { requested, provider, pexelsConfigured, geminiConfigured };
}

/**
 * Why is the engine queue empty / what is blocked? Pure diagnostic
 * over clients+videos+jobs so the admin engine card and the run
 * result can explain themselves instead of "nothing to process"
 * (George's live test, 2026-12-19: his only client was a
 * pending_payment preview signup, so every job was gated silently).
 *
 * Returns counts plus human reasons with the fix for each. A queued
 * job is "runnable" only when its video is not waiting on approval,
 * its client can use features (verified + active/grace), it is
 * within the client's monthly quota, and it is not a long-form
 * render queued for the worker host (serverless only).
 */
export function queueDiagnostics({ clients = [], videos = [], jobs = [] } = {}, { now = new Date(), serverless = false } = {}) {
  const clientById = new Map(clients.map((c) => [String(c.id), c]));
  const videoById = new Map(videos.map((v) => [String(v.id), v]));
  const counts = {
    clients: clients.length,
    videos: videos.length,
    queued: 0, running: 0, pausedApproval: 0, failed: 0, done: 0,
    runnable: 0, blocked: 0, waitingApproval: 0, missingJobs: 0,
  };
  const blockedBy = new Map(); // code -> { count, statuses:Set }
  const block = (code, status) => {
    counts.blocked += 1;
    const entry = blockedBy.get(code) || { count: 0, statuses: new Set() };
    entry.count += 1;
    if (status) entry.statuses.add(status);
    blockedBy.set(code, entry);
  };

  for (const job of jobs) {
    if (job.status === "queued") counts.queued += 1;
    else if (job.status === "running") counts.running += 1;
    else if (job.status === "paused_approval") counts.pausedApproval += 1;
    else if (job.status === "failed") counts.failed += 1;
    else if (job.status === "done") counts.done += 1;
    if (job.status !== "queued") continue;
    const video = videoById.get(String(job.videoId));
    const client = video ? clientById.get(String(video.clientId)) : null;
    if (!video || !client) { block("orphan_job"); continue; }
    if (video.approvalStatus === "pending") continue; // counted below
    if (job.nextAttemptAt && new Date(job.nextAttemptAt).getTime() > now.getTime()) {
      block("retry_backoff", job.nextAttemptAt); continue;
    }
    if (serverless && video.stage === "editing" && video.renderedVideoStatus === "queued_for_worker") {
      block("queued_for_worker"); continue;
    }
    const access = clientAccess(client, now);
    if (access.level === "unverified") { block("email_unverified", client.status); continue; }
    if (access.locked) { block("client_not_active", client.status); continue; }
    if (!videoWithinQuota(video, videos, client.quota, now)) { block("quota_reached"); continue; }
    counts.runnable += 1;
  }
  counts.waitingApproval = videos.filter((v) => v.approvalStatus === "pending").length;
  const jobVideoIds = new Set(jobs.map((j) => String(j.videoId)));
  counts.missingJobs = videos.filter(
    (v) => v.stage !== "published" && !jobVideoIds.has(String(v.id)),
  ).length;

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const reasons = [];
  if (counts.videos === 0) {
    reasons.push({
      code: "no_videos", count: 0,
      message: "No videos yet — go to Pipeline → + Generate video (no title or idea needed), then run the engine.",
    });
  }
  if (counts.waitingApproval > 0) {
    reasons.push({
      code: "waiting_approval", count: counts.waitingApproval,
      message: `${plural(counts.waitingApproval, "video")} waiting on the creator's optional script review (they opted in under Settings) — they approve in their own dashboard; admin approval is never required.`,
    });
  }
  for (const [code, { count, statuses }] of blockedBy) {
    const statusList = [...statuses].join(", ");
    if (code === "client_not_active") {
      reasons.push({
        code, count,
        message: `${plural(count, "queued video")} blocked: client not active (${statusList}) — preview/unsubscribed clients cannot produce videos. Paying subscribers activate automatically via the Polar webhook; “Activate for testing” in the Clients tab is pre-launch testing only.`,
      });
    } else if (code === "email_unverified") {
      reasons.push({
        code, count,
        message: `${plural(count, "queued video")} blocked: client email not verified yet — they must enter the 6-digit code (testing only: “Activate for testing” in the Clients tab also marks them verified).`,
      });
    } else if (code === "quota_reached") {
      reasons.push({
        code, count,
        message: `${plural(count, "queued video")} blocked: monthly quota reached for their plan — they run next month or after a plan upgrade.`,
      });
    } else if (code === "retry_backoff") {
      const earliest = [...statuses].sort()[0];
      const mins = Math.max(1, Math.ceil((new Date(earliest).getTime() - now.getTime()) / 60000));
      reasons.push({
        code, count,
        message: `${plural(count, "video")} retrying after a transient provider error (e.g. Gemini high demand) — next try in ~${mins}m. Normal attempts are not consumed; Run engine after that time, or use Retry this stage on the card to try immediately.`,
      });
    } else if (code === "queued_for_worker") {
      reasons.push({
        code, count,
        message: `${plural(count, "long-form render")} queued for the worker host — Vercel's 60s limit cannot finish them; run npm run worker on a long-running host.`,
      });
    } else {
      reasons.push({
        code, count,
        message: `${plural(count, "queued job")} blocked: missing video/client record.`,
      });
    }
  }
  if (counts.failed > 0) {
    reasons.push({
      code: "failed", count: counts.failed,
      message: `${plural(counts.failed, "job")} failed after retries — check the video card in Pipeline for the error.`,
    });
  }
  if (counts.missingJobs > 0) {
    reasons.push({
      code: "missing_jobs", count: counts.missingJobs,
      message: `${plural(counts.missingJobs, "video")} had no queue job — one is backfilled automatically on the next engine run.`,
    });
  }
  if (counts.runnable === 0 && counts.videos > 0 && reasons.length === 0) {
    reasons.push({
      code: "all_done", count: 0,
      message: "Everything is published/done — generate a new video to keep the pipeline moving.",
    });
  }
  return {
    counts,
    reasons,
    headline: counts.runnable > 0
      ? `${plural(counts.runnable, "job")} ready to run.`
      : reasons[0]?.message || "Queue is empty.",
  };
}
