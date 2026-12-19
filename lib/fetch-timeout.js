/**
 * Fetch with a hard timeout. Provider calls (Gemini text/TTS/image,
 * Pexels, Supabase Storage) previously had NO timeout: one slow
 * long-form call could hang past Vercel's 60s function cap, the
 * platform killed the function with a non-JSON error page (admin saw
 * only "Engine run failed"), and the job stayed `running`, blocking
 * the queue. A timed-out call now throws a clear, sanitized error the
 * worker records as the job's last_error and retries.
 */
export async function fetchWithTimeout(fetchImpl, url, options = {}, {
  timeoutMs = 30_000, label = "Request",
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError" || controller.signal.aborted) {
      throw new Error(
        `${label} timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`} — `
        + "the provider was too slow; the job will retry.",
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
