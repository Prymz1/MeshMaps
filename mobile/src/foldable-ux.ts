/**
 * Clean Mobile & Galaxy Z Fold 7 (`SM-F966U`) UX Layer (v3):
 * - Auto-expands fullscreen across the 8" inner display on unfold and adapts fluidly to Android OS Multi-Window / Split-Screen mode next to other apps.
 * - Removes any extra floating bar on the map: ONLY the clean `☰` button sits in the top-right corner and pops down on demand.
 * - Defeats `ui/index.html` `MESHMAPS_IFRAME_FIT_V2`'s 200px inline height clamp so Workspace views always fill 100% height.
 * - Keeps the 5-tab single-view segmented panel (`📡 Trace | 👑 KING | 🎛️ Nodes | 🗺️ Layers | 🧭 Route`).
 */

type SheetDetent = "peek" | "half" | "full";
type PanelTab = "trace" | "king" | "nodes" | "layers" | "route";

const WIDE_LAYOUT_MIN_W = 600;
const WIDE_LAYOUT_MIN_H = 460;

export function installFoldableMobileUX(): void {
  let vp = document.querySelector('meta[name="viewport"]') as HTMLMetaElement | null;
  if (!vp) {
    vp = document.createElement("meta");
    vp.name = "viewport";
    document.head.appendChild(vp);
  }
  vp.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";

  const style = document.createElement("style");
  style.id = "mm-foldable-ux-styles";
  style.textContent = `
    :root {
      --mm-safe-top: var(--safe-area-inset-top, env(safe-area-inset-top, 24px));
      --mm-safe-bottom: var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 12px));
    }

    /* Map always auto-expands to 100% of the app window (Folded, Unfolded Fullscreen, or Android OS Split-Screen) */
    body[data-mm-mobile="1"] #map {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100dvh !important;
    }

    /* Clean single top-right ☰ button — generous 44px button + 66px invisible fat-finger touch halo! */
    body[data-mm-mobile="1"] #mmTopRightWrap {
      position: fixed !important;
      top: calc(6px + var(--mm-safe-top)) !important;
      right: 8px !important;
      z-index: 3200 !important;
      display: flex !important;
      flex-direction: column !important;
      align-items: flex-end !important;
      gap: 8px !important;
    }
    body[data-mm-mobile="1"] #mmHamburgerBtn {
      width: 44px !important;
      height: 44px !important;
      border-radius: 11px !important;
      position: relative !important;
    }
    body[data-mm-mobile="1"] #mmHamburgerBtn::before {
      content: "";
      position: absolute;
      inset: -11px;
    }
    body[data-mm-mobile="1"] #mmHamburgerBtn .mm-bar {
      width: 19px !important;
      height: 2.2px !important;
    }
    body[data-mm-mobile="1"] #mmNavDropdown {
      width: min(282px, calc(100vw - 20px)) !important;
      padding: 10px !important;
      border-radius: 14px !important;
    }
    body[data-mm-mobile="1"] #mmNavDropdown .mm-nav-item {
      min-height: 52px !important;
      padding: 12px 14px !important;
      margin-bottom: 3px !important;
      font-size: 13.5px !important;
    }
    body[data-mm-mobile="1"] .maplibregl-ctrl-top-right {
      top: calc(60px + var(--mm-safe-top)) !important;
    }

    /* Generous thumb-friendly hitbox on the "MeshMaps" dropdown panel header & chevron */
    body[data-mm-mobile="1"] #panelHeader {
      min-height: 50px !important;
      padding: 12px 14px !important;
      position: relative !important;
    }
    body[data-mm-mobile="1"] #panelHeader::before {
      content: "";
      position: absolute;
      inset: -6px -4px -4px -4px;
    }
    body[data-mm-mobile="1"] #panelHeader #chev {
      width: 30px !important;
      height: 30px !important;
      border-radius: 8px !important;
      background: rgba(30, 41, 59, 0.85) !important;
      border: 1px solid #334155 !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      font-size: 15px !important;
      color: #e2e8f0 !important;
      flex-shrink: 0 !important;
    }

    /* Desktop Node Info Card (.nomad-pop) — elevated cleanly above #panel so tapping any node bar always shows full card! */
    body[data-mm-mobile="1"] .maplibregl-popup,
    body[data-mm-mobile="1"] .nomad-pop {
      z-index: 2250 !important;
    }
    body[data-mm-mobile="1"] .nomad-pop .maplibregl-popup-content {
      min-width: min(268px, calc(100vw - 20px)) !important;
      max-width: min(312px, calc(100vw - 16px)) !important;
      max-height: calc(100dvh - 110px - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
      overflow-y: auto !important;
      -webkit-overflow-scrolling: touch !important;
    }
    body[data-mm-mobile="1"] .nd-btns {
      display: flex !important;
      flex-wrap: wrap !important;
      gap: 5px !important;
    }
    body[data-mm-mobile="1"] .nd-btns button {
      flex: 1 1 calc(33.33% - 4px) !important;
      min-height: 36px !important;
      padding: 6px 6px !important;
      font-size: 11.5px !important;
      text-align: center !important;
    }
    body[data-mm-mobile="1"] .nd-action-grid {
      display: grid !important;
      grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
      gap: 6px !important;
    }
    body[data-mm-mobile="1"] .nd-action-grid button {
      min-height: 38px !important;
      padding: 6px 6px !important;
      font-size: 11px !important;
    }

    /* Unified Top-Left Map Status Pill Stack (prevents Viewshed, Route Pins & Past Trace pills from colliding or covering ☰) */
    #mmTopPillStack {
      position: fixed;
      top: calc(8px + var(--mm-safe-top));
      left: 8px;
      right: 62px;
      z-index: 2150;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
      pointer-events: none;
    }
    body[data-mm-mobile="1"].mm-ws-fullscreen #mmTopPillStack {
      display: none !important;
    }

    /* Floating 1-Tap "✕ Clear Pins" Map Pill (appears ONLY when Start or End pin is placed on map!) */
    #mmQuickPinPill {
      position: relative;
      display: none;
      align-items: center;
      gap: 6px;
      padding: 4px 6px 4px 11px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.94);
      border: 1.5px solid #ef4444;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(8px);
      white-space: nowrap;
      max-width: 100%;
      box-sizing: border-box;
      pointer-events: auto;
    }
    #mmQuickPinPill.visible {
      display: inline-flex;
    }
    body[data-mm-mobile="1"].mm-ws-fullscreen #mmQuickPinPill {
      display: none !important;
    }
    #mmQuickPinLbl {
      font-size: 11.5px;
      font-weight: 700;
      color: #f8fafc;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #mmQuickPinClearBtn {
      padding: 5px 10px !important;
      min-height: 28px !important;
      border-radius: 999px !important;
      background: #dc2626 !important;
      border: 1px solid #f87171 !important;
      color: #ffffff !important;
      font-size: 11.5px !important;
      font-weight: 800 !important;
      cursor: pointer;
      flex-shrink: 0;
    }
    #mmQuickPinStepsBtn {
      padding: 5px 9px !important;
      min-height: 28px !important;
      border-radius: 999px !important;
      background: #1d4ed8 !important;
      border: 1px solid #60a5fa !important;
      color: #ffffff !important;
      font-size: 11px !important;
      font-weight: 700 !important;
      cursor: pointer;
      flex-shrink: 0;
    }

    /* Floating Single-Node Viewshed Active Pill */
    #mmViewshedPill {
      position: relative;
      display: none;
      align-items: center;
      gap: 7px;
      padding: 4px 7px 4px 11px;
      border-radius: 999px;
      background: rgba(8, 47, 73, 0.95);
      border: 1.5px solid #22d3ee;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(8px);
      white-space: nowrap;
      max-width: 100%;
      box-sizing: border-box;
      pointer-events: auto;
    }
    #mmViewshedPill.visible {
      display: inline-flex;
    }
    body[data-mm-mobile="1"].mm-ws-fullscreen #mmViewshedPill {
      display: none !important;
    }
    #mmViewshedLbl {
      font-size: 11.5px;
      font-weight: 700;
      color: #ecfeff;
      max-width: 195px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #mmViewshedExitBtn {
      padding: 4px 9px !important;
      min-height: 26px !important;
      border-radius: 999px !important;
      background: #0e7490 !important;
      border: 1px solid #67e8f9 !important;
      color: #ffffff !important;
      font-size: 11px !important;
      font-weight: 800 !important;
      cursor: pointer;
    }
    .nd-action-grid button.b-viewshed,
    .nd-btns button.b-viewshed {
      background: #0e7490 !important;
      border-color: #22d3ee !important;
      color: #ecfeff !important;
      font-weight: 700 !important;
    }
    .nd-action-grid button.b-viewshed.active,
    .nd-btns button.b-viewshed.active {
      background: #059669 !important;
      border-color: #34d399 !important;
      color: #ffffff !important;
    }

    /* Hide #panel completely when Full-Screen Workspace (Radio Switcher / Chat) is open */
    body[data-mm-mobile="1"].mm-ws-fullscreen #panel {
      display: none !important;
    }

    /* Workspace Container — ☰ three-dashes menu is the ONLY page switcher! Hide redundant #mmWsBar completely! */
    body[data-mm-mobile="1"] #mmWorkspace {
      position: fixed !important;
      top: 0 !important;
      bottom: 0 !important;
      left: 0 !important;
      right: 0 !important;
      width: 100% !important;
      height: 100dvh !important;
      min-height: 100dvh !important;
      max-height: none !important;
      z-index: 3000 !important;
      padding-top: var(--mm-safe-top) !important;
      padding-bottom: var(--mm-safe-bottom) !important;
      background: #0b101a !important;
      box-sizing: border-box !important;
    }
    body[data-mm-mobile="1"] #mmWsBar {
      display: none !important;
      height: 0 !important;
      min-height: 0 !important;
    }

    /* Defeat MESHMAPS_IFRAME_FIT_V2 inline 200px height clamp permanently — iframes get 100% height! */
    body[data-mm-mobile="1"] .mm-ws-frame {
      display: none !important;
    }
    body[data-mm-mobile="1"] .mm-ws-frame.active {
      display: block !important;
      flex: 1 1 auto !important;
      width: 100% !important;
      height: calc(100dvh - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
      min-height: calc(100dvh - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
      max-height: none !important;
      border: 0 !important;
    }

    /* Segmented 5-Tab Bar inside #panelBody */
    #mmPanelSegTabs {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 4px;
      background: #090d16;
      padding: 4px;
      border-radius: 9px;
      border: 1px solid #243247;
      flex-shrink: 0;
    }
    .mm-pseg-btn {
      display: flex !important;
      flex-direction: column !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 2px !important;
      padding: 6px 2px !important;
      border-radius: 7px !important;
      border: 1px solid transparent !important;
      background: transparent !important;
      color: #94a3b8 !important;
      font-size: 10px !important;
      font-weight: 700 !important;
      text-align: center;
      cursor: pointer;
      min-height: 42px !important;
      line-height: 1.15;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    @media (max-width: 380px) {
      .mm-pseg-btn {
        font-size: 10.2px !important;
        padding: 6px 1px !important;
        letter-spacing: -0.2px;
      }
    }
    .mm-pseg-btn.active {
      background: #1e293b !important;
      border-color: #38bdf8 !important;
      color: #f8fafc !important;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
    }

    /* Show ONLY the active tab's card(s) inside #panelBody — never squish or clip cards! */
    body[data-mm-mobile="1"] #panelBody {
      flex: 1 1 auto !important;
      min-height: 0 !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      -webkit-overflow-scrolling: touch !important;
      overscroll-behavior: contain !important;
      touch-action: pan-y !important;
      padding-bottom: 18px !important;
    }
    body[data-mm-mobile="1"] #panelBody > .mm-subcard,
    body[data-mm-mobile="1"] #panelBody > #mmConnCard,
    body[data-mm-mobile="1"] #panelBody > #rfLegend,
    body[data-mm-mobile="1"] #panelBody > .hint {
      display: none !important;
      flex-shrink: 0 !important;
      overflow: visible !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="trace"] #panelBody > #mmConnCard,
    body[data-mm-mobile="1"][data-mm-ptab="trace"] #panelBody > #mmSecTrace {
      display: flex !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="king"] #panelBody > #mmSecPlanner {
      display: flex !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="nodes"] #panelBody > #mmSecFilters {
      display: flex !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #mmSecRfHeatmap,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #mmSecLayers,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #mmSecOfflineCache,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend {
      display: flex !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="route"] #panelBody > #mmSecNav {
      display: flex !important;
    }

    /* Single-card tabs stay expanded; Layers tab cards are individually collapsible! */
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > .mm-subcard .mm-sc-body,
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > #rfLegend #rfLegendBody {
      display: flex !important;
      flex-direction: column;
      flex-shrink: 0 !important;
      overflow: visible !important;
    }
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > .mm-subcard .mm-sc-chev,
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > #rfLegend #legChev {
      display: none !important;
    }
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > .mm-subcard .mm-sc-hdr,
    body[data-mm-mobile="1"]:not([data-mm-ptab="layers"]) #panelBody > #rfLegend #rfLegendHeader {
      cursor: default !important;
    }

    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > .mm-subcard:not(.collapsed) > .mm-sc-body,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend:not(.collapsed) > #rfLegendBody {
      display: flex !important;
      flex-direction: column;
      flex-shrink: 0 !important;
      overflow: visible !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > .mm-subcard.collapsed > .mm-sc-body,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend.collapsed > #rfLegendBody {
      display: none !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > .mm-subcard .mm-sc-chev,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend #legChev {
      display: inline-block !important;
      font-size: 12px !important;
      color: #94a3b8 !important;
      transition: transform 0.18s ease !important;
      transform: rotate(0deg);
    }
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > .mm-subcard.collapsed .mm-sc-chev,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend.collapsed #legChev {
      transform: rotate(-90deg) !important;
    }
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > .mm-subcard .mm-sc-hdr,
    body[data-mm-mobile="1"][data-mm-ptab="layers"] #panelBody > #rfLegend #rfLegendHeader {
      cursor: pointer !important;
      min-height: 44px !important;
      padding: 10px 12px !important;
    }

    /* RF Heatmap Multi-View Segmented Controls */
    .mm-rf-grp-lbl {
      font-size: 10.5px;
      font-weight: 700;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 3px;
    }
    .mm-rf-seg {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px;
      background: #0b111e;
      padding: 3px;
      border-radius: 7px;
      border: 1px solid #1e293b;
    }
    .mm-rf-seg-btn {
      appearance: none;
      background: transparent;
      border: 1px solid transparent;
      color: #94a3b8;
      font-size: 11px;
      font-weight: 700;
      padding: 6px 4px;
      border-radius: 5px;
      cursor: pointer;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: all 0.14s ease;
    }
    .mm-rf-seg-btn.active {
      background: #0369a1;
      border-color: #38bdf8;
      color: #f8fafc;
      box-shadow: 0 2px 8px rgba(2, 132, 199, 0.35);
    }
    .mm-rf-toggles-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      background: #0b111e;
      padding: 6px 8px;
      border-radius: 7px;
      border: 1px solid #1e293b;
    }
    .mm-rf-toggles-grid label.toggle {
      font-size: 11.5px !important;
      font-weight: 600;
      color: #e2e8f0;
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin: 0 !important;
    }

    body[data-mm-mobile="1"] .declutter-wrap.row,
    body[data-mm-mobile="1"] #mmSecLayers .layers {
      display: grid !important;
      grid-template-columns: 1fr 1fr !important;
      gap: 7px 10px !important;
      padding: 8px !important;
    }
    body[data-mm-mobile="1"] .declutter-wrap label.toggle,
    body[data-mm-mobile="1"] #mmSecLayers label.toggle {
      font-size: 12px !important;
      min-height: 28px;
      display: flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    body[data-mm-mobile="1"] #panelBody > .bridge-bar {
      display: flex !important;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 2px !important;
      flex-shrink: 0;
    }

    /* Bottom-Sheet Drag Handle (Cover Display) — wider & taller thumb target */
    #mmSheetGripWrap {
      display: none;
      width: 100%;
      padding: 11px 0 4px;
      min-height: 24px;
      justify-content: center;
      align-items: center;
      touch-action: none;
      cursor: grab;
      flex-shrink: 0;
    }
    #mmSheetGrip {
      width: 52px;
      height: 5px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.68);
    }

    /* =====================================================================
       OUTER COVER DISPLAY (< 540px) — Always expands fully for active tab!
       ===================================================================== */
    body[data-mm-form="cover"] #mmSheetGripWrap {
      display: flex;
    }
    body[data-mm-form="cover"] #panel {
      top: auto !important;
      left: 6px !important;
      right: 6px !important;
      bottom: calc(6px + var(--mm-safe-bottom)) !important;
      width: auto !important;
      max-height: calc(100dvh - 54px - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
      border-radius: 15px !important;
      z-index: 1500 !important;
      transition: max-height 0.18s ease !important;
    }
    body[data-mm-form="cover"] #panel[data-detent="peek"] {
      max-height: 98px !important;
    }
    body[data-mm-form="cover"] #panel[data-detent="peek"] #panelBody {
      display: none !important;
    }
    body[data-mm-form="cover"] #panel[data-detent="half"] {
      max-height: calc(54dvh - var(--mm-safe-bottom)) !important;
    }
    body[data-mm-form="cover"] #panel[data-detent="full"] {
      max-height: calc(100dvh - 54px - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
    }
    body[data-mm-form="cover"] .maplibregl-ctrl-bottom-right {
      bottom: calc(92px + var(--mm-safe-bottom)) !important;
    }

    /* =====================================================================
       UNFOLDED INNER DISPLAY / Z-FOLD 7 / WIDE MULTI-WINDOW (>= 600px W & >= 460px H)
       Persistent 380px left Command Rail + unobstructed right Map Canvas
       ===================================================================== */
    body[data-mm-form="unfolded"] #panel {
      top: calc(12px + var(--mm-safe-top)) !important;
      left: 12px !important;
      right: auto !important;
      bottom: auto !important;
      width: min(380px, calc(100vw - 74px)) !important;
      max-height: calc(100dvh - 24px - var(--mm-safe-top) - var(--mm-safe-bottom)) !important;
      border-radius: 14px !important;
      background: rgba(15, 20, 30, 0.94) !important;
      border: 1px solid #334155 !important;
      z-index: 1500 !important;
    }
    body[data-mm-form="unfolded"] #panel.collapsed {
      width: min(278px, calc(100vw - 74px)) !important;
    }
    body[data-mm-form="unfolded"] #mmTopPillStack {
      top: calc(12px + var(--mm-safe-top)) !important;
      left: calc(min(380px, calc(100vw - 74px)) + 24px) !important;
      right: 64px !important;
      transition: left 0.16s ease;
    }
    body[data-mm-form="unfolded"]:has(#panel.collapsed) #mmTopPillStack {
      left: calc(min(278px, calc(100vw - 74px)) + 24px) !important;
    }
    body[data-mm-form="unfolded"] .maplibregl-ctrl-bottom-right {
      bottom: calc(12px + var(--mm-safe-bottom)) !important;
    }
  `;
  document.head.appendChild(style);

  const setupDom = () => {
    document.body.dataset.mmMobile = "1";
    document.body.dataset.mmPtab = "trace";

    let currentDetent: SheetDetent = "peek";

    const panel = document.getElementById("panel");
    const panelHeader = document.getElementById("panelHeader");
    const panelBody = document.getElementById("panelBody");
    const ws = document.getElementById("mmWorkspace");

    const stripIframeInlineClamp = () => {
      if (ws) {
        ws.style.removeProperty("height");
        ws.style.removeProperty("max-height");
      }
      ["mmFrameSwitcher", "mmFrameChat"].forEach((id) => {
        const fr = document.getElementById(id);
        if (fr) {
          fr.style.removeProperty("height");
          fr.style.removeProperty("max-height");
        }
      });
    };

    // Neutralize MESHMAPS_IFRAME_FIT_V2's 400ms inline style clobber whenever it touches style attributes
    ["mmFrameSwitcher", "mmFrameChat"].forEach((id) => {
      const fr = document.getElementById(id);
      if (fr) {
        const mo = new MutationObserver(() => {
          if (fr.style.height || fr.style.maxHeight) {
            stripIframeInlineClamp();
          }
        });
        mo.observe(fr, { attributes: true, attributeFilter: ["style"] });
      }
    });

    const triggerMapResize = () => {
      stripIframeInlineClamp();
      const m = window.__mmMap;
      if (m && typeof m.resize === "function") {
        try {
          m.resize();
        } catch {
          /* ignore */
        }
      }
    };

    const setDetent = (d: SheetDetent) => {
      currentDetent = d;
      if (!panel) return;
      panel.dataset.detent = d;
      if (d === "peek") panel.classList.add("collapsed");
      else panel.classList.remove("collapsed");
    };

    window.__mmCollapseCoverSheet = () => {
      if (document.body.dataset.mmForm === "cover" && currentDetent !== "peek") {
        setDetent("peek");
        return true;
      }
      return false;
    };

    const layersCardIds = ["mmSecRfHeatmap", "mmSecLayers", "mmSecOfflineCache", "rfLegend"];
    const loadCollapsedLayersCards = (): Set<string> => {
      try {
        const raw = localStorage.getItem("mm_layers_collapsed_v1");
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return new Set(parsed.map(String));
        }
      } catch {
        /* ignore */
      }
      return new Set(["rfLegend"]);
    };
    const saveCollapsedLayersCards = () => {
      try {
        const collapsed = layersCardIds.filter((id) => document.getElementById(id)?.classList.contains("collapsed"));
        localStorage.setItem("mm_layers_collapsed_v1", JSON.stringify(collapsed));
      } catch {
        /* ignore */
      }
    };
    const applySavedLayersCollapsedState = () => {
      const saved = loadCollapsedLayersCards();
      for (const id of layersCardIds) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle("collapsed", saved.has(id));
      }
    };

    const setActiveTab = (tab: PanelTab) => {
      document.body.dataset.mmPtab = tab;
      document.querySelectorAll(".mm-pseg-btn").forEach((b) => {
        const bTab = b.getAttribute("data-ptab") || b.getAttribute("data-mm-ptab-btn");
        b.classList.toggle("active", bTab === tab);
      });
      if (tab === "layers") {
        applySavedLayersCollapsedState();
        void refreshOfflineCacheCard();
      } else {
        const mapIds: Record<Exclude<PanelTab, "layers">, string[]> = {
          trace: ["mmSecTrace"],
          king: ["mmSecPlanner"],
          nodes: ["mmSecFilters"],
          route: ["mmSecNav"],
        };
        for (const id of mapIds[tab]) {
          document.getElementById(id)?.classList.remove("collapsed");
        }
      }
      if (document.body.dataset.mmForm === "cover") {
        setDetent("full");
      } else if (panel) {
        panel.classList.remove("collapsed");
      }
      if (panelBody) panelBody.scrollTop = 0;
    };

    const renderDynamicRfScale = (viewMode: "dbm" | "hops" | "margin") => {
      const scaleEl = document.getElementById("mmRfDynamicScale");
      const badgeEl = document.getElementById("mmBadgeRfMode");
      const chkRfEl = document.getElementById("chkRf") as HTMLInputElement | null;
      const rfOn = chkRfEl ? chkRfEl.checked : true;

      if (badgeEl) {
        if (!rfOn) badgeEl.textContent = "OFF";
        else if (viewMode === "hops") badgeEl.textContent = "0-Hop vs Relay";
        else if (viewMode === "margin") badgeEl.textContent = "Link Margin";
        else badgeEl.textContent = "Signal dBm";
      }
      if (!scaleEl) return;

      if (viewMode === "hops") {
        scaleEl.innerHTML = `
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px">
            <div style="padding:4px 7px;border-radius:5px;background:rgba(14,165,233,0.16);border:1px solid rgba(56,189,248,0.45);font-size:10px;color:#bae6fd;font-weight:700;text-align:center">
              &#9632; Direct 0-Hop (My Radio)
            </div>
            <div style="padding:4px 7px;border-radius:5px;background:rgba(16,185,129,0.16);border:1px solid rgba(245,158,11,0.5);font-size:10px;color:#fde68a;font-weight:700;text-align:center">
              &#9632; Relay-Extended (KING/Mesh)
            </div>
          </div>
        `;
      } else if (viewMode === "margin") {
        scaleEl.innerHTML = `
          <div style="height:8px;border-radius:999px;background:linear-gradient(90deg,#ef4444 0% 22%,#f59e0b 25% 52%,#10b981 55% 80%,#06b6d4 83% 100%);border:1px solid rgba(255,255,255,0.16)"></div>
          <div style="display:flex;justify-content:space-between;font-size:9.5px;color:#cbd5e1;font-variant-numeric:tabular-nums">
            <span>0-7dB Fringe</span><span>7-15dB Mobile</span><span>15-25dB Solid</span><span>25+dB</span>
          </div>
        `;
      } else {
        scaleEl.innerHTML = `
          <div style="height:8px;border-radius:999px;background:linear-gradient(90deg,#be185d 0%,#dc2626 14%,#f97316 32%,#facc15 52%,#22c55e 74%,#06b6d4 90%,#67e8f9 100%);border:1px solid rgba(255,255,255,0.16)"></div>
          <div style="display:flex;justify-content:space-between;font-size:9.5px;color:#cbd5e1;font-variant-numeric:tabular-nums">
            <span>-131 dBm</span><span>-120</span><span>-108</span><span>-96</span><span>&gt;-86 dBm</span>
          </div>
        `;
      }
    };

    // Dedicated Collapsible "📡 RF Heatmap & Viewshed" Card inside Layers Tab (idempotent with ui/index.html)
    let rfCard = document.getElementById("mmSecRfHeatmap");
    if (panelBody && !rfCard) {
      rfCard = document.createElement("div");
      rfCard.id = "mmSecRfHeatmap";
      rfCard.className = "mm-subcard";
      rfCard.innerHTML = `
        <div class="mm-sc-hdr" title="Tap to expand/collapse RF Heatmap &amp; Viewshed controls">
          <div class="mm-sc-lhs"><span>&#128225; 906.875 MHz SPLAT RF</span></div>
          <div class="mm-sc-rhs">
            <span id="mmBadgeRfMode" class="mm-sc-badge">Signal dBm</span>
            <span class="mm-sc-chev">&#9662;</span>
          </div>
        </div>
        <div class="mm-sc-body" style="display:flex;flex-direction:column;gap:7px">
          <div class="mm-rf-grp-lbl">View Mode</div>
          <div id="mmRfViewSeg" class="mm-rf-seg">
            <button type="button" class="mm-rf-seg-btn active" data-rf-view="dbm">Signal dBm</button>
            <button type="button" class="mm-rf-seg-btn" data-rf-view="hops">0-Hop / Relay</button>
            <button type="button" class="mm-rf-seg-btn" data-rf-view="margin">Link Margin</button>
          </div>
          <div class="mm-rf-grp-lbl">TX Scope</div>
          <div id="mmRfScopeSeg" class="mm-rf-seg">
            <button type="button" class="mm-rf-seg-btn active" data-rf-scope="reachable">Live Mesh</button>
            <button type="button" class="mm-rf-seg-btn" data-rf-scope="my_radio">My Radio</button>
            <button type="button" class="mm-rf-seg-btn" data-rf-scope="all_nodes">All GPS</button>
          </div>
          <div class="mm-rf-toggles-grid">
            <label class="toggle" title="Show dBm iso-contour lines"><input type="checkbox" id="chkRfContours" /> Iso-Contours</label>
          </div>
          <div id="mmRfDynamicScale" style="display:flex;flex-direction:column;gap:3px;padding-top:2px"></div>
          <div class="row" style="align-items:center;gap:8px">
            <span class="hint" style="white-space:nowrap">Opacity:</span>
            <input type="range" id="rngRfOpacity" min="15" max="100" value="50" style="flex:1" />
            <span id="lblRfOpacity" style="font-size:11px;font-weight:700;color:#38bdf8;min-width:34px;text-align:right">50%</span>
          </div>
          <div id="rfSplatMeta" class="hint">Calibrating 906.875 MHz terrain diffraction with live mesh SNR...</div>
        </div>
      `;

      const secLayers = document.getElementById("mmSecLayers");
      if (secLayers && secLayers.parentElement === panelBody) {
        panelBody.insertBefore(rfCard, secLayers);
      } else {
        panelBody.appendChild(rfCard);
      }
    }

    if (rfCard && !rfCard.dataset.mmBound) {
      rfCard.dataset.mmBound = "1";

      const scBody = rfCard.querySelector(".mm-sc-body");
      if (scBody && !document.getElementById("mmRfDynamicScale")) {
        const dynScale = document.createElement("div");
        dynScale.id = "mmRfDynamicScale";
        dynScale.style.cssText = "display:flex;flex-direction:column;gap:3px;padding-top:2px";
        const metaNode = document.getElementById("rfSplatMeta") || document.getElementById("mmSplatCalReadout");
        if (metaNode && metaNode.parentElement === scBody) {
          scBody.insertBefore(dynScale, metaNode);
        } else {
          scBody.appendChild(dynScale);
        }
      }

      const togglesRow = rfCard.querySelector(".mm-rf-toggles-grid") || document.getElementById("mmRfTogglesRow");
      const lblRf = document.getElementById("lblRf");
      const chkRf = document.getElementById("chkRf") as HTMLInputElement | null;
      const chkTraceRf = document.getElementById("chkTraceRf") as HTMLInputElement | null;
      const lblTraceRf = chkTraceRf?.closest("label.toggle") as HTMLElement | null;

      if (togglesRow) {
        if (lblRf && chkRf && !togglesRow.contains(lblRf)) {
          togglesRow.insertBefore(lblRf, togglesRow.firstChild);
        }
        if (lblTraceRf && chkTraceRf && !togglesRow.contains(lblTraceRf)) {
          togglesRow.appendChild(lblTraceRf);
        }
      }

      if (chkTraceRf) {
        const savedGlow = localStorage.getItem("mm_rf_trace_glow_v1");
        const wantGlow = savedGlow !== "0";
        if (chkTraceRf.checked !== wantGlow) {
          chkTraceRf.checked = wantGlow;
          setTimeout(() => chkTraceRf.dispatchEvent(new Event("change")), 750);
        }
        chkTraceRf.addEventListener("change", () => {
          try {
            localStorage.setItem("mm_rf_trace_glow_v1", chkTraceRf.checked ? "1" : "0");
          } catch {
            /* ignore */
          }
          if (chkTraceRf.checked) {
            if (chkRf && !chkRf.checked) {
              chkRf.checked = true;
              chkRf.dispatchEvent(new Event("change"));
            }
            const calEl = document.getElementById("rfSplatMeta") || document.getElementById("mmSplatCalReadout");
            const st = window.MeshMapsNative?.getSplatState?.();
            if (calEl && (!st || st.calibration.anchoredLinks === 0)) {
              calEl.textContent =
                "Trace Glow ON — run Auto-Trace (Trace tab) or tap Trace on a node to collect & light up verified RF corridors.";
            }
          }
        });
      }

      const getViewBtns = () =>
        Array.from(rfCard!.querySelectorAll("#mmRfViewSeg [data-rf-view], #mmRfViewSeg [data-rf-vm]")) as HTMLButtonElement[];
      const getScopeBtns = () =>
        Array.from(rfCard!.querySelectorAll("#mmRfScopeSeg [data-rf-scope], #mmRfScopeSeg [data-rf-sc]")) as HTMLButtonElement[];
      const getContoursEl = () =>
        (document.getElementById("chkRfContours") || document.getElementById("mmChkRfContours")) as HTMLInputElement | null;
      const getOpacityRange = () =>
        (document.getElementById("rngRfOpacity") || document.getElementById("mmSplatOpRange")) as HTMLInputElement | null;
      const getOpacityVal = () =>
        document.getElementById("lblRfOpacity") || document.getElementById("mmSplatOpVal");

      const syncRfControlState = () => {
        const opts = window.MeshMapsNative?.getRfOptions?.() || {
          viewMode: "dbm" as const,
          scopeMode: "reachable" as const,
          contoursOn: false,
        };
        getViewBtns().forEach((b) => {
          const val = b.getAttribute("data-rf-view") ?? b.getAttribute("data-rf-vm");
          b.classList.toggle("active", val === opts.viewMode);
        });
        getScopeBtns().forEach((b) => {
          const val = b.getAttribute("data-rf-scope") ?? b.getAttribute("data-rf-sc");
          b.classList.toggle("active", val === opts.scopeMode);
        });
        const chkContours = getContoursEl();
        if (chkContours) chkContours.checked = Boolean(opts.contoursOn);
        const opRange = getOpacityRange();
        const opVal = getOpacityVal();
        const initOp = Math.round((window.MeshMapsNative?.getRfOpacity?.() ?? 0.5) * 100);
        if (opRange) opRange.value = String(initOp);
        if (opVal) opVal.textContent = `${initOp}%`;
        renderDynamicRfScale(opts.viewMode);
      };

      document.getElementById("mmRfViewSeg")?.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-rf-view], [data-rf-vm]") as HTMLButtonElement | null;
        if (!btn) return;
        const vm = (btn.getAttribute("data-rf-view") ?? btn.getAttribute("data-rf-vm") ?? "dbm") as "dbm" | "hops" | "margin";
        getViewBtns().forEach((b) => b.classList.toggle("active", b === btn));
        renderDynamicRfScale(vm);
        if (chkRf && !chkRf.checked) {
          chkRf.checked = true;
          chkRf.dispatchEvent(new Event("change"));
        }
        // Only invoke MeshMapsNative if ui/index.html rfCtl() has not already bound btn.onclick
        if (typeof btn.onclick !== "function") {
          void window.MeshMapsNative?.setRfOptions?.({ viewMode: vm });
        }
      });

      document.getElementById("mmRfScopeSeg")?.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-rf-scope], [data-rf-sc]") as HTMLButtonElement | null;
        if (!btn) return;
        const sc = (btn.getAttribute("data-rf-scope") ?? btn.getAttribute("data-rf-sc") ?? "reachable") as
          | "reachable"
          | "my_radio"
          | "all_nodes";
        getScopeBtns().forEach((b) => b.classList.toggle("active", b === btn));
        if (window.MeshMapsNative?.getRfFocusNode?.()) {
          void window.MeshMapsNative.setRfFocusNode(null);
        }
        if (chkRf && !chkRf.checked) {
          chkRf.checked = true;
          chkRf.dispatchEvent(new Event("change"));
        }
        if (typeof btn.onclick !== "function") {
          void window.MeshMapsNative?.setRfOptions?.({ scopeMode: sc });
        }
      });

      const chkContoursEl = getContoursEl();
      chkContoursEl?.addEventListener("change", () => {
        if (chkContoursEl.checked && chkRf && !chkRf.checked) {
          chkRf.checked = true;
          chkRf.dispatchEvent(new Event("change"));
        }
        if (typeof chkContoursEl.onchange !== "function") {
          void window.MeshMapsNative?.setRfOptions?.({ contoursOn: Boolean(chkContoursEl.checked) });
        }
      });

      const opRange = getOpacityRange();
      const opVal = getOpacityVal();
      if (opRange) {
        const initOp = Math.round((window.MeshMapsNative?.getRfOpacity?.() ?? 0.5) * 100);
        opRange.value = String(initOp);
        if (opVal) opVal.textContent = `${initOp}%`;
        opRange.addEventListener("input", () => {
          const pct = Math.max(15, Math.min(100, Number(opRange.value) || 50));
          if (opVal) opVal.textContent = `${pct}%`;
          if (typeof opRange.oninput !== "function") {
            window.MeshMapsNative?.setRfOpacity?.(pct / 100);
          }
        });
      }

      chkRf?.addEventListener("change", () => {
        window.MeshMapsNative?.syncSplatVisibility?.();
        const vm = window.MeshMapsNative?.getRfOptions?.().viewMode || "dbm";
        renderDynamicRfScale(vm);
      });

      syncRfControlState();
      setTimeout(syncRfControlState, 500);
    }

    // Upgrade RF section of #rfLegend to show the continuous SPLAT dBm spectrum bar
    const rfMetaEl = document.getElementById("rfMeta");
    if (rfMetaEl && rfMetaEl.parentElement && !document.getElementById("mmSplatGradBar")) {
      const grad = document.createElement("div");
      grad.id = "mmSplatGradBar";
      grad.style.cssText = "margin:4px 0 6px;display:flex;flex-direction:column;gap:3px;";
      grad.innerHTML = `
        <div style="height:8px;border-radius:999px;background:linear-gradient(90deg,#be185d 0%,#dc2626 14%,#f97316 32%,#facc15 52%,#22c55e 74%,#06b6d4 90%,#67e8f9 100%);border:1px solid rgba(255,255,255,0.16)"></div>
        <div style="display:flex;justify-content:space-between;font-size:9.5px;color:#cbd5e1;font-variant-numeric:tabular-nums">
          <span>-131 dBm</span><span>-120</span><span>-108</span><span>-96</span><span>&gt;-86 dBm</span>
        </div>
      `;
      rfMetaEl.insertAdjacentElement("afterend", grad);
    }

    let pillStack = document.getElementById("mmTopPillStack");
    if (!pillStack) {
      pillStack = document.createElement("div");
      pillStack.id = "mmTopPillStack";
      document.body.appendChild(pillStack);
    }
    const existingPtBanner = document.getElementById("mm-pt-map-banner");
    if (existingPtBanner && existingPtBanner.parentElement !== pillStack) {
      pillStack.appendChild(existingPtBanner);
    }

    // Floating Single-Node Viewshed Banner + Live Calibration subscriber (idempotent with ui/index.html)
    let vPill = document.getElementById("mmViewshedPill");
    if (!vPill) {
      vPill = document.createElement("div");
      vPill.id = "mmViewshedPill";
      vPill.innerHTML = `
        <span id="mmViewshedLbl">&#128225; Viewshed</span>
        <button type="button" id="mmViewshedExitBtn">&#10005; Full Mesh</button>
      `;
      pillStack.appendChild(vPill);
    }
    const updateViewshedBtnUi = (btn: Element, isFocused: boolean, isSolving = false) => {
      const wantActive = Boolean(isFocused);
      if (btn.classList.contains("active") !== wantActive) {
        btn.classList.toggle("active", wantActive);
      }
      const nextText = isSolving ? "Solving..." : isFocused ? "Full Mesh" : "VS Node";
      const hasIco = Boolean(btn.querySelector("[data-mm-ico], svg"));
      const lbl = btn.querySelector("span:last-child");
      if (hasIco && lbl && !lbl.hasAttribute("data-mm-ico")) {
        if (lbl.textContent !== nextText) {
          lbl.textContent = nextText;
        }
      } else if (btn.textContent !== nextText) {
        btn.textContent = nextText;
      }
    };

    const vsExitBtn = document.getElementById("mmViewshedExitBtn");
    if (vsExitBtn && !vsExitBtn.dataset.mmBound) {
      vsExitBtn.dataset.mmBound = "1";
      vsExitBtn.onclick = async (ev) => {
        ev.stopPropagation();
        const w = window as unknown as { mmToggleNodeViewshed?: (id: string | null, lbl: string | null) => Promise<void> };
        if (typeof w.mmToggleNodeViewshed === "function") {
          await w.mmToggleNodeViewshed(null, null);
        } else {
          await window.MeshMapsNative?.setRfFocusNode?.(null);
        }
        document.querySelectorAll(".b-viewshed").forEach((b) => updateViewshedBtnUi(b, false));
      };
    }

    const bindSplatCallbacks = () => {
      const nat = window.MeshMapsNative;
      if (!nat || typeof nat.onSplatUpdated !== "function") {
        setTimeout(bindSplatCallbacks, 350);
        return;
      }
      nat.onSplatUpdated((st) => {
        const calEl = document.getElementById("rfSplatMeta") || document.getElementById("mmSplatCalReadout");
        const calLegacyEl = document.getElementById("mmSplatCalReadout");
        const metaEl = document.getElementById("rfMeta");
        const vPill = document.getElementById("mmViewshedPill");
        const vLbl = document.getElementById("mmViewshedLbl");
        if (!st) {
          const emptyTxt = "Live Mesh · 0 live emitters for selected horizon";
          if (calEl) calEl.textContent = emptyTxt;
          if (calLegacyEl && calLegacyEl !== calEl) calLegacyEl.textContent = emptyTxt;
          if (metaEl) metaEl.textContent = emptyTxt;
          if (vPill) vPill.classList.remove("visible");
          return;
        }

        const c = st.calibration;
        renderDynamicRfScale(c.viewMode || "dbm");
        const sign = c.meanErpDeltaDb > 0 ? "+" : "";
        const lwLabel =
          c.liveWindowSec === null
            ? "All"
            : typeof c.liveWindowSec === "number"
            ? c.liveWindowSec >= 3600
              ? `${Math.round(c.liveWindowSec / 3600)}h`
              : `${Math.round(c.liveWindowSec / 60)}m`
            : "2h";
        const scopeLabel =
          c.mode === "viewshed"
            ? `Viewshed: ${c.focusNodeName || c.focusNodeId}`
            : c.scopeMode === "my_radio"
            ? `My Radio 0-Hop (1 emitter)`
            : c.scopeMode === "all_nodes"
            ? `All Regional GPS (${c.emitterCount} emitters)`
            : `Live Mesh · ${lwLabel} (${c.emitterCount} emitters)`;
        const calTxt =
          c.anchoredLinks > 0
            ? `${scopeLabel} · Calibrated from ${c.anchoredLinks} SNR/trace links (avg ${sign}${c.meanErpDeltaDb} dB)`
            : `${scopeLabel} · 448px Mercator Terrain Diffraction`;

        if (calEl) calEl.textContent = calTxt;
        if (calLegacyEl && calLegacyEl !== calEl) calLegacyEl.textContent = calTxt;
        if (metaEl) metaEl.textContent = calTxt;

        if (vPill && vLbl) {
          if (c.mode === "viewshed") {
            vLbl.textContent = `Viewshed: ${c.focusNodeName || c.focusNodeId}`;
            vPill.classList.add("visible");
          } else {
            vPill.classList.remove("visible");
          }
        }
        const curFocusNow = (nat.getRfFocusNode?.() || "").toLowerCase();
        document.querySelectorAll(".b-viewshed").forEach((btn) => {
          const bid = (btn.getAttribute("data-vs-id") || "").toLowerCase();
          const active = bid ? Boolean(curFocusNow && curFocusNow === bid) : Boolean(curFocusNow);
          if ((btn as HTMLButtonElement).disabled === false) {
            updateViewshedBtnUi(btn, active);
          }
        });
      });
    };
    bindSplatCallbacks();

    // Sync or inject Viewshed button inside Node Info Cards (.nomad-pop .nd-action-grid or .nd-btns) without stripping icons
    const popObserver = new MutationObserver(() => {
      document.querySelectorAll(".nomad-pop").forEach((pop) => {
        const btnRow = pop.querySelector(".nd-action-grid") || pop.querySelector(".nd-btns");
        if (!btnRow) return;
        const cardEl = pop.querySelector("[data-node-id]");
        let nodeId = (cardEl?.getAttribute("data-node-id") || "").trim().toLowerCase();
        if (!nodeId) {
          const txt = pop.textContent || "";
          const m = txt.match(/(![0-9a-f]{8})/i);
          if (m) nodeId = m[1].toLowerCase();
        }
        if (!nodeId) return;

        const isFocused = (window.MeshMapsNative?.getRfFocusNode?.() || "").toLowerCase() === nodeId;
        const syncSig = `${nodeId}|${isFocused ? 1 : 0}`;
        const popEl = pop as HTMLElement;
        const existingVs = btnRow.querySelector(".b-viewshed") as HTMLButtonElement | null;
        if (existingVs) {
          if (
            popEl.dataset.mmPopSynced === syncSig &&
            existingVs.dataset.mmVsSynced === syncSig &&
            existingVs.getAttribute("data-vs-id") === nodeId
          ) {
            return;
          }
          if (existingVs.getAttribute("data-vs-id") !== nodeId) {
            existingVs.setAttribute("data-vs-id", nodeId);
          }
          if (!existingVs.disabled) {
            updateViewshedBtnUi(existingVs, isFocused);
          }
          popEl.dataset.mmPopSynced = syncSig;
          existingVs.dataset.mmVsSynced = syncSig;
          return;
        }

        const vsBtn = document.createElement("button");
        vsBtn.type = "button";
        vsBtn.setAttribute("data-vs-id", nodeId);
        vsBtn.className = "nd-act-btn b-viewshed" + (isFocused ? " active" : "");
        const wIco = window as unknown as { mmIcon?: (name: string, size?: number) => string };
        if (typeof wIco.mmIcon === "function") {
          vsBtn.innerHTML = `${wIco.mmIcon("visibility", 13)}<span>${isFocused ? "Full Mesh" : "VS Node"}</span>`;
        } else {
          vsBtn.textContent = isFocused ? "Full Mesh" : "VS Node";
        }
        vsBtn.dataset.mmVsSynced = syncSig;
        popEl.dataset.mmPopSynced = syncSig;
        vsBtn.onclick = async (ev) => {
          ev.stopPropagation();
          const nat = window.MeshMapsNative;
          if (!nat) return;
          const curFocus = (nat.getRfFocusNode?.() || "").toLowerCase() || null;
          const nextFocus = curFocus === nodeId ? null : nodeId;
          const chkRf = document.getElementById("chkRf") as HTMLInputElement | null;
          if (chkRf && !chkRf.checked) {
            chkRf.checked = true;
            chkRf.dispatchEvent(new Event("change"));
          }
          vsBtn.disabled = true;
          updateViewshedBtnUi(vsBtn, Boolean(nextFocus), true);
          try {
            const w = window as unknown as { mmToggleNodeViewshed?: (id: string | null, lbl: string | null) => Promise<void> };
            if (typeof w.mmToggleNodeViewshed === "function") {
              await w.mmToggleNodeViewshed(nextFocus, nodeId);
            } else {
              await nat.setRfFocusNode(nextFocus);
            }
          } finally {
            vsBtn.disabled = false;
            const nowFocus = (nat.getRfFocusNode?.() || "").toLowerCase() === nodeId;
            updateViewshedBtnUi(vsBtn, nowFocus, false);
            const nextSig = `${nodeId}|${nowFocus ? 1 : 0}`;
            vsBtn.dataset.mmVsSynced = nextSig;
            popEl.dataset.mmPopSynced = nextSig;
          }
        };
        btnRow.appendChild(vsBtn);
      });
    });
    popObserver.observe(document.body, { childList: true, subtree: true });

    // Inject "Offline Maps & Terrain DEM Cache" card cleanly into the Layers tab
    const refreshOfflineCacheCard = async () => {
      const statsEl = document.getElementById("mmOffCacheStats");
      const clrPmtBtn = document.getElementById("mmBtnClearPmt") as HTMLButtonElement | null;
      const nat = window.MeshMapsNative;
      if (!statsEl || !nat) return;
      try {
        const cs = await nat.getTileCacheStats();
        const pmtTxt = cs.pmtilesArchives.length ? cs.pmtilesArchives.join(", ") : "none";
        statsEl.textContent = `DEM tiles: ${cs.demTiles} · Basemap: ${cs.basemapAssets} · .pmtiles: ${pmtTxt}`;
        if (clrPmtBtn) {
          clrPmtBtn.style.display = cs.pmtilesArchives.length > 0 ? "" : "none";
        }
      } catch {
        /* ignore */
      }
    };

    const getDemBtnHtml = () => ((window as unknown as { mmDistUnit?: () => string }).mmDistUnit?.() === "km"
      ? "&#9968; Cache ~35km DEM"
      : "&#9968; Cache ~22mi DEM");

    if (panelBody && !document.getElementById("mmSecOfflineCache")) {
      const offCard = document.createElement("div");
      offCard.id = "mmSecOfflineCache";
      offCard.className = "mm-subcard";
      offCard.innerHTML = `
        <div class="mm-sc-hdr" title="Tap to expand/collapse Offline Maps &amp; DEM Cache">
          <div class="mm-sc-lhs"><span>&#128190; Offline Maps &amp; DEM Cache</span></div>
          <div class="mm-sc-rhs">
            <span class="mm-sc-badge">On-Device</span>
            <span class="mm-sc-chev">&#9662;</span>
          </div>
        </div>
        <div class="mm-sc-body">
          <div id="mmOffCacheStats" class="hint" style="color:#cbd5e1;line-height:1.35">Checking on-device tile cache...</div>
          <div class="row" style="flex-wrap:wrap;gap:6px">
            <button type="button" id="mmBtnPrecacheDem" style="flex:1;background:#0284c7;border-color:#38bdf8;color:#fff;font-weight:700">${getDemBtnHtml()}</button>
            <button type="button" id="mmBtnImportPmt" style="flex:1">&#128229; Import .pmtiles</button>
            <button type="button" id="mmBtnClearPmt" style="display:none;color:#fca5a5;border-color:#7f1d1d" title="Remove imported .pmtiles archives">&#10005; Clear .pmtiles</button>
            <input id="mmInputPmtFile" type="file" accept=".pmtiles" style="display:none" />
          </div>
        </div>
      `;
      const rfLeg = document.getElementById("rfLegend");
      if (rfLeg && rfLeg.parentElement === panelBody) {
        panelBody.insertBefore(offCard, rfLeg);
      } else {
        panelBody.appendChild(offCard);
      }

      const btnDem = document.getElementById("mmBtnPrecacheDem") as HTMLButtonElement | null;
      const btnPmt = document.getElementById("mmBtnImportPmt") as HTMLButtonElement | null;
      const btnClrPmt = document.getElementById("mmBtnClearPmt") as HTMLButtonElement | null;
      const inpPmt = document.getElementById("mmInputPmtFile") as HTMLInputElement | null;

      if (btnClrPmt) {
        btnClrPmt.onclick = async () => {
          const nat = window.MeshMapsNative;
          if (!nat || !confirm("Remove all imported offline .pmtiles archives from device storage?")) return;
          try {
            const prevArchives = (await nat.getTileCacheStats()).pmtilesArchives;
            await nat.clearPmtiles();
            const selBase = document.getElementById("selBase") as HTMLSelectElement | null;
            if (selBase) {
              const wasActiveOffline = prevArchives.includes(selBase.value);
              Array.from(selBase.options).forEach((opt) => {
                if (prevArchives.includes(opt.value)) opt.remove();
              });
              if (wasActiveOffline) {
                try { localStorage.setItem("meshmaps_basemap", "ofm:dark"); } catch {}
                location.reload();
                return;
              }
            }
          } catch (err) {
            alert(`Failed to clear .pmtiles archives: ${err instanceof Error ? err.message : String(err)}`);
          }
          void refreshOfflineCacheCard();
        };
      }

      if (btnDem) {
        window.addEventListener("mm-unit-changed", () => {
          if (!btnDem.disabled) btnDem.innerHTML = getDemBtnHtml();
        });
        btnDem.onclick = async () => {
          const nat = window.MeshMapsNative;
          if (!nat) return;
          btnDem.disabled = true;
          btnDem.textContent = "Caching DEMs...";
          try {
            const res = await nat.precacheCurrentDem();
            btnDem.textContent = `✓ ${res.fetched}/${res.total} DEMs`;
          } finally {
            setTimeout(() => {
              btnDem.disabled = false;
              btnDem.innerHTML = getDemBtnHtml();
              void refreshOfflineCacheCard();
            }, 1800);
          }
        };
      }
      if (btnPmt && inpPmt) {
        btnPmt.onclick = () => inpPmt.click();
        inpPmt.onchange = async () => {
          const f = inpPmt.files?.[0];
          const nat = window.MeshMapsNative;
          if (!f || !nat) return;
          try {
            const info = await nat.importPmtiles(f);
            const selBase = document.getElementById("selBase") as HTMLSelectElement | null;
            if (selBase && !Array.from(selBase.options).some((o) => o.value === info.name)) {
              const opt = document.createElement("option");
              opt.value = info.name;
              opt.textContent = `Offline PMTiles (${info.name})`;
              selBase.insertBefore(opt, selBase.firstChild);
            }
            alert(`Imported ${info.name}.pmtiles (${info.sizeMb} MB). Select "Offline PMTiles (${info.name})" in Basemap when offline (Protomaps schema).`);
          } catch (err) {
            alert(`Failed to import .pmtiles: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            inpPmt.value = "";
            void refreshOfflineCacheCard();
          }
        };
      }
      setTimeout(() => void refreshOfflineCacheCard(), 900);
    }

    // Relocate "Node Paths" (#chkPaths) and "King Nodes" (#lblKings) from Layers into Nodes (#mmSecFilters)
    const nodesGrid = document.querySelector("#mmSecFilters .declutter-wrap");
    if (nodesGrid) {
      const lblKings = document.getElementById("lblKings");
      const chkPaths = document.getElementById("chkPaths");
      const lblPaths = chkPaths?.closest("label.toggle") as HTMLElement | null;
      if (lblKings && lblKings.parentElement !== nodesGrid) {
        nodesGrid.insertBefore(lblKings, nodesGrid.firstChild);
      }
      if (lblPaths && lblPaths.parentElement !== nodesGrid) {
        nodesGrid.insertBefore(lblPaths, nodesGrid.firstChild);
      }
    }

    // Default "🎯 Selected Route" (#chkSelRouteOnly) OFF on mobile so confirmed Traced Routes & KING links display automatically on the map!
    const chkSelRoute = document.getElementById("chkSelRouteOnly") as HTMLInputElement | null;
    if (chkSelRoute) {
      const savedSelOnly = localStorage.getItem("mm_sel_route_only_v1");
      const wantSelOnly = savedSelOnly === "1";
      if (chkSelRoute.checked !== wantSelOnly) {
        chkSelRoute.checked = wantSelOnly;
        setTimeout(() => chkSelRoute.dispatchEvent(new Event("change")), 650);
      }
      chkSelRoute.addEventListener("change", () => {
        try {
          localStorage.setItem("mm_sel_route_only_v1", chkSelRoute.checked ? "1" : "0");
        } catch {
          /* ignore */
        }
      });
    }

    // Instant live sync between native BLE Traceroute state (probe start / trace complete / timeout) and MapLibre UI + KING + Connectedness!
    let traceSyncTimer: ReturnType<typeof setTimeout> | null = null;
    window.addEventListener("mm-trace-state-changed", () => {
      if (traceSyncTimer) clearTimeout(traceSyncTimer);
      traceSyncTimer = setTimeout(() => {
        traceSyncTimer = null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = window as unknown as Record<string, any>;
        if (typeof w.syncAllMeshData === "function") {
          Promise.resolve(w.syncAllMeshData())
            .then(() => {
              if (typeof w.__mmSyncActiveProbingRoute === "function") w.__mmSyncActiveProbingRoute(true);
              if (typeof w.refreshMeshConnectedness === "function") w.refreshMeshConnectedness("native-trace");
            })
            .catch(() => {});
        } else if (typeof w.__mmSyncActiveProbingRoute === "function") {
          w.__mmSyncActiveProbingRoute(true);
        }
      }, 60);
    });

    // Make every card in the Layers tab individually collapsible on header tap, while keeping single-card tabs open!
    applySavedLayersCollapsedState();
    document.querySelectorAll("#panelBody .mm-sc-hdr, #rfLegendHeader").forEach((hdr) => {
      hdr.addEventListener(
        "click",
        (ev) => {
          ev.stopImmediatePropagation();
          ev.preventDefault();
          const card = hdr.parentElement;
          if (!card) return;
          if (document.body.dataset.mmPtab === "layers") {
            card.classList.toggle("collapsed");
            saveCollapsedLayersCards();
          } else {
            card.classList.remove("collapsed");
          }
        },
        true
      );
    });

    let seg = document.getElementById("mmPanelSegTabs");
    if (panelBody && !seg) {
      seg = document.createElement("div");
      seg.id = "mmPanelSegTabs";
      seg.innerHTML = `
        <button type="button" class="mm-pseg-btn active" data-ptab="trace">📡 Trace</button>
        <button type="button" class="mm-pseg-btn" data-ptab="king">👑 KING</button>
        <button type="button" class="mm-pseg-btn" data-ptab="nodes">🎛️ Nodes</button>
        <button type="button" class="mm-pseg-btn" data-ptab="layers">🗺️ Layers</button>
        <button type="button" class="mm-pseg-btn" data-ptab="route">🧭 Route</button>
      `;
      const bridgeBar = panelBody.querySelector(".bridge-bar");
      if (bridgeBar && bridgeBar.nextSibling) panelBody.insertBefore(seg, bridgeBar.nextSibling);
      else panelBody.insertBefore(seg, panelBody.firstChild);
    }
    if (seg && !seg.dataset.mmBound) {
      seg.dataset.mmBound = "1";
      seg.addEventListener(
        "click",
        (ev) => {
          const btn = (ev.target as HTMLElement).closest(".mm-pseg-btn") as HTMLButtonElement | null;
          if (!btn) return;
          setActiveTab((btn.getAttribute("data-ptab") || btn.getAttribute("data-mm-ptab-btn") || "trace") as PanelTab);
        },
        true
      );
    }

    if (panel && !document.getElementById("mmSheetGripWrap")) {
      const gripWrap = document.createElement("div");
      gripWrap.id = "mmSheetGripWrap";
      gripWrap.innerHTML = '<div id="mmSheetGrip"></div>';
      panel.insertBefore(gripWrap, panel.firstChild);
      setDetent("peek");

      let startY = 0;
      let startDetent: SheetDetent = "peek";
      let moved = false;

      gripWrap.addEventListener(
        "touchstart",
        (ev) => {
          if (document.body.dataset.mmForm !== "cover") return;
          startY = ev.touches[0].clientY;
          startDetent = currentDetent;
          moved = false;
        },
        { passive: true }
      );
      gripWrap.addEventListener(
        "touchmove",
        (ev) => {
          if (document.body.dataset.mmForm !== "cover") return;
          if (Math.abs(startY - ev.touches[0].clientY) > 20) moved = true;
        },
        { passive: true }
      );
      gripWrap.addEventListener("touchend", (ev) => {
        if (document.body.dataset.mmForm !== "cover") return;
        const endY = ev.changedTouches[0]?.clientY ?? startY;
        const dy = startY - endY;
        if (!moved && Math.abs(dy) < 12) {
          setDetent(currentDetent === "peek" ? "full" : "peek");
          return;
        }
        if (dy > 25) setDetent("full");
        else if (dy < -25) setDetent("peek");
      });

      panelHeader?.addEventListener("click", () => {
        if (document.body.dataset.mmForm !== "cover") return;
        setTimeout(() => {
          if (panel.classList.contains("collapsed")) {
            panel.dataset.detent = "peek";
            currentDetent = "peek";
          } else {
            panel.dataset.detent = "full";
            currentDetent = "full";
          }
        }, 15);
      });
    }

    const syncWorkspaceOverlayClasses = () => {
      stripIframeInlineClamp();
      const isOpen = Boolean(ws?.classList.contains("active"));
      document.body.classList.remove("mm-split-active");
      document.body.classList.toggle("mm-ws-fullscreen", isOpen);

      requestAnimationFrame(triggerMapResize);
      setTimeout(triggerMapResize, 120);
      setTimeout(triggerMapResize, 280);
    };

    // Clean up any legacy split-screen menu toggle if present
    document.getElementById("mmDdSplitRow")?.remove();
    document.getElementById("mmWsSplitModeBtn")?.remove();

    if (ws) {
      const obs = new MutationObserver(syncWorkspaceOverlayClasses);
      obs.observe(ws, { attributes: true, attributeFilter: ["class"] });
    }

    let lastForm = "";
    let lastW = 0;
    let lastH = 0;
    const evaluateFormFactor = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const isWide = w >= WIDE_LAYOUT_MIN_W && (h >= WIDE_LAYOUT_MIN_H || w > h);
      const nextForm = isWide ? "unfolded" : "cover";
      if (nextForm !== lastForm) {
        lastForm = nextForm;
        document.body.dataset.mmForm = nextForm;
        if (nextForm === "cover" && panel) {
          setDetent("peek");
        } else if (nextForm === "unfolded" && panel) {
          // Clear cover peek attribute and expand the 380px persistent left Command Rail cleanly
          delete panel.dataset.detent;
          panel.classList.remove("collapsed");
        }
      }
      if (w !== lastW || h !== lastH) {
        lastW = w;
        lastH = h;
        syncWorkspaceOverlayClasses();
      }
    };

    evaluateFormFactor();
    const ro = new ResizeObserver(evaluateFormFactor);
    ro.observe(document.documentElement);
    window.visualViewport?.addEventListener("resize", evaluateFormFactor);
    window.addEventListener("resize", evaluateFormFactor);
    window.addEventListener("orientationchange", () => setTimeout(evaluateFormFactor, 150));

    // Floating 1-Tap "✕ Clear Pins" Map Pill watcher (idempotent with ui/index.html)
    let pill = document.getElementById("mmQuickPinPill");
    if (!pill) {
      pill = document.createElement("div");
      pill.id = "mmQuickPinPill";
      pill.innerHTML = `
        <span id="mmQuickPinLbl">📍 Pin Placed</span>
        <button type="button" id="mmQuickPinStepsBtn" style="display:none">🧭 Steps</button>
        <button type="button" id="mmQuickPinClearBtn">✕ Clear</button>
      `;
      (document.getElementById("mmTopPillStack") || document.body).appendChild(pill);
    }
    if (pill && !pill.dataset.mmBound) {
      pill.dataset.mmBound = "1";

      const startIn = document.getElementById("startIn") as HTMLInputElement | null;
      const endIn = document.getElementById("endIn") as HTMLInputElement | null;
      const btnClear = document.getElementById("btnClear") as HTMLButtonElement | null;
      const lblEl = document.getElementById("mmQuickPinLbl")!;
      const stepsBtn = document.getElementById("mmQuickPinStepsBtn")!;
      const clrBtn = document.getElementById("mmQuickPinClearBtn")!;

      const syncPinPill = () => {
        const hasS = Boolean(startIn?.value?.trim());
        const hasE = Boolean(endIn?.value?.trim());
        if (!hasS && !hasE) {
          pill.classList.remove("visible");
          return;
        }
        pill.classList.add("visible");
        lblEl.textContent = hasS && hasE ? "📍 Start & End" : hasS ? "🟢 Start Pin" : "🔴 End Pin";
        stepsBtn.style.display = hasS && hasE ? "" : "none";
      };

      clrBtn.onclick = (ev) => {
        ev.stopPropagation();
        btnClear?.click();
        syncPinPill();
      };

      stepsBtn.onclick = (ev) => {
        ev.stopPropagation();
        const w = window as unknown as { __mmLastRoute?: unknown; openTurnModal?: () => void };
        if (w.__mmLastRoute && typeof w.openTurnModal === "function") {
          w.openTurnModal();
        } else {
          setActiveTab("route");
        }
      };

      // Poll lightly & listen on map clicks so programmatic `input.value = ...` updates show immediately
      document.getElementById("map")?.addEventListener("click", () => setTimeout(syncPinPill, 40));
      setInterval(syncPinPill, 350);
    }

    // When user taps a node bar on the Cover screen, tuck the bottom sheet to "peek" so the desktop Node Info Card is 100% unobstructed
    document.addEventListener(
      "click",
      (ev) => {
        const t = ev.target as HTMLElement | null;
        if (!t?.closest) return;
        if (t.closest(".node-bar") && document.body.dataset.mmForm === "cover" && currentDetent !== "peek") {
          setDetent("peek");
        }
      },
      true
    );
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setupDom);
  } else {
    setupDom();
  }
}
