/**
 * engine-scenario-coverage — 把「引擎 × 场景」的覆盖状态生成成一张**机器可读总表**。
 *
 * 现在覆盖信息散在四处：矩阵基线（`test/engineScenarioMatrix.test.ts` 的 SCENARIOS）、
 * 按引擎追加（`scripts/engine-scenario-extras.json`）、缺口登记
 * （`scripts/engine-scenario-gaps.json` 的 scenarios/planned）、以及磁盘夹具本身。
 * 人读要交叉三份文件才能回答「backend 到底覆盖了多少」，容易漏。
 *
 * 本脚本产出一张表（`scripts/engine-scenario-coverage.json`），每格一个状态：
 *   · covered  —— 基线/追加要求它，且磁盘有 recorded 夹具；
 *   · extra    —— 磁盘有 recorded 夹具，但不在该引擎的要求里（额外证据）；
 *   · missing  —— 要求了但没夹具（门禁应当已红，这里如实标出）；
 *   · planned  —— 未录制且已登记为 planned（当前的 auto-retry 属此类：架构上不可录）；
 *   · legacy   —— 有夹具但不是 recorded（如 opencode/pi 的 legacy-unverified）；
 *   · absent   —— 没要求、没夹具、也没登记。
 *
 * 真值来源全部读现有文件，**不复制清单**；`--check` 供测试断言「表与磁盘一致」。
 *
 * 用法：
 *   node scripts/engine-scenario-coverage.mjs --write     # 重写总表
 *   node scripts/engine-scenario-coverage.mjs --check     # 与磁盘不一致则退出码 1
 *   node scripts/engine-scenario-coverage.mjs --json      # 打印到 stdout
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DEFAULT_PATHS = Object.freeze({
  snapshots: join(ROOT, 'test', 'snapshots'),
  matrixTest: join(ROOT, 'test', 'engineScenarioMatrix.test.ts'),
  extraFile: join(ROOT, 'scripts', 'engine-scenario-extras.json'),
  gapsFile: join(ROOT, 'scripts', 'engine-scenario-gaps.json'),
  tiersFile: join(ROOT, 'src', 'shared', 'engineTiers.ts'),
  capabilitiesFile: join(ROOT, 'src', 'shared', 'engineCapabilities.ts'),
  observerFile: join(ROOT, 'scripts', 'engine-recorders', 'observer.mjs'),
  capabilityBaselineFile: join(ROOT, 'scripts', 'engine-capability-scenario-baseline.json'),
  output: join(ROOT, 'scripts', 'engine-scenario-coverage.json'),
});
let PATHS = DEFAULT_PATHS;

/** 矩阵基线场景（单一真源：矩阵测试源码）。 */
function baselineScenarios() {
  const source = readFileSync(PATHS.matrixTest, 'utf8');
  const block = /const SCENARIOS = \[([\s\S]*?)\] as const;/.exec(source);
  if (!block) throw new Error('无法从矩阵测试解析 SCENARIOS');
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

/** 全部引擎 + 档位（单一真源：engineTiers 的 ENGINE_TIER）。 */
function allEngines() {
  const source = readFileSync(PATHS.tiersFile, 'utf8');
  // 形式是 `export const ENGINE_TIER: Record<EngineId, EngineTier> = Object.freeze({ ... });`
  const block = /export const ENGINE_TIER[^=]*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(source);
  if (!block) throw new Error('无法从 engineTiers 解析 ENGINE_TIER');
  return [...block[1].matchAll(/^\s*([a-z][a-z-]*):\s*([12]),/gm)].map((match) => ({
    engine: match[1],
    tier: Number(match[2]),
  }));
}

function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`缺少 ${label}：${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

const DRIVER_TYPES = new Set(['adapter', 'normalize-only', 'production-composition']);

export function inferDriverType(meta, label = 'snapshot.json') {
  if (typeof meta?.driverType === 'string' && DRIVER_TYPES.has(meta.driverType)) {
    return meta.driverType;
  }
  throw new Error(`${label} 缺少合法显式 driverType（禁止缺省推断为 adapter）`);
}

export function isAdapterEquivalentDriver(driverType) {
  return driverType === 'adapter' || driverType === 'production-composition';
}

/** 磁盘夹具：`engine/scenario` → snapshot.source（缺 snapshot 视为无夹具）。 */
function fixtureSources() {
  const out = new Map();
  if (!existsSync(PATHS.snapshots)) return out;
  for (const engine of readdirSync(PATHS.snapshots, { withFileTypes: true })) {
    if (!engine.isDirectory() || engine.name.startsWith('_')) continue;
    for (const scenario of readdirSync(join(PATHS.snapshots, engine.name), { withFileTypes: true })) {
      if (!scenario.isDirectory() || scenario.name.startsWith('_')) continue;
      const snapshot = join(PATHS.snapshots, engine.name, scenario.name, 'snapshot.json');
      if (!existsSync(snapshot)) continue;
      try {
        const meta = JSON.parse(readFileSync(snapshot, 'utf8'));
        out.set(`${engine.name}/${scenario.name}`, {
          source: String(meta.source ?? 'unknown'),
          engineVersion: typeof meta.engineVersion === 'string' ? meta.engineVersion : undefined,
          driverType: inferDriverType(meta, snapshot),
        });
      } catch {
        out.set(`${engine.name}/${scenario.name}`, { source: 'broken' });
      }
    }
  }
  return out;
}

/** 报告用汇总（doctor / candidate-eval 共用）：计数 + 未覆盖格详情（blocked 带解锁单）。 */
export function coverageSummary() {
  const coverage = buildCoverage();
  const blockedCells = coverage.rows
    .filter((row) => row.status === 'blocked')
    .map((row) => ({
      engine: row.engine,
      scenario: row.scenario,
      reason: row.reason ?? '',
      ...(row.unblock === undefined ? {} : { unblock: row.unblock }),
    }));
  const naCells = coverage.rows
    .filter((row) => row.status === 'n/a')
    .map((row) => ({ engine: row.engine, scenario: row.scenario, reason: row.reason ?? '' }));
  return {
    covered: coverage.summary.covered ?? 0,
    extra: coverage.summary.extra ?? 0,
    legacy: coverage.summary.legacy ?? 0,
    plannedScenarios: coverage.summary.plannedScenarios ?? 0,
    nA: coverage.summary['n/a'] ?? 0,
    blocked: coverage.summary.blocked ?? 0,
    notRecordableScenarios: coverage.summary.notRecordableScenarios ?? 0,
    driftEngines: coverage.summary.driftEngines ?? 0,
    missing: coverage.summary.missing ?? 0,
    rows: coverage.rows.length,
    // 未覆盖格详情：读报告的人不必再跑一次 coverage 或翻 gaps JSON。
    blockedCells,
    naCells,
  };
}

/** 严格档判定（纯函数：main 与测试共用，避免「脚本内联逻辑无法在单测里证明会红」）。 */
export function strictFailuresFor(summary, rows, flags = {}) {
  const failures = [];
  if (flags.drift === true && (summary.unregisteredDrift ?? 0) > 0) {
    failures.push(`unregisteredDrift=${summary.unregisteredDrift}`);
  }
  if (flags.legacy === true && (summary.legacy ?? 0) > 0) {
    failures.push(`legacy=${summary.legacy}`);
  }
  if (flags.blocked === true && (summary.blocked ?? 0) > 0) {
    const cells = (rows ?? [])
      .filter((row) => row.status === 'blocked')
      .map((row) => `${row.engine}/${row.scenario}`);
    failures.push(`blocked=${summary.blocked}（${cells.join(', ')}）`);
  }
  return failures;
}

export function buildCoverage() {
  const tiers = allEngines();
  const engines = tiers.map((item) => item.engine);
  const tierOf = new Map(tiers.map((item) => [item.engine, item.tier]));
  const baseline = baselineScenarios();
  const extras = readJson(PATHS.extraFile, 'extras 清单').extras ?? {};
  const gaps = readJson(PATHS.gapsFile, '缺口清单');
  const gapScenarios = new Set((gaps.scenarios ?? []).map((item) => item.scenario));
  const planned = new Set((gaps.planned ?? []).map((item) => item.scenario));
  /** 全局「不可录制」场景（引擎无关，如 auto-retry 在 SessionManager 层）：不铺逐引擎行。 */
  const notRecordable = new Set((gaps.notRecordable ?? []).map((item) => item.scenario));
  /** 明确「录不了」的格子（engine/scenario）：状态记 n/a，与「还没录」区分开。 */
  const unrecordable = new Set(
    (gaps.unrecordable ?? []).map((item) => `${item.engine}/${item.scenario}`),
  );
  /** 环境阻塞（缺凭据/缺 CLI 等本机事实）：状态记 blocked —— 不是「欠账」，是「现在录不了」。 */
  const blockedReasons = new Map(
    (gaps.environmentBlocked ?? []).map((item) => [`${item.engine}/${item.scenario}`, item.reason]),
  );
  const environmentBlocked = new Set(blockedReasons.keys());
  /** 解锁检查单（每条命令可照抄）：随 blocked 行一起输出，避免「知道被卡但不知道怎么解」。 */
  const unblockHints = new Map(
    (gaps.environmentBlocked ?? [])
      .filter((item) => typeof item.unblock === 'string' && item.unblock.length > 0)
      .map((item) => [`${item.engine}/${item.scenario}`, item.unblock]),
  );
  /** n/a 格子的解释（unrecordable 逐格理由）也带进表，读表的人不用再翻 gaps JSON。 */
  const unrecordableReasons = new Map(
    (gaps.unrecordable ?? []).map((item) => [`${item.engine}/${item.scenario}`, item.reason]),
  );
  const fixtures = fixtureSources();

  const scenarios = new Set([
    ...baseline,
    ...planned,
    ...gapScenarios,
    ...(gaps.unrecordable ?? []).map((item) => item.scenario),
    ...notRecordable,
    ...(gaps.environmentBlocked ?? []).map((item) => item.scenario),
  ]);
  for (const list of Object.values(extras)) for (const scenario of list) scenarios.add(scenario);
  for (const key of fixtures.keys()) scenarios.add(key.split('/')[1]);

  const rows = [];
  for (const engine of engines) {
    // 基础 10 场景只对 T1 强制（矩阵的 tier1）；T2 只吃自己的 extras。
    const required = new Set([
      ...(tierOf.get(engine) === 1 ? baseline : []),
      ...(extras[engine] ?? []),
    ]);
    for (const scenario of [...scenarios].sort()) {
      const fixture = fixtures.get(`${engine}/${scenario}`);
      const source = fixture?.source;
      const recorded = source === 'recorded';
      let status;
      if (!recorded && unrecordable.has(`${engine}/${scenario}`)) status = 'n/a';
      else if (!recorded && environmentBlocked.has(`${engine}/${scenario}`)) status = 'blocked';
      else if (recorded && required.has(scenario)) status = 'covered';
      else if (recorded) status = 'extra';
      else if (required.has(scenario)) status = 'missing';
      else if (source !== undefined) status = 'legacy';
      else status = 'absent';
      // planned 是**全局场景级**登记（auto-retry 这种架构上不可录的），
      // 逐引擎铺 9 行只是噪音 —— 单独放进 planned 列表。
      if (status === 'absent') continue;
      const cellKey = `${engine}/${scenario}`;
      const cellReason =
        status === 'blocked' ? blockedReasons.get(cellKey) : status === 'n/a' ? unrecordableReasons.get(cellKey) : undefined;
      rows.push({
        engine,
        scenario,
        status,
        ...(source === undefined ? {} : { source }),
        ...(fixture?.driverType === undefined ? {} : { driverType: fixture.driverType }),
        ...(fixture?.engineVersion === undefined ? {} : { engineVersion: fixture.engineVersion }),
        ...(cellReason === undefined ? {} : { reason: cellReason }),
        ...(unblockHints.has(cellKey) ? { unblock: unblockHints.get(cellKey) } : {}),
      });
    }
  }

  const summary = {};
  const byEngine = {};
  const byDriverType = {
    adapter: 0,
    'normalize-only': 0,
    'production-composition': 0,
    adapterEquivalent: 0,
  };
  for (const row of rows) {
    summary[row.status] = (summary[row.status] ?? 0) + 1;
    const bucket = (byEngine[row.engine] ??= {});
    bucket[row.status] = (bucket[row.status] ?? 0) + 1;
    if (row.driverType !== undefined) {
      byDriverType[row.driverType] = (byDriverType[row.driverType] ?? 0) + 1;
      if (isAdapterEquivalentDriver(row.driverType)) byDriverType.adapterEquivalent += 1;
    }
  }
  // 每引擎一行小计：让「某引擎 covered=0」一眼可见（opencode/pi 目前就是这种）。
  for (const engine of engines) {
    const bucket = (byEngine[engine] ??= {});
    bucket.total = Object.entries(bucket).reduce((sum, [key, value]) => (key === 'total' ? sum : sum + value), 0);
  }

  // 版本漂移：同一引擎的 recorded 夹具里出现多个 engineVersion，说明有场景停留在旧版本
  // （要么重录，要么确认旧版本仍可接受）。这里只做**如实列出**，不做判断。
  const versionsByEngine = new Map();
  for (const row of rows) {
    if (row.status !== 'covered' && row.status !== 'extra') continue;
    if (row.engineVersion === undefined) continue;
    const list = versionsByEngine.get(row.engine) ?? new Map();
    const scenarios = list.get(row.engineVersion) ?? [];
    scenarios.push(row.scenario);
    list.set(row.engineVersion, scenarios);
    versionsByEngine.set(row.engine, list);
  }
  const driftNotes = new Set((gaps.versionDrift ?? []).map((note) => note.engine));
  const versionDrift = [...versionsByEngine.entries()]
    .filter(([, versions]) => versions.size > 1)
    .map(([engine, versions]) => ({
      engine,
      // 已登记解释的漂移是**受控**漂移（如 dsh 的旧协议参照夹具）；未登记的才是事故。
      registered: driftNotes.has(engine),
      versions: [...versions.entries()]
        .map(([engineVersion, scenarios]) => ({ engineVersion, scenarios: scenarios.sort() }))
        .sort((a, b) => a.engineVersion.localeCompare(b.engineVersion)),
    }));
  const unregisteredDrift = versionDrift.filter((entry) => !entry.registered).length;

  const plannedList = (gaps.planned ?? []).map((item) => ({
    scenario: item.scenario,
    reason: item.reason,
  }));
  const notRecordableList = (gaps.notRecordable ?? []).map((item) => ({
    scenario: item.scenario,
    reason: item.reason,
  }));

  return {
    note: '引擎 × 场景覆盖总表（由 scripts/engine-scenario-coverage.mjs 生成；真值来自矩阵基线 + extras + 缺口清单 + 磁盘夹具，勿手改）',
    baseline,
    engines,
    summary: {
      ...summary,
      byEngine,
      byDriverType,
      plannedScenarios: plannedList.length,
      notRecordableScenarios: notRecordableList.length,
      driftEngines: versionDrift.length,
      unregisteredDrift,
    },
    // 同一引擎的多版本夹具（陈旧信号）：空数组表示该引擎所有夹具同版本。
    versionDrift,
    // 全局「待录/不可录」场景（不属于任何单个引擎要求）：auto-retry 属此类。
    planned: plannedList,
    // 全局「不可录制」场景（引擎无关）：与逐引擎的 n/a 区分开。
    notRecordable: notRecordableList,
    rows,
  };
}

/** 能力面 -> `observer.mjs#assertScenarioOutcome` 已带结局断言的场景映射。 */
export const CAPABILITY_FACE_SCENARIO_MAP = Object.freeze({
  steer: 'steer',
  steerAck: 'steer-ack',
  steerCancel: 'steer-cancel',
  compact: 'compact',
  subagentRoles: 'subagent',
  askUserForm: 'question',
  askUserFreeText: 'question-free-text',
  planStream: 'plan',
  backgroundLedger: 'background',
  turnEnvelope: 'basic-turn',
  usageMetering: 'basic-turn',
  subagentCards: 'subagent',
  subagentCardFields: 'subagent',
  inFlightUsage: 'basic-turn',
  commandCatalog: 'basic-turn',
  swarm: 'basic-turn',
  swarmState: 'basic-turn',
  tower: 'basic-turn',
  towerState: 'basic-turn',
  goal: 'capability-probe',
  goalState: 'capability-probe',
  fork: 'capability-probe',
  contextWindowPush: 'capability-probe',
  thinkingTier: 'capability-probe',
  modelDocDetection: 'capability-probe',
  nativeInject: 'capability-probe',
  nativeDocumentAttach: 'capability-probe',
  nativeSkillPrompt: 'skill-prompt',
  nativeSlashCommand: 'capability-probe',
  goalLiveEdit: 'capability-probe',
  builtinAgentSwitches: 'capability-probe',
  builtinAgentTakeovers: 'capability-probe',
});

/**
 * 引擎级覆盖：同一能力面在不同引擎上由不同场景证明（例如 codex 的后台账本
 * 来自 spawn_agent 广播，证据落在 subagent；omp 的计划流走 todo 的 plan.update，
 * 证据落在 todowrite）。未列出的组合仍按上面的全局映射。
 */
export const CAPABILITY_FACE_SCENARIO_OVERRIDES = Object.freeze({
  codex: Object.freeze({ backgroundLedger: 'subagent' }),
  omp: Object.freeze({ planStream: 'todowrite', askUserFreeText: 'question-choice-free-text' }),
});

/** 从 `observer.mjs` 的 `assertScenarioOutcome` 提取真正有结局断言的场景集（不造第二份清单）。 */
export function parseAssertedOutcomeScenarios(observerSource) {
  const fnMatch = /export function assertScenarioOutcome\b[\s\S]*?\n\}/.exec(observerSource);
  const body = fnMatch ? fnMatch[0] : observerSource;
  const out = new Set(['basic-turn']);
  for (const m of body.matchAll(/scenario\s*===\s*'([a-z0-9-]+)'/g)) {
    out.add(m[1]);
  }
  return out;
}

/** 从 `src/shared/engineCapabilities.ts` 解析全部 33 面与各引擎声明为 `native` 的面。 */
export function parseNativeCapabilityFaces(capSource) {
  const faceIdBlock = /export type CapabilityFaceId\s*=([\s\S]*?);/.exec(capSource);
  const allFaces = faceIdBlock
    ? [...faceIdBlock[1].matchAll(/\|\s*'([a-zA-Z0-9_]+)'/g)].map((m) => m[1])
    : [];
  const capIdx = capSource.indexOf('export const ENGINE_CAPABILITIES');
  const body = capIdx >= 0 ? capSource.slice(capIdx) : capSource;
  const endMatch = /\n\}\s*(?:satisfies\b[\s\S]*?;|;)/.exec(body);
  const table = endMatch ? body.slice(0, endMatch.index) : body;
  const nativeByEngine = {};
  const engines = [];
  const engineHeaderRe = /^ {2}'?([a-z][a-z0-9-]*)'?:\s*\{/gm;
  const headers = [...table.matchAll(engineHeaderRe)];
  for (let i = 0; i < headers.length; i += 1) {
    const eng = headers[i][1];
    const start = headers[i].index;
    const end = i + 1 < headers.length ? headers[i + 1].index : table.length;
    const chunk = table.slice(start, end);
    const natives = new Set();
    for (const fm of chunk.matchAll(/^\s{4}([a-zA-Z0-9_]+):\s*(N\(|\{\s*state:\s*'native')/gm)) {
      natives.add(fm[1]);
    }
    engines.push(eng);
    nativeByEngine[eng] = natives;
  }
  return { allFaces, engines, nativeByEngine };
}

/** 统计 native 能力面与 `assertScenarioOutcome` 录制场景之间的覆盖缺口（单调只降不升）。 */
export function buildNativeCapabilityGaps({ snapshotsRoot } = {}) {
  const capSource = readFileSync(PATHS.capabilitiesFile, 'utf8');
  const obsSource = readFileSync(PATHS.observerFile, 'utf8');
  const asserted = parseAssertedOutcomeScenarios(obsSource);
  const { allFaces, engines, nativeByEngine } = parseNativeCapabilityFaces(capSource);
  const snapRoot = snapshotsRoot ?? PATHS.snapshots;
  const recordedSet = new Set();
  if (existsSync(snapRoot)) {
    for (const engEntry of readdirSync(snapRoot, { withFileTypes: true })) {
      if (!engEntry.isDirectory() || engEntry.name.startsWith('_')) continue;
      const engDir = join(snapRoot, engEntry.name);
      for (const scEntry of readdirSync(engDir, { withFileTypes: true })) {
        if (!scEntry.isDirectory() || scEntry.name.startsWith('_')) continue;
        const metaPath = join(engDir, scEntry.name, 'snapshot.json');
        if (!existsSync(metaPath)) continue;
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
          if (meta?.source === 'recorded') recordedSet.add(`${engEntry.name}/${scEntry.name}`);
        } catch {
          /* ignore broken json */
        }
      }
    }
  }

  const gaps = [];
  const byEngine = {};
  let totalNative = 0;
  let coveredNative = 0;
  for (const engine of engines) {
    const natives = nativeByEngine[engine] ?? new Set();
    let engGaps = 0;
    let engCovered = 0;
    for (const face of [...natives].sort()) {
      totalNative += 1;
      const engineOverrides = CAPABILITY_FACE_SCENARIO_OVERRIDES[engine];
      const scenario =
        engineOverrides && Object.prototype.hasOwnProperty.call(engineOverrides, face)
          ? engineOverrides[face]
          : CAPABILITY_FACE_SCENARIO_MAP[face];
      const hasAssert = scenario !== undefined && asserted.has(scenario);
      const hasRecorded = hasAssert && recordedSet.has(`${engine}/${scenario}`);
      if (hasAssert && hasRecorded) {
        coveredNative += 1;
        engCovered += 1;
      } else {
        engGaps += 1;
        gaps.push({
          engine,
          face,
          mappedScenario: scenario ?? null,
          reason: !scenario
            ? 'no-asserted-scenario-mapping'
            : !hasAssert
              ? 'observer-missing-outcome-assertion'
              : 'missing-recorded-fixture',
        });
      }
    }
    byEngine[engine] = {
      nativeCount: natives.size,
      coveredCount: engCovered,
      gapCount: engGaps,
    };
  }
  return {
    faceCount: allFaces.length,
    totalNative,
    coveredNative,
    totalGaps: gaps.length,
    byEngine,
    gaps,
  };
}

export function checkCapabilityGapRatchet(current, baseline) {
  const errors = [];
  if (!baseline || typeof baseline !== 'object') {
    return ['缺少 scripts/engine-capability-scenario-baseline.json 能力面缺口基线'];
  }
  if (current.totalGaps > baseline.totalGaps) {
    errors.push(`native 能力面缺口总数回升：当前 ${current.totalGaps} > 基线 ${baseline.totalGaps}`);
  }
  const baseEngines = baseline.byEngine ?? {};
  for (const [eng, counts] of Object.entries(current.byEngine ?? {})) {
    const maxAllowed = typeof baseEngines[eng] === 'number' ? baseEngines[eng] : counts.nativeCount;
    if (counts.gapCount > maxAllowed) {
      errors.push(`${eng} native 能力面缺口回升：当前 ${counts.gapCount} > 基线 ${maxAllowed}`);
    }
  }
  return errors;
}

function stable(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * 自检：用**临时夹具树**跑一遍真实生成逻辑，证明它能正确区分状态、也能发现「表过期」。
 * 这是门禁脚本的 `--selftest`（run-gates 要求每个门禁证明自己会红，而不是永远绿）。
 */
function selftest() {
  const root = mkdtempSync(join(tmpdir(), 'cs-coverage-selftest-'));
  try {
    const dirs = {
      snapshots: join(root, 'test', 'snapshots'),
      matrixTest: join(root, 'test', 'engineScenarioMatrix.test.ts'),
      extraFile: join(root, 'scripts', 'engine-scenario-extras.json'),
      gapsFile: join(root, 'scripts', 'engine-scenario-gaps.json'),
      tiersFile: join(root, 'src', 'shared', 'engineTiers.ts'),
      capabilitiesFile: join(root, 'src', 'shared', 'engineCapabilities.ts'),
      observerFile: join(root, 'scripts', 'engine-recorders', 'observer.mjs'),
      capabilityBaselineFile: join(root, 'scripts', 'engine-capability-scenario-baseline.json'),
      output: join(root, 'scripts', 'engine-scenario-coverage.json'),
    };
    mkdirSync(join(dirs.snapshots, 'engone', 'a'), { recursive: true });
    mkdirSync(join(dirs.snapshots, 'engone', 'b'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    mkdirSync(join(root, 'src', 'shared'), { recursive: true });
    mkdirSync(join(root, 'scripts', 'engine-recorders'), { recursive: true });
    writeFileSync(
      join(dirs.snapshots, 'engone', 'a', 'snapshot.json'),
      JSON.stringify({ source: 'recorded', engineVersion: '1.0.0', normalizer: 'engone.adapter', driverType: 'adapter' }),
    );
    writeFileSync(
      join(dirs.snapshots, 'engone', 'b', 'snapshot.json'),
      JSON.stringify({ source: 'legacy-unverified', engineVersion: '0.9.0', normalizer: 'codex.onNotification', driverType: 'normalize-only' }),
    );
    mkdirSync(join(dirs.snapshots, '_archive', 'engone'), { recursive: true });
    writeFileSync(join(dirs.snapshots, '_archive', 'engone', 'snapshot.json'), JSON.stringify({ source: 'recorded', engineVersion: '0.8.0' }));
    writeFileSync(
      dirs.matrixTest,
      "const SCENARIOS = [\n  'a',\n  'b',\n] as const;\n",
    );
    writeFileSync(
      dirs.tiersFile,
      'export const ENGINE_TIER: Record<EngineId, EngineTier> = Object.freeze({\n  engone: 1,\n});\n',
    );
    writeFileSync(dirs.extraFile, JSON.stringify({ extras: { engone: ['c'] } }));
    writeFileSync(
      dirs.gapsFile,
      JSON.stringify({
        scenarios: [],
        unrecordable: [{ engine: 'engone', scenario: 'b', reason: 'x'.repeat(40) }],
        notRecordable: [{ scenario: 'd', reason: 'y'.repeat(40) }],
        planned: [],
        legacyAccepted: [{ engine: 'engone', scenario: 'b', reason: 'z'.repeat(40) }],
      }),
    );

    const previous = PATHS;
    PATHS = dirs;
    try {
      const coverage = buildCoverage();
      const statusOf = (scenario) => coverage.rows.find((row) => row.scenario === scenario)?.status;
      assertEq(statusOf('a'), 'covered', 'recorded 且被要求 → covered');
      // b 既有 legacy 夹具又被登记为 unrecordable：n/a 优先（这是刻意的判定次序）。
      assertEq(statusOf('b'), 'n/a', '未录制且登记 unrecordable → n/a');
      assertEq(statusOf('c'), 'missing', '被 extras 要求但无夹具 → missing');
      assertEq(coverage.summary.notRecordableScenarios, 1, '全局 notRecordable 计数');
      assertEq(coverage.summary.legacy ?? 0, 0, 'b 归入 n/a 后 legacy 应为 0');
      assertEq(coverage.rows.find((row) => row.scenario === 'a')?.driverType, 'adapter', 'a 驱动形态');
      assertEq(coverage.rows.find((row) => row.scenario === 'b')?.driverType, 'normalize-only', 'b 纯归一化驱动形态');
      assertEq(coverage.summary.byDriverType.adapterEquivalent, 1, 'normalize-only 不计入适配器等价数');
      assertEq(isAdapterEquivalentDriver('normalize-only'), false, 'normalize-only 非适配器等价');
      assertEq(coverage.rows.some((row) => row.engine === '_archive'), false, '_archive 不得进入覆盖表');
      let missingDriverRejected = false;
      try {
        inferDriverType({ normalizer: 'kimi.kap.wire' }, 'missing-driver.json');
      } catch {
        missingDriverRejected = true;
      }
      assertEq(missingDriverRejected, true, '缺 driverType 不得默认推断为 adapter');

      // 过期检测：把表写成与现况不同，`--check` 语义必须判不一致。
      writeFileSync(PATHS.output, `${JSON.stringify({ rows: [] }, null, 2)}\n`);
      const stale = readFileSync(PATHS.output, 'utf8') !== stable(buildCoverage());
      if (!stale) throw new Error('selftest: 表与现况不一致却未被检出');
      // native 能力面缺口棘轮正/反例
      writeFileSync(
        dirs.observerFile,
        "export function assertScenarioOutcome(s){ if (s === 'a') return; }\n",
      );
      writeFileSync(
        dirs.capabilitiesFile,
        "export type CapabilityFaceId = | 'turnEnvelope' | 'fork';\nexport const ENGINE_CAPABILITIES = {\n  engone: {\n    turnEnvelope: N('f', 't'),\n    fork: N('f', 't2'),\n  },\n};\n",
      );
      // map basic-turn? engone only has fixture 'a', while turnEnvelope maps to 'basic-turn' -> 2 gaps
      const capGaps = buildNativeCapabilityGaps();
      assertEq(capGaps.totalGaps, 2, '未覆盖 native 面应计入缺口');
      const ratchetErr = checkCapabilityGapRatchet(capGaps, { totalGaps: 1, byEngine: { engone: 1 } });
      assertEq(ratchetErr.length > 0, true, '缺口回升时棘轮必须报警');
    } finally {
      PATHS = previous;
    }
    console.log('engine-scenario-coverage selftest：全部通过');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertEq(actual, expected, message) {
  if (actual !== expected) throw new Error(`selftest: ${message}（期望 ${expected}，实际 ${String(actual)}）`);
}

// 只在**被直接执行**时走 CLI：doctor 会 import buildCoverage，import 不许打印/写盘。
const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
const argv = invokedDirectly ? process.argv.slice(2) : [];
if (invokedDirectly && argv.includes('--selftest')) {
  selftest();
} else if (!invokedDirectly) {
  // 作为模块被调用：什么都不做（只看导出）。
} else if (argv.includes('--write')) {
  writeFileSync(PATHS.output, stable(buildCoverage()));
  console.log(`[engine-scenario-coverage] 已写入 ${PATHS.output}`);
} else if (argv.includes('--check')) {
  const current = buildCoverage();
  if (!existsSync(PATHS.output)) {
    console.error(`[engine-scenario-coverage] 缺少总表：${PATHS.output}（跑 --write 生成）`);
    process.exit(1);
  }
  const expected = readFileSync(PATHS.output, 'utf8');
  if (expected !== stable(current)) {
    console.error('[engine-scenario-coverage] 总表与磁盘不一致：跑 --write 重新生成并评审 diff');
    process.exit(1);
  }
  console.log(
    `[engine-scenario-coverage] OK：${current.rows.length} 格（${Object.entries(current.summary)
      .filter(([key]) => key !== 'byEngine' && key !== 'byDriverType')
      .map(([status, count]) => `${status}=${count}`)
      .join(' / ')}）`,
  );
  // 严格档（CI 可选）：把「有解释的债」也当失败 —— drift/legacy/blocked 非零即退出 1。
  // 判定抽成 `strictFailuresFor`（纯函数）：脚本内联的 if 无法在单测里证明「真会红」。
  const strictFailures = strictFailuresFor(current.summary, current.rows, {
    drift: argv.includes('--fail-on-drift'),
    legacy: argv.includes('--fail-on-legacy'),
    blocked: argv.includes('--fail-on-blocked'),
  });
  if (strictFailures.length > 0) {
    console.error(`[engine-scenario-coverage] 严格档未通过：${strictFailures.join(' / ')}`);
    process.exit(1);
  }
  if (existsSync(PATHS.capabilityBaselineFile)) {
    const baseline = JSON.parse(readFileSync(PATHS.capabilityBaselineFile, 'utf8'));
    const capGaps = buildNativeCapabilityGaps();
    const ratchetErrors = checkCapabilityGapRatchet(capGaps, baseline);
    if (ratchetErrors.length > 0) {
      console.error(`[engine-scenario-coverage] native 能力面缺口棘轮未通过：\n  ${ratchetErrors.join('\n  ')}`);
      process.exit(1);
    }
  }
} else if (argv.includes('--write-capability-baseline')) {
  const current = buildNativeCapabilityGaps();
  if (existsSync(PATHS.capabilityBaselineFile)) {
    const prev = JSON.parse(readFileSync(PATHS.capabilityBaselineFile, 'utf8'));
    if (current.totalGaps > prev.totalGaps) {
      console.error(`[engine-scenario-coverage] 拒绝回退基线：当前缺口 ${current.totalGaps} > 既有 ${prev.totalGaps}`);
      process.exit(1);
    }
  }
  const nextBaseline = {
    note: 'Native capability face -> recorded scenario gap ratchet (monotone non-increasing).',
    faceCount: current.faceCount,
    totalNative: current.totalNative,
    coveredNative: current.coveredNative,
    totalGaps: current.totalGaps,
    byEngine: Object.fromEntries(Object.entries(current.byEngine).map(([k, v]) => [k, v.gapCount])),
  };
  writeFileSync(PATHS.capabilityBaselineFile, stable(nextBaseline));
  console.log(`[engine-scenario-coverage] 已写入能力面缺口基线：${PATHS.capabilityBaselineFile} (totalGaps=${current.totalGaps})`);
} else if (argv.includes('--json')) {
  process.stdout.write(stable(buildCoverage()));
} else {
  console.log(
    'usage: node scripts/engine-scenario-coverage.mjs [--write | --check [--fail-on-drift] [--fail-on-legacy] [--fail-on-blocked] | --json | --selftest]\n' +
      '  覆盖状态：covered=要求且有 recorded / extra=基线外真机语料 / missing=要求但缺夹具 / ' +
      'planned=已登记待录（架构上不可录的也在此）/ legacy=只读旧夹具',
  );
}
