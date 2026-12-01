-- FlySto (flysto.net) flight analysis: each Garmin log attached to a flight is uploaded once.
ALTER TABLE public.garmin_data_logs
  ADD COLUMN IF NOT EXISTS flysto_status    TEXT,          -- uploaded | error (NULL = not tried)
  ADD COLUMN IF NOT EXISTS flysto_file_id   TEXT,
  ADD COLUMN IF NOT EXISTS flysto_log_id    TEXT,          -- https://www.flysto.net/logs/<id>
  ADD COLUMN IF NOT EXISTS flysto_error     TEXT,
  ADD COLUMN IF NOT EXISTS flysto_attempts  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS flysto_synced_at TIMESTAMPTZ;
