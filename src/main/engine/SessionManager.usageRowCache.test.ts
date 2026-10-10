/**
 * usageRowCache 新鲜度（跨进程代际）集成测试 —— 不启动 Electron，直接实例化
 * SessionManager（tmp userData），用「弃置实例 + 同目录新实例」模拟应用重启，
 * 覆盖两条会把**旧行当新行**返回（或让整会话被跳过）的判据漏洞：
 *
 *  1. 驻留分支的 `r<rev>` 是**进程内**计数器：重启后 rev 从 0 起算，上一进程写下的
 *     `r0` 条目会与新进程刚加载时的 `r0` 撞上 → 旧实现直接命中重启前的行，全局
 *     「当天」因此缺掉重启后新落的回合（实测持久化文件 842 条里 576 条是 `r0`）。
 *  2. `usageStats` 的时间短路信任缓存条目的 mtimeMs：陈旧条目的 mtimeMs 是它**上一次
 *     计算时刻**，内容可能在那之后又变过 → 旧实现把有当天回合的会话整会话跳过，而且
 *     跳过就不会重算，条目永远陈旧（实测 fae979da：条目 mtimeMs=10-08 20:31，盘上
 *     10-09 有 5 个回合 / 18.6M input，全局「当天」少算这一整个会话）。
 *
 * 两条都用**真实** SessionManager + 真实消息文件（不 mock 行抽取与聚合）驱动
 * `usageStats`，断言落在用户可见的「当天总量」上（契约 203：用例必须能红）。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-cache-'));
  dirs.push(state.dir);
});

const HOUR = 3_600_000;

/** 构造被测对象：7 个构造依赖在本功能路径上零调用，空桩即可。 */
function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, modelId = 'deepseek-chat'): void {
  const meta = {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 写会话消息文件（模拟引擎回合落盘）：usageRows 只认 turn_end 行。 */
function writeMessages(
  id: string,
  rows: Array<{ turnId: number; ts: number; input: number; output: number; cached?: number; calls?: number }>,
): void {
  const dir = join(state.dir, 'messages');
  mkdirSync(dir, { recursive: true });
  const messages = rows.map((r) => ({
    kind: 'turn_end',
    id: `t${r.turnId}`,
    turnId: r.turnId,
    stopReason: 'ok',
    createdAt: r.ts,
    usage: { inputTokens: r.input, outputTokens: r.output, cachedInputTokens: r.cached ?? 0, apiCalls: r.calls ?? 1 },
    modelId: 'deepseek-chat',
  }));
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(messages), 'utf8');
}

const persistCache = (sm: SessionManager): Promise<void> =>
  (sm as unknown as { persistUsageRowCacheNow(): Promise<void> }).persistUsageRowCacheNow();

function readCache(): {
  version: number;
  entries: Record<string, { mtimeMs: number; gen?: string; stamp?: string; diskStamp?: string; resident?: boolean; rows: unknown[] }>;
} {
  return JSON.parse(readFileSync(join(state.dir, 'usage-row-cache.json'), 'utf8')) as ReturnType<typeof readCache>;
}

const isResident = (sm: SessionManager, id: string): boolean =>
  (sm as unknown as { messageStore: { isResident(s: string): boolean } }).messageStore.isResident(id);

const dayStart = (ts: number): number => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

describe('usageRowCache 新鲜度（跨进程代际）', () => {
  it('★ 重启后驻留分支不得命中上一进程的 r0 条目：当天回合必须计入', async () => {
    const now = Date.now();
    const yesterday = now - 26 * HOUR;
    const today = dayStart(now) + 1_000;
    // 进程 A：只有昨天的回合 —— 算出并持久化条目（会话此刻零变更 ⇒ rev=0）。
    writeMessages('s1', [{ turnId: 1, ts: yesterday, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    expect(sm1.usageStats({ startTs: now - 48 * HOUR, endTs: now }).totals.inputTokens).toBe(1_000);
    await persistCache(sm1);
    const entry = readCache().entries['s1']!;
    expect(entry).toMatchObject({ stamp: 'r0', resident: true }); // 复现前提：重启后必然撞 r0

    // 重启前该会话又落了**当天**的新回合（消息文件内容随之变化）。
    writeMessages('s1', [
      { turnId: 1, ts: yesterday, input: 1_000, output: 10 },
      { turnId: 2, ts: today, input: 5_000, output: 20, calls: 3 },
    ]);

    // 进程 B：新实例读同一份持久化缓存；会话被打开（驻留、rev 归零）后查「当天」。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    sm2.getMessages('s1');
    const stats = sm2.usageStats({ startTs: dayStart(now), endTs: now + HOUR });
    // 旧实现：命中 r0 旧行（只有昨天那条，被当天窗口滤掉）→ 0，当天数据整段缺失。
    expect(stats.totals.inputTokens).toBe(5_000);
    expect(stats.totals.requests).toBe(3);
  });

  it('★ 陈旧条目的 mtimeMs 不得让「当天」查询跳过该会话（时间短路必须取当下真值）', async () => {
    const realNow = Date.now();
    const yesterday = realNow - 26 * HOUR;
    const todayTs = Math.max(dayStart(realNow) + 1_000, realNow - HOUR);
    vi.useFakeTimers();
    vi.setSystemTime(yesterday); // 进程 A 活在「昨天」
    writeMessages('s1', [{ turnId: 1, ts: yesterday, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    expect(sm1.usageStats({ startTs: yesterday - HOUR, endTs: yesterday + HOUR }).totals.inputTokens).toBe(1_000);
    await persistCache(sm1);
    const entry = readCache().entries['s1']!;
    expect(entry.mtimeMs).toBeLessThan(dayStart(realNow)); // 复现前提：条目 mtime 停在昨天

    // 今天：该会话又落了新回合（消息文件内容变 → 条目的磁盘戳失效）。
    vi.setSystemTime(realNow);
    writeMessages('s1', [
      { turnId: 1, ts: yesterday, input: 1_000, output: 10 },
      { turnId: 2, ts: todayTs, input: 5_000, output: 20, calls: 3 },
    ]);

    // 进程 B（今天）：新实例读同一份缓存，查「当天」。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    const stats = sm2.usageStats({ startTs: dayStart(realNow), endTs: realNow + HOUR });
    // 旧实现：信陈旧条目的 mtimeMs（昨天）→ 整会话 continue → 当天 0，且永不重算。
    expect(stats.totals.inputTokens).toBe(5_000);
    expect(stats.totals.requests).toBe(3);
  });

  it('冷态条目内容未变时仍直接命中（重启后不重算、不把会话拉进内存）', async () => {
    const now = Date.now();
    writeMessages('s1', [{ turnId: 1, ts: now - HOUR, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    sm1.usageStats({ startTs: now - 2 * HOUR, endTs: now });
    await persistCache(sm1);

    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    expect(sm2.usageStats({ startTs: now - 2 * HOUR, endTs: now }).totals.inputTokens).toBe(1_000);
    // 命中 = 没有走加载路径（磁盘戳是内容戳，跨进程仍然有效）。
    expect(isResident(sm2, 's1')).toBe(false);
  });
});
