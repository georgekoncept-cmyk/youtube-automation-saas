import pg from "pg";
import { clientPricing, FOUNDING_LIMIT, STAGES, summarize } from "./domain.js";

/**
 * Data layer.
 *
 * - DATABASE_URL set  -> Postgres (run `npm run db:migrate` first).
 * - DATABASE_URL unset -> clearly labeled in-memory demo data, so the app
 *   runs immediately for local demo/dev. Demo data resets on restart and
 *   is never mixed with real records.
 */

export function connectionString() {
  // DATABASE_URL is canonical; POSTGRES_URL is what Vercel's Supabase
  // integration injects, so accept it too.
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
}

export function dbMode() {
  return connectionString() ? "postgres" : "demo";
}

let pool;
function getPool() {
  if (!pool) {
    const raw = connectionString();
    let connectionStringValue = raw;
    let ssl;
    try {
      const url = new URL(raw);
      const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
      // Supabase pooler presents a self-signed chain; an sslmode param in
      // the URL overrides the ssl option in pg and forces verification,
      // which fails with "self-signed certificate in certificate chain".
      // Strip it and configure SSL explicitly instead.
      url.searchParams.delete("sslmode");
      url.searchParams.delete("uselibpqcompat");
      connectionStringValue = url.toString();
      ssl = isLocal ? undefined : { rejectUnauthorized: false };
    } catch {
      ssl = { rejectUnauthorized: false };
    }
    pool = new pg.Pool({ connectionString: connectionStringValue, ssl });
  }
  return pool;
}

/* ---------------- demo store ---------------- */

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function seedDemo() {
  const now = new Date().toISOString();
  const clients = [
    { id: 1, name: "Demo: Maya Chen", email: "", channelName: "Demo Money Lab", channelUrl: "", niche: "Personal finance", plan: "growth", founding: true, status: "active", monthlyPrice: 350, quota: 8, setupFee: 0, notes: "Demo client. Founding spot 1 of 3.", isDemo: true, createdAt: now },
    { id: 2, name: "Demo: Jordan Blake", email: "", channelName: "Demo Fit Channel", channelUrl: "", niche: "Fitness", plan: "launch", founding: false, status: "active", monthlyPrice: 250, quota: 4, setupFee: 250, notes: "Demo client on Launch.", isDemo: true, createdAt: now },
    { id: 3, name: "Demo: Priya Nair", email: "", channelName: "Demo Tech Reviews", channelUrl: "", niche: "Tech reviews", plan: "growth", founding: false, status: "prospect", monthlyPrice: 500, quota: 8, setupFee: 250, notes: "Demo prospect — not counted in MRR.", isDemo: true, createdAt: now },
  ];
  const video = (id, clientId, title, keyword, stage, approvalStatus, scheduledDate, notes) => ({
    id, clientId, title, keyword, stage, approvalStatus, scheduledDate,
    youtubeUrl: "", notes, isDemo: true,
    publishedAt: stage === "published" ? `${scheduledDate}T12:00:00.000Z` : null,
    createdAt: now,
  });
  const videos = [
    video(1, 1, "Index Funds Explained in 8 Minutes", "index funds for beginners", "published", "approved", daysFromNow(-2), "Demo video, already published."),
    video(2, 1, "5 Money Mistakes Keeping You Broke", "money mistakes to avoid", "published", "approved", daysFromNow(-6), "Demo video, already published."),
    video(3, 1, "How to Budget on an Irregular Income", "budgeting irregular income", "keywords_captions", "approved", daysFromNow(2), "Keywords and captions are the last step before publish."),
    video(4, 1, "Roth IRA vs 401(k): Which First?", "roth ira vs 401k", "script", "pending", daysFromNow(6), "Script hook needs approval before voiceover."),
    video(5, 2, "20-Minute Full Body Workout, No Equipment", "full body workout no equipment", "editing", "approved", daysFromNow(4), "In editing now."),
    video(6, 2, "What 30 Days of Push-Ups Does to Your Body", "30 day push up challenge", "voiceover", "approved", daysFromNow(9), "Voiceover in progress."),
    video(7, 2, "Protein Myths That Waste Your Money", "protein myths", "script", "pending", daysFromNow(12), "Waiting on script approval."),
    video(8, 3, "I Tested 3 Budget Laptops for a Week", "best budget laptop", "images", "approved", null, "Prospect channel — publish date TBD."),
    video(9, 3, "AI Tools Every Student Should Know", "ai tools for students", "idea", "not_needed", null, "Fresh idea, not scripted yet."),
  ];
  return { clients, videos, nextClientId: 4, nextVideoId: 10 };
}

function demoStore() {
  if (!globalThis.__ytDemoStore) globalThis.__ytDemoStore = seedDemo();
  return globalThis.__ytDemoStore;
}

/* ---------------- row mapping ---------------- */

const mapClient = (r) => ({
  id: Number(r.id), name: r.name, email: r.email, channelName: r.channel_name,
  channelUrl: r.channel_url, niche: r.niche, plan: r.plan, founding: r.founding,
  status: r.status, monthlyPrice: Number(r.monthly_price), quota: r.quota,
  setupFee: Number(r.setup_fee), notes: r.notes, isDemo: r.is_demo,
  createdAt: new Date(r.created_at).toISOString(),
});

const mapVideo = (r) => ({
  id: Number(r.id), clientId: Number(r.client_id), title: r.title, keyword: r.keyword,
  stage: r.stage, approvalStatus: r.approval_status,
  scheduledDate: r.scheduled_date ? new Date(r.scheduled_date).toISOString().slice(0, 10) : null,
  youtubeUrl: r.youtube_url, notes: r.notes, isDemo: r.is_demo,
  publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

/* ---------------- repository ---------------- */

export async function getState() {
  let clients, videos;
  if (dbMode() === "postgres") {
    const db = getPool();
    clients = (await db.query("SELECT * FROM clients ORDER BY id")).rows.map(mapClient);
    videos = (await db.query("SELECT * FROM videos ORDER BY id")).rows.map(mapVideo);
  } else {
    const store = demoStore();
    clients = store.clients;
    videos = store.videos;
  }
  return { mode: dbMode(), clients, videos, summary: summarize(clients, videos) };
}

export async function createClient(input) {
  const plan = ["launch", "growth", "scale"].includes(input.plan) ? input.plan : "growth";
  const founding = Boolean(input.founding);
  const { clients } = await getState();
  if (founding && clients.filter((c) => c.founding).length >= FOUNDING_LIMIT) {
    throw new Error(`All ${FOUNDING_LIMIT} founding spots are taken.`);
  }
  const pricing = clientPricing(plan, founding);
  const record = {
    name: String(input.name || "").trim(),
    email: String(input.email || "").trim(),
    channelName: String(input.channelName || "").trim(),
    channelUrl: String(input.channelUrl || "").trim(),
    niche: String(input.niche || "").trim(),
    plan, founding,
    status: ["active", "prospect", "paused", "cancelled"].includes(input.status) ? input.status : "active",
    ...pricing,
    notes: String(input.notes || "").trim(),
  };
  if (!record.name) throw new Error("Client name is required.");

  if (dbMode() === "postgres") {
    const { rows } = await getPool().query(
      `INSERT INTO clients (name,email,channel_name,channel_url,niche,plan,founding,status,monthly_price,quota,setup_fee,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [record.name, record.email, record.channelName, record.channelUrl, record.niche,
       record.plan, record.founding, record.status, record.monthlyPrice, record.quota,
       record.setupFee, record.notes],
    );
    return mapClient(rows[0]);
  }
  const store = demoStore();
  const client = { id: store.nextClientId++, ...record, isDemo: true, createdAt: new Date().toISOString() };
  store.clients.push(client);
  return client;
}

export async function createVideo(input) {
  const title = String(input.title || "").trim();
  if (!title) throw new Error("Video title is required.");
  const stage = STAGES.includes(input.stage) ? input.stage : "idea";
  const record = {
    clientId: Number(input.clientId),
    title,
    keyword: String(input.keyword || "").trim(),
    stage,
    approvalStatus: stage === "script" ? "pending" : "not_needed",
    scheduledDate: input.scheduledDate || null,
    notes: String(input.notes || "").trim(),
  };
  if (!record.clientId) throw new Error("Choose a client for the video.");

  if (dbMode() === "postgres") {
    const db = getPool();
    const { rows } = await db.query(
      `INSERT INTO videos (client_id,title,keyword,stage,approval_status,scheduled_date,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [record.clientId, record.title, record.keyword, record.stage,
       record.approvalStatus, record.scheduledDate, record.notes],
    );
    await db.query(
      "INSERT INTO jobs (video_id, status, current_stage) VALUES ($1, 'queued', $2)",
      [rows[0].id, record.stage],
    );
    return mapVideo(rows[0]);
  }
  const store = demoStore();
  if (!store.clients.some((c) => c.id === record.clientId)) throw new Error("Client not found.");
  const video = {
    id: store.nextVideoId++, ...record, youtubeUrl: "", isDemo: true,
    publishedAt: stage === "published" ? new Date().toISOString() : null,
    createdAt: new Date().toISOString(),
  };
  store.videos.push(video);
  return video;
}

export async function moveVideo(id, stage) {
  if (!STAGES.includes(stage)) throw new Error(`Unknown stage: ${stage}`);
  const publishedAt = stage === "published" ? new Date() : null;
  if (dbMode() === "postgres") {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE videos SET stage=$2, published_at=COALESCE($3, published_at),
         approval_status=CASE WHEN $2='script' AND approval_status='not_needed'
           THEN 'pending' ELSE approval_status END, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [id, stage, publishedAt],
    );
    if (!rows[0]) throw new Error("Video not found.");
    await db.query(
      "UPDATE jobs SET current_stage=$2, status=CASE WHEN $2='published' THEN 'done' ELSE status END, updated_at=now() WHERE video_id=$1",
      [id, stage],
    );
    return mapVideo(rows[0]);
  }
  const video = demoStore().videos.find((v) => v.id === Number(id));
  if (!video) throw new Error("Video not found.");
  video.stage = stage;
  if (stage === "published" && !video.publishedAt) video.publishedAt = new Date().toISOString();
  if (stage === "script" && video.approvalStatus === "not_needed") video.approvalStatus = "pending";
  return video;
}

export async function approveVideo(id) {
  // Approving a script advances the video to voiceover.
  if (dbMode() === "postgres") {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE videos SET approval_status='approved',
         stage=CASE WHEN stage='script' THEN 'voiceover' ELSE stage END, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [id],
    );
    if (!rows[0]) throw new Error("Video not found.");
    await db.query(
      "UPDATE jobs SET current_stage=$2, status='queued', updated_at=now() WHERE video_id=$1",
      [id, rows[0].stage],
    );
    return mapVideo(rows[0]);
  }
  const video = demoStore().videos.find((v) => v.id === Number(id));
  if (!video) throw new Error("Video not found.");
  video.approvalStatus = "approved";
  if (video.stage === "script") video.stage = "voiceover";
  return video;
}
