import { useState, type FormEvent } from "react";
import { AlertCircle, Eye, EyeOff, KeyRound, Loader2, Lock, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import type { VaultStatus } from "../services/chatSync";

interface VaultGatePanelProps {
  vaultStatus: VaultStatus;
  vaultError: string | null;
  hasRecoveryKey: boolean;
  onSetupVault: (passphrase: string) => Promise<void>;
  onUnlockVault: (passphrase: string) => Promise<void>;
  onRecoverVault: (recoveryKey: string, newPassphrase: string) => Promise<void>;
  onResetVault: () => Promise<void>;
  onRetryVault: () => void;
}

export function VaultGatePanel({
  vaultStatus,
  vaultError,
  hasRecoveryKey,
  onSetupVault,
  onUnlockVault,
  onRecoverVault,
  onResetVault,
  onRetryVault,
}: VaultGatePanelProps) {
  const [unlockMode, setUnlockMode] = useState<"unlock" | "recover" | "reset">("unlock");
  const [passInput, setPassInput] = useState("");
  const [passConfirm, setPassConfirm] = useState("");
  const [recoveryInput, setRecoveryInput] = useState("");
  const [resetConfirmText, setResetConfirmText] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const switchUnlockMode = (next: "unlock" | "recover" | "reset") => {
    if (submitting) return;
    setUnlockMode(next);
    setPassInput("");
    setPassConfirm("");
    setRecoveryInput("");
    setResetConfirmText("");
    setShowPass(false);
    setFormError(null);
  };

  if (vaultStatus === "checking") {
    return (
      <div className="dash-vault-gate">
        <div className="dash-vault-loading">
          <Loader2 size={18} strokeWidth={2} className="is-spinning" />
          <span>Unlocking trusted device…</span>
        </div>
      </div>
    );
  }

  if (vaultStatus === "error") {
    return (
      <div className="dash-vault-gate">
        <article className="dash-vault-card">
          <div className="dash-empty-icon-well">
            <AlertCircle size={18} strokeWidth={1.9} />
          </div>
          <h2>Could not connect to encrypted sync</h2>
          <p>{vaultError || "Check your internet connection and try again."}</p>
          <button type="button" className="dash-primary-pill" onClick={onRetryVault}>
            <RefreshCw size={13} strokeWidth={2} />
            <span>Retry</span>
          </button>
        </article>
      </div>
    );
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);

    if (vaultStatus === "needs_setup") {
      if (passInput.length < 8) {
        setFormError("Sync passphrase must be at least 8 characters.");
        return;
      }
      if (passInput !== passConfirm) {
        setFormError("Passphrases do not match.");
        return;
      }
      setSubmitting(true);
      try {
        await onSetupVault(passInput);
        setPassInput("");
        setPassConfirm("");
      } catch (err) {
        setFormError(toUserErrorMessage(err, "Could not initialize encrypted vault."));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (unlockMode === "recover") {
      if (!recoveryInput.trim()) {
        setFormError("Paste your Emergency Recovery Key.");
        return;
      }
      if (passInput.length < 8) {
        setFormError("New Sync Passphrase must be at least 8 characters.");
        return;
      }
      if (passInput !== passConfirm) {
        setFormError("New passphrases do not match.");
        return;
      }
      setSubmitting(true);
      try {
        await onRecoverVault(recoveryInput.trim(), passInput);
        switchUnlockMode("unlock");
      } catch (err) {
        setFormError(toUserErrorMessage(err, "Could not recover vault."));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (unlockMode === "reset") {
      if (resetConfirmText.trim().toUpperCase() !== "RESET") {
        setFormError("Type RESET in all caps to confirm erasing encrypted data.");
        return;
      }
      setSubmitting(true);
      try {
        await onResetVault();
        switchUnlockMode("unlock");
      } catch (err) {
        setFormError(toUserErrorMessage(err, "Could not reset vault."));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!passInput) {
      setFormError("Enter your sync passphrase to unlock.");
      return;
    }
    setSubmitting(true);
    try {
      await onUnlockVault(passInput);
      setPassInput("");
    } catch (err) {
      setFormError(toUserErrorMessage(err, "Incorrect sync passphrase."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="dash-vault-gate">
      <form className="dash-vault-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="dash-empty-icon-well">
          {vaultStatus === "needs_unlock" && unlockMode === "recover" ? (
            <KeyRound size={19} strokeWidth={1.9} />
          ) : vaultStatus === "needs_unlock" && unlockMode === "reset" ? (
            <Trash2 size={18} strokeWidth={1.9} />
          ) : (
            <ShieldCheck size={19} strokeWidth={1.9} />
          )}
        </div>
        <h2>
          {vaultStatus === "needs_setup"
            ? "Secure this device once"
            : unlockMode === "recover"
              ? "Unlock with Recovery Key"
              : unlockMode === "reset"
                ? "Reset Encrypted Vault"
                : "One-time device unlock"}
        </h2>
        <p>
          {vaultStatus === "needs_setup"
            ? "Create a Sync Passphrase once to encrypt your chats, notes, and files end-to-end. This device stays unlocked silently on restart."
            : unlockMode === "recover"
              ? hasRecoveryKey
                ? "Paste your Emergency Recovery Key (NX-XXXX-...) to unlock this device and set a new Sync Passphrase."
                : "No Recovery Key was saved yet. Unlock with your original passphrase or reset the vault below."
              : unlockMode === "reset"
                ? "Permanently deletes all your encrypted Self DM, Friend DM, and Group DM messages, notes, and files and creates a brand-new vault key. This cannot be undone."
                : "Enter your Sync Passphrase once on this device. Nexus remembers this device automatically so you won't be asked again."}
        </p>

        <div className="dash-vault-fields">
          {vaultStatus === "needs_unlock" && unlockMode === "recover" && hasRecoveryKey && (
            <div className="input-shell dash-vault-input-shell">
              <input
                className="input-control dash-vault-input dash-mono-input"
                type="text"
                autoFocus
                disabled={submitting}
                placeholder="NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={recoveryInput}
                onChange={(e) => {
                  setRecoveryInput(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
          )}

          {vaultStatus === "needs_unlock" && unlockMode === "reset" && (
            <div className="input-shell dash-vault-input-shell">
              <input
                className="input-control dash-vault-input dash-mono-input"
                type="text"
                autoFocus
                disabled={submitting}
                placeholder="Type RESET to confirm"
                value={resetConfirmText}
                onChange={(e) => {
                  setResetConfirmText(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
          )}

          {(vaultStatus === "needs_setup" ||
            unlockMode === "unlock" ||
            (unlockMode === "recover" && hasRecoveryKey)) && (
            <div className="input-shell dash-vault-input-shell">
              <input
                className="input-control dash-vault-input"
                type={showPass ? "text" : "password"}
                autoFocus={vaultStatus === "needs_setup" || unlockMode === "unlock"}
                autoComplete={
                  vaultStatus === "needs_setup" || unlockMode === "recover"
                    ? "new-password"
                    : "current-password"
                }
                disabled={submitting}
                placeholder={
                  unlockMode === "recover"
                    ? "New sync passphrase (min 8 chars)"
                    : "Sync passphrase (min 8 chars)"
                }
                value={passInput}
                onChange={(e) => {
                  setPassInput(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
              <button
                type="button"
                className="input-icon-end input-icon-btn"
                aria-label={showPass ? "Hide passphrase" : "Show passphrase"}
                onClick={() => setShowPass((p) => !p)}
              >
                {showPass ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          )}

          {(vaultStatus === "needs_setup" ||
            (vaultStatus === "needs_unlock" && unlockMode === "recover" && hasRecoveryKey)) && (
            <div className="input-shell dash-vault-input-shell">
              <input
                className="input-control dash-vault-input"
                type={showPass ? "text" : "password"}
                autoComplete="new-password"
                disabled={submitting}
                placeholder={
                  unlockMode === "recover"
                    ? "Confirm new sync passphrase"
                    : "Confirm sync passphrase"
                }
                value={passConfirm}
                onChange={(e) => {
                  setPassConfirm(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
          )}
        </div>

        {formError && (
          <div className="feedback-banner feedback-banner--error dash-vault-err" role="alert">
            {formError}
          </div>
        )}

        {(vaultStatus === "needs_setup" || unlockMode !== "recover" || hasRecoveryKey) && (
          <button
            type="submit"
            className={
              vaultStatus === "needs_unlock" && unlockMode === "reset"
                ? "danger-btn dash-vault-submit"
                : "dash-primary-pill dash-vault-submit"
            }
            disabled={submitting}
          >
            {submitting ? (
              <>
                <Loader2 size={13} className="is-spinning" />
                <span>
                  {vaultStatus === "needs_setup"
                    ? "Setting up device…"
                    : unlockMode === "recover"
                      ? "Recovering…"
                      : unlockMode === "reset"
                        ? "Erasing vault…"
                        : "Unlocking…"}
                </span>
              </>
            ) : vaultStatus === "needs_setup" ? (
              "Enable Encrypted Sync"
            ) : unlockMode === "recover" ? (
              "Unlock & Set New Passphrase"
            ) : unlockMode === "reset" ? (
              "Erase & Start Fresh"
            ) : (
              "Unlock & Trust This Device"
            )}
          </button>
        )}

        {vaultStatus === "needs_unlock" && unlockMode === "unlock" && hasRecoveryKey && (
          <button
            type="button"
            className="dash-rec-email-btn dash-vault-alt-btn"
            disabled={submitting}
            onClick={() => switchUnlockMode("recover")}
          >
            <KeyRound size={13} strokeWidth={2} />
            <span>Unlock with Recovery Key</span>
          </button>
        )}

        <div className="dash-vault-reassure">
          <Lock size={10.5} strokeWidth={2.2} aria-hidden="true" />
          <span>Zero-knowledge · Only your devices hold the key</span>
        </div>

        {vaultStatus === "needs_unlock" && (
          <div className="dash-vault-links">
            {unlockMode === "unlock" ? (
              !hasRecoveryKey ? (
                <button
                  type="button"
                  className="dash-vault-link"
                  disabled={submitting}
                  onClick={() => switchUnlockMode("recover")}
                >
                  Forgot passphrase?
                </button>
              ) : (
                <span />
              )
            ) : (
              <button
                type="button"
                className="dash-vault-link"
                disabled={submitting}
                onClick={() => switchUnlockMode("unlock")}
              >
                Back to passphrase unlock
              </button>
            )}

            {unlockMode !== "reset" && (
              <button
                type="button"
                className="dash-vault-link dash-vault-link--danger"
                disabled={submitting}
                onClick={() => switchUnlockMode("reset")}
              >
                Reset vault
              </button>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
