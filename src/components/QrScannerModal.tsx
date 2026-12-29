import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { createPortal } from "react-dom";
import jsQR from "jsqr";
import { Check, Image as ImageIcon, Keyboard, Loader2, RefreshCw, X, Zap, ZapOff } from "lucide-react";
import { approveQrSession, toUserErrorMessage } from "../services/authBridge";

interface QrScannerModalProps {
  onClose: () => void;
  onApproved: (deviceLabel: string) => void;
}

function parseQrPayload(raw: string): { sessionId: string; secret: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    const isQrPath = url.hostname === "qr" || (!url.hostname && (url.pathname === "/qr" || url.pathname === "//qr"));
    if (url.protocol !== "nexus:" || !isQrPath) {
      return null;
    }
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

type NativeBarcodeDetector = {
  detect: (src: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
};

async function createWorkingNativeDetector(): Promise<NativeBarcodeDetector | null> {
  const Ctor = (
    window as unknown as {
      BarcodeDetector?: {
        new (opts: { formats: string[] }): NativeBarcodeDetector;
        getSupportedFormats?: () => Promise<string[]>;
      };
    }
  ).BarcodeDetector;
  if (!Ctor) return null;
  try {
    if (typeof Ctor.getSupportedFormats === "function") {
      const formats = await Ctor.getSupportedFormats();
      if (!formats.includes("qr_code")) return null;
    }
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

export function QrScannerModal({ onClose, onApproved }: QrScannerModalProps) {
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [retrySeq, setRetrySeq] = useState(0);
  const [status, setStatus] = useState<"scanning" | "approving" | "approved" | "error">("scanning");
  const [statusText, setStatusText] = useState("Scan QR code");
  const [camUnavailable, setCamUnavailable] = useState<string | null>(null);
  const [manualInputOpen, setManualInputOpen] = useState(false);
  const [manualPayload, setManualPayload] = useState("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const handlingRef = useRef(false);
  const closedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const onApprovedRef = useRef(onApproved);
  onApprovedRef.current = onApproved;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      if (!closedRef.current) fn();
    }, ms);
    timersRef.current.push(id);
  }, []);

  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      for (const id of timersRef.current) window.clearTimeout(id);
      timersRef.current = [];
    };
  }, []);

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
        scheduleTimeout(() => {
          setStatus("scanning");
          setStatusText("Scan QR code");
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
        scheduleTimeout(() => {
          onApprovedRef.current(res.deviceLabel);
        }, 650);
      } catch (err) {
        if (closedRef.current) return;
        setStatus("error");
        setStatusText(toUserErrorMessage(err, "Could not verify QR code"));
        scheduleTimeout(() => {
          handlingRef.current = false;
          setStatus("scanning");
          setStatusText("Scan QR code");
        }, 2200);
      }
    },
    [scheduleTimeout, stopStream]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!handlingRef.current) onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    let scanTimer: number | null = null;
    let cancelled = false;
    let nativeBroken = false;
    let nativeBusy = false;
    let tickCount = 0;

    const decodeWithJsQr = (v: HTMLVideoElement, c: HTMLCanvasElement): string | null => {
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;

      // Alternate between crisp center crop (better for small/distant QR) and full scaled frame
      if (tickCount % 2 === 0) {
        const side = Math.min(v.videoWidth, v.videoHeight);
        const sx = Math.round((v.videoWidth - side) / 2);
        const sy = Math.round((v.videoHeight - side) / 2);
        const out = Math.min(640, side);
        c.width = out;
        c.height = out;
        ctx.drawImage(v, sx, sy, side, side, 0, 0, out, out);
      } else {
        const targetW = Math.min(720, v.videoWidth);
        const scale = targetW / v.videoWidth;
        c.width = targetW;
        c.height = Math.round(v.videoHeight * scale);
        ctx.drawImage(v, 0, 0, c.width, c.height);
      }

      const img = ctx.getImageData(0, 0, c.width, c.height);
      const code = jsQR(img.data, img.width, img.height, {
        inversionAttempts: "attemptBoth",
      });
      return code?.data || null;
    };

    const startCamera = async () => {
      stopStream();
      setTorchOn(false);
      setTorchSupported(false);
      setCamUnavailable(null);
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        setCamUnavailable("Camera unavailable — scan from photo");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
        if (cancelled) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        const track = stream.getVideoTracks()[0];
        const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
        setTorchSupported(Boolean(caps.torch));

        // Verify native BarcodeDetector truly supports qr_code; always fall back to jsQR cleanly
        const detector = await createWorkingNativeDetector();
        if (cancelled) return;

        scanTimer = window.setInterval(() => {
          if (cancelled || handlingRef.current) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (!v || !c || v.readyState < 2 || v.videoWidth === 0) return;
          tickCount += 1;

          // Run jsQR reliably every tick (works offline without Google Play Services module).
          const jsQrText = decodeWithJsQr(v, c);
          if (jsQrText) {
            void handleDecoded(jsQrText);
            return;
          }

          // Opportunistically try native BarcodeDetector in parallel if supported & healthy.
          if (detector && !nativeBroken && !nativeBusy) {
            nativeBusy = true;
            void detector
              .detect(v)
              .then((codes) => {
                const raw = codes?.[0]?.rawValue;
                if (raw) void handleDecoded(raw);
              })
              .catch(() => {
                nativeBroken = true;
              })
              .finally(() => {
                nativeBusy = false;
              });
          }
        }, 160);
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          setCamUnavailable("Camera permission denied — allow in Settings or scan from photo");
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          setCamUnavailable("No camera found — scan from photo");
        } else {
          setCamUnavailable("Camera unavailable — scan from photo");
        }
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      if (scanTimer !== null) window.clearInterval(scanTimer);
      stopStream();
    };
  }, [facingMode, retrySeq, handleDecoded, stopStream]);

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
        const code = jsQR(data.data, data.width, data.height, {
          inversionAttempts: "attemptBoth",
        });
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
      setStatus("error");
      setStatusText("Could not read that image");
      window.setTimeout(() => {
        if (!closedRef.current) {
          setStatus("scanning");
          setStatusText("Scan QR code");
        }
      }, 1800);
    };
    img.src = url;
  };

  const busy = status === "approving" || status === "approved";

  return createPortal(
    <div className="qrscan-overlay" role="dialog" aria-modal="true" aria-label="Scan QR code">
      <video ref={videoRef} playsInline muted className="qrscan-video" />
      <canvas ref={canvasRef} hidden />

      <div className="qrscan-backdrop" aria-hidden="true" />

      <div className="qrscan-topbar">
        <button type="button" className="qrscan-icon-btn" aria-label="Close scanner" disabled={busy} onClick={onClose}>
          <X size={22} strokeWidth={2} />
        </button>
        <div className="qrscan-top-right">
          <button
            type="button"
            className={`qrscan-icon-btn ${torchOn ? "is-active" : ""}`}
            aria-label={torchOn ? "Turn off flash" : "Turn on flash"}
            disabled={!torchSupported || busy}
            onClick={() => void toggleTorch()}
          >
            {torchOn ? <Zap size={20} strokeWidth={2} /> : <ZapOff size={20} strokeWidth={2} />}
          </button>
          <button
            type="button"
            className="qrscan-icon-btn"
            aria-label={camUnavailable ? "Toggle manual code entry" : "Switch camera"}
            title={camUnavailable ? "Enter code manually" : "Switch camera"}
            disabled={busy}
            onClick={() => {
              if (camUnavailable) setManualInputOpen((p) => !p);
              else setFacingMode((m) => (m === "environment" ? "user" : "environment"));
            }}
          >
            <RefreshCw size={20} strokeWidth={2} />
          </button>
        </div>
      </div>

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

        <p className="qrscan-label">{camUnavailable || statusText}</p>

        {camUnavailable && (
          <button
            type="button"
            className="dash-pill-secondary dash-pill-secondary--sm"
            onClick={() => setRetrySeq((n) => n + 1)}
          >
            Retry camera
          </button>
        )}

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
              disabled={busy}
              value={manualPayload}
              onChange={(e) => setManualPayload(e.target.value)}
            />
            <button type="submit" className="dash-primary-pill dash-primary-pill--sm" disabled={busy}>
              Approve
            </button>
          </form>
        )}
      </div>

      <div className="qrscan-bottom" style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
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
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <ImageIcon size={17} strokeWidth={2} />
          <span>Scan from photo</span>
        </button>
        <button
          type="button"
          className="qrscan-photo-pill"
          disabled={busy}
          onClick={() => setManualInputOpen((p) => !p)}
        >
          <Keyboard size={17} strokeWidth={2} />
          <span>{manualInputOpen ? "Hide manual input" : "Enter code manually"}</span>
        </button>
      </div>
    </div>,
    document.body
  );
}
