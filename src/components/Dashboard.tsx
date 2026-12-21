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
  Menu,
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
import { SelfDmInfoPanel, SelfDmView } from "./SelfDmView";
import { VaultRecoveryModal } from "./VaultRecoveryModal";
import { WindowControls } from "./WindowTitleBar";
import type { NexusUserProfile } from "../services/authBridge";
import {
  createOrRotateRecoveryKey,
  deleteEncryptedSelfMessage,
  inspectSyncVault,
  migrateLegacyLocalMessages,
  purgeAndResetVault,
  recoverVaultWithRecoveryKey,
  setupNewSyncVault,
  subscribeSelfMessages,
  unlockExistingSyncVault,
  uploadEncryptedMedia,
  upsertEncryptedSelfMessage,
  type AttachmentMeta,
  type ReplyRef,
  type SelfMessage,
  type VaultStatus,
} from "../services/chatSync";
import {
  getOrCreateIdentityKeyPair,
  type VaultKeyWrap,
  type VaultMeta,
  type VaultRecoveryMeta,
} from "../services/e2ee";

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

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === "1";
  } catch {
    return fallback;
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
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);

  const savedSpacePrefKey = `nexus_saved_space_open_${profile.uid}`;
  const skipDeletePrefKey = `nexus_skip_delete_msg_confirm_${profile.uid}`;

  const isMobileViewport = () =>
    typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;

  const [savedSpaceOpen, setSavedSpaceOpen] = useState(() =>
    isMobileViewport() ? false : readBoolPref(savedSpacePrefKey, true)
  );
  const [skipDeleteConfirm, setSkipDeleteConfirm] = useState(() =>
    readBoolPref(skipDeletePrefKey, false)
  );

  // Zero-knowledge encrypted Firestore sync state
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("checking");
  const [vaultMeta, setVaultMeta] = useState<VaultMeta | null>(null);
  const [vaultKeyWrap, setVaultKeyWrap] = useState<VaultKeyWrap | null>(null);
  const [vaultRecovery, setVaultRecovery] = useState<VaultRecoveryMeta | null>(null);
  const [vaultKey, setVaultKey] = useState<CryptoKey | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [vaultAttempt, setVaultAttempt] = useState(0);
  const [selfMessages, setSelfMessages] = useState<SelfMessage[]>([]);
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [recoveryModalOpen, setRecoveryModalOpen] = useState(false);
  const [freshRecoveryKey, setFreshRecoveryKey] = useState<{
    recoveryKey: string;
    keyId: string;
  } | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const messagesRef = useRef<SelfMessage[]>([]);
  messagesRef.current = selfMessages;

  const displayName = profile.username || profile.email.split("@")[0] || "User";
  const initial = displayName.charAt(0).toUpperCase();
  const avatarColor = useMemo(
    () => getAvatarColor(profile.uid || displayName),
    [profile.uid, displayName]
  );

  useEffect(() => {
    setSavedSpaceOpen(isMobileViewport() ? false : readBoolPref(savedSpacePrefKey, true));
  }, [savedSpacePrefKey]);

  useEffect(() => {
    setSkipDeleteConfirm(readBoolPref(skipDeletePrefKey, false));
  }, [skipDeletePrefKey]);

  // Inspect vault state (auto-unlocks silently when device key is already cached in IndexedDB)
  useEffect(() => {
    let active = true;
    setVaultStatus("checking");
    setVaultError(null);
    setVaultKey(null);
    setVaultMeta(null);

    void inspectSyncVault(profile.uid).then((result) => {
      if (!active) return;
      if (result.status === "needs_setup") {
        setVaultKeyWrap(null);
        setVaultRecovery(null);
        setVaultStatus("needs_setup");
      } else if (result.status === "needs_unlock") {
        setVaultMeta(result.meta);
        setVaultKeyWrap(result.keyWrap);
        setVaultRecovery(result.recovery);
        setVaultStatus("needs_unlock");
      } else if (result.status === "unlocked") {
        setVaultMeta(result.meta);
        setVaultKeyWrap(result.keyWrap);
        setVaultRecovery(result.recovery);
        setVaultKey(result.key);
        setVaultStatus("unlocked");
        void getOrCreateIdentityKeyPair(profile.uid);
        void migrateLegacyLocalMessages(profile.uid, result.key);
      } else {
        setVaultError(result.message);
        setVaultStatus("error");
      }
    });

    return () => {
      active = false;
    };
  }, [profile.uid, vaultAttempt]);

  // Real-time Firestore listener for encrypted self-messages once vault key is unlocked
  useEffect(() => {
    if (vaultStatus !== "unlocked" || !vaultKey) return;
    const unsubscribe = subscribeSelfMessages(
      profile.uid,
      vaultKey,
      (msgs, failures) => {
        setSelfMessages(msgs);
        setDecryptFailures(failures);
      },
      (errMsg) => {
        setVaultError(errMsg);
      }
    );
    return () => unsubscribe();
  }, [profile.uid, vaultStatus, vaultKey]);

  const handleSetupVault = useCallback(
    async (passphrase: string) => {
      const { meta, keyWrap, recovery, key, recoveryKey } = await setupNewSyncVault(
        profile.uid,
        passphrase
      );
      setVaultMeta(meta);
      setVaultKeyWrap(keyWrap);
      setVaultRecovery(recovery);
      setVaultKey(key);
      setVaultStatus("unlocked");
      setVaultError(null);
      setFreshRecoveryKey({ recoveryKey, keyId: recovery.keyId });
      setRecoveryModalOpen(true);
      void getOrCreateIdentityKeyPair(profile.uid);
      await migrateLegacyLocalMessages(profile.uid, key);
    },
    [profile.uid]
  );

  const handleUnlockVault = useCallback(
    async (passphrase: string) => {
      if (!vaultMeta) {
        throw new Error("Vault metadata not loaded yet. Please retry.");
      }
      const key = await unlockExistingSyncVault(profile.uid, passphrase, vaultMeta, vaultKeyWrap);
      setVaultKey(key);
      setVaultStatus("unlocked");
      setVaultError(null);
      void getOrCreateIdentityKeyPair(profile.uid);
      await migrateLegacyLocalMessages(profile.uid, key);
    },
    [profile.uid, vaultMeta, vaultKeyWrap]
  );

  const handleRecoverVault = useCallback(
    async (recoveryKey: string, newPassphrase: string) => {
      if (!vaultMeta || !vaultRecovery) {
        throw new Error("No Recovery Key is configured for this vault.");
      }
      const { key, keyWrap } = await recoverVaultWithRecoveryKey(
        profile.uid,
        recoveryKey,
        newPassphrase,
        vaultMeta,
        vaultRecovery
      );
      setVaultKeyWrap(keyWrap);
      setVaultKey(key);
      setVaultStatus("unlocked");
      setVaultError(null);
    },
    [profile.uid, vaultMeta, vaultRecovery]
  );

  const handleResetVault = useCallback(async () => {
    await purgeAndResetVault(profile.uid);
    setSelfMessages([]);
    setVaultKey(null);
    setVaultMeta(null);
    setVaultKeyWrap(null);
    setVaultRecovery(null);
    setDecryptFailures(0);
    setVaultStatus("needs_setup");
  }, [profile.uid]);

  const handleGenerateRecoveryKey = useCallback(
    async (currentPassphrase: string) => {
      if (!vaultMeta) {
        throw new Error("Vault metadata not loaded yet.");
      }
      const { recoveryKey, recovery, keyWrap } = await createOrRotateRecoveryKey(
        profile.uid,
        currentPassphrase,
        vaultMeta,
        vaultKeyWrap
      );
      setVaultRecovery(recovery);
      setVaultKeyWrap(keyWrap);
      return { recoveryKey, keyId: recovery.keyId };
    },
    [profile.uid, vaultMeta, vaultKeyWrap]
  );

  const handleToggleSavedSpace = useCallback(() => {
    setSavedSpaceOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(savedSpacePrefKey, next ? "1" : "0");
      } catch {
        // ignore storage quota failures
      }
      return next;
    });
  }, [savedSpacePrefKey]);

  const handleConfirmSkipDelete = useCallback(() => {
    setSkipDeleteConfirm(true);
    try {
      localStorage.setItem(skipDeletePrefKey, "1");
    } catch {
      // ignore storage quota failures
    }
  }, [skipDeletePrefKey]);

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
      setMobileSidebarOpen(false);
    },
    [navHistory]
  );

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < navHistory.length - 1;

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

  const handleSendSelfMessage = useCallback(
    async (
      text: string,
      files: File[],
      replyTo: ReplyRef | undefined,
      onProgress: (label: string, pct: number) => void
    ) => {
      if (!vaultKey) {
        throw new Error("Encrypted vault is locked.");
      }

      const attachments: AttachmentMeta[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const prefix =
          files.length > 1
            ? `Encrypting & uploading ${file.name} (${i + 1}/${files.length})`
            : `Encrypting & uploading ${file.name}`;
        onProgress(prefix, Math.round((i / files.length) * 100));
        const uploaded = await uploadEncryptedMedia(profile.uid, vaultKey, file, (chunkPct) => {
          const overall = Math.round(((i + chunkPct / 100) / files.length) * 100);
          onProgress(prefix, overall);
        });
        attachments.push(uploaded);
      }

      const nowDate = new Date();
      const timestamp = nowDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const msg: SelfMessage = {
        id: `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
        text,
        timestamp,
        createdAt: nowDate.toISOString(),
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };

      await upsertEncryptedSelfMessage(profile.uid, vaultKey, msg, true);
    },
    [profile.uid, vaultKey]
  );

  const handleEditSelfMessage = useCallback(
    async (id: string, text: string) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      await upsertEncryptedSelfMessage(
        profile.uid,
        vaultKey,
        { ...target, text, editedAt: new Date().toISOString() },
        false
      );
    },
    [profile.uid, vaultKey]
  );

  const handleSaveNote = useCallback(
    async (id: string, note: string | undefined) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      const updated: SelfMessage = { ...target };
      if (note) {
        updated.note = note;
      } else {
        delete updated.note;
      }
      await upsertEncryptedSelfMessage(profile.uid, vaultKey, updated, false);
    },
    [profile.uid, vaultKey]
  );

  const handleDeleteSelfMessage = useCallback(
    async (msg: SelfMessage) => {
      await deleteEncryptedSelfMessage(profile.uid, msg);
    },
    [profile.uid]
  );

  const handleTogglePin = useCallback(
    async (id: string) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      await upsertEncryptedSelfMessage(
        profile.uid,
        vaultKey,
        { ...target, pinned: !target.pinned },
        false
      );
    },
    [profile.uid, vaultKey]
  );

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
    <div
      className="dash-shell"
      style={{ ["--android-avatar-bg" as string]: avatarColor }}
    >
      {/* Top Floating Window Bar */}
      <header className="dash-topbar" data-tauri-drag-region>
        <div className="dash-topbar-left">
          <button
            type="button"
            className="dash-icon-btn dash-mobile-menu-btn"
            aria-label={mobileSidebarOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={mobileSidebarOpen}
            title="Menu"
            onClick={() => setMobileSidebarOpen((prev) => !prev)}
          >
            {mobileSidebarOpen ? (
              <X size={18} strokeWidth={2.2} />
            ) : (
              <Menu size={18} strokeWidth={2.2} />
            )}
          </button>
          <button
            type="button"
            className="dash-icon-btn dash-nav-arrow"
            aria-label="Back"
            title="Back"
            disabled={!canGoBack}
            onClick={() => canGoBack && setHistoryIndex((i) => i - 1)}
          >
            <ArrowLeft size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="dash-icon-btn dash-nav-arrow"
            aria-label="Forward"
            title="Forward"
            disabled={!canGoForward}
            onClick={() => canGoForward && setHistoryIndex((i) => i + 1)}
          >
            <ArrowRight size={14} strokeWidth={1.9} />
          </button>
        </div>

        <div className="dash-topbar-center" data-tauri-drag-region>
          <span className="dash-topbar-dot" aria-hidden="true" />
          {activeView === "friends" ? (
            <Users size={15} strokeWidth={2} className="mobile-only-inline" aria-hidden="true" />
          ) : (
            <span className="dash-topbar-dot-initial mobile-only-inline" aria-hidden="true">
              {initial}
            </span>
          )}
          <span className="dash-topbar-title">{topTitle}</span>
        </div>

        <div className="dash-topbar-right">
          <button type="button" className="dash-icon-btn" aria-label="Inbox" title="Inbox">
            <Inbox size={14} strokeWidth={1.9} />
          </button>
          <button type="button" className="dash-icon-btn" aria-label="Help" title="Help">
            <HelpCircle size={14} strokeWidth={1.9} />
          </button>
          <span className="dash-topbar-divider" aria-hidden="true" />
          <WindowControls variant="circular" />
        </div>
      </header>

      {/* Modern Modular Bento Workspace on Pure Black (Desktop) / Drawer Shell (Mobile) */}
      <div className={`dash-bento-grid ${mobileSidebarOpen ? "is-mobile-nav-open" : ""}`}>
        <div className="dash-nav-drawer">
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
              <Plus size={17} strokeWidth={1.9} />
            </button>
          </div>

          <button
            type="button"
            className="dash-rail-explore"
            aria-label="Explore workspaces"
            title="Explore workspaces"
          >
            <Compass size={17} strokeWidth={1.8} />
          </button>
        </nav>

        {/* 2. Direct Messages Sidebar */}
        <aside aria-label="Direct messages" className="dash-sidebar">
          <div className="dash-sidebar-top">
            <form
              role="search"
              className="dash-input-box dash-sidebar-search"
              onSubmit={(e) => {
                e.preventDefault();
                if (showSelfDmRow) navigate("me");
              }}
            >
              <Search size={13} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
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

            <div className="dash-nav-group">
              <button
                type="button"
                className={`dash-nav-item ${activeView === "friends" ? "is-active" : ""}`}
                onClick={() => navigate("friends")}
              >
                <span className="dash-nav-item-label">
                  <Users size={15} strokeWidth={1.9} />
                  <span>Friends</span>
                </span>
                {activeView === "friends" && <span className="dash-active-dot" aria-hidden="true" />}
              </button>
            </div>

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
                    setMobileSidebarOpen(false);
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
                  {muted ? (
                    <MicOff size={13.5} strokeWidth={1.9} />
                  ) : (
                    <Mic size={13.5} strokeWidth={1.9} />
                  )}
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
                    <HeadphoneOff size={13.5} strokeWidth={1.9} />
                  ) : (
                    <Headphones size={13.5} strokeWidth={1.9} />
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
                  <Settings size={13.5} strokeWidth={1.9} />
                </button>
              </div>
            </div>
          </div>
        </aside>
        </div>

        {/* 3 & 4. Main Workspace + Smooth Toggleable Right Context Drawer */}
        <div className="dash-stage-wrap">
          <main className="dash-main">
            {activeView === "friends" ? (
              <>
                <div className="dash-main-header">
                  <div className="dash-main-header-left">
                    <div className="dash-title-group">
                      <Users size={16} strokeWidth={1.9} aria-hidden="true" />
                      <h1 className="dash-headline-md">Friends</h1>
                    </div>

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
                      className="dash-circle-action dash-tooltip-btn"
                      data-tooltip="New group DM"
                      aria-label="New group DM"
                      onClick={() => navigate("friends", "add")}
                    >
                      <MessageSquarePlus size={14} strokeWidth={1.9} />
                    </button>

                    <button
                      type="button"
                      className={`dash-primary-pill ${friendsTab === "add" ? "is-active-tab" : ""}`}
                      onClick={() => navigate("friends", "add")}
                    >
                      <UserPlus size={13.5} strokeWidth={2.1} aria-hidden="true" />
                      <span>Add Friend</span>
                    </button>
                  </div>
                </div>

                {friendsTab === "online" && (
                  <section role="tabpanel" className="dash-friends-panel">
                    <div className="dash-search-status-row">
                      <div className="dash-input-box dash-friends-search">
                        <Search
                          size={14}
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
                          <UserSearch size={18} strokeWidth={1.8} aria-hidden="true" />
                        </div>
                        <div className="dash-empty-copy">
                          <h2>No one is online right now.</h2>
                          <p>
                            When your friends come online, they&apos;ll appear here for quick chat
                            or voice.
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
                          <UserPlus size={18} strokeWidth={1.8} aria-hidden="true" />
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
                uid={profile.uid}
                displayName={displayName}
                initial={initial}
                messages={selfMessages}
                vaultStatus={vaultStatus}
                vaultKey={vaultKey}
                vaultError={vaultError}
                hasRecoveryKey={Boolean(vaultRecovery)}
                decryptFailures={decryptFailures}
                savedSpaceOpen={savedSpaceOpen}
                onToggleSavedSpace={handleToggleSavedSpace}
                onSetupVault={handleSetupVault}
                onUnlockVault={handleUnlockVault}
                onRecoverVault={handleRecoverVault}
                onResetVault={handleResetVault}
                onRetryVault={() => setVaultAttempt((a) => a + 1)}
                skipDeleteConfirm={skipDeleteConfirm}
                onConfirmSkipDelete={handleConfirmSkipDelete}
                onSendMessage={handleSendSelfMessage}
                onEditMessage={handleEditSelfMessage}
                onSaveNote={handleSaveNote}
                onDeleteMessage={handleDeleteSelfMessage}
                onTogglePin={handleTogglePin}
                focusMessageId={focusMessageId}
                onFocusHandled={() => setFocusMessageId(null)}
              />
            )}
          </main>

          <div
            className={`dash-context-drawer ${
              activeView === "friends"
                ? "is-friends-context is-open"
                : savedSpaceOpen
                  ? "is-open"
                  : ""
            }`}
            aria-hidden={activeView === "me" && !savedSpaceOpen}
          >
            <div className="dash-context-drawer-inner">
              {activeView === "friends" ? (
                <aside aria-label="Active now" className="dash-context-panel">
                  <div className="dash-context-header">
                    <h2 className="dash-headline-md">Active Now</h2>
                    <span className="dash-quiet-dot" aria-hidden="true" />
                  </div>

                  <article className="dash-quiet-card">
                    <div className="dash-quiet-icon-well">
                      <Activity size={16} strokeWidth={1.8} aria-hidden="true" />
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
                  hasRecoveryKey={Boolean(vaultRecovery)}
                  recoveryKeyId={vaultRecovery?.keyId}
                  onOpenRecoveryModal={() => {
                    setFreshRecoveryKey(null);
                    setRecoveryModalOpen(true);
                  }}
                  onJumpToMessage={(id) => {
                    setFocusMessageId(id);
                    if (window.matchMedia("(max-width: 820px)").matches) {
                      setSavedSpaceOpen(false);
                    }
                  }}
                  onTogglePin={(id) => void handleTogglePin(id)}
                  onRemoveNote={(id) => void handleSaveNote(id, undefined)}
                />
              )}
            </div>
          </div>
        </div>
      </div>

      {(mobileSidebarOpen || (activeView === "me" && savedSpaceOpen)) && (
        <button
          type="button"
          className="dash-mobile-backdrop"
          aria-label="Close panel"
          onClick={() => {
            setMobileSidebarOpen(false);
            if (activeView === "me" && savedSpaceOpen) {
              setSavedSpaceOpen(false);
            }
          }}
        />
      )}

      {recoveryModalOpen && (
        <VaultRecoveryModal
          username={profile.username || displayName}
          email={profile.email}
          initialKey={freshRecoveryKey}
          hasExistingRecovery={Boolean(vaultRecovery)}
          onGenerateKey={handleGenerateRecoveryKey}
          onClose={() => {
            setRecoveryModalOpen(false);
            setFreshRecoveryKey(null);
          }}
        />
      )}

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
