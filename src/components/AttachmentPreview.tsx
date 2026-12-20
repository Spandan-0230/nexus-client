import { useEffect, useState } from "react";
import {
  Download,
  ExternalLink,
  File,
  FileText,
  Film,
  Music,
  RefreshCw,
  X,
} from "lucide-react";
import {
  downloadEncryptedMedia,
  formatFileSize,
  type AttachmentMeta,
} from "../services/chatSync";
import { CodeBlockCard, RichMessageBody } from "./RichMessageBody";

interface AttachmentPreviewProps {
  uid: string;
  vaultKey: CryptoKey;
  attachment: AttachmentMeta;
}

export function AttachmentPreview({ uid, vaultKey, attachment }: AttachmentPreviewProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setStatus("loading");
    setErrorMsg(null);

    void downloadEncryptedMedia(uid, vaultKey, attachment)
      .then(async (blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);

        if (attachment.kind === "code" || attachment.kind === "text") {
          const text = await blob.text();
          if (active) setTextContent(text);
        }
        if (active) setStatus("ready");
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(err instanceof Error ? err.message : "Could not decrypt file.");
        setStatus("error");
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [uid, vaultKey, attachment.id, attempt]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxOpen(false);
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
  }, [lightboxOpen]);

  const handleDownload = () => {
    if (!objectUrl) return;
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = attachment.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  if (status === "loading") {
    return (
      <div className="att-card att-card--loading">
        <div className="att-skeleton-dot" />
        <span className="att-name">{attachment.name}</span>
        <span className="att-meta">Decrypting {formatFileSize(attachment.size)}...</span>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="att-card att-card--error">
        <File size={14} strokeWidth={1.9} />
        <div className="att-info">
          <span className="att-name">{attachment.name}</span>
          <span className="att-meta">{errorMsg || "Unable to load encrypted attachment"}</span>
        </div>
        <button
          type="button"
          className="att-action-btn"
          aria-label="Retry loading file"
          onClick={() => setAttempt((a) => a + 1)}
        >
          <RefreshCw size={12} strokeWidth={2} />
        </button>
      </div>
    );
  }

  if (attachment.kind === "image" && objectUrl) {
    return (
      <>
        <div className="att-media-wrap">
          <button
            type="button"
            className="att-image-btn"
            aria-label={`Preview ${attachment.name}`}
            onClick={() => setLightboxOpen(true)}
          >
            <img src={objectUrl} alt={attachment.name} className="att-image" />
          </button>
          <div className="att-media-footer">
            <span className="att-name">{attachment.name}</span>
            <span className="att-meta">{formatFileSize(attachment.size)}</span>
            <button
              type="button"
              className="att-action-btn"
              title="Download"
              aria-label={`Download ${attachment.name}`}
              onClick={handleDownload}
            >
              <Download size={12} strokeWidth={2} />
            </button>
          </div>
        </div>

        {lightboxOpen && (
          <div
            className="att-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={attachment.name}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setLightboxOpen(false);
            }}
          >
            <div className="att-lightbox-bar">
              <span className="att-lightbox-title">
                {attachment.name} · {formatFileSize(attachment.size)}
              </span>
              <div className="att-lightbox-actions">
                <button
                  type="button"
                  className="att-lightbox-btn"
                  onClick={handleDownload}
                  aria-label="Download image"
                >
                  <Download size={14} strokeWidth={2} />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  className="att-lightbox-btn"
                  onClick={() => setLightboxOpen(false)}
                  aria-label="Close preview"
                >
                  <X size={15} strokeWidth={2} />
                </button>
              </div>
            </div>
            <img src={objectUrl} alt={attachment.name} className="att-lightbox-img" />
          </div>
        )}
      </>
    );
  }

  if (attachment.kind === "video" && objectUrl) {
    return (
      <div className="att-media-wrap att-media-wrap--video">
        <video src={objectUrl} controls preload="metadata" className="att-video" />
        <div className="att-media-footer">
          <Film size={12} strokeWidth={2} />
          <span className="att-name">{attachment.name}</span>
          <span className="att-meta">{formatFileSize(attachment.size)}</span>
          <button
            type="button"
            className="att-action-btn"
            title="Download"
            aria-label={`Download ${attachment.name}`}
            onClick={handleDownload}
          >
            <Download size={12} strokeWidth={2} />
          </button>
        </div>
      </div>
    );
  }

  if (attachment.kind === "audio" && objectUrl) {
    return (
      <div className="att-audio-card">
        <div className="att-media-footer">
          <Music size={13} strokeWidth={2} />
          <span className="att-name">{attachment.name}</span>
          <span className="att-meta">{formatFileSize(attachment.size)}</span>
          <button
            type="button"
            className="att-action-btn"
            title="Download"
            aria-label={`Download ${attachment.name}`}
            onClick={handleDownload}
          >
            <Download size={12} strokeWidth={2} />
          </button>
        </div>
        <audio src={objectUrl} controls preload="metadata" className="att-audio" />
      </div>
    );
  }

  if (attachment.kind === "code" && textContent !== null) {
    const truncated = textContent.length > 60_000 ? `${textContent.slice(0, 60_000)}\n... [truncated]` : textContent;
    return (
      <div className="att-doc-wrap">
        <CodeBlockCard
          code={truncated}
          language={attachment.language || "code"}
          label={attachment.name}
        />
        <div className="att-doc-bar">
          <span className="att-meta">{formatFileSize(attachment.size)}</span>
          <button type="button" className="att-action-btn" onClick={handleDownload}>
            <Download size={11} strokeWidth={2} />
            <span>Download</span>
          </button>
        </div>
      </div>
    );
  }

  if (attachment.kind === "text" && textContent !== null) {
    const isMarkdown = attachment.language === "markdown";
    const truncated = textContent.length > 40_000 ? `${textContent.slice(0, 40_000)}\n... [truncated]` : textContent;
    return (
      <div className="att-text-doc">
        <div className="att-doc-head">
          <div className="att-doc-head-left">
            <FileText size={12} strokeWidth={2} />
            <span className="att-name">{attachment.name}</span>
          </div>
          <div className="att-doc-head-right">
            <span className="att-meta">{formatFileSize(attachment.size)}</span>
            <button type="button" className="att-action-btn" onClick={handleDownload} title="Download">
              <Download size={11} strokeWidth={2} />
            </button>
          </div>
        </div>
        <div className="att-doc-body">
          {isMarkdown ? (
            <RichMessageBody text={truncated} />
          ) : (
            <pre className="att-plain-pre">{truncated}</pre>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="att-card">
      <div className="att-file-badge">
        <File size={14} strokeWidth={1.9} />
      </div>
      <div className="att-info">
        <span className="att-name">{attachment.name}</span>
        <span className="att-meta">
          {attachment.kind === "pdf" ? "PDF document" : "File"} · {formatFileSize(attachment.size)}
        </span>
      </div>
      {attachment.kind === "pdf" && objectUrl && (
        <a
          href={objectUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="att-action-btn"
          title="Open preview"
          aria-label={`Open ${attachment.name}`}
        >
          <ExternalLink size={12} strokeWidth={2} />
        </a>
      )}
      <button
        type="button"
        className="att-action-btn"
        title="Download"
        aria-label={`Download ${attachment.name}`}
        onClick={handleDownload}
      >
        <Download size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
