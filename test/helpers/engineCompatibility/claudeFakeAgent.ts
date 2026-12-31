/**
 * 假 Claude stream-json agent（仅测试基建）：一个**真实 Node 子进程**，由
 * `ClaudeAdapterOptions.createProcess` 注入，用于断言适配器**出站**（stdin）面。
 *
 * 为什么另起一份而不复用 `claudeControlFakeCli.ts`：那一份靠 `cliEntry` 走生产的
 * 真实 `spawn`；本份走构造期进程接缝（与 AntigravityAdapterOptions.createProcess
 * 同构），让测试可以在拿到同形 ChildProcessWithoutNullStreams 的同时核对接缝收到的
 * 启动面（command/args/cwd/env/shell）。
 *
 * 脚本只实现最小 claude stream-json 协议（全部由 stdin 的 JSONL 驱动，不依赖墙钟）：
 *   · `control_request`（initialize / set_model / set_permission_mode / interrupt …）
 *     → `control_response{response.subtype:'success', request_id, response:{}}`；
 *   · `type:'user'` 且无 uuid（prompt）→ init（带 msg_lifecycle_v1）→ assistant
 *     （text:'ok'）→ result；`holdTurnUntilSteer` 时 result 挂起到 steer 到达；
 *   · `type:'user'` 且有 uuid（steer）→ `command_lifecycle{state:'started'}`，
 *     并收尾被挂起的回合。
 * 所有收到的帧原样追加到 `requests.jsonl`（供测试核对真实出站载荷）。
 * 未知帧忽略，绝不挂起。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeAdapterOptions } from '../../../src/main/engine/claude/ClaudeAdapter';

export type ClaudeCreateProcess = NonNullable<ClaudeAdapterOptions['createProcess']>;

/** 注入接缝观察到的启动面（与 `spawnProcess` 传给真实 spawn 的值同源）。 */
export interface ClaudeSpawnCall {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: boolean;
}

export interface ClaudeFakeRequest {
  type?: string;
  request_id?: string;
  request?: {
    subtype?: string;
    model?: string;
    mode?: string;
    [key: string]: unknown;
  };
  uuid?: string;
  message?: {
    role?: string;
    content?: Array<{
      type?: string;
      text?: string;
      source?: { type?: string; media_type?: string; data?: string };
      [key: string]: unknown;
    }>;
  };
  [key: string]: unknown;
}

export interface ClaudeFakeAgentOptions {
  /** 首条 prompt 的 result 挂起，直到收到带 uuid 的 steer 帧再收尾（驱动「活跃回合内 steer」）。 */
  holdTurnUntilSteer?: boolean;
  /** init.session_id（默认 'sess-fake'）。 */
  sessionId?: string;
  /** `control_request(interrupt)` 只回执、不产生 result（看门狗强杀场景：interrupt 唤不回）。 */
  ignoreInterrupt?: boolean;
  /** 收到 prompt 后补发一条 `can_use_tool` 权限请求并继续挂起（看门狗 pause 场景）。 */
  permissionTool?: string;
  /** 忽略 SIGTERM（模拟杀树派单已发、进程尚未死亡的窗口；SIGKILL 仍生效）。 */
  ignoreSigterm?: boolean;
}

export interface ClaudeFakeAgent {
  readonly dir: string;
  readonly scriptPath: string;
  readonly requestsPath: string;
  /** 交给 `ClaudeAdapterOptions.cliEntry`：resolveClaudeCli 产出 node + 本脚本，
   *  版本探针据此快速返回（不触碰本机真实 claude CLI）。 */
  readonly cliEntry: string;
  /** 交给 `ClaudeAdapterOptions.createProcess`。 */
  readonly createProcess: ClaudeCreateProcess;
  /** 已收到的出站帧（按到达顺序）。 */
  requests: () => ClaudeFakeRequest[];
  /** 接缝收到的启动面（每次 spawn 一条）。 */
  spawnCalls: () => readonly ClaudeSpawnCall[];
  cleanup: () => void;
}

function script(paths: {
  requests: string;
  sessionId: string;
  holdTurnUntilSteer: boolean;
  ignoreInterrupt: boolean;
  permissionTool: string;
  ignoreSigterm: boolean;
}): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const REQUESTS = ${JSON.stringify(paths.requests)};
const SESSION_ID = ${JSON.stringify(paths.sessionId)};
const HOLD = ${paths.holdTurnUntilSteer ? 'true' : 'false'};
const IGNORE_INTERRUPT = ${paths.ignoreInterrupt ? 'true' : 'false'};
const PERMISSION_TOOL = ${JSON.stringify(paths.permissionTool)};
const IGNORE_SIGTERM = ${paths.ignoreSigterm ? 'true' : 'false'};
const CAPABILITIES = ['msg_lifecycle_v1'];

if (IGNORE_SIGTERM) process.on('SIGTERM', () => {});

const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const record = (frame) => fs.appendFileSync(REQUESTS, JSON.stringify(frame) + '\n');
let turnHeld = false;
let permissionRequested = false;

function emitInit() {
  out({ type: 'system', subtype: 'init', session_id: SESSION_ID, tools: [], capabilities: CAPABILITIES });
}

function emitResult() {
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: { input_tokens: 5, output_tokens: 2 },
    duration_ms: 5,
  });
}

function requestPermission() {
  if (!PERMISSION_TOOL || permissionRequested) return;
  permissionRequested = true;
  out({
    type: 'control_request',
    request_id: 'perm-fake-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: PERMISSION_TOOL,
      input: { command: 'sleep 600' },
      permission_suggestions: [],
    },
  });
}

function handleUser(message) {
  const uuid = typeof message.uuid === 'string' ? message.uuid : '';
  if (uuid) {
    // steer：命运帧 started = 引擎确认消费（适配器据此 emit steer.confirmed）。
    out({ type: 'command_lifecycle', session_id: SESSION_ID, command_uuid: uuid, state: 'started' });
    if (turnHeld) {
      turnHeld = false;
      emitResult();
    }
    return;
  }
  emitInit();
  // 流式正文帧：适配器只把 stream_event 的 text_delta 当正文（完整 assistant
  // text 块按设计不重复 emit），看门狗用例据此确认「假 CLI 已消费 prompt」。
  out({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  });
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  requestPermission();
  if (HOLD) {
    turnHeld = true;
    return;
  }
  emitResult();
}

function handleControl(message) {
  const request = message.request && typeof message.request === 'object' ? message.request : {};
  out({
    type: 'control_response',
    response: { subtype: 'success', request_id: message.request_id, response: {} },
  });
  // 用户停止：把挂起的回合收掉，行为与真实 CLI「interrupt → result」同形。
  if (request.subtype === 'interrupt' && turnHeld && !IGNORE_INTERRUPT) {
    turnHeld = false;
    emitResult();
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  record(message);
  if (message.type === 'user') {
    handleUser(message);
    return;
  }
  if (message.type === 'control_request') {
    handleControl(message);
    return;
  }
  // 未知帧忽略（不挂起）。
});
`;
}

function readRequests(path: string): ClaudeFakeRequest[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ClaudeFakeRequest);
}

export function createClaudeFakeAgent(options: ClaudeFakeAgentOptions = {}): ClaudeFakeAgent {
  const dir = mkdtempSync(join(tmpdir(), 'claude-fake-agent-'));
  const sessionId = options.sessionId ?? 'sess-fake';
  const scriptPath = join(dir, 'fake-agent.cjs');
  const requestsPath = join(dir, 'requests.jsonl');
  writeFileSync(
    scriptPath,
    script({
      requests: requestsPath,
      sessionId,
      holdTurnUntilSteer: options.holdTurnUntilSteer === true,
      ignoreInterrupt: options.ignoreInterrupt === true,
      permissionTool: options.permissionTool ?? '',
      ignoreSigterm: options.ignoreSigterm === true,
    }),
    { encoding: 'utf8', mode: 0o644 },
  );
  // 与生产 `resolveCliEntry` 同口径（`realpathSync.native`）：Windows 8.3 短名
  // （CI 的 `RUNNER~1`）只有 native 实现会展开，否则启动面断言把同一文件当两个路径。
  const canonicalScriptPath = realpathSync.native(scriptPath);

  const calls: ClaudeSpawnCall[] = [];
  // 注入实现：按接缝给出的启动面起真实子进程（与生产 spawn 同形；测试可另断言 calls）。
  const createProcess: ClaudeCreateProcess = (spawnOptions) => {
    calls.push({ ...spawnOptions });
    const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe'];
    const child: ChildProcessWithoutNullStreams = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      shell: spawnOptions.shell,
      stdio,
      windowsHide: true,
    });
    return child;
  };

  return {
    dir,
    scriptPath: canonicalScriptPath,
    requestsPath,
    cliEntry: canonicalScriptPath,
    createProcess,
    requests: () => readRequests(requestsPath),
    spawnCalls: () => calls,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
