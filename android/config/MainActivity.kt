package com.spandan.nexus

import android.Manifest
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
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
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : TauriActivity() {
  @Volatile private var attachedWebView: WebView? = null
  @Volatile private var lastKnownWebViewOrigin: String = ""
  @Volatile private var credentialManager: CredentialManager? = null
  @Volatile private var pendingConversationId: String? = null
  @Volatile private var pendingUpdateApkPath: String? = null
  @Volatile private var pendingCameraFile: java.io.File? = null
  @Volatile private var pendingCameraUri: Uri? = null
  @Volatile private var pendingCameraPhotoJs: String? = null
  private val updateInProgress = AtomicBoolean(false)
  private val fcmEpoch = java.util.concurrent.atomic.AtomicLong(0L)
  private val pendingTokenCleanups = java.util.concurrent.atomic.AtomicInteger(0)
  private val tokenWaiterLock = Any()
  private val tokenFetchWaiters = mutableListOf<() -> Unit>()
  private val secureRandom = SecureRandom()

  private val notificationPermissionLauncher = registerForActivityResult(
    ActivityResultContracts.RequestPermission()
  ) { granted ->
    isRequestingNotificationPerm.set(false)
    val effective = granted && hasNotificationPermissionInternal()
    Log.i(TAG, "POST_NOTIFICATIONS result granted=$effective")
    dispatchNotificationPermissionEvent(effective)
  }

  private val cameraPermissionLauncher = registerForActivityResult(
    ActivityResultContracts.RequestPermission()
  ) { granted ->
    if (granted) {
      launchNativeCamera()
    } else {
      dispatchCameraPhotoError("Camera permission was denied.")
    }
  }

  private val takePictureLauncher = registerForActivityResult(
    ActivityResultContracts.TakePicture()
  ) { success ->
    val savedPath = getSharedPreferences("nexus_camera", Context.MODE_PRIVATE)
      .getString("pending_camera_path", null)
    getSharedPreferences("nexus_camera", Context.MODE_PRIVATE)
      .edit()
      .remove("pending_camera_path")
      .apply()
    val camRoot = File(cacheDir, "camera")
    val savedFile = savedPath?.let { path ->
      try {
        val candidate = File(path)
        if (candidate.canonicalPath.startsWith(camRoot.canonicalPath + File.separator)) candidate else null
      } catch (_: Exception) {
        null
      }
    }
    val file = pendingCameraFile ?: savedFile
    pendingCameraFile = null
    pendingCameraUri = null
    if (!success || file == null || !file.exists() || file.length() <= 0L) {
      try { file?.delete() } catch (_: Exception) {}
      dispatchCameraJs("window.dispatchEvent(new CustomEvent('nexus-camera-cancelled'));")
      return@registerForActivityResult
    }
    lifecycleScope.launch(Dispatchers.IO) {
      try {
        val encoded = readAndResizeCameraJpeg(file)
        val payload = JSONObject()
          .put("name", "camera-${System.currentTimeMillis()}.jpg")
          .put("mimeType", "image/jpeg")
          .put("base64", encoded)
        dispatchCameraJs("window.dispatchEvent(new CustomEvent('nexus-camera-photo',{detail:${payload}}));")
      } catch (e: Exception) {
        Log.w(TAG, "Camera photo read failed: ${e.message}")
        dispatchCameraPhotoError("Could not process captured photo.")
      } finally {
        try { file.delete() } catch (_: Exception) {}
      }
    }
  }

  private fun dispatchCameraJs(script: String) {
    val task = Runnable {
      val wv = attachedWebView
      if (wv != null) {
        pendingCameraPhotoJs = null
        wv.evaluateJavascript(script, null)
      } else {
        pendingCameraPhotoJs = script
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      task.run()
    } else {
      runOnUiThread(task)
    }
  }

  private fun dispatchCameraPhotoError(message: String) {
    val payload = JSONObject().put("error", message)
    dispatchCameraJs("window.dispatchEvent(new CustomEvent('nexus-camera-photo',{detail:${payload}}));")
  }

  private fun launchNativeCamera() {
    runOnUiThread {
      try {
        val camDir = java.io.File(cacheDir, "camera").apply { mkdirs() }
        // Prune orphaned camera captures left behind if Android killed the activity mid-shot.
        val cutoff = System.currentTimeMillis() - 60L * 60L * 1000L
        camDir.listFiles()?.forEach { old ->
          if (old.isFile && old.lastModified() < cutoff) {
            try { old.delete() } catch (_: Exception) {}
          }
        }
        val photoFile = java.io.File(camDir, "photo-${System.currentTimeMillis()}.jpg")
        val authority = "${packageName}.fileprovider"
        val uri = FileProvider.getUriForFile(this@MainActivity, authority, photoFile)
        pendingCameraFile = photoFile
        pendingCameraUri = uri
        getSharedPreferences("nexus_camera", Context.MODE_PRIVATE)
          .edit()
          .putString("pending_camera_path", photoFile.absolutePath)
          .commit()
        takePictureLauncher.launch(uri)
      } catch (e: Exception) {
        Log.w(TAG, "launchNativeCamera failed: ${e.message}")
        try { pendingCameraFile?.delete() } catch (_: Exception) {}
        pendingCameraFile = null
        pendingCameraUri = null
        getSharedPreferences("nexus_camera", Context.MODE_PRIVATE)
          .edit()
          .remove("pending_camera_path")
          .apply()
        dispatchCameraPhotoError("Could not open camera.")
      }
    }
  }

  private fun readAndResizeCameraJpeg(file: java.io.File): String {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.absolutePath, bounds)
    val maxSide = 1920
    var sample = 1
    while (bounds.outWidth / sample > maxSide * 2 || bounds.outHeight / sample > maxSide * 2) {
      sample *= 2
    }
    val opts = BitmapFactory.Options().apply { inSampleSize = sample }
    var bmp = BitmapFactory.decodeFile(file.absolutePath, opts)
      ?: throw IllegalStateException("Failed to decode captured photo.")

    val orientation = try {
      ExifInterface(file.absolutePath).getAttributeInt(
        ExifInterface.TAG_ORIENTATION,
        ExifInterface.ORIENTATION_NORMAL
      )
    } catch (_: Exception) {
      ExifInterface.ORIENTATION_NORMAL
    }
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
      ExifInterface.ORIENTATION_TRANSPOSE -> {
        matrix.postRotate(90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
      ExifInterface.ORIENTATION_TRANSVERSE -> {
        matrix.postRotate(-90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
    }
    val longest = maxOf(bmp.width, bmp.height)
    if (longest > maxSide) {
      val scale = maxSide.toFloat() / longest.toFloat()
      matrix.postScale(scale, scale)
    }
    if (!matrix.isIdentity) {
      val transformed = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, matrix, true)
      if (transformed !== bmp) {
        bmp.recycle()
        bmp = transformed
      }
    }
    val out = java.io.ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.JPEG, 86, out)
    bmp.recycle()
    return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
  }

  private val channelEnsured = AtomicBoolean(false)
  private val isRequestingNotificationPerm = AtomicBoolean(false)
  private val callbackIdPattern = Regex("^[a-zA-Z0-9_-]{1,64}$")
  private val conversationIdPattern = Regex("^[a-zA-Z0-9_:-]{1,260}$")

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
    private val ALLOWED_AUTH_CUSTOM_TAB_HOSTS = setOf(
      "studio-9065238273-1cb46.firebaseapp.com",
      "studio-9065238273-1cb46.web.app",
      "accounts.google.com",
      "github.com",
      "nexus-client-eta.vercel.app"
    )
    private val BLOCKED_OPEN_MIMES = setOf(
      "application/vnd.android.package-archive",
      "text/html",
      "application/xhtml+xml",
      "text/webviewhtml",
      "message/rfc822",
      "image/svg+xml",
      "text/xml",
      "application/xml",
      "application/javascript",
      "text/javascript",
      "application/x-javascript",
      "application/x-sh",
      "text/x-shellscript"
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

    savedInstanceState?.getString("pending_camera_path")?.let { path ->
      try {
        val f = File(path)
        if (f.canonicalPath.startsWith(File(cacheDir, "camera").canonicalPath + File.separator)) {
          pendingCameraFile = f
        }
      } catch (_: Exception) {
        // Ignore malformed saved path
      }
    }
    savedInstanceState?.getString("pending_update_apk_path")?.let { path ->
      try {
        val f = File(path)
        if (f.canonicalPath.startsWith(File(cacheDir, "updates").canonicalPath + File.separator)) {
          pendingUpdateApkPath = f.absolutePath
        }
      } catch (_: Exception) {
        // Ignore malformed saved path
      }
    } ?: run {
      getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
        .getString("pending_update_apk_path", null)?.let { path ->
          try {
            val f = File(path)
            if (f.canonicalPath.startsWith(File(cacheDir, "updates").canonicalPath + File.separator)) {
              pendingUpdateApkPath = f.absolutePath
            }
          } catch (_: Exception) {
            // Ignore malformed saved path
          }
        }
    }

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = attachedWebView
        if (wv == null) {
          if (isFinishing || isDestroyed || isStateSavedSafe()) return
          isEnabled = false
          runCatching { onBackPressedDispatcher.onBackPressed() }
          isEnabled = true
          return
        }
        wv.evaluateJavascript(
          "(function(){var ev=new CustomEvent('nexus-android-back',{cancelable:true});return !window.dispatchEvent(ev);})()"
        ) { result ->
          if (result == "true" || isFinishing || isDestroyed || isStateSavedSafe()) return@evaluateJavascript
          isEnabled = false
          runCatching { onBackPressedDispatcher.onBackPressed() }
          isEnabled = true
        }
      }
    })

    extractConversationId(intent)?.let { convId ->
      pendingConversationId = convId
      if (NexusMessagingService.isDebugBuild(applicationContext)) {
        Log.i(TAG, "Cold-start notification deep-link captured for conversationId=$convId")
      } else {
        Log.i(TAG, "Cold-start notification deep-link captured")
      }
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
      if (NexusMessagingService.isDebugBuild(applicationContext)) {
        Log.i(TAG, "onNewIntent notification deep-link conversationId=$convId")
      } else {
        Log.i(TAG, "onNewIntent notification deep-link captured")
      }
      pendingConversationId = convId
      dispatchOpenConversation(convId)
    } else if (intent.data?.scheme == "nexus") {
      Log.i(TAG, "onNewIntent auth redirect scheme=${intent.data?.scheme} host=${intent.data?.host}")
    } else if (intent.action == Intent.ACTION_MAIN) {
      pendingConversationId = null
    }
  }

  private fun isStateSavedSafe(): Boolean {
    return try {
      supportFragmentManager.isStateSaved
    } catch (_: Exception) {
      false
    }
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    pendingCameraFile?.absolutePath?.let { outState.putString("pending_camera_path", it) }
    pendingUpdateApkPath?.let { outState.putString("pending_update_apk_path", it) }
  }

  private fun isAllowedAppOrigin(rawUrl: String?): Boolean {
    if (rawUrl.isNullOrBlank()) return false
    return try {
      val uri = Uri.parse(rawUrl)
      val scheme = uri.scheme?.lowercase() ?: return false
      val host = uri.host?.lowercase() ?: return false
      if (!uri.userInfo.isNullOrEmpty()) return false
      val port = uri.port
      if (host == "tauri.localhost") {
        if (scheme == "https" && (port == -1 || port == 443)) return true
        if (scheme == "http" && (port == -1 || port == 80)) return true
        return false
      }
      val isDebug = NexusMessagingService.isDebugBuild(applicationContext)
      if (isDebug && scheme == "http" && (host == "localhost" || host == "127.0.0.1")) return true
      false
    } catch (_: Exception) {
      false
    }
  }

  private fun isAllowedBridgeOrigin(): Boolean {
    val origin = lastKnownWebViewOrigin
    if (origin.isNotEmpty()) return isAllowedAppOrigin(origin)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) return false
    val wv = attachedWebView ?: return false
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return isAllowedAppOrigin(wv.url)
    }
    val latch = java.util.concurrent.CountDownLatch(1)
    var currentUrl: String? = null
    android.os.Handler(Looper.getMainLooper()).post {
      currentUrl = try { wv.url } catch (_: Exception) { null }
      latch.countDown()
    }
    return try {
      if (latch.await(150L, java.util.concurrent.TimeUnit.MILLISECONDS)) {
        isAllowedAppOrigin(currentUrl)
      } else {
        false
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      false
    }
  }

  private fun openExternalUrlInCustomTab(rawUrl: String) {
    val trimmed = rawUrl.trim()
    if (trimmed.contains('\\') || trimmed.any { it.isWhitespace() || it.code < 0x20 }) return
    val uri = try { Uri.parse(trimmed) } catch (_: Exception) { return }
    val scheme = uri.scheme?.lowercase() ?: return
    val host = uri.host?.lowercase() ?: return
    if (scheme != "https" || !uri.userInfo.isNullOrEmpty() || (uri.port != -1 && uri.port != 443)) return
    if (!ALLOWED_AUTH_CUSTOM_TAB_HOSTS.contains(host)) return
    runOnUiThread {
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

  private fun installWebViewOriginGuard(webView: WebView) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val existingUrl = webView.url
    if (!existingUrl.isNullOrBlank()) {
      lastKnownWebViewOrigin = existingUrl
    }
    val prev = webView.webViewClient
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val url = request?.url?.toString() ?: return true
        if (isAllowedAppOrigin(url)) {
          return if (view != null && request != null) {
            prev.shouldOverrideUrlLoading(view, request)
          } else {
            false
          }
        }
        // Block non-gesture subframe navigations so embedded content cannot silently launch intents.
        if (url.startsWith("https://", ignoreCase = true) && (request.isForMainFrame || request.hasGesture())) {
          val clean = url.trim()
          if (clean.contains('\\') || clean.any { it.isWhitespace() || it.code < 0x20 }) return true
          try {
            val uri = Uri.parse(clean)
            if (uri.scheme?.lowercase() != "https" || !uri.userInfo.isNullOrEmpty() || (uri.port != -1 && uri.port != 443)) {
              return true
            }
            if (ALLOWED_AUTH_CUSTOM_TAB_HOSTS.contains(uri.host?.lowercase())) {
              openExternalUrlInCustomTab(clean)
            } else {
              startActivity(Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              })
            }
          } catch (_: Exception) {
            // No handler available
          }
        }
        return true
      }

      override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
        if (url != null) lastKnownWebViewOrigin = url
        if (view != null && url != null) {
          prev.onPageStarted(view, url, favicon)
        }
      }

      override fun onPageFinished(view: WebView?, url: String?) {
        if (url != null) lastKnownWebViewOrigin = url
        if (view != null && url != null) {
          prev.onPageFinished(view, url)
        }
      }

      override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
        if (url != null) lastKnownWebViewOrigin = url
        if (view != null && url != null) {
          prev.doUpdateVisitedHistory(view, url, isReload)
        }
      }

      override fun onReceivedError(
        view: WebView?,
        request: WebResourceRequest?,
        error: android.webkit.WebResourceError?
      ) {
        if (view != null && request != null && error != null) {
          prev.onReceivedError(view, request, error)
        }
      }

      override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?
      ): android.webkit.WebResourceResponse? {
        return if (view != null && request != null) {
          prev.shouldInterceptRequest(view, request)
        } else {
          null
        }
      }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    val attachStartMs = SystemClock.elapsedRealtime()
    super.onWebViewCreate(webView)
    attachedWebView = webView
    installWebViewOriginGuard(webView)
    webView.addJavascriptInterface(NexusAuthBridge(), "NexusAndroidAuth")
    pendingCameraPhotoJs?.let { script ->
      pendingCameraPhotoJs = null
      webView.post {
        if (attachedWebView === webView && !isFinishing && !isDestroyed) {
          webView.evaluateJavascript(script, null)
        }
      }
    }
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
    // — re-verifying SHA-256 + package/cert signature before launching PackageInstaller!
    val stagedPath = pendingUpdateApkPath
    if (stagedPath != null && canInstallUnknownApps()) {
      val apkFile = File(stagedPath)
      val allowedDir = File(cacheDir, "updates")
      if (updateInProgress.compareAndSet(false, true)) {
        pendingUpdateApkPath = null
        val prefs = getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
        val expectedSha = prefs.getString("pending_update_sha256", null)?.trim()?.lowercase()
        prefs.edit().remove("pending_update_apk_path").remove("pending_update_sha256").apply()
        if (
          apkFile.exists() &&
          expectedSha != null &&
          apkFile.canonicalPath.startsWith(allowedDir.canonicalPath + File.separator)
        ) {
          lifecycleScope.launch(Dispatchers.IO) {
            try {
              val ok = try {
                computeSha256Hex(apkFile) == expectedSha && verifyApkArchive(apkFile)
              } catch (_: Exception) {
                false
              }
              if (ok) {
                launchApkInstaller(apkFile)
              } else {
                try { apkFile.delete() } catch (_: Exception) {}
                emitUpdateProgress("error", 0L, 0L, 0, "Security check failed — update discarded.")
              }
            } finally {
              updateInProgress.set(false)
            }
          }
        } else {
          updateInProgress.set(false)
        }
      }
    }
  }

  override fun onPause() {
    // Keep isActivityForeground = true until onStop() so translucent permission dialogs,
    // Credential Manager sheets, or brief overlays do not fire duplicate heads-up pushes.
    super.onPause()
  }

  override fun onStop() {
    if (activeInstanceRef?.get() === this) {
      isActivityForeground = false
    }
    if (attachedWebView != null) {
      evaluateJs("window.dispatchEvent(new CustomEvent('nexus-app-pause'));")
    }
    super.onStop()
  }

  override fun onDestroy() {
    if (activeInstanceRef?.get() === this) {
      isActivityForeground = false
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
    super.onDestroy()
  }

  @Synchronized
  private fun getOrCreateCredentialManager(): CredentialManager {
    credentialManager?.let { return it }
    val created = CredentialManager.create(this@MainActivity)
    credentialManager = created
    return created
  }

  private fun buildGoogleRequest(cleanClientId: String): GetCredentialRequest {
    val nonceBytes = ByteArray(24)
    secureRandom.nextBytes(nonceBytes)
    val nonce = Base64.encodeToString(nonceBytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    val signInWithGoogleOption = GetSignInWithGoogleOption.Builder(cleanClientId)
      .setNonce(nonce)
      .build()
    return GetCredentialRequest.Builder()
      .addCredentialOption(signInWithGoogleOption)
      .build()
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
    if (intent.action != ACTION_OPEN_CONVERSATION) return null
    if (intent.data?.scheme == "nexus") return null
    val expectedNonce = NexusMessagingService.getOrCreateLaunchNonce(applicationContext)
    val providedNonce = intent.getStringExtra(NexusMessagingService.EXTRA_LAUNCH_NONCE) ?: return null
    if (!java.security.MessageDigest.isEqual(
        expectedNonce.toByteArray(Charsets.UTF_8),
        providedNonce.toByteArray(Charsets.UTF_8)
      )
    ) {
      return null
    }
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
        ALLOWED_UPDATE_HOSTS.contains(host)
      }
    } catch (_: Exception) {
      false
    }
  }

  private fun computeSha256Hex(file: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buf = ByteArray(32 * 1024)
      while (true) {
        val n = input.read(buf)
        if (n <= 0) break
        md.update(buf, 0, n)
      }
    }
    return md.digest().joinToString("") { "%02x".format(it) }
  }

  private fun verifyApkArchive(apkFile: File): Boolean {
    if (!apkFile.exists() || apkFile.length() < MIN_UPDATE_APK_BYTES) return false
    val magic = ByteArray(4)
    val read = apkFile.inputStream().use { it.read(magic) }
    if (read < 4 || magic[0] != 0x50.toByte() || magic[1] != 0x4b.toByte() || magic[2] != 0x03.toByte() || magic[3] != 0x04.toByte()) {
      return false
    }
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val archiveInfo = packageManager.getPackageArchiveInfo(
          apkFile.absolutePath,
          PackageManager.GET_SIGNING_CERTIFICATES
        ) ?: return false
        if (archiveInfo.packageName != packageName) return false
        val currentInfo = packageManager.getPackageInfo(
          packageName,
          PackageManager.GET_SIGNING_CERTIFICATES
        )
        val isValidVersion = if (archiveInfo.longVersionCode > currentInfo.longVersionCode) {
          true
        } else if (archiveInfo.longVersionCode == currentInfo.longVersionCode) {
          // Tauri maps prerelease and final builds of the same X.Y.Z to identical versionCode.
          isNewerSemver(archiveInfo.versionName ?: "", currentInfo.versionName ?: "")
        } else {
          false
        }
        if (!isValidVersion) return false
        val newSigs = archiveInfo.signingInfo?.apkContentsSigners?.map {
          MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
        }?.toSet() ?: return false
        val curSigs = currentInfo.signingInfo?.apkContentsSigners?.map {
          MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
        }?.toSet() ?: return false
        newSigs.isNotEmpty() && curSigs.isNotEmpty() && newSigs == curSigs
      } else {
        @Suppress("DEPRECATION")
        val archiveInfo = packageManager.getPackageArchiveInfo(
          apkFile.absolutePath,
          PackageManager.GET_SIGNATURES
        ) ?: return false
        if (archiveInfo.packageName != packageName) return false
        @Suppress("DEPRECATION")
        val currentInfo = packageManager.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        @Suppress("DEPRECATION")
        val isValidVersion = if (archiveInfo.versionCode > currentInfo.versionCode) {
          true
        } else if (archiveInfo.versionCode == currentInfo.versionCode) {
          isNewerSemver(archiveInfo.versionName ?: "", currentInfo.versionName ?: "")
        } else {
          false
        }
        if (!isValidVersion) return false
        @Suppress("DEPRECATION")
        val newSigs = archiveInfo.signatures?.map {
          MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
        }?.toSet() ?: return false
        @Suppress("DEPRECATION")
        val curSigs = currentInfo.signatures?.map {
          MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b) }
        }?.toSet() ?: return false
        newSigs.isNotEmpty() && curSigs.isNotEmpty() && newSigs == curSigs
      }
    } catch (e: Exception) {
      Log.w(TAG, "APK verification failed: ${e.message}")
      false
    }
  }

  private class UserFacingUpdateException(message: String) : Exception(message)

  private fun openSafeUpdateConnection(initialUrl: String): HttpURLConnection {
    var currentUrl = initialUrl.trim()
    for (hop in 0..5) {
      if (!isAllowedUpdateUrl(currentUrl)) {
        Log.w(TAG, "Blocked untrusted update host")
        throw UserFacingUpdateException("Update source could not be verified.")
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
        if (loc.startsWith("/") && !loc.startsWith("//")) {
          val base = URL(currentUrl)
          currentUrl = "https://${base.host}$loc"
          continue
        }
        Log.w(TAG, "Blocked invalid update redirect")
        throw UserFacingUpdateException("Update source could not be verified.")
      }
      if (code == 404) {
        conn.disconnect()
        throw UserFacingUpdateException("No published release found yet.")
      }
      if (code !in 200..299) {
        conn.disconnect()
        Log.w(TAG, "Update server returned HTTP $code")
        throw UserFacingUpdateException("Update server is temporarily unavailable. Please try again later.")
      }
      return conn
    }
    throw UserFacingUpdateException("Too many redirects while fetching update.")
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
        Log.w(TAG, "launchApkInstaller failed: ${e.message}")
        emitUpdateProgress("error", 0L, 0L, 0, "Could not open the update installer. Please try again.")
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

  private fun isNewerSemver(candidate: String, current: String): Boolean {
    return NexusUpdateJobService.isNewer(candidate, current)
  }

  private fun beginTokenCleanupOp(): () -> Unit {
    pendingTokenCleanups.incrementAndGet()
    val finished = AtomicBoolean(false)
    return {
      if (finished.compareAndSet(false, true)) {
        if (pendingTokenCleanups.decrementAndGet() <= 0) {
          val waiters = synchronized(tokenWaiterLock) {
            val copy = tokenFetchWaiters.toList()
            tokenFetchWaiters.clear()
            copy
          }
          for (w in waiters) w()
        }
      }
    }
  }

  private fun fetchAndCacheFcmToken() {
    val myEpoch = fcmEpoch.get()
    val runFetch = {
      if (fcmEpoch.get() == myEpoch) {
        try {
          FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            if (fcmEpoch.get() != myEpoch) return@addOnCompleteListener
            if (!task.isSuccessful) {
              Log.w(TAG, "FCM token fetch failed: ${task.exception?.message}")
              return@addOnCompleteListener
            }
            val token = task.result?.trim() ?: return@addOnCompleteListener
            if (token.isNotEmpty() && fcmEpoch.get() == myEpoch) {
              NexusMessagingService.saveToken(applicationContext, token)
              Log.i(TAG, "FCM token ready (len=${token.length})")
              dispatchFcmToken(token)
            }
          }
        } catch (e: Exception) {
          Log.w(TAG, "FCM token request skipped: ${e.message}")
        }
      }
    }
    if (pendingTokenCleanups.get() > 0) {
      val started = AtomicBoolean(false)
      val trigger = {
        if (started.compareAndSet(false, true)) runFetch()
      }
      synchronized(tokenWaiterLock) {
        tokenFetchWaiters.add(trigger)
      }
      // Bounded fallback so a hung deleteToken() can never stall new sign-in pushes forever.
      android.os.Handler(Looper.getMainLooper()).postDelayed({
        synchronized(tokenWaiterLock) { tokenFetchWaiters.remove(trigger) }
        trigger()
      }, 3000L)
      if (pendingTokenCleanups.get() <= 0) {
        synchronized(tokenWaiterLock) { tokenFetchWaiters.remove(trigger) }
        trigger()
      }
    } else {
      runFetch()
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
      if (!isAllowedBridgeOrigin()) return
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
      Log.i(TAG, "[$callbackId] signInWithGoogle tap warmCM=$warmCM")

      // Dispatch directly onto Main.immediate via thread-safe lifecycleScope (no redundant runOnUiThread hop).
      lifecycleScope.launch(Dispatchers.Main.immediate) {
        val coroutineEnterMs = SystemClock.elapsedRealtime() - tapMs
        try {
          val cm = getOrCreateCredentialManager()
          val cmReadyMs = SystemClock.elapsedRealtime() - tapMs
          val request = buildGoogleRequest(cleanClientId)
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
              .put("error", "No Google account found on this device."),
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
              .put("error", "Google sign-in is unavailable on this device."),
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
              .put("error", "Google sign-in could not be completed. Please try again."),
            tapMs
          )
        }
      }
    }

    @JavascriptInterface
    fun openCustomTab(url: String) {
      if (!isAllowedBridgeOrigin()) return
      openExternalUrlInCustomTab(url)
    }

    @JavascriptInterface
    fun hasNotificationPermission(): Boolean {
      if (!isAllowedBridgeOrigin()) return false
      return hasNotificationPermissionInternal()
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
      if (!isAllowedBridgeOrigin()) return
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
          notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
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
      showNotificationWithIdInternal(title, body, target, category, timestampMs, messageId, "")
    }

    @JavascriptInterface
    fun showNotificationWithSender(
      title: String,
      body: String,
      target: String,
      category: String,
      timestampMs: Double,
      messageId: String,
      senderName: String
    ) {
      showNotificationWithIdInternal(title, body, target, category, timestampMs, messageId, senderName)
    }

    private fun showNotificationWithIdInternal(
      title: String,
      body: String,
      target: String,
      category: String,
      timestampMs: Double,
      messageId: String,
      senderName: String
    ) {
      if (!isAllowedBridgeOrigin()) return
      if (!hasNotificationPermissionInternal()) return
      ensureNotificationChannel()

      val safeTitle = title.trim().take(MAX_TITLE_LEN).ifEmpty { "Nexus" }
      val safeBody = body.trim().take(MAX_BODY_LEN)
      val rawTarget = target.trim()
      val safeTarget = if (conversationIdPattern.matches(rawTarget)) rawTarget else ""
      val normCat = category.trim().lowercase()
      val safeMsgId = messageId.trim().take(128)
      val safeSenderArg = senderName.trim().take(MAX_TITLE_LEN)
      val (resolvedSender, resolvedBody) = if (normCat == "group_message") {
        NexusMessagingService.normalizeGroupNotificationText(safeBody, safeSenderArg, safeTitle)
      } else {
        Pair(safeSenderArg.ifEmpty { safeTitle }, safeBody)
      }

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

      // Derive conversationId from `req-in:<convId>` / `req-acc:<convId>` / `req-dec:<convId>`
      // so notification IDs match NexusMessagingService exactly and never duplicate friend requests.
      val derivedConvId = when {
        safeMsgId.startsWith("req-in:") -> safeMsgId.removePrefix("req-in:")
        safeMsgId.startsWith("req-acc:") -> safeMsgId.removePrefix("req-acc:")
        safeMsgId.startsWith("req-dec:") -> safeMsgId.removePrefix("req-dec:")
        else -> ""
      }
      val notificationId = NexusMessagingService.computeNotificationId(
        normCat,
        safeTarget,
        safeWhen,
        safeMsgId,
        derivedConvId
      )
      val groupKey = if (
        normCat == "friend_request_received" ||
        normCat == "friend_request_accepted" ||
        normCat == "friend_request_sent" ||
        normCat == "friend_request_declined"
      ) {
        "nexus_friend_requests"
      } else {
        "nexus_${normCat}_${safeTarget.ifEmpty { "general" }}"
      }

      val openIntent = Intent(this@MainActivity, MainActivity::class.java).apply {
        action = ACTION_OPEN_CONVERSATION
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        if (safeTarget.isNotEmpty()) {
          putExtra(EXTRA_CONVERSATION_ID, safeTarget)
        }
        putExtra(
          NexusMessagingService.EXTRA_LAUNCH_NONCE,
          NexusMessagingService.getOrCreateLaunchNonce(this@MainActivity)
        )
      }

      val pendingIntent = PendingIntent.getActivity(
        this@MainActivity,
        notificationId,
        openIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )

      val avatarBmp = NexusMessagingService.renderAvatarBitmap(
        if (normCat == "group_message") resolvedSender else safeTitle,
        normCat,
        NexusMessagingService.loadConversationAvatar(this@MainActivity, safeTarget)
      )
      val builder = NotificationCompat.Builder(this@MainActivity, channelId)
        .setSmallIcon(smallIcon)
        .setContentTitle(safeTitle)
        .setContentText(resolvedBody)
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
        body = resolvedBody,
        senderName = resolvedSender,
        target = safeTarget,
        sentAtMs = safeWhen,
        avatarBmp = avatarBmp,
        openIntent = openIntent
      )

      try {
        val manager = NotificationManagerCompat.from(this@MainActivity)
        manager.notify(notificationId, builder.build())
        if (NexusMessagingService.shouldPostGroupSummary(this@MainActivity, normCat, groupKey)) {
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
      if (!isAllowedBridgeOrigin()) return ""
      val convId = pendingConversationId ?: return ""
      pendingConversationId = null
      return convId
    }

    @JavascriptInterface
    fun getFcmToken(): String {
      if (!isAllowedBridgeOrigin()) return ""
      val cached = NexusMessagingService.getCachedToken(applicationContext)
      if (cached.isEmpty()) {
        fetchAndCacheFcmToken()
      }
      return cached
    }

    @JavascriptInterface
    fun refreshFcmToken() {
      if (!isAllowedBridgeOrigin()) return
      fetchAndCacheFcmToken()
    }

    @JavascriptInterface
    fun clearFcmToken() {
      if (!isAllowedBridgeOrigin()) return
      fcmEpoch.incrementAndGet()
      pendingConversationId = null
      activeOpenConversationId = null
      pendingUpdateApkPath = null
      pendingCameraPhotoJs = null
      val staleCamFile = pendingCameraFile
      pendingCameraFile = null
      pendingCameraUri = null
      NexusMessagingService.bumpNotifEpoch(applicationContext)
      evaluateJs("delete window.__nexusFcmToken; delete window.__nexusPendingConversationId;")
      val finishIo = beginTokenCleanupOp()
      lifecycleScope.launch(Dispatchers.IO) {
        try {
          try { staleCamFile?.delete() } catch (_: Exception) {}
          NexusMessagingService.clearToken(applicationContext)
          NexusMessagingService.clearAllNotificationState(applicationContext)
          try {
            NotificationManagerCompat.from(applicationContext).cancelAll()
          } catch (_: Exception) {
            // Non-fatal
          }
        } finally {
          finishIo()
        }
      }
      val finishDel = beginTokenCleanupOp()
      try {
        val task = FirebaseMessaging.getInstance().deleteToken()
        task.addOnCompleteListener { finishDel() }
        android.os.Handler(Looper.getMainLooper()).postDelayed({ finishDel() }, 3000L)
      } catch (_: Exception) {
        finishDel()
      }
    }

    @JavascriptInterface
    fun syncConversationKey(convId: String, rawKeyBase64: String) {
      if (!isAllowedBridgeOrigin()) return
      NexusMessagingService.saveConversationKey(applicationContext, convId.trim(), rawKeyBase64)
    }

    @JavascriptInterface
    fun syncConversationAvatar(convId: String, avatarDataUrl: String) {
      if (!isAllowedBridgeOrigin()) return
      NexusMessagingService.saveConversationAvatar(applicationContext, convId.trim(), avatarDataUrl)
    }

    @JavascriptInterface
    fun syncConversationChannel(convId: String, displayName: String) {
      if (!isAllowedBridgeOrigin()) return
      NexusMessagingService.getOrCreateConversationChannel(
        applicationContext,
        convId.trim(),
        displayName.trim()
      )
    }

    @JavascriptInterface
    fun consumeDeliveredNotifIds(): String {
      if (!isAllowedBridgeOrigin()) return "[]"
      return NexusMessagingService.consumeDeliveredNotifIds(applicationContext)
    }

    @JavascriptInterface
    fun setActiveConversation(conversationId: String) {
      if (!isAllowedBridgeOrigin()) return
      val raw = conversationId.trim()
      activeOpenConversationId = if (raw.isNotEmpty() && conversationIdPattern.matches(raw)) raw else null
    }

    @JavascriptInterface
    fun getAppVersion(): String {
      if (!isAllowedBridgeOrigin()) return "0.0.0"
      return getAppVersionName()
    }

    @JavascriptInterface
    fun checkAppUpdate(callbackId: String) {
      if (!isAllowedBridgeOrigin()) return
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
              if (sb.length + n > 262_144) throw UserFacingUpdateException("Update details were too large. Please try again later.")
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
          Log.w(TAG, "checkAppUpdate failed: ${e.message}")
          val safeMsg = if (e is UserFacingUpdateException) {
            e.message ?: "Could not check for updates."
          } else {
            "Could not check for updates. Please try again."
          }
          sendAuthCallback(
            callbackId,
            JSONObject()
              .put("ok", false)
              .put("error", safeMsg)
          )
        } finally {
          conn?.disconnect()
        }
      }
    }

    @JavascriptInterface
    fun downloadAndInstallUpdate(url: String, expectedSha256: String, expectedSize: Double) {
      if (!isAllowedBridgeOrigin()) return
      val _ignoredUrl = url
      val _ignoredHash = expectedSha256
      val _ignoredSize = expectedSize
      if (!updateInProgress.compareAndSet(false, true)) return

      lifecycleScope.launch(Dispatchers.IO) {
        var manifestConn: HttpURLConnection? = null
        var conn: HttpURLConnection? = null
        val updatesDir = File(cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "nexus-update.apk")
        try {
          if (apkFile.exists()) apkFile.delete()
          manifestConn = openSafeUpdateConnection(UPDATE_MANIFEST_URL)
          val rawManifest = manifestConn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
            val sb = StringBuilder()
            val buf = CharArray(4096)
            while (true) {
              val n = reader.read(buf)
              if (n <= 0) break
              if (sb.length + n > 262_144) throw UserFacingUpdateException("Update details were too large. Please try again later.")
              sb.append(buf, 0, n)
            }
            sb.toString()
          }
          manifestConn.disconnect()
          manifestConn = null

          val manifest = JSONObject(rawManifest)
          val manifestVersion = manifest.optString("version", "").trim()
          if (!isNewerSemver(manifestVersion, getAppVersionName())) {
            throw UserFacingUpdateException("You already have the latest version installed.")
          }
          val androidAsset = manifest.optJSONObject("platforms")?.optJSONObject("android-universal")
          val verifiedUrl = androidAsset?.optString("url", "")?.trim() ?: ""
          val cleanHash = androidAsset?.optString("sha256", "")?.trim()?.lowercase() ?: ""
          val manifestSize = androidAsset?.optLong("size", 0L) ?: 0L
          if (!isAllowedUpdateUrl(verifiedUrl) || !SHA256_HEX_RE.matches(cleanHash)) {
            throw UserFacingUpdateException("Update details could not be verified.")
          }

          emitUpdateProgress("downloading", 0L, manifestSize.coerceAtLeast(0L), 0)
          conn = openSafeUpdateConnection(verifiedUrl)
          val headerLen = conn.contentLengthLong
          val total = if (headerLen > 0L) headerLen else manifestSize.coerceAtLeast(0L)
          if (total > MAX_UPDATE_APK_BYTES) {
            throw UserFacingUpdateException("Update package exceeds size limit.")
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
                  throw UserFacingUpdateException("Downloaded update exceeded size limit.")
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
            throw UserFacingUpdateException("Downloaded update is incomplete. Please try again.")
          }
          val actualHash = md.digest().joinToString("") { "%02x".format(it) }
          if (actualHash != cleanHash || !verifyApkArchive(apkFile)) {
            throw UserFacingUpdateException("Security check failed — update discarded.")
          }

          if (!canInstallUnknownApps()) {
            pendingUpdateApkPath = apkFile.absolutePath
            getSharedPreferences("nexus_updater", Context.MODE_PRIVATE)
              .edit()
              .putString("pending_update_apk_path", apkFile.absolutePath)
              .putString("pending_update_sha256", cleanHash)
              .commit()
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
          Log.w(TAG, "downloadAndInstallUpdate failed: ${e.message}")
          try {
            if (apkFile.exists()) apkFile.delete()
          } catch (_: Exception) {
          }
          val safeMsg = if (e is UserFacingUpdateException) {
            e.message ?: "Update download failed."
          } else {
            "Update download failed. Please try again."
          }
          emitUpdateProgress("error", 0L, 0L, 0, safeMsg)
        } finally {
          manifestConn?.disconnect()
          conn?.disconnect()
          updateInProgress.set(false)
        }
      }
    }

    @JavascriptInterface
    fun syncNotificationPrefs(prefsJson: String) {
      if (!isAllowedBridgeOrigin()) return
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
      if (!isAllowedBridgeOrigin()) return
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

    @JavascriptInterface
    fun captureCameraPhoto(): Boolean {
      if (!isAllowedBridgeOrigin()) return false
      return try {
        runOnUiThread {
          if (
            ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
          ) {
            launchNativeCamera()
          } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
          }
        }
        true
      } catch (e: Exception) {
        Log.w(TAG, "captureCameraPhoto failed: ${e.message}")
        false
      }
    }

    private fun saveBytesToDevice(
      fileName: String,
      mimeType: String,
      base64Data: String,
      showToast: Boolean
    ): JSONObject? {
      if (!isAllowedBridgeOrigin()) return null
      return try {
        val rawB64 = base64Data.trim()
        // 12 MB binary encoded in base64 is ~16.78M chars.
        if (rawB64.isEmpty() || rawB64.length > 17_000_000) return null
        val bytes = Base64.decode(rawB64, Base64.DEFAULT)
        if (bytes.isEmpty() || bytes.size > 12 * 1024 * 1024) return null

        val cleanName = fileName
          .trim()
          .replace(Regex("[^A-Za-z0-9._-]"), "_")
          .trimStart('.')
          .ifEmpty { "nexus_file" }
          .take(96)
        val rawMime = mimeType.substringBefore(';').trim().lowercase()
        val safeMime =
          if (Regex("^[a-z0-9.+-]+/[a-z0-9.+-]+$").matches(rawMime)) rawMime else "application/octet-stream"
        val isImage = safeMime.startsWith("image/") && safeMime != "image/svg+xml"
        val folderLabel = if (isImage) "Pictures/Nexus" else "Download/Nexus"
        var resolvedName = cleanName
        var savedUriString = ""

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          val resolver = contentResolver
          val collection = if (isImage) {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
          } else {
            MediaStore.Downloads.EXTERNAL_CONTENT_URI
          }
          val relPath = if (isImage) {
            "${Environment.DIRECTORY_PICTURES}/Nexus"
          } else {
            "${Environment.DIRECTORY_DOWNLOADS}/Nexus"
          }
          val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, cleanName)
            put(MediaStore.MediaColumns.MIME_TYPE, safeMime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relPath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
          }
          val uri = resolver.insert(collection, values) ?: return null
          try {
            resolver.openOutputStream(uri)?.use { out ->
              out.write(bytes)
              out.flush()
            } ?: run {
              resolver.delete(uri, null, null)
              return null
            }
            val doneValues = ContentValues().apply {
              put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            val updatedRows = resolver.update(uri, doneValues, null, null)
            if (updatedRows <= 0) {
              resolver.delete(uri, null, null)
              return null
            }
            savedUriString = uri.toString()
            try {
              resolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                null,
                null,
                null
              )?.use { cursor ->
                if (cursor.moveToFirst()) {
                  val actual = cursor.getString(0)?.trim()
                  if (!actual.isNullOrEmpty()) {
                    resolvedName = actual
                  }
                }
              }
            } catch (_: Exception) {
              // Keep sanitized requested name if MediaStore query fails
            }
          } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
          }
        } else {
          val baseDir = getExternalFilesDir(
            if (isImage) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS
          ) ?: filesDir
          val outDir = File(baseDir, "Nexus").apply { mkdirs() }
          var outFile = File(outDir, cleanName)
          if (outFile.exists()) {
            val dot = cleanName.lastIndexOf('.')
            val stem = if (dot > 0) cleanName.substring(0, dot) else cleanName
            val ext = if (dot > 0) cleanName.substring(dot) else ""
            var i = 1
            while (outFile.exists() && i < 1000) {
              outFile = File(outDir, "$stem ($i)$ext")
              i += 1
            }
            resolvedName = outFile.name
          }
          outFile.writeBytes(bytes)
          savedUriString = try {
            FileProvider.getUriForFile(
              this@MainActivity,
              "${packageName}.fileprovider",
              outFile
            ).toString()
          } catch (_: Exception) {
            ""
          }
        }

        if (showToast) {
          val toastLabel = if (isImage) "Saved to Gallery" else "Saved to Downloads"
          runOnUiThread {
            Toast.makeText(this@MainActivity, toastLabel, Toast.LENGTH_SHORT).show()
          }
        }
        JSONObject()
          .put("ok", true)
          .put("uri", savedUriString)
          .put("displayName", resolvedName)
          .put("displayPath", "$folderLabel/$resolvedName")
          .put("mimeType", safeMime)
          .put("isImage", isImage)
      } catch (e: Exception) {
        Log.w(TAG, "saveBytesToDevice failed: ${e.message}")
        if (showToast) {
          runOnUiThread {
            Toast.makeText(this@MainActivity, "Could not save file", Toast.LENGTH_SHORT).show()
          }
        }
        null
      }
    }

    @JavascriptInterface
    fun saveFileBase64(fileName: String, mimeType: String, base64Data: String): Boolean {
      return saveBytesToDevice(fileName, mimeType, base64Data, showToast = true) != null
    }

    @JavascriptInterface
    fun saveFileBase64WithUri(fileName: String, mimeType: String, base64Data: String): String {
      return saveBytesToDevice(fileName, mimeType, base64Data, showToast = false)?.toString() ?: ""
    }

    @JavascriptInterface
    fun openSavedFile(uriString: String, mimeType: String): Boolean {
      if (!isAllowedBridgeOrigin()) return false
      val trimmed = uriString.trim()
      if (!trimmed.startsWith("content://")) return false
      val safeMime = mimeType.substringBefore(';').trim().lowercase().ifEmpty { "application/octet-stream" }
      if (BLOCKED_OPEN_MIMES.contains(safeMime) || safeMime.endsWith("/*")) {
        return false
      }
      return try {
        val uri = Uri.parse(trimmed)
        val authority = uri.authority?.lowercase() ?: return false
        val ownAuthority = "${packageName}.fileprovider".lowercase()
        val allowedAuthority = authority == ownAuthority || authority == "media"
        if (!allowedAuthority) return false
        val resolverMime = try {
          contentResolver.getType(uri)?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        } catch (_: Exception) {
          ""
        }
        if (resolverMime.isNotEmpty() && (BLOCKED_OPEN_MIMES.contains(resolverMime) || resolverMime.endsWith("/*"))) {
          return false
        }
        if (authority == ownAuthority) {
          val firstSeg = uri.pathSegments.firstOrNull()?.lowercase() ?: ""
          if (firstSeg !in setOf("saved_pictures", "saved_downloads", "saved_internal")) return false
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          val ownerOk = try {
            contentResolver.query(
              uri,
              arrayOf(
                MediaStore.MediaColumns.OWNER_PACKAGE_NAME,
                MediaStore.MediaColumns.RELATIVE_PATH
              ),
              null,
              null,
              null
            )?.use { c ->
              if (!c.moveToFirst()) return@use false
              val ownerPkg = if (!c.isNull(0)) c.getString(0)?.trim().orEmpty() else ""
              val relPath = if (!c.isNull(1)) c.getString(1)?.trim().orEmpty() else ""
              if (ownerPkg.isNotEmpty()) {
                ownerPkg == packageName
              } else {
                relPath.equals("Pictures/Nexus", ignoreCase = true) ||
                  relPath.startsWith("Pictures/Nexus/", ignoreCase = true) ||
                  relPath.equals("Download/Nexus", ignoreCase = true) ||
                  relPath.startsWith("Download/Nexus/", ignoreCase = true)
              }
            } ?: false
          } catch (_: Exception) {
            false
          }
          if (!ownerOk) return false
        } else {
          return false
        }
        val queriedName = try {
          contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getString(0)?.trim().orEmpty() else ""
          }.orEmpty()
        } catch (_: Exception) {
          ""
        }
        if (authority == "media" && queriedName.isEmpty()) return false
        val displayName = queriedName.ifEmpty { uri.lastPathSegment.orEmpty() }.trimEnd('.', ' ')
        val ext = displayName.substringAfterLast('.', "").trim().lowercase()
        val blockedExts = setOf(
          "apk", "apks", "xapk", "apkx", "aab", "dex", "jar", "so",
          "html", "htm", "xhtml", "xht", "shtml", "mht", "mhtml", "svg", "svgz",
          "xml", "xsl", "xslt", "hta", "lnk", "ps1", "py",
          "js", "mjs", "sh", "bat", "cmd", "exe", "msi"
        )
        if (ext.isNotEmpty() && blockedExts.contains(ext)) {
          return false
        }
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, safeMime)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(viewIntent)
        true
      } catch (e: Exception) {
        Log.w(TAG, "openSavedFile failed: ${e.message}")
        false
      }
    }

    @JavascriptInterface
    fun openSavedFolder(isImage: Boolean): Boolean {
      if (!isAllowedBridgeOrigin()) return false
      val candidates = mutableListOf<Intent>()
      if (isImage) {
        candidates.add(
          Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_GALLERY).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
        )
        candidates.add(
          Intent(Intent.ACTION_VIEW).apply {
            setType("image/*")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
        )
      } else {
        candidates.add(
          Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          candidates.add(
            Intent(Intent.ACTION_VIEW).apply {
              setDataAndType(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                "vnd.android.document/directory"
              )
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
          )
        }
      }
      for (intent in candidates) {
        try {
          startActivity(intent)
          return true
        } catch (_: Exception) {
          // Try next fallback intent
        }
      }
      return false
    }
  }
}
