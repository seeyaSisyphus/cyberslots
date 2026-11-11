/**
 * 假 codex app-server（仅测试基建）：**真实 Node 子进程 + 假协议**。
 *
 * 与 `codexFakeAppServer.ts` 的区别：后者走 `cliEntry` 让适配器真实 spawn；
 * 本夹具配合 `CodexAdapterOptions.createProcess` 构造期注入，测试可在 spawn 的
 * 同一处拿到子进程句柄，并显式控制回合收尾（steer 需要「活跃回合窗口」）。
 *
 * 协议面（只覆盖公开管线用到的 app-server v2 方法）：
 *   · `initialize` → `{userAgent}`；
 *   · `thread/start` / `thread/resume` → `{thread:{id}}`，随后 `thread/started`；
 *   · `turn/start` → `{turn:{id}}`，随后 `turn/started`、`item/started`、
 *     `item/completed`、`turn/completed`（可配置为挂起，等 `finishTurn()`）；
 *   · `turn/steer` → `{}`，并回一条 `item/started`（`userMessage.clientId` = 确认锚点）；
 *   · `thread/settings/update` → `{}`（可配置为 -32601 失败面）；
 *   · `turn/interrupt` → `{}`，并把活跃回合按 `interrupted` 收尾；
 *   · 未知方法统一回 `-32601`，绝不静默挂起。
 *
 * 所有收到（非测试控制）的帧原样追加到 `requests.jsonl`，供用例断言出站载荷。
 * 测试控制帧（`__test/finishTurn` / `__test/emit`）走 stdin 但不落盘：
 * 前者让挂起回合按 completed 收尾，后者让假 app-server 主动补发一条 app-server 通知
 * （看门狗 hold 用例据此在长工具窗口内推 `item/started` / `item/completed`）。
 * 退出事实（code/signal）在 spawn 处登记并落 `*.exit.json`：看门狗 kill 用例用
 * `waitForExit()`（真实 macrotask 轮询）确认子进程已死，再断言适配器收尾。
 * 帧形状取自 `CodexAdapter.onNotification` 的真实 app-server v2 消费面。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CodexAdapterOptions } from '../../../src/main/engine/codex/CodexAdapter';

/** 与适配器构造期接缝同型（不另立第二份签名）。 */
export type CodexCreateProcess = NonNullable<CodexAdapterOptions['createProcess']>;

export interface CodexFakeAgentOptions {
  /** 回合起跑后立即 `turn/completed`（默认 true）；false = 挂起等 `finishTurn()`。 */
  autoCompleteTurns?: boolean;
  /** `thread/settings/update` 回 -32601（旧版引擎 / 热切失败面）。 */
  failSettings?: boolean;
  /** `turn/interrupt` 只回执、不收尾回合（看门狗强杀场景：interrupt 唤不回）。 */
  ignoreInterrupt?: boolean;
  /** 忽略 SIGTERM（模拟杀树派单已发、进程尚未死亡的窗口；SIGKILL 仍生效）。 */
  ignoreSigterm?: boolean;
  /** 回合起跑是否补发 `turn/started` 通知（默认 true）。
   *  看门狗用例置 false：该通知会 feed 并重排看门狗，若它在火灾之后才被主进程读到，
   *  会取消已排定的强杀计时（真实引擎的该帧总在首个活动帧之前，测试不依赖此竞态）。 */
  emitTurnStarted?: boolean;
}

export interface CodexFakeRequestFrame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

export interface CodexFakeExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface CodexFakeAgent {
  readonly dir: string;
  /** 交给 `CodexAdapterOptions.cliEntry`（`resolveCodexCli` 会以 process.execPath 起它）。 */
  readonly cliEntry: string;
  readonly requestsPath: string;
  /** 子进程退出标记（JSON `{code,signal,at}`；未退出时文件不存在）。 */
  readonly exitPath: string;
  /** 交给 `CodexAdapterOptions.createProcess`：真实 spawn 并保留子进程句柄。 */
  readonly createProcess: CodexCreateProcess;
  /** 已收到的出站帧（文件尚未创建 = 空数组）。 */
  requests(): CodexFakeRequestFrame[];
  /** 让挂起中的活跃回合按 `completed` 收尾（`autoCompleteTurns:false` 时使用）。 */
  finishTurn(): void;
  /** 让假 app-server 主动发一条通知（`item/started` 等；属于测试控制面，不落 requests.jsonl）。 */
  emit(method: string, params: Record<string, unknown>): void;
  /** 最近一次 spawn 的子进程 pid（未 spawn = undefined）。 */
  pid(): number | undefined;
  /** 子进程退出事实（尚未退出 = undefined）。 */
  exitInfo(): CodexFakeExit | undefined;
  /** 真实短轮询等待子进程退出（macrotask 轮询 + 真实时钟，不依赖假 timer）。
   *  超时抛错 —— 让「kill 升级链没把进程杀死」显性失败，而不是在断言处猜。 */
  waitForExit(timeoutMs?: number): Promise<CodexFakeExit>;
  /** 强杀仍未退出的子进程（清理兜底；正常路径由适配器 dispose 收尾）。
   *  注意用 SIGKILL：`ignoreSigterm` 场景下 SIGTERM 按设计被忽略。 */
  kill(): void;
}

const CONTROL_FINISH_TURN = '__test/finishTurn';
const CONTROL_EMIT = '__test/emit';

function script(paths: {
  requests: string;
  autoCompleteTurns: boolean;
  failSettings: boolean;
  ignoreInterrupt: boolean;
  ignoreSigterm: boolean;
  emitTurnStarted: boolean;
}): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

const REQUESTS = ${JSON.stringify(paths.requests)};
const AUTO_COMPLETE_TURNS = ${JSON.stringify(paths.autoCompleteTurns)};
const FAIL_SETTINGS = ${JSON.stringify(paths.failSettings)};
const IGNORE_INTERRUPT = ${JSON.stringify(paths.ignoreInterrupt)};
const IGNORE_SIGTERM = ${JSON.stringify(paths.ignoreSigterm)};
const EMIT_TURN_STARTED = ${JSON.stringify(paths.emitTurnStarted)};
const THREAD_ID = 'thread-1';

if (IGNORE_SIGTERM) process.on('SIGTERM', () => {});

const out = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const log = (message) => fs.appendFileSync(REQUESTS, JSON.stringify(message) + '\n');
const result = (id, value) => out({ jsonrpc: '2.0', id, result: value });
const notify = (method, params) => out({ jsonrpc: '2.0', method, params });
const fail = (id) => out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });

let turnSeq = 0;
let activeTurn = null;

function finishTurn(turnId, status) {
  notify('item/started', {
    threadId: THREAD_ID,
    turnId,
    item: { type: 'userMessage', id: 'item-user-' + turnId, content: [{ type: 'text', text: 'fake prompt' }] },
  });
  notify('item/completed', {
    threadId: THREAD_ID,
    turnId,
    item: { type: 'userMessage', id: 'item-user-' + turnId, content: [{ type: 'text', text: 'fake prompt' }] },
  });
  notify('turn/completed', { threadId: THREAD_ID, turn: { id: turnId, status } });
  if (activeTurn !== null && activeTurn.id === turnId) activeTurn.completed = true;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const method = typeof message.method === 'string' ? message.method : '';
    // 测试控制帧不是协议请求：不落 requests.jsonl。
    if (method === ${JSON.stringify(CONTROL_FINISH_TURN)}) {
      if (activeTurn !== null && !activeTurn.completed) finishTurn(activeTurn.id, 'completed');
      continue;
    }
    if (method === ${JSON.stringify(CONTROL_EMIT)}) {
      const control = message.params || {};
      if (typeof control.method === 'string') notify(control.method, control.params || {});
      continue;
    }
    log(message);
    if (message.id === undefined) continue; // initialized 等通知无回执
    const params = message.params || {};
    switch (method) {
      case 'initialize':
        result(message.id, { userAgent: 'fake-codex-app-server/0.0.0' });
        continue;
      case 'thread/start':
      case 'thread/resume': {
        const threadId = typeof params.threadId === 'string' && params.threadId ? params.threadId : THREAD_ID;
        result(message.id, { thread: { id: threadId } });
        notify('thread/started', { thread: { id: threadId } });
        continue;
      }
      case 'turn/start': {
        turnSeq += 1;
        const turnId = 'turn-' + turnSeq;
        activeTurn = { id: turnId, completed: false };
        result(message.id, { turn: { id: turnId } });
        if (EMIT_TURN_STARTED) {
          notify('turn/started', { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } });
        }
        if (AUTO_COMPLETE_TURNS) finishTurn(turnId, 'completed');
        continue;
      }
      case 'turn/steer': {
        result(message.id, {});
        const clientId = params.clientUserMessageId;
        if (typeof clientId === 'string' && clientId) {
          notify('item/started', {
            threadId: THREAD_ID,
            turnId: activeTurn === null ? 'turn-1' : activeTurn.id,
            item: {
              type: 'userMessage',
              id: 'item-steer-' + clientId,
              clientId,
              content: [{ type: 'text', text: 'steer' }],
            },
          });
        }
        continue;
      }
      case 'thread/settings/update':
        if (FAIL_SETTINGS) fail(message.id);
        else result(message.id, {});
        continue;
      case 'turn/interrupt':
        result(message.id, {});
        if (!IGNORE_INTERRUPT && activeTurn !== null && !activeTurn.completed) finishTurn(activeTurn.id, 'interrupted');
        continue;
      default:
        fail(message.id);
        continue;
    }
  }
});
process.stdin.resume();
`;
}

/** 写一个可被 `CodexAdapterOptions.createProcess` 注入的真实子进程夹具。 */
export function writeCodexFakeAgent(
  dir: string,
  options: CodexFakeAgentOptions = {},
): CodexFakeAgent {
  const cliEntry = join(dir, 'fake-codex-app-server.cjs');
  const requestsPath = join(dir, 'requests.jsonl');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    cliEntry,
    script({
      requests: requestsPath,
      autoCompleteTurns: options.autoCompleteTurns ?? true,
      failSettings: options.failSettings ?? false,
      ignoreInterrupt: options.ignoreInterrupt ?? false,
      ignoreSigterm: options.ignoreSigterm ?? false,
      emitTurnStarted: options.emitTurnStarted ?? true,
    }),
    { encoding: 'utf8', mode: 0o644 },
  );

  const exitPath = join(dir, 'fake-codex-app-server.exit.json');
  let child: ChildProcessWithoutNullStreams | undefined;
  let exit: CodexFakeExit | undefined;
  const createProcess: CodexCreateProcess = (spawnOptions) => {
    const spawned = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      shell: spawnOptions.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = spawned;
    exit = undefined;
    try {
      rmSync(exitPath, { force: true });
    } catch {
      // 旧标记清不掉不影响语义：exitInfo 以本次 spawn 的内存事实为准。
    }
    // 在适配器注册自己的 exit 监听之前挂上：退出事实先落本地，供用例在断言前
    // 明确等待「子进程真的死了」，不再靠时间窗口猜 exit 是否已到。
    spawned.once('exit', (code, signal) => {
      exit = { code, signal };
      try {
        writeFileSync(exitPath, JSON.stringify({ code, signal, at: Date.now() }));
      } catch {
        // 标记文件只是可读证据；内存事实已足够（目录可能已被清理）。
      }
    });
    return spawned;
  };

  return {
    dir,
    cliEntry,
    requestsPath,
    exitPath,
    createProcess,
    requests() {
      let raw = '';
      try {
        raw = readFileSync(requestsPath, 'utf8');
      } catch {
        return [];
      }
      return raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as CodexFakeRequestFrame);
    },
    finishTurn() {
      const proc = child;
      if (!proc || proc.stdin.destroyed || proc.exitCode !== null) {
        throw new Error('codexFakeAgent.finishTurn: fake agent is not running');
      }
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: CONTROL_FINISH_TURN })}\n`);
    },
    emit(method, params) {
      const proc = child;
      if (!proc || proc.stdin.destroyed || proc.exitCode !== null) {
        throw new Error('codexFakeAgent.emit: fake agent is not running');
      }
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: CONTROL_EMIT, params: { method, params } })}\n`);
    },
    pid: () => child?.pid,
    exitInfo: () => exit,
    async waitForExit(timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (!exit) {
        if (Date.now() > deadline) {
          throw new Error(`codexFakeAgent.waitForExit: fake agent still running after ${timeoutMs}ms`);
        }
        // setImmediate 未被 fake timers 接管：真实 macrotask 轮询，不推进假时钟。
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return exit;
    },
    kill() {
      const proc = child;
      if (!proc || proc.exitCode !== null) return;
      // ignoreSigterm 场景 SIGTERM 是 no-op；清理兜底必须用 SIGKILL。
      proc.kill('SIGKILL');
    },
  };
}
