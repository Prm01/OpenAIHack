-- Sample riders carry only orders of sample restaurants, and nobody else's riders do.
-- So the sample city can run beside a test or a real fleet without touching it.
ALTER TABLE riders ADD COLUMN is_sample boolean NOT NULL DEFAULT false;
ALTER TABLE restaurants ADD COLUMN is_sample boolean NOT NULL DEFAULT false;

-- Accounts with a published password.
ALTER TABLE users ADD COLUMN is_test boolean NOT NULL DEFAULT false;

-- Why a rider was asked: written in the same transaction as the offer, so it cannot disagree with it.
CREATE TABLE dispatch_decisions (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  offer_id uuid REFERENCES offers(id),
  round int NOT NULL,
  radius_m int NOT NULL,
  surge numeric(3,2) NOT NULL,
  riders_seen int NOT NULL,
  candidates jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dispatch_decisions_by_order ON dispatch_decisions (order_id, id);
