# Tomato Live

Order dispatch and live tracking backend for food delivery in one city. When food is ready, the nearest free rider gets an offer. One order never goes to two riders, no rider goes over capacity, and the customer watches the rider move with an ETA.

![The live city: kitchens, riders and customers on a map](public/img/live.webp)

**Stack:** Node.js 22, TypeScript, Fastify, PostgreSQL 14, Redis 7, BullMQ, Claude for support answers. The web app is plain JavaScript with no build step.

**Live site:** https://tomato-live-b32v.onrender.com

**Design, data model and trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)

## See it in 3 minutes

| Open | What you see |
|---|---|
| `/` | **The food website.** Search a dish, sign up, pay with the test button and follow the rider on a street map |
| `/#/how-it-works` | What Tomato Live is, who uses it, and a short film with a spoken explanation: one order, then the hard tests (`public/video/tour.mp4`) |
| `/#/partner` | Log in for restaurants, riders and operations |
| `/#/account` | A customer's orders, name and saved delivery place |
| `/#/judges` | **Every point of the brief,** each with a button that proves it. On top the big test: 100 riders, 300 orders, 2 minutes. Below it, **crash the server while it works.** Also one-tap logins for all four roles |
| `/#/live` | A running city on a map, why each rider was chosen, and buttons to break it |
| `/docs` | Every endpoint |

## Test logins

They work when `EVAL_MODE=true` and `SAMPLE_CITY` is set. The password is the same for all: `tomato-demo-2026`

| Role | Email |
|---|---|
| Customer | `demo-customer@tomato.test` |
| Restaurant | `demo-kitchen@tomato.test` |
| Rider | `demo-rider@tomato.test` |
| Ops (admin) | `demo-ops@tomato.test` |

They are public on purpose. The ops login sees everything but changes only sample orders. Do not type real personal details.

## Setup

Needs Node.js 22 and Docker.

```bash
npm install
cp .env.example .env      # then set JWT_SECRET, 32 characters or more
npm run infra:up          # PostgreSQL on 55432, Redis on 56379
npm run dev               # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm test` | 124 tests against real PostgreSQL and Redis, in their own database |
| `npm run simulate -- --contest` | 300 orders and 100 moving riders in 2 minutes, through the public API |
| `npm run simulate -- --contest --url https://your-app` | The same against a deployment |
| `npm run crash-test` | The 300-order test on a fresh database, while the whole server is killed three times. `-- --quick` takes a minute |
| `npm run demo` | One slow order, with a link to watch it |
| `docker compose --profile app up --build` | Everything in containers |

### Environment

All of them are in [.env.example](.env.example). No real secret is in this repository.

| Variable | Meaning |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Where PostgreSQL and Redis are |
| `JWT_SECRET` | Signs login tokens, 32 characters or more |
| `PAYMENT_WEBHOOK_SECRET` | The brief gives the test value `whsec_aiopen_r2_test` |
| `EVAL_MODE` | Turns on the test hooks and the test Pay button |
| `SAMPLE_CITY` | A point such as `12.97,77.59`. Adds 8 restaurants and the test logins |
| `MAP_TILES` | Optional. Another street map server. Empty turns the streets off |
| `TRUST_PROXY` | `true` only behind a proxy |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Optional first admin |
| `ANTHROPIC_API_KEY`, `SUPPORT_MODEL` | Optional. Without a key, support answers come from templates |

`EVAL_MODE` gives out tokens without a login. Turn it off before real customers use the app.

## Feature status

| Asked for | Status | Code | See it work |
|---|---|---|---|
| Login, 4 roles, validation, one error format | Done | `src/auth`, `src/lib` | Judges: "Strangers cannot see your order" |
| Order states, idempotent create | Done | `src/orders` | Judges: "The same order sent 10 times makes 1 order" |
| Rider locations, offline after 60 s silent | Done | `src/locations` | Judges: "Silent for 60 seconds" |
| Dispatch, 30 s to accept, no double assignment, never over capacity | Done | `src/dispatch` | Judges: the 300-order test |
| Live tracking with ETA | Done | `src/tracking` | Live city, or order as the customer |
| Signed payment webhook, accept only after payment | Done | `src/payments` | Judges: "A forged payment is refused" |
| AI support through tool calls, delay reasons for ops | Done. Claude writes the answers when a key is set. Tested with a stand-in model, not yet with a real key | `src/support` | Ask about an order; Ops: "Why orders were late" |
| Integration tests for dispatch races | Done | `test/dispatch.test.ts` | `npm test` |
| Simulator, 200 orders and 100 moving riders | Done | `src/evalhooks/simulation.ts` | `npm run simulate` |
| Bonus: 2 orders on one route | Done | `src/dispatch/ranking.ts` | Judges: "Two orders, one trip" |
| Bonus: surge-aware assignment | Done | `src/dispatch/surge.ts` | Judges: "Riders earn more when it is busy" |
| Bonus: rate limiting | Done | `src/lib/rate-limit.ts` | Judges: "Password guessing is stopped" |

**Added on top**

| Extra | Where |
|---|---|
| **Crash test.** Cuts the database connection just before a commit, on one test order, and shows what is left: nothing half done, then one clean retry | `/#/judges`, `src/evalhooks/crash.ts` |
| **Auditor.** Counts all orders again from the raw records, in one statement, and trusts no counter. Runs on request and every 5 minutes, and logs an error if a rule is broken | `/#/judges`, `GET /api/audit`, `src/ops/auditor.ts` |
| **Planner.** Compares the nearest rider with one plan for a whole rush (Hungarian method). A calculation next to the live system, which keeps the rule of the brief | `/#/judges`, `src/dispatch/planner.ts` |
| Why this rider? Every choice is saved with its reasons. A customer sees it too, without the other riders' ids | Order tracking, Live city, Ops, `GET /api/orders/:id/dispatch` |
| The contest test as a button, checked twice: from outside and in PostgreSQL | `/#/judges` |
| A shop that works like a real one: guests browse, the basket survives a reload, the address goes to the rider | `/` |
| Street map for the address and the ride. Pictures from OpenStreetMap, 100 lines of own code, no map library | `public/js/streets.js` |
| Boxes above the riders on the live map say why one was chosen and why the others were not, read from the stored decision | `public/js/why.js`, `city-map.js` |
| A live city at `/#/live`. Riders and customers are simulated, every order is a real API call | `public/js/city-map.js`, `sim.js` |
| Its riders follow real roads, by the shortest way. Road data © OpenStreetMap contributors, ODbL | `public/js/roads.js`, `public/data/streets.json`, made by `scripts/streets.mjs` |
| Screens for customer, kitchen, rider and ops, light and dark, phone and desktop | `/` |
| Pass on an offer, give an order back, go offline at once | Rider screen |
| Assign by hand, stuck orders, full timeline | Ops screen |
| Refunds and a ledger that always adds up to zero | `src/payments/ledger.ts` |

## The endpoints from the brief

`POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, `GET /api/orders/:id/track`, `POST /api/riders/:id/location`, `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/payments/webhook`, and the test hooks `POST /api/eval/actors` and `GET /api/riders/:id/offers`.

**Order rules:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

| Change | Who |
|---|---|
| ACCEPTED | Restaurant, after payment succeeds |
| READY | Restaurant |
| PICKED_UP, DELIVERED | The assigned rider |
| CANCELLED | Customer while PLACED, restaurant before READY, admin before pickup |

Anything else gets `409 invalid_transition` with the allowed next states. The rules are in [order.statechart.json](src/orders/order.statechart.json), which the code reads.

**Tracking** is Server-Sent Events: `snapshot`, `status`, `location`, `eta`, `end`. Send the token as a Bearer header, or as `?token=` because browser `EventSource` cannot send headers. A reconnect starts with a full snapshot.

**Payments:** the signature is an HMAC over the raw bytes.

| Case | Result |
|---|---|
| Forged, unsigned, or older than 5 minutes | 401, nothing changes |
| Same event id again | 200 with `duplicate: true`, nothing changes |
| Amount differs from the total | 422 |
| Order already cancelled or already paid | Taken in and refunded |

`total` and `amount` are whole paise: 25800 is ₹258.

**AI support:** `POST /api/support/ask` with `{"order_id", "question"}`. Claude calls `get_order_status` and `get_delay_report`, both limited to the caller's own order. Code then compares the answer with a fresh read. If the status or a number does not match, a template answers from the same data. `source` in the reply says which one wrote it.

**Errors** are `application/problem+json` with a stable `code`. Somebody else's order gives 404.

**Test hook details:** the first restaurant is exactly at `near`. Test riders come online with their first ping. Test restaurants take any item name at a fixed price.

## Deploy

Any host that runs the [Dockerfile](Dockerfile) works. Three setups are ready:

| Setup | File | Good for |
|---|---|---|
| One server, for example AWS EC2 `t3.small` | [deploy/setup.sh](deploy/setup.sh) | Everything. Paste it as "User data" for Ubuntu 24.04 and open ports 80 and 443. It installs Docker, makes the secrets on the server, starts all containers and gets an HTTPS certificate |
| Render, paid plans | [render.yaml](render.yaml) | Everything, with a managed database |
| Render, free plans | [render.free.yaml](render.free.yaml) | The live site above, which runs from the branch `render-free-plan` |

The sizes are measured with the 300-order test from the brief. All runs in this table delivered 300 of 300 orders with 0 double assignments.

| Where | Ready to accepted, median |
|---|---|
| Own computer, service 0.5 CPU, database 0.5 CPU | 0.4 s |
| Own computer, service 0.5 CPU, database 0.1 CPU | 30 s |
| The live site on Render's free plans | 37 s |

With a few orders at a time, the live page showed 0.4 s. The [free plan](https://render.com/docs/free) sleeps after 15 minutes without traffic, so with `KEEP_AWAKE=true` the site visits itself every 10 minutes. The free database expires after 30 days.

## AI usage log

This project was built with AI help, and most of the code was written by AI.

| Tool | Used for |
|---|---|
| Claude Code (Claude Opus) | Planning, the backend, the web app, tests, the simulator, these documents |
| Canva image generator | The food and people photos in `public/img`. They show no real restaurant or person |
| Claude API | Part of the product: it writes support answers when a key is set |

Problems found by testing or by using the app, then fixed:

| Problem | Fix |
|---|---|
| A database connection that dropped between two queries of a transaction stopped the whole server | `tx()` listens for the error, undoes the work and throws the connection away. Found by building the crash test |
| A rider who went offline kept an open offer for 30 seconds | Going offline moves open offers on at once |
| A far address showed an ETA of thousands of minutes | Addresses over 15 km away get `422 too_far` |
| With 60 full riders nearby, a free one further out was not seen | The search looks at everybody in range when the nearest are all full |
| Orders left by stopped tests filled the operations screen | They are closed after 2 hours, and ops shows tests apart |

## Known limits

- Distance is a straight line x 1.3, not real roads.
- The payment provider is a mock, so refunds complete at once.
- Dispatch picks the best rider for each order, not the best match for the whole city. `/#/judges` shows what that costs.
- Tokens last 12 hours and cannot be revoked early.
- The rider screen needs HTTPS or localhost, because browsers give GPS only there.

Font: Geist, SIL Open Font License (`public/font/LICENSE.txt`).
