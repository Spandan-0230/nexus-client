import { useEffect, useRef, useState } from "react";
import { Info, Send, UserCheck, UserPlus, Users, UserX, X } from "lucide-react";
import { registerLogoutHook } from "../services/authBridge";
import {
  clearAllToasts,
  dismissToast as dismissServiceToast,
  formatNotificationTime,
  openConversation,
  subscribeToasts,
  type NotificationCategory,
  type ToastNotification,
} from "../services/notificationService";

export interface UiHintEventDetail {
  title: string;
  body: string;
  kind?: "info" | "warning";
}

interface DisplayToast {
  id: string;
  source: "service" | "hint";
  category: NotificationCategory;
  actionTarget?: string;
  senderUsername?: string;
  senderAvatarUrl?: string | null;
  groupName?: string;
  title: string;
  body: string;
  sentAtMs?: number;
  encrypted?: boolean;
  kind: "message" | "info" | "warning";
}

const DEFAULT_AUTO_DISMISS_MS = 5200;
const MAX_VISIBLE_TOASTS = 5;
const MAX_RESERVED_HINTS = 2;
const hintClearListeners = new Set<() => void>();

registerLogoutHook(() => {
  for (const clear of hintClearListeners) {
    try {
      clear();
    } catch {
      // ignore listener errors
    }
  }
});

export function emitUiHint(title: string, body: string, kind: "info" | "warning" = "info"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<UiHintEventDetail>("nexus-toast-hint", {
      detail: { title, body, kind },
    })
  );
}

function getCategoryLabel(category: NotificationCategory, groupName?: string): string | null {
  switch (category) {
    case "message":
      return "FRIENDS";
    case "group_message":
      return groupName ? "GROUP" : "GROUPS";
    case "friend_request_received":
      return "REQUEST";
    case "friend_request_sent":
      return "SENT";
    case "friend_request_accepted":
      return "ACCEPTED";
    case "friend_request_declined":
      return "DECLINED";
    default:
      return null;
  }
}

function ToastCard({
  item,
  autoDismissMs,
  onDismiss,
  onOpen,
}: {
  item: DisplayToast;
  autoDismissMs: number;
  onDismiss: (item: DisplayToast) => void;
  onOpen?: (target: string) => void;
}) {
  const [exiting, setExiting] = useState(false);
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(autoDismissMs);
  const startedAtRef = useRef<number>(Date.now());
  const dismissTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);

  const triggerDismiss = () => {
    if (exiting) return;
    setExiting(true);
    exitTimerRef.current = window.setTimeout(() => {
      onDismiss(item);
    }, 220);
  };

  useEffect(() => {
    if (paused || exiting) return;
    startedAtRef.current = Date.now();
    dismissTimerRef.current = window.setTimeout(() => {
      triggerDismiss();
    }, Math.max(250, remainingRef.current));

    return () => {
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [paused, exiting]);

  useEffect(() => {
    return () => {
      if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
    };
  }, []);

  const isClickable = Boolean(item.actionTarget && onOpen);
  const initial = (item.title.replace(/^@/, "").trim().charAt(0) || "N").toUpperCase();
  const catLabel = getCategoryLabel(item.category, item.groupName);
  const timeLabel = item.sentAtMs ? formatNotificationTime(item.sentAtMs) : "";
  const previewText =
    item.category === "group_message" && item.senderUsername
      ? `@${item.senderUsername}: ${item.body}`
      : item.body;

  const renderAvatar = () => {
    if (
      item.senderAvatarUrl &&
      /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(item.senderAvatarUrl) &&
      (item.category === "message" || item.category === "friend_request_received" || item.category === "friend_request_accepted")
    ) {
      return <img src={item.senderAvatarUrl} alt="" className="nx-toast-avatar-img" draggable={false} />;
    }
    switch (item.category) {
      case "group_message":
        return <Users size={14} strokeWidth={2.1} />;
      case "friend_request_received":
        return <UserPlus size={14} strokeWidth={2.1} />;
      case "friend_request_accepted":
        return <UserCheck size={14} strokeWidth={2.1} />;
      case "friend_request_sent":
        return <Send size={13} strokeWidth={2.1} />;
      case "friend_request_declined":
        return <UserX size={14} strokeWidth={2.1} />;
      case "system":
        return <Info size={14} strokeWidth={2.1} />;
      default:
        return <span>{initial}</span>;
    }
  };

  return (
    <div
      className={`nx-toast-card ${exiting ? "is-exiting" : "is-entering"} ${
        item.kind === "warning" ? "is-warning" : ""
      } ${isClickable ? "is-clickable" : ""}`}
      role="status"
      aria-live="polite"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      {isClickable ? (
        <button
          type="button"
          className="nx-toast-main"
          onClick={() => {
            if (item.actionTarget && onOpen) {
              onOpen(item.actionTarget);
              triggerDismiss();
            }
          }}
        >
          <div className="nx-toast-avatar" aria-hidden="true">
            {renderAvatar()}
          </div>

          <div className="nx-toast-body">
            <div className="nx-toast-head">
              <span className="nx-toast-title">{item.title}</span>
              {item.category === "group_message" && catLabel && (
                <span className="nx-toast-cat">{catLabel}</span>
              )}
              {timeLabel && item.source === "service" && (
                <span className="nx-toast-time">{timeLabel}</span>
              )}
            </div>
            <span className="nx-toast-preview">{previewText}</span>
          </div>
        </button>
      ) : (
        <div className="nx-toast-main is-static">
          <div className="nx-toast-avatar" aria-hidden="true">
            {renderAvatar()}
          </div>

          <div className="nx-toast-body">
            <div className="nx-toast-head">
              <span className="nx-toast-title">{item.title}</span>
              {item.category === "group_message" && catLabel && (
                <span className="nx-toast-cat">{catLabel}</span>
              )}
              {timeLabel && item.source === "service" && (
                <span className="nx-toast-time">{timeLabel}</span>
              )}
            </div>
            <span className="nx-toast-preview">{previewText}</span>
          </div>
        </div>
      )}

      <button
        type="button"
        className="nx-toast-dismiss"
        aria-label="Dismiss notification"
        onClick={(e) => {
          e.stopPropagation();
          triggerDismiss();
        }}
      >
        <X size={13} strokeWidth={2.2} />
      </button>

      {!exiting && (
        <span
          className="nx-toast-progress"
          style={{
            animationDuration: `${autoDismissMs}ms`,
            animationPlayState: paused ? "paused" : "running",
          }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function NotificationToast({
  autoDismissMs = DEFAULT_AUTO_DISMISS_MS,
}: {
  autoDismissMs?: number;
}) {
  const [serviceToasts, setServiceToasts] = useState<ToastNotification[]>([]);
  const [hintToasts, setHintToasts] = useState<DisplayToast[]>([]);

  useEffect(() => {
    const unsub = subscribeToasts((next) => {
      setServiceToasts(next);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const clearHints = () => setHintToasts([]);
    hintClearListeners.add(clearHints);
    const onHint = (e: Event) => {
      const detail = (e as CustomEvent<UiHintEventDetail>).detail;
      if (!detail || !detail.body) return;
      const hintItem: DisplayToast = {
        id: `hint-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
        source: "hint",
        category: "system",
        title: detail.title || "Nexus",
        body: detail.body,
        kind: detail.kind || "info",
      };
      setHintToasts((prev) => [...prev.slice(-(MAX_RESERVED_HINTS - 1)), hintItem]);
    };
    window.addEventListener("nexus-toast-hint", onHint);
    return () => {
      hintClearListeners.delete(clearHints);
      window.removeEventListener("nexus-toast-hint", onHint);
    };
  }, []);

  const hintSlice = hintToasts.slice(-MAX_RESERVED_HINTS);
  const maxService = Math.max(0, MAX_VISIBLE_TOASTS - hintSlice.length);
  const items: DisplayToast[] = [
    ...hintSlice,
    ...serviceToasts.slice(0, maxService).map((t) => ({
      id: t.id,
      source: "service" as const,
      category: t.category,
      actionTarget: t.actionTarget || t.conversationId,
      senderUsername: t.senderUsername || undefined,
      senderAvatarUrl: t.senderAvatarUrl ?? null,
      groupName: t.groupName,
      title: t.title || t.senderUsername,
      body: t.body,
      sentAtMs: t.sentAtMs,
      encrypted: t.category === "message" || t.category === "group_message",
      kind: "message" as const,
    })),
  ];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey && e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        clearAllToasts();
        setHintToasts([]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (items.length === 0) return null;

  const handleDismiss = (item: DisplayToast) => {
    if (item.source === "service") {
      dismissServiceToast(item.id);
    } else {
      setHintToasts((prev) => prev.filter((t) => t.id !== item.id));
    }
  };

  return (
    <div className="nx-toast-stack" aria-label="Notifications">
      {items.length >= 2 && (
        <button
          type="button"
          className="nx-toast-clear-all"
          onClick={() => {
            clearAllToasts();
            setHintToasts([]);
          }}
        >
          Clear all ({items.length})
        </button>
      )}
      {items.map((item) => (
        <ToastCard
          key={item.id}
          item={item}
          autoDismissMs={item.source === "hint" ? 3000 : autoDismissMs}
          onDismiss={handleDismiss}
          onOpen={(target) => openConversation(target)}
        />
      ))}
    </div>
  );
}
