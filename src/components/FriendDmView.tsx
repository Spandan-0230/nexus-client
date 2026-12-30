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
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Ban,
  Bell,
  BellOff,
  Check,
  Clock,
  Copy,
  CornerUpLeft,
  Download,
  EyeOff,
  File as FileIcon,
  FileText,
  Film,
  Forward,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Lock,
  MessageSquare,
  Mic,
  Music,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Reply,
  RotateCcw,
  Search,
  ShieldCheck,
  Smile,
  SmilePlus,
  StickyNote,
  Trash2,
  UserMinus,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import {
  canEditMessage,
  classifyAttachment,
  describeAttachmentListPreview,
  formatFileSize,
  getEditRemainingMs,
  type AttachmentMeta,
  type ReplyRef,
} from "../services/chatSync";
import {
  acceptRequest,
  blockUser,
  declineRequest,
  deleteDmMessage,
  editDmMessage,
  formatLastSeen,
  healStaleConversationPreview,
  markConversationRead,
  MAX_DM_TEXT_LENGTH,
  sendDmMessage,
  setDmMessageNote,
  setTypingState,
  subscribeConversationMessages,
  toggleMessageReaction,
  togglePinDmMessage,
  trustPeerNewKey,
  unblockUser,
  uploadEncryptedDmMedia,
  type ConversationSummary,
  type DmMessage,
} from "../services/dmService";
import { MessageReactionsBar, QuickReactStrip, useThreadReactions } from "./MessageReactions";
import { MultiSelectBar } from "./MultiSelectBar";
import { startBatchDownload } from "../services/downloadManager";
import { isAndroidClient } from "../services/deviceSessionService";
import { MAX_MEDIA_FILE_BYTES } from "../services/e2ee";
import {
  bumpOutboxRetry,
  clearOutboxThread,
  enqueueOutboxMessage,
  isOutboxKeyChangedError,
  isPermanentOutboxError,
  listOutboxMessages,
  removeOutboxMessage,
} from "../services/offlineOutbox";
import {
  isGutterReceiptSymbol,
  usePrivacyPrefs,
  type ReceiptStateKey,
} from "../services/privacyService";
import {
  setActiveConversationId,
} from "../services/notificationService";
import { MessageAttachments } from "./AttachmentPreview";
import { AttachMenuButton } from "./AttachMenuButton";
import { ImageUploadModal, type ImageUploadDraftItem } from "./ImageUploadModal";
import { Avatar } from "./Avatar";
import { EmojiPicker } from "./EmojiPicker";
import { MessageGestureItem, type MessageMenuCoords } from "./MessageGestureItem";
import { emitUiHint } from "./NotificationToast";
import { FriendReceiptPopoverContent, ReceiptMark } from "./ReceiptMark";
import { RichMessageBody } from "./RichMessageBody";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

interface FriendDmViewProps {
  myUid: string;
  myDisplayName: string;
  myAvatarUrl?: string | null;
  conversation: ConversationSummary;
  vaultKey: CryptoKey;
  infoPanelOpen: boolean;
  onToggleInfoPanel: () => void;
  onConversationClosed?: () => void;
  skipDeleteConfirm: boolean;
  onConfirmSkipDelete: () => void;
  onMessagesSnapshot?: (messages: DmMessage[], safetyFingerprint: string | null, peerHasKey: boolean) => void;
  focusMessageId: string | null;
  onFocusHandled: () => void;
  onForward?: (text: string) => void;
}

interface FriendDmInfoPanelProps {
  myUid: string;
  conversation: ConversationSummary;
  messages: DmMessage[];
  safetyFingerprint: string | null;
  peerHasKey: boolean;
  onSaveNickname?: (nickname: string | null) => Promise<void>;
  onMute: (muted: boolean, mutedUntilMs?: number | null) => void;
  onToggleBlock: () => void;
  onRemoveFriend: () => void;
  onJumpToMessage: (id: string) => void;
  onTogglePin: (msg: DmMessage) => void;
  onRemoveNote: (msgId: string) => void;
  onClosePanel?: () => void;
}

interface MenuState {
  msg: DmMessage;
  x: number;
  y: number;
  asSheet: boolean;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;

function isCompactViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
}

function isConversationVisibleForRead(): boolean {
  if (typeof document === "undefined") return false;
  const isVisible = !document.hidden && document.visibilityState === "visible";
  if (!isVisible) return false;
  if (isAndroidClient()) return true;
  return typeof document.hasFocus !== "function" || document.hasFocus();
}

function isSyncedDmMessage(msg: DmMessage): boolean {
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

function formatEditedTime(editedAt?: number): string {
  if (!editedAt) return "";
  const date = new Date(editedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRemainingEditTime(remainingMs: number): string {
  const totalSecs = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSecs / 60);
  if (mins >= 1) return `${mins}m left`;
  return `${totalSecs}s left`;
}

const RECEIPTS_STORAGE_PREFIX = "nexus_receipts_v2:";
const MAX_STORED_RECEIPTS = 400;

interface StoredReceiptTimes {
  d?: number;
  r?: number;
}

function loadReceiptTimes(myUid: string, convId: string): Record<string, StoredReceiptTimes> {
  try {
    const raw = localStorage.getItem(`${RECEIPTS_STORAGE_PREFIX}${myUid}:${convId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, StoredReceiptTimes>) : {};
  } catch {
    return {};
  }
}

function saveReceiptTimes(myUid: string, convId: string, map: Record<string, StoredReceiptTimes>): void {
  try {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > MAX_STORED_RECEIPTS
        ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_RECEIPTS))
        : map;
    localStorage.setItem(`${RECEIPTS_STORAGE_PREFIX}${myUid}:${convId}`, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors
  }
}

function formatReceiptTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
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

function buildReplySnippet(msg: DmMessage): string {
  const clean = msg.text.replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean;
  if (msg.attachments && msg.attachments.length > 0) {
    return describeAttachmentListPreview(msg.attachments);
  }
  return "Message";
}

function getCopyableDmText(msg: DmMessage): string {
  if (msg.text.trim()) return msg.text;
  if (msg.attachments && msg.attachments.length > 0) {
    return msg.attachments.map((a) => a.name).join("\n");
  }
  return "";
}

export function FriendDmView({
  myUid,
  myDisplayName,
  myAvatarUrl,
  conversation,
  vaultKey,
  infoPanelOpen,
  onToggleInfoPanel,
  onConversationClosed,
  skipDeleteConfirm,
  onConfirmSkipDelete,
  onMessagesSnapshot,
  focusMessageId,
  onFocusHandled,
  onForward,
}: FriendDmViewProps) {
  const [messages, setMessages] = useState<DmMessage[]>([]);
  const [optimisticMsgs, setOptimisticMsgs] = useState<DmMessage[]>([]);
  const [peerHasKey, setPeerHasKey] = useState<boolean>(conversation.peerHasKey);
  const [peerTyping, setPeerTyping] = useState<boolean>(conversation.peerTyping);
  const [peerLastReadAt, setPeerLastReadAt] = useState<number>(conversation.peerLastReadAt);
  const [peerLastDeliveredAt, setPeerLastDeliveredAt] = useState<number>(
    conversation.peerLastDeliveredAt
  );
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [peerKeyChanged, setPeerKeyChanged] = useState<{
    previousFingerprint: string;
    currentFingerprint: string;
  } | null>(null);
  const [trustKeyBusy, setTrustKeyBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [imageModal, setImageModal] = useState<{
    mode: "confirm" | "edit";
    items: ImageUploadDraftItem[];
    initialIndex: number;
  } | null>(null);
  const [uploadState, setUploadState] = useState<{ label: string; pct: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [sendingCount, setSendingCount] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ReplyRef | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "pinned" | "notes">("all");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [noteEditingId, setNoteEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<MenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DmMessage | null>(null);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [receiptTimes, setReceiptTimes] = useState<Record<string, StoredReceiptTimes>>(() =>
    loadReceiptTimes(myUid, conversation.id)
  );

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const loadEarlierAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const reactWrapRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const dragDepthRef = useRef(0);
  const pendingFilesRef = useRef<PendingFile[]>([]);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const inFlightRetryRef = useRef<Set<string>>(new Set());
  const prevCountRef = useRef(0);
  const lastMarkedKeyRef = useRef<string | null>(null);
  const lastMarkedAtRef = useRef<number>(0);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const [openReceiptId, setOpenReceiptId] = useState<string | null>(null);
  const receiptPopWrapRef = useRef<HTMLSpanElement | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(120);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reactPopId, setReactPopId] = useState<string | null>(null);
  const privacyPrefs = usePrivacyPrefs();
  const readReceiptsEnabledRef = useRef(privacyPrefs.readReceiptsEnabled);
  readReceiptsEnabledRef.current = privacyPrefs.readReceiptsEnabled;
  const optimisticMsgsRef = useRef<DmMessage[]>([]);
  optimisticMsgsRef.current = optimisticMsgs;
  pendingFilesRef.current = pendingFiles;
  const onMessagesSnapshotRef = useRef(onMessagesSnapshot);
  onMessagesSnapshotRef.current = onMessagesSnapshot;
  const conversationMetaRef = useRef({
    unreadCount: conversation.unreadCount,
    myLastReadAt: conversation.myLastReadAt,
    myLastDeliveredAt: conversation.myLastDeliveredAt,
    lastMessageAt: conversation.lastMessageAt,
    lastMessageId: conversation.lastMessageId,
  });
  conversationMetaRef.current = {
    unreadCount: conversation.unreadCount,
    myLastReadAt: conversation.myLastReadAt,
    myLastDeliveredAt: conversation.myLastDeliveredAt,
    lastMessageAt: conversation.lastMessageAt,
    lastMessageId: conversation.lastMessageId,
  };

  const peerUsername = conversation.peerProfile?.username || "User";
  const peerLabel = conversation.nickname?.trim() || peerUsername;
  const peerAvatarUrl = conversation.peerProfile?.avatarDataUrl ?? null;
  const isIncomingPending =
    conversation.status === "pending" && conversation.recipientUid === myUid;
  const isOutgoingPending =
    conversation.status === "pending" && conversation.initiatorUid === myUid;
  const isBlocked = conversation.status === "blocked";
  const blockedByMe = isBlocked && conversation.blockedBy === myUid;
  const isDeclined = conversation.status === "declined";

  useEffect(() => {
    if (isBlocked || isDeclined) {
      setMenuState(null);
      setEditingId(null);
      setReactPopId(null);
      setEmojiOpen(false);
    }
  }, [isBlocked, isDeclined]);

  const canSend = !isBlocked && !isDeclined && peerHasKey && !peerKeyChanged;
  const requiresAcceptToDeliver =
    conversation.status === "pending" && !conversation.peerProfile?.allowNonFriendMessages;

  // Purge queued/offline non-friend messages immediately if the conversation transitions to declined/blocked.
  useEffect(() => {
    if (!isBlocked && !isDeclined) return;
    setOptimisticMsgs((prev) => prev.filter((m) => m.deliveryStatus !== "queued"));
    void clearOutboxThread(myUid, vaultKey, "dm", conversation.id).catch(() => undefined);
  }, [isBlocked, isDeclined, myUid, vaultKey, conversation.id]);

  useEffect(() => {
    setVisibleLimit(120);
    setOpenReceiptId(null);
    setSelectMode(false);
    setSelectedIds(new Set());
    setReactPopId(null);
  }, [conversation.id]);

  useEffect(() => {
    if (!openReceiptId) return;
    const onDown = (e: PointerEvent) => {
      if (receiptPopWrapRef.current && receiptPopWrapRef.current.contains(e.target as Node)) return;
      setOpenReceiptId(null);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenReceiptId(null);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [openReceiptId]);

  // Hydrate persistent encrypted offline outbox & auto-flush queued-for-accept/offline msgs.
  useEffect(() => {
    let alive = true;
    const replayDmOutbox = async () => {
      if (!canSend) return;
      const saved = await listOutboxMessages(myUid, vaultKey, {
        kind: "dm",
        threadId: conversation.id,
      });
      if (!alive || saved.length === 0) return;
      const savedIds = new Set(saved.map((s) => s.id));
      setOptimisticMsgs((prev) => {
        let changed = false;
        const updated = prev.map((m) => {
          if (requiresAcceptToDeliver && savedIds.has(m.id) && m.deliveryStatus === "error") {
            changed = true;
            return { ...m, deliveryStatus: "queued" as const };
          }
          return m;
        });
        const known = new Set(prev.map((m) => m.id));
        const added: DmMessage[] = saved
          .filter((s) => !known.has(s.id))
          .map((s) => ({
            id: s.id,
            conversationId: conversation.id,
            authorUid: myUid,
            text: s.text,
            timestamp: s.timestamp,
            createdAtMs: s.createdAtMs,
            pinned: false,
            replyTo: s.replyTo,
            deliveryStatus: requiresAcceptToDeliver ? "queued" : "error",
          }));
        if (added.length > 0) return [...updated, ...added];
        return changed ? updated : prev;
      });
      // Only flush queued/offline messages sequentially once accepted (or peer allows non-friend msgs),
      // honoring each item's exponential backoff nextRetryAtMs.
      if (navigator.onLine && !requiresAcceptToDeliver) {
        const now = Date.now();
        for (const s of saved) {
          if (!alive) break;
          if (s.nextRetryAtMs && s.nextRetryAtMs > now) continue;
          const ok = await dispatchSend(s.text, s.replyTo, s.id, undefined, undefined, {
            createdAtMs: s.createdAtMs,
            timestamp: s.timestamp,
          });
          if (!ok && alive) {
            await bumpOutboxRetry(myUid, vaultKey, s).catch(() => undefined);
          }
        }
      }
    };
    void replayDmOutbox();
    const onOnline = () => {
      if (!canSend) return;
      void replayDmOutbox();
    };
    window.addEventListener("online", onOnline);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
    };
  }, [canSend, requiresAcceptToDeliver, conversation.id, myUid, vaultKey]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  // Register active conversation so notificationService suppresses duplicate toasts
  useEffect(() => {
    lastMarkedKeyRef.current = null;
    lastMarkedAtRef.current = 0;
    setPeerHasKey(conversation.peerHasKey);
    setPeerLastReadAt(conversation.peerLastReadAt);
    setPeerLastDeliveredAt(conversation.peerLastDeliveredAt);
    setReceiptTimes(loadReceiptTimes(myUid, conversation.id));
    setActiveConversationId(conversation.id);
    const tryMarkVisibleRead = () => {
      if (!isConversationVisibleForRead()) {
        return;
      }
      const meta = conversationMetaRef.current;
      const sendReceipts = readReceiptsEnabledRef.current;
      const myReadWatermark = sendReceipts ? meta.myLastReadAt : meta.myLastDeliveredAt;
      if (meta.unreadCount > 0 || meta.lastMessageAt > myReadWatermark) {
        const readAt = meta.lastMessageAt > 0 ? meta.lastMessageAt : undefined;
        if (readAt && readAt <= lastMarkedAtRef.current) {
          return;
        }
        if (readAt) {
          lastMarkedAtRef.current = readAt;
        }
        void markConversationRead(
          myUid,
          conversation.id,
          readAt,
          meta.myLastDeliveredAt
        ).catch((err) => {
          if (readAt && lastMarkedAtRef.current === readAt) {
            lastMarkedAtRef.current = 0;
          }
          if (import.meta.env.DEV) {
            console.warn("[NexusDM] Could not mark conversation read on open/focus:", err);
          }
        });
      }
    };
    tryMarkVisibleRead();
    window.addEventListener("focus", tryMarkVisibleRead);
    document.addEventListener("visibilitychange", tryMarkVisibleRead);
    return () => {
      window.removeEventListener("focus", tryMarkVisibleRead);
      document.removeEventListener("visibilitychange", tryMarkVisibleRead);
      setActiveConversationId(null);
      setTypingState(myUid, conversation.id, false);
    };
  }, [myUid, conversation.id]);

  const initialPeerPubKeyRef = useRef(conversation.peerProfile?.identityPubKey ?? null);
  initialPeerPubKeyRef.current = conversation.peerProfile?.identityPubKey ?? null;

  // Keep peer tick cursors & key presence synced promptly even when summary updates arrive first.
  useEffect(() => {
    setPeerLastReadAt((prev) => Math.max(prev, conversation.peerLastReadAt));
    setPeerLastDeliveredAt((prev) => Math.max(prev, conversation.peerLastDeliveredAt));
    if (conversation.peerHasKey) {
      setPeerHasKey(true);
    }
  }, [conversation.peerLastReadAt, conversation.peerLastDeliveredAt, conversation.peerHasKey]);

  // Live E2EE message subscription
  useEffect(() => {
    setLoading(true);
    setStreamError(null);
    setOptimisticMsgs([]);

    const unsub = subscribeConversationMessages(
      myUid,
      vaultKey,
      conversation.id,
      conversation.peerUid,
      (msgs, meta) => {
        setMessages(msgs);
        setPeerHasKey(meta.peerHasKey);
        setPeerTyping(meta.peerTyping);
        setPeerLastReadAt((prev) => Math.max(prev, meta.peerLastReadAt));
        setPeerLastDeliveredAt((prev) => Math.max(prev, meta.peerLastDeliveredAt));
        setDecryptFailures(meta.decryptFailures);
        setPeerKeyChanged(meta.peerKeyChanged ?? null);
        if (meta.peerHasKey && meta.safetyFingerprint) {
          setStreamError(null);
        }
        setLoading(false);

        // Remove optimistic placeholders that have landed in Firestore (even if previously error/queued)
        const confirmedIds = new Set(msgs.map((m) => m.id));
        const staleOutboxIds = optimisticMsgsRef.current
          .filter(
            (o) =>
              confirmedIds.has(o.id) &&
              (o.deliveryStatus === "error" || o.deliveryStatus === "queued")
          )
          .map((o) => o.id);
        setOptimisticMsgs((prev) => {
          const next = prev.filter((o) => !confirmedIds.has(o.id));
          return next.length === prev.length ? prev : next;
        });
        for (const staleId of staleOutboxIds) {
          void removeOutboxMessage(myUid, staleId);
        }

        // Auto-heal stale sidebar preview when the referenced lastMessageId was deleted earlier
        const convMetaForHeal = conversationMetaRef.current;
        if (
          meta.peerHasKey &&
          meta.safetyFingerprint &&
          meta.decryptFailures === 0 &&
          convMetaForHeal.lastMessageId &&
          !confirmedIds.has(convMetaForHeal.lastMessageId)
        ) {
          void healStaleConversationPreview(
            myUid,
            conversation.id,
            convMetaForHeal.lastMessageId,
            vaultKey,
            conversation.peerUid
          );
        }

        onMessagesSnapshotRef.current?.(msgs, meta.safetyFingerprint, meta.peerHasKey);

        // Mark latest incoming message as read when visible (and focused on desktop)
        // so unfocused desktop windows stay on double grey tick (delivered) until seen.
        const isFocused = isConversationVisibleForRead();
        if (isFocused && msgs.length > 0) {
          const last = msgs[msgs.length - 1];
          if (last.authorUid !== myUid) {
            const markKey = `${conversation.id}:${last.id}`;
            const convMeta = conversationMetaRef.current;
            const myWatermark = readReceiptsEnabledRef.current
              ? convMeta.myLastReadAt
              : convMeta.myLastDeliveredAt;
            const readThreshold = Math.max(myWatermark, lastMarkedAtRef.current);
            const needsMark =
              lastMarkedKeyRef.current !== markKey &&
              (convMeta.unreadCount > 0 || last.createdAtMs > readThreshold);
            if (needsMark) {
              const prevKey = lastMarkedKeyRef.current;
              const prevAt = lastMarkedAtRef.current;
              lastMarkedKeyRef.current = markKey;
              lastMarkedAtRef.current = Math.max(lastMarkedAtRef.current, last.createdAtMs);
              void markConversationRead(
                myUid,
                conversation.id,
                last.createdAtMs,
                convMeta.myLastDeliveredAt
              ).catch((err) => {
                if (lastMarkedKeyRef.current === markKey) {
                  lastMarkedKeyRef.current = prevKey;
                }
                if (lastMarkedAtRef.current === Math.max(prevAt, last.createdAtMs)) {
                  lastMarkedAtRef.current = prevAt;
                }
                if (import.meta.env.DEV) {
                  console.warn("[NexusDM] Could not mark incoming message read:", err);
                }
              });
            }
          }
        }
      },
      (errMsg) => {
        setStreamError(
          toUserErrorMessage(errMsg, "Could not load encrypted messages. Please try again.")
        );
        setLoading(false);
      },
      initialPeerPubKeyRef.current
    );

    return () => unsub();
  }, [myUid, vaultKey, conversation.id, conversation.peerUid]);

  const mergedMessages = useMemo(() => {
    const map = new Map<string, DmMessage>();
    for (const m of messages) map.set(m.id, m);
    for (const o of optimisticMsgs) {
      if (!map.has(o.id)) map.set(o.id, o);
    }
    return Array.from(map.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }, [messages, optimisticMsgs]);

  // Persist the recipient's true server-synced delivered/read timestamps (never sender Date.now()).
  useEffect(() => {
    if (loading) return;
    let changed = false;
    const next = { ...receiptTimes };
    for (const msg of mergedMessages) {
      if (msg.authorUid !== myUid) continue;
      if ((msg.deliveryStatus ?? "synced") !== "synced") continue;
      const read = privacyPrefs.readReceiptsEnabled && peerLastReadAt >= msg.createdAtMs;
      const delivered = peerLastDeliveredAt >= msg.createdAtMs;
      if (!delivered && !read) continue;
      const cur = next[msg.id];
      const dTs = delivered ? peerLastDeliveredAt : read ? peerLastReadAt : 0;
      const needD = dTs > 0 && !cur?.d;
      const needR = privacyPrefs.readReceiptsEnabled && read && peerLastReadAt > 0 && !cur?.r;
      if (!needD && !needR) continue;
      changed = true;
      next[msg.id] = {
        ...(cur ?? {}),
        ...(needD ? { d: dTs } : {}),
        ...(needR ? { r: peerLastReadAt } : {}),
      };
    }
    if (changed) {
      saveReceiptTimes(myUid, conversation.id, next);
      setReceiptTimes(next);
    }
  }, [
    loading,
    mergedMessages,
    myUid,
    conversation.id,
    peerLastDeliveredAt,
    peerLastReadAt,
    privacyPrefs.readReceiptsEnabled,
    receiptTimes,
  ]);

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mergedMessages.filter((msg) => {
      if (filterMode === "pinned" && !msg.pinned) return false;
      if (filterMode === "notes" && (!msg.note || !msg.note.trim())) return false;
      if (q) {
        const inText = msg.text.toLowerCase().includes(q);
        const inNote = msg.note ? msg.note.toLowerCase().includes(q) : false;
        const inAtt = Boolean(msg.attachments?.some((a) => a.name.toLowerCase().includes(q)));
        if (!inText && !inNote && !inAtt) return false;
      }
      return true;
    });
  }, [mergedMessages, filterMode, searchQuery]);

  const isFiltered = filterMode !== "all" || searchQuery.trim().length > 0;
  const visibleMessages = useMemo(
    () =>
      filteredMessages.length > visibleLimit
        ? filteredMessages.slice(filteredMessages.length - visibleLimit)
        : filteredMessages,
    [filteredMessages, visibleLimit]
  );
  const visibleMsgIds = useMemo(
    () => visibleMessages.filter(isSyncedDmMessage).map((m) => m.id),
    [visibleMessages]
  );
  const reactionsByMsg = useThreadReactions("conversations", conversation.id, visibleMsgIds);

  const handleToggleReaction = useCallback(
    async (msgId: string, emoji: string) => {
      if (isBlocked || isDeclined || msgId.startsWith("opt-")) return;
      const target = mergedMessages.find((m) => m.id === msgId);
      if (!target || !isSyncedDmMessage(target)) return;
      const current = reactionsByMsg[msgId]?.[myUid] ?? [];
      try {
        await toggleMessageReaction("conversations", conversation.id, msgId, myUid, emoji, current);
      } catch (err) {
        emitUiHint(
          "Reaction failed",
          toUserErrorMessage(err, "Could not update reaction."),
          "warning"
        );
      }
    },
    [conversation.id, isBlocked, isDeclined, mergedMessages, myUid, reactionsByMsg]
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

  const selectedMessages = useMemo(
    () =>
      selectMode
        ? filteredMessages.filter((m) => selectedIds.has(m.id))
        : [],
    [filteredMessages, selectMode, selectedIds]
  );

  const deletableSelected = useMemo(
    () => selectedMessages.filter((m) => m.authorUid === myUid && isSyncedDmMessage(m)),
    [selectedMessages, myUid]
  );

  const buildSelectedBundleText = useCallback(() => {
    if (selectedMessages.length === 1) return getCopyableDmText(selectedMessages[0]);
    return selectedMessages
      .map((m) => {
        const who = m.authorUid === myUid ? myDisplayName : peerLabel;
        return `[${m.timestamp}] ${who}: ${getCopyableDmText(m)}`;
      })
      .join("\n");
  }, [selectedMessages, myUid, myDisplayName, peerLabel]);

  const handleBulkCopy = useCallback(() => {
    const text = buildSelectedBundleText().trim();
    if (!text) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        emitUiHint("Copied", `Copied ${selectedMessages.length} message${selectedMessages.length === 1 ? "" : "s"}.`);
        exitSelectMode();
      },
      () => emitUiHint("Copy failed", "Could not access clipboard.", "warning")
    );
  }, [buildSelectedBundleText, selectedMessages.length, exitSelectMode]);

  const handleBulkForward = useCallback(() => {
    if (!onForward) return;
    const text = buildSelectedBundleText().trim();
    if (!text) return;
    onForward(text);
    exitSelectMode();
  }, [onForward, buildSelectedBundleText, exitSelectMode]);

  const handleBulkDelete = useCallback(async () => {
    if (deletableSelected.length === 0) return;
    setBulkBusy(true);
    let ok = 0;
    try {
      for (const m of deletableSelected) {
        if (!isSyncedDmMessage(m)) continue;
        try {
          await deleteDmMessage(myUid, conversation.id, m, vaultKey, conversation.peerUid);
          ok += 1;
        } catch {
          // continue deleting remaining selected items
        }
      }
      if (ok > 0) {
        emitUiHint("Deleted", `Deleted ${ok} message${ok === 1 ? "" : "s"}.`);
      } else {
        emitUiHint("Delete failed", "Could not delete selected messages.", "warning");
      }
      exitSelectMode();
    } finally {
      setBulkBusy(false);
    }
  }, [deletableSelected, myUid, conversation.id, conversation.peerUid, vaultKey, exitSelectMode]);

  useEffect(() => {
    if (!reactPopId) return;
    const onDown = (e: PointerEvent) => {
      if (reactWrapRef.current && reactWrapRef.current.contains(e.target as Node)) {
        return;
      }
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

  useEffect(() => {
    if (!pendingDelete) return;
    const handleEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setPendingDelete(null);
        setDontShowAgain(false);
      }
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
  }, [pendingDelete]);

  const authorByMsgId = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of mergedMessages) map.set(m.id, m.authorUid);
    return map;
  }, [mergedMessages]);

  const resolveReplyAuthorName = useCallback(
    (ref?: ReplyRef | null): string | null => {
      if (!ref) return null;
      const uid = ref.authorUid ?? authorByMsgId.get(ref.id);
      if (uid === myUid) return myDisplayName;
      if (uid === conversation.peerUid) return peerLabel;
      return null;
    },
    [authorByMsgId, myUid, myDisplayName, conversation.peerUid, peerLabel]
  );

  useEffect(() => {
    const el = timelineRef.current;
    const isNearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 180;
    const lastMsg = mergedMessages[mergedMessages.length - 1];
    const sentByMe = lastMsg?.authorUid === myUid;
    if ((mergedMessages.length > prevCountRef.current || peerTyping) && !isFiltered && (isNearBottom || sentByMe)) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevCountRef.current = mergedMessages.length;
  }, [mergedMessages.length, peerTyping, isFiltered, myUid]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 130)}px`;
  }, [draft]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      for (const pf of pendingFilesRef.current) {
        if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl);
      }
    };
  }, []);

  useEffect(() => {
    if (!menuState) return;
    const close = () => setMenuState(null);
    const handleDown = (e: PointerEvent) => {
      if (!menuState.asSheet && contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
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

  const scrollToMessage = useCallback((id: string) => {
    setFilterMode("all");
    setSearchQuery("");
    setPendingScrollId(id);
  }, []);

  useLayoutEffect(() => {
    const anchor = loadEarlierAnchorRef.current;
    const el = timelineRef.current;
    if (!anchor || !el) return;
    loadEarlierAnchorRef.current = null;
    const delta = el.scrollHeight - anchor.prevScrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.prevScrollTop + delta;
    }
  }, [visibleLimit]);

  useEffect(() => {
    if (!pendingScrollId) return;
    if (filterMode !== "all" || searchQuery !== "") return;
    const node = document.getElementById(`fdm-msg-${pendingScrollId}`);
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedId(pendingScrollId);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1600);
      setPendingScrollId(null);
    } else if (!loading) {
      const targetIdx = mergedMessages.findIndex((m) => m.id === pendingScrollId);
      if (targetIdx === -1) {
        setPendingScrollId(null);
      } else {
        const needed = mergedMessages.length - targetIdx;
        if (needed > visibleLimit) {
          setVisibleLimit(needed + 20);
        } else {
          setPendingScrollId(null);
        }
      }
    }
  }, [pendingScrollId, filterMode, searchQuery, mergedMessages, loading, visibleLimit]);

  useEffect(() => {
    if (!focusMessageId) return;
    scrollToMessage(focusMessageId);
    onFocusHandled();
  }, [focusMessageId, onFocusHandled, scrollToMessage]);

  const handleDraftChange = (val: string) => {
    setDraft(val);
    if (composerError) setComposerError(null);
    if (canSend) {
      setTypingState(myUid, conversation.id, val.trim().length > 0);
    }
  };

  const addFiles = (fileList: FileList | File[]) => {
    if (!canSend) return;
    setComposerError(null);
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const accepted: PendingFile[] = [];
    for (const file of incoming) {
      if (file.size > MAX_MEDIA_FILE_BYTES) {
        setComposerError(
          `"${file.name}" (${formatFileSize(file.size)}) exceeds the 10 MB synced file limit.`
        );
        continue;
      }
      if (file.size === 0) {
        setComposerError(`"${file.name}" is empty.`);
        continue;
      }
      const { kind } = classifyAttachment(file);
      accepted.push({
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        file,
        kind,
        previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
        spoiler: false,
        alt: "",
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

  const openImageModal = (mode: "confirm" | "edit", clickedId?: string) => {
    const imgPending = pendingFiles.filter((p) => p.kind === "image" && p.previewUrl);
    if (imgPending.length === 0) return;
    const idx = clickedId
      ? Math.max(0, imgPending.findIndex((p) => p.id === clickedId))
      : 0;
    setImageModal({
      mode,
      initialIndex: idx,
      items: imgPending.map((p) => ({
        id: p.id,
        file: p.file,
        previewUrl: p.previewUrl!,
        spoiler: Boolean(p.spoiler),
        alt: p.alt || "",
      })),
    });
  };

  const removePendingFile = (id: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!canSend || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canSend || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!canSend) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!canSend) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      addFiles(e.dataTransfer.files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canSend) return;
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
    const el = composerRef.current;
    if (!el) {
      handleDraftChange(draft + emoji);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    handleDraftChange(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + emoji.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleCloseEmoji = useCallback(() => setEmojiOpen(false), []);

  const dispatchSend = async (
    text: string,
    replyTo?: ReplyRef,
    retryId?: string,
    restoreOnPreOptimisticError?: { text: string; replyTarget: ReplyRef | null },
    attachments?: AttachmentMeta[],
    retryMeta?: { createdAtMs?: number; timestamp?: string }
  ): Promise<boolean> => {
    const trimmed = text.trim();
    const hasAtts = Boolean(attachments && attachments.length > 0);
    if (!trimmed && !hasAtts) return false;
    if (trimmed.length > MAX_DM_TEXT_LENGTH) {
      if (restoreOnPreOptimisticError) {
        setDraft((prev) => (prev ? prev : restoreOnPreOptimisticError.text));
        setReplyTarget((prev) => prev ?? restoreOnPreOptimisticError.replyTarget);
      }
      setComposerError(`Message exceeds ${MAX_DM_TEXT_LENGTH} characters.`);
      return false;
    }

    const clientMessageId = retryId || `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

    // Hold message encrypted in local outbox until friend request is accepted
    // (unless the recipient opted in to non-friend messages). Always enforce this
    // even on retryId so disabling allowNonFriendMessages never causes a retry loop.
    if (requiresAcceptToDeliver) {
      if (hasAtts) {
        if (restoreOnPreOptimisticError) {
          setDraft((prev) => (prev ? prev : restoreOnPreOptimisticError.text));
          setReplyTarget((prev) => prev ?? restoreOnPreOptimisticError.replyTarget);
        }
        setComposerError(
          `@${peerUsername} only accepts messages from friends. Files and voice notes unlock once accepted.`
        );
        return false;
      }
      const origMs =
        retryMeta?.createdAtMs && retryMeta.createdAtMs > 0
          ? retryMeta.createdAtMs
          : Date.now();
      const timestamp =
        retryMeta?.timestamp ||
        new Date(origMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      setComposerError(null);
      await enqueueOutboxMessage(myUid, vaultKey, {
        id: clientMessageId,
        kind: "dm",
        threadId: conversation.id,
        peerUid: conversation.peerUid,
        text: trimmed,
        replyTo,
        createdAtMs: origMs,
        timestamp,
        queuedForAccept: true,
      });
      setOptimisticMsgs((prev) => [
        ...prev.filter((m) => m.id !== clientMessageId),
        {
          id: clientMessageId,
          conversationId: conversation.id,
          authorUid: myUid,
          text: trimmed,
          timestamp,
          createdAtMs: origMs,
          pinned: false,
          replyTo,
          deliveryStatus: "queued",
        },
      ]);
      return true;
    }

    if (retryId) {
      if (inFlightRetryRef.current.has(retryId)) return false;
      inFlightRetryRef.current.add(retryId);
      setOptimisticMsgs((prev) =>
        prev.map((m) => (m.id === retryId ? { ...m, deliveryStatus: "sending" } : m))
      );
    }

    setSendingCount((c) => c + 1);
    setComposerError(null);
    let optimisticAdded = Boolean(retryId);

    try {
      await sendDmMessage(myUid, vaultKey, conversation.peerUid, trimmed, {
        replyTo,
        attachments,
        clientMessageId,
        isRetry: Boolean(retryId),
        createdAtMs: retryMeta?.createdAtMs,
        timestamp: retryMeta?.timestamp,
        peerPubKey: conversation.peerProfile?.identityPubKey ?? undefined,
        conversationKnownOpen: conversation.status === "accepted" || conversation.status === "pending",
        onOptimistic: (optMsg) => {
          optimisticAdded = true;
          setOptimisticMsgs((prev) => {
            const without = prev.filter((m) => m.id !== optMsg.id);
            return [...without, { ...optMsg, deliveryStatus: "sending" }];
          });
        },
      });
      setOptimisticMsgs((prev) =>
        prev.map((m) => (m.id === clientMessageId ? { ...m, deliveryStatus: "synced" } : m))
      );
      await removeOutboxMessage(myUid, clientMessageId);
      return true;
    } catch (err) {
      const errMsg = toUserErrorMessage(err, "Could not send encrypted message. Please try again.");
      setComposerError(errMsg);
      if (!optimisticAdded && restoreOnPreOptimisticError) {
        setDraft((prev) => (prev ? prev : restoreOnPreOptimisticError.text));
        setReplyTarget((prev) => prev ?? restoreOnPreOptimisticError.replyTarget);
      } else {
        if (isPermanentOutboxError(err)) {
          setOptimisticMsgs((prev) => prev.filter((m) => m.id !== clientMessageId));
          if ((!attachments || attachments.length === 0) && trimmed) {
            await removeOutboxMessage(myUid, clientMessageId).catch(() => undefined);
          }
        } else {
          setOptimisticMsgs((prev) =>
            prev.map((m) => (m.id === clientMessageId ? { ...m, deliveryStatus: "error" } : m))
          );
          if ((!attachments || attachments.length === 0) && trimmed && !isOutboxKeyChangedError(err)) {
            const origMs =
              retryMeta?.createdAtMs && retryMeta.createdAtMs > 0
                ? retryMeta.createdAtMs
                : Date.now();
            await enqueueOutboxMessage(myUid, vaultKey, {
              id: clientMessageId,
              kind: "dm",
              threadId: conversation.id,
              peerUid: conversation.peerUid,
              text: trimmed,
              replyTo,
              createdAtMs: origMs,
              timestamp:
                retryMeta?.timestamp ||
                new Date(origMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
            });
          }
        }
      }
      return false;
    } finally {
      if (retryId) inFlightRetryRef.current.delete(retryId);
      setSendingCount((c) => Math.max(0, c - 1));
    }
  };

  const uploadAndSendFiles = async (
    items: Array<{ id?: string; file: File; spoiler?: boolean; alt?: string; previewUrl?: string }>,
    text: string,
    replyTo: ReplyRef | null,
    opts?: { clearDraft?: boolean; clearPending?: boolean }
  ) => {
    if (requiresAcceptToDeliver) {
      setComposerError(
        `@${peerUsername} only accepts messages from friends. Files and voice notes unlock once accepted.`
      );
      return;
    }
    setSendingCount((c) => c + 1);
    setComposerError(null);
    const uploaded: AttachmentMeta[] = [];
    try {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const f = item.file;
        setUploadState({ label: `Encrypting ${f.name} (${i + 1}/${items.length})`, pct: 0 });
        const meta = await uploadEncryptedDmMedia(
          myUid,
          vaultKey,
          conversation.id,
          conversation.peerUid,
          f,
          (pct) => setUploadState({ label: `Encrypting ${f.name} (${i + 1}/${items.length})`, pct }),
          { spoiler: item.spoiler, alt: item.alt }
        );
        uploaded.push(meta);
      }
      setUploadState(null);
      const sent = await dispatchSend(text, replyTo ?? undefined, undefined, undefined, uploaded);
      if (sent) {
        if (opts?.clearPending) {
          const sentIds = new Set(items.map((p) => p.id).filter((id): id is string => Boolean(id)));
          for (const pf of items) {
            if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl);
          }
          setPendingFiles((prev) => prev.filter((p) => !sentIds.has(p.id)));
        }
        if (opts?.clearDraft !== false) {
          setDraft((prev) => (prev === text ? "" : prev));
        }
        if (replyTo) {
          setReplyTarget((prev) => (prev?.id === replyTo.id ? null : prev));
        }
        if (isFiltered) {
          setFilterMode("all");
          setSearchQuery("");
          setSearchOpen(false);
        }
      }
    } catch (err) {
      setUploadState(null);
      setComposerError(toUserErrorMessage(err, "Could not encrypt and upload file."));
    } finally {
      setSendingCount((c) => Math.max(0, c - 1));
    }
  };

  const commitPendingSend = (list: PendingFile[]) => {
    if (list.length > 0 && requiresAcceptToDeliver) {
      setEmojiOpen(false);
      setComposerError(
        `@${peerUsername} only accepts messages from friends. Files and voice notes unlock once accepted.`
      );
      return;
    }
    const textToSend = draft;
    const replyToSend = replyTarget;
    setEmojiOpen(false);
    if (list.length > 0) {
      // Preserve pendingFiles, draft, and replyTarget until upload & send succeed.
      void uploadAndSendFiles(list, textToSend, replyToSend, {
        clearDraft: true,
        clearPending: true,
      });
    } else {
      setDraft("");
      setReplyTarget(null);
      if (isFiltered) {
        setFilterMode("all");
        setSearchQuery("");
        setSearchOpen(false);
      }
      void dispatchSend(textToSend, replyToSend ?? undefined, undefined, {
        text: textToSend,
        replyTarget: replyToSend,
      });
    }
  };

  const triggerSubmit = () => {
    if (!canSend || uploadState) return;
    if (!draft.trim() && pendingFiles.length === 0) return;
    // Ask spoiler / context / rename right before sending any unreviewed attached image(s).
    const hasUnreviewedImages = pendingFiles.some((p) => p.kind === "image" && !p.reviewed);
    if (hasUnreviewedImages) {
      setEmojiOpen(false);
      openImageModal("confirm");
      return;
    }
    commitPendingSend(pendingFiles);
  };

  const handleSendVoiceNote = (file: File) => {
    setIsRecording(false);
    if (!canSend) return;
    if (requiresAcceptToDeliver) {
      setComposerError(
        `@${peerUsername} only accepts messages from friends. Files and voice notes unlock once accepted.`
      );
      return;
    }
    const replyToSend = replyTarget;
    void uploadAndSendFiles([{ file }], "", replyToSend, { clearDraft: false, clearPending: false });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    triggerSubmit();
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      triggerSubmit();
    }
  };

  const handleReplyAction = (msg: DmMessage) => {
    setReplyTarget({ id: msg.id, snippet: buildReplySnippet(msg), authorUid: msg.authorUid });
    composerRef.current?.focus();
  };

  const startEditing = (msg: DmMessage) => {
    if (msg.authorUid !== myUid) return;
    if (!canEditMessage(msg, Date.now())) {
      emitUiHint("Edit window expired", "Messages can only be edited within 15 minutes of sending.", "warning");
      return;
    }
    setEditingId(msg.id);
    setEditDraft(msg.text);
    setEditError(null);
  };

  const saveEdit = async (msg: DmMessage) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    if (trimmed === msg.text.trim()) {
      setEditingId(null);
      setEditDraft("");
      setEditError(null);
      return;
    }
    if (!canEditMessage(msg, Date.now())) {
      setEditError("Edit window expired (15 minutes).");
      return;
    }
    try {
      await editDmMessage(myUid, vaultKey, conversation.id, conversation.peerUid, msg, trimmed);
      setEditingId(null);
      setEditDraft("");
      setEditError(null);
    } catch (err) {
      setEditError(toUserErrorMessage(err, "Could not edit message."));
    }
  };

  const startNoteEditing = (msg: DmMessage) => {
    if (!isSyncedDmMessage(msg)) {
      emitUiHint("Syncing", "Wait for this message to finish sending before adding a note.", "warning");
      return;
    }
    setNoteEditingId(msg.id);
    setNoteDraft(msg.note || "");
  };

  const saveNoteEdit = async (msgId: string) => {
    const trimmed = noteDraft.trim();
    setNoteEditingId(null);
    setNoteDraft("");
    try {
      await setDmMessageNote(myUid, vaultKey, conversation.id, msgId, trimmed);
    } catch (err) {
      emitUiHint("Note error", toUserErrorMessage(err, "Could not save note."), "warning");
    }
  };

  const handleCopy = async (msg: DmMessage) => {
    const text = getCopyableDmText(msg);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(msg.id);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  const deleteOneDmMessage = async (target: DmMessage) => {
    const status = target.deliveryStatus ?? "synced";
    if (status === "queued" || status === "error") {
      await removeOutboxMessage(myUid, target.id);
      setOptimisticMsgs((prev) => prev.filter((o) => o.id !== target.id));
      return;
    }
    if (status !== "synced" || target.id.startsWith("opt-")) {
      emitUiHint("Still sending", "Wait until this message finishes sending before deleting.", "warning");
      return;
    }
    await deleteDmMessage(myUid, conversation.id, target, vaultKey, conversation.peerUid);
  };

  const handleRequestDelete = (msg: DmMessage) => {
    if (msg.authorUid !== myUid) return;
    const status = msg.deliveryStatus ?? "synced";
    if (status === "sending" || msg.id.startsWith("opt-")) {
      emitUiHint("Still sending", "Wait until this message finishes sending before deleting.", "warning");
      return;
    }
    if (skipDeleteConfirm) {
      void deleteOneDmMessage(msg).catch((err) => {
        emitUiHint("Delete failed", toUserErrorMessage(err, "Could not delete message."), "warning");
      });
      return;
    }
    setDontShowAgain(false);
    setPendingDelete(msg);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    if (dontShowAgain) onConfirmSkipDelete();
    const target = pendingDelete;
    setPendingDelete(null);
    setDontShowAgain(false);
    try {
      await deleteOneDmMessage(target);
    } catch (err) {
      emitUiHint("Delete failed", toUserErrorMessage(err, "Could not delete message."), "warning");
    }
  };

  const handleAccept = async () => {
    setActionBusy(true);
    try {
      await acceptRequest(myUid, conversation.id);
      emitUiHint("Request accepted", `You can now chat freely with @${peerUsername}.`);
    } catch (err) {
      emitUiHint("Action failed", toUserErrorMessage(err, "Could not accept request."), "warning");
    } finally {
      setActionBusy(false);
    }
  };

  const handleDecline = async () => {
    setActionBusy(true);
    try {
      await declineRequest(myUid, conversation.id);
      emitUiHint("Request declined", `Declined message request from @${peerUsername}.`);
      onConversationClosed?.();
    } catch (err) {
      emitUiHint("Action failed", toUserErrorMessage(err, "Could not decline request."), "warning");
    } finally {
      setActionBusy(false);
    }
  };

  const handleBlockToggle = async () => {
    setActionBusy(true);
    try {
      if (blockedByMe) {
        await unblockUser(myUid, conversation.id);
        emitUiHint(
          "User unblocked",
          `Block removed. Send a new request to resume messaging with @${peerUsername}.`
        );
      } else {
        await blockUser(myUid, conversation.id);
        emitUiHint("User blocked", `Blocked @${peerUsername} and removed from your friends list.`);
      }
    } catch (err) {
      emitUiHint("Action failed", toUserErrorMessage(err, "Could not update block status."), "warning");
    } finally {
      setActionBusy(false);
    }
  };

  const openMenu = (coords: MessageMenuCoords, msg: DmMessage) => {
    const asSheet = coords.source === "longpress" || isCompactViewport();
    const menuWidth = 196;
    const menuHeight = 264;
    const x = Math.min(coords.x, window.innerWidth - menuWidth - 10);
    const y = Math.min(coords.y, window.innerHeight - menuHeight - 10);
    setMenuState({ msg, x: Math.max(8, x), y: Math.max(8, y), asSheet });
  };

  const renderMenuItems = (msg: DmMessage, isSheet: boolean) => {
    const isMine = msg.authorUid === myUid;
    const isSynced = isSyncedDmMessage(msg);
    const editable = isMine && isSynced && canEditMessage(msg, nowMs);
    const itemCls = isSheet ? "dash-sheet-item" : "dash-ctx-item";
    const dangerCls = isSheet ? "dash-sheet-item dash-sheet-item--danger" : "dash-ctx-item dash-ctx-item--danger";

    return (
      <>
        {!isBlocked && !isDeclined && isSynced && (
          <>
            <QuickReactStrip
              myEmojis={reactionsByMsg[msg.id]?.[myUid] ?? []}
              compact={!isSheet}
              onToggle={(emoji) => {
                void handleToggleReaction(msg.id, emoji);
                setMenuState(null);
              }}
            />
            <div className="dash-popover-divider" />
          </>
        )}

        {!isBlocked && !isDeclined && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              handleReplyAction(msg);
              setMenuState(null);
            }}
          >
            <Reply size={isSheet ? 16 : 13.5} strokeWidth={2} />
            <span>Reply</span>
          </button>
        )}

        {isMine && !isBlocked && !isDeclined && (
          <button
            type="button"
            role="menuitem"
            className={`${itemCls} ${!editable ? "is-disabled" : ""}`}
            disabled={!editable}
            title={editable ? "Edit message" : "Edit window expired (15m)"}
            onClick={() => {
              startEditing(msg);
              setMenuState(null);
            }}
          >
            <Pencil size={isSheet ? 16 : 13.5} strokeWidth={2} />
            <span>{editable ? "Edit" : "Edit expired (15m)"}</span>
            {editable && (
              <span className="dash-menu-meta">
                {formatRemainingEditTime(getEditRemainingMs(msg, nowMs))}
              </span>
            )}
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            startNoteEditing(msg);
            setMenuState(null);
          }}
        >
          <StickyNote size={isSheet ? 16 : 13.5} strokeWidth={2} />
          <span>{msg.note ? "Edit private note" : "Add private note"}</span>
        </button>

        {!isBlocked && !isDeclined && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              if (!isSyncedDmMessage(msg)) {
                emitUiHint("Syncing", "Wait for this message to finish sending before pinning.", "warning");
                setMenuState(null);
                return;
              }
              void togglePinDmMessage(myUid, conversation.id, msg.id, !msg.pinned).catch((err) => {
                emitUiHint("Pin failed", toUserErrorMessage(err, "Could not update pin."), "warning");
              });
              setMenuState(null);
            }}
          >
            {msg.pinned ? (
              <PinOff size={isSheet ? 16 : 13.5} strokeWidth={2} />
            ) : (
              <Pin size={isSheet ? 16 : 13.5} strokeWidth={2} />
            )}
            <span>{msg.pinned ? "Unpin" : "Pin"}</span>
          </button>
        )}

        {msg.attachments && msg.attachments.length > 0 && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              void startBatchDownload(msg.attachments!, {
                uid: myUid,
                vaultKey,
                conversationId: conversation.id,
                peerUid: conversation.peerUid,
              });
              setMenuState(null);
            }}
          >
            <Download size={isSheet ? 16 : 13.5} strokeWidth={2} />
            <span>
              {msg.attachments.length > 1
                ? `Download all (${msg.attachments.length})`
                : "Download"}
            </span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            void handleCopy(msg);
            setMenuState(null);
          }}
        >
          <Copy size={isSheet ? 16 : 13.5} strokeWidth={2} />
          <span>Copy</span>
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
            <Forward size={isSheet ? 16 : 13.5} strokeWidth={2} />
            <span>Forward</span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            setSelectMode(true);
            setSelectedIds(new Set([msg.id]));
            setMenuState(null);
          }}
        >
          <ListChecks size={isSheet ? 16 : 13.5} strokeWidth={2} />
          <span>Select</span>
        </button>

        {isMine && (
          <>
            <div className="dash-popover-divider" />
            <button
              type="button"
              role="menuitem"
              className={dangerCls}
              onClick={() => {
                handleRequestDelete(msg);
                setMenuState(null);
              }}
            >
              <Trash2 size={isSheet ? 16 : 13.5} strokeWidth={2} />
              <span>Delete</span>
            </button>
          </>
        )}
      </>
    );
  };

  return (
    <div
      className="dash-dm-view dash-fdm-view"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="dash-drop-overlay" aria-hidden="true">
          <div className="dash-drop-card">
            <Plus size={22} strokeWidth={1.9} />
            <strong>Drop files to encrypt &amp; send</strong>
            <span>Images, videos, audio, code, documents (up to 10 MB each)</span>
          </div>
        </div>
      )}
      {/* Header */}
      <div className="dash-main-header">
        <div className="dash-main-header-left">
          {onConversationClosed && (
            <button
              type="button"
              className="dash-icon-btn dash-fdm-back-mobile"
              aria-label="Back to friends"
              onClick={onConversationClosed}
            >
              <ArrowLeft size={16} strokeWidth={2.1} />
            </button>
          )}
          <button
            type="button"
            className="dash-dm-header-identity dash-header-click"
            onClick={onToggleInfoPanel}
            aria-label="Toggle contact info"
          >
            <Avatar
              label={peerLabel}
              src={peerAvatarUrl}
              className="dash-avatar dash-avatar--sm dash-avatar--on-black"
              online={privacyPrefs.shareLastSeen && conversation.peerOnline}
              ariaLabel={`${peerLabel} avatar`}
            />
            <div className="dash-dm-header-titles">
              <div className="dash-dm-header-row">
                <h1 className="dash-headline-md">{conversation.nickname ? peerLabel : `@${peerUsername}`}</h1>
                {conversation.status === "pending" && (
                  <span className="dash-request-tag">Request</span>
                )}
              </div>
              <span className="dash-dm-header-sub">
                {privacyPrefs.typingIndicatorsEnabled && peerTyping ? (
                  <span className="dash-typing-subtitle">typing...</span>
                ) : peerHasKey ? (
                  <span>
                    {!privacyPrefs.shareLastSeen
                      ? `@${peerUsername}`
                      : conversation.peerOnline
                        ? "Online"
                        : formatLastSeen(conversation.peerLastSeenAt)}
                  </span>
                ) : (
                  <>
                    <AlertCircle size={10} strokeWidth={2.2} aria-hidden="true" />
                    <span>Awaiting encryption key</span>
                  </>
                )}
              </span>
            </div>
          </button>
        </div>

        <div className="dash-main-header-right">
          <div className={`dash-expand-search ${searchOpen ? "is-open" : ""}`}>
            <button
              type="button"
              className="dash-expand-search-toggle"
              aria-label="Search conversation"
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen((prev) => {
                  if (prev) setSearchQuery("");
                  return !prev;
                });
              }}
            >
              <Search size={15} strokeWidth={1.9} />
            </button>
            <input
              ref={searchInputRef}
              type="search"
              tabIndex={searchOpen ? 0 : -1}
              aria-label="Search messages"
              placeholder="Search messages…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchQuery("");
                  setSearchOpen(false);
                }
              }}
            />
            {searchOpen && (
              <button
                type="button"
                className="dash-expand-search-close"
                aria-label="Close search"
                onClick={() => {
                  setSearchQuery("");
                  setSearchOpen(false);
                }}
              >
                <X size={13.5} strokeWidth={2} />
              </button>
            )}
          </div>

          <span className="dash-header-sep" aria-hidden="true" />

          <button
            type="button"
            className={`dash-dock-toggle-btn dash-tooltip-btn ${infoPanelOpen ? "is-active" : ""}`}
            data-tooltip={infoPanelOpen ? "Hide Info" : "Contact Info"}
            aria-label={infoPanelOpen ? "Hide contact info panel" : "Show contact info panel"}
            aria-pressed={infoPanelOpen}
            onClick={onToggleInfoPanel}
          >
            {infoPanelOpen ? (
              <PanelRightClose size={15.5} strokeWidth={1.9} />
            ) : (
              <PanelRightOpen size={15.5} strokeWidth={1.9} />
            )}
          </button>
        </div>
      </div>

      {/* Request / Block / Missing Key Banners */}
      {isIncomingPending && (
        <div className="dash-fdm-banner" role="region" aria-label="Message request">
          <div className="dash-fdm-banner-copy">
            <strong>@{peerUsername} sent you a message request</strong>
            <span>Accept to keep chatting or block to stop future messages.</span>
          </div>
          <div className="dash-fdm-banner-actions">
            <button
              type="button"
              className="dash-primary-pill dash-primary-pill--sm"
              disabled={actionBusy}
              onClick={() => void handleAccept()}
            >
              Accept
            </button>
            <button
              type="button"
              className="dash-pill-secondary dash-pill-secondary--sm"
              disabled={actionBusy}
              onClick={() => void handleDecline()}
            >
              Decline
            </button>
            <button
              type="button"
              className="dash-pill-secondary dash-pill-secondary--sm dash-note-remove-btn"
              disabled={actionBusy}
              onClick={() => void handleBlockToggle()}
            >
              Block
            </button>
          </div>
        </div>
      )}

      {isOutgoingPending && (
        <div className="dash-fdm-banner dash-fdm-banner--subtle" role="status">
          <div className="dash-fdm-banner-copy">
            <span>
              {requiresAcceptToDeliver
                ? <>Request pending — messages stay queued here and send automatically once <strong>@{peerUsername}</strong> accepts.</>
                : <>Message request pending — waiting for <strong>@{peerUsername}</strong> to accept.</>}
            </span>
          </div>
        </div>
      )}

      {isBlocked && (
        <div className="dash-fdm-banner dash-fdm-banner--danger" role="status">
          <div className="dash-fdm-banner-copy">
            <strong>
              {blockedByMe ? `You blocked @${peerUsername}` : `You cannot message @${peerUsername}`}
            </strong>
            <span>
              {blockedByMe
                ? "Unblock removes the block; send a new request to resume messaging."
                : "This conversation is currently blocked."}
            </span>
          </div>
          {blockedByMe && (
            <button
              type="button"
              className="dash-pill-secondary dash-pill-secondary--sm"
              disabled={actionBusy}
              onClick={() => void handleBlockToggle()}
            >
              Unblock
            </button>
          )}
        </div>
      )}

      {isDeclined && (
        <div className="dash-fdm-banner dash-fdm-banner--subtle" role="status">
          <div className="dash-fdm-banner-copy">
            <span>This message request was declined.</span>
          </div>
        </div>
      )}

      {peerKeyChanged && !isBlocked && !isDeclined && (
        <div className="dash-fdm-banner dash-fdm-banner--warn" role="alert">
          <div className="dash-fdm-banner-copy">
            <strong>Security code changed for {peerLabel}</strong>
            <span>
              Previous: {peerKeyChanged.previousFingerprint} · Current: {peerKeyChanged.currentFingerprint}. Verify outside Nexus before trusting.
            </span>
          </div>
          {conversation.peerProfile?.identityPubKey && (
            <button
              type="button"
              className="dash-pill-secondary dash-pill-secondary--sm"
              disabled={trustKeyBusy}
              onClick={() => {
                const pubKey = conversation.peerProfile?.identityPubKey;
                if (!pubKey) return;
                setTrustKeyBusy(true);
                void trustPeerNewKey(myUid, conversation.peerUid, pubKey, vaultKey)
                  .then(() => {
                    setPeerKeyChanged(null);
                    emitUiHint("Key verified", `Trusted new safety code for ${peerLabel}.`);
                  })
                  .catch(() => emitUiHint("Verification failed", "Could not update trusted key.", "warning"))
                  .finally(() => setTrustKeyBusy(false));
              }}
            >
              Trust New Key
            </button>
          )}
        </div>
      )}

      {!peerHasKey && !isBlocked && !isDeclined && (
        <div className="dash-fdm-banner dash-fdm-banner--subtle" role="status">
          <div className="dash-fdm-banner-copy">
            <strong>Waiting for @{peerUsername}&apos;s encryption key</strong>
            <span>
              They haven&apos;t unlocked encrypted chat yet. Messages are never sent unencrypted.
            </span>
          </div>
        </div>
      )}

      {/* Messages Timeline */}
      <div
        ref={timelineRef}
        className="dash-dm-timeline dash-fdm-timeline"
        role="log"
        aria-label={`Conversation with ${peerUsername}`}
      >
        {streamError && (
          <div className="dash-inline-notice" role="alert">
            {streamError}
          </div>
        )}
        {decryptFailures > 0 && (
          <div className="dash-inline-notice" role="alert">
            {decryptFailures} message{decryptFailures === 1 ? "" : "s"} could not be decrypted.
          </div>
        )}

        {loading ? (
          <div className="dash-vault-loading dash-fdm-loading">
            <Loader2 size={16} className="is-spinning" />
            <span>Decrypting thread...</span>
          </div>
        ) : filteredMessages.length === 0 ? (
          <div className="dash-empty-center">
            {isFiltered ? (
              <article className="dash-empty-card">
                <div className="dash-empty-icon-well">
                  <Search size={18} strokeWidth={1.8} />
                </div>
                <div className="dash-empty-copy">
                  <h2>No matching messages.</h2>
                  <p>Clear your filter or search term to view the full conversation.</p>
                </div>
                <button
                  type="button"
                  className="dash-pill-secondary"
                  onClick={() => {
                    setFilterMode("all");
                    setSearchQuery("");
                  }}
                >
                  Clear filters
                </button>
              </article>
            ) : (
              <article className="dash-empty-card dash-fdm-intro-card">
                <Avatar
                  label={peerLabel}
                  src={peerAvatarUrl}
                  className="dash-avatar dash-avatar--hero dash-avatar--on-card"
                />
                <div className="dash-empty-copy">
                  <h2>@{peerUsername}</h2>
                  <p>{peerHasKey ? "Say hello." : "Waiting for encryption key."}</p>
                </div>
              </article>
            )}
          </div>
        ) : (
          <div className="dash-fdm-list">
            {filteredMessages.length > visibleLimit && (
              <button
                type="button"
                className="nx-load-earlier-btn"
                onClick={() => {
                  const el = timelineRef.current;
                  loadEarlierAnchorRef.current = {
                    prevScrollHeight: el?.scrollHeight ?? 0,
                    prevScrollTop: el?.scrollTop ?? 0,
                  };
                  setVisibleLimit((n) => n + 120);
                }}
              >
                Show earlier messages ({filteredMessages.length - visibleLimit} more)
              </button>
            )}
            {visibleMessages.map((msg, idx, visibleArr) => {
              const prev = idx > 0 ? visibleArr[idx - 1] : null;
              const dateKey = getDateKey(msg.createdAtMs);
              const prevDateKey = prev ? getDateKey(prev.createdAtMs) : null;
              const showDateDivider = dateKey !== null && dateKey !== prevDateKey;
              const dateLabel = showDateDivider ? formatDateDivider(msg.createdAtMs) : null;

              const isMine = msg.authorUid === myUid;
              const authorLabel = isMine ? myDisplayName : peerLabel;
              const authorAvatarUrl = isMine ? myAvatarUrl : peerAvatarUrl;
              const isGrouped =
                !showDateDivider &&
                prev !== null &&
                prev.authorUid === msg.authorUid &&
                !msg.pinned &&
                !prev.pinned &&
                !msg.replyTo &&
                editingId !== msg.id &&
                noteEditingId !== msg.id &&
                msg.createdAtMs - prev.createdAtMs <= GROUP_WINDOW_MS;

              const isEditing = editingId === msg.id;
              const isEditingNote = noteEditingId === msg.id;
              const isSynced = isSyncedDmMessage(msg);
              const editable = isMine && isSynced && canEditMessage(msg, nowMs);
              const remainingMs = editable ? getEditRemainingMs(msg, nowMs) : 0;
              const editedTooltip = msg.editedAt ? `Edited ${formatEditedTime(msg.editedAt)}` : undefined;
              const status = msg.deliveryStatus ?? "synced";
              const isRead =
                isMine &&
                status === "synced" &&
                privacyPrefs.readReceiptsEnabled &&
                peerLastReadAt >= msg.createdAtMs;
              const isDelivered =
                isMine &&
                status === "synced" &&
                !isRead &&
                peerLastDeliveredAt >= msg.createdAtMs;
              const receiptState: ReceiptStateKey = isRead
                ? "read"
                : isDelivered
                  ? "delivered"
                  : "sent";
              const showInGutter =
                isGrouped &&
                isMine &&
                status === "synced" &&
                isGutterReceiptSymbol(privacyPrefs.receiptConfig[receiptState].symbol);
              const rec = isMine ? receiptTimes[msg.id] : undefined;
              const deliveredTs =
                rec?.d ??
                (peerLastDeliveredAt >= msg.createdAtMs
                  ? peerLastDeliveredAt
                  : isRead
                    ? peerLastReadAt
                    : 0);
              const readTs = rec?.r ?? (isRead ? peerLastReadAt : 0);
              const deliveredLabel =
                isRead || isDelivered
                  ? deliveredTs > 0
                    ? formatReceiptTime(deliveredTs)
                    : "Delivered"
                  : "Pending";
              const readLabel = !privacyPrefs.readReceiptsEnabled
                ? "Off"
                : isRead
                  ? readTs > 0
                    ? formatReceiptTime(readTs)
                    : "Read"
                  : "Pending";
              const sentLabel = formatReceiptTime(msg.createdAtMs);
              const tickStateClass = isRead
                ? "is-read"
                : isDelivered
                  ? "is-delivered"
                  : status === "synced"
                    ? "is-sent"
                    : "";
              const tickTitle =
                status === "sending"
                  ? "Sending..."
                  : status === "queued"
                    ? "Queued — sends automatically once accepted"
                    : status === "error"
                      ? "Failed to send"
                      : isRead
                        ? "Read"
                        : isDelivered
                          ? "Delivered"
                          : "Sent";

              return (
                <div
                  key={msg.id}
                  className={`dash-dm-entry-wrap ${selectMode ? "is-select-mode" : ""} ${selectedIds.has(msg.id) ? "is-selected" : ""}`}
                  onClickCapture={
                    selectMode
                      ? (e) => {
                          const target = e.target as Element | null;
                          if (target?.closest(".nx-select-check, .dash-inline-delete-bar")) return;
                          e.preventDefault();
                          e.stopPropagation();
                          toggleSelectId(msg.id);
                        }
                      : undefined
                  }
                >
                  {dateLabel && (
                    <div className="dash-dm-date-divider" role="separator">
                      <span>· {dateLabel} ·</span>
                    </div>
                  )}

                  <MessageGestureItem
                    id={`fdm-msg-${msg.id}`}
                    isOwn={isMine}
                    canEdit={editable && !isBlocked && !isDeclined}
                    disabled={isEditing || isEditingNote || selectMode || isBlocked || isDeclined}
                    ariaLabel={`${authorLabel}: ${msg.text}`}
                    className={`dash-dm-row dash-fdm-flat-row ${isGrouped ? "is-grouped" : ""} ${msg.pinned ? "is-pinned" : ""} ${highlightedId === msg.id ? "is-highlighted" : ""} ${msg.replyTo ? "has-reply" : ""} ${status === "sending" ? "is-sending" : ""} ${status === "error" ? "is-error" : ""}`}
                    onReply={() => handleReplyAction(msg)}
                    onEdit={() => startEditing(msg)}
                    onEditExpired={() =>
                      emitUiHint(
                        "Edit window expired",
                        "Messages can only be edited within 15 minutes of sending.",
                        "warning"
                      )
                    }
                    onOpenMenu={(coords) => openMenu(coords, msg)}
                  >
                    {msg.replyTo && (() => {
                      const replyAuthor = resolveReplyAuthorName(msg.replyTo);
                      return (
                        <button
                          type="button"
                          className={`dash-reply-row ${selectMode ? "nx-select-locked" : ""}`}
                          onClick={() => scrollToMessage(msg.replyTo!.id)}
                        >
                          <span className="dash-reply-spline" aria-hidden="true" />
                          <CornerUpLeft size={11} strokeWidth={2} className="dash-reply-arrow" aria-hidden="true" />
                          <span className="dash-reply-label">
                            {replyAuthor ? (
                              <>Replying to <strong>{replyAuthor}</strong><span className="dash-reply-dot">·</span></>
                            ) : (
                              <>Replying<span className="dash-reply-dot">·</span></>
                            )}
                            <span className="dash-reply-snippet">{msg.replyTo.snippet}</span>
                          </span>
                        </button>
                      );
                    })()}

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
                      {isGrouped ? (
                        showInGutter ? (
                          <span
                            ref={
                              openReceiptId === `${msg.id}:gutter` ? receiptPopWrapRef : undefined
                            }
                            className={`dash-dm-gutter-status is-interactive ${tickStateClass} ${
                              openReceiptId === `${msg.id}:gutter` ? "is-open" : ""
                            }`}
                            role="button"
                            tabIndex={0}
                            aria-expanded={openReceiptId === `${msg.id}:gutter`}
                            aria-label={`${tickTitle} details`}
                            onClick={(e) => {
                              e.stopPropagation();
                              const key = `${msg.id}:gutter`;
                              setOpenReceiptId((cur) => (cur === key ? null : key));
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                const key = `${msg.id}:gutter`;
                                setOpenReceiptId((cur) => (cur === key ? null : key));
                              }
                            }}
                          >
                            <ReceiptMark
                              state={receiptState}
                              config={privacyPrefs.receiptConfig}
                              context="gutter"
                            />
                            <span
                              className="dash-receipt-popover is-from-left"
                              role="tooltip"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <FriendReceiptPopoverContent
                                readLabel={readLabel}
                                deliveredLabel={deliveredLabel}
                                sentLabel={sentLabel}
                                isRead={isRead}
                                isDelivered={isDelivered}
                                receiptConfig={privacyPrefs.receiptConfig}
                              />
                            </span>
                          </span>
                        ) : (
                          <span className="dash-dm-avatar-spacer" aria-hidden="true" />
                        )
                      ) : (
                        <Avatar
                          label={authorLabel}
                          src={authorAvatarUrl}
                          className={`dash-avatar dash-avatar--sm ${isMine ? "dash-avatar--on-card" : "dash-avatar--on-black"}`}
                        />
                      )}

                      <div className={`dash-dm-content ${selectMode ? "nx-select-locked" : ""}`}>
                        {!isGrouped && (
                          <div className="dash-dm-meta-line">
                            <span className="dash-dm-author">{authorLabel}</span>
                            <span className="dash-dm-time">{msg.timestamp}</span>
                            {msg.editedAt && (
                              <span className="dash-dm-edited-meta" title={editedTooltip}>
                                (edited)
                              </span>
                            )}
                            {msg.pinned && (
                              <span className="dash-dm-pinned-tag">
                                <Pin size={10} strokeWidth={2.2} />
                                Pinned
                              </span>
                            )}
                          </div>
                        )}

                        {isEditing ? (
                          <div className="dash-dm-edit-box">
                            <textarea
                              className="dash-dm-edit-input"
                              rows={2}
                              autoFocus
                              maxLength={MAX_DM_TEXT_LENGTH}
                              value={editDraft}
                              onChange={(e) => {
                                setEditDraft(e.target.value);
                                if (editError) setEditError(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter" && !e.shiftKey) {
                                  e.preventDefault();
                                  void saveEdit(msg);
                                } else if (e.key === "Escape") {
                                  setEditingId(null);
                                  setEditDraft("");
                                  setEditError(null);
                                }
                              }}
                            />
                            {editError && <span className="dash-dm-edit-error">{editError}</span>}
                            <div className="dash-dm-edit-actions">
                              <span className="dash-dm-edit-hint">
                                {editable
                                  ? `${formatRemainingEditTime(remainingMs)} · Enter save`
                                  : "Expired"}
                              </span>
                              <div className="dash-dm-edit-btns">
                                <button
                                  type="button"
                                  className="dash-pill-secondary dash-pill-secondary--sm"
                                  onClick={() => {
                                    setEditingId(null);
                                    setEditDraft("");
                                    setEditError(null);
                                  }}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="dash-primary-pill dash-primary-pill--sm"
                                  disabled={!editDraft.trim()}
                                  onClick={() => void saveEdit(msg)}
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
                                  <span className="dash-dm-edited" title={editedTooltip}>
                                    (edited)
                                  </span>
                                )}
                              </div>
                              {!isMine && isGrouped && (
                                <span className="dash-dm-gutter-time" aria-hidden="true">
                                  {msg.timestamp}
                                </span>
                              )}
                              {isMine && (
                                <span
                                  ref={openReceiptId === msg.id ? receiptPopWrapRef : undefined}
                                  className={`dash-row-status-right ${tickStateClass} ${openReceiptId === msg.id ? "is-open" : ""}`}
                                  role="button"
                                  tabIndex={0}
                                  aria-expanded={openReceiptId === msg.id}
                                  aria-label={`${tickTitle} details`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenReceiptId((cur) => (cur === msg.id ? null : msg.id));
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setOpenReceiptId((cur) => (cur === msg.id ? null : msg.id));
                                    }
                                  }}
                                >
                                  <span className="dash-row-time">{msg.timestamp}</span>
                                  {status === "sending" || status === "queued" ? (
                                    <span className={`dash-msg-status dash-msg-status--${status}`}>
                                      <Clock size={10.5} strokeWidth={2.1} />
                                    </span>
                                  ) : status === "error" ? (
                                    <span className={`dash-msg-status dash-msg-status--${status}`}>
                                      <AlertCircle size={11} strokeWidth={2.2} />
                                    </span>
                                  ) : !showInGutter ? (
                                    <span className={`dash-msg-status dash-msg-status--${status} ${tickStateClass}`}>
                                      <ReceiptMark
                                        state={receiptState}
                                        config={privacyPrefs.receiptConfig}
                                        context="inline"
                                        size={12.5}
                                      />
                                    </span>
                                  ) : null}

                                  <span
                                    className="dash-receipt-popover"
                                    role="tooltip"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <FriendReceiptPopoverContent
                                      readLabel={readLabel}
                                      deliveredLabel={deliveredLabel}
                                      sentLabel={sentLabel}
                                      isRead={isRead}
                                      isDelivered={isDelivered}
                                      receiptConfig={privacyPrefs.receiptConfig}
                                    />
                                  </span>
                                </span>
                              )}
                            </div>

                            {msg.attachments && msg.attachments.length > 0 && (
                              <MessageAttachments
                                uid={myUid}
                                vaultKey={vaultKey}
                                attachments={msg.attachments}
                                conversationId={conversation.id}
                                peerUid={conversation.peerUid}
                              />
                            )}
                          </>
                        )}

                        {status === "queued" && (
                          <span className="nx-queued-pill" role="status">
                            <Clock size={10.5} strokeWidth={2.1} aria-hidden="true" />
                            <span>Queued · sends on accept</span>
                          </span>
                        )}

                        {status === "error" && (
                          <button
                            type="button"
                            className="dash-msg-retry-btn"
                            onClick={() =>
                              void dispatchSend(msg.text, msg.replyTo, msg.id, undefined, msg.attachments, {
                                createdAtMs: msg.createdAtMs,
                                timestamp: msg.timestamp,
                              })
                            }
                          >
                            <RotateCcw size={11} strokeWidth={2.2} />
                            <span>Retry</span>
                          </button>
                        )}

                        {isEditingNote ? (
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
                              placeholder="Add private note..."
                              value={noteDraft}
                              onChange={(e) => setNoteDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter" && !e.shiftKey) {
                                  e.preventDefault();
                                  void saveNoteEdit(msg.id);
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
                                  onClick={() => {
                                    setNoteEditingId(null);
                                    setNoteDraft("");
                                    void setDmMessageNote(myUid, vaultKey, conversation.id, msg.id, "").catch((err) => {
                                      emitUiHint("Note error", toUserErrorMessage(err, "Could not remove note."), "warning");
                                    });
                                  }}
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
                                onClick={() => void saveNoteEdit(msg.id)}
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
                              onClick={() => startNoteEditing(msg)}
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
                          disabled={isBlocked || isDeclined || !isSynced}
                          onToggle={(emoji) => void handleToggleReaction(msg.id, emoji)}
                        />
                      </div>
                    </div>

                    {/* Two-Island Floating Action Keyblock (Desktop) */}
                    {!isEditing && !selectMode && (
                      <div
                        className={`dash-kb-toolbar ${reactPopId === msg.id ? "is-react-open" : ""}`}
                        role="toolbar"
                        aria-label="Message actions"
                      >
                        {!isBlocked && !isDeclined && isSynced && (
                          <div
                            className="nx-react-add-wrap"
                            ref={reactPopId === msg.id ? reactWrapRef : undefined}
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
                                    void handleToggleReaction(msg.id, emoji);
                                    setReactPopId(null);
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        )}
                        <div className="dash-kb-island">
                          {!isBlocked && !isDeclined && (
                            <button
                              type="button"
                              className="dash-kb-btn dash-kb-btn--reply"
                              aria-label="Reply"
                              title="Reply"
                              onClick={() => handleReplyAction(msg)}
                            >
                              <Reply size={13} strokeWidth={2} />
                              <span>Reply</span>
                            </button>
                          )}
                          {isMine && !isBlocked && !isDeclined && (
                            <button
                              type="button"
                              className={`dash-kb-btn ${!editable ? "is-disabled" : ""}`}
                              title={editable ? "Edit" : "Edit expired (15m)"}
                              aria-label="Edit message"
                              disabled={!editable}
                              onClick={() => startEditing(msg)}
                            >
                              <Pencil size={13} strokeWidth={1.9} />
                            </button>
                          )}
                          {msg.attachments && msg.attachments.length > 0 && (
                            <button
                              type="button"
                              className="dash-kb-btn"
                              title={
                                msg.attachments.length > 1
                                  ? `Download all (${msg.attachments.length})`
                                  : `Download ${msg.attachments[0].name}`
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
                                  conversationId: conversation.id,
                                  peerUid: conversation.peerUid,
                                })
                              }
                            >
                              <Download size={13} strokeWidth={1.9} />
                            </button>
                          )}
                          <button
                            type="button"
                            className={`dash-kb-btn ${msg.note ? "is-active" : ""}`}
                            title={msg.note ? "Edit private note" : "Add to notes"}
                            aria-label="Private note"
                            onClick={() => startNoteEditing(msg)}
                          >
                            <StickyNote size={13} strokeWidth={1.9} />
                          </button>
                          {!isBlocked && !isDeclined && (
                            <button
                              type="button"
                              className={`dash-kb-btn ${msg.pinned ? "is-active" : ""}`}
                              title={msg.pinned ? "Unpin" : "Pin"}
                              aria-label="Pin message"
                              onClick={() => {
                                if (!isSynced) {
                                  emitUiHint("Syncing", "Wait for this message to finish sending before pinning.", "warning");
                                  return;
                                }
                                void togglePinDmMessage(myUid, conversation.id, msg.id, !msg.pinned).catch((err) => {
                                  emitUiHint("Pin failed", toUserErrorMessage(err, "Could not update pin."), "warning");
                                });
                              }}
                            >
                              {msg.pinned ? <PinOff size={13} strokeWidth={1.9} /> : <Pin size={13} strokeWidth={1.9} />}
                            </button>
                          )}
                          <button
                            type="button"
                            className="dash-kb-btn"
                            title={copiedId === msg.id ? "Copied" : "Copy"}
                            aria-label="Copy message"
                            onClick={() => void handleCopy(msg)}
                          >
                            {copiedId === msg.id ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
                          </button>
                          {onForward && msg.text.trim() && (
                            <button
                              type="button"
                              className="dash-kb-btn"
                              title="Forward"
                              aria-label="Forward message"
                              onClick={() => onForward(msg.text)}
                            >
                              <Forward size={13} strokeWidth={1.9} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="dash-kb-btn"
                            title="Select"
                            aria-label="Select messages"
                            onClick={() => {
                              setSelectMode(true);
                              setSelectedIds(new Set([msg.id]));
                            }}
                          >
                            <ListChecks size={13} strokeWidth={1.9} />
                          </button>
                        </div>
                        {isMine && (
                          <button
                            type="button"
                            className="dash-kb-delete"
                            title="Delete"
                            aria-label="Delete message"
                            onClick={() => handleRequestDelete(msg)}
                          >
                            <Trash2 size={13.5} strokeWidth={1.9} />
                          </button>
                        )}
                      </div>
                    )}
                  </MessageGestureItem>

                  {pendingDelete?.id === msg.id && (
                    <div className="dash-inline-delete-bar" role="alertdialog" aria-label="Confirm delete message">
                      <span className="dash-inline-delete-label">
                        <span className="dash-inline-delete-dot" aria-hidden="true" />
                        <span>
                          {(pendingDelete.deliveryStatus === "queued" || pendingDelete.deliveryStatus === "error") ? (
                            <>
                              Delete unsent &ldquo;
                              {(pendingDelete.text || pendingDelete.attachments?.[0]?.name || "message").slice(0, 36)}
                              &rdquo;?
                            </>
                          ) : (
                            <>
                              Delete &ldquo;
                              {(pendingDelete.text || pendingDelete.attachments?.[0]?.name || "message").slice(0, 36)}
                              &rdquo; for both?
                            </>
                          )}
                        </span>
                      </span>
                      <div className="dash-inline-delete-actions">
                        <label
                          className="checkbox-row"
                          htmlFor={`fdm-skip-del-${msg.id}`}
                          style={{ marginTop: 0, gap: 6, whiteSpace: "nowrap" }}
                        >
                          <input
                            id={`fdm-skip-del-${msg.id}`}
                            type="checkbox"
                            checked={dontShowAgain}
                            onChange={(e) => setDontShowAgain(e.target.checked)}
                          />
                          <span className={`checkbox-box ${dontShowAgain ? "is-checked" : ""}`}>
                            {dontShowAgain && <Check size={11} strokeWidth={3} />}
                          </span>
                          <span className="checkbox-text">Don&apos;t ask again</span>
                        </label>
                        <button
                          type="button"
                          className="dash-inline-delete-keep"
                          onClick={() => {
                            setPendingDelete(null);
                            setDontShowAgain(false);
                          }}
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

            {privacyPrefs.typingIndicatorsEnabled && peerTyping && (
              <div className="dash-typing-row" aria-live="polite" aria-label={`${peerUsername} is typing`}>
                <Avatar
                  label={peerLabel}
                  src={peerAvatarUrl}
                  className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                />
                <div className="dash-typing-indicator">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Composer / Multi-Select Action Bar */}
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
        {replyTarget && (() => {
          const replyAuthor = resolveReplyAuthorName(replyTarget);
          return (
            <div className="dash-composer-reply-bar">
              <div className="dash-composer-reply-info">
                <CornerUpLeft size={12} strokeWidth={2} />
                <span>
                  {replyAuthor ? (
                    <>Replying to <strong>{replyAuthor}</strong> · </>
                  ) : (
                    <>Replying · </>
                  )}
                  {replyTarget.snippet}
                </span>
              </div>
              <button
                type="button"
                className="dash-input-clear"
                aria-label="Cancel reply"
                onClick={() => setReplyTarget(null)}
              >
                <X size={12} strokeWidth={2} />
              </button>
            </div>
          );
        })()}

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
                      removePendingFile(pf.id);
                    }}
                  >
                    <X size={11} strokeWidth={2.4} />
                  </button>
                </div>
              ) : (
                <div key={pf.id} className="dash-pending-chip">
                  <span className="dash-pending-icon">
                    {pf.kind === "video" ? (
                      <Film size={13} />
                    ) : pf.kind === "audio" ? (
                      <Music size={13} />
                    ) : pf.kind === "image" ? (
                      <ImageIcon size={13} />
                    ) : (
                      <FileIcon size={13} />
                    )}
                  </span>
                  <div className="dash-pending-meta">
                    <span className="dash-pending-name">{pf.file.name}</span>
                    <span className="dash-pending-size">{formatFileSize(pf.file.size)}</span>
                  </div>
                  <button
                    type="button"
                    className="dash-input-clear"
                    aria-label={`Remove ${pf.file.name}`}
                    onClick={() => removePendingFile(pf.id)}
                  >
                    <X size={11} strokeWidth={2.2} />
                  </button>
                </div>
              )
            )}
          </div>
        )}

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

        {composerError && (
          <div className="dash-composer-error" role="alert">
            {composerError}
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
              onError={(msg) => setComposerError(msg)}
            />
          ) : (
            <form className="dash-dm-composer nx-capsule-composer" onSubmit={handleSubmit}>
              <AttachMenuButton
                disabled={!canSend || Boolean(uploadState)}
                onAddFiles={addFiles}
                onError={(msg) => setComposerError(msg)}
              />

              <textarea
                ref={composerRef}
                rows={1}
                className="dash-dm-composer-input"
                disabled={!canSend}
                maxLength={MAX_DM_TEXT_LENGTH}
                placeholder={
                  isBlocked
                    ? "Conversation blocked"
                    : isDeclined
                      ? "Request declined"
                      : !peerHasKey
                        ? `Waiting for @${peerUsername}'s encryption key...`
                        : `Message @${peerUsername}`
                }
                aria-label={`Message ${peerUsername}`}
                value={draft}
                onChange={(e) => handleDraftChange(e.target.value)}
                onBlur={() => setTypingState(myUid, conversation.id, false)}
                onKeyDown={handleComposerKeyDown}
                onPaste={handlePaste}
              />

              <div className="nx-composer-trailing">
                <button
                  type="button"
                  className={`nx-composer-icon-btn ${emojiOpen ? "is-active" : ""}`}
                  disabled={!canSend}
                  aria-label="Insert emoji"
                  aria-expanded={emojiOpen}
                  title="Emoji"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => setEmojiOpen((prev) => !prev)}
                >
                  <Smile size={16.5} strokeWidth={1.85} />
                </button>
                <button
                  type="button"
                  className="nx-composer-icon-btn"
                  disabled={!canSend || Boolean(uploadState)}
                  aria-label="Record voice message"
                  title="Voice message"
                  onClick={() => {
                    setEmojiOpen(false);
                    setComposerError(null);
                    setIsRecording(true);
                  }}
                >
                  <Mic size={16} strokeWidth={1.85} />
                </button>
                <span className="nx-composer-divider" aria-hidden="true" />
                <button
                  type="submit"
                  className="dash-dm-send-btn"
                  disabled={!canSend || Boolean(uploadState) || (!draft.trim() && pendingFiles.length === 0)}
                  aria-label="Send message"
                  title={sendingCount > 0 ? "Sending... (Enter to send another)" : "Send (Enter)"}
                >
                  {uploadState ? (
                    <Loader2 size={14} strokeWidth={2.2} className="is-spinning" />
                  ) : (
                    <ArrowUp size={15.5} strokeWidth={2.35} />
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

      {/* Context Menu / Mobile Obsidian Bottom Action Sheet */}
      {menuState &&
        (menuState.asSheet ? (
          <div className="dash-action-sheet-backdrop" role="presentation" onClick={() => setMenuState(null)}>
            <div
              className="dash-action-sheet"
              role="menu"
              aria-label="Message actions"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="dash-sheet-handle" aria-hidden="true" />
              <div className="dash-sheet-preview">
                {menuState.msg.text ||
                  (menuState.msg.attachments?.length
                    ? describeAttachmentListPreview(menuState.msg.attachments)
                    : "Message")}
              </div>
              <div className="dash-sheet-actions">{renderMenuItems(menuState.msg, true)}</div>
            </div>
          </div>
        ) : (
          <div
            ref={contextMenuRef}
            className="dash-context-menu"
            role="menu"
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
              commitPendingSend(nextPending);
            }
          }}
        />
      )}
    </div>
  );
}

export function FriendDmInfoPanel({
  myUid,
  conversation,
  messages,
  safetyFingerprint,
  peerHasKey,
  onSaveNickname,
  onMute,
  onToggleBlock,
  onRemoveFriend,
  onJumpToMessage,
  onTogglePin,
  onRemoveNote,
  onClosePanel,
}: FriendDmInfoPanelProps) {
  const [panelTab, setPanelTab] = useState<"pinned" | "notes">("pinned");
  const [copiedKey, setCopiedKey] = useState(false);
  const [editingNick, setEditingNick] = useState(false);
  const [nickDraft, setNickDraft] = useState(conversation.nickname || "");
  const [nickBusy, setNickBusy] = useState(false);
  const [muteMenuOpen, setMuteMenuOpen] = useState(false);
  const muteWrapRef = useRef<HTMLDivElement | null>(null);
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);
  const privacyPrefs = usePrivacyPrefs();
  const [holdPct, setHoldPct] = useState(0);

  useEffect(() => {
    setPanelTab("pinned");
    setCopiedKey(false);
    setEditingNick(false);
    setNickDraft(conversation.nickname || "");
    setNickBusy(false);
    setMuteMenuOpen(false);
    setAvatarPreviewOpen(false);
  }, [conversation.id]);

  useEffect(() => {
    if (!muteMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (muteWrapRef.current && !muteWrapRef.current.contains(e.target as Node)) {
        setMuteMenuOpen(false);
      }
    };
    const onEsc = (e: globalThis.KeyboardEvent) => {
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

  useEffect(() => {
    if (!avatarPreviewOpen) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setAvatarPreviewOpen(false);
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [avatarPreviewOpen]);
  const holdRafRef = useRef<number | null>(null);
  const holdStartRef = useRef(0);

  const [muteTick, setMuteTick] = useState(0);
  useEffect(() => {
    if (!conversation.muted || !conversation.mutedUntilMs || conversation.mutedUntilMs <= 0) return;
    const t = window.setInterval(() => setMuteTick((n) => n + 1), 30_000);
    return () => window.clearInterval(t);
  }, [conversation.muted, conversation.mutedUntilMs]);
  void muteTick;

  const isMutedNow =
    conversation.muted &&
    (typeof conversation.mutedUntilMs !== "number" ||
      conversation.mutedUntilMs <= 0 ||
      Date.now() < conversation.mutedUntilMs);

  const muteOptions: Array<{ label: string; ms: number | null }> = [
    { label: "5 minutes", ms: 5 * 60_000 },
    { label: "15 minutes", ms: 15 * 60_000 },
    { label: "1 hour", ms: 60 * 60_000 },
    { label: "12 hours", ms: 12 * 60 * 60_000 },
    { label: "1 day", ms: 24 * 60 * 60_000 },
    { label: "3 days", ms: 3 * 24 * 60 * 60_000 },
    { label: "1 week", ms: 7 * 24 * 60 * 60_000 },
    { label: "Until I turn it back on", ms: null },
  ];

  const formatMuteRemaining = (): string => {
    if (!isMutedNow) return "Mute";
    if (!conversation.mutedUntilMs || conversation.mutedUntilMs <= 0) return "Unmute";
    const diffMin = Math.ceil((conversation.mutedUntilMs - Date.now()) / 60_000);
    if (diffMin < 60) return `Unmute (${diffMin}m)`;
    const diffHrs = Math.ceil(diffMin / 60);
    if (diffHrs < 24) return `Unmute (${diffHrs}h)`;
    return `Unmute (${Math.ceil(diffHrs / 24)}d)`;
  };

  useEffect(() => {
    return () => {
      if (holdRafRef.current !== null) cancelAnimationFrame(holdRafRef.current);
    };
  }, []);

  const stopHoldRemove = () => {
    if (holdRafRef.current !== null) {
      cancelAnimationFrame(holdRafRef.current);
      holdRafRef.current = null;
    }
    setHoldPct(0);
  };

  const startHoldRemove = () => {
    stopHoldRemove();
    holdStartRef.current = performance.now();
    const tick = (now: number) => {
      const pct = Math.min(100, ((now - holdStartRef.current) / 900) * 100);
      setHoldPct(pct);
      if (pct >= 100) {
        stopHoldRemove();
        onRemoveFriend();
      } else {
        holdRafRef.current = requestAnimationFrame(tick);
      }
    };
    holdRafRef.current = requestAnimationFrame(tick);
  };

  const peerUsername = conversation.peerProfile?.username || "User";
  const peerLabel = conversation.nickname?.trim() || `@${peerUsername}`;
  const peerAvatarUrl = conversation.peerProfile?.avatarDataUrl ?? null;
  const isBlocked = conversation.status === "blocked";
  const blockedByMe = isBlocked && conversation.blockedBy === myUid;
  const blockedByPeer = isBlocked && !blockedByMe;

  const pinnedMessages = useMemo(
    () => messages.filter((m) => m.pinned).slice().reverse(),
    [messages]
  );
  const notedMessages = useMemo(
    () => messages.filter((m) => m.note && m.note.trim().length > 0).slice().reverse(),
    [messages]
  );

  const copySafetyCode = async () => {
    if (!safetyFingerprint) return;
    try {
      await navigator.clipboard.writeText(safetyFingerprint);
      setCopiedKey(true);
      window.setTimeout(() => setCopiedKey(false), 1600);
    } catch {
      // ignore
    }
  };

  const handleSaveNick = async () => {
    if (!onSaveNickname) return;
    setNickBusy(true);
    try {
      await onSaveNickname(nickDraft.trim() || null);
      setEditingNick(false);
    } catch (err) {
      emitUiHint("Nickname failed", toUserErrorMessage(err, "Could not save nickname."), "warning");
    } finally {
      setNickBusy(false);
    }
  };

  return (
    <aside className="dash-context-panel dash-ci-panel" aria-label={`Details for @${peerUsername}`}>
      <div className="dash-ci-top">
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <ShieldCheck size={15} strokeWidth={1.9} className="dash-muted-icon" aria-hidden="true" />
            <h2 className="dash-headline-md">Contact Info</h2>
          </div>
          {onClosePanel && (
            <button
              type="button"
              className="dash-ci-close-btn"
              aria-label="Close contact info"
              title="Close panel"
              onClick={onClosePanel}
            >
              <X size={15} strokeWidth={2} />
            </button>
          )}
        </div>

        {/* Identity & Quick Keyblock Actions */}
        <section className="dash-ci-section">
          <div className="dash-ci-identity-row">
            <div className="dash-ci-identity-left">
              <Avatar
                label={conversation.nickname || peerUsername}
                src={peerAvatarUrl}
                className="dash-ci-avatar"
                online={privacyPrefs.shareLastSeen && conversation.peerOnline}
                ariaLabel={peerAvatarUrl ? `Preview ${peerUsername}'s avatar` : `${peerUsername} avatar`}
                onClick={peerAvatarUrl ? () => setAvatarPreviewOpen(true) : undefined}
              />
              <div className="dash-info-identity-copy">
                <span className="dash-ci-kicker">CONTACT</span>
                {editingNick ? (
                  <div className="dash-nick-edit-row">
                    <input
                      type="text"
                      maxLength={32}
                      autoFocus
                      className="dash-nick-input"
                      value={nickDraft}
                      placeholder={`Nickname for @${peerUsername}`}
                      onChange={(e) => setNickDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleSaveNick();
                        else if (e.key === "Escape") setEditingNick(false);
                      }}
                    />
                    <button type="button" className="dash-ci-edit-btn" disabled={nickBusy} onClick={() => void handleSaveNick()} aria-label="Save nickname">
                      <Check size={13} strokeWidth={2.2} />
                    </button>
                  </div>
                ) : (
                  <span className="dash-ci-name">{peerLabel}</span>
                )}
                <span className="dash-ci-sub">
                  @{peerUsername}
                  {privacyPrefs.shareLastSeen
                    ? ` · ${conversation.peerOnline ? "Online" : formatLastSeen(conversation.peerLastSeenAt)}`
                    : ""}
                </span>
              </div>
            </div>
            {onSaveNickname && !editingNick && (
              <button
                type="button"
                className="dash-ci-edit-btn"
                title="Set private nickname (only you see this)"
                aria-label="Edit nickname"
                onClick={() => {
                  setNickDraft(conversation.nickname || "");
                  setEditingNick(true);
                }}
              >
                <Pencil size={13} strokeWidth={1.9} />
              </button>
            )}
          </div>

          <div className="dash-saved-stats" aria-label="Conversation counts">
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
                    onMute(false, null);
                  } else {
                    setMuteMenuOpen((v) => !v);
                  }
                }}
              >
                <span className="dash-ci-notch" aria-hidden="true" />
                {isMutedNow ? <Bell size={14} strokeWidth={1.9} /> : <BellOff size={14} strokeWidth={1.9} />}
                <span>{formatMuteRemaining()}</span>
              </button>
              <button
                type="button"
                className="dash-ci-kb-btn dash-ci-kb-btn--danger"
                disabled={blockedByPeer}
                onClick={onToggleBlock}
              >
                <span className="dash-ci-notch dash-ci-notch--danger" aria-hidden="true" />
                <Ban size={14} strokeWidth={1.9} />
                <span>{blockedByMe ? "Unblock" : blockedByPeer ? "Blocked" : "Block"}</span>
              </button>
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
                  {muteOptions.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      role="menuitem"
                      className="dash-mute-option"
                      onClick={() => {
                        setMuteMenuOpen(false);
                        onMute(true, opt.ms === null ? null : Date.now() + opt.ms);
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Safety Number Section */}
        <section className="dash-ci-section">
          <div className="dash-ci-safety-head">
            <span className="dash-ci-safety-label">
              <ShieldCheck size={13} strokeWidth={2} />
              <span>SAFETY NUMBER</span>
            </span>
            {peerHasKey && safetyFingerprint && (
              <span className="dash-ci-verified">KEY ACTIVE</span>
            )}
          </div>
          {peerHasKey && safetyFingerprint ? (
            <>
              <button
                type="button"
                className="dash-ci-safety-btn"
                onClick={() => void copySafetyCode()}
                title="Copy safety number"
              >
                <span className="dash-ci-safety-code">
                  {copiedKey ? "Copied to clipboard" : safetyFingerprint}
                </span>
                <span className="dash-ci-safety-sep" aria-hidden="true" />
                {copiedKey ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
              </button>
              <p className="dash-ci-safety-desc">
                Compare with @{peerUsername} to verify end-to-end encryption.
              </p>
            </>
          ) : (
            <p className="dash-ci-safety-desc">
              Safety code will appear once @{peerUsername} unlocks encrypted chat.
            </p>
          )}
        </section>

        {/* Underline Pinned / Notes Tabs */}
        <div className="dash-ci-tabs-wrap">
          <div role="tablist" aria-label="Conversation items" className="dash-ci-tabs">
            <span className="dash-ci-tabs-sep" aria-hidden="true" />
            <button
              role="tab"
              type="button"
              aria-selected={panelTab === "pinned"}
              className={`dash-ci-tab ${panelTab === "pinned" ? "is-active" : ""}`}
              onClick={() => setPanelTab("pinned")}
            >
              <Pin size={13} strokeWidth={1.9} />
              <span>Pinned</span>
            </button>
            <button
              role="tab"
              type="button"
              aria-selected={panelTab === "notes"}
              className={`dash-ci-tab ${panelTab === "notes" ? "is-active" : ""}`}
              onClick={() => setPanelTab("notes")}
            >
              <FileText size={13} strokeWidth={1.9} />
              <span>Notes</span>
            </button>
          </div>

          <div className="dash-ci-list">
            {panelTab === "pinned" ? (
              pinnedMessages.length === 0 ? (
                <p className="dash-ci-empty">No pinned messages yet.</p>
              ) : (
                pinnedMessages.map((msg) => (
                  <div key={msg.id} className="dash-ci-quote">
                    <div className="dash-ci-quote-head">
                      <span className="dash-ci-quote-meta">
                        <strong>{msg.authorUid === myUid ? "You" : peerLabel}</strong>
                        <span>· {msg.timestamp}</span>
                      </span>
                      {conversation.status !== "blocked" && conversation.status !== "declined" && (
                        <button
                          type="button"
                          className="dash-ci-quote-x"
                          aria-label="Unpin message"
                          onClick={() => onTogglePin(msg)}
                        >
                          <X size={12} strokeWidth={2} />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      className="dash-ci-quote-body"
                      onClick={() => onJumpToMessage(msg.id)}
                    >
                      {msg.text ||
                        (msg.attachments && msg.attachments.length > 0
                          ? describeAttachmentListPreview(msg.attachments)
                          : "Message")}
                    </button>
                  </div>
                ))
              )
            ) : notedMessages.length === 0 ? (
              <p className="dash-ci-empty">
                Private notes you add are encrypted — only you see them.
              </p>
            ) : (
              notedMessages.map((msg) => (
                <div key={msg.id} className="dash-ci-quote">
                  <div className="dash-ci-quote-head">
                    <span className="dash-ci-quote-meta">
                      <strong>{buildReplySnippet(msg)}</strong>
                      <span>· {msg.timestamp}</span>
                    </span>
                    <button
                      type="button"
                      className="dash-ci-quote-x"
                      aria-label="Remove note"
                      onClick={() => onRemoveNote(msg.id)}
                    >
                      <X size={12} strokeWidth={2} />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="dash-ci-quote-body"
                    onClick={() => onJumpToMessage(msg.id)}
                  >
                    {msg.note}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {conversation.status === "accepted" && (
        <div className="dash-ci-footer">
          <button
            type="button"
            className="dash-hold-remove-btn"
            aria-label="Hold to remove friend"
            onPointerDown={startHoldRemove}
            onPointerUp={stopHoldRemove}
            onPointerLeave={stopHoldRemove}
            onPointerCancel={stopHoldRemove}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
                e.preventDefault();
                startHoldRemove();
              }
            }}
            onKeyUp={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                stopHoldRemove();
              }
            }}
            onBlur={stopHoldRemove}
          >
            <span className="dash-hold-remove-fill" style={{ width: `${holdPct}%` }} aria-hidden="true" />
            <span className="dash-ci-notch dash-ci-notch--danger dash-ci-notch--footer" aria-hidden="true" />
            <UserMinus size={14} strokeWidth={1.9} className="dash-hold-remove-fg" />
            <span className="dash-hold-remove-fg">Hold to Remove Friend</span>
          </button>
        </div>
      )}

      {avatarPreviewOpen && peerAvatarUrl &&
        createPortal(
          <div
            className="att-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={`@${peerUsername} profile picture`}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setAvatarPreviewOpen(false);
            }}
          >
            <div className="att-lightbox-bar">
              <span className="att-lightbox-title">{peerLabel} · @{peerUsername}</span>
              <div className="att-lightbox-actions">
                <button
                  type="button"
                  className="att-lightbox-btn"
                  aria-label="Close preview"
                  onClick={() => setAvatarPreviewOpen(false)}
                >
                  <X size={15} strokeWidth={2} />
                </button>
              </div>
            </div>
            <img src={peerAvatarUrl} alt={`@${peerUsername}`} className="att-lightbox-img nx-pfp-zoom-img" />
          </div>,
          document.body
        )}
    </aside>
  );
}
