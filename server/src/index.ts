import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import admin from "firebase-admin";
import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";

dotenv.config();

const PORT = Number(process.env.PORT || 4000);
const ACTION_URL =
  process.env.FIREBASE_ACTION_URL ||
  "https://studio-9065238273-1cb46.firebaseapp.com/auth-action.html";

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(ip);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  if (entry.count >= RATE_MAX_REQUESTS) {
    return true;
  }
  entry.count += 1;
  return false;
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
  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:32px 16px;background-color:#000000;color:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;margin:0 auto;background-color:#0b0b0d;border:1px solid #26262a;border-radius:24px;">
    <tr>
      <td style="padding:32px 28px;">
        <div style="display:inline-block;padding:6px 14px;border-radius:999px;background-color:#ffffff;color:#0a0a0a;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:20px;">
          N · NEXUS ACCESS
        </div>
        <h1 style="margin:0 0 10px;font-size:22px;line-height:1.25;color:#f7f7f8;">Reset your password</h1>
        <p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#a0a0a5;">
          We received a request to reset the password for <strong style="color:#ffffff;">${recipientEmail}</strong>. Click below to choose a new password.
        </p>
        <a href="${resetLink}" style="display:inline-block;padding:13px 24px;border-radius:11px;background-color:#ffffff;color:#0a0a0a;font-size:14px;font-weight:700;text-decoration:none;">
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

initFirebaseAdmin();

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "nexus-auth-server" });
});

app.post("/api/auth/password-reset", async (req, res) => {
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  if (isRateLimited(clientIp)) {
    res.status(429).json({ error: "Too many reset requests. Please try again in 15 minutes." });
    return;
  }

  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  if (!email || !email.includes("@")) {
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
    const e = err as { code?: unknown; errorInfo?: { code?: unknown } } | null;
    const code = e ? String(e.code ?? e.errorInfo?.code ?? "") : "";
    if (code === "auth/user-not-found") {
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
