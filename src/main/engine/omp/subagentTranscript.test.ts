/**
 * OMP 子代理转录解析 / 安全读文件单测。
 *
 * 钉住的契约：
 *  · OMP session JSONL 的 message 形状（user/assistant text/thinking/toolCall/toolResult）
 *    被无损翻成 SubagentTranscriptEntry；非 message 行忽略；
 *  · `seqBase` 是累计解析条目数（增量续读不撞号）；
 *  · 直接读文件只允许父会话目录 / artifacts 目录内，`../` 与外部路径一律 unavailable；
 *  · 增量读取的 nextByte 是绝对偏移，reset 语义正确。
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { isPathWithin } from '../../util/pathFlavor';
import {
  OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES,
  OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES,
  parseOmpSubagentEntries,
  readOmpSubagentTranscriptFile,
  resolveOmpSubagentTranscriptPath,
} from './subagentTranscript';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omp-sub-transcript-'));
  dirs.push(dir);
  return dir;
}

function sessionEntry(message: Record<string, unknown>, ts: number): Record<string, unknown> {
  return { type: 'message', id: `e${ts}`, parentId: null, timestamp: new Date(ts).toISOString(), message };
}

const USER = sessionEntry({ role: 'user', content: 'Reply with SUB_OK', timestamp: 1000 }, 1000);
const ASSISTANT = sessionEntry(
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Working on it' },
      { type: 'thinking', thinking: 'Need to list files' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls -la', cwd: '/repo' } },
    ],
    timestamp: 2000,
  },
  2000,
);
const TOOL_RESULT = sessionEntry(
  {
    role: 'toolResult',
    toolCallId: 't1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'file.txt' }],
    isError: false,
    timestamp: 3000,
  },
  3000,
);

describe('parseOmpSubagentEntries', () => {
  it('解析 user/assistant/toolResult，忽略 custom/model_usage', () => {
    const parsed = parseOmpSubagentEntries([
      USER,
      ASSISTANT,
      TOOL_RESULT,
      { type: 'custom', id: 'c1', timestamp: new Date(4000).toISOString(), customType: 'tool_execution_start' },
      { type: 'model_usage', id: 'u1', timestamp: new Date(5000).toISOString(), model: 'x', usage: {} },
    ]);
    expect(parsed.taskPrompt).toBe('Reply with SUB_OK');
    expect(parsed.entries.map((e) => e.kind)).toEqual(['text', 'think', 'tool_call', 'tool_result']);
    expect(parsed.entries[0]).toMatchObject({ kind: 'text', text: 'Working on it', seq: 0, ts: 2000 });
    expect(parsed.entries[1]).toMatchObject({ kind: 'think', text: 'Need to list files', seq: 1 });
    expect(parsed.entries[2]).toMatchObject({
      kind: 'tool_call',
      toolCallId: 't1',
      toolName: 'bash',
      toolKind: 'execute',
      text: 'ls -la',
      seq: 2,
    });
    expect(parsed.entries[2]!.input).toContain('"command":"ls -la"');
    expect(parsed.entries[3]).toMatchObject({ kind: 'tool_result', toolCallId: 't1', output: 'file.txt', ok: true, seq: 3 });
    expect(parsed.nextSeq).toBe(4);
    expect(parsed.truncated).toBe(false);
  });

  it('seqBase 是累计解析条目数：增量续读的 seq 不与前一段重叠', () => {
    const first = parseOmpSubagentEntries([USER, ASSISTANT]);
    const second = parseOmpSubagentEntries([TOOL_RESULT], { seqBase: first.nextSeq });
    expect(first.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(second.entries.map((e) => e.seq)).toEqual([3]);
    expect(second.nextSeq).toBe(4);
  });

  it('超过条目上限时保留尾部并标 truncated，nextSeq 仍是累计总数', () => {
    const raw = Array.from({ length: OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES + 2 }, (_, i) =>
      sessionEntry({ role: 'assistant', content: [{ type: 'text', text: `m${i}` }], timestamp: i }, i),
    );
    const parsed = parseOmpSubagentEntries(raw);
    expect(parsed.entries).toHaveLength(OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES);
    expect(parsed.entries[0]!.text).toBe('m2');
    expect(parsed.entries.at(-1)!.text).toBe(`m${OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES + 1}`);
    expect(parsed.nextSeq).toBe(OMP_SUBAGENT_TRANSCRIPT_MAX_ENTRIES + 2);
    expect(parsed.truncated).toBe(true);
  });
});

describe('isPathWithin / 路径锚', () => {
  it('接受根内与嵌套路径，拒绝 .. 与外部绝对路径（child, root 顺序）', () => {
    expect(isPathWithin('/a/b/c.jsonl', '/a/b')).toBe(true);
    expect(isPathWithin('/a/b/c/d.jsonl', '/a/b')).toBe(true);
    expect(isPathWithin('/a/b', '/a/b')).toBe(true);
    expect(isPathWithin('/a/b/../c.jsonl', '/a/b')).toBe(false);
    expect(isPathWithin('/a/c.jsonl', '/a/b')).toBe(false);
    expect(isPathWithin('/a/bc.jsonl', '/a/b')).toBe(false);
  });

  it('Windows 形态：分隔符/大小写/尾分隔符归一，根外与前缀邻目录拒绝（Linux 宿主同样成立）', () => {
    expect(isPathWithin('C:\\Work\\sub\\x.jsonl', 'C:\\Work')).toBe(true);
    expect(isPathWithin('c:/work/Sub/x.jsonl', 'C:\\Work\\')).toBe(true);
    expect(isPathWithin('C:\\Work2\\x.jsonl', 'C:\\Work')).toBe(false);
    expect(isPathWithin('C:\\Work\\..\\Other\\x.jsonl', 'C:\\Work')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('POSIX 大小写是身份的一部分（不把 /A 与 /a 当同根）', () => {
    expect(isPathWithin('/a/b/c.jsonl', '/A/B')).toBe(false);
    expect(isPathWithin('/a/b/c.jsonl', '/a/b')).toBe(true);
  });

  it('sessionFile 不在父会话目录/artifacts 目录下 → 不返回 realpath', async () => {
    const dir = tempDir();
    const parent = join(dir, 'nested', 'parent.jsonl');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(parent, '');
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, '');
    await expect(resolveOmpSubagentTranscriptPath(outside, parent)).resolves.toBeUndefined();
    const inside = join(dir, 'nested', 'Sub.jsonl');
    writeFileSync(inside, '');
    await expect(resolveOmpSubagentTranscriptPath(inside, parent)).resolves.toBeTruthy();
    const artifacts = join(dir, 'nested', 'parent', 'Sub.jsonl');
    mkdirSync(join(dir, 'nested', 'parent'), { recursive: true });
    writeFileSync(artifacts, '');
    await expect(resolveOmpSubagentTranscriptPath(artifacts, parent)).resolves.toBeTruthy();
  });
});

describe('readOmpSubagentTranscriptFile', () => {
  it('首读返回完整条目与绝对 nextByte；增量续读只返回新增条目', async () => {
    const dir = tempDir();
    const parent = join(dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(dir, 'Sub.jsonl');
    writeFileSync(sub, [USER, ASSISTANT].map((e) => JSON.stringify(e)).join('\n') + '\n');

    const first = await readOmpSubagentTranscriptFile(sub, { parentSessionFile: parent });
    expect(first.unavailable).toBeUndefined();
    expect(first.entries.map((e) => e.kind)).toEqual(['text', 'think', 'tool_call']);
    expect(first.taskPrompt).toBe('Reply with SUB_OK');
    expect(first.nextByte).toBe(Buffer.byteLength(readFileSync(sub)));
    expect(first.nextSeq).toBe(3);

    appendFileSync(sub, JSON.stringify(TOOL_RESULT) + '\n');
    const second = await readOmpSubagentTranscriptFile(sub, {
      parentSessionFile: parent,
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
    });
    expect(second.entries.map((e) => e.kind)).toEqual(['tool_result']);
    expect(second.entries[0]!.seq).toBe(3);
    expect(second.nextByte).toBeGreaterThan(first.nextByte!);
  });

  it('fromByte 超过文件大小 → reset:true 并从头重读', async () => {
    const dir = tempDir();
    const parent = join(dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(dir, 'Sub.jsonl');
    writeFileSync(sub, JSON.stringify(ASSISTANT) + '\n');
    const read = await readOmpSubagentTranscriptFile(sub, { parentSessionFile: parent, fromByte: 999_999 });
    expect(read.reset).toBe(true);
    expect(read.entries.map((e) => e.kind)).toEqual(['text', 'think', 'tool_call']);
  });

  it('文件不在锚内 → unavailable，绝不读外部 .jsonl', async () => {
    const dir = tempDir();
    const parent = join(dir, 'nested', 'parent.jsonl');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(parent, '');
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify(ASSISTANT) + '\n');
    const read = await readOmpSubagentTranscriptFile(outside, { parentSessionFile: parent });
    expect(read.unavailable).toBe(true);
    expect(read.entries).toEqual([]);
  });
});

/**
 * 回归：增量轮询的「零推进 / 半行」不得误报 tooLarge。
 * 运行中的子代理在模型思考间隙文件不增长，或引擎正在写半行；此时 readStart>0
 * 但没有丢弃任何内容。旧实现用 `readStart > 0` 判 tooLarge，会让大窗持续挂着
 * 假的「仅展示尾部」提示（impl-review M1）。
 */
describe('readOmpSubagentTranscriptFile 增量零推进不误报 tooLarge', () => {
  it('idle（fromByte===size）与半行追加 → tooLarge 缺省；真正窗口截尾 → true', async () => {
    const dir = tempDir();
    const parent = join(dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(dir, 'Sub.jsonl');
    writeFileSync(sub, JSON.stringify(ASSISTANT) + '\n');
    const first = await readOmpSubagentTranscriptFile(sub, { parentSessionFile: parent });
    expect(first.tooLarge).toBeUndefined();

    const idle = await readOmpSubagentTranscriptFile(sub, {
      parentSessionFile: parent,
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
    });
    expect(idle.entries).toEqual([]);
    expect(idle.tooLarge).toBeUndefined();

    appendFileSync(sub, '{"type":"message"');
    const partial = await readOmpSubagentTranscriptFile(sub, {
      parentSessionFile: parent,
      fromByte: first.nextByte,
      seqBase: first.nextSeq,
    });
    expect(partial.entries).toEqual([]);
    expect(partial.tooLarge).toBeUndefined();

    // 真正截尾：文件超过 4MB，首读只取尾部窗口。
    const line = JSON.stringify(ASSISTANT) + '\n';
    const bigFile = join(dir, 'Big.jsonl');
    writeFileSync(bigFile, line.repeat(Math.ceil((OMP_SUBAGENT_TRANSCRIPT_MAX_BYTES + 1024) / line.length)));
    const tail = await readOmpSubagentTranscriptFile(bigFile, { parentSessionFile: parent });
    expect(tail.tooLarge).toBe(true);
  });
});
