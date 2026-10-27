# frontend (Owner: Ushasri)

React app (suggest Vite: `npm create vite@latest . -- --template react`). Pages: event list, waiting room (live position via `/queue/status` polling or `/queue/stream` SSE), checkout (reserve + pay), booking result.
API contracts: `contracts/openapi/`. Add this folder to root `workspaces` once the app exists.
