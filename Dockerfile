# Production build of FixUB in a container, for load testing under CPU / memory limits
# (see docker-compose.loadtest.yml and scripts/traffic/container_matrix.py).
# Production itself runs on Cloudflare Workers; this image runs the same code on plain Node, so it
# measures the app and its queries, not the Workers runtime.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
# postinstall (scripts/copy-maplibre-worker.mjs) needs scripts/ and writes into public/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build:next

FROM node:22-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=build /app ./
USER node
EXPOSE 3000
# Not `npm start`: one process fewer, and SIGTERM reaches Next directly.
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
