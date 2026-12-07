FROM nginx:alpine
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="MeshMaps UI, MapLibre RF HUD & Nginx reverse proxy"

RUN rm -rf /usr/share/nginx/html/* && \
    mkdir -p /usr/share/nginx/html /usr/share/nginx/mobile /data/ui /pmtiles_check /var/cache/nginx/tiles

COPY ui/ /usr/share/nginx/html/
COPY mobile/static/mobile-chat.html /usr/share/nginx/html/mobile-chat.html
COPY mobile/static/mobile-chat.html /usr/share/nginx/mobile/mobile-chat.html
COPY nginx/05-check-pmtiles.sh /docker-entrypoint.d/05-check-pmtiles.sh
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template

RUN sed -i 's/\r$//' /docker-entrypoint.d/05-check-pmtiles.sh /etc/nginx/templates/default.conf.template && \
    chmod +x /docker-entrypoint.d/05-check-pmtiles.sh

EXPOSE 80
