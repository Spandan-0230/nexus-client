import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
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
  type DocumentReference,
  type Unsubscribe,
} from "firebase/firestore";
import { db, isFirestoreAssertionError } from "../lib/firebase";
import { registerLogoutHook } from "./authBridge";
import {
  canEditMessage,
  classifyAttachment,
  describeAttachmentListPreview,
  ensureVaultIdentityKeyPair,
  getEffectiveAttachmentMime,
  getMessageCreatedMs,
  type AttachmentMeta,
  type ReplyRef,
} from "./chatSync";
import { getPublicProfile, checkOrPinPeerKey, type PublicProfile } from "./dmService";
import { triggerRemoteGroupPush } from "./pushService";
import {
  base64ToBytes,
  bytesToBase64,
  cacheEncryptedMediaBlob,
  decryptBytes,
  decryptJsonPayload,
  deleteCachedMediaBlob,
  deriveConversationSharedKey,
  encryptBytes,
  encryptJsonPayload,
  getConversationId,
  isEncryptedEnvelope,
  MAX_MEDIA_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  readCachedMediaBlob,
  type EncryptedEnvelope,
  type IdentityPublicKeyJwk,
} from "./e2ee";
import { getPrivacyPrefs } from "./privacyService";

export interface WrappedGroupMemberKey {
  v: 1;
  alg: "AES-GCM-256";
  iv: string;
  ct: string;
  fromUid: string;
}

export interface GroupSummary {
  id: string;
  name: string;
  creatorUid: string;
  memberUids: string[];
  memberProfiles: Record<string, PublicProfile>;
  lastMessageAt: number;
  lastMessageId: string | null;
  lastMessageSenderUid: string | null;
  lastMessagePreviewText: string | null;
  myWrappedKey: WrappedGroupMemberKey | null;
  typing?: Record<string, number>;
  lastReadAt?: Record<string, number>;
  lastDeliveredAt?: Record<string, number>;
}

export interface GroupMessage {
  id: string;
  groupId: string;
  authorUid: string;
  text: string;
  timestamp: string;
  createdAtMs: number;
  editedAt?: number;
  pinned?: boolean;
  note?: string;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
  deliveryStatus?: "sending" | "synced" | "error";
}

export interface GroupPrefs {
  muted: boolean;
  mutedUntilMs: number | null;
  pinned?: boolean;
  lastSeenAt?: number;
}

interface ResolvedGroupKeys {
  current: CryptoKey;
  all: CryptoKey[];
  rawCurrentB64: string;
  rawPrevB64: string[];
  epoch: number;
}

interface GroupKeyPayload {
  k: string;
  prev?: string[];
  groupId?: string;
  targetUid?: string;
  fromUid?: string;
  epoch?: number;
}

const MAX_GROUP_TEXT_LENGTH = 4000;
const MAX_GROUP_NOTE_LENGTH = 1000;
const MAX_PREV_GROUP_KEYS = 3;

interface CachedGroupMessagePayload {
  iv: string;
  ct: string;
  keySig: string;
  text: string;
  timestamp?: string;
  createdAtMs?: number;
  editedAt?: number;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
}

const groupKeyCache = new Map<string, ResolvedGroupKeys>();
const groupProfileCache = new Map<string, { profile: PublicProfile; fetchedAt: number }>();
const groupPreviewDecryptCache = new Map<
  string,
  { sig: string; keySig: string; text: string | null }
>();
const groupMessageDecryptCache = new Map<string, Map<string, CachedGroupMessagePayload>>();
const healedGroupPreviewKeys = new Map<string, { status: "healed" | "denied"; at: number }>();
const lastGroupTypingWrite = new Map<string, number>();
const lastGroupDeliveredAt = new Map<string, number>();
const lastGroupReadAtSent = new Map<string, number>();
const lastGroupPrivateSeenSent = new Map<string, number>();
const pendingGroupDeliveredTimers = new Map<string, number>();
const GROUP_DELIVERED_COOLDOWN_MS = 1200;
const pendingGroupTypingTimers = new Map<string, number>();
const idleGroupTypingTimers = new Map<string, number>();

const GROUP_PROFILE_TTL_MS = 5 * 60 * 1000;
const MAX_GROUP_PROFILE_CACHE = 200;
const HEAL_DENIED_BACKOFF_MS = 60 * 1000;
const GROUP_TYPING_THROTTLE_MS = 1800;
const GROUP_TYPING_IDLE_CLEAR_MS = 4500;
const MAX_GROUP_CLOCK_SKEW_MS = 60 * 1000;
const MAX_DELETE_BATCH_SIZE = 400;
const QUOTA_EXCEEDED_MSG =
  "Service is temporarily busy due to daily usage limits. Please try again later.";

function getErrorCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code || "")
    : "";
}

function isPermissionDeniedError(err: unknown): boolean {
  return getErrorCode(err) === "permission-denied";
}

function formatGroupError(err: unknown, fallback: string): string {
  const code = getErrorCode(err);
  if (code === "resource-exhausted") return QUOTA_EXCEEDED_MSG;
  if (code === "permission-denied") {
    return "You don't have permission to do that right now.";
  }
  if (code === "unavailable" || code === "deadline-exceeded") {
    return "Connection issue. Please check your network and try again.";
  }
  if (code === "not-found") {
    return "This group or message is no longer available.";
  }
  if (isFirestoreAssertionError(err)) {
    return "Sync connection was interrupted. Reconnect to resume messaging.";
  }
  return fallback;
}

function clearTypingTimersForKey(key: string): void {
  const pending = pendingGroupTypingTimers.get(key);
  if (pending !== undefined) {
    window.clearTimeout(pending);
    pendingGroupTypingTimers.delete(key);
  }
  const idle = idleGroupTypingTimers.get(key);
  if (idle !== undefined) {
    window.clearTimeout(idle);
    idleGroupTypingTimers.delete(key);
  }
}

const prevLiveGroupIds = new Map<string, Set<string>>();

function clearGroupLocalState(groupId: string): void {
  const keyPrefix = `${groupId}:`;
  for (const k of Array.from(groupKeyCache.keys())) {
    if (k === groupId || k.startsWith(keyPrefix)) groupKeyCache.delete(k);
  }
  groupPreviewDecryptCache.delete(groupId);
  groupMessageDecryptCache.delete(groupId);
  const healPrefix = `${groupId}:`;
  for (const k of Array.from(healedGroupPreviewKeys.keys())) {
    if (k.startsWith(healPrefix)) healedGroupPreviewKeys.delete(k);
  }
  const typingSuffix = `:${groupId}`;
  for (const k of Array.from(pendingGroupTypingTimers.keys())) {
    if (k.endsWith(typingSuffix)) clearTypingTimersForKey(k);
  }
  for (const k of Array.from(idleGroupTypingTimers.keys())) {
    if (k.endsWith(typingSuffix)) clearTypingTimersForKey(k);
  }
  for (const k of Array.from(lastGroupTypingWrite.keys())) {
    if (k.endsWith(typingSuffix)) lastGroupTypingWrite.delete(k);
  }
  for (const k of Array.from(lastGroupDeliveredAt.keys())) {
    if (k.endsWith(typingSuffix)) lastGroupDeliveredAt.delete(k);
  }
  for (const k of Array.from(lastGroupReadAtSent.keys())) {
    if (k.endsWith(typingSuffix)) lastGroupReadAtSent.delete(k);
  }
  for (const k of Array.from(lastGroupPrivateSeenSent.keys())) {
    if (k.endsWith(typingSuffix)) lastGroupPrivateSeenSent.delete(k);
  }
  for (const [k, t] of Array.from(pendingGroupDeliveredTimers.entries())) {
    if (k.endsWith(typingSuffix)) {
      window.clearTimeout(t);
      pendingGroupDeliveredTimers.delete(k);
    }
  }
}

export function clearGroupRuntimeCaches(): void {
  groupKeyCache.clear();
  groupProfileCache.clear();
  groupPreviewDecryptCache.clear();
  groupMessageDecryptCache.clear();
  healedGroupPreviewKeys.clear();
  prevLiveGroupIds.clear();
  for (const timer of pendingGroupTypingTimers.values()) {
    window.clearTimeout(timer);
  }
  pendingGroupTypingTimers.clear();
  for (const timer of idleGroupTypingTimers.values()) {
    window.clearTimeout(timer);
  }
  idleGroupTypingTimers.clear();
  lastGroupTypingWrite.clear();
  lastGroupDeliveredAt.clear();
  lastGroupReadAtSent.clear();
  lastGroupPrivateSeenSent.clear();
  for (const timer of pendingGroupDeliveredTimers.values()) {
    window.clearTimeout(timer);
  }
  pendingGroupDeliveredTimers.clear();
}

registerLogoutHook(() => {
  clearGroupRuntimeCaches();
});

async function commitDeleteBatches(
  refs: DocumentReference[],
  opts?: { toleratePermissionDenied?: boolean }
): Promise<void> {
  if (refs.length === 0) return;
  const toleratePerm = Boolean(opts?.toleratePermissionDenied);
  for (let i = 0; i < refs.length; i += MAX_DELETE_BATCH_SIZE) {
    const chunk = refs.slice(i, i + MAX_DELETE_BATCH_SIZE);
    try {
      const batch = writeBatch(db);
      for (const ref of chunk) batch.delete(ref);
      await batch.commit();
    } catch (err) {
      if (!toleratePerm || !isPermissionDeniedError(err)) {
        throw err;
      }
      const results = await Promise.all(
        chunk.map(async (ref) => {
          try {
            await deleteDoc(ref);
            return null;
          } catch (docErr) {
            if (isPermissionDeniedError(docErr) && toleratePerm) {
              return null;
            }
            return docErr;
          }
        })
      );
      const firstFatal = results.find((r) => r !== null);
      if (firstFatal !== undefined) {
        throw firstFatal;
      }
    }
  }
}

function setCachedGroupProfile(uid: string, profile: PublicProfile): void {
  if (groupProfileCache.has(uid)) {
    groupProfileCache.delete(uid);
  }
  groupProfileCache.set(uid, { profile, fetchedAt: Date.now() });
  while (groupProfileCache.size > MAX_GROUP_PROFILE_CACHE) {
    const oldestKey = groupProfileCache.keys().next().value;
    if (oldestKey === undefined) break;
    groupProfileCache.delete(oldestKey);
  }
}

async function getCachedGroupProfile(
  uid: string,
  knownProfiles?: Record<string, PublicProfile>
): Promise<PublicProfile | null> {
  const known = knownProfiles?.[uid];
  if (known?.identityPubKey) {
    setCachedGroupProfile(uid, known);
    return known;
  }
  const cached = groupProfileCache.get(uid);
  if (cached && Date.now() - cached.fetchedAt < GROUP_PROFILE_TTL_MS) {
    return cached.profile;
  }
  const fetched = await getPublicProfile(uid).catch(() => null);
  if (fetched) {
    setCachedGroupProfile(uid, fetched);
    return fetched;
  }
  return cached?.profile ?? null;
}

function formatShortTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function toEpochMs(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object" && "toMillis" in val) {
    const ms = (val as { toMillis?: () => number }).toMillis?.();
    if (typeof ms === "number" && Number.isFinite(ms)) return ms;
  }
  return null;
}

async function importRawGroupKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    raw as BufferSource,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function groupEnvelopeCacheKey(groupId: string, wrapped: WrappedGroupMemberKey): string {
  return `${groupId}:${wrapped.fromUid}:${wrapped.iv}:${wrapped.ct}`;
}

async function encodeGroupKeyEnvelope(
  wrapKey: CryptoKey,
  payload: GroupKeyPayload
): Promise<EncryptedEnvelope> {
  if (!payload.groupId || !payload.targetUid || !payload.fromUid) {
    throw new Error("Group key envelope is missing required binding metadata.");
  }
  const prev = Array.isArray(payload.prev) ? payload.prev.slice(-MAX_PREV_GROUP_KEYS) : [];
  for (let keep = prev.length; keep >= 0; keep -= 1) {
    const trimmedPrev = keep > 0 ? prev.slice(-keep) : [];
    const candidate: GroupKeyPayload = {
      k: payload.k,
      ...(trimmedPrev.length > 0 ? { prev: trimmedPrev } : {}),
      groupId: payload.groupId,
      targetUid: payload.targetUid,
      fromUid: payload.fromUid,
      ...(payload.epoch ? { epoch: payload.epoch } : {}),
    };
    const env = await encryptJsonPayload(wrapKey, candidate);
    if (env.ct.length <= 1024) return env;
  }
  throw new Error("Group key envelope exceeded maximum allowed encrypted size.");
}

async function decryptJsonWithGroupKeys<T>(keys: ResolvedGroupKeys, env: EncryptedEnvelope): Promise<T> {
  let lastErr: unknown;
  for (const key of keys.all) {
    try {
      return await decryptJsonPayload<T>(key, env);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Could not decrypt group message.");
}

async function decryptBytesWithGroupKeys(keys: ResolvedGroupKeys, iv: string, ct: string): Promise<ArrayBuffer> {
  let lastErr: unknown;
  for (const key of keys.all) {
    try {
      return await decryptBytes(key, iv, ct);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Could not decrypt group attachment.");
}

async function importResolvedGroupKeys(payload: GroupKeyPayload): Promise<ResolvedGroupKeys> {
  const raw = base64ToBytes(payload.k);
  const current = await importRawGroupKey(raw);
  raw.fill(0);
  const prevB64 = Array.isArray(payload.prev)
    ? payload.prev.filter((x): x is string => typeof x === "string" && x.length >= 40 && x.length <= 64).slice(-MAX_PREV_GROUP_KEYS)
    : [];
  const all: CryptoKey[] = [current];
  for (const pB64 of [...prevB64].reverse()) {
    try {
      const pRaw = base64ToBytes(pB64);
      if (pRaw.byteLength === 32) {
        all.push(await importRawGroupKey(pRaw));
      }
      pRaw.fill(0);
    } catch {
      // skip invalid historical key entry
    }
  }
  return {
    current,
    all,
    rawCurrentB64: payload.k,
    rawPrevB64: prevB64,
    epoch: typeof payload.epoch === "number" && Number.isFinite(payload.epoch) && payload.epoch >= 1 ? Math.floor(payload.epoch) : 1,
  };
}

async function resolveMyGroupKeyBundle(
  myUid: string,
  vaultKey: CryptoKey,
  groupId: string,
  wrapped: WrappedGroupMemberKey | null
): Promise<ResolvedGroupKeys | null> {
  if (!wrapped) return null;
  const cacheKey = groupEnvelopeCacheKey(groupId, wrapped);
  const cached = groupKeyCache.get(cacheKey);
  if (cached) return cached;

  let payload: GroupKeyPayload;
  if (wrapped.fromUid === myUid) {
    // Self-wrapped using vaultKey
    payload = await decryptJsonPayload<GroupKeyPayload>(vaultKey, {
      v: 1,
      alg: "AES-GCM-256",
      iv: wrapped.iv,
      ct: wrapped.ct,
    });
  } else {
    const [{ pair, publicJwk }, fromProfile] = await Promise.all([
      ensureVaultIdentityKeyPair(myUid, vaultKey),
      getCachedGroupProfile(wrapped.fromUid),
    ]);
    if (!fromProfile?.identityPubKey) return null;
    const tofu = await checkOrPinPeerKey(myUid, wrapped.fromUid, fromProfile.identityPubKey);
    if (tofu.status === "changed") {
      throw new Error(
        `@${fromProfile.username}'s encryption key changed. Verify their safety number before unlocking new group keys.`
      );
    }
    const pairConvId = getConversationId(myUid, wrapped.fromUid);
    const pairKey = await deriveConversationSharedKey(
      pair.privateKey,
      fromProfile.identityPubKey,
      pairConvId,
      `${publicJwk.x}:${publicJwk.y}`
    );
    payload = await decryptJsonPayload<GroupKeyPayload>(pairKey, {
      v: 1,
      alg: "AES-GCM-256",
      iv: wrapped.iv,
      ct: wrapped.ct,
    });
  }

  if (payload.groupId && payload.groupId !== groupId) {
    throw new Error("Group key envelope does not match this group.");
  }
  if (payload.targetUid && payload.targetUid !== myUid) {
    throw new Error("Group key envelope is not addressed to this account.");
  }
  if (payload.fromUid && payload.fromUid !== wrapped.fromUid) {
    throw new Error("Group key envelope sender mismatch.");
  }
  if (typeof payload.k !== "string" || !payload.k) {
    throw new Error("Group key envelope is invalid.");
  }

  const resolved = await importResolvedGroupKeys(payload);
  groupKeyCache.set(cacheKey, resolved);
  return resolved;
}

async function resolveMyGroupKey(
  myUid: string,
  vaultKey: CryptoKey,
  groupId: string,
  wrapped: WrappedGroupMemberKey | null
): Promise<CryptoKey | null> {
  const bundle = await resolveMyGroupKeyBundle(myUid, vaultKey, groupId, wrapped);
  return bundle?.current ?? null;
}

export async function createEncryptedGroup(
  myUid: string,
  vaultKey: CryptoKey,
  memberUidsInput: string[],
  customName: string,
  knownProfiles?: Record<string, PublicProfile>
): Promise<{ id: string; summary: GroupSummary }> {
  const uniqueMembers = Array.from(new Set([myUid, ...memberUidsInput.filter(Boolean)]));
  if (uniqueMembers.length < 2) {
    throw new Error("Select at least one friend to start a group.");
  }
  if (uniqueMembers.length > 5) {
    throw new Error("Groups support up to 5 members.");
  }

  const { pair, publicJwk } = await ensureVaultIdentityKeyPair(myUid, vaultKey);
  const myKeySig = `${publicJwk.x}:${publicJwk.y}`;
  const groupId = `grp_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const rawGroupBytes = new Uint8Array(32);
  crypto.getRandomValues(rawGroupBytes);
  const rawGroupB64 = bytesToBase64(rawGroupBytes);

  const memberKeys: Record<string, WrappedGroupMemberKey> = {};
  const memberProfiles: Record<string, PublicProfile> = {};
  const memberNames: string[] = [];

  try {
    // Wrap every member key in parallel for near-instant group creation
    const wrappedResults = await Promise.all(
      uniqueMembers.map(async (memberUid) => {
        if (memberUid === myUid) {
          const env = await encodeGroupKeyEnvelope(vaultKey, {
            k: rawGroupB64,
            groupId,
            targetUid: memberUid,
            fromUid: myUid,
            epoch: 1,
          });
          return { memberUid, env: { ...env, fromUid: myUid }, profile: null as PublicProfile | null };
        }
        const profile = await getCachedGroupProfile(memberUid, knownProfiles);
        if (!profile?.identityPubKey) {
          return {
            memberUid,
            missingName: profile?.username || "member",
            env: null as WrappedGroupMemberKey | null,
            profile: null as PublicProfile | null,
          };
        }
        const tofu = await checkOrPinPeerKey(myUid, memberUid, profile.identityPubKey);
        if (tofu.status === "changed") {
          throw new Error(
            `@${profile.username}'s encryption key changed. Verify their safety number in your DM first.`
          );
        }
        const pairConvId = getConversationId(myUid, memberUid);
        const pairKey = await deriveConversationSharedKey(
          pair.privateKey,
          profile.identityPubKey,
          pairConvId,
          myKeySig
        );
        const env = await encodeGroupKeyEnvelope(pairKey, {
          k: rawGroupB64,
          groupId,
          targetUid: memberUid,
          fromUid: myUid,
          epoch: 1,
        });
        return { memberUid, env: { ...env, fromUid: myUid }, profile };
      })
    );

    const missingUsers = wrappedResults
      .filter((r) => !r.env)
      .map((r) => `@${"missingName" in r ? r.missingName : "user"}`);
    if (missingUsers.length > 0) {
      throw new Error(
        `${missingUsers.join(", ")} ${missingUsers.length === 1 ? "hasn't" : "haven't"} set up encrypted chat yet.`
      );
    }

    for (const r of wrappedResults) {
      if (r.env) memberKeys[r.memberUid] = r.env;
      if (r.profile) {
        memberProfiles[r.memberUid] = r.profile;
        memberNames.push(r.profile.username);
      }
    }

    const groupName = (
      customName.trim() ||
      memberNames.slice(0, 3).join(", ") ||
      "New Group"
    ).slice(0, 48);
    const now = Date.now();

    await setDoc(doc(db, "groups", groupId), {
      id: groupId,
      name: groupName,
      creatorUid: myUid,
      memberUids: uniqueMembers,
      memberKeys,
      lastMessageAt: now,
      lastMessageId: null,
      lastMessageSenderUid: null,
      lastMessagePreview: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (memberKeys[myUid]) {
      const imported = await importRawGroupKey(rawGroupBytes);
      groupKeyCache.set(groupEnvelopeCacheKey(groupId, memberKeys[myUid]), {
        current: imported,
        all: [imported],
        rawCurrentB64: rawGroupB64,
        rawPrevB64: [],
        epoch: 1,
      });
    }

    return {
      id: groupId,
      summary: {
        id: groupId,
        name: groupName,
        creatorUid: myUid,
        memberUids: uniqueMembers,
        memberProfiles,
        lastMessageAt: now,
        lastMessageId: null,
        lastMessageSenderUid: null,
        lastMessagePreviewText: null,
        myWrappedKey: memberKeys[myUid] ?? null,
      },
    };
  } finally {
    rawGroupBytes.fill(0);
  }
}

export function subscribeGroups(
  myUid: string,
  vaultKey: CryptoKey,
  onUpdate: (groups: GroupSummary[]) => void,
  onError?: (msg: string) => void
): Unsubscribe {
  const q = query(
    collection(db, "groups"),
    where("memberUids", "array-contains", myUid)
  );
  let disposed = false;
  let seq = 0;

  const unsub = onSnapshot(
    q,
    { includeMetadataChanges: true },
    async (snap) => {
      const mySeq = (seq += 1);
      const liveIds = new Set<string>();
      const list = await Promise.all(
        snap.docs.map(async (dSnap): Promise<GroupSummary> => {
          liveIds.add(dSnap.id);
          const d = dSnap.data();
          const memberUids = Array.isArray(d.memberUids)
            ? (d.memberUids as string[])
            : [];
          const rawKeys = (d.memberKeys && typeof d.memberKeys === "object"
            ? d.memberKeys
            : {}) as Record<string, WrappedGroupMemberKey>;
          const myWrappedKey = rawKeys[myUid] ?? null;
          const lastMessageId =
            typeof d.lastMessageId === "string" ? d.lastMessageId : null;

          const memberProfiles: Record<string, PublicProfile> = {};
          const [_, previewText] = await Promise.all([
            Promise.all(
              memberUids.map(async (uid) => {
                if (uid === myUid) return;
                const p = await getCachedGroupProfile(uid);
                if (p) memberProfiles[uid] = p;
              })
            ),
            (async (): Promise<string | null> => {
              const previewEnv = d.lastMessagePreview;
              if (!isEncryptedEnvelope(previewEnv) || !myWrappedKey) {
                groupPreviewDecryptCache.delete(dSnap.id);
                return null;
              }
              const cacheSig = `${lastMessageId ?? ""}:${previewEnv.iv}:${previewEnv.ct}`;
              const keySig = `${myWrappedKey.fromUid}:${myWrappedKey.iv}:${myWrappedKey.ct}`;
              const cached = groupPreviewDecryptCache.get(dSnap.id);
              if (cached && cached.sig === cacheSig && cached.keySig === keySig) {
                return cached.text;
              }
              let gKeys: ResolvedGroupKeys | null = null;
              try {
                gKeys = await resolveMyGroupKeyBundle(myUid, vaultKey, dSnap.id, myWrappedKey);
              } catch {
                return cached && cached.sig === cacheSig && cached.keySig === keySig
                  ? cached.text
                  : null;
              }
              if (!gKeys) {
                return cached && cached.sig === cacheSig && cached.keySig === keySig
                  ? cached.text
                  : null;
              }
              try {
                const p = await decryptJsonWithGroupKeys<{ text?: string }>(gKeys, previewEnv);
                const text = typeof p.text === "string" ? p.text : null;
                groupPreviewDecryptCache.set(dSnap.id, { sig: cacheSig, keySig, text });
                return text;
              } catch {
                // Do not permanently cache transient decrypt errors.
                return "Encrypted message";
              }
            })(),
          ]);

          return {
            id: dSnap.id,
            name: typeof d.name === "string" && d.name.trim() ? d.name : "Group",
            creatorUid: typeof d.creatorUid === "string" ? d.creatorUid : "",
            memberUids,
            memberProfiles,
            lastMessageAt: typeof d.lastMessageAt === "number" ? d.lastMessageAt : 0,
            lastMessageId,
            lastMessageSenderUid:
              typeof d.lastMessageSenderUid === "string" ? d.lastMessageSenderUid : null,
            lastMessagePreviewText: previewText,
            myWrappedKey,
            typing:
              d.typing && typeof d.typing === "object"
                ? (d.typing as Record<string, number>)
                : {},
            lastReadAt:
              d.lastReadAt && typeof d.lastReadAt === "object"
                ? (d.lastReadAt as Record<string, number>)
                : {},
            lastDeliveredAt:
              d.lastDeliveredAt && typeof d.lastDeliveredAt === "object"
                ? (d.lastDeliveredAt as Record<string, number>)
                : {},
          };
        })
      );

      if (disposed || mySeq !== seq) return;
      if (!snap.metadata.fromCache) {
        const prevIds = prevLiveGroupIds.get(myUid);
        if (prevIds) {
          for (const oldId of prevIds) {
            if (!liveIds.has(oldId)) {
              clearGroupLocalState(oldId);
            }
          }
        }
        prevLiveGroupIds.set(myUid, new Set(liveIds));
        for (const cachedGroupId of Array.from(groupPreviewDecryptCache.keys())) {
          if (!liveIds.has(cachedGroupId)) {
            clearGroupLocalState(cachedGroupId);
          }
        }
        // Background delivery receipts: mark groups delivered immediately whenever an online
        // member receives a newer group message from someone else (even outside the chat view).
        for (const g of list) {
          const myDelivered = g.lastDeliveredAt?.[myUid] ?? 0;
          if (
            g.lastMessageAt > 0 &&
            g.lastMessageSenderUid !== myUid &&
            g.lastMessageAt > myDelivered
          ) {
            scheduleGroupDeliveryAck(myUid, g.id, g.lastMessageAt);
          }
        }
      }
      list.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      onUpdate(list);
    },
    (err) => {
      if (import.meta.env.DEV) {
        console.warn("[NexusGroup] subscribeGroups failed:", err);
      }
      if (!disposed) {
        onError?.(formatGroupError(err, "Could not load your groups right now."));
      }
    }
  );

  return () => {
    disposed = true;
    unsub();
  };
}

export function subscribeGroupMessages(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  onUpdate: (messages: GroupMessage[]) => void,
  onError: (msg: string) => void
): Unsubscribe {
  const q = query(
    collection(db, "groups", group.id, "messages"),
    orderBy("createdAt", "asc")
  );
  let disposed = false;
  let seq = 0;

  const unsub = onSnapshot(
    q,
    { includeMetadataChanges: true },
    async (snap) => {
      const mySeq = (seq += 1);
      let unlockError: unknown = null;
      const gKeyBundle = await resolveMyGroupKeyBundle(
        myUid,
        vaultKey,
        group.id,
        group.myWrappedKey
      ).catch((err) => {
        unlockError = err;
        return null;
      });
      if (!gKeyBundle) {
        if (!disposed && mySeq === seq) {
          const msg =
            unlockError instanceof Error && unlockError.message.includes("encryption key changed")
              ? unlockError.message
              : "Could not unlock this encrypted group.";
          onError(msg);
        }
        return;
      }

      const keySig = group.myWrappedKey
        ? `${group.myWrappedKey.fromUid}:${group.myWrappedKey.iv}:${group.myWrappedKey.ct}`
        : "cached";
      let perGroupCache = groupMessageDecryptCache.get(group.id);
      if (!perGroupCache) {
        perGroupCache = new Map();
        groupMessageDecryptCache.set(group.id, perGroupCache);
      }

      const liveIds = new Set<string>();
      const items: GroupMessage[] = [];
      for (const mDoc of snap.docs) {
        liveIds.add(mDoc.id);
        const d = mDoc.data();
        const env = { v: d.v, alg: d.alg, iv: d.iv, ct: d.ct };
        if (!isEncryptedEnvelope(env)) continue;

        let payload: CachedGroupMessagePayload | null = null;
        const cached = perGroupCache.get(mDoc.id);
        if (cached && cached.iv === env.iv && cached.ct === env.ct && cached.keySig === keySig) {
          payload = cached;
        } else {
          try {
            const decrypted = await decryptJsonWithGroupKeys<{
              text: string;
              timestamp?: string;
              createdAtMs?: number;
              editedAt?: number;
              replyTo?: ReplyRef;
              attachments?: AttachmentMeta[];
            }>(gKeyBundle, env);
            payload = {
              iv: env.iv,
              ct: env.ct,
              keySig,
              text: typeof decrypted.text === "string" ? decrypted.text : "",
              timestamp: decrypted.timestamp,
              createdAtMs: decrypted.createdAtMs,
              editedAt: decrypted.editedAt,
              replyTo: decrypted.replyTo,
              attachments: Array.isArray(decrypted.attachments) ? decrypted.attachments : undefined,
            };
            perGroupCache.set(mDoc.id, payload);
          } catch {
            // skip unreadable message
          }
        }

        if (!payload) continue;
        const createdAtMs =
          getMessageCreatedMs({ createdAtMs: payload.createdAtMs, id: mDoc.id }) ??
          toEpochMs(d.createdAt) ??
          Date.now();
        items.push({
          id: mDoc.id,
          groupId: group.id,
          authorUid: typeof d.authorUid === "string" ? d.authorUid : "",
          text: payload.text,
          timestamp: payload.timestamp || formatShortTime(createdAtMs),
          createdAtMs,
          editedAt: typeof d.editedAt === "number" ? d.editedAt : payload.editedAt,
          pinned: Boolean(d.pinned),
          replyTo: payload.replyTo,
          attachments: payload.attachments,
          deliveryStatus: mDoc.metadata.hasPendingWrites ? "sending" : "synced",
        });
      }

      if (disposed || mySeq !== seq) return;
      if (!snap.metadata.fromCache) {
        for (const cachedId of Array.from(perGroupCache.keys())) {
          if (!liveIds.has(cachedId)) {
            perGroupCache.delete(cachedId);
          }
        }
      }
      onUpdate(items);
    },
    (err) => {
      if (import.meta.env.DEV) {
        console.warn("[NexusGroup] subscribeGroupMessages failed:", err);
      }
      if (!disposed) {
        onError(formatGroupError(err, "Could not load group messages."));
      }
    }
  );

  return () => {
    disposed = true;
    unsub();
  };
}

export async function sendGroupMessage(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  text: string,
  replyTo?: ReplyRef,
  onOptimistic?: (msg: GroupMessage) => void,
  attachments?: AttachmentMeta[],
  opts?: { clientMessageId?: string; isRetry?: boolean; createdAtMs?: number; timestamp?: string }
): Promise<string> {
  const trimmed = text.trim();
  const hasAtt = Boolean(attachments && attachments.length > 0);
  if (!trimmed && !hasAtt) return "";
  if (trimmed.length > MAX_GROUP_TEXT_LENGTH) {
    throw new Error(`Message exceeds the ${MAX_GROUP_TEXT_LENGTH.toLocaleString()} character limit.`);
  }
  const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKey) throw new Error("Could not unlock this encrypted group.");

  const now = Math.floor(Date.now());
  const msgCreatedAtMs = opts?.createdAtMs ?? now;
  const msgId = opts?.clientMessageId || `${msgCreatedAtMs}-${crypto.randomUUID().slice(0, 8)}`;
  const timestamp = opts?.timestamp || formatShortTime(msgCreatedAtMs);
  onOptimistic?.({
    id: msgId,
    groupId: group.id,
    authorUid: myUid,
    text: trimmed,
    timestamp,
    createdAtMs: msgCreatedAtMs,
    replyTo,
    attachments,
    deliveryStatus: "sending",
  });
  if (opts?.isRetry && opts?.clientMessageId) {
    const existing = await getDoc(doc(db, "groups", group.id, "messages", msgId));
    if (existing.exists()) return msgId;
  }
  const previewText = trimmed
    ? trimmed.slice(0, 96)
    : attachments
      ? describeAttachmentListPreview(attachments)
      : "Attachment";
  const [msgEnv, prevEnv]: [EncryptedEnvelope, EncryptedEnvelope] = await Promise.all([
    encryptJsonPayload(gKey, {
      id: msgId,
      text: trimmed,
      timestamp,
      createdAtMs: msgCreatedAtMs,
      ...(replyTo ? { replyTo } : {}),
      ...(hasAtt ? { attachments } : {}),
    }),
    encryptJsonPayload(gKey, {
      text: previewText,
      senderUid: myUid,
    }),
  ]);

  // Cancel queued typing timers before committing (Case A rules forbid `typing` inside message meta updates).
  clearGroupTypingState(myUid, group.id);
  const batch = writeBatch(db);
  batch.set(doc(db, "groups", group.id, "messages", msgId), {
    ...msgEnv,
    authorUid: myUid,
    pinned: false,
    editedAt: null,
    clientUpdatedAt: now,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(db, "groups", group.id), {
    lastMessageAt: now,
    lastMessageId: msgId,
    lastMessageSenderUid: myUid,
    lastMessagePreview: prevEnv,
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
  triggerRemoteGroupPush({ groupId: group.id, messageId: msgId, sentAtMs: now });
  return msgId;
}

export async function editGroupMessage(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  existing: GroupMessage,
  newText: string
): Promise<void> {
  if (existing.authorUid !== myUid) throw new Error("You can only edit your own messages.");
  if (!canEditMessage(existing)) {
    throw new Error("Messages can only be edited within 15 minutes of sending.");
  }
  const trimmed = newText.trim();
  if (!trimmed && !(existing.attachments && existing.attachments.length > 0)) {
    throw new Error("Message cannot be empty.");
  }
  if (trimmed.length > MAX_GROUP_TEXT_LENGTH) {
    throw new Error(`Message exceeds the ${MAX_GROUP_TEXT_LENGTH.toLocaleString()} character limit.`);
  }
  const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKey) throw new Error("Could not unlock this encrypted group.");
  const now = Math.floor(Date.now());
  const env = await encryptJsonPayload(gKey, {
    id: existing.id,
    text: trimmed,
    timestamp: existing.timestamp,
    createdAtMs: existing.createdAtMs,
    editedAt: now,
    ...(existing.replyTo ? { replyTo: existing.replyTo } : {}),
    ...(existing.attachments?.length ? { attachments: existing.attachments } : {}),
  });
  await updateDoc(doc(db, "groups", group.id, "messages", existing.id), {
    iv: env.iv,
    ct: env.ct,
    editedAt: now,
    clientUpdatedAt: now,
    updatedAt: serverTimestamp(),
  });
  // Keep sidebar preview in sync if the edited message is still the latest message.
  try {
    const previewText = trimmed
      ? trimmed.slice(0, 96)
      : existing.attachments
        ? describeAttachmentListPreview(existing.attachments)
        : "Attachment";
    const prevEnv = await encryptJsonPayload(gKey, { text: previewText, senderUid: myUid });
    const groupRef = doc(db, "groups", group.id);
    await runTransaction(db, async (tx) => {
      const gSnap = await tx.get(groupRef);
      if (gSnap.exists() && gSnap.data()?.lastMessageId === existing.id) {
        tx.update(groupRef, {
          lastMessagePreview: prevEnv,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch {
    // Non-fatal sidebar preview refresh
  }
}

/**
 * Repairs `groups/{groupId}` sidebar metadata when `lastMessageId` points to a
 * deleted message. Never touches live messages (`oldMsgSnap.exists()`).
 *
 * `firestore.rules` Case A (`isValidGroupMissingLastMessageUpdate`) permits clearing
 * to `null` or rolling back to another member's surviving message when `prev.lastMessageId`
 * is missing. If an older deployed ruleset still returns `permission-denied`, the error
 * is backed off for 60s instead of permanently suppressed for the session so newly
 * deployed rules recover automatically.
 */
export async function healStaleGroupPreview(
  myUid: string,
  groupId: string,
  expectedLastMessageId: string,
  vaultKey?: CryptoKey,
  myWrappedKey?: WrappedGroupMemberKey | null
): Promise<boolean> {
  if (!myUid || !groupId || !expectedLastMessageId) return false;
  const dedupeKey = `${groupId}:${expectedLastMessageId}`;
  const prevState = healedGroupPreviewKeys.get(dedupeKey);
  if (prevState?.status === "healed") return false;
  if (prevState?.status === "denied" && Date.now() - prevState.at < HEAL_DENIED_BACKOFF_MS) {
    return false;
  }

  try {
    const groupRef = doc(db, "groups", groupId);
    const [groupSnap, oldMsgSnap] = await Promise.all([
      getDoc(groupRef),
      getDoc(doc(db, "groups", groupId, "messages", expectedLastMessageId)),
    ]);
    if (!groupSnap.exists()) return false;
    if (groupSnap.data()?.lastMessageId !== expectedLastMessageId) return false;
    if (oldMsgSnap.exists()) return false;
    healedGroupPreviewKeys.set(dedupeKey, { status: "healed", at: Date.now() });

    const latestSnap = await getDocs(
      query(
        collection(db, "groups", groupId, "messages"),
        orderBy("createdAt", "desc"),
        limit(1)
      )
    );

    if (latestSnap.empty) {
      await updateDoc(groupRef, {
        lastMessageId: null,
        lastMessageSenderUid: null,
        lastMessagePreview: null,
        lastMessageAt: 0,
        updatedAt: serverTimestamp(),
      });
      groupPreviewDecryptCache.delete(groupId);
      return true;
    }

    const latestDoc = latestSnap.docs[0];
    const latestData = latestDoc.data();
    const authorUid = typeof latestData.authorUid === "string" ? latestData.authorUid : "";
    if (!authorUid) {
      await updateDoc(groupRef, {
        lastMessageId: null,
        lastMessageSenderUid: null,
        lastMessagePreview: null,
        lastMessageAt: 0,
        updatedAt: serverTimestamp(),
      });
      groupPreviewDecryptCache.delete(groupId);
      return true;
    }

    let lastMessageAt = toEpochMs(latestData.createdAt) ?? Math.floor(Date.now());
    let lastMessagePreview: EncryptedEnvelope | null = null;

    const gKey =
      (vaultKey
        ? await resolveMyGroupKey(myUid, vaultKey, groupId, myWrappedKey ?? null).catch(() => null)
        : null) ??
      Array.from(groupKeyCache.entries()).find(
        ([k]) => k === groupId || k.startsWith(`${groupId}:`)
      )?.[1]?.current ??
      null;

    if (gKey) {
      try {
        const env = { v: latestData.v, alg: latestData.alg, iv: latestData.iv, ct: latestData.ct };
        if (isEncryptedEnvelope(env)) {
          const payload = await decryptJsonPayload<{
            text?: string;
            createdAtMs?: number;
            attachments?: AttachmentMeta[];
          }>(gKey, env);
          const resolvedMs = getMessageCreatedMs({
            createdAtMs: payload.createdAtMs,
            id: latestDoc.id,
          });
          if (resolvedMs !== null && resolvedMs > 0) {
            lastMessageAt = Math.floor(resolvedMs);
          }
          const trimmed = typeof payload.text === "string" ? payload.text.trim() : "";
          const pText = trimmed
            ? trimmed.slice(0, 96)
            : payload.attachments?.length
              ? describeAttachmentListPreview(payload.attachments)
              : "Attachment";
          lastMessagePreview = await encryptJsonPayload(gKey, {
            text: pText,
            senderUid: authorUid,
          });
        }
      } catch {
        // Fallback: roll back ID/timestamp with null preview rather than stale deleted text.
      }
    }

    await updateDoc(groupRef, {
      lastMessageId: latestDoc.id,
      lastMessageSenderUid: authorUid,
      lastMessagePreview,
      lastMessageAt: Math.max(0, Math.floor(lastMessageAt)),
      updatedAt: serverTimestamp(),
    });
    groupPreviewDecryptCache.delete(groupId);
    return true;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      healedGroupPreviewKeys.set(dedupeKey, { status: "denied", at: Date.now() });
    } else {
      healedGroupPreviewKeys.delete(dedupeKey);
    }
    if (import.meta.env.DEV) {
      console.warn("[NexusGroup] Could not reconcile stale group preview:", err);
    }
    return false;
  }
}

export async function deleteGroupMessage(
  myUid: string,
  groupId: string,
  msg: GroupMessage,
  vaultKey?: CryptoKey,
  myWrappedKey?: WrappedGroupMemberKey | null,
  opts?: { isCreator?: boolean }
): Promise<void> {
  const isOwn = msg.authorUid === myUid;
  if (!isOwn) {
    if (!opts?.isCreator) {
      throw new Error("You can only delete your own messages.");
    }
    const groupSnap = await getDoc(doc(db, "groups", groupId));
    if (!groupSnap.exists() || groupSnap.data()?.creatorUid !== myUid) {
      throw new Error("Only the group creator can delete another member's message.");
    }
  }
  // Atomically batch-delete all reactions alongside the parent message BEFORE cleaning up media
  // so a failed delete never leaves live messages pointing to wiped attachments.
  const msgRef = doc(db, "groups", groupId, "messages", msg.id);
  const myReactRef = doc(db, "groups", groupId, "messages", msg.id, "reactions", myUid);
  const reactionsSnap = await getDocs(
    collection(db, "groups", groupId, "messages", msg.id, "reactions")
  ).catch(() => null);

  let reactionRefs: DocumentReference[] = [];
  if (reactionsSnap && !reactionsSnap.empty) {
    reactionRefs = reactionsSnap.docs.map((d) => d.ref);
  } else if (!reactionsSnap) {
    const rSnap = await getDoc(myReactRef).catch(() => null);
    if (rSnap?.exists()) reactionRefs = [myReactRef];
  }

  const atomicReactionRefs = reactionRefs.slice(0, MAX_DELETE_BATCH_SIZE);
  const overflowReactionRefs = reactionRefs.slice(MAX_DELETE_BATCH_SIZE);
  if (overflowReactionRefs.length > 0) {
    await commitDeleteBatches(overflowReactionRefs, {
      toleratePermissionDenied: true,
    }).catch(() => undefined);
  }

  try {
    const batch = writeBatch(db);
    for (const rRef of atomicReactionRefs) batch.delete(rRef);
    batch.delete(msgRef);
    await batch.commit();
  } catch (err) {
    if (reactionRefs.length > 0 && isPermissionDeniedError(err)) {
      const rSnap = await getDoc(myReactRef).catch(() => null);
      if (rSnap?.exists()) {
        await deleteDoc(myReactRef).catch(() => undefined);
      }
      await deleteDoc(msgRef);
    } else {
      throw err;
    }
  }

  if (msg.attachments && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      if (!att.id) continue;
      try {
        await deleteCachedMediaBlob(myUid, groupMediaCacheKey(groupId, att.id)).catch(
          () => undefined
        );
        const mediaRef = doc(db, "groups", groupId, "media", att.id);
        const chunksSnap = await getDocs(
          collection(db, "groups", groupId, "media", att.id, "chunks")
        );
        await commitDeleteBatches(chunksSnap.docs.map((d) => d.ref), {
          toleratePermissionDenied: true,
        });
        await deleteDoc(mediaRef).catch(() => undefined);
      } catch {
        // Best-effort ciphertext cleanup after message deletion succeeded.
      }
    }
  }

  // Best-effort cleanup of caller-owned private note sub-doc.
  const myNoteRef = doc(db, "users", myUid, "group_notes", `${groupId}__${msg.id}`);
  await getDoc(myNoteRef)
    .then((noteSnap) => (noteSnap.exists() ? deleteDoc(myNoteRef).catch(() => undefined) : undefined))
    .catch(() => undefined);

  healedGroupPreviewKeys.delete(`${groupId}:${msg.id}`);
  groupPreviewDecryptCache.delete(groupId);
  await healStaleGroupPreview(myUid, groupId, msg.id, vaultKey, myWrappedKey).catch(
    () => undefined
  );
}

/**
 * Deletes a group owned by `myUid`, removing all subcollection docs (`chunks` before
 * `media`, all `reactions`, all `messages`, plus caller `group_notes` and `group_prefs`)
 * before deleting `groups/{groupId}`.
 *
 * `firestore.rules` permits `isGroupCreator(groupId)` to delete all group `messages`,
 * `reactions`, `media`, and `chunks`. Per-batch `permission-denied` fallback keeps
 * compatibility with older deployed rulesets, while unexpected non-`permission-denied`
 * cleanup errors abort before deleting `groups/{groupId}` so docs are never permanently
 * orphaned.
 */
export async function deleteGroup(myUid: string, groupId: string): Promise<void> {
  if (!myUid || !groupId) {
    throw new Error("Could not delete this group.");
  }
  const groupRef = doc(db, "groups", groupId);
  let groupSnap;
  try {
    groupSnap = await getDoc(groupRef);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      throw new Error("This group is no longer available or you don't have permission to delete it.");
    }
    throw err;
  }
  if (!groupSnap.exists()) {
    clearGroupLocalState(groupId);
    return;
  }
  if (groupSnap.data()?.creatorUid !== myUid) {
    throw new Error("Only the group creator can delete this group.");
  }

  try {
    // 1. Delete ALL media chunks BEFORE parent media docs (preserves creator/uploader rules).
    const allMediaSnap = await getDocs(collection(db, "groups", groupId, "media"));
    if (!allMediaSnap.empty) {
      const chunkRefs: DocumentReference[] = [];
      for (const mediaDoc of allMediaSnap.docs) {
        await deleteCachedMediaBlob(myUid, groupMediaCacheKey(groupId, mediaDoc.id)).catch(
          () => undefined
        );
        const chunksSnap = await getDocs(
          collection(db, "groups", groupId, "media", mediaDoc.id, "chunks")
        );
        for (const cDoc of chunksSnap.docs) chunkRefs.push(cDoc.ref);
      }
      await commitDeleteBatches(chunkRefs, { toleratePermissionDenied: true });
      await commitDeleteBatches(
        allMediaSnap.docs.map((d) => d.ref),
        { toleratePermissionDenied: true }
      );
    }

    // 2. Delete ALL reactions across messages, then ALL messages in safe batches.
    const msgsSnap = await getDocs(collection(db, "groups", groupId, "messages"));
    if (!msgsSnap.empty) {
      const reactionRefs: DocumentReference[] = [];
      const CONCURRENCY = 20;
      for (let i = 0; i < msgsSnap.docs.length; i += CONCURRENCY) {
        const slice = msgsSnap.docs.slice(i, i + CONCURRENCY);
        const batchRefs = await Promise.all(
          slice.map(async (mDoc) => {
            const rSnap = await getDocs(
              collection(db, "groups", groupId, "messages", mDoc.id, "reactions")
            );
            return rSnap.docs.map((d) => d.ref);
          })
        );
        for (const refs of batchRefs) {
          for (const rRef of refs) reactionRefs.push(rRef);
        }
      }
      await commitDeleteBatches(reactionRefs, { toleratePermissionDenied: true });
      await commitDeleteBatches(
        msgsSnap.docs.map((d) => d.ref),
        { toleratePermissionDenied: true }
      );
    }

    // 3. Delete caller-owned private group notes and group prefs.
    const notesSnap = await getDocs(
      query(collection(db, "users", myUid, "group_notes"), where("convId", "==", groupId))
    );
    if (!notesSnap.empty) {
      await commitDeleteBatches(
        notesSnap.docs.map((d) => d.ref),
        { toleratePermissionDenied: true }
      );
    }
    await deleteDoc(doc(db, "users", myUid, "group_prefs", groupId)).catch((err) => {
      const code = getErrorCode(err);
      if (code !== "not-found" && code !== "permission-denied") {
        throw err;
      }
    });
  } catch (err) {
    if (import.meta.env.DEV) {
      console.warn("[NexusGroup] Aborting group delete due to cleanup failure:", err);
    }
    throw new Error(
      formatGroupError(err, "Could not finish removing group data. Please try again.")
    );
  }

  try {
    await deleteDoc(groupRef);
  } catch (err) {
    throw new Error(formatGroupError(err, "Could not delete this group right now."));
  }
  clearGroupLocalState(groupId);
}

export async function togglePinGroupMessage(
  groupId: string,
  msgId: string,
  pinned: boolean
): Promise<void> {
  await updateDoc(doc(db, "groups", groupId, "messages", msgId), {
    pinned,
    updatedAt: serverTimestamp(),
  });
}

export async function renameGroup(groupId: string, name: string): Promise<void> {
  const clean = name.trim().slice(0, 48);
  if (!clean) return;
  const ref = doc(db, "groups", groupId);
  let snap;
  try {
    snap = await getDoc(ref);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      throw new Error("This group is no longer available or you don't have permission to rename it.");
    }
    throw err;
  }
  if (!snap.exists()) return;
  await updateDoc(ref, { name: clean, updatedAt: serverTimestamp() });
}

function groupMediaCacheKey(groupId: string, mediaId: string): string {
  return `grp:${groupId}:${mediaId}`;
}

export async function uploadEncryptedGroupMedia(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  file: File,
  onProgress?: (pct: number) => void,
  extras?: { spoiler?: boolean; alt?: string }
): Promise<AttachmentMeta> {
  if (file.size <= 0) throw new Error(`"${file.name}" is empty.`);
  if (file.size > MAX_MEDIA_FILE_BYTES) {
    throw new Error(`"${file.name}" exceeds the 10 MB synced file limit.`);
  }
  const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKey) throw new Error("Could not unlock this encrypted group.");

  const { kind, language, mimeType } = classifyAttachment(file);
  const mediaId = `gmed_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const chunkCount = Math.max(1, Math.ceil(rawBytes.byteLength / MEDIA_CHUNK_BYTES));
  const mediaRef = doc(db, "groups", group.id, "media", mediaId);

  await setDoc(mediaRef, {
    uploaderUid: myUid,
    chunkCount,
    byteSize: rawBytes.byteLength,
    complete: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const uploadedChunkRefs: DocumentReference[] = [];
  try {
    for (let i = 0; i < chunkCount; i += 1) {
      const start = i * MEDIA_CHUNK_BYTES;
      const slice = rawBytes.subarray(start, Math.min(rawBytes.byteLength, start + MEDIA_CHUNK_BYTES));
      const { iv, ct } = await encryptBytes(gKey, slice);
      const chunkRef = doc(db, "groups", group.id, "media", mediaId, "chunks", String(i));
      uploadedChunkRefs.push(chunkRef);
      await setDoc(chunkRef, {
        index: i,
        iv,
        ct,
        createdAt: serverTimestamp(),
      });
      onProgress?.(Math.round(((i + 1) / chunkCount) * 100));
    }
    await updateDoc(mediaRef, {
      complete: true,
      updatedAt: serverTimestamp(),
    });
    await cacheEncryptedMediaBlob(myUid, groupMediaCacheKey(group.id, mediaId), vaultKey, rawBytes).catch(
      () => undefined
    );
  } catch (err) {
    // Delete chunk docs BEFORE mediaRef so isGroupMediaUploader() stays valid during cleanup.
    await commitDeleteBatches(uploadedChunkRefs, { toleratePermissionDenied: true }).catch(
      () => undefined
    );
    await deleteDoc(mediaRef).catch(() => undefined);
    throw new Error(formatGroupError(err, `Could not upload "${file.name}". Please try again.`));
  }

  return {
    id: mediaId,
    name: file.name,
    mimeType: mimeType || "application/octet-stream",
    size: file.size,
    kind,
    chunkCount,
    ...(language ? { language } : {}),
    ...(extras?.spoiler ? { spoiler: true } : {}),
    ...(extras?.alt?.trim() ? { alt: extras.alt.trim().slice(0, 300) } : {}),
  };
}

export async function downloadEncryptedGroupMedia(
  myUid: string,
  vaultKey: CryptoKey,
  group: { id: string; myWrappedKey: WrappedGroupMemberKey | null },
  meta: AttachmentMeta,
  onProgress?: (bytesDone: number, totalBytes: number) => void
): Promise<Blob> {
  const mime = getEffectiveAttachmentMime(meta);
  const cacheKey = groupMediaCacheKey(group.id, meta.id);
  const cached = await readCachedMediaBlob(myUid, cacheKey, vaultKey);
  if (cached) {
    onProgress?.(cached.byteLength, cached.byteLength || meta.size);
    return new Blob([cached], { type: mime });
  }
  const gKeys = await resolveMyGroupKeyBundle(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKeys) throw new Error("Could not unlock this encrypted group.");

  const chunksSnap = await getDocs(
    query(
      collection(db, "groups", group.id, "media", meta.id, "chunks"),
      orderBy("index", "asc")
    )
  );
  if (chunksSnap.empty || (meta.chunkCount > 0 && chunksSnap.size < meta.chunkCount)) {
    throw new Error(`"${meta.name}" could not be downloaded completely. Please try again.`);
  }
  const decryptedParts: Uint8Array[] = [];
  let totalLength = 0;
  for (let i = 0; i < chunksSnap.docs.length; i += 1) {
    const chunkDoc = chunksSnap.docs[i];
    const d = chunkDoc.data();
    if (chunkDoc.id !== String(i) || d.index !== i) {
      throw new Error(`"${meta.name}" appears corrupted and could not be opened.`);
    }
    const iv = String(d.iv ?? "");
    const ct = String(d.ct ?? "");
    if (!iv || !ct) {
      throw new Error(`"${meta.name}" appears corrupted and could not be opened.`);
    }
    const plain = new Uint8Array(await decryptBytesWithGroupKeys(gKeys, iv, ct));
    decryptedParts.push(plain);
    totalLength += plain.byteLength;
    onProgress?.(totalLength, Math.max(meta.size, totalLength));
  }
  if (meta.size > 0 && totalLength !== meta.size) {
    throw new Error(`"${meta.name}" appears corrupted and could not be opened.`);
  }
  const combined = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const part of decryptedParts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  await cacheEncryptedMediaBlob(myUid, cacheKey, vaultKey, combined).catch(() => undefined);
  return new Blob([combined], { type: mime });
}

export function subscribeGroupPrefs(
  myUid: string,
  groupId: string,
  onUpdate: (prefs: GroupPrefs) => void
): Unsubscribe {
  return onSnapshot(
    doc(db, "users", myUid, "group_prefs", groupId),
    (snap) => {
      if (!snap.exists()) {
        onUpdate({ muted: false, mutedUntilMs: null, pinned: false });
        return;
      }
      const d = snap.data();
      onUpdate({
        muted: Boolean(d.muted),
        mutedUntilMs: typeof d.mutedUntilMs === "number" ? d.mutedUntilMs : null,
        pinned: Boolean(d.pinned),
        lastSeenAt: typeof d.lastSeenAt === "number" && d.lastSeenAt >= 0 ? d.lastSeenAt : 0,
      });
    },
    () => undefined
  );
}

export function subscribeAllGroupPrefs(
  myUid: string,
  onUpdate: (prefsByGroup: Record<string, GroupPrefs>) => void
): Unsubscribe {
  return onSnapshot(
    collection(db, "users", myUid, "group_prefs"),
    (snap) => {
      const out: Record<string, GroupPrefs> = {};
      for (const docSnap of snap.docs) {
        const d = docSnap.data();
        out[docSnap.id] = {
          muted: Boolean(d.muted),
          mutedUntilMs: typeof d.mutedUntilMs === "number" ? d.mutedUntilMs : null,
          pinned: Boolean(d.pinned),
          lastSeenAt: typeof d.lastSeenAt === "number" && d.lastSeenAt >= 0 ? d.lastSeenAt : 0,
        };
      }
      onUpdate(out);
    },
    () => undefined
  );
}

export async function setGroupPinned(
  myUid: string,
  groupId: string,
  pinned: boolean
): Promise<void> {
  const ref = doc(db, "users", myUid, "group_prefs", groupId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists()) {
      tx.update(ref, {
        pinned,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(ref, {
        muted: false,
        mutedUntilMs: null,
        pinned,
        hidden: false,
        updatedAt: serverTimestamp(),
      });
    }
  });
}

export async function setGroupMuted(
  myUid: string,
  groupId: string,
  muted: boolean,
  mutedUntilMs: number | null = null
): Promise<void> {
  const safeUntil =
    muted && typeof mutedUntilMs === "number" && Number.isFinite(mutedUntilMs) && mutedUntilMs > 0
      ? Math.floor(mutedUntilMs)
      : null;
  const ref = doc(db, "users", myUid, "group_prefs", groupId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists()) {
      tx.update(ref, {
        muted,
        mutedUntilMs: safeUntil,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(ref, {
        muted,
        mutedUntilMs: safeUntil,
        pinned: false,
        hidden: false,
        updatedAt: serverTimestamp(),
      });
    }
  });
}

async function recordGroupPrivateLastSeen(
  myUid: string,
  groupId: string,
  seenAtMs: number
): Promise<void> {
  const safeSeen = Math.max(0, Math.floor(seenAtMs));
  const key = `${myUid}:${groupId}`;
  if ((lastGroupPrivateSeenSent.get(key) ?? 0) >= safeSeen) return;
  const prevCached = lastGroupPrivateSeenSent.get(key);
  lastGroupPrivateSeenSent.set(key, safeSeen);
  const ref = doc(db, "users", myUid, "group_prefs", groupId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists()) {
        const prevSeen =
          typeof snap.data().lastSeenAt === "number" ? Math.floor(snap.data().lastSeenAt) : 0;
        if (prevSeen >= safeSeen) return;
        tx.update(ref, {
          lastSeenAt: safeSeen,
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.set(ref, {
          muted: false,
          mutedUntilMs: null,
          pinned: false,
          hidden: false,
          lastSeenAt: safeSeen,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (prevCached === undefined) lastGroupPrivateSeenSent.delete(key);
    else lastGroupPrivateSeenSent.set(key, prevCached);
    throw err;
  }
}

export function subscribeGroupNotes(
  myUid: string,
  vaultKey: CryptoKey,
  groupId: string,
  onUpdate: (notes: Record<string, string>) => void
): Unsubscribe {
  const q = query(collection(db, "users", myUid, "group_notes"), where("convId", "==", groupId));
  let disposed = false;
  let seq = 0;

  const unsub = onSnapshot(
    q,
    async (snap) => {
      const mySeq = (seq += 1);
      const out: Record<string, string> = {};
      for (const nDoc of snap.docs) {
        const d = nDoc.data();
        const env = { v: d.v, alg: d.alg, iv: d.iv, ct: d.ct };
        if (!isEncryptedEnvelope(env)) continue;
        try {
          const p = await decryptJsonPayload<{ note: string }>(vaultKey, env);
          if (typeof p.note === "string" && p.note.trim() && typeof d.msgId === "string") {
            out[d.msgId] = p.note.trim();
          }
        } catch {
          // ignore unreadable note
        }
      }
      if (disposed || mySeq !== seq) return;
      onUpdate(out);
    },
    (err) => {
      if (import.meta.env.DEV) {
        console.warn("[NexusGroup] subscribeGroupNotes failed:", err);
      }
    }
  );

  return () => {
    disposed = true;
    unsub();
  };
}

export async function setGroupMessageNote(
  myUid: string,
  vaultKey: CryptoKey,
  groupId: string,
  msgId: string,
  note: string | undefined
): Promise<void> {
  const ref = doc(db, "users", myUid, "group_notes", `${groupId}__${msgId}`);
  const clean = note?.trim() ?? "";
  if (!clean) {
    await deleteDoc(ref).catch(() => undefined);
    return;
  }
  if (clean.length > MAX_GROUP_NOTE_LENGTH) {
    throw new Error(`Personal note cannot exceed ${MAX_GROUP_NOTE_LENGTH} characters.`);
  }
  const env = await encryptJsonPayload(vaultKey, { note: clean });
  await setDoc(ref, {
    ...env,
    convId: groupId,
    msgId,
    updatedAt: serverTimestamp(),
  });
}

function writeGroupTypingDoc(myUid: string, groupId: string, active: boolean): void {
  const key = `${myUid}:${groupId}`;
  const now = Date.now();
  lastGroupTypingWrite.set(key, active ? now : 0);
  void updateDoc(doc(db, "groups", groupId), {
    [`typing.${myUid}`]: active ? now : 0,
    updatedAt: serverTimestamp(),
  }).catch(() => undefined);
}

export function clearGroupTypingState(myUid: string, groupId: string): void {
  if (!myUid || !groupId) return;
  const key = `${myUid}:${groupId}`;
  clearTypingTimersForKey(key);
  if ((lastGroupTypingWrite.get(key) ?? 0) > 0) {
    writeGroupTypingDoc(myUid, groupId, false);
  }
}

export function setGroupTypingState(
  myUid: string,
  groupId: string,
  isTyping: boolean
): void {
  if (!myUid || !groupId) return;
  const key = `${myUid}:${groupId}`;

  if (!isTyping || !getPrivacyPrefs().typingIndicatorsEnabled) {
    clearGroupTypingState(myUid, groupId);
    return;
  }

  const existingThrottle = pendingGroupTypingTimers.get(key);
  if (existingThrottle !== undefined) {
    window.clearTimeout(existingThrottle);
    pendingGroupTypingTimers.delete(key);
  }
  const existingIdle = idleGroupTypingTimers.get(key);
  if (existingIdle !== undefined) {
    window.clearTimeout(existingIdle);
    idleGroupTypingTimers.delete(key);
  }

  const scheduleIdleClear = () => {
    const idleTimer = window.setTimeout(() => {
      idleGroupTypingTimers.delete(key);
      const pending = pendingGroupTypingTimers.get(key);
      if (pending !== undefined) {
        window.clearTimeout(pending);
        pendingGroupTypingTimers.delete(key);
      }
      if ((lastGroupTypingWrite.get(key) ?? 0) > 0) {
        writeGroupTypingDoc(myUid, groupId, false);
      }
    }, GROUP_TYPING_IDLE_CLEAR_MS);
    idleGroupTypingTimers.set(key, idleTimer);
  };

  const now = Date.now();
  const prev = lastGroupTypingWrite.get(key) ?? 0;
  if (now - prev >= GROUP_TYPING_THROTTLE_MS) {
    writeGroupTypingDoc(myUid, groupId, true);
  } else {
    const wait = GROUP_TYPING_THROTTLE_MS - (now - prev);
    const timer = window.setTimeout(() => {
      pendingGroupTypingTimers.delete(key);
      writeGroupTypingDoc(myUid, groupId, true);
    }, wait);
    pendingGroupTypingTimers.set(key, timer);
  }
  scheduleIdleClear();
}

function scheduleGroupDeliveryAck(myUid: string, groupId: string, msgMs: number): void {
  if (!myUid || !groupId || !Number.isFinite(msgMs) || msgMs <= 0) return;
  const key = `${myUid}:${groupId}`;
  const safeMsgMs = Math.floor(msgMs);
  if ((lastGroupDeliveredAt.get(key) ?? 0) >= safeMsgMs) return;
  if (pendingGroupDeliveredTimers.has(key)) {
    window.clearTimeout(pendingGroupDeliveredTimers.get(key)!);
    pendingGroupDeliveredTimers.delete(key);
  }
  const timer = window.setTimeout(() => {
    pendingGroupDeliveredTimers.delete(key);
    void markGroupDelivered(myUid, groupId, safeMsgMs);
  }, GROUP_DELIVERED_COOLDOWN_MS / 4);
  pendingGroupDeliveredTimers.set(key, timer);
}

export async function markGroupDelivered(
  myUid: string,
  groupId: string,
  msgMs: number
): Promise<void> {
  if (!myUid || !groupId) return;
  const key = `${myUid}:${groupId}`;
  const wallNow = Math.floor(Date.now());
  const rawMsgMs = Number.isFinite(msgMs) && msgMs > 0 ? Math.floor(msgMs) : wallNow;
  // Track unclamped msgMs locally so a peer's >5m skewed clock never causes an infinite write loop.
  if ((lastGroupDeliveredAt.get(key) ?? 0) >= rawMsgMs) return;
  const prevDelivered = lastGroupDeliveredAt.get(key);
  lastGroupDeliveredAt.set(key, rawMsgMs);
  const deliveredTs = Math.max(wallNow, Math.min(rawMsgMs, wallNow + MAX_GROUP_CLOCK_SKEW_MS));
  try {
    await updateDoc(doc(db, "groups", groupId), {
      [`lastDeliveredAt.${myUid}`]: deliveredTs,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    if (prevDelivered === undefined) lastGroupDeliveredAt.delete(key);
    else lastGroupDeliveredAt.set(key, prevDelivered);
    if (import.meta.env.DEV) {
      console.warn("[NexusGroup] markGroupDelivered failed:", err);
    }
  }
}

export function markGroupRead(
  myUid: string,
  groupId: string,
  msgMs: number,
  knownMyDeliveredAt = 0
): void {
  if (!myUid || !groupId) return;
  const key = `${myUid}:${groupId}`;
  const wallNow = Math.floor(Date.now());
  const rawMsgMs = Number.isFinite(msgMs) && msgMs > 0 ? Math.floor(msgMs) : wallNow;
  const readTs = Math.max(wallNow, Math.min(rawMsgMs, wallNow + MAX_GROUP_CLOCK_SKEW_MS));
  const readReceiptsOn = getPrivacyPrefs().readReceiptsEnabled;
  const alreadyDelivered =
    knownMyDeliveredAt >= rawMsgMs || (lastGroupDeliveredAt.get(key) ?? 0) >= rawMsgMs;

  if (!readReceiptsOn) {
    void recordGroupPrivateLastSeen(myUid, groupId, Math.max(rawMsgMs, readTs)).catch(() => undefined);
    // Only write lastDeliveredAt if delivery watermark actually advances, and cap to msg time
    // (never wall-clock open time) so peers cannot infer when you opened the group.
    if (alreadyDelivered) return;
    const prevDelivered = lastGroupDeliveredAt.get(key);
    lastGroupDeliveredAt.set(key, rawMsgMs);
    const safeDeliveredMs = Math.min(rawMsgMs, wallNow);
    void updateDoc(doc(db, "groups", groupId), {
      [`lastDeliveredAt.${myUid}`]: safeDeliveredMs,
      updatedAt: serverTimestamp(),
    }).catch((err) => {
      if (prevDelivered === undefined) lastGroupDeliveredAt.delete(key);
      else lastGroupDeliveredAt.set(key, prevDelivered);
      if (import.meta.env.DEV) {
        console.warn("[NexusGroup] markGroupRead (delivery) failed:", err);
      }
    });
    return;
  }

  // Deduplicate repeated reads for the same watermark so reopening/refocusing never overwrites read timestamp.
  if ((lastGroupReadAtSent.get(key) ?? 0) >= rawMsgMs) return;
  const prevRead = lastGroupReadAtSent.get(key);
  const prevDelivered = lastGroupDeliveredAt.get(key);
  lastGroupReadAtSent.set(key, rawMsgMs);
  if (!alreadyDelivered) {
    lastGroupDeliveredAt.set(key, Math.max(prevDelivered ?? 0, rawMsgMs));
  }
  const patch: Record<string, unknown> = {
    [`lastReadAt.${myUid}`]: readTs,
    updatedAt: serverTimestamp(),
  };
  if (!alreadyDelivered) {
    patch[`lastDeliveredAt.${myUid}`] = readTs;
  }
  void updateDoc(doc(db, "groups", groupId), patch).catch((err) => {
    if (prevRead === undefined) lastGroupReadAtSent.delete(key);
    else lastGroupReadAtSent.set(key, prevRead);
    if (!alreadyDelivered) {
      if (prevDelivered === undefined) lastGroupDeliveredAt.delete(key);
      else lastGroupDeliveredAt.set(key, prevDelivered);
    }
    if (import.meta.env.DEV) {
      console.warn("[NexusGroup] markGroupRead failed:", err);
    }
  });
}

function buildPrunedStateMaps(
  data: Record<string, unknown>,
  departingUid: string,
  keepUids?: ReadonlySet<string>
): Record<string, Record<string, number>> {
  const patch: Record<string, Record<string, number>> = {};
  for (const field of ["typing", "lastReadAt", "lastDeliveredAt"] as const) {
    const raw = data[field];
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, number>;
    let nextMap: Record<string, number> | null = null;
    for (const key of Object.keys(record)) {
      const shouldRemove = keepUids ? !keepUids.has(key) : key === departingUid;
      if (shouldRemove) {
        if (!nextMap) nextMap = { ...record };
        delete nextMap[key];
      }
    }
    if (nextMap) patch[field] = nextMap;
  }
  return patch;
}

export async function addGroupMember(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  newMemberUid: string,
  knownProfile?: PublicProfile
): Promise<void> {
  if (group.creatorUid !== myUid) {
    throw new Error("Only the group creator can add members.");
  }
  if (group.memberUids.includes(newMemberUid)) return;
  if (group.memberUids.length >= 5) {
    throw new Error("Groups support up to 5 members.");
  }
  const [{ pair, publicJwk }, target] = await Promise.all([
    ensureVaultIdentityKeyPair(myUid, vaultKey),
    knownProfile?.identityPubKey
      ? Promise.resolve(knownProfile)
      : getCachedGroupProfile(newMemberUid),
  ]);
  if (!target?.identityPubKey) {
    throw new Error("This user hasn't set up encrypted chat yet.");
  }
  const targetTofu = await checkOrPinPeerKey(myUid, newMemberUid, target.identityPubKey);
  if (targetTofu.status === "changed") {
    throw new Error(
      `@${target.username}'s encryption key changed. Verify their safety number in your DM before adding them.`
    );
  }

  let senderProf =
    group.myWrappedKey && group.myWrappedKey.fromUid !== myUid
      ? await getCachedGroupProfile(group.myWrappedKey.fromUid)
      : null;
  if (senderProf?.identityPubKey && senderProf.uid !== myUid) {
    const senderTofu = await checkOrPinPeerKey(myUid, senderProf.uid, senderProf.identityPubKey);
    if (senderTofu.status === "changed") {
      throw new Error(
        `@${senderProf.username}'s encryption key changed. Verify their safety number before updating group keys.`
      );
    }
  }

  const ref = doc(db, "groups", group.id);
  const pairKey = await deriveConversationSharedKey(
    pair.privateKey,
    target.identityPubKey,
    getConversationId(myUid, newMemberUid),
    `${publicJwk.x}:${publicJwk.y}`
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pruneState = { attempted: false };
    const runAddTx = async (includePrune: boolean): Promise<string | null> => {
      pruneState.attempted = false;
      return runTransaction(db, async (tx): Promise<string | null> => {
        const snap = await tx.get(ref);
        if (!snap.exists()) throw new Error("This group is no longer available.");
        const data = snap.data();
        if (data.creatorUid !== myUid) {
          throw new Error("Only the group creator can add members.");
        }
        const prevUids = Array.isArray(data.memberUids) ? (data.memberUids as string[]) : [];
        if (prevUids.includes(newMemberUid)) return null;
        if (prevUids.length >= 5) {
          throw new Error("Groups support up to 5 members.");
        }
        const prevKeys = (data.memberKeys && typeof data.memberKeys === "object"
          ? { ...(data.memberKeys as Record<string, WrappedGroupMemberKey>) }
          : {}) as Record<string, WrappedGroupMemberKey>;

        // Re-read our own wrapped key envelope to unwrap raw bytes safely (CryptoKey is non-extractable).
        const myWrapped = prevKeys[myUid];
        if (!myWrapped) throw new Error("Could not unlock this encrypted group.");

        let rawGroupB64: string;
        if (myWrapped.fromUid === myUid) {
          const p = await decryptJsonPayload<{ k: string }>(vaultKey, {
            v: 1,
            alg: "AES-GCM-256",
            iv: myWrapped.iv,
            ct: myWrapped.ct,
          });
          rawGroupB64 = p.k;
        } else {
          if (!senderProf || senderProf.uid !== myWrapped.fromUid) {
            return myWrapped.fromUid;
          }
          if (!senderProf.identityPubKey) {
            throw new Error("Could not unlock this encrypted group.");
          }
          const spKey = await deriveConversationSharedKey(
            pair.privateKey,
            senderProf.identityPubKey,
            getConversationId(myUid, myWrapped.fromUid),
            `${publicJwk.x}:${publicJwk.y}`
          );
          const p = await decryptJsonPayload<{ k: string }>(spKey, {
            v: 1,
            alg: "AES-GCM-256",
            iv: myWrapped.iv,
            ct: myWrapped.ct,
          });
          rawGroupB64 = p.k;
        }

        const env = await encodeGroupKeyEnvelope(pairKey, {
          k: rawGroupB64,
          groupId: group.id,
          targetUid: newMemberUid,
          fromUid: myUid,
        });
        prevKeys[newMemberUid] = { ...env, fromUid: myUid };
        const nextUids = Array.from(new Set([...prevUids, newMemberUid]));
        const payload: Record<string, unknown> = {
          memberUids: nextUids,
          memberKeys: prevKeys,
          updatedAt: serverTimestamp(),
        };
        if (includePrune) {
          const prunePatch = buildPrunedStateMaps(data, "", new Set(nextUids));
          if (Object.keys(prunePatch).length > 0) {
            pruneState.attempted = true;
            Object.assign(payload, prunePatch);
          }
        }
        tx.update(ref, payload);
        return null;
      });
    };

    let neededFromUid: string | null = null;
    try {
      neededFromUid = await runAddTx(true);
    } catch (err) {
      if (pruneState.attempted && isPermissionDeniedError(err)) {
        if (import.meta.env.DEV) {
          console.warn(
            "[NexusGroup] Rules forbade pruning ghost state maps during add in Case C; retrying membership-only add."
          );
        }
        neededFromUid = await runAddTx(false);
      } else {
        throw err;
      }
    }

    if (!neededFromUid) return;
    if (attempt === 0) {
      senderProf = await getCachedGroupProfile(neededFromUid);
      if (!senderProf?.identityPubKey) {
        throw new Error("Could not unlock this encrypted group.");
      }
      if (senderProf.uid !== myUid) {
        const senderTofu = await checkOrPinPeerKey(myUid, senderProf.uid, senderProf.identityPubKey);
        if (senderTofu.status === "changed") {
          throw new Error(
            `@${senderProf.username}'s encryption key changed. Verify their safety number before updating group keys.`
          );
        }
      }
    } else {
      throw new Error("Could not unlock this encrypted group.");
    }
  }
}

export async function removeGroupMember(
  myUid: string,
  group: GroupSummary,
  targetUid: string,
  vaultKey?: CryptoKey
): Promise<void> {
  if (group.creatorUid !== myUid) {
    throw new Error("Only the group creator can remove members.");
  }
  if (targetUid === myUid) {
    throw new Error("The group creator cannot remove themselves.");
  }
  const ref = doc(db, "groups", group.id);
  const pruneState = { attempted: false };

  // Pre-fetch remaining members' public keys + my identity key so we can rotate
  // the symmetric group key cleanly on removal (forward secrecy).
  let rotatedMaterial: {
    myPair: CryptoKeyPair;
    myKeySig: string;
    newRawB64: string;
    memberPubs: Record<string, IdentityPublicKeyJwk>;
  } | null = null;
  if (vaultKey) {
    const remainingCandidate = group.memberUids.filter((u) => u !== targetUid);
    const prevFromUid = group.myWrappedKey?.fromUid;
    const extraFromUid =
      prevFromUid && prevFromUid !== myUid && !remainingCandidate.includes(prevFromUid)
        ? [prevFromUid]
        : [];
    const fetchUids = Array.from(
      new Set([...remainingCandidate.filter((u) => u !== myUid), ...extraFromUid])
    );
    const [{ pair, publicJwk }, ...profiles] = await Promise.all([
      ensureVaultIdentityKeyPair(myUid, vaultKey),
      ...fetchUids.map((u) => getCachedGroupProfile(u).catch(() => null)),
    ]);
    const remainingSet = new Set(remainingCandidate.filter((u) => u !== myUid));
    const memberPubs: Record<string, IdentityPublicKeyJwk> = {};
    for (let idx = 0; idx < fetchUids.length; idx += 1) {
      const u = fetchUids[idx];
      const p = profiles[idx];
      if (p?.identityPubKey) {
        // Only enforce TOFU on remaining recipients; never block kicking/rotating
        // because a removed/departed extraFromUid rotated or reset their key.
        if (remainingSet.has(u)) {
          const tofu = await checkOrPinPeerKey(myUid, u, p.identityPubKey);
          if (tofu.status === "changed") {
            throw new Error(
              `@${p.username}'s encryption key changed. Verify their safety number in your DM before rotating group keys.`
            );
          }
        }
        memberPubs[u] = p.identityPubKey;
      }
    }
    const rawBytes = new Uint8Array(32);
    crypto.getRandomValues(rawBytes);
    const newRawB64 = bytesToBase64(rawBytes);
    rawBytes.fill(0);
    rotatedMaterial = {
      myPair: pair,
      myKeySig: `${publicJwk.x}:${publicJwk.y}`,
      newRawB64,
      memberPubs,
    };
  }

  const runRemoveTx = async (includePrune: boolean): Promise<void> => {
    pruneState.attempted = false;
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const data = snap.data();
      if (data.creatorUid !== myUid) {
        throw new Error("Only the group creator can remove members.");
      }
      const prevUids = Array.isArray(data.memberUids) ? (data.memberUids as string[]) : [];
      if (!prevUids.includes(targetUid)) return;
      const nextUids = prevUids.filter((u) => u !== targetUid);
      if (nextUids.length < 2) {
        throw new Error("A group must keep at least 2 members. Delete the group instead.");
      }
      const prevKeys = { ...((data.memberKeys || {}) as Record<string, WrappedGroupMemberKey>) };
      let nextKeys: Record<string, WrappedGroupMemberKey> = { ...prevKeys };
      delete nextKeys[targetUid];

      // Rotate key for all remaining members whenever every remaining member has an identity key.
      const allRemainingHaveKeys =
        rotatedMaterial &&
        vaultKey &&
        prevKeys[myUid] &&
        nextUids.every((u) => u === myUid || Boolean(rotatedMaterial!.memberPubs[u]));

      if (!allRemainingHaveKeys || !rotatedMaterial || !vaultKey) {
        throw new Error(
          "Could not rotate the group encryption key for all remaining members. Try again once everyone has encrypted chat enabled."
        );
      }

      if (allRemainingHaveKeys && rotatedMaterial && vaultKey) {
        const myPrev = prevKeys[myUid];
        let oldPayload: GroupKeyPayload | null = null;
        if (myPrev.fromUid === myUid) {
          oldPayload = await decryptJsonPayload<GroupKeyPayload>(vaultKey, {
            v: 1,
            alg: "AES-GCM-256",
            iv: myPrev.iv,
            ct: myPrev.ct,
          }).catch(() => null);
        } else {
          const fromPub = rotatedMaterial.memberPubs[myPrev.fromUid];
          if (fromPub) {
            const spKey = await deriveConversationSharedKey(
              rotatedMaterial.myPair.privateKey,
              fromPub,
              getConversationId(myUid, myPrev.fromUid),
              rotatedMaterial.myKeySig
            );
            oldPayload = await decryptJsonPayload<GroupKeyPayload>(spKey, {
              v: 1,
              alg: "AES-GCM-256",
              iv: myPrev.iv,
              ct: myPrev.ct,
            }).catch(() => null);
          }
        }
        if (oldPayload?.k) {
          const prevHistory = [
            ...(Array.isArray(oldPayload.prev) ? oldPayload.prev : []),
            oldPayload.k,
          ].slice(-MAX_PREV_GROUP_KEYS);
          const nextEpoch =
            (typeof oldPayload.epoch === "number" && Number.isFinite(oldPayload.epoch)
              ? Math.floor(oldPayload.epoch)
              : 1) + 1;
          const rotatedMap: Record<string, WrappedGroupMemberKey> = {};
          for (const memberUid of nextUids) {
            if (memberUid === myUid) {
              const env = await encodeGroupKeyEnvelope(vaultKey, {
                k: rotatedMaterial.newRawB64,
                prev: prevHistory,
                groupId: group.id,
                targetUid: memberUid,
                fromUid: myUid,
                epoch: nextEpoch,
              });
              rotatedMap[memberUid] = { ...env, fromUid: myUid };
            } else {
              const pairKey = await deriveConversationSharedKey(
                rotatedMaterial.myPair.privateKey,
                rotatedMaterial.memberPubs[memberUid],
                getConversationId(myUid, memberUid),
                rotatedMaterial.myKeySig
              );
              const env = await encodeGroupKeyEnvelope(pairKey, {
                k: rotatedMaterial.newRawB64,
                prev: prevHistory,
                groupId: group.id,
                targetUid: memberUid,
                fromUid: myUid,
                epoch: nextEpoch,
              });
              rotatedMap[memberUid] = { ...env, fromUid: myUid };
            }
          }
          nextKeys = rotatedMap;
        } else {
          throw new Error("Could not unwrap the current group encryption key to rotate it.");
        }
      }

      const payload: Record<string, unknown> = {
        memberUids: nextUids,
        memberKeys: nextKeys,
        updatedAt: serverTimestamp(),
      };
      if (includePrune) {
        const prunePatch = buildPrunedStateMaps(data, targetUid, new Set(nextUids));
        if (Object.keys(prunePatch).length > 0) {
          pruneState.attempted = true;
          Object.assign(payload, prunePatch);
        }
      }
      tx.update(ref, payload);
    });
  };

  try {
    await runRemoveTx(true);
  } catch (err) {
    if (pruneState.attempted && isPermissionDeniedError(err)) {
      if (import.meta.env.DEV) {
        console.warn(
          "[NexusGroup] Rules forbade pruning departing member maps in Case C; retrying membership-only update."
        );
      }
      await runRemoveTx(false);
      return;
    }
    throw err;
  }
}

export async function leaveGroup(myUid: string, group: GroupSummary): Promise<void> {
  if (group.creatorUid === myUid) {
    throw new Error("Group creator cannot leave without deleting the group.");
  }
  const ref = doc(db, "groups", group.id);
  const pruneState = { attempted: false };

  const runLeaveTx = async (includePrune: boolean): Promise<void> => {
    pruneState.attempted = false;
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const data = snap.data();
      if (data.creatorUid === myUid) {
        throw new Error("Group creator cannot leave without deleting the group.");
      }
      const prevUids = Array.isArray(data.memberUids) ? (data.memberUids as string[]) : [];
      if (!prevUids.includes(myUid)) return;
      const nextUids = prevUids.filter((u) => u !== myUid);
      if (nextUids.length < 2) {
        throw new Error("Cannot leave: group requires at least 2 members.");
      }
      const nextKeys = { ...((data.memberKeys || {}) as Record<string, WrappedGroupMemberKey>) };
      delete nextKeys[myUid];
      const payload: Record<string, unknown> = {
        memberUids: nextUids,
        memberKeys: nextKeys,
        updatedAt: serverTimestamp(),
      };
      if (includePrune) {
        const prunePatch = buildPrunedStateMaps(data, myUid);
        if (Object.keys(prunePatch).length > 0) {
          pruneState.attempted = true;
          Object.assign(payload, prunePatch);
        }
      }
      tx.update(ref, payload);
    });
  };

  try {
    await runLeaveTx(true);
  } catch (err) {
    if (pruneState.attempted && isPermissionDeniedError(err)) {
      if (import.meta.env.DEV) {
        console.warn(
          "[NexusGroup] Rules forbade pruning self from state maps in Case D; retrying membership-only leave."
        );
      }
      await runLeaveTx(false);
    } else {
      throw err;
    }
  }
  clearGroupLocalState(group.id);
}
