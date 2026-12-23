package dev.aicc.server;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class Boot extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent event) {
        String action = event.getAction();
        boolean boot = Intent.ACTION_BOOT_COMPLETED.equals(action);
        if (!boot && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) return;
        if (!Server.prefs(context).getBoolean("running", false)) return;
        if (boot && !Server.prefs(context).getBoolean("boot", false)) return;
        try {
            context.startForegroundService(new Intent(context, Server.class));
        } catch (IllegalStateException | SecurityException denied) {
            Server.prefs(context).edit().putBoolean("running", false).apply();
        }
    }
}
