/**
 * Nexus Zero-Knowledge End-to-End Encryption (E2EE) service.
 *
 * Cross-platform contract (compatible with Desktop WebView2/Web & Android):
 * - Key derivation: PBKDF2-HMAC-SHA256, 310,000 iterations, 16-byte random salt -> 256-bit AES-GCM key.
 * - Authenticated encryption: AES-256-GCM, fresh 12-byte random IV per payload/chunk, 128-bit tag
 *   appended to ciphertext (standard Web Crypto & javax.crypto `AES/GCM/NoPadding` format).
 * - Encoding: standard Base64 (no line wraps).
 * - Key caching: non-extractable `CryptoKey` handle stored in IndexedDB (`nexus_e2ee_keystore`) so
 *   users enter their Sync Passphrase once per device and raw key bytes are never exposed to JS/localStorage.
 * - Media caching: encrypted blobs cached in IndexedDB (`nexus_media_cache`) to avoid redundant downloads.
 * - ECDH P-256 identity keypair helpers included for future 1:1 / group encrypted chats.
 */

export interface EncryptedEnvelope {
  v: 1;
  alg: "AES-GCM-256";
  iv: string;
  ct: string;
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

const memoryKeyFallback = new Map<string, CryptoKey>();
const memoryPairFallback = new Map<string, CryptoKeyPair>();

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
    try {
      const req = indexedDB.open(name, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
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
    try {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => resolve(undefined);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(undefined);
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
    try {
      const tx = db.transaction(storeName, "readwrite");
      const req = tx.objectStore(storeName).put(value, key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(false);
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
    try {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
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

export async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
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
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 4) {
    groups.push(chars.slice(i, i + 4));
  }
  return {
    recoveryKey: `NX-${groups.join("-")}`,
    keyId: `${chars.slice(0, 4)}-${chars.slice(-4)}`,
  };
}

export function normalizeRecoveryKey(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z2-9]/g, "");
  const body = cleaned.startsWith("NX") ? cleaned.slice(2) : cleaned;
  if (body.length !== 32) {
    throw new Error("Recovery Key must look like NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.");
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

export async function saveCachedVaultKey(uid: string, key: CryptoKey): Promise<void> {
  const storeKey = `vault_v1:${uid}`;
  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, key);
  if (!stored) {
    memoryKeyFallback.set(storeKey, key);
  }
}

export async function loadCachedVaultKey(uid: string): Promise<CryptoKey | null> {
  const storeKey = `vault_v1:${uid}`;
  const existing = await idbGet<CryptoKey>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    storeKey
  );
  if (existing) return existing;
  return memoryKeyFallback.get(storeKey) ?? null;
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
  const storeKey = `vault_v1:${uid}`;
  memoryKeyFallback.delete(storeKey);
  await idbDelete(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey);
}

/* ================= Local Fallback Key & ECDH Identity ================= */

export async function getOrCreateLocalChatKey(uid: string): Promise<CryptoKey> {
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
  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, key);
  if (!stored) {
    memoryKeyFallback.set(storeKey, key);
  }
  return key;
}

export async function getOrCreateIdentityKeyPair(uid: string): Promise<CryptoKeyPair> {
  const storeKey = `ecdh_id_v1:${uid}`;
  const existing = await idbGet<CryptoKeyPair>(
    KEYSTORE_DB_NAME,
    KEYSTORE_DB_VERSION,
    KEYSTORE_STORE,
    storeKey
  );
  if (existing) return existing;

  const cached = memoryPairFallback.get(storeKey);
  if (cached) return cached;

  const pair = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveKey"]);
  const stored = await idbSet(KEYSTORE_DB_NAME, KEYSTORE_DB_VERSION, KEYSTORE_STORE, storeKey, pair);
  if (!stored) {
    memoryPairFallback.set(storeKey, pair);
  }
  return pair;
}

export async function exportPublicKeyJwk(publicKey: CryptoKey): Promise<JsonWebKey> {
  return crypto.subtle.exportKey("jwk", publicKey);
}

export async function deriveSharedChatKey(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwk: JsonWebKey
): Promise<CryptoKey> {
  const peerPublicKey = await crypto.subtle.importKey(
    "jwk",
    peerPublicKeyJwk,
    ECDH_ALGO,
    false,
    []
  );
  return crypto.subtle.deriveKey(
    { name: "ECDH", public: peerPublicKey },
    myPrivateKey,
    AES_ALGO,
    false,
    ["encrypt", "decrypt"]
  );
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
    return null;
  }
}

export async function deleteCachedMediaBlob(uid: string, mediaId: string): Promise<void> {
  await idbDelete(MEDIA_CACHE_DB_NAME, MEDIA_CACHE_DB_VERSION, MEDIA_CACHE_STORE, `${uid}:${mediaId}`);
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
