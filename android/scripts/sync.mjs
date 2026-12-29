import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
export const androidDir = resolve(scriptsDir, "..");
export const repoRoot = resolve(androidDir, "..");

const GRADLE_MARKER_START = "// NEXUS_ANDROID_NATIVE_AUTH_DEPS_START";
const GRADLE_MARKER_END = "// NEXUS_ANDROID_NATIVE_AUTH_DEPS_END";
const SIGNING_MARKER_START = "// NEXUS_ANDROID_RELEASE_SIGNING_START";
const SIGNING_MARKER_END = "// NEXUS_ANDROID_RELEASE_SIGNING_END";
const GRADLE_RELEASE_SIGNING_BLOCK = `    ${SIGNING_MARKER_START}
    val nexusKeystorePropertiesFile = rootProject.file("keystore.properties")
    val nexusKeystoreProperties = Properties().apply {
        if (nexusKeystorePropertiesFile.exists()) {
            nexusKeystorePropertiesFile.reader(Charsets.UTF_8).use { load(it) }
        }
    }
    signingConfigs {
        create("release") {
            val sf = nexusKeystoreProperties.getProperty("storeFile")?.trim()
            if (!sf.isNullOrEmpty()) {
                storeFile = rootProject.file(sf)
                storePassword =
                    nexusKeystoreProperties.getProperty("storePassword")
                        ?: nexusKeystoreProperties.getProperty("password")
                        ?: ""
                keyAlias = nexusKeystoreProperties.getProperty("keyAlias") ?: ""
                keyPassword = nexusKeystoreProperties.getProperty("keyPassword") ?: ""
            }
        }
    }
    ${SIGNING_MARKER_END}`;

function removeMarkedBlock(content, startMarker, endMarker) {
  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return content;
  let lineStart = content.lastIndexOf("\n", startIdx);
  if (lineStart === -1) lineStart = 0;
  let afterEnd = endIdx + endMarker.length;
  if (content[afterEnd] === "\r") afterEnd += 1;
  return `${content.slice(0, lineStart)}${content.slice(afterEnd)}`;
}

function updateReleaseBuildTypeSigning(content, desiredSigning) {
  const btMatch = /buildTypes\s*\{/.exec(content);
  if (!btMatch) return content;
  const btBodyStart = btMatch.index + btMatch[0].length;
  let btDepth = 1;
  let k = btBodyStart;
  while (k < content.length && btDepth > 0) {
    if (content[k] === "{") btDepth += 1;
    else if (content[k] === "}") btDepth -= 1;
    k += 1;
  }
  if (btDepth !== 0) return content;
  const btSlice = content.slice(btBodyStart, k - 1);
  const match = /getByName\("release"\)\s*\{/.exec(btSlice);
  if (!match) return content;
  const bodyStart = btBodyStart + match.index + match[0].length;
  let depth = 1;
  let i = bodyStart;
  while (i < content.length && depth > 0) {
    if (content[i] === "{") depth += 1;
    else if (content[i] === "}") depth -= 1;
    i += 1;
  }
  if (depth !== 0) return content;
  const bodyEnd = i - 1;
  const cleanedBody = content
    .slice(bodyStart, bodyEnd)
    .replace(
      /\r?\n[ \t]*signingConfig\s*=\s*signingConfigs\.getByName\("(?:debug|release)"\)/g,
      ""
    );
  const nextBody =
    desiredSigning === "release" || desiredSigning === "debug"
      ? `\n            signingConfig = signingConfigs.getByName("${desiredSigning}")${cleanedBody}`
      : cleanedBody;
  return `${content.slice(0, bodyStart)}${nextBody}${content.slice(bodyEnd)}`;
}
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
    const next = content.replace(
      /(classpath\("org\.jetbrains\.kotlin:kotlin-gradle-plugin:[^"]+"\))/,
      `$1\n        classpath("com.google.gms:google-services:4.4.2")`
    );
    if (next === content) {
      console.error(`Could not find kotlin-gradle-plugin classpath anchor in ${rootGradlePath}`);
      return false;
    }
    content = next;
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

  // Pin compileSdk & targetSdk to match CI (.github/workflows/release.yml installs android-36).
  content = content
    .replace(/\bcompileSdk\s*=\s*\d+/g, "compileSdk = 36")
    .replace(/\btargetSdk\s*=\s*\d+/g, "targetSdk = 36");

  // Wire release signingConfig from src-tauri/gen/android/keystore.properties when present.
  // Never silently debug-sign release builds unless NEXUS_ALLOW_DEBUG_RELEASE_SIGNING=1.
  const keystoreProps = join(repoRoot, "src-tauri", "gen", "android", "keystore.properties");
  const hasKeystoreProps = existsSync(keystoreProps);
  content = removeMarkedBlock(content, SIGNING_MARKER_START, SIGNING_MARKER_END);

  if (hasKeystoreProps) {
    const propsText = readFileSync(keystoreProps, "utf8");
    const storeFileLine = propsText
      .split(/\r?\n/)
      .find((line) => /^\s*storeFile\s*=/.test(line));
    const storeFileVal = storeFileLine ? storeFileLine.split("=").slice(1).join("=").trim() : "";
    if (!storeFileVal) {
      console.error(`[NexusAndroid] keystore.properties is missing a non-empty storeFile entry: ${keystoreProps}`);
      return false;
    }
    const buildTypesMatch = content.match(/buildTypes\s*\{/);
    if (!buildTypesMatch || buildTypesMatch.index === undefined) {
      console.error(`Could not find 'buildTypes {' in ${gradlePath}`);
      return false;
    }
    const buildTypesIdx = buildTypesMatch.index;
    const lineStart = content.lastIndexOf("\n", buildTypesIdx);
    const insertAt = lineStart === -1 ? buildTypesIdx : lineStart;
    content = `${content.slice(0, insertAt)}\n${GRADLE_RELEASE_SIGNING_BLOCK}${content.slice(insertAt)}`;
    content = updateReleaseBuildTypeSigning(content, "release");
    console.log(`Configured release signing from ${keystoreProps}`);
  } else {
    if (process.env.NEXUS_REQUIRE_RELEASE_KEYSTORE === "1") {
      console.error(
        `[NexusAndroid] Missing required release keystore config: ${keystoreProps}`
      );
      return false;
    }
    const allowDebugRelease = process.env.NEXUS_ALLOW_DEBUG_RELEASE_SIGNING === "1";
    if (allowDebugRelease) {
      content = updateReleaseBuildTypeSigning(content, "debug");
      console.warn(
        `[NexusAndroid][WARN] Missing ${keystoreProps} — release build will be signed with the DEBUG keystore (NEXUS_ALLOW_DEBUG_RELEASE_SIGNING=1).`
      );
    } else {
      content = updateReleaseBuildTypeSigning(content, null);
      console.warn(
        `[NexusAndroid][WARN] Missing ${keystoreProps} — stripped any stale debug release signingConfig. Provide keystore.properties or set NEXUS_ALLOW_DEBUG_RELEASE_SIGNING=1 for local release-speed testing.`
      );
    }
  }

  // Only skip release lintVital when explicitly requested for offline local testing;
  // remove any previously injected block when unset so builds don't silently stay lint-disabled.
  const lintSkipRe = /\n?\s*lint\s*\{\s*checkReleaseBuilds\s*=\s*false\s*abortOnError\s*=\s*false\s*\}\s*/g;
  if (process.env.NEXUS_SKIP_RELEASE_LINT === "1") {
    if (!content.includes("checkReleaseBuilds = false")) {
      content = content.replace(
        /(buildFeatures\s*\{)/,
        `lint {\n        checkReleaseBuilds = false\n        abortOnError = false\n    }\n    $1`
      );
    }
  } else if (content.includes("checkReleaseBuilds = false")) {
    content = content.replace(lintSkipRe, "\n    ");
  }

  const startIdx = content.indexOf(GRADLE_MARKER_START);
  const endIdx = content.indexOf(GRADLE_MARKER_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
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

  // Validate required res/xml configs before recursively copying res/ (including res/xml/*)
  for (const requiredXml of ["data_extraction_rules.xml", "file_paths.xml"]) {
    const xmlPath = join(src, "res", "xml", requiredXml);
    if (!existsSync(xmlPath)) {
      console.error(`Missing required Android XML config: ${xmlPath}`);
      return false;
    }
  }

  // Copy custom Android resources (launcher icons, notification icon, res/xml configs)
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
