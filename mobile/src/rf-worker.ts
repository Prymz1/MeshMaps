import {
  computeConnectednessScore,
  computeOptimalRelaySites,
  solveSplatHeatmapAndLinks,
  type DemTileMap,
  type RfInputNode,
  type RfScopeMode,
  type RfTraceInput,
  type RfViewMode,
} from "./rf-solver-core";

export interface WorkerRequest {
  id: number;
  cmd: "solveCoverage" | "solvePlanner";
  nodes: RfInputNode[];
  traces: Record<string, RfTraceInput>;
  sweepsCount?: number;
  dem: DemTileMap;
  options?: {
    topK?: number;
    customLat?: number;
    customLon?: number;
    rasterSize?: number;
    focusNodeId?: string | null;
    viewMode?: RfViewMode;
    scopeMode?: RfScopeMode;
    contoursOn?: boolean;
    liveWindowSec?: number | null;
  };
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.cmd === "solveCoverage") {
      const { coverageGeoJson, splat } = solveSplatHeatmapAndLinks(req.nodes, req.traces || {}, req.dem, {
        focusNodeId: req.options?.focusNodeId ?? null,
        rasterSize: req.options?.rasterSize ?? 448,
        viewMode: req.options?.viewMode ?? "dbm",
        scopeMode: req.options?.scopeMode ?? "reachable",
        contoursOn: Boolean(req.options?.contoursOn),
        liveWindowSec: req.options?.liveWindowSec,
      });
      const connectedness = computeConnectednessScore(req.nodes, coverageGeoJson, req.traces || {});
      const transfer: Transferable[] = [];
      if (splat?.rgba?.buffer) {
        transfer.push(splat.rgba.buffer);
      }
      (self as unknown as Worker).postMessage(
        { id: req.id, ok: true, coverage: coverageGeoJson, splat, connectedness },
        transfer
      );
    } else if (req.cmd === "solvePlanner") {
      const result = computeOptimalRelaySites(
        req.nodes,
        req.traces || {},
        req.sweepsCount ?? 0,
        req.dem,
        req.options || {}
      );
      (self as unknown as Worker).postMessage({ id: req.id, ok: true, result });
    }
  } catch (err) {
    (self as unknown as Worker).postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
