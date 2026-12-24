# 🍅 Tomato Dispatch

The backend for a food-delivery dispatch service: orders, signed payment webhooks, rider dispatch with 30-second offers, Redis-backed rider locations, SSE live tracking with ETA, and AI support grounded in real order data.

One deployable, clear modules, Postgres + Redis. **Live: https://tomato-dispatch-pzmo.onrender.com · API docs: [https://tomato-dispatch-pzmo.onrender.com/docs](https://tomato-dispatch-pzmo.onrender.com/docs)**

* **Plan and the seven design iterations** behind it: [`docs/PLAN.md`](docs/PLAN.md)
* **Every requirement → where it's implemented → how it's verified:** [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md)
* **Results** (simulator, 300 orders / 100 riders in 2 minutes): **0 double assignments, 0 over-capacity, 0 server errors**, median READY → first offer **5 ms** (see [Results](#results)).
* **Live deployment:** https://tomato-dispatch-pzmo.onrender.com ([health](https://tomato-dispatch-pzmo.onrender.com/health)), checked in [Live site](#live-site).

## Requirements at a glance

| | Requirement | Status | How |
|---|---|---|---|
| M1 | Auth, roles, validation, one error format | ✅ | JWT with 4 roles, zod, `{error:{code,message,details},request_id}` |
| M2 | State machine, idempotent creation | ✅ | transition table under a row lock; unique (customer, key) |
| M3 | Rider locations, 60 s offline | ✅ | Redis GEO, one round trip per ping; sweeper marks silent riders offline |
| M4 | Dispatch, 30 s offers, no double assignment, capacity | ✅ | Postgres queue, slot reservation, partial unique indexes, `CHECK` constraint |
| M5 | Live tracking with ETA | ✅ | SSE: `snapshot`, `status`, `location`, `eta` |
| M6 | Signed, idempotent payment webhook | ✅ | HMAC over raw bytes, 300 s window, event-id dedupe; accepted only after payment |
| M7 | AI support, delay reasons for ops | ✅ | Gemini or Claude with tools + guardrail, template fallback; `GET /api/admin/delays`. Needs `GEMINI_API_KEY` (free tier) or `ANTHROPIC_API_KEY`; the LLM path has so far only been tested with faked replies |
| G1 | Integration tests for dispatch races | ✅ | `test/dispatch.test.ts`, `test/regressions.test.ts` |
| G2 | Simulator, 200 orders / 100 moving riders | ✅ | `npm run simulate` (those are the defaults) |
| Bonus | Batching, surge-aware assignment, rate limiting | ✅ | see [Bonus features](#bonus-features) |

---

## Quick start

```bash
# Option A: Docker (app + Postgres 16 + Redis 7)
docker compose up --build                      # http://localhost:3000/docs

# Option B: local services
npm ci
EVAL_HOOKS_ENABLED=true DATABASE_URL=postgres://postgres@localhost:5432/tomato npm start

npm test                                       # 66 tests, needs Postgres + Redis (see test/env.ts)
ORDERS=300 RIDERS=100 ORDER_WINDOW_S=120 npm run simulate   # load + race simulator (set ADMIN_PASSWORD on server and simulator to also check server invariants)
BASE_URL=http://localhost:3000 npm run contract   # 33 black-box checks of the brief's contract (real 30 s timeout)
```

Node ≥ 22.18 runs the TypeScript sources directly (type stripping), so there's no build step. The schema is applied on boot (idempotent, under an advisory lock).

## Architecture

```
                         ┌──────────────────────────── one deployable (ROLE=all | api | worker) ──────────────────────────┐
 customer / restaurant   │  HTTP API (Fastify)                                                                             │
 rider apps  ───────────▶│   auth · orders · payments webhook · riders · support · admin · eval hooks                     │
                         │     │ state change + job INSERT in ONE transaction         ▲ SSE /api/orders/:id/track           │
                         │     ▼                                                       │                                    │
                         │  Postgres ── jobs table (SKIP LOCKED, LISTEN/NOTIFY) ──▶ Dispatch worker ── Sweeper (2 s)       │
                         │  (truth: orders, offers, capacity, constraints)            │      │                             │
                         │                                                             ▼      ▼                             │
 rider pings (5 s) ─────▶│  Location ingest ─ Lua ─▶ Redis: GEO index · last-seen ZSET · loc hash · pub/sub ──▶ gateway   │
                         └─────────────────────────────────────────────────────────────────────────────────────────────────┘
```

| Module | Path | Responsibility |
|---|---|---|
| Order API | `src/modules/orders` | idempotent creation, state machine, order view (+ live ETA) |
| Payments | `src/modules/payments` | HMAC verification, replay window, idempotent processing |
| Dispatch | `src/modules/dispatch` | nearest-rider offers, accept/reject/expire, batching, surge |
| Job queue | `src/modules/jobs` | transactional Postgres queue, worker pool, sweeper |
| Location ingest | `src/modules/riders` | Redis-only ping hot path, batched Postgres flush |
| Realtime gateway | `src/modules/tracking` | Redis pub/sub fan-out, SSE, ETA model |
| AI support | `src/modules/support` | Gemini or Claude + tools, guardrail, delay classifier |

Dispatch never runs inside an HTTP request. `POST /status READY` only inserts a `dispatch` job in the same transaction as the status change; a worker does the rest.

## API contract

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/orders` | customer | **`Idempotency-Key` header required.** 201 new / 200 replay (same body) / 422 `IDEMPOTENCY_KEY_REUSED` (different body) |
| GET | `/api/orders/:id` | owner, restaurant, assigned rider, admin | `{id, status, total, total_cents, payment_status, rider, eta, dispatch, …}` |
| POST | `/api/orders/:id/status` | by role | body `{"status": "ACCEPTED"}`; see state machine |
| GET | `/api/orders/:id/track` | same as GET | **SSE**, see below |
| POST | `/api/riders/:id/location` | that rider | `{lat, lng, ts?}` → 202 |
| GET | `/api/riders/:id/offers` | that rider | `{"offers": [{"offer_id", "order_id", "expires_at", "pickup", "dropoff", …}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider | idempotent; late → 409 `OFFER_EXPIRED` |
| POST | `/api/riders/:id/offers/:offerId/reject` | that rider | moves to the next rider immediately |
| POST | `/api/payments/webhook` | provider | `X-Signature: t=…,v1=…` |
| POST | `/api/support/ask` | customer | `{"question", "order_id"?}`; an order id written in the question also works, else the latest active order |
| POST | `/api/eval/actors` | eval | only when `EVAL_HOOKS_ENABLED=true` |
| GET | `/health` | anyone | 200, or 503 when Postgres or Redis is down |
| GET | `/api/admin/invariants` · `/stats` · `/delays` · `/riders` | admin | ops + proof of correctness |

Extras: `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/orders`, `GET /api/orders/:id/timeline`, `GET /api/orders/:id/delay`, `GET /api/restaurants/:id/menu`, `GET /api/riders/:id`, `GET /api/riders/:id/stream` (SSE offers), `GET /demo/track` (map demo).

**Auth.** JWT (HS256) in `Authorization: Bearer`. SSE endpoints also accept `?token=` because `EventSource` can't set headers. Roles: `customer`, `restaurant`, `rider`, `admin`.

**Errors.** Every error has one shape:

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move order from PICKED_UP to READY",
             "details": { "from": "PICKED_UP", "to": "READY", "allowed": ["DELIVERED", "CANCELLED"] } },
  "request_id": "9e4e791d-…" }
```

400 `VALIDATION_ERROR` / `INVALID_JSON`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `*_NOT_FOUND` (also for other people's orders, so ids can't be probed), 409 conflicts, 422 `IDEMPOTENCY_KEY_REUSED`, 429 `RATE_LIMITED`.

**Create-order body.** `{"restaurant_id", "items": [{"menu_item_id", "quantity"} | {"name", "price", "quantity"}], "delivery_location": {"lat","lng"}}`.
`items` defaults to one menu item and `delivery_location` to the customer's saved location. Common spellings are accepted (`restaurantId`, `item_id`, `qty`, `dropoff`). Items are priced from the menu (by id or name). Free-form items with their own price work only while eval hooks are enabled, because test clients don't know the menu. The server computes `total` = subtotal + delivery fee (× surge).

### State machine

```
PLACED ──(payment succeeded ⇒ automatic)──▶ ACCEPTED ──(restaurant)──▶ READY ──(assigned rider)──▶ PICKED_UP ──(assigned rider)──▶ DELIVERED
   │                                            │                        │                              │
   └──────── CANCELLED: customer (PLACED/ACCEPTED) · restaurant (until pickup) · admin (until delivered) ┘
```

An order is accepted **only after, and as a result of, payment**: `payment.succeeded` moves PLACED → ACCEPTED (`AUTO_ACCEPT_ON_PAYMENT=false` switches to restaurant-confirmed acceptance, still gated on payment). A restaurant posting ACCEPTED on an already-accepted order gets a harmless 200 no-op. Every other move returns 409 `INVALID_TRANSITION`, including same-state moves. Accepting an unpaid order returns 409 `PAYMENT_REQUIRED`. The wrong role gets 403. All checks run under `SELECT … FOR UPDATE` on the order row. Cancelling withdraws any pending offer and releases the rider's slot. "Assigned" is not a status: assignment is `rider_id` plus `dispatch.state` (`SEARCHING` → `OFFERED` → `ASSIGNED`) while the order is READY.

### Live tracking (SSE)

`GET /api/orders/:id/track` (`text/event-stream`):

| event | data |
|---|---|
| `snapshot` | the full order (first event, so reconnects never miss state) |
| `status` | `{status, dispatch, rider, eta, at}` on every transition and on assignment |
| `location` | `{rider_id, lat, lng, at, speed_kmh}` on every rider ping |
| `eta` | `{phase, eta_seconds, eta_at, distance_remaining_m, speed_kmh, basis}` recomputed on every ping/transition |
| `dispatch` · `payment` · `rider` | searching/offered, payment status, rider went offline |

Heartbeat comments every 15 s. Try it in a browser: `/demo/track?order=<id>&token=<customer JWT>`.

**ETA** = straight-line distance × 1.35 road factor ÷ rider speed. Speed is an EWMA of the rider's observed speed, clamped to 8–45 km/h, default 20 km/h. The calculation depends on the phase: preparing → rider to restaurant → rider to customer, plus handover time. It's simple and explainable; swap `travelSeconds()` for a routing engine later.

### Payment webhook

`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, with secret `whsec_aiopen_r2_test` (`PAYMENT_WEBHOOK_SECRET`).

1. The signature is verified over the **raw bytes** (the JSON parser keeps them) with `timingSafeEqual`, **before** the body is trusted. Multiple `v1=` values are allowed, for secret rotation.
2. `|now − t| > 300 s` → 400 `SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE`. A captured request can't be replayed later.
3. The event id is inserted into `payment_events` (primary key) **in the same transaction** as the order update. A replay inside the window is **rejected with 409 `WEBHOOK_REPLAYED`** and changes nothing (`WEBHOOK_DUPLICATE_STATUS=200` gives Stripe-style 200 instead).
4. `amount` must equal the order total (major units, or minor units/cents) → else 400 `AMOUNT_MISMATCH`. For an unknown order the server returns 404 and does not record the event id.
5. Payment marks the order `PAID` and moves it to `ACCEPTED`.

## Dispatch: how it stays correct

> **Rule: Redis is a hint (who's nearby); Postgres is the truth (who has what).**

1. READY → a `dispatch` job, inserted transactionally. The worker runs `GEOSEARCH` (nearest online riders, filtered by last-seen ≤ 60 s), then in one transaction:
   * `SELECT … FROM orders WHERE id = $1 FOR UPDATE`, then exit if the order already has a rider or a pending offer (so duplicate jobs are harmless)
   * take the nearest 50 online riders; if all are busy, look at 4× as many until someone is free or the radius is exhausted
   * rank candidates by distance in radius rings 3 → 6 → 10 km (batching bonus, see below); under surge, one 15 km ring
   * **reserve a slot atomically:** `UPDATE riders SET reserved_count = reserved_count + 1 WHERE id = $1 AND active_count + reserved_count < capacity RETURNING id`. If that fails, try the next candidate.
   * insert the offer (`expires_at = now() + 30 s`) and an `expire_offer` job at `expires_at`.
2. **Accept:** lock order → offer → rider (one global lock order, so no deadlocks). Check `offer.status = PENDING` and `now() < expires_at` **using the DB clock**, then move the reservation to active and set `orders.rider_id … WHERE rider_id IS NULL`.
3. **No answer / reject / rider offline** → the offer expires, the slot is released, and the order is re-dispatched in the same transaction. A rider who let it expire is skipped for that order for 2 minutes; a rider who rejected is skipped permanently.

**Constraints the database enforces, even if the code had a bug:**
* partial unique index: one `ACCEPTED` offer per order, and one `PENDING` offer per order
* `CHECK (active_count + reserved_count <= capacity)`
* `CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)`

`GET /api/admin/invariants` recomputes all of this from raw rows (including counter drift); every count must be 0.

### Walkthrough answers

**How do you prevent double assignment?** Three independent layers.
1. Everything about one order is serialized by its row lock, so two accepts, or an accept racing a dispatch or expiry, execute one after the other.
2. The assignment is a conditional `UPDATE … WHERE rider_id IS NULL`, and a partial unique index allows only one ACCEPTED offer per order. A second assignment would be a constraint violation, never a silent double.
3. Rider capacity is reserved when the offer is created, via one atomic conditional UPDATE, and backed by a `CHECK` constraint. Two orders racing for a rider's last slot can't both win, and accepting can never push a rider over capacity.

The tests fire 15 concurrent accepts of one offer, plus 120 orders flipped READY at once with 40 riders double-tapping accept. The simulator runs 300 orders / 100 riders. All show 0 violations.

**What happens when a rider accepts after the timeout?** 409 `OFFER_EXPIRED`. Expiry is judged inside the accept transaction against `expires_at` using the database clock, not by whether the timer job has fired. So a late accept fails even if the expiry worker is stalled (there's a test that deletes the expiry job and proves this). In that same transaction the offer becomes EXPIRED, the reserved slot is released, and a dispatch job is queued. Usually the order was already re-offered at the 30 s mark; the rider simply sees it's gone.

**How do location writes scale?** A ping never touches Postgres. It is **one Redis round trip**: a Lua script doing `GEOADD` + `ZADD` last-seen (server clock) + `HSET` position/speed + `SMEMBERS` active orders, which also rejects out-of-order pings (client timestamps are compared only with each other, so a phone with a slow clock still works). Then it does one pipelined `HGETALL` and a `PUBLISH` per active order (0–2). GEOADD is O(log N). One Redis core does ~100k ops/s, so 5,000 riders × 1 ping/5 s ≈ 1,000 pings/s ≈ 5k ops/s, about 5% of a core. Positions reach Postgres via a **batched flush**: one `INSERT … SELECT unnest(…) ON CONFLICT` every 10 s, into a separate `rider_positions` table so it never contends with dispatch's row locks. Next steps for scale: shard Redis keys by city/zone, put the API behind a load balancer (the pub/sub gateway is already multi-instance), and run `ROLE=api` and `ROLE=worker` separately.

**Offline detection:** the sweeper reads `ZRANGEBYSCORE riders:seen -inf now-60s`. An atomic Lua check-and-`ZREM` is the claim (a ping that lands at the same moment wins). It removes the rider from GEO, expires their pending offers immediately with reason `RIDER_OFFLINE`, and re-dispatches those orders. Dispatch also filters stale riders inline, so a silent rider is never offered anything even before the sweeper runs.

## AI support (`POST /api/support/ask`)

* Gemini (`gemini-3.5-flash-lite`, then `gemini-helium` and `gemini-3.1-flash-lite` if it is busy; Interactions API with `store: false`) when `GEMINI_API_KEY` is set, else Claude (`claude-opus-5-5`, low effort, SDK tool runner) when `ANTHROPIC_API_KEY` is set. Both use the same tools: `get_order`, `get_rider_eta`, `get_order_timeline`, `classify_delay`, `list_my_orders`. **Authorization is bound from the JWT inside the tools**; the model's arguments can't reach another customer's order.
* The system prompt allows only facts returned by tools. A **guardrail** scans the answer for status claims the order hasn't reached (e.g. "delivered" while `PICKED_UP`) or answers made without a tool call, and falls back to the deterministic answer when it finds one.
* With no API key (or on a refusal, error, rate limit or 25 s Gemini timeout), the same tools drive a deterministic template responder. The endpoint always answers from real data, and tests cover both paths (LLM replies are faked).
* Response: `{answer, order_id, status, intent, eta, delay, mode: "llm"|"deterministic", grounding: {tool_calls}}`.
* **Delay classification for ops** (`GET /api/admin/delays`, `GET /api/orders/:id/delay`) is deterministic: each life stage has an expected duration, and the largest overrun is the primary reason. Codes: `AWAITING_PAYMENT`, `RESTAURANT_SLOW_TO_ACCEPT`, `KITCHEN_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_OFFERS_TIMING_OUT`, `RIDER_DECLINED`, `RIDER_SLOW_TO_PICKUP`, `RIDER_SLOW_IN_TRANSIT`, `RIDER_OFFLINE`. An ops dashboard needs the same input to always give the same label.

## Bonus features

* **Batching:** a rider already holding an un-picked order from the same pickup (≤ 300 m) whose drop-off is within 2.5 km of the new one gets a 1.5 km distance bonus. They're offered the second order ahead of a slightly nearer idle rider. Offers carry `batched: true`. Tested.
* **Surge-aware:** at order creation, demand (open unassigned orders within 3 km) ÷ supply (online riders within 3 km) sets a `surge_multiplier` (1.0–2.0, in 0.25 steps) on the delivery fee. At ≥ 1.5 dispatch searches 1.5× beyond the normal maximum radius (10 → 15 km) and doubles the batching bonus, so fewer riders cover more orders.
* **Rate limiting:** Redis fixed window per principal (falling back to IP) and route class: API 1200/min, location 600/min, support 30/min, auth 60/min, plus 10 login attempts/min per account. Exceeding a limit returns `429 RATE_LIMITED` (route limits add `Retry-After`). Webhooks, SSE and eval hooks are exempt.

## Results

Simulator (`npm run simulate`, real HTTP against a running server). Riders move, ping every 2 s, poll offers, deliberately **ignore 8%** of offers (forcing the 30 s timeout path) and **reject 5%**, and **double-tap accept** concurrently. 10% of orders are retried with the same idempotency key, and 10% of webhooks are replayed.

```
ORDERS=300 RIDERS=100 ORDER_WINDOW_S=120 → PASS
placed 300 · paid 300 · delivered 300 · 55k requests · 17.5k pings · 0 × 5xx
offers 357 (40 expired, 17 rejected) · client-observed double assignments: 0 · most orders held by one rider: 2
server invariants: multiple_accepted 0 · multiple_pending 0 · rider_mismatch 0 · over_capacity 0 · counter_drift 0
READY → first offer: p50 0.005 s, p95 2.1 s
READY → assigned:    p50 2.5 s,   p95 32.8 s   (includes simulated reaction time of 0.2–3 s; an ignored offer costs its full 30 s)
```

Contract check (`npm run contract`, black-box over HTTP with production timeouts): **33/33 pass**, including the real 30 s offer timeout. A rider that stops pinging shows `online: true` at 55 s and `false` at 64 s.

### Live site

Run against https://tomato-dispatch-pzmo.onrender.com on Render's free plan (0.1 CPU each for the app and Postgres):

* **Contract check:** 33/33, including the real 30 s offer timeout.
* **Load:** 300 orders in 2 minutes with 100 riders, `PING_MS=5000`: 0 double assignments, no rider above capacity 2, 0 × 5xx in 33k requests. READY → assigned: p50 10.8 s, p95 42.5 s (2.5 s and 32.8 s locally; the difference is mostly the smaller CPU and network distance).
* **Also checked live:** every illegal transition, cancellation rules, 20 concurrent same-key creates, tampered and parallel-replayed webhooks, capacity, offline after 60 s, batching, surge radius, support rate limit, and an ETA that shrinks as the rider moves.
* Support currently runs in `deterministic` mode there (no LLM key set).

Tests (`npm test`, 66 tests against real Postgres + Redis with 2 s offers and 3 s offline window): auth/roles/errors, every illegal transition, 20 concurrent same-key orders → 1 order, forged/tampered/stale/future/duplicate webhooks, nearest-rider choice, timeout → next rider, late accept, reject → next rider, capacity 1 with 3 orders, offline rider, batching, 15 concurrent accepts of one offer, the 120-order/40-rider race, SSE events with a shrinking ETA, grounded support answers, the guardrail catching a hallucinated "delivered", free riders found when the nearest 50 are busy, surge radius, menu pricing, login limits, recovery after losing every Postgres connection, and prompt shutdown with a tracker connected.

## Deployment

* **Render:** New → Blueprint → this repo. Uses the `render.yaml` blueprint (web service from the Dockerfile, Postgres, Key Value/Redis). It sets `EVAL_HOOKS_ENABLED=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, and generates `JWT_SECRET` and `ADMIN_PASSWORD`. Add `GEMINI_API_KEY` (free tier) or `ANTHROPIC_API_KEY` to enable the LLM path. All three services use Render's free plans: the app sleeps after 15 idle minutes (which also pauses dispatch), so have an uptime monitor open `/health` every 5 minutes, and free Postgres expires after 30 days. Then run `BASE_URL=https://tomato-dispatch-pzmo.onrender.com npm run contract` against it, and turn `EVAL_HOOKS_ENABLED` off once grading is over.
* **Anywhere else:** the Docker image + `DATABASE_URL` + `REDIS_URL`. Scale out with `ROLE=api` (stateless, many) and `ROLE=worker` (jobs + sweeper; jobs are claimed with SKIP LOCKED and the sweeper elects a leader with an advisory lock, so several are safe).
* CI: `.github/workflows/ci.yml` runs typecheck and tests against Postgres + Redis service containers.

### Configuration

| Env | Default | |
|---|---|---|
| `DATABASE_URL` / `REDIS_URL` | localhost | |
| `JWT_SECRET` | dev value | **required** when `NODE_ENV=production` (the server refuses to start without it) |
| `TRUST_PROXY_HOPS` | 0 | reverse proxies in front of the app; `X-Forwarded-For` is ignored at 0 |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | |
| `EVAL_HOOKS_ENABLED` | `false` | enables `/api/eval/*` |
| `ROLE` | `all` | `api` / `worker` to split processes |
| `OFFER_TTL_SECONDS` | 30 | |
| `RIDER_OFFLINE_SECONDS` | 60 | |
| `DISPATCH_RADII_KM` | `3,6,10` | search rings |
| `DISPATCH_CANDIDATES` | 50 | nearest riders tried first; widens 4× while all are busy |
| `SURGE_THRESHOLD`, `SURGE_RADIUS_FACTOR`, `SURGE_BATCH_FACTOR` | 1.5, 1.5, 2 | surge-aware assignment |
| `RATE_LIMIT_LOGIN_PER_MIN` | 10 | login attempts per account |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` | unset | LLM support path; Gemini is used if both are set |
| `SUPPORT_MODEL` | depends on the provider | one Claude model, or a comma-separated list of Gemini models tried in order |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | | seeds an admin login; the only way to get an admin token |
| `RATE_LIMIT_ENABLED` | `true` | |
| `AUTO_ACCEPT_ON_PAYMENT` | `true` | payment moves PLACED → ACCEPTED |
| `WEBHOOK_DUPLICATE_STATUS` | `409` | status for a replayed event id |

## Trade-offs and next steps

* **Sequential offers** (one rider at a time, 30 s each), as the brief asks. Broadcasting to the top N would cut assignment time, but rider UX gets worse.
* **ETA** uses straight-line distance × road factor; a routing engine (OSRM/Valhalla) would plug into `travelSeconds()`.
* **Postgres job queue** instead of BullMQ: one less moving part, and transactional enqueue removes the lost-job window. At ~10 jobs/s it's nowhere near its limits; beyond a few thousand/s, move to a dedicated broker with an outbox.
* **A rider who goes silent after accepting** keeps the order: tracking and ops show `RIDER_OFFLINE`, and an admin can cancel it. Automatic reassignment before pickup is the next step.
* **Refunds** are only flagged (`REFUND_PENDING`); the mock provider has no refund API.
