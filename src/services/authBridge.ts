import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  EmailAuthProvider,
  GithubAuthProvider,
  GoogleAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  setPersistence,
  signInWithCredential,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updatePassword,
  updateProfile,
  type AuthCredential,
  type User,
} from "firebase/auth";
import {
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
  setDoc,
} from "firebase/firestore";
import { auth, db, firebaseConfig, githubProvider, googleProvider, isFirestoreAssertionError } from "../lib/firebase";

export interface QrSessionResponse {
  sessionId: string;
  secret?: string;
  qrPayload: string;
  expiresAtMs?: number;
  expiresInSecs: number;
}

export interface NexusUserProfile {
  uid: string;
  email: string;
  username: string;
  usernameLower: string;
  providers: string[];
  setupComplete: boolean;
}

export interface PendingDeletionInfo {
  email: string;
  username: string;
  purgeAt: number;
  requestedAt: number;
}

export type AuthFlowResult =
  | { status: "authenticated"; profile: NexusUserProfile; message: string }
  | { status: "needs_setup"; userEmail: string; suggestedName: string; providerLabel?: string }
  | { status: "needs_link"; userEmail: string; pendingProvider: "google" | "github" }
  | { status: "pending_deletion"; info: PendingDeletionInfo }
  | { status: "purged"; message: string };

export interface OtpDispatchResult {
  email: string;
  expiresInSecs: number;
  resendAfterSecs: number;
  message: string;
}

export class AuthApiError extends Error {
  status: number;
  code?: string;
  retryAfterSecs?: number;

  constructor(
    message: string,
    status: number,
    code?: string,
    retryAfterSecs?: number
  ) {
    super(message);
    this.name = "AuthApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_REGEX = /^[a-zA-Z0-9_]{3,20}$/;
const OTP_REGEX = /^\d{6}$/;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface NexusAndroidAuthBridge {
  isAvailable?: () => boolean;
  signInWithGoogle?: (webClientId: string, callbackId: string) => void;
  openCustomTab?: (url: string) => void;
}

interface NativeGoogleCallbackPayload {
  ok: boolean;
  idToken?: string;
  cancelled?: boolean;
  fallback?: boolean;
  error?: string;
}

declare global {
  interface Window {
    NexusAndroidAuth?: NexusAndroidAuthBridge;
    __nexusAndroidAuthCallback?: (
      callbackId: string,
      payload: NativeGoogleCallbackPayload
    ) => void;
  }
}

const GOOGLE_WEB_CLIENT_ID =
  import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID ||
  "802314776330-arqn1pc80e4ocelb6rgv0k75rd4uv3te.apps.googleusercontent.com";

function getAndroidAuthBridge(): NexusAndroidAuthBridge | null {
  if (typeof window === "undefined") return null;
  return window.NexusAndroidAuth ?? null;
}

const pendingNativeCallbacks = new Map<
  string,
  (payload: NativeGoogleCallbackPayload) => void
>();

function ensureNativeAuthCallbackDispatcher(): void {
  if (typeof window === "undefined") return;
  const existing = window.__nexusAndroidAuthCallback;
  if (existing && (existing as { __nexusAuthWrapped?: boolean }).__nexusAuthWrapped) return;
  const wrapped = ((callbackId: string, payload: NativeGoogleCallbackPayload) => {
    const handler = pendingNativeCallbacks.get(callbackId);
    if (handler) {
      pendingNativeCallbacks.delete(callbackId);
      handler(payload);
      return;
    }
    existing?.(callbackId, payload);
  }) as typeof window.__nexusAndroidAuthCallback & { __nexusAuthWrapped?: boolean };
  wrapped.__nexusAuthWrapped = true;
  window.__nexusAndroidAuthCallback = wrapped;
}

function tryNativeAndroidGoogleSignIn(): Promise<NativeGoogleCallbackPayload> {
  const bridge = getAndroidAuthBridge();
  if (!bridge?.signInWithGoogle) {
    return Promise.resolve({ ok: false, fallback: true });
  }
  ensureNativeAuthCallbackDispatcher();
  const callbackId = `g_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      if (pendingNativeCallbacks.has(callbackId)) {
        pendingNativeCallbacks.delete(callbackId);
        resolve({ ok: false, fallback: true, error: "Native Google sign-in timed out." });
      }
    }, 90000);

    pendingNativeCallbacks.set(callbackId, (payload) => {
      window.clearTimeout(timer);
      resolve(payload);
    });

    try {
      bridge.signInWithGoogle!(GOOGLE_WEB_CLIENT_ID, callbackId);
    } catch {
      window.clearTimeout(timer);
      pendingNativeCallbacks.delete(callbackId);
      resolve({ ok: false, fallback: true });
    }
  });
}

interface PendingOAuthLink {
  provider: "google" | "github";
  email: string;
  credential: AuthCredential;
}

let pendingOAuthLink: PendingOAuthLink | null = null;

export function clearPendingOAuthLink(): void {
  pendingOAuthLink = null;
}

export function validateEmailFormat(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (!email) return "Enter your email address.";
  if (email.length > 254 || !EMAIL_REGEX.test(email)) {
    return "Enter a valid email address (e.g., name@outlook.com).";
  }
  return null;
}

export function validateUsernameFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!USERNAME_REGEX.test(trimmed)) {
    return "Username must be 3–20 characters using letters, numbers, or underscores.";
  }
  return null;
}

export function validatePasswordStrength(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`;
  }
  return null;
}

export function evaluatePasswordStrength(password: string): {
  score: 0 | 1 | 2 | 3 | 4;
  label: "" | "Weak" | "Fair" | "Good" | "Strong";
} {
  if (!password) return { score: 0, label: "" };
  let score = 0;
  if (password.length >= MIN_PASSWORD_LENGTH) score += 1;
  if (password.length >= 12) score += 1;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score += 1;
  if (/\d/.test(password) || /[^a-zA-Z0-9]/.test(password)) score += 1;
  if (password.length < MIN_PASSWORD_LENGTH) score = Math.min(score, 1);

  const clamped = Math.min(4, Math.max(1, score)) as 1 | 2 | 3 | 4;
  const labels: Record<1 | 2 | 3 | 4, "Weak" | "Fair" | "Good" | "Strong"> = {
    1: "Weak",
    2: "Fair",
    3: "Good",
    4: "Strong",
  };
  return { score: clamped, label: labels[clamped] };
}

const INTERNAL_ERROR_RE =
  /Firebase:|auth\/|firestore|DOMException|OperationError|InvalidAccessError|SubtleCrypto|INTERNAL ASSERTION|\bca9\b|\bb815\b|\b0xda08\b|unexpected state|permission[- ]denied|insufficient permissions|missing or insufficient|googleapis|requires an index|unavailable|\be2ee\b|\bplaintext\b|TypeError|ReferenceError|SyntaxError|Failed to fetch|NetworkError|Load failed|XMLHttpRequest|callback port|HTTP \d{3}|\(\d{3}\)|\bstack\b|\bquota\b|invalid-argument/i;

export function toUserErrorMessage(
  err: unknown,
  fallback = "Something went wrong. Please try again."
): string {
  if (isFirestoreAssertionError(err)) {
    return "Secure sync connection was interrupted. Tap Reconnect to retry.";
  }
  if (typeof DOMException !== "undefined" && err instanceof DOMException) {
    return fallback;
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = String((err as { code: unknown }).code);
    // Preserve friendly server-authored provider guidance on AuthApiError (e.g., which
    // OAuth provider owns an existing email) instead of overwriting with generic Firebase text.
    if (err instanceof AuthApiError && code === "auth/email-already-in-use") {
      const apiMsg = err.message.trim();
      if (apiMsg && apiMsg.length <= 180 && !apiMsg.includes("\n") && !INTERNAL_ERROR_RE.test(apiMsg)) {
        return apiMsg;
      }
    }
    if (
      code.startsWith("auth/") ||
      code.startsWith("firestore/") ||
      code === "permission-denied" ||
      code === "unavailable" ||
      code === "deadline-exceeded" ||
      code === "unauthenticated" ||
      code === "not-found" ||
      code === "already-exists" ||
      code === "failed-precondition" ||
      code === "resource-exhausted"
    ) {
      return mapFirebaseError(err, fallback);
    }
  }
  const msg =
    typeof err === "string"
      ? err.trim()
      : err instanceof Error
        ? err.message.trim()
        : "";
  if (!msg || msg.length > 180 || msg.includes("\n")) {
    return fallback;
  }
  if (INTERNAL_ERROR_RE.test(msg) || (err instanceof Error && INTERNAL_ERROR_RE.test(err.name))) {
    return fallback;
  }
  return msg;
}

function mapFirebaseError(err: unknown, fallback = "Something went wrong. Please try again."): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = String((err as { code: unknown }).code);
    switch (code) {
      case "auth/invalid-email":
        return "Enter a valid email address.";
      case "auth/user-not-found":
      case "auth/wrong-password":
      case "auth/invalid-credential":
      case "auth/invalid-login-credentials":
        return "Invalid email or password.";
      case "auth/credential-already-in-use":
        return "This sign-in method is already linked to another Nexus account.";
      case "auth/user-disabled":
        return "This account has been disabled. Contact support if you think this is a mistake.";
      case "auth/email-already-in-use":
        return "An account with this email already exists.";
      case "auth/weak-password":
        return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
      case "auth/too-many-requests":
        return "Too many attempts. Please wait a moment and try again.";
      case "auth/network-request-failed":
        return "Network connection dropped while contacting Nexus authentication. Check your internet and try again.";
      case "auth/popup-closed-by-user":
      case "auth/cancelled-popup-request":
        return "Sign-in window was closed before completing.";
      case "auth/account-exists-with-different-credential":
        return "An account already exists with this email under another sign-in method.";
      case "auth/operation-not-allowed":
        return "This sign-in method is currently unavailable. Please try another option.";
      case "auth/popup-blocked":
        return "Popup was blocked. Allow popups for Nexus and try again.";
      case "auth/unauthorized-domain":
        return "Sign-in is temporarily unavailable. Please try again later.";
      case "auth/requires-recent-login":
        return "Please sign in again to finish setting your password.";
      case "permission-denied":
        return "You don't have permission for this action.";
      case "resource-exhausted":
        return "Service is busy right now. Please try again later.";
      case "unavailable":
      case "deadline-exceeded":
        return "Connection issue. Please try again when online.";
      case "not-found":
        return "This item is no longer available.";
      case "unauthenticated":
        return "Please sign in again and retry.";
      default:
        return fallback;
    }
  }
  if (typeof DOMException !== "undefined" && err instanceof DOMException) {
    return fallback;
  }
  if (err instanceof Error && err.message) {
    if (INTERNAL_ERROR_RE.test(err.message) || INTERNAL_ERROR_RE.test(err.name)) {
      return fallback;
    }
    return err.message;
  }
  return fallback;
}

function getFirebaseErrorCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : "";
}

async function retryOnNetworkError<T>(fn: () => Promise<T>): Promise<T> {
  const delays = [450, 900, 1500];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (getFirebaseErrorCode(err) !== "auth/network-request-failed" || attempt === delays.length) {
        throw err;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastErr;
}

async function fetchQrWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

export async function createQrSession(): Promise<QrSessionResponse> {
  if (!AUTH_API_URL) {
    throw new Error("QR login server is not configured.");
  }
  const resp = await fetchQrWithTimeout(`${AUTH_API_URL}/api/auth/qr/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceLabel:
        typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)
          ? "Windows Desktop"
          : typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent)
            ? "Mac Desktop"
            : "Nexus Desktop",
      platform: isTauriRuntime() ? "desktop" : "web",
    }),
  });
  const data = (await resp.json().catch(() => null)) as
    | (QrSessionResponse & { error?: string })
    | null;
  if (!resp.ok || !data?.sessionId || !data?.qrPayload) {
    throw new Error(data?.error || "QR service unavailable. Please try again.");
  }
  return data;
}

export async function claimQrSession(
  sessionId: string,
  secret: string
): Promise<
  | { status: "pending" }
  | { status: "expired" }
  | { status: "rate_limited" }
  | { status: "error" }
  | { status: "approved"; customToken: string; uid: string; username: string }
> {
  if (!AUTH_API_URL || !sessionId || !secret) return { status: "expired" };
  let resp: Response;
  try {
    resp = await fetchQrWithTimeout(`${AUTH_API_URL}/api/auth/qr/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, secret }),
    });
  } catch {
    return { status: "error" };
  }
  if (resp.status === 429) return { status: "rate_limited" };
  if (resp.status === 403 || resp.status === 404 || resp.status === 410) {
    return { status: "expired" };
  }
  if (!resp.ok) return { status: "error" };
  const data = (await resp.json().catch(() => null)) as
    | { status?: string; customToken?: string; uid?: string; username?: string }
    | null;
  if (data?.status === "approved" && typeof data.customToken === "string") {
    return {
      status: "approved",
      customToken: data.customToken,
      uid: data.uid || "",
      username: data.username || "",
    };
  }
  if (data?.status === "pending") return { status: "pending" };
  if (data?.status === "expired") return { status: "expired" };
  return { status: "error" };
}

export async function approveQrSession(
  sessionId: string,
  secret: string
): Promise<{ deviceLabel: string; platform: string }> {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in first to approve another device.");
  const idToken = await user.getIdToken();
  const resp = await fetchQrWithTimeout(`${AUTH_API_URL}/api/auth/qr/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ sessionId, secret }),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    deviceLabel?: string;
    platform?: string;
    error?: string;
  };
  if (!resp.ok) {
    throw new Error(data.error || "Could not approve QR sign-in.");
  }
  return {
    deviceLabel: data.deviceLabel || "Nexus Desktop",
    platform: data.platform || "desktop",
  };
}

export async function completeQrSignIn(customToken: string): Promise<AuthFlowResult> {
  activeAuthFlowDepth += 1;
  try {
    await ensurePersistence("local");
    const cred = await signInWithCustomToken(auth, customToken);
    const user = cred.user;
    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(user.uid);

    const deletionStatus = await checkPendingDeletionStatus(user, {
      force: true,
      timeoutMs: DELETION_CHECK_TIMEOUT_MS,
    });
    if (deletionStatus) {
      pendingOAuthLink = null;
      writeCachedProfile(null);
      hadAuthenticatedUser = false;
      clearLastAuthenticatedUid();
      await runLogoutHooks(user.uid);
      await boundedSignOut();
      return deletionStatus;
    }

    const profile = await fetchUserProfile(user.uid);
    const hasPassword = user.providerData.some((p) => p.providerId === "password");
    if (profile && profile.setupComplete && profile.username && hasPassword) {
      writeCachedProfile(profile);
      return {
        status: "authenticated",
        profile,
        message: `Signed in as @${profile.username}`,
      };
    }
    writeCachedProfile(null);
    return {
      status: "needs_setup",
      userEmail: user.email || "",
      suggestedName: (user.displayName || user.email?.split("@")[0] || "nexus_user")
        .replace(/[^a-zA-Z0-9_]/g, "_")
        .slice(0, 20),
    };
  } finally {
    activeAuthFlowDepth = Math.max(0, activeAuthFlowDepth - 1);
  }
}

export async function isUsernameAvailable(username: string): Promise<boolean> {
  const normalized = username.trim().toLowerCase();
  if (!USERNAME_REGEX.test(normalized)) return false;
  const snap = await getDoc(doc(db, "usernames", normalized));
  if (!snap.exists()) return true;
  const ownerUid = snap.data()?.uid as string | undefined;
  return Boolean(auth.currentUser && ownerUid === auth.currentUser.uid);
}

export interface PublicProfileIdentityKey {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

const PUBLIC_PROFILES_COLLECTION = "public_profiles";
const DELETION_STATUS_CACHE_TTL_MS = 30_000;
const DELETION_CHECK_LOGIN_WAIT_MS = 1_200;
const DELETION_CHECK_TIMEOUT_MS = 8_000;
const AUTH_API_TIMEOUT_MS = 15_000;

type PendingDeletionResult = Extract<
  AuthFlowResult,
  { status: "pending_deletion" | "purged" }
>;

type LogoutHook = (uid?: string) => void | Promise<void>;

const LAST_UID_KEY = "nexus_last_uid_v1";
let currentPersistenceMode: "local" | "session" | null = null;
let inFlightPersistence: { mode: "local" | "session"; promise: Promise<void> } | null = null;
let activeAuthFlowDepth = 0;
let hadAuthenticatedUser = false;
let lastAuthenticatedUid: string | null = null;

function rememberLastAuthenticatedUid(uid: string | null): void {
  lastAuthenticatedUid = uid;
  try {
    if (typeof localStorage === "undefined") return;
    if (uid) {
      localStorage.setItem(LAST_UID_KEY, uid);
    } else {
      localStorage.removeItem(LAST_UID_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function readStoredLastUid(): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(LAST_UID_KEY) : null;
  } catch {
    return null;
  }
}

function clearLastAuthenticatedUid(): void {
  rememberLastAuthenticatedUid(null);
}
let activeAuthStateListener: ((state: AuthFlowResult | null) => void) | null = null;
let lastDeletionCheckOk: { uid: string; at: number } | null = null;
let lastSyncedPublicProfileKey: string | null = null;
let lastSyncedIdentityPubKey: string | null = null;
const inFlightDeletionChecks = new Map<string, Promise<PendingDeletionResult | null>>();
const inFlightProfileFetches = new Map<string, Promise<NexusUserProfile | null>>();
const logoutHooks = new Set<LogoutHook>();

function logAuthTiming(step: string, startMs: number): void {
  if (!import.meta.env.DEV) return;
  const elapsed = Math.round(performance.now() - startMs);
  console.info(`[NexusAuth] ${step} (${elapsed}ms)`);
}

function ensurePersistence(mode: "local" | "session"): Promise<void> {
  if (currentPersistenceMode === mode) {
    return Promise.resolve();
  }
  if (inFlightPersistence && inFlightPersistence.mode === mode) {
    return inFlightPersistence.promise;
  }
  const target = mode === "local" ? browserLocalPersistence : browserSessionPersistence;
  const promise = setPersistence(auth, target)
    .then(() => {
      currentPersistenceMode = mode;
    })
    .catch((err) => {
      if (currentPersistenceMode === mode) {
        currentPersistenceMode = null;
      }
      throw err;
    })
    .finally(() => {
      if (inFlightPersistence?.promise === promise) {
        inFlightPersistence = null;
      }
    });
  inFlightPersistence = { mode, promise };
  return promise;
}

export function registerLogoutHook(hook: LogoutHook): () => void {
  logoutHooks.add(hook);
  return () => {
    logoutHooks.delete(hook);
  };
}

const LOGOUT_HOOKS_TIMEOUT_MS = 2_000;
const LOGOUT_SIGNOUT_TIMEOUT_MS = 2_000;

async function runLogoutHooks(uid?: string): Promise<void> {
  lastSyncedPublicProfileKey = null;
  lastSyncedIdentityPubKey = null;
  lastDeletionCheckOk = null;
  inFlightDeletionChecks.clear();
  inFlightProfileFetches.clear();
  if (logoutHooks.size === 0) return;
  const hooks = Array.from(logoutHooks);
  const allHooks = Promise.allSettled(
    hooks.map(async (hook) => {
      try {
        await hook(uid);
      } catch {
        // Never block logout or deletion redirect on cleanup hook failure
      }
    })
  );
  // Cap logout hook wait so offline Firestore/IDB operations never freeze logout;
  // sum of hooks + signOut timeouts stays strictly below App.tsx's 5000ms cap.
  let timer: number | null = null;
  try {
    await Promise.race([
      allHooks,
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, LOGOUT_HOOKS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
}

async function boundedSignOut(): Promise<void> {
  let timer: number | null = null;
  try {
    await Promise.race([
      signOut(auth),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, LOGOUT_SIGNOUT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Always complete local logout transition even if network signOut fails
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
}

function isValidIdentityKeyJwk(value: unknown): value is PublicProfileIdentityKey {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.kty === "EC" &&
    obj.crv === "P-256" &&
    typeof obj.x === "string" &&
    obj.x.length >= 32 &&
    obj.x.length <= 128 &&
    typeof obj.y === "string" &&
    obj.y.length >= 32 &&
    obj.y.length <= 128
  );
}

/**
 * Publishes strictly non-PII discovery fields to public_profiles/{uid}.
 * NEVER writes email or auth providers.
 */
export async function publishPublicProfile(
  uid: string,
  username: string,
  usernameLower?: string,
  identityPublicKeyJwk?: PublicProfileIdentityKey | null
): Promise<void> {
  const current = auth.currentUser;
  if (!current || current.uid !== uid) return;

  const trimmedUsername = username.trim();
  if (!USERNAME_REGEX.test(trimmedUsername)) return;
  const normalizedLower = (usernameLower || trimmedUsername).trim().toLowerCase();
  if (normalizedLower !== trimmedUsername.toLowerCase()) return;

  const validKey = isValidIdentityKeyJwk(identityPublicKeyJwk)
    ? {
        kty: "EC" as const,
        crv: "P-256" as const,
        x: identityPublicKeyJwk.x,
        y: identityPublicKeyJwk.y,
      }
    : undefined;

  const baseKey = `${uid}:${trimmedUsername}:${normalizedLower}`;
  const keySig = validKey ? `${validKey.x.slice(0, 12)}.${validKey.y.slice(0, 12)}` : null;
  if (keySig) {
    if (lastSyncedPublicProfileKey === baseKey && lastSyncedIdentityPubKey === keySig) return;
  } else if (lastSyncedPublicProfileKey === baseKey) {
    return;
  }

  const payload: Record<string, unknown> = {
    uid,
    username: trimmedUsername,
    usernameLower: normalizedLower,
    updatedAt: serverTimestamp(),
  };
  if (validKey) {
    payload.identityPubKey = validKey;
  }

  await setDoc(doc(db, PUBLIC_PROFILES_COLLECTION, uid), payload, { merge: true });
  lastSyncedPublicProfileKey = baseKey;
  if (keySig) {
    lastSyncedIdentityPubKey = keySig;
  }
}

async function forceSignOutForDeletion(
  uid: string,
  deletionState: PendingDeletionResult
): Promise<void> {
  pendingOAuthLink = null;
  writeCachedProfile(null);
  hadAuthenticatedUser = false;
  await runLogoutHooks(uid);
  await boundedSignOut();
  activeAuthStateListener?.(deletionState);
}

function enforcePendingDeletionInBackground(
  user: User,
  deletionPromise: Promise<PendingDeletionResult | null>
): void {
  void deletionPromise.then(async (deletionState) => {
    if (!deletionState) return;
    if (auth.currentUser?.uid !== user.uid) return;
    await forceSignOutForDeletion(user.uid, deletionState);
  });
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function fetchUserProfile(uid: string): Promise<NexusUserProfile | null> {
  const existing = inFlightProfileFetches.get(uid);
  if (existing) return existing;

  const task = (async (): Promise<NexusUserProfile | null> => {
    const snap = await getDoc(doc(db, "users", uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      uid: String(data.uid ?? uid),
      email: String(data.email ?? ""),
      username: String(data.username ?? ""),
      usernameLower: String(data.usernameLower ?? ""),
      providers: Array.isArray(data.providers) ? data.providers.map(String) : [],
      setupComplete: Boolean(data.setupComplete),
    };
  })().finally(() => {
    inFlightProfileFetches.delete(uid);
  });

  inFlightProfileFetches.set(uid, task);
  return task;
}

function getLinkedProviders(user: User): string[] {
  const ids = user.providerData
    .map((p) => p.providerId)
    .filter((id): id is string => Boolean(id));
  return Array.from(new Set(ids));
}

async function claimUsernameAndSaveProfile(
  user: User,
  rawUsername: string,
  extraProvider?: string
): Promise<NexusUserProfile> {
  const username = rawUsername.trim();
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);

  const usernameLower = username.toLowerCase();
  const email = (user.email ?? "").trim();
  if (!email) {
    throw new Error("Account email is missing from authentication provider.");
  }

  const providers = Array.from(
    new Set([...getLinkedProviders(user), ...(extraProvider ? [extraProvider] : [])])
  );

  await runTransaction(db, async (tx) => {
    const unameRef = doc(db, "usernames", usernameLower);
    const userRef = doc(db, "users", user.uid);
    const pubProfileRef = doc(db, PUBLIC_PROFILES_COLLECTION, user.uid);

    const [unameSnap, userSnap] = await Promise.all([
      tx.get(unameRef),
      tx.get(userRef),
    ]);

    if (unameSnap.exists() && unameSnap.data()?.uid !== user.uid) {
      throw new Error(`Username @${username} is already taken.`);
    }

    const existingCreatedAt = userSnap.exists() ? userSnap.data()?.createdAt : null;
    const prevUsernameLower = userSnap.exists()
      ? String(userSnap.data()?.usernameLower ?? "")
      : "";

    let oldUnameRef: ReturnType<typeof doc> | null = null;
    let canDeleteOldUname = false;
    if (prevUsernameLower && prevUsernameLower !== usernameLower) {
      oldUnameRef = doc(db, "usernames", prevUsernameLower);
      const oldUnameSnap = await tx.get(oldUnameRef);
      canDeleteOldUname = oldUnameSnap.exists() && oldUnameSnap.data()?.uid === user.uid;
    }

    if (oldUnameRef && canDeleteOldUname) {
      tx.delete(oldUnameRef);
    }

    if (!unameSnap.exists()) {
      tx.set(unameRef, {
        uid: user.uid,
        createdAt: serverTimestamp(),
      });
    }

    const nowTs = serverTimestamp();
    tx.set(userRef, {
      uid: user.uid,
      email,
      username,
      usernameLower,
      providers,
      setupComplete: true,
      createdAt: existingCreatedAt ?? nowTs,
      updatedAt: nowTs,
    });

    // Atomically publish non-PII discovery profile (merge preserves any existing identityPubKey)
    tx.set(
      pubProfileRef,
      {
        uid: user.uid,
        username,
        usernameLower,
        updatedAt: nowTs,
      },
      { merge: true }
    );
  });

  lastSyncedPublicProfileKey = `${user.uid}:${username}:${usernameLower}`;
  await updateProfile(user, { displayName: username }).catch(() => undefined);

  return {
    uid: user.uid,
    email,
    username,
    usernameLower,
    providers,
    setupComplete: true,
  };
}

function buildOAuthCredential(
  providerName: "google" | "github",
  idToken: string | null,
  accessToken: string | null
): AuthCredential | null {
  if (providerName === "github") {
    return accessToken ? GithubAuthProvider.credential(accessToken) : null;
  }
  if (!idToken && !accessToken) return null;
  return GoogleAuthProvider.credential(idToken ?? null, accessToken ?? null);
}

async function applyPendingOAuthLinkIfAny(
  user: User,
  existingProfile: NexusUserProfile | null
): Promise<{ profile: NexusUserProfile | null; linkedLabel: string | null }> {
  const pending = pendingOAuthLink;
  if (!pending) {
    return { profile: existingProfile, linkedLabel: null };
  }

  const userEmail = (user.email ?? "").trim().toLowerCase();
  const pendingEmail = pending.email.trim().toLowerCase();
  if (pendingEmail && userEmail && pendingEmail !== userEmail) {
    return { profile: existingProfile, linkedLabel: null };
  }

  const kept = pending;
  try {
    await linkWithCredential(user, kept.credential);
    pendingOAuthLink = null;
  } catch (linkErr) {
    const code =
      typeof linkErr === "object" && linkErr !== null && "code" in linkErr
        ? String((linkErr as { code: unknown }).code)
        : "";
    if (code === "auth/provider-already-linked") {
      pendingOAuthLink = null;
    } else if (
      code !== "auth/network-request-failed" &&
      code !== "unavailable" &&
      code !== "deadline-exceeded"
    ) {
      pendingOAuthLink = null;
      throw linkErr;
    } else {
      throw linkErr;
    }
  }

  const linkedLabel = kept.provider === "github" ? "GitHub" : "Google";
  if (existingProfile && existingProfile.setupComplete && existingProfile.username) {
    const synced = await claimUsernameAndSaveProfile(
      user,
      existingProfile.username,
      `${kept.provider}.com`
    );
    return { profile: synced, linkedLabel };
  }

  return { profile: existingProfile, linkedLabel };
}

export async function loginWithEmail(
  emailInput: string,
  password: string,
  rememberMe: boolean
): Promise<AuthFlowResult> {
  const email = emailInput.trim().toLowerCase();
  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  if (!password) throw new Error("Enter your password to continue.");

  activeAuthFlowDepth += 1;
  try {
    await ensurePersistence(rememberMe ? "local" : "session");
    const cred = await retryOnNetworkError(() =>
      signInWithEmailAndPassword(auth, email, password)
    );
    const user = cred.user;
    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(user.uid);

    const cached = !pendingOAuthLink ? readCachedProfile(user.uid) : null;
    const deletionPromise = checkPendingDeletionStatus(user, {
      force: true,
      timeoutMs: DELETION_CHECK_TIMEOUT_MS,
    });
    const profilePromise = fetchUserProfile(user.uid);

    if (cached) {
      // Persist immediately under the chosen mode (e.g. moving off localStorage on rememberMe=false).
      writeCachedProfile(cached);
      // Known active user on this device: enter instantly and enforce deletion status in background
      enforcePendingDeletionInBackground(user, deletionPromise);
      void profilePromise
        .then((fresh) => {
          if (auth.currentUser?.uid !== user.uid) return;
          if (fresh && fresh.setupComplete && fresh.username) {
            writeCachedProfile(fresh);
          }
        })
        .catch(() => undefined);
      return {
        status: "authenticated",
        profile: cached,
        message: `Signed in as @${cached.username}.`,
      };
    }

    const initialProfile = await profilePromise;
    const deletionRace = await raceWithTimeout(deletionPromise, DELETION_CHECK_LOGIN_WAIT_MS);
    if (!deletionRace.timedOut && deletionRace.value) {
      pendingOAuthLink = null;
      writeCachedProfile(null);
      hadAuthenticatedUser = false;
      await runLogoutHooks(user.uid);
      await signOut(auth).catch(() => undefined);
      return deletionRace.value;
    }
    if (deletionRace.timedOut) {
      enforcePendingDeletionInBackground(user, deletionPromise);
    }

    let profile: NexusUserProfile | null;
    let linkedLabel: string | null;
    try {
      const linkedRes = await applyPendingOAuthLinkIfAny(user, initialProfile);
      profile = linkedRes.profile;
      linkedLabel = linkedRes.linkedLabel;
    } catch (linkErr) {
      // Never leave auth.currentUser silently signed in while displaying an error on LoginCard.
      writeCachedProfile(null);
      hadAuthenticatedUser = false;
      clearLastAuthenticatedUid();
      await runLogoutHooks(user.uid);
      await boundedSignOut();
      throw linkErr;
    }

    if (!profile || !profile.setupComplete || !profile.username) {
      writeCachedProfile(null);
      return {
        status: "needs_setup",
        userEmail: user.email ?? email,
        suggestedName: (user.displayName ?? email.split("@")[0] ?? "")
          .replace(/[^a-zA-Z0-9_]/g, "")
          .slice(0, 20),
        providerLabel: linkedLabel ?? undefined,
      };
    }

    writeCachedProfile(profile);
    return {
      status: "authenticated",
      profile,
      message: linkedLabel
        ? `Signed in and linked ${linkedLabel} to @${profile.username}.`
        : `Signed in as @${profile.username}.`,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  } finally {
    activeAuthFlowDepth = Math.max(0, activeAuthFlowDepth - 1);
  }
}

async function postAuthApi<T extends Record<string, unknown>>(
  endpoint: string,
  body: Record<string, unknown>,
  bearerToken?: string,
  timeoutMs = AUTH_API_TIMEOUT_MS
): Promise<T> {
  if (!AUTH_API_URL) {
    throw new AuthApiError(
      "Authentication server URL is not configured.",
      0,
      "missing-api-url"
    );
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${AUTH_API_URL}${endpoint}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new AuthApiError(
        "Nexus verification server timed out. Please try again.",
        0,
        "timeout"
      );
    }
    throw new AuthApiError(
      "Could not reach the Nexus verification server. Check your internet connection and try again.",
      0,
      "network-error"
    );
  } finally {
    window.clearTimeout(timeoutId);
  }

  const payload = (await response.json().catch(() => ({}))) as T & {
    ok?: boolean;
    error?: string;
    code?: string;
    retryAfterSecs?: number;
  };

  if (response.ok && payload.ok !== false) {
    return payload;
  }

  if (response.status === 404 && !payload.error) {
    throw new AuthApiError(
      "This service is temporarily unavailable. Please try again in a moment.",
      404,
      "endpoint-not-deployed"
    );
  }

  throw new AuthApiError(
    payload.error || "Request failed. Please try again.",
    response.status,
    payload.code,
    typeof payload.retryAfterSecs === "number" ? payload.retryAfterSecs : undefined
  );
}

function checkPendingDeletionStatus(
  user: User,
  opts?: { force?: boolean; timeoutMs?: number }
): Promise<PendingDeletionResult | null> {
  if (!AUTH_API_URL) return Promise.resolve(null);

  if (
    !opts?.force &&
    lastDeletionCheckOk &&
    lastDeletionCheckOk.uid === user.uid &&
    Date.now() - lastDeletionCheckOk.at < DELETION_STATUS_CACHE_TTL_MS
  ) {
    return Promise.resolve(null);
  }

  const existing = inFlightDeletionChecks.get(user.uid);
  if (existing) return existing;

  const task = (async (): Promise<PendingDeletionResult | null> => {
    try {
      const idToken = await user.getIdToken();
      const payload = await postAuthApi<{
        ok: boolean;
        status: "active" | "pending_deletion" | "purged" | "purging";
        email?: string;
        username?: string;
        purgeAt?: number;
        requestedAt?: number;
      }>(
        "/api/auth/account/status",
        {},
        idToken,
        opts?.timeoutMs ?? DELETION_CHECK_TIMEOUT_MS
      );

      if (payload.status === "pending_deletion" && payload.purgeAt) {
        lastDeletionCheckOk = null;
        return {
          status: "pending_deletion",
          info: {
            email: payload.email || user.email || "",
            username: payload.username || user.displayName || "",
            purgeAt: payload.purgeAt,
            requestedAt: payload.requestedAt || Date.now(),
          },
        };
      }

      if (payload.status === "purging") {
        lastDeletionCheckOk = null;
        return {
          status: "purged",
          message: "This account is currently completing permanent deletion. Please try again shortly.",
        };
      }

      if (payload.status === "purged") {
        lastDeletionCheckOk = null;
        return {
          status: "purged",
          message: "This account was permanently deleted after the 7-day grace period.",
        };
      }

      lastDeletionCheckOk = { uid: user.uid, at: Date.now() };
      return null;
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 409 && err.code === "account-purging") {
        lastDeletionCheckOk = null;
        return {
          status: "purged",
          message: "This account is currently completing permanent deletion. Please try again shortly.",
        };
      }
      return null;
    }
  })().finally(() => {
    inFlightDeletionChecks.delete(user.uid);
  });

  inFlightDeletionChecks.set(user.uid, task);
  return task;
}

export async function requestAccountDeletionOtp(
  password: string
): Promise<OtpDispatchResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Your session expired. Please sign in again.");
  }
  if (!password) {
    throw new Error("Enter your current password to continue.");
  }

  const idToken = await user.getIdToken();
  const payload = await postAuthApi<{
    ok: boolean;
    email?: string;
    expiresInSecs?: number;
    resendAfterSecs?: number;
    message?: string;
  }>("/api/auth/account/delete/send-otp", { password }, idToken);

  const fallbackEmail = user.email || "";
  return {
    email: payload.email || fallbackEmail,
    expiresInSecs: Number(payload.expiresInSecs ?? 600),
    resendAfterSecs: Number(payload.resendAfterSecs ?? 45),
    message: payload.message || `Deletion verification code sent to ${fallbackEmail}.`,
  };
}

export async function confirmAccountDeletion(
  password: string,
  otpInput: string
): Promise<{ purgeAt: number; message: string }> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Your session expired. Please sign in again.");
  }
  if (!password) {
    throw new Error("Enter your current password.");
  }
  const otp = otpInput.replace(/\s+/g, "");
  if (!OTP_REGEX.test(otp)) {
    throw new Error("Enter the 6-digit verification code sent to your email.");
  }

  const idToken = await user.getIdToken();
  const payload = await postAuthApi<{
    ok: boolean;
    purgeAt: number;
    message?: string;
  }>("/api/auth/account/delete/confirm", { password, otp }, idToken);

  pendingOAuthLink = null;
  writeCachedProfile(null);
  hadAuthenticatedUser = false;
  await runLogoutHooks(user.uid);
  await signOut(auth).catch(() => undefined);

  return {
    purgeAt: payload.purgeAt,
    message:
      payload.message ||
      "Account scheduled for deletion. You have 7 days to recover it before permanent removal.",
  };
}

export async function requestAccountRecoveryOtp(
  emailInput: string,
  password: string
): Promise<OtpDispatchResult & { alreadyActive?: boolean }> {
  const email = emailInput.trim().toLowerCase();
  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  if (!password) throw new Error("Enter your account password.");

  const payload = await postAuthApi<{
    ok: boolean;
    alreadyActive?: boolean;
    email?: string;
    expiresInSecs?: number;
    resendAfterSecs?: number;
    message?: string;
  }>("/api/auth/account/recover/send-otp", { email, password });

  return {
    alreadyActive: Boolean(payload.alreadyActive),
    email: payload.email || email,
    expiresInSecs: Number(payload.expiresInSecs ?? 600),
    resendAfterSecs: Number(payload.resendAfterSecs ?? 45),
    message: payload.message || `Recovery code sent to ${email}.`,
  };
}

export async function confirmAccountRecovery(
  emailInput: string,
  password: string,
  otpInput: string,
  rememberMe = true
): Promise<AuthFlowResult> {
  const email = emailInput.trim().toLowerCase();
  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  if (!password) throw new Error("Enter your account password.");
  const otp = otpInput.replace(/\s+/g, "");
  if (!OTP_REGEX.test(otp)) {
    throw new Error("Enter the 6-digit recovery code sent to your email.");
  }

  const payload = await postAuthApi<{
    ok: boolean;
    message?: string;
  }>("/api/auth/account/recover/confirm", { email, password, otp });

  activeAuthFlowDepth += 1;
  try {
    await ensurePersistence(rememberMe ? "local" : "session");
    const cred = await retryOnNetworkError(() =>
      signInWithEmailAndPassword(auth, email, password)
    );
    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(cred.user.uid);
    lastDeletionCheckOk = { uid: cred.user.uid, at: Date.now() };
    const profile = await fetchUserProfile(cred.user.uid);
    if (!profile || !profile.setupComplete || !profile.username) {
      writeCachedProfile(null);
      return {
        status: "needs_setup",
        userEmail: cred.user.email ?? email,
        suggestedName: (cred.user.displayName ?? email.split("@")[0] ?? "")
          .replace(/[^a-zA-Z0-9_]/g, "")
          .slice(0, 20),
      };
    }

    writeCachedProfile(profile);
    return {
      status: "authenticated",
      profile,
      message: payload.message || `Welcome back! @${profile.username} has been recovered.`,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  } finally {
    activeAuthFlowDepth = Math.max(0, activeAuthFlowDepth - 1);
  }
}

export async function requestEmailRegistrationOtp(
  emailInput: string,
  usernameInput: string,
  password: string,
  confirmPassword: string
): Promise<OtpDispatchResult> {
  const email = emailInput.trim().toLowerCase();
  const username = usernameInput.trim();

  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);
  const passErr = validatePasswordStrength(password);
  if (passErr) throw new Error(passErr);
  if (password !== confirmPassword) {
    throw new Error("Passwords do not match.");
  }

  const available = await isUsernameAvailable(username);
  if (!available) {
    throw new Error(`Username @${username} is already taken.`);
  }

  return resendEmailRegistrationOtp(email, username);
}

export async function resendEmailRegistrationOtp(
  emailInput: string,
  usernameInput: string
): Promise<OtpDispatchResult> {
  const email = emailInput.trim().toLowerCase();
  const username = usernameInput.trim();

  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);

  const payload = await postAuthApi<{
    ok: boolean;
    email?: string;
    expiresInSecs?: number;
    resendAfterSecs?: number;
    message?: string;
  }>("/api/auth/email-otp/send", { email, username });

  return {
    email: payload.email || email,
    expiresInSecs: Number(payload.expiresInSecs ?? 600),
    resendAfterSecs: Number(payload.resendAfterSecs ?? 45),
    message: payload.message || `Verification code sent to ${email}.`,
  };
}

export async function verifyEmailOtpAndCreateAccount(
  emailInput: string,
  usernameInput: string,
  otpInput: string,
  password: string,
  rememberMe = true
): Promise<AuthFlowResult> {
  const email = emailInput.trim().toLowerCase();
  const username = usernameInput.trim();
  const otp = otpInput.replace(/\s+/g, "");

  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);
  if (!OTP_REGEX.test(otp)) {
    throw new Error("Enter the 6-digit verification code sent to your email.");
  }
  const passErr = validatePasswordStrength(password);
  if (passErr) throw new Error(passErr);

  const payload = await postAuthApi<{
    ok: boolean;
    profile: NexusUserProfile;
    message?: string;
  }>("/api/auth/email-otp/verify", {
    email,
    username,
    otp,
    password,
  });

  activeAuthFlowDepth += 1;
  try {
    await ensurePersistence(rememberMe ? "local" : "session");
    await retryOnNetworkError(() => signInWithEmailAndPassword(auth, email, password));
    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(payload.profile.uid);
    lastDeletionCheckOk = { uid: payload.profile.uid, at: Date.now() };
    lastSyncedPublicProfileKey = `${payload.profile.uid}:${payload.profile.username}:${payload.profile.usernameLower}`;
    writeCachedProfile(payload.profile);
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  } finally {
    activeAuthFlowDepth = Math.max(0, activeAuthFlowDepth - 1);
  }

  return {
    status: "authenticated",
    profile: payload.profile,
    message: payload.message || `Account @${payload.profile.username} verified and created.`,
  };
}

async function signInWithOAuthProvider(
  providerName: "google" | "github"
): Promise<AuthFlowResult> {
  const label = providerName === "github" ? "GitHub" : "Google";
  const flowStart = performance.now();
  // Fire persistence setup in parallel with picker/browser launch so it adds 0ms to click latency
  const persistenceTask = ensurePersistence("local");
  activeAuthFlowDepth += 1;

  try {
    let user: User | null = null;
    let desktopCredential: AuthCredential | null = null;

    if (isTauriRuntime()) {
      const androidBridge = getAndroidAuthBridge();
      let usedNativeGoogle = false;

      // On Android, prefer native Google Credential Manager account picker (no browser)
      if (providerName === "google" && androidBridge?.signInWithGoogle) {
        const nativeRes = await tryNativeAndroidGoogleSignIn();
        logAuthTiming("google:native-credential", flowStart);
        if (nativeRes.ok && nativeRes.idToken) {
          desktopCredential = GoogleAuthProvider.credential(nativeRes.idToken);
          usedNativeGoogle = true;
        } else if (nativeRes.cancelled) {
          throw new Error("Sign-in cancelled.");
        }
        // If native picker is unavailable/no credential, fall back to Chrome Custom Tab
      }

      if (!usedNativeGoogle) {
        const useCustomTab = Boolean(androidBridge?.openCustomTab);
        const unlisten = useCustomTab
          ? await listen<string>("nexus-open-auth-url", (event) => {
              if (typeof event.payload === "string") {
                androidBridge?.openCustomTab?.(event.payload);
              }
            })
          : null;

        let tokens: {
          idToken: string | null;
          accessToken: string | null;
          conflictProvider: string | null;
          linkEmail: string | null;
        };

        try {
          tokens = await invoke<{
            idToken: string | null;
            accessToken: string | null;
            conflictProvider: string | null;
            linkEmail: string | null;
          }>("start_oauth_browser_auth", {
            provider: providerName,
            apiKey: firebaseConfig.apiKey,
            authDomain: firebaseConfig.authDomain,
            useCustomTab,
          });
        } catch (invokeErr) {
          const raw = invokeErr instanceof Error ? invokeErr.message : String(invokeErr ?? "");
          if (/cancel/i.test(raw)) {
            throw new Error("Sign-in cancelled.");
          }
          if (/timed?\s*out/i.test(raw)) {
            throw new Error("Sign-in timed out. Please try again.");
          }
          throw new Error("Could not complete browser sign-in. Please try again.");
        } finally {
          unlisten?.();
        }
        logAuthTiming(`${providerName}:oauth-browser-tokens`, flowStart);

        desktopCredential = buildOAuthCredential(
          providerName,
          tokens.idToken,
          tokens.accessToken
        );

        if (tokens.conflictProvider) {
          const conflictEmail = tokens.linkEmail ?? "";
          if (desktopCredential) {
            pendingOAuthLink = {
              provider: providerName,
              email: conflictEmail,
              credential: desktopCredential,
            };
            return {
              status: "needs_link",
              userEmail: conflictEmail,
              pendingProvider: providerName,
            };
          }
          throw new Error(
            `An account already exists${conflictEmail ? ` for ${conflictEmail}` : ""} under another sign-in method. Sign in with your existing method instead.`
          );
        }
      }

      if (!desktopCredential) {
        throw new Error(`${label} sign-in did not return sign-in details.`);
      }

      await persistenceTask;

      try {
        const cred = await retryOnNetworkError(() =>
          signInWithCredential(auth, desktopCredential!)
        );
        user = cred.user;
        logAuthTiming(`${providerName}:firebase-credential`, flowStart);
      } catch (credErr) {
        const code =
          typeof credErr === "object" && credErr !== null && "code" in credErr
            ? String((credErr as { code: unknown }).code)
            : "";
        if (code === "auth/account-exists-with-different-credential") {
          const emailFromErr = String(
            (credErr as { customData?: { email?: unknown } })?.customData?.email ?? ""
          );
          pendingOAuthLink = {
            provider: providerName,
            email: emailFromErr,
            credential: desktopCredential,
          };
          return {
            status: "needs_link",
            userEmail: emailFromErr,
            pendingProvider: providerName,
          };
        }
        throw credErr;
      }
    } else {
      await persistenceTask;
      try {
        const cred = await signInWithPopup(
          auth,
          providerName === "github" ? githubProvider : googleProvider
        );
        user = cred.user;
        logAuthTiming(`${providerName}:firebase-popup`, flowStart);
      } catch (popupErr) {
        const code =
          typeof popupErr === "object" && popupErr !== null && "code" in popupErr
            ? String((popupErr as { code: unknown }).code)
            : "";
        if (code === "auth/account-exists-with-different-credential") {
          const pendingCred =
            providerName === "github"
              ? GithubAuthProvider.credentialFromError(popupErr as never)
              : GoogleAuthProvider.credentialFromError(popupErr as never);
          const emailFromErr = String(
            (popupErr as { customData?: { email?: unknown } })?.customData?.email ?? ""
          );
          if (pendingCred) {
            pendingOAuthLink = {
              provider: providerName,
              email: emailFromErr,
              credential: pendingCred,
            };
            return {
              status: "needs_link",
              userEmail: emailFromErr,
              pendingProvider: providerName,
            };
          }
        }
        throw popupErr;
      }
    }

    if (!user) {
      throw new Error(`${label} authentication did not complete.`);
    }
    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(user.uid);

    const hasPasswordLinked = user.providerData.some(
      (provider) => provider.providerId === "password"
    );
    const cached = !pendingOAuthLink && hasPasswordLinked ? readCachedProfile(user.uid) : null;

    // Launch deletion status check and profile fetch concurrently (never sequentially!)
    const deletionPromise = checkPendingDeletionStatus(user, {
      force: true,
      timeoutMs: DELETION_CHECK_TIMEOUT_MS,
    });
    const profilePromise = fetchUserProfile(user.uid);

    if (cached) {
      writeCachedProfile(cached);
      // Returning active user on this device: unlock UI immediately, enforce deletion check in background
      enforcePendingDeletionInBackground(user, deletionPromise);
      void profilePromise
        .then((fresh) => {
          if (auth.currentUser?.uid !== user.uid) return;
          if (fresh && fresh.setupComplete && fresh.username) {
            writeCachedProfile(fresh);
          }
        })
        .catch(() => undefined);
      logAuthTiming(`${providerName}:ready-cached`, flowStart);
      return {
        status: "authenticated",
        profile: cached,
        message: `Signed in as @${cached.username}.`,
      };
    }

    const initialProfile = await profilePromise;
    logAuthTiming(`${providerName}:profile-fetched`, flowStart);

    // Wait briefly so warm Vercel catches pending deletion synchronously before Dashboard mounts;
    // on cold start (>1.2s), proceed and keep enforcing deletion status in the background.
    const deletionRace = await raceWithTimeout(deletionPromise, DELETION_CHECK_LOGIN_WAIT_MS);
    if (!deletionRace.timedOut && deletionRace.value) {
      pendingOAuthLink = null;
      writeCachedProfile(null);
      hadAuthenticatedUser = false;
      await runLogoutHooks(user.uid);
      await signOut(auth).catch(() => undefined);
      return deletionRace.value;
    }
    if (deletionRace.timedOut) {
      enforcePendingDeletionInBackground(user, deletionPromise);
    }

    let profile: NexusUserProfile | null;
    let linkedLabel: string | null;
    try {
      const linkedRes = await applyPendingOAuthLinkIfAny(user, initialProfile);
      profile = linkedRes.profile;
      linkedLabel = linkedRes.linkedLabel;
    } catch (linkErr) {
      // Never leave auth.currentUser silently signed in while displaying an error on LoginCard.
      writeCachedProfile(null);
      hadAuthenticatedUser = false;
      clearLastAuthenticatedUid();
      await runLogoutHooks(user.uid);
      await boundedSignOut();
      throw linkErr;
    }
    const updatedHasPassword = user.providerData.some(
      (provider) => provider.providerId === "password"
    );

    if (profile && profile.setupComplete && profile.username && updatedHasPassword) {
      writeCachedProfile(profile);
      logAuthTiming(`${providerName}:ready`, flowStart);
      return {
        status: "authenticated",
        profile,
        message: linkedLabel
          ? `Signed in and linked ${linkedLabel} to @${profile.username}.`
          : `Signed in as @${profile.username}.`,
      };
    }

    writeCachedProfile(null);
    const baseSuggestion = (profile?.username || user.displayName || user.email?.split("@")[0] || "")
      .replace(/[^a-zA-Z0-9_]/g, "")
      .slice(0, 20);

    return {
      status: "needs_setup",
      userEmail: user.email ?? "",
      suggestedName: baseSuggestion,
      providerLabel: label,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  } finally {
    activeAuthFlowDepth = Math.max(0, activeAuthFlowDepth - 1);
  }
}

export async function cancelBrowserOAuth(): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("cancel_oauth_browser_auth").catch(() => undefined);
  }
}

export async function signInWithGoogle(): Promise<AuthFlowResult> {
  return signInWithOAuthProvider("google");
}

export async function signInWithGitHub(): Promise<AuthFlowResult> {
  return signInWithOAuthProvider("github");
}

export async function completeOAuthSetup(
  usernameInput: string,
  password: string,
  confirmPassword: string
): Promise<AuthFlowResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Your sign-in session expired. Please sign in again.");
  }

  const username = usernameInput.trim();
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);

  const passErr = validatePasswordStrength(password);
  if (passErr) throw new Error(passErr);
  if (password !== confirmPassword) {
    throw new Error("Passwords do not match.");
  }

  try {
    const available = await isUsernameAvailable(username);
    if (!available) {
      throw new Error(`Username @${username} is already taken.`);
    }

    const email = user.email;
    if (!email) {
      throw new Error(
        "Your sign-in provider did not return an email address. Make sure your account email is visible and verified, then try again."
      );
    }

    const alreadyHasPassword = user.providerData.some(
      (provider) => provider.providerId === "password"
    );

    if (!alreadyHasPassword) {
      const credential = EmailAuthProvider.credential(email, password);
      try {
        await linkWithCredential(user, credential);
      } catch (linkErr) {
        const code =
          typeof linkErr === "object" && linkErr !== null && "code" in linkErr
            ? String((linkErr as { code: unknown }).code)
            : "";
        if (code !== "auth/provider-already-linked") {
          throw linkErr;
        }
      }
    }

    const profile = await claimUsernameAndSaveProfile(user, username, "password");
    writeCachedProfile(profile);
    return {
      status: "authenticated",
      profile,
      message: `All cleared! @${profile.username} is ready.`,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

export const completeGoogleSetup = completeOAuthSetup;

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/$/, "");

export async function sendPasswordReset(emailInput: string): Promise<string> {
  const email = emailInput.trim().toLowerCase();
  const emailErr = validateEmailFormat(email);
  if (emailErr) throw new Error(emailErr);

  if (AUTH_API_URL) {
    try {
      const payload = await postAuthApi<{
        ok?: boolean;
        message?: string;
      }>("/api/auth/password-reset", { email });
      return payload.message || `Password reset email sent to ${email}.`;
    } catch (err) {
      if (!(err instanceof AuthApiError && err.code === "network-error")) {
        throw err;
      }
    }
  }

  try {
    await sendPasswordResetEmail(auth, email, {
      url: `https://${firebaseConfig.authDomain}/auth-action.html`,
      handleCodeInApp: false,
    });
    return `Password reset email sent to ${email}.`;
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

export function currentUserHasPassword(): boolean {
  const user = auth.currentUser;
  if (!user) return false;
  return user.providerData.some((p) => p.providerId === "password");
}

async function reauthenticateCurrentUser(password: string): Promise<User> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error("You must be signed in to verify your password.");
  }
  if (!currentUserHasPassword()) {
    throw new Error(
      "No password is set on this account yet. Use 'Send Password Reset Email' to create one first."
    );
  }
  if (!password) {
    throw new Error("Enter your current password to continue.");
  }
    try {
      const cred = EmailAuthProvider.credential(user.email, password);
      await reauthenticateWithCredential(user, cred);
      return user;
    } catch (err) {
      const code = getFirebaseErrorCode(err);
      if (
        code === "auth/wrong-password" ||
        code === "auth/invalid-credential" ||
        code === "auth/invalid-login-credentials"
      ) {
        // Reload once in case email changed on another device.
        await user.reload().catch(() => undefined);
        const freshEmail = auth.currentUser?.email;
        if (freshEmail && freshEmail !== user.email) {
          const retryCred = EmailAuthProvider.credential(freshEmail, password);
          await reauthenticateWithCredential(auth.currentUser!, retryCred);
          return auth.currentUser!;
        }
        throw new Error("Incorrect current password.");
      }
      throw new Error(mapFirebaseError(err));
    }
}

export async function changeUsernameWithPassword(
  newUsernameRaw: string,
  currentPassword: string
): Promise<NexusUserProfile> {
  const newUsername = newUsernameRaw.trim();
  const formatErr = validateUsernameFormat(newUsername);
  if (formatErr) throw new Error(formatErr);
  const newLower = newUsername.toLowerCase();

  const user = await reauthenticateCurrentUser(currentPassword);

  const updatedProfile = await runTransaction(db, async (tx) => {
    const userRef = doc(db, "users", user.uid);
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists()) {
      throw new Error("Account profile could not be loaded.");
    }
    const existing = userSnap.data();
    const oldUsername = String(existing.username ?? "");
    const oldLower = String(existing.usernameLower ?? oldUsername.toLowerCase());

    if (oldUsername === newUsername) {
      throw new Error("That is already your current username.");
    }

    const newUnameRef = doc(db, "usernames", newLower);
    const newUnameSnap = await tx.get(newUnameRef);
    if (newUnameSnap.exists() && newUnameSnap.data()?.uid !== user.uid) {
      throw new Error(`@${newUsername} is already taken. Try another username.`);
    }

    const pubRef = doc(db, PUBLIC_PROFILES_COLLECTION, user.uid);
    const pubSnap = await tx.get(pubRef);
    const existingPubKey = pubSnap.exists() ? pubSnap.data()?.identityPubKey : undefined;

    let oldUnameRef: ReturnType<typeof doc> | null = null;
    let canDeleteOldUname = false;
    if (oldLower && oldLower !== newLower) {
      oldUnameRef = doc(db, "usernames", oldLower);
      const oldUnameSnap = await tx.get(oldUnameRef);
      canDeleteOldUname = oldUnameSnap.exists() && oldUnameSnap.data()?.uid === user.uid;
    }

    if (!newUnameSnap.exists()) {
      tx.set(newUnameRef, {
        uid: user.uid,
        createdAt: serverTimestamp(),
      });
    }

    const nextProviders = Array.isArray(existing.providers)
      ? existing.providers.map(String)
      : getLinkedProviders(user);

    tx.update(userRef, {
      username: newUsername,
      usernameLower: newLower,
      providers: nextProviders.length ? nextProviders : ["password"],
      updatedAt: serverTimestamp(),
    });

    const nextPublic: Record<string, unknown> = {
      uid: user.uid,
      username: newUsername,
      usernameLower: newLower,
      updatedAt: serverTimestamp(),
    };
    if (existingPubKey && typeof existingPubKey === "object") {
      nextPublic.identityPubKey = existingPubKey;
    }
    tx.set(pubRef, nextPublic, { merge: true });

    if (oldUnameRef && canDeleteOldUname) {
      tx.delete(oldUnameRef);
    }

    return {
      uid: user.uid,
      email: String(existing.email ?? user.email ?? ""),
      username: newUsername,
      usernameLower: newLower,
      providers: nextProviders.length ? nextProviders : ["password"],
      setupComplete: Boolean(existing.setupComplete),
    } satisfies NexusUserProfile;
  });

  // Update Auth displayName & local cache cleanly
  await updateProfile(user, { displayName: newUsername }).catch(() => undefined);
  lastSyncedPublicProfileKey = `${user.uid}:${newUsername}:${newLower}`;
  writeCachedProfile(updatedProfile);
  return updatedProfile;
}

export async function changePasswordWithCurrent(
  currentPassword: string,
  newPassword: string
): Promise<string> {
  const pwErr = validatePasswordStrength(newPassword);
  if (pwErr) throw new Error(pwErr);
  if (currentPassword === newPassword) {
    throw new Error("New password must be different from your current password.");
  }

  const user = await reauthenticateCurrentUser(currentPassword);
  try {
    await updatePassword(user, newPassword);
    return "Password updated successfully.";
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

const CACHED_PROFILE_KEY = "nexus_cached_profile_v1";

function readRawCachedProfile(): string | null {
  try {
    if (typeof sessionStorage !== "undefined") {
      const sess = sessionStorage.getItem(CACHED_PROFILE_KEY);
      if (sess) return sess;
    }
  } catch {
    // ignore storage errors
  }
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(CACHED_PROFILE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function resolveProfilePersistenceMode(): "local" | "session" {
  if (currentPersistenceMode === "local" || currentPersistenceMode === "session") {
    return currentPersistenceMode;
  }
  // On reload before any explicit ensurePersistence call, keep the existing
  // storage tier; default fail-closed to "session" so unremembered logins
  // never leak into localStorage across restarts.
  try {
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem(CACHED_PROFILE_KEY)) {
      return "session";
    }
    if (typeof localStorage !== "undefined" && localStorage.getItem(CACHED_PROFILE_KEY)) {
      return "local";
    }
  } catch {
    // ignore storage errors
  }
  return "session";
}

export function isAuthSessionActive(): boolean {
  return Boolean(auth.currentUser);
}

export async function waitForFirebaseAuthReady(timeoutMs: number = 5_000): Promise<boolean> {
  const readyPromise =
    typeof auth.authStateReady === "function"
      ? auth.authStateReady()
      : new Promise<void>((resolve) => {
          const unsub = onAuthStateChanged(auth, () => {
            unsub();
            resolve();
          });
        });
  let timer: number | null = null;
  try {
    await Promise.race([
      readyPromise,
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // fall through and check auth.currentUser
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
  return Boolean(auth.currentUser);
}

export function readInitialCachedProfile(): NexusUserProfile | null {
  try {
    const raw = readRawCachedProfile();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NexusUserProfile>;
    if (
      parsed &&
      typeof parsed.uid === "string" &&
      parsed.uid.length > 0 &&
      parsed.setupComplete === true &&
      typeof parsed.username === "string" &&
      parsed.username.length > 0 &&
      typeof parsed.email === "string"
    ) {
      return {
        uid: parsed.uid,
        email: parsed.email,
        username: parsed.username,
        usernameLower: parsed.usernameLower || parsed.username.toLowerCase(),
        providers: Array.isArray(parsed.providers) ? parsed.providers : [],
        setupComplete: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function readCachedProfile(uid: string): NexusUserProfile | null {
  const cached = readInitialCachedProfile();
  return cached && cached.uid === uid ? cached : null;
}

function writeCachedProfile(profile: NexusUserProfile | null): void {
  try {
    if (!profile) {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(CACHED_PROFILE_KEY);
      }
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(CACHED_PROFILE_KEY);
      }
      return;
    }
    const serialized = JSON.stringify(profile);
    if (resolveProfilePersistenceMode() === "local") {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(CACHED_PROFILE_KEY, serialized);
      }
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(CACHED_PROFILE_KEY);
      }
    } else {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.setItem(CACHED_PROFILE_KEY, serialized);
      }
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(CACHED_PROFILE_KEY);
      }
    }
  } catch {
    // ignore storage quota errors
  }
}

export async function logoutCurrentUser(): Promise<void> {
  const uid = auth.currentUser?.uid ?? lastAuthenticatedUid ?? readStoredLastUid() ?? undefined;
  pendingOAuthLink = null;
  writeCachedProfile(null);
  hadAuthenticatedUser = false;
  clearLastAuthenticatedUid();
  await runLogoutHooks(uid);
  await boundedSignOut();
}

export function subscribeToAuthState(
  onUpdate: (state: AuthFlowResult | null) => void
): () => void {
  activeAuthStateListener = onUpdate;

  const unsubscribe = onAuthStateChanged(auth, async (user) => {
    // Interactive auth flows drive state transitions themselves; avoid double status/profile fetches
    if (activeAuthFlowDepth > 0) {
      return;
    }

    if (!user) {
      const staleUid = lastAuthenticatedUid ?? readStoredLastUid() ?? undefined;
      const wasSignedIn = hadAuthenticatedUser || Boolean(staleUid);
      hadAuthenticatedUser = false;
      writeCachedProfile(null);
      clearLastAuthenticatedUid();
      if (wasSignedIn) {
        await runLogoutHooks(staleUid);
      }
      onUpdate(null);
      return;
    }

    hadAuthenticatedUser = true;
    rememberLastAuthenticatedUid(user.uid);
    const hasPassword = user.providerData.some((p) => p.providerId === "password");
    const cached = hasPassword ? readCachedProfile(user.uid) : null;

    // Render Dashboard immediately from verified cache while re-checking server & Firestore in parallel
    if (cached) {
      onUpdate({
        status: "authenticated",
        profile: cached,
        message: `Signed in as @${cached.username}.`,
      });
    }

    try {
      const deletionPromise = checkPendingDeletionStatus(user, {
        timeoutMs: DELETION_CHECK_TIMEOUT_MS,
      });
      const profilePromise = fetchUserProfile(user.uid);

      if (cached) {
        enforcePendingDeletionInBackground(user, deletionPromise);
        const profile = await profilePromise;
        if (auth.currentUser?.uid !== user.uid || activeAuthFlowDepth > 0) return;
        if (profile && profile.setupComplete && profile.username && hasPassword) {
          writeCachedProfile(profile);
          const changed =
            profile.username !== cached.username ||
            profile.email !== cached.email ||
            profile.usernameLower !== cached.usernameLower;
          if (changed) {
            onUpdate({
              status: "authenticated",
              profile,
              message: `Signed in as @${profile.username}.`,
            });
          }
        } else {
          writeCachedProfile(null);
          onUpdate({
            status: "needs_setup",
            userEmail: user.email ?? "",
            suggestedName: (profile?.username || user.displayName || user.email?.split("@")[0] || "")
              .replace(/[^a-zA-Z0-9_]/g, "")
              .slice(0, 20),
          });
        }
        return;
      }

      const [deletionState, profile] = await Promise.all([
        deletionPromise,
        profilePromise,
      ]);
      if (auth.currentUser?.uid !== user.uid || activeAuthFlowDepth > 0) return;

      if (deletionState) {
        await forceSignOutForDeletion(user.uid, deletionState);
        return;
      }

      if (profile && profile.setupComplete && profile.username && hasPassword) {
        writeCachedProfile(profile);
        onUpdate({
          status: "authenticated",
          profile,
          message: `Signed in as @${profile.username}.`,
        });
      } else {
        writeCachedProfile(null);
        onUpdate({
          status: "needs_setup",
          userEmail: user.email ?? "",
          suggestedName: (profile?.username || user.displayName || user.email?.split("@")[0] || "")
            .replace(/[^a-zA-Z0-9_]/g, "")
            .slice(0, 20),
        });
      }
    } catch {
      if (!cached) {
        onUpdate(null);
      }
    }
  });

  return () => {
    if (activeAuthStateListener === onUpdate) {
      activeAuthStateListener = null;
    }
    unsubscribe();
  };
}

export async function requestEmailChangeOtp(
  newEmail: string,
  currentPassword: string
): Promise<{ email: string; resendAfterSecs: number; expiresInSecs?: number; message: string }> {
  const cleanEmail = newEmail.trim().toLowerCase();
  const emailErr = validateEmailFormat(cleanEmail);
  if (emailErr) {
    throw new Error(emailErr);
  }
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in to change your email.");
  const idToken = await user.getIdToken();
  const data = await postAuthApi<{
    ok?: boolean;
    email?: string;
    resendAfterSecs?: number;
    expiresInSecs?: number;
    message?: string;
  }>(
    "/api/auth/email-change/send-otp",
    { newEmail: cleanEmail, password: currentPassword },
    idToken
  );
  return {
    email: data.email || cleanEmail,
    resendAfterSecs: typeof data.resendAfterSecs === "number" ? data.resendAfterSecs : 45,
    expiresInSecs: typeof data.expiresInSecs === "number" ? data.expiresInSecs : undefined,
    message: data.message || `Verification code sent to ${cleanEmail}.`,
  };
}

export async function confirmEmailChange(
  newEmail: string,
  currentPassword: string,
  otp: string
): Promise<NexusUserProfile> {
  const cleanEmail = newEmail.trim().toLowerCase();
  const emailErr = validateEmailFormat(cleanEmail);
  if (emailErr) {
    throw new Error(emailErr);
  }
  const cleanOtp = otp.replace(/\s+/g, "");
  if (!OTP_REGEX.test(cleanOtp)) {
    throw new Error("Enter the 6-digit verification code sent to your new email.");
  }
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in to confirm email change.");
  const idToken = await user.getIdToken();
  const data = await postAuthApi<{
    ok?: boolean;
    email?: string;
  }>(
    "/api/auth/email-change/confirm",
    { newEmail: cleanEmail, password: currentPassword, otp: cleanOtp },
    idToken
  );
  await user.reload().catch(() => undefined);
  await user.getIdToken(true).catch(() => undefined);
  const nextEmail = data.email || cleanEmail;
  const fallbackUsername = user.displayName || nextEmail.split("@")[0] || "user";
  const existing = (await fetchUserProfile(user.uid)) ?? {
    uid: user.uid,
    email: nextEmail,
    username: fallbackUsername,
    usernameLower: fallbackUsername.toLowerCase(),
    providers: user.providerData.map((p) => p.providerId),
    setupComplete: true,
  };
  const updated: NexusUserProfile = { ...existing, email: nextEmail };
  if (auth.currentUser?.uid === user.uid) {
    writeCachedProfile(updated);
  }
  return updated;
}
