# Third-Party Notices & Open-Source Attributions

Original **MeshMaps** source code, UI, RF propagation engine, mobile application code, scripts, and documentation (`ui/`, `rf-engine/`, `mobile/`, original scripts in `bridge/`, launchers, and repository docs) are licensed under:

> **The Usufruct License (UFL) — Version 3.8, Operational Scope: Noncommercial** (`LicenseRef-UFL-3.8-N` · Repo tag: `UFL-N-1a`)  
> See [`LICENSE`](LICENSE) and [`LICENSE.pdf`](LICENSE.pdf).

Third-party libraries, upstream packages, container images, fonts, and map assets bundled or referenced by MeshMaps are **not** relicensed under UFL. Each remains governed solely by its own upstream license below.

---

## Upstream Components & Licenses

| Component | Location / Dependency | Upstream License | Source |
| :--- | :--- | :--- | :--- |
| **Meshtastic Python (`meshtastic`)** | `bridge/requirements.txt` (`meshtastic>=2.5.0`) | **GPL-3.0** | https://github.com/meshtastic/python |
| **Meshtastic Web (`@meshtastic/web`)** *(legacy optional container / asset stage where present; being phased out in favor of MeshMaps' native interface)* | `meshtastic-web/` (`v2.8.1`), `mobile/scripts/stage-meshtastic-web.py` | **GPL-3.0-only** | https://github.com/meshtastic/web |
| **MapLibre GL JS** | `ui/lib/maplibre-gl.js`, `ui/lib/maplibre-gl.css` | **BSD-3-Clause** | https://github.com/maplibre/maplibre-gl-js |
| **MapLibre Martin** *(optional offline tile server)* | `docker-compose.yml`, `docker-compose.ghcr.yml` (`ghcr.io/maplibre/martin`) | **MIT OR Apache-2.0** | https://github.com/maplibre/martin |
| **Protomaps `pmtiles`** | `mobile/package.json` (`pmtiles`) | **BSD-3-Clause** | https://github.com/protomaps/PMTiles |
| **Protomaps `basemaps-assets` Sprites** | `ui/assets/sprites/` (derived from `tangrams/icons`) | **MIT** | https://github.com/protomaps/basemaps-assets |
| **Noto Sans PBF Font Glyphs** | `ui/assets/fonts/` (`ui/assets/fonts/OFL.txt`) | **SIL Open Font License 1.1 (OFL-1.1)** | https://github.com/protomaps/basemaps-assets |
| **Capacitor & Android Plugins** | `mobile/package.json` (`@capacitor/core`, `@capacitor/android`, `@capacitor/cli`, `@capacitor/filesystem`, `@capacitor/geolocation`, `@capacitor/preferences`, `@capacitor-community/bluetooth-le`) | **MIT** | https://github.com/ionic-team/capacitor |
| **Python BLE, Serial & Protobuf Libraries** | `bridge/requirements.txt` (`bleak`, `pyserial`, `protobuf`) | **MIT** (`bleak`), **BSD-3-Clause** (`pyserial`, `protobuf`) | PyPI |
| **Python RF Scientific Libraries** | `rf-engine/Dockerfile` (`numpy`, `pillow`, `contourpy`) | **BSD-3-Clause** (`numpy`, `contourpy`), **HPND / MIT-CMU** (`pillow`) | PyPI |

---

## Notes on GPL-3.0 Components

* **`@meshtastic/web` (legacy optional component):** Where `meshtastic-web/` or `mobile/scripts/stage-meshtastic-web.py` packages upstream `@meshtastic/web` (`v2.8.1`), that component runs as a separate aggregated program/container under **GPL-3.0-only**. Thin integration scripts directly patching or extending `@meshtastic/web` inside `meshtastic-web/` (`patch_webroot.py`, `fetch_assets.py`, `meshmaps-autoconnect.js`) are provided in full source form under **GPL-3.0-only** alongside that component.
* **`meshtastic` Python library:** Used in `bridge/` under its upstream **GPL-3.0** license as a separate runtime dependency installed via `bridge/requirements.txt`.
