-- Web push: one row per device a member turned notifications on for (the home-screen app).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    text NOT NULL UNIQUE,
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  device      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_ok_at  timestamptz
);

-- Pre-flight heater reminders: when to ask, how early to heat, when to shut off.
CREATE TABLE IF NOT EXISTS heater_settings (
  partnership_id  uuid PRIMARY KEY REFERENCES partnerships(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT true,
  ask_time        text NOT NULL DEFAULT '19:00',   -- local time the evening before
  lead_minutes    integer NOT NULL DEFAULT 120,    -- suggested heat-on time before the reservation
  below_temp      numeric(5,1) DEFAULT 50,         -- only ask when the hangar is colder (null = always)
  shutoff_hours   numeric(4,1) NOT NULL DEFAULT 4, -- turn off this long after it came on
  channel         integer                          -- output to switch (null = the one named "Engine")
);

-- One plan per reservation start: asked → scheduled → on → done (or declined / cancelled / failed).
CREATE TABLE IF NOT EXISTS heater_plans (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partnership_id  uuid NOT NULL REFERENCES partnerships(id) ON DELETE CASCADE,
  reservation_id  uuid NOT NULL,
  reservation_start timestamptz NOT NULL,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'asked',
  suggested_at    timestamptz NOT NULL,
  on_at           timestamptz,
  off_at          timestamptz,
  turned_on_at    timestamptz,
  turned_off_at   timestamptz,
  note            text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reservation_id, reservation_start)
);
CREATE INDEX IF NOT EXISTS heater_plans_status ON heater_plans (status);
