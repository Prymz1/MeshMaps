import { BleClient, ConnectionPriority, ScanMode, numbersToDataView, dataViewToNumbers } from "@capacitor-community/bluetooth-le";
import { Preferences } from "@capacitor/preferences";
import { Geolocation } from "@capacitor/geolocation";
import {
  BG_NODEDB_CONFIG_ID,
  CONFIG_TYPE,
  FULL_CONFIG_ID,
  MODULE_CONFIG_TYPE,
  NODELESS_CONFIG_ID,
  PORTNUM,
  STORE_FORWARD_RR,
  type ChannelDetailRecord,
  type DeviceMetadataRecord,
  type RadioConfigSnapshot,
  decodeChannelDetail,
  decodeFromRadio,
  decodeRadioConfigSnapshot,
  decodeToRadio,
  encodeAdminBeginEdit,
  encodeAdminCommitEdit,
  encodeAdminEnterDfu,
  encodeAdminFactoryResetConfig,
  encodeAdminFactoryResetDevice,
  encodeAdminFavoriteNode,
  encodeAdminGetCannedMessagesRequest,
  encodeAdminGetConfigRequest,
  encodeAdminGetDeviceMetadataRequest,
  encodeAdminGetModuleConfigRequest,
  encodeAdminIgnoreNode,
  encodeAdminNodeDbReset,
  encodeAdminPacket,
  encodeAdminReboot,
  encodeAdminRebootOta,
  encodeAdminRemoveFixedPosition,
  encodeAdminRemoveNode,
  encodeAdminSetCannedMessages,
  encodeAdminSetChannel,
  encodeAdminSetConfigAndFromRadio,
  encodeAdminSetFixedPosition,
  encodeAdminSetModuleConfigAndFromRadio,
  encodeAdminSetOwner,
  encodeAdminSetTimeOnly,
  encodeAdminShutdown,
  encodeFromRadioChannelDetail,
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
  encodeStoreForwardHistoryRequest,
  encodeTelemetryRequestPacket,
  encodeTextMessagePacket,
  encodeToRadioHeartbeat,
  encodeToRadioWantConfig,
  encodeTraceroutePacket,
  frameStreamPacket,
  hwModelEnumToName,
  inspectFromRadioRaw,
  isStoreForwardEnabledFromRadio,
  nodeIdToNum,
  numToNodeId,
  rewriteFromRadioSeq,
  roleEnumToName,
} from "./meshtastic-proto";
import { MeshMapsSweep } from "./sweep-plugin";
import type { RfSurveyObservation, RfSurveyTrackPoint } from "./rf-survey";

export const MESH_SERVICE_UUID = "6ba1b218-15a8-461f-9fa8-5dcae273eafd";
export const TORADIO_UUID = "f75c76d2-129e-4dad-a1dd-7866124401e7";
export const FROMRADIO_UUID = "2c55e69e-4993-11ed-b878-0242ac120002";
export const FROMNUM_UUID = "ed9da18c-a800-4f66-a670-aa7547e34453";

export const MESH_BLE_NAME_RE =
  /(?:meshtastic|thinknode|t-?beam|t-?echo|t-?deck|heltec|rak4631|wisblock|sensecap|t1000|lilygo|xiao|station[-_ ]?g2|nano[-_ ]?g2|canary|muzi|nomad|rocmesh|^[^\s_]{1,16}_[0-9a-fA-F]{4}$)/i;
export const IGNORE_BLE_NAME_RE =
  /(?:bulb|govee|ihoment|led|lamp|strip|light|hue|wiz|lifx|nanoleaf|kasa|tapo|meross|shelly|tuya|switchbot|qingping|thermopro|inkbird|goveelife|oral-?b|fitbit|garmin|whoop|oura|buds|airpods|galaxy|z\s*fold|iphone|ipad|watch|\[tv\]|samsung|roku|lg\s*webos|vizio|bravia|bluetti|^el\d+v|ecoflow|jackery|anker|mouse|keyboard|xbox|playstation|controller|headphone|speaker|jbl|bose|sonos|soundcore|tile|airtag|printer|epson|canon|brother)/i;

const BLE_CONNECT_TIMEOUT_MS = 15000;
const BLE_PAIRING_TIMEOUT_MS = 65000;
const BLE_NOTIFY_TIMEOUT_MS = 15000;
const BLE_WRITE_TIMEOUT_MS = 15000;
const BLE_READ_TIMEOUT_MS = 8000;
const BLE_RETRY_SCAN_WARMUP_MS = 2500;
const BLE_DISCOVERED_LIVE_TTL_SEC = 120;
const BLE_DISCOVERED_EVICT_TTL_SEC = 600;

export const COOLDOWN_SEC = 34; // Strict Meshtastic ~30s firmware TRACEROUTE_APP cooldown + 4s margin
const PROBE_TIMEOUT_SEC = 36; // Full 3-4 hop LongFast round-trip window before declaring timeout
const MIN_VALID_MESH_TS = 1577836800; // 2020-01-01T00:00:00Z

export function clampMeshTs(
  rxTime: number | undefined | null,
  nowSec = Math.floor(Date.now() / 1000)
): number {
  const safeNow = Number.isFinite(nowSec) && nowSec > MIN_VALID_MESH_TS
    ? Math.floor(nowSec)
    : Math.floor(Date.now() / 1000);
  if (typeof rxTime === "number" && Number.isFinite(rxTime)) {
    const t = Math.floor(rxTime);
    if (t >= MIN_VALID_MESH_TS && t <= safeNow + 86400) {
      return t;
    }
  }
  return safeNow;
}

function normalizeNodeIdStr(val: unknown): string {
  if (typeof val === "number") {
    return val > 0 ? numToNodeId(val).toLowerCase() : "";
  }
  const s = String(val ?? "").trim().toLowerCase();
  if (!s || s === "me") return "";
  if (/^0x[0-9a-f]+$/i.test(s)) {
    const hexN = Number.parseInt(s.slice(2), 16);
    return Number.isFinite(hexN) && hexN > 0 ? numToNodeId(hexN).toLowerCase() : "";
  }
  const n = nodeIdToNum(s);
  return n && n !== 0xffffffff ? numToNodeId(n).toLowerCase() : s;
}

export function isSelfMessage(
  m: unknown,
  localId?: string | null,
  localNum?: number | null
): boolean {
  if (!m || typeof m !== "object") return false;
  const r = m as Record<string, unknown>;
  const fromStr = String(r.from ?? "").trim().toLowerCase();
  const normLocId = normalizeNodeIdStr(localId);
  const normFromId = normalizeNodeIdStr(fromStr);
  const normViaId = r.viaRadioId ? normalizeNodeIdStr(r.viaRadioId) : "";
  if (normViaId && normLocId && normViaId !== normLocId && normFromId !== normLocId) {
    return false;
  }
  if (Boolean(r.outgoing)) return true;
  if (fromStr === "me") return true;
  if (normLocId && normFromId && normFromId === normLocId) return true;
  const locN = Number(localNum || 0) >>> 0;
  if (locN > 0) {
    const rawFromN = r.fromNum ?? r.from_num;
    const msgFromNum = rawFromN !== undefined && rawFromN !== null
      ? (Number(rawFromN) >>> 0)
      : (nodeIdToNum(fromStr) ?? 0);
    if (msgFromNum > 0 && msgFromNum === locN) return true;
  }
  return false;
}

export interface PowerSample {
  ts: number;
  pct: number;
  v: number;
  chUtil?: number | null;
  airUtilTx?: number | null;
  currentMa?: number | null;
  solarV?: number | null;
  txUtil?: number | null;
  extPower?: boolean;
}

export interface EnvironmentMetricsRecord {
  ts?: number;
  temperature?: number;
  relativeHumidity?: number;
  barometricPressure?: number;
  gasResistance?: number;
  voltage?: number;
  current?: number;
  iaq?: number;
  lux?: number;
  windSpeed?: number;
  windDirection?: number;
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
  precisionBits?: number | null;
  battery: number | null;
  voltage?: number | null;
  chUtil?: number | null;
  channelUtilization?: number | null;
  airUtilTx?: number | null;
  uptimeSeconds?: number | null;
  currentMa?: number | null;
  solarV?: number | null;
  extPower?: boolean;
  isFavorite?: boolean;
  isIgnored?: boolean;
  isKeyManuallyVerified?: boolean;
  isLicensed?: boolean;
  isUnmessagable?: boolean;
  publicKey?: string;
  powerHistory?: PowerSample[];
  environmentMetrics?: EnvironmentMetricsRecord | null;
  snr: number | null;
  rssi?: number | null;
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
  totalTargets?: number;
  tracedOk: number;
  failedCount: number;
  kingNodes: string[];
  traceIds: string[];
  completionState?: string;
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
  replyId?: number;
  outgoing?: boolean;
  delivery?: "sending" | "sent" | "mesh_ack" | "ack" | "nak";
  ackErr?: number;
  viaAddr?: string;
  viaRadioId?: string;
  viaRadioName?: string;
}

export interface HistorySyncOptions {
  windowMin?: number;
  maxMessages?: number;
  channel?: number;
  address?: string;
}

export interface HistorySyncResult {
  ok: boolean;
  connected: boolean;
  address: string;
  mode: "offline-cache" | "local-merge" | "live-sf";
  syncedRadios: string[];
  sfAvailable: boolean;
  sfServerCount: number;
  sfServers: string[];
  combinedChats: number;
  mergedCount: number;
  requestsSent: number;
  message: string;
  warning?: string;
}

export interface RadioEntry {
  address: string;
  name: string;
  type: "ble" | "tcp";
  rssi?: number;
  state: "connected" | "syncing" | "disconnected" | "available" | "offline";
  packets: number;
  cached: boolean;
  cachedNodes: number;
  cachedMessages: number;
  seen_ts: number;
  live_now?: boolean;
  os_connected?: boolean;
  bonded?: boolean;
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
  public hydrated = false;
  public hydrationPromise: Promise<void>;
  private resolveHydration: (() => void) | null = null;
  public statusText = "Standalone Android Ready — Tap Radio Switcher to connect";
  public myNodeNum = 0;
  public packetCount = 0;

  public sentPacketIds = new Set<number>();

  public nodes = new Map<number, MeshNodeRecord>();
  public channels = new Map<number, { index: number; name: string; role: number }>();
  public activeTraces: Record<string, TraceRecord> = {};
  public traceHistory: Array<TraceRecord & { id: string }> = [];
  public sweepHistory: SweepSummary[] = [];
  public neighborLinks: Array<{ from: string; to: string; snr?: number; ts: number }> = [];
  public chatMessages: ChatMessage[] = [];
  public chatRevision = 0;
  public discoveredRadios = new Map<string, RadioEntry>();
  public savedRadios = new Map<string, RadioEntry>();
  public sfServers = new Map<number, { num: number; id: string; name: string; lastSeen: number; lastRr?: number; messagesSaved?: number; busyUntil?: number }>();
  public lastHistorySyncResult: HistorySyncResult | null = null;
  private lastSfReplyInfo: { serverId: string; rr: number; count?: number; ts: number; message: string } | null = null;
  private lastPowerMetricsTs = new Map<number, number>();
  private lastDmExtByNum = new Map<number, boolean>();
  public clientGps: { lat: number | null; lon: number | null; ts: number } = { lat: null, lon: null, ts: 0 };
  public surveyObservations: RfSurveyObservation[] = [];
  public surveyTrack: RfSurveyTrackPoint[] = [];
  public powerHistoryByNode = new Map<string, PowerSample[]>();
  private lastTcpTeeByKey = new Map<string, number>();
  private lastTcpTraceTxSec = 0;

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
  private autoHistoryGen = 0;
  private autoHistoryTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private lastAutoHistoryAtByAddr = new Map<string, number>();
  private tickInFlight = false;
  private sessionPasskey: Uint8Array | null = null;
  private cannedMessagesText = "";
  private deviceMetadata: DeviceMetadataRecord | null = null;
  public retryScanWarmupMs = BLE_RETRY_SCAN_WARMUP_MS;
  public postBondSettleMs = 400;
  private activeScanPromise: Promise<RadioEntry[]> | null = null;
  private cancelScanWait: (() => void) | null = null;
  private bleScanRunning = false;

  constructor() {
    this.hydrationPromise = new Promise<void>((res) => {
      this.resolveHydration = res;
    });
  }

  private scheduleManagedTimeout(fn: () => void, waitMs: number): ReturnType<typeof setTimeout> {
    let handle: ReturnType<typeof setTimeout>;
    handle = setTimeout(() => {
      this.pendingTimers.delete(handle);
      fn();
    }, waitMs);
    this.pendingTimers.add(handle);
    return handle;
  }

  private clearPendingTimers(): void {
    if (this.autoHistoryTimer) {
      clearTimeout(this.autoHistoryTimer);
      this.autoHistoryTimer = null;
    }
    for (const h of this.pendingTimers) {
      clearTimeout(h);
    }
    this.pendingTimers.clear();
  }

  private ensureTickTimer(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tickAutoTrace();
    }, 1000);
    const maybeTimer = this.tickTimer as unknown as { unref?: () => void };
    if (maybeTimer && typeof maybeTimer.unref === "function") {
      maybeTimer.unref();
    }
  }

  private stopTickTimer(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private sortAndTrimChatMessages(): void {
    this.chatMessages.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    if (this.chatMessages.length > 500) {
      this.chatMessages.splice(0, this.chatMessages.length - 500);
    }
    this.chatRevision += 1;
  }

  private recordSentPacketId(pktId: number | undefined | null): void {
    const n = Number(pktId || 0) >>> 0;
    if (!n) return;
    if (this.sentPacketIds.has(n)) return;
    if (this.sentPacketIds.size >= 2000) {
      const oldest = this.sentPacketIds.values().next().value;
      if (oldest !== undefined) this.sentPacketIds.delete(oldest);
    }
    this.sentPacketIds.add(n);
  }

  public async getChats(): Promise<ChatMessage[]> {
    await this.hydrationPromise;
    return this.chatMessages;
  }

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

  // Authentic hardware FromRadio raw protobuf cache per active radio (serves :4403 TCP App Relay & sync tracking)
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

  private tcpRelayClients = new Map<
    string,
    {
      radioKey: string;
      seq: number;
      configDone: boolean;
      deliveredChatIds: Set<number>;
      lastSeenMs: number;
    }
  >();

  private pruneStaleTcpClients(activeCid?: string): void {
    const now = Date.now();
    for (const [k, v] of this.tcpRelayClients.entries()) {
      if (k === activeCid || k.startsWith("tcp4403_")) continue;
      if (now - v.lastSeenMs > 180000) {
        this.tcpRelayClients.delete(k);
      }
    }
    while (this.tcpRelayClients.size > 4) {
      let oldestKey = "";
      let oldestTs = Infinity;
      for (const [k, v] of this.tcpRelayClients.entries()) {
        if (k === activeCid) continue;
        if (v.lastSeenMs < oldestTs) {
          oldestTs = v.lastSeenMs;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.tcpRelayClients.delete(oldestKey);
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
    for (const cb of this.onStateChangedCallbacks) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  }

  public async init(): Promise<void> {
    try {
      let lastActive: { address: string; type: "ble" | "tcp"; name: string } | null = null;
      let lastSelected: { address: string; type: "ble" | "tcp"; name: string } | null = null;

    // Load global trace history, saved radio directory & last active/selected radio (isolated per key)
    try {
      const histRaw = await Preferences.get({ key: "mm_trace_history_v1" });
      if (histRaw.value) {
        const parsed = JSON.parse(histRaw.value);
        if (Array.isArray(parsed.traces)) this.traceHistory = parsed.traces;
        if (Array.isArray(parsed.sweeps)) this.sweepHistory = parsed.sweeps;
      }
    } catch {
      /* ignore corrupt trace history */
    }
    try {
      const savedRaw = await Preferences.get({ key: "mm_saved_radios_v1" });
      if (savedRaw.value) {
        const list: RadioEntry[] = JSON.parse(savedRaw.value);
        for (const r of list) {
          this.savedRadios.set(r.address.toUpperCase(), { ...r, state: "disconnected" });
        }
      }
    } catch {
      /* ignore corrupt saved radios */
    }
    try {
      const knownRaw = await Preferences.get({ key: "mm_known_coords_v1" });
      if (knownRaw.value) {
        const kcObj = JSON.parse(knownRaw.value) || {};
        for (const [nid, c] of Object.entries(kcObj)) {
          const rec = c as { lat?: number; lon?: number; alt?: number; ts?: number };
          this.recordKnownCoord(nid, rec?.lat, rec?.lon, rec?.alt, rec?.ts || 0);
        }
      }
    } catch {
      /* ignore corrupt known coords */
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
    try {
      const epochRaw = await Preferences.get({ key: "mm_switch_epoch_v1" });
      if (epochRaw.value) {
        this.switchEpoch = Math.max(1, Number.parseInt(epochRaw.value, 10) || 1);
      }
    } catch {
      /* ignore */
    }
    try {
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
      /* ignore */
    }
    try {
      const selRaw = await Preferences.get({ key: "mm_last_selected_radio_v1" });
      if (selRaw.value) {
        const parsedSel = JSON.parse(selRaw.value);
        if (parsedSel && typeof parsedSel.address === "string" && parsedSel.address.trim()) {
          lastSelected = {
            address: parsedSel.address.trim().toUpperCase(),
            type: parsedSel.type === "tcp" ? "tcp" : "ble",
            name: String(parsedSel.name || parsedSel.address),
          };
        }
      }
    } catch {
      /* ignore */
    }

    // Native foreground tick + TCP stream + local :4403 TCP App Relay ToRadio listeners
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
      await MeshMapsSweep.addListener("tcpToRadio", (ev) => {
        void this.handleTcpToRadio(ev.reqId, ev.cid, base64ToUint8(ev.dataBase64));
      });
    } catch {
      /* desktop/test fallback */
    }

    // Local fallback 1s scheduler tick (augments native Foreground Service tick)
    this.ensureTickTimer();

    // Grab initial phone GPS passively if available
    void this.refreshPhoneGps();

    // Seamlessly reclaim/reconnect the active radio across basemap reloads or app launches,
    // or hydrate the last selected / cached radio in standby mode so past chats always load!
    if (lastActive) {
      this.activeAddr = lastActive.address;
      this.activeType = lastActive.type;
      this.activeName = lastActive.name;
      await this.hydrateRadioCache(lastActive.address);
      await this.setPrefIfChanged(
        "mm_last_selected_radio_v1",
        JSON.stringify({ address: lastActive.address, type: lastActive.type, name: lastActive.name })
      ).catch(() => {});
      this.appendLog("BOOT", `Hydrated cached state for ${lastActive.name} (${lastActive.address}) — ${this.nodes.size} nodes, ${this.chatMessages.length} chats`);
      this.hydrated = true;
      if (this.resolveHydration) {
        this.resolveHydration();
        this.resolveHydration = null;
      }
      this.emitChange();
      this.scheduleManagedTimeout(() => {
        if (this.userDisconnected) return;
        if (lastActive!.type === "ble") {
          void this.connectBle(lastActive!.address, lastActive!.name, { isReclaim: true }).catch(() => {});
        } else {
          void this.connectTcp(lastActive!.address, lastActive!.name, { isReclaim: true }).catch(() => {});
        }
      }, 120);
    } else {
      let standbyTarget = lastSelected;
      if (!standbyTarget && this.savedRadios.size > 0) {
        const candidates = Array.from(this.savedRadios.values())
          .filter((r) => r.cachedMessages > 0 || r.cached)
          .sort((a, b) => (b.seen_ts || 0) - (a.seen_ts || 0));
        if (candidates.length > 0) {
          standbyTarget = {
            address: candidates[0].address.toUpperCase(),
            type: candidates[0].type === "tcp" ? "tcp" : "ble",
            name: candidates[0].name || candidates[0].address,
          };
        }
      }
      if (standbyTarget) {
        this.activeAddr = standbyTarget.address;
        this.activeType = standbyTarget.type;
        this.activeName = standbyTarget.name;
        await this.hydrateRadioCache(standbyTarget.address);
        this.appendLog("BOOT", `Standby cache hydrated for ${standbyTarget.name} (${standbyTarget.address}) — ${this.nodes.size} nodes, ${this.chatMessages.length} chats`);
      } else {
        // Fallback: restore combined + recent chat snapshots even before any radio is selected
        await this.mergeSavedRadioChats().catch(() => {});
        if (this.chatMessages.length === 0) {
          try {
            const lastChatsRaw = await Preferences.get({ key: "mm_chats_last_v1" });
            if (lastChatsRaw.value) {
              const parsedBackup = JSON.parse(lastChatsRaw.value);
              if (parsedBackup && Array.isArray(parsedBackup.chats) && parsedBackup.chats.length > 0) {
                if (typeof parsedBackup.addr === "string" && parsedBackup.addr.trim()) {
                  this.activeAddr = parsedBackup.addr.trim().toUpperCase();
                }
                this.chatMessages = this.normalizeAndDedupeChats(parsedBackup.chats);
                this.chatRevision += 1;
                const myId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
                for (const m of this.chatMessages) {
                  if (this.isActiveRadioSelfMessage(m, myId, this.myNodeNum)) this.recordSentPacketId(m.id);
                }
              }
            }
          } catch {
            /* ignore */
          }
        }
        this.appendLog("BOOT", "MeshMaps Standalone Bridge ready (TacChat + :4403 TCP App Relay)");
      }
      this.hydrated = true;
      if (this.resolveHydration) {
        this.resolveHydration();
        this.resolveHydration = null;
      }
      this.emitChange();
    }
    } finally {
      this.hydrated = true;
      if (this.resolveHydration) {
        this.resolveHydration();
        this.resolveHydration = null;
      }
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

  public async openBluetoothSettings(): Promise<void> {
    await this.ensureBleInit();
    if (typeof BleClient.openBluetoothSettings === "function") {
      await BleClient.openBluetoothSettings();
    }
  }

  private getLowLatencyScanMode(): ScanMode {
    const sm = ScanMode as unknown as { SCAN_MODE_LOW_LATENCY?: ScanMode } | undefined;
    return sm?.SCAN_MODE_LOW_LATENCY ?? (2 as ScanMode);
  }

  private isMeshtasticBleCandidate(
    addr: string,
    rawName?: string | null,
    uuids?: string[] | null,
    serviceDataKeys?: string[] | null
  ): boolean {
    const norm = String(addr || "").trim().toUpperCase();
    if (!norm) return false;
    const cleanName = String(rawName || "").trim();
    const isSaved = this.savedRadios.has(norm);
    const hasMeshUuid =
      (Array.isArray(uuids) && uuids.some((u) => String(u).toLowerCase() === MESH_SERVICE_UUID)) ||
      (Array.isArray(serviceDataKeys) && serviceDataKeys.some((k) => String(k).toLowerCase() === MESH_SERVICE_UUID));
    if (hasMeshUuid || isSaved) return true;
    if (!cleanName || IGNORE_BLE_NAME_RE.test(cleanName)) return false;
    if (MESH_BLE_NAME_RE.test(cleanName)) return true;
    const hexMac = norm.replace(/[^0-9A-F]/g, "").toLowerCase();
    if (hexMac.length >= 4 && cleanName.length >= 6 && cleanName.toLowerCase().endsWith(`_${hexMac.slice(-4)}`)) {
      return true;
    }
    return false;
  }

  private async stopActiveBleScanIfRunning(): Promise<void> {
    if (this.bleScanRunning && this.cancelScanWait) {
      this.cancelScanWait();
    }
    if (this.activeScanPromise) {
      await this.activeScanPromise.catch(() => {});
    }
  }

  private async warmBleTargetWithBriefScan(
    targetAddr: string,
    maxMs = BLE_RETRY_SCAN_WARMUP_MS,
    expectedGen?: number
  ): Promise<boolean> {
    const norm = targetAddr.trim().toUpperCase();
    if (typeof BleClient.requestLEScan !== "function") return false;
    if (expectedGen !== undefined && this.connGen !== expectedGen) return false;
    let spotted = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scanStartBox: { p: Promise<unknown> | null } = { p: null };
    this.bleScanRunning = true;
    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          this.cancelScanWait = null;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          resolve();
        };
        this.cancelScanWait = done;
        timer = setTimeout(done, Math.max(200, maxMs));
        scanStartBox.p = BleClient.requestLEScan(
          { allowDuplicates: true, scanMode: this.getLowLatencyScanMode() },
          (res) => {
            const addr = String(res?.device?.deviceId || "").trim().toUpperCase();
            if (addr === norm || (expectedGen !== undefined && this.connGen !== expectedGen)) {
              if (addr === norm) spotted = true;
              done();
            }
          }
        ).catch(() => {
          done();
        });
      });
    } finally {
      this.cancelScanWait = null;
      this.bleScanRunning = false;
      if (timer) {
        clearTimeout(timer);
      }
      if (scanStartBox.p) {
        await scanStartBox.p.catch(() => {});
      }
      if (typeof BleClient.stopLEScan === "function") {
        await BleClient.stopLEScan().catch(() => {});
      }
    }
    return spotted;
  }

  public async scanBleRadios(durationMs = 4500): Promise<RadioEntry[]> {
    if (this.activeScanPromise) {
      return this.activeScanPromise;
    }
    if (this.connecting && this.activeType !== "tcp") {
      this.appendLog("SCAN", "BLE adapter busy (GATT connect in progress); retry scan shortly.");
      return this.getAvailableRadiosList();
    }
    const run = async (): Promise<RadioEntry[]> => {
      await this.ensureBleInit();
      this.statusText = "Scanning Bluetooth LE for Meshtastic radios...";
      this.appendLog("SCAN", `Starting ${(durationMs / 1000).toFixed(1)}s low-latency Bluetooth LE scan for Meshtastic radios...`);
      this.discoveredRadios.clear();
      this.bleScanRunning = true;
      this.emitChange();

      const nowSec = Math.floor(Date.now() / 1000);
      try {
        // Scan in LOW_LATENCY without a hardware services filter so weak roof nodes
        // whose SCAN_RSP packet dropped (or only advertised name/MAC) are not dropped by Android.
        await BleClient.requestLEScan(
          { allowDuplicates: true, scanMode: this.getLowLatencyScanMode() },
          (res) => {
            const addr = String(res?.device?.deviceId || "").trim().toUpperCase();
            if (!addr) return;
            const rawName = String(res.localName || res.device?.name || "").trim();
            const advUuids = [...(res.uuids || []), ...(res.device?.uuids || [])];
            const srvKeys = res.serviceData ? Object.keys(res.serviceData) : [];
            if (!this.isMeshtasticBleCandidate(addr, rawName, advUuids, srvKeys)) {
              return;
            }
            const saved = this.savedRadios.get(addr);
            const prev = this.discoveredRadios.get(addr);
            const isFirstSight = !prev;
            const bestName =
              (rawName && rawName.toUpperCase() !== addr ? rawName : "") ||
              (prev?.name && !prev.name.startsWith("Meshtastic_") ? prev.name : "") ||
              (saved?.name && saved.name !== addr ? saved.name : "") ||
              `Meshtastic_${addr.slice(-5).replace(":", "")}`;
            const bestRssi =
              typeof res.rssi === "number" && res.rssi < 0 && res.rssi > -125
                ? prev?.rssi !== undefined
                  ? Math.max(prev.rssi, res.rssi)
                  : res.rssi
                : prev?.rssi;
            const entry: RadioEntry = {
              address: addr,
              name: bestName,
              type: "ble",
              ...(typeof bestRssi === "number" ? { rssi: bestRssi } : {}),
              state: this.activeAddr === addr && this.connected ? "connected" : "available",
              packets: this.activeAddr === addr ? this.packetCount : 0,
              cached: Boolean(saved?.cached),
              cachedNodes: saved?.cachedNodes || 0,
              cachedMessages: saved?.cachedMessages || 0,
              seen_ts: nowSec,
              live_now: true,
              os_connected: Boolean(prev?.os_connected),
              bonded: Boolean(prev?.bonded || saved?.bonded),
            };
            this.discoveredRadios.set(addr, entry);
            if (isFirstSight) {
              this.emitChange();
            }
          }
        );

        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(tmr);
            this.cancelScanWait = null;
            resolve();
          };
          const tmr = setTimeout(finish, durationMs);
          this.cancelScanWait = finish;
        });
      } finally {
        this.cancelScanWait = null;
        this.bleScanRunning = false;
        try {
          await BleClient.stopLEScan();
        } catch {
          /* ignore */
        }
      }

    // Surface Meshtastic radios currently held connected at the Android GATT layer
    // (Android ignores the services filter on getConnectedDevices, so filter strictly in JS!).
    if (typeof BleClient.getConnectedDevices === "function") {
      try {
        const connectedDevs = (await BleClient.getConnectedDevices([MESH_SERVICE_UUID])) || [];
        for (const dev of connectedDevs) {
          const addr = String(dev?.deviceId || "").trim().toUpperCase();
          if (!addr) continue;
          const devName = String(dev?.name || "").trim();
          if (!this.isMeshtasticBleCandidate(addr, devName, dev?.uuids, null)) {
            continue;
          }
          const saved = this.savedRadios.get(addr);
          const prev = this.discoveredRadios.get(addr);
          const bestName =
            (devName && devName.toUpperCase() !== addr ? devName : "") ||
            (prev?.name && !prev.name.startsWith("Meshtastic_") ? prev.name : "") ||
            (saved?.name && saved.name !== addr ? saved.name : "") ||
            `Meshtastic_${addr.slice(-5).replace(":", "")}`;
          this.discoveredRadios.set(addr, {
            address: addr,
            name: bestName,
            type: "ble",
            ...(typeof prev?.rssi === "number" ? { rssi: prev.rssi } : {}),
            state: this.activeAddr === addr && this.connected ? "connected" : "available",
            packets: this.activeAddr === addr ? this.packetCount : 0,
            cached: Boolean(saved?.cached),
            cachedNodes: saved?.cachedNodes || 0,
            cachedMessages: saved?.cachedMessages || 0,
            seen_ts: nowSec,
            live_now: true,
            os_connected: true,
            bonded: Boolean(prev?.bonded),
          });
        }
      } catch {
        /* ignore getConnectedDevices errors */
      }
    }

    // Check bonded Bluetooth devices strictly filtered to saved MACs or Meshtastic names.
    // Bonded devices not heard on-air and not OS-connected remain marked offline (live_now: false).
    if (typeof BleClient.getBondedDevices === "function") {
      try {
        const bondedDevs = (await BleClient.getBondedDevices()) || [];
        for (const dev of bondedDevs) {
          const addr = String(dev?.deviceId || "").trim().toUpperCase();
          if (!addr) continue;
          const devName = String(dev?.name || "").trim();
          if (!this.isMeshtasticBleCandidate(addr, devName, dev?.uuids, null)) {
            continue;
          }
          const saved = this.savedRadios.get(addr);
          const prev = this.discoveredRadios.get(addr);
          if (saved && devName && devName.toUpperCase() !== addr && (saved.name === addr || saved.name.startsWith("Meshtastic_"))) {
            saved.name = devName;
          }
          if (prev) {
            prev.bonded = true;
            if (devName && devName.toUpperCase() !== addr && prev.name.startsWith("Meshtastic_")) {
              prev.name = devName;
            }
          } else {
            const bestName =
              (devName && devName.toUpperCase() !== addr ? devName : "") ||
              (saved?.name && saved.name !== addr ? saved.name : "") ||
              `Meshtastic_${addr.slice(-5).replace(":", "")}`;
            this.discoveredRadios.set(addr, {
              address: addr,
              name: bestName,
              type: "ble",
              state: this.activeAddr === addr && this.connected ? "connected" : "offline",
              packets: this.activeAddr === addr ? this.packetCount : 0,
              cached: Boolean(saved?.cached),
              cachedNodes: saved?.cachedNodes || 0,
              cachedMessages: saved?.cachedMessages || 0,
              seen_ts: saved?.seen_ts || 0,
              live_now: this.activeAddr === addr && this.connected,
              os_connected: false,
              bonded: true,
            });
          }
        }
      } catch {
        /* ignore getBondedDevices errors */
      }
    }

    let liveCount = 0;
    for (const r of this.discoveredRadios.values()) {
      if (r.live_now || r.os_connected || (this.activeAddr === r.address && this.connected)) {
        liveCount += 1;
      }
    }
    this.statusText = this.connected
      ? `Connected to ${this.activeName}`
      : `Found ${liveCount} live BLE radio(s)`;
    this.emitChange();
    return this.getAvailableRadiosList();
    };
    this.activeScanPromise = run().finally(() => {
      this.activeScanPromise = null;
    });
    return this.activeScanPromise;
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
    this.sessionPasskey = null;
    this.cannedMessagesText = "";
    this.deviceMetadata = null;
  }

  private isActiveRadioSelfMessage(
    raw: unknown,
    localId: string,
    localNum: number,
    activeAddr = this.activeAddr
  ): boolean {
    if (!raw || typeof raw !== "object") return false;
    const r = raw as Record<string, unknown>;
    const normLocId = normalizeNodeIdStr(localId);
    const normActive = activeAddr ? activeAddr.trim().toUpperCase() : "";
    const viaAddr = typeof r.viaAddr === "string" ? r.viaAddr.trim().toUpperCase() : "";
    const viaId = typeof r.viaRadioId === "string" ? normalizeNodeIdStr(r.viaRadioId) : "";
    const fromStr = String(r.from ?? "").trim().toLowerCase();
    const normFromId = normalizeNodeIdStr(fromStr);
    if (viaId && normLocId && viaId !== normLocId && normFromId !== normLocId) {
      return false;
    }
    if (viaAddr && normActive && viaAddr !== normActive && (!normLocId || normFromId !== normLocId)) {
      if (fromStr === "me" || Boolean(r.outgoing)) return false;
    }
    if (fromStr === "me") {
      return true;
    }
    return isSelfMessage(raw, localId, localNum);
  }

  private getScopedChatsForAddr(addr: string): ChatMessage[] {
    const norm = addr.trim().toUpperCase();
    if (!norm) return this.chatMessages.slice(-300);
    return this.chatMessages
      .filter((m) => !m.viaAddr || m.viaAddr.trim().toUpperCase() === norm)
      .slice(-300);
  }

  private async persistCombinedChatsImmediate(): Promise<void> {
    try {
      await this.setPrefIfChanged(
        "mm_combined_chats_v1",
        JSON.stringify(this.chatMessages.slice(-500))
      );
    } catch {
      /* ignore */
    }
  }

  private async mergeSavedRadioChats(extraChats: unknown[] = []): Promise<number> {
    const collected: unknown[] = [...this.chatMessages, ...extraChats];
    try {
      const combRaw = await Preferences.get({ key: "mm_combined_chats_v1" });
      if (combRaw.value) {
        const parsed = JSON.parse(combRaw.value);
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.chats) ? parsed.chats : [];
        for (const item of arr) {
          collected.push(item);
        }
      }
    } catch {
      /* ignore corrupt mm_combined_chats_v1 */
    }
    const addrsToCheck = new Set<string>();
    if (this.activeAddr) addrsToCheck.add(this.activeAddr.trim().toUpperCase());
    for (const r of this.savedRadios.values()) {
      if (r?.address) addrsToCheck.add(String(r.address).trim().toUpperCase());
    }
    for (const addr of addrsToCheck) {
      if (!addr) continue;
      const sk = this.scopeKey(addr);
      let radioNodeId = "";
      try {
        const nRaw = await Preferences.get({ key: `mm_nodes_${sk}` });
        if (nRaw.value) {
          const pn = JSON.parse(nRaw.value);
          if (pn && typeof pn.myNodeNum === "number" && pn.myNodeNum > 0) {
            radioNodeId = numToNodeId(pn.myNodeNum).toLowerCase();
          }
        }
      } catch {
        /* ignore corrupt mm_nodes_ */
      }
      const savedEntry = this.savedRadios.get(addr);
      const radioName = savedEntry?.name || (addr === this.activeAddr ? this.activeName : "") || addr;
      try {
        const cRaw = await Preferences.get({ key: `mm_chats_${sk}` });
        if (cRaw.value) {
          const parsedChats = JSON.parse(cRaw.value);
          if (Array.isArray(parsedChats)) {
            for (const item of parsedChats) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              collected.push({
                ...rec,
                ...(rec.viaAddr ? {} : { viaAddr: addr }),
                ...(!rec.viaRadioId && radioNodeId ? { viaRadioId: radioNodeId } : {}),
                ...(!rec.viaRadioName && radioName ? { viaRadioName: radioName } : {}),
              });
            }
          }
        }
      } catch {
        /* ignore corrupt mm_chats_ */
      }
    }
    try {
      const bRaw = await Preferences.get({ key: "mm_chats_last_v1" });
      if (bRaw.value) {
        const bParsed = JSON.parse(bRaw.value);
        if (bParsed && Array.isArray(bParsed.chats)) {
          const bAddr = typeof bParsed.addr === "string" ? bParsed.addr.trim().toUpperCase() : "";
          for (const item of bParsed.chats) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            collected.push({
              ...rec,
              ...(!rec.viaAddr && bAddr ? { viaAddr: bAddr } : {}),
            });
          }
        }
      }
    } catch {
      /* ignore */
    }
    const prevCount = this.chatMessages.length;
    const prevSig = this.chatMessages
      .map((m) => `${m.id}:${m.from}:${m.outgoing ? 1 : 0}:${m.threadKey}:${m.viaAddr || ""}`)
      .join("|");
    this.chatMessages = this.normalizeAndDedupeChats(collected, this.myNodeNum);
    const nextSig = this.chatMessages
      .map((m) => `${m.id}:${m.from}:${m.outgoing ? 1 : 0}:${m.threadKey}:${m.viaAddr || ""}`)
      .join("|");
    if (prevSig !== nextSig) {
      this.chatRevision += 1;
    }
    const myId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
    for (const m of this.chatMessages) {
      if (this.isActiveRadioSelfMessage(m, myId, this.myNodeNum)) {
        this.recordSentPacketId(m.id);
      }
    }
    if (this.chatMessages.length > 0 && prevSig !== nextSig) {
      await this.persistCombinedChatsImmediate();
    }
    return Math.max(0, this.chatMessages.length - prevCount);
  }

  private normalizeChatMessage(raw: unknown, myNumOverride?: number): ChatMessage | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const text = String(r.text ?? "").trim();
    if (!text) return null;
    const myNum = (myNumOverride ?? this.myNodeNum ?? 0) >>> 0;
    const myId = myNum > 0 ? numToNodeId(myNum).toLowerCase() : "";
    const activeAddrNorm = this.activeAddr ? this.activeAddr.trim().toUpperCase() : "";

    const rawViaAddr = String(r.viaAddr ?? "").trim().toUpperCase();
    const viaAddr = rawViaAddr || undefined;
    const rawViaId = normalizeNodeIdStr(r.viaRadioId);
    const viaRadioId = rawViaId || undefined;
    const rawViaName = String(r.viaRadioName ?? "").trim();
    const viaRadioName = rawViaName || undefined;

    let fromStr = String(r.from ?? "").trim().toLowerCase();
    if (fromStr === "me") {
      if (viaRadioId) {
        fromStr = viaRadioId;
      } else if (myId && (!viaAddr || !activeAddrNorm || viaAddr === activeAddrNorm)) {
        fromStr = myId;
      }
    }
    const fromNum = nodeIdToNum(fromStr) ?? 0;
    const rawTo = String(r.to ?? "^all").trim().toLowerCase();
    const toIsBroadcast =
      !rawTo || rawTo === "^all" || rawTo === "all" || rawTo === "!ffffffff" || rawTo === "!00000000";
    const toNorm = toIsBroadcast
      ? "^all"
      : nodeIdToNum(rawTo)
      ? numToNodeId(nodeIdToNum(rawTo)!).toLowerCase()
      : rawTo;
    const channel = Math.max(0, Number(r.channel ?? r.ch ?? 0) || 0);

    const explicitOtherRadio = Boolean(
      (viaRadioId && myId && viaRadioId !== myId) ||
        (viaAddr && activeAddrNorm && viaAddr !== activeAddrNorm && !viaRadioId)
    );

    let outgoing = false;
    let threadKey = `ch:${channel}`;
    if (toIsBroadcast) {
      threadKey = `ch:${channel}`;
      if (myNum > 0 && (fromNum === myNum || (fromStr === "me" && !explicitOtherRadio))) {
        outgoing = true;
      } else if (viaRadioId && fromStr === viaRadioId) {
        outgoing = true;
      } else {
        outgoing = Boolean(r.outgoing);
      }
    } else if (explicitOtherRadio) {
      if (myId && (fromStr === myId || toNorm === myId)) {
        // Direct DM involving our currently active radio: re-orient relative to active radio
        outgoing = fromNum === myNum || fromStr === "me";
        const peerId = outgoing ? toNorm : fromStr || toNorm;
        threadKey = `dm:${peerId}`;
      } else {
        // 3rd-party DM seen/sent via another owned radio: preserve its owner/peer thread
        const ownerId = viaRadioId || "";
        const ownerNum = ownerId ? nodeIdToNum(ownerId) ?? 0 : 0;
        if (ownerNum > 0 && fromNum > 0) {
          outgoing = fromNum === ownerNum;
          const peerId = outgoing ? toNorm : fromStr || toNorm;
          threadKey = `dm:${peerId}`;
        } else {
          outgoing = Boolean(r.outgoing);
          const existingTk = typeof r.threadKey === "string" ? r.threadKey.trim().toLowerCase() : "";
          const peerId = outgoing ? toNorm : fromStr || toNorm;
          threadKey = existingTk.startsWith("dm:") ? existingTk : `dm:${peerId}`;
        }
      }
    } else {
      outgoing = myNum > 0 ? fromNum === myNum || fromStr === "me" : Boolean(r.outgoing);
      const peerId = outgoing ? toNorm : fromStr || toNorm;
      threadKey = `dm:${peerId}`;
    }

    const replyRaw = Number(r.replyId ?? r.reply_id ?? 0);
    const replyId = Number.isFinite(replyRaw) && replyRaw > 0 ? (replyRaw >>> 0) : undefined;
    const tsRaw = Number(r.ts ?? 0);
    const ts = clampMeshTs(tsRaw > 0 ? tsRaw : undefined, Math.floor(Date.now() / 1000));
    const idRaw = Number(r.id ?? 0);
    const id = Number.isFinite(idRaw) && idRaw > 0 ? (idRaw >>> 0) : (((Math.random() * 0x7fffffff) | 0) + 1000);
    const deliv = r.delivery;
    const delivery: ChatMessage["delivery"] =
      deliv === "sending" || deliv === "sent" || deliv === "mesh_ack" || deliv === "ack" || deliv === "nak"
        ? deliv
        : outgoing
        ? "ack"
        : undefined;
    const ackErrRaw = Number(r.ackErr);
    const ackErr = Number.isFinite(ackErrRaw) && ackErrRaw > 0 ? Math.trunc(ackErrRaw) : undefined;

    return {
      id,
      from: fromStr || (outgoing && myId ? myId : "me"),
      fromName: String(r.fromName ?? r.sender_name ?? fromStr ?? "Node"),
      fromShort: String(r.fromShort ?? (fromStr ? fromStr.slice(-4) : "Node")),
      to: toNorm,
      channel,
      threadKey,
      text,
      ts,
      ...(replyId ? { replyId } : {}),
      ...(viaAddr ? { viaAddr } : {}),
      ...(viaRadioId ? { viaRadioId } : {}),
      ...(viaRadioName ? { viaRadioName } : {}),
      ...(outgoing ? { outgoing: true } : { outgoing: false }),
      ...(delivery ? { delivery } : {}),
      ...(ackErr !== undefined ? { ackErr } : {}),
    };
  }

  private normalizeAndDedupeChats(list: unknown[], myNumOverride?: number): ChatMessage[] {
    const out: ChatMessage[] = [];
    const activeAddrNorm = this.activeAddr ? this.activeAddr.trim().toUpperCase() : "";
    for (const item of list) {
      const m = this.normalizeChatMessage(item, myNumOverride);
      if (!m) continue;
      const dupIdx = out.findIndex(
        (x) =>
          (x.id === m.id && x.from === m.from) ||
          (x.from === m.from &&
            x.to === m.to &&
            x.channel === m.channel &&
            x.text === m.text &&
            Math.abs((x.ts || 0) - (m.ts || 0)) <= 5)
      );
      if (dupIdx >= 0) {
        const prev = out[dupIdx];
        const prevActive = Boolean(activeAddrNorm && prev.viaAddr === activeAddrNorm);
        const mActive = Boolean(activeAddrNorm && m.viaAddr === activeAddrNorm);
        const preferM = mActive && !prevActive;
        const prevNiceName = Boolean(prev.fromName && !prev.fromName.startsWith("!") && prev.fromName !== "Node");
        const mNiceName = Boolean(m.fromName && !m.fromName.startsWith("!") && m.fromName !== "Node");
        const base = preferM ? m : prev;
        const secondary = preferM ? prev : m;
        out[dupIdx] = {
          ...secondary,
          ...base,
          fromName:
            mNiceName && !prevNiceName
              ? m.fromName
              : prevNiceName && !mNiceName
              ? prev.fromName
              : base.fromName,
          fromShort:
            mNiceName && !prevNiceName
              ? m.fromShort
              : prevNiceName && !mNiceName
              ? prev.fromShort
              : base.fromShort,
          replyId: base.replyId || secondary.replyId,
          viaAddr: base.viaAddr || secondary.viaAddr,
          viaRadioId: base.viaRadioId || secondary.viaRadioId,
          viaRadioName: base.viaRadioName || secondary.viaRadioName,
          delivery: (() => {
            const rank = (d?: ChatMessage["delivery"]): number =>
              d === "ack" ? 4 : d === "mesh_ack" ? 3 : d === "nak" ? 2 : d === "sent" ? 1 : 0;
            const rp = rank(prev.delivery);
            const rm = rank(m.delivery);
            if (rm > rp) return m.delivery;
            if (rp > rm) return prev.delivery;
            return base.delivery || secondary.delivery;
          })(),
        };
      } else {
        out.push(m);
      }
    }
    out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    if (out.length > 500) {
      out.splice(0, out.length - 500);
    }
    return out;
  }

  public reconcileChatsWithMyNodeNum(): boolean {
    if (this.chatMessages.length === 0) return false;
    const myId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
    const activeAddrNorm = this.activeAddr ? this.activeAddr.trim().toUpperCase() : "";
    if (myId && activeAddrNorm) {
      for (const m of this.chatMessages) {
        if (m.viaAddr === activeAddrNorm && !m.viaRadioId) {
          m.viaRadioId = myId;
        }
      }
    }
    const beforeSig = this.chatMessages
      .map((m) => `${m.id}:${m.from}:${m.outgoing ? 1 : 0}:${m.threadKey}:${m.viaRadioId || ""}`)
      .join("|");
    this.chatMessages = this.normalizeAndDedupeChats(this.chatMessages, this.myNodeNum);
    const afterSig = this.chatMessages
      .map((m) => `${m.id}:${m.from}:${m.outgoing ? 1 : 0}:${m.threadKey}:${m.viaRadioId || ""}`)
      .join("|");
    const changed = beforeSig !== afterSig;
    for (const m of this.chatMessages) {
      if (this.isActiveRadioSelfMessage(m, myId, this.myNodeNum)) {
        this.recordSentPacketId(m.id);
      }
    }
    if (changed) {
      this.chatRevision += 1;
      void this.persistChatsOnlyImmediate();
    }
    return changed;
  }

  private async persistChatsOnlyImmediate(): Promise<void> {
    if (!this.activeAddr) {
      await this.persistCombinedChatsImmediate();
      return;
    }
    this.sortAndTrimChatMessages();
    const sk = this.scopeKey(this.activeAddr);
    const scopedSlice = this.getScopedChatsForAddr(this.activeAddr);
    await this.persistCombinedChatsImmediate();
    try {
      await this.setPrefIfChanged(
        "mm_chats_last_v1",
        JSON.stringify({ addr: this.activeAddr, chats: scopedSlice })
      );
    } catch {
      /* ignore */
    }
    try {
      await this.setPrefIfChanged(`mm_chats_${sk}`, JSON.stringify(scopedSlice));
    } catch {
      /* ignore */
    }
    const existingSaved = this.savedRadios.get(this.activeAddr);
    if (existingSaved) {
      existingSaved.cachedMessages = scopedSlice.length;
      existingSaved.cached = existingSaved.cached || scopedSlice.length > 0;
      existingSaved.seen_ts = Math.floor(Date.now() / 1000);
      try {
        await this.setPrefIfChanged("mm_saved_radios_v1", JSON.stringify(Array.from(this.savedRadios.values())));
      } catch {
        /* ignore */
      }
    }
  }

  private async bumpSwitchEpoch(nextAddr: string): Promise<void> {
    if (this.activeAddr && this.activeAddr !== nextAddr) {
      const prevAddr = this.activeAddr;
      const prevId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
      const prevName = this.activeName || prevAddr;
      for (const m of this.chatMessages) {
        if (!m.viaAddr) m.viaAddr = prevAddr;
        if (m.viaAddr === prevAddr && !m.viaRadioId && prevId) m.viaRadioId = prevId;
        if (m.viaAddr === prevAddr && !m.viaRadioName && prevName) m.viaRadioName = prevName;
      }
      await this.persistCurrentRadioCache();
    }
    this.switchEpoch += 1;
    await Preferences.set({ key: "mm_switch_epoch_v1", value: String(this.switchEpoch) });
    // Isolate per-radio state cleanly (Guardrail #4) while preserving combined chat logs
    this.nodes.clear();
    this.channels.clear();
    this.clearRawCfg();
    this.tcpRelayClients.clear();
    void MeshMapsSweep.resetTcpClients().catch(() => {});
    this.activeTraces = {};
    this.sentPacketIds.clear();
    this.neighborLinks = [];
    this.surveyObservations = [];
    this.surveyTrack = [];
    this.powerHistoryByNode.clear();
    this.lastPowerMetricsTs.clear();
    this.lastDmExtByNum.clear();
    this.lastTcpTeeByKey.clear();
    this.sfServers.clear();
    this.lastSfReplyInfo = null;
    this.myNodeNum = 0;
    this.packetCount = 0;
    this.currentProbe = null;
    if (this.chatMessages.length > 0) {
      this.chatMessages = this.normalizeAndDedupeChats(this.chatMessages, 0);
      this.chatRevision += 1;
    }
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
    } catch {
      /* ignore corrupt mm_nodes_ */
    }
    const myIdForAddr = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
    const normAddr = addr.trim().toUpperCase();
    const radioName = this.savedRadios.get(normAddr)?.name || this.activeName || normAddr;
    const activeChats: unknown[] = [];
    try {
      const cRaw = await Preferences.get({ key: `mm_chats_${sk}` });
      if (cRaw.value) {
        const parsedChats = JSON.parse(cRaw.value);
        if (Array.isArray(parsedChats)) {
          for (const item of parsedChats) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            activeChats.push({
              ...rec,
              ...(rec.viaAddr ? {} : { viaAddr: normAddr }),
              ...(!rec.viaRadioId && myIdForAddr ? { viaRadioId: myIdForAddr } : {}),
              ...(!rec.viaRadioName && radioName ? { viaRadioName: radioName } : {}),
            });
          }
        }
      }
    } catch {
      /* ignore corrupt mm_chats_ */
    }
    if (activeChats.length === 0) {
      try {
        const bRaw = await Preferences.get({ key: "mm_chats_last_v1" });
        if (bRaw.value) {
          const bParsed = JSON.parse(bRaw.value);
          if (
            bParsed &&
            Array.isArray(bParsed.chats) &&
            (!bParsed.addr || String(bParsed.addr).trim().toUpperCase() === normAddr)
          ) {
            for (const item of bParsed.chats) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              activeChats.push({
                ...rec,
                ...(rec.viaAddr ? {} : { viaAddr: normAddr }),
                ...(!rec.viaRadioId && myIdForAddr ? { viaRadioId: myIdForAddr } : {}),
                ...(!rec.viaRadioName && radioName ? { viaRadioName: radioName } : {}),
              });
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    await this.mergeSavedRadioChats(activeChats);
    try {
      const tRaw = await Preferences.get({ key: `mm_traces_${sk}` });
      if (tRaw.value) {
        this.activeTraces = JSON.parse(tRaw.value) || {};
      }
    } catch {
      /* ignore corrupt mm_traces_ */
    }
    try {
      const svRaw = await Preferences.get({ key: `mm_survey_${sk}` });
      if (svRaw.value) {
        const parsedSv = JSON.parse(svRaw.value) || {};
        this.surveyObservations = Array.isArray(parsedSv.obs) ? parsedSv.obs : [];
        this.surveyTrack = Array.isArray(parsedSv.track) ? parsedSv.track : [];
      }
    } catch {
      /* ignore corrupt mm_survey_ */
    }
    try {
      const pwRaw = await Preferences.get({ key: `mm_power_${sk}` });
      if (pwRaw.value) {
        const parsedPw = JSON.parse(pwRaw.value) || {};
        this.powerHistoryByNode.clear();
        for (const [nid, arr] of Object.entries(parsedPw)) {
          if (Array.isArray(arr)) {
            const clean = this.sanitizePowerSamples(arr as PowerSample[]);
            if (clean.length > 0) {
              this.powerHistoryByNode.set(nid.toLowerCase(), clean);
            }
          }
        }
      }
    } catch {
      /* ignore corrupt mm_power_ */
    }
    try {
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
      /* ignore corrupt mm_rawcfg_ */
    }
    this.reconcileChatsWithMyNodeNum();
    const myId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
    for (const m of this.chatMessages) {
      if (this.isActiveRadioSelfMessage(m, myId, this.myNodeNum)) {
        this.recordSentPacketId(m.id);
      }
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
    const chatSlice = this.getScopedChatsForAddr(this.activeAddr);
    await this.persistCombinedChatsImmediate();
    try {
      await this.setPrefIfChanged(
        "mm_chats_last_v1",
        JSON.stringify({ addr: this.activeAddr, chats: chatSlice })
      );
    } catch {
      /* ignore */
    }
    try {
      await this.setPrefIfChanged(`mm_chats_${sk}`, JSON.stringify(chatSlice));
    } catch {
      /* ignore quota warnings */
    }
    const nodeArr = Array.from(this.nodes.values());
    try {
      await this.setPrefIfChanged(`mm_nodes_${sk}`, JSON.stringify({ myNodeNum: this.myNodeNum, nodes: nodeArr }));
    } catch {
      /* ignore */
    }
    try {
      await this.setPrefIfChanged(`mm_traces_${sk}`, JSON.stringify(this.activeTraces));
    } catch {
      /* ignore */
    }
    try {
      await this.setPrefIfChanged(
        `mm_survey_${sk}`,
        JSON.stringify({
          obs: this.surveyObservations.slice(-1200),
          track: this.surveyTrack.slice(-1000),
        })
      );
    } catch {
      /* ignore */
    }
    try {
      const pwObj: Record<string, PowerSample[]> = {};
      for (const [nid, samples] of this.powerHistoryByNode.entries()) {
        if (samples.length > 0) {
          pwObj[nid] = samples.slice(-72);
        }
      }
      await this.setPrefIfChanged(`mm_power_${sk}`, JSON.stringify(pwObj));
    } catch {
      /* ignore */
    }
    try {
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
    } catch {
      /* ignore */
    }
    try {
      await this.setPrefIfChanged(
        "mm_trace_history_v1",
        JSON.stringify({
          traces: this.traceHistory.slice(-1500),
          sweeps: this.sweepHistory.slice(-200),
        })
      );
    } catch {
      /* ignore */
    }
    try {
      if (this.knownCoordsById.size > 0) {
        const kcOut: Record<string, { lat: number; lon: number; alt: number; ts: number }> = {};
        for (const [nid, rec] of this.knownCoordsById.entries()) {
          kcOut[nid] = rec;
        }
        await this.setPrefIfChanged("mm_known_coords_v1", JSON.stringify(kcOut));
      }
    } catch {
      /* ignore */
    }
    try {
      const existingSaved = this.savedRadios.get(this.activeAddr);
      const entry: RadioEntry = {
        address: this.activeAddr,
        name: this.activeName || this.activeAddr,
        type: this.activeType || "ble",
        state: this.connected ? "connected" : "disconnected",
        packets: this.packetCount,
        cached: nodeArr.length > 0 || chatSlice.length > 0 || this.rawCfg.configs.size > 0,
        cachedNodes: nodeArr.length,
        cachedMessages: chatSlice.length,
        seen_ts: Math.floor(Date.now() / 1000),
        ...((this.activeType || "ble") === "ble" && (this.connected || existingSaved?.bonded) ? { bonded: true } : {}),
      };
      this.savedRadios.set(this.activeAddr, entry);
      await this.setPrefIfChanged("mm_saved_radios_v1", JSON.stringify(Array.from(this.savedRadios.values())));
    } catch {
      /* ignore */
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
      await Preferences.remove({ key: k }).catch(() => {});
    }
    try {
      const selRaw = await Preferences.get({ key: "mm_last_selected_radio_v1" });
      if (selRaw.value) {
        const parsedSel = JSON.parse(selRaw.value);
        if (parsedSel?.address && String(parsedSel.address).trim().toUpperCase() === norm) {
          this.lastPersistedByKey.delete("mm_last_selected_radio_v1");
          await Preferences.remove({ key: "mm_last_selected_radio_v1" }).catch(() => {});
        }
      }
    } catch {
      /* ignore */
    }
    try {
      const lastChatRaw = await Preferences.get({ key: "mm_chats_last_v1" });
      if (lastChatRaw.value) {
        const parsedLc = JSON.parse(lastChatRaw.value);
        if (parsedLc?.addr && String(parsedLc.addr).trim().toUpperCase() === norm) {
          this.lastPersistedByKey.delete("mm_chats_last_v1");
          await Preferences.remove({ key: "mm_chats_last_v1" }).catch(() => {});
        } else if (parsedLc && Array.isArray(parsedLc.chats)) {
          const prunedChats = parsedLc.chats.filter((m: unknown) => {
            if (!m || typeof m !== "object") return false;
            const va = String((m as Record<string, unknown>).viaAddr ?? "").trim().toUpperCase();
            return va ? va !== norm : true;
          });
          if (prunedChats.length !== parsedLc.chats.length) {
            await this.setPrefIfChanged(
              "mm_chats_last_v1",
              JSON.stringify({ addr: parsedLc.addr || "", chats: prunedChats })
            );
          }
        }
      }
    } catch {
      /* ignore */
    }
    this.clearGenByAddr.set(norm, (this.clearGenByAddr.get(norm) || 0) + 1);
    const existing = this.savedRadios.get(norm);
    if (existing) {
      existing.cached = false;
      existing.cachedNodes = 0;
      existing.cachedMessages = 0;
      await this.setPrefIfChanged("mm_saved_radios_v1", JSON.stringify(Array.from(this.savedRadios.values())));
    }
    const prevLen = this.chatMessages.length;
    this.chatMessages = this.chatMessages.filter((m) => {
      const va = m.viaAddr ? m.viaAddr.trim().toUpperCase() : "";
      if (va) return va !== norm;
      return this.activeAddr !== norm;
    });
    if (this.chatMessages.length !== prevLen) {
      this.chatRevision += 1;
    }
    await this.persistCombinedChatsImmediate();
    if (this.savedRadios.size > 0) {
      await this.mergeSavedRadioChats().catch(() => {});
    }
    if (this.activeAddr === norm) {
      this.nodes.clear();
      this.sentPacketIds.clear();
      this.activeTraces = {};
      this.surveyObservations = [];
      this.surveyTrack = [];
      this.powerHistoryByNode.clear();
      this.lastPowerMetricsTs.clear();
      this.lastDmExtByNum.clear();
      this.neighborLinks = [];
      this.clearRawCfg();
      this.tcpRelayClients.clear();
      void MeshMapsSweep.resetTcpClients().catch(() => {});
      this.emitChange();
    } else if (this.chatMessages.length !== prevLen) {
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

  private formatBleConnectError(rawMsg: string, wasBondedBefore: boolean): string {
    const raw = String(rawMsg || "").trim();
    if (/pairing request was cancelled|creating bond failed/i.test(raw)) {
      return !wasBondedBefore
        ? "Bluetooth pairing cancelled or PIN rejected — wake radio, tap Pair & Connect, and enter the 6-digit PIN (default 123456)."
        : "Bluetooth bond key mismatch — forget this radio in Android Bluetooth Settings, then tap Pair & Connect to re-pair.";
    }
    if (!wasBondedBefore && /setting notification timeout|bonding timeout/i.test(raw)) {
      return "Bluetooth PIN entry timed out (65s) — keep the radio awake, tap Pair & Connect, and enter the 6-digit PIN.";
    }
    if (wasBondedBefore && /writing descriptor failed|setting notification timeout|insufficient|encryption|auth/i.test(raw)) {
      return "Bluetooth bond key mismatch — if this node was reflashed or reset, forget it in Android Bluetooth Settings and reconnect.";
    }
    return raw;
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

    await this.stopActiveBleScanIfRunning();
    if (!isSameRadioHeal) {
      await this.disconnectCurrent(false);
    } else {
      this.sessionPasskey = null;
      await this.withGattLock(async () => {
        await BleClient.disconnect(norm).catch(() => {});
      });
    }
    const myGen = ++this.connGen;
    await this.ensureBleInit();
    if (this.connGen !== myGen) return;
    await this.stopActiveBleScanIfRunning();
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
    let connectAttempted = false;
    let notificationsStarted = false;
    let wasBondedBefore = true;
    let healingPostBond = false;
    try {
      const onBleDisconnect = () => {
        if (healingPostBond) return;
        if (this.connGen === myGen && this.activeAddr === norm) {
          if (!this.connected) return;
          this.handleDisconnect(`Connection lost to ${this.activeName}`);
        }
      };
      const doGattConnect = async () => {
        connectAttempted = true;
        await this.withGattLock(async () => {
          await BleClient.connect(norm, onBleDisconnect, { timeout: BLE_CONNECT_TIMEOUT_MS });
        });
      };
      try {
        await doGattConnect();
      } catch (firstErr) {
        if (this.connGen !== myGen) {
          await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
          return;
        }
        const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr || "");
        const isRetryableGatt =
          !firstMsg ||
          /(?:133|gatt|timeout|timed out|not found|disconnected|failed to connect|service discovery|discover|mtu|unreachable|status|address)/i.test(
            firstMsg
          );
        if (!isRetryableGatt) {
          throw firstErr;
        }
        this.appendLog(
          "BLE",
          `Initial GATT connect failed for ${norm} (${firstMsg || "GATT error"}); running brief scan-assisted retry...`
        );
        this.statusText = `Retrying BLE connect to ${this.activeName}...`;
        this.emitChange();
        await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
        await this.warmBleTargetWithBriefScan(norm, this.retryScanWarmupMs, myGen);
        if (this.connGen !== myGen) return;
        await doGattConnect();
      }
      gattConnected = true;
      if (this.connGen !== myGen) {
        await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
        return;
      }

      const knownBonded = Boolean(this.discoveredRadios.get(norm)?.bonded || this.savedRadios.get(norm)?.bonded);
      wasBondedBefore =
        typeof BleClient.isBonded === "function"
          ? await BleClient.isBonded(norm).catch(() => knownBonded)
          : true;

      if (!wasBondedBefore) {
        this.beginSyncTracker(norm, this.activeName, "Pairing Bluetooth — Enter 6-digit PIN from radio (default 123456)...", 60);
        this.statusText = `Pairing with ${this.activeName} — enter 6-digit Bluetooth PIN...`;
        this.appendLog("BLE", `New unbonded radio ${this.activeName} (${norm}) — waiting up to 65s for Android PIN pairing...`);
        this.emitChange();
      }

      const needFullCfg = warmCount < 2 || this.rawCfg.configs.size < 4;
      const wantId = needFullCfg ? FULL_CONFIG_ID : NODELESS_CONFIG_ID;
      const expectedPkts = needFullCfg ? Math.max(60, warmCount + 34) : 32;

      const startBleHandshake = async (notifyTimeoutMs: number) => {
        await this.withGattLock(async () => {
          await BleClient.requestConnectionPriority(norm, ConnectionPriority.CONNECTION_PRIORITY_HIGH).catch(() => {});
        });

        await this.withGattLock(async () => {
          await BleClient.startNotifications(
            norm,
            MESH_SERVICE_UUID,
            FROMNUM_UUID,
            () => {
              if (this.connGen === myGen) {
                void this.drainFromRadio();
              }
            },
            { timeout: notifyTimeoutMs }
          );
        });
        notificationsStarted = true;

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
      };

      try {
        await startBleHandshake(wasBondedBefore ? BLE_NOTIFY_TIMEOUT_MS : BLE_PAIRING_TIMEOUT_MS);
      } catch (handshakeErr) {
        if (!wasBondedBefore && this.connGen === myGen && typeof BleClient.isBonded === "function") {
          const bondedNow = await BleClient.isBonded(norm).catch(() => false);
          if (bondedNow) {
            this.appendLog("BLE", `Bluetooth bond established for ${this.activeName} (${norm}); completing GATT handshake...`);
            this.statusText = `Paired with ${this.activeName} — syncing NodeDB...`;
            this.beginSyncTracker(
              norm,
              this.activeName,
              "Paired! Downloading Radio Config & NodeDB...",
              Math.max(60, warmCount + 34)
            );
            this.emitChange();
            healingPostBond = true;
            try {
              notificationsStarted = false;
              gattConnected = false;
              await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
              if (this.postBondSettleMs > 0) {
                await new Promise<void>((r) => setTimeout(r, this.postBondSettleMs));
              }
              if (this.connGen !== myGen) return;
              await doGattConnect();
              gattConnected = true;
              if (this.connGen !== myGen) {
                await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
                return;
              }
              await startBleHandshake(BLE_NOTIFY_TIMEOUT_MS);
            } finally {
              healingPostBond = false;
            }
          } else {
            throw handshakeErr;
          }
        } else {
          throw handshakeErr;
        }
      }

      await this.drainFromRadio();
      if (this.connGen !== myGen) {
        await this.withGattLock(() => BleClient.disconnect(norm).catch(() => {}));
        return;
      }

      const discEntry = this.discoveredRadios.get(norm);
      if (discEntry) {
        discEntry.bonded = true;
      }
      const savedEntry = this.savedRadios.get(norm);
      if (savedEntry) {
        savedEntry.bonded = true;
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
      await this.setPrefIfChanged(
        "mm_last_selected_radio_v1",
        JSON.stringify({ address: norm, type: "ble", name: this.activeName })
      ).catch(() => {});

      // Keep Android Foreground Service active while connected so One UI never suspends BLE GATT!
      this.lastNotifSig = "";
      void this.syncForegroundBanner(true);

      this.ensureTickTimer();
      this.startHeartbeat();
      void this.drainFromRadio();
      // Drain queued FROMRADIO frames across follow-up BLE ticks so incoming chats/config never wait
      const expectedBleType: "ble" | "tcp" = "ble";
      for (const waitMs of [300, 1000, 2500]) {
        this.scheduleManagedTimeout(() => {
          if (this.connGen === myGen && this.connected && this.activeType === expectedBleType && this.activeAddr === norm) {
            void this.drainFromRadio();
          }
        }, waitMs);
      }
      if (!opts?.isReconnect) {
        this.notifyFramesRadioSwitched();
      }
      this.schedulePersist();
      this.emitChange();
      this.scheduleMissingStarredPositionQuery();
      this.scheduleAutoHistorySync(myGen);

      // If we used fast nodeless cache, refresh live lastHeard/hops in background 4s later
      if (!needFullCfg) {
        this.scheduleManagedTimeout(() => {
          if (this.connGen === myGen && this.connected && this.activeAddr === norm) {
            this.beginSyncTracker(norm, this.activeName, "Refreshing live NodeDB hops & lastHeard...", Math.max(30, this.nodes.size + 4));
            this.appendLog("CACHE", `Background NodeDB delta refresh started for ${this.activeName}`);
            this.emitChange();
            void this.sendRawToRadio(encodeToRadioWantConfig(BG_NODEDB_CONFIG_ID)).then(() => this.drainFromRadio());
          }
        }, 4000);
      }
    } catch (err) {
      if (gattConnected || connectAttempted) {
        await this.withGattLock(async () => {
          if (gattConnected && notificationsStarted) {
            await BleClient.stopNotifications(norm, MESH_SERVICE_UUID, FROMNUM_UUID).catch(() => {});
          }
          await BleClient.disconnect(norm).catch(() => {});
        });
      }
      if (this.connGen !== myGen) return;
      this.connecting = false;
      this.connected = false;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = this.formatBleConnectError(rawMsg, wasBondedBefore);
      this.finishSyncTracker(false, `Sync failed: ${msg}`);
      this.appendLog("ERR", `BLE connection failed (${norm}): ${rawMsg}${msg !== rawMsg ? ` — ${msg}` : ""}`);
      this.statusText = `BLE connection failed: ${msg}`;
      this.emitChange();
      if (isSameRadioHeal && !this.userDisconnected) {
        this.scheduleAutoReconnect();
      }
      throw msg !== rawMsg ? new Error(msg) : err;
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
      lowHost.startsWith("127.")
    ) {
      throw new Error("Cannot connect TCP client to localhost/loopback (including :4403 relay); enter a remote LAN or Hotspot Meshtastic IP");
    }
    const normHost = host.includes(":") ? `[${host.toUpperCase()}]` : host.toUpperCase();
    const norm = `${normHost}:${port}`;
    const isSameRadioHeal = Boolean((opts?.isReconnect || opts?.isReclaim) && this.activeAddr === norm);
    this.userDisconnected = false;
    this.cancelReconnectTimer();

    await this.stopActiveBleScanIfRunning();
    if (!isSameRadioHeal) {
      await this.disconnectCurrent(false);
    } else {
      this.sessionPasskey = null;
    }
    const myGen = ++this.connGen;
    await this.stopActiveBleScanIfRunning();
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
      await this.setPrefIfChanged(
        "mm_last_selected_radio_v1",
        JSON.stringify({ address: norm, type: "tcp", name: this.activeName })
      ).catch(() => {});

      this.lastNotifSig = "";
      void this.syncForegroundBanner(true);

      this.ensureTickTimer();
      this.startHeartbeat();
      void this.drainFromRadio();
      // Drain queued FROMRADIO frames across follow-up TCP ticks so incoming chats/config never wait
      for (const waitMs of [300, 1000, 2500]) {
        this.scheduleManagedTimeout(() => {
          if (this.connGen === myGen && this.connected && this.activeType === "tcp" && this.activeAddr === norm) {
            void this.drainFromRadio();
          }
        }, waitMs);
      }
      if (!opts?.isReconnect) {
        this.notifyFramesRadioSwitched();
      }
      this.schedulePersist();
      this.emitChange();
      this.scheduleMissingStarredPositionQuery();
      this.scheduleAutoHistorySync(myGen);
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
    this.scheduleManagedTimeout(() => {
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
        this.scheduleManagedTimeout(() => {
          if (!this.connected || this.currentProbe) return;
          const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
          const reqBytes = encodePositionRequestPacket(n.num, pktId, Math.min(5, Math.max(2, (n.hopsAway ?? 1) + 2)));
          void this.sendRawToRadio(reqBytes).catch(() => {});
        }, idx * 4500);
      });
    }, 6500);
  }

  public async disconnectCurrent(byUser = true): Promise<void> {
    this.connGen += 1;
    await this.stopActiveBleScanIfRunning();
    if (byUser) {
      this.userDisconnected = true;
      this.cancelReconnectTimer();
      this.stopTickTimer();
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      await Preferences.remove({ key: "mm_last_active_radio_v1" }).catch(() => {});
    }
    this.clearPendingTimers();
    this.stopHeartbeat();
    this.sessionPasskey = null;
    const prevAddr = this.activeAddr;
    const prevType = this.activeType;
    const wasConnectingOnly = this.connecting && !this.connected;
    this.connected = false;
    this.connecting = false;

    if (prevAddr) {
      await this.persistCurrentRadioCache();
      if (prevType === "ble") {
        if (wasConnectingOnly) {
          // Abort in-flight BleClient.connect() directly so we do not queue behind its 15s GATT lock
          await BleClient.disconnect(prevAddr).catch(() => {});
          await this.withGattLock(async () => {});
        } else {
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
        }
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
    this.clearPendingTimers();
    this.stopHeartbeat();
    this.sessionPasskey = null;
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
        await BleClient.write(
          addr,
          MESH_SERVICE_UUID,
          TORADIO_UUID,
          numbersToDataView(Array.from(protoBytes)),
          { timeout: BLE_WRITE_TIMEOUT_MS }
        );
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
        try {
          for (let iter = 0; iter < 2500; iter++) {
            if (!this.activeAddr || this.activeType !== "ble") break;
            if (iter > 0 && iter % 80 === 0) {
              await new Promise((r) => setTimeout(r, 0));
            }
            const addr = this.activeAddr;
            const dv = await this.withGattLock(() =>
              BleClient.read(addr, MESH_SERVICE_UUID, FROMRADIO_UUID, { timeout: BLE_READ_TIMEOUT_MS })
            );
            if (!dv || dv.byteLength === 0) break;
            const bytes = new Uint8Array(dataViewToNumbers(dv));
            this.handleFromRadioBytes(bytes);
          }
        } catch {
          /* read burst ended or radio busy */
          if (!this.activeAddr || this.activeType !== "ble") break;
        }
      } while (this.drainAgain && this.activeAddr && this.activeType === "ble");
    } finally {
      this.drainAgain = false;
      this.draining = false;
    }
  }

  public handleFromRadioBytes(bytes: Uint8Array): void {
    if (!bytes || bytes.byteLength === 0) return;
    this.packetCount += 1;
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Capture authentic hardware FromRadio frames for sync state & :4403 TCP App Relay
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
      if (fr.rebooted) {
        this.sessionPasskey = null;
      }
      if (fr.myNodeNum) {
        const hadMyNum = this.myNodeNum;
        this.myNodeNum = fr.myNodeNum;
        const existing = this.nodes.get(fr.myNodeNum);
        if (existing) {
          existing.isLocalActive = true;
          existing.hopsAway = 0;
          existing.lastHeard = nowSec;
        }
        // Reconcile cached chats with the newly learned local node number
        const chatsReconciled = (hadMyNum !== fr.myNodeNum) ? this.reconcileChatsWithMyNodeNum() : false;
        // If TCP/BLE delivered myNodeNum asynchronously after initial connect, notify TacChat immediately!
        if (hadMyNum !== fr.myNodeNum) {
          this.notifyFramesRadioSwitched();
          if (chatsReconciled) {
            this.emitChange();
          }
        }
      }

      if (fr.metadata) {
        this.deviceMetadata = fr.metadata;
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
        const prevBatt = prev?.battery ?? null;
        const prevVolt = prev?.voltage ?? null;
        const prevDmExt = this.lastDmExtByNum.get(ni.num) ?? Boolean(prev?.extPower);
        const battMetric = ni.deviceMetrics?.batteryLevel;
        const rawBatt = battMetric ?? prevBatt;
        const normBatt = typeof rawBatt === "number" ? Math.min(100, Math.max(0, rawBatt)) : null;
        const newVolt = ni.deviceMetrics?.voltage ?? prevVolt;
        let extPwr = prev?.extPower ?? false;
        let nextSolarV: number | null = prev?.solarV ?? null;
        if (battMetric !== undefined) {
          const dmExt = battMetric > 100;
          this.lastDmExtByNum.set(ni.num, dmExt);
          if (dmExt) {
            extPwr = true;
          } else {
            const niTs = clampMeshTs(ni.lastHeard, nowSec);
            const pmTsPrev = this.lastPowerMetricsTs.get(ni.num) || 0;
            const droppedPwr =
              prevDmExt ||
              (prevBatt !== null && normBatt !== null && normBatt < prevBatt) ||
              (prevVolt !== null && newVolt !== null && newVolt <= prevVolt - 0.015);
            if (pmTsPrev <= 0 || niTs - pmTsPrev > 900 || droppedPwr) {
              nextSolarV = null;
            }
            extPwr = typeof nextSolarV === "number" && nextSolarV >= 4.45;
          }
        }

        const updatedNode: MeshNodeRecord = {
          id,
          num: ni.num,
          name: longName,
          shortName,
          lat,
          lon,
          alt: ni.position?.altitude ?? prev?.alt ?? 0,
          satsInView: ni.position?.satsInView ?? prev?.satsInView ?? null,
          precisionBits:
            typeof ni.position?.precisionBits === "number" && ni.position.precisionBits > 0
              ? ni.position.precisionBits
              : (prev?.precisionBits ?? null),
          battery: normBatt,
          voltage: newVolt,
          chUtil: ni.deviceMetrics?.channelUtilization ?? prev?.chUtil ?? null,
          channelUtilization: ni.deviceMetrics?.channelUtilization ?? prev?.chUtil ?? null,
          airUtilTx: ni.deviceMetrics?.airUtilTx ?? prev?.airUtilTx ?? null,
          uptimeSeconds: ni.deviceMetrics?.uptimeSeconds ?? prev?.uptimeSeconds ?? null,
          currentMa: prev?.currentMa ?? null,
          solarV: nextSolarV,
          extPower: extPwr,
          isFavorite: ni.isFavorite ?? prev?.isFavorite ?? false,
          isIgnored: ni.isIgnored ?? prev?.isIgnored ?? false,
          isKeyManuallyVerified: ni.isKeyManuallyVerified ?? prev?.isKeyManuallyVerified,
          isLicensed: ni.user?.isLicensed ?? prev?.isLicensed,
          isUnmessagable: ni.user?.isUnmessagable ?? prev?.isUnmessagable,
          publicKey: ni.user?.publicKey || prev?.publicKey || undefined,
          environmentMetrics: prev?.environmentMetrics ?? null,
          snr: ni.snr ?? prev?.snr ?? null,
          rssi: prev?.rssi ?? null,
          lastHeard: isLocal ? nowSec : Math.max(ni.lastHeard || 0, prev?.lastHeard || 0),
          hopsAway: isLocal ? 0 : (ni.hopsAway ?? prev?.hopsAway ?? null),
          relayNode: prev?.relayNode,
          role: ni.user?.role || prev?.role || "CLIENT",
          hwModel:
            ni.user?.hwModel && ni.user.hwModel !== "Meshtastic"
              ? ni.user.hwModel
              : (prev?.hwModel ?? ni.user?.hwModel),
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
        if (this.rawCfg.configs.has(6)) {
          const loraRegion = decodeRadioConfigSnapshot({ loraBytes: this.rawCfg.configs.get(6) }).lora.region ?? 0;
          if (loraRegion === 0) {
            this.appendLog(
              "WARN",
              `LoRa Region is UNSET on ${this.activeName} — RF TX/RX is disabled until a region (e.g. US 902-928 MHz) is saved!`
            );
          }
        }
        this.statusText = `Connected to ${this.activeName} (${this.nodes.size} nodes)`;
        this.recomputeKings();
        this.schedulePersist();
        this.emitChange();
        this.scheduleForegroundBannerSync();
        if (this.activeType === "ble") {
          if (this.draining) this.drainAgain = true;
          const genSnap = this.connGen;
          const addrSnap = this.activeAddr;
          this.scheduleManagedTimeout(() => {
            if (this.connGen === genSnap && this.connected && this.activeType === "ble" && this.activeAddr === addrSnap) {
              void this.drainFromRadio();
            }
          }, 180);
        }
        this.scheduleAutoHistorySync(this.connGen);
      }

      if (fr.packet && fr.packet.from > 0) {
        this.ingestMeshPacket(fr.packet, nowSec);
      }

      // 2. Tee live packets (chats, ADMIN_APP config reads/ACKs, throttled node_info/telemetry) to :4403 TCP App Relay clients
      if (
        this.tcpRelayClients.size > 0 &&
        (rawInfo.variant === "packet" ||
          rawInfo.variant === "node_info" ||
          rawInfo.variant === "queue_status" ||
          rawInfo.variant === "client_notification" ||
          rawInfo.variant === "config" ||
          rawInfo.variant === "module_config" ||
          rawInfo.variant === "channel")
      ) {
        let allowTcpTee = true;
        const pnum = fr.packet?.portnum;
        if (rawInfo.variant === "packet") {
          if (pnum === PORTNUM.TRACEROUTE_APP && nowSec - this.lastTcpTraceTxSec > 60) {
            allowTcpTee = false;
          } else if (pnum === PORTNUM.NEIGHBORINFO_APP) {
            allowTcpTee = false;
          } else if (pnum === PORTNUM.TELEMETRY_APP || pnum === PORTNUM.POSITION_APP) {
            const k = `${pnum}:${fr.packet?.from || 0}`;
            const prevTee = this.lastTcpTeeByKey.get(k) || 0;
            if (fr.packet?.from !== this.myNodeNum && nowSec - prevTee < 45) {
              allowTcpTee = false;
            } else {
              this.lastTcpTeeByKey.set(k, nowSec);
            }
          }
        } else if (rawInfo.variant === "node_info" && rawInfo.nodeNum && rawInfo.nodeNum !== this.myNodeNum) {
          const k = `ni:${rawInfo.nodeNum}`;
          const prevTee = this.lastTcpTeeByKey.get(k) || 0;
          if (nowSec - prevTee < 45) {
            allowTcpTee = false;
          } else {
            this.lastTcpTeeByKey.set(k, nowSec);
          }
        }

        if (allowTcpTee) {
          const pktId = fr.packet?.id ? fr.packet.id >>> 0 : 0;
          const isChat = pnum === PORTNUM.TEXT_MESSAGE_APP;
          for (const [cid, cState] of this.tcpRelayClients.entries()) {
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
            void MeshMapsSweep.pushTcpFromRadio({
              cid,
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
      if (parsed > 0) return parsed;
    }
    return 0x4d4d0001;
  }

  private buildTcpConfigBurst(cid: string, wantCfgId: number): string[] {
    const rKey = this.getCurrentRadioKey();
    const prev = this.tcpRelayClients.get(cid);
    const sameRadio = Boolean(prev && prev.radioKey === rKey);
    const delivered = sameRadio ? new Set(prev!.deliveredChatIds) : new Set<number>();
    let seq = sameRadio ? prev!.seq : 0;

    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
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
    if (this.rawCfg.metadata) pushFrame(this.rawCfg.metadata);
    else {
      seq += 1;
      out.push(uint8ToBase64(encodeFromRadioMetadata(seq)));
    }

    // 3. Own NodeInfo first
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
    for (const cfgTag of Array.from(this.rawCfg.configs.keys()).filter((t) => t > 9).sort((a, b) => a - b)) {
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
    for (const modTag of Array.from(this.rawCfg.modules.keys()).filter((t) => t > 13).sort((a, b) => a - b)) {
      const rawM = this.rawCfg.modules.get(modTag);
      if (rawM) pushFrame(rawM);
    }
    if (this.rawCfg.deviceui) {
      pushFrame(this.rawCfg.deviceui);
    }

    // 5. All other NodeInfo entries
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

    // 6. config_complete_id matching requested want_config_id
    seq += 1;
    out.push(uint8ToBase64(encodeFromRadioConfigComplete(seq, wantCfgId >>> 0)));

    // 7. Replay cached chat history (deduplicated per client)
    const hadConfigDone = Boolean(sameRadio && prev!.configDone);
    for (const m of this.chatMessages.slice(-250)) {
      const pid = m.id >>> 0;
      if (!pid || delivered.has(pid)) continue;
      delivered.add(pid);
      const fromNum = nodeIdToNum(m.from) || (m.outgoing ? myNum : 0);
      if (hadConfigDone && (m.outgoing || fromNum === myNum)) {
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
            replyId: m.replyId,
          })
        )
      );
    }

    this.tcpRelayClients.set(cid, {
      radioKey: rKey,
      seq,
      configDone: true,
      deliveredChatIds: delivered,
      lastSeenMs: Date.now(),
    });
    this.pruneStaleTcpClients(cid);

    return out;
  }

  private async handleTcpToRadio(reqId: number, cid: string, rawBody: Uint8Array): Promise<void> {
    try {
      const existingClient = this.tcpRelayClients.get(cid);
      if (existingClient) {
        existingClient.lastSeenMs = Date.now();
      }
      this.pruneStaleTcpClients(cid);
      const tr = decodeToRadio(rawBody);

      // A. :4403 TCP client want_config_id handshake -> serve cached config + nodes + chats from RAM
      if (tr.wantConfigId !== undefined) {
        if (this.connecting && !this.myNodeNum) {
          for (let w = 0; w < 11 && this.connecting && !this.myNodeNum; w++) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        const framesBase64 = this.buildTcpConfigBurst(cid, tr.wantConfigId);
        this.appendLog("TCP-RELAY", `Served ${framesBase64.length} frames to ${cid} (want_config_id=${tr.wantConfigId})`);
        await MeshMapsSweep.ackTcpToRadio({
          reqId,
          cid,
          framesBase64,
        });
        if (this.connected && this.rawCfg.configs.size < 4) {
          void this.sendRawToRadio(encodeToRadioWantConfig(NODELESS_CONFIG_ID)).then(() => this.drainFromRadio());
        }
        return;
      }

      // B. :4403 TCP heartbeat -> reply with RAM-only QueueStatus (zero extra BLE airtime)
      if (tr.heartbeat) {
        const cState = this.tcpRelayClients.get(cid);
        const frames: string[] = [];
        if (cState && cState.configDone) {
          cState.seq += 1;
          frames.push(uint8ToBase64(encodeFromRadioQueueStatus(cState.seq)));
        }
        await MeshMapsSweep.ackTcpToRadio({
          reqId,
          cid,
          framesBase64: frames,
        });
        return;
      }

      if (tr.disconnect) {
        this.tcpRelayClients.delete(cid);
        await MeshMapsSweep.ackTcpToRadio({
          reqId,
          cid,
          framesBase64: [],
        });
        return;
      }

      await MeshMapsSweep.ackTcpToRadio({
        reqId,
        cid,
        framesBase64: [],
      });

      // C. Real outbound MeshPacket from :4403 client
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
            for (const st of this.tcpRelayClients.values()) {
              st.deliveredChatIds.add(pid);
            }
            if (!this.chatMessages.some((m) => m.id === pid)) {
              const replyId = tr.packet.replyId && tr.packet.replyId > 0 ? (tr.packet.replyId >>> 0) : undefined;
              const myIdStr = (me?.id || numToNodeId(myNum)).toLowerCase();
              this.recordSentPacketId(pid);
              this.chatMessages.push({
                id: pid,
                from: myIdStr,
                fromName: me?.name || this.activeName || "Me",
                fromShort: me?.shortName || "Me",
                to: isBcast ? "^all" : numToNodeId(destNum).toLowerCase(),
                channel: chIdx,
                threadKey: isBcast ? `ch:${chIdx}` : `dm:${numToNodeId(destNum).toLowerCase()}`,
                text: txt,
                ts: Math.floor(Date.now() / 1000),
                ...(replyId ? { replyId } : {}),
                ...(this.activeAddr ? { viaAddr: this.activeAddr } : {}),
                ...(this.myNodeNum > 0 ? { viaRadioId: numToNodeId(this.myNodeNum).toLowerCase() } : {}),
                ...(this.activeName ? { viaRadioName: this.activeName } : {}),
                outgoing: true,
                delivery: "sent",
              });
              this.appendLog(
                "CHAT-LOG",
                `TX (Relay) -> ${isBcast ? `Ch ${chIdx}` : numToNodeId(destNum).toLowerCase()}: ${txt}`
              );
              this.sortAndTrimChatMessages();
              void this.persistChatsOnlyImmediate();
              this.schedulePersist();
              this.emitChange();
            }
          }
        }

        if (this.connected && this.activeAddr) {
          if (tr.packet.portnum === PORTNUM.TRACEROUTE_APP) {
            const nowT = Math.floor(Date.now() / 1000);
            this.lastTxSec = nowT;
            this.lastTcpTraceTxSec = nowT;
          }
          await this.sendRawToRadio(rawBody);
          if (this.activeType === "ble") {
            for (const waitMs of [180, 550, 1200, 2500, 4200]) {
              this.scheduleManagedTimeout(() => {
                if (this.connected && this.activeType === "ble") {
                  void this.drainFromRadio();
                }
              }, waitMs);
            }
          }
        }
      }
    } catch {
      await MeshMapsSweep.ackTcpToRadio({
        reqId,
        cid,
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
    if (typeof pkt.rxSnr === "number" && Number.isFinite(pkt.rxSnr)) sender.snr = pkt.rxSnr;
    if (typeof pkt.rxRssi === "number" && Number.isFinite(pkt.rxRssi) && pkt.rxRssi !== 0) {
      sender.rssi = pkt.rxRssi;
    }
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
      if (pkt.user.hwModel && (pkt.user.hwModel !== "Meshtastic" || !sender.hwModel)) {
        sender.hwModel = pkt.user.hwModel;
      }
      if (pkt.user.publicKey) sender.publicKey = pkt.user.publicKey;
      if (pkt.user.isLicensed !== undefined) sender.isLicensed = pkt.user.isLicensed;
      if (pkt.user.isUnmessagable !== undefined) sender.isUnmessagable = pkt.user.isUnmessagable;
    }

    if (pkt.position) {
      if (pkt.position.satsInView !== undefined) {
        sender.satsInView = pkt.position.satsInView;
      }
      if (typeof pkt.position.precisionBits === "number" && pkt.position.precisionBits > 0) {
        sender.precisionBits = pkt.position.precisionBits;
      }
      if (validCoord(pkt.position.lat, pkt.position.lon)) {
        sender.lat = pkt.position.lat!;
        sender.lon = pkt.position.lon!;
        if (pkt.position.altitude !== undefined) sender.alt = pkt.position.altitude;
        this.recordKnownCoord(sender.id, sender.lat, sender.lon, sender.alt, pkt.rxTime || nowSec);
      }
    }

    if (pkt.deviceMetrics || pkt.powerMetrics) {
      const prevBatt = sender.battery ?? null;
      const prevVolt = sender.voltage ?? null;
      const prevDmExt = this.lastDmExtByNum.get(pkt.from) ?? Boolean(sender.extPower);
      const rxTsTel = clampMeshTs(pkt.rxTime, nowSec);
      if (pkt.deviceMetrics) {
        if (pkt.deviceMetrics.voltage !== undefined && pkt.deviceMetrics.voltage > 0) {
          sender.voltage = Math.round(pkt.deviceMetrics.voltage * 1000) / 1000;
        }
        if (pkt.deviceMetrics.batteryLevel !== undefined) {
          const rawB = pkt.deviceMetrics.batteryLevel;
          const dmExt = rawB > 100;
          this.lastDmExtByNum.set(pkt.from, dmExt);
          sender.battery = Math.min(100, Math.max(0, rawB));
          if (!pkt.powerMetrics) {
            if (dmExt) {
              sender.extPower = true;
            } else {
              const pmTsPrev = this.lastPowerMetricsTs.get(pkt.from) || 0;
              const vNow = sender.voltage ?? null;
              const droppedPwr =
                prevDmExt ||
                (prevBatt !== null && sender.battery < prevBatt) ||
                (prevVolt !== null && vNow !== null && vNow <= prevVolt - 0.015);
              if (pmTsPrev <= 0 || rxTsTel - pmTsPrev > 900 || droppedPwr) {
                sender.solarV = null;
              }
              sender.extPower = typeof sender.solarV === "number" && sender.solarV >= 4.45;
            }
          } else {
            sender.extPower = dmExt;
          }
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
        this.lastPowerMetricsTs.set(pkt.from, rxTsTel);
        // Meshtastic INA219/INA3221 convention: ch1/ch2/ch3 carry battery + solar bus voltage & mA
        const rawVoltages = [pm.ch1Voltage, pm.ch2Voltage, pm.ch3Voltage].filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v)
        );
        const vCandidates = rawVoltages.filter((v) => v > 0.5);
        const solarBus = vCandidates.find((v) => v >= 4.45) ?? null;
        const battBus = vCandidates.find((v) => v >= 2.7 && v < 4.45) ?? null;
        if (solarBus !== null) {
          sender.solarV = Math.round(solarBus * 100) / 100;
          if (pkt.deviceMetrics?.batteryLevel === undefined) {
            sender.extPower = true;
          } else {
            sender.extPower = pkt.deviceMetrics.batteryLevel > 100 || solarBus >= 4.45;
          }
        } else if (rawVoltages.length > 0) {
          sender.solarV = null;
          if (pkt.deviceMetrics?.batteryLevel === undefined) {
            sender.extPower = false;
          }
        }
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

    if (pkt.environmentMetrics) {
      const em = pkt.environmentMetrics;
      const nextEm: EnvironmentMetricsRecord = {
        ...(sender.environmentMetrics || {}),
        ts: clampMeshTs(pkt.rxTime, nowSec),
      };
      if (typeof em.temperature === "number" && Number.isFinite(em.temperature)) {
        nextEm.temperature = Math.round(em.temperature * 100) / 100;
      }
      if (typeof em.relativeHumidity === "number" && Number.isFinite(em.relativeHumidity)) {
        nextEm.relativeHumidity = Math.round(em.relativeHumidity * 100) / 100;
      }
      if (typeof em.barometricPressure === "number" && Number.isFinite(em.barometricPressure)) {
        nextEm.barometricPressure = Math.round(em.barometricPressure * 100) / 100;
      }
      if (typeof em.gasResistance === "number" && Number.isFinite(em.gasResistance)) {
        nextEm.gasResistance = Math.round(em.gasResistance * 100) / 100;
      }
      if (typeof em.voltage === "number" && Number.isFinite(em.voltage)) {
        nextEm.voltage = Math.round(em.voltage * 1000) / 1000;
      }
      if (typeof em.current === "number" && Number.isFinite(em.current)) {
        nextEm.current = Math.round(em.current * 100) / 100;
      }
      if (typeof em.iaq === "number" && Number.isFinite(em.iaq)) {
        nextEm.iaq = Math.round(em.iaq);
      }
      if (typeof em.lux === "number" && Number.isFinite(em.lux)) {
        nextEm.lux = Math.round(em.lux * 100) / 100;
      }
      if (typeof em.windSpeed === "number" && Number.isFinite(em.windSpeed)) {
        nextEm.windSpeed = Math.round(em.windSpeed * 100) / 100;
      }
      if (typeof em.windDirection === "number" && Number.isFinite(em.windDirection)) {
        nextEm.windDirection = Math.round(em.windDirection);
      }
      sender.environmentMetrics = nextEm;
    }

    this.scheduleForegroundBannerSync();

    let chatMutated = false;

    if (pkt.portnum === PORTNUM.TEXT_MESSAGE_APP && pkt.text) {
      const isBroadcast = pkt.to === 0xffffffff || pkt.to === 0;
      const isFromMe = this.myNodeNum > 0 && pkt.from === this.myNodeNum;
      const peerId = isBroadcast
        ? "^all"
        : isFromMe
        ? numToNodeId(pkt.to).toLowerCase()
        : sender.id.toLowerCase();
      const chIdx = pkt.channel || 0;
      const threadKey = isBroadcast ? `ch:${chIdx}` : `dm:${peerId}`;
      const replyId = pkt.replyId && pkt.replyId > 0 ? (pkt.replyId >>> 0) : undefined;
      const activeRadioId = this.myNodeNum > 0 ? numToNodeId(this.myNodeNum).toLowerCase() : undefined;

      const msg: ChatMessage = {
        id: pkt.id || Math.floor(Math.random() * 1e9),
        from: sender.id,
        fromName: sender.name,
        fromShort: sender.shortName,
        to: isBroadcast ? "^all" : numToNodeId(pkt.to).toLowerCase(),
        channel: chIdx,
        threadKey,
        text: pkt.text,
        ts: clampMeshTs(pkt.rxTime, nowSec),
        ...(replyId ? { replyId } : {}),
        ...(this.activeAddr ? { viaAddr: this.activeAddr } : {}),
        ...(activeRadioId ? { viaRadioId: activeRadioId } : {}),
        ...(this.activeName ? { viaRadioName: this.activeName } : {}),
        outgoing: isFromMe,
        delivery: isFromMe ? "ack" : undefined,
      };
      if (isFromMe) this.recordSentPacketId(msg.id);
      const existingMsg = this.chatMessages.find((m) => m.id === msg.id && m.from === msg.from);
      if (!existingMsg) {
        this.chatMessages.push(msg);
        this.sortAndTrimChatMessages();
        chatMutated = true;
        this.appendLog("CHAT-LOG", `${sender.shortName} (${sender.id}) -> ${isBroadcast ? `Ch ${chIdx}` : peerId}: ${pkt.text}`);
        if (!isFromMe) {
          const chatActive = !document.hidden && Boolean(document.getElementById("mmFrameChat")?.classList.contains("active"));
          if (!chatActive) {
            void MeshMapsSweep.notifyChat({
              title: isBroadcast
                ? `${sender.shortName} on Ch ${chIdx}`
                : `DM from ${sender.shortName} (${sender.name})`,
              body: pkt.text,
            }).catch(() => {});
          }
        }
      } else {
        let enriched = false;
        if (existingMsg.fromName.startsWith("!") && !sender.name.startsWith("!")) {
          existingMsg.fromName = sender.name;
          existingMsg.fromShort = sender.shortName;
          enriched = true;
        }
        if (!existingMsg.viaAddr && this.activeAddr) {
          existingMsg.viaAddr = this.activeAddr;
          enriched = true;
        }
        if (!existingMsg.viaRadioId && activeRadioId) {
          existingMsg.viaRadioId = activeRadioId;
          enriched = true;
        }
        if (!existingMsg.viaRadioName && this.activeName) {
          existingMsg.viaRadioName = this.activeName;
          enriched = true;
        }
        if (enriched) {
          this.chatRevision += 1;
          chatMutated = true;
        }
      }
    }

    if (pkt.portnum === PORTNUM.STORE_FORWARD_APP && pkt.storeForward) {
      const sf = pkt.storeForward;
      const isRouterVariant =
        sf.rr === STORE_FORWARD_RR.ROUTER_ERROR ||
        sf.rr === STORE_FORWARD_RR.ROUTER_HEARTBEAT ||
        sf.rr === STORE_FORWARD_RR.ROUTER_PONG ||
        sf.rr === STORE_FORWARD_RR.ROUTER_BUSY ||
        sf.rr === STORE_FORWARD_RR.ROUTER_HISTORY ||
        sf.rr === STORE_FORWARD_RR.ROUTER_STATS ||
        sf.rr === STORE_FORWARD_RR.ROUTER_TEXT_DIRECT ||
        sf.rr === STORE_FORWARD_RR.ROUTER_TEXT_BROADCAST;
      if (isRouterVariant && sender.num > 0) {
        this.sfServers.set(sender.num, {
          num: sender.num,
          id: sender.id,
          name: sender.name || sender.shortName || sender.id,
          lastSeen: nowSec,
          lastRr: sf.rr,
          ...(sf.stats?.messagesSaved !== undefined ? { messagesSaved: sf.stats.messagesSaved } : {}),
          ...(sf.rr === STORE_FORWARD_RR.ROUTER_BUSY ? { busyUntil: nowSec + 15 } : {}),
        });
      }
      if (sf.rr === STORE_FORWARD_RR.ROUTER_HISTORY) {
        const cnt = sf.history?.historyMessages ?? 0;
        const win = sf.history?.window ?? 0;
        const msgTxt =
          cnt > 0
            ? `S&F router ${sender.shortName} queued ${cnt} message(s) (window=${win}m)`
            : `S&F router ${sender.shortName} reported 0 missed messages`;
        this.lastSfReplyInfo = {
          serverId: sender.id,
          rr: sf.rr,
          count: cnt,
          ts: nowSec,
          message: msgTxt,
        };
        this.appendLog("S&F-HISTORY", msgTxt);
      } else if (sf.rr === STORE_FORWARD_RR.ROUTER_BUSY) {
        const msgTxt = `S&F router ${sender.shortName} is busy serving another client`;
        this.lastSfReplyInfo = {
          serverId: sender.id,
          rr: sf.rr,
          ts: nowSec,
          message: msgTxt,
        };
        this.appendLog("S&F-HISTORY", msgTxt);
      } else if (sf.rr === STORE_FORWARD_RR.ROUTER_ERROR) {
        const msgTxt = `S&F router ${sender.shortName} returned an error`;
        this.lastSfReplyInfo = {
          serverId: sender.id,
          rr: sf.rr,
          ts: nowSec,
          message: msgTxt,
        };
        this.appendLog("S&F-HISTORY", msgTxt);
      } else if (sf.rr === STORE_FORWARD_RR.ROUTER_STATS) {
        const saved = sf.stats?.messagesSaved ?? 0;
        const total = sf.stats?.messagesTotal ?? 0;
        const msgTxt = `S&F router ${sender.shortName} stats: ${saved} saved / ${total} total`;
        this.lastSfReplyInfo = {
          serverId: sender.id,
          rr: sf.rr,
          count: saved,
          ts: nowSec,
          message: msgTxt,
        };
        this.appendLog("S&F-HISTORY", msgTxt);
      } else if (sf.rr === STORE_FORWARD_RR.ROUTER_HEARTBEAT) {
        const msgTxt = `S&F router ${sender.shortName} heartbeat detected (period=${sf.heartbeat?.period ?? "?"}s)`;
        this.lastSfReplyInfo = {
          serverId: sender.id,
          rr: sf.rr,
          ts: nowSec,
          message: msgTxt,
        };
        this.appendLog("S&F-HISTORY", msgTxt);
      }

      if (sf.text) {
        const sfText = sf.text;
        // StoreAndForward.RequestResponse: ROUTER_TEXT_DIRECT = 8, ROUTER_TEXT_BROADCAST = 9
        const isBroadcast =
          pkt.to === 0xffffffff || pkt.to === 0 || sf.rr === STORE_FORWARD_RR.ROUTER_TEXT_BROADCAST;
        const isFromMe = this.myNodeNum > 0 && pkt.from === this.myNodeNum;
        const toNum = isBroadcast ? 0xffffffff : ((pkt.to && pkt.to > 0 ? pkt.to : this.myNodeNum) || 0xffffffff);
        const toId = isBroadcast ? "^all" : numToNodeId(toNum).toLowerCase();
        const peerId = isBroadcast ? "^all" : isFromMe ? toId : sender.id.toLowerCase();
        const chIdx = pkt.channel || 0;
        const threadKey = isBroadcast ? `ch:${chIdx}` : `dm:${peerId}`;
        const msgTs = clampMeshTs(pkt.rxTime, nowSec);
        const msgId = (pkt.id || Math.floor(Math.random() * 1e9)) >>> 0;
        const replyId = pkt.replyId && pkt.replyId > 0 ? (pkt.replyId >>> 0) : undefined;
        const activeRadioId = this.myNodeNum > 0 ? numToNodeId(this.myNodeNum).toLowerCase() : undefined;
        if (isFromMe) this.recordSentPacketId(msgId);

        const msg: ChatMessage = {
          id: msgId,
          from: sender.id,
          fromName: sender.name,
          fromShort: sender.shortName,
          to: toId,
          channel: chIdx,
          threadKey,
          text: sfText,
          ts: msgTs,
          ...(replyId ? { replyId } : {}),
          ...(this.activeAddr ? { viaAddr: this.activeAddr } : {}),
          ...(activeRadioId ? { viaRadioId: activeRadioId } : {}),
          ...(this.activeName ? { viaRadioName: this.activeName } : {}),
          outgoing: isFromMe,
          delivery: isFromMe ? "ack" : undefined,
        };
        const isDup = this.chatMessages.some(
          (m) =>
            (m.id === msg.id && m.from === msg.from) ||
            (m.from === msg.from &&
              m.to === msg.to &&
              m.channel === msg.channel &&
              m.text === msg.text &&
              Math.abs((m.ts || 0) - msgTs) <= 180)
        );
        if (!isDup) {
          this.chatMessages.push(msg);
          this.sortAndTrimChatMessages();
          chatMutated = true;
          this.appendLog(
            "S&F-HISTORY",
            `Recovered ${isBroadcast ? `Ch ${chIdx}` : peerId} message from ${sender.shortName} (${sender.id}): ${sfText.slice(0, 60)}`
          );
          if (this.tcpRelayClients.size > 0) {
            const synRaw = encodeFromRadioChatPacket(1, {
              id: msgId,
              fromNum: pkt.from >>> 0,
              toNum: toNum >>> 0,
              channel: chIdx,
              text: sfText,
              ts: msgTs,
              replyId,
            });
            for (const [cid, cState] of this.tcpRelayClients.entries()) {
              if (cState.deliveredChatIds.has(msgId)) continue;
              if (cState.deliveredChatIds.size >= 600) {
                const first = cState.deliveredChatIds.values().next().value;
                if (first !== undefined) cState.deliveredChatIds.delete(first);
              }
              cState.deliveredChatIds.add(msgId);
              cState.seq += 1;
              const stamped = rewriteFromRadioSeq(synRaw, cState.seq);
              void MeshMapsSweep.pushTcpFromRadio({
                cid,
                framesBase64: [uint8ToBase64(stamped)],
              }).catch(() => {});
            }
          }
        }
      }
    }

    if (pkt.portnum === PORTNUM.ADMIN_APP && pkt.adminMessage) {
      const adm = pkt.adminMessage;
      if (adm.sessionPasskey && adm.sessionPasskey.byteLength > 0) {
        this.sessionPasskey = new Uint8Array(adm.sessionPasskey);
      }
      if (adm.cannedMessages !== undefined) {
        this.cannedMessagesText = adm.cannedMessages;
      }
      if (adm.metadata) {
        this.deviceMetadata = adm.metadata;
      }
      if (adm.metadataFromRadioBytes) {
        this.rawCfg.metadata = adm.metadataFromRadioBytes;
      }
      if (adm.configSubTag && adm.configFromRadioBytes) {
        this.rawCfg.configs.set(adm.configSubTag, adm.configFromRadioBytes);
      }
      if (adm.moduleSubTag && adm.moduleFromRadioBytes) {
        this.rawCfg.modules.set(adm.moduleSubTag, adm.moduleFromRadioBytes);
      }
      if (adm.channel) {
        this.channels.set(adm.channel.index, {
          index: adm.channel.index,
          name: adm.channel.name,
          role: adm.channel.role,
        });
        this.rawCfg.channels.set(adm.channel.index, encodeFromRadioChannelDetail(1, adm.channel));
      }
      if (adm.owner && this.myNodeNum) {
        const own = this.nodes.get(this.myNodeNum);
        if (own) {
          if (adm.owner.longName) own.name = adm.owner.longName;
          if (adm.owner.shortName) own.shortName = adm.owner.shortName;
        }
      }
    }

    if (pkt.portnum === PORTNUM.ROUTING_APP && pkt.requestId) {
      const matched = this.chatMessages.find((m) => m.outgoing && m.id === pkt.requestId);
      if (matched) {
        const err = pkt.routingError ?? 0;
        const isBcast = !matched.to || matched.to === "^all";
        const targetNum = isBcast ? 0xffffffff : (nodeIdToNum(matched.to) ?? 0);
        if (isBcast) {
          if (err === 0) {
            matched.delivery = "ack";
            delete matched.ackErr;
          } else if (matched.delivery !== "ack") {
            matched.delivery = "nak";
            matched.ackErr = err;
          }
        } else {
          const senderNum = pkt.from >>> 0;
          if (err === 0) {
            if (targetNum > 0 && senderNum === (targetNum >>> 0)) {
              matched.delivery = "ack";
              delete matched.ackErr;
            } else if (matched.delivery !== "ack") {
              matched.delivery = "mesh_ack";
            }
          } else if (matched.delivery !== "ack" && matched.delivery !== "mesh_ack") {
            matched.delivery = "nak";
            matched.ackErr = err;
          }
        }
        this.chatRevision += 1;
        chatMutated = true;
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

    if (chatMutated) {
      void this.persistChatsOnlyImmediate();
      this.schedulePersist();
    } else {
      this.schedulePersist();
    }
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

  public getActiveSweepPreview(): SweepSummary | null {
    if (!this.activeSweepAcc || this.activeSweepAcc.okSet.size <= 0) return null;
    const originNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const kings = Array.from(this.nodes.values())
      .filter((n) => n.isKing)
      .map((n) => n.id);
    const probed = Math.max(this.activeSweepAcc.probedSet.size, this.activeSweepAcc.okSet.size);
    return {
      id: this.activeSweepAcc.id,
      startedAt: this.activeSweepAcc.startedAt,
      endedAt: Math.floor(Date.now() / 1000),
      originId: originNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : ""),
      originName: originNode?.name || this.activeName || "Mobile Radio",
      viaRadio: this.activeName || this.activeAddr,
      mode: this.autoMode,
      totalProbed: probed,
      totalTargets: Math.max(this.autoTotal || 0, probed),
      tracedOk: this.activeSweepAcc.okSet.size,
      failedCount: this.activeSweepAcc.failSet.size,
      kingNodes: kings,
      traceIds: [...this.activeSweepAcc.traceIds],
      completionState: "in_progress",
    };
  }

  private finishActiveSweep(): void {
    if (this.activeSweepAcc && this.activeSweepAcc.okSet.size > 0) {
      const originNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      const kings = Array.from(this.nodes.values())
        .filter((n) => n.isKing)
        .map((n) => n.id);
      const probed = Math.max(this.activeSweepAcc.probedSet.size, this.activeSweepAcc.okSet.size);
      this.sweepHistory.push({
        id: this.activeSweepAcc.id,
        startedAt: this.activeSweepAcc.startedAt,
        endedAt: Math.floor(Date.now() / 1000),
        originId: originNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : ""),
        originName: originNode?.name || this.activeName || "Mobile Radio",
        viaRadio: this.activeName || this.activeAddr,
        mode: this.autoMode,
        totalProbed: probed,
        totalTargets: Math.max(this.autoTotal || 0, probed),
        tracedOk: this.activeSweepAcc.okSet.size,
        failedCount: this.activeSweepAcc.failSet.size,
        kingNodes: kings,
        traceIds: [...this.activeSweepAcc.traceIds],
        completionState: "completed",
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
        this.scheduleManagedTimeout(() => {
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

  public async sendChatMessage(
    text: string,
    channel = 0,
    destId = "^all",
    replyId?: number,
    replaceId?: number
  ): Promise<boolean> {
    if (!this.connected || !text.trim()) return false;
    const trimmed = text.trim();
    const normDest = destId.trim().toLowerCase();
    const isBroadcast = !normDest || normDest === "^all" || normDest === "all";
    const destNum = isBroadcast ? 0xffffffff : (nodeIdToNum(normDest) ?? 0xffffffff);
    const pktId = (((Math.random() * 0x7fffffff) | 0) + 1000) >>> 0;
    const chIdx = isBroadcast ? Math.max(0, channel) : 0;
    const threadKey = isBroadcast ? `ch:${chIdx}` : `dm:${numToNodeId(destNum).toLowerCase()}`;
    const normReplyId = replyId && Number.isFinite(replyId) && replyId > 0 ? (replyId >>> 0) : undefined;

    if (normReplyId) {
      const localId = this.myNodeNum ? numToNodeId(this.myNodeNum).toLowerCase() : "";
      if (this.sentPacketIds.has(normReplyId)) {
        throw new Error("Cannot reply to your own message");
      }
      const matchChat = (m: unknown): boolean => {
        if (!m || typeof m !== "object") return false;
        const r = m as Record<string, unknown>;
        const mid = Number(r.id ?? 0) >>> 0;
        const mpid = Number(r.packetId ?? 0) >>> 0;
        return (mid === normReplyId || mpid === normReplyId) && this.isActiveRadioSelfMessage(r, localId, this.myNodeNum);
      };
      if (this.chatMessages.some(matchChat)) {
        throw new Error("Cannot reply to your own message");
      }
      const savedEntry = this.activeAddr
        ? (this.savedRadios.get(this.activeAddr) as unknown as {
            cachedMessages?: unknown;
            cachedChatMessages?: unknown;
            cachedMessagesList?: unknown;
          } | undefined)
        : undefined;
      for (const candidate of [
        savedEntry?.cachedMessages,
        savedEntry?.cachedChatMessages,
        savedEntry?.cachedMessagesList,
      ]) {
        if (Array.isArray(candidate) && candidate.some(matchChat)) {
          throw new Error("Cannot reply to your own message");
        }
      }
    }

    const bytes = encodeTextMessagePacket(0, destNum, chIdx, trimmed, pktId, 7, normReplyId);
    await this.sendRawToRadio(bytes);
    this.recordSentPacketId(pktId);
    const replaceNorm =
      replaceId && Number.isFinite(replaceId) && replaceId > 0 ? (replaceId >>> 0) : 0;
    if (replaceNorm > 0) {
      const beforeLen = this.chatMessages.length;
      this.chatMessages = this.chatMessages.filter((m) => !(m.outgoing && (m.id >>> 0) === replaceNorm));
      if (this.chatMessages.length !== beforeLen) {
        this.chatRevision += 1;
      }
      if (this.activeAddr) {
        const sk = this.scopeKey(this.activeAddr);
        try {
          const cRaw = await Preferences.get({ key: `mm_chats_${sk}` });
          if (cRaw.value) {
            const parsed = JSON.parse(cRaw.value);
            if (Array.isArray(parsed)) {
              const filtered = parsed.filter(
                (item) => !item || typeof item !== "object" || ((Number((item as Record<string, unknown>).id || 0) >>> 0) !== replaceNorm)
              );
              if (filtered.length !== parsed.length) {
                await this.setPrefIfChanged(`mm_chats_${sk}`, JSON.stringify(filtered.slice(-300)));
              }
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
    // Drain radio shortly after write to catch immediate firmware ROUTING_APP ACK/status
    const sendGenSnap = this.connGen;
    const sendAddrSnap = this.activeAddr;
    this.scheduleManagedTimeout(() => {
      if (this.connGen === sendGenSnap && this.connected && this.activeType === "ble" && this.activeAddr === sendAddrSnap) {
        void this.drainFromRadio();
      }
    }, 350);
    this.scheduleManagedTimeout(() => {
      if (this.connGen === sendGenSnap && this.connected && this.activeType === "ble" && this.activeAddr === sendAddrSnap) {
        void this.drainFromRadio();
      }
    }, 2200);

    const nowSec = Math.floor(Date.now() / 1000);
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const me = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const activeId = this.myNodeNum > 0 ? numToNodeId(this.myNodeNum).toLowerCase() : "";
    const fromStr = me?.id || activeId || "me";
    this.chatMessages.push({
      id: pktId,
      from: fromStr,
      fromName: me?.name || this.activeName || "Me",
      fromShort: me?.shortName || "Me",
      to: isBroadcast ? "^all" : numToNodeId(destNum).toLowerCase(),
      channel: chIdx,
      threadKey,
      text: trimmed,
      ts: nowSec,
      ...(normReplyId ? { replyId: normReplyId } : {}),
      ...(this.activeAddr ? { viaAddr: this.activeAddr } : {}),
      ...(activeId ? { viaRadioId: activeId } : {}),
      ...(this.activeName ? { viaRadioName: this.activeName } : {}),
      outgoing: true,
      delivery: "sent",
    });
    this.appendLog(
      "CHAT-LOG",
      `TX ${me?.shortName || "Me"} (${fromStr}) -> ${isBroadcast ? `Ch ${chIdx}` : numToNodeId(destNum).toLowerCase()}: ${trimmed}`
    );
    this.sortAndTrimChatMessages();

    // Tee outgoing Tactical Client message into active :4403 TCP App Relay clients so connected apps stay synchronized
    if (this.tcpRelayClients.size > 0) {
      const synRaw = encodeFromRadioChatPacket(1, {
        id: pktId,
        fromNum: myNum,
        toNum: destNum >>> 0,
        channel: chIdx,
        text: trimmed,
        ts: nowSec,
        replyId: normReplyId,
      });
      for (const [cid, cState] of this.tcpRelayClients.entries()) {
        if (cState.deliveredChatIds.has(pktId)) continue;
        if (cState.deliveredChatIds.size >= 600) {
          const first = cState.deliveredChatIds.values().next().value;
          if (first !== undefined) cState.deliveredChatIds.delete(first);
        }
        cState.deliveredChatIds.add(pktId);
        cState.seq += 1;
        const stamped = rewriteFromRadioSeq(synRaw, cState.seq);
        void MeshMapsSweep.pushTcpFromRadio({
          cid,
          framesBase64: [uint8ToBase64(stamped)],
        }).catch(() => {});
      }
    }

    void this.persistChatsOnlyImmediate();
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

  private scheduleBleDrainBurst(): void {
    if (this.activeType !== "ble") return;
    const genSnap = this.connGen;
    const addrSnap = this.activeAddr;
    for (const waitMs of [180, 550, 1200, 2500]) {
      this.scheduleManagedTimeout(() => {
        if (this.connGen === genSnap && this.connected && this.activeType === "ble" && this.activeAddr === addrSnap) {
          void this.drainFromRadio();
        }
      }, waitMs);
    }
  }

  private scheduleAutoHistorySync(connGenSnap: number): void {
    if (connGenSnap <= 0 || this.autoHistoryGen === connGenSnap) return;
    if (this.autoHistoryTimer) {
      clearTimeout(this.autoHistoryTimer);
      this.pendingTimers.delete(this.autoHistoryTimer);
      this.autoHistoryTimer = null;
    }
    const addrSnap = this.activeAddr;
    const runAttempt = (isRetry: boolean) => {
      if (this.connGen !== connGenSnap || !this.connected || !this.activeAddr) return;
      if (this.myNodeNum <= 0 && !isRetry) {
        // Wait for myNodeNum / configCompleteId to settle before merging local cached history
        this.autoHistoryTimer = this.scheduleManagedTimeout(() => {
          this.autoHistoryTimer = null;
          runAttempt(true);
        }, 2500);
        return;
      }
      if (this.myNodeNum <= 0 || this.autoHistoryGen === connGenSnap) return;
      const nowMs = Date.now();
      const targetAddr = addrSnap || this.activeAddr;
      const prevAt = this.lastAutoHistoryAtByAddr.get(targetAddr) || 0;
      if (nowMs - prevAt < 60000) {
        this.autoHistoryGen = connGenSnap;
        return;
      }
      this.autoHistoryGen = connGenSnap;
      this.lastAutoHistoryAtByAddr.set(targetAddr, nowMs);
      // Merge local saved-radio caches only — NEVER transmit unsolicited STORE_FORWARD_APP over RF on connect/reconnect
      void this.mergeSavedRadioChats().then((merged) => {
        if (merged > 0) {
          void this.persistChatsOnlyImmediate();
          this.emitChange();
        }
      });
    };
    this.autoHistoryTimer = this.scheduleManagedTimeout(() => {
      this.autoHistoryTimer = null;
      runAttempt(false);
    }, 5500);
  }

  private scheduleHistoryDrainWaves(): void {
    if (this.activeType !== "ble") return;
    const genSnap = this.connGen;
    const addrSnap = this.activeAddr;
    for (const waitMs of [1500, 4000, 8000, 15000, 25000, 35000]) {
      this.scheduleManagedTimeout(() => {
        if (this.connGen === genSnap && this.connected && this.activeType === "ble" && this.activeAddr === addrSnap) {
          void this.drainFromRadio();
        }
      }, waitMs);
    }
  }

  public async syncHistoryDetailed(opts?: HistorySyncOptions): Promise<HistorySyncResult> {
    const windowMin = typeof opts?.windowMin === "number" && opts.windowMin > 0 ? Math.floor(opts.windowMin) : 1440;
    const maxMessages = typeof opts?.maxMessages === "number" && opts.maxMessages > 0 ? Math.floor(opts.maxMessages) : 100;
    const targetAddrNorm = opts?.address ? opts.address.trim().toUpperCase() : "";
    const extraTargetChats: unknown[] = [];
    if (targetAddrNorm) {
      const tSk = this.scopeKey(targetAddrNorm);
      try {
        const cRaw = await Preferences.get({ key: `mm_chats_${tSk}` });
        if (cRaw.value) {
          const parsed = JSON.parse(cRaw.value);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === "object") {
                extraTargetChats.push({ ...(item as Record<string, unknown>), viaAddr: targetAddrNorm });
              }
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    const mergedCount = await this.mergeSavedRadioChats(extraTargetChats);
    const syncedSet = new Set<string>(Array.from(this.savedRadios.keys()));
    if (this.activeAddr) syncedSet.add(this.activeAddr);
    if (targetAddrNorm) syncedSet.add(targetAddrNorm);
    const syncedRadios = Array.from(syncedSet).filter(Boolean);

    const targetIsActive = !targetAddrNorm || Boolean(this.activeAddr && targetAddrNorm === this.activeAddr.trim().toUpperCase());
    if (!this.connected || !this.activeAddr || !targetIsActive) {
      const targetName = (targetAddrNorm && this.savedRadios.get(targetAddrNorm)?.name) || targetAddrNorm || "Radio";
      const offlineMsg =
        targetAddrNorm && this.connected && !targetIsActive
          ? `${targetName} is offline — merged ${this.chatMessages.length} cached chats across ${Math.max(1, syncedRadios.length)} saved radio(s); connect ${targetName} to pull its live S&F history`
          : this.chatMessages.length > 0
            ? `Radio offline — merged ${this.chatMessages.length} cached chats across ${Math.max(1, syncedRadios.length)} saved radio(s)`
            : "No radio connected — connect a radio to sync Store & Forward history";
      const res: HistorySyncResult = {
        ok: false,
        connected: false,
        address: targetAddrNorm || this.activeAddr || "",
        mode: "offline-cache",
        syncedRadios,
        sfAvailable: false,
        sfServerCount: 0,
        sfServers: [],
        combinedChats: this.chatMessages.length,
        mergedCount,
        requestsSent: 0,
        message: offlineMsg,
      };
      this.lastHistorySyncResult = res;
      this.emitChange();
      return res;
    }

    const fromNum = this.myNodeNum > 0 ? (this.myNodeNum >>> 0) : 0;
    const channelsToReq: number[] = [];
    if (typeof opts?.channel === "number" && Number.isFinite(opts.channel) && opts.channel > 0) {
      channelsToReq.push(Math.floor(opts.channel));
    }
    channelsToReq.push(0);
    const uniqChannels = Array.from(new Set(channelsToReq));

    const nowSec = Math.floor(Date.now() / 1000);
    const activeServers = Array.from(this.sfServers.values())
      .filter((s) => nowSec - s.lastSeen <= 21600 && s.num !== this.myNodeNum)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, 3);
    // Unicast S&F requests ONLY to discovered Store & Forward server nodes (never broadcast ^all / 0xffffffff)
    const destNums = Array.from(new Set<number>(activeServers.map((s) => s.num >>> 0))).filter(
      (n) => n > 0 && n !== 0xffffffff && n !== (this.myNodeNum >>> 0)
    );

    const localSfEnabled = isStoreForwardEnabledFromRadio(this.rawCfg.modules.get(4));
    if (destNums.length === 0) {
      const noServerWarn =
        "No Store & Forward router heartbeat detected on mesh — combined local caches (0 RF packets sent)";
      this.appendLog(
        "HISTORY",
        `Store & Forward local-only merge (${this.chatMessages.length} combined chats, merged=${mergedCount}, no S&F server on mesh — 0 RF packets sent)`
      );
      const localRes: HistorySyncResult = {
        ok: true,
        connected: true,
        address: this.activeAddr,
        mode: "local-merge",
        syncedRadios,
        sfAvailable: localSfEnabled,
        sfServerCount: 0,
        sfServers: [],
        combinedChats: this.chatMessages.length,
        mergedCount,
        requestsSent: 0,
        message: `Combined ${this.chatMessages.length} cached chats across ${Math.max(1, syncedRadios.length)} radio(s) (no Store & Forward server detected on mesh)`,
        warning: noServerWarn,
      };
      this.lastHistorySyncResult = localRes;
      await this.persistChatsOnlyImmediate();
      this.emitChange();
      return localRes;
    }

    let requestsSent = 0;
    let writeErr = "";
    for (const chIdx of uniqChannels) {
      for (const destNum of destNums) {
        const packetId = (((Math.random() * 0x7fffffff) | 0) + 1000) >>> 0;
        const reqBytes = encodeStoreForwardHistoryRequest(fromNum, packetId, windowMin, maxMessages, chIdx, destNum);
        try {
          await this.sendRawToRadio(reqBytes);
          requestsSent += 1;
        } catch (err) {
          const em = err instanceof Error ? err.message : String(err || "write failed");
          if (!writeErr) writeErr = em;
          this.appendLog("HISTORY", `Store & Forward write error (ch=${chIdx}, dest=${destNum >>> 0}): ${em}`);
        }
      }
    }

    if (requestsSent > 0 && this.activeType === "ble") {
      await this.drainFromRadio();
      this.scheduleBleDrainBurst();
      this.scheduleHistoryDrainWaves();
    }

    const sfAvailable = localSfEnabled || activeServers.length > 0 || Boolean(this.lastSfReplyInfo);
    const serverNames = activeServers.map((s) => s.name || s.id);
    const nowAfterSec = Math.floor(Date.now() / 1000);
    const recentSfReply = this.lastSfReplyInfo && nowAfterSec - this.lastSfReplyInfo.ts <= 30 ? this.lastSfReplyInfo : null;
    const statusDetail = recentSfReply ? ` · ${recentSfReply.message}` : "";

    let warning: string | undefined;
    if (requestsSent === 0 && writeErr) {
      warning = `Store & Forward request failed (${writeErr}); merged ${this.chatMessages.length} cached chats`;
    } else if (
      recentSfReply &&
      (recentSfReply.rr === STORE_FORWARD_RR.ROUTER_BUSY || recentSfReply.rr === STORE_FORWARD_RR.ROUTER_ERROR)
    ) {
      warning = recentSfReply.message;
    } else if (!sfAvailable) {
      warning = `No Store & Forward router heartbeat seen yet (${this.chatMessages.length} combined chats)`;
    } else if (writeErr) {
      warning = `Partial S&F write error: ${writeErr}`;
    }

    this.appendLog(
      "HISTORY",
      `Requested Store & Forward history (${windowMin}m, max ${maxMessages}, ch=[${uniqChannels.join(",")}], targets=${destNums.length}, sent=${requestsSent}, merged=${mergedCount}, total=${this.chatMessages.length})`
    );

    const res: HistorySyncResult = {
      ok: requestsSent > 0,
      connected: true,
      address: this.activeAddr,
      mode: "live-sf",
      syncedRadios,
      sfAvailable,
      sfServerCount: serverNames.length,
      sfServers: serverNames,
      combinedChats: this.chatMessages.length,
      mergedCount,
      requestsSent,
      message:
        requestsSent === 0 && warning
          ? warning
          : `History sync requested on ch ${uniqChannels.join(",")} (${this.chatMessages.length} combined chats)` +
            (serverNames.length ? ` · S&F server: ${serverNames.join(", ")}` : "") +
            statusDetail,
      ...(warning ? { warning } : {}),
    };
    this.lastHistorySyncResult = res;
    await this.persistChatsOnlyImmediate();
    this.emitChange();
    return res;
  }

  public async requestRadioHistory(
    windowMin = 1440,
    maxMessages = 100,
    opts?: HistorySyncOptions
  ): Promise<boolean> {
    const res = await this.syncHistoryDetailed({ ...opts, windowMin, maxMessages });
    return res.ok;
  }

  private async ensureSessionPasskey(timeoutMs = 1500): Promise<Uint8Array | undefined> {
    if (this.sessionPasskey && this.sessionPasskey.byteLength > 0) {
      return this.sessionPasskey;
    }
    if (!this.connected || !this.activeAddr) return undefined;
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const pktId = (((Math.random() * 0x7fffffff) | 0) + 1000) >>> 0;
    const reqAdmin = encodeAdminGetConfigRequest(CONFIG_TYPE.SESSIONKEY_CONFIG);
    const txBytes = encodeAdminPacket(myNum, myNum, pktId, reqAdmin, true);
    try {
      await this.sendRawToRadio(txBytes);
    } catch {
      return this.sessionPasskey ?? undefined;
    }
    const deadline = Date.now() + Math.max(200, timeoutMs);
    let step = 0;
    while (Date.now() < deadline) {
      if (this.sessionPasskey && this.sessionPasskey.byteLength > 0) {
        return this.sessionPasskey;
      }
      if (!this.connected) break;
      if (this.activeType === "ble" && step % 2 === 0) {
        await this.drainFromRadio();
        if (this.sessionPasskey && this.sessionPasskey.byteLength > 0) {
          return this.sessionPasskey;
        }
      }
      step += 1;
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.sessionPasskey ?? undefined;
  }

  public async rebootNode(): Promise<boolean> {
    if (!this.connected || !this.activeAddr) return false;
    const passkey = await this.ensureSessionPasskey();
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
    const adminBytes = encodeAdminReboot(2, passkey);
    const txBytes = encodeAdminPacket(myNum, myNum, pktId, adminBytes, true);
    await this.sendRawToRadio(txBytes);
    this.sessionPasskey = null;
    this.appendLog("ADMIN", "Sent node reboot");
    if (this.activeType === "ble") {
      this.scheduleManagedTimeout(() => {
        if (this.connected && this.activeType === "ble") {
          void this.drainFromRadio();
        }
      }, 250);
    }
    return true;
  }

  public async requestTelemetry(destId: string): Promise<boolean> {
    if (!this.connected || !this.activeAddr) return false;
    const destNum = nodeIdToNum(destId);
    if (!destNum || destNum === 0xffffffff) return false;
    const fromNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
    const targetNode = this.nodes.get(destNum);
    const hopLimit = typeof targetNode?.hopsAway === "number" ? Math.min(7, Math.max(3, targetNode.hopsAway + 2)) : 5;
    const txBytes = encodeTelemetryRequestPacket(fromNum, destNum, pktId, hopLimit);
    await this.sendRawToRadio(txBytes);
    this.appendLog("TELEMETRY", `Requested device metrics from ${targetNode?.shortName || numToNodeId(destNum)}`);
    this.scheduleBleDrainBurst();
    return true;
  }

  public getChannelDetails(): ChannelDetailRecord[] {
    const out: ChannelDetailRecord[] = [];
    for (let idx = 0; idx < 8; idx++) {
      const raw = this.rawCfg.channels.get(idx);
      if (raw) {
        const dec = decodeChannelDetail(raw, true);
        dec.index = idx;
        out.push(dec);
      } else {
        const basic = this.channels.get(idx);
        out.push({
          index: idx,
          role: basic?.role ?? (idx === 0 ? 1 : 0),
          name: basic?.name ?? "",
          pskBase64: idx === 0 ? "AQ==" : "",
          uplinkEnabled: false,
          downlinkEnabled: false,
          positionPrecision: idx === 0 ? 32 : 0,
          isMuted: false,
          moduleSettings: {
            positionPrecision: idx === 0 ? 32 : 0,
            isMuted: false,
          },
        });
      }
    }
    return out;
  }

  public async saveChannelConfig(ch: ChannelDetailRecord): Promise<boolean> {
    if (!this.connected || !this.activeAddr) return false;
    const passkey = await this.ensureSessionPasskey();
    const idx = Math.max(0, Math.min(7, Math.round(ch.index)));
    const normCh: ChannelDetailRecord = { ...ch, index: idx };
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const pktId = ((Math.random() * 0x7fffffff) | 0) + 1000;
    const existingRaw = this.rawCfg.channels.get(idx);
    const adminBytes = encodeAdminSetChannel(normCh, existingRaw, passkey);
    const txBytes = encodeAdminPacket(myNum, myNum, pktId, adminBytes, true);
    await this.sendRawToRadio(txBytes);

    this.channels.set(idx, { index: idx, name: normCh.name, role: normCh.role });
    this.rawCfg.channels.set(idx, encodeFromRadioChannelDetail(1, normCh, existingRaw));
    this.appendLog("ADMIN", `Saved channel #${idx} (${normCh.name || (idx === 0 ? "LongFast" : "Unnamed")}, role=${normCh.role})`);
    this.scheduleBleDrainBurst();
    this.schedulePersist();
    this.emitChange();
    return true;
  }

  public getConfigSnapshot(): RadioConfigSnapshot {
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const ownNode = myNum ? this.nodes.get(myNum) : undefined;
    const snap = decodeRadioConfigSnapshot({
      deviceBytes: this.rawCfg.configs.get(1),
      positionBytes: this.rawCfg.configs.get(2),
      powerBytes: this.rawCfg.configs.get(3),
      networkBytes: this.rawCfg.configs.get(4),
      displayBytes: this.rawCfg.configs.get(5),
      loraBytes: this.rawCfg.configs.get(6),
      bluetoothBytes: this.rawCfg.configs.get(7),
      securityBytes: this.rawCfg.configs.get(8),
      mqttBytes: this.rawCfg.modules.get(1),
      serialBytes: this.rawCfg.modules.get(2),
      externalNotificationBytes: this.rawCfg.modules.get(3),
      storeForwardBytes: this.rawCfg.modules.get(4),
      rangeTestBytes: this.rawCfg.modules.get(5),
      telemetryBytes: this.rawCfg.modules.get(6),
      cannedMessageBytes: this.rawCfg.modules.get(7),
      audioBytes: this.rawCfg.modules.get(8),
      remoteHardwareBytes: this.rawCfg.modules.get(9),
      neighborInfoBytes: this.rawCfg.modules.get(10),
      ambientLightingBytes: this.rawCfg.modules.get(11),
      detectionSensorBytes: this.rawCfg.modules.get(12),
      paxcounterBytes: this.rawCfg.modules.get(13),
      cannedMessagesText: this.cannedMessagesText || undefined,
      metadataBytes: this.rawCfg.metadata,
      ownNodeBytes: myNum ? this.rawCfg.nodes.get(myNum) : undefined,
      fallbackUser: {
        longName: ownNode?.name || this.activeName || "",
        shortName: ownNode?.shortName || "",
      },
    });
    if (!snap.metadata && this.deviceMetadata) {
      snap.metadata = { ...this.deviceMetadata };
    }
    return snap;
  }

  public async refreshConfigSnapshot(): Promise<boolean> {
    if (!this.connected || !this.activeAddr) return false;
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const nextId = () => (((Math.random() * 0x7fffffff) | 0) + 1000) >>> 0;
    const pause = () => new Promise<void>((r) => setTimeout(r, 35));
    const reqs: Uint8Array[] = [
      encodeAdminGetDeviceMetadataRequest(),
      encodeAdminGetCannedMessagesRequest(),
    ];
    for (let ct = 0; ct <= 8; ct++) {
      reqs.push(encodeAdminGetConfigRequest(ct));
    }
    for (let mt = 0; mt <= 12; mt++) {
      reqs.push(encodeAdminGetModuleConfigRequest(mt));
    }
    for (const payload of reqs) {
      const tx = encodeAdminPacket(myNum, myNum, nextId(), payload, true);
      await this.sendRawToRadio(tx);
      await pause();
    }
    this.appendLog("ADMIN", "Requested full radio/module config, metadata & canned messages refresh");
    this.scheduleBleDrainBurst();
    return true;
  }

  public async saveRadioConfigBatch(
    patch: Partial<RadioConfigSnapshot> & { rebootAfter?: boolean }
  ): Promise<boolean> {
    if (!this.connected || !this.activeAddr) return false;
    const passkey = await this.ensureSessionPasskey();
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const myId = this.nodes.get(myNum)?.id || numToNodeId(myNum);
    const nextId = () => ((Math.random() * 0x7fffffff) | 0) + 1000;
    const pause = () => new Promise<void>((r) => setTimeout(r, 40));

    const sendAdmin = async (adminPayload: Uint8Array) => {
      const tx = encodeAdminPacket(myNum, myNum, nextId(), adminPayload, true);
      await this.sendRawToRadio(tx);
      await pause();
    };

    const changedParts: string[] = [];
    let beganEdit = false;
    try {
      await sendAdmin(encodeAdminBeginEdit(passkey));
      beganEdit = true;

      if (patch.user && typeof patch.user === "object") {
        const curSnap = this.getConfigSnapshot();
        const longName = patch.user.longName ?? curSnap.user.longName ?? this.activeName ?? myId;
        const shortName = (patch.user.shortName ?? curSnap.user.shortName ?? myId.slice(-4)).slice(0, 4);
        const isLicensed = patch.user.isLicensed ?? curSnap.user.isLicensed;
        const isUnmessagable = patch.user.isUnmessagable ?? curSnap.user.isUnmessagable;
        await sendAdmin(
          encodeAdminSetOwner(
            { id: myId, longName, shortName, isLicensed, isUnmessagable },
            this.rawCfg.nodes.get(myNum),
            passkey
          )
        );
        const own = this.nodes.get(myNum);
        if (own) {
          own.name = longName;
          own.shortName = shortName;
        }
        if (longName) this.activeName = longName;
        changedParts.push("user");
      }

      const configSections: Array<[keyof RadioConfigSnapshot, 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8]> = [
        ["device", 1],
        ["position", 2],
        ["power", 3],
        ["network", 4],
        ["display", 5],
        ["lora", 6],
        ["bluetooth", 7],
        ["security", 8],
      ];
      for (const [secKey, subTag] of configSections) {
        const secPatch = patch[secKey];
        if (!secPatch || typeof secPatch !== "object") continue;
        const { adminBytes, fromRadioBytes } = encodeAdminSetConfigAndFromRadio(
          subTag,
          secPatch as Record<string, unknown>,
          this.rawCfg.configs.get(subTag),
          1,
          passkey
        );
        await sendAdmin(adminBytes);
        this.rawCfg.configs.set(subTag, fromRadioBytes);
        if (secKey === "device" && (secPatch as RadioConfigSnapshot["device"]).role !== undefined) {
          const own = this.nodes.get(myNum);
          if (own) own.role = roleEnumToName((secPatch as RadioConfigSnapshot["device"]).role);
        }
        changedParts.push(secKey);
      }

      const moduleSections: Array<[keyof RadioConfigSnapshot, 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13]> = [
        ["mqtt", 1],
        ["serial", 2],
        ["externalNotification", 3],
        ["storeForward", 4],
        ["rangeTest", 5],
        ["telemetry", 6],
        ["cannedMessage", 7],
        ["audio", 8],
        ["remoteHardware", 9],
        ["neighborInfo", 10],
        ["ambientLighting", 11],
        ["detectionSensor", 12],
        ["paxcounter", 13],
      ];
      for (const [modKey, subTag] of moduleSections) {
        const modPatch = patch[modKey];
        if (!modPatch || typeof modPatch !== "object") continue;
        const { adminBytes, fromRadioBytes } = encodeAdminSetModuleConfigAndFromRadio(
          subTag,
          modPatch as Record<string, unknown>,
          this.rawCfg.modules.get(subTag),
          1,
          passkey
        );
        await sendAdmin(adminBytes);
        this.rawCfg.modules.set(subTag, fromRadioBytes);
        if (modKey === "cannedMessage" && typeof (modPatch as RadioConfigSnapshot["cannedMessage"]).messages === "string") {
          const cmText = String((modPatch as RadioConfigSnapshot["cannedMessage"]).messages);
          if (new TextEncoder().encode(cmText).byteLength <= 200) {
            await sendAdmin(encodeAdminSetCannedMessages(cmText, passkey));
            this.cannedMessagesText = cmText;
          }
        }
        changedParts.push(modKey);
      }
    } finally {
      if (beganEdit) {
        try {
          await sendAdmin(encodeAdminCommitEdit(passkey));
        } catch (commitErr) {
          const errMsg = commitErr instanceof Error ? commitErr.message : String(commitErr);
          console.warn("[MeshMaps] Admin commitEdit failed:", errMsg);
          this.appendLog("WARN", `Admin commitEdit failed: ${errMsg}`);
        }
      }
    }

    if (patch.rebootAfter) {
      await sendAdmin(encodeAdminReboot(2, passkey));
      this.sessionPasskey = null;
      changedParts.push("reboot");
    }

    this.appendLog("ADMIN", `Saved radio config batch (${changedParts.join(", ") || "commit"})`);
    this.scheduleBleDrainBurst();
    this.schedulePersist();
    this.emitChange();
    return true;
  }

  public async runNodeAdmin(
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; error?: string; action?: string; [key: string]: unknown }> {
    const act = String(action || "").trim();
    if (!act) {
      return { ok: false, error: "Admin action is required" };
    }
    if (!this.connected || !this.activeAddr) {
      return { ok: false, error: "Radio not connected" };
    }
    const myNum = (this.myNodeNum || this.deriveFallbackNodeNumFromAddr(this.activeAddr)) >>> 0;
    const pktId = () => (((Math.random() * 0x7fffffff) | 0) + 1000) >>> 0;

    if (act === "refreshConfig") {
      const ok = await this.refreshConfigSnapshot();
      return ok ? { ok: true, action: act } : { ok: false, error: "Failed to refresh config" };
    }

    const passkey = await this.ensureSessionPasskey();
    const sendAdminCmd = async (adminPayload: Uint8Array) => {
      const tx = encodeAdminPacket(myNum, myNum, pktId(), adminPayload, true);
      await this.sendRawToRadio(tx);
    };

    const clampSecs = (v: unknown, def = 2) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(1, Math.min(60, Math.round(n))) : def;
    };

    if (act === "reboot") {
      const secs = clampSecs(params.secs, 2);
      await sendAdminCmd(encodeAdminReboot(secs, passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", `Node reboot (${secs}s)`);
      this.scheduleBleDrainBurst();
      return { ok: true, action: act, secs };
    }
    if (act === "shutdown") {
      const secs = clampSecs(params.secs, 2);
      await sendAdminCmd(encodeAdminShutdown(secs, passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", `Node shutdown (${secs}s)`);
      this.scheduleBleDrainBurst();
      return { ok: true, action: act, secs };
    }
    if (act === "rebootOta") {
      const secs = clampSecs(params.secs, 2);
      await sendAdminCmd(encodeAdminRebootOta(secs, passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", `Node OTA reboot (${secs}s)`);
      this.scheduleBleDrainBurst();
      return { ok: true, action: act, secs };
    }
    if (act === "enterDfu") {
      await sendAdminCmd(encodeAdminEnterDfu(passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", "Entered DFU mode");
      this.scheduleBleDrainBurst();
      return { ok: true, action: act };
    }
    if (act === "factoryResetConfig") {
      await sendAdminCmd(encodeAdminFactoryResetConfig(passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", "Factory reset config requested");
      this.scheduleBleDrainBurst();
      return { ok: true, action: act };
    }
    if (act === "factoryResetDevice") {
      await sendAdminCmd(encodeAdminFactoryResetDevice(passkey));
      this.sessionPasskey = null;
      this.appendLog("ADMIN", "Factory reset device requested");
      this.scheduleBleDrainBurst();
      return { ok: true, action: act };
    }
    if (act === "nodedbReset") {
      await sendAdminCmd(encodeAdminNodeDbReset(passkey));
      const own = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      this.nodes.clear();
      this.rawCfg.nodes.clear();
      if (own && this.myNodeNum) this.nodes.set(this.myNodeNum, own);
      this.appendLog("ADMIN", "NodeDB reset requested");
      this.scheduleBleDrainBurst();
      this.schedulePersist();
      this.emitChange();
      return { ok: true, action: act };
    }
    if (act === "setFixedPosition") {
      const lat = Number(params.lat);
      const lon = Number(params.lon);
      const alt = params.alt !== undefined ? Number(params.alt) : 0;
      if (!validCoord(lat, lon) || !Number.isFinite(alt)) {
        return { ok: false, error: "Invalid latitude/longitude for fixed position" };
      }
      await sendAdminCmd(encodeAdminSetFixedPosition(lat, lon, alt, passkey));
      const own = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
      if (own) {
        own.lat = lat;
        own.lon = lon;
        own.alt = alt;
      }
      this.appendLog("ADMIN", `Set fixed position (${lat.toFixed(5)}, ${lon.toFixed(5)}, alt=${Math.round(alt)})`);
      this.scheduleBleDrainBurst();
      this.schedulePersist();
      this.emitChange();
      return { ok: true, action: act, lat, lon, alt };
    }
    if (act === "removeFixedPosition") {
      await sendAdminCmd(encodeAdminRemoveFixedPosition(passkey));
      this.appendLog("ADMIN", "Removed fixed position");
      this.scheduleBleDrainBurst();
      return { ok: true, action: act };
    }
    if (act === "setTime") {
      const rawEpoch = params.epochSec !== undefined ? Number(params.epochSec) : Math.floor(Date.now() / 1000);
      if (!Number.isFinite(rawEpoch) || rawEpoch <= 0) {
        return { ok: false, error: "Invalid epochSec" };
      }
      const epochSec = Math.floor(rawEpoch);
      await sendAdminCmd(encodeAdminSetTimeOnly(epochSec, passkey));
      this.appendLog("ADMIN", `Synced node clock (${epochSec})`);
      this.scheduleBleDrainBurst();
      return { ok: true, action: act, epochSec };
    }
    if (
      act === "favoriteNode" ||
      act === "unfavoriteNode" ||
      act === "ignoreNode" ||
      act === "unignoreNode" ||
      act === "removeNode"
    ) {
      const targetNum = nodeIdToNum((params.nodeNum as number | undefined) ?? (params.nodeId as string | undefined));
      if (!targetNum || targetNum === 0xffffffff) {
        return { ok: false, error: "Valid target nodeId or nodeNum required" };
      }
      if (act === "removeNode" && targetNum === myNum) {
        return { ok: false, error: "Cannot remove local node" };
      }
      const targetId = numToNodeId(targetNum).toLowerCase();
      if (act === "favoriteNode" || act === "unfavoriteNode") {
        const fav = act === "favoriteNode";
        await sendAdminCmd(encodeAdminFavoriteNode(targetNum, fav, passkey));
        const nd = this.nodes.get(targetNum);
        if (nd) nd.isFavorite = fav;
        this.appendLog("ADMIN", `${fav ? "Favorited" : "Unfavorited"} ${targetId}`);
      } else if (act === "ignoreNode" || act === "unignoreNode") {
        const ign = act === "ignoreNode";
        await sendAdminCmd(encodeAdminIgnoreNode(targetNum, ign, passkey));
        const nd = this.nodes.get(targetNum);
        if (nd) nd.isIgnored = ign;
        this.appendLog("ADMIN", `${ign ? "Ignored" : "Unignored"} ${targetId}`);
      } else {
        await sendAdminCmd(encodeAdminRemoveNode(targetNum, passkey));
        this.nodes.delete(targetNum);
        this.rawCfg.nodes.delete(targetNum);
        this.appendLog("ADMIN", `Removed node ${targetId} from NodeDB`);
      }
      this.scheduleBleDrainBurst();
      this.schedulePersist();
      this.emitChange();
      return { ok: true, action: act, nodeId: targetId };
    }
    if (act === "setCannedMessages") {
      if (typeof params.messages !== "string") {
        return { ok: false, error: "messages string is required" };
      }
      const byteLen = new TextEncoder().encode(params.messages).byteLength;
      if (byteLen > 200) {
        return { ok: false, error: "Canned messages exceed 200 UTF-8 bytes" };
      }
      await sendAdminCmd(encodeAdminSetCannedMessages(params.messages, passkey));
      this.cannedMessagesText = params.messages;
      this.appendLog("ADMIN", `Updated canned messages (${byteLen} bytes)`);
      this.scheduleBleDrainBurst();
      this.emitChange();
      return { ok: true, action: act };
    }

    return { ok: false, error: `Unknown admin action: ${act}` };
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

  private sanitizePowerSamples(arr: PowerSample[]): PowerSample[] {
    const valid = arr
      .filter((s) => s && typeof s.ts === "number" && Number.isFinite(s.ts) && s.ts > 1500000000)
      .map((s) => ({ ...s, ts: Math.floor(s.ts > 1e11 ? s.ts / 1000 : s.ts) }))
      .sort((a, b) => a.ts - b.ts);
    const dedup: PowerSample[] = [];
    for (const s of valid) {
      const prev = dedup[dedup.length - 1];
      if (prev && s.ts <= prev.ts) {
        if (typeof s.pct === "number") prev.pct = s.pct;
        if (typeof s.v === "number") prev.v = s.v;
        if (s.chUtil !== undefined) prev.chUtil = s.chUtil;
        if (s.airUtilTx !== undefined) prev.airUtilTx = s.airUtilTx;
        if (s.txUtil !== undefined) prev.txUtil = s.txUtil;
        if (s.currentMa !== undefined) prev.currentMa = s.currentMa;
        if (s.solarV !== undefined) {
          prev.solarV = s.solarV;
        } else if (s.extPower === false) {
          prev.solarV = null;
        }
        if (typeof s.extPower === "boolean") prev.extPower = s.extPower;
      } else {
        dedup.push(s);
      }
    }
    return dedup.slice(-72);
  }

  private recordNodePowerSample(node: MeshNodeRecord, rawTs: number): void {
    const idLow = (node.id || numToNodeId(node.num)).toLowerCase();
    if (!idLow) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const hasValidRawTs = rawTs > 1700000000 && rawTs <= nowSec + 300;
    let ts = hasValidRawTs ? Math.floor(rawTs) : nowSec;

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

    const extPower =
      typeof node.extPower === "boolean"
        ? node.extPower
        : Boolean(v >= 4.21 || (typeof node.solarV === "number" && node.solarV >= 4.45));
    node.extPower = extPower;

    let arr = this.powerHistoryByNode.get(idLow);
    if (!arr) {
      arr = [];
      this.powerHistoryByNode.set(idLow, arr);
    }

    const prev = arr[arr.length - 1];
    if (prev) {
      if (hasValidRawTs && ts < prev.ts) {
        return;
      }
      let dt = ts - prev.ts;
      const dPct = Math.abs(pct - prev.pct);
      const dV = Math.abs(v - prev.v);
      const meaningfulDelta =
        dPct >= 1 ||
        dV >= 0.015 ||
        Boolean(prev.extPower) !== extPower ||
        (prev.solarV ?? null) !== (node.solarV ?? null);
      if (dt <= 0) {
        if (!hasValidRawTs && meaningfulDelta && nowSec > prev.ts + 15) {
          ts = nowSec;
          dt = ts - prev.ts;
        } else {
          prev.pct = pct;
          prev.v = Math.round(v * 1000) / 1000;
          prev.extPower = extPower;
          if (node.currentMa != null) prev.currentMa = node.currentMa;
          prev.solarV = node.solarV ?? null;
          if (node.chUtil != null) prev.chUtil = node.chUtil;
          if (node.airUtilTx != null) {
            prev.airUtilTx = node.airUtilTx;
            prev.txUtil = node.airUtilTx;
          }
          return;
        }
      } else if (dt < 300 && !meaningfulDelta) {
        prev.pct = pct;
        prev.v = Math.round(v * 1000) / 1000;
        prev.extPower = extPower;
        if (node.currentMa != null) prev.currentMa = node.currentMa;
        prev.solarV = node.solarV ?? null;
        if (node.chUtil != null) prev.chUtil = node.chUtil;
        if (node.airUtilTx != null) {
          prev.airUtilTx = node.airUtilTx;
          prev.txUtil = node.airUtilTx;
        }
        return;
      }
    }

    arr.push({
      ts,
      pct,
      v: Math.round(v * 1000) / 1000,
      chUtil: node.chUtil ?? null,
      airUtilTx: node.airUtilTx ?? null,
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
        channelUtilization: n.chUtil ?? null,
        rssi: n.rssi ?? null,
        precisionBits: n.precisionBits ?? null,
        isFavorite: Boolean(n.isFavorite),
        isIgnored: Boolean(n.isIgnored),
        viaMqtt: Boolean(n.viaMqtt),
        publicKey: n.publicKey || undefined,
        isKeyManuallyVerified: n.isKeyManuallyVerified,
        isLicensed: n.isLicensed,
        isUnmessagable: n.isUnmessagable,
        environmentMetrics: n.environmentMetrics ? { ...n.environmentMetrics } : null,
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
      satsInView: localNode?.satsInView ?? null,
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
    const nowSec = Math.floor(Date.now() / 1000);
    const merged = new Map<string, RadioEntry>();
    for (const [k, v] of this.savedRadios.entries()) {
      const isConn = this.activeAddr === k && this.connected;
      const isSync = this.activeAddr === k && this.connecting;
      merged.set(k, {
        ...v,
        live_now: isConn,
        os_connected: false,
        bonded: Boolean(v.bonded),
        state: isConn ? "connected" : isSync ? "syncing" : "offline",
      });
    }
    for (const [k, v] of Array.from(this.discoveredRadios.entries())) {
      const prev = merged.get(k);
      const isConn = this.activeAddr === k && this.connected;
      const isSync = this.activeAddr === k && this.connecting;
      const ageSec = v.seen_ts > 0 ? Math.max(0, nowSec - v.seen_ts) : Number.POSITIVE_INFINITY;
      if (!isConn && !isSync && !prev && !v.bonded && ageSec > BLE_DISCOVERED_EVICT_TTL_SEC) {
        this.discoveredRadios.delete(k);
        continue;
      }
      const isFreshLive = Boolean((v.live_now || v.os_connected) && ageSec <= BLE_DISCOVERED_LIVE_TTL_SEC);
      const isLive = Boolean(isConn || isFreshLive);
      const osConn = Boolean(v.os_connected && ageSec <= BLE_DISCOVERED_LIVE_TTL_SEC);
      const bestName =
        v.name && v.name !== k && !v.name.startsWith("Meshtastic_")
          ? v.name
          : prev?.name || v.name || k;
      merged.set(k, {
        ...v,
        name: bestName,
        cached: Boolean(prev?.cached || v.cached),
        cachedNodes: prev?.cachedNodes || v.cachedNodes || 0,
        cachedMessages: prev?.cachedMessages || v.cachedMessages || 0,
        live_now: isLive,
        os_connected: osConn,
        bonded: Boolean(v.bonded || prev?.bonded),
        state: isConn
          ? "connected"
          : isSync
            ? "syncing"
            : isLive
              ? "available"
              : "offline",
      });
    }
    return Array.from(merged.values());
  }

  public getStatusPayload(): Record<string, unknown> {
    const localNode = this.myNodeNum ? this.nodes.get(this.myNodeNum) : undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    const liveWin = Math.max(this.liveWindowSec || 7200, 7200);
    let liveCount = 0;
    for (const n of this.nodes.values()) {
      const isLoc = Boolean(n.isLocalActive || (this.myNodeNum > 0 && n.num === this.myNodeNum));
      if (isLoc || (n.lastHeard > 0 && nowSec - n.lastHeard <= liveWin)) {
        liveCount += 1;
      }
    }
    if (this.connected && liveCount === 0) liveCount = 1;

    const localTelemetry = this.connected
      ? {
          satsInView: localNode?.satsInView ?? null,
          battery: localNode?.battery ?? null,
          voltage: localNode?.voltage ?? null,
          extPower: Boolean(localNode?.extPower),
          chUtil: localNode?.chUtil ?? null,
          airUtilTx: localNode?.airUtilTx ?? null,
          liveNodes: liveCount,
          totalNodes: this.nodes.size,
        }
      : null;

    const activeEntry = this.activeAddr
      ? {
          address: this.activeAddr,
          name: localNode?.name || this.activeName || this.activeAddr,
          shortName: localNode?.shortName || "",
          id: localNode?.id || (this.myNodeNum ? numToNodeId(this.myNodeNum) : ""),
          num: this.myNodeNum || 0,
          type: this.activeType || "ble",
          packets: this.packetCount,
          sats: localNode?.satsInView ?? null,
          battery: localNode?.battery ?? null,
          voltage: localNode?.voltage ?? null,
          extPower: Boolean(localNode?.extPower),
          chUtil: localNode?.chUtil ?? null,
          airUtilTx: localNode?.airUtilTx ?? null,
        }
      : null;

    const hasLoraCfg = this.rawCfg.configs.has(6);
    const loraCfg = hasLoraCfg ? decodeRadioConfigSnapshot({ loraBytes: this.rawCfg.configs.get(6) }).lora : null;
    const loraRegion = hasLoraCfg ? (loraCfg?.region ?? 0) : null;

    return {
      ok: true,
      mode: "standalone-mobile",
      ble_available: true,
      runtime: "android-standalone",
      connected: this.connected,
      connecting: this.connecting,
      hydrated: this.hydrated,
      status: this.statusText,
      active_addr: this.activeAddr || "",
      active_name: this.activeName || "",
      switch_epoch: this.switchEpoch,
      lora_region: loraRegion,
      lora_tx_enabled: hasLoraCfg ? (loraCfg?.txEnabled ?? true) : null,
      lora_region_unset: Boolean(this.connected && hasLoraCfg && loraRegion === 0),
      sync: { ...this.syncState },
      node: this.connected ? activeEntry : null,
      cached_node: !this.connected && activeEntry ? activeEntry : null,
      stats: {
        radioDb: this.nodes.size,
        live2h: liveCount,
        localSats: localNode?.satsInView ?? null,
      },
      localTelemetry,
      connected_radios: this.connected && activeEntry ? [activeEntry] : [],
      available_radios: this.getAvailableRadiosList(),
      saved_radios: Array.from(this.savedRadios.values()),
      historySync: this.lastHistorySyncResult,
      sfServersCount: this.sfServers.size,
    };
  }
}
