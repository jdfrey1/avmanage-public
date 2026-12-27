-- Unmatched fuel receipts are matched again later (e.g. the flight was logged after the receipt
-- arrived). A receipt someone detached from a flight on purpose is left alone.
ALTER TABLE fuel_receipts ADD COLUMN IF NOT EXISTS auto_match boolean NOT NULL DEFAULT true;
