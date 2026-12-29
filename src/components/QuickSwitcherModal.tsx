import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquare, Search, Users, X } from "lucide-react";
import { Avatar } from "./Avatar";

export interface QuickSwitchEntry {
  id: string;
  label: string;
  sublabel?: string;
  searchKeywords?: string;
  kind: "me" | "dm" | "group" | "friend";
  avatarUrl?: string | null;
  online?: boolean;
  pinned?: boolean;
  onSelect: () => void;
}

interface QuickSwitcherModalProps {
  entries: QuickSwitchEntry[];
  onClose: () => void;
}

export function QuickSwitcherModal({ entries, onClose }: QuickSwitcherModalProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 14);
    return entries
      .filter(
        (e) =>
          e.label.toLowerCase().includes(q) ||
          (e.sublabel && e.sublabel.toLowerCase().includes(q)) ||
          (e.searchKeywords && e.searchKeywords.toLowerCase().includes(q))
      )
      .slice(0, 20);
  }, [entries, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    setActiveIdx((prev) =>
      filtered.length === 0 ? 0 : Math.min(prev, filtered.length - 1)
    );
  }, [filtered.length]);

  useEffect(() => {
    rowRefs.current[activeIdx]?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, filtered.length]);

  const pick = (entry: QuickSwitchEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.onSelect();
  };

  return createPortal(
    <div
      className="modal-backdrop nx-qs-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick switcher"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nx-qs-card">
        <div className="nx-qs-input-wrap">
          <Search size={15} strokeWidth={2} />
          <input
            ref={inputRef}
            type="text"
            className="nx-qs-input"
            aria-label="Search conversations"
            value={query}
            placeholder="Jump to Me, friend, nickname, or group..."
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Tab") {
                // Keep focus inside quick switcher
                e.preventDefault();
                inputRef.current?.focus();
                return;
              }
              if (filtered.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(filtered[activeIdx]);
              }
            }}
          />
          <button type="button" className="dash-icon-btn" aria-label="Close" onClick={onClose}>
            <X size={14} strokeWidth={2} />
          </button>
        </div>

        <div className="nx-qs-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="nx-dl-empty">No matching conversations.</div>
          ) : (
            filtered.map((entry, idx) => (
              <button
                key={`${entry.kind}:${entry.id}`}
                ref={(el) => {
                  rowRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                className={`nx-qs-row ${idx === activeIdx ? "is-active" : ""}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => pick(entry)}
              >
                {entry.kind === "group" ? (
                  <span className="nx-qs-group-icon" aria-hidden="true">
                    <Users size={14} strokeWidth={2} />
                  </span>
                ) : (
                  <Avatar
                    label={entry.label}
                    src={entry.avatarUrl}
                    className="dash-avatar dash-avatar--sm dash-avatar--on-black"
                    online={entry.online}
                  />
                )}
                <div className="nx-qs-row-copy">
                  <span className="nx-qs-row-name">{entry.label}</span>
                  {entry.sublabel && <span className="nx-qs-row-sub">{entry.sublabel}</span>}
                </div>
                <MessageSquare size={12.5} strokeWidth={1.9} className="nx-qs-tail" />
              </button>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
