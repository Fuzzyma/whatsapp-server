ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS username text,
  ADD COLUMN IF NOT EXISTS verified_name text,
  ADD COLUMN IF NOT EXISTS lid text;

UPDATE contacts
SET username = COALESCE(username, raw->>'username'),
    verified_name = COALESCE(verified_name, raw->>'verifiedName'),
    lid = COALESCE(lid, raw->>'lid')
WHERE username IS NULL
   OR verified_name IS NULL
   OR lid IS NULL;

CREATE TABLE IF NOT EXISTS jid_mappings (
  lid text PRIMARY KEY,
  phone_number text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jid_mappings_phone_number_idx
  ON jid_mappings (phone_number);

INSERT INTO jid_mappings (lid, phone_number)
SELECT DISTINCT ON (lid) lid, phone_number
FROM contacts
WHERE lid IS NOT NULL
  AND phone_number IS NOT NULL
ORDER BY lid, updated_at DESC
ON CONFLICT (lid) DO UPDATE SET
  phone_number = EXCLUDED.phone_number,
  updated_at = now();

CREATE INDEX IF NOT EXISTS contacts_name_search_idx
  ON contacts USING gin (
    lower(
      coalesce(display_name, '') || ' ' ||
      coalesce(notify_name, '') || ' ' ||
      coalesce(username, '') || ' ' ||
      coalesce(verified_name, '')
    ) gin_trgm_ops
  );
