import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Loader2, Pencil, Upload, X, ZoomIn, ZoomOut } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import { isAndroidClient } from "../services/deviceSessionService";

interface AvatarCropModalProps {
  currentAvatarUrl?: string | null;
  displayLabel: string;
  onSave: (dataUrl: string | null) => Promise<void>;
  onClose: () => void;
}

const CROP_VIEW_SIZE = 184;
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

  const frameRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ startDist: number; startZoom: number } | null>(null);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!saving) onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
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

  useEffect(() => {
    const el = frameRef.current;
    if (!el || !imgSrc) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const next = Math.max(1, Math.min(3, zoomRef.current + (e.deltaY < 0 ? 0.08 : -0.08)));
      zoomRef.current = next;
      setZoom(next);
      setOffset((o) => clampOffset(o.x, o.y, next));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [imgSrc, naturalSize]);

  const handleZoomChange = (nextZoom: number) => {
    const clampedZ = Math.max(1, Math.min(3, nextZoom));
    setZoom(clampedZ);
    setOffset((prev) => clampOffset(prev.x, prev.y, clampedZ));
  };

  const handleEditCurrent = () => {
    if (!currentAvatarUrl) return;
    setError(null);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setNaturalSize(null);
    setImgSrc(currentAvatarUrl);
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
    setNaturalSize(null);
    const nextUrl = URL.createObjectURL(file);
    setImgSrc((prev) => {
      if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
      return nextUrl;
    });
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!imgSrc) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      pinchRef.current = { startDist: dist, startZoom: zoom };
      dragRef.current = null;
      return;
    }
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pointersRef.current.size === 2 && pinchRef.current) {
      const [a, b] = Array.from(pointersRef.current.values());
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      handleZoomChange(pinchRef.current.startZoom * (dist / pinchRef.current.startDist));
      return;
    }
    if (!dragRef.current) return;
    const next = clampOffset(
      dragRef.current.origX + (e.clientX - dragRef.current.startX),
      dragRef.current.origY + (e.clientY - dragRef.current.startY),
      zoomRef.current
    );
    setOffset(next);
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) {
      pinchRef.current = null;
    }
    if (pointersRef.current.size === 0) {
      dragRef.current = null;
    }
  };

  const handleDone = async () => {
    if (!imgSrc) {
      onClose();
      return;
    }
    if (!imgRef.current || !naturalSize) return;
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
      setError(toUserErrorMessage(err, "Could not save profile picture."));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (imgSrc) {
      setImgSrc((prev) => {
        if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
        return null;
      });
      setNaturalSize(null);
      setZoom(1);
      setOffset({ x: 0, y: 0 });
      setError(null);
      return;
    }
    if (!currentAvatarUrl) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(null);
      onClose();
    } catch (err) {
      setError(toUserErrorMessage(err, "Could not remove profile picture."));
    } finally {
      setSaving(false);
    }
  };

  const canRemove = Boolean(imgSrc || currentAvatarUrl);
  const hintText = imgSrc
    ? `Drag to pan · Zoom ${zoom.toFixed(2)}×`
    : "Drag to pan · Scroll to zoom";

  return createPortal(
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
            <p>Syncs across Desktop &amp; Android</p>
          </div>
          <button
            type="button"
            className="dash-crop-esc"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            {isAndroidClient() ? <X size={14} strokeWidth={2} /> : "ESC"}
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/*"
          hidden
          onChange={(e) => {
            handleFileChange(e.target.files?.[0]);
            e.target.value = "";
          }}
        />

        <div className="dash-crop-body">
          <div className={`dash-crop-stage ${imgSrc ? "is-cropping" : ""}`}>
            {!imgSrc && (
              <>
                <span className="dash-crop-cross-h" aria-hidden="true" />
                <span className="dash-crop-cross-v" aria-hidden="true" />
              </>
            )}
            <div
              ref={frameRef}
              className={`dash-crop-frame ${imgSrc ? "is-square has-image" : ""}`}
              style={{ width: imgSrc ? CROP_VIEW_SIZE : 168, height: imgSrc ? CROP_VIEW_SIZE : 168 }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onLostPointerCapture={handlePointerUp}
            >
              {imgSrc ? (
                <>
                  <img
                    ref={imgRef}
                    src={imgSrc}
                    alt="Profile preview"
                    draggable={false}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      if (!img.naturalWidth || !img.naturalHeight) {
                        setError("Could not read image dimensions.");
                        setNaturalSize(null);
                        setImgSrc((prev) => {
                          if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
                          return null;
                        });
                        return;
                      }
                      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                      setOffset({ x: 0, y: 0 });
                      zoomRef.current = 1;
                      setZoom(1);
                    }}
                    onError={() => {
                      setError("Could not load that image. Please try another file.");
                      setNaturalSize(null);
                      setImgSrc((prev) => {
                        if (prev && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
                        return null;
                      });
                    }}
                    style={{
                      width: drawW,
                      height: drawH,
                      transform: `translate(${offset.x}px, ${offset.y}px)`,
                    }}
                  />
                  {/* Square precision overlay: 3×3 grid, corner ticks, and inscribed circle avatar guide */}
                  <div className="dash-crop-grid" aria-hidden="true">
                    <span className="dash-crop-grid-v1" />
                    <span className="dash-crop-grid-v2" />
                    <span className="dash-crop-grid-h1" />
                    <span className="dash-crop-grid-h2" />
                  </div>
                  <span className="dash-crop-circle-guide" aria-hidden="true" />
                  <span className="dash-crop-corner dash-crop-corner--tl" aria-hidden="true" />
                  <span className="dash-crop-corner dash-crop-corner--tr" aria-hidden="true" />
                  <span className="dash-crop-corner dash-crop-corner--bl" aria-hidden="true" />
                  <span className="dash-crop-corner dash-crop-corner--br" aria-hidden="true" />
                </>
              ) : currentAvatarUrl ? (
                <img
                  src={currentAvatarUrl}
                  alt="Profile preview"
                  className="dash-crop-current"
                  draggable={false}
                />
              ) : (
                <span className="dash-crop-initial">
                  {(displayLabel.trim().charAt(0) || "N").toUpperCase()}
                </span>
              )}
            </div>
          </div>

          {imgSrc ? (
            <div className="dash-crop-zoom">
              <button
                type="button"
                className="dash-crop-zoom-btn"
                aria-label="Zoom out"
                onClick={() => handleZoomChange(zoom - 0.15)}
              >
                <ZoomOut size={13} strokeWidth={1.9} />
              </button>
              <input
                type="range"
                min="1"
                max="3"
                step="0.02"
                aria-label="Zoom level"
                value={zoom}
                onChange={(e) => handleZoomChange(Number(e.target.value))}
              />
              <button
                type="button"
                className="dash-crop-zoom-btn"
                aria-label="Zoom in"
                onClick={() => handleZoomChange(zoom + 0.15)}
              >
                <ZoomIn size={13} strokeWidth={1.9} />
              </button>
              <span className="dash-crop-zoom-val">{zoom.toFixed(2)}×</span>
            </div>
          ) : currentAvatarUrl ? (
            <button
              type="button"
              className="dash-crop-edit-btn"
              disabled={saving}
              onClick={handleEditCurrent}
            >
              <Pencil size={11.5} strokeWidth={2} />
              <span>Edit &amp; crop</span>
            </button>
          ) : null}

          <span className="dash-crop-hint">{hintText}</span>

          {error && (
            <div className="dash-composer-error dash-crop-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <div className="dash-crop-footer">
          <button
            type="button"
            className="dash-crop-foot-btn dash-crop-foot-btn--choose"
            disabled={saving}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} strokeWidth={2} />
            <span>Choose</span>
          </button>

          <button
            type="button"
            className="dash-crop-foot-btn dash-crop-foot-btn--remove"
            disabled={saving || !canRemove}
            onClick={() => void handleRemove()}
          >
            Remove
          </button>

          <button
            type="button"
            className="dash-crop-foot-btn dash-crop-foot-btn--done"
            disabled={saving || (Boolean(imgSrc) && !naturalSize)}
            onClick={() => void handleDone()}
          >
            {saving ? (
              <>
                <Loader2 size={13} strokeWidth={2.2} className="is-spinning" />
                <span>Saving</span>
              </>
            ) : (
              "Done"
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
