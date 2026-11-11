import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createQoderProcessChannel, type QoderChannel } from './QoderTransport';
import type { JsonRpcMessage } from './qoderProtocol';

/**
 * QoderTransport 常驻单测（真实 Node 子进程当假 ACP 服务端）。
 *
 * 为什么需要它：qoder 的 28 例适配器测试全部注入内存版 `FakeQoderChannel`，
 * **transport 本身没有回归锚点**——而 transport 恰好是 P3 迁移改到 ACP 基座的那一层
 * （spawn/stderr/整树清理），也是唯一处理「退出时 reject pending / 超时 / respond 回执」
 * 的地方。没有这个文件，基座迁移只能靠一次性冒烟。
 *
 * 假服务端只实现最小协议：收到 `echo` 回当前状态、`slow` 不回（超时）、`crash` 退出、
 * `ask_permission` 反向发一条 `session/request_permission` 等客户端 respond。
 */
const FAKE_SERVER = String.raw`
const readline = require('node:readline');
let lastNotify = null;
let respondResult = null;
let respondError = null;
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method) {
    if (msg.method === 'notify_me') { lastNotify = msg.params && msg.params.tag; return; }
    if (msg.method === 'slow') return;
    if (msg.method === 'crash') { process.exit(3); }
    if (msg.method === 'ask_permission') {
      out({ jsonrpc: '2.0', id: 5001, method: 'session/request_permission', params: { title: 'perm' } });
      return;
    }
    if (msg.method === 'echo') {
      out({ jsonrpc: '2.0', id: msg.id, result: { id: msg.id, lastNotify, respondResult, respondError } });
      return;
    }
    return;
  }
  if (msg.id === 5001) {
    respondResult = msg.result === undefined ? null : msg.result;
    respondError = msg.error === undefined ? null : msg.error;
  }
});
`;

const dirs: string[] = [];
const channels: QoderChannel[] = [];

function launch(): {
  channel: QoderChannel;
  messages: JsonRpcMessage[];
  exits: { code: number | null; signal: NodeJS.Signals | null }[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'cs-qoder-transport-'));
  dirs.push(dir);
  const script = join(dir, 'fake-acp.cjs');
  writeFileSync(script, FAKE_SERVER, 'utf8');
  const messages: JsonRpcMessage[] = [];
  const exits: { code: number | null; signal: NodeJS.Signals | null }[] = [];
  const channel = createQoderProcessChannel({
    command: process.execPath,
    args: [script],
    cwd: dir,
    onMessage: (msg) => messages.push(msg),
    onExit: (info) => exits.push({ code: info.code, signal: info.signal }),
  });
  channels.push(channel);
  return { channel, messages, exits };
}

afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.dispose().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('QoderTransport：真实子进程上的 JSON-RPC 通道', () => {
  it('请求按 id 关联回执；notify 写入子进程（后续请求可观察到）', async () => {
    const { channel } = launch();
    channel.notify('notify_me', { tag: 't1' });
    const result = (await channel.request('echo', {})) as { lastNotify: string };
    expect(result.lastNotify).toBe('t1');
  });

  it('timeoutMs 生效且报错带方法名；0 = 不设超时', async () => {
    const { channel } = launch();
    await expect(channel.request('slow', {}, { timeoutMs: 40 })).rejects.toThrow(/request timeout: slow/u);
    // 0 表示不设超时：请求仍然在 pending（用另一个请求证明通道还活着），这里只断言
    // 不会在 40ms 内被自己的定时器拒绝 —— 用 echo 的快速回执间接证明通道可用。
    const echo = (await channel.request('echo', {}, { timeoutMs: 0 })) as { lastNotify: string | null };
    expect(echo.lastNotify === null || typeof echo.lastNotify === 'string').toBe(true);
  });

  it('respond / respondError 把回执写回子进程（agent 发起的请求）', async () => {
    const { channel, messages } = launch();
    const permission = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (messages.some((msg) => (msg as { method?: string }).method === 'session/request_permission')) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    channel.notify('ask_permission', {});
    await permission;
    channel.respond(5001, { outcome: 'selected', optionId: 'allow' });
    const answered = (await channel.request('echo', {})) as { respondResult: unknown };
    expect(answered.respondResult).toEqual({ outcome: 'selected', optionId: 'allow' });

    channel.respondError(5001, -32000, 'denied');
    const errored = (await channel.request('echo', {})) as { respondError: { code: number; message: string } };
    expect(errored.respondError).toEqual({ code: -32000, message: 'denied' });
  });

  it('进程退出 → pending 被拒（拒绝不是超时）+ onExit 恰好一次', async () => {
    const { channel, exits } = launch();
    await expect(channel.request('crash', {}, { timeoutMs: 0 })).rejects.toThrow(/qodercli exited \(code=3\)/u);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exits.length).toBe(1);
    expect(exits[0]?.code).toBe(3);
  });

  it('dispose 后请求被拒（不会静默挂起）', async () => {
    const { channel } = launch();
    await channel.request('echo', {});
    await channel.dispose();
    await expect(channel.request('echo', {}, { timeoutMs: 0 })).rejects.toThrow(/not running/u);
  });
});
