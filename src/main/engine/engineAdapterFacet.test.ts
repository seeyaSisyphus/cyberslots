/**
 * 契约 486 · `EngineAdapter` 主接口的**可选面冻结棘轮**。
 *
 * 契约原文：主接口维持单体（一次性全量重写成本高于收益），但**新增能力一律不得再作为
 * 可选方法平铺进主接口**，必须组织为独立 facet interface（如 `Continuable`），由适配器
 * 按实际支持择一 `implements`；主接口只保留生命周期与投递必需的必填面。
 *
 * 为什么用「冻结清单 + 源码解析」而不是行为测试：这条契约管的是**接口形状**，
 * 每个可选成员都只有「存在/不存在」两种状态，行为层看不出来（加一个可选方法不会让任何
 * 现有用例变红）。清单一旦增长，等于有人又平铺了一个能力 —— 那正是契约要拦的事。
 *
 * 已平铺的 28 个成员是**存量**（契约明示主接口维持单体），此后只减不增：
 * 想加能力 → 建 facet（照抄文件末尾 `Continuable` 的写法）→ 在适配器上 `implements`。
 *
 * 反例自检：往 `EngineAdapter` 里加一行 `fooBar?(): void;` 本文件立刻红（清单不匹配）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import {
  asCancelableEngineRetry,
  asCommandCatalogAware,
  asCompactable,
  asContextWindowAware,
  asContinuable,
  asDialectCensusAware,
  asDocumentCapable,
  asEffortSyncable,
  asForkSourceable,
  asForkable,
  asGoalable,
  asNativeInjectable,
  asPromptPreparable,
  asSessionLifecycleFacet,
  asSkillPromptable,
  asSteerBoundaryNotifying,
  asSteerCancellable,
  asSteerable,
  asSubagentConfigurable,
  asSubagentInspectable,
  asSwarmable,
  asTelemetryReadable,
  asTowerable,
  type EngineAdapter,
  type FacetedEngineAdapter,
} from './EngineAdapter';
import { AntigravityAdapter } from './antigravity/AntigravityAdapter';
import { ClaudeAdapter } from './claude/ClaudeAdapter';
import { CodexAdapter } from './codex/CodexAdapter';
import { DshAdapter } from './dsh/DshAdapter';
import { KimiKapAdapter } from './kimi/KimiKapAdapter';
import { OmpAdapter } from './omp/OmpAdapter';
import { OpencodeAdapter } from './opencode/OpencodeAdapter';
import { PiAdapter } from './pi/PiAdapter';
import { auditAdapterCapabilities } from './engineCapabilityAudit';

const claudeMocks = vi.hoisted(() => ({ goalSupported: true }));

vi.mock('./claude/resolveClaude', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./claude/resolveClaude')>();
  return {
    ...actual,
    claudeSupportsGoalCommand: () => claudeMocks.goalSupported,
  };
});

const ROOT = process.cwd();
const SRC = readFileSync(join(ROOT, 'src', 'main', 'engine', 'EngineAdapter.ts'), 'utf8');

/** 取出 `EngineAdapter` 接口体（第一个顶层 `}`，接口体内没有再嵌套的花括号块）。 */
function adapterBody(): string {
  const start = SRC.indexOf('export interface EngineAdapter {');
  expect(start, 'EngineAdapter 接口必须存在').toBeGreaterThan(-1);
  const bodyStart = SRC.indexOf('{', start) + 1;
  const end = SRC.indexOf('\n}', bodyStart);
  expect(end, 'EngineAdapter 接口体必须有闭合花括号').toBeGreaterThan(bodyStart);
  return SRC.slice(bodyStart, end);
}

/** 接口体里的可选成员名（方法 `foo?(` 与属性 `readonly foo?:`）。 */
function optionalMembers(): string[] {
  const body = adapterBody();
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const method = /^\s+([a-zA-Z][A-Za-z0-9]*)\?\(/.exec(line);
    if (method) out.push(method[1]!);
    const prop = /^\s+readonly\s+([a-zA-Z][A-Za-z0-9]*)\?/.exec(line);
    if (prop) out.push(prop[1]!);
  }
  return [...new Set(out)].sort();
}

/**
 * 存量可选面（已全部迁出至独立 facet，冻结清单清空为 `[]`）。
 * 新增能力请建 `export interface Xxxable { ... }`，由适配器 `implements`。
 */
const FROZEN_OPTIONAL_MEMBERS: readonly string[] = [];

describe('契约 486 · EngineAdapter 可选面冻结（新增能力必须走 facet）', () => {
  it('★ 可选成员集合与冻结清单逐字一致（只减不增）', () => {
    const actual = optionalMembers();
    const added = actual.filter((m) => !FROZEN_OPTIONAL_MEMBERS.includes(m));
    const removed = FROZEN_OPTIONAL_MEMBERS.filter((m) => !actual.includes(m));
    expect(
      added,
      `新增能力不得平铺进主接口（契约 486）：请建独立 facet interface 并由适配器 implements。新增成员：${added.join(', ')}`,
    ).toEqual([]);
    // 删除是契约鼓励的方向（迁移成 facet），但必须同批更新冻结清单 —— 否则清单会腐烂成
    // 「永远不可能匹配」的死表，之后新增成员反而看不见。
    expect(
      removed,
      `清单已过期（成员被迁出/改名）：请把 ${removed.join(', ')} 从 FROZEN_OPTIONAL_MEMBERS 删掉`,
    ).toEqual([]);
  });

  it('★ facet 是独立 interface，不继承 EngineAdapter（否则等于换名平铺）', () => {
    const facet = /export interface (\w+) \{([\s\S]*?)\n\}/g;
    const facets: string[] = [];
    for (const m of SRC.matchAll(facet)) {
      const [, name, body] = m;
      if (name === 'EngineAdapter') continue;
      expect(body, `facet ${name} 不得 extends EngineAdapter`).not.toMatch(/extends\s+EngineAdapter/);
      facets.push(name!);
    }
    // 契约 202：InFlightUsageSnapshot 唯一真源收敛在 ir/usageKernel.ts，EngineAdapter.ts 只保留类型别名
    expect(SRC).not.toMatch(/export interface InFlightUsageSnapshot\b/);
    expect(SRC).toMatch(/export type InFlightUsageSnapshot = UsageInFlightSnapshot;/);
    // 至少有一个 facet 作为写法样板（`Continuable` 是首个）。
    expect(facets.length, '必须存在至少一个 facet interface 作为样板').toBeGreaterThan(0);
  });

  it('★ 能力面与方法对应关系仍以 @shared/engineCapabilities 为单一真源（facet 化不得绕开）', () => {
    const caps = readFileSync(join(ROOT, 'src', 'shared', 'engineCapabilities.ts'), 'utf8');
    // 能力面必须仍声明 adapter 成员名（FACE_ADAPTER_MEMBER 一族），而不是改由 facet 自行判定。
    expect(caps, '能力面必须保留 adapter 成员名映射').toMatch(/FACE_ADAPTER_MEMBER|adapterMember/);
  });

  it('★ 8 个内置适配器显式声明 EngineAdapter + 各自实现的 facet（编译期强制契约，Claude 不得再强转 undefined as unknown）', () => {
    const adapters: Array<{ file: string; cls: string; expectedFacets: string[] }> = [
      {
        file: 'src/main/engine/antigravity/AntigravityAdapter.ts',
        cls: 'AntigravityAdapter',
        expectedFacets: [
          'Forkable',
          'CommandCatalogAware',
          'ContextWindowAware',
          'PromptPreparable',
          'DialectCensusAware',
          'TelemetryReadable',
          'DocumentCapable',
        ],
      },
      {
        file: 'src/main/engine/claude/ClaudeAdapter.ts',
        cls: 'ClaudeAdapter',
        expectedFacets: [
          'SubagentConfigurable',
          'Compactable',
          'Steerable',
          'SteerCancellable',
          'Partial<Goalable>',
          'TelemetryReadable',
          'ContextWindowAware',
          'DialectCensusAware',
          'EffortSyncable',
        ],
      },
      {
        file: 'src/main/engine/codex/CodexAdapter.ts',
        cls: 'CodexAdapter',
        expectedFacets: [
          'SubagentConfigurable',
          'ForkSourceable',
          'Compactable',
          'SkillPromptable',
          'Steerable',
          'DocumentCapable',
          'Goalable',
          'TelemetryReadable',
          'DialectCensusAware',
        ],
      },
      {
        file: 'src/main/engine/pi/PiAdapter.ts',
        cls: 'PiAdapter',
        expectedFacets: [
          'CancelableEngineRetry',
          'Forkable',
          'ForkSourceable',
          'Compactable',
          'CommandCatalogAware',
          'SkillPromptable',
          'Steerable',
          'SteerBoundaryNotifying',
          'TelemetryReadable',
          'ContextWindowAware',
          'DialectCensusAware',
        ],
      },
      {
        file: 'src/main/engine/omp/OmpAdapter.ts',
        cls: 'OmpAdapter',
        expectedFacets: [
          'CancelableEngineRetry',
          'Compactable',
          'CommandCatalogAware',
          'Steerable',
          'SteerBoundaryNotifying',
          'Goalable',
          'TelemetryReadable',
          'ContextWindowAware',
          'SubagentInspectable',
          'DialectCensusAware',
        ],
      },
      {
        file: 'src/main/engine/opencode/OpencodeAdapter.ts',
        cls: 'OpencodeAdapter',
        expectedFacets: [
          'Forkable',
          'Compactable',
          'CommandCatalogAware',
          'Steerable',
          'SteerCancellable',
          'DocumentCapable',
          'TelemetryReadable',
          'NativeInjectable',
          'DialectCensusAware',
        ],
      },
      {
        file: 'src/main/engine/dsh/DshAdapter.ts',
        cls: 'DshAdapter',
        expectedFacets: [
          'Forkable',
          'Compactable',
          'CommandCatalogAware',
          'Steerable',
          'SteerCancellable',
          'Goalable',
          'TelemetryReadable',
          'ContextWindowAware',
          'Continuable',
          'DialectCensusAware',
        ],
      },
      {
        file: 'src/main/engine/kimi/KimiKapAdapter.ts',
        cls: 'KimiKapAdapter',
        expectedFacets: [
          'Forkable',
          'SessionLifecycleFacet',
          'Compactable',
          'Steerable',
          'SteerBoundaryNotifying',
          'DocumentCapable',
          'Goalable',
          'SubagentInspectable',
          'Swarmable',
          'Towerable',
          'TelemetryReadable',
          'DialectCensusAware',
        ],
      },
    ];
    for (const { file, cls, expectedFacets } of adapters) {
      const src = readFileSync(join(ROOT, file), 'utf8');
      const m = new RegExp(`export class ${cls}\\s+implements\\s+([\\s\\S]*?)\\{`).exec(src);
      expect(m, `${cls} 必须声明 implements EngineAdapter, ...`).toBeTruthy();
      const clause = m![1]!;
      expect(clause).toContain('EngineAdapter');
      for (const f of expectedFacets) expect(clause, `${cls} 缺少 facet ${f}`).toContain(f);
      expect(src).not.toMatch(/undefined\s+as\s+unknown\s+as/);
    }
  });

  it('★ 23 个 as* 窄化守卫统一判定 facet：最小适配器全返回 undefined，具象实现精准返回对应 facet', () => {
    const bare: EngineAdapter = {
      start: async () => ({ engineSessionId: 's1' }),
      prompt: async () => undefined,
      cancel: async () => undefined,
      setModel: async () => undefined,
      setMode: async () => undefined,
      setPlanMode: async () => undefined,
      answerPermission: () => undefined,
      dispose: async () => undefined,
    };
    const guards = [
      asCancelableEngineRetry,
      asSubagentConfigurable,
      asForkable,
      asSessionLifecycleFacet,
      asForkSourceable,
      asCompactable,
      asCommandCatalogAware,
      asSkillPromptable,
      asSteerable,
      asSteerCancellable,
      asDocumentCapable,
      asGoalable,
      asSwarmable,
      asTowerable,
      asTelemetryReadable,
      asContextWindowAware,
      asSubagentInspectable,
      asNativeInjectable,
      asContinuable,
      asPromptPreparable,
      asSteerBoundaryNotifying,
      asDialectCensusAware,
      asEffortSyncable,
    ] as const;
    for (const guard of guards) {
      expect(guard(undefined)).toBeUndefined();
      expect(guard(bare)).toBeUndefined();
    }

    const full: FacetedEngineAdapter = {
      ...bare,
      cancelEngineRetry: async () => undefined,
      setSubagentModels: () => undefined,
      fork: async () => null,
      takeoverSession: async () => undefined,
      forkSource: async () => null,
      compact: async () => undefined,
      commandsReady: Promise.resolve(),
      promptSkill: async () => undefined,
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      nativeDocumentExtensions: new Set(['.pdf']),
      setGoal: async () => undefined,
      setSwarm: async () => undefined,
      setTower: async () => undefined,
      snapshotInFlightUsage: () => null,
      setContextWindow: () => undefined,
      listSubagents: async () => [],
      nativeInjectTransport: () => ({}),
      continueTurn: async () => false,
      preparePrompt: async () => undefined,
      setSteerBoundaryListener: () => undefined,
      getDialectCensus: () => ({ engine: 'claude', totalFrames: 0, frames: {} }),
      setEffort: () => undefined,
    };
    for (const guard of guards) {
      expect(guard(full)).toBe(full);
    }
  });

  it('★ ClaudeAdapter 条件 Goalable：支持 /goal 时暴露 Goalable facet；旧 CLI 下无 setGoal/controlGoal 且不触发审计告警', async () => {
    claudeMocks.goalSupported = true;
    const supported = new ClaudeAdapter({ cwd: '.' }, () => undefined);
    expect(asGoalable(supported)).toBeDefined();
    expect(typeof supported.setGoal).toBe('function');
    expect(typeof supported.controlGoal).toBe('function');
    await supported.dispose();

    claudeMocks.goalSupported = false;
    const unsupported = new ClaudeAdapter({ cwd: '.' }, () => undefined);
    expect(asGoalable(unsupported)).toBeUndefined();
    expect(unsupported.setGoal).toBeUndefined();
    expect(unsupported.controlGoal).toBeUndefined();
    const recorded: string[] = [];
    const findings = auditAdapterCapabilities('claude', unsupported, {
      record: (e, k, d) => recorded.push(`${e}|${k}|${d}`),
      seen: () => false,
      markSeen: () => undefined,
    });
    expect(findings).toEqual([]);
    expect(recorded).toEqual([]);
    await unsupported.dispose();
  });

  it('★ EffortSyncable 唯由 ClaudeAdapter 实现，且 setEffort 只更新待下发覆盖、零在途帧', async () => {
    const claude = new ClaudeAdapter({ cwd: '.' }, () => undefined);
    expect(asEffortSyncable(claude)).toBe(claude);
    expect(() => claude.setEffort('high')).not.toThrow();
    expect(() => claude.setEffort(undefined)).not.toThrow();
    await claude.dispose();

    const prototypes: Array<[string, object, boolean]> = [
      ['claude', ClaudeAdapter.prototype, true],
      ['codex', CodexAdapter.prototype, false],
      ['kimi', KimiKapAdapter.prototype, false],
      ['omp', OmpAdapter.prototype, false],
      ['opencode', OpencodeAdapter.prototype, false],
      ['dsh', DshAdapter.prototype, false],
      ['pi', PiAdapter.prototype, false],
      ['antigravity', AntigravityAdapter.prototype, false],
    ];
    for (const [engine, proto, expected] of prototypes) {
      expect(Object.prototype.hasOwnProperty.call(proto, 'setEffort'), engine).toBe(expected);
    }
  });
});
