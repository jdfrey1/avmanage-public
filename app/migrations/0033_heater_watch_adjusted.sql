-- A safety-shutoff time someone changed by hand (2 more hours) isn't moved to follow the reservation.
ALTER TABLE heater_watches ADD COLUMN IF NOT EXISTS adjusted boolean NOT NULL DEFAULT false;
-- When the automatic shutoff was (re)started: it never fires sooner than 30 minutes after this.
ALTER TABLE heater_watches ADD COLUMN IF NOT EXISTS watched_since timestamptz NOT NULL DEFAULT now();
