import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCardFrame } from '../toolCard';
import { DshWorkflowCoordinator, type DshWorkflowHost } from './dshWorkflowRun';
import type { DshSubagentDetail } from './protocol';

function createHarness() {
  const frames: ToolCardFrame[] = [];
  const held: string[] = [];
  const released: string[] = [];
  const bgRegistered: Array<{ id: string; title: string }> = [];
  const bgSettled: Array<{ key: string; onUnderflow: string }> = [];
  const railStarts: Array<{ runId: string; name: string }> = [];
  const railEnds: Array<{ runId: string; status: string }> = [];
  const booked: Array<{ childId: string; detail: DshSubagentDetail; lane: string }> = [];
  const childTotals = new Map<string, number>();
  let bgDurationMs = 0;
  let disposed = false;

  const host: DshWorkflowHost = {
    conn: () => ({ origin: 'http://127.0.0.1:9999', cookie: 'dsh-auth=test' }),
    isDisposed: () => disposed,
    getTurnId: () => 3,
    emitToolUpsert: (frame) => frames.push(frame),
    holdTool: (key) => held.push(key),
    releaseTool: (key) => released.push(key),
    registerBg: (id, opts) => bgRegistered.push({ id, title: opts.title }),
    settleBg: (opts) => bgSettled.push(opts),
    railWorkflowStart: (runId, name) => railStarts.push({ runId, name }),
    railWorkflowEnd: (runId, status) => railEnds.push({ runId, status }),
    bookChildUsage: (childId, detail, lane) => {
      booked.push({ childId, detail, lane });
      if (detail.totalTokens) childTotals.set(childId, detail.totalTokens);
    },
    childTotalTokens: (childId) => childTotals.get(childId) ?? 0,
    addBackgroundDurationMs: (ms) => {
      bgDurationMs += ms;
    },
    controlTimeoutMs: 5_000,
  };

  return {
    coord: new DshWorkflowCoordinator(host),
    frames,
    held,
    released,
    bgRegistered,
    bgSettled,
    railStarts,
    railEnds,
    booked,
    getBgDurationMs: () => bgDurationMs,
    setDisposed: (v: boolean) => {
      disposed = v;
    },
  };
}

function projectionsResponse(uncachedInputTokens: number, outputTokens: number) {
  return new Response(
    JSON.stringify({
      type: 'server-response',
      rpcId: 'r1',
      result: {
        ok: true,
        value: {
          values: {
            tokenUsage: {
              uncachedInputTokens,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens,
            },
            sessionStats: { steps: 2, toolCalls: 1 },
          },
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DshWorkflowCoordinator', () => {
  it('按 meta.name 匹配认领 run-start，并按 phase / Members 分组渲染成员与终态耗时', async () => {
    const rpcUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      rpcUrls.push(url);
      const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const sid = parsed?.payload?.args?.request?.sessionId;
      return sid === 'child-a' ? projectionsResponse(100, 50) : projectionsResponse(200, 100);
    }));

    const h = createHarness();
    h.coord.openWorkflowCard('call-other', JSON.stringify({ meta: { name: 'other' } }));
    h.coord.openWorkflowCard('call-audit', JSON.stringify({ meta: { name: 'audit', description: 'check' } }));

    h.coord.onWorkflowRunStart({ kind: 'workflowRunStart', sessionId: 's1', runId: 'run-1', name: 'audit', time: 1_000 });
    expect(h.held).toEqual(['workflow-run:run-1']);
    expect(h.bgRegistered).toEqual([{ id: 'run-1', title: 'audit' }]);
    expect(h.railStarts).toEqual([{ runId: 'run-1', name: 'audit' }]);

    h.coord.onWorkflowAgentStart({
      kind: 'workflowAgentStart',
      sessionId: 's1',
      runId: 'run-1',
      memberSeq: 1,
      label: 'alpha',
      childId: 'child-a',
    });
    h.coord.onWorkflowAgentStart({
      kind: 'workflowAgentStart',
      sessionId: 's1',
      runId: 'run-1',
      memberSeq: 2,
      label: 'beta',
      phase: 'Verify',
      childId: 'child-b',
    });
    expect([...h.coord.workflowChildIds]).toEqual(['child-a', 'child-b']);

    h.coord.onWorkflowAgentEnd({ kind: 'workflowAgentEnd', sessionId: 's1', runId: 'run-1', memberSeq: 1, outcome: 'completed' });
    await vi.waitFor(() => expect(h.booked.map((b) => b.childId)).toEqual(['child-a']));

    // run-end 跳过已在 agent-end 结算过的 child-a，只补读 child-b 并写入 run 墙钟耗时
    h.coord.onWorkflowRunEnd({ kind: 'workflowRunEnd', sessionId: 's1', runId: 'run-1', stopReason: 'completed', time: 2_500 });
    await vi.waitFor(() => expect(h.booked.map((b) => b.childId)).toEqual(['child-a', 'child-b']));

    expect(rpcUrls).toHaveLength(2);
    expect(h.released).toEqual(['workflow-run:run-1']);
    expect(h.bgSettled).toEqual([{ key: 'run-1', onUnderflow: 'ignore' }]);
    expect(h.railEnds).toEqual([{ runId: 'run-1', status: 'completed' }]);
    expect(h.getBgDurationMs()).toBe(1_500);

    const auditFrames = h.frames.filter((f) => f.toolCallId === 'call-audit');
    const lastWorkflow = auditFrames.at(-1)?.content?.workflow;
    expect(lastWorkflow?.status).toBe('completed');
    expect(lastWorkflow?.phases.map((p) => p.title)).toEqual(['Members', 'Verify']);
    expect(lastWorkflow?.usage?.totalTokens).toBe(450);
    expect(lastWorkflow?.usage?.durationMs).toBe(1_500);

    // 迟到的 tool/result 对已认领 workflow 必须吞掉（返回 true）
    expect(h.coord.handleToolResult('call-audit', false, 'started in background')).toBe(true);
    // 仍未认领的 call-other 收到 tool/result 应清理 pending 并返回 false（放行通用收卡）
    expect(h.coord.handleToolResult('call-other', true, 'META_INVALID')).toBe(false);
  });

  it('无 name 匹配时 FIFO 兜底认领，且迟到错误正文合并到终态错误卡片', () => {
    const h = createHarness();
    h.coord.openWorkflowCard('call-fifo', JSON.stringify({ meta: { name: 'initial' } }));
    h.coord.onWorkflowRunStart({ kind: 'workflowRunStart', sessionId: 's1', runId: 'run-fifo', name: 'renamed-run' });
    h.coord.onWorkflowRunEnd({ kind: 'workflowRunEnd', sessionId: 's1', runId: 'run-fifo', stopReason: 'failed' });

    expect(h.coord.workflowTerminalErrors.has('call-fifo')).toBe(true);
    expect(h.coord.handleToolResult('call-fifo', true, 'detailed crash output')).toBe(true);
    expect(h.coord.workflowTerminalErrors.size).toBe(0);
    expect(h.frames.at(-1)?.content?.workflow?.error).toBe('detailed crash output');
  });

  it('未认领 run-start 仍无条件记在途与清理，clearViewsAndPending / clearGenerationUsage 正确重置状态', () => {
    const h = createHarness();
    h.coord.onWorkflowRunStart({ kind: 'workflowRunStart', sessionId: 's1', runId: 'orphan', name: 'x' });
    h.coord.onWorkflowRunEnd({ kind: 'workflowRunEnd', sessionId: 's1', runId: 'orphan', stopReason: 'cancelled' });
    expect(h.held).toEqual(['workflow-run:orphan']);
    expect(h.released).toEqual(['workflow-run:orphan']);
    expect(h.railEnds).toEqual([{ runId: 'orphan', status: 'canceled' }]);

    h.coord.openWorkflowCard('call-pending', '{}');
    h.coord.onWorkflowRunStart({ kind: 'workflowRunStart', sessionId: 's1', runId: 'r2', name: 'workflow' });
    h.coord.onWorkflowAgentStart({
      kind: 'workflowAgentStart',
      sessionId: 's1',
      runId: 'r2',
      memberSeq: 1,
      label: 'm1',
      childId: 'c-keep',
    });
    h.coord.clearViewsAndPending();
    expect(h.coord.handleToolResult('call-pending', false, '')).toBe(false);
    expect(h.coord.workflowChildIds.has('c-keep')).toBe(true);

    h.coord.clearGenerationUsage();
    expect(h.coord.workflowChildIds.size).toBe(0);
  });
});
