#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
[ -f .env ] || cp .env.example .env
PORT=$(grep -E '^MESHMAPS_PORT=' .env | cut -d= -f2)
PORT=${PORT:-8513}
rm -f data/ui/.windows_host_ble
COMPOSE_ARGS=(-f docker-compose.yml)
if [ "$(uname -s)" = "Linux" ] && [ -e /var/run/dbus/system_bus_socket ] && [ -f docker-compose.linux-ble.yml ]; then
  COMPOSE_ARGS+=(-f docker-compose.linux-ble.yml)
fi
docker compose "${COMPOSE_ARGS[@]}" up -d --build --remove-orphans
URL="http://127.0.0.1:${PORT}/"
echo "Waiting for MeshMaps on ${URL} ..."
for _ in $(seq 1 20); do
  if curl -fsS -o /dev/null "$URL" 2>/dev/null; then
    command -v xdg-open >/dev/null 2>&1 && xdg-open "$URL" >/dev/null 2>&1 &
    command -v open >/dev/null 2>&1 && open "$URL" >/dev/null 2>&1 &
    break
  fi
  sleep 1
done
echo "MeshMaps running at ${URL}"