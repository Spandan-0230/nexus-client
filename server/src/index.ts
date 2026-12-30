import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import admin from "firebase-admin";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";
import {
  fetchSafeLinkPreview,
  fetchSafeLinkPreviewImage,
  LinkPreviewError,
} from "./linkPreview.js";
import { checkDistributedRateLimit } from "./rateLimit.js";

dotenv.config();

const PORT = Number(process.env.PORT || 4000);
const ACTION_URL =
  process.env.FIREBASE_ACTION_URL ||
  "https://studio-9065238273-1cb46.firebaseapp.com/auth-action.html";
const FIREBASE_WEB_API_KEY =
  process.env.FIREBASE_WEB_API_KEY?.trim() ||
  "AIzaSyByGMjJ3MTxujVWxinoZUFgV_-Wtw5wt4Y";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_REGEX = /^[a-zA-Z0-9_]{3,20}$/;
const OTP_REGEX = /^\d{6}$/;

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RESET_RATE_MAX_REQUESTS = 5;
const OTP_SEND_RATE_MAX_REQUESTS = 8;
const OTP_VERIFY_RATE_MAX_REQUESTS = 15;
const STATUS_RATE_MAX_REQUESTS = 40;
const RECOVER_LINK_RATE_MAX_REQUESTS = 15;
const VAULT_RECOVERY_EMAIL_RATE_MAX_REQUESTS = 5;
const LOOKUP_RATE_MAX_REQUESTS = 60;
const PUSH_RATE_MAX_REQUESTS = 120;

const OTP_COLLECTION = "email_otps";
const PENDING_DELETIONS_COLLECTION = "pending_deletions";
const PUBLIC_PROFILES_COLLECTION = "public_profiles";
const PRESENCE_COLLECTION = "presence";
const CONVERSATIONS_COLLECTION = "conversations";
const UID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const DEFAULT_ALLOWED_ORIGINS = new Set<string>([
  "https://nexus-client-eta.vercel.app",
  "https://studio-9065238273-1cb46.firebaseapp.com",
  "https://studio-9065238273-1cb46.web.app",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function getAllowedOrigins(): Set<string> {
  const extra = process.env.CORS_ALLOWED_ORIGINS;
  if (!extra) return DEFAULT_ALLOWED_ORIGINS;
  const set = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  for (const item of extra.split(",")) {
    const trimmed = item.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

const ALLOWED_CORS_ORIGINS = getAllowedOrigins();

interface IdentityPublicKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

const JWK_COORD_RE = /^[A-Za-z0-9_-]{32,128}$/;

function sanitizeIdentityPubKey(raw: unknown): IdentityPublicKeyJwk | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kty !== "EC" || obj.crv !== "P-256") return null;
  if (typeof obj.x !== "string" || !JWK_COORD_RE.test(obj.x)) return null;
  if (typeof obj.y !== "string" || !JWK_COORD_RE.test(obj.y)) return null;
  return { kty: "EC", crv: "P-256", x: obj.x, y: obj.y };
}

function safeEqualText(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function logServerError(context: string, err: unknown): void {
  const code = extractFirebaseErrorCode(err);
  const name = err instanceof Error ? err.name : typeof err;
  console.error(`[nexus-server] ${context}`, { name, code: code || undefined });
}
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCK_MS = 45 * 1000;
const MAX_PUSH_AGE_MS = 10 * 60 * 1000;
const PURGE_LEASE_MS = 2 * 60 * 1000;
const DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

type OtpPurpose = "register" | "delete" | "recover" | "email_change";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function isValidEmail(email: string): boolean {
  return email.length >= 3 && email.length <= 254 && EMAIL_REGEX.test(email);
}

function hashEmailKey(purpose: OtpPurpose, emailLower: string): string {
  return crypto.createHash("sha256").update(`nexus-${purpose}:${emailLower}`).digest("hex");
}

function hashSecret(salt: string, value: string, context: string): string {
  return crypto.createHash("sha256").update(`${salt}:${value}:${context}`).digest("hex");
}

function generateOtp(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function extractFirebaseErrorCode(err: unknown): string {
  const e = err as { code?: unknown; errorInfo?: { code?: unknown } } | null;
  return e ? String(e.code ?? e.errorInfo?.code ?? "") : "";
}

function formatProviderLabels(providerIds: string[]): string[] {
  return Array.from(
    new Set(
      providerIds.map((id) => {
        if (id === "google.com") return "Google";
        if (id === "github.com") return "GitHub";
        if (id === "password") return "Email & Password";
        return id;
      })
    )
  );
}

function buildEmailExistsMessage(userRecord: admin.auth.UserRecord): {
  error: string;
  providers: string[];
} {
  const rawProviders = userRecord.providerData
    .map((p) => p.providerId)
    .filter((id): id is string => Boolean(id));
  const labels = formatProviderLabels(rawProviders);
  const suffix = labels.length > 0 ? ` (${labels.join(", ")})` : "";
  return {
    error: `An account with this email already exists${suffix}. Log in instead or reset your password.`,
    providers: rawProviders,
  };
}

function formatUtcDate(ms: number): string {
  return new Date(ms).toUTCString().replace("GMT", "UTC");
}

function initFirebaseAdmin(): void {
  if (admin.apps.length > 0) return;

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    const jsonText = rawJson.startsWith("{")
      ? rawJson
      : Buffer.from(rawJson, "base64").toString("utf8");
    const parsed = JSON.parse(jsonText) as admin.ServiceAccount & { private_key?: string };
    if (parsed.private_key) {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    admin.initializeApp({
      credential: admin.credential.cert(parsed),
    });
    return;
  }

  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credPath) {
    const resolved = path.resolve(credPath);
    if (fs.existsSync(resolved)) {
      const fileJson = JSON.parse(fs.readFileSync(resolved, "utf8")) as admin.ServiceAccount;
      admin.initializeApp({
        credential: admin.credential.cert(fileJson),
      });
      return;
    }
  }

  admin.initializeApp({
    credential: admin.credential.applicationDefault(),
  });
}

function isSafeFirestoreDocId(id: string, minLen: number, maxLen: number): boolean {
  return (
    id.length >= minLen &&
    id.length <= maxLen &&
    id !== "." &&
    id !== ".." &&
    !id.includes("/")
  );
}

function createMailer(timeoutMs = 15_000) {
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const rawPort = Number(process.env.SMTP_PORT || 465);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 465;
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465;
  const user = (process.env.SMTP_USER || process.env.GMAIL_USER)?.trim();
  const pass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD)?.trim();
  const from = process.env.SMTP_FROM?.trim() || (user ? `Nexus <${user}>` : "");

  if (!user || !pass) {
    throw new Error("SMTP_USER and SMTP_PASS must be configured.");
  }

  return {
    from,
    transporter: nodemailer.createTransport({
      host,
      port,
      secure,
      connectionTimeout: Math.min(timeoutMs, 10_000),
      greetingTimeout: Math.min(timeoutMs, 10_000),
      socketTimeout: timeoutMs,
      auth: { user, pass },
    }),
  };
}

async function sendNexusMail(
  mail: Omit<nodemailer.SendMailOptions, "from">,
  timeoutMs = 15_000
): Promise<void> {
  const { from, transporter } = createMailer(timeoutMs);
  try {
    await transporter.sendMail({ from, ...mail });
  } finally {
    transporter.close();
  }
}

function buildCustomActionLink(firebaseLink: string): string {
  const parsed = new URL(firebaseLink);
  const mode = parsed.searchParams.get("mode") || "resetPassword";
  const oobCode = parsed.searchParams.get("oobCode") || "";

  const target = new URL(ACTION_URL);
  target.searchParams.set("mode", mode);
  if (oobCode) target.searchParams.set("oobCode", oobCode);
  return target.toString();
}

function buildRecoveryActionLink(uid: string, token: string): string {
  const target = new URL(ACTION_URL);
  target.searchParams.set("mode", "recoverDeletedAccount");
  target.searchParams.set("uid", uid);
  target.searchParams.set("token", token);
  return target.toString();
}

function renderEmailShell(badgeText: string, title: string, innerHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:32px 16px;background-color:#000000;color:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;margin:0 auto;background-color:#0b0b0d;border:1px solid #26262a;border-radius:24px;">
    <tr>
      <td style="padding:32px 28px;">
        <div style="display:inline-block;padding:6px 14px;border-radius:999px;background-color:#ffffff;color:#0a0a0a;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:20px;">
          ${escapeHtml(badgeText)}
        </div>
        <h1 style="margin:0 0 10px;font-size:22px;line-height:1.25;color:#f7f7f8;">${escapeHtml(title)}</h1>
        ${innerHtml}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderResetEmailHtml(resetLink: string, recipientEmail: string): string {
  const safeLink = escapeHtml(resetLink);
  const safeEmail = escapeHtml(recipientEmail);
  return renderEmailShell(
    "N · NEXUS ACCESS",
    "Reset your password",
    `<p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#a0a0a5;">
       We received a request to reset the password for <strong style="color:#ffffff;">${safeEmail}</strong>. Click below to choose a new password.
     </p>
     <a href="${safeLink}" style="display:inline-block;padding:13px 24px;border-radius:11px;background-color:#ffffff;color:#0a0a0a;font-size:14px;font-weight:700;text-decoration:none;">
       Reset Password &rarr;
     </a>
     <p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#6b6b70;">
       If you didn't request this, you can safely ignore this email. This link expires automatically.
     </p>`
  );
}

function renderOtpEmailHtml(
  otp: string,
  recipientEmail: string,
  username: string,
  purpose: OtpPurpose
): string {
  const safeEmail = escapeHtml(recipientEmail);
  const safeUsername = escapeHtml(username);
  const spacedOtp = escapeHtml(otp.split("").join(" "));

  const title =
    purpose === "delete"
      ? "Confirm account deletion"
      : purpose === "recover"
        ? "Recover your account"
        : purpose === "email_change"
          ? "Verify your new email"
          : "Verify your email";

  const intro =
    purpose === "delete"
      ? `Enter this 6-digit code in Nexus to schedule deletion for <strong style="color:#ffffff;">@${safeUsername}</strong> (<strong style="color:#ffffff;">${safeEmail}</strong>). You will have <strong style="color:#f7f7f8;">7 days</strong> to recover it before permanent removal.`
      : purpose === "recover"
        ? `Enter this 6-digit code in Nexus to cancel deletion and recover <strong style="color:#ffffff;">@${safeUsername}</strong> (<strong style="color:#ffffff;">${safeEmail}</strong>).`
        : purpose === "email_change"
          ? `Enter this 6-digit code in Nexus to change the email for <strong style="color:#ffffff;">@${safeUsername}</strong> to <strong style="color:#ffffff;">${safeEmail}</strong>.`
          : `Enter this 6-digit code in the Nexus app to finish creating <strong style="color:#ffffff;">@${safeUsername}</strong> with <strong style="color:#ffffff;">${safeEmail}</strong>.`;

  const footer =
    purpose === "delete"
      ? "If you did NOT request deletion, do not share this code and reset your password immediately."
      : "If you didn't request this code, ignore this email. Never share your verification code with anyone.";

  return renderEmailShell(
    "N · NEXUS SECURITY",
    title,
    `<p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#a0a0a5;">${intro}</p>
     <div style="margin:0 0 20px;padding:18px 16px;border-radius:14px;background-color:#141418;border:1px solid #2d2d33;text-align:center;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#ffffff;">
       ${spacedOtp}
     </div>
     <p style="margin:0 0 8px;font-size:12.5px;line-height:1.5;color:#a0a0a5;">
       This code expires in <strong style="color:#f7f7f8;">10 minutes</strong> and can only be used once.
     </p>
     <p style="margin:0;font-size:12px;line-height:1.5;color:#6b6b70;">${footer}</p>`
  );
}

function renderDeletionScheduledEmailHtml(
  recipientEmail: string,
  username: string,
  purgeAtMs: number,
  recoveryLink: string
): string {
  const safeEmail = escapeHtml(recipientEmail);
  const safeUsername = escapeHtml(username);
  const safeDate = escapeHtml(formatUtcDate(purgeAtMs));
  const safeLink = escapeHtml(recoveryLink);

  return renderEmailShell(
    "N · ACCOUNT DELETION",
    "Your account is scheduled for deletion",
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.55;color:#a0a0a5;">
       Your Nexus account <strong style="color:#ffffff;">@${safeUsername}</strong> (<strong style="color:#ffffff;">${safeEmail}</strong>) has been scheduled for deletion.
     </p>
     <div style="margin:0 0 20px;padding:12px 14px;border-radius:12px;background-color:#141418;border:1px solid #3c1f22;color:#ffb3b6;font-size:13px;line-height:1.5;">
       <strong>7-day recovery window:</strong> You have until <strong>${safeDate}</strong> to recover your account. After that, your profile and username will be permanently deleted.
     </div>
     <p style="margin:0 0 18px;font-size:13.5px;line-height:1.55;color:#a0a0a5;">
       If you did <strong style="color:#ffffff;">not</strong> request this deletion—or changed your mind—you can cancel deletion and recover your account immediately in your browser:
     </p>
     <a href="${safeLink}" style="display:inline-block;padding:13px 24px;border-radius:11px;background-color:#ffffff;color:#0a0a0a;font-size:14px;font-weight:700;text-decoration:none;">
       Recover Account Immediately &rarr;
     </a>
     <p style="margin:22px 0 0;font-size:12px;line-height:1.5;color:#6b6b70;">
       You can also recover inside the Nexus app by logging in before the 7-day window ends and verifying with your password and a 6-digit email code.
     </p>`
  );
}

function renderAccountRecoveredEmailHtml(
  recipientEmail: string,
  username: string,
  viaBrowser: boolean
): string {
  const safeEmail = escapeHtml(recipientEmail);
  const safeUsername = escapeHtml(username);
  const methodNote = viaBrowser
    ? "using the immediate recovery link in your email"
    : "inside the Nexus app";

  return renderEmailShell(
    "N · ACCOUNT RECOVERED",
    "Deletion cancelled",
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.55;color:#a0a0a5;">
       Your Nexus account <strong style="color:#ffffff;">@${safeUsername}</strong> (<strong style="color:#ffffff;">${safeEmail}</strong>) has been recovered ${methodNote}. The 7-day deletion timer has been removed.
     </p>
     <p style="margin:0;font-size:12.5px;line-height:1.5;color:#6b6b70;">
       If you did not request the original deletion, we strongly recommend resetting your password right away from the Nexus login screen.
     </p>`
  );
}

function renderVaultRecoveryKeyEmailHtml(
  recipientEmail: string,
  username: string,
  recoveryKey: string,
  keyId: string
): string {
  const safeEmail = escapeHtml(recipientEmail);
  const safeUsername = escapeHtml(username);
  const safeKey = escapeHtml(recoveryKey);
  const safeKeyId = escapeHtml(keyId);

  return renderEmailShell(
    "N · RECOVERY KEY",
    "Your Nexus Recovery Key",
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.55;color:#a0a0a5;">
       You requested a copy of the Emergency Recovery Key for your encrypted Nexus vault (<strong style="color:#ffffff;">@${safeUsername}</strong> · ${safeEmail}).
     </p>
     <div style="margin:0 0 18px;padding:18px 20px;border-radius:14px;background-color:#141418;border:1px solid #2b2b30;text-align:center;">
       <div style="font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#a0a0a5;margin-bottom:8px;">
         KEY ID · ${safeKeyId}
       </div>
       <div style="font-family:ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;font-size:14px;font-weight:700;letter-spacing:0.06em;color:#ffffff;word-break:break-all;line-height:1.6;">
         ${safeKey}
       </div>
     </div>
     <div style="margin:0 0 18px;padding:12px 14px;border-radius:10px;background-color:rgba(255,255,255,0.04);border:1px solid #2a2a30;color:#d4d4d8;font-size:12.5px;line-height:1.55;">
       <strong style="color:#ffffff;">Security note:</strong> Nexus sent this once at your request and did <strong>not</strong> store or log it anywhere. Anyone with this key can unlock your encrypted chats, so keep your inbox protected with 2FA—or save this key offline and delete this email.
     </div>
     <p style="margin:0;font-size:12px;line-height:1.5;color:#6b6b70;">
       Use this key under <em>Forgot passphrase?</em> on any new Desktop or Android login to unlock your chats and set a new Sync Passphrase without losing messages.
     </p>`
  );
}

async function verifyBearerIdToken(
  req: express.Request,
  checkRevoked = true
): Promise<admin.auth.DecodedIdToken | null> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return null;
  try {
    return await admin.auth().verifyIdToken(token, checkRevoked);
  } catch {
    return null;
  }
}

async function verifyFirebasePassword(
  email: string,
  password: string
): Promise<{ ok: true; uid: string } | { ok: false; error: string }> {
  const resp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: false,
      }),
    }
  );

  const data = (await resp.json().catch(() => ({}))) as {
    localId?: string;
    error?: { message?: string };
  };

  if (resp.ok && data.localId) {
    return { ok: true, uid: data.localId };
  }

  const msg = String(data.error?.message || "");
  if (
    msg.includes("INVALID_LOGIN_CREDENTIALS") ||
    msg.includes("INVALID_PASSWORD") ||
    msg.includes("EMAIL_NOT_FOUND")
  ) {
    return { ok: false, error: "Incorrect password." };
  }
  if (msg.includes("TOO_MANY_ATTEMPTS_TRY_LATER")) {
    return { ok: false, error: "Too many password attempts. Please wait a moment and try again." };
  }
  if (msg.includes("USER_DISABLED")) {
    return { ok: false, error: "This account is currently disabled." };
  }
  return { ok: false, error: "Could not verify password. Please try again." };
}

async function purgeAccountPermanently(
  uid: string,
  fallbackUsernameLower?: string,
  fallbackEmail?: string
): Promise<void> {
  const db = admin.firestore();
  const userRef = db.collection("users").doc(uid);
  const pendingRef = db.collection(PENDING_DELETIONS_COLLECTION).doc(uid);
  const publicProfileRef = db.collection(PUBLIC_PROFILES_COLLECTION).doc(uid);

  const [userSnap, pendingSnap, pubSnap] = await Promise.all([
    userRef.get(),
    pendingRef.get(),
    publicProfileRef.get(),
  ]);
  const usernameLower = String(
    userSnap.data()?.usernameLower ||
      pendingSnap.data()?.usernameLower ||
      fallbackUsernameLower ||
      ""
  ).toLowerCase();
  const emailLower = normalizeEmail(
    userSnap.data()?.email || pendingSnap.data()?.email || fallbackEmail || ""
  );

  try {
    await db.recursiveDelete(userRef);
  } catch (err) {
    logServerError("purgeAccountPermanently/recursiveDelete", err);
    throw err;
  }

  // Keep a PII-free tombstone with identityPubKey so surviving peers can still decrypt 1:1 DM history.
  // Use a USERNAME_RE-compliant placeholder ("Deleted_user") so older clients also preserve identityPubKey.
  const preservedPubKey = sanitizeIdentityPubKey(pubSnap.data()?.identityPubKey);
  const publicProfileTask = preservedPubKey
    ? publicProfileRef.set({
        uid,
        deleted: true,
        username: "Deleted_user",
        usernameLower: "deleted_user",
        identityPubKey: preservedPubKey,
        allowNonFriendMessages: false,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
    : publicProfileRef.delete();

  const cleanupTasks: Promise<unknown>[] = [
    publicProfileTask,
    db.collection(PRESENCE_COLLECTION).doc(uid).delete(),
  ];

  // Clean dangling state in conversations (typing/unread/pending requests) while keeping peer history intact
  const ignoreNotFound = async (op: Promise<unknown>): Promise<void> => {
    try {
      await op;
    } catch (err) {
      const code = extractFirebaseErrorCode(err);
      const rawCode = (err as { code?: unknown } | null)?.code;
      if (code === "not-found" || code === "5" || rawCode === 5) return;
      throw err;
    }
  };

  const scrubConversations = db
    .collection(CONVERSATIONS_COLLECTION)
    .where("participants", "array-contains", uid)
    .get()
    .then(async (convSnap) => {
      if (convSnap.empty) return;
      const FieldValue = admin.firestore.FieldValue;
      await Promise.all(
        convSnap.docs.map((convDoc) =>
          ignoreNotFound(
            db.runTransaction(async (tx) => {
              const fresh = await tx.get(convDoc.ref);
              if (!fresh.exists) return;
              const data = fresh.data() ?? {};
              const patch: Record<string, unknown> = {
                [`typing.${uid}`]: FieldValue.delete(),
                [`unreadCounts.${uid}`]: FieldValue.delete(),
                [`lastReadAt.${uid}`]: FieldValue.delete(),
                [`lastDeliveredAt.${uid}`]: FieldValue.delete(),
                updatedAt: FieldValue.serverTimestamp(),
              };
              if (data.status === "pending") {
                patch.status = "declined";
              } else if (data.blockedBy === uid) {
                patch.blockedBy = null;
                patch.status = "declined";
              }
              tx.update(convDoc.ref, patch);
            })
          )
        )
      );
    });
  cleanupTasks.push(scrubConversations);

  // Scrub deleted UID from group membership and per-member metadata maps transactionally
  // so concurrent purges of the last two members cannot leave an orphaned empty group.
  const scrubGroups = db
    .collection("groups")
    .where("memberUids", "array-contains", uid)
    .get()
    .then(async (grpSnap) => {
      if (grpSnap.empty) return;
      const FieldValue = admin.firestore.FieldValue;
      await Promise.all(
        grpSnap.docs.map(async (grpDoc) => {
          const shouldDelete = await db.runTransaction(async (tx) => {
            const fresh = await tx.get(grpDoc.ref);
            if (!fresh.exists) return false;
            const data = fresh.data() ?? {};
            const rawMembers = Array.isArray(data.memberUids)
              ? data.memberUids.map(String)
              : [];
            const remaining = rawMembers.filter((m) => m !== uid);
            if (remaining.length === 0) {
              return true;
            }
            if (!rawMembers.includes(uid)) {
              return false;
            }
            const patch: Record<string, unknown> = {
              memberUids: FieldValue.arrayRemove(uid),
              [`memberKeys.${uid}`]: FieldValue.delete(),
              [`typing.${uid}`]: FieldValue.delete(),
              [`lastReadAt.${uid}`]: FieldValue.delete(),
              [`lastDeliveredAt.${uid}`]: FieldValue.delete(),
              updatedAt: FieldValue.serverTimestamp(),
            };
            if (data.creatorUid === uid) {
              patch.creatorUid = remaining[0];
            }
            tx.update(grpDoc.ref, patch);
            return false;
          });
          if (shouldDelete) {
            await ignoreNotFound(db.recursiveDelete(grpDoc.ref));
          }
        })
      );
    });
  cleanupTasks.push(scrubGroups);

  // Remove any lingering approved QR login sessions tied to the deleted UID.
  const scrubQrSessions = db
    .collection(QR_SESSIONS_COLLECTION)
    .where("uid", "==", uid)
    .get()
    .then(async (qrSnap) => {
      if (qrSnap.empty) return;
      await Promise.all(qrSnap.docs.map((d) => d.ref.delete()));
    });
  cleanupTasks.push(scrubQrSessions);

  if (emailLower) {
    for (const purpose of ["register", "delete", "recover", "email_change"] as OtpPurpose[]) {
      cleanupTasks.push(
        db.collection(OTP_COLLECTION).doc(hashEmailKey(purpose, emailLower)).delete()
      );
    }
  }

  await Promise.all(cleanupTasks);

  // Delete Auth account BEFORE releasing username so transient Auth failures never free a live username.
  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    if (extractFirebaseErrorCode(err) !== "auth/user-not-found") {
      throw err;
    }
  }

  if (usernameLower) {
    const unameRef = db.collection("usernames").doc(usernameLower);
    await db.runTransaction(async (tx) => {
      const unameSnap = await tx.get(unameRef);
      if (unameSnap.exists && unameSnap.data()?.uid === uid) {
        tx.delete(unameRef);
      }
    });
  }

  // Delete pending marker only after all cleanup and Auth deletion succeed so retries never leave orphans.
  await pendingRef.delete();
}

async function isAccountPendingDeletion(uid: string): Promise<boolean> {
  const snap = await admin.firestore().collection(PENDING_DELETIONS_COLLECTION).doc(uid).get();
  return snap.exists;
}

async function getActivePendingDeletion(
  uid: string,
  triggerPurge = true
): Promise<
  | { state: "none" }
  | { state: "purged" }
  | { state: "purging" }
  | {
      state: "pending";
      data: {
        uid: string;
        email: string;
        username: string;
        usernameLower: string;
        purgeAt: number;
        requestedAt: number;
      };
    }
> {
  const db = admin.firestore();
  const pendingRef = db.collection(PENDING_DELETIONS_COLLECTION).doc(uid);
  const snap = await pendingRef.get();
  if (!snap.exists) return { state: "none" };

  const raw = snap.data() ?? {};
  const purgeAt = Number(raw.purgeAt ?? 0);
  const requestedAt = Number(raw.requestedAt ?? 0);
  const email = normalizeEmail(raw.email);
  const username = String(raw.username ?? "");
  const usernameLower = String(raw.usernameLower ?? "").toLowerCase();

  if (!purgeAt || Date.now() >= purgeAt) {
    if (!triggerPurge) {
      return { state: "purged" };
    }
    const claimResult = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(pendingRef);
      if (!fresh.exists) return "gone" as const;
      const d = fresh.data() ?? {};
      const leaseUntil = typeof d.purgeLeaseUntil === "number" ? d.purgeLeaseUntil : 0;
      if (leaseUntil > Date.now()) return "leased" as const;
      tx.update(pendingRef, { purgeLeaseUntil: Date.now() + PURGE_LEASE_MS });
      return "claimed" as const;
    });
    if (claimResult === "claimed") {
      try {
        await purgeAccountPermanently(uid, usernameLower, email);
      } catch (err) {
        await pendingRef.update({ purgeLeaseUntil: 0 }).catch(() => undefined);
        throw err;
      }
      return { state: "purged" };
    }
    return { state: claimResult === "gone" ? "purged" : "purging" };
  }

  return {
    state: "pending",
    data: {
      uid,
      email,
      username,
      usernameLower,
      purgeAt,
      requestedAt,
    },
  };
}

async function issueScopedOtp(opts: {
  purpose: OtpPurpose;
  email: string;
  username: string;
  uid?: string;
}): Promise<{ ok: true; expiresInSecs: number; resendAfterSecs: number } | { ok: false; status: number; error: string; retryAfterSecs?: number }> {
  const db = admin.firestore();
  const emailHash = hashEmailKey(opts.purpose, opts.email);
  const otpRef = db.collection(OTP_COLLECTION).doc(emailHash);
  const otp = generateOtp();
  const salt = crypto.randomBytes(16).toString("hex");
  const otpHash = hashSecret(salt, otp, `${opts.purpose}:${opts.email}`);

  const reserveResult = await db.runTransaction(async (tx) => {
    const existingOtpSnap = await tx.get(otpRef);
    const now = Date.now();
    if (existingOtpSnap.exists) {
      const resendAvailableAt = Number(existingOtpSnap.data()?.resendAvailableAt ?? 0);
      if (resendAvailableAt > now) {
        const retryAfterSecs = Math.max(1, Math.ceil((resendAvailableAt - now) / 1000));
        return {
          ok: false as const,
          status: 429,
          error: `Please wait ${retryAfterSecs}s before requesting another code.`,
          retryAfterSecs,
        };
      }
    }
    const expiresAt = now + OTP_TTL_MS;
    const resendAvailableAt = now + OTP_RESEND_COOLDOWN_MS;
    tx.set(otpRef, {
      purpose: opts.purpose,
      emailHash,
      uid: opts.uid || "",
      usernameLower: opts.username.toLowerCase(),
      salt,
      otpHash,
      expiresAt,
      expireAt: admin.firestore.Timestamp.fromMillis(expiresAt),
      resendAvailableAt,
      attempts: 0,
      verifyingUntil: 0,
      createdAt: now,
    });
    return { ok: true as const };
  });

  if (!reserveResult.ok) {
    return reserveResult;
  }

  const subject =
    opts.purpose === "delete"
      ? "Confirm your Nexus account deletion"
      : opts.purpose === "recover"
        ? "Recover your Nexus account"
        : opts.purpose === "email_change"
          ? "Verify your new Nexus email"
          : "Your Nexus verification code";

  const textBody =
    opts.purpose === "delete"
      ? `Your Nexus account deletion verification code for @${opts.username} (${opts.email}) is: ${otp}\n\nThis code expires in 10 minutes. Once confirmed, you have 7 days to recover your account before permanent deletion.\n\nIf you did not request this, do not share this code and reset your password immediately.`
      : opts.purpose === "recover"
        ? `Your Nexus account recovery code for @${opts.username} (${opts.email}) is: ${otp}\n\nThis code expires in 10 minutes and cancels your scheduled account deletion.`
        : opts.purpose === "email_change"
          ? `Your Nexus email change verification code for @${opts.username} (${opts.email}) is: ${otp}\n\nThis code expires in 10 minutes. If you did not request this change, ignore this email.`
          : `Your Nexus verification code for @${opts.username} (${opts.email}) is: ${otp}\n\nThis code expires in 10 minutes and can only be used once. Never share this code with anyone.`;

  try {
    await sendNexusMail({
      to: opts.email,
      subject,
      text: textBody,
      html: renderOtpEmailHtml(otp, opts.email, opts.username, opts.purpose),
    });
  } catch (mailErr) {
    // Only delete the OTP doc if it still holds the exact salt/hash we just wrote,
    // so a slow SMTP error can never wipe a newer concurrent OTP.
    await db
      .runTransaction(async (tx) => {
        const fresh = await tx.get(otpRef);
        if (fresh.exists && fresh.data()?.salt === salt && fresh.data()?.otpHash === otpHash) {
          tx.delete(otpRef);
        }
      })
      .catch(() => undefined);
    throw mailErr;
  }

  return {
    ok: true,
    expiresInSecs: Math.floor(OTP_TTL_MS / 1000),
    resendAfterSecs: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
  };
}

async function consumeScopedOtpCheck(opts: {
  purpose: OtpPurpose;
  email: string;
  otp: string;
  expectedUid?: string;
  checkUsernameFree?: string;
}): Promise<
  | { status: "ok"; otpRef: FirebaseFirestore.DocumentReference }
  | { status: "error"; http: number; error: string; code: string }
> {
  const db = admin.firestore();
  const otpRef = db.collection(OTP_COLLECTION).doc(hashEmailKey(opts.purpose, opts.email));
  const unameRef = opts.checkUsernameFree
    ? db.collection("usernames").doc(opts.checkUsernameFree.toLowerCase())
    : null;

  const result = await db.runTransaction<{
    status: "ok" | "error";
    http?: number;
    error?: string;
    code?: string;
  }>(async (tx) => {
    const reads: Promise<FirebaseFirestore.DocumentSnapshot>[] = [tx.get(otpRef)];
    if (unameRef) reads.push(tx.get(unameRef));
    const [otpSnap, unameSnap] = await Promise.all(reads);

    if (!otpSnap.exists) {
      return {
        status: "error",
        http: 400,
        error: "No active verification code found. Request a new code.",
        code: "otp-missing",
      };
    }

    const data = otpSnap.data() ?? {};
    const now = Date.now();
    const storedPurpose = String(data.purpose ?? "register");
    const storedUid = String(data.uid ?? "");
    const expiresAt = Number(data.expiresAt ?? 0);
    const attempts = Number(data.attempts ?? 0);
    const verifyingUntil = Number(data.verifyingUntil ?? 0);
    const salt = String(data.salt ?? "");
    const storedHash = String(data.otpHash ?? "");

    if (storedPurpose !== opts.purpose) {
      return {
        status: "error",
        http: 400,
        error: "Verification code does not match this action. Request a new code.",
        code: "otp-missing",
      };
    }

    if (opts.expectedUid && storedUid !== opts.expectedUid) {
      return {
        status: "error",
        http: 403,
        error: "Verification code belongs to a different account.",
        code: "otp-missing",
      };
    }

    if (!expiresAt || now > expiresAt) {
      tx.delete(otpRef);
      return {
        status: "error",
        http: 400,
        error: "This verification code has expired. Request a new code.",
        code: "otp-expired",
      };
    }

    if (attempts >= OTP_MAX_ATTEMPTS) {
      tx.delete(otpRef);
      return {
        status: "error",
        http: 429,
        error: "Too many incorrect attempts. Request a new verification code.",
        code: "otp-exhausted",
      };
    }

    if (verifyingUntil > now) {
      return {
        status: "error",
        http: 409,
        error: "Verification is already in progress. Please wait a moment.",
        code: "otp-busy",
      };
    }

    const candidateHash = hashSecret(salt, opts.otp, `${opts.purpose}:${opts.email}`);
    const matched = safeEqualHex(storedHash, candidateHash);

    if (!matched) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        tx.delete(otpRef);
        return {
          status: "error",
          http: 429,
          error: "Too many incorrect attempts. Request a new verification code.",
          code: "otp-exhausted",
        };
      }
      tx.update(otpRef, { attempts: nextAttempts });
      const left = OTP_MAX_ATTEMPTS - nextAttempts;
      return {
        status: "error",
        http: 400,
        error: `Invalid verification code. ${left} attempt${left === 1 ? "" : "s"} remaining.`,
        code: "otp-invalid",
      };
    }

    const storedUsernameLower = String(data.usernameLower ?? "").trim().toLowerCase();
    if (
      opts.purpose === "register" &&
      opts.checkUsernameFree &&
      storedUsernameLower &&
      storedUsernameLower !== opts.checkUsernameFree.toLowerCase()
    ) {
      return {
        status: "error",
        http: 400,
        error: "Verification code was issued for a different username. Request a new code.",
        code: "otp-invalid",
      };
    }

    if (unameSnap?.exists) {
      return {
        status: "error",
        http: 409,
        error: `Username @${opts.checkUsernameFree} was just taken. Go back and pick another username.`,
        code: "username-taken",
      };
    }

    tx.update(otpRef, { verifyingUntil: now + OTP_LOCK_MS });
    return { status: "ok" };
  });

  if (result.status === "error") {
    return {
      status: "error",
      http: result.http ?? 400,
      error: result.error ?? "Verification failed.",
      code: result.code ?? "otp-invalid",
    };
  }

  return { status: "ok", otpRef };
}

initFirebaseAdmin();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_CORS_ORIGINS.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  })
);
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "16kb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "nexus-auth-server" });
});

/* ================= Email-Only Registration OTP ================= */

app.post("/api/auth/email-otp/send", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("otp-send", clientIp, OTP_SEND_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many verification requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";

  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (!USERNAME_REGEX.test(username)) {
    res.status(400).json({
      error: "Username must be 3–20 characters using letters, numbers, or underscores.",
    });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "otp-send-email",
      hashEmailKey("register", email),
      OTP_SEND_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({
      error: "Too many verification requests for this email. Please wait 15 minutes and try again.",
    });
    return;
  }

  const usernameLower = username.toLowerCase();
  const db = admin.firestore();

  try {
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      const pendingState = await getActivePendingDeletion(existingUser.uid);
      if (pendingState.state === "pending" || pendingState.state === "purging") {
        res.status(409).json({
          error:
            pendingState.state === "purging"
              ? "This email's previous account is currently finishing deletion. Please try again shortly."
              : "This email belongs to an account scheduled for deletion (7-day recovery window). Log in to recover it instead.",
          code: pendingState.state === "purging" ? "account-purging" : "account-pending-deletion",
        });
        return;
      }
      if (pendingState.state === "none") {
        const { error, providers } = buildEmailExistsMessage(existingUser);
        res.status(409).json({
          error,
          code: "auth/email-already-in-use",
          providers,
        });
        return;
      }
    } catch (lookupErr) {
      if (extractFirebaseErrorCode(lookupErr) !== "auth/user-not-found") {
        throw lookupErr;
      }
    }

    const unameSnap = await db.collection("usernames").doc(usernameLower).get();
    if (unameSnap.exists) {
      const ownerUid = String(unameSnap.data()?.uid ?? "");
      const ownerPending = ownerUid ? await getActivePendingDeletion(ownerUid) : { state: "none" as const };
      if (ownerPending.state !== "purged") {
        res.status(409).json({
          error:
            ownerPending.state === "purging"
              ? `Username @${username} is currently being released. Please try again shortly.`
              : ownerPending.state === "pending"
                ? `Username @${username} is temporarily reserved during a 7-day deletion window.`
                : `Username @${username} is already taken.`,
          code: ownerPending.state === "purging" ? "account-purging" : "username-taken",
        });
        return;
      }
    }

    const dispatch = await issueScopedOtp({
      purpose: "register",
      email,
      username,
    });
    if (!dispatch.ok) {
      res.status(dispatch.status).json({
        error: dispatch.error,
        retryAfterSecs: dispatch.retryAfterSecs,
      });
      return;
    }

    res.json({
      ok: true,
      email,
      expiresInSecs: dispatch.expiresInSecs,
      resendAfterSecs: dispatch.resendAfterSecs,
      message: `Verification code sent to ${email}.`,
    });
  } catch (err) {
    logServerError("email-otp/send", err);
    res.status(500).json({ error: "Failed to send verification code. Please try again." });
  }
});

app.post("/api/auth/email-otp/verify", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("otp-verify", clientIp, OTP_VERIFY_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many verification attempts. Please wait 15 minutes and try again.",
    });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const otp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\s+/g, "") : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "otp-verify-email",
      hashEmailKey("register", email),
      OTP_VERIFY_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({
      error: "Too many verification attempts for this email. Please wait 15 minutes and try again.",
    });
    return;
  }
  if (!USERNAME_REGEX.test(username)) {
    res.status(400).json({
      error: "Username must be 3–20 characters using letters, numbers, or underscores.",
    });
    return;
  }
  if (!OTP_REGEX.test(otp)) {
    res.status(400).json({ error: "Enter the 6-digit verification code from your email." });
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    res.status(400).json({
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    });
    return;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    res.status(400).json({
      error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`,
    });
    return;
  }

  const usernameLower = username.toLowerCase();
  const db = admin.firestore();
  const unameRef = db.collection("usernames").doc(usernameLower);

  let createdUid: string | null = null;
  let lockRef: FirebaseFirestore.DocumentReference | null = null;

  try {
    const check = await consumeScopedOtpCheck({
      purpose: "register",
      email,
      otp,
      checkUsernameFree: username,
    });
    if (check.status === "error") {
      res.status(check.http).json({ error: check.error, code: check.code });
      return;
    }
    lockRef = check.otpRef;

    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      const pendingState = await getActivePendingDeletion(existingUser.uid);
      if (pendingState.state !== "purged") {
        if (pendingState.state === "purging") {
          await lockRef.update({ verifyingUntil: 0 }).catch(() => undefined);
          lockRef = null;
          res.status(409).json({
            error: "This email's previous account is currently finishing deletion. Please try again shortly.",
            code: "account-purging",
          });
          return;
        }
        await lockRef.delete().catch(() => undefined);
        lockRef = null;
        if (pendingState.state === "pending") {
          res.status(409).json({
            error: "This email belongs to an account scheduled for deletion. Log in to recover it instead.",
            code: "account-pending-deletion",
          });
          return;
        }
        const { error, providers } = buildEmailExistsMessage(existingUser);
        res.status(409).json({
          error,
          code: "auth/email-already-in-use",
          providers,
        });
        return;
      }
    } catch (lookupErr) {
      if (extractFirebaseErrorCode(lookupErr) !== "auth/user-not-found") {
        throw lookupErr;
      }
    }

    const userRecord = await admin.auth().createUser({
      email,
      emailVerified: true,
      password,
      displayName: username,
    });
    createdUid = userRecord.uid;

    const userRef = db.collection("users").doc(userRecord.uid);
    const pubProfileRef = db.collection(PUBLIC_PROFILES_COLLECTION).doc(userRecord.uid);
    const serverNow = admin.firestore.FieldValue.serverTimestamp();
    const otpRefToDelete = check.otpRef;

    await db.runTransaction(async (tx) => {
      const freshUnameSnap = await tx.get(unameRef);
      if (freshUnameSnap.exists) {
        const conflictErr = new Error(
          `Username @${username} was just taken. Go back and pick another username.`
        );
        (conflictErr as { code?: string }).code = "username-taken";
        throw conflictErr;
      }

      tx.set(unameRef, {
        uid: userRecord.uid,
        createdAt: serverNow,
      });

      tx.set(userRef, {
        uid: userRecord.uid,
        email,
        username,
        usernameLower,
        providers: ["password"],
        setupComplete: true,
        createdAt: serverNow,
        updatedAt: serverNow,
      });

      tx.set(pubProfileRef, {
        uid: userRecord.uid,
        username,
        usernameLower,
        updatedAt: serverNow,
      });

      tx.delete(otpRefToDelete);
    });

    lockRef = null;
    createdUid = null;

    res.status(201).json({
      ok: true,
      profile: {
        uid: userRecord.uid,
        email,
        username,
        usernameLower,
        providers: ["password"],
        setupComplete: true,
      },
      message: `Account @${username} verified and created.`,
    });
  } catch (err) {
    if (createdUid) {
      await admin.auth().deleteUser(createdUid).catch(() => undefined);
    }
    if (lockRef) {
      await lockRef.update({ verifyingUntil: 0 }).catch(() => undefined);
    }

    const code = extractFirebaseErrorCode(err);
    if (code === "username-taken") {
      res.status(409).json({
        error: err instanceof Error ? err.message : `Username @${username} is already taken.`,
        code: "username-taken",
      });
      return;
    }
    if (code === "auth/email-already-exists") {
      res.status(409).json({
        error: "An account with this email already exists. Log in instead.",
        code: "auth/email-already-in-use",
      });
      return;
    }
    if (code === "auth/invalid-password") {
      res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
      return;
    }
    if (code === "auth/invalid-email") {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }

    logServerError("email-otp/verify", err);
    res.status(500).json({ error: "Failed to verify email and create account. Please try again." });
  }
});

/* ================= Privacy-Safe Exact Username Lookup ================= */

app.get("/api/users/lookup", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("users-lookup-ip", clientIp, LOOKUP_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many lookup requests. Please slow down." });
    return;
  }

  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  if (await checkDistributedRateLimit("users-lookup-uid", decoded.uid, LOOKUP_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many lookup requests. Please slow down." });
    return;
  }

  const rawQuery = typeof req.query.username === "string" ? req.query.username.trim() : "";
  const normalized = rawQuery.replace(/^@/, "").toLowerCase();
  if (!USERNAME_REGEX.test(normalized)) {
    res.status(400).json({
      error: "Username must be 3–20 characters using letters, numbers, or underscores.",
    });
    return;
  }

  const db = admin.firestore();
  try {
    const callerPendingSnap = await db
      .collection(PENDING_DELETIONS_COLLECTION)
      .doc(decoded.uid)
      .get();
    if (callerPendingSnap.exists) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const unameSnap = await db.collection("usernames").doc(normalized).get();
    if (!unameSnap.exists) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    const targetUid = String(unameSnap.data()?.uid ?? "").trim();
    if (!UID_REGEX.test(targetUid)) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    const [pubSnap, pendingState] = await Promise.all([
      db.collection(PUBLIC_PROFILES_COLLECTION).doc(targetUid).get(),
      getActivePendingDeletion(targetUid, false),
    ]);

    if (pendingState.state !== "none") {
      res.status(404).json({ error: "User not found." });
      return;
    }

    if (pubSnap.exists) {
      const pubData = pubSnap.data() ?? {};
      if (pubData.deleted === true) {
        res.status(404).json({ error: "User not found." });
        return;
      }
      const rawAvatar = pubData.avatarDataUrl;
      const avatarDataUrl =
        typeof rawAvatar === "string" &&
        rawAvatar.length >= 32 &&
        rawAvatar.length <= 80_000 &&
        /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(rawAvatar)
          ? rawAvatar
          : null;
      res.json({
        ok: true,
        user: {
          uid: targetUid,
          username: String(pubData.username || normalized),
          usernameLower: String(pubData.usernameLower || normalized).toLowerCase(),
          identityPubKey: sanitizeIdentityPubKey(pubData.identityPubKey),
          avatarDataUrl,
          allowNonFriendMessages: pubData.allowNonFriendMessages === true,
        },
      });
      return;
    }

    // Legacy backfill path: read ONLY username from users/{uid} (NEVER expose email or providers)
    const userSnap = await db.collection("users").doc(targetUid).get();
    if (!userSnap.exists) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    const username = String(userSnap.data()?.username || normalized);
    const usernameLower = String(userSnap.data()?.usernameLower || normalized).toLowerCase();

    await db
      .collection(PUBLIC_PROFILES_COLLECTION)
      .doc(targetUid)
      .set(
        {
          uid: targetUid,
          username,
          usernameLower,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => undefined);

    res.json({
      ok: true,
      user: {
        uid: targetUid,
        username,
        usernameLower,
        identityPubKey: null,
        avatarDataUrl: null,
      },
    });
  } catch (err) {
    logServerError("users/lookup", err);
    res.status(500).json({ error: "Could not look up user right now." });
  }
});

/* ================= Closed-App FCM Push Notifications ================= */

const ALLOWED_PUSH_CATEGORIES = new Set([
  "message",
  "friend_request_received",
  "friend_request_accepted",
  "friend_request_declined",
]);

let warnedMissingDeliveryAckSecret = false;

function getDeliveryAckKey(): Buffer {
  const explicit = process.env.DELIVERY_ACK_SECRET?.trim();
  if (explicit && explicit.length >= 16) {
    return crypto.createHash("sha256").update(`nexus-ack-v1:${explicit}`).digest();
  }
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (serviceAccount) {
    if (!warnedMissingDeliveryAckSecret && process.env.NODE_ENV === "production") {
      warnedMissingDeliveryAckSecret = true;
      console.warn(
        "[nexus-server] DELIVERY_ACK_SECRET is unset; deriving delivery ack key from FIREBASE_SERVICE_ACCOUNT_JSON."
      );
    }
    return crypto
      .createHmac("sha256", serviceAccount)
      .update("nexus-ack-v1:derived-from-service-account")
      .digest();
  }
  throw new Error("DELIVERY_ACK_SECRET is not configured.");
}

function signDeliveryAckToken(
  recipientUid: string,
  conversationId: string,
  messageId: string,
  sentAtMs: number
): string {
  const payload = `${recipientUid}:${conversationId}:${messageId}:${sentAtMs}`;
  return crypto.createHmac("sha256", getDeliveryAckKey()).update(payload).digest("hex");
}

app.post("/api/push/ack-delivered", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("ack-ip", clientIp, PUSH_RATE_MAX_REQUESTS * 2, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many ack requests." });
    return;
  }

  const recipientUid = typeof req.body?.recipientUid === "string" ? req.body.recipientUid.trim() : "";
  const conversationId =
    typeof req.body?.conversationId === "string" ? req.body.conversationId.trim() : "";
  const messageId =
    typeof req.body?.messageId === "string" ? req.body.messageId.trim().slice(0, 128) : "";
  const rawSentAtMs = Number(req.body?.sentAtMs);
  const sentAtMs = Number.isFinite(rawSentAtMs) ? Math.floor(rawSentAtMs) : 0;
  const token = typeof req.body?.token === "string" ? req.body.token.trim().toLowerCase() : "";

  if (
    !UID_REGEX.test(recipientUid) ||
    !isSafeFirestoreDocId(conversationId, 1, 260) ||
    !isSafeFirestoreDocId(messageId, 1, 128) ||
    sentAtMs < 1_600_000_000_000 ||
    sentAtMs > Date.now() + 5 * 60_000 ||
    !/^[0-9a-f]{64}$/.test(token)
  ) {
    res.status(400).json({ error: "Invalid delivery ack payload." });
    return;
  }

  try {
    const expected = signDeliveryAckToken(recipientUid, conversationId, messageId, sentAtMs);
    if (!safeEqualHex(token, expected)) {
      res.status(403).json({ error: "Invalid delivery ack token." });
      return;
    }

    const db = admin.firestore();
    const convRef = db.collection(CONVERSATIONS_COLLECTION).doc(conversationId);
    const msgRef = convRef.collection("messages").doc(messageId);
    const txOutcome = await db.runTransaction(async (tx) => {
      const [convSnap, msgSnap, pendingDelSnap] = await Promise.all([
        tx.get(convRef),
        tx.get(msgRef),
        tx.get(db.collection(PENDING_DELETIONS_COLLECTION).doc(recipientUid)),
      ]);
      if (pendingDelSnap.exists) {
        return { status: 200, body: { ok: true, skipped: "pending_deletion" } };
      }
      if (!convSnap.exists) {
        return { status: 404, body: { error: "Conversation not found." } };
      }
      if (!msgSnap.exists) {
        return { status: 200, body: { ok: true, skipped: "deleted" } };
      }
      const convData = convSnap.data() ?? {};
      const participants = Array.isArray(convData.participants)
        ? convData.participants.map(String)
        : [];
      if (!participants.includes(recipientUid)) {
        return { status: 403, body: { error: "Forbidden." } };
      }
      if (convData.status !== "pending" && convData.status !== "accepted") {
        return { status: 200, body: { ok: true, skipped: convData.status } };
      }
      const deliveredMap =
        convData.lastDeliveredAt && typeof convData.lastDeliveredAt === "object"
          ? (convData.lastDeliveredAt as Record<string, unknown>)
          : {};
      const prevDelivered =
        typeof deliveredMap[recipientUid] === "number" && Number.isFinite(deliveredMap[recipientUid])
          ? Math.floor(deliveredMap[recipientUid] as number)
          : 0;
      if (sentAtMs <= prevDelivered) {
        return { status: 200, body: { ok: true, skipped: "already_delivered" } };
      }
      tx.update(convRef, {
        [`lastDeliveredAt.${recipientUid}`]: sentAtMs,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { status: 200, body: { ok: true, deliveredAt: sentAtMs } };
    });
    res.status(txOutcome.status).json(txOutcome.body);
  } catch (err) {
    logServerError("push/ack-delivered", err);
    res.status(500).json({ error: "Could not record delivery ack." });
  }
});

app.post("/api/push/notify", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("push-ip", clientIp, PUSH_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many notification requests." });
    return;
  }

  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  if (await checkDistributedRateLimit("push-uid", decoded.uid, PUSH_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many notification requests." });
    return;
  }

  const recipientUid = typeof req.body?.recipientUid === "string" ? req.body.recipientUid.trim() : "";
  const category = typeof req.body?.category === "string" ? req.body.category.trim().toLowerCase() : "";
  const conversationId =
    typeof req.body?.conversationId === "string" ? req.body.conversationId.trim() : "";
  const messageId =
    typeof req.body?.messageId === "string" ? req.body.messageId.trim().slice(0, 128) : "";
  const rawSentAtMs = Number(req.body?.sentAtMs);
  const nowMs = Date.now();
  let sentAtMs =
    Number.isFinite(rawSentAtMs) && rawSentAtMs > 1_600_000_000_000
      ? Math.min(Math.floor(rawSentAtMs), nowMs)
      : nowMs;

  if (!UID_REGEX.test(recipientUid) || recipientUid === decoded.uid) {
    res.status(400).json({ error: "Invalid recipient." });
    return;
  }
  if (!ALLOWED_PUSH_CATEGORIES.has(category)) {
    res.status(400).json({ error: "Unsupported notification category." });
    return;
  }
  if (!isSafeFirestoreDocId(conversationId, 1, 260)) {
    res.status(400).json({ error: "Invalid conversation ID." });
    return;
  }
  if (category === "message") {
    if (!isSafeFirestoreDocId(messageId, 1, 128)) {
      res.status(400).json({ error: "Invalid message ID." });
      return;
    }
  } else if (messageId && !isSafeFirestoreDocId(messageId, 1, 128)) {
    res.status(400).json({ error: "Invalid message ID." });
    return;
  }

  const db = admin.firestore();
  try {
    const convSnap = await db.collection(CONVERSATIONS_COLLECTION).doc(conversationId).get();
    if (!convSnap.exists) {
      res.status(404).json({ error: "Conversation not found." });
      return;
    }
    const convData = convSnap.data() ?? {};
    const participants = Array.isArray(convData.participants)
      ? convData.participants.map(String)
      : [];
    if (!participants.includes(decoded.uid) || !participants.includes(recipientUid)) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    if (convData.status === "blocked") {
      res.json({ ok: true, sent: 0, skipped: "blocked" });
      return;
    }
    if (
      convData.status === "declined" &&
      (category === "message" || category === "friend_request_received")
    ) {
      res.json({ ok: true, sent: 0, skipped: "declined" });
      return;
    }
    if (
      category === "friend_request_received" &&
      (convData.status !== "pending" ||
        convData.initiatorUid !== decoded.uid ||
        convData.recipientUid !== recipientUid)
    ) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    if (
      category === "friend_request_accepted" &&
      (convData.status !== "accepted" ||
        convData.recipientUid !== decoded.uid ||
        convData.initiatorUid !== recipientUid)
    ) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    if (category === "friend_request_declined") {
      if (
        convData.status !== "declined" ||
        convData.recipientUid !== decoded.uid ||
        convData.initiatorUid !== recipientUid
      ) {
        res.status(403).json({ error: "Forbidden." });
        return;
      }
      // Align with client silent handling (skipOsAlert: true).
      res.json({ ok: true, sent: 0, skipped: "silent" });
      return;
    }

    if (category === "message") {
      const msgSnap = await db
        .collection(CONVERSATIONS_COLLECTION)
        .doc(conversationId)
        .collection("messages")
        .doc(messageId)
        .get();
      if (!msgSnap.exists) {
        res.status(404).json({ error: "Message not found." });
        return;
      }
      if (msgSnap.data()?.authorUid !== decoded.uid) {
        res.status(403).json({ error: "Forbidden." });
        return;
      }
      const msgCreatedAt = msgSnap.data()?.createdAt;
      if (msgCreatedAt && typeof msgCreatedAt.toMillis === "function") {
        const serverMs = Math.floor(msgCreatedAt.toMillis());
        if (serverMs > 1_600_000_000_000) {
          if (nowMs - serverMs > MAX_PUSH_AGE_MS) {
            res.json({ ok: true, sent: 0, skipped: "stale_message" });
            return;
          }
          sentAtMs = Math.min(serverMs, nowMs);
        }
      }
    }

    const [senderPubSnap, senderPendingSnap, recipientPubSnap, pendingDelSnap, prefsSnap, devicesSnap] =
      await Promise.all([
        db.collection(PUBLIC_PROFILES_COLLECTION).doc(decoded.uid).get(),
        db.collection(PENDING_DELETIONS_COLLECTION).doc(decoded.uid).get(),
        category === "message" && convData.status === "pending"
          ? db.collection(PUBLIC_PROFILES_COLLECTION).doc(recipientUid).get()
          : Promise.resolve(null),
        db.collection(PENDING_DELETIONS_COLLECTION).doc(recipientUid).get(),
        db.collection("users").doc(recipientUid).collection("dm_prefs").doc(conversationId).get(),
        db.collection("users").doc(recipientUid).collection("devices").get(),
      ]);

    if (senderPendingSnap.exists) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    if (pendingDelSnap.exists) {
      res.json({ ok: true, sent: 0, skipped: "pending_deletion" });
      return;
    }
    if (
      category === "message" &&
      convData.status === "pending" &&
      recipientPubSnap?.data()?.allowNonFriendMessages !== true
    ) {
      res.json({ ok: true, sent: 0, skipped: "non_friend_disabled" });
      return;
    }

    const mutedUntilMs = Number(prefsSnap.data()?.mutedUntilMs ?? 0);
    const isMutedNow =
      prefsSnap.exists &&
      Boolean(prefsSnap.data()?.muted) &&
      (!Number.isFinite(mutedUntilMs) || mutedUntilMs <= 0 || Date.now() < mutedUntilMs);
    if (category === "message" && isMutedNow) {
      res.json({ ok: true, sent: 0, skipped: "muted" });
      return;
    }

    if (devicesSnap.empty) {
      res.json({ ok: true, sent: 0 });
      return;
    }

    const tokenToRefs = new Map<string, admin.firestore.DocumentReference[]>();
    for (const d of devicesSnap.docs) {
      const token = typeof d.data()?.token === "string" ? d.data().token.trim() : "";
      if (token.length >= 20 && token.length <= 4096) {
        const refs = tokenToRefs.get(token);
        if (refs) refs.push(d.ref);
        else tokenToRefs.set(token, [d.ref]);
      }
    }
    const tokens = Array.from(tokenToRefs.keys());
    if (tokens.length === 0) {
      res.json({ ok: true, sent: 0 });
      return;
    }

    const rawUsername = String(senderPubSnap.data()?.username || "nexus_user")
      .replace(/[^a-zA-Z0-9_]/g, "")
      .slice(0, 20);
    const senderName = rawUsername || "nexus_user";

    // Zero-knowledge privacy: NEVER send plaintext message bodies through FCM!
    let title = `@${senderName}`;
    let body = "New encrypted message";
    let target = conversationId;

    if (category === "friend_request_received") {
      title = "Friend Request";
      body = `@${senderName} sent you a friend request`;
      target = "friends:requests";
    } else if (category === "friend_request_accepted") {
      title = "Request Accepted";
      body = `@${senderName} accepted your friend request`;
      target = conversationId;
    } else if (category === "friend_request_declined") {
      title = "Request Declined";
      body = `@${senderName} declined your friend request`;
      target = "friends:pending";
    }

    const dataPayload: Record<string, string> = {
      category,
      title,
      body,
      target,
      conversationId,
      messageId,
      sentAtMs: String(sentAtMs),
      senderName,
    };

    if (category === "message" && messageId) {
      dataPayload.recipientUid = recipientUid;
      dataPayload.deliveryAckToken = signDeliveryAckToken(
        recipientUid,
        conversationId,
        messageId,
        sentAtMs
      );
      // Forward the already-encrypted E2EE preview envelope ONLY (zero plaintext on server/FCM!)
      // so the Android client can decrypt the real preview locally with its hardware Keystore key.
      const prevEnv = convData.lastMessagePreview as Record<string, unknown> | null | undefined;
      if (
        convData.lastMessageId === messageId &&
        prevEnv &&
        prevEnv.v === 1 &&
        prevEnv.alg === "AES-GCM-256" &&
        typeof prevEnv.iv === "string" &&
        prevEnv.iv.length === 16 &&
        typeof prevEnv.ct === "string" &&
        prevEnv.ct.length >= 16 &&
        prevEnv.ct.length <= 2048
      ) {
        dataPayload.encIv = prevEnv.iv;
        dataPayload.encCt = prevEnv.ct;
      }
    }

    let successCount = 0;
    let failureCount = 0;
    const pruneOps: Array<Promise<unknown>> = [];

    for (let i = 0; i < tokens.length; i += 500) {
      const batchTokens = tokens.slice(i, i + 500);
      const response = await admin.messaging().sendEachForMulticast({
        tokens: batchTokens,
        data: dataPayload,
        android: {
          priority: "high",
          ttl: 7 * 24 * 60 * 60 * 1000,
        },
      });
      successCount += response.successCount;
      failureCount += response.failureCount;
      const nonTokenErrors = new Map<string, number>();
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          const code = resp.error?.code || "unknown";
          if (
            code === "messaging/registration-token-not-registered" ||
            code === "messaging/invalid-registration-token"
          ) {
            const deadToken = batchTokens[idx];
            const deadRefs = tokenToRefs.get(deadToken) ?? [];
            for (const deadRef of deadRefs) {
              pruneOps.push(
                db
                  .runTransaction(async (tx) => {
                    const fresh = await tx.get(deadRef);
                    if (fresh.exists && String(fresh.data()?.token ?? "").trim() === deadToken) {
                      tx.delete(deadRef);
                    }
                  })
                  .catch(() => undefined)
              );
            }
          } else {
            nonTokenErrors.set(code, (nonTokenErrors.get(code) ?? 0) + 1);
          }
        }
      });
      if (nonTokenErrors.size > 0) {
        console.warn("[nexus-server] push/notify partial failures:", Object.fromEntries(nonTokenErrors));
      }
    }
    if (pruneOps.length > 0) {
      await Promise.allSettled(pruneOps);
    }

    res.json({ ok: true, sent: successCount, failed: failureCount });
  } catch (err) {
    logServerError("push/notify", err);
    res.status(500).json({ error: "Could not dispatch push notification." });
  }
});

/* ================= Closed-App Group DM Push Notifications (Metadata Only) ================= */

app.post("/api/push/notify-group", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("push-grp-ip", clientIp, PUSH_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many notification requests." });
    return;
  }

  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("push-grp-uid", decoded.uid, PUSH_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many notification requests." });
    return;
  }

  const groupId = typeof req.body?.groupId === "string" ? req.body.groupId.trim() : "";
  const messageId =
    typeof req.body?.messageId === "string" ? req.body.messageId.trim().slice(0, 128) : "";
  const rawSentAtMs = Number(req.body?.sentAtMs);
  const nowMs = Date.now();
  let sentAtMs =
    Number.isFinite(rawSentAtMs) && rawSentAtMs > 1_600_000_000_000
      ? Math.min(Math.floor(rawSentAtMs), nowMs)
      : nowMs;

  if (!isSafeFirestoreDocId(groupId, 4, 64)) {
    res.status(400).json({ error: "Invalid groupId." });
    return;
  }
  if (!isSafeFirestoreDocId(messageId, 1, 128)) {
    res.status(400).json({ error: "Invalid message ID." });
    return;
  }

  try {
    const db = admin.firestore();
    const [groupSnap, msgSnap] = await Promise.all([
      db.collection("groups").doc(groupId).get(),
      db.collection("groups").doc(groupId).collection("messages").doc(messageId).get(),
    ]);
    if (!groupSnap.exists) {
      res.status(404).json({ error: "Group not found." });
      return;
    }
    const groupData = groupSnap.data() ?? {};
    const memberUids = Array.isArray(groupData.memberUids)
      ? groupData.memberUids.map(String).filter((u) => UID_REGEX.test(u))
      : [];
    if (!memberUids.includes(decoded.uid)) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    if (!msgSnap.exists) {
      res.status(404).json({ error: "Message not found." });
      return;
    }
    if (msgSnap.data()?.authorUid !== decoded.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const grpMsgCreatedAt = msgSnap.data()?.createdAt;
    if (grpMsgCreatedAt && typeof grpMsgCreatedAt.toMillis === "function") {
      const serverMs = Math.floor(grpMsgCreatedAt.toMillis());
      if (serverMs > 1_600_000_000_000) {
        if (nowMs - serverMs > MAX_PUSH_AGE_MS) {
          res.json({ ok: true, sent: 0, skipped: "stale_message" });
          return;
        }
        sentAtMs = Math.min(serverMs, nowMs);
      }
    }

    const recipients = memberUids.filter((u) => u !== decoded.uid);
    if (recipients.length === 0) {
      res.json({ ok: true, sent: 0 });
      return;
    }

    const [senderPubSnap, senderPendingSnap] = await Promise.all([
      db.collection(PUBLIC_PROFILES_COLLECTION).doc(decoded.uid).get(),
      db.collection(PENDING_DELETIONS_COLLECTION).doc(decoded.uid).get(),
    ]);
    if (senderPendingSnap.exists) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const senderName =
      String(senderPubSnap.data()?.username || "nexus_user")
        .replace(/[^a-zA-Z0-9_]/g, "")
        .slice(0, 20) || "nexus_user";
    const groupName =
      String(groupData.name || "Group")
        .replace(/[\r\n\u0000-\u001f\u007f]/g, " ")
        .trim()
        .slice(0, 48) || "Group";

    const tokenToRefs = new Map<string, admin.firestore.DocumentReference[]>();
    const now = Date.now();

    const perRecipientTokens = await Promise.all(
      recipients.map(async (uid) => {
        const [pendingDelSnap, prefSnap, devicesSnap] = await Promise.all([
          db.collection(PENDING_DELETIONS_COLLECTION).doc(uid).get(),
          db.collection("users").doc(uid).collection("group_prefs").doc(groupId).get(),
          db.collection("users").doc(uid).collection("devices").get(),
        ]);
        if (pendingDelSnap.exists) return [];
        const mutedUntilMs = Number(prefSnap.data()?.mutedUntilMs ?? 0);
        const isMutedNow =
          prefSnap.exists &&
          Boolean(prefSnap.data()?.muted) &&
          (!Number.isFinite(mutedUntilMs) || mutedUntilMs <= 0 || now < mutedUntilMs);
        if (isMutedNow || devicesSnap.empty) return [];
        const entries: Array<{ token: string; ref: admin.firestore.DocumentReference }> = [];
        for (const d of devicesSnap.docs) {
          const token = typeof d.data()?.token === "string" ? d.data().token.trim() : "";
          if (token.length >= 20 && token.length <= 4096) {
            entries.push({ token, ref: d.ref });
          }
        }
        return entries;
      })
    );

    // Deterministic order across recipients; retain all refs per token so dead tokens prune every stale doc.
    for (const entries of perRecipientTokens) {
      for (const { token, ref } of entries) {
        const existing = tokenToRefs.get(token);
        if (existing) {
          existing.push(ref);
        } else {
          tokenToRefs.set(token, [ref]);
        }
      }
    }
    const tokens = Array.from(tokenToRefs.keys());

    if (tokens.length === 0) {
      res.json({ ok: true, sent: 0 });
      return;
    }

    // Zero-knowledge metadata-only payload (never sends group keys or plaintext to FCM).
    const dataPayload: Record<string, string> = {
      category: "group_message",
      title: groupName,
      body: "New encrypted message",
      target: groupId,
      conversationId: groupId,
      messageId,
      sentAtMs: String(sentAtMs),
      senderName,
    };

    let successCount = 0;
    let failureCount = 0;
    const pruneOps: Array<Promise<unknown>> = [];

    for (let i = 0; i < tokens.length; i += 500) {
      const batchTokens = tokens.slice(i, i + 500);
      const response = await admin.messaging().sendEachForMulticast({
        tokens: batchTokens,
        data: dataPayload,
        android: {
          priority: "high",
          ttl: 7 * 24 * 60 * 60 * 1000,
        },
      });
      successCount += response.successCount;
      failureCount += response.failureCount;
      const nonTokenErrors = new Map<string, number>();
      response.responses.forEach((resp, idx) => {
        if (!resp.success) {
          const code = resp.error?.code || "unknown";
          if (
            code === "messaging/registration-token-not-registered" ||
            code === "messaging/invalid-registration-token"
          ) {
            const deadToken = batchTokens[idx];
            const deadRefs = tokenToRefs.get(deadToken) ?? [];
            for (const deadRef of deadRefs) {
              pruneOps.push(
                db
                  .runTransaction(async (tx) => {
                    const fresh = await tx.get(deadRef);
                    if (fresh.exists && String(fresh.data()?.token ?? "").trim() === deadToken) {
                      tx.delete(deadRef);
                    }
                  })
                  .catch(() => undefined)
              );
            }
          } else {
            nonTokenErrors.set(code, (nonTokenErrors.get(code) ?? 0) + 1);
          }
        }
      });
      if (nonTokenErrors.size > 0) {
        console.warn("[nexus-server] push/notify-group partial failures:", Object.fromEntries(nonTokenErrors));
      }
    }

    if (pruneOps.length > 0) {
      await Promise.allSettled(pruneOps);
    }

    res.json({ ok: true, sent: successCount, failed: failureCount });
  } catch (err) {
    logServerError("push/notify-group", err);
    res.status(500).json({ error: "Could not dispatch group notification." });
  }
});

/* ================= Account Status & 7-Day Soft Deletion ================= */

async function handleAccountStatus(req: express.Request, res: express.Response): Promise<void> {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("acct-status", clientIp, STATUS_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many status requests." });
    return;
  }

  // Cryptographic JWT verification without redundant remote Auth RPC;
  // Firestore pending_deletions/{uid} is read directly right below for immediate deletion status.
  const decoded = await verifyBearerIdToken(req, false);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  try {
    const state = await getActivePendingDeletion(decoded.uid);
    if (state.state === "none") {
      res.json({ ok: true, status: "active" });
      return;
    }
    if (state.state === "purging") {
      res.status(409).json({
        ok: false,
        status: "purging",
        code: "account-purging",
        error: "Account deletion is currently completing.",
      });
      return;
    }
    if (state.state === "purged") {
      res.json({ ok: true, status: "purged" });
      return;
    }
    res.json({
      ok: true,
      status: "pending_deletion",
      email: state.data.email,
      username: state.data.username,
      purgeAt: state.data.purgeAt,
      requestedAt: state.data.requestedAt,
    });
  } catch (err) {
    logServerError("account/status", err);
    res.status(500).json({ error: "Failed to check account status." });
  }
}

app.get("/api/auth/account/status", handleAccountStatus);
app.post("/api/auth/account/status", handleAccountStatus);

app.post("/api/auth/account/delete/send-otp", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("del-send", clientIp, OTP_SEND_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many deletion requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.status(401).json({ error: "Session expired. Please sign in again." });
    return;
  }
  if (await checkDistributedRateLimit("del-send-uid", decoded.uid, OTP_SEND_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many deletion requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password) {
    res.status(400).json({ error: "Enter your current password to continue." });
    return;
  }

  try {
    const userRecord = await admin.auth().getUser(decoded.uid);
    const email = normalizeEmail(userRecord.email);
    if (!email) {
      res.status(400).json({ error: "Account email is missing." });
      return;
    }

    const hasPassword = userRecord.providerData.some((p) => p.providerId === "password");
    if (!hasPassword) {
      res.status(400).json({
        error: "Please set a password on your account before requesting deletion.",
      });
      return;
    }

    const pwCheck = await verifyFirebasePassword(email, password);
    if (!pwCheck.ok || pwCheck.uid !== decoded.uid) {
      res.status(401).json({ error: pwCheck.ok ? "Incorrect password." : pwCheck.error });
      return;
    }

    const existingPendingSnap = await admin
      .firestore()
      .collection(PENDING_DELETIONS_COLLECTION)
      .doc(decoded.uid)
      .get();
    if (existingPendingSnap.exists) {
      res.status(409).json({
        error: "This account is already scheduled for deletion.",
        code: "account-pending-deletion",
      });
      return;
    }

    const userSnap = await admin.firestore().collection("users").doc(decoded.uid).get();
    const username = String(userSnap.data()?.username || userRecord.displayName || email.split("@")[0]);

    const dispatch = await issueScopedOtp({
      purpose: "delete",
      email,
      username,
      uid: decoded.uid,
    });
    if (!dispatch.ok) {
      res.status(dispatch.status).json({
        error: dispatch.error,
        retryAfterSecs: dispatch.retryAfterSecs,
      });
      return;
    }

    res.json({
      ok: true,
      email,
      expiresInSecs: dispatch.expiresInSecs,
      resendAfterSecs: dispatch.resendAfterSecs,
      message: `Deletion verification code sent to ${email}.`,
    });
  } catch (err) {
    logServerError("account/delete/send-otp", err);
    res.status(500).json({ error: "Failed to send deletion verification code." });
  }
});

app.post("/api/auth/account/delete/confirm", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("del-confirm", clientIp, OTP_VERIFY_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many deletion attempts. Please wait 15 minutes and try again.",
    });
    return;
  }

  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.status(401).json({ error: "Session expired. Please sign in again." });
    return;
  }
  if (await checkDistributedRateLimit("del-confirm-uid", decoded.uid, OTP_VERIFY_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many deletion attempts. Please wait 15 minutes and try again.",
    });
    return;
  }

  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const otp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\s+/g, "") : "";
  if (!password) {
    res.status(400).json({ error: "Enter your current password." });
    return;
  }
  if (!OTP_REGEX.test(otp)) {
    res.status(400).json({ error: "Enter the 6-digit verification code from your email." });
    return;
  }

  let lockRef: FirebaseFirestore.DocumentReference | null = null;
  try {
    const userRecord = await admin.auth().getUser(decoded.uid);
    const email = normalizeEmail(userRecord.email);
    if (!email) {
      res.status(400).json({ error: "Account email is missing." });
      return;
    }

    const pwCheck = await verifyFirebasePassword(email, password);
    if (!pwCheck.ok || pwCheck.uid !== decoded.uid) {
      res.status(401).json({ error: pwCheck.ok ? "Incorrect password." : pwCheck.error });
      return;
    }

    const check = await consumeScopedOtpCheck({
      purpose: "delete",
      email,
      otp,
      expectedUid: decoded.uid,
    });
    if (check.status === "error") {
      res.status(check.http).json({ error: check.error, code: check.code });
      return;
    }
    lockRef = check.otpRef;

    const db = admin.firestore();
    const userSnap = await db.collection("users").doc(decoded.uid).get();
    const username = String(userSnap.data()?.username || userRecord.displayName || email.split("@")[0]);
    const usernameLower = String(userSnap.data()?.usernameLower || username.toLowerCase());

    const now = Date.now();
    const purgeAt = now + DELETION_GRACE_MS;
    const recoveryToken = crypto.randomBytes(32).toString("base64url");
    const recoverySalt = crypto.randomBytes(16).toString("hex");
    const recoveryTokenHash = hashSecret(recoverySalt, recoveryToken, `recover-link:${decoded.uid}`);

    const pendingRef = db.collection(PENDING_DELETIONS_COLLECTION).doc(decoded.uid);
    const alreadyPending = await db.runTransaction(async (tx) => {
      const existing = await tx.get(pendingRef);
      if (existing.exists) {
        return true;
      }
      tx.set(pendingRef, {
        uid: decoded.uid,
        email,
        username,
        usernameLower,
        requestedAt: now,
        purgeAt,
        recoverySalt,
        recoveryTokenHash,
      });
      tx.delete(lockRef!);
      return false;
    });
    if (alreadyPending) {
      await lockRef.delete().catch(() => undefined);
      lockRef = null;
      res.status(409).json({
        error: "This account is already scheduled for deletion.",
        code: "account-pending-deletion",
      });
      return;
    }
    lockRef = null;

    try {
      await admin.auth().revokeRefreshTokens(decoded.uid);
    } catch {
      try {
        await admin.auth().revokeRefreshTokens(decoded.uid);
      } catch (revErr) {
        logServerError("account/delete/revokeRefreshTokens", revErr);
      }
    }

    const devicesSnap = await db
      .collection("users")
      .doc(decoded.uid)
      .collection("devices")
      .get()
      .catch(() => null);
    if (devicesSnap && !devicesSnap.empty) {
      await Promise.allSettled(
        devicesSnap.docs.map((d) => d.ref.delete().catch(() => undefined))
      );
    }

    const recoveryLink = buildRecoveryActionLink(decoded.uid, recoveryToken);
    try {
      await sendNexusMail({
        to: email,
        subject: "Your Nexus account is scheduled for deletion (7 days to recover)",
        text: `Your Nexus account @${username} (${email}) is scheduled for deletion.\n\nYou have 7 days (until ${formatUtcDate(purgeAt)}) to recover your account before permanent deletion.\n\nIf you did NOT request this deletion or want to cancel immediately, open this link in your browser:\n\n${recoveryLink}\n\nYou can also log in inside the Nexus app within 7 days to recover it using your password and a 6-digit email OTP.`,
        html: renderDeletionScheduledEmailHtml(email, username, purgeAt, recoveryLink),
      });
    } catch {
      // Deletion is already safely scheduled; do not fail confirmation on transient email alert issues.
    }

    res.json({
      ok: true,
      purgeAt,
      message: "Account scheduled for deletion. You have 7 days to recover it before permanent removal.",
    });
  } catch (err) {
    if (lockRef) {
      await lockRef.update({ verifyingUntil: 0 }).catch(() => undefined);
    }
    logServerError("account/delete/confirm", err);
    res.status(500).json({ error: "Failed to schedule account deletion." });
  }
});

/* ================= Account Recovery (In-App Password+OTP & Browser Link) ================= */

app.post("/api/auth/account/recover/send-otp", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("rec-send", clientIp, OTP_SEND_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";

  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const emailBucket = crypto.createHash("sha256").update(email).digest("hex").slice(0, 32);
  if (await checkDistributedRateLimit("rec-send-email", emailBucket, OTP_SEND_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery requests for this email. Please wait 15 minutes and try again.",
    });
    return;
  }
  if (!password) {
    res.status(400).json({ error: "Enter your account password to recover." });
    return;
  }

  try {
    const pwCheck = await verifyFirebasePassword(email, password);
    if (!pwCheck.ok) {
      res.status(401).json({ error: pwCheck.error });
      return;
    }

    const pendingState = await getActivePendingDeletion(pwCheck.uid);
    if (pendingState.state === "purging") {
      res.status(409).json({
        error: "This account is currently completing permanent deletion. Please try again shortly.",
        code: "account-purging",
      });
      return;
    }
    if (pendingState.state === "purged") {
      res.status(410).json({
        error: "The 7-day recovery window has expired and this account was permanently deleted.",
        code: "account-purged",
      });
      return;
    }
    if (pendingState.state === "none") {
      res.json({
        ok: true,
        alreadyActive: true,
        message: "This account is already active. You can log in now.",
      });
      return;
    }

    const dispatch = await issueScopedOtp({
      purpose: "recover",
      email,
      username: pendingState.data.username || email.split("@")[0],
      uid: pwCheck.uid,
    });
    if (!dispatch.ok) {
      res.status(dispatch.status).json({
        error: dispatch.error,
        retryAfterSecs: dispatch.retryAfterSecs,
      });
      return;
    }

    res.json({
      ok: true,
      email,
      expiresInSecs: dispatch.expiresInSecs,
      resendAfterSecs: dispatch.resendAfterSecs,
      message: `Recovery verification code sent to ${email}.`,
    });
  } catch (err) {
    logServerError("account/recover/send-otp", err);
    res.status(500).json({ error: "Failed to send recovery code." });
  }
});

app.post("/api/auth/account/recover/confirm", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("rec-confirm", clientIp, OTP_VERIFY_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery attempts. Please wait 15 minutes and try again.",
    });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const otp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\s+/g, "") : "";

  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  const emailBucket = crypto.createHash("sha256").update(email).digest("hex").slice(0, 32);
  if (await checkDistributedRateLimit("rec-confirm-email", emailBucket, OTP_VERIFY_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery attempts for this email. Please wait 15 minutes and try again.",
    });
    return;
  }
  if (!password) {
    res.status(400).json({ error: "Enter your account password." });
    return;
  }
  if (!OTP_REGEX.test(otp)) {
    res.status(400).json({ error: "Enter the 6-digit recovery code from your email." });
    return;
  }

  let lockRef: FirebaseFirestore.DocumentReference | null = null;
  try {
    const pwCheck = await verifyFirebasePassword(email, password);
    if (!pwCheck.ok) {
      res.status(401).json({ error: pwCheck.error });
      return;
    }

    const pendingState = await getActivePendingDeletion(pwCheck.uid);
    if (pendingState.state === "purging") {
      res.status(409).json({
        error: "This account is currently completing permanent deletion. Please try again shortly.",
        code: "account-purging",
      });
      return;
    }
    if (pendingState.state === "purged") {
      res.status(410).json({
        error: "The 7-day recovery window has expired and this account was permanently deleted.",
        code: "account-purged",
      });
      return;
    }
    if (pendingState.state === "none") {
      res.status(404).json({
        error: "No deletion is currently pending for this account.",
        code: "account-active",
      });
      return;
    }

    const check = await consumeScopedOtpCheck({
      purpose: "recover",
      email,
      otp,
      expectedUid: pwCheck.uid,
    });
    if (check.status === "error") {
      res.status(check.http).json({ error: check.error, code: check.code });
      return;
    }
    lockRef = check.otpRef;

    const db = admin.firestore();
    const pendingRef = db.collection(PENDING_DELETIONS_COLLECTION).doc(pwCheck.uid);
    const recoverOutcome = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(pendingRef);
      if (!fresh.exists) return "gone" as const;
      const d = fresh.data() ?? {};
      const leaseUntil = typeof d.purgeLeaseUntil === "number" ? d.purgeLeaseUntil : 0;
      const purgeAt = Number(d.purgeAt ?? 0);
      if (leaseUntil > Date.now() || !purgeAt || Date.now() >= purgeAt) {
        return "expired" as const;
      }
      tx.delete(pendingRef);
      tx.delete(lockRef!);
      tx.delete(db.collection(OTP_COLLECTION).doc(hashEmailKey("delete", email)));
      return "recovered" as const;
    });
    if (recoverOutcome !== "recovered") {
      await lockRef.delete().catch(() => undefined);
      lockRef = null;
      res.status(recoverOutcome === "gone" ? 404 : 410).json({
        error:
          recoverOutcome === "gone"
            ? "No deletion is currently pending for this account."
            : "The 7-day recovery window has expired or deletion is completing.",
        code: recoverOutcome === "gone" ? "account-active" : "account-purged",
      });
      return;
    }
    lockRef = null;

    const username = pendingState.data.username;

    try {
      await sendNexusMail({
        to: email,
        subject: "Your Nexus account has been recovered",
        text: `Your Nexus account @${username} (${email}) has been recovered inside the Nexus app. The 7-day deletion timer has been removed.\n\nIf you did not request the original deletion, reset your password right away.`,
        html: renderAccountRecoveredEmailHtml(email, username, false),
      });
    } catch {
      // Recovery already succeeded.
    }

    res.json({
      ok: true,
      message: `Welcome back! @${username} has been recovered and deletion was cancelled.`,
    });
  } catch (err) {
    if (lockRef) {
      await lockRef.update({ verifyingUntil: 0 }).catch(() => undefined);
    }
    logServerError("account/recover/confirm", err);
    res.status(500).json({ error: "Failed to recover account." });
  }
});

app.post("/api/auth/account/recover-link", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("rec-link", clientIp, RECOVER_LINK_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery link attempts. Please wait a few minutes and try again.",
    });
    return;
  }

  const uid = typeof req.body?.uid === "string" ? req.body.uid.trim() : "";
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!UID_REGEX.test(uid) || token.length < 20 || token.length > 128) {
    res.status(400).json({ error: "Invalid recovery link." });
    return;
  }

  const db = admin.firestore();
  const pendingRef = db.collection(PENDING_DELETIONS_COLLECTION).doc(uid);

  try {
    const snap = await pendingRef.get();
    if (!snap.exists) {
      res.status(404).json({
        error: "This recovery link has already been used or no deletion is currently pending.",
      });
      return;
    }

    const raw = snap.data() ?? {};
    const purgeAt = Number(raw.purgeAt ?? 0);
    const email = normalizeEmail(raw.email);
    const username = String(raw.username ?? "");
    const usernameLower = String(raw.usernameLower ?? "").toLowerCase();
    const recoverySalt = String(raw.recoverySalt ?? "");
    const storedHash = String(raw.recoveryTokenHash ?? "");

    // Verify recovery token hash BEFORE revealing expiry state or triggering purge.
    const candidateHash = hashSecret(recoverySalt, token, `recover-link:${uid}`);
    if (!safeEqualHex(storedHash, candidateHash)) {
      res.status(403).json({ error: "Invalid or expired recovery token." });
      return;
    }

    if (!purgeAt || Date.now() >= purgeAt) {
      const claimResult = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(pendingRef);
        if (!fresh.exists) return "gone" as const;
        const d = fresh.data() ?? {};
        const leaseUntil = typeof d.purgeLeaseUntil === "number" ? d.purgeLeaseUntil : 0;
        if (leaseUntil > Date.now()) return "leased" as const;
        const freshPurgeAt = Number(d.purgeAt ?? 0);
        const freshSalt = String(d.recoverySalt ?? "");
        const freshHash = String(d.recoveryTokenHash ?? "");
        if (!safeEqualHex(freshHash, hashSecret(freshSalt, token, `recover-link:${uid}`))) {
          return "bad-token" as const;
        }
        if (freshPurgeAt > 0 && Date.now() < freshPurgeAt) {
          return "not-expired" as const;
        }
        tx.update(pendingRef, { purgeLeaseUntil: Date.now() + PURGE_LEASE_MS });
        return "claimed" as const;
      });
      if (claimResult === "bad-token") {
        res.status(403).json({ error: "Invalid or expired recovery token." });
        return;
      }
      if (claimResult === "gone") {
        res.status(404).json({
          error: "This recovery link has already been used or no deletion is currently pending.",
        });
        return;
      }
      if (claimResult === "claimed") {
        try {
          await purgeAccountPermanently(uid, usernameLower, email);
        } catch (purgeErr) {
          await pendingRef.update({ purgeLeaseUntil: 0 }).catch(() => undefined);
          throw purgeErr;
        }
        res.status(410).json({
          error: "The 7-day recovery window has expired and this account has been permanently deleted.",
        });
        return;
      }
      if (claimResult === "not-expired") {
        res.status(409).json({
          error: "This account recovery window is still open. Please refresh and try again.",
        });
        return;
      }
      res.status(409).json({
        error: "This account is currently completing permanent deletion. Please try again shortly.",
      });
      return;
    }

    const linkOutcome = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(pendingRef);
      if (!fresh.exists) return "gone" as const;
      const d = fresh.data() ?? {};
      const freshLeaseUntil = typeof d.purgeLeaseUntil === "number" ? d.purgeLeaseUntil : 0;
      const freshPurgeAt = Number(d.purgeAt ?? 0);
      const freshSalt = String(d.recoverySalt ?? "");
      const freshHash = String(d.recoveryTokenHash ?? "");
      const freshEmail = normalizeEmail(d.email);
      if (freshLeaseUntil > Date.now()) {
        return "leased" as const;
      }
      if (!freshPurgeAt || Date.now() >= freshPurgeAt) {
        return "expired" as const;
      }
      if (!safeEqualHex(freshHash, hashSecret(freshSalt, token, `recover-link:${uid}`))) {
        return "bad-token" as const;
      }
      tx.delete(pendingRef);
      if (freshEmail) {
        tx.delete(db.collection(OTP_COLLECTION).doc(hashEmailKey("recover", freshEmail)));
        tx.delete(db.collection(OTP_COLLECTION).doc(hashEmailKey("delete", freshEmail)));
      }
      return "recovered" as const;
    });
    if (linkOutcome !== "recovered") {
      const status =
        linkOutcome === "gone"
          ? 404
          : linkOutcome === "bad-token"
            ? 403
            : linkOutcome === "leased"
              ? 409
              : 410;
      res.status(status).json({
        error:
          linkOutcome === "gone"
            ? "This recovery link has already been used or no deletion is currently pending."
            : linkOutcome === "bad-token"
              ? "Invalid or expired recovery token."
              : linkOutcome === "leased"
                ? "This account is currently completing permanent deletion."
                : "The 7-day recovery window has expired or deletion is completing.",
      });
      return;
    }

    try {
      if (email) {
        await sendNexusMail({
          to: email,
          subject: "Your Nexus account has been recovered",
          text: `Your Nexus account @${username} (${email}) has been recovered immediately via your email recovery link. The 7-day deletion timer has been removed.\n\nIf you did not request the original deletion, please reset your password right away.`,
          html: renderAccountRecoveredEmailHtml(email, username, true),
        });
      }
    } catch {
      // Recovery already succeeded.
    }

    res.json({
      ok: true,
      email,
      username,
      message: `Account @${username} has been recovered and the 7-day deletion timer is cancelled.`,
    });
  } catch (err) {
    logServerError("account/recover-link", err);
    res.status(500).json({ error: "Could not recover account." });
  }
});

app.post("/api/auth/account/purge-expired", async (req, res) => {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  if (!cronSecret || !safeEqualText(authHeader, `Bearer ${cronSecret}`)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }

  try {
    const now = Date.now();
    const deadlineMs = now + 35_000;
    const db = admin.firestore();
    const expiredSnap = await db
      .collection(PENDING_DELETIONS_COLLECTION)
      .where("purgeAt", "<=", now)
      .orderBy("purgeAt", "asc")
      .limit(5)
      .get();

    let purged = 0;
    let failed = 0;
    for (const docSnap of expiredSnap.docs) {
      if (Date.now() >= deadlineMs) break;
      const claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(docSnap.ref);
        if (!fresh.exists) return null;
        const d = fresh.data() ?? {};
        const leaseUntil = typeof d.purgeLeaseUntil === "number" ? d.purgeLeaseUntil : 0;
        if (leaseUntil > Date.now()) return null;
        tx.update(docSnap.ref, { purgeLeaseUntil: Date.now() + PURGE_LEASE_MS });
        return d;
      });
      if (!claimed) continue;
      try {
        await purgeAccountPermanently(
          docSnap.id,
          String(claimed.usernameLower ?? ""),
          String(claimed.email ?? "")
        );
        purged += 1;
      } catch (accountErr) {
        failed += 1;
        logServerError("account/purge-expired/item", accountErr);
        // Back off failing accounts instead of resetting lease to 0 so poison-pill docs
        // never permanently starve newer expired accounts in the next cron run.
        const prevAttempts = Number(claimed.purgeAttempts ?? 0);
        await docSnap.ref
          .update({
            purgeLeaseUntil: Date.now() + 10 * 60_000,
            purgeAttempts: Number.isFinite(prevAttempts) ? prevAttempts + 1 : 1,
          })
          .catch(() => undefined);
      }
    }

    res.json({ ok: true, purged, failed });
  } catch (err) {
    logServerError("account/purge-expired", err);
    res.status(500).json({ error: "Failed to purge expired accounts." });
  }
});

/* ================= Transient E2EE Recovery Key Email ================= */

app.post("/api/auth/vault/send-recovery-key", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("vault-rec", clientIp, VAULT_RECOVERY_EMAIL_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery key email requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.status(401).json({ error: "Sign in again to email your Recovery Key." });
    return;
  }
  if (await checkDistributedRateLimit("vault-rec-uid", decoded.uid, VAULT_RECOVERY_EMAIL_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({
      error: "Too many recovery key email requests. Please wait 15 minutes and try again.",
    });
    return;
  }

  const recoveryKey = typeof req.body?.recoveryKey === "string" ? req.body.recoveryKey.trim() : "";
  const keyId =
    (typeof req.body?.keyId === "string"
      ? req.body.keyId.replace(/[\r\n\u0000-\u001f\u007f]/g, "").trim().slice(0, 32)
      : "") || "default";
  if (!/^NX-[A-Z2-9]{4}(?:-[A-Z2-9]{4}){7}$/.test(recoveryKey)) {
    res.status(400).json({ error: "Invalid recovery key format." });
    return;
  }

  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const db = admin.firestore();
    const [authUser, userSnap] = await Promise.all([
      admin.auth().getUser(decoded.uid),
      db.collection("users").doc(decoded.uid).get(),
    ]);
    // Always send to the authoritative Firebase Auth email, never client-mutable Firestore profile fields.
    const email = normalizeEmail(authUser.email || decoded.email || "");
    const username = String(userSnap.data()?.username || authUser.displayName || email.split("@")[0] || "User");
    if (!isValidEmail(email)) {
      res.status(400).json({ error: "No valid email is associated with this account." });
      return;
    }

    await sendNexusMail({
      to: email,
      subject: `Your Nexus Recovery Key (${keyId})`,
      text: `Your Nexus Emergency Recovery Key for @${username} (${email}) — Key ID: ${keyId}\n\n${recoveryKey}\n\nUse this under "Forgot passphrase?" on Desktop or Android to unlock your encrypted chats and set a new Sync Passphrase.\n\nSecurity note: Nexus sent this once at your request and did NOT store or log it anywhere. Protect your email with 2FA, or save the key offline and delete this message.`,
      html: renderVaultRecoveryKeyEmailHtml(email, username, recoveryKey, keyId),
    });

    res.json({
      ok: true,
      email,
      message: `Recovery key emailed to ${email}. It was not stored on our servers.`,
    });
  } catch (err) {
    logServerError("vault/send-recovery-key", err);
    res.status(500).json({ error: "Failed to email recovery key." });
  }
});

/* ================= Password Reset ================= */

app.post("/api/auth/password-reset", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("reset", clientIp, RESET_RATE_MAX_REQUESTS, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many reset requests. Please try again in 15 minutes." });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "reset-email",
      hashEmailKey("recover", email),
      RESET_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many reset requests for this email. Please try again in 15 minutes." });
    return;
  }

  const genericMsg =
    "If an account exists for that email, a password reset link has been sent.";

  try {
    const userRecord = await admin.auth().getUserByEmail(email);
    const pendingState = await getActivePendingDeletion(userRecord.uid);
    if (pendingState.state === "purged" || pendingState.state === "purging") {
      res.json({ ok: true, message: genericMsg });
      return;
    }

    const firebaseLink = await admin.auth().generatePasswordResetLink(email, {
      url: ACTION_URL,
      handleCodeInApp: false,
    });
    const customLink = buildCustomActionLink(firebaseLink);
    await sendNexusMail({
      to: email,
      subject: "Reset your Nexus password",
      text: `Reset your Nexus password by opening this link:\n\n${customLink}\n\nIf you didn't request this, you can safely ignore this email.`,
      html: renderResetEmailHtml(customLink, email),
    });

    res.json({ ok: true, message: genericMsg });
  } catch (err) {
    if (extractFirebaseErrorCode(err) === "auth/user-not-found") {
      res.json({ ok: true, message: genericMsg });
      return;
    }

    logServerError("password-reset", err);
    res.status(500).json({ error: "Failed to send password reset email." });
  }
});

const QR_SESSIONS_COLLECTION = "qr_login_sessions";
const USER_SESSIONS_SUBCOLLECTION = "sessions";
const QR_SESSION_TTL_MS = 120_000;
const QR_RATE_WINDOW_MS = 60_000;
const QR_SESSION_ID_RE = /^[a-f0-9]{32}$/;
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

function hashQrSecret(secret: string): string {
  return crypto.createHash("sha256").update(`nexus-qr-v1:${secret}`).digest("hex");
}

app.post("/api/auth/qr/create", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("qr-create", clientIp, 30, QR_RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many QR requests. Please wait a moment." });
    return;
  }

  const rawLabel = typeof req.body?.deviceLabel === "string" ? req.body.deviceLabel : "";
  const deviceLabel =
    rawLabel.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || "Nexus Desktop";
  const rawPlat = typeof req.body?.platform === "string" ? req.body.platform.trim() : "";
  const platform = rawPlat === "android" || rawPlat === "web" ? rawPlat : "desktop";

  const sessionId = crypto.randomBytes(16).toString("hex");
  const secret = crypto.randomBytes(32).toString("base64url");
  const secretHash = hashQrSecret(secret);
  const now = Date.now();
  const expiresAtMs = now + QR_SESSION_TTL_MS;

  try {
    const db = admin.firestore();
    await db.collection(QR_SESSIONS_COLLECTION).doc(sessionId).set({
      secretHash,
      status: "pending",
      deviceLabel,
      platform,
      createdAtMs: now,
      expiresAtMs,
      expireAt: admin.firestore.Timestamp.fromMillis(expiresAtMs),
    });
    res.json({
      sessionId,
      secret,
      qrPayload: `nexus://qr?s=${sessionId}&k=${secret}`,
      expiresAtMs,
      expiresInSecs: Math.round(QR_SESSION_TTL_MS / 1000),
    });
  } catch (err) {
    logServerError("qr-create", err);
    res.status(500).json({ error: "Could not start QR sign-in session." });
  }
});

app.post("/api/auth/qr/approve", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("qr-approve", clientIp, 20, QR_RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many approval attempts." });
    return;
  }

  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Sign in on this device before approving a QR login." });
    return;
  }
  if (await checkDistributedRateLimit("qr-approve-uid", decoded.uid, 20, QR_RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many approval attempts." });
    return;
  }

  const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
  const secret = typeof req.body?.secret === "string" ? req.body.secret.trim() : "";
  if (!QR_SESSION_ID_RE.test(sessionId) || secret.length < 32 || secret.length > 128) {
    res.status(400).json({ error: "Invalid QR code." });
    return;
  }

  try {
    const db = admin.firestore();
    const [authUser, pendingState] = await Promise.all([
      admin.auth().getUser(decoded.uid),
      getActivePendingDeletion(decoded.uid),
    ]);
    if (authUser.disabled) {
      res.status(403).json({ error: "This account is disabled and cannot approve QR logins." });
      return;
    }
    if (pendingState.state !== "none") {
      res.status(403).json({ error: "Account is scheduled for deletion and cannot approve QR logins." });
      return;
    }

    const userSnap = await db.collection("users").doc(decoded.uid).get();
    const username =
      userSnap.exists && typeof userSnap.data()?.username === "string"
        ? (userSnap.data()?.username as string)
        : "";

    const expectedHash = hashQrSecret(secret);
    const sessionRef = db.collection(QR_SESSIONS_COLLECTION).doc(sessionId);

    // Do NOT persist a plaintext customToken in Firestore; mint it only inside qr/claim once consumed.
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) return { ok: false as const, status: 404, error: "QR code expired or invalid." };
      const data = snap.data() || {};
      const storedHash = typeof data.secretHash === "string" ? data.secretHash : "";
      if (!safeEqualHex(expectedHash, storedHash)) {
        return { ok: false as const, status: 403, error: "Invalid QR code. Please scan again." };
      }
      const expiresAtMs = typeof data.expiresAtMs === "number" ? data.expiresAtMs : 0;
      if (Date.now() > expiresAtMs) {
        tx.delete(sessionRef);
        return { ok: false as const, status: 410, error: "QR code expired. Scan the refreshed code." };
      }
      if (data.status !== "pending") {
        return { ok: false as const, status: 409, error: "QR code was already used." };
      }
      tx.update(sessionRef, {
        status: "approved",
        uid: decoded.uid,
        username,
        approvedAtMs: Date.now(),
      });
      return {
        ok: true as const,
        deviceLabel: typeof data.deviceLabel === "string" ? data.deviceLabel : "Nexus Desktop",
        platform: typeof data.platform === "string" ? data.platform : "desktop",
      };
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      ok: true,
      deviceLabel: outcome.deviceLabel,
      platform: outcome.platform,
    });
  } catch (err) {
    logServerError("qr-approve", err);
    res.status(500).json({ error: "Could not approve QR sign-in." });
  }
});

app.post("/api/auth/qr/claim", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("qr-claim", clientIp, 120, QR_RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Polling too fast." });
    return;
  }

  const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
  const secret = typeof req.body?.secret === "string" ? req.body.secret.trim() : "";
  if (!QR_SESSION_ID_RE.test(sessionId) || secret.length < 32 || secret.length > 128) {
    res.status(400).json({ error: "Invalid QR session." });
    return;
  }

  const expectedHash = hashQrSecret(secret);

  try {
    const db = admin.firestore();
    const sessionRef = db.collection(QR_SESSIONS_COLLECTION).doc(sessionId);
    // Cheap read first: avoid transaction lock overhead while session is still pending
    const fastSnap = await sessionRef.get();
    if (!fastSnap.exists) {
      res.status(410).json({ status: "expired" });
      return;
    }
    const fastData = fastSnap.data() || {};
    const fastHash = typeof fastData.secretHash === "string" ? fastData.secretHash : "";
    if (!safeEqualHex(expectedHash, fastHash)) {
      res.status(403).json({ error: "Invalid QR session." });
      return;
    }
    const fastExpires = typeof fastData.expiresAtMs === "number" ? fastData.expiresAtMs : 0;
    if (Date.now() <= fastExpires && fastData.status === "pending") {
      res.json({ status: "pending" });
      return;
    }

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) return { status: "expired" as const };
      const data = snap.data() || {};
      const storedHash = typeof data.secretHash === "string" ? data.secretHash : "";
      if (!safeEqualHex(expectedHash, storedHash)) {
        return { status: "invalid" as const };
      }
      const expiresAtMs = typeof data.expiresAtMs === "number" ? data.expiresAtMs : 0;
      if (Date.now() > expiresAtMs) {
        tx.delete(sessionRef);
        return { status: "expired" as const };
      }
      if (data.status === "approved" && typeof data.uid === "string" && UID_REGEX.test(data.uid)) {
        const approvedUid = data.uid;
        const pendingSnap = await tx.get(
          db.collection(PENDING_DELETIONS_COLLECTION).doc(approvedUid)
        );
        if (pendingSnap.exists) {
          tx.delete(sessionRef);
          return { status: "revoked" as const };
        }
        // Strictly single-use: delete immediately on claim before minting the short-lived customToken.
        tx.delete(sessionRef);
        return {
          status: "approved" as const,
          uid: approvedUid,
          username: typeof data.username === "string" ? data.username : "",
          approvedAtMs: typeof data.approvedAtMs === "number" ? data.approvedAtMs : 0,
        };
      }
      return { status: "pending" as const };
    });

    if (result.status === "revoked") {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    if (result.status === "invalid") {
      res.status(403).json({ error: "Invalid QR session." });
      return;
    }
    if (result.status === "expired") {
      res.status(410).json(result);
      return;
    }
    if (result.status === "approved") {
      let userRecord: admin.auth.UserRecord;
      try {
        userRecord = await admin.auth().getUser(result.uid);
      } catch (lookupErr) {
        if (extractFirebaseErrorCode(lookupErr) === "auth/user-not-found") {
          res.status(403).json({ error: "Account session is no longer valid. Please sign in normally." });
          return;
        }
        throw lookupErr;
      }
      const tokensValidAfterMs = userRecord.tokensValidAfterTime
        ? new Date(userRecord.tokensValidAfterTime).getTime()
        : 0;
      const approvedSec = result.approvedAtMs > 0 ? Math.floor(result.approvedAtMs / 1000) * 1000 : 0;
      if (userRecord.disabled || (tokensValidAfterMs > 0 && approvedSec > 0 && tokensValidAfterMs >= approvedSec)) {
        res.status(403).json({ error: "Account session is no longer valid. Please sign in normally." });
        return;
      }
      const customToken = await admin.auth().createCustomToken(result.uid, { qrLogin: true });
      res.json({
        status: "approved",
        customToken,
        uid: result.uid,
        username: result.username,
      });
      return;
    }
    res.json(result);
  } catch (err) {
    logServerError("qr-claim", err);
    res.status(500).json({ error: "Could not check QR sign-in status." });
  }
});

app.post("/api/auth/devices/heartbeat", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("dev-hb-ip", clientIp, 240, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device updates." });
    return;
  }
  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("dev-hb", decoded.uid, 120, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device updates." });
    return;
  }

  const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
  const rawName = typeof req.body?.name === "string" ? req.body.name : "";
  const name = rawName.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || "Nexus Device";
  const rawPlat = typeof req.body?.platform === "string" ? req.body.platform.trim() : "";
  const platform = rawPlat === "android" || rawPlat === "desktop" ? rawPlat : "web";
  if (!DEVICE_ID_RE.test(deviceId)) {
    res.status(400).json({ error: "Invalid device ID." });
    return;
  }

  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const db = admin.firestore();
    const ref = db
      .collection("users")
      .doc(decoded.uid)
      .collection(USER_SESSIONS_SUBCOLLECTION)
      .doc(deviceId);
    const revoked = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists && snap.data()?.revoked === true) {
        return true;
      }
      const now = Date.now();
      tx.set(
        ref,
        {
          deviceId,
          name,
          platform,
          revoked: false,
          createdAtMs:
            snap.exists && typeof snap.data()?.createdAtMs === "number"
              ? (snap.data()?.createdAtMs as number)
              : now,
          lastActiveAtMs: now,
        },
        { merge: true }
      );
      return false;
    });
    if (revoked) {
      res.json({ ok: false, revoked: true });
      return;
    }
    res.json({ ok: true, revoked: false });
  } catch (err) {
    logServerError("device-heartbeat", err);
    res.status(500).json({ error: "Could not update device session." });
  }
});

app.get("/api/auth/devices", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("dev-list-ip", clientIp, 120, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device list requests." });
    return;
  }
  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("dev-list", decoded.uid, 60, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device list requests." });
    return;
  }

  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const db = admin.firestore();
    const snap = await db
      .collection("users")
      .doc(decoded.uid)
      .collection(USER_SESSIONS_SUBCOLLECTION)
      .where("revoked", "==", false)
      .limit(50)
      .get();
    const devices = snap.docs
      .map((d) => d.data())
      .map((d) => ({
        deviceId: typeof d.deviceId === "string" ? d.deviceId : "",
        name:
          typeof d.customName === "string" && d.customName.trim()
            ? d.customName.trim()
            : typeof d.name === "string"
              ? d.name
              : "Nexus Device",
        customName: typeof d.customName === "string" && d.customName.trim() ? d.customName.trim() : null,
        platform: d.platform === "android" || d.platform === "desktop" ? d.platform : "web",
        createdAtMs: typeof d.createdAtMs === "number" ? d.createdAtMs : 0,
        lastActiveAtMs: typeof d.lastActiveAtMs === "number" ? d.lastActiveAtMs : 0,
      }))
      .filter((d) => d.deviceId)
      .sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs);
    res.json({ devices });
  } catch (err) {
    logServerError("devices-list", err);
    res.status(500).json({ error: "Could not load connected devices." });
  }
});

app.patch("/api/auth/devices/:deviceId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("dev-mod-ip", clientIp, 120, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device update requests." });
    return;
  }
  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("dev-mod", decoded.uid, 60, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many device update requests." });
    return;
  }

  const targetId = typeof req.params.deviceId === "string" ? req.params.deviceId.trim() : "";
  if (!DEVICE_ID_RE.test(targetId)) {
    res.status(400).json({ error: "Invalid device ID." });
    return;
  }

  const rawName =
    typeof req.body?.name === "string"
      ? req.body.name.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim().slice(0, 48)
      : "";

  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const db = admin.firestore();
    const ref = db
      .collection("users")
      .doc(decoded.uid)
      .collection(USER_SESSIONS_SUBCOLLECTION)
      .doc(targetId);
    const updatedName = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.revoked === true) {
        return null;
      }
      const defaultName =
        typeof snap.data()?.name === "string" && snap.data()?.name.trim()
          ? (snap.data()?.name as string).trim()
          : "Nexus Device";
      tx.set(
        ref,
        {
          customName: rawName ? rawName : admin.firestore.FieldValue.delete(),
          updatedAtMs: Date.now(),
        },
        { merge: true }
      );
      return rawName || defaultName;
    });
    if (updatedName === null) {
      res.status(404).json({ error: "Device session not found." });
      return;
    }
    res.json({ ok: true, name: updatedName });
  } catch (err) {
    logServerError("device-rename", err);
    res.status(500).json({ error: "Could not rename device." });
  }
});

app.delete("/api/auth/devices/:deviceId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("dev-del-ip", clientIp, 120, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many disconnect requests." });
    return;
  }
  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("dev-del", decoded.uid, 60, RATE_WINDOW_MS)) {
    res.status(429).json({ error: "Too many disconnect requests." });
    return;
  }

  const targetId = typeof req.params.deviceId === "string" ? req.params.deviceId.trim() : "";
  if (!DEVICE_ID_RE.test(targetId)) {
    res.status(400).json({ error: "Invalid device ID." });
    return;
  }

  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const db = admin.firestore();
    const userDocRef = db.collection("users").doc(decoded.uid);
    const sessionRef = userDocRef.collection(USER_SESSIONS_SUBCOLLECTION).doc(targetId);
    const sessionSnap = await sessionRef.get();
    if (!sessionSnap.exists) {
      res.status(404).json({ error: "Device session not found." });
      return;
    }
    const fcmDeviceRef = userDocRef.collection("devices").doc(targetId);
    await Promise.all([
      sessionRef.set(
        {
          deviceId: targetId,
          revoked: true,
          revokedAtMs: Date.now(),
        },
        { merge: true }
      ),
      fcmDeviceRef.delete().catch(() => undefined),
    ]);
    res.json({ ok: true });
  } catch (err) {
    logServerError("device-revoke", err);
    res.status(500).json({ error: "Could not disconnect device." });
  }
});

/* ================= Proxied Safe Link Previews (Opt-In, SSRF-Hardened) ================= */

app.get("/api/link-preview", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("link-preview-ip", clientIp, 80, RATE_WINDOW_MS)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(429).json({ error: "Too many link preview requests." });
    return;
  }
  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.setHeader("Cache-Control", "no-store");
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  const limited = await checkDistributedRateLimit("link-preview", decoded.uid, 40, RATE_WINDOW_MS);
  if (limited) {
    res.setHeader("Cache-Control", "no-store");
    res.status(429).json({ error: "Too many link preview requests." });
    return;
  }
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!rawUrl) {
    res.setHeader("Cache-Control", "no-store");
    res.status(400).json({ error: "Missing url query parameter." });
    return;
  }
  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const preview = await fetchSafeLinkPreview(rawUrl);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json(preview);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(422).json({
      error: err instanceof LinkPreviewError ? err.message : "Could not load link preview.",
    });
  }
});

app.get("/api/link-preview-image", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (await checkDistributedRateLimit("link-preview-img-ip", clientIp, 160, RATE_WINDOW_MS)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(429).json({ error: "Too many image preview requests." });
    return;
  }
  const decoded = await verifyBearerIdToken(req, true);
  if (!decoded) {
    res.setHeader("Cache-Control", "no-store");
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  if (await checkDistributedRateLimit("link-preview-img-uid", decoded.uid, 80, RATE_WINDOW_MS)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(429).json({ error: "Too many image preview requests." });
    return;
  }
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!rawUrl) {
    res.setHeader("Cache-Control", "no-store");
    res.status(400).json({ error: "Missing url query parameter." });
    return;
  }
  try {
    if (await isAccountPendingDeletion(decoded.uid)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(403).json({ error: "Account is scheduled for deletion." });
      return;
    }
    const img = await fetchSafeLinkPreviewImage(rawUrl);
    res.setHeader("Content-Type", img.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Disposition", "inline");
    res.send(img.buffer);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(422).json({
      error: err instanceof LinkPreviewError ? err.message : "Could not load preview image.",
    });
  }
});

/* ================= Verified Account Email Change (OTP + Security Alert) ================= */

app.post("/api/auth/email-change/send-otp", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (
    await checkDistributedRateLimit(
      "email-chg-send-ip",
      clientIp,
      OTP_SEND_RATE_MAX_REQUESTS * 2,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many email change requests. Wait 15 minutes and try again." });
    return;
  }
  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.status(401).json({ error: "Session expired. Please sign in again." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "email-chg-send-uid",
      decoded.uid,
      OTP_SEND_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many email change requests. Wait 15 minutes and try again." });
    return;
  }

  const newEmail = normalizeEmail(req.body?.newEmail);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!isValidEmail(newEmail)) {
    res.status(400).json({ error: "Enter a valid new email address." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "email-chg-send-email",
      hashEmailKey("email_change", newEmail),
      OTP_SEND_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many verification codes sent to this email. Please wait 15 minutes." });
    return;
  }

  try {
    const callerPending = await getActivePendingDeletion(decoded.uid);
    if (callerPending.state !== "none") {
      res.status(403).json({
        error: "Account is scheduled for deletion and cannot change email.",
      });
      return;
    }

    const userRecord = await admin.auth().getUser(decoded.uid);
    const oldEmail = normalizeEmail(userRecord.email);
    if (newEmail === oldEmail) {
      res.status(400).json({ error: "That is already your current email address." });
      return;
    }

    const hasPw = userRecord.providerData.some((p) => p.providerId === "password");
    if (hasPw) {
      if (!password) {
        res.status(400).json({ error: "Enter your current password to verify this change." });
        return;
      }
      const pwCheck = await verifyFirebasePassword(oldEmail, password);
      if (!pwCheck.ok || pwCheck.uid !== decoded.uid) {
        res.status(401).json({ error: pwCheck.ok ? "Incorrect password." : pwCheck.error });
        return;
      }
    } else {
      const authTimeSec = Number((decoded as { auth_time?: unknown }).auth_time ?? 0);
      if (!authTimeSec || Date.now() / 1000 - authTimeSec > 600) {
        res.status(401).json({ error: "Please sign out and sign back in recently before changing email." });
        return;
      }
    }

    try {
      const existing = await admin.auth().getUserByEmail(newEmail);
      const pendingState = await getActivePendingDeletion(existing.uid);
      if (pendingState.state === "pending" || pendingState.state === "purging") {
        res.status(409).json({
          error: "That email address cannot be linked right now. Please try another email address.",
        });
        return;
      }
      if (pendingState.state === "none") {
        res.status(409).json({ error: "That email address is already linked to another Nexus account." });
        return;
      }
    } catch (lookupErr) {
      if (extractFirebaseErrorCode(lookupErr) !== "auth/user-not-found") {
        throw lookupErr;
      }
    }

    const db = admin.firestore();
    const userSnap = await db.collection("users").doc(decoded.uid).get();
    const username = String(userSnap.data()?.username || userRecord.displayName || oldEmail.split("@")[0]);

    const dispatch = await issueScopedOtp({
      purpose: "email_change",
      email: newEmail,
      username,
      uid: decoded.uid,
    });
    if (!dispatch.ok) {
      res.status(dispatch.status).json({
        error: dispatch.error,
        retryAfterSecs: dispatch.retryAfterSecs,
      });
      return;
    }

    res.json({
      ok: true,
      email: newEmail,
      expiresInSecs: dispatch.expiresInSecs,
      resendAfterSecs: dispatch.resendAfterSecs,
      message: `Verification code sent to ${newEmail}.`,
    });
  } catch (err) {
    logServerError("email-change/send-otp", err);
    res.status(500).json({ error: "Could not send verification code." });
  }
});

app.post("/api/auth/email-change/confirm", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (
    await checkDistributedRateLimit(
      "email-chg-confirm-ip",
      clientIp,
      OTP_VERIFY_RATE_MAX_REQUESTS * 2,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many verification attempts. Please wait 15 minutes." });
    return;
  }
  const decoded = await verifyBearerIdToken(req);
  if (!decoded) {
    res.status(401).json({ error: "Session expired. Please sign in again." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "email-chg-confirm-uid",
      decoded.uid,
      OTP_VERIFY_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many verification attempts. Please wait 15 minutes." });
    return;
  }

  const newEmail = normalizeEmail(req.body?.newEmail);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const otp = typeof req.body?.otp === "string" ? req.body.otp.replace(/\s+/g, "") : "";
  if (!isValidEmail(newEmail) || !OTP_REGEX.test(otp)) {
    res.status(400).json({ error: "Enter a valid email address and 6-digit code." });
    return;
  }
  if (
    await checkDistributedRateLimit(
      "email-chg-confirm-email",
      hashEmailKey("email_change", newEmail),
      OTP_VERIFY_RATE_MAX_REQUESTS,
      RATE_WINDOW_MS
    )
  ) {
    res.status(429).json({ error: "Too many verification attempts for this email. Please wait 15 minutes." });
    return;
  }

  let lockRef: FirebaseFirestore.DocumentReference | null = null;
  try {
    const callerPending = await getActivePendingDeletion(decoded.uid);
    if (callerPending.state !== "none") {
      res.status(403).json({
        error: "Account is scheduled for deletion and cannot change email.",
      });
      return;
    }

    const userRecord = await admin.auth().getUser(decoded.uid);
    const oldEmail = normalizeEmail(userRecord.email);
    const hasPw = userRecord.providerData.some((p) => p.providerId === "password");
    if (hasPw) {
      if (!password) {
        res.status(400).json({ error: "Current password is required." });
        return;
      }
      const pwCheck = await verifyFirebasePassword(oldEmail, password);
      if (!pwCheck.ok || pwCheck.uid !== decoded.uid) {
        res.status(401).json({ error: pwCheck.ok ? "Incorrect password." : pwCheck.error });
        return;
      }
    } else {
      const authTimeSec = Number((decoded as { auth_time?: unknown }).auth_time ?? 0);
      if (!authTimeSec || Date.now() / 1000 - authTimeSec > 600) {
        res.status(401).json({ error: "Please sign out and sign back in recently before confirming email change." });
        return;
      }
    }

    const check = await consumeScopedOtpCheck({
      purpose: "email_change",
      email: newEmail,
      otp,
      expectedUid: decoded.uid,
    });
    if (check.status === "error") {
      res.status(check.http).json({ error: check.error, code: check.code });
      return;
    }
    lockRef = check.otpRef;

    const prevEmailVerified = Boolean(userRecord.emailVerified);
    await admin.auth().updateUser(decoded.uid, {
      email: newEmail,
      emailVerified: true,
    });
    const userRef = admin.firestore().collection("users").doc(decoded.uid);
    let firestoreUpdated = false;
    let lastFsErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await userRef.set(
          { email: newEmail, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
          { merge: true }
        );
        firestoreUpdated = true;
        break;
      } catch (fsErr) {
        lastFsErr = fsErr;
      }
    }
    if (!firestoreUpdated) {
      if (oldEmail) {
        try {
          await admin.auth().updateUser(decoded.uid, {
            email: oldEmail,
            emailVerified: prevEmailVerified,
          });
        } catch (rollbackErr) {
          logServerError("email-change/rollback-auth", rollbackErr);
        }
      }
      throw lastFsErr ?? new Error("Failed to sync updated email to profile.");
    }
    await lockRef.delete().catch(() => undefined);
    lockRef = null;
    if (oldEmail && oldEmail !== newEmail) {
      await admin
        .firestore()
        .collection(OTP_COLLECTION)
        .doc(hashEmailKey("email_change", oldEmail))
        .delete()
        .catch(() => undefined);
    }

    if (oldEmail && oldEmail !== newEmail) {
      await Promise.allSettled([
        sendNexusMail(
          {
            to: oldEmail,
            subject: "Your Nexus account email was changed",
            text: `Your Nexus account email was updated from ${oldEmail} to ${newEmail}. If you did not make this change, contact support immediately and secure your account.`,
            html: renderEmailShell(
              "N · NEXUS SECURITY",
              "Email address updated",
              `<p style="margin:0;font-size:14px;line-height:1.55;color:#a0a0a5;">Your Nexus account email was changed from <strong style="color:#ffffff;">${escapeHtml(oldEmail)}</strong> to <strong style="color:#ffffff;">${escapeHtml(newEmail)}</strong>. If you did not authorize this change, reset your credentials immediately.</p>`
            ),
          },
          7_000
        ),
        sendNexusMail(
          {
            to: newEmail,
            subject: "Your Nexus account email is updated",
            text: `Your Nexus account email has been updated to ${newEmail}. You can now use this address to sign in and recover your account.`,
            html: renderEmailShell(
              "N · NEXUS SECURITY",
              "New email confirmed",
              `<p style="margin:0;font-size:14px;line-height:1.55;color:#a0a0a5;">Your Nexus account email is now set to <strong style="color:#ffffff;">${escapeHtml(newEmail)}</strong>.</p>`
            ),
          },
          7_000
        ),
      ]);
    }

    res.json({
      ok: true,
      email: newEmail,
      message: `Email updated to ${newEmail}.`,
    });
  } catch (err) {
    if (lockRef) {
      await lockRef.update({ verifyingUntil: 0 }).catch(() => undefined);
    }
    if (extractFirebaseErrorCode(err) === "auth/email-already-exists") {
      res.status(409).json({
        error: "That email address is already linked to another Nexus account.",
      });
      return;
    }
    logServerError("email-change/confirm", err);
    res.status(500).json({ error: "Could not update email address." });
  }
});

app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const bodyErr = err as { status?: number; statusCode?: number; type?: string } | null;
    const status = Number(bodyErr?.status ?? bodyErr?.statusCode ?? 0);
    const type = typeof bodyErr?.type === "string" ? bodyErr.type : "";
    if (type === "entity.too.large" || status === 413) {
      res.setHeader("Cache-Control", "no-store");
      res.status(413).json({ error: "Request body is too large." });
      return;
    }
    if (
      type === "entity.parse.failed" ||
      (err instanceof SyntaxError && status === 400)
    ) {
      res.setHeader("Cache-Control", "no-store");
      res.status(400).json({ error: "Invalid JSON request body." });
      return;
    }
    if (req.path.startsWith("/api")) {
      res.setHeader("Cache-Control", "no-store");
    }
    logServerError("express", err);
    res.status(500).json({ error: "Internal server error." });
  }
);

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Nexus Auth server listening on port ${PORT}`);
  });
}

export default app;
