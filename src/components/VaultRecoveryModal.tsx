import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Mail,
  ShieldCheck,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import { sendRecoveryKeyByEmail } from "../services/chatSync";
import { isAndroidClient } from "../services/deviceSessionService";

interface AndroidSaveBridge {
  saveFileBase64?: (name: string, mime: string, b64: string) => boolean;
  saveFileBase64WithUri?: (name: string, mime: string, b64: string) => string;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

interface VaultRecoveryModalProps {
  username: string;
  email: string;
  initialKey?: { recoveryKey: string; keyId: string } | null;
  hasExistingRecovery: boolean;
  onGenerateKey: (currentPassphrase: string) => Promise<{ recoveryKey: string; keyId: string }>;
  onClose: () => void;
}

export function VaultRecoveryModal({
  username,
  email,
  initialKey = null,
  hasExistingRecovery,
  onGenerateKey,
  onClose,
}: VaultRecoveryModalProps) {
  const [issuedKey, setIssuedKey] = useState<{ recoveryKey: string; keyId: string } | null>(
    initialKey
  );
  const [passphrase, setPassphrase] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [emailing, setEmailing] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [savedActionDone, setSavedActionDone] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const busy = generating || emailing;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const attemptClose = () => {
    if (busy) return;
    if (issuedKey && !savedActionDone && !confirmClose) {
      setConfirmClose(true);
      setFeedback({
        kind: "error",
        text: "You haven't copied, downloaded, or emailed this key yet. Click \"Close anyway\" to dismiss it.",
      });
      return;
    }
    onClose();
  };

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        attemptClose();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [onClose, busy, issuedKey, savedActionDone, confirmClose]);

  const handleGenerate = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!passphrase) {
      setFeedback({ kind: "error", text: "Enter your current Sync Passphrase." });
      return;
    }
    setGenerating(true);
    setFeedback(null);
    setConfirmClose(false);
    setSavedActionDone(false);
    try {
      const created = await onGenerateKey(passphrase);
      setIssuedKey(created);
      setPassphrase("");
      setFeedback({
        kind: "info",
        text: "Recovery Key created and linked to your encrypted vault. Save it somewhere safe now — it won't be shown again.",
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not generate Recovery Key."),
      });
    } finally {
      setGenerating(false);
    }
  };

  const handleCopy = async () => {
    if (!issuedKey) return;
    try {
      await navigator.clipboard.writeText(issuedKey.recoveryKey);
      setCopied(true);
      setSavedActionDone(true);
      setConfirmClose(false);
      setFeedback(null);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      setFeedback({ kind: "error", text: "Clipboard unavailable. Select and copy the key manually." });
    }
  };

  const handleDownload = () => {
    if (!issuedKey) return;
    const fileName = `nexus-recovery-key-${issuedKey.keyId.toLowerCase()}.txt`;
    const text = [
      "Nexus Private Encrypted Emergency Recovery Key",
      `Account: @${username} (${email})`,
      `Key ID: ${issuedKey.keyId}`,
      `Generated: ${new Date().toISOString()}`,
      "",
      issuedKey.recoveryKey,
      "",
      "Use this key under \"Forgot passphrase?\" on Desktop or Android to unlock",
      "your encrypted chats, notes, and media and set a new Sync Passphrase.",
      "Keep this file offline and private—anyone with it can unlock your vault.",
    ].join("\n");

    if (isAndroidClient()) {
      const bridge = (window as unknown as { NexusAndroidAuth?: AndroidSaveBridge }).NexusAndroidAuth;
      try {
        const b64 = encodeUtf8ToBase64(text);
        if (bridge?.saveFileBase64WithUri) {
          const rawRes = bridge.saveFileBase64WithUri(fileName, "text/plain", b64);
          if (!rawRes) {
            setFeedback({
              kind: "error",
              text: "Could not save recovery key file. Copy it or email it to yourself.",
            });
            return;
          }
          let displayPath = `Downloads/Nexus/${fileName}`;
          try {
            const parsed = JSON.parse(rawRes) as { ok?: boolean; displayPath?: string };
            if (!parsed.ok) {
              setFeedback({
                kind: "error",
                text: "Could not save recovery key file. Copy it or email it to yourself.",
              });
              return;
            }
            if (parsed.displayPath) displayPath = parsed.displayPath;
          } catch {
            // Keep default path label if response was non-JSON
          }
          setFeedback({ kind: "info", text: `Saved recovery key to ${displayPath}.` });
          setSavedActionDone(true);
          setConfirmClose(false);
          return;
        }
        if (bridge?.saveFileBase64) {
          const ok = bridge.saveFileBase64(fileName, "text/plain", b64);
          if (ok) {
            setSavedActionDone(true);
            setConfirmClose(false);
          }
          setFeedback(
            ok
              ? { kind: "info", text: `Saved recovery key to Downloads/Nexus/${fileName}.` }
              : {
                  kind: "error",
                  text: "Could not save recovery key file. Copy it or email it to yourself.",
                }
          );
          return;
        }
      } catch {
        setFeedback({
          kind: "error",
          text: "Could not save recovery key file. Copy it or email it to yourself.",
        });
        return;
      }
      setFeedback({
        kind: "error",
        text: "File saving is unavailable on this device. Copy the key or email it to yourself.",
      });
      return;
    }

    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setSavedActionDone(true);
    setConfirmClose(false);
  };

  const handleEmailKey = async () => {
    if (!issuedKey || busy) return;
    setEmailing(true);
    setFeedback(null);
    try {
      const res = await sendRecoveryKeyByEmail(issuedKey.recoveryKey, issuedKey.keyId);
      setSavedActionDone(true);
      setConfirmClose(false);
      setFeedback({ kind: "info", text: res.message });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: toUserErrorMessage(err, "Could not email Recovery Key."),
      });
    } finally {
      setEmailing(false);
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) attemptClose();
      }}
    >
      <div
        className="modal-card dash-recovery-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vault-rec-title"
      >
        <div className="card-floating-pill">
          <KeyRound size={12} strokeWidth={2.3} />
          <span>Recovery Key</span>
        </div>

        <button
          type="button"
          className="win-btn modal-close-btn"
          aria-label="Close"
          disabled={busy}
          onClick={attemptClose}
        >
          <X size={16} strokeWidth={2} />
        </button>

        {issuedKey ? (
          <div className="dash-rec-content">
            <div className="modal-header">
              <h2 id="vault-rec-title">Save your Emergency Recovery Key</h2>
              <p>
                Trusted devices stay unlocked automatically across restarts. Keep this key only for
                setting up a new device or resetting a forgotten Sync Passphrase with zero data
                loss.
              </p>
            </div>

            <div className="dash-rec-keybox">
              <span className="dash-rec-keyid">KEY ID · {issuedKey.keyId}</span>
              <code className="dash-rec-keyvalue">{issuedKey.recoveryKey}</code>
            </div>

            <div className="dash-rec-btn-row">
              <button type="button" className="modal-secondary-btn dash-confirm-btn" onClick={() => void handleCopy()}>
                {copied ? <Check size={13} strokeWidth={2.4} /> : <Copy size={13} strokeWidth={2} />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
              <button type="button" className="modal-secondary-btn dash-confirm-btn" onClick={handleDownload}>
                <Download size={13} strokeWidth={2} />
                <span>Download .txt</span>
              </button>
            </div>

            <button
              type="button"
              className="dash-rec-email-btn"
              disabled={emailing}
              onClick={() => void handleEmailKey()}
            >
              {emailing ? <Loader2 size={13} className="is-spinning" /> : <Mail size={13} strokeWidth={2} />}
              <span>{emailing ? "Sending..." : `Email my Recovery Key to ${email}`}</span>
            </button>
            <p className="dash-rec-caveat">
              Sent once via Nexus mail and never stored or logged. For strict zero-knowledge, save
              it offline too and delete the email when done.
            </p>

            {feedback && (
              <div
                className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="status"
              >
                {feedback.text}
              </div>
            )}

            {confirmClose ? (
              <div className="modal-actions dash-confirm-actions">
                <button
                  type="button"
                  className="modal-secondary-btn dash-confirm-btn"
                  onClick={() => {
                    setConfirmClose(false);
                    setFeedback(null);
                  }}
                >
                  Go Back &amp; Save
                </button>
                <button type="button" className="danger-btn dash-confirm-btn" onClick={onClose}>
                  Close anyway
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="dash-primary-pill dash-vault-submit"
                disabled={emailing}
                onClick={onClose}
              >
                <ShieldCheck size={14} strokeWidth={2} />
                <span>I&apos;ve saved my Recovery Key</span>
              </button>
            )}
          </div>
        ) : (
          <form className="dash-rec-content" onSubmit={(e) => void handleGenerate(e)}>
            <div className="modal-header">
              <h2 id="vault-rec-title">
                {hasExistingRecovery ? "Rotate Recovery Key" : "Enable Recovery Key Backup"}
              </h2>
              <p>
                {hasExistingRecovery
                  ? "Confirm your current Sync Passphrase to generate a fresh Recovery Key. Devices already unlocked stay signed in automatically."
                  : "Confirm your current Sync Passphrase to create a backup key you can email to yourself or save offline for brand-new devices."}
              </p>
            </div>

            <div className="input-shell dash-vault-input-shell">
              <input
                className="input-control dash-vault-input"
                type={showPass ? "text" : "password"}
                autoFocus
                disabled={busy}
                placeholder="Current Sync Passphrase"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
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

            {feedback && (
              <div
                className={`feedback-banner ${feedback.kind === "error" ? "feedback-banner--error" : ""}`}
                role="alert"
              >
                {feedback.text}
              </div>
            )}

            <div className="modal-actions dash-confirm-actions">
              <button
                type="button"
                className="modal-secondary-btn dash-confirm-btn"
                disabled={generating}
                onClick={onClose}
              >
                Cancel
              </button>
              <button type="submit" className="dash-primary-pill dash-confirm-btn" disabled={generating}>
                {generating ? "Generating..." : "Create Recovery Key"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  );
}
