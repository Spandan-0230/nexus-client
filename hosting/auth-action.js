import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  applyActionCode,
  confirmPasswordReset,
  getAuth,
  verifyPasswordResetCode
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";

const ACTION_STORAGE_KEY = "nexus_auth_action_v1";

function loadActionParams() {
  if (window.location.search) {
    const qs = new URLSearchParams(window.location.search);
    const qMode = (qs.get("mode") || "").trim();
    const qOob = (qs.get("oobCode") || "").trim();
    const qUid = (qs.get("uid") || "").trim();
    const qToken = (qs.get("token") || "").trim();
    const captured = {
      mode: qMode,
      oobCode: qOob,
      recoveryUid: qUid,
      recoveryToken: qToken
    };
    if (qMode || qOob || qUid || qToken) {
      try {
        sessionStorage.setItem(ACTION_STORAGE_KEY, JSON.stringify(captured));
      } catch {
        // ignore storage restrictions
      }
    } else {
      clearSavedActionParams();
    }
    return captured;
  }
  try {
    const saved = sessionStorage.getItem(ACTION_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && typeof parsed === "object") {
        return {
          mode: typeof parsed.mode === "string" ? parsed.mode.trim() : "",
          oobCode: typeof parsed.oobCode === "string" ? parsed.oobCode.trim() : "",
          recoveryUid: typeof parsed.recoveryUid === "string" ? parsed.recoveryUid.trim() : "",
          recoveryToken: typeof parsed.recoveryToken === "string" ? parsed.recoveryToken.trim() : ""
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { mode: "", oobCode: "", recoveryUid: "", recoveryToken: "" };
}

function clearSavedActionParams() {
  try {
    sessionStorage.removeItem(ACTION_STORAGE_KEY);
  } catch {
    // ignore storage restrictions
  }
}

const { mode, oobCode, recoveryUid, recoveryToken } = loadActionParams();
const AUTH_API_URL = "https://nexus-client-eta.vercel.app";

const firebaseConfig = {
  apiKey: "AIzaSyByGMjJ3MTxujVWxinoZUFgV_-Wtw5wt4Y",
  authDomain: "studio-9065238273-1cb46.firebaseapp.com",
  projectId: "studio-9065238273-1cb46",
  appId: "1:802314776330:web:57a919b4dce9cb8e3914f3"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

const loadingView = document.getElementById("loadingView");
const resetView = document.getElementById("resetView");
const recoverView = document.getElementById("recoverView");
const recoverConfirmBtn = document.getElementById("recoverConfirmBtn");
const recoverError = document.getElementById("recoverError");
const actionConfirmView = document.getElementById("actionConfirmView");
const actionConfirmTitle = document.getElementById("actionConfirmTitle");
const actionConfirmText = document.getElementById("actionConfirmText");
const actionConfirmError = document.getElementById("actionConfirmError");
const actionConfirmBtn = document.getElementById("actionConfirmBtn");
const actionConfirmLabel = document.getElementById("actionConfirmLabel");
const returnMobileBtn = document.getElementById("returnMobileBtn");
const successView = document.getElementById("successView");
const errorView = document.getElementById("errorView");

const resetEmail = document.getElementById("resetEmail");
const newPasswordEl = document.getElementById("newPassword");
const confirmPasswordEl = document.getElementById("confirmPassword");
const toggleBtn = document.getElementById("togglePasswordBtn");
const eyeOpenIcon = document.getElementById("eyeOpenIcon");
const eyeOffIcon = document.getElementById("eyeOffIcon");
const formError = document.getElementById("formError");
const submitBtn = document.getElementById("submitBtn");
const resetForm = document.getElementById("resetForm");
const successTitle = document.getElementById("successTitle");
const successText = document.getElementById("successText");
const errorText = document.getElementById("errorText");
const strengthLabel = document.getElementById("strengthLabel");
const strengthMeter = document.getElementById("strengthMeter");
const strengthSegs = strengthMeter.querySelectorAll(".strength-seg");

let passwordVisible = false;

function updateStrength(pass) {
  if (!pass) {
    strengthLabel.textContent = "8+ characters";
    strengthMeter.classList.add("hidden");
    return;
  }
  let score = 0;
  if (pass.length >= 8) score += 1;
  if (pass.length >= 12) score += 1;
  if (/[A-Z]/.test(pass) && /[a-z]/.test(pass)) score += 1;
  if (/\d/.test(pass) || /[^a-zA-Z0-9]/.test(pass)) score += 1;
  if (pass.length < 8) score = Math.min(score, 1);
  score = Math.min(4, Math.max(1, score));
  const labels = { 1: "Weak", 2: "Fair", 3: "Good", 4: "Strong" };
  strengthLabel.textContent = labels[score];
  strengthMeter.classList.remove("hidden");
  strengthSegs.forEach((seg, idx) => {
    seg.className = "strength-seg" + (idx < score ? ` is-filled is-level-${score}` : "");
  });
}

newPasswordEl.addEventListener("input", () => updateStrength(newPasswordEl.value));

function clearSensitiveQuery() {
  try {
    if (window.location.search) {
      window.history.replaceState({}, "", window.location.pathname);
    }
  } catch {
    // ignore history restrictions
  }
}

function showOnly(view) {
  [loadingView, resetView, recoverView, actionConfirmView, successView, errorView].forEach((el) => el.classList.add("hidden"));
  view.classList.remove("hidden");
  if (view === successView && /android/i.test(navigator.userAgent)) {
    returnMobileBtn.classList.remove("hidden");
  }
}

function showError(msg) {
  errorText.textContent = msg;
  showOnly(errorView);
}

toggleBtn.addEventListener("click", () => {
  passwordVisible = !passwordVisible;
  const type = passwordVisible ? "text" : "password";
  newPasswordEl.type = type;
  confirmPasswordEl.type = type;
  eyeOpenIcon.classList.toggle("hidden", passwordVisible);
  eyeOffIcon.classList.toggle("hidden", !passwordVisible);
  toggleBtn.setAttribute("aria-label", passwordVisible ? "Hide password" : "Show password");
});

resetForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  formError.classList.add("hidden");

  const nextPass = newPasswordEl.value;
  const confirmPass = confirmPasswordEl.value;

  if (nextPass.length < 8) {
    formError.textContent = "Password must be at least 8 characters.";
    formError.classList.remove("hidden");
    return;
  }
  if (nextPass.length > 128) {
    formError.textContent = "Password must be 128 characters or fewer.";
    formError.classList.remove("hidden");
    return;
  }
  if (nextPass !== confirmPass) {
    formError.textContent = "Passwords do not match.";
    formError.classList.remove("hidden");
    return;
  }

  submitBtn.disabled = true;
  submitBtn.querySelector("span").textContent = "Saving...";

  try {
    await confirmPasswordReset(auth, oobCode, nextPass);
    clearSensitiveQuery();
    clearSavedActionParams();
    successTitle.textContent = "Password updated";
    successText.textContent = "Your password has been saved. Return to Nexus and sign in with your new password.";
    showOnly(successView);
  } catch (err) {
    submitBtn.disabled = false;
    submitBtn.querySelector("span").textContent = "Save New Password";
    const code = err?.code || "";
    const friendly =
      code === "auth/expired-action-code" || code === "auth/invalid-action-code"
        ? "This reset link has expired or was already used. Request a new link from Nexus."
        : code === "auth/weak-password"
          ? "Choose a stronger password (at least 8 characters)."
          : code === "auth/network-request-failed"
            ? "Network error. Check your connection and try again."
            : "Could not update password. Request a new reset link.";
    formError.textContent = friendly;
    formError.classList.remove("hidden");
  }
});

function mapRecoverError(status) {
  if (status === 429) {
    return "Too many recovery attempts. Please wait a few minutes and try again.";
  }
  if (status === 409) {
    return "This account is currently completing permanent deletion. Please check again shortly.";
  }
  if (status === 410) {
    return "The 7-day recovery window has expired and this account has been permanently deleted.";
  }
  if (status === 404) {
    return "This recovery link has already been used or no deletion is currently pending.";
  }
  if (status === 400 || status === 403) {
    return "This recovery link is invalid or expired. Please open the full link from your deletion email.";
  }
  return "Could not recover account. Please try again.";
}

recoverConfirmBtn.addEventListener("click", async () => {
  recoverError.classList.add("hidden");
  recoverConfirmBtn.disabled = true;
  recoverConfirmBtn.querySelector("span").textContent = "Recovering...";
  let friendlyMsg = "Could not recover account. Please try again.";
  let recoverTimer = null;
  const recoverController = typeof AbortController === "function" ? new AbortController() : null;
  try {
    if (recoverController) {
      recoverTimer = window.setTimeout(() => recoverController.abort(), 15000);
    }
    const resp = await fetch(`${AUTH_API_URL}/api/auth/account/recover-link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: recoveryUid, token: recoveryToken }),
      ...(recoverController ? { signal: recoverController.signal } : {})
    });
    if (recoverTimer !== null) {
      window.clearTimeout(recoverTimer);
      recoverTimer = null;
    }
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok || !payload.ok) {
      friendlyMsg = mapRecoverError(resp.status);
      throw new Error("recover-failed");
    }
    const safeUsername =
      typeof payload.username === "string" && /^[a-zA-Z0-9_]{3,20}$/.test(payload.username)
        ? payload.username
        : "";
    clearSensitiveQuery();
    clearSavedActionParams();
    successTitle.textContent = "Account recovered";
    successText.textContent =
      `Your account${safeUsername ? " @" + safeUsername : ""} has been recovered and the 7-day deletion timer is cancelled. Return to Nexus to sign in. If you did not request deletion, reset your password right away.`;
    showOnly(successView);
  } catch (err) {
    if (recoverTimer !== null) window.clearTimeout(recoverTimer);
    if (err && err.name === "AbortError") {
      friendlyMsg = "Recovery request timed out. Check your connection and try again.";
    }
    recoverConfirmBtn.disabled = false;
    recoverConfirmBtn.querySelector("span").textContent = "Recover Account Immediately";
    recoverError.textContent = friendlyMsg;
    recoverError.classList.remove("hidden");
  }
});

async function init() {
  // Strip sensitive query params from the URL bar once persisted in sessionStorage so refreshes still work.
  if (window.location.search) {
    clearSensitiveQuery();
  }
  if (mode === "recoverDeletedAccount") {
    if (
      !recoveryUid ||
      !recoveryToken ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(recoveryUid) ||
      recoveryToken.length < 20 ||
      recoveryToken.length > 128
    ) {
      clearSavedActionParams();
      showError("This recovery link is incomplete. Please open the full link from your deletion email.");
      return;
    }
    showOnly(recoverView);
    return;
  }

  if (!oobCode || !mode) {
    clearSavedActionParams();
    showError("This link is incomplete. Please open the full link from your email.");
    return;
  }

  try {
    if (mode === "resetPassword") {
      const email = await verifyPasswordResetCode(auth, oobCode);
      resetEmail.textContent = email;
      showOnly(resetView);
      newPasswordEl.focus();
    } else if (mode === "verifyEmail") {
      actionConfirmTitle.textContent = "Verify your email";
      actionConfirmText.textContent = "Confirm below to finish verifying your Nexus email address.";
      actionConfirmLabel.textContent = "Verify Email Address";
      actionConfirmBtn.onclick = async () => {
        actionConfirmError.classList.add("hidden");
        actionConfirmBtn.disabled = true;
        actionConfirmLabel.textContent = "Verifying...";
        try {
          await applyActionCode(auth, oobCode);
          clearSensitiveQuery();
          clearSavedActionParams();
          successTitle.textContent = "Email verified";
          successText.textContent = "Your Nexus email address has been verified. You can return to Nexus.";
          showOnly(successView);
        } catch {
          actionConfirmBtn.disabled = false;
          actionConfirmLabel.textContent = "Verify Email Address";
          actionConfirmError.textContent = "This verification link is invalid or has expired. Request a new verification email from Nexus.";
          actionConfirmError.classList.remove("hidden");
        }
      };
      showOnly(actionConfirmView);
    } else if (mode === "recoverEmail") {
      actionConfirmTitle.textContent = "Restore your email";
      actionConfirmText.textContent = "Confirm below to undo the recent email change and restore your previous Nexus email address.";
      actionConfirmLabel.textContent = "Restore Original Email";
      actionConfirmBtn.onclick = async () => {
        actionConfirmError.classList.add("hidden");
        actionConfirmBtn.disabled = true;
        actionConfirmLabel.textContent = "Restoring...";
        try {
          await applyActionCode(auth, oobCode);
          clearSensitiveQuery();
          clearSavedActionParams();
          successTitle.textContent = "Email recovered";
          successText.textContent = "Your original email address has been restored. Consider resetting your password as well.";
          showOnly(successView);
        } catch {
          actionConfirmBtn.disabled = false;
          actionConfirmLabel.textContent = "Restore Original Email";
          actionConfirmError.textContent = "This email recovery link is invalid or has expired.";
          actionConfirmError.classList.remove("hidden");
        }
      };
      showOnly(actionConfirmView);
    } else {
      clearSavedActionParams();
      showError("This link type is not supported.");
    }
  } catch {
    clearSavedActionParams();
    const msg =
      mode === "resetPassword"
        ? "This link is invalid or has already expired. Please request a new password reset from Nexus."
        : mode === "verifyEmail"
          ? "This verification link is invalid or has already expired. Please request a new link from Nexus."
          : "This link is invalid or has already expired.";
    showError(msg);
  }
}

void init();
