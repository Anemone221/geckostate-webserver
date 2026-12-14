import type { Config } from 'tailwindcss';
import { voidScale, neonScale } from './src/theme/palette';

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // Redefine the stock names the pages already use (see src/theme/palette.ts),
      // and also expose them under explicit names for new code.
      colors: {
        gray:   voidScale,
        indigo: neonScale,
        void:   voidScale,
        neon:   neonScale,
      },
      boxShadow: {
        // Soft outer glow for active / focused accent elements
        neon:      '0 0 0 1px rgba(31,186,255,0.45), 0 0 14px rgba(0,163,255,0.35)',
        'neon-lg': '0 0 0 1px rgba(31,186,255,0.6), 0 0 28px rgba(0,163,255,0.45)',
        panel:     '0 0 0 1px rgba(31,186,255,0.08), 0 8px 24px rgba(0,0,0,0.45)',
      },
      dropShadow: {
        neon: '0 0 6px rgba(31,186,255,0.75)',
      },
    },
  },
  plugins: [],
} satisfies Config;
