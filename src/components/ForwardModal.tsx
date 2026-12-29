import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Forward, Search, Users, X } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import { Avatar } from "./Avatar";

export interface ForwardTarget {
  id: string;
  label: string;
  sublabel?: string;
  kind: "me" | "dm" | "group";
  avatarUrl?: string | null;
}

interface ForwardModalProps {
  snippet: string;
  targets: ForwardTarget[];
  onForward: (target: ForwardTarget) => Promise<void>;
  onClose: () => void;
}

export function ForwardModal({ snippet, targets, onForward, onClose }: ForwardModalProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (busyId === null) onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busyId, onClose]);

  const filtered = targets.filter((t) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      t.label.toLowerCase().includes(q) ||
      (t.sublabel && t.sublabel.toLowerCase().includes(q)) ||
      (t.kind === "me" && "me self saved notes".includes(q))
    );
  });

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="forward-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && busyId === null) onClose();
      }}
    >
      <div className="nx-modal-card">
        <div className="nx-modal-head">
          <div className="nx-modal-head-copy">
            <h2 id="forward-modal-title" className="nx-modal-title">Forward message</h2>
            <p className="nx-modal-sub nx-fwd-snippet">
              {snippet.length > 90 ? `${snippet.slice(0, 90)}…` : snippet}
            </p>
          </div>
          <button
            type="button"
            className="nx-modal-close"
            aria-label="Close"
            disabled={busyId !== null}
            onClick={onClose}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="nx-modal-search">
          <Search size={14} strokeWidth={2} />
          <input
            type="text"
            className="nx-qs-input"
            aria-label="Search chats to forward to"
            placeholder="Search chat or group..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="nx-modal-body nx-modal-body--scroll">
          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert" style={{ marginBottom: 10 }}>
              {error}
            </div>
          )}
          {filtered.length === 0 ? (
            <div className="nx-modal-empty">
              <span className="nx-modal-empty-text">No matching chats.</span>
            </div>
          ) : (
            <div className="nx-modal-list">
              {filtered.map((t) => {
                const rowKey = `${t.kind}:${t.id}`;
                return (
                <button
                  key={rowKey}
                  type="button"
                  className="nx-modal-row is-interactive"
                  disabled={busyId !== null}
                  onClick={async () => {
                    setBusyId(rowKey);
                    setError(null);
                    try {
                      await onForward(t);
                      onClose();
                    } catch (err) {
                      setError(toUserErrorMessage(err, `Could not forward to ${t.label}. Please try again.`));
                    } finally {
                      setBusyId(null);
                    }
                  }}
                >
                  {t.kind === "group" ? (
                    <span className="nx-qs-group-icon" aria-hidden="true">
                      <Users size={14} strokeWidth={2} />
                    </span>
                  ) : (
                    <Avatar
                      label={t.label}
                      src={t.avatarUrl}
                      className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                    />
                  )}
                  <div className="nx-modal-row-copy">
                    <span className="nx-modal-row-name">{t.label}</span>
                    {t.sublabel && <span className="nx-modal-row-sub">{t.sublabel}</span>}
                  </div>
                  <span className="nx-modal-pill-btn">
                    {busyId === rowKey ? (
                      "Sending..."
                    ) : (
                      <>
                        <Forward size={12} strokeWidth={2} />
                        <span>Send</span>
                      </>
                    )}
                  </span>
                </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
