import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
export const androidDir = resolve(scriptsDir, "..");
export const repoRoot = resolve(androidDir, "..");

const GRADLE_MARKER_START = "// NEXUS_ANDROID_NATIVE_AUTH_DEPS_START";
const GRADLE_MARKER_END = "// NEXUS_ANDROID_NATIVE_AUTH_DEPS_END";
const GRADLE_NATIVE_AUTH_BLOCK = `    ${GRADLE_MARKER_START}
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.google.firebase:firebase-messaging:24.1.0")
    ${GRADLE_MARKER_END}`;

function syncRootGradleGoogleServices() {
  const rootGradlePath = join(repoRoot, "src-tauri", "gen", "android", "build.gradle.kts");
  if (!existsSync(rootGradlePath)) return true;
  let content = readFileSync(rootGradlePath, "utf8");
  const original = content;
  if (!content.includes("com.google.gms:google-services")) {
    content = content.replace(
      /(classpath\("org\.jetbrains\.kotlin:kotlin-gradle-plugin:[^"]+"\))/,
      `$1\n        classpath("com.google.gms:google-services:4.4.2")`
    );
  }
  if (content !== original) {
    writeFileSync(rootGradlePath, content, "utf8");
    console.log(`Added google-services classpath in ${rootGradlePath}`);
  }
  return true;
}

function syncGradleDependencies() {
  const gradlePath = join(repoRoot, "src-tauri", "gen", "android", "app", "build.gradle.kts");
  if (!existsSync(gradlePath)) return true;

  let content = readFileSync(gradlePath, "utf8");
  const original = content;

  // Strip debug symbols in debug APKs so libnexus_client_lib.so stays slim & fast on device
  content = content.replace(
    /\s*packaging\s*\{\s*(?:\r?\n\s*jniLibs\.keepDebugSymbols\.add\("[^"]+"\))+\s*\r?\n\s*\}/,
    ""
  );
  // Also turn off JNI debuggable overhead (speeds up launch/WebView IPC dramatically)
  content = content.replace(/isJniDebuggable\s*=\s*true/, "isJniDebuggable = false");

  // Upgrade Java/Kotlin compile target from deprecated 1.8 to 17 (avoids JDK 25 deprecation warning)
  content = content
    .replace(/JavaVersion\.VERSION_1_8/g, "JavaVersion.VERSION_17")
    .replace(/JvmTarget\.JVM_1_8/g, "JvmTarget.JVM_17");

  // Sign local release builds with debug keystore when no custom keystore.properties exists
  // so developers can test full AOT/R8 release speed with the registered debug SHA-1.
  const keystoreProps = join(repoRoot, "src-tauri", "gen", "android", "keystore.properties");
  if (!existsSync(keystoreProps) && !content.includes('signingConfig = signingConfigs.getByName("debug")')) {
    content = content.replace(
      /(getByName\("release"\)\s*\{)/,
      `$1\n            signingConfig = signingConfigs.getByName("debug")`
    );
  }

  // Skip release lintVital download/analysis (keeps local release builds fast & offline-safe)
  if (!content.includes("checkReleaseBuilds = false")) {
    content = content.replace(
      /(buildFeatures\s*\{)/,
      `lint {\n        checkReleaseBuilds = false\n        abortOnError = false\n    }\n    $1`
    );
  }

  const startIdx = content.indexOf(GRADLE_MARKER_START);
  const endIdx = content.indexOf(GRADLE_MARKER_END);

  if (startIdx !== -1 && endIdx !== -1) {
    const lineStart = content.lastIndexOf("\n", startIdx) + 1;
    const afterEnd = endIdx + GRADLE_MARKER_END.length;
    content = `${content.slice(0, lineStart)}${GRADLE_NATIVE_AUTH_BLOCK}${content.slice(afterEnd)}`;
  } else {
    const anchor = "dependencies {";
    const anchorIdx = content.indexOf(anchor);
    if (anchorIdx === -1) {
      console.error(`Could not find '${anchor}' in ${gradlePath}`);
      return false;
    }
    const insertAt = anchorIdx + anchor.length;
    content = `${content.slice(0, insertAt)}\n${GRADLE_NATIVE_AUTH_BLOCK}${content.slice(insertAt)}`;
  }

  if (!syncRootGradleGoogleServices()) return false;

  if (!content.includes('id("com.google.gms.google-services")')) {
    content = content.replace(
      /(id\("com\.android\.application"\))/,
      `$1\n    id("com.google.gms.google-services")`
    );
  }

  if (content !== original) {
    writeFileSync(gradlePath, content, "utf8");
    console.log(`Updated native auth & slim debug settings in ${gradlePath}`);
  }
  return true;
}

export function syncAndroidConfig() {
  const src = join(androidDir, "config");
  const gen = join(repoRoot, "src-tauri", "gen", "android", "app", "src", "main");

  if (!existsSync(gen)) {
    console.error(
      "Missing src-tauri/gen/android. Run `npm run android:init` first."
    );
    return false;
  }

  const copies = [
    [
      join(src, "MainActivity.kt"),
      join(gen, "java", "com", "spandan", "nexus", "MainActivity.kt"),
    ],
    [
      join(src, "NexusMessagingService.kt"),
      join(gen, "java", "com", "spandan", "nexus", "NexusMessagingService.kt"),
    ],
    [
      join(src, "PackageReplacedReceiver.kt"),
      join(gen, "java", "com", "spandan", "nexus", "PackageReplacedReceiver.kt"),
    ],
    [
      join(src, "NexusUpdateJobService.kt"),
      join(gen, "java", "com", "spandan", "nexus", "NexusUpdateJobService.kt"),
    ],
    [
      join(src, "google-services.json"),
      join(repoRoot, "src-tauri", "gen", "android", "app", "google-services.json"),
    ],
    [join(src, "AndroidManifest.xml"), join(gen, "AndroidManifest.xml")],
    [join(src, "themes.xml"), join(gen, "res", "values", "themes.xml")],
    [join(src, "themes.xml"), join(gen, "res", "values-night", "themes.xml")],
    [
      join(src, "proguard-rules.pro"),
      join(repoRoot, "src-tauri", "gen", "android", "app", "proguard-rules.pro"),
    ],
  ];

  for (const [from, to] of copies) {
    if (!existsSync(from)) {
      console.error(`Missing source file: ${from}`);
      return false;
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    console.log(`Synced ${from} -> ${to}`);
  }

  // Copy custom Android resources (desktop-matching launcher icon drawables & mipmaps)
  const customResDir = join(src, "res");
  if (existsSync(customResDir)) {
    const copyTree = (fromDir, toDir) => {
      mkdirSync(toDir, { recursive: true });
      for (const entry of readdirSync(fromDir)) {
        const fromPath = join(fromDir, entry);
        const toPath = join(toDir, entry);
        if (statSync(fromPath).isDirectory()) {
          copyTree(fromPath, toPath);
        } else {
          copyFileSync(fromPath, toPath);
          console.log(`Synced ${fromPath} -> ${toPath}`);
        }
      }
    };
    copyTree(customResDir, join(gen, "res"));
  }

  return syncGradleDependencies();
}

if (resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] || "")) {
  if (!syncAndroidConfig()) {
    process.exit(1);
  }
}
