import { STAGES, nextStage, isTerminalStage } from "./stages.mjs";

/**
 * A video job is a plain, serializable object so it can live in Postgres
 * and be rendered by the dashboard without translation.
 *
 * status: queued | running | awaiting_approval | failed | completed | cancelled
 */
export function createVideoJob({ id, clientId, title = null, approvalStages = ["script"], maxAttempts = 3 }) {
  if (!id) throw new Error("createVideoJob: id is required");
  if (!clientId) throw new Error("createVideoJob: clientId is required");
  for (const stage of approvalStages) {
    if (!STAGES.includes(stage)) throw new Error(`Unknown approval stage: ${stage}`);
  }
  return {
    id,
    clientId,
    title,
    stage: "idea",
    status: "queued",
    approvalStages: [...approvalStages],
    attempts: 0,
    maxAttempts,
    costUsd: 0,
    outputs: {},
    history: [{ event: "created", stage: "idea" }],
    error: null,
    youtubeUrl: null,
  };
}

function clone(job) {
  return { ...job, outputs: { ...job.outputs }, history: [...job.history] };
}

export function startStage(job) {
  if (job.status !== "queued") {
    throw new Error(`Cannot start stage from status "${job.status}"`);
  }
  const next = clone(job);
  next.status = "running";
  next.attempts += 1;
  next.history.push({ event: "stage_started", stage: next.stage, attempt: next.attempts });
  return next;
}

/**
 * Mark the current stage done. If the stage is an approval gate, the job
 * pauses as `awaiting_approval` on that stage until approveJob() is called,
 * so expensive downstream steps never run unapproved.
 */
export function completeStage(job, { output = null, costUsd = 0 } = {}) {
  if (job.status !== "running") {
    throw new Error(`Cannot complete stage from status "${job.status}"`);
  }
  const next = clone(job);
  next.outputs[next.stage] = output;
  next.costUsd = roundMoney(next.costUsd + costUsd);
  next.error = null;
  next.history.push({ event: "stage_completed", stage: next.stage, costUsd });

  if (isTerminalStage(next.stage)) {
    next.status = "completed";
    if (output?.youtubeUrl) next.youtubeUrl = output.youtubeUrl;
    return next;
  }
  if (next.approvalStages.includes(next.stage)) {
    next.status = "awaiting_approval";
    next.history.push({ event: "awaiting_approval", stage: next.stage });
    return next;
  }
  return advance(next);
}

export function approveJob(job) {
  if (job.status !== "awaiting_approval") {
    throw new Error(`Cannot approve job in status "${job.status}"`);
  }
  const next = clone(job);
  next.history.push({ event: "approved", stage: next.stage });
  return advance(next);
}

function advance(job) {
  const upcoming = nextStage(job.stage);
  if (upcoming === null) {
    job.status = "completed";
    return job;
  }
  job.stage = upcoming;
  job.status = "queued";
  job.attempts = 0;
  return job;
}

/** Record a stage failure. Retries (back to queued) until maxAttempts, then failed. */
export function failStage(job, error) {
  if (job.status !== "running") {
    throw new Error(`Cannot fail stage from status "${job.status}"`);
  }
  const next = clone(job);
  const message = error instanceof Error ? error.message : String(error);
  next.error = message;
  next.history.push({ event: "stage_failed", stage: next.stage, attempt: next.attempts, error: message });
  next.status = next.attempts >= next.maxAttempts ? "failed" : "queued";
  return next;
}

export function cancelJob(job) {
  if (job.status === "completed" || job.status === "cancelled") return job;
  const next = clone(job);
  next.status = "cancelled";
  next.history.push({ event: "cancelled", stage: next.stage });
  return next;
}

function roundMoney(value) {
  return Math.round(value * 10000) / 10000;
}
