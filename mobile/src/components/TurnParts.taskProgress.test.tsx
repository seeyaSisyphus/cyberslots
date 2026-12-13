/**
 * @vitest-environment jsdom
 *
 * 手机端 TaskCard / WorkflowCard 子代理执行过程实时推进回归：
 *  1) 内联展开的 TaskCard：msg 停留 26 steps 时，经 WS `session.taskProgress` 依次推入第 27、28 步，
 *     ActivityWindow 步数立即由 `26 steps` → `27 steps` → `28 steps`（不再冻结数秒再一次跳到 30 steps）；
 *  2) TaskCard `⤢` 放大抽屉（SubagentTranscriptSheet）：开启时 `session.workflowTranscript` 在接到
 *     `session.taskProgress` 推送后于冷却期外立即唤醒拉取，不必苦等 3s / 10s 慢轮询定时器；
 *  3) WorkflowCard「查看执行过程」抽屉：在 agent `toolCalls` 经 WS 推送更新时同样立即唤醒抽屉转录拉取。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpcMock = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  entries: [
    { seq: 1, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c1', ts: 1 },
  ] as Array<{ seq: number; kind: 'tool_call' | 'text'; text: string; toolName?: string; toolCallId?: string; ts: number }>,
  nextByte: 100 as number | undefined,
  source: undefined as 'file' | 'rpc-fallback' | 'live-only' | undefined,
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'session.workflowTranscript') {
        rpcMock.calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
        return Promise.resolve({
          entries: [...rpcMock.entries],
          ...(rpcMock.nextByte !== undefined ? { nextByte: rpcMock.nextByte } : {}),
          ...(rpcMock.source !== undefined ? { source: rpcMock.source } : {}),
        });
      }
      return Promise.resolve({});
    },
  }),
);

import { ToolStandalone } from './TurnParts';
import { SessionIdContext } from './sessionScope';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, RemoteTranscriptEntry } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

function makeSteps(count: number, startSeq = 1): RemoteTranscriptEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const seq = startSeq + idx;
    return {
      seq,
      kind: 'tool_call',
      text: `Step_${seq}`,
      toolName: 'Read',
      toolCallId: `tc-${seq}`,
      ok: true,
      ts: seq * 100,
    };
  });
}

function makeTaskMessage(steps: number): ToolCallMsg {
  return {
    kind: 'tool_call',
    id: 'msg-task-1',
    turnId: 1,
    toolName: 'Agent',
    toolKind: 'task',
    title: 'Investigate bug',
    status: 'in_progress',
    createdAt: 1,
    task: {
      progress: {
        line: `Step ${steps}`,
        transcript: makeSteps(steps),
      },
      subagent: {
        transcriptIds: ['sub-1'],
        runEpoch: 1,
      },
    },
  };
}

let host: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en' });
  useRemoteStore.setState({
    taskProgressByKey: {},
    messageBodies: {},
    sessions: [],
  });
  rpcMock.calls = [];
  rpcMock.entries = [{ seq: 1, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c1', ts: 1 }];
  rpcMock.nextByte = 100;
  rpcMock.source = undefined;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});

describe('TurnParts 实时子代理执行过程推进', () => {
  it('内联展开 TaskCard 在 session.taskProgress 推来时逐步刷新 26 -> 27 -> 28 steps（无需等整窗 refetch）', async () => {
    const msg = makeTaskMessage(26);
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={msg} />
        </SessionIdContext.Provider>,
      );
    });

    // 点卡面展开内联执行过程
    const toggleBtn = host.querySelector('button');
    await act(async () => {
      toggleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('26 steps');

    // 推送第 27 步（msg prop 仍停在 26 steps，模拟 2.5s refetch 尚未来临）
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-task-1',
        status: 'in_progress',
        runEpoch: 1,
        line: 'Step 27',
        transcript: makeSteps(1, 27),
      });
    });
    expect(host.textContent).toContain('27 steps');

    // 再推送第 28 步，立刻推进到 28 steps
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-task-1',
        status: 'in_progress',
        runEpoch: 1,
        line: 'Step 28',
        transcript: makeSteps(1, 28),
      });
    });
    expect(host.textContent).toContain('28 steps');
  });

  it('TaskCard 放大抽屉在 session.taskProgress 到达后立即唤醒 session.workflowTranscript（不等 3s/10s）', async () => {
    vi.useFakeTimers();
    const msg = makeTaskMessage(26);
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={msg} />
        </SessionIdContext.Provider>,
      );
    });

    // 点击 ⤢ 打开 SubagentTranscriptSheet
    const zoomBtn = host.querySelector('button[aria-label]') as HTMLButtonElement | null;
    expect(zoomBtn).not.toBeNull();
    await act(async () => {
      zoomBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(rpcMock.calls).toHaveLength(1);

    // 只过 450ms（远短于 3000ms 默认轮询周期），推送第 27 步并更新后端磁盘响应
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(rpcMock.calls).toHaveLength(1);

    rpcMock.entries = [
      { seq: 1, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c1', ts: 1 },
      { seq: 2, kind: 'tool_call', text: 'DISK_STEP_27', toolName: 'Grep', toolCallId: 'c2', ts: 2 },
    ];
    rpcMock.nextByte = 220;

    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-task-1',
        status: 'in_progress',
        runEpoch: 1,
        transcript: makeSteps(1, 27),
      });
    });
    await flush();

    // 必须立刻被唤醒（第 2 次拉取），不必等完 3000ms
    expect(rpcMock.calls).toHaveLength(2);
    expect(document.body.textContent).toContain('DISK_STEP_27');
  });

  it('WorkflowCard 执行过程抽屉在 agent toolCalls 推送推进时立即唤醒拉取', async () => {
    vi.useFakeTimers();
    const wfMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'msg-wf-1',
      turnId: 1,
      title: 'deep-research',
      toolKind: 'workflow',
      toolName: 'Workflow',
      status: 'in_progress',
      createdAt: 1,
      workflow: {
        name: 'deep-research',
        status: 'in_progress',
        phases: [
          {
            title: 'Phase 1',
            agents: [{ id: 'a1', label: 'Agent One', state: 'running', toolCalls: 26 }],
          },
        ],
        agentsTotal: 1,
        agentsDone: 0,
      },
    };

    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={wfMsg} />
        </SessionIdContext.Provider>,
      );
    });

    // 点开 ghost-view（「查看执行过程」）按钮打开抽屉
    const viewBtns = Array.from(host.querySelectorAll('button'));
    const viewBtn = viewBtns.find((b) => /view|执行过程|transcript/i.test(b.textContent ?? '') || b.getAttribute('aria-label')?.includes('Agent One'));
    // 若中文/英文按钮在 GhostRow 上，通过包含 'Agent One' 后面的按钮查找
    const targetBtn =
      viewBtn ??
      viewBtns.find((b) => /process|trace|transcript|view|查看/i.test(b.getAttribute('aria-label') ?? b.title ?? b.textContent ?? ''));
    expect(targetBtn).toBeDefined();

    await act(async () => {
      targetBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(rpcMock.calls).toHaveLength(1);

    // 450ms 后由 session.taskProgress 推来新 toolCalls=27（尚未到 3s 定时器）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(rpcMock.calls).toHaveLength(1);

    rpcMock.entries = [
      { seq: 1, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c1', ts: 1 },
      { seq: 2, kind: 'tool_call', text: 'WF_STEP_27', toolName: 'Grep', toolCallId: 'c2', ts: 2 },
    ];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-wf-1',
        status: 'in_progress',
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Phase 1',
              agents: [{ id: 'a1', label: 'Agent One', state: 'running', toolCalls: 27 }],
            },
          ],
          agentsTotal: 1,
          agentsDone: 0,
        },
      });
    });
    await flush();

    expect(rpcMock.calls).toHaveLength(2);
    expect(document.body.textContent).toContain('WF_STEP_27');
  });

  it('TaskCard 放大抽屉收到 source=live-only 时不弹降级提示、停表且不再被 taskProgress 唤醒重打 RPC', async () => {
    vi.useFakeTimers();
    rpcMock.entries = [];
    rpcMock.nextByte = undefined;
    rpcMock.source = 'live-only';
    const msg = makeTaskMessage(26);
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={msg} />
        </SessionIdContext.Provider>,
      );
    });

    const zoomBtn = host.querySelector('button[aria-label]') as HTMLButtonElement | null;
    expect(zoomBtn).not.toBeNull();
    await act(async () => {
      zoomBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(rpcMock.calls).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Full history is unavailable');
    expect(document.body.textContent).toContain('26 steps');

    // 超过退避周期也不续排定时轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await flush();
    expect(rpcMock.calls).toHaveLength(1);

    // 实时推送推进到 27 步：抽屉内活流继续更新，但不再唤醒 session.workflowTranscript
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-task-1',
        status: 'in_progress',
        runEpoch: 1,
        transcript: makeSteps(1, 27),
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await flush();
    expect(rpcMock.calls, 'live-only 首探后不得再被 taskProgress 唤醒打 RPC').toHaveLength(1);
    expect(document.body.textContent).toContain('27 steps');
    expect(document.body.textContent).not.toContain('Full history is unavailable');
  });

  it('终态 taskProgress 在 msg 未刷新时立即亮绿 Done + 权威模型 + sub.name + 底行 stats', async () => {
    const staleMsg: ToolCallMsg = {
      kind: 'tool_call',
      id: 'msg-task-race',
      turnId: 1,
      toolName: 'Agent',
      toolKind: 'task',
      title: '【只读调研任务】',
      status: 'in_progress',
      createdAt: 1,
      task: {
        subagent: {
          name: 'OS & System Integration Auditor',
          model: 'deepseek-flash',
          modelSource: 'inherited',
          transcriptIds: ['sub-1'],
        },
        progress: { line: 'Reading files' },
      },
    };
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="s1">
          <ToolStandalone msg={staleMsg} />
        </SessionIdContext.Provider>,
      );
    });
    expect(host.querySelector('.engine-orbit-ring')).toBeTruthy();
    expect(host.textContent).toContain('≈ deepseek-flash');
    expect(host.querySelector('[data-subagent-footer="settled"]')).toBeNull();

    // 仅由 WS 推来终态 taskProgress（msg prop 仍停在 in_progress，模拟 1.5s invalidate 尚未回包）
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.taskProgress', {
        sessionId: 's1',
        messageId: 'msg-task-race',
        status: 'completed',
        durationMs: 438_000,
        line: '',
        subagent: {
          name: 'OS & System Integration Auditor',
          model: 'deepseek-flash',
          modelSource: 'engine',
          stats: { totalTokens: 13_420_000, totalDurationMs: 438_000, totalToolUseCount: 80 },
        },
      });
    });

    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    const doneCircle = host.querySelector('span[aria-hidden].rounded-full');
    expect(doneCircle?.classList.contains('bg-bg-hover')).toBe(true);
    expect(doneCircle?.classList.contains('text-ink')).toBe(true);
    expect(doneCircle?.classList.contains('subagent-done-avatar')).toBe(false);
    expect(host.querySelector('[data-badge="subagent-terminal"]')?.textContent).toContain('Done');
    expect(host.querySelector('[data-badge="subagent-name"]')?.textContent).toBe('OS & System Integration Auditor');
    expect(host.textContent).not.toContain('≈ deepseek-flash');
    expect(host.textContent).toContain('deepseek-flash');
    const footer = host.querySelector('[data-subagent-footer="settled"]');
    expect(footer).toBeTruthy();
    expect(footer!.textContent).toContain('⚡ 13.42M tok');
    expect(footer!.textContent).toContain('⏱️ 7m 18s');
    expect(footer!.textContent).toContain('🔧 80 tools');
  });
});
