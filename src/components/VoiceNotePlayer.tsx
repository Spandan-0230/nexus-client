import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Download, Pause, Play } from "lucide-react";

interface VoiceNotePlayerProps {
  src: string;
  name: string;
  sizeLabel: string;
  onDownload: () => void;
}

const BAR_COUNT = 28;
const SPEED_OPTIONS = [1, 1.2, 1.5, 1.7, 2] as const;
const RING_RADIUS = 17;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatSecs(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "0:00";
  const whole = Math.floor(secs);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function buildDeterministicBars(seed: string): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < BAR_COUNT; i += 1) {
    h ^= i + 17;
    h = Math.imul(h, 16777619);
    const norm = ((h >>> 0) % 1000) / 1000;
    bars.push(0.22 + norm * 0.78);
  }
  return bars;
}

export function VoiceNotePlayer({ src, name, sizeLabel, onDownload }: VoiceNotePlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveRef = useRef<HTMLDivElement | null>(null);
  const speedWrapRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState<number>(1);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);

  const bars = useMemo(() => buildDeterministicBars(name), [name]);
  const isVoiceNote = /^voice[-_ ]?(message|note)/i.test(name);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onTime = () => {
      if (!draggingRef.current) setCurrentTime(audio.currentTime || 0);
    };
    const onMeta = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
    };
    const onEnd = () => {
      setPlaying(false);
      setCurrentTime(0);
    };
    const onPause = () => setPlaying(false);
    const onPlay = () => setPlaying(true);

    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("loadedmetadata", onMeta);
    audio.addEventListener("durationchange", onMeta);
    audio.addEventListener("ended", onEnd);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("play", onPlay);
    return () => {
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("loadedmetadata", onMeta);
      audio.removeEventListener("durationchange", onMeta);
      audio.removeEventListener("ended", onEnd);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("play", onPlay);
    };
  }, [src]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio) audio.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    if (!speedMenuOpen) return;
    const handleOutside = (e: globalThis.MouseEvent) => {
      if (speedWrapRef.current && !speedWrapRef.current.contains(e.target as Node)) {
        setSpeedMenuOpen(false);
      }
    };
    const handleEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setSpeedMenuOpen(false);
    };
    window.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [speedMenuOpen]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
    } else {
      audio.playbackRate = speed;
      void audio.play().catch(() => setPlaying(false));
    }
  };

  const seekToClientX = useCallback(
    (clientX: number) => {
      const audio = audioRef.current;
      const wave = waveRef.current;
      if (!audio || !wave || !Number.isFinite(duration) || duration <= 0) return;
      const rect = wave.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const target = ratio * duration;
      audio.currentTime = target;
      setCurrentTime(target);
    },
    [duration]
  );

  const handleWavePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    draggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    seekToClientX(e.clientX);
  };

  const handleWavePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    e.stopPropagation();
    seekToClientX(e.clientX);
  };

  const handleWavePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    seekToClientX(e.clientX);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      audio.currentTime = Math.min(duration, audio.currentTime + 3);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      audio.currentTime = Math.max(0, audio.currentTime - 3);
    }
  };

  const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - progress);
  const displayTitle = isVoiceNote ? "Voice note" : name;
  const displayTime =
    playing || currentTime > 0
      ? formatSecs(currentTime)
      : duration > 0
        ? formatSecs(duration)
        : sizeLabel;

  return (
    <div className="nx-voice-card" data-no-gesture="true">
      <audio ref={audioRef} src={src} preload="metadata" hidden />
      <span className="nx-voice-accent" aria-hidden="true" />

      <button
        type="button"
        className="nx-voice-play-ring"
        aria-label={playing ? "Pause audio" : "Play audio"}
        onClick={togglePlay}
      >
        <svg className="nx-voice-ring-svg" viewBox="0 0 40 40" aria-hidden="true">
          <circle
            className="nx-voice-ring-track"
            cx="20"
            cy="20"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2"
          />
          <circle
            className="nx-voice-ring-fill"
            cx="20"
            cy="20"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
          />
        </svg>
        <span className="nx-voice-ring-icon">
          {playing ? (
            <Pause size={12.5} fill="currentColor" strokeWidth={0} />
          ) : (
            <Play size={12.5} fill="currentColor" strokeWidth={0} style={{ marginLeft: 1.5 }} />
          )}
        </span>
      </button>

      <div className="nx-voice-body">
        <div className="nx-voice-head">
          <span className="nx-voice-label" title={displayTitle}>
            {displayTitle}
          </span>
          <div className="nx-voice-controls-right">
            <span className="nx-voice-time">{displayTime}</span>
            <div className="nx-voice-speed-wrap" ref={speedWrapRef}>
              <button
                type="button"
                className="nx-voice-speed-pill"
                aria-label={`Playback speed ${speed}x`}
                aria-expanded={speedMenuOpen}
                aria-haspopup="menu"
                onClick={() => setSpeedMenuOpen((v) => !v)}
              >
                {speed}x
              </button>
              {speedMenuOpen && (
                <div className="nx-voice-speed-menu" role="menu" aria-label="Playback speed">
                  {SPEED_OPTIONS.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      role="menuitem"
                      className={`nx-voice-speed-opt ${speed === opt ? "is-active" : ""}`}
                      onClick={() => {
                        setSpeed(opt);
                        setSpeedMenuOpen(false);
                      }}
                    >
                      {opt}x
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <div
          ref={waveRef}
          className="nx-voice-wave"
          role="slider"
          aria-label="Audio playback progress"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onPointerDown={handleWavePointerDown}
          onPointerMove={handleWavePointerMove}
          onPointerUp={handleWavePointerUp}
          onPointerCancel={handleWavePointerUp}
          onKeyDown={handleKeyDown}
        >
          {bars.map((height, i) => {
            const barPct = (i + 0.5) / bars.length;
            const active = barPct <= progress;
            return (
              <span
                key={i}
                className={`nx-voice-bar ${active ? "is-active" : ""}`}
                style={{ height: `${Math.round(height * 100)}%` }}
              />
            );
          })}
        </div>
      </div>

      <button
        type="button"
        className="nx-voice-dl-btn"
        title="Download"
        aria-label={`Download ${name}`}
        onClick={onDownload}
      >
        <Download size={14} strokeWidth={1.9} />
      </button>
    </div>
  );
}
