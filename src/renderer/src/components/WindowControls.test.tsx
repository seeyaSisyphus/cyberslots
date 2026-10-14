/**
 * @vitest-environment jsdom
 *
 * Linux 自绘窗口三键（WindowControls）守卫（契约 144）。
 *
 * 背景：Linux 关掉 WCO（Electron 三键为固定单色形态，无法呈现主题红绿灯）后，
 * 窗口三键由本组件自绘。本用例钉住五件事：
 *   ① 只有 Linux 渲染（win32/darwin 渲染 null —— 不得与原生 WCO 三键双份）；
 *   ② 点击映射 windowClose / windowMinimize / windowToggleMaximize；
 *   ③ 聚焦才出红黄绿、失焦转灰（macOS 语义）；
 *   ④ 最大化态切「还原」图标与无障碍名；
 *   ⑤ 初值查询晚于推送返回时不得用旧值覆盖新值（竞态守卫）。
 *
 * 「能红」自检（变异测试）：删平台闸 → ①红；把失焦分支恒为彩色 → ③红；
 * 去掉 pushed ref → ⑤红；把三键 onClick 对调 → ②红。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { WindowControls } from './WindowControls';

type ChromeState = { focused: boolean; maximized: boolean };

interface Stub {
  windowClose: ReturnType<typeof vi.fn>;
  windowMinimize: ReturnType<typeof vi.fn>;
  windowToggleMaximize: ReturnType<typeof vi.fn>;
  push: (s: ChromeState) => void;
  unsubscribed: () => boolean;
}

let root: Root | null = null;

function stubApi(platform: string, initial: ChromeState, statePromise?: Promise<ChromeState>): Stub {
  let listener: ((s: ChromeState) => void) | null = null;
  let unsub = false;
  const api = {
    platform,
    windowClose: vi.fn(async () => undefined),
    windowMinimize: vi.fn(async () => undefined),
    windowToggleMaximize: vi.fn(async () => undefined),
    windowChromeState: vi.fn(() => statePromise ?? Promise.resolve(initial)),
    onWindowChromeStateChanged: vi.fn((cb: (s: ChromeState) => void) => {
      listener = cb;
      return () => {
        unsub = true;
        listener = null;
      };
    }),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
  return {
    windowClose: api.windowClose,
    windowMinimize: api.windowMinimize,
    windowToggleMaximize: api.windowToggleMaximize,
    push: (s) => listener?.(s),
    unsubscribed: () => unsub,
  };
}

function mount(): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<WindowControls />);
  });
  return host;
}

/** 冲掉初值查询的微任务（invoke → then → setState）。 */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

const buttons = (h: HTMLElement): HTMLButtonElement[] => [...h.querySelectorAll('button')];
const discClasses = (h: HTMLElement): string[] =>
  [...h.querySelectorAll('button > span')].map((s) => (s as HTMLElement).className);

beforeEach(() => {
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  if (root) {
    const r = root;
    root = null;
    act(() => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('Linux 自绘窗口三键（契约 144）', () => {
  it('非 Linux（win32）渲染 null —— 不与原生 WCO 三键双份', () => {
    stubApi('win32', { focused: true, maximized: false });
    const h = mount();
    expect(buttons(h).length).toBe(0);
  });

  it('Linux 渲染三键：关闭/最小化/最大化，容器显式 no-drag（拖拽条内可点）', async () => {
    stubApi('linux', { focused: true, maximized: false });
    const h = mount();
    await flush();
    const wrap = h.querySelector('[data-window-controls="linux"]') as HTMLElement;
    expect(wrap).not.toBeNull();
    expect(wrap.className).toContain('no-drag');
    expect(buttons(h).map((b) => b.getAttribute('aria-label'))).toEqual(['关闭窗口', '最小化', '最大化']);
  });

  it('点击三键分别调用 windowClose / windowMinimize / windowToggleMaximize', async () => {
    const api = stubApi('linux', { focused: true, maximized: false });
    const h = mount();
    await flush();
    const [close, min, max] = buttons(h);
    act(() => {
      close!.click();
      min!.click();
      max!.click();
    });
    expect(api.windowClose).toHaveBeenCalledTimes(1);
    expect(api.windowMinimize).toHaveBeenCalledTimes(1);
    expect(api.windowToggleMaximize).toHaveBeenCalledTimes(1);
  });

  it('聚焦出红黄绿、失焦转灰（macOS 语义）', async () => {
    const api = stubApi('linux', { focused: true, maximized: false });
    const h = mount();
    await flush();
    expect(discClasses(h)[0]).toContain('bg-[#FF5F57]');
    expect(discClasses(h)[1]).toContain('bg-[#FEBC2E]');
    expect(discClasses(h)[2]).toContain('bg-[#28C840]');
    act(() => {
      api.push({ focused: false, maximized: false });
    });
    const idle = discClasses(h);
    expect(idle[0]).toContain('bg-ink/10');
    expect(idle[0]).not.toContain('bg-[#FF5F57]');
    expect(idle[2]).not.toContain('bg-[#28C840]');
  });

  it('最大化态：绿钮切「还原」无障碍名与内向双三角图标', async () => {
    const api = stubApi('linux', { focused: true, maximized: false });
    const h = mount();
    await flush();
    expect(buttons(h)[2]!.getAttribute('aria-label')).toBe('最大化');
    act(() => {
      api.push({ focused: true, maximized: true });
    });
    const maxBtn = buttons(h)[2]!;
    expect(maxBtn.getAttribute('aria-label')).toBe('还原窗口');
    // 还原图标 = 内向双三角（与最大化态的外向双三角不同形；12×12 盒，几何关于 (6,6) 点对称）
    expect(maxBtn.querySelector('svg')!.innerHTML).toContain('M3.1 3.1H5.9V5.9Z');
  });

  it('初值查询晚于推送返回：不得用旧值覆盖新值（竞态守卫）', async () => {
    let resolveState!: (s: ChromeState) => void;
    const pending = new Promise<ChromeState>((r) => {
      resolveState = r;
    });
    const api = stubApi('linux', { focused: true, maximized: false }, pending);
    const h = mount();
    // 推送先到（失焦）；随后初值（旧：聚焦）才返回
    act(() => {
      api.push({ focused: false, maximized: false });
    });
    await act(async () => {
      resolveState({ focused: true, maximized: false });
      await Promise.resolve();
    });
    expect(discClasses(h)[0]).toContain('bg-ink/10');
  });

  it('卸载时退订状态推送（不留悬挂监听）', async () => {
    const api = stubApi('linux', { focused: true, maximized: false });
    mount();
    await flush();
    const r = root!;
    root = null;
    act(() => {
      r.unmount();
    });
    expect(api.unsubscribed()).toBe(true);
  });
});

/**
 * 符号几何不变量（结构居中 + 双实现 parity）。
 *
 * 背景（2026-10-11 用户反馈「按钮没有严格在圆圈里居中」）：像素级实测显示位置本就居中
 * （ink 质心偏移 0.000、点对称 maxDiff ≤ 3.8/255），但旧几何（6px 盒 + 1.7 粗笔画）在
 * 1x 下两条对角线把 4×4 区域糊成实心菱形、四瓣无空隙 —— 对称轴不可辨，观感即「没居中」。
 * 修法：符号盒 = 圆盘盒（12×12，1 单位 = 1px）+ 几何关于 (6,6) 点对称 + 跨度 ~6px、
 * 笔画 1.2。本组用例把「居中」从「依赖外层 flex 微调」升级为**结构不变量**：
 *   · 盒尺寸 = 盘尺寸；
 *   · 每个符号的全部顶点关于盘心点对称（用绝对命令 M/L/H/V/Z 解析，出现相对命令即红）；
 *   · 笔画宽度钉在 1.2（防回退成粗笔画糊块）；
 *   · 弹窗（vanilla 字符串）与主窗（React JSX）符号几何逐 path 一致（防双实现漂移）。
 * 变异自检：把 close 的任一顶点挪 0.1 → 点对称用例红；把笔画改 1.7 → 笔画用例红；
 * 只改主窗不改弹窗 → parity 用例红。
 */
describe('符号几何不变量（结构居中 + 双实现 parity）', () => {
  const SRC = readFileSync(resolve(__dirname, 'WindowControls.tsx'), 'utf8');
  const POPUP_SRC = readFileSync(resolve(__dirname, '../popup/main.ts'), 'utf8');

  /** 取某个 kind 分支下的全部 path d 值（下一个 kind 分支前截断）。 */
  function glyphPaths(src: string, kind: string): string[] {
    const start = src.indexOf(`kind === '${kind}'`);
    expect(start, `源码应含 kind === '${kind}' 分支`).toBeGreaterThanOrEqual(0);
    const rest = src.slice(start + 10);
    const next = rest.indexOf("kind === '");
    const seg = next >= 0 ? rest.slice(0, next) : rest;
    // 前置空白锚定：防 `kind="close"` 里的 `d="close"` 被当成路径
    return [...seg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]!);
  }

  /** 绝对命令（M/L/H/V/Z）顶点抽取；出现相对命令/曲线直接抛错（守卫只认绝对坐标）。 */
  function vertices(d: string): Array<[number, number]> {
    const tokens = d.match(/[MLHVZ]|-?\d+(?:\.\d+)?/g) ?? [];
    const out: Array<[number, number]> = [];
    let x = 0;
    let y = 0;
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i++]!;
      if (t === 'M' || t === 'L') {
        x = Number(tokens[i++]);
        y = Number(tokens[i++]);
        out.push([x, y]);
      } else if (t === 'H') {
        x = Number(tokens[i++]);
        out.push([x, y]);
      } else if (t === 'V') {
        y = Number(tokens[i++]);
        out.push([x, y]);
      } else if (t === 'Z') {
        /* 闭合回起点，不产生新顶点 */
      } else {
        throw new Error(`非绝对命令 token「${t}」（${d}）：符号几何守卫只支持 M/L/H/V/Z`);
      }
    }
    return out;
  }

  it('符号盒 = 圆盘盒（12×12，1 单位 = 1px）—— 居中不依赖外层 flex 微调', () => {
    expect(SRC).toContain('width="12" height="12" viewBox="0 0 12 12"');
  });

  for (const kind of ['close', 'minimize', 'maximize', 'restore'] as const) {
    it(`${kind}：全部顶点关于盘心 (6,6) 点对称`, () => {
      const paths = glyphPaths(SRC, kind);
      expect(paths.length, '抽取为空即守卫失效').toBeGreaterThan(0);
      const pts = paths.flatMap((d) => vertices(d));
      expect(pts.length).toBeGreaterThan(0);
      for (const [x, y] of pts) {
        const hasMirror = pts.some(([mx, my]) => Math.abs(mx - (12 - x)) < 1e-6 && Math.abs(my - (12 - y)) < 1e-6);
        expect(hasMirror, `${kind} 的顶点 (${x},${y}) 关于 (6,6) 无镜像点 —— 居中不变量被破坏`).toBe(true);
      }
    });
  }

  it('笔画宽度钉在 1.1（防回退成粗笔画糊块）', () => {
    expect(SRC).toContain('strokeWidth="1.1"');
    expect(SRC).not.toMatch(/strokeWidth="1\.[2-9]/);
  });

  it('三键为圆形按钮 + 键盘焦点走圆形金色细环（防回退成紧贴圆盘的 UA 方形焦点框）', () => {
    // 每个按钮都必须是圆角盒（UA 焦点框跟随 border-radius → 圆形）且显式声明 focus-visible 环
    const btnClasses = [...SRC.matchAll(/<button[\s\S]{0,200}?className="([^"]*)"/g)].map((m) => m[1]!);
    expect(btnClasses.length, '抽取为空即守卫失效').toBe(3);
    for (const cls of btnClasses) {
      expect(cls, `按钮缺 rounded-full：${cls}`).toContain('rounded-full');
      expect(cls, `按钮缺 focus-visible 圆环：${cls}`).toContain('focus-visible:ring-2');
      expect(cls, `按钮缺 outline-none（UA 方框未压制）：${cls}`).toContain('outline-none');
    }
  });

  it('弹窗实现与主窗符号同源（每个 kind 的 path 集合一致）', () => {
    const blockStart = POPUP_SRC.indexOf('const WC_GLYPH = {');
    const blockEnd = POPUP_SRC.indexOf('} as const;', blockStart);
    expect(blockStart, 'popup/main.ts 应含 WC_GLYPH 常量块').toBeGreaterThanOrEqual(0);
    const block = POPUP_SRC.slice(blockStart, blockEnd);
    for (const kind of ['close', 'minimize', 'maximize', 'restore'] as const) {
      const main = glyphPaths(SRC, kind).sort();
      expect(main.length, `主窗 ${kind} 无 path（守卫失效）`).toBeGreaterThan(0);
      const m = new RegExp(`\\b${kind}: '([^']*)'`).exec(block);
      expect(m, `WC_GLYPH 应含 ${kind}`).not.toBeNull();
      const popup = [...m![1]!.matchAll(/\sd="([^"]+)"/g)].map((x) => x[1]!).sort();
      expect(popup, `${kind} 双实现符号几何漂移（主窗 ${main.join(' / ')}）`).toEqual(main);
    }
  });
});
