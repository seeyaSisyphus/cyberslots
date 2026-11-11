/**
 * G2 场景矩阵的判定内核（纯函数，供 `engineScenarioMatrix.test.ts` 与自身单测共用）。
 *
 * 为什么要单独抽出来：矩阵原来只会「逐格断言三件套存在」，于是**缺格**只有一种表现
 * ——测试红、然后有人把清单改小或把引擎降档，看起来就绿了。真正的纪律是：
 *   · 要求覆盖的格必须真有机读语料（wire + expected + snapshot，且 source=recorded）；
 *   · 确实无法覆盖的格**必须显式豁免**，并写清机制原因 + 给出可核证据路径；
 *   · 豁免与夹具不能并存（陈旧豁免会让门禁撒谎），豁免也不能引用不存在的要求。
 *
 * 纯函数化后每条规则都能被「改坏实现真会红」地测到（见 `.guard.test.ts`）。
 */

/** 豁免理由下限：低于这个长度基本等于「没写原因」。 */
export const MIN_WAIVER_REASON_LENGTH = 30;

/** 夹具探测结果（由调用方读盘得出，判定层不碰 fs）。 */
export interface FixtureProbe {
  present: boolean;
  /** `snapshot.json` 的 source；真机语料必须是 `recorded`。 */
  source?: string;
  /** `snapshot.json` 的 engineVersion；缺了就无法归属版本。 */
  engineVersion?: string;
}

/** 单个格子的豁免声明。 */
export interface ScenarioWaiver {
  /** 机制级原因：为什么这个引擎的这条场景无法录制/不适用。 */
  reason: string;
  /** 可核证据：仓库相对路径（必须存在），例如某个 conformance 测试或适配器源码。 */
  evidence: string;
}

export interface ScenarioMatrixInput {
  /** 必须覆盖的引擎（Tier 1）。 */
  engines: readonly string[];
  /** 必须覆盖的场景集合（= 录制器的 SCENARIO_DEFINITIONS）。 */
  scenarios: readonly string[];
  /** 按引擎追加的必需场景（`scripts/engine-scenario-extras.json`）：只在有意义的部分
   *  引擎上要求，既不降基础清单、也不写假豁免。 */
  extras?: Readonly<Record<string, readonly string[]>>;
  fixture: (engine: string, scenario: string) => FixtureProbe;
  /** 逐引擎逐场景的豁免（缺省 = 没有豁免）。 */
  waivers?: Readonly<Record<string, Readonly<Record<string, ScenarioWaiver>>>>;
  /** 仓库相对路径是否存在（判定证据引用是否落空）。 */
  pathExists?: (relativePath: string) => boolean;
}

/** 判定：返回问题清单（空数组 = 矩阵成立）。 */
export function evaluateScenarioMatrix(input: ScenarioMatrixInput): string[] {
  const problems: string[] = [];
  const engineSet = new Set(input.engines);
  const scenarioSet = new Set(input.scenarios);
  const waivers = input.waivers ?? {};
  const extras = input.extras ?? {};
  const pathExists = input.pathExists ?? (() => true);

  // extras 自身必须先合法：引擎必须在要求清单里，场景不得与基础清单重复（重复=声明漂移）。
  for (const [engine, extraScenarios] of Object.entries(extras)) {
    if (!engineSet.has(engine)) {
      problems.push(`extras 声明了不在 T1 要求里的引擎：${engine}`);
      continue;
    }
    for (const scenario of extraScenarios) {
      if (scenarioSet.has(scenario)) {
        problems.push(`${engine}/${scenario} 已在基础场景清单里，extras 不许重复声明`);
      }
    }
  }

  for (const engine of input.engines) {
    const perEngine = waivers[engine] ?? {};
    const required = [...input.scenarios, ...(extras[engine] ?? [])];
    for (const scenario of required) {
      const probe = input.fixture(engine, scenario);
      const waiver = perEngine[scenario];
      const label = `${engine}/${scenario}`;

      if (probe.present) {
        if (probe.source !== 'recorded') {
          problems.push(`${label} 来源不是 recorded（G2 只认真机语料，收到 ${String(probe.source)}）`);
        }
        if (typeof probe.engineVersion !== 'string' || probe.engineVersion.trim() === '') {
          problems.push(`${label} 缺 engineVersion（无法归属版本）`);
        }
        if (waiver !== undefined) {
          problems.push(`${label} 已有夹具却仍声明豁免（陈旧豁免会让门禁撒谎，请删除）`);
        }
        continue;
      }

      if (waiver === undefined) {
        problems.push(`${label} 缺少夹具且未声明豁免（缺格不许静默通过）`);
        continue;
      }
      const reason = typeof waiver.reason === 'string' ? waiver.reason.trim() : '';
      if (reason.length < MIN_WAIVER_REASON_LENGTH) {
        problems.push(
          `${label} 豁免理由过短（${reason.length} < ${MIN_WAIVER_REASON_LENGTH}，需写清机制原因）`,
        );
      }
      const evidence = typeof waiver.evidence === 'string' ? waiver.evidence.trim() : '';
      if (evidence === '') {
        problems.push(`${label} 豁免缺证据路径（必须指向可核的测试或源码）`);
      } else if (evidence.startsWith('/') || evidence.includes('..')) {
        problems.push(`${label} 豁免证据必须是仓库相对路径（收到 ${evidence}）`);
      } else if (!pathExists(evidence)) {
        problems.push(`${label} 豁免证据路径不存在（${evidence}）`);
      }
    }
  }

  // 反向：豁免表里出现「没被要求」的引擎/场景，说明声明已经漂移（或引擎被降档后忘了删）。
  for (const [engine, perEngine] of Object.entries(waivers)) {
    if (!engineSet.has(engine)) {
      problems.push(`豁免引用了不在 T1 要求的引擎：${engine}`);
      continue;
    }
    const requiredForEngine = new Set([...input.scenarios, ...(extras[engine] ?? [])]);
    for (const scenario of Object.keys(perEngine)) {
      if (!requiredForEngine.has(scenario)) {
        problems.push(`豁免引用了不在要求集合里的场景：${engine}/${scenario}`);
      }
    }
  }

  return problems;
}
