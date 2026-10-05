/**
 * opencode 回归期坏上下文水位的加载期收敛测试。
 *
 * 事故（2026-10-03）：opencode v2 适配器（提交 60f389c37）把引擎的**会话生命周期
 * 累计计费 tokens** 当成「当前上下文水位」，写进了 `turn_end.usage.contextUsed`
 * （实测 15.5M~45.1M，而窗口仅 1M）。该值经 `usageSeedFromMessages` 尾扫会被当种子
 * 贴回上下文环 → 「上下文占用 45.15M 已超出当前模型窗口 1M」假超窗。
 *
 * 契约：历史坏值由 `reconcilePersistedMessages` 在加载期**按引擎定点 + 双条件**
 * 幂等剥离（只清 `contextUsed`/`contextMax`，不落公告，契约 210/306）；合法值与
 * 其他引擎一律不动。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineAdapter } from './EngineAdapter';
import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

function writeMessages(id: string, messages: unknown[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ctxused-heal-'));
  dirs.push(state.dir);
});

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionMeta;
}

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

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine),
    adapter: { dispose: async () => undefined } as unknown as EngineAdapter,
    adapterLastUsedAt: Date.now(),
  });
}

function turnEnd(id: string, turnId: number, contextUsed: number, contextMax: number, engine?: EngineId): unknown {
  return {
    kind: 'turn_end',
    id,
    turnId,
    stopReason: 'end_turn',
    ...(engine ? { engine } : {}),
    usage: { contextUsed, contextMax },
    createdAt: turnId,
  };
}

/** 取某条消息的 usage（判据断言用）。 */
function usageOf(out: readonly { id: string }[], id: string): { contextUsed?: number; contextMax?: number } | undefined {
  return (out.find((m) => m.id === id) as unknown as { usage?: { contextUsed?: number; contextMax?: number } })?.usage;
}

describe('opencode 坏上下文水位加载期收敛（reconcilePersistedMessages）', () => {
  it('★ 事故值 45,154,230（窗口 1M）在加载时被清（contextUsed 与 contextMax 一并清）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode');
    writeMessages('s1', [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 },
      turnEnd('te1', 1, 45_154_230, 1_048_576, 'opencode'),
    ]);

    const out = sm.getMessages('s1');
    const u = usageOf(out, 'te1');
    expect(u?.contextUsed).toBeUndefined();
    expect(u?.contextMax).toBeUndefined();
  });

  it('★ 幂等：收敛后再跑一次无变化', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode');
    writeMessages('s1', [turnEnd('te1', 1, 16_966_773, 1_048_576, 'opencode')]);

    const first = sm.getMessages('s1');
    expect(usageOf(first, 'te1')?.contextUsed).toBeUndefined();
    // 二次读取（走同一收敛路径）应稳定。
    const second = sm.getMessages('s1');
    expect(usageOf(second, 'te1')?.contextUsed).toBeUndefined();
  });

  it('★ 不误伤：合法值（370k / 1M）原样保留', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode');
    writeMessages('s1', [turnEnd('te1', 1, 370_000, 1_048_576, 'opencode')]);

    const out = sm.getMessages('s1');
    expect(usageOf(out, 'te1')?.contextUsed).toBe(370_000);
  });

  it('★ 引擎定点：非 opencode 引擎的巨值不被清（避免误伤其他引擎口径）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    // 构造一个「若判据不看引擎就会被清」的值。
    writeMessages('s1', [turnEnd('te1', 1, 16_966_773, 1_048_576, 'codex')]);

    const out = sm.getMessages('s1');
    expect(usageOf(out, 'te1')?.contextUsed).toBe(16_966_773);
  });

  it('★ 双条件：合法「模型切换瞬态」1.42×（283,753 / 200,000）保留', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'opencode');
    writeMessages('s1', [turnEnd('te1', 1, 283_753, 200_000, 'opencode')]);

    const out = sm.getMessages('s1');
    expect(usageOf(out, 'te1')?.contextUsed).toBe(283_753);
  });
});

describe('坏上下文水位读侧过滤（rowSegments → 费率分档）', () => {
  type Seg = { model: string; display: string; contextUsed?: number };

  /** 直调私有静态 `rowSegments`（费率分档的段级入口）。 */
  function segsOf(row: {
    ts: number;
    calls: number;
    input: number;
    output: number;
    cached: number;
    contextUsed?: number;
    model: string;
    display?: string;
  }): Seg[] {
    return (
      SessionManager as unknown as { rowSegments: (r: unknown) => Seg[] }
    ).rowSegments(row);
  }

  it('★ 坏值（45,154,230）读侧被清为 undefined → 分档回退基准档（不再按 45M 选档）', () => {
    const segs = segsOf({
      ts: 1,
      calls: 1,
      input: 1000,
      output: 100,
      cached: 0,
      contextUsed: 45_154_230,
      model: 'minimax-m3',
    });
    expect(segs[0]!.contextUsed).toBeUndefined();
  });

  it('★ 中间污染值（700k，未越 3M 绝对地板）**仍按原值**进分档（判据是引擎定点，不是纯比例）', () => {
    // 700k < 3M → 绝对值地板拦不住 → 保留原值（分档照常）。
    // 这条锁定「绝对地板」的存在：若把判据改成纯 `used>size` 会误伤合法瞬态。
    const segs = segsOf({
      ts: 1,
      calls: 1,
      input: 1000,
      output: 100,
      cached: 0,
      contextUsed: 700_000,
      model: 'minimax-m3',
    });
    expect(segs[0]!.contextUsed).toBe(700_000);
  });

  it('★ 合法值（370k）原样保留', () => {
    const segs = segsOf({
      ts: 1,
      calls: 1,
      input: 1000,
      output: 100,
      cached: 0,
      contextUsed: 370_000,
      model: 'minimax-m3',
    });
    expect(segs[0]!.contextUsed).toBe(370_000);
  });
});
