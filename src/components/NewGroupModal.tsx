import { useState, type FormEvent } from "react";
import { Check, Loader2, Users, X } from "lucide-react";
import type { ConversationSummary } from "../services/dmService";
import { Avatar } from "./Avatar";

interface NewGroupModalProps {
  friends: ConversationSummary[];
  onClose: () => void;
  onOpenDirect: (convId: string) => void;
  onCreateGroup: (memberUids: string[], groupName: string) => Promise<void>;
}

export function NewGroupModal({
  friends,
  onClose,
  onOpenDirect,
  onCreateGroup,
}: NewGroupModalProps) {
  const [selected, setSelected] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectable = friends.filter(
    (c) => c.status === "accepted" || c.status === "pending"
  );

  const toggle = (peerUid: string) => {
    setSelected((prev) =>
      prev.includes(peerUid) ? prev.filter((id) => id !== peerUid) : [...prev, peerUid]
    );
    if (error) setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (selected.length === 0) return;
    if (selected.length === 1) {
      const target = selectable.find((c) => c.peerUid === selected[0]);
      if (target) onOpenDirect(target.id);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreateGroup(selected, groupName);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create group.");
    } finally {
      setBusy(false);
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
      <form
        className="dash-devices-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-group-title"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <Users size={15} strokeWidth={1.9} />
            <h2 id="new-group-title" className="dash-headline-md">
              {selected.length > 1 ? "New Group DM" : "New Message"}
            </h2>
          </div>
          <button
            type="button"
            className="dash-ci-close-btn"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="dash-devices-body">
          {selected.length > 1 && (
            <input
              type="text"
              maxLength={48}
              className="dash-nick-input dash-group-name-input"
              placeholder="Group name (optional)"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
            />
          )}

          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              {error}
            </div>
          )}

          {selectable.length === 0 ? (
            <p className="dash-ci-empty">Add friends first to create a group DM.</p>
          ) : (
            <div className="dash-group-picker-list">
              {selectable.map((conv) => {
                const uname = conv.peerProfile?.username || "User";
                const label = conv.nickname?.trim() || `@${uname}`;
                const checked = selected.includes(conv.peerUid);
                return (
                  <button
                    key={conv.id}
                    type="button"
                    className={`dash-group-picker-row ${checked ? "is-selected" : ""}`}
                    onClick={() => toggle(conv.peerUid)}
                  >
                    <Avatar
                      label={conv.nickname || uname}
                      src={conv.peerProfile?.avatarDataUrl}
                      className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                      online={conv.peerOnline}
                    />
                    <div className="dash-device-meta">
                      <span className="dash-device-name">{label}</span>
                      <span className="dash-device-sub">@{uname}</span>
                    </div>
                    <span className={`dash-group-check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                      {checked && <Check size={12} strokeWidth={2.6} />}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <button
            type="submit"
            className="dash-devices-scan-btn"
            disabled={busy || selected.length === 0}
          >
            {busy ? (
              <Loader2 size={15} className="is-spinning" />
            ) : selected.length > 1 ? (
              `Create Group (${selected.length})`
            ) : (
              "Open Chat"
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
