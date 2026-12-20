import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  Check,
  Copy,
  Lock,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react";

export interface SelfMessage {
  id: string;
  text: string;
  timestamp: string;
  createdAt?: string;
  editedAt?: string;
  pinned?: boolean;
}

interface SelfDmViewProps {
  displayName: string;
  initial: string;
  messages: SelfMessage[];
  onSendMessage: (text: string) => void;
  onEditMessage: (id: string, text: string) => void;
  onDeleteMessage: (id: string) => void;
  onTogglePin: (id: string) => void;
  focusMessageId: string | null;
  onFocusHandled: () => void;
}

interface SelfDmInfoPanelProps {
  displayName: string;
  username: string;
  initial: string;
  messages: SelfMessage[];
  onJumpToMessage: (id: string) => void;
  onTogglePin: (id: string) => void;
}

const URL_REGEX = /(https?:\/\/[^\s<>"']+)/g;
const GROUP_WINDOW_MS = 5 * 60 * 1000;

function formatDateDivider(iso?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;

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

function getDateKey(iso?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function renderMessageText(text: string): ReactNode {
  const parts = text.split(URL_REGEX);
  return parts.map((part, index) => {
    if (!/^https?:\/\//.test(part)) {
      return <span key={index}>{part}</span>;
    }
    const match = part.match(/^(.*?)([.,;:!?)]*)$/);
    const cleanUrl = match ? match[1] : part;
    const trailing = match ? match[2] : "";
    return (
      <span key={index}>
        <a
          href={cleanUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="dash-dm-link"
        >
          {cleanUrl}
        </a>
        {trailing}
      </span>
    );
  });
}

export function SelfDmView({
  displayName,
  initial,
  messages,
  onSendMessage,
  onEditMessage,
  onDeleteMessage,
  onTogglePin,
  focusMessageId,
  onFocusHandled,
}: SelfDmViewProps) {
  const [draft, setDraft] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const prevCountRef = useRef(messages.length);

  const pinnedCount = useMemo(
    () => messages.filter((msg) => msg.pinned).length,
    [messages]
  );

  const filteredMessages = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return messages.filter((msg) => {
      if (pinnedOnly && !msg.pinned) return false;
      if (query && !msg.text.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [messages, pinnedOnly, searchQuery]);

  const isFiltered = pinnedOnly || searchQuery.trim().length > 0;

  useEffect(() => {
    if (messages.length > prevCountRef.current && !isFiltered) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevCountRef.current = messages.length;
  }, [messages.length, isFiltered]);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  useEffect(() => {
    if (!focusMessageId) return;
    setSearchQuery("");
    setPinnedOnly(false);

    const raf = window.requestAnimationFrame(() => {
      const node = document.getElementById(`dm-msg-${focusMessageId}`);
      if (node) {
        node.scrollIntoView({ behavior: "smooth", block: "center" });
        setHighlightedId(focusMessageId);
        if (highlightTimerRef.current) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedId(null);
        }, 1600);
      }
      onFocusHandled();
    });

    return () => window.cancelAnimationFrame(raf);
  }, [focusMessageId, onFocusHandled]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const submitDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setDraft("");
    if (pinnedOnly || searchQuery.trim()) {
      setPinnedOnly(false);
      setSearchQuery("");
      setSearchOpen(false);
    }
  };

  const handleComposerSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitDraft();
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitDraft();
    }
  };

  const startEditing = (msg: SelfMessage) => {
    setEditingId(msg.id);
    setEditDraft(msg.text);
  };

  const cancelEditing = () => {
    setEditingId(null);
    setEditDraft("");
  };

  const saveEdit = (id: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed) {
      cancelEditing();
      return;
    }
    onEditMessage(id, trimmed);
    cancelEditing();
  };

  const handleCopy = async (msg: SelfMessage) => {
    try {
      await navigator.clipboard.writeText(msg.text);
      setCopiedId(msg.id);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // Clipboard API can be unavailable in restricted contexts
    }
  };

  const clearFilters = () => {
    setSearchQuery("");
    setPinnedOnly(false);
  };

  return (
    <div className="dash-dm-view">
      {/* Matched Bento Header */}
      <div className="dash-main-header">
        <div className="dash-main-header-left">
          <div className="dash-dm-header-identity">
            <div className="dash-avatar dash-avatar--sm dash-avatar--on-black" role="img" aria-label={`${displayName} avatar`}>
              <span>{initial}</span>
              <span className="dash-online-dot" aria-hidden="true" />
            </div>
            <h1 className="dash-headline-md">{displayName}</h1>
            <span className="dash-me-badge">Me</span>
          </div>
        </div>

        <div className="dash-main-header-right">
          <span className="dash-count-pill">
            {messages.length} {messages.length === 1 ? "NOTE" : "NOTES"}
          </span>

          <button
            type="button"
            className={`dash-circle-action ${pinnedOnly ? "is-active" : ""}`}
            aria-label={pinnedOnly ? "Show all notes" : "Show pinned notes"}
            aria-pressed={pinnedOnly}
            title={pinnedOnly ? "Show all notes" : `Pinned notes (${pinnedCount})`}
            onClick={() => setPinnedOnly((prev) => !prev)}
          >
            <Pin size={16} strokeWidth={1.9} />
            {pinnedCount > 0 && <span className="dash-action-dot" aria-hidden="true" />}
          </button>

          <button
            type="button"
            className={`dash-circle-action ${searchOpen ? "is-active" : ""}`}
            aria-label="Search saved messages"
            aria-expanded={searchOpen}
            title="Search saved messages"
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) setSearchQuery("");
                return !prev;
              });
            }}
          >
            <Search size={16} strokeWidth={1.9} />
          </button>
        </div>
      </div>

      {/* Collapsible In-Chat Search Strip */}
      {searchOpen && (
        <div className="dash-dm-search-strip">
          <div className="dash-input-box">
            <Search size={16} strokeWidth={1.9} className="dash-input-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Search in saved messages"
              placeholder="Search your saved messages..."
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
                <X size={14} strokeWidth={2} />
              </button>
            )}
          </div>
          <span className="dash-count-pill">
            {filteredMessages.length} {filteredMessages.length === 1 ? "MATCH" : "MATCHES"}
          </span>
        </div>
      )}

      {/* Scrollable Message Timeline */}
      <div className="dash-dm-timeline" role="log" aria-label="Saved messages timeline">
        {!isFiltered && (
          <article className="dash-dm-hero-card">
            <div className="dash-avatar dash-avatar--hero" role="img" aria-label={`${displayName} avatar`}>
              <span>{initial}</span>
            </div>
            <div className="dash-dm-hero-copy">
              <h2>{displayName} (Me)</h2>
              <p>
                This is your private space. Save messages, notes, links, and reminders for
                yourself here.
              </p>
            </div>
          </article>
        )}

        {filteredMessages.length === 0 && isFiltered ? (
          <div className="dash-empty-center">
            <article className="dash-empty-card">
              <div className="dash-empty-icon-well">
                {pinnedOnly ? (
                  <Pin size={21} strokeWidth={1.8} />
                ) : (
                  <Search size={21} strokeWidth={1.8} />
                )}
              </div>
              <div className="dash-empty-copy">
                <h2>{pinnedOnly && !searchQuery.trim() ? "No pinned notes yet." : "No matching notes found."}</h2>
                <p>
                  {pinnedOnly && !searchQuery.trim()
                    ? "Hover over any message and click the pin icon to keep it handy."
                    : "Try a different search term or clear your active filters."}
                </p>
              </div>
              <button type="button" className="dash-pill-secondary" onClick={clearFilters}>
                Clear filters
              </button>
            </article>
          </div>
        ) : (
          <div className="dash-dm-list">
            {filteredMessages.map((msg, idx) => {
              const prev = idx > 0 ? filteredMessages[idx - 1] : null;
              const currentDateKey = getDateKey(msg.createdAt);
              const prevDateKey = prev ? getDateKey(prev.createdAt) : null;
              const showDateDivider =
                currentDateKey !== null && currentDateKey !== prevDateKey;
              const dateLabel = showDateDivider ? formatDateDivider(msg.createdAt) : null;

              const currentMs = msg.createdAt ? new Date(msg.createdAt).getTime() : NaN;
              const prevMs = prev?.createdAt ? new Date(prev.createdAt).getTime() : NaN;
              const isGrouped =
                !showDateDivider &&
                prev !== null &&
                !msg.pinned &&
                !prev.pinned &&
                editingId !== msg.id &&
                !Number.isNaN(currentMs) &&
                !Number.isNaN(prevMs) &&
                currentMs - prevMs <= GROUP_WINDOW_MS;

              const isEditing = editingId === msg.id;

              return (
                <div key={msg.id} className="dash-dm-entry-wrap">
                  {dateLabel && (
                    <div className="dash-dm-date-divider" role="separator">
                      <span>{dateLabel}</span>
                    </div>
                  )}

                  <article
                    id={`dm-msg-${msg.id}`}
                    className={`dash-dm-row ${isGrouped ? "is-grouped" : ""} ${msg.pinned ? "is-pinned" : ""} ${highlightedId === msg.id ? "is-highlighted" : ""}`}
                  >
                    {isGrouped ? (
                      <span className="dash-dm-gutter-time" aria-hidden="true">
                        {msg.timestamp}
                      </span>
                    ) : (
                      <div className="dash-avatar dash-avatar--sm dash-avatar--on-black" aria-hidden="true">
                        <span>{initial}</span>
                      </div>
                    )}

                    <div className="dash-dm-content">
                      {!isGrouped && (
                        <div className="dash-dm-meta-line">
                          <span className="dash-dm-author">{displayName}</span>
                          <span className="dash-dm-time">{msg.timestamp}</span>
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
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                saveEdit(msg.id);
                              } else if (e.key === "Escape") {
                                cancelEditing();
                              }
                            }}
                          />
                          <div className="dash-dm-edit-actions">
                            <span className="dash-dm-edit-hint">Esc to cancel · Enter to save</span>
                            <div className="dash-dm-edit-btns">
                              <button
                                type="button"
                                className="dash-pill-secondary dash-pill-secondary--sm"
                                onClick={cancelEditing}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="dash-primary-pill dash-primary-pill--sm"
                                disabled={!editDraft.trim()}
                                onClick={() => saveEdit(msg.id)}
                              >
                                Save
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <p className="dash-dm-text">
                          {renderMessageText(msg.text)}
                          {msg.editedAt && <span className="dash-dm-edited">(edited)</span>}
                        </p>
                      )}
                    </div>

                    {!isEditing && (
                      <div className="dash-dm-toolbar" role="toolbar" aria-label="Message actions">
                        <button
                          type="button"
                          className={`dash-toolbar-btn ${msg.pinned ? "is-active" : ""}`}
                          title={msg.pinned ? "Unpin note" : "Pin note"}
                          aria-label={msg.pinned ? "Unpin note" : "Pin note"}
                          onClick={() => onTogglePin(msg.id)}
                        >
                          {msg.pinned ? <PinOff size={14} strokeWidth={2} /> : <Pin size={14} strokeWidth={2} />}
                        </button>
                        <button
                          type="button"
                          className="dash-toolbar-btn"
                          title={copiedId === msg.id ? "Copied" : "Copy text"}
                          aria-label="Copy message text"
                          onClick={() => void handleCopy(msg)}
                        >
                          {copiedId === msg.id ? <Check size={14} strokeWidth={2.2} /> : <Copy size={14} strokeWidth={2} />}
                        </button>
                        <button
                          type="button"
                          className="dash-toolbar-btn"
                          title="Edit note"
                          aria-label="Edit message"
                          onClick={() => startEditing(msg)}
                        >
                          <Pencil size={14} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="dash-toolbar-btn dash-toolbar-btn--danger"
                          title="Delete note"
                          aria-label="Delete message"
                          onClick={() => onDeleteMessage(msg.id)}
                        >
                          <Trash2 size={14} strokeWidth={2} />
                        </button>
                      </div>
                    )}
                  </article>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Elevated Bento Composer */}
      <div className="dash-dm-composer-wrap">
        <form className="dash-dm-composer" onSubmit={handleComposerSubmit}>
          <textarea
            ref={composerRef}
            rows={1}
            className="dash-dm-composer-input"
            placeholder={`Message @${displayName} (Me)`}
            aria-label={`Message ${displayName} (Me)`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleComposerKeyDown}
          />
          <button
            type="submit"
            className="dash-dm-send-btn"
            disabled={!draft.trim()}
            aria-label="Save message"
            title="Send (Enter)"
          >
            <ArrowUp size={16} strokeWidth={2.4} />
          </button>
        </form>
      </div>
    </div>
  );
}

export function SelfDmInfoPanel({
  displayName,
  username,
  initial,
  messages,
  onJumpToMessage,
  onTogglePin,
}: SelfDmInfoPanelProps) {
  const pinnedMessages = useMemo(
    () => messages.filter((msg) => msg.pinned).slice().reverse(),
    [messages]
  );

  return (
    <aside className="dash-context-panel" aria-label="Conversation details">
      <div className="dash-context-header">
        <h2 className="dash-headline-md">Saved Space</h2>
        <span className="dash-quiet-dot" aria-hidden="true" />
      </div>

      <article className="dash-profile-summary-card">
        <div className="dash-avatar dash-avatar--lg dash-avatar--on-card" role="img" aria-label={`${displayName} avatar`}>
          <span>{initial}</span>
          <span className="dash-online-dot dash-online-dot--lg" aria-hidden="true" />
        </div>
        <div className="dash-profile-summary-text">
          <h3>{displayName}</h3>
          <span>@{username || displayName}</span>
        </div>
        <div className="dash-profile-stats">
          <div className="dash-stat-box">
            <span className="dash-stat-label">NOTES</span>
            <span className="dash-stat-value">{messages.length}</span>
          </div>
          <div className="dash-stat-box">
            <span className="dash-stat-label">PINNED</span>
            <span className="dash-stat-value">{pinnedMessages.length}</span>
          </div>
        </div>
      </article>

      <div className="dash-pinned-section">
        <div className="dash-pinned-head">
          <span className="dash-label-caps">PINNED NOTES</span>
          <span className="dash-label-caps">{pinnedMessages.length}</span>
        </div>

        {pinnedMessages.length === 0 ? (
          <article className="dash-quiet-card">
            <div className="dash-quiet-icon-well">
              <Pin size={18} strokeWidth={1.8} />
            </div>
            <h3>No pinned notes</h3>
            <p>Pin important messages, links, or reminders here for quick access.</p>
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
                  aria-label="Unpin note"
                  title="Unpin"
                  onClick={() => onTogglePin(msg.id)}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="dash-local-note">
        <Lock size={13} strokeWidth={2} aria-hidden="true" />
        <span>Stored locally on this device.</span>
      </div>
    </aside>
  );
}
