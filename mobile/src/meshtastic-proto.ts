/**
 * Zero-dependency bit-exact Meshtastic v2.x Protobuf Codec (`mesh.proto`, `channel.proto`, `telemetry.proto`).
 * Field tags and wire types verified directly against `meshtastic.protobuf.mesh_pb2`.
 */

export const PORTNUM = {
  TEXT_MESSAGE_APP: 1,
  POSITION_APP: 3,
  NODEINFO_APP: 4,
  ROUTING_APP: 5,
  ADMIN_APP: 6,
  TELEMETRY_APP: 67,
  STORE_FORWARD_APP: 65,
  TRACEROUTE_APP: 70,
  NEIGHBORINFO_APP: 71,
} as const;

export const NODELESS_CONFIG_ID = 69420;
export const BG_NODEDB_CONFIG_ID = 42100;
export const FULL_CONFIG_ID = 42069;

const ROLE_NAMES: Record<number, string> = {
  0: "CLIENT",
  1: "CLIENT_MUTE",
  2: "ROUTER",
  3: "ROUTER_CLIENT",
  4: "REPEATER",
  5: "TRACKER",
  6: "SENSOR",
  7: "TAK",
  8: "CLIENT_HIDDEN",
  9: "LOST_AND_FOUND",
  10: "TAK_TRACKER",
  11: "ROUTER_LATE",
  12: "CLIENT_BASE",
};

export function roleEnumToName(roleNum: number | undefined): string {
  if (roleNum === undefined) return "CLIENT";
  return ROLE_NAMES[roleNum] || "CLIENT";
}

const HW_MODEL_NAMES: Record<number, string> = {
  0: "UNSET",
  1: "TLORA_V2",
  2: "TLORA_V1",
  3: "TLORA_V2_1_1P6",
  4: "TBEAM",
  5: "HELTEC_V2_0",
  6: "TBEAM_V0P7",
  7: "T_ECHO",
  8: "TLORA_V1_1P3",
  9: "RAK4631",
  10: "HELTEC_V2_1",
  11: "HELTEC_V1",
  12: "LILYGO_TBEAM_S3_CORE",
  13: "RAK11200",
  14: "NANO_G1",
  15: "TLORA_V2_1_1P8",
  16: "TLORA_T3_S3",
  17: "NANO_G1_EXPLORER",
  18: "NANO_G2_ULTRA",
  21: "WIO_WM1110",
  25: "STATION_G1",
  26: "RAK11310",
  29: "CANARYONE",
  30: "RP2040_LORA",
  31: "STATION_G2",
  39: "DIY_V1",
  41: "DR_DEV",
  42: "M5STACK",
  43: "HELTEC_V3",
  44: "HELTEC_WSL_V3",
  47: "RPI_PICO",
  48: "HELTEC_WIRELESS_TRACKER",
  49: "HELTEC_WIRELESS_PAPER",
  50: "T_DECK",
  51: "T_WATCH_S3",
  52: "PICOMPUTER_S3",
  53: "HELTEC_HT62",
  57: "HELTEC_WIRELESS_PAPER_V1_0",
  58: "HELTEC_WIRELESS_TRACKER_V1_0",
  59: "UNPHONE",
  61: "CDEBYTE_EORA_S3",
  64: "RADIOMASTER_900_BANDIT_NANO",
  65: "HELTEC_CAPSULE_SENSOR_V3",
  66: "HELTEC_VISION_MASTER_T190",
  67: "HELTEC_VISION_MASTER_E213",
  68: "HELTEC_VISION_MASTER_E290",
  69: "HELTEC_MESH_NODE_T114",
  70: "SENSECAP_INDICATOR",
  71: "TRACKER_T1000_E",
  72: "RAK3172",
  73: "WIO_E5",
  81: "SEEED_XIAO_S3",
  84: "SEEED_SOLAR_NODE",
  88: "XIAO_NRF52_KIT",
  255: "PRIVATE_HW",
};

export function hwModelEnumToName(hw: number | string | undefined | null): string {
  if (hw === undefined || hw === null || hw === "") return "Meshtastic";
  if (typeof hw === "string") {
    const trimmed = hw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number.parseInt(trimmed, 10);
      return HW_MODEL_NAMES[n] || `HW_${n}`;
    }
    return trimmed || "Meshtastic";
  }
  if (hw === 0) return "Meshtastic";
  return HW_MODEL_NAMES[hw] || `HW_${hw}`;
}

export function numToNodeId(num: number): string {
  return "!" + (num >>> 0).toString(16).padStart(8, "0");
}

export function nodeIdToNum(idOrNum: string | number | null | undefined): number | null {
  if (idOrNum === null || idOrNum === undefined) return null;
  if (typeof idOrNum === "number") {
    return idOrNum > 0 ? idOrNum >>> 0 : null;
  }
  const s = String(idOrNum).trim().toLowerCase();
  if (!s) return null;
  if (s === "^all" || s === "all" || s === "broadcast") return 0xffffffff;
  if (s.startsWith("!")) {
    const parsed = Number.parseInt(s.slice(1), 16);
    return Number.isFinite(parsed) ? parsed >>> 0 : null;
  }
  if (/^[0-9a-f]{8}$/.test(s)) {
    return Number.parseInt(s, 16) >>> 0;
  }
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return n > 0 ? n >>> 0 : null;
  }
  return null;
}

class ProtoReader {
  private readonly view: DataView;
  public pos = 0;
  public readonly len: number;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.len = buf.byteLength;
  }

  eof(): boolean {
    return this.pos >= this.len;
  }

  readVarint32(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.len) {
      const b = this.buf[this.pos++];
      if (shift < 32) {
        result |= (b & 0x7f) << shift;
      }
      if ((b & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
      if (shift >= 70) throw new Error("Malformed varint");
    }
    throw new Error("Truncated varint");
  }

  readInt32Varint(): number {
    return this.readVarint32() | 0;
  }

  readTag(): { fieldNo: number; wireType: number } {
    const tag = this.readVarint32();
    return { fieldNo: tag >>> 3, wireType: tag & 0x07 };
  }

  readFixed32(): number {
    if (this.pos + 4 > this.len) throw new Error("Truncated fixed32");
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readSFixed32(): number {
    if (this.pos + 4 > this.len) throw new Error("Truncated sfixed32");
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat(): number {
    if (this.pos + 4 > this.len) throw new Error("Truncated float");
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readBytes(): Uint8Array {
    const n = this.readVarint32();
    if (this.pos + n > this.len) throw new Error("Truncated length-delimited field");
    const sub = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return sub;
  }

  readString(): string {
    return new TextDecoder("utf-8", { fatal: false }).decode(this.readBytes());
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarint32();
        break;
      case 1:
        if (this.pos + 8 > this.len) throw new Error("Truncated fixed64");
        this.pos += 8;
        break;
      case 2: {
        const n = this.readVarint32();
        if (this.pos + n > this.len) throw new Error("Truncated bytes skip");
        this.pos += n;
        break;
      }
      case 5:
        if (this.pos + 4 > this.len) throw new Error("Truncated fixed32 skip");
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported protobuf wireType: ${wireType}`);
    }
  }
}

class ProtoWriter {
  private readonly chunks: number[] = [];

  writeRawVarint(val: number): void {
    let v = val >>> 0;
    while (v > 0x7f) {
      this.chunks.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    this.chunks.push(v & 0x7f);
  }

  writeTag(fieldNo: number, wireType: number): void {
    this.writeRawVarint((fieldNo << 3) | (wireType & 0x07));
  }

  writeVarintField(fieldNo: number, val: number): void {
    this.writeTag(fieldNo, 0);
    this.writeRawVarint(val >>> 0);
  }

  writeInt32Field(fieldNo: number, val: number): void {
    this.writeTag(fieldNo, 0);
    const n = val | 0;
    if (n >= 0) {
      this.writeRawVarint(n);
    } else {
      // Standard protobuf negative int32: 10-byte sign-extended 64-bit two's-complement varint
      let lo = n >>> 0;
      let hi = 0xffffffff;
      for (let i = 0; i < 9; i++) {
        this.chunks.push((lo & 0x7f) | 0x80);
        lo = ((lo >>> 7) | ((hi & 0x7f) << 25)) >>> 0;
        hi >>>= 7;
      }
      this.chunks.push(0x01);
    }
  }

  writeBoolField(fieldNo: number, val: boolean): void {
    this.writeVarintField(fieldNo, val ? 1 : 0);
  }

  writeFixed32Field(fieldNo: number, val: number): void {
    this.writeTag(fieldNo, 5);
    const u = val >>> 0;
    this.chunks.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
  }

  writeSfixed32Field(fieldNo: number, val: number): void {
    this.writeTag(fieldNo, 5);
    const buf = new ArrayBuffer(4);
    new DataView(buf).setInt32(0, val | 0, true);
    const bytes = new Uint8Array(buf);
    this.chunks.push(bytes[0], bytes[1], bytes[2], bytes[3]);
  }

  writeFloatField(fieldNo: number, val: number): void {
    this.writeTag(fieldNo, 5);
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, val, true);
    const bytes = new Uint8Array(buf);
    this.chunks.push(bytes[0], bytes[1], bytes[2], bytes[3]);
  }

  writeBytesField(fieldNo: number, bytes: Uint8Array): void {
    this.writeTag(fieldNo, 2);
    this.writeRawVarint(bytes.byteLength);
    for (let i = 0; i < bytes.byteLength; i++) {
      this.chunks.push(bytes[i]);
    }
  }

  writeStringField(fieldNo: number, str: string): void {
    this.writeBytesField(fieldNo, new TextEncoder().encode(str));
  }

  finish(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

export interface DecodedUser {
  id?: string;
  longName?: string;
  shortName?: string;
  hwModel?: string;
  hwModelNum?: number;
  isLicensed?: boolean;
  isUnmessagable?: boolean;
  role?: string;
  publicKey?: string;
}

export interface DeviceMetadataRecord {
  firmwareVersion?: string;
  deviceStateVersion?: number;
  hwModel?: string;
  hasWifi?: boolean;
  hasBluetooth?: boolean;
  hasEthernet?: boolean;
  hasRemoteHardware?: boolean;
  hasPKC?: boolean;
  canShutdown?: boolean;
}

export interface DecodedAdminMessage {
  sessionPasskey?: Uint8Array;
  channel?: ChannelDetailRecord;
  channelRaw?: Uint8Array;
  owner?: DecodedUser;
  configSubTag?: number;
  configFromRadioBytes?: Uint8Array;
  moduleSubTag?: number;
  moduleFromRadioBytes?: Uint8Array;
  cannedMessages?: string;
  metadata?: DeviceMetadataRecord;
  metadataFromRadioBytes?: Uint8Array;
}

export interface DecodedPosition {
  lat?: number;
  lon?: number;
  altitude?: number;
  time?: number;
  satsInView?: number;
  precisionBits?: number;
}

export interface DecodedDeviceMetrics {
  batteryLevel?: number;
  voltage?: number;
  channelUtilization?: number;
  airUtilTx?: number;
  uptimeSeconds?: number;
}

export interface DecodedPowerMetrics {
  ch1Voltage?: number;
  ch1Current?: number;
  ch2Voltage?: number;
  ch2Current?: number;
  ch3Voltage?: number;
  ch3Current?: number;
}

export interface DecodedEnvironmentMetrics {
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

export interface DecodedNodeInfo {
  num: number;
  id: string;
  user?: DecodedUser;
  position?: DecodedPosition;
  snr?: number;
  lastHeard?: number;
  deviceMetrics?: DecodedDeviceMetrics;
  channel?: number;
  viaMqtt?: boolean;
  hopsAway?: number;
  isFavorite?: boolean;
  isIgnored?: boolean;
  isKeyManuallyVerified?: boolean;
}

export interface DecodedRouteDiscovery {
  route: number[];
  snrTowards: number[];
  routeBack: number[];
  snrBack: number[];
}

export interface DecodedChannel {
  index: number;
  name: string;
  role: number;
}

export interface DecodedNeighborInfo {
  nodeId: number;
  neighbors: Array<{ nodeId: number; snr?: number }>;
}

export const STORE_FORWARD_RR = {
  UNSET: 0,
  ROUTER_ERROR: 1,
  ROUTER_HEARTBEAT: 2,
  ROUTER_PING: 3,
  ROUTER_PONG: 4,
  ROUTER_BUSY: 5,
  ROUTER_HISTORY: 6,
  ROUTER_STATS: 7,
  ROUTER_TEXT_DIRECT: 8,
  ROUTER_TEXT_BROADCAST: 9,
  CLIENT_ERROR: 64,
  CLIENT_HISTORY: 65,
  CLIENT_STATS: 66,
  CLIENT_PING: 67,
  CLIENT_PONG: 68,
  CLIENT_ABORT: 106,
} as const;

export interface DecodedStoreForwardStats {
  messagesTotal?: number;
  messagesSaved?: number;
  messagesMax?: number;
  upTime?: number;
  requests?: number;
  requestsHistory?: number;
  heartbeat?: boolean;
  returnMax?: number;
  returnWindow?: number;
}

export interface DecodedStoreForwardHistory {
  historyMessages?: number;
  window?: number;
  lastRequest?: number;
}

export interface DecodedStoreForwardHeartbeat {
  period?: number;
  secondary?: number;
}

export interface DecodedStoreForward {
  rr: number;
  stats?: DecodedStoreForwardStats;
  history?: DecodedStoreForwardHistory;
  heartbeat?: DecodedStoreForwardHeartbeat;
  text?: string;
}

export interface DecodedMeshPacket {
  from: number;
  to: number;
  channel: number;
  id: number;
  rxTime?: number;
  rxSnr?: number;
  rxRssi?: number;
  hopLimit?: number;
  hopStart?: number;
  viaMqtt?: boolean;
  relayNode?: number;
  portnum?: number;
  requestId?: number;
  replyId?: number;
  wantResponse?: boolean;
  text?: string;
  user?: DecodedUser;
  position?: DecodedPosition;
  deviceMetrics?: DecodedDeviceMetrics;
  environmentMetrics?: DecodedEnvironmentMetrics;
  powerMetrics?: DecodedPowerMetrics;
  routeDiscovery?: DecodedRouteDiscovery;
  neighborInfo?: DecodedNeighborInfo;
  storeForward?: DecodedStoreForward;
  adminMessage?: DecodedAdminMessage;
  routingError?: number;
}

export interface DecodedFromRadio {
  id?: number;
  myNodeNum?: number;
  nodedbCount?: number;
  configCompleteId?: number;
  rebooted?: boolean;
  nodeInfo?: DecodedNodeInfo;
  channel?: DecodedChannel;
  metadata?: DeviceMetadataRecord;
  packet?: DecodedMeshPacket;
}

function decodeUser(bytes: Uint8Array): DecodedUser {
  const r = new ProtoReader(bytes);
  const out: DecodedUser = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 2) out.id = r.readString();
    else if (fieldNo === 2 && wireType === 2) out.longName = r.readString();
    else if (fieldNo === 3 && wireType === 2) out.shortName = r.readString();
    else if (fieldNo === 5 && wireType === 0) {
      const hm = r.readVarint32();
      out.hwModelNum = hm;
      out.hwModel = hwModelEnumToName(hm);
    }
    else if (fieldNo === 6 && wireType === 0) out.isLicensed = r.readVarint32() !== 0;
    else if (fieldNo === 7 && wireType === 0) out.role = roleEnumToName(r.readVarint32());
    else if (fieldNo === 8 && wireType === 2) {
      const pk = r.readBytes();
      if (pk.byteLength > 0) out.publicKey = bytesToB64(pk);
    }
    else if (fieldNo === 9 && wireType === 0) out.isUnmessagable = r.readVarint32() !== 0;
    else r.skip(wireType);
  }
  return out;
}

export function decodeDeviceMetadata(bytes: Uint8Array): DeviceMetadataRecord {
  const r = new ProtoReader(bytes);
  const out: DeviceMetadataRecord = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 2) out.firmwareVersion = r.readString();
    else if (fieldNo === 2 && wireType === 0) out.deviceStateVersion = r.readVarint32();
    else if (fieldNo === 3 && wireType === 0) out.canShutdown = r.readVarint32() !== 0;
    else if (fieldNo === 4 && wireType === 0) out.hasWifi = r.readVarint32() !== 0;
    else if (fieldNo === 5 && wireType === 0) out.hasBluetooth = r.readVarint32() !== 0;
    else if (fieldNo === 6 && wireType === 0) out.hasEthernet = r.readVarint32() !== 0;
    else if (fieldNo === 9 && wireType === 0) out.hwModel = hwModelEnumToName(r.readVarint32());
    else if (fieldNo === 10 && wireType === 0) out.hasRemoteHardware = r.readVarint32() !== 0;
    else if (fieldNo === 11 && wireType === 0) out.hasPKC = r.readVarint32() !== 0;
    else r.skip(wireType);
  }
  return out;
}

function wrapAsFromRadioField(fieldNo: number, subBytes: Uint8Array, seqId = 1): Uint8Array {
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(fieldNo, subBytes);
  return fr.finish();
}

function peekFirstSubTag(bytes: Uint8Array): number | undefined {
  const r = new ProtoReader(bytes);
  try {
    if (!r.eof()) {
      return r.readTag().fieldNo;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export function decodeAdminResponse(bytes: Uint8Array): DecodedAdminMessage {
  const r = new ProtoReader(bytes);
  const out: DecodedAdminMessage = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 101 && wireType === 2) {
      out.sessionPasskey = new Uint8Array(r.readBytes());
    } else if (fieldNo === 2 && wireType === 2) {
      const chRaw = new Uint8Array(r.readBytes());
      out.channelRaw = chRaw;
      out.channel = decodeChannelDetail(chRaw, false);
    } else if (fieldNo === 4 && wireType === 2) {
      out.owner = decodeUser(r.readBytes());
    } else if (fieldNo === 6 && wireType === 2) {
      const cfgRaw = new Uint8Array(r.readBytes());
      out.configSubTag = peekFirstSubTag(cfgRaw);
      out.configFromRadioBytes = wrapAsFromRadioField(5, cfgRaw);
    } else if (fieldNo === 8 && wireType === 2) {
      const modRaw = new Uint8Array(r.readBytes());
      out.moduleSubTag = peekFirstSubTag(modRaw);
      out.moduleFromRadioBytes = wrapAsFromRadioField(9, modRaw);
    } else if (fieldNo === 11 && wireType === 2) {
      out.cannedMessages = r.readString();
    } else if (fieldNo === 13 && wireType === 2) {
      const mdRaw = new Uint8Array(r.readBytes());
      out.metadata = decodeDeviceMetadata(mdRaw);
      out.metadataFromRadioBytes = wrapAsFromRadioField(13, mdRaw);
    } else {
      r.skip(wireType);
    }
  }
  return out;
}

function decodePosition(bytes: Uint8Array): DecodedPosition {
  const r = new ProtoReader(bytes);
  const out: DecodedPosition = {};
  let latI: number | undefined;
  let lonI: number | undefined;
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 5) latI = r.readSFixed32();
    else if (fieldNo === 2 && wireType === 5) lonI = r.readSFixed32();
    else if (fieldNo === 3 && wireType === 0) out.altitude = r.readInt32Varint();
    else if (fieldNo === 4 && wireType === 5) out.time = r.readFixed32();
    else if (fieldNo === 19 && wireType === 0) out.satsInView = r.readVarint32();
    else if (fieldNo === 23 && wireType === 0) out.precisionBits = r.readVarint32();
    else r.skip(wireType);
  }
  if (latI !== undefined && lonI !== undefined && !(latI === 0 && lonI === 0)) {
    out.lat = latI * 1e-7;
    out.lon = lonI * 1e-7;
  }
  return out;
}

function decodeDeviceMetrics(bytes: Uint8Array): DecodedDeviceMetrics {
  const r = new ProtoReader(bytes);
  const out: DecodedDeviceMetrics = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 0) out.batteryLevel = r.readVarint32();
    else if (fieldNo === 2 && wireType === 5) out.voltage = r.readFloat();
    else if (fieldNo === 3 && wireType === 5) out.channelUtilization = r.readFloat();
    else if (fieldNo === 4 && wireType === 5) out.airUtilTx = r.readFloat();
    else if (fieldNo === 5 && wireType === 0) out.uptimeSeconds = r.readVarint32();
    else r.skip(wireType);
  }
  return out;
}

function decodePowerMetrics(bytes: Uint8Array): DecodedPowerMetrics {
  const r = new ProtoReader(bytes);
  const out: DecodedPowerMetrics = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 5) out.ch1Voltage = r.readFloat();
    else if (fieldNo === 2 && wireType === 5) out.ch1Current = r.readFloat();
    else if (fieldNo === 3 && wireType === 5) out.ch2Voltage = r.readFloat();
    else if (fieldNo === 4 && wireType === 5) out.ch2Current = r.readFloat();
    else if (fieldNo === 5 && wireType === 5) out.ch3Voltage = r.readFloat();
    else if (fieldNo === 6 && wireType === 5) out.ch3Current = r.readFloat();
    else r.skip(wireType);
  }
  return out;
}

export function decodeEnvironmentMetrics(bytes: Uint8Array): DecodedEnvironmentMetrics {
  const r = new ProtoReader(bytes);
  const out: DecodedEnvironmentMetrics = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.temperature = v;
    } else if (fieldNo === 2 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.relativeHumidity = v;
    } else if (fieldNo === 3 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.barometricPressure = v;
    } else if (fieldNo === 4 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.gasResistance = v;
    } else if (fieldNo === 5 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.voltage = v;
    } else if (fieldNo === 6 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.current = v;
    } else if (fieldNo === 7 && wireType === 0) {
      out.iaq = r.readVarint32();
    } else if (fieldNo === 9 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.lux = v;
    } else if (fieldNo === 13 && wireType === 0) {
      out.windDirection = r.readVarint32();
    } else if (fieldNo === 14 && wireType === 5) {
      const v = r.readFloat();
      if (Number.isFinite(v)) out.windSpeed = v;
    } else {
      r.skip(wireType);
    }
  }
  return out;
}

function decodeTelemetry(bytes: Uint8Array): { dm?: DecodedDeviceMetrics; em?: DecodedEnvironmentMetrics; pm?: DecodedPowerMetrics } {
  const r = new ProtoReader(bytes);
  let dm: DecodedDeviceMetrics | undefined;
  let em: DecodedEnvironmentMetrics | undefined;
  let pm: DecodedPowerMetrics | undefined;
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 2 && wireType === 2) dm = decodeDeviceMetrics(r.readBytes());
    else if (fieldNo === 3 && wireType === 2) em = decodeEnvironmentMetrics(r.readBytes());
    else if (fieldNo === 5 && wireType === 2) pm = decodePowerMetrics(r.readBytes());
    else r.skip(wireType);
  }
  return { dm, em, pm };
}

function decodeRouteDiscovery(bytes: Uint8Array): DecodedRouteDiscovery {
  const r = new ProtoReader(bytes);
  const out: DecodedRouteDiscovery = {
    route: [],
    snrTowards: [],
    routeBack: [],
    snrBack: [],
  };
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1) {
      if (wireType === 5) out.route.push(r.readFixed32());
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) out.route.push(sub.readFixed32());
      } else r.skip(wireType);
    } else if (fieldNo === 2) {
      if (wireType === 0) out.snrTowards.push(r.readInt32Varint() * 0.25);
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) out.snrTowards.push(sub.readInt32Varint() * 0.25);
      } else r.skip(wireType);
    } else if (fieldNo === 3) {
      if (wireType === 5) out.routeBack.push(r.readFixed32());
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) out.routeBack.push(sub.readFixed32());
      } else r.skip(wireType);
    } else if (fieldNo === 4) {
      if (wireType === 0) out.snrBack.push(r.readInt32Varint() * 0.25);
      else if (wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) out.snrBack.push(sub.readInt32Varint() * 0.25);
      } else r.skip(wireType);
    } else {
      r.skip(wireType);
    }
  }
  return out;
}

function decodeNeighborInfo(bytes: Uint8Array): DecodedNeighborInfo {
  const r = new ProtoReader(bytes);
  const out: DecodedNeighborInfo = { nodeId: 0, neighbors: [] };
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 0) out.nodeId = r.readVarint32();
    else if (fieldNo === 4 && wireType === 2) {
      const sub = new ProtoReader(r.readBytes());
      let nId = 0;
      let snr: number | undefined;
      while (!sub.eof()) {
        const nt = sub.readTag();
        if (nt.fieldNo === 1 && nt.wireType === 0) nId = sub.readVarint32();
        else if (nt.fieldNo === 2 && nt.wireType === 5) snr = sub.readFloat();
        else sub.skip(nt.wireType);
      }
      if (nId) out.neighbors.push({ nodeId: nId, snr });
    } else {
      r.skip(wireType);
    }
  }
  return out;
}

function decodeNodeInfo(bytes: Uint8Array): DecodedNodeInfo {
  const r = new ProtoReader(bytes);
  let num = 0;
  let user: DecodedUser | undefined;
  let position: DecodedPosition | undefined;
  let snr: number | undefined;
  let lastHeard: number | undefined;
  let deviceMetrics: DecodedDeviceMetrics | undefined;
  let channel: number | undefined;
  let viaMqtt: boolean | undefined;
  let hopsAway: number | undefined;
  let isFavorite: boolean | undefined;
  let isIgnored: boolean | undefined;
  let isKeyManuallyVerified: boolean | undefined;

  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 0) num = r.readVarint32();
    else if (fieldNo === 2 && wireType === 2) user = decodeUser(r.readBytes());
    else if (fieldNo === 3 && wireType === 2) position = decodePosition(r.readBytes());
    else if (fieldNo === 4 && wireType === 5) snr = r.readFloat();
    else if (fieldNo === 5 && wireType === 5) lastHeard = r.readFixed32();
    else if (fieldNo === 6 && wireType === 2) deviceMetrics = decodeDeviceMetrics(r.readBytes());
    else if (fieldNo === 7 && wireType === 0) channel = r.readVarint32();
    else if (fieldNo === 8 && wireType === 0) viaMqtt = r.readVarint32() !== 0;
    else if (fieldNo === 9 && wireType === 0) hopsAway = r.readVarint32();
    else if (fieldNo === 10 && wireType === 0) isFavorite = r.readVarint32() !== 0;
    else if (fieldNo === 11 && wireType === 0) isIgnored = r.readVarint32() !== 0;
    else if (fieldNo === 12 && wireType === 0) isKeyManuallyVerified = r.readVarint32() !== 0;
    else r.skip(wireType);
  }
  const id = (user?.id && user.id.startsWith("!")) ? user.id.toLowerCase() : numToNodeId(num);
  return {
    num,
    id,
    user,
    position,
    snr,
    lastHeard,
    deviceMetrics,
    channel,
    viaMqtt,
    hopsAway,
    isFavorite,
    isIgnored,
    isKeyManuallyVerified,
  };
}

function decodeChannel(bytes: Uint8Array): DecodedChannel {
  const r = new ProtoReader(bytes);
  let index = 0;
  let name = "";
  let role = 0;
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 0) index = r.readInt32Varint();
    else if (fieldNo === 2 && wireType === 2) {
      const sr = new ProtoReader(r.readBytes());
      while (!sr.eof()) {
        const st = sr.readTag();
        if (st.fieldNo === 3 && st.wireType === 2) name = sr.readString();
        else sr.skip(st.wireType);
      }
    } else if (fieldNo === 3 && wireType === 0) {
      role = r.readVarint32();
    } else {
      r.skip(wireType);
    }
  }
  return { index, name, role };
}

function decodeMeshPacket(bytes: Uint8Array): DecodedMeshPacket {
  const r = new ProtoReader(bytes);
  const pkt: DecodedMeshPacket = { from: 0, to: 0, channel: 0, id: 0 };
  let decodedBytes: Uint8Array | undefined;

  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 5) pkt.from = r.readFixed32();
    else if (fieldNo === 2 && wireType === 5) pkt.to = r.readFixed32();
    else if (fieldNo === 3 && wireType === 0) pkt.channel = r.readVarint32();
    else if (fieldNo === 4 && wireType === 2) decodedBytes = r.readBytes();
    else if (fieldNo === 6 && wireType === 5) pkt.id = r.readFixed32();
    else if (fieldNo === 7 && wireType === 5) pkt.rxTime = r.readFixed32();
    else if (fieldNo === 8 && wireType === 5) pkt.rxSnr = r.readFloat();
    else if (fieldNo === 9 && wireType === 0) pkt.hopLimit = r.readVarint32();
    else if (fieldNo === 12 && wireType === 0) pkt.rxRssi = r.readInt32Varint();
    else if (fieldNo === 14 && wireType === 0) pkt.viaMqtt = r.readVarint32() !== 0;
    else if (fieldNo === 15 && wireType === 0) pkt.hopStart = r.readVarint32();
    else if (fieldNo === 19 && wireType === 0) pkt.relayNode = r.readVarint32();
    else r.skip(wireType);
  }

  if (decodedBytes) {
    const dr = new ProtoReader(decodedBytes);
    let payload: Uint8Array | undefined;
    while (!dr.eof()) {
      const { fieldNo, wireType } = dr.readTag();
      if (fieldNo === 1 && wireType === 0) pkt.portnum = dr.readVarint32();
      else if (fieldNo === 2 && wireType === 2) payload = dr.readBytes();
      else if (fieldNo === 3 && wireType === 0) pkt.wantResponse = dr.readVarint32() !== 0;
      else if (fieldNo === 6 && wireType === 5) pkt.requestId = dr.readFixed32();
      else if (fieldNo === 7 && wireType === 5) pkt.replyId = dr.readFixed32();
      else dr.skip(wireType);
    }

    if (payload && pkt.portnum !== undefined) {
      try {
        if (pkt.portnum === PORTNUM.TEXT_MESSAGE_APP) {
          pkt.text = new TextDecoder("utf-8", { fatal: false }).decode(payload);
        } else if (pkt.portnum === PORTNUM.POSITION_APP) {
          pkt.position = decodePosition(payload);
        } else if (pkt.portnum === PORTNUM.NODEINFO_APP) {
          pkt.user = decodeUser(payload);
        } else if (pkt.portnum === PORTNUM.TELEMETRY_APP) {
          const tel = decodeTelemetry(payload);
          pkt.deviceMetrics = tel.dm;
          pkt.environmentMetrics = tel.em;
          pkt.powerMetrics = tel.pm;
        } else if (pkt.portnum === PORTNUM.TRACEROUTE_APP) {
          pkt.routeDiscovery = decodeRouteDiscovery(payload);
        } else if (pkt.portnum === PORTNUM.NEIGHBORINFO_APP) {
          pkt.neighborInfo = decodeNeighborInfo(payload);
        } else if (pkt.portnum === PORTNUM.STORE_FORWARD_APP) {
          const sfr = new ProtoReader(payload);
          let rr = 0;
          let sfStats: DecodedStoreForwardStats | undefined;
          let sfHistory: DecodedStoreForwardHistory | undefined;
          let sfHeartbeat: DecodedStoreForwardHeartbeat | undefined;
          let sfText: string | undefined;
          while (!sfr.eof()) {
            const sft = sfr.readTag();
            if (sft.fieldNo === 1 && sft.wireType === 0) {
              rr = sfr.readVarint32();
            } else if (sft.fieldNo === 2 && sft.wireType === 2) {
              const sr = new ProtoReader(sfr.readBytes());
              const st: DecodedStoreForwardStats = {};
              while (!sr.eof()) {
                const t = sr.readTag();
                if (t.fieldNo === 1 && t.wireType === 0) st.messagesTotal = sr.readVarint32();
                else if (t.fieldNo === 2 && t.wireType === 0) st.messagesSaved = sr.readVarint32();
                else if (t.fieldNo === 3 && t.wireType === 0) st.messagesMax = sr.readVarint32();
                else if (t.fieldNo === 4 && t.wireType === 0) st.upTime = sr.readVarint32();
                else if (t.fieldNo === 5 && t.wireType === 0) st.requests = sr.readVarint32();
                else if (t.fieldNo === 6 && t.wireType === 0) st.requestsHistory = sr.readVarint32();
                else if (t.fieldNo === 7 && t.wireType === 0) st.heartbeat = sr.readVarint32() !== 0;
                else if (t.fieldNo === 8 && t.wireType === 0) st.returnMax = sr.readVarint32();
                else if (t.fieldNo === 9 && t.wireType === 0) st.returnWindow = sr.readVarint32();
                else sr.skip(t.wireType);
              }
              sfStats = st;
            } else if (sft.fieldNo === 3 && sft.wireType === 2) {
              const hr = new ProtoReader(sfr.readBytes());
              const h: DecodedStoreForwardHistory = {};
              while (!hr.eof()) {
                const t = hr.readTag();
                if (t.fieldNo === 1 && t.wireType === 0) h.historyMessages = hr.readVarint32();
                else if (t.fieldNo === 2 && t.wireType === 0) h.window = hr.readVarint32();
                else if (t.fieldNo === 3 && t.wireType === 0) h.lastRequest = hr.readVarint32();
                else hr.skip(t.wireType);
              }
              sfHistory = h;
            } else if (sft.fieldNo === 4 && sft.wireType === 2) {
              const hbr = new ProtoReader(sfr.readBytes());
              const hb: DecodedStoreForwardHeartbeat = {};
              while (!hbr.eof()) {
                const t = hbr.readTag();
                if (t.fieldNo === 1 && t.wireType === 0) hb.period = hbr.readVarint32();
                else if (t.fieldNo === 2 && t.wireType === 0) hb.secondary = hbr.readVarint32();
                else hbr.skip(t.wireType);
              }
              sfHeartbeat = hb;
            } else if (sft.fieldNo === 5 && sft.wireType === 2) {
              sfText = new TextDecoder("utf-8", { fatal: false }).decode(sfr.readBytes());
            } else {
              sfr.skip(sft.wireType);
            }
          }
          pkt.storeForward = {
            rr,
            ...(sfStats ? { stats: sfStats } : {}),
            ...(sfHistory ? { history: sfHistory } : {}),
            ...(sfHeartbeat ? { heartbeat: sfHeartbeat } : {}),
            ...(sfText !== undefined ? { text: sfText } : {}),
          };
        } else if (pkt.portnum === PORTNUM.ADMIN_APP) {
          pkt.adminMessage = decodeAdminResponse(payload);
        } else if (pkt.portnum === PORTNUM.ROUTING_APP) {
          const rr = new ProtoReader(payload);
          let errCode = 0;
          while (!rr.eof()) {
            const rt = rr.readTag();
            if (rt.fieldNo === 3 && rt.wireType === 0) errCode = rr.readVarint32();
            else rr.skip(rt.wireType);
          }
          pkt.routingError = errCode;
        }
      } catch {
        /* ignore malformed app payload */
      }
    }
  }
  return pkt;
}

export function decodeFromRadio(bytes: Uint8Array): DecodedFromRadio {
  const r = new ProtoReader(bytes);
  const out: DecodedFromRadio = {};
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 1 && wireType === 0) out.id = r.readVarint32();
    else if (fieldNo === 2 && wireType === 2) out.packet = decodeMeshPacket(r.readBytes());
    else if (fieldNo === 3 && wireType === 2) {
      const mr = new ProtoReader(r.readBytes());
      while (!mr.eof()) {
        const mt = mr.readTag();
        if (mt.fieldNo === 1 && mt.wireType === 0) out.myNodeNum = mr.readVarint32();
        else if (mt.fieldNo === 15 && mt.wireType === 0) out.nodedbCount = mr.readVarint32();
        else mr.skip(mt.wireType);
      }
    } else if (fieldNo === 4 && wireType === 2) out.nodeInfo = decodeNodeInfo(r.readBytes());
    else if (fieldNo === 7 && wireType === 0) out.configCompleteId = r.readVarint32();
    else if (fieldNo === 8 && wireType === 0) out.rebooted = r.readVarint32() !== 0;
    else if (fieldNo === 10 && wireType === 2) out.channel = decodeChannel(r.readBytes());
    else if (fieldNo === 13 && wireType === 2) out.metadata = decodeDeviceMetadata(r.readBytes());
    else r.skip(wireType);
  }
  return out;
}

export function encodeToRadioWantConfig(configId: number): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(3, configId >>> 0);
  return w.finish();
}

export function encodeToRadioHeartbeat(): Uint8Array {
  const w = new ProtoWriter();
  w.writeBytesField(7, new Uint8Array(0));
  return w.finish();
}

export function encodeTraceroutePacket(
  fromNum: number,
  destNum: number,
  packetId: number,
  hopLimit = 7
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TRACEROUTE_APP);
  dataW.writeBytesField(2, new Uint8Array(0)); // empty RouteDiscovery message
  dataW.writeBoolField(3, true); // want_response = true

  const pktW = new ProtoWriter();
  if (fromNum > 0) pktW.writeFixed32Field(1, fromNum >>> 0);
  pktW.writeFixed32Field(2, destNum >>> 0);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, hopLimit);
  pktW.writeBoolField(10, false); // want_ack = false (matches mesh_talker.py line 2283)

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

export function encodeStoreForwardHistoryRequest(
  fromNum: number,
  packetId: number,
  windowMin = 1440,
  maxMessages = 100,
  channel = 0,
  destNum: number,
  lastRequest = 0
): Uint8Array {
  const targetDest = destNum >>> 0;
  if (targetDest === 0 || targetDest === 0xffffffff) {
    throw new Error("Store & Forward CLIENT_HISTORY must target a unicast S&F server node (never broadcast ^all)");
  }

  // StoreAndForward.History { history_messages: 1, window: 2, last_request: 3 }
  const histW = new ProtoWriter();
  histW.writeVarintField(1, Math.max(0, Math.round(maxMessages)) >>> 0);
  histW.writeVarintField(2, Math.max(0, Math.round(windowMin)) >>> 0);
  if (lastRequest > 0) {
    histW.writeVarintField(3, lastRequest >>> 0);
  }

  // StoreAndForward { rr: CLIENT_HISTORY (65), history: 3 }
  const sfW = new ProtoWriter();
  sfW.writeVarintField(1, STORE_FORWARD_RR.CLIENT_HISTORY);
  sfW.writeBytesField(3, histW.finish());

  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.STORE_FORWARD_APP);
  dataW.writeBytesField(2, sfW.finish());
  dataW.writeBoolField(3, false);

  const pktW = new ProtoWriter();
  if (fromNum > 0) pktW.writeFixed32Field(1, fromNum >>> 0);
  pktW.writeFixed32Field(2, targetDest);
  if (channel > 0) pktW.writeVarintField(3, channel >>> 0);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, 3);
  pktW.writeBoolField(10, false);

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

export function encodePositionRequestPacket(
  destNum: number,
  packetId: number,
  hopLimit = 5
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.POSITION_APP);
  dataW.writeBytesField(2, new Uint8Array(0)); // empty Position request
  dataW.writeBoolField(3, true); // want_response = true

  const pktW = new ProtoWriter();
  pktW.writeFixed32Field(2, destNum >>> 0);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, hopLimit);
  pktW.writeBoolField(10, false);

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

export function encodeTextMessagePacket(
  fromNum: number,
  destNum: number,
  channel: number,
  text: string,
  packetId: number,
  hopLimit = 7,
  replyId?: number
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TEXT_MESSAGE_APP);
  dataW.writeStringField(2, text);
  if (replyId && replyId > 0) {
    dataW.writeFixed32Field(7, replyId >>> 0);
  }

  const pktW = new ProtoWriter();
  if (fromNum > 0) pktW.writeFixed32Field(1, fromNum >>> 0);
  pktW.writeFixed32Field(2, destNum >>> 0);
  if (channel > 0) pktW.writeVarintField(3, channel);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, hopLimit);
  pktW.writeBoolField(10, true);

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

/** Frame raw protobuf bytes in Meshtastic 0x94 0xC3 TCP/Serial stream header. */
export function frameStreamPacket(protoBytes: Uint8Array): Uint8Array {
  const len = protoBytes.byteLength;
  const out = new Uint8Array(4 + len);
  out[0] = 0x94;
  out[1] = 0xc3;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(protoBytes, 4);
  return out;
}

export interface RawFromRadioInspection {
  variant:
    | "packet"
    | "my_info"
    | "node_info"
    | "config"
    | "config_complete_id"
    | "module_config"
    | "channel"
    | "queue_status"
    | "metadata"
    | "client_notification"
    | "deviceui"
    | "other";
  subTag?: number;
  nodeNum?: number;
  channelIndex?: number;
}

export function inspectFromRadioRaw(bytes: Uint8Array): RawFromRadioInspection {
  const r = new ProtoReader(bytes);
  let out: RawFromRadioInspection = { variant: "other" };
  try {
    while (!r.eof()) {
      const { fieldNo, wireType } = r.readTag();
      if (fieldNo === 1 && wireType === 0) {
        r.readVarint32();
      } else if (fieldNo === 2 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "packet" };
      } else if (fieldNo === 3 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "my_info" };
      } else if (fieldNo === 4 && wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        let num = 0;
        while (!sub.eof()) {
          const st = sub.readTag();
          if (st.fieldNo === 1 && st.wireType === 0) num = sub.readVarint32();
          else sub.skip(st.wireType);
        }
        out = { variant: "node_info", nodeNum: num };
      } else if (fieldNo === 5 && wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        let subTag = 0;
        if (!sub.eof()) {
          subTag = sub.readTag().fieldNo;
        }
        out = { variant: "config", subTag };
      } else if (fieldNo === 7 && wireType === 0) {
        r.readVarint32();
        out = { variant: "config_complete_id" };
      } else if (fieldNo === 9 && wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        let subTag = 0;
        if (!sub.eof()) {
          subTag = sub.readTag().fieldNo;
        }
        out = { variant: "module_config", subTag };
      } else if (fieldNo === 10 && wireType === 2) {
        const sub = new ProtoReader(r.readBytes());
        let idx = 0;
        while (!sub.eof()) {
          const st = sub.readTag();
          if (st.fieldNo === 1 && st.wireType === 0) idx = sub.readInt32Varint();
          else sub.skip(st.wireType);
        }
        out = { variant: "channel", channelIndex: idx };
      } else if (fieldNo === 11 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "queue_status" };
      } else if (fieldNo === 13 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "metadata" };
      } else if (fieldNo === 16 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "client_notification" };
      } else if (fieldNo === 17 && wireType === 2) {
        r.skip(wireType);
        out = { variant: "deviceui" };
      } else {
        r.skip(wireType);
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

/** Rewrite top-level field 1 (`id`) on a raw FromRadio message while keeping a single valid payload variant for sdk-kmp eRe(). */
export function rewriteFromRadioSeq(bytes: Uint8Array, seqId: number): Uint8Array {
  const r = new ProtoReader(bytes);
  const keptSlices: Uint8Array[] = [];
  try {
    while (!r.eof()) {
      const fieldStart = r.pos;
      const { fieldNo, wireType } = r.readTag();
      r.skip(wireType);
      if (fieldNo !== 1) {
        keptSlices.push(bytes.subarray(fieldStart, r.pos));
      }
    }
  } catch {
    return encodeFromRadioQueueStatus(seqId);
  }
  if (keptSlices.length === 0) {
    return encodeFromRadioQueueStatus(seqId);
  }
  const singlePayload = keptSlices[keptSlices.length - 1];
  const head = new ProtoWriter();
  head.writeVarintField(1, seqId >>> 0);
  const headBytes = head.finish();
  const out = new Uint8Array(headBytes.byteLength + singlePayload.byteLength);
  out.set(headBytes, 0);
  out.set(singlePayload, headBytes.byteLength);
  return out;
}

export interface DecodedToRadio {
  wantConfigId?: number;
  disconnect?: boolean;
  heartbeat?: boolean;
  packet?: DecodedMeshPacket;
}

export function decodeToRadio(bytes: Uint8Array): DecodedToRadio {
  const r = new ProtoReader(bytes);
  const out: DecodedToRadio = {};
  try {
    while (!r.eof()) {
      const { fieldNo, wireType } = r.readTag();
      if (fieldNo === 1 && wireType === 2) {
        out.packet = decodeMeshPacket(r.readBytes());
      } else if (fieldNo === 3 && wireType === 0) {
        out.wantConfigId = r.readVarint32();
      } else if (fieldNo === 4 && wireType === 0) {
        out.disconnect = r.readVarint32() !== 0;
      } else if (fieldNo === 7 && wireType === 2) {
        r.skip(wireType);
        out.heartbeat = true;
      } else {
        r.skip(wireType);
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

export function encodeFromRadioMyInfo(seqId: number, myNodeNum: number): Uint8Array {
  const mi = new ProtoWriter();
  mi.writeVarintField(1, myNodeNum >>> 0);
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(3, mi.finish());
  return fr.finish();
}

export function encodeFromRadioMetadata(seqId: number, fwVersion = "2.7.26.0"): Uint8Array {
  const md = new ProtoWriter();
  md.writeStringField(1, fwVersion);
  md.writeVarintField(2, 24); // device_state_version
  md.writeBoolField(3, true); // canShutdown
  md.writeBoolField(4, true); // hasWifi
  md.writeBoolField(5, true); // hasBluetooth
  md.writeBoolField(10, true); // hasRemoteHardware
  md.writeBoolField(11, true); // hasPKC
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(13, md.finish());
  return fr.finish();
}

export function encodeFromRadioDefaultChannel(seqId: number, chIndex: number, name = ""): Uint8Array {
  const ch = new ProtoWriter();
  ch.writeVarintField(1, chIndex);
  if (chIndex === 0) {
    const settings = new ProtoWriter();
    settings.writeBytesField(2, new Uint8Array([1])); // default PSK 0x01
    if (name) settings.writeStringField(3, name);
    ch.writeBytesField(2, settings.finish());
    ch.writeVarintField(3, 1); // PRIMARY
  } else {
    ch.writeBytesField(2, new Uint8Array(0));
    ch.writeVarintField(3, 0); // DISABLED
  }
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(10, ch.finish());
  return fr.finish();
}

export function encodeFromRadioDefaultConfig(seqId: number, subTag: number): Uint8Array {
  const cfg = new ProtoWriter();
  if (subTag === 6) {
    // LoRaConfig: use_preset = true (1), region = US (1)
    const lora = new ProtoWriter();
    lora.writeBoolField(1, true);
    lora.writeVarintField(7, 1);
    cfg.writeBytesField(6, lora.finish());
  } else {
    cfg.writeBytesField(subTag, new Uint8Array(0));
  }
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(5, cfg.finish());
  return fr.finish();
}

export function encodeFromRadioDefaultModuleConfig(seqId: number, subTag: number): Uint8Array {
  const mod = new ProtoWriter();
  mod.writeBytesField(subTag, new Uint8Array(0));
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(9, mod.finish());
  return fr.finish();
}

const ROLE_NAME_TO_ENUM: Record<string, number> = {
  CLIENT: 0,
  CLIENT_MUTE: 1,
  ROUTER: 2,
  ROUTER_CLIENT: 3,
  REPEATER: 4,
  TRACKER: 5,
  SENSOR: 6,
  TAK: 7,
  CLIENT_HIDDEN: 8,
  LOST_AND_FOUND: 9,
  TAK_TRACKER: 10,
  ROUTER_LATE: 11,
  CLIENT_BASE: 12,
};

const HW_NAME_TO_ENUM: Record<string, number> = Object.fromEntries(
  Object.entries(HW_MODEL_NAMES).map(([k, v]) => [v, Number(k)])
);

export function encodeFromRadioNodeInfo(
  seqId: number,
  node: {
    num: number;
    id: string;
    name: string;
    shortName: string;
    role?: string;
    hwModel?: string | number;
    lat?: number | null;
    lon?: number | null;
    alt?: number;
    snr?: number | null;
    lastHeard?: number;
    battery?: number | null;
    voltage?: number | null;
    hopsAway?: number | null;
  }
): Uint8Array {
  const usr = new ProtoWriter();
  usr.writeStringField(1, node.id || numToNodeId(node.num));
  usr.writeStringField(2, node.name || node.shortName || numToNodeId(node.num));
  usr.writeStringField(3, (node.shortName || numToNodeId(node.num).slice(-4)).slice(0, 4));
  const hwNum =
    typeof node.hwModel === "number"
      ? node.hwModel
      : typeof node.hwModel === "string"
      ? HW_NAME_TO_ENUM[node.hwModel.toUpperCase()] || 0
      : 0;
  if (hwNum > 0) {
    usr.writeVarintField(5, hwNum);
  }
  const roleEnum = node.role ? (ROLE_NAME_TO_ENUM[node.role.toUpperCase()] ?? 0) : 0;
  if (roleEnum > 0) usr.writeVarintField(7, roleEnum);

  const ni = new ProtoWriter();
  ni.writeVarintField(1, node.num >>> 0);
  ni.writeBytesField(2, usr.finish());

  if (typeof node.lat === "number" && typeof node.lon === "number" && !(node.lat === 0 && node.lon === 0)) {
    const pos = new ProtoWriter();
    pos.writeSfixed32Field(1, Math.round(node.lat * 1e7));
    pos.writeSfixed32Field(2, Math.round(node.lon * 1e7));
    if (typeof node.alt === "number" && Number.isFinite(node.alt) && Math.round(node.alt) !== 0) {
      pos.writeInt32Field(3, Math.round(node.alt));
    }
    ni.writeBytesField(3, pos.finish());
  }
  if (typeof node.snr === "number" && Number.isFinite(node.snr)) {
    const fbuf = new ArrayBuffer(4);
    new DataView(fbuf).setFloat32(0, node.snr, true);
    ni.writeFixed32Field(4, new DataView(fbuf).getUint32(0, true));
  }
  if (node.lastHeard && node.lastHeard > 0) {
    ni.writeFixed32Field(5, node.lastHeard >>> 0);
  }
  if (typeof node.battery === "number" || typeof node.voltage === "number") {
    const dm = new ProtoWriter();
    if (typeof node.battery === "number") dm.writeVarintField(1, Math.max(0, Math.round(node.battery)));
    if (typeof node.voltage === "number") {
      const vbuf = new ArrayBuffer(4);
      new DataView(vbuf).setFloat32(0, node.voltage, true);
      dm.writeFixed32Field(2, new DataView(vbuf).getUint32(0, true));
    }
    ni.writeBytesField(6, dm.finish());
  }
  if (typeof node.hopsAway === "number" && node.hopsAway >= 0) {
    ni.writeVarintField(9, node.hopsAway);
  }

  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(4, ni.finish());
  return fr.finish();
}

export function encodeFromRadioConfigComplete(seqId: number, configId: number): Uint8Array {
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeVarintField(7, configId >>> 0);
  return fr.finish();
}

export function encodeFromRadioQueueStatus(seqId: number): Uint8Array {
  const qs = new ProtoWriter();
  qs.writeVarintField(1, 0);
  qs.writeVarintField(2, 16);
  qs.writeVarintField(3, 16);
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(11, qs.finish());
  return fr.finish();
}

export function encodeFromRadioChatPacket(
  seqId: number,
  chat: {
    id: number;
    fromNum: number;
    toNum: number;
    channel: number;
    text: string;
    ts: number;
    replyId?: number;
  }
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TEXT_MESSAGE_APP);
  dataW.writeStringField(2, chat.text);
  if (chat.replyId && chat.replyId > 0) {
    dataW.writeFixed32Field(7, chat.replyId >>> 0);
  }

  const pktW = new ProtoWriter();
  pktW.writeFixed32Field(1, chat.fromNum >>> 0);
  pktW.writeFixed32Field(2, chat.toNum >>> 0);
  if (chat.channel > 0) pktW.writeVarintField(3, chat.channel);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, chat.id >>> 0);
  pktW.writeFixed32Field(7, chat.ts >>> 0);
  pktW.writeVarintField(9, 3);

  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(2, pktW.finish());
  return fr.finish();
}

export interface ChannelDetailRecord {
  index: number;
  role: number;
  name: string;
  pskBase64: string;
  uplinkEnabled: boolean;
  downlinkEnabled: boolean;
  positionPrecision: number;
  isMuted?: boolean;
  moduleSettings?: {
    positionPrecision?: number;
    isMuted?: boolean;
  };
}

export const CONFIG_TYPE = {
  DEVICE_CONFIG: 0,
  POSITION_CONFIG: 1,
  POWER_CONFIG: 2,
  NETWORK_CONFIG: 3,
  DISPLAY_CONFIG: 4,
  LORA_CONFIG: 5,
  BLUETOOTH_CONFIG: 6,
  SECURITY_CONFIG: 7,
  SESSIONKEY_CONFIG: 8,
  DEVICEUI_CONFIG: 9,
} as const;

export const MODULE_CONFIG_TYPE = {
  MQTT_CONFIG: 0,
  SERIAL_CONFIG: 1,
  EXTNOTIF_CONFIG: 2,
  STOREFORWARD_CONFIG: 3,
  RANGETEST_CONFIG: 4,
  TELEMETRY_CONFIG: 5,
  CANNEDMSG_CONFIG: 6,
  AUDIO_CONFIG: 7,
  REMOTEHARDWARE_CONFIG: 8,
  NEIGHBORINFO_CONFIG: 9,
  AMBIENTLIGHTING_CONFIG: 10,
  DETECTIONSENSOR_CONFIG: 11,
  PAXCOUNTER_CONFIG: 12,
} as const;

export interface RadioConfigSnapshot {
  device: {
    role?: number;
    serialEnabled?: boolean;
    buttonGpio?: number;
    buzzerGpio?: number;
    rebroadcastMode?: number;
    nodeInfoBroadcastSecs?: number;
    doubleTapAsButtonPress?: boolean;
    isManaged?: boolean;
    disableTripleClick?: boolean;
    tzdef?: string;
    ledHeartbeatDisabled?: boolean;
    buzzerMode?: number;
  };
  position: {
    positionBroadcastSecs?: number;
    smartPositionEnabled?: boolean;
    fixedPosition?: boolean;
    gpsEnabled?: boolean;
    gpsUpdateInterval?: number;
    gpsAttemptTime?: number;
    positionFlags?: number;
    rxGpio?: number;
    txGpio?: number;
    broadcastSmartMinimumDistance?: number;
    broadcastSmartMinimumIntervalSecs?: number;
    gpsEnGpio?: number;
    gpsMode?: number;
  };
  power: {
    isPowerSaving?: boolean;
    onBatteryShutdownAfterSecs?: number;
    adcMultiplierOverride?: number;
    waitBluetoothSecs?: number;
    sdsSecs?: number;
    lsSecs?: number;
    minWakeSecs?: number;
    deviceBatteryInaAddress?: number;
  };
  network: {
    wifiEnabled?: boolean;
    wifiSsid?: string;
    wifiPsk?: string;
    ntpServer?: string;
    ethEnabled?: boolean;
    addressMode?: number;
    ipv4Config?: {
      ip?: string;
      gateway?: string;
      subnet?: string;
      dns?: string;
    };
    rsyslogServer?: string;
    enabledProtocols?: number;
    ipv6Enabled?: boolean;
  };
  display: {
    screenOnSecs?: number;
    gpsFormat?: number;
    autoScreenCarouselSecs?: number;
    compassNorthTop?: boolean;
    flipScreen?: boolean;
    units?: number;
    oled?: number;
    displaymode?: number;
    headingBold?: boolean;
    wakeOnTapOrMotion?: boolean;
    compassOrientation?: number;
    use12hClock?: boolean;
    useLongNodeName?: boolean;
    enableMessageBubbles?: boolean;
  };
  lora: {
    usePreset?: boolean;
    modemPreset?: number;
    bandwidth?: number;
    spreadFactor?: number;
    codingRate?: number;
    frequencyOffset?: number;
    region?: number;
    hopLimit?: number;
    txEnabled?: boolean;
    txPower?: number;
    channelNum?: number;
    overrideDutyCycle?: boolean;
    sx126xRxBoostedGain?: boolean;
    overrideFrequency?: number;
    paFanDisabled?: boolean;
    ignoreIncoming?: number[];
    ignoreMqtt?: boolean;
    configOkToMqtt?: boolean;
    femLnaMode?: number;
    serialHalOnly?: boolean;
  };
  bluetooth: {
    enabled?: boolean;
    mode?: number;
    fixedPin?: number;
  };
  security: {
    publicKey?: string;
    privateKey?: string;
    adminKeys?: string[];
    adminKey?: string[];
    isManaged?: boolean;
    serialEnabled?: boolean;
    debugLogApiEnabled?: boolean;
    adminChannelEnabled?: boolean;
    privateKeyDirty?: boolean;
    adminKeysDirty?: boolean;
  };
  user: {
    longName: string;
    shortName: string;
    isLicensed?: boolean;
    isUnmessagable?: boolean;
  };
  mqtt: {
    enabled?: boolean;
    address?: string;
    username?: string;
    password?: string;
    encryptionEnabled?: boolean;
    jsonEnabled?: boolean;
    tlsEnabled?: boolean;
    root?: string;
    proxyToClientEnabled?: boolean;
    mapReportingEnabled?: boolean;
    mapReportSettings?: {
      publishIntervalSecs?: number;
      positionPrecision?: number;
      shouldReportLocation?: boolean;
    };
  };
  serial: {
    enabled?: boolean;
    echo?: boolean;
    rxd?: number;
    txd?: number;
    baud?: number;
    timeout?: number;
    mode?: number;
    overrideConsoleSerialPort?: boolean;
  };
  externalNotification: {
    enabled?: boolean;
    outputMs?: number;
    output?: number;
    active?: boolean;
    alertMessage?: boolean;
    alertBell?: boolean;
    usePwm?: boolean;
    outputVibra?: number;
    outputBuzzer?: number;
    alertMessageVibra?: boolean;
    alertMessageBuzzer?: boolean;
    alertBellVibra?: boolean;
    alertBellBuzzer?: boolean;
    nagTimeout?: number;
    useI2sAsBuzzer?: boolean;
  };
  storeForward: {
    enabled?: boolean;
    heartbeat?: boolean;
    records?: number;
    historyReturnMax?: number;
    historyReturnWindow?: number;
    isServer?: boolean;
  };
  rangeTest: {
    enabled?: boolean;
    sender?: number;
    save?: boolean;
    clearOnReboot?: boolean;
  };
  telemetry: {
    deviceUpdateInterval?: number;
    environmentUpdateInterval?: number;
    environmentMeasurementEnabled?: boolean;
    environmentScreenEnabled?: boolean;
    environmentDisplayFahrenheit?: boolean;
    airQualityEnabled?: boolean;
    airQualityInterval?: number;
    powerMeasurementEnabled?: boolean;
    powerUpdateInterval?: number;
    powerScreenEnabled?: boolean;
    healthMeasurementEnabled?: boolean;
    healthUpdateInterval?: number;
    healthScreenEnabled?: boolean;
    deviceTelemetryEnabled?: boolean;
    airQualityScreenEnabled?: boolean;
  };
  cannedMessage: {
    rotary1Enabled?: boolean;
    inputbrokerPinA?: number;
    inputbrokerPinB?: number;
    inputbrokerPinPress?: number;
    inputbrokerEventCw?: number;
    inputbrokerEventCcw?: number;
    inputbrokerEventPress?: number;
    updown1Enabled?: boolean;
    enabled?: boolean;
    allowInputSource?: string;
    sendBell?: boolean;
    messages?: string;
  };
  audio: {
    codec2Enabled?: boolean;
    pttPin?: number;
    bitrate?: number;
    i2sWs?: number;
    i2sSd?: number;
    i2sDin?: number;
    i2sSck?: number;
  };
  remoteHardware: {
    enabled?: boolean;
    allowUndefinedPinAccess?: boolean;
    availablePins?: Array<{
      gpioPin: number;
      name: string;
      type: number;
    }>;
  };
  neighborInfo: {
    enabled?: boolean;
    updateInterval?: number;
    transmitOverLora?: boolean;
  };
  ambientLighting: {
    ledState?: boolean;
    current?: number;
    red?: number;
    green?: number;
    blue?: number;
  };
  detectionSensor: {
    enabled?: boolean;
    minimumBroadcastSecs?: number;
    stateBroadcastSecs?: number;
    sendBell?: boolean;
    name?: string;
    monitorPin?: number;
    detectionTriggerType?: number;
    usePullup?: boolean;
  };
  paxcounter: {
    enabled?: boolean;
    paxcounterUpdateInterval?: number;
    wifiThreshold?: number;
    bleThreshold?: number;
  };
  metadata?: DeviceMetadataRecord;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function tryDecode32ByteKeyBase64(b64: string | undefined | null): Uint8Array | null {
  if (typeof b64 !== "string") return null;
  const trimmed = b64.trim();
  if (!trimmed) return null;
  try {
    const bytes = b64ToBytes(trimmed);
    return bytes.byteLength === 32 ? bytes : null;
  } catch {
    return null;
  }
}

function fixed32ToIpv4(val: number): string {
  const u = val >>> 0;
  if (u === 0) return "";
  return `${u & 0xff}.${(u >>> 8) & 0xff}.${(u >>> 16) & 0xff}.${(u >>> 24) & 0xff}`;
}

function parseIpv4ToFixed32(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val >>> 0;
  if (typeof val !== "string") return undefined;
  const s = val.trim();
  if (!s) return 0;
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((o) => !Number.isFinite(o) || o < 0 || o > 255)) return undefined;
  return ((octets[0] & 0xff) | ((octets[1] & 0xff) << 8) | ((octets[2] & 0xff) << 16) | ((octets[3] & 0xff) << 24)) >>> 0;
}

function extractFieldBytes(bytes: Uint8Array, targetFieldNo: number): Uint8Array | undefined {
  const r = new ProtoReader(bytes);
  try {
    while (!r.eof()) {
      const { fieldNo, wireType } = r.readTag();
      if (fieldNo === targetFieldNo && wireType === 2) {
        return r.readBytes();
      }
      r.skip(wireType);
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function stripProtoFields(bytes: Uint8Array | undefined, dropFields: Set<number>): Uint8Array {
  if (!bytes || bytes.byteLength === 0) return new Uint8Array(0);
  const r = new ProtoReader(bytes);
  const kept: Uint8Array[] = [];
  let total = 0;
  try {
    while (!r.eof()) {
      const start = r.pos;
      const { fieldNo, wireType } = r.readTag();
      r.skip(wireType);
      if (!dropFields.has(fieldNo)) {
        const sl = bytes.subarray(start, r.pos);
        kept.push(sl);
        total += sl.byteLength;
      }
    }
  } catch {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const k of kept) {
    out.set(k, off);
    off += k.byteLength;
  }
  return out;
}

function mergeProtoMessage(existing: Uint8Array | undefined, dropFields: Set<number>, extra: Uint8Array): Uint8Array {
  const base = stripProtoFields(existing, dropFields);
  const out = new Uint8Array(base.byteLength + extra.byteLength);
  out.set(base, 0);
  out.set(extra, base.byteLength);
  return out;
}

export function decodeChannelDetail(bytes: Uint8Array, isFromRadio = true): ChannelDetailRecord {
  const chBytes = isFromRadio ? (extractFieldBytes(bytes, 10) || bytes) : bytes;
  const out: ChannelDetailRecord = {
    index: 0,
    role: 0,
    name: "",
    pskBase64: "",
    uplinkEnabled: false,
    downlinkEnabled: false,
    positionPrecision: 0,
    isMuted: false,
    moduleSettings: {
      positionPrecision: 0,
      isMuted: false,
    },
  };
  try {
    const r = new ProtoReader(chBytes);
    while (!r.eof()) {
      const { fieldNo, wireType } = r.readTag();
      if (fieldNo === 1 && wireType === 0) {
        out.index = r.readInt32Varint();
      } else if (fieldNo === 2 && wireType === 2) {
        const sr = new ProtoReader(r.readBytes());
        while (!sr.eof()) {
          const st = sr.readTag();
          if (st.fieldNo === 2 && st.wireType === 2) {
            out.pskBase64 = bytesToB64(sr.readBytes());
          } else if (st.fieldNo === 3 && st.wireType === 2) {
            out.name = sr.readString();
          } else if (st.fieldNo === 5 && st.wireType === 0) {
            out.uplinkEnabled = sr.readVarint32() !== 0;
          } else if (st.fieldNo === 6 && st.wireType === 0) {
            out.downlinkEnabled = sr.readVarint32() !== 0;
          } else if (st.fieldNo === 7 && st.wireType === 2) {
            const mr = new ProtoReader(sr.readBytes());
            while (!mr.eof()) {
              const mt = mr.readTag();
              if (mt.fieldNo === 1 && mt.wireType === 0) {
                out.positionPrecision = mr.readVarint32();
              } else if (mt.fieldNo === 2 && mt.wireType === 0) {
                out.isMuted = mr.readVarint32() !== 0;
              } else {
                mr.skip(mt.wireType);
              }
            }
          } else {
            sr.skip(st.wireType);
          }
        }
      } else if (fieldNo === 3 && wireType === 0) {
        out.role = r.readVarint32();
      } else {
        r.skip(wireType);
      }
    }
  } catch {
    /* ignore */
  }
  out.moduleSettings = {
    positionPrecision: out.positionPrecision,
    isMuted: Boolean(out.isMuted),
  };
  return out;
}

export function encodeChannelMessage(ch: ChannelDetailRecord, existingChannelBytes?: Uint8Array): Uint8Array {
  const existingSettings = existingChannelBytes ? extractFieldBytes(existingChannelBytes, 2) : undefined;
  const existingModSettings = existingSettings ? extractFieldBytes(existingSettings, 7) : undefined;

  const posPrec = Math.max(0, Math.round(ch.moduleSettings?.positionPrecision ?? ch.positionPrecision ?? 0));
  const isMuted = Boolean(ch.moduleSettings?.isMuted ?? ch.isMuted ?? false);
  const modW = new ProtoWriter();
  modW.writeVarintField(1, posPrec);
  modW.writeBoolField(2, isMuted);
  const mergedMod = mergeProtoMessage(existingModSettings, new Set([1, 2]), modW.finish());

  const setW = new ProtoWriter();
  const pskBytes = b64ToBytes(ch.pskBase64 || "");
  if (pskBytes.byteLength > 0) setW.writeBytesField(2, pskBytes);
  if (ch.name) setW.writeStringField(3, ch.name);
  setW.writeBoolField(5, Boolean(ch.uplinkEnabled));
  setW.writeBoolField(6, Boolean(ch.downlinkEnabled));
  setW.writeBytesField(7, mergedMod);
  const mergedSettings = mergeProtoMessage(existingSettings, new Set([2, 3, 5, 6, 7]), setW.finish());

  const chW = new ProtoWriter();
  chW.writeInt32Field(1, ch.index);
  chW.writeBytesField(2, mergedSettings);
  chW.writeVarintField(3, ch.role);
  return chW.finish();
}

export function encodeFromRadioChannelDetail(
  seqId: number,
  ch: ChannelDetailRecord,
  existingFromRadioBytes?: Uint8Array
): Uint8Array {
  const existingCh = existingFromRadioBytes ? extractFieldBytes(existingFromRadioBytes, 10) : undefined;
  const chBytes = encodeChannelMessage(ch, existingCh);
  const fr = new ProtoWriter();
  fr.writeVarintField(1, seqId >>> 0);
  fr.writeBytesField(10, chBytes);
  return fr.finish();
}

export function isStoreForwardEnabledFromRadio(moduleFromRadioBytes: Uint8Array | undefined): boolean {
  if (!moduleFromRadioBytes) return false;
  try {
    const modCfg = extractFieldBytes(moduleFromRadioBytes, 9);
    if (!modCfg) return false;
    const sfCfg = extractFieldBytes(modCfg, 4);
    if (!sfCfg) return false;
    const r = new ProtoReader(sfCfg);
    while (!r.eof()) {
      const { fieldNo, wireType } = r.readTag();
      if (fieldNo === 1 && wireType === 0) return r.readVarint32() !== 0;
      r.skip(wireType);
    }
  } catch {
    /* ignore */
  }
  return false;
}

export function decodeRadioConfigSnapshot(opts: {
  deviceBytes?: Uint8Array;
  positionBytes?: Uint8Array;
  powerBytes?: Uint8Array;
  networkBytes?: Uint8Array;
  displayBytes?: Uint8Array;
  loraBytes?: Uint8Array;
  bluetoothBytes?: Uint8Array;
  securityBytes?: Uint8Array;
  mqttBytes?: Uint8Array;
  serialBytes?: Uint8Array;
  externalNotificationBytes?: Uint8Array;
  storeForwardBytes?: Uint8Array;
  rangeTestBytes?: Uint8Array;
  telemetryBytes?: Uint8Array;
  cannedMessageBytes?: Uint8Array;
  audioBytes?: Uint8Array;
  remoteHardwareBytes?: Uint8Array;
  neighborInfoBytes?: Uint8Array;
  ambientLightingBytes?: Uint8Array;
  detectionSensorBytes?: Uint8Array;
  paxcounterBytes?: Uint8Array;
  cannedMessagesText?: string;
  metadataBytes?: Uint8Array;
  ownNodeBytes?: Uint8Array;
  fallbackUser?: { longName?: string; shortName?: string };
}): RadioConfigSnapshot {
  const snap: RadioConfigSnapshot = {
    device: {},
    position: {},
    power: {},
    network: {},
    display: {},
    lora: {},
    bluetooth: {},
    security: {},
    user: {
      longName: opts.fallbackUser?.longName || "",
      shortName: opts.fallbackUser?.shortName || "",
      isLicensed: false,
      isUnmessagable: false,
    },
    mqtt: {},
    serial: {},
    externalNotification: {},
    storeForward: {},
    rangeTest: {},
    telemetry: {},
    cannedMessage: opts.cannedMessagesText !== undefined ? { messages: opts.cannedMessagesText } : {},
    audio: {},
    remoteHardware: {},
    neighborInfo: {},
    ambientLighting: {},
    detectionSensor: {},
    paxcounter: {},
  };

  const readConfigSub = (raw: Uint8Array | undefined, subTag: number, cb: (r: ProtoReader, fieldNo: number, wireType: number) => void) => {
    if (!raw) return;
    try {
      const cfg = extractFieldBytes(raw, 5) || raw;
      const sub = extractFieldBytes(cfg, subTag);
      if (!sub) return;
      const r = new ProtoReader(sub);
      while (!r.eof()) {
        const { fieldNo, wireType } = r.readTag();
        cb(r, fieldNo, wireType);
      }
    } catch {
      /* ignore */
    }
  };

  const readModuleSub = (raw: Uint8Array | undefined, subTag: number, cb: (r: ProtoReader, fieldNo: number, wireType: number) => void) => {
    if (!raw) return;
    try {
      const mod = extractFieldBytes(raw, 9) || raw;
      const sub = extractFieldBytes(mod, subTag);
      if (!sub) return;
      const r = new ProtoReader(sub);
      while (!r.eof()) {
        const { fieldNo, wireType } = r.readTag();
        cb(r, fieldNo, wireType);
      }
    } catch {
      /* ignore */
    }
  };

  // 1: Device
  readConfigSub(opts.deviceBytes, 1, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.device.role = r.readVarint32();
    else if (fn === 2 && wt === 0) snap.device.serialEnabled = r.readVarint32() !== 0;
    else if (fn === 4 && wt === 0) snap.device.buttonGpio = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.device.buzzerGpio = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.device.rebroadcastMode = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.device.nodeInfoBroadcastSecs = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.device.doubleTapAsButtonPress = r.readVarint32() !== 0;
    else if (fn === 9 && wt === 0) snap.device.isManaged = r.readVarint32() !== 0;
    else if (fn === 10 && wt === 0) snap.device.disableTripleClick = r.readVarint32() !== 0;
    else if (fn === 11 && wt === 2) snap.device.tzdef = r.readString();
    else if (fn === 12 && wt === 0) snap.device.ledHeartbeatDisabled = r.readVarint32() !== 0;
    else if (fn === 13 && wt === 0) snap.device.buzzerMode = r.readVarint32();
    else r.skip(wt);
  });

  // 2: Position
  readConfigSub(opts.positionBytes, 2, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.position.positionBroadcastSecs = r.readVarint32();
    else if (fn === 2 && wt === 0) snap.position.smartPositionEnabled = r.readVarint32() !== 0;
    else if (fn === 3 && wt === 0) snap.position.fixedPosition = r.readVarint32() !== 0;
    else if (fn === 4 && wt === 0) snap.position.gpsEnabled = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 0) snap.position.gpsUpdateInterval = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.position.gpsAttemptTime = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.position.positionFlags = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.position.rxGpio = r.readVarint32();
    else if (fn === 9 && wt === 0) snap.position.txGpio = r.readVarint32();
    else if (fn === 10 && wt === 0) snap.position.broadcastSmartMinimumDistance = r.readVarint32();
    else if (fn === 11 && wt === 0) snap.position.broadcastSmartMinimumIntervalSecs = r.readVarint32();
    else if (fn === 12 && wt === 0) snap.position.gpsEnGpio = r.readVarint32();
    else if (fn === 13 && wt === 0) snap.position.gpsMode = r.readVarint32();
    else r.skip(wt);
  });

  // 3: Power
  readConfigSub(opts.powerBytes, 3, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.power.isPowerSaving = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.power.onBatteryShutdownAfterSecs = r.readVarint32();
    else if (fn === 3 && wt === 5) snap.power.adcMultiplierOverride = Math.round(r.readFloat() * 10000) / 10000;
    else if (fn === 4 && wt === 0) snap.power.waitBluetoothSecs = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.power.sdsSecs = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.power.lsSecs = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.power.minWakeSecs = r.readVarint32();
    else if (fn === 9 && wt === 0) snap.power.deviceBatteryInaAddress = r.readVarint32();
    else r.skip(wt);
  });

  // 4: Network
  readConfigSub(opts.networkBytes, 4, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.network.wifiEnabled = r.readVarint32() !== 0;
    else if (fn === 3 && wt === 2) snap.network.wifiSsid = r.readString();
    else if (fn === 4 && wt === 2) snap.network.wifiPsk = r.readString();
    else if (fn === 5 && wt === 2) snap.network.ntpServer = r.readString();
    else if (fn === 6 && wt === 0) snap.network.ethEnabled = r.readVarint32() !== 0;
    else if (fn === 7 && wt === 0) snap.network.addressMode = r.readVarint32();
    else if (fn === 8 && wt === 2) {
      const ir = new ProtoReader(r.readBytes());
      const ipObj: { ip?: string; gateway?: string; subnet?: string; dns?: string } = {};
      while (!ir.eof()) {
        const it = ir.readTag();
        if (it.fieldNo === 1 && it.wireType === 5) ipObj.ip = fixed32ToIpv4(ir.readFixed32());
        else if (it.fieldNo === 2 && it.wireType === 5) ipObj.gateway = fixed32ToIpv4(ir.readFixed32());
        else if (it.fieldNo === 3 && it.wireType === 5) ipObj.subnet = fixed32ToIpv4(ir.readFixed32());
        else if (it.fieldNo === 4 && it.wireType === 5) ipObj.dns = fixed32ToIpv4(ir.readFixed32());
        else ir.skip(it.wireType);
      }
      snap.network.ipv4Config = ipObj;
    } else if (fn === 9 && wt === 2) snap.network.rsyslogServer = r.readString();
    else if (fn === 10 && wt === 0) snap.network.enabledProtocols = r.readVarint32();
    else if (fn === 11 && wt === 0) snap.network.ipv6Enabled = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // 5: Display
  readConfigSub(opts.displayBytes, 5, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.display.screenOnSecs = r.readVarint32();
    else if (fn === 2 && wt === 0) snap.display.gpsFormat = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.display.autoScreenCarouselSecs = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.display.compassNorthTop = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 0) snap.display.flipScreen = r.readVarint32() !== 0;
    else if (fn === 6 && wt === 0) snap.display.units = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.display.oled = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.display.displaymode = r.readVarint32();
    else if (fn === 9 && wt === 0) snap.display.headingBold = r.readVarint32() !== 0;
    else if (fn === 10 && wt === 0) snap.display.wakeOnTapOrMotion = r.readVarint32() !== 0;
    else if (fn === 11 && wt === 0) snap.display.compassOrientation = r.readVarint32();
    else if (fn === 12 && wt === 0) snap.display.use12hClock = r.readVarint32() !== 0;
    else if (fn === 13 && wt === 0) snap.display.useLongNodeName = r.readVarint32() !== 0;
    else if (fn === 14 && wt === 0) snap.display.enableMessageBubbles = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // 6: LoRa
  const loraCfgOuter = opts.loraBytes ? (extractFieldBytes(opts.loraBytes, 5) || opts.loraBytes) : undefined;
  const hasLoraSub = Boolean(loraCfgOuter && extractFieldBytes(loraCfgOuter, 6));
  if (hasLoraSub) {
    // Preserve proto3 zero-defaults omitted on the wire when a real LoRa config submessage was received
    // (otherwise region=UNSET (0) would be undefined and UI would fall back to another region).
    snap.lora.region = 0;
    snap.lora.modemPreset = 0;
    snap.lora.channelNum = 0;
    snap.lora.txEnabled = false;
  }
  const ignoreIncoming: number[] = [];
  readConfigSub(opts.loraBytes, 6, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.lora.usePreset = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.lora.modemPreset = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.lora.bandwidth = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.lora.spreadFactor = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.lora.codingRate = r.readVarint32();
    else if (fn === 6 && wt === 5) snap.lora.frequencyOffset = Math.round(r.readFloat() * 10000) / 10000;
    else if (fn === 7 && wt === 0) snap.lora.region = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.lora.hopLimit = r.readVarint32();
    else if (fn === 9 && wt === 0) snap.lora.txEnabled = r.readVarint32() !== 0;
    else if (fn === 10 && wt === 0) snap.lora.txPower = r.readInt32Varint();
    else if (fn === 11 && wt === 0) snap.lora.channelNum = r.readVarint32();
    else if (fn === 12 && wt === 0) snap.lora.overrideDutyCycle = r.readVarint32() !== 0;
    else if (fn === 13 && wt === 0) snap.lora.sx126xRxBoostedGain = r.readVarint32() !== 0;
    else if (fn === 14 && wt === 5) snap.lora.overrideFrequency = Math.round(r.readFloat() * 10000) / 10000;
    else if (fn === 15 && wt === 0) snap.lora.paFanDisabled = r.readVarint32() !== 0;
    else if (fn === 103) {
      if (wt === 0) {
        const v = r.readVarint32();
        if (v > 0 && ignoreIncoming.length < 3) ignoreIncoming.push(v >>> 0);
      } else if (wt === 2) {
        const sub = new ProtoReader(r.readBytes());
        while (!sub.eof()) {
          const v = sub.readVarint32();
          if (v > 0 && ignoreIncoming.length < 3) ignoreIncoming.push(v >>> 0);
        }
      } else {
        r.skip(wt);
      }
    }
    else if (fn === 104 && wt === 0) snap.lora.ignoreMqtt = r.readVarint32() !== 0;
    else if (fn === 105 && wt === 0) snap.lora.configOkToMqtt = r.readVarint32() !== 0;
    else if (fn === 106 && wt === 0) snap.lora.femLnaMode = r.readVarint32();
    else if (fn === 107 && wt === 0) snap.lora.serialHalOnly = r.readVarint32() !== 0;
    else r.skip(wt);
  });
  if (ignoreIncoming.length > 0) snap.lora.ignoreIncoming = ignoreIncoming;

  // 7: Bluetooth
  readConfigSub(opts.bluetoothBytes, 7, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.bluetooth.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.bluetooth.mode = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.bluetooth.fixedPin = r.readVarint32();
    else r.skip(wt);
  });

  // 8: Security
  const adminKeys: string[] = [];
  readConfigSub(opts.securityBytes, 8, (r, fn, wt) => {
    if (fn === 1 && wt === 2) snap.security.publicKey = bytesToB64(r.readBytes());
    else if (fn === 2 && wt === 2) snap.security.privateKey = bytesToB64(r.readBytes());
    else if (fn === 3 && wt === 2) {
      const k = bytesToB64(r.readBytes());
      if (k) adminKeys.push(k);
    } else if (fn === 4 && wt === 0) snap.security.isManaged = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 0) snap.security.serialEnabled = r.readVarint32() !== 0;
    else if (fn === 6 && wt === 0) snap.security.debugLogApiEnabled = r.readVarint32() !== 0;
    else if (fn === 8 && wt === 0) snap.security.adminChannelEnabled = r.readVarint32() !== 0;
    else r.skip(wt);
  });
  if (adminKeys.length > 0) snap.security.adminKeys = adminKeys;

  // Module 1: MQTT
  readModuleSub(opts.mqttBytes, 1, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.mqtt.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 2) snap.mqtt.address = r.readString();
    else if (fn === 3 && wt === 2) snap.mqtt.username = r.readString();
    else if (fn === 4 && wt === 2) snap.mqtt.password = r.readString();
    else if (fn === 5 && wt === 0) snap.mqtt.encryptionEnabled = r.readVarint32() !== 0;
    else if (fn === 6 && wt === 0) snap.mqtt.jsonEnabled = r.readVarint32() !== 0;
    else if (fn === 7 && wt === 0) snap.mqtt.tlsEnabled = r.readVarint32() !== 0;
    else if (fn === 8 && wt === 2) snap.mqtt.root = r.readString();
    else if (fn === 9 && wt === 0) snap.mqtt.proxyToClientEnabled = r.readVarint32() !== 0;
    else if (fn === 10 && wt === 0) snap.mqtt.mapReportingEnabled = r.readVarint32() !== 0;
    else if (fn === 11 && wt === 2) {
      const mr = new ProtoReader(r.readBytes());
      const mrs: { publishIntervalSecs?: number; positionPrecision?: number; shouldReportLocation?: boolean } = {};
      while (!mr.eof()) {
        const mt = mr.readTag();
        if (mt.fieldNo === 1 && mt.wireType === 0) mrs.publishIntervalSecs = mr.readVarint32();
        else if (mt.fieldNo === 2 && mt.wireType === 0) mrs.positionPrecision = mr.readVarint32();
        else if (mt.fieldNo === 3 && mt.wireType === 0) mrs.shouldReportLocation = mr.readVarint32() !== 0;
        else mr.skip(mt.wireType);
      }
      snap.mqtt.mapReportSettings = mrs;
    }
    else r.skip(wt);
  });

  // Module 2: Serial
  readModuleSub(opts.serialBytes, 2, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.serial.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.serial.echo = r.readVarint32() !== 0;
    else if (fn === 3 && wt === 0) snap.serial.rxd = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.serial.txd = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.serial.baud = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.serial.timeout = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.serial.mode = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.serial.overrideConsoleSerialPort = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 3: External Notification
  readModuleSub(opts.externalNotificationBytes, 3, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.externalNotification.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.externalNotification.outputMs = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.externalNotification.output = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.externalNotification.active = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 0) snap.externalNotification.alertMessage = r.readVarint32() !== 0;
    else if (fn === 6 && wt === 0) snap.externalNotification.alertBell = r.readVarint32() !== 0;
    else if (fn === 7 && wt === 0) snap.externalNotification.usePwm = r.readVarint32() !== 0;
    else if (fn === 8 && wt === 0) snap.externalNotification.outputVibra = r.readVarint32();
    else if (fn === 9 && wt === 0) snap.externalNotification.outputBuzzer = r.readVarint32();
    else if (fn === 10 && wt === 0) snap.externalNotification.alertMessageVibra = r.readVarint32() !== 0;
    else if (fn === 11 && wt === 0) snap.externalNotification.alertMessageBuzzer = r.readVarint32() !== 0;
    else if (fn === 12 && wt === 0) snap.externalNotification.alertBellVibra = r.readVarint32() !== 0;
    else if (fn === 13 && wt === 0) snap.externalNotification.alertBellBuzzer = r.readVarint32() !== 0;
    else if (fn === 14 && wt === 0) snap.externalNotification.nagTimeout = r.readVarint32();
    else if (fn === 15 && wt === 0) snap.externalNotification.useI2sAsBuzzer = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 4: Store & Forward
  readModuleSub(opts.storeForwardBytes, 4, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.storeForward.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.storeForward.heartbeat = r.readVarint32() !== 0;
    else if (fn === 3 && wt === 0) snap.storeForward.records = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.storeForward.historyReturnMax = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.storeForward.historyReturnWindow = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.storeForward.isServer = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 5: Range Test
  readModuleSub(opts.rangeTestBytes, 5, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.rangeTest.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.rangeTest.sender = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.rangeTest.save = r.readVarint32() !== 0;
    else if (fn === 4 && wt === 0) snap.rangeTest.clearOnReboot = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 6: Telemetry
  readModuleSub(opts.telemetryBytes, 6, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.telemetry.deviceUpdateInterval = r.readVarint32();
    else if (fn === 2 && wt === 0) snap.telemetry.environmentUpdateInterval = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.telemetry.environmentMeasurementEnabled = r.readVarint32() !== 0;
    else if (fn === 4 && wt === 0) snap.telemetry.environmentScreenEnabled = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 0) snap.telemetry.environmentDisplayFahrenheit = r.readVarint32() !== 0;
    else if (fn === 6 && wt === 0) snap.telemetry.airQualityEnabled = r.readVarint32() !== 0;
    else if (fn === 7 && wt === 0) snap.telemetry.airQualityInterval = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.telemetry.powerMeasurementEnabled = r.readVarint32() !== 0;
    else if (fn === 9 && wt === 0) snap.telemetry.powerUpdateInterval = r.readVarint32();
    else if (fn === 10 && wt === 0) snap.telemetry.powerScreenEnabled = r.readVarint32() !== 0;
    else if (fn === 11 && wt === 0) snap.telemetry.healthMeasurementEnabled = r.readVarint32() !== 0;
    else if (fn === 12 && wt === 0) snap.telemetry.healthUpdateInterval = r.readVarint32();
    else if (fn === 13 && wt === 0) snap.telemetry.healthScreenEnabled = r.readVarint32() !== 0;
    else if (fn === 14 && wt === 0) snap.telemetry.deviceTelemetryEnabled = r.readVarint32() !== 0;
    else if (fn === 15 && wt === 0) snap.telemetry.airQualityScreenEnabled = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 7: Canned Message
  readModuleSub(opts.cannedMessageBytes, 7, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.cannedMessage.rotary1Enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.cannedMessage.inputbrokerPinA = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.cannedMessage.inputbrokerPinB = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.cannedMessage.inputbrokerPinPress = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.cannedMessage.inputbrokerEventCw = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.cannedMessage.inputbrokerEventCcw = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.cannedMessage.inputbrokerEventPress = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.cannedMessage.updown1Enabled = r.readVarint32() !== 0;
    else if (fn === 9 && wt === 0) snap.cannedMessage.enabled = r.readVarint32() !== 0;
    else if (fn === 10 && wt === 2) snap.cannedMessage.allowInputSource = r.readString();
    else if (fn === 11 && wt === 0) snap.cannedMessage.sendBell = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 8: Audio
  readModuleSub(opts.audioBytes, 8, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.audio.codec2Enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.audio.pttPin = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.audio.bitrate = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.audio.i2sWs = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.audio.i2sSd = r.readVarint32();
    else if (fn === 6 && wt === 0) snap.audio.i2sDin = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.audio.i2sSck = r.readVarint32();
    else r.skip(wt);
  });

  // Module 9: Remote Hardware
  const availablePins: Array<{ gpioPin: number; name: string; type: number }> = [];
  readModuleSub(opts.remoteHardwareBytes, 9, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.remoteHardware.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.remoteHardware.allowUndefinedPinAccess = r.readVarint32() !== 0;
    else if (fn === 3 && wt === 2) {
      const pr = new ProtoReader(r.readBytes());
      const pin = { gpioPin: 0, name: "", type: 0 };
      while (!pr.eof()) {
        const pt = pr.readTag();
        if (pt.fieldNo === 1 && pt.wireType === 0) pin.gpioPin = pr.readVarint32();
        else if (pt.fieldNo === 2 && pt.wireType === 2) pin.name = pr.readString();
        else if (pt.fieldNo === 3 && pt.wireType === 0) pin.type = pr.readVarint32();
        else pr.skip(pt.wireType);
      }
      availablePins.push(pin);
    }
    else r.skip(wt);
  });
  if (availablePins.length > 0) snap.remoteHardware.availablePins = availablePins;

  // Module 10: Neighbor Info
  readModuleSub(opts.neighborInfoBytes, 10, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.neighborInfo.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.neighborInfo.updateInterval = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.neighborInfo.transmitOverLora = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 11: Ambient Lighting
  readModuleSub(opts.ambientLightingBytes, 11, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.ambientLighting.ledState = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.ambientLighting.current = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.ambientLighting.red = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.ambientLighting.green = r.readVarint32();
    else if (fn === 5 && wt === 0) snap.ambientLighting.blue = r.readVarint32();
    else r.skip(wt);
  });

  // Module 12: Detection Sensor
  readModuleSub(opts.detectionSensorBytes, 12, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.detectionSensor.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.detectionSensor.minimumBroadcastSecs = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.detectionSensor.stateBroadcastSecs = r.readVarint32();
    else if (fn === 4 && wt === 0) snap.detectionSensor.sendBell = r.readVarint32() !== 0;
    else if (fn === 5 && wt === 2) snap.detectionSensor.name = r.readString();
    else if (fn === 6 && wt === 0) snap.detectionSensor.monitorPin = r.readVarint32();
    else if (fn === 7 && wt === 0) snap.detectionSensor.detectionTriggerType = r.readVarint32();
    else if (fn === 8 && wt === 0) snap.detectionSensor.usePullup = r.readVarint32() !== 0;
    else r.skip(wt);
  });

  // Module 13: Paxcounter
  readModuleSub(opts.paxcounterBytes, 13, (r, fn, wt) => {
    if (fn === 1 && wt === 0) snap.paxcounter.enabled = r.readVarint32() !== 0;
    else if (fn === 2 && wt === 0) snap.paxcounter.paxcounterUpdateInterval = r.readVarint32();
    else if (fn === 3 && wt === 0) snap.paxcounter.wifiThreshold = r.readInt32Varint();
    else if (fn === 4 && wt === 0) snap.paxcounter.bleThreshold = r.readInt32Varint();
    else r.skip(wt);
  });

  try {
    if (opts.ownNodeBytes) {
      const ni = extractFieldBytes(opts.ownNodeBytes, 4) || opts.ownNodeBytes;
      const usrBytes = extractFieldBytes(ni, 2);
      if (usrBytes) {
        const u = decodeUser(usrBytes);
        if (u.longName) snap.user.longName = u.longName;
        if (u.shortName) snap.user.shortName = u.shortName;
        if (u.isLicensed !== undefined) snap.user.isLicensed = u.isLicensed;
        if (u.isUnmessagable !== undefined) snap.user.isUnmessagable = u.isUnmessagable;
      }
    }
  } catch {
    /* ignore */
  }

  try {
    if (opts.metadataBytes) {
      const mdSub = extractFieldBytes(opts.metadataBytes, 13) || opts.metadataBytes;
      snap.metadata = decodeDeviceMetadata(mdSub);
    }
  } catch {
    /* ignore */
  }

  return snap;
}

export function encodeTelemetryRequestPacket(
  fromNum: number,
  destNum: number,
  packetId: number,
  hopLimit = 5
): Uint8Array {
  // Telemetry { device_metrics: {} (field 2, empty submessage) }
  const telW = new ProtoWriter();
  telW.writeBytesField(2, new Uint8Array(0));

  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TELEMETRY_APP);
  dataW.writeBytesField(2, telW.finish());
  dataW.writeBoolField(3, true); // want_response = true

  const pktW = new ProtoWriter();
  if (fromNum > 0) pktW.writeFixed32Field(1, fromNum >>> 0);
  pktW.writeFixed32Field(2, destNum >>> 0);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, hopLimit);
  pktW.writeBoolField(10, false);

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

export function encodeAdminPacket(
  fromNum: number,
  destNum: number,
  packetId: number,
  adminPayload: Uint8Array,
  wantResponse = true
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.ADMIN_APP);
  dataW.writeBytesField(2, adminPayload);
  dataW.writeBoolField(3, wantResponse);

  const pktW = new ProtoWriter();
  if (fromNum > 0) pktW.writeFixed32Field(1, fromNum >>> 0);
  pktW.writeFixed32Field(2, destNum >>> 0);
  pktW.writeBytesField(4, dataW.finish());
  pktW.writeFixed32Field(6, packetId >>> 0);
  pktW.writeVarintField(9, 3);
  pktW.writeBoolField(10, true); // want_ack = true

  const toRadioW = new ProtoWriter();
  toRadioW.writeBytesField(1, pktW.finish());
  return toRadioW.finish();
}

function appendSessionPasskey(w: ProtoWriter, sessionPasskey?: Uint8Array): void {
  if (sessionPasskey && sessionPasskey.byteLength > 0) {
    w.writeBytesField(101, sessionPasskey);
  }
}

export function encodeAdminReboot(seconds = 2, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt32Field(97, seconds);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminShutdown(seconds = 2, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt32Field(98, seconds);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminRebootOta(seconds = 2, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt32Field(95, seconds);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminEnterDfu(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(21, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminFactoryResetConfig(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt32Field(99, 1);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminFactoryResetDevice(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt32Field(94, 1);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminNodeDbReset(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(100, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminRemoveNode(nodeNum: number, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(38, nodeNum >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminFavoriteNode(nodeNum: number, favorite: boolean, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(favorite ? 39 : 40, nodeNum >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminIgnoreNode(nodeNum: number, ignore: boolean, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(ignore ? 47 : 48, nodeNum >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminSetFixedPosition(
  lat: number,
  lon: number,
  alt = 0,
  sessionPasskey?: Uint8Array
): Uint8Array {
  const posW = new ProtoWriter();
  posW.writeSfixed32Field(1, Math.round(lat * 1e7));
  posW.writeSfixed32Field(2, Math.round(lon * 1e7));
  posW.writeInt32Field(3, Math.round(alt || 0));
  posW.writeVarintField(5, 1); // LOC_MANUAL = 1
  const w = new ProtoWriter();
  w.writeBytesField(41, posW.finish());
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminRemoveFixedPosition(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(42, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminSetTimeOnly(epochSec: number, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeFixed32Field(43, epochSec >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminGetConfigRequest(configType: number, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(5, configType >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminGetModuleConfigRequest(moduleConfigType: number, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarintField(7, moduleConfigType >>> 0);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminGetOwnerRequest(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(3, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminGetCannedMessagesRequest(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(10, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminGetDeviceMetadataRequest(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(12, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminSetCannedMessages(messages: string, sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeStringField(36, messages);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminBeginEdit(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(64, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminCommitEdit(sessionPasskey?: Uint8Array): Uint8Array {
  const w = new ProtoWriter();
  w.writeBoolField(65, true);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminSetChannel(
  ch: ChannelDetailRecord,
  existingChannelFromRadioBytes?: Uint8Array,
  sessionPasskey?: Uint8Array
): Uint8Array {
  const existingCh = existingChannelFromRadioBytes
    ? extractFieldBytes(existingChannelFromRadioBytes, 10)
    : undefined;
  const chBytes = encodeChannelMessage(ch, existingCh);
  const w = new ProtoWriter();
  w.writeBytesField(33, chBytes);
  appendSessionPasskey(w, sessionPasskey);
  return w.finish();
}

export function encodeAdminSetOwner(
  patch: { id: string; longName: string; shortName: string; isLicensed?: boolean; isUnmessagable?: boolean },
  existingNodeFromRadioBytes?: Uint8Array,
  sessionPasskey?: Uint8Array
): Uint8Array {
  const existingNi = existingNodeFromRadioBytes
    ? extractFieldBytes(existingNodeFromRadioBytes, 4)
    : undefined;
  const existingUsr = existingNi ? extractFieldBytes(existingNi, 2) : undefined;

  const drop = new Set<number>([1, 2, 3]);
  const uw = new ProtoWriter();
  if (patch.id) uw.writeStringField(1, patch.id);
  uw.writeStringField(2, patch.longName);
  uw.writeStringField(3, patch.shortName.slice(0, 4));
  if (patch.isLicensed !== undefined) {
    drop.add(6);
    uw.writeBoolField(6, Boolean(patch.isLicensed));
  }
  if (patch.isUnmessagable !== undefined) {
    drop.add(9);
    uw.writeBoolField(9, Boolean(patch.isUnmessagable));
  }
  const mergedUsr = mergeProtoMessage(existingUsr, drop, uw.finish());

  const adminW = new ProtoWriter();
  adminW.writeBytesField(32, mergedUsr);
  appendSessionPasskey(adminW, sessionPasskey);
  return adminW.finish();
}

export function encodeAdminSetConfigAndFromRadio(
  subTag: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8,
  patch: Record<string, unknown>,
  existingFromRadioBytes?: Uint8Array,
  seqId = 1,
  sessionPasskey?: Uint8Array
): { adminBytes: Uint8Array; fromRadioBytes: Uint8Array } {
  const existingCfg = existingFromRadioBytes ? extractFieldBytes(existingFromRadioBytes, 5) : undefined;
  const existingSub = existingCfg ? extractFieldBytes(existingCfg, subTag) : undefined;

  const drop = new Set<number>();
  const sw = new ProtoWriter();

  if (subTag === 1) {
    const p = patch as RadioConfigSnapshot["device"];
    if (p.role !== undefined) { drop.add(1); sw.writeVarintField(1, Number(p.role)); }
    if (p.serialEnabled !== undefined) { drop.add(2); sw.writeBoolField(2, Boolean(p.serialEnabled)); }
    if (p.buttonGpio !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.buttonGpio)))); }
    if (p.buzzerGpio !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.buzzerGpio)))); }
    if (p.rebroadcastMode !== undefined) { drop.add(6); sw.writeVarintField(6, Number(p.rebroadcastMode)); }
    if (p.nodeInfoBroadcastSecs !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.nodeInfoBroadcastSecs)))); }
    if (p.doubleTapAsButtonPress !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.doubleTapAsButtonPress)); }
    if (p.isManaged !== undefined) { drop.add(9); sw.writeBoolField(9, Boolean(p.isManaged)); }
    if (p.disableTripleClick !== undefined) { drop.add(10); sw.writeBoolField(10, Boolean(p.disableTripleClick)); }
    if (p.tzdef !== undefined) { drop.add(11); if (p.tzdef) sw.writeStringField(11, String(p.tzdef)); }
    if (p.ledHeartbeatDisabled !== undefined) { drop.add(12); sw.writeBoolField(12, Boolean(p.ledHeartbeatDisabled)); }
    if (p.buzzerMode !== undefined) { drop.add(13); sw.writeVarintField(13, Number(p.buzzerMode)); }
  } else if (subTag === 2) {
    const p = patch as RadioConfigSnapshot["position"];
    if (p.positionBroadcastSecs !== undefined) { drop.add(1); sw.writeVarintField(1, Math.max(0, Math.round(Number(p.positionBroadcastSecs)))); }
    if (p.smartPositionEnabled !== undefined) { drop.add(2); sw.writeBoolField(2, Boolean(p.smartPositionEnabled)); }
    if (p.fixedPosition !== undefined) { drop.add(3); sw.writeBoolField(3, Boolean(p.fixedPosition)); }
    if (p.gpsEnabled !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.gpsEnabled)); }
    if (p.gpsUpdateInterval !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.gpsUpdateInterval)))); }
    if (p.gpsAttemptTime !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.gpsAttemptTime)))); }
    if (p.positionFlags !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.positionFlags)))); }
    if (p.rxGpio !== undefined) { drop.add(8); sw.writeVarintField(8, Math.max(0, Math.round(Number(p.rxGpio)))); }
    if (p.txGpio !== undefined) { drop.add(9); sw.writeVarintField(9, Math.max(0, Math.round(Number(p.txGpio)))); }
    if (p.broadcastSmartMinimumDistance !== undefined) { drop.add(10); sw.writeVarintField(10, Math.max(0, Math.round(Number(p.broadcastSmartMinimumDistance)))); }
    if (p.broadcastSmartMinimumIntervalSecs !== undefined) { drop.add(11); sw.writeVarintField(11, Math.max(0, Math.round(Number(p.broadcastSmartMinimumIntervalSecs)))); }
    if (p.gpsEnGpio !== undefined) { drop.add(12); sw.writeVarintField(12, Math.max(0, Math.round(Number(p.gpsEnGpio)))); }
    if (p.gpsMode !== undefined) { drop.add(13); sw.writeVarintField(13, Number(p.gpsMode)); }
  } else if (subTag === 3) {
    const p = patch as RadioConfigSnapshot["power"];
    if (p.isPowerSaving !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.isPowerSaving)); }
    if (p.onBatteryShutdownAfterSecs !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.onBatteryShutdownAfterSecs)))); }
    if (p.adcMultiplierOverride !== undefined && Number.isFinite(Number(p.adcMultiplierOverride))) {
      drop.add(3);
      sw.writeFloatField(3, Number(p.adcMultiplierOverride));
    }
    if (p.waitBluetoothSecs !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.waitBluetoothSecs)))); }
    if (p.sdsSecs !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.sdsSecs)))); }
    if (p.lsSecs !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.lsSecs)))); }
    if (p.minWakeSecs !== undefined) { drop.add(8); sw.writeVarintField(8, Math.max(0, Math.round(Number(p.minWakeSecs)))); }
    if (p.deviceBatteryInaAddress !== undefined) { drop.add(9); sw.writeVarintField(9, Math.max(0, Math.round(Number(p.deviceBatteryInaAddress)))); }
  } else if (subTag === 4) {
    const p = patch as RadioConfigSnapshot["network"];
    if (p.wifiEnabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.wifiEnabled)); }
    if (p.wifiSsid !== undefined) { drop.add(3); if (p.wifiSsid) sw.writeStringField(3, String(p.wifiSsid)); }
    if (p.wifiPsk !== undefined) { drop.add(4); if (p.wifiPsk) sw.writeStringField(4, String(p.wifiPsk)); }
    if (p.ntpServer !== undefined) { drop.add(5); if (p.ntpServer) sw.writeStringField(5, String(p.ntpServer)); }
    if (p.ethEnabled !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.ethEnabled)); }
    if (p.addressMode !== undefined) { drop.add(7); sw.writeVarintField(7, Number(p.addressMode)); }
    if (p.ipv4Config && typeof p.ipv4Config === "object") {
      const existingIp = existingSub ? extractFieldBytes(existingSub, 8) : undefined;
      const ipDrop = new Set<number>();
      const iw = new ProtoWriter();
      const ipV = parseIpv4ToFixed32(p.ipv4Config.ip);
      if (ipV !== undefined) { ipDrop.add(1); if (ipV) iw.writeFixed32Field(1, ipV); }
      const gwV = parseIpv4ToFixed32(p.ipv4Config.gateway);
      if (gwV !== undefined) { ipDrop.add(2); if (gwV) iw.writeFixed32Field(2, gwV); }
      const snV = parseIpv4ToFixed32(p.ipv4Config.subnet);
      if (snV !== undefined) { ipDrop.add(3); if (snV) iw.writeFixed32Field(3, snV); }
      const dnV = parseIpv4ToFixed32(p.ipv4Config.dns);
      if (dnV !== undefined) { ipDrop.add(4); if (dnV) iw.writeFixed32Field(4, dnV); }
      if (ipDrop.size > 0) {
        drop.add(8);
        const mergedIp = mergeProtoMessage(existingIp, ipDrop, iw.finish());
        if (mergedIp.byteLength > 0) sw.writeBytesField(8, mergedIp);
      }
    }
    if (p.rsyslogServer !== undefined) { drop.add(9); if (p.rsyslogServer) sw.writeStringField(9, String(p.rsyslogServer)); }
    if (p.enabledProtocols !== undefined) { drop.add(10); sw.writeVarintField(10, Math.max(0, Math.round(Number(p.enabledProtocols)))); }
    if (p.ipv6Enabled !== undefined) { drop.add(11); sw.writeBoolField(11, Boolean(p.ipv6Enabled)); }
  } else if (subTag === 5) {
    const p = patch as RadioConfigSnapshot["display"];
    if (p.screenOnSecs !== undefined) { drop.add(1); sw.writeVarintField(1, Math.max(0, Math.round(Number(p.screenOnSecs)))); }
    if (p.gpsFormat !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.gpsFormat)))); }
    if (p.autoScreenCarouselSecs !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.autoScreenCarouselSecs)))); }
    if (p.compassNorthTop !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.compassNorthTop)); }
    if (p.flipScreen !== undefined) { drop.add(5); sw.writeBoolField(5, Boolean(p.flipScreen)); }
    if (p.units !== undefined) { drop.add(6); sw.writeVarintField(6, Number(p.units)); }
    if (p.oled !== undefined) { drop.add(7); sw.writeVarintField(7, Number(p.oled)); }
    if (p.displaymode !== undefined) { drop.add(8); sw.writeVarintField(8, Number(p.displaymode)); }
    if (p.headingBold !== undefined) { drop.add(9); sw.writeBoolField(9, Boolean(p.headingBold)); }
    if (p.wakeOnTapOrMotion !== undefined) { drop.add(10); sw.writeBoolField(10, Boolean(p.wakeOnTapOrMotion)); }
    if (p.compassOrientation !== undefined) { drop.add(11); sw.writeVarintField(11, Number(p.compassOrientation)); }
    if (p.use12hClock !== undefined) { drop.add(12); sw.writeBoolField(12, Boolean(p.use12hClock)); }
    if (p.useLongNodeName !== undefined) { drop.add(13); sw.writeBoolField(13, Boolean(p.useLongNodeName)); }
    if (p.enableMessageBubbles !== undefined) { drop.add(14); sw.writeBoolField(14, Boolean(p.enableMessageBubbles)); }
  } else if (subTag === 6) {
    const p = patch as RadioConfigSnapshot["lora"];
    if (p.usePreset !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.usePreset)); }
    if (p.modemPreset !== undefined) { drop.add(2); sw.writeVarintField(2, Number(p.modemPreset)); }
    if (p.bandwidth !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.bandwidth)))); }
    if (p.spreadFactor !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.spreadFactor)))); }
    if (p.codingRate !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.codingRate)))); }
    if (p.frequencyOffset !== undefined && Number.isFinite(Number(p.frequencyOffset))) {
      drop.add(6);
      sw.writeFloatField(6, Number(p.frequencyOffset));
    }
    if (p.region !== undefined) { drop.add(7); sw.writeVarintField(7, Number(p.region)); }
    if (p.hopLimit !== undefined) { drop.add(8); sw.writeVarintField(8, Math.max(0, Math.min(7, Math.round(Number(p.hopLimit))))); }
    if (p.txEnabled !== undefined) { drop.add(9); sw.writeBoolField(9, Boolean(p.txEnabled)); }
    if (p.txPower !== undefined) { drop.add(10); sw.writeInt32Field(10, Math.round(Number(p.txPower))); }
    if (p.channelNum !== undefined) { drop.add(11); sw.writeVarintField(11, Math.max(0, Math.round(Number(p.channelNum)))); }
    if (p.overrideDutyCycle !== undefined) { drop.add(12); sw.writeBoolField(12, Boolean(p.overrideDutyCycle)); }
    if (p.sx126xRxBoostedGain !== undefined) { drop.add(13); sw.writeBoolField(13, Boolean(p.sx126xRxBoostedGain)); }
    if (p.overrideFrequency !== undefined && Number.isFinite(Number(p.overrideFrequency))) {
      drop.add(14);
      sw.writeFloatField(14, Number(p.overrideFrequency));
    }
    if (p.paFanDisabled !== undefined) { drop.add(15); sw.writeBoolField(15, Boolean(p.paFanDisabled)); }
    if (Array.isArray(p.ignoreIncoming)) {
      drop.add(103);
      const nums = p.ignoreIncoming
        .map((x) => nodeIdToNum(x))
        .filter((n): n is number => n !== null && n > 0 && n !== 0xffffffff)
        .slice(0, 3);
      if (nums.length > 0) {
        const pw = new ProtoWriter();
        for (const n of nums) pw.writeRawVarint(n >>> 0);
        sw.writeBytesField(103, pw.finish());
      }
    }
    if (p.ignoreMqtt !== undefined) { drop.add(104); sw.writeBoolField(104, Boolean(p.ignoreMqtt)); }
    if (p.configOkToMqtt !== undefined) { drop.add(105); sw.writeBoolField(105, Boolean(p.configOkToMqtt)); }
    if (p.femLnaMode !== undefined) { drop.add(106); sw.writeVarintField(106, Math.max(0, Math.min(4, Math.round(Number(p.femLnaMode))))); }
    if (p.serialHalOnly !== undefined) { drop.add(107); sw.writeBoolField(107, Boolean(p.serialHalOnly)); }
  } else if (subTag === 7) {
    const p = patch as RadioConfigSnapshot["bluetooth"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.mode !== undefined) { drop.add(2); sw.writeVarintField(2, Number(p.mode)); }
    if (p.fixedPin !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.fixedPin)))); }
  } else if (subTag === 8) {
    const p = patch as RadioConfigSnapshot["security"];
    // Preserve existing public_key / private_key / admin_key unless explicitly dirty & valid 32-byte base64
    if (p.privateKeyDirty === true) {
      const pkBytes = tryDecode32ByteKeyBase64(p.privateKey);
      if (pkBytes) {
        drop.add(2);
        sw.writeBytesField(2, pkBytes);
      }
    }
    const rawAdminKeys = Array.isArray(p.adminKeys) ? p.adminKeys : p.adminKey;
    if (p.adminKeysDirty === true && Array.isArray(rawAdminKeys)) {
      drop.add(3);
      for (const kStr of rawAdminKeys.slice(0, 3)) {
        const kBytes = tryDecode32ByteKeyBase64(kStr);
        if (kBytes) sw.writeBytesField(3, kBytes);
      }
    }
    if (p.isManaged !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.isManaged)); }
    if (p.serialEnabled !== undefined) { drop.add(5); sw.writeBoolField(5, Boolean(p.serialEnabled)); }
    if (p.debugLogApiEnabled !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.debugLogApiEnabled)); }
    if (p.adminChannelEnabled !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.adminChannelEnabled)); }
  }

  const mergedSub = mergeProtoMessage(existingSub, drop, sw.finish());
  const cfgW = new ProtoWriter();
  cfgW.writeBytesField(subTag, mergedSub);
  const cfgBytes = cfgW.finish();

  const adminW = new ProtoWriter();
  adminW.writeBytesField(34, cfgBytes);
  appendSessionPasskey(adminW, sessionPasskey);

  const frW = new ProtoWriter();
  frW.writeVarintField(1, seqId >>> 0);
  frW.writeBytesField(5, cfgBytes);

  return { adminBytes: adminW.finish(), fromRadioBytes: frW.finish() };
}

export function encodeAdminSetModuleConfigAndFromRadio(
  subTag: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13,
  patch: Record<string, unknown>,
  existingFromRadioBytes?: Uint8Array,
  seqId = 1,
  sessionPasskey?: Uint8Array
): { adminBytes: Uint8Array; fromRadioBytes: Uint8Array } {
  const existingMod = existingFromRadioBytes ? extractFieldBytes(existingFromRadioBytes, 9) : undefined;
  const existingSub = existingMod ? extractFieldBytes(existingMod, subTag) : undefined;

  const drop = new Set<number>();
  const sw = new ProtoWriter();

  if (subTag === 1) {
    const p = patch as RadioConfigSnapshot["mqtt"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.address !== undefined) { drop.add(2); if (p.address) sw.writeStringField(2, String(p.address)); }
    if (p.username !== undefined) { drop.add(3); if (p.username) sw.writeStringField(3, String(p.username)); }
    if (p.password !== undefined) { drop.add(4); if (p.password) sw.writeStringField(4, String(p.password)); }
    if (p.encryptionEnabled !== undefined) { drop.add(5); sw.writeBoolField(5, Boolean(p.encryptionEnabled)); }
    if (p.jsonEnabled !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.jsonEnabled)); }
    if (p.tlsEnabled !== undefined) { drop.add(7); sw.writeBoolField(7, Boolean(p.tlsEnabled)); }
    if (p.root !== undefined) { drop.add(8); if (p.root) sw.writeStringField(8, String(p.root)); }
    if (p.proxyToClientEnabled !== undefined) { drop.add(9); sw.writeBoolField(9, Boolean(p.proxyToClientEnabled)); }
    if (p.mapReportingEnabled !== undefined) { drop.add(10); sw.writeBoolField(10, Boolean(p.mapReportingEnabled)); }
    if (p.mapReportSettings && typeof p.mapReportSettings === "object") {
      const existingMrs = existingSub ? extractFieldBytes(existingSub, 11) : undefined;
      const mDrop = new Set<number>();
      const mw = new ProtoWriter();
      const mrs = p.mapReportSettings;
      if (mrs.publishIntervalSecs !== undefined) {
        mDrop.add(1);
        mw.writeVarintField(1, Math.max(0, Math.round(Number(mrs.publishIntervalSecs))));
      }
      if (mrs.positionPrecision !== undefined) {
        mDrop.add(2);
        mw.writeVarintField(2, Math.max(0, Math.min(32, Math.round(Number(mrs.positionPrecision)))));
      }
      if (mrs.shouldReportLocation !== undefined) {
        mDrop.add(3);
        mw.writeBoolField(3, Boolean(mrs.shouldReportLocation));
      }
      if (mDrop.size > 0) {
        drop.add(11);
        const mergedMrs = mergeProtoMessage(existingMrs, mDrop, mw.finish());
        if (mergedMrs.byteLength > 0) sw.writeBytesField(11, mergedMrs);
      }
    }
  } else if (subTag === 2) {
    const p = patch as RadioConfigSnapshot["serial"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.echo !== undefined) { drop.add(2); sw.writeBoolField(2, Boolean(p.echo)); }
    if (p.rxd !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.rxd)))); }
    if (p.txd !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.txd)))); }
    if (p.baud !== undefined) { drop.add(5); sw.writeVarintField(5, Number(p.baud)); }
    if (p.timeout !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.timeout)))); }
    if (p.mode !== undefined) { drop.add(7); sw.writeVarintField(7, Number(p.mode)); }
    if (p.overrideConsoleSerialPort !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.overrideConsoleSerialPort)); }
  } else if (subTag === 3) {
    const p = patch as RadioConfigSnapshot["externalNotification"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.outputMs !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.outputMs)))); }
    if (p.output !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.output)))); }
    if (p.active !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.active)); }
    if (p.alertMessage !== undefined) { drop.add(5); sw.writeBoolField(5, Boolean(p.alertMessage)); }
    if (p.alertBell !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.alertBell)); }
    if (p.usePwm !== undefined) { drop.add(7); sw.writeBoolField(7, Boolean(p.usePwm)); }
    if (p.outputVibra !== undefined) { drop.add(8); sw.writeVarintField(8, Math.max(0, Math.round(Number(p.outputVibra)))); }
    if (p.outputBuzzer !== undefined) { drop.add(9); sw.writeVarintField(9, Math.max(0, Math.round(Number(p.outputBuzzer)))); }
    if (p.alertMessageVibra !== undefined) { drop.add(10); sw.writeBoolField(10, Boolean(p.alertMessageVibra)); }
    if (p.alertMessageBuzzer !== undefined) { drop.add(11); sw.writeBoolField(11, Boolean(p.alertMessageBuzzer)); }
    if (p.alertBellVibra !== undefined) { drop.add(12); sw.writeBoolField(12, Boolean(p.alertBellVibra)); }
    if (p.alertBellBuzzer !== undefined) { drop.add(13); sw.writeBoolField(13, Boolean(p.alertBellBuzzer)); }
    if (p.nagTimeout !== undefined) { drop.add(14); sw.writeVarintField(14, Math.max(0, Math.round(Number(p.nagTimeout)))); }
    if (p.useI2sAsBuzzer !== undefined) { drop.add(15); sw.writeBoolField(15, Boolean(p.useI2sAsBuzzer)); }
  } else if (subTag === 4) {
    const p = patch as RadioConfigSnapshot["storeForward"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.heartbeat !== undefined) { drop.add(2); sw.writeBoolField(2, Boolean(p.heartbeat)); }
    if (p.records !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.records)))); }
    if (p.historyReturnMax !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.historyReturnMax)))); }
    if (p.historyReturnWindow !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.historyReturnWindow)))); }
    if (p.isServer !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.isServer)); }
  } else if (subTag === 5) {
    const p = patch as RadioConfigSnapshot["rangeTest"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.sender !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.sender)))); }
    if (p.save !== undefined) { drop.add(3); sw.writeBoolField(3, Boolean(p.save)); }
    if (p.clearOnReboot !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.clearOnReboot)); }
  } else if (subTag === 6) {
    const p = patch as RadioConfigSnapshot["telemetry"];
    if (p.deviceUpdateInterval !== undefined) { drop.add(1); sw.writeVarintField(1, Math.max(0, Math.round(Number(p.deviceUpdateInterval)))); }
    if (p.environmentUpdateInterval !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.environmentUpdateInterval)))); }
    if (p.environmentMeasurementEnabled !== undefined) { drop.add(3); sw.writeBoolField(3, Boolean(p.environmentMeasurementEnabled)); }
    if (p.environmentScreenEnabled !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.environmentScreenEnabled)); }
    if (p.environmentDisplayFahrenheit !== undefined) { drop.add(5); sw.writeBoolField(5, Boolean(p.environmentDisplayFahrenheit)); }
    if (p.airQualityEnabled !== undefined) { drop.add(6); sw.writeBoolField(6, Boolean(p.airQualityEnabled)); }
    if (p.airQualityInterval !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.airQualityInterval)))); }
    if (p.powerMeasurementEnabled !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.powerMeasurementEnabled)); }
    if (p.powerUpdateInterval !== undefined) { drop.add(9); sw.writeVarintField(9, Math.max(0, Math.round(Number(p.powerUpdateInterval)))); }
    if (p.powerScreenEnabled !== undefined) { drop.add(10); sw.writeBoolField(10, Boolean(p.powerScreenEnabled)); }
    if (p.healthMeasurementEnabled !== undefined) { drop.add(11); sw.writeBoolField(11, Boolean(p.healthMeasurementEnabled)); }
    if (p.healthUpdateInterval !== undefined) { drop.add(12); sw.writeVarintField(12, Math.max(0, Math.round(Number(p.healthUpdateInterval)))); }
    if (p.healthScreenEnabled !== undefined) { drop.add(13); sw.writeBoolField(13, Boolean(p.healthScreenEnabled)); }
    if (p.deviceTelemetryEnabled !== undefined) { drop.add(14); sw.writeBoolField(14, Boolean(p.deviceTelemetryEnabled)); }
    if (p.airQualityScreenEnabled !== undefined) { drop.add(15); sw.writeBoolField(15, Boolean(p.airQualityScreenEnabled)); }
  } else if (subTag === 7) {
    const p = patch as RadioConfigSnapshot["cannedMessage"];
    if (p.rotary1Enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.rotary1Enabled)); }
    if (p.inputbrokerPinA !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.inputbrokerPinA)))); }
    if (p.inputbrokerPinB !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.inputbrokerPinB)))); }
    if (p.inputbrokerPinPress !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.inputbrokerPinPress)))); }
    if (p.inputbrokerEventCw !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.inputbrokerEventCw)))); }
    if (p.inputbrokerEventCcw !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.inputbrokerEventCcw)))); }
    if (p.inputbrokerEventPress !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.inputbrokerEventPress)))); }
    if (p.updown1Enabled !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.updown1Enabled)); }
    if (p.enabled !== undefined) { drop.add(9); sw.writeBoolField(9, Boolean(p.enabled)); }
    if (p.allowInputSource !== undefined) { drop.add(10); if (p.allowInputSource) sw.writeStringField(10, String(p.allowInputSource)); }
    if (p.sendBell !== undefined) { drop.add(11); sw.writeBoolField(11, Boolean(p.sendBell)); }
  } else if (subTag === 8) {
    const p = patch as RadioConfigSnapshot["audio"];
    if (p.codec2Enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.codec2Enabled)); }
    if (p.pttPin !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.pttPin)))); }
    if (p.bitrate !== undefined) { drop.add(3); sw.writeVarintField(3, Number(p.bitrate)); }
    if (p.i2sWs !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.round(Number(p.i2sWs)))); }
    if (p.i2sSd !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.round(Number(p.i2sSd)))); }
    if (p.i2sDin !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.i2sDin)))); }
    if (p.i2sSck !== undefined) { drop.add(7); sw.writeVarintField(7, Math.max(0, Math.round(Number(p.i2sSck)))); }
  } else if (subTag === 9) {
    const p = patch as RadioConfigSnapshot["remoteHardware"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.allowUndefinedPinAccess !== undefined) { drop.add(2); sw.writeBoolField(2, Boolean(p.allowUndefinedPinAccess)); }
    if (Array.isArray(p.availablePins)) {
      drop.add(3);
      for (const pin of p.availablePins) {
        if (!pin || typeof pin !== "object") continue;
        const pw = new ProtoWriter();
        if (pin.gpioPin !== undefined) pw.writeVarintField(1, Math.max(0, Math.round(Number(pin.gpioPin))));
        if (pin.name) pw.writeStringField(2, String(pin.name).slice(0, 24));
        if (pin.type !== undefined) pw.writeVarintField(3, Math.max(0, Math.round(Number(pin.type))));
        sw.writeBytesField(3, pw.finish());
      }
    }
  } else if (subTag === 10) {
    const p = patch as RadioConfigSnapshot["neighborInfo"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.updateInterval !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.updateInterval)))); }
    if (p.transmitOverLora !== undefined) { drop.add(3); sw.writeBoolField(3, Boolean(p.transmitOverLora)); }
  } else if (subTag === 11) {
    const p = patch as RadioConfigSnapshot["ambientLighting"];
    if (p.ledState !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.ledState)); }
    if (p.current !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.current)))); }
    if (p.red !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.min(255, Math.round(Number(p.red))))); }
    if (p.green !== undefined) { drop.add(4); sw.writeVarintField(4, Math.max(0, Math.min(255, Math.round(Number(p.green))))); }
    if (p.blue !== undefined) { drop.add(5); sw.writeVarintField(5, Math.max(0, Math.min(255, Math.round(Number(p.blue))))); }
  } else if (subTag === 12) {
    const p = patch as RadioConfigSnapshot["detectionSensor"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.minimumBroadcastSecs !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.minimumBroadcastSecs)))); }
    if (p.stateBroadcastSecs !== undefined) { drop.add(3); sw.writeVarintField(3, Math.max(0, Math.round(Number(p.stateBroadcastSecs)))); }
    if (p.sendBell !== undefined) { drop.add(4); sw.writeBoolField(4, Boolean(p.sendBell)); }
    if (p.name !== undefined) { drop.add(5); if (p.name) sw.writeStringField(5, String(p.name)); }
    if (p.monitorPin !== undefined) { drop.add(6); sw.writeVarintField(6, Math.max(0, Math.round(Number(p.monitorPin)))); }
    if (p.detectionTriggerType !== undefined) { drop.add(7); sw.writeVarintField(7, Number(p.detectionTriggerType)); }
    if (p.usePullup !== undefined) { drop.add(8); sw.writeBoolField(8, Boolean(p.usePullup)); }
  } else if (subTag === 13) {
    const p = patch as RadioConfigSnapshot["paxcounter"];
    if (p.enabled !== undefined) { drop.add(1); sw.writeBoolField(1, Boolean(p.enabled)); }
    if (p.paxcounterUpdateInterval !== undefined) { drop.add(2); sw.writeVarintField(2, Math.max(0, Math.round(Number(p.paxcounterUpdateInterval)))); }
    if (p.wifiThreshold !== undefined) { drop.add(3); sw.writeInt32Field(3, Math.round(Number(p.wifiThreshold))); }
    if (p.bleThreshold !== undefined) { drop.add(4); sw.writeInt32Field(4, Math.round(Number(p.bleThreshold))); }
  }

  const mergedSub = mergeProtoMessage(existingSub, drop, sw.finish());
  const modW = new ProtoWriter();
  modW.writeBytesField(subTag, mergedSub);
  const modBytes = modW.finish();

  const adminW = new ProtoWriter();
  adminW.writeBytesField(35, modBytes);
  appendSessionPasskey(adminW, sessionPasskey);

  const frW = new ProtoWriter();
  frW.writeVarintField(1, seqId >>> 0);
  frW.writeBytesField(9, modBytes);

  return { adminBytes: adminW.finish(), fromRadioBytes: frW.finish() };
}
