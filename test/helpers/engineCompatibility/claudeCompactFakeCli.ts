/**
 * 可控的假 Claude CLI（仅测试基建，compact 面）：真实 Node 子进程，走
 * `ClaudeAdapter` 的生产 spawn 路径（`cliEntry` → `process.execPath <脚本>`）。
 *
 * 与 `claudeControlFakeCli.ts` 的分工：那一份演控制面/steer 命运帧；本份只演
 * `/compact` 回合的 stdout 帧序（`status{compacting}` → 可选
 * `compact_boundary`/`status{compact_result:failed}` → `result`），供公开管线的
 * 压缩卡/水位/单一终态断言驱动。入站帧全部落 JSONL，便于核对适配器真的发出了
 * 斜杠命令。
 *
 * 三种模式（构造期固定，避免墙钟/文本匹配以外的隐式状态）：
 *   · success            —— compacting → compact_boundary(pre/post) → result；
 *   · failed-status      —— compacting → status{compact_result:'failed'} → result
 *                          （CLI 2.1.274 实测：失败后照发 success result）；
 *   · missing-boundary   —— 只有 compacting → result（无完成帧，走回合收尾兜底）。
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ClaudeCompactFakeMode = 'success' | 'failed-status' | 'missing-boundary';

export interface ClaudeCompactFakeOptions {
  mode?: ClaudeCompactFakeMode;
  /** `compact_boundary.compact_metadata.pre_tokens`（默认 249896）。 */
  preTokens?: number;
  /** `compact_boundary.compact_metadata.post_tokens`（默认 14554）。 */
  postTokens?: number;
  /** failed-status 模式回灌的引擎原文（默认含 400 超窗形态）。 */
  compactError?: string;
}

function script(
  inboundPath: string,
  options: {
    mode: ClaudeCompactFakeMode;
    preTokens: number;
    postTokens: number;
    compactError: string;
  },
): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const INBOUND = ${JSON.stringify(inboundPath)};
const MODE = ${JSON.stringify(options.mode)};
const PRE = ${JSON.stringify(options.preTokens)};
const POST = ${JSON.stringify(options.postTokens)};
const COMPACT_ERROR = ${JSON.stringify(options.compactError)};
const SESSION_ID = 'fake-claude-compact-session';
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const log = (frame) => fs.appendFileSync(INBOUND, JSON.stringify(frame) + '\n');
const respondSuccess = (requestId) => out({
  type: 'control_response',
  response: { subtype: 'success', request_id: requestId, response: {} },
});

let seeded = false;

function emitInit() {
  out({
    type: 'system',
    subtype: 'init',
    session_id: SESSION_ID,
    model: 'claude-fake-a',
    capabilities: ['msg_lifecycle_v1'],
    slash_commands: ['compact'],
  });
}

function resultFrame() {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: SESSION_ID,
    usage: { input_tokens: 10, output_tokens: 2 },
    duration_ms: 5,
  };
}

function handleUser(message) {
  if (!seeded) {
    seeded = true;
    emitInit();
  }
  const content = message && message.message && Array.isArray(message.message.content)
    ? message.message.content
    : [];
  const text = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  if (!/^\/compact(?:\s|$)/.test(text.trim())) {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'FAKE_CLAUDE_COMPACT_OK' }] } });
    out(resultFrame());
    return;
  }
  out({ type: 'system', subtype: 'status', status: 'compacting' });
  if (MODE === 'success') {
    out({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: PRE, post_tokens: POST },
    });
  } else if (MODE === 'failed-status') {
    out({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: COMPACT_ERROR,
    });
  }
  out(resultFrame());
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
    setTimeout(() => handleUser(message), 0);
    return;
  }
  if (message.type === 'control_request') {
    respondSuccess(message.request_id);
    return;
  }
});
`;
}

export interface ClaudeCompactFakeCli {
  readonly cliEntry: string;
  /** 适配器写进 stdin 的每一帧（JSONL）。 */
  readonly inboundPath: string;
}

export function writeClaudeCompactFakeCli(
  dir: string,
  options: ClaudeCompactFakeOptions = {},
): ClaudeCompactFakeCli {
  const cliEntry = join(dir, 'fake-claude-compact.cjs');
  const inboundPath = join(dir, 'fake-claude-compact-inbound.jsonl');
  const preTokens = options.preTokens ?? 249_896;
  const postTokens = options.postTokens ?? 14_554;
  const compactError =
    options.compactError ??
    "Error during compaction: API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1153198 tokens (1121198 in the messages, 32000 in the completion).";
  writeFileSync(
    cliEntry,
    script(inboundPath, {
      mode: options.mode ?? 'success',
      preTokens,
      postTokens,
      compactError,
    }),
    { encoding: 'utf8', mode: 0o644 },
  );
  return { cliEntry, inboundPath };
}
