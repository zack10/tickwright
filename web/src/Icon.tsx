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
  chevron: <path d="M9 6l6 6-6 6" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  cross: <path d="M6 6l12 12M18 6L6 18" />,
  dot: <circle cx="12" cy="12" r="4" fill="currentColor" />,
};

/** Decoration only: the text or label beside it says what it means. */
export const Icon = ({ name, size = 16, width = 2 }: { name: keyof typeof SHAPES; size?: number; width?: number }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
    {SHAPES[name]}
  </svg>
);
