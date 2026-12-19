-- Photos of the Garmin Aux → Databases page emailed to the shared inbox are read and applied:
-- the Active cycle/expiration of each database, and the Standby cycle loaded for the next
-- effective date (activated automatically on that date).
ALTER TABLE avionics_databases
  ADD COLUMN IF NOT EXISTS standby_cycle     text,
  ADD COLUMN IF NOT EXISTS standby_effective date,
  -- Days a cycle stays current, to set the expiration when a standby cycle activates.
  ADD COLUMN IF NOT EXISTS cycle_days        integer;

UPDATE avionics_databases SET cycle_days = 28 WHERE cycle_days IS NULL AND lower(name) IN ('navigation', 'ifr/vfr charts');
UPDATE avionics_databases SET cycle_days = 56 WHERE cycle_days IS NULL AND lower(name) IN ('obstacle', 'safetaxi', 'airport directory');

ALTER TABLE avionics_database_photos
  ADD COLUMN IF NOT EXISTS msg_id text UNIQUE;

-- How a history line was recorded: entered by hand, read from a photo, or a standby cycle activating.
ALTER TABLE avionics_database_updates
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'photo', 'standby'));

CREATE TABLE IF NOT EXISTS database_email_imports (
  msg_id     text PRIMARY KEY,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  status     text NOT NULL,
  detail     text,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
