import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import { buildStream, foldFinishedTurns } from '@shared/turnFold';
import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { createInvariantLedger, type TurnInvariantViolation } from '../turnInvariantLedger';
import { antigravityAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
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
      expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({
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
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message] sender=' + childId + ' content=result-' + index } }), 15 + sequence * 15);
        }
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } }), 90);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('并发派五个子代理');
    const latestCard = (id: string) => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === id).at(-1);
    for (let index = 0; index < children.length; index += 1) {
      expect(latestCard(`task-${index}`)).toMatchObject({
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
    expect(req).toMatchObject({ requestId: 'elicitation-1:0', isQuestion: true });

    h.adapter.answerPermission(req.requestId, 'continue');
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'turn.ended')[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    expect(of(h.events, 'text.delta').some((e) => e.text.includes('"q0":"continue"'))).toBe(true);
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
});
