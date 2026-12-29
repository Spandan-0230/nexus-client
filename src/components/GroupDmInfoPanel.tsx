import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  Check,
  FileText,
  Loader2,
  LogOut,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import { describeAttachmentListPreview } from "../services/chatSync";
import {
  formatLastSeen,
  subscribeUsersPresence,
  type ConversationSummary,
  type UserPresenceSnapshot,
} from "../services/dmService";
import {
  addGroupMember,
  deleteGroup,
  leaveGroup,
  removeGroupMember,
  renameGroup,
  setGroupMessageNote,
  setGroupMuted,
  subscribeGroupPrefs,
  togglePinGroupMessage,
  type GroupMessage,
  type GroupPrefs,
  type GroupSummary,
} from "../services/groupService";
import { usePrivacyPrefs } from "../services/privacyService";
import { Avatar } from "./Avatar";
import { emitUiHint } from "./NotificationToast";

const MAX_GROUP_MEMBERS = 5;

const MUTE_OPTIONS: Array<{ label: string; ms: number | null }> = [
  { label: "5 minutes", ms: 5 * 60_000 },
  { label: "15 minutes", ms: 15 * 60_000 },
  { label: "1 hour", ms: 60 * 60_000 },
  { label: "12 hours", ms: 12 * 60 * 60_000 },
  { label: "1 day", ms: 24 * 60 * 60_000 },
  { label: "3 days", ms: 3 * 24 * 60 * 60_000 },
  { label: "1 week", ms: 7 * 24 * 60 * 60_000 },
  { label: "Until I turn it back on", ms: null },
];

type GroupInfoTab = "members" | "pinned" | "notes";

interface GroupDmInfoPanelProps {
  myUid: string;
  myDisplayName: string;
  myUsername: string;
  myAvatarUrl?: string | null;
  group: GroupSummary;
  vaultKey: CryptoKey;
  friends: ConversationSummary[];
  messages: GroupMessage[];
  onClosePanel: () => void;
  onJumpToMessage: (msgId: string) => void;
  onGroupRemoved: () => void;
}

export function GroupDmInfoPanel({
  myUid,
  myDisplayName,
  myUsername,
  myAvatarUrl,
  group,
  vaultKey,
  friends,
  messages,
  onClosePanel,
  onJumpToMessage,
  onGroupRemoved,
}: GroupDmInfoPanelProps) {
  const privacyPrefs = usePrivacyPrefs();
  const [tab, setTab] = useState<GroupInfoTab>("members");
  const [presenceByUid, setPresenceByUid] = useState<Record<string, UserPresenceSnapshot>>({});
  const [prefs, setPrefs] = useState<GroupPrefs>({ muted: false, mutedUntilMs: null });
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(group.name);
  const [nameBusy, setNameBusy] = useState(false);

  const [muteMenuOpen, setMuteMenuOpen] = useState(false);
  const muteWrapRef = useRef<HTMLDivElement | null>(null);

  const [addingMember, setAddingMember] = useState(false);
  const [memberBusy, setMemberBusy] = useState<string | null>(null);
  const [pendingRemoveUid, setPendingRemoveUid] = useState<string | null>(null);
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState(false);
  const [confirmLeaveGroup, setConfirmLeaveGroup] = useState(false);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [leavingGroup, setLeavingGroup] = useState(false);
  const activeGroupIdRef = useRef(group.id);
  activeGroupIdRef.current = group.id;

  const isCreator = group.creatorUid === myUid;
  const cannotLeaveLastTwo = group.memberUids.length <= 2;
  const atMemberCap = group.memberUids.length >= MAX_GROUP_MEMBERS;
  const isMutedNow =
    prefs.muted && (prefs.mutedUntilMs === null || nowMs < prefs.mutedUntilMs);

  const memberKey = useMemo(
    () => [...group.memberUids].sort().join("|"),
    [group.memberUids]
  );

  useEffect(() => {
    setNameDraft(group.name);
  }, [group.name]);

  useEffect(() => {
    setPendingRemoveUid(null);
    setConfirmDeleteGroup(false);
    setConfirmLeaveGroup(false);
    setAddingMember(false);
    setMuteMenuOpen(false);
    setEditingName(false);
    setMemberBusy(null);
    setDeletingGroup(false);
    setLeavingGroup(false);
  }, [group.id]);

  useEffect(() => {
    return subscribeGroupPrefs(myUid, group.id, setPrefs);
  }, [myUid, group.id]);

  useEffect(() => {
    if (!privacyPrefs.shareLastSeen) {
      setPresenceByUid({});
      return;
    }
    const uids = memberKey ? memberKey.split("|") : [];
    return subscribeUsersPresence(uids, setPresenceByUid);
  }, [memberKey, privacyPrefs.shareLastSeen]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!muteMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (muteWrapRef.current && muteWrapRef.current.contains(e.target as Node)) return;
      setMuteMenuOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMuteMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onEsc, true);
    };
  }, [muteMenuOpen]);

  const memberIdentity = (uid: string): { label: string; handle: string; avatar: string | null } => {
    if (uid === myUid) {
      return {
        label: myDisplayName,
        handle: myUsername,
        avatar: myAvatarUrl ?? null,
      };
    }
    const friend = friends.find((f) => f.peerUid === uid);
    const handle = group.memberProfiles[uid]?.username || friend?.peerProfile?.username || "user";
    const label = friend?.nickname?.trim() || `@${handle}`;
    const avatar = group.memberProfiles[uid]?.avatarDataUrl ?? friend?.peerProfile?.avatarDataUrl ?? null;
    return { label, handle, avatar };
  };

  const formatMuteLabel = (): string => {
    if (!isMutedNow) return "Mute";
    if (!prefs.mutedUntilMs) return "Unmute";
    const mins = Math.max(1, Math.round((prefs.mutedUntilMs - nowMs) / 60_000));
    if (mins < 60) return `Unmute (${mins}m)`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `Unmute (${hrs}h)`;
    return `Unmute (${Math.round(hrs / 24)}d)`;
  };

  const pinnedMessages = useMemo(
    () => messages.filter((m) => Boolean(m.pinned)).slice().reverse(),
    [messages]
  );
  const notedMessages = useMemo(
    () => messages.filter((m) => Boolean(m.note)).slice().reverse(),
    [messages]
  );

  const addableFriends = useMemo(
    () =>
      friends.filter(
        (f) =>
          f.status === "accepted" &&
          f.peerProfile?.deleted !== true &&
          !group.memberUids.includes(f.peerUid)
      ),
    [friends, group.memberUids]
  );

  const onlineMembers = useMemo(() => {
    if (!privacyPrefs.shareLastSeen) return [];
    return group.memberUids.filter(
      (uid) => uid === myUid || Boolean(presenceByUid[uid]?.online)
    );
  }, [group.memberUids, myUid, presenceByUid, privacyPrefs.shareLastSeen]);

  const offlineMembers = useMemo(() => {
    if (!privacyPrefs.shareLastSeen) return [];
    return group.memberUids
      .filter((uid) => uid !== myUid && !presenceByUid[uid]?.online)
      .sort((a, b) => (presenceByUid[b]?.lastSeenAt ?? 0) - (presenceByUid[a]?.lastSeenAt ?? 0));
  }, [group.memberUids, myUid, presenceByUid, privacyPrefs.shareLastSeen]);

  useEffect(() => {
    if (!isCreator) {
      setAddingMember(false);
      setPendingRemoveUid(null);
      setConfirmDeleteGroup(false);
    }
  }, [isCreator]);

  const handleSaveName = async () => {
    const targetGroupId = group.id;
    const clean = nameDraft.trim().slice(0, 48);
    if (!clean || clean === group.name) {
      setEditingName(false);
      setNameDraft(group.name);
      return;
    }
    setNameBusy(true);
    try {
      await renameGroup(targetGroupId, clean);
      if (activeGroupIdRef.current !== targetGroupId) return;
      setEditingName(false);
      emitUiHint("Group renamed", clean);
    } catch (err) {
      if (activeGroupIdRef.current !== targetGroupId) return;
      emitUiHint("Rename failed", toUserErrorMessage(err, "Could not rename group."), "warning");
    } finally {
      if (activeGroupIdRef.current === targetGroupId) setNameBusy(false);
    }
  };

  const getSnippet = (msg: GroupMessage): string =>
    msg.text.trim() ||
    (msg.attachments?.length ? describeAttachmentListPreview(msg.attachments) : "Message");

  const renderMemberRow = (uid: string, showOnlineDot: boolean) => {
    const info = memberIdentity(uid);
    const snap = presenceByUid[uid];
    const isOnline = uid === myUid || Boolean(snap?.online);
    const cannotRemoveLast = group.memberUids.length <= 2;
    const statusText = !privacyPrefs.shareLastSeen
      ? `@${info.handle}`
      : isOnline
        ? "Online"
        : formatLastSeen(snap?.lastSeenAt ?? null);

    return (
      <div key={uid} className="nx-grp-member-row">
        <Avatar
          src={info.avatar}
          label={info.label}
          className="dash-avatar dash-avatar--sm dash-avatar--on-black"
          online={showOnlineDot && privacyPrefs.shareLastSeen && isOnline}
        />
        <div className="nx-grp-member-meta">
          <div className="nx-grp-member-name-line">
            <span className="nx-grp-member-name">{info.label}</span>
            {uid === myUid && <span className="nx-grp-role-tag">You</span>}
            {uid === group.creatorUid && <span className="nx-grp-role-tag is-admin">Admin</span>}
          </div>
          <span className={`nx-grp-member-status ${isOnline && privacyPrefs.shareLastSeen ? "is-online" : ""}`}>
            {statusText}
          </span>
        </div>
        {isCreator && uid !== myUid && (
          <button
            type="button"
            className="dash-ci-close-btn nx-grp-remove-btn"
            disabled={memberBusy === uid || cannotRemoveLast}
            aria-label={`Remove ${info.label}`}
            title={
              cannotRemoveLast
                ? "A group must keep at least 2 members"
                : `Remove ${info.label}`
            }
            onClick={() => setPendingRemoveUid(uid)}
          >
            <UserMinus size={13} strokeWidth={1.9} />
          </button>
        )}
      </div>
    );
  };

  return (
    <aside aria-label="Group info" className="dash-context-panel dash-ci-panel">
      <div className="dash-ci-top">
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <Users size={15} strokeWidth={1.9} className="dash-muted-icon" aria-hidden="true" />
            <h2 className="dash-headline-md">Group Info</h2>
          </div>
          <button
            type="button"
            className="dash-ci-close-btn"
            aria-label="Close group info"
            onClick={onClosePanel}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <section className="dash-ci-section">
          <div className="dash-ci-identity-row">
            <div className="dash-ci-identity-left">
              <span className="dash-ci-avatar nx-grp-info-avatar" aria-hidden="true">
                <Users size={20} strokeWidth={1.85} />
              </span>
              <div className="dash-info-identity-copy">
                <span className="dash-ci-kicker">GROUP CHAT</span>
                {editingName ? (
                  <div className="dash-nick-edit-row">
                    <input
                      type="text"
                      maxLength={48}
                      autoFocus
                      className="dash-nick-input"
                      aria-label="Group name"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter" && !nameBusy) void handleSaveName();
                        else if (e.key === "Escape") {
                          setEditingName(false);
                          setNameDraft(group.name);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="dash-ci-edit-btn"
                      disabled={nameBusy}
                      aria-label="Save group name"
                      onClick={() => void handleSaveName()}
                    >
                      <Check size={13} strokeWidth={2.2} />
                    </button>
                  </div>
                ) : (
                  <span className="dash-ci-name">{group.name}</span>
                )}
                <span className="dash-ci-sub">
                  {group.memberUids.length}/{MAX_GROUP_MEMBERS} members
                  {atMemberCap ? " · Full" : ""}
                </span>
              </div>
            </div>
            {!editingName && (
              <button
                type="button"
                className="dash-ci-edit-btn"
                title="Rename group"
                aria-label="Rename group"
                onClick={() => {
                  setNameDraft(group.name);
                  setEditingName(true);
                }}
              >
                <Pencil size={13} strokeWidth={1.9} />
              </button>
            )}
          </div>

          <div className="dash-saved-stats" aria-label="Group counts">
            <span className="dash-saved-stat">
              <MessageSquare size={12.5} strokeWidth={1.9} aria-hidden="true" />
              <strong>{messages.length}</strong>
              <span>Msgs</span>
            </span>
            <span className="dash-saved-stat-sep" aria-hidden="true" />
            <span className="dash-saved-stat">
              <Pin size={12.5} strokeWidth={1.9} aria-hidden="true" />
              <strong>{pinnedMessages.length}</strong>
              <span>Pinned</span>
            </span>
            <span className="dash-saved-stat-sep" aria-hidden="true" />
            <span className="dash-saved-stat">
              <FileText size={12.5} strokeWidth={1.9} aria-hidden="true" />
              <strong>{notedMessages.length}</strong>
              <span>Notes</span>
            </span>
          </div>

          <div className="dash-ci-mute-wrap" ref={muteWrapRef}>
            <div className="dash-ci-keyblock">
              <button
                type="button"
                className="dash-ci-kb-btn"
                onClick={() => {
                  if (isMutedNow) {
                    setMuteMenuOpen(false);
                    void setGroupMuted(myUid, group.id, false, null)
                      .then(() => emitUiHint("Unmuted", group.name))
                      .catch((err) =>
                        emitUiHint("Mute failed", toUserErrorMessage(err, "Could not update mute."), "warning")
                      );
                  } else {
                    setMuteMenuOpen((v) => !v);
                  }
                }}
              >
                <span className="dash-ci-notch" aria-hidden="true" />
                {isMutedNow ? (
                  <Bell size={14} strokeWidth={1.9} />
                ) : (
                  <BellOff size={14} strokeWidth={1.9} />
                )}
                <span>{formatMuteLabel()}</span>
              </button>
              {isCreator ? (
                <button
                  type="button"
                  className="dash-ci-kb-btn dash-ci-kb-btn--danger"
                  disabled={deletingGroup}
                  onClick={() => {
                    setPendingRemoveUid(null);
                    setConfirmDeleteGroup((v) => !v);
                  }}
                >
                  <span className="dash-ci-notch dash-ci-notch--danger" aria-hidden="true" />
                  <Trash2 size={14} strokeWidth={1.9} />
                  <span>Delete</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="dash-ci-kb-btn dash-ci-kb-btn--danger"
                  disabled={leavingGroup || cannotLeaveLastTwo}
                  title={
                    cannotLeaveLastTwo
                      ? "A group must keep at least 2 members"
                      : `Leave ${group.name}`
                  }
                  onClick={() => {
                    setPendingRemoveUid(null);
                    setConfirmLeaveGroup((v) => !v);
                  }}
                >
                  <span className="dash-ci-notch dash-ci-notch--danger" aria-hidden="true" />
                  <LogOut size={14} strokeWidth={1.9} />
                  <span>Leave</span>
                </button>
              )}
            </div>

            {muteMenuOpen && !isMutedNow && (
              <div className="dash-mute-menu" role="menu" aria-label="Mute duration">
                <div className="dash-mute-menu-head">
                  <span>Mute notifications for</span>
                  <button
                    type="button"
                    className="dash-ci-close-btn"
                    aria-label="Close mute menu"
                    onClick={() => setMuteMenuOpen(false)}
                  >
                    <X size={13} strokeWidth={2} />
                  </button>
                </div>
                <div className="dash-mute-menu-list">
                  {MUTE_OPTIONS.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      role="menuitem"
                      className="dash-mute-option"
                      onClick={() => {
                        setMuteMenuOpen(false);
                        void setGroupMuted(myUid, group.id, true, opt.ms ? Date.now() + opt.ms : null)
                          .then(() => emitUiHint("Muted", `${group.name} · ${opt.label}`))
                          .catch((err) =>
                            emitUiHint("Mute failed", toUserErrorMessage(err, "Could not mute group."), "warning")
                          );
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {confirmLeaveGroup && (
            <div className="nx-grp-side-confirm" role="alertdialog" aria-label="Confirm leave group">
              <p>
                Leave <strong>{group.name}</strong>? You&apos;ll need to be re-invited to rejoin.
              </p>
              <div className="nx-grp-side-confirm-btns">
                <button
                  type="button"
                  className="dash-inline-delete-keep"
                  disabled={leavingGroup}
                  onClick={() => setConfirmLeaveGroup(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-inline-delete-btn"
                  disabled={leavingGroup || cannotLeaveLastTwo}
                  onClick={() => {
                    const targetGroupId = group.id;
                    const targetGroupName = group.name;
                    setLeavingGroup(true);
                    void leaveGroup(myUid, group)
                      .then(() => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setConfirmLeaveGroup(false);
                        emitUiHint("Left group", targetGroupName);
                        onGroupRemoved();
                      })
                      .catch((err) => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setConfirmLeaveGroup(false);
                        emitUiHint("Cannot leave", toUserErrorMessage(err, "Could not leave group."), "warning");
                      })
                      .finally(() => {
                        if (activeGroupIdRef.current === targetGroupId) setLeavingGroup(false);
                      });
                  }}
                >
                  {leavingGroup ? (
                    <>
                      <Loader2 size={12} className="is-spinning" /> Leaving...
                    </>
                  ) : (
                    "Leave group"
                  )}
                </button>
              </div>
            </div>
          )}

          {confirmDeleteGroup && (
            <div className="nx-grp-side-confirm" role="alertdialog" aria-label="Confirm delete group">
              <p>
                Delete <strong>{group.name}</strong> for everyone? This cannot be undone.
              </p>
              <div className="nx-grp-side-confirm-btns">
                <button
                  type="button"
                  className="dash-inline-delete-keep"
                  disabled={deletingGroup}
                  onClick={() => setConfirmDeleteGroup(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-inline-delete-btn"
                  disabled={deletingGroup}
                  onClick={() => {
                    const targetGroupId = group.id;
                    const targetGroupName = group.name;
                    setDeletingGroup(true);
                    void deleteGroup(myUid, targetGroupId)
                      .then(() => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setConfirmDeleteGroup(false);
                        emitUiHint("Group deleted", targetGroupName);
                        onGroupRemoved();
                      })
                      .catch((err) => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setConfirmDeleteGroup(false);
                        emitUiHint("Delete failed", toUserErrorMessage(err, "Could not delete group."), "warning");
                      })
                      .finally(() => {
                        if (activeGroupIdRef.current === targetGroupId) setDeletingGroup(false);
                      });
                  }}
                >
                  {deletingGroup ? (
                    <>
                      <Loader2 size={12} className="is-spinning" /> Deleting...
                    </>
                  ) : (
                    "Delete group"
                  )}
                </button>
              </div>
            </div>
          )}

          {pendingRemoveUid && (
            <div className="nx-grp-side-confirm" role="alertdialog" aria-label="Confirm remove member">
              <p>
                Remove <strong>{memberIdentity(pendingRemoveUid).label}</strong> from {group.name}?
              </p>
              <div className="nx-grp-side-confirm-btns">
                <button
                  type="button"
                  className="dash-inline-delete-keep"
                  disabled={memberBusy === pendingRemoveUid}
                  onClick={() => setPendingRemoveUid(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-inline-delete-btn"
                  disabled={memberBusy === pendingRemoveUid || group.memberUids.length <= 2}
                  onClick={() => {
                    if (group.memberUids.length <= 2) {
                      setPendingRemoveUid(null);
                      return;
                    }
                    const targetGroupId = group.id;
                    const targetUid = pendingRemoveUid;
                    const targetLabel = memberIdentity(targetUid).label;
                    setMemberBusy(targetUid);
                    void removeGroupMember(myUid, group, targetUid, vaultKey)
                      .then(() => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setPendingRemoveUid(null);
                        emitUiHint("Removed", `${targetLabel} removed from group.`);
                      })
                      .catch((err) => {
                        if (activeGroupIdRef.current !== targetGroupId) return;
                        setPendingRemoveUid(null);
                        emitUiHint("Remove failed", toUserErrorMessage(err, "Could not remove member."), "warning");
                      })
                      .finally(() => {
                        if (activeGroupIdRef.current === targetGroupId) setMemberBusy(null);
                      });
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          )}
        </section>

        <section className="dash-ci-section dash-ci-tabs-sec">
          <div className="dash-ci-tabs is-3col" role="tablist" aria-label="Group details">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "members"}
              className={`dash-ci-tab ${tab === "members" ? "is-active" : ""}`}
              onClick={() => setTab("members")}
            >
              <span>Members</span>
              <span className="dash-ci-tab-count">{group.memberUids.length}</span>
            </button>
            <span className="dash-ci-tab-divider" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={tab === "pinned"}
              className={`dash-ci-tab ${tab === "pinned" ? "is-active" : ""}`}
              onClick={() => setTab("pinned")}
            >
              <span>Pinned</span>
              <span className="dash-ci-tab-count">{pinnedMessages.length}</span>
            </button>
            <span className="dash-ci-tab-divider" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={tab === "notes"}
              className={`dash-ci-tab ${tab === "notes" ? "is-active" : ""}`}
              onClick={() => setTab("notes")}
            >
              <span>Notes</span>
              <span className="dash-ci-tab-count">{notedMessages.length}</span>
            </button>
          </div>

          {tab === "members" && (
            <div className="nx-grp-members-panel">
              {isCreator && !atMemberCap && addableFriends.length > 0 && (
                <button
                  type="button"
                  className="nx-grp-add-toggle"
                  onClick={() => setAddingMember((v) => !v)}
                >
                  <UserPlus size={13} strokeWidth={2} />
                  <span>{addingMember ? "Hide friend list" : "Add member"}</span>
                </button>
              )}

              {addingMember && !atMemberCap && (
                <div className="nx-grp-add-list">
                  {addableFriends.map((f) => {
                    const label = f.nickname?.trim() || `@${f.peerProfile?.username || "user"}`;
                    return (
                      <button
                        key={f.peerUid}
                        type="button"
                        className="nx-grp-add-item"
                        disabled={memberBusy === f.peerUid}
                        onClick={() => {
                          const targetGroupId = group.id;
                          const targetGroupName = group.name;
                          setMemberBusy(f.peerUid);
                          void addGroupMember(
                            myUid,
                            vaultKey,
                            group,
                            f.peerUid,
                            f.peerProfile ?? undefined
                          )
                            .then(() => {
                              if (activeGroupIdRef.current !== targetGroupId) return;
                              emitUiHint("Added", `${label} added to ${targetGroupName}.`);
                            })
                            .catch((err) => {
                              if (activeGroupIdRef.current !== targetGroupId) return;
                              emitUiHint("Add failed", toUserErrorMessage(err, "Could not add member."), "warning");
                            })
                            .finally(() => {
                              if (activeGroupIdRef.current === targetGroupId) setMemberBusy(null);
                            });
                        }}
                      >
                        <Avatar
                          src={f.peerProfile?.avatarDataUrl}
                          label={label}
                          className="dash-avatar dash-avatar--xs dash-avatar--on-black"
                        />
                        <span className="nx-grp-add-item-name">{label}</span>
                        <UserPlus size={12} strokeWidth={2} />
                      </button>
                    );
                  })}
                </div>
              )}

              {privacyPrefs.shareLastSeen ? (
                <>
                  <div className="nx-grp-cat-group">
                    <div className="nx-grp-cat-head">
                      <span className="nx-grp-status-dot is-online" aria-hidden="true" />
                      <span>ONLINE — {onlineMembers.length}</span>
                    </div>
                    {onlineMembers.length === 0 ? (
                      <p className="dash-ci-empty">No one online</p>
                    ) : (
                      onlineMembers.map((uid) => renderMemberRow(uid, true))
                    )}
                  </div>

                  <div className="nx-grp-cat-group">
                    <div className="nx-grp-cat-head">
                      <span className="nx-grp-status-dot" aria-hidden="true" />
                      <span>OFFLINE — {offlineMembers.length}</span>
                    </div>
                    {offlineMembers.length === 0 ? (
                      <p className="dash-ci-empty">Everyone is online</p>
                    ) : (
                      offlineMembers.map((uid) => renderMemberRow(uid, false))
                    )}
                  </div>
                </>
              ) : (
                <div className="nx-grp-cat-group">
                  <div className="nx-grp-cat-head">
                    <span>MEMBERS — {group.memberUids.length}</span>
                  </div>
                  {group.memberUids.map((uid) => renderMemberRow(uid, false))}
                </div>
              )}
            </div>
          )}

          {tab === "pinned" && (
            <div className="dash-ci-list">
              {pinnedMessages.length === 0 ? (
                <p className="dash-ci-empty">No pinned messages yet.</p>
              ) : (
                pinnedMessages.map((msg) => {
                  const who = memberIdentity(msg.authorUid);
                  return (
                    <div key={msg.id} className="dash-ci-item">
                      <div className="dash-ci-item-head">
                        <span className="nx-grp-item-author">
                          <span className="nx-grp-item-author-name">{who.label}</span>
                          <span className="nx-grp-item-author-id">@{who.handle}</span>
                        </span>
                        <div className="dash-ci-item-actions">
                          <span className="dash-ci-item-time">{msg.timestamp}</span>
                          <button
                            type="button"
                            className="dash-ci-item-act"
                            aria-label="Unpin message"
                            title="Unpin"
                            onClick={() =>
                              void togglePinGroupMessage(group.id, msg.id, false).catch((err) =>
                                emitUiHint("Pin failed", toUserErrorMessage(err, "Could not unpin."), "warning")
                              )
                            }
                          >
                            <PinOff size={11.5} strokeWidth={2} />
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="dash-ci-item-body"
                        onClick={() => onJumpToMessage(msg.id)}
                      >
                        {getSnippet(msg)}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {tab === "notes" && (
            <div className="dash-ci-list">
              {notedMessages.length === 0 ? (
                <p className="dash-ci-empty">
                  Private notes you add are encrypted — only you see them.
                </p>
              ) : (
                notedMessages.map((msg) => {
                  const who = memberIdentity(msg.authorUid);
                  return (
                    <div key={msg.id} className="dash-ci-item">
                      <div className="dash-ci-item-head">
                        <span className="nx-grp-item-author">
                          <span className="nx-grp-item-author-name">{who.label}</span>
                          <span className="nx-grp-item-author-id">@{who.handle}</span>
                        </span>
                        <div className="dash-ci-item-actions">
                          <span className="dash-ci-item-time">{msg.timestamp}</span>
                          <button
                            type="button"
                            className="dash-ci-item-act"
                            aria-label="Remove private note"
                            title="Remove note"
                            onClick={() =>
                              void setGroupMessageNote(myUid, vaultKey, group.id, msg.id, undefined).catch(
                                (err) =>
                                  emitUiHint("Note error", toUserErrorMessage(err, "Could not remove note."), "warning")
                              )
                            }
                          >
                            <X size={11.5} strokeWidth={2} />
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="dash-ci-item-body"
                        onClick={() => onJumpToMessage(msg.id)}
                      >
                        <span className="nx-grp-note-text">{msg.note}</span>
                        <span className="nx-grp-note-ref">{getSnippet(msg)}</span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
