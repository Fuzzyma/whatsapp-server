ALTER TABLE chats
  ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sendable boolean NOT NULL DEFAULT true;

ALTER TABLE send_idempotency
  DROP CONSTRAINT IF EXISTS send_idempotency_state_check;

UPDATE send_idempotency
SET state = 'unknown'
WHERE state = 'failed';

ALTER TABLE send_idempotency
  ADD CONSTRAINT send_idempotency_state_check
  CHECK (state IN ('pending', 'completed', 'unknown'));

CREATE INDEX IF NOT EXISTS send_idempotency_updated_idx
  ON send_idempotency (updated_at)
  WHERE state <> 'pending';

CREATE TABLE IF NOT EXISTS event_retention_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_deleted_sequence bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO event_retention_state (singleton)
VALUES (true)
ON CONFLICT (singleton) DO NOTHING;
