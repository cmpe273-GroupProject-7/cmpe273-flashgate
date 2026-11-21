# U7 — Post-load Verification

Run this verification after a k6 flash-sale test.

## Requirements

- PostgreSQL, Redis, Ingress, and Admission services running.
- Admission service using the admission-order logging implementation.
- Use a fresh EVENT_ID for each k6 run.
- ADMISSION_SECRET must match the Admission service.

## Run k6

BASE_URL=http://localhost:3001 EVENT_ID=u7-k6-verification VUS=10 RAMP=5s POLL_SECONDS=1 TIMEOUT_SECONDS=30 k6 run loadtests/flash-sale.js

## Verify results

DATABASE_URL=postgres://flashgate:flashgate@127.0.0.1:5434/flashgate REDIS_URL=redis://127.0.0.1:6381 ADMISSION_SECRET=flashgate-local-dev-secret EVENT_ID=u7-k6-verification npm run verify:load

## Checks

1. SOLD + HELD must not exceed ticket capacity.
2. AVAILABLE + HELD + SOLD must equal capacity.
3. Recorded admission order must follow increasing JWT seq claims.
4. Missing FIFO evidence produces FAIL.

Exit code 0 means verification passed; exit code 1 means failure.

## Limitations

The admission-order log only contains admissions recorded after logging was enabled.

The current k6 test covers queue joining and admission, not concurrent ticket reservations. Therefore, the capacity check validates the current database snapshot but does not prove that concurrent bookings cannot oversell.

Use a fresh event ID to avoid mixing test runs.
