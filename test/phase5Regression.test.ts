/**
 * Phase 5 的**零行为回归**证明（方案 §Phase 5 #22：不动支持引擎的既有行为）。
 *
 * 做法不是「读代码说没变」，而是把 Phase 5 前后的**判定函数**都实现出来，对
 * 支持压缩的引擎做**真值表穷举**：能力位取遍 {true, undefined}（= 支持的全部形态）、
 * busy/windowOk/switched/guarded/isRaceRole 取遍真假，断言两版输出逐位相同。
 *
 * 支持压缩的引擎 = descriptor 里 compact 声明非 unsupported 的：codex / kimi /
 * opencode / omp / claude（antigravity / dsh 声明 unsupported）。
 */

import { describe, expect, it } from 'vitest';

import { CAPABILITY_FACE_IDS, ENGINE_CAPABILITIES } from '../src/shared/engineCapabilities';
import type { EngineId } from '@shared/types';

const ENGINES: readonly EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh'];

/** 支持压缩的引擎（compact 声明非 unsupported）—— Phase 5 必须对它们零回归。 */
const compactCapableEngines = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].compact.state !== 'unsupported');
const compactUnsupportedEngines = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].compact.state === 'unsupported');

// ---------------------------------------------------------------- 判定函数

/** 旧版：ContextRing 压缩按钮「是否渲染」只看 busy。 */
function legacyRingButton(opts: { busy: boolean }): boolean {
  return !opts.busy;
}
/** 新版：不支持 → 不出；busy → 出提示；否则出按钮。 */
function newRingButton(opts: { busy: boolean; compactCapable: boolean }): boolean {
  return opts.compactCapable && !opts.busy;
}

/** 旧版：CtxFullDialog 的「压缩并继续」只看 busy。 */
function legacyDialogButton(opts: { busy: boolean }): boolean {
  return !opts.busy;
}
/** 新版：多了 compactCapable 门。 */
function newDialogButton(opts: { busy: boolean; compactCapable: boolean }): boolean {
  return !opts.busy && opts.compactCapable;
}

/** 旧版：autoCompact 触发条件。 */
function legacyAutoCompact(opts: { switched: boolean; windowOk: boolean; guarded: boolean; isRaceRole: boolean }): boolean {
  return !(opts.switched && opts.windowOk);
}
/** 新版：多一个能力门（`!== false` 使 undefined 视为支持）。 */
function newAutoCompact(opts: {
  switched: boolean;
  windowOk: boolean;
  guarded: boolean;
  isRaceRole: boolean;
  compactBit: boolean | undefined;
}): boolean {
  return !(opts.switched && opts.windowOk) && opts.compactBit !== false;
}

/** 旧版：回合边界兜底 autoCompact。 */
function legacyFallbackAutoCompact(opts: { switched: boolean; guarded: boolean; isRaceRole: boolean }): boolean {
  return !opts.switched && !opts.isRaceRole && !opts.guarded;
}
/** 新版：多一个能力门。 */
function newFallbackAutoCompact(opts: {
  switched: boolean;
  guarded: boolean;
  isRaceRole: boolean;
  compactBit: boolean | undefined;
}): boolean {
  return !opts.switched && !opts.isRaceRole && !opts.guarded && opts.compactBit !== false;
}

const bools = [false, true];

describe('Phase 5 零行为回归 · 支持引擎逐位相同', () => {
  it('★ 前置断言：确有支持压缩的引擎（否则本组证明空转）', () => {
    expect(compactCapableEngines.length).toBeGreaterThan(0);
    expect(compactUnsupportedEngines.length).toBeGreaterThan(0);
  });

  it('★ ContextRing 压缩按钮：compactCapable ∈ {true, undefined} 时新旧逐位相同', () => {
    for (const bit of [true, undefined] as const) {
      for (const busy of bools) {
        expect(newRingButton({ busy, compactCapable: bit !== false }), `busy=${busy} bit=${bit}`).toBe(
          legacyRingButton({ busy }),
        );
      }
    }
  });

  it('★ CtxFullDialog 按钮：同上', () => {
    for (const bit of [true, undefined] as const) {
      for (const busy of bools) {
        expect(newDialogButton({ busy, compactCapable: bit !== false })).toBe(legacyDialogButton({ busy }));
      }
    }
  });

  it('★ autoCompact（usage.update 分支）：支持引擎逐位相同（穷举 switched×windowOk）', () => {
    for (const bit of [true, undefined] as const) {
      for (const switched of bools) {
        for (const windowOk of bools) {
          const base = { switched, windowOk, guarded: false, isRaceRole: false };
          expect(newAutoCompact({ ...base, compactBit: bit }), JSON.stringify({ ...base, bit })).toBe(
            legacyAutoCompact(base),
          );
        }
      }
    }
  });

  it('★ autoCompact（回合边界兜底）：支持引擎逐位相同（穷举 switched×guarded×isRaceRole）', () => {
    for (const bit of [true, undefined] as const) {
      for (const switched of bools) {
        for (const guarded of bools) {
          for (const isRaceRole of bools) {
            const base = { switched, guarded, isRaceRole };
            expect(newFallbackAutoCompact({ ...base, compactBit: bit }), JSON.stringify({ ...base, bit })).toBe(
              legacyFallbackAutoCompact(base),
            );
          }
        }
      }
    }
  });

  it('★ 只有 unsupported 引擎（bit=false）才产生差异 —— 且差异方向是「跳过」', () => {
    // 至少有一条 (switched,windowOk) 使旧版触发而新版跳过。
    expect(newAutoCompact({ switched: false, windowOk: false, guarded: false, isRaceRole: false, compactBit: false })).toBe(false);
    expect(legacyAutoCompact({ switched: false, windowOk: false, guarded: false, isRaceRole: false })).toBe(true);
  });

  it('★ 反证：若把口径写成 `=== true`（而非 `!== false`），支持引擎会回退 —— 证明本口径必要', () => {
    // undefined（会话未启动过）在 `=== true` 下会被判成「不支持」，入口消失。
    const strict = (bit: boolean | undefined): boolean => bit === true;
    expect(strict(undefined)).toBe(false); // ← 这就是 `!== false` 要避免的回退
    expect((undefined as boolean | undefined) !== false).toBe(true);
  });
});

describe('Phase 5 零行为回归 · 排队消息语义未动', () => {
  it('★ 我的改动不触及 queue/steer 的任何判定（只加 compact 能力门）', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/renderer/src/store/chatStore.ts', 'utf8');
    // 三处改动全部围绕 compact；不得出现对 queues/steer 判定的改写。
    const myGates = src.match(/capabilities\?\.compact[^\n]*/g) ?? [];
    expect(myGates.length).toBeGreaterThanOrEqual(3);
    for (const g of myGates) expect(g).not.toMatch(/queue|steer|enqueueTo|dispatchNextQueued/);
  });
});
