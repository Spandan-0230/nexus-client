import type { ReplyRef } from "./chatSync";
import { decryptJsonPayload, encryptJsonPayload } from "./e2ee";
import { registerLogoutHook } from "./authBridge";

export type OutboxTargetKind = "self" | "dm" | "group";

export interface OutboxMessage {
  id: string; // deterministic clientMessageId used to deduplicate retries
  kind: OutboxTargetKind;
  threadId: string; // "self", conversationId, or groupId
  peerUid?: string; // required for "dm"
  text: string;
  replyTo?: ReplyRef;
  createdAtMs: number;
  timestamp: string;
  queuedForAccept?: boolean;
  retryCount?: number;
  nextRetryAtMs?: number;
}

interface StoredOutboxRow {
  id: string;
  uid: string;
  createdAtMs: number;
  iv: string;
  ct: string;
  v: 1;
  alg: "AES-GCM-256";
}

const DB_NAME = "nexus_offline_outbox_v1";
const STORE_NAME = "items";
const DB_VERSION = 1;
const MAX_ITEMS_PER_USER = 100;
const MAX_RETRY_ATTEMPTS = 8;
const IDB_TIMEOUT_MS = 4000;

/**
 * Shared classifier for outbox send errors that can never succeed on retry
 * and should be evicted from IndexedDB immediately.
 */
export function isOutboxKeyChangedError(err: unknown): boolean {
  const msg = (
    err instanceof Error ? err.message : typeof err === "string" ? err : ""
  ).toLowerCase();
  return msg.includes("encryption key changed");
}

export function isPermanentOutboxError(err: unknown): boolean {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code || "").toLowerCase()
      : "";
  if (
    code === "permission-denied" ||
    code === "firestore/permission-denied" ||
    code === "not-found" ||
    code === "firestore/not-found" ||
    code === "invalid-argument" ||
    code === "firestore/invalid-argument"
  ) {
    return true;
  }
  const msg = (
    err instanceof Error ? err.message : typeof err === "string" ? err : ""
  ).toLowerCase();
  if (msg.includes("encryption key changed")) {
    return false;
  }
  if (
    (code === "failed-precondition" || code === "firestore/failed-precondition") &&
    !msg.includes("index")
  ) {
    return true;
  }
  return (
    msg.includes("permission-denied") ||
    msg.includes("permission denied") ||
    msg.includes("insufficient permissions") ||
    msg.includes("cannot send messages in a blocked conversation") ||
    msg.includes("this conversation is blocked") ||
    msg.includes("this message request was declined") ||
    msg.includes("exceeds the") ||
    msg.includes("cannot be empty") ||
    msg.includes("no longer available") ||
    msg.includes("not a member") ||
    msg.includes("could not unlock this encrypted group") ||
    msg.includes("hasn't set up encrypted chat") ||
    msg.includes("only accepts messages from friends") ||
    msg.includes("account has been deleted") ||
    msg.includes("user has been deleted") ||
    msg.includes("saved space")
  );
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
const memoryFallback = new Map<string, StoredOutboxRow>();
let outboxEpoch = 0;

function openOutboxDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  const opened: Promise<IDBDatabase | null> = new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (dbPromise === opened) dbPromise = null;
      resolve(null);
    }, IDB_TIMEOUT_MS);
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          store.createIndex("by_uid", "uid", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          return;
        }
        db.onclose = () => {
          if (dbPromise === opened) dbPromise = null;
        };
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
          if (dbPromise === opened) dbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => {
        if (dbPromise === opened) dbPromise = null;
        finish(null);
      };
      req.onblocked = () => {
        if (dbPromise === opened) dbPromise = null;
        finish(null);
      };
    } catch {
      if (dbPromise === opened) dbPromise = null;
      finish(null);
    }
  });
  dbPromise = opened;
  return opened;
}

export async function enqueueOutboxMessage(
  uid: string,
  vaultKey: CryptoKey,
  item: OutboxMessage
): Promise<void> {
  if (!uid || !item.id || !item.text.trim()) return;
  const epochAtStart = outboxEpoch;
  const env = await encryptJsonPayload(vaultKey, item);
  if (epochAtStart !== outboxEpoch) return;
  const row: StoredOutboxRow = {
    id: `${uid}:${item.id}`,
    uid,
    createdAtMs: item.createdAtMs,
    v: 1,
    alg: "AES-GCM-256",
    iv: env.iv,
    ct: env.ct,
  };
  const db = await openOutboxDb();
  if (epochAtStart !== outboxEpoch) return;
  if (!db) {
    memoryFallback.set(row.id, row);
    const userRows = Array.from(memoryFallback.values())
      .filter((r) => r.uid === uid)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    if (userRows.length > MAX_ITEMS_PER_USER) {
      for (const stale of userRows.slice(0, userRows.length - MAX_ITEMS_PER_USER)) {
        memoryFallback.delete(stale.id);
      }
    }
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, IDB_TIMEOUT_MS);
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(row);
      const req = store.index("by_uid").getAll(uid);
      req.onsuccess = () => {
        const userRows = ((req.result as StoredOutboxRow[]) || []).sort(
          (a, b) => a.createdAtMs - b.createdAtMs
        );
        if (userRows.length > MAX_ITEMS_PER_USER) {
          for (const stale of userRows.slice(0, userRows.length - MAX_ITEMS_PER_USER)) {
            store.delete(stale.id);
          }
        }
      };
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export async function listOutboxMessages(
  uid: string,
  vaultKey: CryptoKey,
  filter?: { kind?: OutboxTargetKind; threadId?: string }
): Promise<OutboxMessage[]> {
  if (!uid) return [];
  const epochAtStart = outboxEpoch;
  const db = await openOutboxDb();
  if (epochAtStart !== outboxEpoch) return [];
  let rows: StoredOutboxRow[] = [];
  if (!db) {
    rows = Array.from(memoryFallback.values()).filter((r) => r.uid === uid);
  } else {
    rows = await new Promise<StoredOutboxRow[]>((resolve) => {
      let settled = false;
      const finish = (val: StoredOutboxRow[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish([]), IDB_TIMEOUT_MS);
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const idx = tx.objectStore(STORE_NAME).index("by_uid");
        const req = idx.getAll(uid);
        req.onsuccess = () => finish((req.result as StoredOutboxRow[]) || []);
        req.onerror = () => finish([]);
        tx.onabort = () => finish([]);
      } catch {
        finish([]);
      }
    });
  }

  rows.sort((a, b) => a.createdAtMs - b.createdAtMs);
  if (rows.length > MAX_ITEMS_PER_USER) {
    const staleRows = rows.slice(0, rows.length - MAX_ITEMS_PER_USER);
    rows = rows.slice(rows.length - MAX_ITEMS_PER_USER);
    for (const stale of staleRows) {
      memoryFallback.delete(stale.id);
    }
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const stale of staleRows) {
          store.delete(stale.id);
        }
      } catch {
        // Non-fatal background prune of legacy oversized rows
      }
    }
  }

  const out: OutboxMessage[] = [];
  const corruptKeys: string[] = [];
  for (const r of rows) {
    if (epochAtStart !== outboxEpoch) return [];
    try {
      const item = await decryptJsonPayload<OutboxMessage>(vaultKey, {
        v: r.v,
        alg: r.alg,
        iv: r.iv,
        ct: r.ct,
      });
      if (epochAtStart !== outboxEpoch) return [];
      if ((item.retryCount ?? 0) >= MAX_RETRY_ATTEMPTS) {
        corruptKeys.push(r.id);
        continue;
      }
      if (filter?.kind && item.kind !== filter.kind) continue;
      if (filter?.threadId && item.threadId !== filter.threadId) continue;
      out.push(item);
    } catch {
      // Prune undecryptable stale row instead of leaving dead entries forever.
      corruptKeys.push(r.id);
    }
  }
  if (corruptKeys.length > 0) {
    for (const k of corruptKeys) memoryFallback.delete(k);
    if (db) {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const k of corruptKeys) store.delete(k);
      } catch {
        // Non-fatal prune
      }
    }
  }
  return out;
}

export async function clearOutboxThread(
  uid: string,
  vaultKey: CryptoKey,
  kind: OutboxTargetKind,
  threadId: string
): Promise<string[]> {
  if (!uid || !threadId) return [];
  const items = await listOutboxMessages(uid, vaultKey, { kind, threadId });
  if (items.length === 0) return [];
  const removedIds: string[] = [];
  for (const item of items) {
    removedIds.push(item.id);
    await removeOutboxMessage(uid, item.id);
  }
  return removedIds;
}

export async function bumpOutboxRetry(
  uid: string,
  vaultKey: CryptoKey,
  item: OutboxMessage
): Promise<boolean> {
  const nextCount = (item.retryCount ?? 0) + 1;
  if (nextCount >= MAX_RETRY_ATTEMPTS) {
    await removeOutboxMessage(uid, item.id);
    return false;
  }
  const backoffMs = Math.min(5 * 60_000, 1_500 * Math.pow(2, nextCount - 1));
  await enqueueOutboxMessage(uid, vaultKey, {
    ...item,
    retryCount: nextCount,
    nextRetryAtMs: Date.now() + backoffMs,
  });
  return true;
}

export async function removeOutboxMessage(uid: string, clientMessageId: string): Promise<void> {
  if (!uid || !clientMessageId) return;
  const key = `${uid}:${clientMessageId}`;
  memoryFallback.delete(key);
  const db = await openOutboxDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, IDB_TIMEOUT_MS);
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export async function clearOutboxForUser(uid: string): Promise<void> {
  for (const [k, v] of memoryFallback.entries()) {
    if (!uid || v.uid === uid) memoryFallback.delete(k);
  }
  const db = await openOutboxDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, IDB_TIMEOUT_MS);
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (!uid) {
        store.clear();
      } else {
        const req = store.index("by_uid").getAllKeys(uid);
        req.onsuccess = () => {
          for (const k of (req.result as IDBValidKey[]) || []) {
            store.delete(k);
          }
        };
      }
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

// Clear decrypted/encrypted offline queue cleanly on logout so shared devices stay isolated.
registerLogoutHook((uid) => {
  outboxEpoch += 1;
  return clearOutboxForUser(uid || "");
});
