package com.zmilojevic.hearth;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Objects;
import java.util.Set;

/**
 * Foreground service holding the desktop's GET /alerts stream: one notification per request that has been waiting
 * for an answer, removed once it leaves the list. The token is never logged.
 */
public class AlertService extends Service {
    private static final String CHANNEL_CONNECTION = "connection";
    private static final String CHANNEL_ALERTS = "alerts";
    private static final int ID_ONGOING = 1;
    /** All alert notifications share this id and differ by tag (the alert id). */
    private static final int ID_ALERT = 2;
    private static final String PREF_SHOWN = "shownAlerts";
    static final String ACTION_WATCHDOG = "com.zmilojevic.hearth.WATCHDOG";

    private static final long MIN_BACKOFF_MS = 5_000;
    private static final long MAX_BACKOFF_MS = 5 * 60_000;
    private static final long WATCHDOG_MS = 15 * 60_000;
    private static final long SILENCE_MS = 9 * 60_000;

    // Both are only touched on the main thread.
    private static AlertService instance;
    private static boolean activityResumed;

    private final Object lock = new Object();
    private final Handler main = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private ConnectivityManager.NetworkCallback networkCallback;
    private Thread worker;
    private JSONArray snapshot;

    // Shared with the worker thread, guarded by lock.
    private String url;
    private String token;
    private int generation;
    private boolean stopped;
    private boolean waiting;
    private long backoff = MIN_BACKOFF_MS;
    private long lastLine;
    private HttpURLConnection connection;

    // ---- control (main thread)

    static boolean enabled(Context c) {
        return prefs(c).getBoolean("alerts", true);
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("settings", MODE_PRIVATE);
    }

    private static boolean configured(Context c) {
        SharedPreferences p = prefs(c);
        return enabled(c) && p.getString("token", null) != null && p.getString("tokenUrl", null) != null;
    }

    /** Starts the service, or hands a running one the current token; does nothing when off or not paired. */
    static void start(Context c) {
        if (!configured(c)) return;
        if (instance != null) {
            instance.configure();
            return;
        }
        try {
            c.startForegroundService(new Intent(c, AlertService.class));
        } catch (IllegalStateException | SecurityException ignored) {
            // Background start not allowed (ForegroundServiceStartNotAllowedException); the next launch retries.
        }
    }

    /**
     * Alerts were turned off or the token dropped. No stopService(): a start still under way would crash the app,
     * and such a start stops itself in onStartCommand.
     */
    static void stop(Context c) {
        c.getSystemService(AlarmManager.class).cancel(watchdogIntent(c));
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        for (String id : prefs(c).getStringSet(PREF_SHOWN, Set.of())) nm.cancel(id, ID_ALERT);
        prefs(c).edit().remove(PREF_SHOWN).apply();
        if (instance != null) instance.shutdown();
    }

    static void watchdog(Context c) {
        if (instance != null) instance.checkSilence();
        else start(c);
    }

    static void setActivityResumed(boolean resumed) {
        activityResumed = resumed;
        if (!resumed && instance != null) instance.apply();
    }

    // ---- lifecycle

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(
                CHANNEL_CONNECTION, "Connection", NotificationManager.IMPORTANCE_MIN));
        nm.createNotificationChannel(new NotificationChannel(
                CHANNEL_ALERTS, "Needs your answer", NotificationManager.IMPORTANCE_HIGH));
        wakeLock = getSystemService(PowerManager.class)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hearth:alerts");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!goForeground() || !configured(this)) {
            shutdown();
            return START_NOT_STICKY;
        }
        configure();
        return START_STICKY;
    }

    private boolean goForeground() {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification n = new Notification.Builder(this, CHANNEL_CONNECTION)
                .setSmallIcon(R.drawable.ic_stat_alert)
                .setContentTitle("Hearth alerts on")
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setOngoing(true)
                .setShowWhen(false)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(ID_ONGOING, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(ID_ONGOING, n);
            }
            return true;
        } catch (IllegalStateException | SecurityException e) {
            return false;
        }
    }

    /** Takes over the stored server and token; an unchanged pair leaves the connection alone. */
    private void configure() {
        String u = prefs(this).getString("tokenUrl", null);
        String t = prefs(this).getString("token", null);
        synchronized (lock) {
            if (stopped) return;
            if (!Objects.equals(u, url) || !Objects.equals(t, token)) {
                url = u;
                token = t;
                reconnect();
            }
            if (worker != null) return;
            lastLine = SystemClock.elapsedRealtime();
            worker = new Thread(this::run, "hearth-alerts");
            worker.start();
        }
        watchNetwork();
        armWatchdog();
    }

    private void shutdown() {
        if (instance == this) instance = null;
        synchronized (lock) {
            stopped = true;
            reconnect();
        }
        if (networkCallback != null) {
            getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback);
            networkCallback = null;
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        shutdown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---- connection

    /** Drops the current connection (or ends the backoff wait) and connects again at once. */
    private void reconnect() {
        synchronized (lock) {
            generation++;
            backoff = MIN_BACKOFF_MS;
            HttpURLConnection c = connection;
            connection = null;
            // Closing a socket is network work: not on the main thread.
            if (c != null) new Thread(c::disconnect).start();
            lock.notifyAll();
        }
    }

    private void run() {
        while (true) {
            int gen;
            String u;
            String t;
            synchronized (lock) {
                if (stopped) return;
                gen = generation;
                u = url;
                t = token;
                waiting = false;
            }
            int status = 0;
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(u + "alerts").openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(15_000);
                c.setReadTimeout(10 * 60_000);
                c.setRequestProperty("Authorization", "Bearer " + t);
                c.setRequestProperty("Accept-Encoding", "identity");
                synchronized (lock) {
                    if (gen != generation) continue;
                    connection = c;
                }
                status = c.getResponseCode();
                if (status == HttpURLConnection.HTTP_OK) read(c, gen);
            } catch (IOException | RuntimeException ignored) {
                // unreachable, dropped or timed out: retried below
            } finally {
                if (c != null) c.disconnect();
            }
            synchronized (lock) {
                if (connection == c) connection = null;
                if (gen != generation) continue;
                if (status == HttpURLConnection.HTTP_UNAUTHORIZED) {
                    main.post(() -> rejected(t));
                    // Until a new token arrives (or the service is gone).
                    while (gen == generation) pause(0);
                    continue;
                }
                long delay = status == HttpURLConnection.HTTP_NOT_FOUND ? MAX_BACKOFF_MS : backoff;
                backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
                waiting = true;
                pause(delay);
            }
        }
    }

    /** Must hold lock; 0 = until notified. */
    private void pause(long ms) {
        try {
            lock.wait(ms);
        } catch (InterruptedException ignored) {
        }
    }

    private void read(HttpURLConnection c, int gen) throws IOException {
        synchronized (lock) {
            backoff = MIN_BACKOFF_MS;
            lastLine = SystemClock.elapsedRealtime();
        }
        try (BufferedReader in = new BufferedReader(
                new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = in.readLine()) != null) {
                synchronized (lock) {
                    if (gen != generation) return;
                    lastLine = SystemClock.elapsedRealtime();
                }
                wakeLock.acquire(15_000);
                String received = line;
                main.post(() -> handle(received, gen));
            }
        }
    }

    /** The desktop no longer accepts the token (device revoked). */
    private void rejected(String bad) {
        if (instance != this || !Objects.equals(prefs(this).getString("token", null), bad)) return;
        prefs(this).edit().remove("token").remove("tokenUrl").apply();
        stop(this);
    }

    private void watchNetwork() {
        if (networkCallback != null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            private Network last;

            @Override
            public void onAvailable(Network network) {
                boolean initial = last == null;
                if (network.equals(last)) return;
                last = network;
                synchronized (lock) {
                    // The first callback reports the network we are already connecting over.
                    if (!initial || waiting) reconnect();
                }
            }
        };
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(networkCallback);
    }

    private static PendingIntent watchdogIntent(Context c) {
        Intent i = new Intent(c, BootReceiver.class).setAction(ACTION_WATCHDOG);
        return PendingIntent.getBroadcast(c, 0, i, PendingIntent.FLAG_IMMUTABLE);
    }

    private void armWatchdog() {
        getSystemService(AlarmManager.class).setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + WATCHDOG_MS, watchdogIntent(this));
    }

    /** A connection can die silently while the phone sleeps; pings should arrive every 4 minutes. */
    private void checkSilence() {
        synchronized (lock) {
            if (SystemClock.elapsedRealtime() - lastLine > SILENCE_MS) {
                wakeLock.acquire(30_000);
                reconnect();
            }
        }
        armWatchdog();
    }

    // ---- notifications (main thread)

    private void handle(String line, int gen) {
        synchronized (lock) {
            if (stopped || gen != generation) return;
        }
        try {
            JSONObject o = new JSONObject(line);
            if ("alerts".equals(o.optString("type"))) {
                snapshot = o.getJSONArray("items");
                apply();
            }
        } catch (JSONException ignored) {
        }
        if (wakeLock.isHeld()) wakeLock.release();
    }

    /** Brings the notifications in line with the latest list. */
    private void apply() {
        if (snapshot == null) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        SharedPreferences p = prefs(this);
        // Remembered across reconnects and restarts, so nothing alerts twice (also after being swiped away).
        Set<String> shown = new HashSet<>(p.getStringSet(PREF_SHOWN, Set.of()));
        Set<String> present = new HashSet<>();
        for (int i = 0; i < snapshot.length(); i++) {
            JSONObject a = snapshot.optJSONObject(i);
            if (a == null) continue;
            String id = a.optString("id");
            if (id.isEmpty()) continue;
            present.add(id);
            if (activityResumed || shown.contains(id) || !nm.areNotificationsEnabled()) continue;
            nm.notify(id, ID_ALERT, alert(id, a));
            shown.add(id);
        }
        for (String id : new HashSet<>(shown)) {
            if (present.contains(id)) continue;
            nm.cancel(id, ID_ALERT);
            shown.remove(id);
        }
        p.edit().putStringSet(PREF_SHOWN, shown).apply();
    }

    private Notification alert(String id, JSONObject a) {
        // The data URI keeps the PendingIntents of different alerts apart.
        Intent open = new Intent(this, MainActivity.class)
                .setData(Uri.parse("hearth://alert/" + Uri.encode(id)))
                .putExtra(MainActivity.EXTRA_CHAT_ID, a.optString("chatId"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent tap = PendingIntent.getActivity(this, id.hashCode(), open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String body = a.optString("body");
        return new Notification.Builder(this, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_alert)
                .setContentTitle(a.optString("title", "Hearth"))
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setWhen(a.optLong("at", System.currentTimeMillis()))
                .setShowWhen(true)
                .setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setContentIntent(tap)
                .build();
    }
}
