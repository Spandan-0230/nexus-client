import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Square, X } from "lucide-react";

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

interface WindowControlsProps {
  variant?: "default" | "circular" | "segmented";
}

export function WindowControls({ variant = "default" }: WindowControlsProps) {
  const handleMinimize = async () => {
    if (!isTauriRuntime()) return;
    try {
      await getCurrentWindow().minimize();
    } catch {
      // ignore window IPC errors
    }
  };

  const handleToggleMaximize = async () => {
    if (!isTauriRuntime()) return;
    try {
      await getCurrentWindow().toggleMaximize();
    } catch {
      // ignore window IPC errors
    }
  };

  const handleClose = async () => {
    if (!isTauriRuntime()) return;
    try {
      await getCurrentWindow().close();
    } catch {
      // ignore window IPC errors
    }
  };

  const isSegmented = variant === "segmented";
  const btnClass = isSegmented
    ? "dash-keyblock-btn"
    : variant === "circular"
      ? "dash-icon-btn"
      : "win-btn";
  const closeClass = isSegmented
    ? "dash-keyblock-btn dash-keyblock-btn--close"
    : variant === "circular"
      ? "dash-icon-btn dash-icon-btn--close"
      : "win-btn win-btn--close";

  return (
    <div className={isSegmented ? "dash-keyblock-group window-controls" : "window-controls"}>
      <button
        type="button"
        className={btnClass}
        aria-label="Minimize window"
        title="Minimize"
        onClick={handleMinimize}
      >
        <Minus size={13.5} strokeWidth={2} />
      </button>
      <button
        type="button"
        className={btnClass}
        aria-label="Maximize or restore window"
        title="Maximize"
        onClick={handleToggleMaximize}
      >
        <Square size={11} strokeWidth={2} />
      </button>
      <button
        type="button"
        className={closeClass}
        aria-label="Close window"
        title="Close"
        onClick={handleClose}
      >
        <X size={13.5} strokeWidth={2} className={isSegmented ? "dash-close-x" : undefined} />
      </button>
    </div>
  );
}

export function WindowTitleBar() {
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-brand">
        <div className="brand-badge" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path
              d="M6 18V6L18 18V6"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <div className="brand-meta">
          <span className="brand-name">Nexus</span>
          <span className="brand-sub">Desktop Client</span>
        </div>
      </div>

      <div className="titlebar-right" data-tauri-drag-region>
        <WindowControls />
      </div>
    </header>
  );
}
