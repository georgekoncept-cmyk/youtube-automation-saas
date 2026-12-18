import { startStage, completeStage, failStage } from "./job.mjs";

/**
 * Run a job through the providers until it needs approval, fails for good,
 * is cancelled/completed, or reaches `published`.
 *
 * In production a queue worker calls this one stage at a time and persists
 * the job after every transition; running the whole loop is for demo mode
 * and tests. Retries are bounded by the job's maxAttempts per stage.
 */
export async function runJob(job, providers) {
  let current = job;
  while (current.status === "queued") {
    const provider = providers[current.stage];
    if (!provider) throw new Error(`No provider registered for stage "${current.stage}"`);
    current = startStage(current);
    try {
      const { output, costUsd } = await provider(current);
      current = completeStage(current, { output, costUsd });
    } catch (error) {
      current = failStage(current, error);
    }
  }
  return current;
}
