/**
 * Cross-device push notification registration & dispatch service.
 *
 * - On Android: reads/subscribes to the native FCM token from `window.NexusAndroidAuth`
 *   and stores it in owner-only `users/{uid}/devices/{deviceId}` so the backend can deliver
 *   high-priority data-only FCM notifications even when the app is killed, swiped away, or locked.
 * - On logout: removes the Firestore device token doc and clears the native FCM token so signed-out
 *   devices immediately stop receiving alerts.
 * - Dispatch: `triggerRemotePush(...)` sends privacy-safe metadata ONLY (never plaintext message
 *   content!) to Vercel `POST /api/push/notify` fire-and-forget so sending stays instant.
 */

import { deleteDoc, doc, serverTimestamp, setDoc } from "firebase/firestore";
import { auth, db } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";
import type { NotificationCategory } from "./notificationService";

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/+$/, "");

const DEVICE_ID_STORAGE_KEY = "nexus_device_id_v1";

interface AndroidFcmBridge {
  getFcmToken?: () => string;
  refreshFcmToken?: () => void;
  clearFcmToken?: () => void;
}

function getAndroidFcmBridge(): AndroidFcmBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { NexusAndroidAuth?: AndroidFcmBridge };
  return win.NexusAndroidAuth ?? null;
}

function getStableDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,80}$/.test(existing)) {
      return existing;
    }
    const created = `dev_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

let activePushUid: string | null = null;
let lastKnownPushUid: string | null = null;
let lastRegisteredToken: string | null = null;
let pendingRegistration: { uid: string; token: string } | null = null;
let pushEpoch = 0;

async function saveTokenToFirestore(uid: string, token: string): Promise<void> {
  const clean = token.trim();
  if (!uid || clean.length < 20 || clean.length > 4096) return;
  if (activePushUid !== uid) return;
  const epochAtStart = pushEpoch;
  if (lastRegisteredToken === `${uid}:${clean}`) {
    if (pendingRegistration?.uid === uid && pendingRegistration.token === clean) {
      pendingRegistration = null;
    }
    return;
  }

  const deviceId = getStableDeviceId();
  try {
    if (epochAtStart !== pushEpoch || activePushUid !== uid) return;
    await setDoc(doc(db, "users", uid, "devices", deviceId), {
      token: clean,
      platform: "android",
      updatedAt: serverTimestamp(),
    });
    if (epochAtStart !== pushEpoch || activePushUid !== uid) {
      // Logout happened mid-flight — best-effort cleanup.
      void deleteDoc(doc(db, "users", uid, "devices", deviceId)).catch(() => undefined);
      return;
    }
    lastRegisteredToken = `${uid}:${clean}`;
    if (pendingRegistration?.uid === uid && pendingRegistration.token === clean) {
      pendingRegistration = null;
    }
  } catch (err) {
    if (epochAtStart === pushEpoch && activePushUid === uid) {
      pendingRegistration = { uid, token: clean };
    }
    if (import.meta.env.DEV) {
      console.warn("[NexusPush] Failed to register FCM device token:", err);
    }
  }
}

/**
 * Starts listening for and registering the current Android device's FCM token.
 * Safe no-op on desktop/web browsers without the native Android bridge.
 */
export function startPushTokenRegistration(uid: string): () => void {
  activePushUid = uid;
  lastKnownPushUid = uid;
  const bridge = getAndroidFcmBridge();
  if (!bridge?.getFcmToken) {
    return () => {
      if (activePushUid === uid) activePushUid = null;
    };
  }

  try {
    const cached = bridge.getFcmToken();
    if (cached) {
      void saveTokenToFirestore(uid, cached);
    } else {
      bridge.refreshFcmToken?.();
    }
  } catch {
    // Non-fatal
  }

  const winToken = (window as unknown as { __nexusFcmToken?: string }).__nexusFcmToken;
  if (typeof winToken === "string" && winToken.length >= 20) {
    void saveTokenToFirestore(uid, winToken);
  }

  const onToken = (event: Event) => {
    const token = (event as CustomEvent<{ token?: string }>).detail?.token;
    if (typeof token === "string" && token.length >= 20 && activePushUid === uid) {
      void saveTokenToFirestore(uid, token);
    }
  };
  const onOnline = () => {
    if (activePushUid !== uid) return;
    if (pendingRegistration && pendingRegistration.uid === uid) {
      void saveTokenToFirestore(uid, pendingRegistration.token);
      return;
    }
    try {
      const cached = bridge.getFcmToken?.();
      if (cached && lastRegisteredToken !== `${uid}:${cached.trim()}`) {
        void saveTokenToFirestore(uid, cached);
      }
    } catch {
      // Non-fatal
    }
  };

  window.addEventListener("nexus-fcm-token", onToken);
  window.addEventListener("online", onOnline);
  return () => {
    window.removeEventListener("nexus-fcm-token", onToken);
    window.removeEventListener("online", onOnline);
    if (activePushUid === uid) activePushUid = null;
    if (pendingRegistration?.uid === uid) pendingRegistration = null;
  };
}

registerLogoutHook(async (uid) => {
  pushEpoch += 1;
  const targetUid = uid || activePushUid || lastKnownPushUid;
  const hadRegisteredToken = Boolean(lastRegisteredToken);
  activePushUid = null;
  lastKnownPushUid = null;
  lastRegisteredToken = null;
  pendingRegistration = null;
  const bridge = getAndroidFcmBridge();
  try {
    bridge?.clearFcmToken?.();
  } catch {
    // Non-fatal
  }
  // Only delete Firestore device doc when this device actually registered an Android FCM token.
  // Await it here (bounded by runLogoutHooks' timeout) so it executes before signOut strips auth.
  if (targetUid && (bridge?.getFcmToken || hadRegisteredToken)) {
    const deviceId = getStableDeviceId();
    try {
      await deleteDoc(doc(db, "users", targetUid, "devices", deviceId));
    } catch {
      // Non-fatal: logout still proceeds even if offline or token doc is already gone
    }
  }
});

export interface RemotePushPayload {
  recipientUid: string;
  category: NotificationCategory;
  conversationId?: string;
  messageId?: string;
  sentAtMs?: number;
}

/**
 * Fire-and-forget server push dispatch. Sends ONLY metadata (never plaintext message bodies).
 * Backend independently verifies caller auth, conversation membership, sender username,
 * and recipient mute preferences before delivering high-priority data-only FCM.
 */
export function triggerRemotePush(payload: RemotePushPayload): void {
  if (!AUTH_API_URL || !payload.recipientUid) return;
  const user = auth.currentUser;
  if (!user || payload.recipientUid === user.uid) return;

  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const idToken = await user.getIdToken();
      await fetch(`${AUTH_API_URL}/api/push/notify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          recipientUid: payload.recipientUid,
          category: payload.category,
          conversationId: payload.conversationId,
          messageId: payload.messageId,
          sentAtMs: payload.sentAtMs ?? Date.now(),
        }),
      });
    } catch {
      // Non-fatal: recipient still receives real-time Firestore sync + catch-up
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * Fire-and-forget group DM push dispatch (metadata-only; zero plaintext or group keys).
 */
export function triggerRemoteGroupPush(payload: {
  groupId: string;
  messageId: string;
  sentAtMs?: number;
}): void {
  if (!AUTH_API_URL || !payload.groupId) return;
  const user = auth.currentUser;
  if (!user) return;

  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const idToken = await user.getIdToken();
      await fetch(`${AUTH_API_URL}/api/push/notify-group`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          groupId: payload.groupId,
          messageId: payload.messageId,
          sentAtMs: payload.sentAtMs ?? Date.now(),
        }),
      });
    } catch {
      // Non-fatal: members still receive real-time Firestore sync when open
    } finally {
      clearTimeout(timer);
    }
  })();
}
