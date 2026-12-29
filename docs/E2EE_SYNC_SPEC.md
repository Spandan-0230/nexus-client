# Nexus Zero-Knowledge E2EE Cross-Device Sync Spec (Desktop ↔ Android)

This specification defines the exact cryptographic parameters and Firestore document shapes shared between the Nexus Desktop client (`src/services/e2ee.ts`, `src/services/chatSync.ts`) and the Android client so messages, replies, custom notes, pins, and encrypted media sync seamlessly.

## 1. Cryptographic Contract

| Parameter | Value |
| --- | --- |
| Key Derivation (KDF) | `PBKDF2WithHmacSHA256` (`PBKDF2-SHA256`) |
| Iterations | `310000` |
| Salt | `16` random bytes (standard Base64) |
| Symmetric Cipher | `AES/GCM/NoPadding` (`AES-GCM-256`, 256-bit key) |
| Nonce / IV | `12` fresh random bytes per payload/chunk (standard Base64) |
| Auth Tag | `128`-bit tag appended to ciphertext (`ct` = Base64(`ciphertext || tag`)) |
| Canary Plaintext | Literal UTF-8 string `"nexus-vault-ok-v1"` |
| Base64 Encoding | Standard RFC 4648 Base64, no line wraps (`Base64.NO_WRAP` on Android) |

- **Never** send the Sync Passphrase or raw AES key to Firestore or Vercel.
- Cache the derived 256-bit key locally on the device (Android Keystore-wrapped `EncryptedSharedPreferences` / DataStore; Desktop non-extractable `CryptoKey` in IndexedDB `nexus_e2ee_keystore`).

## 2. Firestore Paths (Strictly Owner-Only)

All paths sit under `users/{uid}` and require `request.auth.uid == uid`:

### A. Vault Metadata — `users/{uid}/vault/meta`
Created once on the first device that enables Encrypted Sync (immutable; delete only if explicitly resetting).

```json
{
  "v": 1,
  "kdf": "PBKDF2-SHA256",
  "iterations": 310000,
  "salt": "<Base64 16 bytes>",
  "checkIv": "<Base64 12 bytes>",
  "checkCt": "<Base64 AES-GCM('nexus-vault-ok-v1')>",
  "createdAt": "<Firestore Timestamp>",
  "updatedAt": "<Firestore Timestamp>"
}
```

**Unlock flow on a new device (Android / Desktop):**
1. Fetch `users/{uid}/vault/meta`, `users/{uid}/vault/keywrap` (optional), and `users/{uid}/vault/recovery` (optional).
2. Prompt user once for their Sync Passphrase.
3. If `vault/keywrap` exists (envelope-encrypted vault): derive `kek` via `PBKDF2WithHmacSHA256(passphrase, decode(keywrap.salt), keywrap.iterations, 256 bits)`, unwrap the 32-byte `masterKey` using `keywrap.{wrappedKeyIv, wrappedKeyCt}`, and verify `checkCt` decrypts to `"nexus-vault-ok-v1"`.
4. Otherwise (legacy direct-derived `v: 1` vault): derive `masterKey` directly using `meta.salt` and `meta.iterations` and verify `checkCt`.
5. Cache the derived `masterKey` securely on-device and attach a real-time listener on `self_messages`.

### A2. Passphrase Key Wrap — `users/{uid}/vault/keywrap`
Allows changing or resetting the Sync Passphrase without re-encrypting any messages or media.

```json
{
  "v": 1,
  "kdf": "PBKDF2-SHA256",
  "iterations": 310000,
  "salt": "<Base64 16 bytes>",
  "wrappedKeyIv": "<Base64 12 bytes>",
  "wrappedKeyCt": "<Base64 AES-GCM(raw 32-byte masterKey)>",
  "updatedAt": "<Firestore Timestamp>"
}
```

### A3. Emergency Recovery Key Wrap — `users/{uid}/vault/recovery`
The Recovery Key uses an unambiguous Base32 alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`), formatted as `NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (160 bits CSPRNG entropy).

- Recovery KEK = `SHA-256("nexus-recovery-v1:" + normalizedRecoveryKey)` (imported as AES-GCM-256).
- `users/{uid}/vault/recovery`:

```json
{
  "v": 1,
  "kdf": "SHA-256",
  "wrappedKeyIv": "<Base64 12 bytes>",
  "wrappedKeyCt": "<Base64 AES-GCM(raw 32-byte masterKey)>",
  "keyId": "ABCD-WXYZ",
  "createdAt": "<Firestore Timestamp>",
  "updatedAt": "<Firestore Timestamp>"
}
```

- **Metadata padding**: Desktop pads encrypted message JSON payloads with an optional `"_p"` whitespace field rounded up to `256`-byte buckets to obscure short message lengths. Android should safely ignore unknown JSON properties (`_p`).

### B. Encrypted Messages — `users/{uid}/self_messages/{msgId}`
Query ordered by `createdAt ASC`. Every field of the message—including text, reply snippet, custom note, pin state, and attachment metadata—is encrypted inside `ct`.

**Firestore envelope fields (exact set):**
```json
{
  "v": 1,
  "alg": "AES-GCM-256",
  "iv": "<Base64 12 bytes>",
  "ct": "<Base64 AES-GCM(JSON payload)>",
  "clientUpdatedAt": 1797767500000,
  "createdAt": "<Firestore Timestamp>",
  "updatedAt": "<Firestore Timestamp>"
}
```

**Decrypted JSON payload schema:**
```json
{
  "id": "1797767500000-a1b2c3d4",
  "text": "Hello **world**",
  "timestamp": "17:30",
  "createdAt": "2026-12-20T12:00:00.000Z",
  "editedAt": "2026-12-20T12:05:00.000Z",
  "pinned": false,
  "note": "Optional personal note attached to this message",
  "replyTo": {
    "id": "1797767400000-deadbeef",
    "snippet": "Original message snippet..."
  },
  "attachments": [
    {
      "id": "1797767500000-123456789abc",
      "name": "photo.png",
      "mimeType": "image/png",
      "size": 245890,
      "kind": "image",
      "chunkCount": 1,
      "language": "typescript"
    }
  ]
}
```

- `kind` is one of: `"image" | "video" | "audio" | "code" | "text" | "pdf" | "file"`.
- `editedAt`, `pinned`, `note`, `replyTo`, `attachments`, and `language` are optional.
- Updates must keep `createdAt` unchanged (enforced by `firestore.rules`).

### C. Chunked Encrypted Media — `users/{uid}/self_media/{mediaId}`
Files up to **10 MB** are sliced into **512 KB** (`524288` bytes) raw chunks and encrypted independently so each Firestore document stays well under the 1 MiB limit. Even filenames and MIME types are encrypted inside the message payload rather than stored in `self_media`.

**Metadata doc (`users/{uid}/self_media/{mediaId}`):**
```json
{
  "chunkCount": 2,
  "byteSize": 812345,
  "complete": true,
  "createdAt": "<Firestore Timestamp>",
  "updatedAt": "<Firestore Timestamp>"
}
```

**Chunk docs (`users/{uid}/self_media/{mediaId}/chunks/{index}` where `index` is `"0"`, `"1"`, ...):**
```json
{
  "index": 0,
  "iv": "<Base64 12 bytes>",
  "ct": "<Base64 AES-GCM(raw chunk bytes)>",
  "createdAt": "<Firestore Timestamp>"
}
```

**Upload order:** Create `self_media/{mediaId}` with `complete: false` -> upload chunks `0..chunkCount-1` -> update `complete: true` -> write the referencing `self_messages/{msgId}` doc.

**Download order:** Query `chunks` ordered by `index ASC` -> decrypt each chunk -> concatenate bytes -> cache encrypted locally on-device -> create blob/URI with `attachment.mimeType`.

**Delete order:** Delete the referencing `self_messages/{msgId}` doc first -> then delete all chunk docs -> delete `self_media/{mediaId}` (so mid-delete failures never leave dangling broken attachments in timelines).

## 4. Trusted-Device Silent Auto-Unlock

Once a user creates or unlocks their vault on a device, the derived 256-bit `masterKey` is cached locally so restarts unlock silently without re-prompting:

- **Primary storage (Desktop & modern Android WebView):** Non-extractable `CryptoKey` handle inside IndexedDB (`nexus_e2ee_keystore`, key `vault_v1:{uid}`). Raw key bytes are never exposed to JS or `localStorage`.
- **Fallback storage (restricted WebViews where IDB rejects `CryptoKey` persistence):** Base64 raw key under `localStorage["nexus_trusted_vault_v1:{uid}"]`. Trade-off: readable by same-origin XSS, so it is used only if IndexedDB fails, opportunistically migrated back to non-extractable IDB on later launches, and cleared immediately on logout or explicit lock via `clearTrustedDeviceKeys(uid)`.
- **Recovery Key (`NX-XXXX-...`) & passphrase changes:** Unchanged (`vault/keywrap` + `vault/recovery`).

## 5. 1:1 Friend DMs (ECDH P-256 + HKDF-SHA256)

### A. Per-User Identity Keypair
- **Private vault backup:** `users/{uid}/vault/identity` (owner-only, `update: false`, `delete: isOwner(uid)` for vault reset). Stores `{ v: 1, alg: "AES-GCM-256", iv, ct, publicKey, createdAt, updatedAt }` where `ct` encrypts `{ v: 1, privateJwk, publicJwk, createdAt }` under the user's `masterKey`.
- **Local device cache:** Non-extractable ECDH P-256 `CryptoKeyPair` in IndexedDB (`ecdh_id_v1:{uid}` + `ecdh_pub_v1:{uid}`). Never written in plaintext to `localStorage`.
- **Public discovery:** `public_profiles/{uid}` (readable by authenticated users via `get` only; `list: false`; **ZERO email/provider fields**): `{ uid, username, usernameLower, identityPubKey: { kty: "EC", crv: "P-256", x, y }, updatedAt }`.
- Lookup uses exact match `usernames/{usernameLower}` → `public_profiles/{uid}`.

### B. Conversation Key Derivation & Safety Code
- **Deterministic ID:** `convId = minUid + "_" + maxUid` (lexicographical sort).
- **Shared Key:** `ECDH(myPrivateKey, peerPublicKey)` (256-bit secret) → `HKDF-SHA256(salt="nexus-dm-salt-v1", info="nexus-dm-e2ee-v1:" + convId)` → non-extractable `AES-GCM-256` key.
- **No silent plaintext fallback:** If a peer has not published `identityPubKey` yet, sending throws an actionable error instead of sending plaintext.
- **Safety Fingerprint (SAS):** First 12 bytes of `SHA-256("nexus-sas-v1:" + min(pubA, pubB) + "|" + max(pubA, pubB))`, formatted as `XXXX XXXX XXXX XXXX XXXX XXXX`.
- **TOFU Peer Key Pinning:** First observed `identityPubKey` per `(myUid, peerUid)` is pinned locally. Unexpected key changes pause sending and display a warning banner until the user explicitly verifies and trusts the new key.

### C. Friend DM Firestore Paths
- `conversations/{convId}`: `{ id, participants[2], initiatorUid, recipientUid, status ('pending'|'accepted'|'declined'|'blocked'), blockedBy, lastMessageAt, lastMessageId, lastMessageSenderUid, lastMessagePreview (E2EE AES-GCM envelope | null), lastReadAt, unreadCounts, typing, createdAt, updatedAt }`. `list` requires `request.auth.uid in resource.data.participants`; `delete: false`.
- `conversations/{convId}/messages/{msgId}`: `{ v: 1, alg: "AES-GCM-256", iv, ct, authorUid, pinned, editedAt (int|null), clientUpdatedAt, createdAt, updatedAt }`. Only `text`, `replyTo`, `timestamp`, `createdAtMs`, `editedAt`, and optional metadata sit inside `ct`.
- `users/{uid}/dm_prefs/{convId}` (owner-only): `{ muted, mutedUntilMs, pinned, hidden, lastSeenAt, updatedAt }`.
- `users/{uid}/group_prefs/{groupId}` (owner-only): `{ muted, mutedUntilMs, pinned, lastSeenAt, updatedAt }` (`lastSeenAt` tracks private read watermarks when Read Receipts are disabled).
- `users/{uid}/dm_notes/{convId_msgId}` (owner-only, encrypted with user's `masterKey`): `{ v: 1, alg: "AES-GCM-256", iv, ct, convId, msgId, updatedAt }`.
- `groups/{groupId}` (max 5 members): `memberKeys[uid]` carries an encrypted envelope `{ k, prev? }` binding `{ groupId, targetUid, fromUid }`. Removing a member rotates the symmetric group key for remaining members while preserving up to 3 prior epochs inside `prev` so remaining members retain history and removed members cannot decrypt future messages.
- `presence/{uid}` (authenticated `get`, `list: false`, owner writes): `{ uid, online, lastSeenAt }`.

## 6. 15-Minute Edit Rule & Optimistic Sync

- **`EDIT_WINDOW_MS = 15 * 60 * 1000` (900,000 ms)** enforced in both client services (`canEditMessage`, `editSelfMessage`, `editDmMessage`) and `firestore.rules` (for Friend DMs: `request.auth.uid == resource.data.authorUid && request.time <= resource.data.createdAt + duration.value(15, 'm')`).
- Messages store `createdAtMs` (number, with fallback parsing for legacy ISO `createdAt` strings and ID prefixes) and `editedAt?: number` (epoch ms).
- Pin toggles on Friend DM messages update only `pinned` + `updatedAt` without modifying ciphertext or requiring the 15-minute window.
- Real-time listeners subscribe with `{ includeMetadataChanges: true }` and per-message `(id, iv, ct)` decrypt caching to expose instant `deliveryStatus: "sending" | "synced" | "error"` ticks across Desktop ↔ Android.

## 7. Kotlin / Android Interop Quick Reference

```kotlin
// Key derivation
val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
val spec = PBEKeySpec(passphrase.toCharArray(), saltBytes, 310_000, 256)
val key = SecretKeySpec(factory.generateSecret(spec).encoded, "AES")

// Encrypt (GCM tag length = 128 bits, IV = 12 random bytes)
val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
val cipher = Cipher.getInstance("AES/GCM/NoPadding")
cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
val ct = cipher.doFinal(plainBytes) // ciphertext || 16-byte tag (matches Web Crypto!)
```
