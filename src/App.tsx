import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Dashboard } from "./components/Dashboard";
import { LoginCard } from "./components/LoginCard";
import { WindowTitleBar } from "./components/WindowTitleBar";
import {
  logoutCurrentUser,
  subscribeToAuthState,
  type NexusUserProfile,
} from "./services/authBridge";

export default function App() {
  const [pointerOffset, setPointerOffset] = useState({ x: 0, y: 0 });
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<NexusUserProfile | null>(null);
  const [pendingSetup, setPendingSetup] = useState<{
    userEmail: string;
    suggestedName: string;
  } | null>(null);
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
      } else if (state.status === "needs_setup") {
        setProfile(null);
        setPendingSetup({
          userEmail: state.userEmail,
          suggestedName: state.suggestedName,
        });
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
        <Dashboard profile={profile} onLogout={handleLogout} />
      ) : (
        <>
          <WindowTitleBar />
          <main className="auth-stage">
            <LoginCard
              tiltX={pointerOffset.x}
              tiltY={-pointerOffset.y}
              initialSetup={pendingSetup}
              onAuthenticated={transitionToProfile}
            />
          </main>
        </>
      )}

      <div className={`black-fade-curtain ${blackout ? "is-active" : ""}`} aria-hidden="true" />
    </div>
  );
}
