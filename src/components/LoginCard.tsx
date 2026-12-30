import { useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  AtSign,
  Check,
  Eye,
  EyeOff,
  Lock,
  MailCheck,
  RefreshCw,
  User,
} from "lucide-react";
import {
  AuthApiError,
  cancelBrowserOAuth,
  clearPendingOAuthLink,
  completeOAuthSetup,
  confirmAccountRecovery,
  evaluatePasswordStrength,
  isUsernameAvailable,
  loginWithEmail,
  logoutCurrentUser,
  requestAccountRecoveryOtp,
  requestEmailRegistrationOtp,
  resendEmailRegistrationOtp,
  sendPasswordReset,
  signInWithGitHub,
  signInWithGoogle,
  toUserErrorMessage,
  validateEmailFormat,
  validateUsernameFormat,
  verifyEmailOtpAndCreateAccount,
  type NexusUserProfile,
  type PendingDeletionInfo,
} from "../services/authBridge";
import { OtpCodeInput } from "./OtpCodeInput";
import { QrLoginPanel } from "./QrLoginPanel";

type AuthMode =
  | "login"
  | "register"
  | "verify-otp"
  | "reset"
  | "complete-setup"
  | "recover-account";

interface LoginCardProps {
  tiltX: number;
  tiltY: number;
  initialSetup?: { userEmail: string; suggestedName: string } | null;
  initialPendingDeletion?: PendingDeletionInfo | null;
  initialNotice?: { kind: "info" | "error"; text: string } | null;
  onNoticeConsumed?: () => void;
  onClearPendingDeletion?: () => void;
  onAuthenticated: (profile: NexusUserProfile) => void;
}

const EMPTY_OTP = ["", "", "", "", "", ""];

function formatMmSs(totalSecs: number): string {
  const safe = Math.max(0, totalSecs);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatTimeRemaining(purgeAt: number): string {
  const diffMs = Math.max(0, purgeAt - Date.now());
  const totalHours = Math.ceil(diffMs / (60 * 60 * 1000));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0) {
    return `${days} day${days === 1 ? "" : "s"}${hours > 0 ? ` ${hours} hr${hours === 1 ? "" : "s"}` : ""} remaining`;
  }
  if (totalHours > 0) {
    return `${totalHours} hour${totalHours === 1 ? "" : "s"} remaining`;
  }
  return "Less than 1 hour remaining";
}

export function LoginCard({
  tiltX,
  tiltY,
  initialSetup,
  initialPendingDeletion,
  initialNotice,
  onNoticeConsumed,
  onClearPendingDeletion,
  onAuthenticated,
}: LoginCardProps) {
  const [mode, setMode] = useState<AuthMode>(
    initialPendingDeletion ? "recover-account" : initialSetup ? "complete-setup" : "login"
  );
  const [email, setEmail] = useState(
    initialPendingDeletion?.email ?? initialSetup?.userEmail ?? ""
  );
  const [username, setUsername] = useState(
    initialPendingDeletion?.username ?? initialSetup?.suggestedName ?? ""
  );
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resendingOtp, setResendingOtp] = useState(false);
  const [oauthWaiting, setOauthWaiting] = useState<"google" | "github" | null>(null);
  const [usernameStatus, setUsernameStatus] = useState<
    "idle" | "checking" | "available" | "taken" | "invalid"
  >("idle");
  const [otpDigits, setOtpDigits] = useState<string[]>(EMPTY_OTP);
  const [resendEndsAt, setResendEndsAt] = useState(0);
  const [expiresEndsAt, setExpiresEndsAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [otpUsernameConflict, setOtpUsernameConflict] = useState(false);
  const [deletionInfo, setDeletionInfo] = useState<PendingDeletionInfo | null>(
    initialPendingDeletion ?? null
  );
  const [recoverStep, setRecoverStep] = useState<"prompt" | "password" | "otp">("prompt");
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(
    initialNotice ?? null
  );

  const resendCountdown = Math.max(0, Math.ceil((resendEndsAt - nowMs) / 1000));
  const otpExpiresSecs = Math.max(0, Math.ceil((expiresEndsAt - nowMs) / 1000));
  const otpValue = otpDigits.join("");
  const passwordStrength = evaluatePasswordStrength(password);

  useEffect(() => {
    if (initialNotice) {
      setFeedback(initialNotice);
      onNoticeConsumed?.();
    }
  }, [initialNotice, onNoticeConsumed]);

  useEffect(() => {
    if (initialPendingDeletion) {
      setDeletionInfo(initialPendingDeletion);
      setEmail(initialPendingDeletion.email);
      setUsername(initialPendingDeletion.username);
      setPassword("");
      setConfirmPassword("");
      setOtpDigits(EMPTY_OTP);
      setRecoverStep("prompt");
      setFeedback(null);
      setMode("recover-account");
    }
  }, [initialPendingDeletion]);

  useEffect(() => {
    if (initialSetup) {
      setEmail(initialSetup.userEmail);
      setUsername((prev) => prev || initialSetup.suggestedName);
      setPassword("");
      setConfirmPassword("");
      setOtpDigits(EMPTY_OTP);
      setMode("complete-setup");
    }
  }, [initialSetup]);

  useEffect(() => {
    const isOtpScreen = mode === "verify-otp" || (mode === "recover-account" && recoverStep === "otp");
    if (!isOtpScreen) return;
    if (resendEndsAt <= Date.now() && expiresEndsAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= resendEndsAt && now >= expiresEndsAt) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [mode, recoverStep, resendEndsAt, expiresEndsAt]);

  useEffect(() => {
    if (mode !== "register" && mode !== "complete-setup") {
      setUsernameStatus("idle");
      return;
    }
    const trimmed = username.trim();
    if (!trimmed) {
      setUsernameStatus("idle");
      return;
    }
    if (validateUsernameFormat(trimmed)) {
      setUsernameStatus("invalid");
      return;
    }

    let cancelled = false;
    setUsernameStatus("checking");
    const timer = window.setTimeout(() => {
      void isUsernameAvailable(trimmed)
        .then((ok) => {
          if (!cancelled) setUsernameStatus(ok ? "available" : "taken");
        })
        .catch(() => {
          if (!cancelled) setUsernameStatus("idle");
        });
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [username, mode]);

  const switchMode = (next: AuthMode, opts?: { preserveCredentials?: boolean }) => {
    if (next === "register" || next === "reset") {
      clearPendingOAuthLink();
    }
    if (next !== "recover-account") {
      setDeletionInfo(null);
      setRecoverStep("prompt");
      onClearPendingDeletion?.();
    }
    setMode(next);
    setFeedback(null);
    setOtpUsernameConflict(false);
    if (!opts?.preserveCredentials) {
      setPassword("");
      setConfirmPassword("");
      setOtpDigits(EMPTY_OTP);
      setResendEndsAt(0);
      setExpiresEndsAt(0);
    }
  };

  const enterPendingDeletionState = (info: PendingDeletionInfo) => {
    setDeletionInfo(info);
    setEmail(info.email);
    setUsername(info.username);
    setPassword("");
    setConfirmPassword("");
    setOtpDigits(EMPTY_OTP);
    setRecoverStep("prompt");
    setFeedback(null);
    setMode("recover-account");
  };

  const applyNeedsLinkState = (userEmail: string, pendingProvider: "google" | "github") => {
    if (userEmail) setEmail(userEmail);
    setPassword("");
    setConfirmPassword("");
    setMode("login");
    const pendingLabel = pendingProvider === "github" ? "GitHub" : "Google";
    const altLabel = pendingProvider === "github" ? "Google" : "GitHub";
    setFeedback({
      kind: "info",
      text: `An account already exists for ${userEmail || "this email"}. Log in with your password or ${altLabel} once to link ${pendingLabel}.`,
    });
  };

  const handleResendOtp = async () => {
    if (resendCountdown > 0 || resendingOtp || submitting) return;
    setResendingOtp(true);
    setFeedback(null);
    setOtpUsernameConflict(false);
    try {
      const dispatch =
        mode === "recover-account"
          ? await requestAccountRecoveryOtp(email, password)
          : await resendEmailRegistrationOtp(email, username);
      if ("alreadyActive" in dispatch && dispatch.alreadyActive) {
        switchMode("login");
        setFeedback({ kind: "info", text: dispatch.message });
        return;
      }
      const t = Date.now();
      setEmail(dispatch.email);
      setOtpDigits(EMPTY_OTP);
      setNowMs(t);
      setResendEndsAt(t + dispatch.resendAfterSecs * 1000);
      setExpiresEndsAt(t + dispatch.expiresInSecs * 1000);
      setFeedback({
        kind: "info",
        text: `New 6-digit code sent to ${dispatch.email}. Check your inbox or spam folder.`,
      });
    } catch (err) {
      if (err instanceof AuthApiError && typeof err.retryAfterSecs === "number") {
        const t = Date.now();
        setNowMs(t);
        setResendEndsAt(t + err.retryAfterSecs * 1000);
      }
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not resend verification code. Please try again."),
      });
    } finally {
      setResendingOtp(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || resendingOtp) return;
    if (mode === "recover-account" && recoverStep === "prompt") {
      setRecoverStep("password");
      setFeedback(null);
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    setOtpUsernameConflict(false);

    try {
      if (mode === "login") {
        const res = await loginWithEmail(email, password, rememberMe);
        if (res.status === "authenticated") {
          onAuthenticated(res.profile);
        } else if (res.status === "pending_deletion") {
          enterPendingDeletionState(res.info);
        } else if (res.status === "purged") {
          setPassword("");
          setFeedback({ kind: "error", text: res.message });
        } else if (res.status === "needs_link") {
          applyNeedsLinkState(res.userEmail, res.pendingProvider);
        } else {
          setEmail(res.userEmail);
          setUsername(res.suggestedName);
          setPassword("");
          setMode("complete-setup");
        }
      } else if (mode === "register") {
        const dispatch = await requestEmailRegistrationOtp(
          email,
          username,
          password,
          confirmPassword
        );
        const t = Date.now();
        setEmail(dispatch.email);
        setOtpDigits(EMPTY_OTP);
        setNowMs(t);
        setResendEndsAt(t + dispatch.resendAfterSecs * 1000);
        setExpiresEndsAt(t + dispatch.expiresInSecs * 1000);
        setMode("verify-otp");
        setFeedback({
          kind: "info",
          text: `We sent a 6-digit code to ${dispatch.email}. Paste it below to verify your email.`,
        });
      } else if (mode === "verify-otp") {
        const res = await verifyEmailOtpAndCreateAccount(
          email,
          username,
          otpValue,
          password,
          true
        );
        if (res.status === "authenticated") {
          onAuthenticated(res.profile);
        }
      } else if (mode === "recover-account") {
        if (recoverStep === "password") {
          const dispatch = await requestAccountRecoveryOtp(email, password);
          if (dispatch.alreadyActive) {
            switchMode("login");
            setFeedback({ kind: "info", text: dispatch.message });
            return;
          }
          const t = Date.now();
          setOtpDigits(EMPTY_OTP);
          setNowMs(t);
          setResendEndsAt(t + dispatch.resendAfterSecs * 1000);
          setExpiresEndsAt(t + dispatch.expiresInSecs * 1000);
          setRecoverStep("otp");
          setFeedback({
            kind: "info",
            text: `Recovery code sent to ${dispatch.email}. Paste it below to cancel deletion.`,
          });
        } else {
          const res = await confirmAccountRecovery(email, password, otpValue, true);
          if (res.status === "authenticated") {
            onAuthenticated(res.profile);
          } else if (res.status === "needs_setup") {
            setEmail(res.userEmail);
            setUsername(res.suggestedName);
            setPassword("");
            setMode("complete-setup");
          }
        }
      } else if (mode === "complete-setup") {
        const res = await completeOAuthSetup(username, password, confirmPassword);
        if (res.status === "authenticated") {
          onAuthenticated(res.profile);
        }
      } else {
        const msg = await sendPasswordReset(email);
        setFeedback({ kind: "info", text: msg });
      }
    } catch (err) {
      if (mode === "register" && err instanceof AuthApiError && typeof err.retryAfterSecs === "number") {
        const t = Date.now();
        setNowMs(t);
        setResendEndsAt(t + err.retryAfterSecs * 1000);
      }
      if ((mode === "verify-otp" || (mode === "recover-account" && recoverStep === "otp")) && err instanceof AuthApiError) {
        if (err.code === "username-taken") {
          setOtpUsernameConflict(true);
        } else if (err.code === "otp-invalid") {
          setOtpDigits(EMPTY_OTP);
        } else if (err.code === "account-purged") {
          switchMode("login");
          setFeedback({
            kind: "error",
            text: toUserErrorMessage(err, "This account has been permanently deleted."),
          });
          return;
        } else if (
          err.code === "otp-expired" ||
          err.code === "otp-exhausted" ||
          err.code === "otp-missing"
        ) {
          setOtpDigits(EMPTY_OTP);
          setExpiresEndsAt(0);
          setResendEndsAt(0);
        }
      }
      if (mode === "recover-account" && err instanceof AuthApiError && err.code === "account-purged") {
        switchMode("login");
        setFeedback({
          kind: "error",
          text: toUserErrorMessage(err, "This account has been permanently deleted."),
        });
        return;
      }
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Something went wrong. Please try again."),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleOAuthSignIn = async (provider: "google" | "github") => {
    if (submitting || resendingOtp) return;
    const label = provider === "github" ? "GitHub" : "Google";
    setSubmitting(true);
    setOauthWaiting(provider);
    setFeedback(null);
    try {
      const res = provider === "github" ? await signInWithGitHub() : await signInWithGoogle();
      if (res.status === "authenticated") {
        onAuthenticated(res.profile);
      } else if (res.status === "pending_deletion") {
        enterPendingDeletionState(res.info);
      } else if (res.status === "purged") {
        setFeedback({ kind: "error", text: res.message });
      } else if (res.status === "needs_link") {
        applyNeedsLinkState(res.userEmail, res.pendingProvider);
      } else {
        setEmail(res.userEmail);
        setUsername(res.suggestedName);
        setPassword("");
        setConfirmPassword("");
        setMode("complete-setup");
        setFeedback({
          kind: "info",
          text: `${label} verified! Pick a unique username and password to finish setup.`,
        });
      }
    } catch (err) {
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, `${label} sign-in failed. Please try again.`),
      });
    } finally {
      setOauthWaiting(null);
      setSubmitting(false);
    }
  };

  const handleCancelOAuth = async () => {
    await cancelBrowserOAuth();
    clearPendingOAuthLink();
    setOauthWaiting(null);
    setSubmitting(false);
    setFeedback({ kind: "info", text: "Browser sign-in cancelled." });
  };

  const handleSwitchAccount = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      clearPendingOAuthLink();
      await logoutCurrentUser();
      setPassword("");
      setConfirmPassword("");
      setOtpDigits(EMPTY_OTP);
      setMode("login");
      setFeedback(null);
    } finally {
      setSubmitting(false);
    }
  };

  const renderEmailHint = () => {
    if (mode !== "register" && mode !== "reset") return null;
    const trimmed = email.trim();
    if (!trimmed) return null;
    if (validateEmailFormat(trimmed)) {
      return <span className="field-hint field-hint--err">Enter a valid email address</span>;
    }
    return null;
  };

  const renderUsernameHint = () => {
    if (usernameStatus === "checking") {
      return <span className="field-hint">Checking availability...</span>;
    }
    if (usernameStatus === "available") {
      return <span className="field-hint field-hint--ok">@{username.trim()} is available</span>;
    }
    if (usernameStatus === "taken") {
      return <span className="field-hint field-hint--err">@{username.trim()} is already taken</span>;
    }
    if (usernameStatus === "invalid") {
      return (
        <span className="field-hint field-hint--err">
          3–20 chars (letters, numbers, underscores)
        </span>
      );
    }
    return null;
  };

  const renderConfirmHint = () => {
    if (!confirmPassword) return null;
    if (password === confirmPassword) {
      return <span className="field-hint field-hint--ok">Passwords match</span>;
    }
    return <span className="field-hint field-hint--err">Passwords do not match</span>;
  };

  const showPasswordStrength =
    (mode === "register" || mode === "complete-setup") && password.length > 0;
  const showOAuthRow = mode === "login" || mode === "register" || mode === "reset";
  const isOtpStep =
    mode === "verify-otp" || (mode === "recover-account" && recoverStep === "otp");
  const isPrimaryDisabled =
    submitting ||
    resendingOtp ||
    (isOtpStep && otpValue.length < 6) ||
    (mode === "recover-account" && recoverStep === "password" && !password);

  return (
    <div
      className="auth-float-wrapper"
      style={{
        transform: `rotateX(${tiltY * 1.4}deg) rotateY(${tiltX * 1.6}deg)`,
      }}
    >
      <section className="auth-card" aria-label="Nexus authentication">
        <div className="mobile-brand-mark" aria-label="Nexus">
          <svg
            width="120"
            height="28"
            viewBox="0 0 120 28"
            fill="none"
            role="img"
            aria-label="NEXUS"
          >
            <text
              x="47"
              y="22"
              textAnchor="end"
              fill="#FFFFFF"
              fontFamily="Inter, Roboto, 'Segoe UI', system-ui, -apple-system, sans-serif"
              fontSize="23"
              fontWeight="800"
              letterSpacing="0.8"
            >
              NE
            </text>
            <path
              d="M50 6.2C54.2 6.2 56.2 11.4 60 14C63.8 16.6 65.8 21.8 70 21.8"
              stroke="#FFFFFF"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
            <path
              d="M50 21.8C54.2 21.8 56.2 16.6 60 14C63.8 11.4 65.8 6.2 70 6.2"
              stroke="#FFFFFF"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
            <text
              x="73"
              y="22"
              textAnchor="start"
              fill="#FFFFFF"
              fontFamily="Inter, Roboto, 'Segoe UI', system-ui, -apple-system, sans-serif"
              fontSize="23"
              fontWeight="800"
              letterSpacing="0.8"
            >
              US
            </text>
          </svg>
        </div>

        <div className="card-floating-pill">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M6 18V6L18 18V6"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>Nexus Access</span>
        </div>

        <div className={`auth-grid ${mode !== "login" ? "auth-grid--single" : ""}`}>
          {/* Left Column: Email, Username, Password, OTP Verification, Recovery, OAuth */}
          <div>
            <div className="auth-header">
              <h1 className="auth-title">
                {mode === "login"
                  ? "Welcome back!"
                  : mode === "register"
                    ? "Create account"
                    : mode === "verify-otp"
                      ? "Verify your email"
                      : mode === "recover-account"
                        ? "Recover account?"
                        : mode === "complete-setup"
                          ? "Final account setup"
                          : "Reset password"}
              </h1>
              <p className="auth-subtitle">
                {mode === "login"
                  ? "We're so excited to see you in orbit again."
                  : mode === "register"
                    ? "Use any email address — we'll send a 6-digit verification code."
                    : mode === "verify-otp"
                      ? "Paste the 6-digit code from your inbox to create your account."
                      : mode === "recover-account"
                        ? recoverStep === "prompt"
                          ? "This account is currently scheduled for deletion."
                          : recoverStep === "password"
                            ? "Confirm your password to receive a recovery code."
                            : "Paste the 6-digit recovery code to cancel deletion."
                        : mode === "complete-setup"
                          ? "Choose your unique username and password to finish."
                          : "Enter your registered email and we will send a reset link."}
              </p>
            </div>

            <form className="auth-form" onSubmit={handleSubmit}>
              <div className="auth-cred-card">
              {mode === "complete-setup" ? (
                <div className="verified-email-pill">
                  <AtSign size={14} strokeWidth={2} />
                  <span className="verified-email-text">{email}</span>
                  <span className="verified-tag">Verified</span>
                </div>
              ) : mode === "verify-otp" ? (
                <div className="verified-email-pill">
                  <MailCheck size={14} strokeWidth={2} />
                  <span className="verified-email-text">{email}</span>
                  <button
                    type="button"
                    className="verified-edit-btn"
                    disabled={submitting || resendingOtp}
                    onClick={() => switchMode("register", { preserveCredentials: true })}
                  >
                    Change
                  </button>
                </div>
              ) : mode === "recover-account" ? (
                <>
                  <div className="danger-notice">
                    <AlertTriangle size={16} strokeWidth={2.2} />
                    <span>
                      {deletionInfo ? (
                        <>
                          Scheduled for permanent deletion on{" "}
                          <strong>{new Date(deletionInfo.purgeAt).toLocaleString()}</strong> (
                          {formatTimeRemaining(deletionInfo.purgeAt)}).
                        </>
                      ) : (
                        "Scheduled for permanent deletion within 7 days."
                      )}
                    </span>
                  </div>
                  <div className="verified-email-pill">
                    <AtSign size={14} strokeWidth={2} />
                    <span className="verified-email-text">{email}</span>
                    {username && <span className="verified-tag">@{username}</span>}
                  </div>
                </>
              ) : (
                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="auth-email">
                      Email
                      <span className="field-required">*</span>
                    </label>
                    {renderEmailHint()}
                  </div>
                  <div className="input-shell">
                    <input
                      id="auth-email"
                      name="email"
                      className="input-control"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                    <span className="input-icon-end" aria-hidden="true">
                      <AtSign size={16} strokeWidth={2} />
                    </span>
                  </div>
                </div>
              )}

              {(mode === "register" || mode === "complete-setup") && (
                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="auth-username">
                      Username
                      <span className="field-required">*</span>
                    </label>
                    {renderUsernameHint()}
                  </div>
                  <div className="input-shell">
                    <input
                      id="auth-username"
                      name="username"
                      className="input-control"
                      type="text"
                      autoComplete="username"
                      placeholder="What we call you?"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                    <span className="input-icon-end" aria-hidden="true">
                      <User size={16} strokeWidth={2} />
                    </span>
                  </div>
                </div>
              )}

              {isOtpStep && (
                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor={mode === "recover-account" ? "rec-otp-0" : "otp-digit-0"}>
                      6-Digit {mode === "recover-account" ? "Recovery" : "Verification"} Code
                      <span className="field-required">*</span>
                    </label>
                    <span className={`field-hint ${otpExpiresSecs === 0 ? "field-hint--err" : ""}`}>
                      {otpExpiresSecs > 0
                        ? `Expires in ${formatMmSs(otpExpiresSecs)}`
                        : "Code expired"}
                    </span>
                  </div>

                  <OtpCodeInput
                    idPrefix={mode === "recover-account" ? "rec-otp" : "otp-digit"}
                    digits={otpDigits}
                    onChange={setOtpDigits}
                    disabled={submitting || resendingOtp}
                  />

                  <div className="otp-meta-row">
                    {mode === "recover-account" ? (
                      <button
                        type="button"
                        className="text-link"
                        disabled={submitting || resendingOtp}
                        onClick={() => {
                          setRecoverStep("password");
                          setOtpDigits(EMPTY_OTP);
                          setFeedback(null);
                        }}
                      >
                        Back
                      </button>
                    ) : (
                      <span className="field-hint">
                        Claiming <strong>@{username.trim()}</strong>
                      </span>
                    )}
                    <button
                      type="button"
                      className="text-link otp-resend-btn"
                      disabled={resendCountdown > 0 || resendingOtp || submitting}
                      onClick={() => void handleResendOtp()}
                    >
                      <RefreshCw size={12} strokeWidth={2.2} className={resendingOtp ? "is-spinning" : ""} />
                      <span>
                        {resendingOtp
                          ? "Sending..."
                          : resendCountdown > 0
                            ? `Resend in ${resendCountdown}s`
                            : "Resend code"}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {(mode === "login" ||
                mode === "register" ||
                mode === "complete-setup" ||
                (mode === "recover-account" && recoverStep === "password")) && (
                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="auth-password">
                      {mode === "complete-setup" || mode === "register"
                        ? "Create Password"
                        : "Password"}
                      <span className="field-required">*</span>
                    </label>
                    {mode === "login" ? (
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => switchMode("reset")}
                      >
                        Forgot password?
                      </button>
                    ) : mode === "recover-account" ? (
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => switchMode("reset")}
                      >
                        Forgot password?
                      </button>
                    ) : (
                      <span className="field-hint">
                        {showPasswordStrength ? passwordStrength.label : "8+ characters"}
                      </span>
                    )}
                  </div>
                  <div className="input-shell">
                    <input
                      id="auth-password"
                      name="password"
                      className="input-control"
                      type={showPassword ? "text" : "password"}
                      autoComplete={
                        mode === "login" || mode === "recover-account"
                          ? "current-password"
                          : "new-password"
                      }
                      placeholder="••••••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="input-icon-end input-icon-btn"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                    >
                      {showPassword ? <EyeOff size={16} strokeWidth={2} /> : <Eye size={16} strokeWidth={2} />}
                    </button>
                  </div>
                  {showPasswordStrength && (
                    <div className="strength-meter" aria-hidden="true">
                      {[1, 2, 3, 4].map((step) => (
                        <span
                          key={step}
                          className={`strength-seg ${
                            passwordStrength.score >= step ? `is-filled is-level-${passwordStrength.score}` : ""
                          }`}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {(mode === "register" || mode === "complete-setup") && (
                <div className="field-group">
                  <div className="field-label-row">
                    <label className="field-label" htmlFor="auth-confirm-password">
                      Confirm Password
                      <span className="field-required">*</span>
                    </label>
                    {renderConfirmHint()}
                  </div>
                  <div className="input-shell">
                    <input
                      id="auth-confirm-password"
                      name="confirmPassword"
                      className="input-control"
                      type={showPassword ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder="••••••••••••"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                    />
                    <span className="input-icon-end" aria-hidden="true">
                      <Lock size={16} strokeWidth={2} />
                    </span>
                  </div>
                </div>
              )}

              {mode === "login" && (
                <label className="checkbox-row" htmlFor="auth-remember">
                  <input
                    id="auth-remember"
                    name="rememberMe"
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                  />
                  <span className={`checkbox-box ${rememberMe ? "is-checked" : ""}`}>
                    {rememberMe && <Check size={12} strokeWidth={3} />}
                  </span>
                  <span className="checkbox-text">Keep me logged in on this device</span>
                </label>
              )}

              {oauthWaiting && (
                <div className="oauth-waiting-bar" role="status">
                  <span>
                    Waiting for {oauthWaiting === "github" ? "GitHub" : "Google"} in browser...
                  </span>
                  <button
                    type="button"
                    className="text-link"
                    onClick={() => void handleCancelOAuth()}
                  >
                    Cancel
                  </button>
                </div>
              )}

              {feedback && (
                <div
                  className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                  role="status"
                >
                  <span>{feedback.text}</span>
                  {otpUsernameConflict && (
                    <button
                      type="button"
                      className="text-link feedback-inline-action"
                      onClick={() => switchMode("register", { preserveCredentials: true })}
                    >
                      Edit username
                    </button>
                  )}
                </div>
              )}

              {mode === "recover-account" && recoverStep === "prompt" ? (
                <div className="recovery-actions">
                  <button type="submit" className="primary-btn">
                    <span>Yes, Recover Account</span>
                  </button>
                  <button
                    type="button"
                    className="modal-secondary-btn"
                    onClick={() => switchMode("login")}
                  >
                    Keep Deleted &amp; Return
                  </button>
                </div>
              ) : (
                <button type="submit" className="primary-btn" disabled={isPrimaryDisabled}>
                  <span>
                    {submitting
                      ? mode === "register" || (mode === "recover-account" && recoverStep === "password")
                        ? "Sending Code..."
                        : isOtpStep
                          ? "Verifying..."
                          : "Connecting..."
                      : mode === "login"
                        ? "Log In"
                        : mode === "register"
                          ? "Send Verification Code"
                          : mode === "verify-otp"
                            ? "Verify & Create Account"
                            : mode === "recover-account"
                              ? recoverStep === "password"
                                ? "Send Recovery Code"
                                : "Verify & Recover Account"
                              : mode === "complete-setup"
                                ? "Complete Setup & Enter"
                                : "Send Recovery Link"}
                  </span>
                </button>
              )}
              </div>

              {showOAuthRow && (
                <>
                  <div className="oauth-divider">
                    <span className="desktop-only-inline">OR CONTINUE WITH</span>
                    <span className="mobile-only-inline">OR USE CREDENTIALS</span>
                  </div>

                  <div className="auth-oauth-card">
                  <div className="oauth-row">
                    <button
                      type="button"
                      className="oauth-btn"
                      disabled={submitting}
                      onClick={() => void handleOAuthSignIn("google")}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          fill="#4285F4"
                          d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                        />
                        <path
                          fill="#34A853"
                          d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                        />
                        <path
                          fill="#EA4335"
                          d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                        />
                      </svg>
                      <span><span className="oauth-prefix">Continue with </span>Google</span>
                    </button>

                    <button
                      type="button"
                      className="oauth-btn"
                      disabled={submitting}
                      onClick={() => void handleOAuthSignIn("github")}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
                      </svg>
                      <span><span className="oauth-prefix">Continue with </span>GitHub</span>
                    </button>
                  </div>
                  </div>
                </>
              )}

              <div className="auth-footer-switch">
                {mode === "login" ? (
                  <>
                    Need an account?{" "}
                    <button type="button" className="text-link" onClick={() => switchMode("register")}>
                      Register
                    </button>
                  </>
                ) : mode === "verify-otp" ? (
                  <>
                    Wrong details?{" "}
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => switchMode("register", { preserveCredentials: true })}
                    >
                      Edit registration
                    </button>
                    {" · "}
                    <button type="button" className="text-link" onClick={() => switchMode("login")}>
                      Log In
                    </button>
                  </>
                ) : mode === "recover-account" ? (
                  recoverStep !== "prompt" ? (
                    <>
                      Changed your mind?{" "}
                      <button type="button" className="text-link" onClick={() => switchMode("login")}>
                        Back to Log In
                      </button>
                    </>
                  ) : null
                ) : mode === "complete-setup" ? (
                  <>
                    Want to switch accounts?{" "}
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => void handleSwitchAccount()}
                    >
                      Cancel &amp; Log Out
                    </button>
                  </>
                ) : (
                  <>
                    Already have an account?{" "}
                    <button type="button" className="text-link" onClick={() => switchMode("login")}>
                      Back to Log In
                    </button>
                  </>
                )}
              </div>
            </form>
          </div>

          {/* Right Column: Floating QR Login Panel (only mounted while on Login view) */}
          {mode === "login" && <QrLoginPanel onAuthenticated={onAuthenticated} />}
        </div>
      </section>
    </div>
  );
}
