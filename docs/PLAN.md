# Tomato dispatch: design plan and its seven iterations

The brief: 50,000 orders/day in one city (~0.6 orders/s average, ~5/s at peak),
riders ping every 5 s, the nearest free rider is offered a READY order within seconds,
nobody is ever double-assigned, and nobody carries more than their capacity.

Each iteration below starts from the previous one, names what breaks, and fixes it.
v7 is what the code implements.

---

## v1: the naive version

* Express + Postgres. `POST /orders/:id/status {READY}` runs
  `SELECT nearest rider ... ; UPDATE orders SET rider_id=...` inside the HTTP request.
* Rider locations: `UPDATE riders SET lat,lng` on every ping.

**What breaks**
1. Dispatch runs inside the HTTP request. The brief forbids this, and a slow nearest-rider query blocks the restaurant's tablet.
2. Two READY requests at the same moment both see rider R as free, so R gets both orders even if R's capacity is 1.
3. Every ping is a Postgres row write (5,000 riders / 5 s = 1,000 UPDATEs/s of pure churn, with row-lock contention against dispatch).
4. Nobody waits for a rider to accept; the rider is simply chosen.

## v2: queue + offers + Redis GEO

* READY enqueues a `dispatch(order)` job (BullMQ). A worker runs
  `GEOSEARCH riders:geo FROMLONLAT … BYRADIUS 3 km ASC`, creates an **offer** for the nearest rider,
  and schedules a delayed `expire(offer)` job for 30 s later.
* Pings go to Redis only: `GEOADD` + `ZADD riders:seen <ts>`.

**What breaks**
1. Two worker instances processing two jobs for the *same* order (a retry or a duplicate enqueue) can create two offers, and two riders can both accept.
2. Two workers processing *different* orders can both pick rider R, so R gets capacity + 1 offers and accepts both.
3. A rider can accept at 30.2 s if the expiry job is late. Is that allowed?
4. Correctness depends on job timing and dedup, which are best-effort.

## v3: Postgres is the arbiter; constraints make bad states unrepresentable

The rule from here on: Redis is a *hint* (who is near), Postgres is the *truth* (who has what).

* `dispatch_offers(order_id, rider_id, status, expires_at)` with
  * a partial unique index **one PENDING offer per order**
  * a partial unique index **one ACCEPTED offer per order**
* `riders(capacity, active_count, reserved_count)` with
  `CHECK (active_count + reserved_count <= capacity AND both >= 0)`.
  A pending offer **reserves** a slot, so a rider is never offered more than they can carry,
  and accepting never overflows them.
* Reserving a rider is one conditional statement, so no read-then-write race exists:
  `UPDATE riders SET reserved_count = reserved_count + 1 WHERE id = $1 AND active_count + reserved_count < capacity RETURNING id`
* Assignment is `UPDATE orders SET rider_id = $r WHERE id = $o AND rider_id IS NULL AND status = 'READY'`.
* Accept is one transaction that checks `expires_at > now()` **using the database clock**,
  so a late accept is rejected (409 `OFFER_EXPIRED`) even if the expiry job has not run yet.

**What breaks**
1. Deadlocks: accept locks offer→order, cancel locks order→offer, dispatch locks order→rider.
2. An order that is READY but whose job was lost (crash after commit, before enqueue) waits forever.

## v4: one lock order; per-order serialization

* **Global lock order: order → offer → rider.** Every path that touches more than one
  (dispatch, accept, reject, expire, cancel, deliver) first takes `SELECT … FROM orders WHERE id=$1 FOR UPDATE`.
  Accept first resolves `offer → order_id` with a plain read, then locks in canonical order.
* The order row lock serializes everything about one order, so duplicate dispatch jobs become
  no-ops (they see `rider_id IS NOT NULL` or an existing PENDING offer and exit).
* Different orders dispatch fully in parallel. They only meet on the rider row, where the
  conditional reserve UPDATE is the atomic arbiter.
* Rider positions flushed to Postgres go into a **separate** `rider_positions` table, so the
  ping flush never contends for the `riders` row locks that dispatch uses.

**What breaks**
1. Still: commit-then-enqueue is not atomic. A crash between them loses the job.
2. BullMQ and ioredis are on new major versions (6.x), a risk for a tight deadline.

## v5: transactional job queue in Postgres

* Jobs live in a `jobs` table and are **inserted in the same transaction** as the state change
  (READY ⇒ dispatch job; offer created ⇒ expire job at `expires_at`; reject/expire ⇒ re-dispatch job).
  The state change and its follow-up work commit together or not at all, which is the outbox pattern without a relay.
* Workers claim with `FOR UPDATE SKIP LOCKED`, lease for 30 s, delete on success, back off on
  failure. `LISTEN/NOTIFY` wakes idle workers so latency is ~ms, not the poll interval.
* `dedupe_key` (unique) + a `version` counter: re-enqueueing a job that's already queued
  bumps its version and pulls its `run_at` earlier. A running job only deletes itself if the version is
  unchanged, so a "redispatch" request that arrives mid-run is never swallowed.
* A **sweeper** (every 2 s) is the safety net: it expires overdue PENDING offers, marks silent
  riders offline, and re-enqueues READY orders that have no rider, no offer and no job.

Capacity: Postgres `SKIP LOCKED` queues comfortably do thousands of jobs/s; we need ~10/s.

**What breaks**
1. Location ingestion and tracking: how does a ping reach the customer without a DB read?
2. Rider silent 60 s: their pending offer would sit for the rest of 30 s.

## v6: hot path for locations, realtime fan-out, offline handling

* **Ping = one Redis round trip** (a Lua script): `GEOADD riders:geo`, `ZADD riders:seen`,
  `HSET rider:{id}:loc` (lat, lng, ts, EWMA speed); it rejects out-of-order pings and returns the rider's
  active order ids (`SMEMBERS rider:{id}:orders`). Then one pipelined `HGETALL order:{id}:route` per active
  order, compute the ETA in-process, and `PUBLISH order:{id}`. **Zero Postgres I/O per ping.**
  The last positions are batch-flushed to Postgres every 10 s in a single `INSERT … ON CONFLICT` (durability and analytics only).
  Scale: Redis handles ~100k ops/s on one core. 5,000 riders = 1,000 pings/s ≈ 5,000 ops/s. Sharding later = per-city key prefix.
* **Offline**: the sweeper reads `ZRANGEBYSCORE riders:seen -inf now-60`. `ZREM` returns 1 for exactly one
  instance (the claim), which removes the rider from GEO, expires their pending offers immediately and re-dispatches those orders.
  Dispatch also filters candidates by `seen >= now-60` inline, so a stale rider is never offered even before the sweeper runs.
* **Realtime**: SSE `GET /api/orders/:id/track`. Each instance holds one Redis subscriber and ref-counts
  channels → fan-out to local SSE connections. Horizontal scaling works because any instance can publish.
  First event is a `snapshot` (status + last rider location + ETA) so reconnects never miss state.
* **ETA**: haversine × 1.35 road factor ÷ rider speed (EWMA of observed speed, clamped 8–45 km/h,
  default 20 km/h), by phase: prep remaining + 3 min dispatch buffer + restaurant→customer; then rider→restaurant→customer; then rider→customer. Each adds handover time.

**What breaks**
1. Payments, the support AI, and ops visibility are not designed yet.
2. Throughput under surge: riders who are already heading to the same restaurant are wasted capacity.

## v7 (final): payments, AI support, bonus features, hardening

* **Payments**: `X-Signature: t=…,v1=…` verified with HMAC-SHA256 over `"<t>.<raw body>"` using
  `timingSafeEqual`; timestamps older/newer than 300 s are rejected (**replay window**). The event id is inserted
  into `payment_events` (PK) in the same transaction as the order update, so a duplicate id is a no-op that returns
  `409 WEBHOOK_REPLAYED` with no side effects. The amount must equal the order total. The order moves PLACED → ACCEPTED only when payment succeeds.
* **Idempotent order creation**: `UNIQUE (customer_id, idempotency_key)` + `INSERT … ON CONFLICT DO NOTHING`;
  the loser of a race re-reads the winner. The same key with a different body gives 422 `IDEMPOTENCY_KEY_REUSED`.
* **AI support** (`POST /api/support/ask`): Gemini or Claude with tools (`get_order`, `get_rider_eta`, `get_order_timeline`,
  `classify_delay`, `list_my_orders`). Ownership is enforced inside the tools from the JWT, never from model input.
  A guardrail scans the answer for status claims that contradict the database and falls back to a deterministic
  grounded answer if one is found. Without an API key, the same tools drive a deterministic responder.
  **Delay classification** is deterministic rules over the timeline (it must be consistent for ops dashboards):
  `AWAITING_PAYMENT`, `RESTAURANT_SLOW_TO_ACCEPT`, `KITCHEN_PREP_DELAY`, `NO_RIDER_AVAILABLE`,
  `RIDER_OFFERS_TIMING_OUT`, `RIDER_DECLINED`, `RIDER_SLOW_TO_PICKUP`, `RIDER_SLOW_IN_TRANSIT`, `RIDER_OFFLINE`.
* **Bonus**
  * *Batching*: a rider already holding an un-picked order from the same restaurant (≤300 m) whose drop-off is
    within 2.5 km of the new drop-off ranks ahead of nearer riders (distance discount), so 2 orders ride one route.
  * *Surge*: demand/supply ratio near the restaurant (open orders vs. online riders within 3 km) sets a
    `surge_multiplier` (1.0–2.0) on the delivery fee and, at 1.5 and above, widens the dispatch radius and doubles the batching bonus.
  * *Rate limiting*: Redis fixed-window per principal and route class, 429 + `Retry-After`.
* **Invariants endpoint** (`GET /api/admin/invariants`) checks the database for double assignment and
  over-capacity, so the evaluation's "zero double assignment" can be shown live.

### Walkthrough answers (short form)
* **Double assignment**: impossible by construction: the order row lock + `rider_id IS NULL` guard + a partial
  unique index on ACCEPTED offers. Even a buggy code path would hit a constraint violation, not a double assignment.
* **Accept after timeout**: the accept transaction compares `expires_at` with the DB clock → 409 `OFFER_EXPIRED`,
  releases the reservation and re-dispatches in the same transaction. The order has already moved on (or will, the instant this happens).
* **Location writes scale**: Redis only on the hot path, one round trip per ping, O(log N) GEOADD, and batched
  durable flush. Postgres sees one statement per 10 s, regardless of rider count.
