// @vitest-environment jsdom
/**
 * 桌面行条（TopRails）五槽同轴几何契约（契约 256 / 契约 441 / 契约 542）。
 *
 * ## 为什么几何断言从「逐行条」搬到「行壳原语」
 *
 * 旧实现每个行条各自手写壳，于是「对齐」只能靠逐条断言绝对值来守 —— 而绝对值本身
 * 就有 32 / 36 / 52 / 56 / 58 五套（用户 2026-11-08 截图：箭头左右横跳、同类数据
 * 逐行锯齿、不可隐藏的行条右缘凸出 20px）。
 *
 * 2026-11-11 审核又发现「壳虽收口、结构仍可写歪」：尾标箭头被挪出主行按钮后成了
 * 点不动的死图标（CronRail / WorktreeMergeBar / RaceStatusPill）、行内动作把指标列
 * 推离 `R-56`（GoalBar 计时器偏 28~52px）。故本文件除了几何，还钉住三条结构性事实：
 * ①尾标箭头本身是可点按钮且与主行同源；②`actions` 恒在指标列左侧；③指标列右缘恒 56。
 *
 * 其中契约 441 守「右侧槽位贯通」：悬停关闭按钮的 32px 隐藏槽恒在、不传 `dismiss`
 * 也不能少（否则右缘比同类凸出 20px），展开子项右侧同样继承该安全边距。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { spacePx, widthPx } from '../test-utils/spacing';
import { DESKTOP_RAIL_ALIGNMENT } from '../test-utils/railAlignment';
import {
  RAIL_METRICS_RIGHT_PX,
  RAIL_RIGHT_SLOT_PX,
  RAIL_TITLE_INSET_PX,
  RAIL_TRAIL_SLOT_PX,
} from './railLayout';
import { RailHeaderRow, RailLeadIcon, RailRow, RailTrail } from './railRow';
import BackgroundRail from './BackgroundRail';
import ChangesBar from './ChangesBar';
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

/**
 * 某元素右缘距行壳右缘的距离：逐层向上累加「其后的在流兄弟宽度 + gap」，
 * 到达行壳时再加 `pr`。绝对定位的隐藏按钮不参与流式排版，必须跳过。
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
      x += widthPx(kids[i]!.className) + spacePx(parent.className, 'gap');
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

describe('行壳原语几何与结构（单点真源，契约 542）', () => {
  it('五槽同轴：标题 36 / 尾标 16 且右缘 32 / 指标右缘 56 / 隐藏槽 32（不传 dismiss 也留）', async () => {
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

    const trail = row.querySelector('[data-rail-trail]') as HTMLElement;
    expect(widthPx(trail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    expect(rightInset(row, trail)).toBe(RAIL_RIGHT_SLOT_PX);
    expect(spacePx(row.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);

    const metrics = row.querySelector('[data-rail-metrics]') as HTMLElement;
    expect(rightInset(row, metrics)).toBe(RAIL_METRICS_RIGHT_PX);
    expect(RAIL_METRICS_RIGHT_PX).toBe(56);

    // 不传 dismiss：仍然没有隐藏按钮，但槽位（pr-8）必须在。
    expect(row.querySelector('[data-rail-dismiss]')).toBeNull();
  });

  it('尾标箭头本身是可点按钮，且与主行 onClick 同源（杜绝「死箭头」）', async () => {
    const hits: string[] = [];
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        onClick={() => hits.push('toggle')}
        expanded
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    const trailToggle = row.querySelector('[data-rail-trail-toggle]') as HTMLButtonElement;
    expect(trailToggle, '尾标槽内必须是按钮而不是裸 svg').not.toBeNull();
    expect(trailToggle.tagName).toBe('BUTTON');
    expect(trailToggle.getAttribute('aria-expanded')).toBe('true');
    expect(trailToggle.querySelector('.lucide-chevron-right')).not.toBeNull();

    await act(async () => trailToggle.click());
    expect(hits).toEqual(['toggle']);

    // 主行按钮点同一处逻辑
    const main = row.querySelector('button:not([data-rail-trail-toggle])') as HTMLButtonElement;
    await act(async () => main.click());
    expect(hits).toEqual(['toggle', 'toggle']);
  });

  it('trail="none"：仍留 16px 空槽（指标列因此不掉线）', async () => {
    const host = await renderInto(<RailHeaderRow icon={<span>i</span>} title="t" trail="none" metrics={<span>m</span>} />);
    const row = host.firstElementChild as HTMLElement;
    const trail = row.querySelector('[data-rail-trail]') as HTMLElement;
    expect(widthPx(trail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    expect(trail.children.length).toBe(0);
    expect(rightInset(row, row.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(RAIL_METRICS_RIGHT_PX);
  });

  it('actions 恒在指标列左侧：即便挂 3 个动作按钮，指标列仍落 R-56', async () => {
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
    // 动作簇整体位于指标列左侧（DOM 顺序 + 视觉顺序一致）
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
    // ① 非法嵌套必须为零（P0 回归锚点：内层 button 会被外层 button 吞掉并双触发）
    expect(row.querySelector('button button'), '<button> 不得嵌套 <button>').toBeNull();
    // ② 点击动作按钮只触发动作，不冒泡到主行
    const actionBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === '处理') as
      | HTMLButtonElement
      | undefined;
    expect(actionBtn).toBeTruthy();
    await act(async () => actionBtn!.click());
    expect(hits).toEqual(['action']);
    // ③ 主行与尾标仍各自可点
    const main = row.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => main.click());
    expect(hits).toEqual(['action', 'row']);
  });

  it('纯动作行条（无 metrics + trail=none）不留空尾标，动作簇右缘直接贴 R-32', async () => {
    const host = await renderInto(
      <RailHeaderRow
        icon={<span>i</span>}
        title="t"
        trail="none"
        actions={<button type="button">换模型</button>}
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(row.querySelector('[data-rail-trail]'), '无指标的无折叠行条不该再留 16px 空尾标').toBeNull();
    const actions = row.querySelector('[data-rail-trail-actions]') as HTMLElement;
    expect(rightInset(row, actions)).toBe(RAIL_RIGHT_SLOT_PX);
  });

  it('传 dismiss → 隐藏按钮渲染且锚在 right-1（槽内唯一出口）', async () => {
    const host = await renderInto(
      <RailHeaderRow icon={<span>i</span>} title="t" dismiss={{ label: 'hide', onClick: () => undefined }} />,
    );
    const btn = host.querySelector('[data-rail-dismiss]') as HTMLElement;
    expect(btn).not.toBeNull();
    expect(btn.className).toContain('absolute');
    expect(btn.className).toContain('right-1');
  });

  it('展开行：正文 36 与主行标题同列；指标右缘 56 与主行指标同列；尾标空占位仍 16', async () => {
    const host = await renderInto(
      <div>
        <RailHeaderRow icon={<span>i</span>} title="t" onClick={() => undefined} metrics={<span>1</span>} />
        <ul>
          <RailRow as="li">
            <RailLeadIcon>i</RailLeadIcon>
            <span data-rail-body className="flex-1">
              b
            </span>
            <RailTrail />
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

    const subTrail = sub.querySelector('[data-rail-trail]') as HTMLElement;
    expect(widthPx(subTrail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(
      RAIL_METRICS_RIGHT_PX,
    );
  });
});

describe('真实行条贯通（标题 36 / 指标 56 / 尾标 32）', () => {
  it('ChangesBar：主行与文件行同轴，统计列同一条 R-56 垂线', async () => {
    const host = await renderInto(
      <ChangesBar
        sessionId={SID}
        entries={[{ path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 }]}
        dismissKey={'src/a.ts:4:1:1'}
      />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(spacePx(header.className, 'pr')).toBe(32);
    expect(header.querySelector('[data-rail-dismiss]')).not.toBeNull();
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);

    const toggle = header.querySelector('[data-rail-trail-toggle]') as HTMLButtonElement;
    await act(async () => toggle.click());

    const row = host.querySelector('li') as HTMLElement;
    expect(
      spacePx(row.className, 'pl') +
        spacePx(row.className, 'gap') +
        widthPx((row.firstElementChild as HTMLElement).className),
    ).toBe(36);
    expect(rightInset(row, row.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);
  });

  it('PlanWidget：主行进度与条目行同轴（36 / 56），点尾标箭头可展开', async () => {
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
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);

    const toggle = header.querySelector('[data-rail-trail-toggle]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const row = host.querySelector('li') as HTMLElement;
    expect(
      spacePx(row.className, 'pl') +
        spacePx(row.className, 'gap') +
        widthPx((row.firstElementChild as HTMLElement).className),
    ).toBe(36);
  });

  it('ShadowGitRail：长标题走 titleFlex，提示列仍与标题首字同列（36 / 32）', async () => {
    const host = await renderInto(
      <ShadowGitRail sessionId={SID} refusal={{ reason: 'too-large', files: 120000, bytes: 4_000_000 }} />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    const toggle = header.querySelector('[data-rail-trail-toggle]') as HTMLButtonElement;
    await act(async () => toggle.click());
    const hint = header.parentElement!.querySelector('[data-rail-hint]') as HTMLElement;
    expect(hint).not.toBeNull();
    expect(spacePx(hint.className, 'pl')).toBe(36);
    expect(spacePx(hint.className, 'pr')).toBe(32);
  });

  it('BackgroundRail：主行指标与任务行指标同一条 R-56', async () => {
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
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);

    const toggle = header.querySelector('[data-rail-trail-toggle]') as HTMLButtonElement;
    await act(async () => toggle.click());
    // 展开行必须「挂在行壳之外」（主行按钮也带 data-rail-lead，不能用它反查）
    const sub = Array.from(host.querySelectorAll('[data-rail-lead]'))
      .map((el) => el.closest('button') as HTMLElement | null)
      .find((b) => b !== null && b.closest('[data-rail-header]') === null) as HTMLElement;
    expect(sub).toBeTruthy();
    expect(rightInset(sub, sub.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);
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
