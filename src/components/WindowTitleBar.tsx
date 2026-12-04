import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Square, X } from "lucide-react";

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function WindowTitleBar() {
  const handleMinimize = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().minimize();
  };

  const handleToggleMaximize = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().toggleMaximize();
  };

  const handleClose = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().close();
  };

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-brand">
        <div className="brand-badge" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 18V6L12 13L19 6V18"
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

      <div className="titlebar-right">
        <div className="status-pill">
          <span className="status-dot" />
          <span>ORBIT · READY</span>
        </div>

        <div className="window-controls">
          <button
            type="button"
            className="win-btn"
            aria-label="Minimize window"
            title="Minimize"
            onClick={handleMinimize}
          >
            <Minus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="win-btn"
            aria-label="Maximize or restore window"
            title="Maximize"
            onClick={handleToggleMaximize}
          >
            <Square size={11.5} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="win-btn win-btn--close"
            aria-label="Close window"
            title="Close"
            onClick={handleClose}
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>
      </div>
    </header>
  );
}
