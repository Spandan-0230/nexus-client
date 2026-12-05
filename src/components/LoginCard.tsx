import { useEffect, useState, type FormEvent } from "react";
import {
  AtSign,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  LogOut,
  User,
} from "lucide-react";
import {
  cancelBrowserOAuth,
  completeGoogleSetup,
  isUsernameAvailable,
  loginWithEmail,
  logoutCurrentUser,
  registerWithEmail,
  sendPasswordReset,
  signInWithGitHub,
  signInWithGoogle,
  subscribeToAuthState,
  validateUsernameFormat,
  type NexusUserProfile,
} from "../services/authBridge";
import { QrLoginPanel } from "./QrLoginPanel";

type AuthMode = "login" | "register" | "reset" | "complete-setup";

interface LoginCardProps {
  tiltX: number;
  tiltY: number;
}

export function LoginCard({ tiltX, tiltY }: LoginCardProps) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [oauthWaiting, setOauthWaiting] = useState<"google" | "github" | null>(null);
  const [usernameStatus, setUsernameStatus] = useState<
    "idle" | "checking" | "available" | "taken" | "invalid"
  >("idle");
  const [activeProfile, setActiveProfile] = useState<NexusUserProfile | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!oauthWaiting) return;

    let graceTimer: number | undefined;
    const handleWindowFocus = () => {
      window.clearTimeout(graceTimer);
      graceTimer = window.setTimeout(() => {
        void cancelBrowserOAuth();
        setOauthWaiting(null);
        setSubmitting(false);
        setFeedback({ kind: "info", text: "Browser sign-in cancelled." });
      }, 1200);
    };

    const handleWindowBlur = () => {
      window.clearTimeout(graceTimer);
    };

    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.clearTimeout(graceTimer);
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [oauthWaiting]);

  useEffect(() => {
    const unsubscribe = subscribeToAuthState((state) => {
      if (!state) {
        setActiveProfile(null);
        return;
      }
      if (state.status === "authenticated") {
        setActiveProfile(state.profile);
        setFeedback(null);
      } else {
        setActiveProfile(null);
        setEmail(state.userEmail);
        if (!username && state.suggestedName) {
          setUsername(state.suggestedName);
        }
        setPassword("");
        setConfirmPassword("");
        setMode("complete-setup");
      }
    });
    return unsubscribe;
  }, []);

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

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setFeedback(null);
    setPassword("");
    setConfirmPassword("");
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);

    try {
      if (mode === "login") {
        const res = await loginWithEmail(email, password, rememberMe);
        if (res.status === "authenticated") {
          setActiveProfile(res.profile);
        } else {
          setEmail(res.userEmail);
          setUsername(res.suggestedName);
          setPassword("");
          setMode("complete-setup");
        }
      } else if (mode === "register") {
        const res = await registerWithEmail(email, username, password);
        if (res.status === "authenticated") {
          setActiveProfile(res.profile);
        }
      } else if (mode === "complete-setup") {
        const res = await completeGoogleSetup(username, password, confirmPassword);
        if (res.status === "authenticated") {
          setActiveProfile(res.profile);
        }
      } else {
        const msg = await sendPasswordReset(email);
        setFeedback({ kind: "info", text: msg });
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: "error", text });
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setSubmitting(true);
    setOauthWaiting("google");
    setFeedback(null);
    try {
      const res = await signInWithGoogle();
      if (res.status === "authenticated") {
        setActiveProfile(res.profile);
      } else {
        setEmail(res.userEmail);
        setUsername(res.suggestedName);
        setPassword("");
        setConfirmPassword("");
        setMode("complete-setup");
        setFeedback({
          kind: "info",
          text: "Google verified! Pick a unique username and password to finish setup.",
        });
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: "error", text });
    } finally {
      setOauthWaiting(null);
      setSubmitting(false);
    }
  };

  const handleGitHubClick = async () => {
    setSubmitting(true);
    setOauthWaiting("github");
    setFeedback(null);
    try {
      const res = await signInWithGitHub();
      if (res.status === "authenticated") {
        setActiveProfile(res.profile);
      } else {
        setEmail(res.userEmail);
        setUsername(res.suggestedName);
        setPassword("");
        setConfirmPassword("");
        setMode("complete-setup");
        setFeedback({
          kind: "info",
          text: "GitHub verified! Pick a unique username and password to finish setup.",
        });
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: "error", text });
    } finally {
      setOauthWaiting(null);
      setSubmitting(false);
    }
  };

  const handleCancelOAuth = async () => {
    await cancelBrowserOAuth();
    setOauthWaiting(null);
    setSubmitting(false);
    setFeedback({ kind: "info", text: "Browser sign-in cancelled." });
  };

  const handleSignOut = async () => {
    setSubmitting(true);
    try {
      await logoutCurrentUser();
      setActiveProfile(null);
      setPassword("");
      setConfirmPassword("");
      setMode("login");
      setFeedback(null);
    } finally {
      setSubmitting(false);
    }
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

  return (
    <div
      className="auth-float-wrapper"
      style={{
        transform: `rotateX(${tiltY * 1.4}deg) rotateY(${tiltX * 1.6}deg)`,
      }}
    >
      <section className="auth-card" aria-label="Nexus authentication">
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

        {activeProfile ? (
          <div className="cleared-panel">
            <div className="cleared-badge">
              <CheckCircle2 size={24} strokeWidth={2} />
            </div>
            <h1 className="auth-title">All cleared, @{activeProfile.username}</h1>
            <p className="auth-subtitle">
              Your Nexus identity is verified and linked cleanly across Firebase Auth &amp; Firestore.
            </p>

            <div className="cleared-meta-card">
              <div className="cleared-meta-row">
                <span className="cleared-label">Username</span>
                <span className="cleared-value">@{activeProfile.username}</span>
              </div>
              <div className="cleared-meta-row">
                <span className="cleared-label">Email</span>
                <span className="cleared-value">{activeProfile.email}</span>
              </div>
              <div className="cleared-meta-row">
                <span className="cleared-label">Linked Sign-In</span>
                <span className="cleared-value">
                  {activeProfile.providers
                    .map((p) =>
                      p === "google.com"
                        ? "Google"
                        : p === "github.com"
                          ? "GitHub"
                          : p === "password"
                            ? "Email & Password"
                            : p
                    )
                    .join(" · ")}
                </span>
              </div>
            </div>

            <button
              type="button"
              className="oauth-btn cleared-signout-btn"
              disabled={submitting}
              onClick={() => void handleSignOut()}
            >
              <LogOut size={15} strokeWidth={2} />
              <span>{submitting ? "Signing out..." : "Sign Out"}</span>
            </button>
          </div>
        ) : (
          <div className="auth-grid">
            {/* Left Column: Email, Username, Password, OAuth */}
            <div>
              <div className="auth-header">
                <h1 className="auth-title">
                  {mode === "login"
                    ? "Welcome back!"
                    : mode === "register"
                      ? "Create account"
                      : mode === "complete-setup"
                        ? "Final account setup"
                        : "Reset password"}
                </h1>
                <p className="auth-subtitle">
                  {mode === "login"
                    ? "We're so excited to see you in orbit again."
                    : mode === "register"
                      ? "Claim a unique username and email for Nexus."
                      : mode === "complete-setup"
                        ? "Choose your unique username and password to finish."
                        : "Enter your email and we will send a reset link."}
                </p>
              </div>

              <form className="auth-form" onSubmit={handleSubmit}>
                {mode === "complete-setup" ? (
                  <div className="verified-email-pill">
                    <AtSign size={14} strokeWidth={2} />
                    <span>{email}</span>
                    <span className="verified-tag">OAuth Verified</span>
                  </div>
                ) : (
                  <div className="field-group">
                    <label className="field-label" htmlFor="auth-email">
                      Email
                      <span className="field-required">*</span>
                    </label>
                    <div className="input-shell">
                      <input
                        id="auth-email"
                        className="input-control"
                        type="email"
                        autoComplete="email"
                        placeholder="name@domain.com"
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

                {mode !== "reset" && (
                  <div className="field-group">
                    <div className="field-label-row">
                      <label className="field-label" htmlFor="auth-password">
                        {mode === "complete-setup" ? "Create Password" : "Password"}
                        <span className="field-required">*</span>
                      </label>
                      {mode === "login" && (
                        <button
                          type="button"
                          className="text-link"
                          onClick={() => switchMode("reset")}
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                    <div className="input-shell">
                      <input
                        id="auth-password"
                        className="input-control"
                        type={showPassword ? "text" : "password"}
                        autoComplete={mode === "login" ? "current-password" : "new-password"}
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
                  </div>
                )}

                {mode === "complete-setup" && (
                  <div className="field-group">
                    <label className="field-label" htmlFor="auth-confirm-password">
                      Confirm Password
                      <span className="field-required">*</span>
                    </label>
                    <div className="input-shell">
                      <input
                        id="auth-confirm-password"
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
                  <label
                    className="checkbox-row"
                    onClick={() => setRememberMe((prev) => !prev)}
                  >
                    <span className={`checkbox-box ${rememberMe ? "is-checked" : ""}`}>
                      {rememberMe && <Check size={12} strokeWidth={3} />}
                    </span>
                    <span className="checkbox-text">Keep me logged in across sectors</span>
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
                    className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""
                      }`}
                    role="status"
                  >
                    {feedback.text}
                  </div>
                )}

                <button type="submit" className="primary-btn" disabled={submitting}>
                  <span>
                    {submitting
                      ? "Connecting..."
                      : mode === "login"
                        ? "Log In"
                        : mode === "register"
                          ? "Create Account"
                          : mode === "complete-setup"
                            ? "Complete Setup & Enter"
                            : "Send Recovery Link"}
                  </span>
                </button>

                {mode !== "complete-setup" && (
                  <>
                    <div className="oauth-divider">
                      <span>OR CONTINUE WITH</span>
                    </div>

                    <div className="oauth-row">
                      <button
                        type="button"
                        className="oauth-btn"
                        disabled={submitting}
                        onClick={() => void handleGoogleSignIn()}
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
                        <span>Google</span>
                      </button>

                      <button
                        type="button"
                        className="oauth-btn"
                        disabled={submitting}
                        onClick={() => void handleGitHubClick()}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
                        </svg>
                        <span>GitHub</span>
                      </button>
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
                  ) : mode === "complete-setup" ? (
                    <>
                      Want to switch accounts?{" "}
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => void handleSignOut()}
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

            {/* Right Column: Floating QR Login Panel */}
            <QrLoginPanel />
          </div>
        )}
      </section>
    </div>
  );
}
