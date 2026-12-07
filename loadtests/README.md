# loadtests (Owner: Ushasri)

k6 scripts for flash-sale simulation. Planned scripts:
- `flash-sale.js` - N virtual users join the queue and wait for admission.
- `verify.js` (or SQL) - assert no oversell and admission order == join order.
Results go in `loadtests/results/` (git-ignored); keep summary numbers in `docs/`.

## U3 - Waiting-room load test

Run from the repository root:

    k6 run loadtests/flash-sale.js

Custom configuration example:

    k6 run -e VUS=50 -e RAMP=10s -e BASE_URL=http://localhost:8080 -e EVENT_ID=k6-demo-event loadtests/flash-sale.js

Configuration:
- VUS: simulated users (default 5)
- RAMP: staggered join period (default 5s)
- BASE_URL: edge proxy URL (default http://localhost:8080)
- EVENT_ID: test event (default k6-demo-event)
- POLL_SECONDS: status polling interval (default 1)
- TIMEOUT_SECONDS: admission timeout (default 30)

Each user joins once and polls /queue/status until admitted, expired, or timed out.

Metrics:
- queue_join_latency_ms: join request duration
- queue_time_to_admit_ms: time from join start until admission is observed
- queue_admitted_users: successful admissions
- queue_failed_users: unsuccessful attempts

Scope: waiting-room admission only; reservation, payment, and oversell verification are future work.

## Sections and price tiers (#134)

`full-flash-sale.js` can spread buyers over venue sections:

    k6 run -e VUS=300 -e SECTION_IDS=evt-demo-1:floor,evt-demo-1:lower,evt-demo-1:upper loadtests/full-flash-sale.js

Users are assigned to the listed sections round-robin, each reserve sends that `sectionId`, and every reserve is
tagged `section:<id>`, so reserve latency can be split per tier (for example with `--out json`, or a threshold on
`flash_reserve_latency_ms{section:evt-demo-1:floor}`, which also makes k6 print it in the summary).
Without `SECTION_IDS` the reserve body is unchanged and takes seats from any section. Sending `sectionId` needs
inventory's per-section holds from #134. The demo seed puts `evt-demo-1` seats GA-1..100 in Floor, GA-101..300 in
Lower Bowl and GA-301..500 in Upper Bowl (`contracts/db/schema.sql`).

## Against the deployed AWS stack (#132)

Run from a laptop, not the EC2 host. Seed a dedicated event on the host first so `evt-demo-1` is not sold out:

    # on the host (SSM), in /opt/flashgate/current
    sudo bash loadtests/seed-aws-event.sh evt-load-aws 2000

Then on the laptop, from the repo root:

    .\loadtests\aws.ps1 smoke          # Windows   | bash loadtests/aws.sh smoke
    .\loadtests\aws.ps1 full 200       #           | bash loadtests/aws.sh full 200
    .\loadtests\aws.ps1 queue 2000     #           | bash loadtests/aws.sh queue 2000

`SITE` and `EVENT_ID` env vars override the defaults (`https://54-190-117-8.sslip.io`, `evt-load-aws`). The timeout is set to VUS/10 + 60 s because admission is throttled at 10 users/s. Keep `AUTH_REQUIRED=false` on the host while load testing. Full demo flow: `docs/DEMO.md`.
