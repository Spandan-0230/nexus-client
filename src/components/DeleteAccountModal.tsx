import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, AtSign, Eye, EyeOff, RefreshCw, Trash2, X } from "lucide-react";
import {
  AuthApiError,
  confirmAccountDeletion,
  currentUserHasPassword,
  requestAccountDeletionOtp,
  sendPasswordReset,
  toUserErrorMessage,
  type NexusUserProfile,
} from "../services/authBridge";
import { OtpCodeInput } from "./OtpCodeInput";

interface DeleteAccountModalProps {
  profile: NexusUserProfile;
  onClose: () => void;
  onDeleted: (message: string) => Promise<void>;
}

const EMPTY_OTP = ["", "", "", "", "", ""];

function formatMmSs(totalSecs: number): string {
  const safe = Math.max(0, totalSecs);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function DeleteAccountModal({
  profile,
  onClose,
  onDeleted,
}: DeleteAccountModalProps) {
  const hasPassword = currentUserHasPassword();
  const [step, setStep] = useState<"password" | "otp">("password");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [otpDigits, setOtpDigits] = useState<string[]>(EMPTY_OTP);
  const [resendCountdown, setResendCountdown] = useState(0);
  const [otpExpiresSecs, setOtpExpiresSecs] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [resetEmailBusy, setResetEmailBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const otpValue = otpDigits.join("");
  const busy = submitting || resetEmailBusy;

  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) onClose();
      }
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
  }, [onClose, busy]);

  useEffect(() => {
    if (step !== "otp") return;
    if (resendCountdown <= 0 && otpExpiresSecs <= 0) return;
    const timer = window.setInterval(() => {
      setResendCountdown((prev) => (prev > 0 ? prev - 1 : 0));
      setOtpExpiresSecs((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [step, resendCountdown > 0, otpExpiresSecs > 0]);

  const handleSendOtp = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const dispatch = await requestAccountDeletionOtp(password);
      setOtpDigits(EMPTY_OTP);
      setResendCountdown(dispatch.resendAfterSecs);
      setOtpExpiresSecs(dispatch.expiresInSecs);
      setStep("otp");
      setFeedback({
        kind: "info",
        text: `We sent a 6-digit deletion code to ${dispatch.email}. Paste it below to confirm.`,
      });
    } catch (err) {
      if (err instanceof AuthApiError && typeof err.retryAfterSecs === "number") {
        setResendCountdown(err.retryAfterSecs);
      }
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not send deletion code. Please try again."),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendPasswordSetupEmail = async () => {
    setResetEmailBusy(true);
    setFeedback(null);
    try {
      const msg = await sendPasswordReset(profile.email);
      setFeedback({ kind: "info", text: msg });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not send password setup email. Please try again."),
      });
    } finally {
      setResetEmailBusy(false);
    }
  };

  const handleResend = async () => {
    if (resendCountdown > 0 || resending || submitting) return;
    setResending(true);
    setFeedback(null);
    try {
      const dispatch = await requestAccountDeletionOtp(password);
      setOtpDigits(EMPTY_OTP);
      setResendCountdown(dispatch.resendAfterSecs);
      setOtpExpiresSecs(dispatch.expiresInSecs);
      setFeedback({
        kind: "info",
        text: `New 6-digit code sent to ${dispatch.email}.`,
      });
    } catch (err) {
      if (err instanceof AuthApiError && typeof err.retryAfterSecs === "number") {
        setResendCountdown(err.retryAfterSecs);
      }
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not resend deletion code. Please try again."),
      });
    } finally {
      setResending(false);
    }
  };

  const handleConfirmDelete = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await confirmAccountDeletion(password, otpValue);
      await onDeleted(res.message);
    } catch (err) {
      if (err instanceof AuthApiError) {
        if (err.code === "otp-invalid") {
          setOtpDigits(EMPTY_OTP);
        } else if (
          err.code === "otp-expired" ||
          err.code === "otp-exhausted" ||
          err.code === "otp-missing"
        ) {
          setOtpDigits(EMPTY_OTP);
          setOtpExpiresSecs(0);
          setResendCountdown(0);
        }
      }
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not schedule account deletion. Please try again."),
      });
      setSubmitting(false);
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
      <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="delete-modal-title">
        <div className="card-floating-pill card-floating-pill--danger">
          <Trash2 size={12} strokeWidth={2.5} />
          <span>Delete Account</span>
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
          <h2 id="delete-modal-title">Schedule account deletion</h2>
          <p>
            Confirm with your password and a 6-digit email code to delete{" "}
            <strong>@{profile.username}</strong>.
          </p>
        </div>

        <div className="danger-notice">
          <AlertTriangle size={16} strokeWidth={2.2} />
          <span>
            <strong>7-day recovery window:</strong> You&apos;ll have 7 days to recover your account
            by logging back in or clicking the instant recovery link sent to your email. After 7
            days, your account and username are permanently deleted.
          </span>
        </div>

        <div className="verified-email-pill modal-email-pill">
          <AtSign size={14} strokeWidth={2} />
          <span className="verified-email-text">{profile.email}</span>
          <span className="verified-tag">@{profile.username}</span>
        </div>

        {step === "password" ? (
          hasPassword ? (
            <form className="auth-form" onSubmit={handleSendOtp}>
              <div className="field-group">
                <label className="field-label" htmlFor="delete-current-password">
                  Current Password
                  <span className="field-required">*</span>
                </label>
                <div className="input-shell">
                  <input
                    id="delete-current-password"
                    name="currentPassword"
                    className="input-control"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    autoFocus
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (feedback) setFeedback(null);
                    }}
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
              </div>

              {feedback && (
                <div
                  className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                  role="status"
                >
                  {feedback.text}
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
                <button
                  type="submit"
                  className="danger-btn"
                  disabled={busy || !password}
                >
                  {submitting ? "Verifying..." : "Send Deletion Code"}
                </button>
              </div>
            </form>
          ) : (
            <div className="auth-form">
              <div className="feedback-banner" role="status">
                No password is set on this account yet. Send yourself a password setup email first,
                then come back to confirm account deletion.
              </div>

              {feedback && (
                <div
                  className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                  role="status"
                >
                  {feedback.text}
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
                <button
                  type="button"
                  className="primary-btn modal-primary-btn"
                  disabled={busy}
                  onClick={() => void handleSendPasswordSetupEmail()}
                >
                  {resetEmailBusy ? "Sending..." : "Send Password Setup Email"}
                </button>
              </div>
            </div>
          )
        ) : (
          <form className="auth-form" onSubmit={handleConfirmDelete}>
            <div className="field-group">
              <div className="field-label-row">
                <label className="field-label" htmlFor="del-otp-0">
                  6-Digit Verification Code
                  <span className="field-required">*</span>
                </label>
                <span className={`field-hint ${otpExpiresSecs === 0 ? "field-hint--err" : ""}`}>
                  {otpExpiresSecs > 0
                    ? `Expires in ${formatMmSs(otpExpiresSecs)}`
                    : "Code expired"}
                </span>
              </div>

              <OtpCodeInput
                idPrefix="del-otp"
                digits={otpDigits}
                onChange={setOtpDigits}
                disabled={submitting || resending}
              />

              <div className="otp-meta-row">
                <button
                  type="button"
                  className="text-link"
                  disabled={submitting || resending}
                  onClick={() => {
                    setStep("password");
                    setOtpDigits(EMPTY_OTP);
                    setFeedback(null);
                  }}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="text-link otp-resend-btn"
                  disabled={resendCountdown > 0 || resending || submitting}
                  onClick={() => void handleResend()}
                >
                  <RefreshCw size={12} strokeWidth={2.2} className={resending ? "is-spinning" : ""} />
                  <span>
                    {resending
                      ? "Sending..."
                      : resendCountdown > 0
                        ? `Resend in ${resendCountdown}s`
                        : "Resend code"}
                  </span>
                </button>
              </div>
            </div>

            {feedback && (
              <div
                className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="status"
              >
                {feedback.text}
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="modal-secondary-btn"
                disabled={submitting || resending}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="danger-btn"
                disabled={submitting || resending || otpValue.length < 6}
              >
                {submitting ? "Scheduling..." : "Confirm Deletion"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
