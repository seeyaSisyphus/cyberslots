import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ENGINE_TIER, enginesByTier, tierOf } from '../src/shared/engineTiers';

import { evaluateScenarioMatrix, type ScenarioWaiver } from './engineScenarioMatrix.guard';

/**
 * G2 场景矩阵（引擎 × 场景）—— Tier 1 缺一格即红。
 *
 * 架构文档 §3 G2：固定一组用户视角场景（basic-turn / edit / question / cancel /
 * approval / shell / subagent），矩阵是「引擎 × 场景」，**Tier 1 引擎缺一格就红**，
 * Tier 2 走档位级默认豁免。本用例只做**覆盖存在性**这一层：三件套（wire + snapshot +
 * expected）齐不齐、来源是不是真机录制。语义正确性由各引擎 replay 测试与
 * `engine-candidate-eval` 回答，不在这里重复。
 *
 * 为什么要有这层：认证体系只保证「某个版本有整套场景证据」（doctor 自检），但没有
 * 任何门禁约束「新引擎/新场景补录时，T1 矩阵不许缺口」——换夹具、删目录、只补一半
 * 都会静默通过。矩阵把「T1 = 全场景覆盖」变成可执行事实。
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOTS = resolve(HERE, 'snapshots');
const DOCTOR_SOURCE = resolve(HERE, '..', 'scripts', 'engine-doctor.mjs');
const RECORDER_SOURCE = resolve(HERE, '..', 'scripts', 'engine-wire-recorder.mjs');
const EXTRA_SCENARIOS_FILE = resolve(HERE, '..', 'scripts', 'engine-scenario-extras.json');

/** 场景集合 = doctor 的 DOCTOR_SCENARIOS；由下方「与 doctor 一致」用例守漂移。 */
const SCENARIOS = [
  'approval',
  'basic-turn',
  'cancel',
  'edit',
  'question',
  'question-multi',
  'shell',
  'shell-error',
  'steer',
  'subagent',
] as const;

/**
 * 逐引擎逐场景的豁免表。
 *
 * 当前**为空**：6 个 Tier 1 引擎的 7 个场景全部有真机录制语料。空表本身就是一条纪律：
 * 任何一格录不出来时，必须在这里写「机制级原因 + 可核证据路径」，而不是把场景从清单里
 * 删掉、或把引擎降档。规则与反例见 `engineScenarioMatrix.guard.ts` / `.guard.test.ts`。
 */
const WAIVERS: Record<string, Record<string, ScenarioWaiver>> = {};

/**
 * 按引擎追加的必需场景（`scripts/engine-scenario-extras.json`，与 doctor 共用同一份）。
 * 基础 10 场景对所有 T1 一视同仁；`plan` 只在 4 个引擎上有意义（omp 无轴、dsh 上游受限），
 * 所以用 extras 要求而不是给那两家写假豁免。
 */
function scenarioExtras(): Record<string, string[]> {
  const raw = JSON.parse(readFileSync(EXTRA_SCENARIOS_FILE, 'utf8')) as { extras?: unknown };
  if (raw.extras === null || typeof raw.extras !== 'object' || Array.isArray(raw.extras)) {
    throw new Error('engine-scenario-extras.json: extras 必须是对象');
  }
  const out: Record<string, string[]> = {};
  for (const [engine, list] of Object.entries(raw.extras as Record<string, unknown>)) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
      throw new Error(`engine-scenario-extras.json: ${engine} 的场景必须是字符串数组`);
    }
    out[engine] = list as string[];
  }
  return out;
}

const EXTRAS = scenarioExtras();

/** 从 doctor 源码里抠出 DOCTOR_SCENARIOS（不 import：.mjs 无类型声明，避免 tsconfig 放宽）。 */
function doctorScenarios(): string[] {
  const source = readFileSync(DOCTOR_SOURCE, 'utf8');
  const block = /export const DOCTOR_SCENARIOS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(source);
  if (!block) throw new Error('doctor 里找不到 DOCTOR_SCENARIOS 定义');
  return [...block[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

/** 录制器的场景定义键（真正的「能录什么」清单，doctor 与矩阵都必须跟它一致）。 */
function recorderScenarios(): string[] {
  const source = readFileSync(RECORDER_SOURCE, 'utf8');
  const block = /export const SCENARIO_DEFINITIONS = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(source);
  if (!block) throw new Error('recorder 里找不到 SCENARIO_DEFINITIONS 定义');
  const names = [...block[1]!.matchAll(/^ {2}'?([a-z][a-z-]*)'?: Object\.freeze\(/gm)].map(
    (match) => match[1]!,
  );
  if (names.length === 0) throw new Error('recorder 的 SCENARIO_DEFINITIONS 解析为空（正则失配）');
  return names;
}

interface ScenarioMeta {
  source?: string;
  engineVersion?: string;
}

function readMeta(engine: string, scenario: string): ScenarioMeta | undefined {
  const file = join(SNAPSHOTS, engine, scenario, 'snapshot.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ScenarioMeta;
  } catch {
    return undefined;
  }
}

describe('G2 场景矩阵：Tier 1 × 全场景', () => {
  const tier1 = enginesByTier(1);

  it('T1 引擎清单非空（档位表坏掉时不让本测试空转通过）', () => {
    expect(tier1.length).toBeGreaterThan(0);
    for (const engine of tier1) expect(tierOf(engine)).toBe(1);
  });

  it('doctor 的场景清单是矩阵的子集（认证基线 ⊆ 覆盖矩阵）', () => {
    // 两份清单职责不同，不能再用「相等」：
    //   · doctor（认证基线）= **所有纳管引擎都能录**的场景，缺一格 selftest 就红；
    //   · 矩阵（覆盖目标）= 更宽的覆盖集合，某引擎确有通道缺口时走 WAIVERS（机制理由+证据）。
    // 唯一硬约束：认证基线里的场景必须也在矩阵里被要求，否则「认证通过」看着比实际更强。
    const doctor = new Set(doctorScenarios());
    const matrix = new Set<string>(SCENARIOS);
    expect([...doctor].filter((scenario) => !matrix.has(scenario))).toEqual([]);
  });

  it('doctor 的场景清单是录制器可录集合的子集', () => {
    // 录制器是「能录什么」的真正来源；doctor 若要求一个录不出来的场景，
    // 体检/晋级就永远无法完成（也必须反过来确认录制器没有丢场景定义）。
    const recorder = new Set(recorderScenarios());
    expect(doctorScenarios().filter((scenario) => !recorder.has(scenario))).toEqual([]);
  });

  for (const engine of tier1) {
    it(`${engine}：全场景三件套齐全（基础清单 + 该引擎的 extras）`, () => {
      for (const scenario of [...SCENARIOS, ...(EXTRAS[engine] ?? [])]) {
        const dir = join(SNAPSHOTS, engine, scenario);
        expect(existsSync(join(dir, 'wire.jsonl')), `${engine}/${scenario} 缺少 wire.jsonl`).toBe(true);
        expect(existsSync(join(dir, 'expected.json')), `${engine}/${scenario} 缺少 expected.json`).toBe(true);
      }
    });
  }

  it('矩阵判定成立：逐格来源/版本、缺格豁免纪律、豁免引用的引擎与场景都合法', () => {
    // 逐格语义判定交给纯函数内核：缺格 / 非 recorded / 缺版本 / 陈旧豁免 / 豁免证据落空
    // 全部在那里判，并且每条规则都有自己的反例用例（engineScenarioMatrix.guard.test.ts）。
    // 这里必须传**完整 T1 清单**：反向检查（豁免引用了未被要求的引擎/场景）只有拿到全集才有意义。
    const problems = evaluateScenarioMatrix({
      engines: tier1,
      scenarios: SCENARIOS,
      extras: EXTRAS,
      fixture: (probeEngine, probeScenario) => {
        const dir = join(SNAPSHOTS, probeEngine, probeScenario);
        const meta = readMeta(probeEngine, probeScenario);
        return {
          present: existsSync(join(dir, 'wire.jsonl')) && existsSync(join(dir, 'expected.json')),
          ...(meta?.source === undefined ? {} : { source: meta.source }),
          ...(meta?.engineVersion === undefined ? {} : { engineVersion: meta.engineVersion }),
        };
      },
      waivers: WAIVERS,
      pathExists: (relative) => existsSync(resolve(HERE, '..', relative)),
    });
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('T2 引擎不在此矩阵强制范围内（按档位豁免，且档位表里确实登记为 2）', () => {
    // 这里刻意不遍历 T2 的夹具：豁免是**档位承诺**，不是「碰巧没夹具」。若某天把
    // 一个只有半套夹具的引擎提进 T1，上面逐引擎用例会立刻红。
    const tier2 = enginesByTier(2);
    expect(tier2.length).toBeGreaterThan(0);
    for (const engine of tier2) expect(ENGINE_TIER[engine]).toBe(2);
  });
});
