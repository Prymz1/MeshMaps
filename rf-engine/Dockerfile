FROM python:3.11-slim
WORKDIR /app
RUN pip install --no-cache-dir numpy pillow contourpy
COPY mesh_pathing.py /app/mesh_pathing.py
COPY relay_planner.py /app/relay_planner.py
COPY rf_engine.py /app/rf_engine.py
CMD ["python3", "-u", "/app/rf_engine.py"]
