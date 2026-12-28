-- Safety shutoff for heat turned on by hand (phone app, Home Assistant, the Dashboard switch):
-- off a set time after a same-day reservation, else after max_on_hours, with a warning first.
ALTER TABLE heater_settings ADD COLUMN IF NOT EXISTS manual_shutoff boolean NOT NULL DEFAULT true;
ALTER TABLE heater_settings ADD COLUMN IF NOT EXISTS max_on_hours numeric(4,1) NOT NULL DEFAULT 8;

-- Last state seen for each output, so a change from off to on can be noticed (across restarts).
CREATE TABLE IF NOT EXISTS heater_state (
  box_id   text NOT NULL,
  channel  integer NOT NULL,
  is_on    boolean NOT NULL,
  seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (box_id, channel)
);

-- One row each time an output is turned on outside a heater plan.
CREATE TABLE IF NOT EXISTS heater_watches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partnership_id  uuid NOT NULL REFERENCES partnerships(id) ON DELETE CASCADE,
  box_id          text NOT NULL,
  channel         integer NOT NULL,
  channel_name    text,
  status          text NOT NULL DEFAULT 'active',   -- active → off | ended (turned off by someone) | handed (a plan took over)
  started_at      timestamptz NOT NULL DEFAULT now(),
  off_at          timestamptz NOT NULL,
  reason          text,                             -- why that off time (shown to members)
  reservation_id  uuid,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,   -- who's told (null = every member with notifications)
  keep_on         boolean NOT NULL DEFAULT false,
  warned_at       timestamptz,
  ended_at        timestamptz,
  note            text
);
CREATE INDEX IF NOT EXISTS heater_watches_active ON heater_watches (status) WHERE status = 'active';
