/** @type {import('tailwindcss').Config} */
const withAlpha = (variable: string) => ({ opacityValue }: { opacityValue?: string }) => {
  const n = Number(opacityValue);
  if (!Number.isFinite(n) || n >= 1) return `var(${variable})`;
  return `color-mix(in srgb, var(${variable}) ${n * 100}%, transparent)`;
};

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: ['class', '[data-mode="dark"]'],
  theme: {
    extend: {
      colors: {
        accent: withAlpha('--accent'),
        'accent-soft': withAlpha('--accent-soft'),
        canvas: withAlpha('--bg-canvas'),
        bg: withAlpha('--bg'),
        'bg-panel': withAlpha('--bg-panel'),
        'bg-hover': withAlpha('--bg-hover'),
        'bg-active': withAlpha('--bg-active'),
        'bg-input': withAlpha('--bg-input'),
        ink: withAlpha('--ink'),
        'ink-soft': withAlpha('--ink-soft'),
        'ink-faint': withAlpha('--ink-faint'),
        line: withAlpha('--line'),
        ok: withAlpha('--ok'),
        warn: withAlpha('--warn'),
        err: withAlpha('--err'),
        info: withAlpha('--info'),
      },
    },
  },
  plugins: [],
};
