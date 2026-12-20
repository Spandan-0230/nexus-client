import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Dashboard } from "./components/Dashboard";
import { LoginCard } from "./components/LoginCard";
import { WindowTitleBar } from "./components/WindowTitleBar";
import {
  logoutCurrentUser,
  subscribeToAuthState,
  type NexusUserProfile,
  type PendingDeletionInfo,
} from "./services/authBridge";

export default function App() {
  const [pointerOffset, setPointerOffset] = useState({ x: 0, y: 0 });
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<NexusUserProfile | null>(null);
  const [pendingSetup, setPendingSetup] = useState<{
    userEmail: string;
    suggestedName: string;
  } | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<PendingDeletionInfo | null>(null);
  const [authNotice, setAuthNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [blackout, setBlackout] = useState(false);
  const transitionTimerRef = useRef<number | null>(null);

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
      }, 60);
    }, 320);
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
    if (profile) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const y = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    setPointerOffset({ x, y });
  };

  const handlePointerLeave = () => {
    setPointerOffset({ x: 0, y: 0 });
  };

  const handleLogout = async () => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 300);
    });
    await logoutCurrentUser();
    setProfile(null);
    setPendingSetup(null);
    setPendingDeletion(null);
    setAuthNotice(null);
    window.setTimeout(() => {
      setBlackout(false);
    }, 60);
  };

  const handleAccountDeleted = async (message: string) => {
    if (transitionTimerRef.current) {
      window.clearTimeout(transitionTimerRef.current);
    }
    setBlackout(true);
    await new Promise<void>((resolve) => {
      transitionTimerRef.current = window.setTimeout(resolve, 300);
    });
    setProfile(null);
    setPendingSetup(null);
    setPendingDeletion(null);
    setAuthNotice({ kind: "info", text: message });
    window.setTimeout(() => {
      setBlackout(false);
    }, 60);
  };

  return (
    <div
      className="app-shell"
      onMouseMove={handlePointerMove}
      onMouseLeave={handlePointerLeave}
    >
      {!authReady ? (
        <div className="startup-black" />
      ) : profile ? (
        <Dashboard
          profile={profile}
          onLogout={handleLogout}
          onAccountDeleted={handleAccountDeleted}
        />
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
