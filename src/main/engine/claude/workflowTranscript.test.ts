/**
 * Workflow 子代理转录解析回归锚点（契约 203 / 225）。
 *
 * 判据（本用例钉住的契约）：
 *  ① `tool_use` ↔ `tool_result` 按 toolCallId 配对（ShellCard/ToolLine 分派依赖）；
 *  ② attachment 行跳过（与对话过程无关，混进来会污染转录）；
 *  ③ 半行 / 坏 JSON 静默跳过（转录文件是**流式追加**的，末尾常有不完整行）；
 *  ④ 首条 user 文本 → taskPrompt（不产条目）；
 *  ⑤ text / thinking / tool_use / tool_result 四类块各自映射到 IR 的 kind。
 *
 * 「能红」自检：把 `parseWorkflowAgentTranscript` 里的 `toolCallId: str(block.id)` 改成
 * `undefined`，用例 ① 必红（实测已确认）。
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseWorkflowAgentTranscript, readWorkflowAgentTranscript } from './workflowTranscript';

const LINE = (o: unknown): string => JSON.stringify(o);

describe('workflowTranscript 解析', () => {
  it('配对 tool_use↔tool_result、跳过 attachment/坏行、抽 taskPrompt、映射四类块', () => {
    const text = [
      LINE({ type: 'user', message: { role: 'user', content: '派发任务书原文' }, timestamp: '2026-01-01T00:00:00.000Z' }),
      LINE({ type: 'attachment', attachment: { x: 1 } }),
      '{ "type": "assistant", "message": { "role": ' + '"assistant", "content": [{"type":"thinking","thinking":"思考A"}] }', // 半行（故意坏）
      LINE({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '思考A' },
            { type: 'text', text: '正文B' },
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      }),
      LINE({
        type: 'user',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'out-1', is_error: false }] },
      }),
    ].join('\n');

    const { taskPrompt, entries } = parseWorkflowAgentTranscript(text);
    expect(taskPrompt).toBe('派发任务书原文');
    // attachment 与坏行都不产条目
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toEqual(['think', 'text', 'tool_call', 'tool_result']);
    const call = entries.find((e) => e.kind === 'tool_call')!;
    const result = entries.find((e) => e.kind === 'tool_result')!;
    expect(call.text).toBe('Bash');
    expect(call.toolKind).toBe('execute');
    expect(call.toolCallId).toBe('tu-1');
    // ① 配对：tool_result 的 toolCallId 与 tool_call 相同
    expect(result.toolCallId).toBe('tu-1');
    expect(result.output).toBe('out-1');
    expect(result.ok).toBe(true);
    // seq 单调递增
    expect(entries.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });

  it('tool_result 数组形态 content 抽正文 + is_error:true → ok:false', () => {
    const text = LINE({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-9', is_error: true, content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] },
        ],
      },
    });
    const { entries } = parseWorkflowAgentTranscript(text);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.output).toBe('AB');
    expect(entries[0]!.ok).toBe(false);
    expect(entries[0]!.toolCallId).toBe('tu-9');
  });

  it('首条 user 文本不依赖顶层 type（引擎改版去掉 type 时任务书不丢）', () => {
    const text = LINE({ message: { role: 'user', content: '任务书' } });
    const { taskPrompt, entries } = parseWorkflowAgentTranscript(text);
    expect(taskPrompt).toBe('任务书');
    expect(entries).toHaveLength(0);
  });
});

describe('readWorkflowAgentTranscript 降级分支', () => {
  it('文件不存在 → missing（不抛）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-tr-'));
    try {
      const r = await readWorkflowAgentTranscript(dir, 'nope');
      expect(r).toEqual({ entries: [], missing: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('agentId 非法（含分隔符/点号）→ unavailable（路径白名单拦截）', async () => {
    const r = await readWorkflowAgentTranscript('C:/whatever', '../etc/passwd');
    expect(r).toEqual({ entries: [], unavailable: true });
    const r2 = await readWorkflowAgentTranscript('C:/whatever', 'a.b');
    expect(r2).toEqual({ entries: [], unavailable: true });
  });

  it('正常文件 → 解析出条目', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-tr-'));
    try {
      await writeFile(
        join(dir, 'agent-ok.jsonl'),
        LINE({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }),
        'utf8',
      );
      const r = await readWorkflowAgentTranscript(dir, 'ok');
      expect(r.entries).toHaveLength(1);
      expect(r.entries[0]!.text).toBe('hi');
      expect(r.missing).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
