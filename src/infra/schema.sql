-- Tomato dispatch schema. Idempotent: safe to run on every boot.
-- Invariants that matter for the evaluation are enforced HERE, by the database,
-- not only by application code:
--   * one ACCEPTED offer per order            (ux_offers_one_accepted)
--   * one PENDING offer per order             (ux_offers_one_pending)
--   * active + reserved <= capacity per rider (riders_capacity_ck)
--   * one order per (customer, idempotency key) (ux_orders_idem)

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 12 CHECK (prep_minutes BETWEEN 1 AND 180)
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  price_cents   int NOT NULL CHECK (price_cents >= 0)
);
CREATE INDEX IF NOT EXISTS ix_menu_restaurant ON menu_items(restaurant_id);

CREATE TABLE IF NOT EXISTS customers (
  id  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat double precision,
  lng double precision
);

CREATE TABLE IF NOT EXISTS riders (
  id             uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity       int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_count   int NOT NULL DEFAULT 0,  -- assigned, not yet delivered
  reserved_count int NOT NULL DEFAULT 0,  -- pending offers (a slot is reserved while an offer is open)
  CONSTRAINT riders_capacity_ck CHECK (
    active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity
  )
);

-- Last known position, flushed in batches from Redis. Kept OFF the riders row so the
-- flush never contends with dispatch for the riders row lock.
CREATE TABLE IF NOT EXISTS rider_positions (
  rider_id   uuid PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  lat        double precision NOT NULL,
  lng        double precision NOT NULL,
  online     boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id        uuid NOT NULL REFERENCES customers(id),
  restaurant_id      uuid NOT NULL REFERENCES restaurants(id),
  rider_id           uuid REFERENCES riders(id),
  status             text NOT NULL DEFAULT 'PLACED'
                     CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status     text NOT NULL DEFAULT 'PENDING'
                     CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
  items              jsonb NOT NULL,
  subtotal_cents     int NOT NULL,
  delivery_fee_cents int NOT NULL,
  total_cents        int NOT NULL,
  surge_multiplier   numeric(4,2) NOT NULL DEFAULT 1.00,
  pickup_lat         double precision NOT NULL,
  pickup_lng         double precision NOT NULL,
  dropoff_lat        double precision NOT NULL,
  dropoff_lng        double precision NOT NULL,
  delivery_address   text,
  notes              text,
  idempotency_key    text NOT NULL,
  request_hash       text NOT NULL,
  dispatch_attempts  int NOT NULL DEFAULT 0,
  dispatch_note      text,
  promised_at        timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  paid_at            timestamptz,
  accepted_at        timestamptz,
  ready_at           timestamptz,
  assigned_at        timestamptz,
  picked_up_at       timestamptz,
  delivered_at       timestamptz,
  cancelled_at       timestamptz,
  cancel_reason      text,
  -- a rider can only be attached while READY / PICKED_UP / DELIVERED (or kept on a cancelled record)
  CONSTRAINT orders_rider_status_ck CHECK (
    rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED')
  ),
  CONSTRAINT orders_pickup_needs_rider_ck CHECK (
    status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_idem ON orders(customer_id, idempotency_key);
CREATE INDEX IF NOT EXISTS ix_orders_customer ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_orders_restaurant ON orders(restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_orders_rider_active ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS ix_orders_ready_unassigned ON orders(ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS ix_orders_open ON orders(created_at) WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP');

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED')),
  distance_m   int,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_offers_one_pending  ON dispatch_offers(order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS ux_offers_one_accepted ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS ix_offers_rider_pending ON dispatch_offers(rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS ix_offers_pending_expiry ON dispatch_offers(expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS ix_offers_order ON dispatch_offers(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor      text,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_order_events_order ON order_events(order_id, id);

-- Processed webhook events. The PK is the idempotency guard.
CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid,
  amount      numeric,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Transactional job queue: jobs are inserted in the same transaction as the state change
-- that requires them, so a crash can never "lose" a dispatch.
CREATE TABLE IF NOT EXISTS jobs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  payload      jsonb NOT NULL,
  dedupe_key   text,
  run_at       timestamptz NOT NULL DEFAULT now(),
  attempts     int NOT NULL DEFAULT 0,
  version      int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_jobs_dedupe ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_jobs_due ON jobs(run_at);
