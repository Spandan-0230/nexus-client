package com.spandan.nexus

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Automatically relaunches Nexus right after Android finishes installing an in-app APK update.
 * Falls back to a high-priority notification if Android 10+ restricts background launch.
 */
class PackageReplacedReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    val prefs = context.getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
    val shouldRelaunch = prefs.getBoolean("relaunch_after_update", false)
    if (!shouldRelaunch) return
    prefs.edit().putBoolean("relaunch_after_update", false).apply()

    val launchIntent = Intent(context, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    try {
      context.startActivity(launchIntent)
      Log.i("NexusUpdater", "Relaunched Nexus after package replacement")
    } catch (e: Exception) {
      Log.w("NexusUpdater", "Background relaunch restricted; posting notification: ${e.message}")
      try {
        val pending = PendingIntent.getActivity(
          context,
          9901,
          launchIntent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val versionName = try {
          context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "latest"
        } catch (_: Exception) {
          "latest"
        }
        NexusUpdateJobService.ensureChannel(context)
        val notif = NotificationCompat.Builder(context, NexusUpdateJobService.CHANNEL_UPDATES)
          .setSmallIcon(R.drawable.ic_stat_nexus)
          .setContentTitle("Nexus updated to v$versionName")
          .setContentText("Tap to open the updated app.")
          .setAutoCancel(true)
          .setContentIntent(pending)
          .build()
        NotificationManagerCompat.from(context).notify(9901, notif)
      } catch (_: Exception) {
        // Non-fatal
      }
    }
  }
}
