import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { sliceRecentTurns } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';
import { MessageStore } from './messageStore';
import { readRecentTurnsFromSnapshotFile, scanTailMessagesFromSnapshotText } from './messageTailReader';

const tempDirs: string[] = [];
const stores: MessageStore[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-tail-reader-'));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dir: string, reconcile?: ConstructorParameters<typeof MessageStore>[1]): MessageStore {
  const store = new MessageStore(() => dir, reconcile);
  stores.push(store);
  return store;
}

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((s) => s.flushAll()));
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function u(id: string, turnId: number, text: string): UnifiedMessage {
  return { kind: 'user', id, turnId, text, createdAt: turnId * 100 };
}

function a(id: string, turnId: number, text: string): UnifiedMessage {
  return { kind: 'text', id, turnId, text, streaming: false, createdAt: turnId * 100 + 1 };
}

function te(id: string, turnId: number): UnifiedMessage {
  return { kind: 'turn_end', id, turnId, stopReason: 'end_turn', createdAt: turnId * 100 + 2 };
}

function buildConversation(turnCount: number, fillerSizePerTurn = 0): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  const filler = fillerSizePerTurn > 0 ? '中'.repeat(fillerSizePerTurn) : '';
  for (let t = 1; t <= turnCount; t += 1) {
    out.push(u(`u-${t}`, t, `提问第 ${t} 轮 ${filler}`));
    out.push(a(`a-${t}`, t, `回答第 ${t} 轮：含特殊符号 } { \\" \\\\ 结束 ${filler}`));
    out.push(te(`te-${t}`, t));
  }
  return out;
}

describe('messageTailReader & MessageStore.getRecentTurnsForDesktopAsync', () => {
  it('小快照直接完整读取并返回精确 omittedTurns 与 complete 标记', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'small.json');
    const all = buildConversation(5, 8);
    writeFileSync(file, JSON.stringify(all), 'utf8');

    const res = await readRecentTurnsFromSnapshotFile(file, 2);
    expect(res).not.toBeNull();
    const expected = sliceRecentTurns(all, 2);
    expect(res!.messages).toEqual(expected.messages);
    expect(res!.omittedTurns).toBe(3);
    expect(res!.hasEarlier).toBe(true);
    expect(res!.complete).toBe(false);

    const full = await readRecentTurnsFromSnapshotFile(file, 8);
    expect(full!.messages).toEqual(all);
    expect(full!.omittedTurns).toBe(0);
    expect(full!.hasEarlier).toBe(false);
    expect(full!.complete).toBe(true);
  });

  it('大快照仅局部读取文件尾部窗口：正确处理中文 UTF-8 截断边界与转义引号/花括号，结果与 sliceRecentTurns 完全一致', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'large.json');
    // 构造约 ~1.2 MiB 的含多字节中文与转义字符快照，强制命中尾部局部窗口（而非全量读取）
    const all = buildConversation(20, 8000);
    // 最后两轮体量很小，确保能在首档 64 KiB 尾部窗口内命中
    all.push(u('u-21', 21, '最后前问：带 { "nested": "\\"} \\\\" } 文本'));
    all.push(a('a-21', 21, '最后前答：中文边界测试 🚀✨'));
    all.push(te('te-21', 21));
    all.push(u('u-22', 22, '最后一问'));
    all.push(a('a-22', 22, '最后一答'));
    all.push(te('te-22', 22));
    writeFileSync(file, JSON.stringify(all), 'utf8');

    // 用小梯度窗口逼迫首档落在多字节中文字符串正中间
    const res = await readRecentTurnsFromSnapshotFile(file, 2, undefined, {
      directReadBytes: 16 * 1024,
      readWindows: [32 * 1024, 128 * 1024, 512 * 1024],
    });
    expect(res).not.toBeNull();
    const expected = sliceRecentTurns(all, 2);
    expect(res!.messages).toEqual(expected.messages);
    expect(res!.omittedTurns).toBeNull();
    expect(res!.hasEarlier).toBe(true);
    expect(res!.complete).toBe(false);
  });

  it('渐进扩窗：首档窗口不足两轮时自动扩窗至更大窗口，超最大窗口时返回 null 交由上层回退', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'expand.json');
    const all = buildConversation(6, 4000); // 每轮 ~48 KiB UTF-8
    writeFileSync(file, JSON.stringify(all), 'utf8');

    // 32 KiB 装不下 2 轮，扩到 160 KiB 后命中
    const expanded = await readRecentTurnsFromSnapshotFile(file, 2, undefined, {
      directReadBytes: 16 * 1024,
      readWindows: [32 * 1024, 160 * 1024],
    });
    expect(expanded).not.toBeNull();
    expect(expanded!.messages).toEqual(sliceRecentTurns(all, 2).messages);
    expect(expanded!.hasEarlier).toBe(true);

    // 若最大窗口也装不下 2 轮，干净返回 null 触发 stateAsync 回退
    const tooSmall = await readRecentTurnsFromSnapshotFile(file, 2, undefined, {
      directReadBytes: 1024,
      readWindows: [4 * 1024, 8 * 1024],
    });
    expect(tooSmall).toBeNull();
  });

  it('scanTailMessagesFromSnapshotText 兼容连续重复 turn_end 与未闭合流尾回合', () => {
    const msgs: UnifiedMessage[] = [
      u('u-1', 1, 'old'),
      a('a-1', 1, 'old-reply'),
      te('te-1a', 1),
      te('te-1b', 1),
      u('u-2', 2, 'mid'),
      a('a-2', 2, 'mid-reply'),
      te('te-2', 2),
      u('u-3', 3, 'streaming-turn'),
      a('a-3', 3, 'partial-reply'),
    ];
    const outcome = scanTailMessagesFromSnapshotText(JSON.stringify(msgs), 2);
    expect(outcome.status).toBe('satisfied');
    expect(outcome.messages).toEqual(sliceRecentTurns(msgs, 2).messages);
  });

  it('MessageStore.getRecentTurnsForDesktopAsync：冷大快照读取不污染 states 常驻池，不驱逐活跃会话', async () => {
    const dir = makeTempDir();
    const store = makeStore(dir);

    // 1. 先让一个活跃会话驻留在内存
    store.replaceAll('hot-active', [u('hu-1', 1, '热会话'), a('ha-1', 1, '仍在工作'), te('hte-1', 1)]);
    await store.whenIdle('hot-active');

    // 2. 在磁盘写入一个未加载的冷会话快照
    const coldAll = buildConversation(10, 200);
    writeFileSync(join(dir, 'cold-done.json'), JSON.stringify(coldAll), 'utf8');

    expect(store.peekLoaded('cold-done')).toBeUndefined();

    const tail = await store.getRecentTurnsForDesktopAsync('cold-done', 2);
    expect(tail.messages).toEqual(sliceRecentTurns(coldAll, 2).messages);
    expect(tail.hasEarlier).toBe(true);
    // 关键不变量：冷尾段读取绝不把 cold-done 灌进常驻 states，也不影响 hot-active
    expect(store.peekLoaded('cold-done')).toBeUndefined();
    expect(store.peekLoaded('hot-active')).toHaveLength(3);
  });

  it('MessageStore.getRecentTurnsForDesktopAsync：常驻会话零读盘、带未压缩 journal 的冷会话回退重放、终态大转录正常剥离', async () => {
    const dir = makeTempDir();
    const store = makeStore(dir);

    // 场景 A：常驻会话（含内存新追加但尚未全量快照的消息 + 终态大转录）
    const bigTranscript = Array.from({ length: 120 }, (_, i) => ({
      kind: 'text' as const,
      seq: i + 1,
      ts: 400 + i,
      text: `step-${i}-${'x'.repeat(200)}`,
    }));
    const residentMsgs: UnifiedMessage[] = [
      ...buildConversation(3, 4),
      u('u-4', 4, '运行子代理'),
      {
        kind: 'tool_call',
        id: 'tc-big',
        turnId: 4,
        toolCallId: 'call-big',
        title: 'Task',
        toolKind: 'other',
        toolName: 'task',
        status: 'completed',
        createdAt: 401,
        content: {
          progress: {
            transcript: bigTranscript,
          },
        },
      },
      te('te-4', 4),
    ];
    store.replaceAll('res-1', residentMsgs);

    const resTail = await store.getRecentTurnsForDesktopAsync('res-1', 2);
    expect(resTail.omittedTurns).toBe(2);
    expect(resTail.hasEarlier).toBe(true);
    expect(resTail.complete).toBe(false);
    const tc = resTail.messages.find((m) => m.id === 'tc-big');
    expect(tc?.kind).toBe('tool_call');
    if (tc?.kind === 'tool_call') {
      expect(tc.content?.progress?.transcript).toBeUndefined();
      expect(tc.content?.progress?.transcriptRef).toBeTruthy();
    }

    // 场景 B：磁盘上有非空 journal 的冷会话必须走重放，不丢最新追加
    const baseMsgs = buildConversation(3, 4);
    writeFileSync(join(dir, 'with-journal.json'), JSON.stringify(baseMsgs), 'utf8');
    const appendedUser = u('u-j4', 4, '来自 journal 的最新问题');
    const appendedAns = a('a-j4', 4, '来自 journal 的最新回答');
    const appendedEnd = te('te-j4', 4);
    writeFileSync(
      join(dir, 'with-journal.journal.jsonl'),
      [
        JSON.stringify({ op: 'put', id: appendedUser.id, afterId: 'te-3', msg: appendedUser }),
        JSON.stringify({ op: 'put', id: appendedAns.id, afterId: appendedUser.id, msg: appendedAns }),
        JSON.stringify({ op: 'put', id: appendedEnd.id, afterId: appendedAns.id, msg: appendedEnd }),
      ].join('\n') + '\n',
      'utf8',
    );
    const journalTail = await store.getRecentTurnsForDesktopAsync('with-journal', 2);
    expect(journalTail.messages.map((m) => m.id)).toContain('a-j4');
    expect(journalTail.omittedTurns).toBe(2);
    await store.whenIdle('res-1');
  });

  it('边界输入：0 < maxTurns < 1、负数、NaN 与 BOM/空数组/非数组/坏 JSON、以及 reconcile 剥除整轮回退', async () => {
    const dir = makeTempDir();
    const all = buildConversation(5, 200);
    const smallFile = join(dir, 'bounds.json');
    writeFileSync(smallFile, JSON.stringify(all), 'utf8');

    // 0.5 / 0 / -2 / NaN / Infinity 均规范化为默认 2 轮，绝不误传 0 给 sliceRecentTurns 导致返全量
    for (const bad of [0.5, 0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await readRecentTurnsFromSnapshotFile(smallFile, bad);
      expect(res).not.toBeNull();
      expect(res!.messages).toEqual(sliceRecentTurns(all, 2).messages);
      expect(res!.omittedTurns).toBe(3);
    }

    // BOM + 空数组 / 空白
    const bomEmpty = join(dir, 'bom-empty.json');
    writeFileSync(bomEmpty, '\uFEFF  [ \n ] ', 'utf8');
    const bomRes = await readRecentTurnsFromSnapshotFile(bomEmpty, 2);
    expect(bomRes).toEqual({ messages: [], omittedTurns: 0, hasEarlier: false, complete: true });

    // 坏 JSON / 非数组 JSON → 干净返回 null 触发回退
    const badJson = join(dir, 'corrupt.json');
    writeFileSync(badJson, '{"not":"an-array"}', 'utf8');
    expect(await readRecentTurnsFromSnapshotFile(badJson, 2)).toBeNull();
    writeFileSync(badJson, '[{"kind":"text",', 'utf8');
    expect(await readRecentTurnsFromSnapshotFile(badJson, 2)).toBeNull();

    // 大文件尾部扫描后若 reconcile 剥掉了整轮系统注记使有效轮数不足 keepTurns，返回 null 交由 stateAsync 回退
    const withSyntheticTurn: UnifiedMessage[] = [
      ...buildConversation(4, 2000),
      { kind: 'system', id: 'drop-me', turnId: 5, text: 'legacy-synthetic', createdAt: 999 },
      te('te-5', 5),
    ];
    const syntheticFile = join(dir, 'reconcile-drop.json');
    writeFileSync(syntheticFile, JSON.stringify(withSyntheticTurn), 'utf8');
    const dropReconcile = (msgs: UnifiedMessage[]): UnifiedMessage[] =>
      msgs.filter((m) => m.id !== 'drop-me');
    const partialRes = await readRecentTurnsFromSnapshotFile(syntheticFile, 2, dropReconcile, {
      directReadBytes: 8 * 1024,
      readWindows: [32 * 1024],
    });
    expect(partialRes).toBeNull();

    // 大文件尾部扫描后若 reconcile 对部分切片触发了 claude 累计修复（usageRepaired 由无变有），回退 stateAsync 全量差分
    const unrepairedTurns: UnifiedMessage[] = [
      ...buildConversation(3, 2000),
      u('u-c1', 4, '问题4'),
      a('a-c1', 4, '答4'),
      {
        kind: 'turn_end',
        id: 'te-c1',
        turnId: 4,
        engine: 'claude',
        stopReason: 'end_turn',
        createdAt: 400,
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
      u('u-c2', 5, '问题5'),
      a('a-c2', 5, '答5'),
      {
        kind: 'turn_end',
        id: 'te-c2',
        turnId: 5,
        engine: 'claude',
        stopReason: 'end_turn',
        createdAt: 500,
        usage: { inputTokens: 1500, outputTokens: 300 },
      },
    ];
    const unrepairedFile = join(dir, 'reconcile-usage.json');
    writeFileSync(unrepairedFile, JSON.stringify(unrepairedTurns), 'utf8');
    const markRepairedReconcile = (msgs: UnifiedMessage[]): UnifiedMessage[] =>
      msgs.map((m) => (m.kind === 'turn_end' && !m.usageRepaired ? { ...m, usageRepaired: true as const } : m));
    const repairedPartialRes = await readRecentTurnsFromSnapshotFile(
      unrepairedFile,
      2,
      markRepairedReconcile,
      { directReadBytes: 8 * 1024, readWindows: [32 * 1024] },
    );
    expect(repairedPartialRes).toBeNull();

    // MessageStore 同样对 0.5 规范化为 2，且对并发变更+淘汰（pendingEvict）等待落盘后读到新尾段
    const store = makeStore(dir);
    store.replaceAll('race-evict', buildConversation(4, 4));
    await store.whenIdle('race-evict');
    // 变更后立即 evict 进入 pendingEvict，再并发调 getRecentTurnsForDesktopAsync
    const updated = [...buildConversation(4, 4), u('u-new', 5, '最新问题'), a('a-new', 5, '最新并发淘汰答案'), te('te-new', 5)];
    store.replaceAll('race-evict', updated);
    void store.evict('race-evict');
    const racedTail = await store.getRecentTurnsForDesktopAsync('race-evict', 0.5);
    expect(racedTail.messages.map((m) => m.id)).toContain('a-new');
    expect(racedTail.omittedTurns).toBe(3);

    // 并发 delete() 期间及完成后，getRecentTurnsForDesktopAsync 不得复活已删会话消息
    store.replaceAll('race-del', buildConversation(4, 4));
    await store.whenIdle('race-del');
    const delPromise = store.delete('race-del');
    const tailDuringDel = await store.getRecentTurnsForDesktopAsync('race-del', 2);
    await delPromise;
    expect(tailDuringDel).toEqual({ messages: [], omittedTurns: 0, hasEarlier: false, complete: true });
    expect(await store.getRecentTurnsForDesktopAsync('race-del', 2)).toEqual({
      messages: [],
      omittedTurns: 0,
      hasEarlier: false,
      complete: true,
    });

    // 并发删除无关会话时，走 journal / stateAsync 回退的健康会话不得误返空尾段
    const healthyBase = buildConversation(3, 4);
    writeFileSync(join(dir, 'healthy-fb.json'), JSON.stringify(healthyBase), 'utf8');
    const jMsg = a('a-healthy-j', 4, '健康会话 journal 增量回答');
    writeFileSync(
      join(dir, 'healthy-fb.journal.jsonl'),
      JSON.stringify({ op: 'put', id: jMsg.id, afterId: 'te-3', msg: jMsg }) + '\n',
      'utf8',
    );
    store.replaceAll('unrelated-1', buildConversation(2, 2));
    store.replaceAll('unrelated-2', buildConversation(2, 2));
    await store.whenIdle('unrelated-1');
    await store.whenIdle('unrelated-2');
    const [healthyTail] = await Promise.all([
      store.getRecentTurnsForDesktopAsync('healthy-fb', 2),
      store.delete('unrelated-1'),
      store.delete('unrelated-2'),
    ]);
    expect(healthyTail.messages.map((m) => m.id)).toContain('a-healthy-j');
    expect(healthyTail.omittedTurns).toBe(2);

    // 实况卡持续向上续加载超过旧 16 轮上限时，可按请求轮数完整向回读取并准确返回剩余轮数
    const longHistory = buildConversation(30, 4);
    const longFile = join(dir, 'long-30.json');
    writeFileSync(longFile, JSON.stringify(longHistory), 'utf8');
    const twentyFive = await readRecentTurnsFromSnapshotFile(longFile, 25);
    expect(twentyFive).not.toBeNull();
    expect(twentyFive!.messages).toEqual(sliceRecentTurns(longHistory, 25).messages);
    expect(twentyFive!.omittedTurns).toBe(5);
    expect(twentyFive!.hasEarlier).toBe(true);
    expect(twentyFive!.complete).toBe(false);
  });
});
