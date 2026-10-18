/**
 * 模型展示黑名单的跨端同步语义（`@shared/remote`）。
 *
 * 这组用例守的是**不丢更新**这条性质，而它无法靠「比对两端快照」发现：
 * 主进程是权威、两端都忠实投影它 —— 丢失发生后两端会**一致地**显示错误结果。
 * 故断言一律打在「合并结果 / 变更判定」这些**载荷级**事实上。
 */

import { describe, expect, it } from 'vitest';

import {
  hiddenModelsChanged,
  hiddenModelsDeltaForToggle,
  mergeHiddenModelsDelta,
  resolveHiddenModelsDeltaPatch,
} from './remote';

describe('mergeHiddenModelsDelta — 逐 slug 增量合并', () => {
  it('add 只追加，保留当前值里未被触碰的 slug（这是「不丢更新」的核心）', () => {
    // 场景：另一台设备（或桌面）此前已隐藏 a/x，本端此刻只点了 b/y。
    // 增量合并下 a/x 必须原样保留 —— 整表写入会把它抹掉。
    expect(mergeHiddenModelsDelta(['a/x'], { add: ['b/y'] })).toEqual(['a/x', 'b/y']);
  });

  it('remove 能真的删除（黑名单是两态：删得掉才谈得上「取消隐藏」）', () => {
    expect(mergeHiddenModelsDelta(['a/x', 'b/y'], { remove: ['a/x'] })).toEqual(['b/y']);
  });

  it('删空如实返回 []，不收敛成 undefined', () => {
    // `[]` 与 `undefined` 语义不同：「一个都不隐藏」≠「未配置」。
    // 收敛成 undefined 会让「全部显示」在 SettingsStore.set 的展开里被当成
    // 「未提供」而保留旧值 —— 用户点了、界面回弹、黑名单一个没少。
    const out = mergeHiddenModelsDelta(['a/x'], { remove: ['a/x'] });
    expect(out).toEqual([]);
    expect(out).not.toBeUndefined();
  });

  it('同一次同时给 add 与 remove 时 remove 优先（幂等重放不会自相矛盾）', () => {
    expect(mergeHiddenModelsDelta(['a/x'], { add: ['a/x', 'b/y'], remove: ['a/x'] })).toEqual(['b/y']);
  });

  it('去重、丢空串、丢非字符串（脏载荷不污染持久化）', () => {
    expect(mergeHiddenModelsDelta([], { add: ['a', 'a', '', 'b'] })).toEqual(['a', 'b']);
    expect(mergeHiddenModelsDelta(['a'], { add: [42, null, 'a'] as unknown as string[] })).toEqual(['a']);
  });

  it('当前值缺省（旧存档）等价于空集', () => {
    expect(mergeHiddenModelsDelta(undefined, { add: ['a'] })).toEqual(['a']);
    expect(mergeHiddenModelsDelta(undefined, { remove: ['a'] })).toEqual([]);
  });

  it('上限截断（防病态载荷把 settings.json 灌爆）', () => {
    const many = Array.from({ length: 30 }, (_, i) => `m${i}`);
    expect(mergeHiddenModelsDelta([], { add: many }, 10)).toHaveLength(10);
  });
});

describe('hiddenModelsDeltaForToggle — 单行开关的增量拼装', () => {
  it('当前已隐藏 → remove（用户要的是「显示」）', () => {
    expect(hiddenModelsDeltaForToggle('a/x', true)).toEqual({ remove: ['a/x'] });
  });

  it('当前未隐藏 → add（用户要的是「隐藏」）', () => {
    expect(hiddenModelsDeltaForToggle('a/x', false)).toEqual({ add: ['a/x'] });
  });
});

describe('hiddenModelsChanged — 副作用触发判定', () => {
  it('内容真的变了 → true', () => {
    expect(hiddenModelsChanged({ opencodeHiddenModels: ['a'] }, { opencodeHiddenModels: ['a', 'b'] })).toBe(true);
    expect(hiddenModelsChanged({ ompHiddenModels: ['a'] }, { ompHiddenModels: [] })).toBe(true);
  });

  it('同一集合但顺序不同 → false（顺序无意义，不该触发几十个会话的整份 runtime 重推）', () => {
    expect(hiddenModelsChanged({ opencodeHiddenModels: ['a', 'b'] }, { opencodeHiddenModels: ['b', 'a'] })).toBe(false);
  });

  it('undefined 与 [] 等价（都表示「一个都没隐藏」）→ false', () => {
    // migrate() 会把旧存档回填成 []，而内存态可能是 undefined；
    // 二者语义相同，按「不等」处理会每次写设置都白推一轮。
    expect(hiddenModelsChanged({ opencodeHiddenModels: undefined }, { opencodeHiddenModels: [] })).toBe(false);
  });

  it('只改 omp 也判为变（两个引擎各自独立）', () => {
    expect(hiddenModelsChanged({ opencodeHiddenModels: ['a'] }, { opencodeHiddenModels: ['a'], ompHiddenModels: ['b'] })).toBe(true);
  });

  it('无变化 → false', () => {
    expect(hiddenModelsChanged({}, {})).toBe(false);
    expect(hiddenModelsChanged({ opencodeHiddenModels: [] }, { opencodeHiddenModels: [] })).toBe(false);
  });
});

/**
 * `resolveHiddenModelsDeltaPatch` —— 两条写入路径（桌面 IPC.settingsSet / 手机
 * settings.update）**共用**的收口：命令字段落成最终数组并剥离，绝不落盘。
 *
 * 这组用例是「delta 键漏进 settings.json」的唯一机器化守卫：`SettingsStore.set` 是
 * `{...get(), ...clean}` 展开，残留的 `*Delta` 键会被当成设置项持久化。
 */
describe('resolveHiddenModelsDeltaPatch — 命令字段落盘收口', () => {
  it('★ delta 键**必须被剥离**（否则会当设置项写进 settings.json）', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['keep/me'] },
      { opencodeHiddenModelsDelta: { add: ['new/one'] }, themeMode: 'dark' },
    );
    expect('opencodeHiddenModelsDelta' in out, '命令字段绝不能出现在结果里').toBe(false);
    expect('ompHiddenModelsDelta' in out).toBe(false);
    // 合并成最终数组（对权威当前值）。
    expect(out.opencodeHiddenModels).toEqual(['keep/me', 'new/one']);
    // 其余设置字段原样透传。
    expect(out.themeMode).toBe('dark');
  });

  it('★ 合并基准是传入的 before（权威当前值），不是任何端侧快照', () => {
    // 对端已隐藏 other/x；本端只点 own/y —— other/x 必须活下来。
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['other/x'] },
      { opencodeHiddenModelsDelta: { add: ['own/y'] } },
    );
    expect(out.opencodeHiddenModels).toEqual(['other/x', 'own/y']);
  });

  it('未携带 delta → 该字段不出现在结果里（保持「未提供 = 保留旧值」）', () => {
    const out = resolveHiddenModelsDeltaPatch({ opencodeHiddenModels: ['keep/me'] }, { themeMode: 'light' });
    expect('opencodeHiddenModels' in out).toBe(false);
    expect(out.themeMode).toBe('light');
  });

  it('omp 与 opencode 互不干扰', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['omp/y'] },
      { ompHiddenModelsDelta: { add: ['omp/z'] } },
    );
    expect(out.ompHiddenModels).toEqual(['omp/y', 'omp/z']);
    expect('opencodeHiddenModels' in out).toBe(false);
  });

  it('删空如实落 []（不是 undefined），保证「全部显示」真的生效', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['only/one'] },
      { opencodeHiddenModelsDelta: { remove: ['only/one'] } },
    );
    expect(out.opencodeHiddenModels).toEqual([]);
    expect(out.opencodeHiddenModels).not.toBeUndefined();
  });
});

/** omp-rpc 的第三栏（2026-10-17）：与 omp **各自独立、互不套用**的黑名单。
 *
 *  同一根 `ompRpcHiddenModelsDelta` 穿过 `hiddenModelsChanged` /
 *  `HiddenModelsDeltaPatch` / `resolveHiddenModelsDeltaPatch` 三处硬编码 ——
 *  漏一处的失败模式是静默的：要么目录缓存不失效/不重推（点了没反应），
 *  要么命令键残留落进 settings.json（污染持久化）。 */
describe('omp-rpc 黑名单（第三栏，与 omp 互不套用）', () => {
  it('hiddenModelsChanged 认第三键：只改 omp-rpc 也算变（否则缓存不失效、runtime 不重推）', () => {
    expect(hiddenModelsChanged({ ompRpcHiddenModels: [] }, { ompRpcHiddenModels: ['p/x'] })).toBe(true);
    expect(hiddenModelsChanged({ ompRpcHiddenModels: ['p/x'] }, { ompRpcHiddenModels: ['p/x'] })).toBe(false);
    // 集合语义：顺序无意义。
    expect(hiddenModelsChanged({ ompRpcHiddenModels: ['a', 'b'] }, { ompRpcHiddenModels: ['b', 'a'] })).toBe(false);
    // `undefined` 与 `[]` 等价（旧存档 = 空集，不该触发无谓重推）。
    expect(hiddenModelsChanged({}, { ompRpcHiddenModels: [] })).toBe(false);
  });

  it('★ ompRpcHiddenModelsDelta 必须被剥离，且对 before（权威值）合并', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { ompRpcHiddenModels: ['other/x'] },
      { ompRpcHiddenModelsDelta: { add: ['own/y'] }, themeMode: 'dark' },
    );
    expect('ompRpcHiddenModelsDelta' in out, '命令字段绝不能出现在结果里').toBe(false);
    expect(out.ompRpcHiddenModels).toEqual(['other/x', 'own/y']);
    expect(out.themeMode).toBe('dark');
  });

  it('★ 三引擎互不干扰：改 omp-rpc 不碰 omp / opencode 两栏', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['omp/y'], ompRpcHiddenModels: ['rpc/z'] },
      { ompRpcHiddenModelsDelta: { remove: ['rpc/z'] } },
    );
    // 删空如实落 `[]`（两态语义）。
    expect(out.ompRpcHiddenModels).toEqual([]);
    // 另两栏**不出现在结果里**（未提供 = 保留旧值），一个字节都没被碰。
    expect('ompHiddenModels' in out).toBe(false);
    expect('opencodeHiddenModels' in out).toBe(false);
  });
});
