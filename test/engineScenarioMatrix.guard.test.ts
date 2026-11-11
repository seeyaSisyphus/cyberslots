import { describe, expect, it } from 'vitest';

import {
  evaluateScenarioMatrix,
  type FixtureProbe,
  type ScenarioMatrixInput,
  type ScenarioWaiver,
} from './engineScenarioMatrix.guard';

const ENGINES = ['engine-a', 'engine-b'] as const;
const SCENARIOS = ['basic-turn', 'shell'] as const;

function recorded(): FixtureProbe {
  return { present: true, source: 'recorded', engineVersion: '1.0.0' };
}

/** 构造一个「全格都有夹具」的基线输入，各用例按需覆盖其中一格。 */
function baseInput(overrides: Partial<ScenarioMatrixInput> = {}): ScenarioMatrixInput {
  return {
    engines: ENGINES,
    scenarios: SCENARIOS,
    fixture: () => recorded(),
    waivers: {},
    pathExists: () => true,
    ...overrides,
  };
}

describe('G2 场景矩阵判定内核', () => {
  it('全格 recorded 时没有问题（防止判定恒红导致没人用）', () => {
    expect(evaluateScenarioMatrix(baseInput())).toEqual([]);
  });

  it('缺格且无豁免 → 红（缺格不许静默通过）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-b' && scenario === 'shell' ? { present: false } : recorded(),
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('engine-b/shell');
    expect(problems[0]).toContain('未声明豁免');
  });

  it('夹具在但不是 recorded → 红（手写假帧不能冒充真机语料）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'basic-turn'
            ? { present: true, source: 'synthetic', engineVersion: '1.0.0' }
            : recorded(),
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('engine-a/basic-turn');
    expect(problems[0]).toContain('不是 recorded');
  });

  it('夹具缺 engineVersion → 红（无法归属版本）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'shell'
            ? { present: true, source: 'recorded' }
            : recorded(),
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('缺 engineVersion');
  });

  it('豁免 + 夹具并存 → 红（陈旧豁免会让门禁撒谎）', () => {
    const waiver: ScenarioWaiver = {
      reason: '这个引擎没有该协议通道，已在适配器里显式登记不支持（详见证据）。',
      evidence: 'src/main/engine/engine-a/Adapter.ts',
    };
    const problems = evaluateScenarioMatrix(
      baseInput({ waivers: { 'engine-a': { shell: waiver } } }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('陈旧豁免');
  });

  it('豁免理由过短 → 红（不许「不适用」三个字糊过去）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'shell' ? { present: false } : recorded(),
        waivers: {
          'engine-a': { shell: { reason: '不适用', evidence: 'src/main/engine/engine-a/Adapter.ts' } },
        },
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('豁免理由过短');
  });

  it('豁免证据路径不存在 / 是绝对路径 → 红', () => {
    const reason = '该引擎的 ACP 通道没有 session/compact，工具侧也无法触发压缩，属于协议缺口。';
    const missing = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'shell' ? { present: false } : recorded(),
        waivers: { 'engine-a': { shell: { reason, evidence: 'src/main/engine/engine-a/Nope.ts' } } },
        pathExists: () => false,
      }),
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('证据路径不存在');

    const absolute = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'shell' ? { present: false } : recorded(),
        waivers: { 'engine-a': { shell: { reason, evidence: '/tmp/whatever.ts' } } },
      }),
    );
    expect(absolute).toHaveLength(1);
    expect(absolute[0]).toContain('仓库相对路径');
  });

  it('合法豁免 → 绿（证明豁免通道真的可用，不是死代码）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'shell' ? { present: false } : recorded(),
        waivers: {
          'engine-a': {
            shell: {
              reason: '该引擎的 ACP 会话没有命令执行通道，shell 场景无法录制，已在适配器登记。',
              evidence: 'src/main/engine/engine-a/Adapter.ts',
            },
          },
        },
      }),
    );
    expect(problems).toEqual([]);
  });

  it('extras：按引擎追加的必需场景缺夹具 → 红（不许「只有部分引擎有意义」就静默跳过）', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({
        extras: { 'engine-a': ['plan'] },
        fixture: (engine, scenario) =>
          engine === 'engine-a' && scenario === 'plan' ? { present: false } : recorded(),
      }),
    );
    expect(problems.some((problem) => problem.includes('engine-a/plan 缺少夹具'))).toBe(true);
  });

  it('extras：声明了不在 T1 要求里的引擎 → 红', () => {
    const problems = evaluateScenarioMatrix(
      baseInput({ extras: { 'engine-z': ['plan'] } }),
    );
    expect(problems.some((problem) => problem.includes('extras 声明了不在 T1 要求里的引擎：engine-z'))).toBe(
      true,
    );
  });

  it('extras：与基础场景重复声明 → 红（重复说明清单已经漂移）', () => {
    const problems = evaluateScenarioMatrix(baseInput({ extras: { 'engine-a': ['shell'] } }));
    expect(problems.some((problem) => problem.includes('extras 不许重复声明'))).toBe(true);
  });

  it('豁免引用了未被要求的引擎/场景 → 红（声明漂移必须被发现）', () => {
    const reason = '这条豁免是历史遗留：引擎已降档到 Tier 2，但豁免没删，声明已经漂移。';
    const problems = evaluateScenarioMatrix(
      baseInput({
        waivers: {
          'engine-z': { shell: { reason, evidence: 'src/main/engine/engine-z/Adapter.ts' } },
          'engine-a': { 'ghost-scene': { reason, evidence: 'src/main/engine/engine-a/Adapter.ts' } },
        },
      }),
    );
    expect(problems.some((problem) => problem.includes('engine-z'))).toBe(true);
    expect(problems.some((problem) => problem.includes('ghost-scene'))).toBe(true);
  });
});
