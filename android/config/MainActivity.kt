package com.spandan.nexus

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import androidx.lifecycle.lifecycleScope
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : TauriActivity() {
  @Volatile private var attachedWebView: WebView? = null
  @Volatile private var credentialManager: CredentialManager? = null
  @Volatile private var cachedClientId: String? = null
  @Volatile private var cachedGoogleRequest: GetCredentialRequest? = null
  @Volatile private var pendingConversationId: String? = null

  private val channelEnsured = AtomicBoolean(false)
  private val isRequestingNotificationPerm = AtomicBoolean(false)
  private val callbackIdPattern = Regex("^[a-zA-Z0-9_-]{1,64}$")
  private val conversationIdPattern = Regex("^[a-zA-Z0-9_:-]{1,128}$")

  private var customTabsConnection: CustomTabsServiceConnection? = null
  private var customTabsSession: CustomTabsSession? = null
  private var isCustomTabsBound = false
  private val customTabsWarmupRunnable = Runnable { warmCustomTabs() }

  companion object {
    private const val TAG = "NexusAuth"
    private const val CHANNEL_MESSAGES = "nexus_messages"
    private const val CHANNEL_REQUESTS = "nexus_friend_requests"
    private const val CHANNEL_SOCIAL = "nexus_social"
    private const val NOTIFICATION_ACCENT_COLOR = 0xFF17171B.toInt()
    private const val ACTION_OPEN_CONVERSATION = "com.spandan.nexus.OPEN_CONVERSATION"
    private const val EXTRA_CONVERSATION_ID = "conversationId"
    private const val CUSTOM_TABS_WARMUP_DELAY_MS = 1200L
    private const val MAX_TITLE_LEN = 120
    private const val MAX_BODY_LEN = 500

    @Volatile private var activeInstanceRef: WeakReference<MainActivity>? = null
    @Volatile private var isActivityForeground: Boolean = false
    @Volatile private var activeOpenConversationId: String? = null

    fun isForegroundOnConversation(conversationId: String): Boolean {
      return isActivityForeground && activeOpenConversationId == conversationId
    }

    fun emitFcmTokenIfActive(token: String) {
      activeInstanceRef?.get()?.dispatchFcmToken(token)
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val lp = window.attributes
      lp.layoutInDisplayCutoutMode =
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      window.attributes = lp
    }
    super.onCreate(savedInstanceState)

    if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
      android.webkit.WebView.setWebContentsDebuggingEnabled(true)
    }

    window.decorView.setBackgroundColor(Color.BLACK)

    val insetsController = WindowCompat.getInsetsController(window, window.decorView)
    insetsController.isAppearanceLightStatusBars = false
    insetsController.isAppearanceLightNavigationBars = false

    val contentView = findViewById<View>(android.R.id.content)
    contentView.setBackgroundColor(Color.BLACK)
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      if (
        view.paddingLeft != bars.left ||
        view.paddingTop != bars.top ||
        view.paddingRight != bars.right ||
        view.paddingBottom != bars.bottom
      ) {
        view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)

    extractConversationId(intent)?.let { convId ->
      pendingConversationId = convId
      Log.i(TAG, "Cold-start notification deep-link captured for conversationId=$convId")
    }
  }

  override fun onNewIntent(intent: Intent) {
    // Keep Tauri / Rust / nexus://auth/done deep-link handling intact first.
    super.onNewIntent(intent)
    setIntent(intent)

    val convId = extractConversationId(intent)
    if (convId != null) {
      Log.i(TAG, "onNewIntent notification deep-link conversationId=$convId")
      pendingConversationId = convId
      dispatchOpenConversation(convId)
    } else if (intent.data?.scheme == "nexus") {
      Log.i(TAG, "onNewIntent auth redirect scheme=${intent.data?.scheme} host=${intent.data?.host}")
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    val attachStartMs = SystemClock.elapsedRealtime()
    super.onWebViewCreate(webView)
    attachedWebView = webView
    webView.addJavascriptInterface(NexusAuthBridge(), "NexusAndroidAuth")
    Log.i(TAG, "NexusAndroidAuth JS bridge attached in ${SystemClock.elapsedRealtime() - attachStartMs}ms")

    // Pre-warm CredentialManager, Google ID classes, and notification channel off the main thread.
    lifecycleScope.launch(Dispatchers.Default) {
      if (isFinishing || isDestroyed) return@launch
      val warmStartMs = SystemClock.elapsedRealtime()
      try {
        getOrCreateCredentialManager()
        // Touch Google ID class metadata so ART loads/verifies them before the first button tap.
        val optCls = GetSignInWithGoogleOption::class.java.simpleName
        val tokCls = GoogleIdTokenCredential::class.java.simpleName
        Log.i(
          TAG,
          "CredentialManager pre-warmed ($optCls, $tokCls) in ${SystemClock.elapsedRealtime() - warmStartMs}ms"
        )
      } catch (e: Exception) {
        Log.w(TAG, "CredentialManager pre-warm skipped: ${e.message}")
      }
      if (!isFinishing && !isDestroyed) {
        ensureNotificationChannel()
        fetchAndCacheFcmToken()
      }
    }

    // Defer Chrome Custom Tabs service warmup until after first paint so cold start stays zero-overhead.
    webView.postDelayed(customTabsWarmupRunnable, CUSTOM_TABS_WARMUP_DELAY_MS)
  }

  override fun onResume() {
    super.onResume()
    activeInstanceRef = WeakReference(this)
    isActivityForeground = true
    // Wake JS Firestore listeners immediately when returning from background/sleep
    if (attachedWebView != null) {
      evaluateJs("window.dispatchEvent(new CustomEvent('nexus-app-resume'));")
    }
  }

  override fun onPause() {
    isActivityForeground = false
    super.onPause()
  }

  override fun onDestroy() {
    isActivityForeground = false
    if (activeInstanceRef?.get() === this) {
      activeInstanceRef = null
    }
    attachedWebView?.removeCallbacks(customTabsWarmupRunnable)
    attachedWebView = null
    if (isCustomTabsBound) {
      customTabsConnection?.let { conn ->
        try {
          unbindService(conn)
        } catch (_: Exception) {
          // Ignore if already unbound by system
        }
      }
      isCustomTabsBound = false
    }
    customTabsConnection = null
    customTabsSession = null
    credentialManager = null
    cachedGoogleRequest = null
    cachedClientId = null
    super.onDestroy()
  }

  @Synchronized
  private fun getOrCreateCredentialManager(): CredentialManager {
    credentialManager?.let { return it }
    val created = CredentialManager.create(this@MainActivity)
    credentialManager = created
    return created
  }

  @Synchronized
  private fun getOrBuildGoogleRequest(cleanClientId: String): GetCredentialRequest {
    val existing = cachedGoogleRequest
    if (existing != null && cachedClientId == cleanClientId) {
      return existing
    }
    // Explicit "Continue with Google" button option (never blocked by One Tap cooldown)
    val signInWithGoogleOption = GetSignInWithGoogleOption.Builder(cleanClientId).build()
    val request = GetCredentialRequest.Builder()
      .addCredentialOption(signInWithGoogleOption)
      .build()
    cachedClientId = cleanClientId
    cachedGoogleRequest = request
    return request
  }

  private fun warmCustomTabs() {
    if (isCustomTabsBound || isFinishing || isDestroyed) return
    val packageName = try {
      CustomTabsClient.getPackageName(this, null)
    } catch (_: Exception) {
      null
    } ?: return

    val warmStartMs = SystemClock.elapsedRealtime()
    val connection = object : CustomTabsServiceConnection() {
      override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
        if (isFinishing || isDestroyed) return
        try {
          val warmed = client.warmup(0L)
          customTabsSession = client.newSession(null)
          Log.i(
            TAG,
            "CustomTabs warmed ($packageName, ok=$warmed) in ${SystemClock.elapsedRealtime() - warmStartMs}ms"
          )
        } catch (e: Exception) {
          Log.w(TAG, "CustomTabs warmup failed: ${e.message}")
        }
      }

      override fun onServiceDisconnected(name: ComponentName) {
        customTabsSession = null
      }
    }

    try {
      customTabsConnection = connection
      val bound = CustomTabsClient.bindCustomTabsService(this, packageName, connection)
      isCustomTabsBound = bound
      if (!bound) {
        customTabsConnection = null
      }
    } catch (e: Exception) {
      customTabsConnection = null
      isCustomTabsBound = false
      Log.w(TAG, "CustomTabs bind failed: ${e.message}")
    }
  }

  private fun extractConversationId(intent: Intent?): String? {
    if (intent == null) return null
    if (intent.data?.scheme == "nexus") return null
    val raw = intent.getStringExtra(EXTRA_CONVERSATION_ID)?.trim() ?: return null
    return if (conversationIdPattern.matches(raw)) raw else null
  }

  private fun evaluateJs(script: String, onDispatched: (() -> Unit)? = null) {
    val task = Runnable {
      val wv = attachedWebView
      if (wv != null) {
        wv.evaluateJavascript(script, null)
        onDispatched?.invoke()
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      task.run()
    } else {
      runOnUiThread(task)
    }
  }

  private fun dispatchOpenConversation(conversationId: String) {
    val quoted = JSONObject.quote(conversationId)
    val js =
      "window.__nexusPendingConversationId = $quoted;" +
        "window.dispatchEvent(new CustomEvent('nexus-open-conversation', { detail: { conversationId: $quoted } }));"
    evaluateJs(js)
  }

  private fun dispatchNotificationPermissionEvent(granted: Boolean) {
    val js =
      "window.dispatchEvent(new CustomEvent('nexus-notification-permission', { detail: { granted: $granted } }));"
    evaluateJs(js)
  }

  private fun dispatchFcmToken(token: String) {
    val quoted = JSONObject.quote(token)
    val js =
      "window.__nexusFcmToken = $quoted;" +
        "window.dispatchEvent(new CustomEvent('nexus-fcm-token', { detail: { token: $quoted } }));"
    evaluateJs(js)
  }

  private fun fetchAndCacheFcmToken() {
    try {
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        if (!task.isSuccessful) {
          Log.w(TAG, "FCM token fetch failed: ${task.exception?.message}")
          return@addOnCompleteListener
        }
        val token = task.result?.trim() ?: return@addOnCompleteListener
        if (token.isNotEmpty()) {
          NexusMessagingService.saveToken(applicationContext, token)
          Log.i(TAG, "FCM token ready (len=${token.length})")
          dispatchFcmToken(token)
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "FCM token request skipped: ${e.message}")
    }
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      channelEnsured.set(true)
      return
    }
    if (channelEnsured.get()) return
    try {
      val manager = getSystemService(NotificationManager::class.java) ?: return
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
      channelEnsured.set(true)
    } catch (e: Exception) {
      Log.w(TAG, "Failed to create notification channels: ${e.message}")
    }
  }

  private fun hasNotificationPermissionInternal(): Boolean {
    val managerEnabled = try {
      NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled()
    } catch (_: Exception) {
      false
    }
    if (!managerEnabled) return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(
        this@MainActivity,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
    } else {
      true
    }
  }

  private fun sendAuthCallback(callbackId: String, payload: JSONObject, tapMs: Long = 0L) {
    if (!callbackIdPattern.matches(callbackId)) return
    val serialized = payload.toString()
    val js =
      "window.__nexusAndroidAuthCallback && window.__nexusAndroidAuthCallback(${JSONObject.quote(callbackId)}, $serialized);"
    evaluateJs(js) {
      if (tapMs > 0L) {
        Log.i(
          TAG,
          "[$callbackId] JS callback dispatched total=${SystemClock.elapsedRealtime() - tapMs}ms ok=${payload.optBoolean("ok")}"
        )
      }
    }
  }

  private fun getVibrator(): Vibrator? {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        vm?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      }
    } catch (_: Exception) {
      null
    }
  }

  private inner class NexusAuthBridge {
    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun signInWithGoogle(webClientId: String, callbackId: String) {
      val tapMs = SystemClock.elapsedRealtime()
      if (!callbackIdPattern.matches(callbackId)) return
      val cleanClientId = webClientId.trim()
      if (cleanClientId.isEmpty()) {
        Log.w(TAG, "[$callbackId] signInWithGoogle called with empty webClientId")
        sendAuthCallback(
          callbackId,
          JSONObject()
            .put("ok", false)
            .put("fallback", true)
            .put("error", "Missing Google Web Client ID."),
          tapMs
        )
        return
      }

      val warmCM = credentialManager != null
      val cachedReq = cachedGoogleRequest != null && cachedClientId == cleanClientId
      Log.i(TAG, "[$callbackId] signInWithGoogle tap warmCM=$warmCM cachedReq=$cachedReq")

      // Dispatch directly onto Main.immediate via thread-safe lifecycleScope (no redundant runOnUiThread hop).
      lifecycleScope.launch(Dispatchers.Main.immediate) {
        val coroutineEnterMs = SystemClock.elapsedRealtime() - tapMs
        try {
          val cm = getOrCreateCredentialManager()
          val cmReadyMs = SystemClock.elapsedRealtime() - tapMs
          val request = getOrBuildGoogleRequest(cleanClientId)
          val getCredStartMs = SystemClock.elapsedRealtime()
          Log.i(
            TAG,
            "[$callbackId] getCredential start dispatchLag=${coroutineEnterMs}ms cmReady=${cmReadyMs}ms reqReady=${getCredStartMs - tapMs}ms"
          )

          val result = cm.getCredential(
            context = this@MainActivity,
            request = request
          )
          val getCredDoneMs = SystemClock.elapsedRealtime()
          Log.i(
            TAG,
            "[$callbackId] getCredential returned sheet=${getCredDoneMs - getCredStartMs}ms t+${getCredDoneMs - tapMs}ms"
          )

          val credential = result.credential
          if (
            credential is CustomCredential &&
            credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
          ) {
            val googleCred = GoogleIdTokenCredential.createFrom(credential.data)
            val idToken = googleCred.idToken
            Log.i(
              TAG,
              "[$callbackId] GoogleIdTokenCredential parsed tokenLen=${idToken.length} t+${SystemClock.elapsedRealtime() - tapMs}ms"
            )
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", true)
                .put("idToken", idToken),
              tapMs
            )
          } else {
            Log.w(
              TAG,
              "[$callbackId] Unsupported credential type=${credential.type} t+${SystemClock.elapsedRealtime() - tapMs}ms"
            )
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", false)
                .put("fallback", true)
                .put("error", "Unsupported credential returned."),
              tapMs
            )
          }
        } catch (_: GetCredentialCancellationException) {
          Log.i(
            TAG,
            "[$callbackId] Native Google sign-in cancelled by user t+${SystemClock.elapsedRealtime() - tapMs}ms"
          )
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("cancelled", true)
              .put("error", "Sign-in cancelled."),
            tapMs
          )
        } catch (e: NoCredentialException) {
          Log.w(
            TAG,
            "[$callbackId] NoCredentialException t+${SystemClock.elapsedRealtime() - tapMs}ms: ${e.message}"
          )
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("fallback", true)
              .put("error", "No Google account available via Credential Manager."),
            tapMs
          )
        } catch (e: GetCredentialException) {
          Log.w(
            TAG,
            "[$callbackId] GetCredentialException (${e.type}) t+${SystemClock.elapsedRealtime() - tapMs}ms: ${e.message}"
          )
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("fallback", true)
              .put("error", e.message ?: "Credential Manager unavailable."),
            tapMs
          )
        } catch (e: Exception) {
          Log.e(
            TAG,
            "[$callbackId] Unexpected native Google sign-in error t+${SystemClock.elapsedRealtime() - tapMs}ms",
            e
          )
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("fallback", true)
              .put("error", e.message ?: "Native Google sign-in failed."),
            tapMs
          )
        }
      }
    }

    @JavascriptInterface
    fun openCustomTab(url: String) {
      val trimmed = url.trim()
      if (!trimmed.startsWith("https://")) return
      runOnUiThread {
        val uri = Uri.parse(trimmed)
        val openStartMs = SystemClock.elapsedRealtime()
        try {
          val colorParams = CustomTabColorSchemeParams.Builder()
            .setToolbarColor(Color.BLACK)
            .setNavigationBarColor(Color.BLACK)
            .setSecondaryToolbarColor(Color.BLACK)
            .build()

          val builder = customTabsSession?.let { CustomTabsIntent.Builder(it) }
            ?: CustomTabsIntent.Builder()

          val customTabsIntent = builder
            .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
            .setDefaultColorSchemeParams(colorParams)
            .setShowTitle(true)
            .setUrlBarHidingEnabled(false)
            .build()

          customTabsIntent.launchUrl(this@MainActivity, uri)
          Log.i(
            TAG,
            "CustomTab launched (warmSession=${customTabsSession != null}) in ${SystemClock.elapsedRealtime() - openStartMs}ms"
          )
        } catch (_: Exception) {
          try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
          } catch (_: Exception) {
            // No browser installed to handle OAuth URL
          }
        }
      }
    }

    @JavascriptInterface
    fun hasNotificationPermission(): Boolean = hasNotificationPermissionInternal()

    @JavascriptInterface
    fun requestNotificationPermission() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        dispatchNotificationPermissionEvent(hasNotificationPermissionInternal())
        return
      }
      if (hasNotificationPermissionInternal()) {
        dispatchNotificationPermissionEvent(true)
        return
      }
      if (!isRequestingNotificationPerm.compareAndSet(false, true)) {
        return
      }
      runOnUiThread {
        try {
          this@MainActivity.requestPermissions(
            arrayOf(Manifest.permission.POST_NOTIFICATIONS)
          ) { granted ->
            isRequestingNotificationPerm.set(false)
            val effective = granted == true && hasNotificationPermissionInternal()
            Log.i(TAG, "POST_NOTIFICATIONS result granted=$effective")
            dispatchNotificationPermissionEvent(effective)
          }
        } catch (e: Exception) {
          isRequestingNotificationPerm.set(false)
          Log.w(TAG, "requestNotificationPermission failed: ${e.message}")
          dispatchNotificationPermissionEvent(false)
        }
      }
    }

    @JavascriptInterface
    fun showNotification(title: String, body: String, conversationId: String) {
      showNotificationEx(title, body, conversationId, "message", System.currentTimeMillis().toDouble())
    }

    @JavascriptInterface
    fun showNotificationEx(
      title: String,
      body: String,
      target: String,
      category: String,
      timestampMs: Double
    ) {
      if (!hasNotificationPermissionInternal()) return
      ensureNotificationChannel()

      val safeTitle = title.trim().take(MAX_TITLE_LEN).ifEmpty { "Nexus" }
      val safeBody = body.trim().take(MAX_BODY_LEN)
      val rawTarget = target.trim()
      val safeTarget = if (conversationIdPattern.matches(rawTarget)) rawTarget else ""
      val normCat = category.trim().lowercase()

      val channelId = when (normCat) {
        "friend_request_received" -> CHANNEL_REQUESTS
        "friend_request_accepted", "friend_request_sent", "friend_request_declined", "system" -> CHANNEL_SOCIAL
        else -> CHANNEL_MESSAGES
      }
      val notifCategory = when (normCat) {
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
      val smallIcon = if (normCat.startsWith("friend_request")) {
        android.R.drawable.ic_menu_add
      } else {
        android.R.drawable.stat_notify_chat
      }
      val safeWhen = if (timestampMs.isFinite() && timestampMs > 1_600_000_000_000.0) {
        timestampMs.toLong()
      } else {
        System.currentTimeMillis()
      }

      // Share deterministic notification ID seed with NexusMessagingService so duplicate alerts collapse
      val notificationId = NexusMessagingService.computeNotificationId(normCat, safeTarget, safeWhen)
      val groupKey = "nexus_${normCat}_${safeTarget.ifEmpty { "general" }}"

      val openIntent = Intent(this@MainActivity, MainActivity::class.java).apply {
        action = ACTION_OPEN_CONVERSATION
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        if (safeTarget.isNotEmpty()) {
          putExtra(EXTRA_CONVERSATION_ID, safeTarget)
        }
      }

      val pendingIntent = PendingIntent.getActivity(
        this@MainActivity,
        notificationId,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )

      val builder = NotificationCompat.Builder(this@MainActivity, channelId)
        .setSmallIcon(smallIcon)
        .setContentTitle(safeTitle)
        .setContentText(safeBody)
        .setColor(NOTIFICATION_ACCENT_COLOR)
        .setCategory(notifCategory)
        .setPriority(priority)
        .setWhen(safeWhen)
        .setShowWhen(true)
        .setGroup(groupKey)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setAutoCancel(true)
        .setContentIntent(pendingIntent)

      if (safeBody.isNotEmpty()) {
        builder.setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
      }

      try {
        val manager = NotificationManagerCompat.from(this@MainActivity)
        manager.notify(notificationId, builder.build())
        NexusMessagingService.postGroupSummary(
          context = this@MainActivity,
          manager = manager,
          channelId = channelId,
          groupKey = groupKey,
          safeTarget = safeTarget,
          notifCategory = notifCategory,
          smallIcon = smallIcon,
          title = safeTitle,
          timestampMs = safeWhen
        )
      } catch (e: SecurityException) {
        Log.w(TAG, "showNotificationEx denied: ${e.message}")
      } catch (e: Exception) {
        Log.w(TAG, "showNotificationEx failed: ${e.message}")
      }
    }

    @JavascriptInterface
    fun consumePendingConversation(): String {
      val convId = pendingConversationId ?: return ""
      pendingConversationId = null
      return convId
    }

    @JavascriptInterface
    fun getFcmToken(): String {
      val cached = NexusMessagingService.getCachedToken(applicationContext)
      if (cached.isEmpty()) {
        fetchAndCacheFcmToken()
      }
      return cached
    }

    @JavascriptInterface
    fun refreshFcmToken() {
      fetchAndCacheFcmToken()
    }

    @JavascriptInterface
    fun clearFcmToken() {
      NexusMessagingService.clearToken(applicationContext)
      getSharedPreferences(NexusMessagingService.PREFS_NOTIF, Context.MODE_PRIVATE)
        .edit()
        .clear()
        .apply()
      try {
        FirebaseMessaging.getInstance().deleteToken()
      } catch (_: Exception) {
        // Non-fatal
      }
    }

    @JavascriptInterface
    fun setActiveConversation(conversationId: String) {
      val raw = conversationId.trim()
      activeOpenConversationId = if (raw.isNotEmpty() && conversationIdPattern.matches(raw)) raw else null
    }

    @JavascriptInterface
    fun syncNotificationPrefs(prefsJson: String) {
      val trimmed = prefsJson.trim()
      if (trimmed.length > 16_384) return
      try {
        // Validate JSON before persisting
        JSONObject(trimmed)
        getSharedPreferences(NexusMessagingService.PREFS_NOTIF, Context.MODE_PRIVATE)
          .edit()
          .putString(NexusMessagingService.KEY_NOTIF_JSON, trimmed)
          .apply()
      } catch (_: Exception) {
        // Ignore malformed prefs JSON
      }
    }

    @JavascriptInterface
    fun hapticTick(kind: String) {
      val effectId: Int
      val fallbackConst: Int
      when (kind.trim().lowercase()) {
        "selection" -> {
          effectId = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            VibrationEffect.EFFECT_TICK
          } else {
            0
          }
          fallbackConst = HapticFeedbackConstants.CLOCK_TICK
        }
        "light" -> {
          effectId = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            VibrationEffect.EFFECT_CLICK
          } else {
            0
          }
          fallbackConst = HapticFeedbackConstants.VIRTUAL_KEY
        }
        "medium" -> {
          effectId = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            VibrationEffect.EFFECT_HEAVY_CLICK
          } else {
            0
          }
          fallbackConst = HapticFeedbackConstants.LONG_PRESS
        }
        else -> return
      }

      try {
        val vibrator = getVibrator()
        if (
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
          vibrator != null &&
          vibrator.hasVibrator()
        ) {
          val effect = VibrationEffect.createPredefined(effectId)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val attrs = VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH)
            vibrator.vibrate(effect, attrs)
          } else {
            vibrator.vibrate(effect)
          }
          return
        }
      } catch (_: Exception) {
        // Fall through to View haptic feedback
      }

      runOnUiThread {
        try {
          attachedWebView?.performHapticFeedback(fallbackConst)
        } catch (_: Exception) {
          // Ignore on devices without haptic support
        }
      }
    }
  }
}
