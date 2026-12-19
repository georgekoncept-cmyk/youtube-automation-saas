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
  long: { label: "Long-form", targetMinutes: "8-12 minutes", targetWords: "1200-1600 words", maxOutputTokens: 4096 },
  short: { label: "Short", targetMinutes: "45-60 seconds", targetWords: "130-160 words", maxOutputTokens: 1024 },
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
