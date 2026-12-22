import { useEffect, useState, type FormEvent } from "react";
import { AtSign, Check, Eye, EyeOff, KeyRound, Mail, ShieldCheck, X } from "lucide-react";
import {
  changePasswordWithCurrent,
  changeUsernameWithPassword,
  currentUserHasPassword,
  evaluatePasswordStrength,
  isUsernameAvailable,
  MIN_PASSWORD_LENGTH,
  sendPasswordReset,
  validateUsernameFormat,
  type NexusUserProfile,
} from "../services/authBridge";

export type AccountSettingsTab = "username" | "password";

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

  const pwStrength = evaluatePasswordStrength(nextPassword);
  const busy = unameSubmitting || pwSubmitting || resetEmailBusy;

  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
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
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUnameSubmitting(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPwFeedback(null);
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
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPwSubmitting(false);
    }
  };

  const handleSendResetLink = async () => {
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
        text: err instanceof Error ? err.message : String(err),
      };
      if (tab === "username") setUnameFeedback(notice);
      else setPwFeedback(notice);
    } finally {
      setResetEmailBusy(false);
    }
  };

  return (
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
            {tab === "username" ? "Reset Username" : "Password & Reset"}
          </h2>
          <p>
            {tab === "username"
              ? "Change your unique @username. Password verification is required for security."
              : "Update your Nexus password directly or email yourself a secure reset link."}
          </p>
        </div>

        <div className="dash-segmented account-settings-tabs" role="tablist" aria-label="Account setting sections">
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
        </div>

        {tab === "username" ? (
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
                No password is set on this OAuth account yet. Send yourself a password setup email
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
    </div>
  );
}
