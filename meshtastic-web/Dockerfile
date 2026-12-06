FROM --platform=$BUILDPLATFORM python:3.11-slim AS patcher

ARG MESHTASTIC_WEB_VERSION=v2.8.1
ARG MESHTASTIC_WEB_URL=https://github.com/meshtastic/web/releases/download/v2.8.1/build.tar
ARG MESHTASTIC_WEB_SHA256=e889475c79e94d5bef2d3fc679ac3bbbc1d59158e15a48f1a33840361134aee6
ARG SQLITE_WASM_NAME=sqlite3-DGXXSD5r.wasm
ARG SQLITE_WASM_URL=https://client.meshtastic.org/sqlite3-DGXXSD5r.wasm
ARG SQLITE_WASM_SHA256=2d8049756d9d3765f3afac6eb4766457152fb5f417d2febe2836ee3c2223b3e2

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

COPY fetch_assets.py /tmp/fetch_assets.py
RUN python3 /tmp/fetch_assets.py

COPY meshmaps-autoconnect.js /tmp/meshmaps-autoconnect.js
COPY patch_webroot.py /tmp/patch_webroot.py
RUN python3 /tmp/patch_webroot.py

FROM nginx:alpine
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="Pinned Meshtastic Web v2.8.1 + SQLite WASM with MeshMaps radio switcher auto-connect"
RUN rm -rf /usr/share/nginx/html/*
COPY --from=patcher /webroot/ /usr/share/nginx/html/
RUN grep -q 'application/wasm' /etc/nginx/mime.types || sed -i '/^}/i \    application/wasm wasm;' /etc/nginx/mime.types && \
    sed -i 's/worker_processes[[:space:]]\+auto;/worker_processes 2;/g' /etc/nginx/nginx.conf && \
    printf '%s\n' \
      'server {' \
      '    listen 80;' \
      '    server_name _;' \
      '    root /usr/share/nginx/html;' \
      '    index index.html;' \
      '' \
      '    gzip on;' \
      '    gzip_static on;' \
      '    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/wasm image/svg+xml;' \
      '' \
      '    location ~* \.(?:js|css|svg|png|jpg|jpeg|gif|ico|woff|woff2|map|json|wasm|webmanifest)$ {' \
      '        expires -1;' \
      '        add_header Cache-Control "no-cache";' \
      '        try_files $uri =404;' \
      '    }' \
      '' \
      '    location / {' \
      '        expires -1;' \
      '        add_header Cache-Control "no-cache";' \
      '        try_files $uri $uri/ /index.html;' \
      '    }' \
      '}' > /etc/nginx/conf.d/default.conf
