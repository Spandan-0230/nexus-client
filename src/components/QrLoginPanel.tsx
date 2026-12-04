import { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { RefreshCw } from "lucide-react";
import { createQrSession, type QrSessionResponse } from "../services/authBridge";

export function QrLoginPanel() {
  const [session, setSession] = useState<QrSessionResponse | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number>(120);

  const loadQrSession = useCallback(async () => {
    const next = await createQrSession();
    setSession(next);
    setSecondsLeft(next.expiresInSecs);
  }, []);

  useEffect(() => {
    void loadQrSession();
  }, [loadQrSession]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          void loadQrSession();
          return 120;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [loadQrSession]);

  const formattedTime = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;

  return (
    <aside className="qr-panel" aria-label="QR code authentication">
      <h2 className="qr-heading">Login with QR Code</h2>

      <div className="qr-frame">
        <QRCodeSVG
          value={session?.qrPayload ?? "https://nexus.app/auth/qr"}
          size={164}
          bgColor="#ffffff"
          fgColor="#0a0a0a"
          level="M"
        />
        <div className="qr-center-emblem" aria-hidden="true">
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
      </div>

      <p className="qr-caption">
        Scan this with the <strong>Nexus Mobile App</strong> to log in instantly.
      </p>

      <div className="qr-meta-row">
        <span>Expires in {formattedTime}</span>
        <button
          type="button"
          className="qr-refresh-btn"
          onClick={() => void loadQrSession()}
          aria-label="Refresh QR code"
          title="Refresh QR code"
        >
          <RefreshCw size={12} strokeWidth={2.2} />
        </button>
      </div>
    </aside>
  );
}
