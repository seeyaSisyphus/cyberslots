/**
 * 可控的假 Claude CLI（仅测试基建）：真实 Node 子进程，走 `ClaudeAdapter` 的生产
 * spawn 路径（`cliEntry` → `process.execPath <脚本>`），不是 mock `child_process`。
 *
 * 与 `claudeFakeCli.ts` 的分工：那一份只演后台 Agent 生命周期；本份演**控制面**
 * （set_model / set_permission_mode / cancel_async_message）与**引导命运帧**
 * （command_lifecycle），供 steer / 模型热切 / 模式热切的公开管线用例驱动。
 *
 * 触发面全部是文件（不依赖墙钟、不靠文本匹配）：
 *   · `confirmPath` 写入后，对本进程收到的每条带 uuid 的 user 消息发一次
 *     `command_lifecycle{state:'started'}`（= 引擎消费确认）；
 *   · `duplicateConfirmPath` 写入后，对已确认的 steer **再发一次** started
 *     （重复帧/重连重放的对抗用例；每条 uuid 只重发一次）；
 *   · `lateConfirmPath` 写入后，对**所有**已登记的 steer（含已撤回）各发一次
 *     started —— 模拟撤回/收尾之后迟到的“已消费”命运帧；
 *   · `finishPath` 写入后，若回合开启则发 assistant + result（= 回合收尾）；
 *   · `abortPath` 写入后，发 `result{terminal_reason:'aborted_streaming'}`（= 用户中止
 *     回合，适配器据此走 interrupted 收尾）。
 *
 * 所有入站帧原样写入 `inboundPath`（JSONL），测试据此断言出站控制帧的真实载荷；
 * 所有**出站帧**（本进程写到 stdout 的每一帧）另写 `sentPath` —— 负例必须先证明
 * 「假引擎确实发出了那条命运帧」，再断言适配器不产生/不重复产生确认，否则断言会
 * 在假引擎根本没发帧时空过（红队实证）。
 *
 * 帧形状取自 `ClaudeAdapter.test.ts` / `scripts/probe-claude-steer.mjs` 的实测形态。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function script(paths: {
  inbound: string;
  sent: string;
  confirm: string;
  duplicateConfirm: string;
  lateConfirm: string;
  finish: string;
  abort: string;
}): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const INBOUND = ${JSON.stringify(paths.inbound)};
const SENT = ${JSON.stringify(paths.sent)};
const CONFIRM = ${JSON.stringify(paths.confirm)};
const DUPLICATE_CONFIRM = ${JSON.stringify(paths.duplicateConfirm)};
const LATE_CONFIRM = ${JSON.stringify(paths.lateConfirm)};
const FINISH = ${JSON.stringify(paths.finish)};
const ABORT = ${JSON.stringify(paths.abort)};
const SESSION_ID = 'fake-claude-control-session';
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const log = (frame) => fs.appendFileSync(INBOUND, JSON.stringify(frame) + '\n');
/** 全部出站帧留痕：测试据此等待「假引擎确实发了这条帧」。 */
const send = (frame) => {
  fs.appendFileSync(SENT, JSON.stringify(frame) + '\n');
  out(frame);
};

let seeded = false;
let turnOpen = false;
/** uuid → { confirmed, cancelled, duplicateSent, lateSent }：命运帧/撤回裁决的本地台账。 */
const steers = new Map();

function emitInit() {
  send({
    type: 'system',
    subtype: 'init',
    session_id: SESSION_ID,
    model: 'claude-fake-a',
    capabilities: ['msg_lifecycle_v1'],
    slash_commands: ['compact'],
  });
}

function respondSuccess(requestId, payload) {
  send({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: payload || {} },
  });
}

function respondError(requestId, error) {
  send({
    type: 'control_response',
    response: { subtype: 'error', request_id: requestId, error },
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

  if (message.type === 'user') {
    turnOpen = true;
    if (!seeded) {
      seeded = true;
      emitInit();
    }
    const uuid = typeof message.uuid === 'string' ? message.uuid : '';
    if (uuid) steers.set(uuid, { confirmed: false, cancelled: false, duplicateSent: false, lateSent: false });
    return;
  }

  if (message.type !== 'control_request') return;
  const request = message.request || {};
  const requestId = message.request_id;

  if (request.subtype === 'set_model') {
    if (request.model === 'claude-fake-bad') respondError(requestId, 'model unavailable');
    else respondSuccess(requestId, {});
    return;
  }
  if (request.subtype === 'set_permission_mode') {
    // 真实 CLI 在组织策略禁 bypass / 企业设置 disableBypass 时回拒：用它演回滚路径。
    if (request.mode === 'bypassPermissions') respondError(requestId, 'bypass disabled by policy');
    else respondSuccess(requestId, {});
    return;
  }
  if (request.subtype === 'cancel_async_message') {
    const entry = steers.get(request.message_uuid);
    if (entry && !entry.confirmed && !entry.cancelled) {
      entry.cancelled = true;
      respondSuccess(requestId, { cancelled: true });
    } else {
      respondSuccess(requestId, { cancelled: false });
    }
    return;
  }
  respondSuccess(requestId, {});
});

const timer = setInterval(() => {
  if (fs.existsSync(CONFIRM)) {
    for (const [uuid, entry] of steers) {
      if (entry.confirmed || entry.cancelled) continue;
      entry.confirmed = true;
      send({ type: 'command_lifecycle', session_id: SESSION_ID, command_uuid: uuid, state: 'started' });
    }
  }
  if (fs.existsSync(DUPLICATE_CONFIRM)) {
    for (const [uuid, entry] of steers) {
      if (!entry.confirmed || entry.cancelled || entry.duplicateSent) continue;
      entry.duplicateSent = true;
      send({ type: 'command_lifecycle', session_id: SESSION_ID, command_uuid: uuid, state: 'started' });
    }
  }
  if (fs.existsSync(LATE_CONFIRM)) {
    for (const [uuid, entry] of steers) {
      if (entry.lateSent) continue;
      entry.lateSent = true;
      // 刻意不看 cancelled/confirmed：这就是「迟到帧」本身。
      send({ type: 'command_lifecycle', session_id: SESSION_ID, command_uuid: uuid, state: 'started' });
    }
  }
  if (fs.existsSync(ABORT) && turnOpen) {
    turnOpen = false;
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      terminal_reason: 'aborted_streaming',
      usage: { input_tokens: 10, output_tokens: 2 },
      duration_ms: 5,
    });
    return;
  }
  if (fs.existsSync(FINISH) && turnOpen) {
    turnOpen = false;
    send({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'FAKE_CLAUDE_CONTROL_OK' }] },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 2 },
      duration_ms: 5,
    });
  }
}, 20);
timer.unref?.();
`;
}

export interface ClaudeControlFakeCli {
  readonly cliEntry: string;
  /** 写入后引擎消费已投递的 steer（发 command_lifecycle started）。 */
  readonly confirmPath: string;
  /** 写入后对已确认 steer 重发一次 started（重复帧对抗）。 */
  readonly duplicateConfirmPath: string;
  /** 写入后对所有已登记 steer（含已撤回）各发一次 started（迟到命运帧对抗）。 */
  readonly lateConfirmPath: string;
  /** 写入后当前回合收尾（assistant + result）。 */
  readonly finishPath: string;
  /** 写入后当前回合按用户中止收尾（result{terminal_reason:'aborted_streaming'}）。 */
  readonly abortPath: string;
  /** 适配器写入 stdin 的每一帧（JSONL）。 */
  readonly inboundPath: string;
  /** 假 CLI 写到 stdout 的每一帧（JSONL）：证明「假引擎确实发了这条帧」。 */
  readonly sentPath: string;
}

export function writeClaudeControlFakeCli(dir: string): ClaudeControlFakeCli {
  const cliEntry = join(dir, 'fake-claude-control.cjs');
  const inboundPath = join(dir, 'fake-claude-control-inbound.jsonl');
  const sentPath = join(dir, 'fake-claude-control-sent.jsonl');
  const confirmPath = join(dir, '.fake-claude-confirm-steer');
  const duplicateConfirmPath = join(dir, '.fake-claude-duplicate-confirm');
  const lateConfirmPath = join(dir, '.fake-claude-late-confirm');
  const finishPath = join(dir, '.fake-claude-finish-turn');
  const abortPath = join(dir, '.fake-claude-abort-turn');
  writeFileSync(
    cliEntry,
    script({ inbound: inboundPath, sent: sentPath, confirm: confirmPath, duplicateConfirm: duplicateConfirmPath, lateConfirm: lateConfirmPath, finish: finishPath, abort: abortPath }),
    { encoding: 'utf8', mode: 0o644 },
  );
  return { cliEntry, confirmPath, duplicateConfirmPath, lateConfirmPath, finishPath, abortPath, inboundPath, sentPath };
}

export interface ClaudeControlInboundFrame {
  type?: string;
  subtype?: string;
  request_id?: string;
  request?: Record<string, unknown>;
  uuid?: string;
  message?: Record<string, unknown>;
  command_uuid?: string;
  state?: string;
  terminal_reason?: string;
}

/** 读回适配器写进 stdin 的帧（文件可能尚未创建 = 尚未写任何帧）。 */
export function readClaudeControlInbound(path: string): ClaudeControlInboundFrame[] {
  return readFrames(path);
}

/** 读回假 CLI 写到 stdout 的帧（负例用它先证明「命运帧确实发出」）。 */
export function readClaudeControlSent(path: string): ClaudeControlInboundFrame[] {
  return readFrames(path);
}

function readFrames(path: string): ClaudeControlInboundFrame[] {
  let raw = '';
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ClaudeControlInboundFrame);
}
