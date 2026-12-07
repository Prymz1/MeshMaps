import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface MeshMapsSweepPlugin {
  startForegroundSweep(options: { title: string; body: string; bigText?: string }): Promise<{ ok: boolean }>;
  updateForegroundSweep(options: { title: string; body: string; bigText?: string }): Promise<{ ok: boolean }>;
  stopForegroundSweep(): Promise<{ ok: boolean }>;
  notifyChat(options: { title: string; body: string }): Promise<{ ok: boolean }>;
  tcpConnect(options: { host: string; port: number }): Promise<{ ok: boolean }>;
  tcpWrite(options: { dataBase64: string }): Promise<{ ok: boolean }>;
  tcpDisconnect(): Promise<{ ok: boolean }>;
  pushTcpFromRadio(options: {
    cid?: string;
    framesBase64: string[];
  }): Promise<{ ok: boolean }>;
  ackTcpToRadio(options: {
    reqId: number;
    cid: string;
    framesBase64: string[];
  }): Promise<{ ok: boolean }>;
  resetTcpClients(): Promise<{ ok: boolean }>;
  getBridgeInfo(): Promise<{ ok: boolean; tcpRelayEnabled: boolean }>;
  setTcpRelay(options: { enabled: boolean }): Promise<{ ok: boolean; tcpRelayEnabled: boolean }>;
  shareCsv(options: { fileName: string; content: string }): Promise<{ ok: boolean }>;
  addListener(
    eventName: "nativeTick",
    listenerFunc: (data: { ts: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "tcpFrame",
    listenerFunc: (data: { dataBase64: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "tcpClosed",
    listenerFunc: (data: { reason: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "tcpToRadio",
    listenerFunc: (data: { reqId: number; cid: string; dataBase64: string }) => void
  ): Promise<PluginListenerHandle>;
}

export const MeshMapsSweep = registerPlugin<MeshMapsSweepPlugin>("MeshMapsSweep");
