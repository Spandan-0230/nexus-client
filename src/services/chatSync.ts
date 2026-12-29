import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Unsubscribe,
} from "firebase/firestore";
import { auth, db, isFirestoreAssertionError } from "../lib/firebase";
import { registerLogoutHook, toUserErrorMessage } from "./authBridge";
import { clearOutboxForUser } from "./offlineOutbox";
import {
  base64ToBytes,
  buildKeyWrap,
  bytesToBase64,
  cacheEncryptedMediaBlob,
  cacheIdentityKeyPair,
  clearMediaCache,
  clearSharedKeyCache,
  clearTrustedDeviceKeys,
  decryptBytes,
  decryptIdentityBundle,
  decryptJsonPayload,
  deleteCachedMediaBlob,
  deriveRecoveryKek,
  encryptBytes,
  encryptJsonPayload,
  generateEncryptedIdentityBundle,
  generateMasterKeyBytes,
  generateRecoveryKey,
  getVaultAuthEpoch,
  importMasterKeyNonExtractable,
  isEncryptedEnvelope,
  isValidIdentityPublicKeyJwk,
  loadCachedIdentityKeyPair,
  loadCachedVaultKey,
  loadEncryptedList,
  MAX_MEDIA_FILE_BYTES,
  MEDIA_CHUNK_BYTES,
  PBKDF2_ITERATIONS,
  readCachedMediaBlob,
  saveCachedVaultKey,
  saveEncryptedList,
  unwrapMasterBytesWithPassphrase,
  unwrapMasterKeyBytes,
  VAULT_CANARY,
  verifyCachedKeyMatchesVault,
  wrapMasterKeyBytes,
  type EncryptedEnvelope,
  type IdentityPublicKeyJwk,
  type VaultKeyWrap,
  type VaultMeta,
  type VaultRecoveryMeta,
} from "./e2ee";

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/+$/, "");

function formatSyncError(err: unknown, fallback: string): string {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : "";
  if (code === "resource-exhausted") {
    return "Service is temporarily busy due to daily usage limits. Please try again later.";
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

export interface ReplyRef {
  id: string;
  snippet: string;
  authorUid?: string;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "video" | "audio" | "code" | "text" | "pdf" | "file";
  chunkCount: number;
  language?: string;
  spoiler?: boolean;
  alt?: string;
}

export const EDIT_WINDOW_MS = 15 * 60 * 1000;
export const MAX_SELF_TEXT_LENGTH = 16_000;

export type MessageDeliveryStatus = "sending" | "synced" | "error" | "queued";

export interface SelfMessage {
  id: string;
  text: string;
  timestamp: string;
  createdAt?: string;
  createdAtMs?: number;
  editedAt?: number;
  pinned?: boolean;
  note?: string;
  replyTo?: ReplyRef;
  attachments?: AttachmentMeta[];
  /** Local-only transient delivery indicator (never stored in ciphertext). */
  deliveryStatus?: MessageDeliveryStatus;
}

const VALID_MIN_EPOCH_MS = 1_600_000_000_000;
const VALID_MAX_EPOCH_MS = 4_000_000_000_000;

export function getMessageCreatedMs(msg: {
  createdAtMs?: number;
  createdAt?: string | number;
  id?: string;
}): number | null {
  if (typeof msg.createdAtMs === "number" && Number.isFinite(msg.createdAtMs) && msg.createdAtMs > 0) {
    return msg.createdAtMs;
  }
  if (typeof msg.createdAt === "number" && Number.isFinite(msg.createdAt) && msg.createdAt > 0) {
    return msg.createdAt;
  }
  if (typeof msg.createdAt === "string" && msg.createdAt.trim()) {
    const parsed = Date.parse(msg.createdAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (typeof msg.id === "string") {
    const prefix = msg.id.split("-")[0];
    if (prefix && /^\d{13}$/.test(prefix)) {
      const ts = Number(prefix);
      if (ts >= VALID_MIN_EPOCH_MS && ts <= VALID_MAX_EPOCH_MS) return ts;
    }
  }
  return null;
}

const MAX_FUTURE_EDIT_SKEW_MS = 5 * 60_000;

export function canEditMessage(
  msg: { createdAtMs?: number; createdAt?: string | number; id?: string },
  now: number = Date.now()
): boolean {
  const createdMs = getMessageCreatedMs(msg);
  if (createdMs === null) return false;
  if (createdMs > now + MAX_FUTURE_EDIT_SKEW_MS) return false;
  return now - createdMs <= EDIT_WINDOW_MS;
}

export function getEditRemainingMs(
  msg: { createdAtMs?: number; createdAt?: string | number; id?: string },
  now: number = Date.now()
): number {
  const createdMs = getMessageCreatedMs(msg);
  if (createdMs === null) return 0;
  return Math.min(EDIT_WINDOW_MS, Math.max(0, EDIT_WINDOW_MS - (now - createdMs)));
}

function normalizeSelfMessage(
  raw: Omit<SelfMessage, "editedAt"> & { editedAt?: number | string }
): SelfMessage {
  const createdAtMs = getMessageCreatedMs(raw) ?? undefined;
  let editedAt: number | undefined;
  if (typeof raw.editedAt === "number" && Number.isFinite(raw.editedAt) && raw.editedAt > 0) {
    editedAt = raw.editedAt;
  } else if (typeof raw.editedAt === "string" && raw.editedAt.trim()) {
    const parsed = Date.parse(raw.editedAt);
    if (Number.isFinite(parsed) && parsed > 0) editedAt = parsed;
  }
  const { deliveryStatus: _ignored, editedAt: _oldEditedAt, ...clean } = raw;
  return {
    ...clean,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(editedAt !== undefined ? { editedAt } : {}),
  };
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

export function isVoiceNoteFileName(name: string): boolean {
  return /^voice[-_ ]?(message|note)/i.test(name.trim());
}

/** Handles both newly classified audio files and legacy WebM voice notes saved with kind="video". */
export function isAudioAttachment(
  att: Pick<AttachmentMeta, "kind" | "mimeType" | "name">
): boolean {
  if (att.kind === "audio") return true;
  if (att.kind !== "video") return false;
  const mime = (att.mimeType || "").toLowerCase();
  return mime.startsWith("audio/") || isVoiceNoteFileName(att.name);
}

/** Ensures legacy WebM voice notes deserialize with an audio MIME type across WebView2 & Android WebView. */
export function getEffectiveAttachmentMime(
  att: Pick<AttachmentMeta, "kind" | "mimeType" | "name">
): string {
  const raw = att.mimeType || "";
  if (isAudioAttachment(att)) {
    if (raw.toLowerCase().startsWith("audio/")) return raw;
    if (raw.toLowerCase().startsWith("video/")) return raw.replace(/^video\//i, "audio/");
    return "audio/webm";
  }
  return raw || "application/octet-stream";
}

export function describeAttachmentListPreview(attachments?: AttachmentMeta[]): string {
  if (!attachments || attachments.length === 0) return "";
  if (attachments.length === 1) {
    const att = attachments[0];
    if (isAudioAttachment(att)) {
      return isVoiceNoteFileName(att.name) ? "Voice message" : `Audio: ${att.name}`;
    }
    if (att.kind === "image") return "Photo";
    if (att.kind === "video") return "Video";
    return att.name;
  }
  return `${attachments.length} attachments`;
}

export function classifyAttachment(file: File): {
  kind: AttachmentMeta["kind"];
  language?: string;
  mimeType: string;
} {
  const nameLower = file.name.toLowerCase();
  const ext = nameLower.includes(".") ? nameLower.split(".").pop() || "" : "";
  const mime = (file.type || "").toLowerCase();

  // Check explicit audio/video MIME types before extension fallbacks so audio/webm
  // voice notes are never misclassified as video by the .webm extension.
  if (mime.startsWith("audio/")) {
    return { kind: "audio", mimeType: file.type || `audio/${ext || "webm"}` };
  }
  if (mime.startsWith("video/")) {
    return { kind: "video", mimeType: file.type || `video/${ext || "mp4"}` };
  }
  if (mime.startsWith("image/") || /^(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(ext)) {
    return { kind: "image", mimeType: file.type || `image/${ext === "jpg" ? "jpeg" : ext}` };
  }
  if (isVoiceNoteFileName(nameLower) || /^(mp3|wav|ogg|m4a|flac|aac|opus|weba)$/.test(ext)) {
    return { kind: "audio", mimeType: file.type || `audio/${ext || "mpeg"}` };
  }
  if (/^(mp4|webm|mov|m4v|ogv)$/.test(ext)) {
    return { kind: "video", mimeType: file.type || `video/${ext || "mp4"}` };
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

const inFlightIdentity = new Map<
  string,
  Promise<{ pair: CryptoKeyPair; publicJwk: IdentityPublicKeyJwk }>
>();
const verifiedIdentityByVaultKey = new WeakMap<CryptoKey, Set<string>>();
let lastActiveVaultUid: string | null = null;
let identityEpoch = 0;

function isIdentityVerifiedForKey(uid: string, vaultKey: CryptoKey): boolean {
  return verifiedIdentityByVaultKey.get(vaultKey)?.has(uid) ?? false;
}

function markIdentityVerifiedForKey(uid: string, vaultKey: CryptoKey): void {
  let uids = verifiedIdentityByVaultKey.get(vaultKey);
  if (!uids) {
    uids = new Set<string>();
    verifiedIdentityByVaultKey.set(vaultKey, uids);
  }
  uids.add(uid);
}

function sameIdentityPublicKey(
  a: IdentityPublicKeyJwk | null | undefined,
  b: IdentityPublicKeyJwk | null | undefined
): boolean {
  return Boolean(a && b && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y);
}

function extractVaultIdentityEnvelope(
  data: Record<string, unknown> | undefined
): EncryptedEnvelope {
  const envelope = { v: data?.v, alg: data?.alg, iv: data?.iv, ct: data?.ct };
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error("Encrypted identity keypair metadata is invalid.");
  }
  return envelope;
}

// Automatically wipe trusted-device vault keys, cached ECDH keys, and derived
// conversation keys whenever authBridge logs out or forces sign-out on deletion.
registerLogoutHook(async (uid) => {
  identityEpoch += 1;
  inFlightIdentity.clear();
  const target = uid || lastActiveVaultUid;
  lastActiveVaultUid = null;
  if (target) {
    await clearTrustedDeviceKeys(target);
  } else {
    clearSharedKeyCache();
  }
});

function parseVaultIdentityPublicKey(
  raw: Record<string, unknown> | undefined
): IdentityPublicKeyJwk | null {
  if (!raw) return null;
  return isValidIdentityPublicKeyJwk(raw.publicKey) ? raw.publicKey : null;
}

/**
 * Ensures the user's vault-backed ECDH P-256 identity keypair exists in
 * `users/{uid}/vault/identity` (encrypted under the master vault key) and is cached
 * locally as a non-extractable CryptoKeyPair. Reconciles once per vault key against
 * the server doc so a vault reset on another device never leaves a stale local pair.
 */
export async function ensureVaultIdentityKeyPair(
  uid: string,
  vaultKey: CryptoKey
): Promise<{ pair: CryptoKeyPair; publicJwk: IdentityPublicKeyJwk }> {
  lastActiveVaultUid = uid;
  const cached = await loadCachedIdentityKeyPair(uid);
  if (cached && isIdentityVerifiedForKey(uid, vaultKey)) return cached;

  const existingPromise = inFlightIdentity.get(uid);
  if (existingPromise) return existingPromise;
  const startEpoch = identityEpoch;

  const work = (async () => {
    const idRef = doc(db, "users", uid, "vault", "identity");
    const decryptAndCacheWinningDoc = async (
      data: Record<string, unknown> | undefined
    ): Promise<{ pair: CryptoKeyPair; publicJwk: IdentityPublicKeyJwk }> => {
      const envelope = extractVaultIdentityEnvelope(data);
      const decrypted = await decryptIdentityBundle(vaultKey, envelope);
      if (startEpoch !== identityEpoch) {
        return decrypted;
      }
      if (cached && !sameIdentityPublicKey(cached.publicJwk, decrypted.publicJwk)) {
        clearSharedKeyCache(uid);
      }
      await cacheIdentityKeyPair(uid, decrypted.pair, decrypted.publicJwk);
      markIdentityVerifiedForKey(uid, vaultKey);
      return decrypted;
    };

    let snap;
    try {
      snap = await getDoc(idRef);
    } catch (err) {
      // Allow offline usage when a local identity keypair is already cached.
      if (cached) return cached;
      throw err;
    }

    if (snap.exists()) {
      const data = snap.data();
      const remotePubKey = parseVaultIdentityPublicKey(data);
      if (cached && remotePubKey && sameIdentityPublicKey(cached.publicJwk, remotePubKey)) {
        markIdentityVerifiedForKey(uid, vaultKey);
        return cached;
      }
      return decryptAndCacheWinningDoc(data);
    }

    // Generate once outside the transaction, then atomically create only if still absent
    // so simultaneous first-time setup on Desktop + Android always converges on one keypair.
    const bundle = await generateEncryptedIdentityBundle(vaultKey);
    try {
      const existingData = await runTransaction(db, async (tx) => {
        const txSnap = await tx.get(idRef);
        if (txSnap.exists()) {
          return txSnap.data() as Record<string, unknown>;
        }
        tx.set(idRef, {
          v: bundle.envelope.v,
          alg: bundle.envelope.alg,
          iv: bundle.envelope.iv,
          ct: bundle.envelope.ct,
          publicKey: bundle.publicJwk,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return null;
      });
      if (existingData) {
        return decryptAndCacheWinningDoc(existingData);
      }
      if (startEpoch !== identityEpoch) {
        return { pair: bundle.pair, publicJwk: bundle.publicJwk };
      }
      if (cached && !sameIdentityPublicKey(cached.publicJwk, bundle.publicJwk)) {
        clearSharedKeyCache(uid);
      }
      await cacheIdentityKeyPair(uid, bundle.pair, bundle.publicJwk);
      if (startEpoch !== identityEpoch) {
        return { pair: bundle.pair, publicJwk: bundle.publicJwk };
      }
      markIdentityVerifiedForKey(uid, vaultKey);
      return { pair: bundle.pair, publicJwk: bundle.publicJwk };
    } catch (txErr) {
      const code =
        typeof txErr === "object" && txErr !== null && "code" in txErr
          ? String((txErr as { code?: unknown }).code || "")
          : "";
      if (code === "permission-denied" || code === "already-exists" || code === "aborted") {
        const retrySnap = await getDoc(idRef);
        if (retrySnap.exists()) {
          return decryptAndCacheWinningDoc(retrySnap.data());
        }
      }
      throw txErr;
    }
  })().finally(() => {
    inFlightIdentity.delete(uid);
  });

  inFlightIdentity.set(uid, work);
  return work;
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
      identityPublicKey?: IdentityPublicKeyJwk;
    }
  | { status: "error"; message: string }
> {
  try {
    const [metaSnap, wrapSnap, recSnap, idSnap] = await Promise.all([
      getDoc(doc(db, "users", uid, "vault", "meta")),
      getDoc(doc(db, "users", uid, "vault", "keywrap")),
      getDoc(doc(db, "users", uid, "vault", "recovery")),
      getDoc(doc(db, "users", uid, "vault", "identity")),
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
    const identityPublicKey = idSnap.exists()
      ? (parseVaultIdentityPublicKey(idSnap.data()) ?? undefined)
      : undefined;

    const cachedKey = await loadCachedVaultKey(uid);
    if (cachedKey) {
      const ok = await verifyCachedKeyMatchesVault(cachedKey, meta);
      if (ok) {
        if (idSnap.exists() && identityPublicKey) {
          const cachedIdentity = await loadCachedIdentityKeyPair(uid);
          if (cachedIdentity && sameIdentityPublicKey(cachedIdentity.publicJwk, identityPublicKey)) {
            markIdentityVerifiedForKey(uid, cachedKey);
          } else {
            try {
              const epochAtStart = getVaultAuthEpoch();
              const envelope = extractVaultIdentityEnvelope(idSnap.data());
              const decrypted = await decryptIdentityBundle(cachedKey, envelope);
              if (epochAtStart !== getVaultAuthEpoch()) {
                return { status: "needs_unlock", meta, keyWrap, recovery };
              }
              clearSharedKeyCache(uid);
              await cacheIdentityKeyPair(uid, decrypted.pair, decrypted.publicJwk);
              markIdentityVerifiedForKey(uid, cachedKey);
            } catch {
              // Keep cachedKey; ensureVaultIdentityKeyPair will retry/surface if needed.
              clearSharedKeyCache(uid);
            }
          }
        }
        lastActiveVaultUid = uid;
        return {
          status: "unlocked",
          meta,
          keyWrap,
          recovery,
          key: cachedKey,
          identityPublicKey,
        };
      }
      await clearTrustedDeviceKeys(uid);
    }
    return { status: "needs_unlock", meta, keyWrap, recovery };
  } catch (err) {
    return {
      status: "error",
      message: formatSyncError(err, "Could not connect to encrypted sync."),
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
  identityPublicKey: IdentityPublicKeyJwk;
}> {
  const myVaultEpoch = getVaultAuthEpoch();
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
    const identityBundle = await generateEncryptedIdentityBundle(masterKey);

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
    batch.set(doc(db, "users", uid, "vault", "identity"), {
      v: identityBundle.envelope.v,
      alg: identityBundle.envelope.alg,
      iv: identityBundle.envelope.iv,
      ct: identityBundle.envelope.ct,
      publicKey: identityBundle.publicJwk,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();

    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while setting up encryption. Please sign in again.");
    }
    await saveCachedVaultKey(uid, masterKey, masterBytes);
    await cacheIdentityKeyPair(uid, identityBundle.pair, identityBundle.publicJwk);
    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while setting up encryption. Please sign in again.");
    }
    markIdentityVerifiedForKey(uid, masterKey);
    lastActiveVaultUid = uid;
    return {
      meta,
      keyWrap,
      recovery,
      key: masterKey,
      recoveryKey,
      identityPublicKey: identityBundle.publicJwk,
    };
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
  const myVaultEpoch = getVaultAuthEpoch();
  const masterBytes = await unwrapMasterBytesWithPassphrase(passphrase, meta, keyWrap);
  try {
    const key = await importMasterKeyNonExtractable(masterBytes);
    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while unlocking vault. Please sign in again.");
    }
    await saveCachedVaultKey(uid, key, masterBytes);
    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while unlocking vault. Please sign in again.");
    }
    lastActiveVaultUid = uid;
    // Warm vault-backed ECDH identity keypair in background without delaying unlock UI.
    void ensureVaultIdentityKeyPair(uid, key).catch(() => undefined);
    return key;
  } finally {
    masterBytes.fill(0);
  }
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
  const myVaultEpoch = getVaultAuthEpoch();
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
    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while recovering vault. Please sign in again.");
    }
    await setDoc(doc(db, "users", uid, "vault", "keywrap"), {
      ...keyWrap,
      updatedAt: serverTimestamp(),
    });
    if (myVaultEpoch !== getVaultAuthEpoch()) {
      throw new Error("Session changed while recovering vault. Please sign in again.");
    }
    await saveCachedVaultKey(uid, masterKey, masterBytes);
    lastActiveVaultUid = uid;
    void ensureVaultIdentityKeyPair(uid, masterKey).catch(() => undefined);
    return { key: masterKey, keyWrap };
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("Recovery Key") || err.message.includes("Session changed"))
    ) {
      throw err;
    }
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

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  let resp: Response;
  try {
    resp = await fetch(`${AUTH_API_URL}/api/auth/vault/send-recovery-key`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ recoveryKey, keyId }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Email request timed out. Please try again.");
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }

  const data = (await resp.json().catch(() => ({}))) as {
    email?: string;
    message?: string;
    error?: string;
  };

  if (!resp.ok) {
    if (resp.status === 429) {
      throw new Error(data.error || "Too many email requests. Please wait 15 minutes and try again.");
    }
    throw new Error(
      data.error ? toUserErrorMessage(new Error(data.error), "Could not email Recovery Key right now.") : "Could not email Recovery Key right now."
    );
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

  for (const subName of ["self_messages", "dm_notes", "group_notes"] as const) {
    const snap = await getDocs(collection(db, "users", uid, subName));
    if (!snap.empty) {
      const docs = snap.docs;
      for (let i = 0; i < docs.length; i += 400) {
        const batch = writeBatch(db);
        for (const docSnap of docs.slice(i, i + 400)) {
          batch.delete(docSnap.ref);
        }
        await batch.commit();
      }
    }
  }

  const vaultBatch = writeBatch(db);
  vaultBatch.delete(doc(db, "users", uid, "vault", "identity"));
  vaultBatch.delete(doc(db, "users", uid, "vault", "recovery"));
  vaultBatch.delete(doc(db, "users", uid, "vault", "keywrap"));
  vaultBatch.delete(doc(db, "users", uid, "vault", "meta"));
  await vaultBatch.commit();

  await clearTrustedDeviceKeys(uid);
  await Promise.allSettled([clearMediaCache(uid), clearOutboxForUser(uid)]);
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
  const remaining: SelfMessage[] = [];
  for (const msg of legacy.items) {
    try {
      const existing = await getDoc(doc(db, "users", uid, "self_messages", msg.id));
      if (existing.exists()) {
        migratedCount += 1;
        continue;
      }
      await upsertEncryptedSelfMessage(uid, vaultKey, msg, true);
      migratedCount += 1;
    } catch {
      remaining.push(msg);
    }
  }
  try {
    if (remaining.length === 0) {
      localStorage.removeItem(storageKey);
    } else if (migratedCount > 0) {
      await saveEncryptedList(uid, storageKey, remaining);
    }
  } catch {
    // Keep remaining legacy items intact if rewrite fails.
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
  const decryptCache = new Map<string, { sig: string; msg: SelfMessage }>();
  let disposed = false;
  let seq = 0;

  const unsub = onSnapshot(
    q,
    { includeMetadataChanges: true },
    async (snapshot) => {
      const mySeq = (seq += 1);
      const results: SelfMessage[] = [];
      let failures = 0;
      const liveIds = new Set<string>();

      for (const docSnap of snapshot.docs) {
        if (disposed || mySeq !== seq) return;
        liveIds.add(docSnap.id);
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
        const sig = `${envelope.iv}:${envelope.ct}`;
        const deliveryStatus: MessageDeliveryStatus = docSnap.metadata.hasPendingWrites
          ? "sending"
          : "synced";

        const cached = decryptCache.get(docSnap.id);
        if (cached && cached.sig === sig) {
          results.push({ ...cached.msg, deliveryStatus });
          continue;
        }

        try {
          const decrypted = await decryptJsonPayload<unknown>(vaultKey, envelope);
          if (disposed || mySeq !== seq) return;
          if (isSelfMessage(decrypted)) {
            const normalized = normalizeSelfMessage(decrypted);
            decryptCache.set(docSnap.id, { sig, msg: normalized });
            results.push({ ...normalized, deliveryStatus });
          } else {
            failures += 1;
          }
        } catch {
          if (disposed || mySeq !== seq) return;
          failures += 1;
        }
      }

      if (disposed || mySeq !== seq) return;
      for (const cachedId of Array.from(decryptCache.keys())) {
        if (!liveIds.has(cachedId)) decryptCache.delete(cachedId);
      }

      onUpdate(results, failures);
    },
    (err) => {
      if (disposed) return;
      onError(formatSyncError(err, "Failed to sync encrypted messages."));
    }
  );

  return () => {
    disposed = true;
    unsub();
  };
}

export async function upsertEncryptedSelfMessage(
  uid: string,
  vaultKey: CryptoKey,
  message: SelfMessage,
  isCreate: boolean
): Promise<void> {
  const { deliveryStatus: _ignored, ...clean } = message;
  const payload: SelfMessage = {
    ...clean,
    createdAtMs: getMessageCreatedMs(clean) ?? Date.now(),
  };
  const envelope: EncryptedEnvelope = await encryptJsonPayload(vaultKey, payload);
  const ref = doc(db, "users", uid, "self_messages", message.id);

  if (isCreate) {
    try {
      await setDoc(ref, {
        v: envelope.v,
        alg: envelope.alg,
        iv: envelope.iv,
        ct: envelope.ct,
        clientUpdatedAt: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code || "")
          : "";
      // Retrying a create whose doc already exists hits `allow update` and fails
      // immutable `createdAt`; preserve the server's `createdAt` via updateDoc instead.
      if (code === "permission-denied") {
        const existing = await getDoc(ref).catch(() => null);
        if (existing?.exists()) {
          await updateDoc(ref, {
            v: envelope.v,
            alg: envelope.alg,
            iv: envelope.iv,
            ct: envelope.ct,
            clientUpdatedAt: Date.now(),
            updatedAt: serverTimestamp(),
          });
          return;
        }
      }
      throw err;
    }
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

/**
 * Edits an existing self-DM message strictly enforcing the 15-minute edit window
 * and stamping `editedAt` (epoch ms).
 */
export async function editSelfMessage(
  uid: string,
  vaultKey: CryptoKey,
  existing: SelfMessage,
  newText: string
): Promise<SelfMessage> {
  const trimmed = newText.trim();
  if (!trimmed) {
    throw new Error("Message cannot be empty.");
  }
  if (trimmed.length > MAX_SELF_TEXT_LENGTH) {
    throw new Error(`Message exceeds the ${MAX_SELF_TEXT_LENGTH.toLocaleString()} character limit.`);
  }
  if (!canEditMessage(existing)) {
    throw new Error("Messages can only be edited within 15 minutes of sending.");
  }
  const updated: SelfMessage = {
    ...existing,
    text: trimmed,
    createdAtMs: getMessageCreatedMs(existing) ?? Date.now(),
    editedAt: Date.now(),
  };
  await upsertEncryptedSelfMessage(uid, vaultKey, updated, false);
  return { ...updated, deliveryStatus: "synced" };
}

export async function deleteEncryptedSelfMessage(
  uid: string,
  message: SelfMessage
): Promise<void> {
  // Delete the parent message document first so a failed delete never leaves orphaned dead attachments.
  await deleteDoc(doc(db, "users", uid, "self_messages", message.id));
  if (message.attachments && message.attachments.length > 0) {
    await Promise.allSettled(
      message.attachments.map((att) => deleteEncryptedMedia(uid, att.id))
    );
  }
}

export async function uploadEncryptedMedia(
  uid: string,
  vaultKey: CryptoKey,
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
    void deleteEncryptedMedia(uid, mediaId).catch(() => undefined);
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
    ...(extras?.spoiler ? { spoiler: true } : {}),
    ...(extras?.alt?.trim() ? { alt: extras.alt.trim().slice(0, 300) } : {}),
  };
}

export async function downloadEncryptedMedia(
  uid: string,
  vaultKey: CryptoKey,
  meta: AttachmentMeta,
  onProgress?: (bytesDone: number, totalBytes: number) => void
): Promise<Blob> {
  const mime = getEffectiveAttachmentMime(meta);
  const cached = await readCachedMediaBlob(uid, meta.id, vaultKey);
  if (cached) {
    onProgress?.(cached.byteLength, cached.byteLength || meta.size);
    return new Blob([cached], { type: mime });
  }

  const chunksSnap = await getDocs(
    query(collection(db, "users", uid, "self_media", meta.id, "chunks"), orderBy("index", "asc"))
  );

  if (chunksSnap.empty) {
    throw new Error("This file is still uploading or unavailable.");
  }
  if (meta.chunkCount > 0 && chunksSnap.size < meta.chunkCount) {
    throw new Error("This file is incomplete or still uploading.");
  }

  const decryptedParts: Uint8Array[] = [];
  let totalLength = 0;

  for (let i = 0; i < chunksSnap.docs.length; i += 1) {
    const chunkDoc = chunksSnap.docs[i];
    const data = chunkDoc.data();
    const expectedIdx = i;
    if (chunkDoc.id !== String(expectedIdx) || data.index !== expectedIdx) {
      throw new Error("This file appears corrupted and could not be opened.");
    }
    const iv = typeof data.iv === "string" ? data.iv : "";
    const ct = typeof data.ct === "string" ? data.ct : "";
    if (!iv || !ct) {
      throw new Error("This file appears corrupted and could not be opened.");
    }
    const plain = new Uint8Array(await decryptBytes(vaultKey, iv, ct));
    decryptedParts.push(plain);
    totalLength += plain.byteLength;
    onProgress?.(totalLength, Math.max(meta.size, totalLength));
  }

  if (meta.size > 0 && totalLength !== meta.size) {
    throw new Error("This file appears corrupted and could not be opened.");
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
  return new Blob([combined], { type: mime });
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
