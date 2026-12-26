import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Ban,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Clock,
  Copy,
  CornerUpLeft,
  Info,
  Loader2,
  Lock,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Reply,
  RotateCcw,
  Search,
  ShieldCheck,
  StickyNote,
  Trash2,
  UserMinus,
  X,
} from "lucide-react";
import {
  canEditMessage,
  getEditRemainingMs,
  type ReplyRef,
} from "../services/chatSync";
import {
  acceptRequest,
  blockUser,
  declineRequest,
  deleteDmMessage,
  editDmMessage,
  healStaleConversationPreview,
  markConversationRead,
  MAX_DM_TEXT_LENGTH,
  sendDmMessage,
  setConversationMuted,
  setDmMessageNote,
  setTypingState,
  subscribeConversationMessages,
  togglePinDmMessage,
  unblockUser,
  type ConversationSummary,
  type DmMessage,
} from "../services/dmService";
import {
  setActiveConversationId,
  setConversationMutedLocal,
} from "../services/notificationService";
import { MessageGestureItem, type MessageMenuCoords } from "./MessageGestureItem";
import { emitUiHint } from "./NotificationToast";
import { RichMessageBody } from "./RichMessageBody";

interface FriendDmViewProps {
  myUid: string;
  myDisplayName: string;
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
}

interface FriendDmInfoPanelProps {
  myUid: string;
  conversation: ConversationSummary;
  messages: DmMessage[];
  safetyFingerprint: string | null;
  peerHasKey: boolean;
  onToggleMute: () => void;
  onToggleBlock: () => void;
  onRemoveFriend: () => void;
  onJumpToMessage: (id: string) => void;
  onTogglePin: (msg: DmMessage) => void;
  onRemoveNote: (msgId: string) => void;
}

interface MenuState {
  msg: DmMessage;
  x: number;
  y: number;
  asSheet: boolean;
}

const GROUP_WINDOW_MS = 5 * 60 * 1000;

function isCompactViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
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

function formatLastSeen(lastSeenAt: number | null): string {
  if (!lastSeenAt) return "Offline";
  const diffMin = Math.floor((Date.now() - lastSeenAt) / 60_000);
  if (diffMin < 1) return "Last seen just now";
  if (diffMin < 60) return `Last seen ${diffMin}m ago`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `Last seen ${diffHrs}h ago`;
  return `Last seen ${new Date(lastSeenAt).toLocaleDateString()}`;
}

function buildReplySnippet(msg: DmMessage): string {
  const clean = msg.text.replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean;
  return "Message";
}

export function FriendDmView({
  myUid,
  myDisplayName,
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
}: FriendDmViewProps) {
  const [messages, setMessages] = useState<DmMessage[]>([]);
  const [optimisticMsgs, setOptimisticMsgs] = useState<DmMessage[]>([]);
  const [peerHasKey, setPeerHasKey] = useState<boolean>(conversation.peerHasKey);
  const [safetyFingerprint, setSafetyFingerprint] = useState<string | null>(
    conversation.safetyFingerprint ?? null
  );
  const [peerTyping, setPeerTyping] = useState<boolean>(conversation.peerTyping);
  const [peerLastReadAt, setPeerLastReadAt] = useState<number>(conversation.peerLastReadAt);
  const [peerLastDeliveredAt, setPeerLastDeliveredAt] = useState<number>(
    Math.max(conversation.peerLastDeliveredAt, conversation.peerLastReadAt)
  );
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [loading, setLoading] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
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

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const inFlightRetryRef = useRef<Set<string>>(new Set());
  const prevCountRef = useRef(0);
  const lastMarkedKeyRef = useRef<string | null>(null);
  const lastMarkedAtRef = useRef<number>(0);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);
  const onMessagesSnapshotRef = useRef(onMessagesSnapshot);
  onMessagesSnapshotRef.current = onMessagesSnapshot;
  const conversationMetaRef = useRef({
    unreadCount: conversation.unreadCount,
    myLastReadAt: conversation.myLastReadAt,
    lastMessageAt: conversation.lastMessageAt,
    lastMessageId: conversation.lastMessageId,
  });
  conversationMetaRef.current = {
    unreadCount: conversation.unreadCount,
    myLastReadAt: conversation.myLastReadAt,
    lastMessageAt: conversation.lastMessageAt,
    lastMessageId: conversation.lastMessageId,
  };

  const peerUsername = conversation.peerProfile?.username || "User";
  const peerInitial = peerUsername.charAt(0).toUpperCase();
  const isIncomingPending =
    conversation.status === "pending" && conversation.recipientUid === myUid;
  const isOutgoingPending =
    conversation.status === "pending" && conversation.initiatorUid === myUid;
  const isBlocked = conversation.status === "blocked";
  const blockedByMe = isBlocked && conversation.blockedBy === myUid;
  const isDeclined = conversation.status === "declined";

  const canSend = !isBlocked && !isDeclined && peerHasKey;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  // Register active conversation so notificationService suppresses duplicate toasts
  useEffect(() => {
    lastMarkedKeyRef.current = null;
    lastMarkedAtRef.current = 0;
    setActiveConversationId(conversation.id);
    const tryMarkVisibleRead = () => {
      if (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus())) {
        return;
      }
      const meta = conversationMetaRef.current;
      if (meta.unreadCount > 0 || meta.lastMessageAt > meta.myLastReadAt) {
        const readAt = meta.lastMessageAt > 0 ? meta.lastMessageAt : undefined;
        if (readAt && readAt > lastMarkedAtRef.current) {
          lastMarkedAtRef.current = readAt;
        }
        void markConversationRead(myUid, conversation.id, readAt).catch((err) => {
          console.warn("[NexusDM] Could not mark conversation read on open/focus:", err);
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

  // Keep peer tick cursors synced promptly even when summary updates arrive first.
  useEffect(() => {
    setPeerLastReadAt((prev) => Math.max(prev, conversation.peerLastReadAt));
    setPeerLastDeliveredAt((prev) =>
      Math.max(prev, conversation.peerLastDeliveredAt, conversation.peerLastReadAt)
    );
  }, [conversation.peerLastReadAt, conversation.peerLastDeliveredAt]);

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
        setSafetyFingerprint(meta.safetyFingerprint);
        setPeerTyping(meta.peerTyping);
        setPeerLastReadAt(meta.peerLastReadAt);
        setPeerLastDeliveredAt(Math.max(meta.peerLastDeliveredAt, meta.peerLastReadAt));
        setDecryptFailures(meta.decryptFailures);
        if (meta.peerHasKey && meta.safetyFingerprint) {
          setStreamError(null);
        }
        setLoading(false);

        // Remove optimistic placeholders that have landed in Firestore
        const confirmedIds = new Set(msgs.map((m) => m.id));
        setOptimisticMsgs((prev) => prev.filter((o) => o.deliveryStatus === "error" || !confirmedIds.has(o.id)));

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

        // Mark latest incoming message as read only when window is visible AND focused
        // so unfocused open windows stay on double grey tick (delivered) until seen.
        const isFocused =
          !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
        if (isFocused && msgs.length > 0) {
          const last = msgs[msgs.length - 1];
          if (last.authorUid !== myUid) {
            const markKey = `${conversation.id}:${last.id}`;
            const convMeta = conversationMetaRef.current;
            const readThreshold = Math.max(convMeta.myLastReadAt, lastMarkedAtRef.current);
            const needsMark =
              lastMarkedKeyRef.current !== markKey &&
              (convMeta.unreadCount > 0 || last.createdAtMs > readThreshold);
            if (needsMark) {
              lastMarkedKeyRef.current = markKey;
              lastMarkedAtRef.current = Math.max(lastMarkedAtRef.current, last.createdAtMs);
              void markConversationRead(myUid, conversation.id, last.createdAtMs).catch((err) => {
                console.warn("[NexusDM] Could not mark incoming message read:", err);
              });
            }
          }
        }
      },
      (errMsg) => {
        setStreamError(errMsg);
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

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mergedMessages.filter((msg) => {
      if (filterMode === "pinned" && !msg.pinned) return false;
      if (filterMode === "notes" && (!msg.note || !msg.note.trim())) return false;
      if (q) {
        const inText = msg.text.toLowerCase().includes(q);
        const inNote = msg.note ? msg.note.toLowerCase().includes(q) : false;
        if (!inText && !inNote) return false;
      }
      return true;
    });
  }, [mergedMessages, filterMode, searchQuery]);

  const isFiltered = filterMode !== "all" || searchQuery.trim().length > 0;
  const pinnedCount = useMemo(() => mergedMessages.filter((m) => m.pinned).length, [mergedMessages]);
  const notesCount = useMemo(
    () => mergedMessages.filter((m) => m.note && m.note.trim().length > 0).length,
    [mergedMessages]
  );

  useEffect(() => {
    if ((mergedMessages.length > prevCountRef.current || peerTyping) && !isFiltered) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevCountRef.current = mergedMessages.length;
  }, [mergedMessages.length, peerTyping, isFiltered]);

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
    };
  }, []);

  useEffect(() => {
    if (!menuState) return;
    const close = () => setMenuState(null);
    const handleDown = (e: globalThis.MouseEvent) => {
      if (!menuState.asSheet && contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setMenuState(null);
      }
    };
    const handleEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setMenuState(null);
    };
    window.addEventListener("mousedown", handleDown);
    window.addEventListener("keydown", handleEsc);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", handleDown);
      window.removeEventListener("keydown", handleEsc);
      window.removeEventListener("resize", close);
    };
  }, [menuState]);

  const scrollToMessage = useCallback((id: string) => {
    setFilterMode("all");
    setSearchQuery("");
    setPendingScrollId(id);
  }, []);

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
    } else if (!loading && !mergedMessages.some((m) => m.id === pendingScrollId)) {
      setPendingScrollId(null);
    }
  }, [pendingScrollId, filterMode, searchQuery, mergedMessages.length, loading, mergedMessages]);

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

  const dispatchSend = async (
    text: string,
    replyTo?: ReplyRef,
    retryId?: string,
    restoreOnPreOptimisticError?: { text: string; replyTarget: ReplyRef | null }
  ) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.length > MAX_DM_TEXT_LENGTH) {
      if (restoreOnPreOptimisticError) {
        setDraft((prev) => (prev ? prev : restoreOnPreOptimisticError.text));
        setReplyTarget((prev) => prev ?? restoreOnPreOptimisticError.replyTarget);
      }
      setComposerError(`Message exceeds ${MAX_DM_TEXT_LENGTH} characters.`);
      return;
    }

    const clientMessageId = retryId || `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    if (retryId) {
      if (inFlightRetryRef.current.has(retryId)) return;
      inFlightRetryRef.current.add(retryId);
      setOptimisticMsgs((prev) =>
        prev.map((m) => (m.id === retryId ? { ...m, deliveryStatus: "sending" } : m))
      );
    }

    setSendingCount((c) => c + 1);
    setComposerError(null);
    setTypingState(myUid, conversation.id, false);
    let optimisticAdded = Boolean(retryId);

    try {
      await sendDmMessage(myUid, vaultKey, conversation.peerUid, trimmed, {
        replyTo,
        clientMessageId,
        isRetry: Boolean(retryId),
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
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Could not send encrypted message.";
      setComposerError(errMsg);
      if (!optimisticAdded && restoreOnPreOptimisticError) {
        setDraft((prev) => (prev ? prev : restoreOnPreOptimisticError.text));
        setReplyTarget((prev) => prev ?? restoreOnPreOptimisticError.replyTarget);
      } else {
        setOptimisticMsgs((prev) =>
          prev.map((m) => (m.id === clientMessageId ? { ...m, deliveryStatus: "error" } : m))
        );
      }
    } finally {
      if (retryId) inFlightRetryRef.current.delete(retryId);
      setSendingCount((c) => Math.max(0, c - 1));
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend || !draft.trim()) return;
    const textToSend = draft;
    const replyToSend = replyTarget;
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
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!canSend || !draft.trim()) return;
      const textToSend = draft;
      const replyToSend = replyTarget;
      setDraft("");
      setReplyTarget(null);
      void dispatchSend(textToSend, replyToSend ?? undefined, undefined, {
        text: textToSend,
        replyTarget: replyToSend,
      });
    }
  };

  const handleReplyAction = (msg: DmMessage) => {
    setReplyTarget({ id: msg.id, snippet: buildReplySnippet(msg) });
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
      setEditError(err instanceof Error ? err.message : "Could not edit message.");
    }
  };

  const startNoteEditing = (msg: DmMessage) => {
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
      emitUiHint("Note error", err instanceof Error ? err.message : "Could not save note.", "warning");
    }
  };

  const handleCopy = async (msg: DmMessage) => {
    if (!msg.text) return;
    try {
      await navigator.clipboard.writeText(msg.text);
      setCopiedId(msg.id);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  const handleRequestDelete = (msg: DmMessage) => {
    if (msg.authorUid !== myUid) return;
    if (skipDeleteConfirm) {
      void deleteDmMessage(myUid, conversation.id, msg, vaultKey, conversation.peerUid).catch((err) => {
        emitUiHint("Delete failed", err instanceof Error ? err.message : "Could not delete message.", "warning");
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
      await deleteDmMessage(myUid, conversation.id, target, vaultKey, conversation.peerUid);
    } catch (err) {
      emitUiHint("Delete failed", err instanceof Error ? err.message : "Could not delete message.", "warning");
    }
  };

  const handleToggleMute = async () => {
    const prevMuted = conversation.muted;
    const next = !prevMuted;
    setConversationMutedLocal(conversation.id, next);
    try {
      await setConversationMuted(myUid, conversation.id, next);
      emitUiHint(
        next ? "Conversation muted" : "Notifications enabled",
        next ? `Muted alerts from @${peerUsername}.` : `Unmuted alerts from @${peerUsername}.`
      );
    } catch (err) {
      setConversationMutedLocal(conversation.id, prevMuted);
      emitUiHint(
        "Action failed",
        err instanceof Error ? err.message : "Could not update mute setting.",
        "warning"
      );
    }
  };

  const handleAccept = async () => {
    setActionBusy(true);
    try {
      await acceptRequest(myUid, conversation.id);
      emitUiHint("Request accepted", `You can now chat freely with @${peerUsername}.`);
    } catch (err) {
      emitUiHint("Action failed", err instanceof Error ? err.message : "Could not accept request.", "warning");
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
      emitUiHint("Action failed", err instanceof Error ? err.message : "Could not decline request.", "warning");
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
        emitUiHint("User blocked", `Blocked @${peerUsername}.`);
      }
    } catch (err) {
      emitUiHint("Action failed", err instanceof Error ? err.message : "Could not update block status.", "warning");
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
    const editable = isMine && canEditMessage(msg, nowMs);
    const itemCls = isSheet ? "dash-sheet-item" : "dash-ctx-item";
    const dangerCls = isSheet ? "dash-sheet-item dash-sheet-item--danger" : "dash-ctx-item dash-ctx-item--danger";

    return (
      <>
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

        {isMine && (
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

        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            void togglePinDmMessage(myUid, conversation.id, msg.id, !msg.pinned).catch((err) => {
              emitUiHint("Pin failed", err instanceof Error ? err.message : "Could not update pin.", "warning");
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
    <div className="dash-dm-view dash-fdm-view">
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
          <div className="dash-dm-header-identity">
            <div className="dash-avatar dash-avatar--sm dash-avatar--on-black" role="img" aria-label={`${peerUsername} avatar`}>
              <span>{peerInitial}</span>
              {conversation.peerOnline && <span className="dash-online-dot" aria-hidden="true" />}
            </div>
            <div className="dash-dm-header-titles">
              <div className="dash-dm-header-row">
                <h1 className="dash-headline-md">@{peerUsername}</h1>
                {conversation.status === "pending" && (
                  <span className="dash-request-tag">Request</span>
                )}
              </div>
              <span className="dash-dm-header-sub">
                {peerTyping ? (
                  <span className="dash-typing-subtitle">typing...</span>
                ) : peerHasKey ? (
                  <>
                    <Lock size={10} strokeWidth={2.2} aria-hidden="true" />
                    <span>End-to-end encrypted</span>
                  </>
                ) : (
                  <>
                    <AlertCircle size={10} strokeWidth={2.2} aria-hidden="true" />
                    <span>Awaiting peer encryption key</span>
                  </>
                )}
              </span>
            </div>
          </div>
        </div>

        <div className="dash-main-header-right">
          <button
            type="button"
            className={`dash-circle-action dash-tooltip-btn ${conversation.muted ? "is-active" : ""}`}
            data-tooltip={conversation.muted ? "Unmute" : "Mute"}
            aria-label={conversation.muted ? "Unmute conversation" : "Mute conversation"}
            onClick={() => void handleToggleMute()}
          >
            {conversation.muted ? (
              <BellOff size={14} strokeWidth={1.9} />
            ) : (
              <Bell size={14} strokeWidth={1.9} />
            )}
          </button>

          <button
            type="button"
            className={`dash-circle-action dash-tooltip-btn ${filterMode === "pinned" ? "is-active" : ""}`}
            data-tooltip={filterMode === "pinned" ? "Show all" : "Pinned"}
            aria-label="Filter pinned messages"
            aria-pressed={filterMode === "pinned"}
            onClick={() => setFilterMode((m) => (m === "pinned" ? "all" : "pinned"))}
          >
            <Pin size={14} strokeWidth={1.9} />
            {pinnedCount > 0 && <span className="dash-action-dot" aria-hidden="true" />}
          </button>

          <button
            type="button"
            className={`dash-circle-action dash-tooltip-btn ${searchOpen ? "is-active" : ""}`}
            data-tooltip="Search"
            aria-label="Search conversation"
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) setSearchQuery("");
                return !prev;
              });
            }}
          >
            <Search size={14} strokeWidth={1.9} />
          </button>

          <button
            type="button"
            className={`dash-circle-action dash-tooltip-btn ${infoPanelOpen ? "is-active" : ""}`}
            data-tooltip={infoPanelOpen ? "Hide Info" : "Peer Info & Safety Code"}
            aria-label={infoPanelOpen ? "Hide peer info panel" : "Show peer info and safety code"}
            aria-expanded={infoPanelOpen}
            onClick={onToggleInfoPanel}
          >
            {infoPanelOpen ? (
              <PanelRightClose size={14} strokeWidth={1.9} />
            ) : (
              <PanelRightOpen size={14} strokeWidth={1.9} />
            )}
          </button>
        </div>
      </div>

      {/* Collapsible Search Strip */}
      {searchOpen && (
        <div className="dash-dm-search-strip">
          <div className="dash-input-box">
            <Search size={14} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Search messages"
              placeholder="Search messages or private notes..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchQuery("");
                  setSearchOpen(false);
                }
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className="dash-input-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
              >
                <X size={13} strokeWidth={2} />
              </button>
            )}
          </div>
          <span className="dash-count-pill">
            {filteredMessages.length} {filteredMessages.length === 1 ? "MATCH" : "MATCHES"}
          </span>
        </div>
      )}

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
              Message request pending — waiting for <strong>@{peerUsername}</strong> to accept.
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

      {!peerHasKey && !isBlocked && !isDeclined && (
        <div className="dash-fdm-banner dash-fdm-banner--subtle" role="status">
          <div className="dash-fdm-banner-copy">
            <strong>Waiting for @{peerUsername}&apos;s encryption key</strong>
            <span>
              They haven&apos;t unlocked Nexus E2EE yet. Nexus never falls back to plaintext.
            </span>
          </div>
        </div>
      )}

      {/* Messages Timeline */}
      <div className="dash-dm-timeline dash-fdm-timeline" role="log" aria-label={`Conversation with ${peerUsername}`}>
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
                <div className="dash-avatar dash-avatar--hero dash-avatar--on-card">
                  <span>{peerInitial}</span>
                </div>
                <div className="dash-empty-copy">
                  <h2>@{peerUsername}</h2>
                  <p>
                    {peerHasKey
                      ? "End-to-end encrypted with ECDH P-256 + AES-GCM-256. Say hello!"
                      : `Once @${peerUsername} opens Nexus and unlocks their vault, you can exchange encrypted messages here.`}
                  </p>
                </div>
                {safetyFingerprint && (
                  <button
                    type="button"
                    className="dash-safety-chip"
                    onClick={onToggleInfoPanel}
                    title="View full safety code"
                  >
                    <ShieldCheck size={12} strokeWidth={2} />
                    <span>{safetyFingerprint}</span>
                  </button>
                )}
              </article>
            )}
          </div>
        ) : (
          <div className="dash-fdm-list">
            {filteredMessages.map((msg, idx) => {
              const prev = idx > 0 ? filteredMessages[idx - 1] : null;
              const dateKey = getDateKey(msg.createdAtMs);
              const prevDateKey = prev ? getDateKey(prev.createdAtMs) : null;
              const showDateDivider = dateKey !== null && dateKey !== prevDateKey;
              const dateLabel = showDateDivider ? formatDateDivider(msg.createdAtMs) : null;

              const isMine = msg.authorUid === myUid;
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
              const editable = isMine && canEditMessage(msg, nowMs);
              const remainingMs = editable ? getEditRemainingMs(msg, nowMs) : 0;
              const editedTooltip = msg.editedAt ? `Edited ${formatEditedTime(msg.editedAt)}` : undefined;
              const status = msg.deliveryStatus ?? "synced";
              const isRead = isMine && status === "synced" && peerLastReadAt >= msg.createdAtMs;
              const isDelivered =
                isMine &&
                status === "synced" &&
                !isRead &&
                peerLastDeliveredAt >= msg.createdAtMs;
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
                  : status === "error"
                    ? "Failed to send"
                    : isRead
                      ? "Read"
                      : isDelivered
                        ? "Delivered"
                        : "Sent";

              return (
                <div key={msg.id} className="dash-dm-entry-wrap">
                  {dateLabel && (
                    <div className="dash-dm-date-divider" role="separator">
                      <span>{dateLabel}</span>
                    </div>
                  )}

                  <MessageGestureItem
                    id={`fdm-msg-${msg.id}`}
                    isOwn={isMine}
                    canEdit={editable}
                    disabled={isEditing || isEditingNote}
                    ariaLabel={`${isMine ? myDisplayName : peerUsername}: ${msg.text}`}
                    className={`dash-fdm-row ${isMine ? "is-mine" : "is-peer"} ${isGrouped ? "is-grouped" : ""} ${msg.pinned ? "is-pinned" : ""} ${highlightedId === msg.id ? "is-highlighted" : ""}`}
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
                    <div className="dash-fdm-align">
                      {!isMine && !isGrouped && (
                        <div className="dash-avatar dash-avatar--sm dash-avatar--on-black dash-fdm-avatar" aria-hidden="true">
                          <span>{peerInitial}</span>
                        </div>
                      )}
                      {!isMine && isGrouped && <div className="dash-fdm-avatar-spacer" aria-hidden="true" />}

                      <div className={`dash-fdm-bubble ${isMine ? "is-mine" : "is-peer"} ${status === "error" ? "is-error" : ""}`}>
                        {msg.replyTo && (
                          <button
                            type="button"
                            className="dash-fdm-reply-quote"
                            onClick={() => scrollToMessage(msg.replyTo!.id)}
                          >
                            <CornerUpLeft size={10.5} strokeWidth={2.1} aria-hidden="true" />
                            <span>{msg.replyTo.snippet}</span>
                          </button>
                        )}

                        {msg.pinned && (
                          <div className="dash-fdm-pin-label">
                            <Pin size={9.5} strokeWidth={2.2} />
                            <span>Pinned</span>
                          </div>
                        )}

                        {isEditing ? (
                          <div className="dash-dm-edit-box">
                            <textarea
                              className="dash-dm-edit-input"
                              rows={2}
                              autoFocus
                              value={editDraft}
                              onChange={(e) => {
                                setEditDraft(e.target.value);
                                if (editError) setEditError(null);
                              }}
                              onKeyDown={(e) => {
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
                          <RichMessageBody text={msg.text} />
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
                              placeholder="Add private note..."
                              value={noteDraft}
                              onChange={(e) => setNoteDraft(e.target.value)}
                              onKeyDown={(e) => {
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
                                      emitUiHint("Note error", err instanceof Error ? err.message : "Could not remove note.", "warning");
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
                              <StickyNote size={10.5} strokeWidth={2} />
                              <span className="dash-msg-note-text">{msg.note}</span>
                            </button>
                          )
                        )}

                        <div className="dash-fdm-meta">
                          <span className="dash-dm-time">{msg.timestamp}</span>
                          {msg.editedAt && (
                            <span className="dash-dm-edited-meta" title={editedTooltip}>
                              (edited)
                            </span>
                          )}
                          {isMine && (
                            <span
                              className={`dash-msg-status dash-msg-status--${status} ${tickStateClass}`}
                              title={tickTitle}
                              aria-label={tickTitle}
                            >
                              {status === "sending" ? (
                                <Clock size={10.5} strokeWidth={2.1} />
                              ) : status === "error" ? (
                                <AlertCircle size={11} strokeWidth={2.2} />
                              ) : isRead || isDelivered ? (
                                <CheckCheck size={13} strokeWidth={2.25} />
                              ) : (
                                <Check size={11.5} strokeWidth={2.2} />
                              )}
                            </span>
                          )}
                        </div>

                        {status === "error" && (
                          <button
                            type="button"
                            className="dash-msg-retry-btn"
                            onClick={() => void dispatchSend(msg.text, msg.replyTo, msg.id)}
                          >
                            <RotateCcw size={11} strokeWidth={2.2} />
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Desktop hover toolbar */}
                    {!isEditing && (
                      <div className={`dash-dm-toolbar dash-fdm-toolbar ${isMine ? "is-mine" : "is-peer"}`} role="toolbar" aria-label="Message actions">
                        <button
                          type="button"
                          className="dash-toolbar-btn dash-tooltip-btn"
                          data-tooltip="Reply"
                          aria-label="Reply"
                          onClick={() => handleReplyAction(msg)}
                        >
                          <Reply size={13} strokeWidth={2} />
                        </button>
                        {isMine && (
                          <button
                            type="button"
                            className={`dash-toolbar-btn dash-tooltip-btn ${!editable ? "is-disabled" : ""}`}
                            data-tooltip={editable ? "Edit" : "Edit expired (15m)"}
                            aria-label="Edit message"
                            disabled={!editable}
                            onClick={() => startEditing(msg)}
                          >
                            <Pencil size={13} strokeWidth={2} />
                          </button>
                        )}
                        <button
                          type="button"
                          className={`dash-toolbar-btn dash-tooltip-btn ${msg.note ? "is-active" : ""}`}
                          data-tooltip={msg.note ? "Edit private note" : "Add private note"}
                          aria-label="Private note"
                          onClick={() => startNoteEditing(msg)}
                        >
                          <StickyNote size={13} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className={`dash-toolbar-btn dash-tooltip-btn ${msg.pinned ? "is-active" : ""}`}
                          data-tooltip={msg.pinned ? "Unpin" : "Pin"}
                          aria-label="Pin message"
                          onClick={() =>
                            void togglePinDmMessage(myUid, conversation.id, msg.id, !msg.pinned).catch((err) => {
                              emitUiHint("Pin failed", err instanceof Error ? err.message : "Could not update pin.", "warning");
                            })
                          }
                        >
                          {msg.pinned ? <PinOff size={13} strokeWidth={2} /> : <Pin size={13} strokeWidth={2} />}
                        </button>
                        <button
                          type="button"
                          className="dash-toolbar-btn dash-tooltip-btn"
                          data-tooltip={copiedId === msg.id ? "Copied" : "Copy"}
                          aria-label="Copy message"
                          onClick={() => void handleCopy(msg)}
                        >
                          {copiedId === msg.id ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={2} />}
                        </button>
                        {isMine && (
                          <button
                            type="button"
                            className="dash-toolbar-btn dash-toolbar-btn--danger dash-tooltip-btn"
                            data-tooltip="Delete"
                            aria-label="Delete message"
                            onClick={() => handleRequestDelete(msg)}
                          >
                            <Trash2 size={13} strokeWidth={2} />
                          </button>
                        )}
                      </div>
                    )}
                  </MessageGestureItem>
                </div>
              );
            })}

            {peerTyping && (
              <div className="dash-typing-row" aria-live="polite" aria-label={`${peerUsername} is typing`}>
                <div className="dash-avatar dash-avatar--sm dash-avatar--on-black" aria-hidden="true">
                  <span>{peerInitial}</span>
                </div>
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

      {/* Composer */}
      <div className="dash-dm-composer-wrap">
        {replyTarget && (
          <div className="dash-composer-reply-bar">
            <div className="dash-composer-reply-info">
              <Reply size={12} strokeWidth={2} />
              <span>Replying: {replyTarget.snippet}</span>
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
        )}

        {composerError && (
          <div className="dash-composer-error" role="alert">
            {composerError}
          </div>
        )}

        <form className="dash-dm-composer" onSubmit={handleSubmit}>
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
            onKeyDown={handleComposerKeyDown}
          />
          <button
            type="submit"
            className="dash-dm-send-btn"
            disabled={!canSend || !draft.trim()}
            aria-label="Send message"
            title={sendingCount > 0 ? "Sending... (Enter to send another)" : "Send (Enter)"}
          >
            <ArrowUp size={15} strokeWidth={2.4} />
          </button>
        </form>

        <div className="dash-e2ee-note">
          <Lock size={11} strokeWidth={2.1} aria-hidden="true" />
          <span>
            ECDH P-256 · End-to-end encrypted · {notesCount > 0 ? `${notesCount} private note${notesCount === 1 ? "" : "s"}` : "Swipe or drag right to reply"}
          </span>
        </div>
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
              <div className="dash-sheet-preview">{menuState.msg.text || "Message"}</div>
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

      {/* Delete confirmation */}
      {pendingDelete && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setPendingDelete(null);
              setDontShowAgain(false);
            }
          }}
        >
          <div className="modal-card dash-confirm-card" role="dialog" aria-modal="true" aria-labelledby="del-fdm-title">
            <div className="dash-confirm-head">
              <h2 id="del-fdm-title">Delete message?</h2>
              <p>This deletes your message for both participants.</p>
            </div>
            <div className="dash-confirm-preview">{pendingDelete.text}</div>
            <label className="dash-confirm-check">
              <input
                type="checkbox"
                checked={dontShowAgain}
                onChange={(e) => setDontShowAgain(e.target.checked)}
              />
              <span className={`checkbox-box dash-confirm-box ${dontShowAgain ? "is-checked" : ""}`}>
                {dontShowAgain && <Check size={11} strokeWidth={3} />}
              </span>
              <span>Don&apos;t show this again</span>
            </label>
            <div className="modal-actions dash-confirm-actions">
              <button
                type="button"
                className="modal-secondary-btn dash-confirm-btn"
                onClick={() => {
                  setPendingDelete(null);
                  setDontShowAgain(false);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger-btn dash-confirm-btn"
                autoFocus
                onClick={() => void handleConfirmDelete()}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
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
  onToggleMute,
  onToggleBlock,
  onRemoveFriend,
  onJumpToMessage,
  onTogglePin,
  onRemoveNote,
}: FriendDmInfoPanelProps) {
  const [panelTab, setPanelTab] = useState<"pinned" | "notes">("pinned");
  const [copiedKey, setCopiedKey] = useState(false);

  const peerUsername = conversation.peerProfile?.username || "User";
  const peerInitial = peerUsername.charAt(0).toUpperCase();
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

  return (
    <aside className="dash-context-panel" aria-label={`Details for @${peerUsername}`}>
      <div className="dash-context-header">
        <h2 className="dash-headline-md">Contact Info</h2>
        <Info size={14} strokeWidth={1.9} className="dash-muted-icon" aria-hidden="true" />
      </div>

      <article className="dash-profile-summary-card">
        <div className="dash-avatar dash-avatar--lg dash-avatar--on-card">
          <span>{peerInitial}</span>
          {conversation.peerOnline && <span className="dash-online-dot dash-online-dot--lg" aria-hidden="true" />}
        </div>
        <div className="dash-profile-summary-text">
          <h3>@{peerUsername}</h3>
          <span>{conversation.peerOnline ? "Online" : formatLastSeen(conversation.peerLastSeenAt)}</span>
        </div>

        <div className="dash-fdm-quick-actions">
          <button type="button" className="dash-fdm-action-pill" onClick={onToggleMute}>
            {conversation.muted ? <BellOff size={13} strokeWidth={2} /> : <Bell size={13} strokeWidth={2} />}
            <span>{conversation.muted ? "Unmute" : "Mute"}</span>
          </button>
          <button
            type="button"
            className="dash-fdm-action-pill dash-fdm-action-pill--danger"
            disabled={blockedByPeer}
            onClick={onToggleBlock}
          >
            <Ban size={13} strokeWidth={2} />
            <span>{blockedByMe ? "Unblock" : blockedByPeer ? "Blocked by peer" : "Block"}</span>
          </button>
        </div>
      </article>

      {/* Key Safety Code Fingerprint */}
      <article className="dash-safety-card">
        <div className="dash-safety-card-head">
          <ShieldCheck size={14} strokeWidth={2} />
          <span>Safety Number</span>
        </div>
        {peerHasKey && safetyFingerprint ? (
          <>
            <code className="dash-safety-code">{safetyFingerprint}</code>
            <p>Compare this code with @{peerUsername} to verify end-to-end encryption.</p>
            <button type="button" className="dash-pill-secondary dash-pill-secondary--sm" onClick={() => void copySafetyCode()}>
              {copiedKey ? <Check size={11} strokeWidth={2.3} /> : <Copy size={11} strokeWidth={2} />}
              <span>{copiedKey ? "Copied" : "Copy safety code"}</span>
            </button>
          </>
        ) : (
          <p>Safety code will appear once @{peerUsername} activates their E2EE key.</p>
        )}
      </article>

      {/* Pinned / Private Notes Tabs */}
      <div className="dash-pinned-section">
        <div role="tablist" aria-label="Conversation items" className="dash-segmented dash-panel-tabs">
          <button
            role="tab"
            type="button"
            aria-selected={panelTab === "pinned"}
            className={`dash-seg-tab ${panelTab === "pinned" ? "is-active" : ""}`}
            onClick={() => setPanelTab("pinned")}
          >
            Pinned ({pinnedMessages.length})
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={panelTab === "notes"}
            className={`dash-seg-tab ${panelTab === "notes" ? "is-active" : ""}`}
            onClick={() => setPanelTab("notes")}
          >
            Notes ({notedMessages.length})
          </button>
        </div>

        {panelTab === "pinned" ? (
          pinnedMessages.length === 0 ? (
            <article className="dash-quiet-card">
              <div className="dash-quiet-icon-well">
                <Pin size={14} strokeWidth={1.8} />
              </div>
              <h3>No pinned messages</h3>
              <p>Pin important messages in this chat for quick lookup.</p>
            </article>
          ) : (
            <div className="dash-pinned-list">
              {pinnedMessages.map((msg) => (
                <div key={msg.id} className="dash-pinned-item">
                  <button
                    type="button"
                    className="dash-pinned-item-body"
                    onClick={() => onJumpToMessage(msg.id)}
                  >
                    <span className="dash-pinned-snippet">{msg.text}</span>
                    <span className="dash-pinned-time">{msg.timestamp}</span>
                  </button>
                  <button
                    type="button"
                    className="dash-pinned-unpin"
                    aria-label="Unpin message"
                    onClick={() => onTogglePin(msg)}
                  >
                    <X size={13} strokeWidth={2} />
                  </button>
                </div>
              ))}
            </div>
          )
        ) : notedMessages.length === 0 ? (
          <article className="dash-quiet-card">
            <div className="dash-quiet-icon-well">
              <StickyNote size={14} strokeWidth={1.8} />
            </div>
            <h3>No private notes</h3>
            <p>Notes you add here are encrypted with your own vault key — your friend never sees them.</p>
          </article>
        ) : (
          <div className="dash-pinned-list">
            {notedMessages.map((msg) => (
              <div key={msg.id} className="dash-pinned-item">
                <button
                  type="button"
                  className="dash-pinned-item-body"
                  onClick={() => onJumpToMessage(msg.id)}
                >
                  <span className="dash-pinned-note-text">{msg.note}</span>
                  <span className="dash-pinned-time">{msg.text.slice(0, 42)}</span>
                </button>
                <button
                  type="button"
                  className="dash-pinned-unpin"
                  aria-label="Remove note"
                  onClick={() => onRemoveNote(msg.id)}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {conversation.status === "accepted" && (
        <button
          type="button"
          className="dash-recovery-row-btn dash-fdm-remove-btn"
          onClick={onRemoveFriend}
        >
          <UserMinus size={13} strokeWidth={2} />
          <span>Remove Friend</span>
        </button>
      )}
    </aside>
  );
}
