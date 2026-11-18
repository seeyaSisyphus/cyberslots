/** Tailwind — design tokens follow the codex-desktop/Notion visual identity.
 *  Colors are CSS variables so themes swap at the data-palette / data-mode
 *  attribute level without touching component classes.
 *
 *  withAlpha：CSS 变量色默认不支持 `/N` 透明度修饰符（`bg-err/10` 这类
 *  类会静默不生成，曾导致错误卡片退回近白默认边框）。只在透明度为
 *  纯数字且 <1 时生成 color-mix；其余一律原样 var() —— 普通类（如
 *  border-line）若被卷入 Tailwind 的 --tw-*-opacity 变量 calc 联动，
 *  个别解析路径失败会让全部边框退白（实测踩坑）。 */
const withAlpha = (variable) => ({ opacityValue }) => {
  const n = Number(opacityValue);
  if (!Number.isFinite(n) || n >= 1) return `var(${variable})`;
  return `color-mix(in srgb, var(${variable}) ${n * 100}%, transparent)`;
};

export default {
  content: [
    './src/renderer/index.html',
    './src/renderer/src/**/*.{ts,tsx}',
    // 跨端共享表现层（类名在共享组件源码里，Tailwind 必须扫到才会生成）
    './src/shared-ui/**/*.{ts,tsx}',
  ],
  darkMode: ['selector', '[data-mode="dark"]'],
  theme: {
    extend: {
      colors: {
        bg: withAlpha('--bg'),
        'bg-canvas': withAlpha('--bg-canvas'),
        'bg-panel': withAlpha('--bg-panel'),
        'bg-hover': withAlpha('--bg-hover'),
        'bg-active': withAlpha('--bg-active'),
        'bg-input': withAlpha('--bg-input'),
        ink: withAlpha('--ink'),
        'ink-soft': withAlpha('--ink-soft'),
        'ink-faint': withAlpha('--ink-faint'),
        line: withAlpha('--line'),
        accent: withAlpha('--accent'),
        'accent-soft': withAlpha('--accent-soft'),
        ok: withAlpha('--ok'),
        warn: withAlpha('--warn'),
        err: withAlpha('--err'),
        info: withAlpha('--info'),
      },
      fontFamily: {
        sans: [
          '"Noto Sans CJK SC"',
          '"Noto Sans SC"',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei UI"',
          'sans-serif',
        ],
        mono: ['Iosevka', '"Cascadia Code"', 'Consolas', 'monospace'],
      },
      fontSize: {
        ui: ['13px', '20px'],
        body: ['15px', '1.7'],
      },
      /**
       * 圆角三级尺度阶梯（AGENTS.md 圆角同心契约）：
       * 外框 24 → 卡片 16 → 条目 12，内层 = 外层 − padding。类名化后 review 才有
       * 可指的依据（此前靠 `rounded-[24px]` / `rounded-2xl` 混写，26 处 vs 17 处漂移）。
       *
       * ⚠️ 手机端有**独立**配置 `mobile/tailwind.config.ts`：新增/改这里的 token 必须
       * 同步那边，否则手机端的同名类静默失效（无圆角、无过渡），构建不报错。
       */
      borderRadius: {
        modal: '24px',
        sheet: '20px',
        card: '16px',
        item: '12px',
      },
      /**
       * 缓动曲线：与 styles/index.css 的 `--ease-spring` 同源。
       * AGENTS.md 缓动红线禁止裸 `ease-out`（末尾无阻尼刹车）做结构性位移，但曲线
       * 此前只能靠 arbitrary value 或内联 style 表达 —— 类名化后规则才可执行。
       */
      transitionTimingFunction: {
        spring: 'cubic-bezier(0.32, 0.72, 0, 1)',
        decelerate: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
      /** 时长：直接引用 CSS `--motion-*`（唯一真源在 styles/index.css）。 */
      transitionDuration: {
        menu: 'var(--motion-menu)',
        overlay: 'var(--motion-overlay)',
        modal: 'var(--motion-modal)',
        pane: 'var(--motion-pane)',
      },
    },
  },
  plugins: [],
};
