import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface AppUpdateStatus {
  ok: boolean;
  isMobileApk?: boolean;
  offline?: boolean;
  channel?: string;
  releaseTag?: string;
  currentVersion: string;
  currentVersionCode?: number;
  latestVersion: string;
  latestVersionCode?: number;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
  apkSha256?: string;
  apkSizeBytes?: number;
  releaseUrl?: string;
  publishedAt?: string;
  releaseNotes?: string;
  statusNote?: string;
}

export interface AppUpdateProgress {
  ok?: boolean;
  state?: "idle" | "running" | "awaiting_permission" | "installer_launched" | "complete" | "error";
  step?: number;
  totalSteps?: number;
  percent?: number;
  message?: string;
  updatedAt?: number;
}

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
  checkAppUpdate(options?: { force?: boolean; includePrerelease?: boolean }): Promise<AppUpdateStatus>;
  startAppUpdate(options?: { targetTag?: string; includePrerelease?: boolean }): Promise<{ ok: boolean; status?: string; error?: string }>;
  getAppUpdateProgress(): Promise<AppUpdateProgress>;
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
