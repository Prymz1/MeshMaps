#!/usr/bin/env bash
set -e
TARGET_TAG="${1:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_UI="$ROOT/data/ui"
mkdir -p "$DATA_UI"
PROG_FILE="$DATA_UI/update-progress.json"

write_prog() {
  python3 - "$PROG_FILE" "$1" "$2" "${TARGET_TAG:-latest}" "$3" <<'PY'
import json, os, sys, time
path, state, step, target, msg = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump({"state": state, "step": step, "totalSteps": 3, "targetVersion": target, "message": msg, "updatedAt": int(time.time())}, f)
os.replace(tmp, path)
PY
}

trap 'write_prog "error" 2 "Update command failed - check git status / docker logs."' ERR

cd "$ROOT"
sleep 1
write_prog "running" 1 "Fetching latest release & tags from GitHub..."
git fetch --tags --force origin
git pull --rebase --autostash origin main
[ -f VERSION ] && cp -f VERSION bridge/VERSION

NEW_VER="v$(tr -d '[:space:]v' < VERSION 2>/dev/null || echo "${TARGET_TAG#v}")"
write_prog "running" 2 "Rebuilding Docker containers for ${NEW_VER}..."
COMPOSE_ARGS=(-f docker-compose.yml)
if [ "$(uname -s)" = "Linux" ] && [ -e /var/run/dbus/system_bus_socket ] && [ -f docker-compose.linux-ble.yml ]; then
  COMPOSE_ARGS+=(-f docker-compose.linux-ble.yml)
fi
docker compose "${COMPOSE_ARGS[@]}" up -d --build --force-recreate meshmaps-ui meshmaps-bridge meshmaps-rf meshmaps-meshtastic-web

write_prog "complete" 3 "Updated to ${NEW_VER}! Reloading MeshMaps..."
