import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Check, Loader2, Search, UserPlus, X } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import type { ConversationSummary } from "../services/dmService";
import { Avatar } from "./Avatar";

const MAX_GROUP_MEMBERS = 5;
const MAX_SELECTABLE_FRIENDS = MAX_GROUP_MEMBERS - 1;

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
  const [search, setSearch] = useState("");
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const selectable = useMemo(
    () => friends.filter((c) => c.status === "accepted" && c.peerProfile?.deleted !== true),
    [friends]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return selectable;
    return selectable.filter((conv) => {
      const uname = (conv.peerProfile?.username || "").toLowerCase();
      const nick = (conv.nickname || "").toLowerCase();
      return nick.includes(q) || uname.includes(q) || `@${uname}`.includes(q);
    });
  }, [selectable, search]);

  const selectedConvs = useMemo(
    () =>
      selected
        .map((uid) => selectable.find((c) => c.peerUid === uid))
        .filter((c): c is ConversationSummary => Boolean(c)),
    [selected, selectable]
  );

  useEffect(() => {
    const valid = new Set(selectable.map((c) => c.peerUid));
    setSelected((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [selectable]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onClose]);

  const toggle = (peerUid: string) => {
    if (busy) return;
    if (selected.includes(peerUid)) {
      setError(null);
      setSelected((prev) => prev.filter((id) => id !== peerUid));
      return;
    }
    if (selected.length >= MAX_SELECTABLE_FRIENDS) {
      setError(`Groups support up to ${MAX_GROUP_MEMBERS} members (including you).`);
      return;
    }
    setError(null);
    setSelected((prev) => (prev.includes(peerUid) ? prev : [...prev, peerUid]));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (selected.length === 0 || busy) return;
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
      setError(toUserErrorMessage(err, "Could not create group. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const count = selected.length;
  const atCap = count >= MAX_SELECTABLE_FRIENDS;
  const subLabel =
    count === 0
      ? `Tap friends to include · max ${MAX_GROUP_MEMBERS}`
      : count === 1
        ? `1 selected · opens direct DM`
        : `${count + 1}/${MAX_GROUP_MEMBERS} members${atCap ? " · limit reached" : ""}`;

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="ngd-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-group-title"
        onSubmit={(e) => void handleSubmit(e)}
      >
        {/* Header with Live Overlapping Avatar Stack */}
        <div className="ngd-header">
          <div className="ngd-header-left">
            <div className="ngd-stack" aria-hidden="true">
              {count === 0 ? (
                <div className="ngd-stack-empty">
                  <UserPlus size={15} strokeWidth={1.9} />
                </div>
              ) : (
                <>
                  {selectedConvs.slice(0, 3).map((conv, idx) => {
                    const uname = conv.peerProfile?.username || "User";
                    const display = conv.nickname?.trim() || uname;
                    return (
                      <div
                        key={conv.peerUid}
                        className={`ngd-stack-item ngd-stack-item--${idx}`}
                      >
                        <Avatar
                          label={display}
                          src={conv.peerProfile?.avatarDataUrl}
                          className="ngd-stack-avatar"
                        />
                      </div>
                    );
                  })}
                  {count > 3 && (
                    <div className="ngd-stack-more">+{count - 3}</div>
                  )}
                </>
              )}
            </div>
            <div className="ngd-header-copy">
              <h2 id="new-group-title" className="ngd-title">
                New Group DM
              </h2>
              <p className="ngd-subtitle">{subLabel}</p>
            </div>
          </div>

          <button
            type="button"
            className="ngd-close-btn"
            aria-label="Close modal"
            disabled={busy}
            onClick={onClose}
          >
            <X size={18} strokeWidth={1.9} />
          </button>
        </div>

        {/* Hairline Bottom-Border Search Bar */}
        <div className="ngd-search-row">
          <Search size={15.5} strokeWidth={1.9} className="ngd-search-icon" aria-hidden="true" />
          <input
            ref={searchRef}
            type="text"
            className="ngd-search-input"
            placeholder="Search by name or @handle..."
            aria-label="Search friends by name or handle"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="ngd-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearch("");
                searchRef.current?.focus();
              }}
            >
              <X size={14} strokeWidth={2} />
            </button>
          )}
        </div>

        {/* Horizontal Avatar Picker */}
        {selectable.length === 0 ? (
          <p className="ngd-empty">Add friends first to start a group DM.</p>
        ) : filtered.length === 0 ? (
          <p className="ngd-empty">No matching friends found</p>
        ) : (
          <div className="ngd-picker" role="listbox" aria-multiselectable="true" aria-label="Select friends">
            {filtered.map((conv) => {
              const uname = conv.peerProfile?.username || "User";
              const label = conv.nickname?.trim() || `@${uname}`;
              const isSelected = selected.includes(conv.peerUid);
              const isDisabled = !isSelected && atCap;
              return (
                <button
                  key={conv.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={isDisabled}
                  disabled={isDisabled}
                  title={isDisabled ? `Group limit reached (${MAX_GROUP_MEMBERS} members max)` : label}
                  className={`ngd-avatar-option ${isSelected ? "is-selected" : ""}`}
                  onClick={() => toggle(conv.peerUid)}
                >
                  <div className="ngd-avatar-circle">
                    <Avatar
                      label={conv.nickname || uname}
                      src={conv.peerProfile?.avatarDataUrl}
                      className="ngd-avatar-inner"
                    />
                    {isSelected && (
                      <span className="ngd-check-badge" aria-hidden="true">
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                  </div>
                  <span className="ngd-avatar-label">{label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Centered Untitled Group Input */}
        <div className="ngd-name-row">
          <input
            type="text"
            maxLength={48}
            className="ngd-name-input"
            placeholder="Untitled Group"
            aria-label="Group name (optional)"
            value={groupName}
            onChange={(e) => setGroupName(e.target.value)}
          />
        </div>

        {error && (
          <div className="feedback-banner feedback-banner--error" role="alert">
            {error}
          </div>
        )}

        {/* Primary White Pill CTA */}
        <button
          type="submit"
          className="ngd-cta-btn"
          disabled={busy || count === 0}
        >
          {busy ? (
            <>
              <Loader2 size={15} className="is-spinning" />
              <span>Creating…</span>
            </>
          ) : count === 1 ? (
            "Start DM · 1"
          ) : (
            `Start Group · ${count}`
          )}
        </button>
      </form>
    </div>,
    document.body
  );
}
