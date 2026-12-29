# Preserve JS bridge, Credential Manager, Custom Tabs, NotificationCompat, and FCM classes under R8 / ProGuard
-keepattributes JavascriptInterface
-keepattributes *Annotation*
-keepclassmembers class com.spandan.nexus.MainActivity$NexusAuthBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.spandan.nexus.NexusMessagingService { *; }
-keep class com.spandan.nexus.NexusUpdateJobService { *; }
-keep class com.spandan.nexus.PackageReplacedReceiver { *; }
-keep class com.google.firebase.messaging.** { *; }
-keep class androidx.credentials.** { *; }
-keep class com.google.android.libraries.identity.googleid.** { *; }
-keep class androidx.browser.customtabs.** { *; }
-keep class androidx.core.app.NotificationCompat { *; }
-keep class androidx.core.app.NotificationCompat$Builder { *; }
-keep class androidx.core.app.NotificationManagerCompat { *; }
