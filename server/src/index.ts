import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import admin from "firebase-admin";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";

dotenv.config();

const PORT = Number(process.env.PORT || 4000);
const ACTION_URL =
  process.env.FIREBASE_ACTION_URL ||
  "https://studio-9065238273-1cb46.firebaseapp.com/auth-action.html";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_REGEX = /^[a-zA-Z0-9_]{3,20}$/;
const OTP_REGEX = /^\d{6}$/;

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RESET_RATE_MAX_REQUESTS = 5;
const OTP_SEND_RATE_MAX_REQUESTS = 8;
const OTP_VERIFY_RATE_MAX_REQUESTS = 15;

const OTP_COLLECTION = "email_otps";
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCK_MS = 15 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function isRateLimited(scope: string, ip: string, maxRequests: number): boolean {
  const now = Date.now();
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }
  const key = `${scope}:${ip}`;
  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  if (entry.count >= maxRequests) {
    return true;
  }
  entry.count += 1;
  return false;
}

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

function hashEmailKey(emailLower: string): string {
  return crypto.createHash("sha256").update(`nexus-email:${emailLower}`).digest("hex");
}

function hashOtp(emailLower: string, salt: string, otp: string): string {
  return crypto.createHash("sha256").update(`${salt}:${otp}:${emailLower}`).digest("hex");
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

function createMailer() {
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || 465);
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
      auth: { user, pass },
    }),
  };
}

function buildCustomActionLink(firebaseLink: string): string {
  const parsed = new URL(firebaseLink);
  const mode = parsed.searchParams.get("mode") || "resetPassword";
  const oobCode = parsed.searchParams.get("oobCode") || "";
  const apiKey = parsed.searchParams.get("apiKey") || "";

  const target = new URL(ACTION_URL);
  target.searchParams.set("mode", mode);
  if (oobCode) target.searchParams.set("oobCode", oobCode);
  if (apiKey) target.searchParams.set("apiKey", apiKey);
  return target.toString();
}

function renderResetEmailHtml(resetLink: string, recipientEmail: string): string {
  const safeLink = escapeHtml(resetLink);
  const safeEmail = escapeHtml(recipientEmail);
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:32px 16px;background-color:#000000;color:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;margin:0 auto;background-color:#0b0b0d;border:1px solid #26262a;border-radius:24px;">
    <tr>
      <td style="padding:32px 28px;">
        <div style="display:inline-block;padding:6px 14px;border-radius:999px;background-color:#ffffff;color:#0a0a0a;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:20px;">
          N &middot; NEXUS ACCESS
        </div>
        <h1 style="margin:0 0 10px;font-size:22px;line-height:1.25;color:#f7f7f8;">Reset your password</h1>
        <p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#a0a0a5;">
          We received a request to reset the password for <strong style="color:#ffffff;">${safeEmail}</strong>. Click below to choose a new password.
        </p>
        <a href="${safeLink}" style="display:inline-block;padding:13px 24px;border-radius:11px;background-color:#ffffff;color:#0a0a0a;font-size:14px;font-weight:700;text-decoration:none;">
          Reset Password &rarr;
        </a>
        <p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#6b6b70;">
          If you didn't request this, you can safely ignore this email. This link expires automatically.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderOtpEmailHtml(otp: string, recipientEmail: string, username: string): string {
  const safeEmail = escapeHtml(recipientEmail);
  const safeUsername = escapeHtml(username);
  const spacedOtp = escapeHtml(otp.split("").join(" "));
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:32px 16px;background-color:#000000;color:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;margin:0 auto;background-color:#0b0b0d;border:1px solid #26262a;border-radius:24px;">
    <tr>
      <td style="padding:32px 28px;">
        <div style="display:inline-block;padding:6px 14px;border-radius:999px;background-color:#ffffff;color:#0a0a0a;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:20px;">
          N &middot; NEXUS ACCESS
        </div>
        <h1 style="margin:0 0 10px;font-size:22px;line-height:1.25;color:#f7f7f8;">Verify your email</h1>
        <p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#a0a0a5;">
          Enter this 6-digit code in the Nexus app to finish creating <strong style="color:#ffffff;">@${safeUsername}</strong> with <strong style="color:#ffffff;">${safeEmail}</strong>.
        </p>
        <div style="margin:0 0 20px;padding:18px 16px;border-radius:14px;background-color:#141418;border:1px solid #2d2d33;text-align:center;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#ffffff;">
          ${spacedOtp}
        </div>
        <p style="margin:0 0 8px;font-size:12.5px;line-height:1.5;color:#a0a0a5;">
          This code expires in <strong style="color:#f7f7f8;">10 minutes</strong> and can only be used once.
        </p>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#6b6b70;">
          If you didn't request this code, ignore this email. Never share your verification code with anyone.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

initFirebaseAdmin();

const app = express();
app.set("trust proxy", 1);
app.use(cors({ methods: ["GET", "POST", "OPTIONS"] }));
app.use(express.json({ limit: "16kb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "nexus-auth-server" });
});

app.post("/api/auth/email-otp/send", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (isRateLimited("otp-send", clientIp, OTP_SEND_RATE_MAX_REQUESTS)) {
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

  const usernameLower = username.toLowerCase();
  const emailHash = hashEmailKey(email);
  const db = admin.firestore();
  const otpRef = db.collection(OTP_COLLECTION).doc(emailHash);

  try {
    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      const { error, providers } = buildEmailExistsMessage(existingUser);
      res.status(409).json({
        error,
        code: "auth/email-already-in-use",
        providers,
      });
      return;
    } catch (lookupErr) {
      if (extractFirebaseErrorCode(lookupErr) !== "auth/user-not-found") {
        throw lookupErr;
      }
    }

    const [unameSnap, existingOtpSnap] = await Promise.all([
      db.collection("usernames").doc(usernameLower).get(),
      otpRef.get(),
    ]);

    if (unameSnap.exists) {
      res.status(409).json({
        error: `Username @${username} is already taken.`,
        code: "username-taken",
      });
      return;
    }

    const now = Date.now();
    if (existingOtpSnap.exists) {
      const resendAvailableAt = Number(existingOtpSnap.data()?.resendAvailableAt ?? 0);
      if (resendAvailableAt > now) {
        const retryAfterSecs = Math.max(1, Math.ceil((resendAvailableAt - now) / 1000));
        res.status(429).json({
          error: `Please wait ${retryAfterSecs}s before requesting another code.`,
          retryAfterSecs,
        });
        return;
      }
    }

    const otp = generateOtp();
    const salt = crypto.randomBytes(16).toString("hex");
    const otpHash = hashOtp(email, salt, otp);
    const expiresAt = now + OTP_TTL_MS;
    const resendAvailableAt = now + OTP_RESEND_COOLDOWN_MS;

    await otpRef.set({
      emailHash,
      usernameLower,
      salt,
      otpHash,
      expiresAt,
      resendAvailableAt,
      attempts: 0,
      verifyingUntil: 0,
      createdAt: now,
    });

    try {
      const { from, transporter } = createMailer();
      await transporter.sendMail({
        from,
        to: email,
        subject: "Your Nexus verification code",
        text: `Your Nexus verification code for @${username} (${email}) is: ${otp}\n\nThis code expires in 10 minutes and can only be used once. Never share this code with anyone.`,
        html: renderOtpEmailHtml(otp, email, username),
      });
    } catch (mailErr) {
      await otpRef.delete().catch(() => undefined);
      throw mailErr;
    }

    res.json({
      ok: true,
      email,
      expiresInSecs: Math.floor(OTP_TTL_MS / 1000),
      resendAfterSecs: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
      message: `Verification code sent to ${email}.`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to send verification code.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/auth/email-otp/verify", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (isRateLimited("otp-verify", clientIp, OTP_VERIFY_RATE_MAX_REQUESTS)) {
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
  const emailHash = hashEmailKey(email);
  const db = admin.firestore();
  const otpRef = db.collection(OTP_COLLECTION).doc(emailHash);
  const unameRef = db.collection("usernames").doc(usernameLower);

  type CheckOutcome =
    | { status: "ok" }
    | { status: "error"; http: number; error: string; code?: string };

  let createdUid: string | null = null;
  let lockAcquired = false;

  try {
    const check = await db.runTransaction<CheckOutcome>(async (tx) => {
      const [otpSnap, unameSnap] = await Promise.all([tx.get(otpRef), tx.get(unameRef)]);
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
      const expiresAt = Number(data.expiresAt ?? 0);
      const attempts = Number(data.attempts ?? 0);
      const verifyingUntil = Number(data.verifyingUntil ?? 0);
      const salt = String(data.salt ?? "");
      const storedHash = String(data.otpHash ?? "");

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
        };
      }

      const candidateHash = hashOtp(email, salt, otp);
      if (!safeEqualHex(storedHash, candidateHash)) {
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

      if (unameSnap.exists) {
        return {
          status: "error",
          http: 409,
          error: `Username @${username} was just taken. Go back and pick another username.`,
          code: "username-taken",
        };
      }

      tx.update(otpRef, { verifyingUntil: now + OTP_LOCK_MS });
      return { status: "ok" };
    });

    if (check.status === "error") {
      res.status(check.http).json({ error: check.error, code: check.code });
      return;
    }

    lockAcquired = true;

    try {
      const existingUser = await admin.auth().getUserByEmail(email);
      await otpRef.delete().catch(() => undefined);
      lockAcquired = false;
      const { error, providers } = buildEmailExistsMessage(existingUser);
      res.status(409).json({
        error,
        code: "auth/email-already-in-use",
        providers,
      });
      return;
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
    const serverNow = admin.firestore.FieldValue.serverTimestamp();

    await db.runTransaction(async (tx) => {
      const freshUnameSnap = await tx.get(unameRef);
      if (freshUnameSnap.exists) {
        const conflictErr = new Error(`Username @${username} was just taken. Go back and pick another username.`);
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

      tx.delete(otpRef);
    });

    lockAcquired = false;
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
    if (lockAcquired) {
      await otpRef.update({ verifyingUntil: 0 }).catch(() => undefined);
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

    const message = err instanceof Error ? err.message : "Failed to verify email and create account.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/auth/password-reset", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (isRateLimited("reset", clientIp, RESET_RATE_MAX_REQUESTS)) {
    res.status(429).json({ error: "Too many reset requests. Please try again in 15 minutes." });
    return;
  }

  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email)) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }

  try {
    await admin.auth().getUserByEmail(email);

    const firebaseLink = await admin.auth().generatePasswordResetLink(email, {
      url: ACTION_URL,
      handleCodeInApp: false,
    });
    const customLink = buildCustomActionLink(firebaseLink);
    const { from, transporter } = createMailer();

    await transporter.sendMail({
      from,
      to: email,
      subject: "Reset your Nexus password",
      text: `Reset your Nexus password by opening this link:\n\n${customLink}\n\nIf you didn't request this, you can safely ignore this email.`,
      html: renderResetEmailHtml(customLink, email),
    });

    res.json({
      ok: true,
      message: `Password reset email sent to ${email}.`,
    });
  } catch (err) {
    if (extractFirebaseErrorCode(err) === "auth/user-not-found") {
      res.status(404).json({
        error: "No account is registered with this email.",
      });
      return;
    }

    const message = err instanceof Error ? err.message : "Failed to send password reset email.";
    res.status(500).json({ error: message });
  }
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Nexus Auth server listening on port ${PORT}`);
  });
}

export default app;
