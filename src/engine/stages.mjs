/** The 8 pipeline stages, in order. `published` is terminal. */
export const STAGES = Object.freeze([
  "idea",
  "script",
  "voiceover",
  "images",
  "video",
  "editing",
  "keywords_captions",
  "published",
]);

/** Monthly video quota per plan. Founding pricing is an overlay, not a quota. */
export const PLAN_QUOTAS = Object.freeze({
  launch: 4,
  growth: 8,
  scale: 16,
});

/** Approved monthly prices in USD. */
export const PLAN_PRICES_USD = Object.freeze({
  launch: 250,
  growth: 500,
  scale: 1000,
  founding: 350,
});

export const SETUP_FEE_USD = 250;

export function nextStage(stage) {
  const index = STAGES.indexOf(stage);
  if (index === -1) throw new Error(`Unknown stage: ${stage}`);
  return index === STAGES.length - 1 ? null : STAGES[index + 1];
}

export function isTerminalStage(stage) {
  return stage === "published";
}
