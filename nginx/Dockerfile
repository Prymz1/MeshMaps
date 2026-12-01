FROM nginx:alpine
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="MeshMaps UI, MapLibre RF HUD & Nginx reverse proxy"

ENV MESHTASTIC_WEB_PORT=8450
ENV NGINX_ENVSUBST_FILTER="^MESHTASTIC_WEB_PORT$"

RUN rm -rf /usr/share/nginx/html/* && \
    mkdir -p /usr/share/nginx/html /data/ui /pmtiles_check /var/cache/nginx/tiles

COPY ui/ /usr/share/nginx/html/
COPY nginx/05-check-pmtiles.sh /docker-entrypoint.d/05-check-pmtiles.sh
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template

RUN sed -i 's/\r$//' /docker-entrypoint.d/05-check-pmtiles.sh /etc/nginx/templates/default.conf.template && \
    chmod +x /docker-entrypoint.d/05-check-pmtiles.sh

EXPOSE 80 8080
