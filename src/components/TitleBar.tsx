import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { t } from "../lib/i18n";

// Custom title bar for the frameless main window (electron/main.ts sets
// frame:false). Height lives in the --tb CSS variable (global.css): the rest of
// the shell offsets itself by it, and it collapses to 0 in fullscreen so video
// gets the whole screen.
//
// Layout is pinned LTR on purpose: the window buttons stay at the physical
// top-right where every other Windows app keeps them, even though the app
// itself is RTL. The app identity sits at the opposite (left) end; everything
// between is a drag region (double-click toggles maximize natively).

type WinState = { maximized: boolean; fullscreen: boolean; focused: boolean };

type Theme = "dark" | "paper" | "night";

const THEMES: Record<Theme, { bar: string; text: string; hover: string; press: string; line: string }> = {
  dark: {
    bar: "bg-bg",
    text: "text-text-secondary",
    hover: "hover:bg-white/[0.07] hover:text-white",
    press: "active:bg-white/[0.12]",
    line: "border-white/[0.05]",
  },
  paper: {
    bar: "bg-m-paper",
    text: "text-m-muted",
    hover: "hover:bg-black/[0.06] hover:text-m-ink",
    press: "active:bg-black/[0.1]",
    line: "border-black/[0.07]",
  },
  night: {
    bar: "bg-m-night",
    text: "text-m-night-muted",
    hover: "hover:bg-white/[0.08] hover:text-white",
    press: "active:bg-white/[0.13]",
    line: "border-white/[0.06]",
  },
};

// Windows 11 caption glyphs, drawn at 10px on a crisp 1px stroke.
const Glyph = {
  min: <path d="M0 5.5h10" />,
  max: <rect x="0.5" y="0.5" width="9" height="9" rx="1.5" />,
  restore: (
    <>
      <rect x="0.5" y="2.5" width="7" height="7" rx="1.25" />
      <path d="M2.5 2.5V2a1.5 1.5 0 0 1 1.5-1.5h4A1.5 1.5 0 0 1 9.5 2v4A1.5 1.5 0 0 1 8 7.5h-.5" />
    </>
  ),
  close: <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />,
};

function CaptionButton({
  label, onClick, children, theme, danger,
}: { label: string; onClick: () => void; children: React.ReactNode; theme: Theme; danger?: boolean }) {
  const th = THEMES[theme];
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`no-drag flex h-full w-[46px] items-center justify-center transition-colors duration-100 ${
        danger
          ? "hover:bg-[#E81123] hover:text-white active:bg-[#C50F1F] active:text-white"
          : `${th.hover} ${th.press}`
      }`}
    >
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1" shapeRendering="geometricPrecision" aria-hidden>
        {children}
      </svg>
    </button>
  );
}

export function TitleBar() {
  const api = typeof window !== "undefined" ? window.pantoufa : undefined;
  const supported = !!api?.getWindowState;
  const [platform, setPlatform] = useState<string | null>(null);
  const [state, setState] = useState<WinState>({ maximized: false, fullscreen: false, focused: true });
  const { pathname } = useLocation();

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    void api!.getWindowState!().then((s) => {
      if (!alive) return;
      setPlatform(s.platform);
      setState({ maximized: s.maximized, fullscreen: s.fullscreen, focused: s.focused });
    });
    const off = api!.onWindowState?.((s) => setState(s));
    return () => { alive = false; off?.(); };
  }, [supported, api]);

  // macOS keeps its native traffic lights; only draw ours on Windows/Linux.
  const show = supported && platform != null && platform !== "darwin";

  // Drive the --tb offset from the root element so the whole shell reflows.
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("has-titlebar", show);
    root.classList.toggle("is-fullscreen", state.fullscreen);
    return () => { root.classList.remove("has-titlebar", "is-fullscreen"); };
  }, [show, state.fullscreen]);

  if (!show || state.fullscreen) return null;

  const theme: Theme = pathname.startsWith("/manga/read") ? "night" : pathname.startsWith("/manga") ? "paper" : "dark";
  const th = THEMES[theme];
  const dim = state.focused ? "" : "opacity-50";

  return (
    <div
      dir="ltr"
      className={`drag fixed inset-x-0 top-0 z-[10050] flex h-[var(--tb)] select-none items-stretch border-b ${th.bar} ${th.line} ${th.text} transition-colors duration-200`}
    >
      <div className={`flex items-center gap-2 ps-3.5 transition-opacity ${dim}`}>
        <img src="./logo.png" alt="" draggable={false} className="h-[18px] w-[18px] rounded-[5px]" />
        <span dir="rtl" className="text-[12.5px] font-bold tracking-tight">{t.appName}</span>
      </div>

      <div className="flex-1" />

      <div className={`flex items-stretch transition-opacity ${dim}`}>
        <CaptionButton label={t.windowMinimize} theme={theme} onClick={() => void api!.windowMinimize?.()}>
          {Glyph.min}
        </CaptionButton>
        <CaptionButton
          label={state.maximized ? t.windowRestore : t.windowMaximize}
          theme={theme}
          onClick={() => void api!.windowToggleMaximize?.()}
        >
          {state.maximized ? Glyph.restore : Glyph.max}
        </CaptionButton>
        <CaptionButton label={t.windowClose} theme={theme} danger onClick={() => void api!.windowClose?.()}>
          {Glyph.close}
        </CaptionButton>
      </div>
    </div>
  );
}
