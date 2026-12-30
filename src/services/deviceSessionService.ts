import { auth } from "../lib/firebase";
import { toUserErrorMessage } from "./authBridge";

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/+$/, "");

const DEVICE_ID_KEY = "nexus_device_id_v1";
const HEARTBEAT_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 2 * 60_000;
const FOCUS_HEARTBEAT_MIN_INTERVAL_MS = 15_000;

export interface ConnectedDevice {
  deviceId: string;
  name: string;
  platform: "android" | "desktop" | "web";
  createdAtMs: number;
  lastActiveAtMs: number;
}

export function isAndroidClient(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as unknown as { NexusAndroidAuth?: unknown };
  if (win.NexusAndroidAuth) return true;
  return /Android/i.test(navigator.userAgent || "");
}

let volatileDeviceId: string | null = null;

export function getOrCreateLocalDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,80}$/.test(existing)) {
      volatileDeviceId = existing;
      return existing;
    }
    const created = volatileDeviceId || `dev_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    volatileDeviceId = created;
    localStorage.setItem(DEVICE_ID_KEY, created);
    return created;
  } catch {
    if (!volatileDeviceId) {
      volatileDeviceId = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    }
    return volatileDeviceId;
  }
}

export function detectLocalDeviceInfo(): { name: string; platform: "android" | "desktop" | "web" } {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (isAndroidClient()) {
    const modelMatch = ua.match(/Android\s[\d.]+;\s*([^;)]+)/i);
    const model = modelMatch?.[1]?.replace(/Build\/.*$/i, "").trim();
    return {
      platform: "android",
      name: model && model.length > 2 ? model.slice(0, 48) : "Android Phone",
    };
  }
  const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (/Windows/i.test(ua)) {
    return { platform: hasTauri ? "desktop" : "web", name: hasTauri ? "Windows Desktop" : "Windows Browser" };
  }
  if (/Macintosh|Mac OS/i.test(ua)) {
    return { platform: hasTauri ? "desktop" : "web", name: hasTauri ? "Mac Desktop" : "Mac Browser" };
  }
  if (/Linux/i.test(ua)) {
    return { platform: hasTauri ? "desktop" : "web", name: hasTauri ? "Linux Desktop" : "Linux Browser" };
  }
  return { platform: hasTauri ? "desktop" : "web", name: hasTauri ? "Nexus Desktop" : "Web Browser" };
}

export async function sendDeviceHeartbeat(): Promise<{ revoked: boolean }> {
  const user = auth.currentUser;
  if (!user || !AUTH_API_URL) return { revoked: false };
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS);
  try {
    const idToken = await user.getIdToken();
    const deviceId = getOrCreateLocalDeviceId();
    const info = detectLocalDeviceInfo();
    const resp = await fetch(`${AUTH_API_URL}/api/auth/devices/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        deviceId,
        name: info.name,
        platform: info.platform,
      }),
      signal: controller.signal,
    });
    if (!resp.ok) return { revoked: false };
    const data = (await resp.json().catch(() => ({}))) as { revoked?: boolean };
    return { revoked: Boolean(data.revoked) };
  } catch {
    return { revoked: false };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function listConnectedDevices(): Promise<ConnectedDevice[]> {
  const user = auth.currentUser;
  if (!user || !AUTH_API_URL) return [];
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS);
  try {
    const idToken = await user.getIdToken();
    const resp = await fetch(`${AUTH_API_URL}/api/auth/devices`, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error("Could not load connected devices.");
    }
    const data = (await resp.json().catch(() => ({}))) as { devices?: ConnectedDevice[] };
    return Array.isArray(data.devices) ? data.devices : [];
  } finally {
    window.clearTimeout(timer);
  }
}

export async function renameConnectedDevice(deviceId: string, name: string): Promise<string> {
  const user = auth.currentUser;
  if (!user || !AUTH_API_URL) {
    throw new Error("Sign in again to rename this device.");
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS);
  try {
    const idToken = await user.getIdToken();
    const resp = await fetch(
      `${AUTH_API_URL}/api/auth/devices/${encodeURIComponent(deviceId)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ name: name.trim().slice(0, 48) }),
        signal: controller.signal,
      }
    );
    const data = (await resp.json().catch(() => ({}))) as { name?: string; error?: string };
    if (!resp.ok) {
      throw new Error(
        toUserErrorMessage(
          data.error ? new Error(data.error) : null,
          "Could not rename device."
        )
      );
    }
    return data.name || name.trim();
  } finally {
    window.clearTimeout(timer);
  }
}

export async function revokeConnectedDevice(deviceId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !AUTH_API_URL) return;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT_MS);
  try {
    const idToken = await user.getIdToken();
    const resp = await fetch(
      `${AUTH_API_URL}/api/auth/devices/${encodeURIComponent(deviceId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${idToken}` },
        signal: controller.signal,
      }
    );
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(
        toUserErrorMessage(
          data.error ? new Error(data.error) : null,
          "Could not disconnect device."
        )
      );
    }
  } finally {
    window.clearTimeout(timer);
  }
}

export function startDeviceSessionHeartbeat(onRevoked: () => Promise<void> | void): () => void {
  let disposed = false;
  let inFlight = false;
  let lastCheckAt = 0;
  const check = (minIntervalMs = 0) => {
    if (disposed || inFlight) return;
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastCheckAt < minIntervalMs) return;
    inFlight = true;
    lastCheckAt = now;
    void sendDeviceHeartbeat()
      .then((res) => {
        if (!disposed && res.revoked) {
          // Wait for logout hooks (including pushService token cleanup) before rotating DEVICE_ID_KEY.
          void Promise.resolve()
            .then(() => onRevoked())
            .catch(() => undefined)
            .finally(() => {
              volatileDeviceId = null;
              try {
                localStorage.removeItem(DEVICE_ID_KEY);
              } catch {
                // ignore storage errors
              }
            });
        }
      })
      .finally(() => {
        inFlight = false;
      });
  };
  check();
  const timer = window.setInterval(() => check(), HEARTBEAT_INTERVAL_MS);
  const onFocus = () => check(FOCUS_HEARTBEAT_MIN_INTERVAL_MS);
  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      check(FOCUS_HEARTBEAT_MIN_INTERVAL_MS);
    }
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    disposed = true;
    window.clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
