import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  AtSign,
  Bell,
  BellOff,
  Check,
  Compass,
  Copy,
  Download,
  HeadphoneOff,
  Headphones,
  HelpCircle,
  Inbox,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Menu,
  MessageSquare,
  MessageSquarePlus,
  Mic,
  MicOff,
  Pin,
  PinOff,
  Plus,
  Power,
  QrCode,
  Search,
  Settings,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Trash2,
  UserPlus,
  UserSearch,
  Users,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { AccountSettingsModal, type AccountSettingsTab } from "./AccountSettingsModal";
import { Avatar } from "./Avatar";
import { AvatarCropModal } from "./AvatarCropModal";
import { BlockedUsersModal } from "./BlockedUsersModal";
import { ConnectedDevicesModal } from "./ConnectedDevicesModal";
import { DeleteAccountModal } from "./DeleteAccountModal";
import { DownloadsHeaderButton } from "./DownloadsHeaderButton";
import { ForwardModal, type ForwardTarget } from "./ForwardModal";
import { FriendDmInfoPanel, FriendDmView } from "./FriendDmView";
import { GroupDmInfoPanel } from "./GroupDmInfoPanel";
import { GroupDmView, type GroupPreviewOverride } from "./GroupDmView";
import { HelpModal } from "./HelpModal";
import { NewGroupModal } from "./NewGroupModal";
import { emitUiHint } from "./NotificationToast";
import { QrScannerModal } from "./QrScannerModal";
import { QuickSwitcherModal, type QuickSwitchEntry } from "./QuickSwitcherModal";
import { ReceiptMark, ReceiptStylePicker } from "./ReceiptMark";
import { SelfDmInfoPanel, SelfDmView } from "./SelfDmView";
import { UpdateModal } from "./UpdateModal";
import { VaultGatePanel } from "./VaultGatePanel";
import { VaultRecoveryModal } from "./VaultRecoveryModal";
import { WindowControls } from "./WindowTitleBar";
import { toUserErrorMessage, type NexusUserProfile } from "../services/authBridge";
import {
  createOrRotateRecoveryKey,
  deleteEncryptedSelfMessage,
  describeAttachmentListPreview,
  editSelfMessage,
  ensureVaultIdentityKeyPair,
  getMessageCreatedMs,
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
  isAndroidClient,
  startDeviceSessionHeartbeat,
} from "../services/deviceSessionService";
import {
  acceptRequest,
  blockUser,
  clearDmRuntimeCaches,
  declineRequest,
  formatLastSeen,
  getOrCreateConversation,
  isEffectivelyMuted,
  lookupUserByUsername,
  publishIdentityPublicKey,
  removeFriend,
  sendDmMessage,
  sendFriendRequest,
  setConversationMuted,
  setConversationNickname,
  setDmMessageNote,
  setConversationPinned,
  startPresenceHeartbeat,
  subscribeConversations,
  subscribeMyPublicAvatar,
  subscribeMyPublicPrivacy,
  subscribeSelfDmPrefs,
  togglePinDmMessage,
  unblockUser,
  updateMyAvatar,
  updateMyNonFriendSetting,
  type ConversationSummary,
  type DmMessage,
  type PublicProfile,
} from "../services/dmService";
import {
  clearGroupRuntimeCaches,
  createEncryptedGroup,
  sendGroupMessage,
  setGroupPinned,
  subscribeAllGroupPrefs,
  subscribeGroups,
  type GroupMessage,
  type GroupPrefs,
  type GroupSummary,
} from "../services/groupService";
import { pickDefaultDownloadFolder } from "../services/downloadManager";
import {
  bumpOutboxRetry,
  enqueueOutboxMessage,
  isOutboxKeyChangedError,
  isPermanentOutboxError,
  listOutboxMessages,
  removeOutboxMessage,
} from "../services/offlineOutbox";
import {
  getPrivacyPrefs,
  updatePrivacyPrefs,
  usePrivacyPrefs,
  type ReceiptCustomConfig,
} from "../services/privacyService";
import type { VaultKeyWrap, VaultMeta, VaultRecoveryMeta } from "../services/e2ee";
import {
  drainAndroidDeliveredGroupNotifs,
  getNotificationPermissionState,
  getNotificationPreferences,
  hasNotificationPermission,
  isGroupNotifAlreadyDelivered,
  notifyIncomingGroupMessage,
  requestNotificationPermission,
  showTestSystemNotification,
  setConversationMutedLocal,
  subscribeNotificationPreferences,
  updateNotificationPreferences,
  type NotificationPreferences,
} from "../services/notificationService";
import { startPushTokenRegistration } from "../services/pushService";
import {
  APP_VERSION_FALLBACK,
  getCurrentAppVersion,
  startBackgroundUpdateWatcher,
  type UpdateCheckResult,
} from "../services/updaterService";

interface DashboardProps {
  profile: NexusUserProfile;
  authVerified?: boolean;
  onLogout: () => Promise<void>;
  onAccountDeleted: (message: string) => Promise<void>;
  onProfileUpdated: (nextProfile: NexusUserProfile) => void;
}

type FriendsTab = "online" | "all" | "pending" | "requests" | "add";

type NavEntry =
  | { view: "friends"; tab: FriendsTab }
  | { view: "me"; tab: FriendsTab }
  | { view: "dm"; tab: FriendsTab; conversationId: string }
  | { view: "group"; tab: FriendsTab; groupId: string };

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

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;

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

function formatShortTime(ts: number): string {
  if (!ts) return "";
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `${diffHrs}h`;
  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays < 7) return `${diffDays}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function consumeAndroidPendingConversation(): string {
  try {
    const win = window as unknown as {
      NexusAndroidAuth?: { consumePendingConversation?: () => string };
      __nexusPendingConversationId?: string;
    };
    const fromBridge = win.NexusAndroidAuth?.consumePendingConversation?.() || "";
    if (fromBridge) return fromBridge;
    const fromVar = win.__nexusPendingConversationId || "";
    if (fromVar) {
      win.__nexusPendingConversationId = "";
      return fromVar;
    }
    return "";
  } catch {
    return "";
  }
}

function GroupSidebarRow({
  myUid,
  group,
  prefs,
  override,
  isActive,
  isPinned,
  readReceiptsEnabled,
  receiptConfig,
  onSelect,
  onTogglePin,
  onContextMenu,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
}: {
  myUid: string;
  group: GroupSummary;
  prefs?: GroupPrefs;
  override?: GroupPreviewOverride;
  isActive: boolean;
  isPinned: boolean;
  readReceiptsEnabled: boolean;
  receiptConfig: ReceiptCustomConfig;
  onSelect: () => void;
  onTogglePin: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: () => void;
}) {
  const isMuted = Boolean(prefs?.muted && (!prefs.mutedUntilMs || prefs.mutedUntilMs > Date.now()));
  const useOverride = Boolean(override && group.lastMessageId !== override.msgId);
  const effectiveAt = useOverride ? override!.at : group.lastMessageAt;
  const effectiveSender = useOverride ? override!.senderUid : group.lastMessageSenderUid;
  const myLastRead = readReceiptsEnabled
    ? (group.lastReadAt?.[myUid] ?? 0)
    : Math.max(group.lastReadAt?.[myUid] ?? 0, prefs?.lastSeenAt ?? 0);
  const hasUnread =
    !isActive &&
    effectiveAt > 0 &&
    effectiveSender !== myUid &&
    effectiveAt > myLastRead;
  const gPreview = useOverride
    ? override!.text || "No messages yet"
    : group.lastMessagePreviewText || `${group.memberUids.length} members`;
  const isOutgoingLatest = Boolean(effectiveSender === myUid && effectiveAt > 0);
  const grpPeerRead =
    readReceiptsEnabled &&
    isOutgoingLatest &&
    group.memberUids.some((u) => u !== myUid && (group.lastReadAt?.[u] ?? 0) >= effectiveAt);
  const grpPeerDelivered =
    isOutgoingLatest &&
    group.memberUids.some((u) => u !== myUid && (group.lastDeliveredAt?.[u] ?? 0) >= effectiveAt);
  const grpReceiptState: "read" | "delivered" | "sent" | null = !isOutgoingLatest
    ? null
    : grpPeerRead
      ? "read"
      : grpPeerDelivered
        ? "delivered"
        : "sent";

  return (
    <div
      className={`dash-dm-item-wrap ${isActive ? "is-active" : ""} ${isPinned ? "is-pinned" : ""}`}
      onContextMenu={onContextMenu}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <button
        type="button"
        className={`dash-dm-item dash-dm-item--rich ${isActive ? "is-active" : ""}`}
        onClick={onSelect}
      >
        <div className={`dash-avatar dash-avatar--sm ${isActive ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}>
          <Users size={13.5} strokeWidth={2} />
        </div>
        <div className="dash-dm-item-col">
          <div className="dash-dm-item-top">
            <span className="dash-dm-item-name">{group.name}</span>
            {effectiveAt > 0 && (
              <span className="dash-dm-item-time">
                {formatShortTime(effectiveAt)}
              </span>
            )}
          </div>
          <div className="dash-dm-item-bottom">
            {grpReceiptState && (
              <span className="dash-dm-sidebar-receipt" aria-hidden="true">
                <ReceiptMark
                  state={grpReceiptState}
                  config={receiptConfig}
                  context="sidebar"
                  size={12}
                />
              </span>
            )}
            <span className="dash-dm-item-preview">{gPreview}</span>
            {isPinned && (
              <Pin size={10} strokeWidth={2.2} className="dash-dm-pin-badge" aria-label="Pinned" />
            )}
            {isMuted && (
              <BellOff size={10.5} strokeWidth={2} className="dash-dm-mute-icon" aria-label="Muted" />
            )}
            {hasUnread && (
              <span className="dash-dm-unread-pill" aria-label="Unread messages">
                •
              </span>
            )}
          </div>
        </div>
      </button>
      <button
        type="button"
        className="dash-dm-pin-btn"
        aria-label={isPinned ? `Unpin ${group.name}` : `Pin ${group.name}`}
        title={isPinned ? "Unpin chat" : "Pin chat"}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin();
        }}
      >
        {isPinned ? <PinOff size={12.5} strokeWidth={2} /> : <Pin size={12.5} strokeWidth={2} />}
      </button>
    </div>
  );
}

export function Dashboard({
  profile,
  authVerified = true,
  onLogout,
  onAccountDeleted,
  onProfileUpdated,
}: DashboardProps) {
  const [navState, setNavState] = useState<{ history: NavEntry[]; index: number }>({
    history: [{ view: "friends", tab: "online" }],
    index: 0,
  });
  const navHistory = navState.history;
  const historyIndex = navState.index;
  const currentNav = navHistory[historyIndex] ?? { view: "friends", tab: "online" };
  const activeView = currentNav.view;
  const friendsTab = currentNav.tab;
  const activeConversationId = currentNav.view === "dm" ? currentNav.conversationId : null;
  const activeGroupId = currentNav.view === "group" ? currentNav.groupId : null;
  const currentNavRef = useRef(currentNav);
  currentNavRef.current = currentNav;

  const [convoQuery, setConvoQuery] = useState("");
  const [friendsSearch, setFriendsSearch] = useState("");
  const [addFriendInput, setAddFriendInput] = useState("");
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupResult, setLookupResult] = useState<PublicProfile | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [addFriendNotice, setAddFriendNotice] = useState<string | null>(null);
  const [sidebarLookupBusy, setSidebarLookupBusy] = useState(false);

  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notifPrefsOpen, setNotifPrefsOpen] = useState(false);
  const [notifPrefs, setNotifPrefs] = useState<NotificationPreferences>(() =>
    getNotificationPreferences()
  );
  const [notifPermissionGranted, setNotifPermissionGranted] = useState<boolean>(() =>
    hasNotificationPermission()
  );
  const [notifPermBusy, setNotifPermBusy] = useState(false);
  const [notifPermHint, setNotifPermHint] = useState<string | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [accountSettingsTab, setAccountSettingsTab] = useState<AccountSettingsTab | null>(null);
  const [devicesModalOpen, setDevicesModalOpen] = useState(false);
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [bgPrefsOpen, setBgPrefsOpen] = useState(false);
  const [privacyPrefsOpen, setPrivacyPrefsOpen] = useState(false);
  const [minimizeToTray, setMinimizeToTray] = useState(true);
  const [launchOnStartup, setLaunchOnStartup] = useState(false);
  const [helpModalOpen, setHelpModalOpen] = useState(false);
  const [quickSwitchOpen, setQuickSwitchOpen] = useState(false);
  const [blockedModalOpen, setBlockedModalOpen] = useState(false);
  const [forwardText, setForwardText] = useState<string | null>(null);
  const privacyPrefs = usePrivacyPrefs();
  const [groupPreviewOverrides, setGroupPreviewOverrides] = useState<
    Record<string, GroupPreviewOverride>
  >({});
  const leftWidthKey = `nexus_left_sidebar_w_v1:${profile.uid}`;
  const rightWidthKey = `nexus_right_sidebar_w_v1:${profile.uid}`;
  const isDesktopLayout = !isAndroidClient();
  const [leftSidebarW, setLeftSidebarW] = useState<number | null>(() => {
    try {
      const n = Number(localStorage.getItem(`nexus_left_sidebar_w_v1:${profile.uid}`));
      return Number.isFinite(n) && n >= 188 && n <= 420 ? n : null;
    } catch {
      return null;
    }
  });
  const [rightSidebarW, setRightSidebarW] = useState<number | null>(() => {
    try {
      const n = Number(localStorage.getItem(`nexus_right_sidebar_w_v1:${profile.uid}`));
      return Number.isFinite(n) && n >= 220 && n <= 460 ? n : null;
    } catch {
      return null;
    }
  });
  const [resizingSide, setResizingSide] = useState<"left" | "right" | null>(null);
  const [selfPinned, setSelfPinned] = useState(false);
  const [groupPrefsById, setGroupPrefsById] = useState<Record<string, GroupPrefs>>({});
  const [optimisticPinned, setOptimisticPinned] = useState<Record<string, boolean>>({});
  const [chatMenu, setChatMenu] = useState<{
    key: string;
    kind: "self" | "group" | "dm";
    id: string;
    label: string;
    pinned: boolean;
    x: number;
    y: number;
  } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressRowClickRef = useRef(false);
  const bentoRef = useRef<HTMLDivElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const nonFriendReqSeqRef = useRef(0);
  const nonFriendInFlightRef = useRef(0);
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);
  const startSidebarResize = (side: "left" | "right", e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDesktopLayout || e.button !== 0 || window.innerWidth <= 1120) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const gridEl = bentoRef.current;
    if (!gridEl) return;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startLeft = leftSidebarW ?? Math.round(gridEl.querySelector<HTMLElement>(".dash-sidebar")?.getBoundingClientRect().width || 256);
    const startRight = rightSidebarW ?? Math.round(gridEl.querySelector<HTMLElement>(".dash-context-drawer")?.getBoundingClientRect().width || 296);
    const gridWidth = gridEl.getBoundingClientRect().width;
    const railW = Math.round(gridEl.querySelector<HTMLElement>(".dash-rail")?.getBoundingClientRect().width || 60);
    setResizingSide(side);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    let latest = side === "left" ? startLeft : startRight;
    let finished = false;
    const onMove = (ev: PointerEvent) => {
      if (side === "left") {
        const rightUsed = rightPanelOpen ? startRight : 0;
        const maxLeft = Math.max(188, Math.min(420, Math.floor(gridWidth - railW - rightUsed - 320)));
        latest = Math.max(188, Math.min(maxLeft, Math.round(startLeft + (ev.clientX - startX))));
        gridEl.style.setProperty("--nx-left-w", `${latest}px`);
      } else {
        const maxRight = Math.max(220, Math.min(460, Math.floor(gridWidth - railW - startLeft - 320)));
        latest = Math.max(220, Math.min(maxRight, Math.round(startRight - (ev.clientX - startX))));
        gridEl.style.setProperty("--nx-right-w", `${latest}px`);
      }
    };
    const cleanup = (persist: boolean) => {
      if (finished) return;
      finished = true;
      resizeCleanupRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      if (persist) {
        setResizingSide(null);
        try {
          handle.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        if (side === "left") {
          setLeftSidebarW(latest);
          try { localStorage.setItem(leftWidthKey, String(latest)); } catch { /* ignore */ }
        } else {
          setRightSidebarW(latest);
          try { localStorage.setItem(rightWidthKey, String(latest)); } catch { /* ignore */ }
        }
      }
    };
    const finish = () => cleanup(true);
    resizeCleanupRef.current = () => cleanup(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };
  const resetSidebarWidth = (side: "left" | "right") => {
    if (side === "left") {
      setLeftSidebarW(null);
      bentoRef.current?.style.removeProperty("--nx-left-w");
      try { localStorage.removeItem(leftWidthKey); } catch { /* ignore */ }
    } else {
      setRightSidebarW(null);
      bentoRef.current?.style.removeProperty("--nx-right-w");
      try { localStorage.removeItem(rightWidthKey); } catch { /* ignore */ }
    }
  };
  const [, setPresenceClockTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setPresenceClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    setGroupPreviewOverrides({});
  }, [profile.uid]);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const isDesktopTauri =
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !isAndroidClient();

  useEffect(() => {
    if (!isDesktopTauri) return;
    void invoke<boolean>("get_minimize_to_tray")
      .then((val) => {
        if (typeof val === "boolean") setMinimizeToTray(val);
      })
      .catch(() => undefined);
    void invoke<boolean>("get_launch_on_startup")
      .then((val) => {
        if (typeof val === "boolean") setLaunchOnStartup(val);
      })
      .catch(() => undefined);
  }, [isDesktopTauri]);

  const handleToggleLaunchOnStartup = (next: boolean) => {
    setLaunchOnStartup(next);
    if (!isDesktopTauri) return;
    void invoke<boolean>("set_launch_on_startup", { enabled: next })
      .then((actual) => {
        setLaunchOnStartup(Boolean(actual));
        emitUiHint(
          "Startup updated",
          actual ? "Nexus will launch when Windows starts." : "Removed Nexus from Windows startup."
        );
      })
      .catch((err) => {
        setLaunchOnStartup(!next);
        emitUiHint(
          "Startup setting failed",
          toUserErrorMessage(err, "Could not update startup entry."),
          "warning"
        );
      });
  };

  const handleSetCloseBehavior = (tray: boolean) => {
    const prev = minimizeToTray;
    setMinimizeToTray(tray);
    if (!isDesktopTauri) return;
    void invoke<boolean>("set_minimize_to_tray", { enabled: tray })
      .then(() => {
        emitUiHint(
          "Background updated",
          tray ? "Closing minimizes Nexus to the system tray." : "Closing exits Nexus completely."
        );
      })
      .catch((err) => {
        setMinimizeToTray(prev);
        emitUiHint(
          "Update failed",
          toUserErrorMessage(err, "Could not update close behavior."),
          "warning"
        );
      });
  };
  const [appVersion, setAppVersion] = useState<string>(APP_VERSION_FALLBACK);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateCheckResult | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [copiedHandle, setCopiedHandle] = useState(false);
  const [myAvatarUrl, setMyAvatarUrl] = useState<string | null>(null);
  const [selfNickname, setSelfNickname] = useState<string | null>(null);
  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const handleCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (handleCopyTimerRef.current !== null) {
        window.clearTimeout(handleCopyTimerRef.current);
      }
    };
  }, []);

  const handleCopyProfileLink = useCallback(() => {
    const handle = `@${profile.username}`;
    void navigator.clipboard?.writeText(handle).then(() => {
      setCopiedHandle(true);
      if (handleCopyTimerRef.current !== null) {
        window.clearTimeout(handleCopyTimerRef.current);
      }
      handleCopyTimerRef.current = window.setTimeout(() => setCopiedHandle(false), 1800);
      emitUiHint("Copied", `${handle} copied to clipboard.`, "info");
    }).catch(() => undefined);
  }, [profile.username]);

  const savedSpacePrefKey = `nexus_saved_space_open_${profile.uid}`;
  const skipDeletePrefKey = `nexus_skip_delete_msg_confirm_${profile.uid}`;

  const isMobileViewport = () =>
    typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;

  const [savedSpaceOpen, setSavedSpaceOpen] = useState(() =>
    isMobileViewport() ? false : readBoolPref(savedSpacePrefKey, true)
  );
  const [dmInfoOpen, setDmInfoOpen] = useState(() =>
    isMobileViewport() ? false : true
  );
  const [groupInfoOpen, setGroupInfoOpen] = useState(() =>
    isMobileViewport() ? false : true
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
  const [optimisticSelfMsgs, setOptimisticSelfMsgs] = useState<SelfMessage[]>([]);
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [recoveryModalOpen, setRecoveryModalOpen] = useState(false);
  const [freshRecoveryKey, setFreshRecoveryKey] = useState<{
    recoveryKey: string;
    keyId: string;
  } | null>(null);

  // Friend DMs & E2EE Group DMs state
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationsLoaded, setConversationsLoaded] = useState(false);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [newGroupModalOpen, setNewGroupModalOpen] = useState(false);
  const anyModalOpen = Boolean(
    vaultStatus !== "unlocked" ||
      settingsOpen ||
      chatMenu !== null ||
      deleteModalOpen ||
      accountSettingsTab ||
      devicesModalOpen ||
      qrScannerOpen ||
      helpModalOpen ||
      blockedModalOpen ||
      forwardText !== null ||
      updateModalOpen ||
      recoveryModalOpen ||
      avatarModalOpen ||
      newGroupModalOpen
  );
  const anyModalOpenRef = useRef(anyModalOpen);
  anyModalOpenRef.current = anyModalOpen;

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        if (anyModalOpenRef.current) return;
        e.preventDefault();
        setQuickSwitchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onGlobalKey);
    return () => window.removeEventListener("keydown", onGlobalKey);
  }, []);
  const [activeDmMessages, setActiveDmMessages] = useState<DmMessage[]>([]);
  const [activeGroupMessages, setActiveGroupMessages] = useState<GroupMessage[]>([]);
  const [activeDmFingerprint, setActiveDmFingerprint] = useState<string | null>(null);
  const [activeDmPeerHasKey, setActiveDmPeerHasKey] = useState<boolean>(true);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const addFriendInputRef = useRef<HTMLInputElement | null>(null);
  const messagesRef = useRef<SelfMessage[]>([]);

  const mergedSelfMessages = useMemo(() => {
    const map = new Map<string, SelfMessage>();
    for (const m of selfMessages) map.set(m.id, m);
    for (const o of optimisticSelfMsgs) {
      if (!map.has(o.id)) map.set(o.id, o);
    }
    return Array.from(map.values()).sort((a, b) => {
      const aMs = a.createdAtMs ?? (a.createdAt ? new Date(a.createdAt).getTime() : 0);
      const bMs = b.createdAtMs ?? (b.createdAt ? new Date(b.createdAt).getTime() : 0);
      return aMs - bMs;
    });
  }, [selfMessages, optimisticSelfMsgs]);

  messagesRef.current = mergedSelfMessages;

  const baseDisplayName = profile.username || profile.email.split("@")[0] || "User";
  const displayName = selfNickname?.trim() || baseDisplayName;
  const initial = displayName.charAt(0).toUpperCase();
  const avatarColor = useMemo(
    () => getAvatarColor(profile.uid || displayName),
    [profile.uid, displayName]
  );

  // Sync notification prefs & native permission event
  useEffect(() => {
    const unsub = subscribeNotificationPreferences((next) => setNotifPrefs(next));
    const onPerm = (e: Event) => {
      const granted = (e as CustomEvent<{ granted?: boolean }>).detail?.granted;
      if (typeof granted === "boolean") setNotifPermissionGranted(granted);
      else setNotifPermissionGranted(hasNotificationPermission());
    };
    window.addEventListener("nexus-notification-permission", onPerm);
    return () => {
      unsub();
      window.removeEventListener("nexus-notification-permission", onPerm);
    };
  }, []);

  // Presence heartbeat & Android FCM closed-app push registration
  useEffect(() => {
    if (!authVerified) return;
    const stopPresence = startPresenceHeartbeat(profile.uid);
    const stopPush = startPushTokenRegistration(profile.uid);
    return () => {
      stopPresence();
      stopPush();
    };
  }, [profile.uid, authVerified]);

  useEffect(() => {
    setSavedSpaceOpen(isMobileViewport() ? false : readBoolPref(savedSpacePrefKey, true));
  }, [savedSpacePrefKey]);

  useEffect(() => {
    setSkipDeleteConfirm(readBoolPref(skipDeletePrefKey, false));
  }, [skipDeletePrefKey]);

  // Inspect vault state (auto-unlocks silently on trusted devices!)
  useEffect(() => {
    if (!authVerified) {
      setVaultStatus("checking");
      return;
    }
    let active = true;
    setVaultStatus("checking");
    setVaultError(null);
    setVaultKey(null);
    setVaultMeta(null);

    void inspectSyncVault(profile.uid)
      .then((result) => {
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
          void migrateLegacyLocalMessages(profile.uid, result.key);
        } else {
          setVaultError(result.message);
          setVaultStatus("error");
        }
      })
      .catch((err) => {
        if (!active) return;
        setVaultError(toUserErrorMessage(err, "Could not inspect encrypted vault."));
        setVaultStatus("error");
      });

    return () => {
      active = false;
    };
  }, [profile.uid, vaultAttempt, authVerified]);

  // Publish E2EE identity public key separately so profile/username updates never reset the vault
  // Register device session heartbeat & auto-logout if revoked from another device
  useEffect(() => {
    if (!authVerified || !profile.uid) return;
    return startDeviceSessionHeartbeat(() => {
      emitUiHint("Session revoked", "This device was disconnected from another device.", "warning");
      return onLogout();
    });
  }, [authVerified, profile.uid, onLogout]);

  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) return;
    let active = true;
    void (async () => {
      try {
        const { publicJwk } = await ensureVaultIdentityKeyPair(profile.uid, vaultKey);
        if (!active) return;
        if (profile.username && profile.usernameLower) {
          await publishIdentityPublicKey(
            profile.uid,
            profile.username,
            profile.usernameLower,
            publicJwk
          );
        }
      } catch (err) {
        if (import.meta.env.DEV) {
          console.warn("[NexusDM] Could not publish identity key:", err);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [authVerified, profile.uid, profile.username, profile.usernameLower, vaultKey, vaultStatus]);

  // Clear active DM/group snapshot metadata when switching conversations, groups, or Back/Forward
  useEffect(() => {
    setActiveDmMessages([]);
    setActiveGroupMessages([]);
    setActiveDmFingerprint(null);
    setActiveDmPeerHasKey(true);
  }, [activeView, activeConversationId, activeGroupId]);

  // Real-time Firestore listener for encrypted self-messages once vault key is unlocked
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) return;
    const unsubscribe = subscribeSelfMessages(
      profile.uid,
      vaultKey,
      (msgs, failures) => {
        setSelfMessages(msgs);
        setDecryptFailures(failures);
        const confirmedIds = new Set(msgs.map((m) => m.id));
        setOptimisticSelfMsgs((prev) =>
          prev.filter((o) => o.deliveryStatus === "error" || !confirmedIds.has(o.id))
        );
      },
      (errMsg) => {
        setVaultError(errMsg);
      }
    );
    return () => unsubscribe();
  }, [authVerified, profile.uid, vaultStatus, vaultKey]);

  // Real-time Friend DMs & Message Requests subscription
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) {
      setConversations([]);
      setConversationsLoaded(false);
      return;
    }
    const unsub = subscribeConversations(
      profile.uid,
      vaultKey,
      (convs) => {
        setConversations(convs);
        setConversationsLoaded(true);
      },
      (errMsg) => {
        emitUiHint("Connection issue", errMsg, "warning");
      },
      (nick) => {
        setSelfNickname(nick);
      }
    );
    const unsubAvatar = subscribeMyPublicAvatar(profile.uid, setMyAvatarUrl);
    const unsubPrivacy = subscribeMyPublicPrivacy(profile.uid, (allowed) => {
      if (nonFriendInFlightRef.current > 0) return;
      if (getPrivacyPrefs().allowNonFriendMessages !== allowed) {
        updatePrivacyPrefs({ allowNonFriendMessages: allowed });
      }
    });
    return () => {
      unsub();
      unsubAvatar();
      unsubPrivacy();
    };
  }, [authVerified, profile.uid, vaultStatus, vaultKey]);

  const navigate = useCallback((entry: NavEntry) => {
    const current = currentNavRef.current;
    const same =
      current.view === entry.view &&
      current.tab === entry.tab &&
      (current.view !== "dm" ||
        entry.view !== "dm" ||
        current.conversationId === entry.conversationId) &&
      (current.view !== "group" ||
        entry.view !== "group" ||
        current.groupId === entry.groupId);

    setMobileSidebarOpen(false);
    setSettingsOpen(false);
    setNotifPrefsOpen(false);
    setPrivacyPrefsOpen(false);
    setBgPrefsOpen(false);
    if (same) return;

    setNavState((prev) => {
      const prevCurrent = prev.history[prev.index] ?? { view: "friends", tab: "online" };
      const prevSame =
        prevCurrent.view === entry.view &&
        prevCurrent.tab === entry.tab &&
        (prevCurrent.view !== "dm" ||
          entry.view !== "dm" ||
          prevCurrent.conversationId === entry.conversationId) &&
        (prevCurrent.view !== "group" ||
          entry.view !== "group" ||
          prevCurrent.groupId === entry.groupId);
      if (prevSame) return prev;
      const trimmed = prev.history.slice(0, prev.index + 1);
      trimmed.push(entry);
      return { history: trimmed, index: trimmed.length - 1 };
    });

    if (entry.view === "friends" && entry.tab === "add") {
      setAddFriendNotice(null);
      window.setTimeout(() => addFriendInputRef.current?.focus(), 60);
    }
    if (entry.view === "dm" && isMobileViewport()) {
      setDmInfoOpen(false);
    }
  }, []);

  // Notification tap deep-link (both live onNewIntent event & cold-start pending id)
  useEffect(() => {
    const handleOpenConv = (convId: string) => {
      if (!convId) return;
      const tab = currentNavRef.current.tab;
      if (convId === "app:update") {
        setUpdateModalOpen(true);
        return;
      }
      if (convId === "me") {
        navigate({ view: "me", tab });
      } else if (convId === "friends:requests") {
        navigate({ view: "friends", tab: "requests" });
      } else if (convId === "friends:pending") {
        navigate({ view: "friends", tab: "pending" });
      } else if (convId === "friends:all") {
        navigate({ view: "friends", tab: "all" });
      } else if (convId.startsWith("group:")) {
        const gid = convId.slice("group:".length).trim();
        if (gid) navigate({ view: "group", tab, groupId: gid });
      } else if (convId.startsWith("grp_")) {
        navigate({ view: "group", tab, groupId: convId });
      } else {
        navigate({ view: "dm", tab, conversationId: convId });
      }
    };

    const initialConv = consumeAndroidPendingConversation();
    if (initialConv) {
      handleOpenConv(initialConv);
    }

    const listener = (e: Event) => {
      const convId = (e as CustomEvent<{ conversationId?: string }>).detail?.conversationId;
      if (convId) handleOpenConv(convId);
    };

    window.addEventListener("nexus-open-conversation", listener);

    let unlistenNative: (() => void) | null = null;
    let cancelled = false;
    if ("__TAURI_INTERNALS__" in window) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<string>("nexus-open-conversation-native", (event) => {
            if (typeof event.payload === "string" && event.payload) {
              handleOpenConv(event.payload);
            }
          })
        )
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlistenNative = fn;
          }
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
      window.removeEventListener("nexus-open-conversation", listener);
      unlistenNative?.();
    };
  }, [navigate]);

  useEffect(() => {
    const onAndroidBack = (e: Event) => {
      if (loggingOut) {
        e.preventDefault();
        return;
      }
      if (chatMenu) {
        setChatMenu(null);
        e.preventDefault();
        return;
      }
      if (qrScannerOpen) {
        setQrScannerOpen(false);
        e.preventDefault();
        return;
      }
      if (devicesModalOpen) {
        setDevicesModalOpen(false);
        e.preventDefault();
        return;
      }
      if (avatarModalOpen) {
        setAvatarModalOpen(false);
        e.preventDefault();
        return;
      }
      if (accountSettingsTab) {
        setAccountSettingsTab(null);
        e.preventDefault();
        return;
      }
      if (deleteModalOpen) {
        setDeleteModalOpen(false);
        e.preventDefault();
        return;
      }
      if (recoveryModalOpen) {
        setRecoveryModalOpen(false);
        e.preventDefault();
        return;
      }
      if (newGroupModalOpen) {
        setNewGroupModalOpen(false);
        e.preventDefault();
        return;
      }
      if (blockedModalOpen) {
        setBlockedModalOpen(false);
        e.preventDefault();
        return;
      }
      if (quickSwitchOpen) {
        setQuickSwitchOpen(false);
        e.preventDefault();
        return;
      }
      if (forwardText !== null) {
        setForwardText(null);
        e.preventDefault();
        return;
      }
      if (updateModalOpen) {
        setUpdateModalOpen(false);
        e.preventDefault();
        return;
      }
      if (helpModalOpen) {
        setHelpModalOpen(false);
        e.preventDefault();
        return;
      }
      if (notifPrefsOpen) {
        setNotifPrefsOpen(false);
        e.preventDefault();
        return;
      }
      if (bgPrefsOpen) {
        setBgPrefsOpen(false);
        e.preventDefault();
        return;
      }
      if (privacyPrefsOpen) {
        setPrivacyPrefsOpen(false);
        e.preventDefault();
        return;
      }
      if (settingsOpen) {
        setSettingsOpen(false);
        e.preventDefault();
        return;
      }
      if (mobileSidebarOpen) {
        setMobileSidebarOpen(false);
        e.preventDefault();
        return;
      }
      if (dmInfoOpen) {
        setDmInfoOpen(false);
        e.preventDefault();
        return;
      }
      if (groupInfoOpen) {
        setGroupInfoOpen(false);
        e.preventDefault();
        return;
      }
      if (historyIndex > 0) {
        setNavState((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev));
        e.preventDefault();
      } else if (activeView !== "friends") {
        navigate({ view: "friends", tab: friendsTab });
        e.preventDefault();
      }
    };
    window.addEventListener("nexus-android-back", onAndroidBack);
    return () => {
      window.removeEventListener("nexus-android-back", onAndroidBack);
    };
  }, [
    accountSettingsTab,
    activeView,
    avatarModalOpen,
    bgPrefsOpen,
    blockedModalOpen,
    chatMenu,
    deleteModalOpen,
    devicesModalOpen,
    dmInfoOpen,
    forwardText,
    friendsTab,
    groupInfoOpen,
    helpModalOpen,
    historyIndex,
    loggingOut,
    mobileSidebarOpen,
    navigate,
    newGroupModalOpen,
    notifPrefsOpen,
    privacyPrefsOpen,
    qrScannerOpen,
    quickSwitchOpen,
    recoveryModalOpen,
    settingsOpen,
    updateModalOpen,
  ]);

  useEffect(() => {
    let cancelled = false;
    void getCurrentAppVersion().then((v) => {
      if (!cancelled) setAppVersion(v);
    });
    // Non-intrusive periodic background update watcher (also notifies when minimized to tray).
    return startBackgroundUpdateWatcher((res) => {
      if (!cancelled) setAvailableUpdate(res);
    });
  }, []);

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
      await migrateLegacyLocalMessages(profile.uid, key);
    },
    [profile.uid]
  );

  const handleUnlockVault = useCallback(
    async (passphrase: string) => {
      if (!vaultMeta) {
        throw new Error("Encryption vault is still loading. Please try again.");
      }
      const key = await unlockExistingSyncVault(profile.uid, passphrase, vaultMeta, vaultKeyWrap);
      setVaultKey(key);
      setVaultStatus("unlocked");
      setVaultError(null);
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
    clearDmRuntimeCaches(profile.uid);
    clearGroupRuntimeCaches();
    setSelfMessages([]);
    setOptimisticSelfMsgs([]);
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
        throw new Error("Encryption vault is still loading. Please try again.");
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
    const handleClickOutside = (e: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
        setNotifPrefsOpen(false);
        setPrivacyPrefsOpen(false);
        setBgPrefsOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSettingsOpen(false);
        setNotifPrefsOpen(false);
        setPrivacyPrefsOpen(false);
        setBgPrefsOpen(false);
      }
    };
    window.addEventListener("pointerdown", handleClickOutside);
    window.addEventListener("keydown", handleEsc, true);
    return () => {
      window.removeEventListener("pointerdown", handleClickOutside);
      window.removeEventListener("keydown", handleEsc, true);
    };
  }, [settingsOpen]);

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < navHistory.length - 1;

  // Derived friend & DM lists
  const visibleConversations = useMemo(() => {
    return conversations
      .filter((c) => !c.hidden && c.status !== "declined" && c.status !== "blocked")
      .slice()
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      });
  }, [conversations]);

  const acceptedFriends = useMemo(
    () => visibleConversations.filter((c) => c.status === "accepted"),
    [visibleConversations]
  );

  const onlineFriends = useMemo(
    () => (privacyPrefs.shareLastSeen ? acceptedFriends.filter((c) => c.peerOnline) : []),
    [acceptedFriends, privacyPrefs.shareLastSeen]
  );

  const outgoingPending = useMemo(
    () => visibleConversations.filter((c) => c.status === "pending" && c.initiatorUid === profile.uid),
    [visibleConversations, profile.uid]
  );

  const incomingRequests = useMemo(
    () => visibleConversations.filter((c) => c.status === "pending" && c.recipientUid === profile.uid),
    [visibleConversations, profile.uid]
  );

  // Live E2EE group DM list subscription (+ watermarked group notifications)
  const groupNotifWatermarksRef = useRef<{ init: boolean; byGroup: Record<string, string> }>({
    init: false,
    byGroup: {},
  });
  const groupPrefsRef = useRef<Record<string, GroupPrefs>>({});
  groupPrefsRef.current = groupPrefsById;
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) {
      setGroups([]);
      setGroupsLoaded(false);
      setGroupPrefsById({});
      setSelfPinned(false);
      groupNotifWatermarksRef.current = { init: false, byGroup: {} };
      return;
    }
    const unsubGroups = subscribeGroups(profile.uid, vaultKey, (next) => {
      setGroups(next);
      setGroupsLoaded(true);
      drainAndroidDeliveredGroupNotifs(profile.uid);
      const wm = groupNotifWatermarksRef.current;
      if (!wm.init) {
        wm.init = true;
        for (const g of next) {
          if (g.lastMessageId) wm.byGroup[g.id] = g.lastMessageId;
        }
        return;
      }
      for (const g of next) {
        const msgId = g.lastMessageId;
        if (!msgId || wm.byGroup[g.id] === msgId) continue;
        wm.byGroup[g.id] = msgId;
        if (!g.lastMessageSenderUid || g.lastMessageSenderUid === profile.uid) continue;
        const sentMs = g.lastMessageAt > 0 ? g.lastMessageAt : Date.now();
        if (isGroupNotifAlreadyDelivered(profile.uid, g.id, msgId, sentMs)) continue;
        const p = groupPrefsRef.current[g.id];
        const mutedNow = Boolean(p?.muted && (!p.mutedUntilMs || Date.now() < p.mutedUntilMs));
        const senderProf = g.memberProfiles[g.lastMessageSenderUid];
        notifyIncomingGroupMessage({
          groupId: g.id,
          groupName: g.name,
          senderUid: g.lastMessageSenderUid,
          senderUsername: senderProf?.username || "member",
          senderAvatarUrl: senderProf?.avatarDataUrl ?? null,
          currentUid: profile.uid,
          previewText: g.lastMessagePreviewText || "New encrypted message",
          sentAtMs: sentMs,
          isInitialSnapshot: false,
          isGroupMutedRemote: mutedNow,
          messageId: msgId,
        });
      }
    });
    const unsubGroupPrefs = subscribeAllGroupPrefs(profile.uid, setGroupPrefsById);
    const unsubSelfPrefs = subscribeSelfDmPrefs(profile.uid, (p) => setSelfPinned(p.pinned));
    return () => {
      unsubGroups();
      unsubGroupPrefs();
      unsubSelfPrefs();
    };
  }, [authVerified, profile.uid, vaultStatus, vaultKey]);

  useEffect(() => {
    if (!chatMenu) return;
    const closeMenu = () => {
      suppressRowClickRef.current = false;
      setChatMenu(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    window.addEventListener("resize", closeMenu);
    return () => {
      window.removeEventListener("keydown", onEsc, true);
      window.removeEventListener("resize", closeMenu);
    };
  }, [chatMenu]);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);
  useEffect(() => () => clearLongPress(), [clearLongPress]);

  const handleToggleChatPin = useCallback(
    async (kind: "self" | "group" | "dm", id: string, label: string, nextPinned: boolean) => {
      const key = kind === "self" ? "self" : `${kind}:${id}`;
      setChatMenu(null);
      setOptimisticPinned((prev) => ({ ...prev, [key]: nextPinned }));
      try {
        if (kind === "self") {
          await setConversationPinned(profile.uid, "self", nextPinned);
        } else if (kind === "group") {
          await setGroupPinned(profile.uid, id, nextPinned);
        } else {
          await setConversationPinned(profile.uid, id, nextPinned);
        }
        emitUiHint(nextPinned ? "Chat pinned" : "Chat unpinned", label);
      } catch (err) {
        setOptimisticPinned((prev) => {
          const copy = { ...prev };
          delete copy[key];
          return copy;
        });
        emitUiHint(
          "Could not update pin",
          toUserErrorMessage(err, "Please try again."),
          "warning"
        );
      }
    },
    [profile.uid]
  );

  // Clear optimistic override once Firestore reflects the target pin state
  useEffect(() => {
    setOptimisticPinned((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const key of keys) {
        const wanted = prev[key];
        let serverVal: boolean | undefined;
        if (key === "self") {
          serverVal = selfPinned;
        } else if (key.startsWith("group:")) {
          const gid = key.slice(6);
          serverVal = Boolean(groupPrefsById[gid]?.pinned);
        } else if (key.startsWith("dm:")) {
          const cid = key.slice(3);
          const found = conversations.find((c) => c.id === cid);
          serverVal = found ? Boolean(found.pinned) : wanted;
        }
        if (serverVal === wanted) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [selfPinned, groupPrefsById, conversations]);

  const openChatMenu = useCallback(
    (
      kind: "self" | "group" | "dm",
      id: string,
      label: string,
      pinned: boolean,
      rawX: number,
      rawY: number
    ) => {
      const menuW = 192;
      const menuH = 68;
      const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, rawX));
      const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, rawY));
      setChatMenu({
        key: kind === "self" ? "self" : `${kind}:${id}`,
        kind,
        id,
        label,
        pinned,
        x,
        y,
      });
    },
    []
  );

  const makeRowLongPress = useCallback(
    (kind: "self" | "group" | "dm", id: string, label: string, pinned: boolean) => ({
      onTouchStart: (e: React.TouchEvent) => {
        if (e.touches.length !== 1) return;
        const touch = e.touches[0];
        clearLongPress();
        longPressStartRef.current = { x: touch.clientX, y: touch.clientY };
        longPressTimerRef.current = window.setTimeout(() => {
          suppressRowClickRef.current = true;
          longPressTimerRef.current = null;
          openChatMenu(kind, id, label, pinned, touch.clientX, touch.clientY);
        }, 420);
      },
      onTouchMove: (e: React.TouchEvent) => {
        const start = longPressStartRef.current;
        if (!start || e.touches.length !== 1) return;
        const t = e.touches[0];
        if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > 8) {
          clearLongPress();
        }
      },
      onTouchEnd: clearLongPress,
    }),
    [clearLongPress, openChatMenu]
  );

  const consumeSuppressedClick = useCallback((action: () => void) => {
    if (suppressRowClickRef.current) {
      suppressRowClickRef.current = false;
      return;
    }
    action();
  }, []);

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find((g) => g.id === activeGroupId) ?? null : null),
    [groups, activeGroupId]
  );

  const activeConversation = useMemo(
    () => (activeConversationId ? conversations.find((c) => c.id === activeConversationId) ?? null : null),
    [activeConversationId, conversations]
  );

  const cleanConvoQuery = convoQuery.trim().replace(/^@/, "").toLowerCase();

  const showSelfDmRow = useMemo(() => {
    if (!cleanConvoQuery) return true;
    return (
      displayName.toLowerCase().includes(cleanConvoQuery) ||
      "me".includes(cleanConvoQuery) ||
      "saved".includes(cleanConvoQuery) ||
      "notes".includes(cleanConvoQuery)
    );
  }, [cleanConvoQuery, displayName]);

  const filteredSidebarConvos = useMemo(() => {
    if (!cleanConvoQuery) return visibleConversations;
    return visibleConversations.filter((c) => {
      const uname = c.peerProfile?.usernameLower || "";
      const nick = (c.nickname || "").toLowerCase();
      const preview = (c.lastMessagePreviewText || "").toLowerCase();
      return (
        uname.includes(cleanConvoQuery) ||
        nick.includes(cleanConvoQuery) ||
        preview.includes(cleanConvoQuery)
      );
    });
  }, [visibleConversations, cleanConvoQuery]);

  const filteredSidebarGroups = useMemo(() => {
    if (!cleanConvoQuery) return groups;
    return groups.filter((g) => {
      const name = g.name.toLowerCase();
      const preview = (g.lastMessagePreviewText || "").toLowerCase();
      return name.includes(cleanConvoQuery) || preview.includes(cleanConvoQuery);
    });
  }, [groups, cleanConvoQuery]);

  const canOfferDirectLookup =
    USERNAME_PATTERN.test(cleanConvoQuery) &&
    cleanConvoQuery !== profile.usernameLower &&
    !visibleConversations.some((c) => c.peerProfile?.usernameLower === cleanConvoQuery);

  const filterFriendsList = useCallback(
    (list: ConversationSummary[]) => {
      const q = friendsSearch.trim().replace(/^@/, "").toLowerCase();
      if (!q) return list;
      return list.filter(
        (c) =>
          (c.peerProfile?.usernameLower || "").includes(q) ||
          (c.nickname || "").toLowerCase().includes(q)
      );
    },
    [friendsSearch]
  );

  // Self-DM handlers with optimistic instant send & 15m edit rule
  const handleSendSelfMessage = useCallback(
    async (
      text: string,
      files: File[],
      replyTo: ReplyRef | undefined,
      onProgress: (label: string, pct: number) => void,
      fileExtras?: Array<{ spoiler?: boolean; alt?: string }>
    ) => {
      if (!vaultKey) {
        throw new Error("Encrypted vault is locked.");
      }

      const nowDate = new Date();
      const nowMs = nowDate.getTime();
      const msgId = `${nowMs}-${crypto.randomUUID().slice(0, 8)}`;
      const timestamp = nowDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

      if (files.length === 0) {
        const optimistic: SelfMessage = {
          id: msgId,
          text,
          timestamp,
          createdAt: nowDate.toISOString(),
          createdAtMs: nowMs,
          deliveryStatus: "sending",
          ...(replyTo ? { replyTo } : {}),
        };
        setOptimisticSelfMsgs((prev) => [...prev, optimistic]);
        try {
          await upsertEncryptedSelfMessage(profile.uid, vaultKey, optimistic, true);
          await removeOutboxMessage(profile.uid, msgId);
        } catch (err) {
          setOptimisticSelfMsgs((prev) =>
            prev.map((m) => (m.id === msgId ? { ...m, deliveryStatus: "error" } : m))
          );
          await enqueueOutboxMessage(profile.uid, vaultKey, {
            id: msgId,
            kind: "self",
            threadId: "self",
            text,
            replyTo,
            createdAtMs: nowMs,
            timestamp,
          });
          throw err;
        }
        return;
      }

      const attachments: AttachmentMeta[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const prefix =
          files.length > 1
            ? `Encrypting & uploading ${file.name} (${i + 1}/${files.length})`
            : `Encrypting & uploading ${file.name}`;
        onProgress(prefix, Math.round((i / files.length) * 100));
        const uploaded = await uploadEncryptedMedia(
          profile.uid,
          vaultKey,
          file,
          (chunkPct) => {
            const overall = Math.round(((i + chunkPct / 100) / files.length) * 100);
            onProgress(prefix, overall);
          },
          fileExtras?.[i]
        );
        attachments.push(uploaded);
      }

      const msg: SelfMessage = {
        id: msgId,
        text,
        timestamp,
        createdAt: nowDate.toISOString(),
        createdAtMs: nowMs,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      await upsertEncryptedSelfMessage(profile.uid, vaultKey, msg, true);
    },
    [profile.uid, vaultKey]
  );

  const handleRetrySelfMessage = useCallback(
    async (msg: SelfMessage) => {
      if (!vaultKey) return;
      setOptimisticSelfMsgs((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, deliveryStatus: "sending" } : m))
      );
      try {
        await upsertEncryptedSelfMessage(profile.uid, vaultKey, msg, true);
        await removeOutboxMessage(profile.uid, msg.id);
      } catch (err) {
        setOptimisticSelfMsgs((prev) =>
          prev.map((m) => (m.id === msg.id ? { ...m, deliveryStatus: "error" } : m))
        );
        emitUiHint("Retry failed", toUserErrorMessage(err, "Could not send message."), "warning");
      }
    },
    [profile.uid, vaultKey]
  );

  // Hydrate persistent encrypted offline outbox for Self Space & auto-retry on reconnect.
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) return;
    let alive = true;
    const replaySelfOutbox = async () => {
      const saved = await listOutboxMessages(profile.uid, vaultKey, {
        kind: "self",
        threadId: "self",
      });
      if (!alive || saved.length === 0) return;
      setOptimisticSelfMsgs((prev) => {
        const known = new Set(prev.map((m) => m.id));
        const added: SelfMessage[] = saved
          .filter((s) => !known.has(s.id))
          .map((s) => ({
            id: s.id,
            text: s.text,
            timestamp: s.timestamp,
            createdAt: new Date(s.createdAtMs).toISOString(),
            createdAtMs: s.createdAtMs,
            replyTo: s.replyTo,
            deliveryStatus: "error",
          }));
        return added.length > 0 ? [...prev, ...added] : prev;
      });
      if (navigator.onLine) {
        const nowMs = Date.now();
        for (const s of saved) {
          if (s.nextRetryAtMs && s.nextRetryAtMs > nowMs) continue;
          const msg: SelfMessage = {
            id: s.id,
            text: s.text,
            timestamp: s.timestamp,
            createdAt: new Date(s.createdAtMs).toISOString(),
            createdAtMs: s.createdAtMs,
            replyTo: s.replyTo,
            deliveryStatus: "sending",
          };
          try {
            await upsertEncryptedSelfMessage(profile.uid, vaultKey, msg, true);
            await removeOutboxMessage(profile.uid, s.id);
            if (alive) {
              setOptimisticSelfMsgs((prev) =>
                prev.map((m) => (m.id === s.id ? { ...m, deliveryStatus: "sending" } : m))
              );
            }
          } catch (err) {
            if (isPermanentOutboxError(err)) {
              await removeOutboxMessage(profile.uid, s.id).catch(() => undefined);
              if (alive) {
                setOptimisticSelfMsgs((prev) => prev.filter((m) => m.id !== s.id));
              }
            } else {
              await bumpOutboxRetry(profile.uid, vaultKey, s).catch(() => undefined);
            }
          }
        }
      }
    };
    void replaySelfOutbox();
    const onOnline = () => {
      void replaySelfOutbox();
    };
    window.addEventListener("online", onOnline);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
    };
  }, [authVerified, vaultStatus, vaultKey, profile.uid]);

  // Global background outbox drainer: flushes queued DM messages immediately
  // even when the user isn't currently inside that DM tab when a friend accepts!
  const bgFlushingRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) return;
    let alive = true;
    const flushAcceptedDms = async () => {
      if (!navigator.onLine) return;
      const nowMs = Date.now();
      const dmItems = await listOutboxMessages(profile.uid, vaultKey, { kind: "dm" });
      if (!alive || dmItems.length === 0) return;
      for (const item of dmItems) {
        if (bgFlushingRef.current.has(item.id)) continue;
        if (item.nextRetryAtMs && item.nextRetryAtMs > nowMs) continue;
        if (activeView === "dm" && activeConversationId === item.threadId) continue;
        const conv = conversations.find((c) => c.id === item.threadId);
        if (!conv || !conv.peerHasKey) continue;
        if (conv.status === "blocked" || conv.status === "declined" || conv.peerProfile?.deleted === true) {
          await removeOutboxMessage(profile.uid, item.id).catch(() => undefined);
          continue;
        }
        const allowed =
          conv.status === "accepted" ||
          (conv.status === "pending" && Boolean(conv.peerProfile?.allowNonFriendMessages));
        if (!allowed) continue;
        bgFlushingRef.current.add(item.id);
        try {
          await sendDmMessage(profile.uid, vaultKey, conv.peerUid, item.text, {
            replyTo: item.replyTo,
            clientMessageId: item.id,
            isRetry: true,
            createdAtMs: item.createdAtMs,
            timestamp: item.timestamp,
            peerPubKey: conv.peerProfile?.identityPubKey ?? undefined,
            conversationKnownOpen: true,
          });
          await removeOutboxMessage(profile.uid, item.id);
        } catch (err) {
          if (isPermanentOutboxError(err)) {
            await removeOutboxMessage(profile.uid, item.id).catch(() => undefined);
          } else if (!isOutboxKeyChangedError(err)) {
            await bumpOutboxRetry(profile.uid, vaultKey, item).catch(() => undefined);
          }
        } finally {
          bgFlushingRef.current.delete(item.id);
        }
      }
    };
    void flushAcceptedDms();
    const onOnline = () => {
      void flushAcceptedDms();
    };
    window.addEventListener("online", onOnline);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
    };
  }, [authVerified, vaultStatus, vaultKey, profile.uid, conversations, activeView, activeConversationId]);

  // Global background outbox drainer for Group DMs so queued offline group messages
  // flush automatically even when the user switches to another chat or Friends tab.
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey || !groupsLoaded) return;
    let alive = true;
    const flushGroups = async () => {
      if (!navigator.onLine) return;
      const nowMs = Date.now();
      const groupItems = await listOutboxMessages(profile.uid, vaultKey, { kind: "group" });
      if (!alive || groupItems.length === 0) return;
      for (const item of groupItems) {
        if (bgFlushingRef.current.has(item.id)) continue;
        if (item.nextRetryAtMs && item.nextRetryAtMs > nowMs) continue;
        if (activeView === "group" && activeGroupId === item.threadId) continue;
        const grp = groups.find((g) => g.id === item.threadId);
        if (!grp || !grp.myWrappedKey) continue;
        bgFlushingRef.current.add(item.id);
        try {
          await sendGroupMessage(
            profile.uid,
            vaultKey,
            grp,
            item.text,
            item.replyTo,
            undefined,
            undefined,
            {
              clientMessageId: item.id,
              isRetry: true,
              createdAtMs: item.createdAtMs,
              timestamp: item.timestamp,
            }
          );
          await removeOutboxMessage(profile.uid, item.id);
        } catch (err) {
          if (isPermanentOutboxError(err)) {
            await removeOutboxMessage(profile.uid, item.id).catch(() => undefined);
          } else if (!isOutboxKeyChangedError(err)) {
            await bumpOutboxRetry(profile.uid, vaultKey, item).catch(() => undefined);
          }
        } finally {
          bgFlushingRef.current.delete(item.id);
        }
      }
    };
    void flushGroups();
    const onOnline = () => {
      void flushGroups();
    };
    window.addEventListener("online", onOnline);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
    };
  }, [authVerified, vaultStatus, vaultKey, profile.uid, groups, groupsLoaded, activeView, activeGroupId]);

  const handleEditSelfMessage = useCallback(
    async (id: string, text: string) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      if (target.deliveryStatus === "sending" || target.deliveryStatus === "error") {
        const msg = "Wait until this message finishes syncing before editing.";
        emitUiHint("Message not synced yet", msg, "warning");
        throw new Error(msg);
      }
      await editSelfMessage(profile.uid, vaultKey, target, text);
    },
    [profile.uid, vaultKey]
  );

  const handleSaveNote = useCallback(
    async (id: string, note: string | undefined) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      if (target.deliveryStatus === "sending" || target.deliveryStatus === "error") {
        emitUiHint("Message not synced yet", "Wait until this message finishes syncing before updating its note.", "warning");
        return;
      }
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
      if (msg.deliveryStatus === "sending") {
        emitUiHint("Message not synced yet", "Wait until this message finishes syncing before deleting.", "warning");
        return;
      }
      setOptimisticSelfMsgs((prev) => prev.filter((m) => m.id !== msg.id));
      await removeOutboxMessage(profile.uid, msg.id).catch(() => undefined);
      await deleteEncryptedSelfMessage(profile.uid, msg);
    },
    [profile.uid]
  );

  const handleTogglePin = useCallback(
    async (id: string) => {
      if (!vaultKey) return;
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target) return;
      if (target.deliveryStatus === "sending" || target.deliveryStatus === "error") {
        emitUiHint("Message not synced yet", "Wait until this message finishes syncing before pinning.", "warning");
        return;
      }
      await upsertEncryptedSelfMessage(
        profile.uid,
        vaultKey,
        { ...target, pinned: !target.pinned },
        false
      );
    },
    [profile.uid, vaultKey]
  );

  // Message-first username lookup helpers
  const startDmWithProfile = useCallback(
    async (peer: PublicProfile) => {
      if (vaultStatus !== "unlocked" || !vaultKey) {
        emitUiHint("Unlock vault first", "Open Saved Space (Me) once to unlock your encryption key.", "warning");
        navigate({ view: "me", tab: friendsTab });
        return;
      }
      try {
        const convId = await getOrCreateConversation(profile.uid, peer.uid, "pending");
        setConvoQuery("");
        navigate({ view: "dm", tab: friendsTab, conversationId: convId });
      } catch (err) {
        emitUiHint("Could not start chat", toUserErrorMessage(err, "Try again."), "warning");
      }
    },
    [profile.uid, vaultStatus, vaultKey, navigate, friendsTab]
  );

  const handleSidebarDirectLookup = useCallback(async () => {
    if (!canOfferDirectLookup || sidebarLookupBusy) return;
    setSidebarLookupBusy(true);
    try {
      const found = await lookupUserByUsername(cleanConvoQuery);
      if (!found) {
        emitUiHint("User not found", `No Nexus account matched @${cleanConvoQuery}.`, "warning");
        return;
      }
      await startDmWithProfile(found);
    } catch (err) {
      emitUiHint("Lookup failed", toUserErrorMessage(err, "Could not search user."), "warning");
    } finally {
      setSidebarLookupBusy(false);
    }
  }, [canOfferDirectLookup, sidebarLookupBusy, cleanConvoQuery, startDmWithProfile]);

  const handleAddFriendLookup = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = addFriendInput.trim().replace(/^@/, "");
    setLookupError(null);
    setAddFriendNotice(null);
    setLookupResult(null);

    if (!USERNAME_PATTERN.test(cleaned)) {
      setLookupError("Enter a valid username (3–20 letters, numbers, or underscores).");
      return;
    }
    if (cleaned.toLowerCase() === profile.usernameLower) {
      setLookupError("That's your own username — use Saved Space (Me) in the sidebar.");
      return;
    }

    setLookupBusy(true);
    try {
      const found = await lookupUserByUsername(cleaned);
      if (!found) {
        setLookupError(`No Nexus user found for "@${cleaned}".`);
      } else {
        setLookupResult(found);
      }
    } catch (err) {
      setLookupError(toUserErrorMessage(err, "Could not look up username."));
    } finally {
      setLookupBusy(false);
    }
  };

  const handleSendFriendRequestClick = async (peer: PublicProfile) => {
    if (!vaultKey) {
      emitUiHint("Unlock vault first", "Unlock your encrypted vault before sending friend requests.", "warning");
      navigate({ view: "me", tab: friendsTab });
      return;
    }
    setLookupBusy(true);
    setAddFriendNotice(null);
    try {
      const res = await sendFriendRequest(profile.uid, vaultKey, { uid: peer.uid });
      emitUiHint(
        "Request sent",
        `Request sent to @${res.peer.username}. Messages you send will stay queued until they accept.`
      );
      navigate({ view: "dm", tab: "pending", conversationId: res.conversationId });
    } catch (err) {
      setLookupError(toUserErrorMessage(err, "Could not send request."));
    } finally {
      setLookupBusy(false);
    }
  };

  const handleConfirmLogout = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  const handleToggleNativePerm = () => {
    if (notifPermBusy) return;
    setNotifPermBusy(true);
    setNotifPermHint(null);
    void requestNotificationPermission()
      .then((status) => {
        if (status === "granted") {
          setNotifPermissionGranted(true);
          setNotifPermHint(null);
          showTestSystemNotification();
          emitUiHint("System alerts enabled", "Nexus can now notify you when minimized.");
        } else if (status === "denied") {
          setNotifPermissionGranted(false);
          setNotifPermHint(
            "Notifications are turned off in your device settings. You'll still see alerts inside Nexus."
          );
          emitUiHint(
            "Notifications blocked",
            "Enable notifications for Nexus in Windows/Android settings.",
            "warning"
          );
        } else if (status === "unsupported") {
          setNotifPermissionGranted(false);
          setNotifPermHint("System alerts unavailable here — in-app toasts stay active.");
          emitUiHint("In-app alerts active", "Alerts will appear inside Nexus while it's open.");
        } else {
          setNotifPermissionGranted(getNotificationPermissionState() === "granted");
          setNotifPermHint(
            "Permission prompt dismissed or unavailable. In-app toasts stay active."
          );
          emitUiHint(
            "Permission not granted",
            "Allow notifications in Windows/system settings if you want OS banners.",
            "warning"
          );
        }
      })
      .finally(() => {
        setNotifPermBusy(false);
      });
  };

  const renderFriendRow = (conv: ConversationSummary, variant: "friend" | "pending" | "request") => {
    const uname = conv.peerProfile?.username || "User";
    const label = conv.nickname?.trim() || `@${uname}`;
    return (
      <div key={conv.id} className="dash-friend-row">
        <button
          type="button"
          className="dash-friend-row-main"
          onClick={() => navigate({ view: "dm", tab: friendsTab, conversationId: conv.id })}
        >
          <Avatar
            label={conv.nickname || uname}
            src={conv.peerProfile?.avatarDataUrl}
            className="dash-avatar dash-avatar--sm dash-avatar--on-card"
            online={privacyPrefs.shareLastSeen && conv.peerOnline}
          />
          <div className="dash-friend-row-copy">
            <span className="dash-friend-row-name">
              {label}
              {isEffectivelyMuted(conv.muted, conv.mutedUntilMs) && <BellOff size={11} strokeWidth={2} className="dash-muted-icon" />}
            </span>
            <span className="dash-friend-row-sub">
              {variant === "request"
                ? `@${uname} · Incoming request`
                : variant === "pending"
                  ? `@${uname} · Request pending`
                  : !privacyPrefs.shareLastSeen
                    ? `@${uname}`
                    : conv.peerOnline
                      ? "Online"
                      : formatLastSeen(conv.peerLastSeenAt)}
            </span>
          </div>
        </button>

        <div className="dash-friend-row-actions">
          {variant === "request" ? (
            <>
              <button
                type="button"
                className="dash-primary-pill dash-primary-pill--sm"
                onClick={() =>
                  void acceptRequest(profile.uid, conv.id).catch((e) =>
                    emitUiHint("Error", toUserErrorMessage(e, "Could not accept."), "warning")
                  )
                }
              >
                Accept
              </button>
              <button
                type="button"
                className="dash-pill-secondary dash-pill-secondary--sm"
                onClick={() =>
                  void declineRequest(profile.uid, conv.id).catch((e) =>
                    emitUiHint("Error", toUserErrorMessage(e, "Could not decline."), "warning")
                  )
                }
              >
                Decline
              </button>
            </>
          ) : (
            <button
              type="button"
              className="dash-circle-action dash-tooltip-btn"
              data-tooltip="Message"
              aria-label={`Message ${uname}`}
              onClick={() => navigate({ view: "dm", tab: friendsTab, conversationId: conv.id })}
            >
              <MessageSquare size={13.5} strokeWidth={1.9} />
            </button>
          )}
        </div>
      </div>
    );
  };

  const rightPanelOpen =
    activeView === "friends"
      ? true
      : activeView === "me"
        ? savedSpaceOpen
        : activeView === "group"
          ? groupInfoOpen
          : dmInfoOpen;

  return (
    <div
      className="dash-shell"
      style={{ ["--android-avatar-bg" as string]: avatarColor }}
    >
      {/* Top Floating Window Bar */}
      <header className="dash-topbar" data-tauri-drag-region>
        <div className="dash-topbar-left" data-tauri-drag-region>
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
          <div className="dash-keyblock-group dash-nav-arrow">
            <button
              type="button"
              className="dash-keyblock-btn"
              aria-label="Back"
              title="Back"
              disabled={!canGoBack}
              onClick={() =>
                setNavState((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev))
              }
            >
              <ArrowLeft size={14} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              className="dash-keyblock-btn"
              aria-label="Forward"
              title="Forward"
              disabled={!canGoForward}
              onClick={() =>
                setNavState((prev) =>
                  prev.index < prev.history.length - 1 ? { ...prev, index: prev.index + 1 } : prev
                )
              }
            >
              <ArrowRight size={14} strokeWidth={1.9} />
            </button>
          </div>
        </div>

        <div className="dash-topbar-center" data-tauri-drag-region>
          <svg
            className="dash-brand-wordmark"
            width="74"
            height="18"
            viewBox="0 0 120 28"
            fill="none"
            role="img"
            aria-label="NEXUS"
          >
            <text
              x="47"
              y="22"
              textAnchor="end"
              fill="#FFFFFF"
              fontFamily="Inter, Roboto, 'Segoe UI', system-ui, -apple-system, sans-serif"
              fontSize="23"
              fontWeight="800"
              letterSpacing="0.8"
            >
              NE
            </text>
            <path
              d="M50 6.2C54.2 6.2 56.2 11.4 60 14C63.8 16.6 65.8 21.8 70 21.8"
              stroke="#FFFFFF"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
            <path
              d="M50 21.8C54.2 21.8 56.2 16.6 60 14C63.8 11.4 65.8 6.2 70 6.2"
              stroke="#FFFFFF"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
            <text
              x="73"
              y="22"
              textAnchor="start"
              fill="#FFFFFF"
              fontFamily="Inter, Roboto, 'Segoe UI', system-ui, -apple-system, sans-serif"
              fontSize="23"
              fontWeight="800"
              letterSpacing="0.8"
            >
              US
            </text>
          </svg>
        </div>

        <div className="dash-topbar-right" data-tauri-drag-region>
          <div className="dash-topbar-util-group">
            <DownloadsHeaderButton />
            <span className="dash-topbar-util-sep nx-dl-sep" aria-hidden="true" />
            <button
              type="button"
              className="dash-icon-btn dash-icon-btn--sq dash-topbar-inbox-btn"
              aria-label="Message requests"
              title="Message Requests"
              onClick={() => navigate({ view: "friends", tab: "requests" })}
            >
              <Inbox size={15} strokeWidth={1.9} />
              {incomingRequests.length > 0 && (
                <span className="dash-action-dot" aria-hidden="true" />
              )}
            </button>
            <span className="dash-topbar-util-sep" aria-hidden="true" />
            <button
              type="button"
              className="dash-icon-btn dash-icon-btn--sq"
              aria-label={isAndroidClient() ? "Help" : "Help and shortcuts"}
              title={isAndroidClient() ? "Help" : "Help & Shortcuts"}
              onClick={() => setHelpModalOpen(true)}
            >
              <HelpCircle size={15} strokeWidth={1.9} />
            </button>
          </div>
          <span className="dash-topbar-divider dash-topbar-divider--tapered" aria-hidden="true" />
          <WindowControls variant="segmented" />
        </div>
      </header>

      {/* Modern Modular Bento Workspace */}
      <div
        ref={bentoRef}
        className={`dash-bento-grid ${mobileSidebarOpen ? "is-mobile-nav-open" : ""} ${resizingSide ? "is-resizing" : ""}`}
        style={
          {
            ...(leftSidebarW !== null ? { ["--nx-left-w"]: `${leftSidebarW}px` } : {}),
            ...(rightSidebarW !== null ? { ["--nx-right-w"]: `${rightSidebarW}px` } : {}),
          } as React.CSSProperties
        }
      >
        <div className="dash-nav-drawer">
          {/* 1. Floating Server Rail */}
          <nav aria-label="Workspaces" className="dash-rail">
            <div className="dash-rail-top">
              <div className="dash-rail-item-wrap">
                <span className="dash-rail-indicator" aria-hidden="true" />
                <button
                  type="button"
                  className="dash-rail-home"
                  onClick={() => navigate({ view: "friends", tab: "online" })}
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
                aria-label="Start new message"
                title="Message someone"
                onClick={() => navigate({ view: "friends", tab: "add" })}
              >
                <Plus size={17} strokeWidth={1.9} />
              </button>
            </div>

            <div className="dash-rail-bottom">
              <div className="dash-rail-divider" aria-hidden="true" />
              <button
                type="button"
                className="dash-rail-explore"
                disabled
                aria-disabled="true"
                aria-label="Explore workspaces (coming soon)"
                title="Explore workspaces (coming soon)"
              >
                <Compass size={17} strokeWidth={1.8} />
              </button>
            </div>
          </nav>

          {/* 2. Direct Messages Sidebar */}
          <aside aria-label="Direct messages" className="dash-sidebar">
            <div className="dash-sidebar-top">
              <form
                role="search"
                className="dash-input-box dash-sidebar-search"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (canOfferDirectLookup) {
                    void handleSidebarDirectLookup();
                  } else if (filteredSidebarGroups.length > 0 && cleanConvoQuery && filteredSidebarConvos.length === 0) {
                    navigate({
                      view: "group",
                      tab: friendsTab,
                      groupId: filteredSidebarGroups[0].id,
                    });
                  } else if (filteredSidebarConvos.length > 0 && cleanConvoQuery) {
                    navigate({
                      view: "dm",
                      tab: friendsTab,
                      conversationId: filteredSidebarConvos[0].id,
                    });
                  } else if (filteredSidebarGroups.length > 0 && cleanConvoQuery) {
                    navigate({
                      view: "group",
                      tab: friendsTab,
                      groupId: filteredSidebarGroups[0].id,
                    });
                  } else if (showSelfDmRow) {
                    navigate({ view: "me", tab: friendsTab });
                  }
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
                  onClick={() => navigate({ view: "friends", tab: friendsTab })}
                >
                  <span className="dash-nav-item-label">
                    <Users size={15} strokeWidth={1.9} />
                    <span>Friends</span>
                  </span>
                  {incomingRequests.length > 0 && (
                    <span className="dash-dm-unread-pill">{incomingRequests.length}</span>
                  )}
                </button>
              </div>

              <div className="dash-dm-section">
                <div className="dash-dm-section-head">
                  <span className="dash-label-caps">DIRECT MESSAGES</span>
                  <button
                    type="button"
                    className="dash-dm-plus-btn"
                    aria-label="New message or group"
                    title="New message or group"
                    onClick={() => setNewGroupModalOpen(true)}
                  >
                    <Plus size={14} strokeWidth={2} />
                  </button>
                </div>

                <div className="dash-dm-entries">
                  {canOfferDirectLookup && (
                    <button
                      type="button"
                      className="dash-dm-item dash-dm-lookup-cta"
                      disabled={sidebarLookupBusy}
                      onClick={() => void handleSidebarDirectLookup()}
                    >
                      <div className="dash-avatar dash-avatar--sm dash-avatar--on-black">
                        {sidebarLookupBusy ? (
                          <Loader2 size={12} className="is-spinning" />
                        ) : (
                          <MessageSquarePlus size={13} strokeWidth={2} />
                        )}
                      </div>
                      <div className="dash-dm-item-meta">
                        <span className="dash-dm-item-name">Message @{cleanConvoQuery}</span>
                      </div>
                    </button>
                  )}

                  {(() => {
                    type UnifiedChat =
                      | {
                          kind: "self";
                          key: string;
                          pinned: boolean;
                          sortAt: number;
                          lastSelf: (typeof mergedSelfMessages)[number] | null;
                        }
                      | {
                          kind: "group";
                          key: string;
                          pinned: boolean;
                          sortAt: number;
                          group: GroupSummary;
                        }
                      | {
                          kind: "dm";
                          key: string;
                          pinned: boolean;
                          sortAt: number;
                          conv: ConversationSummary;
                        };

                    const unified: UnifiedChat[] = [];
                    if (showSelfDmRow) {
                      const lastSelf =
                        mergedSelfMessages.length > 0
                          ? mergedSelfMessages[mergedSelfMessages.length - 1]
                          : null;
                      const selfTimeMs = lastSelf ? getMessageCreatedMs(lastSelf) : 0;
                      const pinned =
                        "self" in optimisticPinned ? optimisticPinned.self : selfPinned;
                      unified.push({
                        kind: "self",
                        key: "self",
                        pinned,
                        sortAt: selfTimeMs || 0,
                        lastSelf,
                      });
                    }

                    for (const grp of filteredSidebarGroups) {
                      const key = `group:${grp.id}`;
                      const override = groupPreviewOverrides[grp.id];
                      const useOverride = Boolean(override && grp.lastMessageId !== override.msgId);
                      const sortAt = (useOverride ? override!.at : grp.lastMessageAt) || 0;
                      const pinned =
                        key in optimisticPinned
                          ? optimisticPinned[key]
                          : Boolean(groupPrefsById[grp.id]?.pinned);
                      unified.push({
                        kind: "group",
                        key,
                        pinned,
                        sortAt,
                        group: grp,
                      });
                    }

                    for (const conv of filteredSidebarConvos) {
                      const key = `dm:${conv.id}`;
                      const pinned =
                        key in optimisticPinned ? optimisticPinned[key] : Boolean(conv.pinned);
                      unified.push({
                        kind: "dm",
                        key,
                        pinned,
                        sortAt: conv.lastMessageAt || 0,
                        conv,
                      });
                    }

                    unified.sort((a, b) => {
                      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
                      if (b.sortAt !== a.sortAt) return b.sortAt - a.sortAt;
                      return a.key.localeCompare(b.key);
                    });

                    const pinnedRows = unified.filter((u) => u.pinned);
                    const unpinnedRows = unified.filter((u) => !u.pinned);

                    const renderRow = (entry: UnifiedChat) => {
                      if (entry.kind === "self") {
                        const selfPreview = entry.lastSelf
                          ? entry.lastSelf.text?.trim() ||
                            describeAttachmentListPreview(entry.lastSelf.attachments) ||
                            "Attachment"
                          : "Saved space";
                        const selfTime = entry.sortAt ? formatShortTime(entry.sortAt) : "";
                        const lp = makeRowLongPress("self", "self", `${displayName} (Me)`, entry.pinned);
                        return (
                          <div
                            key={entry.key}
                            className={`dash-dm-item-wrap ${activeView === "me" ? "is-active" : ""} ${entry.pinned ? "is-pinned" : ""}`}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openChatMenu("self", "self", `${displayName} (Me)`, entry.pinned, e.clientX, e.clientY);
                            }}
                            onTouchStart={lp.onTouchStart}
                            onTouchMove={lp.onTouchMove}
                            onTouchEnd={lp.onTouchEnd}
                            onTouchCancel={lp.onTouchEnd}
                          >
                            <button
                              type="button"
                              className={`dash-dm-item dash-dm-item--rich ${activeView === "me" ? "is-active" : ""}`}
                              onClick={() =>
                                consumeSuppressedClick(() => navigate({ view: "me", tab: friendsTab }))
                              }
                            >
                              <Avatar
                                label={displayName}
                                src={myAvatarUrl}
                                className={`dash-avatar dash-avatar--sm ${activeView === "me" ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}
                                online
                                ariaLabel={`${displayName} avatar`}
                              />
                              <div className="dash-dm-item-col">
                                <div className="dash-dm-item-top">
                                  <span className="dash-dm-item-name">{displayName}</span>
                                  <span className="dash-dm-item-tag">(Me)</span>
                                  {selfTime && <span className="dash-dm-item-time">{selfTime}</span>}
                                </div>
                                <div className="dash-dm-item-bottom">
                                  <span className="dash-dm-item-preview">{selfPreview}</span>
                                  {entry.pinned && (
                                    <Pin size={10} strokeWidth={2.2} className="dash-dm-pin-badge" aria-label="Pinned" />
                                  )}
                                </div>
                              </div>
                            </button>
                            <button
                              type="button"
                              className="dash-dm-pin-btn"
                              aria-label={entry.pinned ? "Unpin saved space" : "Pin saved space"}
                              title={entry.pinned ? "Unpin chat" : "Pin chat"}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleToggleChatPin("self", "self", `${displayName} (Me)`, !entry.pinned);
                              }}
                            >
                              {entry.pinned ? <PinOff size={12.5} strokeWidth={2} /> : <Pin size={12.5} strokeWidth={2} />}
                            </button>
                          </div>
                        );
                      }

                      if (entry.kind === "group") {
                        const grp = entry.group;
                        const lp = makeRowLongPress("group", grp.id, grp.name, entry.pinned);
                        return (
                          <GroupSidebarRow
                            key={entry.key}
                            myUid={profile.uid}
                            group={grp}
                            prefs={groupPrefsById[grp.id]}
                            override={groupPreviewOverrides[grp.id]}
                            isActive={activeView === "group" && activeGroupId === grp.id}
                            isPinned={entry.pinned}
                            readReceiptsEnabled={privacyPrefs.readReceiptsEnabled}
                            receiptConfig={privacyPrefs.receiptConfig}
                            onSelect={() =>
                              consumeSuppressedClick(() =>
                                navigate({ view: "group", tab: friendsTab, groupId: grp.id })
                              )
                            }
                            onTogglePin={() =>
                              void handleToggleChatPin("group", grp.id, grp.name, !entry.pinned)
                            }
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openChatMenu("group", grp.id, grp.name, entry.pinned, e.clientX, e.clientY);
                            }}
                            onTouchStart={lp.onTouchStart}
                            onTouchMove={lp.onTouchMove}
                            onTouchEnd={lp.onTouchEnd}
                          />
                        );
                      }

                      const conv = entry.conv;
                      const uname = conv.peerProfile?.username || "User";
                      const label = conv.nickname?.trim() || `@${uname}`;
                      const isActive = activeView === "dm" && activeConversationId === conv.id;
                      const isReq = conv.status === "pending" && conv.recipientUid === profile.uid;
                      const preview =
                        conv.lastMessagePreviewText ||
                        (conv.lastMessageEncrypted ? "Encrypted message" : isReq ? "Message request" : "Start chatting");
                      const lp = makeRowLongPress("dm", conv.id, label, entry.pinned);

                      return (
                        <div
                          key={entry.key}
                          className={`dash-dm-item-wrap ${isActive ? "is-active" : ""} ${entry.pinned ? "is-pinned" : ""}`}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            openChatMenu("dm", conv.id, label, entry.pinned, e.clientX, e.clientY);
                          }}
                          onTouchStart={lp.onTouchStart}
                          onTouchMove={lp.onTouchMove}
                          onTouchEnd={lp.onTouchEnd}
                          onTouchCancel={lp.onTouchEnd}
                        >
                          <button
                            type="button"
                            className={`dash-dm-item dash-dm-item--rich ${isActive ? "is-active" : ""}`}
                            onClick={() =>
                              consumeSuppressedClick(() =>
                                navigate({ view: "dm", tab: friendsTab, conversationId: conv.id })
                              )
                            }
                          >
                            <Avatar
                              label={conv.nickname || uname}
                              src={conv.peerProfile?.avatarDataUrl}
                              className={`dash-avatar dash-avatar--sm ${isActive ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}
                              online={privacyPrefs.shareLastSeen && conv.peerOnline}
                            />
                            <div className="dash-dm-item-col">
                              <div className="dash-dm-item-top">
                                <span className="dash-dm-item-name">{label}</span>
                                {isReq && <span className="dash-dm-req-tag">REQ</span>}
                                {conv.lastMessageAt > 0 && (
                                  <span className="dash-dm-item-time">
                                    {formatShortTime(conv.lastMessageAt)}
                                  </span>
                                )}
                              </div>
                              <div className="dash-dm-item-bottom">
                                {conv.lastMessageAt > 0 &&
                                  conv.lastMessageSenderUid === profile.uid && (() => {
                                    const isSideRead =
                                      privacyPrefs.readReceiptsEnabled &&
                                      conv.peerLastReadAt >= conv.lastMessageAt;
                                    const isSideDelivered =
                                      !isSideRead &&
                                      conv.peerLastDeliveredAt >= conv.lastMessageAt;
                                    const rcptState = isSideRead
                                      ? "read"
                                      : isSideDelivered
                                        ? "delivered"
                                        : "sent";
                                    const labelTxt = isSideRead
                                      ? "Read"
                                      : isSideDelivered
                                        ? "Delivered"
                                        : "Sent";
                                    return (
                                      <span
                                        className={`dash-dm-sidebar-tick is-${rcptState}`}
                                        aria-label={labelTxt}
                                      >
                                        <ReceiptMark
                                          state={rcptState}
                                          config={privacyPrefs.receiptConfig}
                                          context="sidebar"
                                          size={12}
                                        />
                                      </span>
                                    );
                                  })()}
                                <span className="dash-dm-item-preview">{preview}</span>
                                {entry.pinned && (
                                  <Pin size={10} strokeWidth={2.2} className="dash-dm-pin-badge" aria-label="Pinned" />
                                )}
                                {isEffectivelyMuted(conv.muted, conv.mutedUntilMs) && (
                                  <BellOff size={10.5} strokeWidth={2} className="dash-dm-mute-icon" aria-label="Muted" />
                                )}
                                {conv.unreadCount > 0 && !isActive && (
                                  <span className="dash-dm-unread-pill">{conv.unreadCount}</span>
                                )}
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            className="dash-dm-pin-btn"
                            aria-label={entry.pinned ? `Unpin ${label}` : `Pin ${label}`}
                            title={entry.pinned ? "Unpin chat" : "Pin chat"}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleChatPin("dm", conv.id, label, !entry.pinned);
                            }}
                          >
                            {entry.pinned ? <PinOff size={12.5} strokeWidth={2} /> : <Pin size={12.5} strokeWidth={2} />}
                          </button>
                        </div>
                      );
                    };

                    return (
                      <>
                        {pinnedRows.length > 0 && (
                          <span className="dash-dm-sublabel">PINNED</span>
                        )}
                        {pinnedRows.map(renderRow)}
                        {pinnedRows.length > 0 && unpinnedRows.length > 0 && (
                          <div className="dash-dm-list-divider" role="separator" />
                        )}
                        {unpinnedRows.map(renderRow)}
                      </>
                    );
                  })()}

                  {!showSelfDmRow &&
                    filteredSidebarConvos.length === 0 &&
                    filteredSidebarGroups.length === 0 &&
                    !canOfferDirectLookup && (
                    <p className="dash-dm-no-match">
                      No match. Type a username (3–20 chars) to start a new DM.
                    </p>
                  )}
                </div>
              </div>
            </div>

            <div className="dash-user-card-wrap" ref={popoverRef}>
              {settingsOpen && (
                <div className="dash-settings-popover" role="dialog" aria-label="Account & preferences">
                  <span className="dash-popover-cat">Account</span>
                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setAccountSettingsTab("username");
                    }}
                  >
                    <AtSign size={14} strokeWidth={2} />
                    <span>Change Username</span>
                  </button>

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setAccountSettingsTab("email");
                    }}
                  >
                    <Mail size={14} strokeWidth={2} />
                    <span>Change Email</span>
                  </button>

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setAccountSettingsTab("password");
                    }}
                  >
                    <ShieldCheck size={14} strokeWidth={2} />
                    <span>Password &amp; Reset</span>
                  </button>

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setFreshRecoveryKey(null);
                      setRecoveryModalOpen(true);
                    }}
                  >
                    <KeyRound size={14} strokeWidth={2} />
                    <span>Vault &amp; Recovery Key</span>
                  </button>

                  <div className="dash-popover-divider" />
                  <span className="dash-popover-cat">Preferences</span>

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => setNotifPrefsOpen((p) => !p)}
                  >
                    {notifPrefs.enabled ? <Bell size={14} strokeWidth={2} /> : <BellOff size={14} strokeWidth={2} />}
                    <span>Notifications</span>
                  </button>

                  {notifPrefsOpen && (
                    <div className="dash-notif-prefs-box">
                      <label className="dash-pref-toggle">
                        <span>In-app toasts</span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.enabled}
                          onChange={(e) =>
                            updateNotificationPreferences({ enabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.enabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      <label className="dash-pref-toggle">
                        <span>Messages</span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.messagesEnabled}
                          onChange={(e) =>
                            updateNotificationPreferences({ messagesEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.messagesEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      <label className="dash-pref-toggle">
                        <span>Friend requests</span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.friendRequestsEnabled}
                          onChange={(e) =>
                            updateNotificationPreferences({ friendRequestsEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.friendRequestsEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      <label className="dash-pref-toggle">
                        <span>Request updates</span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.requestUpdatesEnabled}
                          onChange={(e) =>
                            updateNotificationPreferences({ requestUpdatesEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.requestUpdatesEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      <label className="dash-pref-toggle">
                        <span>Message previews</span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.showPreview}
                          onChange={(e) =>
                            updateNotificationPreferences({ showPreview: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.showPreview ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      <label className="dash-pref-toggle">
                        <span>
                          {notifPrefs.soundEnabled ? <Volume2 size={11} /> : <VolumeX size={11} />}
                          {" "}Sound chime
                        </span>
                        <input
                          type="checkbox"
                          checked={notifPrefs.soundEnabled}
                          onChange={(e) =>
                            updateNotificationPreferences({ soundEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${notifPrefs.soundEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>

                      {notifPermissionGranted ? (
                        <div className="dash-pref-status">
                          <Check size={11} strokeWidth={2.4} />
                          <span>System alerts enabled</span>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="dash-pref-perm-btn"
                            disabled={notifPermBusy}
                            onClick={handleToggleNativePerm}
                          >
                            {notifPermBusy
                              ? "Requesting permission..."
                              : "Enable system notifications"}
                          </button>
                          {notifPermHint && (
                            <p className="dash-pref-hint" role="status">
                              {notifPermHint}
                            </p>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    aria-expanded={privacyPrefsOpen}
                    onClick={() => setPrivacyPrefsOpen((p) => !p)}
                  >
                    <ShieldCheck size={14} strokeWidth={2} />
                    <span>{isAndroidClient() ? "Privacy" : "Privacy & Downloads"}</span>
                  </button>

                  {privacyPrefsOpen && (
                    <div className="dash-notif-prefs-box">
                      <label className="dash-pref-toggle">
                        <span>Read receipts</span>
                        <input
                          type="checkbox"
                          checked={privacyPrefs.readReceiptsEnabled}
                          onChange={(e) =>
                            updatePrivacyPrefs({ readReceiptsEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${privacyPrefs.readReceiptsEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>
                      <ReceiptStylePicker prefs={privacyPrefs} />
                      <label className="dash-pref-toggle">
                        <span>Typing indicator</span>
                        <input
                          type="checkbox"
                          checked={privacyPrefs.typingIndicatorsEnabled}
                          onChange={(e) =>
                            updatePrivacyPrefs({ typingIndicatorsEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${privacyPrefs.typingIndicatorsEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>
                      <label className="dash-pref-toggle">
                        <span>Share last seen</span>
                        <input
                          type="checkbox"
                          checked={privacyPrefs.shareLastSeen}
                          onChange={(e) =>
                            updatePrivacyPrefs({ shareLastSeen: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${privacyPrefs.shareLastSeen ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>
                      <label className="dash-pref-toggle">
                        <span>Allow non-friend messages</span>
                        <input
                          type="checkbox"
                          checked={privacyPrefs.allowNonFriendMessages}
                          onChange={(e) => {
                            const next = e.target.checked;
                            const seq = ++nonFriendReqSeqRef.current;
                            const prev = privacyPrefs.allowNonFriendMessages;
                            updatePrivacyPrefs({ allowNonFriendMessages: next });
                            nonFriendInFlightRef.current += 1;
                            void updateMyNonFriendSetting(
                              profile.uid,
                              profile.username,
                              profile.usernameLower,
                              next
                            )
                              .catch((err) => {
                                if (nonFriendReqSeqRef.current === seq) {
                                  updatePrivacyPrefs({ allowNonFriendMessages: prev });
                                }
                                emitUiHint(
                                  "Privacy sync failed",
                                  toUserErrorMessage(err, "Could not update setting."),
                                  "warning"
                                );
                              })
                              .finally(() => {
                                nonFriendInFlightRef.current = Math.max(
                                  0,
                                  nonFriendInFlightRef.current - 1
                                );
                              });
                          }}
                        />
                        <span className={`dash-toggle-track ${privacyPrefs.allowNonFriendMessages ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>
                      <span className="nx-privacy-mutual-note">
                        {privacyPrefs.allowNonFriendMessages
                          ? "Non-friends can message you before you accept."
                          : "Only accepted friends can send; others stay queued until accepted."}
                      </span>
                      <label className="dash-pref-toggle">
                        <span>Link previews (proxied)</span>
                        <input
                          type="checkbox"
                          checked={privacyPrefs.linkPreviewsEnabled}
                          onChange={(e) =>
                            updatePrivacyPrefs({ linkPreviewsEnabled: e.target.checked })
                          }
                        />
                        <span className={`dash-toggle-track ${privacyPrefs.linkPreviewsEnabled ? "is-on" : ""}`}>
                          <span className="dash-toggle-thumb" />
                        </span>
                      </label>
                      <span className="nx-privacy-mutual-note">
                        Mutual: turning receipts, typing, or last seen off hides it both ways. Link previews and preview images are opt-in and proxied through Nexus so sites never see your IP.
                      </span>
                      {isDesktopTauri && (
                        <>
                          <button
                            type="button"
                            className="dash-pref-perm-btn"
                            onClick={() => void pickDefaultDownloadFolder()}
                          >
                            {privacyPrefs.defaultDownloadFolder
                              ? "Change download folder"
                              : "Set default download folder"}
                          </button>
                          {privacyPrefs.defaultDownloadFolder && (
                            <div className="nx-dl-folder-meta">
                              <span title={privacyPrefs.defaultDownloadFolder}>
                                {privacyPrefs.defaultDownloadFolder}
                              </span>
                              <button
                                type="button"
                                className="dash-icon-btn"
                                style={{ marginLeft: 4 }}
                                title="Ask where to save every time"
                                onClick={() => updatePrivacyPrefs({ defaultDownloadFolder: null })}
                              >
                                <X size={11} strokeWidth={2} />
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setBlockedModalOpen(true);
                    }}
                  >
                    <ShieldOff size={14} strokeWidth={2} />
                    <span>Blocked Users</span>
                  </button>

                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setDevicesModalOpen(true);
                    }}
                  >
                    <Smartphone size={14} strokeWidth={2} />
                    <span>Connected Devices</span>
                  </button>

                  {isAndroidClient() && (
                    <button
                      type="button"
                      className="dash-popover-btn dash-popover-btn--left"
                      onClick={() => {
                        setSettingsOpen(false);
                        setNotifPrefsOpen(false);
                        setPrivacyPrefsOpen(false);
                        setBgPrefsOpen(false);
                        setMobileSidebarOpen(false);
                        setQrScannerOpen(true);
                      }}
                    >
                      <QrCode size={14} strokeWidth={2} />
                      <span>Scan QR Code</span>
                    </button>
                  )}

                  {isDesktopTauri && (
                    <>
                      <button
                        type="button"
                        className="dash-popover-btn dash-popover-btn--left"
                        aria-expanded={bgPrefsOpen}
                        onClick={() => setBgPrefsOpen((p) => !p)}
                      >
                        <Power size={14} strokeWidth={2} />
                        <span>Background</span>
                      </button>

                      {bgPrefsOpen && (
                        <div className="dash-notif-prefs-box" role="radiogroup" aria-label="Window close behavior">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={minimizeToTray}
                            className={`dash-bg-option ${minimizeToTray ? "is-active" : ""}`}
                            onClick={() => handleSetCloseBehavior(true)}
                          >
                            <span className="dash-bg-radio" aria-hidden="true" />
                            <span className="dash-bg-copy">
                              <strong>Minimize to tray</strong>
                              <span>Keep running in background</span>
                            </span>
                          </button>

                          <button
                            type="button"
                            role="radio"
                            aria-checked={!minimizeToTray}
                            className={`dash-bg-option ${!minimizeToTray ? "is-active" : ""}`}
                            onClick={() => handleSetCloseBehavior(false)}
                          >
                            <span className="dash-bg-radio" aria-hidden="true" />
                            <span className="dash-bg-copy">
                              <strong>Quit completely</strong>
                              <span>Stop everywhere on close</span>
                            </span>
                          </button>

                          <label className="dash-pref-toggle" style={{ marginTop: 4 }}>
                            <span>Launch on startup</span>
                            <input
                              type="checkbox"
                              checked={launchOnStartup}
                              onChange={(e) => handleToggleLaunchOnStartup(e.target.checked)}
                            />
                            <span className={`dash-toggle-track ${launchOnStartup ? "is-on" : ""}`}>
                              <span className="dash-toggle-thumb" />
                            </span>
                          </label>
                        </div>
                      )}
                    </>
                  )}

                  <div className="dash-popover-divider" />
                  <span className="dash-popover-cat">App</span>
                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setUpdateModalOpen(true);
                    }}
                  >
                    <Download size={14} strokeWidth={2} />
                    <span>{availableUpdate ? `Update to v${availableUpdate.latestVersion}` : "Check for Updates"}</span>
                    {availableUpdate ? (
                      <span className="dash-update-dot" aria-label="Update available" />
                    ) : (
                      <span className="dash-update-version-pill">v{appVersion}</span>
                    )}
                  </button>

                  <div className="dash-popover-divider" />
                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left"
                    disabled={loggingOut}
                    onClick={() => void handleConfirmLogout()}
                  >
                    <LogOut size={14} strokeWidth={2} />
                    <span>{loggingOut ? "Logging out..." : "Log Out"}</span>
                  </button>
                  <button
                    type="button"
                    className="dash-popover-btn dash-popover-btn--left dash-popover-btn--danger"
                    disabled={loggingOut}
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
                      setPrivacyPrefsOpen(false);
                      setBgPrefsOpen(false);
                      setMobileSidebarOpen(false);
                      setDeleteModalOpen(true);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={2} />
                    <span>Delete Account</span>
                  </button>
                </div>
              )}

              <div className="dash-user-card">
                <span className="dash-user-card-notch" aria-hidden="true" />
                <div className="dash-user-identity">
                  <Avatar
                    label={displayName}
                    src={myAvatarUrl}
                    className="dash-avatar dash-avatar--sm dash-avatar--solid-white"
                    online={isOnline && privacyPrefs.shareLastSeen}
                    ariaLabel="Edit profile picture"
                    onClick={() => setAvatarModalOpen(true)}
                  />
                  <div className="dash-user-text">
                    <span className="dash-user-name">{displayName}</span>
                    <span className="dash-user-status">
                      {!isOnline ? "Offline" : privacyPrefs.shareLastSeen ? "Online" : "Private"}
                    </span>
                  </div>
                </div>

                <div className="dash-user-actions">
                  <button
                    type="button"
                    className={`dash-icon-btn ${muted ? "is-toggled" : ""}`}
                    aria-label={muted ? "Unmute microphone (voice coming soon)" : "Mute microphone (voice coming soon)"}
                    aria-pressed={muted}
                    title={muted ? "Unmute (voice coming soon)" : "Mute (voice coming soon)"}
                    onClick={() => setMuted((prev) => !prev)}
                  >
                    {muted ? <MicOff size={13.5} strokeWidth={1.9} /> : <Mic size={13.5} strokeWidth={1.9} />}
                  </button>
                  <button
                    type="button"
                    className={`dash-icon-btn ${deafened ? "is-toggled" : ""}`}
                    aria-label={deafened ? "Undeafen audio (voice coming soon)" : "Deafen audio (voice coming soon)"}
                    aria-pressed={deafened}
                    title={deafened ? "Undeafen (voice coming soon)" : "Deafen (voice coming soon)"}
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
                    className={`dash-icon-btn dash-settings-gear-btn ${settingsOpen ? "is-open" : ""}`}
                    aria-label="User settings"
                    aria-expanded={settingsOpen}
                    title={availableUpdate ? `User Settings — Update v${availableUpdate.latestVersion} available` : "User Settings"}
                    onClick={() => setSettingsOpen((prev) => !prev)}
                  >
                    <Settings size={13.5} strokeWidth={1.9} />
                    {availableUpdate && <span className="dash-update-dot" aria-hidden="true" />}
                  </button>
                </div>
              </div>
            </div>
          {isDesktopLayout && (
            <div
              className={`nx-resize-handle is-left ${resizingSide === "left" ? "is-dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize conversations sidebar"
              title="Drag to resize · Double-click to reset"
              onPointerDown={(e) => startSidebarResize("left", e)}
              onDoubleClick={() => resetSidebarWidth("left")}
            />
          )}
          </aside>
        </div>

        {/* 3 & 4. Main Workspace + Right Context Drawer */}
        <div className="dash-stage-wrap">
          <main className="dash-main">
            {vaultStatus === "checking" ||
            vaultStatus === "needs_setup" ||
            vaultStatus === "needs_unlock" ||
            vaultStatus === "error" ? (
              <VaultGatePanel
                vaultStatus={vaultStatus}
                vaultError={vaultError}
                hasRecoveryKey={Boolean(vaultRecovery)}
                onSetupVault={handleSetupVault}
                onUnlockVault={handleUnlockVault}
                onRecoverVault={handleRecoverVault}
                onResetVault={handleResetVault}
                onRetryVault={() => setVaultAttempt((a) => a + 1)}
              />
            ) : activeView === "friends" ? (
              <>
                <div className="dash-main-header dash-friends-header">
                  <div className="dash-main-header-left">
                    <div className="dash-title-group">
                      <Users size={16} strokeWidth={1.9} aria-hidden="true" />
                      <h1 className="dash-headline-md">Friends</h1>
                    </div>

                    <div role="tablist" aria-label="Friend filters" className="dash-segmented dash-friends-tabs">
                      <button
                        role="tab"
                        type="button"
                        aria-selected={friendsTab === "online"}
                        className={`dash-seg-tab ${friendsTab === "online" ? "is-active" : ""}`}
                        onClick={() => navigate({ view: "friends", tab: "online" })}
                      >
                        Online
                      </button>
                      <button
                        role="tab"
                        type="button"
                        aria-selected={friendsTab === "all"}
                        className={`dash-seg-tab ${friendsTab === "all" ? "is-active" : ""}`}
                        onClick={() => navigate({ view: "friends", tab: "all" })}
                      >
                        All
                      </button>
                    </div>
                  </div>

                  <div className="dash-main-header-right">
                    <button
                      type="button"
                      className={`dash-circle-action dash-tooltip-btn dash-mobile-req-btn ${
                        friendsTab === "requests" || friendsTab === "pending" ? "is-active" : ""
                      }`}
                      data-tooltip="Requests"
                      aria-label="Pending requests"
                      onClick={() => navigate({ view: "friends", tab: "requests" })}
                    >
                      <Inbox size={14} strokeWidth={1.9} />
                      {incomingRequests.length > 0 && (
                        <span className="dash-action-dot" aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="dash-plain-icon-btn dash-tooltip-btn"
                      data-tooltip="New DM"
                      aria-label="New direct message"
                      onClick={() => navigate({ view: "friends", tab: "add" })}
                    >
                      <MessageSquarePlus size={16} strokeWidth={1.9} />
                    </button>
                    <button
                      type="button"
                      className={`dash-primary-pill ${friendsTab === "add" ? "is-active-tab" : ""}`}
                      onClick={() => navigate({ view: "friends", tab: "add" })}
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
                        <Search size={14} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
                        <input
                          id="friends-search"
                          type="search"
                          aria-label="Search friends"
                          placeholder="Search friends"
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
                      <span className="dash-count-pill">ONLINE — {onlineFriends.length}</span>
                    </div>

                    {filterFriendsList(onlineFriends).length > 0 ? (
                      <div className="dash-friends-list">
                        {filterFriendsList(onlineFriends).map((c) => renderFriendRow(c, "friend"))}
                      </div>
                    ) : (
                      <div className="dash-empty-center">
                        <article className="dash-empty-card">
                          <div className="dash-empty-icon-well">
                            <UserSearch size={18} strokeWidth={1.8} aria-hidden="true" />
                          </div>
                          <div className="dash-empty-copy">
                            <h2>No one online</h2>
                            <p>Start a DM anytime.</p>
                          </div>
                          <button
                            type="button"
                            className="dash-primary-pill dash-primary-pill--sm"
                            onClick={() => navigate({ view: "friends", tab: "add" })}
                          >
                            <MessageSquarePlus size={13} strokeWidth={2} />
                            <span>Start a DM</span>
                          </button>
                        </article>
                      </div>
                    )}
                  </section>
                )}

                {friendsTab === "all" && (
                  <section role="tabpanel" className="dash-friends-panel">
                    <div className="dash-search-status-row">
                      <div className="dash-input-box dash-friends-search">
                        <Search size={14} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
                        <input
                          type="search"
                          aria-label="Search all friends"
                          placeholder="Search all friends"
                          value={friendsSearch}
                          onChange={(e) => setFriendsSearch(e.target.value)}
                        />
                        {friendsSearch && (
                          <button
                            type="button"
                            className="dash-input-clear"
                            onClick={() => setFriendsSearch("")}
                          >
                            <X size={13} strokeWidth={2} />
                          </button>
                        )}
                      </div>
                      <span className="dash-count-pill dash-tabular">ALL — {acceptedFriends.length}</span>
                    </div>

                    {filterFriendsList(acceptedFriends).length > 0 ? (
                      <div className="dash-friends-list">
                        {filterFriendsList(acceptedFriends).map((c) => renderFriendRow(c, "friend"))}
                      </div>
                    ) : (
                      <div className="dash-empty-center">
                        <article className="dash-empty-card">
                          <div className="dash-empty-icon-well">
                            <UserPlus size={18} strokeWidth={1.8} aria-hidden="true" />
                          </div>
                          <div className="dash-empty-copy">
                            <h2>No friends yet</h2>
                            <p>Add someone by username.</p>
                          </div>
                        </article>
                      </div>
                    )}
                  </section>
                )}

                {friendsTab === "pending" && (
                  <section role="tabpanel" className="dash-friends-panel">
                    <div className="dash-req-bar">
                      <span className="dash-req-bar-label">OUTGOING REQUESTS</span>
                      <div className="dash-req-bar-tabs" role="tablist" aria-label="Request views">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={false}
                          className="dash-req-tab"
                          onClick={() => navigate({ view: "friends", tab: "requests" })}
                        >
                          <span>Incoming</span>
                          <span className="dash-req-tab-count">{incomingRequests.length}</span>
                        </button>
                        <span className="dash-req-tab-sep" aria-hidden="true">|</span>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={true}
                          className="dash-req-tab is-active"
                        >
                          <span>Outgoing</span>
                          <span className="dash-req-tab-count">{outgoingPending.length}</span>
                        </button>
                      </div>
                    </div>

                    {outgoingPending.length > 0 ? (
                      <div className="dash-friends-list">
                        {outgoingPending.map((c) => renderFriendRow(c, "pending"))}
                      </div>
                    ) : (
                      <div className="dash-empty-center">
                        <article className="dash-empty-card">
                          <div className="dash-empty-icon-well">
                            <Users size={18} strokeWidth={1.8} aria-hidden="true" />
                          </div>
                          <div className="dash-empty-copy">
                            <h2>No pending outgoing requests.</h2>
                            <p>When you message or add someone new, it appears here until they accept.</p>
                          </div>
                        </article>
                      </div>
                    )}
                  </section>
                )}

                {friendsTab === "requests" && (
                  <section role="tabpanel" className="dash-friends-panel">
                    <div className="dash-req-bar">
                      <span className="dash-req-bar-label">INCOMING REQUESTS</span>
                      <div className="dash-req-bar-tabs" role="tablist" aria-label="Request views">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={true}
                          className="dash-req-tab is-active"
                        >
                          <span>Incoming</span>
                          <span className="dash-req-tab-count">{incomingRequests.length}</span>
                        </button>
                        <span className="dash-req-tab-sep" aria-hidden="true">|</span>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={false}
                          className="dash-req-tab"
                          onClick={() => navigate({ view: "friends", tab: "pending" })}
                        >
                          <span>Outgoing</span>
                          <span className="dash-req-tab-count">{outgoingPending.length}</span>
                        </button>
                      </div>
                    </div>

                    {incomingRequests.length > 0 ? (
                      <div className="dash-friends-list">
                        {incomingRequests.map((c) => renderFriendRow(c, "request"))}
                      </div>
                    ) : (
                      <div className="dash-empty-center">
                        <article className="dash-empty-card">
                          <div className="dash-empty-icon-well">
                            <Inbox size={18} strokeWidth={1.8} aria-hidden="true" />
                          </div>
                          <div className="dash-empty-copy">
                            <h2>No incoming requests.</h2>
                            <p>Message requests from other Nexus users will appear here for review.</p>
                          </div>
                        </article>
                      </div>
                    )}
                  </section>
                )}

                {friendsTab === "add" && (
                  <section role="tabpanel" className="dash-friends-panel dash-add-panel">
                    <div className="dash-add-heading">
                      <h2>Find &amp; Message Someone</h2>
                      <p>Search any registered Nexus username to start an end-to-end encrypted chat right away.</p>
                    </div>

                    <form className="dash-add-form" onSubmit={(e) => void handleAddFriendLookup(e)}>
                      <input
                        ref={addFriendInputRef}
                        type="text"
                        aria-label="Enter a Nexus username"
                        placeholder="Enter username (e.g. alex_99)"
                        value={addFriendInput}
                        onChange={(e) => {
                          setAddFriendInput(e.target.value);
                          if (lookupError) setLookupError(null);
                          if (addFriendNotice) setAddFriendNotice(null);
                        }}
                      />
                      <button
                        type="submit"
                        className="dash-primary-pill"
                        disabled={!addFriendInput.trim() || lookupBusy}
                      >
                        {lookupBusy ? <Loader2 size={13} className="is-spinning" /> : "Look up"}
                      </button>
                    </form>

                    {lookupError && (
                      <div className="dash-composer-error" role="alert">
                        {lookupError}
                      </div>
                    )}

                    {lookupResult && (
                      <article className="dash-lookup-card">
                        <div className="dash-lookup-card-left">
                          <Avatar
                            label={lookupResult.username}
                            src={lookupResult.avatarDataUrl}
                            className="dash-avatar dash-avatar--lg dash-avatar--on-card"
                          />
                          <div className="dash-lookup-card-meta">
                            <h3>@{lookupResult.username}</h3>
                            <span className="dash-lookup-key-status">
                              {lookupResult.identityPubKey ? (
                                <>
                                  <ShieldCheck size={12} strokeWidth={2.2} />
                                  <span>Encrypted chat ready</span>
                                </>
                              ) : (
                                <>
                                  <Lock size={12} strokeWidth={2} />
                                  <span>Awaiting device key</span>
                                </>
                              )}
                            </span>
                          </div>
                        </div>
                        <div className="dash-lookup-card-actions">
                          <button
                            type="button"
                            className="dash-primary-pill dash-primary-pill--sm"
                            onClick={() => void startDmWithProfile(lookupResult)}
                          >
                            <MessageSquarePlus size={13} strokeWidth={2} />
                            <span>Message</span>
                          </button>
                          <button
                            type="button"
                            className="dash-pill-secondary dash-pill-secondary--sm"
                            disabled={lookupBusy}
                            onClick={() => void handleSendFriendRequestClick(lookupResult)}
                          >
                            <UserPlus size={13} strokeWidth={2} />
                            <span>Send Request</span>
                          </button>
                        </div>
                      </article>
                    )}

                    {addFriendNotice && (
                      <div className="dash-inline-notice" role="status">
                        {addFriendNotice}
                      </div>
                    )}

                    <div className="dash-privacy-footnote">
                      <Lock size={11} strokeWidth={2} />
                      <span>Exact username lookup only — emails are never exposed or searchable.</span>
                    </div>
                  </section>
                )}
              </>
            ) : activeView === "me" ? (
              <SelfDmView
                uid={profile.uid}
                displayName={displayName}
                initial={initial}
                avatarDataUrl={myAvatarUrl}
                messages={mergedSelfMessages}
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
                onRetryMessage={handleRetrySelfMessage}
                onEditMessage={handleEditSelfMessage}
                onSaveNote={handleSaveNote}
                onDeleteMessage={handleDeleteSelfMessage}
                onTogglePin={handleTogglePin}
                focusMessageId={focusMessageId}
                onFocusHandled={() => setFocusMessageId(null)}
                onForward={(txt) => setForwardText(txt)}
              />
            ) : activeView === "group" && activeGroup && vaultKey ? (
              <GroupDmView
                key={activeGroup.id}
                myUid={profile.uid}
                myDisplayName={displayName}
                myAvatarUrl={myAvatarUrl}
                group={activeGroup}
                vaultKey={vaultKey}
                friends={conversations.filter((c) => c.status !== "blocked")}
                infoPanelOpen={groupInfoOpen}
                onToggleInfoPanel={() => setGroupInfoOpen((prev) => !prev)}
                onMessagesSnapshot={setActiveGroupMessages}
                focusMessageId={focusMessageId}
                onFocusHandled={() => setFocusMessageId(null)}
                onForward={(txt) => setForwardText(txt)}
                onBack={() => navigate({ view: "friends", tab: friendsTab })}
                onLatestMessageSync={(gid, latest) => {
                  setGroupPreviewOverrides((prev) => {
                    const cur = prev[gid];
                    if (
                      cur &&
                      cur.msgId === latest.msgId &&
                      cur.text === latest.text &&
                      cur.at === latest.at &&
                      cur.senderUid === latest.senderUid
                    ) {
                      return prev;
                    }
                    return { ...prev, [gid]: latest };
                  });
                }}
              />
            ) : activeConversation && vaultKey ? (
              <FriendDmView
                key={activeConversation.id}
                myUid={profile.uid}
                myDisplayName={displayName}
                myAvatarUrl={myAvatarUrl}
                conversation={activeConversation}
                vaultKey={vaultKey}
                infoPanelOpen={dmInfoOpen}
                onToggleInfoPanel={() => setDmInfoOpen((prev) => !prev)}
                onConversationClosed={() => navigate({ view: "friends", tab: "requests" })}
                skipDeleteConfirm={skipDeleteConfirm}
                onConfirmSkipDelete={handleConfirmSkipDelete}
                onMessagesSnapshot={(msgs, fp, hasKey) => {
                  setActiveDmMessages(msgs);
                  setActiveDmFingerprint(fp);
                  setActiveDmPeerHasKey(hasKey);
                }}
                focusMessageId={focusMessageId}
                onFocusHandled={() => setFocusMessageId(null)}
                onForward={(txt) => setForwardText(txt)}
              />
            ) : vaultStatus !== "unlocked" ? (
              <VaultGatePanel
                vaultStatus={vaultStatus}
                vaultError={vaultError}
                hasRecoveryKey={Boolean(vaultRecovery)}
                onSetupVault={handleSetupVault}
                onUnlockVault={handleUnlockVault}
                onRecoverVault={handleRecoverVault}
                onResetVault={handleResetVault}
                onRetryVault={() => setVaultAttempt((a) => a + 1)}
              />
            ) : (activeView === "group" ? groupsLoaded : conversationsLoaded) ? (
              <div className="dash-vault-gate">
                <article className="dash-vault-card">
                  <div className="dash-empty-icon-well">
                    <MessageSquare size={18} strokeWidth={1.9} aria-hidden="true" />
                  </div>
                  <h2>Conversation not found</h2>
                  <p>
                    {activeView === "group"
                      ? "This group may have been deleted or you are no longer a member."
                      : "This conversation is no longer available."}
                  </p>
                  <button
                    type="button"
                    className="dash-primary-pill"
                    onClick={() => navigate({ view: "friends", tab: "all" })}
                  >
                    Back to Friends
                  </button>
                </article>
              </div>
            ) : (
              <div className="dash-vault-gate">
                <div className="dash-vault-loading">
                  <Loader2 size={16} className="is-spinning" />
                  <span>Loading conversation...</span>
                </div>
              </div>
            )}
          </main>

          <div
            className={`dash-context-drawer ${
              activeView === "friends"
                ? "is-friends-context is-open"
                : rightPanelOpen
                  ? "is-open"
                  : ""
            }`}
            aria-hidden={activeView !== "friends" && !rightPanelOpen}
            {...(activeView !== "friends" && !rightPanelOpen ? { inert: true } : {})}
          >
            <div className="dash-context-drawer-inner">
              {isDesktopLayout && (
                <div
                  className={`nx-resize-handle is-right ${resizingSide === "right" ? "is-dragging" : ""}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize details sidebar"
                  title="Drag to resize · Double-click to reset"
                  onPointerDown={(e) => startSidebarResize("right", e)}
                  onDoubleClick={() => resetSidebarWidth("right")}
                />
              )}
              {activeView === "friends" ? (
                <aside aria-label="Quick connect" className="dash-context-panel dash-qc-panel">
                  <div className="dash-context-header">
                    <h2 className="dash-headline-md">Quick Connect</h2>
                    <span className="dash-qc-dot" aria-hidden="true" />
                  </div>

                  <div className="dash-qc-handle-card">
                    <span className="dash-label-caps">YOUR HANDLE</span>
                    <div className="dash-qc-handle-row">
                      <div className="dash-qc-handle-copy">
                        <span className="dash-qc-handle-name">@{profile.username}</span>
                        <span className="dash-qc-handle-url">Share your handle to connect</span>
                      </div>
                      <span className="dash-ci-safety-sep" aria-hidden="true" />
                      <button
                        type="button"
                        className="dash-qc-copy-btn"
                        aria-label="Copy handle"
                        title="Copy handle"
                        onClick={handleCopyProfileLink}
                      >
                        {copiedHandle ? (
                          <Check size={14} strokeWidth={2.2} />
                        ) : (
                          <Copy size={14} strokeWidth={1.9} />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="dash-qc-divider">
                    <button
                      type="button"
                      className="dash-qc-row"
                      onClick={() =>
                        navigate({
                          view: "friends",
                          tab: incomingRequests.length > 0 ? "requests" : outgoingPending.length > 0 ? "pending" : "requests",
                        })
                      }
                    >
                      <span className="dash-qc-row-left">
                        <Inbox size={15} strokeWidth={1.9} aria-hidden="true" />
                        <span>Pending Requests</span>
                      </span>
                      <span className="dash-qc-row-count dash-tabular">
                        {incomingRequests.length + outgoingPending.length}
                      </span>
                    </button>
                  </div>
                </aside>
              ) : activeView === "me" ? (
                <SelfDmInfoPanel
                  displayName={displayName}
                  username={profile.username}
                  initial={initial}
                  avatarDataUrl={myAvatarUrl}
                  messages={mergedSelfMessages}
                  hasRecoveryKey={Boolean(vaultRecovery)}
                  recoveryKeyId={vaultRecovery?.keyId}
                  onEditAvatar={() => setAvatarModalOpen(true)}
                  onClosePanel={() => setSavedSpaceOpen(false)}
                  onSaveNickname={async (nick) => {
                    await setConversationNickname(profile.uid, "self", nick);
                    emitUiHint("Updated", nick ? `Renamed Saved Space to ${nick}.` : "Reset Saved Space name.");
                  }}
                  onOpenRecoveryModal={() => {
                    setFreshRecoveryKey(null);
                    setRecoveryModalOpen(true);
                  }}
                  onJumpToMessage={(id) => {
                    setFocusMessageId(id);
                    if (isMobileViewport()) setSavedSpaceOpen(false);
                  }}
                  onTogglePin={(id) =>
                    void handleTogglePin(id).catch((err) => {
                      emitUiHint("Pin failed", toUserErrorMessage(err, "Could not update pin."), "warning");
                    })
                  }
                  onRemoveNote={(id) =>
                    void handleSaveNote(id, undefined).catch((err) => {
                      emitUiHint("Note error", toUserErrorMessage(err, "Could not remove note."), "warning");
                    })
                  }
                />
              ) : activeView === "group" && activeGroup && vaultKey ? (
                <GroupDmInfoPanel
                  key={activeGroup.id}
                  myUid={profile.uid}
                  myDisplayName={displayName}
                  myUsername={profile.username}
                  myAvatarUrl={myAvatarUrl}
                  group={activeGroup}
                  vaultKey={vaultKey}
                  friends={conversations.filter((c) => c.status !== "blocked")}
                  messages={activeGroupMessages}
                  onClosePanel={() => setGroupInfoOpen(false)}
                  onJumpToMessage={(id) => {
                    setFocusMessageId(id);
                    if (isMobileViewport() || (typeof window !== "undefined" && window.innerWidth <= 1120)) {
                      setGroupInfoOpen(false);
                    }
                  }}
                  onGroupRemoved={() => {
                    setActiveGroupMessages([]);
                    navigate({ view: "friends", tab: friendsTab });
                  }}
                />
              ) : (
                activeConversation &&
                vaultKey && (
                  <FriendDmInfoPanel
                    key={activeConversation.id}
                    myUid={profile.uid}
                    conversation={activeConversation}
                    messages={activeDmMessages}
                    safetyFingerprint={activeDmFingerprint}
                    peerHasKey={activeDmPeerHasKey}
                    onClosePanel={() => setDmInfoOpen(false)}
                    onSaveNickname={async (nick) => {
                      await setConversationNickname(profile.uid, activeConversation.id, nick);
                      emitUiHint("Updated", nick ? `Private nickname set to ${nick}.` : "Nickname cleared.");
                    }}
                    onMute={(mutedNext, mutedUntilMs) => {
                      const convId = activeConversation.id;
                      const prevMuted = activeConversation.muted;
                      const prevMutedUntil = activeConversation.mutedUntilMs ?? null;
                      setConversationMutedLocal(convId, mutedNext, mutedUntilMs ?? null);
                      void setConversationMuted(profile.uid, convId, mutedNext, mutedUntilMs ?? null)
                        .then(() => {
                          emitUiHint(
                            mutedNext ? "Notifications muted" : "Notifications unmuted",
                            mutedNext ? "You won't receive alerts for this chat." : "Alerts resumed."
                          );
                        })
                        .catch((err) => {
                          setConversationMutedLocal(convId, prevMuted, prevMutedUntil);
                          emitUiHint(
                            "Action failed",
                            toUserErrorMessage(err, "Could not update mute setting."),
                            "warning"
                          );
                        });
                    }}
                    onToggleBlock={() => {
                      const isBlocked = activeConversation.status === "blocked";
                      const blockedByMe = isBlocked && activeConversation.blockedBy === profile.uid;
                      if (isBlocked && !blockedByMe) {
                        emitUiHint(
                          "Blocked by peer",
                          "Only the person who blocked this chat can unblock it.",
                          "warning"
                        );
                        return;
                      }
                      const action = blockedByMe
                        ? unblockUser(profile.uid, activeConversation.id).then(() => {
                            emitUiHint(
                              "User unblocked",
                              `Send a new friend request to reconnect with @${activeConversation.peerProfile?.username || "User"}.`
                            );
                          })
                        : blockUser(profile.uid, activeConversation.id).then(() => {
                            emitUiHint(
                              "User blocked",
                              `Blocked @${activeConversation.peerProfile?.username || "User"} and removed from your friends list.`
                            );
                          });
                      void action.catch((err) => {
                        emitUiHint(
                          "Action failed",
                          toUserErrorMessage(err, "Could not update block status."),
                          "warning"
                        );
                      });
                    }}
                    onRemoveFriend={() => {
                      void removeFriend(profile.uid, activeConversation.id)
                        .then(() => {
                          emitUiHint("Friend removed", "Removed from your friends list.");
                          navigate({ view: "friends", tab: "all" });
                        })
                        .catch((err) => {
                          emitUiHint(
                            "Action failed",
                            toUserErrorMessage(err, "Could not remove friend."),
                            "warning"
                          );
                        });
                    }}
                    onJumpToMessage={(id) => {
                      setFocusMessageId(id);
                      if (isMobileViewport()) setDmInfoOpen(false);
                    }}
                    onTogglePin={(msg) => {
                      void togglePinDmMessage(
                        profile.uid,
                        activeConversation.id,
                        msg.id,
                        !msg.pinned
                      ).catch((err) => {
                        emitUiHint(
                          "Pin failed",
                          toUserErrorMessage(err, "Could not update pin."),
                          "warning"
                        );
                      });
                    }}
                    onRemoveNote={(msgId) => {
                      void setDmMessageNote(
                        profile.uid,
                        vaultKey,
                        activeConversation.id,
                        msgId,
                        ""
                      ).catch((err) => {
                        emitUiHint(
                          "Note error",
                          toUserErrorMessage(err, "Could not remove note."),
                          "warning"
                        );
                      });
                    }}
                  />
                )
              )}
            </div>
          </div>
        </div>
      </div>

      {(mobileSidebarOpen ||
        (activeView === "me" && savedSpaceOpen) ||
        (activeView === "group" && groupInfoOpen) ||
        (activeView === "dm" && dmInfoOpen)) && (
        <button
          type="button"
          className="dash-mobile-backdrop"
          aria-label="Close panel"
          onClick={() => {
            setMobileSidebarOpen(false);
            if (activeView === "me" && savedSpaceOpen) setSavedSpaceOpen(false);
            if (activeView === "group" && groupInfoOpen) setGroupInfoOpen(false);
            if (activeView === "dm" && dmInfoOpen) setDmInfoOpen(false);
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

      {accountSettingsTab && (
        <AccountSettingsModal
          profile={profile}
          initialTab={accountSettingsTab}
          onClose={() => setAccountSettingsTab(null)}
          onProfileUpdated={(nextProfile) => {
            onProfileUpdated(nextProfile);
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

      {avatarModalOpen && (
        <AvatarCropModal
          currentAvatarUrl={myAvatarUrl}
          displayLabel={displayName}
          onClose={() => setAvatarModalOpen(false)}
          onSave={async (dataUrl) => {
            await updateMyAvatar(
              profile.uid,
              profile.username,
              profile.usernameLower,
              dataUrl
            );
            setMyAvatarUrl(dataUrl);
            emitUiHint(
              dataUrl ? "Avatar updated" : "Avatar removed",
              dataUrl ? "Synced across Desktop & Android." : "Reverted to initial avatar."
            );
          }}
        />
      )}

      {updateModalOpen && (
        <UpdateModal
          currentVersion={appVersion}
          initialInfo={availableUpdate}
          onClose={() => setUpdateModalOpen(false)}
          onUpdateFound={(info) => {
            setAvailableUpdate(info.updateAvailable ? info : null);
          }}
        />
      )}

      {newGroupModalOpen && vaultKey && (
        <NewGroupModal
          friends={conversations}
          onClose={() => setNewGroupModalOpen(false)}
          onOpenDirect={(convId) => {
            setNewGroupModalOpen(false);
            navigate({ view: "dm", tab: friendsTab, conversationId: convId });
          }}
          onCreateGroup={async (memberUids, groupName) => {
            const knownProfiles: Record<string, PublicProfile> = {};
            for (const c of conversations) {
              if (c.peerProfile) knownProfiles[c.peerUid] = c.peerProfile;
            }
            const { id, summary } = await createEncryptedGroup(
              profile.uid,
              vaultKey,
              memberUids,
              groupName,
              knownProfiles
            );
            setGroups((prev) => [summary, ...prev.filter((g) => g.id !== id)]);
            navigate({ view: "group", tab: friendsTab, groupId: id });
          }}
        />
      )}

      {devicesModalOpen && (
        <ConnectedDevicesModal
          onClose={() => setDevicesModalOpen(false)}
          onOpenQrScanner={() => {
            setDevicesModalOpen(false);
            setQrScannerOpen(true);
          }}
        />
      )}

      {qrScannerOpen && (
        <QrScannerModal
          onClose={() => setQrScannerOpen(false)}
          onApproved={(deviceLabel) => {
            setQrScannerOpen(false);
            emitUiHint("Device linked", `Signed in on ${deviceLabel}.`);
          }}
        />
      )}

      {helpModalOpen && (
        <HelpModal
          uid={profile.uid}
          appVersion={appVersion}
          onClose={() => setHelpModalOpen(false)}
        />
      )}

      {blockedModalOpen && (
        <BlockedUsersModal
          myUid={profile.uid}
          conversations={conversations}
          onClose={() => setBlockedModalOpen(false)}
          onUnblock={async (conv) => {
            try {
              await unblockUser(profile.uid, conv.id);
              emitUiHint(
                "Unblocked",
                `@${conv.peerProfile?.username || "User"} unblocked. Send a new friend request to reconnect.`
              );
            } catch {
              const msg = toUserErrorMessage(
                null,
                `Could not unblock @${conv.peerProfile?.username || "User"}. Please try again.`
              );
              emitUiHint("Action failed", msg, "warning");
              throw new Error(msg);
            }
          }}
        />
      )}

      {quickSwitchOpen && (
        <QuickSwitcherModal
          onClose={() => setQuickSwitchOpen(false)}
          entries={(() => {
            const selfEntry: QuickSwitchEntry = {
              id: "me",
              label: selfNickname?.trim() || "Me",
              sublabel: "Saved Space",
              searchKeywords: "me saved space self notes",
              kind: "me",
              avatarUrl: myAvatarUrl,
              pinned: selfPinned,
              onSelect: () => navigate({ view: "me", tab: friendsTab }),
            };
            const mergedThreads: Array<{ sortAt: number; pinned: boolean; entry: QuickSwitchEntry }> = [
              ...conversations
                .filter((c) => !c.hidden && (c.status === "accepted" || c.status === "pending"))
                .map((c) => ({
                  sortAt: c.lastMessageAt || 0,
                  pinned: Boolean(c.pinned),
                  entry: {
                    id: c.id,
                    label: c.nickname?.trim() || c.peerProfile?.username || "User",
                    sublabel:
                      c.status === "pending"
                        ? c.peerProfile?.username
                          ? `@${c.peerProfile.username} · Pending`
                          : "Pending request"
                        : c.peerProfile?.username
                          ? `@${c.peerProfile.username}`
                          : undefined,
                    kind: "dm" as const,
                    avatarUrl: c.peerProfile?.avatarDataUrl ?? null,
                    online: c.status === "accepted" && privacyPrefs.shareLastSeen && c.peerOnline,
                    pinned: Boolean(c.pinned),
                    onSelect: () =>
                      navigate({ view: "dm", tab: friendsTab, conversationId: c.id }),
                  },
                })),
              ...groups.map((g) => ({
                sortAt: g.lastMessageAt || 0,
                pinned: Boolean(groupPrefsById[g.id]?.pinned),
                entry: {
                  id: g.id,
                  label: g.name,
                  sublabel: `${g.memberUids.length} members`,
                  kind: "group" as const,
                  pinned: Boolean(groupPrefsById[g.id]?.pinned),
                  onSelect: () => navigate({ view: "group", tab: friendsTab, groupId: g.id }),
                },
              })),
            ];
            mergedThreads.sort((a, b) => {
              if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
              return b.sortAt - a.sortAt;
            });
            return [selfEntry, ...mergedThreads.map((t) => t.entry)];
          })()}
        />
      )}

      {forwardText !== null && vaultKey && (
        <ForwardModal
          snippet={forwardText}
          onClose={() => setForwardText(null)}
          targets={([
            {
              id: "me",
              label: selfNickname?.trim() || "Me",
              sublabel: "Saved Space",
              kind: "me",
              avatarUrl: myAvatarUrl,
            },
            ...conversations
              .filter((c) => c.status === "accepted" && c.peerHasKey && c.peerProfile?.deleted !== true)
              .map(
                (c): ForwardTarget => ({
                  id: c.id,
                  label: c.nickname?.trim() || c.peerProfile?.username || "User",
                  sublabel: c.peerProfile?.username ? `@${c.peerProfile.username}` : undefined,
                  kind: "dm",
                  avatarUrl: c.peerProfile?.avatarDataUrl ?? null,
                })
              ),
            ...groups
              .filter((g) => Boolean(g.myWrappedKey))
              .map(
                (g): ForwardTarget => ({
                  id: g.id,
                  label: g.name,
                  sublabel: `${g.memberUids.length} members`,
                  kind: "group",
                })
              ),
          ] as ForwardTarget[])}
          onForward={async (target) => {
            try {
              if (target.kind === "me") {
                await handleSendSelfMessage(forwardText, [], undefined, () => undefined);
                emitUiHint("Forwarded", `Sent to ${target.label}.`);
                return;
              }
              if (target.kind === "dm") {
                const conv = conversations.find((c) => c.id === target.id);
                if (!conv) {
                  throw new Error("Conversation is no longer available.");
                }
                await sendDmMessage(profile.uid, vaultKey, conv.peerUid, forwardText, {
                  peerPubKey: conv.peerProfile?.identityPubKey ?? undefined,
                  conversationKnownOpen: true,
                });
                emitUiHint("Forwarded", `Sent to ${target.label}.`);
                return;
              }
              const grp = groups.find((g) => g.id === target.id);
              if (!grp || !grp.myWrappedKey) {
                throw new Error("This group is unavailable right now.");
              }
              await sendGroupMessage(profile.uid, vaultKey, grp, forwardText);
              emitUiHint("Forwarded", `Sent to ${target.label}.`);
            } catch (err) {
              const msg = toUserErrorMessage(err, `Could not forward to ${target.label}.`);
              throw new Error(msg);
            }
          }}
        />
      )}

      {chatMenu && (
        <div
          className="nx-dm-menu-backdrop"
          onClick={() => setChatMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setChatMenu(null);
          }}
        >
          <div
            className="nx-dm-menu"
            role="menu"
            aria-label={`Chat options for ${chatMenu.label}`}
            style={{ left: chatMenu.x, top: chatMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="nx-dm-menu-title">{chatMenu.label}</div>
            <button
              type="button"
              role="menuitem"
              className="nx-dm-menu-item"
              onClick={() =>
                void handleToggleChatPin(
                  chatMenu.kind,
                  chatMenu.id,
                  chatMenu.label,
                  !chatMenu.pinned
                )
              }
            >
              {chatMenu.pinned ? <PinOff size={14} strokeWidth={2} /> : <Pin size={14} strokeWidth={2} />}
              <span>{chatMenu.pinned ? "Unpin chat" : "Pin chat"}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
