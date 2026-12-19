import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.VERCEL;

const {
  buildFfmpegArgs, isServerlessRuntime, parseSrt, planRender,
  placeholderColorFor, renderVideo, rescaleSrt, sceneDurations,
  storeRenderedVideo, MAX_DB_RENDER_BYTES,
} = await import("../lib/render.js");
const { transition } = await import("../lib/worker.js");
const { publicVideo } = await import("../lib/db.js");

const SCRIPT = "Stop wasting money on subscriptions you never use today. "
  + "Check your bank statement and cancel every unused service now. "
  + "Follow for one money tip every single day.";

test("scene durations: proportional, minimum respected, sums to total", () => {
  const durations = sceneDurations([10, 30, 60], 50);
  assert.ok(Math.abs(durations.reduce((a, b) => a + b, 0) - 50) < 0.01);
  assert.ok(durations[2] > durations[1] && durations[1] > durations[0]);
  const skewed = sceneDurations([1, 1000], 10);
  assert.ok(skewed[0] >= 1.2);
  assert.ok(Math.abs(skewed[0] + skewed[1] - 10) < 0.01);
  assert.deepEqual(sceneDurations([], 10), []);
});

test("render plan: formats, crossfade input durations, scene starts", () => {
  const scenes = [
    { index: 0, title: "Hook", text: "one two three four five six seven eight" },
    { index: 1, title: "Body", text: "one two three four five six seven eight nine ten eleven twelve" },
    { index: 2, title: "CTA", text: "one two three four" },
  ];
  const short = planRender({ format: "short", durationSeconds: 45, scenes });
  assert.equal(short.width, 720);
  assert.equal(short.height, 1280);
  assert.equal(short.fps, 30);
  assert.ok(Math.abs(short.scenes.reduce((s, x) => s + x.duration, 0) - 45) < 0.01);
  // Crossfade overlap: inputs run 0.4s longer except the last scene.
  assert.equal(short.scenes[0].inputDuration, short.scenes[0].duration + 0.4);
  assert.equal(short.scenes[2].inputDuration, short.scenes[2].duration);
  assert.equal(short.scenes[1].start, short.scenes[0].duration);

  const long = planRender({ format: "long", durationSeconds: 600, scenes });
  assert.equal(long.width, 1920);
  assert.equal(long.height, 1080);
  const mock = planRender({ format: "short", durationSeconds: 10, scenes, mock: true });
  assert.equal(mock.width, 360);
  assert.equal(mock.preset, "ultrafast");
});

test("SRT rescale: cue timings stretch to real voiceover duration", () => {
  const srt = "1\n00:00:00,000 --> 00:00:02,000\nHello there\n\n"
    + "2\n00:00:02,000 --> 00:00:04,000\nGeneral Kenobi\n";
  const scaled = rescaleSrt(srt, 10);
  const cues = parseSrt(scaled);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[0].end, 5);
  assert.equal(cues[1].end, 10);
  assert.equal(rescaleSrt("", 10), "");
  assert.equal(rescaleSrt("not srt", 10), "");
});

test("ffmpeg args: Ken Burns, xfade offsets, captions, H.264/AAC faststart", () => {
  const plan = planRender({
    format: "short", durationSeconds: 30,
    scenes: [
      { index: 0, text: "alpha beta gamma delta epsilon zeta" },
      { index: 1, text: "alpha beta gamma delta epsilon zeta eta theta" },
      { index: 2, text: "alpha beta gamma" },
    ],
  });
  const args = buildFfmpegArgs({
    plan,
    sceneInputs: [{ file: "scene-1.jpg" }, { color: "0x1d3557" }, { file: "scene-3.png" }],
    audioFile: "voiceover.wav",
    captionsFile: "captions.srt",
    fontsDir: "fonts",
  });
  const joined = args.join(" ");
  assert.match(joined, /-loop 1 -framerate 30/);
  assert.match(joined, /color=c=0x1d3557:s=720x1280:r=30/);
  assert.match(joined, /zoompan=z='min\(zoom\+/);
  assert.match(joined, /xfade=transition=fade:duration=0\.4:offset=/);
  assert.match(joined, /subtitles=captions\.srt:fontsdir=fonts:force_style=/);
  assert.match(joined, /-c:v libx264 -preset veryfast -crf 23/);
  assert.match(joined, /-c:a aac/);
  assert.match(joined, /\+faststart/);
  assert.equal(args[args.length - 1], "rendered.mp4");

  const silent = buildFfmpegArgs({
    plan, sceneInputs: [{ color: "0x000000" }, { color: "0x111111" }, { color: "0x222222" }],
  }).join(" ");
  assert.match(silent, /anullsrc/);
  assert.doesNotMatch(silent, /subtitles=/);
});

test("placeholder color: mock SVG hue extracted, palette fallback", () => {
  const svg = Buffer.from(
    '<svg><stop offset="0" stop-color="hsl(210,65%,32%)"/></svg>',
  ).toString("base64");
  assert.match(placeholderColorFor({ data: svg }, 0), /^0x[0-9a-f]{6}$/);
  assert.equal(placeholderColorFor(null, 1), "0x6a4c93");
});

test("runtime detection: Vercel serverless, worker override wins", () => {
  assert.equal(isServerlessRuntime({ VERCEL: "1" }), true);
  assert.equal(isServerlessRuntime({ VERCEL: "1", RENDER_RUNTIME: "worker" }), false);
  assert.equal(isServerlessRuntime({ RENDER_RUNTIME: "serverless" }), true);
  assert.equal(isServerlessRuntime({}), false);
});

test("long-form real render queues for worker in serverless; transition holds stage", async () => {
  const video = {
    id: 7, clientId: 1, title: "Long video", format: "long", stage: "editing",
    approvalStatus: "approved", scriptText: SCRIPT,
    voiceoverProvider: "gemini", voiceoverDurationSeconds: 540,
    audioPath: "clients/1/videos/7/voiceover.wav",
    imagesProvider: "pexels",
    images: [{ index: 0, title: "Scene 1", path: "clients/1/videos/7/scene-1.jpg", mimeType: "image/jpeg" }],
  };
  const result = await renderVideo({ client: {}, video }, { env: { RENDER_RUNTIME: "serverless" } });
  assert.equal(result.queuedForWorker, true);
  assert.equal(result.videoPatch.renderedVideoStatus, "queued_for_worker");

  const t = transition({ id: 1, attempts: 1 }, video, result);
  assert.equal(t.outcome, "queued");
  assert.equal(t.jobStatus, "queued");
  assert.equal(t.videoStage, "editing");
  assert.equal(t.attempts, 0);
});

test("honest failures: real voiceover/images missing their files", async () => {
  await assert.rejects(
    renderVideo({ client: {}, video: {
      id: 8, clientId: 1, title: "x", format: "short", scriptText: SCRIPT,
      voiceoverProvider: "gemini", audioPath: null, audioData: null,
      imagesProvider: "mock", images: [],
    } }, { env: {} }),
    /voiceover audio/,
  );
  await assert.rejects(
    renderVideo({ client: {}, video: {
      id: 8, clientId: 1, title: "x", format: "short", scriptText: SCRIPT,
      voiceoverProvider: "mock", imagesProvider: "pexels", images: [],
    } }, { env: {} }),
    /scene images/,
  );
  // Editing failure transition records the render error on the video.
  const t = transition(
    { id: 1, attempts: 3 },
    { title: "x", stage: "editing", approvalStatus: "approved" },
    { error: new Error("boom"), label: "FFmpeg render" },
  );
  assert.equal(t.outcome, "failed");
  assert.equal(t.videoPatch.renderedVideoStatus, "failed");
  assert.equal(t.videoPatch.renderedVideoError, "boom");
});

test("mocked exec + storage: assets downloaded, MP4 and sidecar uploaded", async () => {
  const uploads = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes("/storage/v1/bucket/")) {
      return Response.json({ public: false });
    }
    if (options.method === "POST" && u.includes("/storage/v1/object/")) {
      uploads.push({ url: u, bytes: options.body.length });
      return Response.json({ Key: "ok" });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  let capturedArgs = null;
  const execImpl = async (args, { cwd }) => {
    capturedArgs = args;
    fs.writeFileSync(path.join(cwd, "rendered.mp4"), Buffer.alloc(2048, 7));
    return { stderr: "" };
  };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const result = await renderVideo({ client: {}, video: {
    id: 9, clientId: 2, title: "Short", format: "short", scriptText: SCRIPT,
    voiceoverProvider: "gemini", voiceoverDurationSeconds: 42,
    audioData: Buffer.alloc(100).toString("base64"), audioPath: null,
    imagesProvider: "pexels",
    images: [0, 1, 2].map((index) => ({
      index, title: `Scene ${index + 1}`, mimeType: "image/png",
      data: png.toString("base64"), path: null,
    })),
  } }, {
    fetchImpl, execImpl,
    env: {
      RENDER_RUNTIME: "serverless",
      SUPABASE_URL: "https://proj.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "svc-test",
    },
  });
  assert.equal(result.label, "FFmpeg render");
  assert.equal(result.videoPatch.renderedVideoStatus, "ready");
  assert.equal(result.videoPatch.renderedVideoPath, "clients/2/videos/9/rendered.mp4");
  assert.equal(result.videoPatch.renderedCaptionsPath, "clients/2/videos/9/captions.srt");
  assert.equal(result.videoPatch.renderedVideoBytes, 2048);
  assert.equal(uploads.length, 2);
  assert.match(capturedArgs.join(" "), /720:1280|720x1280/);
  assert.equal(result.output.captionsBurnedIn, true);
});

test("storeRenderedVideo: DB fallback small, honest failure large without storage", async () => {
  const small = await storeRenderedVideo(
    { clientId: 1, videoId: 1, mp4: Buffer.alloc(100), srt: "" }, { env: {} },
  );
  assert.equal(small.renderedVideoStorage, "database");
  await assert.rejects(
    storeRenderedVideo(
      { clientId: 1, videoId: 1, mp4: Buffer.alloc(MAX_DB_RENDER_BYTES + 1), srt: "" },
      { env: {} },
    ),
    /Media storage is not connected/,
  );
});

test("publicVideo strips rendered base64, exposes authenticated URL", () => {
  const pub = publicVideo({
    id: 5, images: [], audioData: "aaaa", renderedVideoData: "bbbb",
    renderedVideoPath: null,
  });
  assert.equal(pub.renderedVideoData, undefined);
  assert.equal(pub.hasRenderedVideo, true);
  assert.equal(pub.renderedVideoUrl, "/api/media/5/video");
});

test("real tiny render: mock Short produces a playable MP4 with captions", async () => {
  const result = await renderVideo({ client: {}, video: {
    id: 99, clientId: 1, title: "Test Short", format: "short",
    scriptText: SCRIPT, images: [],
    voiceoverProvider: "mock", imagesProvider: "mock",
  } }, { env: {} });
  assert.equal(result.videoPatch.renderedVideoStatus, "ready");
  assert.equal(result.videoPatch.renderedVideoProvider, "mock");
  const mp4 = Buffer.from(result.videoPatch.renderedVideoData, "base64");
  assert.ok(mp4.length > 10_000, `mp4 ${mp4.length} bytes`);
  assert.equal(mp4.subarray(4, 8).toString("ascii"), "ftyp");
  assert.equal(result.output.captionsBurnedIn, true);
  assert.ok(result.output.durationSeconds > 5);
});

test("media route: admin + owning creator only, range + download", async () => {
  const { demoStore, ensureDemoJobs, getState, getRenderedVideo } = await import("../lib/db.js");
  const { handleRenderedVideoRequest } = await import("../lib/render-media.js");
  const { createSessionToken } = await import("../lib/auth.js");
  const { createClientSessionToken } = await import("../lib/portal-auth.js");

  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.clientId === 1);
  const mp4 = Buffer.alloc(5000, 3);
  Object.assign(video, {
    renderedVideoProvider: "ffmpeg", renderedVideoStatus: "ready",
    renderedVideoData: mp4.toString("base64"),
    renderedVideoStorage: "database", renderedVideoBytes: mp4.length,
    renderedVideoPath: null, renderedVideoDurationSeconds: 42,
  });
  const req = (cookie, headers = {}, query = "") => new Request(
    `http://localhost/api/media/${video.id}/video${query}`,
    { headers: { cookie, ...headers } },
  );

  assert.equal((await handleRenderedVideoRequest(req(""), video.id)).status, 401);
  assert.equal(
    (await handleRenderedVideoRequest(req(`yt_client_session=${createClientSessionToken(2)}`), video.id)).status,
    404,
  );
  const owner = await handleRenderedVideoRequest(
    req(`yt_client_session=${createClientSessionToken(1)}`), video.id);
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get("content-type"), "video/mp4");
  assert.equal(Buffer.from(await owner.arrayBuffer()).length, mp4.length);
  assert.equal(
    (await handleRenderedVideoRequest(req(`yt_admin_session=${createSessionToken()}`), video.id)).status,
    200,
  );

  const ranged = await handleRenderedVideoRequest(
    req(`yt_client_session=${createClientSessionToken(1)}`, { range: "bytes=100-199" }),
    video.id,
  );
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 100-199/${mp4.length}`);
  assert.equal(Buffer.from(await ranged.arrayBuffer()).length, 100);

  const download = await handleRenderedVideoRequest(
    req(`yt_admin_session=${createSessionToken()}`, {}, "?download=1"), video.id);
  assert.match(download.headers.get("content-disposition"), /attachment/);

  assert.equal(await getRenderedVideo(video.id, { clientId: 2 }), null);
  assert.ok(await getRenderedVideo(video.id, { clientId: 1 }));
  const state = await getState();
  const stateVideo = state.videos.find((v) => v.id === video.id);
  assert.equal(stateVideo.renderedVideoData, undefined);
  assert.equal(stateVideo.hasRenderedVideo, true);
  assert.equal(stateVideo.renderedVideoUrl, `/api/media/${video.id}/video`);
  assert.ok(!JSON.stringify(state).includes(video.renderedVideoData.slice(0, 60)));
});
