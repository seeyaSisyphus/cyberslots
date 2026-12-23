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

import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DEFAULT_PATHS = Object.freeze({
  snapshots: join(ROOT, 'test', 'snapshots'),
  matrixTest: join(ROOT, 'test', 'engineScenarioMatrix.test.ts'),
  parityMatrixFile: join(ROOT, 'test', 'engineParity.matrix.ts'),
  extraFile: join(ROOT, 'scripts', 'engine-scenario-extras.json'),
  gapsFile: join(ROOT, 'scripts', 'engine-scenario-gaps.json'),
  tiersFile: join(ROOT, 'src', 'shared', 'engineTiers.ts'),
  capabilitiesFile: join(ROOT, 'src', 'shared', 'engineCapabilities.ts'),
  manifestsDir: join(ROOT, 'src', 'shared', 'engines'),
  settingSwitchEffectFile: join(ROOT, 'src', 'shared', 'settingSwitchEffect.ts'),
  settingSwitchAuditFile: join(ROOT, 'scripts', 'engine-setting-switch-audit.json'),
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
 * 来自 spawn_agent 广播，证据落在 subagent）。omp 19.8.3+ 已补录原生 plan 场景，
 * planStream 回归默认 `plan`（todo 轴仍保留 `todowrite` 作额外证据）。未列出的组合仍按上面的全局映射。
 */
export const CAPABILITY_FACE_SCENARIO_OVERRIDES = Object.freeze({
  codex: Object.freeze({ backgroundLedger: 'subagent' }),
  kimi: Object.freeze({ steerAck: 'steer' }),
  omp: Object.freeze({ askUserFreeText: 'question-choice-free-text' }),
  // dsh 的当前档由每回合 request/header 直接回推，basic-turn 已覆盖完整
  // 「目录值域 + 请求头当前档 → thinking.update」链路，无需另起专用探针场景。
  dsh: Object.freeze({ thinkingTier: 'basic-turn' }),
});

/**
 * 非 wire 场景型 native 能力面：由协议级 Canary 单测覆盖。
 *
 * 这类能力面的契约是适配器方法断言（如 readOnlyAttestation 的
 * `assertReadOnlyEnforced()`），无法在正常可写回合的录制 wire 里观测，
 * 因此没有对应的录制场景。仍要求每个引擎在 Canary 单测里有专属用例
 * （以 `it('<Engine>：…')` 标题定位），防止空文件或漏引擎被当作 covered。
 * 只有登记在此表的能力面才走 canary 分支；其余 native 面仍必须由已录场景证明。
 */
export const CAPABILITY_FACE_CANARY_TESTS = Object.freeze({
  readOnlyAttestation: Object.freeze({
    file: 'src/main/engine/readOnlyCanary.test.ts',
    markers: Object.freeze({
      kimi: 'Kimi：',
      codex: 'Codex：',
      opencode: 'OpenCode：',
      omp: 'OMP：',
      claude: 'Claude：',
      dsh: 'DSH：',
      pi: 'Pi：',
      antigravity: 'Antigravity：',
    }),
  }),
});

function canaryCoverageFor(engine, canary, canaryRoot) {
  const filePath = join(canaryRoot, canary.file);
  if (!existsSync(filePath)) return { covered: false, reason: 'missing-canary-test' };
  let source;
  try {
    source = readFileSync(filePath, 'utf8');
  } catch {
    return { covered: false, reason: 'unreadable-canary-test' };
  }
  const marker = canary.markers[engine];
  if (typeof marker !== 'string' || marker.length === 0) {
    return { covered: false, reason: 'missing-canary-engine-case' };
  }
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const caseRe = new RegExp("\\bit\\(\\s*['\"`]" + escaped);
  return caseRe.test(source)
    ? { covered: true }
    : { covered: false, reason: 'missing-canary-engine-case' };
}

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

/** 从 `src/shared/engineCapabilities.ts` 解析全部能力面与各引擎声明为 `native` 的面。 */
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
  // capabilitiesFile 固定位于 <repo>/src/shared/engineCapabilities.ts；单测会切换到临时根。
  const canaryRoot = dirname(dirname(dirname(PATHS.capabilitiesFile)));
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
      const canary = CAPABILITY_FACE_CANARY_TESTS[face];
      const canaryStatus =
        canary === undefined ? undefined : canaryCoverageFor(engine, canary, canaryRoot);
      if ((hasAssert && hasRecorded) || canaryStatus?.covered === true) {
        coveredNative += 1;
        engCovered += 1;
      } else {
        engGaps += 1;
        gaps.push({
          engine,
          face,
          mappedScenario: scenario ?? null,
          reason: !scenario
            ? (canaryStatus?.reason ?? 'no-asserted-scenario-mapping')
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

// ---------------------------------------------------------------------------
// S1b 未支持/降级能力复查清单（只读 AST 解析，供 engine-doctor 与人工升级审阅复用）
// ---------------------------------------------------------------------------

function unwrapAstExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression) &&
      ts.isIdentifier(cur.expression.expression) &&
      cur.expression.expression.text === 'Object' &&
      cur.expression.name.text === 'freeze' &&
      cur.arguments.length === 1
    ) {
      cur = cur.arguments[0];
    } else {
      break;
    }
  }
  return cur;
}

function astPropName(prop) {
  const name = prop?.name;
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function evalAstString(node) {
  const expr = unwrapAstExpr(node);
  if (!expr) return undefined;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalAstString(expr.left);
    const right = evalAstString(expr.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function findExportedObjectLiteral(sourceText, exportName) {
  const sf = ts.createSourceFile(`${exportName}.ts`, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== exportName || !decl.initializer) continue;
      const init = unwrapAstExpr(decl.initializer);
      if (init && ts.isObjectLiteralExpression(init)) return init;
    }
  }
  return undefined;
}

function parseCapabilityDeclNode(node) {
  const expr = unwrapAstExpr(node);
  if (!expr) return undefined;
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const fn = expr.expression.text;
    if (fn === 'U') {
      return {
        state: 'unsupported',
        reason: evalAstString(expr.arguments[0]) ?? '',
        ui: evalAstString(expr.arguments[1]) ?? '',
      };
    }
    if (fn === 'E') {
      return {
        state: 'emulated',
        via: evalAstString(expr.arguments[0]) ?? '',
      };
    }
    if (fn === 'N') {
      return { state: 'native' };
    }
  }
  if (ts.isObjectLiteralExpression(expr)) {
    const fields = {};
    for (const prop of expr.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = astPropName(prop);
      if (key) fields[key] = evalAstString(prop.initializer) ?? '';
    }
    if (fields.state === 'unsupported') {
      return { state: 'unsupported', reason: fields.reason ?? '', ui: fields.ui ?? '' };
    }
    if (fields.state === 'emulated') {
      return { state: 'emulated', via: fields.via ?? '' };
    }
    if (fields.state === 'native') {
      return { state: 'native' };
    }
  }
  return undefined;
}

function parseEngineDeclMapFromObject(objLiteral, itemKeyName) {
  const byEngine = {};
  for (const engProp of objLiteral.properties) {
    if (!ts.isPropertyAssignment(engProp)) continue;
    const eng = astPropName(engProp);
    const engObj = unwrapAstExpr(engProp.initializer);
    if (!eng || !engObj || !ts.isObjectLiteralExpression(engObj)) continue;
    const unsupported = [];
    const emulated = [];
    const native = [];
    for (const faceProp of engObj.properties) {
      if (!ts.isPropertyAssignment(faceProp)) continue;
      const key = astPropName(faceProp);
      if (!key) continue;
      const parsed = parseCapabilityDeclNode(faceProp.initializer);
      if (!parsed) continue;
      if (parsed.state === 'unsupported') {
        unsupported.push({ [itemKeyName]: key, reason: parsed.reason, ui: parsed.ui });
      } else if (parsed.state === 'emulated') {
        emulated.push({ [itemKeyName]: key, via: parsed.via });
      } else if (parsed.state === 'native') {
        native.push(key);
      }
    }
    byEngine[eng] = { unsupported, emulated, native };
  }
  return byEngine;
}

function parseSubagentStatsMapFromObject(objLiteral) {
  const byEngine = {};
  for (const engProp of objLiteral.properties) {
    if (!ts.isPropertyAssignment(engProp)) continue;
    const eng = astPropName(engProp);
    const engObj = unwrapAstExpr(engProp.initializer);
    if (!eng || !engObj || !ts.isObjectLiteralExpression(engObj)) continue;
    const unsupported = [];
    const native = [];
    for (const fieldProp of engObj.properties) {
      if (!ts.isPropertyAssignment(fieldProp)) continue;
      const field = astPropName(fieldProp);
      const memberObj = unwrapAstExpr(fieldProp.initializer);
      if (!field || !memberObj || !ts.isObjectLiteralExpression(memberObj)) continue;
      let declNode;
      let unsupportedCause;
      let evidenceBinding = '';
      for (const mp of memberObj.properties) {
        if (!ts.isPropertyAssignment(mp)) continue;
        const k = astPropName(mp);
        if (k === 'declaration') declNode = mp.initializer;
        else if (k === 'unsupportedCause') unsupportedCause = evalAstString(mp.initializer);
        else if (k === 'evidenceBinding') evidenceBinding = evalAstString(mp.initializer) ?? '';
      }
      const parsed = declNode ? parseCapabilityDeclNode(declNode) : undefined;
      if (!parsed) continue;
      if (parsed.state === 'unsupported') {
        unsupported.push({
          field,
          reason: parsed.reason,
          ui: parsed.ui,
          ...(unsupportedCause ? { unsupportedCause } : {}),
          evidenceBinding,
        });
      } else if (parsed.state === 'native') {
        native.push(field);
      }
    }
    byEngine[eng] = { unsupported, native };
  }
  return byEngine;
}

/** 从 `src/shared/engineCapabilities.ts` 精确解析 `ENGINE_CAPABILITIES`、`SUBAGENT_CARD_FIELDS` 与 `SUBAGENT_STATS_CAPABILITIES`。 */
export function parseCapabilityDeclarationsByEngine(capSource) {
  const capObj = findExportedObjectLiteral(capSource, 'ENGINE_CAPABILITIES');
  const subObj = findExportedObjectLiteral(capSource, 'SUBAGENT_CARD_FIELDS');
  const statsObj = findExportedObjectLiteral(capSource, 'SUBAGENT_STATS_CAPABILITIES');
  return {
    capabilities: capObj ? parseEngineDeclMapFromObject(capObj, 'face') : {},
    subagentFields: subObj ? parseEngineDeclMapFromObject(subObj, 'field') : {},
    subagentStats: statsObj ? parseSubagentStatsMapFromObject(statsObj) : {},
  };
}

/** 从 `test/engineParity.matrix.ts` 提取每个引擎的 `waived` 注册/兜底面及理由。 */
export function parseParityWaivedByEngine(matrixSource) {
  const parityObj = findExportedObjectLiteral(matrixSource, 'ENGINE_PARITY');
  const byEngine = {};
  if (!parityObj) return byEngine;
  for (const faceProp of parityObj.properties) {
    if (!ts.isPropertyAssignment(faceProp)) continue;
    const face = astPropName(faceProp);
    const rowObj = unwrapAstExpr(faceProp.initializer);
    if (!face || !rowObj || !ts.isObjectLiteralExpression(rowObj)) continue;
    for (const engProp of rowObj.properties) {
      if (!ts.isPropertyAssignment(engProp)) continue;
      const eng = astPropName(engProp);
      if (!eng) continue;
      const expr = unwrapAstExpr(engProp.initializer);
      let reason;
      if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'W') {
        reason = evalAstString(expr.arguments[0]) ?? '';
      } else if (ts.isObjectLiteralExpression(expr)) {
        let kind;
        let cellReason = '';
        for (const p of expr.properties) {
          if (!ts.isPropertyAssignment(p)) continue;
          const k = astPropName(p);
          if (k === 'kind') kind = evalAstString(p.initializer);
          else if (k === 'reason') cellReason = evalAstString(p.initializer) ?? '';
        }
        if (kind === 'waived') reason = cellReason;
      }
      if (reason !== undefined) {
        (byEngine[eng] ??= []).push({ face, reason });
      }
    }
  }
  return byEngine;
}

/**
 * 各引擎在 S1b「大版本未支持/降级能力复查」时的上游变更核查来源（单一真源，8 引擎全覆盖）。
 *
 * 隐私红线：只写相对仓库路径（如 `../engines/kimi-code`）与公开官方 URL，
 * 严禁写入任何本机绝对路径或私有镜像地址。
 */
export const UPSTREAM_AUDIT_SOURCES = Object.freeze({
  kimi: Object.freeze({
    kind: 'open-source',
    repo: 'MoonshotAI/kimi-code',
    defaultRelPaths: Object.freeze(['../engines/kimi-code']),
    tagPattern: '@moonshot-ai/kimi-code@<ver>',
    focusPaths: Object.freeze(['packages/kap-server/src/protocol', 'packages/agent-core-v2/src/agent/tools']),
    supportsProtocolDiff: true,
  }),
  codex: Object.freeze({
    kind: 'open-source',
    repo: 'openai/codex',
    defaultRelPaths: Object.freeze(['../engines/codex']),
    tagPattern: 'rust-v<ver>',
    focusPaths: Object.freeze([
      'codex-rs/app-server-protocol/schema/json',
      'codex-rs/app-server-protocol/schema/typescript',
      'codex-rs/app-server-protocol/src/protocol',
      'codex-rs/features/src',
      'codex-rs/app-server',
      'CHANGELOG.md',
    ]),
    cliProbes: Object.freeze(['codex features list']),
    supportsProtocolDiff: true,
  }),
  omp: Object.freeze({
    kind: 'open-source',
    repo: 'can1357/oh-my-pi',
    defaultRelPaths: Object.freeze(['../engines/oh-my-pi']),
    tagPattern: 'v<ver>',
    focusPaths: Object.freeze(['packages/coding-agent/src/modes/rpc', 'packages/coding-agent/src/tools']),
    supportsProtocolDiff: true,
  }),
  opencode: Object.freeze({
    kind: 'open-source',
    repo: 'anomalyco/opencode',
    defaultRelPaths: Object.freeze(['../engines/opencode-v2', '../engines/opencode']),
    tagPattern: 'v<ver>',
    focusPaths: Object.freeze([
      'packages/protocol',
      'packages/server',
      'packages/core/src/session',
      'packages/sdk',
      'packages/schema',
      'CHANGELOG.md',
    ]),
    supportsProtocolDiff: false,
  }),
  pi: Object.freeze({
    kind: 'open-source',
    repo: 'earendil-works/pi',
    defaultRelPaths: Object.freeze(['../engines/pi']),
    tagPattern: 'v<ver>',
    focusPaths: Object.freeze([
      'packages/coding-agent/src/modes',
      'packages/coding-agent/src/extensions',
      'packages/coding-agent/schemas',
      'packages/agent',
    ]),
    supportsProtocolDiff: false,
  }),
  dsh: Object.freeze({
    kind: 'open-source',
    repo: 'deepseek-ai/deepseek-harness',
    defaultRelPaths: Object.freeze(['../deepseek-harness', '../engines/deepseek-harness']),
    tagPattern: 'dsh-v<ver>',
    focusPaths: Object.freeze([
      'packages/web',
      'packages/api',
      'packages/acp',
      'packages/session',
      'packages/core/agent',
      'packages/core/agent-loop',
      'packages/interaction',
      'packages/subagent',
      'packages/plan',
      'packages/mcp',
    ]),
    supportsProtocolDiff: false,
  }),
  antigravity: Object.freeze({
    kind: 'closed-source',
    changelogUrl: 'https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md',
    changelogNote:
      '以 Google Antigravity 官方 GitHub 仓库 CHANGELOG.md（及 https://github.com/google-antigravity/antigravity-cli/releases ）为准，重点查阅 Antigravity CLI / ACP 相关版本更新条目；本地 agy 交互界面亦可输 /changelog',
    cliProbes: Object.freeze([
      'agy --help / agy acp --help',
      'ACP initialize 握手（agentCapabilities / promptCapabilities / configOptions / availableModels）',
    ]),
    sideChannels: Object.freeze([
      Object.freeze({
        binding: 'antigravity.subagent.brain',
        pathTemplate: '.gemini/antigravity-cli/brain/<childId>/.system_generated/logs/transcript_full.jsonl',
        note: '子代理 brain 转录（含 PLANNER_RESPONSE model / tokens / created_at / tool_calls）',
      }),
    ]),
  }),
  claude: Object.freeze({
    kind: 'closed-source',
    changelogUrl: 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md',
    changelogNote: '以 Anthropic 官方 CHANGELOG 为准（若本机存在第三方非官方镜像仓，严禁当作官方源码真值）',
    cliProbes: Object.freeze([
      'claude --help',
      'stream-json system/init 握手（capabilities / tools / slash_commands / skills / permissionMode）',
    ]),
  }),
});

/** 解析指定引擎的上游核查来源（只返回相对路径与是否检出，不泄露本机绝对路径）。 */
export function resolveUpstreamAuditSource(engine, { repoRoot = ROOT } = {}) {
  const spec = UPSTREAM_AUDIT_SOURCES[engine];
  if (!spec) return undefined;
  if (spec.kind === 'open-source') {
    const detectedRelPath = spec.defaultRelPaths.find((rel) => existsSync(join(repoRoot, rel, '.git'))) ?? null;
    return {
      ...spec,
      detectedRelPath,
    };
  }
  return { ...spec };
}

export const SETTING_SWITCH_AXES = Object.freeze(['model', 'effort', 'permission']);
export const SETTING_SWITCH_CAUSES = Object.freeze([
  'protocol-absent',
  'experimental-disabled',
  'client-not-connected',
  'policy-conservative',
  'not-applicable',
]);
export const ACTIONABLE_SETTING_SWITCH_CAUSES = Object.freeze([
  'experimental-disabled',
  'client-not-connected',
  'policy-conservative',
  'unclassified',
]);
const SETTING_SWITCH_CAUSE_SET = new Set(SETTING_SWITCH_CAUSES);
const VALID_FEATURE_STAGES = new Set([
  'under-development',
  'experimental',
  'beta',
  'stable',
  'deprecated',
  'removed',
]);
const SETTING_SWITCH_HOLLOW_REASON_RE = /^(?:todo|tbd|n\/a|none|暂不支持|不支持|待补|待定|暂无)\.?$/i;

/** 判定某设置轴声明值是否属于「运行期热切 / 即时生效」。 */
export function isSettingSwitchHot(axis, value) {
  if (axis === 'model' || axis === 'effort') return value === 'hot';
  if (axis === 'permission') return value === 'live' || value === 'live-pending';
  return false;
}

/** 归一特性开关阶段名（兼容 Rust 枚举 Stage::UnderDevelopment 与 CLI 输出 under development）。 */
export function normalizeFeatureStage(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw
    .trim()
    .replace(/^Stage::/i, '')
    .replace(/\{[\s\S]*$/, '')
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
  return cleaned || 'unknown';
}

/** 从 `<engine>.manifest.ts` 的 TypeScript AST 提取 model/permission/(可选)effort 切换生效声明。 */
export function parseManifestSettingSwitchEffects(manifestSource) {
  const sf = ts.createSourceFile('manifest.ts', String(manifestSource ?? ''), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!decl.initializer) continue;
      const obj = unwrapAstExpr(decl.initializer);
      if (!obj || !ts.isObjectLiteralExpression(obj)) continue;
      let model;
      let permission;
      let effort;
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = astPropName(prop);
        if (key === 'modelSwitchEffect') model = evalAstString(prop.initializer);
        else if (key === 'permissionSwitchEffect') permission = evalAstString(prop.initializer);
        else if (key === 'effortSwitchEffect') effort = evalAstString(prop.initializer);
      }
      if (model !== undefined || permission !== undefined || effort !== undefined) {
        return { model, permission, effort };
      }
    }
  }
  return undefined;
}

/** 从 `src/shared/settingSwitchEffect.ts` 提取平台级 `EFFORT_SWITCH_EFFECT` 常量。 */
export function parsePlatformEffortSwitchEffect(settingSwitchSource) {
  const sf = ts.createSourceFile(
    'settingSwitchEffect.ts',
    String(settingSwitchSource ?? ''),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== 'EFFORT_SWITCH_EFFECT' || !decl.initializer) {
        continue;
      }
      return evalAstString(decl.initializer);
    }
  }
  return undefined;
}

/** 读取指定引擎当前代码声明的三轴运行期设置切换生效方式（找不到 manifest 时返回 undefined）。 */
export function parseEngineSettingSwitchEffects(engine, options = {}) {
  let manifestSource = options.manifestSource;
  if (manifestSource === undefined) {
    const manifestsDir = options.manifestsDir ?? PATHS.manifestsDir;
    const manifestPath = join(manifestsDir, `${engine}.manifest.ts`);
    if (!existsSync(manifestPath)) return undefined;
    manifestSource = readFileSync(manifestPath, 'utf8');
  }
  const parsed = parseManifestSettingSwitchEffects(manifestSource);
  if (!parsed) return undefined;
  let effort = parsed.effort;
  if (effort === undefined) {
    let settingSource = options.settingSwitchEffectSource;
    if (settingSource === undefined) {
      const settingPath = options.settingSwitchEffectFile ?? PATHS.settingSwitchEffectFile;
      if (existsSync(settingPath)) settingSource = readFileSync(settingPath, 'utf8');
    }
    if (settingSource !== undefined) {
      effort = parsePlatformEffortSwitchEffect(settingSource);
    }
  }
  return {
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(parsed.permission !== undefined ? { permission: parsed.permission } : {}),
  };
}

function readSettingSwitchAuditData(options = {}) {
  if (options.settingSwitchAudit !== undefined) return options.settingSwitchAudit;
  const auditFile = options.settingSwitchAuditFile ?? PATHS.settingSwitchAuditFile;
  if (!existsSync(auditFile)) return undefined;
  return JSON.parse(readFileSync(auditFile, 'utf8'));
}

function resolveNonHotSettingSwitchesForEngine(engine, options = {}) {
  const declared = options.settingSwitchEffects ?? parseEngineSettingSwitchEffects(engine, options);
  if (!declared) return [];
  const auditData = readSettingSwitchAuditData(options);
  const engineEntries = auditData?.entries?.[engine] ?? {};
  const platformDefaults = auditData?.platformDefaults ?? {};
  const items = [];
  for (const axis of SETTING_SWITCH_AXES) {
    const value = declared[axis];
    if (typeof value !== 'string' || value.trim() === '') continue;
    if (isSettingSwitchHot(axis, value)) continue;
    const explicit = engineEntries?.[axis];
    const inherited = explicit === undefined ? platformDefaults?.[axis] : undefined;
    const meta = explicit ?? inherited;
    const inheritedPlatformDefault = explicit === undefined && inherited !== undefined;
    const cause = typeof meta?.cause === 'string' && SETTING_SWITCH_CAUSE_SET.has(meta.cause) ? meta.cause : 'unclassified';
    const reason =
      typeof meta?.reason === 'string' && meta.reason.trim() !== ''
        ? meta.reason.trim()
        : `引擎 manifest 将 ${axis} 切换声明为 ${value}，但 scripts/engine-setting-switch-audit.json 尚未登记结构化原因；须在 S1b 核对上游协议与本端适配器实现。`;
    const featureFlag =
      meta?.featureFlag && typeof meta.featureFlag === 'object'
        ? {
            key: String(meta.featureFlag.key ?? ''),
            cliCommand: String(meta.featureFlag.cliCommand ?? ''),
            expectedStage: normalizeFeatureStage(meta.featureFlag.expectedStage),
            expectedEnabled: Boolean(meta.featureFlag.expectedEnabled),
            ...(typeof meta.featureFlag.experimentalRpc === 'string' && meta.featureFlag.experimentalRpc.trim() !== ''
              ? { experimentalRpc: meta.featureFlag.experimentalRpc.trim() }
              : {}),
          }
        : undefined;
    const actionable =
      !inheritedPlatformDefault && ACTIONABLE_SETTING_SWITCH_CAUSES.includes(cause);
    items.push({
      engine,
      axis,
      declared: value,
      cause,
      reason,
      actionable,
      inheritedPlatformDefault,
      ...(featureFlag ? { featureFlag } : {}),
    });
  }
  return items;
}

/** 解析 `codex features list` 纯文本输出为 `Map<key, { key, stage, enabled }>`。 */
export function parseCodexFeaturesListOutput(stdout) {
  const map = new Map();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^feature\b/i.test(line) || /^[-=]+$/.test(line)) continue;
    const match = /^([a-z0-9_.-]+)\s+(.+?)\s+(true|false)$/i.exec(line);
    if (!match) continue;
    const key = match[1];
    const stage = normalizeFeatureStage(match[2]);
    const enabled = match[3].toLowerCase() === 'true';
    map.set(key, { key, stage, enabled });
  }
  return map;
}

/** 对照 S1b 登记的 `featureFlagWatches` 与现场 CLI 输出，检测 stage / enabled 漂移。 */
export function evaluateFeatureFlagWatches(watches, observedMap) {
  const list = Array.isArray(watches) ? watches : [];
  const map = observedMap instanceof Map ? observedMap : new Map();
  const drifts = [];
  const missing = [];
  let checked = 0;
  for (const watch of list) {
    if (!watch || typeof watch.key !== 'string' || watch.key.trim() === '') continue;
    const observed = map.get(watch.key);
    if (!observed) {
      missing.push({
        engine: watch.engine,
        axis: watch.axis,
        key: watch.key,
        expectedStage: normalizeFeatureStage(watch.expectedStage),
        expectedEnabled: Boolean(watch.expectedEnabled),
        ...(watch.experimentalRpc ? { experimentalRpc: watch.experimentalRpc } : {}),
      });
      continue;
    }
    checked += 1;
    const expectedStage = normalizeFeatureStage(watch.expectedStage);
    const expectedEnabled = Boolean(watch.expectedEnabled);
    if (observed.stage !== expectedStage || observed.enabled !== expectedEnabled) {
      drifts.push({
        engine: watch.engine,
        axis: watch.axis,
        key: watch.key,
        before: `${expectedStage}(${expectedEnabled})`,
        after: `${observed.stage}(${observed.enabled})`,
        expectedStage,
        expectedEnabled,
        observedStage: observed.stage,
        observedEnabled: observed.enabled,
        ...(watch.experimentalRpc ? { experimentalRpc: watch.experimentalRpc } : {}),
      });
    }
  }
  return { checked, drifts, missing };
}

/**
 * 校验 `scripts/engine-setting-switch-audit.json` 与真实 `EngineManifest` / `EFFORT_SWITCH_EFFECT` 的一致性：
 *   · 拒绝非法 cause、过短/空洞理由、未知引擎/轴、残缺 featureFlag；
 *   · 反垃圾（契约 205 ②）：若引擎某轴已升格为热切（hot / live / live-pending），
 *     仍残留旧非热切登记即报错；
 *   · 同步列出 manifest 为非热切但尚未登记原因的 `unclassified` 项（供 S1b 显式提示）。
 */
export function checkSettingSwitchAuditConsistency(options = {}) {
  const errors = [];
  const unclassified = [];
  const auditFile = options.settingSwitchAuditFile ?? PATHS.settingSwitchAuditFile;
  const auditData = options.settingSwitchAudit ?? (existsSync(auditFile) ? JSON.parse(readFileSync(auditFile, 'utf8')) : undefined);
  if (!auditData || typeof auditData !== 'object') {
    return { ok: false, errors: [`缺少或无法解析 ${auditFile}`], unclassified };
  }
  const knownEngines = options.knownEngines ?? allEngines().map((item) => item.engine);
  const knownEngineSet = new Set(knownEngines);
  const entries = auditData.entries && typeof auditData.entries === 'object' ? auditData.entries : {};
  const platformDefaults =
    auditData.platformDefaults && typeof auditData.platformDefaults === 'object' ? auditData.platformDefaults : {};

  const validateMeta = (label, meta) => {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      errors.push(`${label}: 条目必须是对象`);
      return;
    }
    if (!SETTING_SWITCH_CAUSE_SET.has(meta.cause)) {
      errors.push(`${label}: 非法 cause=${String(meta.cause)}（允许 ${SETTING_SWITCH_CAUSES.join('|')}）`);
    }
    const reason = typeof meta.reason === 'string' ? meta.reason.trim() : '';
    if (reason.length < 16 || SETTING_SWITCH_HOLLOW_REASON_RE.test(reason)) {
      errors.push(`${label}: reason 过短或为空洞占位（至少 16 字且说明机制原因）`);
    }
    if (meta.featureFlag !== undefined) {
      const ff = meta.featureFlag;
      if (
        !ff ||
        typeof ff !== 'object' ||
        typeof ff.key !== 'string' ||
        ff.key.trim() === '' ||
        typeof ff.cliCommand !== 'string' ||
        ff.cliCommand.trim() === '' ||
        typeof ff.expectedStage !== 'string' ||
        !VALID_FEATURE_STAGES.has(normalizeFeatureStage(ff.expectedStage)) ||
        typeof ff.expectedEnabled !== 'boolean'
      ) {
        errors.push(
          `${label}: featureFlag 必须包含非空 key/cliCommand、合法 expectedStage（${[...VALID_FEATURE_STAGES].join('|')}）与布尔 expectedEnabled`,
        );
      }
    }
  };

  for (const [axis, meta] of Object.entries(platformDefaults)) {
    if (!SETTING_SWITCH_AXES.includes(axis)) {
      errors.push(`platformDefaults.${axis}: 未知设置轴`);
      continue;
    }
    validateMeta(`platformDefaults.${axis}`, meta);
  }

  let settingSource = options.settingSwitchEffectSource;
  if (settingSource === undefined) {
    const settingPath = options.settingSwitchEffectFile ?? PATHS.settingSwitchEffectFile;
    if (existsSync(settingPath)) settingSource = readFileSync(settingPath, 'utf8');
  }
  const platformEffort = settingSource !== undefined ? parsePlatformEffortSwitchEffect(settingSource) : undefined;
  if (settingSource !== undefined && platformEffort === undefined) {
    errors.push('未能从 settingSwitchEffect.ts 解析 EFFORT_SWITCH_EFFECT（fail-closed）');
  }
  if (platformDefaults.effort !== undefined && isSettingSwitchHot('effort', platformEffort)) {
    errors.push('platformDefaults.effort 已过期：EFFORT_SWITCH_EFFECT 已升格为 hot，必须移除旧条目');
  }

  for (const [engine, axesMap] of Object.entries(entries)) {
    if (!knownEngineSet.has(engine)) {
      errors.push(`entries.${engine}: 未知引擎（不在 ENGINE_TIER 中）`);
      continue;
    }
    if (!axesMap || typeof axesMap !== 'object' || Array.isArray(axesMap)) {
      errors.push(`entries.${engine}: 必须是对象`);
      continue;
    }
    const declared =
      options.declaredByEngine?.[engine] ?? parseEngineSettingSwitchEffects(engine, options);
    for (const [axis, meta] of Object.entries(axesMap)) {
      if (!SETTING_SWITCH_AXES.includes(axis)) {
        errors.push(`entries.${engine}.${axis}: 未知设置轴`);
        continue;
      }
      validateMeta(`entries.${engine}.${axis}`, meta);
      const declaredVal = declared?.[axis];
      if (declaredVal !== undefined && isSettingSwitchHot(axis, declaredVal)) {
        errors.push(
          `entries.${engine}.${axis} 已过期（反垃圾拦截）：当前 manifest 声明为 ${declaredVal}，必须删除陈旧非热切登记`,
        );
      }
    }
  }

  for (const engine of knownEngines) {
    const declared =
      options.declaredByEngine?.[engine] ?? parseEngineSettingSwitchEffects(engine, options);
    if (
      !declared ||
      typeof declared.model !== 'string' ||
      declared.model.trim() === '' ||
      typeof declared.permission !== 'string' ||
      declared.permission.trim() === ''
    ) {
      errors.push(
        `未能从 ${engine}.manifest.ts 解析 modelSwitchEffect / permissionSwitchEffect（fail-closed）`,
      );
      continue;
    }
    for (const axis of SETTING_SWITCH_AXES) {
      const value = declared[axis];
      if (typeof value !== 'string' || isSettingSwitchHot(axis, value)) continue;
      if (entries?.[engine]?.[axis] === undefined && platformDefaults?.[axis] === undefined) {
        unclassified.push({ engine, axis, declared: value });
      }
    }
  }

  return { ok: errors.length === 0, errors, unclassified };
}

/**
 * 汇总指定引擎的五张单一真源「未支持/降级/豁免/不可录/非热切设置切换」复查清单（纯只读）。
 * fail-closed：未知引擎或未能从 `ENGINE_CAPABILITIES` 解析到该引擎时抛错，绝不静默返回空清单。
 */
export function buildUnsupportedCapabilityAudit(engine, options = {}) {
  const capSource =
    options.capabilitiesSource ??
    readFileSync(options.capabilitiesFile ?? PATHS.capabilitiesFile, 'utf8');
  const matrixPath = options.parityMatrixFile ?? PATHS.parityMatrixFile;
  const matrixSource =
    options.parityMatrixSource ??
    (existsSync(matrixPath) ? readFileSync(matrixPath, 'utf8') : '');
  const gapsData =
    options.gaps ??
    (existsSync(options.gapsFile ?? PATHS.gapsFile)
      ? JSON.parse(readFileSync(options.gapsFile ?? PATHS.gapsFile, 'utf8'))
      : {});

  const { capabilities, subagentFields, subagentStats } = parseCapabilityDeclarationsByEngine(capSource);
  if (!Object.prototype.hasOwnProperty.call(capabilities, engine)) {
    const known = Object.keys(capabilities).join(' / ') || '(无)';
    throw new Error(`未在 ENGINE_CAPABILITIES 中找到引擎 ${String(engine)}（已知：${known}）`);
  }
  const waivedByEngine = matrixSource ? parseParityWaivedByEngine(matrixSource) : {};
  const unsupportedFaces = capabilities[engine].unsupported;
  const emulatedFaces = capabilities[engine].emulated;
  const unsupportedSubagentFields = subagentFields[engine]?.unsupported ?? [];
  const unsupportedSubagentStats = subagentStats[engine]?.unsupported ?? [];
  const deferredSubagentStats = unsupportedSubagentStats.filter(
    (item) => item?.unsupportedCause === 'client-not-connected',
  ).length;
  const waivedParityFaces = waivedByEngine[engine] ?? [];
  const unrecordableScenarios = (gapsData.unrecordable ?? [])
    .filter((item) => item?.engine === engine)
    .map((item) => ({ scenario: String(item.scenario ?? ''), reason: String(item.reason ?? '') }));
  const nonHotSettingSwitches = resolveNonHotSettingSwitchesForEngine(engine, options);
  const actionableSettingSwitches = nonHotSettingSwitches.filter((item) => item.actionable).length;
  const unclassifiedSettingSwitches = nonHotSettingSwitches.filter((item) => item.cause === 'unclassified').length;
  const featureFlagWatches = nonHotSettingSwitches
    .filter((item) => item.featureFlag !== undefined)
    .map((item) => ({
      engine,
      axis: item.axis,
      ...item.featureFlag,
    }));
  const upstreamSource = resolveUpstreamAuditSource(engine, { repoRoot: options.repoRoot ?? ROOT });
  const sideChannels = Array.isArray(upstreamSource?.sideChannels) ? [...upstreamSource.sideChannels] : [];

  return {
    engine,
    ...(upstreamSource === undefined ? {} : { upstreamSource }),
    unsupportedFaces,
    emulatedFaces,
    unsupportedSubagentFields,
    unsupportedSubagentStats,
    nonHotSettingSwitches,
    featureFlagWatches,
    sideChannels,
    waivedParityFaces,
    unrecordableScenarios,
    counts: {
      unsupportedFaces: unsupportedFaces.length,
      emulatedFaces: emulatedFaces.length,
      unsupportedSubagentFields: unsupportedSubagentFields.length,
      unsupportedSubagentStats: unsupportedSubagentStats.length,
      deferredSubagentStats,
      nonHotSettingSwitches: nonHotSettingSwitches.length,
      actionableSettingSwitches,
      unclassifiedSettingSwitches,
      waivedParityFaces: waivedParityFaces.length,
      unrecordableScenarios: unrecordableScenarios.length,
      total:
        unsupportedFaces.length +
        emulatedFaces.length +
        unsupportedSubagentFields.length +
        unsupportedSubagentStats.length +
        nonHotSettingSwitches.length +
        waivedParityFaces.length +
        unrecordableScenarios.length,
    },
  };
}

/** 解析 semver 核心三段（容忍前导 `v` 与 prerelease/build 后缀）。 */
export function parseSemverCore(version) {
  if (typeof version !== 'string') return undefined;
  const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(version.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: m[3] === undefined ? 0 : Number(m[3]) };
}

/** 判定版本跃迁等级：major / zero-minor（0.x 次版本）/ minor / patch / same / unknown。 */
export function classifyVersionJump(fromVersion, toVersion) {
  const from = typeof fromVersion === 'string' && fromVersion.trim() !== '' ? fromVersion.trim() : null;
  const to = typeof toVersion === 'string' && toVersion.trim() !== '' ? toVersion.trim() : null;
  if (from === null || to === null) return { kind: 'unknown', from, to };
  if (from === to) return { kind: 'same', from, to };
  const a = parseSemverCore(from);
  const b = parseSemverCore(to);
  if (!a || !b) return { kind: 'unknown', from, to };
  if (a.major !== b.major) return { kind: 'major', from, to };
  if (a.major === 0 && a.minor !== b.minor) return { kind: 'zero-minor', from, to };
  if (a.minor !== b.minor) return { kind: 'minor', from, to };
  return { kind: 'patch', from, to };
}

export const CAPABILITY_SURFACE_FIELD_RE =
  /(?:^|[._$/-])(?:capabilit(?:y|ies)?|promptCapabilit(?:y|ies)?|tools|commands|slash_commands|skills|methods|configOptions|agent_config|steer|plan|compact|fork|goal|swarm|tower|subagent|thinking|effort|modes|permissionMode|mcp|sessionStats|tokenUsage|totalTokens|totalToolUseCount|totalDurationMs|toolCalls|tool_use_result|subagent_progress|stepMetrics|subagentTiming|switchModel|selectModel|setModel|set_model|modelSelection|modelSwitch|step_model_switching|next_step_settings|turn_settings|thread_settings|settings_update|featureFlags|experimentalApi)(?=$|[._$/-])/i;

/** 从帧普查差异、旁路结构差、能力证据差、实验性协议面、特性开关与显式协议新增面中提取「可能解锁旧能力」的信号。 */
export function detectCapabilitySurfaceSignals({
  censusDiff,
  protocolDiffAdded = [],
  sideChannelDiff,
  capabilityEvidenceDiff,
  experimentalDiff,
  featureFlagDiff,
  unclassifiedSettingSwitches = [],
} = {}) {
  const signals = [];
  if (censusDiff && typeof censusDiff === 'object') {
    const addedFrames = Array.isArray(censusDiff.frameTypesAdded) ? censusDiff.frameTypesAdded : [];
    if (addedFrames.length > 0) {
      signals.push(`新增帧类型：${addedFrames.slice(0, 8).join(', ')}`);
    }
    const unclassified = Array.isArray(censusDiff.unclassifiedFrames) ? censusDiff.unclassifiedFrames : [];
    if (unclassified.length > 0) {
      signals.push(`未分类帧：${unclassified.slice(0, 8).join(', ')}`);
    }
    const fieldDiffs = censusDiff.fieldDiffs && typeof censusDiff.fieldDiffs === 'object' ? censusDiff.fieldDiffs : {};
    const capabilityFieldHits = [];
    for (const [frameKey, diff] of Object.entries(fieldDiffs)) {
      const addedFields = Array.isArray(diff?.addedFields) ? diff.addedFields : [];
      for (const field of addedFields) {
        if (CAPABILITY_SURFACE_FIELD_RE.test(field)) {
          capabilityFieldHits.push(`${frameKey}.${field}`);
        }
      }
    }
    if (capabilityFieldHits.length > 0) {
      signals.push(`新增能力/协议字段：${capabilityFieldHits.slice(0, 8).join(', ')}`);
    }
  }
  if (Array.isArray(sideChannelDiff?.addedKeys) && sideChannelDiff.addedKeys.length > 0) {
    signals.push(`sideChannelSchema 新增键：${sideChannelDiff.addedKeys.slice(0, 8).join(', ')}`);
  }
  if (Array.isArray(sideChannelDiff?.removedKeys) && sideChannelDiff.removedKeys.length > 0) {
    signals.push(`sideChannelSchema 消失键：${sideChannelDiff.removedKeys.slice(0, 8).join(', ')}`);
  }
  const newlyObservedUnsupported = [
    ...(Array.isArray(capabilityEvidenceDiff?.addedObservedUnsupported)
      ? capabilityEvidenceDiff.addedObservedUnsupported
      : []),
    ...(Array.isArray(capabilityEvidenceDiff?.newlyObservedUnsupported)
      ? capabilityEvidenceDiff.newlyObservedUnsupported
      : []),
    ...(Array.isArray(capabilityEvidenceDiff?.contradictions)
      ? capabilityEvidenceDiff.contradictions
          .map((item) => (typeof item === 'string' ? item : item?.key))
          .filter(Boolean)
      : []),
  ];
  if (newlyObservedUnsupported.length > 0) {
    signals.push(`能力证据新观测未支持来源：${[...new Set(newlyObservedUnsupported)].slice(0, 8).join(', ')}`);
  }
  const sideChannelErrs = Array.isArray(capabilityEvidenceDiff?.sideChannelErrors)
    ? capabilityEvidenceDiff.sideChannelErrors
        .map((item) => {
          if (typeof item === 'string') return item;
          const prefix = [item?.engine, item?.scenario].filter(Boolean).join('/');
          const code = item?.error?.code ?? item?.code ?? 'SIDE_CHANNEL_ERROR';
          return prefix ? `${prefix}:${code}` : code;
        })
        .filter(Boolean)
    : [];
  if (sideChannelErrs.length > 0) {
    signals.push(`旁路采集错误：${[...new Set(sideChannelErrs)].slice(0, 8).join(', ')}`);
  }
  const droppedSources = Array.isArray(capabilityEvidenceDiff?.sourceDropped)
    ? capabilityEvidenceDiff.sourceDropped
        .map((item) => (typeof item === 'string' ? item : item?.key))
        .filter(Boolean)
    : [];
  if (droppedSources.length > 0) {
    signals.push(`能力证据来源消失：${[...new Set(droppedSources)].slice(0, 8).join(', ')}`);
  }
  if (Array.isArray(protocolDiffAdded) && protocolDiffAdded.length > 0) {
    signals.push(`protocol:diff 新增面：${protocolDiffAdded.slice(0, 8).join(', ')}`);
  }
  const expSymbols = (Array.isArray(experimentalDiff) ? experimentalDiff : [])
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item.symbol === 'string') {
        return item.status ? `${item.symbol}(${item.status})` : item.symbol;
      }
      return '';
    })
    .filter(Boolean);
  if (expSymbols.length > 0) {
    signals.push(`实验性协议面变化：${[...new Set(expSymbols)].slice(0, 8).join(', ')}`);
  }
  const rawFlagItems = Array.isArray(featureFlagDiff?.drifts)
    ? featureFlagDiff.drifts
    : Array.isArray(featureFlagDiff)
      ? featureFlagDiff.filter((item) => typeof item === 'string' || item?.promoted === true || item?.observedEnabled !== undefined)
      : [];
  const flagTokens = rawFlagItems
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item.key === 'string') {
        return item.after ? `${item.key}:${item.after}` : item.key;
      }
      return '';
    })
    .filter(Boolean);
  if (flagTokens.length > 0) {
    signals.push(`特性开关变化：${[...new Set(flagTokens)].slice(0, 8).join(', ')}`);
  }
  const missingFlagTokens = Array.isArray(featureFlagDiff?.missing)
    ? featureFlagDiff.missing
        .map((item) => (typeof item === 'string' ? item : item?.key))
        .filter(Boolean)
    : [];
  if (missingFlagTokens.length > 0) {
    signals.push(`特性开关缺失(可能已毕业/改名)：${[...new Set(missingFlagTokens)].slice(0, 8).join(', ')}`);
  }
  const flagErrors = Array.isArray(featureFlagDiff?.errors)
    ? featureFlagDiff.errors.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  if (flagErrors.length > 0) {
    signals.push(`特性开关探针失败：${[...new Set(flagErrors)].slice(0, 4).join(', ')}`);
  }
  const unclassifiedAxes = (Array.isArray(unclassifiedSettingSwitches) ? unclassifiedSettingSwitches : [])
    .map((item) =>
      typeof item === 'string'
        ? item
        : item?.axis
          ? `${item.engine ?? ''}.${item.axis}SwitchEffect`.replace(/^\./, '')
          : '',
    )
    .filter(Boolean);
  if (unclassifiedAxes.length > 0) {
    signals.push(`未归因非热切设置轴：${[...new Set(unclassifiedAxes)].slice(0, 8).join(', ')}`);
  }
  return signals;
}

/**
 * 评估升级体检是否应触发 S1b「未支持/降级能力复查」：
 *   · required（强制复查）：主版本跃迁 / 0.x 次版本跃迁 / 协议或能力位出现新增面 /
 *     实验性协议面或特性开关漂移或缺失 / 存在未归因非热切设置轴；
 *   · recommended（提示按需复查）：普通 minor 跃迁且无上述强信号；
 *   · none：同版本、patch 小版本或未知版本且无新增协议/能力面信号。
 *
 * @param {{
 *   engine: string;
 *   fromVersion?: string;
 *   toVersion?: string;
 *   censusDiff?: any;
 *   protocolDiffAdded?: string[];
 *   sideChannelDiff?: any;
 *   capabilityEvidenceDiff?: any;
 *   experimentalDiff?: any[];
 *   featureFlagDiff?: any;
 *   audit?: any;
 *   [key: string]: any;
 * }} params
 */
export function assessUnsupportedCapabilityRecheck({
  engine,
  fromVersion,
  toVersion,
  censusDiff,
  protocolDiffAdded,
  sideChannelDiff,
  capabilityEvidenceDiff,
  experimentalDiff,
  featureFlagDiff,
  audit,
  ...auditOptions
}) {
  const versionJump = classifyVersionJump(fromVersion, toVersion);
  const preResolvedAudit =
    audit ??
    (versionJump.kind !== 'same' && versionJump.kind !== 'unknown'
      ? buildUnsupportedCapabilityAudit(engine, auditOptions)
      : undefined);
  const unclassifiedSettingSwitches =
    versionJump.kind === 'same'
      ? []
      : (preResolvedAudit?.nonHotSettingSwitches ?? []).filter((item) => item.cause === 'unclassified');
  const surfaceSignals = detectCapabilitySurfaceSignals({
    censusDiff,
    protocolDiffAdded,
    sideChannelDiff,
    capabilityEvidenceDiff,
    experimentalDiff,
    featureFlagDiff,
    unclassifiedSettingSwitches,
  });
  const reasons = [];
  if (versionJump.kind === 'major') {
    reasons.push(`主版本跃迁（${versionJump.from} → ${versionJump.to}）`);
  } else if (versionJump.kind === 'zero-minor') {
    reasons.push(`0.x 次版本跃迁（${versionJump.from} → ${versionJump.to}）`);
  }
  if (surfaceSignals.length > 0) {
    reasons.push(`协议/能力位出现新增面（${surfaceSignals.join('；')}）`);
  }
  let level = 'none';
  if (reasons.length > 0) {
    level = 'required';
  } else if (versionJump.kind === 'minor') {
    level = 'recommended';
    reasons.push(`普通次版本跃迁（${versionJump.from} → ${versionJump.to}），建议按需复查`);
  }
  const resolvedAudit =
    level === 'none' ? undefined : (preResolvedAudit ?? buildUnsupportedCapabilityAudit(engine, auditOptions));
  return {
    engine,
    level,
    versionJump,
    surfaceSignals,
    reasons,
    ...(resolvedAudit === undefined ? {} : { audit: resolvedAudit }),
  };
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
      parityMatrixFile: join(root, 'test', 'engineParity.matrix.ts'),
      extraFile: join(root, 'scripts', 'engine-scenario-extras.json'),
      gapsFile: join(root, 'scripts', 'engine-scenario-gaps.json'),
      tiersFile: join(root, 'src', 'shared', 'engineTiers.ts'),
      capabilitiesFile: join(root, 'src', 'shared', 'engineCapabilities.ts'),
      manifestsDir: join(root, 'src', 'shared', 'engines'),
      settingSwitchEffectFile: join(root, 'src', 'shared', 'settingSwitchEffect.ts'),
      settingSwitchAuditFile: join(root, 'scripts', 'engine-setting-switch-audit.json'),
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
        "export type CapabilityFaceId = | 'turnEnvelope' | 'fork' | 'steerCancel' | 'subagentRoles';\n" +
          "export const ENGINE_CAPABILITIES = {\n" +
          "  engone: {\n" +
          "    turnEnvelope: N('f', 't'),\n" +
          "    fork: N('f', 't2'),\n" +
          "    steerCancel: U('无撤回端点且受理后不可撤销', '隐藏撤回按钮'),\n" +
          "    subagentRoles: E('via host config', { file: 'f', title: 'neg' }, { file: 'f', title: 'path' }),\n" +
          "  },\n" +
          "} satisfies Record<string, unknown>;\n" +
          "export const SUBAGENT_CARD_FIELDS = {\n" +
          "  engone: {\n" +
          "    stats: U('协议不提供子代理用量统计字段', '展示用量不可得'),\n" +
          "  },\n" +
          "};\n" +
          "export const SUBAGENT_STATS_CAPABILITIES = {\n" +
          "  engone: {\n" +
          "    totalTokens: {\n" +
          "      declaration: U('无子代理 token 字段', '不展示'),\n" +
          "      unsupportedCause: 'protocol-absent',\n" +
          "      evidenceBinding: 'engone.subagent.tokens',\n" +
          "    },\n" +
          "    totalDurationMs: {\n" +
          "      declaration: U('wire 已有 durationMs 但本端暂未接线', '回退展示'),\n" +
          "      unsupportedCause: 'client-not-connected',\n" +
          "      evidenceBinding: 'engone.subagent.duration',\n" +
          "    },\n" +
          "    totalToolUseCount: {\n" +
          "      declaration: N('f', 't3'),\n" +
          "      evidenceBinding: 'engone.subagent.tools',\n" +
          "    },\n" +
          "  },\n" +
          "};\n",
      );
      writeFileSync(
        dirs.parityMatrixFile,
        "export const ENGINE_PARITY = {\n" +
          "  'registry.mcpEngineId': { engone: W('引擎共享 server 无逐会话 MCP 注入通道') },\n" +
          "};\n",
      );
      // map basic-turn? engone only has fixture 'a', while turnEnvelope maps to 'basic-turn' -> 2 gaps
      const capGaps = buildNativeCapabilityGaps();
      assertEq(capGaps.totalGaps, 2, '未覆盖 native 面应计入缺口');
      const ratchetErr = checkCapabilityGapRatchet(capGaps, { totalGaps: 1, byEngine: { engone: 1 } });
      assertEq(ratchetErr.length > 0, true, '缺口回升时棘轮必须报警');

      // Canary 单测覆盖：非 wire 场景型 native 面（readOnlyAttestation）按引擎用例判定覆盖
      const canaryRoot = join(root, 'canary-fixture');
      mkdirSync(join(canaryRoot, 'src', 'shared'), { recursive: true });
      mkdirSync(join(canaryRoot, 'scripts', 'engine-recorders'), { recursive: true });
      mkdirSync(join(canaryRoot, 'src', 'main', 'engine'), { recursive: true });
      writeFileSync(
        join(canaryRoot, 'src', 'shared', 'engineCapabilities.ts'),
        "export type CapabilityFaceId = | 'readOnlyAttestation';\n" +
          'export const ENGINE_CAPABILITIES = {\n' +
          '  dsh: {\n' +
          "    readOnlyAttestation: N('src/main/engine/readOnlyCanary.test.ts', 'canary'),\n" +
          '  },\n' +
          '} satisfies Record<string, unknown>;\n',
      );
      writeFileSync(
        join(canaryRoot, 'scripts', 'engine-recorders', 'observer.mjs'),
        "export function assertScenarioOutcome(s){ if (s === 'basic-turn') return; }\n",
      );
      const canaryTestFile = join(canaryRoot, CAPABILITY_FACE_CANARY_TESTS.readOnlyAttestation.file);
      writeFileSync(canaryTestFile, "it('DSH：只读 Canary', () => {});\n");
      const canaryPaths = {
        ...dirs,
        snapshots: join(canaryRoot, 'test', 'snapshots'),
        capabilitiesFile: join(canaryRoot, 'src', 'shared', 'engineCapabilities.ts'),
        observerFile: join(canaryRoot, 'scripts', 'engine-recorders', 'observer.mjs'),
      };
      const outerPaths = PATHS;
      PATHS = canaryPaths;
      try {
        const canaryGaps = buildNativeCapabilityGaps();
        assertEq(canaryGaps.totalGaps, 0, 'Canary 单测覆盖的 native 面不得计为缺口');
        assertEq(canaryGaps.coveredNative, 1, 'Canary 覆盖必须计入 coveredNative');

        writeFileSync(canaryTestFile, "it('Other：只读 Canary', () => {});\n");
        const missingCase = buildNativeCapabilityGaps();
        assertEq(missingCase.totalGaps, 1, '缺少该引擎 Canary 用例必须计为缺口');
        assertEq(
          missingCase.gaps[0]?.reason,
          'missing-canary-engine-case',
          '缺引擎 Canary 用例的原因码',
        );

        rmSync(canaryTestFile);
        const missingTest = buildNativeCapabilityGaps();
        assertEq(
          missingTest.gaps[0]?.reason,
          'missing-canary-test',
          '缺 Canary 测试文件的原因码',
        );
      } finally {
        PATHS = outerPaths;
      }

      // S1b 未支持/降级能力复查清单正/反例
      const audit = buildUnsupportedCapabilityAudit('engone');
      assertEq(audit.counts.unsupportedFaces, 1, 'S1b 解析 unsupported 能力面');
      assertEq(audit.counts.emulatedFaces, 1, 'S1b 解析 emulated 能力面');
      assertEq(audit.counts.unsupportedSubagentFields, 1, 'S1b 解析 unsupported 子代理字段');
      assertEq(audit.counts.unsupportedSubagentStats, 2, 'S1b 解析 unsupported stats 子键');
      assertEq(audit.counts.deferredSubagentStats, 1, 'S1b 统计 client-not-connected 延迟子键');
      assertEq(audit.counts.waivedParityFaces, 1, 'S1b 解析 waived 矩阵面');
      assertEq(audit.counts.unrecordableScenarios, 1, 'S1b 解析 unrecordable 场景');
      let unknownEngineRejected = false;
      try {
        buildUnsupportedCapabilityAudit('nonexistent-engine');
      } catch {
        unknownEngineRejected = true;
      }
      assertEq(unknownEngineRejected, true, 'S1b 未知引擎必须 fail-closed 抛错');

      // 版本跃迁与协议新增面触发分级正/反例
      assertEq(
        assessUnsupportedCapabilityRecheck({ engine: 'engone', fromVersion: '18.22.0', toVersion: '19.0.0' }).level,
        'required',
        '主版本跃迁必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({ engine: 'engone', fromVersion: '0.2.2', toVersion: '0.3.0' }).level,
        'required',
        '0.x 次版本跃迁必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.331',
          censusDiff: { frameTypesAdded: [], unclassifiedFrames: [], fieldDiffs: { 'in:proc:system': { addedFields: ['capabilities'] } } },
        }).level,
        'required',
        'patch 但出现新增能力位字段必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.331',
          censusDiff: { frameTypesAdded: ['session.new_feature'], unclassifiedFrames: [], fieldDiffs: {} },
        }).level,
        'required',
        '新增帧类型必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({ engine: 'engone', fromVersion: '2.3.2', toVersion: '2.4.1' }).level,
        'recommended',
        '普通 minor 且无新增协议面应触发 recommended',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.323',
          censusDiff: { frameTypesAdded: [], unclassifiedFrames: [], fieldDiffs: { 'in:proc:result': { addedFields: ['served_by_host', 'model', 'duration', 'cost'] } } },
        }).level,
        'none',
        '普通 patch 且无高信噪比能力位/新帧信号（含裸 model/duration/cost）不应误触发',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.323',
          sideChannelDiff: { addedKeys: ['tool_calls'] },
        }).level,
        'required',
        'sideChannelDiff 新增键必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.323',
          capabilityEvidenceDiff: { addedObservedUnsupported: ['engone.totalDurationMs'] },
        }).level,
        'required',
        'capabilityEvidenceDiff 新观测未支持来源必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({
          engine: 'engone',
          fromVersion: '2.1.322',
          toVersion: '2.1.323',
          censusDiff: { frameTypesAdded: [], unclassifiedFrames: [], fieldDiffs: { 'in:proc:turn/completed': { addedFields: ['params.turn.totalDurationMs'] } } },
        }).level,
        'required',
        '新增高信噪比复合 stats 字段 totalDurationMs 必须触发 required',
      );
      assertEq(
        assessUnsupportedCapabilityRecheck({ engine: 'engone', fromVersion: '2.7.2', toVersion: '2.7.2' }).level,
        'none',
        '同版本且无新帧信号不应触发',
      );
    } finally {
      PATHS = previous;
    }
    // 真实仓库烟测：确保真实 TS 源码（含 satisfies / 换行字符串）解析不为空，且 8 引擎上游核查来源全覆盖
    const realKimiAudit = buildUnsupportedCapabilityAudit('kimi');
    assertEq(realKimiAudit.counts.unsupportedFaces > 0, true, '真实仓库 kimi 应解析出 unsupported 能力面');
    assertEq(realKimiAudit.counts.unsupportedSubagentFields > 0, true, '真实仓库 kimi 应解析出 unsupported 子代理字段');
    assertEq(realKimiAudit.counts.waivedParityFaces > 0, true, '真实仓库 kimi 应解析出 waived 矩阵面');
    const realEngines = Object.keys(
      parseCapabilityDeclarationsByEngine(readFileSync(DEFAULT_PATHS.capabilitiesFile, 'utf8')).capabilities,
    );
    for (const eng of realEngines) {
      const src = UPSTREAM_AUDIT_SOURCES[eng];
      assertEq(src !== undefined, true, `UPSTREAM_AUDIT_SOURCES 缺少引擎 ${eng}`);
      if (src.kind === 'open-source') {
        assertEq(src.defaultRelPaths.length > 0 && src.focusPaths.length > 0, true, `${eng} 开源配置需含相对路径与重点目录`);
        assertEq(src.defaultRelPaths.every((p) => !p.startsWith('/')), true, `${eng} 不得写入本机绝对路径`);
      } else {
        assertEq(src.changelogUrl.startsWith('https://'), true, `${eng} 闭源配置需含官方 HTTPS changelog URL`);
      }
      if (Array.isArray(src.sideChannels)) {
        for (const sc of src.sideChannels) {
          assertEq(!sc.pathTemplate.startsWith('/'), true, `${eng} sideChannels 不得包含绝对路径`);
        }
      }
    }
    const agyAudit = buildUnsupportedCapabilityAudit('antigravity');
    assertEq((agyAudit.sideChannels?.length ?? 0) > 0, true, 'antigravity S1b 清单需列出 brain 旁路信道');
    const noNoiseSignals = detectCapabilitySurfaceSignals({
      censusDiff: {
        frameTypesAdded: [],
        unclassifiedFrames: [],
        fieldDiffs: { turn_started: { addedFields: ['params.planType', 'params.toolsTokens'] } },
      },
    });
    assertEq(noNoiseSignals.length, 0, 'planType / toolsTokens 不得误触发能力面字段信号');
    const subagentTimingSignals = detectCapabilitySurfaceSignals({
      censusDiff: {
        frameTypesAdded: [],
        unclassifiedFrames: [],
        fieldDiffs: { 'in:http:projections': { addedFields: ['values.subagentTiming.settledMs'] } },
      },
    });
    assertEq(subagentTimingSignals.length > 0, true, 'subagentTiming 新增字段必须触发 S1b 能力面信号');
    const sideErrSignals = detectCapabilitySurfaceSignals({
      capabilityEvidenceDiff: {
        sideChannelErrors: [{ engine: 'antigravity', scenario: 'subagent-stats', error: { code: 'SIDE_CHANNEL_CORRUPT' } }],
      },
    });
    assertEq(sideErrSignals.length > 0, true, 'capabilityEvidenceDiff.sideChannelErrors 必须触发 S1b 信号');
    const droppedSignals = detectCapabilitySurfaceSignals({
      capabilityEvidenceDiff: {
        sourceDropped: [{ key: 'claude.totalTokens' }],
      },
    });
    assertEq(droppedSignals.length > 0, true, 'capabilityEvidenceDiff.sourceDropped 必须触发 S1b 信号');
    const removedSideSignals = detectCapabilitySurfaceSignals({
      sideChannelDiff: { addedKeys: [], removedKeys: ['antigravity.subagent.brain:input_tokens'] },
    });
    assertEq(removedSideSignals.length > 0, true, 'sideChannelDiff removedKeys 必须触发 S1b 退化信号');

    // 运行期设置切换 S1b 审计 + 反垃圾 + featureFlag 观测正反例
    const realSwitchConsistency = checkSettingSwitchAuditConsistency();
    assertEq(
      realSwitchConsistency.ok,
      true,
      `真实仓库 engine-setting-switch-audit.json 校验失败：${realSwitchConsistency.errors.join('；')}`,
    );
    const realCodexAudit = buildUnsupportedCapabilityAudit('codex');
    assertEq(
      realCodexAudit.nonHotSettingSwitches.some(
        (item) => item.axis === 'model' && item.cause === 'experimental-disabled',
      ),
      true,
      '真实仓库 codex S1b 清单必须包含 experimental-disabled 的 model 设置切换项',
    );
    assertEq(
      realCodexAudit.featureFlagWatches.some(
        (w) => w.key === 'step_model_switching' && w.experimentalRpc === 'turn/settings/update',
      ),
      true,
      '真实仓库 codex S1b 清单必须登记 step_model_switching / turn/settings/update 观测项',
    );
    assertEq(
      UPSTREAM_AUDIT_SOURCES.opencode.focusPaths.includes('packages/core/src/session'),
      true,
      'opencode 上游核查路径必须包含 packages/core/src/session',
    );
    assertEq(
      UPSTREAM_AUDIT_SOURCES.codex.focusPaths.includes('codex-rs/app-server-protocol/src/protocol') &&
        UPSTREAM_AUDIT_SOURCES.codex.focusPaths.includes('codex-rs/features/src'),
      true,
      'codex 上游核查路径必须包含 protocol 源码与 features 源码',
    );
    // 反例 1：引擎已升格为 hot，audit JSON 仍留旧登记 → 必须被反垃圾拦下
    const staleCheck = checkSettingSwitchAuditConsistency({
      knownEngines: ['codex'],
      declaredByEngine: { codex: { model: 'hot', effort: 'next-turn', permission: 'next-turn' } },
      settingSwitchEffectSource: "export const EFFORT_SWITCH_EFFECT = 'next-turn';",
      settingSwitchAudit: {
        entries: {
          codex: {
            model: {
              cause: 'experimental-disabled',
              reason: '旧的实验性特性开关未启用说明（已过时应被反垃圾拦截）',
            },
          },
        },
      },
    });
    assertEq(staleCheck.ok, false, 'manifest 已升格 hot 但 audit 残留旧项必须被反垃圾拦截');
    assertEq(
      staleCheck.errors.some((e) => e.includes('反垃圾')),
      true,
      '反垃圾错误须明示过期登记',
    );
    // 反例 2：manifest 无法解析 modelSwitchEffect / permissionSwitchEffect 时必须 fail-closed 报错
    const unparseableManifestCheck = checkSettingSwitchAuditConsistency({
      knownEngines: ['codex'],
      manifestSource: 'export const CODEX_MANIFEST = buildManifest();',
      settingSwitchEffectSource: "export const EFFORT_SWITCH_EFFECT = 'next-turn';",
      settingSwitchAudit: { entries: {} },
    });
    assertEq(unparseableManifestCheck.ok, false, 'manifest 解析失败必须 fail-closed 报错');
    assertEq(
      unparseableManifestCheck.errors.some((e) => e.includes('fail-closed')),
      true,
      'manifest 解析失败错误须标明 fail-closed',
    );
    // 反例 3：manifest 声明 next-turn 但未在 audit 登记原因 → 标为 unclassified 并触发 S1b required
    const unclassifiedAudit = buildUnsupportedCapabilityAudit('codex', {
      settingSwitchEffects: { model: 'next-turn', effort: 'hot', permission: 'live' },
      settingSwitchAudit: { entries: {} },
    });
    assertEq(unclassifiedAudit.counts.unclassifiedSettingSwitches, 1, '未登记非热切轴必须计为 unclassified');
    assertEq(
      assessUnsupportedCapabilityRecheck({
        engine: 'codex',
        fromVersion: '0.179.0',
        toVersion: '0.179.1',
        audit: unclassifiedAudit,
      }).level,
      'required',
      '存在 unclassified 非热切设置轴时即便 patch 升级也必须触发 S1b required',
    );
    // 反例 3：codex features list 漂移检测与复合设置字段信号
    const parsedFlags = parseCodexFeaturesListOutput(
      'step_model_switching                     under development  false\n' +
        'multi_agent_v2                           stable             true\n',
    );
    assertEq(parsedFlags.get('step_model_switching')?.stage, 'under-development', '解析 under development 阶段');
    assertEq(parsedFlags.get('step_model_switching')?.enabled, false, '解析 false 开关值');
    const noDrift = evaluateFeatureFlagWatches(realCodexAudit.featureFlagWatches, parsedFlags);
    assertEq(noDrift.drifts.length, 0, '特性未变化时零漂移');
    const flippedFlags = parseCodexFeaturesListOutput(
      'step_model_switching                     stable             true\n',
    );
    const drifted = evaluateFeatureFlagWatches(realCodexAudit.featureFlagWatches, flippedFlags);
    assertEq(drifted.drifts.length > 0, true, 'step_model_switching 翻转为 stable/true 必须检出漂移');
    assertEq(
      assessUnsupportedCapabilityRecheck({
        engine: 'codex',
        fromVersion: '0.179.0',
        toVersion: '0.179.1',
        audit: realCodexAudit,
        featureFlagDiff: drifted,
      }).level,
      'required',
      'featureFlagDiff 漂移必须触发 S1b required',
    );
    // 反例 4：特性开关毕业删除（missing）与非法 expectedStage 均须 fail-closed
    const missingFlags = evaluateFeatureFlagWatches(realCodexAudit.featureFlagWatches, new Map());
    assertEq(missingFlags.missing.length > 0, true, '缺失观测特性开关必须进入 missing');
    assertEq(
      assessUnsupportedCapabilityRecheck({
        engine: 'codex',
        fromVersion: '0.179.0',
        toVersion: '0.179.1',
        audit: realCodexAudit,
        featureFlagDiff: missingFlags,
      }).level,
      'required',
      '特性开关缺失（可能已毕业删除）必须触发 S1b required',
    );
    const badStageCheck = checkSettingSwitchAuditConsistency({
      knownEngines: ['codex'],
      declaredByEngine: { codex: { model: 'next-turn', effort: 'next-turn', permission: 'next-turn' } },
      settingSwitchEffectSource: "export const EFFORT_SWITCH_EFFECT = 'next-turn';",
      settingSwitchAudit: {
        entries: {
          codex: {
            model: {
              cause: 'experimental-disabled',
              reason: 'Codex 回合内切换受实验特性开关门控，此处测试非法阶段名',
              featureFlag: {
                key: 'step_model_switching',
                cliCommand: 'codex features list',
                expectedStage: 'under-dev-typo',
                expectedEnabled: false,
              },
            },
          },
        },
      },
    });
    assertEq(badStageCheck.ok, false, '非法 expectedStage 必须被 checkSettingSwitchAuditConsistency 拒绝');
    assertEq(
      detectCapabilitySurfaceSignals({
        censusDiff: {
          frameTypesAdded: [],
          unclassifiedFrames: [],
          fieldDiffs: { 'in:rpc:turn': { addedFields: ['params.next_step_settings'] } },
        },
      }).length > 0,
      true,
      '高信噪比复合设置字段 next_step_settings 必须触发 S1b 信号',
    );
    assertEq(
      detectCapabilitySurfaceSignals({
        experimentalDiff: [{ symbol: 'turn/settings/update', status: 'removed' }],
      }).length > 0,
      true,
      'experimentalDiff 协议面变化必须触发 S1b 信号',
    );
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
  const settingAuditCheck = checkSettingSwitchAuditConsistency();
  if (!settingAuditCheck.ok) {
    console.error(
      `[engine-scenario-coverage] 运行期设置切换审计表校验未通过：\n  ${settingAuditCheck.errors.join('\n  ')}`,
    );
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
  const settingAuditCheck = checkSettingSwitchAuditConsistency();
  if (!settingAuditCheck.ok) {
    console.error(
      `[engine-scenario-coverage] 运行期设置切换审计表校验未通过：\n  ${settingAuditCheck.errors.join('\n  ')}`,
    );
    process.exit(1);
  }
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
