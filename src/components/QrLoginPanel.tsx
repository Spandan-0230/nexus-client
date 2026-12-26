import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, RefreshCw } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  claimQrSession,
  completeQrSignIn,
  createQrSession,
  type NexusUserProfile,
  type QrSessionResponse,
} from "../services/authBridge";

const QR_REFRESH_MS = 30_000;
const QR_POLL_MS = 1_200;

interface QrLoginPanelProps {
  onAuthenticated?: (profile: NexusUserProfile) => void;
}

export function QrLoginPanel({ onAuthenticated }: QrLoginPanelProps) {
  const [isMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches
  );
  const [session, setSession] = useState<QrSessionResponse | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(30);
  const [status, setStatus] = useState<"loading" | "ready" | "approving" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeRef = useRef(true);
  const sessionRef = useRef<QrSessionResponse | null>(null);
  const busyClaimRef = useRef(false);
  const onAuthRef = useRef(onAuthenticated);
  onAuthRef.current = onAuthenticated;

  const refreshSession = useCallback(async () => {
    setStatus("loading");
    setErrorMsg(null);
    try {
      const next = await createQrSession();
      if (!activeRef.current) return;
      sessionRef.current = next;
      setSession(next);
      setSecondsLeft(Math.max(1, next.expiresInSecs || 30));
      setStatus("ready");
    } catch {
      if (!activeRef.current) return;
      setStatus("error");
      setErrorMsg("Unable to load QR code.");
    }
  }, []);

  useEffect(() => {
    if (isMobile) return;
    activeRef.current = true;
    void refreshSession();

    const countdown = window.setInterval(() => {
      if (document.hidden) return;
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          void refreshSession();
          return 30;
        }
        return prev - 1;
      });
    }, 1000);

    const poll = window.setInterval(() => {
      if (document.hidden || busyClaimRef.current) return;
      const cur = sessionRef.current;
      if (!cur?.sessionId || !cur?.secret) return;
      busyClaimRef.current = true;
      void claimQrSession(cur.sessionId, cur.secret)
        .then(async (res) => {
          if (!activeRef.current) return;
          if (res.status === "expired") {
            void refreshSession();
            return;
          }
          if (res.status === "approved") {
            setStatus("approving");
            window.clearInterval(countdown);
            window.clearInterval(poll);
            const authRes = await completeQrSignIn(res.customToken);
            if (!activeRef.current) return;
            if (authRes.status === "authenticated") {
              onAuthRef.current?.(authRes.profile);
            } else {
              setStatus("error");
              setErrorMsg("Account setup is incomplete on this profile.");
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          busyClaimRef.current = false;
        });
    }, QR_POLL_MS);

    // Extra safety timer so a hidden/throttled tab always gets a fresh code on return
    const onVisible = () => {
      if (!document.hidden) {
        const cur = sessionRef.current;
        if (!cur?.expiresAtMs || Date.now() >= cur.expiresAtMs - 3000) {
          void refreshSession();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    // Keep unused warning quiet if QR_REFRESH_MS isn't referenced directly
    void QR_REFRESH_MS;

    return () => {
      activeRef.current = false;
      window.clearInterval(countdown);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isMobile, refreshSession]);

  if (isMobile) return null;

  return (
    <aside className="qr-panel" aria-label="QR code authentication">
      <h2 className="qr-heading">Login with QR Code</h2>

      <div className={`qr-frame ${status === "approving" ? "is-approved" : ""}`}>
        {session?.qrPayload ? (
          <QRCodeSVG
            value={session.qrPayload}
            size={164}
            bgColor="#ffffff"
            fgColor="#0a0a0a"
            level="M"
          />
        ) : (
          <div className="qr-placeholder">
            {status === "error" ? (
              <button type="button" className="qr-retry-btn" onClick={() => void refreshSession()}>
                <RefreshCw size={18} strokeWidth={2} />
              </button>
            ) : (
              <Loader2 size={22} className="is-spinning" />
            )}
          </div>
        )}
        <div className="qr-center-emblem" aria-hidden="true">
          {status === "approving" ? (
            <Check size={16} strokeWidth={2.6} />
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path
                d="M6 18V6L18 18V6"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </div>
        {status === "approving" && (
          <div className="qr-overlay-approved">
            <Check size={24} strokeWidth={2.6} />
            <span>Signing in…</span>
          </div>
        )}
      </div>

      <p className="qr-caption">
        {errorMsg ? (
          errorMsg
        ) : (
          <>
            Scan with <strong>Nexus Mobile</strong> to log in instantly.
          </>
        )}
      </p>

      <div className="qr-timer-row">
        <span className="qr-timer-bar">
          <span
            className="qr-timer-fill"
            style={{ width: `${Math.min(100, Math.max(0, (secondsLeft / 30) * 100))}%` }}
          />
        </span>
        <button
          type="button"
          className="qr-timer-btn"
          title="Refresh QR code"
          onClick={() => void refreshSession()}
        >
          <span>{secondsLeft}s</span>
          <RefreshCw size={11} strokeWidth={2.1} />
        </button>
      </div>
    </aside>
  );
}
