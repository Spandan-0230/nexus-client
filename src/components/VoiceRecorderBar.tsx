import { useEffect, useRef, useState } from "react";
import { ArrowUp, Trash2 } from "lucide-react";

interface VoiceRecorderBarProps {
  onSend: (file: File) => void;
  onCancel: () => void;
  onError: (msg: string) => void;
}

const MAX_RECORD_MS = 5 * 60 * 1000;
const METER_BARS = 18;

function pickAudioMime(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === "undefined") {
    return { mimeType: "", ext: "webm" };
  }
  const candidates = [
    { mimeType: "audio/webm;codecs=opus", ext: "webm" },
    { mimeType: "audio/webm", ext: "webm" },
    { mimeType: "audio/mp4", ext: "m4a" },
    { mimeType: "audio/ogg;codecs=opus", ext: "ogg" },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: "", ext: "webm" };
}

function inferAudioExt(mimeType: string, fallbackExt: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mp4") || lower.includes("m4a") || lower.includes("aac")) return "m4a";
  if (lower.includes("ogg") || lower.includes("opus")) return "ogg";
  if (lower.includes("wav")) return "wav";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("webm")) return "webm";
  return fallbackExt;
}

function formatTimer(ms: number): string {
  const totalSecs = Math.floor(ms / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function VoiceRecorderBar({ onSend, onCancel, onError }: VoiceRecorderBarProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array(METER_BARS).fill(0.18));
  const [ready, setReady] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const actionRef = useRef<"send" | "cancel">("cancel");
  const stoppingRef = useRef(false);
  const startMsRef = useRef<number>(0);
  const mimeRef = useRef<{ mimeType: string; ext: string }>({ mimeType: "audio/webm", ext: "webm" });
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const onSendRef = useRef(onSend);
  const onCancelRef = useRef(onCancel);
  const onErrorRef = useRef(onError);
  onSendRef.current = onSend;
  onCancelRef.current = onCancel;
  onErrorRef.current = onError;

  const cleanupMedia = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  };

  useEffect(() => {
    let cancelled = false;

    const start = async () => {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder === "undefined"
      ) {
        onErrorRef.current("Voice recording is not supported on this device.");
        onCancelRef.current();
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;

        const chosen = pickAudioMime();
        mimeRef.current = chosen;
        const recorder = chosen.mimeType
          ? new MediaRecorder(stream, { mimeType: chosen.mimeType })
          : new MediaRecorder(stream);
        recorderRef.current = recorder;
        chunksRef.current = [];

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
        };

        recorder.onstop = () => {
          stoppingRef.current = false;
          const action = actionRef.current;
          const rawType = chosen.mimeType || recorder.mimeType || "audio/webm";
          const recordedType = rawType.startsWith("video/") ? rawType.replace(/^video\//, "audio/") : rawType;
          const ext = inferAudioExt(recordedType, chosen.ext);
          const blob = new Blob(chunksRef.current, { type: recordedType });
          chunksRef.current = [];
          cleanupMedia();
          if (cancelled) return;
          if (action === "send") {
            if (blob.size > 0) {
              const file = new File(
                [blob],
                `voice-message-${Date.now()}.${ext}`,
                { type: recordedType }
              );
              onSendRef.current(file);
            } else {
              onErrorRef.current("Voice note was empty. Please try recording again.");
              onCancelRef.current();
            }
          } else {
            onCancelRef.current();
          }
        };

        for (const track of stream.getTracks()) {
          track.onended = () => {
            if (cancelled || stoppingRef.current) return;
            if (recorder.state === "recording") {
              stoppingRef.current = true;
              actionRef.current = "cancel";
              onErrorRef.current("Microphone disconnected. Recording was cancelled.");
              try {
                recorder.stop();
              } catch {
                stoppingRef.current = false;
                cleanupMedia();
                onCancelRef.current();
              }
            }
          };
        }

        // Live level meter via Web Audio AnalyserNode (optional; degrades gracefully)
        try {
          const ctx = new AudioContext();
          audioCtxRef.current = ctx;
          if (ctx.state === "suspended") {
            void ctx.resume().catch(() => undefined);
          }
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          src.connect(analyser);
          const buf = new Uint8Array(analyser.frequencyBinCount);
          let lastSample = 0;
          const tick = (now: number) => {
            if (cancelled) return;
            if (now - lastSample > 65) {
              lastSample = now;
              analyser.getByteFrequencyData(buf);
              let sum = 0;
              for (let i = 0; i < buf.length; i += 1) sum += buf[i];
              const avg = sum / Math.max(1, buf.length * 255);
              const val = Math.min(1, Math.max(0.16, avg * 2.8));
              setLevels((prev) => [...prev.slice(1), val]);
            }
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        } catch {
          // AudioContext unavailable; timer still works
        }

        recorder.start(200);
        startMsRef.current = Date.now();
        setReady(true);
      } catch (err) {
        cleanupMedia();
        if (cancelled) return;
        const msg =
          err instanceof DOMException && err.name === "NotAllowedError"
            ? "Microphone permission was denied."
            : "Could not access microphone.";
        onErrorRef.current(msg);
        onCancelRef.current();
      }
    };

    void start();

    const interval = window.setInterval(() => {
      if (!startMsRef.current) return;
      const ms = Date.now() - startMsRef.current;
      setElapsedMs(ms);
      if (ms >= MAX_RECORD_MS && recorderRef.current?.state === "recording" && !stoppingRef.current) {
        stoppingRef.current = true;
        actionRef.current = "send";
        try {
          recorderRef.current.stop();
        } catch {
          stoppingRef.current = false;
        }
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        actionRef.current = "cancel";
        try {
          recorderRef.current.stop();
        } catch {
          cleanupMedia();
        }
      } else {
        cleanupMedia();
      }
    };
  }, []);

  const handleDiscard = () => {
    if (stoppingRef.current) return;
    actionRef.current = "cancel";
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      stoppingRef.current = true;
      try {
        recorderRef.current.stop();
      } catch {
        stoppingRef.current = false;
        cleanupMedia();
        onCancelRef.current();
      }
    } else {
      cleanupMedia();
      onCancelRef.current();
    }
  };

  const handleFinishSend = () => {
    if (stoppingRef.current) return;
    actionRef.current = "send";
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      stoppingRef.current = true;
      try {
        recorderRef.current.stop();
      } catch {
        stoppingRef.current = false;
        cleanupMedia();
        onErrorRef.current("Could not finish recording.");
        onCancelRef.current();
      }
    }
  };

  return (
    <div className="nx-rec-bar" role="region" aria-label="Recording voice message">
      <button
        type="button"
        className="nx-composer-icon-btn nx-rec-cancel"
        aria-label="Discard voice message"
        title="Discard"
        onClick={handleDiscard}
      >
        <Trash2 size={15} strokeWidth={1.9} />
      </button>

      <div className="nx-rec-status">
        <span className="nx-rec-dot" aria-hidden="true" />
        <span className="nx-rec-timer">{formatTimer(elapsedMs)}</span>
      </div>

      <div className="nx-rec-meter" aria-hidden="true">
        {levels.map((lvl, idx) => (
          <span
            key={idx}
            className="nx-rec-bar-tick"
            style={{ height: `${Math.round(lvl * 100)}%` }}
          />
        ))}
      </div>

      <button
        type="button"
        className="dash-dm-send-btn"
        disabled={!ready}
        aria-label="Send voice message"
        title="Send voice message"
        onClick={handleFinishSend}
      >
        <ArrowUp size={15} strokeWidth={2.4} />
      </button>
    </div>
  );
}
