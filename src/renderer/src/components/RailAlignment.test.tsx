// @vitest-environment jsdom
/**
 * 桌面行条（TopRails）内部左轴几何契约（契约 256 / 441）。
 *
 * 用户报障（2026-11-02 截图）：ChangesBar 展开后文件清单左缘比标题首字左探 20px。
 * 根因不是「少了一个 pl-5」，而是「对齐」被当成元素属性来守：既有测试只断言
 * `pr-8` 类名在场（右侧），左侧没有任何锚点；契约 256 是散文、长期未绑定。
 *
 * 本文件按 `DESKTOP_RAIL_ALIGNMENT` 注册表逐条断言：
 *   内容列内距（chevron 之后）=== 展开内容列内距 === 注册表期望值；
 *   右侧关闭槽位 === 32px（契约 441，与左侧同一断言，杜绝单侧守卫）。
 *
 * 几何值从真实 DOM 的类名 + SVG 宽度推导（jsdom 不排版），与实现同源；
 * 去掉 `RAIL_LIST_ROW` / 改回 `gap-2` 都会红。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { spacePx, widthPx } from '../test-utils/spacing';
import { DESKTOP_RAIL_ALIGNMENT, type RailAlignmentSpec } from '../test-utils/railAlignment';
import { RAIL_LEAD_SLOT_PX, RAIL_PAD_X_PX, RAIL_RIGHT_SLOT_PX, RAIL_TITLE_INSET_PX } from './railLayout';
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

function specOf(file: string): RailAlignmentSpec {
  const spec = DESKTOP_RAIL_ALIGNMENT.find((s) => s.file === file);
  if (!spec) throw new Error(`rail alignment spec missing: ${file}`);
  return spec;
}

/**
 * 标题首字内距 = 主行 pl + 按钮自身 pl + 标题之前所有兄弟（箭头/类别图标）宽度
 * + 每个图标后的 gap。直接量 `[data-rail-title]`，不再只量第一个 svg ——
 * ShadowGit 的 chevron 之后还有一个 12px 盾牌，只量 chevron 会少 20px。
 */
function titleInset(host: HTMLElement): number {
  const button = host.querySelector('.relative button') as HTMLButtonElement | null;
  if (!button) throw new Error('header button missing');
  const row = button.parentElement!;
  const title = button.querySelector('[data-rail-title]');
  if (!title) throw new Error('title missing');
  let x = spacePx(row.className, 'pl') + spacePx(button.className, 'pl');
  for (const child of Array.from(button.children)) {
    if (child === title) break;
    const svgWidth = child instanceof SVGElement ? Number(child.getAttribute('width')) : 0;
    const innerSvg = child.querySelector('svg');
    const width = svgWidth
      || widthPx((child as HTMLElement).className)
      || (innerSvg ? Number(innerSvg.getAttribute('width')) : 0);
    x += width + spacePx(button.className, 'gap');
  }
  return x;
}

/**
 * 逐个 `<ul>` 解算：每份清单各自的左基准 + 右缘 + 全部直接子行的正文列内距。
 * 不共用「第一个 ul」的基准 —— 第二份 padding 不同的清单不能借第一份的 12px 假绿。
 */
function listGroups(host: HTMLElement, lead: 'pad' | 'icon'): Array<{ pr: number; insets: number[] }> {
  const lists = Array.from(host.querySelectorAll('ul'));
  if (lists.length === 0) throw new Error('list missing');
  return lists.map((list) => {
    const base = spacePx(list.className, 'pl');
    const rows = Array.from(list.children).filter((el) => el.tagName === 'LI') as HTMLLIElement[];
    const insets = rows.map((row) => {
      const inset = base + spacePx(row.className, 'pl');
      if (lead === 'pad') return inset;
      const slot = row.firstElementChild as HTMLElement | null;
      if (!slot) throw new Error('lead slot missing');
      return inset + spacePx(row.className, 'gap') + widthPx(slot.className);
    });
    return { pr: spacePx(list.className, 'pr'), insets };
  });
}

const roots: Root[] = [];

async function renderInto(node: JSX.Element): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(node));
  return host;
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

describe('桌面行条内部左轴几何（契约 256）', () => {
  it('ChangesBar：内容列 32 === 清单正文 32；右侧关闭槽 32', async () => {
    const spec = specOf('ChangesBar.tsx');
    const host = await renderInto(
      <ChangesBar
        sessionId={SID}
        entries={[{ path: 'src/a.ts', name: 'a.ts', adds: 4, dels: 1, status: 'modified', sessions: 1 }]}
      />,
    );

    expect(titleInset(host)).toBe(spec.header);
    const groups = listGroups(host, 'pad');
    for (const group of groups) {
      expect(group.pr).toBe(RAIL_RIGHT_SLOT_PX);
      expect(group.insets.length).toBeGreaterThan(0);
      expect(group.insets.every((v) => v === spec.list)).toBe(true);
    }
  });

  it('PlanWidget：内容列 32 === 清单正文 32（14px 图标槽 + 6px 间距）', async () => {
    const spec = specOf('PlanWidget.tsx');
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
    const toggle = host.querySelector('.relative button') as HTMLButtonElement;
    await act(async () => toggle.click());

    expect(titleInset(host)).toBe(spec.header);
    const groups = listGroups(host, 'icon');
    for (const group of groups) {
      // PlanWidget 无逐行右侧动作：保留原 px-3 的 12px 紧凑右缘，不套 32px 操作槽。
      expect(group.pr).toBe(12);
      expect(group.insets.length).toBeGreaterThan(0);
      expect(group.insets.every((v) => v === spec.list)).toBe(true);
    }
  });

  it('ShadowGitRail：标题首字 52 === 提示列 52；右侧关闭槽 32', async () => {
    const spec = specOf('ShadowGitRail.tsx');
    const host = await renderInto(
      <ShadowGitRail sessionId={SID} refusal={{ reason: 'too-large', files: 120000, bytes: 4_000_000 }} />,
    );
    const toggle = host.querySelector('.relative button') as HTMLButtonElement;
    await act(async () => toggle.click());

    expect(titleInset(host)).toBe(spec.header);
    const hint = host.querySelector('[data-rail-hint]') as HTMLElement | null;
    expect(hint).not.toBeNull();
    expect(spacePx(hint!.className, 'pl')).toBe(spec.hint);

    const headerRow = toggle.parentElement!;
    expect(spacePx(headerRow.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);
  });

  it('单一真源数值自洽：12 + 20 = 32，右侧槽 32', () => {
    expect(RAIL_PAD_X_PX + RAIL_LEAD_SLOT_PX).toBe(RAIL_TITLE_INSET_PX);
    expect(RAIL_TITLE_INSET_PX).toBe(32);
    expect(RAIL_RIGHT_SLOT_PX).toBe(32);
  });
});
