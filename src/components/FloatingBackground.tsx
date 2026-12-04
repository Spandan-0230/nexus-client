import type { CSSProperties } from "react";

interface FloatingBackgroundProps {
  offsetX: number;
  offsetY: number;
}

const FLOATING_ORBS = [
  { top: "14%", left: "12%", size: 5, dur: "12s", delay: "0s", dx: "18px", dy: "-24px", op: 0.35 },
  { top: "24%", left: "84%", size: 4, dur: "16s", delay: "-3s", dx: "-14px", dy: "-20px", op: 0.4 },
  { top: "74%", left: "18%", size: 6, dur: "15s", delay: "-5s", dx: "16px", dy: "-26px", op: 0.28 },
  { top: "82%", left: "76%", size: 5, dur: "13s", delay: "-2s", dx: "-18px", dy: "-18px", op: 0.45 },
  { top: "48%", left: "8%", size: 3, dur: "19s", delay: "-7s", dx: "12px", dy: "-16px", op: 0.25 },
  { top: "56%", left: "92%", size: 4, dur: "14s", delay: "-4s", dx: "-12px", dy: "-22px", op: 0.3 },
  { top: "10%", left: "58%", size: 3, dur: "17s", delay: "-6s", dx: "10px", dy: "-14px", op: 0.28 },
  { top: "88%", left: "44%", size: 4, dur: "15s", delay: "-1s", dx: "-14px", dy: "-20px", op: 0.32 },
];

export function FloatingBackground({ offsetX, offsetY }: FloatingBackgroundProps) {
  return (
    <div className="floating-bg" aria-hidden="true">
      <div
        className="bg-radial-mist"
        style={{
          transform: `translate3d(${offsetX * 14}px, ${offsetY * 14}px, 0)`,
        }}
      />

      {/* Orbital monochrome rings reacting gently to pointer */}
      <div
        className="orbital-layer"
        style={{
          transform: `translate3d(${offsetX * -10}px, ${offsetY * -10}px, 0)`,
        }}
      >
        <div className="orbit-ring orbit-ring--outer">
          <span className="orbit-node" />
        </div>
        <div className="orbit-ring orbit-ring--mid">
          <span className="orbit-node" />
        </div>
        <div className="orbit-ring orbit-ring--inner" />
      </div>

      {/* Soft drifting monochrome particles */}
      {FLOATING_ORBS.map((orb, idx) => {
        const style = {
          top: orb.top,
          left: orb.left,
          width: `${orb.size}px`,
          height: `${orb.size}px`,
          "--dur": orb.dur,
          "--delay": orb.delay,
          "--dx": orb.dx,
          "--dy": orb.dy,
          "--base-op": orb.op,
        } as CSSProperties;
        return <span key={idx} className="float-orb" style={style} />;
      })}

      {/* Subtle suspended pill silhouettes inspired by floating UI depth */}
      <div
        className="float-pill-ghost"
        style={
          {
            top: "17%",
            right: "11%",
            width: "92px",
            height: "28px",
            "--dur": "20s",
            "--delay": "-2s",
            "--dx": "-10px",
            "--dy": "14px",
          } as CSSProperties
        }
      />
      <div
        className="float-pill-ghost"
        style={
          {
            bottom: "15%",
            left: "9%",
            width: "118px",
            height: "32px",
            "--dur": "22s",
            "--delay": "-6s",
            "--dx": "12px",
            "--dy": "-16px",
          } as CSSProperties
        }
      />
    </div>
  );
}
