FROM ghcr.io/meshtastic/web:latest AS web_orig

FROM --platform=$BUILDPLATFORM python:3.11-slim AS patcher
COPY --from=web_orig /usr/share/nginx/html /webroot
COPY meshmaps-autoconnect.js /tmp/meshmaps-autoconnect.js
COPY patch_webroot.py /tmp/patch_webroot.py
RUN python3 /tmp/patch_webroot.py

FROM ghcr.io/meshtastic/web:latest
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="Patched Meshtastic Web UI with MeshMaps radio switcher auto-connect"
USER root
RUN rm -rf /usr/share/nginx/html/*
COPY --from=patcher /webroot/ /usr/share/nginx/html/
RUN sed -i 's/public, immutable/no-cache/g; s/expires 3M;/expires -1;/g; s/woff|woff2|map)\$/woff|woff2|map|json|wasm|webmanifest)\$/g' /etc/nginx/conf.d/default.conf && \
    sed -i 's/worker_processes[[:space:]]\+auto;/worker_processes 2;/g' /etc/nginx/nginx.conf
