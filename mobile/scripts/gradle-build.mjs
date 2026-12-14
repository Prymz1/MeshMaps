import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";


// === [MM_JAVA_HOME_RESOLVER_START] ===
import __mmFs from "node:fs";
import __mmPath from "node:path";
import { execFileSync as __mmExecFileSync } from "node:child_process";

function __mmGetJdkMajor(dir) {
  if (!dir || typeof dir !== "string") return 0;
  const cleaned = dir.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return 0;
  const isWin = process.platform === "win32";
  const javaBin = __mmPath.join(cleaned, "bin", isWin ? "java.exe" : "java");
  if (!__mmFs.existsSync(javaBin)) return 0;

  try {
    const relPath = __mmPath.join(cleaned, "release");
    if (__mmFs.existsSync(relPath)) {
      const relTxt = __mmFs.readFileSync(relPath, "utf8");
      const m = relTxt.match(/JAVA_VERSION="(?:1\.)?(\d+)/);
      if (m) return Number(m[1]) || 0;
    }
  } catch {
    /* fallback to java -version */
  }

  try {
    const out = __mmExecFileSync(javaBin, ["-version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const m = out.match(/version "(?:1\.)?(\d+)/);
    if (m) return Number(m[1]) || 0;
  } catch (err) {
    const stderr = String(err?.stderr || "");
    const m = stderr.match(/version "(?:1\.)?(\d+)/);
    if (m) return Number(m[1]) || 0;
  }
  return 0;
}

function __mmEnsureValidJavaHome() {
  const isWin = process.platform === "win32";
  // Gradle 8.14.3 supports Java 17..24; reject Java 25+ (e.g. JDK 27 -> major version 71 error)
  const isGradleCompatible = (dir) => {
    const maj = __mmGetJdkMajor(dir);
    return maj >= 17 && maj <= 24;
  };

  let resolvedHome = isGradleCompatible(process.env.JAVA_HOME)
    ? process.env.JAVA_HOME.trim().replace(/^["']|["']$/g, "")
    : "";

  if (!resolvedHome) {
    const candidates = [];
    const scanSubdirs = (parentDir) => {
      try {
        if (!parentDir || !__mmFs.existsSync(parentDir)) return;
        const entries = __mmFs.readdirSync(parentDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        const prioritized = [
          ...entries.filter((n) => /(^|[^0-9])21([^0-9]|$)/.test(n)),
          ...entries.filter((n) => /(^|[^0-9])17([^0-9]|$)/.test(n)),
          ...entries,
        ];
        for (const name of prioritized) {
          candidates.push(__mmPath.join(parentDir, name));
        }
      } catch {
        /* ignore unreadable directories */
      }
    };

    if (isWin) {
      const localApp = process.env.LOCALAPPDATA || "";
      scanSubdirs("C:\\Program Files\\Eclipse Adoptium");
      scanSubdirs("C:\\Program Files\\Microsoft");
      scanSubdirs("C:\\Program Files\\Java");
      scanSubdirs("C:\\Program Files\\Zulu");
      scanSubdirs("C:\\Program Files\\BellSoft");
      scanSubdirs("C:\\Program Files\\Amazon Corretto");
      if (localApp) {
        scanSubdirs(__mmPath.join(localApp, "Programs", "Eclipse Adoptium"));
        scanSubdirs(__mmPath.join(localApp, "Programs", "Microsoft"));
        scanSubdirs(__mmPath.join(localApp, "Programs", "Java"));
      }
      candidates.push(
        "C:\\Program Files\\Android\\Android Studio\\jbr",
        "C:\\Program Files\\Android\\Android Studio\\jre"
      );
      if (localApp) {
        candidates.push(
          __mmPath.join(localApp, "Programs", "Android Studio", "jbr"),
          __mmPath.join(localApp, "Android", "Sdk", "jbr")
        );
      }
    } else if (process.platform === "darwin") {
      try {
        const jvmRoot = "/Library/Java/JavaVirtualMachines";
        if (__mmFs.existsSync(jvmRoot)) {
          for (const d of __mmFs.readdirSync(jvmRoot).sort().reverse()) {
            candidates.push(__mmPath.join(jvmRoot, d, "Contents", "Home"));
          }
        }
      } catch {
        /* ignore */
      }
      candidates.push("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
    } else {
      scanSubdirs("/usr/lib/jvm");
      candidates.push("/usr/lib/jvm/default-java");
    }

    try {
      const locator = isWin ? "where.exe" : "which";
      const out = __mmExecFileSync(locator, ["java"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const line of out.split(/\r?\n/)) {
        const binPath = line.trim();
        if (!binPath || !__mmFs.existsSync(binPath)) continue;
        const realBin = __mmFs.realpathSync(binPath);
        candidates.push(__mmPath.dirname(__mmPath.dirname(realBin)));
      }
    } catch {
      /* ignore if java not on PATH */
    }

    for (const cand of candidates) {
      if (isGradleCompatible(cand)) {
        resolvedHome = cand;
        break;
      }
    }
  }

  if (resolvedHome) {
    process.env.JAVA_HOME = resolvedHome;
    const binDir = __mmPath.join(resolvedHome, "bin");
    const sep = isWin ? ";" : ":";
    const curPath = process.env.PATH || "";
    const parts = curPath.split(sep).filter(Boolean);
    if (!parts.some((p) => p.toLowerCase() === binDir.toLowerCase())) {
      process.env.PATH = [binDir, ...parts].join(sep);
    }
  }
  return resolvedHome;
}

const __mmResolvedJavaHome = __mmEnsureValidJavaHome();
if (__mmResolvedJavaHome) {
  console.log(`[gradle-build] Using JAVA_HOME=${__mmResolvedJavaHome} (JDK ${__mmGetJdkMajor(__mmResolvedJavaHome)})`);
}

// === [MM_JAVA_HOME_RESOLVER_END] ===

// === [MM_ANDROID_SDK_RESOLVER_START] ===
function __mmEnsureValidAndroidSdk() {
  const isWin = process.platform === "win32";
  const isValidSdk = (dir) => {
    if (!dir || typeof dir !== "string") return false;
    const cleaned = dir.trim().replace(/^["']|["']$/g, "");
    if (!cleaned || !__mmFs.existsSync(cleaned)) return false;
    return (
      __mmFs.existsSync(__mmPath.join(cleaned, "platforms")) ||
      __mmFs.existsSync(__mmPath.join(cleaned, "platform-tools")) ||
      __mmFs.existsSync(__mmPath.join(cleaned, "cmdline-tools"))
    );
  };

  const candidates = [];
  if (process.env.ANDROID_HOME) candidates.push(process.env.ANDROID_HOME);
  if (process.env.ANDROID_SDK_ROOT) candidates.push(process.env.ANDROID_SDK_ROOT);

  const localPropsPath = __mmPath.resolve("android", "local.properties");
  try {
    if (__mmFs.existsSync(localPropsPath)) {
      const lp = __mmFs.readFileSync(localPropsPath, "utf8");
      const m = lp.match(/^\s*sdk\.dir\s*=\s*(.+)$/m);
      if (m) {
        candidates.push(m[1].trim().replace(/\\\\/g, "\\").replace(/\\:/g, ":"));
      }
    }
  } catch {
    /* ignore */
  }

  if (isWin) {
    const localApp = process.env.LOCALAPPDATA || "";
    const userProf = process.env.USERPROFILE || "";
    if (localApp) candidates.push(__mmPath.join(localApp, "Android", "Sdk"));
    if (userProf) {
      candidates.push(
        __mmPath.join(userProf, "AppData", "Local", "Android", "Sdk"),
        __mmPath.join(userProf, "Android", "Sdk")
      );
    }
    candidates.push("C:\\Android\\Sdk", "C:\\Android\\android-sdk", "C:\\Program Files\\Android\\Sdk", "D:\\Android\\Sdk");
  } else if (process.platform === "darwin") {
    const home = process.env.HOME || "";
    if (home) candidates.push(__mmPath.join(home, "Library", "Android", "sdk"));
  } else {
    const home = process.env.HOME || "";
    if (home) candidates.push(__mmPath.join(home, "Android", "Sdk"));
    candidates.push("/usr/lib/android-sdk", "/opt/android-sdk");
  }

  let resolvedSdk = "";
  for (const c of candidates) {
    if (isValidSdk(c)) {
      resolvedSdk = __mmPath.resolve(c.trim().replace(/^["']|["']$/g, ""));
      break;
    }
  }

  if (resolvedSdk) {
    process.env.ANDROID_HOME = resolvedSdk;
    process.env.ANDROID_SDK_ROOT = resolvedSdk;
    try {
      const escaped = resolvedSdk.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
      __mmFs.mkdirSync(__mmPath.dirname(localPropsPath), { recursive: true });
      __mmFs.writeFileSync(localPropsPath, `sdk.dir=${escaped}\n`, { encoding: "utf8" });
    } catch {
      /* ignore if read-only */
    }
  }
  return resolvedSdk;
}

const __mmResolvedAndroidSdk = __mmEnsureValidAndroidSdk();
if (__mmResolvedAndroidSdk) {
  console.log(`[gradle-build] Verified ANDROID_HOME=${__mmResolvedAndroidSdk}`);
}
// === [MM_ANDROID_SDK_RESOLVER_END] ===
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");
const androidDir = path.join(mobileRoot, "android");
const task = process.argv[2] || "assembleDebug";
const extraArgs = process.argv.slice(3);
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

console.log(`[gradle-build] Running ${task}${extraArgs.length ? " " + extraArgs.join(" ") : ""} (ANDROID_HOME=${sdkRoot}) ...`);
const extraWinStr = extraArgs.map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(" ");
const winCmd = extraWinStr
  ? `"${gradlew}" ${task} --no-daemon ${extraWinStr}`
  : `"${gradlew}" ${task} --no-daemon`;
const res = isWin
  ? spawnSync("cmd.exe", ["/d", "/s", "/c", winCmd], {
      cwd: androidDir,
      env,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    })
  : spawnSync(gradlew, [task, "--no-daemon", ...extraArgs], {
      cwd: androidDir,
      env,
      stdio: "inherit",
    });

if (res.status !== 0) {
  process.exit(res.status || 1);
}
