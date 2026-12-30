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
  ArrowUp,
  Check,
  Clock,
  Copy,
  CornerUpLeft,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  FileText,
  Film,
  Forward,
  Image as ImageIcon,
  KeyRound,
  ListChecks,
  Loader2,
  Lock,
  MessageSquare,
  Mic,
  Music,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Reply,
  RotateCcw,
  Search,
  ShieldCheck,
  Smile,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import {
  canEditMessage,
  classifyAttachment,
  describeAttachmentListPreview,
  formatFileSize,
  getEditRemainingMs,
  MAX_SELF_TEXT_LENGTH,
  type ReplyRef,
  type SelfMessage,
  type VaultStatus,
} from "../services/chatSync";
import { toUserErrorMessage } from "../services/authBridge";
import { startBatchDownload } from "../services/downloadManager";
import { MAX_MEDIA_FILE_BYTES } from "../services/e2ee";
import { MessageAttachments } from "./AttachmentPreview";
import { AttachMenuButton } from "./AttachMenuButton";
import { ImageUploadModal, type ImageUploadDraftItem } from "./ImageUploadModal";
import { Avatar } from "./Avatar";
import { EmojiPicker } from "./EmojiPicker";
import { MessageGestureItem, type MessageMenuCoords } from "./MessageGestureItem";
import { MultiSelectBar } from "./MultiSelectBar";
import { emitUiHint } from "./NotificationToast";
import { RichMessageBody } from "./RichMessageBody";
import { VoiceRecorderBar } from "./VoiceRecorderBar";

export type { SelfMessage };

interface PendingFile {
  id: string;
  file: File;
  kind: "image" | "video" | "audio" | "code" | "text" | "pdf" | "file";
  previewUrl?: string;
  spoiler?: boolean;
  alt?: string;
  reviewed?: boolean;
}

interface SelfDmViewProps {
  uid: string;
  displayName: string;
  initial: string;
  avatarDataUrl?: string | null;
  messages: SelfMessage[];
  vaultStatus: VaultStatus;
  vaultKey: CryptoKey | null;
  vaultError: string | null;
  hasRecoveryKey: boolean;
  decryptFailures: number;
  savedSpaceOpen: boolean;
  onToggleSavedSpace: () => void;
  onSetupVault: (passphrase: string) => Promise<void>;
  onUnlockVault: (passphrase: string) => Promise<void>;
  onRecoverVault: (recoveryKey: string, newPassphrase: string) => Promise<void>;
  onResetVault: () => Promise<void>;
  onRetryVault: () => void;
  skipDeleteConfirm: boolean;
  onConfirmSkipDelete: () => void;
  onSendMessage: (
    text: string,
    files: File[],
    replyTo: ReplyRef | undefined,
    onProgress: (label: string, pct: number) => void,
    fileExtras?: Array<{ spoiler?: boolean; alt?: string }>
  ) => Promise<void>;
  onRetryMessage?: (msg: SelfMessage) => Promise<void>;
  onEditMessage: (id: string, text: string) => Promise<void>;
  onSaveNote: (id: string, note: string | undefined) => Promise<void>;
  onDeleteMessage: (msg: SelfMessage) => Promise<void>;
  onTogglePin: (id: string) => Promise<void>;
  focusMessageId: string | null;
  onFocusHandled: () => void;
  onForward?: (text: string) => void;
}

interface SelfDmInfoPanelProps {
  displayName: string;
  username: string;
  initial: string;
  avatarDataUrl?: string | null;
  messages: SelfMessage[];
  hasRecoveryKey: boolean;
  recoveryKeyId?: string | null;
  onEditAvatar?: () => void;
  onSaveNickname?: (nickname: string | null) => Promise<void>;
  onOpenRecoveryModal: () => void;
  onJumpToMessage: (id: string) => void;
  onTogglePin: (id: string) => void;
  onRemoveNote: (id: string) => void;
  onClosePanel?: () => void;
}

interface MenuState {
  msg: SelfMessage;
  x: number;
  y: number;
  asSheet: boolean;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;

function formatDateDivider(iso?: string, createdAtMs?: number): string | null {
  const date =
    typeof createdAtMs === "number"
      ? new Date(createdAtMs)
      : iso
        ? new Date(iso)
        : null;
  if (!date || Number.isNaN(date.getTime())) return null;

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / (24 * 60 * 60 * 1000));

  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}

function getDateKey(iso?: string, createdAtMs?: number): string | null {
  const date =
    typeof createdAtMs === "number"
      ? new Date(createdAtMs)
      : iso
        ? new Date(iso)
        : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function formatEditedTime(editedAt?: number | string): string {
  if (editedAt === undefined || editedAt === null) return "";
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

function buildReplySnippet(msg: SelfMessage): string {
  const clean = msg.text.replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean;
  if (msg.attachments && msg.attachments.length > 0) {
    return describeAttachmentListPreview(msg.attachments);
  }
  return "Message";
}

function getCopyableText(msg: SelfMessage): string {
  if (msg.text.trim()) return msg.text;
  if (msg.attachments && msg.attachments.length > 0) {
    return msg.attachments.map((a) => a.name).join("\n");
  }
  return "";
}

function isCompactViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches;
}

export function SelfDmView({
  uid,
  displayName,
  initial,
  avatarDataUrl,
  messages,
  vaultStatus,
  vaultKey,
  vaultError,
  hasRecoveryKey,
  decryptFailures,
  savedSpaceOpen,
  onToggleSavedSpace,
  onSetupVault,
  onUnlockVault,
  onRecoverVault,
  onResetVault,
  onRetryVault,
  skipDeleteConfirm,
  onConfirmSkipDelete,
  onSendMessage,
  onRetryMessage,
  onEditMessage,
  onSaveNote,
  onDeleteMessage,
  onTogglePin,
  focusMessageId,
  onFocusHandled,
  onForward,
}: SelfDmViewProps) {
  const [visibleLimit, setVisibleLimit] = useState(120);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [imageModal, setImageModal] = useState<{
    mode: "confirm" | "edit";
    items: ImageUploadDraftItem[];
    initialIndex: number;
  } | null>(null);
  const [replyTarget, setReplyTarget] = useState<ReplyRef | null>(null);
  const [uploadState, setUploadState] = useState<{ label: string; pct: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [isRecording, setIsRecording] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [noteEditingId, setNoteEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<MenuState | null>(null);

  const [pendingDelete, setPendingDelete] = useState<SelfMessage | null>(null);
  const [dontShowAgain, setDontShowAgain] = useState(false);

  // Live clock tick so 15-minute edit window disables accurately in real time
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Sync passphrase vault gate form state
  const [unlockMode, setUnlockMode] = useState<"unlock" | "recover" | "reset">("unlock");
  const [passInput, setPassInput] = useState("");
  const [passConfirm, setPassConfirm] = useState("");
  const [recoveryInput, setRecoveryInput] = useState("");
  const [resetConfirmText, setResetConfirmText] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [vaultSubmitting, setVaultSubmitting] = useState(false);
  const [vaultFormError, setVaultFormError] = useState<string | null>(null);

  const switchUnlockMode = (next: "unlock" | "recover" | "reset") => {
    setUnlockMode(next);
    setPassInput("");
    setPassConfirm("");
    setRecoveryInput("");
    setResetConfirmText("");
    setShowPass(false);
    setVaultFormError(null);
  };

  const handleCloseEmoji = useCallback(() => setEmojiOpen(false), []);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const loadEarlierAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const prevCountRef = useRef(messages.length);
  const pendingFilesRef = useRef<PendingFile[]>([]);
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null);

  pendingFilesRef.current = pendingFiles;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  const filteredMessages = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return messages.filter((msg) => {
      if (query) {
        const inText = msg.text.toLowerCase().includes(query);
        const inNote = msg.note ? msg.note.toLowerCase().includes(query) : false;
        const inFile = msg.attachments
          ? msg.attachments.some((a) => a.name.toLowerCase().includes(query))
          : false;
        if (!inText && !inNote && !inFile) return false;
      }
      return true;
    });
  }, [messages, searchQuery]);

  const isFiltered = searchQuery.trim().length > 0;

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedMessages = selectMode
    ? filteredMessages.filter((m) => selectedIds.has(m.id))
    : [];

  const buildSelectedSelfText = () => {
    if (selectedMessages.length === 1) {
      return selectedMessages[0].text.trim() || (selectedMessages[0].attachments?.map((a) => a.name).join("\n") ?? "");
    }
    return selectedMessages
      .map((m) => `[${m.timestamp}] ${m.text.trim() || (m.attachments?.map((a) => a.name).join(", ") ?? "")}`)
      .join("\n");
  };

  const handleBulkCopy = () => {
    const text = buildSelectedSelfText().trim();
    if (!text) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        emitUiHint("Copied", `Copied ${selectedMessages.length} message${selectedMessages.length === 1 ? "" : "s"}.`);
        exitSelectMode();
      },
      () => emitUiHint("Copy failed", "Could not access clipboard.", "warning")
    );
  };

  const handleBulkForward = () => {
    if (!onForward) return;
    const text = buildSelectedSelfText().trim();
    if (!text) return;
    onForward(text);
    exitSelectMode();
  };

  const handleBulkDelete = async () => {
    const targets = selectedMessages.filter((m) => m.deliveryStatus !== "sending");
    if (targets.length === 0) {
      emitUiHint("Syncing", "Wait until messages finish sending before deleting.", "warning");
      return;
    }
    setBulkBusy(true);
    let ok = 0;
    try {
      for (const m of targets) {
        try {
          await onDeleteMessage(m);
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
  };

  useEffect(() => {
    if (messages.length > prevCountRef.current && !isFiltered) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevCountRef.current = messages.length;
  }, [messages.length, isFiltered]);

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

  const scrollToMessage = (id: string) => {
    setSearchQuery("");
    setPendingScrollId(id);
  };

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
    if (searchQuery !== "") return;
    const node = document.getElementById(`dm-msg-${pendingScrollId}`);
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedId(pendingScrollId);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1600);
      setPendingScrollId(null);
    } else if (vaultStatus === "unlocked") {
      const targetIdx = messages.findIndex((m) => m.id === pendingScrollId);
      if (targetIdx === -1) {
        setPendingScrollId(null);
      } else {
        const needed = messages.length - targetIdx;
        if (needed > visibleLimit) {
          setVisibleLimit(needed + 20);
        } else {
          setPendingScrollId(null);
        }
      }
    }
  }, [pendingScrollId, searchQuery, messages, vaultStatus, visibleLimit]);

  useEffect(() => {
    if (!focusMessageId) return;
    scrollToMessage(focusMessageId);
    onFocusHandled();
  }, [focusMessageId, onFocusHandled]);

  const addFiles = (fileList: FileList | File[]) => {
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
    if (vaultStatus !== "unlocked") return;
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (vaultStatus !== "unlocked") return;
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (vaultStatus !== "unlocked") return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (vaultStatus !== "unlocked") return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      addFiles(e.dataTransfer.files);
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

  const commitSend = async (list: PendingFile[]) => {
    if (vaultStatus !== "unlocked") return;
    const trimmed = draft.trim();
    if (!trimmed && list.length === 0) return;
    if (trimmed.length > MAX_SELF_TEXT_LENGTH) {
      setComposerError(`Message exceeds ${MAX_SELF_TEXT_LENGTH.toLocaleString()} characters.`);
      return;
    }
    const filesToSend = list.map((p) => p.file);
    const wasTextOnly = filesToSend.length === 0;
    if (sending && !wasTextOnly) return;

    setSending(true);
    setComposerError(null);
    const replyToSend = replyTarget ?? undefined;

    // Clear input immediately for snappy optimistic messaging when sending text-only
    const prevDraft = draft;
    const prevReply = replyTarget;
    if (wasTextOnly) {
      setDraft("");
      setReplyTarget(null);
    }

    const fileExtras = list.map((p) => ({ spoiler: p.spoiler, alt: p.alt }));
    try {
      const sendPromise = onSendMessage(
        trimmed,
        filesToSend,
        replyToSend,
        (label, pct) => {
          setUploadState({ label, pct });
        },
        fileExtras
      );
      if (wasTextOnly) {
        let timerId: number | null = null;
        const outcome = await Promise.race([
          sendPromise.then(
            () => ({ status: "ok" as const }),
            (err) => ({ status: "err" as const, err })
          ),
          new Promise<{ status: "timeout" }>((resolve) => {
            timerId = window.setTimeout(() => resolve({ status: "timeout" }), 8_000);
          }),
        ]);
        if (timerId !== null) window.clearTimeout(timerId);
        if (outcome.status === "timeout") {
          emitUiHint(
            "Still syncing",
            "Message saved offline — it will send automatically when you reconnect.",
            "warning"
          );
          void sendPromise.catch((err) => {
            emitUiHint(
              "Send failed",
              toUserErrorMessage(err, "Failed to send encrypted message."),
              "warning"
            );
          });
        } else if (outcome.status === "err") {
          setDraft((prev) => (prev ? prev : prevDraft));
          setReplyTarget((prev) => prev ?? prevReply);
          setComposerError(
            toUserErrorMessage(outcome.err, "Failed to send encrypted message.")
          );
        } else if (isFiltered) {
          setSearchQuery("");
          setSearchOpen(false);
        }
      } else {
        const sentIds = new Set(list.map((pf) => pf.id));
        await sendPromise;
        setDraft((prev) => (prev === prevDraft ? "" : prev));
        setReplyTarget((prev) => (prev === prevReply ? null : prev));
        for (const pf of list) {
          if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl);
        }
        setPendingFiles((prev) => prev.filter((pf) => !sentIds.has(pf.id)));
        if (isFiltered) {
          setSearchQuery("");
          setSearchOpen(false);
        }
      }
    } catch (err) {
      setComposerError(toUserErrorMessage(err, "Failed to send encrypted message."));
    } finally {
      setSending(false);
      setUploadState(null);
    }
  };

  const submitDraft = async () => {
    if (vaultStatus !== "unlocked") return;
    if (!draft.trim() && pendingFiles.length === 0) return;
    // Ask spoiler / context / rename right before sending any unreviewed attached image(s).
    const hasUnreviewedImages = pendingFiles.some((p) => p.kind === "image" && !p.reviewed);
    if (hasUnreviewedImages) {
      setEmojiOpen(false);
      openImageModal("confirm");
      return;
    }
    await commitSend(pendingFiles);
  };

  const handleComposerSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitDraft();
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submitDraft();
    }
  };

  const handleReplyAction = (msg: SelfMessage) => {
    setReplyTarget({ id: msg.id, snippet: buildReplySnippet(msg), authorUid: uid });
    composerRef.current?.focus();
  };

  const insertEmoji = (emoji: string) => {
    const el = composerRef.current;
    if (!el) {
      setDraft((prev) => prev + emoji);
      return;
    }
    const start = el.selectionStart ?? draft.length;
    const end = el.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    setDraft(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + emoji.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleSendVoiceNote = (file: File) => {
    setIsRecording(false);
    if (vaultStatus !== "unlocked") return;
    if (sending) {
      emitUiHint("Upload in progress", "Wait for the current message to finish before sending a voice note.", "warning");
      return;
    }
    setSending(true);
    setComposerError(null);
    const replyToSend = replyTarget ?? undefined;
    void onSendMessage("", [file], replyToSend, (label, pct) => {
      setUploadState({ label, pct });
    })
      .then(() => {
        setReplyTarget((cur) => (cur === replyTarget ? null : cur));
      })
      .catch((err) => {
        setComposerError(toUserErrorMessage(err, "Could not send voice message."));
      })
      .finally(() => {
        setSending(false);
        setUploadState(null);
      });
  };

  const startNoteEditing = (msg: SelfMessage) => {
    if (msg.deliveryStatus === "sending") {
      emitUiHint("Syncing", "Wait for this message to finish sending before adding a note.", "warning");
      return;
    }
    setNoteEditingId(msg.id);
    setNoteDraft(msg.note || "");
  };

  const saveNoteEdit = async (id: string) => {
    const trimmed = noteDraft.trim();
    setNoteEditingId(null);
    setNoteDraft("");
    try {
      await onSaveNote(id, trimmed || undefined);
    } catch (err) {
      emitUiHint("Note error", toUserErrorMessage(err, "Could not save note."), "warning");
    }
  };

  const startEditing = (msg: SelfMessage) => {
    if (msg.deliveryStatus === "sending") {
      emitUiHint("Syncing", "Wait for this message to finish sending before editing.", "warning");
      return;
    }
    if (!canEditMessage(msg, Date.now())) {
      emitUiHint("Edit unavailable", "Messages can only be edited within 15 minutes of sending.", "warning");
      return;
    }
    setEditingId(msg.id);
    setEditDraft(msg.text);
    setEditError(null);
  };

  const saveEdit = async (msg: SelfMessage) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    if (trimmed === msg.text.trim()) {
      setEditingId(null);
      setEditDraft("");
      setEditError(null);
      return;
    }
    if (!canEditMessage(msg, Date.now())) {
      setEditError("Edit window expired (15 minutes). Copy your text to send a new message.");
      return;
    }
    try {
      await onEditMessage(msg.id, trimmed);
      setEditingId(null);
      setEditDraft("");
      setEditError(null);
    } catch (err) {
      setEditError(toUserErrorMessage(err, "Could not save edit."));
    }
  };

  const handleRequestDelete = (msg: SelfMessage) => {
    if (msg.deliveryStatus === "sending") {
      emitUiHint("Syncing", "Wait for this message to finish sending before deleting.", "warning");
      return;
    }
    if (skipDeleteConfirm) {
      void onDeleteMessage(msg).catch((err) => {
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
      await onDeleteMessage(target);
    } catch (err) {
      emitUiHint("Delete failed", toUserErrorMessage(err, "Could not delete message."), "warning");
    }
  };

  const handleCopy = async (msg: SelfMessage) => {
    const text = getCopyableText(msg);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(msg.id);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // Clipboard API unavailable
    }
  };

  const openMenu = (coords: MessageMenuCoords, msg: SelfMessage) => {
    const asSheet = coords.source === "longpress" || isCompactViewport();
    const menuWidth = 196;
    const menuHeight = 264;
    const x = Math.min(coords.x, window.innerWidth - menuWidth - 10);
    const y = Math.min(coords.y, window.innerHeight - menuHeight - 10);
    setMenuState({ msg, x: Math.max(8, x), y: Math.max(8, y), asSheet });
  };

  const handleVaultSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setVaultFormError(null);
    if (vaultStatus === "needs_setup") {
      if (passInput.length < 8) {
        setVaultFormError("Sync passphrase must be at least 8 characters.");
        return;
      }
      if (passInput !== passConfirm) {
        setVaultFormError("Passphrases do not match.");
        return;
      }
      setVaultSubmitting(true);
      try {
        await onSetupVault(passInput);
        setPassInput("");
        setPassConfirm("");
      } catch (err) {
        setVaultFormError(toUserErrorMessage(err, "Could not initialize encrypted vault."));
      } finally {
        setVaultSubmitting(false);
      }
    } else if (vaultStatus === "needs_unlock") {
      if (unlockMode === "recover") {
        if (!recoveryInput.trim()) {
          setVaultFormError("Paste your Emergency Recovery Key.");
          return;
        }
        if (passInput.length < 8) {
          setVaultFormError("New Sync Passphrase must be at least 8 characters.");
          return;
        }
        if (passInput !== passConfirm) {
          setVaultFormError("New passphrases do not match.");
          return;
        }
        setVaultSubmitting(true);
        try {
          await onRecoverVault(recoveryInput.trim(), passInput);
          setRecoveryInput("");
          setPassInput("");
          setPassConfirm("");
          setUnlockMode("unlock");
        } catch (err) {
          setVaultFormError(toUserErrorMessage(err, "Could not recover vault."));
        } finally {
          setVaultSubmitting(false);
        }
        return;
      }

      if (unlockMode === "reset") {
        if (resetConfirmText.trim().toUpperCase() !== "RESET") {
          setVaultFormError("Type RESET in all caps to confirm erasing encrypted data.");
          return;
        }
        setVaultSubmitting(true);
        try {
          await onResetVault();
          setResetConfirmText("");
          setUnlockMode("unlock");
        } catch (err) {
          setVaultFormError(toUserErrorMessage(err, "Could not reset vault."));
        } finally {
          setVaultSubmitting(false);
        }
        return;
      }

      if (!passInput) {
        setVaultFormError("Enter your sync passphrase to unlock.");
        return;
      }
      setVaultSubmitting(true);
      try {
        await onUnlockVault(passInput);
        setPassInput("");
      } catch (err) {
        setVaultFormError(toUserErrorMessage(err, "Incorrect sync passphrase."));
      } finally {
        setVaultSubmitting(false);
      }
    }
  };

  const clearFilters = () => {
    setSearchQuery("");
  };

  const menuCanEdit = menuState ? canEditMessage(menuState.msg, nowMs) : false;

  const renderMenuItems = (msg: SelfMessage, isSheet: boolean) => {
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
        <button
          type="button"
          role="menuitem"
          className={`${itemCls} ${!menuCanEdit ? "is-disabled" : ""}`}
          disabled={!menuCanEdit}
          title={menuCanEdit ? "Edit message" : "Edit window expired (15m)"}
          onClick={() => {
            startEditing(msg);
            setMenuState(null);
          }}
        >
          <Pencil size={isSheet ? 16 : 13.5} strokeWidth={2} />
          <span>
            {menuCanEdit ? "Edit" : "Edit expired (15m)"}
          </span>
          {menuCanEdit && (
            <span className="dash-menu-meta">
              {formatRemainingEditTime(getEditRemainingMs(msg, nowMs))}
            </span>
          )}
        </button>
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
          <span>{msg.note ? "Edit note" : "Add note"}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={itemCls}
          onClick={() => {
            if (msg.deliveryStatus === "sending") {
              emitUiHint("Syncing", "Wait for this message to finish sending before pinning.", "warning");
              setMenuState(null);
              return;
            }
            void onTogglePin(msg.id).catch((err) => {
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
        {vaultKey && msg.attachments && msg.attachments.length > 0 && (
          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={() => {
              void startBatchDownload(msg.attachments!, { uid, vaultKey });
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
    );
  };

  return (
    <div
      className="dash-dm-view"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag-and-drop overlay */}
      {isDragging && (
        <div className="dash-drop-overlay" aria-hidden="true">
          <div className="dash-drop-card">
            <Paperclip size={22} strokeWidth={1.9} />
            <strong>Drop files to encrypt &amp; upload</strong>
            <span>Images, videos, code, documents (up to 10 MB each)</span>
          </div>
        </div>
      )}

      {/* Matched Bento Header */}
      <div className="dash-main-header">
        <div className="dash-main-header-left">
          <button
            type="button"
            className="dash-dm-header-identity dash-header-click"
            onClick={onToggleSavedSpace}
            aria-label="Toggle Saved Space info"
          >
            <Avatar
              label={displayName}
              src={avatarDataUrl}
              className="dash-avatar dash-avatar--sm dash-avatar--on-black"
              online
              ariaLabel={`${displayName} avatar`}
            />
            <div className="dash-dm-header-titles">
              <div className="dash-dm-header-row">
                <h1 className="dash-headline-md">{displayName}</h1>
                <span className="dash-me-badge">· Me</span>
              </div>
              <span className="dash-dm-header-sub">
                <span>Saved space</span>
              </span>
            </div>
          </button>
        </div>

        <div className="dash-main-header-right">
          <div className={`dash-expand-search ${searchOpen ? "is-open" : ""}`}>
            <button
              type="button"
              className="dash-expand-search-toggle"
              aria-label="Search saved space"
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
              aria-label="Search messages, notes, or filenames"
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
            className={`dash-dock-toggle-btn dash-tooltip-btn ${savedSpaceOpen ? "is-active" : ""}`}
            data-tooltip={savedSpaceOpen ? "Hide Saved Space" : "Saved Space"}
            aria-label={savedSpaceOpen ? "Hide Saved Space panel" : "Show Saved Space panel"}
            aria-pressed={savedSpaceOpen}
            onClick={onToggleSavedSpace}
          >
            {savedSpaceOpen ? (
              <PanelRightClose size={15.5} strokeWidth={1.9} />
            ) : (
              <PanelRightOpen size={15.5} strokeWidth={1.9} />
            )}
          </button>
        </div>
      </div>

      {/* Main Content: Smooth Trusted-Device Vault Gate OR Live Encrypted Timeline */}
      {vaultStatus === "checking" ? (
        <div className="dash-vault-gate">
          <div className="dash-vault-loading">
            <Loader2 size={18} strokeWidth={2} className="is-spinning" />
            <span>Unlocking trusted device...</span>
          </div>
        </div>
      ) : vaultStatus === "error" ? (
        <div className="dash-vault-gate">
          <article className="dash-vault-card">
            <div className="dash-empty-icon-well">
              <AlertCircle size={18} strokeWidth={1.9} />
            </div>
            <h2>Could not connect to encrypted sync</h2>
            <p>
              {toUserErrorMessage(
                vaultError,
                "Check your internet connection and try again."
              )}
            </p>
            <button type="button" className="dash-primary-pill" onClick={onRetryVault}>
              <RefreshCw size={13} strokeWidth={2} />
              <span>Retry</span>
            </button>
          </article>
        </div>
      ) : vaultStatus === "needs_setup" || vaultStatus === "needs_unlock" ? (
        <div className="dash-vault-gate">
          <form className="dash-vault-card" onSubmit={(e) => void handleVaultSubmit(e)}>
            <div className="dash-empty-icon-well">
              {vaultStatus === "needs_unlock" && unlockMode === "recover" ? (
                <KeyRound size={19} strokeWidth={1.9} />
              ) : vaultStatus === "needs_unlock" && unlockMode === "reset" ? (
                <Trash2 size={18} strokeWidth={1.9} />
              ) : (
                <ShieldCheck size={19} strokeWidth={1.9} />
              )}
            </div>
            <h2>
              {vaultStatus === "needs_setup"
                ? "Secure this device once"
                : unlockMode === "recover"
                  ? "Unlock with Recovery Key"
                  : unlockMode === "reset"
                    ? "Reset Encrypted Vault"
                    : "One-time device unlock"}
            </h2>
            <p>
              {vaultStatus === "needs_setup"
                ? "Create a Sync Passphrase once to encrypt your chats, notes, and files end-to-end. This device stays unlocked silently on restart."
                : unlockMode === "recover"
                  ? hasRecoveryKey
                    ? "Paste your Emergency Recovery Key (NX-XXXX-...) to unlock this device and set a new Sync Passphrase."
                    : "No Recovery Key was saved yet. Unlock with your original passphrase or reset the vault below."
                  : unlockMode === "reset"
                    ? "Permanently deletes all your encrypted messages, notes, and files and starts fresh."
                    : "Enter your Sync Passphrase once on this device. Nexus remembers this device automatically so you won't be asked again."}
            </p>

            <div className="dash-vault-fields">
              {vaultStatus === "needs_unlock" && unlockMode === "recover" && hasRecoveryKey && (
                <div className="input-shell dash-vault-input-shell">
                  <input
                    className="input-control dash-vault-input dash-mono-input"
                    type="text"
                    autoFocus
                    disabled={vaultSubmitting}
                    placeholder="NX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                    value={recoveryInput}
                    onChange={(e) => {
                      setRecoveryInput(e.target.value);
                      if (vaultFormError) setVaultFormError(null);
                    }}
                  />
                </div>
              )}

              {vaultStatus === "needs_unlock" && unlockMode === "reset" && (
                <div className="input-shell dash-vault-input-shell">
                  <input
                    className="input-control dash-vault-input dash-mono-input"
                    type="text"
                    autoFocus
                    disabled={vaultSubmitting}
                    placeholder="Type RESET to confirm"
                    value={resetConfirmText}
                    onChange={(e) => {
                      setResetConfirmText(e.target.value);
                      if (vaultFormError) setVaultFormError(null);
                    }}
                  />
                </div>
              )}

              {(vaultStatus === "needs_setup" ||
                unlockMode === "unlock" ||
                (unlockMode === "recover" && hasRecoveryKey)) && (
                <div className="input-shell dash-vault-input-shell">
                  <input
                    className="input-control dash-vault-input"
                    type={showPass ? "text" : "password"}
                    disabled={vaultSubmitting}
                    autoFocus={vaultStatus === "needs_setup" || unlockMode === "unlock"}
                    autoComplete={
                      vaultStatus === "needs_setup" || unlockMode === "recover"
                        ? "new-password"
                        : "current-password"
                    }
                    placeholder={
                      unlockMode === "recover"
                        ? "New sync passphrase (min 8 chars)"
                        : "Sync passphrase (min 8 chars)"
                    }
                    value={passInput}
                    onChange={(e) => {
                      setPassInput(e.target.value);
                      if (vaultFormError) setVaultFormError(null);
                    }}
                  />
                  <button
                    type="button"
                    className="input-icon-end input-icon-btn"
                    aria-label={showPass ? "Hide passphrase" : "Show passphrase"}
                    onClick={() => setShowPass((p) => !p)}
                  >
                    {showPass ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              )}

              {(vaultStatus === "needs_setup" ||
                (vaultStatus === "needs_unlock" && unlockMode === "recover" && hasRecoveryKey)) && (
                <div className="input-shell dash-vault-input-shell">
                  <input
                    className="input-control dash-vault-input"
                    type={showPass ? "text" : "password"}
                    disabled={vaultSubmitting}
                    autoComplete="new-password"
                    placeholder={
                      unlockMode === "recover"
                        ? "Confirm new sync passphrase"
                        : "Confirm sync passphrase"
                    }
                    value={passConfirm}
                    onChange={(e) => {
                      setPassConfirm(e.target.value);
                      if (vaultFormError) setVaultFormError(null);
                    }}
                  />
                </div>
              )}
            </div>

            {vaultFormError && (
              <div className="feedback-banner feedback-banner--error dash-vault-err" role="alert">
                {vaultFormError}
              </div>
            )}

            {(vaultStatus === "needs_setup" ||
              unlockMode !== "recover" ||
              hasRecoveryKey) && (
              <button
                type="submit"
                className={
                  vaultStatus === "needs_unlock" && unlockMode === "reset"
                    ? "danger-btn dash-vault-submit"
                    : "dash-primary-pill dash-vault-submit"
                }
                disabled={vaultSubmitting}
              >
                {vaultSubmitting ? (
                  <>
                    <Loader2 size={13} className="is-spinning" />
                    <span>
                      {vaultStatus === "needs_setup"
                        ? "Setting up device..."
                        : unlockMode === "recover"
                          ? "Recovering..."
                          : unlockMode === "reset"
                            ? "Erasing vault..."
                            : "Unlocking..."}
                    </span>
                  </>
                ) : vaultStatus === "needs_setup" ? (
                  "Enable Encrypted Sync"
                ) : unlockMode === "recover" ? (
                  "Unlock & Set New Passphrase"
                ) : unlockMode === "reset" ? (
                  "Erase & Start Fresh"
                ) : (
                  "Unlock & Trust This Device"
                )}
              </button>
            )}

            {vaultStatus === "needs_unlock" && unlockMode === "unlock" && hasRecoveryKey && (
              <button
                type="button"
                className="dash-rec-email-btn dash-vault-alt-btn"
                disabled={vaultSubmitting}
                onClick={() => switchUnlockMode("recover")}
              >
                <KeyRound size={13} strokeWidth={2} />
                <span>Unlock with Recovery Key</span>
              </button>
            )}

            <div className="dash-vault-reassure">
              <Lock size={10.5} strokeWidth={2.2} aria-hidden="true" />
              <span>Zero-knowledge · Only your devices hold the key</span>
            </div>

            {vaultStatus === "needs_unlock" && (
              <div className="dash-vault-links">
                {unlockMode === "unlock" ? (
                  !hasRecoveryKey ? (
                    <button
                      type="button"
                      className="dash-vault-link"
                      disabled={vaultSubmitting}
                      onClick={() => switchUnlockMode("recover")}
                    >
                      Forgot passphrase?
                    </button>
                  ) : (
                    <span />
                  )
                ) : (
                  <button
                    type="button"
                    className="dash-vault-link"
                    disabled={vaultSubmitting}
                    onClick={() => switchUnlockMode("unlock")}
                  >
                    Back to passphrase unlock
                  </button>
                )}

                {unlockMode !== "reset" && (
                  <button
                    type="button"
                    className="dash-vault-link dash-vault-link--danger"
                    disabled={vaultSubmitting}
                    onClick={() => switchUnlockMode("reset")}
                  >
                    Reset vault
                  </button>
                )}
              </div>
            )}
          </form>
        </div>
      ) : (
        <>
          <div ref={timelineRef} className="dash-dm-timeline" role="log" aria-label="Encrypted messages timeline">
            {decryptFailures > 0 && (
              <div className="dash-inline-notice" role="alert">
                {decryptFailures} synced message{decryptFailures === 1 ? "" : "s"} could not be
                decrypted with the current key.
              </div>
            )}

            {filteredMessages.length === 0 ? (
              <div className="dash-empty-center">
                {isFiltered ? (
                  <article className="dash-empty-card">
                    <div className="dash-empty-icon-well">
                      <Search size={18} strokeWidth={1.8} />
                    </div>
                    <div className="dash-empty-copy">
                      <h2>No matching messages.</h2>
                      <p>Try a different search term or clear search.</p>
                    </div>
                    <button type="button" className="dash-pill-secondary" onClick={clearFilters}>
                      Clear search
                    </button>
                  </article>
                ) : (
                  <div className="dash-quiet-empty">
                    <Lock size={14} strokeWidth={1.9} />
                    <span>Send a message, code snippet, or drop a file to sync securely.</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="dash-dm-list">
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
                {(filteredMessages.length > visibleLimit
                  ? filteredMessages.slice(filteredMessages.length - visibleLimit)
                  : filteredMessages
                ).map((msg, idx, visibleArr) => {
                  const prev = idx > 0 ? visibleArr[idx - 1] : null;
                  const currentDateKey = getDateKey(msg.createdAt, msg.createdAtMs);
                  const prevDateKey = prev ? getDateKey(prev.createdAt, prev.createdAtMs) : null;
                  const showDateDivider =
                    currentDateKey !== null && currentDateKey !== prevDateKey;
                  const dateLabel = showDateDivider
                    ? formatDateDivider(msg.createdAt, msg.createdAtMs)
                    : null;

                  const currentMs =
                    typeof msg.createdAtMs === "number"
                      ? msg.createdAtMs
                      : msg.createdAt
                        ? new Date(msg.createdAt).getTime()
                        : NaN;
                  const prevMs =
                    typeof prev?.createdAtMs === "number"
                      ? prev.createdAtMs
                      : prev?.createdAt
                        ? new Date(prev.createdAt).getTime()
                        : NaN;
                  const isGrouped =
                    !showDateDivider &&
                    prev !== null &&
                    !msg.pinned &&
                    !prev.pinned &&
                    !msg.replyTo &&
                    editingId !== msg.id &&
                    noteEditingId !== msg.id &&
                    !Number.isNaN(currentMs) &&
                    !Number.isNaN(prevMs) &&
                    currentMs - prevMs <= GROUP_WINDOW_MS;

                  const isEditing = editingId === msg.id;
                  const isEditingNote = noteEditingId === msg.id;
                  const editable = canEditMessage(msg, nowMs);
                  const remainingMs = editable ? getEditRemainingMs(msg, nowMs) : 0;
                  const editedTooltip = msg.editedAt ? `Edited ${formatEditedTime(msg.editedAt)}` : undefined;
                  const status = msg.deliveryStatus ?? "synced";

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
                        id={`dm-msg-${msg.id}`}
                        isOwn={true}
                        canEdit={editable}
                        disabled={isEditing || isEditingNote || selectMode}
                        ariaLabel={`${displayName}: ${msg.text || "Attachment"}`}
                        className={`dash-dm-row ${isGrouped ? "is-grouped" : ""} ${msg.pinned ? "is-pinned" : ""} ${highlightedId === msg.id ? "is-highlighted" : ""} ${msg.replyTo ? "has-reply" : ""} ${status === "sending" ? "is-sending" : ""} ${status === "error" ? "is-error" : ""}`}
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
                        {msg.replyTo && (
                          <button
                            type="button"
                            className={`dash-reply-row ${selectMode ? "nx-select-locked" : ""}`}
                            onClick={() => scrollToMessage(msg.replyTo!.id)}
                          >
                            <span className="dash-reply-spline" aria-hidden="true" />
                            <CornerUpLeft size={11} strokeWidth={2} className="dash-reply-arrow" aria-hidden="true" />
                            <span className="dash-reply-label">
                              Replying to <strong>{displayName}</strong>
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
                          {isGrouped ? (
                            <span className="dash-dm-avatar-spacer" aria-hidden="true" />
                          ) : (
                            <Avatar
                              label={displayName || initial}
                              src={avatarDataUrl}
                              className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                            />
                          )}

                          <div className={`dash-dm-content ${selectMode ? "nx-select-locked" : ""}`}>
                            {!isGrouped && (
                              <div className="dash-dm-meta-line">
                                <span className="dash-dm-author">{displayName}</span>
                                <span className="dash-dm-time">{msg.timestamp}</span>
                                {msg.editedAt && (
                                  <span className="dash-dm-edited-meta" title={editedTooltip}>
                                    (edited)
                                  </span>
                                )}
                                <span
                                  className={`dash-msg-status dash-msg-status--${status}`}
                                  title={
                                    status === "sending"
                                      ? "Encrypting & syncing..."
                                      : status === "error"
                                        ? "Failed to sync"
                                        : "Synced & encrypted"
                                  }
                                  aria-label={
                                    status === "sending"
                                      ? "Sending"
                                      : status === "error"
                                        ? "Send failed"
                                        : "Synced"
                                  }
                                >
                                  {status === "sending" ? (
                                    <Clock size={10.5} strokeWidth={2.1} />
                                  ) : status === "error" ? (
                                    <AlertCircle size={11} strokeWidth={2.2} />
                                  ) : (
                                    <Check size={11} strokeWidth={2.3} />
                                  )}
                                </span>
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
                                  rows={3}
                                  autoFocus
                                  maxLength={MAX_SELF_TEXT_LENGTH}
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
                                {editError && (
                                  <span className="dash-dm-edit-error" role="alert">
                                    {editError}
                                  </span>
                                )}
                                <div className="dash-dm-edit-actions">
                                  <span className="dash-dm-edit-hint">
                                    {editable
                                      ? `${formatRemainingEditTime(remainingMs)} · Esc cancel · Enter save`
                                      : "Edit window expired (15m)"}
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
                              msg.text && (
                                <div className="dash-fdm-body-line">
                                  <div className="dash-dm-text-wrap">
                                    <RichMessageBody text={msg.text} />
                                    {isGrouped && msg.editedAt && (
                                      <span className="dash-dm-edited" title={editedTooltip}>
                                        (edited)
                                      </span>
                                    )}
                                    {isGrouped && status !== "synced" && (
                                      <span
                                        className={`dash-msg-status dash-msg-status--${status} dash-msg-status--inline`}
                                        title={status === "sending" ? "Syncing..." : "Failed to sync"}
                                      >
                                        {status === "sending" ? (
                                          <Clock size={10} strokeWidth={2.1} />
                                        ) : (
                                          <AlertCircle size={10.5} strokeWidth={2.2} />
                                        )}
                                      </span>
                                    )}
                                  </div>
                                  {isGrouped && (
                                    <span className="dash-dm-gutter-time" aria-hidden="true">
                                      {msg.timestamp}
                                    </span>
                                  )}
                                </div>
                              )
                            )}

                            {status === "error" && onRetryMessage && (
                              <button
                                type="button"
                                className="dash-msg-retry-btn"
                                onClick={() => void onRetryMessage(msg)}
                              >
                                <RotateCcw size={11} strokeWidth={2.2} />
                                <span>Retry send</span>
                              </button>
                            )}

                            {/* Encrypted Media / File Attachments */}
                            {vaultKey && msg.attachments && msg.attachments.length > 0 && (
                              <MessageAttachments
                                uid={uid}
                                vaultKey={vaultKey}
                                attachments={msg.attachments}
                              />
                            )}

                            {/* Custom Per-Message Note */}
                            {isEditingNote ? (
                              <div className="dash-note-editor">
                                <div className="dash-note-editor-head">
                                  <StickyNote size={12} strokeWidth={2} />
                                  <span>Custom Note</span>
                                </div>
                                <textarea
                                  className="dash-dm-edit-input"
                                  rows={2}
                                  autoFocus
                                  maxLength={1000}
                                  placeholder="Write a personal note for this message..."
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
                                <div className="dash-dm-edit-actions">
                                  <span className="dash-dm-edit-hint">
                                    Saved encrypted with this message
                                  </span>
                                  <div className="dash-dm-edit-btns">
                                    {msg.note && (
                                      <button
                                        type="button"
                                        className="dash-pill-secondary dash-pill-secondary--sm dash-note-remove-btn"
                                        onClick={() => {
                                          setNoteEditingId(null);
                                          setNoteDraft("");
                                          void onSaveNote(msg.id, undefined).catch((err) => {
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
                                      Save note
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ) : (
                              msg.note && (
                                <button
                                  type="button"
                                  className="dash-msg-note-badge"
                                  onClick={() => startNoteEditing(msg)}
                                  title="Click to edit note"
                                >
                                  <FileText size={12} strokeWidth={1.9} />
                                  <span className="dash-msg-note-text">{msg.note}</span>
                                </button>
                              )
                            )}
                          </div>
                        </div>

                        {/* Two-Island Floating Action Keyblock (Desktop) */}
                        {!isEditing && !selectMode && (
                          <div className="dash-kb-toolbar" role="toolbar" aria-label="Message actions">
                            <div className="dash-kb-island">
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
                              <button
                                type="button"
                                className={`dash-kb-btn ${!editable ? "is-disabled" : ""}`}
                                title={editable ? "Edit" : "Edit expired (15m)"}
                                aria-label={editable ? "Edit message" : "Edit window expired"}
                                disabled={!editable}
                                onClick={() => startEditing(msg)}
                              >
                                <Pencil size={13} strokeWidth={1.9} />
                              </button>
                              {vaultKey && msg.attachments && msg.attachments.length > 0 && (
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
                                    void startBatchDownload(msg.attachments!, { uid, vaultKey })
                                  }
                                >
                                  <Download size={13} strokeWidth={1.9} />
                                </button>
                              )}
                              <button
                                type="button"
                                className={`dash-kb-btn ${msg.note ? "is-active" : ""}`}
                                title={msg.note ? "Edit note" : "Add to notes"}
                                aria-label={msg.note ? "Edit note" : "Add note"}
                                onClick={() => startNoteEditing(msg)}
                              >
                                <StickyNote size={13} strokeWidth={1.9} />
                              </button>
                              <button
                                type="button"
                                className={`dash-kb-btn ${msg.pinned ? "is-active" : ""}`}
                                title={msg.pinned ? "Unpin" : "Pin"}
                                aria-label={msg.pinned ? "Unpin message" : "Pin message"}
                                onClick={() => {
                                  if (msg.deliveryStatus === "sending") {
                                    emitUiHint("Syncing", "Wait for this message to finish sending before pinning.", "warning");
                                    return;
                                  }
                                  void onTogglePin(msg.id).catch((err) => {
                                    emitUiHint("Pin failed", toUserErrorMessage(err, "Could not update pin."), "warning");
                                  });
                                }}
                              >
                                {msg.pinned ? <PinOff size={13} strokeWidth={1.9} /> : <Pin size={13} strokeWidth={1.9} />}
                              </button>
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
                            <button
                              type="button"
                              className="dash-kb-delete"
                              title="Delete"
                              aria-label="Delete message"
                              onClick={() => handleRequestDelete(msg)}
                            >
                              <Trash2 size={13.5} strokeWidth={1.9} />
                            </button>
                          </div>
                        )}
                      </MessageGestureItem>

                      {pendingDelete?.id === msg.id && (
                        <div className="dash-inline-delete-bar" role="alertdialog" aria-label="Confirm delete message">
                          <span className="dash-inline-delete-label">
                            <span className="dash-inline-delete-dot" aria-hidden="true" />
                            <span>
                              Delete &ldquo;
                              {(pendingDelete.text || pendingDelete.attachments?.[0]?.name || "message").slice(0, 36)}
                              &rdquo;?
                            </span>
                          </span>
                          <div className="dash-inline-delete-actions">
                            <label
                              className="checkbox-row"
                              htmlFor={`self-skip-del-${msg.id}`}
                              style={{ marginTop: 0, gap: 6, whiteSpace: "nowrap" }}
                            >
                              <input
                                id={`self-skip-del-${msg.id}`}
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
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          {/* Elevated Bento Composer / Multi-Select Bar */}
          <div className="dash-dm-composer-wrap">
            {selectMode ? (
              <MultiSelectBar
                selectedCount={selectedIds.size}
                deletableCount={selectedMessages.filter((m) => m.deliveryStatus !== "sending").length}
                busy={bulkBusy}
                onCopy={handleBulkCopy}
                onForward={onForward ? handleBulkForward : undefined}
                onDelete={handleBulkDelete}
                onCancel={exitSelectMode}
              />
            ) : (
              <>
            {replyTarget && (
              <div className="dash-composer-reply-bar">
                <div className="dash-composer-reply-info">
                  <CornerUpLeft size={12} strokeWidth={2} />
                  <span>
                    Replying to <strong>{displayName}</strong> · {replyTarget.snippet}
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
                  uid={uid}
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
                <form className="dash-dm-composer nx-capsule-composer" onSubmit={handleComposerSubmit}>
                  <AttachMenuButton
                    disabled={sending}
                    onAddFiles={addFiles}
                    onError={(msg) => setComposerError(msg)}
                  />
                  <textarea
                    ref={composerRef}
                    rows={1}
                    maxLength={MAX_SELF_TEXT_LENGTH}
                    className="dash-dm-composer-input"
                    placeholder={`Message @${displayName} (Me)`}
                    aria-label={`Message ${displayName} (Me)`}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={handleComposerKeyDown}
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
                      onClick={() => setEmojiOpen((prev) => !prev)}
                    >
                      <Smile size={16.5} strokeWidth={1.85} />
                    </button>
                    <button
                      type="button"
                      className="nx-composer-icon-btn"
                      aria-label="Record voice message"
                      title="Voice message"
                      disabled={sending}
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
                      disabled={sending || (!draft.trim() && pendingFiles.length === 0)}
                      aria-label="Send message"
                      title="Send (Enter)"
                    >
                      {sending ? (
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
              <span>End-to-end encrypted · Saved space</span>
            </div>
              </>
            )}
          </div>
        </>
      )}

      {/* Desktop Right-Click Context Menu / Mobile Obsidian Bottom Action Sheet */}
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
              <div className="dash-sheet-preview">
                {menuState.msg.text || menuState.msg.attachments?.map((a) => a.name).join(", ") || "Message"}
              </div>
              <div className="dash-sheet-actions">
                {renderMenuItems(menuState.msg, true)}
              </div>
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
              void commitSend(nextPending);
            }
          }}
        />
      )}
    </div>
  );
}

export function SelfDmInfoPanel({
  displayName,
  username,
  initial,
  avatarDataUrl,
  messages,
  hasRecoveryKey,
  recoveryKeyId,
  onEditAvatar,
  onSaveNickname,
  onOpenRecoveryModal,
  onJumpToMessage,
  onTogglePin,
  onRemoveNote,
  onClosePanel,
}: SelfDmInfoPanelProps) {
  const [panelTab, setPanelTab] = useState<"pinned" | "notes">("pinned");
  const [editingNick, setEditingNick] = useState(false);
  const [nickDraft, setNickDraft] = useState(displayName);
  const [nickBusy, setNickBusy] = useState(false);
  const [copiedKeyId, setCopiedKeyId] = useState(false);
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);

  useEffect(() => {
    if (!avatarPreviewOpen) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setAvatarPreviewOpen(false);
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [avatarPreviewOpen]);

  const pinnedMessages = useMemo(
    () => messages.filter((msg) => msg.pinned).slice().reverse(),
    [messages]
  );
  const notedMessages = useMemo(
    () => messages.filter((msg) => msg.note && msg.note.trim().length > 0).slice().reverse(),
    [messages]
  );

  const handleCopyKeyId = async () => {
    if (!hasRecoveryKey || !recoveryKeyId) {
      onOpenRecoveryModal();
      return;
    }
    try {
      await navigator.clipboard.writeText(recoveryKeyId);
      setCopiedKeyId(true);
      window.setTimeout(() => setCopiedKeyId(false), 1600);
    } catch {
      onOpenRecoveryModal();
    }
  };

  const handleSaveNick = async () => {
    if (!onSaveNickname) return;
    setNickBusy(true);
    try {
      const cleaned = nickDraft.trim();
      await onSaveNickname(cleaned && cleaned !== username ? cleaned : null);
      setEditingNick(false);
    } catch (err) {
      emitUiHint("Nickname failed", toUserErrorMessage(err, "Could not save nickname."), "warning");
    } finally {
      setNickBusy(false);
    }
  };

  return (
    <aside className="dash-context-panel dash-ci-panel" aria-label="Saved Space details">
      <div className="dash-ci-top">
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <ShieldCheck size={15} strokeWidth={1.9} className="dash-muted-icon" aria-hidden="true" />
            <h2 className="dash-headline-md">Saved Space</h2>
          </div>
          {onClosePanel && (
            <button
              type="button"
              className="dash-ci-close-btn"
              aria-label="Close Saved Space"
              title="Close panel"
              onClick={onClosePanel}
            >
              <X size={15} strokeWidth={2} />
            </button>
          )}
        </div>

        {/* Identity + Flat Inline Stats Strip (Image 5 exact layout) */}
        <section className="dash-ci-section">
          <div className="dash-ci-identity-row">
            <div className="dash-ci-identity-left">
              <Avatar
                label={displayName || initial}
                src={avatarDataUrl}
                className="dash-ci-avatar"
                online
                ariaLabel={avatarDataUrl ? "Preview profile picture" : onEditAvatar ? "Change profile picture" : `${displayName} avatar`}
                onClick={avatarDataUrl ? () => setAvatarPreviewOpen(true) : onEditAvatar}
              />
              <div className="dash-info-identity-copy">
                <span className="dash-ci-kicker">YOUR SPACE</span>
                {editingNick ? (
                  <div className="dash-nick-edit-row">
                    <input
                      type="text"
                      maxLength={32}
                      autoFocus
                      className="dash-nick-input"
                      value={nickDraft}
                      placeholder={username || "Nickname"}
                      onChange={(e) => setNickDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleSaveNick();
                        else if (e.key === "Escape") setEditingNick(false);
                      }}
                    />
                    <button type="button" className="dash-ci-edit-btn" disabled={nickBusy} onClick={() => void handleSaveNick()} aria-label="Save name">
                      <Check size={14} strokeWidth={2.2} />
                    </button>
                  </div>
                ) : (
                  <span className="dash-ci-name">{displayName}</span>
                )}
                <span className="dash-ci-sub">@{username || displayName}</span>
              </div>
            </div>
            {onSaveNickname && !editingNick && (
              <button
                type="button"
                className="dash-ci-edit-btn"
                title="Rename Saved Space (only you see this)"
                aria-label="Rename Saved Space"
                onClick={() => {
                  setNickDraft(displayName);
                  setEditingNick(true);
                }}
              >
                <Pencil size={14} strokeWidth={1.9} />
              </button>
            )}
          </div>

          <div className="dash-saved-stats" aria-label="Saved space counts">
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
        </section>

        {/* Recovery Key Section (Image 5 exact: key ID + divider + copy) */}
        <section className="dash-ci-section">
          <div className="dash-ci-safety-head">
            <span className="dash-ci-safety-label">
              <KeyRound size={13} strokeWidth={2} />
              <span>RECOVERY KEY</span>
            </span>
            <span className="dash-ci-verified">
              {hasRecoveryKey ? "SET" : "NOT SET"}
            </span>
          </div>
          <div className="dash-saved-key-box">
            <button
              type="button"
              className="dash-saved-key-value"
              onClick={onOpenRecoveryModal}
              title="Manage Recovery Key"
            >
              {hasRecoveryKey ? (recoveryKeyId || "active") : "Set up Recovery Key"}
            </button>
            <span className="dash-ci-safety-sep" aria-hidden="true" />
            <button
              type="button"
              className="dash-saved-key-copy"
              onClick={() => void handleCopyKeyId()}
              aria-label={hasRecoveryKey ? "Copy Recovery Key ID" : "Set up Recovery Key"}
              title={hasRecoveryKey ? "Copy Key ID" : "Set up Recovery Key"}
            >
              {copiedKeyId ? <Check size={13.5} strokeWidth={2.2} /> : <Copy size={13.5} strokeWidth={1.9} />}
            </button>
          </div>
        </section>

        {/* Underline Pinned / Notes Tabs (Image 5 exact) */}
        <div className="dash-ci-tabs-wrap">
          <div role="tablist" aria-label="Saved items" className="dash-ci-tabs">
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
                        <strong>{displayName}</strong>
                        <span>· {msg.timestamp}</span>
                      </span>
                      <button
                        type="button"
                        className="dash-ci-quote-x"
                        aria-label="Unpin message"
                        onClick={() => onTogglePin(msg.id)}
                      >
                        <X size={12} strokeWidth={2} />
                      </button>
                    </div>
                    <button
                      type="button"
                      className="dash-ci-quote-body"
                      onClick={() => onJumpToMessage(msg.id)}
                    >
                      {msg.text || msg.attachments?.map((a) => a.name).join(", ")}
                    </button>
                  </div>
                ))
              )
            ) : notedMessages.length === 0 ? (
              <p className="dash-ci-empty">No custom notes yet.</p>
            ) : (
              notedMessages.map((msg) => (
                <div key={msg.id} className="dash-ci-quote">
                  <div className="dash-ci-quote-head">
                    <span className="dash-ci-quote-meta">
                      <strong>Note</strong>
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

      <div className="dash-ci-footer dash-saved-footer">
        <ShieldCheck size={12.5} strokeWidth={1.9} aria-hidden="true" />
        <span>Trusted device · Save key to restore.</span>
      </div>

      {avatarPreviewOpen && avatarDataUrl &&
        createPortal(
          <div
            className="att-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={`${displayName} profile picture`}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setAvatarPreviewOpen(false);
            }}
          >
            <div className="att-lightbox-bar">
              <span className="att-lightbox-title">{displayName}</span>
              <div className="att-lightbox-actions">
                {onEditAvatar && (
                  <button
                    type="button"
                    className="att-lightbox-btn"
                    onClick={() => {
                      setAvatarPreviewOpen(false);
                      onEditAvatar();
                    }}
                  >
                    <Pencil size={13} strokeWidth={2} />
                    <span>Change photo</span>
                  </button>
                )}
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
            <img src={avatarDataUrl} alt={displayName} className="att-lightbox-img nx-pfp-zoom-img" />
          </div>,
          document.body
        )}
    </aside>
  );
}
