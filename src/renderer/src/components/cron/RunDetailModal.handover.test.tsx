// @vitest-environment jsdom
/**
 * RunDetailModal 交接台账测试：
 * - item.handover.mode='full' → 「全量交接 N 轮 ≈ X 字符」；
 * - item.handover.mode='keep-prose' → 「正文全留 N 轮 ≈ X 字符（留 k 条 / 裁 d 条）」；
 * - 已下线的 mode='recent'（只在历史 cron-runs.json 里）→ 标注「旧档（已下线）」，绝不冒充；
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

async function mount(items: CronRunItem[]): Promise<HTMLElement> {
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
  // 走 window scope root / body portal；查询用 document.body。
  return document.body;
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
  it('全量交接 → 「全量交接 N 轮 ≈ X 字符」（字符数走共享紧凑格式）', async () => {
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 42, droppedTurns: 0, estTokens: 320_000 } },
    ]);
    expect(container.textContent).toContain('全量交接 42 轮 ≈ 320k 字符');
    expect(container.textContent).not.toContain('省略');
  });

  it('★ 已下线旧档（历史台账里的 mode=recent）→ 标注为「旧档」，不得冒充 keep-prose', async () => {
    // `{mode:'recent'}` 已于 2026-09-27 删除，但**旧 cron-runs.json 里仍有** —— 它落在
    // else 分支上，必须被如实标注为已下线的旧档（否则会被读成 keep-prose，而两者的
    // 取舍完全不同：一个整轮丢正文、一个只裁工具输出原文）。
    // 类型上 'recent' 已不在值域内，故此处 cast —— 模拟的是**从磁盘读回的旧数据**。
    const container = await mount([
      {
        sessionId: 's1',
        status: 'done',
        handover: { mode: 'recent', turns: 6, droppedTurns: 36, estTokens: 48_000 } as never,
      },
    ]);
    expect(container.textContent).toContain('旧档（已下线）：仅带最近 6 轮（省略 36 轮）');
    expect(container.textContent).not.toContain('正文全留'); // 绝不冒充 keep-prose
  });

  it('★ keep-prose 交接 → 按该档口径报，绝不冒充「全量」或「最近 N 轮」', async () => {
    // 三目链只覆盖两档时，mode='keep-prose' 会被静默报成 recent（桌面）—— 种子明明
    // 一轮正文都没丢，台账却说「仅带最近 31 轮（省略 0 轮）」，账目与产物直接矛盾。
    const container = await mount([
      { sessionId: 's1', status: 'done', handover: { mode: 'keep-prose', turns: 31, droppedTurns: 0, estTokens: 719_000 } },
    ]);
    expect(container.textContent).toContain('正文全留 31 轮 ≈ 719k 字符');
    expect(container.textContent).not.toContain('全量交接');
    expect(container.textContent).not.toContain('仅带最近');
  });

  it('★ keep-prose 的「留几条 / 裁几条」真账必须落在台账上（cron 无人值守的唯一披露面）', async () => {
    // 该档 droppedTurns 正常为 0，**光看轮数会读成「零损失」** —— 回执的
    // keptToolOutputs/droppedToolOutputs 是这层损失的唯一对外通道，断了就无人知晓。
    const container = await mount([
      {
        sessionId: 's1',
        status: 'done',
        handover: { mode: 'keep-prose', turns: 31, droppedTurns: 0, estTokens: 719_000, keptToolOutputs: 24, droppedToolOutputs: 7 },
      },
    ]);
    expect(container.textContent).toContain('工具输出保留 24 条、裁掉 7 条');
    expect(container.textContent).not.toContain('undefined');
    expect(container.textContent).not.toContain('NaN');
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
    expect(container.textContent).toContain('全量交接 3 轮 ≈ 1.5k 字符');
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
      { sessionId: 's1', status: 'done', handover: { mode: 'full', turns: 6, droppedTurns: 3, native: true } },
    ]);
    expect(container.textContent).toContain('原生交接 6 轮（0 次工具调用、0 张图片，0 张未内联）');
    expect(container.textContent).not.toContain('undefined');
    expect(container.textContent).not.toContain('NaN');
  });
});
