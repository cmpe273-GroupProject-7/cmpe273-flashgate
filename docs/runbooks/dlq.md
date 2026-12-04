# Runbook: messages parked in a DLQ

Every Kafka consumer (saga, notification, projector) uses the shared idempotent consumer (`packages/common/src/consumer.js`). A message that fails 5 retries (about 15–30 s), or that is not a valid event envelope, is **parked** in `<topic>.dlq`, so it stops blocking the messages behind it. A parked message is not lost: the original bytes, key and headers are in the DLQ topic, which is kept for 30 days (`DLQ_RETENTION_MS`), and `consumer_attempts.dlq_at` marks it for that consumer.

What a parked message means depends on the consumer:

| Consumer | If its message is parked | Urgency |
|---|---|---|
| saga | That booking does not move: no charge, no confirm or release. A paid user's seats stay PAYMENT_PENDING. | Page now |
| notification | The user does not get that message (booked / failed / expired). | Same day |
| projector | The seats-left count is not refreshed for that event until the next event for the same concert (it recounts from Postgres). | Low |

Tools. On a server (AWS), run them **inside any consumer container** (saga, notification or projector): the script ships in every service image and uses the container's own connection settings, since Kafka and Postgres are not reachable from the host:

```bash
docker exec infra-saga-1 node packages/common/scripts/dlq.mjs list --consumer saga
docker exec infra-saga-1 node packages/common/scripts/dlq.mjs replay --consumer saga --event-id <uuid> --dry-run
```

On a laptop with the compose stack, from the repo root:

```bash
npm run dlq -- list [--consumer saga]                          # what is parked, newest first, with the error
npm run dlq -- replay --consumer saga --event-id <uuid> --dry-run   # what would be sent, changes nothing
npm run dlq -- replay --consumer saga --event-id <uuid> [...]  # send it back to its original topic
npm run dlq -- replay --consumer saga --all                    # everything this consumer parked
```

Replay is safe to repeat. Every consumer drops an eventId it already handled (`processed_events`), so only the consumer that parked the message does any work. If the cause is not fixed, the message just fails and is parked again.

## MessagesInDLQ

A consumer parked at least one message in the last 10 minutes.

1. **See what failed:** `npm run dlq -- list --consumer <consumer from the alert>`. The `last_error` column says why (for example a bug after a deploy, a payload with a missing field, a dependency that was down for more than 30 s).
2. **Decide whether it is one bad message or a pattern.** Many messages with the same error after a deploy points to the deploy: roll back or fix forward first.
3. **Fix the cause.** Replaying before the fix only parks the message again.
4. **Dry run, then replay:** `npm run dlq -- replay --consumer <c> --event-id <id> --dry-run`, then without `--dry-run`. Use `--all` when every parked message has the same, now fixed, cause.
5. **Verify:** `npm run dlq -- list --consumer <c>` no longer shows it. For the saga, the booking reaches CONFIRMED or RELEASED (`GET /bookings/<holdId>`, or the trace in Grafana/the trace explorer).
6. **Not found?** The message is no longer in the DLQ topic (older than the retention) or was not valid JSON. The `outbox` table still has its payload by `event_id`; resetting that row's `published_at` to NULL makes the outbox-publisher send it again with the same eventId (clear the consumer's `consumer_attempts` row first).

## ConsumerMessagesFailing

A consumer has messages that failed at least once and are still being retried. This fires before anything is parked, while retries are still running (up to about 30 s per message, and the partition waits behind it).

1. Check the consumer's logs for `handler failed, will retry` and the error.
2. A dependency down (Postgres, payment, inventory, Redis) is the usual cause; the message is parked if it is still failing after 5 retries, and **MessagesInDLQ** follows. Fix the dependency.
3. If it clears by itself within a few minutes, nothing else is needed.
