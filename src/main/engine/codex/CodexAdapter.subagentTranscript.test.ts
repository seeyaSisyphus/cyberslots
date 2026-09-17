/**
 * CodexAdapter 子代理过程流（transcript）回归单测：
 *  ① 转录事件随行携带真实进度行 —— 空 line 会把卡内实时进度行冲成空白（渲染层
 *     progress 是浅合并覆盖语义，而转录事件频率远高于进度行 300ms 节流）；
 *  ② 正文续写走尾沿节流（防每 delta 重发全文的 O(n²) IPC/落盘放大）且条目长度有上限；
 *  ③ 结构事件（命令项开条目 / 结果回填）与子线程 turn/completed 收卡前兑现尾沿。
 * 不经真实子进程：直调私有 onNotification 驱动通知流。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { SUBAGENT_TRANSCRIPT_TEXT_MAX } from '@shared/subagentTranscript';
import { CodexAdapter } from './CodexAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：父线程 id 与通知入口。 */
type AdapterInternals = {
  threadId: string;
  turnId: number;
  onNotification(method: string, params: Json): void;
};

function makeAdapter(): { adapter: CodexAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new CodexAdapter({ cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.threadId = 'thread-parent';
  internals.turnId = 1;
  return { adapter, as: internals, events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const CARD = 'subagent:sub-1';
const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === CARD);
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

/** 子代理线程正文 delta 通知。 */
const textDelta = (as: AdapterInternals, text: string) =>
  as.onNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: text });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('CodexAdapter 子代理转录：进度行随行 / 尾沿节流 / 终态 flush', () => {
  it('转录事件携带真实进度行（绝不把卡内实时进度行冲成空白）', async () => {
    const { adapter, as, events } = makeAdapter();
    textDelta(as, '审计结论：无重大问题');
    const emits = transcriptEmits(events);
    expect(emits.length).toBeGreaterThan(0);
    expect(emits.every((e) => e.content?.progress?.line === '审计结论：无重大问题')).toBe(true);
    await adapter.dispose();
  });

  it('正文续写尾沿节流 + 条目长度上限（防 O(n²) 下发与无界落盘）', async () => {
    const { adapter, as, events } = makeAdapter();
    for (let i = 0; i < 30; i += 1) textDelta(as, 'x'.repeat(400));
    expect(transcriptEmits(events).length).toBeLessThan(8);
    await sleep(400);
    const merged = mergedTranscript(events);
    expect(merged.length).toBeLessThanOrEqual(SUBAGENT_TRANSCRIPT_TEXT_MAX + 1);
    expect(merged).toContain('…');
    expect(transcriptEmits(events).at(-1)?.content?.progress?.transcript?.[0]?.text).toBe(merged);
    await adapter.dispose();
  });

  it('子线程 turn/completed 收卡前兑现尾沿：终态不丢最后一段正文', async () => {
    const { adapter, as, events } = makeAdapter();
    textDelta(as, 'A'.repeat(200)); // 结构路径立发
    textDelta(as, 'B'); // 领先沿立发（距上次兑现超窗）
    textDelta(as, 'TAILMARK'); // 落在节流窗口内 —— 只能靠 flush 兑现
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    as.onNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    expect(mergedTranscript(events)).toContain('TAILMARK');
    expect(cardUpserts(events).some((e) => e.status === 'completed')).toBe(true);
    await adapter.dispose();
  });

  it('命令项开条目（结构事件）前兑现正文尾沿', async () => {
    const { adapter, as, events } = makeAdapter();
    textDelta(as, 'A'.repeat(200));
    textDelta(as, 'B');
    textDelta(as, 'TAILMARK');
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    as.onNotification('item/started', { threadId: 'sub-1', turnId: 't1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls src' } });
    expect(mergedTranscript(events)).toContain('TAILMARK');
    expect(transcriptEmits(events).some((e) => e.content?.progress?.transcript?.[0]?.kind === 'tool_call')).toBe(true);
    await adapter.dispose();
  });
});
