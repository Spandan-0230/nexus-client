import { lazy, Suspense, useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { LoginCard } from "./components/LoginCard";
import { NotificationToast } from "./components/NotificationToast";
import { WindowTitleBar } from "./components/WindowTitleBar";
import { auth, isFirestoreAssertionError } from "./lib/firebase";
import {
  isAuthSessionActive,
  logoutCurrentUser,
  readInitialCachedProfile,
  subscribeToAuthState,
  waitForFirebaseAuthReady,
  type NexusUserProfile,
  type PendingDeletionInfo,
} from "./services/authBridge";

const Dashboard = lazy(() =>
  import("./components/Dashboard").then((mod) => ({ default: mod.Dashboard }))
);

function StartupSplash() {
  return (
    <div className="startup-black" role="status" aria-label="Loading Nexus">
      <div className="startup-wordmark">NEXUS</div>
    </div>
  );
}

export default function App() {
  const [pointerOffset, setPointerOffset] = useState({ x: 0, y: 0 });
  const [profile, setProfile] = useState<NexusUserProfile | null>(() =>
    readInitialCachedProfile()
  );
  // Render immediately on frame 1 (Login or cached Dashboard); gate Firestore calls until Auth hydrates
  const [authReady, setAuthReady] = useState(true);
  const [authVerified, setAuthVerified] = useState<boolean>(() => isAuthSessionActive());
  const [pendingSetup, setPendingSetup] = useState<{
    userEmail: string;
    suggestedName: string;
  } | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<PendingDeletionInfo | null>(null);
  const [authNotice, setAuthNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [blackout, setBlackout] = useState(false);
  const [syncCrashed, setSyncCrashed] = useState(false);
  const transitionTimerRef = useRef<number | null>(null);
  const isCompactRef = useRef(
    typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches
  );

  // Catch fatal Firestore internal queue assertions (ca9 / b815) on Desktop & Android
  // so the user gets a one-tap reconnect banner instead of silent broken sync or blackouts.
  useEffect(() => {
    const handleRejection = (e: PromiseRejectionEvent) => {
      if (isFirestoreAssertionError(e.reason)) {
        e.preventDefault();
        setSyncCrashed(true);
      }
    };
    const handleError = (e: ErrorEvent) => {
      if (isFirestoreAssertionError(e.error || e.message)) {
        e.preventDefault();
        setSyncCrashed(true);
      }
    };
    window.addEventListener("unhandledrejection", handleRejection);
    window.addEventListener("error", handleError);
    return () => {
      window.removeEventListener("unhandledrejection", handleRejection);
      window.removeEventListener("error", handleError);
    };
  }, []);

  const transitionToProfile = useCallback((nextProfile: NexusUserProfile | null) => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    transitionTimerRef.current = window.setTimeout(() => {
      // Guard against a background pending-deletion check signing out during the blackout
      if (nextProfile && auth.currentUser?.uid !== nextProfile.uid) {
        setBlackout(false);
        return;
      }
      setProfile(nextProfile);
      setAuthVerified(Boolean(nextProfile));
      setPendingSetup(null);
      setPendingDeletion(null);
      setAuthNotice(null);
      window.setTimeout(() => {
        setBlackout(false);
      }, 40);
    }, 180);
  }, []);

  // Desktop native-app polish: remove WebView2 browser context menu & reload/print accelerators
  useEffect(() => {
    const handleContextMenu = (e: globalThis.MouseEvent) => {
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, [contenteditable='true']")
      ) {
        return;
      }
      e.preventDefault();
    };

    const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isTauri) return;
      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      const target = e.target;
      const inEditable =
        target instanceof Element &&
        Boolean(target.closest("input, textarea, [contenteditable='true']"));
      const isReload = e.key === "F5" || (mod && key === "r");
      const isBrowserUtil = mod && (key === "p" || key === "s" || key === "u");
      const isAltNav =
        !inEditable && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight");
      const isDevTools =
        import.meta.env.PROD &&
        (e.key === "F12" || (mod && e.shiftKey && key === "i"));

      if (isReload || isBrowserUtil || isAltNav || isDevTools) {
        e.preventDefault();
      }
    };

    window.addEventListener("contextmenu", handleContextMenu);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("contextmenu", handleContextMenu);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeToAuthState((state) => {
      setAuthReady(true);
      if (!state) {
        setProfile(null);
        setAuthVerified(false);
        setPendingSetup(null);
        setPendingDeletion(null);
        return;
      }
      if (state.status === "authenticated") {
        setProfile(state.profile);
        setAuthVerified(true);
        setPendingSetup(null);
        setPendingDeletion(null);
      } else if (state.status === "needs_setup") {
        setProfile(null);
        setAuthVerified(false);
        setPendingDeletion(null);
        setPendingSetup({
          userEmail: state.userEmail,
          suggestedName: state.suggestedName,
        });
      } else if (state.status === "pending_deletion") {
        setProfile(null);
        setAuthVerified(false);
        setPendingSetup(null);
        setPendingDeletion(state.info);
      } else if (state.status === "purged") {
        setProfile(null);
        setAuthVerified(false);
        setPendingSetup(null);
        setPendingDeletion(null);
        setAuthNotice({ kind: "error", text: state.message });
      } else {
        setProfile(null);
        setAuthVerified(false);
        setPendingSetup(null);
        setPendingDeletion(null);
      }
    });

    return () => {
      unsubscribe();
      if (transitionTimerRef.current) {
        window.clearTimeout(transitionTimerRef.current);
      }
    };
  }, []);

  const profileUid = profile?.uid ?? null;
  useEffect(() => {
    if (!profileUid || authVerified) return;
    let active = true;
    void waitForFirebaseAuthReady(5_000).then((hasSession) => {
      if (!active) return;
      if (hasSession && auth.currentUser?.uid === profileUid) {
        setAuthVerified(true);
      } else {
        setProfile(null);
        setAuthVerified(false);
      }
    });
    return () => {
      active = false;
    };
  }, [profileUid, authVerified]);

  const handlePointerMove = (e: MouseEvent<HTMLDivElement>) => {
    if (profile || isCompactRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const y = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    setPointerOffset({ x, y });
  };

  const handlePointerLeave = () => {
    if (isCompactRef.current) return;
    setPointerOffset({ x: 0, y: 0 });
  };

  const handleLogout = useCallback(async () => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 160);
    });
    let logoutTimeoutId: number | null = null;
    try {
      await Promise.race([
        logoutCurrentUser(),
        new Promise<void>((resolve) => {
          logoutTimeoutId = window.setTimeout(resolve, 5000);
        }),
      ]);
    } catch {
      // Never block returning to the login screen on logout cleanup errors
    } finally {
      if (logoutTimeoutId !== null) {
        window.clearTimeout(logoutTimeoutId);
      }
      setProfile(null);
      setAuthVerified(false);
      setPendingSetup(null);
      setPendingDeletion(null);
      setAuthNotice(null);
      transitionTimerRef.current = window.setTimeout(() => {
        setBlackout(false);
        transitionTimerRef.current = null;
      }, 40);
    }
  }, []);

  const handleAccountDeleted = useCallback(async (message: string) => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 160);
    });
    setProfile(null);
    setAuthVerified(false);
    setPendingSetup(null);
    setPendingDeletion(null);
    setAuthNotice({ kind: "info", text: message });
    transitionTimerRef.current = window.setTimeout(() => {
      setBlackout(false);
      transitionTimerRef.current = null;
    }, 40);
  }, []);

  const handleProfileUpdated = useCallback((nextProfile: NexusUserProfile) => {
    setProfile(nextProfile);
  }, []);

  return (
    <div
      className="app-shell"
      onMouseMove={handlePointerMove}
      onMouseLeave={handlePointerLeave}
    >
      {!authReady ? (
        <StartupSplash />
      ) : profile ? (
        <Suspense fallback={<StartupSplash />}>
          <Dashboard
            key={profile.uid}
            profile={profile}
            authVerified={authVerified}
            onLogout={handleLogout}
            onAccountDeleted={handleAccountDeleted}
            onProfileUpdated={handleProfileUpdated}
          />
        </Suspense>
      ) : (
        <>
          <WindowTitleBar />
          <main className="auth-stage">
            <LoginCard
              tiltX={pointerOffset.x}
              tiltY={-pointerOffset.y}
              initialSetup={pendingSetup}
              initialPendingDeletion={pendingDeletion}
              initialNotice={authNotice}
              onNoticeConsumed={() => setAuthNotice(null)}
              onClearPendingDeletion={() => setPendingDeletion(null)}
              onAuthenticated={transitionToProfile}
            />
          </main>
        </>
      )}

      {syncCrashed && (
        <div
          role="alert"
          style={{
            position: "fixed",
            bottom: "max(16px, env(safe-area-inset-bottom))",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1350,
            background: "#111114",
            border: "1px solid rgba(255,255,255,0.18)",
            borderRadius: "9999px",
            padding: "8px 10px 8px 16px",
            display: "flex",
            alignItems: "center",
            gap: "12px",
            color: "#f4f4f5",
            fontSize: "12px",
            boxShadow: "0 12px 32px rgba(0,0,0,0.85)",
          }}
        >
          <span>Sync interrupted. Reconnect to resume.</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: "5px 12px",
              borderRadius: "9999px",
              border: "none",
              background: "#ffffff",
              color: "#000000",
              fontSize: "11.5px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Reconnect
          </button>
        </div>
      )}

      <NotificationToast />
      <div className={`black-fade-curtain ${blackout ? "is-active" : ""}`} aria-hidden="true" />
    </div>
  );
}
