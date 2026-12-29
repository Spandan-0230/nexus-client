import { useEffect, useRef, useState } from "react";
import { collection, onSnapshot, type Unsubscribe } from "firebase/firestore";
import { SmilePlus } from "lucide-react";
import { db } from "../lib/firebase";

export const QUICK_REACT_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🔥"] as const;

export type ReactionUsersMap = Record<string, string[]>;
export type ThreadReactionsMap = Record<string, ReactionUsersMap>;

export interface AggregatedReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export function aggregateReactions(
  byUser: ReactionUsersMap | undefined,
  myUid: string
): AggregatedReaction[] {
  if (!byUser) return [];
  const counts = new Map<string, { count: number; mine: boolean }>();
  for (const [uid, emojis] of Object.entries(byUser)) {
    if (!Array.isArray(emojis)) continue;
    for (const raw of emojis) {
      const emoji = typeof raw === "string" ? raw.trim() : "";
      if (!emoji) continue;
      const cur = counts.get(emoji) ?? { count: 0, mine: false };
      cur.count += 1;
      if (uid === myUid) cur.mine = true;
      counts.set(emoji, cur);
    }
  }
  return Array.from(counts.entries())
    .map(([emoji, info]) => ({ emoji, count: info.count, mine: info.mine }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Maintains deduplicated realtime listeners for up to `maxCount` recent visible messages'
 * `/reactions/{uid}` subcollections without re-subscribing existing messages when new ones arrive.
 */
export function useThreadReactions(
  collectionRoot: "conversations" | "groups",
  threadId: string | null,
  messageIds: string[],
  maxCount = 50
): ThreadReactionsMap {
  const [map, setMap] = useState<ThreadReactionsMap>({});
  const unsubsRef = useRef<Map<string, Unsubscribe>>(new Map());
  const scopeKeyRef = useRef<string>("");

  const activeKey = threadId ? `${collectionRoot}:${threadId}` : "";
  const idSig = messageIds
    .filter((id) => Boolean(id) && !id.startsWith("opt-"))
    .slice(-maxCount)
    .join("|");

  useEffect(() => {
    const unsubs = unsubsRef.current;
    if (scopeKeyRef.current !== activeKey) {
      for (const u of unsubs.values()) u();
      unsubs.clear();
      setMap({});
      scopeKeyRef.current = activeKey;
    }

    if (!threadId) return;

    const targetIds = idSig ? idSig.split("|").filter(Boolean) : [];
    const targetSet = new Set(targetIds);

    // Detach listeners for messages that scrolled out or were deleted.
    for (const [id, unsub] of unsubs.entries()) {
      if (!targetSet.has(id)) {
        unsub();
        unsubs.delete(id);
      }
    }

    // Attach listeners only for newly visible synced message IDs.
    for (const msgId of targetIds) {
      if (!msgId || msgId.startsWith("opt-") || unsubs.has(msgId)) continue;
      const colRef = collection(db, collectionRoot, threadId, "messages", msgId, "reactions");
      const unsub = onSnapshot(
        colRef,
        (snap) => {
          const users: ReactionUsersMap = {};
          for (const d of snap.docs) {
            const raw = d.data()?.emojis;
            if (Array.isArray(raw)) {
              const clean = Array.from(
                new Set(
                  raw
                    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                    .map((x) => x.trim())
                )
              ).slice(0, 6);
              if (clean.length > 0) users[d.id] = clean;
            }
          }
          setMap((prev) => {
            const had = prev[msgId] && Object.keys(prev[msgId]).length > 0;
            const has = Object.keys(users).length > 0;
            if (!had && !has) return prev;
            const next = { ...prev };
            if (has) {
              next[msgId] = users;
            } else {
              delete next[msgId];
            }
            return next;
          });
        },
        () => {
          // Ignore transient permission/offline errors on reaction streams.
        }
      );
      unsubs.set(msgId, unsub);
    }
  }, [activeKey, collectionRoot, threadId, idSig]);

  useEffect(() => {
    const unsubs = unsubsRef.current;
    return () => {
      for (const u of unsubs.values()) u();
      unsubs.clear();
    };
  }, []);

  return map;
}

interface QuickReactStripProps {
  myEmojis: string[];
  onToggle: (emoji: string) => void;
  compact?: boolean;
}

export function QuickReactStrip({ myEmojis, onToggle, compact = false }: QuickReactStripProps) {
  return (
    <div
      className={`nx-quick-react-strip ${compact ? "is-compact" : ""}`}
      role="group"
      aria-label="Quick reactions"
    >
      {QUICK_REACT_EMOJIS.map((emoji) => {
        const active = myEmojis.includes(emoji);
        return (
          <button
            key={emoji}
            type="button"
            className={`nx-quick-react-btn ${active ? "is-active" : ""}`}
            aria-label={`React with ${emoji}`}
            aria-pressed={active}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(emoji);
            }}
          >
            {emoji}
          </button>
        );
      })}
    </div>
  );
}

interface MessageReactionsBarProps {
  byUser: ReactionUsersMap | undefined;
  myUid: string;
  disabled?: boolean;
  onToggle: (emoji: string) => void;
}

export function MessageReactionsBar({
  byUser,
  myUid,
  disabled = false,
  onToggle,
}: MessageReactionsBarProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const popRef = useRef<HTMLDivElement | null>(null);
  const items = aggregateReactions(byUser, myUid);
  const myEmojis = byUser?.[myUid] ?? [];

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: PointerEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPickerOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [pickerOpen]);

  if (items.length === 0) return null;

  return (
    <div className="nx-reactions-row" role="group" aria-label="Message reactions">
      {items.map((item) => (
        <button
          key={item.emoji}
          type="button"
          disabled={disabled}
          className={`nx-react-chip ${item.mine ? "is-mine" : ""}`}
          aria-pressed={item.mine}
          aria-label={`${item.emoji} ${item.count}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(item.emoji);
          }}
        >
          <span className="nx-react-emoji" aria-hidden="true">
            {item.emoji}
          </span>
          <span className="nx-react-count">{item.count}</span>
        </button>
      ))}
      {!disabled && (
        <div className="nx-react-add-wrap" ref={popRef}>
          <button
            type="button"
            className="nx-react-add"
            title="Add reaction"
            aria-label="Add reaction"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setPickerOpen((p) => !p);
            }}
          >
            <SmilePlus size={12.5} strokeWidth={2} />
          </button>
          {pickerOpen && (
            <div
              className="nx-quick-react-pop"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <QuickReactStrip
                myEmojis={myEmojis}
                compact
                onToggle={(emoji) => {
                  onToggle(emoji);
                  setPickerOpen(false);
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
