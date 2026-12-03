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

if (fs.existsSync(wwwOut)) {
  fs.rmSync(wwwOut, { recursive: true, force: true });
}
fs.mkdirSync(wwwOut, { recursive: true });
copyRecursive(uiSrc, wwwOut);
copyRecursive(staticSrc, wwwOut);

await esbuild.build({
  entryPoints: [path.join(mobileRoot, "src", "native-entry.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  sourcemap: false,
  outfile: path.join(wwwOut, "mobile-native.js"),
});

const workerEntry = path.join(mobileRoot, "src", "rf-worker.ts");
if (fs.existsSync(workerEntry)) {
  await esbuild.build({
    entryPoints: [workerEntry],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    sourcemap: false,
    outfile: path.join(wwwOut, "rf-worker.js"),
  });
}

console.log("[build:web] Staged shared ../ui + mobile/static + compiled native bundle -> mobile/www");
