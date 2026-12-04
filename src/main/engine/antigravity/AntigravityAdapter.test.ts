import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, EngineEventEnvelope, UnifiedMessage } from '@shared/types';

import { ApprovalTracker } from '../../remote/approvalTracker';
import { compatAudit } from '../compatAudit';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { EngineSessionPipeline } from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { persistAskUserAnswer } from '../session/askUserPatch';
import { TurnWatchdog } from '../turnWatchdog';
import type { AntigravityAdapterOptions } from './AntigravityAdapter';
import {
  forgetAntigravityCatalog,
  getAntigravityCatalog,
  getAntigravityCatalogTier,
} from './antigravityCatalog';
import { antigravityAdapterSeam, makeTestSessionMeta } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import {
  createAntigravityHarness,
  waitFor,
  type AntigravityHarnessOptions,
} from './fixtures/fakeAgent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

type HarnessOptions = AntigravityHarnessOptions & Partial<AntigravityAdapterOptions>;

function harness(options: HarnessOptions) {
  const { promptHandler, responseHandler, loadError, replayOnLoad, omitMode, usageOnConfigChange, adapter, ...adapterOptions } = options;
  const h = createAntigravityHarness({
    promptHandler,
    responseHandler,
    loadError,
    replayOnLoad,
    omitMode,
    usageOnConfigChange,
    adapter: { ...adapterOptions, ...adapter },
  });
  cleanups.push(h.cleanup);
  return h;
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);



describe('AntigravityAdapter（真实 ACP stdio fake agent）', () => {
  it('start/prompt：模型/模式/命令/文本/工具/逐回合用量完整投影', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact now' }, { name: 'goal', description: 'Run a goal' }] });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_OK' } });
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THINK_OK' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', kind: 'execute', title: 'echo ok', status: 'in_progress', rawInput: { CommandLine: 'echo ok' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', kind: 'execute', title: 'echo ok', status: 'completed', rawOutput: { output: 'ok\\n', exitCode: 0 } });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 20, cachedWriteTokens: 0, totalTokens: 127 } });
      `,
    });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    await h.adapter.commandsReady;
    await h.adapter.prompt('hello');
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('gemini-4-argon');
    expect(of(h.events, 'modes.update').at(-1)).toMatchObject({ current: 'default', available: ['default', 'auto', 'yolo'], planMode: false });
    expect(of(h.events, 'commands.update').at(-1)?.commands.map((command) => command.name)).toEqual(['compact', 'goal']);
    expect(of(h.events, 'text.delta').map((event) => event.text).join('')).toBe('AGY_OK');
    expect(of(h.events, 'thinking.delta').map((event) => event.text).join('')).toBe('THINK_OK');
    expect(of(h.events, 'tool.upsert').at(-1)).toMatchObject({ toolCallId: 'call-1', toolKind: 'execute', status: 'completed', content: { command: 'echo ok', exitCode: 0 } });
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'end_turn', usage: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 7, totalTokens: 127, contextUsed: 100 } });
  });

  it('★ 回合收尾事件顺序：usage.update → error → turn.ended → session.status(idle)，且 idle 后无帧', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL' } });
        result(message.id, { stopReason: 'max_tokens', usage: { inputTokens: 100, outputTokens: 7, totalTokens: 107 } });
      `,
    });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    await h.adapter.commandsReady;
    await h.adapter.prompt('hello');

    const types = h.events.map((event) => event.type);
    const idx = (type: EngineEvent['type']): number => types.lastIndexOf(type);
    // 顺序是编排契约：先用量广播（窗口环/手机胶囊），再错误卡，再回合终态，最后 idle。
    expect(idx('error'), 'max_tokens 必须产出 error 事件').toBeGreaterThan(-1);
    expect(idx('usage.update')).toBeGreaterThan(-1);
    expect(idx('usage.update')).toBeLessThan(idx('error'));
    expect(idx('error')).toBeLessThan(idx('turn.ended'));
    expect(idx('turn.ended')).toBeLessThan(idx('session.status'));
    expect(h.events.filter((event) => event.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
    // idle 之后不得再有任何事件（终态之后再发帧 = 渲染层会二次收尾）。
    const idleAt = types.lastIndexOf('session.status');
    expect(h.events.slice(idleAt + 1)).toEqual([]);
    expect(h.events[idleAt]).toMatchObject({ type: 'session.status', status: 'idle' });
  });

  /** 各 stopReason 的期望终态：一条 turn.ended、一条 idle（且 idle 是最后一帧）。 */
  const STOP_TABLE = [
    { raw: 'end_turn', expected: 'end_turn', expectError: false },
    { raw: 'cancelled', expected: 'cancelled', expectError: false },
    { raw: 'max_tokens', expected: 'error', expectError: true },
    { raw: 'max_turn_requests', expected: 'error', expectError: true },
    { raw: 'refusal', expected: 'error', expectError: true },
    { raw: 'some_future_reason', expected: 'error', expectError: true },
  ] as const;

  for (const row of STOP_TABLE) {
    it(`★ 生命周期表：stopReason=${row.raw} → 唯一 turn.ended(${row.expected}) + 唯一 idle 收尾`, async () => {
      const h = harness({
        promptHandler: `
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL' } });
          result(message.id, { stopReason: '${row.raw}', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
        `,
      });
      await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
      await h.adapter.commandsReady;
      await h.adapter.prompt('hello');

      // 只看**本回合**（start 期间也会发一次 idle，不属于回合收尾）。
      const turnStart = h.events.map((event) => event.type).lastIndexOf('turn.started');
      expect(turnStart, 'prompt 必须开一个回合').toBeGreaterThan(-1);
      const turnEvents = h.events.slice(turnStart);
      const ended = turnEvents.filter((event) => event.type === 'turn.ended');
      expect(ended, '每个回合必须恰好一条 turn.ended').toHaveLength(1);
      expect(ended[0]!.stopReason).toBe(row.expected);
      const errors = turnEvents.filter((event) => event.type === 'error');
      expect(errors.length, row.expectError ? '该 stopReason 必须有 error 帧' : '该 stopReason 不得有 error 帧').toBe(
        row.expectError ? 1 : 0,
      );
      const idle = turnEvents.filter((event) => event.type === 'session.status' && event.status === 'idle');
      expect(idle, '回合收尾必须恰好一条 idle').toHaveLength(1);
      expect(turnEvents.at(-1), 'idle 必须是回合最后一帧').toMatchObject({ type: 'session.status', status: 'idle' });
      // 终态之后不得再有任何帧（二次收尾）。
      const idleAt = turnEvents.findIndex((event) => event.type === 'session.status' && event.status === 'idle');
      expect(turnEvents.slice(idleAt + 1)).toEqual([]);
    });
  }

  it('普通 execute 的标题含 subagent 不升级 task，ACP 两路同文输出只落一份', async () => {
    const command = 'cd /home/user/ai-agent/cyberslots && grep -rln "subagent" src/main/engine/kimi* | head -30';
    const output = 'Command exited with code 0.\n\nCommand output:\nsrc/main/engine/kimi/KimiKapAdapter.ts';
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-shell', kind: 'execute', title: ${JSON.stringify(command)}, status: 'in_progress', rawInput: { CommandLine: ${JSON.stringify(command)} } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-shell', kind: 'execute', title: ${JSON.stringify(command)}, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: ${JSON.stringify(output)} } }], rawOutput: { output: ${JSON.stringify(output)}, exitCode: 0 } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-agent', kind: 'other', title: 'Delegate exploration', status: 'completed', rawInput: { name: 'invoke_subagent', subagent_type: 'explore', prompt: 'inspect' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('inspect');
    const shell = of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'call-shell').at(-1);
    expect(shell).toMatchObject({ toolKind: 'execute', status: 'completed', content: { command, text: output, exitCode: 0 } });
    expect(shell?.content?.text?.match(/Command exited with code 0/g)).toHaveLength(1);
    expect(of(h.events, 'tool.upsert').find((event) => event.toolCallId === 'call-agent')).toMatchObject({ toolKind: 'task' });
  });

  it('permission：审批卡应答 selected，工具终态与回合只结算一次', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-permission', kind: 'execute', title: 'git status', status: 'in_progress', rawInput: { CommandLine: 'git status' } });
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: 'call-permission', kind: 'execute', title: 'git status', status: 'pending', rawInput: { CommandLine: 'git status' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      `,
      responseHandler: `
        if (message.id === 77 && message.result) {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-permission', status: 'completed', rawOutput: { output: 'ok', exitCode: 0 } });
          result(lastPromptId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('run git status');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    expect(of(h.events, 'permission.request')[0]).toMatchObject({ requestId: 'call-permission', isQuestion: false, body: 'git status' });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('awaiting');
    h.adapter.answerPermission('call-permission', 'allow');
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('running');
    await turn;
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
    const response = h.requests().find((message) => message.id === 77 && message.result);
    expect(response?.result).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(of(h.events, 'tool.upsert').at(-1)?.status).toBe('completed');
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
  });

  it('cancel：先撤挂起审批，再发 session/cancel 并以 cancelled 收尾', async () => {
    const h = harness({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: 'call-permission', title: 'write', status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
      `,
      responseHandler: `
        if (message.id === 77 && message.result?.outcome?.outcome === 'cancelled') {
          result(lastPromptId, { stopReason: 'cancelled' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('wait for approval');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    await h.adapter.cancel();
    await turn;
    expect(h.requests().some((message) => message.method === 'session/cancel')).toBe(true);
    expect(of(h.events, 'permission.resolved').at(-1)?.requestId).toBe('call-permission');
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('cancelled');
  });

  it('elicitation：多问流程支持选项、回退和自由文本原文', async () => {
    const h = harness({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 88, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Configure the task', requestedSchema: { type: 'object', title: 'Task settings', properties: { mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe'] }, note: { type: 'string', title: 'Instructions', description: 'Free-form notes' } }, required: ['mode', 'note'] } } });
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('ask me');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0).toMatchObject({ isQuestion: true });
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    const flowId = req0.requestId.slice(0, -2);
    h.adapter.answerPermission(req0.requestId, 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    expect(of(h.events, 'permission.request')[1]).toMatchObject({ requestId: `${flowId}:1`, isQuestion: true });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('awaiting');
    h.adapter.answerPermission(`${flowId}:1`, '__back__');
    await waitFor(() => of(h.events, 'permission.request').length === 3);
    expect(of(h.events, 'permission.request')[2]).toMatchObject({ requestId: req0.requestId, reopen: true });
    h.adapter.answerPermission(req0.requestId, 'fast');
    await waitFor(() => of(h.events, 'permission.request').length === 4);
    expect(of(h.events, 'permission.request')[3]).toMatchObject({ requestId: `${flowId}:1`, reopen: true });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('awaiting');
    h.adapter.answerPermission(`${flowId}:1`, undefined, '  keep spacing  ');
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('running');
    await turn;
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
    const response = h.requests().find((message) => message.id === 88 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { mode: 'fast', note: '  keep spacing  ' } });
  });

  it('elicitation：无伴生 otherKey 的严格枚举字段 allowFreeText=false，提交自由文本本地拒收（不发 cancel、不推进下标），随后选合法项正常完成', async () => {
    const h = harness({
      promptHandler: `
        send({
          jsonrpc: '2.0',
          id: 89,
          method: 'elicitation/create',
          params: {
            sessionId: state.sessionId,
            mode: 'form',
            message: 'Strict choice',
            requestedSchema: {
              type: 'object',
              title: 'Settings',
              properties: {
                mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe'] }
              },
              required: ['mode']
            }
          }
        });
      `,
      responseHandler: `
        if (message.id === 89 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('strict ask');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0).toMatchObject({
      isQuestion: true,
      allowFreeText: false,
    });
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    expect(() => h.adapter.answerPermission(req0.requestId, undefined, 'custom-mode')).toThrow(
      /不支持自由文本|free-text/i,
    );
    expect(of(h.events, 'permission.resolved')).toHaveLength(0);
    expect(h.requests().find((message) => message.id === 89 && message.result)).toBeUndefined();

    // 随后选合法枚举项 safe 正常完成
    h.adapter.answerPermission(req0.requestId, 'safe');
    await turn;
    const response = h.requests().find((message) => message.id === 89 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { mode: 'safe' } });
  });

  it('elicitation：multiSelect 多选卡与数组答案回包', async () => {
    const h = harness({
      promptHandler: `
        const schema = {
          type: 'object',
          title: 'Capabilities',
          properties: {
            tags: {
              type: 'array',
              title: 'Tags',
              items: { type: 'string', enum: ['fast', 'safe'] }
            }
          },
          required: ['tags']
        };
        send({ jsonrpc: '2.0', id: 88, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Choose capabilities', requestedSchema: schema } });
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('ask multi');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0).toMatchObject({ isQuestion: true, multiSelect: true });
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    h.adapter.answerPermission(req0.requestId, ['fast', 'safe']);
    await turn;
    expect(of(h.events, 'permission.resolved')[0]?.optionId).toEqual(['fast', 'safe']);
    const response = h.requests().find((message) => message.id === 88 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { tags: ['fast', 'safe'] } });
  });

  it('elicitation：已收卡旧题的迟到作答幂等丢弃，不落到当前题', async () => {
    const h = harness({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 90, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Configure', requestedSchema: { type: 'object', title: 'T', properties: { mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe'] }, note: { type: 'string', title: 'Note' } }, required: ['mode', 'note'] } } });
      `,
      responseHandler: `
        if (message.id === 90 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('ask me');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    const flowId = req0.requestId.slice(0, -2);
    h.adapter.answerPermission(req0.requestId, 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    const req1 = of(h.events, 'permission.request')[1]!;
    expect(req1.requestId).toBe(`${flowId}:1`);
    // 旧卡 :0 已收卡；重复提交只能被幂等丢弃 —— 不得改写当前题（:1）或多发 resolved。
    h.adapter.answerPermission(req0.requestId, 'fast');
    expect(of(h.events, 'permission.resolved')).toHaveLength(1);
    expect(of(h.events, 'permission.request')).toHaveLength(2);
    h.adapter.answerPermission(req1.requestId, undefined, 'note');
    await turn;
    const response = h.requests().find((message) => message.id === 90 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { mode: 'safe', note: 'note' } });
  });

  it('契约 326：重建适配器实例后再次 elicitation 不撞号，ApprovalTracker 照常弹卡且历史 ask_user 回显卡不被覆盖', async () => {
    const meta = makeTestSessionMeta('agy-recreate', 'antigravity', { archived: false, sidechat: false });
    const liveTracker = new ApprovalTracker();
    let messages: UnifiedMessage[] = [];
    let tick = 0;

    const consumeEvents = (events: EngineEvent[], startIndex: number, trackers: ApprovalTracker[]): number => {
      for (let i = startIndex; i < events.length; i += 1) {
        const ev = events[i]!;
        messages = foldMessages(messages, ev, { now: () => 1_700_000_000_000 + (++tick) * 100 });
        const env = { sessionId: meta.id, ts: Date.now(), event: ev } as EngineEventEnvelope;
        for (const t of trackers) {
          if (ev.type === 'permission.request') t.add(meta, env);
          else if (ev.type === 'permission.resolved') t.remove(meta.id, ev.requestId);
        }
      }
      return events.length;
    };

    const patchMessage = (messageId: string, updater: (m: UnifiedMessage) => UnifiedMessage): void => {
      messages = messages.map((m) => (m.id === messageId ? updater(m) : m));
    };

    const makeQuestionHarness = (rpcId: number, questionTitle: string) =>
      harness({
        promptHandler: `
          send({
            jsonrpc: '2.0',
            id: ${rpcId},
            method: 'elicitation/create',
            params: {
              sessionId: state.sessionId,
              toolCallId: 'call-ask-${rpcId}',
              mode: 'form',
              message: ${JSON.stringify(questionTitle)},
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: ${JSON.stringify(questionTitle)},
                    oneOf: [{ const: '1', title: 'Option 1' }],
                  },
                  q1_other: {
                    type: 'string',
                    title: 'Other',
                    description: 'Optional free-form answer to: ' + ${JSON.stringify(questionTitle)},
                  },
                },
                required: ['q1'],
              },
            },
          });
        `,
        responseHandler: `
          if (message.id === ${rpcId} && message.result) {
            result(lastPromptId, { stopReason: 'end_turn' });
            continue;
          }
        `,
      });

    // 实例 1：Turn 1 提问并作答，在 liveTracker.recentlyResolved 与 messages 中留档
    const h1 = makeQuestionHarness(101, 'First question?');
    await h1.adapter.start();
    const turn1 = h1.adapter.prompt('first');
    await waitFor(() => of(h1.events, 'permission.request').length === 1);
    let cursor1 = consumeEvents(h1.events, 0, [liveTracker]);
    const req1 = of(h1.events, 'permission.request')[0]!;
    expect(req1.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    expect(liveTracker.list().map((c) => c.requestId)).toEqual([req1.requestId]);

    h1.adapter.answerPermission(req1.requestId, '1', 'first note');
    await turn1;
    cursor1 = consumeEvents(h1.events, cursor1, [liveTracker]);
    persistAskUserAnswer(messages, patchMessage, req1.requestId, '1', 'first note');

    expect(liveTracker.list()).toHaveLength(0);
    const firstAskBefore = messages.find((m) => m.kind === 'ask_user' && m.requestId === req1.requestId);
    expect(firstAskBefore).toMatchObject({ answeredOptionId: '1', answeredNote: 'first note' });
    const firstResolvedAt = firstAskBefore?.kind === 'ask_user' ? firstAskBefore.resolvedAt : undefined;
    expect(firstResolvedAt).toBeTypeOf('number');
    await h1.cleanup();

    // 实例 2：模拟 ACP 崩溃重启 / 应用重启后重建适配器，再次提问
    const restartedTracker = new ApprovalTracker();
    const h2 = makeQuestionHarness(102, 'Second question?');
    await h2.adapter.start();
    const turn2 = h2.adapter.prompt('second');
    await waitFor(() => of(h2.events, 'permission.request').length === 1);
    const req2 = of(h2.events, 'permission.request')[0]!;
    expect(req2.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    expect(req2.requestId).not.toBe(req1.requestId);

    let cursor2 = consumeEvents(h2.events, 0, [liveTracker, restartedTracker]);
    // 1) 同进程重建（liveTracker.recentlyResolved 仍在）：必须正常弹出新卡
    expect(liveTracker.list().map((c) => c.requestId)).toEqual([req2.requestId]);
    // 2) 重启后新进程（restartedTracker）：同样正常弹出新卡
    expect(restartedTracker.list().map((c) => c.requestId)).toEqual([req2.requestId]);
    // 3) 折叠流中产生第二张独立 ask_user 卡
    expect(messages.filter((m) => m.kind === 'ask_user')).toHaveLength(2);

    h2.adapter.answerPermission(req2.requestId, undefined, 'second note');
    await turn2;
    cursor2 = consumeEvents(h2.events, cursor2, [liveTracker, restartedTracker]);
    persistAskUserAnswer(messages, patchMessage, req2.requestId, undefined, 'second note');

    const askCards = messages.filter(
      (m): m is Extract<UnifiedMessage, { kind: 'ask_user' }> => m.kind === 'ask_user',
    );
    expect(askCards).toHaveLength(2);
    expect(askCards[0]).toMatchObject({
      requestId: req1.requestId,
      answeredOptionId: '1',
      answeredNote: 'first note',
      resolvedAt: firstResolvedAt,
    });
    expect(askCards[1]).toMatchObject({
      requestId: req2.requestId,
      answeredOptionId: '__note__',
      answeredNote: 'second note',
    });
    expect(askCards[1]?.resolvedAt).toBeTypeOf('number');
  });

  it('自起接续：prompt 已 end_turn 后 agy 被后台任务唤醒继续推送，适配器接管为合成回合并可审批', async () => {
    const h = harness({
      selfResumedQuietMs: 60,
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '请稍候' } });
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call', toolCallId: 'resumed-read', kind: 'read', title: 'File a.ts', status: 'in_progress', rawInput: {} });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'resumed-read', status: 'completed', rawOutput: {} });
          send({ jsonrpc: '2.0', id: 88, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: 'resumed-edit', kind: 'edit', title: 'edit a.ts', status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
        }, 20);
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '接续完成' } });
          continue;
        }
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('run typecheck in background');
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    // 合成回合：新 turnId 的 turn.started + running，审批没有被「回合外」取消。
    expect(of(h.events, 'turn.started').map((event) => event.turnId)).toEqual([1, 2]);
    expect(of(h.events, 'permission.request')[0]).toMatchObject({ requestId: 'resumed-edit', turnId: 2 });
    expect(of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'resumed-read').at(-1)).toMatchObject({ turnId: 2, status: 'completed' });
    h.adapter.answerPermission('resumed-edit', 'allow');
    await waitFor(() => of(h.events, 'text.delta').some((event) => event.text === '接续完成'));
    expect(h.requests().find((message) => message.id === 88 && message.result)?.result).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } });
    // 静默 + 无在途工具/审批 → 收口并回到 idle。
    await waitFor(() => of(h.events, 'turn.ended').length === 2);
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ turnId: 2, stopReason: 'background', backgroundKind: 'task', backgroundPending: false });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
  });

  it('自起接续：有在途工具时不因静默收口；用户新 prompt 先收口合成回合再起新回合', async () => {
    const h = harness({
      selfResumedQuietMs: 40,
      promptHandler: `
        if (promptCount === 1) {
          result(message.id, { stopReason: 'end_turn' });
          setTimeout(() => update({ sessionUpdate: 'tool_call', toolCallId: 'long-cmd', kind: 'execute', title: 'sleep 100', status: 'in_progress', rawInput: { CommandLine: 'sleep 100' } }), 10);
          continue;
        }
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('first');
    await waitFor(() => of(h.events, 'turn.started').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    await h.adapter.prompt('second');
    expect(of(h.events, 'turn.ended').map((event) => event.turnId)).toEqual([1, 2, 3]);
    expect(of(h.events, 'turn.started').map((event) => event.turnId)).toEqual([1, 2, 3]);
  });

  it('自起接续：配置/用量类元信息帧不触发合成回合', async () => {
    const h = harness({
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'usage_update', used: 10, size: 100 }), 10);
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('hi');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(of(h.events, 'turn.started')).toHaveLength(1);
  });

  it('setModel：切模型后优先走 session/resume 重新携带 systemPrompt，不触发 session/load 历史回放', async () => {
    const h = harness({
      systemPrompt: 'Always answer SYSTEM_APPEND_OK',
      replayOnLoad: true,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await h.adapter.start();
    await h.adapter.setModel('gemini-3.8-flash-low');
    const resumes = h.requests().filter((message) => message.method === 'session/resume');
    const loads = h.requests().filter((message) => message.method === 'session/load');
    expect(resumes).toHaveLength(1);
    expect(loads).toHaveLength(0);
    expect(resumes[0]?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: { append: 'Always answer SYSTEM_APPEND_OK' } } } });
    expect(of(h.events, 'text.delta')).toHaveLength(0);
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('gemini-3.8-flash');
  });

  it('setModel：不支持 session/resume 时退回 session/load，仍携带 systemPrompt 且等待异步重放安静后才跑后续 prompt', async () => {
    const h = harness({
      adapter: { replayQuietMs: { initialQuietMs: 80, activeQuietMs: 120, maxSettleMs: 800 } },
      systemPrompt: 'Always answer FALLBACK_LOAD_OK',
      responseHandler: `
        if (message.method === 'initialize') {
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
            authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
          });
          continue;
        }
        if (message.method === 'session/load') {
          result(message.id, { configOptions: state.configOptions });
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DELAYED_LOAD_REPLAY' } }), 15);
          continue;
        }
      `,
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CLEAN_ANSWER' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.setModel('gemini-3.8-flash-low');
    await h.adapter.prompt('hi');
    const loads = h.requests().filter((message) => message.method === 'session/load');
    expect(loads).toHaveLength(1);
    expect(loads[0]?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: { append: 'Always answer FALLBACK_LOAD_OK' } } } });
    expect(of(h.events, 'text.delta').map((e) => e.text).join('')).toBe('CLEAN_ANSWER');
  });

  it('setModel：回合进行中切模型不发送 session/resume 或 session/load，不中断执行且不吞流，待闲置后下一回合前再同步 systemPrompt', async () => {
    const h = harness({
      systemPrompt: 'Always answer DEFERRED_SYSTEM_APPEND_OK',
      replayOnLoad: true,
      responseHandler: `
        if (message.method === 'session/resume' || message.method === 'session/load') {
          if (state.activePromptId !== null && state.activePromptId !== undefined) {
            const cancelledId = state.activePromptId;
            state.activePromptId = null;
            result(cancelledId, { stopReason: 'cancelled' });
          }
        }
        if (message.method === 'session/set_model') {
          for (const option of state.configOptions) if (option.id === 'model') option.currentValue = message.params.modelId;
          update({ sessionUpdate: 'config_option_update', configOptions: state.configOptions });
          result(message.id, {});
          if (state.activePromptId !== null && state.activePromptId !== undefined) {
            const promptId = state.activePromptId;
            setTimeout(() => {
              if (state.activePromptId !== promptId) return;
              update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_SWITCH' } });
              state.activePromptId = null;
              result(promptId, { stopReason: 'end_turn' });
            }, 15);
          }
          continue;
        }
      `,
      promptHandler: `
        if (promptCount === 1) {
          state.activePromptId = message.id;
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BEFORE_SWITCH_' } });
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN_' + promptCount } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    const prompt1 = h.adapter.prompt('first turn');
    await waitFor(() => of(h.events, 'text.delta').some((event) => event.text === 'BEFORE_SWITCH_'));
    await h.adapter.setModel('gemini-3.8-flash');
    await prompt1;

    expect(h.requests().filter((message) => message.method === 'session/set_model')).toHaveLength(1);
    expect(h.requests().filter((message) => message.method === 'session/resume')).toHaveLength(0);
    expect(h.requests().filter((message) => message.method === 'session/load')).toHaveLength(0);
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ turnId: 1, stopReason: 'end_turn' });
    expect(of(h.events, 'text.delta').map((event) => event.text).join('')).toBe('BEFORE_SWITCH_AFTER_SWITCH');
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('gemini-3.8-flash');

    await h.adapter.prompt('second turn');
    const resumesAfterIdlePrompt = h.requests().filter((message) => message.method === 'session/resume');
    expect(resumesAfterIdlePrompt).toHaveLength(1);
    expect(resumesAfterIdlePrompt[0]?.params).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: 'Always answer DEFERRED_SYSTEM_APPEND_OK' } } },
    });

    await h.adapter.prompt('third turn');
    expect(h.requests().filter((message) => message.method === 'session/resume')).toHaveLength(1);
    expect(of(h.events, 'text.delta').map((event) => event.text).join('')).toBe('BEFORE_SWITCH_AFTER_SWITCHTURN_2TURN_3');
  });

  it('setModel：后台任务未结束前切模型及后续插队 prompt 均不发送 session/resume 误杀后台，待后台完成后再同步 systemPrompt', async () => {
    const childId = 'b8d9a1c2-4f3e-4b2a-9d1c-1234567890ab';
    const completion = `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-12T18:23:05Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=bg-done`;
    const h = harness({
      adapter: { selfResumedQuietMs: 40 },
      systemPrompt: 'Keep background work alive',
      responseHandler: `
        if (message.method === 'session/resume' || message.method === 'session/load') {
          state.killedBackground = Boolean(state.backgroundPending);
        }
        if (message.method === 'session/set_model') {
          for (const option of state.configOptions) if (option.id === 'model') option.currentValue = message.params.modelId;
          update({ sessionUpdate: 'config_option_update', configOptions: state.configOptions });
          result(message.id, {});
          continue;
        }
      `,
      promptHandler: `
        if (promptCount === 1) {
          state.backgroundPending = true;
          update({ sessionUpdate: 'tool_call', toolCallId: 'task-bg', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'audit', Role: 'Auditor', TypeName: 'research' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-bg', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\\n{\\n  "conversationId": "${childId}"\\n}' } }] });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        if (promptCount === 2) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MID_BG_TURN' } });
          result(message.id, { stopReason: 'end_turn' });
          setTimeout(() => {
            if (state.killedBackground) return;
            state.backgroundPending = false;
            update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: ${JSON.stringify(completion)} } });
            setTimeout(() => {
              update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BG_CONTINUED' } });
            }, 15);
          }, 15);
          continue;
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_BG_TURN' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('spawn subagent');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });

    await h.adapter.setModel('gemini-3.8-flash');
    expect(h.requests().filter((message) => message.method === 'session/resume')).toHaveLength(0);
    expect(h.requests().filter((message) => message.method === 'session/load')).toHaveLength(0);

    await h.adapter.prompt('followup while background pending');
    expect(h.requests().filter((message) => message.method === 'session/resume')).toHaveLength(0);
    expect(h.requests().filter((message) => message.method === 'session/load')).toHaveLength(0);

    await waitFor(() => of(h.events, 'turn.ended').at(-1)?.stopReason === 'background' && of(h.events, 'turn.ended').at(-1)?.backgroundPending === false);
    expect(of(h.events, 'text.delta').some((event) => event.text === 'BG_CONTINUED')).toBe(true);
    expect(h.requests().filter((message) => message.method === 'session/resume')).toHaveLength(0);

    await h.adapter.prompt('after background settled');
    const resumesAfterSettled = h.requests().filter((message) => message.method === 'session/resume');
    expect(resumesAfterSettled).toHaveLength(1);
    expect(resumesAfterSettled[0]?.params).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: 'Keep background work alive' } } },
    });
    expect(of(h.events, 'text.delta').some((event) => event.text === 'AFTER_BG_TURN')).toBe(true);
  });

  it('agy 1.5.8：切模型与思考档后接收最新上下文水位和费用', async () => {
    const h = harness({
      usageOnConfigChange: { used: 22222, size: 1048576, cost: { amount: 0.0123, currency: 'USD' } },
      promptHandler: `
        update({ sessionUpdate: 'usage_update', ...usageOnConfigChange });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 105 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.setModel('gemini-3.8-flash-low');
    await h.adapter.prompt('check', undefined, 'high');
    expect(of(h.events, 'usage.update').find((event) => event.used === 22222)).toMatchObject({ size: 1048576, costUsd: 0.0123 });
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({ contextUsed: 22222, contextMax: 1048576 });
  });

  it('setMode/setPlanMode：权限与 Plan 两轴正交，退出 Plan 恢复权限档', async () => {
    const h = harness({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    await h.adapter.setMode('yolo');
    await h.adapter.setPlanMode(true);
    await h.adapter.setPlanMode(false);
    const modes = h.requests().filter((message) => message.method === 'session/set_config_option' && (message.params as Record<string, unknown>).configId === 'mode');
    expect(modes.map((message) => (message.params as Record<string, unknown>).value)).toEqual(['default', 'accept-edits', 'plan', 'accept-edits']);
    expect(of(h.events, 'modes.update').at(-1)).toMatchObject({ current: 'yolo', planMode: false });
  });

  it('未验证账号在适配器入口阻断，不启动 ACP 子进程', async () => {
    const h = harness({ credentialIsolated: false, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await expect(h.adapter.start()).rejects.toThrow(/共享|shared/);
    expect(of(h.events, 'error').at(-1)?.code).toBe('antigravity-account-unverified');
    expect(h.requests()).toHaveLength(0);
  });

  it('未安装 agy（spec.missing）时不 spawn，启动给可读的「未找到 agy」文案', async () => {
    const createProcess = vi.fn();
    const h = harness({
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
      adapter: {
        resolveSpawn: () => ({ command: 'agy', args: ['acp'], label: 'agy', installType: 'path', missing: true }),
        createProcess,
      },
    });
    await expect(h.adapter.start()).rejects.toThrow(/未找到 agy/);
    // 未安装时不 spawn（旧实现会 spawn `agy.cmd`，Windows 上同步 EINVAL）。
    expect(createProcess).not.toHaveBeenCalled();
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-spawn-failed' });
    expect(of(h.events, 'error').at(-1)?.message).not.toMatch(/EINVAL/);
  });

  it('缺 mode 配置时启动可降级，但用户显式切档必须报错', async () => {
    const h = harness({ omitMode: true, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    await expect(h.adapter.setMode('yolo')).rejects.toThrow(/mode|模式/);
    expect(of(h.events, 'modes.update').at(-1)?.available).toEqual([]);
  });

  it('切档失败后回滚权限与 Plan，审批不会被静默自动放行', async () => {
    const h = harness({
      omitMode: true,
      promptHandler: `
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: 'call-permission', title: 'pwd', status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
      `,
      responseHandler: `
        if (message.id === 77 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    await expect(h.adapter.setMode('yolo')).rejects.toThrow(/mode|模式/);
    await expect(h.adapter.setPlanMode(true)).rejects.toThrow(/mode|模式/);
    expect(of(h.events, 'modes.update').at(-1)).toMatchObject({ current: 'default', planMode: false });
    const turn = h.adapter.prompt('run pwd');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    h.adapter.answerPermission('call-permission', 'allow');
    await turn;
    expect(of(h.events, 'permission.resolved')).toHaveLength(1);
  });

  it('原生 resume/close 按能力位执行，dispose 先关闭 ACP 会话再释放进程', async () => {
    const h = harness({
      resumeSessionId: 'resume-id',
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    await h.adapter.dispose();
    const methods = h.requests().map((request) => request.method);
    expect(methods).toContain('session/resume');
    expect(methods).toContain('session/close');
    expect(methods).not.toContain('session/load');
    expect(methods.indexOf('session/resume')).toBeLessThan(methods.lastIndexOf('session/close'));
  });

  it('初次 resume 的历史回放不重复上屏', async () => {
    const h = harness({ resumeSessionId: 'resume-id', replayOnLoad: true, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    expect(of(h.events, 'text.delta')).toHaveLength(0);
  });

  it('429 限流拒绝按瞬时错误结算，不静默吞掉', async () => {
    const h = harness({
      promptHandler: `
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: '429 rate limit' } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('first');
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    // session/cancel 为单向通知：turn 已由错误响应结束，需等子进程将入站通知落盘到 requests.jsonl。
    await waitFor(() => h.requests().some((message) => message.method === 'session/cancel'));
  });

  it('官方额度通知即使分块且以 end_turn 返回，也转为 quota error 触发恢复链', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I fixed the 403 handler in auth.ts.\\n' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-before-quota', kind: 'execute', title: 'git status', status: 'completed', rawInput: { CommandLine: 'git status' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Individual quota reached. Please upgrade your subscription ' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'to increase your limits. Resets in 12h9m10s.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
    expect(of(h.events, 'error').at(-1)?.message).not.toContain('403 handler');
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error', quotaExhausted: true });
  });

  it('第三方模型 Third-party quota reached 即使以 end_turn 返回，也转为 quota error 触发恢复链', async () => {
    const h = harness({
      modelId: 'claude-opus-5-5',
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('review diff');
    expect(of(h.events, 'error').at(-1)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    expect(of(h.events, 'error').at(-1)?.message).toContain('Third-party quota reached');
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({
      stopReason: 'error',
      quotaExhausted: true,
    });
  });

  it('通用终止句从本会话 agy 日志提取真实地区限制并显示原始错误', async () => {
    const geminiHome = mkdtempSync(join(tmpdir(), 'agy-gemini-failure-'));
    cleanups.push(async () => rmSync(geminiHome, { recursive: true, force: true }));
    const h = harness({
      promptHandler: `
        const path = require('node:path');
        const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
        fs.appendFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), 'E1110 16:24:53.739492 684 errorreport.go:273] agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\\n');
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Agent execution terminated due to error.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      adapter: { env: { ...process.env, GEMINI_HOME: geminiHome } },
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    const error = of(h.events, 'error').at(-1);
    expect(error).toMatchObject({ code: 'antigravity-location-unsupported' });
    expect(error?.message).toContain('当前网络位置不受支持');
    expect(error?.message).toContain('原始错误：User location is not supported for the API use.');
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
  });

  it('agy 1.5.9 NOT_FOUND 没有通用终止句时也按实际上游错误收口', async () => {
    const geminiHome = mkdtempSync(join(tmpdir(), 'agy-gemini-not-found-'));
    cleanups.push(async () => rmSync(geminiHome, { recursive: true, force: true }));
    const h = harness({
      promptHandler: `
        const path = require('node:path');
        const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
        fs.appendFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), 'E1116 12:45:31.293253 731 errorreport.go:307] agent executor error: generating and executing: NOT_FOUND (code 404): Requested entity was not found.\\n');
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成部分修改。\\n' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ NOT_FOUND (code 404): Requested entity was not found.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
      responseHandler: `
        if (message.method === 'initialize') {
          const path = require('node:path');
          const dir = path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'log');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'acp-server-test-' + process.pid + '.log'), '');
        }
      `,
      adapter: { env: { ...process.env, GEMINI_HOME: geminiHome } },
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    const error = of(h.events, 'error').at(-1);
    expect(error).toMatchObject({ code: 'antigravity-upstream-terminated' });
    expect(error?.message).toContain('NOT_FOUND (code 404): Requested entity was not found.');
    expect(error?.quotaExhausted).toBeUndefined();
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
    expect(of(h.events, 'turn.ended').at(-1)?.quotaExhausted).toBeUndefined();
  });

  it('agy 通用终止句按失败收口，不再伪装成正常完成', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Agent execution terminated due to error.\\n' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-upstream-terminated' });
    expect(of(h.events, 'error').at(-1)?.message).toContain('未能从 agy 日志取得具体原因');
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });
  });

  it('429 与 quota 同时出现时是硬额度耗尽，不按普通限流处理', async () => {
    const h = harness({
      promptHandler: `send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: '429 RESOURCE_EXHAUSTED: quota exceeded' } });`,
    });
    await h.adapter.start();
    await h.adapter.prompt('quota');
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
    expect(of(h.events, 'error').at(-1)?.transient).toBeUndefined();
  });

  it('resume 缺失：显式降级为新会话并带 resumeDowngraded，不伪装恢复成功', async () => {
    const h = harness({
      resumeSessionId: 'stale-id',
      loadError: true,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    expect(of(h.events, 'session.meta').some((event) => event.patch.resumeDowngraded === true)).toBe(true);
    expect(of(h.events, 'error').some((event) => event.code === 'antigravity-resume-missing')).toBe(true);
  });

  it('空 prompt 在起跑前拒绝，不制造空回合', async () => {
    const h = harness({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    await expect(h.adapter.prompt('   ')).rejects.toThrow(/空内容|empty/);
    expect(of(h.events, 'turn.started')).toHaveLength(0);
  });

  it('进程异常退出：transient error + turn.ended 成对出现且不覆盖 closed 为 idle', async () => {
    const h = harness({ promptHandler: `process.exit(7);` });
    await h.adapter.start();
    await h.adapter.prompt('crash');
    await waitFor(() => of(h.events, 'session.status').some((event) => event.status === 'closed'));
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-process-exited', transient: true });
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('error');
    const statuses = of(h.events, 'session.status');
    const closedIdx = statuses.findIndex((event) => event.status === 'closed' && event.detail === 'engine-exited');
    expect(closedIdx).toBeGreaterThanOrEqual(0);
    expect(statuses.slice(closedIdx).some((event) => event.status === 'idle')).toBe(false);
  });

  it('usage：连续 prompt 每轮按本回合全量入账（PromptResponse.usage 是逐回合值）', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', kind: 'execute', title: 'first', status: 'completed', rawInput: { CommandLine: 'first' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: { output: 'ok' } });
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 1100 } });
          continue;
        }
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', kind: 'execute', title: 'second', status: 'completed', rawInput: { CommandLine: 'second' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'call-3', kind: 'execute', title: 'third', status: 'completed', rawInput: { CommandLine: 'third' } });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 1600, outputTokens: 160, cachedReadTokens: 130, cachedWriteTokens: 0, totalTokens: 1760 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('first');
    await h.adapter.prompt('second');
    const ended = of(h.events, 'turn.ended');
    expect(ended[0]?.usage).toMatchObject({ inputTokens: 1000, cachedInputTokens: 100, outputTokens: 100, apiCalls: 2, apiCallsEstimated: true, contextUsed: 1000 });
    // 第二轮是「首轮上下文 + 本轮新增」的全量，不是相对首轮的差值（差分 600 会漏记 1000）。
    expect(ended[1]?.usage).toMatchObject({ inputTokens: 1600, cachedInputTokens: 130, outputTokens: 160, apiCalls: 3, apiCallsEstimated: true, contextUsed: 1600 });
  });

  it('usage：agy 1.5.8 的 usage_update 优先于累计 inputTokens，并按回合重置回退', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'usage_update', used: 14039, size: 1048576 });
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 14036, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 14039 } });
          continue;
        }
        if (promptCount === 2) {
          update({ sessionUpdate: 'usage_update', used: 14578, size: 1048576 });
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 28457, outputTokens: 436, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 28893 } });
          continue;
        }
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 107 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('first');
    await h.adapter.prompt('second');
    await h.adapter.prompt('legacy');
    const ended = of(h.events, 'turn.ended');
    expect(ended[0]?.usage).toMatchObject({ inputTokens: 14036, contextUsed: 14039, contextMax: 1048576 });
    expect(ended[1]?.usage).toMatchObject({ inputTokens: 28457, contextUsed: 14578, contextMax: 1048576 });
    expect(ended[2]?.usage).toMatchObject({ inputTokens: 100, contextUsed: 100 });
  });

  it('usage：回合内只有 used=0 空水位时仍回退到 PromptResponse.inputTokens', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 123, outputTokens: 7, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 130 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('legacy');
    expect(of(h.events, 'turn.ended')[0]?.usage).toMatchObject({ contextUsed: 123, contextMax: 1048576 });
  });

  it('usage：新进程首条整份入账，不沿用旧进程的基线', async () => {
    const h = harness({
      resumeSessionId: 'resume-id',
      promptHandler: `result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 1600, outputTokens: 160, cachedReadTokens: 130, cachedWriteTokens: 0, totalTokens: 1760 } });`,
    });
    await h.adapter.start();
    await h.adapter.prompt('continue');
    expect(of(h.events, 'turn.ended')[0]?.usage).toMatchObject({ inputTokens: 1600, cachedInputTokens: 130, outputTokens: 160, apiCalls: 1, apiCallsEstimated: true });
  });

  it('usage：恢复后连续 prompt 每轮各自整份入账', async () => {
    const h = harness({
      resumeSessionId: 'resume-id',
      promptHandler: `
        if (promptCount === 1) {
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 1100 } });
          continue;
        }
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 1600, outputTokens: 160, cachedReadTokens: 130, cachedWriteTokens: 0, totalTokens: 1760 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('first after resume');
    await h.adapter.prompt('second after resume');
    const ended = of(h.events, 'turn.ended');
    expect(ended[0]?.usage).toMatchObject({ inputTokens: 1000, cachedInputTokens: 100, outputTokens: 100, apiCalls: 1, apiCallsEstimated: true });
    expect(ended[1]?.usage).toMatchObject({ inputTokens: 1600, cachedInputTokens: 130, outputTokens: 160, apiCalls: 1, apiCallsEstimated: true });
  });

  it('ACP 边界：不提供 compact/Goal 本地实现，斜杠原文只走 session/prompt', async () => {
    const h = harness({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    const faceted: FacetedEngineAdapter = h.adapter;
    expect(faceted.compact).toBeUndefined();
    expect(faceted.setGoal).toBeUndefined();
    expect(faceted.controlGoal).toBeUndefined();
    await h.adapter.prompt('/compact');
    await h.adapter.prompt('/goal finish the test goal');
    const prompts = h.requests().filter((message) => message.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts.map((message) => (message.params as { prompt: Array<{ text: string }> }).prompt[0]?.text)).toEqual(['/compact', '/goal finish the test goal']);
    expect(of(h.events, 'goal.update')).toEqual([]);
  });

  it('session/update：plan 带 priority、session_info_update 更新标题', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'plan', entries: [{ content: 'step-a', status: 'in_progress', priority: 'high' }] });
        update({ sessionUpdate: 'session_info_update', title: '新标题' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('plan');
    const plans = of(h.events, 'plan.update');
    expect(plans[0]?.entries).toEqual([{ content: 'step-a', status: 'in_progress', priority: 'high' }]);
    expect(of(h.events, 'session.meta').at(-1)?.patch).toMatchObject({ title: '新标题' });
  });

  it('AcpSessionCore 语义：终态工具卡不被迟到 in_progress 回滚且 usage_update 保留上下文窗口', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'usage_update', used: 2400, size: 500000, cost: { amount: 0.12, currency: 'USD' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'tc-term', title: 'Run check', kind: 'execute', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-term', status: 'in_progress' });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('verify core');
    const tcFrames = of(h.events, 'tool.upsert').filter((ev) => ev.toolCallId === 'tc-term');
    expect(tcFrames.length).toBeGreaterThanOrEqual(1);
    expect(tcFrames.every((ev) => ev.status === 'completed')).toBe(true);
    expect(of(h.events, 'usage.update').find((ev) => ev.used === 2400)).toMatchObject({ used: 2400, size: 500_000, costUsd: 0.12 });
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({ contextUsed: 2400, contextMax: 500_000 });
  });

  it('★ 已识别的 quota notice 不再误记 unrecognized quota notice suffix；未识别后缀在 end_turn 才记', async () => {
    const audit = vi.spyOn(compatAudit, 'record');
    try {
      const recognized = harness({
        promptHandler: `
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54.3s.' } });
          result(message.id, { stopReason: 'end_turn' });
        `,
      });
      await recognized.adapter.start();
      await recognized.adapter.prompt('quota');
      expect(audit.mock.calls.filter(([, , msg]) => msg === 'unrecognized quota notice suffix')).toHaveLength(0);

      audit.mockClear();
      const unrecognized = harness({
        promptHandler: `
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached. Unknown new variant.' } });
          result(message.id, { stopReason: 'end_turn' });
        `,
      });
      await unrecognized.adapter.start();
      await unrecognized.adapter.prompt('quota');
      expect(audit.mock.calls.filter(([, , msg]) => msg === 'unrecognized quota notice suffix')).toHaveLength(1);
    } finally {
      audit.mockRestore();
    }
  });

  it('★ unattended 模式收到 elicitation 直接取消且不触发自起合成回合', async () => {
    const h = harness({
      unattended: true,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
      responseHandler: `
        if (message.method === 'session/set_config_option' && message.params?.configId === 'mode') {
          state.pendingConfigMsg = message;
          send({
            jsonrpc: '2.0',
            id: 92,
            method: 'elicitation/create',
            params: {
              sessionId: state.sessionId,
              mode: 'form',
              message: 'Need choice',
              requestedSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } },
            },
          });
          continue;
        }
        if (message.id === 92 && state.pendingConfigMsg) {
          for (const option of state.configOptions) {
            if (option.id === state.pendingConfigMsg.params.configId) option.currentValue = state.pendingConfigMsg.params.value;
          }
          result(state.pendingConfigMsg.id, { configOptions: state.configOptions });
          state.pendingConfigMsg = null;
          continue;
        }
      `,
    });
    await h.adapter.start();
    await h.adapter.commandsReady;
    h.events.length = 0;
    await h.adapter.setPlanMode(true);
    const reply = h.requests().find((req) => req.id === 92);
    expect(reply?.result).toEqual({ action: 'cancel' });
    expect(of(h.events, 'turn.started')).toHaveLength(0);
    expect(of(h.events, 'permission.request')).toHaveLength(0);
  });

  it('★ dispose 先以 dispose 理由结清挂起提问（而非被 turn-end 记为 skipped）', async () => {
    const settleSpy = vi.spyOn(EngineSessionPipeline.prototype, 'settleQuestionsOnTurnEnd');
    try {
      const h = harness({
        promptHandler: `
          send({ jsonrpc: '2.0', id: 91, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Q', requestedSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x'] } }, required: ['a'] } } });
        `,
      });
      await h.adapter.start();
      const turn = h.adapter.prompt('ask');
      await waitFor(() => of(h.events, 'permission.request').length > 0);
      await h.adapter.dispose();
      await turn;
      // K6 单账：dispose 的第一笔结算必须是 dispose 理由（早于 driver 的 turn-end 兜底）。
      expect(settleSpy.mock.calls[0]?.[0]).toMatchObject({ reason: 'dispose' });
      expect(of(h.events, 'permission.resolved')).toHaveLength(1);
    } finally {
      settleSpy.mockRestore();
    }
  });

  it('★ 回合终态按真实 stopReason 交 pipeline/K6 结清，不再走本地 settleOpen 口径', async () => {
    const settleSpy = vi.spyOn(EngineSessionPipeline.prototype, 'settleQuestionsOnTurnEnd');
    const localSettleSpy = vi.spyOn(QuestionFlowController.prototype, 'settleOpen');
    try {
      const h = harness({
        promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
      });
      await h.adapter.start();
      await h.adapter.prompt('plain');
      expect(settleSpy.mock.calls.some(([opts]) => opts?.stopReason === 'end_turn' && opts.turnId === 1)).toBe(true);
      expect(localSettleSpy).not.toHaveBeenCalled();
      expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');
    } finally {
      settleSpy.mockRestore();
      localSettleSpy.mockRestore();
    }
  });

  it('★ answerPermission 在无效 id / 多问中间步不提前恢复看门狗，全部结清后才恢复', async () => {
    const resumeSpy = vi.spyOn(TurnWatchdog.prototype, 'resume');
    try {
      const h = harness({
        promptHandler: `
          send({ jsonrpc: '2.0', id: 92, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Cfg', requestedSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x', 'y'] }, b: { type: 'string' } }, required: ['a', 'b'] } } });
        `,
        responseHandler: `
          if (message.id === 92 && message.result) {
            result(lastPromptId, { stopReason: 'end_turn' });
            continue;
          }
        `,
      });
      await h.adapter.start();
      const turn = h.adapter.prompt('cfg');
      await waitFor(() => of(h.events, 'permission.request').length === 1);
      resumeSpy.mockClear();

      const req0 = of(h.events, 'permission.request')[0]!;
      expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);

      h.adapter.answerPermission('unknown-id', 'x');
      expect(resumeSpy).not.toHaveBeenCalled();

      h.adapter.answerPermission(req0.requestId, 'x');
      await waitFor(() => of(h.events, 'permission.request').length === 2);
      const req1 = of(h.events, 'permission.request')[1]!;
      expect(resumeSpy).not.toHaveBeenCalled();

      h.adapter.answerPermission(req1.requestId, undefined, 'done');
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      await turn;
    } finally {
      resumeSpy.mockRestore();
    }
  });

  it('★ 已有工具卡收到无 title/kind 的 tool_call_update 时保留开卡标题与种类', async () => {
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 't-keep', title: 'Edit src/app.ts', kind: 'edit', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't-keep', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'OK' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('edit');
    const cards = of(h.events, 'tool.upsert').filter((e) => e.toolCallId === 't-keep');
    expect(cards.at(-1)).toMatchObject({
      title: 'Edit src/app.ts',
      toolKind: 'edit',
      status: 'completed',
    });
  });

  it('consumes injected read-only quota classifier port without coupling to accountPool', async () => {
    const h = harness({
      adapter: {
        quota: {
          quotaNotice: (text) => (text.includes('CUSTOM_QUOTA') ? 'custom quota notice' : undefined),
          classifyAccountError: () => 'unavailable',
        },
      },
      promptHandler: `
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CUSTOM_QUOTA' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('hi');
    const err = of(h.events, 'error').at(-1);
    expect(err?.quotaExhausted).toBe(true);
  });

  it('start/prompt 遇到模型不在可用列表或 Thinking level 失配时标记 antigravity-model-unavailable', async () => {
    const hStart = harness({
      modelId: 'gemini-4-hydrogen',
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
      responseHandler: `
        if (message.method === 'session/set_model') {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'selected model "gemini-4-hydrogen" is not among the models available to this account' } });
          continue;
        }
      `,
    });
    await expect(hStart.adapter.start()).rejects.toMatchObject({ code: 'antigravity-model-unavailable' });
    expect(of(hStart.events, 'error')).toEqual([]);

    const hPrompt = harness({
      promptHandler: `
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Thinking level "xhigh" is not offered for model "Gemini 3.8 Flash"' } });
      `,
    });
    await hPrompt.adapter.start();
    await hPrompt.adapter.prompt('继续');
    expect(of(hPrompt.events, 'error').at(-1)).toMatchObject({
      code: 'antigravity-model-unavailable',
      transient: false,
    });
    expect(of(hPrompt.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });

    // config_option_update 静默把模型退回 flash 后，下次 preparePrompt 主动向 agy 核验原模型并触发 antigravity-model-unavailable
    const hDrop = harness({
      promptHandler: `
        if (promptCount === 1) {
          update({
            sessionUpdate: 'config_option_update',
            configOptions: [
              { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
              { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
            ],
          });
          result(message.id, { stopReason: 'end_turn' });
        } else {
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
      responseHandler: `
        if (message.method === 'session/set_model' && message.params?.modelId === 'gemini-4-argon' && promptCount >= 1) {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'selected model "gemini-4-argon" is not among the models available to this account' } });
          continue;
        }
      `,
    });
    await hDrop.adapter.start();
    await hDrop.adapter.prompt('first ok');
    expect(of(hDrop.events, 'models.update').map((event) => event.current)).toEqual(['gemini-4-argon']);
    await expect(hDrop.adapter.preparePrompt('xhigh', 'tok-1')).rejects.toMatchObject({
      code: 'antigravity-model-unavailable',
    });
    expect(of(hDrop.events, 'models.update').map((event) => event.current)).toEqual(['gemini-4-argon']);
  });
});
describe('AntigravityAdapter · run_workflow 聚合卡', () => {
  const WF_ACP_ID = 'call_wf_probe';
  const WF_SESSION = '21306894-cc15-4b61-b9ec-e81d8d4ba426';
  const WF_TASK_ID = `${WF_SESSION}/task-4`;
  const WF_FAST_ID = '28ac66ae-8915-4b31-92b6-6aff9b963309';
  const WF_SLOW_ID = '256a2713-f54e-449b-82ef-1fdeef32c298';
  const WF_DESC = 'Background Probe: Run Fast and Slow agents concurrently';
  const WF_SCRIPT = 'phase("Background Probe")\nres = await parallel([])\n';
  const WF_INPUT = { Description: WF_DESC, Script: WF_SCRIPT, WaitMsBeforeAsync: 0 };
  const WF_SLOW_RESULT = 'SLOW_AGENT_DONE\nReliable software represents the cornerstone.';

  const WF_TASK_LOG_RUNNING = [
    '- [phase] Background Probe',
    '- [agent:self] Fast Agent: running',
    '- [agent:self] Slow Agent: running',
    '',
  ].join('\n');
  const WF_TASK_LOG_IDS = [
    '- [phase] Background Probe',
    `- [agent:self] Fast Agent: running (${WF_FAST_ID})`,
    `- [agent:self] Slow Agent: running (${WF_SLOW_ID})`,
    '',
  ].join('\n');
  const WF_TASK_LOG_DONE = [
    '- [phase] Background Probe',
    `- [agent:self] Fast Agent: done (${WF_FAST_ID}): "FAST_AGENT_DONE"`,
    `- [agent:self] Slow Agent: done (${WF_SLOW_ID}): "SLOW_AGENT_DONE\\nReliable software ...`,
    '',
  ].join('\n');

  const WF_PLANNER_ROW = {
    step_index: 3,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'run_workflow', args: WF_INPUT }],
  };
  const WF_BACKGROUND_ROW = {
    step_index: 4,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'RUNNING',
    content: `Tool is running as a background task with task id: ${WF_TASK_ID}\nTask Description: ${WF_DESC}`,
  };

  const WF_COMPLETION = {
    step_index: 6,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-19T14:27:28Z sender=${WF_TASK_ID} priority=MESSAGE_PRIORITY_HIGH content=Task id "${WF_TASK_ID}" finished with result:\nWorkflow "${WF_DESC}" completed.\nLogs:\n- [phase] Background Probe\n- [Fast Agent Result]\nFAST_AGENT_DONE\n- [Slow Agent Result]\nSLOW_AGENT_DONE\n</SYSTEM_MESSAGE>`,
  };
  const WF_CANCEL_COMPLETION = {
    step_index: 7,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T15:30:00Z sender=${WF_TASK_ID} priority=MESSAGE_PRIORITY_HIGH content=Task id "${WF_TASK_ID}" was canceled with result:\nWorkflow "${WF_DESC}" canceled.\n</SYSTEM_MESSAGE>`,
  };

  function writeAt(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  }

  function wfRoot(): string {
    return mkdtempSync(join(tmpdir(), 'agy-wf-adapter-'));
  }

  function wfTranscriptPath(appData: string): string {
    return join(
      appData,
      'brain',
      WF_SESSION,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );
  }

  function wfTaskLogPath(appData: string): string {
    return join(
      appData,
      'brain',
      WF_SESSION,
      '.system_generated',
      'tasks',
      'task-4.log',
    );
  }

  function wfChildPath(appData: string, childId: string): string {
    return join(appData, 'brain', childId, '.system_generated', 'logs', 'transcript_full.jsonl');
  }

  function wfChildLog(input: {
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    result: string;
  }): string {
    return `${[
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-19T14:00:00Z',
        content: '<USER_REQUEST>\nDo it\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-19T14:00:04Z',
        model: 'gemini-3.8-flash-low',
        input_tokens: input.inputTokens,
        cache_read_tokens: input.cacheReadTokens,
        output_tokens: input.outputTokens,
        tool_calls: [{ name: 'finish', args: { result: input.result } }],
      }),
    ].join('\n')}\n`;
  }

  const workflowCards = (events: EngineEvent[]) =>
    of(events, 'tool.upsert').filter((event) => event.toolKind === 'workflow');
  const latestWorkflow = (events: EngineEvent[]) => workflowCards(events).at(-1);

  it('完整 ACP+transcript 时序：单卡、实时成员、最终 Logs、rail 与成员增量账', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    const taskLog = wfTaskLogPath(appData);
    writeAt(txFile, '');
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 100,
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'completed', rawInput: args });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('run workflow');
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });

    writeAt(taskLog, WF_TASK_LOG_RUNNING);
    writeAt(
      txFile,
      `${[
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_workflow', args: WF_INPUT }],
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${WF_TASK_ID}\nTask Description: ${WF_DESC}\nTask logs are available at: file:///tmp/task-4.log`,
        },
      ]
        .map((step) => JSON.stringify(step))
        .join('\n')}\n`,
    );

    await waitFor(
      () => latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.length === 2,
    );
    expect(latestWorkflow(h.events)?.content?.workflow?.taskId).toBe(WF_TASK_ID);
    expect(
      latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.map((agent) => agent.id),
    ).toEqual([
      'agy-workflow-pending:0:Fast Agent:0',
      'agy-workflow-pending:0:Slow Agent:0',
    ]);

    writeAt(
      wfChildPath(appData, WF_FAST_ID),
      wfChildLog({ inputTokens: 100, cacheReadTokens: 10, outputTokens: 20, result: 'FAST_AGENT_DONE' }),
    );
    writeAt(
      wfChildPath(appData, WF_SLOW_ID),
      wfChildLog({ inputTokens: 200, cacheReadTokens: 20, outputTokens: 30, result: WF_SLOW_RESULT }),
    );
    writeAt(taskLog, WF_TASK_LOG_IDS);
    await waitFor(() => {
      const ids = latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.map((agent) => agent.id);
      return ids?.[0] === WF_FAST_ID && ids[1] === WF_SLOW_ID;
    });

    writeAt(taskLog, WF_TASK_LOG_DONE);
    await waitFor(() =>
      latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.every(
        (agent) => agent.state === 'done',
      ) === true,
    );
    appendFileSync(txFile, `${JSON.stringify(WF_COMPLETION)}\n`, 'utf8');

    await waitFor(() => latestWorkflow(h.events)?.status === 'completed');
    const finalCard = latestWorkflow(h.events);
    expect(finalCard?.content?.workflow).toMatchObject({
      status: 'completed',
      phases: [
        {
          title: 'Background Probe',
          agents: [
            { id: WF_FAST_ID, state: 'done', tokens: 130, resultPreview: 'FAST_AGENT_DONE' },
            { id: WF_SLOW_ID, state: 'done', tokens: 250, resultPreview: WF_SLOW_RESULT },
          ],
        },
      ],
      usage: { totalTokens: 380 },
    });
    expect(finalCard?.content?.workflow?.usage?.durationMs).toBeGreaterThan(0);
    expect(workflowCards(h.events).every((card) => card.toolCallId === WF_ACP_ID)).toBe(true);
    expect(of(h.events, 'tool.upsert').some((card) => card.toolCallId.startsWith('tx_step_'))).toBe(false);
    expect(of(h.events, 'tool.upsert').some((card) => card.toolName === 'run_workflow' && card.toolKind !== 'workflow')).toBe(false);
    expect(finalCard?.content?.background).toBe(false);
    expect(
      of(h.events, 'background.task.upsert').some((event) => event.task.kind === 'workflow'),
    ).toBe(true);
    expect(
      of(h.events, 'background.task.settled').some(
        (event) => event.status === 'completed' && event.taskId.includes('workflow'),
      ),
    ).toBe(true);
    expect(of(h.events, 'background.status').some((event) => event.change === 'started')).toBe(true);

    const usage = h.adapter.takeBackgroundUsage();
    expect(usage).toMatchObject({
      inputTokens: 330,
      cachedInputTokens: 30,
      outputTokens: 50,
      totalTokens: 380,
      apiCalls: 2,
      toolCalls: 2,
    });
    expect(usage?.genMs).toBeGreaterThan(0);
    expect(usage?.byModel?.some((segment) => segment.model === 'gemini-3.8-flash-low')).toBe(true);
    expect(h.adapter.takeBackgroundUsage()).toBeUndefined();
  });

  it('长输出完成通知已在转录中：workflow task 仍保留给尾随器结算，不收空卡', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    const taskLog = wfTaskLogPath(appData);
    writeAt(txFile, '');
    writeAt(taskLog, WF_TASK_LOG_DONE);
    const completion = {
      ...WF_COMPLETION,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-19T16:44:03Z sender=${WF_TASK_ID} priority=MESSAGE_PRIORITY_HIGH content=Task id "${WF_TASK_ID}" finished with result:\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/output.txt.\n\nHere is a preview with the middle of the output truncated:\nWorkflow "${WF_DESC}" completed.\nLogs:\n- [phase] Background Probe\n- [agent:self] Fast Agent: done (${WF_FAST_ID}): "FAST_AGENT_DONE"\n- [agent:self] Slow Agent: done (${WF_SLOW_ID}): "SLOW_AGENT_DONE"\n</SYSTEM_MESSAGE>`,
    };
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 100,
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        fs.appendFileSync(${JSON.stringify(txFile)}, ${JSON.stringify(`${JSON.stringify(WF_PLANNER_ROW)}\n${JSON.stringify(WF_BACKGROUND_ROW)}\n`)});
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 110 } });
        setTimeout(() => {
          fs.appendFileSync(${JSON.stringify(txFile)}, ${JSON.stringify(`${JSON.stringify(completion)}\n`)});
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARENT_CONTINUED' } });
        }, 20);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    expect(await h.adapter.start()).toEqual({ engineSessionId: WF_SESSION });
    await h.adapter.prompt('run workflow');
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({ apiCalls: 2, apiCallsEstimated: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    antigravityAdapterSeam(h.adapter).finishTurn('background');
    await waitFor(() => latestWorkflow(h.events)?.status === 'completed');
    expect(latestWorkflow(h.events)?.content?.workflow?.taskId).toBe(WF_TASK_ID);
    expect(latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.map((agent) => agent.id)).toEqual([
      WF_FAST_ID,
      WF_SLOW_ID,
    ]);
  });

  it('短 run 的最终 Logs 直接完成，不登记后台', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    writeAt(txFile, '');
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'completed', rawInput: args });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await h.adapter.start();
    await h.adapter.prompt('short workflow');
    appendFileSync(
      txFile,
      `${[
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'run_workflow', args: WF_INPUT }],
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: `Workflow "${WF_DESC}" completed.\nLogs:\n- [phase] Background Probe\n- [Result]\nPROBE_OK`,
        },
      ]
        .map((step) => JSON.stringify(step))
        .join('\n')}\n`,
      'utf8',
    );

    await waitFor(() => latestWorkflow(h.events)?.status === 'completed');
    expect(latestWorkflow(h.events)?.content?.workflow?.phases.map((phase) => phase.title)).toEqual([
      'Background Probe',
    ]);
    expect(of(h.events, 'background.task.upsert')).toHaveLength(0);
    expect(of(h.events, 'background.status').some((event) => event.change === 'started')).toBe(
      false,
    );
  });

  it('审批拒绝：workflow 卡立即 failed，不登记后台', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'pending', rawInput: args });
        send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'pending', rawInput: args }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      `,
      responseHandler: `
        if (message.id === 77 && message.result) {
          update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Permission denied' } }] });
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    const turn = h.adapter.prompt('run workflow');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    h.adapter.answerPermission(WF_ACP_ID, 'deny');
    await turn;

    expect(latestWorkflow(h.events)?.status).toBe('failed');
    expect(latestWorkflow(h.events)?.content?.workflow?.error).toBe('Permission denied');
    expect(of(h.events, 'background.task.upsert')).toHaveLength(0);
    expect(of(h.events, 'background.status').some((event) => event.change === 'started')).toBe(
      false,
    );
  });

  it('活跃 Turn 2 内 manage_task(kill) 完成即取消 research workflow，迟到转录通知不重复结算', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    const taskLog = wfTaskLogPath(appData);
    writeAt(txFile, '');
    writeAt(taskLog, [
      '- [phase] Background Probe',
      `- [agent:research] Track 1: Screenshot: running (${WF_FAST_ID})`,
      '',
    ].join('\n'));
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 20,
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        if (promptCount === 1) {
          const args = ${JSON.stringify(WF_INPUT)};
          update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
          update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'completed', rawInput: args });
          result(message.id, { stopReason: 'end_turn' });
          continue;
        }
        fs.appendFileSync(${JSON.stringify(txFile)}, ${JSON.stringify(`${JSON.stringify(WF_CANCEL_COMPLETION)}\n`)});
        const killArgs = { Action: 'kill', TaskId: '${WF_TASK_ID}' };
        update({ sessionUpdate: 'tool_call', toolCallId: 'call_manage_kill', title: 'Run manage_task', status: 'in_progress', rawInput: killArgs });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_manage_kill', status: 'completed' });
        setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 500);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('run workflow');
    writeAt(txFile, `${[WF_PLANNER_ROW, WF_BACKGROUND_ROW].map((row) => JSON.stringify(row)).join('\n')}\n`);
    await waitFor(() => {
      const workflow = latestWorkflow(h.events)?.content?.workflow;
      return workflow?.taskId === WF_TASK_ID && workflow.phases[0]?.agents[0]?.id === WF_FAST_ID;
    });
    expect(latestWorkflow(h.events)?.status).toBe('in_progress');

    const turn2 = h.adapter.prompt('cancel workflow');
    await waitFor(() => of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'call_manage_kill').at(-1)?.status === 'completed');

    expect(latestWorkflow(h.events)?.status).toBe('canceled');
    expect(latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents[0]).toMatchObject({
      id: WF_FAST_ID,
      label: 'Track 1: Screenshot',
      state: 'cancelled',
    });
    const manageCard = of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'call_manage_kill').at(-1);
    expect(manageCard).toMatchObject({
      title: 'Run manage_task',
      status: 'completed',
    });
    expect(of(h.events, 'background.task.settled').filter((event) => event.status === 'canceled')).toHaveLength(1);
    expect(
      of(h.events, 'turn.ended').some((event) => event.turnId === manageCard?.turnId),
      '必须在 manage_task 所属活跃回合结束前完成收口',
    ).toBe(false);

    const workflowFrameCount = workflowCards(h.events).length;
    const settledCount = of(h.events, 'background.task.settled').length;
    await turn2;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(workflowCards(h.events)).toHaveLength(workflowFrameCount);
    expect(of(h.events, 'background.task.settled')).toHaveLength(settledCount);
    expect(of(h.events, 'turn.ended').filter((event) => event.turnId === manageCard?.turnId)).toHaveLength(1);
    expect(of(h.events, 'turn.ended').find((event) => event.turnId === manageCard?.turnId)?.stopReason).toBe('end_turn');
    expect(of(h.events, 'error')).toHaveLength(0);
  });

  it('cancel：活跃 workflow 卡同批 canceled，rail 与账本成对结算', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
      `,
      responseHandler: `
        if (message.method === 'session/cancel') {
          result(lastPromptId, { stopReason: 'cancelled' });
          continue;
        }
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    const turn = h.adapter.prompt('run workflow');
    await waitFor(() => of(h.events, 'background.status').some((event) => event.change === 'started'));
    await h.adapter.cancel();
    await turn;

    expect(latestWorkflow(h.events)?.status).toBe('canceled');
    expect(
      latestWorkflow(h.events)?.content?.workflow?.phases.map((phase) => phase.agents.map((agent) => agent.state)),
    ).toEqual([]);
    expect(
      of(h.events, 'background.task.settled').some(
        (event) => event.status === 'canceled' && event.taskId.includes('workflow'),
      ),
    ).toBe(true);
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('cancelled');
  });

  it('进程退出：活跃 workflow 卡 failed，rail 与账本同批结算', async () => {
    const h = createAntigravityHarness({
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        process.exit(7);
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('run workflow');
    await waitFor(() => latestWorkflow(h.events)?.status === 'failed');

    expect(latestWorkflow(h.events)?.status).toBe('failed');
    expect(latestWorkflow(h.events)?.content?.workflow?.error).toBeTruthy();
    expect(
      of(h.events, 'background.task.settled').some(
        (event) => event.status === 'failed' && event.taskId.includes('workflow'),
      ),
    ).toBe(true);
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('error');
  });

  it('dispose：只清理活跃 workflow，不广播终态', async () => {
    const h = createAntigravityHarness({
      adapter: { workflowDrainMs: 30_000 },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('run workflow');
    await waitFor(() => latestWorkflow(h.events)?.status === 'in_progress');
    const before = workflowCards(h.events).length;
    const settledBefore = of(h.events, 'background.task.settled').length;

    await h.adapter.dispose();
    expect(workflowCards(h.events)).toHaveLength(before);
    expect(of(h.events, 'background.task.settled')).toHaveLength(settledBefore);
    expect(latestWorkflow(h.events)?.status).toBe('in_progress');
  });

  it('session/prompt 保持打开期间实时从转录发现 taskId 并轮询成员，ACP failed 时保留已完结阶段与用量', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    const taskLog = wfTaskLogPath(appData);
    const phase2ErrId = '98d07289-b4fa-4dc4-8a9e-bb4f5158dd16';
    writeAt(txFile, '');
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 100,
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '工作流已在后台启动。' } });
        // 保持 session/prompt 打开不返回（模拟 agy 1.5.16 行为），等待测试写入转录与日志后再发 ACP failed
        const waitTrigger = () => {
          const trigger = ${JSON.stringify(join(root, 'finish.trigger'))};
          if (fs.existsSync(trigger)) {
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: '${WF_ACP_ID}',
              status: 'failed',
              content: [{ type: 'content', content: { type: 'text', text: 'workflow execution failed (line 243): WorkflowError: quota reached' } }],
            });
            result(message.id, { stopReason: 'end_turn' });
            return;
          }
          setTimeout(waitTrigger, 15);
        };
        setTimeout(waitTrigger, 15);
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    const promptDone = h.adapter.prompt('run workflow in open turn');
    await waitFor(() => latestWorkflow(h.events)?.status === 'in_progress');
    expect(of(h.events, 'turn.ended')).toHaveLength(0);

    // 在 session/prompt 仍未返回时，写入转录与任务日志 + 子代理转录
    writeAt(
      txFile,
      `${[WF_PLANNER_ROW, WF_BACKGROUND_ROW].map((row) => JSON.stringify(row)).join('\n')}\n`,
    );
    writeAt(taskLog, WF_TASK_LOG_IDS);
    writeAt(
      wfChildPath(appData, WF_FAST_ID),
      wfChildLog({ inputTokens: 120, cacheReadTokens: 10, outputTokens: 20, result: 'FAST_AGENT_DONE' }),
    );

    // 关键断言：回合尚未结束（turn.ended 仍为 0）就已经实时看到 taskId、两路成员与用量
    await waitFor(() => {
      const wf = latestWorkflow(h.events)?.content?.workflow;
      return wf?.taskId === WF_TASK_ID && wf.phases[0]?.agents[0]?.id === WF_FAST_ID && (wf.usage?.totalTokens ?? 0) === 150;
    });
    expect(of(h.events, 'turn.ended')).toHaveLength(0);
    expect(workflowCards(h.events).every((card) => card.toolCallId === WF_ACP_ID)).toBe(true);
    expect(of(h.events, 'tool.upsert').some((card) => card.toolCallId.startsWith('tx_step_'))).toBe(false);

    // 阶段 1 完成、阶段 2 失败后，ACP 发 tool_call_update(failed) 结束回合
    writeAt(
      wfChildPath(appData, WF_SLOW_ID),
      wfChildLog({ inputTokens: 200, cacheReadTokens: 0, outputTokens: 30, result: 'SLOW_AGENT_DONE' }),
    );
    writeAt(
      taskLog,
      [
        '- [phase] Background Probe',
        `- [agent:self] Fast Agent: done (${WF_FAST_ID}): "FAST_AGENT_DONE"`,
        `- [agent:self] Slow Agent: done (${WF_SLOW_ID}): "SLOW_AGENT_DONE"`,
        '- [phase] Phase 2',
        `- [agent:self] Integrator: error (${phase2ErrId}): quota reached`,
        '',
      ].join('\n'),
    );
    writeAt(join(root, 'finish.trigger'), 'go');
    await promptDone;

    const finalCard = latestWorkflow(h.events);
    expect(finalCard?.status).toBe('failed');
    expect(finalCard?.content?.workflow).toMatchObject({
      taskId: WF_TASK_ID,
      status: 'failed',
      error: 'workflow execution failed (line 243): WorkflowError: quota reached',
      usage: { totalTokens: 380 },
    });
    expect(finalCard?.content?.workflow?.phases).toHaveLength(2);
    expect(finalCard?.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'done',
      'done',
    ]);
    expect(finalCard?.content?.workflow?.phases[1]?.agents[0]).toMatchObject({
      id: phase2ErrId,
      state: 'failed',
    });
  });

  it('回合结束后转录落盘 failed with result 通知：workflow 按 failed 收口并带清洗后错误', async () => {
    const root = wfRoot();
    const appData = join(root, 'app-data');
    const txFile = wfTranscriptPath(appData);
    const taskLog = wfTaskLogPath(appData);
    writeAt(txFile, '');
    writeAt(taskLog, WF_TASK_LOG_IDS);
    const h = createAntigravityHarness({
      sessionId: WF_SESSION,
      adapter: {
        permissionMode: 'yolo',
        selfResumedQuietMs: 100,
        transcriptPollMs: 10,
        workflowPollMs: 10,
        workflowDrainMs: 30_000,
        acpArgs: ['acp', '--app-data-dir', appData],
      },
      promptHandler: `
        const args = ${JSON.stringify(WF_INPUT)};
        fs.appendFileSync(${JSON.stringify(txFile)}, ${JSON.stringify(`${JSON.stringify(WF_PLANNER_ROW)}\n${JSON.stringify(WF_BACKGROUND_ROW)}\n`)});
        update({ sessionUpdate: 'tool_call', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: '${WF_ACP_ID}', title: 'Run run_workflow', status: 'in_progress', rawInput: args });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    cleanups.push(async () => {
      await h.cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    await h.adapter.start();
    await h.adapter.prompt('run workflow');
    await waitFor(() => latestWorkflow(h.events)?.content?.workflow?.phases[0]?.agents.length === 2);

    appendFileSync(
      txFile,
      `${JSON.stringify({
        step_index: 5,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T05:59:52Z sender=${WF_TASK_ID} priority=MESSAGE_PRIORITY_HIGH content=Task id "${WF_TASK_ID}" failed with result:\nEncountered error in tool execution: workflow execution failed (line 99): boom\nLog: file:///tmp/task-4.log\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    );

    await waitFor(() => latestWorkflow(h.events)?.status === 'failed');
    expect(latestWorkflow(h.events)?.content?.workflow).toMatchObject({
      taskId: WF_TASK_ID,
      status: 'failed',
      error: 'workflow execution failed (line 99): boom',
    });
    expect(
      of(h.events, 'background.task.settled').some(
        (event) => event.status === 'failed' && event.taskId.includes('workflow'),
      ),
    ).toBe(true);
  });

  it('agy >= 1.5.16 子代理复合 <childUuid>:<callId> 权限与提问转发可应答且不污染父工具卡列表', async () => {
    const childId = '26d92c99-36d6-4622-8e4b-69bc15e64c32';
    const childCmdCall = `${childId}:call_cmd_1`;
    const childAskCall = `${childId}:call_ask_1`;
    const h = harness({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'parent-sub-1', name: 'invoke_subagent', title: 'Run invoke_subagent', status: 'in_progress', rawInput: { Prompt: 'check', Role: 'Tester', TypeName: 'self' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'parent-sub-1', name: 'invoke_subagent', status: 'completed', rawOutput: { conversationId: '${childId}' } });
        update({ sessionUpdate: 'tool_call', toolCallId: '${childCmdCall}', name: 'run_command', kind: 'execute', title: 'echo CHILD_OK', status: 'pending', rawInput: { CommandLine: 'echo CHILD_OK' } });
        send({ jsonrpc: '2.0', id: 701, method: 'session/request_permission', params: { sessionId: state.sessionId, toolCall: { toolCallId: '${childCmdCall}', title: 'echo CHILD_OK', rawInput: { CommandLine: 'echo CHILD_OK' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      `,
      responseHandler: `
        if (message.id === 701 && message.result) {
          update({ sessionUpdate: 'tool_call_update', toolCallId: '${childCmdCall}', name: 'run_command', kind: 'execute', title: 'echo CHILD_OK', status: 'completed', rawOutput: { output: 'CHILD_OK\\n', exitCode: 0 } });
          update({ sessionUpdate: 'tool_call', toolCallId: '${childAskCall}', name: 'ask_question', kind: 'other', title: 'Run ask_question', status: 'pending', rawInput: { questions: [{ question: 'Pick one', options: ['red', 'blue'] }] } });
          send({ jsonrpc: '2.0', id: 702, method: 'elicitation/create', params: { sessionId: state.sessionId, toolCallId: '${childAskCall}', mode: 'form', message: 'The agent has a question.', requestedSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Pick one', oneOf: [{ const: '1', title: 'red' }, { const: '2', title: 'blue' }] }, q1_other: { type: 'string', title: 'Other' } } } } });
          continue;
        }
        if (message.id === 702 && message.result) {
          update({ sessionUpdate: 'tool_call_update', toolCallId: '${childAskCall}', name: 'ask_question', kind: 'other', title: 'Run ask_question', status: 'completed' });
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });

    await h.adapter.start();
    const turn = h.adapter.prompt('run subagent with approvals');

    await waitFor(() => of(h.events, 'permission.request').some((e) => !e.isQuestion));
    const permReq = of(h.events, 'permission.request').find((e) => !e.isQuestion)!;
    expect(permReq.requestId).toBe(childCmdCall);
    h.adapter.answerPermission(permReq.requestId, 'allow');

    await waitFor(() => of(h.events, 'permission.request').some((e) => e.isQuestion === true));
    const askReq = of(h.events, 'permission.request').find((e) => e.isQuestion === true)!;
    expect(askReq.title).toBe('Pick one');
    h.adapter.answerPermission(askReq.requestId, '1');

    await turn;
    // 子会话转发的工具帧绝不生成父聊天的独立 tool_call 卡
    expect(of(h.events, 'tool.upsert').some((e) => e.toolCallId.startsWith(`${childId}:`))).toBe(false);
    // 父级 invoke_subagent 卡保留
    expect(of(h.events, 'tool.upsert').some((e) => e.toolCallId === 'parent-sub-1')).toBe(true);
  });

  it('提供 catalogKey 时从 session/new 被动同步模型目录与官方 tier；未提供时不写入目录缓存', async () => {
    const catalogKey = `test-passive-tier-${Date.now()}`;
    cleanups.push(async () => forgetAntigravityCatalog(catalogKey));
    const tierResponseHandler = `
      if (message.method === 'session/new') {
        result(message.id, {
          ...state,
          _meta: {
            antigravity: {
              tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
            },
          },
        });
        update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
        continue;
      }
    `;

    // 未传 catalogKey：不写缓存
    const hNoKey = harness({
      responseHandler: tierResponseHandler,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await hNoKey.adapter.start();
    expect(getAntigravityCatalog(catalogKey)).toBeUndefined();

    // 传入 catalogKey：自动同步模型列表、完整 thought_level efforts 与 tier（不截断为单个 variant）
    const hWithKey = harness({
      catalogKey,
      responseHandler: tierResponseHandler,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await hWithKey.adapter.start();
    expect(getAntigravityCatalog(catalogKey)?.models).toEqual([
      expect.objectContaining({ slug: 'gemini-4-argon', efforts: ['low', 'medium', 'high'] }),
      expect.objectContaining({ slug: 'gemini-3.8-flash', efforts: ['low'] }),
    ]);
    expect(getAntigravityCatalogTier(catalogKey)).toEqual({
      id: 'g1-ultra-tier',
      name: 'Google AI Ultra',
    });

    // 无 variant 矩阵的冷槽（如仅返回 configOptions + _meta.antigravity.tier）也能独立保活 tier
    const coldKey = `test-passive-cold-tier-${Date.now()}`;
    cleanups.push(async () => forgetAntigravityCatalog(coldKey));
    const hCold = harness({
      catalogKey: coldKey,
      responseHandler: `
        if (message.method === 'session/new') {
          result(message.id, {
            sessionId: state.sessionId,
            configOptions: state.configOptions,
            modes: state.modes,
            _meta: { antigravity: { tier: { id: 'free-tier', name: 'Google AI Free' } } },
          });
          update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
          continue;
        }
      `,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await hCold.adapter.start();
    expect(getAntigravityCatalog(coldKey)).toBeUndefined();
    expect(getAntigravityCatalogTier(coldKey)).toEqual({ id: 'free-tier', name: 'Google AI Free' });
  });
});
