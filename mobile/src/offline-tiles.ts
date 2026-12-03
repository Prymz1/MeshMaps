import { PMTiles, Protocol, type RangeResponse, type Source } from "pmtiles";

const IDB_NAME = "meshmaps_pmtiles_db";
const STORE_NAME = "archives";

class BlobSliceSource implements Source {
  constructor(private readonly key: string, private readonly blob: Blob) {}

  getKey(): string {
    return this.key;
  }

  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const slice = this.blob.slice(offset, offset + length);
    const data = await slice.arrayBuffer();
    return { data };
  }
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class OfflineTileManager {
  private protocol = new Protocol();
  private loadedArchives = new Map<string, PMTiles>();
  private protocolRegistered = false;

  public async init(): Promise<void> {
    // Register Service Worker on https://localhost for offline DEM & basemap tile caching
    if ("serviceWorker" in navigator) {
      try {
        await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      } catch {
        /* ignore if unavailable */
      }
    }

    // Restore any saved regional .pmtiles File/Blob from IndexedDB
    let db: IDBDatabase | null = null;
    try {
      db = await openIdb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const keysReq = store.getAllKeys();
      const keys: IDBValidKey[] = await new Promise((res, rej) => {
        keysReq.onsuccess = () => res(keysReq.result);
        keysReq.onerror = () => rej(keysReq.error);
      });
      for (const k of keys) {
        const valReq = store.get(k);
        const blob: Blob | undefined = await new Promise((res) => {
          valReq.onsuccess = () => res(valReq.result);
          valReq.onerror = () => res(undefined);
        });
        if (blob instanceof Blob) {
          const name = String(k);
          const pmt = new PMTiles(new BlobSliceSource(name, blob));
          this.protocol.add(pmt);
          this.loadedArchives.set(name, pmt);
        }
      }
    } catch {
      /* ignore empty IDB */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }

    this.tryHookMapLibre();
  }

  public tryHookMapLibre(): void {
    const ml = (window as unknown as { maplibregl?: { addProtocol?: (scheme: string, fn: unknown) => void } }).maplibregl;
    if (ml && typeof ml.addProtocol === "function" && !this.protocolRegistered) {
      ml.addProtocol("pmtiles", this.protocol.tile);
      this.protocolRegistered = true;
    }
  }

  public async importPmtilesBlob(file: File): Promise<{ name: string; sizeMb: number }> {
    const cleanName =
      file.name
        .replace(/\.pmtiles$/i, "")
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .slice(0, 64) || "offline-region";
    // Materialize into an IndexedDB-owned Blob so ephemeral Android SAF content:// URI grants never expire across restarts
    const rawBuf = await file.arrayBuffer();
    const ownedBlob = new Blob([rawBuf], { type: "application/octet-stream" });
    const db = await openIdb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(ownedBlob, cleanName);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    this.protocol.tiles.delete(cleanName);
    const pmt = new PMTiles(new BlobSliceSource(cleanName, ownedBlob));
    this.protocol.add(pmt);
    this.loadedArchives.set(cleanName, pmt);
    this.tryHookMapLibre();
    return { name: cleanName, sizeMb: Math.round((ownedBlob.size / (1024 * 1024)) * 10) / 10 };
  }

  public async clearPmtilesArchives(): Promise<void> {
    const db = await openIdb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    for (const name of this.loadedArchives.keys()) {
      this.protocol.tiles.delete(name);
    }
    this.loadedArchives.clear();
  }

  public getArchiveNames(): string[] {
    return Array.from(this.loadedArchives.keys());
  }

  public async getTileBytes(archiveName: string, z: number, x: number, y: number): Promise<ArrayBuffer | null> {
    const pmt = this.loadedArchives.get(archiveName);
    if (!pmt) return null;
    const zxy = await pmt.getZxy(z, x, y);
    return zxy ? zxy.data : null;
  }

  public async getCacheStats(): Promise<{ demTiles: number; basemapAssets: number; pmtilesArchives: string[] }> {
    let demTiles = 0;
    let basemapAssets = 0;
    try {
      if ("caches" in window) {
        const demC = await caches.open("meshmaps-dem-v1");
        demTiles = (await demC.keys()).length;
        const bmC = await caches.open("meshmaps-basemap-v1");
        basemapAssets = (await bmC.keys()).length;
      }
    } catch {
      /* ignore */
    }
    return { demTiles, basemapAssets, pmtilesArchives: this.getArchiveNames() };
  }

  /** Pre-caches z=10 & z=11 Terrarium DEM tiles around (lat, lon) (~35km radius) for 100% offline RF & 3D terrain. */
  public async precacheRegionDem(centerLat: number, centerLon: number): Promise<{ fetched: number; total: number }> {
    const coords: Array<[number, number, number]> = [];
    for (const z of [10, 11]) {
      const n = 2 ** z;
      const wrappedLon = ((((centerLon + 180) % 360) + 360) % 360) - 180;
      const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, centerLat));
      const cx = Math.max(0, Math.min(n - 1, Math.floor(((wrappedLon + 180) / 360) * n)));
      const latRad = (clampedLat * Math.PI) / 180;
      const cy = Math.max(0, Math.min(n - 1, Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)));
      const span = z === 10 ? 2 : 3;
      for (let dy = -span; dy <= span; dy++) {
        const ty = cy + dy;
        if (ty < 0 || ty >= n) continue;
        for (let dx = -span; dx <= span; dx++) {
          const tx = ((cx + dx) % n + n) % n;
          coords.push([z, tx, ty]);
        }
      }
    }
    let fetched = 0;
    for (const [z, x, y] of coords) {
      try {
        const r = await fetch(`/tiles/terrain-us/${z}/${x}/${y}`);
        if (r.ok && !r.headers.get("X-MeshMaps-Offline-Fallback")) {
          fetched += 1;
        }
      } catch {
        /* continue */
      }
    }
    return { fetched, total: coords.length };
  }
}
