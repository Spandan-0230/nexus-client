import { useEffect, useMemo, useRef, useState } from "react";
import { Clock, Search } from "lucide-react";
import { registerLogoutHook } from "../services/authBridge";

interface EmojiItem {
  ch: string;
  k: string;
}

interface EmojiGroup {
  id: string;
  label: string;
  emojis: EmojiItem[];
}

const EMOJI_GROUPS: EmojiGroup[] = [
  {
    id: "smileys",
    label: "Smileys",
    emojis: [
      // Row 1 (Image 1)
      { ch: "😀", k: "grinning happy smile" },
      { ch: "😃", k: "grinning big eyes happy" },
      { ch: "😄", k: "grinning smiling eyes" },
      { ch: "😁", k: "beaming grin teeth" },
      { ch: "😆", k: "squinting laughing xd" },
      { ch: "😅", k: "sweat smile relief nervous" },
      { ch: "😂", k: "joy tears laugh lol" },
      { ch: "🤣", k: "rofl rolling floor laugh" },
      { ch: "🥲", k: "smiling tear happy sad" },
      { ch: "🥹", k: "holding back tears touched" },
      { ch: "😊", k: "blush smiling eyes warm" },
      { ch: "😇", k: "halo angel innocent" },
      { ch: "🙂", k: "slightly smiling ok" },
      { ch: "🙃", k: "upside down sarcasm" },
      { ch: "😉", k: "wink playful" },
      { ch: "😌", k: "relieved calm peaceful" },
      // Row 2
      { ch: "😍", k: "heart eyes love" },
      { ch: "🥰", k: "smiling hearts adore love" },
      { ch: "😘", k: "blowing kiss love" },
      { ch: "😗", k: "kissing" },
      { ch: "😙", k: "kissing smiling eyes" },
      { ch: "😚", k: "kissing closed eyes" },
      { ch: "😋", k: "savoring food yum tongue" },
      { ch: "😛", k: "tongue out" },
      { ch: "😝", k: "squinting tongue playful" },
      { ch: "😜", k: "winking tongue crazy" },
      { ch: "🤪", k: "zany goofy silly" },
      { ch: "🤨", k: "raised eyebrow suspect" },
      { ch: "🧐", k: "monocle inspect curious" },
      { ch: "🤓", k: "nerd glasses geek" },
      { ch: "😎", k: "sunglasses cool shades" },
      { ch: "🥸", k: "disguised face mustache glasses" },
      // Row 3
      { ch: "🤩", k: "star struck amazed" },
      { ch: "🥳", k: "partying celebrate birthday" },
      { ch: "😏", k: "smirk sly" },
      { ch: "😒", k: "unamused annoyed meh" },
      { ch: "😞", k: "disappointed sad" },
      { ch: "😔", k: "pensive sorry sad" },
      { ch: "😟", k: "worried anxious" },
      { ch: "😕", k: "confused" },
      { ch: "🙁", k: "slightly frowning sad" },
      { ch: "☹️", k: "frowning sad" },
      { ch: "😣", k: "persevering struggle" },
      { ch: "😖", k: "confounded stressed" },
      { ch: "😫", k: "tired exhausted" },
      { ch: "😩", k: "weary whine" },
      { ch: "🥺", k: "pleading puppy eyes" },
      // Row 4
      { ch: "😢", k: "crying tear sad" },
      { ch: "😭", k: "loudly crying sob" },
      { ch: "😤", k: "steam nose huff proud" },
      { ch: "😠", k: "angry mad" },
      { ch: "😡", k: "enraged pouting red mad" },
      { ch: "🤬", k: "cursing symbols swearing" },
      { ch: "🤯", k: "exploding head mind blown" },
      { ch: "😳", k: "flushed blush shocked" },
      { ch: "🥵", k: "hot sweating heat" },
      { ch: "🥶", k: "cold freezing blue" },
      { ch: "😱", k: "screaming fear shocked" },
      { ch: "😨", k: "fearful scared" },
      { ch: "😰", k: "anxious sweat nervous" },
      { ch: "😥", k: "sad relieved" },
      { ch: "😓", k: "downcast sweat" },
      { ch: "🫣", k: "peeking eye shy" },
      // Row 5
      { ch: "🫡", k: "saluting respect sir" },
      { ch: "🤔", k: "thinking hmm" },
      { ch: "🤭", k: "hand over mouth giggle" },
      { ch: "🫢", k: "open eyes hand over mouth gasp" },
      { ch: "🤫", k: "shushing quiet secret" },
      { ch: "🤥", k: "lying pinocchio nose" },
      { ch: "🫥", k: "dotted line invisible" },
      { ch: "😶‍🌫️", k: "clouds fog" },
      { ch: "😐", k: "neutral blank" },
      { ch: "😑", k: "expressionless deadpan" },
      { ch: "😬", k: "grimacing awkward" },
      { ch: "😮‍💨", k: "exhaling sigh relief" },
      { ch: "🫠", k: "melting hot" },
      { ch: "🙄", k: "rolling eyes" },
      { ch: "😯", k: "hushed surprised" },
      { ch: "😦", k: "frowning open mouth" },
      { ch: "😧", k: "anguished" },
      // Row 6
      { ch: "😮", k: "open mouth wow" },
      { ch: "😲", k: "astonished shocked" },
      { ch: "🥱", k: "yawning sleepy" },
      { ch: "😴", k: "sleeping zzz" },
      { ch: "😪", k: "sleepy snot" },
      { ch: "🤤", k: "drooling yum" },
      { ch: "😵", k: "knocked out dizzy" },
      { ch: "😵‍💫", k: "spiral eyes dizzy" },
      { ch: "🤐", k: "zipper mouth secret" },
      { ch: "🥴", k: "woozy dizzy tipsy" },
      { ch: "🤢", k: "nauseated sick green" },
      { ch: "🤮", k: "vomiting sick barf" },
      { ch: "🤧", k: "sneezing tissue sick" },
      { ch: "😷", k: "medical mask sick" },
      { ch: "🤒", k: "thermometer fever sick" },
      // Row 7
      { ch: "🤕", k: "bandage hurt head" },
      { ch: "🤑", k: "money mouth rich cash" },
      { ch: "🤠", k: "cowboy hat" },
      { ch: "😈", k: "smiling devil horns" },
      { ch: "👿", k: "angry devil imp" },
      { ch: "👹", k: "ogre monster" },
      { ch: "🤡", k: "clown" },
      { ch: "💩", k: "poop pile" },
      { ch: "👻", k: "ghost spooky" },
      { ch: "💀", k: "skull dead lol" },
      { ch: "☠️", k: "skull crossbones danger" },
      { ch: "👽", k: "alien ufo" },
      { ch: "👾", k: "alien monster space invader" },
      { ch: "🤖", k: "robot bot ai" },
      { ch: "🎃", k: "pumpkin halloween jack" },
      // Cats
      { ch: "😺", k: "grinning cat" },
      { ch: "😸", k: "grinning cat smiling eyes" },
      { ch: "😹", k: "cat joy tears" },
      { ch: "😻", k: "heart eyes cat love" },
      { ch: "😼", k: "wry smile cat smirk" },
      { ch: "😽", k: "kissing cat" },
      { ch: "🙀", k: "weary shocked cat" },
      { ch: "😿", k: "crying cat" },
      { ch: "😾", k: "pouting angry cat" },
      { ch: "🤗", k: "hugging warm hug" },
    ],
  },
  {
    id: "gestures",
    label: "Gestures",
    emojis: [
      // Row 1 (Image 2)
      { ch: "👋", k: "waving hand hi hello bye" },
      { ch: "🤚", k: "raised back hand stop" },
      { ch: "🖐️", k: "splayed hand five" },
      { ch: "✋", k: "raised hand stop high five" },
      { ch: "🖖", k: "vulcan salute spock" },
      { ch: "👌", k: "ok hand perfect nice" },
      { ch: "🤌", k: "pinched fingers italian chef" },
      { ch: "🤏", k: "pinching small tiny" },
      { ch: "✌️", k: "victory peace two" },
      { ch: "🤞", k: "crossed fingers luck" },
      { ch: "🫰", k: "finger heart korean love" },
      { ch: "🤟", k: "love you gesture" },
      { ch: "🤘", k: "sign of horns rock metal" },
      { ch: "🤙", k: "call me shaka" },
      { ch: "🫵", k: "pointing at viewer you" },
      { ch: "🫱", k: "rightwards hand" },
      { ch: "🫲", k: "leftwards hand" },
      // Row 2
      { ch: "🫸", k: "rightwards pushing hand" },
      { ch: "🫷", k: "leftwards pushing hand" },
      { ch: "🫳", k: "palm down hand" },
      { ch: "🫴", k: "palm up hand" },
      { ch: "👈", k: "pointing left" },
      { ch: "👉", k: "pointing right" },
      { ch: "👆", k: "pointing up backhand" },
      { ch: "🖕", k: "middle finger" },
      { ch: "👇", k: "pointing down" },
      { ch: "☝️", k: "index pointing up one" },
      { ch: "👍", k: "thumbs up yes ok good" },
      { ch: "👎", k: "thumbs down no bad" },
      { ch: "✊", k: "raised fist power" },
      { ch: "👊", k: "oncoming fist punch bump" },
      { ch: "🤛", k: "left facing fist bump" },
      { ch: "🤜", k: "right facing fist bump" },
      { ch: "👏", k: "clapping hands applause" },
      // Row 3
      { ch: "🫶", k: "heart hands love" },
      { ch: "🙌", k: "raising hands yay celebrate" },
      { ch: "👐", k: "open hands" },
      { ch: "🤲", k: "palms up together" },
      { ch: "🤝", k: "handshake deal agree" },
      { ch: "🙏", k: "folded hands please thanks pray" },
      { ch: "✍️", k: "writing hand note" },
      { ch: "💅", k: "nail polish sass" },
      { ch: "🤳", k: "selfie phone" },
      { ch: "💪", k: "flexed biceps strong muscle" },
      { ch: "🦾", k: "mechanical arm prosthetic" },
      { ch: "🦵", k: "leg" },
      { ch: "🦿", k: "mechanical leg prosthetic" },
      { ch: "🦶", k: "foot" },
      { ch: "👣", k: "footprints steps" },
      { ch: "🫆", k: "fingerprint identity" },
      { ch: "👂", k: "ear listen" },
      // Row 4
      { ch: "🦻", k: "ear hearing aid" },
      { ch: "👃", k: "nose smell" },
      { ch: "🫀", k: "anatomical heart pulse" },
      { ch: "🫁", k: "lungs breathe" },
      { ch: "🧠", k: "brain smart think" },
      { ch: "🦷", k: "tooth dentist" },
      { ch: "🦴", k: "bone skeleton" },
      { ch: "👀", k: "eyes look watch" },
      { ch: "👁️", k: "eye see" },
      { ch: "👅", k: "tongue taste" },
      { ch: "👄", k: "mouth lips" },
      { ch: "🫦", k: "biting lip nervous" },
      { ch: "💋", k: "kiss mark lipstick" },
      { ch: "🩸", k: "blood drop" },
    ],
  },
  {
    id: "symbols",
    label: "Symbols",
    emojis: [
      { ch: "❤️", k: "red heart love" },
      { ch: "🖤", k: "black heart dark" },
      { ch: "🤍", k: "white heart pure" },
      { ch: "💙", k: "blue heart" },
      { ch: "💜", k: "purple heart" },
      { ch: "💛", k: "yellow heart" },
      { ch: "💚", k: "green heart" },
      { ch: "🧡", k: "orange heart" },
      { ch: "🩷", k: "pink heart" },
      { ch: "💔", k: "broken heart sad" },
      { ch: "❤️‍🔥", k: "heart on fire passion" },
      { ch: "💖", k: "sparkling heart" },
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
      { ch: "💬", k: "speech bubble chat" },
      { ch: "🔔", k: "bell notification" },
      { ch: "💢", k: "anger symbol" },
      { ch: "💫", k: "dizzy star" },
    ],
  },
  {
    id: "life",
    label: "Life",
    emojis: [
      { ch: "☕", k: "coffee tea cafe" },
      { ch: "🍵", k: "matcha tea" },
      { ch: "🍕", k: "pizza food" },
      { ch: "🍔", k: "burger food" },
      { ch: "🍟", k: "fries food" },
      { ch: "🍜", k: "ramen noodles" },
      { ch: "🍰", k: "cake dessert" },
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
      { ch: "✈️", k: "airplane travel" },
      { ch: "🏆", k: "trophy win" },
    ],
  },
];

const RECENT_KEY = "nexus_recent_emojis_v1";

function getRecentKey(uid?: string): string {
  return uid ? `${RECENT_KEY}:${uid}` : RECENT_KEY;
}

function loadRecent(uid?: string): string[] {
  try {
    const raw = localStorage.getItem(getRecentKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string").slice(0, 24)
      : [];
  } catch {
    return [];
  }
}

function saveRecent(emoji: string, uid?: string): void {
  try {
    const next = [emoji, ...loadRecent(uid).filter((e) => e !== emoji)].slice(0, 24);
    localStorage.setItem(getRecentKey(uid), JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function isAndroidOrTouchDevice(): boolean {
  if (typeof window === "undefined") return false;
  if ((window as unknown as { NexusAndroidAuth?: unknown }).NexusAndroidAuth) return true;
  if (typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)) return true;
  return Boolean(window.matchMedia?.("(pointer: coarse)").matches);
}

registerLogoutHook((uid) => {
  try {
    if (uid) localStorage.removeItem(getRecentKey(uid));
    localStorage.removeItem(RECENT_KEY);
  } catch {
    // ignore storage errors
  }
});

interface EmojiPickerProps {
  uid?: string;
  onSelect: (emoji: string) => void;
  onClose: () => void;
}

export function EmojiPicker({ uid, onSelect, onClose }: EmojiPickerProps) {
  const [recent, setRecent] = useState<string[]>(() => loadRecent(uid));
  // Default to "recent" when user has used emojis before; otherwise open first category ("smileys")
  const [groupId, setGroupId] = useState<string>(() =>
    loadRecent(uid).length > 0 ? "recent" : EMOJI_GROUPS[0].id
  );
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const items = loadRecent(uid);
    setRecent(items);
    setGroupId((prev) => {
      if (prev === "recent" && items.length === 0) return EMOJI_GROUPS[0].id;
      return prev;
    });
  }, [uid]);

  useEffect(() => {
    if (!isAndroidOrTouchDevice()) {
      inputRef.current?.focus();
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", onDown);
    }, 0);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) {
      if (groupId === "recent") {
        return recent.map((ch) => ({ ch, k: ch }));
      }
      return EMOJI_GROUPS.find((g) => g.id === groupId)?.emojis ?? EMOJI_GROUPS[0].emojis;
    }
    const all = EMOJI_GROUPS.flatMap((g) => g.emojis);
    return all.filter((e) => e.k.includes(q) || e.ch === q);
  }, [search, groupId, recent]);

  const handlePick = (ch: string) => {
    saveRecent(ch, uid);
    setRecent(loadRecent(uid));
    onSelect(ch);
  };

  const activeTitle = search.trim()
    ? `RESULTS (${filtered.length})`
    : groupId === "recent"
      ? "RECENT"
      : (EMOJI_GROUPS.find((g) => g.id === groupId)?.label ?? "").toUpperCase();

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
          <button
            type="button"
            role="tab"
            aria-selected={groupId === "recent"}
            aria-label="Recent emojis"
            title="Recent"
            className={`nx-emoji-tab nx-emoji-tab--icon ${groupId === "recent" ? "is-active" : ""}`}
            onClick={() => setGroupId("recent")}
          >
            <Clock size={13.5} strokeWidth={2} />
          </button>
          {EMOJI_GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              role="tab"
              aria-selected={groupId === g.id}
              className={`nx-emoji-tab nx-emoji-tab--text ${groupId === g.id ? "is-active" : ""}`}
              onClick={() => setGroupId(g.id)}
            >
              {g.label}
            </button>
          ))}
        </div>
      )}

      <div className="nx-emoji-scroll">
        <div className="nx-emoji-section">
          <span className="nx-emoji-label">{activeTitle}</span>
          {filtered.length === 0 ? (
            <p className="nx-emoji-empty">
              {groupId === "recent" && !search.trim()
                ? "No recently used emojis yet."
                : "No matching emojis."}
            </p>
          ) : (
            <div className="nx-emoji-grid">
              {filtered.map((item, idx) => (
                <button
                  key={`${groupId}-${item.ch}-${idx}`}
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
