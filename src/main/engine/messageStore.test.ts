/**
 * messageStore 单测 —— 主进程权威消息库的正确性锚点。
 *
 * 覆盖：fold→journal→重放恒等、快照/截断顺序、崩溃残行容忍、快照损坏留证、
 * 淘汰先快照、删除清理三文件、阈值压缩、digest 稳定、reconcile 加载期生效。
 * 环境：纯 node（dir 注入 tmp 目录，不依赖 electron）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { MessageStore } from './messageStore';

const dirs: string[] = [];
function mkStore(reconcile?: (m: UnifiedMessage[]) => UnifiedMessage[]): { store: MessageStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'msgstore-'));
  dirs.push(dir);
  return { store: new MessageStore(() => dir, reconcile), dir };
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const textMsg = (id: string, text: string, turnId = 1, streaming = false): UnifiedMessage =>
  ({ kind: 'text', id, turnId, text, streaming, createdAt: 1 });

const delta = (turnId: number, text: string): EngineEvent => ({ type: 'text.delta', turnId, text });
const turnEnd = (turnId: number): EngineEvent => ({ type: 'turn.ended', turnId, stopReason: 'end_turn' });

const snapFile = (dir: string, id: string) => join(dir, `${id}.json`);
const jrnlFile = (dir: string, id: string) => join(dir, `${id}.journal.jsonl`);
const undoBak = (dir: string, id: string) => join(dir, `${id}.undo-bak.json`);

/** 等写链沉淀（append/snapshot 都在异步链尾）。 */
async function settle(store: MessageStore): Promise<void> {
  await store.flushAll();
}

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
  }, 20000);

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
});
