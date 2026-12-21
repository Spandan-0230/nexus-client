# Preserve JS bridge and Credential Manager classes under R8 / ProGuard minification
-keepattributes JavascriptInterface
-keepattributes *Annotation*
-keepclassmembers class com.spandan.nexus.MainActivity$NexusAuthBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class androidx.credentials.** { *; }
-keep class com.google.android.libraries.identity.googleid.** { *; }
-keep class com.spandan.nexus.generated.** { *; }
