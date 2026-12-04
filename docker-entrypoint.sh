#!/bin/sh
# Sync code from the image into /app (the persistent data dir), then run.
set -e

if ! awk '$5 == "/app" && $6 ~ /(^|,)rw(,|$)/ { mounted = 1 } END { exit !mounted }' /proc/self/mountinfo; then
  echo "Karaoke requires a writable mount at /app. Use Docker Compose or bind-mount your host data directory at /app." >&2
  exit 1
fi
if [ ! -w /app ]; then
  echo "The container user cannot write to /app. Check the host data directory ownership and the container UID/GID." >&2
  exit 1
fi

mkdir -p /app/public/uploads /app/hosts /app/backups
cp -f /opt/dist/server.js /opt/dist/package.json /app/
# Replace shipped static files but keep public/uploads (venue logos).
for item in /opt/dist/public/*; do
  name=$(basename "$item")
  [ "$name" != uploads ] || continue
  rm -rf "/app/public/$name"
  cp -r "$item" "/app/public/$name"
done
cd /app
exec "$@"
