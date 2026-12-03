import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface MeshMapsSweepPlugin {
  startForegroundSweep(options: { title: string; body: string; bigText?: string }): Promise<{ ok: boolean }>;
  updateForegroundSweep(options: { title: string; body: string; bigText?: string }): Promise<{ ok: boolean }>;
  stopForegroundSweep(): Promise<{ ok: boolean }>;
  notifyChat(options: { title: string; body: string }): Promise<{ ok: boolean }>;
  tcpConnect(options: { host: string; port: number }): Promise<{ ok: boolean }>;
  tcpWrite(options: { dataBase64: string }): Promise<{ ok: boolean }>;
  tcpDisconnect(): Promise<{ ok: boolean }>;
  updateMeshWebSession(options: {
    sessionJson: string;
    chatsJson: string;
  }): Promise<{ ok: boolean }>;
  pushMeshWebFromRadio(options: {
    cid?: string;
    replaceQueue?: boolean;
    framesBase64: string[];
  }): Promise<{ ok: boolean }>;
  ackMeshWebToRadio(options: {
    reqId: number;
    cid: string;
    replaceQueue?: boolean;
    framesBase64: string[];
  }): Promise<{ ok: boolean }>;
  resetMeshWebClients(): Promise<{ ok: boolean }>;
  getBridgeInfo(): Promise<{ ok: boolean; authToken: string; tcpRelayEnabled: boolean }>;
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
    eventName: "meshwebToRadio",
    listenerFunc: (data: { reqId: number; cid: string; hasOpfs: boolean; dataBase64: string }) => void
  ): Promise<PluginListenerHandle>;
}

export const MeshMapsSweep = registerPlugin<MeshMapsSweepPlugin>("MeshMapsSweep");
