import { useState, type MouseEvent } from "react";
import { FloatingBackground } from "./components/FloatingBackground";
import { LoginCard } from "./components/LoginCard";
import { WindowTitleBar } from "./components/WindowTitleBar";

export default function App() {
  const [pointerOffset, setPointerOffset] = useState({ x: 0, y: 0 });

  const handlePointerMove = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const y = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    setPointerOffset({ x, y });
  };

  const handlePointerLeave = () => {
    setPointerOffset({ x: 0, y: 0 });
  };

  return (
    <div
      className="app-shell"
      onMouseMove={handlePointerMove}
      onMouseLeave={handlePointerLeave}
    >
      <FloatingBackground offsetX={pointerOffset.x} offsetY={pointerOffset.y} />
      <WindowTitleBar />

      <main className="auth-stage">
        <LoginCard tiltX={pointerOffset.x} tiltY={-pointerOffset.y} />
      </main>
    </div>
  );
}
