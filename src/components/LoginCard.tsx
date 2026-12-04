import { useState, type FormEvent } from "react";
import { ArrowRight, AtSign, Check, Eye, EyeOff, User } from "lucide-react";
import {
  beginOAuthLogin,
  loginWithCredentials,
  registerAccount,
  requestPasswordReset,
} from "../services/authBridge";
import { QrLoginPanel } from "./QrLoginPanel";

type AuthMode = "login" | "register" | "reset";

interface LoginCardProps {
  tiltX: number;
  tiltY: number;
}

export function LoginCard({ tiltX, tiltY }: LoginCardProps) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [identifier, setIdentifier] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setFeedback(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);

    try {
      if (mode === "login") {
        const res = await loginWithCredentials(identifier, password, rememberMe);
        setFeedback({ kind: "info", text: res.message });
      } else if (mode === "register") {
        const res = await registerAccount(identifier, username, password);
        setFeedback({ kind: "info", text: res.message });
      } else {
        const msg = await requestPasswordReset(identifier);
        setFeedback({ kind: "info", text: msg });
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: "error", text });
    } finally {
      setSubmitting(false);
    }
  };

  const handleOAuth = async (provider: "google" | "github") => {
    setFeedback(null);
    try {
      const res = await beginOAuthLogin(provider);
      setFeedback({ kind: "info", text: res.message });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      setFeedback({ kind: "error", text });
    }
  };

  return (
    <div
      className="auth-float-wrapper"
      style={{
        transform: `rotateX(${tiltY * 1.4}deg) rotateY(${tiltX * 1.6}deg)`,
      }}
    >
      <section className="auth-card" aria-label="Nexus authentication">
        {/* Tactile floating pill inspired by reference floating UI */}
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

        <div className="auth-grid">
          {/* Left Column: Email/Phone, Password, OAuth */}
          <div>
            <div className="auth-header">
              <h1 className="auth-title">
                {mode === "login"
                  ? "Welcome back!"
                  : mode === "register"
                    ? "Create account"
                    : "Reset password"}
              </h1>
              <p className="auth-subtitle">
                {mode === "login"
                  ? "We're so excited to see you in orbit again."
                  : mode === "register"
                    ? "Join the station with your handle and credentials."
                    : "Enter your identifier and we will queue recovery."}
              </p>
            </div>

            <form className="auth-form" onSubmit={handleSubmit}>
              <div className="field-group">
                <label className="field-label" htmlFor="auth-identifier">
                  Email
                  <span className="field-required">*</span>
                </label>
                <div className="input-shell">
                  <input
                    id="auth-identifier"
                    className="input-control"
                    type="email"
                    autoComplete="email"
                    placeholder="name@domain.com"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                  />
                  <span className="input-icon-end" aria-hidden="true">
                    <AtSign size={16} strokeWidth={2} />
                  </span>
                </div>
              </div>

              {mode === "register" && (
                <div className="field-group">
                  <label className="field-label" htmlFor="auth-username">
                    Handle
                    <span className="field-required">*</span>
                  </label>
                  <div className="input-shell">
                    <input
                      id="auth-username"
                      className="input-control"
                      type="text"
                      autoComplete="nickname"
                      placeholder="spandan"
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
                      Password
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

              {feedback && (
                <div
                  className={`feedback-banner ${
                    feedback.kind === "error" ? "feedback-banner--error" : ""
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
                      ? "Log In to Station"
                      : mode === "register"
                        ? "Create Station Account"
                        : "Send Recovery Link"}
                </span>
                <ArrowRight size={16} strokeWidth={2.2} />
              </button>

              <div className="oauth-divider">
                <span>OR CONTINUE WITH</span>
              </div>

              <div className="oauth-row">
                <button
                  type="button"
                  className="oauth-btn"
                  onClick={() => void handleOAuth("google")}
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
                  onClick={() => void handleOAuth("github")}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
                  </svg>
                  <span>GitHub</span>
                </button>
              </div>

              <div className="auth-footer-switch">
                {mode === "login" ? (
                  <>
                    Need an account?{" "}
                    <button type="button" className="text-link" onClick={() => switchMode("register")}>
                      Register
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
      </section>
    </div>
  );
}
