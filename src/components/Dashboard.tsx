import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Headphones,
  HelpCircle,
  Inbox,
  LogOut,
  MessageSquarePlus,
  Mic,
  MicOff,
  Plus,
  Search,
  Send,
  Settings,
  UserPlus,
  Users,
} from "lucide-react";
import { WindowControls } from "./WindowTitleBar";
import type { NexusUserProfile } from "../services/authBridge";

interface DashboardProps {
  profile: NexusUserProfile;
  onLogout: () => Promise<void>;
}

interface SelfMessage {
  id: string;
  text: string;
  timestamp: string;
}

const AVATAR_PALETTE = [
  "#2563EB",
  "#7C3AED",
  "#059669",
  "#D97706",
  "#DC2626",
  "#0891B2",
  "#DB2777",
  "#4F46E5",
];

function getAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

export function Dashboard({ profile, onLogout }: DashboardProps) {
  const [activeView, setActiveView] = useState<"friends" | "me">("friends");
  const [friendsTab, setFriendsTab] = useState<"online" | "all" | "add">("online");
  const [searchQuery, setSearchQuery] = useState("");
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const storageKey = `nexus_self_dm_${profile.uid}`;
  const [selfMessages, setSelfMessages] = useState<SelfMessage[]>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return saved ? (JSON.parse(saved) as SelfMessage[]) : [];
    } catch {
      return [];
    }
  });
  const [draft, setDraft] = useState("");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const displayName = profile.username || profile.email.split("@")[0] || "User";
  const initial = displayName.charAt(0).toUpperCase();
  const avatarColor = useMemo(
    () => getAvatarColor(profile.uid || displayName),
    [profile.uid, displayName]
  );

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(selfMessages));
    } catch {
      // ignore storage quota failures
    }
  }, [selfMessages, storageKey]);

  useEffect(() => {
    if (activeView === "me") {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [selfMessages, activeView]);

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

  const handleSendSelfMessage = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;

    const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    setSelfMessages((prev) => [
      ...prev,
      { id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, text: trimmed, timestamp: now },
    ]);
    setDraft("");
  };

  const handleConfirmLogout = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="dash-shell">
      {/* Top Frameless Window Header */}
      <header className="dash-topbar" data-tauri-drag-region>
        <div className="dash-topbar-left">
          <button type="button" className="dash-nav-arrow" aria-label="Back" title="Back">
            <ArrowLeft size={15} strokeWidth={2} />
          </button>
          <button type="button" className="dash-nav-arrow" aria-label="Forward" title="Forward">
            <ArrowRight size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="dash-topbar-center" data-tauri-drag-region>
          {activeView === "friends" ? (
            <>
              <Users size={15} strokeWidth={2} />
              <span>Friends</span>
            </>
          ) : (
            <>
              <span className="dash-topbar-dot" style={{ backgroundColor: avatarColor }}>
                {initial}
              </span>
              <span>{displayName} (Me)</span>
            </>
          )}
        </div>

        <div className="dash-topbar-right">
          <button type="button" className="win-btn" aria-label="Inbox" title="Inbox">
            <Inbox size={14} strokeWidth={2} />
          </button>
          <button type="button" className="win-btn" aria-label="Help" title="Help">
            <HelpCircle size={14} strokeWidth={2} />
          </button>
          <WindowControls />
        </div>
      </header>

      {/* Main 3-Column Discord Layout */}
      <div className="dash-body">
        {/* Far-Left Server Rail (Empty for fresh user + Home & Add Server) */}
        <nav className="dash-rail" aria-label="Servers">
          <button
            type="button"
            className="dash-rail-home is-active"
            onClick={() => setActiveView("friends")}
            title="Direct Messages"
            aria-label="Direct Messages"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M6 18V6L18 18V6"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          <div className="dash-rail-divider" />

          <button
            type="button"
            className="dash-rail-add"
            title="Add a Server"
            aria-label="Add a Server"
          >
            <Plus size={20} strokeWidth={2} />
          </button>
        </nav>

        {/* Secondary DM Sidebar */}
        <aside className="dash-sidebar" aria-label="Direct messages">
          <div className="dash-search-wrap">
            <button type="button" className="dash-convo-btn">
              Find or start a conversation
            </button>
          </div>

          <div className="dash-nav-list">
            <button
              type="button"
              className={`dash-nav-item ${activeView === "friends" ? "is-active" : ""}`}
              onClick={() => setActiveView("friends")}
            >
              <Users size={18} strokeWidth={2} />
              <span>Friends</span>
            </button>

            <div className="dash-dm-header">
              <span>Direct Messages</span>
              <button type="button" className="dash-dm-plus" aria-label="Create DM" title="Create DM">
                <Plus size={14} strokeWidth={2.2} />
              </button>
            </div>

            <button
              type="button"
              className={`dash-dm-item ${activeView === "me" ? "is-active" : ""}`}
              onClick={() => setActiveView("me")}
            >
              <div className="dash-avatar" style={{ backgroundColor: avatarColor }}>
                <span>{initial}</span>
                <span className="dash-status-dot" />
              </div>
              <div className="dash-dm-meta">
                <span className="dash-dm-name">{displayName}</span>
                <span className="dash-dm-tag">(Me)</span>
              </div>
            </button>
          </div>

          {/* Bottom User Profile Bar + Floating Settings Popover */}
          <div className="dash-user-bar-wrap" ref={popoverRef}>
            {settingsOpen && (
              <div className="dash-settings-popover" role="dialog" aria-label="Account actions">
                <button
                  type="button"
                  className="dash-logout-btn"
                  disabled={loggingOut}
                  onClick={() => void handleConfirmLogout()}
                >
                  <LogOut size={15} strokeWidth={2} />
                  <span>{loggingOut ? "Logging out..." : "Log Out"}</span>
                </button>
              </div>
            )}

            <div className="dash-user-bar">
              <div className="dash-user-identity">
                <div className="dash-avatar dash-avatar--sm" style={{ backgroundColor: avatarColor }}>
                  <span>{initial}</span>
                  <span className="dash-status-dot" />
                </div>
                <div className="dash-user-text">
                  <span className="dash-user-name">{displayName}</span>
                  <span className="dash-user-status">Online</span>
                </div>
              </div>

              <div className="dash-user-actions">
                <button
                  type="button"
                  className="win-btn"
                  onClick={() => setMuted((prev) => !prev)}
                  title={muted ? "Unmute" : "Mute"}
                  aria-label={muted ? "Unmute" : "Mute"}
                >
                  {muted ? <MicOff size={15} strokeWidth={2} /> : <Mic size={15} strokeWidth={2} />}
                </button>
                <button
                  type="button"
                  className="win-btn"
                  onClick={() => setDeafened((prev) => !prev)}
                  title={deafened ? "Undeafen" : "Deafen"}
                  aria-label={deafened ? "Undeafen" : "Deafen"}
                >
                  <Headphones size={15} strokeWidth={2} />
                </button>
                <button
                  type="button"
                  className={`win-btn ${settingsOpen ? "is-open" : ""}`}
                  onClick={() => setSettingsOpen((prev) => !prev)}
                  title="User Settings"
                  aria-label="User Settings"
                >
                  <Settings size={15} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>
        </aside>

        {/* Center Main Stage */}
        <main className="dash-main">
          {activeView === "friends" ? (
            <>
              <div className="dash-subbar">
                <div className="dash-subbar-left">
                  <div className="dash-subbar-title">
                    <Users size={18} strokeWidth={2} />
                    <span>Friends</span>
                  </div>
                  <span className="dash-subbar-sep" />
                  <button
                    type="button"
                    className={`dash-tab ${friendsTab === "online" ? "is-active" : ""}`}
                    onClick={() => setFriendsTab("online")}
                  >
                    Online
                  </button>
                  <button
                    type="button"
                    className={`dash-tab ${friendsTab === "all" ? "is-active" : ""}`}
                    onClick={() => setFriendsTab("all")}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className={`dash-add-friend-btn ${friendsTab === "add" ? "is-active" : ""}`}
                    onClick={() => setFriendsTab("add")}
                  >
                    Add Friend
                  </button>
                </div>

                <button
                  type="button"
                  className="win-btn"
                  title="New Group DM"
                  aria-label="New Group DM"
                >
                  <MessageSquarePlus size={17} strokeWidth={2} />
                </button>
              </div>

              <div className="dash-content-split">
                <section className="dash-friends-pane">
                  {friendsTab === "add" ? (
                    <div className="dash-add-friend-card">
                      <h2>Add Friend</h2>
                      <p>You can add friends with their Nexus username.</p>
                      <div className="dash-add-input-row">
                        <input
                          type="text"
                          className="dash-search-input"
                          placeholder="You can add friends with their Nexus username."
                        />
                        <button type="button" className="dash-send-req-btn">
                          <UserPlus size={14} strokeWidth={2} />
                          <span>Send Friend Request</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="dash-search-box">
                        <Search size={15} strokeWidth={2} />
                        <input
                          type="text"
                          placeholder="Search"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                        />
                      </div>

                      <div className="dash-section-count">
                        {friendsTab === "online" ? "Online — 0" : "All Friends — 0"}
                      </div>

                      <div className="dash-empty-list">
                        <p>
                          {friendsTab === "online"
                            ? "No one is online right now."
                            : "No friends added yet."}
                        </p>
                      </div>
                    </>
                  )}
                </section>

                <aside className="dash-active-now" aria-label="Active Now">
                  <h2>Active Now</h2>
                  <div className="dash-quiet-box">
                    <strong>It&apos;s quiet for now...</strong>
                    <p>
                      When a friend starts an activity—like playing a game or hanging out on
                      voice—we&apos;ll show it here!
                    </p>
                  </div>
                </aside>
              </div>
            </>
          ) : (
            /* Self-DM (Me) Saved Notes & Chats */
            <div className="dash-me-chat">
              <div className="dash-me-messages">
                <div className="dash-me-hero">
                  <div className="dash-avatar dash-avatar--lg" style={{ backgroundColor: avatarColor }}>
                    <span>{initial}</span>
                  </div>
                  <h2>{displayName} (Me)</h2>
                  <p>
                    This is your private space. Save messages, notes, links, and reminders for
                    yourself here.
                  </p>
                </div>

                {selfMessages.map((msg) => (
                  <div key={msg.id} className="dash-me-msg">
                    <div className="dash-avatar dash-avatar--sm" style={{ backgroundColor: avatarColor }}>
                      <span>{initial}</span>
                    </div>
                    <div className="dash-me-msg-body">
                      <div className="dash-me-msg-head">
                        <strong>{displayName}</strong>
                        <span>{msg.timestamp}</span>
                      </div>
                      <p>{msg.text}</p>
                    </div>
                  </div>
                ))}
                <div ref={messagesEndRef} />
              </div>

              <form className="dash-me-composer" onSubmit={handleSendSelfMessage}>
                <input
                  type="text"
                  placeholder={`Message @${displayName} (Me)`}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <button
                  type="submit"
                  className="dash-me-send-btn"
                  disabled={!draft.trim()}
                  aria-label="Save message"
                >
                  <Send size={15} strokeWidth={2.2} />
                </button>
              </form>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
