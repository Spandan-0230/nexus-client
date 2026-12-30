/**
 * Nexus Zero-Knowledge End-to-End Encryption (E2EE) service.
 *
 * Cross-platform contract (compatible with Desktop WebView2/Web & Android):
 * - Key derivation: PBKDF2-HMAC-SHA256, 310,000 iterations, 16-byte random salt -> 256-bit AES-GCM key.
 * - Authenticated encryption: AES-256-GCM, fresh 12-byte random IV per payload/chunk, 128-bit tag
 *   appended to ciphertext (standard Web Crypto & javax.crypto `AES/GCM/NoPadding` format).
 * - Encoding: standard Base64 (no line wraps).
 * - Key caching: non-extractable `CryptoKey` handle stored in IndexedDB (`nexus_e2ee_keystore`) so
 *   users enter their Sync Passphrase once per device and stay silently unlocked across restarts.
 *   If IndexedDB refuses persistent `CryptoKey` storage (rare older WebViews), falls back to a
 *   same-origin `localStorage` raw-key copy with automatic upgrade back to IndexedDB and full
 *   cleanup on logout/explicit lock (trade-off: `localStorage` is readable by same-origin XSS).
 * - Media caching: encrypted blobs cached in IndexedDB (`nexus_media_cache`) to avoid redundant downloads.
 * - ECDH P-256 identity keypair: vault-backed per-user keypair encrypted with the master vault key
 *   and cached locally (non-extractable) for 1:1 Friend DMs via ECDH + HKDF-SHA256 -> AES-GCM-256.
 */

export interface EncryptedEnvelope {
  v: 1;
  alg: "AES-GCM-256";
  iv: string;
  ct: string;
}

export interface IdentityPublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface VaultMeta {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  checkIv: string;
  checkCt: string;
}

export interface VaultKeyWrap {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  wrappedKeyIv: string;
  wrappedKeyCt: string;
}

export interface VaultRecoveryMeta {
  v: 1;
  kdf: "SHA-256";
  wrappedKeyIv: string;
  wrappedKeyCt: string;
  keyId: string;
}

export const PBKDF2_ITERATIONS = 310_000;
export const VAULT_CANARY = "nexus-vault-ok-v1";
export const MAX_MEDIA_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file (chunked into Firestore)
export const MEDIA_CHUNK_BYTES = 512 * 1024; // 512 KB raw -> ~683 KB Base64 encrypted (< 1 MiB Firestore limit)
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars (no 0/O/1/I)
const MESSAGE_PAD_BUCKET = 256;

const KEYSTORE_DB_NAME = "nexus_e2ee_keystore";
const KEYSTORE_DB_VERSION = 1;
const KEYSTORE_STORE = "keys";

const MEDIA_CACHE_DB_NAME = "nexus_media_cache";
const MEDIA_CACHE_DB_VERSION = 1;
const MEDIA_CACHE_STORE = "blobs";

const AES_ALGO = { name: "AES-GCM", length: 256 } as const;
const ECDH_ALGO = { name: "ECDH", namedCurve: "P-256" } as const;
const JWK_COORD_RE = /^[A-Za-z0-9_-]{32,128}$/;

const TRUSTED_VAULT_LS_PREFIX = "nexus_trusted_vault_v1:";
const TRUSTED_VAULT_MODE_PREFIX = "nexus_trusted_mode_v1:";

const DM_HKDF_SALT = new TextEncoder().encode("nexus-dm-salt-v1");
const IDB_TIMEOUT_MS = 4000;

const memoryKeyFallback = new Map<string, CryptoKey>();
const memoryPairFallback = new Map<string, CryptoKeyPair>();
const memoryPubJwkFallback = new Map<string, IdentityPublicKeyJwk>();
const sharedKeyCache = new Map<string, CryptoKey>();
const privateKeyObjIds = new WeakMap<CryptoKey, number>();
let nextPrivateKeyObjId = 1;

function getPrivateKeyId(key: CryptoKey): string {
  let id = privateKeyObjIds.get(key);
  if (!id) {
    id = nextPrivateKeyObjId;
    nextPrivateKeyObjId += 1;
    privateKeyObjIds.set(key, id);
  }
  return `k${id}`;
}

function safeCloseDb(db: IDBDatabase | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // ignore close errors
  }
}

function safeLsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeLsSet(key: string, value: string): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeLsRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function openDb(name: string, version: number, storeName: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        safeCloseDb(db);
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(db);
    };

    timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);

    try {
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

async function idbGet<T>(
  dbName: string,
  version: number,
  storeName: string,
  key: string
): Promise<T | undefined> {
  const db = await openDb(dbName, version, storeName);
  if (!db) return undefined;
  return new Promise((resolve) => {
    let settled = false;
    let result: T | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tx: IDBTransaction | null = null;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      safeCloseDb(db);
      resolve(value);
    };

    timer = setTimeout(() => {
      try {
        tx?.abort();
      } catch {
        // ignore abort errors
      }
      finish(undefined);
    }, IDB_TIMEOUT_MS);

    try {
      tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => {
        result = req.result as T | undefined;
      };
      req.onerror = () => finish(undefined);
      tx.oncomplete = () => finish(result);
      tx.onerror = () => finish(undefined);
      tx.onabort = () => finish(undefined);
    } catch {
      finish(undefined);
    }
  });
}

async function idbSet<T>(
  dbName: string,
  version: number,
  storeName: string,
  key: string,
  value: T
): Promise<boolean> {
  const db = await openDb(dbName, version, storeName);
  if (!db) return false;
  return new Promise((resolve) => {
    let settled = false;
    let reqFailed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tx: IDBTransaction | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      safeCloseDb(db);
      resolve(ok);
    };

    timer = setTimeout(() => {
      try {
        tx?.abort();
      } catch {
        // ignore abort errors
      }
      finish(false);
    }, IDB_TIMEOUT_MS);

    try {
      tx = db.transaction(storeName, "readwrite");
      const req = tx.objectStore(storeName).put(value, key);
      req.onerror = () => {
        reqFailed = true;
      };
      // Resolve true ONLY after the transaction actually commits so callers never
      // delete localStorage fallback keys before durable persistence succeeds.
      tx.oncomplete = () => finish(!reqFailed);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    } catch {
      finish(false);
    }
  });
}

async function idbDelete(
  dbName: string,
  version: number,
  storeName: string,
  key: string
): Promise<void> {
  const db = await openDb(dbName, version, storeName);
  if (!db) return;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tx: IDBTransaction | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      safeCloseDb(db);
      resolve();
    };

    timer = setTimeout(() => {
      try {
        tx?.abort();
      } catch {
        // ignore abort errors
      }
      finish();
    }, IDB_TIMEOUT_MS);

    try {
      tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    candidate.alg === "AES-GCM-256" &&
    typeof candidate.iv === "string" &&
    typeof candidate.ct === "string"
  );
}

/* ================= Zero-Knowledge Sync Passphrase Vault ================= */

const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 1_000_000;
let vaultAuthEpoch = 0;

function assertSafePbkdf2Iterations(iterations: number): void {
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error("Invalid vault security parameters.");
  }
}

export async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  assertSafePbkdf2Iterations(iterations);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    AES_ALGO,
    false,
    ["encrypt", "decrypt"]
  );
}

export async function createVaultMeta(passphrase: string): Promise<{ meta: VaultMeta; key: CryptoKey }> {
  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);
  const key = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
  const canary = await encryptBytes(key, new TextEncoder().encode(VAULT_CANARY));

  return {
    key,
    meta: {
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations: PBKDF2_ITERATIONS,
      salt: bytesToBase64(salt),
      checkIv: canary.iv,
      checkCt: canary.ct,
    },
  };
}

export async function verifyAndUnlockVault(passphrase: string, meta: VaultMeta): Promise<CryptoKey> {
  const salt = base64ToBytes(meta.salt);
  const key = await deriveVaultKey(passphrase, salt, meta.iterations);
  try {
    const plain = await decryptBytes(key, meta.checkIv, meta.checkCt);
    const decoded = new TextDecoder().decode(plain);
    if (decoded !== VAULT_CANARY) {
      throw new Error("Incorrect sync passphrase.");
    }
    return key;
  } catch {
    throw new Error("Incorrect sync passphrase.");
  }
}

/* ================= Envelope Key Wrapping & Recovery Key ================= */

export function generateMasterKeyBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function importMasterKeyNonExtractable(
  rawBytes: Uint8Array<ArrayBufferLike>
): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(rawBytes), AES_ALGO, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function deriveExtractableVaultKeyBytes(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number = PBKDF2_ITERATIONS
): Promise<Uint8Array<ArrayBuffer>> {
  assertSafePbkdf2Iterations(iterations);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    256
  );
  return new Uint8Array(bits);
}

/**
 * Generates a 160-bit CSPRNG Recovery Key formatted as:
 * `NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (unambiguous Base32 alphabet).
 */
export function generateRecoveryKey(): { recoveryKey: string; keyId: string } {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  let chars = "";
  for (let i = 0; i < 32; i += 1) {
    chars += RECOVERY_ALPHABET[randomBytes[i] & 31];
  }
  const idBytes = new Uint8Array(8);
  crypto.getRandomValues(idBytes);
  let idChars = "";
  for (let i = 0; i < 8; i += 1) {
    idChars += RECOVERY_ALPHABET[idBytes[i] & 31];
  }
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 4) {
    groups.push(chars.slice(i, i + 4));
  }
  return {
    recoveryKey: `NX-${groups.join("-")}`,
    keyId: `${idChars.slice(0, 4)}-${idChars.slice(4, 8)}`,
  };
}

export function normalizeRecoveryKey(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const body = cleaned.length === 34 && cleaned.startsWith("NX") ? cleaned.slice(2) : cleaned;
  if (body.length !== 32 || !/^[A-HJ-NP-Z2-9]{32}$/.test(body)) {
    throw new Error("Recovery Key must look like NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX (no 0, 1, I, or O).");
  }
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 4) {
    groups.push(body.slice(i, i + 4));
  }
  return `NX-${groups.join("-")}`;
}

export async function deriveRecoveryKek(recoveryKey: string): Promise<CryptoKey> {
  const normalized = normalizeRecoveryKey(recoveryKey);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`nexus-recovery-v1:${normalized}`)
  );
  return crypto.subtle.importKey("raw", digest, AES_ALGO, false, ["encrypt", "decrypt"]);
}

export async function wrapMasterKeyBytes(
  masterKeyBytes: Uint8Array<ArrayBufferLike>,
  kek: CryptoKey
): Promise<{ wrappedKeyIv: string; wrappedKeyCt: string }> {
  const { iv, ct } = await encryptBytes(kek, masterKeyBytes);
  return { wrappedKeyIv: iv, wrappedKeyCt: ct };
}

export async function unwrapMasterKeyBytes(
  wrappedKeyIv: string,
  wrappedKeyCt: string,
  kek: CryptoKey
): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await decryptBytes(kek, wrappedKeyIv, wrappedKeyCt);
  if (buf.byteLength !== 32) {
    throw new Error("Unwrapped vault key has unexpected length.");
  }
  return new Uint8Array(buf);
}

export async function buildKeyWrap(
  masterKeyBytes: Uint8Array<ArrayBufferLike>,
  passphrase: string
): Promise<VaultKeyWrap> {
  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);
  const kek = await deriveVaultKey(passphrase, salt, PBKDF2_ITERATIONS);
  const wrapped = await wrapMasterKeyBytes(masterKeyBytes, kek);
  return {
    v: 1,
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    wrappedKeyIv: wrapped.wrappedKeyIv,
    wrappedKeyCt: wrapped.wrappedKeyCt,
  };
}

export async function unlockViaKeyWrap(
  passphrase: string,
  keyWrap: VaultKeyWrap,
  meta: VaultMeta
): Promise<CryptoKey> {
  const salt = base64ToBytes(keyWrap.salt);
  const kek = await deriveVaultKey(passphrase, salt, keyWrap.iterations);
  let masterBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    masterBytes = await unwrapMasterKeyBytes(keyWrap.wrappedKeyIv, keyWrap.wrappedKeyCt, kek);
    const masterKey = await importMasterKeyNonExtractable(masterBytes);
    const ok = await verifyCachedKeyMatchesVault(masterKey, meta);
    if (!ok) {
      throw new Error("Incorrect sync passphrase.");
    }
    return masterKey;
  } catch {
    throw new Error("Incorrect sync passphrase.");
  } finally {
    masterBytes?.fill(0);
  }
}

export async function unwrapMasterBytesWithPassphrase(
  passphrase: string,
  meta: VaultMeta,
  keyWrap: VaultKeyWrap | null
): Promise<Uint8Array<ArrayBuffer>> {
  if (keyWrap) {
    const salt = base64ToBytes(keyWrap.salt);
    const kek = await deriveVaultKey(passphrase, salt, keyWrap.iterations);
    try {
      const masterBytes = await unwrapMasterKeyBytes(
        keyWrap.wrappedKeyIv,
        keyWrap.wrappedKeyCt,
        kek
      );
      const testKey = await importMasterKeyNonExtractable(masterBytes);
      const ok = await verifyCachedKeyMatchesVault(testKey, meta);
      if (!ok) {
        masterBytes.fill(0);
        throw new Error("Incorrect sync passphrase.");
      }
      return masterBytes;
    } catch {
      throw new Error("Incorrect sync passphrase.");
    }
  }

  // Legacy direct-derived v1 vault
  const salt = base64ToBytes(meta.salt);
  const rawKeyBytes = await deriveExtractableVaultKeyBytes(passphrase, salt, meta.iterations);
  const testKey = await importMasterKeyNonExtractable(rawKeyBytes);
  const ok = await verifyCachedKeyMatchesVault(testKey, meta);
  if (!ok) {
    rawKeyBytes.fill(0);
    throw new Error("Incorrect sync passphrase.");
  }
  return rawKeyBytes;
}

export function getVaultAuthEpoch(): number {
  return vaultAuthEpoch;
}

const lastVaultWriteEpoch = new Map<string, number>();

const lastVaultWriteSeq = new Map<string, number>();
let vaultWriteSeqCounter = 0;

export async function saveCachedVaultKey(
  uid: string,
  key: CryptoKey,
  rawBytesForFallback?: Uint8Array<ArrayBufferLike>
): Promise<"idb" | "localStorage" | "memory"> {
  const myEpoch = vaultAuthEpoch;
  const mySeq = (vaultWriteSeqCounter += 1);
  const storeKey = `vault_v1:${uid}`;
  lastVaultWriteEpoch.set(uid, myEpoch);
  lastVaultWriteSeq.set(uid, mySeq);
  memoryKeyFallback.set(storeKey, key);

  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, key);
  if (myEpoch !== vaultAuthEpoch || lastVaultWriteSeq.get(uid) !== mySeq) {
    // Only clear in-memory slot if it still holds THIS stale key; only delete IDB if no newer write superseded it.
    if (memoryKeyFallback.get(storeKey) === key) {
      memoryKeyFallback.delete(storeKey);
    }
    if (lastVaultWriteEpoch.get(uid) === myEpoch && lastVaultWriteSeq.get(uid) === mySeq) {
      void idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey);
    }
    return "memory";
  }
  if (stored) {
    // Clean up any legacy/fallback localStorage raw key once non-extractable IDB succeeds.
    safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
    safeLsSet(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`, "idb");
    return "idb";
  }

  // Trade-off: localStorage is accessible to same-origin XSS. Used only when IndexedDB
  // fails to persist a non-extractable CryptoKey across restarts (e.g. restricted WebViews).
  // Cleared immediately on logout or explicit lock and upgraded to IDB whenever possible.
  if (rawBytesForFallback && rawBytesForFallback.byteLength === 32) {
    const b64 = bytesToBase64(new Uint8Array(rawBytesForFallback));
    if (safeLsSet(`${TRUSTED_VAULT_LS_PREFIX}${uid}`, b64)) {
      safeLsSet(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`, "localStorage");
      return "localStorage";
    }
  }

  return "memory";
}

export async function loadCachedVaultKey(uid: string): Promise<CryptoKey | null> {
  const myEpoch = vaultAuthEpoch;
  const storeKey = `vault_v1:${uid}`;
  const inMemory = memoryKeyFallback.get(storeKey);
  if (inMemory) return inMemory;

  const existing = await idbGet<CryptoKey>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    storeKey
  );
  if (myEpoch !== vaultAuthEpoch) return null;
  if (existing) {
    memoryKeyFallback.set(storeKey, existing);
    safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
    return existing;
  }

  const fallbackB64 = safeLsGet(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
  if (fallbackB64) {
    let rawBytes: Uint8Array<ArrayBuffer> | null = null;
    try {
      rawBytes = base64ToBytes(fallbackB64);
      if (rawBytes.byteLength !== 32) {
        safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
        safeLsRemove(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`);
        return null;
      }
      const key = await importMasterKeyNonExtractable(rawBytes);
      if (myEpoch !== vaultAuthEpoch) return null;
      memoryKeyFallback.set(storeKey, key);
      const upgraded = await idbSet(
        KEYSTORE_DB_NAME,
        KEYSTORE_DB_VERSION,
        KEYSTORE_STORE,
        storeKey,
        key
      );
      if (upgraded && myEpoch === vaultAuthEpoch) {
        safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
        safeLsSet(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`, "idb");
      }
      return key;
    } catch {
      safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
      safeLsRemove(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`);
      return null;
    } finally {
      rawBytes?.fill(0);
    }
  }

  return null;
}

export async function getTrustedDeviceStorageMode(
  uid: string
): Promise<"idb" | "localStorage" | "none"> {
  const existing = await idbGet<CryptoKey>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    `vault_v1:${uid}`
  );
  if (existing) return "idb";
  if (safeLsGet(`${TRUSTED_VAULT_LS_PREFIX}${uid}`)) return "localStorage";
  return "none";
}

export async function verifyCachedKeyMatchesVault(key: CryptoKey, meta: VaultMeta): Promise<boolean> {
  try {
    const plain = await decryptBytes(key, meta.checkIv, meta.checkCt);
    return new TextDecoder().decode(plain) === VAULT_CANARY;
  } catch {
    return false;
  }
}

export async function clearCachedVaultKey(uid: string): Promise<void> {
  vaultAuthEpoch += 1;
  const storeKey = `vault_v1:${uid}`;
  // Preserve lastVaultWriteEpoch/lastVaultWriteSeq so an older in-flight vault write
  // cannot overwrite a newer key after a local cache clear.
  memoryKeyFallback.delete(storeKey);
  clearSharedKeyCache(uid);
  safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
  safeLsRemove(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`);
  await idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey);
}

/**
 * Clears all trusted-device secrets for `uid` (vault key, localStorage fallback,
 * cached ECDH identity keypair, and derived conversation shared keys).
 * Call on logout or explicit device lock.
 */
export async function clearTrustedDeviceKeys(uid: string): Promise<void> {
  vaultAuthEpoch += 1;
  const storeKey = `vault_v1:${uid}`;
  const selfLocalKey = `aes_self_v1:${uid}`;
  const pairKey = `ecdh_id_v1:${uid}`;
  const pubKey = `ecdh_pub_v1:${uid}`;
  memoryKeyFallback.delete(storeKey);
  memoryKeyFallback.delete(selfLocalKey);
  memoryPairFallback.delete(pairKey);
  memoryPubJwkFallback.delete(pubKey);
  clearSharedKeyCache(uid);
  safeLsRemove(`${TRUSTED_VAULT_LS_PREFIX}${uid}`);
  safeLsRemove(`${TRUSTED_VAULT_MODE_PREFIX}${uid}`);
  await Promise.all([
    idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey),
    idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, selfLocalKey),
    idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pairKey),
    idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pubKey),
  ]);
}

export function clearSharedKeyCache(uid?: string): void {
  if (!uid) {
    sharedKeyCache.clear();
    return;
  }
  for (const cacheKey of Array.from(sharedKeyCache.keys())) {
    const convId = cacheKey.split("|")[0] ?? "";
    const parts = convId.split("_");
    if (parts[0] === uid || parts[1] === uid) {
      sharedKeyCache.delete(cacheKey);
    }
  }
}

/* ================= Local Fallback Key & ECDH Identity ================= */

export async function getOrCreateLocalChatKey(uid: string): Promise<CryptoKey> {
  const myEpoch = vaultAuthEpoch;
  const storeKey = `aes_self_v1:${uid}`;
  const existing = await idbGet<CryptoKey>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    storeKey
  );
  if (existing) return existing;

  const cached = memoryKeyFallback.get(storeKey);
  if (cached) return cached;

  const key = await crypto.subtle.generateKey(AES_ALGO, false, ["encrypt", "decrypt"]);
  if (myEpoch !== vaultAuthEpoch) return key;
  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, key);
  if (myEpoch !== vaultAuthEpoch) {
    if (stored) {
      void idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey);
    }
    return key;
  }
  if (!stored) {
    memoryKeyFallback.set(storeKey, key);
  }
  return key;
}

export function isValidIdentityPublicKeyJwk(value: unknown): value is IdentityPublicKeyJwk {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kty === "EC" &&
    candidate.crv === "P-256" &&
    typeof candidate.x === "string" &&
    JWK_COORD_RE.test(candidate.x) &&
    typeof candidate.y === "string" &&
    JWK_COORD_RE.test(candidate.y)
  );
}

function normalizeIdentityPublicJwk(jwk: JsonWebKey): IdentityPublicKeyJwk {
  const normalized = {
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
  };
  if (!isValidIdentityPublicKeyJwk(normalized)) {
    throw new Error("Could not verify encryption key.");
  }
  return normalized;
}

/**
 * Deterministic 1:1 conversation document ID (`${minUid}_${maxUid}`).
 * Guarantees both participants always resolve the exact same Firestore thread.
 */
export function getConversationId(uidA: string, uidB: string): string {
  const a = uidA.trim();
  const b = uidB.trim();
  if (!a || !b) {
    throw new Error("Both participant user IDs are required.");
  }
  if (a === b) {
    throw new Error("Cannot create a friend DM conversation with yourself.");
  }
  if (a.includes("_") || b.includes("_") || a.includes("/") || b.includes("/")) {
    throw new Error("Invalid user ID format for conversation key.");
  }
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

export async function getOrCreateIdentityKeyPair(uid: string): Promise<CryptoKeyPair> {
  const myEpoch = vaultAuthEpoch;
  const storeKey = `ecdh_id_v1:${uid}`;
  const cached = memoryPairFallback.get(storeKey);
  if (cached && cached.privateKey.usages.includes("deriveBits")) return cached;

  const existing = await idbGet<CryptoKeyPair>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    storeKey
  );
  if (existing && existing.privateKey.usages.includes("deriveBits")) {
    if (myEpoch === vaultAuthEpoch) {
      memoryPairFallback.set(storeKey, existing);
    }
    return existing;
  }

  const pair = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveKey", "deriveBits"]);
  if (myEpoch !== vaultAuthEpoch) return pair;
  memoryPairFallback.set(storeKey, pair);
  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, pair);
  if (myEpoch !== vaultAuthEpoch) {
    if (memoryPairFallback.get(storeKey) === pair) memoryPairFallback.delete(storeKey);
    if (stored) void idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey);
  }
  return pair;
}

/**
 * Generates a fresh ECDH P-256 identity keypair, encrypts its JWK bundle using the user's
 * master vault key for zero-knowledge cross-device sync, and returns a non-extractable
 * private `CryptoKey` handle for runtime use.
 */
export async function generateEncryptedIdentityBundle(
  vaultKey: CryptoKey
): Promise<{
  pair: CryptoKeyPair;
  publicJwk: IdentityPublicKeyJwk;
  envelope: EncryptedEnvelope;
}> {
  const tempPair = await crypto.subtle.generateKey(ECDH_ALGO, true, ["deriveKey", "deriveBits"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", tempPair.privateKey);
  const publicJwk = normalizeIdentityPublicJwk(await crypto.subtle.exportKey("jwk", tempPair.publicKey));

  const envelope = await encryptJsonPayload(vaultKey, {
    v: 1,
    privateJwk,
    publicJwk,
    createdAt: Date.now(),
  });

  const nonExtractablePrivateKey = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    ECDH_ALGO,
    false,
    ["deriveKey", "deriveBits"]
  );
  const publicKey = await crypto.subtle.importKey("jwk", publicJwk, ECDH_ALGO, true, []);

  return {
    pair: { privateKey: nonExtractablePrivateKey, publicKey },
    publicJwk,
    envelope,
  };
}

/**
 * Decrypts a vault-backed ECDH P-256 identity keypair envelope and imports the private key
 * as non-extractable.
 */
export async function decryptIdentityBundle(
  vaultKey: CryptoKey,
  envelope: EncryptedEnvelope
): Promise<{ pair: CryptoKeyPair; publicJwk: IdentityPublicKeyJwk }> {
  const payload = await decryptJsonPayload<{
    v?: unknown;
    privateJwk?: JsonWebKey;
    publicJwk?: unknown;
  }>(vaultKey, envelope);

  if (!payload.privateJwk || typeof payload.privateJwk.d !== "string") {
    throw new Error("Decrypted identity bundle is missing private key material.");
  }
  if (isValidIdentityPublicKeyJwk(payload.publicJwk)) {
    if (
      payload.publicJwk.x !== payload.privateJwk.x ||
      payload.publicJwk.y !== payload.privateJwk.y
    ) {
      throw new Error("Decrypted identity bundle public/private key mismatch.");
    }
  }
  const publicJwk = isValidIdentityPublicKeyJwk(payload.publicJwk)
    ? payload.publicJwk
    : normalizeIdentityPublicJwk(payload.privateJwk);

  const privateKey = await crypto.subtle.importKey(
    "jwk",
    payload.privateJwk,
    ECDH_ALGO,
    false,
    ["deriveKey", "deriveBits"]
  );
  const publicKey = await crypto.subtle.importKey("jwk", publicJwk, ECDH_ALGO, true, []);

  return {
    pair: { privateKey, publicKey },
    publicJwk,
  };
}

export async function cacheIdentityKeyPair(
  uid: string,
  pair: CryptoKeyPair,
  publicJwk: IdentityPublicKeyJwk
): Promise<void> {
  const myEpoch = vaultAuthEpoch;
  const pairKey = `ecdh_id_v1:${uid}`;
  const pubKey = `ecdh_pub_v1:${uid}`;
  memoryPairFallback.set(pairKey, pair);
  memoryPubJwkFallback.set(pubKey, publicJwk);
  // Private CryptoKey is non-extractable and stored in IndexedDB only — never localStorage.
  await Promise.all([
    idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pairKey, pair),
    idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pubKey, publicJwk),
  ]);
  if (myEpoch !== vaultAuthEpoch) {
    if (memoryPairFallback.get(pairKey) === pair) memoryPairFallback.delete(pairKey);
    if (memoryPubJwkFallback.get(pubKey) === publicJwk) memoryPubJwkFallback.delete(pubKey);
    void Promise.all([
      idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pairKey),
      idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pubKey),
    ]);
  }
}

export async function loadCachedIdentityKeyPair(
  uid: string
): Promise<{ pair: CryptoKeyPair; publicJwk: IdentityPublicKeyJwk } | null> {
  const myEpoch = vaultAuthEpoch;
  const pairKey = `ecdh_id_v1:${uid}`;
  const pubKey = `ecdh_pub_v1:${uid}`;

  const memPair = memoryPairFallback.get(pairKey);
  const memPub = memoryPubJwkFallback.get(pubKey);
  if (memPair && memPub && memPair.privateKey.usages.includes("deriveBits")) {
    return { pair: memPair, publicJwk: memPub };
  }

  const [idbPair, idbPub] = await Promise.all([
    idbGet<CryptoKeyPair>(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pairKey),
    idbGet<IdentityPublicKeyJwk>(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, pubKey),
  ]);
  if (myEpoch !== vaultAuthEpoch) return null;

  if (!idbPair || !idbPair.privateKey.usages.includes("deriveBits")) {
    return null;
  }

  let publicJwk: IdentityPublicKeyJwk | null = isValidIdentityPublicKeyJwk(idbPub) ? idbPub : null;
  if (!publicJwk) {
    try {
      publicJwk = await exportPublicKeyJwk(idbPair.publicKey);
    } catch {
      return null;
    }
  }
  if (myEpoch !== vaultAuthEpoch) return null;

  memoryPairFallback.set(pairKey, idbPair);
  memoryPubJwkFallback.set(pubKey, publicJwk);
  return { pair: idbPair, publicJwk };
}

export async function exportPublicKeyJwk(publicKey: CryptoKey): Promise<IdentityPublicKeyJwk> {
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  return normalizeIdentityPublicJwk(jwk);
}

/**
 * Derives a per-conversation AES-GCM-256 shared key using ECDH P-256 + HKDF-SHA256
 * domain-separated by the deterministic `conversationId`.
 */
export async function deriveConversationSharedKey(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwk: IdentityPublicKeyJwk,
  conversationId: string,
  myKeySig?: string
): Promise<CryptoKey> {
  if (!isValidIdentityPublicKeyJwk(peerPublicKeyJwk)) {
    throw new Error("Peer encryption public key is invalid.");
  }

  const ownSig = myKeySig && myKeySig.length > 0 ? myKeySig : getPrivateKeyId(myPrivateKey);
  const cacheKey = `${conversationId}|${ownSig}|${peerPublicKeyJwk.x}|${peerPublicKeyJwk.y}`;
  const cached = sharedKeyCache.get(cacheKey);
  if (cached) return cached;

  const peerPublicKey = await crypto.subtle.importKey(
    "jwk",
    peerPublicKeyJwk,
    ECDH_ALGO,
    false,
    []
  );

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    myPrivateKey,
    256
  );
  const sharedBytes = new Uint8Array(sharedBits);

  try {
    const hkdfKey = await crypto.subtle.importKey("raw", sharedBytes, "HKDF", false, [
      "deriveKey",
    ]);
    const derived = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: DM_HKDF_SALT,
        info: new TextEncoder().encode(`nexus-dm-e2ee-v1:${conversationId}`),
      },
      hkdfKey,
      AES_ALGO,
      false,
      ["encrypt", "decrypt"]
    );
    sharedKeyCache.set(cacheKey, derived);
    return derived;
  } finally {
    sharedBytes.fill(0);
  }
}

export async function deriveConversationSharedKeyBytes(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwk: IdentityPublicKeyJwk,
  conversationId: string
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isValidIdentityPublicKeyJwk(peerPublicKeyJwk)) {
    throw new Error("Peer encryption public key is invalid.");
  }
  const peerPublicKey = await crypto.subtle.importKey(
    "jwk",
    peerPublicKeyJwk,
    ECDH_ALGO,
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    myPrivateKey,
    256
  );
  const sharedBytes = new Uint8Array(sharedBits);
  try {
    const hkdfKey = await crypto.subtle.importKey("raw", sharedBytes, "HKDF", false, [
      "deriveBits",
    ]);
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: DM_HKDF_SALT,
        info: new TextEncoder().encode(`nexus-dm-e2ee-v1:${conversationId}`),
      },
      hkdfKey,
      256
    );
    return new Uint8Array(derivedBits);
  } finally {
    sharedBytes.fill(0);
  }
}

/**
 * Computes a symmetric 24-hex-char Safety Code (SAS fingerprint) so both participants
 * can verify their ECDH P-256 public keys match without any MITM substitution.
 */
export async function computeSafetyFingerprint(
  myPubJwk: IdentityPublicKeyJwk,
  peerPubJwk: IdentityPublicKeyJwk
): Promise<string> {
  const a = `${myPubJwk.x}:${myPubJwk.y}`;
  const b = `${peerPubJwk.x}:${peerPubJwk.y}`;
  const canonical = a < b ? `${a}|${b}` : `${b}|${a}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`nexus-sas-v1:${canonical}`)
  );
  const bytes = new Uint8Array(digest).subarray(0, 12);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0").toUpperCase();
  }
  return hex.match(/.{1,4}/g)?.join(" ") ?? hex;
}

/* ================= AES-256-GCM JSON & Binary Helpers ================= */

export async function encryptBytes(
  key: CryptoKey,
  data: Uint8Array<ArrayBufferLike>
): Promise<{ iv: string; ct: string }> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const input = new Uint8Array(data);
  const cipherBuffer = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, input);
  return {
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
}

export async function decryptBytes(
  key: CryptoKey,
  ivB64: string,
  ctB64: string
): Promise<ArrayBuffer> {
  const iv = base64ToBytes(ivB64);
  if (iv.byteLength !== 12) {
    throw new Error("Invalid encrypted data header.");
  }
  const ciphertext = base64ToBytes(ctB64);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
}

export async function encryptJsonPayload(
  key: CryptoKey,
  payload: unknown
): Promise<EncryptedEnvelope> {
  let serialized = JSON.stringify(payload);
  // Pad JSON objects into 256-byte buckets to reduce ciphertext size leakage.
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const byteLen = new TextEncoder().encode(serialized).byteLength;
    const overhead = 8; // `,"_p":""`
    const targetLen = Math.ceil((byteLen + overhead) / MESSAGE_PAD_BUCKET) * MESSAGE_PAD_BUCKET;
    const padLen = Math.max(0, targetLen - byteLen - overhead);
    serialized = JSON.stringify({ ...(payload as Record<string, unknown>), _p: " ".repeat(padLen) });
  }
  const encoded = new TextEncoder().encode(serialized);
  const { iv, ct } = await encryptBytes(key, encoded);
  return { v: 1, alg: "AES-GCM-256", iv, ct };
}

export async function decryptJsonPayload<T>(
  key: CryptoKey,
  envelope: EncryptedEnvelope
): Promise<T> {
  const plainBuffer = await decryptBytes(key, envelope.iv, envelope.ct);
  return JSON.parse(new TextDecoder().decode(plainBuffer)) as T;
}

/* ================= Encrypted Media Blob Cache (IndexedDB) ================= */

export async function cacheEncryptedMediaBlob(
  uid: string,
  mediaId: string,
  key: CryptoKey,
  rawBytes: Uint8Array<ArrayBufferLike>
): Promise<void> {
  try {
    const encrypted = await encryptBytes(key, rawBytes);
    await idbSet(
      MEDIA_CACHE_DB_NAME,
      MEDIA_CACHE_DB_VERSION,
      MEDIA_CACHE_STORE,
      `${uid}:${mediaId}`,
      encrypted
    );
  } catch {
    // Non-fatal cache miss
  }
}

export async function readCachedMediaBlob(
  uid: string,
  mediaId: string,
  key: CryptoKey
): Promise<ArrayBuffer | null> {
  const entry = await idbGet<{ iv: string; ct: string }>(
    MEDIA_CACHE_DB_NAME,
    MEDIA_CACHE_DB_VERSION,
    MEDIA_CACHE_STORE,
    `${uid}:${mediaId}`
  );
  if (!entry) return null;
  try {
    return await decryptBytes(key, entry.iv, entry.ct);
  } catch {
    void deleteCachedMediaBlob(uid, mediaId).catch(() => undefined);
    return null;
  }
}

export async function deleteCachedMediaBlob(uid: string, mediaId: string): Promise<void> {
  await idbDelete(MEDIA_CACHE_DB_NAME, MEDIA_CACHE_DB_VERSION, MEDIA_CACHE_STORE, `${uid}:${mediaId}`);
}

export async function getMediaCacheStats(uid: string): Promise<{ count: number; bytes: number }> {
  const db = await openDb(MEDIA_CACHE_DB_NAME, MEDIA_CACHE_DB_VERSION, MEDIA_CACHE_STORE);
  if (!db) return { count: 0, bytes: 0 };
  const prefix = `${uid}:`;
  try {
    return await new Promise<{ count: number; bytes: number }>((resolve) => {
      let settled = false;
      const finish = (val: { count: number; bytes: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish({ count: 0, bytes: 0 }), IDB_TIMEOUT_MS);
      try {
        const tx = db.transaction(MEDIA_CACHE_STORE, "readonly");
        const store = tx.objectStore(MEDIA_CACHE_STORE);
        let count = 0;
        let bytes = 0;
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            finish({ count, bytes });
            return;
          }
          const key = String(cursor.key ?? "");
          if (key.startsWith(prefix)) {
            count += 1;
            const val = cursor.value as { ct?: string } | undefined;
            if (val?.ct) bytes += Math.floor((val.ct.length * 3) / 4);
          }
          cursor.continue();
        };
        req.onerror = () => finish({ count: 0, bytes: 0 });
        tx.onabort = () => finish({ count: 0, bytes: 0 });
      } catch {
        finish({ count: 0, bytes: 0 });
      }
    });
  } finally {
    safeCloseDb(db);
  }
}

export async function clearMediaCache(uid: string): Promise<number> {
  const db = await openDb(MEDIA_CACHE_DB_NAME, MEDIA_CACHE_DB_VERSION, MEDIA_CACHE_STORE);
  if (!db) return 0;
  const prefix = `${uid}:`;
  try {
    return await new Promise<number>((resolve) => {
      let settled = false;
      const finish = (deleted: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(deleted);
      };
      const timer = setTimeout(() => finish(0), IDB_TIMEOUT_MS);
      try {
        const tx = db.transaction(MEDIA_CACHE_STORE, "readwrite");
        const store = tx.objectStore(MEDIA_CACHE_STORE);
        let deleted = 0;
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const key = String(cursor.key ?? "");
          if (key.startsWith(prefix)) {
            cursor.delete();
            deleted += 1;
          }
          cursor.continue();
        };
        tx.oncomplete = () => finish(deleted);
        tx.onerror = () => finish(0);
        tx.onabort = () => finish(0);
      } catch {
        finish(0);
      }
    });
  } finally {
    safeCloseDb(db);
  }
}

/* ================= Legacy Local List Loader (for migration) ================= */

export async function loadEncryptedList<T>(
  uid: string,
  storageKey: string,
  validate: (item: unknown) => item is T
): Promise<{ items: T[]; migrated: boolean; unreadable: boolean }> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch {
    return { items: [], migrated: false, unreadable: false };
  }

  if (!raw) return { items: [], migrated: false, unreadable: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { items: [], migrated: false, unreadable: true };
  }

  const key = await getOrCreateLocalChatKey(uid);

  if (isEncryptedEnvelope(parsed)) {
    try {
      const decrypted = await decryptJsonPayload<unknown>(key, parsed);
      const items = Array.isArray(decrypted) ? decrypted.filter(validate) : [];
      return { items, migrated: false, unreadable: false };
    } catch {
      return { items: [], migrated: false, unreadable: true };
    }
  }

  if (Array.isArray(parsed)) {
    const items = parsed.filter(validate);
    await saveEncryptedList(uid, storageKey, items);
    return { items, migrated: true, unreadable: false };
  }

  return { items: [], migrated: false, unreadable: false };
}

export async function saveEncryptedList<T>(
  uid: string,
  storageKey: string,
  items: T[]
): Promise<boolean> {
  try {
    const key = await getOrCreateLocalChatKey(uid);
    const envelope = await encryptJsonPayload(key, items);
    localStorage.setItem(storageKey, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}
