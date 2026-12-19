-- YouTube Automation SaaS schema (Postgres)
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
CREATE INDEX IF NOT EXISTS jobs_next_attempt_idx ON jobs (status, next_attempt_at);
-- Existing databases: transient provider-error backoff columns.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS transient_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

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

-- AI idea/script content + video format (long-form and Shorts).
-- Idempotent so existing databases upgrade in place; the app also runs
-- this migration automatically on first request.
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

-- Voiceover (Gemini TTS): client voice selection + audio storage.
-- audio_data is a base64 fallback for small files only; normal audio
-- lives in the private Supabase Storage bucket (audio_path).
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

-- Images: client visual style + scene image metadata (JSONB array;
-- storage path in private bucket, or small base64 fallback stripped
-- from browser payloads).
ALTER TABLE clients ADD COLUMN IF NOT EXISTS visual_style TEXT NOT NULL DEFAULT 'cinematic';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_provider TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_model TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_generated_at TIMESTAMPTZ;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS images_fallback_reason TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS thumbnail_image_index INTEGER NOT NULL DEFAULT 0;

-- Editing (FFmpeg render): assembled MP4 + sidecar SRT in the private
-- bucket; rendered_video_data is a base64 fallback for small MP4s
-- only and is stripped from browser payloads. Status:
-- ready | queued_for_worker | mock | failed.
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

-- Hands-off default (George, 2026-12-19): generation never pauses for
-- approval unless the creator opted in to script review
-- (approval_mode='script'); default is 'auto'. The app runs a
-- one-time, marker-guarded migration on first request that moves
-- existing clients to 'auto' (the old 'script' default was
-- indistinguishable from an explicit opt-in) and resumes scripts
-- paused at approval into voiceover. See APPROVAL_MIGRATION_SQL in
-- lib/db.js; later opt-ins are preserved.
