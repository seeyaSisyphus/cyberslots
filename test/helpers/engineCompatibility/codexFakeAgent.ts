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
 * 帧形状取自 `CodexAdapter.onNotification` 的真实 app-server v2 消费面。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CodexAdapterOptions } from '../../../src/main/engine/codex/CodexAdapter';

/** 与适配器构造期接缝同型（不另立第二份签名）。 */
export type CodexCreateProcess = NonNullable<CodexAdapterOptions['createProcess']>;

export interface CodexFakeAgentOptions {
  /** 回合起跑后立即 `turn/completed`（默认 true）；false = 挂起等 `finishTurn()`。 */
  autoCompleteTurns?: boolean;
  /** `thread/settings/update` 回 -32601（旧版引擎 / 热切失败面）。 */
  failSettings?: boolean;
}

export interface CodexFakeRequestFrame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

export interface CodexFakeAgent {
  readonly dir: string;
  /** 交给 `CodexAdapterOptions.cliEntry`（`resolveCodexCli` 会以 process.execPath 起它）。 */
  readonly cliEntry: string;
  readonly requestsPath: string;
  /** 交给 `CodexAdapterOptions.createProcess`：真实 spawn 并保留子进程句柄。 */
  readonly createProcess: CodexCreateProcess;
  /** 已收到的出站帧（文件尚未创建 = 空数组）。 */
  requests(): CodexFakeRequestFrame[];
  /** 让挂起中的活跃回合按 `completed` 收尾（`autoCompleteTurns:false` 时使用）。 */
  finishTurn(): void;
  /** 杀掉仍未退出的子进程（清理兜底；正常路径由适配器 dispose 收尾）。 */
  kill(): void;
}

const CONTROL_FINISH_TURN = '__test/finishTurn';

function script(paths: {
  requests: string;
  autoCompleteTurns: boolean;
  failSettings: boolean;
}): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

const REQUESTS = ${JSON.stringify(paths.requests)};
const AUTO_COMPLETE_TURNS = ${JSON.stringify(paths.autoCompleteTurns)};
const FAIL_SETTINGS = ${JSON.stringify(paths.failSettings)};
const THREAD_ID = 'thread-1';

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
        notify('turn/started', { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } });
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
        if (activeTurn !== null && !activeTurn.completed) finishTurn(activeTurn.id, 'interrupted');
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
    }),
    { encoding: 'utf8', mode: 0o644 },
  );

  let child: ChildProcessWithoutNullStreams | undefined;
  const createProcess: CodexCreateProcess = (spawnOptions) => {
    const spawned = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      shell: spawnOptions.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = spawned;
    return spawned;
  };

  return {
    dir,
    cliEntry,
    requestsPath,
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
    kill() {
      const proc = child;
      if (!proc || proc.exitCode !== null) return;
      proc.kill();
    },
  };
}
