import { Capacitor } from "@capacitor/core";
import { StandaloneRadioManager, type ChatMessage, type MeshNodeRecord, type RadioEntry } from "./ble-radio-manager";
import { OfflineTileManager } from "./offline-tiles";
import { RfWorkerClient, type RfDisplayOptions, type SplatOverlayState } from "./rf-worker-client";
import { installFoldableMobileUX } from "./foldable-ux";
import { handlePlaceSearch, handleTurnByTurnRoute, installNativeGeolocationShim } from "./gps-routing";
import type { RfInputNode } from "./rf-solver-core";
import { MeshMapsSweep } from "./sweep-plugin";

export interface NativePublicAPI {
  version: string;
  isNative: boolean;
  platform: string;
  getStatus: () => Record<string, unknown>;
  getNodes: () => MeshNodeRecord[];
  getChats: () => ChatMessage[];
  getChannels: () => Array<{ index: number; name: string }>;
  scanBle: (durationMs?: number) => Promise<RadioEntry[]>;
  connectBle: (addr: string, name?: string) => Promise<void>;
  connectTcp: (hostPort: string, name?: string) => Promise<void>;
  disconnect: () => Promise<void>;
  clearRadioCache: (addr: string) => Promise<void>;
  sendChat: (text: string, channel?: number, destId?: string) => Promise<boolean>;
  getTileCacheStats: () => Promise<{ demTiles: number; basemapAssets: number; pmtilesArchives: string[] }>;
  precacheCurrentDem: () => Promise<{ fetched: number; total: number }>;
  importPmtiles: (file: File) => Promise<{ name: string; sizeMb: number }>;
  clearPmtiles: () => Promise<void>;
  ensurePmtilesProtocol: () => void;
  shareCsv: (fileName: string, content: string) => Promise<{ ok: boolean }>;
  getLogs: (sinceSeq?: number) => { seq: number; lines: Array<{ seq: number; text: string }> };
  getSplatState: () => SplatOverlayState | null;
  onSplatUpdated: (cb: (state: SplatOverlayState | null) => void) => void;
  setRfFocusNode: (nodeId: string | null) => Promise<void>;
  getRfFocusNode: () => string | null;
  setFocusNode: (nodeId: string | null) => Promise<void>;
  getFocusNode: () => string | null;
  setRfOptions: (opts: Partial<RfDisplayOptions>) => Promise<void>;
  getRfOptions: () => RfDisplayOptions;
  setRfOpacity: (opacity: number) => void;
  getRfOpacity: () => number;
  setRasterOpacity: (opacity: number) => void;
  getRasterOpacity: () => number;
  syncSplatVisibility: () => void;
  requestSolve: () => Promise<void>;
  getBridgeInfo: () => Promise<{ tcpRelayEnabled: boolean }>;
  setTcpRelay: (enabled: boolean) => Promise<{ tcpRelayEnabled: boolean }>;
}

declare global {
  interface Window {
    MeshMapsNative?: NativePublicAPI;
    openMeshMapsView?: (view: string) => void;
    __mmMap?: { getCenter?: () => { lat: number; lng: number }; resize?: () => void };
    __mmHandleAndroidBack?: () => boolean;
    __mmCollapseCoverSheet?: () => boolean;
  }
}

const APP_VERSION = "v3.8.0";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    },
  });
}

async function readJsonBody(input: RequestInfo | URL, init?: RequestInit): Promise<Record<string, unknown>> {
  try {
    if (init?.body && typeof init.body === "string") {
      return JSON.parse(init.body);
    }
    if (input instanceof Request) {
      const txt = await input.clone().text();
      if (txt) return JSON.parse(txt);
    }
  } catch {
    /* ignore */
  }
  return {};
}

function toRfNodes(
  nodes: MeshNodeRecord[],
  fallbackGps?: { lat: number | null; lon: number | null }
): RfInputNode[] {
  const out: RfInputNode[] = [];
  let hasActiveWithGps = false;
  for (const n of nodes) {
    let lat = n.lat;
    let lon = n.lon;
    const validCoord = typeof lat === "number" && typeof lon === "number" && !(lat === 0 && lon === 0);
    if (!validCoord && n.isLocalActive && fallbackGps && typeof fallbackGps.lat === "number" && typeof fallbackGps.lon === "number") {
      lat = fallbackGps.lat;
      lon = fallbackGps.lon;
    }
    if (typeof lat === "number" && typeof lon === "number" && !(lat === 0 && lon === 0)) {
      if (n.isLocalActive) hasActiveWithGps = true;
      out.push({
        id: n.id,
        num: n.num,
        name: n.name,
        shortName: n.shortName,
        lat,
        lon,
        alt: n.alt,
        role: n.role,
        lastHeard: n.lastHeard,
        snr: n.snr,
        hopsAway: n.hopsAway,
        isLocalActive: n.isLocalActive,
        isKing: n.isKing,
      });
    }
  }
  if (!hasActiveWithGps && fallbackGps && typeof fallbackGps.lat === "number" && typeof fallbackGps.lon === "number") {
    out.unshift({
      id: "!localgps",
      name: "My Phone GPS",
      shortName: "MYGPS",
      lat: fallbackGps.lat,
      lon: fallbackGps.lon,
      role: "CLIENT",
      isLocalActive: true,
    });
  }
  return out;
}

let bridgeAuthToken = "";
let bridgeInfoPromise: Promise<void> | null = null;

function ensureBridgeTokenReady(): Promise<void> {
  if (bridgeAuthToken) return Promise.resolve();
  if (!bridgeInfoPromise) {
    bridgeInfoPromise = MeshMapsSweep.getBridgeInfo()
      .then((info) => {
        if (info?.authToken) {
          bridgeAuthToken = info.authToken;
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!bridgeAuthToken) bridgeInfoPromise = null;
      });
  }
  return bridgeInfoPromise;
}

function buildMeshWebUrl(recoverTs?: number): string {
  const qs = new URLSearchParams();
  if (bridgeAuthToken) qs.set("mm_token", bridgeAuthToken);
  if (recoverTs) qs.set("recover", String(recoverTs));
  const q = qs.toString();
  return q ? `http://127.0.0.1:8450/?${q}` : "http://127.0.0.1:8450/";
}

function lockWorkspaceFrameUrls(): void {
  let rawOpenFn: ((view: string) => void) | undefined;
  let meshWebBootStartMs = 0;
  let meshWebLastAliveMs = 0;
  let meshWebRecovering = false;

  window.addEventListener("message", (ev) => {
    if (ev.origin !== "http://127.0.0.1:8450") return;
    if (ev?.data?.type === "mm-meshweb-alive") {
      meshWebLastAliveMs = Date.now();
    }
  });

  const bindMeshWebGuard = (fMw: HTMLIFrameElement) => {
    const guardMw = new MutationObserver(() => {
      const cur = fMw.getAttribute("src") || "";
      if (cur && !cur.startsWith("http://127.0.0.1:8450")) {
        meshWebBootStartMs = Date.now();
        meshWebLastAliveMs = Date.now();
        if (bridgeAuthToken) {
          fMw.setAttribute("src", buildMeshWebUrl());
        } else {
          void ensureBridgeTokenReady().then(() => {
            meshWebBootStartMs = Date.now();
            meshWebLastAliveMs = Date.now();
            fMw.setAttribute("src", buildMeshWebUrl());
          });
        }
      }
    });
    guardMw.observe(fMw, { attributes: true, attributeFilter: ["src"] });
    const stripClamp = new MutationObserver(() => {
      if (fMw.style.height || fMw.style.maxHeight) {
        fMw.style.removeProperty("height");
        fMw.style.removeProperty("max-height");
      }
    });
    stripClamp.observe(fMw, { attributes: true, attributeFilter: ["style"] });
  };

  const recoverMeshWebFrame = (keepActive: boolean) => {
    if (meshWebRecovering) return;
    const oldFrame = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
    if (!oldFrame || !oldFrame.parentElement) return;
    meshWebRecovering = true;
    meshWebBootStartMs = Date.now();
    meshWebLastAliveMs = Date.now();

    const fresh = document.createElement("iframe");
    fresh.id = "mmFrameMeshWeb";
    fresh.className = keepActive ? "mm-ws-frame active" : "mm-ws-frame";
    fresh.title = "Meshtastic Web Client";
    fresh.setAttribute("src", buildMeshWebUrl(meshWebBootStartMs));
    oldFrame.parentElement.replaceChild(fresh, oldFrame);
    bindMeshWebGuard(fresh);
    setTimeout(() => {
      meshWebRecovering = false;
    }, 2500);
  };

  const verifyMeshWebAlive = () => {
    const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
    if (!fMw || meshWebRecovering) return;
    const now = Date.now();
    if (!meshWebBootStartMs || now - meshWebBootStartMs < 4800) return;
    const pingSentAt = now;
    try {
      fMw.contentWindow?.postMessage({ type: "mm-meshweb-ping", ts: pingSentAt }, "http://127.0.0.1:8450");
    } catch {
      recoverMeshWebFrame(fMw.classList.contains("active"));
      return;
    }
    setTimeout(() => {
      const cur = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
      if (!cur || meshWebRecovering) return;
      if (meshWebLastAliveMs < pingSentAt - 200) {
        recoverMeshWebFrame(cur.classList.contains("active"));
      }
    }, 750);
  };

  setInterval(() => {
    const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
    if (fMw && fMw.classList.contains("active") && !document.hidden) {
      verifyMeshWebAlive();
    }
  }, 6000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
      if (fMw && fMw.classList.contains("active")) {
        verifyMeshWebAlive();
      }
    }
  });

  const rewriteFramesForView = (view: string) => {
    const fSw = document.getElementById("mmFrameSwitcher") as HTMLIFrameElement | null;
    const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
    const ws = document.getElementById("mmWorkspace");
    const dd = document.getElementById("mmNavDropdown");
    const btn = document.getElementById("mmHamburgerBtn");

    if (dd) dd.classList.remove("open");
    if (btn) btn.classList.remove("open");

    document.querySelectorAll(".mm-nav-item").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-mm-view") === view);
    });
    document.querySelectorAll(".mm-ws-tab[data-mm-tab]").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-mm-tab") === view);
    });

    if (view === "map") {
      ws?.classList.remove("active");
      fSw?.classList.remove("active");
      fMw?.classList.remove("active");
      window.__mmMap?.resize?.();
      return;
    }

    ws?.classList.add("active");
    if (view === "switcher") {
      if (fSw) {
        if (!fSw.getAttribute("src")?.includes("mobile-switcher.html")) {
          fSw.setAttribute("src", "./mobile-switcher.html");
        }
        fSw.classList.add("active");
      }
      fMw?.classList.remove("active");
    } else if (view === "meshtastic") {
      if (fMw) {
        const curSrc = fMw.getAttribute("src") || "";
        const missingToken = Boolean(bridgeAuthToken && !curSrc.includes("mm_token="));
        if (!curSrc.startsWith("http://127.0.0.1:8450") || missingToken) {
          meshWebBootStartMs = Date.now();
          meshWebLastAliveMs = Date.now();
          if (bridgeAuthToken) {
            fMw.setAttribute("src", buildMeshWebUrl());
          } else {
            void ensureBridgeTokenReady().then(() => {
              meshWebBootStartMs = Date.now();
              meshWebLastAliveMs = Date.now();
              fMw.setAttribute("src", buildMeshWebUrl());
            });
          }
        } else {
          if (!meshWebBootStartMs) {
            meshWebBootStartMs = Date.now();
            meshWebLastAliveMs = Date.now();
          }
          verifyMeshWebAlive();
        }
        fMw.classList.add("active");
      }
      fSw?.classList.remove("active");
    }
  };

  // Intercept window.openMeshMapsView assignment so ui/index.html's async init() cannot overwrite our native URLs!
  try {
    Object.defineProperty(window, "openMeshMapsView", {
      configurable: true,
      enumerable: true,
      get() {
        return (view: string) => {
          rewriteFramesForView(view || "map");
        };
      },
      set(fn: (view: string) => void) {
        rawOpenFn = fn;
        void rawOpenFn;
      },
    });
  } catch {
    window.openMeshMapsView = rewriteFramesForView;
  }

  // Also guard iframe src attributes directly against any direct ./bridge/ or :8450/:8650 assignments
  const attachIframeGuards = () => {
    const fSw = document.getElementById("mmFrameSwitcher") as HTMLIFrameElement | null;
    const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
    const extLink = document.getElementById("mmExtMeshLink") as HTMLAnchorElement | null;
    if (extLink) extLink.style.display = "none";

    if (fSw) {
      const guardSw = new MutationObserver(() => {
        const cur = fSw.getAttribute("src") || "";
        if (cur && !cur.includes("mobile-switcher.html")) {
          fSw.setAttribute("src", "./mobile-switcher.html");
        }
      });
      guardSw.observe(fSw, { attributes: true, attributeFilter: ["src"] });
    }
    if (fMw) {
      bindMeshWebGuard(fMw);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachIframeGuards);
  } else {
    attachIframeGuards();
  }
}

function installNativeStandaloneTransport(): void {
  // Prevent any accidental nested SPA iframe recursion immediately
  if (window.self !== window.top) {
    window.location.replace("./mobile-switcher.html");
    return;
  }

  lockWorkspaceFrameUrls();
  installNativeGeolocationShim();

  const radio = new StandaloneRadioManager();
  const tiles = new OfflineTileManager();
  const rfClient = new RfWorkerClient();

  installFoldableMobileUX();
  void radio.init();
  void tiles.init();

  // Push live BLE/TCP radio updates (heard now, position, telemetry, traces) onto the map in <1s instead of waiting 30s!
  let liveMapSyncTimer: ReturnType<typeof setTimeout> | null = null;
  radio.onStateChanged(() => {
    if (liveMapSyncTimer) return;
    liveMapSyncTimer = setTimeout(() => {
      liveMapSyncTimer = null;
      const w = window as unknown as { __mmTriggerLiveMapSync?: () => void };
      if (typeof w.__mmTriggerLiveMapSync === "function") {
        w.__mmTriggerLiveMapSync();
      }
    }, 650);
  });

  rfClient.onSplatUpdated((st) => {
    window.dispatchEvent(new CustomEvent("mm-splat-updated", { detail: st }));
  });

  window.MeshMapsNative = {
    version: APP_VERSION,
    isNative: true,
    platform: Capacitor.getPlatform(),
    getStatus: () => radio.getStatusPayload(),
    getNodes: () => radio.getNodesArray(),
    getChats: () => radio.chatMessages,
    getChannels: () => radio.getChannelsList(),
    scanBle: (ms) => radio.scanBleRadios(ms),
    connectBle: (addr, name) => radio.connectBle(addr, name),
    connectTcp: (hp, name) => radio.connectTcp(hp, name),
    disconnect: () => radio.disconnectCurrent(),
    clearRadioCache: (addr) => radio.clearRadioCache(addr),
    sendChat: (txt, ch, dst) => radio.sendChatMessage(txt, ch, dst),
    getTileCacheStats: () => tiles.getCacheStats(),
    precacheCurrentDem: () => {
      const c = window.__mmMap?.getCenter?.();
      const lat = c?.lat ?? radio.clientGps.lat ?? 43.18;
      const lon = c?.lng ?? radio.clientGps.lon ?? -77.56;
      return tiles.precacheRegionDem(lat, lon);
    },
    importPmtiles: (file) => tiles.importPmtilesBlob(file),
    clearPmtiles: () => tiles.clearPmtilesArchives(),
    ensurePmtilesProtocol: () => tiles.tryHookMapLibre(),
    shareCsv: (fileName, content) => MeshMapsSweep.shareCsv({ fileName, content }),
    getLogs: (sinceSeq = 0) => radio.getLogsSince(sinceSeq),
    getSplatState: () => rfClient.getLatestSplatOverlay(),
    onSplatUpdated: (cb) => rfClient.onSplatUpdated(cb),
    getFocusNode: () => rfClient.focusNodeId,
    setFocusNode: async (nodeId: string | null) => {
      await window.MeshMapsNative?.setRfFocusNode(nodeId);
    },
    getRasterOpacity: () => rfClient.rasterOpacity,
    setRasterOpacity: (opacity: number) => rfClient.setRasterOpacity(opacity),
    requestSolve: async () => {
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
    },
    setRfFocusNode: async (nodeId: string | null) => {
      rfClient.setFocusNode(nodeId);
      // When returning to Full Mesh from single-node Viewshed, ensure scopeMode isn't stuck on single-emitter my_radio!
      if (!nodeId && rfClient.scopeMode === "my_radio") {
        rfClient.setRfOptions({ scopeMode: "reachable" });
        document.querySelectorAll("#mmRfScopeSeg .mm-rf-seg-btn").forEach((b) => {
          b.classList.toggle("active", b.getAttribute("data-rf-sc") === "reachable");
        });
      }
      radio.appendLog(
        "RF-SPLAT",
        nodeId ? `Computing 448px single-node Viewshed for ${nodeId}...` : "Restored Full Mesh SPLAT heatmap"
      );
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
    },
    getRfFocusNode: () => rfClient.focusNodeId,
    setRfOptions: async (opts) => {
      const changed = rfClient.setRfOptions(opts);
      if (changed) {
        const cur = rfClient.getRfOptions();
        radio.appendLog(
          "RF-SPLAT",
          `RF View -> mode=${cur.viewMode}, scope=${cur.scopeMode}, contours=${cur.contoursOn ? "ON" : "OFF"}`
        );
        const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
        await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
      }
    },
    getRfOptions: () => rfClient.getRfOptions(),
    setRfOpacity: (opacity: number) => rfClient.setRasterOpacity(opacity),
    getRfOpacity: () => rfClient.rasterOpacity,
    syncSplatVisibility: () => rfClient.applySplatToMapLibre(),
    getBridgeInfo: async () => {
      const info = await MeshMapsSweep.getBridgeInfo().catch(() => ({ ok: false, authToken: "", tcpRelayEnabled: false }));
      if (info.authToken) bridgeAuthToken = info.authToken;
      return { tcpRelayEnabled: Boolean(info.tcpRelayEnabled) };
    },
    setTcpRelay: async (enabled: boolean) => {
      const res = await MeshMapsSweep.setTcpRelay({ enabled }).catch(() => ({ ok: false, tcpRelayEnabled: false }));
      return { tcpRelayEnabled: Boolean(res.tcpRelayEnabled) };
    },
  };

  void ensureBridgeTokenReady();

  window.__mmHandleAndroidBack = (): boolean => {
    const ptModal = document.getElementById("mm-pt-modal");
    if (ptModal && ptModal.classList.contains("open")) {
      (document.getElementById("mm-pt-close") as HTMLElement | null)?.click();
      return true;
    }
    const navDd = document.getElementById("mmNavDropdown");
    if (navDd && navDd.classList.contains("open")) {
      navDd.classList.remove("open");
      document.getElementById("mmHamburgerBtn")?.classList.remove("open");
      return true;
    }
    const ws = document.getElementById("mmWorkspace");
    if (ws && ws.classList.contains("active")) {
      window.openMeshMapsView?.("map");
      return true;
    }
    const popClose = document.querySelector(".nomad-pop .nd-close") as HTMLElement | null;
    if (popClose) {
      popClose.click();
      return true;
    }
    if (window.__mmCollapseCoverSheet?.()) {
      return true;
    }
    return false;
  };

  document.addEventListener("DOMContentLoaded", () => {
    tiles.tryHookMapLibre();
    setTimeout(() => {
      tiles.tryHookMapLibre();
      const vBadge = document.getElementById("mmVersionBadge");
      if (vBadge) vBadge.textContent = APP_VERSION;
      const rtBadge = document.getElementById("mmRuntimeBadge");
      if (rtBadge) rtBadge.textContent = "Standalone Android (BLE + TCP)";
      const swSub = document.querySelector('#mmNavDropdown [data-mm-view="switcher"] small');
      if (swSub) swSub.textContent = "BLE & Wi-Fi/TCP Node Manager";
    }, 600);
    // Warm official @meshtastic/web (:8450) after initial BLE handshake & bridge token settle so it binds once cleanly!
    setTimeout(() => {
      void ensureBridgeTokenReady().then(() => {
        const fMw = document.getElementById("mmFrameMeshWeb") as HTMLIFrameElement | null;
        const curSrc = fMw?.getAttribute("src") || "";
        if (fMw && (!curSrc.startsWith("http://127.0.0.1:8450") || (bridgeAuthToken && !curSrc.includes("mm_token=")))) {
          fMw.setAttribute("src", buildMeshWebUrl());
        }
      });
    }, 2800);
  });

  const origFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const resolved = new URL(rawUrl, window.location.href);
    if (resolved.origin !== window.location.origin) {
      return origFetch(input, init);
    }

    const p = resolved.pathname;
    const qs = resolved.searchParams;
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (p === "/meshmaps-config.json") {
      return jsonResponse({ meshtasticWebPort: 8450, standaloneMobile: true });
    }

    if (p === "/api/status") {
      return jsonResponse(radio.getStatusPayload());
    }

    if (p === "/api/logs") {
      const since = Number(qs.get("since") || "0") || 0;
      return jsonResponse(radio.getLogsSince(since));
    }

    if (p === "/api/v1/session") {
      const st = radio.getStatusPayload();
      const activeNode = st.node as { id?: string } | null;
      return jsonResponse({
        ok: true,
        connected: radio.connected,
        active_addr: radio.activeAddr,
        active_node_id: activeNode?.id || "",
        switch_epoch: radio.switchEpoch,
        runtime: "android-standalone",
      });
    }

    if (p === "/api/map-state") {
      return jsonResponse({
        ok: true,
        switch_epoch: radio.switchEpoch,
        nodes: radio.getNodesArray(),
        traces: radio.getUiTracesPayload(),
        nodeNames: radio.getNodeNamesMap(),
        neighbors: radio.getUiNeighborsMap(),
        autoTrace: radio.getAutoTracePayload(),
        probing_node_id: radio.currentProbe?.destId || "",
        localGps: radio.getLocalGpsPayload(),
      });
    }

    if (p === "/mesh-nodes.json") {
      return jsonResponse(radio.getNodesArray());
    }

    if (p === "/local-gps.json") {
      return jsonResponse(radio.getLocalGpsPayload());
    }

    if (p === "/api/client-gps" && method === "POST") {
      const body = await readJsonBody(input, init);
      if (typeof body.lat === "number" && typeof body.lon === "number") {
        const hadGps = typeof radio.clientGps.lat === "number" && typeof radio.clientGps.lon === "number";
        radio.clientGps = { lat: body.lat, lon: body.lon, ts: Math.floor(Date.now() / 1000) };
        radio.recordSurveyTrackPoint(body.lat, body.lon);
        if (!hadGps) {
          window.dispatchEvent(new CustomEvent("mm-trace-state-changed"));
        }
      }
      return jsonResponse({ ok: true });
    }

    if (p.startsWith("/search/")) {
      const results = await handlePlaceSearch(qs, origFetch);
      return jsonResponse(results);
    }

    if (p === "/api/route") {
      const routeData = await handleTurnByTurnRoute(qs, origFetch);
      return jsonResponse(routeData);
    }

    if (p === "/api/autotrace") {
      if (method === "POST") {
        const body = await readJsonBody(input, init);
        const action = String(body.action || "start") as "start" | "stop" | "clear";
        await radio.configureAutoTrace(action, body.mode as string | undefined, Number(body.liveWindowSec || 2700));
      }
      return jsonResponse({
        ok: true,
        autoTrace: radio.getAutoTracePayload(),
        probing_node_id: radio.currentProbe?.destId || "",
      });
    }

    if (p === "/api/traceroute" && method === "POST") {
      const body = await readJsonBody(input, init);
      const target = (body.destNum as number | undefined) ?? (body.destId as string | undefined) ?? "";
      const ok = await radio.enqueueManualTraceroute(target, body.destName as string | undefined);
      return jsonResponse({
        ok,
        autoTrace: radio.getAutoTracePayload(),
        probing_node_id: radio.currentProbe?.destId || "",
      });
    }

    if (p === "/api/traceroutes" || p === "/mesh-traces.json") {
      return jsonResponse({
        ok: true,
        traces: radio.getUiTracesPayload(),
        nodes: radio.getNodesArray(),
        nodeNames: radio.getNodeNamesMap(),
        autoTrace: radio.getAutoTracePayload(),
        probing_node_id: radio.currentProbe?.destId || "",
      });
    }

    if (p === "/api/trace-history" || p === "/trace-history.json") {
      const nodeById = new Map<string, MeshNodeRecord>();
      for (const n of radio.getNodesArray()) {
        nodeById.set(n.id.toLowerCase(), n);
      }
      const havKm = (la1: number, lo1: number, la2: number, lo2: number): number => {
        const R = 6371;
        const dLat = ((la2 - la1) * Math.PI) / 180;
        const dLon = ((lo2 - lo1) * Math.PI) / 180;
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos((la1 * Math.PI) / 180) * Math.cos((la2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };

      const sweepByTraceId = new Map<string, string>();
      for (const sw of radio.sweepHistory) {
        for (const tid of sw.traceIds || []) {
          sweepByTraceId.set(tid, sw.id);
        }
      }

      const rawCombined = [...radio.traceHistory];
      for (const act of Object.values(radio.activeTraces)) {
        if (act.status === "traced" && !rawCombined.some((h) => h.destId === act.destId && Math.abs((h.ts || 0) - (act.ts || 0)) < 5)) {
          rawCombined.push({ ...act, id: `tr_${act.ts}_${act.destId.replace("!", "")}` });
        }
      }

      const uniqueNodes = new Set<string>();
      let autoHits = 0;
      let singleHits = 0;

      const normTraces = rawCombined
        .filter((t) => t.status === "traced")
        .sort((a, b) => (b.ts || 0) - (a.ts || 0))
        .map((t) => {
          const swId = sweepByTraceId.get(t.id) || null;
          const kind = swId ? "auto" : "single";
          if (kind === "auto") autoHits += 1;
          else singleHits += 1;
          for (const pid of t.path || []) {
            if (pid) uniqueNodes.add(pid.toLowerCase());
          }
          const origNode = nodeById.get((t.originId || "").toLowerCase());
          const dstNode = nodeById.get((t.destId || "").toLowerCase());
          let distKm = 0;
          const c0 = t.path_coords?.[0] || (origNode && origNode.lat && origNode.lon ? [origNode.lon, origNode.lat] : null);
          const cLast =
            t.path_coords?.[t.path_coords.length - 1] ||
            (dstNode && dstNode.lat && dstNode.lon ? [dstNode.lon, dstNode.lat] : null);
          if (c0 && cLast) {
            distKm = Math.round(havKm(c0[1], c0[0], cLast[1], cLast[0]) * 100) / 100;
          }
          return {
            ...t,
            kind,
            sweep_id: swId,
            origin: t.originId,
            origin_name: t.originName || origNode?.name || t.originId,
            origin_short: origNode?.shortName || (t.originId || "").slice(-4),
            dest: t.destId,
            dest_name: t.destName || dstNode?.name || t.destId,
            dest_short: dstNode?.shortName || (t.destId || "").slice(-4),
            radio: t.viaRadio || radio.activeName || radio.activeAddr,
            dist_km: distKm,
          };
        });

      const normSweeps = [...radio.sweepHistory]
        .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
        .map((sw) => ({
          ...sw,
          started_at: sw.startedAt,
          ended_at: sw.endedAt,
          duration_sec: Math.max(1, (sw.endedAt || 0) - (sw.startedAt || 0)),
          success_count: sw.tracedOk,
          probed_count: sw.totalProbed,
          radio: sw.viaRadio,
          connectedness: {
            king_count: (sw.kingNodes || []).length,
            king_nodes: (sw.kingNodes || []).map((kid) => {
              const kn = nodeById.get(kid.toLowerCase());
              return { id: kid, short: kn?.shortName || kid.slice(-4), name: kn?.name || kid };
            }),
          },
        }));

      return jsonResponse({
        ok: true,
        stats: {
          total_successful: normTraces.length,
          single_traces: singleHits,
          auto_trace_hits: autoHits,
          completed_sweeps: normSweeps.length,
          unique_nodes: uniqueNodes.size,
          totalTraces: normTraces.length,
          totalSweeps: normSweeps.length,
        },
        traces: normTraces,
        sweeps: normSweeps,
      });
    }

    if (p === "/api/trace-history/clear" && method === "POST") {
      await radio.clearAllTraceHistory();
      return jsonResponse({ ok: true });
    }

    if (p === "/tiles/catalog") {
      tiles.tryHookMapLibre();
      const tileMap: Record<string, { content_type: string; name: string }> = {
        "terrain-us": { content_type: "image/png", name: "Offline-Cached Terrarium DEM" },
      };
      for (const arch of tiles.getArchiveNames()) {
        tileMap[arch] = { content_type: "application/x-protobuf", name: `Offline PMTiles (${arch})` };
      }
      return jsonResponse({ tiles: tileMap });
    }

    const pmtMatch = p.match(/^\/tiles\/([^/]+)\/(\d+)\/(\d+)\/(\d+)$/);
    if (pmtMatch && pmtMatch[1] === "terrain-us" && !navigator.serviceWorker?.controller) {
      const [, , zS, xS, yS] = pmtMatch;
      const cacheKeyUrl = `${window.location.origin}/tiles/terrain-us/${zS}/${xS}/${yS}`;
      try {
        if ("caches" in window) {
          const demCache = await caches.open("meshmaps-dem-v1");
          const hit = await demCache.match(cacheKeyUrl);
          if (hit) return hit;
          const up = await origFetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zS}/${xS}/${yS}.png`, {
            mode: "cors",
          });
          if (up.ok) {
            void demCache.put(cacheKeyUrl, up.clone()).catch(() => {});
            return up;
          }
        } else {
          const up = await origFetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zS}/${xS}/${yS}.png`, {
            mode: "cors",
          });
          if (up.ok) return up;
        }
      } catch {
        /* offline before SW claim */
      }
      return new Response("", { status: 404, headers: { "X-MeshMaps-Offline-Fallback": "1" } });
    }
    if (pmtMatch && pmtMatch[1] !== "terrain-us") {
      const bytes = await tiles.getTileBytes(
        pmtMatch[1],
        Number(pmtMatch[2]),
        Number(pmtMatch[3]),
        Number(pmtMatch[4])
      );
      if (bytes) {
        return new Response(bytes, {
          status: 200,
          headers: { "Content-Type": "application/x-protobuf" },
        });
      }
      return new Response("", { status: 404 });
    }

    if (p === "/mesh-coverage.geojson") {
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      const { coverage } = await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
      return jsonResponse(coverage);
    }

    if (p === "/api/v1/connectedness" || p === "/mesh-connectedness.json") {
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      const { connectedness } = await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
      return jsonResponse(connectedness);
    }

    if (p === "/api/relay-planner" || p === "/api/relay-planner/audit") {
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      let customLat: number | undefined;
      let customLon: number | undefined;
      if (method === "POST") {
        const b = await readJsonBody(input, init);
        if (typeof b.lat === "number") customLat = b.lat;
        if (typeof b.lon === "number") customLon = b.lon;
      } else {
        if (qs.has("lat")) customLat = Number(qs.get("lat"));
        if (qs.has("lon")) customLon = Number(qs.get("lon"));
      }
      const topK = Number(qs.get("top") || "5") || 5;
      const force = qs.get("force") === "1" || qs.get("force") === "true";
      const result = await rfClient.runRelayPlanner(rfNodes, radio.activeTraces, radio.sweepHistory.length, {
        topK,
        force,
        customLat: Number.isFinite(customLat) ? customLat : undefined,
        customLon: Number.isFinite(customLon) ? customLon : undefined,
      });
      return jsonResponse(result);
    }

    if (p === "/api/update-status") {
      return jsonResponse({
        ok: true,
        currentVersion: APP_VERSION,
        latestVersion: APP_VERSION,
        updateAvailable: false,
        canAutoUpdate: false,
      });
    }

    if (p === "/update-progress.json") {
      return jsonResponse({});
    }

    return origFetch(input, init);
  };
}

if (Capacitor.isNativePlatform()) {
  installNativeStandaloneTransport();
}
