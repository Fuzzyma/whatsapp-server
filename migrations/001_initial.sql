CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wa_auth (
  category text NOT NULL,
  key_id text NOT NULL,
  ciphertext bytea NOT NULL,
  iv bytea NOT NULL,
  auth_tag bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (category, key_id)
);

CREATE TABLE IF NOT EXISTS contacts (
  jid text PRIMARY KEY,
  display_name text,
  notify_name text,
  phone_number text,
  raw jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
  jid text PRIMARY KEY,
  display_name text,
  is_group boolean NOT NULL DEFAULT false,
  unread_count integer NOT NULL DEFAULT 0,
  conversation_timestamp timestamptz,
  raw jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  wa_message_id text NOT NULL,
  chat_jid text NOT NULL,
  sender_jid text,
  participant_jid text,
  direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
  message_type text NOT NULL,
  text_content text,
  caption text,
  reply_to_wa_id text,
  sent_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  delivery_status text,
  has_media boolean NOT NULL DEFAULT false,
  media_mime_type text,
  media_file_name text,
  media_size bigint,
  raw_message jsonb NOT NULL,
  search_document tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(text_content, '') || ' ' || coalesce(caption, ''))
  ) STORED,
  UNIQUE (chat_jid, wa_message_id)
);

CREATE INDEX IF NOT EXISTS messages_recent_idx
  ON messages (sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_chat_recent_idx
  ON messages (chat_jid, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_search_idx
  ON messages USING gin (search_document);
CREATE INDEX IF NOT EXISTS messages_text_trgm_idx
  ON messages USING gin ((coalesce(text_content, '') || ' ' || coalesce(caption, '')) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS messages_sender_idx
  ON messages (sender_jid);

CREATE TABLE IF NOT EXISTS event_outbox (
  sequence bigserial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  event_type text NOT NULL,
  aggregate_id uuid,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS event_outbox_created_idx
  ON event_outbox (created_at);

CREATE TABLE IF NOT EXISTS send_idempotency (
  idempotency_key text PRIMARY KEY,
  request_hash text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'completed', 'failed')),
  status_code integer,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS send_idempotency_created_idx
  ON send_idempotency (created_at);
