import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ShieldOff, X } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import type { ConversationSummary } from "../services/dmService";
import { Avatar } from "./Avatar";

interface BlockedUsersModalProps {
  myUid: string;
  conversations: ConversationSummary[];
  onUnblock: (conv: ConversationSummary) => Promise<void>;
  onClose: () => void;
}

export function BlockedUsersModal({
  myUid,
  conversations,
  onUnblock,
  onClose,
}: BlockedUsersModalProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const blocked = conversations.filter(
    (c) => c.status === "blocked" && c.blockedBy === myUid
  );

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

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="blocked-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && busyId === null) onClose();
      }}
    >
      <div className="nx-modal-card">
        <div className="nx-modal-head">
          <div className="nx-modal-head-copy">
            <h2 id="blocked-modal-title" className="nx-modal-title">Blocked Users</h2>
            <p className="nx-modal-sub">
              {blocked.length === 0
                ? "You have not blocked anyone."
                : `${blocked.length} blocked contact${blocked.length === 1 ? "" : "s"}`}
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

        <div className="nx-modal-body nx-modal-body--scroll">
          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert" style={{ marginBottom: 10 }}>
              {error}
            </div>
          )}
          {blocked.length === 0 ? (
            <div className="nx-modal-empty">
              <span className="nx-modal-empty-icon" aria-hidden="true">
                <ShieldOff size={18} strokeWidth={1.8} />
              </span>
              <span className="nx-modal-empty-text">No blocked users.</span>
            </div>
          ) : (
            <div className="nx-modal-list">
              {blocked.map((conv) => {
                const name = conv.nickname?.trim() || conv.peerProfile?.username || "User";
                const handle = conv.peerProfile?.username ? `@${conv.peerProfile.username}` : "";
                return (
                  <div key={conv.id} className="nx-modal-row">
                    <Avatar
                      label={name}
                      src={conv.peerProfile?.avatarDataUrl ?? null}
                      className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                    />
                    <div className="nx-modal-row-copy">
                      <span className="nx-modal-row-name">{name}</span>
                      {handle && <span className="nx-modal-row-sub">{handle}</span>}
                    </div>
                    <button
                      type="button"
                      className="nx-modal-pill-btn"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId(conv.id);
                        setError(null);
                        try {
                          await onUnblock(conv);
                        } catch (err) {
                          setError(
                            toUserErrorMessage(err, `Could not unblock ${handle || name}. Please try again.`)
                          );
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      {busyId === conv.id ? "Unblocking..." : "Unblock"}
                    </button>
                  </div>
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
