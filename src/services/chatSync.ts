import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Unsubscribe,
} from "firebase/firestore";
import { auth, db } from "../lib/firebase";
import {
  base64ToBytes,
  buildKeyWrap,
  bytesToBase64,
  cacheEncryptedMediaBlob,
  clearCachedVaultKey,
  decryptBytes,
  decryptJsonPayload,
  deleteCachedMediaBlob,
  deriveRecoveryKek,
  encryptBytes,
  encryptJsonPayload,
  generateMasterKeyBytes,
  generateRecoveryKey,
  importMasterKeyNonExtractable,
  isEncryptedEnvelope,
  loadCachedVaultKey,
  loadEncryptedList,
  MAX_MEDIA_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  PBKDF2_ITERATIONS,
  readCachedMediaBlob,
  saveCachedVaultKey,
  unlockViaKeyWrap,
  unwrapMasterBytesWithPassphrase,
  unwrapMasterKeyBytes,
  VAULT_CANARY,
  verifyAndUnlockVault,
  verifyCachedKeyMatchesVault,
  wrapMasterKeyBytes,
  type EncryptedEnvelope,
  type VaultKeyWrap,
  type VaultMeta,
  type VaultRecoveryMeta,
} from "./e2ee";

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/+$/, "");

export interface ReplyRef {
  id: string;
  snippet: string;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "video" | "audio" | "code" | "text" | "pdf" | "file";
  chunkCount: number;
  language?: string;
}

export interface SelfMessage {
  id: string;
  text: string;
  timestamp: string;
  createdAt?: string;
  editedAt?: string;
  pinned?: boolean;
  note?: string;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
}

export type VaultStatus = "checking" | "needs_setup" | "needs_unlock" | "unlocked" | "error";

const CODE_EXTENSIONS: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  go: "go",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  swift: "swift",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  json: "json",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  ps1: "powershell",
  bat: "batch",
  dockerfile: "dockerfile",
};

const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "tsv", "log", "env"]);

export function classifyAttachment(file: File): {
  kind: AttachmentMeta["kind"];
  language?: string;
  mimeType: string;
} {
  const nameLower = file.name.toLowerCase();
  const ext = nameLower.includes(".") ? nameLower.split(".").pop() || "" : "";
  const mime = file.type || "";

  if (mime.startsWith("image/") || /^(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(ext)) {
    return { kind: "image", mimeType: mime || `image/${ext === "jpg" ? "jpeg" : ext}` };
  }
  if (mime.startsWith("video/") || /^(mp4|webm|mov|m4v|ogv)$/.test(ext)) {
    return { kind: "video", mimeType: mime || `video/${ext || "mp4"}` };
  }
  if (mime.startsWith("audio/") || /^(mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) {
    return { kind: "audio", mimeType: mime || `audio/${ext || "mpeg"}` };
  }
  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  if (CODE_EXTENSIONS[ext]) {
    return { kind: "code", language: CODE_EXTENSIONS[ext], mimeType: mime || "text/plain" };
  }
  if (nameLower === "dockerfile") {
    return { kind: "code", language: "dockerfile", mimeType: "text/plain" };
  }
  if (TEXT_EXTENSIONS.has(ext) || mime.startsWith("text/") || mime === "application/json") {
    return {
      kind: ext === "md" || ext === "markdown" ? "text" : mime === "application/json" ? "code" : "text",
      language: ext === "md" || ext === "markdown" ? "markdown" : mime === "application/json" ? "json" : ext || "text",
      mimeType: mime || "text/plain",
    };
  }
  return { kind: "file", mimeType: mime || "application/octet-stream" };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isSelfMessage(item: unknown): item is SelfMessage {
  if (!item || typeof item !== "object") return false;
  const msg = item as Record<string, unknown>;
  return (
    typeof msg.id === "string" &&
    typeof msg.text === "string" &&
    typeof msg.timestamp === "string"
  );
}

function parseVaultMeta(raw: Record<string, unknown> | undefined): VaultMeta | null {
  if (!raw) return null;
  if (
    raw.v === 1 &&
    raw.kdf === "PBKDF2-SHA256" &&
    typeof raw.iterations === "number" &&
    typeof raw.salt === "string" &&
    typeof raw.checkIv === "string" &&
    typeof raw.checkCt === "string"
  ) {
    return {
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations: raw.iterations,
      salt: raw.salt,
      checkIv: raw.checkIv,
      checkCt: raw.checkCt,
    };
  }
  return null;
}

function parseVaultKeyWrap(raw: Record<string, unknown> | undefined): VaultKeyWrap | null {
  if (!raw) return null;
  if (
    raw.v === 1 &&
    raw.kdf === "PBKDF2-SHA256" &&
    typeof raw.iterations === "number" &&
    typeof raw.salt === "string" &&
    typeof raw.wrappedKeyIv === "string" &&
    typeof raw.wrappedKeyCt === "string"
  ) {
    return {
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations: raw.iterations,
      salt: raw.salt,
      wrappedKeyIv: raw.wrappedKeyIv,
      wrappedKeyCt: raw.wrappedKeyCt,
    };
  }
  return null;
}

function parseVaultRecovery(raw: Record<string, unknown> | undefined): VaultRecoveryMeta | null {
  if (!raw) return null;
  if (
    raw.v === 1 &&
    raw.kdf === "SHA-256" &&
    typeof raw.wrappedKeyIv === "string" &&
    typeof raw.wrappedKeyCt === "string" &&
    typeof raw.keyId === "string"
  ) {
    return {
      v: 1,
      kdf: "SHA-256",
      wrappedKeyIv: raw.wrappedKeyIv,
      wrappedKeyCt: raw.wrappedKeyCt,
      keyId: raw.keyId,
    };
  }
  return null;
}

export async function inspectSyncVault(uid: string): Promise<
  | { status: "needs_setup" }
  | {
      status: "needs_unlock";
      meta: VaultMeta;
      keyWrap: VaultKeyWrap | null;
      recovery: VaultRecoveryMeta | null;
    }
  | {
      status: "unlocked";
      meta: VaultMeta;
      keyWrap: VaultKeyWrap | null;
      recovery: VaultRecoveryMeta | null;
      key: CryptoKey;
    }
  | { status: "error"; message: string }
> {
  try {
    const [metaSnap, wrapSnap, recSnap] = await Promise.all([
      getDoc(doc(db, "users", uid, "vault", "meta")),
      getDoc(doc(db, "users", uid, "vault", "keywrap")),
      getDoc(doc(db, "users", uid, "vault", "recovery")),
    ]);

    if (!metaSnap.exists()) {
      return { status: "needs_setup" };
    }
    const meta = parseVaultMeta(metaSnap.data());
    if (!meta) {
      return { status: "error", message: "Encrypted vault metadata is invalid." };
    }
    const keyWrap = wrapSnap.exists() ? parseVaultKeyWrap(wrapSnap.data()) : null;
    const recovery = recSnap.exists() ? parseVaultRecovery(recSnap.data()) : null;

    const cachedKey = await loadCachedVaultKey(uid);
    if (cachedKey) {
      const ok = await verifyCachedKeyMatchesVault(cachedKey, meta);
      if (ok) {
        return { status: "unlocked", meta, keyWrap, recovery, key: cachedKey };
      }
      await clearCachedVaultKey(uid);
    }
    return { status: "needs_unlock", meta, keyWrap, recovery };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Could not connect to encrypted sync.",
    };
  }
}

export async function setupNewSyncVault(
  uid: string,
  passphrase: string
): Promise<{
  meta: VaultMeta;
  keyWrap: VaultKeyWrap;
  recovery: VaultRecoveryMeta;
  key: CryptoKey;
  recoveryKey: string;
}> {
  const masterBytes = generateMasterKeyBytes();
  try {
    const masterKey = await importMasterKeyNonExtractable(masterBytes);
    const metaSalt = new Uint8Array(new ArrayBuffer(16));
    crypto.getRandomValues(metaSalt);
    const canary = await encryptBytes(masterKey, new TextEncoder().encode(VAULT_CANARY));

    const meta: VaultMeta = {
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations: PBKDF2_ITERATIONS,
      salt: bytesToBase64(metaSalt),
      checkIv: canary.iv,
      checkCt: canary.ct,
    };

    const keyWrap = await buildKeyWrap(masterBytes, passphrase);
    const { recoveryKey, keyId } = generateRecoveryKey();
    const recoveryKek = await deriveRecoveryKek(recoveryKey);
    const wrappedRec = await wrapMasterKeyBytes(masterBytes, recoveryKek);
    const recovery: VaultRecoveryMeta = {
      v: 1,
      kdf: "SHA-256",
      wrappedKeyIv: wrappedRec.wrappedKeyIv,
      wrappedKeyCt: wrappedRec.wrappedKeyCt,
      keyId,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, "users", uid, "vault", "meta"), {
      ...meta,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, "users", uid, "vault", "keywrap"), {
      ...keyWrap,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, "users", uid, "vault", "recovery"), {
      ...recovery,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();

    await saveCachedVaultKey(uid, masterKey);
    return { meta, keyWrap, recovery, key: masterKey, recoveryKey };
  } finally {
    masterBytes.fill(0);
  }
}

export async function unlockExistingSyncVault(
  uid: string,
  passphrase: string,
  meta: VaultMeta,
  keyWrap: VaultKeyWrap | null
): Promise<CryptoKey> {
  const key = keyWrap
    ? await unlockViaKeyWrap(passphrase, keyWrap, meta)
    : await verifyAndUnlockVault(passphrase, meta);
  await saveCachedVaultKey(uid, key);
  return key;
}

/**
 * Generates (or rotates) a 160-bit Emergency Recovery Key wrapping the vault's Master Key.
 * Works for both envelope vaults (`vault/keywrap`) and legacy direct-derived `v: 1` vaults
 * (automatically saving `vault/keywrap` so future passphrase resets preserve all data).
 */
export async function createOrRotateRecoveryKey(
  uid: string,
  currentPassphrase: string,
  meta: VaultMeta,
  existingKeyWrap: VaultKeyWrap | null
): Promise<{ recoveryKey: string; recovery: VaultRecoveryMeta; keyWrap: VaultKeyWrap }> {
  const masterBytes = await unwrapMasterBytesWithPassphrase(currentPassphrase, meta, existingKeyWrap);
  try {
    const { recoveryKey, keyId } = generateRecoveryKey();
    const recoveryKek = await deriveRecoveryKek(recoveryKey);
    const wrappedRec = await wrapMasterKeyBytes(masterBytes, recoveryKek);
    const recovery: VaultRecoveryMeta = {
      v: 1,
      kdf: "SHA-256",
      wrappedKeyIv: wrappedRec.wrappedKeyIv,
      wrappedKeyCt: wrappedRec.wrappedKeyCt,
      keyId,
    };

    const keyWrap = existingKeyWrap ?? (await buildKeyWrap(masterBytes, currentPassphrase));
    const batch = writeBatch(db);
    if (!existingKeyWrap) {
      batch.set(doc(db, "users", uid, "vault", "keywrap"), {
        ...keyWrap,
        updatedAt: serverTimestamp(),
      });
    }
    batch.set(doc(db, "users", uid, "vault", "recovery"), {
      ...recovery,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();

    return { recoveryKey, recovery, keyWrap };
  } finally {
    masterBytes.fill(0);
  }
}

export async function recoverVaultWithRecoveryKey(
  uid: string,
  recoveryKeyInput: string,
  newPassphrase: string,
  meta: VaultMeta,
  recovery: VaultRecoveryMeta
): Promise<{ key: CryptoKey; keyWrap: VaultKeyWrap }> {
  const recoveryKek = await deriveRecoveryKek(recoveryKeyInput);
  let masterBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    masterBytes = await unwrapMasterKeyBytes(
      recovery.wrappedKeyIv,
      recovery.wrappedKeyCt,
      recoveryKek
    );
    const masterKey = await importMasterKeyNonExtractable(masterBytes);
    const ok = await verifyCachedKeyMatchesVault(masterKey, meta);
    if (!ok) {
      throw new Error("Recovery Key does not match this encrypted vault.");
    }

    const keyWrap = await buildKeyWrap(masterBytes, newPassphrase);
    await setDoc(doc(db, "users", uid, "vault", "keywrap"), {
      ...keyWrap,
      updatedAt: serverTimestamp(),
    });
    await saveCachedVaultKey(uid, masterKey);
    return { key: masterKey, keyWrap };
  } catch (err) {
    if (err instanceof Error && err.message.includes("Recovery Key")) throw err;
    throw new Error("Incorrect Recovery Key. Double-check all characters and dashes.");
  } finally {
    masterBytes?.fill(0);
  }
}

export async function sendRecoveryKeyByEmail(
  recoveryKey: string,
  keyId: string
): Promise<{ email: string; message: string }> {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in again before emailing your Recovery Key.");
  const idToken = await user.getIdToken();

  const resp = await fetch(`${AUTH_API_URL}/api/auth/vault/send-recovery-key`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ recoveryKey, keyId }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    email?: string;
    message?: string;
    error?: string;
  };

  if (!resp.ok) {
    throw new Error(data.error || "Could not email Recovery Key right now.");
  }
  return {
    email: data.email || user.email || "",
    message: data.message || "Recovery Key emailed.",
  };
}

/**
 * Deletes every encrypted message, media chunk, vault metadata doc, and local cache
 * cleanly so resetting a forgotten vault leaves zero orphaned ciphertext behind.
 */
export async function purgeAndResetVault(uid: string): Promise<void> {
  const mediaSnap = await getDocs(collection(db, "users", uid, "self_media"));
  for (const mediaDoc of mediaSnap.docs) {
    await deleteEncryptedMedia(uid, mediaDoc.id);
  }

  const msgSnap = await getDocs(collection(db, "users", uid, "self_messages"));
  if (!msgSnap.empty) {
    const docs = msgSnap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = writeBatch(db);
      for (const docSnap of docs.slice(i, i + 400)) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
    }
  }

  const vaultBatch = writeBatch(db);
  vaultBatch.delete(doc(db, "users", uid, "vault", "recovery"));
  vaultBatch.delete(doc(db, "users", uid, "vault", "keywrap"));
  vaultBatch.delete(doc(db, "users", uid, "vault", "meta"));
  await vaultBatch.commit();

  await clearCachedVaultKey(uid);
  try {
    localStorage.removeItem(`nexus_self_dm_${uid}`);
  } catch {
    // ignore storage errors
  }
}

export async function migrateLegacyLocalMessages(
  uid: string,
  vaultKey: CryptoKey
): Promise<number> {
  const storageKey = `nexus_self_dm_${uid}`;
  const legacy = await loadEncryptedList<SelfMessage>(uid, storageKey, isSelfMessage);
  if (legacy.items.length === 0) return 0;

  let migratedCount = 0;
  for (const msg of legacy.items) {
    try {
      await upsertEncryptedSelfMessage(uid, vaultKey, msg, true);
      migratedCount += 1;
    } catch {
      // Keep continuing for remaining messages
    }
  }
  if (migratedCount > 0) {
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore storage cleanup errors
    }
  }
  return migratedCount;
}

export function subscribeSelfMessages(
  uid: string,
  vaultKey: CryptoKey,
  onUpdate: (messages: SelfMessage[], decryptFailures: number) => void,
  onError: (message: string) => void
): Unsubscribe {
  const colRef = collection(db, "users", uid, "self_messages");
  const q = query(colRef, orderBy("createdAt", "asc"));

  return onSnapshot(
    q,
    async (snapshot) => {
      const results: SelfMessage[] = [];
      let failures = 0;

      for (const docSnap of snapshot.docs) {
        const data = docSnap.data();
        const envelope = {
          v: data.v,
          alg: data.alg,
          iv: data.iv,
          ct: data.ct,
        };
        if (!isEncryptedEnvelope(envelope)) {
          failures += 1;
          continue;
        }
        try {
          const decrypted = await decryptJsonPayload<unknown>(vaultKey, envelope);
          if (isSelfMessage(decrypted)) {
            results.push(decrypted);
          } else {
            failures += 1;
          }
        } catch {
          failures += 1;
        }
      }

      onUpdate(results, failures);
    },
    (err) => {
      onError(err instanceof Error ? err.message : "Failed to sync encrypted messages.");
    }
  );
}

export async function upsertEncryptedSelfMessage(
  uid: string,
  vaultKey: CryptoKey,
  message: SelfMessage,
  isCreate: boolean
): Promise<void> {
  const envelope: EncryptedEnvelope = await encryptJsonPayload(vaultKey, message);
  const ref = doc(db, "users", uid, "self_messages", message.id);

  if (isCreate) {
    await setDoc(ref, {
      v: envelope.v,
      alg: envelope.alg,
      iv: envelope.iv,
      ct: envelope.ct,
      clientUpdatedAt: Date.now(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } else {
    await updateDoc(ref, {
      v: envelope.v,
      alg: envelope.alg,
      iv: envelope.iv,
      ct: envelope.ct,
      clientUpdatedAt: Date.now(),
      updatedAt: serverTimestamp(),
    });
  }
}

export async function deleteEncryptedSelfMessage(
  uid: string,
  message: SelfMessage
): Promise<void> {
  if (message.attachments && message.attachments.length > 0) {
    await Promise.allSettled(
      message.attachments.map((att) => deleteEncryptedMedia(uid, att.id))
    );
  }
  await deleteDoc(doc(db, "users", uid, "self_messages", message.id));
}

export async function uploadEncryptedMedia(
  uid: string,
  vaultKey: CryptoKey,
  file: File,
  onProgress?: (pct: number) => void
): Promise<AttachmentMeta> {
  if (file.size <= 0) {
    throw new Error(`"${file.name}" is empty.`);
  }
  if (file.size > MAX_MEDIA_FILE_BYTES) {
    throw new Error(`"${file.name}" exceeds the 10 MB synced file limit.`);
  }

  const { kind, language, mimeType } = classifyAttachment(file);
  const mediaId = `${Date.now()}-${crypto.randomUUID().slice(0, 12)}`;
  const rawBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  const chunkCount = Math.max(1, Math.ceil(rawBytes.byteLength / MEDIA_CHUNK_BYTES));

  const metaRef = doc(db, "users", uid, "self_media", mediaId);
  await setDoc(metaRef, {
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
      const encrypted = await encryptBytes(vaultKey, slice);

      await setDoc(doc(db, "users", uid, "self_media", mediaId, "chunks", String(i)), {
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
    void deleteEncryptedMedia(uid, mediaId);
    throw err;
  }

  // Cache encrypted copy locally for instant preview without re-downloading chunks.
  await cacheEncryptedMediaBlob(uid, mediaId, vaultKey, rawBytes);

  return {
    id: mediaId,
    name: file.name,
    mimeType,
    size: rawBytes.byteLength,
    kind,
    chunkCount,
    language,
  };
}

export async function downloadEncryptedMedia(
  uid: string,
  vaultKey: CryptoKey,
  meta: AttachmentMeta
): Promise<Blob> {
  const cached = await readCachedMediaBlob(uid, meta.id, vaultKey);
  if (cached) {
    return new Blob([cached], { type: meta.mimeType });
  }

  const chunksSnap = await getDocs(
    query(collection(db, "users", uid, "self_media", meta.id, "chunks"), orderBy("index", "asc"))
  );

  if (chunksSnap.empty) {
    throw new Error("Encrypted media chunks are still syncing or unavailable.");
  }

  const decryptedParts: Uint8Array[] = [];
  let totalLength = 0;

  for (const chunkDoc of chunksSnap.docs) {
    const data = chunkDoc.data();
    const iv = typeof data.iv === "string" ? data.iv : "";
    const ct = typeof data.ct === "string" ? data.ct : "";
    if (!iv || !ct) {
      throw new Error("Encrypted media chunk is corrupted.");
    }
    const plain = new Uint8Array(await decryptBytes(vaultKey, iv, ct));
    decryptedParts.push(plain);
    totalLength += plain.byteLength;
  }

  const combined = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const part of decryptedParts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }

  // Validate sanity against encrypted base64 encoding mismatch
  if (combined.byteLength === 0 && meta.size > 0 && base64ToBytes("AA==").length > 0) {
    throw new Error("Decrypted media is empty.");
  }

  await cacheEncryptedMediaBlob(uid, meta.id, vaultKey, combined);
  return new Blob([combined], { type: meta.mimeType });
}

export async function deleteEncryptedMedia(uid: string, mediaId: string): Promise<void> {
  await deleteCachedMediaBlob(uid, mediaId);
  const chunksSnap = await getDocs(collection(db, "users", uid, "self_media", mediaId, "chunks"));
  if (!chunksSnap.empty) {
    const batch = writeBatch(db);
    for (const chunkDoc of chunksSnap.docs) {
      batch.delete(chunkDoc.ref);
    }
    await batch.commit();
  }
  await deleteDoc(doc(db, "users", uid, "self_media", mediaId));
}
