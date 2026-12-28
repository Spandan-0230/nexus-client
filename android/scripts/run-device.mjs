import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { repoRoot, syncAndroidConfig } from "./sync.mjs";

const args = process.argv.slice(2);
const isInit = args.includes("--init");
const isBuild = args.includes("--build");
const isRelease = args.includes("--release");
const isUniversal = args.includes("--universal");
const isInstall = args.includes("--install");
const explicitTargetIdx = args.indexOf("--target");
const explicitTarget = explicitTargetIdx >= 0 ? args[explicitTargetIdx + 1] : undefined;

const isWindows = process.platform === "win32";

function detectAndroidHome() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    isWindows ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Android", "Sdk") : null,
    process.platform === "darwin" ? join(homedir(), "Library", "Android", "sdk") : null,
    join(homedir(), "Android", "Sdk"),
  ].filter(Boolean);

  return candidates.find((p) => existsSync(p)) || null;
}

function compareVersionsDesc(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function detectNdkHome(androidHome) {
  if (process.env.NDK_HOME && existsSync(process.env.NDK_HOME)) {
    return process.env.NDK_HOME;
  }
  const ndkRoot = join(androidHome, "ndk");
  if (!existsSync(ndkRoot)) return null;
  const dirs = readdirSync(ndkRoot)
    .filter((name) => {
      try {
        return statSync(join(ndkRoot, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort(compareVersionsDesc);
  return dirs.length > 0 ? join(ndkRoot, dirs[0]) : null;
}

function detectJavaHome() {
  if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) {
    return process.env.JAVA_HOME;
  }
  if (!isWindows) return null;
  const searchRoots = [
    "C:\\Program Files\\Android\\Android Studio\\jbr",
    "C:\\Program Files\\Eclipse Adoptium",
    "C:\\Program Files\\Java",
  ];
  for (const root of searchRoots) {
    if (!existsSync(root)) continue;
    if (existsSync(join(root, "bin", "java.exe"))) return root;
    const subdirs = readdirSync(root)
      .filter((name) => existsSync(join(root, name, "bin", "java.exe")))
      .sort(compareVersionsDesc);
    if (subdirs.length > 0) return join(root, subdirs[0]);
  }
  return null;
}

function run(cmd, cmdArgs, env, capture = false) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: repoRoot,
    env,
    stdio: capture ? "pipe" : "inherit",
    encoding: "utf8",
  });
  return result;
}

function runTauri(tauriArgs, env) {
  const tauriBin = join(repoRoot, "node_modules", "@tauri-apps", "cli", "tauri.js");
  if (existsSync(tauriBin)) {
    return run(process.execPath, [tauriBin, ...tauriArgs], env);
  }
  const npxCmd = isWindows ? "npx.cmd" : "npx";
  return spawnSync(npxCmd, ["tauri", ...tauriArgs], {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    encoding: "utf8",
    shell: isWindows,
  });
}

function getAuthorizedDevice(adbPath, env) {
  const res = run(adbPath, ["devices"], env, true);
  if (res.status !== 0) return null;
  const lines = (res.stdout || "").split(/\r?\n/).slice(1);
  const authorized = [];
  const unauthorized = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [serial, state] = trimmed.split(/\s+/);
    if (state === "device") authorized.push(serial);
    if (state === "unauthorized") unauthorized.push(serial);
  }
  if (authorized.length > 0) return { serial: authorized[0], unauthorized: false };
  if (unauthorized.length > 0) return { serial: unauthorized[0], unauthorized: true };
  return null;
}

function abiToTauriTarget(abi) {
  if (abi.includes("arm64")) return "aarch64";
  if (abi.includes("armeabi")) return "armv7";
  if (abi.includes("x86_64")) return "x86_64";
  if (abi.includes("x86")) return "i686";
  return "aarch64";
}

function findApk(isReleaseMode) {
  const base = join(repoRoot, "src-tauri", "gen", "android", "app", "build", "outputs", "apk");
  const modeDir = isReleaseMode ? "release" : "debug";
  const found = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (entry.endsWith(".apk") && full.split(sep).includes(modeDir)) {
        found.push(full);
      }
    }
  }
  walk(base);
  return found[0] || null;
}

const androidHome = detectAndroidHome();
if (!androidHome) {
  console.error("Android SDK not found. Set ANDROID_HOME or install Android SDK.");
  process.exit(1);
}

const ndkHome = detectNdkHome(androidHome);
if (!ndkHome) {
  console.error(`Android NDK not found under ${join(androidHome, "ndk")}. Install NDK and retry.`);
  process.exit(1);
}

const javaHome = detectJavaHome();
const adbPath = join(androidHome, "platform-tools", isWindows ? "adb.exe" : "adb");
const pathSep = isWindows ? ";" : ":";
const extraPath = [
  join(androidHome, "platform-tools"),
  javaHome ? join(javaHome, "bin") : null,
]
  .filter(Boolean)
  .join(pathSep);

const env = {
  ...process.env,
  ANDROID_HOME: androidHome,
  ANDROID_SDK_ROOT: androidHome,
  NDK_HOME: ndkHome,
  ...(javaHome ? { JAVA_HOME: javaHome } : {}),
  // Avoid JDK 25 TLS 1.3 handshake resets against Maven Central
  GRADLE_OPTS: [
    process.env.GRADLE_OPTS,
    "-Djdk.tls.client.protocols=TLSv1.2",
    "-Dhttps.protocols=TLSv1.2",
  ]
    .filter(Boolean)
    .join(" "),
  PATH: `${extraPath}${pathSep}${process.env.PATH || ""}`,
};

console.log(`ANDROID_HOME: ${androidHome}`);
console.log(`NDK_HOME:     ${ndkHome}`);
if (javaHome) console.log(`JAVA_HOME:    ${javaHome}`);

const genAndroidDir = join(repoRoot, "src-tauri", "gen", "android");

if (isInit || !existsSync(genAndroidDir)) {
  console.log("Initializing src-tauri/gen/android...");
  const initRes = runTauri(["android", "init", "--ci", "--skip-targets-install"], env);
  if (initRes.status !== 0) process.exit(initRes.status || 1);
  if (!syncAndroidConfig()) process.exit(1);
  if (isInit) process.exit(0);
}

if (!syncAndroidConfig()) process.exit(1);

const device = existsSync(adbPath) ? getAuthorizedDevice(adbPath, env) : null;
if (device?.unauthorized) {
  console.error(
    `Device ${device.serial} is unauthorized. Unlock your phone and tap "Allow" on the USB debugging prompt.`
  );
  process.exit(1);
}

const shouldPinTarget = Boolean(explicitTarget) || (!isUniversal && (!isRelease || isInstall));
let tauriTarget = explicitTarget || "aarch64";
if (shouldPinTarget && device?.serial && !explicitTarget) {
  const abiRes = run(adbPath, ["-s", device.serial, "shell", "getprop", "ro.product.cpu.abi"], env, true);
  if (abiRes.status === 0 && abiRes.stdout?.trim()) {
    tauriTarget = abiToTauriTarget(abiRes.stdout.trim());
    console.log(`Detected device ${device.serial} (${abiRes.stdout.trim()} -> ${tauriTarget})`);
  }
}

if (isBuild) {
  const buildArgs = ["android", "build", "--apk"];
  if (shouldPinTarget) {
    buildArgs.push("--target", tauriTarget);
  } else {
    console.log("Building universal APK (all ABIs)...");
  }
  if (!isRelease) buildArgs.push("--debug");
  const buildRes = runTauri(buildArgs, env);
  if (buildRes.status !== 0) process.exit(buildRes.status || 1);

  if (isInstall) {
    if (!device?.serial) {
      console.error("No authorized USB device found for --install.");
      process.exit(1);
    }
    const apk = findApk(isRelease);
    if (!apk) {
      console.error("Built APK not found under src-tauri/gen/android/app/build/outputs/apk.");
      process.exit(1);
    }
    console.log(`Installing ${apk} on ${device.serial}...`);
    const installRes = run(adbPath, ["-s", device.serial, "install", "-r", apk], env);
    if (installRes.status !== 0) process.exit(installRes.status || 1);
    run(adbPath, ["-s", device.serial, "shell", "am", "start", "-n", "com.spandan.nexus/.MainActivity"], env);
  }
  process.exit(0);
}

if (!device?.serial) {
  console.error("No authorized USB Android device found. Connect via USB, enable USB debugging, and tap Allow.");
  process.exit(1);
}

// Forward Vite dev server + HMR directly over USB (no Wi-Fi/firewall issues)
run(adbPath, ["-s", device.serial, "reverse", "tcp:1420", "tcp:1420"], env);
run(adbPath, ["-s", device.serial, "reverse", "tcp:1421", "tcp:1421"], env);

env.TAURI_DEV_HOST = "127.0.0.1";
const devRes = runTauri(["android", "dev", "--host", "127.0.0.1"], env);
process.exit(devRes.status || 0);
