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

import { describe, expect, it } from 'vitest';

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
 * 存量可选面（冻结）。**只许删，不许加** —— 删 = 把该能力迁成 facet（契约鼓励的方向）。
 * 新增能力请建 `export interface Xxxable { ... }`，由适配器 `implements`。
 */
const FROZEN_OPTIONAL_MEMBERS = [
  'cancelEngineRetry',
  'cancelSteer',
  'cancelSubagent',
  'commandsReady',
  'compact',
  'controlGoal',
  'fork',
  'forkSource',
  'listSubagents',
  'modelDocumentExtensions',
  'nativeInjectTransport',
  'promptSkill',
  'readSubagentTranscript',
  'reloadSession',
  'restoreSession',
  'setBuiltinAgentSwitches',
  'setBuiltinAgentTakeovers',
  'setContextWindow',
  'setGoal',
  'setSubagentModels',
  'setSwarm',
  'setTower',
  'snapshotInFlightUsage',
  'steer',
  'supportsLiveGoalEdit',
  'takeBackgroundUsage',
  'towerRunningCount',
  'takeoverSession',
];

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
      if (name === 'EngineAdapter' || name === 'InFlightUsageSnapshot') continue;
      expect(body, `facet ${name} 不得 extends EngineAdapter`).not.toMatch(/extends\s+EngineAdapter/);
      facets.push(name!);
    }
    // 至少有一个 facet 作为写法样板（`Continuable` 是首个）。
    expect(facets.length, '必须存在至少一个 facet interface 作为样板').toBeGreaterThan(0);
  });

  it('★ 能力面与方法对应关系仍以 @shared/engineCapabilities 为单一真源（facet 化不得绕开）', () => {
    const caps = readFileSync(join(ROOT, 'src', 'shared', 'engineCapabilities.ts'), 'utf8');
    // 能力面必须仍声明 adapter 成员名（FACE_ADAPTER_MEMBER 一族），而不是改由 facet 自行判定。
    expect(caps, '能力面必须保留 adapter 成员名映射').toMatch(/FACE_ADAPTER_MEMBER|adapterMember/);
  });
});
