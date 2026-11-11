/**
 * createRecordingProcess 的真实子进程回归（本轮 stdio 引擎接入的进程 tee 缝）。
 *
 * 与 `--selftest` 的合成帧不同，这里用**真实 node 子进程**证明包装没有改变生产语义：
 *   · stdout：消费者收到全部字节（含跨 chunk 的非 ASCII），行帧与 recorder 一致；
 *   · stdin：write 原样到达子进程，同时按 \n 记 direction=out 帧；
 *   · 生命周期：exit code、kill、pid/stderr/stdin 身份、on/once/off/removeListener、
 *     ref/unref 都委托到真实 child；
 *   · end/close 透传（消费者能正常看到流结束）。
 */
import { spawn, type SpawnOptions } from 'node:child_process';

import { afterEach, describe, expect, it } from 'vitest';

import { createRecordingProcess, WireRecorder } from '../scripts/engine-wire-recorder.mjs';

const liveChildren: Array<ReturnType<typeof spawn>> = [];

afterEach(() => {
  for (const child of liveChildren.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
});

interface Harness {
  wrapper: ReturnType<typeof createRecordingProcess>;
  recorder: WireRecorder;
  real: () => ReturnType<typeof spawn>;
  lines: string[];
  streamEvents: string[];
  closed: Promise<void>;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function launch(script: string, engine = 'claude'): Harness {
  const recorder = new WireRecorder();
  let real: ReturnType<typeof spawn> | undefined;
  const spawnImpl = (command: string, args: string[], options: SpawnOptions) => {
    real = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell === true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    liveChildren.push(real);
    return real;
  };
  const wrapper = createRecordingProcess(
    spawnImpl,
    recorder,
    {
      command: process.execPath,
      args: ['-e', script],
      cwd: process.cwd(),
      env: process.env,
      shell: false,
    },
    engine,
  );

  const lines: string[] = [];
  const streamEvents: string[] = [];
  let markClosed: () => void = () => {};
  let markEnded: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const ended = new Promise<void>((resolve) => {
    markEnded = resolve;
  });
  wrapper.stdout.setEncoding('utf8');
  wrapper.stdout.on('data', (chunk: string) => lines.push(chunk));
  wrapper.stdout.on('end', () => {
    streamEvents.push('end');
    markEnded();
  });
  wrapper.stdout.on('close', () => {
    streamEvents.push('close');
    markClosed();
  });

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    wrapper.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      resolve({ code, signal });
    });
  });

  return {
    wrapper,
    recorder,
    real: () => {
      if (!real) throw new Error('spawnImpl 未被调用');
      return real;
    },
    lines,
    streamEvents,
    closed: Promise.all([closed, ended]).then(() => undefined),
    exit,
  };
}

describe('createRecordingProcess（真实 node 子进程）', () => {
  it('stdout 全字节透传（跨 chunk 非 ASCII）且 recorder 行帧一致', async () => {
    // 子进程先输出「emoji 中间被切开」的一半字节，再输出另一半 + 第二行。
    const script = `
      const text = '中文🙂';
      const line = JSON.stringify({ id: 1, type: 'text', text }) + '\\n';
      const bytes = Buffer.from(line, 'utf8');
      const emoji = Buffer.from('🙂', 'utf8');
      const at = bytes.indexOf(emoji);
      process.stdout.write(bytes.subarray(0, at + 2));
      setTimeout(() => {
        process.stdout.write(bytes.subarray(at + 2));
        process.stdout.write(JSON.stringify({ id: 2, type: 'text', text: 'done' }) + '\\n');
      }, 5);
    `;
    const harness = launch(script);
    const { code } = await harness.exit;
    await harness.closed;

    const expected =
      `${JSON.stringify({ id: 1, type: 'text', text: '中文🙂' })}\n` +
      `${JSON.stringify({ id: 2, type: 'text', text: 'done' })}\n`;
    // 消费者拿到的字节/字符串必须完整：跨 chunk 解码错一个字节，JSON.parse 就会红。
    expect(harness.lines.join('')).toBe(expected);
    expect(code).toBe(0);
    expect(harness.wrapper.exitCode).toBe(0);
    expect(harness.streamEvents).toContain('end');
    expect(harness.streamEvents).toContain('close');

    expect(harness.recorder.errors).toEqual([]);
    expect(harness.recorder.lines).toHaveLength(2);
    const [first, second] = harness.recorder.lines;
    expect(first.channel).toBe('proc');
    expect(first.direction).toBe('in');
    // 中文 2 个 UTF-16 单元 + emoji 代理对 2 个 = 4；解码失败会变成替换字符或非 JSON 标记。
    expect(first.payload).toEqual({ id: 1, type: 'text', text: '<text:length=4>' });
    expect(second.payload).toEqual({ id: 2, type: 'text', text: '<text:length=4>' });
    expect(JSON.stringify(harness.recorder.lines)).not.toContain('__non_json__');

    // 同形包装：身份面必须就是真 child（适配器的 pid/日志/stderr 依赖它）。
    const real = harness.real();
    expect(harness.wrapper.pid).toBe(real.pid);
    expect(harness.wrapper.stdin).toBe(real.stdin);
    expect(harness.wrapper.stderr).toBe(real.stderr);
    expect(harness.wrapper.killed).toBe(real.killed);
  });

  it('stdin 写入到达子进程，且按行记 direction=out 帧', async () => {
    const script = `
      process.stdin.setEncoding('utf8');
      let buffer = '';
      process.stdin.on('data', (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf('\\n');
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          const frame = JSON.parse(line);
          process.stdout.write(JSON.stringify({ echo: frame.id }) + '\\n');
          index = buffer.indexOf('\\n');
        }
      });
      process.stdin.on('end', () => process.exit(0));
    `;
    const harness = launch(script);
    const first = `${JSON.stringify({ id: 10, method: 'initialize' })}\n`;
    const second = `${JSON.stringify({ id: 11, method: 'turn/start', text: '跨块中文' })}\n`;
    // 拆成多次 write：行缓冲必须跨 chunk 拼回一行，转发内容必须逐字节不变。
    harness.wrapper.stdin.write(first.slice(0, 7));
    harness.wrapper.stdin.write(first.slice(7));
    harness.wrapper.stdin.write(second.slice(0, second.indexOf('中') + 1));
    harness.wrapper.stdin.write(second.slice(second.indexOf('中') + 1));

    const echoed = await new Promise<string>((resolve) => {
      let text = '';
      harness.wrapper.stdout.on('data', (chunk: string) => {
        text += chunk;
        if (text.split('\n').filter(Boolean).length >= 2) resolve(text);
      });
    });
    harness.wrapper.stdin.end();
    const { code } = await harness.exit;

    expect(code).toBe(0);
    // 子进程真的收到了两帧（echo 是子进程解析后的 id）。
    expect(echoed).toBe(`${JSON.stringify({ echo: 10 })}\n${JSON.stringify({ echo: 11 })}\n`);
    // 出站帧：适配器→引擎 = out，正文仍脱敏。
    const outbound = harness.recorder.lines.filter((line) => line.channel === 'proc' && line.direction === 'out');
    expect(outbound).toHaveLength(2);
    expect(outbound[0].payload).toEqual({ id: 10, method: 'initialize' });
    expect(outbound[1].payload).toEqual({
      id: 11,
      method: 'turn/start',
      text: '<text:length=4>',
    });
    // 子进程的 echo 是入站帧（in），双向都记到了。
    expect(
      harness.recorder.lines.filter((line) => line.channel === 'proc' && line.direction === 'in'),
    ).toHaveLength(2);
    expect(harness.recorder.errors).toEqual([]);
  });

  it('exit code / kill / 事件委托（once、removeListener、ref、unref）正常', async () => {
    const fast = launch('process.exit(7);');
    const fastExit = await fast.exit;
    expect(fastExit.code).toBe(7);
    expect(fast.wrapper.exitCode).toBe(7);

    const slow = launch("process.stdout.write('READY\\n'); setInterval(() => {}, 1000);");
    await new Promise<void>((resolve) => {
      slow.wrapper.stdout.on('data', (chunk: string) => {
        if (chunk.includes('READY')) resolve();
      });
    });
    expect(slow.wrapper.pid).toBe(slow.real().pid);
    // removeListener 必须真的委托：注销后的 once 不再触发。
    const removed: string[] = [];
    const listener = () => removed.push('should-not-run');
    slow.wrapper.once('exit', listener);
    slow.wrapper.removeListener('exit', listener);
    expect(slow.wrapper.ref()).toBe(slow.wrapper);
    expect(slow.wrapper.unref()).toBe(slow.wrapper);
    expect(slow.wrapper.kill('SIGKILL')).toBe(true);
    const killed = await slow.exit;
    await slow.closed;
    expect(slow.wrapper.exitCode !== null || slow.real().signalCode !== null).toBe(true);
    expect(killed.code !== null || killed.signal !== null).toBe(true);
    expect(slow.wrapper.killed).toBe(true);
    expect(removed).toEqual([]);
    expect(slow.streamEvents).toContain('close');
  });

  it('未知引擎拒绝包装（antigravity 走 ACP Stream tap，不伪造 ChildProcess）', () => {
    expect(() =>
      createRecordingProcess(
        () => {
          throw new Error('不应 spawn');
        },
        new WireRecorder(),
        { command: 'x', args: [], cwd: process.cwd(), env: process.env, shell: false },
        'antigravity',
      ),
    ).toThrow(/createRecordingProcess 只支持/);
  });
});
