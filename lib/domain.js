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
  return {
    monthlyPrice: founding ? FOUNDING_PRICE : base.price,
    quota: base.quota,
    setupFee: founding ? 0 : SETUP_FEE,
  };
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
    foundingUsed: clients.filter((c) => c.founding).length,
    foundingLimit: FOUNDING_LIMIT,
  };
}

export function quotaUsed(clientId, videos, now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  return videos.filter(
    (v) => String(v.clientId) === String(clientId) && String(v.createdAt || "").startsWith(month),
  ).length;
}
