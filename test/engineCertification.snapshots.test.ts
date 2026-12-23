/**
 * 认证清单与真实录制证据的**双向 + 台账**一致性。
 *
 *   正向：所有**认证场景集合**内的 `source: 'recorded'` 夹具的 engineVersion 必须已在
 *         `src/shared/engineCertification.ts` 登记（证据不能超出认证）。认证场景集合 =
 *         `buildCoverage()` 现算的 covered 场景 ∪ live 台账正式声明的场景；`extra` 辅助
 *         探针（如 antigravity/capability-probe）不参与认证清单/版本集合。
 *   反向：认证清单里的**每个版本**都必须有 recorded 夹具（认证不能没有证据）。
 *   台账：清单里的每个 `(engine, version)` 必须能在
 *         `scripts/engine-certification-ledger.json` 找到 live 条目，且：
 *           - scenarios[] 的每个场景仍存在、engineVersion 与条目一致、source=recorded；
 *           - evidenceSha256/sha 与现场 wire/expected/snapshot 三件套重算一致；
 *           - engineVersionSource=probe（flag / legacy-unknown / unknown 不得支撑认证）；
 *           - evidenceStatus 不是 superseded / evicted。
 *
 * 为什么反向断言必要：只做正向时，往清单里塞一个从未录制过的版本照样全绿 ——
 * 一键升级会放行到没人验证过的 CLI。`derived` / `synthetic` / `legacy-unverified`
 * 可回放但**不得**计入认证证据。台账把「有证据」收紧为「证据身份可核对」：只改
 * snapshot.json 的 engineVersion 或 expected.json 的真值锚，都必须被 sha 抓住。
 *
 * 根解析：本用例**显式**使用 `BASELINE_SNAPSHOTS_ROOT`（认证只读基线），不接
 * `CS_SNAPSHOT_ROOT` —— 否则一次带候选根的测试运行就能让认证门核对错证据。
 *
 * 为什么放在 test/ 而不是 src/shared/：本用例读 `test/snapshots` 文件系统，
 * shared 层禁止 node 内置依赖（check-reuse R2）。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LEDGER_PATH,
  effectiveWireCompatible,
  evidenceSha256,
  readLedger,
} from '../scripts/engine-evidence.mjs';
import { buildCoverage } from '../scripts/engine-scenario-coverage.mjs';
import { engineDefaults } from '../scripts/engine-wire-recorder.mjs';
import {
  ENGINE_CERTIFIED_VERSIONS,
  ENGINE_PROBATION_VERSIONS,
  certificationStatusFor,
  isVersionCertified,
  setProbationEnabledForTest,
} from '../src/shared/engineCertification';
import {
  BASELINE_SNAPSHOTS_ROOT,
  isCertifiableSource,
  readMeta,
  validateScenarioMeta,
  type ScenarioMeta,
  type ScenarioSource,
} from './snapshot/replay';

/** 认证只读基线根；显式导入，不经过 `snapshotRoot()` 的环境变量通道。 */
const CERTIFICATION_ROOT = BASELINE_SNAPSHOTS_ROOT;
const CERTIFICATION_ROOT_RESOLVED = resolve(CERTIFICATION_ROOT);

function isCertificationRoot(root: string): boolean {
  return resolve(root) === CERTIFICATION_ROOT_RESOLVED;
}

let coveredScenariosCache: Map<string, Set<string>> | undefined;

/** 现算 `buildCoverage()` 的 covered 单元格；不读取可能陈旧的 coverage JSON。 */
function coveredScenariosByEngine(): Map<string, Set<string>> {
  if (coveredScenariosCache !== undefined) return coveredScenariosCache;
  const coverage = buildCoverage() as {
    rows?: Array<{ engine: string; scenario: string; status: string }>;
  };
  const byEngine = new Map<string, Set<string>>();
  for (const row of coverage.rows ?? []) {
    if (row.status !== 'covered') continue;
    const set = byEngine.get(row.engine) ?? new Set<string>();
    set.add(row.scenario);
    byEngine.set(row.engine, set);
  }
  coveredScenariosCache = byEngine;
  return byEngine;
}

/**
 * 认证场景集合 = `buildCoverage()` 现算的 covered 单元格 ∪ live 台账正式声明的场景。
 *
 * 为什么不是纯粹只取 covered：
 *   · T2 引擎没有 G2 必测矩阵，`buildCoverage` 会把 pi/opencode 的 recorded 夹具全标成 `extra`；
 *   · dsh 的正式台账本身声明了 `assistant-stream-text` / `snapshot-projections` / `tool-result-v4`
 *     等矩阵外的认证场景，它们同样是 live 台账的一部分。
 * 两者都在 live 台账里正式声明，漏掉会让 ledger 的 scenarios/sha 集合对不上。
 * 反过来，`capability-probe` 这类辅助探针不在任何 live 台账的 scenarios 里，因此仍被排除。
 * 合成临时 root 沿用原逻辑（目录内全部场景），不读取本机 coverage。
 */
function certificationScenarioNames(engine: string, root: string = CERTIFICATION_ROOT): string[] {
  if (!isCertificationRoot(root)) return scenarioNames(engine, root);
  const formal = new Set(coveredScenariosByEngine().get(engine) ?? []);
  for (const entry of LEDGER.entries) {
    if (entry.engine !== engine || !isLiveLedgerEntry(entry)) continue;
    for (const scenario of entry.scenarios) formal.add(scenario);
  }
  return [...formal].sort();
}

/** 仍逐条读取/校验所有 snapshot；只在真实基线根上把认证集合收敛到 formal 场景。 */
function certificationFixturesOf(engine: string, root: string = CERTIFICATION_ROOT): FixtureEvidence[] {
  const fixtures = fixturesOf(engine, root);
  if (!isCertificationRoot(root)) return fixtures;
  const allowed = new Set(certificationScenarioNames(engine, root));
  return fixtures.filter((fixture) => allowed.has(fixture.scenario));
}


interface FixtureEvidence {
  scenario: string;
  engineVersion?: string;
  /** 台账只接受 probe；旧夹具没有该字段。 */
  engineVersionSource?: string;
  source: ScenarioSource;
}

/** 认证清单（含观察期版本）是引擎证据校验的唯一真源。 */
const CERTIFIED_BY_ENGINE = new Map<string, readonly string[]>(
  Object.entries(ENGINE_CERTIFIED_VERSIONS).map(([engine, versions]) => {
    const prob = ENGINE_PROBATION_VERSIONS[engine as keyof typeof ENGINE_PROBATION_VERSIONS] ?? [];
    return [engine, [...new Set([...(versions ?? []), ...prob])]];
  }),
);

function certifiedFor(engine: string): readonly string[] {
  return CERTIFIED_BY_ENGINE.get(engine) ?? [];
}

/** 录制目录（认证引擎必须存在；不存在时由存在性守卫报红）。 */
function snapshotEngines(root: string = CERTIFICATION_ROOT): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();
}

function scenarioNames(engine: string, root: string = CERTIFICATION_ROOT): string[] {
  const engineRoot = join(root, engine);
  if (!existsSync(engineRoot)) return [];
  return readdirSync(engineRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * 读取某引擎全部夹具的证据。
 *
 * 解析失败**不得静默 continue**：跳过坏元数据会让「认证有证据」变成假绿。
 * root 显式传入：认证只核对基线根，绝不跟随 `CS_SNAPSHOT_ROOT`。
 */
function fixturesOf(engine: string, root: string = CERTIFICATION_ROOT): FixtureEvidence[] {
  return scenarioNames(engine, root).map((scenario) => {
    const metaPath = join(root, engine, scenario, 'snapshot.json');
    try {
      JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch (err) {
      throw new Error(`${engine}/${scenario}/snapshot.json 不可读或非法 JSON：${String(err)}`);
    }
    const meta = readMeta({ engine, scenario }, root) as ScenarioMeta & {
      engineVersionSource?: string;
    };
    if (meta.source === 'recorded' && !meta.engineVersion) {
      throw new Error(`${engine}/${scenario} 标为 recorded 但缺 engineVersion（无法计入认证）`);
    }
    return {
      scenario,
      engineVersion: meta.engineVersion,
      engineVersionSource: meta.engineVersionSource,
      source: meta.source,
    };
  });
}

/** 只统计认证场景集合内可认证来源（目前只有 recorded 真机录制）的版本；extra 辅助夹具不计入。 */
function recordedVersions(engine: string, root: string = CERTIFICATION_ROOT): string[] {
  const versions = new Set<string>();
  for (const fixture of certificationFixturesOf(engine, root)) {
    if (isCertifiableSource(fixture.source) && fixture.engineVersion) {
      versions.add(fixture.engineVersion);
    }
  }
  return [...versions].sort();
}

// ------------------------------------------------------------------ 台账

type CertifiedManifest = ReadonlyMap<string, readonly string[]>;
type LedgerEvidenceStatus = 'live' | 'superseded' | 'evicted';

interface CertificationLedgerEntry {
  engine: string;
  version: string;
  scenarios: string[];
  /** S5 台账字段名。 */
  evidenceSha256?: string;
  /** 任务口径的最小别名；与 evidenceSha256 至少有一个。 */
  sha?: string;
  engineVersionSource?: string;
  /** 缺省视为 live（最小台账格式可省略）；superseded / evicted 不支撑认证。 */
  evidenceStatus?: LedgerEvidenceStatus;
  anomalies?: string[];
  recordedAt?: string | null;
  sanitizerPolicy?: string;
  rollbackCompatible?: boolean | 'unknown';
  wireCompatible?: boolean | 'unknown';
}

const LEDGER_EVIDENCE_FILES = ['wire.jsonl', 'expected.json', 'snapshot.json'] as const;

function ledgerShaOf(entry: CertificationLedgerEntry): string | undefined {
  return entry.evidenceSha256 ?? entry.sha;
}

function isLiveLedgerEntry(entry: CertificationLedgerEntry): boolean {
  return (entry.evidenceStatus ?? 'live') === 'live';
}

/**
 * 清单 ↔ 台账的覆盖与 sha 校验。
 *
 * 「台账不能超认证」只对 **probe live** 条目成立：legacy 条目是历史证据记录，
 * 可以保留、可以被核对，但永远不支撑认证；把它们当成「超出认证」会逼人删掉
 * 真实历史证据。空 = 每个认证版本都有恰好一条 live probe 条目、sha 与现场一致，
 * 且没有 live probe 条目超出认证清单。
 */
function ledgerShaProblems(
  entries: readonly CertificationLedgerEntry[],
  manifest: CertifiedManifest,
  root: string,
): string[] {
  const problems: string[] = [];
  for (const [engine, versions] of manifest) {
    for (const version of versions) {
      const label = `${engine}@${version}`;
      const matching = entries.filter(
        (entry) => entry.engine === engine && entry.version === version,
      );
      if (matching.length === 0) {
        problems.push(`${label} 在认证清单里，但台账没有条目（认证不能没有台账）`);
        continue;
      }
      const live = matching.filter(isLiveLedgerEntry);
      if (live.length !== 1) {
        problems.push(`${label} 应有恰好 1 条 live 台账条目，实际 ${live.length} 条`);
        continue;
      }
      const entry = live[0]!;
      if (entry.engineVersionSource !== 'probe') {
        problems.push(
          `${label} 的 live 条目 engineVersionSource=${String(entry.engineVersionSource)}，只有 probe 可支撑认证`,
        );
        continue;
      }
      const recorded = ledgerShaOf(entry);
      if (!recorded) {
        problems.push(`${label} 台账条目缺 evidenceSha256/sha`);
        continue;
      }
      try {
        const actual = evidenceSha256(engine, entry.scenarios, root);
        if (actual !== recorded) {
          problems.push(
            `${label} evidenceSha256 不匹配（台账 ${recorded}，现场 ${actual}）：证据被改或台账过期`,
          );
        }
      } catch (err) {
        problems.push(`${label} 无法重算 evidenceSha256：${String(err)}`);
      }
      // 覆盖必须完整：scenarios[] 少一个场景（且同步改 sha）不得通过。
      let onDisk: string[] = [];
      try {
        onDisk = certificationFixturesOf(engine, root)
          .filter(
            (fixture) =>
              isCertifiableSource(fixture.source) && fixture.engineVersion === version,
          )
          .map((fixture) => fixture.scenario)
          .sort();
      } catch (err) {
        problems.push(`${label} 无法从磁盘派生场景集：${String(err)}`);
      }
      const declared = [...entry.scenarios].sort();
      if (onDisk.length > 0 && declared.join('\u0000') !== onDisk.join('\u0000')) {
        problems.push(
          `${label} 的 scenarios[] 未覆盖磁盘上该版本的全部 recorded 场景` +
            `（台账 ${declared.join(',')}；磁盘 ${onDisk.join(',')}）`,
        );
      }
    }
  }
  for (const entry of entries.filter((item) => isLiveLedgerEntry(item) && item.engineVersionSource === 'probe')) {
    if (!(manifest.get(entry.engine) ?? []).includes(entry.version)) {
      problems.push(
        `${entry.engine}@${entry.version} 是 live probe 台账条目，但不在认证清单里（台账不能超认证）`,
      );
    }
  }
  // 所有 live 条目都必须重算 sha（不只清单内版本）：台账是证据索引，只校验清单会让
  // 「清单之外的过期条目」无声腐烂，也让「改 wire 一字节 → 红」的负例永远无法触发。
  for (const entry of entries.filter(isLiveLedgerEntry)) {
    const label = `${entry.engine}@${entry.version}`;
    if (problems.some((problem) => problem.startsWith(label))) continue;
    const recorded = ledgerShaOf(entry);
    if (!recorded) {
      problems.push(`${label} 台账条目缺 evidenceSha256/sha`);
      continue;
    }
    try {
      const actual = evidenceSha256(entry.engine, entry.scenarios, root);
      if (actual !== recorded) {
        problems.push(
          `${label} evidenceSha256 不匹配（台账 ${recorded}，现场 ${actual}）：证据被改或台账过期`,
        );
      }
    } catch (err) {
      problems.push(`${label} 无法重算 evidenceSha256：${String(err)}`);
    }
  }
  return problems;
}

/**
 * 台账条目的现场证据校验：**所有 live 条目**（含 legacy）的 scenarios[] 必须
 * 仍存在、engineVersion 一致、source=recorded，且与磁盘上该版本的全部 recorded
 * 场景**相等**（子集/多余场景都红）。legacy 条目也要能核对，否则台账就是自说自话。
 */
function ledgerScenarioProblems(
  entries: readonly CertificationLedgerEntry[],
  root: string,
): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    if (!isLiveLedgerEntry(entry)) continue;
    const label = `${entry.engine}@${entry.version}`;
    if (entry.scenarios.length === 0) {
      problems.push(`${label} 的 scenarios 为空（没有场景证据）`);
      continue;
    }
    for (const scenario of entry.scenarios) {
      let meta: ScenarioMeta & { engineVersionSource?: string };
      try {
        meta = readMeta({ engine: entry.engine, scenario }, root) as ScenarioMeta & {
          engineVersionSource?: string;
        };
      } catch (err) {
        problems.push(`${label} 场景 ${scenario} 缺少 live 证据：${String(err)}`);
        continue;
      }
      if (meta.engineVersion !== entry.version) {
        problems.push(
          `${label} 场景 ${scenario} 的现场版本是 ${String(meta.engineVersion)}，不是 ${entry.version}`,
        );
      }
      if (meta.source !== 'recorded') {
        problems.push(`${label} 场景 ${scenario} 的 source=${meta.source}，只有 recorded 可支撑认证`);
      }
      if (entry.engineVersionSource === 'probe' && meta.engineVersionSource !== 'probe') {
        problems.push(
          `${label} 场景 ${scenario} 的现场 engineVersionSource=${String(meta.engineVersionSource)}，不是 probe`,
        );
      }
    }
    let onDisk: string[];
    try {
      onDisk = certificationFixturesOf(entry.engine, root)
        .filter(
          (fixture) =>
            isCertifiableSource(fixture.source) && fixture.engineVersion === entry.version,
        )
        .map((fixture) => fixture.scenario)
        .sort();
    } catch (err) {
      problems.push(`${label} 无法从磁盘派生场景集：${String(err)}`);
      continue;
    }
    const declared = [...entry.scenarios].sort();
    if (onDisk.join('\u0000') !== declared.join('\u0000')) {
      problems.push(
        `${label} 的 scenarios[] 与磁盘 recorded 场景集不相等` +
          `（台账 ${declared.join(',') || '<空>'}；磁盘 ${onDisk.join(',') || '<空>'}）`,
      );
    }
  }
  return problems;
}

/** 清单内版本的来源必须是 probe；flag / legacy-unknown / 缺失一律不得支撑认证。 */
function ledgerProvenanceProblems(
  entries: readonly CertificationLedgerEntry[],
  manifest: CertifiedManifest = CERTIFIED_BY_ENGINE,
): string[] {
  return entries
    .filter(
      (entry) =>
        (manifest.get(entry.engine) ?? []).includes(entry.version) &&
        isLiveLedgerEntry(entry) &&
        entry.engineVersionSource !== 'probe',
    )
    .map(
      (entry) =>
        `${entry.engine}@${entry.version} engineVersionSource=${String(entry.engineVersionSource)}，` +
        '只有 probe 可支撑认证（flag / unknown / legacy-unknown 一律拒绝）',
    );
}

/** spec S6：`omp@18.14.0` 的审批选项令牌化必须显式承认，不能默认为「已验证」。 */
function ledgerAnomalyProblems(entries: readonly CertificationLedgerEntry[]): string[] {
  return entries
    .filter(
      (entry) =>
        entry.engine === 'omp' &&
        entry.version === '18.14.0' &&
        !(entry.anomalies ?? []).includes('approval-options-tokenized'),
    )
    .map(
      (entry) =>
        `${entry.engine}@${entry.version} 缺少显式 anomalies:['approval-options-tokenized']` +
        '（已知令牌化面不得当作已验证）',
    );
}

const LEDGER = readLedger();
const CERTIFIED_VERSION_COUNT = [...CERTIFIED_BY_ENGINE.values()].reduce(
  (sum, versions) => sum + versions.length,
  0,
);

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

  it('probe 证据必须同批认证；legacy 录制只进台账、不得冒充认证', () => {
    // 双向校验的“证据”只指可支撑认证的 probe 证据：legacy-unknown 旧夹具可以
    // 存在（并在台账里如实记录），但不得因为「有 recorded 目录」就被当成已认证。
    for (const engine of snapshotEngines()) {
      for (const fixture of certificationFixturesOf(engine)) {
        if (!isCertifiableSource(fixture.source)) continue;
        if (fixture.engineVersionSource !== 'probe') continue;
        expect(
          certifiedFor(engine),
          `${engine}@${String(fixture.engineVersion)} 有 probe 证据，但不在认证清单里（证据与认证脱节）`,
        ).toContain(fixture.engineVersion!);
      }
    }
  });

  it('extra 辅助探针不进入认证场景集：antigravity capability-probe 1.5.12 不污染 1.6.3', () => {
    const coverage = buildCoverage() as {
      rows?: Array<{ engine: string; scenario: string; status: string; engineVersion?: string }>;
    };
    const rows = coverage.rows ?? [];
    const covered = rows
      .filter((row) => row.engine === 'antigravity' && row.status === 'covered')
      .map((row) => row.scenario)
      .sort();
    const probe = rows.find((row) => row.engine === 'antigravity' && row.scenario === 'capability-probe');

    expect(probe).toMatchObject({ status: 'extra', engineVersion: '1.5.12' });
    expect(covered).not.toContain('capability-probe');
    expect(certificationScenarioNames('antigravity')).toEqual(covered);
    expect(recordedVersions('antigravity')).toEqual(['1.6.3']);
    expect(certifiedFor('antigravity')).toEqual(['1.6.3']);

    // T2 没有 covered 矩阵、dsh 有台账内的矩阵外正式场景：正式集合包含台账场景，但辅助探针仍不得混入。
    const piFormal = certificationScenarioNames('pi');
    expect(piFormal).toContain('basic-turn');
    expect(piFormal).not.toContain('capability-probe');
  });

  it('isCertifiableSource：全来源表驱动，只有 recorded 可作认证证据', () => {
    const expected: Record<ScenarioSource, boolean> = {
      recorded: true,
      derived: false,
      synthetic: false,
      'legacy-unverified': false,
      // 运行期采集：可回放、可导出，但**不是**认证证据（现场帧没有 probe 版本背书）。
      'runtime-capture': false,
      // 事故回放夹具：仅作非认证回归验证。
      incident: false,
    };
    for (const source of Object.keys(expected) as ScenarioSource[]) {
      expect(isCertifiableSource(source), `source=${source}`).toBe(expected[source]);
    }
    // 直接钉死关键负例：legacy-unverified / incident 是合法夹具来源，但**永远不得**作认证证据。
    expect(isCertifiableSource('legacy-unverified')).toBe(false);
    expect(isCertifiableSource('incident')).toBe(false);
    // pi 1.7.0 在 1.8.0 转正事务里归档为 superseded，认证清单切成 `pi: ['1.8.0']`：
    // 旧版本必须回落 uncertified（不得继续冒充活证据）。
    expect(certificationStatusFor('pi', '1.7.0')).toBe('uncertified');
    expect(isVersionCertified('pi', '1.7.0')).toBe(false);
    // 观察期三态从当前清单动态取一个真实版本，避免每代晋级都手改硬编码版本号；
    // 观察期版本不得被升级闸当成 certified，关闭观察期后才视同 certified。
    // 全部引擎已转正时观察期清单为空（当前状态），只断言没有版本被误标为 probation；
    // 未来出现新的观察期版本会自动恢复下面的三态断言。
    const probationEngine = (Object.keys(ENGINE_PROBATION_VERSIONS) as Array<
      keyof typeof ENGINE_PROBATION_VERSIONS
    >).find((engine) => (ENGINE_PROBATION_VERSIONS[engine]?.length ?? 0) > 0);
    const probationVersion = probationEngine
      ? ENGINE_PROBATION_VERSIONS[probationEngine]?.[0]
      : undefined;
    if (probationEngine && probationVersion) {
      // 观察期开关显式固定（不读进程环境），避免 CS_PROBATION=0 的跑法把这条断言打偏。
      setProbationEnabledForTest(true);
      try {
        expect(certificationStatusFor(probationEngine, probationVersion)).toBe('probation');
        expect(isVersionCertified(probationEngine, probationVersion)).toBe(false);
      } finally {
        setProbationEnabledForTest(undefined);
      }
      setProbationEnabledForTest(false);
      try {
        expect(certificationStatusFor(probationEngine, probationVersion, { probationEnabled: false })).toBe('certified');
        expect(isVersionCertified(probationEngine, probationVersion)).toBe(true);
      } finally {
        setProbationEnabledForTest(undefined);
      }
    } else {
      expect(Object.values(ENGINE_PROBATION_VERSIONS).flat()).toEqual([]);
    }
  });

  it('validateScenarioMeta：缺 source / 空 protocolGen / 非法 source 必须抛错', () => {
    const base = {
      description: 'x',
      protocolGen: 'demo.v1',
      source: 'recorded',
      normalizer: 'demo',
      driverType: 'adapter',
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
        label: '缺 driverType',
        raw: { ...base, driverType: undefined },
        pattern: /driverType/,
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
    // 真实基线当前全部为 recorded（legacy 夹具已全部重录或退役）；用独立 mkdtemp 根
    // 证明即便文件带完整 engineVersion，非 recorded 来源也绝不会被 recordedVersions 计入认证。
    const synthRoot = mkdtempSync(join(tmpdir(), 'engine-cert-nonrec-'));
    try {
      for (const [scenario, source, ver] of [
        ['legacy-s', 'legacy-unverified', '9.0.1'],
        ['synth-s', 'synthetic', '9.0.2'],
        ['derived-s', 'derived', '9.0.3'],
        ['live-s', 'recorded', '9.9.9'],
      ] as const) {
        const dir = join(synthRoot, 'opencode', scenario);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'snapshot.json'),
          JSON.stringify({
            description: `test ${source}`,
            engineVersion: ver,
            protocolGen: 'opencode.sse.v2',
            source,
            normalizer: 'opencode.onSse',
            driverType: 'adapter',
          }),
        );
      }
      expect(isCertifiableSource('legacy-unverified')).toBe(false);
      expect(isCertifiableSource('synthetic')).toBe(false);
      expect(isCertifiableSource('derived')).toBe(false);
      expect(isCertifiableSource('recorded')).toBe(true);
      expect(recordedVersions('opencode', synthRoot)).toEqual(['9.9.9']);
    } finally {
      rmSync(synthRoot, { recursive: true, force: true });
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

  it('认证清单的引擎键必须都在 recorder 能力集内（缺录制通道不得认证）', () => {
    for (const engine of ENGINES) {
      expect(
        () => engineDefaults(engine),
        `${engine} 在认证清单里，但 recorder 没有它的录制通道（能力集之外不得认证）`,
      ).not.toThrow();
    }
  });

  it('认证台账已落地且为合法结构（空台账不得当通过）', () => {
    expect(existsSync(LEDGER_PATH), `缺少认证台账 ${LEDGER_PATH}`).toBe(true);
    expect(LEDGER.version).toBe(1);
    expect(Array.isArray(LEDGER.entries)).toBe(true);
    // 空台账 = 没有任何证据身份；只要还有认证引擎键/认证版本，就必须红。
    expect(
      LEDGER.entries.length,
      '认证台账为空：不允许用空台账把「未实现证据门」变成绿',
    ).toBeGreaterThan(0);
    for (const entry of LEDGER.entries) {
      expect(typeof entry.engine, '台账条目缺 engine').toBe('string');
      expect(typeof entry.version, '台账条目缺 version').toBe('string');
      expect(Array.isArray(entry.scenarios), '台账条目缺 scenarios').toBe(true);
    }
  });

  it('清单为空只能由「没有 probe 证据」解释：出现 probe 条目必须同批进清单', () => {
    const probeEntries = LEDGER.entries.filter(
      (entry: CertificationLedgerEntry) =>
        isLiveLedgerEntry(entry) && entry.engineVersionSource === 'probe',
    );
    for (const entry of probeEntries) {
      expect(
        certifiedFor(entry.engine),
        `${entry.engine}@${entry.version} 已有 live probe 台账，必须同批写进认证清单`,
      ).toContain(entry.version);
    }
    if (CERTIFIED_VERSION_COUNT === 0) {
      expect(
        probeEntries,
        '认证清单为空，但台账里已有 probe 证据：清单与证据脱节',
      ).toEqual([]);
    }
  });

  it('台账：清单每个版本都有恰好一条 live probe 条目，sha 与现场三件套一致', () => {
    expect(
      ledgerShaProblems(LEDGER.entries, CERTIFIED_BY_ENGINE, CERTIFICATION_ROOT),
      '台账覆盖/sha 校验失败',
    ).toEqual([]);
  });

  it('台账：所有 live 条目的 scenarios 与磁盘 recorded 场景集相等', () => {
    expect(
      ledgerScenarioProblems(LEDGER.entries, CERTIFICATION_ROOT),
      '台账场景现场校验失败',
    ).toEqual([]);
  });

  it('台账：清单内版本的 engineVersionSource 必须是 probe', () => {
    expect(ledgerProvenanceProblems(LEDGER.entries), '台账来源校验失败').toEqual([]);
  });

  it('台账：omp@18.14.0 必须显式 anomalies', () => {
    expect(ledgerAnomalyProblems(LEDGER.entries), '台账 anomaly 校验失败').toEqual([]);
  });

  it('台账：rollbackCompatible / wireCompatible 合法三态校验，历史缺省视为 unknown', () => {
    const validStates = new Set<unknown>([true, false, 'unknown']);
    for (const entry of LEDGER.entries as CertificationLedgerEntry[]) {
      if (entry.rollbackCompatible !== undefined) {
        expect(validStates.has(entry.rollbackCompatible)).toBe(true);
      }
      if (entry.wireCompatible !== undefined) {
        expect(validStates.has(entry.wireCompatible)).toBe(true);
      }
      const effWire = effectiveWireCompatible(entry);
      expect(validStates.has(effWire)).toBe(true);
      if (entry.wireCompatible === undefined) {
        expect(effWire).toBe('unknown');
      }
    }
  });
});

/**
 * 台账校验器的合成证据用例。
 *
 * 为什么单独存在：真实台账只有 legacy 历史证据（没有 probe），sha/溯源/覆盖的
 * 反例无法由现场数据触发；校验器本身写错仍可能「全绿」。这里用 mkdtemp 里的
 * 最小夹具把每条判据都真实触发一次（合法零问题 + 每类反例报红），
 * 保证「改坏实现会红」。
 */
describe('认证台账校验器（合成证据，防止空台账让断言空转）', () => {
  let synthRoot: string;

  beforeEach(() => {
    synthRoot = mkdtempSync(join(tmpdir(), 'engine-cert-ledger-'));
  });

  afterEach(() => {
    rmSync(synthRoot, { recursive: true, force: true });
  });

  function writeScenario(
    engine: string,
    scenario: string,
    options: {
      version?: string;
      source?: ScenarioSource;
      engineVersionSource?: string | undefined;
      wire?: string;
      expected?: string;
    } = {},
  ): void {
    const dir = join(synthRoot, engine, scenario);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'wire.jsonl'), options.wire ?? '{"frame":1}\n');
    writeFileSync(join(dir, 'expected.json'), options.expected ?? '{"ok":true}\n');
    writeFileSync(
      join(dir, 'snapshot.json'),
      `${JSON.stringify(
        {
          description: 'synthetic ledger fixture',
          engineVersion: options.version ?? '0.2.2-rc.1',
          protocolGen: 'dsh.follow.v1',
          source: options.source ?? 'recorded',
          normalizer: 'dsh.normalizeFollowItem',
          driverType: 'adapter',
          engineVersionSource: options.engineVersionSource ?? 'probe',
        },
        null,
        2,
      )}\n`,
    );
  }

  function entryFor(
    engine: string,
    version: string,
    scenarios: string[],
    overrides: Partial<CertificationLedgerEntry> = {},
  ): CertificationLedgerEntry {
    // 反例条目可能故意引用不存在的场景；此时用一个占位 sha，让场景校验先报红。
    const complete = scenarios.every((scenario) =>
      LEDGER_EVIDENCE_FILES.every((file) => existsSync(join(synthRoot, engine, scenario, file))),
    );
    return {
      engine,
      version,
      scenarios,
      evidenceSha256: complete ? evidenceSha256(engine, scenarios, synthRoot) : '0'.repeat(64),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
      anomalies: [],
      ...overrides,
    };
  }

  function manifestOf(pairs: Array<[string, string[]]>): CertifiedManifest {
    return new Map(pairs);
  }

  it('合法条目零问题（清单覆盖 + sha 一致）', () => {
    writeScenario('dsh', 'basic-turn');
    const entry = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    expect(
      ledgerShaProblems([entry], manifestOf([['dsh', ['0.2.2-rc.1']]]), synthRoot),
    ).toEqual([]);
    expect(ledgerScenarioProblems([entry], synthRoot)).toEqual([]);
  });

  it('sha 覆盖 wire.jsonl / expected.json / snapshot.json：改任一字节都报红', () => {
    writeScenario('dsh', 'basic-turn');
    const entry = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    const manifest = manifestOf([['dsh', ['0.2.2-rc.1']]]);
    expect(ledgerShaProblems([entry], manifest, synthRoot)).toEqual([]);

    // 只改 expected.json（回放真值锚），wire 与版本声明不动。
    writeFileSync(join(synthRoot, 'dsh', 'basic-turn', 'expected.json'), '{"ok":false}\n');
    expect(
      ledgerShaProblems([entry], manifest, synthRoot).some((problem) =>
        problem.includes('evidenceSha256 不匹配'),
      ),
      '改 expected.json 未被 sha 抓住',
    ).toBe(true);

    // 恢复 expected，只改 snapshot.json 的 description（engineVersion 不变）。
    writeFileSync(join(synthRoot, 'dsh', 'basic-turn', 'expected.json'), '{"ok":true}\n');
    const snapshotPath = join(synthRoot, 'dsh', 'basic-turn', 'snapshot.json');
    const meta = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    writeFileSync(snapshotPath, `${JSON.stringify({ ...meta, description: 'tampered' }, null, 2)}\n`);
    expect(
      ledgerShaProblems([entry], manifest, synthRoot).some((problem) =>
        problem.includes('evidenceSha256 不匹配'),
      ),
      '改 snapshot.json 未被 sha 抓住',
    ).toBe(true);

    // 恢复 snapshot，只改 wire.jsonl 一帧。
    writeFileSync(snapshotPath, `${JSON.stringify(meta, null, 2)}\n`);
    writeFileSync(join(synthRoot, 'dsh', 'basic-turn', 'wire.jsonl'), '{"frame":2}\n');
    expect(
      ledgerShaProblems([entry], manifest, synthRoot).some((problem) =>
        problem.includes('evidenceSha256 不匹配'),
      ),
      '改 wire.jsonl 未被 sha 抓住',
    ).toBe(true);
  });

  it('清单版本没有台账条目、重复 live、live 条目超出清单都报红', () => {
    writeScenario('dsh', 'basic-turn');
    const entry = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    const manifest = manifestOf([['dsh', ['0.2.2-rc.1']]]);

    expect(
      ledgerShaProblems([], manifest, synthRoot).some((problem) => problem.includes('没有条目')),
    ).toBe(true);

    const duplicate = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    expect(
      ledgerShaProblems([entry, duplicate], manifest, synthRoot).some((problem) =>
        problem.includes('恰好 1 条 live'),
      ),
    ).toBe(true);

    expect(
      ledgerShaProblems([entry], manifestOf([]), synthRoot).some((problem) =>
        problem.includes('不在认证清单'),
      ),
    ).toBe(true);
  });

  it('evidenceStatus 为 superseded / evicted 的条目不能支撑认证', () => {
    writeScenario('dsh', 'basic-turn');
    const manifest = manifestOf([['dsh', ['0.2.2-rc.1']]]);
    for (const status of ['superseded', 'evicted'] as const) {
      const entry = entryFor('dsh', '0.2.2-rc.1', ['basic-turn'], { evidenceStatus: status });
      expect(
        ledgerShaProblems([entry], manifest, synthRoot).some((problem) =>
          problem.includes('恰好 1 条 live'),
        ),
        `evidenceStatus=${status} 仍被当作 live`,
      ).toBe(true);
      // 非 live 条目本身不参与场景现场校验（由清单覆盖断言判红）。
      expect(ledgerScenarioProblems([entry], synthRoot)).toEqual([]);
    }
  });

  it('场景缺失 / 版本不一致 / source 非 recorded 都报红', () => {
    writeScenario('dsh', 'basic-turn');
    const missingScenario = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel'], {
      evidenceSha256: '0'.repeat(64),
    });
    expect(
      ledgerScenarioProblems([missingScenario], synthRoot).some((problem) =>
        problem.includes('缺少 live 证据'),
      ),
    ).toBe(true);

    writeScenario('dsh', 'cancel', { version: '0.2.1' });
    const versionMismatch = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel']);
    expect(
      ledgerScenarioProblems([versionMismatch], synthRoot).some((problem) =>
        problem.includes('现场版本是 0.2.1'),
      ),
    ).toBe(true);

    writeScenario('dsh', 'cancel', { version: '0.2.2-rc.1', source: 'synthetic' });
    const notRecorded = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel']);
    expect(
      ledgerScenarioProblems([notRecorded], synthRoot).some((problem) =>
        problem.includes('source=synthetic'),
      ),
    ).toBe(true);

    writeScenario('dsh', 'cancel', { engineVersionSource: 'flag' });
    const flagScenario = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel']);
    expect(
      ledgerScenarioProblems([flagScenario], synthRoot).some((problem) =>
        problem.includes('现场 engineVersionSource=flag'),
      ),
      '台账标 probe 时，逐场景来源也必须是 probe',
    ).toBe(true);

    const emptyScenarios = entryFor('dsh', '0.2.2-rc.1', []);
    expect(
      ledgerScenarioProblems([emptyScenarios], synthRoot).some((problem) =>
        problem.includes('scenarios 为空'),
      ),
    ).toBe(true);
  });

  it('_archive 不参与认证引擎枚举', () => {
    writeScenario('dsh', 'basic-turn');
    mkdirSync(join(synthRoot, '_archive', 'antigravity', '1.0.0'), { recursive: true });
    expect(snapshotEngines(synthRoot)).toEqual(['dsh']);
  });

  it('engineVersionSource 只有 probe 可支撑认证', () => {
    const manifest = manifestOf([['dsh', ['0.2.2-rc.1']]]);
    expect(ledgerProvenanceProblems([entryFor('dsh', '0.2.2-rc.1', [])], manifest)).toEqual([]);
    for (const source of ['flag', 'legacy-unknown', 'unknown', undefined]) {
      const entry = entryFor('dsh', '0.2.2-rc.1', [], {
        engineVersionSource: source,
      });
      const problems = ledgerProvenanceProblems([entry], manifest);
      expect(
        problems.some((problem) => problem.includes(`engineVersionSource=${String(source)}`)),
        `engineVersionSource=${String(source)} 未被拒绝`,
      ).toBe(true);
    }
  });

  it('台账 scenarios[] 必须是磁盘该版本 recorded 场景的完整集合（子集/多余都红）', () => {
    writeScenario('dsh', 'basic-turn');
    writeScenario('dsh', 'cancel');

    const subset = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    expect(
      ledgerScenarioProblems([subset], synthRoot).some((problem) =>
        problem.includes('与磁盘 recorded 场景集不相等'),
      ),
      '少场景（且 sha 同步重算）仍须报红',
    ).toBe(true);

    const superset = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel', 'ghost']);
    expect(
      ledgerScenarioProblems([superset], synthRoot).some((problem) =>
        problem.includes('与磁盘 recorded 场景集不相等'),
      ),
      '台账多出磁盘不存在的场景仍须报红',
    ).toBe(true);

    const complete = entryFor('dsh', '0.2.2-rc.1', ['basic-turn', 'cancel']);
    expect(ledgerScenarioProblems([complete], synthRoot)).toEqual([]);
  });

  it('omp@18.14.0 缺显式 anomalies 报红，显式承认后放行', () => {
    const missing = entryFor('omp', '18.14.0', [], { anomalies: [] });
    expect(
      ledgerAnomalyProblems([missing]).some((problem) =>
        problem.includes('approval-options-tokenized'),
      ),
    ).toBe(true);
    const acknowledged = entryFor('omp', '18.14.0', [], {
      anomalies: ['approval-options-tokenized'],
    });
    expect(ledgerAnomalyProblems([acknowledged])).toEqual([]);
  });

  it('readLedger 拒绝非法 wireCompatible，历史条目缺省按 unknown 解释且不报错', () => {
    const ledgerPath = join(synthRoot, 'wire-compat-ledger.json');
    writeScenario('dsh', 'basic-turn');
    const legacyEntry = entryFor('dsh', '0.2.2-rc.1', ['basic-turn']);
    writeFileSync(ledgerPath, JSON.stringify({ version: 1, entries: [legacyEntry] }, null, 2));
    const parsedLegacy = readLedger(ledgerPath);
    expect(effectiveWireCompatible(parsedLegacy.entries[0])).toBe('unknown');

    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        entries: [{ ...legacyEntry, wireCompatible: 'maybe' }],
      }),
    );
    expect(() => readLedger(ledgerPath)).toThrow(/wireCompatible/);
  });
});
