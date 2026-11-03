# Individual contributions

Fill this in weekly (2-3 lines each). It feeds the final report and the individual-contribution part of the Dec 7 evaluation.

## Thanzeel
- 

## Juilee
- **Week 1 (Nov 2-8):** inventory hold/confirm/release with `FOR UPDATE SKIP LOCKED`, all-or-nothing and idempotent, plus the M1 test: 1000 parallel holds through 4 replicas on 500 tickets -> exactly 500 succeed. Also the shared Postgres pool + `withTransaction` in `common` (X4) and a Postgres service in CI ([#44](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/44)).
- Confirm writes the `bookings` row and release accepts `PAYMENT_TIMEOUT`, matching the X2 contract review ([#42](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/42)).
- Gateway admission-token checks (J2): signature/expiry, user/event binding, single use keyed by `Idempotency-Key` so retries replay, proxy to booking; 50 concurrent reserves on one token reach booking once ([#45](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/45), in review).

## Sukruti
- 

## Ushasri
- 
