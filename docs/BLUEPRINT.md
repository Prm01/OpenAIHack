# Tomato Live blueprint

Food delivery, one city, restaurants hold the stock. One Node.js service, PostgreSQL for the truth, Redis for speed.

## Size

| Number | Working | Result |
|---|---|---|
| Orders per day | given | 50,000 |
| Orders at peak | 15% of the day in the busiest hour (assumed) | 7,500 per hour, about 2 per second |
| Active riders at peak | 7,500 orders / 2.5 per rider per hour (assumed) | 3,000 |
| Location pings | 3,000 riders / 5 s | 600 per second |

600 small writes per second suits one Redis. It would be wasteful in PostgreSQL, so pings never go there.

## Roles

| Role | May do |
|---|---|
| customer | Create an order, see and track own orders, cancel while PLACED, ask support |
| restaurant | Accept after payment, mark READY, cancel before READY |
| rider | Send own location, answer own offers, pick up and deliver assigned orders |
| admin | See everything, create accounts, assign a rider by hand, cancel before pickup, view ops reports. Also acts as support |
| system | Expire unpaid or unanswered orders, expire offers, dispatch, close orders that old tests left behind |

## Records

Order, delivery and payment are separate, because they change at different times.

| Record | Holds |
|---|---|
| orders | Items, total, status, version, times |
| deliveries | Rider, dispatch state, next retry time |
| payments, payment_events | Payment state; one row per webhook event id |
| offers | Which rider was asked, when, and the answer |
| ledger_entries | Money movements that always add up to zero |
| order_events | Append-only history |
| dispatch_decisions | Who was considered for each offer, and why |
| Redis `riders:*` | Latest position and last-seen time |

## States

- Order: `src/orders/order.statechart.json`
- Delivery: `src/dispatch/delivery.statechart.json`

Order: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. CANCELLED is reachable before pickup only.

## API

Full reference with examples: `/docs`.

| Call | Who | Safe to repeat? |
|---|---|---|
| `POST /api/orders` | customer | Yes, needs `Idempotency-Key` |
| `GET /api/orders/:id`, `GET /api/orders/:id/track` | anyone on the order | Yes |
| `POST /api/orders/:id/status` | depends on the status | A repeat gets 409 with `current_status` |
| `POST /api/payments/webhook` | provider, signed | Yes, by event id |
| `POST /api/riders/:id/location` | that rider | Yes, older pings are dropped |
| `POST /api/riders/:id/offline` | that rider | Yes |
| `GET /api/riders/:id/offers` | that rider | Yes |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | Yes |
| `POST /api/riders/:id/orders/:orderId/release` | that rider, admin | A repeat gets 404 or 409 |
| `POST /api/admin/orders/:id/assign` | admin | A repeat gets 409 |
| `POST /api/support/ask` | anyone on the order | Yes |
| `POST /api/orders/:id/test-payment` | customer, only with `EVAL_MODE` | Yes, one event per order |
| `GET /api/orders/:id/dispatch` | restaurant, admin | Yes |
| `POST /api/eval/load-test` | anyone, only with `EVAL_MODE` | One runs at a time |
| `GET /api/ops/overview`, `GET /api/ops/delays`, `GET /api/ops/riders` | admin | Yes |

Errors are RFC 9457 `application/problem+json` with a stable `code`. Another person's order gives 404, so ids cannot be probed.

## Approach and limits

| Part | Approach | Limit |
|---|---|---|
| Manual assignment | Ops picks a rider; same capacity and one-rider rules | Ops may pick an offline rider on purpose |
| Dispatch | Queue worker picks a rider; database constraints decide | Greedy per order, not a city-wide optimum |
| Location | Redis GEO plus last-seen set, one atomic script per ping | Straight-line distance × 1.3, not real roads |
| Tracking | SSE, full snapshot on connect, then changes | Position updates can be skipped; status changes cannot |
| Payments | Signed webhook, unique event id, amount check | Mock provider; refunds complete at once |
| AI support | Claude calls read-only tools; code checks the answer | Falls back to a fixed template |

## When something is down

| Down | What happens |
|---|---|
| Rider app | Pressing Go offline works at once. A silent app counts as offline after 60 s, gets no new offers. Open offer expires in 30 s and moves on |
| Payment provider | Order stays PLACED, cancelled after 15 min. A late payment is refunded |
| Redis | Orders and payments still commit. Dispatch and tracking pause, then resume from PostgreSQL |
| PostgreSQL | API returns errors, `/readyz` fails. Nothing is half-saved |
| Map provider | None is used: distance is a straight line × 1.3. If one is added, keep this as the fallback |
| Dispatch finds nobody | Search widens to 8 km and retries every 2 s. After 5 min ops sees it as stuck and assigns by hand |
| Claude API | Support answers from templates using the same data |
| Worker crash | Due deliveries and expired offers are found again by the sweeper |

## Build order

States → API and roles → payments → manual assignment → automatic dispatch → tracking → AI support → simulator.
