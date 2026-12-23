/**
 * 假 codex app-server（仅测试基建）：真实 Node 子进程，走 `CodexAdapter` 的生产
 * spawn 路径（`cliEntry` → `node <脚本> app-server`）。
 *
 * 只实现公开管线需要的 JSON-RPC 面：
 *   · `initialize` / `initialized` / `thread/start` / `turn/start` / `turn/steer` /
 *     `thread/settings/update` / `turn/settings/update` / `turn/interrupt` 的最小成功回执；
 *   · `thread/compact/start` → `turn/started` + `item/started{contextCompaction}`，
 *     终态由 `compactionEndPath` 的内容驱动：`completed`（item/completed +
 *     turn/completed）/ `failed`（无完成帧，turn failed）/ `omit`（缺 item/completed、
 *     turn completed）—— 对应契约 413 的 item 生命周期与兜底收口；
 *   · 可选 `usage` 剧本：`thread/start` 后发压缩前水位、压缩回合内发摘要任务用量、
 *     收尾后再发压缩后水位（验证卡面 before 不被任务用量污染、after 只取真实回填帧）；
 *   · 入站帧原样写 JSONL（测试断言出站请求的真实载荷）；
 *   · 文件触发：`confirmPath` → 对已受理的 steer 发 `item/started`
 *     （`userMessage.clientId` = 确认锚点）；`finishPath` → `turn/completed`。
 *
 * 帧形状取自 `test/conformance/engineCompatibility.codex.test.ts` 与
 * `test/snapshot/codex.replay.test.ts` 的 app-server v2 通知。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CodexFakeAppServerOptions {
  /**
   * 压缩面 tokenUsage 剧本（缺省不发任何 tokenUsage，保持既有用例的静默行为）：
   *   · before —— `thread/start` 后立即发（压缩前上下文水位）；
   *   · task   —— 压缩回合内发（摘要调用自身用量，绝不能当 before/after）；
   *   · after  —— 压缩 turn/completed 之后发（压缩后真实水位）。
   */
  usage?: { before: number; task: number; after: number; window: number };
  /**
   * prompt 回合内联自动压缩剧本（上游 `run_pre_sampling_compact`）：
   * `turn/start` 后发 `item/started{contextCompaction}` + 摘要调用 tokenUsage，
   * 回合完成后再发压缩后水位。需同时提供 `usage`。
   */
  preSamplingCompact?: boolean;
}

function script(
  paths: {
    inbound: string;
    outbound: string;
    confirm: string;
    finish: string;
    failSettings: string;
    compactionEnd: string;
  },
  options: CodexFakeAppServerOptions,
): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const INBOUND = ${JSON.stringify(paths.inbound)};
const OUTBOUND = ${JSON.stringify(paths.outbound)};
const CONFIRM = ${JSON.stringify(paths.confirm)};
const FINISH = ${JSON.stringify(paths.finish)};
const FAIL_SETTINGS = ${JSON.stringify(paths.failSettings)};
const COMPACTION_END = ${JSON.stringify(paths.compactionEnd)};
const USAGE = ${JSON.stringify(options.usage ?? null)};
const PRE_SAMPLING_COMPACT = ${JSON.stringify(options.preSamplingCompact === true)};
const THREAD_ID = 'thread-fake-codex';
const out = (message) => process.stdout.write(JSON.stringify(message) + '\n');
/** 全部出站帧留痕：负例先证明「假引擎确实发出了这条通知」，再断言不确认/不复活。 */
const send = (message) => {
  fs.appendFileSync(OUTBOUND, JSON.stringify(message) + '\n');
  out(message);
};
const log = (message) => fs.appendFileSync(INBOUND, JSON.stringify(message) + '\n');
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value });

let turnSeq = 0;
let compactSeq = 0;
let activeTurn = null;
let activeCompaction = null;
/** 已受理、尚未发 item/started 的 steer：clientUserMessageId 列表。 */
let pendingSteers = [];

function emitTokenUsage(total) {
  send({
    jsonrpc: '2.0',
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: THREAD_ID,
      tokenUsage: {
        total: { inputTokens: total, cachedInputTokens: 0, outputTokens: 0 },
        last: { inputTokens: total, cachedInputTokens: 0, outputTokens: 0, totalTokens: total },
        modelContextWindow: USAGE.window,
      },
    },
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  log(message);

  const method = typeof message.method === 'string' ? message.method : '';
  const params = message.params || {};
  if (message.id === undefined) return; // 通知（initialized）无回执

  switch (method) {
    case 'initialize':
      result(message.id, { userAgent: 'fake-codex-app-server' });
      return;
    case 'thread/start':
      result(message.id, { thread: { id: THREAD_ID } });
      if (USAGE) emitTokenUsage(USAGE.before);
      return;
    case 'turn/start': {
      turnSeq += 1;
      const startedTurn = turnSeq;
      activeTurn = 'turn-fake-' + turnSeq;
      result(message.id, { turn: { id: activeTurn } });
      if (PRE_SAMPLING_COMPACT && USAGE) {
        // 内联自动压缩发生在 prompt 回合内：压缩 item 与摘要用量同属本回合。
        const inlineTurnId = activeTurn;
        setTimeout(() => {
          const itemId = 'inline-compact-' + startedTurn;
          send({
            jsonrpc: '2.0',
            method: 'item/started',
            params: {
              threadId: THREAD_ID,
              turnId: inlineTurnId,
              item: { type: 'contextCompaction', id: itemId },
            },
          });
          emitTokenUsage(USAGE.task);
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: THREAD_ID,
              turnId: inlineTurnId,
              item: { type: 'contextCompaction', id: itemId },
            },
          });
        }, 10);
      }
      return;
    }
    case 'turn/steer': {
      const clientId = params.clientUserMessageId;
      if (typeof clientId === 'string' && clientId) pendingSteers.push(clientId);
      result(message.id, {});
      return;
    }
    case 'thread/compact/start': {
      compactSeq += 1;
      const turnId = 'turn-fake-compact-' + compactSeq;
      const itemId = 'compact-item-' + compactSeq;
      result(message.id, {});
      // 引擎侧压缩回合是异步通知：让 compact() 的 RPC 回执先落地，再起回合。
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId } } });
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId: THREAD_ID,
            turnId,
            // 协议实测形态：ContextCompaction item 只有 id/type，无 status。
            item: { type: 'contextCompaction', id: itemId },
          },
        });
        if (USAGE) emitTokenUsage(USAGE.task);
        activeCompaction = { turnId, itemId };
      }, 10);
      return;
    }
    case 'thread/settings/update': {
      if (fs.existsSync(FAIL_SETTINGS)) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'thread/settings/update is not supported' },
        });
        return;
      }
      result(message.id, {});
      return;
    }
    case 'turn/settings/update':
      result(message.id, { status: 'applied' });
      return;
    case 'turn/interrupt':
      result(message.id, {});
      return;
    default:
      result(message.id, {});
      return;
  }
});

const timer = setInterval(() => {
  if (fs.existsSync(CONFIRM) && pendingSteers.length > 0) {
    const batch = pendingSteers;
    pendingSteers = [];
    for (const clientId of batch) {
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: THREAD_ID,
          turnId: activeTurn,
          item: {
            type: 'userMessage',
            id: 'item-user-' + clientId,
            clientId,
            content: [{ type: 'text', text: 'steer' }],
          },
        },
      });
    }
  }
  if (activeCompaction && fs.existsSync(COMPACTION_END)) {
    let mode = 'completed';
    try {
      mode = fs.readFileSync(COMPACTION_END, 'utf8').trim() || 'completed';
      fs.rmSync(COMPACTION_END, { force: true });
    } catch {
      // 读不到触发文件 = 本轮不结案，下一 tick 再试。
      return;
    }
    const { turnId, itemId } = activeCompaction;
    activeCompaction = null;
    if (mode === 'failed') {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: THREAD_ID,
          turn: { id: turnId, status: 'failed', error: { message: 'compaction failed' } },
        },
      });
      return;
    }
    if (mode === 'completed') {
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId: THREAD_ID, turnId, item: { type: 'contextCompaction', id: itemId } },
      });
    }
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed' } },
    });
    if (USAGE) setTimeout(() => emitTokenUsage(USAGE.after), 5);
    return;
  }
  if (fs.existsSync(FINISH) && activeTurn !== null) {
    const turnId = activeTurn;
    activeTurn = null;
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed' } },
    });
    if (PRE_SAMPLING_COMPACT && USAGE) {
      // 压缩后真实水位在回合收尾之后才到达（与 thread/compact/start 剧本同形）。
      setTimeout(() => emitTokenUsage(USAGE.after), 5);
    }
  }
}, 20);
timer.unref?.();
`;
}

export interface CodexFakeAppServer {
  readonly cliEntry: string;
  /** 写入后引擎消费已受理的 steer（item/started userMessage.clientId）。 */
  readonly confirmPath: string;
  /** 写入后当前 prompt 回合收尾（turn/completed）。 */
  readonly finishPath: string;
  /** 写入后 thread/settings/update 返回 -32601（旧版引擎/乐观降级路径）。 */
  readonly failSettingsPath: string;
  /**
   * 写入后收尾当前压缩回合；内容决定形态：
   *   `completed`（默认）= item/completed + turn/completed；
   *   `failed` = turn/completed{failed}（无完成帧）；
   *   `omit` = turn/completed{completed}（缺 item/completed，走回合收尾兜底）。
   */
  readonly compactionEndPath: string;
  /** 适配器写进 stdin 的每一帧（JSONL）。 */
  readonly inboundPath: string;
  /** 假 app-server 写到 stdout 的每一帧（JSONL）：证明「通知确实发出」。 */
  readonly outboundPath: string;
}

export function writeCodexFakeAppServer(
  dir: string,
  options: CodexFakeAppServerOptions = {},
): CodexFakeAppServer {
  const cliEntry = join(dir, 'fake-codex-app-server.cjs');
  const inboundPath = join(dir, 'fake-codex-inbound.jsonl');
  const outboundPath = join(dir, 'fake-codex-outbound.jsonl');
  const confirmPath = join(dir, '.fake-codex-confirm-steer');
  const finishPath = join(dir, '.fake-codex-finish-turn');
  const failSettingsPath = join(dir, '.fake-codex-fail-settings');
  const compactionEndPath = join(dir, '.fake-codex-compaction-end');
  writeFileSync(
    cliEntry,
    script(
      { inbound: inboundPath, outbound: outboundPath, confirm: confirmPath, finish: finishPath, failSettings: failSettingsPath, compactionEnd: compactionEndPath },
      options,
    ),
    { encoding: 'utf8', mode: 0o644 },
  );
  return { cliEntry, confirmPath, finishPath, failSettingsPath, compactionEndPath, inboundPath, outboundPath };
}

export interface CodexInboundFrame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

/** 读回适配器写进 stdin 的帧（文件可能尚未创建 = 尚未写任何帧）。 */
export function readCodexInbound(path: string): CodexInboundFrame[] {
  return readFrames(path);
}

/** 读回假 app-server 写到 stdout 的帧（负例用它先证明「通知确实发出」）。 */
export function readCodexOutbound(path: string): CodexInboundFrame[] {
  return readFrames(path);
}

function readFrames(path: string): CodexInboundFrame[] {
  let raw = '';
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as CodexInboundFrame);
}
