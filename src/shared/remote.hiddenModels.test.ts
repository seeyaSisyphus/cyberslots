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
  hiddenModelsDeltaWrite,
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

  it('上限截断（防病态载荷把 settings.json 灌爆）且优先保留本次新增', () => {
    const many = Array.from({ length: 30 }, (_, i) => `m${i}`);
    expect(mergeHiddenModelsDelta([], { add: many }, 10)).toHaveLength(10);
    const full = Array.from({ length: 10 }, (_, i) => `old${i}`);
    const capped = mergeHiddenModelsDelta(full, { add: ['new/x'] }, 10);
    expect(capped).toHaveLength(10);
    expect(capped).toContain('new/x');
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
  it('形状非法（null / 字符串 add / 非字符串元素）抛错且不合并', () => {
    for (const bad of [null, 'x', [], { add: 'abc' }, { remove: [1] }, { add: [null] }]) {
      expect(() =>
        resolveHiddenModelsDeltaPatch(
          { kimiHiddenModels: ['keep/x'] },
          { kimiHiddenModelsDelta: bad as never },
        ),
      ).toThrow(/Invalid hidden models delta/);
    }
  });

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

  it('退役 id 的 delta 键（ompRpcHiddenModelsDelta）被承认并剥离，合并结果落当前键', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['keep/me'] },
      { ompRpcHiddenModelsDelta: { add: ['legacy/z'] } },
    );
    expect('ompRpcHiddenModelsDelta' in out).toBe(false);
    expect('ompHiddenModelsDelta' in out).toBe(false);
    expect(out.ompHiddenModels).toEqual(['keep/me', 'legacy/z']);
    expect('opencodeHiddenModels' in out).toBe(false);
  });

  it('整表黑名单字段被剥离，不能绕过 delta 覆盖权威值', () => {
    const direct = resolveHiddenModelsDeltaPatch(
      { kimiHiddenModels: ['keep/x'] },
      { kimiHiddenModels: ['replace/all'] },
    );
    expect('kimiHiddenModels' in direct).toBe(false);

    const withDelta = resolveHiddenModelsDeltaPatch(
      { kimiHiddenModels: ['keep/x'] },
      { kimiHiddenModels: ['replace/all'], kimiHiddenModelsDelta: { add: ['new/y'] } },
    );
    expect(withDelta.kimiHiddenModels).toEqual(['keep/x', 'new/y']);

    const legacyWhole = resolveHiddenModelsDeltaPatch(
      { ompHiddenModels: ['keep/x'] },
      { ompRpcHiddenModels: ['replace/all'] },
    );
    expect('ompRpcHiddenModels' in legacyWhole).toBe(false);
    expect('ompHiddenModels' in legacyWhole).toBe(false);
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

/** omp 黑名单：同一根 `ompHiddenModelsDelta` 穿过 `hiddenModelsChanged` /
 *  `HiddenModelsDeltaPatch` / `resolveHiddenModelsDeltaPatch` 三处硬编码 ——
 *  漏一处的失败模式是静默的：要么目录缓存不失效/不重推（点了没反应），
 *  要么命令键残留落进 settings.json（污染持久化）。 */
describe('omp 黑名单', () => {
  it('hiddenModelsChanged 认第三键：只改 omp 也算变（否则缓存不失效、runtime 不重推）', () => {
    expect(hiddenModelsChanged({ ompHiddenModels: [] }, { ompHiddenModels: ['p/x'] })).toBe(true);
    expect(hiddenModelsChanged({ ompHiddenModels: ['p/x'] }, { ompHiddenModels: ['p/x'] })).toBe(false);
    // 集合语义：顺序无意义。
    expect(hiddenModelsChanged({ ompHiddenModels: ['a', 'b'] }, { ompHiddenModels: ['b', 'a'] })).toBe(false);
    // `undefined` 与 `[]` 等价（旧存档 = 空集，不该触发无谓重推）。
    expect(hiddenModelsChanged({}, { ompHiddenModels: [] })).toBe(false);
  });

  it('★ ompHiddenModelsDelta 必须被剥离，且对 before（权威值）合并', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { ompHiddenModels: ['other/x'] },
      { ompHiddenModelsDelta: { add: ['own/y'] }, themeMode: 'dark' },
    );
    expect('ompHiddenModelsDelta' in out, '命令字段绝不能出现在结果里').toBe(false);
    expect(out.ompHiddenModels).toEqual(['other/x', 'own/y']);
    expect(out.themeMode).toBe('dark');
  });

  it('★ 两栏互不干扰：改 omp 不碰 opencode', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['rpc/z'] },
      { ompHiddenModelsDelta: { remove: ['rpc/z'] } },
    );
    // 删空如实落 `[]`（两态语义）。
    expect(out.ompHiddenModels).toEqual([]);
    // opencode 栏**不出现在结果里**（未提供 = 保留旧值），一个字节都没被碰。
    expect('opencodeHiddenModels' in out).toBe(false);
  });
});

const NEW_VISIBILITY_CASES = [
  { engine: 'kimi', field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
  { engine: 'dsh', field: 'dshHiddenModels', deltaField: 'dshHiddenModelsDelta' },
  { engine: 'codex', field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
  { engine: 'antigravity', field: 'antigravityHiddenModels', deltaField: 'antigravityHiddenModelsDelta' },
] as const;

describe('Kimi Code / DSH / Codex / Antigravity 黑名单（manifest 表驱动）', () => {
  it.each(NEW_VISIBILITY_CASES)('$engine：delta 构造、权威合并、剥离与变更检测同链成立', ({ field, deltaField }) => {
    const patch = hiddenModelsDeltaWrite(deltaField, { add: ['new/y'] });
    expect(patch).toEqual({ [deltaField]: { add: ['new/y'] } });

    const before = { [field]: ['keep/x'] };
    const out = resolveHiddenModelsDeltaPatch(before, patch);
    expect(out[field]).toEqual(['keep/x', 'new/y']);
    expect(deltaField in out).toBe(false);
    expect(hiddenModelsChanged(before, { [field]: ['keep/x', 'new/y'] })).toBe(true);
    expect(hiddenModelsChanged(before, { [field]: ['keep/x'] })).toBe(false);

    const cleared = resolveHiddenModelsDeltaPatch(out, hiddenModelsDeltaWrite(deltaField, { remove: ['keep/x', 'new/y'] }));
    expect(cleared[field]).toEqual([]);
  });
});

describe('pi 黑名单', () => {
  it('hiddenModelsChanged 认 piHiddenModels：只改 pi 也算变，顺序无关，undefined 与 [] 等价', () => {
    expect(hiddenModelsChanged({ piHiddenModels: [] }, { piHiddenModels: ['p/x'] })).toBe(true);
    expect(hiddenModelsChanged({ piHiddenModels: ['p/x'] }, { piHiddenModels: ['p/x'] })).toBe(false);
    expect(hiddenModelsChanged({ piHiddenModels: ['a', 'b'] }, { piHiddenModels: ['b', 'a'] })).toBe(false);
    expect(hiddenModelsChanged({}, { piHiddenModels: [] })).toBe(false);
  });

  it('★ piHiddenModelsDelta 必须被剥离，且对 before 权威值合并，删空落 []', () => {
    const out = resolveHiddenModelsDeltaPatch(
      { piHiddenModels: ['other/x'] },
      { piHiddenModelsDelta: { add: ['own/y'] }, themeMode: 'dark' },
    );
    expect('piHiddenModelsDelta' in out, '命令字段绝不能出现在结果里').toBe(false);
    expect(out.piHiddenModels).toEqual(['other/x', 'own/y']);
    expect(out.themeMode).toBe('dark');

    const cleared = resolveHiddenModelsDeltaPatch(
      { opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['omp/y'], piHiddenModels: ['pi/z'] },
      { piHiddenModelsDelta: { remove: ['pi/z'] } },
    );
    expect(cleared.piHiddenModels).toEqual([]);
    expect('opencodeHiddenModels' in cleared).toBe(false);
    expect('ompHiddenModels' in cleared).toBe(false);
  });
});
