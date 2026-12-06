FROM python:3.11-slim
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="MeshMaps Meshtastic TCP/USB/BLE radio bridge & Auto-Trace engine"
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends dbus bluez && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt && mkdir -p /data/ui
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}
COPY VERSION /app/VERSION
COPY updater.py /app/updater.py
COPY ble_pin_pair.py /app/ble_pin_pair.py
COPY usb_guard.py /app/usb_guard.py
COPY trace_history.py /app/trace_history.py
COPY meshweb_hub.py /app/meshweb_hub.py
COPY mesh_talker.py /app/mesh_talker.py
ENV MESHMAPS_DATA_DIR=/data/ui
ENV MESHMAPS_BRIDGE_PORT=8451
ENV MESHMAPS_BIND_HOST=0.0.0.0
ENV MESHMAPS_RUNTIME=docker
EXPOSE 8451
CMD ["python3", "-u", "/app/mesh_talker.py"]
