-- Heat comes on 4 hours before the reservation by default; shutoff_hours now counts from the
-- reservation's start time (not from when the heater came on).
ALTER TABLE heater_settings ALTER COLUMN lead_minutes SET DEFAULT 240;
COMMENT ON COLUMN heater_settings.shutoff_hours IS 'turn off this many hours after the reservation start';
