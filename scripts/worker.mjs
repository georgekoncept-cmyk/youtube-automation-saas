#!/usr/bin/env node
/**
 * Standalone worker for a long-running host (future): loops the same
 * processQueue() the dashboard button and Vercel Cron use.
 *
 *   npm run worker            # loop forever
 *   npm run worker -- --once  # single pass, then exit
 *
 * Uses DATABASE_URL/POSTGRES_URL when set; without one it runs against
 * the labeled in-memory demo data (useful only for a quick smoke test).
 */
import { processQueue } from "../lib/worker.js";
import { dbMode } from "../lib/db.js";

// Long-running host: no 60s serverless cap, so long-form FFmpeg
// renders queued by Vercel run here instead of re-queueing.
process.env.RENDER_RUNTIME = process.env.RENDER_RUNTIME || "worker";

const once = process.argv.includes("--once");
const intervalMs = Math.max(1000, Number(process.env.WORKER_INTERVAL_MS) || 15000);

async function pass() {
  const summary = await processQueue({ limit: 40 });
  console.log(new Date().toISOString(), JSON.stringify(summary));
  return summary;
}

console.log(`Worker starting (mode: ${dbMode()}, providers: mock, once: ${once})`);
await pass();
if (!once) {
  setInterval(() => {
    pass().catch((error) => console.error("Worker pass failed:", error.message));
  }, intervalMs);
}
