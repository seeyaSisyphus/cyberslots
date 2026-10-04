/**
 * @vitest-environment jsdom
 *
 * TurnRail（对话区左缘回合导航刻度条）**显示门槛**的判据接线。
 *
 * 历史口径：`MIN_TURNS = 4` —— 超过 3 轮问答才出现刻度条。
 * 用户 2026-10-04 要求下调为「大于等于 2 就显示」：两轮问答即出现两根刻度。
 *
 * 本文件钉住的边界：
 *  ① 1 轮 → 不渲染（单根孤线没有导航价值，仍是空白）；
 *  ② 2 轮 → 渲染 2 根刻度（本次下调的**下界**，回归成 4 会在这里红）；
 *  ③ 3 轮 → 渲染 3 根刻度（旧门槛的夹缝：过去不显示，现在必须显示）；
 *  ④ 门槛与刻度数同源：`turns.length < MIN_TURNS` 是唯一判据，
 *     渲染出的刻度数 = 收集到的轮数（未触发 MAX_TICKS 抽稀时）。
 *
 * 不覆盖滚动联动 / 鱼眼波形 / 浮卡内容（那些是视觉行为，改判据不该碰它们）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import TurnRail from './TurnRail';
import { useChatStore } from '../store/chatStore';

let host: HTMLDivElement;
let root: Root;
let scroller: HTMLDivElement;

/** 一问一答（同 turnId）：collectTurns 按 turnId 配对成 1 轮。 */
function turn(n: number): UnifiedMessage[] {
  return [
    { kind: 'user', id: `u-${n}`, turnId: n, text: `第 ${n} 问`, createdAt: n } as UnifiedMessage,
    { kind: 'text', id: `t-${n}`, turnId: n, text: `第 ${n} 答`, createdAt: n } as UnifiedMessage,
  ];
}

function seed(turns: number): UnifiedMessage[] {
  const messages: UnifiedMessage[] = [];
  for (let i = 1; i <= turns; i++) messages.push(...turn(i));
  return messages;
}

/** 挂载并冲干净 rAF（测量与滚动联动都由 rAF 节流）。 */
async function renderRail(turns: number): Promise<void> {
  useChatStore.setState({ ui: { 's-rail': { messages: seed(turns) } } } as never);
  await act(async () => {
    root.render(<TurnRail sessionId="s-rail" scrollRef={{ current: scroller }} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

/** 刻度数 = 左缘那一簇可点按钮（浮卡此时未挂载）。 */
function tickCount(): number {
  return host.querySelectorAll('button').length;
}

beforeEach(() => {
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);

  scroller = document.createElement('div');
  const content = document.createElement('div');
  scroller.appendChild(content);
  document.body.appendChild(scroller);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  scroller.remove();
});

describe('TurnRail 显示门槛（>= 2 轮）', () => {
  it('1 轮问答不渲染刻度条', async () => {
    await renderRail(1);
    expect(tickCount()).toBe(0);
  });

  it('2 轮问答渲染 2 根刻度（本次下调的下界）', async () => {
    await renderRail(2);
    expect(tickCount()).toBe(2);
  });

  it('3 轮问答渲染 3 根刻度（旧门槛的夹缝，过去不显示）', async () => {
    await renderRail(3);
    expect(tickCount()).toBe(3);
  });

  it('4 轮问答渲染 4 根刻度（旧门槛下的老行为不回退）', async () => {
    await renderRail(4);
    expect(tickCount()).toBe(4);
  });
});
