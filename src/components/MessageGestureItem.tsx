import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Clock, Pencil, Reply } from "lucide-react";

export interface MessageMenuCoords {
  x: number;
  y: number;
  source: "contextmenu" | "longpress";
}

interface MessageGestureItemProps {
  id?: string;
  isOwn: boolean;
  canEdit: boolean;
  editExpiredLabel?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onReply: () => void;
  onEdit?: () => void;
  onEditExpired?: () => void;
  onOpenMenu: (coords: MessageMenuCoords) => void;
  children: ReactNode;
}

const TOUCH_REPLY_THRESHOLD = 62;
const TOUCH_EDIT_THRESHOLD = 62;
const DESKTOP_REPLY_THRESHOLD = 64;
const MAX_DRAG_PX = 96;
const MAX_EXPIRED_RESIST_PX = 40;
const LONG_PRESS_MS = 420;
const LONG_PRESS_MOVE_SLOP = 10;
const DRAG_ENGAGE_PX = 8;

type HapticKind = "light" | "medium" | "selection";

function fireHaptic(kind: HapticKind): void {
  try {
    const win = window as unknown as {
      NexusAndroidAuth?: { hapticTick?: (k: string) => void };
    };
    win.NexusAndroidAuth?.hapticTick?.(kind);
  } catch {
    // Haptic bridge unavailable on desktop/web
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "button, a, input, textarea, select, option, label, video, audio, [role='button'], [data-no-gesture], .rich-code-btn, .dash-dm-toolbar, .dash-context-menu"
    )
  );
}

function rubberBand(raw: number, threshold: number, maxPx: number): number {
  const abs = Math.abs(raw);
  const sign = raw < 0 ? -1 : 1;
  if (abs <= threshold) return raw;
  const extra = abs - threshold;
  const damped = threshold + Math.min(maxPx - threshold, extra * 0.34);
  return sign * damped;
}

export function MessageGestureItem({
  id,
  isOwn,
  canEdit,
  editExpiredLabel = "Edit window expired (15m)",
  disabled = false,
  className = "",
  ariaLabel,
  onReply,
  onEdit,
  onEditExpired,
  onOpenMenu,
  children,
}: MessageGestureItemProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const replyPillRef = useRef<HTMLDivElement | null>(null);
  const editPillRef = useRef<HTMLDivElement | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [gestureDir, setGestureDir] = useState<"none" | "reply" | "edit" | "expired">("none");
  const [expiredHintVisible, setExpiredHintVisible] = useState(false);

  const expiredTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const suppressContextTimerRef = useRef<number | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const suppressContextRef = useRef(false);
  const suppressClickRef = useRef(false);
  const dragStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    pointerType: string;
    startX: number;
    startY: number;
    lastDx: number;
    engaged: "none" | "reply" | "edit" | "expired" | "scroll";
    thresholdCrossed: boolean;
    longPressFired: boolean;
  }>({
    active: false,
    pointerId: null,
    pointerType: "",
    startX: 0,
    startY: 0,
    lastDx: 0,
    engaged: "none",
    thresholdCrossed: false,
    longPressFired: false,
  });

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const applyTransform = (tx: number, mode: "none" | "reply" | "edit" | "expired", crossed: boolean) => {
    const content = contentRef.current;
    if (content) {
      content.style.transform = tx === 0 ? "" : `translate3d(${tx}px, 0, 0)`;
    }
    const replyPill = replyPillRef.current;
    if (replyPill) {
      if (mode === "reply" && tx > 4) {
        const progress = Math.min(1, tx / TOUCH_REPLY_THRESHOLD);
        const scale = 0.72 + progress * 0.28 + (crossed ? 0.08 : 0);
        replyPill.style.opacity = `${Math.min(1, progress * 1.15)}`;
        replyPill.style.transform = `translate3d(0, -50%, 0) scale(${scale})`;
      } else {
        replyPill.style.opacity = "0";
        replyPill.style.transform = "translate3d(-8px, -50%, 0) scale(0.72)";
      }
    }
    const editPill = editPillRef.current;
    if (editPill) {
      if ((mode === "edit" || mode === "expired") && tx < -4) {
        const progress = Math.min(1, Math.abs(tx) / TOUCH_EDIT_THRESHOLD);
        const scale = mode === "expired" ? 0.92 : 0.72 + progress * 0.28 + (crossed ? 0.08 : 0);
        editPill.style.opacity = `${mode === "expired" ? Math.min(0.95, progress * 1.8) : Math.min(1, progress * 1.15)}`;
        editPill.style.transform = `translate3d(0, -50%, 0) scale(${scale})`;
      } else {
        editPill.style.opacity = "0";
        editPill.style.transform = "translate3d(8px, -50%, 0) scale(0.72)";
      }
    }
  };

  const showBriefExpiredHint = () => {
    setExpiredHintVisible(true);
    if (expiredTimerRef.current !== null) window.clearTimeout(expiredTimerRef.current);
    expiredTimerRef.current = window.setTimeout(() => setExpiredHintVisible(false), 1800);
  };

  useEffect(() => {
    return () => {
      clearLongPress();
      if (expiredTimerRef.current !== null) window.clearTimeout(expiredTimerRef.current);
      if (suppressContextTimerRef.current !== null) {
        window.clearTimeout(suppressContextTimerRef.current);
      }
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
    };
  }, []);

  const resetGesture = (el?: Element | null, pointerId?: number | null) => {
    clearLongPress();
    if (el && pointerId !== null && pointerId !== undefined) {
      try {
        if ((el as HTMLElement).hasPointerCapture?.(pointerId)) {
          (el as HTMLElement).releasePointerCapture(pointerId);
        }
      } catch {
        // ignore capture release errors
      }
    }
    dragStateRef.current.active = false;
    dragStateRef.current.pointerId = null;
    dragStateRef.current.engaged = "none";
    dragStateRef.current.lastDx = 0;
    dragStateRef.current.thresholdCrossed = false;
    applyTransform(0, "none", false);
    setIsDragging(false);
    setGestureDir("none");
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const isTouch = e.pointerType === "touch" || e.pointerType === "pen";
    if (!isTouch && e.button !== 0) return;
    // Ignore secondary touches while a gesture is already tracked; cancel pending long-press.
    if (dragStateRef.current.active && dragStateRef.current.pointerId !== e.pointerId) {
      clearLongPress();
      return;
    }
    if (isInteractiveTarget(e.target)) return;

    clearLongPress();
    suppressClickRef.current = false;
    dragStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      lastDx: 0,
      engaged: "none",
      thresholdCrossed: false,
      longPressFired: false,
    };

    if (isTouch) {
      const startX = e.clientX;
      const startY = e.clientY;
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        if (!dragStateRef.current.active) return;
        if (dragStateRef.current.engaged !== "none") return;

        dragStateRef.current.longPressFired = true;
        dragStateRef.current.active = false;
        suppressContextRef.current = true;
        suppressClickRef.current = true;
        if (suppressContextTimerRef.current !== null) {
          window.clearTimeout(suppressContextTimerRef.current);
        }
        suppressContextTimerRef.current = window.setTimeout(() => {
          suppressContextTimerRef.current = null;
          suppressContextRef.current = false;
        }, 450);

        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // ignore
        }

        fireHaptic("medium");
        onOpenMenu({ x: startX, y: startY, source: "longpress" });
      }, LONG_PRESS_MS);
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state.active || state.pointerId !== e.pointerId) return;

    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const isTouch = state.pointerType === "touch" || state.pointerType === "pen";

    if (absX > LONG_PRESS_MOVE_SLOP || absY > LONG_PRESS_MOVE_SLOP) {
      clearLongPress();
    }

    if (state.engaged === "scroll") return;

    if (state.engaged === "none") {
      if (absY > 10 && absY > absX * 1.1) {
        state.engaged = "scroll";
        clearLongPress();
        return;
      }

      const engageMin = isTouch ? 10 : DRAG_ENGAGE_PX;
      if (absX >= engageMin && absX > absY * 1.15) {
        if (dx > 0) {
          state.engaged = "reply";
        } else if (isTouch && isOwn) {
          state.engaged = canEdit ? "edit" : "expired";
        } else {
          state.engaged = "scroll";
          return;
        }

        clearLongPress();
        setIsDragging(true);
        setGestureDir(state.engaged);
        suppressClickRef.current = true;

        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // ignore
        }
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      } else {
        return;
      }
    }

    state.lastDx = dx;

    if (state.engaged === "reply") {
      const clampedRaw = Math.max(0, dx);
      const threshold = isTouch ? TOUCH_REPLY_THRESHOLD : DESKTOP_REPLY_THRESHOLD;
      const tx = rubberBand(clampedRaw, threshold, MAX_DRAG_PX);
      const crossed = clampedRaw >= threshold;
      if (crossed && !state.thresholdCrossed) {
        state.thresholdCrossed = true;
        fireHaptic("light");
      } else if (!crossed && state.thresholdCrossed) {
        state.thresholdCrossed = false;
      }
      applyTransform(tx, "reply", crossed);
      return;
    }

    if (state.engaged === "edit") {
      const clampedRaw = Math.min(0, dx);
      const tx = rubberBand(clampedRaw, TOUCH_EDIT_THRESHOLD, MAX_DRAG_PX);
      const crossed = Math.abs(clampedRaw) >= TOUCH_EDIT_THRESHOLD;
      if (crossed && !state.thresholdCrossed) {
        state.thresholdCrossed = true;
        fireHaptic("light");
      } else if (!crossed && state.thresholdCrossed) {
        state.thresholdCrossed = false;
      }
      applyTransform(tx, "edit", crossed);
      return;
    }

    if (state.engaged === "expired") {
      const clampedRaw = Math.min(0, dx);
      const resisted = -Math.min(MAX_EXPIRED_RESIST_PX, Math.abs(clampedRaw) * 0.28);
      if (Math.abs(clampedRaw) >= 34 && !state.thresholdCrossed) {
        state.thresholdCrossed = true;
        fireHaptic("selection");
      }
      applyTransform(resisted, "expired", false);
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state.active && !state.longPressFired) {
      clearLongPress();
      return;
    }
    if (state.pointerId !== null && state.pointerId !== e.pointerId) return;

    const engaged = state.engaged;
    const crossed = state.thresholdCrossed;
    const lastDx = state.lastDx;
    resetGesture(e.currentTarget, e.pointerId);

    if (engaged !== "none" || state.longPressFired) {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressClickRef.current = false;
      }, 120);
    }

    if (state.longPressFired) return;

    if (engaged === "reply" && crossed) {
      onReply();
    } else if (engaged === "edit" && crossed) {
      onEdit?.();
    } else if (engaged === "expired" && Math.abs(lastDx) >= 30) {
      showBriefExpiredHint();
      onEditExpired?.();
    }
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    resetGesture(e.currentTarget, e.pointerId);
    suppressClickRef.current = false;
  };

  const handleLostPointerCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state.active || (state.pointerId !== null && state.pointerId !== e.pointerId)) return;
    resetGesture(e.currentTarget, e.pointerId);
    suppressClickRef.current = false;
  };

  const handleDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (disabled || !isOwn) return;
    if (isInteractiveTarget(e.target)) return;
    if (e.target instanceof Element && e.target.closest(".rich-code-card")) return;

    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }

    if (canEdit) {
      onEdit?.();
    } else {
      showBriefExpiredHint();
      onEditExpired?.();
    }
  };

  useEffect(() => {
    const onWinPointerEnd = (e: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state.active || state.pointerId !== e.pointerId) return;
      const engaged = state.engaged;
      resetGesture(rootRef.current, e.pointerId);
      if (engaged !== "none" || state.longPressFired) {
        if (suppressClickTimerRef.current !== null) {
          window.clearTimeout(suppressClickTimerRef.current);
        }
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressClickTimerRef.current = null;
          suppressClickRef.current = false;
        }, 120);
      }
    };
    window.addEventListener("pointerup", onWinPointerEnd);
    window.addEventListener("pointercancel", onWinPointerEnd);
    return () => {
      window.removeEventListener("pointerup", onWinPointerEnd);
      window.removeEventListener("pointercancel", onWinPointerEnd);
    };
  }, []);

  const handleContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (
      e.target instanceof Element &&
      e.target.closest("input, textarea, select, a[href], video, audio, .rich-code-btn")
    ) {
      return;
    }
    if (suppressContextRef.current) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    onOpenMenu({ x: e.clientX, y: e.clientY, source: "contextmenu" });
  };

  const handleClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <div
      ref={rootRef}
      id={id}
      role="article"
      aria-label={ariaLabel}
      className={`msg-gesture-wrap ${isDragging ? "is-gesturing" : ""} ${className}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      onClickCapture={handleClickCapture}
    >
      {/* Left reveal pill: Swipe / Drag right -> Reply */}
      <div
        ref={replyPillRef}
        className={`msg-gesture-pill msg-gesture-pill--reply ${gestureDir === "reply" ? "is-visible" : ""}`}
        aria-hidden="true"
      >
        <Reply size={14} strokeWidth={2.2} />
      </div>

      {/* Right reveal pill: Touch swipe left on own message -> Edit (or expired notice) */}
      {isOwn && (
        <div
          ref={editPillRef}
          className={`msg-gesture-pill msg-gesture-pill--edit ${
            gestureDir === "expired" ? "is-expired" : ""
          } ${gestureDir === "edit" || gestureDir === "expired" ? "is-visible" : ""}`}
          aria-hidden="true"
        >
          {canEdit ? (
            <Pencil size={13.5} strokeWidth={2.2} />
          ) : (
            <span className="msg-gesture-expired-tag">
              <Clock size={11} strokeWidth={2.1} />
              <span>{editExpiredLabel.match(/\(([^)]+)\)/)?.[1] || "exp"}</span>
            </span>
          )}
        </div>
      )}

      {/* GPU-accelerated message content layer */}
      <div
        ref={contentRef}
        className={`msg-gesture-content ${isDragging ? "is-dragging" : "is-settling"}`}
      >
        {children}
      </div>

      {/* Brief subtle inline status pill when edit window has expired */}
      {expiredHintVisible && (
        <div className="msg-gesture-hint" role="status" aria-live="polite">
          <Clock size={11} strokeWidth={2.1} />
          <span>{editExpiredLabel}</span>
        </div>
      )}
    </div>
  );
}
