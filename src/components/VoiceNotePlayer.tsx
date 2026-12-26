import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Download, Pause, Play } from "lucide-react";

interface VoiceNotePlayerProps {
  src: string;
  name: string;
  sizeLabel: string;
  onDownload: () => void;
}

const BAR_COUNT = 26;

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
    bars.push(0.24 + norm * 0.72);
  }
  return bars;
}

export function VoiceNotePlayer({ src, name, sizeLabel, onDownload }: VoiceNotePlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const bars = useMemo(() => buildDeterministicBars(name), [name]);
  const isVoiceNote = /^voice[-_ ]?(message|note)/i.test(name);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onTime = () => setCurrentTime(audio.currentTime || 0);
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

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
    } else {
      void audio.play().catch(() => setPlaying(false));
    }
  };

  const handleSeek = (e: MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(duration) || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    audio.currentTime = ratio * duration;
    setCurrentTime(audio.currentTime);
  };

  const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;

  return (
    <div className="nx-voice-card">
      <audio ref={audioRef} src={src} preload="metadata" hidden />
      <button
        type="button"
        className="nx-voice-play"
        aria-label={playing ? "Pause audio" : "Play audio"}
        onClick={togglePlay}
      >
        {playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" style={{ marginLeft: 1 }} />}
      </button>

      <div className="nx-voice-body">
        <div
          className="nx-voice-wave"
          role="slider"
          aria-label="Audio playback progress"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          tabIndex={0}
          onClick={handleSeek}
          onKeyDown={(e) => {
            const audio = audioRef.current;
            if (!audio || !duration) return;
            if (e.key === "ArrowRight") audio.currentTime = Math.min(duration, audio.currentTime + 3);
            if (e.key === "ArrowLeft") audio.currentTime = Math.max(0, audio.currentTime - 3);
          }}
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
        <div className="nx-voice-meta">
          <span className="nx-voice-label">
            {isVoiceNote ? "Voice message" : name}
          </span>
          <span className="nx-voice-time">
            {playing || currentTime > 0 ? formatSecs(currentTime) : duration > 0 ? formatSecs(duration) : sizeLabel}
          </span>
        </div>
      </div>

      <button
        type="button"
        className="att-action-btn"
        title="Download"
        aria-label={`Download ${name}`}
        onClick={onDownload}
      >
        <Download size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
