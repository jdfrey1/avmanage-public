-- Fuel cost per flight. Fuel receipts forwarded to the shared inbox (or attached to a flight by
-- hand) are read, stored, and matched to the flight they were bought on; the cost can also be
-- typed in on the flight. Never posted to the ledger.
ALTER TABLE public.flights
  ADD COLUMN IF NOT EXISTS fuel_cost          numeric(8,2),
  ADD COLUMN IF NOT EXISTS fuel_price_per_gal numeric(6,3);

CREATE TABLE IF NOT EXISTS public.fuel_receipts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partnership_id uuid NOT NULL REFERENCES public.partnerships(id) ON DELETE CASCADE,
  flight_id      uuid REFERENCES public.flights(id) ON DELETE SET NULL,
  source         text NOT NULL CHECK (source IN ('email', 'upload')),
  msg_id         text UNIQUE,
  submitted_by   uuid REFERENCES public.users(id) ON DELETE SET NULL,
  file_key       text,
  filename       text,
  mime_type      text,
  receipt_date   date,
  airport        text,
  vendor         text,
  gallons        numeric(6,2),
  price_per_gal  numeric(6,3),
  total          numeric(8,2),
  status         text NOT NULL CHECK (status IN ('matched', 'unmatched', 'not_fuel', 'error')),
  detail         text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fuel_receipts_partnership ON public.fuel_receipts(partnership_id);
CREATE INDEX IF NOT EXISTS idx_fuel_receipts_flight ON public.fuel_receipts(flight_id);
