import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");
const capBin = path.join(mobileRoot, "node_modules", "@capacitor", "cli", "bin", "capacitor");
const args = process.argv.slice(2);

const res = spawnSync(process.execPath, [capBin, ...args], {
  cwd: mobileRoot,
  stdio: "inherit",
});

if (res.status !== 0) {
  process.exit(res.status || 1);
}
