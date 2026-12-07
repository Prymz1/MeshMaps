package com.prymz.meshmaps;

import android.content.Context;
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
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Localhost-only (127.0.0.1:4403) opt-in raw Meshtastic TCP stream relay.
 * Allows external on-device Meshtastic TCP clients (0x94 0xC3 framed protobufs)
 * to share MeshMaps' active BLE/USB radio link over loopback TCP.
 */
public class MeshMapsTcpRelayServer {
    public interface ToRadioCallback {
        void onToRadio(long reqId, String cid, byte[] rawProto);
    }

    private static final String TAG = "MeshTcp4403";
    public static final int TCP_BRIDGE_PORT = 4403;

    private static volatile MeshMapsTcpRelayServer sharedInstance;

    private final Context appContext;
    private final boolean isDebuggable;
    private volatile ToRadioCallback toRadioCallback;
    private final ConcurrentHashMap<String, OutputStream> tcpBridgeStreams = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Socket> tcpBridgeSockets = new ConcurrentHashMap<>();
    private final AtomicLong reqCounter = new AtomicLong(1);
    private final AtomicLong tcpClientCounter = new AtomicLong(1);

    private volatile ServerSocket tcpBridgeServerSocket;
    private volatile boolean startingTcp = false;
    private volatile boolean tcpRelayEnabled = false;

    public MeshMapsTcpRelayServer(Context context, ToRadioCallback callback) {
        this.appContext = context.getApplicationContext();
        this.toRadioCallback = callback;
        this.isDebuggable = (this.appContext.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    public static synchronized MeshMapsTcpRelayServer getOrCreate(Context context, ToRadioCallback callback) {
        if (sharedInstance == null) {
            sharedInstance = new MeshMapsTcpRelayServer(context, callback);
        } else {
            sharedInstance.toRadioCallback = callback;
        }
        return sharedInstance;
    }

    public void detachCallback(ToRadioCallback expected) {
        if (this.toRadioCallback == expected) {
            this.toRadioCallback = null;
        }
    }

    public boolean isTcpRelayEnabled() {
        return tcpRelayEnabled && (startingTcp || (tcpBridgeServerSocket != null && !tcpBridgeServerSocket.isClosed()));
    }

    public synchronized void setTcpRelayEnabled(boolean enabled) {
        this.tcpRelayEnabled = enabled;
        if (enabled) {
            if (!startingTcp && (tcpBridgeServerSocket == null || tcpBridgeServerSocket.isClosed())) {
                startTcpRelayThread();
            }
        } else {
            startingTcp = false;
            stopTcpRelayInternal();
        }
    }

    public synchronized void stop() {
        tcpRelayEnabled = false;
        startingTcp = false;
        stopTcpRelayInternal();
    }

    public void resetTcpClients() {
        tcpBridgeStreams.clear();
        for (Socket s : tcpBridgeSockets.values()) {
            try {
                s.close();
            } catch (Exception ignored) {}
        }
        tcpBridgeSockets.clear();
    }

    public void pushFromRadioToTcpClients(String cid, List<String> framesBase64) {
        if (framesBase64 == null || framesBase64.isEmpty()) return;
        if (cid != null && !cid.isEmpty()) {
            writeFramesToClient(cid, framesBase64);
        } else {
            for (String tcpKey : tcpBridgeStreams.keySet()) {
                writeFramesToClient(tcpKey, framesBase64);
            }
        }
    }

    public void ackToRadio(long reqId, String cid, List<String> framesBase64) {
        if (cid != null && !cid.isEmpty() && framesBase64 != null && !framesBase64.isEmpty()) {
            writeFramesToClient(cid, framesBase64);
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
                while (tcpRelayEnabled && !tcpSrv.isClosed()) {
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
                        if (!tcpRelayEnabled) break;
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
        resetTcpClients();
    }

    private void writeFramesToClient(String cid, List<String> framesBase64) {
        OutputStream tcpOut = tcpBridgeStreams.get(cid);
        if (tcpOut == null || framesBase64 == null) return;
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
                tcpBridgeStreams.remove(cid);
                break;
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
            while (tcpRelayEnabled && !sock.isClosed() && (n = in.read(chunk)) != -1) {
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
                                toRadioCallback.onToRadio(reqId, tcpCid, proto);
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
}
