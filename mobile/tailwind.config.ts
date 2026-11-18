/** @type {import('tailwindcss').Config} */
const withAlpha = (variable: string) => ({ opacityValue }: { opacityValue?: string }) => {
  const n = Number(opacityValue);
  if (!Number.isFinite(n) || n >= 1) return `var(${variable})`;
  return `color-mix(in srgb, var(${variable}) ${n * 100}%, transparent)`;
};

export default {
  content: [
    './index.html',
    './src/**/*.{ts,tsx}',
    // 跨端共享表现层（类名在仓库根 src/shared-ui，Tailwind 必须扫到才会生成）
    '../src/shared-ui/**/*.{ts,tsx}',
  ],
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
      fontFamily: {
        sans: [
          '"Noto Sans CJK SC"',
          'ui-sans-serif',
          'system-ui',
          '-apple-system',
          '"PingFang SC"',
          '"Microsoft YaHei"',
          'sans-serif',
        ],
      },
      /**
       * 圆角三级尺度阶梯（与根 tailwind.config.js 同款，AGENTS.md 圆角同心契约）：
       * 外框 24 → 抽屉 20 → 卡片 16 → 条目 12。**两端配置必须同时定义** ——
       * 只在一端加 token 会让另一端的 `rounded-sheet` 之类静默失效（无圆角）。
       */
      borderRadius: {
        modal: '24px',
        sheet: '20px',
        card: '16px',
        item: '12px',
      },
      /** 缓动曲线（与根配置/styles 的 --ease-spring 同源；禁裸 ease-out 做结构性位移）。 */
      transitionTimingFunction: {
        spring: 'cubic-bezier(0.32, 0.72, 0, 1)',
        decelerate: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
      /** 时长：引用 mobile 自己的 CSS `--motion-*`（若未定义则退回该值声明本身）。 */
      transitionDuration: {
        menu: 'var(--motion-menu, 160ms)',
        overlay: 'var(--motion-overlay, 280ms)',
        modal: 'var(--motion-modal, 200ms)',
        pane: 'var(--motion-pane, 200ms)',
      },
    },
  },
  plugins: [],
};
