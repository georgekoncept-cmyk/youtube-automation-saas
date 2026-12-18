import { test } from "node:test";
import assert from "node:assert/strict";

import { STAGES, nextStage } from "../src/engine/stages.mjs";
import { createVideoJob, startStage, completeStage, approveJob, failStage, cancelJob } from "../src/engine/job.mjs";
import { canCreateJob, estimateMargin } from "../src/engine/economics.mjs";
import { createMockProviders } from "../src/engine/providers.mjs";
import { runJob } from "../src/engine/runner.mjs";

test("stages run idea -> published in order", () => {
  assert.equal(STAGES[0], "idea");
  assert.equal(STAGES.at(-1), "published");
  assert.equal(nextStage("script"), "voiceover");
  assert.equal(nextStage("published"), null);
});

test("mock run pauses at the script approval gate, then completes after approval", async () => {
  const providers = createMockProviders();
  let job = createVideoJob({ id: "job-1", clientId: "client-1", title: "Demo" });

  job = await runJob(job, providers);
  assert.equal(job.status, "awaiting_approval");
  assert.equal(job.stage, "script");
  assert.ok(job.outputs.script.hook);

  job = approveJob(job);
  assert.equal(job.stage, "voiceover");
  assert.equal(job.status, "queued");

  job = await runJob(job, providers);
  assert.equal(job.status, "completed");
  assert.equal(job.stage, "published");
  assert.equal(job.youtubeUrl, null); // mock publish uploads nothing
});

test("a failing stage retries up to maxAttempts, then fails with the error kept", async () => {
  const providers = createMockProviders();
  providers.idea = async () => {
    throw new Error("provider down");
  };
  const job = await runJob(
    createVideoJob({ id: "job-2", clientId: "client-1", maxAttempts: 3 }),
    providers,
  );
  assert.equal(job.status, "failed");
  assert.equal(job.stage, "idea");
  assert.equal(job.error, "provider down");
  assert.equal(job.history.filter((h) => h.event === "stage_failed").length, 3);
});

test("stage costs accumulate on the job", () => {
  let job = createVideoJob({ id: "job-3", clientId: "client-1", approvalStages: [] });
  job = completeStage(startStage(job), { output: {}, costUsd: 1.25 });
  job = completeStage(startStage(job), { output: {}, costUsd: 2.5 });
  assert.equal(job.costUsd, 3.75);
  assert.equal(job.stage, "voiceover");
});

test("invalid transitions are rejected", () => {
  const job = createVideoJob({ id: "job-4", clientId: "client-1" });
  assert.throws(() => completeStage(job, {}), /Cannot complete/);
  assert.throws(() => approveJob(job), /Cannot approve/);
  assert.throws(() => failStage(job, new Error("x")), /Cannot fail/);
  assert.equal(cancelJob(job).status, "cancelled");
});

test("plan quotas cap monthly videos", () => {
  assert.equal(canCreateJob({ plan: "launch", videosStartedThisMonth: 3 }), true);
  assert.equal(canCreateJob({ plan: "launch", videosStartedThisMonth: 4 }), false);
  assert.equal(canCreateJob({ plan: "growth", videosStartedThisMonth: 7 }), true);
  assert.equal(canCreateJob({ plan: "scale", videosStartedThisMonth: 16 }), false);
});

test("margin guardrail: Growth at $20/video keeps a healthy margin", () => {
  const margin = estimateMargin({ plan: "growth", costPerVideoUsd: 20 });
  assert.equal(margin.monthlyPriceUsd, 500);
  assert.equal(margin.directCostUsd, 160);
  assert.equal(margin.grossMarginUsd, 340);
  assert.equal(margin.breakEvenCostPerVideoUsd, 62.5);

  const founding = estimateMargin({ plan: "growth", costPerVideoUsd: 20, monthlyPriceUsd: 350 });
  assert.equal(founding.grossMarginUsd, 190);
});
