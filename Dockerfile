# Karaoke Request System - container image.
#
# The app keeps all its data (accounts.json, hosts/, players/, backups/,
# public/uploads/ ...) next to server.js, so the container runs from a
# bind-mounted /app. The image holds the code + dependencies in /opt/dist;
# docker-entrypoint.sh copies the code into /app on every start (data is
# never touched), so rebuilding the image updates the app and keeps data.
# The entrypoint requires a writable mount at /app.
FROM node:22-alpine

ENV NODE_ENV=production \
    NODE_PATH=/opt/dist/node_modules
WORKDIR /opt/dist

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY public ./public
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 12345
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:12345/ >/dev/null || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server.js"]
