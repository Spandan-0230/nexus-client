import { invoke } from "@tauri-apps/api/core";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  GithubAuthProvider,
  GoogleAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  sendPasswordResetEmail,
  setPersistence,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from "firebase/auth";
import {
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
} from "firebase/firestore";
import { auth, db, firebaseConfig, githubProvider, googleProvider } from "../lib/firebase";

export interface QrSessionResponse {
  sessionId: string;
  qrPayload: string;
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

export type AuthFlowResult =
  | { status: "authenticated"; profile: NexusUserProfile; message: string }
  | { status: "needs_setup"; userEmail: string; suggestedName: string };

const USERNAME_REGEX = /^[a-zA-Z0-9_]{3,20}$/;

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function validateUsernameFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!USERNAME_REGEX.test(trimmed)) {
    return "Username must be 3–20 characters using letters, numbers, or underscores.";
  }
  return null;
}

function mapFirebaseError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = String((err as { code: unknown }).code);
    switch (code) {
      case "auth/invalid-email":
        return "Enter a valid email address.";
      case "auth/user-not-found":
      case "auth/wrong-password":
      case "auth/invalid-credential":
        return "Invalid email or password.";
      case "auth/email-already-in-use":
        return "An account with this email already exists.";
      case "auth/weak-password":
        return "Password must be at least 6 characters.";
      case "auth/too-many-requests":
        return "Too many attempts. Please wait a moment and try again.";
      case "auth/popup-closed-by-user":
      case "auth/cancelled-popup-request":
        return "Sign-in window was closed before completing.";
      case "auth/account-exists-with-different-credential":
        return "An account already exists with this email under another sign-in method.";
      case "auth/operation-not-allowed":
        return "This sign-in provider is not enabled in Firebase Authentication yet.";
      case "auth/popup-blocked":
        return "Popup was blocked. Allow popups for Nexus and try again.";
      case "auth/unauthorized-domain":
        return "This origin is not in Firebase Authorized Domains yet.";
      case "auth/requires-recent-login":
        return "Please sign in with Google again to finish setting your password.";
      case "permission-denied":
        return "Firestore rejected this operation. Ensure Firestore rules are deployed.";
      default:
        break;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export async function createQrSession(): Promise<QrSessionResponse> {
  if (isTauriRuntime()) {
    return invoke<QrSessionResponse>("create_qr_session");
  }
  const randomCode = Math.random().toString(16).slice(2, 10).toUpperCase();
  return {
    sessionId: `NX-${randomCode}`,
    qrPayload: `https://nexus.app/auth/qr?token=NX-${randomCode}`,
    expiresInSecs: 120,
  };
}

export async function isUsernameAvailable(username: string): Promise<boolean> {
  const normalized = username.trim().toLowerCase();
  if (!USERNAME_REGEX.test(normalized)) return false;
  const snap = await getDoc(doc(db, "usernames", normalized));
  if (!snap.exists()) return true;
  const ownerUid = snap.data()?.uid as string | undefined;
  return Boolean(auth.currentUser && ownerUid === auth.currentUser.uid);
}

async function fetchUserProfile(uid: string): Promise<NexusUserProfile | null> {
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

    const [unameSnap, userSnap] = await Promise.all([
      tx.get(unameRef),
      tx.get(userRef),
    ]);

    if (unameSnap.exists() && unameSnap.data()?.uid !== user.uid) {
      throw new Error(`Username @${username} is already taken.`);
    }

    const existingCreatedAt = userSnap.exists() ? userSnap.data()?.createdAt : null;

    tx.set(unameRef, {
      uid: user.uid,
      createdAt: serverTimestamp(),
    });

    tx.set(userRef, {
      uid: user.uid,
      email,
      username,
      usernameLower,
      providers,
      setupComplete: true,
      createdAt: existingCreatedAt ?? serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  await updateProfile(user, { displayName: username });

  return {
    uid: user.uid,
    email,
    username,
    usernameLower,
    providers,
    setupComplete: true,
  };
}

export async function loginWithEmail(
  emailInput: string,
  password: string,
  rememberMe: boolean
): Promise<AuthFlowResult> {
  const email = emailInput.trim();
  if (!email) throw new Error("Enter your email address to continue.");
  if (!password) throw new Error("Enter your password to continue.");

  try {
    await setPersistence(
      auth,
      rememberMe ? browserLocalPersistence : browserSessionPersistence
    );
    const cred = await signInWithEmailAndPassword(auth, email, password);
    const profile = await fetchUserProfile(cred.user.uid);

    if (!profile || !profile.setupComplete || !profile.username) {
      return {
        status: "needs_setup",
        userEmail: cred.user.email ?? email,
        suggestedName: (cred.user.displayName ?? email.split("@")[0] ?? "")
          .replace(/[^a-zA-Z0-9_]/g, "")
          .slice(0, 20),
      };
    }

    return {
      status: "authenticated",
      profile,
      message: `Signed in as @${profile.username}.`,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

export async function registerWithEmail(
  emailInput: string,
  usernameInput: string,
  password: string
): Promise<AuthFlowResult> {
  const email = emailInput.trim();
  const username = usernameInput.trim();

  if (!email) throw new Error("Enter an email address.");
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);
  if (password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }

  try {
    const available = await isUsernameAvailable(username);
    if (!available) {
      throw new Error(`Username @${username} is already taken.`);
    }

    await setPersistence(auth, browserLocalPersistence);
    const cred = await createUserWithEmailAndPassword(auth, email, password);

    try {
      const profile = await claimUsernameAndSaveProfile(cred.user, username, "password");
      return {
        status: "authenticated",
        profile,
        message: `Account @${profile.username} created and verified.`,
      };
    } catch (claimErr) {
      await deleteUser(cred.user).catch(() => undefined);
      throw claimErr;
    }
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

async function signInWithOAuthProvider(
  providerName: "google" | "github"
): Promise<AuthFlowResult> {
  const label = providerName === "github" ? "GitHub" : "Google";
  try {
    await setPersistence(auth, browserLocalPersistence);
    let user: User;

    if (isTauriRuntime()) {
      const tokens = await invoke<{
        idToken: string | null;
        accessToken: string | null;
      }>("start_oauth_browser_auth", {
        provider: providerName,
        apiKey: firebaseConfig.apiKey,
        authDomain: firebaseConfig.authDomain,
      });

      if (!tokens.idToken && !tokens.accessToken) {
        throw new Error(`${label} sign-in did not return an OAuth credential.`);
      }

      const credential =
        providerName === "github"
          ? GithubAuthProvider.credential(tokens.accessToken ?? "")
          : GoogleAuthProvider.credential(
              tokens.idToken ?? null,
              tokens.accessToken ?? null
            );
      const cred = await signInWithCredential(auth, credential);
      user = cred.user;
    } else {
      const cred = await signInWithPopup(
        auth,
        providerName === "github" ? githubProvider : googleProvider
      );
      user = cred.user;
    }

    const profile = await fetchUserProfile(user.uid);
    const hasPasswordLinked = user.providerData.some(
      (provider) => provider.providerId === "password"
    );

    if (profile && profile.setupComplete && profile.username && hasPasswordLinked) {
      return {
        status: "authenticated",
        profile,
        message: `Signed in as @${profile.username}.`,
      };
    }

    const baseSuggestion = (profile?.username || user.displayName || user.email?.split("@")[0] || "")
      .replace(/[^a-zA-Z0-9_]/g, "")
      .slice(0, 20);

    return {
      status: "needs_setup",
      userEmail: user.email ?? "",
      suggestedName: baseSuggestion,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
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

export async function completeGoogleSetup(
  usernameInput: string,
  password: string,
  confirmPassword: string
): Promise<AuthFlowResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error("Your sign-in session expired. Please sign in with Google again.");
  }

  const username = usernameInput.trim();
  const formatErr = validateUsernameFormat(username);
  if (formatErr) throw new Error(formatErr);

  if (password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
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
      throw new Error("Google account did not return an email address.");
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
    return {
      status: "authenticated",
      profile,
      message: `All cleared! @${profile.username} is ready.`,
    };
  } catch (err) {
    throw new Error(mapFirebaseError(err));
  }
}

const AUTH_API_URL = (
  import.meta.env.VITE_AUTH_API_URL || "https://nexus-client-eta.vercel.app"
).replace(/\/$/, "");

export async function sendPasswordReset(emailInput: string): Promise<string> {
  const email = emailInput.trim();
  if (!email) throw new Error("Enter your email address first.");

  if (AUTH_API_URL) {
    try {
      const response = await fetch(`${AUTH_API_URL}/api/auth/password-reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
      };
      if (response.ok && payload.ok) {
        return payload.message || `Password reset email sent to ${email}.`;
      }
      throw new Error(payload.error || "Unable to send password reset email.");
    } catch (networkErr) {
      if (networkErr instanceof Error && !(networkErr instanceof TypeError)) {
        throw networkErr;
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

export async function logoutCurrentUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeToAuthState(
  onUpdate: (state: AuthFlowResult | null) => void
): () => void {
  return onAuthStateChanged(auth, async (user) => {
    if (!user) {
      onUpdate(null);
      return;
    }
    try {
      const profile = await fetchUserProfile(user.uid);
      const hasPassword = user.providerData.some((p) => p.providerId === "password");
      if (profile && profile.setupComplete && profile.username && hasPassword) {
        onUpdate({
          status: "authenticated",
          profile,
          message: `Signed in as @${profile.username}.`,
        });
      } else {
        onUpdate({
          status: "needs_setup",
          userEmail: user.email ?? "",
          suggestedName: (profile?.username || user.displayName || user.email?.split("@")[0] || "")
            .replace(/[^a-zA-Z0-9_]/g, "")
            .slice(0, 20),
        });
      }
    } catch {
      onUpdate(null);
    }
  });
}

export async function beginOAuthLogin(provider: "github"): Promise<string> {
  if (isTauriRuntime()) {
    const res = await invoke<{ message: string }>("begin_oauth_login", { provider });
    return res.message;
  }
  return "GitHub OAuth can be enabled in Firebase Console next — use Email or Google for now.";
}
