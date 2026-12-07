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

function writeNormalizedLf(filePath, content) {
  const normalized = content.replace(/\r\n/g, "\n");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, normalized, { encoding: "utf8" });
}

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
const versionFile = path.join(repoRoot, "VERSION");
const rawVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, "utf8").trim().replace(/^v/i, "") : "3.9.0";
const appVersion = `v${rawVersion || "3.9.0"}`;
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
  define: {
    __MESHMAPS_APP_VERSION__: JSON.stringify(appVersion),
  },
  sourcemap: false,
  write: false,
});
if (!nativeBuild.outputFiles || nativeBuild.outputFiles.length === 0) {
  throw new Error("[build:web] esbuild produced no output for native-entry.ts");
}
writeNormalizedLf(path.join(wwwOut, "mobile-native.js"), nativeBuild.outputFiles[0].text);

console.log("[build:web] Staged ../ui + mobile/static + mobile/www/mobile-native.js -> mobile/www");