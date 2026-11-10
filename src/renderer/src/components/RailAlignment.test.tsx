// @vitest-environment jsdom
/**
 * 桌面行条（TopRails）五槽同轴几何契约（契约 256 / 契约 441 / 契约 542）。
 *
 * 其中契约 441 守「右侧槽位贯通」：悬停关闭按钮的 32px 隐藏槽与展开项右缘、
 * 折叠箭头右缘同列，展开行不得因关闭按钮遮挡或边距分叉而与主行错位。
 *
 * ## 为什么几何断言从「逐行条」搬到「行壳原语」
 *
 * 旧实现每个行条各自手写壳，于是「对齐」只能靠逐条断言绝对值来守 —— 而绝对值本身
 * 就有 32 / 36 / 52 / 56 / 58 五套（用户 2026-11-08 截图：箭头左右横跳、同类数据
 * 逐行锯齿、不可隐藏的行条右缘凸出 20px）。那种断言只能证明「今天这几个数字还相等」，
 * 不能阻止下一个人给新行条写第六套。
 *
 * 现在几何只存在于 `<RailHeaderRow>` / `<RailRow>` / `<RailMetrics>` / `<RailTrail>`
 * 一处，本文件对**原语**断言一次，再对真实行条断言「标题 36 / 指标右缘 56 / 隐藏槽 32」
 * 的贯通 —— 行条作者即使不读契约，也不可能写出别的几何（壳里没有那个自由度）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { spacePx, widthPx } from '../test-utils/spacing';
import { DESKTOP_RAIL_ALIGNMENT } from '../test-utils/railAlignment';
import {
  RAIL_METRICS_RIGHT_PX,
  RAIL_RIGHT_SLOT_PX,
  RAIL_TITLE_INSET_PX,
  RAIL_TRAIL_SLOT_PX,
} from './railLayout';
import { RailChevron, RailHeaderButton, RailHeaderRow, RailLeadIcon, RailMetrics, RailRow, RailTrail } from './railRow';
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

/** 标题首字内距：行壳 pl + 可点区 pl + 标题之前全部前导（含它们后面的 gap）。 */
function titleInset(row: HTMLElement): number {
  const btn = row.querySelector('button, div') as HTMLElement;
  const title = row.querySelector('[data-rail-title]') as HTMLElement | null;
  if (!title) throw new Error('title missing');
  const lead = title.parentElement!;
  let x = spacePx(row.className, 'pl') + spacePx(lead.className, 'pl');
  for (const child of Array.from(lead.children)) {
    if (child === title) break;
    const svg = child instanceof SVGElement ? child : child.querySelector('svg');
    const width = widthPx((child as HTMLElement).className) || Number(svg?.getAttribute('width') ?? 0);
    x += width + spacePx(lead.className, 'gap');
  }
  void btn;
  return x;
}

/** 某元素右缘距行壳右缘的距离：行壳 pr + 其后所有兄弟宽度与 gap。 */
function rightInset(row: HTMLElement, el: HTMLElement): number {
  const container = el.parentElement!;
  const siblings = Array.from(container.children);
  let x = spacePx(row.className, 'pr');
  for (let i = siblings.length - 1; i >= 0; i -= 1) {
    const child = siblings[i] as HTMLElement;
    if (child === el) break;
    x += widthPx(child.className) + spacePx(container.className, 'gap');
  }
  return x;
}

beforeEach(() => {
  document.body.innerHTML = '';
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

describe('行壳原语几何（单点真源，契约 542）', () => {
  it('主行：标题 36 / 尾标槽 16 且右缘 32 / 指标右缘 56 / 隐藏槽 32（不传 dismiss 也留）', async () => {
    const host = await renderInto(
      <RailHeaderRow>
        <RailHeaderButton onClick={() => undefined} expanded={false}>
          <RailLeadIcon>i</RailLeadIcon>
          <span data-rail-title>t</span>
          <span className="flex-1" />
          <RailMetrics>m</RailMetrics>
          <RailTrail>
            <RailChevron />
          </RailTrail>
        </RailHeaderButton>
      </RailHeaderRow>,
    );
    const row = host.firstElementChild as HTMLElement;
    expect(titleInset(row)).toBe(RAIL_TITLE_INSET_PX);
    expect(titleInset(row)).toBe(36);

    const trail = row.querySelector('[data-rail-trail]') as HTMLElement;
    expect(widthPx(trail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    expect(rightInset(row, trail)).toBe(RAIL_RIGHT_SLOT_PX);
    expect(spacePx(row.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);

    const metrics = row.querySelector('[data-rail-metrics]') as HTMLElement;
    // 指标右缘 = 隐藏槽 32 + 尾标槽 16 + 槽间距 8
    expect(rightInset(row, metrics)).toBe(RAIL_METRICS_RIGHT_PX);
    expect(RAIL_METRICS_RIGHT_PX).toBe(56);

    // 不传 dismiss 时仍然没有隐藏按钮，但槽位（pr-8）必须在。
    expect(row.querySelector('[data-rail-dismiss]')).toBeNull();
  });

  it('主行传 dismiss → 隐藏按钮渲染且锚在 right-1（槽内的唯一出口）', async () => {
    const host = await renderInto(
      <RailHeaderRow dismiss={{ label: 'hide', onClick: () => undefined }}>
        <RailHeaderButton onClick={() => undefined}>
          <RailLeadIcon>i</RailLeadIcon>
          <span data-rail-title>t</span>
          <RailTrail />
        </RailHeaderButton>
      </RailHeaderRow>,
    );
    const btn = host.querySelector('[data-rail-dismiss]') as HTMLElement;
    expect(btn).not.toBeNull();
    expect(btn.className).toContain('absolute');
    expect(btn.className).toContain('right-1');
  });

  it('展开行：正文 36 与主行标题同列；指标右缘 56 与主行指标同列；尾标空占位仍 16', async () => {
    const host = await renderInto(
      <div>
        <RailHeaderRow>
          <RailHeaderButton onClick={() => undefined}>
            <RailLeadIcon>i</RailLeadIcon>
            <span data-rail-title>t</span>
            <span className="flex-1" />
            <RailMetrics>1</RailMetrics>
            <RailTrail>
              <RailChevron expanded />
            </RailTrail>
          </RailHeaderButton>
        </RailHeaderRow>
        <ul>
          <RailRow as="li">
            <RailLeadIcon>i</RailLeadIcon>
            <span data-rail-body className="flex-1">
              b
            </span>
            <RailMetrics>1</RailMetrics>
            <RailTrail />
          </RailRow>
        </ul>
      </div>,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    const sub = host.querySelector('li') as HTMLElement;

    // 展开行的首个文本内距（跳过 16px 图标槽 + 8px 间距）
    const subInset = spacePx(sub.className, 'pl') + spacePx(sub.className, 'gap') + widthPx((sub.firstElementChild as HTMLElement).className);
    expect(subInset).toBe(RAIL_TITLE_INSET_PX);
    expect(titleInset(header)).toBe(subInset);

    const subTrail = sub.querySelector('[data-rail-trail]') as HTMLElement;
    expect(widthPx(subTrail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    // 主行与展开行的指标列落在同一条 R-56 垂线
    const headerMetrics = header.querySelector('[data-rail-metrics]') as HTMLElement;
    const subMetrics = sub.querySelector('[data-rail-metrics]') as HTMLElement;
    expect(rightInset(header, headerMetrics)).toBe(RAIL_METRICS_RIGHT_PX);
    expect(rightInset(sub, subMetrics)).toBe(RAIL_METRICS_RIGHT_PX);
  });

  it('空占位尾标与箭头尾标同宽（否则展开行指标会向右顶 24px）', async () => {
    const host = await renderInto(
      <div>
        <RailHeaderRow>
          <RailHeaderButton onClick={() => undefined}>
            <RailLeadIcon>i</RailLeadIcon>
            <span data-rail-title>t</span>
            <RailTrail>
              <RailChevron />
            </RailTrail>
          </RailHeaderButton>
        </RailHeaderRow>
        <RailRow>
          <RailLeadIcon>i</RailLeadIcon>
          <span className="flex-1">b</span>
          <RailTrail />
        </RailRow>
      </div>,
    );
    const trails = Array.from(host.querySelectorAll('[data-rail-trail]')) as HTMLElement[];
    expect(trails).toHaveLength(2);
    for (const t of trails) expect(widthPx(t.className)).toBe(RAIL_TRAIL_SLOT_PX);
  });
});

describe('真实行条贯通（标题 36 / 指标 56 / 隐藏槽 32）', () => {
  it('ChangesBar：主行与文件行同轴，统计列同一条 R-56 垂线', async () => {
    const host = await renderInto(
      <ChangesBar
        sessionId={SID}
        entries={[{ path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 }]}
      />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    expect(spacePx(header.className, 'pr')).toBe(32);
    expect(header.querySelector('[data-rail-dismiss]')).not.toBeNull();

    const toggle = header.querySelector('button') as HTMLButtonElement;
    await act(async () => toggle.click());

    const row = host.querySelector('li') as HTMLElement;
    expect(spacePx(row.className, 'pl') + spacePx(row.className, 'gap') + widthPx((row.firstElementChild as HTMLElement).className)).toBe(36);
    expect(rightInset(row, row.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);
  });

  it('PlanWidget：主行进度与条目行同轴（36 / 56）', async () => {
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
    const toggle = header.querySelector('button') as HTMLButtonElement;
    await act(async () => toggle.click());

    expect(titleInset(header)).toBe(36);
    expect(rightInset(header, header.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);

    const row = host.querySelector('li') as HTMLElement;
    const subInset = spacePx(row.className, 'pl') + spacePx(row.className, 'gap') + widthPx((row.firstElementChild as HTMLElement).className);
    expect(subInset).toBe(36);
  });

  it('ShadowGitRail：标题 36（旧版箭头后还有盾牌 → 52，属本次收口的锯齿来源），提示列同列', async () => {
    const host = await renderInto(
      <ShadowGitRail sessionId={SID} refusal={{ reason: 'too-large', files: 120000, bytes: 4_000_000 }} />,
    );
    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(titleInset(header)).toBe(36);
    const toggle = header.querySelector('button') as HTMLButtonElement;
    await act(async () => toggle.click());
    const hint = header.parentElement!.querySelector('[data-rail-hint]') as HTMLElement;
    expect(hint).not.toBeNull();
    expect(spacePx(hint.className, 'pl')).toBe(36);
    expect(spacePx(hint.className, 'pr')).toBe(32);
  });
});

describe('注册表自洽', () => {
  it('全部行条登记为「同一套几何」：不存在第二组绝对值', () => {
    // 注册表已不含任何数字口径 —— 几何只有 railLayout 一处。
    for (const spec of DESKTOP_RAIL_ALIGNMENT) {
      expect(spec.note.length).toBeGreaterThan(0);
      expect(spec).not.toHaveProperty('header');
      expect(spec).not.toHaveProperty('list');
    }
    expect(DESKTOP_RAIL_ALIGNMENT.length).toBeGreaterThanOrEqual(11);
  });

  it('BackgroundRail 也走同一套行壳（不再有 pl-8 手写展开行）', async () => {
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

    const toggle = header.querySelector('button') as HTMLButtonElement;
    await act(async () => toggle.click());
    const sub = Array.from(host.querySelectorAll('button')).find((b) => b !== toggle && b.querySelector('[data-rail-lead]')) as HTMLElement;
    expect(sub).toBeTruthy();
    expect(spacePx(sub.className, 'pl') + spacePx(sub.className, 'gap') + widthPx((sub.firstElementChild as HTMLElement).className)).toBe(36);
    expect(rightInset(sub, sub.querySelector('[data-rail-metrics]') as HTMLElement)).toBe(56);
  });
});
