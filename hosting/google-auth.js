import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  getAuth,
  GithubAuthProvider,
  GoogleAuthProvider,
  signInWithPopup
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";

const params = new URLSearchParams(window.location.search);
const rawCallbackPort = (params.get("port") || "").trim();
const parsedPort = /^\d+$/.test(rawCallbackPort) ? Number(rawCallbackPort) : NaN;
const callbackPort =
  Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
    ? String(parsedPort)
    : null;
const rawState = (params.get("state") || "").trim();
const oauthState = /^[a-f0-9]{64}$/.test(rawState) ? rawState : null;
const rawProvider = (params.get("provider") || "google").trim().toLowerCase();
const providerKey = rawProvider === "google" || rawProvider === "github" ? rawProvider : null;
const providerLabel = providerKey === "github" ? "GitHub" : "Google";

// Strip OAuth state & loopback port from address bar/history immediately after capturing in memory.
if (window.location.search) {
  try {
    window.history.replaceState(null, "", window.location.pathname);
  } catch {
    // ignore history restrictions
  }
}

const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "AIzaSyByGMjJ3MTxujVWxinoZUFgV_-Wtw5wt4Y",
  authDomain: "studio-9065238273-1cb46.firebaseapp.com",
  projectId: "studio-9065238273-1cb46",
  appId: "1:802314776330:web:57a919b4dce9cb8e3914f3"
};
const firebaseConfig = DEFAULT_FIREBASE_CONFIG;

const titleEl = document.getElementById("title");
const descEl = document.getElementById("desc");
const statusEl = document.getElementById("status");
const continueBtn = document.getElementById("continueBtn");
const continueLabel = document.getElementById("continueLabel");
const cancelBtn = document.getElementById("cancelBtn");

titleEl.textContent = providerKey ? `Nexus ${providerLabel} Sign-In` : "Nexus Sign-In";
descEl.textContent = providerKey
  ? `Sign in with your ${providerLabel} account in the browser to return securely to Nexus.`
  : "Reopen sign-in from Nexus to continue.";
continueLabel.textContent = providerKey ? `Continue with ${providerLabel}` : "Continue";

const isLaunchValid = Boolean(callbackPort && oauthState && providerKey);
if (!isLaunchValid) {
  continueBtn.disabled = true;
  statusEl.className = "status err";
  statusEl.textContent = !providerKey
    ? "Unsupported sign-in provider. Reopen sign-in from Nexus."
    : !callbackPort
      ? "Reopen sign-in from Nexus."
      : "Sign-in session expired. Please try again from Nexus.";
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

function createProvider() {
  if (providerKey === "github") {
    const gh = new GithubAuthProvider();
    gh.addScope("user:email");
    return gh;
  }
  const gg = new GoogleAuthProvider();
  gg.setCustomParameters({ prompt: "select_account" });
  return gg;
}

function mapOAuthError(err) {
  const code = err?.code || "";
  if (code === "auth/popup-closed-by-user") {
    return "Sign-in was cancelled. Click Continue to try again.";
  }
  if (code === "auth/popup-blocked") {
    return "Pop-up was blocked by your browser. Allow pop-ups and try again.";
  }
  if (code === "auth/cancelled-popup-request") {
    return "Sign-in was interrupted. Please try again.";
  }
  if (code === "auth/network-request-failed") {
    return "Network error. Check your connection and try again.";
  }
  if (code === "auth/too-many-requests") {
    return "Too many attempts. Please wait a moment and try again.";
  }
  if (code === "auth/user-disabled") {
    return "This account is currently disabled.";
  }
  if (code === "auth/operation-not-allowed") {
    return "This sign-in method is currently unavailable.";
  }
  return `${providerLabel} sign-in failed. Please try again.`;
}

function finishInBrowserTab(message) {
  continueBtn.disabled = true;
  cancelBtn.disabled = true;
  descEl.textContent = message;
  statusEl.className = "status";
  statusEl.textContent = "You can safely close this tab and return to Nexus.";
  if (/android/i.test(navigator.userAgent)) {
    window.setTimeout(() => {
      window.location.href = "nexus://auth/done";
    }, 250);
  } else {
    window.setTimeout(() => window.close(), 700);
  }
}

async function deliverLoopbackCallback(path, payload, fallbackQuery) {
  const baseUrl = `http://127.0.0.1:${encodeURIComponent(callbackPort)}${path}`;
  try {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (resp.ok) {
      return true;
    }
    // Only fall back to legacy GET redirect for older desktop binaries that don't support POST.
    if (resp.status === 404 || resp.status === 405) {
      window.location.replace(`${baseUrl}?${fallbackQuery}`);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

let pendingCallback = null;

continueBtn.addEventListener("click", async () => {
  if (!callbackPort || !oauthState || !providerKey) {
    statusEl.className = "status err";
    statusEl.textContent = !providerKey
      ? "Unsupported sign-in provider. Reopen sign-in from Nexus."
      : !callbackPort
        ? "Reopen sign-in from Nexus."
        : "Sign-in session expired. Please try again from Nexus.";
    return;
  }

  continueBtn.disabled = true;
  statusEl.className = "status";

  // If the previous attempt authenticated successfully but loopback delivery failed,
  // retry just the callback delivery instead of forcing another OAuth popup.
  if (pendingCallback) {
    statusEl.textContent = "Retrying return to Nexus...";
    const resent = await deliverLoopbackCallback(
      "/callback",
      pendingCallback.payload,
      pendingCallback.query
    );
    if (resent) {
      pendingCallback = null;
      finishInBrowserTab(`${providerLabel} sign-in complete.`);
    } else {
      continueBtn.disabled = false;
      statusEl.className = "status err";
      statusEl.textContent = "Could not return credentials to Nexus. Reopen sign-in from the app.";
    }
    return;
  }

  statusEl.textContent = `Opening ${providerLabel} sign-in...`;

  try {
    const result = await signInWithPopup(auth, createProvider());
    const credential =
      providerKey === "github"
        ? GithubAuthProvider.credentialFromResult(result)
        : GoogleAuthProvider.credentialFromResult(result);
    const idToken = credential?.idToken || "";
    const accessToken = credential?.accessToken || "";
    if (!idToken && !accessToken) {
      continueBtn.disabled = false;
      statusEl.className = "status err";
      statusEl.textContent = `${providerLabel} did not return valid sign-in credentials. Please try again.`;
      return;
    }

    descEl.textContent = `${providerLabel} verified! Returning to Nexus...`;
    const cbPayload = { idToken, accessToken, state: oauthState };
    const cbQuery = `idToken=${encodeURIComponent(idToken)}&accessToken=${encodeURIComponent(accessToken)}&state=${encodeURIComponent(oauthState)}`;
    const sent = await deliverLoopbackCallback("/callback", cbPayload, cbQuery);
    if (sent) {
      finishInBrowserTab(`${providerLabel} sign-in complete.`);
    } else {
      pendingCallback = { payload: cbPayload, query: cbQuery };
      continueBtn.disabled = false;
      continueLabel.textContent = "Retry returning to Nexus";
      statusEl.className = "status err";
      statusEl.textContent = "Could not return credentials to Nexus. Click Retry or reopen sign-in from the app.";
    }
  } catch (err) {
    if (err?.code === "auth/account-exists-with-different-credential") {
      const pendingCred =
        providerKey === "github"
          ? GithubAuthProvider.credentialFromError(err)
          : GoogleAuthProvider.credentialFromError(err);
      const idToken = pendingCred?.idToken || "";
      const accessToken = pendingCred?.accessToken || "";
      const linkEmail = err?.customData?.email || "";
      if (!idToken && !accessToken) {
        continueBtn.disabled = false;
        statusEl.className = "status err";
        statusEl.textContent = "An account already exists for this email. Sign in with your original method in Nexus.";
        return;
      }

      descEl.textContent = "Account exists for this email. Returning to Nexus to link your login...";
      const cbPayload = { idToken, accessToken, conflictProvider: providerKey, linkEmail, state: oauthState };
      const cbQuery = `idToken=${encodeURIComponent(idToken)}&accessToken=${encodeURIComponent(accessToken)}&conflictProvider=${encodeURIComponent(providerKey)}&linkEmail=${encodeURIComponent(linkEmail)}&state=${encodeURIComponent(oauthState)}`;
      const sent = await deliverLoopbackCallback("/callback", cbPayload, cbQuery);
      if (sent) {
        finishInBrowserTab("Returning to Nexus to link your login.");
      } else {
        pendingCallback = { payload: cbPayload, query: cbQuery };
        continueBtn.disabled = false;
        continueLabel.textContent = "Retry returning to Nexus";
        statusEl.className = "status err";
        statusEl.textContent = "Could not return credentials to Nexus. Click Retry or reopen sign-in from the app.";
      }
      return;
    }
    continueBtn.disabled = false;
    statusEl.className = "status err";
    statusEl.textContent = mapOAuthError(err);
  }
});

cancelBtn.addEventListener("click", async () => {
  if (!callbackPort || !oauthState) {
    window.close();
    continueBtn.disabled = true;
    cancelBtn.disabled = true;
    statusEl.className = "status";
    statusEl.textContent = "Sign-in cancelled. You can safely close this tab.";
    return;
  }
  continueBtn.disabled = true;
  cancelBtn.disabled = true;
  await deliverLoopbackCallback(
    "/cancel",
    { state: oauthState },
    `state=${encodeURIComponent(oauthState)}`
  );
  finishInBrowserTab("Sign-in cancelled.");
});
