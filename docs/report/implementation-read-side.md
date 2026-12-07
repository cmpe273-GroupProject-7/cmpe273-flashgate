# Report section: Implementation of the read side and the frontend (projector, query service, React app) (#78)

> **Owner:** Ushasri. This is Ushasri's subsection of section V (Implementation, one subsection per slice) of the IEEE
> report (#78). Section III-I gives the overview of the read side; this subsection adds the details and the frontend.
> U7 and U8, the checks and the load test for this slice, are in section VI and are only pointed to here.
> Citations `[q1]`–`[q2]` are new (they go after the other sections' keys in the merged list); `[r4]` and `[r7]` are
> from `architecture-integration.md`. The same text in LaTeX is in `implementation-read-side.tex`.
> Section III-I still describes the first projector (a Lua script that adds +1/−1 and records event ids). Part 1 below
> explains why that was replaced in #107; III-I should be updated to match.

## V-?. Read side and frontend: projector, query service and the React app

This slice is everything a buyer sees. The **projector** keeps a copy of the event list and of each event's seat
counts in Redis, the **query** service serves that copy, and the **React app** takes the buyer from the event list
through the waiting room to a confirmed booking. Projector and query are Node.js 22 services; the app is React 19
built with Vite. Following CQRS [r4], the read side never decides anything: whether a seat can be sold is decided
only by inventory in PostgreSQL (Section V-?, booking path). The read side only has to be fast, cheap and close
enough to the truth.

### 1) Projector: seat counts recounted from PostgreSQL

At start-up the projector runs one query that joins `events` with `tickets` and counts each event's seats by state.
It writes every event's counts to `{evt:<eventId>}:avail` (a hash with `available`, `held` and `sold`) and the event
list, ordered by start time, to `events:list` as one JSON string. Start-up **overwrites** both, so counts that went
wrong while the projector was down are replaced.

It then joins the Kafka consumer group `projector` on three topics: `booking-created`, `booking-confirmed` and
`inventory-released`. For each message it checks the payload (a valid event id and a non-empty list of ticket ids;
anything else is retried and then sent to the DLQ by the shared consumer helper) and then:

1. recounts that event's seats in PostgreSQL by state, with one `COUNT(*) FILTER` query on `tickets`;
2. writes all three counts with **one** `HSET`, so a reader never sees a half-updated count.

The message says *which* event changed; the database says what its counts now are. A recount gives the same answer
however often it runs and in whatever order the messages arrive. So the projector needs no record of the messages it
has processed (it runs the consumer helper with deduplication off), a redelivery or a replay from the start of the
topics changes nothing, and a wrong count is corrected by the next message for that event.

**Why not +1/−1.** The first projector (U4) applied each event as a change: `booking-created` moved seats from
available to held, `booking-confirmed` from held to sold, `inventory-released` from held back to available. A Lua
script applied the change atomically, kept a set of processed message ids so a repeat counted once, and refused any
change that would make a count negative. Its unit tests passed, but a run on the full Docker stack showed counts far
from the database (for example 0 / 0 / 500 shown against 71 / 0 / 429 real). Three causes:

- the three topics are not ordered against each other, so a `booking-confirmed` could arrive before its
  `booking-created`; the change would go negative, was refused, and the message ended in the DLQ, so the error stayed;
- a new consumer group replays the topics from the beginning *on top of* the start-up snapshot, counting history
  twice;
- start-up used `HSETNX` (set only if missing), so a restart kept the wrong numbers.

Recounting removes all three (#107). The lesson for us was that per-message deltas need an order the topics did not
give, while a recount of the source of truth needs no order at all.

### 2) Query service

The query service has two endpoints, both read only from Redis:

- `GET /events` returns `events:list` as stored, or `{ "events": [] }` if the projector has not written it yet, so the
  page can still load before the projector starts.
- `GET /events/:eventId/availability` returns `{ eventId, available, held, sold }`. The event id must match
  `^[A-Za-z0-9_.@-]{1,64}$` (`400` otherwise) before it is used in a Redis key. A missing hash is `404`. Each count
  must be a whole number; if Redis holds anything else the service answers `500` instead of passing a wrong number
  to the page.

Browsing therefore never touches PostgreSQL: a crowd refreshing the event list costs one Redis read per request, and
the query service can be scaled out freely because it keeps no state. Like every service it exposes `/healthz` and
Prometheus metrics through the shared `createApp`.

### 3) The React app

The app is a single page with no router. Which screen shows is decided by what the buyer holds, in this order: a
hold id (booking result), an admission token (checkout), a queue token (waiting room), an event waiting for sign-in
(sign-in), and otherwise the landing page or the event list. All tokens live only in React state, never in
`localStorage`. The NGINX proxy serves the built app and routes `/queue`, `/events`, `/auth` and `/bookings` from the
same origin (Section III-B), so the app needs no CORS and the sign-in cookie is sent with every call.

**Browsing and sign-in.** The landing page, the event list and the seat counts are public. Each event card asks the
query service for its counts every 5 s and shows "N available · N held · N sold", or "Sold out" with the Select button
disabled. Sign-in (#77) is asked for only when the buyer presses *Join*: the app shows a two-step form (email, then
the 6-digit code), maps each error code from the gateway to a message (`invalid_code`, `too_many_attempts`,
`rate_limited` with its wait time, `mail_unavailable`), and after sign-in joins the event the buyer picked. The page
never sees a password or a session token; the gateway keeps the session in an `HttpOnly` cookie.

**Waiting room.** Join is retried up to three times (after 300, 1000 and 2000 ms) on a `502`, `503` or `504` or a lost
connection. This was added after drill D1, where a few joins hit an ingress replica that had just been killed. The
retry is safe because join is idempotent per event and user: it returns the same queue token and place, which also
means a buyer who reloads the page and joins again keeps their place. The waiting room first reads
`/queue/status`, then opens a Server-Sent Events stream [q1] for live position and estimated wait. If the stream
fails, it closes it and polls every 3 s instead. Both stop at `ADMITTED`, when the page offers *Continue to checkout*
with the admission token, or at `EXPIRED`.

**Checkout and result.** Checkout reserves 1–4 seats through the gateway with the admission token and an
`Idempotency-Key`. The key is created once per checkout and kept (#126): the gateway binds an admission token to the
first key used with it, so a new key after a failed try would get `token_already_used` and cost the buyer their turn.
With one key, a retry after a lost reply returns the same hold, and a `sold_out` can be retried with fewer seats. Pay
has its own key, so a double click starts one payment. Error codes from the gateway (`sold_out`, `token_expired`,
`sign_in_required`) are shown as plain instructions. The result page then reads `GET /bookings/:holdId` every 3 s
until the hold is `CONFIRMED`, `RELEASED` or `EXPIRED`, because payment finishes asynchronously in the saga.

Every network effect is started from a React effect that stops its timer or stream when the screen changes [q2], so
leaving a screen never leaves a poll running in the background.

### 4) Testing

- **Query:** 5 tests against a real Redis: both endpoints, `404` for a missing event, `400` for a bad event id, and
  `500` for a count that is not a number.
- **Projector:** 7 tests against a real Redis, with the PostgreSQL count replaced by a stand-in: each event writes
  the true counts; `booking-confirmed` before `booking-created` still ends at the truth; the same message twice
  changes nothing; wrong numbers in Redis are replaced by the next message; start-up overwrites old counts; invalid
  payloads and unknown types are rejected.
- **Frontend:** there are no automated UI tests. Each change was checked with ESLint and a production build, and the
  whole flow was run by hand in a browser against the full Docker stack. A proxy test checks that every path the app
  calls in `api.js` is routed to the right service, so a new call cannot ship without a route.
- **System level:** integration step I4 (bookings → projector → query → UI) and the U7 checks and U8 load test
  (Section VI) cover this slice together with the rest of the system.

### 5) Trade-offs

- **A query per message.** Each message costs one count in PostgreSQL. The count reads every seat of the event; on
  our local data (10,500 seats) it was a sequential scan of about 15 ms, because the only index on `event_id` covers
  just `AVAILABLE` seats. At 10 buyers/s (three messages each) that is fine, but the projector handles one message at
  a time, so above roughly 20 buyers/s it would fall behind. Counts would then lag, not be wrong. An index on
  `tickets (event_id, status)` would turn the scan into an index-only count.
- **One projector.** A recount is read then write. With one projector handling one message at a time, a newer count
  can never be overwritten by an older one. With several projectors it could be, until the next message for that
  event.
- **The event list is built at start-up only.** Messages update seat counts, not the list, so an event added to
  PostgreSQL later appears after the projector restarts. Events are seeded with the database schema or by test scripts, so this was acceptable here.
- **Counts can be a few seconds old.** The read model is eventually consistent [r7] and the cards refresh every
  5 s, so a card can show seats that were just sold. The buyer then gets `sold_out` from inventory at checkout, which
  the page explains. A wrong count can mislead, but it can never sell a seat twice.
- **Polling after a stream error.** Once its SSE stream fails, the waiting room stays on 3 s polling instead of
  reconnecting the stream, which costs more requests but keeps the page simple.

## References (new in this section)

[q1] WHATWG, "Server-sent events," *HTML Living Standard*. [Online]. Available: https://html.spec.whatwg.org/multipage/server-sent-events.html

[q2] Meta Open Source, "Synchronizing with Effects," *React documentation*. [Online]. Available: https://react.dev/learn/synchronizing-with-effects
