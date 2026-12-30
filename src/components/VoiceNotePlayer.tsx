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
// Ensures playing one voice note automatically pauses any other playing note.
let activeVoiceAudio: HTMLAudioElement | null = null;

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
  const draggingRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState<number>(1);
  const [loadError, setLoadError] = useState(false);

  const bars = useMemo(() => buildDeterministicBars(name), [name]);
  const isVoiceNote = /^voice[-_ ]?(message|note)/i.test(name);

  useEffect(() => {
    const audio = audioRef.current;
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setLoadError(false);
    if (!audio) return;
    let probingInfinity = false;
    let probeTimer: number | null = null;
    let disposed = false;
    const onTime = () => {
      if (probingInfinity) {
        probingInfinity = false;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDuration(audio.duration);
        }
        audio.currentTime = 0;
        setCurrentTime(0);
        return;
      }
      if (!draggingRef.current) {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDuration(audio.duration);
        }
        setCurrentTime(audio.currentTime || 0);
      }
    };
    const onMeta = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      } else if (audio.duration === Infinity && !probingInfinity && !disposed && audio.paused) {
        // Chromium/WebView2 MediaRecorder WebM blobs report Infinity until a seek resolves length.
        probingInfinity = true;
        try {
          audio.currentTime = 1e101;
          probeTimer = window.setTimeout(() => {
            probeTimer = null;
            if (probingInfinity && !disposed) {
              probingInfinity = false;
              if (audio.paused) {
                try {
                  audio.currentTime = 0;
                } catch {
                  // ignore seek error
                }
              }
            }
          }, 1500);
        } catch {
          probingInfinity = false;
        }
      }
    };
    if (audio.readyState >= 1) {
      onMeta();
    }
    const onEnd = () => {
      if (probingInfinity) return;
      setPlaying(false);
      setCurrentTime(0);
    };
    const onPause = () => {
      setPlaying(false);
      if (activeVoiceAudio === audio) activeVoiceAudio = null;
    };
    const onPlay = () => {
      if (probingInfinity) {
        probingInfinity = false;
        try {
          audio.currentTime = 0;
        } catch {
          // ignore seek error
        }
      }
      if (activeVoiceAudio && activeVoiceAudio !== audio) {
        activeVoiceAudio.pause();
      }
      activeVoiceAudio = audio;
      setLoadError(false);
      setPlaying(true);
    };
    const onError = () => {
      if (disposed) return;
      probingInfinity = false;
      setPlaying(false);
      setLoadError(true);
      if (activeVoiceAudio === audio) activeVoiceAudio = null;
    };

    audio.addEventListener("timeupdate", onTime);
    audio.addEventListener("loadedmetadata", onMeta);
    audio.addEventListener("durationchange", onMeta);
    audio.addEventListener("ended", onEnd);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("play", onPlay);
    audio.addEventListener("error", onError);
    return () => {
      disposed = true;
      if (probeTimer !== null) {
        window.clearTimeout(probeTimer);
        probeTimer = null;
      }
      audio.pause();
      if (activeVoiceAudio === audio) activeVoiceAudio = null;
      audio.removeEventListener("timeupdate", onTime);
      audio.removeEventListener("loadedmetadata", onMeta);
      audio.removeEventListener("durationchange", onMeta);
      audio.removeEventListener("ended", onEnd);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("error", onError);
    };
  }, [src]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio) audio.playbackRate = speed;
  }, [speed]);

  const cycleSpeed = () => {
    setSpeed((prev) => {
      const idx = SPEED_OPTIONS.indexOf(prev as (typeof SPEED_OPTIONS)[number]);
      return SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    });
  };

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || loadError) return;
    if (playing) {
      audio.pause();
    } else {
      audio.playbackRate = speed;
      void audio.play().catch(() => {
        setPlaying(false);
        setLoadError(true);
      });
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

  const handleWavePointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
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
    } else if (e.key === "Home") {
      e.preventDefault();
      audio.currentTime = 0;
      setCurrentTime(0);
    } else if (e.key === "End") {
      e.preventDefault();
      audio.currentTime = duration;
      setCurrentTime(duration);
    }
  };

  const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - progress);
  const displayTitle = isVoiceNote ? "Voice note" : name;
  const displayTime = loadError
    ? "Unavailable"
    : playing || currentTime > 0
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
        disabled={loadError}
        aria-label={loadError ? "Audio could not be played" : playing ? "Pause audio" : "Play audio"}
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
            {loadError ? "Could not play audio" : displayTitle}
          </span>
          <div className="nx-voice-controls-right">
            <span className="nx-voice-time">{displayTime}</span>
            <button
              type="button"
              className="nx-voice-speed-pill"
              aria-label={`Playback speed ${speed}x, click to change`}
              title="Click to cycle playback speed"
              onClick={cycleSpeed}
            >
              {speed}x
            </button>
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
          tabIndex={loadError ? -1 : 0}
          onPointerDown={loadError ? undefined : handleWavePointerDown}
          onPointerMove={loadError ? undefined : handleWavePointerMove}
          onPointerUp={loadError ? undefined : handleWavePointerUp}
          onPointerCancel={handleWavePointerCancel}
          onLostPointerCapture={handleWavePointerCancel}
          onKeyDown={loadError ? undefined : handleKeyDown}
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
