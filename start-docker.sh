#!/usr/bin/env bash
# Start (or rebuild + restart) the karaoke server in Docker.
#   ./start-docker.sh          build and start in background
#   ./start-docker.sh logs     follow logs
#   ./start-docker.sh stop     stop the container
#   ./start-docker.sh down     stop and remove the container (data kept in ./data)
set -euo pipefail
cd "$(dirname "$0")"

command -v docker >/dev/null || { echo "Docker is not installed." >&2; exit 1; }
docker compose version >/dev/null || { echo "Docker Compose is required." >&2; exit 1; }

export HOST_UID="$(id -u)" HOST_GID="$(id -g)"

case "${1:-up}" in
  up)
    if [ ! -f .env ]; then
      echo "No .env found; copying .env.example. Edit OWNER_PASSWORD before real use." >&2
      cp .env.example .env
    fi
    mkdir -p data
    docker compose up -d --build
    echo "Karaoke server published at $(docker compose port karaoke 12345) (logs: ./start-docker.sh logs)"
    ;;
  logs) docker compose logs -f --tail=100 ;;
  stop) docker compose stop ;;
  down) docker compose down ;;
  *) echo "usage: $0 [up|logs|stop|down]" >&2; exit 2 ;;
esac
