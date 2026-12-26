import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import jsQR from "jsqr";
import { Check, Image as ImageIcon, Loader2, Settings, X, Zap, ZapOff } from "lucide-react";
import { approveQrSession } from "../services/authBridge";

interface QrScannerModalProps {
  onClose: () => void;
  onApproved: (deviceLabel: string) => void;
}

function parseQrPayload(raw: string): { sessionId: string; secret: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    const s = url.searchParams.get("s") || "";
    const k = url.searchParams.get("k") || "";
    if (/^[a-f0-9]{32}$/.test(s) && k.length >= 32 && k.length <= 128) {
      return { sessionId: s, secret: k };
    }
  } catch {
    // ignore malformed QR string
  }
  return null;
}

export function QrScannerModal({ onClose, onApproved }: QrScannerModalProps) {
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [status, setStatus] = useState<"scanning" | "approving" | "approved" | "error">("scanning");
  const [statusText, setStatusText] = useState("Scan QR code");
  const [camUnavailable, setCamUnavailable] = useState(false);
  const [manualInputOpen, setManualInputOpen] = useState(false);
  const [manualPayload, setManualPayload] = useState("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const handlingRef = useRef(false);
  const closedRef = useRef(false);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  }, []);

  const handleDecoded = useCallback(
    async (rawText: string) => {
      if (handlingRef.current || closedRef.current) return;
      const parsed = parseQrPayload(rawText);
      if (!parsed) {
        setStatus("error");
        setStatusText("Not a valid Nexus QR code");
        window.setTimeout(() => {
          if (!closedRef.current) {
            setStatus("scanning");
            setStatusText("Scan QR code");
          }
        }, 1600);
        return;
      }

      handlingRef.current = true;
      navigator.vibrate?.(35);
      setStatus("approving");
      setStatusText("Signing in device…");
      try {
        const res = await approveQrSession(parsed.sessionId, parsed.secret);
        if (closedRef.current) return;
        stopStream();
        setStatus("approved");
        setStatusText(`Logged in ${res.deviceLabel}`);
        window.setTimeout(() => {
          if (!closedRef.current) onApproved(res.deviceLabel);
        }, 650);
      } catch (err) {
        if (closedRef.current) return;
        setStatus("error");
        setStatusText(err instanceof Error ? err.message : "Could not verify QR code");
        window.setTimeout(() => {
          if (!closedRef.current) {
            handlingRef.current = false;
            setStatus("scanning");
            setStatusText("Scan QR code");
          }
        }, 2000);
      }
    },
    [onApproved, stopStream]
  );

  useEffect(() => {
    closedRef.current = false;
    let scanTimer: number | null = null;
    let cancelled = false;

    const startCamera = async () => {
      stopStream();
      setTorchOn(false);
      setTorchSupported(false);
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        setCamUnavailable(true);
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (cancelled) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        streamRef.current = stream;
        setCamUnavailable(false);
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        const track = stream.getVideoTracks()[0];
        const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
        setTorchSupported(Boolean(caps.torch));

        const NativeDetector = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => {
              detect: (src: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
            };
          }
        ).BarcodeDetector;
        const detector = NativeDetector ? new NativeDetector({ formats: ["qr_code"] }) : null;

        scanTimer = window.setInterval(() => {
          if (cancelled || handlingRef.current) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (!v || !c || v.readyState < 2 || v.videoWidth === 0) return;

          if (detector) {
            void detector
              .detect(v)
              .then((codes) => {
                const raw = codes?.[0]?.rawValue;
                if (raw) void handleDecoded(raw);
              })
              .catch(() => undefined);
            return;
          }

          const targetW = Math.min(640, v.videoWidth);
          const scale = targetW / v.videoWidth;
          c.width = targetW;
          c.height = Math.round(v.videoHeight * scale);
          const ctx = c.getContext("2d", { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(v, 0, 0, c.width, c.height);
          const img = ctx.getImageData(0, 0, c.width, c.height);
          const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
          if (code?.data) {
            void handleDecoded(code.data);
          }
        }, 120);
      } catch {
        if (!cancelled) setCamUnavailable(true);
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      closedRef.current = true;
      if (scanTimer !== null) window.clearInterval(scanTimer);
      stopStream();
    };
  }, [facingMode, handleDecoded, stopStream]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      // torch unsupported
    }
  };

  const handlePhotoSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        const ctx = c.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const data = ctx.getImageData(0, 0, c.width, c.height);
        const code = jsQR(data.data, data.width, data.height);
        if (code?.data) {
          void handleDecoded(code.data);
        } else {
          setStatus("error");
          setStatusText("No QR code found in photo");
          window.setTimeout(() => {
            if (!closedRef.current) {
              setStatus("scanning");
              setStatusText("Scan QR code");
            }
          }, 1800);
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  return (
    <div className="qrscan-overlay" role="dialog" aria-modal="true" aria-label="Scan QR code">
      <video ref={videoRef} playsInline muted className="qrscan-video" />
      <canvas ref={canvasRef} hidden />

      <div className="qrscan-backdrop" aria-hidden="true" />

      {/* Top Controls (exact Image 6 layout: X left, flash + settings right) */}
      <div className="qrscan-topbar">
        <button type="button" className="qrscan-icon-btn" aria-label="Close scanner" onClick={onClose}>
          <X size={22} strokeWidth={2} />
        </button>
        <div className="qrscan-top-right">
          <button
            type="button"
            className={`qrscan-icon-btn ${torchOn ? "is-active" : ""}`}
            aria-label={torchOn ? "Turn off flash" : "Turn on flash"}
            disabled={!torchSupported}
            onClick={() => void toggleTorch()}
          >
            {torchOn ? <Zap size={20} strokeWidth={2} /> : <ZapOff size={20} strokeWidth={2} />}
          </button>
          <button
            type="button"
            className="qrscan-icon-btn"
            aria-label="Scanner options"
            onClick={() => {
              if (camUnavailable) setManualInputOpen((p) => !p);
              else setFacingMode((m) => (m === "environment" ? "user" : "environment"));
            }}
          >
            <Settings size={20} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* Center Reticle + Status */}
      <div className="qrscan-center">
        <div className={`qrscan-reticle ${status === "approved" ? "is-approved" : ""}`}>
          <span className="qrscan-corner qrscan-corner--tl" />
          <span className="qrscan-corner qrscan-corner--tr" />
          <span className="qrscan-corner qrscan-corner--bl" />
          <span className="qrscan-corner qrscan-corner--br" />
          {status === "scanning" && !camUnavailable && <span className="qrscan-line" aria-hidden="true" />}
          {status === "approving" && <Loader2 size={32} className="is-spinning qrscan-mid-icon" />}
          {status === "approved" && <Check size={40} strokeWidth={2.5} className="qrscan-mid-icon" />}
        </div>

        <p className="qrscan-label">
          {camUnavailable ? "Camera unavailable — scan from photo" : statusText}
        </p>

        {manualInputOpen && (
          <form
            className="qrscan-manual-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (manualPayload.trim()) void handleDecoded(manualPayload);
            }}
          >
            <input
              type="text"
              placeholder="Paste nexus://qr?... code"
              value={manualPayload}
              onChange={(e) => setManualPayload(e.target.value)}
            />
            <button type="submit" className="dash-primary-pill dash-primary-pill--sm">
              Approve
            </button>
          </form>
        )}
      </div>

      {/* Bottom Pill ("Scan from photo") */}
      <div className="qrscan-bottom">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={handlePhotoSelect}
        />
        <button
          type="button"
          className="qrscan-photo-pill"
          onClick={() => fileRef.current?.click()}
        >
          <ImageIcon size={17} strokeWidth={2} />
          <span>Scan from photo</span>
        </button>
      </div>
    </div>
  );
}
