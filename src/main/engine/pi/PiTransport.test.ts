/**
 * PiProcessTransport 真实子进程回归 —— pending / timeout / 退出 / backpressure / dispose。
 *
 * R2 审查指出：协议反例此前只用假通道验证，传输层（id 关联、超时兑现、退出减记、
 * 大帧写入背压）没有真实进程回归。本文件用一个小 Node 子进程（读 LF 帧、按 id 回
 * response）走**真实 spawn**，钉住四条终态路径。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const isolation = vi.hoisted(() => ({
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: isolation.isolate,
}));

import { PiProcessTransport, summarizeSpawnArgs } from './PiTransport';
import type { PiFrame } from './piProtocol';

/** 测试用「Pi 服务端」：LF 帧进，response 出；`slow` 故意不回（测超时），`die` 直接退出。 */
const SERVER_SOURCE = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === 'die') process.exit(3);
  if (frame.type === 'slow') return;
  const out = { type: 'response', id: frame.id, command: frame.type, success: true, data: { len: (frame.message || '').length } };
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;

let dir = '';
let server = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-pi-transport-'));
  server = join(dir, 'server.cjs');
  writeFileSync(server, SERVER_SOURCE, 'utf8');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeTransport(): {
  transport: PiProcessTransport;
  frames: PiFrame[];
  exits: Error[];
} {
  const frames: PiFrame[] = [];
  const exits: Error[] = [];
  const transport = new PiProcessTransport({
    command: process.execPath,
    args: [server],
    cwd: dir,
    env: { ...process.env },
    onFrame: (f) => frames.push(f),
    onExit: (e) => exits.push(e.error),
  });
  transport.start();
  return { transport, frames, exits };
}

describe('PiProcessTransport · 真实子进程', () => {
  it('按 id 关联响应；事件帧进 tap', async () => {
    isolation.isolate.mockClear();
    const { transport, frames } = makeTransport();
    try {
      expect(isolation.isolate).toHaveBeenCalledWith({
        pid: transport.pid,
        kind: 'engine-session',
        tag: 'pi',
      });
      const res = await transport.request({ type: 'echo', message: 'hello' });
      expect(res).toMatchObject({ type: 'response', command: 'echo', success: true, data: { len: 5 } });
      expect(frames).toEqual([]);
    } finally {
      await transport.dispose();
    }
  });

  it('★ 超时：pending 兑现（reject）且从台账移除，不残留', async () => {
    const { transport } = makeTransport();
    try {
      await expect(transport.request({ type: 'slow' }, { timeoutMs: 50 })).rejects.toThrow(/timed out/);
      // 超时后同 id 不会被迟到响应误兑现（进程仍活着，后续请求正常）。
      const res = await transport.request({ type: 'echo', message: 'after' });
      expect(res.success).toBe(true);
    } finally {
      await transport.dispose();
    }
  });

  it('★ 进程退出：所有 pending 以退出错误兑现（不悬挂）', async () => {
    const { transport, exits } = makeTransport();
    try {
      const slow = transport.request({ type: 'slow' }, { timeoutMs: null });
      // 先挂 handler 再触发退出：中间窗口内的 reject 不能被 Node 记为 unhandled。
      const slowRejected = expect(slow).rejects.toThrow(/exited/);
      await new Promise((r) => setTimeout(r, 20));
      await transport.request({ type: 'die' }).catch(() => undefined);
      await slowRejected;
      await new Promise((r) => setTimeout(r, 20));
      expect(exits.length).toBe(1);
    } finally {
      await transport.dispose();
    }
  });

  it('★ 大帧写入（2MB）不挂起：stdin 背压路径可完成往返', async () => {
    const { transport } = makeTransport();
    try {
      const big = 'x'.repeat(2 * 1024 * 1024);
      const res = await transport.request({ type: 'echo', message: big }, { timeoutMs: 10_000 });
      expect(res).toMatchObject({ success: true, data: { len: big.length } });
    } finally {
      await transport.dispose();
    }
  }, 30_000);

  it('dispose：关闭 stdin、等进程退出，并在途请求被兑现', async () => {
    const { transport } = makeTransport();
    const slow = transport.request({ type: 'slow' }, { timeoutMs: null });
    // 先挂 handler 再 dispose（dispose 内部 failPending 会立刻 reject）。
    const slowRejected = expect(slow).rejects.toThrow(/disposed|exited/);
    await new Promise((r) => setTimeout(r, 20));
    await transport.dispose();
    await slowRejected;
    expect(transport.exited).toBe(true);
  });
});

describe('PiTransport · 启动日志摘要', () => {
  it('摘要不含系统提示正文/完整路径（与真实 spawn 无关，纯函数）', () => {
    const summary = summarizeSpawnArgs(['--mode', 'rpc', '--append-system-prompt', 'SECRET BODY', '--session', '/home/u/sess.jsonl']);
    const text = JSON.stringify(summary);
    expect(text).not.toContain('SECRET BODY');
    expect(text).not.toContain('/home/u');
    expect(summary).toMatchObject({ promptChars: 11, sessionFile: 'sess.jsonl', redactedValues: 2 });
  });
});
