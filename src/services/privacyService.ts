import { onAuthStateChanged } from "firebase/auth";
import { useEffect, useState } from "react";
import { auth } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";

export type ReadReceiptStyle = "ticks" | "dots" | "line";

export interface PrivacyPrefs {
  readReceiptsEnabled: boolean;
  readReceiptStyle: ReadReceiptStyle;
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
    return {
      readReceiptsEnabled: parsed.readReceiptsEnabled !== false,
      readReceiptStyle:
        parsed.readReceiptStyle === "dots" || parsed.readReceiptStyle === "line"
          ? parsed.readReceiptStyle
          : "ticks",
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
  if (!uid) return { ...DEFAULT_PREFS };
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
  return { ...DEFAULT_PREFS };
}

let activeUid: string | null = resolveInitialUid();
let currentPrefs: PrivacyPrefs = loadPrefsForUid(activeUid);

function syncActiveUid(uid: string | null, forceReload = false): void {
  const normalized = uid && uid.trim() ? uid.trim() : null;
  if (!forceReload && normalized === activeUid) return;
  activeUid = normalized;
  const loaded = loadPrefsForUid(normalized);
  if (!prefsEqual(currentPrefs, loaded)) {
    currentPrefs = loaded;
    notifyListeners();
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
}

function savePrefs(next: PrivacyPrefs): void {
  const liveUid = auth.currentUser?.uid ?? activeUid;
  if (liveUid && liveUid !== activeUid) {
    activeUid = liveUid;
  }
  currentPrefs = next;
  if (activeUid) {
    try {
      localStorage.setItem(scopedKey(activeUid), JSON.stringify(next));
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
  notifyListeners();
}

export function getPrivacyPrefs(): PrivacyPrefs {
  const liveUid = auth.currentUser?.uid ?? null;
  if (liveUid && liveUid !== activeUid) {
    syncActiveUid(liveUid);
  }
  return currentPrefs;
}

export function updatePrivacyPrefs(patch: Partial<PrivacyPrefs>): PrivacyPrefs {
  const base = getPrivacyPrefs();
  const next = { ...base, ...patch };
  savePrefs(next);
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
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  activeUid = null;
  currentPrefs = { ...DEFAULT_PREFS };
  notifyListeners();
});
