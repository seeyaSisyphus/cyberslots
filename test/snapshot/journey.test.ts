/**
 * P1.5 `journey` 多阶段复合场景验证（复用 `scripts/engine-recorders/observer.mjs` 的
 * `clipJourneyStages` + `runJourneyPhases` + `assertScenarioOutcome`，不另建探针框架）。
 *
 * 覆盖 8 家真实适配器（≥6 引擎门槛）：按 `ENGINE_CAPABILITIES` 裁剪
 * `edit -> background -> subagent -> question -> steer -> compact -> resume`，
 * 并断言：
 *   1. `assertScenarioOutcome('journey')`（含阶段证据、台账归零、用量守恒）；
 *   2. 19 条回合不变量（`createInvariantLedger({ requireBackgroundQuiescence: true })`）；
 *   3. `foldMessages` / `toRemoteMessages` / `buildStream` 三端折叠无异常。
 *
 * 注：本套件经真实适配器公开方法 + 本地进程/传输边界驱动（不访问外部付费 LLM API；
 * 真实外部 CLI 线上录制由用户环境实测）。
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId, OpencodeCatalog } from '@shared/types';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? electronState.userData : '/tmp'),
    getVersion: () => 'test',
    isPackaged: false,
  },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => electronState.userData,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

import { buildFoldCtx } from '../../src/shared/foldContext';
import { foldMessages, type FoldCtx } from '../../src/shared/messageFold';
import { AntigravityAdapter } from '../../src/main/engine/antigravity/AntigravityAdapter';
import { createAntigravityAcpProcess } from '../../src/main/engine/antigravity/AntigravityAcpProcess';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { DshAdapter, type DshServerHostLike } from '../../src/main/engine/dsh/DshAdapter';
import type { DshMuxListener, DshServerInfo } from '../../src/main/engine/dsh/DshServerHost';
import { normalizeFollowItem, type DshConnection } from '../../src/main/engine/dsh/protocol';
import { KapServerHost } from '../../src/main/engine/kimi/KapServerHost';
import { KimiKapAdapter } from '../../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../../src/main/engine/omp/OmpAdapter';
import { OmpTransport, type OmpFrame, type OmpTransportOptions } from '../../src/main/engine/omp/rpcTransport';
import {
  OpencodeAdapter,
  type OpencodeEventHubLike,
  type OpencodeServerHostLike,
} from '../../src/main/engine/opencode/OpencodeAdapter';
import type { OpencodeSseEvent } from '../../src/main/engine/opencode/OpencodeEventHub';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import { createInvariantLedger } from '../../src/main/engine/turnInvariantLedger';
import { toRemoteMessages } from '../../src/main/remote/settingsProjection';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../src/main/providers/antigravity/antigravityQuota';
import {
  assertScenarioOutcome,
  clipJourneyStages,
  createScenarioObserver,
  runJourneyPhases,
} from '../../scripts/engine-wire-recorder.mjs';
import { parseNativeCapabilityFaces } from '../../scripts/engine-scenario-coverage.mjs';
import { FakeKapServer } from '../helpers/engineCompatibility/kimiDriver';
import { assertBuildStreamProjection } from './replay';

const CAP_SOURCE = readFileSync(join(process.cwd(), 'src', 'shared', 'engineCapabilities.ts'), 'utf8');
const { nativeByEngine } = parseNativeCapabilityFaces(CAP_SOURCE);

const tempRoots: string[] = [];
const prevFetch = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = prevFetch;
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function createEnv(engine: EngineId) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `cs-journey-${engine}-`)));
  const userData = join(root, 'userData');
  const cwd = join(root, 'cwd');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(join(userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  electronState.userData = userData;
  tempRoots.push(root);
  return { root, userData, cwd, sessionsDir };
}

class MemoryRecorder {
  readonly lines: Array<{ channel: string; direction: string; payload: unknown }> = [];
  record(channel: string, direction: string, payload: unknown): void {
    this.lines.push({ channel, direction, payload });
  }
}

function createPipeline(engine: EngineId, sessionId: string, cwd: string) {
  const observer = createScenarioObserver('journey');
  const ledger = createInvariantLedger({ requireBackgroundQuiescence: true, engine });
  let messages: ReturnType<typeof foldMessages> = [];
  let seq = 0;
  let planMode = false;
  let turnIdOffset = 0;
  let maxMappedTurnId = 0;
  let awaitingEpochTurnBase = false;

  const emit = (rawEvent: EngineEvent): void => {
    let event = rawEvent;
    if (event.type === 'turn.started') {
      if (awaitingEpochTurnBase) {
        turnIdOffset = maxMappedTurnId;
        awaitingEpochTurnBase = false;
      }
      const mapped = event.turnId + turnIdOffset;
      if (mapped > maxMappedTurnId) maxMappedTurnId = mapped;
      event = { ...event, turnId: mapped };
    } else if ('turnId' in event && typeof event.turnId === 'number') {
      const mapped = event.turnId + turnIdOffset;
      if (mapped > maxMappedTurnId) maxMappedTurnId = mapped;
      event = { ...event, turnId: mapped };
    }
    observer.emit(event);
    ledger.observe(sessionId, event, engine);
    if (event.type === 'modes.update') planMode = event.planMode;
    const ctx: FoldCtx = {
      ...buildFoldCtx({ event, engine, modelId: 'journey-model', planModeBefore: planMode }),
      cwd,
      now: () => 1_700_000_000_000 + ++seq,
      uuid: () => `j-msg-${seq}`,
    };
    messages = foldMessages(messages, event, ctx);
  };

  return {
    observer,
    ledger,
    emit,
    beginNewAdapterEpoch: () => { awaitingEpochTurnBase = true; },
    getMessages: () => messages,
  };
}

function writeClaudeJourneyCli(scriptPath: string, cwd: string): void {
  const code = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
if (process.argv.includes('--version')) { process.stdout.write('2.1.322 (Claude Code)\\n'); process.exit(0); }
const path = require('node:path');
const readline = require('node:readline');
const CWD = ${JSON.stringify(cwd)};
const argValue = (flag) => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
};
const SESSION_ID = argValue('--resume') || argValue('--session-id') || 'claude-j-sess';
const out = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let turn = 0;
let pendingQuestion = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    if (msg.request?.subtype === 'compact') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 5000 } });
      out({ type: 'system', subtype: 'compact_result', subtype_status: 'completed', tokens_after: 1200 });
      out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 5 });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'control_response' && pendingQuestion) {
    pendingQuestion = false;
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_QUESTION_OK' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 50, output_tokens: 25 }, duration_ms: 10 });
    return;
  }
  if (msg.type !== 'user') return;
  const rawContent = msg.message?.content;
  const text = Array.isArray(rawContent) ? rawContent.map((b) => b?.text ?? '').join(' ') : String(rawContent ?? '');
  turn += 1;
  if (turn === 1) {
    out({ type: 'system', subtype: 'init', session_id: SESSION_ID, capabilities: ['msg_lifecycle_v1'] });
  }
  if (text.includes('WIRE_EDIT.txt')) {
    fs.writeFileSync(path.join(CWD, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-edit', name: 'Write', input: { file_path: path.join(CWD, 'WIRE_EDIT.txt'), content: 'WIRE_EDIT_OK' } }] } });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-edit', content: 'ok' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 20, output_tokens: 10 }, duration_ms: 10 });
  } else if (text.includes('run_in_background')) {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-bg', name: 'Bash', input: { command: 'echo WIRE_BG_DONE', run_in_background: true } }] } });
    out({ type: 'system', subtype: 'task_started', task_id: 'bg-j-1', tool_use_id: 'tu-bg', task_type: 'local_bash', is_backgrounded: true });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-bg', content: 'started' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 20, output_tokens: 10 }, duration_ms: 5 });
    setImmediate(() => {
      out({ type: 'system', subtype: 'task_notification', task_id: 'bg-j-1', tool_use_id: 'tu-bg', status: 'completed', summary: 'WIRE_BG_DONE' });
      out({ type: 'system', subtype: 'init', session_id: SESSION_ID, capabilities: ['msg_lifecycle_v1'] });
      out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_BG_DONE' }] } });
      out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 5 });
    });
  } else if (text.includes('SUBAGENT_OK')) {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-sub', name: 'Agent', input: { prompt: 'SUBAGENT_OK', subagent_type: 'Explore', description: 'sub' } }] } });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-sub', content: 'SUBAGENT_OK' }] }, tool_use_result: { status: 'completed', totalDurationMs: 10, totalTokens: 30, totalToolUseCount: 1 } });
    setTimeout(() => {
      out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 40, output_tokens: 20 }, duration_ms: 10 });
    }, 550);
  } else if (text.includes('ask_user')) {
    pendingQuestion = true;
    out({ type: 'control_request', request_id: 'q-j-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Pick?', header: 'Pick', multiSelect: false, options: [{ label: 'yes', description: 'y' }, { label: 'no', description: 'n' }] }] } } });
  } else if (text.includes('CPU pipeline')) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Pipeline part 1' } } });
  } else if (text.includes('branch prediction')) {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Steer done' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 70, output_tokens: 35 }, duration_ms: 10 });
  } else if (text.trim() === '/compact') {
    out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 5000 } });
    out({ type: 'system', subtype: 'compact_result', subtype_status: 'completed', tokens_after: 1200 });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 5 });
  } else {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_RESUME_B 42' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 80, output_tokens: 40 }, duration_ms: 10 });
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

function writeCodexJourneyCli(scriptPath: string, cwd: string): void {
  const code = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.169.0\\n'); process.exit(0); }
const readline = require('node:readline');
const CWD = ${JSON.stringify(cwd)};
const out = (f) => process.stdout.write(JSON.stringify(f) + '\\n');
let tSeq = 0;
let pendingQuestionTurn = null;
let activeSteerTurn = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    out({ id: msg.id, result: { userAgent: 'codex-journey/0.169.0' } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    out({ id: msg.id, result: { thread: { id: 'thr-journey' }, model: 'o3', cwd: CWD } });
    return;
  }
  if (msg.method === 'turn/steer') {
    out({ id: msg.id, result: {} });
    if (activeSteerTurn) {
      const tid = activeSteerTurn;
      activeSteerTurn = null;
      out({ method: 'item/agentMessage/delta', params: { threadId: 'thr-journey', turnId: tid, delta: 'Steer done' } });
      out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'thread/compact/start') {
    out({ id: msg.id, result: {} });
    const tid = 'ct-1';
    out({ method: 'turn/started', params: { threadId: 'thr-journey', turn: { id: tid } } });
    out({ method: 'item/started', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'ci-1', type: 'contextCompaction' } } });
    out({ method: 'item/completed', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'ci-1', type: 'contextCompaction' } } });
    out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    return;
  }
  if (msg.id === 901 && pendingQuestionTurn) {
    const tid = pendingQuestionTurn;
    pendingQuestionTurn = null;
    out({ method: 'item/agentMessage/delta', params: { threadId: 'thr-journey', turnId: tid, delta: 'WIRE_QUESTION_OK' } });
    out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    tSeq += 1;
    const tid = 'turn-j-' + tSeq;
    const text = String(msg.params?.input?.[0]?.text ?? '');
    out({ id: msg.id, result: { turn: { id: tid } } });
    out({ method: 'turn/started', params: { threadId: 'thr-journey', turn: { id: tid } } });
    if (text.includes('WIRE_EDIT.txt')) {
      fs.writeFileSync(path.join(CWD, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
      out({ method: 'item/started', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'fc-1', type: 'fileChange', changes: [{ path: path.join(CWD, 'WIRE_EDIT.txt'), kind: { type: 'create' }, diff: '+WIRE_EDIT_OK' }] } } });
      out({ method: 'item/completed', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'fc-1', type: 'fileChange', status: 'completed', changes: [{ path: path.join(CWD, 'WIRE_EDIT.txt'), kind: { type: 'create' }, diff: '+WIRE_EDIT_OK' }] } } });
      out({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr-journey', tokenUsage: { last: { inputTokens: 15, outputTokens: 5, cachedInputTokens: 0, totalTokens: 20 }, total: { inputTokens: 15, outputTokens: 5, cachedInputTokens: 0 }, modelContextWindow: 200000 } } });
      out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    } else if (text.includes('run_in_background')) {
      out({ method: 'item/started', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-bg-1', type: 'collabAgentToolCall', tool: 'spawn_agent', receiverThreadIds: ['child-bg-1'], prompt: 'bg shell', status: 'inProgress' } } });
      out({ method: 'item/completed', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-bg-1', type: 'collabAgentToolCall', tool: 'spawn_agent', receiverThreadIds: ['child-bg-1'], prompt: 'bg shell', status: 'completed' } } });
      out({ method: 'turn/completed', params: { threadId: 'child-bg-1', turn: { id: 'child-bg-turn-1', status: 'completed' } } });
      out({ method: 'item/started', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-bg-wait', type: 'collabAgentToolCall', tool: 'wait_agent', receiverThreadIds: ['child-bg-1'], status: 'inProgress' } } });
      out({ method: 'item/completed', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-bg-wait', type: 'collabAgentToolCall', tool: 'wait_agent', receiverThreadIds: ['child-bg-1'], status: 'completed' } } });
      out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    } else if (text.includes('SUBAGENT_OK')) {
      out({ method: 'item/started', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-1', type: 'subAgentActivity', agentThreadId: 'sub-thr-1', kind: 'started', agentPath: '/agent/explore' } } });
      out({ method: 'turn/completed', params: { threadId: 'sub-thr-1', turn: { id: 'sub-thr-turn-1', status: 'completed' } } });
      out({ method: 'item/completed', params: { threadId: 'thr-journey', turnId: tid, item: { id: 'sub-1', type: 'subAgentActivity', agentThreadId: 'sub-thr-1', kind: 'completed', agentPath: '/agent/explore' } } });
      out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    } else if (text.includes('ask_user')) {
      pendingQuestionTurn = tid;
      out({ id: 901, method: 'item/tool/requestUserInput', params: { threadId: 'thr-journey', turnId: tid, itemId: 'qi-1', questions: [{ id: 'q1', header: 'Choice', question: 'Pick?', options: [{ label: 'yes', description: 'y' }, { label: 'no', description: 'n' }] }] } });
    } else if (text.includes('CPU pipeline')) {
      activeSteerTurn = tid;
      out({ method: 'item/agentMessage/delta', params: { threadId: 'thr-journey', turnId: tid, delta: 'Part 1 ' } });
    } else {
      out({ method: 'item/agentMessage/delta', params: { threadId: 'thr-journey', turnId: tid, delta: 'WIRE_RESUME_B 42' } });
      out({ method: 'turn/completed', params: { threadId: 'thr-journey', turn: { id: tid, status: 'completed' } } });
    }
    return;
  }
  if (msg.id !== undefined && msg.method) out({ id: msg.id, result: {} });
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

function writeAgyJourneyCli(scriptPath: string, cwd: string): void {
  const code = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const CWD = ${JSON.stringify(cwd)};
const out = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');
let pendingElicitationId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    out({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.8' }, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    out({ id: msg.id, result: { sessionId: 'agy-j-sess', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } });
    return;
  }
  if (msg.id === 902 && pendingElicitationId) {
    const pid = pendingElicitationId;
    pendingElicitationId = null;
    out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WIRE_QUESTION_OK' } } } });
    out({ id: pid, result: { stopReason: 'end_turn', usage: { inputTokens: 25, outputTokens: 5, totalTokens: 30 } } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = String(msg.params?.prompt?.[0]?.text ?? '');
    if (text.includes('WIRE_EDIT.txt')) {
      fs.writeFileSync(path.join(CWD, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call', toolCallId: 'agy-edit', title: 'write_to_file', kind: 'edit', status: 'in_progress', locations: [{ path: path.join(CWD, 'WIRE_EDIT.txt') }] } } });
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy-edit', status: 'completed' } } });
      out({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
    } else if (text.includes('WaitMsBeforeAsync') || text.includes('run_in_background')) {
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call', toolCallId: 'agy-bg', title: 'run_command', kind: 'execute', status: 'in_progress' } } });
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy-bg', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: agy-j-sess/task-1' } }] } } });
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<SYSTEM_MESSAGE>\\n[Message]\\nsender=agy-j-sess/task-1\\ncontent=Task id "agy-j-sess/task-1" finished with result:\\nCommand exited with code 0\\n</SYSTEM_MESSAGE>' } } } });
      out({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 } } });
    } else if (text.includes('SUBAGENT_OK')) {
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call', toolCallId: 'agy-sub', title: 'invoke_subagent', kind: 'other', status: 'in_progress', rawInput: { prompt: 'SUBAGENT_OK', type_name: 'research' } } } });
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'tool_call_update', toolCallId: 'agy-sub', status: 'completed', rawOutput: 'SUBAGENT_OK' } } });
      out({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } } });
    } else if (text.includes('ask_user')) {
      pendingElicitationId = msg.id;
      out({ id: 902, method: 'elicitation/create', params: { sessionId: 'agy-j-sess', toolCallId: 'agy-q-tc', mode: 'form', message: 'Pick?', requestedSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Pick?', oneOf: [{ const: 'yes', title: 'yes' }, { const: 'no', title: 'no' }] } } } } });
    } else {
      out({ method: 'session/update', params: { sessionId: 'agy-j-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WIRE_RESUME_B 42' } } } });
      out({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } } });
    }
    return;
  }
  if (msg.id !== undefined && msg.method) out({ id: msg.id, result: {} });
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
}

class JourneyOmpTransport extends OmpTransport {
  private readonly cb: OmpTransportOptions;
  private readonly cwd: string;
  private seq = 0;

  constructor(cb: OmpTransportOptions, cwd: string) {
    super(cb);
    this.cb = cb;
    this.cwd = cwd;
  }

  override get maxOutboundBytes(): number {
    return 1024 * 1024;
  }

  override newId(): string {
    return `omp-j-${++this.seq}`;
  }

  override async start(): Promise<void> {
    // handshake stub
  }

  override request(command: OmpFrame): Promise<OmpFrame> {
    const id = String(command.id ?? this.newId());
    const type = String(command.type ?? '');
    if (type === 'negotiate_protocol') {
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { protocolVersion: 2 } });
    }
    if (type === 'get_state') {
      return Promise.resolve({
        type: 'response',
        id,
        command: type,
        success: true,
        data: { sessionFile: join(this.cwd, 'omp-session.jsonl'), model: { provider: 'wb', id: 'deepseek-v4.1-flash', contextWindow: 200_000 } },
      });
    }
    if (type === 'get_available_models') {
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { models: [{ provider: 'wb', id: 'deepseek-v4.1-flash', contextWindow: 200_000 }] } });
    }
    if (type === 'get_available_commands') {
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { commands: [] } });
    }
    if (type === 'compact') {
      setImmediate(() => {
        this.cb.onFrame?.({ type: 'auto_compaction_start', reason: 'manual', action: 'compact' });
        this.cb.onFrame?.({ type: 'auto_compaction_end', aborted: false, willRetry: false, result: { tokensBefore: 5000, tokensAfter: 1200 } });
      });
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { tokensBefore: 5000, summary: 'ok', firstKeptEntryId: 'e1' } });
    }
    if (type === 'steer') {
      const pid = this.pendingSteerPromptId;
      this.pendingSteerPromptId = undefined;
      if (pid) {
        setImmediate(() => {
          this.cb.onFrame?.({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Part 1 Steer' }] } });
          this.cb.onFrame?.({ type: 'prompt_result', id: pid, status: 'completed' });
        });
      }
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { queued: false } });
    }
    if (type === 'prompt') {
      const text = String(command.message ?? '');
      setImmediate(() => {
        if (text.includes('WIRE_EDIT.txt')) {
          writeFileSync(join(this.cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
          this.cb.onFrame?.({ type: 'tool_execution_start', toolCallId: 'omp-edit', toolName: 'write', args: { path: join(this.cwd, 'WIRE_EDIT.txt') } });
          this.cb.onFrame?.({ type: 'tool_execution_end', toolCallId: 'omp-edit', toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
          this.cb.onFrame?.({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_EDIT_DONE' }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } } });
          this.cb.onFrame?.({ type: 'prompt_result', id, status: 'completed' });
        } else if (text.includes('run_in_background')) {
          this.cb.onFrame?.({ type: 'tool_execution_start', toolCallId: 'omp-bg', toolName: 'bash', args: { command: 'sleep 1' }, async: true });
          this.cb.onFrame?.({ type: 'tool_execution_end', toolCallId: 'omp-bg', toolName: 'bash', isError: false, details: { async: { state: 'completed', jobId: 'j1' } }, result: { content: [{ type: 'text', text: 'done' }] } });
          this.cb.onFrame?.({ type: 'prompt_result', id, status: 'completed' });
        } else if (text.includes('SUBAGENT_OK')) {
          this.cb.onFrame?.({ type: 'tool_execution_start', toolCallId: 'omp-sub', toolName: 'task', args: { task: 'SUBAGENT_OK', agent: 'Explore' } });
          this.cb.onFrame?.({ type: 'tool_execution_end', toolCallId: 'omp-sub', toolName: 'task', isError: false, result: { content: [{ type: 'text', text: 'SUBAGENT_OK' }] } });
          this.cb.onFrame?.({ type: 'prompt_result', id, status: 'completed' });
        } else if (text.includes('ask_user')) {
          this.pendingQuestionPromptId = id;
          this.cb.onFrame?.({ type: 'extension_ui_request', id: 'ui-q-1', method: 'ask', questions: [{ id: 'q1', header: 'Q', question: 'Pick?', options: [{ label: 'yes' }, { label: 'no' }] }] });
        } else if (text.includes('CPU pipeline')) {
          this.pendingSteerPromptId = id;
          this.cb.onFrame?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Part 1 ' } });
        } else {
          this.cb.onFrame?.({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_RESUME_B 42' }] } });
          this.cb.onFrame?.({ type: 'prompt_result', id, status: 'completed' });
        }
      });
      return Promise.resolve({ type: 'response', id, command: type, success: true, data: { queued: false } });
    }
    return Promise.resolve({ type: 'response', id, command: type, success: true, data: {} });
  }

  private pendingQuestionPromptId: string | undefined;
  private pendingSteerPromptId: string | undefined;

  override send(): void {
    const pid = this.pendingQuestionPromptId;
    this.pendingQuestionPromptId = undefined;
    if (pid) {
      setImmediate(() => {
        this.cb.onFrame?.({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_QUESTION_OK' }] } });
        this.cb.onFrame?.({ type: 'prompt_result', id: pid, status: 'completed' });
      });
    }
  }
  override async dispose(): Promise<void> {
    /* closed */
  }
}

describe('P1.5 journey 复合场景（能力面裁剪 + 19 条不变量 + 台账归零 + 用量守恒）', () => {
  it('按能力面裁剪 8 家引擎的 journey 阶段清单', () => {
    expect(clipJourneyStages('claude', nativeByEngine.claude)).toEqual([
      'edit', 'background', 'subagent', 'question', 'steer', 'compact', 'resume',
    ]);
    expect(clipJourneyStages('antigravity', nativeByEngine.antigravity)).toEqual([
      'edit', 'background', 'subagent', 'question', 'resume',
    ]);
    expect(clipJourneyStages('pi', nativeByEngine.pi)).toEqual([
      'edit', 'question', 'steer', 'compact', 'resume',
    ]);
  });

  it('claude：真实 ClaudeAdapter 全阶段 journey 通过 19 条不变量与结局断言', async () => {
    const { root, cwd } = createEnv('claude');
    const scriptPath = join(root, 'fake-claude-journey.cjs');
    writeClaudeJourneyCli(scriptPath, cwd);
    const pipe = createPipeline('claude', 'j-claude', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('claude', nativeByEngine.claude);

    const report = await runJourneyPhases({
      engine: 'claude',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new ClaudeAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            cliEntry: scriptPath,
            ...extra,
          },
          (ev) => {
            rec.record('proc', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });

    assertScenarioOutcome('journey', report, cwd, 'claude');
    expect(pipe.ledger.finalize('j-claude').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/claude');
  });

  it('codex：真实 CodexAdapter 全阶段 journey 通过 19 条不变量与结局断言', async () => {
    const { root, cwd } = createEnv('codex');
    const scriptPath = join(root, 'fake-codex-journey.cjs');
    writeCodexJourneyCli(scriptPath, cwd);
    const pipe = createPipeline('codex', 'j-codex', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('codex', nativeByEngine.codex);

    const report = await runJourneyPhases({
      engine: 'codex',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new CodexAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            cliEntry: scriptPath,
            ...extra,
          },
          (ev) => {
            rec.record('proc', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });
    assertScenarioOutcome('journey', report, cwd, 'codex');
    expect(pipe.ledger.finalize('j-codex').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/codex');
  });

  it('antigravity：真实 AntigravityAdapter（裁剪 steer/compact）journey 通过 19 条不变量', async () => {
    const { root, cwd } = createEnv('antigravity');
    const scriptPath = join(root, 'fake-agy-journey.cjs');
    writeAgyJourneyCli(scriptPath, cwd);
    const pipe = createPipeline('antigravity', 'j-agy', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('antigravity', nativeByEngine.antigravity);
    expect(stages).toEqual(['edit', 'background', 'subagent', 'question', 'resume']);

    const report = await runJourneyPhases({
      engine: 'antigravity',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new AntigravityAdapter(
          {
            cwd,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
            probeVersion: () => '1.5.8',
            resolveSpawn: () => ({ command: process.execPath, args: [scriptPath], label: 'fake-acp', installType: 'path' }),
            createProcess: (options) =>
              createAntigravityAcpProcess({ ...options, command: process.execPath, args: [scriptPath], shell: false }),
            ...extra,
          },
          (ev) => {
            rec.record('proc', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });
    assertScenarioOutcome('journey', report, cwd, 'antigravity');
    expect(pipe.ledger.finalize('j-agy').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/antigravity');
  });

  it('omp：真实 OmpAdapter（edit/background/subagent/question/steer/compact/resume）journey 通过 19 条不变量', async () => {
    const { cwd, sessionsDir } = createEnv('omp');
    const pipe = createPipeline('omp', 'j-omp', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('omp', nativeByEngine.omp);

    const report = await runJourneyPhases({
      engine: 'omp',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new OmpAdapter(
          {
            cwd,
            sessionDir: sessionsDir,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            createTransport: (opts) => new JourneyOmpTransport(opts, cwd),
            ...extra,
          },
          (ev) => {
            rec.record('rpc', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });

    assertScenarioOutcome('journey', report, cwd, 'omp');
    expect(pipe.ledger.finalize('j-omp').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/omp');
  });

  it('pi：真实 PiAdapter（裁剪 background/subagent）journey 通过 19 条不变量', async () => {
    const { cwd, sessionsDir } = createEnv('pi');
    const pipe = createPipeline('pi', 'j-pi', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('pi', nativeByEngine.pi);
    expect(stages).toEqual(['edit', 'question', 'steer', 'compact', 'resume']);

    const piSessionFile = join(sessionsDir, 'pi-j.jsonl');
    writeFileSync(piSessionFile, '');
    const report = await runJourneyPhases({
      engine: 'pi',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        const ch = new FakePiChannel();
        ch.stateOverride = { sessionFile: piSessionFile };
        let questionOpen = false;
        let steerOpen = false;
        const prevWrite = ch.write.bind(ch);
        ch.write = (frame) => {
          prevWrite(frame);
          if (frame.type === 'extension_ui_response' && questionOpen) {
            questionOpen = false;
            setImmediate(() => {
              ch.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_QUESTION_OK' }] } });
              ch.emit({ type: 'agent_settled', aborted: false });
            });
          }
        };
        ch.responder = (cmd) => {
          if (cmd.type === 'steer' && steerOpen) {
            steerOpen = false;
            setImmediate(() => {
              ch.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Part 1 Steer' }] } });
              ch.emit({ type: 'agent_settled', aborted: false });
            });
            return { success: true, data: { disposition: 'queued' } };
          }
          if (cmd.type === 'prompt') {
            const text = String(cmd.message ?? '');
            setImmediate(() => {
              if (text.includes('WIRE_EDIT.txt')) {
                writeFileSync(join(cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
                ch.emit({ type: 'tool_execution_start', toolCallId: 'pi-e1', toolName: 'write', args: { path: join(cwd, 'WIRE_EDIT.txt') } });
                ch.emit({ type: 'tool_execution_end', toolCallId: 'pi-e1', toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
                ch.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } } });
                ch.emit({ type: 'agent_settled', aborted: false });
              } else if (text.includes('ask_user')) {
                questionOpen = true;
                ch.emit({ type: 'extension_ui_request', id: 'pi-q-1', method: 'select', title: 'Pick?', options: ['yes', 'no'] });
              } else if (text.includes('CPU pipeline')) {
                steerOpen = true;
                ch.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Part 1 ' } });
              } else {
                ch.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'WIRE_RESUME_B 42' }] } });
                ch.emit({ type: 'agent_settled', aborted: false });
              }
            });
            return { success: true, data: { disposition: 'started' } };
          }
          if (cmd.type === 'compact') {
            setImmediate(() => {
              ch.emit({ type: 'compaction_start' });
              ch.emit({ type: 'compaction_end', aborted: false, willRetry: false, result: { tokensBefore: 4000 } });
            });
          }
          return undefined;
        };
        return new PiAdapter(
          {
            cwd,
            sessionDir: sessionsDir,
            permissionMode: 'default',
            turnTimeoutMin: 0,
            createChannel: (opts) => ch.attach(opts),
            // 与 `PI_MIN_VERSION` 同步（≥1.6.0）：否则版本门会把这条 pi journey 挡在 start()。
            probeVersion: () => '1.6.0',
            resolveSpawn: (args) => ({ command: 'pi', args }),
            ...extra,
          },
          (ev) => {
            rec.record('rpc', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });

    assertScenarioOutcome('journey', report, cwd, 'pi');
    expect(pipe.ledger.finalize('j-pi').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/pi');
  });

  it('kimi：真实 KimiKapAdapter 全阶段 journey 通过 19 条不变量与结局断言', async () => {
    const { cwd } = createEnv('kimi');
    const pipe = createPipeline('kimi', 'j-kimi', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('kimi', nativeByEngine.kimi);
    const kap = await FakeKapServer.start({ sessionId: 'kap-j-1' });
    const origin = kap.origin;
    let pSeq = 0;
    let ord = 0;
    let activeTurnEid = '';
    let activeTurnOrd = 0;
    let activeTurnStart = '';
    let steerPending = false;
    let pendingInteractionPromptId = '';
    const nowIso = () => new Date().toISOString();
    const endTurnPayload = (eid: string, ordinal: number, startedAt: string) => ({
      turn_id: eid,
      ordinal,
      kind: 'agent' as const,
      status: 'ended' as const,
      outcome: 'completed' as const,
      started_at: startedAt,
      ended_at: nowIso(),
      duration_ms: 10,
      steps: [
        {
          index: 0,
          outcome: 'completed' as const,
          started_at: startedAt,
          ended_at: nowIso(),
          usage: { input_other: 10, output: 5, input_cache_read: 0, input_cache_creation: 0 },
        },
      ],
    });
    const origFetch = prevFetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.startsWith(origin) && new URL(urlStr).pathname.endsWith('/prompts') && steerPending) {
        steerPending = false;
        const pidSteer = `p-steer-${++pSeq}`;
        const t = activeTurnEid;
        const o = activeTurnOrd;
        const st = activeTurnStart;
        setImmediate(() => {
          kap.sendItemStarted(t, { item_id: `u-s-${pSeq}`, type: 'user_message', status: 'ended', placement: 'steer', prompt_ids: [pidSteer], origin: { kind: 'user' }, text: 'branch prediction', created_at: nowIso() });
          kap.sendItemDelta(t, `a-s-${t}`, 'Steer done', 'text');
          kap.sendItemEnded(t, { item_id: `a-s-${t}`, type: 'assistant_message', status: 'ended', outcome: 'completed', text: 'Part 1 Steer done', created_at: nowIso() });
          kap.sendTurnEnded(endTurnPayload(t, o, st));
        });
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { prompt_id: pidSteer, status: 'queued' } }), { status: 200 });
      }
      const res = await origFetch(input, init);
      if (!urlStr.startsWith(origin)) return res;
      const pathname = new URL(urlStr).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (pathname.endsWith(':compact')) {
        const sysTid = `sys-cmp-${++ord}`;
        const curOrd = ord;
        const st = nowIso();
        setImmediate(() => {
          kap.sendTurnStarted({ turn_id: sysTid, ordinal: curOrd, kind: 'system', status: 'running', started_at: st, steps: [] });
          kap.sendItemStarted(sysTid, { item_id: 'cmp-1', type: 'system', kind: 'compaction', trigger: 'manual', status: 'running', created_at: st });
          kap.sendItemEnded(sysTid, { item_id: 'cmp-1', type: 'system', kind: 'compaction', trigger: 'manual', status: 'ended', outcome: 'completed', tokens_before: 5000, tokens_after: 1000, created_at: nowIso() });
          kap.sendTurnEnded({ turn_id: sysTid, ordinal: curOrd, kind: 'system', status: 'ended', outcome: 'completed', started_at: st, ended_at: nowIso(), duration_ms: 5, steps: [] });
        });
      } else if (pathname.includes('/interactions/') && pendingInteractionPromptId) {
        pendingInteractionPromptId = '';
        const t = activeTurnEid;
        const o = activeTurnOrd;
        const st = activeTurnStart;
        setImmediate(() => {
          kap.sendInteraction({ interactionId: 'k-iq-1', kind: 'question', status: 'ended', outcome: 'answered', response: { answers: { q1: 'yes' } } });
          kap.sendItemStarted(t, { item_id: 'a-q', type: 'assistant_message', status: 'ended', outcome: 'completed', text: 'WIRE_QUESTION_OK', created_at: nowIso() });
          kap.sendTurnEnded(endTurnPayload(t, o, st));
        });
      } else if (pathname.endsWith('/prompts')) {
        const clone = res.clone();
        const parsedRes = (await clone.json()) as { data?: { prompt_id?: string } };
        const pid = parsedRes.data?.prompt_id ?? kap.promptId;
        const text = String((body.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? (body.input as Array<{ text?: string }> | undefined)?.[0]?.text ?? '');
        const eid = `et-${++pSeq}`;
        const curOrd = ++ord;
        const st = nowIso();
        activeTurnEid = eid;
        activeTurnOrd = curOrd;
        activeTurnStart = st;
        setImmediate(() => {
          kap.sendTurnStarted({ turn_id: eid, ordinal: curOrd, kind: 'agent', status: 'running', started_at: st, steps: [] });
          kap.sendItemStarted(eid, { item_id: `u-${eid}`, type: 'user_message', status: 'ended', placement: 'opener', prompt_ids: [pid], origin: { kind: 'user' }, text, created_at: st });
          if (text.includes('WIRE_EDIT.txt')) {
            writeFileSync(join(cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
            kap.sendItemStarted(eid, { item_id: 'k-e1', type: 'tool_call', status: 'running', name: 'WriteFile', input: { path: join(cwd, 'WIRE_EDIT.txt') }, created_at: st });
            kap.sendItemEnded(eid, { item_id: 'k-e1', type: 'tool_call', status: 'ended', outcome: 'completed', name: 'WriteFile', output: 'ok', created_at: nowIso() });
            kap.sendTurnEnded(endTurnPayload(eid, curOrd, st));
          } else if (text.includes('run_in_background')) {
            kap.sendTask({ task_id: 'k-bg-1', kind: 'shell', detached: true, command: 'sleep 5; echo WIRE_BG_DONE', description: 'sleep', status: 'running' });
            kap.sendTask({ task_id: 'k-bg-1', kind: 'shell', detached: true, command: 'sleep 5; echo WIRE_BG_DONE', description: 'sleep', status: 'ended', outcome: 'completed' });
            kap.sendTurnEnded(endTurnPayload(eid, curOrd, st));
            const contEid = `et-bg-${++pSeq}`;
            const contOrd = ++ord;
            const contSt = nowIso();
            setImmediate(() => {
              kap.sendTurnStarted({ turn_id: contEid, ordinal: contOrd, kind: 'agent', status: 'running', started_at: contSt, steps: [] });
              kap.sendItemStarted(contEid, { item_id: `a-bg-${contEid}`, type: 'assistant_message', status: 'ended', outcome: 'completed', text: 'WIRE_BG_DONE', created_at: contSt });
              kap.sendTurnEnded(endTurnPayload(contEid, contOrd, contSt));
            });
          } else if (text.includes('SUBAGENT_OK')) {
            kap.sendItemStarted(eid, { item_id: 'k-sub-1', type: 'tool_call', status: 'running', name: 'Agent', input: { prompt: 'SUBAGENT_OK', description: 'Explore' }, display: { kind: 'agent_call', agent_name: 'Explore', prompt: 'SUBAGENT_OK' }, agent_refs: [{ agent_id: 'child-k-1', role: 'child' }], created_at: st });
            kap.sendItemEnded(eid, { item_id: 'k-sub-1', type: 'tool_call', status: 'ended', outcome: 'completed', name: 'Agent', output: 'SUBAGENT_OK', created_at: nowIso() });
            kap.sendTurnEnded(endTurnPayload(eid, curOrd, st));
          } else if (text.includes('ask_user')) {
            pendingInteractionPromptId = pid;
            kap.sendInteraction({ interactionId: 'k-iq-1', kind: 'question', status: 'pending', request: { question_id: 'k-iq-1', questions: [{ id: 'q1', header: 'Q', question: 'Pick?', options: [{ id: 'yes', label: 'yes' }, { id: 'no', label: 'no' }] }] } });
          } else if (text.includes('CPU pipeline')) {
            steerPending = true;
            kap.sendItemStarted(eid, { item_id: `a-s-${eid}`, type: 'assistant_message', status: 'running', text: 'Part 1 ', created_at: st });
          } else {
            kap.sendItemStarted(eid, { item_id: `a-r-${eid}`, type: 'assistant_message', status: 'ended', outcome: 'completed', text: 'WIRE_RESUME_B 42', created_at: nowIso() });
            kap.sendTurnEnded(endTurnPayload(eid, curOrd, st));
          }
        });
      }
      return res;
    }) as typeof globalThis.fetch;

    try {
      const report = await runJourneyPhases({
        engine: 'kimi',
        args: { journeyStages: stages, settleMs: 0 },
        observer: pipe.observer,
        recorder: rec,
        makeAdapter: (extra = {}) => {
          if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
          const host = new KapServerHost();
          host.ensure = async () => kap.info;
          host.fetchServerMeta = async () => ({ serverVersion: '2.7.2' });
          host.fetchModelCatalog = async () => ({ defaultModel: 'kimi/k2', models: [] });
          return new KimiKapAdapter(
            { host, cwd, permissionMode: 'default', turnTimeoutMin: 0, ...extra },
            (ev) => {
              rec.record('ws', 'in', ev);
              pipe.emit(ev);
            },
          );
        },
      });
      assertScenarioOutcome('journey', report, cwd, 'kimi');
      expect(pipe.ledger.finalize('j-kimi').violations).toEqual([]);
      const msgs = pipe.getMessages();
      assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/kimi');
    } finally {
      await kap.close().catch(() => undefined);
    }
  });

  it('opencode：真实 OpencodeAdapter 全阶段 journey 通过 19 条不变量与结局断言', async () => {
    const { cwd } = createEnv('opencode');
    const pipe = createPipeline('opencode', 'j-opencode', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('opencode', nativeByEngine.opencode);
    const hubSubs = new Map<string, (ev: OpencodeSseEvent) => void>();
    const emitParent = (ev: OpencodeSseEvent) => hubSubs.get('oc-j-1')?.(ev);
    let dirCb: ((ev: OpencodeSseEvent) => void) | undefined;
    const host: OpencodeServerHostLike = {
      running: true,
      gen: 1,
      url: 'http://127.0.0.1:49101',
      ensure: async () => 'http://127.0.0.1:49101',
      getCatalog: async (): Promise<OpencodeCatalog> => ({ models: [], defaults: {}, settled: true }),
      headers: () => ({}),
      onExit: () => () => {},
      stop: () => {},
    };
    const hub: OpencodeEventHubLike = {
      subscribe: (_dir, sid, fn) => {
        hubSubs.set(sid, fn);
        return () => { if (hubSubs.get(sid) === fn) hubSubs.delete(sid); };
      },
      subscribeDirectory: (_dir, fn) => {
        dirCb = fn;
        return () => { if (dirCb === fn) dirCb = undefined; };
      },
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (pathname === '/api/session' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({ data: { id: 'oc-j-1', location: { directory: cwd } } }), { status: 200 });
      }
      if (/^\/api\/session\/[^/]+$/.test(pathname)) {
        return new Response(JSON.stringify({ data: { id: 'oc-j-1', location: { directory: cwd } } }), { status: 200 });
      }
      if (pathname === '/api/command') return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (pathname.endsWith('/compact')) {
        setImmediate(() => {
          emitParent({ type: 'session.compaction.started', data: { sessionID: 'oc-j-1' } });
          emitParent({ type: 'session.compaction.ended', data: { sessionID: 'oc-j-1' } });
          emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
        });
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
      }
      if (/\/form\/[^/]+\/reply$/.test(pathname)) {
        setImmediate(() => {
          emitParent({ type: 'session.text.delta', data: { sessionID: 'oc-j-1', delta: 'WIRE_QUESTION_OK' } });
          emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
        });
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
      }
      if (pathname.endsWith('/prompt')) {
        const text = String(body.text ?? (body.parts as Array<{ text?: string }> | undefined)?.[0]?.text ?? '');
        if (body.delivery === 'steer') {
          setImmediate(() => {
            emitParent({ type: 'session.inbox.delivered', data: { sessionID: 'oc-j-1', inboxID: 'oc-steer-1' } });
            emitParent({ type: 'session.text.delta', data: { sessionID: 'oc-j-1', delta: 'Steer done' } });
            emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
          });
          return new Response(JSON.stringify({ data: { id: 'oc-steer-1', delivery: 'steer' } }), { status: 200 });
        }
        setImmediate(() => {
          if (text.includes('WIRE_EDIT.txt')) {
            writeFileSync(join(cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
            emitParent({ type: 'session.tool.called', data: { sessionID: 'oc-j-1', id: 'oc-e1', name: 'write', input: { filePath: join(cwd, 'WIRE_EDIT.txt') } } });
            emitParent({ type: 'session.tool.success', data: { sessionID: 'oc-j-1', id: 'oc-e1', name: 'write', output: 'ok', metadata: {} } });
            emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
          } else if (text.includes('run_in_background') || text.includes('background: true')) {
            emitParent({ type: 'session.tool.called', data: { sessionID: 'oc-j-1', id: 'oc-bg-1', name: 'subagent', input: { background: true, prompt: 'bg' } } });
            dirCb?.({ type: 'session.created', data: { sessionID: 'oc-child-1', parentID: 'oc-j-1' } });
            emitParent({ type: 'session.tool.success', data: { sessionID: 'oc-j-1', id: 'oc-bg-1', name: 'subagent', content: 'done', metadata: { status: 'running', sessionID: 'oc-child-1' } } });
            emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
            setImmediate(() => {
              emitParent({ type: 'session.execution.started', data: { sessionID: 'oc-j-1' } });
              emitParent({ type: 'session.synthetic', data: { sessionID: 'oc-j-1', text: '<subagent sessionID="oc-child-1" state="completed">WIRE_BG_DONE</subagent>' } });
              emitParent({ type: 'session.text.delta', data: { sessionID: 'oc-j-1', delta: 'WIRE_BG_DONE' } });
              emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
            });
          } else if (text.includes('SUBAGENT_OK')) {
            emitParent({ type: 'session.tool.called', data: { sessionID: 'oc-j-1', id: 'oc-sub-1', name: 'subagent', input: { prompt: 'SUBAGENT_OK', subagent_type: 'explore' } } });
            emitParent({ type: 'session.tool.success', data: { sessionID: 'oc-j-1', id: 'oc-sub-1', name: 'subagent', content: 'SUBAGENT_OK', metadata: { status: 'completed', sessionID: 'oc-child-2' } } });
            emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
          } else if (text.includes('ask_user')) {
            emitParent({ type: 'form.created', data: { sessionID: 'oc-j-1', form: { id: 'f-j-1', title: 'Ask', description: 'Pick?', fields: [{ key: 'q0', title: 'Pick?', type: 'select', options: [{ value: 'yes', label: 'yes' }, { value: 'no', label: 'no' }] }] } } });
          } else if (text.includes('CPU pipeline')) {
            emitParent({ type: 'session.text.delta', data: { sessionID: 'oc-j-1', delta: 'Part 1 ' } });
          } else {
            emitParent({ type: 'session.text.delta', data: { sessionID: 'oc-j-1', delta: 'WIRE_RESUME_B 42' } });
            emitParent({ type: 'session.execution.succeeded', data: { sessionID: 'oc-j-1' } });
          }
        });
        return new Response(JSON.stringify({ data: { id: 'oc-msg-1' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }) as typeof globalThis.fetch;

    const report = await runJourneyPhases({
      engine: 'opencode',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new OpencodeAdapter(
          { cwd, permissionMode: 'default', turnTimeoutMin: 0, ...extra },
          host,
          hub,
          (ev) => {
            rec.record('sse', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });
    assertScenarioOutcome('journey', report, cwd, 'opencode');
    expect(pipe.ledger.finalize('j-opencode').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/opencode');
  });

  it('dsh：真实 DshAdapter 全阶段 journey 通过 19 条不变量与结局断言', async () => {
    const { cwd } = createEnv('dsh');
    const pipe = createPipeline('dsh', 'j-dsh', cwd);
    const rec = new MemoryRecorder();
    const stages = clipJourneyStages('dsh', nativeByEngine.dsh);
    let listener: DshMuxListener | undefined;
    let dshTurn = 0;
    let seq = 0;
    const nextSeq = () => ++seq;

    const host: DshServerHostLike = {
      running: true,
      gen: 1,
      origin: 'http://127.0.0.1:39101',
      conn: (): DshConnection => ({ origin: 'http://127.0.0.1:39101', cookie: 'c' }),
      ensure: async (): Promise<DshServerInfo> => ({ origin: 'http://127.0.0.1:39101', gen: 1 }),
      onExit: () => () => {},
      onCatalogSignal: () => () => {},
      onCommandsChanged: () => () => {},
      onPluginsChanged: () => () => {},
      subscribeSession: (_sid, fn) => {
        listener = fn;
        return () => { if (listener === fn) listener = undefined; };
      },
      subscribeSubagent: () => () => {},
      respondEvent: async () => {
        setImmediate(() => {
          const ev = normalizeFollowItem('dsh-j-1', { type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: dshTurn, reason: 'completed', usage: { inputTokens: 10, outputTokens: 5 } } } });
          if (ev) listener?.(ev);
        });
        return { ok: true };
      },
      stop: () => {},
      reclaimOrphanedServers: async () => 0,
    };
    const emitDsh = (raw: unknown) => {
      const ev = normalizeFollowItem('dsh-j-1', raw);
      if (ev) listener?.(ev);
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr).pathname;
      const endpoint = pathname.replace(/^\/api\//, '');
      const rpcOk = (value: unknown) =>
        new Response(JSON.stringify({ type: 'server-response', rpcId: '1', result: { ok: true, value } }));
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (endpoint === 'session/create') return rpcOk({ sessionId: 'dsh-j-1' });
      if (endpoint === 'session/projections') return rpcOk({ kind: 'sequenced', asOfSeq: 20, values: {} });
      if (endpoint === 'session/modelCatalog') return rpcOk({ routableProviders: ['deepseek-official'] });
      if (endpoint === 'agentPresets/list') return rpcOk({ presets: [{ id: 'standard', order: 1, isDefault: true }] });
      if (endpoint === 'commands/list') return rpcOk([{ name: 'compact', description: 'compact' }]);
      if (endpoint === 'pluginManager/listBundles') return rpcOk([]);
      if (endpoint === 'commands/execute') {
        setImmediate(() => {
          emitDsh({ type: 'event', event: { type: 'compaction/start', seq: nextSeq(), time: Date.now(), data: { compactionId: 'cmp-1', trigger: 'manual', sourceCommandId: 'c1' } } });
          emitDsh({ type: 'event', event: { type: 'compaction/end', seq: nextSeq(), time: Date.now(), data: { compactionId: 'cmp-1', status: 'completed', tokensAfter: 900, sourceCommandId: 'c1' } } });
        });
        return rpcOk({ commandId: 'c1', result: { kind: 'success', text: 'compacted' } });
      }
      if (endpoint === 'session/updateQueue') {
        setImmediate(() => {
          emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: dshTurn, reason: 'completed' } } });
        });
        return rpcOk({ requestId: 'sr-1' });
      }
      if (endpoint === 'session/prompt') {
        const payloadArgs = ((body.payload as Record<string, unknown> | undefined)?.args as Record<string, unknown> | undefined) ?? body;
        const req = (payloadArgs.request as Record<string, unknown> | undefined) ?? payloadArgs;
        const text = String((req.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? '');
        if (req.mode === 'steer') {
          setImmediate(() => {
            emitDsh({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 1, time: Date.now(), chunk: { type: 'text-delta', text: 'Steer done' } } });
            emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: dshTurn, reason: 'completed' } } });
          });
          return rpcOk({ accepted: true });
        }
        dshTurn += 1;
        const curTurn = dshTurn;
        setImmediate(() => {
          emitDsh({ type: 'event', event: { type: 'turn/start', seq: nextSeq(), time: Date.now(), data: { turn: curTurn } } });
          if (text.includes('WIRE_EDIT.txt')) {
            writeFileSync(join(cwd, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK');
            emitDsh({ type: 'event', event: { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'dsh-e1', name: 'write', arguments: JSON.stringify({ filePath: join(cwd, 'WIRE_EDIT.txt') }) } } });
            emitDsh({ type: 'event', event: { type: 'tool/result', seq: nextSeq(), time: Date.now(), data: { message: { toolCallId: 'dsh-e1', isError: false, content: [{ type: 'text', text: 'ok' }] } } } });
            emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: curTurn, reason: 'completed', usage: { inputTokens: 10, outputTokens: 5 } } } });
          } else if (text.includes('run_in_background') || text.includes('workflow')) {
            emitDsh({ type: 'event', event: { type: 'tool-workflow/run-start', seq: nextSeq(), time: Date.now(), data: { runId: 'wf-1', name: 'wire-bg-probe' } } });
            emitDsh({ type: 'event', event: { type: 'tool-workflow/run-end', seq: nextSeq(), time: Date.now(), data: { runId: 'wf-1', status: 'completed' } } });
            emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: curTurn, reason: 'completed' } } });
          } else if (text.includes('SUBAGENT_OK')) {
            emitDsh({ type: 'event', event: { type: 'tool/call', seq: nextSeq(), time: Date.now(), data: { callId: 'dsh-s1', name: 'subagent', arguments: JSON.stringify({ prompt: 'SUBAGENT_OK', description: 'Explore' }) } } });
            emitDsh({ type: 'event', event: { type: 'subagent/catalog', seq: nextSeq(), time: Date.now(), data: { childId: 'dsh-sub-1', mode: 'one-shot', label: 'Explore' } } });
            emitDsh({ type: 'event', event: { type: 'tool/result', seq: nextSeq(), time: Date.now(), data: { message: { toolCallId: 'dsh-s1', isError: false, content: [{ type: 'text', text: 'started subagent dsh-sub-1' }] } } } });
            emitDsh({ type: 'event', event: { type: 'user/message', seq: nextSeq(), time: Date.now(), data: { id: 'um-sub-1', content: [{ type: 'text', text: 'SUBAGENT_OK' }], source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'dsh-sub-1', summary: 'SUBAGENT_OK' } } } });
            emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: curTurn, reason: 'completed' } } });
          } else if (text.includes('ask_user')) {
            listener?.({ kind: 'questionRequested', eventId: 'dsh-uq-1', sessionId: 'dsh-j-1', questions: [{ id: 'q1', header: 'Q', question: 'Pick?', options: [{ label: 'yes', description: 'y' }, { label: 'no', description: 'n' }] }] });
          } else if (text.includes('CPU pipeline')) {
            emitDsh({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: 'Part 1 ' } } });
          } else {
            emitDsh({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: 'WIRE_RESUME_B 42' } } });
            emitDsh({ type: 'event', event: { type: 'turn/end', seq: nextSeq(), time: Date.now(), data: { turn: curTurn, reason: 'completed' } } });
          }
        });
        return rpcOk({ accepted: true });
      }
      return rpcOk({});
    }) as typeof globalThis.fetch;

    const report = await runJourneyPhases({
      engine: 'dsh',
      args: { journeyStages: stages, settleMs: 0 },
      observer: pipe.observer,
      recorder: rec,
      makeAdapter: (extra = {}) => {
        if (Object.keys(extra).length > 0) pipe.beginNewAdapterEpoch();
        return new DshAdapter(
          { cwd, dshHome: join(cwd, '.dsh-home'), permissionMode: 'default', turnTimeoutMin: 0, ...extra },
          host,
          (ev) => {
            rec.record('ws', 'in', ev);
            pipe.emit(ev);
          },
        );
      },
    });
    assertScenarioOutcome('journey', report, cwd, 'dsh');
    expect(pipe.ledger.finalize('j-dsh').violations).toEqual([]);
    const msgs = pipe.getMessages();
    assertBuildStreamProjection(msgs, toRemoteMessages(msgs), 'journey/dsh');
  });
});
