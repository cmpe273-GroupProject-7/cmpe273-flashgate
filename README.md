# FlashGate

High-concurrency ticketing / flash sale system with a **distributed virtual waiting room**.
CMPE 273 Enterprise Distributed Systems (FA26), SJSU - Group 7. Original proposal: [`idea-submission`](https://github.com/cmpe273-GroupProject-7/idea-submission).

**Plan, owners and schedule:** [`docs/PLAN.md`](docs/PLAN.md) · **Final demo:** Dec 7, 2026

## Layout
```
services/    ingress, admission, gateway, booking, inventory, saga, payment, notification, outbox-publisher, query, projector
packages/    common (shared Express app factory, metrics, logger)
frontend/    React app
infra/       docker-compose, Dockerfile, Prometheus, Grafana
loadtests/   k6 scripts
contracts/   token spec, OpenAPI, Kafka event schemas, DB schema, Redis keys
docs/        plan, architecture, report
```

## Quick start
```bash
nvm use                  # Node 22
cp .env.example .env
npm install
npm run infra:up         # Redis, Kafka, Postgres, Prometheus (:9090), Grafana (:3000)
npm run dev -w @flashgate/ingress   # run one service locally (port in its README)
npm test
npm run up               # or: build and run everything in Docker
```

## Services and ports
| Service | Port | Owner |
|---|---|---|
| **proxy (NGINX, public entry)** | **8080** | Thanzeel |
| ingress (x3 in compose: `ingress-1..3`, only via the proxy) | 3001 | Thanzeel |
| admission | 3002 | Thanzeel |
| gateway | 3003 | Juilee |
| booking | 3004 | Juilee |
| inventory | 3005 | Juilee |
| saga | 3006 | Sukruti |
| payment | 3007 | Sukruti |
| notification | 3008 | Sukruti |
| outbox-publisher | 3009 | Sukruti |
| query | 3010 | Ushasri |
| projector | 3011 | Ushasri |

Every service exposes `/healthz` and `/metrics`.

Under `npm run up`, clients use only the proxy: open **http://localhost:8080** for the UI; `/queue/*` -> ingress replicas, `/bookings` and `/auth/*` -> gateway, `/events` -> query, everything else -> the built React app.
`npm run check:fifo` proves FIFO across the ingress replicas through the proxy (see `infra/nginx/README.md`).
`npm run check:booking` proves a real admission token gets a user from the waiting room into booking (I1, see `services/gateway/README.md`).
`npm run check:signin` proves passwordless sign-in end to end (#77; start the stack with `AUTH_DEV_CODES=true`). Sign-in is optional unless `AUTH_REQUIRED=true`.
If host port 8080 is taken, publish the proxy elsewhere and set `PROXY_URL` (e.g. `PROXY_URL=http://localhost:8088`) for any of the checks.
Grafana at http://localhost:3000 opens on the **FlashGate overview** dashboard; Prometheus scrapes every service (see `infra/README.md`).
