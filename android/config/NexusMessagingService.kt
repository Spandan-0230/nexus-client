package com.spandan.nexus

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import androidx.core.content.LocusIdCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.File
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject

/**
 * Receives high-priority data-only FCM messages even when Nexus is backgrounded,
 * swiped away, or the device is locked:
 * - Immediately acks delivery (`POST /api/push/ack-delivered`) with HMAC token so senders
 *   get instant double grey ticks (`✓✓`) without opening the app.
 * - Decrypts E2EE preview envelopes locally on-device using hardware-backed Android Keystore
 *   wrapped conversation keys (zero plaintext ever touches Vercel or FCM).
 * - Deduplicates against in-app notifications via `nexus_notif_delivered`.
 * - Renders crisp circular monochrome avatar badges matching Desktop WinRT toasts.
 */
class NexusMessagingService : FirebaseMessagingService() {
  companion object {
    const val TAG = "NexusFCM"
    const val PREFS_FCM = "nexus_fcm_prefs"
    const val KEY_FCM_TOKEN = "fcm_token"
    const val PREFS_NOTIF = "nexus_notif_prefs"
    const val KEY_NOTIF_JSON = "prefs_json"
    const val PREFS_NOTIF_KEYS = "nexus_notif_keys"
    const val PREFS_NOTIF_AVATARS = "nexus_notif_avatars"
    const val PREFS_DELIVERED = "nexus_notif_delivered"
    private const val KEY_DELIVERED_LIST = "ids"
    private const val MAX_DELIVERED_IDS = 200
    private const val KEYSTORE_ALIAS = "NexusNotifKeyV1"
    private const val ACK_ENDPOINT = "https://nexus-client-eta.vercel.app/api/push/ack-delivered"

    const val CHANNEL_MESSAGES = "nexus_messages"
    const val CHANNEL_REQUESTS = "nexus_friend_requests"
    const val CHANNEL_SOCIAL = "nexus_social"
    const val GROUP_DMS = "nexus_group_dms"
    const val PREFS_DM_CHANNELS = "nexus_dm_channel_names"

    const val ACTION_OPEN_CONVERSATION = "com.spandan.nexus.OPEN_CONVERSATION"
    const val EXTRA_CONVERSATION_ID = "conversationId"
    const val EXTRA_LAUNCH_NONCE = "launchNonce"
    private const val PREFS_LAUNCH_NONCE = "nexus_launch_nonce"
    private const val KEY_LAUNCH_NONCE = "nonce"
    private val DELIVERED_LOCK = Any()
    private val NONCE_LOCK = Any()
    @Volatile private var cachedLaunchNonce: String? = null

    fun getOrCreateLaunchNonce(context: Context): String {
      val mem = cachedLaunchNonce
      if (!mem.isNullOrEmpty() && mem.length >= 32) return mem
      synchronized(NONCE_LOCK) {
        val recheck = cachedLaunchNonce
        if (!recheck.isNullOrEmpty() && recheck.length >= 32) return recheck
        val prefs = context.getSharedPreferences(PREFS_LAUNCH_NONCE, Context.MODE_PRIVATE)
        val existing = prefs.getString(KEY_LAUNCH_NONCE, null)
        if (!existing.isNullOrEmpty() && existing.length >= 32) {
          cachedLaunchNonce = existing
          return existing
        }
        val bytes = ByteArray(24)
        java.security.SecureRandom().nextBytes(bytes)
        val created = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(KEY_LAUNCH_NONCE, created).commit()
        cachedLaunchNonce = created
        return created
      }
    }

    private const val NOTIFICATION_ACCENT_COLOR = 0xFF17171B.toInt()
    const val DEFAULT_NOTIFICATION_ID = 2000
    private val TARGET_PATTERN = Regex("^[a-zA-Z0-9_:-]{1,260}$")
    private val KEYSTORE_LOCK = Any()
    private val AVATAR_LOCK = Any()
    private const val PREFS_NOTIF_META = "nexus_notif_meta"
    private const val KEY_NOTIF_EPOCH = "notif_epoch"

    fun getNotifEpoch(context: Context): Long {
      return context.getSharedPreferences(PREFS_NOTIF_META, Context.MODE_PRIVATE)
        .getLong(KEY_NOTIF_EPOCH, 0L)
    }

    fun bumpNotifEpoch(context: Context): Long {
      synchronized(KEYSTORE_LOCK) {
        val prefs = context.getSharedPreferences(PREFS_NOTIF_META, Context.MODE_PRIVATE)
        val next = prefs.getLong(KEY_NOTIF_EPOCH, 0L) + 1L
        prefs.edit().putLong(KEY_NOTIF_EPOCH, next).commit()
        return next
      }
    }
    private val GROUP_SENDER_PREFIX_RE = Regex("^@([A-Za-z0-9_.-]{1,32}):\\s*([\\s\\S]*)$")

    fun isDebugBuild(context: Context): Boolean {
      return (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    }

    private fun stripLeadingSenderPrefix(body: String, sender: String): String {
      val trimmedBody = body.trim()
      val cleanSender = sender.trim().removePrefix("@").trim()
      if (cleanSender.isNotEmpty()) {
        val escaped = Regex.escape(cleanSender)
        val exactRe = Regex("^@?$escaped:\\s*", RegexOption.IGNORE_CASE)
        val exactStripped = trimmedBody.replaceFirst(exactRe, "").trim()
        if (exactStripped != trimmedBody) {
          return exactStripped
        }
      }

      // Also handle display-name vs @handle mismatch (e.g. sender="Alice Smith", body="@alice: ...")
      // only when the token clearly aligns with sender or the body is the server placeholder.
      val match = GROUP_SENDER_PREFIX_RE.matchEntire(trimmedBody)
      if (match != null) {
        val token = match.groupValues[1].trim().lowercase()
        val rest = match.groupValues[2].trim()
        val compactSender = cleanSender.lowercase().replace(Regex("\\s+"), "")
        val tokenMatchesSender = token.length >= 3 && compactSender.isNotEmpty() && (
          compactSender.startsWith(token) || token.startsWith(compactSender)
        )
        if (tokenMatchesSender || rest == "New encrypted message") {
          return rest
        }
      }
      return trimmedBody
    }

    /**
     * Resolves a clean (senderName, body) pair for group DM notifications without double
     * `@sender:` prefixes or falling back to the group title as the sender person.
     */
    fun normalizeGroupNotificationText(
      rawBody: String,
      rawSender: String,
      groupTitle: String
    ): Pair<String, String> {
      val trimmedBody = rawBody.trim()
      val trimmedSender = rawSender.trim().removePrefix("@").trim()
      val trimmedGroup = groupTitle.trim()

      val senderIsSeparate = trimmedSender.isNotEmpty() &&
        !trimmedSender.equals(trimmedGroup, ignoreCase = true)

      if (senderIsSeparate) {
        val cleanBody = stripLeadingSenderPrefix(trimmedBody, trimmedSender)
        return Pair(trimmedSender, cleanBody.ifEmpty { "New encrypted message" })
      }

      // Legacy callers (e.g. 6-arg JS bridge) embed "@sender: preview" inside body.
      val match = GROUP_SENDER_PREFIX_RE.matchEntire(trimmedBody)
      if (match != null) {
        val parsedSender = match.groupValues[1].trim()
        val parsedBody = match.groupValues[2].trim().ifEmpty { "New encrypted message" }
        return Pair(parsedSender.ifEmpty { trimmedGroup.ifEmpty { "Nexus" } }, parsedBody)
      }

      return Pair(trimmedSender.ifEmpty { trimmedGroup.ifEmpty { "Nexus" } }, trimmedBody)
    }

    fun shouldPostGroupSummary(context: Context, category: String, groupKey: String): Boolean {
      if (category == "message" || category == "group_message") return false
      val isFriendReq = category == "friend_request_received" ||
        category == "friend_request_accepted" ||
        category == "friend_request_declined" ||
        category == "friend_request_sent"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        return try {
          val nm = context.getSystemService(NotificationManager::class.java) ?: return false
          val count = nm.activeNotifications.count { sbn ->
            sbn.notification.group == groupKey &&
              (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY) == 0
          }
          count >= 2
        } catch (_: Exception) {
          !isFriendReq
        }
      }
      return !isFriendReq
    }

    private val AVATAR_PALETTES = arrayOf(
      intArrayOf(0xFF3E424D.toInt(), 0xFF1E2026.toInt()),
      intArrayOf(0xFF313D4E.toInt(), 0xFF19202A.toInt()),
      intArrayOf(0xFF42364B.toInt(), 0xFF201A26.toInt()),
      intArrayOf(0xFF30423E.toInt(), 0xFF182220.toInt()),
      intArrayOf(0xFF473F34.toInt(), 0xFF221E18.toInt()),
      intArrayOf(0xFF363850.toInt(), 0xFF1A1B28.toInt())
    )

    fun resolveSubText(category: String): String = when (category) {
      "message" -> "Friends"
      "group_message" -> "Groups"
      "friend_request_received" -> "Friends · Requests"
      "friend_request_accepted", "friend_request_sent", "friend_request_declined" -> "Friends"
      else -> "System"
    }

    private fun hashSeed(input: String): Int {
      var h = 2166136261L
      for (ch in input) {
        h = h xor ch.code.toLong()
        h = (h * 16777619L) and 0xFFFFFFFFL
      }
      return (h and 0x7FFFFFFFL).toInt()
    }

    private fun sha256Short(input: String): String {
      return MessageDigest.getInstance("SHA-256")
        .digest(input.toByteArray(Charsets.UTF_8))
        .take(8)
        .joinToString("") { "%02x".format(it) }
    }

    private fun dmChannelIdFor(convId: String): String = "nexus_dm_${sha256Short(convId)}"

    private fun avatarFileFor(context: Context, convId: String): File {
      val dir = File(context.filesDir, "notif_avatars").apply { mkdirs() }
      return File(dir, "${sha256Short(convId)}.bin")
    }

    fun saveConversationAvatar(context: Context, convId: String, avatarDataUrl: String) {
      if (!TARGET_PATTERN.matches(convId)) return
      val clean = avatarDataUrl.trim()
      synchronized(AVATAR_LOCK) {
        val startEpoch = getNotifEpoch(context)
        val file = avatarFileFor(context, convId)
        if (clean.isEmpty()) {
          try { file.delete() } catch (_: Exception) {}
          context.getSharedPreferences(PREFS_NOTIF_AVATARS, Context.MODE_PRIVATE).edit().remove(convId).apply()
          return
        }
        if (
          clean.length in 32..80_000 &&
          (clean.startsWith("data:image/webp;base64,", ignoreCase = true) ||
            clean.startsWith("data:image/jpeg;base64,", ignoreCase = true) ||
            clean.startsWith("data:image/png;base64,", ignoreCase = true))
        ) {
          var tmp: File? = null
          try {
            val commaIdx = clean.indexOf(',')
            if (commaIdx > 0) {
              val bytes = Base64.decode(clean.substring(commaIdx + 1), Base64.DEFAULT)
              if (bytes.isNotEmpty() && bytes.size <= 64 * 1024) {
                val parent = file.parentFile ?: return
                parent.mkdirs()
                tmp = File.createTempFile("av_", ".tmp", parent)
                tmp.writeBytes(bytes)
                if (getNotifEpoch(context) == startEpoch && tmp.renameTo(file)) {
                  // Remove legacy SharedPreferences copy once migrated to file storage.
                  context.getSharedPreferences(PREFS_NOTIF_AVATARS, Context.MODE_PRIVATE).edit().remove(convId).apply()
                }
              }
            }
          } catch (_: Exception) {
            // Ignore malformed avatar payloads
          } finally {
            try { tmp?.delete() } catch (_: Exception) {}
          }
        }
      }
    }

    fun loadConversationAvatar(context: Context, convId: String): String? {
      if (!TARGET_PATTERN.matches(convId)) return null
      val file = avatarFileFor(context, convId)
      if (file.exists() && file.length() in 1..(64 * 1024)) {
        return try {
          "data:image/png;base64,${Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)}"
        } catch (_: Exception) {
          null
        }
      }
      return context.getSharedPreferences(PREFS_NOTIF_AVATARS, Context.MODE_PRIVATE)
        .getString(convId, null)
    }

    fun loadConversationDisplayName(context: Context, convId: String): String? {
      if (convId.isEmpty()) return null
      return context.getSharedPreferences(PREFS_DM_CHANNELS, Context.MODE_PRIVATE)
        .getString(convId, null)
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
    }

    /**
     * Renders a crisp 256×256 subtly rounded square avatar (16% corner radius, hairline border).
     * Uses the cached real user PFP bitmap when available, falling back to the initial avatar.
     */
    fun renderAvatarBitmap(label: String, category: String, avatarDataUrl: String? = null): Bitmap {
      val size = 256
      val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bmp)
      val half = size * 0.5f

      val clean = label.trim().removePrefix("@")
      val initial = (clean.firstOrNull() ?: 'N').uppercaseChar().toString()
      val palette = AVATAR_PALETTES[hashSeed(clean.lowercase().ifEmpty { "nexus" }) % AVATAR_PALETTES.size]

      val cornerRadius = size * 0.16f
      val rect = RectF(0f, 0f, size.toFloat(), size.toFloat())

      if (!avatarDataUrl.isNullOrEmpty() && category != "system") {
        try {
          val commaIdx = avatarDataUrl.indexOf(',')
          if (commaIdx > 0 && avatarDataUrl.startsWith("data:image/")) {
            val rawBytes = Base64.decode(avatarDataUrl.substring(commaIdx + 1), Base64.DEFAULT)
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, boundsOpts)
            if (boundsOpts.outWidth > 0 && boundsOpts.outHeight > 0 && boundsOpts.outWidth <= 4096 && boundsOpts.outHeight <= 4096) {
              var sample = 1
              while (boundsOpts.outWidth / sample > size * 2 && boundsOpts.outHeight / sample > size * 2) {
                sample *= 2
              }
              val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
              val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
              if (decoded != null && decoded.width > 0 && decoded.height > 0) {
                val side = minOf(decoded.width, decoded.height)
                val sx = (decoded.width - side) / 2
                val sy = (decoded.height - side) / 2
                val square = Bitmap.createBitmap(decoded, sx, sy, side, side)
                val scaled = Bitmap.createScaledBitmap(square, size, size, true)
                val imgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                  shader = BitmapShader(scaled, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                }
                canvas.drawRoundRect(rect, cornerRadius, cornerRadius, imgPaint)
                val borderStroke = size * 0.014f
                val borderHalf = borderStroke * 0.5f
                val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                  style = Paint.Style.STROKE
                  strokeWidth = borderStroke
                  color = 0x2EFFFFFF
                }
                canvas.drawRoundRect(
                  RectF(borderHalf, borderHalf, size - borderHalf, size - borderHalf),
                  cornerRadius - borderHalf,
                  cornerRadius - borderHalf,
                  borderPaint
                )
                if (square !== decoded) square.recycle()
                if (scaled !== square) scaled.recycle()
                decoded.recycle()
                return bmp
              }
            }
          }
        } catch (_: Exception) {
          // Fall through cleanly to crisp initial avatar
        }
      }
      val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = if (category == "system") {
          LinearGradient(0f, 0f, size.toFloat(), size.toFloat(), 0xFF23242B.toInt(), 0xFF0A0A0D.toInt(), Shader.TileMode.CLAMP)
        } else {
          LinearGradient(0f, 0f, size.toFloat(), size.toFloat(), palette[0], palette[1], Shader.TileMode.CLAMP)
        }
      }
      canvas.drawRoundRect(rect, cornerRadius, cornerRadius, fillPaint)

      val borderStroke = size * 0.014f
      val borderHalf = borderStroke * 0.5f
      val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = borderStroke
        color = 0x28FFFFFF
      }
      canvas.drawRoundRect(
        RectF(borderHalf, borderHalf, size - borderHalf, size - borderHalf),
        cornerRadius - borderHalf,
        cornerRadius - borderHalf,
        borderPaint
      )

      if (category == "system") {
        val inset = size * 0.28f
        val markPath = Path().apply {
          moveTo(inset, size - inset)
          lineTo(inset, inset)
          lineTo(size - inset, size - inset)
          lineTo(size - inset, inset)
        }
        val markPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
          style = Paint.Style.STROKE
          color = 0xFFF7F7FA.toInt()
          strokeWidth = size * 0.105f
          strokeCap = Paint.Cap.ROUND
          strokeJoin = Paint.Join.ROUND
        }
        canvas.drawPath(markPath, markPaint)
        return bmp
      }

      val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFFF7F7FA.toInt()
        textAlign = Paint.Align.LEFT
        typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
        textSize = size * 0.48f
      }
      val bounds = Rect()
      textPaint.getTextBounds(initial, 0, initial.length, bounds)
      canvas.drawText(
        initial,
        half - bounds.exactCenterX(),
        half - bounds.exactCenterY(),
        textPaint
      )
      return bmp
    }

    /**
     * Promotes message/request notifications to true Android 11–15 Conversation notifications
     * via a long-lived dynamic shortcut + MessagingStyle + LocusId, rendering the sender's large
     * avatar on the left in BOTH collapsed and expanded states (matching WhatsApp/Messages UI).
     */
    fun applyNotificationStyle(
      context: Context,
      builder: NotificationCompat.Builder,
      category: String,
      title: String,
      body: String,
      senderName: String,
      target: String,
      sentAtMs: Long,
      avatarBmp: Bitmap,
      openIntent: Intent
    ) {
      if (category == "system") {
        if (body.isNotEmpty()) {
          builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }
        return
      }
      val isGroup = category == "group_message"
      val displaySender: String
      val messageBody: String
      if (isGroup) {
        val normalized = normalizeGroupNotificationText(body, senderName, title)
        displaySender = normalized.first.ifBlank { "Nexus" }
        messageBody = normalized.second
      } else {
        displaySender = title.ifBlank { "Nexus" }
        messageBody = body
      }
      val safeKey = target.ifEmpty {
        displaySender.lowercase().replace(Regex("[^a-z0-9_:-]"), "_").ifEmpty { "general" }
      }
      val shortcutId = "nexus_conv_${sha256Short(safeKey)}"
      val senderKey = if (isGroup) {
        "${shortcutId}_${sha256Short(displaySender.lowercase())}"
      } else {
        shortcutId
      }
      val avatarIcon = IconCompat.createWithBitmap(avatarBmp)
      val senderPerson = Person.Builder()
        .setName(displaySender)
        .setKey(senderKey)
        .setIcon(avatarIcon)
        .setImportant(true)
        .build()

      try {
        val shortcutIntent = Intent(openIntent).apply {
          if (action.isNullOrEmpty()) action = ACTION_OPEN_CONVERSATION
        }
        val shortcut = ShortcutInfoCompat.Builder(context, shortcutId)
          .setShortLabel(if (isGroup) title.ifBlank { displaySender } else displaySender)
          .setLongLived(true)
          .setCategories(setOf("android.shortcut.conversation"))
          .setPerson(senderPerson)
          .setIcon(avatarIcon)
          .setIntent(shortcutIntent)
          .build()
        ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)
        builder
          .setShortcutId(shortcutId)
          .setLocusId(LocusIdCompat(shortcutId))
      } catch (e: Exception) {
        Log.w(TAG, "Dynamic conversation shortcut skipped: ${e.message}")
      }

      val selfPerson = Person.Builder().setName("You").build()
      val style = NotificationCompat.MessagingStyle(selfPerson)
        .addMessage(messageBody.ifEmpty { "New notification" }, sentAtMs, senderPerson)
      if (isGroup) {
        style.setConversationTitle(title).setGroupConversation(true)
      }
      builder
        .addPerson(senderPerson)
        .setStyle(style)
    }

    private fun getOrCreateKeystoreKey(): SecretKey? {
      synchronized(KEYSTORE_LOCK) {
        return try {
          val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
          val existing = ks.getKey(KEYSTORE_ALIAS, null) as? SecretKey
          if (existing != null) return existing
          val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
          val spec = KeyGenParameterSpec.Builder(
            KEYSTORE_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
          )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
          gen.init(spec)
          gen.generateKey()
        } catch (e: Exception) {
          Log.w(TAG, "Keystore key unavailable: ${e.message}")
          null
        }
      }
    }

    fun saveConversationKey(context: Context, convId: String, rawKeyBase64: String) {
      if (!TARGET_PATTERN.matches(convId)) return
      val trimmedB64 = rawKeyBase64.trim()
      if (trimmedB64.isEmpty() || trimmedB64.length > 128) return
      val rawKey = try {
        Base64.decode(trimmedB64, Base64.DEFAULT)
      } catch (_: Exception) {
        return
      }
      if (rawKey.size != 32) return
      try {
        val startEpoch = getNotifEpoch(context)
        synchronized(KEYSTORE_LOCK) {
          if (getNotifEpoch(context) != startEpoch) return
          val master = getOrCreateKeystoreKey() ?: return
          val cipher = Cipher.getInstance("AES/GCM/NoPadding")
          cipher.init(Cipher.ENCRYPT_MODE, master)
          cipher.updateAAD(convId.toByteArray(Charsets.UTF_8))
          val wrapped = cipher.doFinal(rawKey)
          if (getNotifEpoch(context) != startEpoch) return
          val ivB64 = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
          val ctB64 = Base64.encodeToString(wrapped, Base64.NO_WRAP)
          context.getSharedPreferences(PREFS_NOTIF_KEYS, Context.MODE_PRIVATE)
            .edit()
            .putString(convId, "v2:$ivB64:$ctB64")
            .commit()
        }
      } catch (e: Exception) {
        Log.w(TAG, "Failed wrapping conv key: ${e.message}")
      } finally {
        rawKey.fill(0)
      }
    }

    fun clearAllNotificationState(context: Context) {
      synchronized(KEYSTORE_LOCK) {
        val prefs = context.getSharedPreferences(PREFS_NOTIF_META, Context.MODE_PRIVATE)
        prefs.edit().putLong(KEY_NOTIF_EPOCH, prefs.getLong(KEY_NOTIF_EPOCH, 0L) + 1L).commit()
        context.getSharedPreferences(PREFS_NOTIF_KEYS, Context.MODE_PRIVATE).edit().clear().commit()
        try {
          val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
          if (ks.containsAlias(KEYSTORE_ALIAS)) {
            ks.deleteEntry(KEYSTORE_ALIAS)
          }
        } catch (_: Exception) {
          // Non-fatal
        }
      }
      synchronized(AVATAR_LOCK) {
        context.getSharedPreferences(PREFS_NOTIF_AVATARS, Context.MODE_PRIVATE).edit().clear().commit()
        try {
          File(context.filesDir, "notif_avatars").deleteRecursively()
        } catch (_: Exception) {
          // Non-fatal
        }
      }
      synchronized(DELIVERED_LOCK) {
        context.getSharedPreferences(PREFS_DELIVERED, Context.MODE_PRIVATE).edit().clear().commit()
      }
      context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE).edit().clear().commit()
      context.getSharedPreferences("nexus_updater", Context.MODE_PRIVATE).edit().clear().commit()
      context.getSharedPreferences("nexus_camera", Context.MODE_PRIVATE).edit().clear().commit()
      try {
        File(context.cacheDir, "camera").deleteRecursively()
      } catch (_: Exception) {
        // Non-fatal
      }
      try {
        File(context.cacheDir, "updates/nexus-update.apk").delete()
      } catch (_: Exception) {
        // Non-fatal
      }
      val dmPrefs = context.getSharedPreferences(PREFS_DM_CHANNELS, Context.MODE_PRIVATE)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        try {
          val manager = context.getSystemService(NotificationManager::class.java)
          if (manager != null) {
            for (ch in manager.notificationChannels) {
              if (ch.id.startsWith("nexus_dm_")) {
                manager.deleteNotificationChannel(ch.id)
              }
            }
          }
        } catch (_: Exception) {
          // Non-fatal
        }
      }
      dmPrefs.edit().clear().apply()
      try {
        ShortcutManagerCompat.removeAllDynamicShortcuts(context)
      } catch (_: Exception) {
        // Non-fatal
      }
    }

    private fun decryptPreviewLocally(context: Context, convId: String, ivB64: String, ctB64: String): String? {
      if (!TARGET_PATTERN.matches(convId) || ivB64.isEmpty() || ctB64.isEmpty()) return null
      val stored = context.getSharedPreferences(PREFS_NOTIF_KEYS, Context.MODE_PRIVATE)
        .getString(convId, null) ?: return null
      val parts = stored.split(":")
      val isV2 = parts.size == 3 && parts[0] == "v2"
      if (!isV2 && parts.size != 2) return null

      var convKeyBytes: ByteArray? = null
      return try {
        val master = getOrCreateKeystoreKey() ?: return null
        val wrapIv = Base64.decode(if (isV2) parts[1] else parts[0], Base64.NO_WRAP)
        val wrapCt = Base64.decode(if (isV2) parts[2] else parts[1], Base64.NO_WRAP)
        val unwrapCipher = Cipher.getInstance("AES/GCM/NoPadding")
        unwrapCipher.init(Cipher.DECRYPT_MODE, master, GCMParameterSpec(128, wrapIv))
        if (isV2) {
          unwrapCipher.updateAAD(convId.toByteArray(Charsets.UTF_8))
        }
        convKeyBytes = unwrapCipher.doFinal(wrapCt)
        if (convKeyBytes.size != 32) return null

        val msgIv = Base64.decode(ivB64, Base64.DEFAULT)
        val msgCt = Base64.decode(ctB64, Base64.DEFAULT)
        val msgCipher = Cipher.getInstance("AES/GCM/NoPadding")
        msgCipher.init(
          Cipher.DECRYPT_MODE,
          SecretKeySpec(convKeyBytes, "AES"),
          GCMParameterSpec(128, msgIv)
        )
        val plain = String(msgCipher.doFinal(msgCt), Charsets.UTF_8)
        val obj = JSONObject(plain)
        obj.optString("text", "").replace(Regex("\\s+"), " ").trim().takeIf { it.isNotEmpty() }
      } catch (e: Exception) {
        Log.w(TAG, "Local preview decrypt skipped: ${e.message}")
        null
      } finally {
        convKeyBytes?.fill(0)
      }
    }

    fun recordDeliveredNotifId(
      context: Context,
      convId: String,
      messageId: String,
      sentAtMs: Long,
      category: String = "message"
    ) {
      val cleanConv = convId.trim()
      if (cleanConv.isEmpty()) return
      val entryKey = when (category) {
        "friend_request_received" -> "req-in:$cleanConv"
        "friend_request_accepted" -> "req-acc:$cleanConv"
        "friend_request_declined" -> "req-dec:$cleanConv"
        else -> {
          if (messageId.isEmpty()) return
          "$cleanConv:$messageId"
        }
      }
      synchronized(DELIVERED_LOCK) {
        try {
          val prefs = context.getSharedPreferences(PREFS_DELIVERED, Context.MODE_PRIVATE)
          val arr = try {
            JSONArray(prefs.getString(KEY_DELIVERED_LIST, "[]"))
          } catch (_: Exception) {
            JSONArray()
          }
          val next = JSONArray()
          for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            if (obj.optString("k") == entryKey) continue
            next.put(obj)
          }
          next.put(
            JSONObject()
              .put("k", entryKey)
              .put("c", cleanConv)
              .put("cat", category)
              .put("t", sentAtMs)
          )
          val trimmed = JSONArray()
          val start = (next.length() - MAX_DELIVERED_IDS).coerceAtLeast(0)
          for (i in start until next.length()) {
            trimmed.put(next.get(i))
          }
          prefs.edit().putString(KEY_DELIVERED_LIST, trimmed.toString()).commit()
        } catch (_: Exception) {
          // Non-fatal
        }
      }
    }

    fun consumeDeliveredNotifIds(context: Context): String {
      synchronized(DELIVERED_LOCK) {
        val prefs = context.getSharedPreferences(PREFS_DELIVERED, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_DELIVERED_LIST, "[]") ?: "[]"
        if (raw != "[]") {
          prefs.edit().putString(KEY_DELIVERED_LIST, "[]").commit()
        }
        return raw
      }
    }

    private fun postDeliveryAck(
      recipientUid: String,
      conversationId: String,
      messageId: String,
      sentAtMs: Long,
      token: String,
      includeConvInLog: Boolean
    ) {
      if (recipientUid.isEmpty() || conversationId.isEmpty() || messageId.isEmpty() || token.length != 64) {
        return
      }
      var conn: HttpURLConnection? = null
      try {
        val body = JSONObject()
          .put("recipientUid", recipientUid)
          .put("conversationId", conversationId)
          .put("messageId", messageId)
          .put("sentAtMs", sentAtMs)
          .put("token", token)
          .toString()

        conn = (URL(ACK_ENDPOINT).openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          doOutput = true
          // Bounded under 4.5s total so running after manager.notify() keeps FCM's wake lock alive.
          connectTimeout = 2000
          readTimeout = 2500
          setRequestProperty("Content-Type", "application/json")
        }
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
          writer.write(body)
          writer.flush()
        }
        val code = conn.responseCode
        if (includeConvInLog) {
          Log.i(TAG, "Background delivery ack HTTP $code (conv=$conversationId)")
        } else {
          Log.i(TAG, "Background delivery ack HTTP $code")
        }
      } catch (e: Exception) {
        Log.w(TAG, "Background delivery ack skipped: ${e.message}")
      } finally {
        conn?.disconnect()
      }
    }

    fun computeNotificationId(
      category: String,
      target: String,
      sentAtMs: Long,
      messageId: String = "",
      conversationId: String = ""
    ): Int {
      // Friend-request lifecycle notifications map to a stable ID per (category, conversationId|target)
      // so retries replace their own card without different senders overwriting each other.
      val seed = when (category) {
        "friend_request_received",
        "friend_request_accepted",
        "friend_request_declined",
        "friend_request_sent" -> {
          val scope = conversationId.trim().ifEmpty { target }
          "$category:$scope"
        }
        else -> {
          val key = messageId.trim().ifEmpty { sentAtMs.toString() }
          "$category:$target:$key"
        }
      }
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
        putExtra(EXTRA_LAUNCH_NONCE, getOrCreateLaunchNonce(context))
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

    fun ensureDmChannelGroup(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      try {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannelGroup(NotificationChannelGroup(GROUP_DMS, "Direct Messages"))
      } catch (e: Exception) {
        Log.w(TAG, "Failed to create DM channel group: ${e.message}")
      }
    }

    /**
     * Registers or updates a dedicated per-person Android NotificationChannel under
     * the "Direct Messages" group so users can toggle alerts/sounds per contact in
     * Android System Settings -> Apps -> Nexus -> Notifications.
     */
    fun getOrCreateConversationChannel(
      context: Context,
      conversationId: String,
      displayName: String = ""
    ): String {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return CHANNEL_MESSAGES
      val cleanId = conversationId.trim()
      if (cleanId.isEmpty() || !TARGET_PATTERN.matches(cleanId)) return CHANNEL_MESSAGES
      if (cleanId == "me" || cleanId.startsWith("friends:") || cleanId.startsWith("app:")) {
        return CHANNEL_SOCIAL
      }
      val channelId = dmChannelIdFor(cleanId)
      val prefs = context.getSharedPreferences(PREFS_DM_CHANNELS, Context.MODE_PRIVATE)
      val cleanName = displayName.trim().take(48).ifEmpty { prefs.getString(cleanId, "") ?: "" }
      if (cleanName.isNotEmpty()) {
        prefs.edit().putString(cleanId, cleanName).apply()
      }
      val finalLabel = cleanName.ifEmpty { "Direct Message" }
      try {
        ensureDmChannelGroup(context)
        val manager = context.getSystemService(NotificationManager::class.java) ?: return CHANNEL_MESSAGES
        val existing = manager.getNotificationChannel(channelId)
        if (existing == null || existing.name?.toString() != finalLabel) {
          manager.createNotificationChannel(
            NotificationChannel(channelId, finalLabel, NotificationManager.IMPORTANCE_HIGH).apply {
              group = GROUP_DMS
              description = "Messages from $finalLabel"
              enableVibration(true)
              enableLights(true)
              lightColor = Color.WHITE
              setShowBadge(true)
            }
          )
        }
        return channelId
      } catch (e: Exception) {
        if (isDebugBuild(context)) {
          Log.w(TAG, "Failed to create DM channel for $cleanId: ${e.message}")
        } else {
          Log.w(TAG, "Failed to create DM channel: ${e.message}")
        }
        return CHANNEL_MESSAGES
      }
    }

    fun ensureChannels(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      try {
        ensureDmChannelGroup(context)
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
        .commit()
    }

    fun clearToken(context: Context) {
      context.getSharedPreferences(PREFS_FCM, Context.MODE_PRIVATE)
        .edit()
        .remove(KEY_FCM_TOKEN)
        .commit()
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

    private fun shouldShowPreview(context: Context): Boolean {
      val raw = context.getSharedPreferences(PREFS_NOTIF, Context.MODE_PRIVATE)
        .getString(KEY_NOTIF_JSON, null) ?: return true
      return try {
        JSONObject(raw).optBoolean("showPreview", true)
      } catch (_: Exception) {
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
          "message", "group_message" -> {
            if (!obj.optBoolean("messagesEnabled", true)) return false
            if (target.isNotEmpty()) {
              val mutedMap = obj.optJSONObject("mutedUntilByConv")
              if (mutedMap != null && mutedMap.has(target)) {
                val untilVal = mutedMap.opt(target)
                if (untilVal == null || untilVal == JSONObject.NULL) return false
                val untilMs = mutedMap.optLong(target, 0L)
                if (untilMs <= 0L || System.currentTimeMillis() < untilMs) return false
                return true
              }
              val mutedArr = obj.optJSONArray("mutedConversationIds") ?: JSONArray()
              for (i in 0 until mutedArr.length()) {
                if (mutedArr.optString(i) == target) return false
              }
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
    // Never create channels, persist delivered IDs, post notifications, or ack after logout.
    if (getCachedToken(applicationContext).isEmpty()) return

    val category = (data["category"] ?: "message").trim().lowercase()
    val rawTarget = (data["target"] ?: data["conversationId"] ?: "").trim()
    val safeTarget = if (TARGET_PATTERN.matches(rawTarget)) rawTarget else ""
    val rawConvId = (data["conversationId"] ?: safeTarget).trim()
    val conversationId = if (TARGET_PATTERN.matches(rawConvId)) rawConvId else safeTarget
    val sentAtMs = data["sentAtMs"]?.toLongOrNull()?.takeIf { it > 1_600_000_000_000L }
      ?: remoteMessage.sentTime.takeIf { it > 1_600_000_000_000L }
      ?: System.currentTimeMillis()
    val messageId = (data["messageId"] ?: remoteMessage.messageId ?: "").trim()

    val debugBuild = isDebugBuild(applicationContext)
    val ackRecipientUid = (data["recipientUid"] ?: "").trim()
    val ackToken = (data["deliveryAckToken"] ?: "").trim().lowercase()
    val shouldAck = category == "message" &&
      ackRecipientUid.isNotEmpty() &&
      ackToken.length == 64 &&
      messageId.isNotEmpty()

    try {
      if (!shouldDisplayNotification(applicationContext, category, safeTarget)) {
        Log.i(TAG, "Skipped push by user prefs (category=$category)")
        return
      }

      if (!hasNotificationPermission(applicationContext)) {
        Log.w(TAG, "POST_NOTIFICATIONS not granted; dropping push alert")
        return
      }

      // Record immediately (including friend-request events without a messageId) so opening
      // the app never fires a duplicate notification in the Android notification centre.
      val dedupeTarget = conversationId.ifEmpty { safeTarget }
      if (dedupeTarget.isNotEmpty()) {
        recordDeliveredNotifId(applicationContext, dedupeTarget, messageId, sentAtMs, category)
      }

      // If the app is actively foregrounded & viewing that exact conversation/group, let the in-app UI handle it
      if (
        (category == "message" || category == "group_message") &&
        safeTarget.isNotEmpty() &&
        MainActivity.isForegroundOnConversation(safeTarget)
      ) {
        return
      }

      ensureChannels(applicationContext)

      val cachedDisplayName = if (category == "message") {
        loadConversationDisplayName(applicationContext, conversationId.ifEmpty { safeTarget })
      } else {
        null
      }
      val title = cachedDisplayName
        ?: (data["title"] ?: "Nexus").trim().take(120).ifEmpty { "Nexus" }
      val rawSenderName = cachedDisplayName
        ?: (data["senderName"] ?: title).trim()
      var body = (data["body"] ?: "New notification").trim().take(500)

      if ((category == "message" || category == "group_message") && shouldShowPreview(applicationContext)) {
        val encIv = (data["encIv"] ?: "").trim()
        val encCt = (data["encCt"] ?: "").trim()
        val decrypted = decryptPreviewLocally(applicationContext, conversationId, encIv, encCt)
        if (!decrypted.isNullOrEmpty()) {
          body = decrypted.take(500)
        }
      }

      val (resolvedSender, resolvedBody) = if (category == "group_message") {
        normalizeGroupNotificationText(body, rawSenderName, title)
      } else {
        Pair(rawSenderName, body)
      }

      val channelId = when (category) {
        "friend_request_received" -> CHANNEL_REQUESTS
        "friend_request_accepted", "friend_request_sent", "friend_request_declined", "system" -> CHANNEL_SOCIAL
        "message", "group_message" -> getOrCreateConversationChannel(
          applicationContext,
          conversationId.ifEmpty { safeTarget },
          if (category == "group_message") title else resolvedSender
        )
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
      val smallIcon = R.drawable.ic_stat_nexus

      val notificationId = computeNotificationId(category, safeTarget, sentAtMs, messageId, conversationId)
      val groupKey = if (
        category == "friend_request_received" ||
        category == "friend_request_accepted" ||
        category == "friend_request_sent" ||
        category == "friend_request_declined"
      ) {
        "nexus_friend_requests"
      } else {
        "nexus_${category}_${safeTarget.ifEmpty { "general" }}"
      }

      val openIntent = Intent(applicationContext, MainActivity::class.java).apply {
        action = ACTION_OPEN_CONVERSATION
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        if (safeTarget.isNotEmpty()) {
          putExtra(EXTRA_CONVERSATION_ID, safeTarget)
        }
        putExtra(EXTRA_LAUNCH_NONCE, getOrCreateLaunchNonce(applicationContext))
      }

      val pendingIntent = PendingIntent.getActivity(
        applicationContext,
        notificationId,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )

      val avatarBmp = renderAvatarBitmap(
        resolvedSender,
        category,
        loadConversationAvatar(applicationContext, conversationId)
      )
      val builder = NotificationCompat.Builder(applicationContext, channelId)
        .setSmallIcon(smallIcon)
        .setContentTitle(title)
        .setContentText(resolvedBody)
        .setColor(NOTIFICATION_ACCENT_COLOR)
        .setCategory(notifCategory)
        .setPriority(priority)
        .setWhen(sentAtMs)
        .setShowWhen(true)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setOnlyAlertOnce(category == "message" || category == "group_message")
        .setAutoCancel(true)
        .setContentIntent(pendingIntent)

      if (category != "message" && category != "group_message") {
        builder.setSubText(resolveSubText(category)).setGroup(groupKey)
      }

      applyNotificationStyle(
        context = applicationContext,
        builder = builder,
        category = category,
        title = title,
        body = resolvedBody,
        senderName = resolvedSender,
        target = safeTarget,
        sentAtMs = sentAtMs,
        avatarBmp = avatarBmp,
        openIntent = openIntent
      )

      try {
        val manager = NotificationManagerCompat.from(applicationContext)
        manager.notify(notificationId, builder.build())
        if (shouldPostGroupSummary(applicationContext, category, groupKey)) {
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
        }
        if (debugBuild) {
          Log.i(TAG, "Posted background FCM notification (category=$category, id=$notificationId)")
        } else {
          Log.i(TAG, "Posted background FCM notification (category=$category)")
        }
      } catch (e: SecurityException) {
        Log.w(TAG, "FCM notify denied: ${e.message}")
      } catch (e: Exception) {
        Log.w(TAG, "FCM notify failed: ${e.message}")
      }
    } finally {
      // Post the notification first for instant alerts, then send delivery ack synchronously
      // on the FCM worker thread (bounded <=4.5s) before onMessageReceived returns so Doze
      // never kills the process mid-request and drops double grey ticks.
      if (shouldAck && getCachedToken(applicationContext).isNotEmpty()) {
        postDeliveryAck(
          ackRecipientUid,
          conversationId,
          messageId,
          sentAtMs,
          ackToken,
          debugBuild
        )
      }
    }
  }
}
