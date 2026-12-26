import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Check, Loader2, Trash2, Upload, X, ZoomIn, ZoomOut } from "lucide-react";

interface AvatarCropModalProps {
  currentAvatarUrl?: string | null;
  displayLabel: string;
  onSave: (dataUrl: string | null) => Promise<void>;
  onClose: () => void;
}

const CROP_VIEW_SIZE = 240;
const EXPORT_SIZE = 192;
const MAX_DATA_URL_LEN = 75_000;

function encodeCroppedCanvas(canvas: HTMLCanvasElement): string {
  // Prefer compact WebP; fall back to JPEG if WebView encoder ignores image/webp.
  let out = canvas.toDataURL("image/webp", 0.82);
  if (!out.startsWith("data:image/webp") || out.length > MAX_DATA_URL_LEN) {
    out = canvas.toDataURL("image/jpeg", 0.82);
  }
  if (out.length > MAX_DATA_URL_LEN) {
    out = canvas.toDataURL("image/jpeg", 0.65);
  }
  if (out.length > MAX_DATA_URL_LEN) {
    throw new Error("Cropped image is still too large. Try a simpler image.");
  }
  return out;
}

export function AvatarCropModal({
  currentAvatarUrl,
  displayLabel,
  onSave,
  onClose,
}: AvatarCropModalProps) {
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  useEffect(() => {
    return () => {
      if (imgSrc && imgSrc.startsWith("blob:")) {
        URL.revokeObjectURL(imgSrc);
      }
    };
  }, [imgSrc]);

  const baseScale = naturalSize
    ? Math.max(CROP_VIEW_SIZE / naturalSize.w, CROP_VIEW_SIZE / naturalSize.h)
    : 1;
  const effScale = baseScale * zoom;
  const drawW = (naturalSize?.w ?? CROP_VIEW_SIZE) * effScale;
  const drawH = (naturalSize?.h ?? CROP_VIEW_SIZE) * effScale;

  const clampOffset = (nx: number, ny: number, z: number) => {
    if (!naturalSize) return { x: 0, y: 0 };
    const s = Math.max(CROP_VIEW_SIZE / naturalSize.w, CROP_VIEW_SIZE / naturalSize.h) * z;
    const maxX = Math.max(0, (naturalSize.w * s - CROP_VIEW_SIZE) / 2);
    const maxY = Math.max(0, (naturalSize.h * s - CROP_VIEW_SIZE) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, nx)),
      y: Math.max(-maxY, Math.min(maxY, ny)),
    };
  };

  const handleFileChange = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Please select a valid image file (PNG, JPG, WebP).");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setError("Image must be under 15 MB.");
      return;
    }
    setError(null);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    const nextUrl = URL.createObjectURL(file);
    setImgSrc((prev) => {
      if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
      return nextUrl;
    });
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!imgSrc) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const next = clampOffset(
      dragRef.current.origX + (e.clientX - dragRef.current.startX),
      dragRef.current.origY + (e.clientY - dragRef.current.startY),
      zoom
    );
    setOffset(next);
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const handleZoomChange = (nextZoom: number) => {
    const clampedZ = Math.max(1, Math.min(3, nextZoom));
    setZoom(clampedZ);
    setOffset((prev) => clampOffset(prev.x, prev.y, clampedZ));
  };

  const handleSave = async () => {
    if (!imgSrc || !imgRef.current || !naturalSize) return;
    setSaving(true);
    setError(null);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = EXPORT_SIZE;
      canvas.height = EXPORT_SIZE;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable.");

      const ratio = EXPORT_SIZE / CROP_VIEW_SIZE;
      const w = drawW * ratio;
      const h = drawH * ratio;
      const dx = (EXPORT_SIZE - w) / 2 + offset.x * ratio;
      const dy = (EXPORT_SIZE - h) / 2 + offset.y * ratio;
      ctx.drawImage(imgRef.current, dx, dy, w, h);

      const dataUrl = encodeCroppedCanvas(canvas);
      await onSave(dataUrl);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save profile picture.");
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove profile picture.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Edit profile picture"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="dash-crop-card">
        <div className="dash-crop-head">
          <div>
            <h3>Profile Picture</h3>
            <p>Drag &amp; zoom to frame your circle avatar — syncs across Desktop &amp; Android.</p>
          </div>
          <button
            type="button"
            className="dash-icon-btn"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} strokeWidth={2} />
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            handleFileChange(e.target.files?.[0]);
            e.target.value = "";
          }}
        />

        <div
          className={`dash-crop-stage ${imgSrc ? "has-image" : ""}`}
          style={{ width: CROP_VIEW_SIZE, height: CROP_VIEW_SIZE }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={(e) => {
            if (!imgSrc) return;
            e.preventDefault();
            handleZoomChange(zoom + (e.deltaY < 0 ? 0.12 : -0.12));
          }}
        >
          {imgSrc ? (
            <img
              ref={imgRef}
              src={imgSrc}
              alt="Crop preview"
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                setOffset({ x: 0, y: 0 });
                setZoom(1);
              }}
              style={{
                width: drawW,
                height: drawH,
                transform: `translate(${offset.x}px, ${offset.y}px)`,
              }}
            />
          ) : currentAvatarUrl ? (
            <img src={currentAvatarUrl} alt="Current avatar" className="dash-crop-current" draggable={false} />
          ) : (
            <span className="dash-crop-initial">
              {(displayLabel.trim().charAt(0) || "N").toUpperCase()}
            </span>
          )}
          <div className="dash-crop-ring" aria-hidden="true" />
        </div>

        {imgSrc && (
          <div className="dash-crop-zoom">
            <ZoomOut size={14} strokeWidth={1.9} />
            <input
              type="range"
              min="1"
              max="3"
              step="0.02"
              aria-label="Zoom"
              value={zoom}
              onChange={(e) => handleZoomChange(Number(e.target.value))}
            />
            <ZoomIn size={14} strokeWidth={1.9} />
          </div>
        )}

        {error && (
          <div className="dash-composer-error" role="alert">
            {error}
          </div>
        )}

        <div className="dash-crop-actions">
          <button
            type="button"
            className="dash-pill-secondary dash-pill-secondary--sm"
            disabled={saving}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={13} strokeWidth={2} />
            <span>{imgSrc ? "Choose another" : "Choose image"}</span>
          </button>

          {currentAvatarUrl && !imgSrc && (
            <button
              type="button"
              className="dash-pill-secondary dash-pill-secondary--sm dash-note-remove-btn"
              disabled={saving}
              onClick={() => void handleRemove()}
            >
              <Trash2 size={13} strokeWidth={2} />
              <span>Remove</span>
            </button>
          )}

          {imgSrc && (
            <button
              type="button"
              className="dash-primary-pill dash-primary-pill--sm"
              disabled={saving || !naturalSize}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <Loader2 size={13} strokeWidth={2} className="is-spinning" />
              ) : (
                <Check size={13} strokeWidth={2.2} />
              )}
              <span>{saving ? "Saving..." : "Save & Sync"}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
