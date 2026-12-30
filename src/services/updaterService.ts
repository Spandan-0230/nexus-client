/**
 * Cross-platform self-updater for Nexus Desktop (Windows) and Android.
 *
 * Uses GitHub Releases (`releases/latest/download/latest.json`) with:
 * - Strict HTTPS + origin allowlist (`github.com`, `objects.githubusercontent.com`,
 *   `release-assets.githubusercontent.com`) validated on every redirect hop in native code.
 * - Mandatory SHA-256 digest verification before installing or replacing any binary.
 * - Desktop: atomic detached self-replace + zero-console auto-restart.
 * - Android: verified APK download -> PackageInstaller -> MY_PACKAGE_REPLACED auto-relaunch.
 */

import { invoke } from "@tauri-apps/api/core";
import { toUserErrorMessage } from "./authBridge";
import { generateNotificationBadge } from "./badgeGenerator";

export const APP_VERSION_FALLBACK = "0.2.8";
export const RELEASES_PAGE_URL = "https://github.com/Spandan-0230/nexus-client/releases/latest";
const NOTIFIED_UPDATE_VERSION_KEY = "nexus_notified_update_ver_v1";
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const INITIAL_UPDATE_CHECK_DELAY_MS = 6_000;

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  downloadUrl: string | null;
  sha256: string | null;
  size: number;
  notes: string;
  publishedAt: string;
}

export interface UpdateProgress {
  stage: "downloading" | "verifying" | "restarting" | "installing" | "permission_required" | "error";
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  error?: string;
}

interface AndroidUpdaterBridge {
  getAppVersion?: () => string;
  checkAppUpdate?: (callbackId: string) => void;
  downloadAndInstallUpdate?: (url: string, sha256: string, size: number) => void;
}

interface RawManifest {
  version?: string;
  notes?: string;
  publishedAt?: string;
  platforms?: Record<string, { url?: string; sha256?: string; size?: number }>;
}

function getAndroidBridge(): AndroidUpdaterBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { NexusAndroidAuth?: AndroidUpdaterBridge };
  return win.NexusAndroidAuth ?? null;
}

export function isTauriDesktopUpdater(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !getAndroidBridge()?.checkAppUpdate
  );
}

export function isAndroidUpdater(): boolean {
  return Boolean(getAndroidBridge()?.checkAppUpdate && getAndroidBridge()?.downloadAndInstallUpdate);
}

function parseSemverParts(v: string): { core: number[]; pre: string[] } {
  const clean = v.trim().replace(/^[vV]/, "").split("+")[0];
  const dashIdx = clean.indexOf("-");
  const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
  const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
  const core = coreStr.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const pre = preStr ? preStr.split(".").filter(Boolean) : [];
  return { core, pre };
}

export function parseSemver(v: string): number[] {
  return parseSemverParts(v).core;
}

export function isNewerVersion(remote: string, current: string): boolean {
  const a = parseSemverParts(remote);
  const b = parseSemverParts(current);
  const len = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < len; i += 1) {
    const av = a.core[i] ?? 0;
    const bv = b.core[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return false;
  if (a.pre.length === 0) return true;
  if (b.pre.length === 0) return false;
  const preLen = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < preLen; i += 1) {
    const ap = a.pre[i];
    const bp = b.pre[i];
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap) ? Number(ap) : null;
    const bNum = /^\d+$/.test(bp) ? Number(bp) : null;
    if (aNum !== null && bNum !== null) return aNum > bNum;
    if (aNum !== null) return false;
    if (bNum !== null) return true;
    return ap > bp;
  }
  return a.pre.length > b.pre.length;
}

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function getCurrentAppVersion(): Promise<string> {
  const android = getAndroidBridge();
  if (android?.getAppVersion) {
    try {
      const v = android.getAppVersion();
      if (v && v !== "0.0.0") return v;
    } catch {
      // fall through
    }
  }
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      const v = await invoke<string>("get_app_version");
      if (v) return v;
    } catch {
      // fall through
    }
  }
  return APP_VERSION_FALLBACK;
}

const pendingUpdaterCallbacks = new Map<string, (payload: unknown) => void>();
let updaterDispatcherInstalled = false;

function ensureUpdaterCallbackHook(): void {
  if (typeof window === "undefined" || updaterDispatcherInstalled) return;
  const win = window as unknown as {
    __nexusAndroidAuthCallback?: (id: string, payload: unknown) => void;
  };
  const existing = win.__nexusAndroidAuthCallback;
  win.__nexusAndroidAuthCallback = (id: string, payload: unknown) => {
    const handler = pendingUpdaterCallbacks.get(id);
    if (handler) {
      pendingUpdaterCallbacks.delete(id);
      handler(payload);
      return;
    }
    existing?.(id, payload);
  };
  updaterDispatcherInstalled = true;
}

export async function checkForAppUpdate(): Promise<UpdateCheckResult> {
  if (isTauriDesktopUpdater()) {
    return invoke<UpdateCheckResult>("check_app_update");
  }

  const android = getAndroidBridge();
  if (android?.checkAppUpdate) {
    ensureUpdaterCallbackHook();
    return new Promise((resolve, reject) => {
      const callbackId = `upd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;

      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        pendingUpdaterCallbacks.delete(callbackId);
        reject(new Error("Timed out checking for updates."));
      }, 20_000);

      pendingUpdaterCallbacks.set(callbackId, (payload: unknown) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        const res = payload as {
          ok?: boolean;
          error?: string;
          manifest?: RawManifest;
          currentVersion?: string;
        };
        if (!res?.ok || !res.manifest?.version) {
          reject(
            new Error(
              toUserErrorMessage(
                res?.error ? new Error(res.error) : null,
                "Could not check for updates."
              )
            )
          );
          return;
        }
        const currentVersion = res.currentVersion || APP_VERSION_FALLBACK;
        const entry = res.manifest.platforms?.["android-universal"];
        resolve({
          currentVersion,
          latestVersion: res.manifest.version,
          updateAvailable:
            isNewerVersion(res.manifest.version, currentVersion) &&
            Boolean(entry?.url && entry?.sha256),
          downloadUrl: entry?.url ?? null,
          sha256: entry?.sha256?.toLowerCase() ?? null,
          size: entry?.size ?? 0,
          notes: res.manifest.notes || "",
          publishedAt: res.manifest.publishedAt || "",
        });
      });

      try {
        android.checkAppUpdate!(callbackId);
      } catch (err) {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          pendingUpdaterCallbacks.delete(callbackId);
          reject(new Error(toUserErrorMessage(err, "Could not check for updates.")));
        }
      }
    });
  }

  // Browser preview fallback (read-only status)
  const currentVersion = await getCurrentAppVersion();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  let resp: Response;
  try {
    resp = await fetch(
      "https://github.com/Spandan-0230/nexus-client/releases/latest/download/latest.json",
      { cache: "no-store", signal: controller.signal }
    );
  } finally {
    window.clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new Error(
      resp.status === 404
        ? "No published release found yet."
        : "Update server is temporarily unavailable. Please try again later."
    );
  }
  const manifest = (await resp.json()) as RawManifest;
  const latestVersion = manifest.version || currentVersion;
  return {
    currentVersion,
    latestVersion,
    updateAvailable: isNewerVersion(latestVersion, currentVersion),
    downloadUrl: null,
    sha256: null,
    size: 0,
    notes: manifest.notes || "",
    publishedAt: manifest.publishedAt || "",
  };
}

export function subscribeUpdateProgress(cb: (progress: UpdateProgress) => void): () => void {
  const onDomEvent = (e: Event) => {
    const detail = (e as CustomEvent<UpdateProgress>).detail;
    if (detail && detail.stage) cb(detail);
  };
  window.addEventListener("nexus-update-progress", onDomEvent);

  let unlistenTauri: (() => void) | null = null;
  let cancelled = false;
  if (isTauriDesktopUpdater()) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<UpdateProgress>("nexus-update-progress", (event) => {
          if (event.payload?.stage) cb(event.payload);
        })
      )
      .then((fn) => {
        if (cancelled) fn();
        else unlistenTauri = fn;
      })
      .catch(() => undefined);
  }

  return () => {
    cancelled = true;
    window.removeEventListener("nexus-update-progress", onDomEvent);
    unlistenTauri?.();
  };
}

export async function downloadAndInstallAppUpdate(info: UpdateCheckResult): Promise<void> {
  if (!info.downloadUrl || !info.sha256) {
    throw new Error("No installable update package found for this device.");
  }

  if (isTauriDesktopUpdater()) {
    await invoke("install_app_update", {
      url: info.downloadUrl,
      sha256: info.sha256,
      size: info.size || 0,
    });
    return;
  }

  const android = getAndroidBridge();
  if (android?.downloadAndInstallUpdate) {
    android.downloadAndInstallUpdate(info.downloadUrl, info.sha256, info.size || 0);
    return;
  }

  window.open(RELEASES_PAGE_URL, "_blank", "noopener,noreferrer");
}

function readNotifiedUpdateVersion(): string {
  try {
    return localStorage.getItem(NOTIFIED_UPDATE_VERSION_KEY) || "";
  } catch {
    return "";
  }
}

function writeNotifiedUpdateVersion(version: string): void {
  try {
    localStorage.setItem(NOTIFIED_UPDATE_VERSION_KEY, version);
  } catch {
    // ignore storage errors
  }
}

function notifyDesktopUpdateAvailable(info: UpdateCheckResult): void {
  if (!isTauriDesktopUpdater() || !info.updateAvailable) return;
  const cleanVer = info.latestVersion.trim().replace(/^[vV]/, "");
  if (!cleanVer || readNotifiedUpdateVersion() === cleanVer) return;
  const badge = generateNotificationBadge({
    category: "system",
    senderName: "Nexus",
  });
  void invoke("send_desktop_notification", {
    title: `Nexus v${cleanVer} available`,
    body: "A new update is ready. Click to download and install.",
    category: "system",
    groupName: null,
    senderName: "Nexus",
    target: "app:update",
    sentAtMs: Date.now(),
    tag: `nexus-update-${cleanVer}`,
    badgeKey: badge?.key ?? null,
    badgePngBase64: badge?.pngBase64 ?? null,
    silent: false,
  })
    .then(() => {
      writeNotifiedUpdateVersion(cleanVer);
    })
    .catch(() => undefined);
}

const UPDATE_EVENT_COOLDOWN_MS = 60_000;

/**
 * Periodically checks for updates while the app runs (including Desktop minimized to tray).
 * Fires a single deduplicated native Windows WinRT toast per new version.
 */
export function startBackgroundUpdateWatcher(
  onUpdateFound: (info: UpdateCheckResult) => void
): () => void {
  let cancelled = false;
  let running = false;
  let lastRunAt = 0;

  const runCheck = (respectCooldown = false) => {
    if (cancelled || running) return;
    if (respectCooldown && Date.now() - lastRunAt < UPDATE_EVENT_COOLDOWN_MS) return;
    running = true;
    lastRunAt = Date.now();
    void checkForAppUpdate()
      .then((res) => {
        if (cancelled) return;
        if (res.updateAvailable) {
          onUpdateFound(res);
          notifyDesktopUpdateAvailable(res);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };

  const bootTimer = window.setTimeout(() => runCheck(false), INITIAL_UPDATE_CHECK_DELAY_MS);
  const intervalId = window.setInterval(() => runCheck(false), UPDATE_CHECK_INTERVAL_MS);
  const onOnline = () => runCheck(true);
  const onResume = () => runCheck(true);
  window.addEventListener("online", onOnline);
  window.addEventListener("nexus-app-resume", onResume);

  return () => {
    cancelled = true;
    window.clearTimeout(bootTimer);
    window.clearInterval(intervalId);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("nexus-app-resume", onResume);
  };
}
