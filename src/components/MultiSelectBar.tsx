import { useEffect, useState } from "react";
import { Copy, Forward, Trash2, X } from "lucide-react";

interface MultiSelectBarProps {
  selectedCount: number;
  deletableCount: number;
  busy?: boolean;
  allSelected?: boolean;
  onSelectAll?: () => void;
  onCopy: () => void;
  onForward?: () => void;
  onDelete: () => Promise<void>;
  onCancel: () => void;
}

export function MultiSelectBar({
  selectedCount,
  deletableCount,
  busy = false,
  allSelected = false,
  onSelectAll,
  onCopy,
  onForward,
  onDelete,
  onCancel,
}: MultiSelectBarProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => {
    setConfirmingDelete(false);
  }, [selectedCount, deletableCount]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (busy) return;
        if (confirmingDelete) {
          setConfirmingDelete(false);
        } else {
          onCancel();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, confirmingDelete, onCancel]);

  return (
    <div className="nx-select-bar" role="region" aria-label="Selected message actions">
      <div className="nx-select-bar-left">
        <button
          type="button"
          className="nx-select-close"
          aria-label="Exit selection mode"
          title="Cancel (Esc)"
          disabled={busy}
          onClick={onCancel}
        >
          <X size={15} strokeWidth={2} />
        </button>
        <span className="nx-select-count">
          {confirmingDelete
            ? `Delete ${deletableCount} message${deletableCount === 1 ? "" : "s"}?`
            : `${selectedCount} selected`}
        </span>
      </div>

      <div className="nx-select-bar-actions">
        {confirmingDelete ? (
          <>
            <button
              type="button"
              className="nx-select-btn"
              disabled={busy}
              onClick={() => setConfirmingDelete(false)}
            >
              Keep
            </button>
            <button
              type="button"
              className="nx-select-btn is-danger"
              disabled={busy || deletableCount === 0}
              onClick={() => {
                void onDelete()
                  .catch(() => undefined)
                  .finally(() => setConfirmingDelete(false));
              }}
            >
              <Trash2 size={13.5} strokeWidth={2} />
              <span>{busy ? "Deleting..." : "Delete"}</span>
            </button>
          </>
        ) : (
          <>
            {onSelectAll && (
              <button
                type="button"
                className="nx-select-btn"
                disabled={busy}
                onClick={onSelectAll}
              >
                <span>{allSelected ? "None" : "All"}</span>
              </button>
            )}
            <button
              type="button"
              className="nx-select-btn"
              disabled={busy || selectedCount === 0}
              onClick={onCopy}
            >
              <Copy size={13.5} strokeWidth={2} />
              <span>Copy</span>
            </button>
            {onForward && (
              <button
                type="button"
                className="nx-select-btn"
                disabled={busy || selectedCount === 0}
                onClick={onForward}
              >
                <Forward size={13.5} strokeWidth={2} />
                <span>Forward</span>
              </button>
            )}
            {deletableCount > 0 && (
              <button
                type="button"
                className="nx-select-btn is-danger"
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                <Trash2 size={13.5} strokeWidth={2} />
                <span>Delete ({deletableCount})</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
