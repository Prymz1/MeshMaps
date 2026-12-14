package com.prymz.meshmaps;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Security-hardened in-app APK updater backed exclusively by GitHub Releases.
 *
 * Defense-in-depth invariants:
 *   1. HTTPS-only with strict initial origin & redirect host allowlist.
 *   2. Bounded payload sizes + dual-source SHA-256 verification
 *      (update-manifest.json / SHA256SUMS.txt cross-checked with GitHub asset digest).
 *   3. Staging strictly inside private getCacheDir()/apk_updates/ with FileProvider.
 *   4. PackageManager archive inspection: exact applicationId, anti-downgrade
 *      (archiveVersionCode >= installedVersionCode), and signing-certificate
 *      SHA-256 pinning against the installed APK.
 *   5. TOCTOU-safe re-hash and re-verification when resuming after
 *      Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES grants install permission.
 */
public final class MeshMapsAppUpdater {
    static final String GITHUB_OWNER = "Prymz1";
    static final String GITHUB_REPO = "MeshMaps";
    static final String LATEST_RELEASE_API =
        "https://api.github.com/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO + "/releases/latest";
    static final String ROLLING_RELEASE_API =
        "https://api.github.com/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO + "/releases/tags/rolling-main";
    static final String ROLLING_TAG = "rolling-main";
    static final String USER_AGENT = "MeshMaps-Android-Updater/1.0";

    static final long MIN_APK_BYTES = 1_048_576L;       // 1 MiB minimum real APK
    static final long MAX_APK_BYTES = 125_829_120L;     // 120 MiB cap
    static final int MAX_METADATA_BYTES = 262_144;      // 256 KiB JSON/SHA256SUMS cap
    static final int MAX_REDIRECTS = 4;
    static final long CHECK_CACHE_TTL_MS = 30L * 60L * 1000L;
    static final long STALE_APK_MAX_AGE_MS = 6L * 3600L * 1000L;
    static final long PENDING_INSTALL_TTL_MS = 30L * 60L * 1000L;

    static final String CACHE_SUBDIR = "apk_updates";
    static final String PREFS_NAME = "meshmaps_ota_prefs";
    static final String PREF_PENDING_PATH = "pending_apk_path";
    static final String PREF_PENDING_SHA256 = "pending_apk_sha256";
    static final String PREF_PENDING_TS = "pending_apk_ts";
    static final String PREF_LAST_INSTALLED_SHA = "last_installed_sha256";

    private static final Set<String> ALLOWED_REDIRECT_HOSTS = Collections.unmodifiableSet(
        new HashSet<>(
            Arrays.asList(
                "api.github.com",
                "github.com",
                "objects.githubusercontent.com",
                "release-assets.githubusercontent.com"
            )
        )
    );

    private static final Pattern HEX64 = Pattern.compile("^[a-f0-9]{64}$");
    private static final Pattern SEMVER_PART = Pattern.compile("(\\d+)\\.(\\d+)\\.(\\d+)");

    private static final Object PROGRESS_LOCK = new Object();
    private static volatile ProgressSnapshot progress = ProgressSnapshot.idle();
    private static final AtomicBoolean UPDATE_IN_FLIGHT = new AtomicBoolean(false);

    private static volatile ReleaseMetadata cachedMetadata = null;
    private static volatile boolean cachedIncludePrerelease = false;
    private static volatile long cachedAtMs = 0L;

    private MeshMapsAppUpdater() {}

    static final class ProgressSnapshot {
        final String state;
        final int step;
        final int totalSteps;
        final int percent;
        final String message;
        final long updatedAtSec;

        ProgressSnapshot(String state, int step, int totalSteps, int percent, String message, long updatedAtSec) {
            this.state = state;
            this.step = step;
            this.totalSteps = totalSteps;
            this.percent = percent;
            this.message = message;
            this.updatedAtSec = updatedAtSec;
        }

        static ProgressSnapshot idle() {
            return new ProgressSnapshot("idle", 0, 3, 0, "", System.currentTimeMillis() / 1000L);
        }

        JSObject toJs() {
            JSObject obj = new JSObject();
            obj.put("ok", !"error".equals(state));
            obj.put("state", state);
            obj.put("step", step);
            obj.put("totalSteps", totalSteps);
            obj.put("percent", percent);
            obj.put("message", message);
            obj.put("updatedAt", updatedAtSec);
            return obj;
        }
    }

    static final class ReleaseMetadata {
        final String channel;
        final String releaseTag;
        final String version;
        final String versionName;
        final long versionCode;
        final String apkName;
        final String apkDownloadUrl;
        final String sha256;
        final long apkSizeBytes;
        final String releaseUrl;
        final String publishedAt;
        final String releaseNotes;

        ReleaseMetadata(
            String channel,
            String releaseTag,
            String version,
            String versionName,
            long versionCode,
            String apkName,
            String apkDownloadUrl,
            String sha256,
            long apkSizeBytes,
            String releaseUrl,
            String publishedAt,
            String releaseNotes
        ) {
            this.channel = channel;
            this.releaseTag = releaseTag;
            this.version = version;
            this.versionName = versionName;
            this.versionCode = versionCode;
            this.apkName = apkName;
            this.apkDownloadUrl = apkDownloadUrl;
            this.sha256 = sha256;
            this.apkSizeBytes = apkSizeBytes;
            this.releaseUrl = releaseUrl;
            this.publishedAt = publishedAt;
            this.releaseNotes = releaseNotes;
        }
    }

    private static void setProgress(String state, int step, int totalSteps, int percent, String message) {
        synchronized (PROGRESS_LOCK) {
            progress = new ProgressSnapshot(
                state,
                step,
                totalSteps,
                Math.max(0, Math.min(100, percent)),
                message != null ? message : "",
                System.currentTimeMillis() / 1000L
            );
        }
    }

    public static JSObject getProgressJs() {
        synchronized (PROGRESS_LOCK) {
            return progress.toJs();
        }
    }

    // -------------------------------------------------------------------------
    // Pure Static Security & Version Helpers (directly unit-tested via JUnit)
    // -------------------------------------------------------------------------

    public static boolean isAllowedInitialGithubUrl(String urlStr) {
        if (urlStr == null) return false;
        try {
            URI uri = new URI(urlStr.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            if (uri.getRawUserInfo() != null) return false;
            int port = uri.getPort();
            if (port != -1 && port != 443) return false;
            String host = uri.getHost();
            if (host == null) return false;
            String h = host.toLowerCase(Locale.US);
            String path = uri.getRawPath();
            if (path == null) return false;
            if ("api.github.com".equals(h)) {
                return path.startsWith("/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO + "/releases");
            }
            if ("github.com".equals(h)) {
                return path.startsWith("/" + GITHUB_OWNER + "/" + GITHUB_REPO + "/releases/download/");
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    public static boolean isAllowedRedirectGithubUrl(String urlStr) {
        if (urlStr == null) return false;
        try {
            URI uri = new URI(urlStr.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            if (uri.getRawUserInfo() != null) return false;
            int port = uri.getPort();
            if (port != -1 && port != 443) return false;
            String host = uri.getHost();
            if (host == null) return false;
            return ALLOWED_REDIRECT_HOSTS.contains(host.toLowerCase(Locale.US));
        } catch (Exception e) {
            return false;
        }
    }

    public static String normalizeSha256(String raw) {
        if (raw == null) return "";
        String cleaned = raw.trim().toLowerCase(Locale.US);
        if (cleaned.startsWith("sha256:")) {
            cleaned = cleaned.substring("sha256:".length()).trim();
        }
        return HEX64.matcher(cleaned).matches() ? cleaned : "";
    }

    public static String extractSha256ForAsset(String shaSumsText, String assetName) {
        if (shaSumsText == null || assetName == null || assetName.trim().isEmpty()) {
            return "";
        }
        String target = assetName.trim();
        String[] lines = shaSumsText.split("\\r?\\n");
        for (String line : lines) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) continue;
            String[] parts = trimmed.split("\\s+", 2);
            if (parts.length != 2) continue;
            String digest = normalizeSha256(parts[0]);
            if (digest.isEmpty()) continue;
            String filePart = parts[1].trim();
            if (filePart.startsWith("*") || filePart.startsWith("./")) {
                filePart = filePart.replaceFirst("^[*.][/\\\\]?", "");
            }
            if (filePart.equals(target) || filePart.endsWith("/" + target)) {
                return digest;
            }
        }
        return "";
    }

    public static int compareSemver(String a, String b) {
        int[] va = parseSemverTuple(a);
        int[] vb = parseSemverTuple(b);
        for (int i = 0; i < 3; i++) {
            if (va[i] != vb[i]) {
                return Integer.compare(va[i], vb[i]);
            }
        }
        return 0;
    }

    static int[] parseSemverTuple(String raw) {
        if (raw == null) return new int[] {0, 0, 0};
        Matcher m = SEMVER_PART.matcher(raw.trim());
        if (!m.find()) return new int[] {0, 0, 0};
        try {
            return new int[] {
                Integer.parseInt(m.group(1)),
                Integer.parseInt(m.group(2)),
                Integer.parseInt(m.group(3)),
            };
        } catch (NumberFormatException e) {
            return new int[] {0, 0, 0};
        }
    }

    public static boolean isArchiveUpgradeAllowed(long installedVersionCode, long archiveVersionCode) {
        if (installedVersionCode <= 0 || archiveVersionCode <= 0) {
            return false;
        }
        return archiveVersionCode >= installedVersionCode;
    }

    static String cleanVersionStr(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.startsWith("v") || s.startsWith("V")) {
            s = s.substring(1).trim();
        }
        return s;
    }

    public static boolean shouldOfferUpdate(
        String channel,
        long installedVersionCode,
        String installedVersionName,
        long remoteVersionCode,
        String remoteTagOrVer,
        String remoteSha256,
        String lastInstalledSha256
    ) {
        String instClean = cleanVersionStr(installedVersionName);
        String remClean = cleanVersionStr(remoteTagOrVer);
        if (remClean.isEmpty() && remoteVersionCode <= 0) {
            return false;
        }
        if ("preview".equalsIgnoreCase(channel)) {
            if (remoteVersionCode > installedVersionCode) {
                return true;
            }
            if (remoteVersionCode > 0 && remoteVersionCode < installedVersionCode) {
                return false;
            }
            if (!remClean.isEmpty() && !remClean.equalsIgnoreCase(instClean)) {
                return true;
            }
            String remNorm = normalizeSha256(remoteSha256);
            String lastNorm = normalizeSha256(lastInstalledSha256);
            return !remNorm.isEmpty() && !lastNorm.isEmpty() && !remNorm.equals(lastNorm);
        }
        // Stable channel
        if (remoteVersionCode > 0 && installedVersionCode > 0 && remoteVersionCode != installedVersionCode) {
            return remoteVersionCode > installedVersionCode;
        }
        int cmp = compareSemver(remClean, instClean);
        if (cmp != 0) {
            return cmp > 0;
        }
        // Installed preview (-main.<sha>) cleanly upgrades to final stable of same semver
        return instClean.contains("-main.") && compareSemver(remClean, instClean) >= 0;
    }

    // -------------------------------------------------------------------------
    // Public Plugin Entry Points
    // -------------------------------------------------------------------------

    public static void cleanupStaleApks(Context ctx) {
        if (ctx == null) return;
        File dir = new File(ctx.getCacheDir(), CACHE_SUBDIR);
        if (!dir.isDirectory()) return;
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String pendingPath = prefs.getString(PREF_PENDING_PATH, "");
        long now = System.currentTimeMillis();
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            try {
                if (!f.isFile()) continue;
                String name = f.getName();
                String canon = f.getCanonicalPath();
                if (name.endsWith(".part") && !UPDATE_IN_FLIGHT.get()) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                    continue;
                }
                if (canon.equals(pendingPath)) {
                    long pendingTs = prefs.getLong(PREF_PENDING_TS, 0L);
                    if (now - pendingTs < PENDING_INSTALL_TTL_MS) {
                        continue;
                    }
                }
                if (now - f.lastModified() > STALE_APK_MAX_AGE_MS || (pendingPath.isEmpty() && now - f.lastModified() > 30L * 60L * 1000L)) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            } catch (Exception ignored) {}
        }
    }

    public static JSObject checkUpdate(Context ctx, boolean force, boolean includePrerelease) {
        InstalledAppInfo installed = getInstalledAppInfo(ctx);
        String currentVerLabel = formatVersionLabel(installed.versionName);
        if (ctx == null) {
            return buildOfflineResponse(currentVerLabel, installed.versionCode, "Missing Android context");
        }

        cleanupStaleApks(ctx);
        long now = System.currentTimeMillis();
        ReleaseMetadata meta = cachedMetadata;
        if (
            force ||
            meta == null ||
            cachedIncludePrerelease != includePrerelease ||
            (now - cachedAtMs) > CHECK_CACHE_TTL_MS
        ) {
            try {
                meta = fetchBestReleaseMetadata(includePrerelease);
                cachedMetadata = meta;
                cachedIncludePrerelease = includePrerelease;
                cachedAtMs = now;
            } catch (Exception e) {
                return buildOfflineResponse(currentVerLabel, installed.versionCode, e.getMessage());
            }
        }

        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String lastInstalledSha = prefs.getString(PREF_LAST_INSTALLED_SHA, "");
        boolean updateAvailable = shouldOfferUpdate(
            meta.channel,
            installed.versionCode,
            installed.versionName,
            meta.versionCode,
            meta.versionName,
            meta.sha256,
            lastInstalledSha
        );

        JSObject out = new JSObject();
        out.put("ok", true);
        out.put("isMobileApk", true);
        out.put("offline", false);
        out.put("channel", meta.channel);
        out.put("releaseTag", meta.releaseTag);
        out.put("currentVersion", currentVerLabel);
        out.put("currentVersionCode", installed.versionCode);
        out.put("latestVersion", meta.version);
        out.put("latestVersionCode", meta.versionCode);
        out.put("updateAvailable", updateAvailable);
        out.put("canAutoUpdate", true);
        out.put("apkSha256", meta.sha256);
        out.put("apkSizeBytes", meta.apkSizeBytes);
        out.put("releaseUrl", meta.releaseUrl);
        out.put("publishedAt", meta.publishedAt);
        out.put("releaseNotes", meta.releaseNotes);
        return out;
    }

    public static JSObject startUpdateAsync(
        final Context ctx,
        final ExecutorService ioPool,
        final String requestedTag,
        final boolean includePrerelease
    ) {
        JSObject resp = new JSObject();
        if (ctx == null || ioPool == null) {
            resp.put("ok", false);
            resp.put("error", "Updater unavailable");
            return resp;
        }
        if (!UPDATE_IN_FLIGHT.compareAndSet(false, true)) {
            resp.put("ok", false);
            resp.put("error", "An update download is already in progress");
            return resp;
        }

        setProgress("running", 1, 3, 10, "Querying pinned GitHub release metadata...");
        ioPool.execute(() -> {
            File partFile = null;
            try {
                boolean wantPreview = includePrerelease || ROLLING_TAG.equalsIgnoreCase(requestedTag != null ? requestedTag.trim() : "");
                ReleaseMetadata meta = fetchTargetReleaseMetadata(requestedTag, wantPreview);
                InstalledAppInfo installed = getInstalledAppInfo(ctx);
                if (meta.versionCode > 0 && !isArchiveUpgradeAllowed(installed.versionCode, meta.versionCode)) {
                    throw new SecurityException(
                        "Blocked downgrade from versionCode " + installed.versionCode + " to " + meta.versionCode
                    );
                }

                File cacheSubdir = new File(ctx.getCacheDir(), CACHE_SUBDIR);
                if (!cacheSubdir.exists() && !cacheSubdir.mkdirs()) {
                    throw new IOException("Unable to create private OTA cache directory");
                }
                String shortSha = meta.sha256.substring(0, 12);
                partFile = new File(cacheSubdir, "meshmaps-ota-" + shortSha + ".apk.part");
                File finalApk = new File(cacheSubdir, "meshmaps-ota-" + shortSha + ".apk");

                if (finalApk.isFile()) {
                    try {
                        String existingSha = computeFileSha256(finalApk);
                        if (existingSha.equals(meta.sha256) && finalApk.length() >= MIN_APK_BYTES) {
                            setProgress("running", 3, 3, 92, "Verified cached APK SHA-256 & signing certificate...");
                            verifyZipAndManifestEntry(finalApk);
                            verifyArchivePackageAndSigningCert(ctx, finalApk);
                            launchInstallerOrRequestPermission(ctx, finalApk, meta.sha256);
                            return;
                        }
                    } catch (Exception ignored) {
                        //noinspection ResultOfMethodCallIgnored
                        finalApk.delete();
                    }
                }

                setProgress("running", 2, 3, 16, "Downloading " + meta.apkName + " over HTTPS...");
                String actualSha = downloadVerifiedPartFile(meta.apkDownloadUrl, partFile, meta.apkSizeBytes);
                if (!actualSha.equals(meta.sha256)) {
                    throw new SecurityException(
                        "APK SHA-256 verification failed (expected " +
                        meta.sha256.substring(0, 12) +
                        "..., got " +
                        actualSha.substring(0, 12) +
                        "...)"
                    );
                }

                setProgress("running", 3, 3, 92, "Verifying APK archive & release signing certificate...");
                verifyZipAndManifestEntry(partFile);
                if (finalApk.exists() && !finalApk.delete()) {
                    throw new IOException("Cannot replace stale cached APK");
                }
                if (!partFile.renameTo(finalApk)) {
                    throw new IOException("Cannot finalize downloaded APK in private cache");
                }
                partFile = null;

                verifyArchivePackageAndSigningCert(ctx, finalApk);
                launchInstallerOrRequestPermission(ctx, finalApk, meta.sha256);
            } catch (Exception e) {
                if (partFile != null && partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }
                String msg = e.getMessage() != null && !e.getMessage().isEmpty() ? e.getMessage() : e.getClass().getSimpleName();
                setProgress("error", 3, 3, 0, msg);
            } finally {
                UPDATE_IN_FLIGHT.set(false);
            }
        });

        resp.put("ok", true);
        resp.put("status", "started");
        return resp;
    }

    public static void resumePendingInstallIfPermitted(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String pendingPath = prefs.getString(PREF_PENDING_PATH, "");
        String expectedSha = normalizeSha256(prefs.getString(PREF_PENDING_SHA256, ""));
        long pendingTs = prefs.getLong(PREF_PENDING_TS, 0L);
        if (pendingPath.isEmpty() || expectedSha.isEmpty()) return;
        if (!ctx.getPackageManager().canRequestPackageInstalls()) return;

        // One-shot clear before validation so corrupted pending entries cannot retry-loop
        prefs.edit().remove(PREF_PENDING_PATH).remove(PREF_PENDING_SHA256).remove(PREF_PENDING_TS).apply();

        if ((System.currentTimeMillis() - pendingTs) > PENDING_INSTALL_TTL_MS) {
            return;
        }
        try {
            File cacheRoot = new File(ctx.getCacheDir(), CACHE_SUBDIR).getCanonicalFile();
            File apkFile = new File(pendingPath).getCanonicalFile();
            String prefix = cacheRoot.getPath() + File.separator;
            if (!apkFile.getPath().startsWith(prefix) || !apkFile.isFile()) {
                throw new SecurityException("Pending APK path escaped private OTA cache");
            }
            if (apkFile.length() < MIN_APK_BYTES || apkFile.length() > MAX_APK_BYTES) {
                throw new SecurityException("Pending APK size outside valid bounds");
            }
            String actualSha = computeFileSha256(apkFile);
            if (!actualSha.equals(expectedSha)) {
                //noinspection ResultOfMethodCallIgnored
                apkFile.delete();
                throw new SecurityException("TOCTOU SHA-256 mismatch on resumed APK install");
            }
            verifyZipAndManifestEntry(apkFile);
            verifyArchivePackageAndSigningCert(ctx, apkFile);
            launchInstallerIntent(ctx, apkFile, expectedSha);
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : "Resume install security check failed";
            setProgress("error", 3, 3, 0, msg);
        }
    }

    // -------------------------------------------------------------------------
    // Internal Release Resolution, Pinned Networking & APK Verification
    // -------------------------------------------------------------------------

    private static ReleaseMetadata fetchBestReleaseMetadata(boolean includePrerelease) throws Exception {
        ReleaseMetadata stable = fetchReleaseFromApi(LATEST_RELEASE_API, "stable");
        if (!includePrerelease) {
            return stable;
        }
        try {
            ReleaseMetadata rolling = fetchReleaseFromApi(ROLLING_RELEASE_API, "preview");
            if (rolling.versionCode > stable.versionCode) {
                return rolling;
            }
            if (rolling.versionCode == stable.versionCode && compareSemver(rolling.versionName, stable.versionName) >= 0) {
                return rolling;
            }
        } catch (Exception ignored) {
            // rolling-main pre-release might not exist yet; return stable cleanly
        }
        return stable;
    }

    private static ReleaseMetadata fetchTargetReleaseMetadata(String requestedTag, boolean wantPreview) throws Exception {
        String tag = requestedTag != null ? requestedTag.trim() : "";
        if (ROLLING_TAG.equalsIgnoreCase(tag) || (wantPreview && tag.contains("-main."))) {
            return fetchReleaseFromApi(ROLLING_RELEASE_API, "preview");
        }
        if (!tag.isEmpty() && tag.matches("^v?\\d+\\.\\d+\\.\\d+$")) {
            String cleanTag = tag.startsWith("v") ? tag : "v" + tag;
            String tagUrl =
                "https://api.github.com/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO + "/releases/tags/" + cleanTag;
            try {
                return fetchReleaseFromApi(tagUrl, "stable");
            } catch (Exception ignored) {
                // fallback to /releases/latest
            }
        }
        return fetchBestReleaseMetadata(wantPreview);
    }

    private static ReleaseMetadata fetchReleaseFromApi(String apiUrl, String defaultChannel) throws Exception {
        String jsonText = readPinnedHttpsText(apiUrl, "application/vnd.github+json", MAX_METADATA_BYTES);
        JSONObject rel = new JSONObject(jsonText);
        String tagName = rel.optString("tag_name", "").trim();
        boolean isPre = rel.optBoolean("prerelease", false);
        String channel = (isPre || ROLLING_TAG.equalsIgnoreCase(tagName)) ? "preview" : defaultChannel;
        String htmlUrl = rel.optString("html_url", "");
        String publishedRaw = rel.optString("published_at", "");
        String publishedDate = publishedRaw.length() >= 10 ? publishedRaw.substring(0, 10) : "";
        String body = rel.optString("body", "").trim();
        if (body.length() > 4000) {
            body = body.substring(0, 4000) + "...";
        }

        JSONArray assets = rel.optJSONArray("assets");
        if (assets == null || assets.length() == 0) {
            throw new IOException("Release " + tagName + " has no assets");
        }

        JSONObject versionedApk = null;
        JSONObject fallbackApk = null;
        JSONObject manifestAsset = null;
        JSONObject shaSumsAsset = null;

        for (int i = 0; i < assets.length(); i++) {
            JSONObject a = assets.optJSONObject(i);
            if (a == null) continue;
            String name = a.optString("name", "").trim();
            if (name.matches("^MeshMaps-Android-v.+\\.apk$")) {
                versionedApk = a;
            } else if ("MeshMaps-Android.apk".equals(name)) {
                fallbackApk = a;
            } else if ("update-manifest.json".equals(name)) {
                manifestAsset = a;
            } else if ("SHA256SUMS.txt".equals(name)) {
                shaSumsAsset = a;
            }
        }

        JSONObject chosenApk = versionedApk != null ? versionedApk : fallbackApk;
        if (chosenApk == null) {
            throw new IOException("Release " + tagName + " has no Android APK asset");
        }

        String apkName = chosenApk.optString("name", "MeshMaps-Android.apk").trim();
        String apkUrl = chosenApk.optString("browser_download_url", "").trim();
        if (!isAllowedInitialGithubUrl(apkUrl)) {
            throw new SecurityException("Untrusted APK download origin blocked: " + apkUrl);
        }
        long apkSize = chosenApk.optLong("size", 0L);
        if (apkSize > 0 && (apkSize < MIN_APK_BYTES || apkSize > MAX_APK_BYTES)) {
            throw new SecurityException("Release APK size outside allowed bounds: " + apkSize);
        }

        String apiDigestSha = normalizeSha256(chosenApk.optString("digest", ""));
        String manifestSha = "";
        String manifestVer = "";
        String manifestVerName = "";
        long manifestVerCode = 0L;

        if (manifestAsset != null) {
            String manUrl = manifestAsset.optString("browser_download_url", "").trim();
            if (!isAllowedInitialGithubUrl(manUrl)) {
                throw new SecurityException("Untrusted update-manifest.json origin blocked");
            }
            String manRaw = readPinnedHttpsText(manUrl, "application/json", MAX_METADATA_BYTES);
            JSONObject man = new JSONObject(manRaw);
            String manAppId = man.optString("appId", "");
            if (!manAppId.isEmpty() && !("com.prymz.meshmaps".equals(manAppId))) {
                throw new SecurityException("Manifest appId mismatch: " + manAppId);
            }
            manifestSha = normalizeSha256(man.optString("sha256", ""));
            manifestVer = man.optString("version", "").trim();
            manifestVerName = cleanVersionStr(man.optString("versionName", ""));
            manifestVerCode = man.optLong("versionCode", 0L);
        }

        String sumsSha = "";
        if (shaSumsAsset != null) {
            String sumsUrl = shaSumsAsset.optString("browser_download_url", "").trim();
            if (!isAllowedInitialGithubUrl(sumsUrl)) {
                throw new SecurityException("Untrusted SHA256SUMS.txt origin blocked");
            }
            String sumsRaw = readPinnedHttpsText(sumsUrl, "text/plain", MAX_METADATA_BYTES);
            sumsSha = extractSha256ForAsset(sumsRaw, apkName);
            if (sumsSha.isEmpty()) {
                sumsSha = extractSha256ForAsset(sumsRaw, "MeshMaps-Android.apk");
            }
        }

        // Dual-source integrity cross-check: if multiple SHA-256 sources exist, all MUST agree!
        String resolvedSha = "";
        for (String cand : new String[] {manifestSha, sumsSha, apiDigestSha}) {
            if (!cand.isEmpty()) {
                if (resolvedSha.isEmpty()) {
                    resolvedSha = cand;
                } else if (!resolvedSha.equals(cand)) {
                    throw new SecurityException("Release SHA-256 metadata mismatch across GitHub assets");
                }
            }
        }
        if (resolvedSha.isEmpty()) {
            throw new SecurityException("Release " + tagName + " lacks cryptographic SHA-256 digest");
        }

        String resolvedVer = !manifestVer.isEmpty() ? manifestVer : tagName;
        if (!ROLLING_TAG.equalsIgnoreCase(resolvedVer) && !resolvedVer.startsWith("v")) {
            resolvedVer = "v" + resolvedVer;
        }
        String resolvedVerName = !manifestVerName.isEmpty()
            ? manifestVerName
            : cleanVersionStr(extractVersionFromApkOrTag(apkName, resolvedVer));
        if (!manifestVer.isEmpty() && !manifestVer.startsWith("v")) {
            resolvedVer = "v" + manifestVer;
        } else if (ROLLING_TAG.equalsIgnoreCase(tagName) && apkName.startsWith("MeshMaps-Android-v") && apkName.endsWith(".apk")) {
            resolvedVer = apkName.substring("MeshMaps-Android-".length(), apkName.length() - 4);
            resolvedVerName = cleanVersionStr(resolvedVer);
        }

        long resolvedVerCode = manifestVerCode > 0L ? manifestVerCode : semverToVersionCode(resolvedVerName);

        return new ReleaseMetadata(
            channel,
            tagName,
            resolvedVer,
            resolvedVerName,
            resolvedVerCode,
            apkName,
            apkUrl,
            resolvedSha,
            apkSize,
            htmlUrl,
            publishedDate,
            body
        );
    }

    private static String extractVersionFromApkOrTag(String apkName, String tagName) {
        if (apkName != null && apkName.startsWith("MeshMaps-Android-v") && apkName.endsWith(".apk")) {
            return apkName.substring("MeshMaps-Android-".length(), apkName.length() - 4);
        }
        return tagName;
    }

    private static long semverToVersionCode(String raw) {
        int[] v = parseSemverTuple(raw);
        if (v[0] == 0 && v[1] == 0 && v[2] == 0) return 0L;
        return ((long) v[0]) * 10000L + ((long) v[1]) * 100L + (long) v[2];
    }

    private static HttpURLConnection openPinnedHttps(String initialUrl, String acceptHeader) throws IOException {
        if (!isAllowedInitialGithubUrl(initialUrl)) {
            throw new SecurityException("Blocked non-GitHub or cleartext URL: " + initialUrl);
        }
        String current = initialUrl.trim();
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            URL url = new URL(current);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                throw new SecurityException("Cleartext HTTP blocked");
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            if (!(conn instanceof HttpsURLConnection)) {
                conn.disconnect();
                throw new SecurityException("Expected HttpsURLConnection");
            }
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(12_000);
            conn.setReadTimeout(30_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", USER_AGENT);
            if (acceptHeader != null && !acceptHeader.isEmpty() && hop == 0) {
                conn.setRequestProperty("Accept", acceptHeader);
            }
            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_MOVED_PERM
                || status == HttpURLConnection.HTTP_MOVED_TEMP
                || status == HttpURLConnection.HTTP_SEE_OTHER
                || status == 307
                || status == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("Redirect missing Location header");
                }
                URL resolved = new URL(url, location.trim());
                String nextUrl = resolved.toString();
                if (!isAllowedRedirectGithubUrl(nextUrl)) {
                    throw new SecurityException("Blocked untrusted redirect host: " + resolved.getHost());
                }
                current = nextUrl;
                continue;
            }
            if (status < 200 || status >= 300) {
                conn.disconnect();
                throw new IOException("GitHub HTTP " + status);
            }
            return conn;
        }
        throw new IOException("Too many redirects while fetching GitHub release asset");
    }

    private static String readPinnedHttpsText(String initialUrl, String acceptHeader, int maxBytes) throws IOException {
        HttpURLConnection conn = openPinnedHttps(initialUrl, acceptHeader);
        try (InputStream in = conn.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    throw new IOException("Metadata response exceeded size limit (" + maxBytes + " bytes)");
                }
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            conn.disconnect();
        }
    }

    private static String downloadVerifiedPartFile(String downloadUrl, File partFile, long expectedSizeHint)
        throws Exception {
        HttpURLConnection conn = openPinnedHttps(downloadUrl, "application/octet-stream");
        try {
            long contentLen = conn.getContentLengthLong();
            long totalHint = contentLen > 0 ? contentLen : expectedSizeHint;
            if (contentLen > MAX_APK_BYTES) {
                throw new SecurityException("Remote APK Content-Length exceeds 120 MiB cap");
            }
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            long totalRead = 0L;
            long lastUiUpdateMs = 0L;
            try (InputStream in = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(partFile, false)) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) != -1) {
                    totalRead += n;
                    if (totalRead > MAX_APK_BYTES) {
                        throw new SecurityException("Downloaded APK exceeded 120 MiB safety limit");
                    }
                    md.update(buf, 0, n);
                    fos.write(buf, 0, n);

                    long now = System.currentTimeMillis();
                    if (now - lastUiUpdateMs >= 300L) {
                        lastUiUpdateMs = now;
                        int pct = 25;
                        if (totalHint > 0L) {
                            pct = 16 + (int) Math.min(72L, (totalRead * 72L) / totalHint);
                        }
                        double mb = totalRead / (1024.0 * 1024.0);
                        setProgress(
                            "running",
                            2,
                            3,
                            pct,
                            String.format(Locale.US, "Downloading APK (%.1f MiB)...", mb)
                        );
                    }
                }
                fos.getFD().sync();
            }
            if (totalRead < MIN_APK_BYTES) {
                throw new SecurityException("Downloaded APK too small (" + totalRead + " bytes)");
            }
            return bytesToHex(md.digest());
        } finally {
            conn.disconnect();
        }
    }

    private static String computeFileSha256(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (FileInputStream fis = new FileInputStream(f)) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = fis.read(buf)) != -1) {
                md.update(buf, 0, n);
            }
        }
        return bytesToHex(md.digest());
    }

    private static void verifyZipAndManifestEntry(File apkFile) throws IOException {
        try (FileInputStream fis = new FileInputStream(apkFile)) {
            byte[] hdr = new byte[4];
            if (fis.read(hdr) != 4 || hdr[0] != 'P' || hdr[1] != 'K' || hdr[2] != 0x03 || hdr[3] != 0x04) {
                throw new SecurityException("Downloaded file is not a valid APK/ZIP archive");
            }
        }
        try (ZipFile zf = new ZipFile(apkFile)) {
            ZipEntry manifest = zf.getEntry("AndroidManifest.xml");
            if (manifest == null) {
                throw new SecurityException("Downloaded APK is missing AndroidManifest.xml");
            }
        }
    }

    @SuppressWarnings("deprecation")
    private static void verifyArchivePackageAndSigningCert(Context ctx, File apkFile) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        String expectedPkg = ctx.getPackageName();
        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? (PackageManager.GET_SIGNING_CERTIFICATES | PackageManager.GET_SIGNATURES)
            : PackageManager.GET_SIGNATURES;

        PackageInfo archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), flags);
        if (archiveInfo == null) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
            throw new SecurityException("Android PackageManager rejected downloaded APK archive");
        }
        if (!expectedPkg.equals(archiveInfo.packageName)) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
            throw new SecurityException("APK packageName mismatch: " + archiveInfo.packageName);
        }

        InstalledAppInfo installed = getInstalledAppInfo(ctx);
        long archiveVerCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? archiveInfo.getLongVersionCode()
            : (long) archiveInfo.versionCode;
        if (!isArchiveUpgradeAllowed(installed.versionCode, archiveVerCode)) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
            throw new SecurityException(
                "Blocked APK downgrade (" + archiveVerCode + " < " + installed.versionCode + ")"
            );
        }

        PackageInfo installedSigned = pm.getPackageInfo(expectedPkg, flags);
        Set<String> installedCertDigests = extractCertSha256Set(installedSigned);
        Set<String> archiveCertDigests = extractCertSha256Set(archiveInfo);

        if (installedCertDigests.isEmpty() || archiveCertDigests.isEmpty()) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
            throw new SecurityException("Missing signing certificate in APK or installed app");
        }
        if (Collections.disjoint(installedCertDigests, archiveCertDigests)) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
            if (isDebugSigned(installedSigned)) {
                throw new SecurityException(
                    "Signing key mismatch: installed app uses a local Debug certificate while GitHub Releases " +
                    "are production-signed. Uninstall the debug APK once to switch to official GitHub releases."
                );
            }
            throw new SecurityException(
                "Blocked APK update: signing certificate does not match the installed MeshMaps release key."
            );
        }
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractCertSha256Set(PackageInfo pi) throws Exception {
        Set<String> digests = new HashSet<>();
        if (pi == null) return digests;
        MessageDigest md = MessageDigest.getInstance("SHA-256");

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && pi.signingInfo != null) {
            SigningInfo si = pi.signingInfo;
            Signature[] contents = si.getApkContentsSigners();
            if (contents != null) {
                for (Signature sig : contents) {
                    if (sig != null) {
                        md.reset();
                        digests.add(bytesToHex(md.digest(sig.toByteArray())));
                    }
                }
            }
            Signature[] history = si.getSigningCertificateHistory();
            if (digests.isEmpty() && history != null) {
                for (Signature sig : history) {
                    if (sig != null) {
                        md.reset();
                        digests.add(bytesToHex(md.digest(sig.toByteArray())));
                    }
                }
            }
        }
        if (digests.isEmpty() && pi.signatures != null) {
            for (Signature sig : pi.signatures) {
                if (sig != null) {
                    md.reset();
                    digests.add(bytesToHex(md.digest(sig.toByteArray())));
                }
            }
        }
        return digests;
    }

    @SuppressWarnings("deprecation")
    private static boolean isDebugSigned(PackageInfo pi) {
        try {
            Signature[] sigs = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && pi.signingInfo != null) {
                sigs = pi.signingInfo.getApkContentsSigners();
            }
            if ((sigs == null || sigs.length == 0) && pi != null) {
                sigs = pi.signatures;
            }
            if (sigs == null) return false;
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            for (Signature s : sigs) {
                if (s == null) continue;
                X509Certificate cert = (X509Certificate) cf.generateCertificate(
                    new ByteArrayInputStream(s.toByteArray())
                );
                String subj = cert.getSubjectX500Principal().getName();
                if (subj != null && subj.contains("CN=Android Debug")) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static void launchInstallerOrRequestPermission(Context ctx, File apkFile, String sha256)
        throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ctx.getPackageManager().canRequestPackageInstalls()) {
            ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(PREF_PENDING_PATH, apkFile.getCanonicalPath())
                .putString(PREF_PENDING_SHA256, sha256)
                .putLong(PREF_PENDING_TS, System.currentTimeMillis())
                .apply();

            setProgress(
                "awaiting_permission",
                3,
                3,
                95,
                "Verified SHA-256 & signing key — enable 'Allow from this source' in Android Settings to install."
            );
            Intent permIntent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + ctx.getPackageName())
            );
            permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(permIntent);
            return;
        }
        launchInstallerIntent(ctx, apkFile, sha256);
    }

    private static void launchInstallerIntent(Context ctx, File apkFile, String sha256) {
        Uri apkUri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apkFile);
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(installIntent);

        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(PREF_PENDING_PATH)
            .remove(PREF_PENDING_SHA256)
            .remove(PREF_PENDING_TS)
            .putString(PREF_LAST_INSTALLED_SHA, sha256)
            .apply();

        setProgress(
            "installer_launched",
            3,
            3,
            100,
            "Verified SHA-256 & signing key — complete install in the Android prompt."
        );
    }

    private static final class InstalledAppInfo {
        final String versionName;
        final long versionCode;

        InstalledAppInfo(String versionName, long versionCode) {
            this.versionName = versionName;
            this.versionCode = versionCode;
        }
    }

    @SuppressWarnings("deprecation")
    private static InstalledAppInfo getInstalledAppInfo(Context ctx) {
        if (ctx == null) return new InstalledAppInfo("3.9.4", 30904L);
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            String vName = pi.versionName != null ? pi.versionName : "3.9.4";
            long vCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? pi.getLongVersionCode() : (long) pi.versionCode;
            return new InstalledAppInfo(vName, vCode);
        } catch (Exception e) {
            return new InstalledAppInfo("3.9.4", 30904L);
        }
    }

    private static String formatVersionLabel(String rawVersionName) {
        String c = cleanVersionStr(rawVersionName);
        return c.isEmpty() ? "v3.9.4" : "v" + c;
    }

    private static JSObject buildOfflineResponse(String currentVersionLabel, long currentVersionCode, String reason) {
        JSObject out = new JSObject();
        out.put("ok", true);
        out.put("isMobileApk", true);
        out.put("offline", true);
        out.put("currentVersion", currentVersionLabel);
        out.put("currentVersionCode", currentVersionCode);
        out.put("latestVersion", currentVersionLabel);
        out.put("updateAvailable", false);
        out.put("canAutoUpdate", true);
        if (reason != null && !reason.isEmpty()) {
            out.put("statusNote", reason);
        }
        return out;
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >>> 4) & 0x0F, 16));
            sb.append(Character.forDigit(b & 0x0F, 16));
        }
        return sb.toString();
    }
}
