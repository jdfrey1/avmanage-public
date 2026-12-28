-- Test runs of the heater reminder flow: a pretend flight (test_title) that isn't tied to a
-- reservation; with simulate, the heater itself is never switched.
ALTER TABLE heater_plans ADD COLUMN IF NOT EXISTS test_title text;
ALTER TABLE heater_plans ADD COLUMN IF NOT EXISTS simulate boolean NOT NULL DEFAULT false;
