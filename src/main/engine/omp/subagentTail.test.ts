/**
 * subagentTail 单测：omp 子代理存活信号 + 过程流采集（形状取自真实转写文件
 * `~/.omp/agent/sessions/**\/<agentId>.jsonl`，全部用临时目录 + 真实文件 IO，不 mock fs）。
 *
 * 回归锚点：
 *  ① phase：有未收结果的工具调用 = tool；toolResult 全收齐 = model（等模型）；
 *  ② **无新写入不出帧**（静默期不刷屏，「已静默多久」由消费端自行计时）；
 *  ③ 半行不当数据，offset 只推到最后一个换行，补齐后下一轮才消费；
 *  ④ 一轮多条新行合并成**一帧**（追赶不得每条一帧）；
 *  ⑤ 过程流条目：tool_call / tool_result 按 toolCallId 配对、不截断；
 *  ⑥ 文件未落盘 → 只发一次「启动中」占位；
 *  ⑦ finish 补采尾巴且不重复发已发过的条目。
 */
import { appendFile, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { OmpSubagentTail } from './subagentTail';

const dirs: string[] = [];

async function makeFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omp-subtail-'));
  dirs.push(dir);
  return path.join(dir, 'Review.jsonl');
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const j = (o: unknown): string => `${JSON.stringify(o)}\n`;

const session = j({ type: 'session', version: 3, id: 'a', timestamp: '2026-10-04T14:01:12.840Z' });
const userTask = j({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'review it' }] } });

function assistantCall(id: string, name: string, args: Record<string, unknown>, totalTokens = 100, thinking = 'looking'): string {
  return j({
    type: 'message',
    timestamp: '2026-10-04T14:01:14.997Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking },
        { type: 'toolCall', id, name, arguments: args },
      ],
      usage: { input: 60, output: 40, totalTokens },
    },
  });
}

const toolStart = (id: string, name: string): string =>
  j({ type: 'custom', customType: 'tool_execution_start', data: { toolCallId: id, toolName: name } });

const toolResult = (id: string, name: string, text: string, isError = false): string =>
  j({ type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError } });

describe('OmpSubagentTail', () => {
  it('★ 文件未落盘：只发一次「启动中」占位，之后静默', async () => {
    const file = await makeFile();
    const tail = new OmpSubagentTail(file, 1_000);
    const first = tail.poll();
    expect(first).toMatchObject({ grew: false, activity: { at: 1_000 }, line: '' });
    expect(tail.poll()).toBeUndefined();
  });

  it('★ 进度行跟随最近工具调用；工具结果作为过程流增量到达；activity 只给 at（无阶段推断）', async () => {
    const file = await makeFile();
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'git diff', i: 'Reading patch' }) + toolStart('c1', 'bash'));
    const tail = new OmpSubagentTail(file);
    const f1 = tail.poll()!;
    expect(Object.keys(f1.activity)).toEqual(['at']);
    expect(f1.line).toBe('bash: Reading patch');
    expect(f1.grew).toBe(true);

    await appendFile(file, toolResult('c1', 'bash', 'diff output'));
    const f2 = tail.poll()!;
    expect(f2.transcript.map((e) => e.kind)).toEqual(['tool_result']);
    expect(Object.keys(f2.activity)).toEqual(['at']);
  });

  it('★ bash 工具条目的 text = 命令原文（命令卡才有标头；不能只剩工具名 + OUTPUT）', async () => {
    const file = await makeFile();
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'git diff --stat', i: 'Reading patch' }) + assistantCall('c2', 'read', { path: 'a.ts' }));
    const frame = new OmpSubagentTail(file).poll()!;
    const calls = frame.transcript.filter((e) => e.kind === 'tool_call');
    expect(calls[0]).toMatchObject({ toolCallId: 'c1', text: 'git diff --stat', toolKind: 'execute' });
    expect(calls[0]!.input).toContain('git diff --stat');
    expect(calls[1]).toMatchObject({ toolCallId: 'c2', text: 'read' });
  });

  it('★ 无新写入不出帧（静默期不刷屏）；有写入 at 前移', async () => {
    const file = await makeFile();
    await writeFile(file, session + userTask);
    const tail = new OmpSubagentTail(file);
    const first = tail.poll()!;
    expect(tail.poll()).toBeUndefined();
    expect(tail.poll()).toBeUndefined();
    const later = new Date(Date.now() + 60_000); // 显式推后 mtime，免依赖真实时钟走字
    await appendFile(file, assistantCall('c1', 'bash', { command: 'ls' }));
    await utimes(file, later, later);
    const next = tail.poll()!;
    expect(next.activity.at).toBeGreaterThan(first.activity.at);
  });

  it('★ 半行不消费，补齐后才出现（offset 只推到最后一个换行）', async () => {
    const file = await makeFile();
    const full = assistantCall('c1', 'bash', { command: 'ls', i: 'Listing' });
    await writeFile(file, session + full.slice(0, full.length / 2));
    const tail = new OmpSubagentTail(file);
    const f1 = tail.poll()!;
    expect(f1.transcript).toHaveLength(0);
    expect(f1.stats.totalToolUseCount).toBe(0);
    await appendFile(file, full.slice(full.length / 2));
    const f2 = tail.poll()!;
    expect(f2.stats.totalToolUseCount).toBe(1);
    expect(f2.transcript.map((e) => e.kind)).toEqual(['think', 'tool_call']);
  });

  it('★ 追赶：一轮多条新行合并成一帧，条目按 seq 升序且 tool_call/tool_result 配对不截断', async () => {
    const file = await makeFile();
    const big = 'x'.repeat(50_000);
    await writeFile(
      file,
      session +
        userTask +
        assistantCall('c1', 'read', { path: 'a.ts' }, 100, 'first thought') +
        toolStart('c1', 'read') +
        toolResult('c1', 'read', big) +
        assistantCall('c2', 'bash', { command: 'false' }, 200, 'second thought') +
        toolStart('c2', 'bash') +
        toolResult('c2', 'bash', 'boom', true),
    );
    const tail = new OmpSubagentTail(file);
    const frame = tail.poll()!;
    const seqs = frame.transcript.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(frame.transcript.map((e) => e.kind)).toEqual(['think', 'tool_call', 'tool_result', 'think', 'tool_call', 'tool_result']);
    const results = frame.transcript.filter((e) => e.kind === 'tool_result');
    expect(results[0]).toMatchObject({ toolCallId: 'c1', ok: true });
    expect(results[0]!.output).toHaveLength(50_000);
    expect(results[1]).toMatchObject({ toolCallId: 'c2', ok: false, output: 'boom' });
    expect(frame.transcript.find((e) => e.kind === 'tool_call')).toMatchObject({ toolCallId: 'c1', toolKind: 'read' });
    expect(frame.stats).toMatchObject({ totalTokens: 300, totalToolUseCount: 2 });
    expect(Object.keys(frame.activity)).toEqual(['at']);
    // 再采一次：已全部消费，不重复发。
    expect(tail.poll()).toBeUndefined();
  });

  it('坏行/未知行只丢那一行，不连累整份采集', async () => {
    const file = await makeFile();
    await writeFile(file, `${session}not json at all\n${j({ type: 'title', title: '' })}${assistantCall('c1', 'bash', { command: 'ls' })}`);
    const frame = new OmpSubagentTail(file).poll()!;
    expect(frame.stats.totalToolUseCount).toBe(1);
    expect(frame.transcript.map((e) => e.kind)).toContain('tool_call');
  });

  it('已用时取 session 起点到最后写入', async () => {
    const file = await makeFile();
    await writeFile(file, session + userTask);
    const tail = new OmpSubagentTail(file);
    const frame = tail.poll()!;
    // session 起点是 2026-10-04T14:01:12.840Z，文件 mtime 为现在 → 已用时远大于 0。
    expect(frame.stats.totalDurationMs).toBeGreaterThan(0);
  });

  it('★ finish：补采尾巴并出最终帧；之后不再重复已发条目', async () => {
    const file = await makeFile();
    await writeFile(file, session + userTask + assistantCall('c1', 'bash', { command: 'ls' }));
    const tail = new OmpSubagentTail(file);
    tail.poll();
    await appendFile(file, toolResult('c1', 'bash', 'done'));
    const last = tail.finish()!;
    expect(last.transcript.map((e) => e.kind)).toEqual(['tool_result']);
    expect(Object.keys(last.activity)).toEqual(['at']);
  });
});
