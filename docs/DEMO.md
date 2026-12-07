# Live demo runbook (Dec 7)

Script for the recorded demo and the live run (#81). About 10 minutes.
Site: `https://54-190-117-8.sslip.io` (or `https://flashgate.duckdns.org` once #140 is live; the sslip URL stops working then).
Grafana: `$SITE/grafana/`. Host shell: `aws ssm start-session --target <InstanceId>` with `AWS_PROFILE=flashgate` (see `infra/aws/README.md`), then `cd /opt/flashgate/current`.

## Before recording (30 min ahead)
1. Site loads, `$SITE/events` lists `evt-demo-1` with seats left. If it is sold out, reseed with `sudo bash loadtests/seed-aws-event.sh evt-demo-2 500` and demo on that event.
2. Load-test event exists: `sudo bash loadtests/seed-aws-event.sh evt-load-aws 2000` (host).
3. k6 installed on the laptop (`winget install k6 --source winget`), smoke passes: `.\loadtests\aws.ps1 smoke`.
4. Optional keys on the host `.env` (see the host setup guide): SMTP for real sign-in emails, PagerDuty routing key, Instana agent key. Without SMTP the sign-in code is only in the gateway log: `docker compose -p flashgate logs gateway | grep -i code`.
5. Open tabs: site, Grafana "FlashGate overview", PagerDuty incidents, Instana (if set up).

## Script
| # | Who | Show | Say |
|---|---|---|---|
| 1 | Thanzeel | Landing page, browse events without signing in | Problem: flash sales crash sites and oversell. FlashGate puts a distributed waiting room in front of booking. |
| 2 | Thanzeel | Architecture figure (report Fig. 1) | Ingress x3 behind NGINX, Redis queue, signed admission tokens at 10 users/s, booking + saga + Kafka outbox, CQRS read side. |
| 3 | Juilee | Passwordless sign-in: email -> 6-digit code | No passwords; emailed one-time code (OAuth-style requirement). |
| 4 | Juilee / Thanzeel | Join the queue -> position counts down -> admitted | FIFO across replicas; token is HMAC-signed and short-lived. |
| 5 | Juilee / Sukruti | Reserve a seat -> pay -> CONFIRMED | Hold with idempotency key, saga drives payment, outbox publishes events; no oversell by DB constraint. |
| 6 | Ushasri | Run `.\loadtests\aws.ps1 full 200` while Grafana is on screen | "Waiting now" climbs, "Admitted/s" holds near 10, p95 stays flat: backpressure, not collapse. |
| 7 | Sukruti | Crash demo (`sudo bash drills/crash-demo/demo.sh`, from PR #151) | Payment goes down -> Grafana Alerts row turns red -> ServiceDown fires after 1 min -> PagerDuty incident -> service restarts, saga recovers. |
| 8 | Thanzeel | Instana service map / traces (if keys are set) | Tracing across services. |
| 9 | Everyone | Close | Results: 5,000-user local run, AWS run numbers, no oversell (verify:load). Repo link. |

Do not run more than ~500 full-flow VUs from one home connection during the recording; the large number is in the report.

## After recording
- Upload the video (unlisted YouTube or Google Drive, link set to "anyone with the link").
- Submit on Canvas: app link (`$SITE`), recording link, repo link `https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate`, report PDF.

## Recording AWS load-test results (#132)
`aws.ps1` / `aws.sh` save a k6 summary to `loadtests/results/` (git-ignored). Copy VUs, confirmed count, p95 join and p95 time-to-admit into an "AWS run" section of `docs/U8-LOAD-TEST-RESULTS.md`, and put a Grafana screenshot in `docs/screenshots/`.
For the correctness check, run on the host with a fresh event per run (`EVENT_ID=evt-load-aws-2`, seeded first): `EVENT_ID=... DATABASE_URL=... REDIS_URL=... ADMISSION_SECRET=... npm run verify:load` (see `infra/scripts/README-verify-load.md`).
