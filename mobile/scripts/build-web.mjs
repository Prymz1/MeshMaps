import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(mobileRoot, "..");
const uiSrc = path.resolve(repoRoot, "ui");
const staticSrc = path.resolve(mobileRoot, "static");
const wwwOut = path.resolve(mobileRoot, "www");
const meshwebIndex = path.resolve(mobileRoot, "android", "app", "src", "main", "assets", "meshweb", "index.html");
const stagePy = path.resolve(__dirname, "stage-meshtastic-web.py");
const autoconnectSrc = path.resolve(repoRoot, "meshtastic-web", "meshmaps-autoconnect.js");

function writeNormalizedLf(filePath, content) {
  const normalized = content.replace(/\r\n/g, "\n");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, normalized, { encoding: "utf8" });
}

function ensureMeshwebAssetsStaged() {
  let needsStage = !fs.existsSync(meshwebIndex);
  if (!needsStage) {
    const idxMtime = fs.statSync(meshwebIndex).mtimeMs;
    if (
      (fs.existsSync(stagePy) && fs.statSync(stagePy).mtimeMs > idxMtime) ||
      (fs.existsSync(autoconnectSrc) && fs.statSync(autoconnectSrc).mtimeMs > idxMtime)
    ) {
      needsStage = true;
    }
  }
  if (!needsStage) return;

  const candidates = [
    path.join(repoRoot, ".venv", "Scripts", "python.exe"),
    process.platform === "win32" ? "python" : "python3",
    "python",
  ];
  let pyCmd = "python";
  for (const c of candidates) {
    if (c.includes(path.sep) ? fs.existsSync(c) : true) {
      const probe = spawnSync(c, ["--version"], { stdio: "ignore" });
      if (probe.status === 0) {
        pyCmd = c;
        break;
      }
    }
  }
  console.log(`[build:web] Staging @meshtastic/web offline assets via ${pyCmd} ...`);
  const res = spawnSync(pyCmd, [stagePy], { cwd: mobileRoot, stdio: "inherit" });
  if (res.status !== 0 || !fs.existsSync(meshwebIndex)) {
    throw new Error("[build:web] Failed to stage android/app/src/main/assets/meshweb/index.html");
  }
}

ensureMeshwebAssetsStaged();

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// Step A: Compile shared SPLAT/Deygout RF Web Worker and Desktop/Pi RF entry into ../ui/ (UTF-8 without BOM, LF normalized)
const workerEntry = path.join(mobileRoot, "src", "rf-worker.ts");
const desktopRfEntry = path.join(mobileRoot, "src", "desktop-rf-entry.ts");
if (!fs.existsSync(workerEntry)) {
  throw new Error(`[build:web] Missing required entry point: ${workerEntry}`);
}
if (!fs.existsSync(desktopRfEntry)) {
  throw new Error(`[build:web] Missing required entry point: ${desktopRfEntry}`);
}

const uiWorkerOut = path.join(uiSrc, "rf-worker.js");
const uiDesktopOut = path.join(uiSrc, "rf-desktop.js");

const workerBuild = await esbuild.build({
  entryPoints: [workerEntry],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: false,
  write: false,
});
if (!workerBuild.outputFiles || workerBuild.outputFiles.length === 0) {
  throw new Error("[build:web] esbuild produced no output for rf-worker.ts");
}
writeNormalizedLf(uiWorkerOut, workerBuild.outputFiles[0].text);

const desktopBuild = await esbuild.build({
  entryPoints: [desktopRfEntry],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: false,
  write: false,
});
if (!desktopBuild.outputFiles || desktopBuild.outputFiles.length === 0) {
  throw new Error("[build:web] esbuild produced no output for desktop-rf-entry.ts");
}
writeNormalizedLf(uiDesktopOut, desktopBuild.outputFiles[0].text);

const workerBytes = fs.existsSync(uiWorkerOut) ? fs.statSync(uiWorkerOut).size : 0;
const desktopBytes = fs.existsSync(uiDesktopOut) ? fs.statSync(uiDesktopOut).size : 0;
if (workerBytes <= 10000) {
  throw new Error(`[build:web] Invalid ui/rf-worker.js size (${workerBytes} bytes <= 10000)`);
}
if (desktopBytes <= 10000) {
  throw new Error(`[build:web] Invalid ui/rf-desktop.js size (${desktopBytes} bytes <= 10000)`);
}
console.log(`[build:web] Emitted ui/rf-worker.js (${workerBytes} bytes) & ui/rf-desktop.js (${desktopBytes} bytes)`);

// Step B: Stage ../ui (now including rf-worker.js & rf-desktop.js) + mobile/static -> mobile/www, then build native-entry.ts -> mobile/www/mobile-native.js
if (fs.existsSync(wwwOut)) {
  fs.rmSync(wwwOut, { recursive: true, force: true });
}
fs.mkdirSync(wwwOut, { recursive: true });
copyRecursive(uiSrc, wwwOut);
copyRecursive(staticSrc, wwwOut);

const nativeBuild = await esbuild.build({
  entryPoints: [path.join(mobileRoot, "src", "native-entry.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: false,
  write: false,
});
if (!nativeBuild.outputFiles || nativeBuild.outputFiles.length === 0) {
  throw new Error("[build:web] esbuild produced no output for native-entry.ts");
}
writeNormalizedLf(path.join(wwwOut, "mobile-native.js"), nativeBuild.outputFiles[0].text);

console.log("[build:web] Staged ../ui + mobile/static + mobile/www/mobile-native.js -> mobile/www");