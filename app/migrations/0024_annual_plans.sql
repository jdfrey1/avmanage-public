-- Annual inspection planning (Maintenance → Annual): a work list for the shop gathered from open
-- squawks, To-Do items and anything due by the annual, with estimates at the shop's hourly rate,
-- then compared with the final invoice.
CREATE TABLE IF NOT EXISTS public.annual_plans (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partnership_id  uuid NOT NULL REFERENCES public.partnerships(id) ON DELETE CASCADE,
  annual_due_date date,
  shop_name       text,
  shop_rate       numeric(8,2) NOT NULL DEFAULT 130,
  status          text NOT NULL DEFAULT 'planning' CHECK (status IN ('planning', 'at_shop', 'done')),
  invoice_ids     uuid[] NOT NULL DEFAULT '{}',
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_annual_plans_partnership ON public.annual_plans(partnership_id);

CREATE TABLE IF NOT EXISTS public.annual_plan_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id     uuid NOT NULL REFERENCES public.annual_plans(id) ON DELETE CASCADE,
  source_type text NOT NULL CHECK (source_type IN ('inspection', 'squawk', 'todo', 'tracking', 'hours', 'ad', 'custom')),
  source_id   text,
  title       text NOT NULL,
  detail      text,
  included    boolean NOT NULL DEFAULT true,
  est_hours   numeric(6,1),
  est_parts   numeric(10,2),
  outcome     text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'done', 'deferred')),
  notes       text,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_annual_plan_items_plan ON public.annual_plan_items(plan_id);
