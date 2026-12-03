const DEM_CACHE = "meshmaps-dem-v1";
const BASEMAP_CACHE = "meshmaps-basemap-v1";
const MAX_DEM_ENTRIES = 1600;
const MAX_BASEMAP_ENTRIES = 4000;
let demWritesSinceTrim = 0;
let baseWritesSinceTrim = 0;

// Valid 256x256 flat-0m Terrarium PNG fallback when offline & uncached (R=128, G=0, B=0 -> 0m elevation; WebWorker createImageBitmap safe)
const ZERO_DEM_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAAB+0lEQVR42u3TQQkAAAjAwEU3un8reHAJBmsK3pIAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgAJMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAyAASTAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADADHAnGpB4FDLHHvAAAAAElFTkSuQmCC";
const ZERO_DEM_BYTES = Uint8Array.from(atob(ZERO_DEM_PNG_B64), (c) => c.charCodeAt(0));

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const dropCount = keys.length - maxEntries + Math.floor(maxEntries * 0.08);
    for (let i = 0; i < dropCount; i++) {
      await cache.delete(keys[i]);
    }
  } catch {
    /* ignore */
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keep = new Set([DEM_CACHE, BASEMAP_CACHE]);
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith("meshmaps-") && !keep.has(k))
            .map((k) => caches.delete(k))
        );
      } catch {
        /* ignore */
      }
      await self.clients.claim();
    })()
  );
});

async function handleDemTile(request, z, x, y) {
  const cache = await caches.open(DEM_CACHE);
  const keyReq = new Request(`${self.location.origin}/tiles/terrain-us/${z}/${x}/${y}`);
  const hit = await cache.match(keyReq);
  if (hit) return hit;

  const upstream = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  try {
    const resp = await fetch(upstream, { mode: "cors" });
    if (resp.ok) {
      const cloned = resp.clone();
      cache.put(keyReq, cloned).then(() => {
        if (++demWritesSinceTrim >= 40) {
          demWritesSinceTrim = 0;
          void trimCache(cache, MAX_DEM_ENTRIES);
        }
      }).catch(() => {});
      return resp;
    }
  } catch {
    /* offline fallback */
  }
  return new Response(ZERO_DEM_BYTES, {
    status: 200,
    headers: { "Content-Type": "image/png", "X-MeshMaps-Offline-Fallback": "1" },
  });
}

async function handleBasemapAsset(request) {
  const cache = await caches.open(BASEMAP_CACHE);
  const isFreshPreferred = request.url.includes("/styles/") || request.url.includes("/sprite");
  if (!isFreshPreferred) {
    const hit = await cache.match(request);
    if (hit) return hit;
  }
  try {
    const resp = await fetch(request);
    if (resp.ok) {
      cache.put(request, resp.clone()).then(() => {
        if (++baseWritesSinceTrim >= 50) {
          baseWritesSinceTrim = 0;
          void trimCache(cache, MAX_BASEMAP_ENTRIES);
        }
      }).catch(() => {});
    }
    return resp;
  } catch {
    const fallback = await cache.match(request);
    if (fallback) return fallback;
    return new Response("", { status: 504 });
  }
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // 1. Intercept Terrarium DEM elevation tiles (used by both MapLibre 3D & RF Web Worker)
  const demMatch = url.pathname.match(/^\/tiles\/terrain-us\/(\d+)\/(\d+)\/(\d+)$/);
  if (demMatch) {
    event.respondWith(handleDemTile(event.request, demMatch[1], demMatch[2], demMatch[3]));
    return;
  }

  // 2. Cache OpenFreeMap & ArcGIS basemap tiles, styles, glyphs, and sprites for offline field use
  if (
    url.hostname.endsWith("openfreemap.org") ||
    url.hostname.endsWith("arcgisonline.com")
  ) {
    event.respondWith(handleBasemapAsset(event.request));
  }
});
