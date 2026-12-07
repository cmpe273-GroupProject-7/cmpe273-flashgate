# Report section: Evaluation (#78)

> **Owner:** Ushasri. This is section VI of the IEEE report (#78), written so it can be pasted into the IEEE
> conference template, in Overleaf or Word. Fig. 2 is `figures/u8-grafana.png`. The raw numbers are in
> `docs/U8-LOAD-TEST-RESULTS.md`; the drills are in `drills/d1`..`drills/d4`. Section IV-C summarizes the same runs
> in a paragraph each; this section gives the method, the full numbers and what they show.
> Citations `[u1]`–`[u2]` are new: merge them into the report's single reference list and renumber.
> The same text in LaTeX is in `evaluation.tex`.

## VI. Evaluation

### A. What we measured

The evaluation asks four questions, one per design goal (Section III-A):

1. **No oversell.** After a sale, is every seat sold or held at most once, and do the seat counts add up?
2. **Fairness.** Were users admitted in exactly the order they joined?
3. **Protect the core.** As the crowd grows, does the booking path stay fast, or does it slow down with it?
4. **Survive partial failure.** When a component is killed or a request is repeated, does every user still get one
   correct outcome?

The first three are answered by a load test (U8) followed by a verification script (U7). The fourth is answered by
the four failure drills, D1–D4.

### B. Load-test setup

We wrote the load test in Grafana k6 [u1]. Each virtual user (VU) is one buyer and runs the whole purchase once:

1. join the waiting room (`POST /queue/join`);
2. poll `/queue/status` every second until it is `ADMITTED` and receives its admission token;
3. reserve one seat through the gateway with that token and an `Idempotency-Key`;
4. pay with the mock payment token;
5. poll the booking every second until it is `CONFIRMED`.

All VUs start at the same moment (`per-vu-iterations`, one iteration each), which is the worst case for a flash
sale: the whole crowd arrives at once. A VU counts as a success only if its booking reaches `CONFIRMED`. Any error,
a non-200 status, or a timeout (900 s to be admitted, 30 s to be confirmed) counts as a failure. The run passes only
if the number of confirmed purchases equals the number of VUs and failures are 0. The test event,
`evt-u8-load-10k`, has 10,000 seats, so the seat supply never ran out and every VU could buy.

The application services ran as local Node.js 22 processes on one macOS laptop. Redis, PostgreSQL, Kafka, Prometheus
and Grafana ran in Docker on the same machine. Admission used a fixed rate of 10 users/s and the default cap of 200
in-flight leases. Prometheus scraped every 5 s, and a Grafana dashboard showed queue depth, the configured admission
rate, actual admission throughput and the booking database p95 latency.

### C. Checking correctness after the run

After each run, `npm run verify:load` (U7) checks the system's own records, not the load generator's view:

- **No oversell.** For every event it counts the seats in PostgreSQL by state and checks that
  SOLD + HELD ≤ capacity and that AVAILABLE + HELD + SOLD = capacity.
- **FIFO admission.** Admission appends each user it admits to the list `{evt:E}:admission-order` in Redis, inside the
  same Lua script that removes the user from the line (Section III-D), so the list is the true admission order. The
  script reads the list, verifies the signature on each user's admission token, and checks that the sequence
  numbers (`seq`) in the tokens strictly increase along the list. Because `seq` is the user's place in the join
  order, this proves users were admitted in the order they joined.

The script prints PASS or FAIL for each check and exits non-zero on any failure.

### D. Results: scaling the crowd

We ran the test five times, increasing the crowd each time. Table VI-1 shows the results.

| VUs | Confirmed | Failed | Purchases/s | Reserve p95 | Pay p95 |
|---|---|---|---|---|---|
| 100 | 100/100 | 0 | 9.00 | 63.9 ms | 16.5 ms |
| 200 | 200/200 | 0 | 9.41 | 83.1 ms | 15.2 ms |
| 500 | 500/500 | 0 | 9.90 | 45.0 ms | 16.6 ms |
| 1,000 | 1,000/1,000 | 0 | 9.93 | 40.6 ms | 16.1 ms |
| 5,000 | 5,000/5,000 | 0 | 9.98 | 35.8 ms | 15.1 ms |

*Table VI-1. Load-test results on 10,000 seats with admission fixed at 10 users/s. Reserve and pay latency are
measured by k6 from the client. The 200-VU row is the second 200-VU run (see the lease note in Section VI-G).*

Every run confirmed every purchase with no failures. Two things stand out:

- **Throughput equals the admission rate.** Purchases per second approach 10 as the run gets longer, because
  admission lets in 10 users per second and every admitted user buys. Shorter runs come in a little below 10 because
  of the time before the first admission and after the last one. The system sold as fast as admission allowed.
- **Latency does not grow with the crowd.** Going from 100 to 5,000 VUs, a 50× larger crowd, the reserve p95 did not
  rise (it fell from 64 ms to 36 ms) and the pay p95 stayed at 15–17 ms. This is the waiting room doing its job:
  only admitted users reach the booking path, so its load depends on the admission rate, not on the size of the crowd.
  The extra users wait in Redis instead. The higher latencies in the small runs are most likely a cold start (connection
  pools opening, code warming up), which weighs more in a run with fewer requests.

The first 200-VU run did not pass: only 99 of 200 purchases were confirmed, and 101 VUs timed out waiting for
admission. Section VI-G explains why and what we changed.

### E. Results: the 5,000-user flash sale

Table VI-2 gives the details of the largest run.

| Metric | Result |
|---|---|
| Virtual users / confirmed purchases | 5,000 / 5,000 |
| Failed purchases | 0 |
| HTTP requests (failed) | 1,267,013 (0) |
| Duration | 8 min 20.8 s |
| Request rate | ≈ 2,530 requests/s |
| Admission rate (configured / measured) | 10 / ≈ 10 users/s |
| Purchases per second | 9.98 |
| Reserve p95 | 35.8 ms |
| Pay p95 | 15.1 ms |
| All HTTP requests p95 | 50.6 ms |
| Booking DB query p95 (Prometheus) | ≈ 9–10 ms after warm-up |
| Oversell check (U7) | PASS |
| FIFO check (U7) | PASS, 7,001 admissions |

*Table VI-2. The 5,000-VU run, November 26, 2026.*

![Fig. 2. Grafana during the 5,000-user run](figures/u8-grafana.png)

*Fig. 2. Grafana during the 5,000-user run. Queue depth (top left) jumps to about 5,000 when the crowd arrives and
falls in a straight line to zero. The configured admission rate (top right) and the measured admission throughput
(bottom left) stay at 10 users/s. The booking database p95 latency (bottom right) settles at about 9–10 ms.*

Fig. 2 shows the waiting room absorbing the whole crowd at once. Queue depth rises to about 5,000 within seconds,
then drains at a constant 10 users/s. Draining 5,000 users at 10 users/s takes 5,000 / 10 = 500 s, which matches the
measured run time of 8 min 20.8 s (500.8 s). The whole sale ran at the pace admission set. The straight line also
shows a steady drain with no stalls; the order of admission is checked separately by U7.

Most of the 1.27 million requests were users in the line polling their status once a second. At the start, ingress
answered up to about 5,000 status polls per second while the booking path served only 10 new buyers per second. The
booking database p95, estimated by Prometheus from latency histograms [u2], was highest (about 24 ms) in the first minute, while the services warmed up, and then
stayed at 9–10 ms for the rest of the sale.

After the run, PostgreSQL held 6,900 SOLD seats and 3,100 AVAILABLE out of 10,000, with no seat HELD, matching the
1,900 purchases of the earlier runs plus the 5,000 of this one, and 6,900 `CONFIRMED` holds. No admission leases were
left and no user was waiting. U7 passed both checks: no oversell, and all 7,001 admissions recorded for the event, from
this run and the earlier ones, were in join order.

### F. Results: the AWS deployment

On December 7, 2026 we ran the same k6 script against the live deployment, https://flashgate.duckdns.org: one EC2
host in us-west-2 (m7i-flex.large, 2 vCPU, 8 GB) running the full Docker Compose stack behind Caddy. k6 ran on a
laptop over the public internet, so every request went through HTTPS, Caddy and the NGINX proxy, unlike the local runs.
The runs used a dedicated event, `evt-load-aws`, so the demo event was never touched. Admission stayed at 10 users/s,
and the admission timeout was VUs/10 + 60 s. Table VI-3 shows the results.

| Metric | Smoke | Full | Payment down |
|---|--:|--:|--:|
| VUs | 1 | 200 | 200 |
| Joined / admitted | 1 / 1 | 200 / 200 | 200 / 200 |
| Reserved | 1 | 200 | 200 |
| Confirmed within 30 s (k6) | 1 | 200 | 0 |
| Confirmed in the end | 1 | 200 | 200 |
| HTTP requests (failed) | 9 (0) | 3,273 (0) | – (0) |
| All HTTP p95 | 111 ms | 167 ms | – |
| Reserve p95 | 132 ms | 245 ms | – |
| Pay p95 | 47 ms | 154 ms | – |
| Duration | 4.8 s | 23.2 s | – |

*Table VI-3. k6 against the AWS deployment, December 7, 2026 (event `evt-load-aws`). Latencies are client-side p95,
including the internet round trip. In the third run the payment service was stopped on purpose.*

**Healthy runs.** The smoke run (one user) and the full run (200 users at once) both passed: every user joined, was
admitted, reserved a seat, paid and reached `CONFIRMED`, with no failed HTTP request out of 3,273. In the 200-user run
the whole sale took 23.2 s, with a request rate of about 141 requests/s. The p95 of all requests was 167 ms, reserve
245 ms and pay 154 ms. These are higher than the local runs (Table VI-1) because each request now crosses the
internet, TLS and two proxies, and 200 users share a 2-vCPU host; they are still well under a second. The median user
finished in about 13 s, mostly time spent waiting for admission.

**Payment service down.** We then ran 200 more users while the payment service was stopped (about 3:43 to 3:46 PM PT).
All 200 joined, were admitted and reserved a seat, and their Pay requests were accepted, with no failed HTTP request.
k6 marked all 200 as failed, but only because it waits at most 30 s for a booking to reach `CONFIRMED`. No booking was
released. They stayed in payment pending, because the saga treats an unreachable payment service as our outage, not
the user's: it keeps retrying the charge with backoff for up to 15 minutes (`SAGA_MAX_CHARGE_AGE_MS`), and the 60 s
payment deadline only starts once payment accepts the charge. When we started the payment service again, the saga sent
the charges and all 200 bookings were confirmed. Prometheus then showed 401 seats SOLD for the event (1 + 200 + 200),
0 HELD and 0 released: no seat was lost, sold twice or left stuck. The "failure" in k6 was a client-side timeout, not
a lost booking. A user in this situation sees the booking as pending and gets the confirmation late, instead of losing
the seat.

### G. Results: failure drills

The load test shows behaviour when nothing breaks. The drills (Section IV-C) break things on purpose during live
traffic, on the full Docker Compose stack, and end in PASS or FAIL. Table VI-4 summarizes them.

| Drill | Fault injected | Result |
|---|---|---|
| D1 | `docker kill` one of 3 ingress replicas while 2,000 users join at 100/s and wait on SSE | 3/3 runs: every user in line once, sequence 1–2,000 with no gaps, 0 FIFO violations, 249–256 cut SSE streams resumed with the same token, admission in exact sequence order |
| D2 | 13 `kill -9` on the two saga copies and the notification service during 40 bookings, then all messages replayed | every booking `CONFIRMED` or `RELEASED`, no double charge, one message per user; the replay changed nothing (735 saga and 485 notification duplicates skipped) |
| D3 | 10 identical Pay clicks, 10 concurrent saga charges, a resent payment event, payment killed mid-charge | each case: exactly 1 charge, 1 confirmation, 1 message |
| D4 | a user reserves 2 seats and never pays; inventory killed past a hold's deadline | 2/2 runs, 30/30 checks: hold expired 2 s after its deadline, seats back on sale, late Pay refused, next user bought exactly those seats, expiry happened exactly once after the restart |

*Table VI-4. Failure drills. Details of D1–D3 are in Section IV-C and of D4 in Section V.*

Together with the load test, the drills cover the fourth goal: a crashed replica, a crashed consumer, a repeated
request and an abandoned checkout each left every user with exactly one correct outcome.

### H. Limitations

These results should be read with the following limits in mind.

- **Scale.** 5,000 VUs is the low end of our 5,000–20,000 target. All load was generated and served on one laptop,
  so k6 and the services competed for the same CPU. A larger run needs a separate load-generator machine.
- **Fixed admission rate.** Admission was fixed at 10 users/s, so throughput was set by admission, not by what the
  booking path can sustain. The booking path's maximum throughput was not measured, and the adaptive backpressure
  (Section III-D) was not exercised under load. A run that raises the rate step by step until DB latency climbs would
  measure both.
- **Test-only lease release.** In the first 200-VU run, users who had finished buying still held their admission
  leases until they timed out (600 s). Once 200 leases were taken, admission stopped and 101 users timed out. For
  the later runs, the k6 script calls `POST /admission/release` after each confirmation. This was a test helper.
  The saga now releases the lease when a booking is confirmed or released (Section V-A), but these runs predate that
  change.
- **Local services, direct calls.** The services ran as single local processes, not on the AWS deployment, and the
  test reached ingress and the gateway directly rather than through the NGINX proxy and its three ingress replicas.
  The proxy and replicas were tested separately in D1. The AWS runs (Section VI-F) did go through Caddy and NGINX on the real
  deployment, but only with 200 users at a time on one 2-vCPU host, and without the U7 checks.
- **Mock payments and one seat per user.** Payment latency is that of the mock payment service, not a real
  provider, and each VU bought one seat.
- **Polling, not SSE.** k6 users polled `/queue/status` every second instead of holding an SSE stream as the browser
  does. Polling puts more load on ingress, so this is the harsher case for ingress; D1 covers SSE.
- **Metric cardinality.** k6 warned that the run created more than 100,000 metric time series, mostly because every status URL carries a
  different token.
  Grouping requests by URL name is needed before a much larger run.

## References (new in this section)

[u1] Grafana Labs, "Grafana k6 documentation." [Online]. Available: https://grafana.com/docs/k6/latest/

[u2] Prometheus Authors, "Histograms and summaries," Prometheus documentation. [Online]. Available: https://prometheus.io/docs/practices/histograms/
