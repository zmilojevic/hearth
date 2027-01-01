package com.zmilojevic.hearth;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Brings the alert service back after a reboot or an app update, and receives its watchdog alarm. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (AlertService.ACTION_WATCHDOG.equals(action)) {
            AlertService.watchdog(context);
        } else if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            AlertService.start(context);
        }
    }
}
