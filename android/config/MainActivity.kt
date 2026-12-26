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
import androidx.core.content.FileProvider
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
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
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
  @Volatile private var pendingUpdateApkPath: String? = null
  private val updateInProgress = AtomicBoolean(false)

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
    private const val UPDATE_MANIFEST_URL =
      "https://github.com/Spandan-0230/nexus-client/releases/latest/download/latest.json"
    private const val MAX_UPDATE_APK_BYTES = 100L * 1024L * 1024L
    private const val MIN_UPDATE_APK_BYTES = 200L * 1024L
    private val ALLOWED_UPDATE_HOSTS = setOf(
      "github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com"
    )
    private val SHA256_HEX_RE = Regex("^[a-fA-F0-9]{64}$")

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

    NexusUpdateJobService.ensureChannel(applicationContext)
    NexusUpdateJobService.schedule(applicationContext)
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
    // Resume staged APK install automatically once user returns from enabling "Install unknown apps"
    val stagedPath = pendingUpdateApkPath
    if (stagedPath != null && canInstallUnknownApps()) {
      pendingUpdateApkPath = null
      val apkFile = File(stagedPath)
      if (apkFile.exists()) {
        launchApkInstaller(apkFile)
      }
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

  private fun canInstallUnknownApps(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      packageManager.canRequestPackageInstalls()
    } else {
      true
    }
  }

  private fun isAllowedUpdateUrl(rawUrl: String): Boolean {
    return try {
      val parsed = URL(rawUrl)
      parsed.protocol.equals("https", ignoreCase = true) &&
        parsed.userInfo == null &&
        ALLOWED_UPDATE_HOSTS.contains(parsed.host.lowercase())
    } catch (_: Exception) {
      false
    }
  }

  private fun openSafeUpdateConnection(initialUrl: String): HttpURLConnection {
    var currentUrl = initialUrl.trim()
    for (hop in 0..5) {
      if (!isAllowedUpdateUrl(currentUrl)) {
        throw SecurityException("Blocked untrusted update host.")
      }
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 15_000
        readTimeout = 30_000
        setRequestProperty("Cache-Control", "no-cache")
        setRequestProperty("User-Agent", "Nexus-Android-Updater/1.0")
      }
      val code = conn.responseCode
      if (code in listOf(301, 302, 303, 307, 308)) {
        val loc = conn.getHeaderField("Location")?.trim() ?: ""
        conn.disconnect()
        if (loc.startsWith("https://", ignoreCase = true)) {
          currentUrl = loc
          continue
        }
        if (loc.startsWith("/")) {
          val base = URL(currentUrl)
          currentUrl = "https://${base.host}$loc"
          continue
        }
        throw SecurityException("Blocked invalid update redirect.")
      }
      if (code == 404) {
        conn.disconnect()
        throw IllegalStateException("No published release found yet.")
      }
      if (code !in 200..299) {
        conn.disconnect()
        throw IllegalStateException("Update server returned HTTP $code.")
      }
      return conn
    }
    throw IllegalStateException("Too many redirects while fetching update.")
  }

  private fun emitUpdateProgress(stage: String, downloaded: Long, total: Long, percent: Int, error: String? = null) {
    val payload = JSONObject()
      .put("stage", stage)
      .put("downloadedBytes", downloaded)
      .put("totalBytes", total)
      .put("percent", percent)
    if (error != null) payload.put("error", error)
    evaluateJs("window.dispatchEvent(new CustomEvent('nexus-update-progress', { detail: $payload }));")
  }

  private fun launchApkInstaller(apkFile: File) {
    runOnUiThread {
      try {
        getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
          .edit()
          .putBoolean("relaunch_after_update", true)
          .apply()
        val uri = FileProvider.getUriForFile(
          this@MainActivity,
          "${packageName}.fileprovider",
          apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, "application/vnd.android.package-archive")
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(installIntent)
        emitUpdateProgress("installing", apkFile.length(), apkFile.length(), 100)
      } catch (e: Exception) {
        emitUpdateProgress("error", 0L, 0L, 0, e.message ?: "Could not launch Android installer.")
      }
    }
  }

  private fun getAppVersionName(): String {
    return try {
      packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
    } catch (_: Exception) {
      "0.0.0"
    }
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
      NexusUpdateJobService.ensureChannel(applicationContext)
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
      showNotificationWithId(title, body, target, category, timestampMs, "")
    }

    @JavascriptInterface
    fun showNotificationWithId(
      title: String,
      body: String,
      target: String,
      category: String,
      timestampMs: Double,
      messageId: String
    ) {
      if (!hasNotificationPermissionInternal()) return
      ensureNotificationChannel()

      val safeTitle = title.trim().take(MAX_TITLE_LEN).ifEmpty { "Nexus" }
      val safeBody = body.trim().take(MAX_BODY_LEN)
      val rawTarget = target.trim()
      val safeTarget = if (conversationIdPattern.matches(rawTarget)) rawTarget else ""
      val normCat = category.trim().lowercase()
      val safeMsgId = messageId.trim().take(128)

      val channelId = when (normCat) {
        "friend_request_received" -> CHANNEL_REQUESTS
        "friend_request_accepted", "friend_request_sent", "friend_request_declined", "system" -> CHANNEL_SOCIAL
        "message", "group_message" -> NexusMessagingService.getOrCreateConversationChannel(
          this@MainActivity,
          safeTarget,
          safeTitle
        )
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
      val smallIcon = R.drawable.ic_stat_nexus
      val safeWhen = if (timestampMs.isFinite() && timestampMs > 1_600_000_000_000.0) {
        timestampMs.toLong()
      } else {
        System.currentTimeMillis()
      }

      // Share exact notification ID seed (with messageId) with NexusMessagingService
      val notificationId = NexusMessagingService.computeNotificationId(normCat, safeTarget, safeWhen, safeMsgId)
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

      val avatarBmp = NexusMessagingService.renderAvatarBitmap(
        safeTitle,
        normCat,
        NexusMessagingService.loadConversationAvatar(this@MainActivity, safeTarget)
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
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setAutoCancel(true)
        .setContentIntent(pendingIntent)

      if (normCat != "message" && normCat != "group_message") {
        builder.setSubText(NexusMessagingService.resolveSubText(normCat)).setGroup(groupKey)
      }

      NexusMessagingService.applyNotificationStyle(
        context = this@MainActivity,
        builder = builder,
        category = normCat,
        title = safeTitle,
        body = safeBody,
        senderName = safeTitle,
        target = safeTarget,
        sentAtMs = safeWhen,
        avatarBmp = avatarBmp,
        openIntent = openIntent
      )

      try {
        val manager = NotificationManagerCompat.from(this@MainActivity)
        manager.notify(notificationId, builder.build())
        if (normCat != "message" && normCat != "group_message") {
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
        }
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
      NexusMessagingService.clearAllNotificationState(applicationContext)
      try {
        FirebaseMessaging.getInstance().deleteToken()
      } catch (_: Exception) {
        // Non-fatal
      }
    }

    @JavascriptInterface
    fun syncConversationKey(convId: String, rawKeyBase64: String) {
      NexusMessagingService.saveConversationKey(applicationContext, convId.trim(), rawKeyBase64)
    }

    @JavascriptInterface
    fun syncConversationAvatar(convId: String, avatarDataUrl: String) {
      NexusMessagingService.saveConversationAvatar(applicationContext, convId.trim(), avatarDataUrl)
    }

    @JavascriptInterface
    fun syncConversationChannel(convId: String, displayName: String) {
      NexusMessagingService.getOrCreateConversationChannel(
        applicationContext,
        convId.trim(),
        displayName.trim()
      )
    }

    @JavascriptInterface
    fun consumeDeliveredNotifIds(): String =
      NexusMessagingService.consumeDeliveredNotifIds(applicationContext)

    @JavascriptInterface
    fun setActiveConversation(conversationId: String) {
      val raw = conversationId.trim()
      activeOpenConversationId = if (raw.isNotEmpty() && conversationIdPattern.matches(raw)) raw else null
    }

    @JavascriptInterface
    fun getAppVersion(): String = getAppVersionName()

    @JavascriptInterface
    fun checkAppUpdate(callbackId: String) {
      if (!callbackIdPattern.matches(callbackId)) return
      lifecycleScope.launch(Dispatchers.IO) {
        var conn: HttpURLConnection? = null
        try {
          conn = openSafeUpdateConnection(UPDATE_MANIFEST_URL)
          val raw = conn.inputStream.bufferedReader().use { reader ->
            val sb = StringBuilder()
            val buf = CharArray(4096)
            while (true) {
              val n = reader.read(buf)
              if (n <= 0) break
              if (sb.length + n > 262_144) throw IllegalStateException("Update manifest too large.")
              sb.append(buf, 0, n)
            }
            sb.toString()
          }
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", true)
              .put("manifest", JSONObject(raw))
              .put("currentVersion", getAppVersionName())
          )
        } catch (e: Exception) {
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("error", e.message ?: "Could not check for updates.")
          )
        } finally {
          conn?.disconnect()
        }
      }
    }

    @JavascriptInterface
    fun downloadAndInstallUpdate(url: String, expectedSha256: String, expectedSize: Double) {
      val cleanHash = expectedSha256.trim().lowercase()
      if (!isAllowedUpdateUrl(url) || !SHA256_HEX_RE.matches(cleanHash)) {
        emitUpdateProgress("error", 0L, 0L, 0, "Invalid update package metadata.")
        return
      }
      if (!updateInProgress.compareAndSet(false, true)) return

      lifecycleScope.launch(Dispatchers.IO) {
        var conn: HttpURLConnection? = null
        val updatesDir = File(cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "nexus-update.apk")
        try {
          if (apkFile.exists()) apkFile.delete()
          emitUpdateProgress("downloading", 0L, expectedSize.toLong().coerceAtLeast(0L), 0)
          conn = openSafeUpdateConnection(url)
          val headerLen = conn.contentLengthLong
          val total = if (headerLen > 0L) headerLen else expectedSize.toLong().coerceAtLeast(0L)
          if (total > MAX_UPDATE_APK_BYTES) {
            throw IllegalStateException("Update package exceeds size limit.")
          }

          val md = MessageDigest.getInstance("SHA-256")
          var downloaded = 0L
          var lastPct = -1
          conn.inputStream.use { input ->
            FileOutputStream(apkFile).use { output ->
              val buf = ByteArray(32 * 1024)
              while (true) {
                val read = input.read(buf)
                if (read <= 0) break
                downloaded += read
                if (downloaded > MAX_UPDATE_APK_BYTES) {
                  throw IllegalStateException("Downloaded APK exceeded size limit.")
                }
                md.update(buf, 0, read)
                output.write(buf, 0, read)
                val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 100) else 0
                if (pct != lastPct) {
                  lastPct = pct
                  emitUpdateProgress("downloading", downloaded, total, pct)
                }
              }
              output.flush()
            }
          }

          emitUpdateProgress("verifying", downloaded, total.coerceAtLeast(downloaded), 100)
          if (downloaded < MIN_UPDATE_APK_BYTES) {
            throw IllegalStateException("Downloaded APK is unexpectedly small.")
          }
          val actualHash = md.digest().joinToString("") { "%02x".format(it) }
          if (actualHash != cleanHash) {
            throw SecurityException("SHA-256 verification failed — update discarded.")
          }

          if (!canInstallUnknownApps()) {
            pendingUpdateApkPath = apkFile.absolutePath
            emitUpdateProgress("permission_required", downloaded, downloaded, 100)
            runOnUiThread {
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                  val intent = Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName")
                  )
                  startActivity(intent)
                } catch (_: Exception) {
                  emitUpdateProgress("error", 0L, 0L, 0, "Enable 'Install unknown apps' for Nexus in Android Settings.")
                }
              }
            }
            return@launch
          }

          launchApkInstaller(apkFile)
        } catch (e: Exception) {
          try {
            if (apkFile.exists()) apkFile.delete()
          } catch (_: Exception) {
          }
          emitUpdateProgress("error", 0L, 0L, 0, e.message ?: "Update download failed.")
        } finally {
          conn?.disconnect()
          updateInProgress.set(false)
        }
      }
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
