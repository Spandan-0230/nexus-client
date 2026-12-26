import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowLeft, ArrowUp, Check, Copy, CornerUpLeft, Lock, Pencil, Pin, PinOff, Reply, Smile, Trash2, Users, X } from "lucide-react";
import { canEditMessage, type ReplyRef } from "../services/chatSync";
import {
  deleteGroupMessage,
  editGroupMessage,
  sendGroupMessage,
  subscribeGroupMessages,
  togglePinGroupMessage,
  type GroupMessage,
  type GroupSummary,
} from "../services/groupService";
import { Avatar } from "./Avatar";
import { EmojiPicker } from "./EmojiPicker";
import { emitUiHint } from "./NotificationToast";
import { RichMessageBody } from "./RichMessageBody";

interface GroupDmViewProps {
  myUid: string;
  myDisplayName: string;
  myAvatarUrl?: string | null;
  group: GroupSummary;
  vaultKey: CryptoKey;
  onBack?: () => void;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;

export function GroupDmView({
  myUid,
  myDisplayName,
  myAvatarUrl,
  group,
  vaultKey,
  onBack,
}: GroupDmViewProps) {
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [optimisticMsgs, setOptimisticMsgs] = useState<GroupMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ReplyRef | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setError(null);
    return subscribeGroupMessages(
      myUid,
      vaultKey,
      group,
      (list) => {
        setMessages(list);
        const confirmed = new Set(list.map((m) => m.id));
        setOptimisticMsgs((prev) =>
          prev.filter((o) => o.deliveryStatus === "error" || !confirmed.has(o.id))
        );
      },
      (err) => setError(err)
    );
  }, [myUid, vaultKey, group.id]);

  const mergedMessages = useMemo(() => {
    const map = new Map<string, GroupMessage>();
    for (const m of messages) map.set(m.id, m);
    for (const o of optimisticMsgs) {
      if (!map.has(o.id)) map.set(o.id, o);
    }
    return Array.from(map.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }, [messages, optimisticMsgs]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [mergedMessages.length]);

  const memberName = (uid: string): string => {
    if (uid === myUid) return myDisplayName;
    return group.memberProfiles[uid]?.username || "Member";
  };

  const memberAvatar = (uid: string): string | null => {
    if (uid === myUid) return myAvatarUrl ?? null;
    return group.memberProfiles[uid]?.avatarDataUrl ?? null;
  };

  const authorByMsgId = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of mergedMessages) map.set(m.id, m.authorUid);
    return map;
  }, [mergedMessages]);

  const submit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const reply = replyTarget ?? undefined;
    setDraft("");
    setReplyTarget(null);
    setEmojiOpen(false);
    let tempId = "";
    try {
      await sendGroupMessage(myUid, vaultKey, group, trimmed, reply, (opt) => {
        tempId = opt.id;
        setOptimisticMsgs((prev) => [...prev.filter((x) => x.id !== opt.id), opt]);
      });
    } catch (err) {
      if (tempId) {
        setOptimisticMsgs((prev) => prev.filter((x) => x.id !== tempId));
      }
      setDraft(trimmed);
      emitUiHint("Send failed", err instanceof Error ? err.message : "Could not send message.", "warning");
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="dash-dm-view dash-fdm-view">
      <div className="dash-main-header">
        <div className="dash-main-header-left">
          {onBack && (
            <button type="button" className="dash-icon-btn dash-fdm-back-mobile" onClick={onBack} aria-label="Back">
              <ArrowLeft size={16} strokeWidth={2.1} />
            </button>
          )}
          <button
            type="button"
            className="dash-dm-header-identity dash-header-click"
            onClick={() => setMembersOpen((v) => !v)}
          >
            <div className="dash-avatar dash-avatar--sm dash-avatar--on-black">
              <Users size={14} strokeWidth={2} />
            </div>
            <div className="dash-dm-header-titles">
              <h1 className="dash-headline-md">{group.name}</h1>
              <span className="dash-dm-header-sub">{group.memberUids.length} members</span>
            </div>
          </button>
        </div>

        <button
          type="button"
          className={`dash-dock-toggle-btn ${membersOpen ? "is-active" : ""}`}
          aria-label="Toggle members"
          onClick={() => setMembersOpen((v) => !v)}
        >
          <Users size={15} strokeWidth={1.9} />
        </button>
      </div>

      {membersOpen && (
        <div className="dash-group-members-bar">
          {group.memberUids.map((uid) => (
            <span key={uid} className="dash-group-member-chip">
              <Avatar
                label={memberName(uid)}
                src={memberAvatar(uid)}
                className="dash-avatar dash-avatar--xs dash-avatar--on-black"
              />
              <span>{uid === myUid ? `${myDisplayName} (You)` : `@${memberName(uid)}`}</span>
            </span>
          ))}
        </div>
      )}

      <div className="dash-dm-timeline dash-fdm-timeline" role="log" aria-label={group.name}>
        {error && <div className="dash-inline-notice">{error}</div>}
        {mergedMessages.length === 0 ? (
          <div className="dash-empty-center">
            <div className="dash-empty-card">
              <div className="dash-empty-icon-well">
                <Users size={18} strokeWidth={1.8} />
              </div>
              <div className="dash-empty-copy">
                <h2>{group.name}</h2>
                <p>Say hi to your group.</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="dash-fdm-list">
            {mergedMessages.map((msg, idx) => {
              const prev = idx > 0 ? mergedMessages[idx - 1] : null;
              const isMine = msg.authorUid === myUid;
              const isGrouped =
                prev !== null &&
                prev.authorUid === msg.authorUid &&
                !msg.replyTo &&
                msg.createdAtMs - prev.createdAtMs <= GROUP_WINDOW_MS;
              const editable = isMine && canEditMessage(msg);
              const replyUid = msg.replyTo ? (msg.replyTo.authorUid ?? authorByMsgId.get(msg.replyTo.id)) : undefined;

              return (
                <div key={msg.id} className={`dash-dm-row dash-fdm-flat-row ${isGrouped ? "is-grouped" : ""} ${msg.replyTo ? "has-reply" : ""}`}>
                  {msg.replyTo && (
                    <div className="dash-reply-row">
                      <span className="dash-reply-spline" aria-hidden="true" />
                      <CornerUpLeft size={11} strokeWidth={2} className="dash-reply-arrow" />
                      <span className="dash-reply-label">
                        Replying to <strong>{replyUid ? memberName(replyUid) : "message"}</strong>
                        <span className="dash-reply-dot">·</span>
                        <span className="dash-reply-snippet">{msg.replyTo.snippet}</span>
                      </span>
                    </div>
                  )}

                  <div className="dash-dm-row-main">
                    {isGrouped ? (
                      <span className="dash-dm-avatar-spacer" aria-hidden="true" />
                    ) : (
                      <Avatar
                        label={memberName(msg.authorUid)}
                        src={memberAvatar(msg.authorUid)}
                        className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                      />
                    )}
                    <div className="dash-dm-content">
                      {!isGrouped && (
                        <div className="dash-dm-meta-line">
                          <span className="dash-dm-author">{memberName(msg.authorUid)}</span>
                          <span className="dash-dm-time">{msg.timestamp}</span>
                          {msg.editedAt && <span className="dash-dm-edited-meta">(edited)</span>}
                          {msg.pinned && (
                            <span className="dash-dm-pinned-tag">
                              <Pin size={10} strokeWidth={2.2} />
                              Pinned
                            </span>
                          )}
                        </div>
                      )}
                      {editingId === msg.id ? (
                        <div className="dash-dm-edit-box">
                          <textarea
                            className="dash-dm-edit-input"
                            rows={2}
                            autoFocus
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                void editGroupMessage(myUid, vaultKey, group, msg, editDraft).then(() => {
                                  setEditingId(null);
                                  setEditDraft("");
                                });
                              } else if (e.key === "Escape") {
                                setEditingId(null);
                              }
                            }}
                          />
                        </div>
                      ) : (
                        <div className="dash-fdm-body-line">
                          <div className="dash-dm-text-wrap">
                            <RichMessageBody text={msg.text} />
                          </div>
                          {isGrouped && (
                            <span className="dash-dm-gutter-time" aria-hidden="true">
                              {msg.timestamp}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {editingId !== msg.id && (
                    <div className="dash-kb-toolbar" role="toolbar" aria-label="Message actions">
                      <div className="dash-kb-island">
                        <button
                          type="button"
                          className="dash-kb-btn dash-kb-btn--reply"
                          onClick={() => {
                            setReplyTarget({ id: msg.id, snippet: msg.text.slice(0, 90), authorUid: msg.authorUid });
                            inputRef.current?.focus();
                          }}
                        >
                          <Reply size={13} strokeWidth={2} />
                          <span>Reply</span>
                        </button>
                        {editable && (
                          <button
                            type="button"
                            className="dash-kb-btn"
                            onClick={() => {
                              setEditingId(msg.id);
                              setEditDraft(msg.text);
                            }}
                          >
                            <Pencil size={13} strokeWidth={1.9} />
                          </button>
                        )}
                        <button
                          type="button"
                          className={`dash-kb-btn ${msg.pinned ? "is-active" : ""}`}
                          onClick={() => void togglePinGroupMessage(group.id, msg.id, !msg.pinned)}
                        >
                          {msg.pinned ? <PinOff size={13} strokeWidth={1.9} /> : <Pin size={13} strokeWidth={1.9} />}
                        </button>
                        <button
                          type="button"
                          className="dash-kb-btn"
                          onClick={() => {
                            void navigator.clipboard.writeText(msg.text);
                            setCopiedId(msg.id);
                            window.setTimeout(() => setCopiedId(null), 1400);
                          }}
                        >
                          {copiedId === msg.id ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
                        </button>
                      </div>
                      {isMine && (
                        <button
                          type="button"
                          className="dash-kb-delete"
                          onClick={() => void deleteGroupMessage(myUid, group.id, msg)}
                        >
                          <Trash2 size={13.5} strokeWidth={1.9} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <div className="dash-dm-composer-wrap">
        {replyTarget && (
          <div className="dash-composer-reply-bar">
            <div className="dash-composer-reply-info">
              <CornerUpLeft size={12} strokeWidth={2} />
              <span>Replying: {replyTarget.snippet}</span>
            </div>
            <button type="button" className="dash-input-clear" onClick={() => setReplyTarget(null)}>
              <X size={12} strokeWidth={2} />
            </button>
          </div>
        )}
        <div className="nx-composer-anchor">
          {emojiOpen && (
            <EmojiPicker
              onSelect={(ch) => setDraft((prev) => prev + ch)}
              onClose={() => setEmojiOpen(false)}
            />
          )}
          <form className="dash-dm-composer nx-capsule-composer" onSubmit={handleSubmit}>
            <textarea
              ref={inputRef}
              rows={1}
              className="dash-dm-composer-input"
              placeholder={`Message ${group.name}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="nx-composer-trailing">
              <button
                type="button"
                className={`nx-composer-icon-btn ${emojiOpen ? "is-active" : ""}`}
                onClick={() => setEmojiOpen((v) => !v)}
                aria-label="Insert emoji"
              >
                <Smile size={16.5} strokeWidth={1.85} />
              </button>
              <span className="nx-composer-divider" aria-hidden="true" />
              <button type="submit" className="dash-dm-send-btn" disabled={!draft.trim()} aria-label="Send">
                <ArrowUp size={15.5} strokeWidth={2.35} />
              </button>
            </div>
          </form>
        </div>
        <div className="dash-e2ee-note">
          <Lock size={11} strokeWidth={2.1} aria-hidden="true" />
          <span>End-to-end encrypted</span>
        </div>
      </div>
    </div>
  );
}
