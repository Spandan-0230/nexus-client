import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Bell,
  BellOff,
  Check,
  Clock,
  Copy,
  CornerUpLeft,
  Download,
  EyeOff,
  FileText,
  Forward,
  ListChecks,
  Loader2,
  Lock,
  Mic,
  Pencil,
  Pin,
  PinOff,
  Reply,
  RotateCcw,
  Search,
  Smile,
  SmilePlus,
  StickyNote,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import {
  canEditMessage,
  classifyAttachment,
  describeAttachmentListPreview,
  formatFileSize,
  type AttachmentMeta,
  type ReplyRef,
} from "../services/chatSync";
import {
  MAX_DM_TEXT_LENGTH,
  toggleMessageReaction,
  type ConversationSummary,
} from "../services/dmService";
import { isAndroidClient } from "../services/deviceSessionService";
import { startBatchDownload } from "../services/downloadManager";
import { MAX_MEDIA_FILE_BYTES } from "../services/e2ee";
import {
  bumpOutboxRetry,
  enqueueOutboxMessage,
  isOutboxKeyChangedError,
  isPermanentOutboxError,
  listOutboxMessages,
  removeOutboxMessage,
} from "../services/offlineOutbox";
import { setActiveConversationId } from "../services/notificationService";
import {
  isGutterReceiptSymbol,
  usePrivacyPrefs,
  type ReceiptStateKey,
} from "../services/privacyService";
import {
  clearGroupTypingState,
  deleteGroupMessage,
  editGroupMessage,
  healStaleGroupPreview,
  markGroupRead,
  renameGroup,
  sendGroupMessage,
  setGroupMessageNote,
  setGroupMuted,
  setGroupTypingState,
  subscribeGroupMessages,
  subscribeGroupNotes,
  subscribeGroupPrefs,
  togglePinGroupMessage,
  uploadEncryptedGroupMedia,
  type GroupMessage,
  type GroupPrefs,
  type GroupSummary,
} from "../services/groupService";
import { AttachMenuButton } from "./AttachMenuButton";
import { MessageAttachments } from "./AttachmentPreview";
import { Avatar } from "./Avatar";
import { EmojiPicker } from "./EmojiPicker";
import { ImageUploadModal, type ImageUploadDraftItem } from "./ImageUploadModal";
import { MessageGestureItem, type MessageMenuCoords } from "./MessageGestureItem";
import { MessageReactionsBar, QuickReactStrip, useThreadReactions } from "./MessageReactions";
import { MultiSelectBar } from "./MultiSelectBar";
import { emitUiHint } from "./NotificationToast";
import { GroupReceiptPopoverContent, ReceiptMark } from "./ReceiptMark";
import { RichMessageBody } from "./RichMessageBody";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

export interface GroupPreviewOverride {
  msgId: string | null;
  text: string | null;
  at: number;
  senderUid: string | null;
}

interface GroupDmViewProps {
  myUid: string;
  myDisplayName: string;
  myAvatarUrl?: string | null;
  group: GroupSummary;
  vaultKey: CryptoKey;
  friends?: ConversationSummary[];
  infoPanelOpen?: boolean;
  onToggleInfoPanel?: () => void;
  onMessagesSnapshot?: (msgs: GroupMessage[]) => void;
  focusMessageId?: string | null;
  onFocusHandled?: () => void;
  onForward?: (text: string) => void;
  onBack?: () => void;
  onLatestMessageSync?: (groupId: string, latest: GroupPreviewOverride) => void;
}

interface PendingFile {
  id: string;
  file: File;
  kind: AttachmentMeta["kind"];
  previewUrl?: string;
  spoiler?: boolean;
  alt?: string;
  reviewed?: boolean;
}

interface MenuState {
  msg: GroupMessage;
  x: number;
  y: number;
  asSheet: boolean;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;
const TYPING_STALE_MS = 6500;
const INITIAL_VISIBLE_MSGS = 120;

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

function isCompactViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
}

function isSyncedMsg(msg: GroupMessage): boolean {
  return (msg.deliveryStatus ?? "synced") === "synced" && !msg.id.startsWith("opt-");
}

function formatDateDivider(ms: number): string | null {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startToday - startTarget) / (24 * 60 * 60 * 1000));
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}

function getDateKey(ms: number): string | null {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function GroupDmView({
  myUid,
  myDisplayName,
  myAvatarUrl,
  group,
  vaultKey,
  friends = [],
  infoPanelOpen = false,
  onToggleInfoPanel,
  onMessagesSnapshot,
  focusMessageId = null,
  onFocusHandled,
  onForward,
  onBack,
  onLatestMessageSync,
}: GroupDmViewProps) {
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [optimisticMsgs, setOptimisticMsgs] = useState<GroupMessage[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [prefs, setPrefs] = useState<GroupPrefs>({ muted: false, mutedUntilMs: null });
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [imageModal, setImageModal] = useState<{
    mode: "confirm" | "edit";
    items: ImageUploadDraftItem[];
    initialIndex: number;
  } | null>(null);
  const [uploadState, setUploadState] = useState<{ label: string; pct: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ReplyRef | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [noteEditingId, setNoteEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<MenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<GroupMessage | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_MSGS);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reactPopId, setReactPopId] = useState<string | null>(null);
  const [openReceiptId, setOpenReceiptId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const privacyPrefs = usePrivacyPrefs();
  const prefsRef = useRef<GroupPrefs | null>(prefs);
  prefsRef.current = prefs;

  const optimisticRef = useRef<GroupMessage[]>([]);
  optimisticRef.current = optimisticMsgs;
  const groupRef = useRef<GroupSummary>(group);
  groupRef.current = group;
  const onLatestMessageSyncRef = useRef(onLatestMessageSync);
  onLatestMessageSyncRef.current = onLatestMessageSync;
  const onMessagesSnapshotRef = useRef(onMessagesSnapshot);
  onMessagesSnapshotRef.current = onMessagesSnapshot;
  const highlightTimerRef = useRef<number | null>(null);
  const inFlightGroupRetryRef = useRef<Set<string>>(new Set());

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(group.name);
  const [muteOpen, setMuteOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "pinned" | "notes">("all");

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const reactPopRef = useRef<HTMLDivElement | null>(null);
  const muteWrapRef = useRef<HTMLDivElement | null>(null);
  const receiptPopWrapRef = useRef<HTMLSpanElement | null>(null);
  const dragDepthRef = useRef(0);
  const pendingFilesRef = useRef<PendingFile[]>([]);
  pendingFilesRef.current = pendingFiles;
  const lastReadRef = useRef(0);
  const latestMsgMsRef = useRef(0);
  const groupLoadErrorRef = useRef(false);
  const uploadingRef = useRef(false);
  const readReceiptsEnabledRef = useRef(privacyPrefs.readReceiptsEnabled);
  readReceiptsEnabledRef.current = privacyPrefs.readReceiptsEnabled;
  const renameHandledRef = useRef(false);
  const prevTailIdRef = useRef<string | null>(null);
  const prevTypingCountRef = useRef(0);
  const scrollRestoreRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  const isCreator = group.creatorUid === myUid;
  const isMutedNow =
    prefs.muted && (prefs.mutedUntilMs === null || nowMs < prefs.mutedUntilMs);

  const wrappedKeySig = group.myWrappedKey
    ? `${group.myWrappedKey.fromUid}:${group.myWrappedKey.iv}:${group.myWrappedKey.ct}`
    : "";

  const handleCloseEmoji = useCallback(() => setEmojiOpen(false), []);

  const reportMutationError = useCallback((title: string, err: unknown, fallback: string) => {
    const friendly = toUserErrorMessage(err, fallback);
    setActionError(friendly);
    emitUiHint(title, friendly, "warning");
  }, []);

  const clearTyping = useCallback(
    (targetGroupId?: string) => {
      clearGroupTypingState(myUid, targetGroupId ?? groupRef.current.id);
    },
    [myUid]
  );

  const notifyTyping = useCallback(
    (hasText: boolean) => {
      if (!hasText) {
        clearGroupTypingState(myUid, groupRef.current.id);
        return;
      }
      if (!privacyPrefs.typingIndicatorsEnabled) return;
      setGroupTypingState(myUid, groupRef.current.id, true);
    },
    [myUid, privacyPrefs.typingIndicatorsEnabled]
  );

  useEffect(() => {
    setRenameDraft(group.name);
  }, [group.name]);

  // Periodic clock tick for live 15m edit expiry
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  // Exact timer for timed-mute expiry re-render
  useEffect(() => {
    if (!prefs.muted || prefs.mutedUntilMs === null) return;
    const remaining = prefs.mutedUntilMs - Date.now();
    if (remaining <= 0) {
      setNowMs(Date.now());
      return;
    }
    const timer = window.setTimeout(
      () => setNowMs(Date.now()),
      Math.min(2_147_000_000, remaining + 100)
    );
    return () => window.clearTimeout(timer);
  }, [prefs.muted, prefs.mutedUntilMs]);

  // Exact timer for stale typing expiry (6.5s) even without a new Firestore snapshot
  useEffect(() => {
    const memberSet = new Set(group.memberUids);
    const now = Date.now();
    let earliestExpiry = Infinity;
    for (const [uid, ts] of Object.entries(group.typing ?? {})) {
      if (uid === myUid || !memberSet.has(uid) || typeof ts !== "number" || ts <= 0) continue;
      const expiry = ts + TYPING_STALE_MS;
      if (expiry > now && expiry < earliestExpiry) earliestExpiry = expiry;
    }
    if (!Number.isFinite(earliestExpiry)) return;
    const timer = window.setTimeout(
      () => setNowMs(Date.now()),
      Math.max(50, earliestExpiry - now + 50)
    );
    return () => window.clearTimeout(timer);
  }, [group.typing, group.memberUids, myUid]);

  // Auto-grow composer textarea
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 130)}px`;
  }, [draft]);

  useEffect(() => {
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (openReceiptId || muteOpen || menuState || pendingDelete) {
        e.stopPropagation();
      }
      setOpenReceiptId(null);
      setMuteOpen(false);
      setMenuState(null);
      setPendingDelete(null);
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [openReceiptId, muteOpen, menuState, pendingDelete]);

  useEffect(() => {
    if (!muteOpen) return;
    const onDown = (e: PointerEvent) => {
      if (muteWrapRef.current && muteWrapRef.current.contains(e.target as Node)) return;
      setMuteOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [muteOpen]);

  useEffect(() => {
    if (!openReceiptId) return;
    const onDown = (e: PointerEvent) => {
      if (receiptPopWrapRef.current && receiptPopWrapRef.current.contains(e.target as Node)) return;
      setOpenReceiptId(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [openReceiptId]);

  useEffect(() => {
    setError(null);
    setActionError(null);
    setSelectMode(false);
    setSelectedIds(new Set());
    setReactPopId(null);
    setOpenReceiptId(null);
    setPendingDelete(null);
    setHighlightedId(null);
    setRenaming(false);
    setVisibleLimit(INITIAL_VISIBLE_MSGS);
    setPrefs({ muted: false, mutedUntilMs: null });
    prefsRef.current = { muted: false, mutedUntilMs: null };
    lastReadRef.current = 0;
    latestMsgMsRef.current = 0;
    prevTailIdRef.current = null;
    prevTypingCountRef.current = 0;
    scrollRestoreRef.current = null;
  }, [group.id]);

  // Clear typing on unmount / group switch
  useEffect(() => {
    const gid = group.id;
    return () => {
      clearTyping(gid);
    };
  }, [group.id, clearTyping]);

  // Mark group read when tab/app returns to foreground, gains focus, reconnects, or resumes on Android.
  useEffect(() => {
    const syncReadIfNeeded = () => {
      const isVisible = !document.hidden && document.visibilityState === "visible";
      const isFocused =
        isVisible && (isAndroidClient() || typeof document.hasFocus !== "function" || document.hasFocus());
      if (!isFocused || latestMsgMsRef.current <= 0) return;
      const g = groupRef.current;
      const myServerRead = privacyPrefs.readReceiptsEnabled
        ? (g.lastReadAt?.[myUid] ?? 0)
        : (prefsRef.current?.lastSeenAt ?? 0);
      const readWatermark = Math.max(lastReadRef.current, myServerRead);
      if (latestMsgMsRef.current > readWatermark) {
        lastReadRef.current = latestMsgMsRef.current;
        markGroupRead(myUid, group.id, latestMsgMsRef.current, g.lastDeliveredAt?.[myUid] ?? 0);
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearTyping();
        return;
      }
      syncReadIfNeeded();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", syncReadIfNeeded);
    window.addEventListener("online", syncReadIfNeeded);
    window.addEventListener("nexus-app-resume", syncReadIfNeeded);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", syncReadIfNeeded);
      window.removeEventListener("online", syncReadIfNeeded);
      window.removeEventListener("nexus-app-resume", syncReadIfNeeded);
    };
  }, [myUid, group.id, privacyPrefs.readReceiptsEnabled, clearTyping]);

  // Hydrate encrypted offline outbox for this group & auto-retry on reconnect.
  useEffect(() => {
    let alive = true;
    let backoffTimer: number | null = null;
    const retryGroupOutbox = async () => {
      const saved = await listOutboxMessages(myUid, vaultKey, {
        kind: "group",
        threadId: group.id,
      });
      if (!alive || saved.length === 0) return;
      setOptimisticMsgs((prev) => {
        const known = new Set(prev.map((m) => m.id));
        const added: GroupMessage[] = saved
          .filter((s) => !known.has(s.id))
          .map((s) => ({
            id: s.id,
            groupId: group.id,
            authorUid: myUid,
            text: s.text,
            timestamp: s.timestamp,
            createdAtMs: s.createdAtMs,
            replyTo: s.replyTo,
            deliveryStatus: "error",
          }));
        return added.length > 0 ? [...prev, ...added] : prev;
      });
      if (navigator.onLine) {
        const now = Date.now();
        let nextDueMs = Infinity;
        for (const item of saved) {
          if (inFlightGroupRetryRef.current.has(item.id)) continue;
          if (item.nextRetryAtMs && now < item.nextRetryAtMs) {
            nextDueMs = Math.min(nextDueMs, item.nextRetryAtMs);
            continue;
          }
          inFlightGroupRetryRef.current.add(item.id);
          try {
            await sendGroupMessage(
              myUid,
              vaultKey,
              groupRef.current,
              item.text,
              item.replyTo,
              (opt) => {
                setOptimisticMsgs((prev) => [
                  ...prev.filter((x) => x.id !== opt.id),
                  { ...opt, deliveryStatus: "sending" },
                ]);
              },
              undefined,
              {
                clientMessageId: item.id,
                isRetry: true,
                createdAtMs: item.createdAtMs,
                timestamp: item.timestamp,
              }
            );
            await removeOutboxMessage(myUid, item.id).catch(() => undefined);
            setOptimisticMsgs((prev) => prev.filter((x) => x.id !== item.id));
          } catch (err) {
            if (isPermanentOutboxError(err)) {
              await removeOutboxMessage(myUid, item.id).catch(() => undefined);
              setOptimisticMsgs((prev) => prev.filter((x) => x.id !== item.id));
            } else if (!isOutboxKeyChangedError(err)) {
              const keep = await bumpOutboxRetry(myUid, vaultKey, item).catch(() => false);
              if (keep) {
                const retryDelay = Math.min(5 * 60_000, 1_500 * Math.pow(2, item.retryCount ?? 0));
                nextDueMs = Math.min(nextDueMs, Date.now() + retryDelay);
              }
              setOptimisticMsgs((prev) =>
                prev.map((x) => (x.id === item.id ? { ...x, deliveryStatus: "error" } : x))
              );
            } else {
              setOptimisticMsgs((prev) =>
                prev.map((x) => (x.id === item.id ? { ...x, deliveryStatus: "error" } : x))
              );
            }
          } finally {
            inFlightGroupRetryRef.current.delete(item.id);
          }
        }
        if (alive && Number.isFinite(nextDueMs)) {
          if (backoffTimer !== null) window.clearTimeout(backoffTimer);
          backoffTimer = window.setTimeout(() => {
            backoffTimer = null;
            if (alive) void retryGroupOutbox();
          }, Math.max(250, nextDueMs - Date.now()));
        }
      }
    };
    void retryGroupOutbox();
    const onOnline = () => {
      void retryGroupOutbox();
    };
    window.addEventListener("online", onOnline);
    return () => {
      alive = false;
      if (backoffTimer !== null) window.clearTimeout(backoffTimer);
      window.removeEventListener("online", onOnline);
    };
  }, [myUid, vaultKey, group.id]);

  // Keep hover reaction popover open while interacting with it (pointerdown works on desktop & touch)
  useEffect(() => {
    if (!reactPopId) return;
    const onDown = (e: PointerEvent) => {
      if (reactPopRef.current && reactPopRef.current.contains(e.target as Node)) return;
      setReactPopId(null);
    };
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setReactPopId(null);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onEsc, true);
    };
  }, [reactPopId]);

  // Desktop right-click menu outside-click / resize / Escape handler
  useEffect(() => {
    if (!menuState) return;
    const close = () => setMenuState(null);
    const handleDown = (e: PointerEvent) => {
      if (
        !menuState.asSheet &&
        contextMenuRef.current &&
        !contextMenuRef.current.contains(e.target as Node)
      ) {
        setMenuState(null);
      }
    };
    const handleEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuState(null);
      }
    };
    window.addEventListener("pointerdown", handleDown);
    window.addEventListener("keydown", handleEsc, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", handleDown);
      window.removeEventListener("keydown", handleEsc, true);
      window.removeEventListener("resize", close);
    };
  }, [menuState]);

  useEffect(() => {
    setActiveConversationId(group.id);
    return () => setActiveConversationId(null);
  }, [group.id]);

  // Subscribe to group prefs & private notes
  useEffect(() => {
    const unsubPrefs = subscribeGroupPrefs(myUid, group.id, setPrefs);
    const unsubNotes = subscribeGroupNotes(myUid, vaultKey, group.id, setNotes);
    return () => {
      unsubPrefs();
      unsubNotes();
    };
  }, [myUid, vaultKey, group.id]);

  // Subscribe to group messages (keyed on wrappedKeySig so late-arriving keys trigger subscription
  // without churning on unrelated typing/read/metadata snapshots).
  const pendingJumpIdRef = useRef<string | null>(null);
  const [groupMsgsLoaded, setGroupMsgsLoaded] = useState(false);

  useEffect(() => {
    setError(null);
    setGroupMsgsLoaded(false);
    groupLoadErrorRef.current = false;
    const unsubMsgs = subscribeGroupMessages(
      myUid,
      vaultKey,
      groupRef.current,
      (list) => {
        setGroupMsgsLoaded(true);
        setMessages(list);
        if (groupLoadErrorRef.current) {
          groupLoadErrorRef.current = false;
          setError(null);
        }
        const confirmed = new Set(list.map((m) => m.id));
        const confirmedOutboxIds: string[] = [];
        setOptimisticMsgs((prev) => {
          const remaining: GroupMessage[] = [];
          for (const o of prev) {
            if (confirmed.has(o.id)) {
              confirmedOutboxIds.push(o.id);
            } else {
              remaining.push(o);
            }
          }
          return remaining.length === prev.length ? prev : remaining;
        });
        for (const oid of confirmedOutboxIds) {
          void removeOutboxMessage(myUid, oid).catch(() => undefined);
        }
        const curGroup = groupRef.current;
        const newestMsg = list.length > 0 ? list[list.length - 1] : null;
        if (curGroup.myWrappedKey && !groupLoadErrorRef.current && !list.some((m) => m.deliveryStatus === "sending")) {
          onLatestMessageSyncRef.current?.(group.id, {
            msgId: newestMsg ? newestMsg.id : null,
            text: newestMsg
              ? newestMsg.text.trim()
                ? newestMsg.text.trim().slice(0, 96)
                : newestMsg.attachments?.length
                  ? describeAttachmentListPreview(newestMsg.attachments)
                  : "Attachment"
              : null,
            at: newestMsg ? newestMsg.createdAtMs : 0,
            senderUid: newestMsg ? newestMsg.authorUid : null,
          });
        }
        if (
          curGroup.myWrappedKey &&
          !groupLoadErrorRef.current &&
          !list.some((m) => m.deliveryStatus === "sending") &&
          curGroup.lastMessageId &&
          !confirmed.has(curGroup.lastMessageId)
        ) {
          void healStaleGroupPreview(
            myUid,
            group.id,
            curGroup.lastMessageId,
            vaultKey,
            curGroup.myWrappedKey
          );
        }
        const lastIncoming = [...list].reverse().find((m) => m.authorUid !== myUid);
        const newestIncomingMs = lastIncoming?.createdAtMs ?? 0;
        if (newestIncomingMs > latestMsgMsRef.current) latestMsgMsRef.current = newestIncomingMs;
        const isVisible = !document.hidden && document.visibilityState === "visible";
        const isFocused =
          isVisible && (isAndroidClient() || typeof document.hasFocus !== "function" || document.hasFocus());
        const myServerRead = readReceiptsEnabledRef.current
          ? (curGroup.lastReadAt?.[myUid] ?? 0)
          : (prefsRef.current?.lastSeenAt ?? 0);
        const readWatermark = Math.max(lastReadRef.current, myServerRead);
        if (newestIncomingMs > readWatermark && isFocused) {
          lastReadRef.current = newestIncomingMs;
          markGroupRead(myUid, group.id, newestIncomingMs, curGroup.lastDeliveredAt?.[myUid] ?? 0);
        }
      },
      (err) => {
        groupLoadErrorRef.current = true;
        setError(toUserErrorMessage(err, "Could not load group messages."));
      }
    );
    return () => {
      unsubMsgs();
    };
  }, [myUid, vaultKey, group.id, wrappedKeySig]);

  useEffect(() => {
    return () => {
      for (const pf of pendingFilesRef.current) {
        if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl);
      }
    };
  }, []);

  const mergedMessages = useMemo(() => {
    const map = new Map<string, GroupMessage>();
    for (const m of messages) {
      map.set(m.id, notes[m.id] ? { ...m, note: notes[m.id] } : m);
    }
    for (const o of optimisticMsgs) {
      if (!map.has(o.id)) map.set(o.id, o);
    }
    return Array.from(map.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }, [messages, optimisticMsgs, notes]);

  useEffect(() => {
    onMessagesSnapshotRef.current?.(mergedMessages);
  }, [mergedMessages]);

  useEffect(() => {
    if (!focusMessageId) return;
    const idx = mergedMessages.findIndex((m) => m.id === focusMessageId);
    if (idx === -1) {
      if (groupMsgsLoaded && !error) {
        onFocusHandled?.();
      }
      return;
    }
    if (searchOpen || filterMode !== "all") {
      setSearchOpen(false);
      setSearchQuery("");
      setFilterMode("all");
    }
    const needed = mergedMessages.length - idx;
    if (needed > visibleLimit) {
      setVisibleLimit(needed + 20);
      return;
    }
    const el = document.getElementById(`grp-msg-${focusMessageId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedId(focusMessageId);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1600);
      onFocusHandled?.();
    }
  }, [focusMessageId, mergedMessages, visibleLimit, searchOpen, filterMode, groupMsgsLoaded, error, onFocusHandled]);

  const jumpToMessage = useCallback(
    (id: string) => {
      const idx = mergedMessages.findIndex((m) => m.id === id);
      if (idx === -1) return;
      let deferred = false;
      if (searchOpen || filterMode !== "all") {
        setSearchOpen(false);
        setSearchQuery("");
        setFilterMode("all");
        deferred = true;
      }
      const needed = mergedMessages.length - idx;
      if (needed > visibleLimit) {
        setVisibleLimit(needed + 20);
        deferred = true;
      }
      if (deferred) {
        pendingJumpIdRef.current = id;
        return;
      }
      const el = document.getElementById(`grp-msg-${id}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        setHighlightedId(id);
        if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1600);
      } else {
        pendingJumpIdRef.current = id;
      }
    },
    [mergedMessages, visibleLimit, searchOpen, filterMode]
  );

  useEffect(() => {
    const id = pendingJumpIdRef.current;
    if (!id) return;
    const el = document.getElementById(`grp-msg-${id}`);
    if (!el) return;
    pendingJumpIdRef.current = null;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(id);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1600);
  }, [mergedMessages, visibleLimit, searchOpen, searchQuery, filterMode]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mergedMessages.filter((m) => {
      if (filterMode === "pinned" && !m.pinned) return false;
      if (filterMode === "notes" && !m.note) return false;
      if (!q) return true;
      return (
        m.text.toLowerCase().includes(q) ||
        (m.note && m.note.toLowerCase().includes(q)) ||
        (m.attachments && m.attachments.some((a) => a.name.toLowerCase().includes(q)))
      );
    });
  }, [mergedMessages, searchQuery, filterMode]);

  const hiddenCount = Math.max(0, filteredMessages.length - visibleLimit);
  const displayMessages = hiddenCount > 0 ? filteredMessages.slice(hiddenCount) : filteredMessages;
  const visibleMsgIds = useMemo(
    () => displayMessages.filter(isSyncedMsg).map((m) => m.id),
    [displayMessages]
  );
  const reactionsByMsg = useThreadReactions("groups", group.id, visibleMsgIds);

  const memberName = useCallback(
    (uid: string): string => {
      if (uid === myUid) return myDisplayName;
      const friend = friends.find((f) => f.peerUid === uid);
      return friend?.nickname?.trim() || group.memberProfiles[uid]?.username || "Member";
    },
    [myUid, myDisplayName, friends, group.memberProfiles]
  );

  const memberAvatar = (uid: string): string | null => {
    if (uid === myUid) return myAvatarUrl ?? null;
    return group.memberProfiles[uid]?.avatarDataUrl ?? null;
  };

  const typingNames = useMemo(() => {
    const memberSet = new Set(group.memberUids);
    return Object.entries(group.typing ?? {})
      .filter(
        ([uid, ts]) =>
          uid !== myUid &&
          memberSet.has(uid) &&
          typeof ts === "number" &&
          ts > 0 &&
          ts <= nowMs + 300_000 &&
          nowMs - ts < TYPING_STALE_MS
      )
      .map(([uid]) => memberName(uid));
  }, [group.typing, group.memberUids, myUid, nowMs, memberName]);

  // Preserve scroll offset when expanding earlier messages
  useLayoutEffect(() => {
    const restore = scrollRestoreRef.current;
    const el = timelineRef.current;
    if (!restore || !el) return;
    el.scrollTop = restore.prevScrollTop + (el.scrollHeight - restore.prevScrollHeight);
    scrollRestoreRef.current = null;
  }, [visibleLimit, displayMessages.length]);

  const tailMsg = mergedMessages.length > 0 ? mergedMessages[mergedMessages.length - 1] : null;
  const tailId = tailMsg?.id ?? null;
  const tailAuthorUid = tailMsg?.authorUid ?? null;

  // Auto-scroll to bottom only on initial load, new trailing message, or typing start (near bottom)
  useEffect(() => {
    const typingCount = privacyPrefs.typingIndicatorsEnabled ? typingNames.length : 0;
    if (searchOpen || filterMode !== "all") {
      prevTailIdRef.current = tailId;
      prevTypingCountRef.current = typingCount;
      return;
    }
    const el = timelineRef.current;
    const isNearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 260;

    if (prevTailIdRef.current === null && tailId !== null) {
      endRef.current?.scrollIntoView({ behavior: "auto" });
    } else if (tailId !== null && tailId !== prevTailIdRef.current) {
      if (tailAuthorUid === myUid || isNearBottom) {
        endRef.current?.scrollIntoView({ behavior: "smooth" });
      }
    } else if (typingCount > prevTypingCountRef.current && isNearBottom) {
      endRef.current?.scrollIntoView({ behavior: "smooth" });
    }

    prevTailIdRef.current = tailId;
    prevTypingCountRef.current = typingCount;
  }, [
    tailId,
    tailAuthorUid,
    myUid,
    typingNames.length,
    privacyPrefs.typingIndicatorsEnabled,
    searchOpen,
    filterMode,
  ]);

  const handleToggleReaction = useCallback(
    async (msg: GroupMessage, emoji: string) => {
      if (!isSyncedMsg(msg)) return;
      const current = reactionsByMsg[msg.id]?.[myUid] ?? [];
      try {
        await toggleMessageReaction("groups", group.id, msg.id, myUid, emoji, current);
      } catch (err) {
        reportMutationError("Reaction failed", err, "Could not update reaction.");
      }
    },
    [group.id, myUid, reactionsByMsg, reportMutationError]
  );

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelectId = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectedMessages = selectMode
    ? filteredMessages.filter((m) => selectedIds.has(m.id))
    : [];

  const deletableSelected = selectedMessages.filter(
    (m) =>
      (m.authorUid === myUid || isCreator) &&
      (isSyncedMsg(m) || (m.authorUid === myUid && m.deliveryStatus === "error"))
  );

  const buildSelectedBundleText = () => {
    if (selectedMessages.length === 1) {
      return (
        selectedMessages[0].text.trim() ||
        (selectedMessages[0].attachments?.map((a) => a.name).join("\n") ?? "")
      );
    }
    return selectedMessages
      .map((m) => {
        const friend = friends.find((f) => f.peerUid === m.authorUid);
        const who =
          m.authorUid === myUid
            ? myDisplayName
            : friend?.nickname?.trim() || group.memberProfiles[m.authorUid]?.username || "Member";
        return `[${m.timestamp}] ${who}: ${m.text.trim() || (m.attachments?.map((a) => a.name).join(", ") ?? "")}`;
      })
      .join("\n");
  };

  const handleBulkCopy = () => {
    const text = buildSelectedBundleText().trim();
    if (!text) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        emitUiHint(
          "Copied",
          `Copied ${selectedMessages.length} message${selectedMessages.length === 1 ? "" : "s"}.`
        );
        exitSelectMode();
      },
      () => emitUiHint("Copy failed", "Could not access clipboard.", "warning")
    );
  };

  const handleBulkForward = () => {
    if (!onForward) return;
    const text = buildSelectedBundleText().trim();
    if (!text) return;
    onForward(text);
    exitSelectMode();
  };

  const handleBulkDelete = async () => {
    if (deletableSelected.length === 0) return;
    setBulkBusy(true);
    let ok = 0;
    let failed = 0;
    try {
      for (const m of deletableSelected) {
        try {
          if (!isSyncedMsg(m)) {
            await removeOutboxMessage(myUid, m.id).catch(() => undefined);
            setOptimisticMsgs((prev) => prev.filter((x) => x.id !== m.id));
            ok += 1;
            continue;
          }
          await deleteGroupMessage(
            myUid,
            group.id,
            m,
            vaultKey,
            groupRef.current.myWrappedKey,
            { isCreator }
          );
          await removeOutboxMessage(myUid, m.id).catch(() => undefined);
          ok += 1;
        } catch {
          failed += 1;
        }
      }
      if (ok > 0 && failed === 0) {
        emitUiHint("Deleted", `Deleted ${ok} message${ok === 1 ? "" : "s"}.`);
      } else if (ok > 0) {
        setActionError(`Deleted ${ok} message${ok === 1 ? "" : "s"}; ${failed} failed.`);
        emitUiHint("Partial delete", `${failed} message${failed === 1 ? "" : "s"} could not be deleted.`, "warning");
      } else {
        reportMutationError("Delete failed", null, "Could not delete selected messages.");
      }
      exitSelectMode();
    } finally {
      setBulkBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    if (!isSyncedMsg(target)) {
      await removeOutboxMessage(myUid, target.id).catch(() => undefined);
      setOptimisticMsgs((prev) => prev.filter((x) => x.id !== target.id));
      return;
    }
    try {
      await deleteGroupMessage(
        myUid,
        group.id,
        target,
        vaultKey,
        groupRef.current.myWrappedKey,
        { isCreator }
      );
      await removeOutboxMessage(myUid, target.id).catch(() => undefined);
    } catch (err) {
      reportMutationError("Delete failed", err, "Could not delete message.");
    }
  };

  const handleTogglePin = async (msg: GroupMessage) => {
    if (!isSyncedMsg(msg)) return;
    try {
      await togglePinGroupMessage(group.id, msg.id, !msg.pinned);
    } catch (err) {
      reportMutationError("Pin failed", err, "Could not update pinned state.");
    }
  };

  const handleSaveNote = async (msgId: string, noteValue: string | undefined) => {
    try {
      await setGroupMessageNote(myUid, vaultKey, group.id, msgId, noteValue);
      setNoteEditingId(null);
      setNoteDraft("");
    } catch (err) {
      reportMutationError("Note failed", err, "Could not save private note.");
    }
  };

  const handleSaveEdit = async (msg: GroupMessage) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    if (trimmed === msg.text.trim()) {
      setEditingId(null);
      setEditDraft("");
      return;
    }
    if (!canEditMessage(msg, Date.now())) {
      reportMutationError("Edit unavailable", null, "Edit window expired (15 minutes).");
      return;
    }
    try {
      await editGroupMessage(myUid, vaultKey, groupRef.current, msg, trimmed);
      setEditingId(null);
      setEditDraft("");
    } catch (err) {
      reportMutationError("Edit failed", err, "Could not edit message.");
    }
  };

  const authorByMsgId = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of mergedMessages) map.set(m.id, m.authorUid);
    return map;
  }, [mergedMessages]);

  const peerMaxDeliveredAt = useMemo(() => {
    const memberSet = new Set(group.memberUids);
    let max = 0;
    for (const [uid, ts] of Object.entries(group.lastDeliveredAt ?? {})) {
      if (uid !== myUid && memberSet.has(uid) && typeof ts === "number" && ts > max) max = ts;
    }
    return max;
  }, [group.lastDeliveredAt, group.memberUids, myUid]);

  const peerMaxReadAt = useMemo(() => {
    const memberSet = new Set(group.memberUids);
    let max = 0;
    for (const [uid, ts] of Object.entries(group.lastReadAt ?? {})) {
      if (uid !== myUid && memberSet.has(uid) && typeof ts === "number" && ts > max) max = ts;
    }
    return max;
  }, [group.lastReadAt, group.memberUids, myUid]);

  const addFiles = (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    const accepted: PendingFile[] = [];
    for (const file of arr) {
      if (file.size <= 0) {
        emitUiHint("Empty file", `"${file.name}" is empty.`, "warning");
        continue;
      }
      if (file.size > MAX_MEDIA_FILE_BYTES) {
        emitUiHint(
          "File too large",
          `"${file.name}" (${formatFileSize(file.size)}) exceeds 10 MB.`,
          "warning"
        );
        continue;
      }
      const { kind } = classifyAttachment(file);
      accepted.push({
        id: `gf-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        file,
        kind,
        previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
        reviewed: kind !== "image",
      });
    }
    if (accepted.length > 0) {
      setPendingFiles((prev) => {
        const combined = [...prev, ...accepted];
        const kept = combined.slice(0, 6);
        for (const dropped of combined.slice(6)) {
          if (dropped.previewUrl) URL.revokeObjectURL(dropped.previewUrl);
        }
        return kept;
      });
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files);
    }
  };

  const insertEmoji = (emoji: string) => {
    const el = inputRef.current;
    if (!el) {
      const next = draft + emoji;
      setDraft(next);
      notifyTyping(next.trim().length > 0);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    const next = (draft.slice(0, start) + emoji + draft.slice(end)).slice(0, MAX_DM_TEXT_LENGTH);
    setDraft(next);
    notifyTyping(next.trim().length > 0);
    requestAnimationFrame(() => {
      el.focus();
      const pos = Math.min(next.length, start + emoji.length);
      el.setSelectionRange(pos, pos);
    });
  };

  const openImageModal = (mode: "confirm" | "edit", clickedId?: string) => {
    const imgs = pendingFiles.filter((p) => p.kind === "image" && p.previewUrl);
    if (imgs.length === 0) return;
    const idx = clickedId ? Math.max(0, imgs.findIndex((p) => p.id === clickedId)) : 0;
    setImageModal({
      mode,
      initialIndex: idx,
      items: imgs.map((p) => ({
        id: p.id,
        file: p.file,
        previewUrl: p.previewUrl!,
        spoiler: Boolean(p.spoiler),
        alt: p.alt || "",
      })),
    });
  };

  const removePending = (id: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
  };

  const formatReceiptTime = (ms: number): string => {
    if (!ms || Number.isNaN(ms)) return "Pending";
    const date = new Date(ms);
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    return date.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const renderGroupReceipt = (
    msg: GroupMessage,
    isRead: boolean,
    isDelivered: boolean,
    placement: "right" | "right-time-only" | "gutter"
  ) => {
    const others = group.memberUids.filter((u) => u !== myUid);
    const readMembers = privacyPrefs.readReceiptsEnabled
      ? others
          .map((uid) => ({ uid, ts: Number(group.lastReadAt?.[uid] ?? 0) }))
          .filter((e) => e.ts >= msg.createdAtMs)
          .sort((a, b) => b.ts - a.ts)
      : [];
    const readSet = new Set(readMembers.map((e) => e.uid));
    const deliveredMembers = others
      .filter((uid) => !readSet.has(uid))
      .map((uid) => ({ uid, ts: Number(group.lastDeliveredAt?.[uid] ?? 0) }))
      .filter((e) => e.ts >= msg.createdAtMs)
      .sort((a, b) => b.ts - a.ts);
    const delSet = new Set(deliveredMembers.map((e) => e.uid));
    const pendingMembers = others.filter((uid) => !readSet.has(uid) && !delSet.has(uid));
    const rcptState: ReceiptStateKey = isRead ? "read" : isDelivered ? "delivered" : "sent";
    const key = placement === "gutter" ? `${msg.id}:gutter` : msg.id;
    const isOpen = openReceiptId === key;
    const stateLabel = isRead ? "Read" : isDelivered ? "Delivered" : "Sent";

    if (placement === "gutter") {
      return (
        <span
          ref={isOpen ? receiptPopWrapRef : undefined}
          className={`dash-dm-gutter-status nx-grp-receipt-wrap is-gutter is-interactive is-${rcptState} ${isOpen ? "is-open" : ""}`}
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          aria-label={`${stateLabel} details`}
          onClick={(e) => {
            e.stopPropagation();
            setOpenReceiptId((cur) => (cur === key ? null : key));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              setOpenReceiptId((cur) => (cur === key ? null : key));
            } else if (e.key === "Escape" && isOpen) {
              e.stopPropagation();
              setOpenReceiptId(null);
            }
          }}
        >
          <ReceiptMark
            state={rcptState}
            config={privacyPrefs.receiptConfig}
            context="gutter"
          />
          <div
            className="nx-grp-receipt-pop is-from-left"
            role="tooltip"
            onClick={(e) => e.stopPropagation()}
          >
            <GroupReceiptPopoverContent
              readReceiptsEnabled={privacyPrefs.readReceiptsEnabled}
              totalOthers={others.length}
              readMembers={readMembers}
              deliveredMembers={deliveredMembers}
              pendingMembers={pendingMembers}
              sentAtMs={msg.createdAtMs}
              receiptConfig={privacyPrefs.receiptConfig}
              memberName={memberName}
              memberAvatar={memberAvatar}
              formatTime={formatReceiptTime}
            />
          </div>
        </span>
      );
    }

    return (
      <span
        ref={isOpen ? receiptPopWrapRef : undefined}
        className={`nx-grp-receipt-wrap nx-grp-status-grouped ${isOpen ? "is-open" : ""}`}
        role="button"
        tabIndex={0}
        aria-expanded={isOpen}
        aria-label={`${stateLabel} info`}
        onClick={(e) => {
          e.stopPropagation();
          setOpenReceiptId((cur) => (cur === key ? null : key));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            setOpenReceiptId((cur) => (cur === key ? null : key));
          } else if (e.key === "Escape" && isOpen) {
            e.stopPropagation();
            setOpenReceiptId(null);
          }
        }}
      >
        <span className="dash-row-time">{msg.timestamp}</span>
        {placement === "right" && (
          <span className={`dash-msg-status is-${rcptState}`}>
            <ReceiptMark
              state={rcptState}
              config={privacyPrefs.receiptConfig}
              context="inline"
              size={12}
            />
          </span>
        )}
        <div className="nx-grp-receipt-pop" role="tooltip" onClick={(e) => e.stopPropagation()}>
          <GroupReceiptPopoverContent
            readReceiptsEnabled={privacyPrefs.readReceiptsEnabled}
            totalOthers={others.length}
            readMembers={readMembers}
            deliveredMembers={deliveredMembers}
            pendingMembers={pendingMembers}
            sentAtMs={msg.createdAtMs}
            receiptConfig={privacyPrefs.receiptConfig}
            memberName={memberName}
            memberAvatar={memberAvatar}
            formatTime={formatReceiptTime}
          />
        </div>
      </span>
    );
  };

  const commitSend = async (
    list: PendingFile[],
    textOverride?: string,
    retryMsg?: GroupMessage
  ) => {
    const rawText = textOverride ?? draft;
    const trimmed = rawText.trim();
    const hasFiles = list.length > 0;
    if (!trimmed && !hasFiles) return;
    if (trimmed.length > MAX_DM_TEXT_LENGTH) {
      setActionError(`Message exceeds ${MAX_DM_TEXT_LENGTH} characters.`);
      return;
    }
    if (!retryMsg && hasFiles && uploadingRef.current) return;

    const prevDraft = rawText;
    const prevReply = replyTarget;
    const reply = retryMsg ? retryMsg.replyTo : (replyTarget ?? undefined);
    if (!retryMsg) {
      setEmojiOpen(false);
      setActionError(null);
      clearTyping();
      if (!hasFiles) {
        setDraft("");
        setReplyTarget(null);
        if (searchOpen || filterMode !== "all") {
          setSearchQuery("");
          setFilterMode("all");
          setSearchOpen(false);
        }
      } else {
        uploadingRef.current = true;
        setUploadState({ label: "Preparing attachment...", pct: 0 });
      }
    }

    const clientMessageId = retryMsg?.id || `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const createdAtMs = retryMsg?.createdAtMs ?? Date.now();
    const timestamp =
      retryMsg?.timestamp ||
      new Date(createdAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (retryMsg) {
      if (inFlightGroupRetryRef.current.has(clientMessageId)) return;
      inFlightGroupRetryRef.current.add(clientMessageId);
    }

    try {
      const attachments: AttachmentMeta[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        setUploadState({
          label: `Encrypting ${item.file.name} (${i + 1}/${list.length})`,
          pct: 0,
        });
        const meta = await uploadEncryptedGroupMedia(
          myUid,
          vaultKey,
          groupRef.current,
          item.file,
          (pct) =>
            setUploadState({
              label: `Encrypting ${item.file.name} (${i + 1}/${list.length})`,
              pct,
            }),
          { spoiler: item.spoiler, alt: item.alt }
        );
        attachments.push(meta);
      }
      await sendGroupMessage(
        myUid,
        vaultKey,
        groupRef.current,
        trimmed,
        reply,
        (opt) => {
          setOptimisticMsgs((prev) => [...prev.filter((x) => x.id !== opt.id), opt]);
        },
        attachments.length > 0 ? attachments : undefined,
        {
          clientMessageId,
          isRetry: Boolean(retryMsg),
          createdAtMs,
          timestamp,
        }
      );
      if (!retryMsg && hasFiles) {
        const sentIds = new Set(list.map((p) => p.id));
        setPendingFiles((prev) => {
          for (const pf of prev) {
            if (sentIds.has(pf.id) && pf.previewUrl) URL.revokeObjectURL(pf.previewUrl);
          }
          return prev.filter((pf) => !sentIds.has(pf.id));
        });
        if (textOverride === undefined) {
          setDraft((cur) => (cur === prevDraft ? "" : cur));
        }
        setReplyTarget((cur) => (cur === prevReply ? null : cur));
        if (searchOpen || filterMode !== "all") {
          setSearchQuery("");
          setFilterMode("all");
          setSearchOpen(false);
        }
      }
      await removeOutboxMessage(myUid, clientMessageId).catch(() => undefined);
      setOptimisticMsgs((prev) => prev.filter((x) => x.id !== clientMessageId));
    } catch (err) {
      const errText = toUserErrorMessage(err, "");
      const isNetworkIssue =
        !navigator.onLine ||
        /network|connection|offline|unavailable|timed out/i.test(errText);
      if (!hasFiles && trimmed && isNetworkIssue) {
        await enqueueOutboxMessage(myUid, vaultKey, {
          id: clientMessageId,
          kind: "group",
          threadId: group.id,
          text: trimmed,
          replyTo: reply,
          createdAtMs,
          timestamp,
        }).catch(() => undefined);
        setOptimisticMsgs((prev) => [
          ...prev.filter((x) => x.id !== clientMessageId),
          {
            id: clientMessageId,
            groupId: group.id,
            authorUid: myUid,
            text: trimmed,
            timestamp,
            createdAtMs,
            replyTo: reply,
            deliveryStatus: "error",
          },
        ]);
        emitUiHint("Queued offline", "Will retry automatically when online.", "warning");
      } else {
        if (isPermanentOutboxError(err)) {
          await removeOutboxMessage(myUid, clientMessageId).catch(() => undefined);
          setOptimisticMsgs((prev) => prev.filter((x) => x.id !== clientMessageId));
        }
        if (!retryMsg && textOverride === undefined) {
          setDraft((cur) => cur || prevDraft);
          setReplyTarget((cur) => cur ?? prevReply);
        }
        reportMutationError(
          "Send failed",
          err,
          "Could not send message. Please try again."
        );
      }
    } finally {
      if (hasFiles) setUploadState(null);
      if (!retryMsg && hasFiles) uploadingRef.current = false;
      if (retryMsg) inFlightGroupRetryRef.current.delete(clientMessageId);
    }
  };

  const triggerSubmit = () => {
    if (uploadState) return;
    if (!draft.trim() && pendingFiles.length === 0) return;
    if (pendingFiles.some((p) => p.kind === "image" && !p.reviewed)) {
      setEmojiOpen(false);
      openImageModal("confirm");
      return;
    }
    void commitSend(pendingFiles);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    triggerSubmit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      triggerSubmit();
    }
  };

  const handleSendVoiceNote = (file: File) => {
    setIsRecording(false);
    if (uploadState) {
      emitUiHint("Upload in progress", "Wait for the current upload to finish before sending a voice message.", "warning");
      return;
    }
    void commitSend(
      [{ id: `gv-${Date.now()}`, file, kind: "audio", reviewed: true }],
      ""
    );
  };

  const handleCopy = (msg: GroupMessage) => {
    const content = msg.text.trim()
      ? msg.text
      : (msg.attachments?.map((a) => a.name).join("\n") ?? "");
    if (!content) return;
    void navigator.clipboard?.writeText(content).then(
      () => {
        setCopiedId(msg.id);
        window.setTimeout(() => setCopiedId((prev) => (prev === msg.id ? null : prev)), 1400);
      },
      () => emitUiHint("Copy failed", "Could not access clipboard.", "warning")
    );
  };

  const handleSaveRename = async () => {
    if (renameHandledRef.current) return;
    renameHandledRef.current = true;
    const clean = renameDraft.trim();
    if (!clean || clean === group.name) {
      setRenaming(false);
      setRenameDraft(group.name);
      return;
    }
    try {
      await renameGroup(group.id, clean);
      setRenaming(false);
      emitUiHint("Group renamed", clean);
    } catch (err) {
      setRenaming(false);
      setRenameDraft(group.name);
      reportMutationError("Rename failed", err, "Could not rename group.");
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };
  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!isDragging && dragDepthRef.current === 0) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };
  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  };

  const groupMediaRef = useMemo(
    () => ({ id: group.id, myWrappedKey: group.myWrappedKey }),
    [group.id, group.myWrappedKey]
  );

  const openMsgMenu = (msg: GroupMessage, coords: MessageMenuCoords) => {
    const asSheet = coords.source === "longpress" || isCompactViewport();
    const menuWidth = 196;
    const menuHeight = 320;
    const x = Math.min(coords.x, window.innerWidth - menuWidth - 10);
    const y = Math.min(coords.y, window.innerHeight - menuHeight - 10);
    setMenuState({ msg, x: Math.max(8, x), y: Math.max(8, y), asSheet });
  };

  const buildSnippet = (m: GroupMessage) =>
    m.text.trim()
      ? m.text.slice(0, 90)
      : m.attachments?.length
        ? describeAttachmentListPreview(m.attachments)
        : "Message";

  const renderMenuItems = (msg: GroupMessage, isSheet: boolean) => {
    const isMine = msg.authorUid === myUid;
    const synced = isSyncedMsg(msg);
    const editable = isMine && synced && canEditMessage(msg, nowMs);
    const itemCls = isSheet ? "dash-sheet-item" : "dash-ctx-item";
    const dangerCls = isSheet
      ? "dash-sheet-item dash-sheet-item--danger"
      : "dash-ctx-item dash-ctx-item--danger";
    const iconSize = isSheet ? 16 : 13.5;

    return (
      <>
        {synced && (
          <>
            <QuickReactStrip
              myEmojis={reactionsByMsg[msg.id]?.[myUid] ?? []}
              compact={!isSheet}
              onToggle={(emoji) => {
                void handleToggleReaction(msg, emoji);
                setMenuState(null);
              }}
            />
            <div className="dash-popover-divider" />
          </>
        )}
        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            setReplyTarget({
              id: msg.id,
              snippet: buildSnippet(msg),
              authorUid: msg.authorUid,
            });
            setMenuState(null);
            inputRef.current?.focus();
          }}
        >
          <Reply size={iconSize} strokeWidth={2} />
          <span>Reply</span>
        </button>
        {onForward && msg.text.trim() && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              onForward(msg.text);
              setMenuState(null);
            }}
          >
            <Forward size={iconSize} strokeWidth={2} />
            <span>Forward</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            handleCopy(msg);
            setMenuState(null);
          }}
        >
          <Copy size={iconSize} strokeWidth={2} />
          <span>Copy</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            setPendingDelete(null);
            setSelectMode(true);
            setSelectedIds(new Set([msg.id]));
            setMenuState(null);
          }}
        >
          <ListChecks size={iconSize} strokeWidth={2} />
          <span>Select</span>
        </button>
        {msg.attachments && msg.attachments.length > 0 && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              void startBatchDownload(msg.attachments!, {
                uid: myUid,
                vaultKey,
                group: groupMediaRef,
              });
              setMenuState(null);
            }}
          >
            <Download size={iconSize} strokeWidth={2} />
            <span>
              {msg.attachments.length > 1
                ? `Download all (${msg.attachments.length})`
                : "Download"}
            </span>
          </button>
        )}
        {synced && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              setNoteEditingId(msg.id);
              setNoteDraft(msg.note || "");
              setMenuState(null);
            }}
          >
            <StickyNote size={iconSize} strokeWidth={2} />
            <span>{msg.note ? "Edit note" : "Add private note"}</span>
          </button>
        )}
        {synced && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              void handleTogglePin(msg);
              setMenuState(null);
            }}
          >
            {msg.pinned ? (
              <PinOff size={iconSize} strokeWidth={2} />
            ) : (
              <Pin size={iconSize} strokeWidth={2} />
            )}
            <span>{msg.pinned ? "Unpin" : "Pin"}</span>
          </button>
        )}
        {editable && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              setEditingId(msg.id);
              setEditDraft(msg.text);
              setMenuState(null);
            }}
          >
            <Pencil size={iconSize} strokeWidth={2} />
            <span>Edit</span>
          </button>
        )}
        {(isMine && synced || (isCreator && synced) || (!synced && isMine)) && (
          <>
            <div className="dash-popover-divider" />
            <button
              type="button"
              role="menuitem"
              className={dangerCls}
              onClick={() => {
                setPendingDelete(msg);
                setMenuState(null);
              }}
            >
              <Trash2 size={iconSize} strokeWidth={2} />
              <span>Delete</span>
            </button>
          </>
        )}
      </>
    );
  };

  const handleSelectCapture = (e: ReactMouseEvent<HTMLDivElement>, msgId: string) => {
    if (!selectMode) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".nx-select-check, .dash-inline-delete-bar")) return;
    e.preventDefault();
    e.stopPropagation();
    toggleSelectId(msgId);
  };

  return (
    <div
      className="dash-dm-view dash-fdm-view"
      onDragEnter={handleDragEnter}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
      }}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="dash-drop-overlay" aria-hidden="true">
          <div className="dash-drop-card">
            <strong>Drop files to encrypt &amp; share in {group.name}</strong>
            <span>Up to 10 MB each</span>
          </div>
        </div>
      )}

      <header className="dash-main-header">
        <div className="dash-main-header-left">
          {onBack && (
            <button
              type="button"
              className="dash-icon-btn dash-fdm-back-mobile"
              onClick={onBack}
              aria-label="Back"
            >
              <ArrowLeft size={16} strokeWidth={2} />
            </button>
          )}
          <span className="dash-group-header-icon" aria-hidden="true">
            <Users size={15} strokeWidth={2} />
          </span>
          <div className="dash-dm-header-titles">
            <div className="dash-dm-header-row">
              {renaming ? (
                <form
                  className="nx-group-rename-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveRename();
                  }}
                >
                  <input
                    autoFocus
                    type="text"
                    className="dash-dm-edit-input"
                    aria-label="Group name"
                    value={renameDraft}
                    maxLength={48}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        renameHandledRef.current = true;
                        setRenaming(false);
                        setRenameDraft(group.name);
                      }
                    }}
                    onBlur={() => void handleSaveRename()}
                  />
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="dash-dm-name-btn"
                    title="Group info & members"
                    onClick={() => onToggleInfoPanel?.()}
                  >
                    <h1 className="dash-headline-md">{group.name}</h1>
                  </button>
                  <button
                    type="button"
                    className="dash-ci-edit-btn"
                    aria-label="Rename group"
                    title="Rename group"
                    onClick={() => {
                      renameHandledRef.current = false;
                      setRenameDraft(group.name);
                      setRenaming(true);
                    }}
                  >
                    <Pencil size={12} strokeWidth={1.9} />
                  </button>
                </>
              )}
            </div>
            <span className="dash-dm-header-sub">
              {privacyPrefs.typingIndicatorsEnabled && typingNames.length > 0
                ? `${typingNames.join(", ")} typing...`
                : `${group.memberUids.length} members`}
            </span>
          </div>
        </div>

        <div className="dash-main-header-right">
          <div className="nx-dl-wrap" ref={muteWrapRef}>
            <button
              type="button"
              className="dash-icon-btn"
              title={isMutedNow ? "Unmute group" : "Mute group"}
              aria-label={isMutedNow ? "Unmute group" : "Mute group"}
              onClick={() => {
                if (isMutedNow) {
                  void setGroupMuted(myUid, group.id, false, null)
                    .then(() => emitUiHint("Unmuted", group.name))
                    .catch((err) =>
                      reportMutationError("Mute failed", err, "Could not update mute settings.")
                    );
                } else {
                  setMuteOpen((v) => !v);
                }
              }}
            >
              {isMutedNow ? (
                <BellOff size={15} strokeWidth={2} />
              ) : (
                <Bell size={15} strokeWidth={2} />
              )}
            </button>
            {muteOpen && (
              <div className="dash-mute-menu nx-group-mute-menu" role="menu" aria-label="Mute duration">
                <div className="dash-mute-menu-head">
                  <span>Mute {group.name}</span>
                  <button
                    type="button"
                    className="dash-icon-btn"
                    aria-label="Close mute menu"
                    onClick={() => setMuteOpen(false)}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                </div>
                {MUTE_OPTIONS.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    role="menuitem"
                    className="dash-popover-btn dash-popover-btn--left"
                    onClick={() => {
                      const until = opt.ms ? Date.now() + opt.ms : null;
                      setMuteOpen(false);
                      void setGroupMuted(myUid, group.id, true, until)
                        .then(() => emitUiHint("Muted", `${group.name} · ${opt.label}`))
                        .catch((err) =>
                          reportMutationError("Mute failed", err, "Could not mute group.")
                        );
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className={`dash-icon-btn ${searchOpen ? "is-active" : ""}`}
            aria-label="Search group messages"
            aria-pressed={searchOpen}
            title="Search"
            onClick={() =>
              setSearchOpen((v) => {
                if (v) {
                  setSearchQuery("");
                  setFilterMode("all");
                }
                return !v;
              })
            }
          >
            <Search size={15} strokeWidth={1.9} />
          </button>

          <button
            type="button"
            className={`dash-icon-btn ${infoPanelOpen ? "is-active" : ""}`}
            onClick={() => onToggleInfoPanel?.()}
            aria-label="Group info and members"
            aria-pressed={infoPanelOpen}
            title="Group info & members"
          >
            <Users size={15} strokeWidth={1.9} />
          </button>
        </div>
      </header>

      {searchOpen && (
        <div className="dash-dm-search-strip">
          <div className="dash-input-box">
            <Search size={13} strokeWidth={2} aria-hidden="true" />
            <input
              type="text"
              autoFocus
              aria-label="Search messages, files, or notes"
              placeholder="Search messages, files, or notes..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setSearchQuery("");
                  setFilterMode("all");
                  setSearchOpen(false);
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="dash-icon-btn"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
          <div className="dash-segmented">
            {(["all", "pinned", "notes"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`dash-seg-tab ${filterMode === mode ? "is-active" : ""}`}
                onClick={() => setFilterMode(mode)}
              >
                {mode === "all" ? "All" : mode === "pinned" ? "Pinned" : "Notes"}
              </button>
            ))}
          </div>
        </div>
      )}

      <div
        ref={timelineRef}
        className="dash-dm-timeline dash-fdm-timeline"
        role="log"
        aria-label={group.name}
      >
        {error && (
          <div className="nx-group-error-banner" role="alert">
            <span>{error}</span>
          </div>
        )}

        {actionError && (
          <div className="nx-group-error-banner" role="alert">
            <span>{actionError}</span>
            <button
              type="button"
              className="dash-icon-btn"
              aria-label="Dismiss error"
              onClick={() => setActionError(null)}
            >
              <X size={12} strokeWidth={2} />
            </button>
          </div>
        )}

        {displayMessages.length === 0 ? (
          <div className="dash-fdm-intro-card">
            <Lock size={14} strokeWidth={1.9} />
            <span>
              {filterMode !== "all" || searchQuery.trim()
                ? "No matching messages."
                : `Encrypted group started with ${group.memberUids.length} members.`}
            </span>
          </div>
        ) : (
          <div className="dash-dm-list">
            {hiddenCount > 0 && (
              <button
                type="button"
                className="nx-load-earlier-btn"
                onClick={() => {
                  const el = timelineRef.current;
                  if (el) {
                    scrollRestoreRef.current = {
                      prevScrollHeight: el.scrollHeight,
                      prevScrollTop: el.scrollTop,
                    };
                  }
                  setVisibleLimit((n) => n + 120);
                }}
              >
                Show earlier messages ({hiddenCount} more)
              </button>
            )}
            {displayMessages.map((msg, idx) => {
              const prev = idx > 0 ? displayMessages[idx - 1] : null;
              const dateKey = getDateKey(msg.createdAtMs);
              const prevDateKey = prev ? getDateKey(prev.createdAtMs) : null;
              const showDateDivider = dateKey !== null && dateKey !== prevDateKey;
              const dateLabel = showDateDivider ? formatDateDivider(msg.createdAtMs) : null;

              const isMine = msg.authorUid === myUid;
              const synced = isSyncedMsg(msg);
              const status = msg.deliveryStatus ?? "synced";
              const isGrouped =
                !showDateDivider &&
                Boolean(prev) &&
                prev!.authorUid === msg.authorUid &&
                !msg.pinned &&
                !prev!.pinned &&
                !msg.replyTo &&
                editingId !== msg.id &&
                noteEditingId !== msg.id &&
                msg.createdAtMs - prev!.createdAtMs < GROUP_WINDOW_MS;
              const editable = isMine && synced && canEditMessage(msg, nowMs);
              const replyUid = msg.replyTo
                ? (msg.replyTo.authorUid ?? authorByMsgId.get(msg.replyTo.id))
                : undefined;
              const isRead =
                isMine &&
                synced &&
                privacyPrefs.readReceiptsEnabled &&
                peerMaxReadAt >= msg.createdAtMs;
              const isDelivered =
                isMine && synced && !isRead && peerMaxDeliveredAt >= msg.createdAtMs;
              const receiptState: ReceiptStateKey = isRead
                ? "read"
                : isDelivered
                  ? "delivered"
                  : "sent";
              const showInGutter =
                isGrouped &&
                isMine &&
                synced &&
                isGutterReceiptSymbol(privacyPrefs.receiptConfig[receiptState].symbol);

              return (
                <div
                  key={msg.id}
                  id={`grp-msg-${msg.id}`}
                  className={`dash-dm-entry-wrap ${highlightedId === msg.id ? "is-highlighted" : ""} ${selectMode ? "is-select-mode" : ""} ${selectedIds.has(msg.id) ? "is-selected" : ""}`}
                  onClickCapture={selectMode ? (e) => handleSelectCapture(e, msg.id) : undefined}
                  onClick={selectMode ? () => toggleSelectId(msg.id) : undefined}
                >
                  {dateLabel && (
                    <div className="dash-dm-date-divider" role="separator">
                      <span>· {dateLabel} ·</span>
                    </div>
                  )}

                  <MessageGestureItem
                    isOwn={isMine}
                    canEdit={editable}
                    disabled={editingId === msg.id || noteEditingId === msg.id || selectMode}
                    onReply={() => {
                      setReplyTarget({
                        id: msg.id,
                        snippet: buildSnippet(msg),
                        authorUid: msg.authorUid,
                      });
                      inputRef.current?.focus();
                    }}
                    onEdit={
                      editable
                        ? () => {
                            setEditingId(msg.id);
                            setEditDraft(msg.text);
                          }
                        : undefined
                    }
                    onEditExpired={() =>
                      emitUiHint(
                        "Edit window expired",
                        "Messages can only be edited within 15 minutes of sending.",
                        "warning"
                      )
                    }
                    onOpenMenu={(coords) => openMsgMenu(msg, coords)}
                  >
                    <div
                      className={`dash-dm-row dash-fdm-flat-row ${isGrouped ? "is-grouped" : ""} ${msg.pinned ? "is-pinned" : ""} ${msg.replyTo ? "has-reply" : ""} ${status === "sending" ? "is-sending" : ""} ${status === "error" ? "is-error" : ""}`}
                    >
                      {msg.replyTo && (
                        <button
                          type="button"
                          className="dash-reply-row"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (msg.replyTo?.id) {
                              jumpToMessage(msg.replyTo.id);
                            }
                          }}
                        >
                          <span className="dash-reply-spline" aria-hidden="true" />
                          <CornerUpLeft size={11} strokeWidth={2} className="dash-reply-arrow" />
                          <span className="dash-reply-label">
                            Replying to <strong>{replyUid ? memberName(replyUid) : "message"}</strong>
                            <span className="dash-reply-dot">·</span>
                            <span className="dash-reply-snippet">{msg.replyTo.snippet}</span>
                          </span>
                        </button>
                      )}

                      <div className="dash-dm-row-main">
                        {selectMode && (
                          <button
                            type="button"
                            className={`nx-select-check ${selectedIds.has(msg.id) ? "is-checked" : ""}`}
                            aria-label={selectedIds.has(msg.id) ? "Deselect message" : "Select message"}
                            aria-pressed={selectedIds.has(msg.id)}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelectId(msg.id);
                            }}
                          >
                            {selectedIds.has(msg.id) && <Check size={11} strokeWidth={3} />}
                          </button>
                        )}
                        {!isGrouped ? (
                          <Avatar
                            src={memberAvatar(msg.authorUid)}
                            label={memberName(msg.authorUid)}
                            className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                          />
                        ) : showInGutter ? (
                          renderGroupReceipt(msg, isRead, isDelivered, "gutter")
                        ) : (
                          <span className="dash-dm-avatar-spacer" aria-hidden="true" />
                        )}

                        <div className={`dash-dm-content ${selectMode ? "nx-select-locked" : ""}`}>
                          {!isGrouped && (
                            <div className="dash-dm-meta-line">
                              <span className="dash-dm-author">{memberName(msg.authorUid)}</span>
                              <span className="dash-dm-time">{msg.timestamp}</span>
                              {msg.editedAt && <span className="dash-dm-edited-meta">(edited)</span>}
                              {msg.pinned && (
                                <span className="dash-dm-pinned-tag">
                                  <Pin size={10} strokeWidth={2} /> Pinned
                                </span>
                              )}
                            </div>
                          )}

                          {editingId === msg.id ? (
                            <div className="dash-dm-edit-box">
                              <textarea
                                className="dash-dm-edit-input"
                                rows={2}
                                maxLength={MAX_DM_TEXT_LENGTH}
                                value={editDraft}
                                onChange={(e) => setEditDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                  if (e.key === "Enter" && !e.shiftKey) {
                                    e.preventDefault();
                                    void handleSaveEdit(msg);
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    setEditingId(null);
                                    setEditDraft("");
                                  }
                                }}
                                autoFocus
                              />
                              <div className="dash-dm-edit-actions">
                                <span className="dash-dm-edit-hint">Enter save · Esc cancel</span>
                                <div className="dash-dm-edit-btns">
                                  <button
                                    type="button"
                                    className="dash-pill-secondary dash-pill-secondary--sm"
                                    onClick={() => {
                                      setEditingId(null);
                                      setEditDraft("");
                                    }}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="dash-primary-pill dash-primary-pill--sm"
                                    disabled={!editDraft.trim()}
                                    onClick={() => void handleSaveEdit(msg)}
                                  >
                                    Save
                                  </button>
                                </div>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="dash-fdm-body-line">
                                <div className="dash-dm-text-wrap dash-fdm-text-wrap">
                                  {msg.text && <RichMessageBody text={msg.text} />}
                                  {isGrouped && msg.editedAt && (
                                    <span className="dash-dm-edited">(edited)</span>
                                  )}
                                </div>
                                {!isMine && isGrouped && (
                                  <span className="dash-dm-gutter-time" aria-hidden="true">
                                    {msg.timestamp}
                                  </span>
                                )}
                                {isMine &&
                                  synced &&
                                  renderGroupReceipt(
                                    msg,
                                    isRead,
                                    isDelivered,
                                    showInGutter ? "right-time-only" : "right"
                                  )}
                                {isMine && status === "sending" && (
                                  <span
                                    className="dash-msg-status dash-msg-status--sending nx-grp-status-grouped"
                                    title="Sending..."
                                    aria-label="Sending"
                                  >
                                    <Clock size={10.5} strokeWidth={2.1} />
                                  </span>
                                )}
                                {isMine && status === "error" && (
                                  <span
                                    className="dash-msg-status dash-msg-status--error nx-grp-status-grouped"
                                    title="Failed to send"
                                    aria-label="Failed to send"
                                  >
                                    <AlertCircle size={11} strokeWidth={2.2} />
                                  </span>
                                )}
                              </div>
                              {isMine && status === "error" && (
                                <button
                                  type="button"
                                  className="dash-msg-retry-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void commitSend([], msg.text, msg);
                                  }}
                                >
                                  <RotateCcw size={11} strokeWidth={2.2} />
                                  <span>Retry</span>
                                </button>
                              )}
                              {msg.attachments && msg.attachments.length > 0 && (
                                <MessageAttachments
                                  uid={myUid}
                                  vaultKey={vaultKey}
                                  attachments={msg.attachments}
                                  group={groupMediaRef}
                                />
                              )}
                            </>
                          )}

                          {noteEditingId === msg.id ? (
                            <div className="dash-note-editor">
                              <div className="dash-note-editor-head">
                                <StickyNote size={11} strokeWidth={2} />
                                <span>Private note (only you see this)</span>
                              </div>
                              <textarea
                                className="dash-dm-edit-input"
                                rows={2}
                                autoFocus
                                maxLength={1000}
                                value={noteDraft}
                                placeholder="Add private note..."
                                aria-label="Private note"
                                onChange={(e) => setNoteDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                  if (e.key === "Enter" && !e.shiftKey) {
                                    e.preventDefault();
                                    void handleSaveNote(msg.id, noteDraft);
                                  } else if (e.key === "Escape") {
                                    setNoteEditingId(null);
                                    setNoteDraft("");
                                  }
                                }}
                              />
                              <div className="dash-dm-edit-btns">
                                {msg.note && (
                                  <button
                                    type="button"
                                    className="dash-pill-secondary dash-pill-secondary--sm dash-note-remove-btn"
                                    onClick={() => void handleSaveNote(msg.id, undefined)}
                                  >
                                    Remove
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="dash-pill-secondary dash-pill-secondary--sm"
                                  onClick={() => {
                                    setNoteEditingId(null);
                                    setNoteDraft("");
                                  }}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="dash-primary-pill dash-primary-pill--sm"
                                  onClick={() => void handleSaveNote(msg.id, noteDraft)}
                                >
                                  Save
                                </button>
                              </div>
                            </div>
                          ) : (
                            msg.note && (
                              <button
                                type="button"
                                className="dash-msg-note-badge"
                                onClick={() => {
                                  setNoteEditingId(msg.id);
                                  setNoteDraft(msg.note || "");
                                }}
                                title="Private note — only visible to you"
                              >
                                <FileText size={12} strokeWidth={1.9} />
                                <span className="dash-msg-note-text">{msg.note}</span>
                              </button>
                            )
                          )}
                          <MessageReactionsBar
                            byUser={reactionsByMsg[msg.id]}
                            myUid={myUid}
                            disabled={!synced}
                            onToggle={(emoji) => void handleToggleReaction(msg, emoji)}
                          />
                        </div>

                        {!selectMode && editingId !== msg.id && (
                          <div
                            className={`dash-kb-toolbar ${reactPopId === msg.id ? "is-react-open" : ""}`}
                            role="toolbar"
                            aria-label="Message actions"
                          >
                            {synced && (
                              <div
                                className="nx-react-add-wrap"
                                ref={reactPopId === msg.id ? reactPopRef : null}
                              >
                                <button
                                  type="button"
                                  className={`dash-kb-react-chip ${reactPopId === msg.id ? "is-active" : ""}`}
                                  title="React"
                                  aria-label="React to message"
                                  aria-expanded={reactPopId === msg.id}
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setReactPopId((cur) => (cur === msg.id ? null : msg.id));
                                  }}
                                >
                                  <SmilePlus size={13} strokeWidth={1.95} />
                                </button>
                                {reactPopId === msg.id && (
                                  <div
                                    className="nx-quick-react-pop is-toolbar"
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <QuickReactStrip
                                      myEmojis={reactionsByMsg[msg.id]?.[myUid] ?? []}
                                      compact
                                      onToggle={(emoji) => {
                                        void handleToggleReaction(msg, emoji);
                                        setReactPopId(null);
                                      }}
                                    />
                                  </div>
                                )}
                              </div>
                            )}
                            <div className="dash-kb-island">
                              <button
                                type="button"
                                className="dash-kb-btn dash-kb-btn--reply"
                                title="Reply"
                                aria-label="Reply to message"
                                onClick={() => {
                                  setReplyTarget({
                                    id: msg.id,
                                    snippet: buildSnippet(msg),
                                    authorUid: msg.authorUid,
                                  });
                                  inputRef.current?.focus();
                                }}
                              >
                                <Reply size={13} strokeWidth={2} />
                                <span>Reply</span>
                              </button>
                              {onForward && msg.text.trim() && (
                                <button
                                  type="button"
                                  className="dash-kb-btn"
                                  title="Forward"
                                  aria-label="Forward message"
                                  onClick={() => onForward(msg.text)}
                                >
                                  <Forward size={13} strokeWidth={2} />
                                </button>
                              )}
                              {msg.attachments && msg.attachments.length > 0 && (
                                <button
                                  type="button"
                                  className="dash-kb-btn"
                                  title={
                                    msg.attachments.length > 1
                                      ? `Download all (${msg.attachments.length})`
                                      : "Download"
                                  }
                                  aria-label={
                                    msg.attachments.length > 1
                                      ? `Download all ${msg.attachments.length} attachments`
                                      : `Download ${msg.attachments[0].name}`
                                  }
                                  onClick={() =>
                                    void startBatchDownload(msg.attachments!, {
                                      uid: myUid,
                                      vaultKey,
                                      group: groupMediaRef,
                                    })
                                  }
                                >
                                  <Download size={13} strokeWidth={2} />
                                </button>
                              )}
                              {editable && (
                                <button
                                  type="button"
                                  className="dash-kb-btn"
                                  title="Edit"
                                  aria-label="Edit message"
                                  onClick={() => {
                                    setEditingId(msg.id);
                                    setEditDraft(msg.text);
                                  }}
                                >
                                  <Pencil size={13} strokeWidth={2} />
                                </button>
                              )}
                              {synced && (
                                <button
                                  type="button"
                                  className="dash-kb-btn"
                                  title="Private note"
                                  aria-label={msg.note ? "Edit private note" : "Add private note"}
                                  onClick={() => {
                                    setNoteEditingId(msg.id);
                                    setNoteDraft(msg.note || "");
                                  }}
                                >
                                  <StickyNote size={13} strokeWidth={2} />
                                </button>
                              )}
                              {synced && (
                                <button
                                  type="button"
                                  className="dash-kb-btn"
                                  title={msg.pinned ? "Unpin" : "Pin"}
                                  aria-label={msg.pinned ? "Unpin message" : "Pin message"}
                                  onClick={() => void handleTogglePin(msg)}
                                >
                                  {msg.pinned ? (
                                    <PinOff size={13} strokeWidth={2} />
                                  ) : (
                                    <Pin size={13} strokeWidth={2} />
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                className="dash-kb-btn"
                                title={copiedId === msg.id ? "Copied" : "Copy"}
                                aria-label="Copy message"
                                onClick={() => handleCopy(msg)}
                              >
                                {copiedId === msg.id ? (
                                  <Check size={13} strokeWidth={2.2} />
                                ) : (
                                  <Copy size={13} strokeWidth={2} />
                                )}
                              </button>
                              <button
                                type="button"
                                className="dash-kb-btn"
                                title="Select"
                                aria-label="Select messages"
                                onClick={() => {
                                  setPendingDelete(null);
                                  setSelectMode(true);
                                  setSelectedIds(new Set([msg.id]));
                                }}
                              >
                                <ListChecks size={13} strokeWidth={1.9} />
                              </button>
                            </div>
                            {(isMine && synced || (isCreator && synced) || (!synced && isMine)) && (
                              <button
                                type="button"
                                className="dash-kb-delete"
                                title="Delete"
                                aria-label="Delete message"
                                onClick={() => setPendingDelete(msg)}
                              >
                                <Trash2 size={13.5} strokeWidth={2} />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </MessageGestureItem>

                  {pendingDelete?.id === msg.id && (
                    <div
                      className="dash-inline-delete-bar"
                      role="alertdialog"
                      aria-label="Confirm delete message"
                    >
                      <span className="dash-inline-delete-label">
                        <span className="dash-inline-delete-dot" aria-hidden="true" />
                        <span>
                          Delete &ldquo;
                          {(pendingDelete.text || pendingDelete.attachments?.[0]?.name || "message").slice(0, 36)}
                          &rdquo;{synced ? " for everyone" : ""}?
                        </span>
                      </span>
                      <div className="dash-inline-delete-actions">
                        <button
                          type="button"
                          className="dash-inline-delete-keep"
                          onClick={() => setPendingDelete(null)}
                        >
                          Keep
                        </button>
                        <button
                          type="button"
                          className="dash-inline-delete-btn"
                          autoFocus
                          onClick={() => void handleConfirmDelete()}
                        >
                          Delete
                        </button>
                      </div>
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
        {selectMode ? (
          <MultiSelectBar
            selectedCount={selectedIds.size}
            deletableCount={deletableSelected.length}
            busy={bulkBusy}
            onCopy={handleBulkCopy}
            onForward={onForward ? handleBulkForward : undefined}
            onDelete={handleBulkDelete}
            onCancel={exitSelectMode}
          />
        ) : (
          <>
            {uploadState && (
              <div className="dash-upload-progress">
                <div className="dash-upload-progress-head">
                  <span>{uploadState.label}</span>
                  <span>{uploadState.pct}%</span>
                </div>
                <div className="dash-upload-track">
                  <div className="dash-upload-fill" style={{ width: `${uploadState.pct}%` }} />
                </div>
              </div>
            )}

            {replyTarget && (
              <div className="dash-composer-reply-bar">
                <div className="dash-composer-reply-info">
                  <Reply size={12} strokeWidth={2} />
                  <span>
                    Replying to{" "}
                    <strong>
                      {replyTarget.authorUid ? memberName(replyTarget.authorUid) : "message"}
                    </strong>
                    : {replyTarget.snippet}
                  </span>
                </div>
                <button
                  type="button"
                  className="dash-icon-btn"
                  aria-label="Cancel reply"
                  onClick={() => setReplyTarget(null)}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            )}

            {pendingFiles.length > 0 && (
              <div className="dash-pending-files">
                {pendingFiles.map((pf) =>
                  pf.previewUrl ? (
                    <div
                      key={pf.id}
                      className="dash-pending-img-tile"
                      title={`${pf.file.name} — Click to edit`}
                      onClick={() => openImageModal("edit", pf.id)}
                    >
                      <img
                        src={pf.previewUrl}
                        alt={pf.file.name}
                        className={`dash-pending-img-preview ${pf.spoiler ? "is-blurred" : ""}`}
                      />
                      {pf.spoiler && (
                        <span className="dash-pending-img-spoiler" aria-label="Spoiler">
                          <EyeOff size={13} strokeWidth={2.2} />
                        </span>
                      )}
                      <button
                        type="button"
                        className="dash-pending-img-x"
                        aria-label={`Remove ${pf.file.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          removePending(pf.id);
                        }}
                      >
                        <X size={11} strokeWidth={2.4} />
                      </button>
                    </div>
                  ) : (
                    <div key={pf.id} className="dash-pending-chip">
                      <span>{pf.file.name}</span>
                      <button
                        type="button"
                        className="dash-icon-btn"
                        aria-label={`Remove ${pf.file.name}`}
                        onClick={() => removePending(pf.id)}
                      >
                        <X size={11} strokeWidth={2} />
                      </button>
                    </div>
                  )
                )}
              </div>
            )}

            <div className="nx-composer-anchor">
              {emojiOpen && (
                <EmojiPicker
                  uid={myUid}
                  onSelect={insertEmoji}
                  onClose={handleCloseEmoji}
                />
              )}

              {isRecording ? (
                <VoiceRecorderBar
                  onSend={handleSendVoiceNote}
                  onCancel={() => setIsRecording(false)}
                  onError={(m) => emitUiHint("Voice error", m, "warning")}
                />
              ) : (
                <form className="dash-dm-composer nx-capsule-composer" onSubmit={handleSubmit}>
                  <AttachMenuButton
                    disabled={Boolean(uploadState)}
                    onAddFiles={addFiles}
                    onError={(m) => emitUiHint("Attachment error", m, "warning")}
                  />
                  <textarea
                    ref={inputRef}
                    rows={1}
                    maxLength={MAX_DM_TEXT_LENGTH}
                    className="dash-dm-composer-input"
                    placeholder={`Message ${group.name}`}
                    aria-label={`Message ${group.name}`}
                    value={draft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraft(val);
                      notifyTyping(val.trim().length > 0);
                    }}
                    onBlur={() => clearTyping()}
                    onKeyDown={handleKeyDown}
                    onPaste={handlePaste}
                  />
                  <div className="nx-composer-trailing">
                    <button
                      type="button"
                      className={`nx-composer-icon-btn ${emojiOpen ? "is-active" : ""}`}
                      aria-label="Insert emoji"
                      aria-expanded={emojiOpen}
                      title="Emoji"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => setEmojiOpen((v) => !v)}
                    >
                      <Smile size={17} strokeWidth={1.9} />
                    </button>
                    <button
                      type="button"
                      className="nx-composer-icon-btn"
                      disabled={Boolean(uploadState)}
                      aria-label="Record voice message"
                      title="Voice message"
                      onClick={() => {
                        setEmojiOpen(false);
                        setIsRecording(true);
                      }}
                    >
                      <Mic size={16.5} strokeWidth={1.9} />
                    </button>
                    <span className="nx-composer-divider" aria-hidden="true" />
                    <button
                      type="submit"
                      className="dash-dm-send-btn"
                      disabled={Boolean(uploadState) || (!draft.trim() && pendingFiles.length === 0)}
                      aria-label="Send message"
                      title="Send (Enter)"
                    >
                      {uploadState ? (
                        <Loader2 size={14} strokeWidth={2.2} className="is-spinning" />
                      ) : (
                        <ArrowUp size={15} strokeWidth={2.3} />
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>

            <div className="dash-e2ee-note">
              <Lock size={11} strokeWidth={2.1} aria-hidden="true" />
              <span>End-to-end encrypted</span>
            </div>
          </>
        )}
      </div>

      {menuState &&
        (menuState.asSheet ? (
          <div
            className="dash-action-sheet-backdrop"
            role="presentation"
            onClick={() => setMenuState(null)}
          >
            <div
              className="dash-action-sheet"
              role="menu"
              aria-label="Message actions"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="dash-sheet-handle" aria-hidden="true" />
              <div className="dash-sheet-preview">{buildSnippet(menuState.msg)}</div>
              <div className="dash-sheet-actions">{renderMenuItems(menuState.msg, true)}</div>
            </div>
          </div>
        ) : (
          <div
            ref={contextMenuRef}
            className="dash-context-menu"
            role="menu"
            aria-label="Message actions"
            style={{ left: menuState.x, top: menuState.y }}
          >
            {renderMenuItems(menuState.msg, false)}
          </div>
        ))}

      {imageModal && (
        <ImageUploadModal
          items={imageModal.items}
          initialIndex={imageModal.initialIndex}
          mode={imageModal.mode}
          onCancel={() => setImageModal(null)}
          onSave={(updated) => {
            const modal = imageModal;
            setImageModal(null);
            const map = new Map(updated.map((u) => [u.id, u]));
            const nextPending = pendingFiles.map((pf) => {
              const u = map.get(pf.id);
              if (!u) return pf;
              return { ...pf, file: u.file, spoiler: u.spoiler, alt: u.alt, reviewed: true };
            });
            setPendingFiles(nextPending);
            if (modal.mode === "confirm") {
              void commitSend(nextPending);
            }
          }}
        />
      )}
    </div>
  );
}
