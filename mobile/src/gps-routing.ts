import { Geolocation } from "@capacitor/geolocation";
import { haversineKm } from "./rf-solver-core";

/**
 * Bridges standard `navigator.geolocation` in Android WebView directly to Capacitor's native
 * `@capacitor/geolocation` plugin so MapLibre's GeolocateControl AND `grabDeviceGps()` work 100% natively!
 */
export function installNativeGeolocationShim(): void {
  if (!navigator.geolocation) return;

  const watchHandles = new Map<number, string>();
  const canceledWatchIds = new Set<number>();
  let nextWatchId = 1;

  const toBrowserPos = (pos: Awaited<ReturnType<typeof Geolocation.getCurrentPosition>>): GeolocationPosition =>
    ({
      coords: {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        altitude: pos.coords.altitude ?? null,
        accuracy: pos.coords.accuracy ?? 10,
        altitudeAccuracy: pos.coords.altitudeAccuracy ?? null,
        heading: pos.coords.heading ?? null,
        speed: pos.coords.speed ?? null,
        toJSON: () => pos.coords,
      },
      timestamp: pos.timestamp || Date.now(),
      toJSON: () => pos,
    }) as GeolocationPosition;

  navigator.geolocation.getCurrentPosition = (success, error, options) => {
    Geolocation.getCurrentPosition({
      enableHighAccuracy: options?.enableHighAccuracy ?? true,
      timeout: options?.timeout ?? 10000,
      maximumAge: options?.maximumAge ?? 0,
    })
      .then((pos) => success(toBrowserPos(pos)))
      .catch((err) => {
        error?.({
          code: 2,
          message: err instanceof Error ? err.message : String(err),
          PERMISSION_DENIED: 1,
          POSITION_UNAVAILABLE: 2,
          TIMEOUT: 3,
        } as GeolocationPositionError);
      });
  };

  navigator.geolocation.watchPosition = (success, error, options) => {
    const id = nextWatchId++;
    Geolocation.watchPosition(
      {
        enableHighAccuracy: options?.enableHighAccuracy ?? true,
        timeout: options?.timeout ?? 15000,
        maximumAge: options?.maximumAge ?? 0,
      },
      (pos, err) => {
        if (canceledWatchIds.has(id)) return;
        if (pos) {
          success(toBrowserPos(pos));
        } else if (err) {
          error?.({
            code: 2,
            message: err instanceof Error ? err.message : String(err),
            PERMISSION_DENIED: 1,
            POSITION_UNAVAILABLE: 2,
            TIMEOUT: 3,
          } as GeolocationPositionError);
        }
      }
    )
      .then((cbId) => {
        if (canceledWatchIds.delete(id)) {
          void Geolocation.clearWatch({ id: cbId });
          return;
        }
        watchHandles.set(id, cbId);
      })
      .catch(() => {
        canceledWatchIds.delete(id);
      });
    return id;
  };

  navigator.geolocation.clearWatch = (watchId: number) => {
    const cbId = watchHandles.get(watchId);
    if (cbId) {
      watchHandles.delete(watchId);
      void Geolocation.clearWatch({ id: cbId });
    } else {
      canceledWatchIds.add(watchId);
    }
  };
}

export async function handlePlaceSearch(
  searchParams: URLSearchParams,
  origFetch: typeof window.fetch
): Promise<Record<string, unknown>> {
  const q = (searchParams.get("q") || "").trim();
  const limit = searchParams.get("limit") || "5";
  if (!q) return { features: [] };

  // Support direct "lat, lon" coordinate search even 100% offline!
  const coordMatch = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (coordMatch) {
    const lat = Number.parseFloat(coordMatch[1]);
    const lon = Number.parseFloat(coordMatch[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      return {
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [lon, lat] },
            properties: { name: `GPS ${lat.toFixed(5)}, ${lon.toFixed(5)}`, city: "Direct Coordinates" },
          },
        ],
      };
    }
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5500);
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}`;
    const resp = await origFetch(url, { signal: ctl.signal });
    if (resp.ok) {
      return (await resp.json()) as Record<string, unknown>;
    }
  } catch {
    /* offline or timed out */
  } finally {
    clearTimeout(timer);
  }
  return { features: [] };
}

function compassBearing(lat1: number, lon1: number, lat2: number, lon2: number): { deg: number; dir: string } {
  const rad = Math.PI / 180;
  const dLon = (lon2 - lon1) * rad;
  const y = Math.sin(dLon) * Math.cos(lat2 * rad);
  const x =
    Math.cos(lat1 * rad) * Math.sin(lat2 * rad) -
    Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos(dLon);
  const deg = Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const dir = dirs[Math.round(deg / 45) % 8];
  return { deg, dir };
}

function formatManeuverText(step: Record<string, unknown>): string {
  const man = (step.maneuver || {}) as Record<string, unknown>;
  const type = String(man.type || "continue");
  const mod = String(man.modifier || "").replace(/_/g, " ");
  const name = String(step.name || "").trim();
  const onRoad = name ? ` onto ${name}` : "";
  if (type === "depart") return `Start${mod ? " " + mod : ""}${onRoad}`;
  if (type === "arrive") return `Arrive at destination${name ? " (" + name + ")" : ""}`;
  if (type === "turn") return `Turn ${mod || "ahead"}${onRoad}`;
  if (type === "roundabout" || type === "rotary") return `Enter roundabout${onRoad}`;
  if (type === "merge") return `Merge ${mod}${onRoad}`;
  if (type === "fork") return `Keep ${mod || "ahead"} at fork${onRoad}`;
  return `${type.charAt(0).toUpperCase() + type.slice(1)}${mod ? " " + mod : ""}${onRoad}`;
}

export async function handleTurnByTurnRoute(
  searchParams: URLSearchParams,
  origFetch: typeof window.fetch
): Promise<Record<string, unknown>> {
  const pts = searchParams.getAll("point");
  if (pts.length < 2) {
    return { message: "Select both a Start and End point first.", paths: [] };
  }
  const [lat1, lon1] = pts[0].split(",").map(Number);
  const [lat2, lon2] = pts[1].split(",").map(Number);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) {
    return { message: "Invalid route coordinates.", paths: [] };
  }

  const profile = (searchParams.get("profile") || "car").toLowerCase();
  const osmProfile = profile === "bike" ? "routed-bike" : profile === "foot" ? "routed-foot" : "routed-car";
  const osrmMode = profile === "bike" ? "bike" : profile === "foot" ? "foot" : "driving";

  const upstreams = [
    `https://routing.openstreetmap.de/${osmProfile}/route/v1/driving/${lon1},${lat1};${lon2},${lat2}?overview=full&geometries=geojson&steps=true`,
    `https://router.project-osrm.org/route/v1/${osrmMode}/${lon1},${lat1};${lon2},${lat2}?overview=full&geometries=geojson&steps=true`,
  ];

  for (const url of upstreams) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 6500);
      let resp: Response;
      try {
        resp = await origFetch(url, { signal: ctl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) continue;
      const d = (await resp.json()) as {
        routes?: Array<{
          distance: number;
          duration: number;
          geometry: { type: string; coordinates: number[][] };
          legs?: Array<{ steps?: Array<Record<string, unknown>> }>;
        }>;
      };
      const rt = d.routes?.[0];
      if (!rt || !rt.geometry) continue;

      const instructions: Array<{ text: string; distance: number }> = [];
      for (const leg of rt.legs || []) {
        for (const st of leg.steps || []) {
          instructions.push({
            text: formatManeuverText(st),
            distance: Number(st.distance || 0),
          });
        }
      }

      return {
        paths: [
          {
            distance: rt.distance,
            time: Math.round(rt.duration * 1000),
            points: rt.geometry,
            instructions,
          },
        ],
      };
    } catch {
      /* try next or fall back to offline vector bearing */
    }
  }

  // 100% Offline Backcountry / Field Bearing Fallback (computes 32 intermediate points so local DEM ascent/descent still works!)
  const distKm = haversineKm(lat1, lon1, lat2, lon2);
  const distM = distKm * 1000.0;
  const speedMps = profile === "foot" ? 1.35 : profile === "bike" ? 4.8 : 13.4;
  const { deg, dir } = compassBearing(lat1, lon1, lat2, lon2);
  const coords: Array<[number, number]> = [];
  for (let i = 0; i <= 32; i++) {
    const t = i / 32;
    coords.push([lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t]);
  }

  return {
    paths: [
      {
        distance: distM,
        time: Math.round((distM / speedMps) * 1000),
        points: { type: "LineString", coordinates: coords },
        instructions: [
          { text: `[Offline Direct Bearing] Head ${dir} (${deg}°) toward target`, distance: distM },
          { text: "Arrive at target coordinates", distance: 0 },
        ],
      },
    ],
  };
}
