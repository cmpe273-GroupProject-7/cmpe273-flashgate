# D4 drill: abandoned checkout returns the ticket (#24)

- **Owner:** Juilee
- **Result:** **PASS**, 30/30 checks (Nov 29, on `main` at `81295c2`, full Docker stack)
- **Script:** `drills/d4/drill.sh`, about 70 seconds, exit code 0 means pass

## What it proves

A user who reserves seats and walks away without paying never keeps them:

- the hold expires on time, and its seats go back on sale;
- every part of the system agrees: inventory, the saga, the read model the UI shows, and the user's notification;
- the next user can buy exactly those seats;
- a late Pay is refused and charges nothing;
- this holds even when inventory (which runs the expiry worker) is down at the deadline.

## How to run

```bash
npm install
docker compose -f infra/docker-compose.yml up -d --build     # the whole stack
./drills/d4/drill.sh
```

Needs 6 free seats on `evt-demo-1`. Holds normally last `HOLD_TTL_SECONDS` = 300 s; the drill restarts booking with
`D4_HOLD_TTL` (20 s) for the run and puts the old value back at the end, so it does not wait 5 minutes per hold.
If host port 8080 is taken (Jenkins on Juilee's machine), publish the proxy elsewhere and set `D4_BASE_URL`, e.g.
`D4_BASE_URL=localhost:8088`.

## What the drill does

Every user goes through the real public path: join the waiting room through the proxy, get admitted by admission,
reserve through gateway -> booking -> inventory. Checks read Postgres (`holds`, `tickets`, `outbox`, `saga_state`,
`payments`, `notifications_sent`) and the read model through `GET /events/evt-demo-1/availability`.

| Part | What happens | Pass when |
|---|---|---|
| **A. Abandon** | User A reserves 2 seats and never pays | the hold lasts exactly the TTL; 2 seats `HELD`; saga `HELD`; read model moves 2 seats from available to held |
| **B. Expiry** | The deadline passes; inventory's expiry worker (every second) frees the hold | hold `EXPIRED`; both seats `AVAILABLE` with no hold; exactly one `inventory-released` with reason `EXPIRED`, published to Kafka; saga `RELEASED` / `EXPIRED`; one `EXPIRED` message; read model back where it started; `GET /bookings/{id}` says `EXPIRED`; a late Pay gets `409` and creates no `payment-requested` and no payment |
| **C. Resale** | User B reserves 2 seats and pays with `tok_visa` | B gets **exactly the seats A abandoned**; saga and hold `CONFIRMED`; seats `SOLD` to B; one `CONFIRMED` message; read model counts them as sold |
| **D. Expiry while inventory is down** | User D reserves 2 seats; inventory is `docker kill`ed until past the deadline, then started again | while down: hold still `HELD` past its deadline, `GET /bookings` still answers, and **Pay is refused anyway** (booking checks `expires_at` itself); after the restart the hold expires, seats return, exactly one `inventory-released`, saga and notification agree, read model back; no payment for either abandoned hold |

## Results (Nov 29 run)

| Part | Checks | Result |
|---|---|---|
| A. Abandon | 4 | PASS: hold lasted 20 s, seats 1 and 3 held, saga `HELD`, read model 498/1/1 -> 496/3/1 |
| B. Expiry | 10 | PASS: expired **2 s after its deadline** (including the script's 1 s polling), one `inventory-released (EXPIRED)`, saga `RELEASED/EXPIRED`, one `EXPIRED` message, read model back to 498/1/1, late Pay `409`, 0 payments |
| C. Resale | 6 | PASS: user B got seats **1 and 3**, the ones A abandoned; `CONFIRMED`, `SOLD`, one `CONFIRMED` message, read model 496/1/3 |
| D. Inventory down | 10 | PASS: hold `HELD` past its deadline while inventory was down, Pay `409`, expired right after the restart, exactly one event, saga/notification/read model agree, 0 payments |
| **Total** | **30** | **PASS** in 70 s |

A second run with `D4_HOLD_TTL=15` also passed 30/30; it restarted booking with 15 s holds and restored 20 s afterwards.
Metrics after the run: `saga_outcomes_total{result="released_expired"}` counted the expired holds.

## Findings

- **The admission lease of an abandoned user is not released.** After user A's hold expired, A still held a lease in
  `{evt:evt-demo-1}:leases` until `ADMIT_LEASE_SECONDS` (600 s) passes. Nothing calls `POST /admission/release`
  when a hold ends, so with `ADMIT_MAX_INFLIGHT=200` abandoned checkouts keep in-flight slots for 10 minutes. The U8
  load test hit the same limit (99/200 purchases without its test-only release helper, `docs/U8-LOAD-TEST-RESULTS.md`).
  Proposed fix (#61): gateway forwards the `qt` claim, booking passes it to inventory, inventory releases the lease
  when a hold is confirmed, released or expired.
- **Read model drift on a database with history (projector).** On this long-lived local stack the read model started
  1 seat off (498 available / 1 held / 1 sold, while Postgres had 499 / 0 / 1). The projector seeds counts from
  Postgres at startup and then, as a new consumer group, replays every Kafka event from the beginning, so events
  already in the snapshot are counted twice. It does not happen on a fresh `npm run up` or when the projector
  restarts with its committed offsets. D4 compares read-model changes, so it is unaffected.
- **No window for paying after the deadline.** Even with the worker down, booking refuses Pay for a hold past
  `expires_at`, so a slow or crashed expiry worker cannot let anyone pay for seats that should be back on sale.
