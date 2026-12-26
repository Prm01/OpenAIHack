-- The crash test (src/evalhooks/crash.ts). Only filled when EVAL_MODE is on, and only for orders of test restaurants.
ALTER TABLE deliveries ADD COLUMN crash_test boolean NOT NULL DEFAULT false;
CREATE TABLE crash_tests (
  order_id   uuid PRIMARY KEY REFERENCES orders (id),
  moment     text NOT NULL CHECK (moment IN ('offer', 'accept')),
  crashed_at timestamptz,
  before     jsonb,
  after      jsonb
);
