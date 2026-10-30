// @vitest-environment jsdom

/**
 * SessionCard 计划进度环的 P7 锚点：**以最后一条 plan 为准**（空表清空）。
 *
 * 背景：`todos: []` 是引擎的权威清空快照，消息落库后最后一条 plan 是空表。
 * 旧实现倒扫时跳过空 plan，于是卡片会一直显示更早那条已清空清单的进度，
 * 直到下一次非空 plan 才消失。这里从**渲染出口**钉死：空快照落地即无进度环。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PlanEntry, SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (): SessionMeta => ({
  id: 's-plan-1',
  engine: 'opencode',
  title: '计划清空测试',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'idle',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'zen/gpt-5',
  permissionMode: 'default',
  planMode: true,
  pinned: false,
});

function planMsg(turnId: number, entries: PlanEntry[]): UnifiedMessage {
  return { kind: 'plan', id: `plan-${turnId}`, turnId, createdAt: 1500 + turnId, entries };
}

/** 进度环标签（`{done}/{total}`）：PlanBar 的唯一纯数字文本。 */
function progressLabel(container: HTMLElement): string | undefined {
  return Array.from(container.querySelectorAll('span'))
    .map((s) => (s.textContent ?? '').trim())
    .find((t) => /^\d+\/\d+$/.test(t));
}

async function mountCard(messages: UnifiedMessage[]): Promise<HTMLDivElement> {
  const meta = mockMeta();
  useChatStore.setState({
    ui: { [meta.id]: { hydrated: true, messages } as SessionUiState },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<SessionCard meta={meta} column="done" selected={false} hydrate={true} />);
  });
  return container;
}

const TWO: PlanEntry[] = [
  { content: '已完成', status: 'completed' },
  { content: '进行中', status: 'in_progress' },
];

const THREE: PlanEntry[] = [
  { content: '已完成 A', status: 'completed' },
  { content: '已完成 B', status: 'completed' },
  { content: '待办 C', status: 'pending' },
];

describe('SessionCard 计划进度环 · 最后一条 plan 为准', () => {
  beforeEach(() => {
    useChatStore.setState({
      ...initialState,
      settings: initialState.settings ? { ...initialState.settings, language: 'zh' } : null,
      ui: {}, sending: {}, dispatching: {}, goals: {}, lastActivity: {}, queues: {}, cancelling: {},
    });
  });

  afterEach(async () => {
    for (const root of roots) await act(async () => root.unmount());
    roots.length = 0;
    document.body.innerHTML = '';
    useChatStore.setState(initialState, true);
  });

  it('★ [plan(2), plan(empty)] → 无进度环（清空快照不得回落陈旧值）', async () => {
    const container = await mountCard([planMsg(1, TWO), planMsg(2, [])]);
    expect(progressLabel(container)).toBeUndefined();
  });

  it('★ [plan(empty), plan(2)] → 展示最新 2 条清单的完成度', async () => {
    const container = await mountCard([planMsg(1, []), planMsg(2, TWO)]);
    expect(progressLabel(container)).toBe('1/2');
  });

  it('★ [plan(2), plan(empty), plan(3)] → 清空后再起新清单，取最后一条', async () => {
    const container = await mountCard([planMsg(1, TWO), planMsg(2, []), planMsg(3, THREE)]);
    expect(progressLabel(container)).toBe('2/3');
  });

  it('无 plan 消息 → 无进度环', async () => {
    const container = await mountCard([]);
    expect(progressLabel(container)).toBeUndefined();
  });
});
