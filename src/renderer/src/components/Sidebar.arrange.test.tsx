// @vitest-environment jsdom
// jsdom 环境：Sidebar 依赖 chatStore 与 logger.ts（两者都需要 window）。

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import type { SessionMeta } from '@shared/types';

import { arrange, computeTreeRailLines, SessionRow, RAIL_BASE_X, RAIL_STEP, RAIL_LEAD_W } from './Sidebar';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

const A = meta('A');
const B = meta('B', { parentId: 'A' });
const C = meta('C', { parentId: 'B' });
const D = meta('D', { parentId: 'C' });

/** [id, depth] for compact assertions. */
const ids = (rows: ReturnType<typeof arrange>): Array<[string, number]> =>
  rows.map((r) => [r.meta.id, r.depth]);

describe('arrange - three-level branch tree', () => {
  it('nests a full chain at depth 0 / 1 / 2', () => {
    const rows = arrange([A, B, C], [A, B, C]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
    ]);
  });

  it('caps depth at 3 for deeper chains', () => {
    const rows = arrange([A, B, C, D], [A, B, C, D]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
    ]);
  });

  it('re-anchors a branch under its nearest visible ancestor when its parent is archived', () => {
    // B 的父级被归档（不可见）→ 重新锚到最近的可见祖先（期望值见下方断言）。
    const all = [A, B, C];
    const rows = arrange([A, C], all);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'C']);
    expect(rows[1]!.depth).toBe(1);
  });

  it('skips multiple hidden ancestors and lands on the nearest visible one', () => {
    // ??A(?? root) ? B(??) ? C(??) ? D(??) ? E(??)
    const hB = meta('B', { parentId: 'A' });
    const Cv = meta('C', { parentId: 'B' });
    const hD = meta('D', { parentId: 'C' });
    const Ev = meta('E', { parentId: 'D' });
    const rows = arrange([A, Cv, Ev], [A, hB, Cv, hD, Ev]);
    expect(ids(rows)).toEqual([
      ['A', 0],
      ['C', 1],
      ['E', 2],
    ]);
  });

  it('falls back to root when the whole ancestor chain is invisible', () => {
    const all = [A, B, C]; // A→B→C 三代链，全部不可见
    const rows = arrange([C], all);
    expect(ids(rows)).toEqual([['C', 0]]);
  });

  it('treats a dangling parentId (not in allSessions) as root', () => {
    const orphan = meta('X', { parentId: 'GONE' });
    const rows = arrange([orphan], [orphan]);
    expect(ids(rows)).toEqual([['X', 0]]);
  });

  it('preserves sibling order from the input (display) order', () => {
    const x = meta('x', { parentId: 'A' });
    const y = meta('y', { parentId: 'A' });
    const rows = arrange([A, y, x], [A, x, y]);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'y', 'x']);
  });

  it('still nests engine-switch chained branches like ordinary forks', () => {
    const chained = meta('CH', { parentId: 'A', chained: true });
    const rows = arrange([A, chained], [A, chained]);
    expect(rows.map((r) => r.meta.id)).toEqual(['A', 'CH']);
    expect(rows[1]!.depth).toBe(1);
  });
});

describe('computeTreeRailLines - desktop sidebar tree guide lines', () => {
  it('returns empty lines for root sessions (depth 0)', () => {
    const items = [{ row: { depth: 0 } }, { row: { depth: 0 } }];
    const lines = computeTreeRailLines(items);
    expect(lines).toEqual([[], []]);
  });

  it('generates branch lines with continueDown for non-last siblings and terminates on last child', () => {
    const items = [
      { row: { depth: 0 } }, // Root
      { row: { depth: 1 } }, // Child 1
      { row: { depth: 1 } }, // Child 2
    ];
    const lines = computeTreeRailLines(items);
    expect(lines[0]).toEqual([]);
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: true }]);
    expect(lines[2]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
  });

  it('handles user screenshot multi-level tree correctly (ancestor pass-through + branch continue)', () => {
    // 对应用户截图结构：
    // 0: Subagent未跟随主模型 (Root)
    // 1: 手机设置subagent (Child 1)
    // 2: 手机设置subagent (Grandchild 1)
    // 3: Subagent未跟随主模型 (Grandchild 2)
    // 4: 语音不回显 (Child 2)
    // 5: 语音识别回显丢失 (Next Root)
    const items = [
      { row: { depth: 0 } }, // Row 0
      { row: { depth: 1 } }, // Row 1
      { row: { depth: 2 } }, // Row 2
      { row: { depth: 2 } }, // Row 3
      { row: { depth: 1 } }, // Row 4
      { row: { depth: 0 } }, // Row 5
    ];
    const lines = computeTreeRailLines(items);

    expect(lines[0]).toEqual([]);
    // Row 1: 后续有 Row 4 兄弟，竖线继续向下贯穿
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: true }]);
    // Row 2: 祖先 depth 1 穿透向下，当前 depth 2 拐弯并向下延伸给 Row 3
    expect(lines[2]).toEqual([
      { level: 1, kind: 'pass' },
      { level: 2, kind: 'branch', continueDown: true },
    ]);
    // Row 3: 祖先 depth 1 穿透向下，当前 depth 2 作为末尾孙分支收口 (continueDown = false)
    expect(lines[3]).toEqual([
      { level: 1, kind: 'pass' },
      { level: 2, kind: 'branch', continueDown: false },
    ]);
    // Row 4: depth 1 作为末尾子分支收口
    expect(lines[4]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    // Row 5: 根节点无导轨线
    expect(lines[5]).toEqual([]);
  });

  it('does not draw orphan ancestor pass-through line when parent has no further siblings', () => {
    const items = [
      { row: { depth: 0 } }, // Root
      { row: { depth: 1 } }, // Only Child
      { row: { depth: 2 } }, // Grandchild
      { row: { depth: 0 } }, // Next Root
    ];
    const lines = computeTreeRailLines(items);
    expect(lines[0]).toEqual([]);
    expect(lines[1]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    // Child 后面没有同级兄弟了，因此 Grandchild 左侧不应该绘制悬空的 level 1 穿透线
    expect(lines[2]).toEqual([{ level: 2, kind: 'branch', continueDown: false }]);
    expect(lines[3]).toEqual([]);
  });

  it('respects depthOffset when passed', () => {
    const items = [
      { row: { depth: 0 } },
      { row: { depth: 1 } },
    ];
    // 当 depthOffset 为 1 时，原本 depth 0 变为 1，原本 depth 1 变为 2
    const lines = computeTreeRailLines(items, 1);
    expect(lines[0]).toEqual([{ level: 1, kind: 'branch', continueDown: false }]);
    expect(lines[1]).toEqual([{ level: 2, kind: 'branch', continueDown: false }]);
  });
});

describe('desktop sidebar rail & card indentation geometry', () => {
  it('satisfies the seamless docking identity across all nesting levels', () => {
    // 1. 引线末端与卡片缩进左边缘绝对同位接触（X_trunk + W_lead === CARD_LEFT）
    expect(RAIL_BASE_X + RAIL_LEAD_W).toBe(RAIL_STEP);

    // 2. 任意层级 L >= 1 下，导轨横向引线末端恒等于缩进卡片左边缘
    for (let level = 1; level <= 5; level++) {
      const trunkX = RAIL_BASE_X + (level - 1) * RAIL_STEP;
      const leadEndX = trunkX + RAIL_LEAD_W;
      const cardLeft = level * RAIL_STEP;
      expect(leadEndX).toBe(cardLeft);
    }
  });

  it('aligns card internal collapse chevron with the next level trunk line', () => {
    // 卡片内部 padding 8px，小箭头 15px，中心为 8 + 7.5 = 15.5px (~15px)
    // 深度 D 的卡片折叠小箭头中心必须与深度 D 下降给子级的导轨干线同轴
    for (let depth = 0; depth <= 5; depth++) {
      const cardLeft = depth * RAIL_STEP;
      const chevronCenter = cardLeft + 8 + 15 / 2;
      const trunkDownX = RAIL_BASE_X + depth * RAIL_STEP;
      expect(Math.abs(chevronCenter - trunkDownX)).toBeLessThanOrEqual(0.5);
    }
  });
});

describe('SessionRow · 导轨线与卡片高亮解耦（层叠与缩进契约）', () => {
  type RowProps = Parameters<typeof SessionRow>[0];

  /** 渲染一行（depth=2 的分支行，active）并返回关键节点。
   *  纯函数几何测试量不到**绘制顺序** —— 这三条契约只有真实 DOM 结构能钉住。 */
  const renderRow = async (patch: Partial<RowProps> = {}) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={B}
          depth={2}
          isBranch
          active
          onClick={() => undefined}
          railLines={[{ level: 1, kind: 'pass' }, { level: 2, kind: 'branch', continueDown: true }]}
          {...patch}
        />,
      );
    });
    const row = host.querySelector('[data-session-id="B"]') as HTMLElement;
    // 卡片 = 行内唯一的可点击高亮层（其余交互件是按钮，不带 cursor-pointer 类）。
    const card = row.querySelector('.cursor-pointer') as HTMLElement;
    // 导轨容器 = 行内的绝对定位 aria-hidden 层（连接线另有 data-rail-connector）。
    const rails = row.querySelector(':scope > div[aria-hidden="true"]') as HTMLElement;
    const dispose = async (): Promise<void> => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    };
    return { row, card, rails, dispose };
  };

  it('卡片随层级向右缩进，高亮只落在卡片层（导轨容器不被点亮）', async () => {
    const { row, card, rails, dispose } = await renderRow({ depth: 2 });

    // ① 子会话卡片随层级**真正**向右缩进（缩进在卡片自身，而不是整行 padding）。
    expect(card.style.marginLeft).toBe(`${2 * RAIL_STEP}px`);
    // ② 高亮严格局限在卡片自身范围内：整行只有卡片这一个 bg-bg-active 层。
    //    （旧版把高亮铺在整行上，导轨的沟槽一并被点亮 →「高亮覆盖导轨线」）
    expect(row.querySelectorAll('.bg-bg-active').length).toBe(1);
    expect(card.classList.contains('bg-bg-active')).toBe(true);
    // ③ 导轨线独立外置于卡片之外（画在侧栏暗底上）。
    expect(rails).toBeTruthy();
    expect(card.contains(rails)).toBe(false);

    await dispose();
  });

  it('选中态卡片挂载 bg-bg-active、font-medium 与 shadow-sm 质感高亮，非选中态无此类名', async () => {
    const activeRow = await renderRow({ active: true });
    expect(activeRow.card.classList.contains('bg-bg-active')).toBe(true);
    expect(activeRow.card.classList.contains('font-medium')).toBe(true);
    expect(activeRow.card.classList.contains('shadow-sm')).toBe(true);
    await activeRow.dispose();

    const inactiveRow = await renderRow({ active: false });
    expect(inactiveRow.card.classList.contains('bg-bg-active')).toBe(false);
    expect(inactiveRow.card.classList.contains('font-medium')).toBe(false);
    expect(inactiveRow.card.classList.contains('shadow-sm')).toBe(false);
    expect(inactiveRow.card.classList.contains('hover:bg-bg-hover')).toBe(true);
    await inactiveRow.dispose();
  });

  it('折叠连接线绘制在卡片层内（卡片高亮盖不住它），且与下一层干线同轴', async () => {
    const { row, card, dispose } = await renderRow({
      depth: 2,
      hasChildren: true,
      childrenCollapsed: false,
      hasChildRowBelow: true,
    });

    const connector = row.querySelector('[data-rail-connector]') as HTMLElement;
    expect(connector).toBeTruthy();
    // 层叠契约：卡片是 positioned 元素，同层叠上下文内按树序绘制 —— 连接线留在卡片**之前**
    // 作兄弟就会被 active/hover 的背景整段盖掉，故必须是卡片的子节点。
    expect(card.contains(connector)).toBe(true);
    // 几何同轴：左缘相对卡片（= depth * RAIL_STEP）取 RAIL_BASE_X，
    // 绝对 X 必须恒等于下一层干线 X = RAIL_BASE_X + depth * RAIL_STEP。
    expect(connector.style.left).toBe(`${RAIL_BASE_X}px`);
    expect(2 * RAIL_STEP + Number.parseFloat(connector.style.left)).toBe(RAIL_BASE_X + 2 * RAIL_STEP);

    await dispose();
  });

  it('子分支折叠（或下方无子行）时不渲染连接线，避免留下悬空微导轨', async () => {
    const collapsed = await renderRow({ depth: 1, hasChildren: true, childrenCollapsed: true, hasChildRowBelow: true });
    expect(collapsed.row.querySelector('[data-rail-connector]')).toBeNull();
    await collapsed.dispose();

    const noChildBelow = await renderRow({ depth: 1, hasChildren: true, childrenCollapsed: false, hasChildRowBelow: false });
    expect(noChildBelow.row.querySelector('[data-rail-connector]')).toBeNull();
    await noChildBelow.dispose();
  });
});

describe('SessionRow · 根会话不缩进', () => {
  it('depth=0 时不加左外边距（根会话与分组首列对齐）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionRow meta={A} depth={0} isBranch={false} active={false} onClick={() => undefined} />);
    });
    const card = host.querySelector('[data-session-id="A"] .cursor-pointer') as HTMLElement;
    expect(card.style.marginLeft).toBe('');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});
describe('SessionRow · 分支导轨流线弧度与图标紧密咬合契约', () => {
  it('SessionBranchRail 渲染 9px 饱满流线大圆角与无缝融合垂直线', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={B}
          depth={1}
          isBranch
          active={false}
          onClick={() => undefined}
          railLines={[{ level: 1, kind: 'branch', continueDown: true }]}
        />,
      );
    });

    const row = host.querySelector('[data-session-id="B"]') as HTMLElement;
    const rails = row.querySelector(':scope > div[aria-hidden="true"]') as HTMLElement;
    expect(rails).toBeTruthy();

    // 1. 拐弯弧线为 9px 饱满圆角，高 9px、宽 RAIL_LEAD_W (9px)，自 y=7px 至 y=16px
    const curve = rails.querySelector('.rounded-bl-\\[9px\\]') as HTMLElement;
    expect(curve).toBeTruthy();
    expect(curve.style.top).toBe('7px');
    expect(curve.style.height).toBe('9px');
    expect(curve.style.width).toBe(`${RAIL_LEAD_W}px`);

    // 2. 上半段垂直进线高 8px，与 top: 7px 拐角盒子有 1px 重叠，消除渲染微缝
    const spans = Array.from(rails.querySelectorAll<HTMLElement>(':scope > span'));
    const topLead = spans.find((s) => s.style.height === '8px');
    expect(topLead).toBeTruthy();
    expect(topLead!.classList.contains('top-0')).toBe(true);

    // 3. 下半段垂直出线自 top: 15px 延伸至行底，与拐角底部 (y=16px) 无缝接力
    const bottomLead = spans.find((s) => s.style.top === '15px');
    expect(bottomLead).toBeTruthy();
    expect(bottomLead!.classList.contains('bottom-0')).toBe(true);
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('叶子分支行（isBranch && !hasChildren）省略 15px 空白占位槽，紧密咬合 EngineIcon', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={B}
          depth={1}
          isBranch
          hasChildren={false}
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="B"] .cursor-pointer') as HTMLElement;
    // 关键契约：无子分支的叶子分支行不得渲染 15px 空白占位 span
    const placeholder = card.querySelector('span.w-\\[15px\\]');
    expect(placeholder).toBeNull();

    // 首位内容直接为 EngineIcon，与卡片左内边缘仅留 8px 内边距（px-2）
    const engineIcon = card.querySelector('svg');
    expect(engineIcon).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('非分支普通行（!isBranch && !hasChildren）保留 15px 占位槽保证根标题对齐', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={A}
          depth={0}
          isBranch={false}
          hasChildren={false}
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="A"] .cursor-pointer') as HTMLElement;
    // 普通根会话无子分支时，保留 15px 占位槽以保持标题对齐
    const placeholder = card.querySelector('span.w-\\[15px\\]');
    expect(placeholder).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});

describe('SessionRow · 引擎图标呈现契约（有分支默认常驻，无分支悬浮淡入）', () => {
  it('无分支普通行（!isBranch && !hasChildren）：左侧 15px 槽位内置引擎图标且平时透明（opacity-0）、悬浮原位淡入（group-hover:opacity-100）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={A}
          depth={0}
          isBranch={false}
          hasChildren={false}
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="A"] .cursor-pointer') as HTMLElement;
    // 15px 占位槽存在，且具备悬浮淡入类名
    const hoverSlot = card.querySelector('span.w-\\[15px\\]') as HTMLElement;
    expect(hoverSlot).toBeTruthy();
    expect(hoverSlot.className).toContain('opacity-0');
    expect(hoverSlot.className).toContain('group-hover:opacity-100');

    // 槽位内部包含 EngineIcon
    const iconInSlot = hoverSlot.querySelector('svg');
    expect(iconInSlot).toBeTruthy();

    // 标题紧随 hover 槽，中间没有多余的常驻 EngineIcon
    const title = card.querySelector('span.truncate');
    expect(title).toBeTruthy();
    expect(hoverSlot.nextElementSibling).toBe(title);
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('有子分支的父会话行（!isBranch && hasChildren）：左侧呈现折叠箭头，同时紧随常驻展示引擎图标（父子多引擎对称）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={A}
          depth={0}
          isBranch={false}
          hasChildren
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="A"] .cursor-pointer') as HTMLElement;
    // 左侧呈现 15px 折叠按钮（无 opacity-0 槽位）
    const chevronBtn = card.querySelector('button.w-\\[15px\\]');
    expect(chevronBtn).toBeTruthy();
    expect(card.querySelector('span.w-\\[15px\\]')).toBeNull();

    // 紧随折叠箭头常驻呈现 EngineIcon（位于折叠按钮和标题之间，非透明）
    const chevronTip = chevronBtn?.closest('span') ?? chevronBtn;
    const engineIcon = chevronTip?.nextElementSibling;
    expect(engineIcon?.tagName.toLowerCase()).toBe('svg');
    expect(engineIcon?.getAttribute('class') ?? '').toContain('text-ink-soft');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('叶子分支行（isBranch && !hasChildren）：无 15px 槽位，默认常态展示引擎图标', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={B}
          depth={1}
          isBranch
          hasChildren={false}
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="B"] .cursor-pointer') as HTMLElement;
    expect(card.querySelector('.w-\\[15px\\]')).toBeNull();
    const firstSvg = card.querySelector('svg');
    expect(firstSvg).toBeTruthy();
    expect(firstSvg?.getAttribute('class') ?? '').toContain('text-ink-soft');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('多级分支中间父会话（isBranch && hasChildren）：左侧呈现折叠箭头，同时常驻展示自身引擎图标', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionRow
          meta={B}
          depth={1}
          isBranch
          hasChildren
          active={false}
          onClick={() => undefined}
        />,
      );
    });

    const card = host.querySelector('[data-session-id="B"] .cursor-pointer') as HTMLElement;
    // 呈现折叠箭头
    const chevronBtn = card.querySelector('button.w-\\[15px\\]');
    expect(chevronBtn).toBeTruthy();

    // 紧随其后呈现常驻自身的 EngineIcon
    const chevronTip = chevronBtn?.closest('span') ?? chevronBtn;
    const engineIcon = chevronTip?.nextElementSibling;
    expect(engineIcon?.tagName.toLowerCase()).toBe('svg');
    expect(engineIcon?.getAttribute('class') ?? '').toContain('text-ink-soft');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});
