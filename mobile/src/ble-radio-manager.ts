import { BleClient, ConnectionPriority, numbersToDataView, dataViewToNumbers } from "@capacitor-community/bluetooth-le";
import { Preferences } from "@capacitor/preferences";
import { Geolocation } from "@capacitor/geolocation";
import {
  BG_NODEDB_CONFIG_ID,
  FULL_CONFIG_ID,
  NODELESS_CONFIG_ID,
  PORTNUM,
  decodeFromRadio,
  decodeToRadio,
  encodeFromRadioChatPacket,
  encodeFromRadioConfigComplete,
  encodeFromRadioDefaultChannel,
  encodeFromRadioDefaultConfig,
  encodeFromRadioDefaultModuleConfig,
  encodeFromRadioMetadata,
  encodeFromRadioMyInfo,
  encodeFromRadioNodeInfo,
  encodeFromRadioQueueStatus,
  encodePositionRequestPacket,
  encodeTextMessagePacket,
  encodeToRadioHeartbeat,
  encodeToRadioWantConfig,
  encodeTraceroutePacket,
  frameStreamPacket,
  hwModelEnumToName,
  inspectFromRadioRaw,
  nodeIdToNum,
  numToNodeId,
  rewriteFromRadioSeq,
} from "./meshtastic-proto";
import { MeshMapsSweep } from "./sweep-plugin";
import type { RfSurveyObservation, RfSurveyTrackPoint } from "./rf-survey";

export const MESH_SERVICE_UUID = "6ba1b218-15a8-461f-9fa8-5dcae273eafd";
export const TORADIO_UUID = "f75c76d2-129e-4dad-a1dd-7866124401e7";
export const FROMRADIO_UUID = "2c55e69e-4993-11ed-b878-0242ac120002";
export const FROMNUM_UUID = "ed9da18c-a800-4f66-a670-aa7547e34453";

export const COOLDOWN_SEC = 34; // Strict Meshtastic ~30s firmware TRACEROUTE_APP cooldown + 4s margin
const PROBE_TIMEOUT_SEC = 36; // Full 3-4 hop LongFast round-trip window before declaring timeout

export interface PowerSample {
  ts: number;
  pct: number;
  v: number;
  currentMa?: number | null;
  solarV?: number | null;
  txUtil?: number | null;
  extPower?: boolean;
}

export interface MeshNodeRecord {
  id: string;
  num: number;
  name: string;
  shortName: string;
  lat: number | null;
  lon: number | null;
  alt: number;
  satsInView?: number | null;
  battery: number | null;
  voltage?: number | null;
  chUtil?: number | null;
  airUtilTx?: number | null;
  uptimeSeconds?: number | null;
  currentMa?: number | null;
  solarV?: number | null;
  extPower?: boolean;
  isFavorite?: boolean;
  powerHistory?: PowerSample[];
  snr: number | null;
  lastHeard: number;
  hopsAway: number | null;
  relayNode?: number;
  role: string;
  hwModel?: string | number;
  viaMqtt?: boolean;
  isLocalActive?: boolean;
  isKing?: boolean;
  promotedByTrace?: boolean;
  source: string;
}

export interface TraceRecord {
  destId: string;
  destNum: number;
  destName: string;
  originId: string;
  originName: string;
  status: "traced" | "failed" | "probing";
  hops: number;
  path: string[];
  path_labels: string[];
  path_coords: Array<[number, number] | null>;
  routeBack?: string[];
  snrs: number[];
  snrBack?: number[];
  ts: number;
  reqId?: number;
  viaRadio?: string;
}

export interface SweepSummary {
  id: string;
  startedAt: number;
  endedAt: number;
  originId: string;
  originName: string;
  viaRadio: string;
  mode: string;
  totalProbed: number;
  tracedOk: number;
  failedCount: number;
  kingNodes: string[];
  traceIds: string[];
}

export interface ChatMessage {
  id: number;
  from: string;
  fromName: string;
  fromShort: string;
  to: string;
  channel: number;
  threadKey: string;
  text: string;
  ts: number;
  outgoing?: boolean;
  delivery?: "sending" | "sent" | "ack" | "nak";
}

export interface RadioEntry {
  address: string;
  name: string;
  type: "ble" | "tcp";
  rssi?: number;
  state: "connected" | "syncing" | "disconnected" | "available";
  packets: number;
  cached: boolean;
  cachedNodes: number;
  cachedMessages: number;
  seen_ts: number;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function validCoord(lat: number | null | undefined, lon: number | null | undefined): boolean {
  if (typeof lat !== "number" || typeof lon !== "number") return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4) return false;
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

export class StandaloneRadioManager {
  public switchEpoch = 1;
  public activeAddr = "";
  public activeType: "ble" | "tcp" | null = null;
  public activeName = "";
  public connected = false;
  public connecting = false;
  public statusText = "Standalone Android Ready — Tap Radio Switcher to connect";
  public myNodeNum = 0;
  public packetCount = 0;

  public nodes = new Map<number, MeshNodeRecord>();
  public channels = new Map<number, { index: number; name: string; role: number }>();
  public activeTraces: Record<string, TraceRecord> = {};
  public traceHistory: Array<TraceRecord & { id: string }> = [];
  public sweepHistory: SweepSummary[] = [];
  public neighborLinks: Array<{ from: string; to: string; snr?: number; ts: number }> = [];
  public chatMessages: ChatMessage[] = [];
  public discoveredRadios = new Map<string, RadioEntry>();
  public savedRadios = new Map<string, RadioEntry>();
  public clientGps: { lat: number | null; lon: number | null; ts: number } = { lat: null, lon: null, ts: 0 };
  public surveyObservations: RfSurveyObservation[] = [];
  public surveyTrack: RfSurveyTrackPoint[] = [];
  public powerHistoryByNode = new Map<string, PowerSample[]>();
  private lastWebTeeByKey = new Map<string, number>();
  private lastWebTraceTxSec = 0;

  public recordSurveyTrackPoint(lat: number, lon: number): void {
    if (!validCoord(lat, lon)) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const prev = this.surveyTrack[this.surveyTrack.length - 1];
    if (prev && Math.abs(prev.lat - lat) < 0.00025 && Math.abs(prev.lon - lon) < 0.00025 && nowSec - prev.ts < 20) {
      return;
    }
    this.surveyTrack.push({ ts: nowSec, lat, lon, radioReady: this.connected });
    if (this.surveyTrack.length > 1500) {
      this.surveyTrack.splice(0, this.surveyTrack.length - 1500);
    }
  }

  // Auto-Trace state (34s strict cooldown)
  public autoEnabled = false;
  public autoMode: "untraced" | "all" | "continuous" = "untraced";
  public liveWindowSec = 2700; // 45m active RF window (prevents burning 15m probing stale 90m-old drive-by ghosts)
  public autoState: "idle" | "probing" | "cooldown" | "waiting_radio" | "complete" = "idle";
  public autoDone = 0;
  public autoTotal = 0;
  public autoTracedOk = 0;
  public autoFailedCount = 0;
  public lastTxSec = 0;
  private lastTimeoutSec = 0;
  public manualQueue: Array<{ destNum: number; destId: string; destName: string }> = [];
  public currentProbe: {
    destNum: number;
    destId: string;
    destName: string;
    reqId: number;
    txSec: number;
    isManual: boolean;
  } | null = null;

  private activeSweepAcc: {
    id: string;
    startedAt: number;
    probedSet: Set<string>;
    okSet: Set<string>;
    failSet: Set<string>;
    traceIds: string[];
  } | null = null;

  private bleInitialized = false;
  private draining = false;
  private drainAgain = false;
  private gattChain: Promise<unknown> = Promise.resolve();
  private userDisconnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private clearGenByAddr = new Map<string, number>();
  private notifSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private lastNotifSig = "";
  private knownCoordsById = new Map<string, { lat: number; lon: number; alt: number; ts: number }>();
  private queriedMissingPosIds = new Set<string>();
  private lastPersistedByKey = new Map<string, string>();
  private connGen = 0;
  private tickInFlight = false;

  private async setPrefIfChanged(key: string, value: string): Promise<void> {
    if (this.lastPersistedByKey.get(key) === value) return;
    await Preferences.set({ key, value });
    this.lastPersistedByKey.set(key, value);
  }

  private recordKnownCoord(
    id: string | undefined,
    lat: number | null | undefined,
    lon: number | null | undefined,
    alt?: number | null,
    ts = Math.floor(Date.now() / 1000)
  ): void {
    if (!id || !validCoord(lat, lon)) return;
    const low = id.trim().toLowerCase();
    if (!low) return;
    const prev = this.knownCoordsById.get(low);
    if (!prev || ts >= prev.ts) {
      if (prev) this.knownCoordsById.delete(low);
      this.knownCoordsById.set(low, {
        lat: lat!,
        lon: lon!,
        alt: typeof alt === "number" && Number.isFinite(alt) ? alt : (prev?.alt ?? 0),
        ts,
      });
      while (this.knownCoordsById.size > 600) {
        const oldest = this.knownCoordsById.keys().next().value;
        if (!oldest) break;
        this.knownCoordsById.delete(oldest);
      }
    }
  }

  // Live CMD / Bridge Log Ring + Active Sync Progress tracker for Radio Switcher UI
  private logSeq = 0;
  private logRing: Array<{ seq: number; text: string }> = [];
  private syncState: {
    active: boolean;
    addr: string;
    name: string;
    phase: string;
    percent: number;
    packetsRx: number;
    nodesLoaded: number;
    configsLoaded: number;
    expectedTotal: number;
    startedMs: number;
  } = {
    active: false,
    addr: "",
    name: "",
    phase: "Idle",
    percent: 0,
    packetsRx: 0,
    nodesLoaded: 0,
    configsLoaded: 0,
    expectedTotal: 40,
    startedMs: 0,
  };

  public appendLog(tag: string, message: string): void {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    this.logSeq += 1;
    this.logRing.push({
      seq: this.logSeq,
      text: `[${hh}:${mm}:${ss}] [${tag}] ${message}`,
    });
    if (this.logRing.length > 600) {
      this.logRing.splice(0, this.logRing.length - 600);
    }
  }

  public getLogsSince(sinceSeq = 0): { seq: number; lines: Array<{ seq: number; text: string }> } {
    return {
      seq: this.logSeq,
      lines: this.logRing.filter((item) => item.seq > sinceSeq),
    };
  }

  private beginSyncTracker(addr: string, name: string, phase: string, expectedTotal: number): void {
    this.syncState = {
      active: true,
      addr,
      name,
      phase,
      percent: 6,
      packetsRx: 0,
      nodesLoaded: this.nodes.size,
      configsLoaded: this.rawCfg.configs.size + this.rawCfg.modules.size + this.rawCfg.channels.size,
      expectedTotal: Math.max(24, expectedTotal),
      startedMs: Date.now(),
    };
  }

  private advanceSyncTracker(phaseHint?: string): void {
    if (!this.syncState.active) return;
    this.syncState.packetsRx += 1;
    this.syncState.nodesLoaded = this.nodes.size;
    this.syncState.configsLoaded = this.rawCfg.configs.size + this.rawCfg.modules.size + this.rawCfg.channels.size;
    if (phaseHint) this.syncState.phase = phaseHint;
    const rawPct = Math.round((this.syncState.packetsRx / Math.max(1, this.syncState.expectedTotal)) * 92) + 6;
    this.syncState.percent = Math.min(96, Math.max(this.syncState.percent, rawPct));
  }

  private finishSyncTracker(ok: boolean, finalPhase: string): void {
    if (!this.syncState.active && !ok) return;
    this.syncState.phase = finalPhase;
    this.syncState.nodesLoaded = this.nodes.size;
    this.syncState.configsLoaded = this.rawCfg.configs.size + this.rawCfg.modules.size + this.rawCfg.channels.size;
    this.syncState.percent = ok ? 100 : this.syncState.percent;
    setTimeout(() => {
      if (this.syncState.percent === 100 || !ok) {
        this.syncState.active = false;
      }
    }, ok ? 2400 : 800);
  }

  // Authentic hardware FromRadio raw protobuf cache per active radio (serves 1:1 official @meshtastic/web)
  private rawCfg: {
    myInfo?: Uint8Array;
    metadata?: Uint8Array;
    deviceui?: Uint8Array;
    channels: Map<number, Uint8Array>;
    configs: Map<number, Uint8Array>;
    modules: Map<number, Uint8Array>;
    nodes: Map<number, Uint8Array>;
  } = {
    channels: new Map(),
    configs: new Map(),
    modules: new Map(),
    nodes: new Map(),
  };

  private webClients = new Map<
    string,
    {
      radioKey: string;
      seq: number;
      configDone: boolean;
      hasOpfs: boolean;
      deliveredChatIds: Set<number>;
      lastSeenMs: number;
    }
  >();

  private pruneStaleWebClients(activeCid?: string): void {
    const now = Date.now();
    for (const [k, v] of this.webClients.entries()) {
      if (k === activeCid || k.startsWith("tcp4403_")) continue;
      if (now - v.lastSeenMs > 180000) {
        this.webClients.delete(k);
      }
    }
    while (this.webClients.size > 4) {
      let oldestKey = "";
      let oldestTs = Infinity;
      for (const [k, v] of this.webClients.entries()) {
        if (k === activeCid) continue;
        if (v.lastSeenMs < oldestTs) {
          oldestTs = v.lastSeenMs;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.webClients.delete(oldestKey);
    }
  }

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private onStateChangedCallbacks: Array<() => void> = [];

  /** Serialize every BLE GATT operation on Android so TORADIO writes never collide with FROMRADIO reads. */
  private withGattLock<T>(op: () => Promise<T>): Promise<T> {
    const next = this.gattChain.then(op, op);
    this.gattChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  public onStateChanged(cb: () => void): void {
    this.onStateChangedCallbacks.push(cb);
  }

  private emitChange(): void {
    void this.syncMeshWebHubState();
    for (const cb of this.onStateChangedCallbacks) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  }

  public async init(): Promise<void> {
    let lastActive: { address: string; type: "ble" | "tcp"; name: string } | null = null;

    // Load global trace history, saved radio directory & last active radio
    try {
      const histRaw = await Preferences.get({ key: "mm_trace_history_v1" });
      if (histRaw.value) {
        const parsed = JSON.parse(histRaw.value);
        if (Array.isArray(parsed.traces)) this.traceHistory = parsed.traces;
        if (Array.isArray(parsed.sweeps)) this.sweepHistory = parsed.sweeps;
      }
      const savedRaw = await Preferences.get({ key: "mm_saved_radios_v1" });
      if (savedRaw.value) {
        const list: RadioEntry[] = JSON.parse(savedRaw.value);
        for (const r of list) {
          this.savedRadios.set(r.address.toUpperCase(), { ...r, state: "disconnected" });
        }
      }
      const knownRaw = await Preferences.get({ key: "mm_known_coords_v1" });
      if (knownRaw.value) {
        const kcObj = JSON.parse(knownRaw.value) || {};
        for (const [nid, c] of Object.entries(kcObj)) {
          const rec = c as { lat?: number; lon?: number; alt?: number; ts?: number };
          this.recordKnownCoord(nid, rec?.lat, rec?.lon, rec?.alt, rec?.ts || 0);
        }
      }
      // Seed known node coordinates from trace history & saved radio caches so stationary base stations
      // (whose fixed GPS was learned on another session/radio) always render on the map when heard!
      for (const tr of this.traceHistory) {
        if (Array.isArray(tr.path) && Array.isArray(tr.path_coords)) {
          for (let i = 0; i < tr.path.length; i++) {
            const pc = tr.path_coords[i];
            if (Array.isArray(pc) && pc.length >= 2) {
              this.recordKnownCoord(tr.path[i], pc[1], pc[0], 0, tr.ts || 0);
            }
          }
        }
      }
      for (const r of this.savedRadios.values()) {
        try {
          const otherRaw = await Preferences.get({ key: `mm_nodes_${this.scopeKey(r.address)}` });
          if (otherRaw.value) {
            const parsedOther: { nodes?: MeshNodeRecord[] } = JSON.parse(otherRaw.value);
            for (const nd of parsedOther.nodes || []) {
              this.recordKnownCoord(nd.id || numToNodeId(nd.num), nd.lat, nd.lon, nd.alt, nd.lastHeard || 0);
            }
          }
        } catch {
          /* ignore */
        }
      }
      const epochRaw = await Preferences.get({ key: "mm_switch_epoch_v1" });
      if (epochRaw.value) {
        this.switchEpoch = Math.max(1, Number.parseInt(epochRaw.value, 10) || 1);
      }
      const lastRaw = await Preferences.get({ key: "mm_last_active_radio_v1" });
      if (lastRaw.value) {
        const parsedLast = JSON.parse(lastRaw.value);
        if (parsedLast && typeof parsedLast.address === "string" && parsedLast.address.trim()) {
          lastActive = {
            address: parsedLast.address.trim().toUpperCase(),
            type: parsedLast.type === "tcp" ? "tcp" : "ble",
            name: String(parsedLast.name || parsedLast.address),
          };
        }
      }
    } catch {
      /* ignore corrupt storage */
    }

    // Native foreground tick + TCP stream + local :8450 @meshtastic/web ToRadio listeners
    try {
      await MeshMapsSweep.addListener("nativeTick", () => {
        void this.tickAutoTrace();
      });
      await MeshMapsSweep.addListener("tcpFrame", ({ dataBase64 }) => {
        this.handleFromRadioBytes(base64ToUint8(dataBase64));
      });
      await MeshMapsSweep.addListener("tcpClosed", () => {
        if (this.activeType === "tcp") {
          this.handleDisconnect("TCP connection closed");
        }
      });
      await MeshMapsSweep.addListener("meshwebToRadio", (ev) => {
        void this.handleMeshWebToRadio(ev.reqId, ev.cid, Boolean(ev.hasOpfs), base64ToUint8(ev.dataBase64));
      });
    } catch {
      /* desktop/test fallback */
    }

    // Local fallback 1s scheduler tick (augments native Foreground Service tick)
    setInterval(() => {
      void this.tickAutoTrace();
    }, 1000);

    // Grab initial phone GPS passively if available
    void this.refreshPhoneGps();

    // Seamlessly reclaim/reconnect the active radio across basemap reloads or app launches!
    if (lastActive) {
      this.activeAddr = lastActive.address;
      this.activeType = lastActive.type;
      this.activeName = lastActive.name;
      await this.hydrateRadioCache(lastActive.address);
      this.appendLog("BOOT", `Hydrated cached state for ${lastActive.name} (${lastActive.address}) — ${this.nodes.size} nodes, ${this.chatMessages.length} chats`);
      this.emitChange();
      setTimeout(() => {
        if (this.userDisconnected) return;
        if (lastActive!.type === "ble") {
          void this.connectBle(lastActive!.address, lastActive!.name, { isReclaim: true }).catch(() => {});
        } else {
          void this.connectTcp(lastActive!.address, lastActive!.name, { isReclaim: true }).catch(() => {});
        }
      }, 120);
    } else {
      this.appendLog("BOOT", "MeshMaps Standalone Bridge ready (:8450 HTTP Web + :4403 TCP App Relay)");
      void this.syncMeshWebHubState();
    }
  }

  public async refreshPhoneGps(): Promise<void> {
    try {
      const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 6000 });
      if (validCoord(pos.coords.latitude, pos.coords.longitude)) {
        this.clientGps = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          ts: Math.floor(Date.now() / 1000),
        };
      }
    } catch {
      /* permission not granted yet */
    }
  }

  private async ensureBleInit(): Promise<void> {
    if (this.bleInitialized) return;
    await BleClient.initialize({ androidNeverForLocation: true });
    this.bleInitialized = true;
  }

  public async scanBleRadios(durationMs = 4500): Promise<RadioEntry[]> {
    await this.ensureBleInit();
    this.statusText = "Scanning Bluetooth LE for Meshtastic radios...";
    this.appendLog("SCAN", `Starting ${ (durationMs / 1000).toFixed(1) }s Bluetooth LE scan for Meshtastic radios...`);
    this.emitChange();

    const nowSec = Math.floor(Date.now() / 1000);
    await BleClient.requestLEScan(
      { services: [MESH_SERVICE_UUID], allowDuplicates: true },
      (res) => {
        const addr = res.device.deviceId.toUpperCase();
        const name = res.localName || res.device.name || `Meshtastic_${addr.slice(-5).replace(":", "")}`;
        const saved = this.savedRadios.get(addr);
        const entry: RadioEntry = {
          address: addr,
          name,
          type: "ble",
          rssi: res.rssi ?? saved?.rssi ?? -70,
          state: this.activeAddr === addr && this.connected ? "connected" : "available",
          packets: this.activeAddr === addr ? this.packetCount : 0,
          cached: Boolean(saved?.cached),
          cachedNodes: saved?.cachedNodes || 0,
          cachedMessages: saved?.cachedMessages || 0,
          seen_ts: nowSec,
        };
        this.discoveredRadios.set(addr, entry);
      }
    );

    await new Promise((r) => setTimeout(r, durationMs));
    try {
      await BleClient.stopLEScan();
    } catch {
      /* ignore */
    }

    this.statusText = this.connected
      ? `Connected to ${this.activeName}`
      : `Found ${this.discoveredRadios.size} BLE radio(s)`;
    this.emitChange();
    return this.getAvailableRadiosList();
  }

  private scopeKey(addr: string): string {
    return addr.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  }

  private clearRawCfg(): void {
    this.rawCfg = {
      channels: new Map(),
      configs: new Map(),
      modules: new Map(),
      nodes: new Map(),
    };
  }

  private async bumpSwitchEpoch(nextAddr: string): Promise<void> {
    if (this.activeAddr && this.activeAddr !== nextAddr) {
      await this.persistCurrentRadioCache();
    }
    this.switchEpoch += 1;
    await Preferences.set({ key: "mm_switch_epoch_v1", value: String(this.switchEpoch) });
    // Isolate per-radio state cleanly (Guardrail #4)
    this.nodes.clear();
    this.channels.clear();
    this.clearRawCfg();
    this.webClients.clear();
    void MeshMapsSweep.resetMeshWebClients().catch(() => {});
    this.activeTraces = {};
    this.chatMessages = [];
    this.neighborLinks = [];
    this.surveyObservations = [];
    this.surveyTrack = [];
    this.powerHistoryByNode.clear();
    this.lastWebTeeByKey.clear();
    this.myNodeNum = 0;
    this.packetCount = 0;
    this.currentProbe = null;
  }

  private async hydrateRadioCache(addr: string): Promise<number> {
    const sk = this.scopeKey(addr);
    try {
      const nRaw = await Preferences.get({ key: `mm_nodes_${sk}` });
      if (nRaw.value) {
        const parsed: { myNodeNum?: number; nodes?: MeshNodeRecord[] } = JSON.parse(nRaw.value);
        if (parsed.myNodeNum) this.myNodeNum = parsed.myNodeNum;
        for (const n of parsed.nodes || []) {
          const idLow = (n.id || numToNodeId(n.num)).toLowerCase();
          if (validCoord(n.lat, n.lon)) {
            this.recordKnownCoord(idLow, n.lat, n.lon, n.alt, n.lastHeard || 0);
          }
          const known = !validCoord(n.lat, n.lon) ? this.knownCoordsById.get(idLow) : undefined;
          this.nodes.set(n.num, {
            ...n,
            id: idLow,
            lat: validCoord(n.lat, n.lon) ? n.lat : (known?.lat ?? null),
            lon: validCoord(n.lat, n.lon) ? n.lon : (known?.lon ?? null),
            alt: n.alt || known?.alt || 0,
            hwModel: hwModelEnumToName(n.hwModel),
          });
        }
      }
      const cRaw = await Preferences.get({ key: `mm_chats_${sk}` });
      if (cRaw.value) {
        this.chatMessages = JSON.parse(cRaw.value) || [];
      }
      const tRaw = await Preferences.get({ key: `mm_traces_${sk}` });
      if (tRaw.value) {
        this.activeTraces = JSON.parse(tRaw.value) || {};
      }
      const svRaw = await Preferences.get({ key: `mm_survey_${sk}` });
      if (svRaw.value) {
        const parsedSv = JSON.parse(svRaw.value) || {};
        this.surveyObservations = Array.isArray(parsedSv.obs) ? parsedSv.obs : [];
        this.surveyTrack = Array.isArray(parsedSv.track) ? parsedSv.track : [];
      }
      const pwRaw = await Preferences.get({ key: `mm_power_${sk}` });
      if (pwRaw.value) {
        const parsedPw = JSON.parse(pwRaw.value) || {};
        this.powerHistoryByNode.clear();
        for (const [nid, arr] of Object.entries(parsedPw)) {
          if (Array.isArray(arr)) {
            this.powerHistoryByNode.set(nid.toLowerCase(), arr as PowerSample[]);
          }
        }
      }
      const rRaw = await Preferences.get({ key: `mm_rawcfg_${sk}` });
      if (rRaw.value) {
        const rc = JSON.parse(rRaw.value);
        this.clearRawCfg();
        if (typeof rc.myInfo === "string") this.rawCfg.myInfo = base64ToUint8(rc.myInfo);
        if (typeof rc.metadata === "string") this.rawCfg.metadata = base64ToUint8(rc.metadata);
        if (typeof rc.deviceui === "string") this.rawCfg.deviceui = base64ToUint8(rc.deviceui);
        if (rc.channels && typeof rc.channels === "object") {
          for (const [k, v] of Object.entries(rc.channels)) {
            if (typeof v === "string") this.rawCfg.channels.set(Number(k), base64ToUint8(v));
          }
        }
        if (rc.configs && typeof rc.configs === "object") {
          for (const [k, v] of Object.entries(rc.configs)) {
            if (typeof v === "string") this.rawCfg.configs.set(Number(k), base64ToUint8(v));
          }
        }
        if (rc.modules && typeof rc.modules === "object") {
          for (const [k, v] of Object.entries(rc.modules)) {
            if (typeof v === "string") this.rawCfg.modules.set(Number(k), base64ToUint8(v));
          }
        }
        if (rc.nodes && typeof rc.nodes === "object") {
          for (const [k, v] of Object.entries(rc.nodes)) {
            if (typeof v === "string") this.rawCfg.nodes.set(Number(k), base64ToUint8(v));
          }
        }
      }
    } catch {
      /* ignore */
    }
    this.recomputeKings();
    return this.nodes.size;
  }

  public schedulePersist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.persistCurrentRadioCache();
    }, 1500);
  }

  public async clearAllTraceHistory(): Promise<void> {
    this.traceHistory = [];
    this.sweepHistory = [];
    this.activeTraces = {};
    try {
      await this.setPrefIfChanged("mm_trace_history_v1", JSON.stringify({ traces: [], sweeps: [] }));
      if (this.activeAddr) {
        const sk = this.scopeKey(this.activeAddr);
        await this.setPrefIfChanged(`mm_traces_${sk}`, JSON.stringify({}));
      }
    } catch {
      /* ignore */
    }
    this.emitChange();
  }

  public async persistCurrentRadioCache(): Promise<void> {
    if (!this.activeAddr) return;
    const sk = this.scopeKey(this.activeAddr);
    try {
      const nodeArr = Array.from(this.nodes.values());
      await this.setPrefIfChanged(`mm_nodes_${sk}`, JSON.stringify({ myNodeNum: this.myNodeNum, nodes: nodeArr }));
      await this.setPrefIfChanged(`mm_chats_${sk}`, JSON.stringify(this.chatMessages.slice(-300)));
      await this.setPrefIfChanged(`mm_traces_${sk}`, JSON.stringify(this.activeTraces));
      await this.setPrefIfChanged(
        `mm_survey_${sk}`,
        JSON.stringify({
          obs: this.surveyObservations.slice(-1200),
          track: this.surveyTrack.slice(-1000),
        })
      );
      const pwObj: Record<string, PowerSample[]> = {};
      for (const [nid, samples] of this.powerHistoryByNode.entries()) {
        if (samples.length > 0) {
          pwObj[nid] = samples.slice(-72);
        }
      }
      await this.setPrefIfChanged(`mm_power_${sk}`, JSON.stringify(pwObj));

      const serMap = (m: Map<number, Uint8Array>): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [k, v] of m.entries()) {
          out[String(k)] = uint8ToBase64(v);
        }
        return out;
      };
      await this.setPrefIfChanged(
        `mm_rawcfg_${sk}`,
        JSON.stringify({
          myInfo: this.rawCfg.myInfo ? uint8ToBase64(this.rawCfg.myInfo) : undefined,
          metadata: this.rawCfg.metadata ? uint8ToBase64(this.rawCfg.metadata) : undefined,
          deviceui: this.rawCfg.deviceui ? uint8ToBase64(this.rawCfg.deviceui) : undefined,
          channels: serMap(this.rawCfg.channels),
          configs: serMap(this.rawCfg.configs),
          modules: serMap(this.rawCfg.modules),
          nodes: serMap(this.rawCfg.nodes),
        })
      );

      await this.setPrefIfChanged(
        "mm_trace_history_v1",
        JSON.stringify({
          traces: this.traceHistory.slice(-1500),
          sweeps: this.sweepHistory.slice(-200),
        })
      );
      if (this.knownCoordsById.size > 0) {
        const kcOut: Record<string, { lat: number; lon: number; alt: number; ts: number }> = {};
        for (const [nid, rec] of this.knownCoordsById.entries()) {
          kcOut[nid] = rec;
        }
        await this.setPrefIfChanged("mm_known_coords_v1", JSON.stringify(kcOut));
      }

      const entry: RadioEntry = {
        address: this.activeAddr,
        name: this.activeName || this.activeAddr,
        type: this.activeType || "ble",
        state: this.connected ? "connected" : "disconnected",
        packets: this.packetCount,
        cached: nodeArr.length > 0 || this.rawCfg.configs.size > 0,
        cachedNodes: nodeArr.length,
        cachedMessages: this.chatMessages.length,
        seen_ts: Math.floor(Date.now() / 1000),
      };
      this.savedRadios.set(this.activeAddr, entry);
      await this.setPrefIfChanged("mm_saved_radios_v1", JSON.stringify(Array.from(this.savedRadios.values())));
    } catch {
      /* ignore quota warnings */
    }
  }

  public async clearRadioCache(address: string): Promise<void> {
    const norm = address.trim().toUpperCase();
    if (this.activeAddr === norm && this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const sk = this.scopeKey(norm);
    const keysToWipe = [
      `mm_nodes_${sk}`,
      `mm_chats_${sk}`,
      `mm_traces_${sk}`,
      `mm_survey_${sk}`,
      `mm_rawcfg_${sk}`,
      `mm_power_${sk}`,
    ];
    for (const k of keysToWipe) {
      this.lastPersistedByKey.delete(k);
      await Preferences.remove({ key: k });
    }
    this.clearGenByAddr.set(norm, (this.clearGenByAddr.get(norm) || 0) + 1);
    const existing = this.savedRadios.get(norm);
    if (existing) {
      existing.cached = false;
      existing.cachedNodes = 0;
      existing.cachedMessages = 0;
      await this.setPrefIfChanged("mm_saved_radios_v1", JSON.stringify(Array.from(this.savedRadios.values())));
    }
    if (this.activeAddr === norm) {
      this.nodes.clear();
      this.chatMessages = [];
      this.activeTraces = {};
      this.surveyObservations = [];
      this.surveyTrack = [];
      this.powerHistoryByNode.clear();
      this.neighborLinks = [];
      this.clearRawCfg();
      this.webClients.clear();
      void MeshMapsSweep.resetMeshWebClients().catch(() => {});
      this.emitChange();
    }
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleAutoReconnect(): void {
    if (this.userDisconnected || !this.activeAddr || !this.activeType) return;
    this.cancelReconnectTimer();
    const delays = [1500, 3000, 5000, 8000, 12000];
    const delayMs = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt += 1;
    const targetAddr = this.activeAddr;
    const targetType = this.activeType;
    const targetName = this.activeName;
    this.statusText = `Reconnecting to ${targetName || targetAddr} (attempt ${this.reconnectAttempt})...`;
    this.connecting = true;
    this.emitChange();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.userDisconnected || this.connected || this.activeAddr !== targetAddr) return;
      if (targetType === "ble") {
        void this.connectBle(targetAddr, targetName, { isReconnect: true }).catch(() => {});
      } else {
        void this.connectTcp(targetAddr, targetName, { isReconnect: true }).catch(() => {});
      }
    }, delayMs);
  }

  public async connectBle(
    address: string,
    nameHint?: string,
    opts?: { isReconnect?: boolean; isReclaim?: boolean }
  ): Promise<void> {
    const norm = address.trim().toUpperCase();
    const isSameRadioHeal = Boolean((opts?.isReconnect || opts?.isReclaim) && this.activeAddr === norm);
    this.userDisconnected = false;
    this.cancelReconnectTimer();

    if (!isSameRadioHeal) {
      await this.disconnectCurrent(false);
    } else {
      await this.withGattLock(async () => {
        await BleClient.disconnect(norm).catch(() => {});
      });
    }
    const myGen = ++this.connGen;
    await this.ensureBleInit();
    if (this.connGen !== myGen) return;
    if (!isSameRadioHeal) {
      await this.bumpSwitchEpoch(norm);
    }

    this.connecting = true;
    this.activeAddr = norm;
    this.activeType = "ble";
    this.activeName = nameHint || this.discoveredRadios.get(norm)?.name || this.savedRadios.get(norm)?.name || norm;
    const warmCount = this.nodes.size > 0 && isSameRadioHeal ? this.nodes.size : await this.hydrateRadioCache(norm);
    if (this.connGen !== myGen) return;
    this.statusText = isSameRadioHeal
      ? `Reconnecting BLE to ${this.activeName}...`
      : `Connecting BLE to ${this.activeName}...`;
    this.emitChange();

    let gattConnected = false;
    try {
      await this.withGattLock(async () => {
        await BleClient.connect(norm, () => {
          if (this.connGen === myGen && this.activeAddr === norm) {
            this.handleDisconnect(`Connection lost to ${this.activeName}`);
          }
        });
      });
      gattConnected = true;
      if (this.connGen !== myGen) {
        await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
        return;
      }

      await this.withGattLock(async () => {
        await BleClient.requestConnectionPriority(norm, ConnectionPriority.CONNECTION_PRIORITY_HIGH).catch(() => {});
      });

      await this.withGattLock(async () => {
        await BleClient.startNotifications(norm, MESH_SERVICE_UUID, FROMNUM_UUID, () => {
          if (this.connGen === myGen) {
            void this.drainFromRadio();
          }
        });
      });

      const needFullCfg = warmCount < 2 || this.rawCfg.configs.size < 4;
      const wantId = needFullCfg ? FULL_CONFIG_ID : NODELESS_CONFIG_ID;
      const expectedPkts = needFullCfg ? Math.max(60, warmCount + 34) : 32;
      this.beginSyncTracker(
        norm,
        this.activeName,
        needFullCfg ? "Downloading Radio Config & NodeDB..." : `Fast Delta Sync (${warmCount} cached nodes)...`,
        expectedPkts
      );
      this.appendLog(
        "BLE",
        `${isSameRadioHeal ? "Reclaimed" : "Connected"} GATT link to ${this.activeName} (${norm}) · requesting ${needFullCfg ? "full NodeDB" : "fast delta"}`
      );
      this.statusText = !needFullCfg
        ? `Fast delta sync (${warmCount} cached nodes) on ${this.activeName}...`
        : `Syncing Radio Config & NodeDB from ${this.activeName}...`;
      this.emitChange();
      await this.sendRawToRadio(encodeToRadioWantConfig(wantId));
      await this.drainFromRadio();
      if (this.connGen !== myGen) {
        await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
        return;
      }

      this.connected = true;
      this.connecting = false;
      this.reconnectAttempt = 0;
      this.finishSyncTracker(true, `Synced (${this.nodes.size} nodes, ${this.channels.size || 1} ch)`);
      this.appendLog("SYNC", `Connected & ACTIVE: ${this.activeName} (${norm}) · Radio DB=${this.nodes.size} nodes`);
      this.statusText = `Connected to ${this.activeName}`;
      await Preferences.set({
        key: "mm_last_active_radio_v1",
        value: JSON.stringify({ address: norm, type: "ble", name: this.activeName }),
      }).catch(() => {});

      // Keep Android Foreground Service active while connected so One UI never suspends BLE GATT!
      this.lastNotifSig = "";
      void this.syncForegroundBanner(true);

      this.startHeartbeat();
      if (!opts?.isReconnect) {
        this.notifyFramesRadioSwitched();
      }
      this.schedulePersist();
      this.emitChange();
      this.scheduleMissingStarredPositionQuery();

      // If we used fast nodeless cache, refresh live lastHeard/hops in background 4s later
      if (!needFullCfg) {
        setTimeout(() => {
          if (this.connGen === myGen && this.connected && this.activeAddr === norm) {
            this.beginSyncTracker(norm, this.activeName, "Refreshing live NodeDB hops & lastHeard...", Math.max(30, this.nodes.size + 4));
            this.appendLog("CACHE", `Background NodeDB delta refresh started for ${this.activeName}`);
            this.emitChange();
            void this.sendRawToRadio(encodeToRadioWantConfig(BG_NODEDB_CONFIG_ID)).then(() => this.drainFromRadio());
          }
        }, 4000);
      }
    } catch (err) {
      if (gattConnected) {
        await this.withGattLock(async () => {
          await BleClient.stopNotifications(norm, MESH_SERVICE_UUID, FROMNUM_UUID).catch(() => {});
          await BleClient.disconnect(norm).catch(() => {});
        });
      }
      if (this.connGen !== myGen) return;
      this.connecting = false;
      this.connected = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.finishSyncTracker(false, `Sync failed: ${msg}`);
      this.appendLog("ERR", `BLE connection failed (${norm}): ${msg}`);
      this.statusText = `BLE connection failed: ${msg}`;
      this.emitChange();
      if (isSameRadioHeal && !this.userDisconnected) {
        this.scheduleAutoReconnect();
      }
      throw err;
    }
  }

  public async connectTcp(
    hostPort: string,
    nameHint?: string,
    opts?: { isReconnect?: boolean; isReclaim?: boolean }
  ): Promise<void> {
    const raw = hostPort.trim();
    let host = "";
    let portStr = "4403";
    if (raw.startsWith("[")) {
      const closeBracket = raw.indexOf("]");
      if (closeBracket > 1) {
        host = raw.slice(1, closeBracket).trim();
        const rest = raw.slice(closeBracket + 1).trim();
        if (rest.startsWith(":")) portStr = rest.slice(1).trim();
      }
    } else {
      const lastColon = raw.lastIndexOf(":");
      if (lastColon > 0 && raw.indexOf(":") === lastColon) {
        host = raw.slice(0, lastColon).trim();
        portStr = raw.slice(lastColon + 1).trim();
      } else {
        host = raw;
      }
    }
    const port = Number.parseInt(portStr || "4403", 10);
    if (!host || !Number.isFinite(port) || port < 1 || port > 65535) {
      throw new Error("Invalid TCP host or port (expected IP:port, e.g. 192.168.4.1:4403)");
    }
    const lowHost = host.toLowerCase();
    if (
      lowHost === "localhost" ||
      lowHost === "::1" ||
      lowHost === "[::1]" ||
      lowHost === "0.0.0.0" ||
      lowHost.startsWith("127.") ||
      port === 8450
    ) {
      throw new Error("Cannot connect TCP client to localhost/loopback; enter a remote LAN or Hotspot Meshtastic IP");
    }
    const normHost = host.includes(":") ? `[${host.toUpperCase()}]` : host.toUpperCase();
    const norm = `${normHost}:${port}`;
    const isSameRadioHeal = Boolean((opts?.isReconnect || opts?.isReclaim) && this.activeAddr === norm);
    this.userDisconnected = false;
    this.cancelReconnectTimer();

    if (!isSameRadioHeal) {
      await this.disconnectCurrent(false);
    }
    const myGen = ++this.connGen;
    if (!isSameRadioHeal) {
      await this.bumpSwitchEpoch(norm);
    }

    this.connecting = true;
    this.activeAddr = norm;
    this.activeType = "tcp";
    this.activeName = nameHint || `TCP ${normHost}:${port}`;
    const warmCount = this.nodes.size > 0 && isSameRadioHeal ? this.nodes.size : await this.hydrateRadioCache(norm);
    if (this.connGen !== myGen) return;
    this.statusText = `Connecting TCP to ${normHost}:${port}...`;
    this.emitChange();

    try {
      this.beginSyncTracker(norm, this.activeName, `Connecting TCP ${normHost}:${port}...`, Math.max(45, warmCount + 32));
      this.appendLog("TCP", `Connecting TCP stream to ${normHost}:${port}...`);
      await MeshMapsSweep.tcpConnect({ host, port });
      if (this.connGen !== myGen) {
        await MeshMapsSweep.tcpDisconnect().catch(() => {});
        return;
      }
      const wantId = warmCount >= 2 && this.rawCfg.configs.size >= 4 ? NODELESS_CONFIG_ID : FULL_CONFIG_ID;
      await this.sendRawToRadio(encodeToRadioWantConfig(wantId));

      this.connected = true;
      this.connecting = false;
      this.reconnectAttempt = 0;
      this.appendLog("SYNC", `Connected & ACTIVE over TCP: ${this.activeName} (${normHost}:${port})`);
      this.statusText = `Connected to ${this.activeName}`;
      await Preferences.set({
        key: "mm_last_active_radio_v1",
        value: JSON.stringify({ address: norm, type: "tcp", name: this.activeName }),
      }).catch(() => {});

      this.lastNotifSig = "";
      void this.syncForegroundBanner(true);

      this.startHeartbeat();
      if (!opts?.isReconnect) {
        this.notifyFramesRadioSwitched();
      }
      this.schedulePersist();
      this.emitChange();
      this.scheduleMissingStarredPositionQuery();
      this.notifyMapTraceChanged();
    } catch (err) {
      await MeshMapsSweep.tcpDisconnect().catch(() => {});
      if (this.connGen !== myGen) return;
      this.connecting = false;
      this.connected = false;
      this.statusText = `TCP connection failed: ${err instanceof Error ? err.message : String(err)}`;
      this.emitChange();
      if (isSameRadioHeal && !this.userDisconnected) {
        this.scheduleAutoReconnect();
      }
      throw err;
    }
  }

  private scheduleMissingStarredPositionQuery(): void {
    setTimeout(() => {
      if (!this.connected || this.currentProbe) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const missing = Array.from(this.nodes.values())
        .filter((n) => {
          if (n.num === this.myNodeNum || n.isLocalActive || n.viaMqtt) return false;
          const idLow = (n.id || numToNodeId(n.num)).toLowerCase();
          if (validCoord(n.lat, n.lon) || this.knownCoordsById.has(idLow)) return false;
          if (this.queriedMissingPosIds.has(idLow)) return false;
          const isLive = n.lastHeard > 0 && nowSec - n.lastHeard <= 7200;
          return isLive && Boolean(n.isFavorite || (n.hopsAway === 0 && /BASE|ROUTER|REPEATER/i.test(n.role)));
        })
        .slice(0, 2);

      missing.forEach((n, idx) => {
        const idLow = (n.id || numToNodeId(n.num)).toLowerCase();
        this.queriedMissingPosIds.add(idLow);
        setTimeout(() => {
          if (!this.connected || this.currentProbe) return;
          const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
          const reqBytes = encodePositionRequestPacket(n.num, pktId, Math.min(5, Math.max(2, (n.hopsAway ?? 1) + 2)));
          void this.sendRawToRadio(reqBytes).catch(() => {});
        }, idx * 4500);
      });
    }, 6500);
  }

  public async disconnectCurrent(byUser = true): Promise<void> {
    if (byUser) {
      this.connGen += 1;
      this.userDisconnected = true;
      this.cancelReconnectTimer();
      await Preferences.remove({ key: "mm_last_active_radio_v1" }).catch(() => {});
    }
    this.stopHeartbeat();
    const prevAddr = this.activeAddr;
    const prevType = this.activeType;
    this.connected = false;
    this.connecting = false;

    if (prevAddr) {
      await this.persistCurrentRadioCache();
      if (prevType === "ble") {
        await this.withGattLock(async () => {
          try {
            await BleClient.stopNotifications(prevAddr, MESH_SERVICE_UUID, FROMNUM_UUID);
          } catch {
            /* ignore */
          }
          try {
            await BleClient.disconnect(prevAddr);
          } catch {
            /* ignore */
          }
        });
      } else if (prevType === "tcp") {
        try {
          await MeshMapsSweep.tcpDisconnect();
        } catch {
          /* ignore */
        }
      }
    }
    if (this.notifSyncTimer) {
      clearTimeout(this.notifSyncTimer);
      this.notifSyncTimer = null;
    }
    this.lastNotifSig = "";
    if (byUser && !this.autoEnabled) {
      void MeshMapsSweep.stopForegroundSweep().catch(() => {});
    }
    this.statusText = "Disconnected";
    this.emitChange();
  }

  private handleDisconnect(reason: string): void {
    this.stopHeartbeat();
    this.connected = false;
    this.connecting = false;
    this.statusText = reason;
    if (this.autoEnabled) {
      this.autoState = "waiting_radio";
    }
    this.emitChange();
    if (!this.userDisconnected && this.activeAddr) {
      this.scheduleAutoReconnect();
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected) return;
      void this.sendRawToRadio(encodeToRadioHeartbeat());
      if (this.activeType === "ble") {
        void this.drainFromRadio();
      }
      void this.syncForegroundBanner();
    }, 30000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private notifyFramesRadioSwitched(): void {
    const key = `${this.activeAddr}|${this.myNodeNum ? numToNodeId(this.myNodeNum) : ""}|${this.switchEpoch}`;
    document.querySelectorAll("iframe").forEach((ifr) => {
      try {
        const rawSrc = ifr.getAttribute("src") || "";
        if (!rawSrc) return;
        const targetOrigin = new URL(rawSrc, window.location.href).origin;
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(targetOrigin) || targetOrigin === window.location.origin) {
          ifr.contentWindow?.postMessage({ type: "meshmaps-radio-switched", key }, targetOrigin);
        }
      } catch {
        /* ignore */
      }
    });
  }

  private async sendRawToRadio(protoBytes: Uint8Array): Promise<void> {
    if (!this.activeAddr) return;
    if (this.activeType === "ble") {
      const addr = this.activeAddr;
      await this.withGattLock(async () => {
        await BleClient.write(addr, MESH_SERVICE_UUID, TORADIO_UUID, numbersToDataView(Array.from(protoBytes)));
      });
    } else if (this.activeType === "tcp") {
      const framed = frameStreamPacket(protoBytes);
      await MeshMapsSweep.tcpWrite({ dataBase64: uint8ToBase64(framed) });
    }
  }

  private async drainFromRadio(): Promise<void> {
    if (this.activeType !== "ble" || !this.activeAddr) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        for (let iter = 0; iter < 260; iter++) {
          if (!this.activeAddr || this.activeType !== "ble") break;
          const addr = this.activeAddr;
          const dv = await this.withGattLock(() => BleClient.read(addr, MESH_SERVICE_UUID, FROMRADIO_UUID));
          if (!dv || dv.byteLength === 0) break;
          const bytes = new Uint8Array(dataViewToNumbers(dv));
          this.handleFromRadioBytes(bytes);
        }
      } while (this.drainAgain);
    } catch {
      /* read burst ended or radio busy */
    } finally {
      this.draining = false;
    }
  }

  public handleFromRadioBytes(bytes: Uint8Array): void {
    if (!bytes || bytes.byteLength === 0) return;
    this.packetCount += 1;
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Capture authentic hardware FromRadio frames for official @meshtastic/web (:8450)
    const rawInfo = inspectFromRadioRaw(bytes);
    const cloned = new Uint8Array(bytes);
    if (rawInfo.variant === "my_info") {
      this.rawCfg.myInfo = cloned;
      this.advanceSyncTracker("Reading MyNodeInfo...");
    } else if (rawInfo.variant === "metadata") {
      this.rawCfg.metadata = cloned;
      this.advanceSyncTracker("Reading Firmware Metadata...");
    } else if (rawInfo.variant === "deviceui") {
      this.rawCfg.deviceui = cloned;
      this.advanceSyncTracker();
    } else if (rawInfo.variant === "node_info" && rawInfo.nodeNum) {
      this.rawCfg.nodes.set(rawInfo.nodeNum, cloned);
      this.advanceSyncTracker(`Syncing NodeDB (${this.nodes.size + 1} nodes)...`);
    } else if (rawInfo.variant === "channel" && rawInfo.channelIndex !== undefined) {
      this.rawCfg.channels.set(rawInfo.channelIndex, cloned);
      this.advanceSyncTracker(`Syncing Channel ${rawInfo.channelIndex}...`);
    } else if (rawInfo.variant === "config" && rawInfo.subTag) {
      this.rawCfg.configs.set(rawInfo.subTag, cloned);
      this.advanceSyncTracker(`Syncing Radio Config #${rawInfo.subTag}...`);
    } else if (rawInfo.variant === "module_config" && rawInfo.subTag) {
      this.rawCfg.modules.set(rawInfo.subTag, cloned);
      this.advanceSyncTracker(`Syncing Module Config #${rawInfo.subTag}...`);
    }

    try {
      const fr = decodeFromRadio(bytes);
      if (fr.myNodeNum) {
        const hadMyNum = this.myNodeNum;
        this.myNodeNum = fr.myNodeNum;
        const existing = this.nodes.get(fr.myNodeNum);
        if (existing) {
          existing.isLocalActive = true;
          existing.hopsAway = 0;
          existing.lastHeard = nowSec;
        }
        // If TCP/BLE delivered myNodeNum asynchronously after initial connect, notify :8450 Web immediately!
        if (hadMyNum !== fr.myNodeNum) {
          void this.syncMeshWebHubState();
          this.notifyFramesRadioSwitched();
        }
      }

      if (fr.channel) {
        this.channels.set(fr.channel.index, fr.channel);
      }

      if (fr.nodeInfo && fr.nodeInfo.num > 0) {
        const ni = fr.nodeInfo;
        const prev = this.nodes.get(ni.num);
        const isLocal = ni.num === this.myNodeNum;
        const id = (ni.id || prev?.id || numToNodeId(ni.num)).toLowerCase();
        const shortName = ni.user?.shortName || prev?.shortName || id.slice(-4);
        const longName = ni.user?.longName || prev?.name || shortName;
        const knownPos = this.knownCoordsById.get(id);
        const lat = validCoord(ni.position?.lat, ni.position?.lon)
          ? ni.position!.lat!
          : validCoord(prev?.lat, prev?.lon)
          ? prev!.lat!
          : (knownPos?.lat ?? null);
        const lon = validCoord(ni.position?.lat, ni.position?.lon)
          ? ni.position!.lon!
          : validCoord(prev?.lat, prev?.lon)
          ? prev!.lon!
          : (knownPos?.lon ?? null);
        if (validCoord(ni.position?.lat, ni.position?.lon)) {
          this.recordKnownCoord(id, ni.position!.lat!, ni.position!.lon!, ni.position?.altitude, ni.lastHeard || nowSec);
        }
        const rawBatt = ni.deviceMetrics?.batteryLevel ?? prev?.battery ?? null;
        const extPwr = typeof rawBatt === "number" && rawBatt > 100 ? true : (prev?.extPower ?? false);
        const normBatt = typeof rawBatt === "number" ? Math.min(100, Math.max(0, rawBatt)) : null;

        const updatedNode: MeshNodeRecord = {
          id,
          num: ni.num,
          name: longName,
          shortName,
          lat,
          lon,
          alt: ni.position?.altitude ?? prev?.alt ?? 0,
          satsInView: ni.position?.satsInView ?? prev?.satsInView ?? null,
          battery: normBatt,
          voltage: ni.deviceMetrics?.voltage ?? prev?.voltage ?? null,
          chUtil: ni.deviceMetrics?.channelUtilization ?? prev?.chUtil ?? null,
          airUtilTx: ni.deviceMetrics?.airUtilTx ?? prev?.airUtilTx ?? null,
          uptimeSeconds: ni.deviceMetrics?.uptimeSeconds ?? prev?.uptimeSeconds ?? null,
          currentMa: prev?.currentMa ?? null,
          solarV: prev?.solarV ?? null,
          extPower: extPwr,
          isFavorite: ni.isFavorite ?? prev?.isFavorite ?? false,
          snr: ni.snr ?? prev?.snr ?? null,
          lastHeard: isLocal ? nowSec : Math.max(ni.lastHeard || 0, prev?.lastHeard || 0),
          hopsAway: isLocal ? 0 : (ni.hopsAway ?? prev?.hopsAway ?? null),
          role: ni.user?.role || prev?.role || "CLIENT",
          hwModel: ni.user?.hwModel ?? prev?.hwModel,
          viaMqtt: ni.viaMqtt ?? prev?.viaMqtt ?? false,
          isLocalActive: isLocal,
          isKing: prev?.isKing ?? false,
          promotedByTrace: prev?.promotedByTrace ?? false,
          source: "Meshtastic",
        };
        this.nodes.set(ni.num, updatedNode);
        if (ni.deviceMetrics && (ni.deviceMetrics.batteryLevel !== undefined || ni.deviceMetrics.voltage !== undefined)) {
          this.recordNodePowerSample(updatedNode, ni.lastHeard || nowSec);
        }
        this.scheduleForegroundBannerSync();
      }

      if (fr.configCompleteId) {
        this.connected = true;
        this.connecting = false;
        this.finishSyncTracker(true, `Sync Complete · ${this.nodes.size} nodes ready`);
        this.appendLog("CACHE", `Config handshake #${fr.configCompleteId} complete · ${this.nodes.size} nodes cached`);
        this.statusText = `Connected to ${this.activeName} (${this.nodes.size} nodes)`;
        this.recomputeKings();
        this.schedulePersist();
        this.emitChange();
        this.scheduleForegroundBannerSync();
      }

      if (fr.packet && fr.packet.from > 0) {
        this.ingestMeshPacket(fr.packet, nowSec);
      }

      // 2. Tee live packets (chats, ADMIN_APP config reads/ACKs, throttled node_info/telemetry) to :8450 web clients
      //    without flooding :8450's SQLite OPFS worker during background Auto-Trace sweeps!
      if (
        this.webClients.size > 0 &&
        (rawInfo.variant === "packet" ||
          rawInfo.variant === "node_info" ||
          rawInfo.variant === "queue_status" ||
          rawInfo.variant === "client_notification" ||
          rawInfo.variant === "config" ||
          rawInfo.variant === "module_config" ||
          rawInfo.variant === "channel")
      ) {
        let allowWebTee = true;
        const pnum = fr.packet?.portnum;
        if (rawInfo.variant === "packet") {
          if (pnum === PORTNUM.TRACEROUTE_APP && nowSec - this.lastWebTraceTxSec > 60) {
            allowWebTee = false;
          } else if (pnum === PORTNUM.NEIGHBORINFO_APP) {
            allowWebTee = false;
          } else if (pnum === PORTNUM.TELEMETRY_APP || pnum === PORTNUM.POSITION_APP) {
            const k = `${pnum}:${fr.packet?.from || 0}`;
            const prevTee = this.lastWebTeeByKey.get(k) || 0;
            if (fr.packet?.from !== this.myNodeNum && nowSec - prevTee < 45) {
              allowWebTee = false;
            } else {
              this.lastWebTeeByKey.set(k, nowSec);
            }
          }
        } else if (rawInfo.variant === "node_info" && rawInfo.nodeNum && rawInfo.nodeNum !== this.myNodeNum) {
          const k = `ni:${rawInfo.nodeNum}`;
          const prevTee = this.lastWebTeeByKey.get(k) || 0;
          if (nowSec - prevTee < 45) {
            allowWebTee = false;
          } else {
            this.lastWebTeeByKey.set(k, nowSec);
          }
        }

        if (allowWebTee) {
          const pktId = fr.packet?.id ? fr.packet.id >>> 0 : 0;
          const isChat = pnum === PORTNUM.TEXT_MESSAGE_APP;
          for (const [cid, cState] of this.webClients.entries()) {
            if (isChat && pktId && cState.deliveredChatIds.has(pktId)) {
              continue;
            }
            if (isChat && pktId) {
              if (cState.deliveredChatIds.size >= 600) {
                const first = cState.deliveredChatIds.values().next().value;
                if (first !== undefined) cState.deliveredChatIds.delete(first);
              }
              cState.deliveredChatIds.add(pktId);
            }
            cState.seq += 1;
            const stamped = rewriteFromRadioSeq(cloned, cState.seq);
            void MeshMapsSweep.pushMeshWebFromRadio({
              cid,
              replaceQueue: false,
              framesBase64: [uint8ToBase64(stamped)],
            }).catch(() => {});
          }
        }
      }
    } catch {
      /* ignore non-standard frame */
    }
  }

  private getCurrentRadioKey(): string {
    return this.activeAddr
      ? `${this.activeAddr}|${this.myNodeNum ? numToNodeId(this.myNodeNum) : ""}|${this.switchEpoch}`
      : "";
  }

  private deriveFallbackNodeNumFromAddr(addr: string): number {
    const hex = addr.replace(/[^0-9A-Fa-f]/g, "");
    if (hex.length >= 8) {
      const parsed = Number.parseInt(hex.slice(-8), 16) >>> 0;
      // Note: BLE MAC on ESP32/nRF52 often equals Wi-Fi/Base MAC + 1 or + 2; still unique per radio (never Base Station!)
      if (parsed > 0) return parsed;
    }
    return 0x4d4d0001;
  }

  private async syncMeshWebHubState(): Promise<void> {
    const hasCached = Boolean(this.connected || this.activeAddr || this.savedRadios.size > 0);
    const targetAddr =
      this.activeAddr ||
      (this.savedRadios.size > 0 ? Array.from(this.savedRadios.keys())[this.savedRadios.size - 1] : "");
    const clearGen = targetAddr ? this.clearGenByAddr.get(targetAddr) || 0 : 0;
    const myNodeId = this.myNodeNum ? numToNodeId(this.myNodeNum) : "";

    const sessionPayload = {
      ok: true,
      connected: this.connected,
      active_addr: targetAddr,
      cached_addr: targetAddr,
      has_cached_radio: hasCached,
      switcher_cache_key: hasCached ? `radio_cache#${clearGen}` : "",
      active_node_id: myNodeId,
      active_name: this.activeName || targetAddr || "MeshMaps Radio",
      switch_epoch: this.switchEpoch,
      chat_count: this.chatMessages.length,
      cfg_schema: "v6",
    };

    const fallbackNum = this.myNodeNum || this.deriveFallbackNodeNumFromAddr(targetAddr);
    const chatsPayload = {
      ok: true,
      active_name: this.activeName || targetAddr || "MeshMaps Radio",
      chats: this.chatMessages.slice(-250).map((m) => ({
        id: m.id >>> 0,
        from: m.from,
        from_num: nodeIdToNum(m.from) || fallbackNum,
        to: m.to,
        to_num: m.to === "^all" ? 0xffffffff : (nodeIdToNum(m.to) || 0xffffffff),
        ch: m.channel,
        text: m.text,
        ts: m.ts,
        sender_name: m.fromName,
      })),
    };

    await MeshMapsSweep.updateMeshWebSession({
      sessionJson: JSON.stringify(sessionPayload),
      chatsJson: JSON.stringify(chatsPayload),
    }).catch(() => {});
  }

  private buildMeshWebConfigBurst(
    cid: string,
    wantCfgId: number,
    hasOpfs: boolean
  ): { framesBase64: string[]; replaceQueue: boolean } {
    const rKey = this.getCurrentRadioKey();
    const prev = this.webClients.get(cid);
    const sameRadio = Boolean(prev && prev.radioKey === rKey);
    const delivered = sameRadio ? new Set(prev!.deliveredChatIds) : new Set<number>();
    const skipWebSent = Boolean(hasOpfs || (sameRadio && prev!.hasOpfs));
    let seq = sameRadio ? prev!.seq : 0;

    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const isStage1 = (wantCfgId >>> 0) === 69420;
    const isStage2 = (wantCfgId >>> 0) === 69421;
    const out: string[] = [];

    const pushFrame = (raw: Uint8Array) => {
      seq += 1;
      out.push(uint8ToBase64(rewriteFromRadioSeq(raw, seq)));
    };

    // 1. MyNodeInfo
    if (this.rawCfg.myInfo) pushFrame(this.rawCfg.myInfo);
    else {
      seq += 1;
      out.push(uint8ToBase64(encodeFromRadioMyInfo(seq, myNum)));
    }

    // 2. DeviceMetadata
    if (!isStage2) {
      if (this.rawCfg.metadata) pushFrame(this.rawCfg.metadata);
      else {
        seq += 1;
        out.push(uint8ToBase64(encodeFromRadioMetadata(seq)));
      }
    }

    // 3. Own NodeInfo first (required by @meshtastic/web before config_complete_id!)
    const ownRaw = this.rawCfg.nodes.get(myNum);
    const ownRec = this.nodes.get(myNum) || {
      num: myNum,
      id: numToNodeId(myNum),
      name: this.activeName || `Node ${numToNodeId(myNum).slice(-4).toUpperCase()}`,
      shortName: numToNodeId(myNum).slice(-4).toUpperCase(),
      lat: this.clientGps.lat,
      lon: this.clientGps.lon,
      alt: 0,
      role: "CLIENT",
    };
    if (ownRaw) pushFrame(ownRaw);
    else {
      seq += 1;
      out.push(uint8ToBase64(encodeFromRadioNodeInfo(seq, ownRec)));
    }

    // 4. Channels 0..7 + Configs 1..9 + ModuleConfigs 1..13
    if (!isStage2) {
      for (let chIdx = 0; chIdx < 8; chIdx++) {
        const rawCh = this.rawCfg.channels.get(chIdx);
        if (rawCh) pushFrame(rawCh);
        else {
          seq += 1;
          const knownName = this.channels.get(chIdx)?.name || "";
          out.push(uint8ToBase64(encodeFromRadioDefaultChannel(seq, chIdx, knownName)));
        }
      }
      for (let cfgTag = 1; cfgTag <= 9; cfgTag++) {
        const rawC = this.rawCfg.configs.get(cfgTag);
        if (rawC) pushFrame(rawC);
        else {
          seq += 1;
          out.push(uint8ToBase64(encodeFromRadioDefaultConfig(seq, cfgTag)));
        }
      }
      const extraCfgTags = Array.from(this.rawCfg.configs.keys())
        .filter((t) => t > 9)
        .sort((a, b) => a - b);
      for (const cfgTag of extraCfgTags) {
        const rawC = this.rawCfg.configs.get(cfgTag);
        if (rawC) pushFrame(rawC);
      }
      for (let modTag = 1; modTag <= 13; modTag++) {
        const rawM = this.rawCfg.modules.get(modTag);
        if (rawM) pushFrame(rawM);
        else {
          seq += 1;
          out.push(uint8ToBase64(encodeFromRadioDefaultModuleConfig(seq, modTag)));
        }
      }
      const extraModTags = Array.from(this.rawCfg.modules.keys())
        .filter((t) => t > 13)
        .sort((a, b) => a - b);
      for (const modTag of extraModTags) {
        const rawM = this.rawCfg.modules.get(modTag);
        if (rawM) pushFrame(rawM);
      }
      if (this.rawCfg.deviceui) {
        pushFrame(this.rawCfg.deviceui);
      }
    }

    // 5. All other NodeInfo entries (authentic raw bytes preferred, synthesized fallback from cached nodes)
    if (!isStage1) {
      const emittedNums = new Set<number>([myNum]);
      for (const [nNum, rawNi] of this.rawCfg.nodes.entries()) {
        if (emittedNums.has(nNum)) continue;
        emittedNums.add(nNum);
        pushFrame(rawNi);
      }
      for (const n of this.nodes.values()) {
        if (emittedNums.has(n.num)) continue;
        emittedNums.add(n.num);
        seq += 1;
        out.push(uint8ToBase64(encodeFromRadioNodeInfo(seq, n)));
      }
    }

    // 6. config_complete_id matching @meshtastic/web's requested want_config_id
    seq += 1;
    out.push(uint8ToBase64(encodeFromRadioConfigComplete(seq, wantCfgId >>> 0)));

    // 7. Replay cached chat history (deduplicated per client)
    if (!isStage1) {
      for (const m of this.chatMessages.slice(-250)) {
        const pid = m.id >>> 0;
        if (!pid || delivered.has(pid)) continue;
        delivered.add(pid);
        const fromNum = nodeIdToNum(m.from) || (m.outgoing ? myNum : 0);
        if ((skipWebSent || sameRadio) && (m.outgoing || fromNum === myNum)) {
          continue;
        }
        if (!fromNum) continue;
        const toNum = m.to === "^all" ? 0xffffffff : (nodeIdToNum(m.to) || 0xffffffff);
        seq += 1;
        out.push(
          uint8ToBase64(
            encodeFromRadioChatPacket(seq, {
              id: pid,
              fromNum,
              toNum,
              channel: m.channel || 0,
              text: m.text,
              ts: m.ts,
            })
          )
        );
      }
    }

    this.webClients.set(cid, {
      radioKey: rKey,
      seq,
      configDone: !isStage1,
      hasOpfs: skipWebSent,
      deliveredChatIds: delivered,
      lastSeenMs: Date.now(),
    });
    this.pruneStaleWebClients(cid);

    return {
      framesBase64: out,
      replaceQueue: !(sameRadio && isStage2),
    };
  }

  private async handleMeshWebToRadio(
    reqId: number,
    cid: string,
    hasOpfs: boolean,
    rawBody: Uint8Array
  ): Promise<void> {
    try {
      const existingClient = this.webClients.get(cid);
      if (existingClient) {
        existingClient.lastSeenMs = Date.now();
      }
      this.pruneStaleWebClients(cid);
      const tr = decodeToRadio(rawBody);

      // A. @meshtastic/web want_config_id handshake -> serve full authentic config + nodes + chats immediately!
      if (tr.wantConfigId !== undefined) {
        // Wait briefly (up to 1.1s) if radio is actively mid-handshake and myNodeNum hasn't arrived yet!
        if (this.connecting && !this.myNodeNum) {
          for (let w = 0; w < 11 && this.connecting && !this.myNodeNum; w++) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        const burst = this.buildMeshWebConfigBurst(cid, tr.wantConfigId, hasOpfs);
        this.appendLog("WEB-CACHE", `Served ${burst.framesBase64.length} frames to ${cid} (want_config_id=${tr.wantConfigId})`);
        await MeshMapsSweep.ackMeshWebToRadio({
          reqId,
          cid,
          replaceQueue: burst.replaceQueue,
          framesBase64: burst.framesBase64,
        });
        // If connected over BLE and we didn't have full hardware configs cached yet, request fresh ones from radio too
        if (this.connected && this.rawCfg.configs.size < 4) {
          void this.sendRawToRadio(encodeToRadioWantConfig(NODELESS_CONFIG_ID)).then(() => this.drainFromRadio());
        }
        return;
      }

      // B. @meshtastic/web HTTP heartbeat -> reply with RAM-only QueueStatus (zero extra BLE airtime)
      if (tr.heartbeat) {
        const cState = this.webClients.get(cid);
        const frames: string[] = [];
        if (cState && cState.configDone) {
          cState.seq += 1;
          frames.push(uint8ToBase64(encodeFromRadioQueueStatus(cState.seq)));
        }
        await MeshMapsSweep.ackMeshWebToRadio({
          reqId,
          cid,
          replaceQueue: false,
          framesBase64: frames,
        });
        return;
      }

      if (tr.disconnect) {
        this.webClients.delete(cid);
        await MeshMapsSweep.ackMeshWebToRadio({
          reqId,
          cid,
          replaceQueue: true,
          framesBase64: [],
        });
        return;
      }

      // Ack HTTP PUT immediately so @meshtastic/web UI stays snappy while BLE GATT transmits
      await MeshMapsSweep.ackMeshWebToRadio({
        reqId,
        cid,
        replaceQueue: false,
        framesBase64: [],
      });

      // C. Real outbound MeshPacket (Settings ADMIN_APP read/save, Channel edit, Reboot, or Chat TX!)
      if (tr.packet) {
        if (tr.packet.text && tr.packet.text.includes("__MM_PTEST__")) {
          return;
        }
        if (tr.packet.portnum === PORTNUM.TEXT_MESSAGE_APP && tr.packet.text) {
          const txt = tr.packet.text.trim();
          if (txt) {
            const myNum = this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr);
            const me = this.nodes.get(myNum);
            const destNum = tr.packet.to || 0xffffffff;
            const isBcast = destNum === 0xffffffff;
            const chIdx = tr.packet.channel || 0;
            const pid = (tr.packet.id || Math.floor(Math.random() * 1e9)) >>> 0;
            for (const st of this.webClients.values()) {
              st.deliveredChatIds.add(pid);
            }
            if (!this.chatMessages.some((m) => m.id === pid)) {
              this.chatMessages.push({
                id: pid,
                from: me?.id || numToNodeId(myNum),
                fromName: me?.name || this.activeName || "Me",
                fromShort: me?.shortName || "Me",
                to: isBcast ? "^all" : numToNodeId(destNum).toLowerCase(),
                channel: chIdx,
                threadKey: isBcast ? `ch:${chIdx}` : `dm:${numToNodeId(destNum).toLowerCase()}`,
                text: txt,
                ts: Math.floor(Date.now() / 1000),
                outgoing: true,
                delivery: "sent",
              });
              this.schedulePersist();
              this.emitChange();
            }
          }
        }

        if (this.connected && this.activeAddr) {
          if (tr.packet.portnum === PORTNUM.TRACEROUTE_APP) {
            const nowT = Math.floor(Date.now() / 1000);
            this.lastTxSec = nowT;
            this.lastWebTraceTxSec = nowT;
          }
          await this.sendRawToRadio(rawBody);
          // Poll BLE FROMRADIO aggressively after ADMIN_APP / Chat TX so config reads & ACKs return immediately
          if (this.activeType === "ble") {
            for (const waitMs of [180, 550, 1200, 2500, 4200]) {
              setTimeout(() => {
                if (this.connected && this.activeType === "ble") {
                  void this.drainFromRadio();
                }
              }, waitMs);
            }
          }
        }
      }
    } catch {
      await MeshMapsSweep.ackMeshWebToRadio({
        reqId,
        cid,
        replaceQueue: false,
        framesBase64: [],
      }).catch(() => {});
    }
  }

  private ensureNode(num: number, nowSec: number): MeshNodeRecord {
    let rec = this.nodes.get(num);
    if (!rec) {
      const id = numToNodeId(num);
      rec = {
        id,
        num,
        name: id,
        shortName: id.slice(-4),
        lat: null,
        lon: null,
        alt: 0,
        battery: null,
        snr: null,
        lastHeard: nowSec,
        hopsAway: num === this.myNodeNum ? 0 : null,
        role: "CLIENT",
        isLocalActive: num === this.myNodeNum,
        source: "Meshtastic",
      };
      this.nodes.set(num, rec);
    }
    return rec;
  }

  private ingestMeshPacket(pkt: NonNullable<ReturnType<typeof decodeFromRadio>["packet"]>, nowSec: number): void {
    const sender = this.ensureNode(pkt.from, nowSec);
    if (!pkt.viaMqtt) {
      sender.lastHeard = Math.max(sender.lastHeard, pkt.rxTime || nowSec);
    }
    if (typeof pkt.rxSnr === "number") sender.snr = pkt.rxSnr;
    if (pkt.hopStart !== undefined && pkt.hopLimit !== undefined && pkt.hopStart >= pkt.hopLimit) {
      sender.hopsAway = pkt.hopStart - pkt.hopLimit;
    }
    if (pkt.relayNode !== undefined) {
      sender.relayNode = pkt.relayNode;
    }

    // Record MeshSurvey-MT field observation whenever an over-the-air RF packet arrives with receiver or node coordinates!
    if (!pkt.viaMqtt && pkt.from !== this.myNodeNum) {
      const localNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      const rxLat = validCoord(this.clientGps.lat, this.clientGps.lon)
        ? this.clientGps.lat!
        : validCoord(localNode?.lat, localNode?.lon)
        ? localNode!.lat!
        : null;
      const rxLon = validCoord(this.clientGps.lat, this.clientGps.lon)
        ? this.clientGps.lon!
        : validCoord(localNode?.lat, localNode?.lon)
        ? localNode!.lon!
        : null;
      const obsLat = rxLat ?? (validCoord(sender.lat, sender.lon) ? sender.lat! : null);
      const obsLon = rxLon ?? (validCoord(sender.lat, sender.lon) ? sender.lon! : null);
      if (obsLat !== null && obsLon !== null && (typeof pkt.rxRssi === "number" || typeof pkt.rxSnr === "number")) {
        const hops =
          pkt.hopStart !== undefined && pkt.hopLimit !== undefined && pkt.hopStart >= pkt.hopLimit
            ? pkt.hopStart - pkt.hopLimit
            : sender.hopsAway;
        this.surveyObservations.push({
          ts: nowSec,
          lat: obsLat,
          lon: obsLon,
          txId: sender.id,
          txLat: sender.lat,
          txLon: sender.lon,
          rssi: typeof pkt.rxRssi === "number" ? pkt.rxRssi : null,
          snr: typeof pkt.rxSnr === "number" ? pkt.rxSnr : null,
          hopsAway: hops ?? null,
          relayByte: pkt.relayNode ?? null,
        });
        if (this.surveyObservations.length > 1800) {
          this.surveyObservations.splice(0, this.surveyObservations.length - 1800);
        }
      }
    }

    if (pkt.user) {
      if (pkt.user.id) sender.id = pkt.user.id.toLowerCase();
      if (pkt.user.shortName) sender.shortName = pkt.user.shortName;
      if (pkt.user.longName) sender.name = pkt.user.longName;
      if (pkt.user.role) sender.role = pkt.user.role;
    }

    if (pkt.position) {
      if (pkt.position.satsInView !== undefined) {
        sender.satsInView = pkt.position.satsInView;
      }
      if (validCoord(pkt.position.lat, pkt.position.lon)) {
        sender.lat = pkt.position.lat!;
        sender.lon = pkt.position.lon!;
        if (pkt.position.altitude !== undefined) sender.alt = pkt.position.altitude;
        this.recordKnownCoord(sender.id, sender.lat, sender.lon, sender.alt, pkt.rxTime || nowSec);
      }
    }

    if (pkt.deviceMetrics || pkt.powerMetrics) {
      if (pkt.deviceMetrics) {
        if (pkt.deviceMetrics.batteryLevel !== undefined) {
          const rawB = pkt.deviceMetrics.batteryLevel;
          sender.extPower = rawB > 100;
          sender.battery = Math.min(100, Math.max(0, rawB));
        }
        if (pkt.deviceMetrics.voltage !== undefined && pkt.deviceMetrics.voltage > 0) {
          sender.voltage = Math.round(pkt.deviceMetrics.voltage * 1000) / 1000;
        }
        if (pkt.deviceMetrics.channelUtilization !== undefined) {
          sender.chUtil = Math.round(pkt.deviceMetrics.channelUtilization * 10) / 10;
        }
        if (pkt.deviceMetrics.airUtilTx !== undefined) {
          sender.airUtilTx = Math.round(pkt.deviceMetrics.airUtilTx * 100) / 100;
        }
        if (pkt.deviceMetrics.uptimeSeconds !== undefined) {
          sender.uptimeSeconds = pkt.deviceMetrics.uptimeSeconds;
        }
      }
      if (pkt.powerMetrics) {
        const pm = pkt.powerMetrics;
        // Meshtastic INA219/INA3221 convention: ch1/ch2/ch3 carry battery + solar bus voltage & mA
        const vCandidates = [pm.ch1Voltage, pm.ch2Voltage, pm.ch3Voltage].filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0.5
        );
        const solarBus = vCandidates.find((v) => v >= 4.45) ?? null;
        const battBus = vCandidates.find((v) => v >= 2.7 && v < 4.45) ?? null;
        if (solarBus !== null) sender.solarV = Math.round(solarBus * 100) / 100;
        if (battBus !== null && (!sender.voltage || sender.voltage <= 0)) {
          sender.voltage = Math.round(battBus * 1000) / 1000;
        }
        const iCandidates = [pm.ch1Current, pm.ch2Current, pm.ch3Current].filter(
          (c): c is number => typeof c === "number" && Number.isFinite(c) && Math.abs(c) > 0.05
        );
        if (iCandidates.length > 0) {
          sender.currentMa = Math.round(iCandidates[0] * 10) / 10;
        }
      }
      this.recordNodePowerSample(sender, pkt.rxTime || nowSec);
    }

    this.scheduleForegroundBannerSync();

    if (pkt.portnum === PORTNUM.TEXT_MESSAGE_APP && pkt.text) {
      const isBroadcast = pkt.to === 0xffffffff;
      const isFromMe = pkt.from === this.myNodeNum;
      const peerId = isBroadcast
        ? "^all"
        : isFromMe
        ? numToNodeId(pkt.to).toLowerCase()
        : sender.id.toLowerCase();
      const chIdx = pkt.channel || 0;
      const threadKey = isBroadcast ? `ch:${chIdx}` : `dm:${peerId}`;

      const msg: ChatMessage = {
        id: pkt.id || Math.floor(Math.random() * 1e9),
        from: sender.id,
        fromName: sender.name,
        fromShort: sender.shortName,
        to: isBroadcast ? "^all" : numToNodeId(pkt.to).toLowerCase(),
        channel: chIdx,
        threadKey,
        text: pkt.text,
        ts: pkt.rxTime || nowSec,
        outgoing: isFromMe,
        delivery: isFromMe ? "ack" : undefined,
      };
      if (!this.chatMessages.some((m) => m.id === msg.id && m.from === msg.from)) {
        this.chatMessages.push(msg);
        if (this.chatMessages.length > 500) {
          this.chatMessages.splice(0, this.chatMessages.length - 500);
        }
        this.appendLog("CHAT-LOG", `${sender.shortName} (${sender.id}) -> ${isBroadcast ? `Ch ${chIdx}` : peerId}: ${pkt.text}`);
        if (!isFromMe) {
          const mwActive = !document.hidden && Boolean(document.getElementById("mmFrameMeshWeb")?.classList.contains("active"));
          if (!mwActive) {
            void MeshMapsSweep.notifyChat({
              title: isBroadcast
                ? `${sender.shortName} on Ch ${chIdx}`
                : `DM from ${sender.shortName} (${sender.name})`,
              body: pkt.text,
            }).catch(() => {});
          }
        }
      }
    }

    if (pkt.portnum === PORTNUM.ROUTING_APP && pkt.requestId) {
      const matched = this.chatMessages.find((m) => m.outgoing && m.id === pkt.requestId);
      if (matched) {
        matched.delivery = (pkt.routingError ?? 0) === 0 ? "ack" : "nak";
      }
      // If radio firmware rate-limited or duty-limited an outbound traceroute probe, re-queue cleanly instead of failing!
      if (this.currentProbe && this.currentProbe.reqId === pkt.requestId && (pkt.routingError ?? 0) !== 0) {
        const err = pkt.routingError ?? 0;
        if (err === 35 || err === 37) {
          const retry = this.currentProbe;
          this.currentProbe = null;
          this.lastTxSec = nowSec;
          if (!this.manualQueue.some((q) => q.destNum === retry.destNum)) {
            this.manualQueue.unshift({ destNum: retry.destNum, destId: retry.destId, destName: retry.destName });
          }
          this.autoState = "cooldown";
          this.appendLog("TRACEROUTE", `Radio firmware busy/rate-limited (code ${err}) -> re-queued ${retry.destName} after cooldown`);
        } else {
          this.appendLog("TRACEROUTE", `Routing NAK (code ${err}) for ${this.currentProbe.destName}`);
        }
      }
    }

    if (pkt.portnum === PORTNUM.NEIGHBORINFO_APP && pkt.neighborInfo) {
      const fromId = numToNodeId(pkt.neighborInfo.nodeId || pkt.from);
      const cutoff = nowSec - 21600; // prune neighbor edges older than 6h
      this.neighborLinks = this.neighborLinks.filter((x) => x.ts >= cutoff);
      for (const nb of pkt.neighborInfo.neighbors) {
        const toId = numToNodeId(nb.nodeId);
        this.neighborLinks = this.neighborLinks.filter((x) => !(x.from === fromId && x.to === toId));
        this.neighborLinks.push({ from: fromId, to: toId, snr: nb.snr, ts: nowSec });
      }
      if (this.neighborLinks.length > 500) {
        this.neighborLinks.splice(0, this.neighborLinks.length - 500);
      }
    }

    // Confirmed TRACEROUTE_APP response -> promote intermediate relays to RF-live & update KINGs!
    if (pkt.portnum === PORTNUM.TRACEROUTE_APP && pkt.routeDiscovery && !pkt.wantResponse) {
      this.handleTracerouteResponse(pkt.from, pkt.to, pkt.requestId, pkt.rxSnr, pkt.routeDiscovery, nowSec);
    }

    this.schedulePersist();
    this.emitChange();
  }

  private handleTracerouteResponse(
    responderNum: number,
    toNum: number,
    reqId: number | undefined,
    finalRxSnr: number | undefined,
    rd: NonNullable<NonNullable<ReturnType<typeof decodeFromRadio>["packet"]>["routeDiscovery"]>,
    nowSec: number
  ): void {
    const originNum = this.myNodeNum || toNum;
    const originNode = originNum ? this.nodes.get(originNum) : undefined;
    const originId = originNode?.id || numToNodeId(originNum);
    const destNode = this.ensureNode(responderNum, nowSec);
    const destId = destNode.id;

    const fullNums = [originNum, ...rd.route.filter((n) => n > 0 && n !== 0xffffffff), responderNum].filter(
      (n, idx, arr) => n > 0 && arr[idx - 1] !== n
    );

    // Guardrail #3: Intermediate relays forwarding a confirmed TRACEROUTE_APP packet (forward OR return) are promoted to RF-live!
    for (let i = 1; i < fullNums.length; i++) {
      const hopNode = this.ensureNode(fullNums[i], nowSec);
      hopNode.lastHeard = nowSec;
      hopNode.promotedByTrace = i < fullNums.length - 1;
      hopNode.hopsAway = i - 1;
    }
    const cleanBackNums = rd.routeBack.filter((n) => n > 0 && n !== 0xffffffff && n !== originNum && n !== responderNum);
    const revBackNums = [...cleanBackNums].reverse();
    for (let j = 0; j < revBackNums.length; j++) {
      const backNode = this.ensureNode(revBackNums[j], nowSec);
      backNode.lastHeard = nowSec;
      backNode.promotedByTrace = true;
      if (backNode.hopsAway === null || backNode.hopsAway > j) {
        backNode.hopsAway = j;
      }
    }

    const pathIds = fullNums.map((n) => this.nodes.get(n)?.id || numToNodeId(n));
    const pathLabels = fullNums.map((n) => this.nodes.get(n)?.shortName || numToNodeId(n).slice(-4));
    this.appendLog("TRACEROUTE", `✓ ${pathLabels.join(" -> ")} (${Math.max(0, fullNums.length - 2)} hops)`);
    const coordForNum = (n: number): [number, number] | null => {
      const nd = this.nodes.get(n);
      if (nd && validCoord(nd.lat, nd.lon)) return [nd.lon!, nd.lat!];
      if (n === this.myNodeNum && validCoord(this.clientGps.lat, this.clientGps.lon)) {
        return [this.clientGps.lon!, this.clientGps.lat!];
      }
      return null;
    };
    const pathCoords: Array<[number, number] | null> = fullNums.map(coordForNum);

    const snrs = [...rd.snrTowards];
    if (snrs.length < Math.max(1, pathIds.length - 1) && typeof finalRxSnr === "number") {
      snrs.push(finalRxSnr);
    }

    const rec: TraceRecord = {
      destId,
      destNum: responderNum,
      destName: destNode.name || destNode.shortName || destId,
      originId,
      originName: originNode?.name || this.activeName || originId,
      status: "traced",
      hops: Math.max(0, pathIds.length - 2),
      path: pathIds,
      path_labels: pathLabels,
      path_coords: pathCoords,
      routeBack: cleanBackNums.map((n) => this.nodes.get(n)?.id || numToNodeId(n)),
      snrs,
      snrBack: rd.snrBack,
      ts: nowSec,
      reqId,
      viaRadio: this.activeName || this.activeAddr,
    };

    // Delete any case-variant duplicate key and store canonical traced destination record
    for (const k of Object.keys(this.activeTraces)) {
      if (k.toLowerCase() === destId.toLowerCase() && k !== destId) delete this.activeTraces[k];
    }
    this.activeTraces[destId] = rec;

    // Immediately promote every forward intermediate relay to status="traced" along its proven prefix subpath
    // (clears any prior "failed" / No Connection state on relays like CipS / MDE / f089!)
    for (let k = 1; k < fullNums.length - 1; k++) {
      const rNum = fullNums[k];
      const rNode = this.ensureNode(rNum, nowSec);
      const rId = rNode.id;
      const existing = this.activeTraces[rId] || this.activeTraces[rId.toLowerCase()];
      const subHops = k - 1;
      if (!existing || existing.status !== "traced" || subHops <= (existing.hops ?? 99)) {
        for (const key of Object.keys(this.activeTraces)) {
          if (key.toLowerCase() === rId.toLowerCase() && key !== rId) delete this.activeTraces[key];
        }
        this.activeTraces[rId] = {
          destId: rId,
          destNum: rNum,
          destName: rNode.name || rNode.shortName || rId,
          originId,
          originName: originNode?.name || this.activeName || originId,
          status: "traced",
          hops: subHops,
          path: pathIds.slice(0, k + 1),
          path_labels: pathLabels.slice(0, k + 1),
          path_coords: pathCoords.slice(0, k + 1),
          snrs: snrs.slice(0, k),
          ts: nowSec,
          viaRadio: this.activeName || this.activeAddr,
        };
      }
    }

    // Also promote return-path relays (routeBack reversed = origin -> ret1 -> ret2) if not already traced
    const revBackSnrs = [...rd.snrBack].reverse();
    for (let j = 0; j < revBackNums.length; j++) {
      const bNum = revBackNums[j];
      const bNode = this.ensureNode(bNum, nowSec);
      const bId = bNode.id;
      const existing = this.activeTraces[bId] || this.activeTraces[bId.toLowerCase()];
      if (!existing || existing.status !== "traced") {
        const subNums = [originNum, ...revBackNums.slice(0, j + 1)].filter((n, idx, a) => n > 0 && a[idx - 1] !== n);
        if (subNums.length >= 2) {
          for (const key of Object.keys(this.activeTraces)) {
            if (key.toLowerCase() === bId.toLowerCase() && key !== bId) delete this.activeTraces[key];
          }
          this.activeTraces[bId] = {
            destId: bId,
            destNum: bNum,
            destName: bNode.name || bNode.shortName || bId,
            originId,
            originName: originNode?.name || this.activeName || originId,
            status: "traced",
            hops: Math.max(0, subNums.length - 2),
            path: subNums.map((n) => this.nodes.get(n)?.id || numToNodeId(n)),
            path_labels: subNums.map((n) => this.nodes.get(n)?.shortName || numToNodeId(n).slice(-4)),
            path_coords: subNums.map(coordForNum),
            snrs: revBackSnrs.slice(0, subNums.length - 1),
            ts: nowSec,
            viaRadio: this.activeName || this.activeAddr,
          };
        }
      }
    }
    const histId = `tr_${nowSec}_${destId.replace("!", "")}`;
    this.traceHistory.push({ ...rec, id: histId });

    // Clear active probe indicator immediately upon response (Guardrail #2)
    if (this.currentProbe && (this.currentProbe.destNum === responderNum || (reqId && this.currentProbe.reqId === reqId))) {
      if (!this.currentProbe.isManual) {
        this.autoDone += 1;
        this.autoTracedOk += 1;
        if (this.activeSweepAcc) {
          this.activeSweepAcc.probedSet.add(destId);
          this.activeSweepAcc.okSet.add(destId);
          this.activeSweepAcc.traceIds.push(histId);
        }
      }
      this.currentProbe = null;
      this.autoState = this.autoEnabled || this.manualQueue.length > 0 ? "cooldown" : "idle";
      void this.syncForegroundBanner();
    }

    this.recomputeKings();
    this.schedulePersist();
    this.emitChange();
    this.notifyMapTraceChanged();
  }

  private notifyMapTraceChanged(): void {
    try {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new CustomEvent("mm-trace-state-changed"));
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Guardrail #3: Nodes anchoring >= 2 multi-hop destinations (or >= 34% on small meshes) earn KING status.
   */
  public recomputeKings(): void {
    const relayDests = new Map<string, Set<string>>();
    let totalMultiHop = 0;

    for (const tr of Object.values(this.activeTraces)) {
      if (tr.status !== "traced" || !Array.isArray(tr.path) || tr.path.length < 3) continue;
      totalMultiHop += 1;
      const destLow = tr.path[tr.path.length - 1].toLowerCase();
      const origLow = tr.path[0].toLowerCase();
      for (let i = 1; i < tr.path.length - 1; i++) {
        const hopLow = tr.path[i].toLowerCase();
        if (hopLow === origLow || hopLow === destLow) continue;
        if (!relayDests.has(hopLow)) relayDests.set(hopLow, new Set());
        relayDests.get(hopLow)!.add(destLow);
      }
    }

    for (const node of this.nodes.values()) {
      const low = node.id.toLowerCase();
      const destCount = relayDests.get(low)?.size || 0;
      const ratio = totalMultiHop > 0 ? destCount / totalMultiHop : 0;
      node.isKing = destCount >= 2 || (totalMultiHop > 0 && destCount >= 1 && ratio >= 0.34);
    }
  }

  public async enqueueManualTraceroute(destIdOrNum: string | number, destNameHint?: string): Promise<boolean> {
    const destNum = nodeIdToNum(destIdOrNum);
    if (!destNum || destNum === 0xffffffff || destNum === this.myNodeNum) return false;
    const node = this.nodes.get(destNum);
    const destId = node?.id || numToNodeId(destNum);
    const destName = destNameHint || node?.shortName || node?.name || destId;

    if (!this.manualQueue.some((q) => q.destNum === destNum)) {
      this.manualQueue.push({ destNum, destId, destName });
    }
    await this.tickAutoTrace();
    return true;
  }

  public async configureAutoTrace(
    action: "start" | "stop" | "clear",
    mode?: string,
    liveWinSec?: number
  ): Promise<void> {
    if (liveWinSec && Number.isFinite(liveWinSec)) {
      this.liveWindowSec = Math.max(900, Math.floor(liveWinSec));
    }

    if (action === "clear") {
      this.activeTraces = {};
      this.autoDone = 0;
      this.autoTracedOk = 0;
      this.autoFailedCount = 0;
      this.recomputeKings();
      this.schedulePersist();
      this.emitChange();
      this.notifyMapTraceChanged();
      return;
    }

    if (action === "stop") {
      this.finishActiveSweep();
      this.autoEnabled = false;
      this.currentProbe = null;
      this.autoState = "idle";
      if (this.connected) {
        this.lastNotifSig = "";
        await this.syncForegroundBanner();
      } else {
        await MeshMapsSweep.stopForegroundSweep().catch(() => {});
      }
      this.emitChange();
      this.notifyMapTraceChanged();
      return;
    }

    if (action === "start") {
      this.autoMode = mode === "all" || mode === "continuous" ? mode : "untraced";
      this.autoEnabled = true;
      this.autoDone = 0;
      this.autoTracedOk = 0;
      this.autoFailedCount = 0;
      const candidates = this.getSweepCandidates();
      this.autoTotal = candidates.length;
      this.autoState = this.connected ? "cooldown" : "waiting_radio";
      this.activeSweepAcc = {
        id: `sw_${Math.floor(Date.now() / 1000)}`,
        startedAt: Math.floor(Date.now() / 1000),
        probedSet: new Set(),
        okSet: new Set(),
        failSet: new Set(),
        traceIds: [],
      };
      this.lastNotifSig = "";
      await this.syncForegroundBanner(true);
      await this.tickAutoTrace();
    }
  }

  /**
   * Check whether `targetIdLow` actively relayed any recent confirmed `traced` route (forward `path` OR return `routeBack`).
   * Relays (especially REPEATER / ROUTER roles) often forward multi-hop traces silently without answering direct probes to themselves!
   */
  private findProvenRelaySubpath(targetIdLow: string, nowSec: number): TraceRecord | null {
    const curOriginNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const curOriginId = (curOriginNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "")).toLowerCase();
    let best: TraceRecord | null = null;

    for (const tr of Object.values(this.activeTraces)) {
      if (!tr || tr.status !== "traced") continue;
      if (tr.ts && nowSec - tr.ts > 7200) continue;
      const origId = (curOriginId || tr.originId || "").toLowerCase();
      if (!origId || origId === targetIdLow) continue;

      // 1. Check forward path [origin, r1, r2, ..., dest]
      if (Array.isArray(tr.path) && tr.path.length >= 3) {
        const pLow = tr.path.map((p) => String(p).toLowerCase());
        const idx = pLow.indexOf(targetIdLow);
        if (idx >= 1 && idx < pLow.length - 1) {
          const subPath = pLow.slice(0, idx + 1);
          const subHops = idx - 1;
          if (!best || subHops < best.hops || (subHops === best.hops && (tr.ts || 0) > (best.ts || 0))) {
            const tNum = nodeIdToNum(targetIdLow) || 0;
            const tNode = tNum ? this.nodes.get(tNum) : undefined;
            best = {
              destId: targetIdLow,
              destNum: tNum,
              destName: tNode?.name || tNode?.shortName || targetIdLow,
              originId: origId,
              originName: curOriginNode?.name || this.activeName || origId,
              status: "traced",
              hops: subHops,
              path: subPath,
              path_labels: subPath.map((id) => {
                const nn = nodeIdToNum(id);
                return (nn && this.nodes.get(nn)?.shortName) || id.slice(-4);
              }),
              path_coords: subPath.map((id) => {
                const nn = nodeIdToNum(id);
                const nd = nn ? this.nodes.get(nn) : undefined;
                if (nd && validCoord(nd.lat, nd.lon)) return [nd.lon!, nd.lat!];
                if (id === origId && validCoord(this.clientGps.lat, this.clientGps.lon)) {
                  return [this.clientGps.lon!, this.clientGps.lat!];
                }
                return null;
              }),
              snrs: (tr.snrs || []).slice(0, idx),
              ts: tr.ts || nowSec,
              viaRadio: tr.viaRadio || this.activeName || this.activeAddr,
            };
          }
        }
      }

      // 2. Check return path (routeBack reversed = origin -> ret1 -> ret2)
      if (Array.isArray(tr.routeBack) && tr.routeBack.length >= 1) {
        const revLow = tr.routeBack
          .map((p) => String(p).toLowerCase())
          .filter((id) => id && id !== origId && id !== "!ffffffff")
          .reverse();
        const rIdx = revLow.indexOf(targetIdLow);
        if (rIdx >= 0) {
          const subPath = [origId, ...revLow.slice(0, rIdx + 1)];
          const subHops = Math.max(0, subPath.length - 2);
          if (!best || subHops < best.hops) {
            const tNum = nodeIdToNum(targetIdLow) || 0;
            const tNode = tNum ? this.nodes.get(tNum) : undefined;
            best = {
              destId: targetIdLow,
              destNum: tNum,
              destName: tNode?.name || tNode?.shortName || targetIdLow,
              originId: origId,
              originName: curOriginNode?.name || this.activeName || origId,
              status: "traced",
              hops: subHops,
              path: subPath,
              path_labels: subPath.map((id) => {
                const nn = nodeIdToNum(id);
                return (nn && this.nodes.get(nn)?.shortName) || id.slice(-4);
              }),
              path_coords: subPath.map(() => null),
              snrs: [...(tr.snrBack || [])].reverse().slice(0, subPath.length - 1),
              ts: tr.ts || nowSec,
              viaRadio: tr.viaRadio || this.activeName || this.activeAddr,
            };
          }
        }
      }
    }
    return best;
  }

  private getSweepCandidates(): MeshNodeRecord[] {
    const nowSec = Math.floor(Date.now() / 1000);
    const allEligible = Array.from(this.nodes.values()).filter((n) => {
      if (n.num === this.myNodeNum || n.isLocalActive) return false;
      if (n.viaMqtt) return false; // MQTT-only nodes cannot answer over-the-air LoRa TRACEROUTE_APP probes
      const age = nowSec - (n.lastHeard || 0);
      if (age > this.liveWindowSec) return false;
      if (this.autoMode === "untraced" && typeof n.hopsAway === "number" && n.hopsAway >= 5) {
        return false; // Skip 5-7 hop fringe ghosts during fast untraced sweeps (manual Trace always works!)
      }
      if (this.autoMode === "untraced") {
        const idLow = n.id.toLowerCase();
        const existing = this.activeTraces[n.id] || this.activeTraces[idLow];
        if (existing && existing.status === "traced") return false;
        // Skip nodes already proven reachable as forward/return relays on a confirmed trace!
        if (this.findProvenRelaySubpath(idLow, nowSec)) return false;
      }
      if (this.activeSweepAcc && this.autoMode !== "continuous" && this.activeSweepAcc.probedSet.has(n.id)) {
        return false;
      }
      return true;
    });

    // Prefer GPS-mapped nodes so every Auto-Trace probe renders visibly on the map (non-GPS relays still get discovered as intermediate hops!)
    const withGps = allEligible.filter((n) => validCoord(n.lat, n.lon));
    const pool = withGps.length > 0 ? withGps : allEligible;

    return pool.sort((a, b) => {
      const scoreA = (a.hopsAway ?? 2) * 420 + (nowSec - (a.lastHeard || 0));
      const scoreB = (b.hopsAway ?? 2) * 420 + (nowSec - (b.lastHeard || 0));
      return scoreA - scoreB;
    });
  }

  private finishActiveSweep(): void {
    if (this.activeSweepAcc && this.activeSweepAcc.okSet.size > 0) {
      const originNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      const kings = Array.from(this.nodes.values())
        .filter((n) => n.isKing)
        .map((n) => n.id);
      this.sweepHistory.push({
        id: this.activeSweepAcc.id,
        startedAt: this.activeSweepAcc.startedAt,
        endedAt: Math.floor(Date.now() / 1000),
        originId: originNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : ""),
        originName: originNode?.name || this.activeName || "Mobile Radio",
        viaRadio: this.activeName || this.activeAddr,
        mode: this.autoMode,
        totalProbed: this.activeSweepAcc.probedSet.size,
        tracedOk: this.activeSweepAcc.okSet.size,
        failedCount: this.activeSweepAcc.failSet.size,
        kingNodes: kings,
        traceIds: this.activeSweepAcc.traceIds,
      });
      this.schedulePersist();
    }
    this.activeSweepAcc = null;
  }

  private scheduleForegroundBannerSync(): void {
    if (!this.connected && !this.autoEnabled && !this.currentProbe) return;
    if (this.notifSyncTimer) return;
    this.notifSyncTimer = setTimeout(() => {
      this.notifSyncTimer = null;
      void this.syncForegroundBanner();
    }, 1500);
  }

  private async syncForegroundBanner(forceStart = false): Promise<void> {
    if (!this.connected && !this.autoEnabled && this.manualQueue.length === 0 && !this.currentProbe) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const localNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const onlineWinSec = Math.max(this.liveWindowSec || 7200, 7200);
    let onlineCount = 0;
    for (const n of this.nodes.values()) {
      if (
        n.num === this.myNodeNum ||
        n.isLocalActive ||
        (n.lastHeard > 0 && nowSec - n.lastHeard <= onlineWinSec)
      ) {
        onlineCount++;
      }
    }
    if (this.connected && onlineCount === 0) onlineCount = 1;

    // 1. Node Battery % (auto-calculated from OCV voltage if firmware only reports volts)
    let battShort = "🔋 --%";
    let battDetail = "🔋 Battery: --%";
    if (localNode) {
      let pct = typeof localNode.battery === "number" ? Math.round(localNode.battery) : null;
      if (pct === null && typeof localNode.voltage === "number" && localNode.voltage > 2.5) {
        this.recordNodePowerSample(localNode, nowSec);
        pct = typeof localNode.battery === "number" ? Math.round(localNode.battery) : null;
      }
      const vStr =
        typeof localNode.voltage === "number" && localNode.voltage > 0 ? ` (${localNode.voltage.toFixed(2)}V)` : "";
      if (localNode.extPower) {
        battShort = `⚡ ${pct !== null ? `${pct}%` : "PWR"}`;
        battDetail = `⚡ Power: ${pct !== null ? `${pct}%` : "External"}${vStr}`;
      } else if (pct !== null) {
        battShort = `🔋 ${pct}%`;
        battDetail = `🔋 Battery: ${pct}%${vStr}`;
      }
    }

    // 2. Nodes Online
    const totalNodes = this.nodes.size;
    const onlineShort = `📡 ${onlineCount} online`;
    const onlineDetail =
      totalNodes > 0 ? `📡 Online: ${onlineCount}/${totalNodes} nodes` : `📡 Online: ${onlineCount} nodes`;

    // 3. Satellites Seen (connected Meshtastic radio satsInView first; passive phone GNSS fallback if omitted)
    const hasNodeSats = typeof localNode?.satsInView === "number" && localNode.satsInView >= 0;
    const satsVal = hasNodeSats ? String(Math.round(localNode!.satsInView!)) : "{{PHONE_SATS}}";
    const satsShort = `🛰️ ${satsVal} sats`;
    const satsDetail = `🛰️ Satellites: ${satsVal}`;

    const body = `${battShort}  ·  ${onlineShort}  ·  ${satsShort}`;
    const radioLabel = this.activeName || localNode?.name || localNode?.shortName || "Radio";

    let title: string;
    let bigText: string;
    if (this.autoEnabled || this.currentProbe || this.manualQueue.length > 0) {
      const at = this.getAutoTracePayload();
      const shortRadio = localNode?.shortName || this.activeName || "Radio";
      title = this.currentProbe
        ? `MeshMaps · ${shortRadio} · Probing ${this.currentProbe.destName}`
        : `MeshMaps · ${shortRadio} · Auto-Trace ${at.done}/${at.total}`;
      const sweepLine = this.currentProbe
        ? `Tracing ${this.currentProbe.destName} · ✓${at.tracedOk} confirmed`
        : at.state === "cooldown"
        ? `34s firmware cooldown · ✓${at.tracedOk} confirmed`
        : `Auto-Trace active · ✓${at.tracedOk} confirmed`;
      bigText = `${battDetail}  ·  ${onlineDetail}  ·  ${satsDetail}\n${sweepLine}`;
    } else {
      title = `MeshMaps · ${radioLabel}`;
      bigText = `${battDetail}  ·  ${onlineDetail}  ·  ${satsDetail}`;
    }

    const sig = `${title}|${body}|${bigText}`;
    if (!forceStart && sig === this.lastNotifSig) return;
    this.lastNotifSig = sig;

    if (forceStart) {
      await MeshMapsSweep.startForegroundSweep({ title, body, bigText }).catch(() => {});
    } else {
      await MeshMapsSweep.updateForegroundSweep({ title, body, bigText }).catch(() => {});
    }
  }

  public async tickAutoTrace(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      await this.tickAutoTraceInternal();
    } finally {
      this.tickInFlight = false;
    }
  }

  private async tickAutoTraceInternal(): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);

    // Actively poll BLE FROMRADIO every 2s while a probe is in flight (and 12s after) so replies NEVER sit unread if FROMNUM drops!
    if (
      this.connected &&
      this.activeType === "ble" &&
      (this.currentProbe || (this.lastTxSec > 0 && nowSec - this.lastTxSec <= 48)) &&
      nowSec % 2 === 0
    ) {
      void this.drainFromRadio();
    }

    // 1. Check probe timeout (clears indicator cleanly after 36s if target didn't reply)
    if (this.currentProbe && nowSec - this.currentProbe.txSec >= PROBE_TIMEOUT_SEC) {
      // Perform one final synchronous FROMRADIO drain right before declaring timeout so any just-arrived reply wins!
      if (this.connected && this.activeType === "ble") {
        await this.drainFromRadio();
      }
      if (!this.currentProbe) return;

      const timedOut = this.currentProbe;
      this.currentProbe = null;
      this.lastTimeoutSec = nowSec;

      // Never downgrade a node to "No Connection" (failed) if it actively relayed a confirmed traceroute!
      const relayProof = this.findProvenRelaySubpath(timedOut.destId.toLowerCase(), nowSec);
      if (relayProof) {
        this.appendLog(
          "TRACEROUTE",
          `✓ ${timedOut.destName} silent to direct ping, keeping proven relay route (${relayProof.path_labels.join(" -> ")})`
        );
        this.activeTraces[timedOut.destId] = relayProof;
        if (!timedOut.isManual) {
          this.autoDone += 1;
          this.autoTracedOk += 1;
          if (this.activeSweepAcc) {
            this.activeSweepAcc.probedSet.add(timedOut.destId);
            this.activeSweepAcc.okSet.add(timedOut.destId);
          }
        }
      } else {
        this.appendLog("TRACEROUTE", `✕ Timeout (${PROBE_TIMEOUT_SEC}s) waiting for ${timedOut.destName} (${timedOut.destId})`);
        const originNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
        const originId = originNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "");
        this.activeTraces[timedOut.destId] = {
          destId: timedOut.destId,
          destNum: timedOut.destNum,
          destName: timedOut.destName,
          originId,
          originName: originNode?.name || this.activeName || originId,
          status: "failed",
          hops: 0,
          path: [originId, timedOut.destId].filter(Boolean),
          path_labels: [originNode?.shortName || "Me", timedOut.destName],
          path_coords: [null, null],
          snrs: [],
          ts: nowSec,
          viaRadio: this.activeName || this.activeAddr,
        };
        if (!timedOut.isManual) {
          this.autoDone += 1;
          this.autoFailedCount += 1;
          if (this.activeSweepAcc) {
            this.activeSweepAcc.probedSet.add(timedOut.destId);
            this.activeSweepAcc.failSet.add(timedOut.destId);
          }
        }
      }
      this.recomputeKings();
      this.schedulePersist();
      this.emitChange();
      this.notifyMapTraceChanged();
    }

    if (!this.connected) {
      if (this.autoEnabled) this.autoState = "waiting_radio";
      return;
    }

    if (this.currentProbe) {
      this.autoState = "probing";
      return;
    }

    const hasWork = this.manualQueue.length > 0 || this.autoEnabled;
    if (!hasWork) {
      this.autoState = "idle";
      return;
    }

    // 2. Strictly enforce 34s firmware TRACEROUTE_APP cooldown + 5s post-timeout half-duplex RX guard BEFORE transmitting!
    const sinceLastTx = nowSec - this.lastTxSec;
    const sinceLastTimeout = this.lastTimeoutSec > 0 ? nowSec - this.lastTimeoutSec : 999;
    if ((this.lastTxSec > 0 && sinceLastTx < COOLDOWN_SEC) || sinceLastTimeout < 5) {
      this.autoState = "cooldown";
      return;
    }

    // 3. Manual single-node priority queue first, then Auto-Trace sweep candidates
    let target: { destNum: number; destId: string; destName: string; isManual: boolean } | null = null;
    if (this.manualQueue.length > 0) {
      const m = this.manualQueue.shift()!;
      target = { ...m, isManual: true };
    } else if (this.autoEnabled) {
      const cands = this.getSweepCandidates();
      if (this.autoTotal < this.autoDone + cands.length) {
        this.autoTotal = this.autoDone + cands.length;
      }
      if (cands.length === 0) {
        if (this.autoMode === "continuous") {
          if (this.activeSweepAcc) this.activeSweepAcc.probedSet.clear();
          return;
        }
        this.finishActiveSweep();
        this.autoEnabled = false;
        this.autoState = "complete";
        if (this.connected) {
          this.lastNotifSig = "";
          await this.syncForegroundBanner();
        } else {
          await MeshMapsSweep.stopForegroundSweep().catch(() => {});
        }
        this.emitChange();
        this.notifyMapTraceChanged();
        return;
      }
      const next = cands[0];
      target = {
        destNum: next.num,
        destId: next.id,
        destName: next.shortName || next.name || next.id,
        isManual: false,
      };
    }

    if (!target) return;

    const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
    const prevLastTxSec = this.lastTxSec;
    this.lastTxSec = nowSec;
    this.currentProbe = {
      destNum: target.destNum,
      destId: target.destId,
      destName: target.destName,
      reqId: pktId,
      txSec: nowSec,
      isManual: target.isManual,
    };
    this.autoState = "probing";
    try {
      // Leave fromNum=0 so radio firmware always stamps its native hardware nodeNum cleanly (matches mesh_talker.py)
      const txBytes = encodeTraceroutePacket(0, target.destNum, pktId, 7);
      await this.sendRawToRadio(txBytes);
      if (this.activeType === "ble") {
        setTimeout(() => {
          if (this.connected && this.activeType === "ble") void this.drainFromRadio();
        }, 450);
      }
      this.appendLog("PROBE", `Sent TRACEROUTE_APP -> ${target.destName} (${target.destId}) [${target.isManual ? "Manual" : "Auto 34s"}]`);

      const originNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      const originId = originNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "");
      this.activeTraces[target.destId] = {
        destId: target.destId,
        destNum: target.destNum,
        destName: target.destName,
        originId,
        originName: originNode?.name || this.activeName || originId,
        status: "probing",
        hops: 0,
        path: [originId, target.destId].filter(Boolean),
        path_labels: [originNode?.shortName || "Me", target.destName],
        path_coords: [null, null],
        snrs: [],
        ts: nowSec,
        reqId: pktId,
        viaRadio: this.activeName || this.activeAddr,
      };

      await this.syncForegroundBanner();
      this.emitChange();
      this.notifyMapTraceChanged();
    } catch {
      // Roll back probe reservation & re-queue manual target on transient GATT write error
      if (this.currentProbe?.reqId === pktId) {
        this.currentProbe = null;
        this.lastTxSec = prevLastTxSec;
      }
      if (target.isManual) {
        this.manualQueue.unshift({
          destNum: target.destNum,
          destId: target.destId,
          destName: target.destName,
        });
      }
    }
  }

  public async sendChatMessage(text: string, channel = 0, destId = "^all"): Promise<boolean> {
    if (!this.connected || !text.trim()) return false;
    const normDest = destId.trim().toLowerCase();
    const isBroadcast = !normDest || normDest === "^all" || normDest === "all";
    const destNum = isBroadcast ? 0xffffffff : (nodeIdToNum(normDest) ?? 0xffffffff);
    const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
    const chIdx = isBroadcast ? Math.max(0, channel) : 0;
    const threadKey = isBroadcast ? `ch:${chIdx}` : `dm:${numToNodeId(destNum).toLowerCase()}`;

    const bytes = encodeTextMessagePacket(0, destNum, chIdx, text.trim(), pktId, 7);
    await this.sendRawToRadio(bytes);
    // Drain radio shortly after write to catch immediate firmware ROUTING_APP ACK/status
    setTimeout(() => {
      if (this.activeType === "ble") void this.drainFromRadio();
    }, 350);
    setTimeout(() => {
      if (this.activeType === "ble") void this.drainFromRadio();
    }, 2200);

    const nowSec = Math.floor(Date.now() / 1000);
    const me = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    this.chatMessages.push({
      id: pktId,
      from: me?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "me"),
      fromName: me?.name || this.activeName || "Me",
      fromShort: me?.shortName || "Me",
      to: isBroadcast ? "^all" : numToNodeId(destNum).toLowerCase(),
      channel: chIdx,
      threadKey,
      text: text.trim(),
      ts: nowSec,
      outgoing: true,
      delivery: "sent",
    });
    this.schedulePersist();
    this.emitChange();
    return true;
  }

  public getChannelsList(): Array<{ index: number; name: string }> {
    const out: Array<{ index: number; name: string }> = [];
    if (this.channels.size === 0) {
      return [{ index: 0, name: "LongFast (Primary)" }];
    }
    for (const ch of Array.from(this.channels.values()).sort((a, b) => a.index - b.index)) {
      if (ch.role === 0 && ch.index > 0) continue;
      out.push({
        index: ch.index,
        name: ch.name || (ch.index === 0 ? "LongFast (Primary)" : `Channel ${ch.index}`),
      });
    }
    return out.length ? out : [{ index: 0, name: "LongFast (Primary)" }];
  }

  public getAutoTracePayload(): Record<string, unknown> {
    const nowSec = Math.floor(Date.now() / 1000);
    let waitSec = 0;
    if (this.currentProbe) {
      waitSec = Math.max(0, PROBE_TIMEOUT_SEC - (nowSec - this.currentProbe.txSec));
    } else if (this.lastTxSec > 0) {
      const cdLeft = COOLDOWN_SEC - (nowSec - this.lastTxSec);
      const rxGuardLeft = this.lastTimeoutSec > 0 ? 5 - (nowSec - this.lastTimeoutSec) : 0;
      waitSec = Math.max(0, cdLeft, rxGuardLeft);
    }
    const readyCount = this.autoEnabled ? this.autoTotal : this.getSweepCandidates().length;
    return {
      enabled: this.autoEnabled,
      mode: this.autoMode,
      state: this.autoState,
      done: this.autoDone,
      total: readyCount,
      tracedOk: this.autoTracedOk,
      failedCount: this.autoFailedCount,
      waitSec,
      queuedManual: this.manualQueue.length,
      currentTargetId: this.currentProbe?.destId || null,
      currentTargetName: this.currentProbe?.destName || null,
    };
  }

  private recordNodePowerSample(node: MeshNodeRecord, rawTs: number): void {
    const idLow = (node.id || numToNodeId(node.num)).toLowerCase();
    if (!idLow) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = rawTs > 1700000000 && rawTs <= nowSec + 300 ? rawTs : nowSec;

    // 11-point 1S 3.7V Li-Ion / LiPo OCV table for auto-calculating missing Voltage or Battery %
    const ocvTable: Array<[number, number]> = [
      [0, 3.20],
      [10, 3.50],
      [20, 3.63],
      [30, 3.69],
      [40, 3.74],
      [50, 3.78],
      [60, 3.83],
      [70, 3.90],
      [80, 3.98],
      [90, 4.08],
      [100, 4.20],
    ];
    const pctToVolts = (pct: number): number => {
      const p = Math.max(0, Math.min(100, pct));
      for (let i = 0; i < ocvTable.length - 1; i++) {
        const [p0, v0] = ocvTable[i];
        const [p1, v1] = ocvTable[i + 1];
        if (p >= p0 && p <= p1) {
          const t = (p - p0) / Math.max(1, p1 - p0);
          return Math.round((v0 + (v1 - v0) * t) * 100) / 100;
        }
      }
      return 4.2;
    };
    const voltsToPct = (volts: number): number => {
      if (volts <= ocvTable[0][1]) return 0;
      if (volts >= ocvTable[ocvTable.length - 1][1]) return 100;
      for (let i = 0; i < ocvTable.length - 1; i++) {
        const [p0, v0] = ocvTable[i];
        const [p1, v1] = ocvTable[i + 1];
        if (volts >= v0 && volts <= v1) {
          const t = (volts - v0) / Math.max(0.001, v1 - v0);
          return Math.round(p0 + (p1 - p0) * t);
        }
      }
      return 100;
    };

    let hasV = typeof node.voltage === "number" && Number.isFinite(node.voltage) && node.voltage > 1.8 && node.voltage < 16.0;
    let hasPct = typeof node.battery === "number" && Number.isFinite(node.battery) && node.battery >= 0;
    if (!hasV && !hasPct) return;

    let v = hasV ? Number(node.voltage) : 0;
    let pct = hasPct ? Math.min(100, Math.max(0, Math.round(Number(node.battery)))) : 0;

    if (hasPct && !hasV) {
      v = node.extPower ? 4.22 : pctToVolts(pct);
      node.voltage = v;
      hasV = true;
    } else if (hasV && !hasPct) {
      pct = v >= 4.45 ? 100 : voltsToPct(v);
      node.battery = pct;
      hasPct = true;
    }

    const extPower = Boolean(node.extPower || v >= 4.21 || (typeof node.solarV === "number" && node.solarV >= 4.45));
    node.extPower = extPower;

    let arr = this.powerHistoryByNode.get(idLow);
    if (!arr) {
      arr = [];
      this.powerHistoryByNode.set(idLow, arr);
    }

    const prev = arr[arr.length - 1];
    if (prev) {
      const dt = ts - prev.ts;
      if (dt < 0) return;
      const dPct = Math.abs(pct - prev.pct);
      const dV = Math.abs(v - prev.v);
      // Record immediately on meaningful change (>= 1% or >= 15mV or charging state flip), else every 5 min
      if (dt < 300 && dPct < 1 && dV < 0.015 && Boolean(prev.extPower) === extPower) {
        prev.pct = pct;
        prev.v = Math.round(v * 1000) / 1000;
        prev.extPower = extPower;
        if (node.currentMa != null) prev.currentMa = node.currentMa;
        if (node.solarV != null) prev.solarV = node.solarV;
        if (node.airUtilTx != null) prev.txUtil = node.airUtilTx;
        return;
      }
    }

    arr.push({
      ts,
      pct,
      v: Math.round(v * 1000) / 1000,
      currentMa: node.currentMa ?? null,
      solarV: node.solarV ?? null,
      txUtil: node.airUtilTx ?? null,
      extPower,
    });
    if (arr.length > 72) {
      arr.splice(0, arr.length - 72);
    }
  }

  public getNodesArray(): MeshNodeRecord[] {
    const arr = Array.from(this.nodes.values()).map((n) => {
      const normalizedHw = hwModelEnumToName(n.hwModel);
      const isLocal = Boolean(n.isLocalActive || (this.myNodeNum > 0 && n.num === this.myNodeNum));
      const idLow = (n.id || numToNodeId(n.num)).toLowerCase();
      if ((n.battery !== null && n.battery !== undefined) || (n.voltage !== null && n.voltage !== undefined)) {
        if (!this.powerHistoryByNode.has(idLow)) {
          this.recordNodePowerSample(n, n.lastHeard || Math.floor(Date.now() / 1000));
        }
      }
      const pwHist = this.powerHistoryByNode.get(idLow);
      const knownAtlas = !validCoord(n.lat, n.lon) ? this.knownCoordsById.get(idLow) : undefined;
      const baseLat = validCoord(n.lat, n.lon)
        ? n.lat
        : isLocal && validCoord(this.clientGps.lat, this.clientGps.lon)
        ? this.clientGps.lat
        : (knownAtlas?.lat ?? null);
      const baseLon = validCoord(n.lat, n.lon)
        ? n.lon
        : isLocal && validCoord(this.clientGps.lat, this.clientGps.lon)
        ? this.clientGps.lon
        : (knownAtlas?.lon ?? null);
      const baseAlt = n.alt || knownAtlas?.alt || 0;
      return {
        ...n,
        id: idLow,
        isLocalActive: isLocal,
        hwModel: normalizedHw,
        lat: baseLat,
        lon: baseLon,
        alt: baseAlt,
        powerHistory: pwHist ? pwHist.slice(-48) : undefined,
      };
    });

    // Estimate RF relay centroids for stationary non-GPS relays (e.g. !1abaf089) that actively bridged confirmed multi-hop traces
    // so they appear on the map, earn 👑 KING status in ui/index.html, and connect multi-hop traced routes!
    const knownCoords = new Map<string, [number, number]>();
    const idxByLowId = new Map<string, number>();
    arr.forEach((n, idx) => {
      const low = n.id.toLowerCase();
      idxByLowId.set(low, idx);
      if (validCoord(n.lat, n.lon)) {
        knownCoords.set(low, [n.lat!, n.lon!]);
      }
    });

    for (let pass = 0; pass < 2; pass++) {
      const sums = new Map<string, { lat: number; lon: number; w: number }>();
      const curOriginNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      const curOriginId = (curOriginNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "")).toLowerCase();

      const accumulateChain = (pLow: string[]) => {
        if (pLow.length < 3) return;
        for (let i = 1; i < pLow.length - 1; i++) {
          const midId = pLow[i];
          if (knownCoords.has(midId) || !idxByLowId.has(midId)) continue;
          let prevIdx = -1;
          let nextIdx = -1;
          for (let u = i - 1; u >= 0; u--) {
            if (knownCoords.has(pLow[u])) {
              prevIdx = u;
              break;
            }
          }
          for (let v = i + 1; v < pLow.length; v++) {
            if (knownCoords.has(pLow[v])) {
              nextIdx = v;
              break;
            }
          }
          if (prevIdx >= 0 && nextIdx > prevIdx) {
            const cA = knownCoords.get(pLow[prevIdx])!;
            const cB = knownCoords.get(pLow[nextIdx])!;
            const frac = (i - prevIdx) / (nextIdx - prevIdx);
            const iLat = cA[0] + (cB[0] - cA[0]) * frac;
            const iLon = cA[1] + (cB[1] - cA[1]) * frac;
            const cur = sums.get(midId) || { lat: 0, lon: 0, w: 0 };
            cur.lat += iLat;
            cur.lon += iLon;
            cur.w += 1;
            sums.set(midId, cur);
          }
        }
      };

      for (const tr of Object.values(this.activeTraces)) {
        if (tr.status !== "traced") continue;
        if (Array.isArray(tr.path) && tr.path.length >= 3) {
          accumulateChain(tr.path.map((id) => String(id).toLowerCase()));
        }
        if (Array.isArray(tr.routeBack) && tr.routeBack.length >= 1 && tr.destId) {
          const origId = (curOriginId || tr.originId || "").toLowerCase();
          const dstId = tr.destId.toLowerCase();
          const revBack = tr.routeBack
            .map((id) => String(id).toLowerCase())
            .filter((id) => id && id !== origId && id !== dstId && id !== "!ffffffff")
            .reverse();
          if (origId && revBack.length >= 1) {
            accumulateChain([origId, ...revBack, dstId]);
          }
        }
      }
      if (sums.size === 0) break;
      for (const [midId, acc] of sums.entries()) {
        const arrIdx = idxByLowId.get(midId);
        if (arrIdx === undefined || acc.w <= 0) continue;
        const targetNode = arr[arrIdx];
        const jitterLat = (((targetNode.num || 1) % 13) - 6) * 0.00018;
        const jitterLon = ((((targetNode.num || 1) >>> 4) % 13) - 6) * 0.00022;
        const estLat = acc.lat / acc.w + jitterLat;
        const estLon = acc.lon / acc.w + jitterLon;
        knownCoords.set(midId, [estLat, estLon]);
        arr[arrIdx] = { ...targetNode, lat: estLat, lon: estLon, promotedByTrace: true };
      }
    }

    return arr;
  }

  /**
   * Format `activeTraces` to match the exact desktop `mesh_talker.py` / `ui/index.html` schema:
   * - Keyed by `${from}->${to}`
   * - Includes `from`, `to`, `status` ("traced" | "failed" | "pending"), `updated`, `snrTowards`, `snrBack`, `path`, `hops`
   * - Automatically promotes any intermediate forward (`path`) or return (`routeBack`) relay to `status: "traced"` along its proven subpath so active relays NEVER show "No Connection"!
   */
  public getUiTracesPayload(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    const curOriginNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const curOriginId = (curOriginNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : "")).toLowerCase();

    const labelForId = (idLow: string): string => {
      const nn = nodeIdToNum(idLow);
      const nd = nn ? this.nodes.get(nn) : undefined;
      return nd?.shortName || nd?.name || idLow.slice(-4);
    };

    // Pass 1: Emit all confirmed `traced` destinations + synthesize proven `traced` subpaths for every forward & return relay!
    for (const tr of Object.values(this.activeTraces)) {
      if (!tr || !tr.destId || tr.status !== "traced") continue;
      const dstId = tr.destId.toLowerCase();
      const origId = (curOriginId || tr.originId || "").toLowerCase();
      if (!origId || origId === dstId) continue;

      const rawPath = Array.isArray(tr.path) ? tr.path.map((p) => String(p).toLowerCase()) : [origId, dstId];
      const normPath = rawPath.length >= 2 ? [...rawPath] : [origId, dstId];
      normPath[0] = origId;
      normPath[normPath.length - 1] = dstId;
      const relayHops = Math.max(0, normPath.length - 2);

      out[`${origId}->${dstId}`] = {
        ...tr,
        from: origId,
        to: dstId,
        originId: origId,
        destId: dstId,
        status: "traced",
        hops: relayHops,
        path: normPath,
        snrs: tr.snrs || [],
        snrTowards: tr.snrs || [],
        snrBack: tr.snrBack || [],
        ts: tr.ts,
        updated: tr.ts,
      };

      // Promote every forward relay along normPath[1 .. length-2]
      for (let k = 1; k < normPath.length - 1; k++) {
        const midId = normPath[k];
        if (!midId || midId === origId || midId === dstId) continue;
        const midKey = `${origId}->${midId}`;
        const prevEntry = out[midKey];
        const subHops = k - 1;
        if (!prevEntry || prevEntry.status !== "traced" || subHops < Number(prevEntry.hops ?? 99)) {
          const subPath = normPath.slice(0, k + 1);
          const subSnrs = (tr.snrs || []).slice(0, k);
          const mNum = nodeIdToNum(midId) || 0;
          const mNode = mNum ? this.nodes.get(mNum) : undefined;
          out[midKey] = {
            from: origId,
            to: midId,
            originId: origId,
            destId: midId,
            destNum: mNum,
            destName: mNode?.name || mNode?.shortName || midId,
            originName: curOriginNode?.name || this.activeName || origId,
            status: "traced",
            hops: subHops,
            path: subPath,
            path_labels: subPath.map(labelForId),
            snrs: subSnrs,
            snrTowards: subSnrs,
            snrBack: [],
            ts: tr.ts,
            updated: tr.ts,
            viaRadio: tr.viaRadio || this.activeName || this.activeAddr,
          };
        }
      }

      // Promote return-path relays along reversed routeBack
      if (Array.isArray(tr.routeBack) && tr.routeBack.length > 0) {
        const revBack = tr.routeBack
          .map((p) => String(p).toLowerCase())
          .filter((id) => id && id !== origId && id !== dstId && id !== "!ffffffff")
          .reverse();
        const revSnrs = [...(tr.snrBack || [])].reverse();
        for (let j = 0; j < revBack.length; j++) {
          const bId = revBack[j];
          const bKey = `${origId}->${bId}`;
          if (!out[bKey] || out[bKey].status !== "traced") {
            const subPath = [origId, ...revBack.slice(0, j + 1)];
            const subHops = Math.max(0, subPath.length - 2);
            const subSnrs = revSnrs.slice(0, subPath.length - 1);
            const bNum = nodeIdToNum(bId) || 0;
            const bNode = bNum ? this.nodes.get(bNum) : undefined;
            out[bKey] = {
              from: origId,
              to: bId,
              originId: origId,
              destId: bId,
              destNum: bNum,
              destName: bNode?.name || bNode?.shortName || bId,
              originName: curOriginNode?.name || this.activeName || origId,
              status: "traced",
              hops: subHops,
              path: subPath,
              path_labels: subPath.map(labelForId),
              snrs: subSnrs,
              snrTowards: subSnrs,
              snrBack: [],
              ts: tr.ts,
              updated: tr.ts,
              viaRadio: tr.viaRadio || this.activeName || this.activeAddr,
            };
          }
        }
      }
    }

    // Pass 2: Emit `pending` (actively probing) and `failed` records — NEVER allowing a stale `failed` to overwrite a proven `traced` relay!
    for (const tr of Object.values(this.activeTraces)) {
      if (!tr || !tr.destId || tr.status === "traced") continue;
      const dstId = tr.destId.toLowerCase();
      const origId = (curOriginId || tr.originId || "").toLowerCase();
      if (!origId || origId === dstId) continue;

      const key = `${origId}->${dstId}`;
      const uiStatus = tr.status === "probing" ? "pending" : tr.status;
      if (uiStatus === "failed" && out[key]?.status === "traced") {
        continue; // Already RF-proven as an active forward/return relay!
      }

      const rawPath = Array.isArray(tr.path) ? tr.path.map((p) => String(p).toLowerCase()) : [origId, dstId];
      const normPath = rawPath.length >= 2 ? [...rawPath] : [origId, dstId];
      normPath[0] = origId;
      normPath[normPath.length - 1] = dstId;

      out[key] = {
        ...tr,
        from: origId,
        to: dstId,
        originId: origId,
        destId: dstId,
        status: uiStatus,
        hops: 0,
        path: normPath,
        snrs: [],
        snrTowards: [],
        snrBack: [],
        ts: tr.ts,
        updated: tr.ts,
      };
    }

    return out;
  }

  public getUiNeighborsMap(): Record<string, Array<{ id: string; snr?: number }>> {
    const out: Record<string, Array<{ id: string; snr?: number }>> = {};
    const cutoff = Math.floor(Date.now() / 1000) - 21600;
    for (const nb of this.neighborLinks) {
      if (nb.ts && nb.ts < cutoff) continue;
      const f = nb.from.toLowerCase();
      const t = nb.to.toLowerCase();
      if (!out[f]) out[f] = [];
      if (!out[f].some((x) => x.id === t)) {
        out[f].push({ id: t, snr: nb.snr });
      }
    }
    return out;
  }

  public getLocalGpsPayload(): Record<string, unknown> {
    const localNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const lat = validCoord(localNode?.lat, localNode?.lon) ? localNode!.lat : this.clientGps.lat;
    const lon = validCoord(localNode?.lat, localNode?.lon) ? localNode!.lon : this.clientGps.lon;
    if (!validCoord(lat, lon)) return {};
    return {
      nodeNum: this.myNodeNum || undefined,
      id: localNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : undefined),
      name: localNode?.name || this.activeName || "Phone GPS",
      shortName: localNode?.shortName || "GPS",
      lat,
      lon,
    };
  }

  public getNodeNamesMap(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const n of this.nodes.values()) {
      map[n.id] = n.shortName || n.name || n.id;
      map[n.id.toLowerCase()] = n.shortName || n.name || n.id;
    }
    return map;
  }

  public getAvailableRadiosList(): RadioEntry[] {
    const merged = new Map<string, RadioEntry>();
    for (const [k, v] of this.savedRadios.entries()) {
      merged.set(k, { ...v, state: this.activeAddr === k && this.connected ? "connected" : "disconnected" });
    }
    for (const [k, v] of this.discoveredRadios.entries()) {
      const prev = merged.get(k);
      merged.set(k, {
        ...v,
        cached: prev?.cached || v.cached,
        cachedNodes: prev?.cachedNodes || v.cachedNodes,
        cachedMessages: prev?.cachedMessages || v.cachedMessages,
        state: this.activeAddr === k && this.connected ? "connected" : (this.activeAddr === k && this.connecting ? "syncing" : "available"),
      });
    }
    return Array.from(merged.values());
  }

  public getStatusPayload(): Record<string, unknown> {
    const localNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const activeEntry = this.activeAddr
      ? {
          address: this.activeAddr,
          name: localNode?.name || this.activeName || this.activeAddr,
          shortName: localNode?.shortName || "",
          id: localNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : ""),
          num: this.myNodeNum || 0,
          type: this.activeType || "ble",
          packets: this.packetCount,
        }
      : null;

    return {
      ok: true,
      mode: "standalone-mobile",
      ble_available: true,
      runtime: "android-standalone",
      connected: this.connected,
      connecting: this.connecting,
      status: this.statusText,
      switch_epoch: this.switchEpoch,
      sync: { ...this.syncState },
      node: this.connected ? activeEntry : null,
      connected_radios: this.connected && activeEntry ? [activeEntry] : [],
      available_radios: this.getAvailableRadiosList(),
      saved_radios: Array.from(this.savedRadios.values()),
    };
  }
}
