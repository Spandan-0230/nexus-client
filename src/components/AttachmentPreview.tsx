import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  EyeOff,
  File,
  FileText,
  Film,
  RefreshCw,
  X,
} from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import { downloadEncryptedMedia, formatFileSize, isAudioAttachment, type AttachmentMeta } from "../services/chatSync";
import { isAndroidClient } from "../services/deviceSessionService";
import { startAttachmentDownload } from "../services/downloadManager";
import { downloadEncryptedDmMedia } from "../services/dmService";
import {
  downloadEncryptedGroupMedia,
  type WrappedGroupMemberKey,
} from "../services/groupService";
import { CodeBlockCard, RichMessageBody } from "./RichMessageBody";
import { VoiceNotePlayer } from "./VoiceNotePlayer";

interface AttachmentPreviewProps {
  uid: string;
  vaultKey: CryptoKey;
  attachment: AttachmentMeta;
  /** When set, fetches & decrypts from `conversations/{conversationId}/media` using ECDH shared key. */
  conversationId?: string;
  peerUid?: string;
  /** When set, fetches & decrypts from `groups/{group.id}/media` using the group AES key. */
  group?: { id: string; myWrappedKey: WrappedGroupMemberKey | null };
  /** True when rendered inside a multi-image grouped grid cell. */
  grouped?: boolean;
  /** Optional parent callback when image media finishes decrypting so gallery prev/next works. */
  onMediaReady?: (id: string, info: { objectUrl: string; blob: Blob } | null) => void;
  /** Optional parent callback to open the shared multi-image gallery lightbox. */
  onOpenGallery?: (id: string) => void;
}

export function MessageAttachments({
  uid,
  vaultKey,
  attachments,
  conversationId,
  peerUid,
  group,
}: {
  uid: string;
  vaultKey: CryptoKey;
  attachments: AttachmentMeta[];
  conversationId?: string;
  peerUid?: string;
  group?: { id: string; myWrappedKey: WrappedGroupMemberKey | null };
}) {
  const images = attachments.filter((a) => a.kind === "image");
  const others = attachments.filter((a) => a.kind !== "image");
  const groupCount = images.length;
  const groupClass =
    groupCount === 2
      ? "att-img-group--2"
      : groupCount === 3
        ? "att-img-group--3"
        : "att-img-group--grid";

  const [readyImages, setReadyImages] = useState<
    Record<string, { objectUrl: string; blob: Blob }>
  >({});
  const [galleryId, setGalleryId] = useState<string | null>(null);

  const handleMediaReady = useCallback(
    (id: string, info: { objectUrl: string; blob: Blob } | null) => {
      setReadyImages((prev) => {
        if (!info) {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        }
        if (prev[id]?.objectUrl === info.objectUrl && prev[id]?.blob === info.blob) {
          return prev;
        }
        return { ...prev, [id]: info };
      });
    },
    []
  );

  const galleryItems = images.filter((img) => Boolean(readyImages[img.id]));
  const activeIdx = galleryId ? galleryItems.findIndex((img) => img.id === galleryId) : -1;
  const activeImg = activeIdx >= 0 ? galleryItems[activeIdx] : null;
  const activeMedia = activeImg ? readyImages[activeImg.id] : null;

  useEffect(() => {
    if (!galleryId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setGalleryId(null);
      } else if (e.key === "ArrowLeft" && galleryItems.length > 1 && activeIdx >= 0) {
        e.preventDefault();
        const prevIdx = (activeIdx - 1 + galleryItems.length) % galleryItems.length;
        setGalleryId(galleryItems[prevIdx].id);
      } else if (e.key === "ArrowRight" && galleryItems.length > 1 && activeIdx >= 0) {
        e.preventDefault();
        const nextIdx = (activeIdx + 1) % galleryItems.length;
        setGalleryId(galleryItems[nextIdx].id);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [galleryId, galleryItems, activeIdx]);

  return (
    <div className="dash-att-grid">
      {groupCount === 1 && (
        <AttachmentPreview
          key={images[0].id}
          uid={uid}
          vaultKey={vaultKey}
          attachment={images[0]}
          conversationId={conversationId}
          peerUid={peerUid}
          group={group}
        />
      )}
      {groupCount >= 2 && (
        <div className={`att-img-group ${groupClass}`}>
          {images.map((img) => (
            <AttachmentPreview
              key={img.id}
              uid={uid}
              vaultKey={vaultKey}
              attachment={img}
              conversationId={conversationId}
              peerUid={peerUid}
              group={group}
              grouped
              onMediaReady={handleMediaReady}
              onOpenGallery={(id) => setGalleryId(id)}
            />
          ))}
        </div>
      )}
      {others.map((att) => (
        <AttachmentPreview
          key={att.id}
          uid={uid}
          vaultKey={vaultKey}
          attachment={att}
          conversationId={conversationId}
          peerUid={peerUid}
          group={group}
        />
      ))}
      {activeImg &&
        activeMedia &&
        createPortal(
          <div
            className="att-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={activeImg.name}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setGalleryId(null);
            }}
          >
            <div className="att-lightbox-bar">
              <span className="att-lightbox-title">
                {activeIdx + 1} / {galleryItems.length} · {activeImg.name} ·{" "}
                {formatFileSize(activeImg.size)}
              </span>
              <div className="att-lightbox-actions">
                {galleryItems.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="att-lightbox-btn"
                      aria-label="Previous image"
                      onClick={() => {
                        const prevIdx =
                          (activeIdx - 1 + galleryItems.length) % galleryItems.length;
                        setGalleryId(galleryItems[prevIdx].id);
                      }}
                    >
                      <ChevronLeft size={15} strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      className="att-lightbox-btn"
                      aria-label="Next image"
                      onClick={() => {
                        const nextIdx = (activeIdx + 1) % galleryItems.length;
                        setGalleryId(galleryItems[nextIdx].id);
                      }}
                    >
                      <ChevronRight size={15} strokeWidth={2} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="att-lightbox-btn"
                  onClick={() =>
                    void startAttachmentDownload(activeImg, {
                      uid,
                      vaultKey,
                      conversationId,
                      peerUid,
                      group,
                      cachedBlob: activeMedia.blob,
                    })
                  }
                  aria-label="Download image"
                >
                  <Download size={14} strokeWidth={2} />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  className="att-lightbox-btn"
                  onClick={() => setGalleryId(null)}
                  aria-label="Close preview"
                >
                  <X size={15} strokeWidth={2} />
                </button>
              </div>
            </div>
            <img
              src={activeMedia.objectUrl}
              alt={activeImg.alt?.trim() || activeImg.name}
              className="att-lightbox-img nx-pfp-zoom-img"
            />
            {activeImg.alt?.trim() && (
              <p className="att-lightbox-caption">{activeImg.alt.trim()}</p>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}

export function AttachmentPreview({
  uid,
  vaultKey,
  attachment,
  conversationId,
  peerUid,
  group,
  grouped = false,
  onMediaReady,
  onOpenGallery,
}: AttachmentPreviewProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [blobData, setBlobData] = useState<Blob | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [spoilerRevealed, setSpoilerRevealed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setSpoilerRevealed(false);
  }, [attachment.id, attachment.spoiler]);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setStatus("loading");
    setErrorMsg(null);

    const fetcher = group
      ? downloadEncryptedGroupMedia(uid, vaultKey, group, attachment)
      : conversationId && peerUid
        ? downloadEncryptedDmMedia(uid, vaultKey, conversationId, peerUid, attachment)
        : downloadEncryptedMedia(uid, vaultKey, attachment);

    void fetcher
      .then(async (blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobData(blob);
        setObjectUrl(createdUrl);

        if (attachment.kind === "code" || attachment.kind === "text") {
          const text = await blob.text();
          if (active) setTextContent(text);
        }
        if (active) {
          setStatus("ready");
        }
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(toUserErrorMessage(err, "Could not decrypt file."));
        setStatus("error");
        onMediaReady?.(attachment.id, null);
      });

    return () => {
      active = false;
      onMediaReady?.(attachment.id, null);
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [
    uid,
    vaultKey,
    attachment.id,
    conversationId,
    peerUid,
    group?.id,
    group?.myWrappedKey?.fromUid,
    group?.myWrappedKey?.iv,
    group?.myWrappedKey?.ct,
    attempt,
    onMediaReady,
  ]);

  useEffect(() => {
    if (!onMediaReady) return;
    if (status === "ready" && objectUrl && blobData && (!attachment.spoiler || spoilerRevealed)) {
      onMediaReady(attachment.id, { objectUrl, blob: blobData });
    } else {
      onMediaReady(attachment.id, null);
    }
  }, [onMediaReady, attachment.id, attachment.spoiler, spoilerRevealed, status, objectUrl, blobData]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [lightboxOpen]);

  const handleDownload = () => {
    void startAttachmentDownload(attachment, {
      uid,
      vaultKey,
      conversationId,
      peerUid,
      group,
      cachedBlob: blobData ?? undefined,
    });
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
    const isSpoilerHidden = Boolean(attachment.spoiler && !spoilerRevealed);
    const contextText = attachment.alt?.trim() || "";
    const tileNode = (
      <div className={`att-image-tile ${grouped ? "is-grouped" : ""}`}>
        <button
          type="button"
          className={`att-image-btn ${grouped ? "is-grouped" : ""}`}
          aria-label={isSpoilerHidden ? "Reveal spoiler image" : `Preview ${attachment.name}`}
          onClick={() => {
            if (isSpoilerHidden) {
              setSpoilerRevealed(true);
            } else if (onOpenGallery && grouped) {
              onOpenGallery(attachment.id);
            } else {
              setLightboxOpen(true);
            }
          }}
        >
          <img
            src={objectUrl}
            alt={isSpoilerHidden ? "Spoiler image" : contextText || attachment.name}
            className={`att-image ${grouped ? "is-grouped" : ""} ${isSpoilerHidden ? "is-spoiler" : ""}`}
          />
          {isSpoilerHidden && (
            <span className="nx-spoiler-pill" aria-hidden="true">
              <EyeOff size={13} strokeWidth={2.1} className="nx-spoiler-pill-icon" />
              <span>SPOILER</span>
            </span>
          )}
        </button>

        {grouped && !isSpoilerHidden && (
          <button
            type="button"
            className="att-image-dl-btn"
            title={`Download ${attachment.name}`}
            aria-label={`Download ${attachment.name}`}
            onClick={(e) => {
              e.stopPropagation();
              handleDownload();
            }}
          >
            <Download size={13} strokeWidth={2.1} />
          </button>
        )}
      </div>
    );

    return (
      <>
        {grouped ? (
          contextText && !isSpoilerHidden ? (
            <div className="att-image-cell-wrap">
              {tileNode}
              <p className="att-image-context is-grouped">{contextText}</p>
            </div>
          ) : (
            tileNode
          )
        ) : (
          <div className="att-image-wrap">
            {tileNode}
            {contextText && !isSpoilerHidden && (
              <p className="att-image-context">{contextText}</p>
            )}
          </div>
        )}

        {lightboxOpen &&
          createPortal(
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
              <img
                src={objectUrl}
                alt={contextText || attachment.name}
                className="att-lightbox-img nx-pfp-zoom-img"
              />
              {contextText && <p className="att-lightbox-caption">{contextText}</p>}
            </div>,
            document.body
          )}
      </>
    );
  }

  if (isAudioAttachment(attachment) && objectUrl) {
    return (
      <VoiceNotePlayer
        src={objectUrl}
        name={attachment.name}
        sizeLabel={formatFileSize(attachment.size)}
        onDownload={handleDownload}
      />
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
            <button
              type="button"
              className="att-action-btn"
              onClick={handleDownload}
              title="Download"
              aria-label={`Download ${attachment.name}`}
            >
              <Download size={11} strokeWidth={2} />
            </button>
          </div>
        </div>
        <div className="att-doc-body">
          {isMarkdown ? (
            <RichMessageBody text={truncated} disableLinkPreviews />
          ) : (
            <pre className="att-plain-pre">{truncated}</pre>
          )}
        </div>
      </div>
    );
  }

  const isNativeShell =
    typeof window !== "undefined" && (isAndroidClient() || "__TAURI_INTERNALS__" in window);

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
      {attachment.kind === "pdf" && objectUrl && !isNativeShell && (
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
        title={attachment.kind === "pdf" && isNativeShell ? "Save PDF" : "Download"}
        aria-label={`Download ${attachment.name}`}
        onClick={handleDownload}
      >
        <Download size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
