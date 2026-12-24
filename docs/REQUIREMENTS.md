# Requirements checklist

Every line of the brief → where it is implemented → how it is verified.
`T:` = automated test (`npm test`), `C:` = black-box contract check (`npm run contract`), `S:` = simulator (`npm run simulate`).

## Architecture

| Requirement | Implementation | Verified |
|---|---|---|
| Order API | `src/modules/orders` | T: `orders.test.ts`, C |
| Async dispatch worker driven by a queue, never inside the HTTP request | READY inserts a `dispatch` job in the same transaction (`orders/service.ts`); `jobs/queue.ts` worker runs `dispatch/service.ts` | T: `dispatch.test.ts`, S |
| Rider location ingestion (pings every 5 s) | `riders/location.ts` + Lua in `infra/redis.ts` | T: `tracking.test.ts`, S (17.5k pings) |
| Realtime gateway (SSE) documented | `tracking/sse.ts`, `tracking/bus.ts`; README "Live tracking" | T: `tracking.test.ts`, C |
| One deployable, clear modules | `ROLE=all\|api\|worker`, `src/modules/*` | — |

## Required contract

| Endpoint | Verified |
|---|---|
| `POST /api/orders` with `Idempotency-Key` | T, C |
| `POST /api/orders/:id/status` | T, C |
| `POST /api/riders/:id/location` | T, C |
| `POST /api/riders/:id/offers/:offerId/accept` | T, C |
| `GET /api/orders/:id` (includes `id`, `status`, `total`) | T, C |
| `GET /api/orders/:id/track` (SSE) | T, C |
| OpenAPI docs at `/docs` | T, C |
| `POST /api/eval/actors` → `{riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}`, enabled by `EVAL_HOOKS_ENABLED` | T, C |
| `GET /api/riders/:id/offers` → `{offers:[{offer_id, order_id}]}` | T, C |
| `POST /api/payments/webhook`, `X-Signature: t=…,v1=…` HMAC-SHA256 over `"<t>.<raw body>"`, secret `whsec_aiopen_r2_test` | T, C |

## Mandatory

| | Requirement | Implementation | Verified |
|---|---|---|---|
| M1 | JWT auth, roles customer/restaurant/rider/admin | `lib/auth.ts`, ownership checks in every module | T: `api.test.ts` (401/403/404), C |
| M1 | Input validation | zod on every route, `lib/validate.ts`; items priced from the menu | T, C |
| M1 | One consistent error format | `{error:{code,message,details},request_id}` in `app.ts` | T (asserted on every error test), C |
| M2 | Only legal transitions | `TRANSITIONS` table under row lock, `orders/service.ts` | T: every illegal move from every state, C |
| M2 | Cancellation rules | customer PLACED/ACCEPTED, restaurant until pickup, admin until delivered; releases offers and slots | T: `orders.test.ts` |
| M2 | Idempotent order creation | `UNIQUE(customer_id, idempotency_key)` + `ON CONFLICT`; different body → 422 | T: 20 concurrent same-key → 1 order, C, S |
| M3 | Efficient high-frequency pings | Redis GEO + ZSET + hash, one Lua round trip, zero Postgres per ping, batched flush | T, S |
| M3 | Nearest-rider queries | `GEOSEARCH … ASC COUNT` | T: nearest rider chosen |
| M3 | Silent 60 s → offline | sweeper + atomic claim; dispatch also filters inline | T (3 s in tests); live: online at 55 s, offline at 64 s |
| M4 | READY → nearest available rider within a radius | rings 3/6/10 km, capacity-aware; looks past the nearest 50 riders when they are all busy | T, C (offer in ~200 ms) |
| M4 | Accept within 30 s or move to the next rider | `expire_offer` job at `expires_at` + sweeper safety net | T (2 s), C (real 30 s) |
| M4 | Never two riders for one order | order row lock, `rider_id IS NULL` guard, partial unique index on ACCEPTED offers | T: 15 concurrent accepts; 120 orders × 40 riders race; C; S: 300 orders, 0 doubles |
| M4 | Never more than capacity | atomic slot reservation + `CHECK (active+reserved <= capacity)` | T: capacity-1 test, race test; S; `/api/admin/invariants` |
| M5 | Customers subscribe and get rider location + status in real time | SSE `snapshot/status/location/eta`; the snapshot is read after subscribing, so no update is missed | T, C |
| M5 | ETA that updates | recomputed per ping by phase with EWMA speed | T: ETA shrinks as the rider approaches; C |
| M6 | Verify signature | HMAC over raw bytes, `timingSafeEqual` | T: forged, tampered, malformed; C |
| M6 | Replay protection | 300 s timestamp window + event-id dedupe → 409 | T, C, S |
| M6 | Idempotent processing | event-id PK inserted in the same transaction as the order update | T: 5 parallel replays → 1 effect |
| M6 | Only accept the order after payment succeeds | payment moves PLACED → ACCEPTED; manual accept before payment → 409 `PAYMENT_REQUIRED` | T, C |
| M7 | `POST /api/support/ask` for "where is my order?" / "why is it late?" | Gemini or Claude with tools in `support/` | T: every order stage, C |
| M7 | Grounded through tool calls, never inventing a status | tools bound to the JWT; guardrail; deterministic fallback; answers about the order named in the question | T: hallucinated "delivered" is caught (faked LLM replies; a real model needs `GEMINI_API_KEY` or `ANTHROPIC_API_KEY`) |
| M7 | Classify delay reasons for ops | `support/delay.ts`, `GET /api/admin/delays` | T: unit tests + NO_RIDER_AVAILABLE end to end |

## Good to have and bonus

| | Implementation | Verified |
|---|---|---|
| G1 Integration tests for dispatch races | `test/dispatch.test.ts` "dispatch under concurrency" | T |
| G2 Simulator: 200 orders, 100 moving riders | `scripts/simulate.ts` (defaults 200/100) | S: also run at 300/100 in 2 min → PASS |
| Bonus: batching | distance bonus for a rider carrying a same-pickup order | T |
| Bonus: surge-aware assignment | demand/supply multiplier on fee; 1.5× search radius and 2× batching bonus under surge | T |
| Bonus: rate limiting | Redis fixed window per principal, 429 + `Retry-After`; 10 login attempts/min per account | T (login limit), manual check (route limits) |

## Engineering

| | |
|---|---|
| Tests | 65 integration/unit tests on real Postgres + Redis; CI workflow |
| Deployment | Dockerfile, docker-compose, `render.yaml`; live at https://tomato-dispatch-pzmo.onrender.com (contract check 33/33) |
| Resilience | survives losing Postgres connections, drains with SSE streams open, `/health` returns 503 when a store is down |
| Docs | README, `docs/PLAN.md`, this file, OpenAPI at `/docs` |
| Repo | public: https://github.com/shivam250812/tomato |

## Evaluation checklist

| Area | Points | Evidence |
|---|---|---|
| API design and auth | 10 | M1 rows; `/docs` |
| State machine and idempotency | 15 | M2 rows |
| Location store | 10 | M3 rows |
| Dispatch under concurrency | 20 | M4 rows; 300 orders / 100 riders in 2 min: 0 double assignments, 0 over capacity, 0 server errors, both locally and on the live site |
| Realtime tracking and ETA | 15 | M5 rows |
| Payment webhook | 10 | M6 rows: forged, tampered, stale and replayed events are all rejected |
| AI support | 10 | M7 rows |
| Engineering | 10 | 65 tests, CI, Docker, docs, live deployment |
| Bonus | +30 | batching, surge-aware assignment, rate limiting; all three checked on the live site |

Walkthrough questions (double assignment, late accept, scaling location writes) are answered in the README under "Walkthrough answers".
