/**
 * @vitest-environment jsdom
 *
 * mobile remoteStore `session.taskProgress` 叠加层与单调合并回归：
 *  1) 增量合并按 seq 递增拼接（26 -> 27 -> 30），并能就地升级同 seq 状态（streaming -> settled）；
 *  2) 并发 getMessagesTail 返回更晚终态消息时，迟到或旧流式 overlay 绝不回退已完成步骤；
 *  3) runEpoch 递增与 transcriptReset 正确清空旧代叠加；
 *  4) `session.invalidate { reason: 'undo' }` 只清除对应会话叠加；超过上限时优先淘汰终态最旧条目。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from './remoteStore';
import {
  applyTaskProgressEvent,
  applyToolActivityEvent,
  clearToolActivityLocalAt,
  getToolActivityLocalAt,
  reconcileToolActivitiesSnapshot,
  resolveEffectiveTaskState,
  resolveEffectiveWorkflowState,
  taskProgressKey,
} from './taskProgressOverlay';
import type { RemoteTaskCardView, RemoteWorkflowRunView } from '../rpc/protocol';

const handle = (method: string, params: Record<string, unknown>): void =>
  useRemoteStore.getState().handleEvent(method, params);

describe('remoteStore taskProgress 叠加层', () => {
  beforeEach(() => {
    clearToolActivityLocalAt();
    useRemoteStore.setState({
      sessions: [],
      taskProgressByKey: {},
      messagesInvalidated: {},
      toolActivity: {},
    });
  });

  it('增量合并按 seq 拼接，不整包丢弃也不让旧 streaming 覆盖已完成条目', () => {
    const step26Streaming = {
      seq: 26,
      kind: 'tool_call' as const,
      text: 'Grep',
      toolName: 'Grep',
      toolCallId: 'c26',
      streaming: true,
      ts: 26,
    };
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'in_progress',
      line: 'Running grep',
      transcript: [step26Streaming],
    });
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'in_progress',
      transcript: [
        { ...step26Streaming, streaming: undefined, ok: true, output: 'match-found' },
        { seq: 27, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c27', ts: 27 },
      ],
    });

    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm1')];
    expect(overlay?.transcript?.map((e) => e.seq)).toEqual([26, 27]);
    expect(overlay?.transcript?.[0]?.streaming).toBeUndefined();
    expect(overlay?.transcript?.[0]?.output).toBe('match-found');

    // 当 getMessagesTail 基线已有更晚的 settled 第 27 条，而旧 overlay 第 27 条仍为 streaming，绝不回退
    const baseTask: RemoteTaskCardView = {
      progress: {
        line: 'Step 28',
        transcript: [
          { seq: 25, kind: 'tool_call', text: 'List', toolCallId: 'c25', ok: true, ts: 25 },
          { seq: 26, kind: 'tool_call', text: 'Grep', toolCallId: 'c26', ok: true, output: 'match-found', ts: 26 },
          { seq: 27, kind: 'tool_call', text: 'Read', toolCallId: 'c27', ok: true, output: 'file-contents', ts: 27 },
        ],
      },
    };
    const eff = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: baseTask,
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'in_progress',
        updatedAt: 1,
        transcript: [
          { seq: 27, kind: 'tool_call', text: 'Read', toolCallId: 'c27', streaming: true, ts: 27 },
          { seq: 28, kind: 'tool_call', text: 'Edit', toolCallId: 'c28', streaming: true, ts: 28 },
        ],
      },
    });
    expect(eff.transcript.map((e) => e.seq)).toEqual([25, 26, 27, 28]);
    // 第 27 条保持 base 的已完成态，不会被旧 streaming overlay 退回
    expect(eff.transcript[2]?.streaming).toBeUndefined();
    expect(eff.transcript[2]?.output).toBe('file-contents');
  });

  it('runEpoch 升级忽略陈旧 overlay，保留 transcriptDeferred 触发按需取回信号', () => {
    const deferredTask: RemoteTaskCardView = {
      transcriptDeferred: true,
      subagent: { runEpoch: 2, transcriptIds: ['sub-1'] },
    };
    const eff = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: deferredTask,
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'in_progress',
        runEpoch: 1,
        updatedAt: 1,
        transcript: [{ seq: 1, kind: 'tool_call', text: 'Old run', ts: 1 }],
      },
    });
    expect(eff.status).toBe('completed');
    expect(eff.transcript).toEqual([]);
    expect(eff.rawTranscriptLen).toBe(0);

    // 同代 deferred 卡尚未加载 body 时，rawTranscriptLen 必须仍为 0（不拦 ensureBody）
    const sameEpochDeferred = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: { transcriptDeferred: true, subagent: { runEpoch: 2, transcriptIds: ['sub-1'] } },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'completed',
        runEpoch: 2,
        updatedAt: 2,
        transcript: [{ seq: 27, kind: 'tool_call', text: 'Late delta', ts: 27 }],
      },
    });
    expect(sameEpochDeferred.rawTranscriptLen).toBe(0);
  });

  it('undo invalidate 只清当前会话 overlay，LRU 上限优先淘汰终态旧条目', () => {
    handle('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'in_progress', line: 'A' });
    handle('session.taskProgress', { sessionId: 's2', messageId: 'm2', status: 'in_progress', line: 'B' });

    handle('session.invalidate', { sessionId: 's1', reason: 'undo' });
    expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm1')]).toBeUndefined();
    expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey('s2', 'm2')]).toBeDefined();

    // 超过 120 条上限时，活跃条目留存、最旧终态条目被淘汰
    let map = {};
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'active-old', status: 'in_progress', line: 'live' }, 1);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'settled-oldest', status: 'completed', line: 'done' }, 2);
    for (let i = 0; i < 119; i++) {
      map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: `m-${i}`, status: 'completed' }, 10 + i);
    }
    expect(Object.keys(map)).toHaveLength(120);
    expect((map as Record<string, unknown>)[taskProgressKey('s1', 'active-old')]).toBeDefined();
    expect((map as Record<string, unknown>)[taskProgressKey('s1', 'settled-oldest')]).toBeUndefined();
  });

  it('resolveEffectiveWorkflowState 单调推进，终态不被活跃旧快照回退', () => {
    const baseWf: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'in_progress',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 26 }] }],
      agentsTotal: 1,
      agentsDone: 0,
    };
    const newerWf: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'in_progress',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 29 }] }],
      agentsTotal: 1,
      agentsDone: 0,
    };
    const eff1 = resolveEffectiveWorkflowState({
      msgStatus: 'in_progress',
      workflow: baseWf,
      overlay: { sessionId: 's1', messageId: 'wf1', status: 'in_progress', workflow: newerWf, updatedAt: 5 },
    });
    expect(eff1.workflow?.phases[0]?.agents[0]?.toolCalls).toBe(29);

    // 基线已终态时，活跃态旧 overlay 不得把卡回退为运行态
    const settledBase: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'completed',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'done', toolCalls: 30 }] }],
      agentsTotal: 1,
      agentsDone: 1,
    };
    const eff2 = resolveEffectiveWorkflowState({
      msgStatus: 'completed',
      workflow: settledBase,
      overlay: { sessionId: 's1', messageId: 'wf1', status: 'in_progress', workflow: baseWf, updatedAt: 6 },
    });
    expect(eff2.active).toBe(false);
    expect(eff2.workflow?.phases[0]?.agents[0]?.toolCalls).toBe(30);
  });

  it('原卡多波次续跑：overlay wave 领先于消息快照时保持 in_progress、保留 Wave 1 转录并屏蔽旧结果', () => {
    useRemoteStore.setState({ taskProgressByKey: {} });
    const handle = useRemoteStore.getState().handleEvent;

    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'completed',
      line: 'wave1 done',
      transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 完整报告', ts: 1 }],
    });
    // Wave 2 启动：msg 尚未刷新仍为 completed + wave 1
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'in_progress',
      wave: 2,
      transcript: [{ seq: 2, kind: 'user', text: 'Wave 2 继续核验', ts: 2 }],
    });
    // 迟到的 Wave 1 乱序推送不得把 wave=2 覆写或清空
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'completed',
      wave: 1,
      line: 'stale wave 1',
    });

    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-wave')];
    expect(overlay?.wave).toBe(2);
    expect(overlay?.status).toBe('in_progress');
    expect(overlay?.transcript?.map((e) => e.seq)).toEqual([1, 2]);

    const eff = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: {
        subagent: { transcriptIds: ['c1'] },
        progress: {
          line: 'stale wave 1 line on taskView',
          activity: { idleMs: 1200 },
          transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 完整报告', ts: 1 }],
        },
      },
      bodyProgress: undefined,
      overlay,
    });
    expect(eff.active).toBe(true);
    expect(eff.status).toBe('in_progress');
    expect(eff.wave).toBe(2);
    expect(eff.overlayAhead).toBe(true);
    expect(eff.progressLine).toBeUndefined();
    expect(eff.activity).toBeUndefined();
    expect(eff.transcript.map((e) => e.kind)).toEqual(['text', 'user']);

    // 乱序迟到的旧 runEpoch 不得清空新 runEpoch 的转录与波次状态
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-epoch',
      status: 'in_progress',
      runEpoch: 2,
      wave: 2,
      transcript: [{ seq: 10, kind: 'text', text: 'Epoch 2 Live', ts: 10 }],
    });
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-epoch',
      status: 'completed',
      runEpoch: 1,
      wave: 1,
      transcript: [{ seq: 1, kind: 'text', text: 'Stale Epoch 1', ts: 1 }],
    });
    const epochOverlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-epoch')];
    expect(epochOverlay?.runEpoch).toBe(2);
    expect(epochOverlay?.wave).toBe(2);
    expect(epochOverlay?.status).toBe('in_progress');
    expect(epochOverlay?.transcript?.map((e) => e.text)).toEqual(['Epoch 2 Live']);
  });

  it('同 seq 合并保护结构化编辑字段：旧 overlay 不抹除 base 的 diff/locations，新 overlay 可补齐 diff', () => {
    const staleOverlayDropped = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          transcript: [
            {
              seq: 10,
              kind: 'tool_call',
              toolCallId: 'e1',
              toolName: 'edit_file',
              toolKind: 'edit',
              text: 'Edit src/a.ts',
              locations: ['src/a.ts'],
              diff: { path: 'src/a.ts', oldText: 'old\n', newText: 'new\n' },
              additions: 1,
              deletions: 1,
              ts: 10,
            },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-edit',
        status: 'in_progress',
        updatedAt: 1,
        transcript: [
          {
            seq: 10,
            kind: 'tool_call',
            toolCallId: 'e1',
            toolName: 'edit_file',
            toolKind: 'edit',
            text: 'Edit src/a.ts (same-length extra)',
            ts: 10,
          },
        ],
      },
    });
    expect(staleOverlayDropped.transcript[0]?.diff).toEqual({
      path: 'src/a.ts',
      oldText: 'old\n',
      newText: 'new\n',
    });
    expect(staleOverlayDropped.transcript[0]?.locations).toEqual(['src/a.ts']);

    const newerOverlayUpgraded = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          transcript: [
            {
              seq: 10,
              kind: 'tool_call',
              toolCallId: 'e1',
              toolName: 'edit_file',
              toolKind: 'edit',
              text: 'Edit src/a.ts',
              ts: 10,
            },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-edit',
        status: 'in_progress',
        updatedAt: 2,
        transcript: [
          {
            seq: 10,
            kind: 'tool_call',
            toolCallId: 'e1',
            toolName: 'edit_file',
            toolKind: 'edit',
            text: 'Edit src/a.ts',
            locations: ['src/a.ts'],
            diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
            additions: 1,
            deletions: 1,
            ts: 10,
          },
        ],
      },
    });
    expect(newerOverlayUpgraded.transcript[0]?.diff).toEqual({
      path: 'src/a.ts',
      oldText: 'a',
      newText: 'b',
    });
  });

  it('终态 taskProgress 在 refetch 到达前立即补齐 durationMs / stats / 权威模型与 name，且旧 overlay 不降级已终态消息', () => {
    useRemoteStore.setState({ taskProgressByKey: {} });
    const handle = useRemoteStore.getState().handleEvent;

    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-term',
      status: 'completed',
      durationMs: 438_000,
      bgFallbackSettled: false,
      subagent: {
        name: 'OS Auditor',
        model: 'deepseek-flash',
        modelSource: 'engine',
        stats: { totalTokens: 13_420_000, totalDurationMs: 438_000, totalToolUseCount: 80 },
      },
    });
    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-term')];

    // 消息快照仍滞留在 in_progress + inherited 模型时，overlay 终态与 stats 必须立即生效
    const effDuringWindow = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      msgDurationMs: undefined,
      msgBgFallbackSettled: true,
      taskView: {
        bgFallbackSettled: true,
        subagent: { name: 'OS Auditor', model: 'deepseek-flash', modelSource: 'inherited', ids: ['sub-1'] },
      },
      bodyProgress: undefined,
      overlay,
    });
    expect(effDuringWindow.status).toBe('completed');
    expect(effDuringWindow.active).toBe(false);
    expect(effDuringWindow.bgFallbackSettled).toBe(false);
    expect(effDuringWindow.durationMs).toBe(438_000);
    expect(effDuringWindow.subagent?.modelSource).toBe('engine');
    expect(effDuringWindow.subagent?.stats).toEqual({
      totalTokens: 13_420_000,
      totalDurationMs: 438_000,
      totalToolUseCount: 80,
    });

    // 若消息已由 refetch 推进到 completed + engine 模型，旧的 in_progress overlay 绝不回退或降级它
    const effMsgAhead = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 12_000,
      taskView: {
        subagent: {
          name: 'OS Auditor',
          model: 'deepseek-flash',
          modelSource: 'engine',
          stats: { totalTokens: 500 },
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-term',
        status: 'in_progress',
        subagent: { model: 'deepseek-flash', modelSource: 'inherited' },
        updatedAt: 1,
      },
    });
    expect(effMsgAhead.status).toBe('completed');
    expect(effMsgAhead.durationMs).toBe(12_000);
    expect(effMsgAhead.subagent?.modelSource).toBe('engine');
    expect(effMsgAhead.subagent?.stats).toEqual({ totalTokens: 500 });

    // wave 2 领先：先清空 wave 1 的旧 stats/durationMs，并在 wave 2 终态时采纳 wave 2 新值
    const wave2Running = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 9_000,
      taskView: {
        subagent: { name: 'OS Auditor', model: 'm1', stats: { totalTokens: 100 } },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-wave2',
        status: 'in_progress',
        wave: 2,
        updatedAt: 2,
      },
    });
    expect(wave2Running.durationMs).toBeUndefined();
    expect(wave2Running.subagent?.stats).toBeUndefined();

    const wave2Done = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 9_000,
      taskView: {
        subagent: { name: 'OS Auditor', model: 'm1', stats: { totalTokens: 100 } },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-wave2',
        status: 'completed',
        wave: 2,
        durationMs: 15_000,
        subagent: { stats: { totalTokens: 350 } },
        updatedAt: 3,
      },
    });
    expect(wave2Done.durationMs).toBe(15_000);
    expect(wave2Done.subagent?.stats).toEqual({ totalTokens: 350 });
  });

  it('reconcileToolActivitiesSnapshot 保留已收口的 acting=false 驻留记录，仅清理悬挂的 acting=true', () => {
    let map = applyToolActivityEvent({}, { sessionId: 's1', kind: 'computer', acting: true, running: 1, summary: '截取主屏', at: 10 }, 1000);
    map = applyToolActivityEvent(map, { sessionId: 's1', kind: 'computer', acting: false, running: 0, at: 12 }, 1050);
    expect(getToolActivityLocalAt('s1')).toBe(1050);

    // 30s 驻留期内 screencast.activity 返回空列表：已收口的 computer 必须保留，摘要与 localAt 不丢
    const afterReconcile = reconcileToolActivitiesSnapshot(map, 's1', []);
    expect(afterReconcile).toBe(map);
    expect(afterReconcile.s1?.computer).toMatchObject({ acting: false, running: 0, summary: '截取主屏' });
    expect(getToolActivityLocalAt('s1')).toBe(1050);

    // 若同时存在悬挂的 acting=true（断线漏掉结束边沿）：只清悬挂的 browser，仍保住已收口的 computer
    const mixed = applyToolActivityEvent(afterReconcile, { sessionId: 's1', kind: 'browser', acting: true, running: 1, at: 20 }, 2000);
    const cleaned = reconcileToolActivitiesSnapshot(mixed, 's1', []);
    expect(cleaned.s1?.browser).toBeUndefined();
    expect(cleaned.s1?.computer).toMatchObject({ acting: false, summary: '截取主屏' });

    // 仅剩悬挂的 acting=true 且快照为空时整条清理并清 localAt
    const onlyStale = applyToolActivityEvent({}, { sessionId: 's2', kind: 'computer', acting: true, running: 1, at: 30 }, 3000);
    const wiped = reconcileToolActivitiesSnapshot(onlyStale, 's2', []);
    expect(wiped.s2).toBeUndefined();
    expect(getToolActivityLocalAt('s2')).toBeUndefined();
  });

  it('acting=true 新轮次未带 summary 时清除上一轮 XAgent 驻留的陈旧摘要（M1 回归，经由 useRemoteStore.handleEvent 真链路）', () => {
    // 1. XAgent 子会话执行工具
    handle('session.toolActivity', {
      sessionId: 'p1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '[Pi · Publisher] 点击 发布',
      at: 10,
    });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('[Pi · Publisher] 点击 发布');

    // 2. 子会话结束（收口事件省略 summary，手机端保留上轮摘要供 30s 驻留展示）
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: false, running: 0, at: 20 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.acting).toBe(false);
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('[Pi · Publisher] 点击 发布');

    // 3. 紧接着宿主机/触控接管开始新一轮无摘要 acting=true（如 remoteInput）：绝不能继承旧 [Pi · Publisher] 摘要
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: true, running: 1, at: 30 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.acting).toBe(true);
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBeUndefined();

    // 4. 新轮次补发实时摘要后再收口，仍正确驻留当轮摘要
    handle('session.toolActivity', {
      sessionId: 'p1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '点击 确定',
      at: 40,
    });
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: false, running: 0, at: 50 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('点击 确定');
  });
});
