# Architecture

Food delivery dispatch for one city, 50,000 orders a day. One Node.js service, PostgreSQL for the truth, Redis for speed.

## Diagram

```mermaid
flowchart LR
  C[Customer] -->|create, track| API
  R[Restaurant] -->|accept, ready| API
  P[Payment provider] -->|signed webhook| API
  D[Rider] -->|location, accept| API
  subgraph One deployable
    API[Fastify API]
    W[Dispatch worker]
    S[SSE streams]
  end
  API -->|orders, payments, offers| PG[(PostgreSQL)]
  API -->|positions| RD[(Redis)]
  API -->|order is READY| Q[[BullMQ queue]]
  Q --> W
  W -->|nearest riders| RD
  W -->|offer, in one transaction| PG
  W -->|every 0.4 s: expired offers, waiting orders| PG
  RD -->|pub/sub| S
  S --> C
```

`RUN_MODE=api` and `RUN_MODE=worker` split it into two processes without a code change.

## One order, start to end

```mermaid
sequenceDiagram
  participant C as Customer
  participant A as API
  participant DB as PostgreSQL
  participant W as Worker
  participant R as Rider
  C->>A: POST /api/orders (Idempotency-Key)
  A->>DB: order PLACED, payment pending
  Note over A: signed webhook: payment succeeded
  Note over A: restaurant: ACCEPTED, then READY
  A->>W: queue the order
  W->>W: nearest free riders from Redis
  W->>DB: reserve a slot and insert the offer
  R->>A: accept within 30 s
  A->>DB: offer accepted, rider assigned
  A-->>C: live events: status, location, ETA
  R->>A: PICKED_UP, DELIVERED
```

## Data model

```mermaid
erDiagram
  users ||--o| customers : is
  users ||--o| restaurants : is
  users ||--o| riders : is
  restaurants ||--o{ menu_items : sells
  customers ||--o{ orders : places
  restaurants ||--o{ orders : cooks
  orders ||--|| payments : "paid by"
  orders ||--o| deliveries : "carried as"
  orders ||--o{ order_events : history
  orders ||--o{ ledger_entries : money
  orders ||--o{ payment_events : "webhook events"
  deliveries ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ dispatch_decisions : "explained by"
```

The delivery address is on the order. The customer and the assigned rider see it, the restaurant does not. The public test logins never get the address of a real customer.

Order, payment and delivery are three records because they change at different times. A rider can be replaced while the order stays READY.

| Rule | Where the database enforces it |
|---|---|
| One rider per order | Unique index `one_offer_per_order` on open and accepted offers |
| Never over capacity | `CHECK (active_orders + open_offers <= capacity)` on `riders` |
| One webhook event counts once | Primary key `payment_events.event_id` |
| One order per idempotency key | Primary key `(user_id, key)` on `idempotency_keys` |
| An assigned delivery has a rider | `CHECK` on `deliveries` |

Money is a whole number of paise. Redis holds the last position of each rider, the last-seen time, the queue and the rate limits. All of it can be rebuilt.

## How double assignment is prevented

PostgreSQL decides. The queue and Redis only suggest.

1. **Reserve.** `UPDATE riders SET open_offers = open_offers + 1 WHERE active_orders + open_offers < capacity`. Zero rows updated means the rider is full, so the next one is tried.
2. **Offer.** The unique index allows one open or accepted offer per order.
3. **Lock.** Offer, accept, expire, cancel and manual assignment take row locks in one order: orders, deliveries, offers, riders. The same order everywhere means no deadlock.

Example: 12 orders want one rider with capacity 2. Two get an offer. Ten see zero rows and try the next rider.

An offer uses a slot before it is accepted. So an accept only moves the number from `open_offers` to `active_orders`, and the sum cannot grow.

## What happens when a rider accepts after the timeout

They get `409 offer_expired` and the order goes to the next rider.

- The check uses the database clock, read after the row lock is held. Accept and expiry at the same moment cannot both win.
- Even if the sweeper is late, an accept after 30 seconds is refused.
- An accept that was in time but lost its response can be sent again and returns 200.
- Deadlines are rows in PostgreSQL, not timers in memory. A restart loses none.

## How location writes scale

`writes per second = riders / ping interval`. Example: 3,000 riders / 5 s = 600 per second.

- A ping is one atomic Redis script and does not write to PostgreSQL. It drops a ping older than the stored one, overwrites the position, and publishes it.
- Storage does not grow with time: one position per rider.
- Next step for more cities: one Redis per city, because a search never crosses cities.

A rider silent for 60 seconds is filtered out of every search at once, and a sweeper removes them.

## How a rider is chosen

`score = distance in metres - 500 if it fits a batch + 1500 / surge if busy elsewhere`. The lowest score is asked first.

- **Batch:** same pickup place, and no earlier customer waits more than 8 minutes longer.
- **Surge:** `1 + (waiting orders / free slots - 1) x 0.25`, between 1 and 2. It adds a rider bonus and starts with a wider search.
- **Radius:** 3, 5, then 8 km. Riders who ignored the offer are asked again only after the widest search found nobody new.
- **Explained:** each offer is saved with its candidates and the reason each was passed over, in the same transaction. `GET /api/orders/:id/dispatch` returns it. The customer of the order may read it too, with the other riders' ids removed.

## What if a whole rush were planned together?

The brief asks for the nearest free rider, so live dispatch does that. `src/dispatch/planner.ts` measures the alternative on made-up places in a 4 x 4 km city: the Hungarian method finds the pairs with the smallest total distance. Averages of the same 50 rushes, each rider taking one order:

| Orders at once, riders | Nearest rider, one by one | Whole rush together | Less driving |
|---|---|---|---|
| 4, 16 | 588 m | 576 m | 2% |
| 12, 16 | 818 m | 723 m | 12% |
| 16, 16 | 1,048 m | 865 m | 17% |
| 30, 30 | 866 m | 677 m | 22% |

So planning together is worth it only when riders are short. Its price: the first order has to wait for the others, and a customer may not get the nearest rider. A next version would switch it on only in busy hours, with a short collecting time.

## Trade-offs

| Choice | Gained | Given up |
|---|---|---|
| Database constraints, not a Redis lock | Still correct if the queue sends a job twice or a worker dies | Two rows are locked for each offer |
| Best rider for each order | An answer in under a second, easy to explain | Not the best match across the whole city |
| Offer to one rider at a time | No race between riders, no wasted taps | A rider who ignores it costs 30 seconds |
| Server-Sent Events, not WebSocket | Plain HTTP, simple reconnect | One direction only, which tracking needs |
| Straight line x 1.3 | No map provider, no cost, no outage | ETA ignores real roads and traffic |
| Latest position only | Small and fast | No stored trail |
| Street pictures straight from OpenStreetMap | No map library, no key, no cost | Their server sees which area is viewed, and gives no promise to stay up. `MAP_TILES` switches it |
| The simulated city shows one real neighbourhood, but its coordinates on the server are shifted to an empty place, new for each visitor | Two visitors never share riders, and both see real streets | The place on the picture is not the place in the database. Only distances are the same |
| The live city page runs a small real city for each guest (8 riders) | People see dispatch work before they click | Each guest costs about 9 calls a second. It stops after 5 minutes and when scrolled away or hidden |
| One deployable | One thing to run | API and worker share a CPU until split |
| 12-hour tokens | No database read per request | Cannot be revoked early |
| Support answers checked by code | A wrong status is not shown | Some good answers are replaced by a template |

## When something is down

| Down | What happens |
|---|---|
| Rider's phone | No new offers after 60 s. An open offer moves on after 30 s |
| Payment provider | The order stays PLACED and is cancelled after 15 minutes. A late payment is refunded |
| Redis | Orders and payments still commit. Dispatch and tracking pause and continue from PostgreSQL |
| PostgreSQL | Requests fail, `/readyz` fails, nothing is half saved |
| One database connection, in the middle of a transaction | PostgreSQL undoes the transaction. The request fails, or the sweeper tries the order again within 0.4 s |
| The whole server, killed without warning | Same as above for all open transactions. After the restart the sweeper finds every waiting order in PostgreSQL |
| Worker | The sweeper finds waiting orders and expired offers again |
| Street map | The pins, the line and the rider still show, without streets. The live city draws the roads itself |
| Claude API | Support answers from a template with the same data |

## Measured

The test from the brief, on one laptop with everything in Docker: 100 riders with capacity 2, 300 orders in 2 minutes, 3% of offers ignored on purpose.

| | |
|---|---|
| Assigned and delivered | 300 of 300 |
| Orders with two riders | 0 |
| Riders over capacity | 0 |
| Ready to accepted | median 0.6 s, 95% within 1.1 s, longest 60.9 s (two ignored offers) |
| API calls | 33,195 in 178 s |

The same test while the whole server is killed (SIGKILL) after 30, 65 and 100 seconds. It was back after 1.9 to 2.7 seconds each time, and the simulated phones kept trying:

| | |
|---|---|
| Assigned and delivered | 300 of 300 |
| Orders with two riders, riders over capacity, payments counted twice | 0, 0, 0 |
| Ready to accepted | median 0.5 s, 95% within 1 s, longest 31.2 s |

Repeat it with `npm run crash-test`. The first test: `npm run simulate -- --contest`, or press the button on the `/#/judges` page.

The sizing, roles and full call list are in [docs/BLUEPRINT.md](docs/BLUEPRINT.md).
