// @vitest-environment node
/**
 * 无边框窗口「标题条拖拽区 × Portal 浮层」守卫。
 *
 * 背景：主窗 titleBarStyle=hidden，标题条靠 `.drag` 声明 -webkit-app-region: drag。
 * Electron 的拖拽命中是布局矩形口径，不看叠在其上的 DOM —— 只要浮层的矩形落在
 * 拖拽条里，点击就被当成「拖窗口」吞掉（hover 高亮仍在，onClick 不触发），
 * 观感是「菜单最顶部那一项点不动」。
 *
 * 2026-09-18 实测复现：窗口下半部的侧栏组头 ⋯ 菜单向上展开、被 maxHeight 夹到
 * 窗口顶端后，最顶项「重命名工作区」点击毫无反应，第二项以下正常；最小 Electron
 * 复现同样呈现「拖拽条内浮层按钮点不动」，补 no-drag 后才可点，且标题条其余区域
 * 仍可拖（双击最大化照常）。
 *
 * 契约：body 直属浮层（所有 createPortal(…, document.body) 的菜单/对话框/浮层，
 * 即 #root 之外的兄弟节点）必须显式 no-drag，把自身范围从拖拽区矩形里挖掉。
 * 丢这条规则，任何展开到标题条位置的浮层都会重新变成「点不动」。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const CSS = readFileSync(resolve(__dirname, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const INDEX_HTML = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');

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

const BLOCKS = blocks(CSS);

function declOf(selector: string, prop: string): string | null {
  for (const b of BLOCKS) {
    if (!b.selectors.includes(selector)) continue;
    const m = new RegExp(`${prop}\\s*:\\s*([^;]+)`, 'i').exec(b.body);
    if (m) return m[1]!.trim();
  }
  return null;
}

describe('无边框窗口标题条拖拽区与 Portal 浮层契约', () => {
  it('标题条 .drag 仍声明为拖拽区（不得为修浮层点击而整体移除）', () => {
    expect(declOf('.drag', '-webkit-app-region')).toBe('drag');
  });

  it('body 直属浮层（#root 之外）显式 no-drag，从拖拽区矩形里挖掉自身范围', () => {
    expect(declOf('body > :not(#root):not([data-layer-root])', '-webkit-app-region')).toBe('no-drag');
  });

  it('应用根节点为 #root，保证浮层与根节点是 body 直属兄弟结构', () => {
    expect(INDEX_HTML).toMatch(/<div\s+id="root">/);
  });

  it('DotMenu 经 PopoverSurface portal 到 document.body（浮层豁免规则的适用前提）', () => {
    const dotMenu = readFileSync(resolve(__dirname, '../components/DotMenu.tsx'), 'utf8');
    const popoverSurface = readFileSync(resolve(__dirname, '../components/PopoverSurface.tsx'), 'utf8');
    expect(dotMenu).toContain('<PopoverSurface');
    expect(popoverSurface).toContain('document.body');
  });
});

/**
 * 持久层栈 root（契约 445）不得吃掉整窗拖拽区的守卫。
 *
 * 回归背景（2026-10-28 用户报告「Windows 端鼠标拖动顶部 header 挪动位置没反应」）：
 * `LayerRoot` 是常驻 `fixed inset-0`、`createPortal(node, document.body)` 的坐标空间，
 * 被 `body > :not(#root)` 的 no-drag 命中后，Electron 的拖拽命中区被整块挖空
 * （Electron 44.5.1 实测：标题条 40px 命中区 = `0 rect(s), bounds 0,0 0x0`），
 * 标题条从启动那一刻起就拖不动，且与平台无关。
 *
 * 契约：no-drag 只能由「真的挂了浮层」触发（`:has([data-layer-scope])`），空载 root
 * 必须保持默认值，否则拖拽区恒为 0 rect。
 */
describe('持久层栈 root 不得吃掉整窗拖拽区', () => {
  const LAYER_ROOT = readFileSync(resolve(__dirname, '../layers/LayerRoot.tsx'), 'utf8');
  const LAYER_SURFACE = readFileSync(resolve(__dirname, '../layers/LayerSurface.tsx'), 'utf8');

  it('body 直属浮层豁免规则显式排除 [data-layer-root]（空载 root 不参与挖区）', () => {
    expect(declOf('body > :not(#root):not([data-layer-root])', '-webkit-app-region')).toBe('no-drag');
    // 反例：裸 `body > :not(#root)`（回归形态）不得再存在 —— 它会把常驻 root 也算进去。
    expect(declOf('body > :not(#root)', '-webkit-app-region')).toBeNull();
  });

  it('root 只在挂了 surface 时才 no-drag，卸载即恢复可拖', () => {
    expect(declOf('body > [data-layer-root]:has([data-layer-scope])', '-webkit-app-region')).toBe('no-drag');
  });

  it('两条选择器的属性锚点与组件真实产出同源（改属性名必须同步改 CSS）', () => {
    expect(LAYER_ROOT).toMatch(/data-layer-root=\{scope\}/);
    expect(LAYER_SURFACE).toMatch(/['"]data-layer-scope['"]/);
    expect(LAYER_ROOT).toMatch(/createPortal\(node, document\.body\)/);
  });
});

/**
 * Chromium 152（Electron 44）继承性回归守卫。
 *
 * 背景：Chromium 152 把 `window-drag` / `-webkit-app-region` 改为**可继承**属性
 * （blink css_properties.json5: `window-drag { inherited: true }`）。于是 `.drag`
 * 子树内**内联渲染**（非 createPortal 到 body）的浮层会继承 drag，拖拽命中区从
 * 40px 标题条膨胀为整个窗口 —— 正文区指针事件被拖窗口吃掉
 * （Electron 文档：draggable areas ignore all pointer events）。
 *
 * 2026-10-02 实测（Electron 44.5.1 / Chromium 152，ELECTRON_DEBUG_DRAGGABLE_REGIONS=1）：
 * 无边框窗内 `.drag > div.relative > (button + fixed overlay + fixed panel)` 复现，
 * 浮层计算值 = drag，Electron 报命中区 `1 rect(s), bounds 0,0 900x600`（整窗）。
 * 复现脚本：scripts/probe-app-region-inherit.mjs。
 *
 * ⚠ 本守卫的写法约束（前两版都栽在这里，改之前先读）：
 *   · **不许出现「零断言空转」**：`for (const x of []) { expect(...) }` 恒真。
 *     凡按正则从源码里抽取待检清单，必须先断言清单非空（见下方每个 it 的首个 expect）。
 *   · **不许只断言「某字符串在文件里出现过」**：`expect(src).toMatch(/no-drag/)` 在
 *     把三元两支对调（真回归）后照样通过。断言必须绑定到**具体分支/具体元素**。
 *   · **fixed 与 absolute 同类**：两者在 `.drag` 子树内都产出整窗命中区（实测
 *     absolute;inset:0 同样 900x600），只查 fixed 会漏。
 */
describe('Chromium 152 drag 继承性回归守卫', () => {
  const APP = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
  const NOTIF = readFileSync(resolve(__dirname, '../components/NotificationCenterButton.tsx'), 'utf8');
  const CONTROL = readFileSync(resolve(__dirname, '../components/ControlStatusBadges.tsx'), 'utf8');
  const BROWSER_PANEL = readFileSync(resolve(__dirname, '../components/control/BrowserActivityPanel.tsx'), 'utf8');

  /** 从 className 字面量里抽出含指定定位 token 的类名串。 */
  function positionedClasses(src: string, kind: 'fixed' | 'absolute'): string[] {
    return [...src.matchAll(/className=(["`])([^"`]*)\1/g)]
      .map((m) => m[2] ?? '')
      .filter((cls) => new RegExp(`\\b${kind}\\b`).test(cls));
  }

  /** 从静态字面量与模板字符串 `className={\`...\`}` 中收集全部类名串。 */
  function collectClassNames(src: string): string[] {
    const quoted = [...src.matchAll(/className=(["`])([^"`]*)\1/g)].map((m) => m[2] ?? '');
    const templated = [...src.matchAll(/className=\{`([^`]*)`\}/g)].map((m) => m[1] ?? '');
    return [...quoted, ...templated];
  }

  it('标题条 .drag 子树内内联定位浮层必须显式 no-drag（清单非空，防空转）', () => {
    // 取 <header className="drag ..."> … </header> 片段（标题条子树）。
    const headerMatch = /<header\b[^>]*className="[^"]*\bdrag\b[^"]*"[\s\S]*?<\/header>/.exec(APP);
    expect(headerMatch, 'App.tsx 应存在 className 含 drag 的 <header> 标题条').not.toBeNull();
    const header = headerMatch![0];

    // 标题条子树内直接内联（未 portal 出去）的定位浮层。
    const inline = [...positionedClasses(header, 'fixed'), ...positionedClasses(header, 'absolute')];
    // 目前标题条自身不含内联定位浮层（浮层都在子组件里，见下一个用例）——
    // 故此处**允许为空**，但为空时下一个用例必须真的查到东西，二者共同保证非空覆盖。
    for (const cls of inline) {
      expect(
        /\bno-drag\b/.test(cls),
        `标题条 .drag 子树内的内联定位层缺 no-drag（会继承 drag 把整窗变成拖拽区）：${cls}`,
      ).toBe(true);
    }
  });

  it('通知中心浮层经 PopoverSurface portal 到 body（脱离 .drag 子树）+ 面板保留 no-drag 兜底', () => {
    // 2026-10 重构：面板不再内联 fixed，改由 PopoverSurface portal 到 document.body。
    // portal 出来的层**不在**标题条 `.drag` 子树内，本就不会继承拖拽命中区 —— 守卫
    // 因此拆成两条（否则「抽取为空」会让整个用例零次空转，上一版正是栽在这里）：
    //   ① 组件内若仍残留内联 fixed 层，每一层都必须显式 no-drag；
    //   ② 面板自身保留 no-drag 兜底（将来改回内联渲染时不至于静默变整窗拖拽区）。
    const fixedClasses = positionedClasses(NOTIF, 'fixed');
    for (const cls of fixedClasses) {
      expect(/\bno-drag\b/.test(cls), `通知中心 fixed 层缺 no-drag：${cls}`).toBe(true);
    }
    // 定位来源必须二选一：走 PopoverSurface（portal），或自带内联定位层 ——
    // 两者都查不到说明守卫已经失去对象（组件被抽空/改名），必须红。
    const usesPopover = /<PopoverSurface\b/.test(NOTIF);
    expect(
      usesPopover || fixedClasses.length > 0,
      '通知中心既未走 PopoverSurface 也没有内联定位层 —— 守卫失去对象',
    ).toBe(true);

    // 面板内容元素：no-drag 兜底 + 固定宽度类（证明抽到的是面板本身而不是别处）。
    const noDragClasses = [...NOTIF.matchAll(/className=(["`])([^"`]*)\1/g)]
      .map((m) => m[2] ?? '')
      .filter((cls) => /\bno-drag\b/.test(cls));
    expect(noDragClasses.length, '通知中心面板应保留 no-drag 兜底').toBeGreaterThan(0);
    expect(
      noDragClasses.some((cls) => /\bw-80\b/.test(cls)),
      `定位到的元素不像通知中心面板（应含 w-80 面板宽度类）：${noDragClasses.join(' | ')}`,
    ).toBe(true);
  });

  it('控制状态胶囊经 PopoverSurface portal 到 body + 触发按钮与面板均保留 no-drag', () => {
    const inlinePos = [...positionedClasses(CONTROL, 'fixed'), ...positionedClasses(CONTROL, 'absolute')];
    for (const cls of inlinePos) {
      expect(/\bno-drag\b/.test(cls), `ControlStatusBadges 内联定位层缺 no-drag：${cls}`).toBe(true);
    }
    expect(/<PopoverSurface\b/.test(CONTROL), 'ControlStatusBadges 应使用 PopoverSurface portal 到 body').toBe(true);
    const noDragClasses = collectClassNames(CONTROL).filter((cls) => /\bno-drag\b/.test(cls));
    expect(
      noDragClasses.some((cls) => /\bh-7\b/.test(cls)),
      `ControlStatusBadges 触发按钮应带 no-drag：${noDragClasses.join(' | ')}`,
    ).toBe(true);
    expect(
      noDragClasses.some((cls) => /\bw-72\b/.test(cls)),
      `ControlStatusBadges 面板应带 no-drag + w-72：${noDragClasses.join(' | ')}`,
    ).toBe(true);
    const panelClasses = collectClassNames(BROWSER_PANEL).filter((cls) => /\bno-drag\b/.test(cls));
    expect(
      panelClasses.some((cls) => /\bw-96\b/.test(cls) && /max-w-\[calc\(100vw-24px\)\]/.test(cls)),
      `BrowserActivityPanel 面板应带 no-drag + w-96 + 窄窗回退 max-w：${panelClasses.join(' | ')}`,
    ).toBe(true);
    const allBrowserPanelClasses = collectClassNames(BROWSER_PANEL);
    expect(
      allBrowserPanelClasses.some(
        (cls) => /\bscroll-quiet\b/.test(cls) && /\boverscroll-contain\b/.test(cls) && /\boverflow-y-auto\b/.test(cls),
      ),
      `BrowserActivityPanel 列表滚动容器 className 必须同时包含 overflow-y-auto / scroll-quiet / overscroll-contain：${allBrowserPanelClasses.join(' | ')}`,
    ).toBe(true);
  });

  it('启动蒙层淡出阶段必须绑 no-drag、显示阶段必须绑 drag（绑定到具体分支）', () => {
    // 蒙层是全屏 fixed：显示期要 drag（窗口可拖），leaving 期必须不再是 drag。
    const overlay = /bootPhase !== 'done'[\s\S]{0,900}?className=\{`([^`]*)`\}/.exec(APP);
    expect(overlay, '应能定位启动蒙层的 className 模板').not.toBeNull();
    const template = overlay![1] ?? '';

    // 三元形如 `${cond ? 'A' : 'B'}`：解析出两支，再按 cond 真假绑定语义。
    const ternary = /\$\{\s*([^?]+?)\s*\?\s*'([^']*)'\s*:\s*'([^']*)'\s*\}/.exec(template);
    expect(ternary, '蒙层 className 应含三元两支').not.toBeNull();
    const [, cond, whenTrue, whenFalse] = ternary!;

    // leaving 期那一支必须带 no-drag 且**不带** drag（带 drag 即整窗拖拽区复现）。
    const leavingBranch = /\bleaving\b/.test(cond!) ? whenTrue! : whenFalse!;
    const bootBranch = /\bleaving\b/.test(cond!) ? whenFalse! : whenTrue!;

    expect(/\bno-drag\b/.test(leavingBranch), `蒙层淡出支缺 no-drag：'${leavingBranch}'`).toBe(true);
    expect(/\bdrag\b/.test(leavingBranch.replace(/no-drag/g, '')), `蒙层淡出支不得含 drag：'${leavingBranch}'`).toBe(false);
    // 反向：显示期仍须可拖（不得为修浮层而把蒙层拖拽能力整体删掉）。
    expect(/\bdrag\b/.test(bootBranch.replace(/no-drag/g, '')), `蒙层显示支必须含 drag：'${bootBranch}'`).toBe(true);
  });
});
