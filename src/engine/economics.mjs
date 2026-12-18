import { PLAN_QUOTAS, PLAN_PRICES_USD } from "./stages.mjs";

/** Can this client start another video this month under their plan quota? */
export function canCreateJob({ plan, videosStartedThisMonth }) {
  const quota = PLAN_QUOTAS[plan];
  if (quota === undefined) throw new Error(`Unknown plan: ${plan}`);
  return videosStartedThisMonth < quota;
}

/**
 * Margin guardrail: what a client leaves after direct per-video AI/render costs.
 * Use it before quoting — e.g. Growth at $500 with 8 videos must keep direct
 * cost well under $62.50/video, and the working target is under ~$20/video.
 */
export function estimateMargin({ plan, costPerVideoUsd, monthlyPriceUsd = null }) {
  const quota = PLAN_QUOTAS[plan];
  if (quota === undefined) throw new Error(`Unknown plan: ${plan}`);
  const price = monthlyPriceUsd ?? PLAN_PRICES_USD[plan];
  const directCostUsd = roundMoney(quota * costPerVideoUsd);
  const grossMarginUsd = roundMoney(price - directCostUsd);
  return {
    plan,
    videosPerMonth: quota,
    monthlyPriceUsd: price,
    costPerVideoUsd,
    directCostUsd,
    grossMarginUsd,
    grossMarginPct: price === 0 ? 0 : Math.round((grossMarginUsd / price) * 1000) / 10,
    breakEvenCostPerVideoUsd: roundMoney(price / quota),
  };
}

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}
