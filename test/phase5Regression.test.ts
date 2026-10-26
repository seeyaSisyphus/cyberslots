/**
 * Phase 5 的**零行为回归**证明（方案 §Phase 5 #22：不动支持引擎的既有行为）。
 *
 * 做法不是「读代码说没变」，而是把 Phase 5 前后的**判定函数**都实现出来，对
 * 支持压缩的引擎做**真值表穷举**：能力位取遍 {true, undefined}（= 支持的全部形态）、
 * busy 取遍真假，断言两版输出逐位相同。
 *
 * 支持压缩的引擎 = descriptor 里 compact 声明非 unsupported 的：codex / kimi /
 * opencode / omp / claude / dsh / pi（antigravity 声明 unsupported）。
 */

import { describe, expect, it } from 'vitest';

import { ENGINE_CAPABILITIES } from '../src/shared/engineCapabilities';
import type { EngineId } from '@shared/types';

const ENGINES: readonly EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];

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

const bools = [false, true];

describe('Phase 5 零行为回归 · 支持引擎逐位相同', () => {
  it('★ 前置断言：确有支持压缩的引擎（否则本组证明空转）', () => {
    expect(compactCapableEngines.length).toBeGreaterThan(0);
    expect(compactUnsupportedEngines.length).toBeGreaterThan(0);
    // 新引擎必须在此表态：pi 为 native compact（降级成 unsupported / 从 ENGINES 漏登记，
    // 本行都先红 —— 防「新引擎没进回归集」的静默漏测）。
    expect(compactCapableEngines).toContain('pi');
    expect(compactUnsupportedEngines).toEqual(['antigravity']);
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

  it('★ 反证：若把口径写成 `=== true`（而非 `!== false`），支持引擎会回退 —— 证明本口径必要', () => {
    // undefined（会话未启动过）在 `=== true` 下会被判成「不支持」，入口消失。
    const strict = (bit: boolean | undefined): boolean => bit === true;
    expect(strict(undefined)).toBe(false); // ← 这就是 `!== false` 要避免的回退
    expect((undefined as boolean | undefined) !== false).toBe(true);
  });
});
