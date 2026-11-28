/**
 * messageStore 单测 —— 主进程权威消息库的正确性锚点。
 *
 * 覆盖：fold→journal→重放恒等、快照/截断顺序、崩溃残行容忍、快照损坏留证、
 * 淘汰先快照、删除清理三文件、阈值压缩、digest 稳定、reconcile 加载期生效。
 * 环境：纯 node（dir 注入 tmp 目录，不依赖 electron）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { MessageStore } from './messageStore';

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
    expect(store.stamp('s1')).toMatch(/^m\d+:\d+$/);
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
});
