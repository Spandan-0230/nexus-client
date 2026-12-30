/**
 * End-to-End Encrypted 1:1 Friend DMs & Message-First service.
 *
 * Security & privacy guarantees:
 * - Lookup resolves strictly via exact `usernames/{usernameLower}` -> `public_profiles/{uid}`
 *   (authenticated backend `/api/users/lookup` fallback). Never exposes emails, never lists users.
 * - Deterministic conversation IDs (`${minUid}_${maxUid}`) ensure one shared thread per pair.
 * - Every message body, reply snippet, and sidebar preview is encrypted with a per-conversation
 *   AES-GCM-256 key derived via ECDH P-256 + HKDF-SHA256. Never silently falls back to plaintext.
 * - 15-minute edit window (`EDIT_WINDOW_MS`) and `authorUid === currentUid` enforced here and in
 *   `firestore.rules`.
 * - Personal notes on DM messages live in owner-only `users/{uid}/dm_notes` encrypted with the
 *   user's own vault master key.
 */

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from "firebase/firestore";
import { auth, db, isFirestoreAssertionError } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";
import { getPrivacyPrefs, isPrivacyLoggingOut, subscribePrivacyPrefs } from "./privacyService";
import {
  canEditMessage,
  classifyAttachment,
  describeAttachmentListPreview,
  EDIT_WINDOW_MS,
  ensureVaultIdentityKeyPair,
  getEffectiveAttachmentMime,
  getMessageCreatedMs,
  type AttachmentMeta,
  type MessageDeliveryStatus,
  type ReplyRef,
} from "./chatSync";
import {
  bytesToBase64,
  cacheEncryptedMediaBlob,
  computeSafetyFingerprint,
  decryptBytes,
  decryptJsonPayload,
  deleteCachedMediaBlob,
  deriveConversationSharedKey,
  deriveConversationSharedKeyBytes,
  encryptBytes,
  encryptJsonPayload,
  getConversationId,
  isEncryptedEnvelope,
  isValidIdentityPublicKeyJwk,
  MAX_MEDIA_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  readCachedMediaBlob,
  type EncryptedEnvelope,
  type IdentityPublicKeyJwk,
} from "./e2ee";
import {
  consumeBufferedAndroidDeliveredDmEntries,
  notifyEvent,
  notifyIncomingMessage,
} from "./notificationService";
import { triggerRemotePush } from "./pushService";

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/+$/, "");

const USERNAME_LOWER_RE = /^[a-z0-9_]{3,20}$/;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

export const MAX_DM_TEXT_LENGTH = 4000;
export const MAX_DM_NOTE_LENGTH = 1000;
export const TYPING_STALE_MS = 6000;
const TYPING_THROTTLE_MS = 1800;
const PRESENCE_HEARTBEAT_MS = 45_000;
const PRESENCE_OFFLINE_DEBOUNCE_MS = 300;
const PRESENCE_MIN_MOUNT_MS = 1_500;
const PREVIEW_CHAR_LIMIT = 100;
const QUOTA_EXCEEDED_MSG =
  "Service is temporarily busy due to daily usage limits. Please try again later.";

function formatFirestoreError(err: unknown, fallback: string): string {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : "";
  if (code === "resource-exhausted") {
    return QUOTA_EXCEEDED_MSG;
  }
  if (code === "permission-denied") {
    return fallback;
  }
  if (code === "unavailable" || code === "deadline-exceeded") {
    return "Network connection is temporarily unavailable. Please try again.";
  }
  if (code === "unauthenticated") {
    return "Your session expired. Please sign in again.";
  }
  if (isFirestoreAssertionError(err)) {
    return "Secure sync connection was interrupted. Tap Reconnect to restore messaging.";
  }
  return fallback;
}

export function formatLastSeen(lastSeenAt: number | null): string {
  if (!lastSeenAt) return "Offline";
  const diffMin = Math.floor((Date.now() - lastSeenAt) / 60_000);
  if (diffMin < 1) return "Last seen just now";
  if (diffMin < 60) return `Last seen ${diffMin}m ago`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `Last seen ${diffHrs}h ago`;
  return `Last seen ${new Date(lastSeenAt).toLocaleDateString()}`;
}

export type DmRequestStatus = "pending" | "accepted" | "declined" | "blocked";

export interface PublicProfile {
  uid: string;
  username: string;
  usernameLower: string;
  identityPubKey: IdentityPublicKeyJwk | null;
  avatarDataUrl?: string | null;
  allowNonFriendMessages?: boolean;
  deleted?: boolean;
  updatedAt?: number;
}

export interface DmMessage {
  id: string;
  conversationId: string;
  authorUid: string;
  text: string;
  timestamp: string;
  createdAtMs: number;
  editedAt?: number;
  pinned?: boolean;
  note?: string;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
  deliveryStatus?: MessageDeliveryStatus;
}

export interface ConversationSummary {
  id: string;
  peerUid: string;
  peerProfile: PublicProfile | null;
  status: DmRequestStatus;
  initiatorUid: string;
  recipientUid: string;
  blockedBy: string | null;
  lastMessageAt: number;
  lastMessageId: string | null;
  lastMessageSenderUid: string | null;
  lastMessagePreviewText: string | null;
  lastMessageEncrypted: boolean;
  unreadCount: number;
  peerLastReadAt: number;
  myLastReadAt: number;
  peerLastDeliveredAt: number;
  myLastDeliveredAt: number;
  peerTyping: boolean;
  muted: boolean;
  mutedUntilMs?: number | null;
  pinned: boolean;
  hidden: boolean;
  nickname?: string | null;
  peerOnline: boolean;
  peerLastSeenAt: number | null;
  peerHasKey: boolean;
  safetyFingerprint?: string;
}

interface DmPrefs {
  muted: boolean;
  mutedUntilMs?: number | null;
  pinned: boolean;
  hidden: boolean;
  nickname?: string | null;
}

export function isEffectivelyMuted(muted: boolean, mutedUntilMs?: number | null): boolean {
  if (!muted) return false;
  if (typeof mutedUntilMs === "number" && mutedUntilMs > 0) {
    return Date.now() < mutedUntilMs;
  }
  return true;
}

interface DecryptedDmPayload {
  id?: string;
  text: string;
  timestamp: string;
  createdAtMs?: number;
  editedAt?: number;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
}

interface DecryptedPreviewPayload {
  text: string;
  senderUid?: string;
}

interface RawConversationDoc {
  id?: unknown;
  participants?: unknown;
  initiatorUid?: unknown;
  recipientUid?: unknown;
  status?: unknown;
  blockedBy?: unknown;
  lastMessageAt?: unknown;
  lastMessageId?: unknown;
  lastMessageSenderUid?: unknown;
  lastMessagePreview?: unknown;
  lastReadAt?: unknown;
  lastDeliveredAt?: unknown;
  unreadCounts?: unknown;
  typing?: unknown;
  updatedAt?: unknown;
}

// Live in-memory cache of public profiles (including ECDH public keys) so send/receive
// skips redundant Firestore getDoc round-trips once a peer has been observed.
const peerProfileCache = new Map<string, PublicProfile>();
const safetyFpCache = new Map<string, string>();
const lastDeliveredWritten = new Map<string, number>();
const lastDeliveredMsgAt = new Map<string, number>();
const lastDeliveredSentAt = new Map<string, number>();
const pendingDeliveredTimers = new Map<string, number>();
const DELIVERY_ACK_COOLDOWN_MS = 250;

const syncedAndroidNotifKeys = new Set<string>();
const syncedAndroidAvatars = new Map<string, string>();
const syncedAndroidChannels = new Map<string, string>();

interface AndroidCryptoNotifBridge {
  syncConversationKey?: (convId: string, rawKeyBase64: string) => void;
  syncConversationAvatar?: (convId: string, avatarDataUrl: string) => void;
  syncConversationChannel?: (convId: string, displayName: string) => void;
  consumeDeliveredNotifIds?: () => string;
}

function maybeSyncConversationChannelToAndroid(
  conversationId: string,
  displayName: string
): void {
  const bridge = getAndroidCryptoNotifBridge();
  if (!bridge?.syncConversationChannel || !conversationId) return;
  const clean = displayName.trim().slice(0, 48);
  if (!clean || syncedAndroidChannels.get(conversationId) === clean) return;
  syncedAndroidChannels.set(conversationId, clean);
  try {
    bridge.syncConversationChannel(conversationId, clean);
  } catch {
    syncedAndroidChannels.delete(conversationId);
  }
}

function maybeSyncConversationAvatarToAndroid(
  conversationId: string,
  avatarDataUrl: string | null | undefined
): void {
  const bridge = getAndroidCryptoNotifBridge();
  if (!bridge?.syncConversationAvatar || !conversationId) return;
  const val = avatarDataUrl || "";
  if (syncedAndroidAvatars.get(conversationId) === val) return;
  syncedAndroidAvatars.set(conversationId, val);
  try {
    bridge.syncConversationAvatar(conversationId, val);
  } catch {
    syncedAndroidAvatars.delete(conversationId);
  }
}

function getAndroidCryptoNotifBridge(): AndroidCryptoNotifBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { NexusAndroidAuth?: AndroidCryptoNotifBridge };
  return win.NexusAndroidAuth ?? null;
}

function maybeSyncConversationKeyToAndroid(
  conversationId: string,
  myPrivateKey: CryptoKey,
  peerPublicJwk: IdentityPublicKeyJwk,
  myKeySig: string
): void {
  const bridge = getAndroidCryptoNotifBridge();
  if (!bridge?.syncConversationKey) return;
  const sig = `${conversationId}|${myKeySig}|${peerPublicJwk.x}:${peerPublicJwk.y}`;
  if (syncedAndroidNotifKeys.has(sig)) return;
  syncedAndroidNotifKeys.add(sig);
  const startEpoch = dmCacheEpoch;
  void deriveConversationSharedKeyBytes(myPrivateKey, peerPublicJwk, conversationId)
    .then((raw) => {
      try {
        if (startEpoch !== dmCacheEpoch) return;
        bridge.syncConversationKey?.(conversationId, bytesToBase64(raw));
      } finally {
        raw.fill(0);
      }
    })
    .catch(() => {
      if (startEpoch === dmCacheEpoch) syncedAndroidNotifKeys.delete(sig);
    });
}

function mergeAndroidDeliveredNotifIds(myUid: string, state: StoredNotifState): boolean {
  try {
    const arr = consumeBufferedAndroidDeliveredDmEntries(myUid);
    if (!Array.isArray(arr) || arr.length === 0) return false;
    let dirty = false;
    for (const item of arr) {
      if (item?.cat === "group_message") continue;
      const k = typeof item?.k === "string" ? item.k : "";
      const c = typeof item?.c === "string" ? item.c : "";
      const t = typeof item?.t === "number" && item.t > 0 ? item.t : 0;
      const isReqEvent =
        k.startsWith("req-in:") || k.startsWith("req-acc:") || k.startsWith("req-dec:");
      if (isReqEvent) {
        const prevT = state.lastNotifiedAtByConv[k] ?? 0;
        if (t > prevT) {
          state.lastNotifiedAtByConv[k] = t;
          dirty = true;
        }
        if (markNotifiedId(state, k)) dirty = true;
        continue;
      }
      if (k) {
        if (markNotifiedId(state, k)) dirty = true;
      }
      if (c && t > 0) {
        const prev = state.lastNotifiedAtByConv[c] ?? 0;
        if (t > prev) {
          state.lastNotifiedAtByConv[c] = t;
          dirty = true;
        }
      }
    }
    return dirty;
  } catch {
    return false;
  }
}

export function clearDmRuntimeCaches(uid?: string): void {
  dmCacheEpoch += 1;
  peerProfileCache.clear();
  safetyFpCache.clear();
  lastDeliveredWritten.clear();
  lastDeliveredMsgAt.clear();
  lastDeliveredSentAt.clear();
  syncedAndroidNotifKeys.clear();
  syncedAndroidAvatars.clear();
  syncedAndroidChannels.clear();
  healedPreviewKeys.clear();
  lastTypingWrite.clear();
  for (const timer of pendingTypingTimers.values()) {
    window.clearTimeout(timer);
  }
  pendingTypingTimers.clear();
  for (const timer of idleTypingTimers.values()) {
    window.clearTimeout(timer);
  }
  idleTypingTimers.clear();
  for (const state of presenceStates.values()) {
    if (state.offlineTimer !== null) {
      window.clearTimeout(state.offlineTimer);
      state.offlineTimer = null;
    }
  }
  presenceStates.clear();
  reactionQueues.clear();
  reactionStateCache.clear();
  for (const timer of pendingDeliveredTimers.values()) {
    window.clearTimeout(timer);
  }
  pendingDeliveredTimers.clear();
  clearDmReceiptKeys(uid);
}
function clearDmReceiptKeys(uid?: string): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (uid) {
        if (
          k === `nexus_receipts_v1:${uid}` ||
          k === `nexus_receipts_v2:${uid}` ||
          k.startsWith(`nexus_receipts_v1:${uid}:`) ||
          k.startsWith(`nexus_receipts_v2:${uid}:`)
        ) {
          localStorage.removeItem(k);
        }
      } else if (k.startsWith("nexus_receipts_v1:") || k.startsWith("nexus_receipts_v2:")) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // ignore storage errors
  }
}

registerLogoutHook(async (uid) => {
  clearDmRuntimeCaches(uid);
});

function cancelPendingDeliveryAck(myUid: string, conversationId: string): void {
  const key = `${myUid}:${conversationId}`;
  const timer = pendingDeliveredTimers.get(key);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pendingDeliveredTimers.delete(key);
  }
}

const TOFU_PINS_KEY_PREFIX = "nexus_tofu_pins_v1:";
const MAX_DELIVERY_CLOCK_SKEW_MS = 60_000;

interface TofuPinEntry {
  fp: string;
  x: string;
  y: string;
  pinnedAt: number;
}

function readTofuPins(myUid: string): Record<string, TofuPinEntry> {
  try {
    const raw = localStorage.getItem(`${TOFU_PINS_KEY_PREFIX}${myUid}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, TofuPinEntry>) : {};
  } catch {
    return {};
  }
}

function writeTofuPins(myUid: string, pins: Record<string, TofuPinEntry>): void {
  try {
    localStorage.setItem(`${TOFU_PINS_KEY_PREFIX}${myUid}`, JSON.stringify(pins));
  } catch {
    // ignore storage errors
  }
}

async function fingerprintPeerPublicKey(pubKey: IdentityPublicKeyJwk): Promise<string> {
  const raw = new TextEncoder().encode(`nexus-tofu-v1:${pubKey.kty}:${pubKey.crv}:${pubKey.x}:${pubKey.y}`);
  const digest = await crypto.subtle.digest("SHA-256", raw);
  const bytes = new Uint8Array(digest).subarray(0, 12);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0").toUpperCase();
  }
  return hex.match(/.{1,4}/g)?.join(" ") ?? hex;
}

export async function checkOrPinPeerKey(
  myUid: string,
  peerUid: string,
  peerPubKey: IdentityPublicKeyJwk
): Promise<{ status: "trusted" | "pinned" | "changed"; fingerprint: string; previousFingerprint?: string }> {
  const fingerprint = await fingerprintPeerPublicKey(peerPubKey);
  if (!myUid || !peerUid) return { status: "trusted", fingerprint };
  const pins = readTofuPins(myUid);
  const existing = pins[peerUid];
  if (!existing) {
    pins[peerUid] = { fp: fingerprint, x: peerPubKey.x, y: peerPubKey.y, pinnedAt: Date.now() };
    writeTofuPins(myUid, pins);
    return { status: "pinned", fingerprint };
  }
  if (existing.x === peerPubKey.x && existing.y === peerPubKey.y) {
    return { status: "trusted", fingerprint: existing.fp || fingerprint };
  }
  return {
    status: "changed",
    fingerprint,
    previousFingerprint: existing.fp,
  };
}

export async function trustPeerNewKey(
  myUid: string,
  peerUid: string,
  peerPubKey: IdentityPublicKeyJwk,
  vaultKey?: CryptoKey
): Promise<string> {
  const fingerprint = await fingerprintPeerPublicKey(peerPubKey);
  const pins = readTofuPins(myUid);
  pins[peerUid] = { fp: fingerprint, x: peerPubKey.x, y: peerPubKey.y, pinnedAt: Date.now() };
  writeTofuPins(myUid, pins);
  if (vaultKey) {
    const convId = getConversationId(myUid, peerUid);
    void resolveConversationCrypto(myUid, vaultKey, convId, peerUid, peerPubKey, false).catch(
      () => undefined
    );
  }
  return fingerprint;
}

export async function markConversationDelivered(
  myUid: string,
  conversationId: string,
  msgCreatedAtMs: number
): Promise<void> {
  if (!myUid || !conversationId) return;
  const wallNow = Math.floor(Date.now());
  const safeMsgMs =
    Number.isFinite(msgCreatedAtMs) && msgCreatedAtMs > 0
      ? Math.floor(msgCreatedAtMs)
      : wallNow;
  const key = `${myUid}:${conversationId}`;
  // Track unclamped msgCreatedAtMs locally so a peer's future-skewed clock can never loop writes.
  if ((lastDeliveredMsgAt.get(key) ?? 0) >= safeMsgMs) return;
  const safeDeliveredMs = Math.max(wallNow, Math.min(safeMsgMs, wallNow + MAX_DELIVERY_CLOCK_SKEW_MS));
  const prevMsgAt = lastDeliveredMsgAt.get(key);
  const prevWritten = lastDeliveredWritten.get(key);
  lastDeliveredMsgAt.set(key, safeMsgMs);
  lastDeliveredWritten.set(key, safeDeliveredMs);
  try {
    await updateDoc(doc(db, "conversations", conversationId), {
      [`lastDeliveredAt.${myUid}`]: safeDeliveredMs,
      updatedAt: serverTimestamp(),
    });
  } catch {
    if (prevMsgAt === undefined) lastDeliveredMsgAt.delete(key);
    else lastDeliveredMsgAt.set(key, prevMsgAt);
    if (prevWritten === undefined) lastDeliveredWritten.delete(key);
    else lastDeliveredWritten.set(key, prevWritten);
  }
}

function scheduleDeliveryAck(myUid: string, conversationId: string, msgCreatedAtMs: number): void {
  if (!myUid || !conversationId || !Number.isFinite(msgCreatedAtMs) || msgCreatedAtMs <= 0) return;
  const safeMsgMs = Math.floor(msgCreatedAtMs);
  const key = `${myUid}:${conversationId}`;
  if ((lastDeliveredMsgAt.get(key) ?? 0) >= safeMsgMs) return;
  const now = Date.now();
  const prevSentAt = lastDeliveredSentAt.get(key) ?? 0;
  // Leading-edge immediate ack (0ms) for instant double grey ticks; coalesce rapid bursts only.
  if (now - prevSentAt >= DELIVERY_ACK_COOLDOWN_MS && !pendingDeliveredTimers.has(key)) {
    lastDeliveredSentAt.set(key, now);
    void markConversationDelivered(myUid, conversationId, safeMsgMs);
    return;
  }
  cancelPendingDeliveryAck(myUid, conversationId);
  const wait = Math.max(40, DELIVERY_ACK_COOLDOWN_MS - (now - prevSentAt));
  const timer = window.setTimeout(() => {
    pendingDeliveredTimers.delete(key);
    lastDeliveredSentAt.set(key, Date.now());
    void markConversationDelivered(myUid, conversationId, safeMsgMs);
  }, wait);
  pendingDeliveredTimers.set(key, timer);
}

function formatShortTime(epochMs: number): string {
  const date = new Date(epochMs);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function toEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (value && typeof value === "object" && "toMillis" in value) {
    const candidate = value as { toMillis?: unknown };
    if (typeof candidate.toMillis === "function") {
      const ms = (candidate as { toMillis: () => number }).toMillis();
      if (typeof ms === "number" && Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

const AVATAR_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;

function parseAvatarDataUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length < 32 || value.length > 80_000) return null;
  return AVATAR_DATA_URL_RE.test(value) ? value : null;
}

function parsePublicProfile(uid: string, raw: Record<string, unknown> | undefined): PublicProfile | null {
  if (!raw) return null;
  if (raw.deleted === true) {
    return {
      uid: typeof raw.uid === "string" && raw.uid ? raw.uid : uid,
      username: "Deleted user",
      usernameLower: "deleted_user",
      identityPubKey: isValidIdentityPublicKeyJwk(raw.identityPubKey) ? raw.identityPubKey : null,
      avatarDataUrl: null,
      allowNonFriendMessages: false,
      deleted: true,
      updatedAt: toEpochMs(raw.updatedAt) ?? undefined,
    };
  }
  const username = typeof raw.username === "string" ? raw.username : "";
  const usernameLower =
    typeof raw.usernameLower === "string" ? raw.usernameLower : username.toLowerCase();
  if (!USERNAME_RE.test(username) || !USERNAME_LOWER_RE.test(usernameLower)) {
    return null;
  }
  return {
    uid: typeof raw.uid === "string" && raw.uid ? raw.uid : uid,
    username,
    usernameLower,
    identityPubKey: isValidIdentityPublicKeyJwk(raw.identityPubKey) ? raw.identityPubKey : null,
    avatarDataUrl: parseAvatarDataUrl(raw.avatarDataUrl),
    allowNonFriendMessages: raw.allowNonFriendMessages === true,
    updatedAt: toEpochMs(raw.updatedAt) ?? undefined,
  };
}

/**
 * Publishes or clears the caller's cropped circular profile picture in `public_profiles/{uid}`
 * so friends see it across Desktop & Android (strictly bounded WebP/JPEG/PNG data URL).
 */
export async function updateMyAvatar(
  uid: string,
  username: string,
  usernameLower: string,
  avatarDataUrl: string | null
): Promise<void> {
  const trimmedUsername = username.trim();
  const normalizedLower = usernameLower.trim().toLowerCase();
  if (!uid || !USERNAME_RE.test(trimmedUsername) || normalizedLower !== trimmedUsername.toLowerCase()) {
    throw new Error("Invalid username metadata.");
  }
  if (avatarDataUrl !== null && !parseAvatarDataUrl(avatarDataUrl)) {
    throw new Error("Invalid avatar image data.");
  }
  await setDoc(
    doc(db, "public_profiles", uid),
    {
      uid,
      username: trimmedUsername,
      usernameLower: normalizedLower,
      avatarDataUrl,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

export async function updateMyNonFriendSetting(
  uid: string,
  username: string,
  usernameLower: string,
  allowNonFriendMessages: boolean
): Promise<void> {
  const trimmedUsername = username.trim();
  const normalizedLower = usernameLower.trim().toLowerCase();
  if (!uid || !USERNAME_RE.test(trimmedUsername) || normalizedLower !== trimmedUsername.toLowerCase()) {
    throw new Error("Invalid username metadata.");
  }
  await setDoc(
    doc(db, "public_profiles", uid),
    {
      uid,
      username: trimmedUsername,
      usernameLower: normalizedLower,
      allowNonFriendMessages: Boolean(allowNonFriendMessages),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

export function subscribeMyPublicPrivacy(
  uid: string,
  onPrivacy: (allowNonFriendMessages: boolean) => void
): Unsubscribe {
  if (!uid) return () => undefined;
  return onSnapshot(
    doc(db, "public_profiles", uid),
    (snap) => {
      if (snap.metadata.hasPendingWrites) return;
      onPrivacy(snap.exists() ? snap.data()?.allowNonFriendMessages === true : false);
    },
    () => undefined
  );
}

export function subscribeMyPublicAvatar(
  uid: string,
  onAvatar: (avatarDataUrl: string | null) => void
): Unsubscribe {
  if (!uid) return () => undefined;
  return onSnapshot(
    doc(db, "public_profiles", uid),
    (snap) => {
      onAvatar(snap.exists() ? parseAvatarDataUrl(snap.data()?.avatarDataUrl) : null);
    },
    () => undefined
  );
}

function parseDmStatus(value: unknown): DmRequestStatus {
  if (value === "accepted" || value === "declined" || value === "blocked") return value;
  return "pending";
}

function getPeerUidFromParticipants(myUid: string, participants: unknown): string | null {
  if (!Array.isArray(participants) || participants.length !== 2) return null;
  const [a, b] = participants;
  if (typeof a !== "string" || typeof b !== "string") return null;
  if (a === myUid && b !== myUid) return b;
  if (b === myUid && a !== myUid) return a;
  return null;
}

function truncateCodePoints(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const points = Array.from(clean);
  if (points.length <= limit) return clean;
  return `${points.slice(0, limit - 1).join("")}…`;
}

function sanitizeReplyTo(replyTo?: ReplyRef): ReplyRef | undefined {
  if (!replyTo || !replyTo.id) return undefined;
  const authorUid =
    typeof replyTo.authorUid === "string" && replyTo.authorUid.trim()
      ? replyTo.authorUid.trim().slice(0, 128)
      : undefined;
  return {
    id: String(replyTo.id).slice(0, 128),
    snippet: truncateCodePoints(String(replyTo.snippet ?? ""), 160),
    ...(authorUid ? { authorUid } : {}),
  };
}

function describeAttachmentsPreview(attachments?: AttachmentMeta[]): string {
  return describeAttachmentListPreview(attachments);
}

function dmMediaCacheKey(conversationId: string, mediaId: string): string {
  return `dm_${conversationId}_${mediaId}`;
}

export async function uploadEncryptedDmMedia(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  peerUid: string,
  file: File,
  onProgress?: (pct: number) => void,
  extras?: { spoiler?: boolean; alt?: string }
): Promise<AttachmentMeta> {
  if (file.size <= 0) {
    throw new Error(`"${file.name}" is empty.`);
  }
  if (file.size > MAX_MEDIA_FILE_BYTES) {
    throw new Error(`"${file.name}" exceeds the 10 MB synced file limit.`);
  }

  const cryptoCtx = await resolveConversationCrypto(
    myUid,
    vaultKey,
    conversationId,
    peerUid,
    undefined,
    false,
    true
  );
  if (!cryptoCtx.sharedKey) {
    throw new Error("Peer encryption key is unavailable; cannot encrypt attachment.");
  }

  const { kind, language, mimeType } = classifyAttachment(file);
  const mediaId = `${Date.now()}-${crypto.randomUUID().slice(0, 12)}`;
  const rawBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  const chunkCount = Math.max(1, Math.ceil(rawBytes.byteLength / MEDIA_CHUNK_BYTES));

  const metaRef = doc(db, "conversations", conversationId, "media", mediaId);
  await setDoc(metaRef, {
    uploaderUid: myUid,
    chunkCount,
    byteSize: rawBytes.byteLength,
    complete: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  try {
    for (let i = 0; i < chunkCount; i += 1) {
      const start = i * MEDIA_CHUNK_BYTES;
      const end = Math.min(rawBytes.byteLength, start + MEDIA_CHUNK_BYTES);
      const slice = rawBytes.subarray(start, end);
      const encrypted = await encryptBytes(cryptoCtx.sharedKey, slice);

      await setDoc(doc(db, "conversations", conversationId, "media", mediaId, "chunks", String(i)), {
        index: i,
        iv: encrypted.iv,
        ct: encrypted.ct,
        createdAt: serverTimestamp(),
      });

      if (onProgress) {
        onProgress(Math.round(((i + 1) / chunkCount) * 100));
      }
    }

    await updateDoc(metaRef, {
      complete: true,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    void deleteEncryptedDmMedia(myUid, conversationId, mediaId).catch(() => undefined);
    throw err;
  }

  await cacheEncryptedMediaBlob(myUid, dmMediaCacheKey(conversationId, mediaId), vaultKey, rawBytes);

  return {
    id: mediaId,
    name: file.name,
    mimeType,
    size: rawBytes.byteLength,
    kind,
    chunkCount,
    ...(language ? { language } : {}),
    ...(extras?.spoiler ? { spoiler: true } : {}),
    ...(extras?.alt?.trim() ? { alt: extras.alt.trim().slice(0, 300) } : {}),
  };
}

export async function downloadEncryptedDmMedia(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  peerUid: string,
  meta: AttachmentMeta,
  onProgress?: (bytesDone: number, totalBytes: number) => void
): Promise<Blob> {
  const mime = getEffectiveAttachmentMime(meta);
  const cacheKey = dmMediaCacheKey(conversationId, meta.id);
  const cached = await readCachedMediaBlob(myUid, cacheKey, vaultKey);
  if (cached) {
    onProgress?.(cached.byteLength, cached.byteLength || meta.size);
    return new Blob([cached], { type: mime });
  }

  const cryptoCtx = await resolveConversationCrypto(myUid, vaultKey, conversationId, peerUid);
  if (!cryptoCtx.sharedKey) {
    throw new Error("Peer encryption key is unavailable; cannot decrypt attachment.");
  }

  const chunksSnap = await getDocs(
    query(
      collection(db, "conversations", conversationId, "media", meta.id, "chunks"),
      orderBy("index", "asc")
    )
  );
  if (chunksSnap.empty) {
    throw new Error("This attachment is still uploading or unavailable.");
  }
  if (meta.chunkCount > 0 && chunksSnap.size < meta.chunkCount) {
    throw new Error("This attachment is incomplete or still uploading.");
  }

  const decryptedParts: Uint8Array[] = [];
  let totalLength = 0;
  for (let i = 0; i < chunksSnap.docs.length; i += 1) {
    const chunkDoc = chunksSnap.docs[i];
    const data = chunkDoc.data();
    if (chunkDoc.id !== String(i) || data.index !== i) {
      throw new Error("This attachment appears corrupted and could not be opened.");
    }
    const iv = typeof data.iv === "string" ? data.iv : "";
    const ct = typeof data.ct === "string" ? data.ct : "";
    if (!iv || !ct) {
      throw new Error("This attachment appears corrupted and could not be opened.");
    }
    const plain = new Uint8Array(await decryptBytes(cryptoCtx.sharedKey, iv, ct));
    decryptedParts.push(plain);
    totalLength += plain.byteLength;
    onProgress?.(totalLength, Math.max(meta.size, totalLength));
  }
  if (meta.size > 0 && totalLength !== meta.size) {
    throw new Error("This attachment appears corrupted and could not be opened.");
  }

  const combined = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const part of decryptedParts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }

  await cacheEncryptedMediaBlob(myUid, cacheKey, vaultKey, combined);
  return new Blob([combined], { type: mime });
}

export async function deleteEncryptedDmMedia(
  myUid: string,
  conversationId: string,
  mediaId: string
): Promise<void> {
  await deleteCachedMediaBlob(myUid, dmMediaCacheKey(conversationId, mediaId));
  const chunksSnap = await getDocs(
    collection(db, "conversations", conversationId, "media", mediaId, "chunks")
  );
  if (!chunksSnap.empty) {
    const batch = writeBatch(db);
    for (const chunkDoc of chunksSnap.docs) {
      batch.delete(chunkDoc.ref);
    }
    await batch.commit();
  }
  await deleteDoc(doc(db, "conversations", conversationId, "media", mediaId));
}

/* ================= Public Identity & Exact User Lookup ================= */

/**
 * Publishes ONLY non-PII discovery fields and the user's ECDH P-256 public key JWK
 * to `public_profiles/{uid}`. Never writes emails or auth providers.
 */
export async function publishIdentityPublicKey(
  uid: string,
  username: string,
  usernameLower: string,
  publicJwk: IdentityPublicKeyJwk
): Promise<void> {
  const trimmedUsername = username.trim();
  const normalizedLower = usernameLower.trim().toLowerCase();
  if (!uid || !USERNAME_RE.test(trimmedUsername) || normalizedLower !== trimmedUsername.toLowerCase()) {
    throw new Error("Invalid username metadata for public profile.");
  }
  if (!isValidIdentityPublicKeyJwk(publicJwk)) {
    throw new Error("Could not verify encryption key.");
  }

  await setDoc(
    doc(db, "public_profiles", uid),
    {
      uid,
      username: trimmedUsername,
      usernameLower: normalizedLower,
      identityPubKey: publicJwk,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

export async function getPublicProfile(uid: string): Promise<PublicProfile | null> {
  const trimmed = uid.trim();
  if (!trimmed) return null;
  const snap = await getDoc(doc(db, "public_profiles", trimmed));
  if (!snap.exists()) return null;
  const parsed = parsePublicProfile(trimmed, snap.data());
  if (parsed) {
    peerProfileCache.set(parsed.uid, parsed);
  }
  return parsed;
}

/**
 * Exact privacy-safe lookup by username via `usernames/{lower}` -> `public_profiles/{uid}`.
 * Falls back to authenticated `GET /api/users/lookup` if `public_profiles` is not synced yet.
 * Never lists users and never returns email addresses.
 */
export async function lookupUserByUsername(rawUsername: string): Promise<PublicProfile | null> {
  const normalized = rawUsername.trim().replace(/^@+/, "").toLowerCase();
  if (!USERNAME_LOWER_RE.test(normalized)) {
    return null;
  }

  try {
    const indexSnap = await getDoc(doc(db, "usernames", normalized));
    if (indexSnap.exists()) {
      const targetUid = indexSnap.data()?.uid;
      if (typeof targetUid === "string" && targetUid) {
        const profile = await getPublicProfile(targetUid);
        if (profile) return profile;
      }
    }
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn("[NexusDM] Direct username lookup failed; falling back to API:", err);
    }
  }

  // Optional authenticated backend fallback (handles legacy accounts & filters pending deletion)
  const currentUser = auth.currentUser;
  if (!currentUser || !AUTH_API_URL) return null;
  try {
    const token = await currentUser.getIdToken();
    const resp = await fetch(
      `${AUTH_API_URL}/api/users/lookup?username=${encodeURIComponent(normalized)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) return null;
    const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data) return null;
    const userObj = (
      data.user && typeof data.user === "object" ? data.user : data
    ) as Record<string, unknown>;
    if (typeof userObj.uid !== "string" || !userObj.uid) return null;
    return parsePublicProfile(userObj.uid, userObj);
  } catch {
    return null;
  }
}

async function resolveConversationCrypto(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  peerUid: string,
  peerPubKeyOverride?: IdentityPublicKeyJwk | null,
  skipAndroidKeySync = false,
  requireTrustedKey = false
): Promise<{
  sharedKey: CryptoKey | null;
  myPublicJwk: IdentityPublicKeyJwk;
  peerPublicJwk: IdentityPublicKeyJwk | null;
  safetyFingerprint: string | null;
}> {
  const { pair, publicJwk: myPublicJwk } = await ensureVaultIdentityKeyPair(myUid, vaultKey);
  let peerPublicJwk: IdentityPublicKeyJwk | null =
    peerPubKeyOverride && isValidIdentityPublicKeyJwk(peerPubKeyOverride)
      ? peerPubKeyOverride
      : null;

  if (!peerPublicJwk) {
    const cachedProfile = peerProfileCache.get(peerUid);
    if (cachedProfile?.identityPubKey) {
      peerPublicJwk = cachedProfile.identityPubKey;
    } else {
      const profile = await getPublicProfile(peerUid);
      peerPublicJwk = profile?.identityPubKey ?? null;
    }
  }

  if (!peerPublicJwk) {
    return {
      sharedKey: null,
      myPublicJwk,
      peerPublicJwk: null,
      safetyFingerprint: null,
    };
  }

  const myKeySig = `${myPublicJwk.x}:${myPublicJwk.y}`;
  const fpCacheKey = `${myKeySig}|${peerPublicJwk.x}:${peerPublicJwk.y}`;
  const cachedFp = safetyFpCache.get(fpCacheKey);
  const sharedKeyPromise = deriveConversationSharedKey(
    pair.privateKey,
    peerPublicJwk,
    conversationId,
    myKeySig
  );
  let sharedKey: CryptoKey;
  let safetyFingerprint: string;
  if (cachedFp) {
    sharedKey = await sharedKeyPromise;
    safetyFingerprint = cachedFp;
  } else {
    [sharedKey, safetyFingerprint] = await Promise.all([
      sharedKeyPromise,
      computeSafetyFingerprint(myPublicJwk, peerPublicJwk),
    ]);
    safetyFpCache.set(fpCacheKey, safetyFingerprint);
  }

  if (!skipAndroidKeySync || requireTrustedKey) {
    // Enforce TOFU check inside resolveConversationCrypto so NO caller can push an unverified
    // changed key to Android or encrypt outbound messages/media to a changed peer key.
    const tofu = await checkOrPinPeerKey(myUid, peerUid, peerPublicJwk);
    if (tofu.status === "changed") {
      if (requireTrustedKey) {
        throw new Error(
          "This user's encryption key changed. Verify their safety number before sending."
        );
      }
    } else if (!skipAndroidKeySync) {
      maybeSyncConversationKeyToAndroid(conversationId, pair.privateKey, peerPublicJwk, myKeySig);
    }
  }

  return { sharedKey, myPublicJwk, peerPublicJwk, safetyFingerprint };
}

export async function getSafetyFingerprintForPeer(
  uid: string,
  vaultKey: CryptoKey,
  peerUid: string
): Promise<string | null> {
  const convId = getConversationId(uid, peerUid);
  const resolved = await resolveConversationCrypto(uid, vaultKey, convId, peerUid);
  return resolved.safetyFingerprint;
}

/* ================= Presence ================= */

interface PresenceState {
  lastSentOnline: boolean | null;
  lastSentAt: number;
  writeSeq: number;
  offlineTimer: number | null;
}

const presenceStates = new Map<string, PresenceState>();

export function startPresenceHeartbeat(uid: string): () => void {
  if (!uid) return () => undefined;
  const ref = doc(db, "presence", uid);
  const mountedAt = Date.now();
  let stopped = false;

  let state = presenceStates.get(uid);
  if (!state) {
    state = { lastSentOnline: null, lastSentAt: 0, writeSeq: 0, offlineTimer: null };
    presenceStates.set(uid, state);
  }
  if (state.offlineTimer !== null) {
    window.clearTimeout(state.offlineTimer);
    state.offlineTimer = null;
  }

  const writePresence = (online: boolean) => {
    if (online && (stopped || isPrivacyLoggingOut() || auth.currentUser?.uid !== uid)) return;
    const shareLastSeen = getPrivacyPrefs().shareLastSeen;
    if (online && !shareLastSeen) {
      online = false;
    }
    const now = Date.now();
    // When Last Seen sharing is disabled, write offline once without periodically advancing lastSeenAt.
    if (!shareLastSeen && state!.lastSentOnline === false) {
      return;
    }
    if (state!.lastSentOnline === online && now - state!.lastSentAt < PRESENCE_HEARTBEAT_MS) {
      return;
    }
    const seq = (state!.writeSeq += 1);
    state!.lastSentOnline = online;
    state!.lastSentAt = now;
    void setDoc(ref, {
      uid,
      online,
      lastSeenAt: serverTimestamp(),
    }).catch(() => {
      if (state!.writeSeq === seq) {
        state!.lastSentOnline = null;
        state!.lastSentAt = 0;
      }
    });
  };

  writePresence(typeof document === "undefined" || document.visibilityState === "visible");

  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") {
      writePresence(true);
    }
  }, PRESENCE_HEARTBEAT_MS);

  let hideTimer: number | null = null;
  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      writePresence(true);
    } else {
      // Short debounce avoids online/offline write churn during brief photo-picker or dialog switches.
      if (hideTimer === null) {
        hideTimer = window.setTimeout(() => {
          hideTimer = null;
          if (document.visibilityState !== "visible") {
            writePresence(false);
          }
        }, 1_500);
      }
    }
  };
  const handleFocus = () => {
    if (document.visibilityState === "visible") {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      writePresence(true);
    }
  };
  const handleOffline = () => {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (state!.offlineTimer !== null) {
      window.clearTimeout(state!.offlineTimer);
      state!.offlineTimer = null;
    }
    writePresence(false);
  };

  let unlistenTrayHide: (() => void) | null = null;
  let unlistenAppClose: (() => void) | null = null;
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (stopped) return;
        const u1 = await listen("nexus-window-hidden", () => handleOffline());
        const u2 = await listen("nexus-app-closing", () => handleOffline());
        if (stopped) {
          u1();
          u2();
        } else {
          unlistenTrayHide = u1;
          unlistenAppClose = u2;
        }
      })
      .catch(() => undefined);
  }

  const unsubPrivacy = subscribePrivacyPrefs(() => {
    if (stopped || isPrivacyLoggingOut() || auth.currentUser?.uid !== uid) return;
    const share = getPrivacyPrefs().shareLastSeen;
    const visible = typeof document === "undefined" || document.visibilityState === "visible";
    state!.lastSentOnline = null;
    state!.lastSentAt = 0;
    writePresence(share && visible);
  });

  document.addEventListener("visibilitychange", handleVisibility);
  window.addEventListener("focus", handleFocus);
  window.addEventListener("pagehide", handleOffline);
  window.addEventListener("beforeunload", handleOffline);
  window.addEventListener("nexus-app-pause", handleOffline);
  window.addEventListener("nexus-app-resume", handleFocus);

  return () => {
    stopped = true;
    unsubPrivacy();
    unlistenTrayHide?.();
    unlistenAppClose?.();
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", handleVisibility);
    window.removeEventListener("focus", handleFocus);
    window.removeEventListener("pagehide", handleOffline);
    window.removeEventListener("beforeunload", handleOffline);
    window.removeEventListener("nexus-app-pause", handleOffline);
    window.removeEventListener("nexus-app-resume", handleFocus);
    // Avoid spurious true -> false -> true spam from StrictMode or rapid remounts.
    if (Date.now() - mountedAt < PRESENCE_MIN_MOUNT_MS) {
      return;
    }
    if (state!.offlineTimer !== null) {
      window.clearTimeout(state!.offlineTimer);
    }
    state!.offlineTimer = window.setTimeout(() => {
      state!.offlineTimer = null;
      writePresence(false);
    }, PRESENCE_OFFLINE_DEBOUNCE_MS);
  };
}

export interface UserPresenceSnapshot {
  online: boolean;
  lastSeenAt: number | null;
}

export function subscribeUsersPresence(
  uids: string[],
  onChange: (presenceByUid: Record<string, UserPresenceSnapshot>) => void
): () => void {
  const unique = Array.from(new Set(uids.filter((u) => typeof u === "string" && u.trim())));
  if (unique.length === 0) {
    onChange({});
    return () => undefined;
  }
  let disposed = false;
  const map: Record<string, UserPresenceSnapshot> = {};
  const unsubs: Unsubscribe[] = [];
  const timers = new Map<string, number>();

  const emit = () => {
    if (!disposed) onChange({ ...map });
  };

  const scheduleExpiry = (uid: string, lastSeenAt: number | null, online: boolean) => {
    const existing = timers.get(uid);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      timers.delete(uid);
    }
    if (!online || lastSeenAt === null) return;
    const remaining = PRESENCE_STALE_MS - Math.max(0, Date.now() - lastSeenAt);
    if (remaining <= 0) {
      map[uid] = { online: false, lastSeenAt };
      return;
    }
    const timer = window.setTimeout(() => {
      timers.delete(uid);
      if (disposed) return;
      const cur = map[uid];
      if (cur && cur.online && cur.lastSeenAt !== null && Date.now() - cur.lastSeenAt >= PRESENCE_STALE_MS) {
        map[uid] = { online: false, lastSeenAt: cur.lastSeenAt };
        emit();
      }
    }, remaining + 100);
    timers.set(uid, timer);
  };

  for (const uid of unique) {
    const unsub = onSnapshot(
      doc(db, "presence", uid),
      (snap) => {
        if (disposed) return;
        if (snap.exists()) {
          const d = snap.data();
          const lastSeenAt = toEpochMs(d.lastSeenAt);
          const fresh = lastSeenAt !== null && Date.now() - lastSeenAt < PRESENCE_STALE_MS;
          const online = Boolean(d.online) && fresh;
          map[uid] = { online, lastSeenAt };
          scheduleExpiry(uid, lastSeenAt, online);
        } else {
          const prev = map[uid];
          const keep = snap.metadata.fromCache ? (prev?.lastSeenAt ?? null) : null;
          map[uid] = { online: false, lastSeenAt: keep };
          scheduleExpiry(uid, keep, false);
        }
        emit();
      },
      () => {
        if (disposed) return;
        const prev = map[uid];
        map[uid] = { online: false, lastSeenAt: prev?.lastSeenAt ?? null };
        scheduleExpiry(uid, prev?.lastSeenAt ?? null, false);
        emit();
      }
    );
    unsubs.push(unsub);
  }

  return () => {
    disposed = true;
    for (const u of unsubs) u();
    for (const t of timers.values()) window.clearTimeout(t);
    timers.clear();
  };
}

/* ================= Thread Lifecycle & Friend Requests ================= */

async function createConversationDoc(
  myUid: string,
  peerUid: string,
  initialStatus: "pending" | "accepted" = "pending"
): Promise<string> {
  const convId = getConversationId(myUid, peerUid);
  const convRef = doc(db, "conversations", convId);
  const participants = myUid < peerUid ? [myUid, peerUid] : [peerUid, myUid];
  await setDoc(convRef, {
    id: convId,
    participants,
    initiatorUid: myUid,
    recipientUid: peerUid,
    status: initialStatus,
    blockedBy: null,
    lastMessageAt: 0,
    lastMessageId: null,
    lastMessageSenderUid: null,
    lastMessagePreview: null,
    lastReadAt: { [myUid]: Date.now(), [peerUid]: 0 },
    lastDeliveredAt: { [myUid]: Date.now(), [peerUid]: 0 },
    unreadCounts: { [myUid]: 0, [peerUid]: 0 },
    typing: { [myUid]: 0, [peerUid]: 0 },
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return convId;
}

export async function getOrCreateConversation(
  myUid: string,
  peerUid: string,
  initialStatus: "pending" | "accepted" = "pending"
): Promise<string> {
  const convId = getConversationId(myUid, peerUid);
  const convRef = doc(db, "conversations", convId);
  const existing = await getDoc(convRef);
  if (existing.exists()) {
    return convId;
  }
  return createConversationDoc(myUid, peerUid, initialStatus);
}

export async function sendFriendRequest(
  myUid: string,
  vaultKey: CryptoKey,
  peerUsernameOrUid: { username?: string; uid?: string }
): Promise<{ conversationId: string; peer: PublicProfile }> {
  let stage = "lookup";
  try {
    let peer: PublicProfile | null = null;
    if (peerUsernameOrUid.username) {
      peer = await lookupUserByUsername(peerUsernameOrUid.username);
    } else if (peerUsernameOrUid.uid) {
      peer = await getPublicProfile(peerUsernameOrUid.uid);
    }
    if (!peer || peer.deleted === true) {
      throw new Error("No Nexus user found with that exact username.");
    }
    if (peer.uid === myUid) {
      throw new Error("You cannot send a friend request to yourself.");
    }

    stage = "identity";
    await ensureVaultIdentityKeyPair(myUid, vaultKey);

    stage = "check_conversation";
    const convId = getConversationId(myUid, peer.uid);
    const convRef = doc(db, "conversations", convId);
    const existing = await getDoc(convRef);
    if (existing.exists()) {
      const status = parseDmStatus(existing.data()?.status);
      if (status === "blocked") {
        throw new Error("This conversation is blocked.");
      }
      if (status === "declined") {
        stage = "reopen_conversation";
        await updateDoc(convRef, {
          status: "pending",
          initiatorUid: myUid,
          recipientUid: peer.uid,
          blockedBy: null,
          updatedAt: serverTimestamp(),
        });
        const reqTs = Date.now();
        notifyEvent({
          id: `req-sent:${convId}:${reqTs}`,
          category: "friend_request_sent",
          title: "Request Sent",
          body: `Friend request sent to @${peer.username}.`,
          conversationId: convId,
          actionTarget: convId,
          senderUid: myUid,
          senderUsername: peer.username,
          sentAtMs: reqTs,
          skipOsAlert: true,
        });
        triggerRemotePush({
          recipientUid: peer.uid,
          category: "friend_request_received",
          conversationId: convId,
          sentAtMs: reqTs,
        });
      }
      return { conversationId: convId, peer };
    }

    stage = "create_conversation";
    await createConversationDoc(myUid, peer.uid, "pending");
    const reqTs = Date.now();
    notifyEvent({
      id: `req-sent:${convId}:${reqTs}`,
      category: "friend_request_sent",
      title: "Request Sent",
      body: `Friend request sent to @${peer.username}.`,
      conversationId: convId,
      actionTarget: convId,
      senderUid: myUid,
      senderUsername: peer.username,
      sentAtMs: reqTs,
      skipOsAlert: true,
    });
    triggerRemotePush({
      recipientUid: peer.uid,
      category: "friend_request_received",
      conversationId: convId,
      sentAtMs: reqTs,
    });
    return { conversationId: convId, peer };
  } catch (err) {
    if (import.meta.env.DEV) {
      console.error(`[NexusDM] sendFriendRequest failed at stage=${stage}`, err);
    }
    if (err instanceof Error && /reading 'seconds'/.test(err.message)) {
      throw new Error(
        `Sync cache error (${stage}). Restart the app or clear local cache and try again.`
      );
    }
    throw new Error(formatFirestoreError(err, "Could not send friend request. Please try again."));
  }
}

export async function acceptRequest(myUid: string, conversationId: string): Promise<void> {
  if (!myUid || !conversationId) return;
  await updateDoc(doc(db, "conversations", conversationId), {
    status: "accepted",
    blockedBy: null,
    updatedAt: serverTimestamp(),
  });
  const peerUid = getPeerUidFromParticipants(myUid, conversationId.split("_"));
  if (peerUid) {
    triggerRemotePush({
      recipientUid: peerUid,
      category: "friend_request_accepted",
      conversationId,
      sentAtMs: Date.now(),
    });
  }
}

export async function declineRequest(myUid: string, conversationId: string): Promise<void> {
  if (!myUid || !conversationId) return;
  await updateDoc(doc(db, "conversations", conversationId), {
    status: "declined",
    updatedAt: serverTimestamp(),
  });
  // Intentional: JS suppresses OS alerts for `friend_request_declined` (in-app toast only),
  // so skip remote FCM push to keep Android and Desktop notification behavior aligned.
}

export async function removeFriend(myUid: string, conversationId: string): Promise<void> {
  if (!myUid || !conversationId) return;
  await updateDoc(doc(db, "conversations", conversationId), {
    status: "declined",
    updatedAt: serverTimestamp(),
  });
}

export async function blockUser(myUid: string, conversationId: string): Promise<void> {
  if (!myUid || !conversationId) return;
  await updateDoc(doc(db, "conversations", conversationId), {
    status: "blocked",
    blockedBy: myUid,
    updatedAt: serverTimestamp(),
  });
}

export async function unblockUser(myUid: string, conversationId: string): Promise<void> {
  if (!myUid || !conversationId) return;
  const convRef = doc(db, "conversations", conversationId);
  const snap = await getDoc(convRef);
  if (!snap.exists()) return;
  const data = snap.data();
  if (data.status !== "blocked") return;
  if (data.blockedBy !== myUid) {
    throw new Error("Only the user who blocked this conversation can unblock it.");
  }
  // Prior status is not persisted on conversations; transition to 'declined' so
  // unblocking a never-accepted request can never bypass recipient consent.
  await updateDoc(convRef, {
    status: "declined",
    blockedBy: null,
    updatedAt: serverTimestamp(),
  });
}

async function patchDmPrefs(
  myUid: string,
  conversationId: string,
  patch: Partial<DmPrefs> & { lastSeenAt?: number }
): Promise<void> {
  const ref = doc(db, "users", myUid, "dm_prefs", conversationId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists() ? snap.data() : {};
    const nextNick =
      "nickname" in patch
        ? patch.nickname
          ? patch.nickname.trim().slice(0, 32) || null
          : null
        : typeof prev.nickname === "string" && prev.nickname.trim()
          ? prev.nickname.trim().slice(0, 32)
          : null;
    const nextMuted =
      typeof patch.muted === "boolean" ? patch.muted : Boolean(prev.muted);
    const nextMutedUntilMs =
      "mutedUntilMs" in patch
        ? typeof patch.mutedUntilMs === "number" && patch.mutedUntilMs > 0
          ? Math.floor(patch.mutedUntilMs)
          : null
        : typeof prev.mutedUntilMs === "number" && prev.mutedUntilMs > 0
          ? prev.mutedUntilMs
          : null;
    const nextLastSeenAt =
      typeof patch.lastSeenAt === "number" && Number.isFinite(patch.lastSeenAt) && patch.lastSeenAt >= 0
        ? Math.floor(patch.lastSeenAt)
        : typeof prev.lastSeenAt === "number" && Number.isFinite(prev.lastSeenAt) && prev.lastSeenAt >= 0
          ? Math.floor(prev.lastSeenAt)
          : undefined;
    const payload: Record<string, unknown> = {
      muted: nextMuted,
      mutedUntilMs: nextMuted ? nextMutedUntilMs : null,
      pinned: typeof patch.pinned === "boolean" ? patch.pinned : Boolean(prev.pinned),
      hidden: typeof patch.hidden === "boolean" ? patch.hidden : Boolean(prev.hidden),
      updatedAt: serverTimestamp(),
      // Write null explicitly when clearing so merge/update never leaves a stale nickname behind.
      ...(nextNick !== null ? { nickname: nextNick } : { nickname: null }),
      ...(nextLastSeenAt !== undefined ? { lastSeenAt: nextLastSeenAt } : {}),
    };
    tx.set(ref, payload);
  });
}

/**
 * Sets or clears an owner-only custom nickname (for a friend conversationId or `"self"` for Me).
 * Syncs across Desktop & Android inside `users/{uid}/dm_prefs/*` — invisible to everyone else.
 */
export async function setConversationNickname(
  myUid: string,
  conversationIdOrSelf: string,
  nickname: string | null
): Promise<void> {
  const clean = nickname ? nickname.trim().slice(0, 32) : "";
  await patchDmPrefs(myUid, conversationIdOrSelf, { nickname: clean || null });
}

export async function setConversationMuted(
  myUid: string,
  conversationId: string,
  muted: boolean,
  mutedUntilMs: number | null = null
): Promise<void> {
  await patchDmPrefs(myUid, conversationId, {
    muted,
    mutedUntilMs: muted ? mutedUntilMs : null,
  });
}

export async function setConversationPinned(
  myUid: string,
  conversationId: string,
  pinned: boolean
): Promise<void> {
  await patchDmPrefs(myUid, conversationId, { pinned });
}

export function subscribeSelfDmPrefs(
  myUid: string,
  onUpdate: (prefs: { pinned: boolean }) => void
): Unsubscribe {
  return onSnapshot(
    doc(db, "users", myUid, "dm_prefs", "self"),
    (snap) => {
      if (!snap.exists()) {
        onUpdate({ pinned: false });
        return;
      }
      const d = snap.data();
      onUpdate({ pinned: Boolean(d.pinned) });
    },
    () => undefined
  );
}

/* ================= Realtime Subscriptions ================= */

interface StoredNotifState {
  initialized: boolean;
  lastNotifiedAtByConv: Record<string, number>;
  knownStatusByConv: Record<
    string,
    { status: DmRequestStatus; initiatorUid: string; recipientUid: string }
  >;
  notifiedIds: string[];
}

const NOTIF_STATE_KEY_PREFIX = "nexus_notif_state_v2:";
const MAX_STORED_NOTIFIED_IDS = 300;
const MAX_CATCHUP_MESSAGES_PER_CONV = 25;
const PRESENCE_STALE_MS = 75_000;
const LIFECYCLE_PUSH_NEG_SKEW_MS = 5_000;
const LIFECYCLE_PUSH_POS_SKEW_MS = 120_000;

function isLifecycleAlreadyPushed(pushedAt: number, eventTs: number): boolean {
  return (
    pushedAt > 0 &&
    pushedAt >= eventTs - LIFECYCLE_PUSH_NEG_SKEW_MS &&
    pushedAt <= eventTs + LIFECYCLE_PUSH_POS_SKEW_MS
  );
}

function readNotifState(myUid: string): StoredNotifState {
  const empty: StoredNotifState = {
    initialized: false,
    lastNotifiedAtByConv: {},
    knownStatusByConv: {},
    notifiedIds: [],
  };
  try {
    const raw = localStorage.getItem(`${NOTIF_STATE_KEY_PREFIX}${myUid}`);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<StoredNotifState>;
    return {
      initialized: Boolean(parsed.initialized),
      lastNotifiedAtByConv:
        parsed.lastNotifiedAtByConv && typeof parsed.lastNotifiedAtByConv === "object"
          ? parsed.lastNotifiedAtByConv
          : {},
      knownStatusByConv:
        parsed.knownStatusByConv && typeof parsed.knownStatusByConv === "object"
          ? parsed.knownStatusByConv
          : {},
      notifiedIds: Array.isArray(parsed.notifiedIds)
        ? parsed.notifiedIds.filter((s): s is string => typeof s === "string").slice(-MAX_STORED_NOTIFIED_IDS)
        : [],
    };
  } catch {
    return empty;
  }
}

function writeNotifState(myUid: string, state: StoredNotifState): void {
  try {
    const trimmed: StoredNotifState = {
      initialized: state.initialized,
      lastNotifiedAtByConv: state.lastNotifiedAtByConv,
      knownStatusByConv: state.knownStatusByConv,
      notifiedIds: state.notifiedIds.slice(-MAX_STORED_NOTIFIED_IDS),
    };
    localStorage.setItem(`${NOTIF_STATE_KEY_PREFIX}${myUid}`, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors
  }
}

function markNotifiedId(state: StoredNotifState, key: string): boolean {
  if (state.notifiedIds.includes(key)) return false;
  state.notifiedIds.push(key);
  if (state.notifiedIds.length > MAX_STORED_NOTIFIED_IDS) {
    state.notifiedIds.splice(0, state.notifiedIds.length - MAX_STORED_NOTIFIED_IDS);
  }
  return true;
}

export function subscribeConversations(
  myUid: string,
  vaultKey: CryptoKey,
  onUpdate: (convs: ConversationSummary[]) => void,
  onError: (msg: string) => void,
  onSelfNickname?: (nickname: string | null) => void
): Unsubscribe {
  const convQuery = query(
    collection(db, "conversations"),
    where("participants", "array-contains", myUid)
  );
  const prefsCol = collection(db, "users", myUid, "dm_prefs");

  const peerProfiles = new Map<string, PublicProfile | null>();
  const peerProfileUnsubs = new Map<string, Unsubscribe>();
  const peerPresence = new Map<string, { online: boolean; lastSeenAt: number | null }>();
  const peerPresenceTimers = new Map<string, number>();
  const peerPresenceUnsubs = new Map<string, Unsubscribe>();
  const prefsByConv = new Map<string, DmPrefs>();
  const previewCache = new Map<string, { sig: string; text: string | null }>();
  const fingerprintCache = new Map<string, { sig: string; fp: string }>();
  const catchupInFlight = new Set<string>();
  const catchupPending = new Map<
    string,
    {
      peerUid: string;
      sharedKey: CryptoKey;
      senderName: string;
      watermarkMs: number;
      fallbackMsgId: string;
      fallbackPreview: string | null;
      fallbackSentAtMs: number;
      mutedRemote: boolean;
    }
  >();
  const notifState = readNotifState(myUid);

  let latestDocs: Array<{ id: string; data: RawConversationDoc }> = [];
  let isInitialSnapshot = true;
  let disposed = false;
  let recomputeSeq = 0;
  let pendingAllowNotifications = false;

  const schedulePresenceExpiry = (peerUid: string, lastSeenAt: number | null, online: boolean) => {
    const existing = peerPresenceTimers.get(peerUid);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      peerPresenceTimers.delete(peerUid);
    }
    if (!online || lastSeenAt === null) return;
    const remaining = PRESENCE_STALE_MS - Math.max(0, Date.now() - lastSeenAt);
    if (remaining <= 0) {
      peerPresence.set(peerUid, { online: false, lastSeenAt });
      return;
    }
    const timer = window.setTimeout(() => {
      peerPresenceTimers.delete(peerUid);
      if (disposed) return;
      const cur = peerPresence.get(peerUid);
      if (cur && cur.online && cur.lastSeenAt !== null && Date.now() - cur.lastSeenAt >= PRESENCE_STALE_MS) {
        peerPresence.set(peerUid, { online: false, lastSeenAt: cur.lastSeenAt });
        void emitSummaries(false);
      }
    }, remaining + 100);
    peerPresenceTimers.set(peerUid, timer);
  };

  const ensurePeerName = async (uid: string, current: PublicProfile | null): Promise<string> => {
    if (current?.username) return current.username;
    const fetched = await getPublicProfile(uid).catch(() => null);
    if (fetched) {
      peerProfiles.set(uid, fetched);
      return fetched.username;
    }
    return "nexus_user";
  };

  const emitMissedMessagesForConv = async (
    convId: string,
    peerUid: string,
    sharedKey: CryptoKey,
    senderName: string,
    watermarkMs: number,
    fallbackMsgId: string,
    fallbackPreview: string | null,
    fallbackSentAtMs: number,
    mutedRemote: boolean
  ): Promise<void> => {
    if (disposed) return;
    if (catchupInFlight.has(convId)) {
      catchupPending.set(convId, {
        peerUid,
        sharedKey,
        senderName,
        watermarkMs,
        fallbackMsgId,
        fallbackPreview,
        fallbackSentAtMs,
        mutedRemote,
      });
      return;
    }
    catchupInFlight.add(convId);
    try {
      let currentWatermark = Math.max(watermarkMs, notifState.lastNotifiedAtByConv[convId] ?? 0);
      let deliveredAny = false;
      try {
        const missedQuery = query(
          collection(db, "conversations", convId, "messages"),
          where("clientUpdatedAt", ">", currentWatermark),
          orderBy("clientUpdatedAt", "asc"),
          limit(MAX_CATCHUP_MESSAGES_PER_CONV)
        );
        const missedSnap = await getDocs(missedQuery);
        if (disposed) return;
        if (!missedSnap.empty) {
          const decoded: Array<{ id: string; text: string; sentAtMs: number }> = [];
          for (const mDoc of missedSnap.docs) {
            const md = mDoc.data();
            if (md.authorUid === myUid) continue;
            const dedupeKey = `${convId}:${mDoc.id}`;
            if (notifState.notifiedIds.includes(dedupeKey)) continue;

            const fallbackDocCreatedMs = toEpochMs(md.createdAt) ?? fallbackSentAtMs;
            let text = "New encrypted message";
            let createdMs = fallbackDocCreatedMs;
            if (isEncryptedEnvelope({ v: md.v, alg: md.alg, iv: md.iv, ct: md.ct })) {
              try {
                const payload = await decryptJsonPayload<DecryptedDmPayload>(sharedKey, {
                  v: md.v,
                  alg: md.alg,
                  iv: md.iv,
                  ct: md.ct,
                });
                if (typeof payload.text === "string" && payload.text.trim()) {
                  text = payload.text;
                }
                const payloadCreatedMs = getMessageCreatedMs({
                  createdAtMs: payload.createdAtMs,
                  id: mDoc.id,
                });
                if (payloadCreatedMs !== null) {
                  createdMs = payloadCreatedMs;
                }
              } catch {
                // Keep generic encrypted text and doc createdAt fallback
              }
            }
            // Filter out edited old messages whose original creation time is <= watermark.
            if (createdMs <= currentWatermark) continue;
            decoded.push({ id: mDoc.id, text, sentAtMs: createdMs });
          }

          if (disposed) return;
          decoded.sort((a, b) => a.sentAtMs - b.sentAtMs);
          for (const item of decoded) {
            const dedupeKey = `${convId}:${item.id}`;
            if (!markNotifiedId(notifState, dedupeKey)) continue;
            notifState.lastNotifiedAtByConv[convId] = Math.max(
              notifState.lastNotifiedAtByConv[convId] ?? 0,
              item.sentAtMs
            );
            currentWatermark = Math.max(currentWatermark, item.sentAtMs);
            deliveredAny = true;
            notifyIncomingMessage({
              conversationId: convId,
              senderUid: peerUid,
              senderUsername: senderName,
              senderNickname: prefsByConv.get(convId)?.nickname ?? null,
              senderAvatarUrl: peerProfileCache.get(peerUid)?.avatarDataUrl ?? null,
              currentUid: myUid,
              previewText: item.text,
              sentAtMs: item.sentAtMs,
              isInitialSnapshot: false,
              isConversationMutedRemote: mutedRemote,
              messageId: item.id,
            });
          }
        }
      } catch {
        // Fall through to latest-message fallback
      }

      if (disposed) return;
      if (!deliveredAny && fallbackSentAtMs > currentWatermark) {
        const dedupeKey = `${convId}:${fallbackMsgId}`;
        if (markNotifiedId(notifState, dedupeKey)) {
          notifState.lastNotifiedAtByConv[convId] = Math.max(
            notifState.lastNotifiedAtByConv[convId] ?? 0,
            fallbackSentAtMs
          );
          notifyIncomingMessage({
            conversationId: convId,
            senderUid: peerUid,
            senderUsername: senderName,
            senderNickname: prefsByConv.get(convId)?.nickname ?? null,
            senderAvatarUrl: peerProfileCache.get(peerUid)?.avatarDataUrl ?? null,
            currentUid: myUid,
            previewText: fallbackPreview || "New encrypted message",
            sentAtMs: fallbackSentAtMs,
            isInitialSnapshot: false,
            isConversationMutedRemote: mutedRemote,
            messageId: fallbackMsgId,
          });
        }
      }

      writeNotifState(myUid, notifState);
    } finally {
      catchupInFlight.delete(convId);
      const next = catchupPending.get(convId);
      if (next && !disposed) {
        catchupPending.delete(convId);
        void emitMissedMessagesForConv(
          convId,
          next.peerUid,
          next.sharedKey,
          next.senderName,
          Math.max(next.watermarkMs, notifState.lastNotifiedAtByConv[convId] ?? 0),
          next.fallbackMsgId,
          next.fallbackPreview,
          next.fallbackSentAtMs,
          next.mutedRemote
        );
      }
    }
  };

  const ensurePeerWatchers = (peerUid: string) => {
    if (!peerProfileUnsubs.has(peerUid)) {
      const unsub = onSnapshot(
        doc(db, "public_profiles", peerUid),
        (snap) => {
          const parsed = snap.exists() ? parsePublicProfile(peerUid, snap.data()) : null;
          peerProfiles.set(peerUid, parsed);
          if (parsed) peerProfileCache.set(peerUid, parsed);
          void emitSummaries(false);
        },
        () => {
          // Preserve previously verified cached profile/key on transient Firestore errors.
          if (!peerProfileCache.has(peerUid)) {
            peerProfiles.set(peerUid, null);
          }
        }
      );
      peerProfileUnsubs.set(peerUid, unsub);
    }

    if (!peerPresenceUnsubs.has(peerUid)) {
      const unsub = onSnapshot(
        doc(db, "presence", peerUid),
        (snap) => {
          if (snap.exists()) {
            const d = snap.data();
            const lastSeenAt = toEpochMs(d.lastSeenAt);
            const fresh = lastSeenAt !== null && Date.now() - lastSeenAt < PRESENCE_STALE_MS;
            const online = Boolean(d.online) && fresh;
            peerPresence.set(peerUid, { online, lastSeenAt });
            schedulePresenceExpiry(peerUid, lastSeenAt, online);
          } else {
            const prev = peerPresence.get(peerUid);
            const keepLastSeen = snap.metadata.fromCache ? (prev?.lastSeenAt ?? null) : null;
            peerPresence.set(peerUid, { online: false, lastSeenAt: keepLastSeen });
            schedulePresenceExpiry(peerUid, keepLastSeen, false);
          }
          void emitSummaries(false);
        },
        () => {
          const prev = peerPresence.get(peerUid);
          peerPresence.set(peerUid, { online: false, lastSeenAt: prev?.lastSeenAt ?? null });
          schedulePresenceExpiry(peerUid, prev?.lastSeenAt ?? null, false);
        }
      );
      peerPresenceUnsubs.set(peerUid, unsub);
    }
  };

  const cleanupRemovedPeers = (activePeers: Set<string>) => {
    for (const [peerUid, unsub] of peerProfileUnsubs.entries()) {
      if (!activePeers.has(peerUid)) {
        unsub();
        peerProfileUnsubs.delete(peerUid);
        peerProfiles.delete(peerUid);
      }
    }
    for (const [peerUid, unsub] of peerPresenceUnsubs.entries()) {
      if (!activePeers.has(peerUid)) {
        unsub();
        peerPresenceUnsubs.delete(peerUid);
        peerPresence.delete(peerUid);
      }
    }
    for (const [peerUid, timer] of peerPresenceTimers.entries()) {
      if (!activePeers.has(peerUid)) {
        window.clearTimeout(timer);
        peerPresenceTimers.delete(peerUid);
      }
    }
  };

  const emitSummaries = async (allowNotifications: boolean) => {
    if (disposed) return;
    if (allowNotifications) {
      pendingAllowNotifications = true;
    }
    const effectiveAllowNotifications = pendingAllowNotifications;
    const seq = (recomputeSeq += 1);
    const activePeers = new Set<string>();
    const summaries: ConversationSummary[] = [];
    const notifCandidates: Array<{
      convId: string;
      peerUid: string;
      profile: PublicProfile | null;
      peerPubKey: IdentityPublicKeyJwk | null;
      status: DmRequestStatus;
      initiatorUid: string;
      recipientUid: string;
      eventTs: number;
      lastMessageAt: number;
      lastMessageId: string | null;
      lastMessageSenderUid: string | null;
      previewText: string | null;
      resolvedSharedKey: CryptoKey | null;
      muted: boolean;
    }> = [];

    const prepared = await Promise.all(
      latestDocs.map(async (entry) => {
        const d = entry.data;
        const peerUid = getPeerUidFromParticipants(myUid, d.participants);
        if (!peerUid) return null;
        activePeers.add(peerUid);
        ensurePeerWatchers(peerUid);

        const profile = peerProfiles.get(peerUid) ?? peerProfileCache.get(peerUid) ?? null;
        if (profile) {
          peerProfileCache.set(peerUid, profile);
          maybeSyncConversationAvatarToAndroid(entry.id, profile.avatarDataUrl ?? null);
        }
        const peerPubKey = profile?.identityPubKey ?? null;
        const status = parseDmStatus(d.status);
        const lastMessageAt = typeof d.lastMessageAt === "number" ? d.lastMessageAt : 0;
        const lastMessageId = typeof d.lastMessageId === "string" ? d.lastMessageId : null;
        const lastMessageSenderUid =
          typeof d.lastMessageSenderUid === "string" ? d.lastMessageSenderUid : null;
        const readMap = (d.lastReadAt && typeof d.lastReadAt === "object"
          ? d.lastReadAt
          : {}) as Record<string, unknown>;
        const deliveredMap = (d.lastDeliveredAt && typeof d.lastDeliveredAt === "object"
          ? d.lastDeliveredAt
          : {}) as Record<string, unknown>;
        const unreadMap = (d.unreadCounts && typeof d.unreadCounts === "object"
          ? d.unreadCounts
          : {}) as Record<string, unknown>;
        const typingMap = (d.typing && typeof d.typing === "object"
          ? d.typing
          : {}) as Record<string, unknown>;

        const peerTypingTs = typeof typingMap[peerUid] === "number" ? (typingMap[peerUid] as number) : 0;
        const prefs = prefsByConv.get(entry.id) ?? { muted: false, pinned: false, hidden: false };
        if (profile) {
          const chanName = prefs.nickname?.trim()
            ? prefs.nickname.trim()
            : profile.username
              ? `@${profile.username}`
              : "Direct Message";
          maybeSyncConversationChannelToAndroid(entry.id, chanName);
        }
        const presence = peerPresence.get(peerUid) ?? { online: false, lastSeenAt: null };
        const peerLastReadAt = typeof readMap[peerUid] === "number" ? (readMap[peerUid] as number) : 0;
        const myLastReadAt = typeof readMap[myUid] === "number" ? (readMap[myUid] as number) : 0;
        const peerLastDeliveredAt =
          typeof deliveredMap[peerUid] === "number" ? (deliveredMap[peerUid] as number) : 0;
        const myLastDeliveredAt =
          typeof deliveredMap[myUid] === "number" ? (deliveredMap[myUid] as number) : 0;

        let previewText: string | null = null;
        let lastMessageEncrypted = false;
        let safetyFingerprint: string | undefined;
        let resolvedSharedKey: CryptoKey | null = null;

        if (peerPubKey) {
          const keySig = `${peerPubKey.x}:${peerPubKey.y}`;
          const cachedFp = fingerprintCache.get(entry.id);
          const cachedPrev = isEncryptedEnvelope(d.lastMessagePreview)
            ? previewCache.get(entry.id)
            : undefined;
          const prevSig = isEncryptedEnvelope(d.lastMessagePreview)
            ? `${d.lastMessagePreview.iv}:${d.lastMessagePreview.ct}:${keySig}`
            : "";
          const needCrypto =
            !(cachedFp && cachedFp.sig === keySig) ||
            (isEncryptedEnvelope(d.lastMessagePreview) && (!cachedPrev || cachedPrev.sig !== prevSig));

          if (cachedFp && cachedFp.sig === keySig) {
            safetyFingerprint = cachedFp.fp;
          }
          if (isEncryptedEnvelope(d.lastMessagePreview)) {
            lastMessageEncrypted = true;
            if (cachedPrev && cachedPrev.sig === prevSig) {
              previewText = cachedPrev.text;
            }
          }

          if (needCrypto) {
            try {
              const tofu = await checkOrPinPeerKey(myUid, peerUid, peerPubKey);
              const cryptoRes = await resolveConversationCrypto(
                myUid,
                vaultKey,
                entry.id,
                peerUid,
                peerPubKey,
                tofu.status === "changed"
              );
              resolvedSharedKey = cryptoRes.sharedKey;
              if (cryptoRes.safetyFingerprint) {
                fingerprintCache.set(entry.id, { sig: keySig, fp: cryptoRes.safetyFingerprint });
                safetyFingerprint = cryptoRes.safetyFingerprint;
              }
              if (
                isEncryptedEnvelope(d.lastMessagePreview) &&
                cryptoRes.sharedKey &&
                (!cachedPrev || cachedPrev.sig !== prevSig)
              ) {
                try {
                  const payload = await decryptJsonPayload<DecryptedPreviewPayload>(
                    cryptoRes.sharedKey,
                    d.lastMessagePreview
                  );
                  previewText = typeof payload.text === "string" ? payload.text : null;
                  previewCache.set(entry.id, { sig: prevSig, text: previewText });
                } catch {
                  previewText = "Encrypted message";
                }
              }
            } catch {
              if (lastMessageEncrypted && !previewText) previewText = "Encrypted message";
            }
          }
        } else if (isEncryptedEnvelope(d.lastMessagePreview)) {
          lastMessageEncrypted = true;
          previewText = "Encrypted message";
        }

        const initiatorUid = typeof d.initiatorUid === "string" ? d.initiatorUid : "";
        const recipientUid = typeof d.recipientUid === "string" ? d.recipientUid : "";
        // Always derive lifecycle eventTs from updatedAt (never lastMessageAt) so
        // unblock + re-request/accept on threads with older messages dedupes properly.
        const eventTs = toEpochMs(d.updatedAt) ?? Date.now();

        return {
          notif: effectiveAllowNotifications
            ? {
                convId: entry.id,
                peerUid,
                profile,
                peerPubKey,
                status,
                initiatorUid,
                recipientUid,
                eventTs,
                lastMessageAt,
                lastMessageId,
                lastMessageSenderUid,
                previewText,
                resolvedSharedKey,
                muted: isEffectivelyMuted(prefs.muted, prefs.mutedUntilMs),
              }
            : null,
          summary: {
            id: entry.id,
            peerUid,
            peerProfile: profile,
            status,
            initiatorUid,
            recipientUid,
            blockedBy: typeof d.blockedBy === "string" ? d.blockedBy : null,
            lastMessageAt,
            lastMessageId,
            lastMessageSenderUid,
            lastMessagePreviewText: previewText,
            lastMessageEncrypted,
            unreadCount: typeof unreadMap[myUid] === "number" ? Math.max(0, unreadMap[myUid] as number) : 0,
            peerLastReadAt,
            myLastReadAt,
            peerLastDeliveredAt,
            myLastDeliveredAt,
            peerTyping:
              peerTypingTs > 0 &&
              peerTypingTs <= Date.now() + 300_000 &&
              Date.now() - peerTypingTs < TYPING_STALE_MS,
            muted: isEffectivelyMuted(prefs.muted, prefs.mutedUntilMs),
            mutedUntilMs: prefs.mutedUntilMs ?? null,
            pinned: prefs.pinned,
            hidden: prefs.hidden,
            nickname: prefs.nickname ?? null,
            peerOnline: presence.online,
            peerLastSeenAt: presence.lastSeenAt,
            peerHasKey: Boolean(peerPubKey),
            safetyFingerprint,
          } satisfies ConversationSummary,
        };
      })
    );

    for (const item of prepared) {
      if (!item) continue;
      if (item.notif) notifCandidates.push(item.notif);
      summaries.push(item.summary);
      // Acknowledge delivery (double grey tick for sender) whenever our client receives
      // an incoming encrypted message while online — even before we open the thread.
      const s = item.summary;
      if (
        s.status !== "blocked" &&
        s.status !== "declined" &&
        s.lastMessageAt > 0 &&
        s.lastMessageSenderUid &&
        s.lastMessageSenderUid !== myUid &&
        s.myLastReadAt < s.lastMessageAt &&
        (s.lastMessageAt > s.myLastDeliveredAt || s.unreadCount > 0)
      ) {
        scheduleDeliveryAck(myUid, s.id, s.lastMessageAt);
      }
    }

    // Abort BEFORE mutating notifState or dispatching any notifications when superseded.
    if (disposed || seq !== recomputeSeq) return;
    cleanupRemovedPeers(activePeers);

    summaries.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.lastMessageAt - a.lastMessageAt;
    });

    onUpdate(summaries);

    if (effectiveAllowNotifications) {
      pendingAllowNotifications = false;
      let stateDirty = mergeAndroidDeliveredNotifIds(myUid, notifState);
      for (const item of notifCandidates) {
        if (disposed) return;
        const prevMeta = notifState.knownStatusByConv[item.convId];

        if (!notifState.initialized) {
          // Very first login on this device: seed watermarks without flooding historical backlog
          notifState.knownStatusByConv[item.convId] = {
            status: item.status,
            initiatorUid: item.initiatorUid,
            recipientUid: item.recipientUid,
          };
          if (item.lastMessageId) {
            markNotifiedId(notifState, `${item.convId}:${item.lastMessageId}`);
          }
          notifState.lastNotifiedAtByConv[item.convId] = Math.max(
            notifState.lastNotifiedAtByConv[item.convId] ?? 0,
            item.lastMessageAt
          );
          stateDirty = true;
          continue;
        }

        // Clear prior opposing lifecycle slot watermarks only when a later status change
        // supersedes them, so rapid (<5s) decline + re-request cycles never suppress fresh alerts
        // without wiping a newer FCM timestamp that arrived slightly before this snapshot.
        if (item.status === "declined" || item.status === "blocked") {
          const reqSlotKey = `req-in:${item.convId}`;
          const prevReqTs = notifState.lastNotifiedAtByConv[reqSlotKey] ?? 0;
          if (prevReqTs > 0 && item.eventTs > prevReqTs) {
            delete notifState.lastNotifiedAtByConv[reqSlotKey];
            stateDirty = true;
          }
        } else if (prevMeta?.status === "declined" && item.status === "pending") {
          for (const slot of [`req-acc:${item.convId}`, `req-dec:${item.convId}`]) {
            const prevTs = notifState.lastNotifiedAtByConv[slot] ?? 0;
            if (prevTs > 0 && item.eventTs > prevTs) {
              delete notifState.lastNotifiedAtByConv[slot];
              stateDirty = true;
            }
          }
        }

        // 1. Incoming friend/message request notification
        if (
          item.status === "pending" &&
          item.recipientUid === myUid &&
          (!prevMeta || prevMeta.status !== "pending")
        ) {
          const reqSlotKey = `req-in:${item.convId}`;
          const pushedAt = notifState.lastNotifiedAtByConv[reqSlotKey] ?? 0;
          const alreadyPushedByFcm = isLifecycleAlreadyPushed(pushedAt, item.eventTs);
          const reqKey = `${reqSlotKey}:${item.eventTs}`;
          if (!alreadyPushedByFcm && markNotifiedId(notifState, reqKey)) {
            notifState.lastNotifiedAtByConv[reqSlotKey] = item.eventTs;
            stateDirty = true;
            const senderName = await ensurePeerName(item.peerUid, item.profile);
            if (disposed) return;
            notifyEvent({
              id: reqSlotKey,
              category: "friend_request_received",
              title: "Friend Request",
              body: `@${senderName} sent you a friend request`,
              conversationId: item.convId,
              actionTarget: "friends:requests",
              senderUid: item.peerUid,
              senderUsername: senderName,
              senderAvatarUrl: item.profile?.avatarDataUrl ?? null,
              sentAtMs: item.eventTs,
            });
          } else if (alreadyPushedByFcm) {
            markNotifiedId(notifState, reqKey);
            stateDirty = true;
          }
        }

        // 2. Peer accepted your outgoing friend request
        if (
          prevMeta &&
          prevMeta.status === "pending" &&
          prevMeta.initiatorUid === myUid &&
          item.status === "accepted"
        ) {
          const accSlotKey = `req-acc:${item.convId}`;
          const pushedAt = notifState.lastNotifiedAtByConv[accSlotKey] ?? 0;
          const alreadyPushedByFcm = isLifecycleAlreadyPushed(pushedAt, item.eventTs);
          const accKey = `${accSlotKey}:${item.eventTs}`;
          if (!alreadyPushedByFcm && markNotifiedId(notifState, accKey)) {
            notifState.lastNotifiedAtByConv[accSlotKey] = item.eventTs;
            stateDirty = true;
            const peerName = await ensurePeerName(item.peerUid, item.profile);
            if (disposed) return;
            notifyEvent({
              id: accSlotKey,
              category: "friend_request_accepted",
              title: "Request Accepted",
              body: `@${peerName} accepted your friend request`,
              conversationId: item.convId,
              actionTarget: item.convId,
              senderUid: item.peerUid,
              senderUsername: peerName,
              senderAvatarUrl: item.profile?.avatarDataUrl ?? null,
              sentAtMs: item.eventTs,
            });
          } else if (alreadyPushedByFcm) {
            markNotifiedId(notifState, accKey);
            stateDirty = true;
          }
        }

        // 3. Peer declined your outgoing friend request
        if (
          prevMeta &&
          prevMeta.status === "pending" &&
          prevMeta.initiatorUid === myUid &&
          item.status === "declined"
        ) {
          const decSlotKey = `req-dec:${item.convId}`;
          const pushedAt = notifState.lastNotifiedAtByConv[decSlotKey] ?? 0;
          const alreadyPushedByFcm = isLifecycleAlreadyPushed(pushedAt, item.eventTs);
          const decKey = `${decSlotKey}:${item.eventTs}`;
          if (!alreadyPushedByFcm && markNotifiedId(notifState, decKey)) {
            notifState.lastNotifiedAtByConv[decSlotKey] = item.eventTs;
            stateDirty = true;
            const peerName = await ensurePeerName(item.peerUid, item.profile);
            if (disposed) return;
            notifyEvent({
              id: decSlotKey,
              category: "friend_request_declined",
              title: "Request Declined",
              body: `@${peerName} declined your friend request`,
              conversationId: item.convId,
              actionTarget: "friends:pending",
              senderUid: item.peerUid,
              senderUsername: peerName,
              sentAtMs: item.eventTs,
              skipOsAlert: true,
            });
          } else if (alreadyPushedByFcm) {
            markNotifiedId(notifState, decKey);
            stateDirty = true;
          }
        }

        notifState.knownStatusByConv[item.convId] = {
          status: item.status,
          initiatorUid: item.initiatorUid,
          recipientUid: item.recipientUid,
        };
        stateDirty = true;

        // 4. Live + Offline catch-up incoming messages (every missed msg with original timestamp!)
        const prevWatermark = notifState.lastNotifiedAtByConv[item.convId] ?? 0;
        const isNewMessage =
          Boolean(item.lastMessageId) &&
          (item.lastMessageAt > prevWatermark ||
            !notifState.notifiedIds.includes(`${item.convId}:${item.lastMessageId}`));

        if (
          isNewMessage &&
          item.lastMessageId &&
          item.lastMessageSenderUid &&
          item.lastMessageSenderUid !== myUid &&
          item.status !== "blocked" &&
          item.status !== "declined"
        ) {
          // Wait for peer's public key snapshot before notifying so the in-app toast shows
          // the decrypted message preview instead of permanently deduping "Encrypted message".
          if (!item.peerPubKey) {
            continue;
          }
          const senderName = await ensurePeerName(item.lastMessageSenderUid, item.profile);
          if (disposed) return;
          let sharedKeyForCatchup = item.resolvedSharedKey;
          if (!sharedKeyForCatchup && item.peerPubKey) {
            try {
              const tofu = await checkOrPinPeerKey(myUid, item.peerUid, item.peerPubKey);
              const res = await resolveConversationCrypto(
                myUid,
                vaultKey,
                item.convId,
                item.peerUid,
                item.peerPubKey,
                tofu.status === "changed"
              );
              sharedKeyForCatchup = res.sharedKey;
            } catch {
              sharedKeyForCatchup = null;
            }
          }
          if (disposed) return;

          if (sharedKeyForCatchup && prevWatermark > 0) {
            void emitMissedMessagesForConv(
              item.convId,
              item.lastMessageSenderUid,
              sharedKeyForCatchup,
              senderName,
              prevWatermark,
              item.lastMessageId,
              item.previewText,
              item.lastMessageAt > 0 ? item.lastMessageAt : Date.now(),
              item.muted
            );
          } else {
            const dedupeKey = `${item.convId}:${item.lastMessageId}`;
            if (markNotifiedId(notifState, dedupeKey)) {
              notifState.lastNotifiedAtByConv[item.convId] = Math.max(
                prevWatermark,
                item.lastMessageAt
              );
              stateDirty = true;
              notifyIncomingMessage({
                conversationId: item.convId,
                senderUid: item.lastMessageSenderUid,
                senderUsername: senderName,
                senderNickname: prefsByConv.get(item.convId)?.nickname ?? null,
                senderAvatarUrl: item.profile?.avatarDataUrl ?? null,
                currentUid: myUid,
                previewText: item.previewText || "New encrypted message",
                sentAtMs: item.lastMessageAt > 0 ? item.lastMessageAt : Date.now(),
                isInitialSnapshot: false,
                isConversationMutedRemote: item.muted,
                messageId: item.lastMessageId,
              });
            }
          }
        } else if (item.lastMessageId && item.lastMessageSenderUid === myUid) {
          // Keep watermark current on our own outgoing messages across devices
          markNotifiedId(notifState, `${item.convId}:${item.lastMessageId}`);
          notifState.lastNotifiedAtByConv[item.convId] = Math.max(
            prevWatermark,
            item.lastMessageAt
          );
          stateDirty = true;
        }
      }

      if (!isInitialSnapshot && !notifState.initialized) {
        notifState.initialized = true;
        stateDirty = true;
      }
      if (stateDirty) {
        writeNotifState(myUid, notifState);
      }
    }
  };

  const unsubPrefs = onSnapshot(
    prefsCol,
    (snapshot) => {
      prefsByConv.clear();
      let selfNick: string | null = null;
      for (const docSnap of snapshot.docs) {
        const d = docSnap.data();
        const nick =
          typeof d.nickname === "string" && d.nickname.trim()
            ? d.nickname.trim().slice(0, 32)
            : null;
        if (docSnap.id === "self") {
          selfNick = nick;
          continue;
        }
        prefsByConv.set(docSnap.id, {
          muted: Boolean(d.muted),
          mutedUntilMs:
            typeof d.mutedUntilMs === "number" && d.mutedUntilMs > 0
              ? d.mutedUntilMs
              : null,
          pinned: Boolean(d.pinned),
          hidden: Boolean(d.hidden),
          nickname: nick,
        });
      }
      onSelfNickname?.(selfNick);
      void emitSummaries(false);
    },
    () => {
      // Non-fatal; default prefs apply
    }
  );

  const unsubConvs = onSnapshot(
    convQuery,
    { includeMetadataChanges: true },
    async (snapshot) => {
      latestDocs = snapshot.docs.map((docSnap) => ({
        id: docSnap.id,
        data: docSnap.data() as RawConversationDoc,
      }));
      const firstServerSync = isInitialSnapshot && !snapshot.metadata.fromCache;
      if (firstServerSync) {
        isInitialSnapshot = false;
      }
      await emitSummaries(true);
    },
    (err) => {
      onError(formatFirestoreError(err, "Could not load direct messages."));
    }
  );

  // Gently refresh summaries when returning online or resuming from background/photo picker.
  // Never call enableNetwork(db) blindly on an already-enabled Firestore instance — doing so
  // mid-snapshot on Android WebView triggers Firestore internal assertion `ca9` -> `b815`.
  let wakeTimer: number | null = null;
  const wakeSync = () => {
    if (wakeTimer !== null) return;
    wakeTimer = window.setTimeout(() => {
      wakeTimer = null;
      if (!disposed) {
        void emitSummaries(true);
      }
    }, 350);
  };
  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      wakeSync();
    }
  };
  window.addEventListener("online", wakeSync);
  window.addEventListener("nexus-app-resume", wakeSync);
  document.addEventListener("visibilitychange", handleVisibility);

  return () => {
    disposed = true;
    if (wakeTimer !== null) {
      window.clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    window.removeEventListener("online", wakeSync);
    window.removeEventListener("nexus-app-resume", wakeSync);
    document.removeEventListener("visibilitychange", handleVisibility);
    unsubConvs();
    unsubPrefs();
    for (const unsub of peerProfileUnsubs.values()) unsub();
    for (const unsub of peerPresenceUnsubs.values()) unsub();
    for (const timer of peerPresenceTimers.values()) window.clearTimeout(timer);
    peerProfileUnsubs.clear();
    peerPresenceUnsubs.clear();
    peerPresenceTimers.clear();
    catchupPending.clear();
  };
}

export function subscribeConversationMessages(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  peerUid: string,
  onUpdate: (
    messages: DmMessage[],
    meta: {
      peerHasKey: boolean;
      safetyFingerprint: string | null;
      peerTyping: boolean;
      peerLastReadAt: number;
      peerLastDeliveredAt: number;
      decryptFailures: number;
      peerKeyChanged?: { previousFingerprint: string; currentFingerprint: string } | null;
    }
  ) => void,
  onError: (msg: string) => void,
  initialPeerPubKey?: IdentityPublicKeyJwk | null
): Unsubscribe {
  const convRef = doc(db, "conversations", conversationId);
  const peerRef = doc(db, "public_profiles", peerUid);
  const msgsQuery = query(
    collection(db, "conversations", conversationId, "messages"),
    orderBy("createdAt", "asc")
  );
  const notesQuery = query(
    collection(db, "users", myUid, "dm_notes"),
    where("convId", "==", conversationId)
  );

  const cachedPubKey =
    initialPeerPubKey && isValidIdentityPublicKeyJwk(initialPeerPubKey)
      ? initialPeerPubKey
      : peerProfileCache.get(peerUid)?.identityPubKey ?? null;
  let peerLoaded = Boolean(cachedPubKey);
  let msgsLoaded = false;
  let peerPubKey: IdentityPublicKeyJwk | null = cachedPubKey;
  let safetyFingerprint: string | null = null;
  let peerKeyChanged: { previousFingerprint: string; currentFingerprint: string } | null = null;
  let peerTypingTs = 0;
  let peerLastReadAt = 0;
  let peerLastDeliveredAt = 0;
  let typingExpiryTimer: number | null = null;
  let disposed = false;
  let decryptSeq = 0;
  let notesSeq = 0;
  let lastEmittedReady = false;
  let lastBaseMessages: DmMessage[] = [];
  let lastPeerHasKey = false;
  let lastDecryptFailures = 0;

  let rawDocs: Array<{
    id: string;
    data: Record<string, unknown>;
    hasPendingWrites: boolean;
  }> = [];
  const notesByMsgId = new Map<string, string>();
  const decryptCache = new Map<string, { sig: string; msg: DmMessage }>();

  const buildMeta = (peerHasKey: boolean, fp: string | null, failures: number) => ({
    peerHasKey,
    safetyFingerprint: fp,
    peerTyping:
      peerTypingTs > 0 &&
      peerTypingTs <= Date.now() + 300_000 &&
      Date.now() - peerTypingTs < TYPING_STALE_MS,
    peerLastReadAt,
    peerLastDeliveredAt,
    decryptFailures: failures,
    peerKeyChanged,
  });

  const attachCurrentNotes = (msgs: DmMessage[]): DmMessage[] =>
    msgs.map((msg) => {
      const note = notesByMsgId.get(msg.id);
      if (note) return { ...msg, note };
      if (msg.note === undefined) return msg;
      const { note: _removed, ...rest } = msg;
      return rest;
    });

  // Deliver typing/read/note updates immediately without canceling an in-flight decrypt.
  const deliverMetaOnly = () => {
    if (disposed || !lastEmittedReady) return;
    onUpdate(
      attachCurrentNotes(lastBaseMessages),
      buildMeta(lastPeerHasKey, safetyFingerprint, lastDecryptFailures)
    );
  };

  const scheduleTypingExpiry = () => {
    if (typingExpiryTimer !== null) {
      window.clearTimeout(typingExpiryTimer);
      typingExpiryTimer = null;
    }
    if (peerTypingTs > 0) {
      const remaining = Math.min(
        TYPING_STALE_MS,
        TYPING_STALE_MS - (Date.now() - peerTypingTs)
      );
      if (remaining > 0) {
        typingExpiryTimer = window.setTimeout(() => {
          typingExpiryTimer = null;
          deliverMetaOnly();
        }, remaining + 50);
      }
    }
  };

  const runDecrypt = async () => {
    if (disposed || !peerLoaded || !msgsLoaded) return;
    const seq = (decryptSeq += 1);
    const currentPeerKey = peerPubKey;

    if (!currentPeerKey) {
      safetyFingerprint = null;
      lastBaseMessages = [];
      lastPeerHasKey = false;
      lastDecryptFailures = 0;
      lastEmittedReady = true;
      onUpdate([], buildMeta(false, null, 0));
      return;
    }

    let sharedKey: CryptoKey | null = null;
    let resolvedFp: string | null = null;
    let myKeySig = "";

    try {
      const tofu = await checkOrPinPeerKey(myUid, peerUid, currentPeerKey);
      const resolved = await resolveConversationCrypto(
        myUid,
        vaultKey,
        conversationId,
        peerUid,
        currentPeerKey,
        tofu.status === "changed"
      );
      sharedKey = resolved.sharedKey;
      resolvedFp = resolved.safetyFingerprint;
      myKeySig = `${resolved.myPublicJwk.x}:${resolved.myPublicJwk.y}`;
      peerKeyChanged =
        tofu.status === "changed" && tofu.previousFingerprint
          ? {
              previousFingerprint: tofu.previousFingerprint,
              currentFingerprint: tofu.fingerprint,
            }
          : null;
    } catch (err) {
      if (disposed || seq !== decryptSeq) return;
      const errMsg = formatFirestoreError(err, "Could not initialize conversation encryption.");
      safetyFingerprint = null;
      lastBaseMessages = [];
      lastPeerHasKey = true;
      lastDecryptFailures = 0;
      lastEmittedReady = true;
      onError(errMsg);
      onUpdate([], buildMeta(true, null, 0));
      return;
    }

    if (disposed || seq !== decryptSeq) return;

    if (!sharedKey) {
      safetyFingerprint = null;
      lastBaseMessages = [];
      lastPeerHasKey = false;
      lastDecryptFailures = 0;
      lastEmittedReady = true;
      onUpdate([], buildMeta(false, null, 0));
      return;
    }

    const keySig = `${myKeySig}|${currentPeerKey.x}:${currentPeerKey.y}`;
    const liveIds = new Set<string>();

    const decodedEntries = await Promise.all(
      rawDocs.map(async (entry) => {
        liveIds.add(entry.id);
        const data = entry.data;
        const authorUid = typeof data.authorUid === "string" ? data.authorUid : "";
        const pinned = Boolean(data.pinned);
        const editedAtDoc =
          typeof data.editedAt === "number" && Number.isFinite(data.editedAt)
            ? data.editedAt
            : undefined;
        const serverCreatedMs = toEpochMs(data.createdAt);
        const deliveryStatus: MessageDeliveryStatus = entry.hasPendingWrites ? "sending" : "synced";

        const envelope = { v: data.v, alg: data.alg, iv: data.iv, ct: data.ct };
        if (!isEncryptedEnvelope(envelope)) {
          return null;
        }

        const sig = `${envelope.iv}:${envelope.ct}:${keySig}`;
        const cached = decryptCache.get(entry.id);
        let baseMsg: DmMessage;

        if (cached && cached.sig === sig) {
          baseMsg = cached.msg;
        } else {
          try {
            const payload = await decryptJsonPayload<DecryptedDmPayload>(sharedKey, envelope);
            if (typeof payload.text !== "string") {
              return null;
            }
            const createdAtMs =
              getMessageCreatedMs({
                createdAtMs: payload.createdAtMs,
                id: entry.id,
              }) ??
              serverCreatedMs ??
              Date.now();
            baseMsg = {
              id: entry.id,
              conversationId,
              authorUid,
              text: payload.text,
              timestamp:
                typeof payload.timestamp === "string" && payload.timestamp
                  ? payload.timestamp
                  : formatShortTime(createdAtMs),
              createdAtMs,
              ...(typeof payload.editedAt === "number" ? { editedAt: payload.editedAt } : {}),
              ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
              ...(Array.isArray(payload.attachments) ? { attachments: payload.attachments } : {}),
            };
            decryptCache.set(entry.id, { sig, msg: baseMsg });
          } catch {
            return null;
          }
        }

        return {
          ...baseMsg,
          pinned,
          ...(editedAtDoc !== undefined ? { editedAt: editedAtDoc } : {}),
          deliveryStatus,
        } satisfies DmMessage;
      })
    );

    const messages: DmMessage[] = [];
    let failures = 0;
    for (const item of decodedEntries) {
      if (item) {
        messages.push(item);
      } else {
        failures += 1;
      }
    }

    for (const cachedId of Array.from(decryptCache.keys())) {
      if (!liveIds.has(cachedId)) decryptCache.delete(cachedId);
    }

    if (disposed || seq !== decryptSeq) return;
    safetyFingerprint = resolvedFp;
    lastBaseMessages = messages;
    lastPeerHasKey = true;
    lastDecryptFailures = failures;
    lastEmittedReady = true;
    onUpdate(attachCurrentNotes(messages), buildMeta(true, safetyFingerprint, failures));
  };

  const unsubConv = onSnapshot(
    convRef,
    (snap) => {
      let nextTypingTs = 0;
      let nextLastReadAt = 0;
      let nextLastDeliveredAt = 0;
      if (snap.exists()) {
        const d = snap.data();
        const typingMap = (d.typing && typeof d.typing === "object"
          ? d.typing
          : {}) as Record<string, unknown>;
        const readMap = (d.lastReadAt && typeof d.lastReadAt === "object"
          ? d.lastReadAt
          : {}) as Record<string, unknown>;
        const deliveredMap = (d.lastDeliveredAt && typeof d.lastDeliveredAt === "object"
          ? d.lastDeliveredAt
          : {}) as Record<string, unknown>;
        nextTypingTs = typeof typingMap[peerUid] === "number" ? (typingMap[peerUid] as number) : 0;
        nextLastReadAt = typeof readMap[peerUid] === "number" ? (readMap[peerUid] as number) : 0;
        nextLastDeliveredAt =
          typeof deliveredMap[peerUid] === "number" ? (deliveredMap[peerUid] as number) : 0;
      }
      const metaChanged =
        nextTypingTs !== peerTypingTs ||
        nextLastReadAt !== peerLastReadAt ||
        nextLastDeliveredAt !== peerLastDeliveredAt;
      peerTypingTs = nextTypingTs;
      peerLastReadAt = nextLastReadAt;
      peerLastDeliveredAt = nextLastDeliveredAt;
      scheduleTypingExpiry();
      if (metaChanged) {
        deliverMetaOnly();
      }
    },
    (err) => {
      if (disposed) return;
      onError(formatFirestoreError(err, "Failed to sync conversation state."));
    }
  );

  const unsubPeer = onSnapshot(
    peerRef,
    (snap) => {
      const profile = snap.exists() ? parsePublicProfile(peerUid, snap.data()) : null;
      if (profile) peerProfileCache.set(peerUid, profile);
      let nextKey = profile?.identityPubKey ?? null;
      // Do not falsely clear a known verified key during an empty cache snapshot.
      if (!nextKey && snap.metadata.fromCache) {
        nextKey = peerPubKey ?? peerProfileCache.get(peerUid)?.identityPubKey ?? null;
      }
      const keyChanged =
        !peerLoaded ||
        Boolean(nextKey) !== Boolean(peerPubKey) ||
        Boolean(nextKey && peerPubKey && (nextKey.x !== peerPubKey.x || nextKey.y !== peerPubKey.y));
      peerLoaded = true;
      peerPubKey = nextKey;
      if (keyChanged && msgsLoaded) {
        void runDecrypt();
      }
    },
    (err) => {
      if (disposed) return;
      // Keep any previously verified cached peer key instead of falsely showing "Awaiting encryption key".
      const fallbackKey = peerPubKey ?? peerProfileCache.get(peerUid)?.identityPubKey ?? null;
      peerLoaded = true;
      peerPubKey = fallbackKey;
      onError(formatFirestoreError(err, "Could not load peer encryption key."));
      if (msgsLoaded) {
        void runDecrypt();
      }
    }
  );

  const unsubNotes = onSnapshot(
    notesQuery,
    async (snap) => {
      const seq = (notesSeq += 1);
      const nextNotes = new Map<string, string>();
      for (const noteDoc of snap.docs) {
        const d = noteDoc.data();
        const msgId = typeof d.msgId === "string" ? d.msgId : "";
        const env = { v: d.v, alg: d.alg, iv: d.iv, ct: d.ct };
        if (!msgId || !isEncryptedEnvelope(env)) continue;
        try {
          const payload = await decryptJsonPayload<{ note?: string }>(vaultKey, env);
          if (typeof payload.note === "string" && payload.note.trim()) {
            nextNotes.set(msgId, payload.note);
          }
        } catch {
          // ignore unreadable note entry
        }
      }
      if (disposed || seq !== notesSeq) return;
      notesByMsgId.clear();
      for (const [k, v] of nextNotes.entries()) {
        notesByMsgId.set(k, v);
      }
      deliverMetaOnly();
    },
    (err) => {
      if (disposed) return;
      onError(formatFirestoreError(err, "Failed to sync private message notes."));
    }
  );

  const unsubMsgs = onSnapshot(
    msgsQuery,
    { includeMetadataChanges: true },
    (snap) => {
      rawDocs = snap.docs.map((docSnap) => ({
        id: docSnap.id,
        data: docSnap.data() as Record<string, unknown>,
        hasPendingWrites: docSnap.metadata.hasPendingWrites,
      }));
      msgsLoaded = true;
      void runDecrypt();
    },
    (err) => {
      if (disposed) return;
      onError(formatFirestoreError(err, "Failed to sync encrypted messages."));
    }
  );

  return () => {
    disposed = true;
    if (typingExpiryTimer !== null) {
      window.clearTimeout(typingExpiryTimer);
      typingExpiryTimer = null;
    }
    unsubConv();
    unsubPeer();
    unsubNotes();
    unsubMsgs();
  };
}

/* ================= Sending, Editing, Deleting, Pinning, Notes ================= */

export async function sendDmMessage(
  myUid: string,
  vaultKey: CryptoKey,
  peerUid: string,
  text: string,
  opts?: {
    replyTo?: ReplyRef;
    attachments?: AttachmentMeta[];
    clientMessageId?: string;
    isRetry?: boolean;
    createdAtMs?: number;
    timestamp?: string;
    peerPubKey?: IdentityPublicKeyJwk | null;
    conversationKnownOpen?: boolean;
    onOptimistic?: (msg: DmMessage) => void;
  }
): Promise<DmMessage> {
  const trimmed = text.trim();
  const attachments =
    opts?.attachments && opts.attachments.length > 0 ? opts.attachments : undefined;
  if (!trimmed && !attachments) {
    throw new Error("Message cannot be empty.");
  }
  if (trimmed.length > MAX_DM_TEXT_LENGTH) {
    throw new Error(`Message exceeds the ${MAX_DM_TEXT_LENGTH.toLocaleString()} character limit.`);
  }
  if (myUid === peerUid) {
    throw new Error("Use Saved Space for messages to yourself.");
  }

  const now = Math.floor(Date.now());
  const msgCreatedAtMs =
    opts?.createdAtMs && Number.isFinite(opts.createdAtMs) && opts.createdAtMs > 0
      ? Math.floor(opts.createdAtMs)
      : now;
  const msgTimestamp = opts?.timestamp || formatShortTime(msgCreatedAtMs);
  const convId = getConversationId(myUid, peerUid);
  const msgId = opts?.clientMessageId || `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const replyTo = sanitizeReplyTo(opts?.replyTo);

  const optimisticMsg: DmMessage = {
    id: msgId,
    conversationId: convId,
    authorUid: myUid,
    text: trimmed,
    timestamp: msgTimestamp,
    createdAtMs: msgCreatedAtMs,
    ...(replyTo ? { replyTo } : {}),
    ...(attachments ? { attachments } : {}),
    deliveryStatus: "sending",
  };

  // Emit optimistic bubble immediately at 0ms before any crypto or network work.
  opts?.onOptimistic?.(optimisticMsg);

  const cryptoCtx = await resolveConversationCrypto(
    myUid,
    vaultKey,
    convId,
    peerUid,
    opts?.peerPubKey ?? undefined,
    false,
    true
  );
  if (!cryptoCtx.sharedKey) {
    throw new Error(
      "Cannot send encrypted message yet: this user hasn't set up encrypted chat on any device. Ask them to open Nexus once to finish setup."
    );
  }

  const convRef = doc(db, "conversations", convId);
  let stage = "check_conversation";
  let diag = "";
  try {
    // Only pre-check conversation existence when caller doesn't already know it exists,
    // eliminating an extra sequential network round-trip on every normal DM send.
    if (!opts?.conversationKnownOpen) {
      const convSnap = await getDoc(convRef);
      if (!convSnap.exists()) {
        stage = "check_peer_privacy";
        const peerProfile = await getPublicProfile(peerUid);
        if (!peerProfile?.allowNonFriendMessages) {
          throw new Error(
            "This user only accepts messages from friends. Send a friend request first."
          );
        }
        stage = "create_conversation";
        await createConversationDoc(myUid, peerUid, "pending");
      } else {
        const data = convSnap.data();
        const status = parseDmStatus(data?.status);
        if (status === "blocked") {
          throw new Error("Cannot send messages in a blocked conversation.");
        }
        if (status === "declined") {
          throw new Error("This message request was declined.");
        }
      }
    }

    const msgRef = doc(db, "conversations", convId, "messages", msgId);
    // Guard retries so an already-created clientMessageId is never overwritten via setDoc.
    if (opts?.isRetry && opts?.clientMessageId) {
      stage = "check_existing_message";
      const existingMsg = await getDoc(msgRef);
      if (existingMsg.exists()) {
        return { ...optimisticMsg, deliveryStatus: "synced" };
      }
    }

    const payload: DecryptedDmPayload = {
      id: msgId,
      text: trimmed,
      timestamp: optimisticMsg.timestamp,
      createdAtMs: msgCreatedAtMs,
      ...(replyTo ? { replyTo } : {}),
      ...(attachments ? { attachments } : {}),
    };

    const previewSource = trimmed || describeAttachmentsPreview(attachments);
    const previewPayload: DecryptedPreviewPayload = {
      text: truncateCodePoints(previewSource, PREVIEW_CHAR_LIMIT),
      senderUid: myUid,
    };

    stage = "encrypt";
    const [msgEnvelope, previewEnvelope]: [EncryptedEnvelope, EncryptedEnvelope] = await Promise.all([
      encryptJsonPayload(cryptoCtx.sharedKey, payload),
      encryptJsonPayload(cryptoCtx.sharedKey, previewPayload),
    ]);

    // Cancel any pending throttled typing=true write before committing the message transaction.
    const typingKey = `${myUid}:${convId}`;
    const pendingTimer = pendingTypingTimers.get(typingKey);
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      pendingTypingTimers.delete(typingKey);
    }
    lastTypingWrite.set(typingKey, 0);

    const msgDocData = {
      v: msgEnvelope.v,
      alg: msgEnvelope.alg,
      iv: msgEnvelope.iv,
      ct: msgEnvelope.ct,
      authorUid: myUid,
      pinned: false,
      editedAt: null,
      clientUpdatedAt: now,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const baseConvPatch: Record<string, unknown> = {
      lastMessageAt: now,
      lastMessageId: msgId,
      lastMessageSenderUid: myUid,
      lastMessagePreview: previewEnvelope,
      [`unreadCounts.${myUid}`]: 0,
      ...(getPrivacyPrefs().readReceiptsEnabled ? { [`lastReadAt.${myUid}`]: now } : {}),
      [`typing.${myUid}`]: 0,
      updatedAt: serverTimestamp(),
    };

    // Single atomic writeBatch (1 network round-trip, zero transaction contention aborts,
    // instant 0ms local latency compensation across chat + sidebar listeners).
    const runSendBatch = async () => {
      diag = `mode=batch,previewCt=${previewEnvelope.ct.length}`;
      const batch = writeBatch(db);
      batch.set(msgRef, msgDocData);
      batch.update(convRef, {
        ...baseConvPatch,
        [`unreadCounts.${peerUid}`]: increment(1),
      });
      await batch.commit();
    };

    stage = "batch_commit";
    try {
      await runSendBatch();
    } catch (batchErr) {
      const batchCode =
        typeof batchErr === "object" && batchErr !== null && "code" in batchErr
          ? String((batchErr as { code?: unknown }).code || "")
          : "";
      if (batchCode === "not-found") {
        stage = "check_peer_privacy";
        const peerProfile = await getPublicProfile(peerUid);
        if (!peerProfile?.allowNonFriendMessages) {
          throw new Error(
            "This user only accepts messages from friends. Send a friend request first."
          );
        }
        stage = "create_conversation";
        await createConversationDoc(myUid, peerUid, "pending");
        stage = "batch_commit";
        await runSendBatch();
      } else {
        throw batchErr;
      }
    }

    // Wake recipient's phone/device even if Nexus is closed or locked (privacy-safe metadata only)
    triggerRemotePush({
      recipientUid: peerUid,
      category: "message",
      conversationId: convId,
      messageId: msgId,
      sentAtMs: now,
    });

    return { ...optimisticMsg, deliveryStatus: "synced" };
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code || "")
        : "";
    if (import.meta.env.DEV) {
      console.error(`[NexusDM] sendDmMessage failed at stage=${stage} code=${code} ${diag}`, err);
    }
    const wrappedErr = new Error(
      formatFirestoreError(
        err,
        code === "permission-denied"
          ? "Could not send this message right now. If this keeps happening, check your device date and time and try again."
          : "Could not send this message right now. Please try again."
      )
    ) as Error & { code?: string };
    if (code) wrappedErr.code = code;
    throw wrappedErr;
  }
}

/**
 * Edits an existing Friend DM message strictly enforcing `authorUid === myUid`
 * and the 15-minute edit window (`EDIT_WINDOW_MS`).
 */
export async function editDmMessage(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  peerUid: string,
  existing: DmMessage,
  newText: string
): Promise<DmMessage> {
  if (existing.authorUid !== myUid) {
    throw new Error("You can only edit your own messages.");
  }
  if (!canEditMessage(existing)) {
    throw new Error(`Messages can only be edited within ${Math.round(EDIT_WINDOW_MS / 60000)} minutes of sending.`);
  }
  const trimmed = newText.trim();
  if (!trimmed) {
    throw new Error("Message cannot be empty.");
  }
  if (trimmed.length > MAX_DM_TEXT_LENGTH) {
    throw new Error(`Message exceeds the ${MAX_DM_TEXT_LENGTH.toLocaleString()} character limit.`);
  }

  const cryptoCtx = await resolveConversationCrypto(
    myUid,
    vaultKey,
    conversationId,
    peerUid,
    undefined,
    false,
    true
  );
  if (!cryptoCtx.sharedKey) {
    throw new Error("Peer encryption key is unavailable; cannot re-encrypt edited message.");
  }

  const now = Date.now();
  const payload: DecryptedDmPayload = {
    id: existing.id,
    text: trimmed,
    timestamp: existing.timestamp,
    createdAtMs: existing.createdAtMs,
    editedAt: now,
    ...(existing.replyTo ? { replyTo: existing.replyTo } : {}),
    ...(existing.attachments ? { attachments: existing.attachments } : {}),
  };

  const envelope = await encryptJsonPayload(cryptoCtx.sharedKey, payload);
  await updateDoc(doc(db, "conversations", conversationId, "messages", existing.id), {
    iv: envelope.iv,
    ct: envelope.ct,
    editedAt: now,
    clientUpdatedAt: now,
    updatedAt: serverTimestamp(),
  });

  // Update sidebar preview atomically ONLY if this is still the latest message.
  try {
    const convRef = doc(db, "conversations", conversationId);
    const previewEnvelope = await encryptJsonPayload(cryptoCtx.sharedKey, {
      text: truncateCodePoints(trimmed, PREVIEW_CHAR_LIMIT),
      senderUid: myUid,
    });
    await runTransaction(db, async (tx) => {
      const convSnap = await tx.get(convRef);
      if (convSnap.exists() && convSnap.data()?.lastMessageId === existing.id) {
        tx.update(convRef, {
          lastMessagePreview: previewEnvelope,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch {
    // Non-fatal sidebar preview refresh
  }

  return {
    ...existing,
    text: trimmed,
    editedAt: now,
    deliveryStatus: "synced",
  };
}

const healedPreviewKeys = new Set<string>();

/**
 * Repairs `conversations/{convId}` sidebar metadata when `lastMessageId` points to a
 * deleted message (either right after `deleteDmMessage` or when opening an already-stale
 * thread like after an older delete). Never touches live messages (`oldMsgSnap.exists()`).
 */
export async function healStaleConversationPreview(
  myUid: string,
  conversationId: string,
  expectedLastMessageId: string,
  vaultKey?: CryptoKey,
  peerUid?: string
): Promise<boolean> {
  if (!myUid || !conversationId || !expectedLastMessageId) return false;
  const dedupeKey = `${conversationId}:${expectedLastMessageId}`;
  if (healedPreviewKeys.has(dedupeKey)) return false;

  try {
    const convRef = doc(db, "conversations", conversationId);
    const [convSnap, oldMsgSnap] = await Promise.all([
      getDoc(convRef),
      getDoc(doc(db, "conversations", conversationId, "messages", expectedLastMessageId)),
    ]);
    if (!convSnap.exists()) return false;
    if (convSnap.data()?.lastMessageId !== expectedLastMessageId) return false;
    if (oldMsgSnap.exists()) return false;
    healedPreviewKeys.add(dedupeKey);

    const latestSnap = await getDocs(
      query(
        collection(db, "conversations", conversationId, "messages"),
        orderBy("createdAt", "desc"),
        limit(1)
      )
    );

    if (latestSnap.empty) {
      await updateDoc(convRef, {
        lastMessageId: null,
        lastMessageSenderUid: null,
        lastMessagePreview: null,
        lastMessageAt: 0,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    const latestDoc = latestSnap.docs[0];
    const latestData = latestDoc.data();
    const authorUid = typeof latestData.authorUid === "string" ? latestData.authorUid : "";
    if (!authorUid) {
      await updateDoc(convRef, {
        lastMessageId: null,
        lastMessageSenderUid: null,
        lastMessagePreview: null,
        lastMessageAt: 0,
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    let lastMessageAt = toEpochMs(latestData.createdAt) ?? Math.floor(Date.now());
    let lastMessagePreview: EncryptedEnvelope | null = null;

    if (vaultKey && peerUid) {
      try {
        const cryptoCtx = await resolveConversationCrypto(myUid, vaultKey, conversationId, peerUid);
        const env = { v: latestData.v, alg: latestData.alg, iv: latestData.iv, ct: latestData.ct };
        if (cryptoCtx.sharedKey && isEncryptedEnvelope(env)) {
          const payload = await decryptJsonPayload<DecryptedDmPayload>(cryptoCtx.sharedKey, env);
          if (typeof payload.createdAtMs === "number" && Number.isFinite(payload.createdAtMs) && payload.createdAtMs > 0) {
            lastMessageAt = Math.floor(payload.createdAtMs);
          }
          if (typeof payload.text === "string") {
            const pText = payload.text.trim() || describeAttachmentsPreview(payload.attachments);
            if (pText) {
              const previewPayload: DecryptedPreviewPayload = {
                text: truncateCodePoints(pText, PREVIEW_CHAR_LIMIT),
                senderUid: authorUid,
              };
              lastMessagePreview = await encryptJsonPayload(cryptoCtx.sharedKey, previewPayload);
            }
          }
        }
      } catch {
        // Fallback: roll back ID/timestamp with null preview rather than leaving stale deleted text.
      }
    }

    await updateDoc(convRef, {
      lastMessageId: latestDoc.id,
      lastMessageSenderUid: authorUid,
      lastMessagePreview,
      lastMessageAt: Math.max(0, Math.floor(lastMessageAt)),
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    healedPreviewKeys.delete(dedupeKey);
    if (import.meta.env.DEV) {
      console.warn("[NexusDM] Could not reconcile stale sidebar preview:", err);
    }
    return false;
  }
}

export async function deleteDmMessage(
  myUid: string,
  conversationId: string,
  message: DmMessage,
  vaultKey?: CryptoKey,
  peerUid?: string
): Promise<void> {
  if (message.authorUid !== myUid) {
    throw new Error("You can only delete your own messages.");
  }
  const msgRef = doc(db, "conversations", conversationId, "messages", message.id);
  const myReactRef = doc(db, "conversations", conversationId, "messages", message.id, "reactions", myUid);
  const reactionsSnap = await getDocs(
    collection(db, "conversations", conversationId, "messages", message.id, "reactions")
  ).catch(() => null);
  const reactionRefs = reactionsSnap && !reactionsSnap.empty ? reactionsSnap.docs.map((d) => d.ref) : [];
  const atomicRefs = reactionRefs.slice(0, 400);

  // Atomically delete parent message + reactions FIRST (authorized by `isDeletingOwnDmMessage` rule)
  // so a failed message delete never leaves live messages pointing to wiped attachments.
  try {
    const batch = writeBatch(db);
    for (const rRef of atomicRefs) batch.delete(rRef);
    batch.delete(msgRef);
    await batch.commit();
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code || "")
        : "";
    if (atomicRefs.length > 0 && code === "permission-denied") {
      const rSnap = await getDoc(myReactRef).catch(() => null);
      if (rSnap?.exists()) {
        await deleteDoc(myReactRef).catch(() => undefined);
      }
      await deleteDoc(msgRef);
    } else {
      throw err;
    }
  }

  if (message.attachments && message.attachments.length > 0) {
    await Promise.allSettled(
      message.attachments.map((att) => deleteEncryptedDmMedia(myUid, conversationId, att.id))
    );
  }
  healedPreviewKeys.delete(`${conversationId}:${message.id}`);
  await healStaleConversationPreview(myUid, conversationId, message.id, vaultKey, peerUid).catch(
    () => undefined
  );
}

export async function togglePinDmMessage(
  myUid: string,
  conversationId: string,
  messageId: string,
  pinned: boolean
): Promise<void> {
  if (!myUid || !conversationId || !messageId) return;
  await updateDoc(doc(db, "conversations", conversationId, "messages", messageId), {
    pinned,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Stores or removes a strictly private, vault-key-encrypted personal note attached to
 * a Friend DM message. Never visible to the peer.
 */
export async function setDmMessageNote(
  myUid: string,
  vaultKey: CryptoKey,
  conversationId: string,
  messageId: string,
  note: string
): Promise<void> {
  const trimmed = note.trim();
  if (trimmed.length > MAX_DM_NOTE_LENGTH) {
    throw new Error(`Personal note cannot exceed ${MAX_DM_NOTE_LENGTH} characters.`);
  }
  const noteKey = `${conversationId}_${messageId}`;
  const ref = doc(db, "users", myUid, "dm_notes", noteKey);
  if (!trimmed) {
    try {
      await deleteDoc(ref);
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code || "")
          : "";
      if (code !== "not-found") {
        throw err;
      }
    }
    return;
  }
  const env = await encryptJsonPayload(vaultKey, { note: trimmed });
  await setDoc(ref, {
    v: env.v,
    alg: env.alg,
    iv: env.iv,
    ct: env.ct,
    convId: conversationId,
    msgId: messageId,
    updatedAt: serverTimestamp(),
  });
}

export async function markConversationRead(
  myUid: string,
  conversationId: string,
  readUpToMsgMs: number = Date.now(),
  knownMyDeliveredAt: number = 0
): Promise<void> {
  if (!myUid || !conversationId) return;
  const wallNow = Math.floor(Date.now());
  const safeMsgMs =
    Number.isFinite(readUpToMsgMs) && readUpToMsgMs > 0
      ? Math.floor(readUpToMsgMs)
      : wallNow;
  // Store real wall-clock read time with upper skew cap so a peer's future clock can't poison timestamps.
  const safeReadAtMs = Math.max(wallNow, Math.min(safeMsgMs, wallNow + MAX_DELIVERY_CLOCK_SKEW_MS));
  // Cancel any queued delivery-only ack and preserve any earlier delivered timestamp.
  cancelPendingDeliveryAck(myUid, conversationId);
  const key = `${myUid}:${conversationId}`;
  const sendReadReceipt = getPrivacyPrefs().readReceiptsEnabled;
  const patch: Record<string, unknown> = {
    [`unreadCounts.${myUid}`]: 0,
    updatedAt: serverTimestamp(),
  };
  if (sendReadReceipt) {
    patch[`lastReadAt.${myUid}`] = safeReadAtMs;
  }
  const alreadyDelivered =
    knownMyDeliveredAt >= safeMsgMs ||
    (lastDeliveredMsgAt.get(key) ?? 0) >= safeMsgMs ||
    (lastDeliveredWritten.get(key) ?? 0) >= safeMsgMs;
  const prevMsgAt = lastDeliveredMsgAt.get(key);
  const prevWritten = lastDeliveredWritten.get(key);
  if (!alreadyDelivered) {
    // When read receipts are disabled, cap delivered timestamp to the message time so peers
    // cannot infer when the chat was opened from wall-clock lastDeliveredAt.
    const safeDeliveredMs = sendReadReceipt ? safeReadAtMs : Math.min(safeMsgMs, wallNow);
    patch[`lastDeliveredAt.${myUid}`] = safeDeliveredMs;
    lastDeliveredMsgAt.set(key, safeMsgMs);
    lastDeliveredWritten.set(key, safeDeliveredMs);
  }
  try {
    await updateDoc(doc(db, "conversations", conversationId), patch);
  } catch (err) {
    if (!alreadyDelivered) {
      if (prevMsgAt === undefined) lastDeliveredMsgAt.delete(key);
      else lastDeliveredMsgAt.set(key, prevMsgAt);
      if (prevWritten === undefined) lastDeliveredWritten.delete(key);
      else lastDeliveredWritten.set(key, prevWritten);
    }
    throw err;
  }
}

const TYPING_IDLE_CLEAR_MS = 4_500;
const lastTypingWrite = new Map<string, number>();
const pendingTypingTimers = new Map<string, number>();
const idleTypingTimers = new Map<string, number>();

export function setTypingState(
  myUid: string,
  conversationId: string,
  isTyping: boolean
): void {
  if (!myUid || !conversationId) return;
  const key = `${myUid}:${conversationId}`;

  const clearIdle = () => {
    const idleTimer = idleTypingTimers.get(key);
    if (idleTimer !== undefined) {
      window.clearTimeout(idleTimer);
      idleTypingTimers.delete(key);
    }
  };

  const flush = (active: boolean) => {
    clearIdle();
    lastTypingWrite.set(key, active ? Date.now() : 0);
    void updateDoc(doc(db, "conversations", conversationId), {
      [`typing.${myUid}`]: active ? Date.now() : 0,
      updatedAt: serverTimestamp(),
    }).catch(() => undefined);
    if (active) {
      const idleTimer = window.setTimeout(() => {
        idleTypingTimers.delete(key);
        if ((lastTypingWrite.get(key) ?? 0) > 0) {
          flush(false);
        }
      }, TYPING_IDLE_CLEAR_MS);
      idleTypingTimers.set(key, idleTimer);
    }
  };

  const existingTimer = pendingTypingTimers.get(key);
  if (existingTimer !== undefined) {
    window.clearTimeout(existingTimer);
    pendingTypingTimers.delete(key);
  }

  if (!isTyping || !getPrivacyPrefs().typingIndicatorsEnabled) {
    clearIdle();
    if ((lastTypingWrite.get(key) ?? 0) > 0) {
      flush(false);
    }
    return;
  }

  const now = Date.now();
  const prev = lastTypingWrite.get(key) ?? 0;
  if (now - prev >= TYPING_THROTTLE_MS) {
    flush(true);
  } else {
    const wait = TYPING_THROTTLE_MS - (now - prev);
    const timer = window.setTimeout(() => {
      pendingTypingTimers.delete(key);
      flush(true);
    }, wait);
    pendingTypingTimers.set(key, timer);
  }
}

const MAX_REACTIONS_PER_USER = 6;
const REACTION_STATE_HOLD_MS = 15_000;
const MAX_REACTION_STATE_ENTRIES = 200;
let dmCacheEpoch = 0;
const reactionQueues = new Map<string, Promise<void>>();
const reactionStateCache = new Map<
  string,
  { emojis: string[]; staleSigs: Set<string>; updatedAt: number }
>();

function emojiSetSig(emojis: string[]): string {
  return [...new Set(emojis)].sort().join("\u0000");
}

function storeReactionState(key: string, prevEmojis: string[], nextEmojis: string[]): void {
  const prevSig = emojiSetSig(prevEmojis);
  const nextSig = emojiSetSig(nextEmojis);
  const existing = reactionStateCache.get(key);
  const staleSigs =
    existing && Date.now() - existing.updatedAt < REACTION_STATE_HOLD_MS
      ? new Set(existing.staleSigs)
      : new Set<string>();
  staleSigs.add(prevSig);
  staleSigs.delete(nextSig);
  if (staleSigs.size > 12) {
    const first = staleSigs.values().next().value;
    if (first !== undefined) staleSigs.delete(first);
  }
  reactionStateCache.delete(key);
  reactionStateCache.set(key, { emojis: nextEmojis, staleSigs, updatedAt: Date.now() });
  while (reactionStateCache.size > MAX_REACTION_STATE_ENTRIES) {
    const oldest = reactionStateCache.keys().next().value;
    if (oldest === undefined) break;
    reactionStateCache.delete(oldest);
  }
}

export async function toggleMessageReaction(
  collectionRoot: "conversations" | "groups",
  threadId: string,
  messageId: string,
  myUid: string,
  emoji: string,
  currentMyEmojis: string[]
): Promise<string[]> {
  const cleanEmoji = Array.from(emoji.trim()).slice(0, 8).join("");
  if (!cleanEmoji || !myUid || !threadId || !messageId) return currentMyEmojis;
  const queueKey = `${collectionRoot}:${threadId}:${messageId}`;
  const startEpoch = dmCacheEpoch;
  const hasActiveQueue = reactionQueues.has(queueKey);

  const execute = async (): Promise<string[]> => {
    const cached = startEpoch === dmCacheEpoch ? reactionStateCache.get(queueKey) : undefined;
    // Only reuse cached state when a local write is actively queued ahead of this one —
    // never resurrect a reaction cleared from another device via staleSigs.
    const useCached =
      Boolean(cached) &&
      Date.now() - cached!.updatedAt < REACTION_STATE_HOLD_MS &&
      (hasActiveQueue || reactionQueues.get(queueKey) !== tailPromise);
    if (cached && !useCached) {
      reactionStateCache.delete(queueKey);
    }
    const base = useCached ? cached!.emojis : currentMyEmojis;
    const has = base.includes(cleanEmoji);
    if (!has && base.length >= MAX_REACTIONS_PER_USER) {
      throw new Error(`You can add up to ${MAX_REACTIONS_PER_USER} reactions per message.`);
    }
    const next = has ? base.filter((e) => e !== cleanEmoji) : [...base, cleanEmoji];
    const ref = doc(db, collectionRoot, threadId, "messages", messageId, "reactions", myUid);
    try {
      if (next.length === 0) {
        await deleteDoc(ref);
      } else {
        await setDoc(ref, {
          emojis: next,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      throw new Error(formatFirestoreError(err, "Could not update reaction. Please try again."));
    }
    if (startEpoch === dmCacheEpoch) {
      storeReactionState(queueKey, base, next);
    }
    return next;
  };

  const prev = reactionQueues.get(queueKey) ?? Promise.resolve();
  const runPromise = prev.then(execute, execute);
  const tailPromise = runPromise.then(
    () => undefined,
    () => undefined
  );
  reactionQueues.set(queueKey, tailPromise);
  void tailPromise.finally(() => {
    if (reactionQueues.get(queueKey) === tailPromise) {
      reactionQueues.delete(queueKey);
    }
  });
  return runPromise;
}
