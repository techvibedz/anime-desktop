// The Pantoufa loading mark — replaces every spinner in the app (parity with
// mobile components/LogoLoader.tsx, rebuilt natively for the web renderer).
//
// Anatomy (one inline SVG, pure CSS animation, GPU-friendly transforms only):
//   1. track — faint full ring
//   2. orbit — a periwinkle→mint gradient arc spinning around the mark
//   3. ghost — the "P" glyph (play-triangle counter) at low opacity
//   4. fill  — the gradient "P" revealed through a MASK whose top edge is a
//              rolling wave: the liquid rises from the bottom, holds, then
//              drains out the top, while the wave surface keeps drifting.
//
// `tone`: "brand" (gradient, default) · "light" (white, for dark/accent-less
// spots like video overlays) · "dark" (ink, for buttons with a filled accent
// background) · "manga" / "manga-night" (manga reader accents).

import { useId, type CSSProperties } from "react";

// The brand glyph, drawn in a 360×620 box (same path as assets/brand/gen-icons).
const P_OUTER = "M0 30 Q0 0 30 0 L160 0 A200 200 0 0 1 160 400 L160 590 Q160 620 130 620 L30 620 Q0 620 0 590 Z";
const P_HOLE = "M176 122 L176 278 L308 200 Z";
const GLYPH = `${P_OUTER} ${P_HOLE}`;

export type LoaderTone = "brand" | "light" | "dark" | "manga" | "manga-night";

const MONO: Record<Exclude<LoaderTone, "brand">, string> = {
  light: "#FFFFFF",
  dark: "#0A0B12",
  manga: "#B83E25",
  "manga-night": "#F09572",
};

export function LogoLoader({
  size = 64,
  tone = "brand",
  label,
  className = "",
  style,
}: {
  /** Outer diameter in px. */
  size?: number;
  tone?: LoaderTone;
  /** Optional caption under the mark. */
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const uid = useId().replace(/:/g, "");
  const mono = tone === "brand" ? null : MONO[tone];
  // Thicker ring on small marks so it never collapses to a hairline.
  const ring = size >= 48 ? 5 : size >= 30 ? 7 : 9;
  const r = 50 - ring / 2 - 1;
  const circ = 2 * Math.PI * r;
  // Glyph placed in a 100×100 viewBox: 58 units tall, centred.
  const gH = 58;
  const s = gH / 620;
  const gW = 360 * s;
  const gx = (100 - gW) / 2 + 2; // optical centring (the bowl is heavier right)
  const gy = (100 - gH) / 2;

  const grad = `ll-g-${uid}`;
  const arc = `ll-a-${uid}`;
  const mask = `ll-m-${uid}`;

  const mark = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      className="ll-svg"
      aria-hidden
      style={{ overflow: "visible" }}
    >
      <defs>
        <linearGradient id={grad} x1="0.1" y1="0" x2="0.5" y2="1">
          <stop offset="0" stopColor={mono ?? "#A5ABFF"} />
          <stop offset="0.5" stopColor={mono ?? "#8B93FF"} />
          <stop offset="1" stopColor={mono ?? "#5EEAD4"} />
        </linearGradient>
        <linearGradient id={arc} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={mono ?? "#8B93FF"} />
          <stop offset="1" stopColor={mono ?? "#5EEAD4"} stopOpacity={mono ? 0.35 : 1} />
        </linearGradient>
        {/* Liquid mask: a wave-topped slab, in glyph space (360×620). */}
        <mask id={mask} maskUnits="userSpaceOnUse" x="-40" y="-40" width="440" height="700">
          <g className="ll-rise">
            <path
              className="ll-wave"
              fill="#fff"
              d={(() => {
                // two full periods across 2×width so a −360px drift loops seamlessly
                let d = "M-360 40";
                for (let i = 0; i < 4; i++) {
                  const x0 = -360 + i * 180;
                  d += ` Q${x0 + 45} 0 ${x0 + 90} 40 T${x0 + 180} 40`;
                }
                return d + " L360 1400 L-360 1400 Z";
              })()}
            />
          </g>
        </mask>
      </defs>

      {/* track + spinning arc */}
      <circle cx="50" cy="50" r={r} fill="none" stroke={mono ?? "#8B93FF"} strokeOpacity={mono ? 0.16 : 0.14} strokeWidth={ring} />
      <g className="ll-orbit">
        <circle
          cx="50"
          cy="50"
          r={r}
          fill="none"
          stroke={`url(#${arc})`}
          strokeWidth={ring}
          strokeLinecap="round"
          strokeDasharray={`${circ * 0.3} ${circ}`}
        />
      </g>

      {/* the mark */}
      <g className="ll-breathe">
        <g transform={`translate(${gx} ${gy}) scale(${s})`}>
          <path d={GLYPH} fillRule="evenodd" fill={mono ?? "#FFFFFF"} fillOpacity={mono ? 0.28 : 0.2} />
          <path d={GLYPH} fillRule="evenodd" fill={`url(#${grad})`} mask={`url(#${mask})`} />
        </g>
      </g>
    </svg>
  );

  return (
    <span
      role="progressbar"
      aria-busy="true"
      aria-label={label || "Loading"}
      className={`inline-flex shrink-0 flex-col items-center justify-center ${className}`}
      style={style}
    >
      {mark}
      {label ? (
        <span className="mt-3 max-w-[280px] text-center text-[13px] font-medium" style={{ color: mono ?? "rgba(255,255,255,0.7)" }}>
          {label}
        </span>
      ) : null}
    </span>
  );
}

/** Full-area centred loading state. */
export function LoaderScreen({ label, className = "" }: { label?: string; className?: string }) {
  return (
    <div className={`flex flex-1 items-center justify-center p-8 ${className}`}>
      <LogoLoader size={88} label={label} />
    </div>
  );
}
