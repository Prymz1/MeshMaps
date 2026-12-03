package com.prymz.meshmaps;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Base64;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Localhost-only (127.0.0.1:8450) HTTP/1.1 SPA + Meshtastic Protobuf Bridge.
 * Serves official @meshtastic/web v2.8.1 100% offline from Android assets/meshweb/
 * and bridges /api/v1/fromradio, /api/v1/toradio, /api/v1/session, and /api/v1/chats.
 * Uses strictly static constant HTTP headers (CWE-113 safe).
 */
public class MeshMapsLocalWebServer {
    public interface ToRadioCallback {
        void onToRadio(long reqId, String cid, boolean hasOpfs, byte[] rawProto);
    }

    private static final String TAG = "MeshWeb8450";
    private static final int PORT = 8450;
    private static final int TCP_BRIDGE_PORT = 4403;
    private static final byte[] EMPTY_BYTES = new byte[0];
    // Pre-encoded FromRadio { id: 999, queueStatus: { res: 0, free: 16, maxlen: 16 } }
    private static final byte[] KEEPALIVE_QUEUESTATUS = new byte[] {
        0x08, (byte) 0xE7, 0x07, 0x5A, 0x06, 0x08, 0x00, 0x10, 0x10, 0x18, 0x10
    };

    private static volatile MeshMapsLocalWebServer sharedInstance;

    private static final class ClientTask implements Runnable {
        final Socket client;
        final Runnable action;

        ClientTask(Socket client, Runnable action) {
            this.client = client;
            this.action = action;
        }

        @Override
        public void run() {
            action.run();
        }

        void closeQuietly() {
            try {
                client.close();
            } catch (Exception ignored) {}
        }
    }

    private final Context appContext;
    private volatile ToRadioCallback toRadioCallback;
    private final ExecutorService httpPool = new ThreadPoolExecutor(
        4,
        12,
        30L,
        TimeUnit.SECONDS,
        new LinkedBlockingQueue<>(256),
        (r, executor) -> {
            Runnable dropped = executor.getQueue().poll();
            if (dropped instanceof ClientTask) {
                ((ClientTask) dropped).closeQuietly();
            }
            if (!executor.isShutdown() && !executor.getQueue().offer(r)) {
                if (r instanceof ClientTask) {
                    ((ClientTask) r).closeQuietly();
                }
            }
        }
    );
    private final ConcurrentHashMap<String, byte[]> staticAssetCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, ConcurrentLinkedQueue<byte[]>> clientQueues = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, OutputStream> tcpBridgeStreams = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Socket> tcpBridgeSockets = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> lastRxMillis = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> lastPollMillis = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Long, CountDownLatch> pendingAcks = new ConcurrentHashMap<>();
    private final AtomicLong reqCounter = new AtomicLong(1);
    private final AtomicLong tcpClientCounter = new AtomicLong(1);
    private final String authToken;
    private final byte[] authTokenBytes;
    private final boolean isDebuggable;

    private volatile ServerSocket serverSocket;
    private volatile ServerSocket tcpBridgeServerSocket;
    private volatile boolean running = false;
    private volatile boolean startingHttp = false;
    private volatile boolean startingTcp = false;
    private volatile boolean tcpRelayEnabled = false;
    private volatile byte[] latestSessionBytes = "{\"ok\":true,\"connected\":false,\"has_cached_radio\":false,\"switch_epoch\":1}".getBytes(StandardCharsets.UTF_8);
    private volatile byte[] latestChatsBytes = "{\"ok\":true,\"chats\":[]}".getBytes(StandardCharsets.UTF_8);

    public MeshMapsLocalWebServer(Context context, ToRadioCallback callback) {
        this.appContext = context.getApplicationContext();
        this.toRadioCallback = callback;
        this.isDebuggable = (this.appContext.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        byte[] rnd = new byte[16];
        new SecureRandom().nextBytes(rnd);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : rnd) {
            sb.append(String.format(Locale.US, "%02x", b & 0xFF));
        }
        this.authToken = sb.toString();
        this.authTokenBytes = this.authToken.getBytes(StandardCharsets.US_ASCII);
    }

    public static synchronized MeshMapsLocalWebServer getOrStart(Context context, ToRadioCallback callback) {
        if (sharedInstance == null) {
            sharedInstance = new MeshMapsLocalWebServer(context, callback);
        } else {
            sharedInstance.toRadioCallback = callback;
        }
        sharedInstance.ensureRunning();
        return sharedInstance;
    }

    public void detachCallback(ToRadioCallback expected) {
        if (this.toRadioCallback == expected) {
            this.toRadioCallback = null;
        }
    }

    public synchronized void ensureRunning() {
        if (running && (startingHttp || (serverSocket != null && !serverSocket.isClosed()))) {
            return;
        }
        running = false;
        start();
    }

    public String getAuthToken() {
        return authToken;
    }

    public boolean isTcpRelayEnabled() {
        return tcpRelayEnabled && (startingTcp || (tcpBridgeServerSocket != null && !tcpBridgeServerSocket.isClosed()));
    }

    public synchronized void setTcpRelayEnabled(boolean enabled) {
        this.tcpRelayEnabled = enabled;
        if (enabled) {
            if (running && !startingTcp && (tcpBridgeServerSocket == null || tcpBridgeServerSocket.isClosed())) {
                startTcpRelayThread();
            }
        } else {
            startingTcp = false;
            stopTcpRelayInternal();
        }
    }

    private void startTcpRelayThread() {
        startingTcp = true;
        Thread tcpAcceptThread = new Thread(() -> {
            try {
                ServerSocket tcpSrv = new ServerSocket();
                tcpSrv.setReuseAddress(true);
                tcpSrv.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), TCP_BRIDGE_PORT), 8);
                tcpBridgeServerSocket = tcpSrv;
                startingTcp = false;
                if (isDebuggable) {
                    Log.i(TAG, "Bound opt-in TCP Meshtastic App stream relay on 127.0.0.1:" + TCP_BRIDGE_PORT);
                }
                while (running && tcpRelayEnabled && !tcpSrv.isClosed()) {
                    try {
                        final Socket tcpClient = tcpSrv.accept();
                        if (tcpBridgeSockets.size() >= 4) {
                            try { tcpClient.close(); } catch (Exception ignored) {}
                            continue;
                        }
                        tcpClient.setTcpNoDelay(true);
                        tcpClient.setKeepAlive(true);
                        tcpClient.setSoTimeout(300000);
                        Thread tWorker = new Thread(() -> handleTcpStreamClient(tcpClient), "MeshTcp4403-Client");
                        tWorker.setDaemon(true);
                        tWorker.start();
                    } catch (IOException acceptErr) {
                        if (!running || !tcpRelayEnabled) break;
                    }
                }
            } catch (Exception err) {
                startingTcp = false;
                if (isDebuggable) {
                    Log.w(TAG, "TCP 4403 stream relay unavailable: " + err.getMessage());
                }
            }
        }, "MeshTcp4403-Accept");
        tcpAcceptThread.setDaemon(true);
        tcpAcceptThread.start();
    }

    private void stopTcpRelayInternal() {
        try {
            if (tcpBridgeServerSocket != null) tcpBridgeServerSocket.close();
        } catch (Exception ignored) {}
        tcpBridgeServerSocket = null;
        tcpBridgeStreams.clear();
        for (Socket s : tcpBridgeSockets.values()) {
            try {
                s.close();
            } catch (Exception ignored) {}
        }
        tcpBridgeSockets.clear();
    }

    public synchronized void start() {
        if (running) return;
        running = true;
        startingHttp = true;
        Thread httpAcceptThread = new Thread(() -> {
            try {
                ServerSocket srv = null;
                IOException lastBindErr = null;
                for (int attempt = 0; attempt < 5; attempt++) {
                    try {
                        ServerSocket candidate = new ServerSocket();
                        candidate.setReuseAddress(true);
                        candidate.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT), 64);
                        srv = candidate;
                        break;
                    } catch (IOException bindErr) {
                        lastBindErr = bindErr;
                        try {
                            Thread.sleep(60L);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                }
                if (srv == null) {
                    throw (lastBindErr != null ? lastBindErr : new IOException("Unable to bind 127.0.0.1:" + PORT));
                }
                serverSocket = srv;
                startingHttp = false;
                if (isDebuggable) {
                    Log.i(TAG, "Bound HTTP Meshtastic Web bridge on 127.0.0.1:" + PORT);
                }
                while (running && !srv.isClosed()) {
                    try {
                        final Socket client = srv.accept();
                        client.setTcpNoDelay(true);
                        client.setSoTimeout(10000);
                        httpPool.execute(new ClientTask(client, () -> handleClient(client)));
                    } catch (IOException acceptErr) {
                        if (!running) break;
                    }
                }
            } catch (Exception err) {
                startingHttp = false;
                Log.w(TAG, "HTTP 8450 server stopped: " + err.getMessage());
                running = false;
            }
        }, "MeshWeb8450-Accept");
        httpAcceptThread.setDaemon(true);
        httpAcceptThread.start();

        if (tcpRelayEnabled) {
            startTcpRelayThread();
        }
    }

    public synchronized void stop() {
        running = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {}
        serverSocket = null;
        stopTcpRelayInternal();
    }

    public void updateSessionAndChats(String sessionJson, String chatsJson) {
        if (sessionJson != null && !sessionJson.isEmpty()) {
            latestSessionBytes = sessionJson.getBytes(StandardCharsets.UTF_8);
        }
        if (chatsJson != null && !chatsJson.isEmpty()) {
            latestChatsBytes = chatsJson.getBytes(StandardCharsets.UTF_8);
        }
    }

    public void resetAllClients() {
        clientQueues.clear();
        lastRxMillis.clear();
        lastPollMillis.clear();
    }

    private void pruneStaleHttpClients(long nowMs) {
        if (clientQueues.size() <= 3) return;
        for (String cid : clientQueues.keySet()) {
            if (tcpBridgeStreams.containsKey(cid)) continue;
            Long seen = lastPollMillis.get(cid);
            if (seen == null || (nowMs - seen) > 120000L) {
                clientQueues.remove(cid);
                lastRxMillis.remove(cid);
                lastPollMillis.remove(cid);
            }
        }
    }

    public void pushFrames(String cid, boolean replaceQueue, List<String> framesBase64) {
        if (cid != null && !cid.isEmpty()) {
            enqueueForCid(sanitizeCid(cid), replaceQueue, framesBase64);
        } else {
            for (String k : clientQueues.keySet()) {
                if (!tcpBridgeStreams.containsKey(k)) {
                    enqueueForCid(k, replaceQueue, framesBase64);
                }
            }
            for (String tcpKey : tcpBridgeStreams.keySet()) {
                enqueueForCid(tcpKey, false, framesBase64);
            }
        }
    }

    public void ackToRadio(long reqId, String cid, boolean replaceQueue, List<String> framesBase64) {
        if (cid != null && !cid.isEmpty() && (replaceQueue || (framesBase64 != null && !framesBase64.isEmpty()))) {
            enqueueForCid(sanitizeCid(cid), replaceQueue, framesBase64);
        }
        CountDownLatch latch = pendingAcks.remove(reqId);
        if (latch != null) {
            latch.countDown();
        }
    }

    private void enqueueForCid(String safeCid, boolean replaceQueue, List<String> framesBase64) {
        OutputStream tcpOut = tcpBridgeStreams.get(safeCid);
        if (tcpOut != null) {
            if (framesBase64 != null) {
                for (String b64 : framesBase64) {
                    if (b64 == null || b64.isEmpty()) continue;
                    try {
                        byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                        if (raw != null && raw.length > 0 && raw.length <= 512) {
                            byte[] framed = new byte[4 + raw.length];
                            framed[0] = (byte) 0x94;
                            framed[1] = (byte) 0xC3;
                            framed[2] = (byte) ((raw.length >>> 8) & 0xFF);
                            framed[3] = (byte) (raw.length & 0xFF);
                            System.arraycopy(raw, 0, framed, 4, raw.length);
                            synchronized (tcpOut) {
                                tcpOut.write(framed);
                                tcpOut.flush();
                            }
                        }
                    } catch (Exception streamErr) {
                        tcpBridgeStreams.remove(safeCid);
                        break;
                    }
                }
            }
            return;
        }
        ConcurrentLinkedQueue<byte[]> q = clientQueues.computeIfAbsent(safeCid, (k) -> new ConcurrentLinkedQueue<>());
        if (replaceQueue) {
            q.clear();
        }
        if (framesBase64 != null) {
            for (String b64 : framesBase64) {
                if (b64 == null || b64.isEmpty()) continue;
                try {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    if (raw != null && raw.length > 0) {
                        if (!replaceQueue) {
                            while (q.size() >= 340) {
                                q.poll();
                            }
                        }
                        if (q.size() < 600) {
                            q.offer(raw);
                        }
                    }
                } catch (Exception ignored) {}
            }
        }
    }

    private void handleTcpStreamClient(Socket sock) {
        final String tcpCid = "tcp4403_" + tcpClientCounter.incrementAndGet();
        tcpBridgeSockets.put(tcpCid, sock);
        if (isDebuggable) {
            Log.i(TAG, "TCP 4403 app client connected: " + tcpCid);
        }
        try (
            InputStream in = new BufferedInputStream(sock.getInputStream(), 4096);
            OutputStream out = sock.getOutputStream()
        ) {
            tcpBridgeStreams.put(tcpCid, out);
            ByteArrayOutputStream frameBuf = new ByteArrayOutputStream();
            int state = 0; // 0=wait 0x94, 1=wait 0xC3, 2=msb, 3=lsb, 4=payload
            int msb = 0;
            int expectedLen = 0;
            boolean verifiedMagic = false;
            int wakeupCount = 0;
            byte[] chunk = new byte[1024];
            int n;
            outer:
            while (running && tcpRelayEnabled && !sock.isClosed() && (n = in.read(chunk)) != -1) {
                for (int i = 0; i < n; i++) {
                    int b = chunk[i] & 0xFF;
                    if (!verifiedMagic) {
                        // Block browser cross-origin no-cors HTTP POST/GET smuggling:
                        // First non-wakeup byte on a raw Meshtastic TCP stream MUST be 0x94 followed immediately by 0xC3!
                        if (state == 0) {
                            if (b == 0x00 && wakeupCount < 64) {
                                wakeupCount++;
                                continue;
                            }
                            if (b == 0x94) {
                                state = 1;
                            } else {
                                break outer;
                            }
                        } else if (state == 1) {
                            if (b == 0xC3) {
                                verifiedMagic = true;
                                state = 2;
                            } else {
                                break outer;
                            }
                        }
                        continue;
                    }
                    if (state == 0) {
                        if (b == 0x94) state = 1;
                    } else if (state == 1) {
                        if (b == 0xC3) state = 2;
                        else state = (b == 0x94) ? 1 : 0;
                    } else if (state == 2) {
                        msb = b;
                        state = 3;
                    } else if (state == 3) {
                        expectedLen = (msb << 8) | b;
                        frameBuf.reset();
                        if (expectedLen <= 0 || expectedLen > 512) {
                            state = 0;
                        } else {
                            state = 4;
                        }
                    } else if (state == 4) {
                        frameBuf.write(b);
                        if (frameBuf.size() >= expectedLen) {
                            byte[] proto = frameBuf.toByteArray();
                            state = 0;
                            if (proto.length > 0 && toRadioCallback != null) {
                                long reqId = reqCounter.incrementAndGet();
                                toRadioCallback.onToRadio(reqId, tcpCid, false, proto);
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            tcpBridgeStreams.remove(tcpCid);
            tcpBridgeSockets.remove(tcpCid);
            try {
                sock.close();
            } catch (Exception ignored) {}
            if (isDebuggable) {
                Log.i(TAG, "TCP 4403 app client disconnected: " + tcpCid);
            }
        }
    }

    private boolean isAuthorizedApiCall(String query, String headerToken) {
        String candidate = (headerToken != null && !headerToken.isEmpty())
            ? headerToken.trim()
            : extractQueryParam(query, "t");
        if (candidate == null || candidate.length() != authTokenBytes.length) return false;
        return MessageDigest.isEqual(authTokenBytes, candidate.getBytes(StandardCharsets.US_ASCII));
    }

    private String sanitizeCid(String raw) {
        if (raw == null || raw.isEmpty()) return "default";
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), 64));
        for (int i = 0; i < raw.length() && sb.length() < 64; i++) {
            char c = raw.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
                sb.append(c);
            }
        }
        return sb.length() > 0 ? sb.toString() : "default";
    }

    private void handleClient(Socket sock) {
        try (
            InputStream rawIn = new BufferedInputStream(sock.getInputStream(), 8192);
            OutputStream out = sock.getOutputStream()
        ) {
            String reqLine = readAsciiLine(rawIn);
            if (reqLine == null || reqLine.isEmpty()) return;

            String[] parts = reqLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.US);
            String fullTarget = parts[1];

            int contentLength = 0;
            String reqTokenHeader = "";
            int hdrCount = 0;
            while (hdrCount < 64) {
                String hdr = readAsciiLine(rawIn);
                if (hdr == null || hdr.isEmpty()) break;
                hdrCount++;
                int colon = hdr.indexOf(':');
                if (colon > 0) {
                    String hName = hdr.substring(0, colon).trim().toLowerCase(Locale.US);
                    String hVal = hdr.substring(colon + 1).trim();
                    if ("content-length".equals(hName)) {
                        try {
                            contentLength = Integer.parseInt(hVal);
                        } catch (NumberFormatException ignored) {
                            contentLength = -1;
                        }
                    } else if ("x-meshmaps-token".equals(hName)) {
                        reqTokenHeader = hVal;
                    }
                }
            }
            if (hdrCount >= 64) {
                writeStaticResponse(out, "400 Bad Request", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                return;
            }
            if (contentLength < 0 || contentLength > 262144) {
                writeStaticResponse(out, "413 Payload Too Large", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                return;
            }

            byte[] reqBody = EMPTY_BYTES;
            if (contentLength > 0) {
                reqBody = new byte[contentLength];
                int off = 0;
                while (off < contentLength) {
                    int r = rawIn.read(reqBody, off, contentLength - off);
                    if (r < 0) break;
                    off += r;
                }
            }

            String path = fullTarget;
            String query = "";
            int qIdx = fullTarget.indexOf('?');
            if (qIdx >= 0) {
                path = fullTarget.substring(0, qIdx);
                query = fullTarget.substring(qIdx + 1);
            }

            if ("OPTIONS".equals(method)) {
                writeStaticResponse(out, "200 OK", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                return;
            }

            if ("/json/report".equals(path)) {
                byte[] okJson = "{\"status\":\"ok\",\"data\":{\"wifi\":{\"rssi\":-45}}}".getBytes(StandardCharsets.UTF_8);
                writeStaticResponse(out, "200 OK", "application/json; charset=utf-8", okJson, true);
                return;
            }

            if ("/hotspot-detect.html".equals(path)) {
                byte[] okHtml = "<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>".getBytes(StandardCharsets.UTF_8);
                writeStaticResponse(out, "200 OK", "text/html; charset=utf-8", okHtml, true);
                return;
            }

            if (path.startsWith("/api/")) {
                if (!isAuthorizedApiCall(query, reqTokenHeader)) {
                    writeStaticResponse(out, "403 Forbidden", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                    return;
                }
            }

            if ("/api/v1/session".equals(path) || "/api/active-session".equals(path)) {
                writeStaticResponse(out, "200 OK", "application/json; charset=utf-8", latestSessionBytes, true);
                return;
            }

            if ("/api/v1/chats".equals(path)) {
                writeStaticResponse(out, "200 OK", "application/json; charset=utf-8", latestChatsBytes, true);
                return;
            }

            if ("/api/v1/diag".equals(path)) {
                if (isDebuggable) {
                    Log.i(TAG, "DIAG: " + query);
                }
                writeStaticResponse(out, "200 OK", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                return;
            }

            if ("/api/v1/toradio".equals(path) && ("PUT".equals(method) || "POST".equals(method))) {
                String cid = extractQueryParam(query, "cid");
                boolean hasOpfs = "1".equals(extractQueryParam(query, "opfs"));
                String safeCid = sanitizeCid(cid);
                long nowMs = System.currentTimeMillis();
                lastPollMillis.put(safeCid, nowMs);
                pruneStaleHttpClients(nowMs);
                if (isDebuggable) {
                    Log.i(TAG, "PUT /api/v1/toradio cid=" + safeCid + " len=" + reqBody.length);
                }
                clientQueues.computeIfAbsent(safeCid, (k) -> new ConcurrentLinkedQueue<>());

                if (reqBody.length > 0 && toRadioCallback != null) {
                    long reqId = reqCounter.incrementAndGet();
                    CountDownLatch latch = new CountDownLatch(1);
                    pendingAcks.put(reqId, latch);
                    try {
                        toRadioCallback.onToRadio(reqId, safeCid, hasOpfs, reqBody);
                        latch.await(1800, TimeUnit.MILLISECONDS);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    } finally {
                        pendingAcks.remove(reqId);
                    }
                }
                writeStaticResponse(out, "200 OK", "application/x-protobuf", EMPTY_BYTES, true);
                return;
            }

            if ("/api/v1/fromradio".equals(path) && "GET".equals(method)) {
                String safeCid = sanitizeCid(extractQueryParam(query, "cid"));
                boolean wantAll = "true".equalsIgnoreCase(extractQueryParam(query, "all")) || "1".equals(extractQueryParam(query, "all"));
                long now = System.currentTimeMillis();
                lastPollMillis.put(safeCid, now);
                pruneStaleHttpClients(now);
                ConcurrentLinkedQueue<byte[]> q = clientQueues.computeIfAbsent(safeCid, (k) -> new ConcurrentLinkedQueue<>());
                byte[] pkt;
                if (wantAll && !q.isEmpty()) {
                    ByteArrayOutputStream batch = new ByteArrayOutputStream(2048);
                    int count = 0;
                    byte[] next;
                    while (count < 12 && (next = q.poll()) != null) {
                        batch.write(next, 0, next.length);
                        count++;
                        if (batch.size() >= 4096) break;
                    }
                    pkt = batch.toByteArray();
                    lastRxMillis.put(safeCid, now);
                } else {
                    pkt = q.poll();
                    if (pkt != null) {
                        lastRxMillis.put(safeCid, now);
                    } else {
                        Long prev = lastRxMillis.get(safeCid);
                        if (prev != null && (now - prev) >= 25000L) {
                            lastRxMillis.put(safeCid, now);
                            pkt = KEEPALIVE_QUEUESTATUS;
                        } else {
                            pkt = EMPTY_BYTES;
                        }
                    }
                }
                writeStaticResponse(out, "200 OK", "application/x-protobuf", pkt, true);
                return;
            }

            // Serve static SPA assets from Android assets/meshweb/
            serveStaticAsset(out, path, "HEAD".equals(method));
        } catch (Exception ignored) {
        } finally {
            try {
                sock.close();
            } catch (Exception ignored) {}
        }
    }

    private void serveStaticAsset(OutputStream out, String rawPath, boolean headOnly) throws IOException {
        String clean = rawPath == null ? "" : rawPath.trim();
        while (clean.startsWith("/")) {
            clean = clean.substring(1);
        }
        if (clean.isEmpty()) {
            clean = "index.html";
        }
        // Reject percent-encoded traversal, backslashes, control chars, or dot-dot segments strictly
        if (clean.contains("..") || clean.contains("\\") || clean.contains("%") || clean.indexOf('\0') >= 0) {
            writeStaticResponse(out, "404 Not Found", "text/plain; charset=utf-8", EMPTY_BYTES, true);
            return;
        }
        for (int i = 0; i < clean.length(); i++) {
            char c = clean.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                || c == '/' || c == '.' || c == '-' || c == '_';
            if (!ok) {
                writeStaticResponse(out, "404 Not Found", "text/plain; charset=utf-8", EMPTY_BYTES, true);
                return;
            }
        }

        AssetManager am = appContext.getAssets();
        boolean isDynamicEntry = clean.endsWith(".html") || clean.endsWith("meshmaps-autoconnect.js") || clean.endsWith("sw.js");
        byte[] data = (!isDynamicEntry) ? staticAssetCache.get(clean) : null;
        if (data == null) {
            data = readAssetOrNull(am, "meshweb/" + clean);
            if (data != null && !isDynamicEntry && staticAssetCache.size() < 96) {
                staticAssetCache.put(clean, data);
            }
        }
        String resolvedName = clean;

        if (data == null && !clean.contains(".")) {
            // TanStack Router SPA fallback (/messages/broadcast/0, /settings, /nodes, etc.)
            data = readAssetOrNull(am, "meshweb/index.html");
            resolvedName = "index.html";
        }

        if (data == null) {
            writeStaticResponse(out, "404 Not Found", "text/plain; charset=utf-8", EMPTY_BYTES, true);
            return;
        }

        boolean noStore = resolvedName.endsWith(".html") || resolvedName.endsWith("meshmaps-autoconnect.js") || resolvedName.endsWith("sw.js");
        writeStaticResponse(out, "200 OK", staticMimeForPath(resolvedName), data, noStore, headOnly);
    }

    private byte[] readAssetOrNull(AssetManager am, String assetPath) {
        try (InputStream is = am.open(assetPath)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        } catch (IOException notFound) {
            return null;
        }
    }

    /** Strictly static constant MIME strings — zero user input reflected (Guardrail #1). */
    private String staticMimeForPath(String name) {
        String low = name.toLowerCase(Locale.US);
        if (low.endsWith(".html") || low.endsWith(".htm")) return "text/html; charset=utf-8";
        if (low.endsWith(".js") || low.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (low.endsWith(".css")) return "text/css; charset=utf-8";
        if (low.endsWith(".json") || low.endsWith(".webmanifest")) return "application/json; charset=utf-8";
        if (low.endsWith(".svg")) return "image/svg+xml";
        if (low.endsWith(".png")) return "image/png";
        if (low.endsWith(".ico")) return "image/x-icon";
        if (low.endsWith(".webp")) return "image/webp";
        if (low.endsWith(".woff2")) return "font/woff2";
        if (low.endsWith(".woff")) return "font/woff";
        if (low.endsWith(".ttf")) return "font/ttf";
        if (low.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    private void writeStaticResponse(
        OutputStream out,
        String status,
        String staticContentType,
        byte[] body,
        boolean noStore
    ) throws IOException {
        writeStaticResponse(out, status, staticContentType, body, noStore, false);
    }

    private void writeStaticResponse(
        OutputStream out,
        String status,
        String staticContentType,
        byte[] body,
        boolean noStore,
        boolean headOnly
    ) throws IOException {
        byte[] safeBody = body != null ? body : EMPTY_BYTES;
        String cacheHdr = noStore
            ? "Cache-Control: no-store, no-cache, must-revalidate, max-age=0\r\n"
            : "Cache-Control: public, max-age=3600\r\n";
        String hdrs =
            "HTTP/1.1 " + status + "\r\n" +
            "Content-Type: " + staticContentType + "\r\n" +
            "Content-Length: " + safeBody.length + "\r\n" +
            "X-Content-Type-Options: nosniff\r\n" +
            "Access-Control-Allow-Origin: http://127.0.0.1:8450\r\n" +
            "Access-Control-Allow-Methods: GET, PUT, POST, OPTIONS\r\n" +
            "Access-Control-Allow-Headers: Content-Type, Accept, X-Requested-With, X-MeshMaps-Token\r\n" +
            cacheHdr +
            "Connection: close\r\n\r\n";
        out.write(hdrs.getBytes(StandardCharsets.US_ASCII));
        if (!headOnly && safeBody.length > 0) {
            out.write(safeBody);
        }
        out.flush();
    }

    private String extractQueryParam(String query, String key) {
        if (query == null || query.isEmpty()) return "";
        String prefix = key + "=";
        int start = 0;
        while (start < query.length()) {
            int amp = query.indexOf('&', start);
            String pair = amp >= 0 ? query.substring(start, amp) : query.substring(start);
            if (pair.startsWith(prefix)) {
                return pair.substring(prefix.length());
            }
            if (amp < 0) break;
            start = amp + 1;
        }
        return "";
    }

    private String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(128);
        int b;
        boolean gotAny = false;
        while ((b = in.read()) != -1) {
            gotAny = true;
            if (b == '\n') break;
            if (b != '\r') {
                if (bos.size() >= 4096) {
                    throw new IOException("HTTP line exceeds 4096-byte limit");
                }
                bos.write(b);
            }
        }
        if (!gotAny && bos.size() == 0) return null;
        return bos.toString("US-ASCII");
    }
}
