import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from "firebase/firestore";
import { db } from "../lib/firebase";
import {
  canEditMessage,
  ensureVaultIdentityKeyPair,
  getMessageCreatedMs,
  type ReplyRef,
} from "./chatSync";
import { getPublicProfile, type PublicProfile } from "./dmService";
import {
  base64ToBytes,
  bytesToBase64,
  decryptJsonPayload,
  deriveConversationSharedKey,
  encryptJsonPayload,
  getConversationId,
  isEncryptedEnvelope,
  type EncryptedEnvelope,
} from "./e2ee";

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
  replyTo?: ReplyRef;
  deliveryStatus?: "sending" | "synced" | "error";
}

const groupKeyCache = new Map<string, CryptoKey>();
const groupProfileCache = new Map<string, { profile: PublicProfile; fetchedAt: number }>();
const GROUP_PROFILE_TTL_MS = 5 * 60 * 1000;

async function getCachedGroupProfile(
  uid: string,
  knownProfiles?: Record<string, PublicProfile>
): Promise<PublicProfile | null> {
  const known = knownProfiles?.[uid];
  if (known?.identityPubKey) {
    groupProfileCache.set(uid, { profile: known, fetchedAt: Date.now() });
    return known;
  }
  const cached = groupProfileCache.get(uid);
  if (cached && Date.now() - cached.fetchedAt < GROUP_PROFILE_TTL_MS) {
    return cached.profile;
  }
  const fetched = await getPublicProfile(uid).catch(() => null);
  if (fetched) {
    groupProfileCache.set(uid, { profile: fetched, fetchedAt: Date.now() });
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

async function resolveMyGroupKey(
  myUid: string,
  vaultKey: CryptoKey,
  groupId: string,
  wrapped: WrappedGroupMemberKey | null
): Promise<CryptoKey | null> {
  const cached = groupKeyCache.get(groupId);
  if (cached) return cached;
  if (!wrapped) return null;

  const { pair, publicJwk } = await ensureVaultIdentityKeyPair(myUid, vaultKey);
  if (wrapped.fromUid === myUid) {
    // Self-wrapped using vaultKey
    const payload = await decryptJsonPayload<{ k: string }>(vaultKey, {
      v: 1,
      alg: "AES-GCM-256",
      iv: wrapped.iv,
      ct: wrapped.ct,
    });
    const raw = base64ToBytes(payload.k);
    try {
      const key = await importRawGroupKey(raw);
      groupKeyCache.set(groupId, key);
      return key;
    } finally {
      raw.fill(0);
    }
  }

  const fromProfile = await getPublicProfile(wrapped.fromUid);
  if (!fromProfile?.identityPubKey) return null;
  const pairConvId = getConversationId(myUid, wrapped.fromUid);
  const pairKey = await deriveConversationSharedKey(
    pair.privateKey,
    fromProfile.identityPubKey,
    pairConvId,
    `${publicJwk.x}:${publicJwk.y}`
  );
  const payload = await decryptJsonPayload<{ k: string }>(pairKey, {
    v: 1,
    alg: "AES-GCM-256",
    iv: wrapped.iv,
    ct: wrapped.ct,
  });
  const raw = base64ToBytes(payload.k);
  try {
    const key = await importRawGroupKey(raw);
    groupKeyCache.set(groupId, key);
    return key;
  } finally {
    raw.fill(0);
  }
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
  if (uniqueMembers.length > 20) {
    throw new Error("Groups support up to 20 members.");
  }

  const { pair, publicJwk } = await ensureVaultIdentityKeyPair(myUid, vaultKey);
  const myKeySig = `${publicJwk.x}:${publicJwk.y}`;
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
          const env = await encryptJsonPayload(vaultKey, { k: rawGroupB64 });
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
        const pairConvId = getConversationId(myUid, memberUid);
        const pairKey = await deriveConversationSharedKey(
          pair.privateKey,
          profile.identityPubKey,
          pairConvId,
          myKeySig
        );
        const env = await encryptJsonPayload(pairKey, { k: rawGroupB64 });
        return { memberUid, env: { ...env, fromUid: myUid }, profile };
      })
    );

    const missingUsers = wrappedResults
      .filter((r) => !r.env)
      .map((r) => `@${"missingName" in r ? r.missingName : "user"}`);
    if (missingUsers.length > 0) {
      throw new Error(
        `${missingUsers.join(", ")} ${missingUsers.length === 1 ? "hasn't" : "haven't"} unlocked E2EE yet.`
      );
    }

    for (const r of wrappedResults) {
      if (r.env) memberKeys[r.memberUid] = r.env;
      if (r.profile) {
        memberProfiles[r.memberUid] = r.profile;
        memberNames.push(r.profile.username);
      }
    }

    const groupId = `grp_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const groupName = (
      customName.trim() ||
      memberNames.slice(0, 3).join(", ") ||
      "New Group"
    ).slice(0, 48);
    const now = Date.now();

    const imported = await importRawGroupKey(rawGroupBytes);
    groupKeyCache.set(groupId, imported);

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
  onUpdate: (groups: GroupSummary[]) => void
): Unsubscribe {
  const q = query(
    collection(db, "groups"),
    where("memberUids", "array-contains", myUid)
  );
  let disposed = false;
  let seq = 0;

  return onSnapshot(
    q,
    { includeMetadataChanges: true },
    async (snap) => {
      const mySeq = (seq += 1);
      const list = await Promise.all(
        snap.docs.map(async (dSnap): Promise<GroupSummary> => {
          const d = dSnap.data();
          const memberUids = Array.isArray(d.memberUids)
            ? (d.memberUids as string[])
            : [];
          const rawKeys = (d.memberKeys && typeof d.memberKeys === "object"
            ? d.memberKeys
            : {}) as Record<string, WrappedGroupMemberKey>;
          const myWrappedKey = rawKeys[myUid] ?? null;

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
              if (!isEncryptedEnvelope(d.lastMessagePreview) || !myWrappedKey) return null;
              try {
                const gKey = await resolveMyGroupKey(myUid, vaultKey, dSnap.id, myWrappedKey);
                if (!gKey) return null;
                const p = await decryptJsonPayload<{ text?: string }>(gKey, d.lastMessagePreview);
                return typeof p.text === "string" ? p.text : null;
              } catch {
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
            lastMessageId: typeof d.lastMessageId === "string" ? d.lastMessageId : null,
            lastMessageSenderUid:
              typeof d.lastMessageSenderUid === "string" ? d.lastMessageSenderUid : null,
            lastMessagePreviewText: previewText,
            myWrappedKey,
          };
        })
      );

      if (disposed || mySeq !== seq) return;
      list.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      onUpdate(list);
    },
    () => undefined
  );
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

  return onSnapshot(
    q,
    { includeMetadataChanges: true },
    async (snap) => {
      const mySeq = (seq += 1);
      const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey).catch(
        () => null
      );
      if (!gKey) {
        if (!disposed && mySeq === seq) {
          onError("Could not unlock group encryption key.");
        }
        return;
      }

      const items: GroupMessage[] = [];
      for (const mDoc of snap.docs) {
        const d = mDoc.data();
        const env = { v: d.v, alg: d.alg, iv: d.iv, ct: d.ct };
        if (!isEncryptedEnvelope(env)) continue;
        try {
          const payload = await decryptJsonPayload<{
            text: string;
            timestamp?: string;
            createdAtMs?: number;
            editedAt?: number;
            replyTo?: ReplyRef;
          }>(gKey, env);
          const createdAtMs =
            getMessageCreatedMs({ createdAtMs: payload.createdAtMs, id: mDoc.id }) ??
            toEpochMs(d.createdAt) ??
            Date.now();
          items.push({
            id: mDoc.id,
            groupId: group.id,
            authorUid: typeof d.authorUid === "string" ? d.authorUid : "",
            text: typeof payload.text === "string" ? payload.text : "",
            timestamp: payload.timestamp || formatShortTime(createdAtMs),
            createdAtMs,
            editedAt: typeof d.editedAt === "number" ? d.editedAt : payload.editedAt,
            pinned: Boolean(d.pinned),
            replyTo: payload.replyTo,
            deliveryStatus: mDoc.metadata.hasPendingWrites ? "sending" : "synced",
          });
        } catch {
          // skip unreadable message
        }
      }

      if (disposed || mySeq !== seq) return;
      onUpdate(items);
    },
    (err) => {
      if (!disposed) onError(err instanceof Error ? err.message : "Could not load group messages.");
    }
  );
}

export async function sendGroupMessage(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  text: string,
  replyTo?: ReplyRef,
  onOptimistic?: (msg: GroupMessage) => void
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKey) throw new Error("Group encryption key is unavailable.");

  const now = Math.floor(Date.now());
  const msgId = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const timestamp = formatShortTime(now);
  onOptimistic?.({
    id: msgId,
    groupId: group.id,
    authorUid: myUid,
    text: trimmed,
    timestamp,
    createdAtMs: now,
    replyTo,
    deliveryStatus: "sending",
  });
  const [msgEnv, prevEnv]: [EncryptedEnvelope, EncryptedEnvelope] = await Promise.all([
    encryptJsonPayload(gKey, {
      id: msgId,
      text: trimmed,
      timestamp,
      createdAtMs: now,
      ...(replyTo ? { replyTo } : {}),
    }),
    encryptJsonPayload(gKey, {
      text: trimmed.slice(0, 96),
      senderUid: myUid,
    }),
  ]);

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
}

export async function editGroupMessage(
  myUid: string,
  vaultKey: CryptoKey,
  group: GroupSummary,
  existing: GroupMessage,
  newText: string
): Promise<void> {
  if (existing.authorUid !== myUid) throw new Error("You can only edit your own messages.");
  if (!canEditMessage(existing)) throw new Error("Edit window expired (15m).");
  const gKey = await resolveMyGroupKey(myUid, vaultKey, group.id, group.myWrappedKey);
  if (!gKey) throw new Error("Group encryption key is unavailable.");
  const now = Math.floor(Date.now());
  const env = await encryptJsonPayload(gKey, {
    id: existing.id,
    text: newText.trim(),
    timestamp: existing.timestamp,
    createdAtMs: existing.createdAtMs,
    editedAt: now,
    ...(existing.replyTo ? { replyTo: existing.replyTo } : {}),
  });
  await updateDoc(doc(db, "groups", group.id, "messages", existing.id), {
    iv: env.iv,
    ct: env.ct,
    editedAt: now,
    clientUpdatedAt: now,
    updatedAt: serverTimestamp(),
  });
}

export async function deleteGroupMessage(
  myUid: string,
  groupId: string,
  msg: GroupMessage
): Promise<void> {
  if (msg.authorUid !== myUid) throw new Error("You can only delete your own messages.");
  await deleteDoc(doc(db, "groups", groupId, "messages", msg.id));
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
  const snap = await getDoc(ref);
  if (!snap.exists()) return;
  await updateDoc(ref, { name: clean, updatedAt: serverTimestamp() });
}
