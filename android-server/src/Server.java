package dev.aicc.server;

import android.app.*;
import android.content.*;
import android.net.*;
import android.net.wifi.WifiManager;
import android.os.*;
import java.lang.Process;
import org.json.JSONObject;
import java.io.*;
import java.util.concurrent.TimeUnit;

public final class Server extends Service {
    static final String STOP = "stop", RESTART = "restart";
    static volatile String phase = "หยุดอยู่";
    static volatile JSONObject stats;
    static volatile boolean running, stopping, awake;
    // A one-time credential is consumed in this process. Never put it in
    // service intents, persistent preferences, notifications or command lines.
    static String pairing;
    private static final int ID = 71;
    private static final String CHANNEL = "hosting";
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean quit, restart;
    private volatile Process child;
    private PowerManager.WakeLock cpu;
    private WifiManager.WifiLock wifi;
    private String lastNotice;
    private Thread supervisor;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("host", MODE_PRIVATE); }

    @Override public IBinder onBind(Intent intent) { return null; }

    private Notification notification(String text) {
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this,0,new Intent(this, Dashboard.class),flags);
        PendingIntent stop = PendingIntent.getService(this,1,new Intent(this, Server.class).setAction(STOP),flags);
        return new Notification.Builder(this,CHANNEL).setSmallIcon(R.drawable.notification)
            .setContentTitle("AI Code Chat Server").setContentText(text)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setContentIntent(open)
            .setOngoing(true).setOnlyAlertOnce(true)
            .addAction(new Notification.Action.Builder(null,"หยุดเซิร์ฟเวอร์",stop).build()).build();
    }

    private void publish(String message, JSONObject next) {
        if (quit) return;
        stats = next;
        phase = message;
        if (!message.equals(lastNotice)) {
            lastNotice = message;
            getSystemService(NotificationManager.class).notify(ID,notification(message));
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String action = intent == null ? null : intent.getAction();
        if (STOP.equals(action)) {
            prefs(this).edit().putBoolean("running",false).apply();
            stopping = true;
            phase = "กำลังหยุด";
            quit = true;
            if (supervisor == null) stopSelf();
            else supervisor.interrupt();
            return START_NOT_STICKY;
        }
        if (supervisor != null) {
            if (RESTART.equals(action) && !quit) {
                restart = true;
                supervisor.interrupt();
            }
            return START_STICKY;
        }
        if (intent == null && !prefs(this).getBoolean("running",false)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL,"สถานะเซิร์ฟเวอร์",NotificationManager.IMPORTANCE_LOW));
        phase = "กำลังเริ่มเซิร์ฟเวอร์";
        startForeground(ID,notification(phase));
        running = true;
        prefs(this).edit().putBoolean("running",true).apply();
        holdLocks();
        String mode = "pair".equals(action) || "transfer".equals(action) || "local".equals(action) ? action : "start";
        String password = pairing;
        pairing = null;
        // The thread retains only the launch request until it has sent it.
        firstMode = mode;
        firstPassword = password;
        supervisor = new Thread(this::supervise, "server-watchdog");
        supervisor.start();
        return START_STICKY;
    }

    private String firstMode, firstPassword;

    @SuppressWarnings("deprecation")
    private void holdLocks() {
        cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"aicc:server");
        cpu.setReferenceCounted(false);
        cpu.acquire();
        awake = cpu.isHeld();
        WifiManager manager = getApplicationContext().getSystemService(WifiManager.class);
        if (manager != null) {
            wifi = manager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "aicc:server");
            wifi.setReferenceCounted(false);
            try { wifi.acquire(); } catch (SecurityException ignored) { wifi = null; }
        }
    }

    private boolean onWifi() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        NetworkCapabilities caps = cm.getNetworkCapabilities(cm.getActiveNetwork());
        return caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
    }

    private volatile long heartbeat;
    private volatile boolean transferring;
    private volatile String failure;

    private void readOutput(Process process) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(process.getInputStream(),"UTF-8"))) {
            String line;
            while ((line=reader.readLine()) != null && child == process && !quit) {
                if (!line.startsWith("AICC ")) continue;
                JSONObject data = new JSONObject(line.substring(5));
                if ("transfer".equals(data.optString("progress"))) {
                    transferring = true;
                    publish("กำลังย้ายข้อมูลจาก Termux", null);
                    continue;
                }
                transferring = false;
                if (data.has("error")) {
                    failure = data.optString("error").equals("pair")
                        ? "จับคู่ไม่สำเร็จ ตรวจรหัสแอดมินและอินเทอร์เน็ต" : data.optString("error").equals("transfer")
                        ? "ย้ายไม่สำเร็จ ตรวจรหัสและพื้นที่ว่าง" : "อ่านการตั้งค่าไม่ได้";
                    break;
                }
                heartbeat = SystemClock.elapsedRealtime();
                publish(Health.label(data.optString("status"),data.optString("tunnel")),data);
            }
        } catch (Exception ignored) { /* The watchdog checks both EOF and heartbeat timeout. */ }
    }

    private void launch() throws Exception {
        child = RuntimeFiles.start(this);
        Process current = child;
        heartbeat = SystemClock.elapsedRealtime();
        Thread reader = new Thread(() -> readOutput(current), "server-status");
        reader.start();
        boolean connected = onWifi();
        try (Writer writer = new OutputStreamWriter(current.getOutputStream(),"UTF-8")) {
            writer.write(new JSONObject().put("action",firstMode).put("wifi",connected)
                .put("password",firstPassword).toString()+"\n");
            writer.flush();
            firstPassword = null;
            firstMode = "start";
            while (!quit && !restart && !current.waitFor(2,TimeUnit.SECONDS)) {
                if (SystemClock.elapsedRealtime()-heartbeat > (transferring ? 600000 : stats == null ? 120000 : 45000)) break;
                boolean next = onWifi();
                if (next != connected) {
                    writer.write(next ? "wifi\n" : "mobile\n");
                    writer.flush();
                    connected = next;
                }
            }
        } finally {
            terminate(current);
            reader.join(1500);
            child = null;
        }
    }

    private void terminate(Process current) {
        try {
            current.getOutputStream().close();
            if (!current.waitFor(10,TimeUnit.SECONDS)) current.destroyForcibly();
        } catch (Exception ignored) { current.destroyForcibly(); }
    }

    private void supervise() {
        int failures = 0;
        while (!quit) {
            restart = false;
            publish("กำลังเริ่มเซิร์ฟเวอร์",null);
            long start = SystemClock.elapsedRealtime();
            try { launch(); }
            catch (Exception ignored) {
                if (child != null) { terminate(child); child = null; }
            }
            if (transferring && !quit && failure == null) failure = "ย้ายข้อมูลไม่สำเร็จ";
            if (quit || failure != null) break;
            if (restart) { failures = 0; continue; }
            if (SystemClock.elapsedRealtime()-start > 180000) failures = 0;
            if (++failures >= 6) {
                failure = "เริ่มไม่ได้ ตรวจพื้นที่ว่างและหยุด aicc ใน Termux";
                break;
            }
            publish("กำลังเชื่อมต่อใหม่ · ครั้งที่ "+failures,null);
            try { Thread.sleep(Health.delay(failures)); } catch (InterruptedException ignored) {}
        }
        if (failure != null) prefs(this).edit().putBoolean("running",false).apply();
        main.post(this::stopSelf);
    }

    @Override public void onDestroy() {
        quit = true;
        if (child != null && supervisor != null) supervisor.interrupt();
        if (wifi != null && wifi.isHeld()) wifi.release();
        if (cpu != null && cpu.isHeld()) cpu.release();
        running = stopping = awake = false;
        stats = null;
        phase = failure == null ? "หยุดอยู่" : failure;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
