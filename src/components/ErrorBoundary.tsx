import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const raw = error?.message || "";
    const clean = /INTERNAL ASSERTION FAILED|ID:\s*(ca9|b815|0xda08)/i.test(raw)
      ? "Sync lost connection unexpectedly. Reload Nexus to continue."
      : "An unexpected display error occurred. Reload Nexus to continue.";
    return { hasError: true, message: clean };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV) {
      console.error("[Nexus] UI error caught by ErrorBoundary:", error, info.componentStack);
    }
  }

  handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            minHeight: "100dvh",
            background: "#000000",
            color: "#f4f4f5",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "12px",
            padding: "24px",
            textAlign: "center",
            fontFamily: "system-ui, -apple-system, sans-serif",
          }}
        >
          <div style={{ fontSize: "15px", fontWeight: 700, letterSpacing: "0.08em" }}>NEXUS</div>
          <div style={{ fontSize: "14px", fontWeight: 600 }}>Something interrupted this view</div>
          <div style={{ fontSize: "12px", color: "#a1a1aa", maxWidth: "320px", lineHeight: 1.45 }}>
            {this.state.message}
          </div>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              marginTop: "6px",
              padding: "9px 18px",
              borderRadius: "9999px",
              border: "none",
              background: "#ffffff",
              color: "#000000",
              fontSize: "12.5px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Reload Nexus
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
