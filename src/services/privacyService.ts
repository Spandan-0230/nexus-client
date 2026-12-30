import { onAuthStateChanged } from "firebase/auth";
import { doc, onSnapshot, serverTimestamp, setDoc, type Unsubscribe } from "firebase/firestore";
import { useEffect, useState } from "react";
import { auth, db } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";

export type ReadReceiptStyle = "ticks" | "dots" | "line";

export type ReceiptSymbol = "tick" | "double-tick" | "dot" | "line";
export type ReceiptColor = "grey" | "blue" | "white" | "green" | "amber" | "red";
export type ReceiptStateKey = "sent" | "delivered" | "read";

export interface ReceiptStateConfig {
  symbol: ReceiptSymbol;
  color: ReceiptColor;
}

export type ReceiptCustomConfig = Record<ReceiptStateKey, ReceiptStateConfig>;

export const RECEIPT_SYMBOLS: ReceiptSymbol[] = ["tick", "double-tick", "dot", "line"];
export const RECEIPT_COLORS: ReceiptColor[] = ["grey", "blue", "white", "green", "amber", "red"];

export const RECEIPT_SYMBOL_LABELS: Record<ReceiptSymbol, string> = {
  tick: "Tick",
  "double-tick": "Double tick",
  dot: "Dot",
  line: "Line",
};

export const RECEIPT_COLOR_LABELS: Record<ReceiptColor, string> = {
  grey: "Grey",
  blue: "Blue",
  white: "White",
  green: "Green",
  amber: "Amber",
  red: "Red",
};

export const RECEIPT_COLOR_HEX: Record<ReceiptColor, string> = {
  grey: "#8c8c96",
  blue: "#38bdf8",
  white: "#f4f4f5",
  green: "#22c55e",
  amber: "#f59e0b",
  red: "#ef4444",
};

export const RECEIPT_PRESETS: Record<ReadReceiptStyle, ReceiptCustomConfig> = {
  ticks: {
    sent: { symbol: "tick", color: "grey" },
    delivered: { symbol: "double-tick", color: "grey" },
    read: { symbol: "double-tick", color: "blue" },
  },
  dots: {
    sent: { symbol: "dot", color: "grey" },
    delivered: { symbol: "dot", color: "grey" },
    read: { symbol: "dot", color: "blue" },
  },
  line: {
    sent: { symbol: "line", color: "grey" },
    delivered: { symbol: "line", color: "grey" },
    read: { symbol: "line", color: "blue" },
  },
};

export function cloneReceiptConfig(cfg: ReceiptCustomConfig): ReceiptCustomConfig {
  return {
    sent: { symbol: cfg.sent.symbol, color: cfg.sent.color },
    delivered: { symbol: cfg.delivered.symbol, color: cfg.delivered.color },
    read: { symbol: cfg.read.symbol, color: cfg.read.color },
  };
}

export function isGutterReceiptSymbol(symbol: ReceiptSymbol): boolean {
  return symbol === "dot" || symbol === "line";
}

function receiptConfigsEqual(a: ReceiptCustomConfig, b: ReceiptCustomConfig): boolean {
  return (
    a.sent.symbol === b.sent.symbol &&
    a.sent.color === b.sent.color &&
    a.delivered.symbol === b.delivered.symbol &&
    a.delivered.color === b.delivered.color &&
    a.read.symbol === b.read.symbol &&
    a.read.color === b.read.color
  );
}

export function matchReceiptPreset(config: ReceiptCustomConfig): ReadReceiptStyle | "custom" {
  for (const key of ["ticks", "dots", "line"] as ReadReceiptStyle[]) {
    if (receiptConfigsEqual(config, RECEIPT_PRESETS[key])) return key;
  }
  return "custom";
}

function normalizeStateConfig(
  raw: unknown,
  fallback: ReceiptStateConfig
): ReceiptStateConfig {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const rec = raw as { symbol?: unknown; color?: unknown };
  const symbol: ReceiptSymbol = RECEIPT_SYMBOLS.includes(rec.symbol as ReceiptSymbol)
    ? (rec.symbol as ReceiptSymbol)
    : fallback.symbol;
  const color: ReceiptColor = RECEIPT_COLORS.includes(rec.color as ReceiptColor)
    ? (rec.color as ReceiptColor)
    : fallback.color;
  return { symbol, color };
}

export function normalizeReceiptConfig(
  raw: unknown,
  fallbackPreset: ReadReceiptStyle = "ticks"
): ReceiptCustomConfig {
  const base = RECEIPT_PRESETS[fallbackPreset] ?? RECEIPT_PRESETS.ticks;
  if (!raw || typeof raw !== "object") return cloneReceiptConfig(base);
  const rec = raw as Partial<Record<ReceiptStateKey, unknown>>;
  return {
    sent: normalizeStateConfig(rec.sent, base.sent),
    delivered: normalizeStateConfig(rec.delivered, base.delivered),
    read: normalizeStateConfig(rec.read, base.read),
  };
}

export interface PrivacyPrefs {
  readReceiptsEnabled: boolean;
  readReceiptStyle: ReadReceiptStyle;
  receiptConfig: ReceiptCustomConfig;
  typingIndicatorsEnabled: boolean;
  shareLastSeen: boolean;
  linkPreviewsEnabled: boolean;
  allowNonFriendMessages: boolean;
  defaultDownloadFolder: string | null;
}

const LEGACY_STORAGE_KEY = "nexus_privacy_prefs_v1";
const STORAGE_KEY_PREFIX = "nexus_privacy_prefs_v2:";
const CACHED_PROFILE_KEY = "nexus_cached_profile_v1";

const DEFAULT_PREFS: PrivacyPrefs = {
  readReceiptsEnabled: true,
  readReceiptStyle: "ticks",
  receiptConfig: cloneReceiptConfig(RECEIPT_PRESETS.ticks),
  typingIndicatorsEnabled: true,
  shareLastSeen: true,
  linkPreviewsEnabled: false,
  allowNonFriendMessages: false,
  defaultDownloadFolder: null,
};

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const l of listeners) l();
}

function parsePrefs(raw: string | null): PrivacyPrefs | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PrivacyPrefs>;
    if (!parsed || typeof parsed !== "object") return null;
    const style: ReadReceiptStyle =
      parsed.readReceiptStyle === "dots" || parsed.readReceiptStyle === "line"
        ? parsed.readReceiptStyle
        : "ticks";
    const receiptConfig = normalizeReceiptConfig(parsed.receiptConfig, style);
    const matched = matchReceiptPreset(receiptConfig);
    return {
      readReceiptsEnabled: parsed.readReceiptsEnabled !== false,
      readReceiptStyle: matched === "custom" ? style : matched,
      receiptConfig,
      typingIndicatorsEnabled: parsed.typingIndicatorsEnabled !== false,
      shareLastSeen: parsed.shareLastSeen !== false,
      linkPreviewsEnabled: parsed.linkPreviewsEnabled === true,
      allowNonFriendMessages: parsed.allowNonFriendMessages === true,
      defaultDownloadFolder:
        typeof parsed.defaultDownloadFolder === "string" && parsed.defaultDownloadFolder.trim()
          ? parsed.defaultDownloadFolder.trim()
          : null,
    };
  } catch {
    return null;
  }
}

function prefsEqual(a: PrivacyPrefs, b: PrivacyPrefs): boolean {
  return (
    a.readReceiptsEnabled === b.readReceiptsEnabled &&
    a.readReceiptStyle === b.readReceiptStyle &&
    receiptConfigsEqual(a.receiptConfig, b.receiptConfig) &&
    a.typingIndicatorsEnabled === b.typingIndicatorsEnabled &&
    a.shareLastSeen === b.shareLastSeen &&
    a.linkPreviewsEnabled === b.linkPreviewsEnabled &&
    a.allowNonFriendMessages === b.allowNonFriendMessages &&
    a.defaultDownloadFolder === b.defaultDownloadFolder
  );
}

function scopedKey(uid: string): string {
  return `${STORAGE_KEY_PREFIX}${uid}`;
}

function resolveInitialUid(): string | null {
  try {
    if (auth.currentUser?.uid) return auth.currentUser.uid;
  } catch {
    // ignore auth init issues
  }
  try {
    const raw =
      (typeof sessionStorage !== "undefined" ? sessionStorage.getItem(CACHED_PROFILE_KEY) : null) ??
      localStorage.getItem(CACHED_PROFILE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { uid?: unknown };
    return typeof parsed?.uid === "string" && parsed.uid.trim() ? parsed.uid.trim() : null;
  } catch {
    return null;
  }
}

function loadPrefsForUid(uid: string | null): PrivacyPrefs {
  if (!uid) {
    return {
      ...DEFAULT_PREFS,
      receiptConfig: cloneReceiptConfig(DEFAULT_PREFS.receiptConfig),
    };
  }
  try {
    const scoped = parsePrefs(localStorage.getItem(scopedKey(uid)));
    if (scoped) return scoped;
    // One-time seamless migration from legacy global key to the active user's scoped key.
    const legacy = parsePrefs(localStorage.getItem(LEGACY_STORAGE_KEY));
    if (legacy) {
      try {
        localStorage.setItem(scopedKey(uid), JSON.stringify(legacy));
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      return legacy;
    }
  } catch {
    // ignore storage errors
  }
  return {
    ...DEFAULT_PREFS,
    receiptConfig: cloneReceiptConfig(DEFAULT_PREFS.receiptConfig),
  };
}

let activeUid: string | null = resolveInitialUid();
let currentPrefs: PrivacyPrefs = loadPrefsForUid(activeUid);
let privacyRemoteUnsub: Unsubscribe | null = null;
let privacyRemoteUid: string | null = null;
let privacyWriteSeq = 0;
let ackedWriteSeq = 0;
let remoteLoaded = false;
let logoutUid: string | null = null;

export function isPrivacyLoggingOut(): boolean {
  return logoutUid !== null;
}

function stopRemotePrivacySync(): void {
  if (privacyRemoteUnsub) {
    try {
      privacyRemoteUnsub();
    } catch {
      // ignore teardown errors
    }
    privacyRemoteUnsub = null;
  }
  privacyRemoteUid = null;
  remoteLoaded = false;
}

function startRemotePrivacySync(uid: string): void {
  if (logoutUid !== null && uid === logoutUid) return;
  if (privacyRemoteUid === uid && privacyRemoteUnsub) return;
  stopRemotePrivacySync();
  privacyRemoteUid = uid;
  const ref = doc(db, "users", uid, "settings", "privacy");
  try {
    privacyRemoteUnsub = onSnapshot(
      ref,
      (snap) => {
        if (activeUid !== uid || (logoutUid !== null && uid === logoutUid)) return;
        // Ignore stale snapshots that arrived while a newer local write is still unacknowledged.
        if (privacyWriteSeq > ackedWriteSeq && snap.metadata.hasPendingWrites) return;
        remoteLoaded = true;
        if (!snap.exists()) return;
        const data = snap.data();
        const remotePatch: Partial<PrivacyPrefs> = {};
        if (typeof data.readReceiptsEnabled === "boolean") {
          remotePatch.readReceiptsEnabled = data.readReceiptsEnabled;
        }
        if (typeof data.typingIndicatorsEnabled === "boolean") {
          remotePatch.typingIndicatorsEnabled = data.typingIndicatorsEnabled;
        }
        if (typeof data.shareLastSeen === "boolean") {
          remotePatch.shareLastSeen = data.shareLastSeen;
        }
        if (Object.keys(remotePatch).length === 0) return;
        const merged: PrivacyPrefs = {
          ...currentPrefs,
          ...remotePatch,
          receiptConfig: cloneReceiptConfig(currentPrefs.receiptConfig),
        };
        if (!prefsEqual(currentPrefs, merged)) {
          savePrefsLocalOnly(merged, uid);
        }
      },
      () => {
        // Clear dead listener refs so a subsequent sync call can retry automatically.
        if (privacyRemoteUid === uid) {
          stopRemotePrivacySync();
        }
      }
    );
  } catch {
    privacyRemoteUnsub = null;
    privacyRemoteUid = null;
    remoteLoaded = false;
  }
}

function pushRemotePrivacySync(
  uid: string,
  prefs: PrivacyPrefs,
  prevMutual: Pick<PrivacyPrefs, "readReceiptsEnabled" | "typingIndicatorsEnabled" | "shareLastSeen">
): void {
  const seq = (privacyWriteSeq += 1);
  const ref = doc(db, "users", uid, "settings", "privacy");
  void setDoc(
    ref,
    {
      readReceiptsEnabled: prefs.readReceiptsEnabled,
      typingIndicatorsEnabled: prefs.typingIndicatorsEnabled,
      shareLastSeen: prefs.shareLastSeen,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  )
    .then(() => {
      if (seq > ackedWriteSeq) ackedWriteSeq = seq;
    })
    .catch(() => {
      if (privacyWriteSeq === seq && activeUid === uid && logoutUid === null) {
        if (remoteLoaded) {
          savePrefsLocalOnly(
            {
              ...currentPrefs,
              ...prevMutual,
              receiptConfig: cloneReceiptConfig(currentPrefs.receiptConfig),
            },
            uid
          );
        }
        if (import.meta.env.DEV) {
          console.warn("[NexusPrivacy] Could not sync privacy settings to Firestore.");
        }
      }
    });
}

function syncActiveUid(uid: string | null, forceReload = false): void {
  const normalized = uid && uid.trim() ? uid.trim() : null;
  if (logoutUid !== null && (normalized === null || normalized !== logoutUid)) {
    logoutUid = null;
  }
  if (logoutUid !== null && normalized === logoutUid) {
    return;
  }
  if (!forceReload && normalized === activeUid) {
    if (normalized) startRemotePrivacySync(normalized);
    return;
  }
  activeUid = normalized;
  const loaded = loadPrefsForUid(normalized);
  if (!prefsEqual(currentPrefs, loaded)) {
    currentPrefs = loaded;
    notifyListeners();
  }
  if (normalized) {
    startRemotePrivacySync(normalized);
  } else {
    stopRemotePrivacySync();
  }
}

if (typeof window !== "undefined") {
  try {
    onAuthStateChanged(auth, (user) => {
      syncActiveUid(user?.uid ?? null);
    });
  } catch {
    // ignore if auth is unavailable in non-app environments
  }
  window.addEventListener("storage", (e) => {
    if (!activeUid) return;
    if (e.key === null || e.key === scopedKey(activeUid)) {
      syncActiveUid(activeUid, true);
    }
  });
}

function savePrefsLocalOnly(next: PrivacyPrefs, expectedUid?: string): void {
  const targetUid = expectedUid ?? auth.currentUser?.uid ?? activeUid;
  if (expectedUid && auth.currentUser?.uid && auth.currentUser.uid !== expectedUid) {
    return;
  }
  if (expectedUid && activeUid !== expectedUid) {
    return;
  }
  if (!expectedUid && targetUid && targetUid !== activeUid) {
    activeUid = targetUid;
  }
  currentPrefs = next;
  if (targetUid) {
    try {
      localStorage.setItem(scopedKey(targetUid), JSON.stringify(next));
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
  notifyListeners();
}

function savePrefs(
  next: PrivacyPrefs,
  syncMutualFlags = false,
  prevMutual?: Pick<PrivacyPrefs, "readReceiptsEnabled" | "typingIndicatorsEnabled" | "shareLastSeen">
): void {
  const liveUid = auth.currentUser?.uid ?? activeUid;
  savePrefsLocalOnly(next, liveUid ?? undefined);
  if (syncMutualFlags && liveUid && !(logoutUid !== null && liveUid === logoutUid)) {
    pushRemotePrivacySync(
      liveUid,
      next,
      prevMutual ?? {
        readReceiptsEnabled: next.readReceiptsEnabled,
        typingIndicatorsEnabled: next.typingIndicatorsEnabled,
        shareLastSeen: next.shareLastSeen,
      }
    );
  }
}

export function getPrivacyPrefs(): PrivacyPrefs {
  const liveUid = auth.currentUser?.uid ?? null;
  if (liveUid && liveUid !== activeUid && !(logoutUid !== null && liveUid === logoutUid)) {
    syncActiveUid(liveUid);
  }
  return currentPrefs;
}

export function updatePrivacyPrefs(patch: Partial<PrivacyPrefs>): PrivacyPrefs {
  const base = getPrivacyPrefs();
  let nextStyle = patch.readReceiptStyle ?? base.readReceiptStyle;
  let nextConfig = base.receiptConfig;
  if (patch.receiptConfig) {
    nextConfig = normalizeReceiptConfig(patch.receiptConfig, nextStyle);
    const matched = matchReceiptPreset(nextConfig);
    if (matched !== "custom") nextStyle = matched;
  } else if (patch.readReceiptStyle) {
    nextConfig = cloneReceiptConfig(RECEIPT_PRESETS[patch.readReceiptStyle]);
  } else {
    nextConfig = cloneReceiptConfig(base.receiptConfig);
  }
  const next: PrivacyPrefs = {
    ...base,
    ...patch,
    readReceiptStyle: nextStyle,
    receiptConfig: nextConfig,
  };
  const touchesMutualFlags =
    "readReceiptsEnabled" in patch ||
    "typingIndicatorsEnabled" in patch ||
    "shareLastSeen" in patch;
  savePrefs(next, touchesMutualFlags, {
    readReceiptsEnabled: base.readReceiptsEnabled,
    typingIndicatorsEnabled: base.typingIndicatorsEnabled,
    shareLastSeen: base.shareLastSeen,
  });
  return next;
}

export function subscribePrivacyPrefs(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function usePrivacyPrefs(): PrivacyPrefs {
  const [prefs, setPrefs] = useState<PrivacyPrefs>(() => getPrivacyPrefs());
  useEffect(() => {
    setPrefs(getPrivacyPrefs());
    const onUpdate = () => setPrefs(currentPrefs);
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);
  return prefs;
}

// Clear in-memory state and any legacy global key on logout while keeping uid-scoped
// local prefs intact so returning to the same account preserves preferences and
// different accounts on the same device stay strictly isolated.
registerLogoutHook(() => {
  logoutUid = auth.currentUser?.uid ?? activeUid;
  stopRemotePrivacySync();
  privacyWriteSeq += 1;
  ackedWriteSeq = privacyWriteSeq;
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  activeUid = null;
  currentPrefs = {
    ...DEFAULT_PREFS,
    receiptConfig: cloneReceiptConfig(DEFAULT_PREFS.receiptConfig),
  };
  notifyListeners();
});
