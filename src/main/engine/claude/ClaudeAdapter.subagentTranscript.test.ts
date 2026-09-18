/**
 * ClaudeAdapter 子代理过程流（transcript）回归单测：
 *  ① 转录事件随行携带真实进度行 —— 空 line 会把卡内实时进度行冲成空白（渲染层
 *     progress 是浅合并覆盖语义，而转录事件频率远高于进度行 300ms 节流）；
 *  ② 流式 delta 与完整 assistant 块双通道并存时正文不翻倍（防展开区双显）；
 *  ③ 未见 delta 时完整块仍是唯一来源（2.1.x --forward-subagent-text 回归锚点）；
 *  ④ 正文续写走尾沿节流（防每 delta 重发全文的 O(n²) IPC/落盘放大）且条目长度有上限；
 *  ⑤ 收卡前兑现尾沿（终态不丢最后一段正文）。
 * 不落真实子进程：直调私有 handleLine 驱动事件流。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { SUBAGENT_TRANSCRIPT_TEXT_MAX, TASK_PROMPT_MAX } from '@shared/subagentTranscript';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：行解析入口。 */
type AdapterInternals = { handleLine(line: string): void };

function makeAdapter(): { adapter: ClaudeAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const line = (ev: Json) => JSON.stringify(ev);
const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === 'task-1');
/** 带转录增量的 upsert。 */
const transcriptEmits = (events: EngineEvent[]): Upsert[] =>
  cardUpserts(events).filter((e) => (e.content?.progress?.transcript?.length ?? 0) > 0);
/** 按 seq 合并正文条目（与渲染层 chatStore.mergeSubagentTranscript 同口径）。 */
const mergedTranscript = (events: EngineEvent[]): string => {
  const at = new Map<number, { kind: string; text: string }>();
  for (const e of transcriptEmits(events)) {
    for (const entry of e.content?.progress?.transcript ?? []) at.set(entry.seq, { kind: entry.kind, text: entry.text ?? '' });
  }
  return [...at.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.kind === 'text' || v.kind === 'think')
    .map(([, v]) => v.text)
    .join('');
};

/** 主线程 Task tool_use 开卡（后续 parent_tool_use_id 转发事件的聚卡锚点）。 */
const openCard = (as: AdapterInternals) =>
  as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));

/** 子代理流式正文 delta（stream_event 转发通道）。 */
const textDelta = (as: AdapterInternals, text: string) =>
  as.handleLine(line({ type: 'stream_event', parent_tool_use_id: 'task-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }));

/** 子代理完整 assistant 正文块（--forward-subagent-text 转发通道）。 */
const completeText = (as: AdapterInternals, text: string) =>
  as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text }] } }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ClaudeAdapter 子代理转录：进度行随行 / 防双显 / 尾沿节流', () => {
  it('转录事件携带真实进度行（绝不把卡内实时进度行冲成空白）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, '正在读取 SessionManager.ts');
    const emits = transcriptEmits(events);
    expect(emits.length).toBeGreaterThan(0);
    expect(emits.every((e) => e.content?.progress?.line === '正在读取 SessionManager.ts')).toBe(true);
    await adapter.dispose();
  });

  it('delta 与完整块双通道并存：展开区正文不翻倍', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, 'HELLO ');
    textDelta(as, 'WORLD');
    // 双通道并存的 CLI 版本：同一份正文再以完整 assistant 块转发一次。
    completeText(as, 'HELLO WORLD');
    await sleep(400); // 尾沿节流窗口兑现
    expect(mergedTranscript(events)).toBe('HELLO WORLD');
    await adapter.dispose();
  });

  it('未见 delta 时完整块仍是唯一来源（--forward-subagent-text 回归锚点）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    completeText(as, '只有完整块');
    await sleep(400);
    expect(mergedTranscript(events)).toBe('只有完整块');
    await adapter.dispose();
  });

  it('正文续写尾沿节流 + 条目长度上限（防 O(n²) 下发与无界落盘）', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    for (let i = 0; i < 30; i += 1) textDelta(as, 'x'.repeat(400));
    // 逐 delta 直发 = 30 条；节流后只剩首帧 + 窗口尾沿。
    expect(transcriptEmits(events).length).toBeLessThan(8);
    await sleep(400);
    const merged = mergedTranscript(events);
    expect(merged.length).toBeLessThanOrEqual(SUBAGENT_TRANSCRIPT_TEXT_MAX + 1);
    expect(merged).toContain('…');
    // 尾沿发的是卡内最新全文（绝非调度时抓的旧快照）。
    expect(transcriptEmits(events).at(-1)?.content?.progress?.transcript?.[0]?.text).toBe(merged);
    await adapter.dispose();
  });

  it('Task/Agent 派发入参 prompt → 卡内容任务书字段（description 之外的完整任务书）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(
      line({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '  审计 SessionManager 的重试链  ', subagent_type: 'Explore' } },
          ],
        },
      }),
    );
    const up = cardUpserts(events).find((e) => e.toolKind === 'task');
    expect(up?.content?.taskPrompt).toBe('审计 SessionManager 的重试链');
    expect(up?.content?.taskPromptTruncated).toBe(false);
    // 类别徽标数据源 = input.subagent_type（派发帧即落，不等收卡）。
    expect(up?.content?.subagent?.agentType).toBe('Explore');
    await adapter.dispose();
  });

  it('空 / 非字符串 prompt 不产任务书字段；超长按 TASK_PROMPT_MAX 截断并显式置标', async () => {
    const { adapter, as, events } = makeAdapter();
    // 空 prompt：任务书字段缺省（卡片展开区宁可缺字段也不要空一块）。
    as.handleLine(
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Agent', input: { description: '审计', prompt: '   ' } }] } }),
    );
    expect(cardUpserts(events).find((e) => e.toolKind === 'task')?.content).toBeUndefined();

    const long = 'x'.repeat(TASK_PROMPT_MAX) + 'TAIL';
    as.handleLine(
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-2', name: 'Task', input: { description: '长任务', prompt: long } }] } }),
    );
    const capped = events
      .filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === 'task-2')
      .find((e) => e.toolKind === 'task');
    expect(capped?.content?.taskPromptTruncated).toBe(true);
    expect(capped?.content?.taskPrompt?.length).toBe(TASK_PROMPT_MAX + 1);
    expect(capped?.content?.taskPrompt?.endsWith('TAIL')).toBe(true);
    await adapter.dispose();
  });

  it('收卡前兑现尾沿：终态不丢最后一段正文', async () => {
    const { adapter, as, events } = makeAdapter();
    openCard(as);
    textDelta(as, 'A'.repeat(200)); // 结构路径立发
    textDelta(as, 'B'); // 领先沿立发（距上次兑现超窗）
    textDelta(as, 'TAILMARK'); // 落在节流窗口内 —— 只能靠 flush 兑现
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    // Task 的 tool_result：终态延迟兑现，但尾沿必须立即随 flush 出。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'DONE' }] } }));
    expect(mergedTranscript(events)).toContain('TAILMARK');
    await sleep(560); // SUBAGENT_CLOSE_DELAY_MS
    expect(cardUpserts(events).some((e) => e.status === 'completed')).toBe(true);
    await adapter.dispose();
  });
});
