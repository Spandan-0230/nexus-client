import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Compass,
  HeadphoneOff,
  Headphones,
  HelpCircle,
  Inbox,
  LogOut,
  MessageSquarePlus,
  Mic,
  MicOff,
  Plus,
  Search,
  Settings,
  Trash2,
  UserPlus,
  UserSearch,
  Users,
  X,
} from "lucide-react";
import { DeleteAccountModal } from "./DeleteAccountModal";
import { SelfDmInfoPanel, SelfDmView, type SelfMessage } from "./SelfDmView";
import { WindowControls } from "./WindowTitleBar";
import type { NexusUserProfile } from "../services/authBridge";

interface DashboardProps {
  profile: NexusUserProfile;
  onLogout: () => Promise<void>;
  onAccountDeleted: (message: string) => Promise<void>;
}

type ActiveView = "friends" | "me";
type FriendsTab = "online" | "all" | "add";

interface NavEntry {
  view: ActiveView;
  tab: FriendsTab;
}

function loadStoredMessages(storageKey: string): SelfMessage[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SelfMessage =>
        item !== null &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        typeof item.timestamp === "string"
    );
  } catch {
    return [];
  }
}

export function Dashboard({ profile, onLogout, onAccountDeleted }: DashboardProps) {
  const [navHistory, setNavHistory] = useState<NavEntry[]>([{ view: "friends", tab: "online" }]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const currentNav = navHistory[historyIndex] ?? { view: "friends", tab: "online" };
  const activeView = currentNav.view;
  const friendsTab = currentNav.tab;

  const [convoQuery, setConvoQuery] = useState("");
  const [friendsSearch, setFriendsSearch] = useState("");
  const [addFriendInput, setAddFriendInput] = useState("");
  const [addFriendNotice, setAddFriendNotice] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);

  const storageKey = `nexus_self_dm_${profile.uid}`;
  const [selfMessages, setSelfMessages] = useState<SelfMessage[]>(() =>
    loadStoredMessages(storageKey)
  );

  const popoverRef = useRef<HTMLDivElement | null>(null);

  const displayName = profile.username || profile.email.split("@")[0] || "User";
  const initial = displayName.charAt(0).toUpperCase();

  useEffect(() => {
    setSelfMessages(loadStoredMessages(storageKey));
  }, [storageKey]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(selfMessages));
    } catch {
      // ignore storage quota failures
    }
  }, [selfMessages, storageKey]);

  useEffect(() => {
    if (!settingsOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };

    window.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [settingsOpen]);

  const navigate = useCallback(
    (nextView: ActiveView, nextTab?: FriendsTab) => {
      setHistoryIndex((prevIdx) => {
        const current = navHistory[prevIdx] ?? { view: "friends", tab: "online" };
        const resolvedTab = nextTab ?? current.tab;
        if (current.view === nextView && current.tab === resolvedTab) {
          return prevIdx;
        }
        const trimmed = navHistory.slice(0, prevIdx + 1);
        trimmed.push({ view: nextView, tab: resolvedTab });
        setNavHistory(trimmed);
        return trimmed.length - 1;
      });
      if (nextTab === "add") {
        setAddFriendNotice(null);
      }
    },
    [navHistory]
  );

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < navHistory.length - 1;

  const handleGoBack = () => {
    if (canGoBack) setHistoryIndex((i) => i - 1);
  };

  const handleGoForward = () => {
    if (canGoForward) setHistoryIndex((i) => i + 1);
  };

  const showSelfDmRow = useMemo(() => {
    const q = convoQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      displayName.toLowerCase().includes(q) ||
      "me".includes(q) ||
      "saved".includes(q) ||
      "notes".includes(q)
    );
  }, [convoQuery, displayName]);

  const handleSendSelfMessage = useCallback((text: string) => {
    const nowDate = new Date();
    const timestamp = nowDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    setSelfMessages((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        text,
        timestamp,
        createdAt: nowDate.toISOString(),
      },
    ]);
  }, []);

  const handleEditSelfMessage = useCallback((id: string, text: string) => {
    setSelfMessages((prev) =>
      prev.map((msg) =>
        msg.id === id ? { ...msg, text, editedAt: new Date().toISOString() } : msg
      )
    );
  }, []);

  const handleDeleteSelfMessage = useCallback((id: string) => {
    setSelfMessages((prev) => prev.filter((msg) => msg.id !== id));
  }, []);

  const handleTogglePin = useCallback((id: string) => {
    setSelfMessages((prev) =>
      prev.map((msg) => (msg.id === id ? { ...msg, pinned: !msg.pinned } : msg))
    );
  }, []);

  const handleAddFriendSubmit = (e: FormEvent) => {
    e.preventDefault();
    const target = addFriendInput.trim();
    if (!target) return;
    setAddFriendNotice(
      `Friend requests aren't connected yet. Once enabled, you'll be able to add @${target.replace(/^@/, "")}.`
    );
  };

  const handleConfirmLogout = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  const topTitle = activeView === "friends" ? "Friends" : `${displayName} (Me)`;

  return (
    <div className="dash-shell">
      {/* Top Floating Window Bar */}
      <header className="dash-topbar" data-tauri-drag-region>
        <div className="dash-topbar-left">
          <button
            type="button"
            className="dash-icon-btn"
            aria-label="Back"
            title="Back"
            disabled={!canGoBack}
            onClick={handleGoBack}
          >
            <ArrowLeft size={16} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="dash-icon-btn"
            aria-label="Forward"
            title="Forward"
            disabled={!canGoForward}
            onClick={handleGoForward}
          >
            <ArrowRight size={16} strokeWidth={1.9} />
          </button>
        </div>

        <div className="dash-topbar-center" data-tauri-drag-region>
          <span className="dash-topbar-dot" aria-hidden="true" />
          <span className="dash-topbar-title">{topTitle}</span>
        </div>

        <div className="dash-topbar-right">
          <button type="button" className="dash-icon-btn" aria-label="Inbox" title="Inbox">
            <Inbox size={16} strokeWidth={1.9} />
          </button>
          <button type="button" className="dash-icon-btn" aria-label="Help" title="Help">
            <HelpCircle size={16} strokeWidth={1.9} />
          </button>
          <span className="dash-topbar-divider" aria-hidden="true" />
          <WindowControls variant="circular" />
        </div>
      </header>

      {/* Modern Modular Bento Workspace on Pure Black */}
      <div className="dash-bento-grid">
        {/* 1. Floating Server Rail */}
        <nav aria-label="Workspaces" className="dash-rail">
          <div className="dash-rail-top">
            <div className="dash-rail-item-wrap">
              <span className="dash-rail-indicator" aria-hidden="true" />
              <button
                type="button"
                className="dash-rail-home"
                onClick={() => navigate("friends")}
                aria-label="Nexus Home"
                title="Nexus Home"
              >
                <span>N</span>
              </button>
            </div>

            <div className="dash-rail-divider" aria-hidden="true" />

            <button
              type="button"
              className="dash-rail-add"
              aria-label="Add workspace"
              title="Add workspace"
            >
              <Plus size={19} strokeWidth={1.9} />
            </button>
          </div>

          <button
            type="button"
            className="dash-rail-explore"
            aria-label="Explore workspaces"
            title="Explore workspaces"
          >
            <Compass size={19} strokeWidth={1.8} />
          </button>
        </nav>

        {/* 2. Direct Messages Sidebar */}
        <aside aria-label="Direct messages" className="dash-sidebar">
          <div className="dash-sidebar-top">
            {/* Command Search */}
            <form
              role="search"
              className="dash-input-box dash-sidebar-search"
              onSubmit={(e) => {
                e.preventDefault();
                if (showSelfDmRow) navigate("me");
              }}
            >
              <Search size={15} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
              <input
                id="conversation-search"
                type="search"
                aria-label="Find or start a conversation"
                placeholder="Find or start a conversation"
                value={convoQuery}
                onChange={(e) => setConvoQuery(e.target.value)}
              />
              {convoQuery && (
                <button
                  type="button"
                  className="dash-input-clear"
                  aria-label="Clear conversation search"
                  onClick={() => setConvoQuery("")}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              )}
            </form>

            {/* Primary Navigation */}
            <div className="dash-nav-group">
              <button
                type="button"
                className={`dash-nav-item ${activeView === "friends" ? "is-active" : ""}`}
                onClick={() => navigate("friends")}
              >
                <span className="dash-nav-item-label">
                  <Users size={17} strokeWidth={1.9} />
                  <span>Friends</span>
                </span>
                {activeView === "friends" && <span className="dash-active-dot" aria-hidden="true" />}
              </button>
            </div>

            {/* Direct Messages List */}
            <div className="dash-dm-section">
              <div className="dash-dm-section-head">
                <span className="dash-label-caps">DIRECT MESSAGES</span>
                <button
                  type="button"
                  className="dash-dm-plus-btn"
                  aria-label="Create direct message"
                  title="Add a friend to start a DM"
                  onClick={() => navigate("friends", "add")}
                >
                  <Plus size={14} strokeWidth={2} />
                </button>
              </div>

              <div className="dash-dm-entries">
                {showSelfDmRow ? (
                  <button
                    type="button"
                    className={`dash-dm-item ${activeView === "me" ? "is-active" : ""}`}
                    onClick={() => navigate("me")}
                  >
                    <div
                      className={`dash-avatar dash-avatar--sm ${activeView === "me" ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}
                      role="img"
                      aria-label={`${displayName} avatar`}
                    >
                      <span>{initial}</span>
                      <span className="dash-online-dot" aria-hidden="true" />
                    </div>
                    <div className="dash-dm-item-meta">
                      <span className="dash-dm-item-name">{displayName}</span>
                      <span className="dash-dm-item-tag">(Me)</span>
                    </div>
                    {activeView === "me" ? (
                      <span className="dash-active-dot" aria-hidden="true" />
                    ) : (
                      selfMessages.length > 0 && (
                        <span className="dash-dm-count">{selfMessages.length}</span>
                      )
                    )}
                  </button>
                ) : (
                  <p className="dash-dm-no-match">No matching conversations</p>
                )}
              </div>
            </div>
          </div>

          {/* Bottom User Profile Card + Floating Settings Popover */}
          <div className="dash-user-card-wrap" ref={popoverRef}>
            {settingsOpen && (
              <div className="dash-settings-popover" role="dialog" aria-label="Account actions">
                <button
                  type="button"
                  className="dash-popover-btn"
                  disabled={loggingOut}
                  onClick={() => void handleConfirmLogout()}
                >
                  <LogOut size={15} strokeWidth={2} />
                  <span>{loggingOut ? "Logging out..." : "Log Out"}</span>
                </button>
                <div className="dash-popover-divider" />
                <button
                  type="button"
                  className="dash-popover-btn dash-popover-btn--danger"
                  disabled={loggingOut}
                  onClick={() => {
                    setSettingsOpen(false);
                    setDeleteModalOpen(true);
                  }}
                >
                  <Trash2 size={15} strokeWidth={2} />
                  <span>Delete Account</span>
                </button>
              </div>
            )}

            <div className="dash-user-card">
              <div className="dash-user-identity">
                <div
                  className="dash-avatar dash-avatar--sm dash-avatar--on-card"
                  role="img"
                  aria-label={`${displayName} avatar`}
                >
                  <span>{initial}</span>
                  <span className="dash-online-dot" aria-hidden="true" />
                </div>
                <div className="dash-user-text">
                  <span className="dash-user-name">{displayName}</span>
                  <span className="dash-user-status">Online</span>
                </div>
              </div>

              <div className="dash-user-actions">
                <button
                  type="button"
                  className={`dash-icon-btn ${muted ? "is-toggled" : ""}`}
                  aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                  aria-pressed={muted}
                  title={muted ? "Unmute" : "Mute"}
                  onClick={() => setMuted((prev) => !prev)}
                >
                  {muted ? <MicOff size={15} strokeWidth={1.9} /> : <Mic size={15} strokeWidth={1.9} />}
                </button>
                <button
                  type="button"
                  className={`dash-icon-btn ${deafened ? "is-toggled" : ""}`}
                  aria-label={deafened ? "Undeafen audio" : "Deafen audio"}
                  aria-pressed={deafened}
                  title={deafened ? "Undeafen" : "Deafen"}
                  onClick={() => setDeafened((prev) => !prev)}
                >
                  {deafened ? (
                    <HeadphoneOff size={15} strokeWidth={1.9} />
                  ) : (
                    <Headphones size={15} strokeWidth={1.9} />
                  )}
                </button>
                <button
                  type="button"
                  className={`dash-icon-btn ${settingsOpen ? "is-open" : ""}`}
                  aria-label="User settings"
                  aria-expanded={settingsOpen}
                  title="User Settings"
                  onClick={() => setSettingsOpen((prev) => !prev)}
                >
                  <Settings size={15} strokeWidth={1.9} />
                </button>
              </div>
            </div>
          </div>
        </aside>

        {/* 3. Main Workspace */}
        <main className="dash-main">
          {activeView === "friends" ? (
            <>
              {/* Modern Page Header */}
              <div className="dash-main-header">
                <div className="dash-main-header-left">
                  <div className="dash-title-group">
                    <Users size={20} strokeWidth={1.9} aria-hidden="true" />
                    <h1 className="dash-headline-md">Friends</h1>
                  </div>

                  {/* Segmented Pill Switcher */}
                  <div role="tablist" aria-label="Friend filters" className="dash-segmented">
                    <button
                      role="tab"
                      type="button"
                      aria-selected={friendsTab === "online"}
                      className={`dash-seg-tab ${friendsTab === "online" ? "is-active" : ""}`}
                      onClick={() => navigate("friends", "online")}
                    >
                      Online
                    </button>
                    <button
                      role="tab"
                      type="button"
                      aria-selected={friendsTab === "all"}
                      className={`dash-seg-tab ${friendsTab === "all" ? "is-active" : ""}`}
                      onClick={() => navigate("friends", "all")}
                    >
                      All
                    </button>
                  </div>
                </div>

                <div className="dash-main-header-right">
                  <button
                    type="button"
                    className="dash-circle-action"
                    aria-label="New group DM"
                    title="New group DM"
                    onClick={() => navigate("friends", "add")}
                  >
                    <MessageSquarePlus size={16} strokeWidth={1.9} />
                  </button>

                  <button
                    type="button"
                    className={`dash-primary-pill ${friendsTab === "add" ? "is-active-tab" : ""}`}
                    onClick={() => navigate("friends", "add")}
                  >
                    <UserPlus size={15} strokeWidth={2.1} aria-hidden="true" />
                    <span>Add Friend</span>
                  </button>
                </div>
              </div>

              {/* Tab Panels */}
              {friendsTab === "online" && (
                <section role="tabpanel" className="dash-friends-panel">
                  <div className="dash-search-status-row">
                    <div className="dash-input-box dash-friends-search">
                      <Search
                        size={16}
                        strokeWidth={1.9}
                        className="dash-input-icon"
                        aria-hidden="true"
                      />
                      <input
                        id="friends-search"
                        type="search"
                        aria-label="Search friends"
                        placeholder="Search"
                        value={friendsSearch}
                        onChange={(e) => setFriendsSearch(e.target.value)}
                      />
                      {friendsSearch && (
                        <button
                          type="button"
                          className="dash-input-clear"
                          aria-label="Clear friends search"
                          onClick={() => setFriendsSearch("")}
                        >
                          <X size={13} strokeWidth={2} />
                        </button>
                      )}
                    </div>

                    <span className="dash-count-pill">ONLINE — 0</span>
                  </div>

                  <div className="dash-empty-center">
                    <article className="dash-empty-card">
                      <div className="dash-empty-icon-well">
                        <UserSearch size={21} strokeWidth={1.8} aria-hidden="true" />
                      </div>
                      <div className="dash-empty-copy">
                        <h2>No one is online right now.</h2>
                        <p>
                          When your friends come online, they&apos;ll appear here for quick chat or
                          voice.
                        </p>
                      </div>
                    </article>
                  </div>
                </section>
              )}

              {friendsTab === "all" && (
                <section role="tabpanel" className="dash-friends-panel">
                  <div className="dash-all-header">
                    <span className="dash-label-caps dash-tabular">ALL FRIENDS — 0</span>
                  </div>

                  <div className="dash-empty-center">
                    <article className="dash-empty-card">
                      <div className="dash-empty-icon-well">
                        <UserPlus size={21} strokeWidth={1.8} aria-hidden="true" />
                      </div>
                      <div className="dash-empty-copy">
                        <h2>Your friend list is empty.</h2>
                        <p>Add someone by their username to start a direct conversation.</p>
                      </div>
                    </article>
                  </div>
                </section>
              )}

              {friendsTab === "add" && (
                <section role="tabpanel" className="dash-friends-panel dash-add-panel">
                  <div className="dash-add-heading">
                    <h2>Add Friend</h2>
                    <p>You can add friends with their Nexus username.</p>
                  </div>

                  <form className="dash-add-form" onSubmit={handleAddFriendSubmit}>
                    <input
                      type="text"
                      aria-label="Enter a username"
                      placeholder="You can add friends with their username."
                      value={addFriendInput}
                      onChange={(e) => {
                        setAddFriendInput(e.target.value);
                        if (addFriendNotice) setAddFriendNotice(null);
                      }}
                    />
                    <button
                      type="submit"
                      className="dash-primary-pill"
                      disabled={!addFriendInput.trim()}
                    >
                      Send Request
                    </button>
                  </form>

                  {addFriendNotice && (
                    <div className="dash-inline-notice" role="status">
                      {addFriendNotice}
                    </div>
                  )}
                </section>
              )}
            </>
          ) : (
            <SelfDmView
              displayName={displayName}
              initial={initial}
              messages={selfMessages}
              onSendMessage={handleSendSelfMessage}
              onEditMessage={handleEditSelfMessage}
              onDeleteMessage={handleDeleteSelfMessage}
              onTogglePin={handleTogglePin}
              focusMessageId={focusMessageId}
              onFocusHandled={() => setFocusMessageId(null)}
            />
          )}
        </main>

        {/* 4. Right Context Rail */}
        {activeView === "friends" ? (
          <aside aria-label="Active now" className="dash-context-panel">
            <div className="dash-context-header">
              <h2 className="dash-headline-md">Active Now</h2>
              <span className="dash-quiet-dot" aria-hidden="true" />
            </div>

            <article className="dash-quiet-card">
              <div className="dash-quiet-icon-well">
                <Activity size={19} strokeWidth={1.8} aria-hidden="true" />
              </div>
              <h3>It&apos;s quiet for now...</h3>
              <p>
                When a friend starts an activity—like playing a game or hanging out on
                voice—we&apos;ll show it here!
              </p>
            </article>
          </aside>
        ) : (
          <SelfDmInfoPanel
            displayName={displayName}
            username={profile.username}
            initial={initial}
            messages={selfMessages}
            onJumpToMessage={(id) => setFocusMessageId(id)}
            onTogglePin={handleTogglePin}
          />
        )}
      </div>

      {deleteModalOpen && (
        <DeleteAccountModal
          profile={profile}
          onClose={() => setDeleteModalOpen(false)}
          onDeleted={async (msg) => {
            setDeleteModalOpen(false);
            await onAccountDeleted(msg);
          }}
        />
      )}
    </div>
  );
}
