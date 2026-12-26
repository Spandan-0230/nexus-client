import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  AtSign,
  Bell,
  BellOff,
  Check,
  CheckCheck,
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
  Menu,
  MessageSquare,
  MessageSquarePlus,
  Mic,
  MicOff,
  Plus,
  Power,
  QrCode,
  Search,
  Settings,
  ShieldCheck,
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
import { ConnectedDevicesModal } from "./ConnectedDevicesModal";
import { DeleteAccountModal } from "./DeleteAccountModal";
import { DownloadsHeaderButton } from "./DownloadsHeaderButton";
import { FriendDmInfoPanel, FriendDmView } from "./FriendDmView";
import { GroupDmView } from "./GroupDmView";
import { NewGroupModal } from "./NewGroupModal";
import { emitUiHint } from "./NotificationToast";
import { QrScannerModal } from "./QrScannerModal";
import { SelfDmInfoPanel, SelfDmView } from "./SelfDmView";
import { UpdateModal } from "./UpdateModal";
import { VaultGatePanel } from "./VaultGatePanel";
import { VaultRecoveryModal } from "./VaultRecoveryModal";
import { WindowControls } from "./WindowTitleBar";
import type { NexusUserProfile } from "../services/authBridge";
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
  declineRequest,
  formatLastSeen,
  getOrCreateConversation,
  lookupUserByUsername,
  publishIdentityPublicKey,
  removeFriend,
  sendFriendRequest,
  setConversationMuted,
  setConversationNickname,
  setDmMessageNote,
  startPresenceHeartbeat,
  subscribeConversations,
  subscribeMyPublicAvatar,
  togglePinDmMessage,
  unblockUser,
  updateMyAvatar,
  type ConversationSummary,
  type DmMessage,
  type PublicProfile,
} from "../services/dmService";
import {
  createEncryptedGroup,
  subscribeGroups,
  type GroupSummary,
} from "../services/groupService";
import type { VaultKeyWrap, VaultMeta, VaultRecoveryMeta } from "../services/e2ee";
import {
  getNotificationPermissionState,
  getNotificationPreferences,
  hasNotificationPermission,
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
  const [minimizeToTray, setMinimizeToTray] = useState(true);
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
  }, [isDesktopTauri]);

  const handleSetCloseBehavior = (tray: boolean) => {
    setMinimizeToTray(tray);
    if (!isDesktopTauri) return;
    void invoke<boolean>("set_minimize_to_tray", { enabled: tray }).catch(() => undefined);
    emitUiHint(
      "Background updated",
      tray ? "Closing minimizes Nexus to the system tray." : "Closing exits Nexus completely."
    );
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
    const link = `https://nexus.chat/u/${profile.username}`;
    void navigator.clipboard?.writeText(link).then(() => {
      setCopiedHandle(true);
      if (handleCopyTimerRef.current !== null) {
        window.clearTimeout(handleCopyTimerRef.current);
      }
      handleCopyTimerRef.current = window.setTimeout(() => setCopiedHandle(false), 1800);
      emitUiHint("Copied", `@${profile.username} handle link copied.`, "info");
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
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [newGroupModalOpen, setNewGroupModalOpen] = useState(false);
  const [activeDmMessages, setActiveDmMessages] = useState<DmMessage[]>([]);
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
        setVaultError(err instanceof Error ? err.message : "Could not inspect encrypted vault.");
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
      void onLogout();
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
        console.warn("[NexusDM] Could not publish E2EE identity key:", err);
      }
    })();
    return () => {
      active = false;
    };
  }, [authVerified, profile.uid, profile.username, profile.usernameLower, vaultKey, vaultStatus]);

  // Clear active DM snapshot metadata when switching conversations or using Back/Forward
  useEffect(() => {
    setActiveDmMessages([]);
    setActiveDmFingerprint(null);
    setActiveDmPeerHasKey(true);
  }, [activeConversationId]);

  // Real-time Firestore listener for encrypted self-messages once vault key is unlocked
  // Register device session heartbeat & auto-logout if revoked from another device
  useEffect(() => {
    if (!authVerified || !profile.uid) return;
    return startDeviceSessionHeartbeat(() => {
      emitUiHint("Session revoked", "This device was disconnected from another device.", "warning");
      void onLogout();
    });
  }, [authVerified, profile.uid, onLogout]);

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
      return;
    }
    const unsub = subscribeConversations(
      profile.uid,
      vaultKey,
      (convs) => {
        setConversations(convs);
      },
      (errMsg) => {
        emitUiHint("Sync warning", errMsg, "warning");
      },
      (nick) => {
        setSelfNickname(nick);
      }
    );
    const unsubAvatar = subscribeMyPublicAvatar(profile.uid, setMyAvatarUrl);
    return () => {
      unsub();
      unsubAvatar();
    };
  }, [authVerified, profile.uid, vaultStatus, vaultKey]);

  const navigate = useCallback((entry: NavEntry) => {
    const current = currentNavRef.current;
    const same =
      current.view === entry.view &&
      current.tab === entry.tab &&
      (current.view !== "dm" ||
        entry.view !== "dm" ||
        current.conversationId === entry.conversationId);

    setMobileSidebarOpen(false);
    if (same) return;

    setNavState((prev) => {
      const prevCurrent = prev.history[prev.index] ?? { view: "friends", tab: "online" };
      const prevSame =
        prevCurrent.view === entry.view &&
        prevCurrent.tab === entry.tab &&
        (prevCurrent.view !== "dm" ||
          entry.view !== "dm" ||
          prevCurrent.conversationId === entry.conversationId);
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
        throw new Error("Vault metadata not loaded yet. Please retry.");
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
        setNotifPrefsOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSettingsOpen(false);
        setNotifPrefsOpen(false);
      }
    };
    window.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [settingsOpen]);

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < navHistory.length - 1;

  // Derived friend & DM lists
  const visibleConversations = useMemo(() => {
    return conversations
      .filter((c) => !c.hidden && c.status !== "declined")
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
    () => acceptedFriends.filter((c) => c.peerOnline),
    [acceptedFriends]
  );

  const outgoingPending = useMemo(
    () => visibleConversations.filter((c) => c.status === "pending" && c.initiatorUid === profile.uid),
    [visibleConversations, profile.uid]
  );

  const incomingRequests = useMemo(
    () => visibleConversations.filter((c) => c.status === "pending" && c.recipientUid === profile.uid),
    [visibleConversations, profile.uid]
  );

  // Live E2EE group DM list subscription
  useEffect(() => {
    if (!authVerified || vaultStatus !== "unlocked" || !vaultKey) {
      setGroups([]);
      return;
    }
    return subscribeGroups(profile.uid, vaultKey, setGroups);
  }, [authVerified, profile.uid, vaultStatus, vaultKey]);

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

  const canOfferDirectLookup =
    USERNAME_PATTERN.test(cleanConvoQuery) &&
    cleanConvoQuery !== profile.usernameLower &&
    !visibleConversations.some((c) => c.peerProfile?.usernameLower === cleanConvoQuery);

  const filterFriendsList = useCallback(
    (list: ConversationSummary[]) => {
      const q = friendsSearch.trim().replace(/^@/, "").toLowerCase();
      if (!q) return list;
      return list.filter((c) => (c.peerProfile?.usernameLower || "").includes(q));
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
        } catch (err) {
          setOptimisticSelfMsgs((prev) =>
            prev.map((m) => (m.id === msgId ? { ...m, deliveryStatus: "error" } : m))
          );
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
      } catch (err) {
        setOptimisticSelfMsgs((prev) =>
          prev.map((m) => (m.id === msg.id ? { ...m, deliveryStatus: "error" } : m))
        );
        emitUiHint("Retry failed", err instanceof Error ? err.message : "Could not send message.", "warning");
      }
    },
    [profile.uid, vaultKey]
  );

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
      setOptimisticSelfMsgs((prev) => prev.filter((m) => m.id !== msg.id));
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
        emitUiHint("Could not start chat", err instanceof Error ? err.message : "Try again.", "warning");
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
      emitUiHint("Lookup failed", err instanceof Error ? err.message : "Could not search user.", "warning");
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
      setLookupError(err instanceof Error ? err.message : "Could not look up username.");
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
      setAddFriendNotice(`Request sent to @${res.peer.username}! You can also message them immediately.`);
      navigate({ view: "dm", tab: "pending", conversationId: res.conversationId });
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : "Could not send request.");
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
            "Blocked by OS/WebView settings. In-app toasts & chimes remain active."
          );
          emitUiHint(
            "Notifications blocked",
            "Enable notifications for Nexus in Windows/Android settings.",
            "warning"
          );
        } else if (status === "unsupported") {
          setNotifPermissionGranted(false);
          setNotifPermHint("System alerts unavailable here — in-app toasts stay active.");
          emitUiHint("In-app alerts active", "This desktop runtime uses in-app toasts instead.");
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
            online={conv.peerOnline}
          />
          <div className="dash-friend-row-copy">
            <span className="dash-friend-row-name">
              {label}
              {conv.muted && <BellOff size={11} strokeWidth={2} className="dash-muted-icon" />}
            </span>
            <span className="dash-friend-row-sub">
              {variant === "request"
                ? `@${uname} · Incoming request`
                : variant === "pending"
                  ? `@${uname} · Request pending`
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
                    emitUiHint("Error", e instanceof Error ? e.message : "Could not accept.", "warning")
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
                    emitUiHint("Error", e instanceof Error ? e.message : "Could not decline.", "warning")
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
        : dmInfoOpen;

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

        <div className="dash-topbar-right">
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
            <button type="button" className="dash-icon-btn dash-icon-btn--sq" aria-label="Help" title="Help">
              <HelpCircle size={15} strokeWidth={1.9} />
            </button>
          </div>
          <span className="dash-topbar-divider dash-topbar-divider--tapered" aria-hidden="true" />
          <WindowControls variant="segmented" />
        </div>
      </header>

      {/* Modern Modular Bento Workspace */}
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
                aria-label="Explore workspaces"
                title="Explore workspaces"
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
                  } else if (filteredSidebarConvos.length > 0 && cleanConvoQuery) {
                    navigate({
                      view: "dm",
                      tab: friendsTab,
                      conversationId: filteredSidebarConvos[0].id,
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

                  {showSelfDmRow && (() => {
                    const lastSelf =
                      mergedSelfMessages.length > 0
                        ? mergedSelfMessages[mergedSelfMessages.length - 1]
                        : null;
                    const selfPreview = lastSelf
                      ? lastSelf.text?.trim() ||
                        describeAttachmentListPreview(lastSelf.attachments) ||
                        "Attachment"
                      : "Saved space";
                    const selfTimeMs = lastSelf ? getMessageCreatedMs(lastSelf) : null;
                    const selfTime = selfTimeMs ? formatShortTime(selfTimeMs) : "";
                    return (
                      <button
                        type="button"
                        className={`dash-dm-item dash-dm-item--rich ${activeView === "me" ? "is-active" : ""}`}
                        onClick={() => navigate({ view: "me", tab: friendsTab })}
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
                          </div>
                        </div>
                      </button>
                    );
                  })()}

                  {groups.map((grp) => {
                    const isActive = activeView === "group" && activeGroupId === grp.id;
                    const gPreview = grp.lastMessagePreviewText || `${grp.memberUids.length} members`;
                    return (
                      <button
                        key={grp.id}
                        type="button"
                        className={`dash-dm-item dash-dm-item--rich ${isActive ? "is-active" : ""}`}
                        onClick={() =>
                          navigate({ view: "group", tab: friendsTab, groupId: grp.id })
                        }
                      >
                        <div className={`dash-avatar dash-avatar--sm ${isActive ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}>
                          <Users size={13.5} strokeWidth={2} />
                        </div>
                        <div className="dash-dm-item-col">
                          <div className="dash-dm-item-top">
                            <span className="dash-dm-item-name">{grp.name}</span>
                            {grp.lastMessageAt > 0 && (
                              <span className="dash-dm-item-time">
                                {formatShortTime(grp.lastMessageAt)}
                              </span>
                            )}
                          </div>
                          <div className="dash-dm-item-bottom">
                            <span className="dash-dm-item-preview">{gPreview}</span>
                          </div>
                        </div>
                      </button>
                    );
                  })}

                  {filteredSidebarConvos.map((conv) => {
                    const uname = conv.peerProfile?.username || "User";
                    const label = conv.nickname?.trim() || `@${uname}`;
                    const isActive = activeView === "dm" && activeConversationId === conv.id;
                    const isReq = conv.status === "pending" && conv.recipientUid === profile.uid;
                    const preview =
                      conv.lastMessagePreviewText ||
                      (conv.lastMessageEncrypted ? "Encrypted message" : isReq ? "Message request" : "Start chatting");

                    return (
                      <button
                        key={conv.id}
                        type="button"
                        className={`dash-dm-item dash-dm-item--rich ${isActive ? "is-active" : ""}`}
                        onClick={() =>
                          navigate({ view: "dm", tab: friendsTab, conversationId: conv.id })
                        }
                      >
                        <Avatar
                          label={conv.nickname || uname}
                          src={conv.peerProfile?.avatarDataUrl}
                          className={`dash-avatar dash-avatar--sm ${isActive ? "dash-avatar--on-high" : "dash-avatar--on-black"}`}
                          online={conv.peerOnline}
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
                              conv.lastMessageSenderUid === profile.uid && (
                                <span
                                  className={`dash-dm-sidebar-tick ${
                                    conv.peerLastReadAt >= conv.lastMessageAt
                                      ? "is-read"
                                      : conv.peerLastDeliveredAt >= conv.lastMessageAt
                                        ? "is-delivered"
                                        : "is-sent"
                                  }`}
                                  aria-label={
                                    conv.peerLastReadAt >= conv.lastMessageAt
                                      ? "Read"
                                      : conv.peerLastDeliveredAt >= conv.lastMessageAt
                                        ? "Delivered"
                                        : "Sent"
                                  }
                                >
                                  {conv.peerLastReadAt >= conv.lastMessageAt ||
                                  conv.peerLastDeliveredAt >= conv.lastMessageAt ? (
                                    <CheckCheck size={12} strokeWidth={2.2} />
                                  ) : (
                                    <Check size={11.5} strokeWidth={2.2} />
                                  )}
                                </span>
                              )}
                            <span className="dash-dm-item-preview">{preview}</span>
                            {conv.muted && (
                              <BellOff size={10.5} strokeWidth={2} className="dash-dm-mute-icon" aria-label="Muted" />
                            )}
                            {conv.unreadCount > 0 && !isActive && (
                              <span className="dash-dm-unread-pill">{conv.unreadCount}</span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}

                  {!showSelfDmRow && filteredSidebarConvos.length === 0 && !canOfferDirectLookup && (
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
                    onClick={() => {
                      setSettingsOpen(false);
                      setNotifPrefsOpen(false);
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
                    online
                    ariaLabel="Edit profile picture"
                    onClick={() => setAvatarModalOpen(true)}
                  />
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
                    {muted ? <MicOff size={13.5} strokeWidth={1.9} /> : <Mic size={13.5} strokeWidth={1.9} />}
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
          </aside>
        </div>

        {/* 3 & 4. Main Workspace + Right Context Drawer */}
        <div className="dash-stage-wrap">
          <main className="dash-main">
            {vaultStatus === "needs_setup" ||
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
                      <div className="dash-req-bar-tabs">
                        <button
                          type="button"
                          className="dash-req-tab"
                          onClick={() => navigate({ view: "friends", tab: "requests" })}
                        >
                          <span>Incoming</span>
                          <span className="dash-req-tab-count">{incomingRequests.length}</span>
                        </button>
                        <span className="dash-req-tab-sep" aria-hidden="true">|</span>
                        <button type="button" className="dash-req-tab is-active">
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
                      <div className="dash-req-bar-tabs">
                        <button type="button" className="dash-req-tab is-active">
                          <span>Incoming</span>
                          <span className="dash-req-tab-count">{incomingRequests.length}</span>
                        </button>
                        <span className="dash-req-tab-sep" aria-hidden="true">|</span>
                        <button
                          type="button"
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
                          <div className="dash-avatar dash-avatar--lg dash-avatar--on-card">
                            <span>{lookupResult.username.charAt(0).toUpperCase()}</span>
                          </div>
                          <div className="dash-lookup-card-meta">
                            <h3>@{lookupResult.username}</h3>
                            <span className="dash-lookup-key-status">
                              {lookupResult.identityPubKey ? (
                                <>
                                  <ShieldCheck size={12} strokeWidth={2.2} />
                                  <span>E2EE ready</span>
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
              />
            ) : activeView === "group" && activeGroup && vaultKey ? (
              <GroupDmView
                key={activeGroup.id}
                myUid={profile.uid}
                myDisplayName={displayName}
                myAvatarUrl={myAvatarUrl}
                group={activeGroup}
                vaultKey={vaultKey}
                onBack={() => navigate({ view: "friends", tab: friendsTab })}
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
          >
            <div className="dash-context-drawer-inner">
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
                        <span className="dash-qc-handle-url">nexus.chat/u/{profile.username}</span>
                      </div>
                      <span className="dash-ci-safety-sep" aria-hidden="true" />
                      <button
                        type="button"
                        className="dash-qc-copy-btn"
                        aria-label="Copy invite link"
                        title="Copy handle link"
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
                      emitUiHint("Pin failed", err instanceof Error ? err.message : "Could not update pin.", "warning");
                    })
                  }
                  onRemoveNote={(id) =>
                    void handleSaveNote(id, undefined).catch((err) => {
                      emitUiHint("Note error", err instanceof Error ? err.message : "Could not remove note.", "warning");
                    })
                  }
                />
              ) : (
                activeConversation &&
                vaultKey && (
                  <FriendDmInfoPanel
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
                      setConversationMutedLocal(convId, mutedNext);
                      void setConversationMuted(profile.uid, convId, mutedNext, mutedUntilMs ?? null)
                        .then(() => {
                          emitUiHint(
                            mutedNext ? "Notifications muted" : "Notifications unmuted",
                            mutedNext ? "You won't receive alerts for this chat." : "Alerts resumed."
                          );
                        })
                        .catch((err) => {
                          setConversationMutedLocal(convId, prevMuted);
                          emitUiHint(
                            "Action failed",
                            err instanceof Error ? err.message : "Could not update mute setting.",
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
                        ? unblockUser(profile.uid, activeConversation.id)
                        : blockUser(profile.uid, activeConversation.id);
                      void action.catch((err) => {
                        emitUiHint(
                          "Action failed",
                          err instanceof Error ? err.message : "Could not update block status.",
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
                            err instanceof Error ? err.message : "Could not remove friend.",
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
                          err instanceof Error ? err.message : "Could not update pin.",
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
                          err instanceof Error ? err.message : "Could not remove note.",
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
        (activeView === "dm" && dmInfoOpen)) && (
        <button
          type="button"
          className="dash-mobile-backdrop"
          aria-label="Close panel"
          onClick={() => {
            setMobileSidebarOpen(false);
            if (activeView === "me" && savedSpaceOpen) setSavedSpaceOpen(false);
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
    </div>
  );
}
