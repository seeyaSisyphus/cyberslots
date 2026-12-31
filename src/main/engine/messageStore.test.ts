/**
 * messageStore 单测 —— 主进程权威消息库的正确性锚点。
 *
 * 覆盖：fold→journal→重放恒等、快照/截断顺序、崩溃残行容忍、快照损坏留证、
 * 淘汰先快照、删除清理三文件、阈值压缩、digest 稳定、reconcile 加载期生效。
 * 环境：纯 node（dir 注入 tmp 目录，不依赖 electron）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { MessageStore } from './messageStore';
import { latestMtimeFromStats, readSnapshotMessagesStreamingAsync } from './messageStoreRecovery';
import * as transcriptSidecar from './transcriptSidecar';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const dirs: string[] = [];
/** 本用例集建过的 store：收尾前必须先等它们的写链落地。
 *  原因：常驻预算淘汰会触发**异步快照写链**（淘汰后仍在飞），不等就删临时目录会
 *  撞 ENOTEMPTY（Windows 上目录里还有在写的 .tmp 文件），也会让迟到写落到下一个
 *  用例的目录里。 */
const stores: MessageStore[] = [];
function mkStore(
  reconcile?: (m: UnifiedMessage[]) => UnifiedMessage[],
  protectedFromEvict?: (sessionId: string) => boolean,
): { store: MessageStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'msgstore-'));
  dirs.push(dir);
  const store = new MessageStore(() => dir, reconcile, protectedFromEvict);
  stores.push(store);
  return { store, dir };
}
afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.flushAll().catch(() => undefined);
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const textMsg = (id: string, text: string, turnId = 1, streaming = false): UnifiedMessage =>
  ({ kind: 'text', id, turnId, text, streaming, createdAt: 1 });

const delta = (turnId: number, text: string): EngineEvent => ({ type: 'text.delta', turnId, text });
const turnEnd = (turnId: number): EngineEvent => ({ type: 'turn.ended', turnId, stopReason: 'end_turn' });

const snapFile = (dir: string, id: string) => join(dir, `${id}.json`);
const jrnlFile = (dir: string, id: string) => join(dir, `${id}.journal.jsonl`);
const undoBak = (dir: string, id: string) => join(dir, `${id}.undo-bak.json`);

async function settle(store: MessageStore): Promise<void> {
  await store.flushAll();
}

type WriteSnapshotFn = (id: string, messages: UnifiedMessage[]) => Promise<void>;
type AppendPendingFn = (id: string, st: unknown, from?: number) => Promise<void>;
type FlushJournalFn = (id: string, st: unknown) => void;

function hookWriteSnapshot(
  store: MessageStore,
  wrap: (real: WriteSnapshotFn) => WriteSnapshotFn,
): void {
  const orig = (Reflect.get(store, 'writeSnapshot') as WriteSnapshotFn).bind(store);
  Reflect.set(store, 'writeSnapshot', wrap(orig));
}

function hookAppendPending(
  store: MessageStore,
  wrap: (real: AppendPendingFn) => AppendPendingFn,
): void {
  const orig = (Reflect.get(store, 'appendPendingInline') as AppendPendingFn).bind(store);
  Reflect.set(store, 'appendPendingInline', wrap(orig));
}

function hookFlushJournal(
  store: MessageStore,
  wrap: (real: FlushJournalFn) => FlushJournalFn,
): void {
  const orig = (Reflect.get(store, 'flushJournalNow') as FlushJournalFn).bind(store);
  Reflect.set(store, 'flushJournalNow', wrap(orig));
}

const textOfMessage = (m: UnifiedMessage): string => (m.kind === 'text' ? m.text : '');
describe('messageStore', () => {
  it('fold 产出 ops 并落 journal；新实例重放后消息逐字一致', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, '你好'));
    store.fold('s1', delta(1, '，世界'));
    store.fold('s1', turnEnd(1));
    await settle(store);

    const journal = readFileSync(jrnlFile(dir, 's1'), 'utf8').trim().split('\n');
    expect(journal.length).toBeGreaterThan(0);
    // 纯文本增长走 appendText 增量（journal 里不许出现整段重发）
    expect(journal.some((l) => l.includes('"appendText"'))).toBe(true);

    const fresh = new MessageStore(() => dir);
    expect(fresh.get('s1')).toEqual(store.get('s1'));
    expect(fresh.get('s1')[0]).toMatchObject({ kind: 'text', text: '你好，世界' });
  });

  it('快照后 journal 重置；快照内容与内存一致', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, 'abc'));
    await store.snapshot('s1');
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    const snap = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(snap).toEqual(store.get('s1'));
  });

  it('快照与 journal 叠加恢复（快照后新增只走 journal）', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, '第一段'));
    await store.snapshot('s1');
    store.fold('s1', delta(1, ' + 第二段'));
    store.fold('s1', turnEnd(1));
    await settle(store);
    const fresh = new MessageStore(() => dir);
    const msgs = fresh.get('s1');
    expect(msgs[0]).toMatchObject({ text: '第一段 + 第二段' });
    expect(msgs.some((m) => m.kind === 'turn_end')).toBe(true);
  });

  it('journal 崩溃残行：重放停在坏行，留证 .corrupt-*，前缀内容不丢', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, '完整部分'));
    await settle(store);
    appendFileSync(jrnlFile(dir, 's1'), '{"op":"put","id":"broken"\n'); // 残行
    const fresh = new MessageStore(() => dir);
    const msgs = fresh.get('s1');
    expect(msgs.some((m) => m.kind === 'text' && m.text.includes('完整部分'))).toBe(true);
    expect(msgs.some((m) => m.id === 'broken')).toBe(false);
    const corrupts = (await import('node:fs')).readdirSync(dir).filter((f) => f.includes('.corrupt-'));
    expect(corrupts.length).toBe(1);
  });

  it('快照损坏：留证 + journal 里自包含的新增消息仍能捞回', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, '先有快照的内容'));
    await store.snapshot('s1');
    store.append('s1', textMsg('later', '后来的增量（自包含 put）'));
    await settle(store);
    writeFileSync(snapFile(dir, 's1'), '{ 损坏', 'utf8');
    const fresh = new MessageStore(() => dir);
    const msgs = fresh.get('s1');
    // 快照判空后宽容重放 journal：锚在快照内容上的增量随快照而去，
    // 自包含的 put 完整捞回。
    expect(msgs.map((m) => m.id)).toEqual(['later']);
    expect((await import('node:fs')).readdirSync(dir).some((f) => f.startsWith('s1.json.corrupt-'))).toBe(true);
  });

  it('readStartupFactsAsync：驻留会话直接从内存取启动事实', async () => {
    const { store } = mkStore();
    store.append('s1', textMsg('m1', '目标'));
    store.append('s1', textMsg('m2', '尚未落盘的最新内容'));
    const facts = await store.readStartupFactsAsync('s1', (m) => m.id === 'm1');
    expect(facts.message).toEqual(textMsg('m1', '目标'));
    expect(facts.hasHistory).toBe(true);
  });

  it('readStartupFactsAsync：在飞淘汰未落快照前不返回', async () => {
    const { store } = mkStore();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writeEntered = new Promise<void>((resolve) => { entered = resolve; });
    hookWriteSnapshot(store, (real) => async (id, messages) => {
      entered();
      await gate;
      return real(id, messages);
    });
    store.append('s1', textMsg('m1', '淘汰前内容'));
    const evicting = store.evict('s1');
    await writeEntered;
    let settled = false;
    const reading = store.readStartupFactsAsync('s1', (m) => m.id === 'm1').then((facts) => {
      settled = true;
      return facts;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release();
    expect((await reading).message).toEqual(textMsg('m1', '淘汰前内容'));
    await evicting;
  });

  it('readStartupFactsAsync：冷会话只逐条解析候选，非单调历史仍取真实最大回合号', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', '目标', 40));
    store.append('s1', textMsg('m2', '引号 " 与括号 } { 以及反斜杠 \\，另有 "turnId":9999999999999999', 5));
    await store.snapshot('s1');
    await store.evict('s1');
    const fresh = new MessageStore(() => dir);
    const parse = vi.spyOn(JSON, 'parse');
    const syncRead = vi.mocked(readFileSync);
    syncRead.mockClear();
    try {
      const facts = await fresh.readStartupFactsAsync('s1', (m) => m.id === 'm1');
      expect(facts).toMatchObject({ hasHistory: true, maxTurnId: 40 });
      expect(facts.message).toEqual(textMsg('m1', '目标', 40));
      expect(parse).toHaveBeenCalledTimes(2);
      for (const [raw] of parse.mock.calls) expect(raw.trimStart().startsWith('{')).toBe(true);
      expect(syncRead).not.toHaveBeenCalled();
      expect(fresh.isResident('s1')).toBe(false);
    } finally {
      parse.mockRestore();
      syncRead.mockClear();
    }
  });

  it('readStartupFactsAsync：无命中时在字节与候选预算内放弃候选解析', async () => {
    const { store, dir } = mkStore();
    for (let i = 0; i < 300; i++) store.append('s1', textMsg(`m${i}`, 'x'));
    store.append('huge', textMsg('huge', 'x'.repeat(5 * 1024 * 1024)));
    await store.snapshot('s1');
    await store.snapshot('huge');
    await store.evict('s1');
    await store.evict('huge');
    const fresh = new MessageStore(() => dir);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect((await fresh.readStartupFactsAsync('s1', () => false)).message).toBeUndefined();
      expect(parse).toHaveBeenCalledTimes(256);
      parse.mockClear();
      expect((await fresh.readStartupFactsAsync('huge', () => false)).message).toBeUndefined();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('readStartupFactsAsync：journal-only 历史仍识别存在性、最大回合号与候选', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', turnEnd(42));
    await settle(store);
    const fresh = new MessageStore(() => dir);
    const facts = await fresh.readStartupFactsAsync('s1', (m) => m.kind === 'turn_end');
    expect(facts).toMatchObject({ hasHistory: true, maxTurnId: 42 });
    expect(facts.message).toMatchObject({ kind: 'turn_end', turnId: 42 });
  });

  it('readStartupFactsAsync：journal 的新候选覆盖快照旧候选', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', turnEnd(40));
    await store.snapshot('s1');
    store.fold('s1', turnEnd(42));
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect((await fresh.readStartupFactsAsync('s1', (m) => m.kind === 'turn_end')).message).toMatchObject({ turnId: 42 });
  });

  it('readStartupFactsAsync：无关 remove 不屏蔽快照候选', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', turnEnd(40));
    await store.snapshot('s1');
    store.append('s1', textMsg('other', '无关消息'));
    expect(store.remove('s1', 'other')).toBe(true);
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect((await fresh.readStartupFactsAsync('s1', (m) => m.kind === 'turn_end')).message).toMatchObject({ turnId: 40 });
  });

  it('readStartupFactsAsync：命中候选的 remove 必须屏蔽旧快照', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', turnEnd(40));
    await store.snapshot('s1');
    const target = store.get('s1').find((m) => m.kind === 'turn_end')!;
    expect(store.remove('s1', target.id)).toBe(true);
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect((await fresh.readStartupFactsAsync('s1', (m) => m.kind === 'turn_end')).message).toBeUndefined();
  });

  it('readStartupFactsAsync：嵌套超大 turnId 不参与续号', async () => {
    const { dir } = mkStore();
    writeFileSync(snapFile(dir, 's1'), JSON.stringify([
      { kind: 'turn_end', id: 'valid', turnId: 40, stopReason: 'end_turn', createdAt: 1, detail: { turnId: 9999999999999999 } },
    ]), 'utf8');
    const fresh = new MessageStore(() => dir);
    expect((await fresh.readStartupFactsAsync('s1', () => false)).maxTurnId).toBe(40);
  });

  it('readStartupFactsAsync：快照读取失败仍保留 journal 事实并标 degraded', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', turnEnd(42));
    await settle(store);
    mkdirSync(snapFile(dir, 's1'));
    const fresh = new MessageStore(() => dir);
    const facts = await fresh.readStartupFactsAsync('s1', (m) => m.kind === 'turn_end');
    expect(facts).toMatchObject({ hasHistory: true, maxTurnId: 42, degraded: true });
    expect(facts.message).toMatchObject({ kind: 'turn_end', turnId: 42 });
  });

  it('journal 重放后淘汰先固化快照，冷尾查不丢增量', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, 'journal 增量'));
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect(fresh.get('s1')[0]).toMatchObject({ text: 'journal 增量' });
    await fresh.evict('s1');
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    expect(JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8'))[0]).toMatchObject({ text: 'journal 增量' });
  });

  it('truncateAfter：undo 截断落 journal，重放保持截断', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', '一'));
    store.append('s1', textMsg('m2', '二'));
    store.append('s1', textMsg('m3', '三'));
    expect(store.truncateAfter('s1', 'm1')).toBe(true);
    await settle(store);
    expect(store.get('s1').map((m) => m.id)).toEqual(['m1']);
    const fresh = new MessageStore(() => dir);
    expect(fresh.get('s1').map((m) => m.id)).toEqual(['m1']);
    expect(store.truncateAfter('s1', 'ghost')).toBe(false);
  });

  it('patch：按 id 原位更新（审批应答形态）', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', '原文'));
    expect(store.patch('s1', 'm1', (m) => ({ ...m, planImplemented: true }))).toBe(true);
    expect(store.patch('s1', 'ghost', (m) => m)).toBe(false);
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect(fresh.get('s1')[0]).toMatchObject({ id: 'm1', planImplemented: true });
  });

  it('replaceAll：整包替换直落快照、无 journal 积压（fork 形态）', async () => {
    const { store, dir } = mkStore();
    store.replaceAll('s1', [textMsg('a', '甲'), textMsg('b', '乙')]);
    await settle(store);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    expect(JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8'))).toHaveLength(2);
  });

  it('evict：先快照再摘内存；重读从磁盘恢复', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, '驻留内容'));
    await store.evict('s1');
    expect(store.isResident('s1')).toBe(false);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false); // 已快照
    expect(store.get('s1')[0]).toMatchObject({ text: '驻留内容' });
  });

  it('delete：快照/journal/undo-bak 三文件全清', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, 'x'));
    writeFileSync(undoBak(dir, 's1'), '[]', 'utf8');
    await settle(store);
    await store.delete('s1');
    expect(existsSync(snapFile(dir, 's1'))).toBe(false);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    expect(existsSync(undoBak(dir, 's1'))).toBe(false);
  });

  it('journal 超阈值自动压缩快照', async () => {
    const { store, dir } = mkStore();
    for (let i = 0; i < 2100; i++) store.fold('s1', { type: 'tool.upsert', turnId: 1, toolCallId: `c${i}`, status: 'completed' });
    await settle(store);
    expect(existsSync(snapFile(dir, 's1'))).toBe(true);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
  }, 60000);

  it('digestOf 对内容敏感、对重放稳定', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, 'abc'));
    store.fold('s1', turnEnd(1));
    await settle(store);
    const fresh = new MessageStore(() => dir);
    expect(fresh.digestOf('s1')).toBe(store.digestOf('s1'));
  });

  it('reconcile 钩子在加载期生效（孤儿 streaming 收敛），并标脏随下次快照落地', async () => {
    const reconcile = (msgs: UnifiedMessage[]): UnifiedMessage[] =>
      msgs.map((m) => ((m.kind === 'text' || m.kind === 'thinking') && m.streaming ? { ...m, streaming: false } : m));
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', '流式遗留', 1, true));
    await store.snapshot('s1');
    const fresh = new MessageStore(() => dir, reconcile);
    expect(fresh.get('s1')[0]).toMatchObject({ streaming: false });
    // 读路径不回写：加载本身不落盘（磁盘快照仍是 streaming:true）。
    const snap = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(snap[0]).toMatchObject({ streaming: true });
    // 但必须**标脏**：随后的淘汰/收尾快照要把整理结果落到磁盘 —— 恒不标脏会让
    // 整理每次加载重跑（对「依赖原始形态」的修复会连乘削值，见 cumulativeUsageRepair）。
    await fresh.evict('s1');
    const snap2 = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(snap2[0]).toMatchObject({ streaming: false });
  });

  it('无改动的 reconcile 不标脏（避免无谓快照）', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', '已收敛', 1, false));
    await store.snapshot('s1');
    const before = readFileSync(snapFile(dir, 's1'), 'utf8');
    const fresh = new MessageStore(() => dir, (msgs) => msgs);
    fresh.get('s1');
    await fresh.evict('s1');
    // 内容未变：快照内容与先前逐字节相同（未因标脏而重写语义）。
    expect(readFileSync(snapFile(dir, 's1'), 'utf8')).toBe(before);
  });
  // ---------------------------------------------------------- 常驻预算 / LRU
  // 背景（2026-09-29 主进程 OOM 实测）：states 无上限 + 启动 warmup 遍历全部会话
  // ⇒ 514 个快照全量常驻 ≈ 2GB 堆，74 分钟崩于 CALL_AND_RETRY_LAST。

  it('常驻预算：超过会话数上限即按 LRU 淘汰最旧（当前访问者不被自己淘汰）', async () => {
    const { store } = mkStore();
    const MAX = 16; // MessageStore.MAX_RESIDENT_SESSIONS
    for (let i = 0; i < MAX + 10; i++) {
      store.append(`s${i}`, textMsg(`m${i}`, 'x'));
      // 制造 LRU 差异：每次触碰 s0，使 s1..s5 成为最旧
      store.revOf('s0');
      await new Promise((r) => setTimeout(r, 1));
    }
    await settle(store);
    // 每次 enforce 只淘汰 1 个、且在飞淘汰上限 2（防瞬时峰值）→ 需按 sweep 节奏
    // 多轮收敛（每轮之间等写链落地，模拟 30s tick）。
    for (let round = 0; round < MAX + 10; round++) {
      store.enforceResidentCap();
      await settle(store);
    }
    // 最近访问的 s0 必须仍在（排除当前会话的语义），且总量收敛到上限
    const resident = [...Array(MAX + 10).keys()].filter((i) => store.isResident(`s${i}`));
    expect(store.isResident('s0')).toBe(true);
    expect(resident.length).toBeLessThanOrEqual(MAX);
    // 被淘汰者必须已把快照落盘（不变量 1：未驻留 ⇒ 磁盘完整）
    for (let i = 0; i < MAX + 10; i++) {
      if (store.isResident(`s${i}`)) continue;
      expect(store.get(`s${i}`)).toEqual([textMsg(`m${i}`, 'x')]);
    }
  });

  it('忙碌保护：被保护的会话即使超预算也不淘汰', async () => {
    const protectedIds = new Set<string>();
    // 全程保护：预算闸必须允许超限，一个都不能淘汰
    const { store } = mkStore(undefined, (id) => protectedIds.has(id));
    for (let i = 0; i < 30; i++) {
      protectedIds.add(`s${i}`);
      store.append(`s${i}`, textMsg(`m${i}`, 'x'));
    }
    await settle(store);
    for (let i = 0; i < 30; i++) expect(store.isResident(`s${i}`)).toBe(true);
    // 解除保护后收口回上限（保护只挡淘汰，不挡超限后的收敛；
    // 每次 enforce 只淘汰 1 个 → 多轮 sweep 收敛）
    protectedIds.clear();
    for (let round = 0; round < 40; round++) {
      store.enforceResidentCap();
      await settle(store);
    }
    const resident = [...Array(30).keys()].filter((i) => store.isResident(`s${i}`));
    expect(resident.length).toBeLessThanOrEqual(16);
    // 不变量 1：被淘汰者磁盘必须完整
    for (let i = 0; i < 30; i++) {
      if (store.isResident(`s${i}`)) continue;
      expect(store.get(`s${i}`)).toEqual([textMsg(`m${i}`, 'x')]);
    }
  });

  it('淘汰后立即重访：复活原对象（不产生第二份 state，写链不并发覆盖）', async () => {
    const { store, dir } = mkStore();
    for (let i = 0; i < 40; i++) store.append(`s${i}`, textMsg(`m${i}`, 'v1'));
    // 触发淘汰，紧接着立刻读回一个冷会话并继续写
    store.revOf('s0');
    const revived = store.get('s39');
    store.append('s39', textMsg('m39b', 'v2'));
    await settle(store);
    const reread = new MessageStore(() => dir).get('s39');
    expect(reread.map((m) => (m.kind === 'text' ? m.text : ''))).toEqual(['v1', 'v2']);
    expect(revived.length).toBeGreaterThan(0);
  });

  it('rev 单调：淘汰再重载不得回退（否则 r<rev> 内容戳倒退会误命中旧缓存）', async () => {
    const { store } = mkStore();
    store.append('s1', textMsg('m1', 'a'));
    const r1 = store.revOf('s1');
    store.append('s1', textMsg('m2', 'b'));
    const r2 = store.revOf('s1');
    expect(r2).toBeGreaterThan(r1);
    // 淘汰 → 重载
    await store.evict('s1');
    const reloaded = store.revOf('s1');
    expect(reloaded).toBeGreaterThanOrEqual(r2);
  });

  it('stamp：驻留态为 r<rev>，冷态为磁盘 m<mtime>:<size>，两种形态可区分', async () => {
    const { store } = mkStore();
    store.append('s1', textMsg('m1', 'a'));
    await settle(store);
    expect(store.stamp('s1')).toMatch(/^r\d+$/);
    await store.evict('s1');
    expect(store.stamp('s1')).toMatch(/^m\d+:\d+:i\d+$/);
    // 不存在的会话 → '0'（按空处理），不抛
    expect(store.stamp('nope')).toBe('0');
  });

  it('evictIfIdle：保护会话跳过、非保护会话淘汰', async () => {
    const protectedIds = new Set<string>(['s1']);
    const { store } = mkStore(undefined, (id) => protectedIds.has(id));
    store.append('s1', textMsg('m1', 'a'));
    store.append('s2', textMsg('m2', 'b'));
    store.evictIfIdle('s1');
    store.evictIfIdle('s2');
    await settle(store);
    expect(store.isResident('s1')).toBe(true);
    expect(store.isResident('s2')).toBe(false);
  });

  it('epoch 清账：快照写盘窗口内新增的 ops 不得被清成「已落盘」', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', 'a'));
    await settle(store);
    // 触发快照的同时（微任务窗口内）再追加一条：dirty 必须如实保留
    const snap = store.snapshot('s1');
    store.append('s1', textMsg('m2', 'b'));
    await snap;
    await settle(store);
    // 新实例重放磁盘必须看到第二条（否则就是「.json 旧 + journal 被删」）
    const reread = new MessageStore(() => dir).get('s1');
    expect(reread.map((m) => (m.kind === 'text' ? m.text : ''))).toEqual(['a', 'b']);
  });

  it('流式期不得「每事件一次全量快照」：计数须被扣除，事件停止后 journal 收敛', async () => {
    // 回归锚点（2026-09-29）：snapshot() 的 epoch 早退分支一度把
    // `journalOps/journalBytes` 归零一起关了进去。流式期 rev 恒变 → 早退恒命中
    // → 计数永不归零 → `queueJournal` 的阈值判据（2000 ops / 1MB）永久超限
    // → 每个引擎事件都排一次全量 stringify + 原子写（实测主进程 198% CPU /
    // 59.9 MB/s 写入）。
    //
    // **形态要求（缺一即假绿）**：
    //  ① 阈值必须由**大量小 op 累积**越过，而不是单个大 op —— 若单 op 自身
    //     就 ≥1MB，则每轮 append 都会重新越阈，那是阈值语义而非本回归；
    //  ② 越阈后必须**持续投喂**，且让快照的写窗口与后续事件交错（生产形态：
    //     3–5MB 会话单次快照约 74ms，其间持续有事件到达）。
    // 断言**写盘次数**而非仅终态：终态在两种实现下都可能通过（同步突发时最后
    // 一遍快照的 epoch 恰好匹配 → 照常清账），只有计数能区分两种实现。
    const { store, dir } = mkStore();
    let writeCalls = 0;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      writeCalls++;
      return real(id, msgs);
    });
    // ① 同步突发：1500 条 × 1KB ≈ 1.5MB 累积，途中越过 1MB 阈值（触发首个快照），
    //    且突发继续推进 rev → 该快照执行时 epoch 必不匹配。
    const kilo = 'y'.repeat(1024);
    for (let i = 0; i < 1500; i++) store.append('s1', textMsg(`base${i}`, kilo));
    // ② 持续流：小 delta 在「慢快照的写窗口」内到达。修复后计数被扣除 → 这些
    //    delta（合计仅约 200KB）不足以重新越阈 → 几乎不再触发快照；
    //    未修复时计数永久超限 → 几乎每个 delta 都触发一次全量快照。
    for (let i = 0; i < 200; i++) {
      store.append('s1', textMsg(`d${i}`, 'z'.repeat(500)));
      await new Promise((r) => setTimeout(r, 0));
    }
    await store.snapshot('s1');
    await settle(store);
    // 阈值节流生效：远少于「每 delta 一次」（200+）
    expect(writeCalls).toBeLessThan(20);
    // 事件停止 → 链排空 → journal 必须被清空（回合边界语义）
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    // 磁盘快照必须完整（不变量 1 的对偶：清账前快照已含全部消息）
    const reread = new MessageStore(() => dir).get('s1');
    expect(reread).toHaveLength(1700);
  }, 60000);

  it('快照 pass 的 I/O 窗口内到达的 op 不得既进快照又进新 journal（防 appendText 双倍拼接）', async () => {
    // 审核阻断项 B1 的回归锚点（2026-09-29）。真实窗口在**快照 pass 开头那次
    // `appendPendingInline` 的 I/O 期间**（不是 writeSnapshot 期间）：
    //   ① pass 开头冲刷 journal（await 真 I/O）；
    //   ② 该窗口内到达 op O → O 进 st.messages（→ 进本遍快照）、也进 journalOps，
    //      且 O 留在 pendingOps（尚未落 journal）；
    //   ③ 随后 epoch 捕获 → 快照含 O；writeSnapshot 窗口内再来 O2 → rev !== epoch；
    //   ④ 错误实现把 pendingOps=[O,O2] 整体写进**新** journal → O 同时在快照与
    //      journal 里 → 崩溃重放时 `appendText` 非幂等（`text + op.text`）双倍。
    // 修法：以「快照捕获点的 pendingOps 水位」为准，只补写水位之后的 ops。
    const { store, dir } = mkStore();
    // 用文本增量（appendText 路径）而非 put —— 只有它非幂等。
    store.fold('s1', { type: 'text.delta', turnId: 1, text: 'AAA' });
    const textOf = (msgs: UnifiedMessage[]): string =>
      msgs.map((m) => (m.kind === 'text' ? m.text : '')).join('');
    // 注入点：pass 开头那次 appendPendingInline 的**真 I/O 完成之后**（此时
    // pendingOps 已被清空、epoch 尚未读）—— 这才是 B1 的真实窗口。
    let afterFlush: (() => void) | undefined;
    let inWrite: (() => void) | undefined;
    hookAppendPending(store, (real) => async (id, st, from) => {
      await real(id, st, from);
      afterFlush?.();
      afterFlush = undefined;
    });
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      inWrite?.();
      inWrite = undefined;
      return real(id, msgs);
    });
    // ① 先让 pendingOps 非空（pass 开头才会真做一次 I/O）；
    // ② 冲刷完成后注入 CCC（进 pendingOps、不进 journal、但会进快照）；
    // ③ writeSnapshot 期间注入 DDD（使 rev 变化 → 走 rev!==epoch 分支）。
    store.fold('s1', { type: 'text.delta', turnId: 1, text: 'BBB' });
    afterFlush = () => store.fold('s1', { type: 'text.delta', turnId: 1, text: 'CCC' });
    inWrite = () => store.fold('s1', { type: 'text.delta', turnId: 1, text: 'DDD' });
    await store.snapshot('s1');
    await settle(store);
    // 重放磁盘：必须恰好 'AAABBBCCCDDD'（不丢、不双倍）
    const reread = new MessageStore(() => dir).get('s1');
    expect(textOf(reread)).toBe('AAABBBCCCDDD');
  }, 30000);

  it('读路径不得淘汰脏会话（否则 digests↔淘汰自激回路：读一次写一次全量）', async () => {
    // 回归锚点（2026-09-30）。真实回路（实测）：
    //   手机端 `session.digests`（0.23/s）→ `messageStore.get()` → `state()`
    //   → 载入后调预算闸 → 581 会话 > 上限 → 淘汰一个**脏**大会话（全量
    //   JSON.stringify + 原子写，单会话 74ms / 3–5MB）→ 该会话内容戳由
    //   `r<rev>` 翻转为磁盘 `m<mtime>:<size>` → digests 缓存失效 → 再读 → 再淘汰。
    //   实测读 RPC 0.23/s ↔ 快照重写 0.65/s、主进程写 26.5 MB/s、CPU 140%。
    //
    // **形态要求（缺一即假绿）**：
    //  ① 受害者必须是**脏**会话 —— 干净会话的淘汰是零 IO 同步释放，两种实现
    //     都不写盘，无法区分。故先 append 制造 dirty 且**不 settle**（ops 留在
    //     pendingOps）。此时 `pickVictim(cleanOnly)` 找不到干净受害者，buggy 版
    //     会落到脏分支（写盘），修复版直接返回。
    //  ② 断言必须**等写链落地**（`settle`）—— `evict` 的 writeSnapshot 是
    //     排队执行的异步任务，同步断言两边都是 0（本用例初版就栽在这里）。
    const { store, dir } = mkStore();
    let writeCalls = 0;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      writeCalls++;
      return real(id, msgs);
    });
    // ① 造 MAX+8 个**脏**会话（append 后不 settle → pendingOps 未落盘、dirty=true）
    const MAX = 16;
    for (let i = 0; i < MAX + 8; i++) {
      store.append(`s${i}`, textMsg(`m${i}`, 'x'.repeat(4096)));
    }
    // ② 连续读（模拟 digests 一次请求里批量取摘要）：每次都触发载入 + 预算闸
    for (let round = 0; round < 24; round++) {
      for (let i = 0; i < MAX + 8; i++) store.get(`s${i}`);
    }
    // ③ 必须等写链落地才能断言（writeSnapshot 是排队执行的）
    await settle(store);
    // 读路径不得产生全量写（脏会话留给 30s sweep / 写路径）
    expect(writeCalls).toBe(0);
    // 读仍然必须返回正确内容（不是靠"不读"来通过）
    expect(store.get('s0')).toEqual([textMsg('m0', 'x'.repeat(4096))]);
  }, 30000);

  it('awaitFresh：在飞快照期间的显式 snapshot() 仍须保证「返回 ⇒ 该变更已落盘」', async () => {
    // 审核主要项 M1 的回归锚点（2026-09-29）。在飞闸让 `snapshot()` 在已有快照
    // 排队/执行时直接 return —— 这对阈值路径是对的（冗余合并），但**显式调用方**
    // 有可观测契约：`SessionManager.markPlanImplemented` 注释明写
    // 「await 返回 ⇒ .json 快照文件已含该标记」。闸中直接返回会让该契约静默失效：
    // 标记只在内存里，崩溃即丢；且调用方会立刻广播「已落盘」。
    // 修法：`opts.awaitFresh` —— 先等链排空（含在飞 pass），若期间产生未落盘
    // 变更（dirty）则再排一遍。
    const { store, dir } = mkStore();
    // 制造一个「正在飞」的快照：慢写窗口
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let gated = false;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      if (!gated) {
        gated = true;
        await gate; // 卡住第一遍快照，制造「在飞」状态
      }
      return real(id, msgs);
    });
    store.append('s1', textMsg('m1', 'a'));
    const first = store.snapshot('s1'); // 进入写窗口后被卡住
    await new Promise((r) => setTimeout(r, 10));
    // 写窗口内新增一条（这就是 markPlanImplemented 的形态：patch 后立即 snapshot）
    store.append('s1', textMsg('m2', 'b'));
    const second = store.snapshot('s1', { awaitFresh: true });
    release?.();
    await Promise.all([first, second]);
    await settle(store);
    // 契约：second 返回时 .json 必须已含 m2
    const onDisk = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(onDisk.map((m) => (m.kind === 'text' ? m.text : ''))).toEqual(['a', 'b']);
  }, 30000);

  it('被相位闸拦下的 flushTimer 必须补臂：空闲会话的 pendingOps 不得无限期不落盘', async () => {
    // 审核主要项 M2 的回归锚点（2026-09-29）。`flushJournalNow` 的相位闸在有快照
    // 在飞时**先清掉 flushTimer 再 return** —— 若此后没有新 op 到达，就没有任何
    // 东西再触发它，pendingOps 只能等下次 turn.ended/淘汰才落盘（旧行为是恒
    // ≤250ms 的窗口）。修法：快照 pass 的 finally 解锁后补一次 flushJournalNow。
    //
    // **形态要求（缺一即假绿）**：断言必须在**不调用 flushAll/settle** 的前提下
    // 成立 —— `flushAll` 会把 pendingOps 一并冲刷，从而掩盖"没补臂"这一缺陷
    // （本用例初版就栽在这里）。这里直接数 `flushJournalNow` 的调用次数：
    // 补臂是它的**唯一**触发源（此后无新 op、无阈值、无回合边界）。
    const { store, dir } = mkStore();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let gated = false;
    let failNext = false;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      if (!gated) {
        gated = true;
        await gate;
      }
      if (failNext) throw new Error('simulated write failure');
      return real(id, msgs);
    });
    // 数 flushJournalNow 的调用（补臂的唯一可观测痕迹）
    let flushCalls = 0;
    hookFlushJournal(store, (real) => (id, st) => {
      flushCalls++;
      return real(id, st);
    });
    // 先让一个快照进入慢写窗口
    store.append('s1', textMsg('m1', 'a'));
    const snap = store.snapshot('s1');
    await new Promise((r) => setTimeout(r, 10));
    // 写窗口内到达新 op → queueJournal 设 flushTimer；等它到期（250ms）时
    // 快照仍在飞 → 被相位闸拦下（timer 被清且不重排）
    store.append('s1', textMsg('m2', 'b'));
    await new Promise((r) => setTimeout(r, 300));
    const afterTimerBlocked = flushCalls;
    // 让 writeSnapshot **抛错**（真实故障形态：磁盘满 / 权限 / 占用）。
    // 这是 pendingOps 会真正滞留的唯一路径：成功路径下 rev===epoch 必然意味着
    // 无新 op（任何 op 都 +rev → 走 rev!==epoch 分支并已内联补写），
    // 异常路径则直接跳 finally，`rev!==epoch` 分支的内联补写**不会执行**。
    failNext = true;
    release?.();
    await snap;
    // `whenIdle` 返回的是**原始写链**（本次刻意注入失败 → 它是 rejected），
    // 必须吞掉：我们要断言的是「补臂是否发生」，不是写盘成功与否。
    await store.whenIdle('s1').catch(() => undefined);
    // 补臂必须发生（否则 pendingOps 悬在内存里，空闲会话落盘窗口无界）
    expect(flushCalls).toBeGreaterThan(afterTimerBlocked);
    // 且 m2 必须真的落到磁盘（journal 或快照）
    const j = jrnlFile(dir, 's1');
    const journalHasM2 = existsSync(j) && readFileSync(j, 'utf8').includes('"m2"');
    const diskHasM2 = (() => {
      try {
        return readFileSync(snapFile(dir, 's1'), 'utf8').includes('"m2"');
      } catch {
        return false;
      }
    })();
    expect(journalHasM2 || diskHasM2).toBe(true);
  }, 30000);


  it('补臂（finally）不得把「已进快照的 ops」重复写进新 journal（appendText 双倍）', async () => {
    // 回归锚点（2026-09-30，由 M2 修复过程实测发现）。M2 的补臂若**无条件**整体
    // 冲刷 `pendingOps`，在成功路径（`rev === epoch`）下会把「内联冲刷之后、
    // epoch 捕获之前」到达的 ops 重复写进新 journal —— 它们**已在本次快照里**，
    // 重放时 `appendText` 非幂等（`text + op.text`）即双倍拼接。
    // 实测：注入点在 `appendPendingInline` 返回之后时，'AAACCC' 重放成 'AAACCCCCC'。
    // 修法：以 `snapshotWatermark` 为界，只补水位之后的 ops。
    const { store, dir } = mkStore();
    // 注入点：pass 开头那次 appendPendingInline 返回之后、epoch 捕获之前
    let injected = false;
    hookAppendPending(store, (real) => async (id, st, from) => {
      await real(id, st, from);
      if (!injected) {
        injected = true;
        store.fold('s1', { type: 'text.delta', turnId: 1, text: 'CCC' });  // appendText（非幂等）
      }
    });
    store.fold('s1', { type: 'text.delta', turnId: 1, text: 'AAA' });
    await store.snapshot('s1');
    await store.whenIdle('s1');
    const reread = new MessageStore(() => dir).get('s1');
    const text = reread.map((m) => (m.kind === 'text' ? m.text : '')).join('');
    expect(text).toBe('AAACCC');
  }, 30000);
  // 审核阻断项 B2 的回归锚点（2026-09-30，第三方审核实测复现）。成功路径
  // （rev === epoch）下 `pendingOps` 里残留「已进快照」的 ops，而 journal 已重置、
  // dirty=false → 下一个冲刷点（250ms flushTimer / turn.ended 的 flush()）把它们
  // 当新变更写进 journal → 重放 `appendText` 双倍（实测 'AAACCC' → 'AAACCCCCC'）。
  // 形态要求：注入点在 `appendPendingInline` 返回之后，且**必须等 timer 到期**
  //（不调 flushAll，否则掩盖问题）。
  it('成功路径残留的「已进快照」ops 不得在 250ms 后被写进 journal（appendText 双倍）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-'));
    const store = new MessageStore(() => dir);
    try {
      let inj = false;
      hookAppendPending(store, (real) => async (id, st, from) => {
        await real(id, st, from);
        if (!inj) { inj = true; store.fold('s1', { type: 'text.delta', turnId: 1, text: 'CCC' }); }
      });
      store.fold('s1', { type: 'text.delta', turnId: 1, text: 'AAA' });
      await store.snapshot('s1');
      await new Promise((r) => setTimeout(r, 400));
      await store.flushAll();
      const t = new MessageStore(() => dir).get('s1').map(textOfMessage).join('');
      expect(t).toBe('AAACCC');
    } finally { await store.flushAll().catch(() => undefined); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);  // 审核阻断项 B1 的回归锚点（2026-09-30）。淘汰在飞期间 `state()` 复活原对象，
  // 而淘汰任务尾部无条件 `st.messages = []` → 复活后的内容被抹掉，下一次快照
  // 把整段历史写成空（实测 get() 返回 []）。修法：以「是否仍在 states」为判据。
  it('淘汰在飞期间被读回复活：内存不得被清空', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v1-'));
    const store = new MessageStore(() => dir);
    try {
      let rel: (() => void) | undefined;
      const gate = new Promise<void>((r) => { rel = r; });
      let g = false;
      hookWriteSnapshot(store, (real) => async (id, m) => {
        if (!g) { g = true; await gate; }
        return real(id, m);
      });
      store.append('s1', textMsg('m1', 'AAA'));
      store.append('s1', textMsg('m2', 'BBB'));
      const ev = store.evict('s1');
      await new Promise((r) => setTimeout(r, 10));
      store.get('s1');
      rel?.();
      await ev;
      const a = store.get('s1').map(textOfMessage);
      expect(a).toEqual(['AAA', 'BBB']);
    } finally { await store.flushAll().catch(() => undefined); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);  // 审核阻断项 B3 的回归锚点（2026-09-30）。干净会话上已有排队未执行的快照 pass
  // 时 `evict` 同步置空 `messages` → pass 执行时把空数组写进快照（journal 已被
  // 重置 → 无恢复来源；实测磁盘 []）。修法：推迟到该 pass 落地后释放。
  it('干净会话上有排队快照 pass 时 evict：磁盘快照不得被清空', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-'));
    const store = new MessageStore(() => dir);
    try {
      store.append('s1', textMsg('m1', 'AAA'));
      await store.snapshot('s1');
      await store.whenIdle('s1').catch(() => undefined);
      void store.snapshot('s1');
      void store.evict('s1');
      await new Promise((r) => setTimeout(r, 250));
      await store.whenIdle('s1').catch(() => undefined);
      const d = (JSON.parse(readFileSync(join(dir, 's1.json'), 'utf8')) as UnifiedMessage[]).map(textOfMessage);
      expect(d).toEqual(['AAA']);
    } finally { await store.flushAll().catch(() => undefined); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);

  it('预算收敛：单次 sweep 必须把常驻清到预算内（不得每 tick 只淘汰 1 个）', async () => {
    // 审核主要项 M1 / 次要项 m2 的回归锚点（2026-09-30）。此前 `enforceResidentCap`
    // 与读路径闸都**每次只淘汰 1 个**：一次读放大载入 N 个会话后，常驻可长时间停在
    // 数百 MB～GB（实测 200 个 3MB 会话 → 916MB，5 个 tick 只降到 893MB，收敛需
    // 约 100 分钟）。干净淘汰零 IO，必须循环至预算内。
    // 断言**单次调用**即收敛，而不是「多轮之后才收敛」。
    const { store } = mkStore();
    const MAX = 16; // MessageStore.MAX_RESIDENT_SESSIONS
    const N = MAX + 40;
    for (let i = 0; i < N; i++) {
      store.append(`s${i}`, textMsg(`m${i}`, 'x'.repeat(2048)));
      await store.whenIdle(`s${i}`).catch(() => undefined); // 落盘 → 变干净
    }
    const before = [...Array(N).keys()].filter((i) => store.isResident(`s${i}`)).length;
    await store.enforceResidentCapFully();
    await store.flushAll().catch(() => undefined);
    const after = [...Array(N).keys()].filter((i) => store.isResident(`s${i}`)).length;
    expect(before).toBeGreaterThan(MAX);
    // 单次调用即收敛到上限内（±在飞快照豁免，留 2 个余量）
    expect(after).toBeLessThanOrEqual(MAX + 2);
  }, 60000);

  it('500KB 子代理工具卡持续 progress 刷新走 patchTool 增量落 journal，不触发全量快照风暴', async () => {
    const { store, dir } = mkStore();
    let writeCalls = 0;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      writeCalls++;
      return real(id, msgs);
    });
    // 初始写入一张 ~500KB 的子代理卡并落基准快照
    store.fold('s1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'sub-big',
      toolName: 'task',
      toolKind: 'task',
      title: 'Big Subagent',
      status: 'in_progress',
      content: {
        taskPrompt: 'P'.repeat(20_000),
        subagent: { agentType: 'explore', stats: { totalTokens: 100, totalDurationMs: 1000, totalToolUseCount: 1 } },
        progress: {
          line: 'init',
          transcript: Array.from({ length: 50 }, (_, i) => ({
            seq: i + 1,
            kind: 'text' as const,
            text: `seed-${i}-${'x'.repeat(10_000)}`,
            ts: 1000 + i,
          })),
        },
      },
    });
    await store.snapshot('s1');
    const baselineWrites = writeCalls;

    // 连续 10 次 progress 更新（旧实现 10 × 500KB = 5MB，触发多次全量快照；新实现仅 ~5KB）
    for (let i = 1; i <= 10; i++) {
      store.fold('s1', {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-big',
        status: 'in_progress',
        content: {
          subagent: { stats: { totalTokens: 100 + i * 10, totalDurationMs: 1000 + i * 500, totalToolUseCount: 1 + i } },
          progress: {
            line: `step-${i}`,
            tail: [`tail-${i}`],
            transcript: [{ seq: 50 + i, kind: 'text', text: `delta-${i}`, ts: 2000 + i }],
          },
        },
      });
    }
    // 重复相同帧应零 op 跳过
    const revBeforeNoop = store.revOf('s1');
    store.fold('s1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'sub-big',
      status: 'in_progress',
      content: {
        subagent: { stats: { totalTokens: 200, totalDurationMs: 6000, totalToolUseCount: 11 } },
        progress: {
          line: 'step-10',
          tail: ['tail-10'],
          transcript: [{ seq: 60, kind: 'text', text: 'delta-10', ts: 2010 }],
        },
      },
    });
    expect(store.revOf('s1')).toBe(revBeforeNoop);

    await settle(store);
    expect(writeCalls).toBe(baselineWrites);
    const journalRaw = readFileSync(jrnlFile(dir, 's1'), 'utf8');
    expect(journalRaw).toContain('"patchTool"');
    expect(journalRaw.length).toBeLessThan(10_000);

    // 崩溃重放必须逐字还原
    const fresh = new MessageStore(() => dir);
    expect(fresh.get('s1')).toEqual(store.get('s1'));
  }, 30000);

  it('plan.update(sessionLevel) 跨回合重挂尾部不抛 reorder detected 且 journal 重放一致', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', {
      type: 'plan.update',
      turnId: 0,
      sessionLevel: true,
      entries: [{ content: 'A', status: 'pending' }],
    });
    store.fold('s1', delta(1, '第一轮回复'));
    store.fold('s1', turnEnd(1));
    await store.snapshot('s1');

    // 第二轮后再次 sessionLevel 回填（旧实现此处直接抛 diffMessages: reorder detected）
    expect(() =>
      store.fold('s1', {
        type: 'plan.update',
        turnId: 0,
        sessionLevel: true,
        entries: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }],
      }),
    ).not.toThrow();

    await settle(store);
    const fresh = new MessageStore(() => dir);
    const replayed = fresh.get('s1');
    expect(replayed).toEqual(store.get('s1'));
    expect(replayed[replayed.length - 1]).toMatchObject({
      kind: 'plan',
      turnId: 0,
      sessionLevel: true,
    });
  }, 30000);

  it('大历史自适应阈值与冷却：>=4MiB 快照后新增 1.5MiB journal 不触发二次全量重写，显式 snapshot 仍立即落盘', async () => {
    const { store, dir } = mkStore();
    let writeCalls = 0;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      writeCalls++;
      return real(id, msgs);
    });
    // 构造 ~8 MiB 基础快照（自适应字节阈值 = 25% ≈ 2 MiB，且 >= 4 MiB 启用 15s 自动冷却）
    const bigChunk = 'a'.repeat(1024 * 1024);
    for (let i = 0; i < 8; i++) store.append('s1', textMsg(`base-${i}`, bigChunk));
    await store.snapshot('s1', { awaitFresh: true });
    const afterBase = writeCalls;
    expect(store.snapshotStats().count).toBeGreaterThanOrEqual(1);
    expect(store.snapshotStats().totalBytes).toBeGreaterThan(8 * 1024 * 1024);

    // 再写入 1.5 MiB（> 旧固定 1 MiB 阈值，但 < 自适应 2 MiB 且在 15s 冷却窗内）→ 不触发自动全量重写
    const halfMb = 'b'.repeat(512 * 1024);
    for (let i = 0; i < 3; i++) store.append('s1', textMsg(`inc-${i}`, halfMb));
    await settle(store);
    expect(writeCalls).toBe(afterBase);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(true);

    // 显式 snapshot() 仍立即落盘并重置 journal；非 awaitFresh 干净大历史零重写，冷却内非 awaitFresh 延后而非连写
    await store.snapshot('s1', { awaitFresh: true });
    expect(writeCalls).toBe(afterBase + 1);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(false);
    expect(new MessageStore(() => dir).get('s1')).toHaveLength(11);

    // 干净 >=4MiB 会话调普通 snapshot() → 零写盘跳过
    await store.snapshot('s1');
    expect(writeCalls).toBe(afterBase + 1);

    // 冷却窗内再来一笔小变更并调普通 snapshot()（模拟大历史频繁 turn.ended）→ 冲刷 journal 但不立即重写 8MiB 快照
    store.append('s1', textMsg('inc-turn-end', 'small'));
    await store.snapshot('s1');
    expect(writeCalls).toBe(afterBase + 1);
    await settle(store);
    expect(existsSync(jrnlFile(dir, 's1'))).toBe(true);
    expect(new MessageStore(() => dir).get('s1')).toHaveLength(12);
  }, 60000);

  it('awaitFresh 与 evict 并发竞态：不得把已淘汰会话的空数组覆盖写入磁盘快照', async () => {
    const { store, dir } = mkStore();
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const enteredPromise = new Promise<void>((r) => { firstEntered = r; });
    let firstGated = false;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      if (!firstGated) {
        firstGated = true;
        firstEntered();
        await firstGate;
      }
      return real(id, msgs);
    });
    store.append('s1', textMsg('m1', 'AAA'));
    const s1 = store.snapshot('s1');
    await enteredPromise;
    store.append('s1', textMsg('m2', 'BBB'));
    const freshReq = store.snapshot('s1', { awaitFresh: true });
    const evictReq = store.evict('s1');
    releaseFirst();
    await Promise.all([s1, freshReq, evictReq]);
    const onDisk = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(onDisk.map(textOfMessage)).toEqual(['AAA', 'BBB']);
  }, 30000);

  it('resetJournal 异步窗口内到达的新 op 必须保持 dirty 并落盘（不得被误标 clean 后跳过快照淘汰）', async () => {
    const { store, dir } = mkStore();
    const origReset = (Reflect.get(store, 'resetJournal') as (id: string) => Promise<void>).bind(store);
    let injected = false;
    Reflect.set(store, 'resetJournal', async (id: string) => {
      await origReset(id);
      if (!injected) {
        injected = true;
        store.append(id, textMsg('late', 'LATE_OP'));
      }
    });
    store.append('s1', textMsg('m1', 'FIRST'));
    await store.snapshot('s1');
    await store.whenIdle('s1');
    // 随后淘汰：因为 st.dirty 必须仍为 true，evict 会先固化快照再释放内存
    await store.evict('s1');
    const onDisk = JSON.parse(readFileSync(snapFile(dir, 's1'), 'utf8')) as UnifiedMessage[];
    expect(onDisk.map(textOfMessage)).toEqual(['FIRST', 'LATE_OP']);
  }, 30000);

  it('终态大子代理转录：快照自动外置侧车大幅瘦身 .json 与常驻估算，读回零截断且波次复醒无缝续接', async () => {
    const { store, dir } = mkStore();
    const bigTx = Array.from({ length: 12 }, (_, i) => ({
      seq: i + 1,
      kind: 'think' as const,
      text: `T-${i}-` + 'z'.repeat(2500),
      ts: 100 + i,
    }));
    const card: UnifiedMessage = {
      kind: 'tool_call',
      id: 'task-1',
      turnId: 1,
      toolCallId: 'tc-1',
      title: 'researcher',
      toolKind: 'task',
      toolName: 'task',
      status: 'completed',
      content: {
        text: 'done summary',
        progress: { line: 'finished', transcript: bigTx },
      },
      createdAt: 1,
    };
    store.append('s1', card);
    const digestBefore = store.digestOf('s1');
    await store.snapshot('s1', { awaitFresh: true });

    // 主快照已被瘦身到数 KB 以内（不再内联 30KB+ 转录），但 digest 不变
    const snapText = readFileSync(snapFile(dir, 's1'), 'utf8');
    expect(snapText.length).toBeLessThan(2048);
    expect(store.digestOf('s1')).toBe(digestBefore);
    expect(store.residentStats().bytes).toBeLessThan(4096);

    // 驻留内存里该卡也已瘦身并带 transcriptRef；按需异步/同步读取均返回完整 12 条（零截断）
    const residentCard = store.get('s1')[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(residentCard.content?.progress?.transcript).toBeUndefined();
    expect(residentCard.content?.progress?.transcriptRef).toMatch(/^[0-9a-f]{32}\.json$/);
    expect(residentCard.content?.progress?.transcriptCount).toBe(12);
    expect(await store.readTranscriptAsync('s1', 'task-1')).toEqual(bigTx);
    expect(store.readTranscriptSync('s1', 'task-1')).toEqual(bigTx);

    // 波次复醒（wave 2）：fold 自动从侧车还原 wave 1 并拼接 wave 2
    const ops = store.fold('s1', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'tc-1',
      status: 'in_progress',
      content: {
        subagent: { wave: 2 },
        progress: {
          line: 'wave 2',
          transcript: [{ seq: 13, kind: 'text', text: 'wave-2-body', ts: 200 }],
        },
      },
    });
    expect(ops.length).toBeGreaterThan(0);
    const revived = store.get('s1')[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(revived.content?.progress?.transcriptRef).toBeUndefined();
    expect(revived.content?.progress?.transcript).toHaveLength(13);
    expect(revived.content?.progress?.transcript?.[0]?.text).toBe(bigTx[0]!.text);
    expect(revived.content?.progress?.transcript?.[12]?.text).toBe('wave-2-body');

    // 复制到子会话（copyTranscriptsFrom）并删除源会话：子会话侧车独立存活，源侧车目录彻底清空
    store.fold('s1', { type: 'tool.upsert', turnId: 2, toolCallId: 'tc-1', status: 'completed' });
    await store.snapshot('s1', { awaitFresh: true });
    const srcMsgs = store.get('s1');
    store.replaceAll('s2', srcMsgs, { copyTranscriptsFrom: 's1' });
    await store.whenIdle('s2');
    await store.delete('s1');
    expect(existsSync(join(dir, 's1.transcripts'))).toBe(false);
    expect(await store.readTranscriptAsync('s2', 'task-1')).toHaveLength(13);
  }, 60000);

  it('getForDesktopAsync 异步冷加载不走 readFileSync，并即时剥离旧快照未瘦身的大转录', async () => {
    const { store, dir } = mkStore();
    const bigTx = Array.from({ length: 10 }, (_, i) => ({
      seq: i + 1,
      kind: 'think' as const,
      text: `LEGACY-${i}-` + 'q'.repeat(2500),
      ts: i + 1,
    }));
    // 模拟 1.0.3 遗留磁盘快照：大转录直接内联在 <id>.json 中
    const legacy: UnifiedMessage[] = [
      {
        kind: 'tool_call',
        id: 'legacy-task',
        turnId: 1,
        toolCallId: 'tc-legacy',
        title: 'legacy subagent',
        toolKind: 'task',
        status: 'completed',
        content: { progress: { line: 'done', transcript: bigTx } },
        createdAt: 1,
      },
    ];
    writeFileSync(snapFile(dir, 'legacy'), JSON.stringify(legacy), 'utf8');

    const readSyncMock = vi.mocked(readFileSync);
    readSyncMock.mockClear();

    const desktopView = await store.getForDesktopAsync('legacy');
    // 异步冷加载不触发主线程同步 readFileSync 读快照
    const snapSyncCalls = readSyncMock.mock.calls.filter(([p]) => String(p).endsWith('legacy.json'));
    expect(snapSyncCalls).toHaveLength(0);

    // 桌面投影立刻剥离大转录（即使后台瘦身尚未完成），且按需读取仍能拿回全文
    const card = desktopView[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.progress?.transcript).toBeUndefined();
    expect(card.content?.progress?.transcriptRef).toBeTruthy();
    expect(card.content?.progress?.transcriptCount).toBe(10);
    expect(await store.readTranscriptAsync('legacy', 'legacy-task')).toEqual(bigTx);

    // 等待一次性后台瘦身落盘（100ms 延迟），磁盘旧快照自动压缩并外置侧车
    await vi.waitFor(
      async () => {
        await store.whenIdle('legacy');
        const compactedDisk = readFileSync(snapFile(dir, 'legacy'), 'utf8');
        expect(compactedDisk.length).toBeLessThan(2048);
      },
      { timeout: 5000, interval: 20 },
    );
    expect(await store.readTranscriptAsync('legacy', 'legacy-task')).toEqual(bigTx);
  }, 60000);

  it('P0-1a: 侧车异步外置窗口内并发更新同卡后继续增量写入，strict journal 重放零失配且零丢数据', async () => {
    const { store, dir } = mkStore();
    const bigTx = Array.from({ length: 12 }, (_, i) => ({
      seq: i + 1,
      kind: 'text' as const,
      text: `W1-${i}-` + 'a'.repeat(2000),
      ts: i + 1,
    }));
    store.append('s1', {
      kind: 'tool_call',
      id: 'task-race',
      turnId: 1,
      toolCallId: 'tc-race',
      title: 'subagent',
      toolKind: 'task',
      status: 'completed',
      content: { progress: { line: 'done', transcript: bigTx } },
      createdAt: 1,
    });

    // 拦截 offloadTerminalTranscripts 制造异步窗口，在侧车写盘期间复醒并追加 seq=13
    const realOffload = transcriptSidecar.offloadTerminalTranscripts;
    let releaseOffload!: () => void;
    let enteredOffload!: () => void;
    const offloadEntered = new Promise<void>((r) => {
      enteredOffload = r;
    });
    const offloadGate = new Promise<void>((r) => {
      releaseOffload = r;
    });
    const spy = vi
      .spyOn(transcriptSidecar, 'offloadTerminalTranscripts')
      .mockImplementationOnce(async (...args) => {
        const res = await realOffload(...args);
        enteredOffload();
        await offloadGate;
        return res;
      });
    try {
      const snapPromise = store.snapshot('s1', { awaitFresh: true });
      await offloadEntered;

      // 窗口内同一卡片被复醒并增量追加 seq=13（对象引用已变）
      store.fold('s1', {
        type: 'tool.upsert',
        turnId: 2,
        toolCallId: 'tc-race',
        status: 'in_progress',
        content: {
          subagent: { wave: 2 },
          progress: {
            line: 'wave 2',
            transcript: [{ seq: 13, kind: 'text', text: 'WAVE2_HEAD', ts: 99 }],
          },
        },
      });
      releaseOffload();
      await snapPromise;

      // 快照后继续给 seq=13 追加流式文本（生成 transcriptAppend 增量 op 落 journal）
      store.fold('s1', {
        type: 'tool.upsert',
        turnId: 2,
        toolCallId: 'tc-race',
        status: 'in_progress',
        content: {
          subagent: { wave: 2 },
          progress: {
            transcript: [{ seq: 13, kind: 'text', text: 'WAVE2_HEAD_TAIL', ts: 100 }],
          },
        },
      });
      store.flush('s1');
      await store.whenIdle('s1');
    } finally {
      spy.mockRestore();
    }

    // 用全新 MessageStore 冷加载（走 strict applyOps 重放 journal）：绝不抛错且保留全部 13 条 + 尾部拼接
    const cold = new MessageStore(() => dir);
    stores.push(cold);
    const reloaded = cold.get('s1');
    const card = reloaded[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.progress?.transcript).toHaveLength(13);
    expect(card.content?.progress?.transcript?.[12]?.text).toBe('WAVE2_HEAD_TAIL');
    expect(existsSync(join(dir, 's1.journal.jsonl.corrupt'))).toBe(false);
  }, 60000);

  it('P0-1b: evict 写盘期间被复活并追加新 op 时，重置旧 journal 且只补写快照之后增量（重放不翻倍）', async () => {
    const { store, dir } = mkStore();
    store.fold('s1', delta(1, 'AAA'));
    let releaseWrite!: () => void;
    let enteredWrite!: () => void;
    const writeEntered = new Promise<void>((r) => {
      enteredWrite = r;
    });
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      enteredWrite();
      await writeGate;
      await real(id, msgs);
    });

    const evictP = store.evict('s1');
    await writeEntered;
    // 淘汰写盘窗口内复活并追加 BBB（appendText 非幂等）
    store.fold('s1', delta(1, 'BBB'));
    releaseWrite();
    await evictP;
    await store.flushAll();

    const cold = new MessageStore(() => dir);
    stores.push(cold);
    expect(cold.get('s1').map(textOfMessage)).toEqual(['AAABBB']);
  }, 60000);

  it('P0-2: 干净态但 snapInFlight 时，pickVictim(cleanOnly) 跳过、evict 进 pendingEvict、delete 等完不复活文件', async () => {
    const { store, dir } = mkStore();
    store.append('s1', textMsg('m1', 'hello'));
    await store.snapshot('s1', { awaitFresh: true });
    // 此时 s1 干净；手动拉起一次带门的 snapshot 使 s1 处于 !dirty && snapInFlight
    let releaseSnap!: () => void;
    let enteredSnap!: () => void;
    const snapEntered = new Promise<void>((r) => {
      enteredSnap = r;
    });
    const snapGate = new Promise<void>((r) => {
      releaseSnap = r;
    });
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      enteredSnap();
      await snapGate;
      await real(id, msgs);
    });

    const snapP = store.snapshot('s1', { awaitFresh: true });
    await snapEntered;

    // cleanOnly 挑选必须跳过正在拍快照的 s1
    const pickVictim = Reflect.get(store, 'pickVictim') as (
      protectId?: string,
      opts?: { cleanOnly?: boolean },
    ) => string | undefined;
    expect(pickVictim.call(store, undefined, { cleanOnly: true })).toBeUndefined();

    // evict 必须将 s1 纳入 pendingEvict，且 delete 会等其落完再删盘，不留幽灵文件
    const evictP = store.evict('s1');
    expect(store.residentStats().pendingEvict).toBe(1);
    const delP = store.delete('s1');
    releaseSnap();
    await Promise.all([snapP, evictP, delP]);
    expect(existsSync(snapFile(dir, 's1'))).toBe(false);
    expect(store.residentStats().pendingEvict).toBe(0);
  }, 60000);

  it('P0-3: evict 后立刻 await whenIdle 再调用 get，绝不复活已被清空的 messages: []', async () => {
    const { store } = mkStore();
    store.append('s1', textMsg('m1', 'persist-me'));
    const evictP = store.evict('s1');
    // whenIdle 仅 1 跳微任务；若 pendingEvict.delete 延迟在下游 .then，get('s1') 会复活空数组
    await store.whenIdle('s1');
    const msgs = store.get('s1');
    expect(msgs.map(textOfMessage)).toEqual(['persist-me']);
    await evictP;
  }, 60000);

  it('P0-4: stateAsync 读盘窗口内发生同步写入与淘汰，绝不把陈旧快照灌回内存', async () => {
    const { store, dir } = mkStore();
    writeFileSync(snapFile(dir, 's1'), JSON.stringify([textMsg('m1', 'stale-v1')]), 'utf8');

    const origRead = Reflect.get(store, 'readRawFilesAsync') as (id: string) => Promise<unknown>;
    let releaseRead!: () => void;
    let enteredRead!: () => void;
    const readEntered = new Promise<void>((r) => {
      enteredRead = r;
    });
    const readGate = new Promise<void>((r) => {
      releaseRead = r;
    });
    Reflect.set(store, 'readRawFilesAsync', async (id: string) => {
      const res = await origRead.call(store, id);
      if (id === 's1') {
        enteredRead();
        await readGate;
      }
      Reflect.set(store, 'readRawFilesAsync', origRead);
      return res;
    });

    const asyncReadP = store.getAsync('s1');
    await readEntered;
    // 在 stateAsync 挂起期间：同步追加 m2 并淘汰落盘（states 与 pendingEvict 均重新归空）
    store.append('s1', textMsg('m2', 'fresh-v2'));
    await store.evict('s1');
    expect(store.isResident('s1')).toBe(false);

    releaseRead();
    const result = await asyncReadP;
    expect(result.map(textOfMessage)).toEqual(['stale-v1', 'fresh-v2']);
    expect(store.get('s1').map(textOfMessage)).toEqual(['stale-v1', 'fresh-v2']);
  }, 60000);

  it('P1-1: 已外置卡片收到无实质变更的 tool.upsert（含同波次重复帧）返回空 ops，不产生多 MB patchTool', async () => {
    const { store } = mkStore();
    const bigTx = Array.from({ length: 12 }, (_, i) => ({
      seq: i + 1,
      kind: 'text' as const,
      text: `TX-${i}-` + 'z'.repeat(2000),
      ts: i + 1,
    }));
    store.append('s1', {
      kind: 'tool_call',
      id: 'task-noop',
      turnId: 1,
      toolCallId: 'tc-noop',
      title: 'subagent',
      toolKind: 'task',
      status: 'completed',
      durationMs: 100,
      content: {
        subagent: { wave: 2 },
        progress: { line: 'done', tail: [], transcript: bigTx },
      },
      createdAt: 1,
    });
    await store.snapshot('s1', { awaitFresh: true });

    // 同 wave=2 终态重复帧：不重水合、返回 []
    const ops1 = store.fold('s1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-noop',
      status: 'completed',
      content: { subagent: { wave: 2 }, progress: { line: 'done' } },
    });
    expect(ops1).toEqual([]);
    // 仍保持瘦身外置态
    const card = store.get('s1')[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.progress?.transcript).toBeUndefined();
    expect(card.content?.progress?.transcriptRef).toBeTruthy();

    // 即使携带已有完全相同的转录条目触发重水合，若 foldMessages 无实质变化也必须返回 []
    const ops2 = store.fold('s1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-noop',
      status: 'completed',
      content: { progress: { line: 'done', transcript: [bigTx[0]!] } },
    });
    expect(ops2).toEqual([]);
  }, 60000);

  it('P1-2: delete 并发 stateAsync 既不把已删会话灌回 states 也不复活磁盘文件', async () => {
    const { store, dir } = mkStore();
    writeFileSync(snapFile(dir, 's-del'), JSON.stringify([textMsg('m1', 'bye')]), 'utf8');

    const delP = store.delete('s-del');
    const raced = await store.getAsync('s-del');
    await delP;

    expect(raced).toEqual([]);
    expect(store.isResident('s-del')).toBe(false);
    expect(existsSync(snapFile(dir, 's-del'))).toBe(false);
  }, 60000);

  it('readTranscriptAsync/Sync 在 progress.transcript 为空数组时回落读取 transcriptRef 侧车', async () => {
    const { store, dir } = mkStore();
    const bigTx = Array.from({ length: 10 }, (_, i) => ({
      seq: i + 1,
      kind: 'text' as const,
      text: `FALLBACK-${i}-` + 'm'.repeat(2000),
      ts: i + 1,
    }));
    const offloaded = await transcriptSidecar.offloadTerminalTranscripts(dir, 's-empty-arr', [
      {
        kind: 'tool_call',
        id: 't-empty',
        turnId: 1,
        toolCallId: 'tc-empty',
        title: 'sub',
        toolKind: 'task',
        status: 'completed',
        content: { progress: { line: 'done', transcript: bigTx } },
        createdAt: 1,
      },
    ]);
    const slim = offloaded.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    const ref = slim.content!.progress!.transcriptRef!;
    store.append('s-empty-arr', {
      ...slim,
      content: {
        ...slim.content,
        progress: { ...slim.content!.progress, transcript: [], transcriptRef: ref },
      },
    });
    expect(await store.readTranscriptAsync('s-empty-arr', 't-empty')).toEqual(bigTx);
    expect(store.readTranscriptSync('s-empty-arr', 't-empty')).toEqual(bigTx);
  }, 60000);

  it('Batch 1: evict 快照写失败时绝不清空 messages/pendingLines，归还 states 且重试可落盘', async () => {
    const { store, dir } = mkStore();
    store.append('s-fail', textMsg('m1', 'hello'));
    store.fold('s-fail', delta(1, 'world'));

    let failOnce = true;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('ENOSPC simulated'), { code: 'ENOSPC' });
      }
      return real(id, msgs);
    });

    const ok1 = await store.evictWithResult('s-fail');
    expect(ok1).toBe(false);
    // 必须归还 states（绝不滞留 pendingEvict），消息零丢失
    expect(store.isResident('s-fail')).toBe(true);
    expect(store.residentStats().pendingEvict).toBe(0);
    expect(store.get('s-fail').map((m) => m.id)).toEqual(['m1', store.get('s-fail')[1]!.id]);

    // 重试淘汰成功落盘并清空内存
    const ok2 = await store.evictWithResult('s-fail');
    expect(ok2).toBe(true);
    expect(store.isResident('s-fail')).toBe(false);
    const disk = JSON.parse(readFileSync(snapFile(dir, 's-fail'), 'utf8')) as UnifiedMessage[];
    expect(disk.some((m) => m.kind === 'text' && m.text === 'world')).toBe(true);
  }, 60000);

  it('Batch 1: evict 在 journal 追加失败时保留 messages 与 pendingLines', async () => {
    const { store, dir } = mkStore();
    store.append('s-jfail', textMsg('m1', 'keep-me'));
    hookAppendPending(store, () => async () => {
      throw Object.assign(new Error('EIO simulated'), { code: 'EIO' });
    });

    const ok = await store.evictWithResult('s-jfail');
    expect(ok).toBe(false);
    expect(store.isResident('s-jfail')).toBe(true);
    expect(store.residentStats().pendingEvict).toBe(0);
    expect(store.get('s-jfail')).toHaveLength(1);
    expect(existsSync(snapFile(dir, 's-jfail'))).toBe(false);
  }, 60000);

  it('Batch 1: UTF-8 字节统计按 Buffer.byteLength 计中文（不按 UTF-16 length 低估）', async () => {
    const { store, dir } = mkStore();
    const chinese = '中'.repeat(1000);
    store.append('s-utf8', textMsg('m1', chinese));
    await store.snapshot('s-utf8', { awaitFresh: true });
    const raw = readFileSync(snapFile(dir, 's-utf8'), 'utf8');
    const utf8Len = Buffer.byteLength(raw, 'utf8');
    expect(utf8Len).toBeGreaterThan(raw.length);
    const estResident = store.residentBytes();
    // 堆估算系数为 1.6 × UTF-8 磁盘字节
    expect(estResident).toBeCloseTo(utf8Len * 1.6, 0);
  }, 60000);

  it('Batch 1: 冷载 lastSnapshotAt 取真实快照 mtimeMs，大历史冷却内不重压，legacy-offload 仍可一次瘦身', async () => {
    const { store, dir } = mkStore();
    const big = [textMsg('m1', 'x'.repeat(4 * 1024 * 1024 + 1024))];
    writeFileSync(snapFile(dir, 's-cool'), JSON.stringify(big), 'utf8');
    // 触发冷载
    store.get('s-cool');
    store.append('s-cool', textMsg('m2', 'after-load'));
    let writes = 0;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      writes += 1;
      return real(id, msgs);
    });
    // mtimeMs 为刚刚（冷却窗内）：普通 auto/explicit 非 awaitFresh 应延后只冲 journal
    await store.snapshot('s-cool', { reason: 'auto' });
    expect(writes).toBe(0);
    // legacy-offload 绕过冷却与 !dirty 早退
    await store.snapshot('s-cool', { reason: 'legacy-offload' });
    expect(writes).toBe(1);
  }, 60000);

  it('Batch 1: reclaimMemory 同步释放干净会话并将脏会话排入单并发异步排空（不虚报完成）', async () => {
    const { store, dir } = mkStore();
    writeFileSync(snapFile(dir, 's-clean'), JSON.stringify([textMsg('c1', 'clean')]), 'utf8');
    store.get('s-clean');
    store.append('s-d1', textMsg('d1', 'dirty1'));
    store.append('s-d2', textMsg('d2', 'dirty2'));

    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const entered = new Promise<void>((r) => {
      firstEntered = r;
    });
    let blocked = true;
    hookWriteSnapshot(store, (real) => async (id, msgs) => {
      if (blocked) {
        blocked = false;
        firstEntered();
        await gate;
      }
      return real(id, msgs);
    });

    const r = store.reclaimMemory('critical');
    expect(r.cleanEvicted).toBe(1);
    expect(store.isResident('s-clean')).toBe(false);
    expect(r.scheduled).toBe(2);
    expect(r.completed).toBe(0);
    expect(r.pending).toBe(2);

    await entered;
    releaseFirst();
    await vi.waitFor(() => {
      expect(store.reclaimStats().completed).toBe(2);
      expect(store.reclaimStats().pending).toBe(0);
    }, { timeout: 5000, interval: 20 });
    expect(store.isResident('s-d1')).toBe(false);
    expect(store.isResident('s-d2')).toBe(false);
  }, 60000);

  it('Batch 2: readMessagesColdAsync 与含 journal 的实况尾读绝不写入 MessageStore.states', async () => {
    const { store, dir } = mkStore();
    const snap: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'q1', createdAt: 1 },
      textMsg('a1', 'old', 1),
    ];
    writeFileSync(
      snapFile(dir, 's-cold'),
      JSON.stringify([
        snap[0],
        snap[1],
        { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
      ]),
      'utf8',
    );
    writeFileSync(
      jrnlFile(dir, 's-cold'),
      JSON.stringify({ op: 'appendText', id: 'a1', text: '+jrn' }) + '\n',
      'utf8',
    );

    const cold = await store.readMessagesColdAsync('s-cold');
    expect(cold.resident).toBe(false);
    expect(store.isResident('s-cold')).toBe(false);
    expect((cold.messages[1] as Extract<UnifiedMessage, { kind: 'text' }>).text).toBe('old+jrn');

    const tail = await store.getRecentTurnsForDesktopAsync('s-cold', 1);
    expect(store.isResident('s-cold')).toBe(false);
    expect(tail.messages.some((m) => m.kind === 'text' && m.text === 'old+jrn')).toBe(true);

    // digestOfIfResident 未驻留返回 undefined，驻留后与 digestOf 严格一致
    expect(store.digestOfIfResident('s-cold')).toBeUndefined();
    store.append('s-cold', textMsg('m2', 'tail', 2));
    expect(store.digestOfIfResident('s-cold')).toBe(store.digestOf('s-cold'));
  }, 60000);

  it('Batch 2: scanColdDigestTailAsync 超预算/未命中 plan 时返回 null，绝不误报空 plan', async () => {
    const { store, dir } = mkStore();
    writeFileSync(
      snapFile(dir, 's-no-plan'),
      JSON.stringify([
        { kind: 'user', id: 'u1', turnId: 1, text: 'q1', createdAt: 1 },
        textMsg('a1', 'a'.repeat(5 * 1024 * 1024), 1),
      ]),
      'utf8',
    );
    const res = await store.scanColdDigestTailAsync('s-no-plan', (rev) =>
      rev.some((m) => m.kind === 'plan'),
    );
    expect(res).toBeNull();
    expect(store.isResident('s-no-plan')).toBe(false);
  }, 60000);

  it('Batch 1-2 回归：0 字节 journal 归一为空、损坏快照传播 degraded、reconciled 绕过 15s 冷却', async () => {
    const { store, dir } = mkStore();
    // 0 字节 journal 不得阻塞尾扫，也不得污染内容戳
    writeFileSync(
      snapFile(dir, 's-zero-jrn'),
      JSON.stringify([
        { kind: 'user', id: 'u1', turnId: 1, text: 'q1', createdAt: 1 },
        { kind: 'plan', id: 'p1', turnId: 1, entries: [], createdAt: 1 },
        textMsg('a1', 'ok', 1),
      ]),
      'utf8',
    );
    writeFileSync(jrnlFile(dir, 's-zero-jrn'), '', 'utf8');
    const stamp = await store.readMessagesStampAsync('s-zero-jrn');
    expect(stamp).toBeDefined();
    expect(stamp!.includes('|')).toBe(false);
    const tail = await store.scanColdDigestTailAsync('s-zero-jrn', (rev) => rev.some((m) => m.kind === 'plan'));
    expect(tail).not.toBeNull();

    // 损坏 JSON 与非数组 JSON 必须传播 degraded=true
    writeFileSync(snapFile(dir, 's-corrupt'), '{"not":"an-array"}', 'utf8');
    const corrupt = await store.readMessagesColdAsync('s-corrupt');
    expect(corrupt.degraded).toBe(true);
    expect(store.isResident('s-corrupt')).toBe(false);

    // 大历史（>=4 MiB）经 reconcile 标脏后，snapshot() 必须一次性绕过 15s 冷却落盘
    const { store: bigStore, dir: bigDir } = mkStore((msgs) =>
      msgs.map((m) => (m.kind === 'text' && m.id === 'big-t1' ? { ...m, text: m.text + '!' } : m)),
    );
    const bigPayload = 'x'.repeat(4 * 1024 * 1024 + 1024);
    writeFileSync(
      snapFile(bigDir, 's-reconcile-big'),
      JSON.stringify([
        { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1 },
        textMsg('big-t1', bigPayload, 1),
      ]),
      'utf8',
    );
    const loadedBig = bigStore.get('s-reconcile-big');
    expect((loadedBig[1] as Extract<UnifiedMessage, { kind: 'text' }>).text.endsWith('!')).toBe(true);
    await bigStore.snapshot('s-reconcile-big');
    const persistedBig = JSON.parse(readFileSync(snapFile(bigDir, 's-reconcile-big'), 'utf8')) as UnifiedMessage[];
    expect((persistedBig[1] as Extract<UnifiedMessage, { kind: 'text' }>).text.endsWith('!')).toBe(true);

    // diskLatestMtimeMs 必须覆盖 snapshot 与非空 journal 的最新 mtime，忽略 0 字节 journal，并在非 ENOENT 异常时防跳过
    const oldSec = Math.floor((Date.now() - 60_000) / 1000);
    const newerSec = oldSec + 30;
    const newestSec = oldSec + 50;
    utimesSync(snapFile(dir, 's-zero-jrn'), oldSec, oldSec);
    writeFileSync(jrnlFile(dir, 's-zero-jrn'), JSON.stringify({ op: 'appendText', id: 'a1', text: '!' }) + '\n', 'utf8');
    utimesSync(jrnlFile(dir, 's-zero-jrn'), newerSec, newerSec);
    const withJrnMtime = store.diskLatestMtimeMs('s-zero-jrn')!;
    expect(Math.floor(withJrnMtime / 1000)).toBe(newerSec);
    writeFileSync(jrnlFile(dir, 's-zero-jrn'), '', 'utf8');
    utimesSync(jrnlFile(dir, 's-zero-jrn'), newestSec, newestSec);
    const withEmptyJrnMtime = store.diskLatestMtimeMs('s-zero-jrn')!;
    expect(Math.floor(withEmptyJrnMtime / 1000)).toBe(oldSec);
    expect(latestMtimeFromStats({ mtimeMs: 100, size: 10 }, undefined)).toBeGreaterThan(100);
  }, 60000);

  it('★ Batch 1-2 Round 4：flushAll 遇快照首错须等 finally 新排 journal 链及失败后新追加均落盘后再抛错', async () => {
    const { store, dir } = mkStore();
    store.append('s-fail-snap', { kind: 'user', id: 'u1', turnId: 1, text: 'first', createdAt: 1 });
    store.append('s-slow', { kind: 'user', id: 'su1', turnId: 1, text: 'slow-first', createdAt: 1 });
    await store.flushAll();

    // 非空目录占住 s-fail-snap 目标快照路径：rename 必然失败，但 journal 追加正常落盘
    rmSync(snapFile(dir, 's-fail-snap'), { force: true });
    mkdirSync(snapFile(dir, 's-fail-snap'), { recursive: true });
    writeFileSync(join(snapFile(dir, 's-fail-snap'), 'blocker'), 'x', 'utf8');

    const realOffload = transcriptSidecar.offloadTerminalTranscripts;
    let releaseSlowGate!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowGate = r;
    });
    let slowEntered!: () => void;
    const slowEnteredPromise = new Promise<void>((r) => {
      slowEntered = r;
    });
    let appendedInWritePhase = false;
    const spy = vi
      .spyOn(transcriptSidecar, 'offloadTerminalTranscripts')
      .mockImplementation(async (baseDir, sid, msgs) => {
        if (sid === 's-fail-snap' && !appendedInWritePhase) {
          appendedInWritePhase = true;
          // 此时初始 appendPendingInline 已完成，u2 必然留在 pendingLines，只能由 finally 的 flushJournalNow 落盘
          store.append('s-fail-snap', {
            kind: 'user',
            id: 'u2',
            turnId: 2,
            text: 'queued-in-finally',
            createdAt: 2,
          });
        } else if (sid === 's-slow') {
          slowEntered();
          await slowGate;
        }
        return realOffload(baseDir, sid, msgs);
      });

    try {
      const failSnapPromise = store.snapshot('s-fail-snap').catch(() => undefined);
      const slowSnapPromise = store.snapshot('s-slow');
      await slowEnteredPromise;

      const flushPromise = store.flushAll();
      // 等待 s-fail-snap 快照失败且其 finally 新链落地，同时 flushAll 仍在等待 s-slow
      await failSnapPromise;
      // 在 s-fail-snap 已被记入失败状态后继续追加 u3（推进 st.rev），验证按 rev 豁免绝不漏冲 u3
      store.append('s-fail-snap', {
        kind: 'user',
        id: 'u3',
        turnId: 3,
        text: 'after-failed-rev',
        createdAt: 3,
      });
      releaseSlowGate();

      let caughtErr: unknown;
      try {
        await flushPromise;
      } catch (err) {
        caughtErr = err;
      }
      await slowSnapPromise;
      expect(caughtErr).toBeDefined();
      const jrnRaw = readFileSync(jrnlFile(dir, 's-fail-snap'), 'utf8');
      expect(jrnRaw).toContain('queued-in-finally');
      expect(jrnRaw).toContain('after-failed-rev');
    } finally {
      spy.mockRestore();
    }
  }, 60000);

  it('★ Batch 2 Round 3：readSnapshotMessagesStreamingAsync 与 JSON.parse 严格等价（拒尾逗号与尾垃圾、支持跨 256 KiB 分块）', async () => {
    const { dir } = mkStore();

    // 1. 非法 JSON 尾逗号必须判损坏（与 JSON.parse 严格一致）
    const trailingCommaFile = join(dir, 'trailing-comma.json');
    writeFileSync(trailingCommaFile, '[{"kind":"user","id":"u1","turnId":1,"text":"hi","createdAt":1},]', 'utf8');
    const tcRes = await readSnapshotMessagesStreamingAsync(trailingCommaFile);
    expect(tcRes.snapshotCorrupt).toBe(true);
    expect(tcRes.messages).toEqual([]);

    // 2. 闭合 `]` 后尾随非空白垃圾必须判损坏
    const trailingGarbageFile = join(dir, 'trailing-garbage.json');
    writeFileSync(trailingGarbageFile, '[{"kind":"user","id":"u1","turnId":1,"text":"hi","createdAt":1}] trailing', 'utf8');
    expect((await readSnapshotMessagesStreamingAsync(trailingGarbageFile)).snapshotCorrupt).toBe(true);

    // 3. 空数组与 RFC 8259 空白正常通过
    const emptyArrFile = join(dir, 'empty-arr.json');
    writeFileSync(emptyArrFile, ' [ \r\n\t ] ', 'utf8');
    const emptyRes = await readSnapshotMessagesStreamingAsync(emptyArrFile);
    expect(emptyRes.snapshotCorrupt).toBe(false);
    expect(emptyRes.messages).toEqual([]);

    // 4. 跨 256 KiB 块边界、含转义引号/花括号与多字节中文的大数组与 JSON.parse 逐项等价
    const bigMsgs: UnifiedMessage[] = [];
    for (let i = 0; i < 40; i += 1) {
      bigMsgs.push({
        kind: 'text',
        id: `m-${i}`,
        turnId: i + 1,
        text: `第${i}条含引号\\"花括号}{反斜杠\\\\中文🚀` + '甲'.repeat(3000),
        streaming: false,
        createdAt: i + 1,
      });
    }
    const bigFile = join(dir, 'chunked.json');
    const serialized = JSON.stringify(bigMsgs);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(300 * 1024);
    writeFileSync(bigFile, serialized, 'utf8');
    const streamed = await readSnapshotMessagesStreamingAsync(bigFile);
    expect(streamed.snapshotCorrupt).toBe(false);
    expect(streamed.messages).toEqual(JSON.parse(serialized));
  }, 60000);

  it('R1 Minor #9: delete() still removes snapshot files and clears state when st.chain rejects', async () => {
    const { store, dir } = mkStore();
    const sid = 's-delete-rejected-chain';
    store.fold(sid, delta(1, 'hi'));
    await store.snapshot(sid);
    const snap = join(dir, `${sid}.json`);
    expect(existsSync(snap)).toBe(true);

    const states = Reflect.get(store, 'states') as Map<string, { chain: Promise<void> }>;
    const st = states.get(sid);
    expect(st).toBeDefined();
    const rejected = Promise.reject(new Error('PerfBudgetViolationError: synthetic'));
    rejected.catch(() => undefined);
    st!.chain = rejected;

    await expect(store.delete(sid)).resolves.toBeUndefined();
    expect(existsSync(snap)).toBe(false);
    expect(states.has(sid)).toBe(false);
  });

  it('autoSnapDeadlineAt: merging an earlier deadline re-arms timer and preserves deferredCompactPending', async () => {
    const { store, dir } = mkStore();
    const big = [textMsg('m1', 'x'.repeat(4 * 1024 * 1024 + 1024))];
    writeFileSync(snapFile(dir, 's-deadline'), JSON.stringify(big), 'utf8');
    store.get('s-deadline');
    store.append('s-deadline', textMsg('m2', 'dirty-after-load'));

    // Defer via non-awaitFresh snapshot during cooldown -> sets deferredCompactPending = true + autoSnapDeadlineAt.
    await store.snapshot('s-deadline');
    const states = Reflect.get(store, 'states') as Map<
      string,
      { autoSnapDeadlineAt?: number; deferredCompactPending: boolean; autoSnapTimer?: ReturnType<typeof setTimeout> }
    >;
    const st = states.get('s-deadline')!;
    expect(st.deferredCompactPending).toBe(true);
    expect(st.autoSnapDeadlineAt).toBeDefined();
    const initialDeadline = st.autoSnapDeadlineAt!;
    const initialTimer = st.autoSnapTimer;

    // Later deadline is a no-op (keeps original timer & deadline & deferredCompactPending).
    Reflect.get(store, 'armAutoSnapTimer').call(store, 's-deadline', st, initialDeadline + 5_000);
    expect(st.autoSnapDeadlineAt).toBe(initialDeadline);
    expect(st.autoSnapTimer).toBe(initialTimer);
    expect(st.deferredCompactPending).toBe(true);

    // Earlier deadline re-arms timer to the earlier timestamp AND preserves deferredCompactPending.
    const earlierDeadline = initialDeadline - 5_000;
    Reflect.get(store, 'armAutoSnapTimer').call(store, 's-deadline', st, earlierDeadline);
    expect(st.autoSnapDeadlineAt).toBe(earlierDeadline);
    expect(st.autoSnapTimer).not.toBe(initialTimer);
    expect(st.deferredCompactPending).toBe(true);

    await store.delete('s-deadline');
  }, 60000);

  it('badTail 恢复后经快照写平与 journal 重置自动解除内存 degraded 粘锁；snapshotCorrupt 与 resetJournal 失败均不得解除', async () => {
    const { store, dir } = mkStore();
    const { readdirSync } = await import('node:fs');

    // 1. 快照完好 + journal 尾含 NUL 坏字节（前面含 1 条合法 op）
    const sid = 's-badtail-heal';
    writeFileSync(snapFile(dir, sid), JSON.stringify([textMsg('m1', 'base', 1)]), 'utf8');
    const validOp = JSON.stringify({ op: 'appendText', id: 'm1', text: '+ok' });
    writeFileSync(jrnlFile(dir, sid), `${validOp}\n${'\0'.repeat(64)}`, 'utf8');

    // 冷读（非驻留、只读）仍必须诚实报 degraded: true 且不删 journal
    const coldBefore = await store.readMessagesColdAsync(sid);
    expect(coldBefore.degraded).toBe(true);
    expect(store.isResident(sid)).toBe(false);
    expect(existsSync(jrnlFile(dir, sid))).toBe(true);

    // 首次同步加载进内存：同步时刻 degradedOf=true，坏证据已保留
    const loaded = store.get(sid);
    expect(store.degradedOf(sid)).toBe(true);
    expect((loaded[0] as Extract<UnifiedMessage, { kind: 'text' }>).text).toBe('base+ok');
    expect(readdirSync(dir).some((f) => f.startsWith(`${sid}.journal.jsonl.corrupt-`))).toBe(true);

    // 让出微任务触发 badTail 自愈快照，等待写链落盘
    await new Promise((r) => setTimeout(r, 0));
    await store.whenIdle(sid);
    expect(store.degradedOf(sid)).toBe(false);
    expect(existsSync(jrnlFile(dir, sid))).toBe(false);
    const coldAfter = await store.readMessagesColdAsync(sid);
    expect(coldAfter.degraded).toBeUndefined();
    expect((coldAfter.messages[0] as Extract<UnifiedMessage, { kind: 'text' }>).text).toBe('base+ok');

    // 2. 纯 NUL 坏 journal（0 条合法 op）也必须标脏并在自愈后清掉坏 journal 与 degraded
    const sidZero = 's-badtail-zero-ops';
    writeFileSync(snapFile(dir, sidZero), JSON.stringify([textMsg('m1', 'clean', 1)]), 'utf8');
    writeFileSync(jrnlFile(dir, sidZero), '\0'.repeat(32), 'utf8');
    store.get(sidZero);
    expect(store.degradedOf(sidZero)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    await store.whenIdle(sidZero);
    expect(store.degradedOf(sidZero)).toBe(false);
    expect(existsSync(jrnlFile(dir, sidZero))).toBe(false);

    // 3. resetJournal 失败时绝不能解除 degraded；后续快照重置成功后才解除
    const sidResetFail = 's-badtail-reset-fail';
    writeFileSync(snapFile(dir, sidResetFail), JSON.stringify([textMsg('m1', 'v1', 1)]), 'utf8');
    writeFileSync(jrnlFile(dir, sidResetFail), `${JSON.stringify({ op: 'appendText', id: 'm1', text: '+v2' })}\n\0\0\0`, 'utf8');
    const origReset = Reflect.get(store, 'resetJournal') as (id: string) => Promise<void>;
    let failResetOnce = true;
    Reflect.set(store, 'resetJournal', async (id: string) => {
      if (id === sidResetFail && failResetOnce) {
        failResetOnce = false;
        throw new Error('simulated resetJournal failure');
      }
      return origReset.call(store, id);
    });
    store.get(sidResetFail);
    expect(store.degradedOf(sidResetFail)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    await store.whenIdle(sidResetFail).catch(() => undefined);
    expect(store.degradedOf(sidResetFail)).toBe(true);
    await store.snapshot(sidResetFail, { awaitFresh: true });
    expect(store.degradedOf(sidResetFail)).toBe(false);

    // 4. snapshotCorrupt 即使后续 snapshot 成功也不得解除内存 degraded（守契约 862）
    const sidSnapCorrupt = 's-snap-corrupt-sticky';
    writeFileSync(snapFile(dir, sidSnapCorrupt), '{broken-json', 'utf8');
    store.get(sidSnapCorrupt);
    expect(store.degradedOf(sidSnapCorrupt)).toBe(true);
    await store.snapshot(sidSnapCorrupt, { awaitFresh: true });
    expect(store.degradedOf(sidSnapCorrupt)).toBe(true);

    // 5. 异步加载路径（stateAsync）同样传播 badTailOnly 并在写平重置后解除；ioReadErr 语义不被误清
    const sidAsync = 's-badtail-async';
    writeFileSync(snapFile(dir, sidAsync), JSON.stringify([textMsg('m1', 'async-base', 1)]), 'utf8');
    writeFileSync(jrnlFile(dir, sidAsync), `${JSON.stringify({ op: 'appendText', id: 'm1', text: '+tail' })}\n\0\0`, 'utf8');
    const stateAsync = Reflect.get(store, 'stateAsync') as (id: string) => Promise<unknown>;
    await stateAsync.call(store, sidAsync);
    expect(store.degradedOf(sidAsync)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    await store.whenIdle(sidAsync);
    expect(store.degradedOf(sidAsync)).toBe(false);
    expect(existsSync(jrnlFile(dir, sidAsync))).toBe(false);
  }, 60000);
});
