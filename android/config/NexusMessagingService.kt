package com.spandan.nexus

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONArray
import org.json.JSONObject

/**
 * Receives high-priority data-only FCM messages even when Nexus is backgrounded,
 * swiped away, or the device is locked, and posts native heads-up notification bar alerts.
 *
 * Zero-knowledge privacy: server payloads NEVER contain plaintext message bodies;
 * only privacy-safe metadata (`category`, `sender`, `title`, `body`, `target`, `sentAtMs`).
 */
class NexusMessagingService : FirebaseMessagingService() {
  companion object {
    const val TAG = "NexusFCM"
    const val PREFS_FCM = "nexus_fcm_prefs"
    const val KEY_FCM_TOKEN = "fcm_token"
    const val PREFS_NOTIF = "nexus_notif_prefs"
    const val KEY_NOTIF_JSON = "prefs_json"

    const val CHANNEL_MESSAGES = "nexus_messages"
    const val CHANNEL_REQUESTS = "nexus_friend_requests"
    const val CHANNEL_SOCIAL = "nexus_social"

    const val ACTION_OPEN_CONVERSATION = "com.spandan.nexus.OPEN_CONVERSATION"
    const val EXTRA_CONVERSATION_ID = "conversationId"

    private const val NOTIFICATION_ACCENT_COLOR = 0xFF17171B.toInt()
    const val DEFAULT_NOTIFICATION_ID = 2000
    private val TARGET_PATTERN = Regex("^[a-zA-Z0-9_:-]{1,128}$")

    fun computeNotificationId(
      category: String,
      target: String,
      sentAtMs: Long,
      messageId: String = ""
    ): Int {
      val key = messageId.trim().ifEmpty { sentAtMs.toString() }
      val seed = "$category:$target:$key"
      return (seed.hashCode() and 0x7FFFFFFF).coerceAtLeast(DEFAULT_NOTIFICATION_ID + 1)
    }

    fun postGroupSummary(
      context: Context,
      manager: NotificationManagerCompat,
      channelId: String,
      groupKey: String,
      safeTarget: String,
      notifCategory: String,
      smallIcon: Int,
      title: String,
      timestampMs: Long
    ) {
      val summaryId = (("summary:$groupKey").hashCode() and 0x7FFFFFFF)
        .coerceAtLeast(DEFAULT_NOTIFICATION_ID + 1)
      val openIntent = Intent(context, MainActivity::class.java).apply {
        action = ACTION_OPEN_CONVERSATION
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        if (safeTarget.isNotEmpty()) {
          putExtra(EXTRA_CONVERSATION_ID, safeTarget)
        }
      }
      val summaryPendingIntent = PendingIntent.getActivity(
        context,
        summaryId,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      val summary = NotificationCompat.Builder(context, channelId)
        .setSmallIcon(smallIcon)
        .setContentTitle(title)
        .setContentText("New notifications")
        .setColor(NOTIFICATION_ACCENT_COLOR)
        .setCategory(notifCategory)
        .setWhen(timestampMs)
        .setShowWhen(true)
        .setGroup(groupKey)
        .setGroupSummary(true)
        .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
        .setSilent(true)
        .setOnlyAlertOnce(true)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setAutoCancel(true)
        .setContentIntent(summaryPendingIntent)
        .build()
      manager.notify(summaryId, summary)
    }

    fun ensureChannels(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      try {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_MESSAGES) == null) {
          manager.createNotificationChannel(
            NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH).apply {
              description = "Encrypted direct messages and replies"
              enableVibration(true)
              enableLights(true)
              lightColor = Color.WHITE
              setShowBadge(true)
            }
          )
        }
        if (manager.getNotificationChannel(CHANNEL_REQUESTS) == null) {
          manager.createNotificationChannel(
            NotificationChannel(
              CHANNEL_REQUESTS,
              "Friend Requests",
              NotificationManager.IMPORTANCE_HIGH
            ).apply {
              description = "Incoming friend and message requests"
              enableVibration(true)
              enableLights(true)
              lightColor = Color.WHITE
              setShowBadge(true)
            }
          )
        }
        if (manager.getNotificationChannel(CHANNEL_SOCIAL) == null) {
          manager.createNotificationChannel(
            NotificationChannel(CHANNEL_SOCIAL, "Friend Updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
              description = "Accepted requests and account notifications"
              enableVibration(false)
              setShowBadge(true)
            }
          )
        }
      } catch (e: Exception) {
        Log.w(TAG, "Failed to ensure notification channels: ${e.message}")
      }
    }

    fun getCachedToken(context: Context): String {
      return context.getSharedPreferences(PREFS_FCM, Context.MODE_PRIVATE)
        .getString(KEY_FCM_TOKEN, "") ?: ""
    }

    fun saveToken(context: Context, token: String) {
      context.getSharedPreferences(PREFS_FCM, Context.MODE_PRIVATE)
        .edit()
        .putString(KEY_FCM_TOKEN, token)
        .apply()
    }

    fun clearToken(context: Context) {
      context.getSharedPreferences(PREFS_FCM, Context.MODE_PRIVATE)
        .edit()
        .remove(KEY_FCM_TOKEN)
        .apply()
    }

    fun hasNotificationPermission(context: Context): Boolean {
      val enabled = try {
        NotificationManagerCompat.from(context).areNotificationsEnabled()
      } catch (_: Exception) {
        false
      }
      if (!enabled) return false
      return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        ContextCompat.checkSelfPermission(
          context,
          android.Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
      } else {
        true
      }
    }

    private fun shouldDisplayNotification(context: Context, category: String, target: String): Boolean {
      val raw = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE)
        .getString(KEY_NOTIF_JSON, null) ?: return true
      return try {
        val obj = JSONObject(raw)
        if (!obj.optBoolean("enabled", true)) return false
        when (category) {
          "message" -> {
            if (!obj.optBoolean("messagesEnabled", true)) return false
            val mutedArr = obj.optJSONArray("mutedConversationIds") ?: JSONArray()
            for (i in 0 until mutedArr.length()) {
              if (mutedArr.optString(i) == target && target.isNotEmpty()) return false
            }
            true
          }
          "friend_request_received" -> obj.optBoolean("friendRequestsEnabled", true)
          "friend_request_accepted", "friend_request_sent", "friend_request_declined" ->
            obj.optBoolean("requestUpdatesEnabled", true)
          else -> true
        }
      } catch (_: Exception) {
        true
      }
    }
  }

  override fun onNewToken(token: String) {
    super.onNewToken(token)
    val clean = token.trim()
    if (clean.isEmpty()) return
    saveToken(applicationContext, clean)
    Log.i(TAG, "FCM token refreshed (len=${clean.length})")
    MainActivity.emitFcmTokenIfActive(clean)
  }

  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    super.onMessageReceived(remoteMessage)
    val data = remoteMessage.data
    if (data.isEmpty()) return

    val category = (data["category"] ?: "message").trim().lowercase()
    val rawTarget = (data["target"] ?: data["conversationId"] ?: "").trim()
    val safeTarget = if (TARGET_PATTERN.matches(rawTarget)) rawTarget else ""

    if (!shouldDisplayNotification(applicationContext, category, safeTarget)) {
      Log.i(TAG, "Skipped push by user prefs (category=$category)")
      return
    }

    if (!hasNotificationPermission(applicationContext)) {
      Log.w(TAG, "POST_NOTIFICATIONS not granted; dropping push alert")
      return
    }

    // If the app is actively foregrounded & viewing that exact conversation, let the in-app UI handle it
    if (
      category == "message" &&
      safeTarget.isNotEmpty() &&
      MainActivity.isForegroundOnConversation(safeTarget)
    ) {
      return
    }

    ensureChannels(applicationContext)

    val title = (data["title"] ?: "Nexus").trim().take(120).ifEmpty { "Nexus" }
    val body = (data["body"] ?: "New notification").trim().take(500)
    val sentAtMs = data["sentAtMs"]?.toLongOrNull()?.takeIf { it > 1_600_000_000_000L }
      ?: remoteMessage.sentTime.takeIf { it > 1_600_000_000_000L }
      ?: System.currentTimeMillis()
    val messageId = (data["messageId"] ?: remoteMessage.messageId ?: "").trim()

    val channelId = when (category) {
      "friend_request_received" -> CHANNEL_REQUESTS
      "friend_request_accepted", "friend_request_sent", "friend_request_declined", "system" -> CHANNEL_SOCIAL
      else -> CHANNEL_MESSAGES
    }
    val notifCategory = when (category) {
      "friend_request_received", "friend_request_accepted", "friend_request_sent", "friend_request_declined" ->
        NotificationCompat.CATEGORY_SOCIAL
      "system" -> NotificationCompat.CATEGORY_STATUS
      else -> NotificationCompat.CATEGORY_MESSAGE
    }
    val priority = if (channelId == CHANNEL_SOCIAL) {
      NotificationCompat.PRIORITY_DEFAULT
    } else {
      NotificationCompat.PRIORITY_HIGH
    }
    val smallIcon = if (category.startsWith("friend_request")) {
      android.R.drawable.ic_menu_add
    } else {
      android.R.drawable.stat_notify_chat
    }

    val notificationId = computeNotificationId(category, safeTarget, sentAtMs, messageId)
    val groupKey = "nexus_${category}_${safeTarget.ifEmpty { "general" }}"

    val openIntent = Intent(applicationContext, MainActivity::class.java).apply {
      action = ACTION_OPEN_CONVERSATION
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
      if (safeTarget.isNotEmpty()) {
        putExtra(EXTRA_CONVERSATION_ID, safeTarget)
      }
    }

    val pendingIntent = PendingIntent.getActivity(
      applicationContext,
      notificationId,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val builder = NotificationCompat.Builder(applicationContext, channelId)
      .setSmallIcon(smallIcon)
      .setContentTitle(title)
      .setContentText(body)
      .setColor(NOTIFICATION_ACCENT_COLOR)
      .setCategory(notifCategory)
      .setPriority(priority)
      .setWhen(sentAtMs)
      .setShowWhen(true)
      .setGroup(groupKey)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setAutoCancel(true)
      .setContentIntent(pendingIntent)

    if (body.isNotEmpty()) {
      builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
    }

    try {
      val manager = NotificationManagerCompat.from(applicationContext)
      manager.notify(notificationId, builder.build())
      postGroupSummary(
        context = applicationContext,
        manager = manager,
        channelId = channelId,
        groupKey = groupKey,
        safeTarget = safeTarget,
        notifCategory = notifCategory,
        smallIcon = smallIcon,
        title = title,
        timestampMs = sentAtMs
      )
      Log.i(TAG, "Posted background FCM notification (category=$category, id=$notificationId)")
    } catch (e: SecurityException) {
      Log.w(TAG, "FCM notify denied: ${e.message}")
    } catch (e: Exception) {
      Log.w(TAG, "FCM notify failed: ${e.message}")
    }
  }
}
