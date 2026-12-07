import type { ReactNode } from "react";

// Hand-written 24px icons (no icon font, no third-party artwork). Stroke icons use currentColor
// so they follow the text colour; the few solid shapes set fill="currentColor" themselves.

const solid = { fill: "currentColor", stroke: "none" } as const;

const speaker = <path d="M4 9h4l5-4v14l-5-4H4z" />;

const ICONS = {
  home: (
    <>
      <path d="M3 11l9-8 9 8" />
      <path d="M5 9.5V20h5v-6h4v6h5V9.5" />
    </>
  ),
  video: (
    <>
      <rect x="2" y="6" width="14" height="12" rx="2" />
      <path d="M16 10.5l6-3.5v10l-6-3.5" />
    </>
  ),
  list: <path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  paw: (
    <g {...solid}>
      <ellipse cx="5.8" cy="10.6" rx="1.9" ry="2.4" />
      <ellipse cx="9.4" cy="6" rx="1.9" ry="2.5" />
      <ellipse cx="14.6" cy="6" rx="1.9" ry="2.5" />
      <ellipse cx="18.2" cy="10.6" rx="1.9" ry="2.4" />
      <path d="M12 12c-2.7 0-5.5 3.3-5.5 5.6 0 1.6 1.2 2.4 2.6 2.4 1.1 0 1.9-.7 2.9-.7s1.8.7 2.9.7c1.4 0 2.6-.8 2.6-2.4 0-2.3-2.8-5.6-5.5-5.6z" />
    </g>
  ),
  wave: <path d="M3 10v4M7 7v10M11 4v16M15 8v8M19 10.5v3" />,
  more: (
    <g {...solid}>
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </g>
  ),
  "chevron-left": <path d="M15 18l-6-6 6-6" />,
  "chevron-right": <path d="M9 18l6-6-6-6" />,
  play: (
    <path
      {...solid}
      d="M7 4.5v15a1 1 0 0 0 1.5.9l12-7.5a1 1 0 0 0 0-1.8l-12-7.5A1 1 0 0 0 7 4.5z"
    />
  ),
  pause: (
    <g {...solid}>
      <rect x="6" y="4" width="4" height="16" rx="1" />
      <rect x="14" y="4" width="4" height="16" rx="1" />
    </g>
  ),
  volume: (
    <>
      {speaker}
      <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />
    </>
  ),
  "volume-off": (
    <>
      {speaker}
      <path d="M16.5 9.5l5 5M21.5 9.5l-5 5" />
    </>
  ),
  fullscreen: <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  undo: (
    <>
      <path d="M9 14L4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </>
  ),
  skip: (
    <>
      <path d="M5 5l10 7-10 7z" />
      <path d="M19 5v14" />
    </>
  ),
  check: <path d="M20 6L9 17l-5-5" />,
  x: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 9l6 6M15 9l-6 6" />
    </>
  ),
  filter: <path d="M3 5h18l-7 8.5V19l-4 2v-7.5z" />,
  camera: (
    <>
      <path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h2l1.5-2h6l1.5 2h2A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
      <circle cx="12" cy="13" r="3.5" />
    </>
  ),
  person: (
    <>
      <circle cx="12" cy="7.5" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </>
  ),
  bird: (
    <>
      <path d="M3 18h7a8 8 0 0 0 8-8V8.5a3.5 3.5 0 0 0-6.5-1.8L3 18z" />
      <path d="M18 8l3 1-3 1M9 18v3M13 17.5V21" />
    </>
  ),
  cat: (
    <>
      <path d="M5 4l3.5 4h7L19 4v9.5a7 7 0 0 1-14 0z" />
      <path d="M9.5 12.5h.01M14.5 12.5h.01M11 16h2" />
    </>
  ),
  bell: (
    <>
      <path d="M6 9a6 6 0 0 1 12 0c0 6.5 3 8 3 8H3s3-1.5 3-8" />
      <path d="M10.3 21a2 2 0 0 0 3.4 0" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="18" r="2" />
    </>
  ),
  storage: (
    <>
      <ellipse cx="12" cy="5.5" rx="8" ry="3" />
      <path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
  health: <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />,
  stats: <path d="M3 21h18M6 17v-5M11 17V6M16 17V9M21 17v-3" />,
  tag: (
    <>
      <path d="M3 12.5V4a1 1 0 0 1 1-1h8.5l8.5 8.5-9 9z" />
      <path d="M7.5 7.5h.01" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

/** Every icon name, for tests and pickers. */
export const iconNames = Object.keys(ICONS) as IconName[];

export interface IconProps {
  name: IconName;
  /** Rendered width and height in px (default 24). */
  size?: number;
  /** Accessible name; without one the icon is decorative (aria-hidden). */
  title?: string | undefined;
  className?: string | undefined;
}

export function Icon({ name, size = 24, title, className }: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative unless `title` is given, then it has one
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      focusable="false"
      {...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true })}
    >
      {title ? <title>{title}</title> : null}
      {ICONS[name]}
    </svg>
  );
}
