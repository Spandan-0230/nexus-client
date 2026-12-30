import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");

describe("Repository hygiene & security guards", () => {
  it("gitignores local QA docs and release binaries", () => {
    const gi = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    for (const pattern of [
      "releases/",
      "*.exe",
      "*.apk",
      "FEATURES_CHECKLIST.txt",
      "NEXUS_FULL_SPEC_AND_TEST_GUIDE*.docx",
    ]) {
      assert.ok(gi.includes(pattern), `Missing .gitignore entry: ${pattern}`);
    }
  });

  it("enables WebView CSP without unsafe-inline scripts", () => {
    const conf = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
    const csp = String(conf?.app?.security?.csp || "");
    assert.ok(csp.includes("default-src 'self'"), "CSP must define default-src 'self'");
    assert.ok(csp.includes("script-src 'self';"), "CSP script-src must forbid unsafe-inline");
    assert.ok(csp.includes("object-src 'none'"), "CSP must disable object-src");
  });

  it("disables Android auto-backup in AndroidManifest.xml", () => {
    const xml = fs.readFileSync(path.join(root, "android/config/AndroidManifest.xml"), "utf8");
    assert.ok(xml.includes('android:allowBackup="false"'), "allowBackup must be false");
    assert.ok(xml.includes('android:fullBackupContent="false"'), "fullBackupContent must be false");
  });

  it("removes inline onload handler from index.html", () => {
    const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
    assert.ok(!/onload\s*=/i.test(html), "index.html must not contain inline onload handlers");
  });
});

describe("Firestore security rules invariants", () => {
  const rules = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");

  it("restricts unblock strictly to declined and allows role swap only on declined->pending", () => {
    assert.ok(
      rules.includes("newStatus == 'declined'"),
      "Unblock transition must only allow declined"
    );
    assert.ok(
      rules.includes("isReopenToPending = prev.status == 'declined' && data.status == 'pending'"),
      "Role swap must be gated by declined->pending reopen"
    );
    assert.ok(
      rules.includes("(!roleChanged || isReopenToPending)"),
      "initiatorUid/recipientUid must remain immutable outside reopen"
    );
  });

  it("keeps group media, prefs, notes, and reactions rules defined", () => {
    assert.ok(rules.includes("match /media/{mediaId}"), "Group/DM media rule missing");
    assert.ok(rules.includes("match /users/{uid}/group_prefs/{groupId}"), "group_prefs rule missing");
    assert.ok(rules.includes("match /users/{uid}/group_notes/{noteKey}"), "group_notes rule missing");
    assert.ok(rules.includes("match /reactions/{reactUid}"), "reactions rule missing");
  });

  it("enforces allowNonFriendMessages on pending DM conversations", () => {
    assert.ok(rules.includes("'allowNonFriendMessages'"), "public_profiles allowNonFriendMessages missing");
    assert.ok(rules.includes("isPeerAllowingNonFriendMessages"), "pending message gate missing");
  });
});

describe("Android duplicate notification prevention", () => {
  it("uses stable IDs and records friend-request lifecycle events in Kotlin & JS", () => {
    const kt = fs.readFileSync(path.join(root, "android/config/NexusMessagingService.kt"), "utf8");
    const dm = fs.readFileSync(path.join(root, "src/services/dmService.ts"), "utf8");
    assert.ok(kt.includes('"friend_request_received" -> "req-in:$cleanConv"'), "Kotlin req-in dedupe missing");
    assert.ok(kt.includes('category == "message" || category == "group_message"'), "Kotlin group suppression missing");
    assert.ok(dm.includes('k.startsWith("req-in:")'), "JS req-in merge missing");
  });
});

describe("Server SSRF, anti-enumeration & group push guards", () => {
  it("contains private IPv4/IPv6 blocking and redirect caps", () => {
    const src = fs.readFileSync(path.join(root, "server/src/linkPreview.ts"), "utf8");
    assert.ok(src.includes("isPrivateIpv4"), "Missing IPv4 SSRF guard");
    assert.ok(src.includes("isPrivateIpv6"), "Missing IPv6 SSRF guard");
    assert.ok(
      src.includes("statusCode >= 300 && statusCode < 400") && /resolveSafeUrl\(nextUrl\b/.test(src),
      "Must manually handle and re-validate redirects"
    );
    assert.ok(src.includes("MAX_HOPS = 3"), "Must cap redirect hops");
    assert.ok(src.includes("MAX_BODY_BYTES"), "Must cap HTML body bytes");
  });

  it("registers single copy of link-preview, link-preview-image, email-change, and group-push routes", () => {
    const idx = fs.readFileSync(path.join(root, "server/src/index.ts"), "utf8");
    assert.equal(
      (idx.match(/\/api\/link-preview(?![-\w])/g) || []).length,
      1,
      "Expected exactly one /api/link-preview route"
    );
    assert.equal(
      (idx.match(/\/api\/link-preview-image(?![-\w])/g) || []).length,
      1,
      "Expected exactly one /api/link-preview-image route"
    );
    assert.equal(
      (idx.match(/\/api\/auth\/email-change\/send-otp/g) || []).length,
      1,
      "Expected exactly one email-change send-otp route"
    );
    assert.equal(
      (idx.match(/\/api\/auth\/email-change\/confirm/g) || []).length,
      1,
      "Expected exactly one email-change confirm route"
    );
    assert.equal(
      (idx.match(/\/api\/push\/notify-group/g) || []).length,
      1,
      "Expected exactly one /api/push/notify-group route"
    );
    assert.ok(
      idx.includes("If an account exists for that email, a password reset link has been sent."),
      "Password reset response must be generic to prevent email enumeration"
    );
  });
});

describe("Server SSRF IPv6 & DNS pinning unit tests", () => {
  const lpSrc = fs.readFileSync(path.join(root, "server/src/linkPreview.ts"), "utf8");
  const lpDistPath = path.join(root, "server/dist/linkPreview.js");

  it("blocks expanded IPv6 private/special prefixes and pins DNS + TLS SNI", () => {
    for (const marker of [
      "0x0064 && h1 === 0xff9b",
      "0x0100 && h1 === 0 && h2 === 0 && h3 === 0",
      "0x2001 && h1 === 0x0000",
      "0x2001 && h1 === 0x0db8",
      "0x2002",
      "pinnedLookup",
      "servername: target.hostname",
      "MAX_IMAGE_BYTES = 2 * 1024 * 1024",
      "IMAGE_TIMEOUT_MS = 8000",
    ]) {
      assert.ok(lpSrc.includes(marker), `Missing linkPreview hardening: ${marker}`);
    }
    assert.ok(!lpSrc.includes('"image/svg+xml"'), "SVG must be excluded from image proxy allowlist");
  });

  it("classifies IPv4/IPv6 SSRF addresses and unsafe URLs accurately via compiled linkPreview module", async () => {
    assert.ok(fs.existsSync(lpDistPath), "Run npm --prefix server run build before running SSRF unit tests");
    const mod = await import(pathToFileURL(lpDistPath).href);

    const blockedIps = [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::",
      "::1",
      "::127.0.0.1",
      "::0102:0304",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.5",
      "::ffff:0:127.0.0.1",
      "::ffff:0:93.184.216.34",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "2002:7f00:0001::",
      "2001:db8::1",
      "2001::1",
      "0100::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fec0::1",
      "feff::1",
      "ff02::1",
    ];
    for (const ip of blockedIps) {
      assert.equal(mod.isDisallowedIp(ip), true, `Expected IP to be blocked: ${ip}`);
    }

    const allowedIps = [
      "93.184.216.34",
      "1.1.1.1",
      "2606:2800:220:1:248:1893:25c8:1946",
      "::ffff:93.184.216.34",
    ];
    for (const ip of allowedIps) {
      assert.equal(mod.isDisallowedIp(ip), false, `Expected public IP to be allowed: ${ip}`);
    }

    for (const badUrl of [
      "http://localhost/secret",
      "http://localhost./secret",
      "http://evil.localhost/",
      "http://a.b.localhost./",
      "http://internal.local/x",
      "http://metadata.internal/x",
      "http://user:pass@93.184.216.34/",
      "http://93.184.216.34:8080/",
      "https://93.184.216.34:8443/",
      "http://93.184.216.34:22/",
      "https://93.184.216.34:80/",
      "http://93.184.216.34:443/",
      "file:///etc/passwd",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[2001:db8::1]/",
      "http://[2002:7f00:0001::]/",
      "http://[0100::1]/",
      "http://[::127.0.0.1]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[fec0::1]/",
    ]) {
      await assert.rejects(
        () => mod.resolveSafeUrl(badUrl),
        (err) => err instanceof mod.LinkPreviewError,
        `Expected unsafe URL to be rejected: ${badUrl}`
      );
    }

    for (const goodUrl of [
      "http://93.184.216.34/",
      "http://93.184.216.34:80/page",
      "https://93.184.216.34:443/page",
    ]) {
      const target = await mod.resolveSafeUrl(goodUrl);
      assert.equal(target.pinnedAddress, "93.184.216.34");
    }

    // HTML entity decoding (hex + decimal + named + control strip)
    assert.equal(mod.decodeHtmlEntities("Tom&#x27;s &amp; Jerry&#39;s &#x3C;tag&#x3E;"), "Tom's & Jerry's <tag>");
    assert.equal(mod.decodeHtmlEntities("a&#x01;b&#x20;c"), "a b c");

    // Raster image magic-byte validation
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const gif = Buffer.from("GIF89a\x01\x00", "ascii");
    const webp = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "ascii");
    const bmp = Buffer.from([0x42, 0x4d, 0x00, 0x00]);
    const ico = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
    const avif = Buffer.from("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00", "ascii");
    const svgSpoof = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>", "utf8");
    const htmlSpoof = Buffer.from("<!doctype html><html></html>", "utf8");

    assert.equal(mod.hasValidRasterImageMagic(png, "image/png"), true);
    assert.equal(mod.hasValidRasterImageMagic(jpg, "image/jpeg"), true);
    assert.equal(mod.hasValidRasterImageMagic(gif, "image/gif"), true);
    assert.equal(mod.hasValidRasterImageMagic(webp, "image/webp"), true);
    assert.equal(mod.hasValidRasterImageMagic(bmp, "image/bmp"), true);
    assert.equal(mod.hasValidRasterImageMagic(ico, "image/x-icon"), true);
    assert.equal(mod.hasValidRasterImageMagic(avif, "image/avif"), true);
    assert.equal(mod.hasValidRasterImageMagic(svgSpoof, "image/png"), false);
    assert.equal(mod.hasValidRasterImageMagic(htmlSpoof, "image/jpeg"), false);
    assert.equal(mod.hasValidRasterImageMagic(png, "image/svg+xml"), false);
    assert.equal(mod.hasValidRasterImageMagic(Buffer.from([0x89, 0x50]), "image/png"), false);
  });
});

describe("Server push, purge, device revoke & TTL hardening", () => {
  const idx = fs.readFileSync(path.join(root, "server/src/index.ts"), "utf8");
  const rl = fs.readFileSync(path.join(root, "server/src/rateLimit.ts"), "utf8");
  const envEx = fs.readFileSync(path.join(root, "server/.env.example"), "utf8");

  it("enforces checkRevoked, sentAtMs cap, message ownership, pending opt-in, pending_deletion skip & unprefixed group push", () => {
    const grpStart = idx.indexOf('app.post("/api/push/notify-group"');
    const grpEnd = idx.indexOf("/* ================= Account Status", grpStart);
    assert.ok(grpStart !== -1 && grpEnd > grpStart, "Missing /api/push/notify-group route");
    const grpSlice = idx.slice(grpStart, grpEnd);
    assert.ok(grpSlice.includes("verifyBearerIdToken(req, true)"), "notify-group must checkRevoked=true");
    assert.ok(
      grpSlice.includes("Math.min(Math.floor(rawSentAtMs), nowMs)"),
      "notify-group must clamp future sentAtMs to nowMs"
    );
    assert.match(grpSlice, /\.collection\("messages"\)\s*\.doc\(messageId\)/, "notify-group must verify message doc");
    assert.ok(grpSlice.includes("authorUid !== decoded.uid"), "notify-group must verify message author");
    assert.ok(grpSlice.includes("PENDING_DELETIONS_COLLECTION"), "notify-group must skip pending_deletions");
    assert.ok(grpSlice.includes('body: "New encrypted message"'), "notify-group body must be message-only");
    assert.ok(!grpSlice.includes("senderName: `@${senderName}`"), "notify-group senderName must not have leading @");
    assert.ok(grpSlice.includes("senderName,"), "notify-group must send unprefixed senderName");

    const dmStart = idx.indexOf('app.post("/api/push/notify"');
    const dmEnd = idx.indexOf('app.post("/api/push/notify-group"', dmStart);
    assert.ok(dmStart !== -1 && dmEnd > dmStart, "Missing /api/push/notify route");
    const dmSlice = idx.slice(dmStart, dmEnd);
    assert.ok(
      dmSlice.includes("Math.min(Math.floor(rawSentAtMs), nowMs)"),
      "notify must clamp future sentAtMs to nowMs"
    );
    assert.match(dmSlice, /\.collection\("messages"\)\s*\.doc\(messageId\)/, "notify must verify message doc");
    assert.ok(dmSlice.includes("allowNonFriendMessages !== true"), "notify must enforce allowNonFriendMessages on pending DMs");
    assert.ok(dmSlice.includes("PENDING_DELETIONS_COLLECTION"), "notify must skip pending_deletions");
    assert.ok(dmSlice.includes('skipped: "silent"'), "notify must skip FCM push on friend_request_declined");
  });

  it("revokes FCM device docs, completes purge cleanup, removes weak ack fallbacks, and adds TTL fields", () => {
    assert.ok(
      idx.includes('userDocRef.collection("devices").doc(targetId)'),
      "DELETE /api/auth/devices/:deviceId must delete FCM device doc"
    );
    assert.ok(
      idx.includes("`lastReadAt.${uid}`]: FieldValue.delete()"),
      "purgeAccountPermanently must remove lastReadAt.${uid} from conversations"
    );
    assert.ok(idx.includes("scrubGroups"), "purgeAccountPermanently must scrub groups");
    assert.ok(idx.includes("scrubQrSessions"), "purgeAccountPermanently must delete qr_login_sessions");
    assert.ok(idx.includes("DELIVERY_ACK_SECRET is not configured."), "getDeliveryAckKey must fail closed when unconfigured");
    assert.ok(
      !idx.includes("SMTP_PASS?.trim() ||\n    process.env.GMAIL_APP_PASSWORD") &&
        !idx.includes("process.cwd()"),
      "getDeliveryAckKey must not fall back to SMTP_PASS, GMAIL_APP_PASSWORD, or process.cwd()"
    );
    assert.ok(!idx.includes("const rateBuckets ="), "Dead rateBuckets must be removed");
    assert.ok(!idx.includes("function isRateLimited("), "Dead isRateLimited must be removed");
    assert.ok(!idx.includes("QR signature mismatch."), "Internal QR error jargon must be sanitized");
    assert.ok(idx.includes('X-Content-Type-Options", "nosniff"'), "link-preview-image must set nosniff");
    assert.ok(idx.includes("Content-Security-Policy\", \"default-src 'none'\""), "link-preview-image must set default-src 'none'");
    assert.ok(idx.includes("Cache-Control\", \"private, max-age=3600\""), "link-preview-image must cache privately");
    assert.ok(
      !idx.includes("getUserByEmail(newEmail).catch(() => null)"),
      "email-change must check auth/user-not-found explicitly"
    );
    assert.ok(
      idx.includes("expireAt: admin.firestore.Timestamp.fromMillis(expiresAt)") &&
        idx.includes("expireAt: admin.firestore.Timestamp.fromMillis(expiresAtMs)"),
      "email_otps and qr_login_sessions must write expireAt Timestamp"
    );
    assert.ok(
      rl.includes("expireAt: admin.firestore.Timestamp.fromMillis("),
      "_rate_limits must write expireAt Timestamp"
    );
    assert.ok(
      rl.includes('import crypto from "node:crypto";'),
      "rateLimit.ts must import node:crypto"
    );
    assert.ok(
      idx.includes("connectionTimeout:") && idx.includes("greetingTimeout:") && idx.includes("socketTimeout:"),
      "createMailer must configure SMTP timeouts"
    );
    assert.ok(
      idx.includes("isSafeFirestoreDocId(groupId, 4, 64)"),
      "notify-group must validate groupId length 4..64 and disallow . / .. / /"
    );
    assert.ok(
      idx.includes("dev-hb-ip") &&
        idx.includes("dev-list-ip") &&
        idx.includes("dev-mod-ip") &&
        idx.includes("dev-del-ip") &&
        idx.includes("link-preview-ip") &&
        idx.includes("email-chg-send-ip") &&
        idx.includes("email-chg-send-uid") &&
        idx.includes("email-chg-confirm-ip") &&
        idx.includes("email-chg-confirm-uid") &&
        idx.includes("qr-approve-uid") &&
        idx.includes("rec-send-email") &&
        idx.includes("rec-confirm-email"),
      "Missing Round 2 distributed rate limit buckets"
    );
    assert.ok(
      !idx.includes("`${decoded.uid}:${clientIp}`"),
      "email-change rate limits must use separate IP and UID buckets"
    );
    assert.ok(
      idx.includes("if (!sessionSnap.exists)"),
      "DELETE /api/auth/devices/:deviceId must check session existence before tombstone write"
    );
    const ackStart = idx.indexOf('app.post("/api/push/ack-delivered"');
    const ackEnd = idx.indexOf('app.post("/api/push/notify"', ackStart);
    assert.ok(
      ackStart !== -1 && idx.slice(ackStart, ackEnd).includes("PENDING_DELETIONS_COLLECTION"),
      "ack-delivered must skip recipients in pending_deletions"
    );
    const claimStart = idx.indexOf('app.post("/api/auth/qr/claim"');
    const claimEnd = idx.indexOf('app.post("/api/auth/devices/heartbeat"', claimStart);
    assert.ok(
      claimStart !== -1 && idx.slice(claimStart, claimEnd).includes("PENDING_DELETIONS_COLLECTION"),
      "qr/claim must re-check pending_deletions before returning customToken"
    );
    const purgeStart = idx.indexOf("async function purgeAccountPermanently(");
    const purgeEnd = idx.indexOf("async function getActivePendingDeletion(", purgeStart);
    const purgeSlice = idx.slice(purgeStart, purgeEnd);
    assert.ok(
      purgeSlice.indexOf("await pendingRef.delete();") > purgeSlice.indexOf("admin.auth().deleteUser(uid)"),
      "purgeAccountPermanently must delete pendingRef only after cleanup and Auth deletion succeed"
    );
    assert.ok(
      !purgeSlice.includes(".catch(() => undefined)"),
      "purgeAccountPermanently must not swallow cleanup failures"
    );
    for (const key of [
      "UPSTASH_REDIS_REST_URL=",
      "UPSTASH_REDIS_REST_TOKEN=",
      "DELIVERY_ACK_SECRET=",
      "CRON_SECRET=",
      "CORS_ALLOWED_ORIGINS=",
      "FIREBASE_WEB_API_KEY=",
      "/api/auth/account/purge-expired",
    ]) {
      assert.ok(envEx.includes(key), `Missing .env.example entry: ${key}`);
    }
  });
});

describe("Hosting pages sanitization & pinning", () => {
  it("sanitizes branding, error messages, and pins auth-action apiKey", () => {
    const idxHtml = fs.readFileSync(path.join(root, "hosting/index.html"), "utf8");
    const googleHtml = fs.readFileSync(path.join(root, "hosting/google-auth.html"), "utf8");
    const actionHtml = fs.readFileSync(path.join(root, "hosting/auth-action.html"), "utf8");

    assert.ok(!idxHtml.includes("Nexus Auth Bridge"), "hosting/index.html must drop Nexus Auth Bridge");
    assert.ok(idxHtml.includes("Nexus — Private encrypted messaging"), "hosting/index.html missing expected title copy");

    assert.ok(!googleHtml.includes("err?.message"), "google-auth.html must map Firebase errors instead of exposing err.message");
    assert.ok(!googleHtml.includes("callback port"), "google-auth.html must not mention callback port");
    assert.ok(!googleHtml.includes("Returning to Nexus Desktop..."), "google-auth.html must say Returning to Nexus...");

    assert.ok(!actionHtml.includes("Nexus station account."), "auth-action.html must say Nexus account.");
    assert.ok(!actionHtml.includes('params.get("apiKey")'), "auth-action.html must not allow arbitrary apiKey overrides");
    assert.ok(!actionHtml.includes("payload.error"), "auth-action.html must not echo raw payload.error");
    assert.ok(!actionHtml.includes("err?.message"), "auth-action.html must not echo raw err.message");
  });
});

describe("Client notification dedupe & outbox ID guards", () => {
  it("derives lifecycle eventTs from updatedAt instead of stale lastMessageAt", () => {
    const dm = fs.readFileSync(path.join(root, "src/services/dmService.ts"), "utf8");
    assert.ok(
      !/const eventTs =\s*lastMessageAt > 0\s*\?\s*lastMessageAt/m.test(dm),
      "eventTs must not prefer stale lastMessageAt > 0 over updatedAt"
    );
  });

  it("guards reactions against non-synced / optimistic outbox messages", () => {
    const friendView = fs.readFileSync(path.join(root, "src/components/FriendDmView.tsx"), "utf8");
    const groupView = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    assert.ok(
      friendView.includes('deliveryStatus ?? "synced"') && friendView.includes('!msg.id.startsWith("opt-")'),
      "FriendDmView must guard reactions/actions on synced non-opt- messages"
    );
    assert.ok(
      groupView.includes('deliveryStatus ?? "synced"') && groupView.includes('!msg.id.startsWith("opt-")'),
      "GroupDmView must guard reactions/actions on synced non-opt- messages"
    );
  });

  it("uses unprefixed group actionTarget in notificationService.ts", () => {
    const notif = fs.readFileSync(path.join(root, "src/services/notificationService.ts"), "utf8");
    const grpNotifStart = notif.indexOf("export function notifyIncomingGroupMessage(");
    assert.ok(grpNotifStart !== -1, "Missing notifyIncomingGroupMessage");
    const grpNotifSlice = notif.slice(grpNotifStart);
    assert.ok(
      !grpNotifSlice.includes("actionTarget: `group:${input.groupId}`"),
      "notifyIncomingGroupMessage must not prepend 'group:' prefix to actionTarget"
    );
  });

  it("wraps completeQrSignIn in QrLoginPanel.tsx with try/catch error handling", () => {
    const qrPanel = fs.readFileSync(path.join(root, "src/components/QrLoginPanel.tsx"), "utf8");
    const callIdx = qrPanel.indexOf("await completeQrSignIn(");
    assert.ok(callIdx !== -1, "Missing completeQrSignIn call in QrLoginPanel.tsx");
    const around = qrPanel.slice(Math.max(0, callIdx - 120), callIdx + 1000);
    assert.ok(
      around.includes("try {") && around.includes("} catch"),
      "completeQrSignIn must be wrapped in try/catch in QrLoginPanel.tsx"
    );
  });

  it("scopes EmojiPicker recent emojis by uid in Friend, Group, and Self DM views", () => {
    for (const [file, prop] of [
      ["src/components/FriendDmView.tsx", "uid={myUid}"],
      ["src/components/GroupDmView.tsx", "uid={myUid}"],
      ["src/components/SelfDmView.tsx", "uid={uid}"],
    ]) {
      const src = fs.readFileSync(path.join(root, file), "utf8");
      const m = src.match(/<EmojiPicker[\s\S]*?\/>/);
      assert.ok(m, `Missing <EmojiPicker /> in ${file}`);
      assert.ok(m[0].includes(prop), `${file} must pass ${prop} to <EmojiPicker />`);
    }
  });

  it("enforces responsive presence, DM toolbar react lock, receipt styles, YouTube oEmbed & creator group delete", () => {
    const dm = fs.readFileSync(path.join(root, "src/services/dmService.ts"), "utf8");
    const priv = fs.readFileSync(path.join(root, "src/services/privacyService.ts"), "utf8");
    const fdv = fs.readFileSync(path.join(root, "src/components/FriendDmView.tsx"), "utf8");
    const gdv = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    const lp = fs.readFileSync(path.join(root, "server/src/linkPreview.ts"), "utf8");

    assert.ok(dm.includes("PRESENCE_HEARTBEAT_MS = 45_000"), "Presence heartbeat must be <= 60s");
    assert.ok(dm.includes("PRESENCE_STALE_MS = 75_000"), "Presence stale window must be <= 90s");
    assert.ok(dm.includes("nexus-window-hidden"), "Desktop tray hide must flip presence offline immediately");
    assert.ok(priv.includes('type ReadReceiptStyle = "ticks" | "dots" | "line"'), "Missing ReadReceiptStyle union");
    assert.ok(fdv.includes("dash-kb-toolbar ${reactPopId === msg.id ? \"is-react-open\" : \"\"}"), "FriendDmView must lock hover toolbar open while reaction popover is open");
    assert.ok(
      gdv.includes("(m.authorUid === myUid || isCreator) &&") &&
        gdv.includes('(isSyncedMsg(m) || (m.authorUid === myUid && m.deliveryStatus === "error"))'),
      "GroupDmView multi-select must allow creator delete on synced messages and author delete on failed unsynced items"
    );
    assert.ok(gdv.includes("onLatestMessageSyncRef.current?.("), "GroupDmView must report live latest message to heal stale sidebar preview");
    assert.ok(lp.includes("tryFetchYoutubeOembed"), "linkPreview must support YouTube oEmbed fast-path");
    assert.ok(lp.includes("MAX_BODY_BYTES = 512 * 1024"), "linkPreview HTML cap must allow >= 512 KB for modern heads");
  });

  it("enforces no-op edit guard, Group DM note badge parity, and Group Info sidebar presence categorization", () => {
    const fdv = fs.readFileSync(path.join(root, "src/components/FriendDmView.tsx"), "utf8");
    const gdv = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    const sdv = fs.readFileSync(path.join(root, "src/components/SelfDmView.tsx"), "utf8");
    const gip = fs.readFileSync(path.join(root, "src/components/GroupDmInfoPanel.tsx"), "utf8");

    assert.ok(fdv.includes("trimmed === msg.text.trim()"), "FriendDmView must skip no-op edits");
    assert.ok(gdv.includes("trimmed === msg.text.trim()"), "GroupDmView must skip no-op edits");
    assert.ok(sdv.includes("trimmed === msg.text.trim()"), "SelfDmView must skip no-op edits");
    assert.ok(!gdv.includes("dash-note-close-btn"), "GroupDmView must not show X remove button on note badges");
    assert.ok(gip.includes("subscribeUsersPresence") && gip.includes("ONLINE —") && gip.includes("OFFLINE —"), "GroupDmInfoPanel must categorize members online/offline with live presence");

    const ngm = fs.readFileSync(path.join(root, "src/components/NewGroupModal.tsx"), "utf8");
    const gs = fs.readFileSync(path.join(root, "src/services/groupService.ts"), "utf8");
    const rules = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
    assert.ok(ngm.includes("MAX_GROUP_MEMBERS = 5"), "NewGroupModal must cap groups at 5");
    assert.ok(gip.includes("MAX_GROUP_MEMBERS = 5"), "GroupDmInfoPanel must cap groups at 5");
    assert.ok(gs.includes("uniqueMembers.length > 5") && gs.includes("group.memberUids.length >= 5"), "groupService must cap groups at 5");
    assert.ok(rules.includes("n <= 5 &&"), "firestore.rules must cap group memberUids at 5");
  });
});

describe("Security hardening invariants (Rust, E2EE, Rules, UI)", () => {
  it("hardens Rust downloads, updater, notifications, and WebView2 navigation", () => {
    const dl = fs.readFileSync(path.join(root, "src-tauri/src/downloads.rs"), "utf8");
    const up = fs.readFileSync(path.join(root, "src-tauri/src/updater.rs"), "utf8");
    const lib = fs.readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
    assert.ok(dl.includes("allowed_download_folders.txt"), "downloads must persist allowed folders");
    assert.ok(dl.includes(":Zone.Identifier"), "downloads must mark saved files with MotW");
    assert.ok(up.includes("UPDATE_IN_PROGRESS"), "updater must prevent concurrent updates");
    assert.ok(up.includes("take_last_update_failure"), "updater must persist failure flags");
    assert.ok(lib.includes("add_NavigationStarting"), "lib.rs must guard WebView2 navigation origin");
    assert.ok(lib.includes("add_NewWindowRequested"), "lib.rs must guard WebView2 new-window requests");
  });

  it("hardens E2EE key validation, DM TOFU pinning, and Group key rotation", () => {
    const e2ee = fs.readFileSync(path.join(root, "src/services/e2ee.ts"), "utf8");
    const dm = fs.readFileSync(path.join(root, "src/services/dmService.ts"), "utf8");
    const gs = fs.readFileSync(path.join(root, "src/services/groupService.ts"), "utf8");
    const rules = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
    assert.ok(e2ee.includes("assertSafePbkdf2Iterations"), "e2ee must enforce safe PBKDF2 iterations");
    assert.ok(dm.includes("peerKeyChanged") && dm.includes("trustPeerNewKey"), "dmService must implement TOFU key pinning");
    assert.ok(gs.includes("encodeGroupKeyEnvelope") && gs.includes("prev"), "groupService must rotate group keys while preserving prior epochs");
    assert.ok(rules.includes("isValidCreatorGroupKeyEnvelope"), "firestore.rules must validate creator group key envelopes");
    assert.ok(rules.includes("isDeletingOwnDmMessage"), "firestore.rules must allow reaction cleanup on DM delete");
    assert.ok(rules.includes("size() == 16"), "firestore.rules must enforce 16-char Base64 IVs");
  });

  it("hardens UI controls, CSS styling, and Android security bridges", () => {
    const toast = fs.readFileSync(path.join(root, "src/components/NotificationToast.tsx"), "utf8");
    const theme = fs.readFileSync(path.join(root, "src/styles/theme.css"), "utf8");
    const kt = fs.readFileSync(path.join(root, "android/config/MainActivity.kt"), "utf8");
    const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
    assert.ok(toast.includes("!e.ctrlKey && !e.metaKey && !e.altKey"), "Shift+Esc must ignore extra modifiers");
    assert.ok(html.includes('name="referrer" content="no-referrer"'), "index.html must disable referrer leakage");
    assert.ok(theme.includes(".dash-fdm-banner--warn"), "theme.css must style TOFU warning banner");
    assert.ok(theme.includes(".dash-kb-react-chip"), "theme.css must style unified reaction chip");
    assert.ok(!theme.includes(".dash-kb-react-solo"), "theme.css must not keep diverged solo reaction button");
    assert.ok(theme.includes("top: calc(100% + 6px);"), "toolbar quick-react popover must open downward to avoid top clipping");
    assert.ok(theme.includes(".dash-dm-sidebar-receipt"), "theme.css must style sidebar receipt mark");
    assert.ok(kt.includes("UPDATE_MANIFEST_URL"), "MainActivity updater must pin native manifest URL");
    assert.ok(kt.includes("ACTION_OPEN_CONVERSATION"), "MainActivity must gate conversation deep links by action");

    const fdv = fs.readFileSync(path.join(root, "src/components/FriendDmView.tsx"), "utf8");
    const gdv = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    const gs = fs.readFileSync(path.join(root, "src/services/groupService.ts"), "utf8");
    assert.ok(fdv.includes("dash-kb-react-chip") && gdv.includes("dash-kb-react-chip"), "Friend DM and Group DM must share dash-kb-react-chip reaction button");
    assert.ok(fdv.includes("readReceiptsEnabledRef") && gdv.includes("readReceiptsEnabledRef"), "Friend DM and Group DM must guard live read-receipt toggles with refs");
    assert.ok(gs.includes("lastGroupReadAtSent") && gs.includes("lastGroupPrivateSeenSent"), "groupService must deduplicate read and private lastSeen writes");
    assert.ok(!theme.includes(".nx-receipt-inline-mark"), "theme.css must remove stale .nx-receipt-inline-mark classes");

    const srv = fs.readFileSync(path.join(root, "server/src/index.ts"), "utf8");
    const lp = fs.readFileSync(path.join(root, "server/src/linkPreview.ts"), "utf8");
    const ds = fs.readFileSync(path.join(root, "src/services/deviceSessionService.ts"), "utf8");
    const ab = fs.readFileSync(path.join(root, "src/services/authBridge.ts"), "utf8");
    assert.ok(srv.includes("getActivePendingDeletion(targetUid, false)"), "users/lookup must not trigger synchronous purge on GET");
    assert.ok(
      (srv.match(/const tokenToRefs = new Map/g) || []).length >= 2 &&
        !srv.includes("const seenTokens = new Set"),
      "notify and notify-group must deduplicate FCM tokens with tokenToRefs"
    );
    assert.ok(srv.includes("senderPendingSnap.exists"), "push endpoints must reject soft-deleted senders");
    assert.ok(lp.includes("HTTPS redirect downgrade blocked."), "linkPreview must block HTTPS->HTTP downgrade redirects");
    assert.ok(ds.includes("localStorage.removeItem(DEVICE_ID_KEY)"), "deviceSessionService must clear revoked deviceId to prevent login loops");
    assert.ok((ab.match(/fetchQrWithTimeout\(/g) || []).length >= 4, "QR auth fetches must use portable AbortController timeout helper");

    const mobileCss = fs.readFileSync(path.join(root, "android/styles/mobile.css"), "utf8");
    for (const sel of [
      ".dash-fdm-banner--warn",
      ".dash-kb-toolbar",
      ".dash-dm-sidebar-receipt",
      ".nx-toast-main",
      ".att-lightbox-btn",
      ".nx-quick-react-pop",
    ]) {
      assert.ok(mobileCss.includes(sel), `android/styles/mobile.css must include ${sel}`);
    }
    const bridgeGuardCount = (kt.match(/if \(!isAllowedBridgeOrigin\(\)\) return/g) || []).length;
    assert.ok(bridgeGuardCount >= 18, `MainActivity.kt must guard sensitive bridge methods with isAllowedBridgeOrigin() (found ${bridgeGuardCount})`);
    assert.ok(
      fdv.includes("isAndroidClient()") && !fdv.includes("function isAndroidNative"),
      "FriendDmView must reuse isAndroidClient()"
    );
    assert.ok(
      gdv.includes("isAndroidClient()") && !gdv.includes("NexusAndroidAuth"),
      "GroupDmView must reuse isAndroidClient()"
    );
    const ep = fs.readFileSync(path.join(root, "src/components/EmojiPicker.tsx"), "utf8");
    assert.ok(
      ep.includes("isAndroidClient()") && !ep.includes("NexusAndroidAuth"),
      "EmojiPicker must reuse isAndroidClient()"
    );
  });

  it("enforces v2 audit fixes across server, client, rules, Android, Desktop, and CI", () => {
    const srv = fs.readFileSync(path.join(root, "server/src/index.ts"), "utf8");
    const dm = fs.readFileSync(path.join(root, "src/services/dmService.ts"), "utf8");
    const gs = fs.readFileSync(path.join(root, "src/services/groupService.ts"), "utf8");
    const dash = fs.readFileSync(path.join(root, "src/components/Dashboard.tsx"), "utf8");
    const gdv = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    const rules = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
    const kt = fs.readFileSync(path.join(root, "android/config/MainActivity.kt"), "utf8");
    const msgKt = fs.readFileSync(path.join(root, "android/config/NexusMessagingService.kt"), "utf8");
    const jobKt = fs.readFileSync(path.join(root, "android/config/NexusUpdateJobService.kt"), "utf8");
    const updRs = fs.readFileSync(path.join(root, "src-tauri/src/updater.rs"), "utf8");
    const dlRs = fs.readFileSync(path.join(root, "src-tauri/src/downloads.rs"), "utf8");
    const libRs = fs.readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
    const rel = fs.readFileSync(path.join(root, "scripts/release.mjs"), "utf8");

    assert.ok(srv.includes('username: "Deleted_user"'), "server tombstone must match USERNAME_RE");
    assert.ok(dm.includes("if (raw.deleted === true)"), "parsePublicProfile must preserve deleted tombstones");
    assert.ok(srv.includes('{ state: "purging" }'), "getActivePendingDeletion must distinguish purging from purged");
    assert.ok(srv.includes("if (opts.expectedUid && storedUid !== opts.expectedUid)"), "OTP expectedUid check must fail closed on empty storedUid");
    assert.ok(srv.includes("allowNonFriendMessages: pubData.allowNonFriendMessages === true"), "users/lookup must return allowNonFriendMessages");
    assert.ok(srv.includes("const tokenToRefs = new Map"), "group push must map tokens deterministically to all doc refs");
    assert.ok(gs.includes("if (env.ct.length <= 1024) return env;"), "group key envelopes must fit up to 1024 chars");
    assert.ok(rules.includes("env.ct.size() <= 1024"), "firestore.rules must allow 1024-char group key envelopes");
    assert.ok(rules.includes("isValidBoundedEpochMs"), "firestore.rules must upper-bound typing/read/delivered timestamps");
    assert.ok(dm.includes("k.startsWith(`nexus_receipts_v2:${uid}:`)"), "logout cleanup must remove per-conversation receipt keys");
    assert.ok(dm.includes("if (!shareLastSeen && state!.lastSentOnline === false)"), "shareLastSeen=false must not bump lastSeenAt periodically");
    assert.ok(dash.includes("readReceiptsEnabled &&\n    isOutgoingLatest &&") || dash.includes("readReceiptsEnabled &&\r\n    isOutgoingLatest &&"), "GroupSidebarItem must respect mutual readReceiptsEnabled");
    assert.ok(gdv.includes("bumpOutboxRetry"), "GroupDmView must use bumpOutboxRetry backoff");
    assert.ok(kt.includes("EXTRA_LAUNCH_NONCE"), "MainActivity must verify launch nonce on ACTION_OPEN_CONVERSATION");
    assert.ok(msgKt.includes("DELIVERED_LOCK"), "NexusMessagingService must synchronize PREFS_DELIVERED");
    assert.ok(jobKt.includes("stopped.set(true)"), "NexusUpdateJobService must coordinate onStopJob with jobFinished");
    assert.ok(updRs.includes("drop(file);") && updRs.includes("system32_exe"), "updater.rs must drop File before remove and use System32 paths");
    assert.ok(dlRs.includes('trimmed.starts_with("/\\\\")') && dlRs.includes("Prefix::Disk"), "downloads.rs must reject mixed-slash UNC and non-disk prefixes");
    assert.ok(libRs.includes("Cache-Control: no-store") && !libRs.includes('Command::new("rundll32")'), "lib.rs must set no-store headers and avoid unqualified rundll32");
    assert.ok(!rel.includes('args.includes("--allow-partial")'), "release.mjs must parse flags safely without --notes injection");
    const ab = fs.readFileSync(path.join(root, "src/services/authBridge.ts"), "utf8");
    const priv = fs.readFileSync(path.join(root, "src/services/privacyService.ts"), "utf8");
    const dlMgr = fs.readFileSync(path.join(root, "src/services/downloadManager.ts"), "utf8");
    assert.ok(ab.includes('err.code === "account-purging"'), "checkPendingDeletionStatus must fail closed on 409 account-purging");
    assert.ok(kt.includes("val derivedConvId = when"), "MainActivity must pass derived conversationId to computeNotificationId");
    assert.ok(kt.includes("val existingUrl = webView.url"), "MainActivity must seed lastKnownWebViewOrigin from existing webView.url");
    assert.ok(msgKt.includes("NONCE_LOCK") && msgKt.includes("cachedLaunchNonce"), "NexusMessagingService must cache launch nonce off DELIVERED_LOCK");
    assert.ok(jobKt.includes("private class JobRun"), "NexusUpdateJobService must isolate per-job state");
    assert.ok(priv.includes('window.addEventListener("storage"'), "privacyService must sync privacy toggles across tabs");
    assert.ok(dlMgr.includes("pendingBatchIds"), "downloadManager must not un-cancel queued batch items during eviction");
    assert.ok(!jobKt.includes("if (cancelled)"), "NexusUpdateJobService must use run.cancelled everywhere");
    assert.ok(dlRs.includes('windows_dir_exe("explorer.exe")'), "downloads.rs must launch explorer.exe from SystemRoot");
    assert.ok(libRs.includes("stream.set_nonblocking(false)"), "lib.rs must restore blocking mode on accepted sockets");
    assert.ok(updRs.includes('"/D", "/C"') && updRs.includes("/C:\\\",[^0-9]{pid}[^0-9],\\\""), "updater.rs must run cmd /D /C and use quote-safe findstr pattern");
    assert.ok(dm.includes("if (!peer || peer.deleted === true)"), "sendFriendRequest must check peer.deleted instead of usernameLower");
    assert.ok(dlMgr.includes("pendingBatchIds.clear()"), "downloadManager logout must clear pendingBatchIds");
  });

  it("enforces v3 audit fixes and real behavioral checks across hosting, release, Android, Rust, and server", async () => {
    const { hasSafeRasterImageDimensions } = await import("../server/dist/linkPreview.js");
    // Valid 100x100 PNG header
    const okPng = Buffer.alloc(24);
    okPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    okPng.write("IHDR", 12, "ascii");
    okPng.writeUInt32BE(100, 16);
    okPng.writeUInt32BE(100, 20);
    assert.equal(hasSafeRasterImageDimensions(okPng, "image/png"), true);
    // Decompression-bomb 10000x10000 PNG header must be rejected
    const bombPng = Buffer.from(okPng);
    bombPng.writeUInt32BE(10000, 16);
    bombPng.writeUInt32BE(10000, 20);
    assert.equal(hasSafeRasterImageDimensions(bombPng, "image/png"), false);

    // Hosting CSP must not allow unsafe-inline scripts and external JS files must exist
    const fbJson = JSON.parse(fs.readFileSync(path.join(root, "firebase.json"), "utf8"));
    const csp = fbJson.hosting.headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
    assert.ok(csp.includes("script-src 'self' https://www.gstatic.com/firebasejs/11.6.0/"), "firebase.json must pin script-src without unsafe-inline");
    assert.ok(csp.includes("http://127.0.0.1:*"), "firebase.json must allow loopback POST callback");
    assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"), "firebase.json must drop unsafe-inline from script-src");

    const authActionHtml = fs.readFileSync(path.join(root, "hosting/auth-action.html"), "utf8");
    const authActionJs = fs.readFileSync(path.join(root, "hosting/auth-action.js"), "utf8");
    const googleAuthHtml = fs.readFileSync(path.join(root, "hosting/google-auth.html"), "utf8");
    const googleAuthJs = fs.readFileSync(path.join(root, "hosting/google-auth.js"), "utf8");
    assert.ok(authActionHtml.includes('<script type="module" src="/auth-action.js"></script>'));
    assert.ok(authActionJs.includes("a-zA-Z0-9_-]{1,128}") && authActionJs.includes("sessionStorage"));
    assert.ok(googleAuthHtml.includes('<script type="module" src="/google-auth.js"></script>'));
    assert.ok(googleAuthJs.includes('method: "POST"') && googleAuthJs.includes("replaceState"));

    // AndroidManifest must include MODIFY_AUDIO_SETTINGS so WebView voice recording works
    const manifest = fs.readFileSync(path.join(root, "android/config/AndroidManifest.xml"), "utf8");
    assert.ok(manifest.includes("android.permission.MODIFY_AUDIO_SETTINGS"));
    assert.ok(manifest.includes('android:name=".NexusUpdateJobService"') && manifest.includes('android:exported="false"'));

    // Desktop Rust OneDrive reparse-tag allowlist + updater UTF-8 atomic swap
    const dlRs = fs.readFileSync(path.join(root, "src-tauri/src/downloads.rs"), "utf8");
    const updRs = fs.readFileSync(path.join(root, "src-tauri/src/updater.rs"), "utf8");
    assert.ok(
      dlRs.includes("is_allowed_cloud_reparse_tag") &&
        dlRs.includes("IO_REPARSE_TAG_STORAGE_SYNC") &&
        dlRs.includes("IO_REPARSE_TAG_ONEDRIVE") &&
        dlRs.includes("IO_REPARSE_TAG_CLOUD_MASK")
    );
    assert.ok(updRs.includes("chcp 65001 >NUL") && updRs.includes("DisableDelayedExpansion") && !updRs.includes("DETACHED_PROCESS"));
    assert.ok(updRs.includes('releases/download/v{clean_ver}/nexus-client.exe'));

    // scripts/release.mjs must reject unsafe/malformed flags at runtime
    const { spawnSync } = await import("node:child_process");
    for (const badArgs of [["--notes", "--publish"], ["--notes", ""], ["--unknown-flag"]]) {
      const r = spawnSync(process.execPath, [path.join(root, "scripts/release.mjs"), ...badArgs], {
        encoding: "utf8",
      });
      assert.notEqual(r.status, 0, `release.mjs must reject args ${JSON.stringify(badArgs)}`);
    }
  });

  it("enforces post-866d036 security and regression fixes across all layers", async () => {
    const { hasValidRasterImageMagic, hasSafeRasterImageDimensions } = await import(
      "../server/dist/linkPreview.js"
    );

    // AVIF mif1 compatible-brand verification
    const avifMif1 = Buffer.alloc(24);
    avifMif1.writeUInt32BE(24, 0);
    avifMif1.write("ftyp", 4, "ascii");
    avifMif1.write("mif1", 8, "ascii");
    avifMif1.write("avif", 20, "ascii");
    assert.equal(hasValidRasterImageMagic(avifMif1, "image/avif"), true);
    const heicMif1 = Buffer.from(avifMif1);
    heicMif1.write("heic", 20, "ascii");
    assert.equal(hasValidRasterImageMagic(heicMif1, "image/avif"), false);

    // AVIF ispe box dimension enforcement (fail-closed if missing, reject bomb, allow safe)
    assert.equal(hasSafeRasterImageDimensions(avifMif1, "image/avif"), false);
    const makeAvifWithIspe = (w, h) => {
      const ispe = Buffer.alloc(20);
      ispe.writeUInt32BE(20, 0);
      ispe.write("ispe", 4, "ascii");
      ispe.writeUInt32BE(0, 8);
      ispe.writeUInt32BE(w, 12);
      ispe.writeUInt32BE(h, 16);
      const ipco = Buffer.alloc(8 + ispe.length);
      ipco.writeUInt32BE(ipco.length, 0);
      ipco.write("ipco", 4, "ascii");
      ispe.copy(ipco, 8);
      const iprp = Buffer.alloc(8 + ipco.length);
      iprp.writeUInt32BE(iprp.length, 0);
      iprp.write("iprp", 4, "ascii");
      ipco.copy(iprp, 8);
      const meta = Buffer.alloc(12 + iprp.length);
      meta.writeUInt32BE(meta.length, 0);
      meta.write("meta", 4, "ascii");
      meta.writeUInt32BE(0, 8);
      iprp.copy(meta, 12);
      return Buffer.concat([avifMif1, meta]);
    };
    assert.equal(hasSafeRasterImageDimensions(makeAvifWithIspe(64, 64), "image/avif"), true);
    assert.equal(hasSafeRasterImageDimensions(makeAvifWithIspe(12000, 12000), "image/avif"), false);

    // BMP 12-byte BITMAPCOREHEADER dimensions
    const coreBmp = Buffer.alloc(22);
    coreBmp.write("BM", 0, "ascii");
    coreBmp.writeUInt32LE(12, 14);
    coreBmp.writeUInt16LE(128, 18);
    coreBmp.writeUInt16LE(64, 20);
    assert.equal(hasSafeRasterImageDimensions(coreBmp, "image/bmp"), true);

    // PNG-in-ICO IHDR bomb rejection
    const pngPayload = Buffer.alloc(24);
    pngPayload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    pngPayload.write("IHDR", 12, "ascii");
    pngPayload.writeUInt32BE(12000, 16);
    pngPayload.writeUInt32BE(12000, 20);
    const ico = Buffer.alloc(6 + 16 + pngPayload.length);
    ico.writeUInt16LE(0, 0);
    ico.writeUInt16LE(1, 2);
    ico.writeUInt16LE(1, 4);
    ico[6] = 32;
    ico[7] = 32;
    ico.writeUInt32LE(pngPayload.length, 6 + 8);
    ico.writeUInt32LE(22, 6 + 12);
    pngPayload.copy(ico, 22);
    assert.equal(hasSafeRasterImageDimensions(ico, "image/x-icon"), false);

    // Firebase Hosting CSP must allow Google OAuth API script
    const fbJson = JSON.parse(fs.readFileSync(path.join(root, "firebase.json"), "utf8"));
    const csp = fbJson.hosting.headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
    assert.ok(csp.includes("https://apis.google.com"), "firebase.json script-src must include https://apis.google.com");

    // Windows notifications must preserve U+200D ZWJ for multi-codepoint emojis
    const winNotif = fs.readFileSync(path.join(root, "src-tauri/src/win_notifications.rs"), "utf8");
    assert.ok(
      winNotif.includes("(0x200B..=0x200C).contains(&cp)") &&
        winNotif.includes("(0x200E..=0x200F).contains(&cp)") &&
        !winNotif.includes("(0x200B..=0x200F).contains(&cp)")
    );

    // Device session, privacy sync, Android bridge, and UI invariants
    const ds = fs.readFileSync(path.join(root, "src/services/deviceSessionService.ts"), "utf8");
    const priv = fs.readFileSync(path.join(root, "src/services/privacyService.ts"), "utf8");
    const kt = fs.readFileSync(path.join(root, "android/config/MainActivity.kt"), "utf8");
    const msgKt = fs.readFileSync(path.join(root, "android/config/NexusMessagingService.kt"), "utf8");
    const dash = fs.readFileSync(path.join(root, "src/components/Dashboard.tsx"), "utf8");
    const gdv = fs.readFileSync(path.join(root, "src/components/GroupDmView.tsx"), "utf8");
    const fdv = fs.readFileSync(path.join(root, "src/components/FriendDmView.tsx"), "utf8");
    const sdv = fs.readFileSync(path.join(root, "src/components/SelfDmView.tsx"), "utf8");
    const amb = fs.readFileSync(path.join(root, "src/components/AttachMenuButton.tsx"), "utf8");

    assert.ok(ds.includes("volatileDeviceId = null;"));
    assert.ok(priv.includes("isPrivacyLoggingOut") && priv.includes("ackedWriteSeq") && priv.includes("{ merge: true }"));
    assert.ok(kt.includes("NexusUpdateJobService.isNewer") && kt.includes('startsWith("Download/Nexus/"'));
    assert.ok(msgKt.includes("AVATAR_LOCK") && msgKt.includes("KEY_NOTIF_EPOCH") && msgKt.includes("if (getCachedToken(applicationContext).isEmpty()) return"));
    assert.ok(dash.includes("flushGroups") && dash.includes("bumpOutboxRetry(profile.uid, vaultKey, s)"));
    assert.ok(gdv.includes("groupMsgsLoaded") && !gdv.includes("if (!loading && !error)"));
    assert.ok(amb.includes("onAddFilesRef") && amb.includes("onErrorRef"));
    assert.ok(fdv.includes("onPointerDown={(e) => e.stopPropagation()}"));
    assert.ok(gdv.includes("onPointerDown={(e) => e.stopPropagation()}"));
    assert.ok(sdv.includes("onPointerDown={(e) => e.stopPropagation()}"));
  });
});
