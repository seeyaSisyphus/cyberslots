/**
 * engineCapability.rules 的**自检**（Phase 3，方案 §约束 12：每条门禁规则必须带
 * 合成反例证明真会拦）。这里用合成样本逐一证明六条规则「真会红」，并断言正例零误报。
 *
 * 另有**假引擎演练**（方案 §验收 1）：证明编译期穷举的缺失面数 = 面总数。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ADAPTER_SOURCE,
  CAPABILITY_CONSUMER_FILES,
  SILENT_STUB_EXEMPT,
  VERSION_GATED_ENGINES,
  collectAdapterSourceCoverage,
  collectCapabilityAnchorViolations,
  collectCapabilityConsumed,
  collectCapabilitySourceDrift,
  collectLegacyRatchet,
  collectSilentStub,
  methodBody,
  stripCommentsForStub,
} from './engineCapability.rules';
import {
  CAPABILITY_FACE_IDS,
  CAPABILITY_FACE_META,
  ENGINE_CAPABILITIES,
} from '../src/shared/engineCapabilities';

/** 换行常量：避免在源码里写 `'
'` 被工具链转义处理干扰（历史踩坑）。 */
const NL = String.fromCharCode(10);

describe('engineCapability.rules 自检 · methodBody 抽取器', () => {
  it('返回类型带花括号时，方法体不被误判为类型（实测假阳性根因）', () => {
    const src = [
      'class A {',
      '  async fork(): Promise<{ engineSessionId: string } | null> {',
      '    await this.api();',
      '    return null;',
      '  }',
      '}',
    ].join('\n');
    const body = methodBody(src, 'fork')!;
    expect(body).toContain('await this.api()');
    expect(body).toContain('return null;');
  });

  it('属性形态（readonly x: T = …）没有方法体，返回到行尾', () => {
    const src = ['class A {', "  readonly supportsLiveGoalEdit = true;", '}'].join('\n');
    const body = methodBody(src, 'supportsLiveGoalEdit')!;
    expect(body).toContain('supportsLiveGoalEdit = true');
    expect(body).not.toContain('{');
  });

  it('抽象签名（无花括号体）返回 undefined', () => {
    const src = ['interface A {', '  fork?(): Promise<void>;', '}'].join('\n');
    expect(methodBody(src, 'fork')).toBeUndefined();
  });
});

describe('engineCapability.rules 自检 · SILENT_STUB', () => {
  const read = (m: Record<string, string>) => (rel: string) => m[rel];

  it('★ 裸 return 的假实现判红（含 `return null` 空体）', () => {
    const src = ['class A {', '  async compact(): Promise<void> {', '    return;', '  }', '}'].join(NL);
    const v = collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: src }));
    expect(v.map((x) => x.code)).toContain('SILENT_STUB');
  });

  it('★ 回归锚点：注释里的关键字不得让空体假绿（对抗评审实测的绕过通道）', () => {
    // 反例：空体 + 注释含 `await` / `=` —— 旧实现直接对**含注释**的体跑关键字判据，
    // 会把它判成「有真实现」。修复：判据前先 stripCommentsForStub。
    const line = ['class A {', '  async compact(): Promise<void> {', '    // 不 await，直接返回', '  }', '}'].join(NL);
    const v = collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: line }));
    expect(v.map((x) => x.code), '行注释含关键字仍须判红').toContain('SILENT_STUB');
    // 块注释形态同样
    const blk = ['class A {', '  async compact(): Promise<void> {', '    /* await nothing */', '  }', '}'].join(NL);
    expect(collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: blk })).map((x) => x.code)).toContain('SILENT_STUB');
  });

  it('★ stripCommentsForStub：剥注释但保留字符串内容（防把字符串里的 = 当赋值）', () => {
    expect(stripCommentsForStub(['{', '  // 不 await', '}'].join(NL))).not.toMatch(/await/);
    expect(stripCommentsForStub('{ /* await */ }')).not.toMatch(/await/);
    expect(stripCommentsForStub("{ x = 'a=b'; }")).toContain('a=b');
    expect(stripCommentsForStub('{ y = "s//t"; }')).toContain('s//t');
  });

  it('★ 正例零误报：真实现（有 await / emit / 赋值）不判红', () => {
    const src = [
      'class A {',
      '  async compact(): Promise<void> {',
      '    await this.api("POST", "/x");',
      '    this.emit({ type: "turn.ended" });',
      '  }',
      '  setSubagentModels(defs: D[]) {',
      '    this.defs = defs;',
      '    this.emit({ type: "subagents.update" });',
      '  }',
      '  snapshotInFlightUsage(): X | null {',
      '    return this.turnUsage.snapshot();',
      '  }',
      '}',
    ].join(NL);
    const v = collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: src }));
    expect(v).toEqual([]);
  });

  it('★ 豁免：同步记账方法（allowlist）即便体极简也不判红', () => {
    expect(SILENT_STUB_EXEMPT.has('setSubagentModels')).toBe(true);
    expect(SILENT_STUB_EXEMPT.has('setBuiltinAgentSwitches')).toBe(true);
    const src = ['class A {', '  setSubagentModels(d: D[]) {', '    this.defs = d;', '  }', '}'].join(NL);
    const v = collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: src }));
    expect(v.filter((x) => x.face.includes('subagentRoles'))).toEqual([]);
  });

  it('★ 事件型面无方法体可查 → 一律不判（方案 §约束 15）', () => {
    const eventFaces = CAPABILITY_FACE_IDS.filter((f) => CAPABILITY_FACE_META[f].seam === 'event-family');
    expect(eventFaces.length).toBeGreaterThan(0);
    // 事件型面不进 FACE_ADAPTER_MEMBER，故 collectSilentStub 对它们天然无输出。
    const v = collectSilentStub(read({ [ADAPTER_SOURCE.kimi]: 'class A {}' }));
    expect(v).toEqual([]);
  });
});
describe('engineCapability.rules 自检 · CAPABILITY_SOURCE_DRIFT', () => {
const read = (m: Record<string, string>) => (rel: string) => m[rel];

it('★ 声明 unsupported 但源码有实现 → 红', () => {
// dsh 的 compact 声明 unsupported；给一份带 compact 的源码。
const src = ['class A {', '  async compact(): Promise<void> {', '    await this.api();', '  }', '}'].join('\n');
const v = collectCapabilitySourceDrift(read({ [ADAPTER_SOURCE.dsh]: src }));
expect(v.map((x) => x.code)).toContain('CAPABILITY_SOURCE_DRIFT');
});

it('★ 声明 native 但源码无实现（非版本门引擎）→ 红', () => {
const v = collectCapabilitySourceDrift(read({ [ADAPTER_SOURCE.kimi]: 'class A {}' }));
expect(v.some((x) => x.code === 'CAPABILITY_SOURCE_DRIFT' && x.engine === 'kimi')).toBe(true);
});

it('★ 版本门引擎（claude / antigravity）的「声明 native 但实例无实现」不判红', () => {
expect(VERSION_GATED_ENGINES).toContain('claude');
expect(VERSION_GATED_ENGINES).toContain('antigravity');
const v = collectCapabilitySourceDrift(read({ [ADAPTER_SOURCE.claude]: 'class A {}' }));
// 只可能因「unsupported 却有实现」红，不因「native 无实现」红。
expect(v.every((x) => !x.detail.includes('声明 native 但源码无'))).toBe(true);
});
});

describe('engineCapability.rules 自检 · CAPABILITY_CONSUMED_MISSING', () => {
it('★ 未登记豁免的位全无引用 → 每位各红一条（硬违例）', () => {
// 传空豁免集：所有位都应报**硬**违例。
const v = collectCapabilityConsumed(() => 'const x = 1;', CAPABILITY_CONSUMER_FILES, new Set());
expect(v.length).toBeGreaterThan(0);
expect(v.every((x) => x.code === 'CAPABILITY_CONSUMED_MISSING')).toBe(true);
});

it('★ 已登记豁免的位（fork）只报弱码，未登记者仍硬', () => {
const v = collectCapabilityConsumed(() => 'const x = 1;', CAPABILITY_CONSUMER_FILES);
expect(v.some((x) => x.code === 'CAPABILITY_CONSUMED_WAIVED' && x.face.endsWith('fork'))).toBe(true);
expect(v.some((x) => x.code === 'CAPABILITY_CONSUMED_MISSING' && x.face.endsWith('goal'))).toBe(true);
});

it('★ 正例零误报：引用齐全时不判红', () => {
const text = ['goal', 'steer', 'steerCancel', 'fork', 'compact', 'swarm', 'goalLiveEdit', 'tower']
.map((b) => `const ${b} = caps.capabilities?.${b};`)
.join('\n');
expect(collectCapabilityConsumed(() => text, CAPABILITY_CONSUMER_FILES)).toEqual([]);
});

it('★ 负样本：注释里的 capabilities.<bit> 不算消费（剥注释生效证据）', () => {
// 旧实现直接对含注释文本跑正则 —— 把「计划中的消费点」误判成已消费，死字段门禁假绿。
const commentOnly = [
'// capabilities.goal 待接入',
'/* capabilities.steer 同理 */',
'const x = 1;',
].join(NL);
const faces = collectCapabilityConsumed(() => commentOnly, CAPABILITY_CONSUMER_FILES, new Set())
.map((v) => v.face);
expect(faces, '注释里的 goal 不得算消费').toContain('capability.consumed:goal');
expect(faces, '注释里的 steer 不得算消费').toContain('capability.consumed:steer');
// 正对照：同一位置去掉注释符就必须算消费（证明上面红的是剥注释，不是整段失效）。
const real = ['const g = caps.capabilities?.goal;', 'const s = caps.capabilities?.steer;'].join(NL);
const realFaces = collectCapabilityConsumed(() => real, CAPABILITY_CONSUMER_FILES, new Set())
.map((v) => v.face);
expect(realFaces).not.toContain('capability.consumed:goal');
expect(realFaces).not.toContain('capability.consumed:steer');
});
});

describe('engineCapability.rules 自检 · VERSION_GATED 单一真源', () => {
const ROOT = process.cwd();

/** 从指定源码里抽「版本门引擎名单」的引号项（排序）。 */
function versionGatedFrom(rel: string, re: RegExp): string[] {
const src = readFileSync(join(ROOT, rel), 'utf8');
const m = re.exec(src);
expect(m, `${rel} 未匹配到版本门声明 —— 声明形态变了，请同步本断言`).toBeTruthy();
return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort();
}

it('★ 两处源码集合同源（含 claude/antigravity，语义逐字）', () => {
// 为什么读源码而不是 import：`engineCapability.rules.ts` 被 parity-report.mjs 用
// esbuild 打包（无 @shared 别名），import 主进程 audit 会让打包直接失败（实测）。
// 故用「两处源码集合相等」看守漂移；任何一边改名单而另一边漏改即红。
const audit = versionGatedFrom(
'src/main/engine/engineCapabilityAudit.ts',
/export const VERSION_GATED: ReadonlySet<EngineId> = new Set<EngineId>\(\[([^\]]*)\]\)/,
);
const rules = versionGatedFrom(
'test/engineCapability.rules.ts',
/export const VERSION_GATED_ENGINES: readonly EngineId\[\] = \[([^\]]*)\]/,
);
expect(rules).toEqual(audit);
expect(rules).toContain('claude');
expect(rules).toContain('antigravity');
// 运行时导出与源码声明一致（防导出被改成别的表达式）。
expect([...VERSION_GATED_ENGINES].sort()).toEqual(audit);
});
});

describe('engineCapability.rules 自检 · ADAPTER_SOURCE_MISSING', () => {
it('★ 正例：真仓库 ADAPTER_SOURCE 覆盖声明表全集 → 零违例', () => {
expect(collectAdapterSourceCoverage()).toEqual([]);
});

it('★ 负样本：注入缺引擎副本 → 恰好报该引擎一条 ADAPTER_SOURCE_MISSING', () => {
// 缺 dsh 时，规则 ②/④ 会对 dsh 静默跳过（假绿通道）—— 必须由本规则报出来。
const { dsh: _omit, ...missingDsh } = ADAPTER_SOURCE;
const v = collectAdapterSourceCoverage(missingDsh, Object.keys(ENGINE_CAPABILITIES));
expect(v.map((x) => `${x.code}:${x.engine}`)).toEqual(['ADAPTER_SOURCE_MISSING:dsh']);
});
});

describe('engineCapability.rules 自检 · CAPABILITY_ANCHOR_MISSING', () => {
it('★ 锚点标题在文件里找不到 → 红', () => {
const v = collectCapabilityAnchorViolations(() => 'export const nothing = 1;');
expect(v.length).toBeGreaterThan(0);
expect(v.map((x) => x.code)).toContain('NATIVE_ANCHOR_MISSING');
});

it('★ 锚点被 .skip 跳过 → 视为不存在（红）', () => {
const v = collectCapabilityAnchorViolations(
() => "it.skip('kimi.goal：setGoal 写 profile agent_config.goal_objective 并归一为 goal.update', () => {});",
);
expect(v.map((x) => x.code)).toContain('NATIVE_ANCHOR_MISSING');
});

  it('★ 回归锚点：`.skipIf` / `.runIf` 条件跳过也必须判为不存在（对抗评审实测的绕过通道）', () => {
    // 本仓已在用 `it.skipIf(!win)(...)` / `describe.runIf(...)`（remoteFs.test.ts 等），
    // 即「登记了却可能永不跑」的假锚点有一条开发者会自然写出的路径。
    const T = 'kimi.goal：setGoal 写 profile agent_config.goal_objective 并归一为 goal.update';
    // 该函数对**全部**锚点跑（故必有一堆 NATIVE_ANCHOR_MISSING）；这里只关心
    // 目标格 `kimi.goal` 是否被判红。
    const goalFlagged = (src: string): boolean =>
      collectCapabilityAnchorViolations(() => src).some(
        (x) => x.face === 'capability.anchor:goal' && x.engine === 'kimi',
      );
    expect(goalFlagged(`it('${T}', () => {});`), '正常用例不算缺锚点').toBe(false);
    expect(goalFlagged(`it.skipIf(!win)('${T}', () => {});`), '条件跳过须判红').toBe(true);
    expect(goalFlagged(`describe.runIf(cond)('${T}', () => {});`), 'runIf 须判红').toBe(true);
    expect(goalFlagged(`it.todo('${T}');`), 'todo 须判红').toBe(true);
    expect(goalFlagged(`it.only('${T}', () => {});`), 'only 照跑，不判红').toBe(false);
  });
});

describe('engineCapability.rules 自检 · LEGACY_RATCHET', () => {
const L = { kind: 'legacy' };
const R = { kind: 'registered' };

it('★ legacy 计数上升 → 红', () => {
const matrix = { f: { kimi: L, codex: L, omp: R } };
expect(collectLegacyRatchet(matrix, 1).map((x) => x.code)).toEqual(['LEGACY_RATCHET']);
});

it('★ 计数持平 / 下降 → 不红（棘轮只许不升）', () => {
const matrix = { f: { kimi: L, codex: R, omp: R } };
expect(collectLegacyRatchet(matrix, 1)).toEqual([]);
expect(collectLegacyRatchet(matrix, 3)).toEqual([]);
});
});

/**
* 假引擎演练（方案 §验收 1）：证明**编译期穷举**的缺失面数 = 面总数。
* 编译期那一半（新增 EngineId 不填表 → tsc 报 TS1360/TS2739）由
* `test/engineCapabilities.typecheck.test.ts` 用真 tsc 实证；这里证运行时等价命题。
*/
describe('假引擎演练 · 穷举性', () => {
it('★ 空声明行 → 缺失面数 == 面总数（不是「只报某个错」）', () => {
const emptyRow: Record<string, never> = {};
const missing = CAPABILITY_FACE_IDS.filter((f) => !(f in emptyRow));
expect(missing.length).toBe(CAPABILITY_FACE_IDS.length);
expect(CAPABILITY_FACE_IDS.length).toBeGreaterThan(20);
});

it('★ 面总表与声明表同键集（新增面不建档即红）', () => {
expect(Object.keys(CAPABILITY_FACE_META).sort()).toEqual([...CAPABILITY_FACE_IDS].sort());
});
});