import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import { buildStream, foldFinishedTurns } from '@shared/turnFold';
import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { AntigravityRecovery, type AntigravityRecoveryHost } from './antigravityRecovery';
import { SessionUsageRuntimeCoordinator } from '../session/sessionUsageRuntimeCoordinator';
import { createInvariantLedger, type TurnInvariantViolation } from '../turnInvariantLedger';
import { antigravityAdapterSeam, makeUsageRuntimeHostStub } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { FAKE_AGENT_SESSION_ID, createAntigravityHarness, fakeAgentSource, waitFor } from './fixtures/fakeAgent';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);

describe('AntigravityAdapter · 子代理完成接续', () => {
  for (const channel of ['user_message_chunk', 'agent_message_chunk'] as const) {
    it(channel === 'user_message_chunk'
      ? 'user_message_chunk 触发自起接续并清理后台账'
      : 'agent_message_chunk 触发自起接续并清理后台账', async () => {
      const childId = '41f7a528-f383-4340-bd5f-cab108c14233';
      const h = createAntigravityHarness({
        adapter: { selfResumedQuietMs: 40 },
        promptHandler: `
          const completion = ${JSON.stringify(`<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-12T18:23:05Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=done`)};
          update({ sessionUpdate: 'tool_call', toolCallId: 'task-async', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-async', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          result(message.id, { stopReason: 'end_turn' });
          setTimeout(() => update({ sessionUpdate: '${channel}', content: { type: 'text', text: completion } }), 15);
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } }), 30);
        `,
      });
      cleanups.push(h.cleanup);
      await h.adapter.start();
      await h.adapter.prompt('派一个子代理');
      expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });
      // 取「最后一条 in_progress」而不是「最后一条」：完成通知（fake agent 15ms 后）会把同一张卡
      // 改成 completed，coverage 满载下它可能在断言前就到 —— 事件历史里那张运行中的后台卡仍在。
      expect(
        of(h.events, 'tool.upsert')
          .filter((event) => event.toolCallId === 'task-async' && event.status === 'in_progress')
          .at(-1),
      ).toMatchObject({
        status: 'in_progress',
        content: { background: true, bgTracking: 'live', subagent: { transcriptIds: [childId] } },
      });
      await waitFor(() => of(h.events, 'turn.started').length === 2);
      await waitFor(() => of(h.events, 'turn.ended').length === 2);
      expect(of(h.events, 'turn.ended')[1]).toMatchObject({
        stopReason: 'background',
        backgroundKind: 'task',
        backgroundPending: false,
      });
      expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'task-async').at(-1)).toMatchObject({
        status: 'completed',
        content: { background: false, receipt: false, bgTracking: 'live', text: 'done' },
      });
      expect(of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED')).toBe(true);
      expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
      expect(of(h.events, 'background.status').some((event) => event.change === 'started')).toBe(true);
      expect(of(h.events, 'background.status').some((event) => event.change === 'terminated')).toBe(true);
    });
  }

  it('五个并发子代理保持各自运行，乱序完成通知只结算对应卡片', async () => {
    const children = Array.from({ length: 5 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
    const completionOrder = [4, 1, 3, 0, 2];
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        const children = ${JSON.stringify(children)};
        const completionOrder = ${JSON.stringify(completionOrder)};
        for (const [index, childId] of children.entries()) {
          const toolCallId = 'task-' + index;
          update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-' + index, Role: 'Auditor ' + index, TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "' + childId + '"\\n}' } }] });
        }
        result(message.id, { stopReason: 'end_turn' });
        for (const [sequence, index] of completionOrder.entries()) {
          const childId = children[index];
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=' + childId + ' content=result-' + index } }), 40 + sequence * 60);
        }
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } }), 340);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('并发派五个子代理');
    const latestCard = (id: string) => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === id).at(-1);
    // 初始态按「最后一条 in_progress」断言：完成通知（fake agent 40ms 起）会把卡片改成 completed，
    // 满载下可能早于本循环到达；断言的是「曾以运行中的后台子代理形态落账」，与到达顺序无关。
    const liveCard = (id: string) =>
      of(h.events, 'tool.upsert').filter((event) => event.toolCallId === id && event.status === 'in_progress').at(-1);
    for (let index = 0; index < children.length; index += 1) {
      expect(liveCard(`task-${index}`)).toMatchObject({
        title: `Auditor ${index}`,
        status: 'in_progress',
        content: { background: true, subagent: { transcriptIds: [children[index]] } },
      });
    }
    for (const [order, index] of completionOrder.entries()) {
      await waitFor(() => latestCard(`task-${index}`)?.status === 'completed');
      expect(latestCard(`task-${index}`)?.content).toMatchObject({
        background: false,
        receipt: false,
        text: `result-${index}`,
        taskPrompt: `audit-${index}`,
      });
      expect(latestCard(`task-${index}`)?.content?.text).not.toContain('Created the following subagent');
      for (const pending of completionOrder.slice(order + 1)) {
        expect(latestCard(`task-${pending}`)?.status).toBe('in_progress');
      }
    }
    await waitFor(() => of(h.events, 'turn.ended').at(-1)?.backgroundPending === false
      && of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED'));
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(of(h.events, 'text.delta').filter((event) => event.text === 'PARENT_CONTINUED')).toHaveLength(1);
    for (let index = 0; index < children.length; index += 1) {
      expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === `task-${index}`)).toHaveLength(3);
    }
  });

  it('五个并发子代理遇到额度耗尽时全部失败收卡、显示原因并释放后台等待', async () => {
    const children = Array.from({ length: 5 }, (_, index) =>
      `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
    const quota = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h26m40s.';
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 20 },
      promptHandler: `
        const children = ${JSON.stringify(children)};
        for (const [index, childId] of children.entries()) {
          const toolCallId = 'quota-task-' + index;
          update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-' + index, Role: 'Auditor ' + index, TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "' + childId + '"\\n}' } }] });
        }
        // 额度错误必须在回合仍活跃时到达：若先 result 再异步发，满载下可能落在
        // turnActive=false 的窗口，finishTurn('error') 会早退跳过 settleBackgroundWork/failAll，
        // 卡片保持 completed（CI 实测）。这里在 result 前同步发出，保证 failAll 命中活跃卡。
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ ' + ${JSON.stringify(quota)} + '\\n' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=' + children[0] + ' content=late-success' } }), 60);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('并发派五个子代理');
    const latestCard = (id: string) => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === id).at(-1);

    await waitFor(() => of(h.events, 'error').length === 1);

    expect(of(h.events, 'error')[0]).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
    // error 事件可能先于 settleBackgroundWork/failAll 落盘；等 turn.ended 后再断言卡片终态，
    // 避免 coverage/满载下读到「error 已发、卡片仍 completed」的中间态。
    await waitFor(() => of(h.events, 'turn.ended').at(-1)?.stopReason === 'error');
    for (let index = 0; index < children.length; index += 1) {
      expect(latestCard(`quota-task-${index}`)).toMatchObject({
        status: 'failed',
        content: { background: false, receipt: false, taskPrompt: `audit-${index}` },
      });
      expect(latestCard(`quota-task-${index}`)?.content?.text).toContain('Individual quota reached');
    }
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error', quotaExhausted: true });
    expect(of(h.events, 'turn.ended').at(-1)?.backgroundPending).not.toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });

    await new Promise((resolve) => setTimeout(resolve, 120));
    // 额度错误已在回合活跃时结算；迟到成功通知不得复活失败卡。第二回合是否自起由
    // 其它接续用例覆盖（本用例只锚定「失败卡不被迟到成功改写」）。
    expect(latestCard('quota-task-0')).toMatchObject({ status: 'failed' });
    expect(latestCard('quota-task-0')?.content?.text).not.toContain('late-success');
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
  });

  it('非额度错误不把仍在运行的子代理误判为失败', async () => {
    const childId = '10000000-0000-4000-8000-000000000010';
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 20 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'other-error-task', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'other-error-task', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\nAgent execution terminated due to error.\\n' } }), 15);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');

    await waitFor(() => of(h.events, 'error').length === 1);

    expect(of(h.events, 'error')[0]).toMatchObject({ code: 'antigravity-upstream-terminated' });
    expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'other-error-task').at(-1)).toMatchObject({
      status: 'in_progress',
      content: { background: true },
    });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
  });

  it('ACP 空回执通过原生转录绑定五个子会话，逐卡收结果且不生成重复工具卡', async () => {
    const children = Array.from({ length: 5 }, (_, index) =>
      `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-bind-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    let messages: UnifiedMessage[] = [];
    let h: ReturnType<typeof createAntigravityHarness>;
    h = createAntigravityHarness({
      eventSink: (event) => {
        h.events.push(event);
        messages = foldMessages(messages, event, { engine: 'antigravity', aborted: false });
      },
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 40,
        transcriptPollMs: 10,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const children = ${JSON.stringify(children)};
        for (let index = 0; index < children.length; index += 1) {
          const toolCallId = 'task-' + index;
          update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-' + index, Role: 'Auditor ' + index, TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
        }
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('并发派五个子代理');
    const planner = {
      step_index: 3320,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: children.map((_, index) => ({
        name: 'invoke_subagent',
        args: { Prompt: `audit-${index}`, Role: `Auditor ${index}`, TypeName: 'research' },
      })),
    };
    const receipts = children.map((childId, index) => ({
      step_index: 3321 + index,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}\nThe subagent will send you a message when it has completed its task or requires guidance.`,
    }));
    writeFileSync(txFile, [planner, ...receipts].map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8');
    await turn;
    const latestCard = (id: string) => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === id).at(-1);
    for (let index = 0; index < children.length; index += 1) {
      expect(latestCard(`task-${index}`)).toMatchObject({
        status: 'in_progress',
        content: { background: true, subagent: { transcriptIds: [children[index]] } },
      });
    }
    const visibleCards = () => messages.filter((message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
      message.kind === 'tool_call' && message.title?.startsWith('Auditor '));
    expect(visibleCards()).toHaveLength(5);
    expect(visibleCards().every((message) => message.status === 'in_progress')).toBe(true);
    const completion = (index: number) => ({
      step_index: 3326 + index,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${children[index]} content=result-${index}\n</SYSTEM_MESSAGE>`,
    });
    appendFileSync(txFile, JSON.stringify(completion(0)) + '\n', 'utf8');
    await waitFor(() => latestCard('task-0')?.status === 'completed');
    expect(latestCard('task-0')?.content).toMatchObject({ background: false, receipt: false, text: 'result-0' });
    for (let index = 1; index < children.length; index += 1) {
      expect(latestCard(`task-${index}`)?.status).toBe('in_progress');
    }
    appendFileSync(txFile, [
      ...children.slice(1).map((_, index) => completion(index + 1)),
      { step_index: 3332, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'PARENT_CONTINUED' },
    ].map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8');
    await waitFor(() => of(h.events, 'turn.ended').at(-1)?.backgroundPending === false
      && visibleCards().every((message) => message.status === 'completed')
      && of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED'));
    expect(visibleCards().every((message) => message.status === 'completed')).toBe(true);
    expect(visibleCards().map((message) => message.content?.text)).toEqual(children.map((_, index) => `result-${index}`));
    expect(of(h.events, 'tool.upsert').some((event) => event.toolCallId.startsWith('tx_step_'))).toBe(false);
    expect(new Set(of(h.events, 'tool.upsert').filter((event) => event.toolKind === 'task').map((event) => event.toolCallId))).toEqual(
      new Set(children.map((_, index) => `task-${index}`)),
    );
    expect(of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED')).toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
  });

  it('迟到的原生回执绑定后仍消费其子代理通知，不跳过已经落盘的父会话回复', async () => {
    const childId = '20000000-0000-4000-8000-000000000001';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-late-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 40,
        transcriptPollMs: 10,
        subagentDispatchBindTimeoutMs: 500,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-late', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-late', status: 'completed' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'in_progress', content: { background: true } });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'started', alive: 1 });
    appendFileSync(txFile, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}\nThe subagent will send you a message when it has completed its task or requires guidance.`,
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${childId} content=late-result\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'PARENT_CONTINUED' },
    ].map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8');
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.status === 'completed');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, text: 'late-result', subagent: { transcriptIds: [childId] } },
    });
    await waitFor(() => of(h.events, 'turn.ended').at(-1)?.backgroundPending === false);
    expect(of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED')).toBe(true);
    expect(of(h.events, 'tool.upsert').some((event) => event.toolCallId.startsWith('tx_step_'))).toBe(false);
  });

  it('自起回合的待绑定不会阻止静默收尾，超时后仍脱离跟踪', async () => {
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40, transcriptPollMs: 5, subagentDispatchBindTimeoutMs: 60 },
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'tool_call', toolCallId: 'task-idle-bind', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } }), 10);
        setTimeout(() => update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-idle-bind', status: 'completed' }), 15);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('先结束父回合');
    await waitFor(() => of(h.events, 'turn.ended').some((event) => event.stopReason === 'background'));
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.content?.bgTracking === 'detached');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'completed', content: { receipt: true } });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0 });
  });

  it('通知先于绑定且已超过缓冲窗口时，归属补齐后仍结算真实结果', async () => {
    const childId = '80000000-0000-4000-8000-000000000001';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-expired-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 40,
        transcriptPollMs: 5,
        subagentDispatchBindTimeoutMs: 30,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-expired', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-expired', status: 'completed' });
        setTimeout(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=${childId} content=expired-but-owned' } }), 10);
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 50);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('派一个子代理');
    appendFileSync(txFile, [
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
      },
    ].map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8');
    await turn;
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.status === 'completed');
    expect(of(h.events, 'tool.upsert').at(-1)?.content).toMatchObject({
      background: false,
      receipt: false,
      text: 'expired-but-owned',
      subagent: { transcriptIds: [childId] },
    });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0 });
  });

  it('用户停止父回合时，已绑定子代理同步取消且后台账归零', async () => {
    const childId = '90000000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-user-cancel', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-user-cancel', status: 'completed', rawOutput: { conversationId: '${childId}' } });
        setTimeout(() => result(message.id, { stopReason: 'cancelled' }), 60);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    const turn = h.adapter.prompt('派一个子代理');
    await waitFor(() => of(h.events, 'background.status').some((event) => event.alive === 1));
    await h.adapter.cancel();
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'canceled', content: { background: false } });
    await turn;
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
  });

  it('原生关联证据超时未到时标为不再跟踪，不永久挂在运行态', async () => {
    const h = createAntigravityHarness({
      adapter: { transcriptPollMs: 5, subagentDispatchBindTimeoutMs: 30 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-unbound', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-unbound', status: 'completed' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'in_progress', content: { background: true } });
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.content?.bgTracking === 'detached');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'completed', content: { receipt: true } });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
  });

  it('取消回合也装配有界绑定，空回执不会永久运行', async () => {
    const h = createAntigravityHarness({
      adapter: { transcriptPollMs: 5, subagentDispatchBindTimeoutMs: 30 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-cancelled', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-cancelled', status: 'completed' });
        result(message.id, { stopReason: 'cancelled' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理后取消');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled', backgroundPending: true });
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.content?.bgTracking === 'detached');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'completed', content: { receipt: true } });
  });

  it('待绑定子代理 dispose 后，迟到证据和定时器都不再写卡或复活台账', async () => {
    const h = createAntigravityHarness({
      adapter: { transcriptPollMs: 5, subagentDispatchBindTimeoutMs: 30 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-dispose', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-dispose', status: 'completed' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');
    await h.adapter.dispose();
    const cards = of(h.events, 'tool.upsert').length;
    const statuses = of(h.events, 'background.status').length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(of(h.events, 'tool.upsert')).toHaveLength(cards);
    expect(of(h.events, 'background.status')).toHaveLength(statuses);
  });

  it('权限模式重签取消旧代子代理并清空后台账', async () => {
    const childId = '60000000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      adapter: { permissionMode: 'yolo' },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-respawn', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-respawn', status: 'completed', rawOutput: { conversationId: '${childId}' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'in_progress', content: { background: true } });
    await h.adapter.setMode('default');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ status: 'canceled', content: { background: false } });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
  });

  it('真实 ACP 子进程退出时取消在跑子代理，不留 alive 或绑定定时器', async () => {
    const childId = '70000000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-exit', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-exit', status: 'completed', rawOutput: { conversationId: '${childId}' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => process.exit(1), 10);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('派一个子代理');
    await waitFor(() => of(h.events, 'tool.upsert').at(-1)?.status === 'canceled');
    expect(of(h.events, 'tool.upsert').at(-1)?.content).toMatchObject({ background: false });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    expect(of(h.events, 'session.status').at(-1)).toMatchObject({ status: 'closed' });
  });

  it('run_command 后台 task 完成通知关闭命令卡并自起接续', async () => {
    const taskId = 'session-new/task-143';
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-bg', kind: 'execute', title: 'npm run typecheck', status: 'in_progress', rawInput: { CommandLine: 'npm run typecheck' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell-bg', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ${taskId}\\nTask logs are available at: file:///tmp/task-143.log' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=t sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\\nCommand exited with code 0.' } }), 15);
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } }), 30);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('跑后台检查');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });
    await waitFor(() => of(h.events, 'turn.started').length === 2);
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    const card = of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'shell-bg').at(-1);
    expect(card).toMatchObject({ status: 'completed', content: { background: false } });
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED')).toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(of(h.events, 'background.task.upsert')[0]?.task).toMatchObject({
      id: taskId,
      kind: 'shell',
      status: 'running',
      title: 'npm run typecheck',
      link: { toolCallId: 'shell-bg' },
    });
    expect(of(h.events, 'background.task.settled')[0]).toMatchObject({ taskId, status: 'completed', exitCode: 0 });
  });

  it('后台等待输入通知镜像 waiting，dispose 清空任务明细', async () => {
    const taskId = 'session-new/task-145';
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-wait', kind: 'execute', title: 'read answer', status: 'in_progress', rawInput: { CommandLine: 'read answer' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell-wait', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ${taskId}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=t sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" is waiting for user input:\\nContinue? [y/N]' } }), 15);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('等待输入');
    await waitFor(() => of(h.events, 'background.task.upsert').some((event) => event.task.status === 'waiting'));
    expect(of(h.events, 'background.task.upsert').at(-1)?.task).toMatchObject({
      id: taskId,
      status: 'waiting',
      progressText: `Task id "${taskId}" is waiting for user input:\nContinue? [y/N]`,
    });
    await h.adapter.dispose();
    expect(of(h.events, 'background.task.reset')).toHaveLength(1);
  });

  it('agent_message_chunk 后台 task 通知先关原命令卡再接续，不重复开卡', async () => {
    const taskId = 'session-new/task-144';
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-bg-agent', kind: 'execute', title: 'npm run typecheck', status: 'in_progress', rawInput: { CommandLine: 'npm run typecheck' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell-bg-agent', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ${taskId}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=t sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\\nCommand exited with code 0.' } }), 15);
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } }), 30);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('跑后台检查');
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    const cards = of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'shell-bg-agent');
    expect(cards.at(-1)).toMatchObject({
      title: 'npm run typecheck',
      toolKind: 'execute',
      status: 'completed',
      content: { background: false, command: 'npm run typecheck' },
    });
    expect(cards.filter((event) => event.title === 'shell-bg-agent')).toHaveLength(0);
    expect(of(h.events, 'text.delta').some((event) => event.text === 'PARENT_CONTINUED')).toBe(true);
    expect(of(h.events, 'text.delta').some((event) => event.text.includes('SYSTEM_MESSAGE'))).toBe(false);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
  });

  it('普通用户回声不触发自起接续，也不伪造后台账', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '用户消息：继续' } }), 10);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('继续');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(of(h.events, 'turn.started')).toHaveLength(1);
    expect(of(h.events, 'background.status')).toEqual([]);
  });

  it('agy 1.5.5 真机形态：ACP 不发后台文本且回合后停流时，命令卡晋升 background 并经本地转录自动接续收尾', async () => {
    const violations: TurnInvariantViolation[] = [];
    const ledger = createInvariantLedger({
      retainViolations: true,
      onViolation: (v) => violations.push(v),
    });
    const events: EngineEvent[] = [];
    let messages: UnifiedMessage[] = [];
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-tx-live-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(
      geminiDir,
      'antigravity-cli',
      'brain',
      FAKE_AGENT_SESSION_ID,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      eventSink: (ev) => {
        events.push(ev);
        ledger.observe('sess-live', ev, 'antigravity');
        messages = foldMessages(messages, ev, { engine: 'antigravity', aborted: false });
      },
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 15,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', title: 'File scripts/run-gates.mjs', status: 'in_progress', locations: [{ path: '/repo/scripts/run-gates.mjs' }], rawInput: { Path: '/repo/scripts/run-gates.mjs' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' });
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking gates' } });
          // agy 1.5.5 真实行为：run_command 转后台时不发 background 文本、保持 in_progress 即返回 end_turn，随后关闭 ACP 流。
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_845', kind: 'execute', title: 'for g in gates; do node $g; done', status: 'in_progress', rawInput: { CommandLine: 'for g in gates; do node $g; done' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '当前正在补跑其余静态门禁，完成后继续。' } });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FOLLOWUP_OK' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });
    await h.adapter.start();
    const turn1 = h.adapter.prompt('检查门禁');
    // 模拟本轮 agy 在本地转录里写入 RUNNING task-845。
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 845,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-845`,
        }),
        JSON.stringify({
          step_index: 846,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '当前正在补跑其余静态门禁，完成后继续。',
        }),
      ].join('\n') + '\n',
    );
    await turn1;

    // 1) 回合末零 tool.in-progress-at-turn-end 违例，且前序 Read/Thought 已正常折进 Worked for（不再卡 Running）。
    expect(violations).toEqual([]);
    expect(of(events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    const foldedAtTurn1End = foldFinishedTurns(buildStream(messages), messages, { turnActive: false });
    expect(foldedAtTurn1End.some((it) => it.type === 'worked')).toBe(true);
    expect(foldedAtTurn1End.some((it) => it.type === 'tools')).toBe(false);

    // 2) ACP 完全静默；后台 task-845 在本地转录完成并唤醒父会话跑完终验。
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 847,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-845 content=Task id "${FAKE_AGENT_SESSION_ID}/task-845" finished with result:\nCommand exited with code 0.\n\nCommand output:\nPASS [all gates]\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 848,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 1500,
          cache_read_tokens: 8500,
          output_tokens: 200,
          thinking: 'All static gates passed.',
          content: '全部静态门禁与定向测试均已通过。',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => of(events, 'turn.ended').length === 2);
    const settledCmd = of(events, 'tool.upsert').filter((e) => e.toolCallId === 'call_bg_845').at(-1);
    expect(settledCmd).toMatchObject({
      status: 'completed',
      toolKind: 'execute',
      content: {
        background: false,
        command: 'for g in gates; do node $g; done',
        exitCode: 0,
        text: 'Command exited with code 0.\n\nCommand output:\nPASS [all gates]',
      },
    });
    expect(of(events, 'turn.ended')[1]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
      usage: { totalTokens: 10200, apiCalls: 1 },
    });
    expect(of(events, 'text.delta').some((e) => e.text === '全部静态门禁与定向测试均已通过。')).toBe(true);
    expect(of(events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });

    // 3) 下一轮用户发消息前优先发无回放的 session/resume 同步游标，避免 session/load 异步重放污染新回合。
    await h.adapter.prompt('继续下一步');
    expect(h.requests().some((r) => r.method === 'session/resume')).toBe(true);
    expect(h.requests().some((r) => r.method === 'session/load')).toBe(false);
    expect(violations).toEqual([]);
  });

  it('非 yolo 模式唤醒后若工具确认挂起，自动挂载 continuation prompt 弹出真实审批卡且不重复思考', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-tx-stall-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'default',
        transcriptPollMs: 15,
        interactionStallMs: 50,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_perm', kind: 'execute', title: 'sleep 5', status: 'in_progress', rawInput: { CommandLine: 'sleep 5' } });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Need user approval' } });
        send({ jsonrpc: '2.0', id: 91, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: 'edit-next', kind: 'edit', title: 'edit b.ts', status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
      `,
      responseHandler: `
        if (message.id === 91 && message.result) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'APPROVED_AND_DONE' } });
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });
    await h.adapter.start();
    await h.adapter.prompt('run');
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-1 content=Task id "${FAKE_AGENT_SESSION_ID}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Need user approval',
          tool_calls: [{ name: 'edit_file', args: { Path: '/repo/b.ts' } }],
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => of(h.events, 'permission.request').length === 1);
    expect(of(h.events, 'thinking.delta').filter((e) => e.text === 'Need user approval')).toHaveLength(1);
    h.adapter.answerPermission('edit-next', 'allow');
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(of(h.events, 'text.delta').some((e) => e.text === 'APPROVED_AND_DONE')).toBe(true);
  });

  it('yolo 启动携带 --dangerously-skip-permissions，降级回 default 时立即重启摘除免审旗标且抑制恢复残帧', async () => {
    const spawnedArgs: string[][] = [];
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-yolo-mode-'));
    const logPath = join(tempRoot, 'custom.jsonl');
    const script = join(tempRoot, 'agent-custom.cjs');
    writeFileSync(
      script,
      fakeAgentSource(logPath, {
        promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
        responseHandler: `
          if (message.method === 'session/resume' || message.method === 'session/load') {
            // 模拟 agy 2s 历史流超时后迟到的回放残帧，紧跟一条元信息帧作确定性屏障。
            setTimeout(() => {
              update({ sessionUpdate: 'tool_call', toolCallId: 'stale-replay', kind: 'execute', title: 'old cmd', status: 'in_progress' });
              update({ sessionUpdate: 'session_info_update', title: 'REPLAY_FLUSHED' });
            }, 15);
          }
        `,
      }),
    );
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        resumeSessionId: FAKE_AGENT_SESSION_ID,
        resolveSpawn: (args) => {
          spawnedArgs.push([...args]);
          return { command: process.execPath, args: [script], label: 'fake agy', installType: 'native' };
        },
      },
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    expect(spawnedArgs[0]).toContain('--dangerously-skip-permissions');
    await waitFor(() => of(h.events, 'session.meta').some((e) => e.patch.title === 'REPLAY_FLUSHED'));
    expect(of(h.events, 'turn.started')).toHaveLength(0);

    await h.adapter.setMode('default');
    expect(spawnedArgs).toHaveLength(2);
    expect(spawnedArgs[1]).not.toContain('--dangerously-skip-permissions');
  });

  it('新会话首轮转录超过 256 KB 且末端 cmd 转后台：end_turn 精准关联末位 taskId，不双重入账也不重放旧步', async () => {
    const violations: TurnInvariantViolation[] = [];
    const ledger = createInvariantLedger({
      onViolation: (v) => violations.push(v),
    });
    const events: EngineEvent[] = [];
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-big-turn-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(
      geminiDir,
      'antigravity-cli',
      'brain',
      FAKE_AGENT_SESSION_ID,
      '.system_generated',
      'logs',
    );
    const txFile = join(logsDir, 'transcript_full.jsonl');
    const h = createAntigravityHarness({
      eventSink: (ev) => {
        events.push(ev);
        ledger.observe('sess-big-turn', ev, 'antigravity');
      },
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 15,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_big', kind: 'execute', title: 'npm run typecheck', status: 'in_progress', rawInput: { CommandLine: 'npm run typecheck' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在后台运行 typecheck，完成后汇报。' } });
          setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 35);
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    // prompt 开始时 transcript_full.jsonl 尚未建立（turnStartOffset = 0），随后本轮写入 > 300 KB。
    await h.adapter.start();
    const turn1 = h.adapter.prompt('跑一下 typecheck');
    mkdirSync(logsDir, { recursive: true });
    const bigSteps: string[] = [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-1`,
      }),
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-1 content=Task id "${FAKE_AGENT_SESSION_ID}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      }),
    ];
    const pad = 'Z'.repeat(24 * 1024);
    for (let s = 3; s <= 15; s += 1) {
      bigSteps.push(
        JSON.stringify({
          step_index: s,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: `mid-${s}:${pad}`,
        }),
      );
    }
    bigSteps.push(
      JSON.stringify({
        step_index: 16,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-336`,
      }),
      JSON.stringify({
        step_index: 17,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '正在后台运行 typecheck，完成后汇报。',
      }),
    );
    const bigPayload = bigSteps.join('\n') + '\n';
    expect(Buffer.byteLength(bigPayload, 'utf8')).toBeGreaterThan(256 * 1024);
    writeFileSync(txFile, bigPayload, 'utf8');
    await turn1;

    // 转录超过 256 KB，end_turn 仍应准确登记唯一一条 alive=1（而非 fallback call: 与 task-336 记成 2 条）。
    expect(of(events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(of(events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(of(events, 'turn.started')).toHaveLength(1);

    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 18,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-336 content=Task id "${FAKE_AGENT_SESSION_ID}/task-336" finished with result:\nCommand exited with code 2.\n\nCommand output:\nERR_FAIL\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 19,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'typecheck 退出码 2。',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => of(events, 'turn.ended').length === 2);
    expect(of(events, 'tool.upsert').filter((e) => e.toolCallId === 'call_bg_big').at(-1)).toMatchObject({
      status: 'failed',
      content: { background: false, exitCode: 2 },
    });
    expect(of(events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(of(events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(violations).toEqual([]);
  });

  it('单次唤醒回合合并消费多条并发后台通知时，pending 在回合开始即清零而不滞留 30 秒', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-coalesce-pending-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(
      geminiDir,
      'antigravity-cli',
      'brain',
      FAKE_AGENT_SESSION_ID,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 15,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_a', kind: 'execute', title: 'cmd a', status: 'in_progress', rawInput: { CommandLine: 'cmd a' } });
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_b', kind: 'execute', title: 'cmd b', status: 'in_progress', rawInput: { CommandLine: 'cmd b' } });
          setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 25);
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    const turn1 = h.adapter.prompt('parallel bg');
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-101`,
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-102`,
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Both running.',
        }),
      ].join('\n') + '\n',
    );
    await turn1;
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 2, pending: 0 });

    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-101 content=Task id "${FAKE_AGENT_SESSION_ID}/task-101" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-102 content=Task id "${FAKE_AGENT_SESSION_ID}/task-102" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All concurrent checks finished.',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
  });

  it('end_turn 后竞态迟到的 GENERIC(RUNNING) 会按序绑定既有未关联命令卡，乱序完成也能精确更新对应卡片', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-late-link-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(
      geminiDir,
      'antigravity-cli',
      'brain',
      FAKE_AGENT_SESSION_ID,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 15,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_late_1', kind: 'execute', title: 'first cmd', status: 'in_progress', rawInput: { CommandLine: 'first cmd' } });
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_late_2', kind: 'execute', title: 'second cmd', status: 'in_progress', rawInput: { CommandLine: 'second cmd' } });
          setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 25);
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    // end_turn 时磁盘仅有 PLANNER_RESPONSE（GENERIC 尚未落盘）→ 两张卡均先以 call: 兜底入 unlinked。
    const turn1 = h.adapter.prompt('two cmds');
    writeFileSync(
      txFile,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'first cmd' } },
          { name: 'run_command', args: { CommandLine: 'second cmd' } },
        ],
      }) + '\n',
    );
    await turn1;
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 2, pending: 0 });

    // 竞态迟到落盘 GENERIC(RUNNING) 后，task-202 先完成（exit 3）、task-201 后完成（exit 0）。
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-201`,
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-202`,
        }),
        JSON.stringify({
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-202 content=Task id "${FAKE_AGENT_SESSION_ID}/task-202" finished with result:\nCommand exited with code 3.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-201 content=Task id "${FAKE_AGENT_SESSION_ID}/task-201" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Both late-linked tasks settled cleanly.',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'call_late_2').at(-1)).toMatchObject({
      status: 'failed',
      content: { background: false, exitCode: 3 },
    });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'call_late_1').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, exitCode: 0 },
    });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
  });

  it('preparePrompt 预同步期（含后台挂账）抵达的零星 chunk 不得抢先自起回合与后续 prompt 撞号', async () => {
    const h = createAntigravityHarness({
      adapter: { replayQuietMs: { initialQuietMs: 30, activeQuietMs: 60, maxSettleMs: 400 } },
      responseHandler: `
        if (message.method === 'initialize') {
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
            authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
          });
          continue;
        }
        if (message.method === 'session/load') {
          setTimeout(() => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRE_PROMPT_STALE_THOUGHT' } }), 5);
          setTimeout(() => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRE_PROMPT_STALE_THOUGHT_POST_SETTLE' } }), 85);
          setTimeout(() => result(message.id, { configOptions: [] }), 25);
          continue;
        }
      `,
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_prep', kind: 'execute', title: 'sleep 10', status: 'in_progress' });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REAL_PROMPT_2' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    // 使 turn 1 带着后台命令挂账 + transcript cursor 待同步标志结束（贴合 247ed6cb 现场）
    await h.adapter.prompt('first');
    const seam = antigravityAdapterSeam(h.adapter);
    seam.setNeedsTranscriptCursorSync(true);
    const bg = seam.background;
    bg.register('bg-1');
    bg.settle({ key: 'bg-1', onUnderflow: 'compensate' });

    await h.adapter.preparePrompt();
    // 超过 replay settle 50ms 窗口、进入 prompt() 前的空窗仍必须被 promptPreparing 拦截
    await new Promise((r) => setTimeout(r, 100));
    await h.adapter.prompt('second');

    expect(of(h.events, 'thinking.delta').some((e) => e.text.includes('PRE_PROMPT_STALE_THOUGHT'))).toBe(false);
    expect(of(h.events, 'turn.started')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')).toHaveLength(2);
    expect(of(h.events, 'text.delta').some((e) => e.text === 'REAL_PROMPT_2')).toBe(true);
  });

  it('cancel 调用后即使 PromptResponse 尚未返回，新正文/思考/新工具帧也必须立即抑制', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BEFORE_CANCEL' } });
      `,
      responseHandler: `
        if (message.method === 'session/cancel') {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESIDUAL_AFTER_CANCEL' } });
          update({ sessionUpdate: 'tool_call', toolCallId: 'new-junk-tool', kind: 'execute', title: 'junk', status: 'in_progress' });
          setTimeout(() => result(lastPromptId, { stopReason: 'cancelled' }), 25);
          continue;
        }
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    const turn = h.adapter.prompt('run');
    await waitFor(() => of(h.events, 'text.delta').some((e) => e.text === 'BEFORE_CANCEL'));
    await h.adapter.cancel();
    await turn;

    expect(of(h.events, 'text.delta').map((e) => e.text).join('')).toBe('BEFORE_CANCEL');
    expect(of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'new-junk-tool')).toBe(false);
  });

  it('并发 preparePrompt(tok-a / tok-b) 仅取消旧 token 时，不得误释新 token 的 promptPreparing 抑制窗口', async () => {
    const h = createAntigravityHarness({
      adapter: { replayQuietMs: { initialQuietMs: 0, activeQuietMs: 0, maxSettleMs: 0 } },
      responseHandler: `
        if (message.method === 'session/resume' || message.method === 'session/load') {
          setTimeout(() => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'MUST_SUPPRESS_DURING_TOK_B' } }), 45);
          setTimeout(() => result(message.id, { configOptions: [] }), 15);
          continue;
        }
      `,
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REAL_PROMPT_B' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    antigravityAdapterSeam(h.adapter).setNeedsTranscriptCursorSync(true);
    await h.adapter.preparePrompt(undefined, 'tok-a');
    await h.adapter.preparePrompt(undefined, 'tok-b');
    // 取消旧 token，新 token 'tok-b' 必须仍持有抑制窗口
    h.adapter.cancelPreparedPrompt('tok-a');
    // 若再重复取消 'tok-a' 应为幂等 no-op
    h.adapter.cancelPreparedPrompt('tok-a');
    await new Promise((r) => setTimeout(r, 60));
    await h.adapter.prompt('run-b');

    expect(of(h.events, 'thinking.delta').some((e) => e.text.includes('MUST_SUPPRESS_DURING_TOK_B'))).toBe(false);
    expect(of(h.events, 'text.delta').some((e) => e.text === 'REAL_PROMPT_B')).toBe(true);
  });

  it('退回 session/load 时即使回放帧在 RPC 返回后持续超过 100ms（含既有 toolCallId），新 prompt 仍须等待回放静默后再起跑且零污染', async () => {
    const h = createAntigravityHarness({
      adapter: { replayQuietMs: { initialQuietMs: 30, activeQuietMs: 80, maxSettleMs: 800 } },
      responseHandler: `
        if (message.method === 'initialize') {
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
            authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
          });
          continue;
        }
        if (message.method === 'session/load') {
          // 模拟 agy 真实行为：session/load 15ms 即返回，但历史 replay 流持续 120ms+。
          setTimeout(() => result(message.id, { configOptions: state.configOptions }), 15);
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAY_OLD_TEXT' } }), 25);
          setTimeout(() => update({ sessionUpdate: 'tool_call_update', toolCallId: 'old_tool_1', status: 'completed', rawOutput: { output: 'REPLAY_EXISTING_TOOL' } }), 65);
          setTimeout(() => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'REPLAY_OLD_THINK' } }), 70);
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '直接拒绝（迟到重放尾巴）' } }), 115);
          continue;
        }
      `,
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'old_tool_1', kind: 'execute', title: 'echo init', status: 'completed', rawInput: { CommandLine: 'echo init' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FIRST_TURN_直接拒绝' } });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SECOND_TURN_CLEAN' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('第一轮问题');

    // 模拟此前曾走过转录同步标记；紧接着发起第二轮真实用户问题。
    antigravityAdapterSeam(h.adapter).setNeedsTranscriptCursorSync(true);
    await h.adapter.prompt('现在能对标chrome devtools了吗');

    const deltas = of(h.events, 'text.delta').map((e) => e.text).join('');
    const thoughts = of(h.events, 'thinking.delta').map((e) => e.text).join('');
    expect(deltas).toBe('FIRST_TURN_直接拒绝SECOND_TURN_CLEAN');
    expect(thoughts).toBe('');
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'old_tool_1')).toHaveLength(1);
    expect(of(h.events, 'turn.started').map((e) => e.turnId)).toEqual([1, 2]);
    expect(of(h.events, 'turn.ended').map((e) => e.turnId)).toEqual([1, 2]);

    const loadIdx = h.requests().findIndex((r) => r.method === 'session/load');
    const secondPromptIdx = h.requests().map((r) => r.method).lastIndexOf('session/prompt');
    expect(loadIdx).toBeGreaterThan(-1);
    expect(secondPromptIdx).toBeGreaterThan(loadIdx);
  });

  it('转录尾随在 finishTranscriptTurn 前被用户新 prompt 打断时，仍同步游标避免漏账重放', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-tx-preempt-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_preempt', kind: 'execute', title: 'sleep 3', status: 'in_progress', rawInput: { CommandLine: 'sleep 3' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_bg_preempt', status: 'in_progress' });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'USER_TURN_CLEAN' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await h.adapter.start();
    const firstTurn = h.adapter.prompt('启动后台任务');
    writeFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 3', WaitMsBeforeAsync: 500 } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Background command started (id=cmd_preempt).',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await firstTurn;

    // 写入尚未出现终局结论的中间转录步骤（watcher 会消费并自起/挂起，但 finishTranscriptTurn 尚未触发）。
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'Background command finished (id=cmd_preempt, exit_code=0).',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'PREEMPTED_THOUGHT',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo mid' } }],
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => of(h.events, 'turn.started').length === 2);

    // 用户直接发起第二轮提问打断进行中的转录接续。
    await h.adapter.prompt('打断并提问');
    const methods = h.requests().map((r) => r.method);
    const secondPromptIdx = methods.lastIndexOf('session/prompt');
    const resumeIdx = methods.lastIndexOf('session/resume');
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(resumeIdx).toBeLessThan(secondPromptIdx);
    expect(methods.filter((m) => m === 'session/load')).toHaveLength(0);
    expect(of(h.events, 'text.delta').at(-1)?.text).toBe('USER_TURN_CLEAN');
  });

  it('respawnForPermissions 优先走 session/resume 恢复会话而不触发 session/load 回放', async () => {
    const h = createAntigravityHarness({
      adapter: { permissionMode: 'yolo' },
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('先跑一轮');
    await h.adapter.setMode('default');
    const methods = h.requests().map((r) => r.method);
    expect(methods).toContain('session/resume');
    expect(methods).not.toContain('session/load');
  });

  it('yolo 模式唤醒后中段出现 ask_question 时接管 continuation prompt 并弹出提问卡完成回答', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-tx-yolo-ask-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const txFile = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(txFile, '', 'utf8');
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 15,
        interactionStallMs: 50,
        selfResumedQuietMs: 30,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg_yolo', kind: 'execute', title: 'sleep 5', status: 'in_progress', rawInput: { CommandLine: 'sleep 5' } });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'ASK_THOUGHT_ONCE' } });
        send({
          jsonrpc: '2.0',
          id: 92,
          method: 'elicitation/create',
          params: {
            sessionId: state.sessionId,
            mode: 'form',
            message: 'Choose upgrade path',
            requestedSchema: {
              type: 'object',
              title: 'Upgrade',
              properties: {
                q0: { type: 'string', title: 'Which path?', enum: ['halt', 'continue'] },
              },
              required: ['q0'],
            },
          },
        });
      `,
      responseHandler: `
        if (message.id === 92 && message.result) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ASK_ANSWERED:' + JSON.stringify(message.result.content) } });
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });
    await h.adapter.start();
    await h.adapter.prompt('run');

    // 先跑一个已落盘的常规工具步骤，使回合进入 mid-turn (projectingTurn=true, turnActive=true)，再触发 ask_question
    appendFileSync(
      txFile,
      [
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${FAKE_AGENT_SESSION_ID}/task-1 content=Task id "${FAKE_AGENT_SESSION_ID}/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'ok',
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'ASK_THOUGHT_ONCE',
          tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }],
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'permission.request').length === 1);
    // 必须沿用已打开的 self-resumed 回合，不重复发射 turn.started / thinking.delta
    expect(of(h.events, 'turn.started')).toHaveLength(2);
    expect(of(h.events, 'thinking.delta').filter((e) => e.text === 'ASK_THOUGHT_ONCE')).toHaveLength(1);
    const req = of(h.events, 'permission.request')[0]!;
    expect(req).toMatchObject({ isQuestion: true });
    expect(req.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);

    h.adapter.answerPermission(req.requestId, 'continue');
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('"q0":"continue"'))).toBe(true);
  });

  it('契约 575：仅自起可见输出回合带 showStats=true 并生成 turn_end，纯回写旧卡不产生空统计行', async () => {
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-show-1', title: 'bash', kind: 'execute', status: 'in_progress' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN1_OK' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-show-1', status: 'completed' });
        }, 80);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CONT_REPLY' } });
        }, 220);
      `,
    });
    cleanups.push(() => h.cleanup());

    let messages: UnifiedMessage[] = [];
    await h.adapter.start();
    await h.adapter.prompt('run');
    await waitFor(() => of(h.events, 'turn.ended').length === 3, 4_000);

    for (const ev of h.events) {
      messages = foldMessages(messages, ev, { engine: 'antigravity', aborted: false });
    }
    const ended = of(h.events, 'turn.ended');
    expect(ended[0]!.stopReason).toBe('end_turn');
    expect(ended[1]).toMatchObject({ stopReason: 'background' });
    expect(ended[1]!.showStats).toBeUndefined();
    expect(ended[2]).toMatchObject({ stopReason: 'background', showStats: true });

    const turnEnds = messages.filter((m) => m.kind === 'turn_end');
    expect(turnEnds).toHaveLength(2);
  });

  it('ACP 自起回合收口后同步转录游标与步号：补记 CHECKPOINT/PLANNER 用量，且后续尾随第2个子代理时不重放已播步', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-acp-sync-'));
    const geminiDir = join(tempRoot, '.gemini');
    const child1 = '60000000-0000-4000-8000-000000000001';
    const child2 = '60000000-0000-4000-8000-000000000002';
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        selfResumedQuietMs: 80,
        transcriptPollMs: 10,
        subagentDispatchBindTimeoutMs: 200,
      },
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DISPATCHING' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-a', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'a', Role: 'A', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-a', status: 'completed', content: [] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-b', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'b', Role: 'B', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-b', status: 'completed', content: [] });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 120);
        setTimeout(() => {
          update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=${child1} content=c1\\n</SYSTEM_MESSAGE>' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_SPOKEN_ONCE' } });
        }, 200);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    const promptDone = h.adapter.prompt('spawn 2');
    await waitFor(() => of(h.events, 'tool.upsert').length >= 2, 2_000);
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'a', Role: 'A', TypeName: 'research' } },
            { name: 'invoke_subagent', args: { Prompt: 'b', Role: 'B', TypeName: 'research' } },
          ],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{\n  "conversationId": "${child1}"\n}` },
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{\n  "conversationId": "${child2}"\n}` },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    await promptDone;

    // Wait for ACP spontaneous turn 2 to open before appending turn 2 transcript steps (and trailing child2 notification).
    await waitFor(() => of(h.events, 'turn.started').length === 2, 2_000);

    // 在 ACP 自起回合（step 4..6）落盘的同时，末尾附带尚未被 ACP 消费的 child2 完成通知（step 7）。
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=c1\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 5,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          input_tokens: 100,
          cache_read_tokens: 200,
          output_tokens: 50,
          content: '# Resuming from a compaction\nSECRET_RECOVERY_PROSE',
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 300,
          cache_read_tokens: 500,
          output_tokens: 80,
          content: 'ACP_SPOKEN_ONCE',
          tool_calls: [],
        },
        {
          step_index: 7,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=c2\n</SYSTEM_MESSAGE>`,
        },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'turn.ended').length >= 2, 4_000);
    await waitFor(
      () => of(h.events, 'tool.upsert').filter((e) => e.status === 'completed').length >= 2,
      4_000,
    );
    // 给尾随轮询多留几拍确认第 6 步不会重放。
    await new Promise((r) => setTimeout(r, 60));

    const spokenText = of(h.events, 'text.delta').filter((e) => e.text.includes('ACP_SPOKEN_ONCE'));
    expect(spokenText).toHaveLength(1);
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('SECRET_RECOVERY_PROSE'))).toBe(false);
    expect(of(h.events, 'turn.ended')[1]!.usage).toMatchObject({
      inputTokens: 1100,
      outputTokens: 130,
    });
    expect(of(h.events, 'turn.ended')[1]!.showStats).toBe(true);
  });

  it('默认注入插件 profile 后 pendingTtlMs 为 5 分钟：65s 压缩 CHECKPOINT 期间不会误清 pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-checkpoint-ttl-'));
    const geminiDir = join(tempRoot, '.gemini');
    const childId = '70000000-0000-4000-8000-000000000001';
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        transcriptPollMs: 5_000,
        subagentDispatchBindTimeoutMs: 2_000,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-ttl', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'x', Role: 'X', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-ttl', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
      `,
    });
    cleanups.push(async () => {
      vi.useRealTimers();
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await h.adapter.start();
    await h.adapter.prompt('spawn slow compact');
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });

    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${childId} content=done\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8',
    );
    await vi.advanceTimersByTimeAsync(5_500);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });

    await vi.advanceTimersByTimeAsync(35_000);
    // 超过旧 30s 上限：因默认接入 ANTIGRAVITY_PLUGIN 5 分钟 TTL，仍保留 pending 等待转录落地。
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 1 });

    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        input_tokens: 500,
        cache_read_tokens: 1000,
        output_tokens: 200,
        content: '# Resuming from a compaction\nDO_NOT_LEAK',
      }) + '\n',
      'utf8',
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(of(h.events, 'turn.started').length).toBe(2);

    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 50,
        content: 'RESUMED_AFTER_COMPACT',
        tool_calls: [],
      }) + '\n',
      'utf8',
    );
    await vi.advanceTimersByTimeAsync(6_000);

    expect(of(h.events, 'turn.ended')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', showStats: true });
    expect(of(h.events, 'text.delta').some((e) => e.text === 'RESUMED_AFTER_COMPACT')).toBe(true);
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('DO_NOT_LEAK'))).toBe(false);
  });

  it('ACP 自起回合本地转录仍在执行工具（ACP 无帧超 selfResumedQuietMs）时不提前误发 turn.ended，直到空工具 PLANNER 收笔后才结算', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-self-resumed-tx-busy-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        selfResumedQuietMs: 60,
        transcriptPollMs: 10,
        backgroundPendingTimeoutMs: 5_000,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', kind: 'execute', title: 'bg test', status: 'in_progress', rawInput: { CommandLine: 'npm test' } });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PLANNING_BATCH_WRITE' } });
        }, 80);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('run repair');
    expect(of(h.events, 'turn.ended')).toHaveLength(1);

    await waitFor(() => of(h.events, 'turn.started').length === 2, 2_000);

    // 模拟真实事故：agy 写下带 2 个 write_file 的 PLANNER_RESPONSE，GENERIC 尚未落盘，且 ACP 无新帧
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'write_file', args: { Path: '/tmp/a.ts', Content: 'export const a = 1;' } },
            { name: 'write_file', args: { Path: '/tmp/b.ts', Content: 'export const b = 2;' } },
          ],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    // 等待超过 2 倍 selfResumedQuietMs（150ms > 60ms）：绝不能像修复前那样在 60ms 误切收尾
    await new Promise((r) => setTimeout(r, 150));
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.started')).toHaveLength(2);

    // GENERIC 结果陆续落盘，最后写下无工具 PLANNER_RESPONSE(tool_calls: []) 与最终文本
    appendFileSync(
      transcriptFile,
      [
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'wrote a.ts' },
        { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'wrote b.ts' },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 400,
          output_tokens: 50,
          content: 'REPAIR_DONE',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'turn.ended').length === 2, 2_000);
    expect(of(h.events, 'turn.started')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      usage: { inputTokens: 400, outputTokens: 50 },
    });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
  });

  it('CHECKPOINT 开起转录投影回合后若由 ACP 静默收尾，仍结清 projectingTurn 并让后续转录回合正常开 turn 与落 turn_end', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-checkpoint-acp-settle-'));
    const geminiDir = join(tempRoot, '.gemini');
    const child1 = '71000000-0000-4000-8000-000000000001';
    const child2 = '71000000-0000-4000-8000-000000000002';
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        selfResumedQuietMs: 60,
        transcriptPollMs: 15,
        subagentDispatchBindTimeoutMs: 20,
        backgroundPendingTimeoutMs: 180,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-chk-1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'x1', Role: 'X1', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-chk-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child1}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-chk-2', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'x2', Role: 'X2', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-chk-2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child2}"\\n}' } }] });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_AFTER_CHECKPOINT' } });
        }, 180);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('start bg task');

    // 先写入 child1 完成通知使 Watcher 保持监听，再写 CHECKPOINT 打开 Turn 2 (projectingTurn=true)，child2 仍在后台运行
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=done1\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          input_tokens: 700,
          cache_read_tokens: 300,
          output_tokens: 50,
          content: '# Resuming from compaction',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'turn.started').length === 2, 2_000);

    // 180ms 时刻 ACP 推送正文并激活 SelfResumedQuietMonitor，无后续转录步时到达安静上限后收口 Turn 2 并结清 projectingTurn
    await waitFor(() => of(h.events, 'turn.ended').length === 2, 2_000);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      showStats: true,
      backgroundPending: true,
      usage: { inputTokens: 1000, outputTokens: 50 },
    });

    // 修复前 projectingTurn 仍为 true：child2 完成与下一步 PLANNER_RESPONSE 不会再调 onOpenTurn，整轮及 turn_end 都会丢到已退役 turnId=2。
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=done2\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 200,
          output_tokens: 40,
          content: 'TURN3_AFTER_RESET',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => of(h.events, 'turn.ended').length === 3, 2_000);

    expect(of(h.events, 'turn.started')).toHaveLength(3);
    expect(of(h.events, 'turn.ended')[2]).toMatchObject({
      turnId: 3,
      stopReason: 'background',
      showStats: true,
      backgroundPending: false,
    });

    let messages: UnifiedMessage[] = [];
    for (const ev of h.events) {
      messages = foldMessages(messages, ev, { engine: 'antigravity', aborted: false });
    }
    expect(messages.filter((m) => m.kind === 'turn_end').map((m) => m.turnId)).toEqual([1, 2, 3]);
  });

  it('finishTranscriptTurn 收口后不重复扫描同批后续转录步，后续回合完整开 turn 与出统计行', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-tx-no-swallow-next-'));
    const geminiDir = join(tempRoot, '.gemini');
    const child1 = '72000000-0000-4000-8000-000000000001';
    const child2 = '72000000-0000-4000-8000-000000000002';
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        transcriptPollMs: 15,
        subagentDispatchBindTimeoutMs: 20,
        backgroundPendingTimeoutMs: 5_000,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-batch-1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'a', Role: 'A', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-batch-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child1}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-batch-2', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'b', Role: 'B', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-batch-2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child2}"\\n}' } }] });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('spawn two');

    // 同批写入 Turn 2 结束与 Turn 3 回复：finishTranscriptTurn 不可把 Turn 3 当作「遗漏同步」吞进 Turn 2 用量并跳过步号。
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child1} content=r1\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 100,
          output_tokens: 20,
          content: 'TURN2_BATCH_REPLY',
          tool_calls: [],
        },
        {
          step_index: 5,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=r2\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 300,
          output_tokens: 50,
          content: 'TURN3_BATCH_REPLY',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'turn.ended').length === 3, 2_000);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      showStats: true,
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    expect(of(h.events, 'turn.ended')[2]).toMatchObject({
      turnId: 3,
      stopReason: 'background',
      showStats: true,
      backgroundPending: false,
      usage: { inputTokens: 300, outputTokens: 50 },
    });
    expect(of(h.events, 'text.delta').some((e) => e.text === 'TURN3_BATCH_REPLY')).toBe(true);
  });

  it('preparePrompt 抑制期内写下的转录步骤被延迟而不丢到已退役回合，取消 preparePrompt 后正常开新回合与出统计行', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-prepare-guard-tx-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        transcriptPollMs: 15,
        backgroundPendingTimeoutMs: 5_000,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'cmd-prep', kind: 'execute', title: 'bg task', status: 'in_progress', rawInput: { CommandLine: 'sleep 1' } });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 20);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('launch task');
    expect(of(h.events, 'turn.ended')).toHaveLength(1);

    // 模拟用户在准备发下一条前调用 preparePrompt() 后，后台转录完成并落盘新 PLANNER_RESPONSE
    await h.adapter.preparePrompt('high', 'tok-1');
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: 'Background command completed (id=cmd_prep).',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 150,
          output_tokens: 30,
          content: 'RESUMED_AFTER_CANCEL_PREP',
          tool_calls: [],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(of(h.events, 'turn.started')).toHaveLength(1);
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('RESUMED_AFTER_CANCEL_PREP'))).toBe(false);

    // 取消 preparePrompt 后应自动恢复转录尾随，并完整开启 Turn 2 + 产出 showStats=true 的 turn_end
    h.adapter.cancelPreparedPrompt('tok-1');
    await waitFor(() => of(h.events, 'turn.ended').length === 2, 2_000);
    expect(of(h.events, 'turn.started')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      showStats: true,
    });

    let messages: UnifiedMessage[] = [];
    for (const ev of h.events) {
      messages = foldMessages(messages, ev, { engine: 'antigravity', aborted: false });
    }
    expect(messages.filter((m) => m.kind === 'turn_end').map((m) => m.turnId)).toEqual([1, 2]);
  });

  it('ACP self-resumed 回合在工具执行后吐出配额通知且转录未写终态 PLANNER_RESPONSE 时，按 error(antigravity-quota-exhausted) 收口而非 background', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-self-resumed-quota-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        selfResumedQuietMs: 40,
        transcriptPollMs: 20,
      },
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call', toolCallId: 'edit-sr-1', kind: 'edit', title: 'dshNormalize.ts', status: 'in_progress' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-sr-1', status: 'completed' });
          update({
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h45m7s.\\n',
            },
          });
        }, 15);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('start');
    // 模拟真实事故（会话 6da478d6）：self-resumed 回合里工具已写 PLANNER_RESPONSE(tool_calls) + GENERIC(DONE)，
    // 随后下一步请求模型命中额度限制，agy 直接通过 ACP 吐出 ⚠ Individual quota reached... 且不落盘终态 PLANNER_RESPONSE。
    appendFileSync(
      transcriptFile,
      [
        {
          step_index: 161,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ id: 'edit-sr-1', name: 'edit_file' }],
        },
        {
          step_index: 162,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Made 1 replacement',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    await waitFor(() => of(h.events, 'turn.ended').length === 2, 2_000);
    expect(of(h.events, 'error')).toHaveLength(1);
    expect(of(h.events, 'error')[0]).toMatchObject({
      turnId: 2,
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({
      turnId: 2,
      stopReason: 'error',
      quotaExhausted: true,
    });
  });

  it.each([
    { order: '进程日志先到', logFirst: true },
    { order: '原生通知先到', logFirst: false },
  ])('Swarm Worker 通用 429（$order）只收目标卡，不冒充主会话错误或连坐 sibling', async ({ logFirst }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-worker-quota-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const first = '10000000-0000-4000-8000-000000000001';
    const second = '10000000-0000-4000-8000-000000000002';
    const detail = 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';
    const nativeNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (platform-fixer) (worker) with id "${first}" encountered an error and has either stopped or failed to start execution: ${detail}\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
      },
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      promptHandler: `
        const children = ${JSON.stringify([first, second])};
        for (const [index, childId] of children.entries()) {
          const toolCallId = 'worker-quota-' + index;
          update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-' + index, Role: 'Auditor ' + index, TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "' + childId + '"\\n}' } }] });
        }
        const path = require('node:path');
        const logFile = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log', 'acp-server-test-' + process.pid + '.log');
        const logLine = 'E1123 errorreport.go:307] agent executor error: generating and executing: ${detail}\\n';
        const nativeRow = ${JSON.stringify(JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: nativeNotice }) + '\n')};
        if (${logFirst}) fs.appendFileSync(logFile, logLine);
        else fs.appendFileSync(${JSON.stringify(transcriptFile)}, nativeRow);
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          if (${logFirst}) fs.appendFileSync(${JSON.stringify(transcriptFile)}, nativeRow);
          else fs.appendFileSync(logFile, logLine);
        }, 40);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派两个 Worker');
    await waitFor(() => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'worker-quota-0').at(-1)?.status === 'failed');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(of(h.events, 'error')).toHaveLength(0);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'worker-quota-0').at(-1)).toMatchObject({
      status: 'failed',
      content: { background: false, receipt: false, text: detail },
    });
    expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'worker-quota-1').at(-1)).toMatchObject({
      status: 'in_progress',
      content: { background: true },
    });
  });

  it('无 Worker 归属证据的主会话通用 429 在证据窗后按 transient 收口，不冒充硬额度', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-main-generic-429-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const detail = 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';
    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
      },
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      promptHandler: `
        const path = require('node:path');
        const logFile = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log', 'acp-server-test-' + process.pid + '.log');
        fs.appendFileSync(logFile, 'E1123 errorreport.go:307] agent executor error: generating and executing: ${detail}\\n');
        update({ sessionUpdate: 'tool_call', toolCallId: 'main-generic-shell', kind: 'execute', title: 'sleep', status: 'in_progress', rawInput: { CommandLine: 'sleep 5' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'main-generic-shell', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: ${FAKE_AGENT_SESSION_ID}/task-main-generic' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('主会话任务');

    await waitFor(() => of(h.events, 'error').length === 1, 30_000);
    expect(of(h.events, 'error')[0]).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(of(h.events, 'error')[0]?.quotaExhausted).toBeUndefined();
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
    expect(of(h.events, 'turn.ended').at(-1)?.quotaExhausted).toBeUndefined();
  });

  it('同通道 Swarm Worker 命中确凿硬额度时升级为主会话 quotaExhausted 并中止同批 sibling', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-worker-hard-quota-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const first = '20000000-0000-4000-8000-000000000001';
    const second = '20000000-0000-4000-8000-000000000002';
    const detail = 'Individual quota reached. Please upgrade your subscription. Resets in 2h15m.';
    const nativeNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (worker-a) (worker) with id "${first}" encountered an error and has either stopped or failed to start execution: ${detail}\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
      },
      promptHandler: `
        const children = ${JSON.stringify([first, second])};
        for (const [index, childId] of children.entries()) {
          const toolCallId = 'worker-hard-' + index;
          update({ sessionUpdate: 'tool_call', toolCallId, title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-' + index, Role: 'Auditor ' + index, TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "' + childId + '"\\n}' } }] });
        }
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(transcriptFile)}, ${JSON.stringify(JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: nativeNotice }) + '\n')});
        }, 25);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派两个同通道 Worker');
    await waitFor(() => of(h.events, 'error').length === 1, 30_000);

    expect(of(h.events, 'error')[0]).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({
      stopReason: 'error',
      quotaExhausted: true,
    });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'worker-hard-0').at(-1)?.status).toBe('failed');
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'worker-hard-1').at(-1)?.status).toBe('failed');
  });

  it('跨通道固定模型的 Swarm Worker 命中硬额度时仅收该 Worker 卡，不误伤不同通道父会话与 sibling', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-worker-other-channel-quota-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const first = '21000000-0000-4000-8000-000000000001';
    const second = '21000000-0000-4000-8000-000000000002';
    const detail = 'Individual quota reached. Please upgrade your subscription. Resets in 2h15m.';
    const nativeNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (claude-worker) (worker) with id "${first}" encountered an error and has either stopped or failed to start execution: ${detail}\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'worker-other-0', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-claude', Role: 'Claude Auditor', TypeName: 'research', Model: 'claude-sonnet-4-6' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'worker-other-0', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${first}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'worker-other-1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-gemini', Role: 'Gemini Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'worker-other-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${second}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(transcriptFile)}, ${JSON.stringify(JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: nativeNotice }) + '\n')});
        }, 25);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派跨通道 Worker');
    await waitFor(() => of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'worker-other-0').at(-1)?.status === 'failed');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(of(h.events, 'error')).toHaveLength(0);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'worker-other-1').at(-1)).toMatchObject({
      status: 'in_progress',
      content: { background: true },
    });
  });

  it('普通原生 invoke_subagent 命中硬额度（进程日志无归属通知时）经单窗确认后升级主会话 quotaExhausted 而不被 hasPendingWork 永久挂死', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-native-subagent-hard-quota-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const childId = '22000000-0000-4000-8000-000000000001';
    const detail = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription. Resets in 1h30m.';
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
        executorFailureAttributionWaitMs: 40,
      },
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-hard-1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'scan codebase', Role: 'Codebase Researcher', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-hard-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          const path = require('node:path');
          const logFile = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log', 'acp-server-test-' + process.pid + '.log');
          fs.appendFileSync(logFile, 'E1124 errorreport.go:307] agent executor error: generating and executing: ${detail}\\n');
        }, 20);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派普通 subagent 调研');
    await waitFor(() => of(h.events, 'error').length === 1, 30_000);

    expect(of(h.events, 'error')[0]).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({
      stopReason: 'error',
      quotaExhausted: true,
    });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-hard-1').at(-1)?.status).toBe('failed');
  });

  it('硬额度升级后立即止住同批后续 PLANNER_RESPONSE 与旧 ACP 紧随帧，不触发幽灵 continuation 打断自动切号', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-worker-hard-stop-continuation-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const childId = '23000000-0000-4000-8000-000000000001';
    const detail = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.';
    const nativeNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (w1) (worker) with id "${childId}" encountered an error and has either stopped or failed to start execution: ${detail}\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'worker-stop-0', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'worker-stop-0', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(transcriptFile)}, [
            JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: ${JSON.stringify(nativeNotice)} }),
            JSON.stringify({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'SHOULD_NOT_START_TURN_3', tool_calls: [] }),
          ].join('\\n') + '\\n');
        }, 25);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STRAY_ACP_CHUNK_AFTER_QUOTA' } });
        }, 55);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派 Worker');
    await waitFor(() => of(h.events, 'error').length === 1, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Turn 1（派发）+ Turn 2（硬额度报错）后绝不再起 Turn 3 幽灵 continuation
    expect(of(h.events, 'turn.started')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')).toHaveLength(2);
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('SHOULD_NOT_START_TURN_3'))).toBe(false);
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('STRAY_ACP_CHUNK_AFTER_QUOTA'))).toBe(false);
  });

  it('普通回合配额耗尽进入异步 findFailover 期间，旧进程迟到 tool_call_update 不得触发幽灵 continuation 打断自动切号', async () => {
    let resolveFailover!: (decision: { kind: 'switch'; slot: 6 }) => void;
    const findFailover = vi.fn(
      () =>
        new Promise<{ kind: 'switch'; slot: 6 }>((resolve) => {
          resolveFailover = resolve;
        }),
    );
    const cancelProbe = vi.fn(async () => undefined);
    const handover = vi.fn(async () => undefined);
    const resume = vi.fn(async () => undefined);
    const host: AntigravityRecoveryHost = {
      session: vi.fn(() => ({ slot: 3 as const, modelId: 'gemini-4-hydrogen' })),
      autoSwitchEnabled: vi.fn(() => true),
      findFailover,
      cancelProbe,
      markRestricted: vi.fn(),
      handover,
      announce: vi.fn(async () => undefined),
      resume,
      resumeGoal: vi.fn(async () => undefined),
    };
    const recovery = new AntigravityRecovery(host);
    const events: EngineEvent[] = [];
    const h = createAntigravityHarness({
      adapter: { modelId: 'gemini-4-hydrogen', selfResumedQuietMs: 30 },
      eventSink: (event) => {
        events.push(event);
        recovery.observe('s-quota-race', event);
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-in-flight-1', kind: 'execute', title: 'npm test', status: 'in_progress', rawInput: { CommandLine: 'npm test' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h55m4s.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-in-flight-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'stale output' } }] });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STRAY_TEXT_DURING_FAILOVER' } });
        }, 25);
      `,
    });
    cleanups.push(() => h.cleanup());

    await h.adapter.start();
    recovery.notePrompt('s-quota-race', { text: 'continue loop' });
    await h.adapter.prompt('continue loop');

    expect(findFailover).toHaveBeenCalledTimes(1);
    expect(findFailover).toHaveBeenCalledWith(3, 'gemini-4-hydrogen', {
      sessionId: 's-quota-race',
      quotaResetMs: (90 * 3600 + 55 * 60 + 4) * 1000,
    });

    // 等旧进程的迟到 tool_call_update 抵达后再让 findFailover 返回可用槽 6
    await waitFor(() =>
      of(events, 'tool.upsert').some((e) => e.toolCallId === 'call-in-flight-1' && e.status === 'completed'),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    resolveFailover({ kind: 'switch', slot: 6 });
    await recovery.pending('s-quota-race');

    expect(cancelProbe).not.toHaveBeenCalled();
    // 第 4 参是接续播种信息（failedTurnId/syntheticOrigin），与本用例关注的「切号目标」无关，按存在性断言。
    expect(handover).toHaveBeenCalledWith('s-quota-race', 6, false, expect.anything());
    expect(resume).toHaveBeenCalledTimes(1);
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'text.delta').some((e) => e.text.includes('STRAY_TEXT_DURING_FAILOVER'))).toBe(false);
  });

  it('跨通道 Worker 硬额度在 ACP 日志（含 gRPC 前缀）与 SYSTEM_MESSAGE（无前缀）双到达时仍精确隔离不误杀父会话', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-worker-other-ch-dual-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const first = '24000000-0000-4000-8000-000000000001';
    const second = '24000000-0000-4000-8000-000000000002';
    const bareDetail = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.';
    const grpcDetail = `RESOURCE_EXHAUSTED (code 429): ${bareDetail}`;
    const nativeNotice = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Swarm Worker (claude-w) (worker) with id "${first}" encountered an error and has either stopped or failed to start execution: ${bareDetail}\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
        // 归因等待窗放宽到 300ms：日志由子进程在「游标锚定」之后追加，CI 满载时
        // turn.started → 锚定 → 子进程落盘 的相位可能跨过 50ms 窗口（实测 condition timed out）。
        executorFailureAttributionWaitMs: 300,
      },
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'dual-0', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'claude-work', Role: 'Claude Worker', TypeName: 'research', Model: 'Sonnet 4.6' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'dual-0', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${first}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'dual-1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'gemini-work', Role: 'Gemini Worker', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'dual-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${second}"\\n}' } }] });
        const path = require('node:path');
        const logFile = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log', 'acp-server-test-' + process.pid + '.log');
        fs.appendFileSync(logFile, 'E1124 errorreport.go:307] agent executor error: generating and executing: ${grpcDetail}\\n');
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(transcriptFile)}, ${JSON.stringify(JSON.stringify({ step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: nativeNotice }) + '\n')});
        }, 15);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派跨通道双 Worker');
    await waitFor(() => of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'dual-0').at(-1)?.status === 'failed');
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(of(h.events, 'error')).toHaveLength(0);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'dual-1').at(-1)).toMatchObject({
      status: 'in_progress',
      content: { background: true },
    });
  });

  it.each([
    { label: '先硬额度后通用 429（绝不降级覆写）', firstTransient: false },
    { label: '先通用 429 后硬额度（升级替换绝不吞丢）', firstTransient: true },
  ])('pollExecutorFailure 优先级 $label', async ({ firstTransient }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-poll-prio-'));
    const geminiDir = join(tempRoot, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const transcriptFile = join(logsDir, 'transcript_full.jsonl');
    // 事件驱动握手：让子进程把「追加 ACP 失败日志」推迟到父进程真正起跑回合之后再写。
    // 父进程的失败日志游标（turnFailureLogMark）在起跑时刻按文件 size 锚定，只读锚点之后的增量；
    // 满载（CI windows-latest / 本机 2 核 + 3 个满载忙循环）下父进程起跑可能晚于子进程 15ms 的写入，
    // 锚点一旦越过这两行就再也读不到 —— 实测 quota 收口永不发生、errors=0 永久超时；
    // 把同一写入推迟到 300ms（晚于锚定）即稳定恢复。故这里改成信号文件驱动，不再赌毫秒相位。
    const appendSignalFile = join(tempRoot, 'append-signal');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');
    const childId = '25000000-0000-4000-8000-000000000001';
    const transientLine = 'E1124 errorreport.go:307] agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\\n';
    const quotaLine = 'E1124 errorreport.go:307] agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h.\\n';
    const firstLine = firstTransient ? transientLine : quotaLine;
    const secondLine = firstTransient ? quotaLine : transientLine;
    const h = createAntigravityHarness({
      adapter: {
        modelId: 'gemini-4-hydrogen',
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
        env: { ...process.env, GEMINI_HOME: geminiDir },
        selfResumedQuietMs: 30,
        transcriptPollMs: 10,
        executorFailureAttributionWaitMs: 50,
      },
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'prio-sub', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'scan', Role: 'Scanner', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'prio-sub', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        const path = require('node:path');
        const logFile = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log', 'acp-server-test-' + process.pid + '.log');
        const signalFile = ${JSON.stringify(appendSignalFile)};
        const appendTimer = setInterval(() => {
          if (!fs.existsSync(signalFile)) return;
          clearInterval(appendTimer);
          fs.appendFileSync(logFile, '${firstLine}');
          setTimeout(() => fs.appendFileSync(logFile, '${secondLine}'), 20);
        }, 5);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试日志优先级');
    // 先等到父进程真正起跑回合，再多给一个调度拍：turn.started 事件先于游标锚定发出，
    // 满载时子进程若在锚定前落盘，这两行会被当作「回合前既有内容」整段跳过（实测超时）。
    await waitFor(() => of(h.events, 'turn.started').length >= 1, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(appendSignalFile, 'go');
    await waitFor(() => of(h.events, 'error').length === 1, 30_000);
    expect(of(h.events, 'error')[0]).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
  });

  it('助手正文 agent_message_chunk 引用未知子代理的 <SYSTEM_MESSAGE> 硬额度样例时不吞正文也不误切号', async () => {
    const unknownChild = '26000000-0000-4000-8000-000000000001';
    const quoted = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T05:55:35Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Codebase Researcher with id "${unknownChild}" encountered an error and has either stopped or failed to start execution: Individual quota reached.\n</SYSTEM_MESSAGE>`;
    const h = createAntigravityHarness({
      adapter: { modelId: 'gemini-4-hydrogen' },
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(quoted)} } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);

    await h.adapter.start();
    await h.adapter.prompt('展示一个失败样例');
    expect(of(h.events, 'error')).toHaveLength(0);
    expect(of(h.events, 'turn.ended')).toMatchObject([{ stopReason: 'end_turn' }]);
    expect(of(h.events, 'text.delta').map((e) => e.text).join('')).toContain('Individual quota reached');
  });
});

describe('AntigravityAdapter · turnFlowHost live getters across self-resume', () => {
  it('自起内容帧在 adoptSelfResumedTurn 后立即切到新 turnId（绝不回吐上一回合 turnId）', async () => {
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESUMED' } }), 10);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('run in background');
    h.events.length = 0;

    await waitFor(() => of(h.events, 'turn.ended').length === 1);
    const started = of(h.events, 'turn.started');
    expect(started).toHaveLength(1);
    expect(started[0]!.turnId).toBe(2);
    expect(of(h.events, 'text.delta')).toMatchObject([{ turnId: 2, text: 'RESUMED' }]);
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
  });

  it('活跃 prompt 回合内空回执通过 peekSubagentDispatches 实时绑定并流式推送子代理 progress', async () => {
    const childId = '52000000-0000-4000-8000-000000000001';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-active-turn-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const childLogsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    writeFileSync(
      childTxFile,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-hydrogen-xhigh',
          thinking: 'Auditing active child live',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 80,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-active-live', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-live', Role: 'Live Reviewer', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-active-live', status: 'completed' });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({
              step_index: 75,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit-live', Role: 'Live Reviewer', TypeName: 'research' } }],
            }),
            JSON.stringify({
              step_index: 76,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}',
            }),
          ].join('\\n') + '\\n');
        }, 20);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STILL_IN_TURN' } });
          result(message.id, { stopReason: 'end_turn' });
        }, 260);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    const promptDone = h.adapter.prompt('并发审核');

    // 在 session/prompt 尚未返回 prompt end_turn 之前，必须已经实时绑定 childId 并流出 progress.transcript
    await waitFor(
      () =>
        of(h.events, 'tool.upsert').some(
          (e) =>
            e.toolCallId === 'task-active-live' &&
            e.content?.subagent?.transcriptIds?.[0] === childId &&
            (e.content?.progress?.transcript?.length ?? 0) > 0,
        ),
      2_000,
    );
    expect(of(h.events, 'turn.ended')).toHaveLength(0);
    const liveCards = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'task-active-live');
    const liveCard = liveCards.at(-1);
    expect(liveCard).toMatchObject({
      status: 'in_progress',
      content: {
        background: true,
        subagent: {
          transcriptIds: [childId],
          sessionFile: childTxFile,
        },
      },
    });
    const mergedLive = new Map<number, { seq: number; kind: string }>();
    for (const card of liveCards) {
      for (const entry of card.content?.progress?.transcript ?? []) {
        mergedLive.set(entry.seq, entry);
      }
    }
    expect([...mergedLive.values()].map((entry) => entry.kind)).toEqual(['think', 'tool_call']);

    await promptDone;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
  });

  it('单回合多轮 invoke_subagent 穿插中段未消费 SYSTEM_MESSAGE 时全部轮次均绑定且不误丢也不重放', async () => {
    const child1 = '53000000-0000-4000-8000-000000000001';
    const child2 = '53000000-0000-4000-8000-000000000002';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-multiround-turn-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 120,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-r1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'round-1', Role: 'R1', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-r1', status: 'completed' });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-r2', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'round-2', Role: 'R2', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-r2', status: 'completed' });
        fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
          JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'round-1', Role: 'R1', TypeName: 'research' } }] }),
          JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${child1}"\\n}' }),
          JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${child1} content=round-1-report\\n</SYSTEM_MESSAGE>' }),
          JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'round-2', Role: 'R2', TypeName: 'research' } }] }),
          JSON.stringify({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${child2}"\\n}' }),
          JSON.stringify({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_R2', tool_calls: [] }),
        ].join('\\n') + '\\n');
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('长回合多轮子代理');

    const r1Card = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-r1').at(-1);
    const r2Card = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-r2').at(-1);
    expect(r1Card).toMatchObject({
      status: 'completed',
      content: {
        background: false,
        receipt: false,
        text: 'round-1-report',
        subagent: { transcriptIds: [child1] },
      },
    });
    expect(r2Card).toMatchObject({
      status: 'in_progress',
      content: {
        background: true,
        subagent: { transcriptIds: [child2] },
      },
    });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    expect(of(h.events, 'tool.upsert').some((e) => e.toolCallId.startsWith('tx_step_'))).toBe(false);

    appendFileSync(
      parentTxFile,
      [
        { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=round-2-report\n</SYSTEM_MESSAGE>` },
        { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ALL_ROUNDS_DONE', tool_calls: [] },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );
    await waitFor(() =>
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'sub-r2' && e.status === 'completed') &&
      of(h.events, 'turn.ended').at(-1)?.backgroundPending === false &&
      of(h.events, 'text.delta').some((e) => e.text === 'ALL_ROUNDS_DONE'),
    );
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-r2').at(-1)).toMatchObject({
      status: 'completed',
      content: {
        background: false,
        receipt: false,
        text: 'round-2-report',
        subagent: { transcriptIds: [child2] },
      },
    });
    expect(of(h.events, 'tool.upsert').some((e) => e.toolCallId.startsWith('tx_step_'))).toBe(false);
    expect(of(h.events, 'text.delta').some((e) => e.text === 'WAIT_R2')).toBe(false);
  });

  it('ACP 自起回合静默收口窗口内第 2 个子代理通知与下一回合终结回复已落盘时，截断保留下一回合回复不吞正文', async () => {
    const child1 = '54000000-0000-4000-8000-000000000001';
    const child2 = '54000000-0000-4000-8000-000000000002';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-spontaneous-next-turn-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    // 事件驱动握手：下一回合回复必须在父进程「自起回合已起跑」之后落盘 —— 起跑时
    // markSpontaneousTurnStart 会把首拍转录游标直接锚到当前文件 size，先落盘的内容会被整段
    // 当作回合前既有步骤跳过。满载（CI windows-latest / 本机 2 核 + 3 个满载忙循环）下 20ms 的
    // 写入确实会早于锚定：实测 turn.ended 只有 2 条、TURN3_FINAL_SURVIVED 永不出现（condition
    // timed out，CI 注解落在本用例的 waitFor）。故改成信号文件驱动，不再赌毫秒相位。
    // 静默窗口同时放宽到 300ms：轮询间隔 10ms（Windows 计时器粒度约 15.6ms）+ 文件读取代价必须
    // 稳稳落在窗口内，40ms 只剩不到两个轮询拍，满载下会踩线。
    const transcriptSignalFile = join(tempRoot, 'transcript-signal');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 300,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-q1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'q1', Role: 'Q1', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-q1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child1}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-q2', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'q2', Role: 'Q2', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-q2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child2}"\\n}' } }] });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=${child1} content=q1-done' } });
        }, 10);
        const signalFile = ${JSON.stringify(transcriptSignalFile)};
        const writeNextTurn = () => {
          if (!fs.existsSync(signalFile)) return;
          clearInterval(writeTimer);
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN2_ACP_DONE' } });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_ACP_DONE', tool_calls: [] }),
            JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${child2} content=q2-done\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN3_FINAL_SURVIVED', tool_calls: [] }),
          ].join('\\n') + '\\n');
        };
        const writeTimer = setInterval(writeNextTurn, 5);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试静默窗口内下轮回复不丢失');
    // 等自起回合（turnId=2）起跑：此时转录游标已锚定，再放行子进程落盘下一回合回复
    await waitFor(() => of(h.events, 'turn.started').length >= 2, 30_000);
    writeFileSync(transcriptSignalFile, 'go');

    await waitFor(() =>
      of(h.events, 'turn.ended').length >= 3 &&
      of(h.events, 'text.delta').some((e) => e.text === 'TURN3_FINAL_SURVIVED') &&
      of(h.events, 'turn.ended').at(-1)?.backgroundPending === false,
    );

    expect(of(h.events, 'text.delta').some((e) => e.text === 'TURN2_ACP_DONE')).toBe(true);
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-q2').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, text: 'q2-done' },
    });
  });

  it('ACP 自起回合静默收口窗口内 unlinked 后台命令完成与下轮回复已落盘时，保留下轮回复并结清 unlinked 命令卡', async () => {
    const child1 = '55000000-0000-4000-8000-000000000001';
    const taskId = `${FAKE_AGENT_SESSION_ID}/task-77`;
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-spontaneous-unlinked-task-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    // 事件驱动握手（同「第 2 个子代理通知」用例）：下一回合回复必须在自起回合起跑、转录游标已锚定
    // 之后再落盘，否则先落盘的步骤会被 markSpontaneousTurnStart 的首拍锚点整段跳过；满载下 20ms
    // 的写入会早于锚定 → TURN3_AFTER_UNLINKED 永不出现（CI coverage lane 实测 condition timed out）。
    // 静默窗口同步放宽到 300ms，给「轮询 + 文件读取」留出远大于 40ms 的余量。
    const transcriptSignalFile = join(tempRoot, 'transcript-signal');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 300,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-u1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'u1', Role: 'U1', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-u1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${child1}"\\n}' } }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-unlinked', kind: 'execute', title: 'sleep 2', status: 'in_progress', rawInput: { CommandLine: 'sleep 2' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=${child1} content=u1-done' } });
        }, 10);
        const signalFile = ${JSON.stringify(transcriptSignalFile)};
        const writeNextTurn = () => {
          if (!fs.existsSync(signalFile)) return;
          clearInterval(writeTimer);
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN2_ACP_DONE' } });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_ACP_DONE', tool_calls: [] }),
            JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\\nUNLINKED_DONE\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN3_AFTER_UNLINKED', tool_calls: [] }),
          ].join('\\n') + '\\n');
        };
        const writeTimer = setInterval(writeNextTurn, 5);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试 unlinked 命令完成后下轮回复保留');
    // 等自起回合（turnId=2）起跑：此时转录游标已锚定，再放行子进程落盘下一回合回复
    await waitFor(() => of(h.events, 'turn.started').length >= 2, 30_000);
    writeFileSync(transcriptSignalFile, 'go');

    await waitFor(() =>
      of(h.events, 'turn.ended').length >= 3 &&
      of(h.events, 'text.delta').some((e) => e.text === 'TURN3_AFTER_UNLINKED') &&
      of(h.events, 'background.status').at(-1)?.alive === 0 &&
      of(h.events, 'background.status').at(-1)?.pending === 0,
    );

    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'shell-unlinked').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, exitCode: 0 },
    });
  });

  it('scheduleBinding 迟到扫描同步链接 unlinked 后台命令且截断保留新落盘 taskCompletion 与下轮回复', async () => {
    const childLate = '58000000-0000-4000-8000-000000000001';
    const taskId = `${FAKE_AGENT_SESSION_ID}/task-88`;
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-schedule-binding-late-task-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    // 事件驱动握手：第 5 步（TURN2_LATE_TASK_SURVIVED）必须在自起回合起跑、转录游标已锚定
    // 之后再落盘。原先一次性写 5 步 + 25ms 固定延迟，满载（CI coverage lane / 2 核满载）下
    // 游标消费顺序翻转，第 5 步被当作「回合前既有步骤」整段跳过 → 永不出现（condition timed out）。
    const lateSignalFile = join(tempRoot, 'late-step-signal');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-late', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'late-sub', Role: 'Late', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-late', status: 'completed' });
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-late', kind: 'execute', title: 'sleep 1', status: 'in_progress', rawInput: { CommandLine: 'sleep 1' } });
        result(message.id, { stopReason: 'end_turn' });
        const lateTx = ${JSON.stringify(parentTxFile)};
        const lateSignal = ${JSON.stringify(lateSignalFile)};
        const writeLateTranscript = () => {
          if (!fs.existsSync(lateSignal)) return;
          clearInterval(lateTimer);
          fs.writeFileSync(lateTx, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'late-sub', Role: 'Late', TypeName: 'research' } },
              { name: 'run_command', args: { CommandLine: 'sleep 1' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childLate}"\\n}' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ${taskId}' }),
            JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\\nLATE_SHELL_OK\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_LATE_TASK_SURVIVED', tool_calls: [] }),
          ].join('\\n') + '\\n');
        };
        const lateTimer = setInterval(writeLateTranscript, 5);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试迟到绑定与未链接命令同步');
    // 等首轮回合彻底结束（游标已收口）再放行子进程落盘迟到转录：先落盘会被当作回合 1
    // 的既有步骤消费掉，自起回合从 EOF 起读 → TURN2_LATE_TASK_SURVIVED 永不出现。
    await waitFor(() => of(h.events, 'turn.ended').length >= 1, 30_000);
    writeFileSync(lateSignalFile, 'go');

    await waitFor(() =>
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'sub-late' && e.content?.subagent?.transcriptIds?.[0] === childLate) &&
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'shell-late' && e.status === 'completed') &&
      of(h.events, 'text.delta').some((e) => e.text === 'TURN2_LATE_TASK_SURVIVED'),
    );

    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'shell-late').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, exitCode: 0 },
    });
  });

  it('preparePrompt 阻塞自起期间收到已有子代理空 completed 回执：持有期不提前收口，取消预处理后通过 scheduleBinding 正常收口', async () => {
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 60,
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-prep', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'prep', Role: 'Prep', TypeName: 'research' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-prep', status: 'completed' });
        }, 20);
      `,
    });
    cleanups.push(h.cleanup);

    await h.adapter.start();
    await h.adapter.prompt('预处理期间空回执');
    await h.adapter.preparePrompt(undefined, 'prep-token-1');

    await waitFor(() =>
      of(h.events, 'background.status').some((e) => e.alive >= 1),
    );
    // 等待超过 bindTimeoutMs (60ms)，验证 preparePrompt 冻结期内不提前启动 scheduleBinding 或 detach
    await new Promise((r) => setTimeout(r, 110));
    expect(
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-prep' && e.content?.bgTracking === 'detached',
      ),
    ).toBe(false);

    h.adapter.cancelPreparedPrompt('prep-token-1');

    await waitFor(() =>
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-prep' && e.status === 'completed' && e.content?.bgTracking === 'detached',
      ) &&
      of(h.events, 'background.status').at(-1)?.alive === 0,
    );
  });

  it('preparePrompt 持有期收到空 completed 回执后紧接 prompt()：立即 detach 旧调用不泄漏到 Turn 2', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-prep-next-prompt-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childTurn2 = '9a000000-0000-4000-8000-000000000002';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const callCount = (globalThis.__prepNextPromptCount = (globalThis.__prepNextPromptCount || 0) + 1);
        if (callCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-t1', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'same-brief', Role: 'Same', TypeName: 'research' } });
          result(message.id, { stopReason: 'end_turn' });
          setTimeout(() => {
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-t1', status: 'completed' });
          }, 20);
        } else {
          fs.appendFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'same-brief', Role: 'Same', TypeName: 'research' } },
            ] }),
            JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childTurn2}"\\n}' }),
          ].join('\\n') + '\\n');
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-t2', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'same-brief', Role: 'Same', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-t2', status: 'completed' });
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('回合 1');
    await h.adapter.preparePrompt(undefined, 'prep-token-2');
    await waitFor(() => of(h.events, 'background.status').some((e) => e.alive >= 1));

    await h.adapter.prompt('回合 2');

    await waitFor(() =>
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-t1' && e.status === 'completed' && e.content?.bgTracking === 'detached',
      ) &&
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-t2' && e.content?.subagent?.transcriptIds?.[0] === childTurn2,
      ),
    );
    expect(
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-t1' && e.content?.subagent?.transcriptIds?.includes(childTurn2),
      ),
    ).toBe(false);
  });

  it('迟到窗口中前置活跃 taskCompletion 后紧跟本轮未绑定子代理派发时：跨越中段通知完成绑定且不重放 Turn 1', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-late-mid-notify-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childLate = '9b000000-0000-4000-8000-000000000001';
    const taskId = `${FAKE_AGENT_SESSION_ID}/task-11`;
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-prev', kind: 'execute', title: 'sleep 0.1', status: 'in_progress', rawInput: { CommandLine: 'sleep 0.1' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-after-notify', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'after-mid-notify', Role: 'After', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-after-notify', status: 'completed' });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'run_command', args: { CommandLine: 'sleep 0.1' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ${taskId}' }),
            JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${taskId} content=Task id "${taskId}" finished with result:\\nPREV_DONE\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'after-mid-notify', Role: 'After', TypeName: 'research' } },
            ] }),
            JSON.stringify({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childLate}"\\n}' }),
            JSON.stringify({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN1_SHOULD_NOT_REPLAY', tool_calls: [] }),
            JSON.stringify({ step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${childLate} content=LATE_SUB_RESULT\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TURN2_AFTER_LATE_SUB', tool_calls: [] }),
          ].join('\\n') + '\\n');
        }, 25);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试迟到中段通知跨越绑定');

    await waitFor(() =>
      of(h.events, 'tool.upsert').some(
        (e) => e.toolCallId === 'sub-after-notify' && e.content?.subagent?.transcriptIds?.[0] === childLate && e.status === 'completed',
      ) &&
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'shell-prev' && e.status === 'completed') &&
      of(h.events, 'text.delta').some((e) => e.text === 'TURN2_AFTER_LATE_SUB'),
    );

    expect(of(h.events, 'text.delta').some((e) => e.text === 'TURN1_SHOULD_NOT_REPLAY')).toBe(false);
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-after-notify').at(-1)?.content?.bgTracking).not.toBe('detached');
  });

  it('迟到窗口同现 run_workflow 与未链接 shell 命令时：workflow 先认领不抢占 shell 的 unlinked 槽位', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-late-wf-shell-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childLate = '9c000000-0000-4000-8000-000000000001';
    const wfTaskId = `${FAKE_AGENT_SESSION_ID}/task-21`;
    const shellTaskId = `${FAKE_AGENT_SESSION_ID}/task-22`;
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'wf-1', title: 'Run run_workflow', status: 'in_progress', rawInput: { Description: 'wf-job', Script: 'pass' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'shell-real', kind: 'execute', title: 'echo shell', status: 'in_progress', rawInput: { CommandLine: 'echo shell' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-wf', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'with-wf', Role: 'W', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-wf', status: 'completed' });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'run_workflow', args: { Description: 'wf-job', Script: 'pass' } },
              { name: 'run_command', args: { CommandLine: 'echo shell' } },
              { name: 'invoke_subagent', args: { Prompt: 'with-wf', Role: 'W', TypeName: 'research' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ${wfTaskId}\\nTask Description: wf-job' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ${shellTaskId}' }),
            JSON.stringify({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childLate}"\\n}' }),
            JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_ALL', tool_calls: [] }),
          ].join('\\n') + '\\n');
        }, 25);
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 6, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${wfTaskId} content=Task id "${wfTaskId}" finished with result:\\nWF_OK\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${shellTaskId} content=Task id "${shellTaskId}" finished with result:\\nSHELL_OK\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>' }),
          ].join('\\n') + '\\n');
        }, 70);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('测试迟到 workflow 与 shell 不串卡');

    await waitFor(() =>
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'sub-wf' && e.content?.subagent?.transcriptIds?.[0] === childLate) &&
      of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'shell-real' && e.status === 'completed'),
    );

    const lastShell = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'shell-real').at(-1);
    expect(lastShell).toMatchObject({
      status: 'completed',
      content: { background: false, exitCode: 0 },
    });
    expect(lastShell?.content?.text).toContain('SHELL_OK');
  });

  it('单回合内多波次空工具 PLANNER→子代理 SYSTEM_MESSAGE→最终回复后紧接新 prompt：Turn 1 同步结清子代理与 bg.alive=0，不重放也不残留', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-multiwave-intra-subagent-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childId = '9d000000-0000-4000-8000-000000000001';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 5_000,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const callCount = (globalThis.__multiwaveCount = (globalThis.__multiwaveCount || 0) + 1);
        if (callCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-mw-1', title: 'Antigravity Final Code Auditor', status: 'in_progress', rawInput: { Prompt: 'final-audit', Role: 'Antigravity Final Code Auditor', TypeName: 'self' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-mw-1', status: 'completed' });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已派发原生子代理，等待审核结果。' } });
          // 同一个 session/prompt 回合内子代理回传后继续干活并给出终结结论
          update({ sessionUpdate: 'tool_call', toolCallId: 'read-mw-2', kind: 'read', title: 'Read file', status: 'in_progress', rawInput: { Path: '/repo/a.ts' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-mw-2', status: 'completed' });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n\\n最终结论：全部通过。' } });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'final-audit', Role: 'Antigravity Final Code Auditor', TypeName: 'self' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已派发原生子代理，等待审核结果。', tool_calls: [] }),
            JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=${childId} content=AUDIT_APPROVED_FINAL\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'read_file', args: { Path: '/repo/a.ts' } },
            ] }),
            JSON.stringify({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' }),
            JSON.stringify({ step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '最终结论：全部通过。', tool_calls: [] }),
          ].join('\\n') + '\\n');
          result(message.id, { stopReason: 'end_turn' });
        } else {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN2_ACK' } });
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('执行多波次审核');

    // Turn 1 结束当下即同步结清子代理卡、background.task 与 background.status（无需等 350ms watcher）
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn' });
    expect(of(h.events, 'turn.ended')[0]?.backgroundPending).not.toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-mw-1').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, text: 'AUDIT_APPROVED_FINAL' },
    });
    expect(of(h.events, 'background.task.upsert').some((e) => e.task.id === 'subagent:sub-mw-1')).toBe(true);
    expect(of(h.events, 'background.task.settled').some((e) => e.taskId === 'subagent:sub-mw-1' && e.status === 'completed')).toBe(true);

    // 紧接发 Turn 2（模拟 XAgent Auto-Return 在 <350ms 内到来）：不残留 bg.alive、不重放 Turn 1
    await h.adapter.prompt('XAgent Auto-Return');
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'end_turn' });
    expect(of(h.events, 'turn.ended')[1]?.backgroundPending).not.toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    expect(of(h.events, 'text.delta').filter((e) => e.text.includes('最终结论：全部通过。'))).toHaveLength(1);
  });

  it('Turn 1 结束后在 350ms 轮询前落盘的子代理完成通知，在紧接的新 prompt() 跳游标前同步冲刷结清（无接续公告、bg.alive 归零）', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-preprompt-flush-notify-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childId = '9e000000-0000-4000-8000-000000000001';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        // 长轮询间隔模拟 <350ms 竞态窗口：watcher 定时器在 Turn 2 到来前不会触发
        transcriptPollMs: 60_000,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const callCount = (globalThis.__prePromptFlushCount = (globalThis.__prePromptFlushCount || 0) + 1);
        if (callCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-race-1', title: 'Code Auditor', status: 'in_progress', rawInput: { Prompt: 'race-audit', Role: 'Code Auditor', TypeName: 'self' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-race-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'race-audit', Role: 'Code Auditor', TypeName: 'self' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_SUB', tool_calls: [] }),
          ].join('\\n') + '\\n');
          result(message.id, { stopReason: 'end_turn' });
        } else {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN2_CLEAN' } });
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('派发子代理');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });

    // Turn 1 结束后、watcher 定时器触发前，子代理通知写入磁盘，紧接着外部触发 Turn 2 prompt()
    appendFileSync(
      parentTxFile,
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${childId} content=RACE_SUB_DONE\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8',
    );

    await h.adapter.prompt('紧接发来的下一轮');

    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-race-1').at(-1)).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, text: 'RACE_SUB_DONE' },
    });
    expect(of(h.events, 'background.task.settled').some((e) => e.taskId === 'subagent:sub-race-1' && e.status === 'completed')).toBe(true);
    const terminated = of(h.events, 'background.status').filter((e) => e.change === 'terminated');
    expect(terminated).toHaveLength(1);
    expect(terminated[0]).toMatchObject({ alive: 0, pending: 0, expectContinuation: false });
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'end_turn' });
    expect(of(h.events, 'turn.ended')[1]?.backgroundPending).not.toBe(true);
  });

  it('单回合内同一普通子代理经 send_message 连续 3 轮往返（复刻真实 Turn 9）：原卡落末轮结论与全过程转录，后台账单次净结清', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sameturn-3round-pingpong-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childId = '9f000000-0000-4000-8000-000000000001';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const childLogsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    writeFileSync(
      childTxFile,
      [
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_ROUND_4_AUDIT' },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_ROUND_5_AUDIT' },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_ROUND_6_AUDIT' },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 5_000,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-t9', title: 'Antigravity Final Code Auditor', status: 'in_progress', rawInput: { Prompt: 'audit-9', Role: 'Antigravity Final Code Auditor', TypeName: 'self' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-t9', status: 'completed' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已派发终审子代理。' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'send-r5', kind: 'other', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: '${childId}', Message: 'fix round 4' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'send-r5', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Message sent to "${childId}".' } }] });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n等待第 5 轮。' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'send-r6', kind: 'other', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: '${childId}', Message: 'fix round 5' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'send-r6', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Message sent to "${childId}".' } }] });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n等待第 6 轮。' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n\\n第 6 轮终审已通过。' } });
        fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
          JSON.stringify({ step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
            { name: 'invoke_subagent', args: { Prompt: 'audit-9', Role: 'Antigravity Final Code Auditor', TypeName: 'self' } },
          ] }),
          JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
          JSON.stringify({ step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已派发终审子代理。', tool_calls: [] }),
          JSON.stringify({ step_index: 13, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:40:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_4_REJECT\\n</SYSTEM_MESSAGE>' }),
          JSON.stringify({ step_index: 123, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
            { name: 'send_message', args: { Recipient: '${childId}', Message: 'fix round 4' } },
          ] }),
          JSON.stringify({ step_index: 124, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-27T01:44:00Z\\nMessage sent to "${childId}".' }),
          JSON.stringify({ step_index: 125, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待第 5 轮。', tool_calls: [] }),
          JSON.stringify({ step_index: 127, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:45:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_5_REJECT\\n</SYSTEM_MESSAGE>' }),
          JSON.stringify({ step_index: 143, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
            { name: 'send_message', args: { Recipient: '${childId}', Message: 'fix round 5' } },
          ] }),
          JSON.stringify({ step_index: 144, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-27T01:47:00Z\\nMessage sent to "${childId}".' }),
          JSON.stringify({ step_index: 145, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待第 6 轮。', tool_calls: [] }),
          JSON.stringify({ step_index: 146, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:48:06Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_6_APPROVE\\n</SYSTEM_MESSAGE>' }),
          JSON.stringify({ step_index: 147, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '第 6 轮终审已通过。', tool_calls: [] }),
        ].join('\\n') + '\\n');
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('跑 3 轮同回合审核');

    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]?.backgroundPending).not.toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    const terminated = of(h.events, 'background.status').filter((e) => e.change === 'terminated');
    expect(terminated).toHaveLength(1);

    const lastCard = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-t9').at(-1);
    expect(lastCard).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, text: 'ROUND_6_APPROVE' },
    });
    const transcriptText = (lastCard?.content?.progress?.transcript ?? []).map((t) => t.text ?? '').join('\n');
    expect(transcriptText).toContain('CHILD_ROUND_4_AUDIT');
    expect(transcriptText).toContain('CHILD_ROUND_5_AUDIT');
    expect(transcriptText).toContain('CHILD_ROUND_6_AUDIT');

    // foldMessages 端到端折叠校验：卡片最终展示第 6 轮结论而非停留在第 4 轮
    let messages: UnifiedMessage[] = [];
    for (const ev of h.events) messages = foldMessages(messages, ev);
    const foldedCard = messages.find((m) => m.kind === 'tool_call' && m.toolCallId === 'sub-t9');
    expect(foldedCard?.kind === 'tool_call' && foldedCard.status).toBe('completed');
    expect(foldedCard?.kind === 'tool_call' && foldedCard.content?.text).toBe('ROUND_6_APPROVE');
  });

  it('跨回合 send_message 复醒（ACP 新回合 + 转录投影自醒双路径）：重开原 Turn 1 卡、增量推 Wave 2、不早掉 idle 并按终态完整收口', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-crossturn-reactivate-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childId = '9f100000-0000-4000-8000-000000000001';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const childLogsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    writeFileSync(
      childTxFile,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_W1_WORK' }) + '\n',
      'utf8',
    );

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const callCount = (globalThis.__crossTurnReactivate = (globalThis.__crossTurnReactivate || 0) + 1);
        if (callCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-ct-1', title: 'Code Auditor', status: 'in_progress', rawInput: { Prompt: 'audit-ct', Role: 'Code Auditor', TypeName: 'self' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-ct-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'invoke_subagent', args: { Prompt: 'audit-ct', Role: 'Code Auditor', TypeName: 'self' } },
            ] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'WAIT_W1', tool_calls: [] }),
          ].join('\\n') + '\\n');
          result(message.id, { stopReason: 'end_turn' });
        } else {
          update({ sessionUpdate: 'tool_call', toolCallId: 'send-w2', kind: 'other', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: '${childId}', Message: 'run round 2' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'send-w2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Message sent to "${childId}".' } }] });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已通知子代理进入第 2 轮。' } });
          fs.appendFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
              { name: 'send_message', args: { Recipient: '${childId}', Message: 'run round 2' } },
            ] }),
            JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Message sent to "${childId}".' }),
            JSON.stringify({ step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已通知子代理进入第 2 轮。', tool_calls: [] }),
          ].join('\\n') + '\\n');
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('回合 1 派发');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });

    // Wave 1 通过转录完成 → 原卡落 ROUND_1_REJECT；随后父自醒在转录投影里发 send_message 复醒 Wave 2
    appendFileSync(
      parentTxFile,
      [
        { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:40:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_1_REJECT\n</SYSTEM_MESSAGE>` },
        { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: childId, Message: 'tx-wave-2' } }] },
        { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Message sent to "${childId}".` },
        { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TX_WAITING_W2', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    // 转录投影回合结束后，backgroundPending 必须仍为 true（原卡已重开为 in_progress）
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ backgroundPending: true });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-ct-1').at(-1)).toMatchObject({
      turnId: 1,
      status: 'in_progress',
      content: { background: true, receipt: false, bgTracking: 'live' },
    });

    // Wave 2 子代理增量写入并完成
    appendFileSync(
      childTxFile,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_W2_WORK' }) + '\n',
      'utf8',
    );
    await waitFor(() =>
      of(h.events, 'tool.upsert').some(
        (e) =>
          e.toolCallId === 'sub-ct-1' &&
          e.status === 'in_progress' &&
          (e.content?.progress?.transcript ?? []).some((t) => t.text?.includes('CHILD_W2_WORK')),
      ),
    );
    appendFileSync(
      parentTxFile,
      [
        { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:45:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_2_REJECT\n</SYSTEM_MESSAGE>` },
        { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'TX_DONE_W2', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => of(h.events, 'turn.ended').length === 3);
    expect(of(h.events, 'turn.ended')[2]?.backgroundPending).toBe(false);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });

    // 用户发起新一轮 prompt（ACP 路径 send_message 复醒 Wave 3）
    await h.adapter.prompt('让审核员再查第 3 轮');
    expect(of(h.events, 'turn.ended')[3]).toMatchObject({ backgroundPending: true });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-ct-1').at(-1)).toMatchObject({
      turnId: 1,
      status: 'in_progress',
      content: { background: true, receipt: false, bgTracking: 'live' },
    });

    // Wave 3 子代理完成并最终结清
    appendFileSync(
      childTxFile,
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'CHILD_W3_WORK' }) + '\n',
      'utf8',
    );
    appendFileSync(
      parentTxFile,
      [
        { step_index: 13, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:50:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=ROUND_3_APPROVE\n</SYSTEM_MESSAGE>` },
        { step_index: 14, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ALL_WAVES_APPROVED', tool_calls: [] },
      ].map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => of(h.events, 'turn.ended').length === 5);

    expect(of(h.events, 'turn.ended')[4]?.backgroundPending).toBe(false);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    const finalCard = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-ct-1').at(-1);
    expect(finalCard).toMatchObject({
      turnId: 1,
      status: 'completed',
      content: { background: false, receipt: false, text: 'ROUND_3_APPROVE' },
    });
    const fullTx = (finalCard?.content?.progress?.transcript ?? []).map((t) => t.text ?? '').join('\n');
    expect(fullTx).toContain('CHILD_W1_WORK');
    expect(fullTx).toContain('CHILD_W2_WORK');
    expect(fullTx).toContain('CHILD_W3_WORK');

    let messages: UnifiedMessage[] = [];
    for (const ev of h.events) messages = foldMessages(messages, ev);
    const foldedCards = messages.filter((m) => m.kind === 'tool_call' && m.toolCallId === 'sub-ct-1');
    expect(foldedCards).toHaveLength(1);
    expect(foldedCards[0]?.kind === 'tool_call' && foldedCards[0].status).toBe('completed');
    expect(foldedCards[0]?.kind === 'tool_call' && foldedCards[0].content?.text).toBe('ROUND_3_APPROVE');
  });

  it('同回合 ACP 完成后再经 send_message 重开不被 SettledTools 锁死，且中途 cancel() 净结清 Wave 2 卡与台账', async () => {
    const childId = '9f200000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      adapter: { selfResumedQuietMs: 40, transcriptPollMs: 5_000 },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'sub-reopen-cancel', title: 'Auditor', status: 'in_progress', rawInput: { Prompt: 'audit-cancel', Role: 'Auditor', TypeName: 'self' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-reopen-cancel', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
        update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:40:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=W1_DONE\\n</SYSTEM_MESSAGE>' } });
        // 同回合内已 completed 后由 send_message 重开：SettledTools 不得把状态钳回 completed
        update({ sessionUpdate: 'tool_call', toolCallId: 'send-reopen', kind: 'other', title: 'Run send_message', status: 'in_progress', rawInput: { Recipient: '${childId}', Message: 'recheck' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'send-reopen', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Message sent to "${childId}".' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);

    await h.adapter.start();
    await h.adapter.prompt('同回合重开后取消');

    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 1, pending: 0 });
    const cardFrames = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-reopen-cancel');
    expect(cardFrames.some((e) => e.status === 'completed' && e.content?.text === 'W1_DONE')).toBe(true);
    expect(cardFrames.at(-1)).toMatchObject({
      status: 'in_progress',
      content: { background: true, receipt: false, bgTracking: 'live' },
    });

    await h.adapter.cancel();
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    expect(of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-reopen-cancel').at(-1)).toMatchObject({
      status: 'canceled',
      content: { background: false },
    });
    expect(
      of(h.events, 'background.task.settled').some(
        (e) => e.taskId === 'subagent:sub-reopen-cancel#wave:2' && e.status === 'canceled',
      ),
    ).toBe(true);
  });

  it('无活跃后台任务时新用户 prompt 跳游标前仍冲刷历史子代理的未读 send_message 复醒与终态完成', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-preprompt-drain-'));
    const geminiDir = join(tempRoot, 'gemini');
    const childId = '9f300000-0000-4000-8000-000000000001';
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const childLogsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    writeFileSync(
      childTxFile,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'PRE_W1_STEP' }) + '\n',
      'utf8',
    );

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 5_000,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 400,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        const callCount = (globalThis.__prePromptDrain = (globalThis.__prePromptDrain || 0) + 1);
        if (callCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'sub-pre-1', title: 'PrePrompt Auditor', status: 'in_progress', rawInput: { Prompt: 'audit-pre', Role: 'Auditor', TypeName: 'self' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-pre-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:40:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=W1_PRE_DONE\\n</SYSTEM_MESSAGE>' } });
          fs.writeFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit-pre', Role: 'Auditor', TypeName: 'self' } }] }),
            JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
            JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-27T01:40:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=W1_PRE_DONE\\n</SYSTEM_MESSAGE>' }),
            JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'W1_ACK', tool_calls: [] }),
          ].join('\\n') + '\\n');
          result(message.id, { stopReason: 'end_turn' });
        } else {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NEXT_USER_TURN' } });
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('Wave 1');
    expect(of(h.events, 'turn.ended')[0]?.backgroundPending).not.toBe(true);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });

    // Wave 1 已彻底结清且 hasBackgroundWork() === false；在用户下一轮 prompt() 前往父转录追加未读 Wave 2 send_message + 完成通知
    appendFileSync(
      childTxFile,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen', content: 'PRE_W2_STEP' }) + '\n',
      'utf8',
    );
    appendFileSync(
      parentTxFile,
      [
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: childId, Message: 'pre-prompt wave2' } }] }),
        JSON.stringify({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Message sent to "${childId}".` }),
        JSON.stringify({ step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:42:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=W2_PRE_DONE\n</SYSTEM_MESSAGE>` }),
        JSON.stringify({ step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'W2_ACK', tool_calls: [] }),
      ].join('\n') + '\n',
      'utf8',
    );

    await h.adapter.prompt('新一轮用户提问');

    const finalCard = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'sub-pre-1').at(-1);
    expect(finalCard).toMatchObject({
      status: 'completed',
      content: {
        text: 'W2_PRE_DONE',
        subagent: { wave: 2 },
      },
    });
    const preTx = (finalCard?.content?.progress?.transcript ?? []).map((t) => t.text ?? '').join('\n');
    expect(preTx).toContain('PRE_W1_STEP');
    expect(preTx).toContain('PRE_W2_STEP');
  });

  it('重启 hydrateSubagents 恢复全局 turnId=2 卡片后再发 Wave 2，经 withSessionTurnId 不得二次叠加 turnIdBase 也不得触发 activity-after-idle', async () => {
    const childId = '9f400000-0000-4000-8000-000000000001';
    const turnIdBase = new Map<string, number>([['s-hyd-turn', 2]]);
    const maxSessionTurnId = new Map<string, number>([['s-hyd-turn', 2]]);
    const usageCoord = new SessionUsageRuntimeCoordinator(
      makeUsageRuntimeHostStub({
        turnIdBase,
        maxSessionTurnId,
      }),
    );
    const ledger = createInvariantLedger({ engine: 'antigravity' });
    const mappedEvents: EngineEvent[] = [];
    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 5_000,
        selfResumedQuietMs: 40,
      },
      eventSink: (ev) => {
        const mapped = usageCoord.withSessionTurnId('s-hyd-turn', ev);
        mappedEvents.push(mapped);
        ledger.observe('s-hyd-turn', mapped);
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'send-w2-hyd', kind: 'other', title: 'Run send_message', status: 'completed', rawInput: { Recipient: '${childId}', Message: 'Wave 2 continue' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DISPATCHED_W2' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-28T02:15:00Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=W2_HYD_DONE\\n</SYSTEM_MESSAGE>' } }), 20);
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HYD_W2_CONTINUED' } }), 35);
      `,
    });
    cleanups.push(h.cleanup);

    // 从上一进程（turnId = 2）水合已结清子代理卡
    h.adapter.hydrateSubagents([
      {
        kind: 'tool_call',
        id: 'msg-hyd-turn-2',
        turnId: 2,
        toolCallId: 'call-hyd-turn-2',
        toolName: 'invoke_subagent',
        toolKind: 'task',
        title: 'Hydrated Turn Auditor',
        status: 'completed',
        createdAt: 100,
        content: {
          text: 'W1_OLD',
          taskPrompt: 'audit v1',
          subagent: { transcriptIds: [childId], model: 'gemini-4-hydrogen', modelSource: 'engine' },
        },
      } as UnifiedMessage,
    ]);

    await h.adapter.start();
    await h.adapter.prompt('继续该子代理');
    await waitFor(
      () =>
        mappedEvents.some(
          (e) =>
            e.type === 'tool.upsert' &&
            e.toolCallId === 'call-hyd-turn-2' &&
            e.status === 'completed' &&
            e.content?.subagent?.wave === 2,
        ) &&
        mappedEvents.some((e) => e.type === 'text.delta' && e.text.includes('HYD_W2_CONTINUED')),
      4000,
    );

    const hydratedMappedUpserts = mappedEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'call-hyd-turn-2',
    );
    expect(hydratedMappedUpserts.length).toBeGreaterThanOrEqual(2);
    // 新适配器局部 turnId=1 + turnIdBase=2 = 3；绝不得因水合旧全局 turnId=2 被二次叠加成 4；
    // 随后自起续跑回合占局部 turnId=2 → 全局 maxSessionTurnId=4，全程零台账违规。
    expect(hydratedMappedUpserts.every((e) => e.turnId === 3)).toBe(true);
    expect(mappedEvents.filter((e) => e.type === 'turn.started').map((e) => e.turnId)).toEqual([3, 4]);
    expect(maxSessionTurnId.get('s-hyd-turn')).toBe(4);
    expect(ledger.violations('s-hyd-turn')).toEqual([]);
  });

  it('活跃 ACP 回合内子代理 SYSTEM_MESSAGE 落盘即收口卡片与背景徽标（expectContinuation=false），回合结束不重复结算', async () => {
    const childId = '56000000-0000-4000-8000-000000000001';
    const tempRoot = mkdtempSync(join(tmpdir(), 'agy-subagent-active-settle-'));
    const geminiDir = join(tempRoot, '.gemini');
    const parentLogsDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'logs');
    const childLogsDir = join(geminiDir, 'antigravity-cli', 'brain', childId, '.system_generated', 'logs');
    mkdirSync(parentLogsDir, { recursive: true });
    mkdirSync(childLogsDir, { recursive: true });
    const parentTxFile = join(parentLogsDir, 'transcript_full.jsonl');
    const childTxFile = join(childLogsDir, 'transcript_full.jsonl');
    writeFileSync(parentTxFile, '', 'utf8');
    writeFileSync(
      childTxFile,
      [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-helium-xhigh',
          content: 'done auditing',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const h = createAntigravityHarness({
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        selfResumedQuietMs: 40,
        subagentDispatchBindTimeoutMs: 120,
        acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
      },
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-r4-a', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit-r4', Role: 'Round 4 Code Auditor A', TypeName: 'research' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-r4-a', status: 'completed', rawOutput: [{ conversationId: '${childId}' }] });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(parentTxFile)}, [
            JSON.stringify({ step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'audit-r4', Role: 'Round 4 Code Auditor A', TypeName: 'research' } }] }),
            JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' }),
            JSON.stringify({ step_index: 12, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-26T06:14:04Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=round-4-report\\n</SYSTEM_MESSAGE>' }),
          ].join('\\n') + '\\n');
        }, 25);
        setTimeout(() => {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ROUND4_CONTINUED' } });
          result(message.id, { stopReason: 'end_turn' });
        }, 260);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    const promptDone = h.adapter.prompt('执行 Round 4 复审');

    // 回合尚未 end_turn 时，子代理卡必须已转为 completed、清掉 background 徽标，且账本无悬空 pending
    await waitFor(
      () =>
        of(h.events, 'tool.upsert').some(
          (e) =>
            e.toolCallId === 'task-r4-a' &&
            e.status === 'completed' &&
            e.content?.background === false &&
            e.content?.text === 'round-4-report',
        ),
      2_000,
    );
    expect(of(h.events, 'turn.ended')).toHaveLength(0);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    const completedCountBeforeEnd = of(h.events, 'tool.upsert').filter(
      (e) => e.toolCallId === 'task-r4-a' && e.status === 'completed',
    ).length;
    expect(completedCountBeforeEnd).toBe(1);

    await promptDone;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended').at(-1)?.backgroundPending ?? false).toBe(false);
    expect(of(h.events, 'background.status').at(-1)).toMatchObject({ alive: 0, pending: 0 });
    expect(
      of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 'task-r4-a' && e.status === 'completed'),
    ).toHaveLength(1);
  });
});
