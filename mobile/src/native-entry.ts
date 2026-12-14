import { Capacitor } from "@capacitor/core";
import {
  StandaloneRadioManager,
  type ChatMessage,
  type HistorySyncOptions,
  type HistorySyncResult,
  type MeshNodeRecord,
  type RadioEntry,
} from "./ble-radio-manager";
import type { ChannelDetailRecord, RadioConfigSnapshot } from "./meshtastic-proto";
import { OfflineTileManager } from "./offline-tiles";
import { RfWorkerClient, type RfDisplayOptions, type SplatOverlayState } from "./rf-worker-client";
import { installFoldableMobileUX } from "./foldable-ux";
import { handlePlaceSearch, handleTurnByTurnRoute, installNativeGeolocationShim } from "./gps-routing";
import { normalizeRfLiveWindowSec, type RfInputNode } from "./rf-solver-core";
import { MeshMapsSweep } from "./sweep-plugin";

export interface NativePublicAPI {
  version: string;
  isNative: boolean;
  platform: string;
  getStatus: () => Record<string, unknown>;
  getNodes: () => MeshNodeRecord[];
  getMapState: () => {
    ok: boolean;
    switch_epoch: number;
    nodes: MeshNodeRecord[];
    traces: Record<string, Record<string, unknown>>;
    nodeNames: Record<string, string>;
    neighbors: Record<string, Array<{ id: string; snr?: number }>>;
    autoTrace: Record<string, unknown>;
    probing_node_id: string;
    localGps: Record<string, unknown>;
  };
  getChats: () => ChatMessage[];
  getChannels: () => Array<{ index: number; name: string }>;
  scanBle: (durationMs?: number) => Promise<RadioEntry[]>;
  connectBle: (addr: string, name?: string) => Promise<void>;
  connectTcp: (hostPort: string, name?: string) => Promise<void>;
  disconnect: () => Promise<void>;
  openBluetoothSettings?: () => Promise<void>;
  clearRadioCache: (addr: string) => Promise<void>;
  sendChat: (text: string, channel?: number, destId?: string, replyId?: number, replaceId?: number) => Promise<boolean>;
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
  setLiveWindowSec: (winSec: number | string | null) => Promise<void>;
  getLiveWindowSec: () => number | null;
  setViewMode: (mode: RfDisplayOptions["viewMode"]) => Promise<void>;
  setRfViewMode: (mode: RfDisplayOptions["viewMode"]) => Promise<void>;
  setTxScope: (scope: RfDisplayOptions["scopeMode"]) => Promise<void>;
  setRfTxScope: (scope: RfDisplayOptions["scopeMode"]) => Promise<void>;
  setContours: (on: boolean) => Promise<void>;
  setRfContours: (on: boolean) => Promise<void>;
  syncHistory: (opts?: HistorySyncOptions) => Promise<boolean>;
  syncHistoryDetailed?: (opts?: HistorySyncOptions) => Promise<HistorySyncResult>;
  getLastHistorySyncResult?: () => HistorySyncResult | null;
  rebootNode: () => Promise<boolean>;
  runNodeAdmin: (action: string, params?: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; action?: string; [key: string]: unknown }>;
  requestTelemetry: (destId: string) => Promise<boolean>;
  getChannelDetails: () => ChannelDetailRecord[];
  saveChannelConfig: (ch: ChannelDetailRecord) => Promise<boolean>;
  getConfigSnapshot: () => RadioConfigSnapshot;
  refreshConfigSnapshot: () => Promise<boolean>;
  saveRadioConfigBatch: (patch: Partial<RadioConfigSnapshot> & { rebootAfter?: boolean }) => Promise<boolean>;
  setRfOpacity: (opacity: number) => void;
  getRfOpacity: () => number;
  setRasterOpacity: (opacity: number) => void;
  getRasterOpacity: () => number;
  syncSplatVisibility: () => void;
  requestSolve: () => Promise<void>;
  getBridgeInfo: () => Promise<{ tcpRelayEnabled: boolean }>;
  setTcpRelay: (enabled: boolean) => Promise<{ tcpRelayEnabled: boolean }>;
  checkAppUpdate: (opts?: { force?: boolean; includePrerelease?: boolean }) => Promise<import("./sweep-plugin").AppUpdateStatus>;
  startAppUpdate: (opts?: { targetTag?: string; includePrerelease?: boolean }) => Promise<{ ok: boolean; status?: string; error?: string }>;
}

declare global {
  interface Window {
    MeshMapsNative?: NativePublicAPI;
    openMeshMapsView?: (view: string) => void;
    __mmMap?: { getCenter?: () => { lat: number; lng: number }; resize?: () => void };
    __mmHandleAndroidBack?: () => boolean;
    __mmCollapseCoverSheet?: () => boolean;
    __mmRadioManager?: StandaloneRadioManager;
  }
}

declare const __MESHMAPS_APP_VERSION__: string | undefined;

const APP_VERSION = typeof __MESHMAPS_APP_VERSION__ !== "undefined" ? __MESHMAPS_APP_VERSION__ : "v3.9.5";

function hasNativeAppUpdater(): boolean {
  const sw = MeshMapsSweep as unknown as {
    checkAppUpdate?: unknown;
    startAppUpdate?: unknown;
    getAppUpdateProgress?: unknown;
  };
  return typeof sw.checkAppUpdate === "function" && typeof sw.startAppUpdate === "function";
}

function buildFallbackUpdateStatus(offline = false) {
  return {
    ok: true,
    isMobileApk: true,
    offline,
    currentVersion: APP_VERSION,
    latestVersion: APP_VERSION,
    updateAvailable: false,
    canAutoUpdate: false,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    },
  });
}

async function readJsonBodyStrict(input: RequestInfo | URL, init?: RequestInit): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    let raw = "";
    if (init?.body && typeof init.body === "string") {
      raw = init.body;
    } else if (input instanceof Request) {
      raw = await input.clone().text();
    }
    if (!raw) return { ok: true, data: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, data: {} };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, data: {} };
  }
}

async function readJsonBody(input: RequestInfo | URL, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await readJsonBodyStrict(input, init);
  return res.ok ? res.data : {};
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

function lockWorkspaceFrameUrls(): void {
  let rawOpenFn: ((view: string) => void) | undefined;

  const rewriteFramesForView = (view: string) => {
    const fSw = document.getElementById("mmFrameSwitcher") as HTMLIFrameElement | null;
    const fCh = document.getElementById("mmFrameChat") as HTMLIFrameElement | null;
    const ws = document.getElementById("mmWorkspace");
    const dd = document.getElementById("mmNavDropdown");
    const btn = document.getElementById("mmHamburgerBtn");

    if (dd) dd.classList.remove("open");
    if (btn) btn.classList.remove("open");

    if (view === "traces") {
      (window as unknown as { MeshMapsTraceHistory?: { openSpiderweb?: () => void } }).MeshMapsTraceHistory?.openSpiderweb?.();
      return;
    }

    document.querySelectorAll(".mm-nav-item").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-mm-view") === view);
    });
    document.querySelectorAll(".mm-ws-tab[data-mm-tab]").forEach((el) => {
      el.classList.toggle("active", el.getAttribute("data-mm-tab") === view);
    });

    if (view === "map") {
      document.body.classList.remove("mm-ws-fullscreen");
      ws?.classList.remove("active");
      fSw?.classList.remove("active");
      fCh?.classList.remove("active");
      window.__mmMap?.resize?.();
      return;
    }

    document.body.classList.add("mm-ws-fullscreen");
    ws?.classList.add("active");
    if (view === "switcher") {
      if (fSw) {
        if (!fSw.getAttribute("src")?.includes("mobile-switcher.html")) {
          fSw.setAttribute("src", "./mobile-switcher.html");
        }
        fSw.classList.add("active");
      }
      fCh?.classList.remove("active");
    } else if (view === "chat") {
      if (fCh) {
        if (!fCh.getAttribute("src")?.includes("mobile-chat.html")) {
          fCh.setAttribute("src", "./mobile-chat.html?embed=1");
        }
        fCh.classList.add("active");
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

  // Guard iframe src attributes against unexpected assignments
  const attachIframeGuards = () => {
    const fSw = document.getElementById("mmFrameSwitcher") as HTMLIFrameElement | null;
    if (fSw) {
      const guardSw = new MutationObserver(() => {
        const cur = fSw.getAttribute("src") || "";
        if (cur && !cur.includes("mobile-switcher.html")) {
          fSw.setAttribute("src", "./mobile-switcher.html");
        }
      });
      guardSw.observe(fSw, { attributes: true, attributeFilter: ["src"] });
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
  window.__mmRadioManager = radio;
  const tiles = new OfflineTileManager();
  const rfClient = new RfWorkerClient();

  installFoldableMobileUX();
  void radio.init();
  void tiles.init();

  // Push live BLE/TCP radio updates (heard now, position, telemetry, traces, chats) onto the map & chat frame in <1s!
  let liveMapSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let lastChatPushSig = "";
  const postChatsUpdatedToFrame = () => {
    const msgs = radio.chatMessages;
    const tail = msgs.length > 0 ? msgs[msgs.length - 1] : null;
    const fChat = document.getElementById("mmFrameChat") as HTMLIFrameElement | null;
    if (fChat?.contentWindow) {
      try {
        fChat.contentWindow.postMessage(
          {
            type: "meshmaps-chats-updated",
            count: msgs.length,
            lastId: tail?.id || 0,
            hydrated: radio.hydrated,
          },
          window.location.origin
        );
      } catch {
        /* ignore */
      }
    }
  };
  const attachChatLoadSync = () => {
    const fChat = document.getElementById("mmFrameChat") as HTMLIFrameElement | null;
    if (fChat && !(fChat as HTMLIFrameElement & { __mmChatLoadBound?: boolean }).__mmChatLoadBound) {
      (fChat as HTMLIFrameElement & { __mmChatLoadBound?: boolean }).__mmChatLoadBound = true;
      fChat.addEventListener("load", () => {
        postChatsUpdatedToFrame();
      });
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachChatLoadSync);
  } else {
    attachChatLoadSync();
  }
  radio.onStateChanged(() => {
    attachChatLoadSync();
    const msgs = radio.chatMessages;
    const head = msgs.length > 0 ? msgs[0] : null;
    const tail = msgs.length > 0 ? msgs[msgs.length - 1] : null;
    const nextChatSig = `${radio.switchEpoch}|${radio.myNodeNum}|${radio.hydrated ? 1 : 0}|${radio.chatRevision}|${msgs.length}|${head?.id || 0}|${tail?.id || 0}|${tail?.delivery || ""}`;
    if (nextChatSig !== lastChatPushSig) {
      lastChatPushSig = nextChatSig;
      postChatsUpdatedToFrame();
    }
    if (liveMapSyncTimer) return;
    liveMapSyncTimer = setTimeout(() => {
      liveMapSyncTimer = null;
      const w = window as unknown as { __mmTriggerLiveMapSync?: () => void };
      if (typeof w.__mmTriggerLiveMapSync === "function") {
        w.__mmTriggerLiveMapSync();
      }
    }, 650);
  });

  let lastObservedDomWinVal: string | null = (() => {
    try {
      const sel = document.getElementById("selLiveWin") as HTMLSelectElement | null;
      return sel ? sel.value : null;
    } catch {
      return null;
    }
  })();

  const syncDomLiveWindowIfChanged = () => {
    try {
      const sel = document.getElementById("selLiveWin") as HTMLSelectElement | null;
      if (sel && sel.value !== lastObservedDomWinVal) {
        lastObservedDomWinVal = sel.value;
        (rfClient as unknown as { setLiveWindowSec?: (v: unknown) => boolean }).setLiveWindowSec?.(sel.value);
      }
    } catch {
      /* ignore */
    }
  };

  rfClient.onSplatUpdated((st) => {
    const detail = st ?? {
      cleared: true,
      calibration: {
        emitterCount: 0,
        viewMode: rfClient.viewMode,
        scopeMode: rfClient.scopeMode,
        contoursOn: rfClient.contoursOn,
        liveWindowSec: (rfClient as unknown as { liveWindowSec?: number | null }).liveWindowSec ?? 7200,
      },
    };
    window.dispatchEvent(new CustomEvent("mm-splat-updated", { detail }));
  });

  window.MeshMapsNative = {
    version: APP_VERSION,
    isNative: true,
    platform: Capacitor.getPlatform(),
    getStatus: () => radio.getStatusPayload(),
    getNodes: () => radio.getNodesArray(),
    getMapState: () => ({
      ok: true,
      switch_epoch: radio.switchEpoch,
      nodes: radio.getNodesArray(),
      traces: radio.getUiTracesPayload(),
      nodeNames: radio.getNodeNamesMap(),
      neighbors: radio.getUiNeighborsMap(),
      autoTrace: radio.getAutoTracePayload(),
      probing_node_id: radio.currentProbe?.destId || "",
      localGps: radio.getLocalGpsPayload(),
    }),
    getChats: () => radio.chatMessages,
    getChannels: () => radio.getChannelsList(),
    scanBle: (ms) => radio.scanBleRadios(ms),
    connectBle: (addr, name) => radio.connectBle(addr, name),
    connectTcp: (hp, name) => radio.connectTcp(hp, name),
    disconnect: () => radio.disconnectCurrent(),
    openBluetoothSettings: () => radio.openBluetoothSettings(),
    clearRadioCache: (addr) => radio.clearRadioCache(addr),
    syncHistory: (opts?: HistorySyncOptions) =>
      radio.requestRadioHistory(opts?.windowMin ?? 1440, opts?.maxMessages ?? 100, opts),
    syncHistoryDetailed: (opts?: HistorySyncOptions) => radio.syncHistoryDetailed(opts),
    getLastHistorySyncResult: () => radio.lastHistorySyncResult,
    rebootNode: () => radio.rebootNode(),
    runNodeAdmin: (action, params) => radio.runNodeAdmin(action, params),
    requestTelemetry: (destId) => radio.requestTelemetry(destId),
    getChannelDetails: () => radio.getChannelDetails(),
    saveChannelConfig: (ch) => radio.saveChannelConfig(ch),
    getConfigSnapshot: () => radio.getConfigSnapshot(),
    refreshConfigSnapshot: () => radio.refreshConfigSnapshot(),
    saveRadioConfigBatch: (patch) => radio.saveRadioConfigBatch(patch),
    sendChat: (txt, ch, dst, replyId, replaceId) => radio.sendChatMessage(txt, ch, dst, replyId, replaceId),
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
      syncDomLiveWindowIfChanged();
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
    },
    setRfFocusNode: async (nodeId: string | null) => {
      rfClient.setFocusNode(nodeId);
      // When returning to Full Mesh from single-node Viewshed, ensure scopeMode isn't stuck on single-emitter my_radio!
      if (!nodeId && rfClient.scopeMode === "my_radio") {
        rfClient.setRfOptions({ scopeMode: "reachable" });
        document.querySelectorAll("#mmRfScopeSeg .mm-rf-seg-btn").forEach((b) => {
          const val = b.getAttribute("data-rf-scope") ?? b.getAttribute("data-rf-sc");
          b.classList.toggle("active", val === "reachable");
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
    getLiveWindowSec: () => {
      const fn = (rfClient as unknown as { getLiveWindowSec?: () => number | null }).getLiveWindowSec;
      return typeof fn === "function" ? fn.call(rfClient) : (rfClient.getRfOptions().liveWindowSec ?? 7200);
    },
    setLiveWindowSec: async (winSec: number | string | null) => {
      const norm = normalizeRfLiveWindowSec(winSec);
      const setFn = (rfClient as unknown as { setLiveWindowSec?: (v: number | null) => boolean }).setLiveWindowSec;
      const changed = typeof setFn === "function" ? setFn.call(rfClient, norm) : rfClient.setRfOptions({ liveWindowSec: norm });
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
        const lbl = norm === null ? "All Cached" : norm >= 3600 ? `${Math.round(norm / 3600)}h` : `${Math.round(norm / 60)}m`;
        radio.appendLog("RF-SPLAT", `Live horizon -> ${lbl}; updating SPLAT RF heatmap`);
        const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
        await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
      }
    },
    setViewMode: async (mode) => {
      await window.MeshMapsNative?.setRfOptions({ viewMode: mode });
    },
    setRfViewMode: async (mode) => {
      await window.MeshMapsNative?.setRfOptions({ viewMode: mode });
    },
    setTxScope: async (scope) => {
      if (scope !== "my_radio" && rfClient.focusNodeId) {
        await window.MeshMapsNative?.setRfFocusNode(null);
      }
      await window.MeshMapsNative?.setRfOptions({ scopeMode: scope });
    },
    setRfTxScope: async (scope) => {
      await window.MeshMapsNative?.setTxScope(scope);
    },
    setContours: async (on) => {
      await window.MeshMapsNative?.setRfOptions({ contoursOn: Boolean(on) });
    },
    setRfContours: async (on) => {
      await window.MeshMapsNative?.setContours(on);
    },
    setRfOpacity: (opacity: number) => rfClient.setRasterOpacity(opacity),
    getRfOpacity: () => rfClient.rasterOpacity,
    syncSplatVisibility: () => rfClient.applySplatToMapLibre(),
    getBridgeInfo: async () => {
      const info = await MeshMapsSweep.getBridgeInfo().catch(() => ({ ok: false, tcpRelayEnabled: false }));
      return { tcpRelayEnabled: Boolean(info.tcpRelayEnabled) };
    },
    setTcpRelay: async (enabled: boolean) => {
      const res = await MeshMapsSweep.setTcpRelay({ enabled }).catch(() => ({ ok: false, tcpRelayEnabled: false }));
      return { tcpRelayEnabled: Boolean(res.tcpRelayEnabled) };
    },
    checkAppUpdate: async (opts) => {
      if (!hasNativeAppUpdater()) return buildFallbackUpdateStatus(false);
      return await MeshMapsSweep.checkAppUpdate(opts).catch(() => buildFallbackUpdateStatus(true));
    },
    startAppUpdate: async (opts) => {
      if (!hasNativeAppUpdater()) return { ok: false, error: "Native APK updater unavailable" };
      return await MeshMapsSweep.startAppUpdate(opts).catch((err: unknown) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    },
  };

  window.__mmHandleAndroidBack = (): boolean => {
    try {
      const fChat = document.getElementById("mmFrameChat") as HTMLIFrameElement | null;
      const chatModals = fChat?.contentDocument?.querySelectorAll(".mm-modal-backdrop.open");
      if (chatModals && chatModals.length > 0) {
        const topModal = chatModals[chatModals.length - 1] as HTMLElement;
        const closeBtn = topModal.querySelector(
          ".mm-modal-close, #btnCloseNodeDetail, #btnCloseTrModal, #btnCloseQcModal"
        ) as HTMLElement | null;
        if (closeBtn && typeof closeBtn.click === "function") {
          closeBtn.click();
        } else {
          topModal.classList.remove("open");
        }
        return true;
      }
    } catch {
      /* ignore detached or cross-origin iframe */
    }
    const openTactModal = document.querySelector(".mm-modal-backdrop.open") as HTMLElement | null;
    if (openTactModal) {
      openTactModal.classList.remove("open");
      return true;
    }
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
      return jsonResponse({ standaloneMobile: true });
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

    if (p === "/api/v1/chats" || p === "/api/chats") {
      await radio.hydrationPromise;
      const myNum = radio.myNodeNum || 0;
      const chats = radio.chatMessages.slice(-500).map((m) => {
        const fromNum = Number.parseInt(String(m.from || "").replace(/^!/, ""), 16) || myNum;
        const toNum = m.to === "^all" ? 0xffffffff : (Number.parseInt(String(m.to || "").replace(/^!/, ""), 16) || 0xffffffff);
        return {
          ...m,
          ...(m.viaAddr ? { radioAddr: m.viaAddr } : {}),
          ...(m.viaRadioId ? { radioId: m.viaRadioId } : {}),
          ...(m.viaRadioName ? { radioName: m.viaRadioName } : {}),
          from_num: fromNum >>> 0,
          to_num: toNum >>> 0,
          ch: m.channel,
          ...(m.replyId ? { replyId: m.replyId, reply_id: m.replyId } : {}),
          sender_name: m.fromName,
        };
      });
      return jsonResponse({
        ok: true,
        active_addr: radio.activeAddr || "",
        active_name: radio.activeName || radio.activeAddr || "MeshMaps Radio",
        chats,
      });
    }

    if (p === "/api/nodes") {
      return jsonResponse({
        ok: true,
        nodes: radio.getNodesArray(),
      });
    }

    if (p === "/api/chat/send" && method === "POST") {
      const parsedBody = await readJsonBodyStrict(input, init);
      if (!parsedBody.ok) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      const body = parsedBody.data;
      const text = String(body.text || "").trim();
      const ch = typeof body.channel === "number" ? body.channel : Number(body.channel || 0) || 0;
      const destId = String(body.destId || "^all");
      const rawReply = body.replyId !== undefined ? body.replyId : body.reply_id;
      let replyId: number | undefined;
      if (rawReply !== undefined && rawReply !== null && rawReply !== "") {
        const rNum = typeof rawReply === "number" ? rawReply : Number(String(rawReply).trim());
        if (!Number.isFinite(rNum) || rNum < 0 || !Number.isInteger(rNum)) {
          return jsonResponse({ ok: false, error: "Invalid replyId" }, 400);
        }
        if (rNum > 0) replyId = rNum >>> 0;
      }
      const rawReplace = body.replaceId !== undefined ? body.replaceId : body.replace_id;
      let replaceId: number | undefined;
      if (rawReplace !== undefined && rawReplace !== null && rawReplace !== "") {
        const repNum = typeof rawReplace === "number" ? rawReplace : Number(String(rawReplace).trim());
        if (!Number.isFinite(repNum) || repNum < 0 || !Number.isInteger(repNum)) {
          return jsonResponse({ ok: false, error: "Invalid replaceId" }, 400);
        }
        if (repNum > 0) replaceId = repNum >>> 0;
      }
      if (!radio.connected) {
        return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
      }
      if (!text) {
        return jsonResponse({ ok: false, error: "Empty message" }, 400);
      }
      try {
        const ok = await radio.sendChatMessage(text, ch, destId, replyId, replaceId);
        return jsonResponse({ ok });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/cannot reply to your own message/i.test(msg)) {
          return jsonResponse({ ok: false, error: "Cannot reply to your own message" }, 400);
        }
        return jsonResponse({ ok: false, error: msg || "Send failed" }, 400);
      }
    }

    if (p === "/api/channels" && method === "GET") {
      return jsonResponse({
        ok: true,
        connected: radio.connected,
        channels: radio.getChannelDetails(),
      });
    }

    if (p === "/api/channels/save" && method === "POST") {
      const parsedBody = await readJsonBodyStrict(input, init);
      if (!parsedBody.ok) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      if (!radio.connected) {
        return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
      }
      const body = parsedBody.data;
      const idx = Number(body.index);
      if (!Number.isInteger(idx) || idx < 0 || idx > 7) {
        return jsonResponse({ ok: false, error: "Channel index must be 0..7" }, 400);
      }
      const modSettings = body.moduleSettings && typeof body.moduleSettings === "object"
        ? (body.moduleSettings as Record<string, unknown>)
        : null;
      const rawPosPrec = body.positionPrecision !== undefined && body.positionPrecision !== null
        ? body.positionPrecision
        : modSettings?.positionPrecision;
      const posPrec = Math.max(0, Math.min(32, Number(rawPosPrec ?? 0) || 0));
      const isMuted = Boolean(modSettings && modSettings.isMuted !== undefined ? modSettings.isMuted : body.isMuted);
      const chRec: ChannelDetailRecord = {
        index: idx,
        role: Number(body.role ?? (idx === 0 ? 1 : 0)) || 0,
        name: String(body.name || "").slice(0, 11),
        pskBase64: String(body.pskBase64 ?? (idx === 0 ? "AQ==" : "")),
        uplinkEnabled: Boolean(body.uplinkEnabled),
        downlinkEnabled: Boolean(body.downlinkEnabled),
        positionPrecision: posPrec,
        isMuted,
        moduleSettings: {
          positionPrecision: posPrec,
          isMuted,
        },
      };
      const ok = await radio.saveChannelConfig(chRec);
      return jsonResponse({ ok, channel: chRec });
    }

    if (p === "/api/radio-config") {
      if (method === "GET") {
        return jsonResponse({
          ok: true,
          connected: radio.connected,
          config: radio.getConfigSnapshot(),
        });
      }
      if (method === "POST") {
        const parsedBody = await readJsonBodyStrict(input, init);
        if (!parsedBody.ok) {
          return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
        }
        if (!radio.connected) {
          return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
        }
        const body = parsedBody.data as Partial<RadioConfigSnapshot> & { rebootAfter?: boolean };
        const ok = await radio.saveRadioConfigBatch(body);
        const saved = Object.keys(body).filter((k) => k !== "rebootAfter");
        return jsonResponse({ ok, saved, rebooting: Boolean(body.rebootAfter) });
      }
    }

    if (p === "/api/node-admin" && method === "POST") {
      const parsedBody = await readJsonBodyStrict(input, init);
      if (!parsedBody.ok) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      const body = parsedBody.data;
      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (!action) {
        return jsonResponse({ ok: false, error: "Admin action is required" }, 400);
      }
      if (!radio.connected) {
        return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
      }
      const res = await radio.runNodeAdmin(action, body);
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (p === "/api/reboot" && method === "POST") {
      const parsedBody = await readJsonBodyStrict(input, init);
      if (!parsedBody.ok) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      if (!radio.connected) {
        return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
      }
      const res = await radio.runNodeAdmin("reboot", { secs: parsedBody.data.secs ?? 2 });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (p === "/api/telemetry/request" && method === "POST") {
      const parsedBody = await readJsonBodyStrict(input, init);
      if (!parsedBody.ok) {
        return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
      }
      if (!radio.connected) {
        return jsonResponse({ ok: false, error: "Radio not connected" }, 503);
      }
      const destId = String(parsedBody.data.destId || parsedBody.data.destNum || "").trim();
      if (!destId || destId === "^all") {
        return jsonResponse({ ok: false, error: "Valid destId or destNum required" }, 400);
      }
      const ok = await radio.requestTelemetry(destId);
      return jsonResponse({ ok, destId }, ok ? 200 : 400);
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

    if (p === "/api/history/sync" && method === "POST") {
      const body = await readJsonBody(input, init);
      const winMin = typeof body.windowMin === "number" ? body.windowMin : 1440;
      const maxMsgs = typeof body.maxMessages === "number" ? body.maxMessages : 100;
      const channel = typeof body.channel === "number" ? body.channel : undefined;
      const address = typeof body.address === "string" ? body.address : undefined;
      const result = await radio.syncHistoryDetailed({ windowMin: winMin, maxMessages: maxMsgs, channel, address });
      return jsonResponse(result);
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

      const activePreview = radio.getActiveSweepPreview();
      const combinedSweeps = [...radio.sweepHistory];
      if (activePreview && !combinedSweeps.some((s) => s.id === activePreview.id)) {
        combinedSweeps.push(activePreview);
      }

      const sweepByTraceId = new Map<string, string>();
      for (const sw of combinedSweeps) {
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
          const swId = (t.id ? sweepByTraceId.get(t.id) : undefined) || null;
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

      const traceById = new Map<string, (typeof normTraces)[number]>();
      for (const nt of normTraces) {
        if (nt.id) traceById.set(nt.id, nt);
      }

      const computeMobileSweepConnectedness = (sw: (typeof combinedSweeps)[number]) => {
        const swTraces: typeof normTraces = [];
        for (const tid of sw.traceIds || []) {
          const hit = traceById.get(tid);
          if (hit) swTraces.push(hit);
        }
        if (swTraces.length === 0) {
          for (const nt of normTraces) {
            if (nt.sweep_id === sw.id) swTraces.push(nt);
          }
        }
        const dedup = new Map<string, { path: string[]; hops: number; snrs: number[]; labels: string[] }>();
        let originId = (sw.originId || "").toLowerCase();
        for (const tr of swTraces) {
          const normP = (tr.path || []).map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
          if (normP.length < 2) continue;
          if (!originId) originId = normP[0];
          const dest = normP[normP.length - 1];
          if (dest === originId) continue;
          dedup.set(dest, {
            path: normP,
            hops: typeof tr.hops === "number" ? tr.hops : Math.max(0, normP.length - 2),
            snrs: (tr.snrs || []).filter((s): s is number => typeof s === "number" && Number.isFinite(s)),
            labels: tr.path_labels || [],
          });
        }

        const nTraced = dedup.size;
        const nProbed = Math.max(sw.totalProbed || 0, nTraced);
        const nFailed = Math.max(0, nProbed - nTraced);
        const nLive = Math.max(sw.totalTargets || 0, nProbed, nTraced);

        const provenEdges = new Set<string>();
        const allSnrs: number[] = [];
        const hopsList: number[] = [];
        const relayDownstream = new Map<string, Set<string>>();
        const relayLabels = new Map<string, string>();
        let totalMultihop = 0;

        for (const [to, rt] of dedup.entries()) {
          hopsList.push(rt.hops);
          allSnrs.push(...rt.snrs);
          for (let i = 0; i < rt.path.length - 1; i++) {
            const a = rt.path[i];
            const b = rt.path[i + 1];
            if (a !== b) {
              provenEdges.add(a < b ? `${a}|${b}` : `${b}|${a}`);
            }
          }
          if (rt.path.length >= 3) {
            totalMultihop += 1;
            for (let i = 1; i < rt.path.length - 1; i++) {
              const mid = rt.path[i];
              if (mid === originId || mid === to) continue;
              if (!relayDownstream.has(mid)) relayDownstream.set(mid, new Set());
              relayDownstream.get(mid)!.add(to);
              if (!relayLabels.has(mid) && rt.labels[i]) {
                relayLabels.set(mid, rt.labels[i]);
              }
            }
          }
        }

        const kingNodes: Array<{ id: string; short: string; name: string; count: number; share_pct: number }> = [];
        if (totalMultihop > 0) {
          for (const [mid, destSet] of relayDownstream.entries()) {
            const cnt = destSet.size;
            const sharePct = Math.round((cnt / totalMultihop) * 100);
            if (cnt >= 2 || (totalMultihop <= 3 && cnt >= 1 && sharePct >= 34)) {
              const kn = nodeById.get(mid);
              const sh = kn?.shortName || relayLabels.get(mid) || mid.slice(-4);
              kingNodes.push({
                id: kn?.id || mid,
                short: sh,
                name: kn?.name || sh,
                count: cnt,
                share_pct: sharePct,
              });
            }
          }
          kingNodes.sort((a, b) => b.count - a.count || b.share_pct - a.share_pct || a.short.localeCompare(b.short));
        }

        const nEdges = provenEdges.size;
        const kingCount = kingNodes.length;
        const avgSnr = allSnrs.length ? Math.round((allSnrs.reduce((a, b) => a + b, 0) / allSnrs.length) * 10) / 10 : null;
        const meanHops = hopsList.length ? Math.round((hopsList.reduce((a, b) => a + b, 0) / hopsList.length) * 100) / 100 : 0;

        let scoreInt = 0;
        let tier = nProbed === 0 ? "Unverified" : "Isolated";
        let pillars = { reachability: 0, link_quality: 0, spof_resilience: 0, hop_efficiency: 0, king_backbone: 0 };

        if (nTraced > 0) {
          const conf = Math.max(0.3, Math.min(1.0, nProbed / Math.min(8, Math.max(1, nLive))));
          const sweepRate = nTraced / Math.max(1, nProbed);
          const meshCov = Math.min(1.0, nTraced / Math.max(1, nLive));
          let pReach = Math.round(30 * (0.55 * sweepRate * conf + 0.45 * meshCov ** 0.85) * 10) / 10;

          const snrNorm = Math.max(0.2, Math.min(1.0, ((avgSnr !== null ? avgSnr : -6.5) + 18) / 22));
          const edgeRel = Math.min(1.0, nEdges / Math.max(1, nTraced));
          const pQual = Math.round(20 * conf * (0.65 * snrNorm + 0.35 * edgeRel) * 10) / 10;

          let sWorst = 1.0;
          let sAvg = 1.0;
          if (kingNodes.length > 0 && nTraced >= 2) {
            const survs = kingNodes.map((k) => Math.max(0, (nTraced - k.count) / nTraced)).sort((a, b) => a - b);
            sWorst = survs[0];
            const top3 = survs.slice(0, 3);
            sAvg = top3.reduce((a, b) => a + b, 0) / top3.length;
          }
          const pSpof = Math.round(25 * conf * (0.65 * sWorst + 0.35 * sAvg) * 10) / 10;

          const le3 = hopsList.filter((h) => h <= 3).length / Math.max(1, hopsList.length);
          const hopEff = Math.max(0, Math.min(1.0, (4.5 - meanHops) / 3.5));
          const pHops = Math.round(15 * conf * (0.65 * le3 + 0.35 * hopEff) * 10) / 10;

          let pKing: number;
          if (totalMultihop === 0) {
            pKing = Math.round(5 * conf * 10) / 10;
          } else {
            const targetK = Math.max(2, Math.min(4, Math.round(Math.max(2, totalMultihop) / 4)));
            const kRatio = Math.min(1.0, kingCount / targetK);
            pKing = Math.round(10 * conf * (kingCount >= 2 ? 0.6 * kRatio + 0.4 : 0.55 * kRatio) * 10) / 10;
          }

          const rawSum = pReach + pQual + pSpof + pHops + pKing;
          scoreInt = Math.max(0, Math.min(100, Math.round(rawSum)));
          const resid = Math.round((scoreInt - Math.round(rawSum * 10) / 10) * 10) / 10;
          if (Math.abs(resid) >= 0.1 && pReach + resid >= 0 && pReach + resid <= 30) {
            pReach = Math.round((pReach + resid) * 10) / 10;
          }
          pillars = {
            reachability: pReach,
            link_quality: pQual,
            spof_resilience: pSpof,
            hop_efficiency: pHops,
            king_backbone: pKing,
          };
          tier =
            scoreInt >= 85
              ? "Fortress Mesh"
              : scoreInt >= 70
              ? "Robust"
              : scoreInt >= 50
              ? "Moderate"
              : scoreInt >= 30
              ? "Fragile"
              : "Fragmented";
        }

        const fallbackKings =
          kingNodes.length > 0
            ? kingNodes
            : (sw.kingNodes || []).map((kid) => {
                const kn = nodeById.get(kid.toLowerCase());
                return { id: kid, short: kn?.shortName || kid.slice(-4), name: kn?.name || kid, count: 0, share_pct: 0 };
              });

        return {
          score: scoreInt,
          tier,
          king_count: fallbackKings.length,
          king_nodes: fallbackKings,
          traced_nodes: nTraced,
          failed_nodes: nFailed,
          probed_nodes: nProbed,
          live_nodes: nLive,
          proven_hops: nEdges,
          avg_snr: avgSnr,
          mean_hops: meanHops,
          pillars,
          radio: sw.viaRadio || "",
        };
      };

      const normSweeps = [...combinedSweeps]
        .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
        .map((sw) => {
          const conn = computeMobileSweepConnectedness(sw);
          return {
            ...sw,
            started_at: sw.startedAt,
            ended_at: sw.endedAt,
            duration_sec: Math.max(1, (sw.endedAt || 0) - (sw.startedAt || 0)),
            success_count: sw.tracedOk,
            probed_count: Math.max(sw.totalProbed || 0, sw.tracedOk || 0),
            total_targets: Math.max(sw.totalTargets || 0, sw.totalProbed || 0, sw.tracedOk || 0),
            radio: sw.viaRadio,
            completion_state: sw.completionState || "completed",
            score: conn.score,
            tier: conn.tier,
            connectedness: conn,
          };
        });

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
      syncDomLiveWindowIfChanged();
      const rfNodes = toRfNodes(radio.getNodesArray(), radio.clientGps);
      const { coverage } = await rfClient.ensureFreshCoverage(rfNodes, radio.activeTraces);
      return jsonResponse(coverage);
    }

    if (p === "/api/v1/connectedness" || p === "/mesh-connectedness.json") {
      syncDomLiveWindowIfChanged();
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
      if (!hasNativeAppUpdater()) {
        return jsonResponse(buildFallbackUpdateStatus(false));
      }
      const force = qs.get("force") === "1" || qs.get("force") === "true";
      const includePrerelease = qs.get("channel") === "preview" || qs.get("prerelease") === "1";
      try {
        const res = await MeshMapsSweep.checkAppUpdate({ force, includePrerelease });
        return jsonResponse(res);
      } catch {
        return jsonResponse(buildFallbackUpdateStatus(true));
      }
    }

    if (p === "/api/apply-update" && method === "POST") {
      if (!hasNativeAppUpdater()) {
        return jsonResponse({ ok: false, error: "Native APK updater unavailable" }, 400);
      }
      const b = await readJsonBody(input, init);
      const targetTag = typeof b.targetTag === "string" ? b.targetTag.trim() : "";
      const includePrerelease = Boolean(b.includePrerelease);
      try {
        const res = await MeshMapsSweep.startAppUpdate({ targetTag, includePrerelease });
        return jsonResponse(res, res.ok ? 200 : 409);
      } catch (err: unknown) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    if (p === "/api/update-progress" || p === "/update-progress.json") {
      const sw = MeshMapsSweep as unknown as { getAppUpdateProgress?: () => Promise<unknown> };
      if (typeof sw.getAppUpdateProgress !== "function") {
        return jsonResponse({});
      }
      try {
        const prog = await sw.getAppUpdateProgress();
        return jsonResponse(prog);
      } catch {
        return jsonResponse({});
      }
    }

    return origFetch(input, init);
  };
}

if (Capacitor.isNativePlatform()) {
  installNativeStandaloneTransport();
}
