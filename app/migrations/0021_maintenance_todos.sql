-- Maintenance to-do / wish list: non-critical items the partners want done eventually
-- (kept apart from squawks so they never show as aircraft issues).
CREATE TABLE IF NOT EXISTS public.maintenance_todos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partnership_id  UUID NOT NULL REFERENCES public.partnerships(id) ON DELETE CASCADE,
  created_by      UUID NOT NULL REFERENCES public.users(id),
  description     TEXT NOT NULL,
  notes           TEXT,
  priority        TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'planned', 'done')),
  est_cost        NUMERIC(10,2),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_maintenance_todos_partnership ON public.maintenance_todos (partnership_id, status);

ALTER TABLE public.maintenance_attachments DROP CONSTRAINT IF EXISTS maintenance_attachments_parent_type_check;
ALTER TABLE public.maintenance_attachments ADD CONSTRAINT maintenance_attachments_parent_type_check
  CHECK (parent_type IN ('log', 'squawk', 'todo'));
