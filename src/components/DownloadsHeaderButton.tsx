import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, Download, FolderOpen, RotateCcw, Trash2, X } from "lucide-react";
import { formatFileSize } from "../services/chatSync";
import { isAndroidClient } from "../services/deviceSessionService";
import {
  cancelDownloadItem,
  canRetryDownloadItem,
  clearFinishedDownloads,
  formatEta,
  formatSpeed,
  openDownloadItem,
  retryDownloadItem,
  revealDownloadItem,
  useDownloads,
} from "../services/downloadManager";

const RING_R = 11.5;
const RING_C = 2 * Math.PI * RING_R;

export function DownloadsHeaderButton() {
  const items = useDownloads();
  const [open, setOpen] = useState(false);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number }>({
    top: 52,
    right: 12,
  });
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const stats = useMemo(() => {
    const active = items.filter((i) => i.status === "downloading");
    const failedCount = items.filter((i) => i.status === "failed").length;
    const totalBytes = active.reduce((acc, i) => acc + Math.max(1, i.size), 0);
    const doneBytes = active.reduce((acc, i) => acc + i.bytesDone, 0);
    const overallPct =
      active.length > 0 ? Math.min(99, Math.max(4, Math.round((doneBytes / totalBytes) * 100))) : 0;
    return {
      activeCount: active.length,
      failedCount,
      overallPct,
      hasFinished: items.some((i) => i.status !== "downloading"),
    };
  }, [items]);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect) return;
      setAnchorPos({
        top: Math.round(rect.bottom + 10),
        right: Math.max(10, Math.round(window.innerWidth - rect.right - 8)),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onOutside);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      window.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("keydown", onEsc, true);
    };
  }, [open]);

  const showRing = stats.activeCount > 0;
  const isErrorOnly = stats.failedCount > 0 && stats.activeCount === 0;
  const dashOffset = RING_C * (1 - stats.overallPct / 100);

  return (
    <div className="nx-dl-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`dash-icon-btn dash-icon-btn--sq nx-dl-trigger ${isErrorOnly ? "is-error" : ""} ${stats.activeCount > 0 ? "is-active" : ""}`}
        aria-label={
          stats.activeCount > 0
            ? `Downloads (${stats.activeCount} active)`
            : stats.failedCount > 0
              ? `Downloads (${stats.failedCount} failed)`
              : "Downloads"
        }
        aria-expanded={open}
        title={
          stats.activeCount > 0
            ? `Downloading ${stats.activeCount} file${stats.activeCount === 1 ? "" : "s"} (${stats.overallPct}%)`
            : stats.failedCount > 0
              ? `${stats.failedCount} download${stats.failedCount === 1 ? "" : "s"} failed`
              : "Downloads"
        }
        onClick={() => setOpen((v) => !v)}
      >
        {showRing && (
          <svg className="nx-dl-ring" viewBox="0 0 28 28" aria-hidden="true">
            <circle
              className="nx-dl-ring-track"
              cx="14"
              cy="14"
              r={RING_R}
              fill="none"
              strokeWidth="2"
            />
            <circle
              className="nx-dl-ring-fill"
              cx="14"
              cy="14"
              r={RING_R}
              fill="none"
              strokeWidth="2"
              strokeDasharray={RING_C}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
            />
          </svg>
        )}
        <Download size={14.5} strokeWidth={2} />
        {stats.activeCount > 0 && (
          <span className="nx-dl-count" aria-hidden="true">
            {stats.activeCount}
          </span>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="nx-dl-popover"
            role="region"
            aria-label="Downloads"
            style={{ top: anchorPos.top, right: anchorPos.right }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="nx-dl-head">
              <span>
                Downloads
                {stats.activeCount > 0 && (
                  <em className="nx-dl-head-count"> · {stats.activeCount} active</em>
                )}
              </span>
              {stats.hasFinished && (
                <button
                  type="button"
                  className="nx-dl-clear-btn"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearFinishedDownloads();
                  }}
                >
                  <Trash2 size={11.5} strokeWidth={2} />
                  <span>Clear</span>
                </button>
              )}
            </div>

            <div className="nx-dl-list">
              {items.length === 0 ? (
                <div className="nx-dl-empty">No recent downloads.</div>
              ) : (
                items.map((item) => {
                  const isDone = item.status === "completed";
                  const isFail = item.status === "failed";
                  const isCancelled = item.status === "cancelled";
                  const isActive = item.status === "downloading";
                  return (
                    <div
                      key={item.id}
                      className={`nx-dl-row ${isDone ? "is-clickable" : ""} ${isFail ? "is-failed" : ""}`}
                      title={isFail ? (item.error || "Download failed") : (item.path || item.error || item.name)}
                    >
                      <div
                        className="nx-dl-row-main"
                        style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}
                        role={isDone ? "button" : undefined}
                        tabIndex={isDone ? 0 : undefined}
                        onClick={() => {
                          if (isDone) void openDownloadItem(item);
                        }}
                        onKeyDown={(e) => {
                          if (isDone && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            void openDownloadItem(item);
                          }
                        }}
                      >
                        <div className="nx-dl-row-icon">
                          {isDone ? (
                            <Check size={13} strokeWidth={2.4} />
                          ) : isFail ? (
                            <AlertCircle size={13} strokeWidth={2.2} />
                          ) : isCancelled ? (
                            <X size={13} strokeWidth={2.2} />
                          ) : (
                            <Download size={13} strokeWidth={2.1} />
                          )}
                        </div>

                        <div className="nx-dl-row-body">
                          <span className="nx-dl-row-name">{item.name}</span>
                          {isActive ? (
                            <>
                              <div className="nx-dl-bar">
                                <span
                                  className="nx-dl-bar-fill"
                                  style={{ width: `${item.progressPct}%` }}
                                />
                              </div>
                              <span className="nx-dl-row-meta">
                                {item.progressPct}% · {formatSpeed(item.speedBps)} · {formatEta(item.etaSecs)}
                              </span>
                            </>
                          ) : isFail ? (
                            <span className="nx-dl-row-meta is-error">
                              {item.error || "Download failed"}
                            </span>
                          ) : isCancelled ? (
                            <span className="nx-dl-row-meta">Cancelled</span>
                          ) : (
                            <span className="nx-dl-row-meta">
                              {formatFileSize(item.size)}
                              {item.path ? ` · ${item.path}` : ""}
                            </span>
                          )}
                        </div>
                      </div>

                      {isActive && (
                        <button
                          type="button"
                          className="nx-dl-folder-btn"
                          title="Cancel download"
                          aria-label={`Cancel ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            cancelDownloadItem(item.id);
                          }}
                        >
                          <X size={13.5} strokeWidth={2} />
                        </button>
                      )}

                      {isFail && canRetryDownloadItem(item.id) && (
                        <button
                          type="button"
                          className="nx-dl-folder-btn"
                          title="Retry download"
                          aria-label={`Retry ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void retryDownloadItem(item.id);
                          }}
                        >
                          <RotateCcw size={13} strokeWidth={2} />
                        </button>
                      )}

                      {isDone && (item.path || item.uri) && (
                        <button
                          type="button"
                          className="nx-dl-folder-btn"
                          title={
                            isAndroidClient()
                              ? item.isImage
                                ? "Open Gallery"
                                : "Open Downloads"
                              : `Show in folder: ${item.path}`
                          }
                          aria-label={
                            isAndroidClient()
                              ? item.isImage
                                ? "Open Gallery"
                                : "Open Downloads"
                              : `Show ${item.name} in folder`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            void revealDownloadItem(item);
                          }}
                        >
                          <FolderOpen size={13.5} strokeWidth={1.9} />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
