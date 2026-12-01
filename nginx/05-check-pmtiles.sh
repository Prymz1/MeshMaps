#!/bin/sh
mkdir -p /var/cache/nginx/tiles /data/ui /pmtiles_check 2>/dev/null || true
rm -rf /var/cache/nginx/tiles/* 2>/dev/null || true
sed -i 's/sendfile[[:space:]]\+on;/sendfile off;/g; s/worker_processes[[:space:]]\+auto;/worker_processes 2;/g' /etc/nginx/nginx.conf 2>/dev/null || true

mkdir -p /var/www/meshmaps-ui
cp -RLf /usr/share/nginx/html/. /var/www/meshmaps-ui/ 2>/dev/null || true
echo "[UI-STAGE] /var/www/meshmaps-ui/index.html bytes: $(wc -c < /var/www/meshmaps-ui/index.html 2>/dev/null || echo 0)"

if ls /pmtiles_check/*.pmtiles >/dev/null 2>&1; then PMTILES_FLAG=1; else PMTILES_FLAG=0; fi
HOST_GW_IPV4=$(awk '$2 == "host.docker.internal" && $1 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $1; exit }' /etc/hosts)
[ -n "$HOST_GW_IPV4" ] || HOST_GW_IPV4="host.docker.internal"
HOST_BRIDGE_PORT="${MESHMAPS_HOST_BRIDGE_PORT:-8651}"
BRIDGE_MODE="${MESHMAPS_BRIDGE_MODE:-auto}"

USE_HOST_BRIDGE=0
if [ "$BRIDGE_MODE" = "host" ]; then
    USE_HOST_BRIDGE=1
elif [ "$BRIDGE_MODE" = "docker" ]; then
    USE_HOST_BRIDGE=0
elif [ -f /data/ui/.windows_host_ble ] || grep -qi microsoft /proc/version 2>/dev/null; then
    USE_HOST_BRIDGE=1
fi

if [ "$USE_HOST_BRIDGE" = "1" ]; then
cat > /etc/nginx/conf.d/00-meshmaps-env.conf << EOF
open_file_cache off;
map \$uri \$has_offline_pmtiles { default ${PMTILES_FLAG}; }
upstream bridge_backend {
    server ${HOST_GW_IPV4}:${HOST_BRIDGE_PORT} max_fails=0;
    server ${HOST_GW_IPV4}:${HOST_BRIDGE_PORT} max_fails=0;
    keepalive 16;
    keepalive_requests 5000;
    keepalive_timeout 20s;
}
EOF
else
cat > /etc/nginx/conf.d/00-meshmaps-env.conf << EOF
open_file_cache off;
map \$uri \$has_offline_pmtiles { default ${PMTILES_FLAG}; }
upstream bridge_backend {
    server meshmaps-bridge:8451 max_fails=0;
    keepalive 16;
    keepalive_requests 5000;
    keepalive_timeout 20s;
}
EOF
fi
