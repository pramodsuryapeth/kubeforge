/**
 * KubeForge palette: deep indigo (primary actions and headings), cool slate (surfaces and text)
 * and bright cyan (accents/highlights). The legacy class names stay stable so every existing
 * component picks up the new theme automatically. Green/red/amber remain status colours only.
 */
const mocha = { 50: '#EEF2FF', 100: '#E0E7FF', 200: '#C7D2FE', 300: '#A5B4FC', 400: '#818CF8', 500: '#6366F1', 600: '#4F46E5', 700: '#4338CA', 800: '#3730A3', 900: '#312E81' };
const platinum = { 50: '#F8FAFC', 100: '#F1F5F9', 200: '#E2E8F0', 300: '#CBD5E1', 400: '#94A3B8', 500: '#64748B', 600: '#475569', 700: '#334155', 800: '#1E293B', 900: '#0F172A' };
const lavender = { 50: '#ECFEFF', 100: '#CFFAFE', 200: '#A5F3FC', 300: '#67E8F9', 400: '#22D3EE', 500: '#06B6D4', 600: '#0891B2', 700: '#0E7490', 800: '#155E75', 900: '#164E63' };

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        mocha,
        platinum,
        lavender,
        gray: platinum,
        brand: { 50: mocha[50], 100: mocha[100], 200: mocha[200], 500: mocha[500], 600: mocha[600], 700: mocha[700], 800: mocha[800] },
        blue: { 50: lavender[50], 100: lavender[100], 200: lavender[200], 500: lavender[500], 600: lavender[600], 700: lavender[700] },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: { soft: '0 1px 2px rgba(15,23,42,.06), 0 6px 20px rgba(15,23,42,.06)' },
    },
  },
  plugins: [],
};
