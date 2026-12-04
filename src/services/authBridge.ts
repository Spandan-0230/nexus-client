import { invoke } from "@tauri-apps/api/core";

export interface QrSessionResponse {
  sessionId: string;
  qrPayload: string;
  expiresInSecs: number;
}

export interface AuthResponse {
  authenticated: boolean;
  provider: string;
  userLabel: string;
  message: string;
}

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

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

export async function loginWithCredentials(
  identifier: string,
  password: string,
  rememberMe: boolean
): Promise<AuthResponse> {
  if (isTauriRuntime()) {
    return invoke<AuthResponse>("login_with_credentials", {
      identifier,
      password,
      rememberMe,
    });
  }
  if (!identifier.trim()) {
    throw new Error("Enter your email or phone number to continue.");
  }
  if (password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
  return {
    authenticated: true,
    provider: "credentials",
    userLabel: identifier.trim(),
    message: "Credentials verified. Workspace shell ready to connect.",
  };
}

export async function registerAccount(
  identifier: string,
  username: string,
  password: string
): Promise<AuthResponse> {
  if (isTauriRuntime()) {
    return invoke<AuthResponse>("register_account", {
      identifier,
      username,
      password,
    });
  }
  if (!identifier.trim()) {
    throw new Error("Enter an email or phone number.");
  }
  if (username.trim().length < 2) {
    throw new Error("Choose a handle of at least 2 characters.");
  }
  if (password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
  return {
    authenticated: true,
    provider: "register",
    userLabel: username.trim(),
    message: `Account @${username.trim()} staged for ${identifier.trim()}.`,
  };
}

export async function beginOAuthLogin(
  provider: "google" | "github"
): Promise<AuthResponse> {
  if (isTauriRuntime()) {
    return invoke<AuthResponse>("begin_oauth_login", { provider });
  }
  return {
    authenticated: false,
    provider,
    userLabel: "",
    message: `OAuth flow for ${provider === "google" ? "Google" : "GitHub"} queued — connect client credentials in auth setup.`,
  };
}

export async function requestPasswordReset(identifier: string): Promise<string> {
  if (isTauriRuntime()) {
    return invoke<string>("request_password_reset", { identifier });
  }
  if (!identifier.trim()) {
    throw new Error("Enter your email or phone number first.");
  }
  return `Recovery instructions queued for ${identifier.trim()}.`;
}
