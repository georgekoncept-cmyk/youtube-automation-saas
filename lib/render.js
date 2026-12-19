import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { normalizeVideoFormat } from "./domain.js";
import { buildSrtCaptions, formatSrtTimestamp, sanitizeAiError } from "./ai.js";
import { splitScenes, stripScriptMarkers } from "./images.js";
import { downloadMedia, mediaStorageConfig, uploadMedia } from "./media-storage.js";

/**
 * Editing stage: assemble the final MP4 with FFmpeg — scene images
 * with a slow Ken Burns zoom, crossfades, burned-in captions, and the
 * voiceover WAV as the audio track. H.264/AAC, 30fps, faststart.
 *
 * Reality check (Vercel free tier): functions cap at 60s and the
 * ffmpeg-static binary is ~77 MB (traced only into the worker routes;
 * Vercel's function size limit is 250 MB unzipped, so it fits).
 * A 45-60s Short at 720x1280, preset veryfast, renders in well under
 * the cap, so Shorts render in-serverless. A long-form video
 * (8-12 min at 1920x1080) cannot finish in 60s, so in serverless it
 * is marked `queued_for_worker` and the job stays queued — claim
 * queries skip it in serverless so it never blocks or spams activity,
 * and `npm run worker` on any long-running host (or a future render
 * host) picks it up and renders it there. RENDER_RUNTIME=worker
 * forces rendering (scripts/worker.mjs sets it); RENDER_RUNTIME=
 * serverless forces the serverless rules (tests).
 *
 * Mock honesty: with mock voiceover/images the stage still renders a
 * real, playable, clearly labeled mock-preview MP4 (placeholder color
 * scenes, silent track, capped length/resolution) so the pipeline is
 * demoable end to end. If a REAL upstream asset is missing (Gemini
 * voiceover with no audio, stock images with no files) the stage
 * fails honestly and retries, instead of faking a render.
 */

export const RENDER_PROFILES = {
  long: { width: 1920, height: 1080, fps: 30, preset: "veryfast", crf: 23, audioBitrate: "128k" },
  short: { width: 720, height: 1280, fps: 30, preset: "veryfast", crf: 23, audioBitrate: "96k" },
};
export const MOCK_RENDER_PROFILES = {
  long: { width: 640, height: 360, fps: 30, preset: "ultrafast", crf: 28, audioBitrate: "64k" },
  short: { width: 360, height: 640, fps: 30, preset: "ultrafast", crf: 28, audioBitrate: "64k" },
};
export const MAX_DB_RENDER_BYTES = 4 * 1024 * 1024;
export const SERVERLESS_MAX_RENDER_SECONDS = 90;
const PLACEHOLDER_COLORS = [
  "0x1d3557", "0x6a4c93", "0x1982c4", "0x8ac926",
  "0xff595e", "0xffca3a", "0x2a9d8f", "0x5e548e",
  "0x9d4edd", "0x4361ee",
];

const round3 = (n) => Math.round(n * 1000) / 1000;

export function isServerlessRuntime(env = process.env) {
  const forced = String(env.RENDER_RUNTIME || "").trim().toLowerCase();
  if (forced === "serverless") return true;
  if (forced === "worker") return false;
  return Boolean(env.VERCEL);
}

export function resolveFfmpegPath(env = process.env) {
  const explicit = String(env.FFMPEG_PATH || "").trim();
  if (explicit) return explicit;
  // Bundled static binary, traced into the worker functions on Vercel
  // (see next.config.mjs). Resolved by path, not require(), so the
  // bundler never tries to parse a 77 MB binary as a module.
  const bundled = path.join(process.cwd(), "node_modules", "ffmpeg-static", "ffmpeg");
  if (fs.existsSync(bundled)) return bundled;
  return "ffmpeg";
}

function ffmpegAvailable(ffmpegPath) {
  if (!ffmpegPath.includes("/")) return true; // PATH lookup; spawn will tell
  try { fs.accessSync(ffmpegPath, fs.constants.X_OK); return true; } catch { return false; }
}

/**
 * Scene screen durations proportional to scene text weight, with a
 * minimum per scene. Pure math, exported for tests. The returned
 * durations sum to totalSeconds (within rounding).
 */
export function sceneDurations(weights, totalSeconds, { minSeconds = 1.2 } = {}) {
  const n = weights.length;
  if (!n) return [];
  const total = Math.max(totalSeconds, n * 0.5);
  const min = Math.min(minSeconds, total / n);
  const safeWeights = weights.map((w) => Math.max(1, Number(w) || 1));
  const durations = new Array(n).fill(min);
  let remaining = total - min * n;
  // Water-filling: distribute the remainder by weight, iteratively
  // freezing scenes that would fall below the minimum.
  let active = safeWeights.map((_, i) => i);
  while (remaining > 0.0005 && active.length) {
    const weightSum = active.reduce((sum, i) => sum + safeWeights[i], 0);
    const next = [];
    let spent = 0;
    for (const i of active) {
      const share = (remaining * safeWeights[i]) / weightSum;
      durations[i] += share;
      spent += share;
      if (durations[i] > min + 0.0005) next.push(i);
    }
    remaining -= spent;
    if (next.length === active.length) break;
    active = next;
  }
  // Fix rounding drift on the longest scene.
  const drift = total - durations.reduce((a, b) => a + b, 0);
  const longest = durations.indexOf(Math.max(...durations));
  durations[longest] = Math.max(0.5, durations[longest] + drift);
  return durations.map(round3);
}

/**
 * Render plan: resolution/fps for the format plus per-scene timing.
 * With crossfades, each scene input runs `crossfadeSeconds` longer
 * (except the last) so the xfade overlaps eat the extra and the net
 * timeline still equals the voiceover duration exactly.
 */
export function planRender({
  format = "long", durationSeconds, scenes = [], crossfadeSeconds = 0.4, mock = false,
} = {}) {
  const fmt = normalizeVideoFormat(format);
  const profile = mock ? MOCK_RENDER_PROFILES[fmt] : RENDER_PROFILES[fmt];
  const total = Math.max(1, Number(durationSeconds) || 1);
  const fade = scenes.length > 1
    ? Math.max(0, Math.min(Number(crossfadeSeconds) || 0, total / scenes.length / 2))
    : 0;
  const weights = scenes.map((scene) => {
    const words = String(scene.text || scene.title || "").trim().split(/\s+/).filter(Boolean).length;
    return Math.max(4, words);
  });
  const net = sceneDurations(weights, total);
  let cursor = 0;
  const planned = scenes.map((scene, i) => {
    const start = cursor;
    cursor += net[i];
    return {
      index: scene.index ?? i,
      title: scene.title || `Scene ${i + 1}`,
      duration: net[i],
      inputDuration: round3(net[i] + (fade && i < scenes.length - 1 ? fade : 0)),
      start: round3(start),
    };
  });
  return {
    format: fmt, mock, ...profile,
    totalDuration: round3(total),
    crossfadeSeconds: round3(fade),
    scenes: planned,
  };
}

/** Parse SRT cues: [{ start, end, text }] in seconds. */
export function parseSrt(srt) {
  const cues = [];
  const blocks = String(srt || "").replace(/\r\n/g, "\n").split(/\n{2,}/);
  const stamp = (value) => {
    const m = value.match(/(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/);
    if (!m) return null;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
      + Number(m[4].padEnd(3, "0")) / 1000;
  };
  for (const block of blocks) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    const timingAt = lines.findIndex((line) => line.includes("-->"));
    if (timingAt < 0) continue;
    const [rawStart, rawEnd] = lines[timingAt].split("-->").map((s) => s.trim());
    const start = stamp(rawStart);
    const end = stamp(rawEnd);
    const text = lines.slice(timingAt + 1).join(" ").trim();
    if (start == null || end == null || end <= start || !text) continue;
    cues.push({ start, end, text });
  }
  return cues;
}

/**
 * Rescale SRT cue timings so the last cue ends at the real voiceover
 * duration (script-estimated timings rarely match TTS exactly).
 * Returns "" when there is nothing to burn in.
 */
export function rescaleSrt(srt, targetDurationSeconds) {
  const cues = parseSrt(srt);
  if (!cues.length) return "";
  const sourceEnd = Math.max(...cues.map((cue) => cue.end));
  const target = Number(targetDurationSeconds) || sourceEnd;
  const factor = sourceEnd > 0 ? target / sourceEnd : 1;
  return cues.map((cue, i) => {
    const start = Math.min(cue.start * factor, Math.max(0, target - 0.2));
    const end = Math.min(Math.max(cue.end * factor, start + 0.2), target);
    return `${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${cue.text}`;
  }).join("\n\n") + "\n";
}

function escapeFilterPath(value) {
  return String(value).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/**
 * Pure ffmpeg argument builder (exported for tests).
 * sceneInputs: [{ file } | { color }] aligned with plan.scenes.
 * audioFile null = silent track. captionsFile null = no burn-in.
 * File names are relative to the render tmp dir (ffmpeg cwd).
 */
export function buildFfmpegArgs({
  plan, sceneInputs, audioFile = null, captionsFile = null,
  fontsDir = null, outputFile = "rendered.mp4",
}) {
  const { width, height, fps, totalDuration, crossfadeSeconds: fade } = plan;
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  plan.scenes.forEach((scene, i) => {
    const input = sceneInputs[i] || {};
    if (input.file) {
      args.push("-loop", "1", "-framerate", String(fps),
        "-t", String(scene.inputDuration), "-i", input.file);
    } else {
      args.push("-f", "lavfi", "-t", String(scene.inputDuration),
        "-i", `color=c=${input.color || PLACEHOLDER_COLORS[i % PLACEHOLDER_COLORS.length]}:s=${width}x${height}:r=${fps}`);
    }
  });
  const audioIndex = plan.scenes.length;
  if (audioFile) {
    args.push("-i", audioFile);
  } else {
    args.push("-f", "lavfi", "-t", String(totalDuration),
      "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
  }

  const filters = [];
  plan.scenes.forEach((scene, i) => {
    const input = sceneInputs[i] || {};
    if (input.file) {
      const zoomStep = (0.12 / Math.max(1, scene.inputDuration * fps)).toFixed(6);
      filters.push(
        `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,`
        + `crop=${width}:${height},`
        + `zoompan=z='min(zoom+${zoomStep},1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=${fps},`
        + `setsar=1,format=yuv420p,settb=AVTB[v${i}]`,
      );
    } else {
      filters.push(`[${i}:v]setsar=1,format=yuv420p,settb=AVTB[v${i}]`);
    }
  });

  let videoLabel;
  if (plan.scenes.length === 1) {
    videoLabel = "v0";
  } else if (fade > 0) {
    let current = "v0";
    for (let i = 1; i < plan.scenes.length; i += 1) {
      const out = i === plan.scenes.length - 1 ? "vx" : `vx${i}`;
      const offset = round3(plan.scenes[i].start);
      filters.push(
        `[${current}][v${i}]xfade=transition=fade:duration=${fade}:offset=${offset}[${out}]`,
      );
      current = out;
    }
    videoLabel = "vx";
  } else {
    const labels = plan.scenes.map((_, i) => `[v${i}]`).join("");
    filters.push(`${labels}concat=n=${plan.scenes.length}:v=1:a=0[vx]`);
    videoLabel = "vx";
  }

  if (captionsFile) {
    // ASS style units scale with frame height (PlayRes 384x288), so
    // these stay proportional at mock and full resolutions alike.
    const fontSize = plan.format === "short" ? 15 : 11;
    const marginV = plan.format === "short" ? 30 : 14;
    const style = [
      "FontName=DejaVu Sans", "Bold=1", `FontSize=${fontSize}`,
      "PrimaryColour=&H00FFFFFF", "OutlineColour=&H90000000",
      "BorderStyle=1", "Outline=2", "Shadow=0",
      "Alignment=2", `MarginV=${marginV}`, "MarginL=24", "MarginR=24",
    ].join(",");
    const fontsOption = fontsDir ? `:fontsdir=${escapeFilterPath(fontsDir)}` : "";
    filters.push(
      `[${videoLabel}]subtitles=${escapeFilterPath(captionsFile)}${fontsOption}:force_style='${style}'[vout]`,
    );
  } else {
    filters.push(`[${videoLabel}]null[vout]`);
  }
  filters.push(
    `[${audioIndex}:a]aresample=44100,apad,atrim=0:${totalDuration},asetpts=PTS-STARTPTS[aout]`,
  );

  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[vout]", "-map", "[aout]",
    "-t", String(totalDuration),
    "-r", String(fps),
    "-c:v", "libx264", "-preset", plan.preset, "-crf", String(plan.crf),
    "-pix_fmt", "yuv420p", "-profile:v", "high",
    "-c:a", "aac", "-b:a", plan.audioBitrate, "-ar", "44100", "-ac", "2",
    "-movflags", "+faststart",
    outputFile,
  );
  return args;
}

/** Default ffmpeg runner: spawn, timeout kill, sanitized stderr tail. */
export function runFfmpeg(args, {
  ffmpegPath = resolveFfmpegPath(), cwd = process.cwd(),
  timeoutMs = 25 * 60 * 1000, spawnImpl = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpegPath, args, { cwd });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      reject(new Error(
        `FFmpeg render timed out after ${Math.round(timeoutMs / 1000)}s. `
        + "Long-form renders belong on the worker host (npm run worker).",
      ));
    }, timeoutMs);
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`FFmpeg could not start (${error.code || error.message}).`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) { resolve({ stderr }); return; }
      const tail = stderr.trim().split("\n").slice(-4).join(" ")
        .replace(/\s+/g, " ").slice(0, 400);
      reject(new Error(`FFmpeg render failed (exit ${code})${tail ? `: ${tail}` : ""}`));
    });
  });
}

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

function hslToHex(h, s, l) {
  const sat = s / 100;
  const light = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const channel = (n) => Math.round(255 * f(n)).toString(16).padStart(2, "0");
  return `0x${channel(0)}${channel(8)}${channel(4)}`;
}

/** Mock SVG scenes have no ffmpeg decoder; use their gradient hue. */
export function placeholderColorFor(image, index = 0) {
  const svg = image?.data
    ? Buffer.from(image.data, "base64").subarray(0, 1024).toString("utf8")
    : "";
  const m = svg.match(/hsl\((\d+),(\d+)%,(\d+)%\)/);
  if (m) return hslToHex(Number(m[1]), Number(m[2]), Math.max(14, Number(m[3]) - 6));
  return PLACEHOLDER_COLORS[index % PLACEHOLDER_COLORS.length];
}

async function assetBytes({ path: storagePath, data }, { fetchImpl, env }) {
  if (data) return Buffer.from(data, "base64");
  if (storagePath) {
    const response = await downloadMedia(storagePath, { fetchImpl, env });
    return Buffer.from(await response.arrayBuffer());
  }
  return null;
}

function estimateScriptSeconds(scriptText, format) {
  const words = stripScriptMarkers(scriptText).split(/\s+/).filter(Boolean).length;
  if (!words) return 0;
  return (words / (format === "short" ? 160 : 150)) * 60;
}

async function copyCaptionFont(tmpDir) {
  try {
    const fontFile = path.join(
      process.cwd(), "node_modules", "dejavu-fonts-ttf", "ttf", "DejaVuSans-Bold.ttf",
    );
    const fontsDir = path.join(tmpDir, "fonts");
    await fsp.mkdir(fontsDir, { recursive: true });
    await fsp.copyFile(fontFile, path.join(fontsDir, "DejaVuSans-Bold.ttf"));
    return "fonts";
  } catch {
    return null; // libass falls back to system fonts; sidecar SRT still stored
  }
}

/**
 * Persist the rendered MP4 (+ sidecar SRT): private Supabase bucket
 * when configured, DB base64 only when small (mock previews/short
 * Shorts), else an honest storage-not-connected failure.
 */
export async function storeRenderedVideo({ clientId, videoId, mp4, srt }, {
  fetchImpl = fetch, env = process.env,
} = {}) {
  const base = `clients/${clientId}/videos/${videoId}`;
  if (mediaStorageConfig(env).configured) {
    try {
      const videoPath = `${base}/rendered.mp4`;
      await uploadMedia(videoPath, mp4, { contentType: "video/mp4", fetchImpl, env });
      let captionsPath = null;
      if (srt) {
        captionsPath = `${base}/captions.srt`;
        await uploadMedia(captionsPath, Buffer.from(srt, "utf8"), {
          contentType: "text/plain; charset=utf-8", fetchImpl, env,
        }).catch(() => { captionsPath = null; });
      }
      return {
        renderedVideoPath: videoPath, renderedVideoData: null,
        renderedVideoStorage: "supabase", renderedVideoBytes: mp4.length,
        renderedCaptionsPath: captionsPath,
      };
    } catch (error) {
      if (mp4.length > MAX_DB_RENDER_BYTES) throw error;
    }
  }
  if (mp4.length <= MAX_DB_RENDER_BYTES) {
    return {
      renderedVideoPath: null,
      renderedVideoData: mp4.toString("base64"),
      renderedVideoStorage: "database",
      renderedVideoBytes: mp4.length,
      renderedCaptionsPath: null,
    };
  }
  const mb = (mp4.length / (1024 * 1024)).toFixed(1);
  throw new Error(
    `Media storage is not connected and this render is ${mb} MB — too large for the database fallback. `
    + "Add SUPABASE_SERVICE_ROLE_KEY (and SUPABASE_URL if needed) in Vercel, redeploy, and run the engine again.",
  );
}

/**
 * Editing provider. Returns the worker provider shape:
 * { output, costUsd, label, videoPatch } or { queuedForWorker: true, ... }
 * when a long-form render must wait for the worker host.
 */
export async function renderVideo(context, {
  fetchImpl = fetch, env = process.env, execImpl = null,
} = {}) {
  const video = context.video || {};
  const format = normalizeVideoFormat(video.format);
  const scriptText = String(video.scriptText || "").trim();
  const images = (Array.isArray(video.images) ? [...video.images] : [])
    .sort((a, b) => Number(a.index) - Number(b.index));
  const usableImages = images.filter((img) => img && (img.path || img.data));
  const hasAudio = Boolean(video.audioPath || video.audioData);
  const realAudio = video.voiceoverProvider === "gemini";
  const realImages = ["pexels", "gemini"].includes(video.imagesProvider);

  if (realAudio && !hasAudio) {
    throw new Error(
      "Editing needs the voiceover audio, but none is stored for this video. "
      + "Re-run the voiceover stage (check media storage), then run the engine again.",
    );
  }
  if (realImages && images.length && !usableImages.length) {
    throw new Error(
      "Editing needs the scene image files, but none are stored for this video. "
      + "Re-run the images stage (check media storage), then run the engine again.",
    );
  }
  if (realImages && !images.length) {
    throw new Error("Editing needs scene images first — run the images stage, then run the engine again.");
  }

  const mock = !realAudio && !realImages;
  const estimated = estimateScriptSeconds(scriptText, format);
  const audioDuration = hasAudio && Number(video.voiceoverDurationSeconds) > 0
    ? Number(video.voiceoverDurationSeconds)
    : null;
  let duration = audioDuration || estimated
    || (format === "short" ? 50 : 60);
  if (!hasAudio) duration = Math.min(duration, mock ? 15 : 60);
  duration = round3(Math.max(2, duration));

  const serverless = isServerlessRuntime(env);
  if (!mock && serverless && (format === "long" || duration > SERVERLESS_MAX_RENDER_SECONDS)) {
    return {
      queuedForWorker: true,
      costUsd: 0,
      label: "FFmpeg render",
      output: { status: "queued_for_worker", durationSeconds: duration },
      videoPatch: {
        renderedVideoStatus: "queued_for_worker",
        renderedVideoProvider: "ffmpeg",
        renderedVideoDurationSeconds: duration,
        renderedVideoError: null,
      },
    };
  }

  const ffmpegPath = resolveFfmpegPath(env);
  if (!ffmpegAvailable(ffmpegPath)) {
    if (mock) {
      return {
        costUsd: 0, label: "Mock",
        output: { status: "mock", note: "FFmpeg binary not available; labeled mock edit." },
        videoPatch: {
          renderedVideoStatus: "mock", renderedVideoProvider: "mock",
          renderedVideoDurationSeconds: duration, renderedVideoError: null,
          renderedVideoGeneratedAt: new Date().toISOString(),
        },
      };
    }
    throw new Error("FFmpeg binary is not available in this environment, so the video cannot be rendered.");
  }

  // Scene list: stored images when present, else script scenes.
  const scriptScenes = splitScenes(scriptText, format);
  const sceneSource = usableImages.length
    ? usableImages.map((img, i) => ({
      index: Number(img.index ?? i),
      title: img.title || `Scene ${i + 1}`,
      text: scriptScenes.length === usableImages.length
        ? scriptScenes[i].text
        : (img.prompt || img.alt || img.title || ""),
      image: img,
    }))
    : (scriptScenes.length ? scriptScenes : [
      { index: 0, title: "Scene 1", text: video.ideaTitle || video.title || "Demo video" },
      { index: 1, title: "Scene 2", text: video.hook || "Main point" },
      { index: 2, title: "Scene 3", text: "Call to action" },
    ]).map((scene) => ({ ...scene, image: null }));

  const crossfadeSeconds = String(env.RENDER_CROSSFADE || "").trim() === "0" ? 0 : 0.4;
  const plan = planRender({
    format, durationSeconds: duration, scenes: sceneSource, crossfadeSeconds, mock,
  });

  const rawSrt = String(video.captionsText || "").trim()
    || (scriptText ? buildSrtCaptions(scriptText, format) : "");
  const srt = rawSrt ? rescaleSrt(rawSrt, duration) : "";

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "yt-render-"));
  const timeoutMs = Math.max(
    5000,
    Number(env.RENDER_TIMEOUT_MS) || (serverless ? 50_000 : 25 * 60 * 1000),
  );
  const startedAt = Date.now();
  try {
    const sceneInputs = [];
    for (let i = 0; i < sceneSource.length; i += 1) {
      const { image } = sceneSource[i];
      const isSvg = image && (image.mimeType === "image/svg+xml"
        || String(image.path || "").endsWith(".svg"));
      if (!image || isSvg) {
        sceneInputs.push({ color: placeholderColorFor(image, i) });
        continue;
      }
      const bytes = await assetBytes(image, { fetchImpl, env });
      if (!bytes?.length) {
        throw new Error(`Scene ${i + 1} image file could not be downloaded from media storage.`);
      }
      const ext = EXTENSIONS[image.mimeType] || "jpg";
      const file = `scene-${i + 1}.${ext}`;
      await fsp.writeFile(path.join(tmpDir, file), bytes);
      sceneInputs.push({ file });
    }

    let audioFile = null;
    if (hasAudio) {
      const bytes = await assetBytes(
        { path: video.audioPath, data: video.audioData }, { fetchImpl, env },
      );
      if (!bytes?.length) {
        throw new Error("Voiceover audio file could not be downloaded from media storage.");
      }
      audioFile = "voiceover.wav";
      await fsp.writeFile(path.join(tmpDir, audioFile), bytes);
    }

    let captionsFile = null;
    let fontsDir = null;
    if (srt) {
      captionsFile = "captions.srt";
      await fsp.writeFile(path.join(tmpDir, captionsFile), srt, "utf8");
      fontsDir = await copyCaptionFont(tmpDir);
    }

    const run = execImpl
      || ((args, opts) => runFfmpeg(args, { ffmpegPath, cwd: tmpDir, ...opts }));
    // Robustness ladder: full render, then without burned captions,
    // then plain concat. Each attempt gets the remaining time budget.
    const variants = [
      { captions: Boolean(captionsFile), crossfade: plan.crossfadeSeconds > 0 },
      ...(captionsFile ? [{ captions: false, crossfade: plan.crossfadeSeconds > 0 }] : []),
      ...(plan.crossfadeSeconds > 0 ? [{ captions: false, crossfade: false }] : []),
    ];
    let lastError = null;
    let usedVariant = null;
    for (const variant of variants) {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining < 3000) break;
      const variantPlan = variant.crossfade
        ? plan
        : planRender({ format, durationSeconds: duration, scenes: sceneSource, crossfadeSeconds: 0, mock });
      const args = buildFfmpegArgs({
        plan: variantPlan, sceneInputs, audioFile,
        captionsFile: variant.captions ? captionsFile : null,
        fontsDir: variant.captions ? fontsDir : null,
        outputFile: "rendered.mp4",
      });
      try {
        await run(args, { timeoutMs: remaining, cwd: tmpDir, ffmpegPath });
        usedVariant = variant;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (/timed out/.test(error.message)) break;
      }
    }
    if (lastError) throw lastError;

    const mp4 = await fsp.readFile(path.join(tmpDir, "rendered.mp4"));
    if (!mp4.length) throw new Error("FFmpeg produced an empty MP4 file.");
    const stored = await storeRenderedVideo(
      { clientId: video.clientId, videoId: video.id, mp4, srt },
      { fetchImpl, env },
    );
    const provider = mock ? "mock" : "ffmpeg";
    return {
      costUsd: 0,
      label: mock ? "Mock render" : "FFmpeg render",
      output: {
        status: "ready", provider, bytes: mp4.length,
        durationSeconds: duration, scenes: sceneSource.length,
        captionsBurnedIn: Boolean(usedVariant?.captions),
        crossfade: Boolean(usedVariant?.crossfade),
        storage: stored.renderedVideoStorage,
      },
      videoPatch: {
        ...stored,
        renderedVideoStatus: "ready",
        renderedVideoProvider: provider,
        renderedVideoDurationSeconds: duration,
        renderedVideoError: null,
        renderedVideoGeneratedAt: new Date().toISOString(),
      },
    };
  } catch (error) {
    error.message = sanitizeAiError(error);
    throw error;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => null);
  }
}
