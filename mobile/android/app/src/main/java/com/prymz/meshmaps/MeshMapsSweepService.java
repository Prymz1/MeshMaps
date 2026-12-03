package com.prymz.meshmaps;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.GnssStatus;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class MeshMapsSweepService extends Service {
    public static final String CHANNEL_ID = "meshmaps_autotrace_channel";
    public static final int NOTIF_ID = 8513;
    public static final String ACTION_START = "com.prymz.meshmaps.SWEEP_START";
    public static final String ACTION_UPDATE = "com.prymz.meshmaps.SWEEP_UPDATE";
    public static final String ACTION_STOP = "com.prymz.meshmaps.SWEEP_STOP";

    public interface TickCallback {
        void onTick(long epochMillis);
    }

    private static volatile TickCallback tickCallback;
    private static volatile boolean foregroundRunning = false;
    private PowerManager.WakeLock wakeLock;
    private ScheduledExecutorService scheduler;
    private LocationManager locationManager;
    private GnssStatus.Callback gnssCallback;
    private volatile int phoneGnssSats = -1;
    private volatile String lastTitle = "MeshMaps Connected";
    private volatile String lastBodyTemplate = "";
    private volatile String lastBigTextTemplate = "";
    private volatile long lastGnssNotifMs = 0L;
    private volatile long wakeLockAcquiredAtMs = 0L;

    public static void setTickCallback(TickCallback cb) {
        tickCallback = cb;
    }

    public static void detachTickCallback(TickCallback expected) {
        if (tickCallback == expected) {
            tickCallback = null;
        }
    }

    public static boolean isForegroundRunning() {
        return foregroundRunning;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MeshMaps::AutoTraceSweepWakeLock");
            wakeLock.setReferenceCounted(false);
        }
        registerPassiveGnssObserver();
    }

    private void registerPassiveGnssObserver() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            if (locationManager == null) return;
            gnssCallback = new GnssStatus.Callback() {
                @Override
                public void onSatelliteStatusChanged(GnssStatus status) {
                    if (status == null) return;
                    int seen = status.getSatelliteCount();
                    if (seen != phoneGnssSats) {
                        phoneGnssSats = seen;
                        long now = System.currentTimeMillis();
                        if (lastBodyTemplate.contains("{{PHONE_SATS}}") && now - lastGnssNotifMs >= 5000L) {
                            lastGnssNotifMs = now;
                            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                            if (nm != null) {
                                nm.notify(NOTIF_ID, buildNotification(lastTitle, lastBodyTemplate, lastBigTextTemplate));
                            }
                        }
                    }
                }
            };
            locationManager.registerGnssStatusCallback(gnssCallback, new Handler(Looper.getMainLooper()));
        } catch (Exception ignored) {
            // Permission not yet granted or GNSS unavailable; radio satsInView still works directly
        }
    }

    private void unregisterPassiveGnssObserver() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && locationManager != null && gnssCallback != null) {
            try {
                locationManager.unregisterGnssStatusCallback(gnssCallback);
            } catch (Exception ignored) {}
        }
        gnssCallback = null;
    }

    private String resolveSatsPlaceholder(String template) {
        if (template == null) return "";
        if (!template.contains("{{PHONE_SATS}}")) return template;
        String replacement = phoneGnssSats >= 0 ? String.valueOf(phoneGnssSats) : "0";
        return template.replace("{{PHONE_SATS}}", replacement);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            foregroundRunning = false;
            stopTickerAndWakeLock();
            unregisterPassiveGnssObserver();
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction() != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            foregroundRunning = false;
            stopTickerAndWakeLock();
            unregisterPassiveGnssObserver();
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (Exception ignored) {}
            stopSelf();
            return START_NOT_STICKY;
        }

        String title = intent != null && intent.getStringExtra("title") != null
            ? intent.getStringExtra("title")
            : "MeshMaps Connected";
        String body = intent != null && intent.getStringExtra("body") != null
            ? intent.getStringExtra("body")
            : "BLE LoRa link active";
        String bigText = intent != null && intent.getStringExtra("bigText") != null
            ? intent.getStringExtra("bigText")
            : body;

        lastTitle = title;
        lastBodyTemplate = body;
        lastBigTextTemplate = bigText;

        Notification notification = buildNotification(title, body, bigText);

        if (ACTION_UPDATE.equals(action) && foregroundRunning) {
            ensureWakeLockFresh();
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(NOTIF_ID, notification);
            }
            return START_NOT_STICKY;
        }

        boolean promoted = false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIF_ID, notification);
            }
            promoted = true;
        } catch (Exception ignored) {
            try {
                startForeground(NOTIF_ID, notification);
                promoted = true;
            } catch (Exception ignoredInner) {}
        }

        if (!promoted) {
            foregroundRunning = false;
            stopTickerAndWakeLock();
            unregisterPassiveGnssObserver();
            stopSelf();
            return START_NOT_STICKY;
        }

        foregroundRunning = true;
        startTickerAndWakeLock();
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        foregroundRunning = false;
        stopTickerAndWakeLock();
        unregisterPassiveGnssObserver();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {}
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    private synchronized void ensureWakeLockFresh() {
        if (wakeLock == null) return;
        long now = System.currentTimeMillis();
        // Renew 4h safety WakeLock whenever unheld or within the final hour so multi-hour/overnight sessions never drop BLE!
        if (!wakeLock.isHeld() || (now - wakeLockAcquiredAtMs) >= 3 * 60 * 60 * 1000L) {
            try {
                wakeLock.acquire(4 * 60 * 60 * 1000L);
                wakeLockAcquiredAtMs = now;
            } catch (Exception ignored) {}
        }
    }

    private void startTickerAndWakeLock() {
        ensureWakeLockFresh();
        if (scheduler == null || scheduler.isShutdown()) {
            scheduler = Executors.newSingleThreadScheduledExecutor();
            scheduler.scheduleAtFixedRate(() -> {
                ensureWakeLockFresh();
                TickCallback cb = tickCallback;
                if (cb != null) {
                    cb.onTick(System.currentTimeMillis());
                }
            }, 2, 2, TimeUnit.SECONDS);
        }
    }

    private synchronized void stopTickerAndWakeLock() {
        if (scheduler != null) {
            scheduler.shutdownNow();
            scheduler = null;
        }
        wakeLockAcquiredAtMs = 0L;
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Exception ignored) {}
        }
    }

    private Notification buildNotification(String title, String body, String bigText) {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String resolvedBody = resolveSatsPlaceholder(body);
        String resolvedBig = resolveSatsPlaceholder(bigText != null && !bigText.isEmpty() ? bigText : body);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(resolvedBody)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(resolvedBig))
            .setSmallIcon(R.drawable.ic_stat_meshmaps)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pi)
            .build();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "MeshMaps Radio Status & Auto-Trace",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Live Meshtastic battery %, nodes online, GPS satellites & BLE keepalive");
            channel.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    @Override
    public void onDestroy() {
        foregroundRunning = false;
        stopTickerAndWakeLock();
        unregisterPassiveGnssObserver();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
