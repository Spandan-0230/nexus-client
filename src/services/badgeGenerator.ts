/**
 * Generates crisp 128×128 circular badge PNGs (Base64) for native Windows Toast notifications.
 *
 * Matches WhatsApp / Telegram / Discord Windows notification polish while keeping Nexus's
 * monochrome dark aesthetic:
 * - Friend DMs: circular graphite gradient avatar with sender initial + bottom-right Friends badge
 * - Group Chats (future-ready): circular dual-ring emblem with group initial + group badge
 * - Friend Requests / Updates: circular monochrome glyph badge (person+, check, send, x)
 * - System: crisp Nexus "N" emblem
 *
 * Cached in memory so each badge key is rendered at most once per session.
 */

import type { NotificationCategory } from "./notificationService";
import { registerLogoutHook } from "./authBridge";

export interface GeneratedBadge {
  key: string;
  pngBase64: string;
}

const BADGE_SIZE = 128;
const badgeCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 120;

registerLogoutHook(() => {
  badgeCache.clear();
});

// Subtle dark monochrome/slate tints so different senders are distinguishable at a glance
const AVATAR_PALETTES: Array<[string, string, string]> = [
  ["#24242b", "#141418", "#52525b"],
  ["#1f2429", "#111519", "#4a5562"],
  ["#26232a", "#141217", "#5c5368"],
  ["#212625", "#111514", "#4b5c58"],
  ["#272521", "#151411", "#615b4d"],
  ["#23232e", "#121218", "#53536b"],
];

function hashString(input: string): string {
  let h1 = 2166136261;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 16777619);
    h2 ^= code;
    h2 = Math.imul(h2, 2246822507);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function hashIndex(input: string, mod: number): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % mod;
}

function sanitizeKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56);
}

function cacheBadge(key: string, b64: string): void {
  if (badgeCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = badgeCache.keys().next().value;
    if (oldest) badgeCache.delete(oldest);
  }
  badgeCache.set(key, b64);
}

function drawNexusMark(ctx: CanvasRenderingContext2D, s: number): void {
  const xL = s * 0.29;
  const xR = s * 0.71;
  const yT = s * 0.27;
  const yB = s * 0.73;

  ctx.save();
  ctx.strokeStyle = "#f7f7fa";
  ctx.lineWidth = s * 0.135;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(xL, yB);
  ctx.lineTo(xL, yT);
  ctx.lineTo(xR, yB);
  ctx.lineTo(xR, yT);
  ctx.stroke();
  ctx.restore();
}

function drawCornerBadge(
  ctx: CanvasRenderingContext2D,
  s: number,
  kind: "friends" | "groups" | "request_in" | "request_ok" | "request_out" | "request_no"
): void {
  const cx = s * 0.80;
  const cy = s * 0.80;
  const r = s * 0.17;

  // Outer cutout ring matching dark toast surface
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r + s * 0.032, 0, Math.PI * 2);
  ctx.fillStyle = "#0a0a0c";
  ctx.fill();

  // Inner pill badge
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  if (kind === "request_ok") {
    ctx.fillStyle = "#22c55e";
  } else if (kind === "request_no") {
    ctx.fillStyle = "#52525b";
  } else if (kind === "groups") {
    ctx.fillStyle = "#e4e4e7";
  } else if (kind === "request_in") {
    ctx.fillStyle = "#f4f4f5";
  } else {
    ctx.fillStyle = "#2e2e36";
  }
  ctx.fill();

  ctx.lineWidth = s * 0.015;
  ctx.strokeStyle = "rgba(255,255,255,0.22)";
  ctx.stroke();

  // Crisp tiny vector glyph inside corner badge
  const darkGlyph = kind === "groups" || kind === "request_in";
  ctx.strokeStyle = darkGlyph ? "#0a0a0c" : "#f7f7fa";
  ctx.fillStyle = darkGlyph ? "#0a0a0c" : "#f7f7fa";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = s * 0.026;

  if (kind === "friends") {
    // Simple person head + shoulders glyph
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.24, r * 0.23, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy + r * 0.44, r * 0.44, Math.PI * 1.15, Math.PI * 1.85);
    ctx.stroke();
  } else if (kind === "groups") {
    // Two overlapping dots / people silhouette for group chats
    ctx.beginPath();
    ctx.arc(cx - r * 0.22, cy - r * 0.14, r * 0.18, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.22, cy - r * 0.14, r * 0.18, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.46, cy + r * 0.36);
    ctx.quadraticCurveTo(cx - r * 0.22, cy + r * 0.08, cx, cy + r * 0.34);
    ctx.quadraticCurveTo(cx + r * 0.22, cy + r * 0.08, cx + r * 0.46, cy + r * 0.36);
    ctx.stroke();
  } else if (kind === "request_in") {
    // Plus sign
    const arm = r * 0.36;
    ctx.beginPath();
    ctx.moveTo(cx - arm, cy);
    ctx.lineTo(cx + arm, cy);
    ctx.moveTo(cx, cy - arm);
    ctx.lineTo(cx, cy + arm);
    ctx.stroke();
  } else if (kind === "request_ok") {
    // Checkmark
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.36, cy + r * 0.02);
    ctx.lineTo(cx - r * 0.08, cy + r * 0.30);
    ctx.lineTo(cx + r * 0.40, cy - r * 0.26);
    ctx.stroke();
  } else if (kind === "request_no") {
    // X mark
    const arm = r * 0.28;
    ctx.beginPath();
    ctx.moveTo(cx - arm, cy - arm);
    ctx.lineTo(cx + arm, cy + arm);
    ctx.moveTo(cx + arm, cy - arm);
    ctx.lineTo(cx - arm, cy + arm);
    ctx.stroke();
  } else {
    // Outgoing arrow
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.32, cy);
    ctx.lineTo(cx + r * 0.30, cy);
    ctx.moveTo(cx + r * 0.04, cy - r * 0.28);
    ctx.lineTo(cx + r * 0.34, cy);
    ctx.lineTo(cx + r * 0.04, cy + r * 0.28);
    ctx.stroke();
  }

  ctx.restore();
}

export async function generateNotificationBadgeWithAvatar(opts: {
  category: NotificationCategory;
  senderName?: string;
  groupName?: string;
  avatarUrl?: string | null;
}): Promise<GeneratedBadge | null> {
  if (typeof document === "undefined") return null;
  const safeUrl =
    opts.avatarUrl &&
    opts.avatarUrl.length >= 32 &&
    opts.avatarUrl.length <= 80_000 &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(opts.avatarUrl)
      ? opts.avatarUrl
      : null;
  if (!safeUrl || opts.category === "system") {
    return generateNotificationBadge(opts);
  }

  const key = sanitizeKey(`v3_pfp_${opts.category}_${hashString(safeUrl)}`);
  const cached = badgeCache.get(key);
  if (cached) return { key, pngBase64: cached };

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = window.setTimeout(() => {
        el.onload = null;
        el.onerror = null;
        reject(new Error("decode timeout"));
      }, 5000);
      el.onload = () => {
        window.clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("decode failed"));
      };
      el.src = safeUrl;
    });
    if (
      img.naturalWidth <= 0 ||
      img.naturalHeight <= 0 ||
      img.naturalWidth > 4096 ||
      img.naturalHeight > 4096
    ) {
      return generateNotificationBadge(opts);
    }
    const canvas = document.createElement("canvas");
    canvas.width = BADGE_SIZE;
    canvas.height = BADGE_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return generateNotificationBadge(opts);

    const s = BADGE_SIZE;
    const half = s * 0.5;
    const r = s * 0.46;

    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, r, 0, Math.PI * 2);
    ctx.clip();
    if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return generateNotificationBadge(opts);
    }
    const scale = Math.max((r * 2) / img.naturalWidth, (r * 2) / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, half - dw / 2, half - dh / 2, dw, dh);
    ctx.restore();

    ctx.beginPath();
    ctx.arc(half, half, r, 0, Math.PI * 2);
    ctx.lineWidth = s * 0.025;
    ctx.strokeStyle = "rgba(255,255,255,0.28)";
    ctx.stroke();

    if (opts.category !== "message") {
      const cornerKind =
        opts.category === "group_message"
          ? "groups"
          : opts.category === "friend_request_received"
            ? "request_in"
            : opts.category === "friend_request_accepted"
              ? "request_ok"
              : opts.category === "friend_request_declined"
                ? "request_no"
                : "request_out";
      drawCornerBadge(ctx, s, cornerKind);
    }

    const dataUrl = canvas.toDataURL("image/png");
    const prefix = "data:image/png;base64,";
    if (!dataUrl.startsWith(prefix)) return generateNotificationBadge(opts);
    const pngBase64 = dataUrl.slice(prefix.length);
    cacheBadge(key, pngBase64);
    return { key, pngBase64 };
  } catch {
    return generateNotificationBadge(opts);
  }
}

export function generateNotificationBadge(opts: {
  category: NotificationCategory;
  senderName?: string;
  groupName?: string;
}): GeneratedBadge | null {
  if (typeof document === "undefined") return null;

  const isGroup = opts.category === "group_message";
  const labelSource = isGroup
    ? (opts.groupName || opts.senderName || "G").trim()
    : (opts.senderName || "N").replace(/^@+/, "").trim();
  const initial = (Array.from(labelSource)[0] || "N").toUpperCase();
  const colorSeed = isGroup ? opts.groupName || labelSource : opts.senderName || labelSource;
  const paletteIdx = hashIndex(colorSeed.toLowerCase() || "nexus", AVATAR_PALETTES.length);
  const key = sanitizeKey(`v2_${opts.category}_${initial}_${paletteIdx}`);

  const cached = badgeCache.get(key);
  if (cached) return { key, pngBase64: cached };

  try {
    const canvas = document.createElement("canvas");
    canvas.width = BADGE_SIZE;
    canvas.height = BADGE_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const s = BADGE_SIZE;
    const half = s * 0.5;
    const [topCol, botCol, ringCol] = AVATAR_PALETTES[paletteIdx];

    // Circular base avatar disc
    const grad = ctx.createLinearGradient(0, 0, s, s);
    if (opts.category === "system") {
      grad.addColorStop(0, "#141418");
      grad.addColorStop(1, "#060608");
    } else {
      grad.addColorStop(0, topCol);
      grad.addColorStop(1, botCol);
    }

    ctx.beginPath();
    ctx.arc(half, half, s * 0.46, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.lineWidth = isGroup ? s * 0.032 : s * 0.025;
    ctx.strokeStyle = opts.category === "system" ? "rgba(255,255,255,0.22)" : ringCol;
    ctx.stroke();

    if (isGroup) {
      // Subtle inner ring to visually distinguish Group Chats from 1:1 Friends
      ctx.beginPath();
      ctx.arc(half, half, s * 0.39, 0, Math.PI * 2);
      ctx.lineWidth = s * 0.012;
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.stroke();
    }

    if (opts.category === "system") {
      drawNexusMark(ctx, s);
    } else {
      ctx.fillStyle = "#f7f7fa";
      ctx.font = `700 ${Math.round(s * 0.44)}px "Inter", "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(initial, half, half + s * 0.025);

      if (opts.category !== "message") {
        const cornerKind =
          opts.category === "group_message"
            ? "groups"
            : opts.category === "friend_request_received"
              ? "request_in"
              : opts.category === "friend_request_accepted"
                ? "request_ok"
                : opts.category === "friend_request_declined"
                  ? "request_no"
                  : "request_out";
        drawCornerBadge(ctx, s, cornerKind);
      }
    }

    const dataUrl = canvas.toDataURL("image/png");
    const prefix = "data:image/png;base64,";
    if (!dataUrl.startsWith(prefix)) return null;
    const pngBase64 = dataUrl.slice(prefix.length);
    cacheBadge(key, pngBase64);
    return { key, pngBase64 };
  } catch {
    return null;
  }
}
