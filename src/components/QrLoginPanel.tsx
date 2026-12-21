import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { createQrSession, type QrSessionResponse } from "../services/authBridge";

export function QrLoginPanel() {
  const [isMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches
  );
  const [session, setSession] = useState<QrSessionResponse | null>(null);

  useEffect(() => {
    if (isMobile) return;
    void createQrSession().then(setSession);
  }, [isMobile]);

  if (isMobile) return null;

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
              d="M6 18V6L18 18V6"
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
    </aside>
  );
}
