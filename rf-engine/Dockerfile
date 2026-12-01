FROM python:3.11-slim
LABEL org.opencontainers.image.source="https://github.com/Prymz1/MeshMaps"
LABEL org.opencontainers.image.description="MeshMaps 906.875 MHz DSM/DEM RF propagation & KING relay site planner"
WORKDIR /app
RUN pip install --no-cache-dir numpy pillow contourpy && mkdir -p /data
COPY mesh_pathing.py /app/mesh_pathing.py
COPY relay_planner.py /app/relay_planner.py
COPY rf_engine.py /app/rf_engine.py
EXPOSE 8460
CMD ["python3", "-u", "/app/rf_engine.py"]
