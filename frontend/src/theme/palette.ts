// palette.ts — the single source of truth for GeckoState's neon blue theme.
//
// Tailwind (tailwind.config.ts) imports these scales, and the Recharts
// components import `chart` below, so a color changed here changes everywhere.
//
// How the theme works: the pages use stock Tailwind class names like
// `bg-gray-800` and `bg-indigo-600`. Rather than rewrite every className, we
// redefine what those names mean:
//   gray   → "void": deep navy surfaces and cool blue-grey text
//   indigo → "neon": the electric blue accent (buttons, active nav, links)
// So `bg-indigo-600` now renders neon blue, `bg-gray-900` renders near-black navy.

/** Deep navy surfaces (dark end) through pale blue-white text (light end). */
export const voidScale = {
  50:  '#eef6ff',
  100: '#dceafb',
  200: '#bed4ee',
  300: '#9bb6d6',
  400: '#7894b8',
  500: '#58739a',
  600: '#2f4b70',
  700: '#1c3355',
  750: '#162a48', // used by table row hovers
  800: '#0f1f3a',
  900: '#08132a',
  950: '#040a1a',
} as const;

/** Electric neon blue accent. 400–500 are the "glowing" shades. */
export const neonScale = {
  50:  '#e5f8ff',
  100: '#c0eeff',
  200: '#8ce0ff',
  300: '#52ceff',
  400: '#1fbaff',
  500: '#00a3ff',
  600: '#0087e8',
  700: '#006bc0',
  800: '#00528f',
  900: '#003a66',
  950: '#002342',
} as const;

/** Colors for Recharts, which takes hex strings rather than Tailwind classes. */
export const chart = {
  grid:      voidScale[700],
  axis:      voidScale[400],
  tooltipBg: voidScale[800],
  tooltipBorder: neonScale[700],
  tooltipText:   voidScale[100],
  // Series
  primary:   neonScale[500], // main bars / LP cost
  secondary: '#5ee7ff',      // electric cyan / ISK fee
  tertiary:  '#8b9dff',      // periwinkle / required items
  warm:      '#ff8a3d',      // manufacturing cost — kept warm so it stands apart
  positive:  '#3dffa8',      // revenue / market rate
  negative:  '#ff4d6d',      // losses
} as const;
