/**
 * 真实 ACP stdio fake agent 的共享测试夹具。
 *
 * 为什么放 fixture 而不是各测试文件各自内联：`AntigravityAdapter.test.ts` 与
 * `test/conformance/capability.anchors.test.ts` 必须驱动**同一份**真实子进程行为
 * （真实 `AntigravityAcpProcess`），避免 conformance 复制一份会漂移的 fake agent。
 * ACP 侧按行收发 JSON-RPC，只依赖 Node 标准库。
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EngineEvent } from '@shared/types';

import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../../providers/antigravity/antigravityQuota';
import { resolveProtocolProfile } from '../../ir';
import { ANTIGRAVITY_PLUGIN } from '../../plugins/antigravity.plugin';
import { AntigravityAdapter, type AntigravityAdapterOptions } from '../AntigravityAdapter';

export const FAKE_AGENT_SESSION_ID = 'session-new';

const initialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
};

const models = {
  currentModelId: 'gemini-4-argon-medium',
  availableModels: [
    { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
    { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
    { modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  ],
};

const configOptions = [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-argon',
    options: [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
  },
  {
    id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'medium',
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
  },
  {
    id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }],
  },
];

export interface FakeAgentBehavior {
  /** 覆盖默认 session id；workflow 等依赖真实 UUID 路径的用例必须显式传入。 */
  sessionId?: string;
  /** 注入 `session/prompt` 处理的 JS 片段（可读 `message` / `promptCount` / `state` / `update` / `result` / `send`）。 */
  promptHandler: string;
  /** 注入任意入站消息处理的 JS 片段（可读 `message` / `promptCount` / `lastPromptId` / `state` / `update` / `result` / `send`）。 */
  responseHandler?: string;
  /** `session/load` 返回错误（可注入受限账号等真实错误面）。 */
  loadError?: boolean | string;
  /** `session/load` 期间重放一帧 agent_message_chunk（复刻恢复帧抑制）。 */
  replayOnLoad?: boolean;
  /** 模拟未提供 mode 配置的旧版/降级 ACP 会话。 */
  omitMode?: boolean;
  /** 模拟 `session/fork` 能力与响应（默认按 `agy >= 1.5.22` 广告 `fork: {}`；传 `false` 模拟旧版未广告）。 */
  fork?: false | { forkedSessionId?: string; error?: string };
  /** 模拟 agy 1.5.8 在模型或思考档变化后推送上下文水位与可选费用。 */
  usageOnConfigChange?: { used: number; size: number; cost?: { amount: number; currency: string } };
  /** 覆盖 initialize 的 promptCapabilities.audio（agy 1.5.27+ 为 true，开启 PDF/audio 能力）。 */
  promptAudio?: boolean;
  /** 覆盖 initialize.agentInfo.version（默认 `1.5.3`）。 */
  agentVersion?: string;
}

/** 生成 fake ACP agent 的脚本文本（每个请求追加到 `logPath` 供测试核对 wire 面）。 */
export function fakeAgentSource(logPath: string, behavior: FakeAgentBehavior): string {
  const state = {
    sessionId: behavior.sessionId ?? FAKE_AGENT_SESSION_ID,
    models,
    modes: {
      currentModeId: 'default',
      availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }, { id: 'plan', name: 'Plan' }],
    },
    configOptions: behavior.omitMode ? configOptions.filter((option) => option.id !== 'mode') : configOptions,
  };
  const baseInit = {
    ...initialize,
    ...(behavior.agentVersion ? { agentInfo: { ...initialize.agentInfo, version: behavior.agentVersion } } : {}),
    agentCapabilities: {
      ...initialize.agentCapabilities,
      promptCapabilities: {
        ...initialize.agentCapabilities.promptCapabilities,
        ...(behavior.promptAudio === undefined ? {} : { audio: behavior.promptAudio }),
      },
      ...(behavior.fork === false
        ? {}
        : {
            sessionCapabilities: {
              ...initialize.agentCapabilities.sessionCapabilities,
              fork: {},
            },
          }),
    },
  };
  const initPayload = baseInit;
  const forkConfig = behavior.fork && typeof behavior.fork === 'object' ? behavior.fork : {};
  const forkedSessionId = forkConfig.forkedSessionId ?? 'session-forked';
  return `
const fs = require('node:fs');
const logPath = ${JSON.stringify(logPath)};
const state = ${JSON.stringify(state)};
const usageOnConfigChange = ${JSON.stringify(behavior.usageOnConfigChange)};
let buffer = '';
let promptCount = 0;
let lastPromptId = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const record = (message) => fs.appendFileSync(logPath, JSON.stringify(message) + '\\n');
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value });
const update = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: state.sessionId, update } });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\\n');
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    record(message);
    ${behavior.responseHandler ?? ''}
    if (message.method === 'initialize') { result(message.id, ${JSON.stringify(initPayload)}); continue; }
    if (message.method === 'session/new') {
      result(message.id, state);
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact now' }, { name: 'goal', description: 'Run a goal' }] });
      continue;
    }
    if (message.method === 'session/resume') {
      ${behavior.loadError
        ? `send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: ${JSON.stringify(typeof behavior.loadError === 'string' ? behavior.loadError : 'conversation not found')} } });`
        : `result(message.id, state);`}
      continue;
    }
    if (message.method === 'session/list') { result(message.id, { sessions: [state] }); continue; }
    if (message.method === 'session/load') {
      ${behavior.loadError
        ? `send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: ${JSON.stringify(typeof behavior.loadError === 'string' ? behavior.loadError : 'conversation not found')} } });`
        : behavior.replayOnLoad
          ? `update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAY_MUST_NOT_RENDER' } }); result(message.id, state);`
          : `result(message.id, state);`}
      continue;
    }
    if (message.method === 'session/set_model') {
      if (usageOnConfigChange) update({ sessionUpdate: 'usage_update', ...usageOnConfigChange });
      result(message.id, {});
      continue;
    }
    if (message.method === 'session/set_config_option') {
      for (const option of state.configOptions) if (option.id === message.params.configId) option.currentValue = message.params.value;
      if (message.params.configId === 'thought_level' && usageOnConfigChange) update({ sessionUpdate: 'usage_update', ...usageOnConfigChange });
      result(message.id, { configOptions: state.configOptions });
      continue;
    }
    if (message.method === 'session/prompt') {
      promptCount += 1;
      lastPromptId = message.id;
      ${behavior.promptHandler}
      continue;
    }
    if (message.method === 'session/fork') {
      ${forkConfig.error
        ? `send({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: ${JSON.stringify(forkConfig.error)} } });`
        : `result(message.id, { ...state, sessionId: ${JSON.stringify(forkedSessionId)} });`}
      continue;
    }
    if (message.method === 'session/close') { result(message.id, {}); continue; }
    if (message.method === 'session/cancel') { continue; }
  }
});
process.stdin.resume();
`;
}

/**
 * 写一个可被真实 `runAntigravityHeadless` spawn 的假 headless CLI。
 *
 * 前置一段统一日志：每次调用把 `process.argv.slice(2)` 追加到 `logPath`，仅用于
 * `/usage` 只读管理查询的结构化结果测试。`source` 自带 shebang 时先剥离。
 */
export function writeHeadlessScript(dir: string, source: string, name = 'headless.cjs', logPath?: string): string {
  const script = join(dir, name);
  const body = source.replace(/^#![^\n]*\n/, '');
  const prelude = [
    '#!/usr/bin/env node',
    logPath ? `require('node:fs').appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');` : '',
    body,
  ].join('\n');
  writeFileSync(script, prelude);
  chmodSync(script, 0o755);
  return script;
}

export interface AntigravityHarnessOptions extends FakeAgentBehavior {
  /** 覆盖适配器构造参数（`cwd` / `probeVersion` / `resolveSpawn` 由夹具固定）。 */
  adapter?: Partial<AntigravityAdapterOptions>;
  /** 可选事件出口（默认收集在本夹具的 events 里）；公开管线测试可接共享 sink。 */
  eventSink?: (event: EngineEvent) => void;
}

export interface AntigravityHarness {
  adapter: AntigravityAdapter;
  events: EngineEvent[];
  dir: string;
  /** 已收到的 ACP 入站消息（JSON-RPC 原形）。 */
  requests: () => Array<Record<string, unknown>>;
  cleanup: () => Promise<void>;
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 起一个真实 ACP stdio fake agent 并构造真实适配器。 */
export function createAntigravityHarness(options: AntigravityHarnessOptions): AntigravityHarness {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-conformance-')));
  const logPath = join(dir, 'requests.jsonl');
  const script = join(dir, 'agent.cjs');
  writeFileSync(script, fakeAgentSource(logPath, options));

  const events: EngineEvent[] = [];
  const sink = options.eventSink ?? ((event: EngineEvent) => events.push(event));
  const adapter = new AntigravityAdapter(
    {
      cwd: dir,
      modelId: 'gemini-4-argon-medium',
      probeVersion: () => '1.5.3',
      resolveSpawn: () => ({ command: process.execPath, args: [script], label: 'fake agy', installType: 'native' }),
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
      protocolProfile: resolveProtocolProfile(ANTIGRAVITY_PLUGIN.protocolProfile),
      ...options.adapter,
    },
    sink,
  );

  let cleaned = false;
  return {
    adapter,
    events,
    dir,
    requests: () => readJsonl(logPath),
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await adapter.dispose();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * 轮询等待条件成立（子进程事件没有同步 Promise 可等）。
 *
 * 预算默认 30s（原 2s）。等待面横跨「真子进程 spawn → stdio 管道投递 → 子进程/父进程文件落盘 →
 * 父进程轮询到」整条链路，CI 的 Windows lane（windows-latest，`test (vitest)` 与 `coverage`）
 * 实测 2s 会被顶穿：注解直接落在本函数的 `condition timed out` 抛出点。满载依据：8 核开发机用
 * 2 核 + 3 个满载忙循环复现同一条 `condition timed out` —— 同一批等待的端到端延迟从百毫秒级
 * 涨到数百毫秒到秒级（isolated ≈0.1s / 满载 ≈0.4–0.6s），且个别用例会因相位翻转永久等不到
 * （见各调用点的事件驱动握手）。按仓库口径（全局 testTimeout 60s）取 30s：约为满载实测的
 * 数十倍余量，同时仍低于 60s 上限 —— 真卡死时报的是这里的具体调用点，而不是笼统的
 * 「Test timed out」。显式传参的调用点不受影响；不要改成无限等待。
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
