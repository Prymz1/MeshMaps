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
  role?: string;
}

export interface DecodedPosition {
  lat?: number;
  lon?: number;
  altitude?: number;
  time?: number;
  satsInView?: number;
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
  powerMetrics?: DecodedPowerMetrics;
  routeDiscovery?: DecodedRouteDiscovery;
  neighborInfo?: DecodedNeighborInfo;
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
    else if (fieldNo === 7 && wireType === 0) out.role = roleEnumToName(r.readVarint32());
    else r.skip(wireType);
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

function decodeTelemetry(bytes: Uint8Array): { dm?: DecodedDeviceMetrics; pm?: DecodedPowerMetrics } {
  const r = new ProtoReader(bytes);
  let dm: DecodedDeviceMetrics | undefined;
  let pm: DecodedPowerMetrics | undefined;
  while (!r.eof()) {
    const { fieldNo, wireType } = r.readTag();
    if (fieldNo === 2 && wireType === 2) dm = decodeDeviceMetrics(r.readBytes());
    else if (fieldNo === 5 && wireType === 2) pm = decodePowerMetrics(r.readBytes());
    else r.skip(wireType);
  }
  return { dm, pm };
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
    else r.skip(wireType);
  }
  const id = (user?.id && user.id.startsWith("!")) ? user.id.toLowerCase() : numToNodeId(num);
  return { num, id, user, position, snr, lastHeard, deviceMetrics, channel, viaMqtt, hopsAway, isFavorite };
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
          pkt.powerMetrics = tel.pm;
        } else if (pkt.portnum === PORTNUM.TRACEROUTE_APP) {
          pkt.routeDiscovery = decodeRouteDiscovery(payload);
        } else if (pkt.portnum === PORTNUM.NEIGHBORINFO_APP) {
          pkt.neighborInfo = decodeNeighborInfo(payload);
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
  hopLimit = 7
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TEXT_MESSAGE_APP);
  dataW.writeStringField(2, text);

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
  md.writeBoolField(10, true); // hasPKC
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
    pos.writeFixed32Field(1, Math.round(node.lat * 1e7) >>> 0);
    pos.writeFixed32Field(2, Math.round(node.lon * 1e7) >>> 0);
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
  }
): Uint8Array {
  const dataW = new ProtoWriter();
  dataW.writeVarintField(1, PORTNUM.TEXT_MESSAGE_APP);
  dataW.writeStringField(2, chat.text);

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
