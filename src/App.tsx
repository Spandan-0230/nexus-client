import { lazy, Suspense, useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { LoginCard } from "./components/LoginCard";
import { WindowTitleBar } from "./components/WindowTitleBar";
import {
  logoutCurrentUser,
  readInitialCachedProfile,
  subscribeToAuthState,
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
  // Render immediately on frame 1 (Login or cached Dashboard); Firebase re-validates silently
  const [authReady, setAuthReady] = useState(true);
  const [pendingSetup, setPendingSetup] = useState<{
    userEmail: string;
    suggestedName: string;
  } | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<PendingDeletionInfo | null>(null);
  const [authNotice, setAuthNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [blackout, setBlackout] = useState(false);
  const transitionTimerRef = useRef<number | null>(null);
  const isCompactRef = useRef(
    typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches
  );

  const transitionToProfile = useCallback((nextProfile: NexusUserProfile | null) => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    transitionTimerRef.current = window.setTimeout(() => {
      setProfile(nextProfile);
      setPendingSetup(null);
      setPendingDeletion(null);
      setAuthNotice(null);
      window.setTimeout(() => {
        setBlackout(false);
      }, 40);
    }, 180);
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeToAuthState((state) => {
      setAuthReady(true);
      if (!state) {
        setProfile(null);
        setPendingSetup(null);
        return;
      }
      if (state.status === "authenticated") {
        setProfile(state.profile);
        setPendingSetup(null);
        setPendingDeletion(null);
      } else if (state.status === "needs_setup") {
        setProfile(null);
        setPendingDeletion(null);
        setPendingSetup({
          userEmail: state.userEmail,
          suggestedName: state.suggestedName,
        });
      } else if (state.status === "pending_deletion") {
        setProfile(null);
        setPendingSetup(null);
        setPendingDeletion(state.info);
      } else if (state.status === "purged") {
        setProfile(null);
        setPendingSetup(null);
        setPendingDeletion(null);
        setAuthNotice({ kind: "error", text: state.message });
      } else {
        setProfile(null);
        setPendingSetup(null);
      }
    });

    return () => {
      unsubscribe();
      if (transitionTimerRef.current) {
        window.clearTimeout(transitionTimerRef.current);
      }
    };
  }, []);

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

  const handleLogout = async () => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 180);
    });
    await logoutCurrentUser();
    setProfile(null);
    setPendingSetup(null);
    setPendingDeletion(null);
    setAuthNotice(null);
    window.setTimeout(() => {
      setBlackout(false);
    }, 40);
  };

  const handleAccountDeleted = async (message: string) => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 180);
    });
    setProfile(null);
    setPendingSetup(null);
    setPendingDeletion(null);
    setAuthNotice({ kind: "info", text: message });
    window.setTimeout(() => {
      setBlackout(false);
    }, 40);
  };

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
            profile={profile}
            onLogout={handleLogout}
            onAccountDeleted={handleAccountDeleted}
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

      <div className={`black-fade-curtain ${blackout ? "is-active" : ""}`} aria-hidden="true" />
    </div>
  );
}
