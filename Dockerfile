# School Help — production image (Railway/Render/Fly or any Docker host).
# Multi-stage: build with dev deps (tsc), run with prod deps + Chromium.
# Playwright's Chromium serves the in-app MIVA login; ffmpeg serves video saves.
#
# NOTE: better-sqlite3 is a native module — the build stage MUST carry the
# C++ toolchain (python3/make/g++). Slim images have none, which is what
# broke the Render build on 2026-12-17 (node-gyp "not ok"). The compiled
# node_modules are then reused in the runtime stage (same base = compatible).
FROM node:24-bookworm-slim AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx tsc
# Drop dev dependencies (typescript etc.) but KEEP the compiled native bits.
RUN npm prune --omit=dev

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Persistent state root (/data). Hosts mount a volume here; on hosts without
# one it is simply ephemeral and users sign in again after a restart.
RUN mkdir -p /data && chmod 777 /data

# Reuse the build stage's node_modules (better-sqlite3 already compiled).
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
# Chromium for the in-app MIVA login (system deps come with --with-deps).
RUN node node_modules/playwright/cli.js install --with-deps chromium

COPY --from=build /app/dist ./dist
COPY chat ./chat
COPY docs ./docs
COPY fixtures/kb ./fixtures/kb
COPY scripts/entrypoint.sh ./scripts/entrypoint.sh
RUN chmod +x scripts/entrypoint.sh

# Public, non-secret site values (same as .env.example). Secrets come from the
# host's environment — NEVER from this file.
ENV BASE_URL=https://class.miva.university \
    LOGIN_PATH=/login \
    DASHBOARD_MARKER="My courses | Miva" \
    DATA_DIR=/data/.data \
    EMBEDDING_CACHE_DIR=/data/cache/embedding-models \
    DOWNLOADS_DIR=/data/downloads \
    NODE_ENV=production \
    PORT=4317

EXPOSE 4317

CMD ["sh", "scripts/entrypoint.sh"]
