# Edge proxy image: NGINX config + the built React app, so `npm run up` serves the UI at http://localhost:8080/.
# Build context is the repo root (see docker-compose.yml): docker build -f infra/nginx/Dockerfile .
FROM node:22-alpine AS frontend
WORKDIR /app
# Only the frontend workspace is installed; the lockfile pins its dependencies.
COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
RUN npm install --workspace=frontend --include-workspace-root=false --no-audit --no-fund
COPY frontend ./frontend
RUN npm run build --workspace=frontend

FROM nginx:1.27-alpine
COPY infra/nginx/nginx.conf /etc/nginx/nginx.conf
COPY --from=frontend /app/frontend/dist /usr/share/nginx/html
