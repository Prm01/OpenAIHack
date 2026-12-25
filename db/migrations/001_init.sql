CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id uuid PRIMARY KEY REFERENCES users(id),
  lat double precision, lng double precision
);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY REFERENCES users(id),
  lat double precision NOT NULL, lng double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 180),
  is_eval boolean NOT NULL DEFAULT false
);

CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  name text NOT NULL,
  price int NOT NULL CHECK (price > 0),
  available boolean NOT NULL DEFAULT true
);
CREATE INDEX menu_by_restaurant ON menu_items (restaurant_id);

-- The CHECK is the last line of defence for capacity: an open offer already reserves a slot,
-- so no interleaving of offers and accepts can take a rider past capacity.
CREATE TABLE riders (
  id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders int NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  open_offers int NOT NULL DEFAULT 0 CHECK (open_offers >= 0),
  CONSTRAINT rider_never_over_capacity CHECK (active_orders + open_offers <= capacity)
);

-- Money is a whole number of paise.
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  version int NOT NULL DEFAULT 1,
  items jsonb NOT NULL,
  total int NOT NULL CHECK (total > 0),
  currency text NOT NULL DEFAULT 'INR',
  pickup_lat double precision NOT NULL, pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  prep_minutes int NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz, ready_at timestamptz, picked_up_at timestamptz,
  delivered_at timestamptz, cancelled_at timestamptz,
  cancel_reason text,
  promised_at timestamptz,
  deadline_at timestamptz
);
CREATE INDEX orders_by_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_due ON orders (deadline_at) WHERE status = 'PLACED';
CREATE INDEX orders_recent ON orders (placed_at);

CREATE TABLE order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  from_status text, to_status text,
  actor_role text NOT NULL, actor_id uuid,
  data jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users(id),
  key text NOT NULL,
  body_hash text NOT NULL,
  order_id uuid REFERENCES orders(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE payments (
  order_id uuid PRIMARY KEY REFERENCES orders(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','failed','succeeded','refunded')),
  amount int NOT NULL,
  currency text NOT NULL DEFAULT 'INR',
  paid_at timestamptz, refunded_at timestamptz
);

CREATE TABLE payment_events (
  event_id text PRIMARY KEY,
  type text NOT NULL,
  order_id uuid REFERENCES orders(id),
  amount int,
  outcome text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  posting_id text NOT NULL,
  order_id uuid NOT NULL REFERENCES orders(id),
  account text NOT NULL,
  amount int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (posting_id, account)
);

CREATE TABLE deliveries (
  order_id uuid PRIMARY KEY REFERENCES orders(id),
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting','unassigned','offered','assigned','picked_up','delivered','cancelled')),
  rider_id uuid REFERENCES riders(id),
  attempts int NOT NULL DEFAULT 0,
  round int NOT NULL DEFAULT 1,
  next_dispatch_at timestamptz,
  assigned_at timestamptz,
  CHECK (status NOT IN ('assigned','picked_up','delivered') OR rider_id IS NOT NULL)
);
CREATE INDEX deliveries_due ON deliveries (next_dispatch_at) WHERE status = 'unassigned';
CREATE INDEX deliveries_by_rider ON deliveries (rider_id) WHERE status IN ('assigned','picked_up');
CREATE INDEX deliveries_waiting ON deliveries (order_id) WHERE status IN ('unassigned','offered');

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES deliveries(order_id),
  rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','accepted','rejected','expired','withdrawn','released')),
  round int NOT NULL,
  distance_m int NOT NULL,
  batched boolean NOT NULL DEFAULT false,
  bonus int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz
);
-- Never two riders for one order: at most one live or accepted offer can exist per order.
CREATE UNIQUE INDEX one_offer_per_order ON offers (order_id) WHERE status IN ('open','accepted');
CREATE INDEX offers_by_order ON offers (order_id);
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status = 'open';
CREATE INDEX offers_expiring ON offers (expires_at) WHERE status = 'open';
