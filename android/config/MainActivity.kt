package com.spandan.nexus

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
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
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var attachedWebView: WebView? = null
  private val callbackIdPattern = Regex("^[a-zA-Z0-9_-]{1,64}$")

  companion object {
    private const val TAG = "NexusAuth"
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
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    attachedWebView = webView
    webView.addJavascriptInterface(NexusAuthBridge(), "NexusAndroidAuth")
    Log.i(TAG, "NexusAndroidAuth JS bridge attached")
  }

  private fun sendAuthCallback(callbackId: String, payload: JSONObject) {
    if (!callbackIdPattern.matches(callbackId)) return
    val js = "window.__nexusAndroidAuthCallback && window.__nexusAndroidAuthCallback(${JSONObject.quote(callbackId)}, ${payload});"
    runOnUiThread {
      attachedWebView?.evaluateJavascript(js, null)
    }
  }

  private inner class NexusAuthBridge {
    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun signInWithGoogle(webClientId: String, callbackId: String) {
      if (!callbackIdPattern.matches(callbackId)) return
      val cleanClientId = webClientId.trim()
      if (cleanClientId.isEmpty()) {
        Log.w(TAG, "signInWithGoogle called with empty webClientId")
        sendAuthCallback(
          callbackId,
          JSONObject()
            .put("ok", false)
            .put("fallback", true)
            .put("error", "Missing Google Web Client ID.")
        )
        return
      }

      runOnUiThread {
        lifecycleScope.launch {
          try {
            Log.i(TAG, "Launching native Sign in with Google sheet")
            val credentialManager = CredentialManager.create(this@MainActivity)
            // Explicit "Continue with Google" button option (never blocked by One Tap cooldown)
            val signInWithGoogleOption = GetSignInWithGoogleOption.Builder(cleanClientId).build()

            val request = GetCredentialRequest.Builder()
              .addCredentialOption(signInWithGoogleOption)
              .build()

            val result = credentialManager.getCredential(
              context = this@MainActivity,
              request = request
            )

            val credential = result.credential
            if (
              credential is CustomCredential &&
              credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
            ) {
              val googleCred = GoogleIdTokenCredential.createFrom(credential.data)
              Log.i(TAG, "Native Google sign-in succeeded")
              sendAuthCallback(
                callbackId,
                JSONObject()
                  .put("ok", true)
                  .put("idToken", googleCred.idToken)
              )
            } else {
              Log.w(TAG, "Unsupported credential type: ${credential.type}")
              sendAuthCallback(
                callbackId,
                JSONObject()
                  .put("ok", false)
                  .put("fallback", true)
                  .put("error", "Unsupported credential returned.")
              )
            }
          } catch (_: GetCredentialCancellationException) {
            Log.i(TAG, "Native Google sign-in cancelled by user")
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", false)
                .put("cancelled", true)
                .put("error", "Sign-in cancelled.")
            )
          } catch (e: NoCredentialException) {
            Log.w(TAG, "NoCredentialException: ${e.message}")
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", false)
                .put("fallback", true)
                .put("error", "No Google account available via Credential Manager.")
            )
          } catch (e: GetCredentialException) {
            Log.w(TAG, "GetCredentialException (${e.type}): ${e.message}")
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", false)
                .put("fallback", true)
                .put("error", e.message ?: "Credential Manager unavailable.")
            )
          } catch (e: Exception) {
            Log.e(TAG, "Unexpected native Google sign-in error", e)
            sendAuthCallback(
              callbackId,
              JSONObject()
                .put("ok", false)
                .put("fallback", true)
                .put("error", e.message ?: "Native Google sign-in failed.")
            )
          }
        }
      }
    }

    @JavascriptInterface
    fun openCustomTab(url: String) {
      val trimmed = url.trim()
      if (!trimmed.startsWith("https://")) return
      runOnUiThread {
        val uri = Uri.parse(trimmed)
        try {
          val colorParams = CustomTabColorSchemeParams.Builder()
            .setToolbarColor(Color.BLACK)
            .setNavigationBarColor(Color.BLACK)
            .setSecondaryToolbarColor(Color.BLACK)
            .build()

          val customTabsIntent = CustomTabsIntent.Builder()
            .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
            .setDefaultColorSchemeParams(colorParams)
            .setShowTitle(true)
            .setUrlBarHidingEnabled(false)
            .build()

          customTabsIntent.launchUrl(this@MainActivity, uri)
        } catch (_: Exception) {
          try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
          } catch (_: Exception) {
            // No browser installed to handle OAuth URL
          }
        }
      }
    }
  }
}
