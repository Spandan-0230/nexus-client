# Nexus Android (Single Source of Truth)

All Android-specific files live in this folder so **Desktop** and **Android** contributors can work side by side without stepping on each other's files or hitting constant merge conflicts.

## Folder Layout

```text
android/
  config/
    AndroidManifest.xml       # Permissions, OAuth deep link (nexus://auth), FCM service
    MainActivity.kt           # Edge-to-edge OLED bars, Credential Manager, notifications, FCM bridge
    NexusMessagingService.kt  # Background FCM service for closed-app notification bar alerts
    google-services.json      # Public Firebase Android client config (synced into gen/android/app)
    themes.xml                # Theme.nexus_client pure black Material 3 theme
  styles/
    mobile.css            # All <= 820px / Android layout rules (loaded after theme.css)
  scripts/
    sync.mjs              # Copies android/config/* -> src-tauri/gen/android/
    run-device.mjs        # Auto-detects SDK/NDK/JDK + USB device + adb reverse runner
  README.md               # This guide
```

> **Never commit `src-tauri/gen/` or nested `.git/` folders.** `src-tauri/gen/android/` is generated locally per machine by Tauri and ignored via `.gitignore`. Any native Android tweak belongs in `android/config/` and gets synced into `src-tauri/gen/android/` automatically by the scripts.

## Who Edits What (Desktop vs Android)

| Area | Primary Location | Notes |
| --- | --- | --- |
| Android manifest, Kotlin, theme | `android/config/` | Synced into `src-tauri/gen/android/` via `npm run android:sync` |
| Mobile / Android responsive CSS | `android/styles/mobile.css` | Desktop (`> 820px`) stays untouched in `src/styles/theme.css` |
| Android dev/build tooling | `android/scripts/` | Run via `npm run android:*` |
| Desktop UI & styles | `src/components/`, `src/styles/theme.css` | Keep mobile overrides inside `android/styles/mobile.css` |
| Shared Auth & E2EE Sync | `src/services/`, `docs/E2EE_SYNC_SPEC.md` | Single contract shared by Desktop & Android |
| Native Rust commands | `src-tauri/src/` | Android-only code guarded with `#[cfg(target_os = "android")]` |
| Backend API | `server/` | Deployed to Vercel (`nexus-client-eta.vercel.app`) |

## Branch & Contributor Workflow

1. **`master` is the integration branch** (always builds cleanly for Desktop and Android).
2. Create focused branches per platform or feature — never push directly over another contributor's work:
   - Desktop changes: `feat/desktop-<topic>` or `fix/desktop-<topic>`
   - Android changes: `feat/android-<topic>` or `fix/android-<topic>`
   - Shared Auth / E2EE changes: `feat/shared-<topic>` (ping both teams before merging)
3. Pull latest `master` before starting, commit cleanly, open a PR into `master`, and squash/merge once verified.
4. **Safety check before committing**: run `git status` and make sure no `.env*`, service account JSONs, APKs/keystores, `src-tauri/gen/`, or nested `.git` directories are staged.

## Prerequisites (One-Time per Machine)

1. **Node.js** + `npm install`
2. **Rust** + Android target(s):
   ```bash
   rustup target add aarch64-linux-android
   # Optional for emulators / 32-bit devices:
   # rustup target add armv7-linux-androideabi x86_64-linux-android
   ```
3. **Android SDK + NDK** (e.g. `platforms/android-36`, `build-tools/36.0.0`, `ndk/28.2.13676358`, `platform-tools`)
   - Windows default auto-detected by `run-device.mjs`: `%LOCALAPPDATA%\Android\Sdk`
   - Set `ANDROID_HOME` / `NDK_HOME` manually if installed elsewhere.
4. **Java JDK** (JDK 17+ or 21+; Gradle 9.x also supports JDK 25)
5. **Physical Phone USB Debugging**:
   - Enable **Developer options** → **USB debugging**
   - Connect via USB data cable and tap **Allow** on the device prompt
   - Verify with `adb devices` (should show `device`, not `unauthorized`)

## Commands

```bash
# 1. Generate local src-tauri/gen/android/ and sync android/config/*
npm run android:init

# 2. Re-sync android/config/* after pulling changes or editing config/
npm run android:sync

# 3. Live dev on connected USB physical phone (sets up adb reverse + HMR over USB)
npm run android:dev

# 4. Build an installable arm64 debug APK (add --install to push & launch on USB phone)
npm run android:apk
node android/scripts/run-device.mjs --build --install

# 5. Build release APK
node android/scripts/run-device.mjs --build --release
```

## OAuth Flow on Android

- **Google Sign-In (native, zero browser):** `android/config/MainActivity.kt` exposes `window.NexusAndroidAuth.signInWithGoogle` using **Android Credential Manager** (`androidx.credentials` + `googleid`), showing Google's native bottom-sheet account picker right inside Nexus. Requires `com.spandan.nexus` registered in Firebase (`1:802314776330:android:db43d4024e779fcd3914f3`) with your debug/release keystore **SHA-1** fingerprint. Falls back automatically to the Custom Tab flow if Credential Manager is unavailable.
- **GitHub Sign-In (in-app black Chrome Custom Tab):** GitHub's mobile app does not expose an OAuth API to third-party apps, so `MainActivity.kt` opens Firebase Hosting's `google-auth.html` inside a pure-black **Chrome Custom Tab** (`androidx.browser:browser`) using your existing Chrome session and returns cleanly via `nexus://auth/done` (`launchMode="singleTask"`).
- `android/scripts/sync.mjs` automatically injects the Credential Manager, Google ID, Coroutines, Core KTX, and Browser dependencies into gitignored `src-tauri/gen/android/app/build.gradle.kts`.

## Messaging, Gestures & Native Android Features

- **E2EE Friend DMs (`<= 820px` & Desktop):** Message any registered Nexus user by exact username lookup (zero email exposure) with **ECDH P-256 + HKDF-SHA256 + AES-GCM-256** end-to-end encryption, safety fingerprint verification, message request banners (Accept / Decline / Block), typing indicators, and delivery/read ticks. Private keys stay inside the user's vault with silent trusted-device auto-unlock (cleared on logout) and Recovery Key fallback (`NX-XXXX-...`).
- **Swipe & Long-Press Gestures:**
  - **Swipe right** on any message to reveal the Reply pill and quote-reply.
  - **Swipe left** on your own message to Edit (within the **15-minute** window; older messages gently resist and display an `Edit window expired (15m)` hint).
  - **Long-press** (~420ms, cancelled if scrolling/swiping) to open the pure-obsidian bottom action sheet (`48px` tap targets, zero `backdrop-filter` blur lag).
- **15-Minute Edit Window:** Edits are strictly enforced in both UI and Firestore rules; edited messages show a subtle `(edited)` label next to the timestamp.
- **Native Notifications, Background FCM & Deep-Linking:** `NexusMessagingService.kt` receives high-priority **data-only** FCM pushes even when Nexus is closed, swiped away, or the phone is locked (zero plaintext bodies — privacy-safe metadata only). Multi-category channels (`nexus_messages`, `nexus_friend_requests`, `nexus_social`) preserve original send timestamps (`setWhen`), stack alerts cleanly, obey per-category/mute prefs synced via `syncNotificationPrefs`, and deep-link straight into the conversation or Friends tab on tap (`nexus-open-conversation` + `consumePendingConversation()`). Device tokens register in owner-only `users/{uid}/devices/{deviceId}` and are removed on logout.
- **Haptics:** `window.NexusAndroidAuth.hapticTick("light" | "medium" | "selection")` uses `VibrationEffect.createPredefined` on Android 13+ (with `View.performHapticFeedback` fallback) so swipe thresholds and long-press actions feel crisp and native.
