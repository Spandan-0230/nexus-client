import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { EyeOff, X } from "lucide-react";
import { isAndroidClient } from "../services/deviceSessionService";

export interface ImageUploadDraftItem {
  id: string;
  file: File;
  previewUrl: string;
  spoiler: boolean;
  alt: string;
}

interface ImageUploadModalProps {
  items: ImageUploadDraftItem[];
  initialIndex?: number;
  mode: "confirm" | "edit";
  onSave: (
    updated: Array<{
      id: string;
      file: File;
      spoiler: boolean;
      alt: string;
    }>
  ) => void;
  onCancel: () => void;
}

function splitFileName(name: string): { base: string; ext: string } {
  const clean = name.trim();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) {
    return { base: clean || "image", ext: "" };
  }
  return { base: clean.slice(0, dot), ext: clean.slice(dot) };
}

function sanitizeBaseName(raw: string): string {
  return raw.replace(/[\\/:*?"<>|]/g, "_").trim();
}

export function ImageUploadModal({
  items,
  initialIndex = 0,
  mode,
  onSave,
  onCancel,
}: ImageUploadModalProps) {
  const [activeIdx, setActiveIdx] = useState(
    Math.min(Math.max(0, initialIndex), Math.max(0, items.length - 1))
  );
  const [drafts, setDrafts] = useState(() =>
    items.map((item) => {
      const { base, ext } = splitFileName(item.file.name);
      return {
        id: item.id,
        file: item.file,
        previewUrl: item.previewUrl,
        baseName: base,
        ext,
        spoiler: Boolean(item.spoiler),
        alt: item.alt || "",
      };
    })
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const active = drafts[activeIdx] ?? drafts[0];
  const titleText = useMemo(() => {
    if (mode === "confirm") {
      return drafts.length > 1 ? `Review ${drafts.length} Images` : "Review Image";
    }
    return drafts.length > 1 ? `Edit ${drafts.length} Images` : "Edit Image";
  }, [mode, drafts.length]);

  const subtitleText =
    mode === "confirm"
      ? "Rename, add context, or mark as spoiler before sending"
      : "Customize filename, optional context, and spoiler blur";

  if (!active) return null;

  const updateActive = (patch: Partial<(typeof drafts)[number]>) => {
    setDrafts((prev) =>
      prev.map((d, i) => (i === activeIdx ? { ...d, ...patch } : d))
    );
  };

  const commit = () => {
    const result = drafts.map((d) => {
      const safeBase = sanitizeBaseName(d.baseName) || splitFileName(d.file.name).base;
      const finalName = `${safeBase}${d.ext}`;
      const nextFile =
        finalName !== d.file.name
          ? new File([d.file], finalName, { type: d.file.type })
          : d.file;
      return {
        id: d.id,
        file: nextFile,
        spoiler: d.spoiler,
        alt: d.alt.trim().slice(0, 300),
      };
    });
    onSave(result);
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="nx-upload-card">
        <div className="dash-crop-head">
          <div>
            <h3>{titleText}</h3>
            <p>{subtitleText}</p>
          </div>
          <button
            type="button"
            className="dash-crop-esc"
            aria-label="Close"
            onClick={onCancel}
          >
            {isAndroidClient() ? <X size={14} strokeWidth={2} /> : "ESC"}
          </button>
        </div>

        {drafts.length > 1 && (
          <div className="nx-upload-strip" role="tablist" aria-label="Selected images">
            {drafts.map((d, idx) => (
              <button
                key={d.id}
                type="button"
                role="tab"
                aria-selected={idx === activeIdx}
                className={`nx-upload-thumb-btn ${idx === activeIdx ? "is-active" : ""}`}
                onClick={() => setActiveIdx(idx)}
              >
                <img
                  src={d.previewUrl}
                  alt={d.baseName || `Image ${idx + 1}`}
                  className={d.spoiler ? "is-blurred" : ""}
                />
                {d.spoiler && (
                  <span className="nx-upload-thumb-badge" aria-hidden="true">
                    <EyeOff size={10} strokeWidth={2.2} />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="nx-upload-body">
          <div className="nx-upload-preview-wrap">
            <img
              src={active.previewUrl}
              alt={active.baseName || "Preview"}
              className={`nx-upload-preview-img ${active.spoiler ? "is-spoiler" : ""}`}
            />
            {active.spoiler && (
              <span className="nx-spoiler-pill" aria-hidden="true">
                <EyeOff size={13} strokeWidth={2.1} className="nx-spoiler-pill-icon" />
                <span>SPOILER</span>
              </span>
            )}
          </div>

          <div className="nx-upload-fields">
            <label className="nx-upload-label">
              <span>File name</span>
              <div className="nx-upload-name-row">
                <input
                  type="text"
                  className="nx-upload-input"
                  value={active.baseName}
                  maxLength={80}
                  placeholder="Enter file name"
                  onChange={(e) => updateActive({ baseName: e.target.value })}
                />
                {active.ext && <span className="nx-upload-ext">{active.ext}</span>}
              </div>
            </label>

            <label className="nx-upload-label">
              <span>
                Context <em className="nx-upload-opt">(optional)</em>
              </span>
              <input
                type="text"
                className="nx-upload-input"
                value={active.alt}
                maxLength={300}
                placeholder="Add context or caption for this image..."
                onChange={(e) => updateActive({ alt: e.target.value })}
              />
            </label>

            <label className="nx-upload-spoiler-row">
              <div className="nx-upload-spoiler-left">
                <EyeOff size={15} strokeWidth={1.9} />
                <div>
                  <span className="nx-upload-spoiler-title">Mark as spoiler</span>
                  <span className="nx-upload-spoiler-sub">Blur image until clicked</span>
                </div>
              </div>
              <input
                type="checkbox"
                checked={active.spoiler}
                onChange={(e) => updateActive({ spoiler: e.target.checked })}
                style={{
                  position: "absolute",
                  width: 1,
                  height: 1,
                  padding: 0,
                  margin: -1,
                  overflow: "hidden",
                  clip: "rect(0, 0, 0, 0)",
                  whiteSpace: "nowrap",
                  border: 0,
                }}
              />
              <span className={`dash-toggle-track ${active.spoiler ? "is-on" : ""}`}>
                <span className="dash-toggle-thumb" />
              </span>
            </label>
          </div>
        </div>

        <div className="dash-crop-footer nx-upload-footer--2">
          <button
            type="button"
            className="dash-crop-foot-btn dash-crop-foot-btn--remove"
            onClick={onCancel}
          >
            {mode === "confirm" ? "Back" : "Cancel"}
          </button>

          <button
            type="button"
            className="dash-crop-foot-btn dash-crop-foot-btn--done"
            onClick={commit}
          >
            {mode === "confirm" ? "Send" : "Done"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
