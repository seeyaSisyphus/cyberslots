// @vitest-environment jsdom
/**
 * 桌面行条（TopRails）同轴几何与交互契约（设计 1 单点真源，契约 256 / 契约 441 / 契约 542）。
 *
 * - 左右统一 12px 对称内边距（`pl-3 pr-3`），移除右侧独立箭头列与常驻 32px 空白占位。
 * - 方向箭头（`[data-rail-chevron]`）内联紧跟标题 / 角标，位于主行可点 `<button>` 内。
 * - 隐藏按钮（`[data-rail-dismiss-slot]`）常态 `-ml-2 w-0`（净占 0px），`group-hover` /
 *   `focus-within` 滑出 20px；无 `actions` 时位于最右 `[metrics] [dismiss]`，存在
 *   `actions` 时固定插在 `actions` 左侧 `[dismiss] [actions] [metrics]`，交互按钮永不位移。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { spacePx, tokenPx, widthPx } from '../test-utils/spacing';
import { DESKTOP_RAIL_ALIGNMENT } from '../test-utils/railAlignment';
import {
  RAIL_DISMISS_SLOT_PX,
  RAIL_METRICS_RIGHT_PX,
  RAIL_PAD_X_PX,
  RAIL_RIGHT_SLOT_PX,
  RAIL_TITLE_INSET_PX,
} from './railLayout';
import { RailHeaderRow, RailLeadIcon, RailRow } from './railRow';
import BackgroundRail from './BackgroundRail';
import ChangesBar from './ChangesBar';
import ContextOverflowRail from './ContextOverflowRail';
import PlanWidget from './PlanWidget';
import ShadowGitRail from './ShadowGitRail';

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const SID = 's-rail-align';
const roots: Root[] = [];

async function renderInto(node: JSX.Element): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(node));
  return host;
}

/** 标题首字内距：行壳 pl + 可点区 pl + ① 图标槽宽与它后面的 gap。 */
function titleInset(row: HTMLElement): number {
  const body = row.querySelector('button, div') as HTMLElement;
  const title = row.querySelector('[data-rail-title]') as HTMLElement | null;
  if (!title) throw new Error('title missing');
  const container = title.parentElement!;
  let x = spacePx(row.className, 'pl') + spacePx(body.className, 'pl');
  for (const child of Array.from(container.children)) {
    if (child === title) break;
    x += widthPx((child as HTMLElement).className) + spacePx(container.className, 'gap');
  }
  return x;
}

function leftMarginPx(className: string): number {
  let found = 0;
  for (const token of className.split(/\s+/)) {
    const neg = /^-ml-(.+)$/.exec(token);
    if (neg) {
      found = -tokenPx(neg[1]!);
      continue;
    }
    const pos = /^ml-(.+)$/.exec(token);
    if (pos) found = tokenPx(pos[1]!);
  }
  return found;
}

/**
 * 某元素右缘距行壳右缘的距离：逐层向上累加「其后的在流兄弟宽度 + 左外边距 + gap」，
 * 到达行壳时再加 `pr`。若隐藏滑出槽丢失 `-ml-2` 抵消项，此处会暴露出 +8px 幽灵空隙。
 */
function rightInset(row: HTMLElement, el: HTMLElement): number {
  let node: HTMLElement = el;
  let x = 0;
  while (node !== row) {
    const parent = node.parentElement!;
    const kids = (Array.from(parent.children) as HTMLElement[]).filter(
      (k) => !k.className.includes('absolute'),
    );
    const idx = kids.indexOf(node);
    for (let i = idx + 1; i < kids.length; i += 1) {
      const k = kids[i]!;
      x += leftMarginPx(k.className) + widthPx(k.className) + spacePx(parent.className, 'gap');
    }
    if (parent === row) x += spacePx(row.className, 'pr');
    node = parent;
  }
  return x;
}

beforeEach(() => {
  document.body.innerHTML = '';
  // jsdom 无 preload 桥：ChangesBar 经 useChangesRailState 发 changesList IPC。
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionChangesList: vi.fn(async () => []),
  };
  useChatStore.setState({
    settings: { language: 'zh' } as never,
    sessions: [{ id: SID, status: 'running', title: 't', cwd: '/tmp/demo', engine: 'kimi' } as never],
    ui: { [SID]: { messages: [] } } as never,
    planDismissed: {},
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  document.body.innerHTML = '';
});

describe('行壳原语几何与结构（设计 1 单点真源）', () => {
  it('左右 12px 对称：标题 36 / 右边距 12 / 指标右缘 12 / 隐藏槽常态净占 0px', async () => {
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        onClick={() => undefined}
        expanded={false}
        metrics={<span>m</span>}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(titleInset(row)).toBe(RAIL_TITLE_INSET_PX);
    expect(titleInset(row)).toBe(36);

    expect(spacePx(row.className, 'pl')).toBe(RAIL_PAD_X_PX);
    expect(spacePx(row.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);
    expect(RAIL_RIGHT_SLOT_PX).toBe(12);
    expect(row.querySelector('[data-rail-trail]')).toBeNull();

    const metrics = row.querySelector('[data-rail-metrics]') as HTMLElement;
    expect(rightInset(row, metrics)).toBe(RAIL_METRICS_RIGHT_PX);
    expect(RAIL_METRICS_RIGHT_PX).toBe(12);

    // 不传 dismiss：无隐藏按钮，也无多余右侧留白。
    expect(row.querySelector('[data-rail-dismiss]')).toBeNull();
  });

  it('方向箭头紧跟标题/角标右侧、位于主行按钮内（无右端独立箭头按钮，展开旋 90°）', async () => {
    const hits: string[] = [];
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        badge={<span>b</span>}
        onClick={() => hits.push('toggle')}
        expanded={false}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(row.querySelector('[data-rail-trail-toggle]')).toBeNull();

    const main = row.querySelector('button') as HTMLButtonElement;
    const chevron = main.querySelector('[data-rail-chevron]') as SVGElement;
    expect(chevron, '方向箭头必须位于主行可点按钮内').not.toBeNull();
    expect(chevron.classList.contains('rotate-90')).toBe(false);

    const title = main.querySelector('[data-rail-title]') as HTMLElement;
    // 箭头位于标题与角标之后（且没有 flex-1 推开它）
    expect(title.compareDocumentPosition(chevron) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await act(async () => main.click());
    expect(hits).toEqual(['toggle']);

    const expandedHost = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        onClick={() => undefined}
        expanded
      />,
    );
    const expandedChevron = expandedHost.querySelector('[data-rail-chevron]') as SVGElement;
    expect(expandedChevron.classList.contains('rotate-90')).toBe(true);
  });

  it('trail="none" 或无 onClick 时不渲染方向箭头，指标列仍贴 R-12', async () => {
    const host = await renderInto(<RailHeaderRow icon={<span>i</span>} title="t" trail="none" metrics={<span>m</span>} />);
    const row = host.firstElementChild as HTMLElement;
    expect(row.querySelector('[data-rail-chevron]')).toBeNull();
    expect(row.querySelector('[data-rail-trail]')).toBeNull();
    expect(rightInset(row, row.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(RAIL_METRICS_RIGHT_PX);
  });

  it('actions 恒在指标列左侧，指标列常态贴 R-12', async () => {
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        trail="none"
        actions={
          <>
            <button className="h-5 w-5">a</button>
            <button className="h-5 w-5">b</button>
            <button className="h-5 w-5">c</button>
          </>
        }
        metrics={<span>12s</span>}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    const metrics = row.querySelector('[data-rail-metrics]') as HTMLElement;
    expect(rightInset(row, metrics)).toBe(RAIL_METRICS_RIGHT_PX);
    const actions = row.querySelector('[data-rail-trail-actions]') as HTMLElement;
    expect(actions, '动作簇必须真的渲染在行内').not.toBeNull();
    expect(metrics.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('actions 与主行可点区是平级兄弟：不产生 <button> 嵌套，点击动作不触发主行 onClick', async () => {
    const hits: string[] = [];
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        onClick={() => hits.push('row')}
        expanded={false}
        actions={
          <button type="button" onClick={() => hits.push('action')}>
            处理
          </button>
        }
        metrics={<span>1</span>}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(row.querySelector('button button'), '<button> 不得嵌套 <button>').toBeNull();
    const actionBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === '处理') as
      | HTMLButtonElement
      | undefined;
    expect(actionBtn).toBeTruthy();
    await act(async () => actionBtn!.click());
    expect(hits).toEqual(['action']);
    const main = row.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => main.click());
    expect(hits).toEqual(['action', 'row']);
  });

  it('纯动作行条（无 metrics + trail=none）动作簇右缘直接贴 R-12', async () => {
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        trail="none"
        actions={<button type="button">换模型</button>}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(row.querySelector('[data-rail-trail]')).toBeNull();
    const actions = row.querySelector('[data-rail-trail-actions]') as HTMLElement;
    expect(rightInset(row, actions)).toBe(RAIL_RIGHT_SLOT_PX);
  });

  it('传 dismiss（无 actions）→ 常态净占 0px（metrics 仍落 R-12），悬停滑出至最右侧 20px', async () => {
    const hits: string[] = [];
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        onClick={() => hits.push('row')}
        metrics={<span>+4 −1</span>}
        dismiss={{ label: 'hide', onClick: () => hits.push('dismiss') }}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    const metrics = row.querySelector('[data-rail-metrics]') as HTMLElement;
    const slot = row.querySelector('[data-rail-dismiss-slot]') as HTMLElement;
    const btn = row.querySelector('[data-rail-dismiss]') as HTMLButtonElement;

    expect(slot).not.toBeNull();
    expect(btn).not.toBeNull();
    // 顺序：metrics 在前，dismiss 在最右
    expect(slot.compareDocumentPosition(metrics) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    // 常态 -ml-2 w-0 抵消 gap-2 → metrics 右缘仍在 12px
    expect(rightInset(row, metrics)).toBe(RAIL_METRICS_RIGHT_PX);
    expect(slot.className).toContain('w-0');
    expect(slot.className).toContain('-ml-2');
    expect(slot.className).toContain(`group-hover:w-${RAIL_DISMISS_SLOT_PX / 4}`);
    expect(slot.className).toContain('group-hover:opacity-100');
    expect(btn.className).toContain('h-5');
    expect(btn.className).toContain('w-5');
    expect(btn.className).not.toContain('absolute');

    await act(async () => btn.click());
    expect(hits).toEqual(['dismiss']);
  });

  it('传 dismiss 且存在 actions → 隐藏槽滑出在 actions 左侧（交互按钮常态与 hover 均不位移）', async () => {
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        trail="none"
        actions={<button type="button">压缩</button>}
        dismiss={{ label: 'hide', onClick: () => undefined }}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    const slot = row.querySelector('[data-rail-dismiss-slot]') as HTMLElement;
    const actions = row.querySelector('[data-rail-trail-actions]') as HTMLElement;
    expect(actions.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(rightInset(row, actions)).toBe(RAIL_RIGHT_SLOT_PX);
  });

  it('展开行：正文 36 与主行标题同列；指标右缘 12 与主行指标同列（左右 12px 对称）', async () => {
    const host = await renderInto(
      <div>
        <RailHeaderRow icon={<span>i</span>} title="t" onClick={() => undefined} metrics={<span>1</span>} />
        <ul>
          <RailRow as="li">
            <RailLeadIcon>i</RailLeadIcon>
            <span data-rail-body className="flex-1">
              b
            </span>
          </RailRow>
        </ul>
      </div>,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    const sub = host.querySelector('li') as HTMLElement;

    const subInset =
      spacePx(sub.className, 'pl') +
      spacePx(sub.className, 'gap') +
      widthPx((sub.firstElementChild as HTMLElement).className);
    expect(subInset).toBe(RAIL_TITLE_INSET_PX);
    expect(titleInset(header)).toBe(subInset);
    expect(spacePx(sub.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(
      RAIL_METRICS_RIGHT_PX,
    );
  });
});

describe('真实行条贯通（标题 36 / 右缘 12 / 内联箭头 / 滑出隐藏）', () => {
  it('ChangesBar：主行与文件行同轴，统计列常态同一条 R-12 垂线', async () => {
    const host = await renderInto(
      <ChangesBar
        sessionId={SID}
        entries={[{ path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 }]}
        dismissKey={'src/a.ts:4:1:1'}
      />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(spacePx(header.className, 'pr')).toBe(12);
    expect(header.querySelector('[data-rail-dismiss]')).not.toBeNull();
    expect(header.querySelector('button [data-rail-chevron]')).not.toBeNull();
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(12);

    const toggle = header.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => toggle.click());

    const row = host.querySelector('li') as HTMLElement;
    expect(
      spacePx(row.className, 'pl') +
        spacePx(row.className, 'gap') +
        widthPx((row.firstElementChild as HTMLElement).className),
    ).toBe(36);
    expect(spacePx(row.className, 'pr')).toBe(12);
    expect(rightInset(row, row.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(12);
  });

  it('PlanWidget：主行进度与条目行同轴（36 / 12），点击主行可展开', async () => {
    const planMsg = {
      kind: 'plan',
      id: 'p1',
      turnId: 1,
      createdAt: 2,
      entries: [{ status: 'pending', content: '任务一' }],
    } as unknown as UnifiedMessage;
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [
            { kind: 'user', id: 'u1', turnId: 1, text: '开始', createdAt: 1 } as UnifiedMessage,
            planMsg,
          ],
        },
      } as never,
    });

    const host = await renderInto(<PlanWidget sessionId={SID} />);
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(12);

    const toggle = header.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const row = host.querySelector('li') as HTMLElement;
    expect(
      spacePx(row.className, 'pl') +
        spacePx(row.className, 'gap') +
        widthPx((row.firstElementChild as HTMLElement).className),
    ).toBe(36);
    expect(spacePx(row.className, 'pr')).toBe(12);
  });

  it('ShadowGitRail：长标题走 titleFlex 且紧跟内联箭头，提示列同列（36 / 12）', async () => {
    const host = await renderInto(
      <ShadowGitRail sessionId={SID} refusal={{ reason: 'too-large', files: 120000, bytes: 4_000_000 }} />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(spacePx(header.className, 'pr')).toBe(12);
    const titleEl = header.querySelector('[data-rail-title]') as HTMLElement;
    expect(titleEl.className).not.toContain('flex-1');
    expect(header.querySelector('button [data-rail-chevron]')).not.toBeNull();

    const toggle = header.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const hint = header.parentElement!.querySelector('[data-rail-hint]') as HTMLElement;
    expect(hint).not.toBeNull();
    expect(spacePx(hint.className, 'pl')).toBe(36);
    expect(spacePx(hint.className, 'pr')).toBe(12);
  });

  it('BackgroundRail：主行指标与任务行指标同一条 R-12', async () => {
    const host = await renderInto(
      <BackgroundRail
        sessionId={SID}
        data={{
          tasks: [
            {
              id: 't1',
              engine: 'claude',
              kind: 'subagent',
              status: 'running',
              title: '审查',
              startedAt: Date.now() - 5000,
              updatedAt: Date.now(),
              elapsedMs: 5000,
              eventCount: 3,
              cancellable: false,
              tracking: 'detached',
              source: 'engine',
            },
          ],
          signature: 'x',
          source: 'native',
        }}
      />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(12);

    const toggle = header.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => toggle.click());
    // 展开行必须「挂在行壳之外」（主行按钮也带 data-rail-lead，不能用它反查）
    const sub = Array.from(host.querySelectorAll('[data-rail-lead]'))
      .map((el) => el.closest('button') as HTMLElement | null)
      .find((b) => b !== null && b.closest('[data-rail-header]') === null) as HTMLElement;
    expect(sub).toBeTruthy();
    expect(rightInset(sub, sub.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(12);
  });

  it('ContextOverflowRail：无箭头，隐藏槽滑出在「换模型 / 压缩」左侧（动作贴 R-12 不躲鼠标）', async () => {
    const host = await renderInto(<ContextOverflowRail sessionId={SID} used={250_000} size={200_000} />);
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(header.querySelector('[data-rail-chevron]')).toBeNull();
    const slot = header.querySelector('[data-rail-dismiss-slot]') as HTMLElement;
    const actions = header.querySelector('[data-rail-trail-actions]') as HTMLElement;
    expect(slot).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(actions.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(rightInset(header, actions)).toBe(12);
  });
});

describe('注册表自洽', () => {
  it('登记表只描述结构事实，不再持有第二组几何绝对值', () => {
    for (const spec of DESKTOP_RAIL_ALIGNMENT) {
      expect(spec.note.length).toBeGreaterThan(0);
      expect(spec).not.toHaveProperty('header');
      expect(spec).not.toHaveProperty('list');
      expect(spec.headerRows).toBeGreaterThanOrEqual(1);
    }
    expect(DESKTOP_RAIL_ALIGNMENT.length).toBeGreaterThanOrEqual(11);
  });
});

void vi;
void ({} as Partial<SessionMeta>);
