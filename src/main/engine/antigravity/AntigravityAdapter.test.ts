import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import type { AntigravityAdapterOptions } from './AntigravityAdapter';
import { createAntigravityHarness, waitFor, type AntigravityHarnessOptions } from './fixtures/fakeAgent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

type HarnessOptions = AntigravityHarnessOptions & Partial<AntigravityAdapterOptions>;

function harness(options: HarnessOptions) {
  const { promptHandler, responseHandler, loadError, replayOnLoad, omitMode, adapter, ...adapterOptions } = options;
  const h = createAntigravityHarness({
    promptHandler,
    responseHandler,
    loadError,
    replayOnLoad,
    omitMode,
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

  it('steer：旧 prompt 空回执不结算，最新 prompt 的正文和整段用量只结算一次', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) continue;
        result(message.id - 1, { stopReason: 'end_turn' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEER_OK' } });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 12, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 212 } });
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('write a long answer');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    await expect(h.adapter.steer('replace with STEER_OK')).resolves.toBe(true);
    await turn;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 12 } });
    expect(of(h.events, 'text.delta').map((event) => event.text).join('')).toBe('STEER_OK');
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
    expect(of(h.events, 'permission.request')[0]).toMatchObject({ requestId: 'elicitation-1:0', isQuestion: true });
    h.adapter.answerPermission('elicitation-1:0', 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('awaiting');
    h.adapter.answerPermission('elicitation-1:1', '__back__');
    await waitFor(() => of(h.events, 'permission.request').length === 3);
    h.adapter.answerPermission('elicitation-1:0', 'fast');
    await waitFor(() => of(h.events, 'permission.request').length === 4);
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('awaiting');
    h.adapter.answerPermission('elicitation-1:1', undefined, '  keep spacing  ');
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('running');
    await turn;
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
    const response = h.requests().find((message) => message.id === 88 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { mode: 'fast', note: '  keep spacing  ' } });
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
    h.adapter.answerPermission('elicitation-1:0', 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    // 旧卡 :0 已收卡；重复提交只能被幂等丢弃 —— 不得改写当前题（:1）或多发 resolved。
    h.adapter.answerPermission('elicitation-1:0', 'fast');
    expect(of(h.events, 'permission.resolved')).toHaveLength(1);
    expect(of(h.events, 'permission.request')).toHaveLength(2);
    h.adapter.answerPermission('elicitation-1:1', undefined, 'note');
    await turn;
    const response = h.requests().find((message) => message.id === 90 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { mode: 'safe', note: 'note' } });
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

  it('setModel：切模型后 session/load 重新携带 systemPrompt，恢复帧不重复上屏', async () => {
    const h = harness({
      systemPrompt: 'Always answer SYSTEM_APPEND_OK',
      replayOnLoad: true,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await h.adapter.start();
    await h.adapter.setModel('gemini-3.8-flash-low');
    const loads = h.requests().filter((message) => message.method === 'session/load');
    expect(loads).toHaveLength(1);
    expect(loads[0]?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: { append: 'Always answer SYSTEM_APPEND_OK' } } } });
    expect(of(h.events, 'text.delta')).toHaveLength(0);
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('gemini-3.8-flash');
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

  it('初次 resume 的历史回放不重复上屏', async () => {
    const h = harness({ resumeSessionId: 'resume-id', replayOnLoad: true, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await expect(h.adapter.start()).resolves.toEqual({ engineSessionId: 'session-new' });
    expect(of(h.events, 'text.delta')).toHaveLength(0);
  });

  it('steer 的 429 拒绝按瞬时错误结算，不静默吞掉', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) continue;
        result(message.id - 1, { stopReason: 'end_turn' });
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: '429 rate limit' } });
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('first');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    await expect(h.adapter.steer('latest')).resolves.toBe(true);
    await waitFor(() => h.requests().filter((message) => message.method === 'session/prompt').length === 2);
    await waitFor(() => of(h.events, 'turn.ended').length === 1);
    await turn;
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(h.requests().some((message) => message.method === 'session/cancel')).toBe(true);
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

  it('steer 前已有正文时，最新请求返回额度通知仍进入恢复链', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_DRAFT\\n' } });
          continue;
        }
        result(message.id - 1, { stopReason: 'end_turn' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54.3s.' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('draft');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    await expect(h.adapter.steer('continue')).resolves.toBe(true);
    await turn;
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
    expect(of(h.events, 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error', quotaExhausted: true });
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

  it('进程异常退出：transient error + turn.ended 成对出现', async () => {
    const h = harness({ promptHandler: `process.exit(7);` });
    await h.adapter.start();
    await h.adapter.prompt('crash');
    await waitFor(() => of(h.events, 'session.status').some((event) => event.status === 'closed'));
    expect(of(h.events, 'error').at(-1)).toMatchObject({ code: 'antigravity-process-exited', transient: true });
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('error');
    expect(of(h.events, 'session.status').some((event) => event.status === 'closed' && event.detail === 'engine-exited')).toBe(true);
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
    expect((h.adapter as unknown as { compact?: unknown }).compact).toBeUndefined();
    expect((h.adapter as unknown as { setGoal?: unknown }).setGoal).toBeUndefined();
    expect((h.adapter as unknown as { controlGoal?: unknown }).controlGoal).toBeUndefined();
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
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({ contextUsed: 100, contextMax: 500_000 });
  });
});
