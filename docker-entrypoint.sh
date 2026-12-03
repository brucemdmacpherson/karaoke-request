#!/bin/sh
# Sync code from the image into /app (the persistent data dir), then run.
set -e
mkdir -p /app/public/uploads /app/hosts /app/backups
cp -f /opt/dist/server.js /opt/dist/package.json /app/
# Replace shipped static files but keep public/uploads (venue logos).
for item in /opt/dist/public/*; do
  name=$(basename "$item")
  rm -rf "/app/public/$name"
  cp -r "$item" "/app/public/$name"
done
ln -sfn /opt/dist/node_modules /app/node_modules
cd /app
exec "$@"
