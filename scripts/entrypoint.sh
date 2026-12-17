#!/bin/sh
# First-boot seeding + start (Railway/Docker). The knowledge base lives on the
# data volume; on a fresh volume it must be crawled + indexed once. Failures
# here never block the chat — askDocs just reports "no index yet".
set -e

mkdir -p "$DATA_DIR" "$EMBEDDING_CACHE_DIR" "$DOWNLOADS_DIR" 2>/dev/null || true

echo "[entrypoint] starting school help app (DATA_DIR=$DATA_DIR)"
if [ -n "$INVITE_CODES" ]; then
  echo "[entrypoint] invite-only pilot: sign-in requires an invite code"
else
  echo "[entrypoint] WARNING: INVITE_CODES is not set — anyone with the link can sign in"
fi

# Seed the docs knowledge base on first boot only (marker file on the volume).
# Runs the COMPILED kb modules — tsx is a dev dependency and not in the image.
# Seeding runs in the BACKGROUND so the app binds its port immediately
# (hosting health checks must not wait minutes for the model download).
MARKER="$DATA_DIR/.kb-seeded"
if [ ! -f "$MARKER" ]; then
  echo "[entrypoint] first boot: seeding the knowledge base in the background..."
  ( node dist/kb/crawl.js && node dist/kb/index.js && touch "$MARKER" \
    && echo "[entrypoint] knowledge base seeded" ) &
else
  echo "[entrypoint] knowledge base already seeded"
fi

exec node dist/chat/server.js
