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

## 6. Full Load Test — Pending

The required 5,000–20,000-VU full-flow load test has
not been performed.

Before running it:
1. Complete Saga and X5 integration.
2. Confirm a single purchase reaches CONFIRMED.
3. Increase load gradually based on machine capacity.
4. Record throughput, p95 latency, failure rate, and queue depth.
5. Run U7 post-load verification.
6. Capture Grafana screenshots.

## 7. Final Load-Test Results — Pending

The following measurements will be recorded after the
complete purchase workflow is operational.

| Metric | Result |
| --- | --- |
| Test date | TBD |
| Event ID | TBD |
| Virtual users | TBD |
| Completed iterations | TBD |
| Confirmed purchases | TBD |
| Application failures | TBD |
| HTTP failure rate | TBD |
| Successful purchases per second | TBD |
| Reservation latency p95 | TBD |
| Payment submission latency p95 | TBD |
| Queue depth peak | TBD |
| Configured admission rate | TBD |
| Actual admission throughput | TBD |
| Booking DB latency p95 | TBD |
| Inventory oversell verification | TBD |
| FIFO admission verification | TBD |
| Grafana screenshots | Pending |

These fields must be populated from actual k6,
Prometheus, Grafana, and U7 verification results.

## 8. Current Conclusion

The queue, admission, reservation, payment submission,
and outbox publishing stages have been tested successfully.

End-to-end booking confirmation is currently blocked by
incomplete Saga integration.

The final U8 performance results and capacity conclusions
will be added after the full-flow load test.
