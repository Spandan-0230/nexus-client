import { useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { AtSign, Check, Eye, EyeOff, KeyRound, Mail, RefreshCw, ShieldCheck, X } from "lucide-react";
import {
  AuthApiError,
  changePasswordWithCurrent,
  changeUsernameWithPassword,
  currentUserHasPassword,
  evaluatePasswordStrength,
  isUsernameAvailable,
  MIN_PASSWORD_LENGTH,
  requestEmailChangeOtp,
  confirmEmailChange,
  sendPasswordReset,
  toUserErrorMessage,
  validateEmailFormat,
  validateUsernameFormat,
  type NexusUserProfile,
} from "../services/authBridge";
import { OtpCodeInput } from "./OtpCodeInput";

const EMPTY_OTP = ["", "", "", "", "", ""];

function formatMmSs(totalSecs: number): string {
  const safe = Math.max(0, totalSecs);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export type AccountSettingsTab = "username" | "password" | "email";

interface AccountSettingsModalProps {
  profile: NexusUserProfile;
  initialTab: AccountSettingsTab;
  onClose: () => void;
  onProfileUpdated: (nextProfile: NexusUserProfile) => void;
}

export function AccountSettingsModal({
  profile,
  initialTab,
  onClose,
  onProfileUpdated,
}: AccountSettingsModalProps) {
  const [tab, setTab] = useState<AccountSettingsTab>(initialTab);
  const hasPassword = currentUserHasPassword();

  // Username reset state
  const [newUsername, setNewUsername] = useState(profile.username);
  const [unamePassword, setUnamePassword] = useState("");
  const [showUnamePw, setShowUnamePw] = useState(false);
  const [unameStatus, setUnameStatus] = useState<
    "idle" | "checking" | "available" | "taken" | "invalid" | "same"
  >("idle");
  const [unameSubmitting, setUnameSubmitting] = useState(false);
  const [unameFeedback, setUnameFeedback] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  // Password change / reset state
  const [currPassword, setCurrPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrPw, setShowCurrPw] = useState(false);
  const [showNextPw, setShowNextPw] = useState(false);
  const [pwSubmitting, setPwSubmitting] = useState(false);
  const [resetEmailBusy, setResetEmailBusy] = useState(false);
  const [pwFeedback, setPwFeedback] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  // Email change state (code-verified)
  const [newEmail, setNewEmail] = useState("");
  const [emailPw, setEmailPw] = useState("");
  const [showEmailPw, setShowEmailPw] = useState(false);
  const [emailOtpDigits, setEmailOtpDigits] = useState<string[]>(EMPTY_OTP);
  const [emailStep, setEmailStep] = useState<"request" | "verify">("request");
  const [emailResendEndsAt, setEmailResendEndsAt] = useState(0);
  const [emailExpiresEndsAt, setEmailExpiresEndsAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [emailResending, setEmailResending] = useState(false);
  const [emailSubmitting, setEmailSubmitting] = useState(false);
  const [emailFeedback, setEmailFeedback] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  const emailResendCountdown = Math.max(0, Math.ceil((emailResendEndsAt - nowMs) / 1000));
  const emailOtpExpiresSecs = Math.max(0, Math.ceil((emailExpiresEndsAt - nowMs) / 1000));
  const emailOtp = emailOtpDigits.join("");
  const pwStrength = evaluatePasswordStrength(nextPassword);
  const busy = unameSubmitting || pwSubmitting || resetEmailBusy || emailSubmitting || emailResending;

  useEffect(() => {
    if (tab !== "email" || emailStep !== "verify") return;
    if (emailResendEndsAt <= Date.now() && emailExpiresEndsAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= emailResendEndsAt && now >= emailExpiresEndsAt) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [tab, emailStep, emailResendEndsAt, emailExpiresEndsAt]);

  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) onClose();
      }
    };
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [onClose, busy]);

  // Live username availability check
  useEffect(() => {
    const trimmed = newUsername.trim();
    if (!trimmed || trimmed === profile.username) {
      setUnameStatus(trimmed === profile.username ? "same" : "idle");
      return;
    }
    if (validateUsernameFormat(trimmed)) {
      setUnameStatus("invalid");
      return;
    }
    let cancelled = false;
    setUnameStatus("checking");
    const timer = window.setTimeout(() => {
      void isUsernameAvailable(trimmed)
        .then((avail) => {
          if (!cancelled) setUnameStatus(avail ? "available" : "taken");
        })
        .catch(() => {
          if (!cancelled) setUnameStatus("idle");
        });
    }, 320);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [newUsername, profile.username]);

  const handleUsernameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setUnameSubmitting(true);
    setUnameFeedback(null);
    try {
      const updated = await changeUsernameWithPassword(newUsername, unamePassword);
      onProfileUpdated(updated);
      setUnamePassword("");
      setUnameFeedback({
        kind: "info",
        text: `Username updated to @${updated.username}.`,
      });
    } catch (err) {
      setUnameFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not update username. Please try again."),
      });
    } finally {
      setUnameSubmitting(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setPwFeedback(null);
    if (nextPassword.length < MIN_PASSWORD_LENGTH) {
      setPwFeedback({
        kind: "error",
        text: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      });
      return;
    }
    if (nextPassword !== confirmPassword) {
      setPwFeedback({ kind: "error", text: "New passwords do not match." });
      return;
    }
    setPwSubmitting(true);
    try {
      const msg = await changePasswordWithCurrent(currPassword, nextPassword);
      setCurrPassword("");
      setNextPassword("");
      setConfirmPassword("");
      setPwFeedback({ kind: "info", text: msg });
    } catch (err) {
      setPwFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not update password. Please try again."),
      });
    } finally {
      setPwSubmitting(false);
    }
  };

  const handleSendResetLink = async () => {
    if (busy) return;
    setResetEmailBusy(true);
    setPwFeedback(null);
    setUnameFeedback(null);
    try {
      const msg = await sendPasswordReset(profile.email);
      const notice = { kind: "info" as const, text: msg };
      if (tab === "username") setUnameFeedback(notice);
      else setPwFeedback(notice);
    } catch (err) {
      const notice = {
        kind: "error" as const,
        text: toUserErrorMessage(err, "Could not send password reset email. Please try again."),
      };
      if (tab === "username") setUnameFeedback(notice);
      else setPwFeedback(notice);
    } finally {
      setResetEmailBusy(false);
    }
  };

  const handleEmailResend = async () => {
    if (emailResendCountdown > 0 || busy) return;
    const trimmed = newEmail.trim().toLowerCase();
    setEmailResending(true);
    setEmailFeedback(null);
    try {
      const res = await requestEmailChangeOtp(trimmed, emailPw);
      const t = Date.now();
      setEmailOtpDigits(EMPTY_OTP);
      setNowMs(t);
      setEmailResendEndsAt(t + res.resendAfterSecs * 1000);
      setEmailExpiresEndsAt(t + (res.expiresInSecs ?? 600) * 1000);
      setEmailFeedback({ kind: "info", text: `New 6-digit code sent to ${res.email}.` });
    } catch (e2) {
      if (e2 instanceof AuthApiError && typeof e2.retryAfterSecs === "number") {
        const t = Date.now();
        setNowMs(t);
        setEmailResendEndsAt(t + e2.retryAfterSecs * 1000);
      }
      setEmailFeedback({
        kind: "error",
        text:
          e2 instanceof AuthApiError && e2.status === 401 && !hasPassword
            ? "Please sign out and sign back in to confirm your identity, then try again."
            : toUserErrorMessage(e2, "Could not resend verification code. Please try again."),
      });
    } finally {
      setEmailResending(false);
    }
  };

  const handleEmailChangeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setEmailFeedback(null);
    const trimmed = newEmail.trim().toLowerCase();
    const err = validateEmailFormat(trimmed);
    if (err) {
      setEmailFeedback({ kind: "error", text: err });
      return;
    }
    if (trimmed === profile.email.toLowerCase()) {
      setEmailFeedback({ kind: "error", text: "That is already your current email." });
      return;
    }
    setEmailSubmitting(true);
    try {
      if (emailStep === "request") {
        const res = await requestEmailChangeOtp(trimmed, emailPw);
        const t = Date.now();
        setEmailOtpDigits(EMPTY_OTP);
        setNowMs(t);
        setEmailResendEndsAt(t + res.resendAfterSecs * 1000);
        setEmailExpiresEndsAt(t + (res.expiresInSecs ?? 600) * 1000);
        setEmailStep("verify");
        setEmailFeedback({ kind: "info", text: res.message });
      } else {
        const updated = await confirmEmailChange(trimmed, emailPw, emailOtp);
        onProfileUpdated(updated);
        setEmailOtpDigits(EMPTY_OTP);
        setEmailResendEndsAt(0);
        setEmailExpiresEndsAt(0);
        setEmailPw("");
        setNewEmail("");
        setEmailStep("request");
        setEmailFeedback({ kind: "info", text: `Email updated to ${updated.email}.` });
      }
    } catch (e2) {
      if (e2 instanceof AuthApiError) {
        if (typeof e2.retryAfterSecs === "number") {
          const t = Date.now();
          setNowMs(t);
          setEmailResendEndsAt(t + e2.retryAfterSecs * 1000);
        }
        if (e2.code === "otp-invalid") {
          setEmailOtpDigits(EMPTY_OTP);
        } else if (
          e2.code === "otp-expired" ||
          e2.code === "otp-exhausted" ||
          e2.code === "otp-missing"
        ) {
          setEmailOtpDigits(EMPTY_OTP);
          setEmailExpiresEndsAt(0);
          setEmailResendEndsAt(0);
        }
      }
      setEmailFeedback({
        kind: "error",
        text:
          e2 instanceof AuthApiError && e2.status === 401 && !hasPassword
            ? "Please sign out and sign back in to confirm your identity, then try again."
            : toUserErrorMessage(e2, "Could not update email. Please try again."),
      });
    } finally {
      setEmailSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="modal-card account-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-settings-title"
      >
        <div className="card-floating-pill">
          <ShieldCheck size={12} strokeWidth={2.5} />
          <span>Account Settings</span>
        </div>

        <button
          type="button"
          className="win-btn modal-close-btn"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} strokeWidth={2} />
        </button>

        <div className="modal-header">
          <h2 id="account-settings-title">
            {tab === "username"
              ? "Reset Username"
              : tab === "email"
                ? "Change Email"
                : "Password & Reset"}
          </h2>
          <p>
            {tab === "username"
              ? "Change your unique @username. Password verification is required for security."
              : tab === "email"
                ? "Verify your new email with a 6-digit code. Your old email receives a security alert."
                : "Update your Nexus password directly or email yourself a secure reset link."}
          </p>
        </div>

        <div className="dash-segmented account-settings-tabs is-3col" role="tablist" aria-label="Account setting sections">
          <button
            role="tab"
            type="button"
            aria-selected={tab === "username"}
            className={`dash-seg-tab ${tab === "username" ? "is-active" : ""}`}
            disabled={busy}
            onClick={() => setTab("username")}
          >
            <AtSign size={12.5} strokeWidth={2.1} />
            <span>Username</span>
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={tab === "password"}
            className={`dash-seg-tab ${tab === "password" ? "is-active" : ""}`}
            disabled={busy}
            onClick={() => setTab("password")}
          >
            <KeyRound size={12.5} strokeWidth={2.1} />
            <span>Password</span>
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={tab === "email"}
            className={`dash-seg-tab ${tab === "email" ? "is-active" : ""}`}
            disabled={busy}
            onClick={() => setTab("email")}
          >
            <Mail size={12.5} strokeWidth={2.1} />
            <span>Email</span>
          </button>
        </div>

        {tab === "email" ? (
          <form className="auth-form" onSubmit={(e) => void handleEmailChangeSubmit(e)}>
            <div className="field-group">
              <span className="field-label">Current Email</span>
              <div className="modal-email-pill">{profile.email}</div>
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="settings-new-email">
                New Email
                <span className="field-required">*</span>
              </label>
              <div className="input-shell">
                <input
                  id="settings-new-email"
                  type="email"
                  className="input-control"
                  autoComplete="email"
                  placeholder="new@example.com"
                  disabled={emailStep === "verify" || busy}
                  value={newEmail}
                  onChange={(e) => {
                    setNewEmail(e.target.value);
                    if (emailFeedback) setEmailFeedback(null);
                  }}
                />
                <span className="input-icon-end" aria-hidden="true">
                  <Mail size={15} strokeWidth={2} />
                </span>
              </div>
            </div>

            {hasPassword ? (
              <div className="field-group">
                <label className="field-label" htmlFor="settings-email-pw">
                  Current Password
                  <span className="field-required">*</span>
                </label>
                <div className="input-shell">
                  <input
                    id="settings-email-pw"
                    type={showEmailPw ? "text" : "password"}
                    className="input-control"
                    autoComplete="current-password"
                    placeholder="Verify current password"
                    disabled={emailStep === "verify" || busy}
                    value={emailPw}
                    onChange={(e) => {
                      setEmailPw(e.target.value);
                      if (emailFeedback) setEmailFeedback(null);
                    }}
                  />
                  <button
                    type="button"
                    className="input-icon-end input-icon-btn"
                    onClick={() => setShowEmailPw((p) => !p)}
                    aria-label={showEmailPw ? "Hide password" : "Show password"}
                  >
                    {showEmailPw ? <EyeOff size={16} strokeWidth={2} /> : <Eye size={16} strokeWidth={2} />}
                  </button>
                </div>
              </div>
            ) : (
              <div className="feedback-banner" role="status">
                Changing your email without a password requires a recent sign-in (within the last
                10 minutes). If prompted, sign out and sign back in first.
              </div>
            )}

            {emailStep === "verify" && (
              <div className="field-group">
                <div className="field-label-row">
                  <label className="field-label" htmlFor="settings-email-otp-0">
                    6-Digit Verification Code
                    <span className="field-required">*</span>
                  </label>
                  <span className={`field-hint ${emailOtpExpiresSecs === 0 ? "field-hint--err" : ""}`}>
                    {emailOtpExpiresSecs > 0
                      ? `Expires in ${formatMmSs(emailOtpExpiresSecs)}`
                      : "Code expired"}
                  </span>
                </div>
                <OtpCodeInput
                  idPrefix="settings-email-otp"
                  digits={emailOtpDigits}
                  onChange={setEmailOtpDigits}
                  disabled={emailSubmitting || emailResending}
                />
                <div className="otp-meta-row">
                  <span className="field-hint">Sent to {newEmail.trim().toLowerCase()}</span>
                  <button
                    type="button"
                    className="text-link otp-resend-btn"
                    disabled={emailResendCountdown > 0 || emailResending || emailSubmitting}
                    onClick={() => void handleEmailResend()}
                  >
                    <RefreshCw size={12} strokeWidth={2.2} className={emailResending ? "is-spinning" : ""} />
                    <span>
                      {emailResending
                        ? "Sending..."
                        : emailResendCountdown > 0
                          ? `Resend in ${emailResendCountdown}s`
                          : "Resend code"}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {emailFeedback && (
              <div
                className={`feedback-banner ${emailFeedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="status"
              >
                {emailFeedback.text}
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="modal-secondary-btn"
                disabled={busy}
                onClick={() => {
                  if (emailStep === "verify") {
                    setEmailStep("request");
                    setEmailOtpDigits(EMPTY_OTP);
                    setEmailResendEndsAt(0);
                    setEmailExpiresEndsAt(0);
                    setEmailFeedback(null);
                  } else {
                    onClose();
                  }
                }}
              >
                {emailStep === "verify" ? "Back" : "Cancel"}
              </button>
              <button
                type="submit"
                className="primary-btn modal-primary-btn"
                disabled={
                  busy ||
                  !newEmail.trim() ||
                  (hasPassword && !emailPw) ||
                  (emailStep === "verify" && emailOtp.length !== 6)
                }
              >
                {emailSubmitting
                  ? emailStep === "request"
                    ? "Sending code..."
                    : "Updating..."
                  : emailStep === "request"
                    ? "Send Verification Code"
                    : "Verify & Update Email"}
              </button>
            </div>
          </form>
        ) : tab === "username" ? (
          <form className="auth-form" onSubmit={(e) => void handleUsernameSubmit(e)}>
            <div className="field-group">
              <div className="field-label-row">
                <label className="field-label" htmlFor="settings-new-username">
                  New Username
                  <span className="field-required">*</span>
                </label>
                {unameStatus === "checking" && (
                  <span className="field-hint">Checking...</span>
                )}
                {unameStatus === "available" && (
                  <span className="field-hint field-hint--ok">
                    <Check size={11} strokeWidth={2.5} /> Available
                  </span>
                )}
                {unameStatus === "taken" && (
                  <span className="field-hint field-hint--err">Already taken</span>
                )}
                {unameStatus === "invalid" && (
                  <span className="field-hint field-hint--err">3–20 chars (A–Z, 0–9, _)</span>
                )}
                {unameStatus === "same" && (
                  <span className="field-hint">Current username</span>
                )}
              </div>
              <div className="input-shell">
                <input
                  id="settings-new-username"
                  name="newUsername"
                  className="input-control"
                  type="text"
                  autoComplete="username"
                  placeholder="new_username"
                  maxLength={20}
                  disabled={busy}
                  value={newUsername}
                  onChange={(e) => {
                    setNewUsername(e.target.value);
                    if (unameFeedback) setUnameFeedback(null);
                  }}
                />
                <span className="input-icon-end" aria-hidden="true">
                  <AtSign size={15} strokeWidth={2} />
                </span>
              </div>
            </div>

            {hasPassword ? (
              <div className="field-group">
                <label className="field-label" htmlFor="settings-uname-password">
                  Verify Current Password
                  <span className="field-required">*</span>
                </label>
                <div className="input-shell">
                  <input
                    id="settings-uname-password"
                    name="currentPassword"
                    className="input-control"
                    type={showUnamePw ? "text" : "password"}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    disabled={busy}
                    value={unamePassword}
                    onChange={(e) => {
                      setUnamePassword(e.target.value);
                      if (unameFeedback) setUnameFeedback(null);
                    }}
                  />
                  <button
                    type="button"
                    className="input-icon-end input-icon-btn"
                    onClick={() => setShowUnamePw((p) => !p)}
                    aria-label={showUnamePw ? "Hide password" : "Show password"}
                  >
                    {showUnamePw ? <EyeOff size={16} strokeWidth={2} /> : <Eye size={16} strokeWidth={2} />}
                  </button>
                </div>
              </div>
            ) : (
              <div className="feedback-banner" role="status">
                No password is set on this account yet. Send yourself a password setup email
                first, then come back to verify and change your username.
              </div>
            )}

            {unameFeedback && (
              <div
                className={`feedback-banner ${unameFeedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="status"
              >
                {unameFeedback.text}
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="modal-secondary-btn"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </button>
              {hasPassword ? (
                <button
                  type="submit"
                  className="primary-btn modal-primary-btn"
                  disabled={
                    busy ||
                    !unamePassword ||
                    unameStatus === "invalid" ||
                    unameStatus === "taken" ||
                    unameStatus === "same" ||
                    unameStatus === "checking" ||
                    !newUsername.trim()
                  }
                >
                  {unameSubmitting ? "Saving..." : "Update Username"}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-btn modal-primary-btn"
                  disabled={busy}
                  onClick={() => void handleSendResetLink()}
                >
                  {resetEmailBusy ? "Sending..." : "Send Password Setup Email"}
                </button>
              )}
            </div>
          </form>
        ) : (
          <div className="auth-form">
            {hasPassword && (
              <form className="auth-form" onSubmit={(e) => void handlePasswordSubmit(e)}>
                <div className="field-group">
                  <label className="field-label" htmlFor="settings-curr-pw">
                    Current Password
                    <span className="field-required">*</span>
                  </label>
                  <div className="input-shell">
                    <input
                      id="settings-curr-pw"
                      name="currentPassword"
                      className="input-control"
                      type={showCurrPw ? "text" : "password"}
                      autoComplete="current-password"
                      placeholder="Current password"
                      disabled={busy}
                      value={currPassword}
                      onChange={(e) => {
                        setCurrPassword(e.target.value);
                        if (pwFeedback) setPwFeedback(null);
                      }}
                    />
                    <button
                      type="button"
                      className="input-icon-end input-icon-btn"
                      onClick={() => setShowCurrPw((p) => !p)}
                      aria-label={showCurrPw ? "Hide password" : "Show password"}
                    >
                      {showCurrPw ? <EyeOff size={16} strokeWidth={2} /> : <Eye size={16} strokeWidth={2} />}
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="settings-new-pw">
                      New Password
                      <span className="field-required">*</span>
                    </label>
                    {pwStrength.label && (
                      <span className="field-hint">{pwStrength.label}</span>
                    )}
                  </div>
                  <div className="input-shell">
                    <input
                      id="settings-new-pw"
                      name="newPassword"
                      className="input-control"
                      type={showNextPw ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                      disabled={busy}
                      value={nextPassword}
                      onChange={(e) => {
                        setNextPassword(e.target.value);
                        if (pwFeedback) setPwFeedback(null);
                      }}
                    />
                    <button
                      type="button"
                      className="input-icon-end input-icon-btn"
                      onClick={() => setShowNextPw((p) => !p)}
                      aria-label={showNextPw ? "Hide password" : "Show password"}
                    >
                      {showNextPw ? <EyeOff size={16} strokeWidth={2} /> : <Eye size={16} strokeWidth={2} />}
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="settings-confirm-pw">
                      Confirm New Password
                      <span className="field-required">*</span>
                    </label>
                    {confirmPassword && (
                      <span
                        className={`field-hint ${
                          nextPassword === confirmPassword ? "field-hint--ok" : "field-hint--err"
                        }`}
                      >
                        {nextPassword === confirmPassword
                          ? "Passwords match"
                          : "Passwords do not match"}
                      </span>
                    )}
                  </div>
                  <div className="input-shell">
                    <input
                      id="settings-confirm-pw"
                      name="confirmNewPassword"
                      className="input-control"
                      type={showNextPw ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder="Re-enter new password"
                      disabled={busy}
                      value={confirmPassword}
                      onChange={(e) => {
                        setConfirmPassword(e.target.value);
                        if (pwFeedback) setPwFeedback(null);
                      }}
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  className="primary-btn modal-primary-btn"
                  disabled={
                    busy ||
                    !currPassword ||
                    nextPassword.length < MIN_PASSWORD_LENGTH ||
                    !confirmPassword
                  }
                >
                  {pwSubmitting ? "Updating..." : "Update Password"}
                </button>
              </form>
            )}

            <div className="oauth-divider">
              <span>{hasPassword ? "OR RESET VIA EMAIL" : "SET OR RESET VIA EMAIL"}</span>
            </div>

            <button
              type="button"
              className="modal-secondary-btn account-reset-email-btn"
              disabled={busy}
              onClick={() => void handleSendResetLink()}
            >
              <Mail size={14} strokeWidth={2} />
              <span>
                {resetEmailBusy
                  ? "Sending reset link..."
                  : `Send password reset link to ${profile.email}`}
              </span>
            </button>

            {pwFeedback && (
              <div
                className={`feedback-banner ${pwFeedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="status"
              >
                {pwFeedback.text}
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
