import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOBILE_ROOT = path.join(REPO_ROOT, "mobile");

const require = createRequire(path.join(MOBILE_ROOT, "package.json"));
const esbuild = require("esbuild");

async function bundleTs(entryFile, mockModules = {}) {
  const plugin = {
    name: "mm-test-mocks",
    setup(build) {
      for (const [spec, code] of Object.entries(mockModules)) {
        const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        build.onResolve({ filter: new RegExp(`(^|/)${escaped}$`) }, (args) => {
          if (args.path === spec || args.path.endsWith("/" + spec.replace(/^\.\//, ""))) {
            return { path: spec, namespace: "mm-mock" };
          }
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: "mm-mock" }, (args) => {
          if (args.path === spec) {
            return { contents: code, loader: "js" };
          }
          return null;
        });
      }
    },
  };

  const res = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: ["es2022"],
    write: false,
    plugins: [plugin],
  });
  return res.outputFiles[0].text;
}

function buildNativeEntryMocks(withUpdaterPlugin) {
  const updaterBlock = withUpdaterPlugin
    ? `
      checkAppUpdate: async (opts) => {
        globalThis.__mmOtaCalls.check.push(opts || {});
        if (globalThis.__mmOtaThrowOffline) {
          throw new Error("Network offline");
        }
        return {
          ok: true,
          isMobileApk: true,
          offline: false,
          channel: opts && opts.includePrerelease ? "preview" : "stable",
          releaseTag: "v3.9.4",
          currentVersion: "v3.9.3",
          currentVersionCode: 30903,
          latestVersion: "v3.9.4",
          latestVersionCode: 30904,
          updateAvailable: true,
          canAutoUpdate: true,
          apkSha256: "7e86624e8730551783ba179a893b217abcb78209a0c7e8744e5f3b802a4d62ca",
          apkSizeBytes: 12558404,
          publishedAt: "2026-12-14",
          releaseNotes: "Security-hardened GitHub OTA updater"
        };
      },
      startAppUpdate: async (opts) => {
        globalThis.__mmOtaCalls.start.push(opts || {});
        return { ok: true, status: "started" };
      },
      getAppUpdateProgress: async () => {
        globalThis.__mmOtaCalls.progress += 1;
        return {
          ok: true,
          state: "installer_launched",
          step: 3,
          totalSteps: 3,
          percent: 100,
          message: "Verified SHA-256 & signing key — complete install in the Android prompt.",
          updatedAt: 1797246000
        };
      },
    `
    : "";

  return {
    "@capacitor/core": `exports.Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };`,
    "./ble-radio-manager": `exports.StandaloneRadioManager = class {
      constructor() { this.switchEpoch = 1; this.connected = false; this.activeAddr = ""; this.activeName = ""; this.chatMessages = []; this.hydrated = true; this.clientGps = { lat: 43.15, lon: -77.61 }; this.activeTraces = {}; this.traceHistory = []; this.sweepHistory = []; this.myNodeNum = 1; }
      async init() {}
      onStateChanged() {}
      getStatusPayload() { return { connected: false, hydrated: true }; }
      getNodesArray() { return []; }
      getUiTracesPayload() { return {}; }
      getNodeNamesMap() { return {}; }
      getUiNeighborsMap() { return {}; }
      getAutoTracePayload() { return {}; }
      getLocalGpsPayload() { return {}; }
      getChannelsList() { return []; }
      getLogsSince() { return { seq: 0, lines: [] }; }
      appendLog() {}
    };`,
    "./offline-tiles": `exports.OfflineTileManager = class { async init() {} tryHookMapLibre() {} async getCacheStats() { return { demTiles: 0, basemapAssets: 0, pmtilesArchives: [] }; } };`,
    "./rf-worker-client": `exports.RfWorkerClient = class {
      constructor() { this.focusNodeId = null; this.rasterOpacity = 0.5; this.viewMode = "dbm"; this.scopeMode = "reachable"; this.contoursOn = false; this.liveWindowSec = 7200; }
      onSplatUpdated() {}
      getLatestSplatOverlay() { return null; }
      setFocusNode() {}
      getRfOptions() { return { viewMode: this.viewMode, scopeMode: this.scopeMode, contoursOn: this.contoursOn, liveWindowSec: this.liveWindowSec }; }
      setRfOptions() { return false; }
      getLiveWindowSec() { return this.liveWindowSec; }
      setLiveWindowSec() { return false; }
      setRasterOpacity() {}
      applySplatToMapLibre() {}
      async ensureFreshCoverage() { return { coverage: {}, connectedness: {} }; }
    };`,
    "./foldable-ux": `exports.installFoldableMobileUX = () => {};`,
    "./gps-routing": `exports.installNativeGeolocationShim = () => {}; exports.handlePlaceSearch = async () => []; exports.handleTurnByTurnRoute = async () => ({});`,
    "./sweep-plugin": `exports.MeshMapsSweep = {
      shareCsv: async () => ({ ok: true }),
      getBridgeInfo: async () => ({ ok: true, tcpRelayEnabled: false }),
      setTcpRelay: async () => ({ ok: true, tcpRelayEnabled: false }),
      ${updaterBlock}
    };`,
  };
}

test("R17a: native-entry fetch interceptor bridges /api/update-status, /api/apply-update, and /api/update-progress", async () => {
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origCE = globalThis.CustomEvent;
  const origSI = globalThis.setInterval;
  const origST = globalThis.setTimeout;

  const intervals = [];
  const timeouts = [];

  try {
    // 1. With native OTA updater plugin active
    const fakeWin = {
      location: { href: "https://localhost/", origin: "https://localhost" },
      self: null,
      top: null,
      fetch: async () => new Response("{}"),
      addEventListener: () => {},
      dispatchEvent: () => {},
    };
    fakeWin.self = fakeWin;
    fakeWin.top = fakeWin;
    globalThis.window = fakeWin;
    globalThis.document = { readyState: "complete", getElementById: () => null, querySelectorAll: () => [], addEventListener: () => {} };
    globalThis.CustomEvent = class { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
    globalThis.setInterval = (fn, ms) => { const t = origSI(fn, ms); intervals.push(t); return t; };
    globalThis.setTimeout = (fn, ms) => { const t = origST(fn, ms); timeouts.push(t); return t; };

    globalThis.__mmOtaCalls = { check: [], start: [], progress: 0 };
    globalThis.__mmOtaThrowOffline = false;

    const code = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), buildNativeEntryMocks(true));
    const mod = { exports: {} };
    new Function("exports", "module", "require", "__filename", "__dirname", code)(
      mod.exports,
      mod,
      require,
      path.join(MOBILE_ROOT, "src", "native-entry.ts"),
      path.join(MOBILE_ROOT, "src")
    );

    const statusResp = await fakeWin.fetch("./api/update-status?force=1");
    assert.equal(statusResp.status, 200);
    const statusJson = await statusResp.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.isMobileApk, true);
    assert.equal(statusJson.updateAvailable, true);
    assert.equal(statusJson.canAutoUpdate, true);
    assert.equal(statusJson.latestVersion, "v3.9.4");
    assert.equal(statusJson.apkSha256.length, 64);
    assert.deepEqual(globalThis.__mmOtaCalls.check[0], { force: true, includePrerelease: false });

    const preResp = await fakeWin.fetch("./api/update-status?channel=preview");
    const preJson = await preResp.json();
    assert.equal(preJson.channel, "preview");
    assert.deepEqual(globalThis.__mmOtaCalls.check[1], { force: false, includePrerelease: true });

    // Offline resilience check (must return ok: true, offline: true cleanly without throwing)
    globalThis.__mmOtaThrowOffline = true;
    const offResp = await fakeWin.fetch("./api/update-status");
    const offJson = await offResp.json();
    assert.equal(offJson.ok, true);
    assert.equal(offJson.offline, true);
    assert.equal(offJson.updateAvailable, false);
    globalThis.__mmOtaThrowOffline = false;

    const applyResp = await fakeWin.fetch("./api/apply-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetTag: "v3.9.4", includePrerelease: false }),
    });
    assert.equal(applyResp.status, 200);
    const applyJson = await applyResp.json();
    assert.equal(applyJson.ok, true);
    assert.deepEqual(globalThis.__mmOtaCalls.start[0], { targetTag: "v3.9.4", includePrerelease: false });

    const progResp = await fakeWin.fetch("./api/update-progress");
    const progJson = await progResp.json();
    assert.equal(progJson.state, "installer_launched");
    assert.equal(progJson.step, 3);
    assert.equal(progJson.percent, 100);

    // 2. Backwards-compatible fallback when older plugin stub omits checkAppUpdate/startAppUpdate
    const codeLegacy = await bundleTs(path.join(MOBILE_ROOT, "src", "native-entry.ts"), buildNativeEntryMocks(false));
    const modLegacy = { exports: {} };
    new Function("exports", "module", "require", "__filename", "__dirname", codeLegacy)(
      modLegacy.exports,
      modLegacy,
      require,
      path.join(MOBILE_ROOT, "src", "native-entry.ts"),
      path.join(MOBILE_ROOT, "src")
    );
    const legacyResp = await fakeWin.fetch("./api/update-status");
    const legacyJson = await legacyResp.json();
    assert.equal(legacyJson.ok, true);
    assert.equal(legacyJson.updateAvailable, false);
    assert.equal(legacyJson.canAutoUpdate, false);
  } finally {
    for (const t of intervals) clearInterval(t);
    for (const t of timeouts) clearTimeout(t);
    delete globalThis.__mmOtaCalls;
    delete globalThis.__mmOtaThrowOffline;
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.CustomEvent = origCE;
    globalThis.setInterval = origSI;
    globalThis.setTimeout = origST;
  }
});

test("R17b: Android OTA security invariants, manifest/FileProvider, UI button & GitHub release workflow", () => {
  const updaterJava = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "java", "com", "prymz", "meshmaps", "MeshMapsAppUpdater.java"),
    "utf8"
  );
  const pluginJava = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "java", "com", "prymz", "meshmaps", "MeshMapsSweepPlugin.java"),
    "utf8"
  );
  const manifestXml = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "AndroidManifest.xml"),
    "utf8"
  );
  const filePathsXml = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "res", "xml", "file_paths.xml"),
    "utf8"
  );
  const buildGradle = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "build.gradle"),
    "utf8"
  );
  const netSecXml = fs.readFileSync(
    path.join(REPO_ROOT, "mobile", "android", "app", "src", "main", "res", "xml", "network_security_config.xml"),
    "utf8"
  );
  const uiHtml = fs.readFileSync(path.join(REPO_ROOT, "ui", "index.html"), "utf8");
  const workflowRaw = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "android-release.yml"), "utf8");

  // 1. Native Android security invariants
  assert.ok(updaterJava.includes("setInstanceFollowRedirects(false)"), "Must disable automatic cross-host redirects");
  assert.ok(updaterJava.includes("objects.githubusercontent.com") && updaterJava.includes("release-assets.githubusercontent.com"), "Must pin GitHub release CDN redirect hosts");
  assert.ok(updaterJava.includes('MessageDigest.getInstance("SHA-256")'), "Must verify APK SHA-256 digest");
  assert.ok(updaterJava.includes("getPackageArchiveInfo"), "Must inspect downloaded APK archive before launching installer");
  assert.ok(updaterJava.includes("Collections.disjoint(installedCertDigests, archiveCertDigests)"), "Must pin downloaded APK signing cert to installed cert");
  assert.ok(updaterJava.includes("ACTION_MANAGE_UNKNOWN_APP_SOURCES"), "Must handle Android 8+ Unknown Sources flow");
  assert.ok(updaterJava.includes("TOCTOU SHA-256 mismatch"), "Must re-verify SHA-256 on permission resume");
  assert.ok(pluginJava.includes("handleOnResume") && pluginJava.includes("resumePendingInstallIfPermitted"), "Plugin must resume verified install on permission grant");
  assert.ok(pluginJava.includes("checkAppUpdate") && pluginJava.includes("startAppUpdate") && pluginJava.includes("getAppUpdateProgress"));

  // 2. Android Manifest, FileProvider & cleartext policy
  assert.ok(manifestXml.includes("android.permission.REQUEST_INSTALL_PACKAGES"), "Must declare REQUEST_INSTALL_PACKAGES");
  assert.ok(filePathsXml.includes('name="apk_updates" path="apk_updates/"'), "Must expose private cache apk_updates via FileProvider");
  assert.ok(netSecXml.includes('cleartextTrafficPermitted="false"'), "Base network security config must forbid cleartext HTTP");
  assert.ok(buildGradle.includes("MESHMAPS_VERSION_CODE") && buildGradle.includes("MESHMAPS_VERSION_NAME"));

  // 3. Unified UI modal & manual check button
  assert.ok(uiHtml.includes('id="mmCheckUpdateBtn"'), "Menu footer must expose Check Update button");
  assert.ok(uiHtml.includes('id="mmUpSecMeta"'), "Update modal must render SHA-256 security badge on Android");
  assert.ok(uiHtml.includes("pd.state === 'installer_launched'") && uiHtml.includes("pd.state === 'awaiting_permission'"));
  assert.ok(uiHtml.includes("Download & Install APK"));

  // 4. GitHub Actions workflow checks (LF-only, no BOM, rolling-main + stable releases + update-manifest.json)
  assert.ok(!workflowRaw.startsWith("\uFEFF"), "android-release.yml must not have UTF-8 BOM");
  assert.ok(!workflowRaw.includes("\r"), "android-release.yml must use LF line endings");
  assert.equal(
    workflowRaw.split("\n").filter((ln) => ln.trimEnd() === "  push:").length,
    1,
    "android-release.yml must have exactly one push: mapping key under on:"
  );
  assert.ok(workflowRaw.includes("tag_name: rolling-main"));
  assert.ok(workflowRaw.includes("dist-apk/update-manifest.json"));
  assert.ok(workflowRaw.includes("MESHMAPS_VERSION_CODE"));
  assert.ok(workflowRaw.includes("MESHMAPS_VERSION_NAME"));
  assert.ok(workflowRaw.includes("secrets.MESHMAPS_KEY_ALIAS"), "CI workflow must read secrets.MESHMAPS_KEY_ALIAS");
  assert.ok(workflowRaw.includes("MESHMAPS_KEY_ALIAS=${K_ALIAS}"), "CI workflow must export MESHMAPS_KEY_ALIAS to build.gradle");
  assert.ok(!workflowRaw.includes("MESHMAPS_KEYSTORE_ALIAS"), "CI workflow must not regress to MESHMAPS_KEYSTORE_ALIAS typo");
});
