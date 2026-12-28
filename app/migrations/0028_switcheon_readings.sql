-- Hangar SwitcheOn box: each check-in (temperature and output state) kept for the trend chart.
-- SwitcheOn itself keeps no history.
CREATE TABLE IF NOT EXISTS switcheon_readings (
  id          bigserial PRIMARY KEY,
  box_id      text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  temp        numeric(5,1),
  status      integer
);
CREATE INDEX IF NOT EXISTS switcheon_readings_box_at ON switcheon_readings (box_id, at);
