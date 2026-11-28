/**
 * 三态能力契约（`@shared/engineCapabilities`）的类型层与运行时自检。
 *
 * 覆盖四类断言：
 *   ① **快照对账**（Phase 2 验收 #3）：`projectSessionCapabilities` 与换源前的
 *      `!!adapter.x` 推导**逐字段相等**（8 引擎 × 8 位）；版本门场景下正确向下修正。
 *   ② **双向一致性自检**（Phase 2 #10）：声明 ↔ 实况矛盾、emulated 三件套、
 *      unsupported 理由质量与 UI 收敛、native 锚点存在且未 skip。
 *   ③ **编译期穷举的机制证明**（Phase 3 #16 的运行时半边）：面数 = 声明位数；
 *      每个引擎每面都有格子（漏格 = `FACE_MISSING`）。
 *   ④ **负样本**（验收 #4）：占位语理由、缺 via/锚点、死字段消费点。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CAPABILITY_FACE_IDS,
  CAPABILITY_FACE_META,
  AGENT_PRESET_ENGINES,
  ENGINE_CAPABILITIES,
  FACE_ADAPTER_MEMBER,
  SNAPSHOT_BIT_FACE,
  SUBAGENT_CARD_FIELD_IDS,
  SUBAGENT_CARD_FIELDS,
  SUBAGENT_STATS_CAPABILITIES,
  SUBAGENT_STATS_FIELD_IDS,
  anchorExists,
  capabilityOf,
  checkCapabilityConsistency,
  engineSupportsAgentPreset,
  engineSupportsGoalLiveEdit,
  projectSessionCapabilities,
  weakCapabilityReason,
  type CapabilityFaceId,
  type CapabilitySnapshotBits,
  type SubagentStatsMemberDeclaration,
  type UnsupportedCause,
} from '@shared/engineCapabilities';
import type { TaskCardSettledStats } from '@shared/taskCardViewModel';
import type { FacetedEngineAdapter } from '../../src/main/engine/EngineAdapter';
import type { EngineId } from '@shared/types';

import { buildStubAdapters } from './stubAdapters';

const ROOT = process.cwd();
const readSource = (rel: string): string | undefined => {
  try {
    return readFileSync(join(ROOT, rel), 'utf8');
  } catch {
    return undefined;
  }
};

/** 能力表的引擎键集 = `EngineId`（`omp` 已是其成员，见 `@shared/engineCapabilities`
 *  的 `CapabilityEngineId` 说明）。
 *
 *  **派生而非手写**：`ENGINE_CAPABILITIES` 带 `satisfies Record<CapabilityEngineId, …>`，
 *  故 `Object.keys` 是可靠全集；手写清单新增引擎漏一项时，本文件全部逐格循环会静默
 *  跳过该引擎（`test/` 不在任何 tsconfig include，编译期穷举在测试面不触发）。
 *  注意：派生只能防「测试清单漂移」，防不了「EngineId 加了成员但整张声明表漏填」——
 *  那一半由 `test/engineCapabilities.typecheck.test.ts` 的真 tsc 穷举承担。 */
type CapabilityEngine = EngineId;

/**
 */
const ENGINES = Object.keys(ENGINE_CAPABILITIES) as CapabilityEngine[];

/** 换源前的旧推导（**逐字**保留在此，作为对账基准，不再被生产代码引用）。
 *
 * ⚠ **新增能力位必须同步加到这里**：下方的对账循环按 `Object.keys(oldSnap)` 迭代，
 * 漏加 = 该位**一次都不被比对**（能力门最核心的对账静默空转）。而且这漏加是
 * TS2741 类型错误，但 **`test/` 不在任何 tsconfig 的 include 里**（vitest 不做
 * 类型检查）→ 编译器永远不报。2026-10-04 塔接入时实测踩中（`tower` 位漏加，
 * 对账对该位空转）。 */
function legacySnapshot(adapter: FacetedEngineAdapter): CapabilitySnapshotBits {
  return {
    goal: !!adapter.setGoal,
    steer: !!adapter.steer,
    steerCancel: !!adapter.cancelSteer,
    fork: !!adapter.fork,
    compact: !!adapter.compact,
    swarm: !!adapter.setSwarm,
    goalLiveEdit: !!adapter.supportsLiveGoalEdit,
    tower: !!adapter.setTower,
  };
}

// ---------------------------------------------------------------- ① 快照对账

describe('engineCapabilities · 快照对账（换源前后逐字段相等）', () => {
  const stubs = buildStubAdapters();

  it('★ 8 引擎 × 8 位：新推导（descriptor ⊕ 实况）≡ 旧推导（!!adapter.x）', () => {
    const mismatches: string[] = [];
    for (const engine of ENGINES) {
      const adapter = stubs[engine]();
      const oldSnap = legacySnapshot(adapter);
      // 防「漏加位导致空转」：对账键集必须等于快照位的**全集**（漏一个即红）。
      expect(Object.keys(oldSnap).sort()).toEqual(Object.keys(SNAPSHOT_BIT_FACE).sort());
      const newSnap = projectSessionCapabilities(engine, (m) =>
        !!(adapter as unknown as Record<string, unknown>)[m],
      );
      for (const bit of Object.keys(oldSnap) as (keyof CapabilitySnapshotBits)[]) {
        if (oldSnap[bit] !== newSnap[bit]) {
          mismatches.push(`${engine}.${bit}: 旧=${oldSnap[bit]} 新=${newSnap[bit]}`);
        }
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('★ 对账不是空转：两套推导各自都有 true 与 false（防「全 false 也相等」）', () => {
    const all = ENGINES.map((e) => legacySnapshot(stubs[e]()));
    const bits = all.flatMap((s) => Object.values(s));
    expect(bits.some((b) => b === true)).toBe(true);
    expect(bits.some((b) => b === false)).toBe(true);
  });

  it('★ 版本门向下修正：实例缺 setGoal 时 goal 位必为 false（声明 native 也如此）', () => {
    // 模拟 claude 旧 CLI：构造期把 setGoal 摘掉（实例属性遮蔽原型方法）。
    const adapter = stubs.claude();
    expect(capabilityOf('claude', 'goal')?.state).toBe('native'); // 声明是 native
    const withGoal = projectSessionCapabilities('claude', (m) =>
      !!(adapter as unknown as Record<string, unknown>)[m],
    );
    expect(withGoal.goal).toBe(true);
    // 摘掉后（版本门形态）
    (adapter as unknown as Record<string, unknown>).setGoal = undefined;
    const gated = projectSessionCapabilities('claude', (m) =>
      !!(adapter as unknown as Record<string, unknown>)[m],
    );
    expect(gated.goal).toBe(false); // 实况 ⊆ 声明
  });

  it('★ 声明 unsupported 的位恒 false（即便实例意外有实现）', () => {
    // 取 dsh 的 **swarm**（仍为 unsupported）作样本；人为给实例挂一个 swarm 也不该翻成 true。
    // 注：本条原以 dsh.compact 为例 —— 自 compact 翻为 native（commands/execute /compact）后
    // 该样本失效，改取仍 unsupported 的位，保持断言语义不变。
    const adapter = stubs.dsh();
    (adapter as unknown as Record<string, unknown>).setSwarm = async () => undefined;
    const snap = projectSessionCapabilities('dsh', (m) =>
      !!(adapter as unknown as Record<string, unknown>)[m],
    );
    expect(snap.swarm).toBe(false);
  });

  it('★ 未知引擎：八个位全 false（不臆测能力）', () => {
    const snap = projectSessionCapabilities('newbie', () => true);
    expect(snap).toEqual({ goal: false, steer: false, steerCancel: false, fork: false, compact: false, swarm: false, goalLiveEdit: false, tower: false });
  });

  it('★ 快照位与面一一对应（防新增位漏挂面）', () => {
    for (const bit of Object.keys(SNAPSHOT_BIT_FACE) as (keyof CapabilitySnapshotBits)[]) {
      expect(CAPABILITY_FACE_IDS).toContain(SNAPSHOT_BIT_FACE[bit]);
    }
  });
});

// ---------------------------------------------------------------- ② 双向自检

describe('engineCapabilities · 双向一致性自检', () => {
  const stubs = buildStubAdapters();

  it('★ 真仓库零违例：声明与实况一致、锚点全部存在且未 skip', () => {
    const v = checkCapabilityConsistency({
      engines: ENGINES,
      present: (engine, member) => {
        const e = engine as EngineId;
        const mk = stubs[e];
        if (!mk) return false;
        return !!(mk() as unknown as Record<string, unknown>)[member];
      },
      readSource,
    });
    expect(v, v.map((x) => `${x.engine}.${x.face}:${x.code} ${x.detail}`).join('\n')).toEqual([]);
  });

  it('★ 负样本：声明 native 但实例无实现 → DECLARED_NATIVE_WITHOUT_IMPL', () => {
    const v = checkCapabilityConsistency({
      engines: ['kimi'],
      // 一律报「没有实现」
      present: () => false,
    });
    const codes = v.map((x) => x.code);
    expect(codes).toContain('DECLARED_NATIVE_WITHOUT_IMPL');
  });

  it('★ 负样本：声明 unsupported 但实例有实现 → UNSUPPORTED_WITH_IMPL', () => {
    const v = checkCapabilityConsistency({
      engines: ['dsh'],
      present: (_e, m) => m === 'setSwarm', // dsh 声明 swarm unsupported（compact 已翻 native）
    });
    expect(v.map((x) => x.code)).toContain('UNSUPPORTED_WITH_IMPL');
  });

  it('★ 负样本：声明 emulated 但实例有原生实现 → EMULATED_WITH_IMPL（该标 native）', () => {
    const v = checkCapabilityConsistency({
      engines: ['opencode'],
      // opencode 声明 subagentRoles emulated（角色经 spawn 配置下发，无 adapter 方法）。
      // ⚠ 本夹具原用 `steer`：2026-09-30 opencode 接入 v2 原生 steer 后该格已升 native，
      // 夹具随之改挂到仍是 emulated 的 subagentRoles —— 规则覆盖不许因某格升级而丢失。
      present: (_e, m) => m === 'setSubagentModels',
    });
    expect(v.map((x) => x.code)).toContain('EMULATED_WITH_IMPL');
  });

  it('★ 负样本：native 锚点不存在 → NATIVE_ANCHOR_MISSING', () => {
    const v = checkCapabilityConsistency({
      engines: ['kimi'],
      readSource: () => 'export const nothing = 1;',
    });
    expect(v.map((x) => x.code)).toContain('NATIVE_ANCHOR_MISSING');
  });

  it('★ 负样本：锚点被 .skip 跳过 → 视为不存在（防「登记了但永不跑」）', () => {
    const skipped = "it.skip('目标用例', () => { expect(1).toBe(1); });";
    expect(anchorExists({ file: 'x.ts', title: '目标用例' }, () => skipped)).toBe(false);
    const live = "it('目标用例', () => { expect(1).toBe(1); });";
    expect(anchorExists({ file: 'x.ts', title: '目标用例' }, () => live)).toBe(true);
  });

  it('★ 负样本：unsupported 理由写占位语 → UNSUPPORTED_WEAK_REASON', () => {
    expect(weakCapabilityReason('TODO')).toBe(true);
    expect(weakCapabilityReason('待定')).toBe(true);
    expect(weakCapabilityReason('暂不支持')).toBe(true);
    // 反面样本用**真表里现存的** unsupported 理由（措辞够具体即合格）—— 刻意不用
    // 已废弃的旧 dsh.compact 理由（「协议无 compaction 端点」是**失实**的，见其 N 化）。
    expect(weakCapabilityReason(ENGINE_CAPABILITIES.dsh.swarm.reason)).toBe(false);
  });

  it('★ 负样本（真函数）：emulated 三件套缺件（via 空 / 锚点空）→ EMULATED_INCOMPLETE ×3', () => {
    // 契约 203：负样本必须打**真** `checkCapabilityConsistency` —— 本地复刻判据在
    // 真函数退化时照样绿（旧实现正是复刻版，已删除）。真表已齐备，故注入一行临时
    // 假引擎（复制 kimi 的合法行、只改目标面），结束后恢复。
    const violations = withFakeCapabilityRow(
      'goal',
      {
        state: 'emulated',
        via: '',
        negativeAnchor: { file: '', title: '' },
        pathAnchor: { file: '', title: '' },
      },
      (engine) => checkCapabilityConsistency({ engines: [engine] }),
    );
    const incomplete = violations.filter((v) => v.code === 'EMULATED_INCOMPLETE');
    expect(incomplete, incomplete.map((v) => v.detail).join('\n')).toHaveLength(3);
    expect(incomplete.map((v) => v.detail)).toEqual([
      'emulated 缺 via（降级实现标识）',
      'emulated 缺负锚点',
      'emulated 缺降级路径行为锚点',
    ]);
  });

  it('★ 负样本（真函数）：unsupported 缺双端 UI 收敛 → UNSUPPORTED_WITHOUT_UI', () => {
    // 全仓此前无该码的负样本（规则可能已瞎却无人知）。理由取真表里的合格样本，
    // 只把 `ui` 掏空 —— 命中只能是「缺 UI 收敛」这一条判据。
    const reason = (ENGINE_CAPABILITIES.dsh.swarm as { reason: string }).reason;
    expect(weakCapabilityReason(reason), '理由本身必须合格，否则命中的是另一条判据').toBe(false);
    const violations = withFakeCapabilityRow(
      'compact',
      { state: 'unsupported', reason, ui: '' },
      (engine) => checkCapabilityConsistency({ engines: [engine] }),
    );
    const missingUi = violations.filter((v) => v.code === 'UNSUPPORTED_WITHOUT_UI' && v.face === 'compact');
    expect(missingUi).toHaveLength(1);
  });
});

/** 注入一行临时假引擎（复制 kimi 的合法行、覆盖一个面），跑真规则后恢复。
 *  仅测试内使用：`ENGINE_CAPABILITIES` 在 vitest 进程内模块隔离，恢复后零残留。 */
function withFakeCapabilityRow<T>(
  overrideFace: CapabilityFaceId,
  decl: Record<string, unknown>,
  fn: (engine: string) => T,
): T {
  const table = ENGINE_CAPABILITIES as unknown as Record<string, Record<string, unknown>>;
  const fake = '__negative_sample__';
  table[fake] = {
    ...(ENGINE_CAPABILITIES.kimi as unknown as Record<string, unknown>),
    [overrideFace]: decl,
  };
  try {
    return fn(fake);
  } finally {
    delete table[fake];
  }
}

// ---------------------------------------------------------------- ③ 穷举机制

describe('engineCapabilities · 编译期穷举的运行时证据', () => {
  it('★ 每个引擎每面都有格子（漏格即 FACE_MISSING）', () => {
    const v = checkCapabilityConsistency({ engines: ENGINES });
    const missing = v.filter((x) => x.code === 'FACE_MISSING');
    expect(missing, missing.map((x) => `${x.engine}.${x.face}`).join('\n')).toEqual([]);
  });

  it('★ 面总表与声明表**同键集**（新增面不建档 = 这里红）', () => {
    expect(Object.keys(CAPABILITY_FACE_META).sort()).toEqual([...CAPABILITY_FACE_IDS].sort());
    for (const e of ENGINES) {
      expect(Object.keys(ENGINE_CAPABILITIES[e]).sort()).toEqual([...CAPABILITY_FACE_IDS].sort());
    }
  });

  it('★ 假引擎演练：只加 EngineId 不填声明 → 缺失面数 == 面总数', () => {
    // `satisfies EngineMap<…>` 的编译期强制无法在运行时「新增一个 EngineId」，
    // 故这里证明**等价命题**：空行在运行时判据下报出的缺失面数 = 面总数。
    // （编译期那一半由 `test/engineCapabilities.typecheck.test.ts` 用 tsc 实证。）
    const emptyRow = {} as Record<string, never>;
    const missing = CAPABILITY_FACE_IDS.filter((f) => !(f in emptyRow));
    expect(missing.length).toBe(CAPABILITY_FACE_IDS.length);
    expect(CAPABILITY_FACE_IDS.length).toBeGreaterThan(0);
  });

  it('★ 面数 ≥ 快照位数（能力面不止快照那六位）', () => {
    expect(CAPABILITY_FACE_IDS.length).toBeGreaterThan(Object.keys(SNAPSHOT_BIT_FACE).length);
  });

  it('★ 命令型面才有 adapter 成员映射；事件型面一律无（缺席 = 不发事件）', () => {
    for (const face of CAPABILITY_FACE_IDS) {
      const meta = CAPABILITY_FACE_META[face];
      if (meta.seam === 'event-family') {
        expect(FACE_ADAPTER_MEMBER[face], `${face} 是事件型面，不该有 adapter 成员`).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------- ⑤ 字段级并列表

/**
 * `SUBAGENT_CARD_FIELDS`（子代理卡字段级细化）的逐格门禁。
 *
 * 为什么必须单列一段：面级自检（`checkCapabilityConsistency`）只迭代
 * `CAPABILITY_FACE_IDS × ENGINE_CAPABILITIES`，**完全不覆盖**这张并列的字段表 ——
 * 它的理由质量 / ui 非空 / native 锚点存在性本来无人核。这段补上那半边。
 */
describe('engineCapabilities · 子代理卡字段级表', () => {
  it('★ 穷举：8 引擎 × 9 字段无空格', () => {
    for (const e of ENGINES) {
      for (const f of SUBAGENT_CARD_FIELD_IDS) {
        expect(SUBAGENT_CARD_FIELDS[e][f], `${e}.${f} 无声明`).toBeTruthy();
      }
    }
    expect(SUBAGENT_CARD_FIELD_IDS.length).toBe(9);
  });

  it('★ 逐格质量：unsupported 理由够具体且给了双端 UI 收敛；native 锚点存在且未 skip', () => {
    const bad: string[] = [];
    for (const e of ENGINES) {
      for (const f of SUBAGENT_CARD_FIELD_IDS) {
        const d = SUBAGENT_CARD_FIELDS[e][f];
        if (d.state === 'unsupported') {
          if (weakCapabilityReason(d.reason)) bad.push(`${e}.${f}: 理由过弱或含占位语`);
          if (!d.ui.trim()) bad.push(`${e}.${f}: 缺双端 UI 收敛`);
        } else if (d.state === 'native') {
          if (!anchorExists(d.anchor, readSource)) bad.push(`${e}.${f}: 锚点不存在或已被 skip`);
        }
      }
    }
    expect(bad, bad.join('\n')).toEqual([]);
  });

  it('★ 与面级一致：字段表「有 native 字段」的引擎集合 = 面级 native 的引擎集合', () => {
    const faceNatives = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].subagentCardFields.state === 'native');
    const fieldNatives = ENGINES.filter((e) =>
      SUBAGENT_CARD_FIELD_IDS.some((f) => SUBAGENT_CARD_FIELDS[e][f].state === 'native'),
    );
    expect(fieldNatives.sort()).toEqual([...faceNatives].sort());
  });

  it('★ 负样本：理由写占位语 / 缺 ui / 锚点不存在 都会被抓出', () => {
    // ① 占位语理由
    expect(weakCapabilityReason('TODO')).toBe(true);
    // ② 真理由不误杀（取真表里的一条 unsupported 理由）
    expect(weakCapabilityReason(SUBAGENT_CARD_FIELDS.kimi.bgTracking.state === 'unsupported' ? SUBAGENT_CARD_FIELDS.kimi.bgTracking.reason : '')).toBe(false);
    // ③ 不存在的锚点
    expect(anchorExists({ file: 'test/conformance/capability.subagentCard.test.ts', title: '这条用例根本不存在' }, readSource)).toBe(false);
    // ④ 真锚点存在（改标题即红 —— 与 descriptor 字面量绑定）
    const firstNative = SUBAGENT_CARD_FIELD_IDS.map((f) => SUBAGENT_CARD_FIELDS.kimi[f]).find((d) => d.state === 'native');
    expect(firstNative && firstNative.state === 'native' && anchorExists(firstNative.anchor, readSource)).toBe(true);
  });

  it('★ 关键格钉死（防日后「顺手补全」把协议事实改掉）', () => {
    // stats 现已覆盖全部 7 家产子代理卡引擎（claude / omp / dsh / opencode / kimi / codex / antigravity）；只有 pi 无子代理面留 unsupported。
    expect(SUBAGENT_CARD_FIELD_IDS.map((f) => [f, SUBAGENT_CARD_FIELDS.claude[f].state])).toContainEqual(['stats', 'native']);
    expect(SUBAGENT_CARD_FIELDS.opencode.stats.state).toBe('native');
    for (const e of ['kimi', 'codex', 'antigravity'] as const) {
      expect(SUBAGENT_CARD_FIELDS[e].stats.state, `${e}.stats`).toBe('native');
    }
    expect(SUBAGENT_CARD_FIELDS.pi.stats.state).toBe('unsupported');
    // ⚠ `dsh` 三格（过程/用量/模型）于 2026-09-30 升为 native：结算后**一次**
    // `session/projections(childId)` 读子会话（官方哲学是 openChild，上游不会为我们的
    // 卡片改它，故本端主动读 —— 用户裁定）；余下的 agentType **全链无此概念**，如实留 unsupported。
    expect(SUBAGENT_CARD_FIELDS.dsh.transcript.state).toBe('native');
    expect(SUBAGENT_CARD_FIELDS.dsh.stats.state).toBe('native');
    expect(SUBAGENT_CARD_FIELDS.dsh.model.state).toBe('native');
    expect(SUBAGENT_CARD_FIELDS.dsh.agentType.state).toBe('unsupported');
    expect(SUBAGENT_CARD_FIELDS.opencode.model.state).toBe('native');
    // omp：RPC 三档子代理帧（订阅 events 后）给出完整过程流与逐代理用量 →
    // transcript/stats 均为 native（不是顺手统一，是协议事实）。
    expect(SUBAGENT_CARD_FIELDS['omp'].transcript.state).toBe('native');
    expect(SUBAGENT_CARD_FIELDS['omp'].stats.state).toBe('native');
    expect(SUBAGENT_CARD_FIELDS['omp'].bgTracking.state).toBe('unsupported');
    for (const e of ['kimi', 'codex', 'opencode', 'omp', 'claude'] as const) {
      expect(SUBAGENT_CARD_FIELDS[e].bgTracking.state, `${e}.bgTracking`).toBe('unsupported');
    }
  });
});

// ---------------------------------------------------------------- ⑤b stats 复合子键表

const VALID_UNSUPPORTED_CAUSES: ReadonlySet<UnsupportedCause> = new Set([
  'protocol-absent',
  'client-not-connected',
  'not-applicable',
]);

function checkSubagentStatsTable(
  table: Record<string, Record<string, SubagentStatsMemberDeclaration>>,
): string[] {
  const errs: string[] = [];
  const seenBindings = new Set<string>();
  for (const e of Object.keys(table)) {
    for (const f of SUBAGENT_STATS_FIELD_IDS) {
      const m = table[e]?.[f];
      if (!m) {
        errs.push(`${e}.${f}: 缺失声明`);
        continue;
      }
      if (!m.evidenceBinding?.trim()) {
        errs.push(`${e}.${f}: evidenceBinding 为空`);
      } else if (seenBindings.has(m.evidenceBinding)) {
        errs.push(`${e}.${f}: evidenceBinding 重复（${m.evidenceBinding}）`);
      } else {
        seenBindings.add(m.evidenceBinding);
      }
      const d = m.declaration;
      if (d.state === 'native') {
        if (m.unsupportedCause !== undefined) {
          errs.push(`${e}.${f}: native 不得携带 unsupportedCause`);
        }
        if (!anchorExists(d.anchor, readSource)) {
          errs.push(`${e}.${f}: 锚点不存在或已被 skip（${d.anchor.file} :: ${d.anchor.title}）`);
        }
      } else if (d.state === 'unsupported') {
        if (!m.unsupportedCause || !VALID_UNSUPPORTED_CAUSES.has(m.unsupportedCause)) {
          errs.push(`${e}.${f}: unsupported 必须填合法 unsupportedCause`);
        }
        if (weakCapabilityReason(d.reason)) {
          errs.push(`${e}.${f}: 理由过弱或含占位语`);
        }
        if (!d.ui.trim()) {
          errs.push(`${e}.${f}: 缺双端 UI 收敛`);
        }
      }
    }
  }
  return errs;
}

describe('engineCapabilities · 子代理 stats 子键表（SUBAGENT_STATS_CAPABILITIES）', () => {
  it('★ 穷举：8 引擎 × 3 子键无空缺且与 TaskCardSettledStats 键集严格一致', () => {
    for (const e of ENGINES) {
      for (const f of SUBAGENT_STATS_FIELD_IDS) {
        expect(SUBAGENT_STATS_CAPABILITIES[e][f], `${e}.${f} 无声明`).toBeTruthy();
      }
    }
    type _KeysExact =
      Record<keyof TaskCardSettledStats, unknown> extends Record<
        (typeof SUBAGENT_STATS_FIELD_IDS)[number],
        unknown
      >
        ? Record<(typeof SUBAGENT_STATS_FIELD_IDS)[number], unknown> extends Record<
            keyof TaskCardSettledStats,
            unknown
          >
          ? true
          : never
        : never;
    const _exactCheck: _KeysExact = true;
    expect(_exactCheck).toBe(true);

    const vmSrc = readSource('src/shared/taskCardViewModel.ts') ?? '';
    const ifaceMatch = /export interface TaskCardSettledStats\s*\{([\s\S]*?)\}/.exec(vmSrc);
    expect(ifaceMatch, '未能解析 TaskCardSettledStats 接口').toBeTruthy();
    const vmKeys = [...ifaceMatch![1]!.matchAll(/^\s*(?:readonly\s+)?([A-Za-z0-9_]+)\??:/gm)].map(
      (m) => m[1]!,
    );
    expect([...vmKeys].sort()).toEqual([...SUBAGENT_STATS_FIELD_IDS].sort());
  });

  it('★ 逐格质量：native 锚点存在且未 skip、unsupported 原因与 UI 非空、evidenceBinding 唯一', () => {
    expect(checkSubagentStatsTable(SUBAGENT_STATS_CAPABILITIES)).toEqual([]);
  });

  it('★ 父子双向一致性：SUBAGENT_CARD_FIELDS[*].stats=native ⇔ SUBAGENT_STATS_CAPABILITIES[*] 至少一个 native 子键', () => {
    for (const e of ENGINES) {
      const parentNative = SUBAGENT_CARD_FIELDS[e].stats.state === 'native';
      const anyChildNative = SUBAGENT_STATS_FIELD_IDS.some(
        (f) => SUBAGENT_STATS_CAPABILITIES[e][f].declaration.state === 'native',
      );
      expect(anyChildNative, `${e}: 父级 stats=${SUBAGENT_CARD_FIELDS[e].stats.state} 但子键不一致`).toBe(
        parentNative,
      );
    }
  });

  it('★ 负样本：漏 unsupportedCause / 弱理由 / 锚点失效 / native 误带 cause 均被抓出', () => {
    const missingCause = structuredClone(SUBAGENT_STATS_CAPABILITIES) as unknown as Record<
      string,
      Record<string, SubagentStatsMemberDeclaration>
    >;
    delete missingCause.codex.totalDurationMs.unsupportedCause;
    expect(checkSubagentStatsTable(missingCause).some((x) => x.includes('codex.totalDurationMs'))).toBe(true);

    const weakReason = structuredClone(SUBAGENT_STATS_CAPABILITIES) as unknown as Record<
      string,
      Record<string, SubagentStatsMemberDeclaration>
    >;
    weakReason.kimi.totalDurationMs.declaration = { state: 'unsupported', reason: 'TODO', ui: 'ok' };
    expect(checkSubagentStatsTable(weakReason).some((x) => x.includes('理由过弱'))).toBe(true);

    const deadAnchor = structuredClone(SUBAGENT_STATS_CAPABILITIES) as unknown as Record<
      string,
      Record<string, SubagentStatsMemberDeclaration>
    >;
    deadAnchor.claude.totalTokens.declaration = {
      state: 'native',
      anchor: { file: 'test/conformance/capability.subagentCard.test.ts', title: '根本不存在的 stats 锚点' },
    };
    expect(checkSubagentStatsTable(deadAnchor).some((x) => x.includes('锚点不存在'))).toBe(true);

    const strayCause = structuredClone(SUBAGENT_STATS_CAPABILITIES) as unknown as Record<
      string,
      Record<string, SubagentStatsMemberDeclaration>
    >;
    strayCause.claude.totalTokens.unsupportedCause = 'protocol-absent';
    expect(checkSubagentStatsTable(strayCause).some((x) => x.includes('不得携带 unsupportedCause'))).toBe(true);
  });
});

// ---------------------------------------------------------------- ⑥ native 集钉板

/** 某面声明为 native 的引擎集合（排序后）。 */
const nativesOf = (face: CapabilityFaceId): CapabilityEngine[] =>
  ENGINES.filter((e) => ENGINE_CAPABILITIES[e][face].state === 'native').sort();

/**
 * route-through 等价性的长期守卫：这些集合是**行为面**（不是可随手补全的登记），
 * 任何表改动都会在这里先红并强制复审。集合值以当前协议事实为准逐字冻结。
 */
describe('engineCapabilities · native 集钉板（表改动即红，强制复审）', () => {
  it('★ goal native = 五家（agy ACP 无 Goal 面；omp/opencode 为 unsupported）', () => {
    expect(nativesOf('goal')).toEqual(['claude', 'codex', 'dsh', 'kimi', 'omp']);
  });

  it('★ goalLiveEdit native = codex 与 kimi', () => {
    expect(nativesOf('goalLiveEdit')).toEqual(['codex', 'kimi']);
  });

  it('★ turnEnvelope native = 全部 8 家（antigravity 由适配器接管自起内容帧合成回合）', () => {
    expect(nativesOf('turnEnvelope')).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi']);
    expect(ENGINES.filter((e) => ENGINE_CAPABILITIES[e].turnEnvelope.state === 'unsupported')).toEqual([]);
  });

  it('★ nativeSlashCommand native = {dsh, opencode, pi}', () => {
    // Pi：prompt 在发送前展开 prompt 模板与 `/skill:` 技能命令（1.4.0
    // docs/rpc-commands.md#prompt 的 Input expansion）→ 原生命令回合成立。
    expect(nativesOf('nativeSlashCommand')).toEqual(['dsh', 'opencode', 'pi']);
  });

  it('★ nativeSkillPrompt native = {codex, pi}', () => {
    // Pi：`/skill:<name>` 由引擎展开（技能在目录里时）；目录缺席时适配器如实退回
    // 「读技能文件」文本（降级路径，不改变 native 声明）。
    expect(nativesOf('nativeSkillPrompt')).toEqual(['codex', 'pi']);
  });

  it('★ engineSupportsGoalLiveEdit 谓词钉板：codex 与 kimi 为 true；undefined / 未知引擎 false', () => {
    for (const engine of ENGINES) {
      expect(engineSupportsGoalLiveEdit(engine), engine).toBe(engine === 'codex' || engine === 'kimi');
    }
    expect(engineSupportsGoalLiveEdit(undefined)).toBe(false);
    expect(engineSupportsGoalLiveEdit('newbie')).toBe(false);
  });

  it('★ OVERRIDE_ENGINES（设置页覆盖开关）≡ nativeDocumentAttach 的 native 集', () => {
    // 交叉对账：设置页手写的覆盖引擎名单若与能力表漂移（单向漏扩/误扩），这里先红。
    const src = readSource('src/renderer/src/components/SettingsDocuments.tsx');
    expect(src, 'SettingsDocuments.tsx 读不到').toBeTruthy();
    const m = /const OVERRIDE_ENGINES[^=]*=\s*\[([^\]]*)\]/.exec(src!);
    expect(m, 'OVERRIDE_ENGINES 声明形态变了 —— 请同步本断言').toBeTruthy();
    const overrideEngines = [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort();
    expect(overrideEngines).toEqual(nativesOf('nativeDocumentAttach'));
  });
});


describe('具名谓词单一真源（契约 450）', () => {
  it('AGENT_PRESET_ENGINES 按 EngineId 穷举、取值只来自表，消费端无需再写引擎名列表', () => {
    expect(Object.keys(AGENT_PRESET_ENGINES).sort()).toEqual(Object.keys(ENGINE_CAPABILITIES).sort());
    expect(engineSupportsAgentPreset('dsh')).toBe(true);
    for (const engine of Object.keys(AGENT_PRESET_ENGINES).filter((e) => e !== 'dsh')) {
      expect(engineSupportsAgentPreset(engine), engine).toBe(false);
    }
    expect(engineSupportsAgentPreset(undefined)).toBe(false);
    expect(engineSupportsAgentPreset('retired-engine')).toBe(false);
  });
});
