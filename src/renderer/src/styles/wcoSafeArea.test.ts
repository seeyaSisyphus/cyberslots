// @vitest-environment node
/**
 * WCO 三键安全区「双侧让位」守卫（契约 144）。
 *
 * 背景：titleBarOverlay 三键由系统绘制在网页之上、不参与页面布局，且**在哪一侧由系统
 * 窗口布局决定** —— Windows 默认在右；Linux 跟随 WM/主题（2026-10-11 实测：XFCE +
 * WhiteSur-Light `CHM|` 三键在左，`env(titlebar-area-x)` = 113px）。历史上两处顶部
 * 通栏拖拽条只让右侧（`100% - env(titlebar-area-width)`，隐含假设 x = 0）：
 *   ① 三键在左时品牌 logo 与「赛博老虎机」被三键整块盖住（用户实拍反馈）；
 *   ② 右侧反而多让出 x 宽（= 113px）的幽灵内边距，通知中心铃铛被无谓推离右缘。
 *
 * 本守卫钉住两处（主窗 40px 标题条 `.titlebar-inset` / 内置浏览器弹窗 36px 页签条
 * `#tabs`）的左让位必须计入 `env(titlebar-area-x)`、右让位必须扣除 x；以及主窗标题条
 * 不得再自带 `pl-4`（与类的 padding-left 同权重双源争位）。
 *
 * 可失败性自检（契约 203）：把任一处公式回退成旧式（右 = `100% - width`、左 = 常量
 * 内边距）必须精准转红 —— 已用变异测试验证。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/** 剥注释后再断言：注释里写了公式原文，不剥会把「文档提到」误判成「代码实现」。 */
const strip = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '');
const CSS = strip(readFileSync(resolve(__dirname, 'index.css'), 'utf8'));
const POPUP_HTML = strip(readFileSync(resolve(__dirname, '../../popup.html'), 'utf8'));
const APP_TSX = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');

interface CssBlock {
  selectors: string[];
  body: string;
}

/** 取所有形如 `选择器 { ... }` 的块（注释已剥离）。 */
function blocks(css: string): CssBlock[] {
  const out: CssBlock[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const selectors = (m[1] ?? '')
      .replace(/@[^{};]*;/g, ' ')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    out.push({ selectors, body: m[2] ?? '' });
  }
  return out;
}

function declOf(selector: string, prop: string): string | null {
  for (const b of blocks(CSS)) {
    if (!b.selectors.includes(selector)) continue;
    const m = new RegExp(`${prop}\\s*:\\s*([^;]+)`, 'i').exec(b.body);
    if (m) return m[1]!.trim();
  }
  return null;
}

/** 主窗公式（严格形态：max 下限 + 双侧 env 口径）。 */
const MAIN_LEFT = /^max\(16px,\s*calc\(env\(titlebar-area-x,\s*0px\)\s*\+\s*8px\)\)$/;
const MAIN_RIGHT = /^max\(16px,\s*calc\(100%\s*-\s*env\(titlebar-area-x,\s*0px\)\s*-\s*env\(titlebar-area-width,\s*100%\)\s*\+\s*8px\)\)$/;
/** 弹窗页签条公式（左下限 8px = 页签条原左内边距；右下限 8px = 原右呼吸间距）。 */
const TABS_LEFT = /padding:\s*0\s+6px\s+0\s+max\(8px,\s*calc\(env\(titlebar-area-x,\s*0px\)\s*\+\s*8px\)\)/;
const TABS_RIGHT = /padding-right:\s*calc\(100%\s*-\s*env\(titlebar-area-x,\s*0px\)\s*-\s*env\(titlebar-area-width,\s*100%\)\s*\+\s*8px\)/;

describe('WCO 三键双侧安全区让位契约（契约 144）', () => {
  it('主窗标题条左让位计入 env(titlebar-area-x)（三键在左时品牌 logo 不被盖）', () => {
    const left = declOf('.titlebar-inset', 'padding-left');
    expect(left, 'index.css 应存在 .titlebar-inset 的 padding-left').not.toBeNull();
    expect(left!).toMatch(MAIN_LEFT);
  });

  it('主窗标题条右让位扣除 x 与可用区宽（x>0 时不再留幽灵右内边距）', () => {
    const right = declOf('.titlebar-inset', 'padding-right');
    expect(right, 'index.css 应存在 .titlebar-inset 的 padding-right').not.toBeNull();
    expect(right!).toMatch(MAIN_RIGHT);
  });

  it('旧类名 titlebar-right-inset 已根除（改名全量，防半迁移）', () => {
    expect(CSS).not.toContain('titlebar-right-inset');
    expect(APP_TSX).not.toContain('titlebar-right-inset');
  });

  it('主窗 <header> 挂 titlebar-inset，且不再自带 pl-4（防双源争位）', () => {
    const header = /<header\b[^>]*className="([^"]*\bdrag\b[^"]*)"/.exec(APP_TSX);
    expect(header, 'App.tsx 应存在 className 含 drag 的 <header>').not.toBeNull();
    const cls = header![1]!;
    expect(cls).toMatch(/\btitlebar-inset\b/);
    expect(cls, `标题条 className 不得自带 pl-4（与 .titlebar-inset 的 padding-left 双源争位）：${cls}`).not.toMatch(/\bpl-4\b/);
  });

  it('内置浏览器弹窗 #tabs 双侧让位同口径（左计入 x、右扣除 x 与 width）', () => {
    const tabs = /#tabs\s*\{([^}]*)\}/.exec(POPUP_HTML);
    expect(tabs, 'popup.html 应存在 #tabs 样式块').not.toBeNull();
    const body = tabs![1]!;
    expect(body).toMatch(TABS_LEFT);
    expect(body).toMatch(TABS_RIGHT);
  });

  it('Linux 顶栏右簇与内容行同构对齐（rail 48px 槽位 + px-5 内距；几何跨文件同源）', () => {
    // ① App.tsx：Linux 下 header 右内边距清零（让位交给 48px 槽位，否则铃铛列心偏左 6px）
    expect(APP_TSX).toContain('style={isLinux ? { paddingRight: 0 } : undefined}');
    // ② App.tsx 右簇：铃铛包 w-12 槽位、徽标外层 mr-3（12px + 按钮自身 px-2 8px = 20px，文字右缘同线）
    expect(APP_TSX).toContain('flex w-12 shrink-0 items-center justify-center');
    expect(APP_TSX).toContain("isLinux ? 'mr-3 gap-1.5' : 'gap-2'");
    // ③ 对齐基准跨文件同源：rail 列宽 w-12、内容行内距 px-5、徽标自身 px-2 —— 改任一必须同步顶栏对齐
    const CHAT = readFileSync(resolve(__dirname, '../components/ChatView.tsx'), 'utf8');
    const BADGE = readFileSync(resolve(__dirname, '../components/DeviceOverloadBadge.tsx'), 'utf8');
    const CONTROL_BADGES = readFileSync(resolve(__dirname, '../components/ControlStatusBadges.tsx'), 'utf8');
    expect(CHAT, 'rail 列宽基准（w-12）变了，顶栏 48px 槽位需同步').toContain('flex w-12 shrink-0 flex-col items-center');
    expect(CHAT, '内容行内距基准（px-5）变了，徽标 mr-3 需同步').toContain('flex h-12 shrink-0 items-center gap-3 px-5');
    expect(BADGE, '徽标按钮右内边距（px-2）变了，徽标外层 mr-3 需同步').toContain('px-2');
    expect(CONTROL_BADGES, '控制状态胶囊右内边距（px-2）变了，徽标外层 mr-3 需同步').toContain('px-2');
  });

  it('macOS 保留左侧原生红绿灯安全区（主窗 84px / 弹窗 76px，按 --cs-zoom 反缩放，全屏与重载同步收起）', () => {
    expect(declOf("html[data-platform='darwin'] .titlebar-inset", 'padding-left')).toContain('84px');
    expect(declOf("html[data-platform='darwin'] .titlebar-inset", 'padding-left')).toContain('var(--cs-zoom');
    expect(declOf("html[data-platform='darwin'].is-fullscreen .titlebar-inset", 'padding-left')).toBe('16px');
    expect(declOf("html[data-platform='darwin']:fullscreen .titlebar-inset", 'padding-left')).toBe('16px');
    expect(POPUP_HTML).toContain('html[data-platform="darwin"] #tabs');
    expect(POPUP_HTML).toContain('calc(76px / var(--cs-zoom, 1))');
    expect(POPUP_HTML).toContain('html[data-platform="darwin"].is-fullscreen #tabs');
    const PRELOAD = readFileSync(resolve(__dirname, '../../../preload/index.ts'), 'utf8');
    expect(PRELOAD).toContain('el.dataset.platform = process.platform');
  });
});
