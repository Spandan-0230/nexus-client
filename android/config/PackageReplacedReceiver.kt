package com.spandan.nexus

import android.Manifest
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.io.File

/**
 * Cleans up cached APK downloads and notifies the user after an in-app Android update completes.
 * Avoids background Activity launch (BAL) restrictions on modern Android by posting a direct tap alert.
 */
class PackageReplacedReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    val prefs = context.getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
    val shouldRelaunch = prefs.getBoolean("relaunch_after_update", false)
    prefs.edit()
      .putBoolean("relaunch_after_update", false)
      .remove("pending_update_apk_path")
      .remove("pending_update_sha256")
      .apply()

    // Always clean up the downloaded update APK once the package has been replaced.
    try {
      File(context.cacheDir, "updates/nexus-update.apk").delete()
    } catch (_: Exception) {
      // Non-fatal cleanup
    }

    if (!shouldRelaunch) return

    val launchIntent = Intent(context, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    val canPost =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
          PackageManager.PERMISSION_GRANTED
      } else {
        true
      }

    if (!canPost || !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        try {
          context.startActivity(launchIntent)
        } catch (e: Exception) {
          Log.w("NexusUpdater", "Legacy relaunch skipped: ${e.message}")
        }
      }
      return
    }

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
      Log.i("NexusUpdater", "Posted update-complete notification for v$versionName")
    } catch (e: Exception) {
      Log.w("NexusUpdater", "Could not post update-complete notification: ${e.message}")
    }
  }
}
