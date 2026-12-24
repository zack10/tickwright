// Drawn icons, not text characters: those render as emoji or differently on each system.
const SHAPES = {
  logo: <path d="M4 7h10M4 12h16M4 17h7M16 15l2.5 2.5L22 13" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />,
  sliders: (
    <>
      <path d="M4 7h8M16 7h4M4 17h4M12 17h8" />
      <circle cx="14" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  chevron: <path d="M9 6l6 6-6 6" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  cross: <path d="M6 6l12 12M18 6L6 18" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  play: <path d="M8 5l11 7-11 7z" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  block: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M5.6 5.6l12.8 12.8" />
    </>
  ),
  repo: <path d="M6 3h13v14H7a2 2 0 0 0-2 2V5a2 2 0 0 1 1-2zM5 19a2 2 0 0 0 2 2h12v-4M9 7h6" />,
  calendar: <path d="M5 5h14v15H5zM5 10h14M9 3v4M15 3v4" />,
  chip: <path d="M7 7h10v10H7zM10 4v3M14 4v3M10 17v3M14 17v3M4 10h3M4 14h3M17 10h3M17 14h3" />,
  flag: <path d="M6 21V4h11l-2 4 2 4H6" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l5 5" />
    </>
  ),
  edit: <path d="M4 20l1-5L16 4l4 4L9 19zM14 6l4 4" />,
  terminal: <path d="M4 6l6 6-6 6M12 18h8" />,
  panelLeft: <path d="M4 5h16v14H4zM10 5v14" />,
  panelRight: <path d="M4 5h16v14H4zM14 5v14" />,
  dot: <circle cx="12" cy="12" r="4" fill="currentColor" />,
};

/** Decoration only: the text or label beside it says what it means. */
export const Icon = ({ name, size = 16, width = 2 }: { name: keyof typeof SHAPES; size?: number; width?: number }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
    {SHAPES[name]}
  </svg>
);
