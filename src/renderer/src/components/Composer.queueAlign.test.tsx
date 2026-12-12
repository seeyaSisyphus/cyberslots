// @vitest-environment jsdom
/**
 * 桌面 QueuePanel 右侧对齐规格（契约 542 五槽网格）。
 *
 * 旧口径守的是「头部折叠箭头 20px 插槽中心 === 队列项垃圾桶 20px 插槽中心」——
 * 那是「箭头在行尾、行内动作也在行尾」的旧结构下的一种局部凑法，代价是队列行用
 * `px-3`（12px）而其它行条用 `pr-8`，右缘跨行条凸出 20px。
 *
 * 新口径：**右缘对齐优先**。折叠箭头进 16px 尾标槽（右缘 `R-32`），队列行同样
 * `pr-8`，行内动作（引导/编辑/删除）作为最后一簇贴同一条 `R-32` 竖线。
 */
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { TopRails } from './Composer';
import { RAIL_LEAD_SLOT, RAIL_RIGHT_SLOT_PX, RAIL_SCROLL_GUTTER_PX } from './railLayout';
import { spacePx } from '../test-utils/spacing';

const SID = 's-desktop-queue-align';
const INDEX_CSS = readFileSync('src/renderer/src/styles/index.css', 'utf8');

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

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

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'claude',
  title: '桌面对齐测试',
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'claude/sonnet',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(filter: 'all' | 'card-compact' = 'all'): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <TopRails
        sessionId={SID}
        filter={filter}
        onEditGoal={() => {}}
        onEditItem={() => {}}
        onViewSelection={() => {}}
      />,
    );
  });
  await act(async () => {});
  return container;
}

beforeEach(() => {
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: vi
      .fn()
      .mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
    sessionChangesList: vi.fn().mockResolvedValue([]),
  } as never;
  useChatStore.setState({
    sessions: [session()],
    queues: {
      [SID]: [
        {
          id: 'q-item-1',
          text: '修改 commit 时间',
        },
      ],
    },
    goals: {},
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('桌面 QueuePanel 左右 12px 对称与行条同轴', () => {
  it('折叠箭头紧跟标题后，队列行 pr-2 加 4px 滚动槽与主行 pr-3 同为 R-12', async () => {
    const host = await mount();

    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(header, '队列主行经行壳渲染').toBeTruthy();
    // 右缘对称 12px（不再为隐藏槽留 32px 空隙）
    expect(spacePx(header.className, 'pl')).toBe(12);
    expect(spacePx(header.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);
    expect(RAIL_RIGHT_SLOT_PX).toBe(12);

    expect(header.querySelector('[data-rail-trail]')).toBeNull();
    const chevron = header.querySelector('button [data-rail-chevron]') as SVGElement;
    expect(chevron, '方向箭头紧跟标题位于主行按钮内').toBeTruthy();
    expect(chevron.classList.contains('rotate-90')).toBe(true);

    // 队列项行：左 pl-3；右侧 pr-2 + 4px 稳定滚动条槽，与主行 pr-3 同轴
    const queueRow = host.querySelector('.queue-row-in') as HTMLElement;
    expect(queueRow, '队列项行存在').toBeTruthy();
    expect(spacePx(queueRow.className, 'pl')).toBe(12);
    expect(spacePx(queueRow.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX - RAIL_SCROLL_GUTTER_PX);
    expect(spacePx(queueRow.className, 'pr') + RAIL_SCROLL_GUTTER_PX).toBe(RAIL_RIGHT_SLOT_PX);
    expect(queueRow.firstElementChild?.getAttribute('data-rail-lead')).not.toBeNull();

    // 行内动作（引导/编辑/删除）仍是 20px 图标槽，贴齐 12px 右缘
    const trashBtn = queueRow.querySelector('button[aria-label="删除"]') as HTMLElement;
    expect(trashBtn).toBeTruthy();
    expect(trashBtn.className).toContain('h-5');
    expect(trashBtn.className).toContain('w-5');
    expect(queueRow.lastElementChild).toBe(trashBtn);
    const editBtn = queueRow.querySelector('button[aria-label="编辑（回填输入框）"]') as HTMLElement;
    expect(editBtn.className).toContain('h-5');
    const steerBtn = queueRow.querySelector('button[aria-label^="引导"]') as HTMLElement;
    expect(steerBtn.className).toContain('h-5');
  });

  it('队列项行首图标与头部行首图标同槽同尺寸（中心线 = 12 + 16/2 = 20px）', async () => {
    const host = await mount();

    const headerRow = host.querySelector('[data-rail-header]') as HTMLElement;
    const headerLead = headerRow.querySelector('[data-rail-lead]') as HTMLElement;
    const queueRow = host.querySelector('.queue-row-in') as HTMLElement;
    const rowLead = queueRow.firstElementChild as HTMLElement;
    expect(headerLead, '头部行首图标槽存在').toBeTruthy();
    expect(rowLead.getAttribute('data-rail-lead'), '队列行首图标槽是行壳第一个子节点').not.toBeNull();

    // ① 同一套 16px 定宽定高居中槽：槽宽或居中方式一漂移，图标的分数偏移
    //    （13px 图标在 16px 槽内 = 1.5px）就会被设备像素吸附到不同侧，
    //    行间中心线出现 0.5~1px 锯齿（用户 2026-12-09 实拍报障的那一类错位）。
    for (const cls of RAIL_LEAD_SLOT.split(/\s+/)) {
      expect(headerLead.className.split(/\s+/), `头部图标槽缺 ${cls}`).toContain(cls);
      expect(rowLead.className.split(/\s+/), `队列图标槽缺 ${cls}`).toContain(cls);
    }

    // ② 图标同尺寸同 viewBox：12px / 13px / 14px 混用会得到不同的槽内偏移，
    //    同样吸附到不同侧 —— 行条图标的「同一尺寸」是中心线对齐的充要条件。
    const headerIcon = headerLead.querySelector('svg') as SVGElement;
    const rowIcon = rowLead.querySelector('svg') as SVGElement;
    for (const [name, icon] of [
      ['头部', headerIcon],
      ['队列项', rowIcon],
    ] as const) {
      expect(icon, `${name}图标存在`).toBeTruthy();
      expect(icon.getAttribute('width'), `${name}图标宽`).toBe('13');
      expect(icon.getAttribute('height'), `${name}图标高`).toBe('13');
      expect(icon.getAttribute('viewBox'), `${name}图标 viewBox`).toBe('0 0 24 24');
    }

    // ③ 行壳左内边距 + 行 gap 与头部行逐值相同 → 两个 16px 槽的中心线同在
    //    12 + 16/2 = 20px（左缘 12 起、槽中心 20、正文 36 三轴贯通）。
    expect(spacePx(queueRow.className, 'pl'), '队列行左内边距').toBe(spacePx(headerRow.className, 'pl'));
    expect(spacePx(queueRow.className, 'gap'), '队列行 gap').toBe(spacePx(headerRow.className, 'gap'));
  });
});

describe('桌面 QueuePanel 长队列限高', () => {
  it('普通宿主约 6 行、总控台约 4 行并露出续行，40 条明细完整保留且可键盘滚动', async () => {
    useChatStore.setState({
      queues: {
        [SID]: Array.from({ length: 40 }, (_, i) => ({ id: `q-overflow-${i}`, text: `排队消息 ${i + 1}` })),
      },
    });

    const host = await mount();
    const list = host.querySelector<HTMLElement>('[data-queue-scroll]');
    expect(list, '普通宿主的队列滚动区存在').not.toBeNull();
    expect(list!.style.maxHeight).toBe('min(184px, 32vh)');
    expect(list!.style.scrollbarGutter).toBe('stable');
    expect(list!.className).toContain('overflow-y-auto');
    expect(list!.className).toContain('overflow-x-hidden');
    expect(list!.className).toContain('overscroll-contain');
    expect(list!.className).toContain('scroll-quiet');
    expect(list!.className).not.toContain('no-scrollbar');
    expect(list!.tabIndex).toBe(0);
    expect(list!.getAttribute('role')).toBe('region');
    expect(list!.querySelectorAll('.queue-row-in')).toHaveLength(40);
    expect(list!.querySelector('[data-rail-header]'), '主行不随明细滚动').toBeNull();

    const compactHost = await mount('card-compact');
    const compactList = compactHost.querySelector<HTMLElement>('[data-queue-scroll]');
    expect(compactList, '总控台紧凑宿主的队列滚动区存在').not.toBeNull();
    expect(compactList!.style.maxHeight).toBe('min(128px, 24vh)');
    expect(compactList!.querySelectorAll('.queue-row-in')).toHaveLength(40);
  });
});

describe('桌面 QueuePanel 真实 CSS 依赖', () => {
  it('滚动槽常量与全局滚动条宽度对账，窄宽徽标收纳使用真实容器查询', () => {
    const scrollbarRules = INDEX_CSS.match(/::-webkit-scrollbar,\s*\n\*::-webkit-scrollbar\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(scrollbarRules).toContain(`width: ${RAIL_SCROLL_GUTTER_PX}px`);
    expect(INDEX_CSS).toMatch(/\.queue-rail-shell\s*\{[^}]*container-type:\s*inline-size/);
    expect(INDEX_CSS).toMatch(/@container \(max-width: 559px\)\s*\{\s*\.queue-rail-shell \.queue-meta\s*\{\s*display: none/);
  });
});
