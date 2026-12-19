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
 * Access state derived from subscription status.
 * active -> full; past_due within grace (7 days after period end, or when
 * period end unknown) -> full with banner; everything else locked.
 * Manual legacy statuses: prospect/paused/cancelled are locked for portal
 * self-serve clients, but admin-managed active clients keep access.
 */
export function clientAccess(client, now = new Date()) {
  if (!client) return { locked: true, reason: "not_found", banner: null };
  if (client.status === "active") return { locked: false, reason: "active", banner: null };
  if (client.status === "past_due") {
    const end = client.currentPeriodEnd ? new Date(client.currentPeriodEnd) : null;
    const graceEnd = end ? new Date(end.getTime() + PAST_DUE_GRACE_DAYS * 86400000) : null;
    if (!graceEnd || now <= graceEnd) {
      return { locked: false, reason: "past_due_grace", banner: "Your last payment failed. Please update your card to keep videos publishing.", graceEndsAt: graceEnd?.toISOString() || null };
    }
    return { locked: true, reason: "past_due_expired", banner: null, graceEndsAt: graceEnd.toISOString() };
  }
  if (client.status === "cancelled" && client.currentPeriodEnd && now <= new Date(client.currentPeriodEnd)) {
    return { locked: false, reason: "cancelled_until_period_end", banner: "Your subscription is cancelled and stays active until the end of the paid period." };
  }
  return { locked: true, reason: client.status || "inactive", banner: null };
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
