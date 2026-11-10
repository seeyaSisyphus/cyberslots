/**
 * 认证清单与真实录制证据的**双向**一致性。
 *
 *   正向：所有 `source: 'recorded'` 夹具的 engineVersion 必须已在
 *         `src/shared/engineCertification.ts` 登记（证据不能超出认证）。
 *   反向：认证清单里的**每个版本**都必须有 recorded 夹具（认证不能没有证据）。
 *
 * 为什么反向断言必要：只做正向时，往清单里塞一个从未录制过的版本照样全绿 ——
 * 一键升级会放行到没人验证过的 CLI。`derived` / `synthetic` / `legacy-unverified`
 * 可回放但**不得**计入认证证据。
 *
 * 为什么放在 test/ 而不是 src/shared/：本用例读 `test/snapshots` 文件系统，
 * shared 层禁止 node 内置依赖（check-reuse R2）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ENGINE_CERTIFIED_VERSIONS } from '../src/shared/engineCertification';
import {
  isCertifiableSource,
  readMeta,
  validateScenarioMeta,
  type ScenarioMeta,
  type ScenarioSource,
} from './snapshot/replay';

const SNAPSHOTS = join(process.cwd(), 'test', 'snapshots');

interface FixtureEvidence {
  scenario: string;
  engineVersion?: string;
  source: ScenarioSource;
}

/** 认证清单是引擎列表的唯一真源；值可能为空数组。 */
const CERTIFIED_BY_ENGINE = new Map<string, readonly string[]>(
  Object.entries(ENGINE_CERTIFIED_VERSIONS).map(([engine, versions]) => [engine, versions ?? []]),
);

function certifiedFor(engine: string): readonly string[] {
  return CERTIFIED_BY_ENGINE.get(engine) ?? [];
}

/** 录制目录（认证引擎必须存在；不存在时由存在性守卫报红）。 */
function snapshotEngines(): string[] {
  if (!existsSync(SNAPSHOTS)) return [];
  return readdirSync(SNAPSHOTS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function scenarioNames(engine: string): string[] {
  const root = join(SNAPSHOTS, engine);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * 读取某引擎全部夹具的证据。
 *
 * 解析失败**不得静默 continue**：跳过坏元数据会让「认证有证据」变成假绿。
 */
function fixturesOf(engine: string): FixtureEvidence[] {
  return scenarioNames(engine).map((scenario) => {
    const metaPath = join(SNAPSHOTS, engine, scenario, 'snapshot.json');
    try {
      JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch (err) {
      throw new Error(`${engine}/${scenario}/snapshot.json 不可读或非法 JSON：${String(err)}`);
    }
    const meta: ScenarioMeta = readMeta({ engine, scenario });
    if (meta.source === 'recorded' && !meta.engineVersion) {
      throw new Error(`${engine}/${scenario} 标为 recorded 但缺 engineVersion（无法计入认证）`);
    }
    return { scenario, engineVersion: meta.engineVersion, source: meta.source };
  });
}

/** 只统计可认证来源（目前只有 recorded 真机录制）的版本；其余一律不计入。 */
function recordedVersions(engine: string): string[] {
  const versions = new Set<string>();
  for (const fixture of fixturesOf(engine)) {
    if (isCertifiableSource(fixture.source) && fixture.engineVersion) {
      versions.add(fixture.engineVersion);
    }
  }
  return [...versions].sort();
}

const ENGINES = [...CERTIFIED_BY_ENGINE.keys()].sort();

describe('引擎版本认证清单与录制证据', () => {
  it('认证清单非空，且每个认证引擎都有录制目录与夹具（存在性守卫）', () => {
    expect(ENGINES.length).toBeGreaterThan(0);
    const present = new Set(snapshotEngines());
    for (const engine of ENGINES) {
      expect(present.has(engine), `认证引擎 ${engine} 缺少 test/snapshots/${engine} 目录`).toBe(true);
      expect(fixturesOf(engine).length, `认证引擎 ${engine} 没有任何夹具`).toBeGreaterThan(0);
    }
  });

  it('认证清单的每个版本都必须有 recorded 夹具（认证不能没有证据）', () => {
    for (const engine of ENGINES) {
      const recorded = recordedVersions(engine);
      for (const version of certifiedFor(engine)) {
        expect(
          recorded,
          `${engine}@${version} 已列入认证清单，但没有 source:'recorded' 的夹具（禁止无证据认证）`,
        ).toContain(version);
      }
    }
  });

  it('所有 recorded 夹具的 engineVersion 都必须在认证清单里（证据与认证不漂移）', () => {
    for (const engine of snapshotEngines()) {
      const recorded = recordedVersions(engine);
      for (const version of recorded) {
        expect(
          certifiedFor(engine),
          `${engine}@${version} 有 recorded 夹具，但不在认证清单里（证据与认证脱节）`,
        ).toContain(version);
      }
    }
  });

  it('isCertifiableSource：全来源表驱动，只有 recorded 可作认证证据', () => {
    const expected: Record<ScenarioSource, boolean> = {
      recorded: true,
      derived: false,
      synthetic: false,
      'legacy-unverified': false,
    };
    for (const source of Object.keys(expected) as ScenarioSource[]) {
      expect(isCertifiableSource(source), `source=${source}`).toBe(expected[source]);
    }
    // 直接钉死关键负例：legacy-unverified 是合法夹具来源，但**永远不得**作认证证据。
    expect(isCertifiableSource('legacy-unverified')).toBe(false);
  });

  it('validateScenarioMeta：缺 source / 空 protocolGen / 非法 source 必须抛错', () => {
    const base = {
      description: 'x',
      protocolGen: 'demo.v1',
      source: 'recorded',
      normalizer: 'demo',
    } satisfies ScenarioMeta;
    expect(() => validateScenarioMeta(base, 'demo/snapshot.json')).not.toThrow();
    expect(() =>
      validateScenarioMeta({ ...base, source: 'legacy-unverified' }, 'demo/snapshot.json'),
    ).not.toThrow();

    const cases: Array<{ label: string; raw: unknown; pattern: RegExp }> = [
      {
        label: '缺 source',
        raw: { ...base, source: undefined },
        pattern: /缺少 source/,
      },
      {
        label: '空 protocolGen',
        raw: { ...base, protocolGen: '' },
        pattern: /protocolGen/,
      },
      {
        label: '非法 source',
        raw: { ...base, source: 'recorded-but-not-really' },
        pattern: /source 非法/,
      },
      {
        label: '缺 normalizer',
        raw: { ...base, normalizer: '' },
        pattern: /normalizer/,
      },
      {
        label: '非对象',
        raw: ['not', 'an', 'object'],
        pattern: /必须是 JSON 对象/,
      },
    ];
    for (const testCase of cases) {
      expect(
        () => validateScenarioMeta(testCase.raw, 'demo/snapshot.json'),
        testCase.label,
      ).toThrow(testCase.pattern);
    }
  });

  it('legacy-unverified / synthetic / derived 不计入认证证据', () => {
    // codex / opencode / pi 的夹具都带 engineVersion，但来源不可复核：不得因
    // 「版本号看起来对」而被算成认证证据。
    for (const engine of ['codex', 'opencode', 'pi']) {
      const fixtures = fixturesOf(engine);
      expect(fixtures.length, `${engine} 缺少夹具`).toBeGreaterThan(0);
      expect(fixtures.every((fixture) => fixture.source !== 'recorded')).toBe(true);
      expect(recordedVersions(engine), `${engine} 的非 recorded 夹具被计入认证`).toEqual([]);
    }

    // 负例必须被真实触发，而不是「当前恰好没有 legacy-unverified 夹具」的空转。
    const legacyFixtures = snapshotEngines().flatMap((engine) =>
      fixturesOf(engine)
        .filter(
          (fixture) => fixture.source === 'legacy-unverified' && fixture.engineVersion !== undefined,
        )
        .map((fixture) => ({ engine, ...fixture })),
    );
    expect(legacyFixtures.length, '没有任何带 engineVersion 的 legacy-unverified 夹具').toBeGreaterThan(0);
    for (const fixture of legacyFixtures) {
      expect(isCertifiableSource(fixture.source)).toBe(false);
      expect(recordedVersions(fixture.engine)).not.toContain(fixture.engineVersion);
    }

    for (const engine of snapshotEngines()) {
      for (const fixture of fixturesOf(engine)) {
        if (fixture.source === 'recorded' || fixture.engineVersion === undefined) continue;
        expect(
          certifiedFor(engine),
          `${engine}/${fixture.scenario} 来源为 ${fixture.source}，不得计入认证`,
        ).not.toContain(fixture.engineVersion);
      }
    }
  });
});
