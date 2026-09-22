// @vitest-environment jsdom
/**
 * RunDetailModal 交接台账测试：
 * - item.handover.mode='full' → 「全量交接 N 轮 ≈ X tokens」；
 * - item.handover.mode='recent' → 「仅带最近 N 轮（省略 M 轮）」；
 * - 无 handover（未换引擎的 item）→ 台账整行不渲染（不能凭空冒出「全量交接 0 轮」）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CronRun, CronRunItem, CronTask } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { RunDetailModal } from './RunDetailModal';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function task(): CronTask {
  return {
    id: 't1',
    name: '交接任务',
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionIds: ['s1', 's2'],
    switchEngine: 'kimi',
  };
}

function run(items: CronRunItem[]): CronRun {
  return { id: 'r1', taskId: 't1', firedAt: 1_700_000_000_000, trigger: 'schedule', status: 'done', items };
}

async function mount(items: CronRunItem[]): Promise<HTMLDivElement> {
  useChatStore.setState({
    cronRuns: [run(items)],
    sessions: [
      { id: 's1', title: '会话一', engine: 'codex' },
      { id: 's2', title: '会话二', engine: 'codex' },
    ] as never,
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<RunDetailModal open task={task()} onClose={() => undefined} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

beforeEach(() => {
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {},
    { get: () => async () => [] },
  );
  useChatStore.setState({ cronRuns: [], sessions: [] });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const el of containers.splice(0)) el.remove();
});

describe('RunDetailModal 交接台账', () => {
  it('全量交接 → 「全量交接 N 轮 ≈ X tokens」（token 走共享紧凑格式）', async () => {
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 42, droppedTurns: 0, estTokens: 320_000 } },
    ]);
    expect(container.textContent).toContain('全量交接 42 轮 ≈ 320k tokens');
    expect(container.textContent).not.toContain('省略');
  });

  it('recent 交接 → 「仅带最近 N 轮（省略 M 轮）」', async () => {
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'recent', turns: 6, droppedTurns: 36, estTokens: 48_000 } },
    ]);
    expect(container.textContent).toContain('仅带最近 6 轮（省略 36 轮）');
  });

  it('无 handover 的 item → 台账整行不渲染', async () => {
    const container = await mount([{ sessionId: 's1', status: 'done' }]);
    expect(container.textContent).not.toContain('全量交接');
    expect(container.textContent).not.toContain('仅带最近');
  });

  it('同一 run 内多目标各自成行：有值才渲染、互不串台', async () => {
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 3, droppedTurns: 0, estTokens: 1500 } },
      { sessionId: 's2', status: 'done' },
    ]);
    expect(container.textContent).toContain('全量交接 3 轮 ≈ 1.5k tokens');
  });

  it('★ 原生档（native）→ 披露件数、不报 token', async () => {
    const container = await mount([
      {
        sessionId: 's1',
        status: 'done',
        handover: { mode: 'full', turns: 12, droppedTurns: 0, truncated: false, native: true, toolCalls: 42, images: 3, imagesSkipped: 1 },
      },
    ]);
    expect(container.textContent).toContain('原生交接 12 轮（42 次工具调用、3 张图片，1 张未内联）');
    // 原生档的 seedChars 含 base64 图片，一个字都不许换算成 token 露出去
    expect(container.textContent).not.toContain('tokens');
    expect(container.textContent).not.toContain('undefined');
    expect(container.textContent).not.toContain('NaN');
  });

  it('原生档件数缺省 → 按 0 渲染，不出现 undefined/NaN', async () => {
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'recent', turns: 6, droppedTurns: 3, native: true } },
    ]);
    expect(container.textContent).toContain('原生交接 6 轮（0 次工具调用、0 张图片，0 张未内联）');
    expect(container.textContent).not.toContain('undefined');
    expect(container.textContent).not.toContain('NaN');
  });
});
