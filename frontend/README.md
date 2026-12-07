# FlashGate Frontend

React + Vite frontend for the FlashGate distributed virtual waiting room.

## Requirements

- Node.js 22 or later
- npm
- Docker and Docker Compose

## Installation

From the project root:

```bash
npm install
```

## Start the backend

Start the infrastructure:

```bash
npm run infra:up
```

Start the waiting-room services:

```bash
docker compose -f infra/docker-compose.yml up -d --build ingress-1 ingress-2 ingress-3 proxy admission
```

The Nginx edge proxy listens on port 8080.

## Start the frontend

From the project root:

```bash
npm run dev -w frontend
```

Open the local URL printed by Vite (normally localhost:5173).

## Features

- Fetch events using GET /events
- Select an event or manually enter an event ID
- Join the queue using POST /queue/join
- Display queue position and estimated waiting time
- Receive live queue updates through GET /queue/stream (SSE)
- Fall back to GET /queue/status polling when SSE fails
- Handle WAITING, ADMITTED, and EXPIRED states
- Show each confirmed ticket as a QR code that changes every 15 seconds (GET /bookings/{holdId}/tickets), so a
  screenshot cannot get in and each ticket admits one person (#145)
- My tickets page for signed-in users, listing tickets bought or received (GET /bookings/tickets)
- Send a ticket to another person by email at face value, with no markup (POST /bookings/tickets/{ticketId}/transfer)

The event-list API depends on the Query service implementation.
Until GET /events is available, users can enter an event ID manually.

## Development checks

```bash
npm run lint -w frontend
npm run build -w frontend
```

## Notes

The Vite development server proxies /queue and /events requests
to the Nginx edge proxy on port 8080.

Leaving the waiting-room screen does not cancel a backend queue entry.
Admission tokens are not yet used for booking in this frontend.
