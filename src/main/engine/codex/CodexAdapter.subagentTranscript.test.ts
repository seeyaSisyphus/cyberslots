/**
 * CodexAdapter 子代理过程流（transcript）回归单测：
 *  ① 转录事件随行携带真实进度行 —— 空 line 会把卡内实时进度行冲成空白（渲染层
 *     progress 是浅合并覆盖语义，而转录事件频率远高于进度行 300ms 节流）；
 *  ② 正文续写走尾沿节流（防每 delta 重发全文的 O(n²) IPC/落盘放大）且**正文不截断**；
 *  ③ 结构事件（命令项开条目 / 结果回填）与子线程 turn/completed 收卡前兑现尾沿。
 * 不经真实子进程：直调私有 onNotification 驱动通知流。
 */
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

/** 旧刀口字面量：旧的正文条目上限 8KB（常量已于 2026-09-23 删除）。跨过它做反向锚点。 */
const LEGACY_TEXT_MAX = 8 * 1024;

async function makeAdapter(): Promise<{ session: FakeCodexSession; events: EngineEvent[] }> {
  const session = createFakeCodexSession({ threadId: 'thread-parent' });
  await session.start();
  return { session, events: session.events };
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
const textDelta = (session: FakeCodexSession, text: string) =>
  session.pushNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: text });

describe('CodexAdapter 子代理转录：进度行随行 / 尾沿节流 / 终态 flush', () => {
  it('转录事件携带真实进度行（绝不把卡内实时进度行冲成空白）', async () => {
    const { session, events } = await makeAdapter();
    await textDelta(session, '审计结论：无重大问题');
    const emits = transcriptEmits(events);
    expect(emits.length).toBeGreaterThan(0);
    expect(emits.every((e) => e.content?.progress?.line === '审计结论：无重大问题')).toBe(true);
    await session.dispose();
  });

  it('正文续写尾沿节流 + 正文不截断（防 O(n²) 下发；12KB 正文逐字全量）', async () => {
    const { session, events } = await makeAdapter();
    for (let i = 0; i < 30; i += 1) await textDelta(session, 'x'.repeat(400));
    expect(transcriptEmits(events).length).toBeLessThan(8);
    await vi.waitFor(() => expect(mergedTranscript(events).length).toBe(30 * 400));
    const merged = mergedTranscript(events);
    expect(merged.length).toBeGreaterThan(LEGACY_TEXT_MAX);
    expect(merged).not.toContain('…');
    expect(merged).toBe('x'.repeat(30 * 400));
    expect(transcriptEmits(events).at(-1)?.content?.progress?.transcript?.[0]?.text).toBe(merged);
    await session.dispose();
  });

  it('子线程 turn/completed 收卡前兑现尾沿：终态不丢最后一段正文', async () => {
    const { session, events } = await makeAdapter();
    await textDelta(session, 'A'.repeat(200)); // 结构路径立发
    await textDelta(session, 'B'); // 领先沿立发（距上次兑现超窗）
    await textDelta(session, 'TAILMARK'); // 落在节流窗口内 —— 只能靠 flush 兑现
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    expect(mergedTranscript(events)).toContain('TAILMARK');
    expect(cardUpserts(events).some((e) => e.status === 'completed')).toBe(true);
    await session.dispose();
  });

  it('命令项开条目（结构事件）前兑现正文尾沿', async () => {
    const { session, events } = await makeAdapter();
    await textDelta(session, 'A'.repeat(200));
    await textDelta(session, 'B');
    await textDelta(session, 'TAILMARK');
    expect(mergedTranscript(events)).not.toContain('TAILMARK');
    await session.pushNotification('item/started', { threadId: 'sub-1', turnId: 't1', item: { type: 'commandExecution', id: 'cmd-1', command: 'ls src' } });
    expect(mergedTranscript(events)).toContain('TAILMARK');
    expect(transcriptEmits(events).some((e) => e.content?.progress?.transcript?.[0]?.kind === 'tool_call')).toBe(true);
    await session.dispose();
  });
});

describe('CodexAdapter 子代理结果正文口径（不计大小全文保留）', () => {
  /** 正文 delta + 子线程 turn/completed 收卡 → 取终态帧的 content.text。 */
  const closeWith = async (session: FakeCodexSession, events: EngineEvent[], body: string): Promise<string> => {
    await textDelta(session, body);
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    return cardUpserts(events).find((e) => e.status === 'completed')?.content?.text ?? '';
  };

  it('>200KB 结果全文随行（头 / 中 / 尾哨兵都在，长度逐字对账，无截断标记）', async () => {
    const { session, events } = await makeAdapter();
    const body = `HEAD哨兵${'x'.repeat(40 * 1024)}MID哨兵${'y'.repeat(160 * 1024)}TAIL哨兵`;
    const text = await closeWith(session, events, body);
    expect(text).toBe(body);
    expect(text.length).toBe(body.length);
    expect(text).toContain('HEAD哨兵');
    expect(text).toContain('MID哨兵');
    expect(text).toContain('TAIL哨兵');
    expect(text).not.toContain('结果已截断');
    expect(text).not.toContain('…');
    await session.dispose();
  });

  it('跨过全部历史上限（2000 / 32KB）仍不出现任何截断标记（反向断言）', async () => {
    for (const cap of [2000, 32 * 1024]) {
      const { session, events } = await makeAdapter();
      const body = `HEAD哨兵${'x'.repeat(cap)}TAIL哨兵`;
      const text = await closeWith(session, events, body);
      expect(text).toBe(body);
      expect(text.startsWith('HEAD哨兵')).toBe(true);
      expect(text).not.toContain('已截断');
      await session.dispose();
    }
  });

  it('未超上限的结果正文原样（防误伤）', async () => {
    const { session, events } = await makeAdapter();
    const text = await closeWith(session, events, '审计结论：无重大问题');
    expect(text).toBe('审计结论：无重大问题');
    expect(text).not.toContain('结果已截断');
    await session.dispose();
  });
});
