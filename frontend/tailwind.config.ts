/**
 * KubeForge palette: mocha brown #6F4E37 (brand, text, primary actions), platinum silver #E5E4E2 (surfaces, borders, neutrals)
 * and pale lavender #E6E0F0 (soft highlights). Tailwind's `gray` is remapped to warm platinum/mocha neutrals and `brand`/`blue`
 * to mocha/lavender, so every existing class picks the palette up. Green/red/amber stay Tailwind's defaults, used only to mark
 * success/failure/warning states.
 */
const mocha = { 50: '#F6F0EC', 100: '#EADFD7', 200: '#D3BDAE', 300: '#B79882', 400: '#98735A', 500: '#7F5B43', 600: '#6F4E37', 700: '#5A3F2D', 800: '#463024', 900: '#32231A' };
const platinum = { 50: '#F8F8F7', 100: '#F1F0EF', 200: '#E5E4E2', 300: '#D4D2CF', 400: '#B3B0AB', 500: '#8E8A84', 600: '#6B6762', 700: '#4F4B47', 800: '#37342F', 900: '#262320' };
const lavender = { 50: '#F7F5FB', 100: '#EFEAF6', 200: '#E6E0F0', 300: '#D2C8E3', 400: '#B8A9D2', 500: '#9A87BC', 600: '#7C69A1', 700: '#5F4E80', 800: '#463A61', 900: '#322946' };

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        mocha,
        platinum,
        lavender,
        gray: platinum,
        brand: { 50: lavender[100], 100: lavender[200], 200: lavender[300], 500: mocha[500], 600: mocha[600], 700: mocha[700], 800: mocha[800] },
        // Complete blue-family overrides so no utility falls back to Tailwind's default blues.
        blue: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 300: lavender[300], 400: mocha[400], 500: mocha[400], 600: mocha[600], 700: mocha[700], 800: mocha[800], 900: mocha[900] },
        cyan: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 300: lavender[300], 400: lavender[500], 500: lavender[600], 600: lavender[700], 700: lavender[800], 800: lavender[900], 900: lavender[900] },
        sky: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 300: lavender[300], 400: lavender[400], 500: lavender[500], 600: lavender[600], 700: lavender[700], 800: lavender[800], 900: lavender[900] },
        indigo: { 50: mocha[50], 100: mocha[100], 200: mocha[200], 300: mocha[300], 400: mocha[400], 500: mocha[500], 600: mocha[600], 700: mocha[700], 800: mocha[800], 900: mocha[900] },
        violet: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 300: lavender[300], 400: lavender[500], 500: lavender[600], 600: lavender[700], 700: lavender[800], 800: lavender[900], 900: lavender[900] },
        purple: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 300: lavender[300], 400: lavender[500], 500: lavender[600], 600: lavender[700], 700: lavender[800], 800: lavender[900], 900: lavender[900] },
        slate: { 50: platinum[50], 100: platinum[100], 200: platinum[200], 300: platinum[300], 400: platinum[400], 500: platinum[500], 600: platinum[600], 700: platinum[700], 800: platinum[800], 900: platinum[900] },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: { soft: '0 1px 2px rgba(50,35,26,.06), 0 4px 16px rgba(50,35,26,.05)' },
    },
  },
  plugins: [],
};
