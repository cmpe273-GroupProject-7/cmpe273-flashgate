# U8 — FlashGate Load-Test Results

## 1. Objective

Evaluate FlashGate under a flash-sale workload and measure
queue performance, admission throughput, booking latency,
payment latency, and ticket inventory correctness.

Target workload: 5,000–20,000 virtual users, adjusted to
the capacity of the local test machine.

## 2. Test Environment

- Platform: macOS, local development environment
- Load-testing tool: Grafana k6 v2.3.0
- Backend: Node.js services
- Database: PostgreSQL
- Queue and admission state: Redis
- Event streaming: Apache Kafka
- Monitoring: Prometheus and Grafana

The tested application services run locally, with Redis,
PostgreSQL, Kafka, and monitoring infrastructure in Docker.

## 3. Initial Integration Test — November 20, 2026

Workload:
- Virtual users: 1
- Iterations: 1
- Event: evt-demo-1
- Tickets requested per user: 1

Results:
- Queue join: successful
- Admission: successful
- Reservation: successful
- Payment submission: successful
- Booking confirmation: not completed
- Reserve latency: 94.12 ms
- Payment submission latency: 18.82 ms
- HTTP request failures: 0 out of 16
- End-to-end completed purchases: 0
- k6 application-level failures: 1

The booking remained PAYMENT_PENDING after the
10-second confirmation timeout.

## 4. Integration Investigation

The booking service successfully created:
- booking-created outbox event
- payment-requested outbox event

Both events were subsequently published to Kafka.

However, no payment record was found in PostgreSQL,
and the booking remained PAYMENT_PENDING.

Saga orchestration (Issue #26) and full integration (X5)
must be completed before the full purchase-flow test.

## 5. Monitoring

A local Grafana dashboard was created with:
- Queue depth
- Configured admission rate
- Actual admission throughput
- Booking database latency p95

Dashboard:
http://localhost:3000/d/flashgate-u8-local/flashgate-u8-load-test-monitoring

The dashboard uses a separate local Prometheus instance
on port 9091.

Current idle measurements:
- Queue depth: 0
- Configured admission rate: 10 users/second for evt-demo-1
- Admission throughput: 0 users/second

These idle measurements are not full-load results.

## Verified Scaling Results — November 26, 2026

Dedicated test event: `evt-u8-load-10k` (10,000 tickets).

All tests ran locally on macOS against the complete
queue → admission → reservation → mock payment → confirmation flow.

| VUs | Confirmed | App failures | Purchases/sec | Reserve p95 | Payment p95 |
| --- | --- | --- | --- | --- | --- |
| 100 | 100/100 | 0 | 9.00 | 63.92 ms | 16.49 ms |
| 200 (lease release enabled) | 200/200 | 0 | 9.41 | 83.12 ms | 15.21 ms |
| 500 | 500/500 | 0 | 9.90 | 44.95 ms | 16.58 ms |
| 1,000 | 1,000/1,000 | 0 | 9.93 | 40.57 ms | 16.11 ms |
| 5,000 | 5,000/5,000 | 0 | 9.98 | 35.81 ms | 15.13 ms |

The initial 200-VU run without lease release confirmed
only 99/200 purchases; 101 users timed out waiting for
admission because the 200-user in-flight lease cap was reached.

For later runs, the k6 script explicitly called the internal
`POST /admission/release` endpoint after confirmation.
This is a local testing helper, not a production-side
lease lifecycle implementation.

After the 1,000-VU test, PostgreSQL showed:

- 1,900 SOLD tickets
- 8,100 AVAILABLE tickets
- 1,900 CONFIRMED holds
- No overselling detected
- 0 active admission leases
- 0 waiting users

U7 verification passed, including FIFO join-sequence
verification across 2,001 recorded admissions.

The configured admission rate was 10 users/second.
These throughput measurements do not establish the
maximum capacity of the downstream services.

## 6. Full Load Test — November 26, 2026

A full end-to-end flash-sale load test was completed using
5,000 k6 virtual users against `evt-u8-load-10k`.

The workflow covered queue join, admission, ticket reservation,
mock payment submission, booking confirmation, and explicit
admission-lease release.

Configuration:

- Virtual users: 5,000
- Scenario: one iteration per virtual user
- Admission timeout: 900 seconds
- Payment confirmation timeout: 30 seconds
- Configured admission rate: 10 users/second
- Maximum in-flight admission leases: 200
- Prometheus scrape interval: 5 seconds
- Local k6 admission-lease release: enabled

All 5,000 iterations completed successfully in 8 minutes
20.8 seconds, with no interrupted iterations.

Both k6 thresholds passed:

- `flash_confirmed`: 5,000 (threshold >= 5,000)
- `flash_failed`: 0 (threshold == 0)

All 20,000 k6 checks passed, including lease-release checks.

## 7. Final Load-Test Results

| Metric | Verified result |
| --- | --- |
| Test date | November 26, 2026 |
| Event ID | `evt-u8-load-10k` |
| Virtual users | 5,000 |
| Completed iterations | 5,000 |
| Confirmed purchases | 5,000/5,000 |
| Application failures | 0 |
| HTTP failure rate | 0% (0/1,267,013 requests) |
| Successful purchases per second | 9.983 |
| Reservation latency p95 | 35.81 ms |
| Payment submission latency p95 | 15.13 ms |
| Overall HTTP latency p95 | 50.62 ms |
| Total HTTP requests | 1,267,013 |
| Total test duration | 8m 20.8s |
| Queue depth peak | Approximately 5,000 (Grafana screenshot) |
| Configured admission rate | 10 users/second |
| Actual admission throughput | Approximately 10 users/second during load |
| Booking DB latency p95 | Approximately 9–10 ms after stabilization (Grafana) |
| Final SOLD tickets | 6,900 |
| Final AVAILABLE tickets | 3,100 |
| Final CONFIRMED holds | 6,900 |
| Active admission leases after test | 0 |
| Users waiting after test | 0 |
| Inventory oversell verification | PASS |
| FIFO admission verification | PASS (7,001 admission records) |
| Grafana evidence | `docs/screenshots/u8-5000-users-grafana.png` |

The final inventory values include 1,900 confirmed purchases
from the earlier scaling tests and 5,000 purchases from this run.

Post-load verification was completed with
`npm run verify:load`. Both event inventory checks and the
dedicated event FIFO join-sequence check passed.

### Grafana Monitoring Evidence

![Grafana monitoring during the 5,000-user load test](screenshots/u8-5000-users-grafana.png)

The dashboard shows the queue growing toward 5,000 waiting users
and draining to zero while admission remains near 10 users/second.
Booking database latency is also visible during the test.

### Testing Limitations

- Payments were mocked; these results do not measure a real
  external payment provider.
- The k6 script explicitly calls the internal
  `POST /admission/release` endpoint after confirmation.
  This is a local testing helper, not a production-side
  lease lifecycle implementation.
- Without that helper, the earlier 200-VU run reached the
  in-flight lease limit, and 101 users timed out.
- k6 warned that the workload generated more than 100,000
  unique metric time series. High-cardinality metric tags
  should be addressed before substantially larger tests.
- Throughput is limited by the configured admission rate;
  this test does not establish maximum downstream capacity.
- The tested scale was 5,000 VUs, the lower end of the
  5,000–20,000-VU target range.

## 8. Final Conclusion

The complete local FlashGate purchase workflow successfully
handled 5,000 virtual users with 5,000 confirmed purchases,
zero application failures, and zero HTTP request failures.

The waiting room maintained controlled admission at approximately
10 users/second. PostgreSQL inventory checks, Redis queue and
lease checks, and U7 FIFO verification all passed.

This demonstrates a successful controlled-admission flash-sale
test under the documented local environment, mock-payment
configuration, and explicit k6 admission-lease release helper.
It does not prove production readiness or maximum system capacity.

## 9. AWS Run — December 7, 2026 (#132)

k6 from a laptop against the live deployment `https://flashgate.duckdns.org` (one EC2 `m7i-flex.large`, us-west-2,
Caddy -> NGINX -> services), event `evt-load-aws`, admission 10 users/s, run with `loadtests/aws.sh`.

| Run | VUs | Confirmed | HTTP requests (failed) | HTTP p95 | Reserve p95 | Pay p95 | Duration |
|---|--:|--:|--:|--:|--:|--:|--:|
| `aws.sh smoke` | 1 | 1/1 | 9 (0) | 111 ms | 132 ms | 47 ms | 4.8 s |
| `aws.sh full 200` | 200 | 200/200 | 3,273 (0) | 167 ms | 245 ms | 154 ms | 23.2 s |
| `aws.sh full 200`, payment service stopped | 200 | 0/200 within k6's 30 s wait; 200/200 after payment restarted | 0 failed | – | – | – | – |

Payment-down run (about 3:43–3:46 PM PT): all 200 users were admitted and reserved with no HTTP errors. k6 counted
them as failed only because it waits 30 s for `CONFIRMED`. The bookings stayed in payment pending (the saga retries the
charge for up to 15 min, `SAGA_MAX_CHARGE_AGE_MS`; the 60 s payment deadline starts only once payment accepts the
charge) and all confirmed after payment was restarted. Prometheus afterwards: 401 SOLD (1 + 200 + 200), 0 HELD,
0 released. Summaries: `loadtests/results/aws-smoke-1-20261207-154028.json`, `aws-full-200-20261207-154111.json`
(on the laptop that ran k6). Not done on AWS: `npm run verify:load` (U7) and the queue-only 2,000-user run.
Report: Section VI-F, Table VIII.
