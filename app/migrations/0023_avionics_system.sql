-- The integrated avionics system's identity (Garmin Aux → System Status): shown on Maintenance →
-- Databases and given to the document and logbook chats so they can answer "what's the system ID?".
ALTER TABLE public.partnerships
  ADD COLUMN IF NOT EXISTS avionics_system           TEXT,   -- e.g. Garmin Perspective+
  ADD COLUMN IF NOT EXISTS avionics_system_id        TEXT,
  ADD COLUMN IF NOT EXISTS avionics_software_version TEXT;
