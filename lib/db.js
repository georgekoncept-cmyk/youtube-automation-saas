import pg from "pg";
import { clientAccess, clientPricing, foundingSpotTaken, FOUNDING_LIMIT, FOUNDING_RESERVATION_MINUTES, isPlaceholderVideoTitle, PLACEHOLDER_VIDEO_TITLE, PLANS, queueDiagnostics, STAGES, summarize, quotaUsed, normalizeApprovalMode, normalizeVideoFormat, normalizeVisualStyle, normalizeVoiceName } from "./domain.js";
import { aiStatus, MAX_SCRIPT_REGENERATIONS } from "./ai.js";
import {
  createInviteToken, hashInviteToken, hashPassword, inviteIsValid, verifyPassword,
} from "./portal-auth.js";
import {
  EMAIL_CODE_MAX_ATTEMPTS, EMAIL_CODE_MAX_SENDS_PER_HOUR,
  EMAIL_CODE_RESEND_COOLDOWN_SECONDS, EMAIL_CODE_TTL_MS,
  emailCodeMatches, emailProvider, emailSender, emailSendingConfigured,
  generateEmailCode, hashEmailCode, sendEmail, sendVerificationEmail,
} from "./email-verification.js";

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
export function getPool() {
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


let schemaReady;
export async function ensureSchema(db) {
  // Self-healing: create tables if the connected database is empty
  // (e.g. schema was run in a different Supabase project than the one
  // Vercel connected). Idempotent; runs once per server instance.
  if (!schemaReady) {
    schemaReady = (async () => {
      const { rows } = await db.query(
        "SELECT to_regclass('public.clients') AS t",
      );
      if (!rows[0].t) await db.query(SCHEMA_SQL);
      // Always run the idempotent column/index migration so databases
      // created before the creator portal upgrade in place.
      await db.query(PORTAL_MIGRATION_SQL);
      await db.query(BILLING_MIGRATION_SQL);
      await db.query(EMAIL_VERIFICATION_MIGRATION_SQL);
      await db.query(EMAIL_STATUS_MIGRATION_SQL);
      await db.query(AI_CONTENT_MIGRATION_SQL);
      await db.query(VOICEOVER_MIGRATION_SQL);
      await db.query(IMAGES_MIGRATION_SQL);
      await db.query(RENDER_MIGRATION_SQL);
      await db.query(APPROVAL_MIGRATION_SQL);
      await db.query(TRANSIENT_RETRY_MIGRATION_SQL);
    })().catch((err) => { schemaReady = undefined; throw err; });
  }
  return schemaReady;
}

const SCHEMA_SQL = `-- YouTube Automation SaaS schema (Postgres)
-- Apply with: DATABASE_URL=postgres://... npm run db:migrate

CREATE TABLE IF NOT EXISTS admin_users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clients (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  channel_name TEXT NOT NULL DEFAULT '',
  channel_url TEXT NOT NULL DEFAULT '',
  niche TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT 'growth' CHECK (plan IN ('launch', 'growth', 'scale')),
  founding BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'prospect', 'paused', 'cancelled', 'pending_payment', 'past_due')),
  monthly_price NUMERIC(10, 2) NOT NULL DEFAULT 500,
  quota INTEGER NOT NULL DEFAULT 8,
  setup_fee NUMERIC(10, 2) NOT NULL DEFAULT 250,
  notes TEXT NOT NULL DEFAULT '',
  login_email TEXT,
  password_hash TEXT,
  invite_token_hash TEXT,
  invite_expires_at TIMESTAMPTZ,
  voice_style TEXT NOT NULL DEFAULT '',
  voice_name TEXT NOT NULL DEFAULT 'Kore',
  visual_style TEXT NOT NULL DEFAULT 'cinematic',
  topics_to_avoid TEXT NOT NULL DEFAULT '',
  approval_mode TEXT NOT NULL DEFAULT 'auto',
  payment_provider TEXT,
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  subscription_status TEXT,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  founding_reserved_until TIMESTAMPTZ,
  email_verified_at TIMESTAMPTZ,
  email_code_hash TEXT,
  email_code_expires_at TIMESTAMPTZ,
  email_code_attempts INTEGER NOT NULL DEFAULT 0,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS videos (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  keyword TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'idea' CHECK (stage IN (
    'idea', 'script', 'voiceover', 'images', 'video', 'editing',
    'keywords_captions', 'published'
  )),
  approval_status TEXT NOT NULL DEFAULT 'not_needed'
    CHECK (approval_status IN ('pending', 'approved', 'changes_requested', 'not_needed')),
  scheduled_date DATE,
  youtube_url TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT 'long' CHECK (format IN ('long', 'short')),
  topic_direction TEXT NOT NULL DEFAULT '',
  idea_title TEXT NOT NULL DEFAULT '',
  title_options JSONB NOT NULL DEFAULT '[]'::jsonb,
  hook TEXT NOT NULL DEFAULT '',
  outline JSONB NOT NULL DEFAULT '[]'::jsonb,
  script_text TEXT NOT NULL DEFAULT '',
  script_provider TEXT,
  script_model TEXT,
  script_tokens INTEGER,
  script_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  script_generated_at TIMESTAMPTZ,
  script_regenerations INTEGER NOT NULL DEFAULT 0,
  change_note TEXT NOT NULL DEFAULT '',
  seo_title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  captions_text TEXT NOT NULL DEFAULT '',
  pinned_comment TEXT NOT NULL DEFAULT '',
  thumbnail_texts JSONB NOT NULL DEFAULT '[]'::jsonb,
  seo_provider TEXT,
  seo_model TEXT,
  seo_tokens INTEGER,
  seo_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  seo_generated_at TIMESTAMPTZ,
  voiceover_provider TEXT,
  voiceover_model TEXT,
  voiceover_voice TEXT,
  voiceover_duration_seconds NUMERIC(10, 1),
  voiceover_characters INTEGER,
  voiceover_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  voiceover_generated_at TIMESTAMPTZ,
  audio_path TEXT,
  audio_storage TEXT,
  audio_bytes INTEGER,
  audio_data TEXT,
  images JSONB NOT NULL DEFAULT '[]'::jsonb,
  images_provider TEXT,
  images_model TEXT,
  images_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  images_generated_at TIMESTAMPTZ,
  images_fallback_reason TEXT,
  thumbnail_image_index INTEGER NOT NULL DEFAULT 0,
  rendered_video_path TEXT,
  rendered_video_data TEXT,
  rendered_video_storage TEXT,
  rendered_video_bytes INTEGER,
  rendered_video_duration_seconds NUMERIC(10, 1),
  rendered_video_provider TEXT,
  rendered_video_status TEXT,
  rendered_video_error TEXT,
  rendered_video_generated_at TIMESTAMPTZ,
  rendered_captions_path TEXT,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS videos_client_idx ON videos (client_id);
CREATE INDEX IF NOT EXISTS videos_stage_idx ON videos (stage);
CREATE INDEX IF NOT EXISTS videos_approval_idx ON videos (approval_status);

-- One automation job per video production run; the worker (next milestone)
-- claims queued jobs and persists every stage transition here.
CREATE TABLE IF NOT EXISTS jobs (
  id BIGSERIAL PRIMARY KEY,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'paused_approval', 'failed', 'done', 'cancelled')),
  current_stage TEXT NOT NULL DEFAULT 'idea',
  attempts INTEGER NOT NULL DEFAULT 0,
  transient_attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs (status, created_at);

CREATE TABLE IF NOT EXISTS activity (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT REFERENCES clients(id) ON DELETE SET NULL,
  video_id BIGINT REFERENCES videos(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Key/value app settings. Also holds 'email_send_status': last
-- verification-email attempt (provider, sender, result, sanitized
-- provider error) for admin diagnostics. Never stores keys or codes.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  client_id BIGINT REFERENCES clients(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_attempts (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  identifier TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_attempts_idx ON auth_attempts (kind, identifier, created_at);

-- Creator portal (added after first deploy): invite/login + channel settings.
-- Idempotent so existing databases upgrade in place.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS login_email TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS invite_token_hash TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS invite_expires_at TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS voice_style TEXT NOT NULL DEFAULT '';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS topics_to_avoid TEXT NOT NULL DEFAULT '';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'auto';
CREATE UNIQUE INDEX IF NOT EXISTS clients_login_email_idx
  ON clients (lower(login_email)) WHERE login_email IS NOT NULL AND login_email <> '';

-- Email confirmation (6-digit code) for self-serve signup. The backfill
-- runs ONLY the first time the column is added, so every client that
-- existed before this feature counts as verified and is never locked
-- out; only new self-serve signups (email_verified_at NULL) must enter
-- a code. Re-running this schema later never verifies a pending signup.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.clients'::regclass
      AND attname = 'email_verified_at' AND NOT attisdropped
  ) THEN
    ALTER TABLE clients ADD COLUMN email_verified_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN email_code_hash TEXT;
    ALTER TABLE clients ADD COLUMN email_code_expires_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN email_code_attempts INTEGER NOT NULL DEFAULT 0;
    UPDATE clients SET email_verified_at = now() WHERE email_verified_at IS NULL;
  ELSE
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_hash TEXT;
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_expires_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_attempts INTEGER NOT NULL DEFAULT 0;
  END IF;
END $$;

-- Security (Supabase): the app connects server-side directly to Postgres
-- and never uses Supabase's Data API, so lock the public API out entirely.
-- RLS on with no policies + revoke anon/authenticated grants. The direct
-- Postgres connection bypasses RLS as table owner, so the app is unaffected.
ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clients     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.videos      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settings    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_attempts  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.admin_users FROM anon, authenticated;
REVOKE ALL ON TABLE public.clients     FROM anon, authenticated;
REVOKE ALL ON TABLE public.videos      FROM anon, authenticated;
REVOKE ALL ON TABLE public.jobs        FROM anon, authenticated;
REVOKE ALL ON TABLE public.activity    FROM anon, authenticated;
REVOKE ALL ON TABLE public.settings    FROM anon, authenticated;
REVOKE ALL ON TABLE public.payment_events FROM anon, authenticated;
REVOKE ALL ON TABLE public.auth_attempts  FROM anon, authenticated;
`;


const PORTAL_MIGRATION_SQL = `
ALTER TABLE clients ADD COLUMN IF NOT EXISTS login_email TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS invite_token_hash TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS invite_expires_at TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS voice_style TEXT NOT NULL DEFAULT '';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS topics_to_avoid TEXT NOT NULL DEFAULT '';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'auto';
CREATE UNIQUE INDEX IF NOT EXISTS clients_login_email_idx
  ON clients (lower(login_email)) WHERE login_email IS NOT NULL AND login_email <> '';
`;


const BILLING_MIGRATION_SQL = `
ALTER TABLE clients ADD COLUMN IF NOT EXISTS payment_provider TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS provider_customer_id TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS provider_subscription_id TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS subscription_status TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS founding_reserved_until TIMESTAMPTZ;
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'clients'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
      AND pg_get_constraintdef(oid) NOT LIKE '%pending_payment%'
  LOOP
    EXECUTE format('ALTER TABLE clients DROP CONSTRAINT %I', r.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'clients'::regclass AND conname = 'clients_status_check'
  ) THEN
    ALTER TABLE clients ADD CONSTRAINT clients_status_check
      CHECK (status IN ('active','prospect','paused','cancelled','pending_payment','past_due'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  client_id BIGINT REFERENCES clients(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS auth_attempts (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  identifier TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_attempts_idx ON auth_attempts (kind, identifier, created_at);
ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_events FROM anon, authenticated;
REVOKE ALL ON TABLE public.auth_attempts FROM anon, authenticated;
`;

// Always-run, idempotent: adds email-confirmation columns and, only on
// first add, backfills existing clients as verified (see DO block).
export const EMAIL_VERIFICATION_MIGRATION_SQL = `-- Email confirmation (6-digit code) for self-serve signup. The backfill
-- runs ONLY the first time the column is added, so every client that
-- existed before this feature counts as verified and is never locked
-- out; only new self-serve signups (email_verified_at NULL) must enter
-- a code. Re-running this schema later never verifies a pending signup.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.clients'::regclass
      AND attname = 'email_verified_at' AND NOT attisdropped
  ) THEN
    ALTER TABLE clients ADD COLUMN email_verified_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN email_code_hash TEXT;
    ALTER TABLE clients ADD COLUMN email_code_expires_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN email_code_attempts INTEGER NOT NULL DEFAULT 0;
    UPDATE clients SET email_verified_at = now() WHERE email_verified_at IS NULL;
  ELSE
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_hash TEXT;
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_expires_at TIMESTAMPTZ;
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS email_code_attempts INTEGER NOT NULL DEFAULT 0;
  END IF;
END $$;`;

// Always-run, idempotent: settings table backing the admin email-status
// diagnostics (key 'email_send_status'). Safe on existing databases.
export const EMAIL_STATUS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.settings FROM anon, authenticated;
`;

// Always-run, idempotent: video format (long-form/Shorts, both supported)
// plus AI idea/script content storage. Existing videos default to long.
export const AI_CONTENT_MIGRATION_SQL = `
ALTER TABLE videos ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'long';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS topic_direction TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS idea_title TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS title_options JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS hook TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS outline JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_text TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_model TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_tokens INTEGER;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_generated_at TIMESTAMPTZ;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS script_regenerations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS change_note TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_title TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS captions_text TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS pinned_comment TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS thumbnail_texts JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_model TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_tokens INTEGER;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS seo_generated_at TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'videos'::regclass AND conname = 'videos_format_check'
  ) THEN
    ALTER TABLE videos ADD CONSTRAINT videos_format_check
      CHECK (format IN ('long', 'short'));
  END IF;
END $$;
`;

// Always-run, idempotent: client voice selection + voiceover (TTS)
// result storage. audio_data is a base64 fallback for small files
// when Supabase Storage is not connected; it is never sent to the
// browser in state payloads (see publicVideo).
export const VOICEOVER_MIGRATION_SQL = `
ALTER TABLE clients ADD COLUMN IF NOT EXISTS voice_name TEXT NOT NULL DEFAULT 'Kore';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_model TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_voice TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_duration_seconds NUMERIC(10, 1);
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_characters INTEGER;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS voiceover_generated_at TIMESTAMPTZ;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS audio_path TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS audio_storage TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS audio_bytes INTEGER;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS audio_data TEXT;
`;

// Always-run, idempotent: client visual style + scene images storage.
// videos.images is a JSONB array of scene metadata (prompt, provider,
// storage path or small base64 fallback); base64 is stripped before
// any browser payload (see publicVideo).
export const IMAGES_MIGRATION_SQL = `
ALTER TABLE clients ADD COLUMN IF NOT EXISTS visual_style TEXT NOT NULL DEFAULT 'cinematic';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_model TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_generated_at TIMESTAMPTZ;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_fallback_reason TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS thumbnail_image_index INTEGER NOT NULL DEFAULT 0;
`;

// Always-run, idempotent: editing-stage render result storage.
// rendered_video_data is a base64 fallback for small MP4s (mock
// previews / short Shorts) when Supabase Storage is not connected;
// it is never sent to the browser in state payloads (publicVideo).
// rendered_video_status: ready | queued_for_worker | mock | failed.
export const RENDER_MIGRATION_SQL = `
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_path TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_data TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_storage TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_bytes INTEGER;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_duration_seconds NUMERIC(10, 1);
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_status TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_error TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_video_generated_at TIMESTAMPTZ;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS rendered_captions_path TEXT;
`;

// One-time, marker-guarded (George, 2026-12-19): generation is fully
// hands-off by default and the admin never approves videos. Every
// existing client was created with approval_mode='script' as the old
// default, and an explicit opt-in is indistinguishable from that
// default, so all existing clients move to 'auto' once; creators who
// want script review opt back in under portal Settings, and the
// marker guarantees that later choice is never reset. Videos already
// paused at script approval resume at voiceover (script is written),
// and their jobs requeue.
export const APPROVAL_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE clients ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE clients ALTER COLUMN approval_mode SET DEFAULT 'auto';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'approval_default_auto_v1') THEN
    UPDATE clients SET approval_mode = 'auto', updated_at = now()
      WHERE approval_mode IS DISTINCT FROM 'auto';
    UPDATE videos SET stage = 'voiceover', approval_status = 'not_needed', updated_at = now()
      WHERE stage = 'script' AND approval_status = 'pending';
    UPDATE jobs j SET status = 'queued', current_stage = v.stage, updated_at = now()
      FROM videos v
      WHERE j.video_id = v.id AND j.status = 'paused_approval';
    INSERT INTO settings (key, value)
      VALUES ('approval_default_auto_v1',
              '{"note":"Hands-off default: existing clients set to auto (old script default was indistinguishable from opt-in); pending scripts resumed at voiceover."}'::jsonb)
      ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
`;

// Always-run, idempotent: transient provider-error backoff on jobs
// (Gemini 503 high demand / 429 / timeout). next_attempt_at delays
// the next claim (1/5/15 min) without burning the normal attempt
// cap; transient_attempts caps total transient retries separately.
export const TRANSIENT_RETRY_MIGRATION_SQL = `
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS transient_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS jobs_next_attempt_idx ON jobs (status, next_attempt_at);
`;

/* ---------------- demo store ---------------- */

function daysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function seedDemo() {
  const now = new Date().toISOString();
  const clients = [
    { id: 1, emailVerifiedAt: now, emailCodeHash: null, emailCodeExpiresAt: null, emailCodeAttempts: 0, name: "Demo: Maya Chen", email: "maya@demo.local", loginEmail: "maya@demo.local", passwordHash: hashPassword("demo-creator"), inviteTokenHash: null, inviteExpiresAt: null, voiceStyle: "Warm, plain-English, no hype", voiceName: "Kore", visualStyle: "cinematic", topicsToAvoid: "Crypto speculation, tax advice", approvalMode: "auto", channelName: "Demo Money Lab", channelUrl: "", niche: "Personal finance", plan: "growth", founding: true, status: "active", monthlyPrice: 350, quota: 8, setupFee: 0, notes: "Demo client. Founding spot 1 of 3.", isDemo: true, createdAt: now },
    { id: 2, emailVerifiedAt: now, emailCodeHash: null, emailCodeExpiresAt: null, emailCodeAttempts: 0, loginEmail: null, passwordHash: null, inviteTokenHash: null, inviteExpiresAt: null, voiceStyle: "", voiceName: "Puck", visualStyle: "illustration", topicsToAvoid: "", approvalMode: "auto", name: "Demo: Jordan Blake", email: "", channelName: "Demo Fit Channel", channelUrl: "", niche: "Fitness", plan: "launch", founding: false, status: "active", monthlyPrice: 250, quota: 4, setupFee: 250, notes: "Demo client on Launch.", isDemo: true, createdAt: now },
    { id: 3, emailVerifiedAt: now, emailCodeHash: null, emailCodeExpiresAt: null, emailCodeAttempts: 0, loginEmail: null, passwordHash: null, inviteTokenHash: null, inviteExpiresAt: null, voiceStyle: "", voiceName: "Aoede", visualStyle: "photo", topicsToAvoid: "", approvalMode: "auto", name: "Demo: Priya Nair", email: "", channelName: "Demo Tech Reviews", channelUrl: "", niche: "Tech reviews", plan: "growth", founding: false, status: "prospect", monthlyPrice: 500, quota: 8, setupFee: 250, notes: "Demo prospect — not counted in MRR.", isDemo: true, createdAt: now },
  ];
  const video = (id, clientId, title, keyword, stage, approvalStatus, scheduledDate, notes) => ({
    id, clientId, title, keyword, topicDirection: "", stage, approvalStatus, scheduledDate,
    youtubeUrl: "", notes, isDemo: true,
    publishedAt: stage === "published" ? `${scheduledDate}T12:00:00.000Z` : null,
    createdAt: now,
  });
  const videos = [
    video(1, 1, "Index Funds Explained in 8 Minutes", "index funds for beginners", "published", "approved", daysFromNow(-2), "Demo video, already published."),
    video(2, 1, "5 Money Mistakes Keeping You Broke", "money mistakes to avoid", "published", "approved", daysFromNow(-6), "Demo video, already published."),
    video(3, 1, "How to Budget on an Irregular Income", "budgeting irregular income", "keywords_captions", "approved", daysFromNow(2), "Keywords and captions are the last step before publish."),
    video(4, 1, "Roth IRA vs 401(k): Which First?", "roth ira vs 401k", "voiceover", "not_needed", daysFromNow(6), "Hands-off: script flowed straight to voiceover, no approval pause."),
    video(5, 2, "20-Minute Full Body Workout, No Equipment", "full body workout no equipment", "editing", "approved", daysFromNow(4), "In editing now."),
    video(6, 2, "What 30 Days of Push-Ups Does to Your Body", "30 day push up challenge", "voiceover", "approved", daysFromNow(9), "Voiceover in progress."),
    video(7, 2, "Protein Myths That Waste Your Money", "protein myths", "voiceover", "not_needed", daysFromNow(12), "Hands-off: no approval pause."),
    video(8, 3, "I Tested 3 Budget Laptops for a Week", "best budget laptop", "images", "approved", null, "Prospect channel — publish date TBD."),
    video(9, 3, "AI Tools Every Student Should Know", "ai tools for students", "idea", "not_needed", null, "Fresh idea, not scripted yet."),
  ];
  const jobs = videos.map((v, i) => ({
    id: i + 1, videoId: v.id,
    status: v.stage === "published" ? "done"
      : v.approvalStatus === "pending" ? "paused_approval" : "queued",
    currentStage: v.stage, attempts: 0, transientAttempts: 0, nextAttemptAt: null, lastError: null, costUsd: 0,
    createdAt: now, updatedAt: now,
  }));
  return { clients, videos, jobs, activity: [], nextClientId: 4, nextVideoId: 10, nextJobId: 10, nextActivityId: 1 };
}

export function demoStore() {
  if (!globalThis.__ytDemoStore) globalThis.__ytDemoStore = seedDemo();
  return globalThis.__ytDemoStore;
}

/* ---------------- row mapping ---------------- */

const mapClient = (r) => ({
  id: Number(r.id), name: r.name, email: r.email, channelName: r.channel_name,
  channelUrl: r.channel_url, niche: r.niche, plan: r.plan, founding: r.founding,
  status: r.status, monthlyPrice: Number(r.monthly_price), quota: r.quota,
  setupFee: Number(r.setup_fee), notes: r.notes, isDemo: r.is_demo,
  loginEmail: r.login_email || null,
  portalStatus: r.password_hash ? "active" : r.invite_token_hash ? "invited" : "not_invited",
  voiceStyle: r.voice_style || "", voiceName: r.voice_name || "Kore",
  visualStyle: r.visual_style || "cinematic",
  topicsToAvoid: r.topics_to_avoid || "",
  approvalMode: normalizeApprovalMode(r.approval_mode),
  paymentProvider: r.payment_provider || null,
  providerCustomerId: r.provider_customer_id || null,
  providerSubscriptionId: r.provider_subscription_id || null,
  subscriptionStatus: r.subscription_status || null,
  currentPeriodEnd: r.current_period_end ? new Date(r.current_period_end).toISOString() : null,
  cancelAtPeriodEnd: Boolean(r.cancel_at_period_end),
  foundingReservedUntil: r.founding_reserved_until ? new Date(r.founding_reserved_until).toISOString() : null,
  emailVerifiedAt: r.email_verified_at ? new Date(r.email_verified_at).toISOString() : null,
  emailVerified: Boolean(r.email_verified_at),
  createdAt: new Date(r.created_at).toISOString(),
});

const mapVideo = (r) => ({
  id: Number(r.id), clientId: Number(r.client_id), title: r.title, keyword: r.keyword,
  stage: r.stage, approvalStatus: r.approval_status,
  format: r.format || "long",
  topicDirection: r.topic_direction || "",
  ideaTitle: r.idea_title || "", titleOptions: r.title_options || [],
  hook: r.hook || "", outline: r.outline || [],
  scriptText: r.script_text || "", scriptProvider: r.script_provider || null,
  scriptModel: r.script_model || null,
  scriptTokens: r.script_tokens ?? null,
  scriptCostUsd: Number(r.script_cost_usd || 0),
  scriptGeneratedAt: r.script_generated_at ? new Date(r.script_generated_at).toISOString() : null,
  scriptRegenerations: r.script_regenerations || 0,
  changeNote: r.change_note || "",
  seoTitle: r.seo_title || "", description: r.description || "",
  tags: r.tags || [], captionsText: r.captions_text || "",
  pinnedComment: r.pinned_comment || "", thumbnailTexts: r.thumbnail_texts || [],
  seoProvider: r.seo_provider || null, seoModel: r.seo_model || null,
  seoTokens: r.seo_tokens ?? null, seoCostUsd: Number(r.seo_cost_usd || 0),
  seoGeneratedAt: r.seo_generated_at ? new Date(r.seo_generated_at).toISOString() : null,
  voiceoverProvider: r.voiceover_provider || null,
  voiceoverModel: r.voiceover_model || null,
  voiceoverVoice: r.voiceover_voice || null,
  voiceoverDurationSeconds: r.voiceover_duration_seconds == null ? null : Number(r.voiceover_duration_seconds),
  voiceoverCharacters: r.voiceover_characters ?? null,
  voiceoverCostUsd: Number(r.voiceover_cost_usd || 0),
  voiceoverGeneratedAt: r.voiceover_generated_at ? new Date(r.voiceover_generated_at).toISOString() : null,
  audioPath: r.audio_path || null,
  audioStorage: r.audio_storage || null,
  audioBytes: r.audio_bytes ?? null,
  hasVoiceoverAudio: Boolean(r.audio_path || r.audio_data),
  voiceoverAudioUrl: (r.audio_path || r.audio_data) ? `/api/media/${Number(r.id)}/audio` : null,
  images: publicImages(r.images, r.id),
  imagesProvider: r.images_provider || null,
  imagesModel: r.images_model || null,
  imagesCostUsd: Number(r.images_cost_usd || 0),
  imagesGeneratedAt: r.images_generated_at ? new Date(r.images_generated_at).toISOString() : null,
  imagesFallbackReason: r.images_fallback_reason || null,
  thumbnailImageIndex: r.thumbnail_image_index ?? 0,
  renderedVideoPath: r.rendered_video_path || null,
  renderedVideoStorage: r.rendered_video_storage || null,
  renderedVideoBytes: r.rendered_video_bytes ?? null,
  renderedVideoDurationSeconds: r.rendered_video_duration_seconds == null ? null : Number(r.rendered_video_duration_seconds),
  renderedVideoProvider: r.rendered_video_provider || null,
  renderedVideoStatus: r.rendered_video_status || null,
  renderedVideoError: r.rendered_video_error || null,
  renderedVideoGeneratedAt: r.rendered_video_generated_at ? new Date(r.rendered_video_generated_at).toISOString() : null,
  renderedCaptionsPath: r.rendered_captions_path || null,
  hasRenderedVideo: Boolean(r.rendered_video_path || r.rendered_video_data),
  renderedVideoUrl: (r.rendered_video_path || r.rendered_video_data) ? `/api/media/${Number(r.id)}/video` : null,
  scheduledDate: r.scheduled_date ? new Date(r.scheduled_date).toISOString().slice(0, 10) : null,
  youtubeUrl: r.youtube_url, notes: r.notes, isDemo: r.is_demo,
  publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

/**
 * Browser-safe video shape: strips the base64 audio fallback and
 * exposes only whether audio exists + the authenticated media URL.
 */
/** Browser-safe scene image metadata: no base64, authenticated URL only. */
export function publicImages(images, videoId) {
  return (Array.isArray(images) ? images : []).map((img) => {
    const { data, path, ...rest } = img || {};
    return {
      ...rest,
      hasImage: Boolean(path || data),
      url: (path || data) ? `/api/media/${Number(videoId)}/image/${Number(img.index)}` : null,
    };
  });
}

export function publicVideo(video) {
  if (!video) return video;
  const { audioData, renderedVideoData, ...rest } = video;
  const hasVoiceoverAudio = Boolean(video.audioPath || audioData);
  const hasRenderedVideo = Boolean(video.renderedVideoPath || renderedVideoData);
  return {
    ...rest,
    images: publicImages(video.images, video.id),
    hasVoiceoverAudio,
    voiceoverAudioUrl: hasVoiceoverAudio ? `/api/media/${Number(video.id)}/audio` : null,
    hasRenderedVideo,
    renderedVideoUrl: hasRenderedVideo ? `/api/media/${Number(video.id)}/video` : null,
  };
}

export const mapJob = (r) => ({
  id: Number(r.id), videoId: Number(r.video_id), status: r.status,
  currentStage: r.current_stage, attempts: r.attempts, lastError: r.last_error,
  transientAttempts: r.transient_attempts || 0,
  nextAttemptAt: r.next_attempt_at ? new Date(r.next_attempt_at).toISOString() : null,
  costUsd: Number(r.cost_usd),
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

export function jobCounts(jobs) {
  const counts = { queued: 0, running: 0, paused_approval: 0, failed: 0, done: 0, cancelled: 0 };
  for (const job of jobs) if (job.status in counts) counts[job.status] += 1;
  return counts;
}

/** Demo store may predate jobs/activity (hot reload); backfill in place. */
/**
 * Demo mirror of the SQL backfill: clients that existed before email
 * confirmation (no emailVerifiedAt field at all) count as verified.
 * An explicit null is a new self-serve signup still owing a code and
 * must stay unverified.
 */
export function backfillLegacyEmailVerification(store) {
  const now = new Date().toISOString();
  for (const client of store.clients) {
    if (!("emailVerifiedAt" in client)) client.emailVerifiedAt = now;
    client.emailCodeHash ??= null;
    client.emailCodeExpiresAt ??= null;
    client.emailCodeAttempts ??= 0;
  }
  return store;
}

export function ensureDemoJobs(store) {
  backfillLegacyEmailVerification(store);
  for (const client of store.clients) {
    client.loginEmail ??= null;
    client.passwordHash ??= null;
    client.inviteTokenHash ??= null;
    client.inviteExpiresAt ??= null;
    client.voiceStyle ??= "";
    client.voiceName ??= "Kore";
    client.visualStyle ??= "cinematic";
    client.topicsToAvoid ??= "";
    client.approvalMode = normalizeApprovalMode(client.approvalMode);
    client.paymentProvider ??= client.status === "active" ? "demo" : null;
    client.providerCustomerId ??= null;
    client.providerSubscriptionId ??= null;
    client.subscriptionStatus ??= client.status === "active" ? "active" : null;
    client.currentPeriodEnd ??= null;
    client.cancelAtPeriodEnd ??= false;
    client.foundingReservedUntil ??= null;
  }
  if (!store.paymentEvents) store.paymentEvents = [];
  if (!store.authAttempts) store.authAttempts = [];
  if (!("emailSendStatus" in store)) store.emailSendStatus = null;
  if (!store.jobs) store.jobs = [];
  for (const job of store.jobs) {
    job.transientAttempts ??= 0;
    job.nextAttemptAt ??= null;
  }
  if (!store.activity) store.activity = [];
  if (!store.nextJobId) store.nextJobId = store.jobs.length + 1;
  if (!store.nextActivityId) store.nextActivityId = store.activity.length + 1;
  for (const video of store.videos) {
    video.format ??= "long";
    video.topicDirection ??= "";
    video.ideaTitle ??= "";
    video.titleOptions ??= [];
    video.hook ??= "";
    video.outline ??= [];
    video.scriptText ??= "";
    video.scriptProvider ??= null;
    video.scriptModel ??= null;
    video.scriptTokens ??= null;
    video.scriptCostUsd ??= 0;
    video.scriptGeneratedAt ??= null;
    video.scriptRegenerations ??= 0;
    video.changeNote ??= "";
    video.seoTitle ??= "";
    video.description ??= "";
    video.tags ??= [];
    video.captionsText ??= "";
    video.pinnedComment ??= "";
    video.thumbnailTexts ??= [];
    video.seoProvider ??= null;
    video.seoModel ??= null;
    video.seoTokens ??= null;
    video.seoCostUsd ??= 0;
    video.seoGeneratedAt ??= null;
    video.voiceoverProvider ??= null;
    video.voiceoverModel ??= null;
    video.voiceoverVoice ??= null;
    video.voiceoverDurationSeconds ??= null;
    video.voiceoverCharacters ??= null;
    video.voiceoverCostUsd ??= 0;
    video.voiceoverGeneratedAt ??= null;
    video.audioPath ??= null;
    video.audioStorage ??= null;
    video.audioBytes ??= null;
    video.audioData ??= null;
    video.images ??= [];
    video.imagesProvider ??= null;
    video.imagesModel ??= null;
    video.imagesCostUsd ??= 0;
    video.imagesGeneratedAt ??= null;
    video.imagesFallbackReason ??= null;
    video.thumbnailImageIndex ??= 0;
    video.renderedVideoPath ??= null;
    video.renderedVideoData ??= null;
    video.renderedVideoStorage ??= null;
    video.renderedVideoBytes ??= null;
    video.renderedVideoDurationSeconds ??= null;
    video.renderedVideoProvider ??= null;
    video.renderedVideoStatus ??= null;
    video.renderedVideoError ??= null;
    video.renderedVideoGeneratedAt ??= null;
    video.renderedCaptionsPath ??= null;
    if (!store.jobs.some((j) => j.videoId === video.id)) {
      const now = new Date().toISOString();
      store.jobs.push({
        id: store.nextJobId++, videoId: video.id,
        status: video.stage === "published" ? "done"
          : video.approvalStatus === "pending" ? "paused_approval" : "queued",
        currentStage: video.stage, attempts: 0, transientAttempts: 0, nextAttemptAt: null, lastError: null, costUsd: 0,
        createdAt: now, updatedAt: now,
      });
    }
  }
  return store;
}

/**
 * Placeholder-title repair (George's live screenshot, 2026-12-19: a
 * video reached Published still titled "Untitled — generating
 * idea…", via manual Next clicks / a stage advance that skipped the
 * idea provider). A placeholder title must never sit past the idea
 * stage: fill it from a generated ideaTitle when one exists,
 * otherwise send the video back to Video idea and requeue its job
 * with the reason visible. Idempotent; run on state load + engine
 * passes so existing bad rows self-heal after deploy.
 */
export const PLACEHOLDER_REPAIR_MESSAGE =
  "Title was still the placeholder past the idea stage — sent back to Video idea to generate a real title.";

export async function repairPlaceholderVideos(db = null) {
  if (dbMode() === "postgres") {
    const pool = db || getPool();
    await ensureSchema(pool);
    await pool.query(
      `UPDATE videos SET title=idea_title, updated_at=now()
       WHERE title=$1 AND idea_title<>'' AND idea_title<>$1`,
      [PLACEHOLDER_VIDEO_TITLE],
    );
    const { rows } = await pool.query(
      `UPDATE videos SET stage='idea', approval_status='not_needed',
         published_at=NULL, updated_at=now()
       WHERE title=$1 AND stage<>'idea' RETURNING id`,
      [PLACEHOLDER_VIDEO_TITLE],
    );
    if (rows.length) {
      await pool.query(
        `UPDATE jobs SET status='queued', current_stage='idea', attempts=0, transient_attempts=0, next_attempt_at=NULL,
           last_error=$2, updated_at=now()
         WHERE video_id = ANY($1::bigint[])`,
        [rows.map((r) => Number(r.id)), PLACEHOLDER_REPAIR_MESSAGE],
      );
    }
    return rows.length;
  }
  const store = ensureDemoJobs(demoStore());
  let repaired = 0;
  for (const video of store.videos) {
    if (!isPlaceholderVideoTitle(video.title)) continue;
    if (video.ideaTitle && !isPlaceholderVideoTitle(video.ideaTitle)) {
      video.title = video.ideaTitle;
      continue;
    }
    if (video.stage === "idea") continue;
    video.stage = "idea";
    video.approvalStatus = "not_needed";
    video.publishedAt = null;
    const job = store.jobs.find((j) => j.videoId === video.id);
    if (job) {
      job.status = "queued";
      job.currentStage = "idea";
      job.attempts = 0;
      job.transientAttempts = 0;
      job.nextAttemptAt = null;
      job.lastError = PLACEHOLDER_REPAIR_MESSAGE;
      job.updatedAt = new Date().toISOString();
    }
    repaired += 1;
  }
  return repaired;
}

/* ---------------- repository ---------------- */

export async function getState() {
  let clients, videos, jobs, activity;
  await repairPlaceholderVideos();
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    // Backfill a job row for any video created before the worker existed.
    await db.query(
      `INSERT INTO jobs (video_id, status, current_stage)
       SELECT v.id,
         CASE WHEN v.stage='published' THEN 'done'
              WHEN v.approval_status='pending' THEN 'paused_approval'
              ELSE 'queued' END,
         v.stage
       FROM videos v
       WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.video_id = v.id)`,
    );
    clients = (await db.query("SELECT * FROM clients ORDER BY id")).rows.map(mapClient);
    videos = (await db.query("SELECT * FROM videos ORDER BY id")).rows.map(mapVideo);
    jobs = (await db.query("SELECT * FROM jobs ORDER BY id")).rows.map(mapJob);
    activity = (await db.query(
      "SELECT * FROM activity ORDER BY id DESC LIMIT 12",
    )).rows.map((r) => ({
      id: Number(r.id), videoId: r.video_id ? Number(r.video_id) : null,
      type: r.type, message: r.message,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  } else {
    const store = ensureDemoJobs(demoStore());
    clients = store.clients.map(({ passwordHash, inviteTokenHash, inviteExpiresAt, emailCodeHash, emailCodeExpiresAt, emailCodeAttempts, ...c }) => ({
      ...c,
      emailVerified: Boolean(c.emailVerifiedAt),
      portalStatus: passwordHash ? "active" : inviteTokenHash ? "invited" : "not_invited",
    }));
    videos = store.videos.map(publicVideo);
    jobs = store.jobs;
    activity = [...store.activity].slice(-12).reverse();
  }
  const jobByVideo = new Map(jobs.map((j) => [j.videoId, j]));
  for (const video of videos) {
    const job = jobByVideo.get(video.id);
    video.jobStatus = job?.status || null;
    video.jobAttempts = job?.attempts || 0;
    video.jobTransientAttempts = job?.transientAttempts || 0;
    video.jobNextAttemptAt = job?.nextAttemptAt || null;
    video.jobError = job?.lastError || null;
  }
  return {
    mode: dbMode(), clients, videos, jobs, activity,
    jobCounts: jobCounts(jobs),
    // Why the queue is empty/blocked, for the admin engine card.
    queueDiagnostics: queueDiagnostics({ clients, videos, jobs }),
    summary: summarize(clients, videos),
    ai: aiStatus(),
    // Last engine pass outcome (exact errors), for the admin card.
    engineLastRun: await getAppSetting("engine_last_run").catch(() => null),
  };
}

export async function createClient(input) {
  const plan = ["launch", "growth", "scale"].includes(input.plan) ? input.plan : "growth";
  const founding = Boolean(input.founding) && plan === "growth";
  const { clients } = await getState();
  if (founding && clients.filter((c) => foundingSpotTaken(c)).length >= FOUNDING_LIMIT) {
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
    status: ["active", "prospect", "paused", "cancelled", "pending_payment", "past_due"].includes(input.status) ? input.status : "active",
    ...pricing,
    notes: String(input.notes || "").trim(),
    voiceName: normalizeVoiceName(input.voiceName),
    visualStyle: normalizeVisualStyle(input.visualStyle),
  };
  if (!record.name) throw new Error("Client name is required.");

  if (dbMode() === "postgres") {
    const { rows } = await getPool().query(
      `INSERT INTO clients (name,email,channel_name,channel_url,niche,plan,founding,status,monthly_price,quota,setup_fee,notes,voice_name,visual_style,email_verified_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now()) RETURNING *`,
      [record.name, record.email, record.channelName, record.channelUrl, record.niche,
       record.plan, record.founding, record.status, record.monthlyPrice, record.quota,
       record.setupFee, record.notes, record.voiceName, record.visualStyle],
    );
    return mapClient(rows[0]);
  }
  const store = demoStore();
  const client = { id: store.nextClientId++, ...record, loginEmail: null, passwordHash: null, inviteTokenHash: null, inviteExpiresAt: null, emailVerifiedAt: new Date().toISOString(), emailCodeHash: null, emailCodeExpiresAt: null, emailCodeAttempts: 0, voiceStyle: "", visualStyle: record.visualStyle, topicsToAvoid: "", approvalMode: "auto", portalStatus: "not_invited", isDemo: true, createdAt: new Date().toISOString() };
  store.clients.push(client);
  return client;
}

export async function createVideo(input) {
  // Title/idea are OPTIONAL (George, 2026-12-19): creators may have
  // neither — the idea stage invents both from the channel niche.
  // An empty title stores the placeholder, which the idea stage
  // replaces; a typed title is preserved exactly. `topicDirection`
  // (alias `seed`) is optional guidance for the idea, not a title.
  const typedTitle = String(input.title || "").trim().slice(0, 300);
  const stage = STAGES.includes(input.stage) ? input.stage : "idea";
  const record = {
    clientId: Number(input.clientId),
    title: typedTitle || PLACEHOLDER_VIDEO_TITLE,
    topicDirection: String(input.topicDirection ?? input.topic_direction ?? input.seed ?? "").trim().slice(0, 500),
    keyword: String(input.keyword || "").trim(),
    format: normalizeVideoFormat(input.format),
    stage,
    approvalStatus: "not_needed",
    scheduledDate: input.scheduledDate || null,
    notes: String(input.notes || "").trim(),
  };
  if (!record.clientId) throw new Error("Choose a client for the video.");

  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `INSERT INTO videos (client_id,title,keyword,format,topic_direction,stage,approval_status,scheduled_date,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [record.clientId, record.title, record.keyword, record.format, record.topicDirection,
       record.stage, record.approvalStatus, record.scheduledDate, record.notes],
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
    ideaTitle: "", titleOptions: [], hook: "", outline: [], scriptText: "",
    scriptProvider: null, scriptModel: null, scriptTokens: null, scriptCostUsd: 0,
    scriptGeneratedAt: null, scriptRegenerations: 0, changeNote: "",
    seoTitle: "", description: "", tags: [], captionsText: "",
    pinnedComment: "", thumbnailTexts: [], seoProvider: null,
    seoModel: null, seoTokens: null, seoCostUsd: 0, seoGeneratedAt: null,
    voiceoverProvider: null, voiceoverModel: null, voiceoverVoice: null,
    voiceoverDurationSeconds: null, voiceoverCharacters: null,
    voiceoverCostUsd: 0, voiceoverGeneratedAt: null,
    audioPath: null, audioStorage: null, audioBytes: null, audioData: null,
    images: [], imagesProvider: null, imagesModel: null, imagesCostUsd: 0,
    imagesGeneratedAt: null, imagesFallbackReason: null, thumbnailImageIndex: 0,
    publishedAt: stage === "published" ? new Date().toISOString() : null,
    createdAt: new Date().toISOString(),
  };
  store.videos.push(video);
  // ensureDemoJobs backfills exactly one queued job for the new video.
  ensureDemoJobs(store);
  return video;
}

export async function moveVideo(id, stage) {
  if (!STAGES.includes(stage)) throw new Error(`Unknown stage: ${stage}`);
  const publishedAt = stage === "published" ? new Date() : null;
  // Manual moves must not bypass the idea stage: a placeholder title
  // can never advance (least of all to Published). Run the engine so
  // the AI generates the idea/title first.
  const guardPlaceholder = (title, ideaTitle) => {
    if (STAGES.indexOf(stage) > 0 && isPlaceholderVideoTitle(title)
      && isPlaceholderVideoTitle(ideaTitle)) {
      throw new Error(
        "This video has no title yet — run the engine so the AI generates "
        + "the idea and title before moving it forward.",
      );
    }
  };
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const current = (await db.query(
      "SELECT title, idea_title FROM videos WHERE id=$1", [id],
    )).rows[0];
    if (!current) throw new Error("Video not found.");
    guardPlaceholder(current.title, current.idea_title);
    if (isPlaceholderVideoTitle(current.title) && !isPlaceholderVideoTitle(current.idea_title)) {
      await db.query("UPDATE videos SET title=idea_title WHERE id=$1", [id]);
    }
    const { rows } = await db.query(
      `UPDATE videos SET stage=$2, published_at=COALESCE($3, published_at),
         updated_at=now()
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
  guardPlaceholder(video.title, video.ideaTitle);
  if (isPlaceholderVideoTitle(video.title) && !isPlaceholderVideoTitle(video.ideaTitle)) {
    video.title = video.ideaTitle;
  }
  video.stage = stage;
  if (stage === "published" && !video.publishedAt) video.publishedAt = new Date().toISOString();
  const store = ensureDemoJobs(demoStore());
  const job = store.jobs.find((j) => j.videoId === video.id);
  if (job) {
    job.currentStage = stage;
    if (stage === "published") job.status = "done";
    else if (job.status === "done" || job.status === "failed") job.status = "queued";
    job.updatedAt = new Date().toISOString();
  }
  return video;
}

/**
 * Admin retry for a failed/exhausted job: requeue at the video's
 * current stage with attempts reset. This is how jobs that exhausted
 * their attempts on a since-fixed error (e.g. Gemini JSON parsing)
 * get another run after deploy — click Retry, then Run engine.
 */
export async function retryVideoJob(id) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const video = (await db.query("SELECT stage FROM videos WHERE id=$1", [id])).rows[0];
    if (!video) throw new Error("Video not found.");
    const { rows } = await db.query(
      `UPDATE jobs SET status='queued', current_stage=$2, attempts=0, transient_attempts=0, next_attempt_at=NULL,
         last_error=NULL, updated_at=now()
       WHERE video_id=$1 RETURNING *`,
      [id, video.stage],
    );
    if (!rows[0]) {
      await db.query(
        "INSERT INTO jobs (video_id, current_stage, status) VALUES ($1,$2,'queued')",
        [id, video.stage],
      );
    }
    return { id: Number(id), stage: video.stage, jobStatus: "queued" };
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.id === Number(id));
  if (!video) throw new Error("Video not found.");
  let job = store.jobs.find((j) => j.videoId === video.id);
  if (!job) { ensureDemoJobs(store); job = store.jobs.find((j) => j.videoId === video.id); }
  if (job) {
    job.status = "queued"; job.currentStage = video.stage;
    job.attempts = 0; job.transientAttempts = 0; job.nextAttemptAt = null; job.lastError = null;
    job.updatedAt = new Date().toISOString();
  }
  return { id: video.id, stage: video.stage, jobStatus: "queued" };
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
      `UPDATE jobs SET current_stage=$2, status='queued', attempts=0, transient_attempts=0, next_attempt_at=NULL, last_error=NULL, updated_at=now()
       WHERE video_id=$1 AND status <> 'done'`,
      [id, rows[0].stage],
    );
    await db.query(
      "INSERT INTO activity (client_id, video_id, type, message) VALUES ($1,$2,'approved',$3)",
      [rows[0].client_id, rows[0].id, `Script approved for "${rows[0].title}" — queued for voiceover.`],
    );
    return mapVideo(rows[0]);
  }
  const video = demoStore().videos.find((v) => v.id === Number(id));
  if (!video) throw new Error("Video not found.");
  video.approvalStatus = "approved";
  if (video.stage === "script") video.stage = "voiceover";
  const store = ensureDemoJobs(demoStore());
  const job = store.jobs.find((j) => j.videoId === video.id);
  if (job && job.status !== "done") {
    job.currentStage = video.stage;
    job.status = "queued";
    job.attempts = 0;
    job.transientAttempts = 0;
    job.nextAttemptAt = null;
    job.lastError = null;
    job.updatedAt = new Date().toISOString();
  }
  store.activity.push({
    id: store.nextActivityId++, videoId: video.id, type: "approved",
    message: `Script approved for "${video.title}" — queued for voiceover.`,
    createdAt: new Date().toISOString(),
  });
  return video;
}


/** Admin requests script changes with a note; requeues script regeneration. */
export async function requestVideoChanges(id, note) {
  return requestScriptChanges({ videoId: id, note, actor: "Admin" });
}

/**
 * Shared request-changes flow: store the note, bump the regeneration
 * counter (capped), and requeue the job at the script stage so the
 * worker regenerates with the note in the prompt. It pauses again
 * only if the creator opted in to script review; hands-off clients
 * flow straight on. clientId scopes the match for portal callers.
 */
export async function requestScriptChanges({ clientId = null, videoId, note, actor = "Creator" }) {
  const cleanNote = String(note || "").trim().slice(0, 1000);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const found = clientId === null
      ? await db.query("SELECT * FROM videos WHERE id=$1", [videoId])
      : await db.query("SELECT * FROM videos WHERE id=$1 AND client_id=$2", [videoId, clientId]);
    const current = found.rows[0];
    if (!current) throw new Error("Video not found.");
    if ((current.script_regenerations || 0) >= MAX_SCRIPT_REGENERATIONS) {
      throw new Error(`Script regeneration limit reached (${MAX_SCRIPT_REGENERATIONS}). Approve the script or contact the studio.`);
    }
    const { rows } = await db.query(
      `UPDATE videos SET approval_status='changes_requested', stage='script',
         change_note=$3, script_regenerations=script_regenerations+1,
         notes=CASE WHEN $3='' THEN notes ELSE notes || E'\n${actor} note: ' || $3 END,
         updated_at=now()
       WHERE id=$1 AND ($2::bigint IS NULL OR client_id=$2) RETURNING *`,
      [videoId, clientId, cleanNote],
    );
    await db.query(
      `UPDATE jobs SET status='queued', current_stage='script', attempts=0, transient_attempts=0, next_attempt_at=NULL,
         last_error=NULL, updated_at=now()
       WHERE video_id=$1 AND status <> 'done'`,
      [videoId],
    );
    await db.query(
      "INSERT INTO activity (client_id, video_id, type, message) VALUES ($1,$2,'changes_requested',$3)",
      [rows[0].client_id, rows[0].id,
       `${actor} requested changes on "${rows[0].title}" — script regeneration queued.${cleanNote ? ` Note: ${cleanNote}` : ""}`],
    );
    return mapVideo(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find(
    (v) => v.id === Number(videoId) && (clientId === null || v.clientId === Number(clientId)),
  );
  if (!video) throw new Error("Video not found.");
  if ((video.scriptRegenerations || 0) >= MAX_SCRIPT_REGENERATIONS) {
    throw new Error(`Script regeneration limit reached (${MAX_SCRIPT_REGENERATIONS}). Approve the script or contact the studio.`);
  }
  video.approvalStatus = "changes_requested";
  video.stage = "script";
  video.changeNote = cleanNote;
  video.scriptRegenerations = (video.scriptRegenerations || 0) + 1;
  if (cleanNote) video.notes = `${video.notes}\n${actor} note: ${cleanNote}`.trim();
  const job = store.jobs.find((j) => j.videoId === video.id);
  if (job && job.status !== "done") {
    job.status = "queued";
    job.currentStage = "script";
    job.attempts = 0;
    job.transientAttempts = 0;
    job.nextAttemptAt = null;
    job.lastError = null;
    job.updatedAt = new Date().toISOString();
  }
  store.activity.push({
    id: store.nextActivityId++, videoId: video.id, type: "changes_requested",
    message: `${actor} requested changes on "${video.title}" — script regeneration queued.${cleanNote ? ` Note: ${cleanNote}` : ""}`,
    createdAt: new Date().toISOString(),
  });
  return video;
}

/* ---------------- creator portal ----------------
 * Every function here is scoped by the session's clientId server-side.
 * Client-supplied ids are only ever matched WITHIN that scope, so one
 * creator can never read or act on another creator's records.
 */

const publicClient = (c) => {
  if (!c) return null;
  const { passwordHash, inviteTokenHash, inviteExpiresAt, emailCodeHash, emailCodeExpiresAt, emailCodeAttempts, ...rest } = c;
  return {
    ...rest,
    emailVerified: Boolean(c.emailVerifiedAt),
    portalStatus: passwordHash ? "active" : inviteTokenHash ? "invited" : "not_invited",
  };
};

/** Admin: create/reset a creator invite. Returns the one-time token. */
export async function createClientInvite(clientId) {
  const { token, tokenHash, expiresAt } = createInviteToken();
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query("SELECT * FROM clients WHERE id=$1", [clientId]);
    const client = rows[0];
    if (!client) throw new Error("Client not found.");
    const loginEmail = (client.login_email || client.email || "").trim().toLowerCase();
    if (!loginEmail) throw new Error("Add the client's email first, then invite them.");
    const clash = await db.query(
      "SELECT id FROM clients WHERE lower(login_email)=$1 AND id<>$2",
      [loginEmail, clientId],
    );
    if (clash.rows[0]) throw new Error("That login email is already used by another client.");
    await db.query(
      `UPDATE clients SET login_email=$2, invite_token_hash=$3, invite_expires_at=$4,
         password_hash=NULL, updated_at=now() WHERE id=$1`,
      [clientId, loginEmail, tokenHash, expiresAt],
    );
    return { token, loginEmail, expiresAt: expiresAt.toISOString() };
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  const loginEmail = (client.loginEmail || client.email || "").trim().toLowerCase();
  if (!loginEmail) throw new Error("Add the client's email first, then invite them.");
  if (store.clients.some((c) => c.id !== client.id && c.loginEmail === loginEmail)) {
    throw new Error("That login email is already used by another client.");
  }
  client.loginEmail = loginEmail;
  client.inviteTokenHash = tokenHash;
  client.inviteExpiresAt = expiresAt.toISOString();
  client.passwordHash = null;
  return { token, loginEmail, expiresAt: expiresAt.toISOString() };
}

/** Creator: accept an invite and set a password. Token is single-use. */
export async function acceptClientInvite(token, password) {
  if (!password || String(password).length < 8) {
    throw new Error("Choose a password of at least 8 characters.");
  }
  const tokenHash = hashInviteToken(token);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "SELECT * FROM clients WHERE invite_token_hash=$1", [tokenHash],
    );
    const client = rows[0];
    if (!client || !inviteIsValid(client.invite_token_hash, client.invite_expires_at, token)) {
      throw new Error("This invite link is invalid or has expired. Ask your studio for a new one.");
    }
    await db.query(
      `UPDATE clients SET password_hash=$2, invite_token_hash=NULL,
         invite_expires_at=NULL, email_verified_at=COALESCE(email_verified_at, now()),
         email_code_hash=NULL, email_code_expires_at=NULL, email_code_attempts=0,
         updated_at=now() WHERE id=$1`,
      [client.id, hashPassword(password)],
    );
    return { clientId: Number(client.id), loginEmail: client.login_email };
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.inviteTokenHash === tokenHash);
  if (!client || !inviteIsValid(client.inviteTokenHash, client.inviteExpiresAt, token)) {
    throw new Error("This invite link is invalid or has expired. Ask your studio for a new one.");
  }
  client.passwordHash = hashPassword(password);
  client.inviteTokenHash = null;
  client.inviteExpiresAt = null;
  // The invite link was sent to this email, so accepting it verifies it.
  client.emailVerifiedAt = client.emailVerifiedAt || new Date().toISOString();
  client.emailCodeHash = null;
  client.emailCodeExpiresAt = null;
  client.emailCodeAttempts = 0;
  return { clientId: client.id, loginEmail: client.loginEmail };
}

/** Creator login check. Generic failure — no user enumeration. */
export async function verifyClientLogin(email, password) {
  const loginEmail = String(email || "").trim().toLowerCase();
  if (!loginEmail || !password) return null;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "SELECT * FROM clients WHERE lower(login_email)=$1", [loginEmail],
    );
    const client = rows[0];
    if (!client?.password_hash) {
      verifyPassword(password, hashPassword("timing-equalizer"));
      return null;
    }
    return verifyPassword(password, client.password_hash)
      ? { clientId: Number(client.id) }
      : null;
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.loginEmail === loginEmail);
  if (!client?.passwordHash) return null;
  return verifyPassword(password, client.passwordHash) ? { clientId: client.id } : null;
}

/* ---------------- email confirmation + preview access ----------------
 * Self-serve signup -> 6-digit code by email -> verified preview
 * dashboard (everything visible, nothing usable) -> subscribe -> full.
 * Unverified creators get NO dashboard data, only verification info.
 */

function accessError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 403;
  return error;
}

/** Verification status for the session client (verify page / login routing). */
export async function getPortalVerification(clientId) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "SELECT id, login_email, email, email_verified_at FROM clients WHERE id=$1",
      [clientId],
    );
    if (!rows[0]) throw new Error("Client not found.");
    return {
      clientId: Number(rows[0].id),
      email: rows[0].login_email || rows[0].email || "",
      emailVerified: Boolean(rows[0].email_verified_at),
      emailSendingConfigured: emailSendingConfigured(),
      mode: dbMode(),
    };
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  return {
    clientId: client.id,
    email: client.loginEmail || client.email || "",
    emailVerified: Boolean(client.emailVerifiedAt),
    emailSendingConfigured: emailSendingConfigured(),
    mode: dbMode(),
  };
}

async function emailCodeSendHistory(clientId) {
  // auth_attempts doubles as the send log: kind='email_code',
  // identifier='client:<id>'. Drives cooldown + hourly rate limit.
  const identifier = `client:${clientId}`;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT count(*)::int AS hour_count,
              max(created_at) AS last_sent_at
       FROM auth_attempts
       WHERE kind='email_code' AND identifier=$1
         AND created_at > now() - interval '1 hour'`,
      [identifier],
    );
    return {
      hourCount: rows[0].hour_count,
      lastSentAt: rows[0].last_sent_at ? new Date(rows[0].last_sent_at) : null,
    };
  }
  const store = ensureDemoJobs(demoStore());
  const cutoff = Date.now() - 3600000;
  const recent = store.authAttempts.filter(
    (a) => a.kind === "email_code" && a.identifier === identifier && a.at > cutoff,
  );
  return {
    hourCount: recent.length,
    lastSentAt: recent.length ? new Date(Math.max(...recent.map((a) => a.at))) : null,
  };
}

async function recordEmailCodeSend(clientId) {
  const identifier = `client:${clientId}`;
  if (dbMode() === "postgres") {
    await getPool().query(
      "INSERT INTO auth_attempts (kind, identifier) VALUES ('email_code', $1)",
      [identifier],
    );
    return;
  }
  ensureDemoJobs(demoStore()).authAttempts.push({
    kind: "email_code", identifier, at: Date.now(),
  });
}

/* ---------------- email-send diagnostics (admin only) ---------------- */

export const EMAIL_SEND_STATUS_KEY = "email_send_status";

function formatProviderError(providerError) {
  if (!providerError) return null;
  const parts = [];
  if (providerError.status) parts.push(`HTTP ${providerError.status}`);
  if (providerError.code) parts.push(String(providerError.code));
  if (providerError.message) parts.push(String(providerError.message));
  return parts.join(" · ") || null;
}

/**
 * Persist the last verification-email attempt for admin visibility:
 * provider, sender (not secret), time, result, sanitized provider
 * error. Never stores API keys, verification codes, or recipients.
 * Best-effort: diagnostics must never break signup/resend.
 */
export async function recordEmailSendStatus(delivery) {
  const sender = emailSender();
  const record = {
    provider: delivery?.provider ?? emailProvider(),
    senderEmail: sender.email,
    senderName: sender.name,
    lastAttemptAt: new Date().toISOString(),
    lastResult: delivery?.sent ? "sent"
      : delivery?.configured ? "failed" : "not_configured",
    lastError: delivery?.sent ? null : formatProviderError(delivery?.providerError),
    providerError: delivery?.sent ? null : (delivery?.providerError || null),
  };
  try {
    if (dbMode() === "postgres") {
      const db = getPool();
      await ensureSchema(db);
      await db.query(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, updated_at = now()`,
        [EMAIL_SEND_STATUS_KEY, JSON.stringify(record)],
      );
    } else {
      ensureDemoJobs(demoStore()).emailSendStatus = record;
    }
  } catch (error) {
    console.error("[email] could not persist send status", {
      message: String(error?.message || error).slice(0, 300),
    });
  }
  return record;
}

/** Generic app-settings key/value (settings table / demo store). */
export async function getAppSetting(key) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query("SELECT value FROM settings WHERE key=$1", [key]);
    return rows[0]?.value ?? null;
  }
  const store = ensureDemoJobs(demoStore());
  if (!store.appSettings) store.appSettings = {};
  return store.appSettings[key] ?? null;
}

export async function setAppSetting(key, value) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    await db.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1,$2::jsonb,now())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [key, JSON.stringify(value)],
    );
    return;
  }
  const store = ensureDemoJobs(demoStore());
  if (!store.appSettings) store.appSettings = {};
  store.appSettings[key] = value;
}

/**
 * Admin diagnostics: current provider configuration (never keys) plus
 * the persisted last send attempt, if any.
 */
export async function getEmailStatus() {
  const sender = emailSender();
  let last = null;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "SELECT value FROM settings WHERE key = $1", [EMAIL_SEND_STATUS_KEY],
    );
    last = rows[0]?.value || null;
  } else {
    last = ensureDemoJobs(demoStore()).emailSendStatus || null;
  }
  return {
    provider: emailProvider(),
    configured: emailSendingConfigured(),
    senderEmail: sender.email,
    senderName: sender.name,
    lastAttemptAt: last?.lastAttemptAt || null,
    lastResult: last?.lastResult || null,
    lastError: last?.lastError || null,
    providerError: last?.providerError || null,
    lastProvider: last?.provider || null,
    lastSenderEmail: last?.senderEmail || null,
  };
}

/**
 * Admin diagnostic: send a plain test email through the exact same
 * provider path as verification codes, so George can tell "provider
 * rejected it" (exact sanitized error returned, admin only) apart from
 * "provider accepted it but it landed in spam / Brevo logs". Records
 * email_send_status like a real attempt. Rate-limited via
 * auth_attempts kind='email_test' (10/hour per recipient).
 */
export async function sendAdminTestEmail(to, { fetchImpl } = {}) {
  const recipient = String(to || "").trim().toLowerCase().slice(0, 320);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    const error = new Error("Enter a valid email address for the test email.");
    error.code = "invalid_email";
    error.statusCode = 400;
    throw error;
  }
  await checkRateLimit("email_test", recipient);
  const sentAt = new Date().toISOString();
  const delivery = await sendEmail({
    to: recipient,
    subject: "Studio email test",
    text: [
      "This is a test email from your Studio admin dashboard.",
      "",
      `Sent at: ${sentAt}`,
      "",
      "If you received this, email sending works and confirmation codes",
      "should reach creators too. If a code email does not arrive, check",
      "spam/promotions and the provider's transactional logs.",
    ].join("\n"),
    html: [
      "<p>This is a test email from your Studio admin dashboard.</p>",
      `<p>Sent at: ${sentAt}</p>`,
      "<p>If you received this, email sending works and confirmation codes ",
      "should reach creators too. If a code email does not arrive, check ",
      "spam/promotions and the provider's transactional logs.</p>",
    ].join(""),
    ...(fetchImpl ? { fetchImpl } : {}),
    logLabel: "test",
  });
  await recordEmailSendStatus(delivery);
  // Admin-only caller: providerError is sanitized diagnostics (never
  // keys), deliberately returned so George sees Brevo's exact reason.
  return {
    sent: delivery.sent,
    configured: delivery.configured,
    provider: delivery.provider,
    providerError: delivery.providerError || null,
    to: recipient,
    sentAt,
  };
}

/**
 * Issue (or resend) the 6-digit confirmation code and email it.
 * Resends enforce a 60s cooldown and an hourly cap; the initial signup
 * send passes { initial: true }. The plain code is returned ONLY in
 * demo mode (demoCode) so the local flow is testable — in Postgres mode
 * it exists solely in the email, never in API responses or logs.
 */
export async function issueEmailVerificationCode(clientId, { initial = false } = {}) {
  const verification = await getPortalVerification(clientId);
  if (verification.emailVerified) return { alreadyVerified: true, sent: false };
  if (!verification.email) throw new Error("No email address on this account.");

  if (!initial) {
    const { hourCount, lastSentAt } = await emailCodeSendHistory(clientId);
    if (hourCount >= EMAIL_CODE_MAX_SENDS_PER_HOUR) {
      const error = new Error("Too many codes requested. Please wait an hour and try again.");
      error.code = "code_rate_limited";
      error.statusCode = 429;
      throw error;
    }
    if (lastSentAt) {
      const elapsed = Math.floor((Date.now() - lastSentAt.getTime()) / 1000);
      const retryAfter = EMAIL_CODE_RESEND_COOLDOWN_SECONDS - elapsed;
      if (retryAfter > 0) {
        const error = new Error(`Please wait ${retryAfter}s before requesting a new code.`);
        error.code = "code_cooldown";
        error.statusCode = 429;
        error.retryAfterSeconds = retryAfter;
        throw error;
      }
    }
  }

  const code = generateEmailCode();
  const codeHash = hashEmailCode(code, clientId);
  const expiresAt = new Date(Date.now() + EMAIL_CODE_TTL_MS);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    await db.query(
      `UPDATE clients SET email_code_hash=$2, email_code_expires_at=$3,
         email_code_attempts=0, updated_at=now()
       WHERE id=$1 AND email_verified_at IS NULL`,
      [clientId, codeHash, expiresAt],
    );
  } else {
    const store = ensureDemoJobs(demoStore());
    const client = store.clients.find((c) => c.id === Number(clientId));
    if (!client) throw new Error("Client not found.");
    client.emailCodeHash = codeHash;
    client.emailCodeExpiresAt = expiresAt.toISOString();
    client.emailCodeAttempts = 0;
  }
  await recordEmailCodeSend(clientId);
  const delivery = await sendVerificationEmail({ to: verification.email, code });
  await recordEmailSendStatus(delivery);
  // providerError is internal diagnostics only — never returned here,
  // so creator-facing messages stay generic.
  return {
    sent: delivery.sent,
    emailSendingConfigured: delivery.configured,
    expiresAt: expiresAt.toISOString(),
    retryAfterSeconds: EMAIL_CODE_RESEND_COOLDOWN_SECONDS,
    ...(dbMode() === "demo" ? { demoCode: code } : {}),
  };
}

/**
 * Check a submitted code. Wrong codes count toward a 5-attempt cap that
 * invalidates the code; expired codes must be resent. Success stamps
 * email_verified_at and clears the code — the creator then sees the
 * preview dashboard and can subscribe.
 */
export async function verifyEmailCode(clientId, submittedCode) {
  const code = String(submittedCode || "").trim();
  if (!/^\d{6}$/.test(code)) {
    const error = new Error("Enter the 6-digit code from your email.");
    error.code = "invalid_code_format";
    error.statusCode = 400;
    throw error;
  }

  const fail = (message, codeName) => {
    const error = new Error(message);
    error.code = codeName;
    error.statusCode = 400;
    return error;
  };

  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const conn = await db.connect();
    try {
      await conn.query("BEGIN");
      const { rows } = await conn.query(
        "SELECT * FROM clients WHERE id=$1 FOR UPDATE", [clientId],
      );
      const client = rows[0];
      if (!client) throw new Error("Client not found.");
      if (client.email_verified_at) {
        await conn.query("COMMIT");
        return { verified: true, alreadyVerified: true };
      }
      if (!client.email_code_hash
          || !client.email_code_expires_at
          || new Date(client.email_code_expires_at) < new Date()) {
        await conn.query(
          `UPDATE clients SET email_code_hash=NULL, email_code_expires_at=NULL,
             updated_at=now() WHERE id=$1`,
          [clientId],
        );
        await conn.query("COMMIT");
        throw fail("That code has expired. Request a new one.", "code_expired");
      }
      if (!emailCodeMatches(client.email_code_hash, code, clientId)) {
        const attempts = (client.email_code_attempts || 0) + 1;
        const exhausted = attempts >= EMAIL_CODE_MAX_ATTEMPTS;
        await conn.query(
          `UPDATE clients SET email_code_attempts=$2,
             email_code_hash=CASE WHEN $3 THEN NULL ELSE email_code_hash END,
             email_code_expires_at=CASE WHEN $3 THEN NULL ELSE email_code_expires_at END,
             updated_at=now() WHERE id=$1`,
          [clientId, attempts, exhausted],
        );
        await conn.query("COMMIT");
        throw fail(
          exhausted
            ? "Too many wrong attempts. Request a new code."
            : "That code is not correct. Check your email and try again.",
          exhausted ? "code_attempts_exhausted" : "invalid_code",
        );
      }
      await conn.query(
        `UPDATE clients SET email_verified_at=now(), email_code_hash=NULL,
           email_code_expires_at=NULL, email_code_attempts=0, updated_at=now()
         WHERE id=$1`,
        [clientId],
      );
      await conn.query(
        "INSERT INTO activity (client_id, type, message) VALUES ($1,'email_verified','Email confirmed — dashboard preview unlocked, awaiting subscription.')",
        [clientId],
      );
      await conn.query("COMMIT");
      return { verified: true, alreadyVerified: false };
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      conn.release();
    }
  }

  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  if (client.emailVerifiedAt) return { verified: true, alreadyVerified: true };
  if (!client.emailCodeHash || !client.emailCodeExpiresAt
      || new Date(client.emailCodeExpiresAt) < new Date()) {
    client.emailCodeHash = null;
    client.emailCodeExpiresAt = null;
    throw fail("That code has expired. Request a new one.", "code_expired");
  }
  if (!emailCodeMatches(client.emailCodeHash, code, clientId)) {
    client.emailCodeAttempts = (client.emailCodeAttempts || 0) + 1;
    const exhausted = client.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS;
    if (exhausted) {
      client.emailCodeHash = null;
      client.emailCodeExpiresAt = null;
    }
    throw fail(
      exhausted
        ? "Too many wrong attempts. Request a new code."
        : "That code is not correct. Check your email and try again.",
      exhausted ? "code_attempts_exhausted" : "invalid_code",
    );
  }
  client.emailVerifiedAt = new Date().toISOString();
  client.emailCodeHash = null;
  client.emailCodeExpiresAt = null;
  client.emailCodeAttempts = 0;
  store.activity.push({
    id: store.nextActivityId++, videoId: null, type: "email_verified",
    message: "[Demo] Email confirmed — dashboard preview unlocked, awaiting subscription.",
    createdAt: new Date().toISOString(),
  });
  return { verified: true, alreadyVerified: false };
}

/**
 * Server-side gate for every portal mutation: unverified creators must
 * confirm email first; verified-but-unsubscribed (preview) creators can
 * see everything but use nothing until they subscribe.
 */
export async function assertPortalCanUse(clientId) {
  let client;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query("SELECT * FROM clients WHERE id=$1", [clientId]);
    if (!rows[0]) throw new Error("Client not found.");
    client = mapClient(rows[0]);
  } else {
    const store = ensureDemoJobs(demoStore());
    const found = store.clients.find((c) => c.id === Number(clientId));
    if (!found) throw new Error("Client not found.");
    client = publicClient(found);
  }
  const access = clientAccess(client);
  if (access.level === "unverified") {
    throw accessError(
      "Confirm your email with the 6-digit code before using your dashboard.",
      "email_verification_required",
    );
  }
  if (!access.canUse) {
    throw accessError(
      "Subscribe to unlock this feature. Your dashboard preview is free to explore.",
      "subscription_required",
    );
  }
  return { client, access };
}

/** Everything the creator dashboard needs — only their own records. */
export async function getPortalState(clientId) {
  let client, videos, jobs, activity;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const found = await db.query("SELECT * FROM clients WHERE id=$1", [clientId]);
    if (!found.rows[0]) throw new Error("Client not found.");
    client = mapClient(found.rows[0]);
    videos = (await db.query(
      "SELECT * FROM videos WHERE client_id=$1 ORDER BY id", [clientId],
    )).rows.map(mapVideo);
    jobs = (await db.query(
      `SELECT j.* FROM jobs j JOIN videos v ON v.id=j.video_id
       WHERE v.client_id=$1 ORDER BY j.id`, [clientId],
    )).rows.map(mapJob);
    activity = (await db.query(
      "SELECT * FROM activity WHERE client_id=$1 ORDER BY id DESC LIMIT 12", [clientId],
    )).rows.map((r) => ({
      id: Number(r.id), videoId: r.video_id ? Number(r.video_id) : null,
      type: r.type, message: r.message,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  } else {
    const store = ensureDemoJobs(demoStore());
    const found = store.clients.find((c) => c.id === Number(clientId));
    if (!found) throw new Error("Client not found.");
    client = publicClient(found);
    videos = store.videos.filter((v) => v.clientId === Number(clientId)).map(publicVideo);
    const videoIds = new Set(videos.map((v) => v.id));
    jobs = store.jobs.filter((j) => videoIds.has(j.videoId));
    activity = store.activity
      .filter((a) => videoIds.has(a.videoId))
      .slice(-12).reverse();
  }
  const jobByVideo = new Map(jobs.map((j) => [j.videoId, j]));
  const scopedVideos = videos.map((video) => {
    const job = jobByVideo.get(video.id);
    return {
      ...video,
      jobStatus: job?.status || null,
      jobAttempts: job?.attempts || 0,
      jobTransientAttempts: job?.transientAttempts || 0,
      jobNextAttemptAt: job?.nextAttemptAt || null,
      jobError: job?.lastError || null,
    };
  });
  const today = new Date().toISOString().slice(0, 10);
  const access = clientAccess(client);
  if (access.level === "unverified") {
    // Email confirmation gate: no dashboard data until the 6-digit
    // code is entered — only what the verification screen needs.
    return {
      mode: dbMode(),
      client: {
        id: client.id, name: client.name, email: client.email,
        loginEmail: client.loginEmail, channelName: client.channelName,
        plan: client.plan, founding: client.founding, status: client.status,
        monthlyPrice: client.monthlyPrice, quota: client.quota,
        setupFee: client.setupFee, emailVerified: false, emailVerifiedAt: null,
      },
      access,
      verification: {
        required: true,
        email: client.loginEmail || client.email || "",
        emailSendingConfigured: emailSendingConfigured(),
      },
      videos: [],
      activity: [],
      summary: {
        quotaUsed: 0, quota: client.quota, inProduction: 0,
        approvalsWaiting: 0, upcomingPublishes: 0, published: 0,
      },
    };
  }
  // Verified: full dashboard data in both preview (unsubscribed — see
  // everything, use nothing) and full access. Mutations are gated
  // server-side by assertPortalCanUse.
  return {
    mode: dbMode(),
    client,
    access,
    ai: aiStatus(),
    verification: { required: false, email: client.loginEmail || client.email || "", emailSendingConfigured: emailSendingConfigured() },
    videos: scopedVideos,
    activity,
    summary: {
      quotaUsed: quotaUsed(client.id, scopedVideos),
      quota: client.quota,
      inProduction: scopedVideos.filter((v) => v.stage !== "published").length,
      approvalsWaiting: scopedVideos.filter((v) => v.approvalStatus === "pending").length,
      upcomingPublishes: scopedVideos.filter(
        (v) => v.stage !== "published" && v.scheduledDate && v.scheduledDate >= today,
      ).length,
      published: scopedVideos.filter((v) => v.stage === "published").length,
    },
  };
}

/** Creator approves their own script — resumes the worker job. */
export async function portalApproveVideo(clientId, videoId) {
  await assertPortalCanUse(clientId);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `UPDATE videos SET approval_status='approved',
         stage=CASE WHEN stage='script' THEN 'voiceover' ELSE stage END, updated_at=now()
       WHERE id=$1 AND client_id=$2 RETURNING *`,
      [videoId, clientId],
    );
    if (!rows[0]) throw new Error("Video not found.");
    await db.query(
      `UPDATE jobs SET current_stage=$2, status='queued', attempts=0, transient_attempts=0, next_attempt_at=NULL, last_error=NULL, updated_at=now()
       WHERE video_id=$1 AND status <> 'done'`,
      [videoId, rows[0].stage],
    );
    await db.query(
      "INSERT INTO activity (client_id, video_id, type, message) VALUES ($1,$2,'approved',$3)",
      [clientId, rows[0].id, `Creator approved the script for "${rows[0].title}" — queued for voiceover.`],
    );
    return mapVideo(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find(
    (v) => v.id === Number(videoId) && v.clientId === Number(clientId),
  );
  if (!video) throw new Error("Video not found.");
  video.approvalStatus = "approved";
  if (video.stage === "script") video.stage = "voiceover";
  const job = store.jobs.find((j) => j.videoId === video.id);
  if (job && job.status !== "done") {
    job.currentStage = video.stage;
    job.status = "queued";
    job.attempts = 0;
    job.transientAttempts = 0;
    job.nextAttemptAt = null;
    job.lastError = null;
    job.updatedAt = new Date().toISOString();
  }
  store.activity.push({
    id: store.nextActivityId++, videoId: video.id, type: "approved",
    message: `Creator approved the script for "${video.title}" — queued for voiceover.`,
    createdAt: new Date().toISOString(),
  });
  return video;
}

/** Creator requests script changes; note feeds regeneration, job requeues. */
export async function portalRequestChanges(clientId, videoId, note) {
  await assertPortalCanUse(clientId);
  return requestScriptChanges({ clientId, videoId, note, actor: "Creator" });
}

/** Creator adds/requests a video for their own channel (format selectable). */
export async function portalCreateVideo(clientId, input) {
  await assertPortalCanUse(clientId);
  return createVideo({ ...input, clientId, stage: "idea" });
}

/** Creator edits only their own channel settings. */
export async function updatePortalSettings(clientId, input) {
  await assertPortalCanUse(clientId);
  const record = {
    channelName: String(input.channelName || "").trim().slice(0, 200),
    channelUrl: String(input.channelUrl || "").trim().slice(0, 500),
    niche: String(input.niche || "").trim().slice(0, 200),
    voiceStyle: String(input.voiceStyle || "").trim().slice(0, 1000),
    voiceName: normalizeVoiceName(input.voiceName),
    visualStyle: normalizeVisualStyle(input.visualStyle),
    topicsToAvoid: String(input.topicsToAvoid || "").trim().slice(0, 1000),
    // "script" = creator opted in to reviewing scripts; anything else
    // (including legacy "none"/"final") is fully hands-off "auto".
    approvalMode: normalizeApprovalMode(input.approvalMode),
  };
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `UPDATE clients SET channel_name=$2, channel_url=$3, niche=$4,
         voice_style=$5, voice_name=$6, visual_style=$7, topics_to_avoid=$8, approval_mode=$9, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [clientId, record.channelName, record.channelUrl, record.niche,
       record.voiceStyle, record.voiceName, record.visualStyle, record.topicsToAvoid, record.approvalMode],
    );
    if (!rows[0]) throw new Error("Client not found.");
    if (record.approvalMode === "auto") {
      // Switching back to hands-off releases any script paused for
      // review: it resumes at voiceover with no approval needed.
      await db.query(
        `UPDATE videos SET stage='voiceover', approval_status='not_needed', updated_at=now()
         WHERE client_id=$1 AND stage='script' AND approval_status='pending'`,
        [clientId],
      );
      await db.query(
        `UPDATE jobs j SET status='queued', current_stage=v.stage, updated_at=now()
         FROM videos v
         WHERE j.video_id=v.id AND v.client_id=$1 AND j.status='paused_approval'`,
        [clientId],
      );
    }
    return mapClient(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  Object.assign(client, record);
  if (record.approvalMode === "auto") {
    for (const video of store.videos) {
      if (video.clientId === client.id && video.stage === "script"
        && video.approvalStatus === "pending") {
        video.stage = "voiceover";
        video.approvalStatus = "not_needed";
        const job = store.jobs.find((j) => j.videoId === video.id);
        if (job && job.status === "paused_approval") {
          job.status = "queued";
          job.currentStage = "voiceover";
          job.updatedAt = new Date().toISOString();
        }
      }
    }
  }
  return publicClient(client);
}

/** Admin: set a client's voiceover voice (Gemini prebuilt voice name). */
export async function updateClientVoice(clientId, voiceName) {
  const normalized = normalizeVoiceName(voiceName, { required: true });
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "UPDATE clients SET voice_name=$2, updated_at=now() WHERE id=$1 RETURNING *",
      [clientId, normalized],
    );
    if (!rows[0]) throw new Error("Client not found.");
    return mapClient(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  client.voiceName = normalized;
  return publicClient(client);
}

/** Admin: set a client's visual style for scene images. */
export async function updateClientVisualStyle(clientId, visualStyle) {
  const normalized = normalizeVisualStyle(visualStyle, { required: true });
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      "UPDATE clients SET visual_style=$2, updated_at=now() WHERE id=$1 RETURNING *",
      [clientId, normalized],
    );
    if (!rows[0]) throw new Error("Client not found.");
    return mapClient(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  client.visualStyle = normalized;
  return publicClient(client);
}

export const CLIENT_STATUSES = ["active", "prospect", "paused", "cancelled", "pending_payment", "past_due"];

/**
 * Admin-only: manually activate/deactivate a client. "Activate for
 * testing" lets George run his own preview/pending_payment signup
 * end-to-end before Polar is switched on — it takes no payment,
 * creates no subscription, and creators cannot do this themselves
 * (the route is admin-authenticated; portal mutations stay gated).
 * Activation also marks the email verified, otherwise an unverified
 * signup would stay gated even while active. Deactivating parks the
 * client as "paused" (preview access, worker gated) without touching
 * any real subscription records.
 */
export async function updateClientStatus(clientId, status) {
  if (!CLIENT_STATUSES.includes(status)) {
    throw new Error(`Unknown client status "${status}". Use one of: ${CLIENT_STATUSES.join(", ")}.`);
  }
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `UPDATE clients SET status=$2,
         email_verified_at=CASE WHEN $2='active'
           THEN COALESCE(email_verified_at, now()) ELSE email_verified_at END,
         subscription_status=CASE WHEN $2='active' AND subscription_status IS NULL
           THEN 'manual_active' ELSE subscription_status END,
         updated_at=now()
       WHERE id=$1 RETURNING *`,
      [clientId, status],
    );
    if (!rows[0]) throw new Error("Client not found.");
    return mapClient(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  client.status = status;
  if (status === "active") {
    client.emailVerifiedAt = client.emailVerifiedAt || new Date().toISOString();
    client.subscriptionStatus = client.subscriptionStatus || "manual_active";
  }
  return publicClient(client);
}

/** Choose which scene image is the thumbnail candidate. */
export async function setThumbnailImage(videoId, index, { clientId = null } = {}) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0) throw new Error("Choose a scene image.");
  if (clientId != null) await assertPortalCanUse(clientId);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const found = await db.query(
      "SELECT images FROM videos WHERE id=$1 AND ($2::bigint IS NULL OR client_id=$2)",
      [videoId, clientId],
    );
    if (!found.rows[0]) throw new Error("Video not found.");
    const images = found.rows[0].images || [];
    if (!images.some((img) => Number(img.index) === idx)) throw new Error("Scene image not found.");
    const { rows } = await db.query(
      "UPDATE videos SET thumbnail_image_index=$2, updated_at=now() WHERE id=$1 RETURNING *",
      [videoId, idx],
    );
    return mapVideo(rows[0]);
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.id === Number(videoId)
    && (clientId == null || v.clientId === Number(clientId)));
  if (!video) throw new Error("Video not found.");
  if (!(video.images || []).some((img) => Number(img.index) === idx)) {
    throw new Error("Scene image not found.");
  }
  video.thumbnailImageIndex = idx;
  return publicVideo(video);
}

/**
 * Scene image record for the authenticated media route. Creator
 * sessions only ever see their own videos (otherwise null).
 * Internal fields only — never serialize to a browser.
 */
export async function getVideoImage(videoId, index, { clientId = null } = {}) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0) return null;
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT id, client_id, title, images FROM videos
       WHERE id=$1 AND ($2::bigint IS NULL OR client_id=$2)`,
      [videoId, clientId],
    );
    const row = rows[0];
    const img = (row?.images || []).find((i) => Number(i.index) === idx);
    if (!row || !img || (!img.path && !img.data)) return null;
    return { videoId: Number(row.id), clientId: Number(row.client_id), title: row.title, image: img };
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.id === Number(videoId)
    && (clientId == null || v.clientId === Number(clientId)));
  const img = (video?.images || []).find((i) => Number(i.index) === idx);
  if (!video || !img || (!img.path && !img.data)) return null;
  return { videoId: video.id, clientId: video.clientId, title: video.title, image: img };
}

/**
 * Voiceover audio record for the authenticated media route. When
 * clientId is given (creator session) the video must belong to that
 * client — otherwise null, so other creators' audio is invisible.
 * Returns internal fields (audioPath/audioData); callers must never
 * serialize this object to a browser.
 */
export async function getVoiceoverAudio(videoId, { clientId = null } = {}) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT id, client_id, title, audio_path, audio_storage, audio_bytes, audio_data
       FROM videos WHERE id=$1 AND ($2::bigint IS NULL OR client_id=$2)`,
      [videoId, clientId],
    );
    const row = rows[0];
    if (!row || (!row.audio_path && !row.audio_data)) return null;
    return {
      videoId: Number(row.id), clientId: Number(row.client_id), title: row.title,
      audioPath: row.audio_path || null, audioStorage: row.audio_storage || null,
      audioBytes: row.audio_bytes ?? null, audioData: row.audio_data || null,
    };
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.id === Number(videoId)
    && (clientId == null || v.clientId === Number(clientId)));
  if (!video || (!video.audioPath && !video.audioData)) return null;
  return {
    videoId: video.id, clientId: video.clientId, title: video.title,
    audioPath: video.audioPath || null, audioStorage: video.audioStorage || null,
    audioBytes: video.audioBytes ?? null, audioData: video.audioData || null,
  };
}

/**
 * Rendered MP4 record for the authenticated media route. Creator
 * sessions only ever see their own videos (otherwise null).
 * Internal fields only — never serialize to a browser.
 */
export async function getRenderedVideo(videoId, { clientId = null } = {}) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT id, client_id, title, rendered_video_path, rendered_video_storage,
              rendered_video_bytes, rendered_video_data
       FROM videos WHERE id=$1 AND ($2::bigint IS NULL OR client_id=$2)`,
      [videoId, clientId],
    );
    const row = rows[0];
    if (!row || (!row.rendered_video_path && !row.rendered_video_data)) return null;
    return {
      videoId: Number(row.id), clientId: Number(row.client_id), title: row.title,
      renderedVideoPath: row.rendered_video_path || null,
      renderedVideoStorage: row.rendered_video_storage || null,
      renderedVideoBytes: row.rendered_video_bytes ?? null,
      renderedVideoData: row.rendered_video_data || null,
    };
  }
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.id === Number(videoId)
    && (clientId == null || v.clientId === Number(clientId)));
  if (!video || (!video.renderedVideoPath && !video.renderedVideoData)) return null;
  return {
    videoId: video.id, clientId: video.clientId, title: video.title,
    renderedVideoPath: video.renderedVideoPath || null,
    renderedVideoStorage: video.renderedVideoStorage || null,
    renderedVideoBytes: video.renderedVideoBytes ?? null,
    renderedVideoData: video.renderedVideoData || null,
  };
}

/* ---------------- self-serve signup + billing ----------------
 * Signup creates a pending_payment, email-unverified client (visible
 * in admin, excluded from MRR); after the 6-digit email code they get
 * a preview dashboard, and activation happens ONLY in
 * applyPaymentEvent from a signature-verified Polar webhook — never
 * from the browser redirect. Demo mode has a clearly-labeled simulate
 * path that refuses to run against Postgres.
 */

const SIGNUP_RATE_LIMIT = 10; // attempts per identifier per hour
const GENERIC_SIGNUP_ERROR = "We could not create that account. If you already signed up, log in instead.";

export function validateSignup(input) {
  const record = {
    name: String(input.name || "").trim().slice(0, 200),
    email: String(input.email || "").trim().toLowerCase().slice(0, 320),
    password: String(input.password || ""),
    channelName: String(input.channelName || "").trim().slice(0, 200),
    channelUrl: String(input.channelUrl || "").trim().slice(0, 500),
    niche: String(input.niche || "").trim().slice(0, 200),
    plan: ["launch", "growth", "scale"].includes(input.plan) ? input.plan : null,
    founding: Boolean(input.founding),
  };
  if (!record.name) throw new Error("Enter your name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email)) throw new Error("Enter a valid email address.");
  if (record.password.length < 8) throw new Error("Choose a password of at least 8 characters.");
  if (!record.channelName) throw new Error("Enter your channel name.");
  if (!record.plan) throw new Error("Choose a plan.");
  if (record.founding && record.plan !== "growth") {
    throw new Error("The founding offer is only available on the Growth plan.");
  }
  return record;
}

async function checkRateLimit(kind, identifier) {
  const key = String(identifier || "unknown").slice(0, 320);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM auth_attempts
       WHERE kind=$1 AND identifier=$2 AND created_at > now() - interval '1 hour'`,
      [kind, key],
    );
    if (rows[0].n >= SIGNUP_RATE_LIMIT) {
      const error = new Error("Too many attempts. Please wait an hour and try again.");
      error.code = "rate_limited";
      error.statusCode = 429;
      throw error;
    }
    await db.query("INSERT INTO auth_attempts (kind, identifier) VALUES ($1,$2)", [kind, key]);
    return;
  }
  const store = ensureDemoJobs(demoStore());
  const cutoff = Date.now() - 3600000;
  store.authAttempts = store.authAttempts.filter((a) => a.at > cutoff);
  const recent = store.authAttempts.filter((a) => a.kind === kind && a.identifier === key);
  if (recent.length >= SIGNUP_RATE_LIMIT) {
    const error = new Error("Too many attempts. Please wait an hour and try again.");
    error.code = "rate_limited";
    error.statusCode = 429;
    throw error;
  }
  store.authAttempts.push({ kind, identifier: key, at: Date.now() });
}

export async function foundingSpotsRemaining() {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM clients
       WHERE founding AND (status IN ('active','past_due') OR founding_reserved_until > now())`,
    );
    return Math.max(0, FOUNDING_LIMIT - rows[0].n);
  }
  const store = ensureDemoJobs(demoStore());
  const used = store.clients.filter((c) => foundingSpotTaken(c)).length;
  return Math.max(0, FOUNDING_LIMIT - used);
}

/**
 * Create a pending_payment account. Founding spots are reserved
 * atomically (advisory lock + count inside the transaction) for
 * FOUNDING_RESERVATION_MINUTES so checkout races cannot oversell 3 spots.
 */
export async function signupClient(input, { ip = "" } = {}) {
  const record = validateSignup(input);
  await checkRateLimit("signup", ip || record.email);
  await checkRateLimit("signup_email", record.email);
  const pricing = clientPricing(record.plan, record.founding);
  const passwordHash = hashPassword(record.password);
  const reservedUntil = record.founding
    ? new Date(Date.now() + FOUNDING_RESERVATION_MINUTES * 60000)
    : null;

  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      if (record.founding) {
        await client.query("SELECT pg_advisory_xact_lock(918273)");
        const { rows } = await client.query(
          `SELECT count(*)::int AS n FROM clients
           WHERE founding AND (status IN ('active','past_due') OR founding_reserved_until > now())`,
        );
        if (rows[0].n >= FOUNDING_LIMIT) {
          throw new Error("All founding spots are taken. You can still join on regular Growth pricing.");
        }
      }
      const { rows } = await client.query(
        `INSERT INTO clients (name,email,login_email,password_hash,channel_name,channel_url,niche,
           plan,founding,status,monthly_price,quota,setup_fee,founding_reserved_until,notes)
         VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,'pending_payment',$9,$10,$11,$12,'Self-serve signup — awaiting payment.')
         RETURNING *`,
        [record.name, record.email, passwordHash, record.channelName, record.channelUrl,
         record.niche, record.plan, record.founding, pricing.monthlyPrice,
         pricing.quota, pricing.setupFee, reservedUntil],
      );
      await client.query(
        "INSERT INTO activity (client_id, type, message) VALUES ($1,'signup',$2)",
        [rows[0].id, `Self-serve signup on ${PLANS[record.plan].label}${record.founding ? " (founding)" : ""} — awaiting payment.`],
      );
      await client.query("COMMIT");
      return mapClient(rows[0]);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") throw new Error(GENERIC_SIGNUP_ERROR);
      throw error;
    } finally {
      client.release();
    }
  }

  const store = ensureDemoJobs(demoStore());
  if (store.clients.some((c) => c.loginEmail === record.email)) {
    throw new Error(GENERIC_SIGNUP_ERROR);
  }
  if (record.founding
      && store.clients.filter((c) => foundingSpotTaken(c)).length >= FOUNDING_LIMIT) {
    throw new Error("All founding spots are taken. You can still join on regular Growth pricing.");
  }
  const client = {
    id: store.nextClientId++, name: record.name, email: record.email,
    loginEmail: record.email, passwordHash, inviteTokenHash: null, inviteExpiresAt: null,
    channelName: record.channelName, channelUrl: record.channelUrl, niche: record.niche,
    plan: record.plan, founding: record.founding, status: "pending_payment",
    ...pricing, notes: "Self-serve signup — awaiting payment. [Demo]",
    voiceStyle: "", voiceName: "Kore", visualStyle: "cinematic", topicsToAvoid: "", approvalMode: "auto",
    paymentProvider: null, providerCustomerId: null, providerSubscriptionId: null,
    subscriptionStatus: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
    emailVerifiedAt: null, emailCodeHash: null, emailCodeExpiresAt: null, emailCodeAttempts: 0,
    foundingReservedUntil: reservedUntil ? reservedUntil.toISOString() : null,
    isDemo: true, createdAt: new Date().toISOString(),
  };
  store.clients.push(client);
  store.activity.push({
    id: store.nextActivityId++, videoId: null, type: "signup",
    message: `[Demo] Self-serve signup on ${PLANS[record.plan].label} — awaiting payment.`,
    createdAt: new Date().toISOString(),
  });
  return publicClient(client);
}

/** Re-reserve a founding spot before a checkout retry. */
export async function reserveFoundingSpot(clientId) {
  const until = new Date(Date.now() + FOUNDING_RESERVATION_MINUTES * 60000);
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const conn = await db.connect();
    try {
      await conn.query("BEGIN");
      await conn.query("SELECT pg_advisory_xact_lock(918273)");
      const { rows } = await conn.query("SELECT * FROM clients WHERE id=$1 FOR UPDATE", [clientId]);
      const client = rows[0];
      if (!client) throw new Error("Client not found.");
      if (!client.founding) { await conn.query("COMMIT"); return mapClient(client); }
      if (["active", "past_due"].includes(client.status)) {
        await conn.query("COMMIT");
        return mapClient(client);
      }
      const taken = await conn.query(
        `SELECT count(*)::int AS n FROM clients
         WHERE founding AND id <> $1
           AND (status IN ('active','past_due') OR founding_reserved_until > now())`,
        [clientId],
      );
      if (taken.rows[0].n >= FOUNDING_LIMIT) {
        throw new Error("All founding spots are taken. Contact the studio about regular Growth pricing.");
      }
      const updated = await conn.query(
        "UPDATE clients SET founding_reserved_until=$2, updated_at=now() WHERE id=$1 RETURNING *",
        [clientId, until],
      );
      await conn.query("COMMIT");
      return mapClient(updated.rows[0]);
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      conn.release();
    }
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  if (client.founding && !["active", "past_due"].includes(client.status)) {
    const taken = store.clients.filter(
      (c) => c.id !== client.id && foundingSpotTaken(c),
    ).length;
    if (taken >= FOUNDING_LIMIT) {
      throw new Error("All founding spots are taken. Contact the studio about regular Growth pricing.");
    }
    client.foundingReservedUntil = until.toISOString();
  }
  return publicClient(client);
}

export async function getClientForBilling(clientId) {
  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query("SELECT * FROM clients WHERE id=$1", [clientId]);
    return rows[0] ? mapClient(rows[0]) : null;
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  return client ? publicClient(client) : null;
}

function eventClientId(event) {
  // Stripe shape: event.data.object; Polar shape: event.data is the
  // subscription/order itself, metadata copied from checkout, and the
  // customer carries external_id = our client id.
  const obj = event?.data?.object || event?.data || {};
  const fromMeta = obj.metadata?.clientId || obj.subscription_details?.metadata?.clientId;
  if (fromMeta) return Number(fromMeta);
  if (obj.client_reference_id) return Number(obj.client_reference_id);
  const external = obj.customer?.external_id;
  if (external && /^\d+$/.test(String(external))) return Number(external);
  return null;
}

function polarPeriodEnd(obj) {
  const value = obj.current_period_end || obj.ends_at || obj.subscription?.current_period_end;
  return value ? new Date(value) : null;
}

function periodEndFrom(obj) {
  const ts = obj.current_period_end
    || obj.lines?.data?.[0]?.period?.end
    || obj.period_end;
  return ts ? new Date(ts * 1000) : null;
}

/**
 * Apply a signature-verified payment event (Polar primary, Stripe dormant) exactly once. The event id is
 * recorded in the same transaction as the state change; duplicates are
 * ignored. Returns { duplicate, handled, clientId }.
 */
export async function applyPaymentEvent(event) {
  const obj = event?.data?.object || event?.data || {};
  const clientId = eventClientId(event);

  const applyTo = (client) => {
    // Mutates a plain client record (demo) — postgres path mirrors below.
    switch (event.type) {
      case "checkout.session.completed":
        client.status = "active";
        client.paymentProvider = "stripe";
        client.providerCustomerId = obj.customer || client.providerCustomerId;
        client.providerSubscriptionId = obj.subscription || client.providerSubscriptionId;
        client.subscriptionStatus = "active";
        client.cancelAtPeriodEnd = false;
        client.foundingReservedUntil = null;
        if (periodEndFrom(obj)) client.currentPeriodEnd = periodEndFrom(obj).toISOString();
        return "Payment confirmed — subscription active.";
      case "invoice.paid":
        if (client.status !== "cancelled") client.status = "active";
        client.subscriptionStatus = "active";
        if (periodEndFrom(obj)) client.currentPeriodEnd = periodEndFrom(obj).toISOString();
        return "Renewal payment received.";
      case "invoice.payment_failed":
        client.status = "past_due";
        client.subscriptionStatus = "past_due";
        return "Renewal payment failed — past due (grace period started).";
      case "customer.subscription.updated": {
        client.subscriptionStatus = obj.status || client.subscriptionStatus;
        client.cancelAtPeriodEnd = Boolean(obj.cancel_at_period_end);
        if (periodEndFrom(obj)) client.currentPeriodEnd = periodEndFrom(obj).toISOString();
        if (obj.status === "active" || obj.status === "trialing") client.status = "active";
        else if (obj.status === "past_due" || obj.status === "unpaid") client.status = "past_due";
        else if (obj.status === "canceled") client.status = "cancelled";
        return `Subscription updated (${obj.status || "unknown"}).`;
      }
      case "customer.subscription.deleted":
        client.status = "cancelled";
        client.subscriptionStatus = "canceled";
        client.cancelAtPeriodEnd = false;
        if (periodEndFrom(obj)) client.currentPeriodEnd = periodEndFrom(obj).toISOString();
        return "Subscription cancelled.";
      // ---- Polar (merchant of record; data is the object itself) ----
      case "subscription.active":
      case "subscription.resumed":
      case "subscription.uncanceled": {
        const sub = event.data;
        client.status = "active";
        client.paymentProvider = "polar";
        client.providerCustomerId = sub.customer_id || client.providerCustomerId;
        client.providerSubscriptionId = sub.id || client.providerSubscriptionId;
        client.subscriptionStatus = sub.status || "active";
        client.cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
        client.foundingReservedUntil = null;
        if (polarPeriodEnd(sub)) client.currentPeriodEnd = polarPeriodEnd(sub).toISOString();
        return "Payment confirmed via Polar — subscription active.";
      }
      case "subscription.created":
      case "subscription.updated":
      case "subscription.cycled": {
        const sub = event.data;
        client.paymentProvider = "polar";
        client.providerCustomerId = sub.customer_id || client.providerCustomerId;
        client.providerSubscriptionId = sub.id || client.providerSubscriptionId;
        client.subscriptionStatus = sub.status || client.subscriptionStatus;
        client.cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
        if (polarPeriodEnd(sub)) client.currentPeriodEnd = polarPeriodEnd(sub).toISOString();
        if (sub.status === "active" || sub.status === "trialing") {
          client.status = "active";
          client.foundingReservedUntil = null;
        } else if (sub.status === "past_due" || sub.status === "unpaid") client.status = "past_due";
        else if (sub.status === "canceled") client.status = "cancelled";
        else if (sub.status === "paused") client.status = "paused";
        // incomplete: leave pending_payment — not paid yet.
        return `Polar subscription ${event.type.split(".")[1]} (${sub.status || "unknown"}).`;
      }
      case "subscription.past_due": {
        const sub = event.data;
        client.status = "past_due";
        client.subscriptionStatus = "past_due";
        client.providerSubscriptionId = sub.id || client.providerSubscriptionId;
        if (polarPeriodEnd(sub)) client.currentPeriodEnd = polarPeriodEnd(sub).toISOString();
        return "Polar renewal payment failed — past due (grace period started).";
      }
      case "subscription.canceled": {
        // Scheduled cancellation: access continues until period end;
        // subscription.revoked is what actually ends it.
        const sub = event.data;
        client.status = "cancelled";
        client.subscriptionStatus = sub.status || "active";
        client.cancelAtPeriodEnd = true;
        if (polarPeriodEnd(sub)) client.currentPeriodEnd = polarPeriodEnd(sub).toISOString();
        return "Polar subscription cancelled — active until period end.";
      }
      case "subscription.revoked": {
        const sub = event.data;
        client.status = "cancelled";
        client.subscriptionStatus = "canceled";
        client.cancelAtPeriodEnd = false;
        // Revoked = access ends now, regardless of the old period end.
        client.currentPeriodEnd = new Date(Date.now() - 1000).toISOString();
        return "Polar subscription ended.";
      }
      case "subscription.paused": {
        client.status = "paused";
        client.subscriptionStatus = "paused";
        return "Polar subscription paused.";
      }
      case "order.paid": {
        const order = event.data;
        if (!order.subscription_id) return null; // one-time order: no access change
        if (client.status !== "cancelled") client.status = "active";
        client.paymentProvider = "polar";
        client.providerCustomerId = order.customer_id || client.providerCustomerId;
        client.providerSubscriptionId = order.subscription_id;
        client.subscriptionStatus = "active";
        client.foundingReservedUntil = null;
        if (polarPeriodEnd(order)) client.currentPeriodEnd = polarPeriodEnd(order).toISOString();
        return "Polar payment received — subscription active.";
      }
      default:
        return null;
    }
  };

  if (dbMode() === "postgres") {
    const db = getPool();
    await ensureSchema(db);
    const conn = await db.connect();
    try {
      await conn.query("BEGIN");
      const inserted = await conn.query(
        `INSERT INTO payment_events (id, type, client_id, payload)
         VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [event.id, event.type, clientId, JSON.stringify(event)],
      );
      if (!inserted.rows[0]) {
        await conn.query("COMMIT");
        return { duplicate: true, handled: false, clientId };
      }
      let resolvedId = clientId;
      const providerCustomer = obj.customer || obj.customer_id;
      const providerSub = obj.subscription || obj.subscription_id || (String(event.type).startsWith("subscription.") ? obj.id : null);
      if (!resolvedId && (providerCustomer || providerSub)) {
        const found = await conn.query(
          `SELECT id FROM clients
           WHERE provider_customer_id=$1 OR provider_subscription_id=$2 LIMIT 1`,
          [providerCustomer || "", providerSub || ""],
        );
        resolvedId = found.rows[0] ? Number(found.rows[0].id) : null;
      }
      let handled = false;
      if (resolvedId) {
        const { rows } = await conn.query(
          "SELECT * FROM clients WHERE id=$1 FOR UPDATE", [resolvedId],
        );
        if (rows[0]) {
          const client = mapClient(rows[0]);
          const message = applyTo(client);
          if (message) {
            handled = true;
            await conn.query(
              `UPDATE clients SET status=$2, payment_provider=$3, provider_customer_id=$4,
                 provider_subscription_id=$5, subscription_status=$6, current_period_end=$7,
                 cancel_at_period_end=$8, founding_reserved_until=$9, updated_at=now()
               WHERE id=$1`,
              [resolvedId, client.status, client.paymentProvider, client.providerCustomerId,
               client.providerSubscriptionId, client.subscriptionStatus,
               client.currentPeriodEnd, client.cancelAtPeriodEnd, client.foundingReservedUntil],
            );
            await conn.query(
              "INSERT INTO activity (client_id, type, message) VALUES ($1,'billing',$2)",
              [resolvedId, message],
            );
            await conn.query(
              "UPDATE payment_events SET client_id=$2 WHERE id=$1", [event.id, resolvedId],
            );
          }
        }
      }
      await conn.query("COMMIT");
      return { duplicate: false, handled, clientId: resolvedId };
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      conn.release();
    }
  }

  const store = ensureDemoJobs(demoStore());
  if (store.paymentEvents.some((e) => e.id === event.id)) {
    return { duplicate: true, handled: false, clientId };
  }
  store.paymentEvents.push({ id: event.id, type: event.type, clientId });
  let client = clientId
    ? store.clients.find((c) => c.id === Number(clientId))
    : store.clients.find((c) =>
        ((obj.customer || obj.customer_id) && c.providerCustomerId === (obj.customer || obj.customer_id))
        || ((obj.subscription || obj.subscription_id) && c.providerSubscriptionId === (obj.subscription || obj.subscription_id)));
  let handled = false;
  if (client) {
    const message = applyTo(client);
    if (message) {
      handled = true;
      store.activity.push({
        id: store.nextActivityId++, videoId: null, type: "billing",
        message: `[Demo] ${message}`, createdAt: new Date().toISOString(),
      });
    }
  }
  return { duplicate: false, handled, clientId: client ? client.id : clientId };
}

/** Demo-only: simulate a successful payment. Refuses in Postgres mode. */
export async function simulateDemoPayment(clientId) {
  if (dbMode() !== "demo") {
    throw new Error("Simulated payments are only available in demo mode.");
  }
  const store = ensureDemoJobs(demoStore());
  const client = store.clients.find((c) => c.id === Number(clientId));
  if (!client) throw new Error("Client not found.");
  return applyPaymentEvent({
    id: `evt_demo_${Date.now()}_${client.id}`,
    type: "checkout.session.completed",
    data: {
      object: {
        customer: `cus_demo_${client.id}`,
        subscription: `sub_demo_${client.id}`,
        metadata: { clientId: String(client.id) },
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
      },
    },
  });
}

export { clientAccess };
