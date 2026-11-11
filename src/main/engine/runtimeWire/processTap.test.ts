import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from './recorder';
import { createRuntimeRecordingProcess, tapChildProcessForRecording } from './processTap';
import type { RuntimeSpawn } from './processTap';

function recorder(): RuntimeWireRecorder {
  return new RuntimeWireRecorder({ engine: 'claude', maxFrames: 50, now: () => 0 });
}

/** 最小假子进程：stdin/stdout 用真实流，其余字段够适配器用即可。 */
function fakeChild(): {
  child: ChildProcessWithoutNullStreams;
  stdinReceived: string[];
  stdin: PassThrough;
  stdout: PassThrough;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinReceived: string[] = [];
  stdin.on('data', (chunk: Buffer) => stdinReceived.push(chunk.toString('utf8')));
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    exitCode: null,
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, stdinReceived, stdin, stdout };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('tapChildProcessForRecording', () => {
  it('stdin 写入记成 out 帧，且原写入照常送达子进程', async () => {
    const rec = recorder();
    const { child, stdinReceived } = fakeChild();
    tapChildProcessForRecording(child, rec);

    child.stdin.write(`${JSON.stringify({ type: 'user', message: 'hello' })}\n`);
    await tick();

    expect(stdinReceived.join('')).toContain('"type":"user"');
    const frames = rec.snapshot();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ channel: 'proc', direction: 'out', payload: { type: 'user' } });
    // 脱敏：正文不落盘
    expect(JSON.stringify(frames)).not.toContain('hello');
  });

  it('stdout 分片跨行仍能还原成整帧（in 方向）', async () => {
    const rec = recorder();
    const { child, stdout } = fakeChild();
    tapChildProcessForRecording(child, rec);

    const line = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'SECRET' }] } })}\n`;
    stdout.write(line.slice(0, 12));
    stdout.write(line.slice(12, 40));
    stdout.write(line.slice(40));
    await tick();

    const frames = rec.snapshot();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ channel: 'proc', direction: 'in', payload: { type: 'assistant' } });
    expect(JSON.stringify(frames)).not.toContain('SECRET');
  });

  it('非 JSON 行（CLI 横幅）只记长度，不落原文', async () => {
    const rec = recorder();
    const { child, stdout } = fakeChild();
    tapChildProcessForRecording(child, rec);

    stdout.write('Warning: something with /home/alice/.claude/credentials.json\n');
    await tick();

    const frames = rec.snapshot();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.payload.__non_json__).toBe(true);
    expect(typeof frames[0]!.payload.chars).toBe('number');
    expect(JSON.stringify(frames)).not.toContain('/home/alice');
  });

  it('解绑后恢复原 write 并停止采集', async () => {
    const rec = recorder();
    const { child } = fakeChild();
    const unbind = tapChildProcessForRecording(child, rec);
    child.stdin.write(`${JSON.stringify({ type: 'a' })}\n`);
    await tick();
    expect(rec.size).toBe(1);
    unbind();
    child.stdin.write(`${JSON.stringify({ type: 'b' })}\n`);
    await tick();
    expect(rec.size).toBe(1);
  });

  it('收尾 flush：没有换行的最后一帧也要留下（对齐脚本录制器语义）', async () => {
    const rec = recorder();
    const { child, stdout } = fakeChild();
    tapChildProcessForRecording(child, rec);
    stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }));
    stdout.end();
    await tick();
    expect(rec.size).toBe(1);
    expect(rec.snapshot()[0]!.payload.type).toBe('result');
  });
});

describe('createRuntimeRecordingProcess', () => {
  it('spawn 参数与生产逐字段一致，且返回的进程已挂采集', async () => {
    const rec = recorder();
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    // 假 spawn：只为断言「参数逐字段透传」，故显式收窄成最小形状再断言。
    const spawnLike = ((
      command: string,
      args: string[],
      options: Record<string, unknown>,
    ) => {
      calls.push({ command, args, options });
      return fakeChild().child;
    }) as unknown as RuntimeSpawn;
    const factory = createRuntimeRecordingProcess(spawnLike, rec);
    const child = factory({
      command: 'claude',
      args: ['-p', '--input-format', 'stream-json'],
      cwd: '/tmp/work',
      env: { PATH: '/usr/bin' },
      shell: false,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('claude');
    expect(calls[0]!.args).toEqual(['-p', '--input-format', 'stream-json']);
    expect(calls[0]!.options).toMatchObject({
      cwd: '/tmp/work',
      env: { PATH: '/usr/bin' },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stdin.write(`${JSON.stringify({ type: 'user' })}\n`);
    await tick();
    expect(rec.size).toBe(1);
  });
});
