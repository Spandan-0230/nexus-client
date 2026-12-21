/**
 * Lightweight per-device notification manager for Nexus incoming messages.
 *
 * - Pub/sub toast queue (skips initial snapshot backlog, own messages, muted threads,
 *   and the currently open visible conversation).
 * - Preferences persisted in localStorage per device.
 * - Synthesizes a subtle Web Audio chime (zero external audio files).
 * - Dispatches Web Notification API when hidden/unfocused, or native Android
 *   notifications via `window.NexusAndroidAuth.showNotification`.
 */

export interface NotificationPreferences {
  enabled: boolean;
  showPreview: boolean;
  soundEnabled: boolean;
  mutedConversationIds: string[];
}

export interface ToastNotification {
  id: string;
  conversationId: string;
  senderUid: string;
  senderUsername: string;
  title: string;
  body: string;
  createdAt: number;
}

export interface IncomingMessageNotificationInput {
  conversationId: string;
  senderUid: string;
  senderUsername: string;
  currentUid: string;
  previewText: string;
  isInitialSnapshot?: boolean;
  isConversationMutedRemote?: boolean;
  messageId?: string;
}

interface AndroidNotificationBridge {
  showNotification?: (title: string, body: string, conversationId: string) => void;
  requestNotificationPermission?: () => void;
  hasNotificationPermission?: () => boolean;
}

const PREFS_STORAGE_KEY = "nexus_notification_prefs_v1";
const MAX_VISIBLE_TOASTS = 4;
const MAX_DEDUPE_IDS = 200;
const MAX_PREVIEW_LEN = 120;

const DEFAULT_PREFS: NotificationPreferences = {
  enabled: true,
  showPreview: true,
  soundEnabled: true,
  mutedConversationIds: [],
};

type ToastListener = (toasts: ToastNotification[]) => void;
type PrefsListener = (prefs: NotificationPreferences) => void;

const toastListeners = new Set<ToastListener>();
const prefsListeners = new Set<PrefsListener>();

let activeConversationId: string | null = null;
let cachedPrefs: NotificationPreferences | null = null;
let toasts: ToastNotification[] = [];
const notifiedMessageIds: string[] = [];
const notifiedMessageIdSet = new Set<string>();
let audioCtx: AudioContext | null = null;

function getAndroidBridge(): AndroidNotificationBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { NexusAndroidAuth?: AndroidNotificationBridge };
  return win.NexusAndroidAuth ?? null;
}

function sanitizePrefs(raw: unknown): NotificationPreferences {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PREFS, mutedConversationIds: [] };
  const obj = raw as Record<string, unknown>;
  const mutedRaw = Array.isArray(obj.mutedConversationIds) ? obj.mutedConversationIds : [];
  const mutedConversationIds = Array.from(
    new Set(mutedRaw.filter((id): id is string => typeof id === "string" && id.length > 0))
  ).slice(0, 500);

  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_PREFS.enabled,
    showPreview: typeof obj.showPreview === "boolean" ? obj.showPreview : DEFAULT_PREFS.showPreview,
    soundEnabled: typeof obj.soundEnabled === "boolean" ? obj.soundEnabled : DEFAULT_PREFS.soundEnabled,
    mutedConversationIds,
  };
}

function loadPrefsFromStorage(): NotificationPreferences {
  if (cachedPrefs) return cachedPrefs;
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PREFS_STORAGE_KEY) : null;
    cachedPrefs = raw ? sanitizePrefs(JSON.parse(raw)) : { ...DEFAULT_PREFS, mutedConversationIds: [] };
  } catch {
    cachedPrefs = { ...DEFAULT_PREFS, mutedConversationIds: [] };
  }
  return cachedPrefs;
}

function persistPrefs(next: NotificationPreferences): void {
  cachedPrefs = next;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
  const snapshot: NotificationPreferences = {
    ...next,
    mutedConversationIds: [...next.mutedConversationIds],
  };
  for (const listener of prefsListeners) {
    try {
      listener(snapshot);
    } catch {
      // keep notifying other listeners
    }
  }
}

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

function rememberMessageId(key: string): boolean {
  if (notifiedMessageIdSet.has(key)) return false;
  notifiedMessageIdSet.add(key);
  notifiedMessageIds.push(key);
  if (notifiedMessageIds.length > MAX_DEDUPE_IDS) {
    const oldest = notifiedMessageIds.shift();
    if (oldest) notifiedMessageIdSet.delete(oldest);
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
  if (document.hidden) return true;
  if (typeof document.hasFocus === "function") {
    return !document.hasFocus();
  }
  return false;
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
  return loadPrefsFromStorage().mutedConversationIds.includes(conversationId);
}

export function toggleMuteConversation(conversationId: string): boolean {
  const current = loadPrefsFromStorage();
  const exists = current.mutedConversationIds.includes(conversationId);
  const mutedConversationIds = exists
    ? current.mutedConversationIds.filter((id) => id !== conversationId)
    : [...current.mutedConversationIds, conversationId];
  persistPrefs({ ...current, mutedConversationIds });
  return !exists;
}

export function setActiveConversationId(conversationId: string | null): void {
  activeConversationId = conversationId;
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

export function openConversation(conversationId: string): void {
  if (typeof window === "undefined" || !conversationId) return;
  try {
    window.focus();
  } catch {
    // ignore focus errors in sandboxed WebViews
  }
  window.dispatchEvent(
    new CustomEvent("nexus-open-conversation", {
      detail: { conversationId },
    })
  );
}

export function hasNotificationPermission(): boolean {
  const androidBridge = getAndroidBridge();
  if (androidBridge?.hasNotificationPermission) {
    try {
      return Boolean(androidBridge.hasNotificationPermission());
    } catch {
      return false;
    }
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    return Notification.permission === "granted";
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
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return "default";
  }
}

/**
 * Plays a soft, subtle two-note harmonic chime synthesized with Web Audio API.
 * Gracefully no-ops if autoplay policy blocks AudioContext.
 */
export function playNotificationChime(): void {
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
    playTone(587.33, 0, 0.16, 0.055); // D5
    playTone(880.0, 0.075, 0.24, 0.045); // A5
  } catch {
    // Ignore autoplay/device audio errors
  }
}

export function notifyIncomingMessage(
  input: IncomingMessageNotificationInput
): ToastNotification | null {
  if (input.isInitialSnapshot) return null;
  if (!input.senderUid || input.senderUid === input.currentUid) return null;

  const prefs = loadPrefsFromStorage();
  if (!prefs.enabled) return null;
  if (input.isConversationMutedRemote || prefs.mutedConversationIds.includes(input.conversationId)) {
    return null;
  }

  const hidden = isAppHiddenOrUnfocused();
  if (!hidden && activeConversationId === input.conversationId) {
    return null;
  }

  if (input.messageId) {
    const dedupeKey = `${input.conversationId}:${input.messageId}`;
    if (!rememberMessageId(dedupeKey)) return null;
  }

  const cleanUsername = input.senderUsername.replace(/^@+/, "").trim() || "nexus_user";
  const title = `@${cleanUsername}`;
  const body = prefs.showPreview ? truncatePreview(input.previewText) : "New encrypted message";

  if (prefs.soundEnabled) {
    playNotificationChime();
  }

  const toast: ToastNotification = {
    id: `toast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    conversationId: input.conversationId,
    senderUid: input.senderUid,
    senderUsername: cleanUsername,
    title,
    body,
    createdAt: Date.now(),
  };

  toasts = [toast, ...toasts].slice(0, MAX_VISIBLE_TOASTS);
  emitToasts();

  const androidBridge = getAndroidBridge();
  if (hidden && androidBridge?.showNotification) {
    try {
      androidBridge.showNotification(title, body, input.conversationId);
    } catch {
      // Ignore native notification failures
    }
  } else if (
    hidden &&
    typeof window !== "undefined" &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    try {
      const nativeNotif = new Notification(title, {
        body,
        tag: `nexus-${input.conversationId}`,
        silent: true, // chime already handled via Web Audio when soundEnabled
      });
      nativeNotif.onclick = () => {
        nativeNotif.close();
        openConversation(input.conversationId);
      };
    } catch {
      // Ignore Web Notification failures (e.g. mobile WebViews without Notification ctor)
    }
  }

  return toast;
}
