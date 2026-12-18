/**
 * Provider interface: one async function per stage.
 * Each returns { output, costUsd }. Real providers (LLM, TTS, image/video
 * generation, FFmpeg render, YouTube upload) implement this same shape, so
 * they can be swapped by cost/quality without touching the engine.
 *
 * The mock providers below are deterministic and free — demo mode only.
 * They never call a paid API and never publish anything.
 */
export function createMockProviders() {
  return {
    idea: async (job) => ({
      output: { title: job.title ?? "Demo video idea", keyword: "demo keyword" },
      costUsd: 0,
    }),
    script: async () => ({
      output: { hook: "Demo hook.", outline: ["Intro", "Main points", "Call to action"] },
      costUsd: 0,
    }),
    voiceover: async () => ({ output: { audioRef: "mock://voiceover.mp3" }, costUsd: 0 }),
    images: async () => ({ output: { imageRefs: ["mock://scene-1.png"] }, costUsd: 0 }),
    video: async () => ({ output: { clipRefs: ["mock://scene-1.mp4"] }, costUsd: 0 }),
    editing: async () => ({ output: { renderRef: "mock://final.mp4" }, costUsd: 0 }),
    keywords_captions: async () => ({
      output: { title: "Demo title", description: "Demo description", tags: ["demo"], captionsRef: "mock://captions.srt" },
      costUsd: 0,
    }),
    published: async () => ({
      output: { youtubeUrl: null, note: "Mock publish — nothing was uploaded." },
      costUsd: 0,
    }),
  };
}
