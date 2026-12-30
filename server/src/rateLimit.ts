import crypto from "node:crypto";
import admin from "firebase-admin";

const RATE_COLLECTION = "_rate_limits";
const MAX_FALLBACK_BUCKETS = 2000;
const UPSTASH_COOLDOWN_MS = 60_000;
const fallbackBuckets = new Map<string, { count: number; resetAt: number }>();
let upstashCooldownUntil = 0;
let upstashProbeInFlight = false;

function inMemoryLimited(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  if (fallbackBuckets.size >= MAX_FALLBACK_BUCKETS) {
    for (const [k, v] of fallbackBuckets.entries()) {
      if (now > v.resetAt) fallbackBuckets.delete(k);
    }
    // Bound memory even under floods of active unique IPs within the same window.
    while (fallbackBuckets.size >= MAX_FALLBACK_BUCKETS) {
      const oldest = fallbackBuckets.keys().next().value;
      if (!oldest) break;
      fallbackBuckets.delete(oldest);
    }
  }
  const entry = fallbackBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    fallbackBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  if (entry.count >= maxRequests) return true;
  entry.count += 1;
  return false;
}

/**
 * Distributed fixed-window rate limiter:
 * 1. Uses Upstash Redis REST atomically if UPSTASH_REDIS_REST_URL & UPSTASH_REDIS_REST_TOKEN are set.
 *    Trips a 60s circuit breaker on failure so outages/misconfig never stall every request.
 * 2. Otherwise persists counters in Firestore (_rate_limits, Admin-only under default-deny rules)
 *    so limits hold across Vercel serverless cold starts and multi-region instances.
 * 3. Degrades gracefully to process-local memory on transient storage errors.
 */
export async function checkDistributedRateLimit(
  scope: string,
  identifier: string,
  maxRequests: number,
  windowMs: number
): Promise<boolean> {
  const bucketHash = crypto
    .createHash("sha256")
    .update(`rl:${scope}:${identifier}`)
    .digest("hex")
    .slice(0, 32);
  const key = `${scope}:${bucketHash}`;

  // 1. Optional Upstash Redis REST backend (zero SDK bloat)
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim().replace(/\/+$/, "");
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const isProbingAfterCooldown = upstashCooldownUntil > 0;
  if (
    redisUrl &&
    redisToken &&
    Date.now() >= upstashCooldownUntil &&
    !(isProbingAfterCooldown && upstashProbeInFlight)
  ) {
    if (isProbingAfterCooldown) upstashProbeInFlight = true;
    try {
      const ttlSecs = Math.max(1, Math.ceil(windowMs / 1000));
      const res = await fetch(`${redisUrl}/pipeline`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${redisToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          ["INCR", `nexus:rl:${key}`],
          ["EXPIRE", `nexus:rl:${key}`, String(ttlSecs), "NX"],
        ]),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const json = (await res.json()) as Array<{ result?: number }>;
        const count = Number(json?.[0]?.result ?? 0);
        if (Number.isFinite(count) && count > 0) {
          upstashCooldownUntil = 0;
          return count > maxRequests;
        }
      }
      upstashCooldownUntil = Date.now() + UPSTASH_COOLDOWN_MS;
    } catch {
      upstashCooldownUntil = Date.now() + UPSTASH_COOLDOWN_MS;
      // Fall through to Firestore counter
    } finally {
      if (isProbingAfterCooldown) upstashProbeInFlight = false;
    }
  }

  // 2. Firestore atomic counter (works immediately with zero extra accounts/env vars)
  try {
    const db = admin.firestore();
    const ref = db.collection(RATE_COLLECTION).doc(bucketHash);
    const now = Date.now();
    const limited = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : undefined;
      const resetAt = Number(data?.resetAt ?? 0);
      const count = Number(data?.count ?? 0);
      if (!snap.exists || now > resetAt) {
        const nextResetAt = now + windowMs;
        tx.set(ref, {
          scope,
          count: 1,
          resetAt: nextResetAt,
          updatedAt: now,
          expireAt: admin.firestore.Timestamp.fromMillis(nextResetAt + 60_000),
        });
        return false;
      }
      if (count >= maxRequests) return true;
      const updatePayload: Record<string, unknown> = { count: count + 1, updatedAt: now };
      if (!data?.expireAt) {
        updatePayload.expireAt = admin.firestore.Timestamp.fromMillis(
          Math.max(resetAt, now) + 60_000
        );
      }
      tx.update(ref, updatePayload);
      return false;
    });
    return limited;
  } catch {
    return inMemoryLimited(key, maxRequests, windowMs);
  }
}
