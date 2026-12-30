import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, RefreshCw, WifiOff } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  claimQrSession,
  completeQrSignIn,
  createQrSession,
  toUserErrorMessage,
  type NexusUserProfile,
  type QrSessionResponse,
} from "../services/authBridge";

const QR_POLL_MS = 2_500;
const FALLBACK_TTL_MS = 120_000;

type QrPanelStatus = "loading" | "ready" | "expired" | "offline" | "approving" | "error";

interface QrLoginPanelProps {
  onAuthenticated?: (profile: NexusUserProfile) => void;
}

export function QrLoginPanel({ onAuthenticated }: QrLoginPanelProps) {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 820px)");
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [qrPayload, setQrPayload] = useState<string | null>(null);
  const [status, setStatus] = useState<QrPanelStatus>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeRef = useRef(true);
  const sessionRef = useRef<QrSessionResponse | null>(null);
  const statusRef = useRef<QrPanelStatus>("loading");
  const busyClaimRef = useRef(false);
  const backoffUntilRef = useRef(0);
  const reqSeqRef = useRef(0);
  const expiryTimerRef = useRef<number | null>(null);
  const onAuthRef = useRef(onAuthenticated);
  onAuthRef.current = onAuthenticated;

  const setPanelStatus = useCallback((next: QrPanelStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearExpiryTimer = useCallback(() => {
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
  }, []);

  const expireSessionSilently = useCallback(() => {
    clearExpiryTimer();
    const cur = sessionRef.current;
    sessionRef.current = null;
    if (!activeRef.current || statusRef.current === "approving") return;
    setPanelStatus("expired");
    setErrorMsg(null);
    // One final claim lets the server transaction delete the expired doc right away.
    if (cur?.sessionId && cur?.secret && navigator.onLine) {
      void claimQrSession(cur.sessionId, cur.secret).catch(() => undefined);
    }
  }, [clearExpiryTimer, setPanelStatus]);

  const refreshSession = useCallback(async () => {
    if (!activeRef.current || statusRef.current === "approving") return;
    const seq = (reqSeqRef.current += 1);
    clearExpiryTimer();
    sessionRef.current = null;
    backoffUntilRef.current = 0;

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setPanelStatus("offline");
      setErrorMsg(null);
      return;
    }

    setPanelStatus("loading");
    setErrorMsg(null);
    try {
      const next = await createQrSession();
      if (!activeRef.current || seq !== reqSeqRef.current) return;
      sessionRef.current = next;
      setQrPayload(next.qrPayload);
      setPanelStatus("ready");

      const ttlMs =
        typeof next.expiresAtMs === "number" && next.expiresAtMs > Date.now()
          ? next.expiresAtMs - Date.now()
          : Math.max(15_000, (next.expiresInSecs || 120) * 1000 || FALLBACK_TTL_MS);

      expiryTimerRef.current = window.setTimeout(() => {
        if (!activeRef.current || seq !== reqSeqRef.current) return;
        expireSessionSilently();
      }, ttlMs);
    } catch (err) {
      if (!activeRef.current || seq !== reqSeqRef.current) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        setPanelStatus("offline");
        setErrorMsg(null);
      } else {
        setPanelStatus("error");
        setErrorMsg(toUserErrorMessage(err, "Click QR to retry."));
      }
    }
  }, [clearExpiryTimer, expireSessionSilently, setPanelStatus]);

  useEffect(() => {
    if (isMobile) return;
    activeRef.current = true;
    void refreshSession();

    const poll = window.setInterval(() => {
      if (
        document.hidden ||
        statusRef.current !== "ready" ||
        busyClaimRef.current ||
        Date.now() < backoffUntilRef.current
      ) {
        return;
      }
      if (!navigator.onLine) {
        clearExpiryTimer();
        sessionRef.current = null;
        setPanelStatus("offline");
        setErrorMsg(null);
        return;
      }
      const cur = sessionRef.current;
      if (!cur?.sessionId || !cur?.secret) return;
      if (typeof cur.expiresAtMs === "number" && Date.now() >= cur.expiresAtMs) {
        expireSessionSilently();
        return;
      }

      const seq = reqSeqRef.current;
      busyClaimRef.current = true;
      void claimQrSession(cur.sessionId, cur.secret)
        .then(async (res) => {
          if (!activeRef.current || seq !== reqSeqRef.current || statusRef.current === "approving") {
            return;
          }
          if (res.status === "rate_limited") {
            backoffUntilRef.current = Date.now() + 10_000;
            return;
          }
          if (res.status === "error") {
            if (!navigator.onLine) {
              clearExpiryTimer();
              sessionRef.current = null;
              setPanelStatus("offline");
              setErrorMsg(null);
            } else {
              backoffUntilRef.current = Date.now() + 5_000;
            }
            return;
          }
          if (res.status === "expired") {
            clearExpiryTimer();
            sessionRef.current = null;
            setPanelStatus("expired");
            setErrorMsg(null);
            return;
          }
          if (res.status === "approved") {
            clearExpiryTimer();
            sessionRef.current = null;
            setPanelStatus("approving");
            setErrorMsg(null);
            try {
              const authRes = await completeQrSignIn(res.customToken);
              if (!activeRef.current) return;
              if (authRes.status === "authenticated") {
                onAuthRef.current?.(authRes.profile);
              } else if (authRes.status === "pending_deletion" || authRes.status === "purged") {
                setPanelStatus("error");
                setErrorMsg(
                  authRes.status === "pending_deletion"
                    ? "This account is scheduled for deletion. Sign in with email/password to recover it."
                    : "This account has been deleted."
                );
              } else {
                setPanelStatus("error");
                setErrorMsg("Finish account setup using email/OAuth sign-in, then retry QR login.");
              }
            } catch (err) {
              if (!activeRef.current) return;
              setPanelStatus("error");
              setErrorMsg(toUserErrorMessage(err, "QR sign-in failed. Click QR to retry."));
            }
          }
        })
        .catch(() => {
          if (!activeRef.current || seq !== reqSeqRef.current) return;
          if (!navigator.onLine) {
            clearExpiryTimer();
            sessionRef.current = null;
            setPanelStatus("offline");
            setErrorMsg(null);
          } else {
            backoffUntilRef.current = Date.now() + 5_000;
          }
        })
        .finally(() => {
          busyClaimRef.current = false;
        });
    }, QR_POLL_MS);

    const onOffline = () => {
      if (!activeRef.current || statusRef.current === "approving") return;
      reqSeqRef.current += 1;
      clearExpiryTimer();
      sessionRef.current = null;
      setPanelStatus("offline");
      setErrorMsg(null);
    };

    const onOnline = () => {
      if (!activeRef.current || statusRef.current === "approving") return;
      void refreshSession();
    };

    const onVisible = () => {
      if (document.hidden || !activeRef.current || statusRef.current === "approving") return;
      if (statusRef.current === "offline" && navigator.onLine) {
        void refreshSession();
        return;
      }
      const cur = sessionRef.current;
      if (cur && typeof cur.expiresAtMs === "number" && Date.now() >= cur.expiresAtMs) {
        expireSessionSilently();
      }
    };

    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      activeRef.current = false;
      reqSeqRef.current += 1;
      clearExpiryTimer();
      window.clearInterval(poll);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [clearExpiryTimer, expireSessionSilently, isMobile, refreshSession, setPanelStatus]);

  if (isMobile) return null;

  const isOverlayState =
    status === "expired" ||
    status === "offline" ||
    status === "approving" ||
    status === "error";

  return (
    <aside className="qr-panel" aria-label="QR code authentication">
      <h2 className="qr-heading">Login with QR Code</h2>

      <button
        type="button"
        className={`qr-frame qr-frame-btn ${isOverlayState ? "is-approved" : ""}`}
        aria-label={
          status === "offline"
            ? "Offline. Waiting for connection to refresh QR code."
            : "Click to refresh QR code"
        }
        title="Click to refresh QR code"
        disabled={status === "approving"}
        onClick={() => void refreshSession()}
      >
        {qrPayload ? (
          <QRCodeSVG
            value={qrPayload}
            size={168}
            marginSize={2}
            bgColor="#ffffff"
            fgColor="#0a0a0a"
            level="H"
          />
        ) : (
          <div className="qr-placeholder">
            {status === "offline" ? (
              <WifiOff size={22} strokeWidth={2} />
            ) : status === "error" || status === "expired" ? (
              <RefreshCw size={22} strokeWidth={2} />
            ) : (
              <Loader2 size={22} className="is-spinning" />
            )}
          </div>
        )}

        {qrPayload && status === "ready" && (
          <div className="qr-center-emblem" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
              <path
                d="M6 18V6L18 18V6"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
        )}

        {status === "approving" && (
          <div className="qr-overlay-approved">
            <Check size={24} strokeWidth={2.6} />
            <span>Signing in…</span>
          </div>
        )}

        {qrPayload && status === "expired" && (
          <div className="qr-overlay-refresh">
            <RefreshCw size={20} strokeWidth={2.1} />
            <span>Click to refresh</span>
          </div>
        )}

        {qrPayload && status === "offline" && (
          <div className="qr-overlay-refresh">
            <WifiOff size={20} strokeWidth={2.1} />
            <span>Offline</span>
          </div>
        )}
      </button>

      <p className="qr-caption">
        {status === "offline" ? (
          "Reconnecting automatically…"
        ) : status === "expired" ? (
          "QR expired. Click to reload."
        ) : errorMsg ? (
          errorMsg
        ) : (
          <>
            Scan with <strong>Nexus Mobile</strong> to log in.
          </>
        )}
      </p>
    </aside>
  );
}
