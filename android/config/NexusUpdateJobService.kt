package com.spandan.nexus

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Periodic JobScheduler service that checks GitHub Releases (`latest.json`) even when
 * Nexus is closed or swiped away on Android, and posts a single deduplicated update alert
 * per new version tapping straight into the in-app Update modal.
 */
class NexusUpdateJobService : JobService() {
  companion object {
    private const val TAG = "NexusUpdateJob"
    const val JOB_ID = 9401
    const val CHANNEL_UPDATES = "nexus_updates"
    private const val PREFS_NAME = "nexus_updater"
    private const val KEY_LAST_NOTIFIED_VERSION = "last_notified_version"
    private const val NOTIFICATION_ID_UPDATE = 9402
    private const val UPDATE_TARGET = "app:update"
    private const val CHECK_INTERVAL_MS = 60L * 60L * 1000L // 1 hour
    private const val MANIFEST_URL =
      "https://github.com/Spandan-0230/nexus-client/releases/latest/download/latest.json"
    private val ALLOWED_HOSTS = setOf(
      "github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com"
    )
    private const val MAX_MANIFEST_BYTES = 262_144

    fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      try {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_UPDATES) == null) {
          manager.createNotificationChannel(
            NotificationChannel(CHANNEL_UPDATES, "App Updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
              description = "Alerts when a new Nexus app update is available"
              enableLights(true)
              lightColor = Color.WHITE
              setShowBadge(true)
            }
          )
        }
      } catch (e: Exception) {
        Log.w(TAG, "Failed to create update notification channel: ${e.message}")
      }
    }

    fun schedule(context: Context) {
      try {
        val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
        if (scheduler.allPendingJobs.any { it.id == JOB_ID }) return
        val component = ComponentName(context, NexusUpdateJobService::class.java)
        val info = JobInfo.Builder(JOB_ID, component)
          .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
          .setPeriodic(CHECK_INTERVAL_MS)
          .setBackoffCriteria(15L * 60L * 1000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
          .setPersisted(true)
          .build()
        val result = scheduler.schedule(info)
        Log.i(TAG, "Scheduled background update check job result=$result")
      } catch (e: Exception) {
        Log.w(TAG, "Could not schedule update job: ${e.message}")
      }
    }

    private fun isAllowedUrl(rawUrl: String): Boolean {
      return try {
        val parsed = URL(rawUrl)
        val host = parsed.host.lowercase()
        val rawPath = parsed.path
        val lowerPath = rawPath.lowercase()
        val effectivePort = if (parsed.port == -1) parsed.defaultPort else parsed.port
        if (
          !parsed.protocol.equals("https", ignoreCase = true) ||
          parsed.userInfo != null ||
          effectivePort != 443 ||
          rawPath.contains("..") ||
          rawPath.contains('\\') ||
          lowerPath.contains("%2e") ||
          lowerPath.contains("%5c")
        ) {
          return false
        }
        if (host == "github.com") {
          rawPath.startsWith("/Spandan-0230/nexus-client/releases/download/") ||
            rawPath == "/Spandan-0230/nexus-client/releases/latest/download/latest.json"
        } else {
          ALLOWED_HOSTS.contains(host)
        }
      } catch (_: Exception) {
        false
      }
    }

    private fun parseSemverParts(v: String): Pair<List<Int>, List<String>> {
      val withoutMeta = v.trim().removePrefix("v").removePrefix("V").substringBefore('+')
      val coreStr = withoutMeta.substringBefore('-')
      val preStr = if (withoutMeta.contains('-')) withoutMeta.substringAfter('-') else ""
      val core = coreStr.split('.').map { it.toIntOrNull() ?: 0 }
      val pre = if (preStr.isEmpty()) emptyList() else preStr.split('.').filter { it.isNotEmpty() }
      return Pair(core, pre)
    }

    internal fun isNewer(remote: String, current: String): Boolean {
      val (aCore, aPre) = parseSemverParts(remote)
      val (bCore, bPre) = parseSemverParts(current)
      val coreLen = maxOf(aCore.size, bCore.size)
      for (i in 0 until coreLen) {
        val av = aCore.getOrElse(i) { 0 }
        val bv = bCore.getOrElse(i) { 0 }
        if (av != bv) return av > bv
      }
      if (aPre.isEmpty() && bPre.isEmpty()) return false
      if (aPre.isEmpty()) return true
      if (bPre.isEmpty()) return false
      val preLen = minOf(aPre.size, bPre.size)
      for (i in 0 until preLen) {
        val ap = aPre[i]
        val bp = bPre[i]
        if (ap == bp) continue
        val aNum = ap.toLongOrNull()
        val bNum = bp.toLongOrNull()
        return when {
          aNum != null && bNum != null -> aNum > bNum
          aNum != null -> false
          bNum != null -> true
          else -> ap > bp
        }
      }
      return aPre.size > bPre.size
    }
  }

  private class JobRun(val params: JobParameters?) {
    @Volatile var activeConnection: HttpURLConnection? = null
    @Volatile var cancelled = false
    val stopped = java.util.concurrent.atomic.AtomicBoolean(false)
  }

  private val executor = Executors.newSingleThreadExecutor()
  @Volatile private var currentRun: JobRun? = null

  override fun onStartJob(params: JobParameters?): Boolean {
    val run = JobRun(params)
    currentRun = run
    executor.execute {
      try {
        checkAndNotify(run)
      } catch (e: Exception) {
        Log.w(TAG, "Background update check failed: ${e.message}")
      } finally {
        run.activeConnection = null
        if (currentRun === run) currentRun = null
        if (!run.stopped.get()) {
          jobFinished(run.params, false)
        }
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters?): Boolean {
    val run = currentRun ?: return true
    if (params != null && run.params?.jobId != params.jobId) return true
    run.cancelled = true
    run.stopped.set(true)
    if (currentRun === run) currentRun = null
    val conn = run.activeConnection
    run.activeConnection = null
    if (conn != null) {
      Thread {
        try {
          conn.disconnect()
        } catch (_: Exception) {
          // Ignore disconnect races
        }
      }.start()
    }
    return true
  }

  override fun onDestroy() {
    executor.shutdownNow()
    super.onDestroy()
  }

  private fun hasNotificationPermission(): Boolean {
    val enabled = try {
      NotificationManagerCompat.from(this).areNotificationsEnabled()
    } catch (_: Exception) {
      false
    }
    if (!enabled) return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
    } else {
      true
    }
  }

  private fun openSafeConnection(initialUrl: String, run: JobRun): HttpURLConnection {
    var currentUrl = initialUrl
    for (hop in 0..5) {
      if (run.cancelled) throw IllegalStateException("Cancelled")
      if (!isAllowedUrl(currentUrl)) throw SecurityException("Blocked untrusted update host")
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 10_000
        readTimeout = 10_000
        setRequestProperty("Cache-Control", "no-cache")
        setRequestProperty("User-Agent", "Nexus-Android-UpdateJob/1.0")
      }
      run.activeConnection = conn
      if (run.cancelled) {
        conn.disconnect()
        throw IllegalStateException("Cancelled")
      }
      val code = conn.responseCode
      if (code in listOf(301, 302, 303, 307, 308)) {
        val loc = conn.getHeaderField("Location")?.trim() ?: ""
        conn.disconnect()
        currentUrl = when {
          loc.startsWith("https://", ignoreCase = true) -> loc
          loc.startsWith("/") && !loc.startsWith("//") -> "https://${URL(currentUrl).host}$loc"
          else -> throw SecurityException("Blocked invalid redirect")
        }
        continue
      }
      if (code !in 200..299) {
        conn.disconnect()
        throw IllegalStateException("HTTP $code")
      }
      return conn
    }
    throw IllegalStateException("Too many redirects")
  }

  private fun checkAndNotify(run: JobRun) {
    if (!hasNotificationPermission()) return

    var conn: HttpURLConnection? = null
    val raw = try {
      conn = openSafeConnection(MANIFEST_URL, run)
      conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
        val sb = StringBuilder()
        val buf = CharArray(4096)
        while (true) {
          if (run.cancelled) return
          val n = reader.read(buf)
          if (n <= 0) break
          if (sb.length + n > MAX_MANIFEST_BYTES) throw IllegalStateException("Manifest too large")
          sb.append(buf, 0, n)
        }
        sb.toString()
      }
    } finally {
      conn?.disconnect()
    }

    val manifest = JSONObject(raw)
    val remoteVer = manifest.optString("version", "").trim().removePrefix("v").removePrefix("V")
    if (remoteVer.isEmpty()) return

    val androidAsset = manifest.optJSONObject("platforms")?.optJSONObject("android-universal")
    val assetUrl = androidAsset?.optString("url", "")?.trim() ?: ""
    val assetHash = androidAsset?.optString("sha256", "")?.trim() ?: ""
    if (assetUrl.isEmpty() || !isAllowedUrl(assetUrl) || !Regex("^[a-fA-F0-9]{64}$").matches(assetHash)) return

    val currentVer = try {
      packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
    } catch (_: Exception) {
      "0.0.0"
    }
    if (!isNewer(remoteVer, currentVer)) return

    val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    if (prefs.getString(KEY_LAST_NOTIFIED_VERSION, "") == remoteVer) return

    ensureChannel(this)
    val openIntent = Intent(this, MainActivity::class.java).apply {
      action = NexusMessagingService.ACTION_OPEN_CONVERSATION
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      putExtra(NexusMessagingService.EXTRA_CONVERSATION_ID, UPDATE_TARGET)
      putExtra(
        NexusMessagingService.EXTRA_LAUNCH_NONCE,
        NexusMessagingService.getOrCreateLaunchNonce(this@NexusUpdateJobService)
      )
    }
    val pendingIntent = PendingIntent.getActivity(
      this,
      NOTIFICATION_ID_UPDATE,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val avatarBmp = NexusMessagingService.renderAvatarBitmap("Nexus", "system")
    val notification = NotificationCompat.Builder(this, CHANNEL_UPDATES)
      .setSmallIcon(R.drawable.ic_stat_nexus)
      .setLargeIcon(avatarBmp)
      .setContentTitle("Nexus v$remoteVer available")
      .setContentText("Tap to download and install the update.")
      .setColor(0xFF17171B.toInt())
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setAutoCancel(true)
      .setContentIntent(pendingIntent)
      .build()

    try {
      NotificationManagerCompat.from(this).notify(NOTIFICATION_ID_UPDATE, notification)
      prefs.edit().putString(KEY_LAST_NOTIFIED_VERSION, remoteVer).apply()
      Log.i(TAG, "Posted closed-app update notification for v$remoteVer")
    } catch (e: SecurityException) {
      Log.w(TAG, "Skipped update notification (permission denied): ${e.message}")
    }
  }
}
