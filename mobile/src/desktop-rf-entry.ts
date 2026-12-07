import { RfWorkerClient, type RfDisplayOptions, type SplatOverlayState } from "./rf-worker-client";
import { normalizeRfLiveWindowSec, type RfInputNode, type RfTraceInput } from "./rf-solver-core";

export interface DesktopRfPublicAPI {
  getRfOptions: () => RfDisplayOptions;
  setRfOptions: (opts: Partial<RfDisplayOptions>) => Promise<void>;
  getLiveWindowSec: () => number | null;
  setLiveWindowSec: (winSec: number | string | null) => Promise<void>;
  setViewMode: (mode: RfDisplayOptions["viewMode"]) => Promise<void>;
  setRfViewMode: (mode: RfDisplayOptions["viewMode"]) => Promise<void>;
  setTxScope: (scope: RfDisplayOptions["scopeMode"]) => Promise<void>;
  setRfTxScope: (scope: RfDisplayOptions["scopeMode"]) => Promise<void>;
  setContours: (on: boolean) => Promise<void>;
  setRfContours: (on: boolean) => Promise<void>;
  getRasterOpacity: () => number;
  setRasterOpacity: (opacity: number) => void;
  getRfOpacity: () => number;
  setRfOpacity: (opacity: number) => void;
  getFocusNode: () => string | null;
  setFocusNode: (nodeId: string | null) => Promise<void>;
  getRfFocusNode: () => string | null;
  setRfFocusNode: (nodeId: string | null) => Promise<void>;
  syncSplatVisibility: () => void;
  requestSolve: () => Promise<void>;
  onSplatUpdated: (cb: (state: SplatOverlayState | null) => void) => void;
  getSplatState: () => SplatOverlayState | null;
}

declare global {
  interface Window {
    MeshMapsDesktopRF?: DesktopRfPublicAPI;
    __mmGetRfInput?: () =>
      | {
          nodes?: unknown[];
          traces?: Record<string, unknown>;
          liveWindowSec?: number | string | null;
        }
      | null
      | undefined;
    map?: unknown;
  }
}

(() => {
  // Android standalone uses window.MeshMapsNative exclusively
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wAny = window as any;
  if (wAny.Capacitor?.isNativePlatform?.() || wAny.MeshMapsNative) {
    return;
  }

  const rfClient = new RfWorkerClient();
  let lastNodes: RfInputNode[] = [];
  let lastTraces: Record<string, RfTraceInput> = {};
  let syncInFlight = false;
  let syncQueued = false;
  let lastObservedDomWinVal: string | null = (() => {
    try {
      const sel = document.getElementById("selLiveWin") as HTMLSelectElement | null;
      return sel ? sel.value : null;
    } catch {
      return null;
    }
  })();

  const syncDomLiveWindowIfChanged = (): boolean => {
    try {
      const sel = document.getElementById("selLiveWin") as HTMLSelectElement | null;
      if (sel && sel.value !== lastObservedDomWinVal) {
        lastObservedDomWinVal = sel.value;
        return rfClient.setLiveWindowSec(sel.value);
      }
    } catch {
      /* ignore */
    }
    return false;
  };

  const ensureMapRef = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    if (!w.__mmMap && w.map && typeof w.map.getSource === "function") {
      w.__mmMap = w.map;
    }
    return w.__mmMap || null;
  };

  const normalizeNodes = (rawList: unknown): RfInputNode[] => {
    if (!Array.isArray(rawList)) return [];
    const out: RfInputNode[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const n = item as Record<string, unknown>;
      const lat = Number(n.lat ?? n.latitude);
      const lon = Number(n.lon ?? n.lng ?? n.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || (Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4)) {
        continue;
      }
      const id = String(n.id ?? n.nodeId ?? (typeof n.num === "number" ? `!${n.num.toString(16).padStart(8, "0")}` : "")).trim();
      if (!id) continue;
      out.push({
        id,
        num: typeof n.num === "number" ? n.num : undefined,
        name: typeof n.name === "string" ? n.name : typeof n.longName === "string" ? n.longName : undefined,
        shortName: typeof n.shortName === "string" ? n.shortName : typeof n.short === "string" ? n.short : undefined,
        lat,
        lon,
        alt: typeof n.alt === "number" ? n.alt : typeof n.altitude === "number" ? n.altitude : undefined,
        role: typeof n.role === "string" ? n.role : undefined,
        lastHeard: typeof n.lastHeard === "number" ? n.lastHeard : typeof n.last_heard === "number" ? n.last_heard : undefined,
        ageSec: typeof n.ageSec === "number" ? n.ageSec : undefined,
        snr: typeof n.snr === "number" ? n.snr : null,
        hopsAway: typeof n.hopsAway === "number" ? n.hopsAway : typeof n.hops_away === "number" ? n.hops_away : null,
        isLocalActive: Boolean(n.isLocalActive ?? n.is_local ?? n.isLocal),
        isKing: Boolean(n.isKing ?? n.is_king),
        txDbm: typeof n.txDbm === "number" ? n.txDbm : typeof n.tx_dbm === "number" ? n.tx_dbm : undefined,
      });
    }
    return out;
  };

  const normalizeTraces = (rawTraces: unknown): Record<string, RfTraceInput> => {
    if (!rawTraces || typeof rawTraces !== "object") return {};
    const out: Record<string, RfTraceInput> = {};
    for (const [k, val] of Object.entries(rawTraces as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const t = val as Record<string, unknown>;
      const snrArr = Array.isArray(t.snrs) ? t.snrs : Array.isArray(t.snrTowards) ? t.snrTowards : undefined;
      out[k] = {
        destId: typeof t.destId === "string" ? t.destId : typeof t.to === "string" ? t.to : typeof t.dest === "string" ? t.dest : k,
        status:
          typeof t.status === "string" && t.status
            ? t.status
            : Array.isArray(t.path) && t.path.length >= 2
            ? "traced"
            : undefined,
        path: Array.isArray(t.path) ? t.path.map(String) : undefined,
        snrs: snrArr ? snrArr.map(Number) : undefined,
        ts: typeof t.ts === "number" ? t.ts : typeof t.updated === "number" ? t.updated : undefined,
        updated: typeof t.updated === "number" ? t.updated : undefined,
      };
    }
    return out;
  };

  const pullLiveState = async (): Promise<{ nodes: RfInputNode[]; traces: Record<string, RfTraceInput> }> => {
    syncDomLiveWindowIfChanged();
    try {
      const direct = window.__mmGetRfInput?.();
      if (direct && Array.isArray(direct.nodes)) {
        if ("liveWindowSec" in direct && direct.liveWindowSec !== undefined) {
          rfClient.setLiveWindowSec(direct.liveWindowSec);
        }
        const nodes = normalizeNodes(direct.nodes);
        const traces = normalizeTraces(direct.traces || {});
        if (nodes.length > 0) {
          lastNodes = nodes;
          lastTraces = traces;
          return { nodes, traces };
        }
      }
    } catch {
      /* fallback to /api/map-state */
    }

    try {
      const resp = await fetch("./api/map-state", { cache: "no-store" });
      if (resp.ok) {
        const data = (await resp.json()) as Record<string, unknown>;
        const nodes = normalizeNodes(data.nodes);
        const traces = normalizeTraces(data.traces);
        if (nodes.length > 0) {
          lastNodes = nodes;
          lastTraces = traces;
          return { nodes, traces };
        }
      }
    } catch {
      /* retain last known state */
    }

    return { nodes: lastNodes, traces: lastTraces };
  };

  const runCoverageSync = async (): Promise<void> => {
    if (syncInFlight) {
      syncQueued = true;
      return;
    }
    syncInFlight = true;
    try {
      ensureMapRef();
      const { nodes, traces } = await pullLiveState();
      if (nodes.length === 0) return;
      await rfClient.ensureFreshCoverage(nodes, traces);
      ensureMapRef();
      rfClient.applySplatToMapLibre();
    } finally {
      syncInFlight = false;
      if (syncQueued) {
        syncQueued = false;
        void runCoverageSync();
      }
    }
  };

  rfClient.onSplatUpdated((state) => {
    ensureMapRef();
    const detail = state ?? {
      cleared: true,
      calibration: {
        emitterCount: 0,
        viewMode: rfClient.viewMode,
        scopeMode: rfClient.scopeMode,
        contoursOn: rfClient.contoursOn,
        liveWindowSec: rfClient.liveWindowSec,
      },
    };
    window.dispatchEvent(new CustomEvent("mm-splat-updated", { detail }));
  });

  const api: DesktopRfPublicAPI = {
    getRfOptions: () => rfClient.getRfOptions(),
    setRfOptions: async (opts: Partial<RfDisplayOptions>) => {
      const changed = rfClient.setRfOptions(opts);
      if (changed) {
        await runCoverageSync();
      }
    },
    getLiveWindowSec: () => rfClient.getLiveWindowSec(),
    setLiveWindowSec: async (winSec: number | string | null) => {
      const norm = normalizeRfLiveWindowSec(winSec);
      const changed = rfClient.setLiveWindowSec(norm);
      try {
        const sel = document.getElementById("selLiveWin") as HTMLSelectElement | null;
        if (sel) {
          const targetVal = norm === null ? "all" : String(norm);
          const hasOpt = Array.from(sel.options).some((o) => o.value === targetVal);
          if (hasOpt && sel.value !== targetVal) {
            sel.value = targetVal;
          }
          lastObservedDomWinVal = sel.value;
        }
      } catch {
        /* ignore */
      }
      if (changed || !rfClient.getLatestSplatOverlay()) {
        await runCoverageSync();
      }
    },
    setViewMode: async (mode) => {
      await api.setRfOptions({ viewMode: mode });
    },
    setRfViewMode: async (mode) => {
      await api.setRfOptions({ viewMode: mode });
    },
    setTxScope: async (scope) => {
      if (scope !== "my_radio" && rfClient.focusNodeId) {
        rfClient.setFocusNode(null);
      }
      await api.setRfOptions({ scopeMode: scope });
    },
    setRfTxScope: async (scope) => {
      await api.setTxScope(scope);
    },
    setContours: async (on) => {
      await api.setRfOptions({ contoursOn: Boolean(on) });
    },
    setRfContours: async (on) => {
      await api.setContours(on);
    },
    getRasterOpacity: () => rfClient.rasterOpacity,
    setRasterOpacity: (opacity: number) => {
      ensureMapRef();
      rfClient.setRasterOpacity(opacity);
    },
    getRfOpacity: () => rfClient.rasterOpacity,
    setRfOpacity: (opacity: number) => {
      ensureMapRef();
      rfClient.setRasterOpacity(opacity);
    },
    getFocusNode: () => rfClient.focusNodeId,
    setFocusNode: async (nodeId: string | null) => {
      rfClient.setFocusNode(nodeId);
      if (!nodeId && rfClient.scopeMode === "my_radio") {
        rfClient.setRfOptions({ scopeMode: "reachable" });
        document.querySelectorAll("#mmRfScopeSeg .mm-rf-seg-btn").forEach((b) => {
          const val = b.getAttribute("data-rf-scope") ?? b.getAttribute("data-rf-sc");
          b.classList.toggle("active", val === "reachable");
        });
      }
      await runCoverageSync();
    },
    getRfFocusNode: () => rfClient.focusNodeId,
    setRfFocusNode: async (nodeId: string | null) => {
      await api.setFocusNode(nodeId);
    },
    syncSplatVisibility: () => {
      ensureMapRef();
      rfClient.applySplatToMapLibre();
    },
    requestSolve: async () => {
      await runCoverageSync();
    },
    onSplatUpdated: (cb: (state: SplatOverlayState | null) => void) => {
      rfClient.onSplatUpdated(cb);
    },
    getSplatState: () => rfClient.getLatestSplatOverlay(),
  };

  window.MeshMapsDesktopRF = api;

  const scheduleInitialAndPeriodicSync = () => {
    setTimeout(() => void runCoverageSync(), 850);
    setTimeout(() => void runCoverageSync(), 2400);
    setInterval(() => {
      if (!document.hidden) {
        void runCoverageSync();
      }
    }, 8000);
  };

  window.addEventListener("mm-trace-state-changed", () => {
    setTimeout(() => void runCoverageSync(), 180);
  });
  window.addEventListener("mm-map-state-updated", () => {
    setTimeout(() => void runCoverageSync(), 180);
  });
  window.addEventListener("mm-live-window-changed", () => {
    if (syncDomLiveWindowIfChanged() || !rfClient.getLatestSplatOverlay()) {
      void runCoverageSync();
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleInitialAndPeriodicSync);
  } else {
    scheduleInitialAndPeriodicSync();
  }
})();