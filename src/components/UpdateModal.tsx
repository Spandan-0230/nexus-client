import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import {
  checkForAppUpdate,
  downloadAndInstallAppUpdate,
  formatUpdateBytes,
  isAndroidUpdater,
  isTauriDesktopUpdater,
  RELEASES_PAGE_URL,
  subscribeUpdateProgress,
  type UpdateCheckResult,
  type UpdateProgress,
} from "../services/updaterService";

interface UpdateModalProps {
  currentVersion: string;
  initialInfo: UpdateCheckResult | null;
  onClose: () => void;
  onUpdateFound: (info: UpdateCheckResult) => void;
}

export function UpdateModal({
  currentVersion,
  initialInfo,
  onClose,
  onUpdateFound,
}: UpdateModalProps) {
  const [info, setInfo] = useState<UpdateCheckResult | null>(initialInfo);
  const [checking, setChecking] = useState(!initialInfo);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyInstall, setBusyInstall] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canAutoInstall = isTauriDesktopUpdater() || isAndroidUpdater();

  useEffect(() => {
    const unsub = subscribeUpdateProgress((p) => {
      if (!mountedRef.current) return;
      setProgress(p);
      if (p.stage === "error") {
        setBusyInstall(false);
        setError(toUserErrorMessage(p.error ? new Error(p.error) : null, "Update failed."));
      } else if (p.stage === "permission_required" || p.stage === "installing") {
        setBusyInstall(false);
      }
    });
    return () => unsub();
  }, []);

  const runCheck = async (isActive?: () => boolean) => {
    setChecking(true);
    setError(null);
    setProgress(null);
    try {
      const res = await checkForAppUpdate();
      if (isActive && !isActive()) return;
      if (!mountedRef.current) return;
      setInfo(res);
      onUpdateFound(res);
    } catch (err) {
      if (isActive && !isActive()) return;
      if (!mountedRef.current) return;
      setError(toUserErrorMessage(err, "Could not check for updates."));
    } finally {
      if ((!isActive || isActive()) && mountedRef.current) {
        setChecking(false);
      }
    }
  };

  useEffect(() => {
    if (initialInfo) return;
    let cancelled = false;
    void runCheck(() => !cancelled);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busyInstall) onClose();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [busyInstall, onClose]);

  const handleInstall = async () => {
    if (!info || !info.updateAvailable || busyInstall) return;
    setError(null);
    setBusyInstall(true);
    setProgress({ stage: "downloading", downloadedBytes: 0, totalBytes: info.size, percent: 0 });
    try {
      await downloadAndInstallAppUpdate(info);
    } catch (err) {
      setBusyInstall(false);
      setProgress(null);
      setError(toUserErrorMessage(err, "Could not install update."));
    }
  };

  const statusLabel = (() => {
    if (!progress) return null;
    switch (progress.stage) {
      case "downloading":
        return `Downloading... ${progress.percent}% (${formatUpdateBytes(progress.downloadedBytes)}${
          progress.totalBytes > 0 ? ` / ${formatUpdateBytes(progress.totalBytes)}` : ""
        })`;
      case "verifying":
        return "Verifying update integrity...";
      case "restarting":
        return "Installing update & restarting Nexus...";
      case "installing":
        return "Opening Android installer — Nexus will relaunch after install.";
      case "permission_required":
        return "Allow 'Install unknown apps' for Nexus, then return — install will resume automatically.";
      default:
        return null;
    }
  })();

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busyInstall) onClose();
      }}
    >
      <div
        className="modal-card account-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="nx-update-title"
      >
        <div className="card-floating-pill">
          <Download size={12} strokeWidth={2.3} />
          <span>Updates</span>
        </div>

        <button
          type="button"
          className="win-btn modal-close-btn"
          aria-label="Close"
          disabled={busyInstall}
          onClick={onClose}
        >
          <X size={16} strokeWidth={2} />
        </button>

        <div className="modal-header">
          <h2 id="nx-update-title">Software Update</h2>
          <p>
            Current version: <strong>v{info?.currentVersion || currentVersion}</strong>
          </p>
        </div>

        {checking ? (
          <div className="dash-update-state">
            <Loader2 size={18} className="is-spinning" />
            <span>Checking for the latest Nexus release...</span>
          </div>
        ) : (
          <>
            {error && (
              <div className="feedback-banner feedback-banner--error" role="alert">
                <AlertCircle size={14} strokeWidth={2} style={{ verticalAlign: "middle", marginRight: 6 }} />
                {error}
              </div>
            )}
            {info?.updateAvailable ? (
              <div className="dash-update-box">
                <div className="dash-update-row">
                  <strong>Nexus v{info.latestVersion} is ready</strong>
                  {info.size > 0 && <span className="dash-update-meta">{formatUpdateBytes(info.size)}</span>}
                </div>
                {info.notes && <p className="dash-update-notes">{info.notes}</p>}
                <div className="dash-update-verified">
                  <ShieldCheck size={12.5} strokeWidth={2.1} />
                  <span>Verified encrypted download</span>
                </div>
                {statusLabel && (
                  <div className="dash-update-progress-wrap">
                    <div className="dash-update-progress-bar">
                      <div
                        className="dash-update-progress-fill"
                        style={{ width: `${Math.max(4, progress?.percent ?? 0)}%` }}
                      />
                    </div>
                    <span className="dash-update-meta">{statusLabel}</span>
                  </div>
                )}
              </div>
            ) : !error ? (
              <div className="dash-update-state is-ok">
                <CheckCircle2 size={18} strokeWidth={2.1} />
                <span>You&apos;re up to date on Nexus v{info?.currentVersion || currentVersion}.</span>
              </div>
            ) : null}
          </>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="modal-secondary-btn"
            disabled={checking || busyInstall}
            onClick={() => void runCheck()}
          >
            <RefreshCw size={13.5} strokeWidth={2.1} />
            <span>{checking ? "Checking..." : "Check Again"}</span>
          </button>

          {info?.updateAvailable ? (
            canAutoInstall && info.downloadUrl && info.sha256 ? (
              <button
                type="button"
                className="primary-btn modal-primary-btn"
                disabled={busyInstall}
                onClick={() => void handleInstall()}
              >
                {busyInstall ? (
                  <>
                    <Loader2 size={14} className="is-spinning" />
                    <span>Updating...</span>
                  </>
                ) : (
                  <>
                    <Download size={14} strokeWidth={2.1} />
                    <span>{isAndroidUpdater() ? "Update App" : "Update & Restart"}</span>
                  </>
                )}
              </button>
            ) : (
              <button
                type="button"
                className="primary-btn modal-primary-btn"
                onClick={() => window.open(RELEASES_PAGE_URL, "_blank", "noopener,noreferrer")}
              >
                <ExternalLink size={14} strokeWidth={2.1} />
                <span>Open Release</span>
              </button>
            )
          ) : (
            <button type="button" className="primary-btn modal-primary-btn" onClick={onClose}>
              Done
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
