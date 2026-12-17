# School Help — production image (Railway/Render/Fly or any Docker host).
# Multi-stage: build with dev deps (tsc), run with prod deps + Chromium.
# Playwright's Chromium serves the in-app MIVA login; ffmpeg serves video saves.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx tsc

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Hugging Face Spaces: /data is the runtime volume (free tier = ephemeral).
RUN mkdir -p /data && chmod 777 /data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && npx playwright install --with-deps chromium \
  && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY chat ./chat
COPY docs ./docs
COPY fixtures/kb ./fixtures/kb
COPY scripts/entrypoint.sh ./scripts/entrypoint.sh
RUN chmod +x scripts/entrypoint.sh

# Public, non-secret site values (same as .env.example). Secrets come from the
# host's environment — NEVER from this file. Persistent state lives on the
# /data volume (mount one there in the host's dashboard).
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
