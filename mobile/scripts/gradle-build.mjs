import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");
const androidDir = path.join(mobileRoot, "android");
const task = process.argv[2] || "assembleDebug";
const isWin = process.platform === "win32";

const defaultSdk = isWin
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Android", "Sdk")
  : path.join(os.homedir(), "Android", "Sdk");

const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || defaultSdk;
const javaHome = process.env.JAVA_HOME || (isWin ? "C:\\Program Files\\Java\\jdk-21" : "");

const escapedSdk = sdkRoot.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
fs.writeFileSync(path.join(androidDir, "local.properties"), `sdk.dir=${escapedSdk}\n`, "utf8");

const gradlew = isWin ? path.join(androidDir, "gradlew.bat") : path.join(androidDir, "gradlew");
if (!isWin && fs.existsSync(gradlew)) {
  try {
    fs.chmodSync(gradlew, 0o755);
  } catch {
    /* ignore */
  }
}

const pathParts = [];
if (javaHome && fs.existsSync(path.join(javaHome, "bin"))) {
  pathParts.push(path.join(javaHome, "bin"));
}
if (sdkRoot && fs.existsSync(path.join(sdkRoot, "platform-tools"))) {
  pathParts.push(path.join(sdkRoot, "platform-tools"));
}
if (process.env.PATH) {
  pathParts.push(process.env.PATH);
}

const env = {
  ...process.env,
  ...(javaHome ? { JAVA_HOME: javaHome } : {}),
  ANDROID_HOME: sdkRoot,
  ANDROID_SDK_ROOT: sdkRoot,
  PATH: pathParts.join(path.delimiter),
};

console.log(`[gradle-build] Running ${task} (ANDROID_HOME=${sdkRoot}) ...`);
const res = isWin
  ? spawnSync("cmd.exe", ["/d", "/s", "/c", `"${gradlew}" ${task} --no-daemon`], {
      cwd: androidDir,
      env,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    })
  : spawnSync(gradlew, [task, "--no-daemon"], {
      cwd: androidDir,
      env,
      stdio: "inherit",
    });

if (res.status !== 0) {
  process.exit(res.status || 1);
}
