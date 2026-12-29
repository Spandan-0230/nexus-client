import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { HardDrive, Keyboard, ShieldCheck, Trash2, X } from "lucide-react";
import { formatFileSize } from "../services/chatSync";
import { isAndroidClient } from "../services/deviceSessionService";
import { clearMediaCache, getMediaCacheStats } from "../services/e2ee";
import { emitUiHint } from "./NotificationToast";

interface HelpModalProps {
  uid: string;
  appVersion: string;
  onClose: () => void;
}

const SHORTCUTS = [
  { keys: "Ctrl + K", desc: "Quick switcher (Me, DMs, Groups, nicknames)" },
  { keys: "Enter", desc: "Send message" },
  { keys: "Shift + Enter", desc: "Insert newline" },
  { keys: "Shift + Esc", desc: "Clear all visible toast alerts" },
  { keys: "Esc", desc: "Close open modal, popover, or lightbox" },
];

export function HelpModal({ uid, appVersion, onClose }: HelpModalProps) {
  const isAndroid = isAndroidClient();
  const [stats, setStats] = useState<{ count: number; bytes: number } | null>(null);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    let active = true;
    void getMediaCacheStats(uid)
      .then((s) => {
        if (active) setStats(s);
      })
      .catch(() => {
        if (active) setStats({ count: 0, bytes: 0 });
      });
    return () => {
      active = false;
    };
  }, [uid]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const handleClearCache = async () => {
    setClearing(true);
    try {
      const removed = await clearMediaCache(uid);
      setStats({ count: 0, bytes: 0 });
      emitUiHint(
        "Media cache cleared",
        removed > 0 ? `Removed ${removed} cached encrypted files.` : "Cache was already empty."
      );
    } catch {
      emitUiHint("Could not clear cache", "Please try again.", "warning");
    } finally {
      setClearing(false);
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="help-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nx-modal-card nx-modal-card--wide">
        <div className="nx-modal-head">
          <div className="nx-modal-head-copy">
            <h2 id="help-modal-title" className="nx-modal-title">
              {isAndroid ? "Help" : "Help & Shortcuts"}
            </h2>
            <p className="nx-modal-sub">Nexus v{appVersion} · Private encrypted messaging</p>
          </div>
          <button type="button" className="nx-modal-close" aria-label="Close" onClick={onClose}>
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="nx-modal-body nx-modal-body--scroll">
          {!isAndroid && (
            <div className="nx-help-section nx-help-section--first">
              <div className="nx-help-section-head">
                <Keyboard size={13.5} strokeWidth={2} />
                <span>Keyboard Shortcuts</span>
              </div>
              <div className="nx-help-shortcuts">
                {SHORTCUTS.map((s) => (
                  <div key={s.keys} className="nx-help-shortcut-row">
                    <span>{s.desc}</span>
                    <kbd className="nx-kbd">{s.keys}</kbd>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className={`nx-help-section ${isAndroid ? "nx-help-section--first" : ""}`}>
            <div className="nx-help-section-head">
              <HardDrive size={13.5} strokeWidth={2} />
              <span>Encrypted Local Media Cache</span>
            </div>
            <div className="nx-help-cache-row">
              <span className="nx-help-cache-meta">
                {stats
                  ? `${stats.count} file${stats.count === 1 ? "" : "s"} · ${formatFileSize(stats.bytes)}`
                  : "Calculating..."}
              </span>
              <button
                type="button"
                className="nx-modal-pill-btn"
                disabled={clearing || !stats || stats.count === 0}
                onClick={() => void handleClearCache()}
              >
                <Trash2 size={12.5} strokeWidth={2} />
                <span>{clearing ? "Clearing..." : "Clear Cache"}</span>
              </button>
            </div>
          </div>

          <div className="nx-help-note">
            <ShieldCheck size={14} strokeWidth={2} />
            <span>
              Messages, notes, filenames, spoiler flags, and media are encrypted on your device
              before syncing — only you and your recipient can read them.
            </span>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
