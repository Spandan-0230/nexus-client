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
1. Fetch `users/{uid}/vault/meta`.
2. Prompt user once for their Sync Passphrase.
3. Derive key via `PBKDF2WithHmacSHA256(passphrase, decode(salt), iterations, 256 bits)`.
4. Decrypt `checkCt` using `checkIv`; confirm UTF-8 plaintext equals `"nexus-vault-ok-v1"`.
5. Cache the derived key securely on-device and attach a real-time listener on `self_messages`.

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

**Delete order:** Delete all chunk docs -> delete `self_media/{mediaId}` -> delete `self_messages/{msgId}`.

## 3. Kotlin / Android Interop Quick Reference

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
