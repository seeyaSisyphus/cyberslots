/**
 * 假 Claude CLI（仅测试基建）：一个真实的 Node 子进程，走 ClaudeAdapter 的生产
 * spawn 路径（`cliEntry` → `process.execPath <脚本>`），而不是 mock `child_process`。
 *
 * 脚本按 stream-json 协议读 stdin、写 stdout NDJSON，只实现后台 Agent 生命周期
 * 所需的最小帧序：
 *   assistant(tool_use Agent, run_in_background) → system(task_started) →
 *   user(派发回执) → result(主回合) → [等触发文件] → system(task_notification) →
 *   system(init, 注入回合) → result(注入回合)。
 *
 * 触发文件让测试能在「主 result 已到、后台任务仍存活」的窗口内做断言，不依赖墙钟。
 * 帧形状取自 `ClaudeAdapter.test.ts` 的 2.1.220 实测形态（正文与 id 为测试值）。
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

function script(triggerPath: string): string {
  return String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const TRIGGER = ${JSON.stringify(triggerPath)};
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const TOOL_USE_ID = 'agent-bg-1';
const TASK_ID = 'task-bg-1';
let started = false;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type !== 'user' || started) return;
  started = true;
  setTimeout(() => {
    out({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: TOOL_USE_ID,
            name: 'Agent',
            input: {
              description: 'background research',
              prompt: 'read the repo',
              subagent_type: 'Explore',
              run_in_background: true,
            },
          },
        ],
      },
    });
    out({
      type: 'system',
      subtype: 'task_started',
      task_id: TASK_ID,
      tool_use_id: TOOL_USE_ID,
      task_type: 'local_agent',
      is_backgrounded: true,
    });
    out({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: TOOL_USE_ID,
            content: 'Async agent launched successfully. Task ID: ' + TASK_ID,
          },
        ],
      },
    });
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 100, output_tokens: 50 },
      duration_ms: 1000,
    });
    const timer = setInterval(() => {
      if (!fs.existsSync(TRIGGER)) return;
      clearInterval(timer);
      out({
        type: 'system',
        subtype: 'task_notification',
        task_id: TASK_ID,
        tool_use_id: TOOL_USE_ID,
        status: 'completed',
        summary: 'background research complete',
      });
      out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' });
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 10, output_tokens: 5 },
        duration_ms: 500,
      });
    }, 20);
  }, 50);
});
`;
}

export interface FakeClaudeCli {
  readonly cliEntry: string;
  /** 测试写入该文件后，脚本才发后台终态与注入回合。 */
  readonly triggerPath: string;
}

export function writeFakeClaudeCli(dir: string): FakeClaudeCli {
  const cliEntry = join(dir, 'fake-claude.cjs');
  const triggerPath = join(dir, '.fake-claude-finish');
  writeFileSync(cliEntry, script(triggerPath), { encoding: 'utf8', mode: 0o644 });
  return { cliEntry, triggerPath };
}
