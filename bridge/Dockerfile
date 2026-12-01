FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY VERSION /app/VERSION
COPY updater.py /app/updater.py
COPY ble_pin_pair.py /app/ble_pin_pair.py
COPY trace_history.py /app/trace_history.py
COPY meshweb_hub.py /app/meshweb_hub.py
COPY mesh_talker.py /app/mesh_talker.py
ENV MESHMAPS_DATA_DIR=/data/ui
ENV MESHMAPS_BRIDGE_PORT=8451
ENV MESHMAPS_BIND_HOST=0.0.0.0
ENV MESHMAPS_RUNTIME=docker
EXPOSE 8451
CMD ["python3", "-u", "/app/mesh_talker.py"]
