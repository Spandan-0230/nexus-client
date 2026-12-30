/**
 * Lightweight per-device notification manager for Nexus events.
 *
 * Categories:
 * - "message"                 — Incoming encrypted direct message (Friends)
 * - "group_message"           — Incoming encrypted group chat message (future-ready)
 * - "friend_request_received" — Incoming friend / message request
 * - "friend_request_sent"     — Outgoing friend request confirmation
 * - "friend_request_accepted" — Peer accepted your friend request
 * - "friend_request_declined" — Peer declined your friend request
 * - "system"                  — General app / vault alerts
 *
 * Privacy & sync guarantees:
 * - Masks message preview to "New encrypted message" when `showPreview` is false.
 * - Preserves original sender `sentAtMs` timestamp across offline->online catch-up.
 * - Dispatches in-app toast, native Windows WinRT Toast (zero PowerShell, Nexus AUMID,
 *   category attribution, circular sender/group badge, click-to-open target), Web Notification
 *   API fallback, and native multi-channel Android notifications.
 */

import { onAuthStateChanged } from "firebase/auth";
import { invoke } from "@tauri-apps/api/core";
import { auth } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";
import { generateNotificationBadge, generateNotificationBadgeWithAvatar } from "./badgeGenerator";

export type NotificationCategory =
  | "message"
  | "group_message"
  | "friend_request_received"
  | "friend_request_sent"
  | "friend_request_accepted"
  | "friend_request_declined"
  | "system";

export interface NotificationPreferences {
  enabled: boolean;
  messagesEnabled: boolean;
  friendRequestsEnabled: boolean;
  requestUpdatesEnabled: boolean;
  showPreview: boolean;
  soundEnabled: boolean;
  mutedConversationIds: string[];
  mutedUntilByConv?: Record<string, number | null>;
}

export interface ToastNotification {
  id: string;
  category: NotificationCategory;
  conversationId: string;
  actionTarget: string;
  senderUid: string;
  senderUsername: string;
  senderAvatarUrl?: string | null;
  groupName?: string;
  title: string;
  body: string;
  sentAtMs: number;
  createdAt: number;
}

export interface IncomingMessageNotificationInput {
  conversationId: string;
  senderUid: string;
  senderUsername: string;
  senderNickname?: string | null;
  senderAvatarUrl?: string | null;
  currentUid: string;
  previewText: string;
  sentAtMs?: number;
  isInitialSnapshot?: boolean;
  isConversationMutedRemote?: boolean;
  messageId?: string;
}

export interface IncomingGroupMessageNotificationInput {
  groupId: string;
  groupName: string;
  senderUid: string;
  senderUsername: string;
  senderAvatarUrl?: string | null;
  currentUid: string;
  previewText: string;
  sentAtMs?: number;
  isInitialSnapshot?: boolean;
  isGroupMutedRemote?: boolean;
  messageId?: string;
}

export interface NotificationEventInput {
  id?: string;
  category: NotificationCategory;
  title: string;
  body: string;
  conversationId?: string;
  actionTarget?: string;
  senderUid?: string;
  senderUsername?: string;
  senderAvatarUrl?: string | null;
  groupName?: string;
  sentAtMs?: number;
  isConversationMutedRemote?: boolean;
  isInitialSnapshot?: boolean;
  forceToast?: boolean;
  skipOsAlert?: boolean;
}

interface AndroidNotificationBridge {
  isAvailable?: () => boolean;
  showNotification?: (title: string, body: string, conversationId: string) => void;
  showNotificationEx?: (
    title: string,
    body: string,
    target: string,
    category: string,
    timestampMs: number
  ) => void;
  showNotificationWithId?: (
    title: string,
    body: string,
    target: string,
    category: string,
    timestampMs: number,
    messageId: string
  ) => void;
  showNotificationWithSender?: (
    title: string,
    body: string,
    target: string,
    category: string,
    timestampMs: number,
    messageId: string,
    senderName: string
  ) => void;
  requestNotificationPermission?: () => void;
  hasNotificationPermission?: () => boolean;
  setActiveConversation?: (conversationId: string) => void;
  syncNotificationPrefs?: (prefsJson: string) => void;
}

const isTauriDesktop = (): boolean =>
  typeof window !== "undefined" &&
  "__TAURI_INTERNALS__" in window &&
  !getAndroidBridge()?.showNotificationEx;

const LEGACY_PREFS_STORAGE_KEY = "nexus_notification_prefs_v1";
const PREFS_STORAGE_KEY_PREFIX = "nexus_notification_prefs_v2:";
const CACHED_PROFILE_KEY = "nexus_cached_profile_v1";
const MAX_VISIBLE_TOASTS = 5;
const MAX_DEDUPE_IDS = 400;
const MAX_PREVIEW_LEN = 120;

const DEFAULT_PREFS: NotificationPreferences = {
  enabled: true,
  messagesEnabled: true,
  friendRequestsEnabled: true,
  requestUpdatesEnabled: true,
  showPreview: true,
  soundEnabled: true,
  mutedConversationIds: [],
  mutedUntilByConv: {},
};

type ToastListener = (toasts: ToastNotification[]) => void;
type PrefsListener = (prefs: NotificationPreferences) => void;

const toastListeners = new Set<ToastListener>();
const prefsListeners = new Set<PrefsListener>();

function resolveInitialUid(): string | null {
  try {
    if (auth.currentUser?.uid) return auth.currentUser.uid;
  } catch {
    // ignore auth init errors
  }
  try {
    const raw =
      (typeof sessionStorage !== "undefined" ? sessionStorage.getItem(CACHED_PROFILE_KEY) : null) ??
      (typeof localStorage !== "undefined" ? localStorage.getItem(CACHED_PROFILE_KEY) : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { uid?: unknown };
    return typeof parsed?.uid === "string" && parsed.uid.trim() ? parsed.uid.trim() : null;
  } catch {
    return null;
  }
}

function scopedPrefsKey(uid: string): string {
  return `${PREFS_STORAGE_KEY_PREFIX}${uid}`;
}

let activeUid: string | null = resolveInitialUid();
let activeConversationId: string | null = null;
let cachedPrefs: NotificationPreferences | null = null;
let toasts: ToastNotification[] = [];
const notifiedIdsQueue: string[] = [];
const notifiedIdSet = new Set<string>();
let audioCtx: AudioContext | null = null;

function getAndroidBridge(): AndroidNotificationBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { NexusAndroidAuth?: AndroidNotificationBridge };
  return win.NexusAndroidAuth ?? null;
}

function sanitizePrefs(raw: unknown): NotificationPreferences {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_PREFS, mutedConversationIds: [], mutedUntilByConv: {} };
  }
  const obj = raw as Record<string, unknown>;
  const now = Date.now();
  const mutedUntilByConv: Record<string, number | null> = {};
  if (obj.mutedUntilByConv && typeof obj.mutedUntilByConv === "object") {
    for (const [k, v] of Object.entries(obj.mutedUntilByConv as Record<string, unknown>)) {
      if (!k || k.length > 260) continue;
      if (v === null) {
        mutedUntilByConv[k] = null;
      } else if (typeof v === "number" && Number.isFinite(v) && v > now) {
        mutedUntilByConv[k] = Math.floor(v);
      }
    }
  }
  const mutedRaw = Array.isArray(obj.mutedConversationIds) ? obj.mutedConversationIds : [];
  const mutedSet = new Set<string>(Object.keys(mutedUntilByConv));
  for (const id of mutedRaw) {
    if (typeof id !== "string" || !id.length) continue;
    if (obj.mutedUntilByConv && typeof obj.mutedUntilByConv === "object" && id in (obj.mutedUntilByConv as Record<string, unknown>) && !(id in mutedUntilByConv)) {
      continue; // Explicitly expired
    }
    mutedSet.add(id);
    if (!(id in mutedUntilByConv)) mutedUntilByConv[id] = null;
  }
  const mutedConversationIds = Array.from(mutedSet).slice(0, 500);

  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_PREFS.enabled,
    messagesEnabled:
      typeof obj.messagesEnabled === "boolean" ? obj.messagesEnabled : DEFAULT_PREFS.messagesEnabled,
    friendRequestsEnabled:
      typeof obj.friendRequestsEnabled === "boolean"
        ? obj.friendRequestsEnabled
        : DEFAULT_PREFS.friendRequestsEnabled,
    requestUpdatesEnabled:
      typeof obj.requestUpdatesEnabled === "boolean"
        ? obj.requestUpdatesEnabled
        : DEFAULT_PREFS.requestUpdatesEnabled,
    showPreview: typeof obj.showPreview === "boolean" ? obj.showPreview : DEFAULT_PREFS.showPreview,
    soundEnabled: typeof obj.soundEnabled === "boolean" ? obj.soundEnabled : DEFAULT_PREFS.soundEnabled,
    mutedConversationIds,
    mutedUntilByConv,
  };
}

function isMutedInPrefs(prefs: NotificationPreferences, convId: string): boolean {
  if (!convId) return false;
  const map = prefs.mutedUntilByConv;
  if (map && convId in map) {
    const until = map[convId];
    if (until === null || until <= 0) return true;
    return Date.now() < until;
  }
  return prefs.mutedConversationIds.includes(convId);
}

function notifyPrefsListeners(next: NotificationPreferences): void {
  const snapshot: NotificationPreferences = {
    ...next,
    mutedConversationIds: [...next.mutedConversationIds],
    mutedUntilByConv: { ...(next.mutedUntilByConv ?? {}) },
  };
  for (const listener of prefsListeners) {
    try {
      listener(snapshot);
    } catch {
      // keep notifying other listeners
    }
  }
}

function syncActiveUid(uid: string | null, forceReload = false): void {
  const normalized = uid && uid.trim() ? uid.trim() : null;
  if (!forceReload && normalized === activeUid) return;
  activeUid = normalized;
  cachedPrefs = null;
  const loaded = loadPrefsFromStorage();
  try {
    getAndroidBridge()?.syncNotificationPrefs?.(JSON.stringify(loaded));
  } catch {
    // ignore native sync errors
  }
  notifyPrefsListeners(loaded);
}

if (typeof window !== "undefined") {
  try {
    onAuthStateChanged(auth, (user) => {
      syncActiveUid(user?.uid ?? null);
    });
  } catch {
    // ignore if auth is unavailable in non-app environments
  }
}

function loadPrefsFromStorage(): NotificationPreferences {
  try {
    const liveUid = auth.currentUser?.uid ?? null;
    if (liveUid && liveUid !== activeUid) {
      activeUid = liveUid;
      cachedPrefs = null;
    }
  } catch {
    // ignore auth init errors
  }
  if (cachedPrefs) return cachedPrefs;
  if (!activeUid) {
    cachedPrefs = { ...DEFAULT_PREFS, mutedConversationIds: [] };
    return cachedPrefs;
  }
  try {
    if (typeof localStorage !== "undefined") {
      const scopedRaw = localStorage.getItem(scopedPrefsKey(activeUid));
      if (scopedRaw) {
        cachedPrefs = sanitizePrefs(JSON.parse(scopedRaw));
        return cachedPrefs;
      }
      // One-time migration from legacy global key into this user's scoped key.
      const legacyRaw = localStorage.getItem(LEGACY_PREFS_STORAGE_KEY);
      if (legacyRaw) {
        const migrated = sanitizePrefs(JSON.parse(legacyRaw));
        try {
          localStorage.setItem(scopedPrefsKey(activeUid), JSON.stringify(migrated));
          localStorage.removeItem(LEGACY_PREFS_STORAGE_KEY);
        } catch {
          // ignore storage quota errors
        }
        cachedPrefs = migrated;
        return cachedPrefs;
      }
    }
    cachedPrefs = { ...DEFAULT_PREFS, mutedConversationIds: [] };
  } catch {
    cachedPrefs = { ...DEFAULT_PREFS, mutedConversationIds: [] };
  }
  return cachedPrefs;
}

function persistPrefs(next: NotificationPreferences): void {
  try {
    const liveUid = auth.currentUser?.uid ?? activeUid;
    if (liveUid && liveUid !== activeUid) {
      activeUid = liveUid;
    }
  } catch {
    // ignore auth init errors
  }
  cachedPrefs = next;
  if (activeUid) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(scopedPrefsKey(activeUid), JSON.stringify(next));
        localStorage.removeItem(LEGACY_PREFS_STORAGE_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }
  try {
    getAndroidBridge()?.syncNotificationPrefs?.(JSON.stringify(next));
  } catch {
    // ignore native sync errors
  }
  notifyPrefsListeners(next);
}

registerLogoutHook(() => {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEGACY_PREFS_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  activeUid = null;
  activeConversationId = null;
  cachedPrefs = null;
  notifiedIdsQueue.length = 0;
  notifiedIdSet.clear();
  clearDeliveredGroupNotifMemory();
  bufferedDmDeliveredEntries.length = 0;
  if (audioCtx) {
    const ctxToClose = audioCtx;
    audioCtx = null;
    void ctxToClose.close().catch(() => undefined);
  }
  try {
    getAndroidBridge()?.setActiveConversation?.("");
  } catch {
    // ignore native sync errors
  }
  if (toasts.length > 0) {
    toasts = [];
    emitToasts();
  }
  const defaults: NotificationPreferences = {
    ...DEFAULT_PREFS,
    mutedConversationIds: [],
    mutedUntilByConv: {},
  };
  try {
    getAndroidBridge()?.syncNotificationPrefs?.(JSON.stringify(defaults));
  } catch {
    // ignore native sync errors
  }
  notifyPrefsListeners(defaults);
});

function emitToasts(): void {
  const snapshot = [...toasts];
  for (const listener of toastListeners) {
    try {
      listener(snapshot);
    } catch {
      // keep notifying other listeners
    }
  }
}

function rememberNotificationId(key: string): boolean {
  if (notifiedIdSet.has(key)) return false;
  notifiedIdSet.add(key);
  notifiedIdsQueue.push(key);
  if (notifiedIdsQueue.length > MAX_DEDUPE_IDS) {
    const oldest = notifiedIdsQueue.shift();
    if (oldest) notifiedIdSet.delete(oldest);
  }
  return true;
}

function truncatePreview(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "New encrypted message";
  if (clean.length <= MAX_PREVIEW_LEN) return clean;
  return `${clean.slice(0, MAX_PREVIEW_LEN - 1)}…`;
}

function isAppHiddenOrUnfocused(): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden || document.visibilityState === "hidden") return true;
  // On Android WebView, document.hasFocus() can briefly report false during cold start
  // or opening from the notification shade; trust visibilityState to prevent duplicate OS alerts.
  if (getAndroidBridge()?.isAvailable?.()) {
    return false;
  }
  if (typeof document.hasFocus === "function") {
    return !document.hasFocus();
  }
  return false;
}

function isCategoryEnabled(prefs: NotificationPreferences, category: NotificationCategory): boolean {
  if (!prefs.enabled) return false;
  switch (category) {
    case "message":
    case "group_message":
      return prefs.messagesEnabled;
    case "friend_request_received":
      return prefs.friendRequestsEnabled;
    case "friend_request_sent":
    case "friend_request_accepted":
    case "friend_request_declined":
      return prefs.requestUpdatesEnabled;
    case "system":
      return true;
  }
}

export function formatNotificationTime(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "";
  const date = new Date(epochMs);
  const now = new Date();
  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return timeStr;
  const dateStr = date.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${dateStr}, ${timeStr}`;
}

export function getNotificationPreferences(): NotificationPreferences {
  const prefs = loadPrefsFromStorage();
  return {
    ...prefs,
    mutedConversationIds: [...prefs.mutedConversationIds],
  };
}

export function updateNotificationPreferences(
  patch: Partial<NotificationPreferences>
): NotificationPreferences {
  const current = loadPrefsFromStorage();
  const next = sanitizePrefs({
    ...current,
    ...patch,
    mutedConversationIds: patch.mutedConversationIds ?? current.mutedConversationIds,
  });
  persistPrefs(next);
  return getNotificationPreferences();
}

export function subscribeNotificationPreferences(cb: PrefsListener): () => void {
  prefsListeners.add(cb);
  cb(getNotificationPreferences());
  return () => {
    prefsListeners.delete(cb);
  };
}

export function isConversationMuted(conversationId: string): boolean {
  return isMutedInPrefs(loadPrefsFromStorage(), conversationId);
}

export function setConversationMutedLocal(
  conversationId: string,
  muted: boolean,
  mutedUntilMs?: number | null
): void {
  if (!conversationId) return;
  const current = loadPrefsFromStorage();
  const nextMap: Record<string, number | null> = { ...(current.mutedUntilByConv ?? {}) };
  const normalizedUntil =
    muted && typeof mutedUntilMs === "number" && Number.isFinite(mutedUntilMs) && mutedUntilMs > Date.now()
      ? Math.floor(mutedUntilMs)
      : null;

  if (muted) {
    if (conversationId in nextMap && nextMap[conversationId] === normalizedUntil) return;
    nextMap[conversationId] = normalizedUntil;
  } else {
    if (!(conversationId in nextMap) && !current.mutedConversationIds.includes(conversationId)) return;
    delete nextMap[conversationId];
  }

  const now = Date.now();
  const activeIds: string[] = [];
  for (const [id, until] of Object.entries(nextMap)) {
    if (until !== null && until > 0 && now >= until) {
      delete nextMap[id];
    } else {
      activeIds.push(id);
    }
  }
  persistPrefs({
    ...current,
    mutedConversationIds: activeIds,
    mutedUntilByConv: nextMap,
  });
}

export function toggleMuteConversation(conversationId: string): boolean {
  const nextMuted = !isConversationMuted(conversationId);
  setConversationMutedLocal(conversationId, nextMuted);
  return nextMuted;
}

export function setActiveConversationId(conversationId: string | null): void {
  activeConversationId = conversationId;
  try {
    getAndroidBridge()?.setActiveConversation?.(conversationId || "");
  } catch {
    // ignore native sync errors
  }
}

export function getActiveConversationId(): string | null {
  return activeConversationId;
}

export function subscribeToasts(cb: ToastListener): () => void {
  toastListeners.add(cb);
  cb([...toasts]);
  return () => {
    toastListeners.delete(cb);
  };
}

export function dismissToast(id: string): void {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    emitToasts();
  }
}

export function clearAllToasts(): void {
  if (toasts.length > 0) {
    toasts = [];
    emitToasts();
  }
}

export function openConversation(target: string): void {
  if (typeof window === "undefined" || !target) return;
  try {
    window.focus();
  } catch {
    // ignore focus errors in sandboxed WebViews
  }
  window.dispatchEvent(
    new CustomEvent("nexus-open-conversation", {
      detail: { conversationId: target },
    })
  );
}

export function getNotificationPermissionState():
  | "granted"
  | "denied"
  | "default"
  | "unsupported" {
  const androidBridge = getAndroidBridge();
  if (androidBridge?.hasNotificationPermission) {
    try {
      if (androidBridge.hasNotificationPermission()) return "granted";
      try {
        if (typeof localStorage !== "undefined" && localStorage.getItem("nexus_android_notif_asked_v1") === "1") {
          return "denied";
        }
      } catch {
        // ignore storage errors
      }
      return "default";
    } catch {
      return "default";
    }
  }
  // Native Windows/macOS/Linux Tauri desktop app posts directly via OS Notification Center
  if (isTauriDesktop()) {
    return "granted";
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    return Notification.permission;
  }
  return "unsupported";
}

export function hasNotificationPermission(): boolean {
  return getNotificationPermissionState() === "granted";
}

export function showTestSystemNotification(): boolean {
  const androidBridge = getAndroidBridge();
  if (androidBridge?.showNotificationEx) {
    try {
      androidBridge.showNotificationEx(
        "Nexus",
        "Real-time alerts are enabled.",
        "me",
        "system",
        Date.now()
      );
      return true;
    } catch {
      return false;
    }
  }
  if (isTauriDesktop()) {
    const sentAtMs = Date.now();
    const badge = generateNotificationBadge({
      category: "system",
      senderName: "Nexus",
    });
    void invoke("send_desktop_notification", {
      title: "Nexus",
      body: "Native Windows notifications are active.",
      category: "system",
      senderName: "Nexus",
      target: "me",
      sentAtMs,
      tag: "nexus-test",
      badgeKey: badge?.key ?? null,
      badgePngBase64: badge?.pngBase64 ?? null,
      silent: false,
    }).catch(() => undefined);
    return true;
  }
  if (androidBridge?.showNotification) {
    try {
      androidBridge.showNotification("Nexus", "Real-time alerts are enabled.", "");
      return true;
    } catch {
      return false;
    }
  }
  if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
    try {
      new Notification("Nexus", {
        body: "System notifications are enabled.",
        tag: "nexus-test",
        silent: true,
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function requestNotificationPermission(): Promise<
  "granted" | "denied" | "default" | "unsupported"
> {
  const androidBridge = getAndroidBridge();
  if (androidBridge?.requestNotificationPermission) {
    if (hasNotificationPermission()) return "granted";
    return new Promise((resolve) => {
      let settled = false;
      const onResult = (event: Event) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        const detail = (event as CustomEvent<{ granted?: boolean }>).detail;
        try {
          if (typeof localStorage !== "undefined") {
            if (detail?.granted) localStorage.removeItem("nexus_android_notif_asked_v1");
            else localStorage.setItem("nexus_android_notif_asked_v1", "1");
          }
        } catch {
          // ignore storage errors
        }
        resolve(detail?.granted ? "granted" : "denied");
      };
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener("nexus-notification-permission", onResult);
        resolve(hasNotificationPermission() ? "granted" : "default");
      }, 15_000);

      window.addEventListener("nexus-notification-permission", onResult, { once: true });
      try {
        androidBridge.requestNotificationPermission!();
      } catch {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          window.removeEventListener("nexus-notification-permission", onResult);
          resolve("default");
        }
      }
    });
  }
  if (isTauriDesktop()) {
    return "granted";
  }
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  if (Notification.permission === "granted") {
    return "granted";
  }
  if (Notification.permission === "denied") {
    return "denied";
  }
  try {
    const res = await new Promise<NotificationPermission>((resolve) => {
      let done = false;
      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          resolve(Notification.permission);
        }
      }, 6000);
      try {
        const maybePromise = Notification.requestPermission((perm) => {
          if (!done) {
            done = true;
            window.clearTimeout(timer);
            resolve(perm);
          }
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(
            (perm) => {
              if (!done) {
                done = true;
                window.clearTimeout(timer);
                resolve(perm);
              }
            },
            () => {
              if (!done) {
                done = true;
                window.clearTimeout(timer);
                resolve(Notification.permission);
              }
            }
          );
        }
      } catch {
        if (!done) {
          done = true;
          window.clearTimeout(timer);
          resolve(Notification.permission);
        }
      }
    });
    return res;
  } catch {
    return "default";
  }
}

/**
 * Plays a soft category-specific harmonic chime synthesized with Web Audio API.
 */
export function playNotificationChime(category: NotificationCategory = "message"): void {
  if (typeof window === "undefined") return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;

  try {
    if (!audioCtx) {
      audioCtx = new AudioCtx();
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => undefined);
    }
    const now = audioCtx.currentTime;
    const playTone = (freq: number, startOffset: number, duration: number, peakGain: number) => {
      if (!audioCtx) return;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    };

    if (category === "friend_request_accepted") {
      playTone(523.25, 0, 0.14, 0.05); // C5
      playTone(659.25, 0.065, 0.14, 0.05); // E5
      playTone(783.99, 0.13, 0.24, 0.048); // G5
    } else if (category === "friend_request_received") {
      playTone(659.25, 0, 0.15, 0.055); // E5
      playTone(987.77, 0.08, 0.22, 0.045); // B5
    } else if (category === "friend_request_sent" || category === "friend_request_declined") {
      playTone(523.25, 0, 0.12, 0.032); // subtle soft confirmation
    } else {
      playTone(587.33, 0, 0.16, 0.055); // D5
      playTone(880.0, 0.075, 0.24, 0.045); // A5
    }
  } catch {
    // Ignore autoplay/device audio errors
  }
}

function dispatchOsNotification(
  category: NotificationCategory,
  title: string,
  body: string,
  target: string,
  sentAtMs: number,
  dedupeTag: string,
  senderName?: string,
  groupName?: string,
  messageId?: string,
  senderAvatarUrl?: string | null
): void {
  const androidBridge = getAndroidBridge();
  const cleanSenderName = (senderName || "").replace(/^@+/, "").trim();
  const androidTitle =
    category === "group_message" && groupName ? `${groupName}` : title;
  const androidCleanBody =
    category === "group_message" && cleanSenderName && body.startsWith(`@${cleanSenderName}: `)
      ? body.slice(cleanSenderName.length + 3)
      : body;
  const androidLegacyBody =
    category === "group_message" && cleanSenderName
      ? `@${cleanSenderName}: ${androidCleanBody}`
      : androidCleanBody;
  if (androidBridge?.showNotificationWithSender) {
    try {
      androidBridge.showNotificationWithSender(
        androidTitle,
        androidCleanBody,
        target,
        category,
        sentAtMs,
        messageId || "",
        cleanSenderName || androidTitle
      );
      return;
    } catch {
      // Fallback to 6-arg bridge
    }
  }
  if (androidBridge?.showNotificationWithId) {
    try {
      androidBridge.showNotificationWithId(
        androidTitle,
        androidLegacyBody,
        target,
        category,
        sentAtMs,
        messageId || ""
      );
      return;
    } catch {
      // Fallback to 5-arg bridge
    }
  }
  if (androidBridge?.showNotificationEx) {
    try {
      androidBridge.showNotificationEx(androidTitle, androidLegacyBody, target, category, sentAtMs);
      return;
    } catch {
      // Fallback to 3-arg bridge
    }
  }
  if (androidBridge?.showNotification) {
    try {
      androidBridge.showNotification(title, body, target);
      return;
    } catch {
      // Ignore native notification failures
    }
  }

  // Native Desktop OS notification bar (Windows WinRT Toast with Nexus AUMID — zero PowerShell)
  if (isTauriDesktop()) {
    const sendToast = (badge: { key: string; pngBase64: string } | null) => {
      void invoke("send_desktop_notification", {
        title,
        body,
        category,
        groupName: groupName || null,
        senderName: senderName || null,
        target,
        sentAtMs: Math.round(sentAtMs),
        tag: dedupeTag,
        badgeKey: badge?.key ?? null,
        badgePngBase64: badge?.pngBase64 ?? null,
        silent: true,
      }).catch(() => undefined);
    };
    if (senderAvatarUrl) {
      void generateNotificationBadgeWithAvatar({
        category,
        senderName: senderName || title,
        groupName,
        avatarUrl: senderAvatarUrl,
      }).then(sendToast);
    } else {
      sendToast(
        generateNotificationBadge({
          category,
          senderName: senderName || title,
          groupName,
        })
      );
    }
    return;
  }

  if (
    typeof window !== "undefined" &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    try {
      const options: NotificationOptions & { timestamp?: number } = {
        body,
        tag: dedupeTag,
        silent: true,
        timestamp: sentAtMs,
      };
      const nativeNotif = new Notification(title, options);
      nativeNotif.onclick = () => {
        nativeNotif.close();
        openConversation(target);
      };
    } catch {
      // Ignore Web Notification failures (e.g. restricted WebViews)
    }
  }
}

export function notifyEvent(input: NotificationEventInput): ToastNotification | null {
  if (input.isInitialSnapshot) return null;

  const prefs = loadPrefsFromStorage();
  if (!input.forceToast && !isCategoryEnabled(prefs, input.category)) {
    return null;
  }

  const convId = input.conversationId || "";
  if (
    (input.category === "message" || input.category === "group_message") &&
    convId &&
    (input.isConversationMutedRemote || isMutedInPrefs(prefs, convId))
  ) {
    return null;
  }

  const hidden = isAppHiddenOrUnfocused();
  if (
    (input.category === "message" || input.category === "group_message") &&
    !hidden &&
    convId &&
    activeConversationId === convId
  ) {
    return null;
  }

  if (input.id && !rememberNotificationId(`${input.category}:${input.id}`)) {
    return null;
  }

  const sentAtMs =
    typeof input.sentAtMs === "number" && Number.isFinite(input.sentAtMs) && input.sentAtMs > 0
      ? input.sentAtMs
      : Date.now();

  const body =
    (input.category === "message" || input.category === "group_message") && !prefs.showPreview
      ? "New encrypted message"
      : truncatePreview(input.body);

  const actionTarget =
    input.actionTarget ||
    (input.category === "friend_request_received"
      ? "friends:requests"
      : input.category === "friend_request_sent"
        ? "friends:pending"
        : convId || "friends:all");

  if (prefs.soundEnabled && !(hidden && getAndroidBridge()?.isAvailable?.())) {
    playNotificationChime(input.category);
  }

  const cleanSender = (input.senderUsername || "").replace(/^@+/, "").trim();
  const cleanGroup = (input.groupName || "").trim() || undefined;

  const toast: ToastNotification = {
    id: `toast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    category: input.category,
    conversationId: convId,
    actionTarget,
    senderUid: input.senderUid || "",
    senderUsername: cleanSender,
    ...(input.senderAvatarUrl ? { senderAvatarUrl: input.senderAvatarUrl } : {}),
    ...(cleanGroup ? { groupName: cleanGroup } : {}),
    title: input.title,
    body,
    sentAtMs,
    createdAt: Date.now(),
  };

  toasts = [toast, ...toasts].slice(0, MAX_VISIBLE_TOASTS);
  emitToasts();

  // Only post native OS notifications when the app is hidden/minimized/unfocused.
  // When open & visible (Desktop OR Android), show ONLY the sleek in-app toast.
  if (!input.skipOsAlert && hidden) {
    const tag = input.id ? `nexus-${input.category}-${input.id}` : `nexus-${input.category}-${convId || actionTarget}`;
    const rawMsgId =
      input.id && convId && input.id.startsWith(`${convId}:`)
        ? input.id.slice(convId.length + 1)
        : input.id || "";
    dispatchOsNotification(
      input.category,
      input.title,
      body,
      actionTarget,
      sentAtMs,
      tag,
      cleanSender || undefined,
      cleanGroup,
      rawMsgId,
      input.senderAvatarUrl
    );
  }

  return toast;
}

export function notifyIncomingMessage(
  input: IncomingMessageNotificationInput
): ToastNotification | null {
  if (!input.senderUid || input.senderUid === input.currentUid) return null;
  const cleanUsername = input.senderUsername.replace(/^@+/, "").trim() || "nexus_user";
  const displayTitle = input.senderNickname?.trim() || `@${cleanUsername}`;

  return notifyEvent({
    id: input.messageId ? `${input.conversationId}:${input.messageId}` : undefined,
    category: "message",
    title: displayTitle,
    body: input.previewText || "New encrypted message",
    conversationId: input.conversationId,
    actionTarget: input.conversationId,
    senderUid: input.senderUid,
    senderUsername: cleanUsername,
    senderAvatarUrl: input.senderAvatarUrl,
    sentAtMs: input.sentAtMs,
    isInitialSnapshot: input.isInitialSnapshot,
    isConversationMutedRemote: input.isConversationMutedRemote,
  });
}

/**
 * Future-ready group chat notification dispatcher: displays the Group Chat name on top,
 * `@sender: preview` below, and a circular group/sender badge logo on Windows & in-app.
 */
export function notifyIncomingGroupMessage(
  input: IncomingGroupMessageNotificationInput
): ToastNotification | null {
  if (!input.senderUid || input.senderUid === input.currentUid) return null;
  const cleanGroup = input.groupName.trim() || "Group Chat";
  const cleanUsername = input.senderUsername.replace(/^@+/, "").trim() || "nexus_user";

  return notifyEvent({
    id: input.messageId ? `${input.groupId}:${input.messageId}` : undefined,
    category: "group_message",
    title: cleanGroup,
    body: input.previewText || "New encrypted message",
    conversationId: input.groupId,
    actionTarget: input.groupId,
    senderUid: input.senderUid,
    senderUsername: cleanUsername,
    senderAvatarUrl: input.senderAvatarUrl,
    groupName: cleanGroup,
    sentAtMs: input.sentAtMs,
    isInitialSnapshot: input.isInitialSnapshot,
    isConversationMutedRemote: input.isGroupMutedRemote,
  });
}

// Shared persistent Android FCM -> JS watermark handoff for Group DMs (fixes M26 double alerts).
const GRP_DELIVERED_PREFIX = "nexus_grp_delivered_v1:";
const GRP_DELIVERED_MAX_KEYS = 200;

interface StoredGroupDeliveredState {
  keys: string[];
  lastAtByGroup: Record<string, number>;
}

let cachedGrpDeliveredUid: string | null = null;
let cachedGrpDeliveredState: StoredGroupDeliveredState | null = null;

const DM_DELIVERED_BUF_PREFIX = "nexus_dm_delivered_buf_v1:";
const bufferedDmDeliveredEntries: Array<{ k?: string; c?: string; cat?: string; t?: number }> = [];

function clearDeliveredGroupNotifMemory(): void {
  cachedGrpDeliveredUid = null;
  cachedGrpDeliveredState = null;
  bufferedDmDeliveredEntries.length = 0;
}

function loadGroupDeliveredState(uid: string): StoredGroupDeliveredState {
  if (cachedGrpDeliveredUid === uid && cachedGrpDeliveredState) {
    return cachedGrpDeliveredState;
  }
  let state: StoredGroupDeliveredState = { keys: [], lastAtByGroup: {} };
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(`${GRP_DELIVERED_PREFIX}${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredGroupDeliveredState>;
        state = {
          keys: Array.isArray(parsed.keys) ? parsed.keys.filter((k) => typeof k === "string").slice(-GRP_DELIVERED_MAX_KEYS) : [],
          lastAtByGroup:
            parsed.lastAtByGroup && typeof parsed.lastAtByGroup === "object"
              ? (parsed.lastAtByGroup as Record<string, number>)
              : {},
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  cachedGrpDeliveredUid = uid;
  cachedGrpDeliveredState = state;
  return state;
}

function saveGroupDeliveredState(uid: string, state: StoredGroupDeliveredState): void {
  cachedGrpDeliveredUid = uid;
  cachedGrpDeliveredState = state;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(`${GRP_DELIVERED_PREFIX}${uid}`, JSON.stringify(state));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function recordDeliveredGroupNotif(
  uid: string,
  groupId: string,
  notifKey: string,
  sentAtMs: number
): void {
  if (!uid) return;
  const state = loadGroupDeliveredState(uid);
  let dirty = false;
  if (notifKey && !state.keys.includes(notifKey)) {
    state.keys.push(notifKey);
    if (state.keys.length > GRP_DELIVERED_MAX_KEYS) {
      state.keys = state.keys.slice(-GRP_DELIVERED_MAX_KEYS);
    }
    dirty = true;
  }
  if (groupId && sentAtMs > (state.lastAtByGroup[groupId] ?? 0)) {
    state.lastAtByGroup[groupId] = sentAtMs;
    dirty = true;
  }
  if (dirty) saveGroupDeliveredState(uid, state);
}

export function isGroupNotifAlreadyDelivered(
  uid: string,
  groupId: string,
  messageId: string,
  sentAtMs: number
): boolean {
  if (!uid) return false;
  const state = loadGroupDeliveredState(uid);
  const fullKey = messageId ? `${groupId}:${messageId}` : "";
  if (fullKey && state.keys.includes(fullKey)) return true;
  const wm = state.lastAtByGroup[groupId] ?? 0;
  return wm > 0 && sentAtMs > 0 && sentAtMs <= wm;
}

export function drainAndroidDeliveredGroupNotifs(uid: string): void {
  if (!uid) return;
  const bridge = getAndroidBridge() as (AndroidNotificationBridge & { consumeDeliveredNotifIds?: () => string }) | null;
  if (!bridge?.consumeDeliveredNotifIds) return;
  try {
    const raw = bridge.consumeDeliveredNotifIds();
    if (!raw || raw === "[]") return;
    const arr = JSON.parse(raw) as Array<{ k?: string; c?: string; cat?: string; t?: number }>;
    if (!Array.isArray(arr) || arr.length === 0) return;
    // Dispatch through a custom window event so dmService (if mounted) also records DM/req IDs
    // without losing them when subscribeGroups drains first.
    const dmEntries: Array<{ k?: string; c?: string; cat?: string; t?: number }> = [];
    for (const item of arr) {
      if (item?.cat === "group_message") {
        recordDeliveredGroupNotif(
          uid,
          typeof item.c === "string" ? item.c : "",
          typeof item.k === "string" ? item.k : "",
          typeof item.t === "number" && item.t > 0 ? item.t : 0
        );
      } else {
        dmEntries.push(item);
      }
    }
    if (dmEntries.length > 0 && typeof window !== "undefined") {
      bufferedDmDeliveredEntries.push(...dmEntries);
      if (bufferedDmDeliveredEntries.length > 200) {
        bufferedDmDeliveredEntries.splice(0, bufferedDmDeliveredEntries.length - 200);
      }
      // Persist immediately in uid-scoped storage so early dispose/logout cannot lose
      // or bleed drained DM/request watermarks across accounts.
      try {
        if (typeof localStorage !== "undefined") {
          const bufKey = `${DM_DELIVERED_BUF_PREFIX}${uid}`;
          const existingRaw = localStorage.getItem(bufKey);
          const existing = existingRaw
            ? (JSON.parse(existingRaw) as Array<{ k?: string; c?: string; cat?: string; t?: number }>)
            : [];
          const merged = [
            ...(Array.isArray(existing) ? existing : []),
            ...dmEntries,
          ].slice(-200);
          localStorage.setItem(bufKey, JSON.stringify(merged));
        }
      } catch {
        // ignore storage quota errors
      }
    }
  } catch {
    // ignore malformed bridge JSON
  }
}

export function consumeBufferedAndroidDeliveredDmEntries(
  uid: string
): Array<{ k?: string; c?: string; cat?: string; t?: number }> {
  drainAndroidDeliveredGroupNotifs(uid);
  let persisted: Array<{ k?: string; c?: string; cat?: string; t?: number }> = [];
  if (uid) {
    try {
      if (typeof localStorage !== "undefined") {
        const bufKey = `${DM_DELIVERED_BUF_PREFIX}${uid}`;
        const raw = localStorage.getItem(bufKey);
        if (raw) {
          localStorage.removeItem(bufKey);
          const parsed = JSON.parse(raw) as unknown;
          if (Array.isArray(parsed)) {
            persisted = parsed as Array<{ k?: string; c?: string; cat?: string; t?: number }>;
          }
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  const inMem =
    bufferedDmDeliveredEntries.length > 0
      ? bufferedDmDeliveredEntries.splice(0, bufferedDmDeliveredEntries.length)
      : [];
  if (persisted.length === 0) return inMem;
  if (inMem.length === 0) return persisted;
  return [...persisted, ...inMem].slice(-200);
}
