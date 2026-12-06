# Runbook: oversell, payment worker, saga steps, outbox publisher

Alerts from issue #118, in `infra/prometheus/alerts.yml` (group `flashgate-booking-pipeline`). Logs are JSON lines;
`docker logs infra-<service>-1` on a laptop, the same container names on the AWS host.

## OversellDetected

**Critical, pages at once.** For at least one event, `oversold_seats` is above 0: a buyer paid for a seat that is not
SOLD to them (sold to someone else, or back on sale), or more seats are sold than the event has. The number comes
from the sale dashboard's view `grafana.oversell` (`infra/postgres/grafana-readonly.sql`), read by the saga at most
every 30 s, so the alert and the dashboard's "oversold seats" panel always agree.

1. **Open the sale dashboard** (Grafana, "FlashGate sale"), event from the alert label: the correctness panels show
   `confirmed_not_sold`, `seats_sold_twice`, `over_capacity` and `sold_without_booking` for it.
2. **Find the bookings involved** (as the `flashgate` database user):
   ```sql
   -- Paid seats that are not SOLD to the booking that paid for them.
   SELECT b.id AS booking_id, b.hold_id, c.ticket_id, t.status AS ticket_status, t.hold_id AS ticket_hold
   FROM bookings b
   JOIN saga_state s ON s.hold_id = b.hold_id
   CROSS JOIN LATERAL unnest(s.ticket_ids) AS c(ticket_id)
   LEFT JOIN tickets t ON t.id::text = c.ticket_id
   WHERE b.status = 'CONFIRMED' AND s.event_id = '<event>'
     AND (t.id IS NULL OR t.status <> 'SOLD' OR t.hold_id <> b.hold_id);
   ```
3. **Stop it spreading:** if the count keeps growing, pause the sale for that event (stop admitting: set
   `ADMISSION_EVENTS` to the other events, or stop admission) while you look.
4. **Find the cause** in the traces of those holds (Grafana or the trace explorer): two holds on one seat point to
   inventory's locking; a seat released after payment points to the saga's release/expiry path.
5. **Make it right for the buyers** (refund or another seat) outside the system; there is no automatic refund.

The alert clears when `grafana.oversell` shows 0 again for the event.

## OversellCheckNotRunning

**Warning, after 10 minutes.** `oversell_check_ok` is 0: the saga cannot read `grafana.oversell`, so
**OversellDetected cannot fire**. The saga logs `oversell check not run` (at most every 5 minutes) with the error;
`missingView: true` means the view does not exist.

1. **View missing:** it is created by the one-shot `grafana-db-init` service on every `docker compose up`. Check it
   ran: `docker compose ps -a grafana-db-init` (exit 0) and its logs. Re-run it with
   `docker compose up grafana-db-init`.
2. **Query failing for another reason:** Postgres down or slow (see the booking path runbook's database alerts). The
   view reads all confirmed bookings, so a very large `bookings` table can make it slow.
3. Check it is back: `curl -s localhost:3006/metrics | grep oversell_check_ok` (laptop; on AWS from inside the
   network) shows 1.

## PaymentWorkerFailing

**Warning, after 2 minutes.** The payment worker (it finishes accepted charges and writes their `payment-succeeded`
or `payment-failed` event) fails whole batches. Charges stay `PROCESSING`, so users wait at checkout; at the saga's
payment deadline their seats are released with `PAYMENT_TIMEOUT`.

1. Payment logs: `payment batch failed, will retry` and the error.
2. Usually Postgres (connection refused, timeout, `deadlock detected`): see the database alerts. The worker retries on
   its own once Postgres answers.
3. A code error after a deploy fails every batch the same way: roll back the payment service.

A failing **processor** (the card provider) is not this alert: those are retried per payment
(`payment_retries_total`) and end as `processor_error`.

## SagaStepsFailing

**Warning, after 3 minutes**, labelled with the step (`charge`, `cancel`, `confirm`, `release`, `giveUp`). The saga
retries a failed step with backoff, so a short blip is normal; this fires when it keeps failing.

1. Saga logs: `saga <step> failed, will retry` with the hold id and error.
2. By step:
   - `charge`, `cancel`, `giveUp` call the **payment** service: is it up (`ServiceDown`), answering 5xx? If charges
     pile up, `PaymentServiceNotAcceptingCharges` pages too.
   - `confirm`, `release` call **inventory**: is it up, are its database alerts firing?
   - An error that is not a timeout or 5xx (a 4xx, a bad answer) is a bug: the booking will not move until it is
     fixed. Look at the hold's trace.
3. Bookings that stay stuck past 5 minutes also raise `SagaStuck`.

## OutboxPublishFailing

**Warning, after 2 minutes.** The outbox publisher fails to send a batch to Kafka and rolls it back; the rows are
tried again. Events (payment requests, payment results, confirmations, seat counts) are delayed meanwhile.

1. Outbox-publisher logs: `publish batch failed, will retry` and the error.
2. Usually Kafka is down or restarting (`ServiceDown` for kafka, connection errors in the log), or Postgres.
3. Once Kafka is back the backlog drains on its own; `outbox_lag_seconds` falls. If the lag passes 30 s,
   `OutboxLagging` pages.
4. Rows that can never be sent (unknown topic, bad payload) are set aside instead of failing the batch:
   that is `OutboxRowsSetAside`, not this alert.
