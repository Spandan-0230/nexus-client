import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";

interface EmojiGroup {
  id: string;
  label: string;
  icon: string;
  emojis: Array<{ ch: string; k: string }>;
}

const EMOJI_GROUPS: EmojiGroup[] = [
  {
    id: "smileys",
    label: "Smileys",
    icon: "😀",
    emojis: [
      { ch: "😀", k: "grin happy smile" },
      { ch: "😁", k: "beam grin happy" },
      { ch: "😂", k: "laugh joy cry lol" },
      { ch: "🤣", k: "rofl laugh floor" },
      { ch: "😊", k: "blush smile warm" },
      { ch: "🙂", k: "slight smile ok" },
      { ch: "😉", k: "wink" },
      { ch: "😍", k: "love heart eyes" },
      { ch: "🥰", k: "hearts adore love" },
      { ch: "😘", k: "kiss love" },
      { ch: "😎", k: "cool shades sunglasses" },
      { ch: "🤩", k: "star eyes amazed" },
      { ch: "🥳", k: "party celebrate" },
      { ch: "🤔", k: "think hmm" },
      { ch: "🤨", k: "raised eyebrow suspect" },
      { ch: "😐", k: "neutral meh" },
      { ch: "🙄", k: "eye roll" },
      { ch: "😏", k: "smirk" },
      { ch: "😴", k: "sleep zzz tired" },
      { ch: "🤯", k: "mind blown shock" },
      { ch: "😳", k: "flushed blush surprised" },
      { ch: "😮", k: "open mouth wow" },
      { ch: "😅", k: "sweat smile relief" },
      { ch: "🥹", k: "holding tears touched" },
      { ch: "😢", k: "cry sad tear" },
      { ch: "😭", k: "sob cry loud" },
      { ch: "😤", k: "huff annoyed proud" },
      { ch: "😡", k: "angry mad rage" },
      { ch: "🫡", k: "salute respect" },
      { ch: "🤝", k: "handshake deal agree" },
      { ch: "🫠", k: "melting" },
      { ch: "🤫", k: "shh secret quiet" },
      { ch: "🤗", k: "hug warm" },
      { ch: "😇", k: "angel halo innocent" },
      { ch: "😈", k: "devil smirk" },
      { ch: "💀", k: "skull dead lol" },
    ],
  },
  {
    id: "hands",
    label: "Gestures",
    icon: "👍",
    emojis: [
      { ch: "👍", k: "thumbs up yes ok good" },
      { ch: "👎", k: "thumbs down no bad" },
      { ch: "👌", k: "ok perfect nice" },
      { ch: "✌️", k: "peace victory" },
      { ch: "🤞", k: "fingers crossed luck" },
      { ch: "🤟", k: "love you hand" },
      { ch: "🤙", k: "call me shaka" },
      { ch: "👋", k: "wave hi hello bye" },
      { ch: "👏", k: "clap applause" },
      { ch: "🙌", k: "hands up yay" },
      { ch: "🙏", k: "please thanks pray" },
      { ch: "🫶", k: "heart hands love" },
      { ch: "💪", k: "muscle strong flex" },
      { ch: "☝️", k: "point up one" },
      { ch: "👉", k: "point right" },
      { ch: "👈", k: "point left" },
      { ch: "👇", k: "point down" },
      { ch: "✍️", k: "write note" },
    ],
  },
  {
    id: "hearts",
    label: "Symbols",
    icon: "❤️",
    emojis: [
      { ch: "❤️", k: "red heart love" },
      { ch: "🖤", k: "black heart dark" },
      { ch: "🤍", k: "white heart pure" },
      { ch: "💙", k: "blue heart" },
      { ch: "💜", k: "purple heart" },
      { ch: "💛", k: "yellow heart" },
      { ch: "💚", k: "green heart" },
      { ch: "💔", k: "broken heart sad" },
      { ch: "🔥", k: "fire lit hot" },
      { ch: "✨", k: "sparkles shine magic" },
      { ch: "⭐", k: "star favorite" },
      { ch: "💯", k: "100 perfect" },
      { ch: "⚡", k: "lightning fast bolt" },
      { ch: "🎉", k: "confetti party tada" },
      { ch: "🚀", k: "rocket launch ship" },
      { ch: "✅", k: "check done yes" },
      { ch: "❌", k: "cross no wrong" },
      { ch: "⚠️", k: "warning alert" },
      { ch: "🔒", k: "lock secure private" },
      { ch: "🛡️", k: "shield security" },
      { ch: "🔑", k: "key access" },
      { ch: "💡", k: "idea bulb" },
      { ch: "📌", k: "pin note" },
      { ch: "🎯", k: "target bullseye" },
    ],
  },
  {
    id: "objects",
    label: "Life",
    icon: "☕",
    emojis: [
      { ch: "☕", k: "coffee tea cafe" },
      { ch: "🍕", k: "pizza food" },
      { ch: "🍔", k: "burger food" },
      { ch: "🎧", k: "headphones music" },
      { ch: "🎵", k: "music note song" },
      { ch: "🎮", k: "game controller" },
      { ch: "💻", k: "laptop code dev" },
      { ch: "📱", k: "phone mobile" },
      { ch: "📷", k: "camera photo" },
      { ch: "🎬", k: "movie video" },
      { ch: "🎙️", k: "mic voice audio" },
      { ch: "📎", k: "paperclip file attach" },
      { ch: "📁", k: "folder file" },
      { ch: "🌙", k: "moon night" },
      { ch: "☀️", k: "sun day" },
      { ch: "🌧️", k: "rain weather" },
      { ch: "⏰", k: "alarm clock time" },
      { ch: "🏠", k: "home house" },
    ],
  },
];

const RECENT_KEY = "nexus_recent_emojis_v1";

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 12) : [];
  } catch {
    return [];
  }
}

function saveRecent(emoji: string): void {
  try {
    const next = [emoji, ...loadRecent().filter((e) => e !== emoji)].slice(0, 12);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose: () => void;
}

export function EmojiPicker({ onSelect, onClose }: EmojiPickerProps) {
  const [groupId, setGroupId] = useState<string>("smileys");
  const [search, setSearch] = useState("");
  const [recent, setRecent] = useState<string[]>(() => loadRecent());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    // Defer listener one tick so the toggle click doesn't close immediately
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", onDown);
    }, 0);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) {
      return EMOJI_GROUPS.find((g) => g.id === groupId)?.emojis ?? EMOJI_GROUPS[0].emojis;
    }
    const all = EMOJI_GROUPS.flatMap((g) => g.emojis);
    return all.filter((e) => e.k.includes(q) || e.ch === q);
  }, [search, groupId]);

  const handlePick = (ch: string) => {
    saveRecent(ch);
    setRecent(loadRecent());
    onSelect(ch);
  };

  return (
    <div ref={rootRef} className="nx-emoji-popover" role="dialog" aria-label="Emoji picker">
      <div className="nx-emoji-search">
        <Search size={13} strokeWidth={2} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          placeholder="Search emoji..."
          aria-label="Search emoji"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {!search.trim() && (
        <div className="nx-emoji-tabs" role="tablist" aria-label="Emoji categories">
          {EMOJI_GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              role="tab"
              aria-selected={groupId === g.id}
              aria-label={g.label}
              title={g.label}
              className={`nx-emoji-tab ${groupId === g.id ? "is-active" : ""}`}
              onClick={() => setGroupId(g.id)}
            >
              <span>{g.icon}</span>
            </button>
          ))}
        </div>
      )}

      <div className="nx-emoji-scroll">
        {!search.trim() && groupId === "smileys" && recent.length > 0 && (
          <div className="nx-emoji-section">
            <span className="nx-emoji-label">RECENT</span>
            <div className="nx-emoji-grid">
              {recent.map((ch) => (
                <button
                  key={`recent-${ch}`}
                  type="button"
                  className="nx-emoji-cell"
                  onClick={() => handlePick(ch)}
                  aria-label={`Insert ${ch}`}
                >
                  {ch}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="nx-emoji-section">
          <span className="nx-emoji-label">
            {search.trim()
              ? `RESULTS (${filtered.length})`
              : (EMOJI_GROUPS.find((g) => g.id === groupId)?.label ?? "").toUpperCase()}
          </span>
          {filtered.length === 0 ? (
            <p className="nx-emoji-empty">No matching emojis.</p>
          ) : (
            <div className="nx-emoji-grid">
              {filtered.map((item) => (
                <button
                  key={`${groupId}-${item.ch}`}
                  type="button"
                  className="nx-emoji-cell"
                  onClick={() => handlePick(item.ch)}
                  title={item.k.split(" ")[0]}
                  aria-label={`Insert ${item.ch}`}
                >
                  {item.ch}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
