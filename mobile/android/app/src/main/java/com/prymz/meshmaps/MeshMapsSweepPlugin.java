package com.prymz.meshmaps;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

@CapacitorPlugin(
    name = "MeshMapsSweep",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class MeshMapsSweepPlugin extends Plugin {
    private final ExecutorService ioPool = new ThreadPoolExecutor(
        1,
        4,
        30L,
        TimeUnit.SECONDS,
        new LinkedBlockingQueue<>(64),
        new ThreadPoolExecutor.DiscardPolicy()
    );
    private final ExecutorService tcpWritePool = new ThreadPoolExecutor(
        1,
        1,
        30L,
        TimeUnit.SECONDS,
        new LinkedBlockingQueue<>(128),
        new ThreadPoolExecutor.DiscardOldestPolicy()
    );
    private final AtomicReference<Socket> tcpSocketRef = new AtomicReference<>(null);
    private volatile OutputStream tcpOut;
    private volatile MeshMapsTcpRelayServer tcpRelayServer;
    private volatile MeshMapsTcpRelayServer.ToRadioCallback toRadioCallback;
    private volatile MeshMapsSweepService.TickCallback myTickCallback;
    private volatile boolean destroyed = false;
    private volatile String pendingSweepTitle = "MeshMaps Connected";
    private volatile String pendingSweepBody = "BLE LoRa link active";
    private volatile String pendingSweepBigText = null;

    private boolean canDispatchToWebView() {
        return !destroyed && getBridge() != null && getBridge().getWebView() != null;
    }

    @Override
    public void load() {
        destroyed = false;
        myTickCallback = (epochMillis) -> {
            if (!canDispatchToWebView()) return;
            JSObject payload = new JSObject();
            payload.put("ts", epochMillis);
            notifyListeners("nativeTick", payload);
        };
        MeshMapsSweepService.setTickCallback(myTickCallback);

        toRadioCallback = (reqId, cid, rawProto) -> {
            if (!canDispatchToWebView()) return;
            JSObject ev = new JSObject();
            ev.put("reqId", reqId);
            ev.put("cid", cid);
            ev.put("dataBase64", Base64.encodeToString(rawProto, Base64.NO_WRAP));
            notifyListeners("tcpToRadio", ev);
        };
        tcpRelayServer = MeshMapsTcpRelayServer.getOrCreate(getContext(), toRadioCallback);
        final Context ctx = getContext();
        if (ctx != null) {
            ioPool.execute(() -> MeshMapsAppUpdater.cleanupStaleApks(ctx));
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        final Context ctx = getContext();
        if (ctx != null && !destroyed) {
            ioPool.execute(() -> MeshMapsAppUpdater.resumePendingInstallIfPermitted(ctx));
        }
    }

    @PluginMethod
    public void checkAppUpdate(PluginCall call) {
        final Context ctx = getContext();
        final boolean force = Boolean.TRUE.equals(call.getBoolean("force", false));
        final boolean includePrerelease = Boolean.TRUE.equals(call.getBoolean("includePrerelease", false));
        ioPool.execute(() -> {
            JSObject res = MeshMapsAppUpdater.checkUpdate(ctx, force, includePrerelease);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void startAppUpdate(PluginCall call) {
        final Context ctx = getContext();
        final String targetTag = call.getString("targetTag", "");
        final boolean includePrerelease = Boolean.TRUE.equals(call.getBoolean("includePrerelease", false));
        JSObject res = MeshMapsAppUpdater.startUpdateAsync(ctx, ioPool, targetTag, includePrerelease);
        call.resolve(res);
    }

    @PluginMethod
    public void getAppUpdateProgress(PluginCall call) {
        call.resolve(MeshMapsAppUpdater.getProgressJs());
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        if (myTickCallback != null) {
            MeshMapsSweepService.detachTickCallback(myTickCallback);
            myTickCallback = null;
        }
        if (getActivity() != null && getActivity().isFinishing()) {
            try {
                Context ctx = getContext();
                if (ctx != null) {
                    ctx.stopService(new Intent(ctx, MeshMapsSweepService.class));
                }
            } catch (Exception ignored) {}
        }
        if (tcpRelayServer != null) {
            tcpRelayServer.detachCallback(toRadioCallback);
            tcpRelayServer = null;
        }
        toRadioCallback = null;
        closeTcpInternal();
        tcpWritePool.shutdownNow();
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }

    private List<String> jsArrayToStringList(JSArray arr) {
        List<String> out = new ArrayList<>();
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            try {
                String v = arr.getString(i);
                if (v != null && !v.isEmpty()) out.add(v);
            } catch (Exception ignored) {}
        }
        return out;
    }

    @PluginMethod
    public void pushTcpFromRadio(PluginCall call) {
        String cid = call.getString("cid", "");
        List<String> frames = jsArrayToStringList(call.getArray("framesBase64"));
        if (tcpRelayServer != null) {
            tcpRelayServer.pushFromRadioToTcpClients(cid, frames);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void ackTcpToRadio(PluginCall call) {
        Long reqObj = call.getLong("reqId");
        long reqId = reqObj != null ? reqObj : call.getInt("reqId", 0);
        String cid = call.getString("cid", "");
        List<String> frames = jsArrayToStringList(call.getArray("framesBase64"));
        if (tcpRelayServer != null) {
            tcpRelayServer.ackToRadio(reqId, cid, frames);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void resetTcpClients(PluginCall call) {
        if (tcpRelayServer != null) {
            tcpRelayServer.resetTcpClients();
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getBridgeInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("tcpRelayEnabled", tcpRelayServer != null && tcpRelayServer.isTcpRelayEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void setTcpRelay(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        if (tcpRelayServer != null) {
            tcpRelayServer.setTcpRelayEnabled(enabled);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("tcpRelayEnabled", tcpRelayServer != null && tcpRelayServer.isTcpRelayEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void startForegroundSweep(PluginCall call) {
        String title = call.getString("title", "MeshMaps Connected");
        String body = call.getString("body", "BLE LoRa link active");
        String bigText = call.getString("bigText", null);
        pendingSweepTitle = title;
        pendingSweepBody = body;
        pendingSweepBigText = bigText;

        sendServiceCommand(MeshMapsSweepService.ACTION_START, title, body, bigText);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationsPermCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @com.getcapacitor.annotation.PermissionCallback
    private void notificationsPermCallback(PluginCall call) {
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            sendServiceCommand(
                MeshMapsSweepService.ACTION_UPDATE,
                pendingSweepTitle,
                pendingSweepBody,
                pendingSweepBigText
            );
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void updateForegroundSweep(PluginCall call) {
        String title = call.getString("title", "MeshMaps Connected");
        String body = call.getString("body", "BLE LoRa link active");
        String bigText = call.getString("bigText", null);
        pendingSweepTitle = title;
        pendingSweepBody = body;
        pendingSweepBigText = bigText;
        sendServiceCommand(MeshMapsSweepService.ACTION_UPDATE, title, body, bigText);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopForegroundSweep(PluginCall call) {
        try {
            Context ctx = getContext();
            if (ctx != null) {
                ctx.stopService(new Intent(ctx, MeshMapsSweepService.class));
            }
        } catch (Exception ignored) {}
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void notifyChat(PluginCall call) {
        Context ctx = getContext();
        String title = call.getString("title", "Meshtastic Message");
        String body = call.getString("body", "");
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                call.resolve(ret);
                return;
            }
            android.app.NotificationManager nm = (android.app.NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    android.app.NotificationChannel ch = new android.app.NotificationChannel(
                        "meshmaps_chat_channel",
                        "MeshMaps LoRa Messages",
                        android.app.NotificationManager.IMPORTANCE_HIGH
                    );
                    nm.createNotificationChannel(ch);
                }
                Intent launchIntent = new Intent(ctx, MainActivity.class);
                launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                android.app.PendingIntent pi = android.app.PendingIntent.getActivity(
                    ctx,
                    1,
                    launchIntent,
                    android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE
                );
                android.app.Notification publicNotif = new androidx.core.app.NotificationCompat.Builder(ctx, "meshmaps_chat_channel")
                    .setContentTitle("MeshMaps")
                    .setContentText("New LoRa mesh message")
                    .setSmallIcon(R.drawable.ic_stat_meshmaps)
                    .build();
                android.app.Notification notif = new androidx.core.app.NotificationCompat.Builder(ctx, "meshmaps_chat_channel")
                    .setContentTitle(title)
                    .setContentText(body)
                    .setSmallIcon(R.drawable.ic_stat_meshmaps)
                    .setVisibility(androidx.core.app.NotificationCompat.VISIBILITY_PRIVATE)
                    .setPublicVersion(publicNotif)
                    .setAutoCancel(true)
                    .setPriority(androidx.core.app.NotificationCompat.PRIORITY_HIGH)
                    .setContentIntent(pi)
                    .build();
                nm.notify((int) (System.currentTimeMillis() & 0x7FFF) + 9000, notif);
            }
        } catch (Exception ignored) {}
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void shareCsv(PluginCall call) {
        Context ctx = getContext();
        String rawName = call.getString("fileName", "meshmaps-past-traces.csv");
        String content = call.getString("content", "");
        if (ctx == null || content == null || content.isEmpty()) {
            call.reject("Empty CSV export");
            return;
        }
        String safeName = rawName.replaceAll("[^a-zA-Z0-9._-]", "_");
        if (!safeName.toLowerCase().endsWith(".csv")) {
            safeName = safeName + ".csv";
        }
        try {
            java.io.File sharedDir = new java.io.File(ctx.getCacheDir(), "shared");
            if (!sharedDir.exists()) {
                sharedDir.mkdirs();
            }
            java.io.File outFile = new java.io.File(sharedDir, safeName);
            try (java.io.FileOutputStream fos = new java.io.FileOutputStream(outFile, false)) {
                fos.write(content.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            }
            android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                ctx,
                ctx.getPackageName() + ".fileprovider",
                outFile
            );
            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("text/csv");
            sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(sendIntent, "Export Traceroute CSV");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chooser);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("CSV share failed: " + e.getMessage());
        }
    }

    private void sendServiceCommand(String action, String title, String body, String bigText) {
        try {
            Context ctx = getContext();
            if (ctx == null) return;
            Intent intent = new Intent(ctx, MeshMapsSweepService.class);
            intent.setAction(action);
            intent.putExtra("title", title != null ? title : "MeshMaps Connected");
            intent.putExtra("body", body != null ? body : "BLE LoRa link active");
            if (bigText != null && !bigText.isEmpty()) {
                intent.putExtra("bigText", bigText);
            }
            if (MeshMapsSweepService.ACTION_START.equals(action)) {
                ContextCompat.startForegroundService(ctx, intent);
            } else if (MeshMapsSweepService.isForegroundRunning()) {
                ctx.startService(intent);
            }
        } catch (Exception ignored) {}
    }

    @PluginMethod
    public void tcpConnect(PluginCall call) {
        final String host = call.getString("host", "");
        final int port = call.getInt("port", 4403);
        if (host == null || host.trim().isEmpty()) {
            call.reject("Missing TCP host");
            return;
        }
        if (port < 1 || port > 65535) {
            call.reject("Invalid TCP port: " + port);
            return;
        }
        ioPool.execute(() -> {
            closeTcpInternal();
            Socket sock = null;
            try {
                InetAddress addr = InetAddress.getByName(host.trim());
                if (addr.isLoopbackAddress() || addr.isAnyLocalAddress()) {
                    call.reject("Loopback/local TCP connections are blocked to prevent self-relay loops");
                    return;
                }
                sock = new Socket();
                sock.setTcpNoDelay(true);
                sock.setKeepAlive(true);
                sock.connect(new InetSocketAddress(addr, port), 6000);
                if (destroyed) {
                    sock.close();
                    call.reject("Plugin destroyed");
                    return;
                }
                tcpOut = sock.getOutputStream();
                tcpSocketRef.set(sock);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);

                readMeshtasticStreamLoop(sock);
            } catch (Exception e) {
                if (sock != null) {
                    try { sock.close(); } catch (Exception ignored) {}
                }
                call.reject("TCP connect failed: " + e.getMessage());
            }
        });
    }

    private void readMeshtasticStreamLoop(Socket sock) {
        try {
            InputStream in = sock.getInputStream();
            ByteArrayOutputStream frameBuf = new ByteArrayOutputStream();
            int state = 0; // 0=wait 0x94, 1=wait 0xC3, 2=msb, 3=lsb, 4=payload
            int msb = 0;
            int expectedLen = 0;

            byte[] chunk = new byte[1024];
            int n;
            while (!destroyed && !sock.isClosed() && (n = in.read(chunk)) != -1) {
                for (int i = 0; i < n; i++) {
                    int b = chunk[i] & 0xFF;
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
                            if (canDispatchToWebView()) {
                                JSObject ev = new JSObject();
                                ev.put("dataBase64", Base64.encodeToString(proto, Base64.NO_WRAP));
                                notifyListeners("tcpFrame", ev);
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (tcpSocketRef.compareAndSet(sock, null)) {
                tcpOut = null;
                try { sock.close(); } catch (Exception ignored) {}
                if (canDispatchToWebView()) {
                    JSObject ev = new JSObject();
                    ev.put("reason", "closed");
                    notifyListeners("tcpClosed", ev);
                }
            } else {
                try { sock.close(); } catch (Exception ignored) {}
            }
        }
    }

    @PluginMethod
    public void tcpWrite(PluginCall call) {
        final String b64 = call.getString("dataBase64", "");
        if (destroyed) {
            call.reject("Plugin destroyed");
            return;
        }
        tcpWritePool.execute(() -> {
            try {
                Socket sock = tcpSocketRef.get();
                OutputStream out = tcpOut;
                if (sock == null || sock.isClosed() || out == null) {
                    call.reject("TCP not connected");
                    return;
                }
                byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                out.write(raw);
                out.flush();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("TCP write failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void tcpDisconnect(PluginCall call) {
        closeTcpInternal();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private void closeTcpInternal() {
        tcpOut = null;
        Socket prev = tcpSocketRef.getAndSet(null);
        if (prev != null) {
            try {
                prev.close();
            } catch (Exception ignored) {}
        }
    }
}
