#!/usr/bin/env node
/**
 * engine-doctor — 引擎候选版本隔离体检：录制 → 结构差异 → 报告。
 *
 * 场景：本机某个引擎 CLI 升级（或在隔离目录装了候选版本）时，先用本命令把
 * 6 个最小剧本录成真实 wire，与已入库基线逐字段比对结构差异，输出一份可审阅的
 * 报告。**不升级正式 CLI、不覆盖 `test/snapshots`**；候选版本通过 `--candidate`
 * 的 bin 目录前置 PATH 生效（隔离安装），或直接用当前 PATH。
 *
 * 用法：
 *   npm run engine:doctor -- --engine kimi
 *   node scripts/engine-doctor.mjs --engine omp --candidate /opt/omp-candidate/bin
 *   node scripts/engine-doctor.mjs --engine kimi --scenarios basic-turn,approval --json
 *   node scripts/engine-doctor.mjs --engine pi --candidate /opt/pi/bin   # T2：场景按已录制夹具推断
 *   node scripts/engine-doctor.mjs --engine kimi --repeat 3 --evaluate
 *   node scripts/engine-doctor.mjs --engine kimi --promote            # 只打印迁移计划
 *   node scripts/engine-doctor.mjs --engine kimi --promote --write    # 真正晋级
 *   node scripts/engine-doctor.mjs --engine opencode --keep-wire      # 失败时保留现场（wire.failed.jsonl）
 *   node scripts/engine-doctor.mjs --selftest
 *
 * 探针模型：**默认沿用基线夹具 `snapshot.json` 里记的 `modelId`**（显式 `--model-id` 优先）。
 * 理由是多数引擎的「默认档」走引擎自身 auth，而本机凭据写在 provider 配置里 —— 不指定模型
 * 往往首回合 401，且即使跑通也会因模型不同被判成 `modelMismatch / REVIEW`。基线当时能录成，
 * 说明那个模型在本机可用，用它最省事也最可比。
 *
 * 退出码：0 = 全部场景录制成功且（--fail-on-verdict 下）无 BLOCKING / INCONCLUSIVE；
 * 1 = 有场景失败或（--fail-on-verdict）存在 BLOCKING / INCONCLUSIVE / 语义评估 BLOCKED；
 * 2 = 参数/环境错误（含 --promote 的来源/证据不合格）。
 */
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DIFF_NOISE_LABELS,
  candidateInputSha256,
  diffOptionsFor,
  evaluateCandidate,
  formatExpectedDiffMarkdown,
  validateAcceptReason,
} from './engine-candidate-eval.mjs';
import {
  DEFAULT_CERTIFICATION_PATH,
  LEDGER_PATH,
  computeCodeRevision,
  evidenceSha256,
  listEvidenceScenarios,
  promote as promoteEvidence,
  readLedger,
} from './engine-evidence.mjs';
import { buildReport, buildWireCensusDiff, formatMarkdown, readWireFrames } from './engine-wire-diff.mjs';
import {
  CAPABILITY_SURFACE_FIELD_RE,
  assessUnsupportedCapabilityRecheck,
  buildCoverage,
  buildNativeCapabilityGaps,
  buildUnsupportedCapabilityAudit,
  checkCapabilityGapRatchet,
  coverageSummary,
  evaluateFeatureFlagWatches,
  parseCodexFeaturesListOutput,
} from './engine-scenario-coverage.mjs';
import {
  SUBAGENT_STATS_SCENARIOS,
  auditCandidateWithEffectiveBaseline,
  hasSubagentStatsDeclaration,
} from './engine-capability-evidence.mjs';
import { scanText } from './engine-fixture-privacy-guard.mjs';
import { SCENARIO_DEFINITIONS, SCENARIO_NAMES } from './engine-wire-recorder.mjs';

export { DIFF_NOISE_LABELS, diffOptionsFor };

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RECORDER = join(ROOT, 'scripts', 'engine-wire-recorder.mjs');
const SNAPSHOTS = join(ROOT, 'test', 'snapshots');

export const DOCTOR_ENGINES = Object.freeze(['dsh', 'kimi', 'omp', 'claude', 'codex', 'antigravity']);
/**
 * 可做**候选体检**的 T2 引擎（不进入 T1 常备名单、不承担 10 场景默认要求）：
 * 它们有录制通道与回放通道，升级验证只需对显式指定的场景负责。
 */
export const DOCTOR_T2_ENGINES = Object.freeze(['pi', 'opencode']);

/** 两段式录制场景（resume / compact）：doctor 的 spawn 预算要按两倍给。 */
const TWO_PHASE_SCENARIOS = new Set(['resume', 'compact']);

/** 慢场景：两段式录制，默认不参与自动推断（显式点名或 --include-slow 才跑）。 */
const SLOW_SCENARIOS = new Set(['resume', 'compact']);

export const DOCTOR_SCENARIOS = Object.freeze([
  'basic-turn',
  'edit',
  'question',
  'question-multi',
  'cancel',
  'approval',
  'shell',
  'shell-error',
  'subagent',
]);

/**
 * 按引擎追加的必需场景（`scripts/engine-scenario-extras.json`，与矩阵共用同一份）。
 *
 * 为什么不在 DOCTOR_SCENARIOS 里直接加 `plan`：pi 等引擎机制不支持 plan 模式，
 * 强行要求一个录不出来的场景 —— 结果只能是写假豁免或把基线改小。extras 把「哪些引擎
 * 需要这条场景」写清楚，两边（矩阵 / doctor）读同一份清单，口径不可能分叉。
 */
function readScenarioExtras() {
  const file = join(HERE, 'engine-scenario-extras.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const extras = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.extras : undefined;
  if (extras === null || typeof extras !== 'object' || Array.isArray(extras)) {
    throw new Error('engine-scenario-extras.json: extras 必须是对象');
  }
  const out = {};
  for (const [engine, list] of Object.entries(extras)) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
      throw new Error(`engine-scenario-extras.json: ${engine} 的场景必须是字符串数组`);
    }
    out[engine] = list;
  }
  return out;
}

const SCENARIO_EXTRAS = readScenarioExtras();

/**
 * 按引擎登记的真机探针场景（`engine-scenario-extras.json#probes`）。
 *
 * 与 `extras` 的区别是**不进入必需清单**：它们可以在体检里用 `--scenarios` 显式点名运行，
 * 但不参与矩阵/覆盖的 missing 判定，也不会被 `deriveFormalScenarios` 自动写进认证台账。
 * 登记必须与录制器定义对齐（`coverage:'extra'`），否则「探针」只是换个名字的正式场景。
 */
function readScenarioProbes() {
  const file = join(HERE, 'engine-scenario-extras.json');
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const probes = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.probes : undefined;
  if (probes === undefined || probes === null) return {};
  if (typeof probes !== 'object' || Array.isArray(probes)) {
    throw new Error('engine-scenario-extras.json: probes 必须是对象');
  }
  const out = {};
  for (const [engine, list] of Object.entries(probes)) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
      throw new Error(`engine-scenario-extras.json: probes.${engine} 必须是字符串数组`);
    }
    for (const scenario of list) {
      const definition = SCENARIO_DEFINITIONS[scenario];
      if (definition === undefined) {
        throw new Error(`engine-scenario-extras.json: probes.${engine} 引用了未定义的场景 ${scenario}`);
      }
      if (definition.coverage !== 'extra') {
        throw new Error(
          `engine-scenario-extras.json: probes.${engine}/${scenario} 必须在录制器定义里标记 coverage:'extra'`,
        );
      }
      if ((raw.extras?.[engine] ?? []).includes(scenario)) {
        throw new Error(`engine-scenario-extras.json: probes.${engine}/${scenario} 不得同时进 extras（必需清单）`);
      }
    }
    out[engine] = [...list];
  }
  return out;
}

const SCENARIO_PROBES = readScenarioProbes();

/**
 * 辅助证据场景：不得自动进正式认证集。
 *
 * 两种登记方式都算：录制器定义里的 `coverage:'extra'`（如 question-background）与
 * `capabilityProbe:true`（capability-probe，覆盖表按 status='extra' 落列）。首次
 * 晋级（无 live 台账）也必须剔除它们，否则一次默认全量晋级就会把能力探针烤成
 * 正式认证场景。
 */
const EXTRA_COVERAGE_SCENARIOS = new Set(
  Object.entries(SCENARIO_DEFINITIONS)
    .filter(
      ([, definition]) =>
        definition?.coverage === 'extra' || definition?.capabilityProbe === true,
    )
    .map(([scenario]) => scenario),
);

/** 该引擎的必需场景 = 基础清单 + 它的 extras。 */
/** T2 引擎的体检场景 = 现场已 recorded 的夹具清单（按目录名排序，确定性）。 */
export function recordedScenariosFor(engine) {
  const dir = join(SNAPSHOTS, engine);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => {
      const snapshot = join(dir, name, 'snapshot.json');
      if (!existsSync(snapshot)) return false;
      try {
        const meta = JSON.parse(readFileSync(snapshot, 'utf8'));
        return meta.source === 'recorded';
      } catch {
        return false;
      }
    })
    .sort();
}

/** T2 自动推断的拒绝路径（纯函数）：抽出来才能在自检里证明「真会红」——
 *  否则这条反例依赖「碰巧还有引擎没录」，等某天全部录完就变成恒绿。 */
export function assertInferredScenarios(engine, scenarios) {
  if ((scenarios ?? []).length === 0) {
    throw new Error(
      `${engine} 还没有任何真机录制夹具，无法推断体检场景；请显式 --scenarios（先按录制器录一轮）`,
    );
  }
  return scenarios;
}

/**
 * **非 wire 证据面**：能力是真的、但证据不经过 ACP/RPC 线（因此没有 wire 夹具可录）。
 *
 * 数据来自 `scripts/engine-scenario-gaps.json` 的 `unrecordable[]`：只有当该条目
 * **显式带了 `evidence[]`（EngineEvent 级用例）** 时才认作「非 wire 证据面」——
 * 光写 `unrecordable` 不算，避免退化成「悄悄不看」。体检据此跳过该场景，
 * 并在报告里列出理由与证据路径（谁要验证就去跑那些用例）。
 */
/** 纯过滤（gaps 对象 → 该引擎的非 wire 证据面），便于自检直接构造反例。 */
export function wireImpossibleForFrom(gaps, engine) {
  if (!gaps || !Array.isArray(gaps.unrecordable)) return [];
  return gaps.unrecordable
    .filter(
      (item) =>
        item?.engine === engine &&
        typeof item.scenario === 'string' &&
        Array.isArray(item.evidence) &&
        item.evidence.length > 0 &&
        item.evidence.every((p) => typeof p === 'string'),
    )
    .map((item) => ({ scenario: item.scenario, reason: item.reason ?? '', evidence: item.evidence }));
}

/** 读仓库 gaps 后的便捷入口（报告与 scenariosFor 用）。 */
export function wireImpossibleFor(engine) {
  const gaps = (() => {
    try {
      return JSON.parse(readFileSync(join(ROOT, 'scripts', 'engine-scenario-gaps.json'), 'utf8'));
    } catch {
      return undefined;
    }
  })();
  return wireImpossibleForFrom(gaps, engine);
}

export function scenariosFor(engine) {
  const skip = new Set(wireImpossibleFor(engine).map((item) => item.scenario));
  return [...DOCTOR_SCENARIOS, ...(SCENARIO_EXTRAS[engine] ?? [])].filter(
    (scenario) => !skip.has(scenario),
  );
}

/**
 * 晋级时「必须留在 live」的辅助场景（纯函数，doctor 与自检共用）。
 *
 * 规则：live 里存在、不在本次候选、不是 live 台账声明的正式场景、且在覆盖表里是
 * `extra`（能力面证据而非 G2 矩阵格）。
 *
 * 为什么 `declaredInLiveLedger` 只收 **live** 条目：superseded 条目是历史证据记录，
 * 它声明过的辅助探针早已不是正式场景；若把它也算作「已声明」，工具会在下一次晋级时
 * 把这些场景从保留名单里剔除并归档出 live —— 自己弄丢能力面证据，下轮体检的
 * native 缺口棘轮随即报红。
 */
export function preservedAuxiliaryScenarios({
  candidateNames,
  declaredInLiveLedger,
  liveScenarios,
  auxiliary,
}) {
  return liveScenarios.filter(
    (scenario) =>
      !candidateNames.has(scenario) && !declaredInLiveLedger.has(scenario) && auxiliary.has(scenario),
  );
}

/** 某引擎 **live** 台账条目正式声明的场景集合（superseded / evicted 不计）。 */
export function liveLedgerScenarios(engine, ledgerPath = LEDGER_PATH) {
  const set = new Set();
  if (!existsSync(ledgerPath)) return set;
  for (const entry of readLedger(ledgerPath).entries ?? []) {
    if (entry.engine !== engine) continue;
    if ((entry.evidenceStatus ?? 'live') !== 'live') continue;
    for (const scenario of Array.isArray(entry.scenarios) ? entry.scenarios : []) set.add(scenario);
  }
  return set;
}


/**
 * 推导「写进台账的正式场景集合」（纯函数，doctor 与自检共用）。
 *
 * 与候选集合（写进 live 的全部录制）分开的原因：T2 引擎的体检默认录现场全部夹具，
 * 里面含 `capability-probe` / `question` 这类**辅助能力面证据**。它们必须在 live 里，
 * 但不该被声明成本版本的正式认证场景（否则「辅助探针不进认证集」不变量在一次默认
 * 全量晋级后失真，sha 口径也会与认证测试分叉）。
 *
 * 优先级：
 *   ① 显式 `--formal-scenarios`（调用方明确指定）；
 *   ② 现有 **live** 台账声明过的场景 ∩ 候选（沿用上一次的正式集，升级不改变口径）；
 *   ③ 都没有 → 全部候选（首次晋级与老行为一致）。
 * 结果永远 ⊆ 候选；交集为空时退回候选（避免把一次正常晋级卡死）。
 * `coverage:'extra'` 的真机探针（如 question-background）与 `capabilityProbe` 探针
 * （capability-probe）从②③里剔除：它们可以被录、被存档，但**不能靠一次默认晋级**
 * 变成正式认证场景；要正式化必须显式 `--formal-scenarios`。
 */
export function deriveFormalScenarios({
  candidateNames,
  liveLedgerScenarios,
  explicit,
  extraScenarios = [],
}) {
  const candidates = [...candidateNames];
  if (Array.isArray(explicit) && explicit.length > 0) return [...new Set(explicit)];
  const notFormal = new Set(extraScenarios);
  const formalCandidates = candidates.filter((scenario) => !notFormal.has(scenario));
  if (liveLedgerScenarios !== undefined && liveLedgerScenarios.size > 0) {
    const kept = formalCandidates.filter((scenario) => liveLedgerScenarios.has(scenario)).sort();
    if (kept.length > 0) return kept;
  }
  return formalCandidates.sort();
}

/** 重复录制上限：再多也只是烧 token，方差地板 n<=5 足够暴露时序/文案抖动。 */
export const MAX_REPEAT = 5;
/** 单场景瞬态失败（上游 5xx/流断开）的自动重试上限；与 --repeat（方差测量）语义不同。 */
export const MAX_RETRY = 5;

export function parseArgs(argv) {
  const args = {
    engine: undefined,
    candidate: undefined,
    from: undefined,
    modelId: undefined,
    switchModelId: undefined,
    probeFeatures: false,
    keepWire: false,
    retry: 0,
    /** 是否包含慢场景（resume/compact：两段式录制，单次可到 5–10 分钟）。 */
    includeSlow: false,
    /** 显式排除慢场景（T1 默认清单里含 resume/compact，升级体检想快速跑一轮时用）。 */
    excludeSlow: false,
    scenarios: [...DOCTOR_SCENARIOS],
    /** 用户是否显式传了 --scenarios（决定要不要按引擎补 extras）。 */
    scenariosExplicit: false,
    out: undefined,
    engineVersion: undefined,
    timeoutSec: 600,
    repeat: 1,
    repeatExplicit: false,
    evaluate: false,
    stageExpectedDiff: false,
    strictAuto: false,
    promote: false,
    write: false,
    status: false,
    capabilityAudit: false,
    acceptStructuralChange: undefined,
    acceptNewBaseline: undefined,
    acceptReview: undefined,
    acceptCapabilityAudit: undefined,
    incident: undefined,
    promoteIncident: undefined,
    confirm: undefined,
    graduate: false,
    id: undefined,
    json: false,
    failOnVerdict: false,
    selftest: false,
    help: false,
  };
  const requireNonEmptyOpt = (optFlag, value) => {
    if (value === undefined || value.startsWith('--') || value.trim() === '') {
      throw new Error(`${optFlag} 需要非空值`);
    }
    return value.trim();
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--engine') args.engine = argv[++i];
    else if (flag === '--candidate') args.candidate = argv[++i];
    else if (flag === '--from') args.from = argv[++i];
    else if (flag === '--scenarios') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--scenarios 缺少值');
      args.scenariosExplicit = true;
      args.scenarios = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    } else if (flag === '--out') args.out = argv[++i];
    else if (flag === '--engine-version') args.engineVersion = argv[++i];
    // 引擎模型透传：opencode 等引擎的默认档会 401，T2 体检必须能指定已配置模型。
    else if (flag === '--model-id') args.modelId = requireNonEmptyOpt('--model-id', argv[++i]);
    else if (flag === '--switch-model-id') args.switchModelId = requireNonEmptyOpt('--switch-model-id', argv[++i]);
    else if (flag === '--probe-features') args.probeFeatures = true;
    // 失败现场保留：录制断言失败时默认不落 wire（避免把不完整录制伪装成证据），
    // 但体检恰恰需要知道「为什么录不到」—— 透传给 recorder 的 `--keep-wire`，
    // 失败时留下 wire.failed.jsonl 供诊断（成功路径不受影响）。
    else if (flag === '--keep-wire') args.keepWire = true;
    else if (flag === '--retry') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 0 || value > MAX_RETRY) {
        throw new Error(`--retry 必须是 0-${MAX_RETRY} 的整数（收到 ${String(argv[i])}）`);
      }
      args.retry = value;
    }
    else if (flag === '--include-slow') args.includeSlow = true;
    else if (flag === '--exclude-slow') args.excludeSlow = true;
    else if (flag === '--timeout') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout 必须是正数（秒）');
      args.timeoutSec = value;
    } else if (flag === '--repeat') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > MAX_REPEAT) {
        throw new Error(`--repeat 必须是 1-${MAX_REPEAT} 的整数（收到 ${String(argv[i])}）`);
      }
      args.repeat = value;
      args.repeatExplicit = true;
    } else if (flag === '--evaluate') args.evaluate = true;
    else if (flag === '--stage-expected-diff') args.stageExpectedDiff = true;
    else if (flag === '--strict-auto') args.strictAuto = true;
    else if (flag === '--promote') args.promote = true;
    else if (flag === '--formal-scenarios') {
      args.formalScenarios = argv[++i]
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    }
    else if (flag === '--status') args.status = true;
    else if (flag === '--capability-audit') args.capabilityAudit = true;
    else if (flag === '--accept-structural-change') {
      const value = argv[++i];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--accept-structural-change 缺少理由：可以接受结构变化，但必须写明看了什么、为什么可接受');
      }
      args.acceptStructuralChange = value.trim();
    } else if (flag === '--accept-new-baseline') {
      const value = argv[++i];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--accept-new-baseline 缺少理由：接受新增无基线场景时必须点名场景及验证依据');
      }
      args.acceptNewBaseline = value.trim();
    } else if (flag === '--accept-review') {
      const value = argv[++i];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--accept-review 缺少理由：接受 REVIEW 评估时必须写明审阅依据');
      }
      args.acceptReview = value.trim();
    } else if (flag === '--accept-capability-audit') {
      const value = argv[++i];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--accept-capability-audit 缺少理由：S1b 必须写明具体复查能力项与核查结论');
      }
      args.acceptCapabilityAudit = value.trim();
    }
    else if (flag === '--write') args.write = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--incident') args.incident = argv[++i];
    else if (flag === '--promote-incident') args.promoteIncident = argv[++i];
    else if (flag === '--confirm') args.confirm = argv[++i];
    else if (flag === '--graduate') args.graduate = true;
    else if (flag === '--probation') args.graduate = false;
    else if (flag === '--id') args.id = argv[++i];
    else if (flag === '--fail-on-verdict') args.failOnVerdict = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  // T1 常备名单之外，**显式给了场景**时也允许 T2 引擎跑候选体检（如 pi 的升级验证）：
  // doctor 的默认 10 场景要求属于 T1 门禁，T2 只对它现场有的场景负责，所以必须显式
  // 传 `--scenarios`；不传仍按老口径拒绝，避免误把 T2 塞进 T1 常备名单。
  if (
    args.engine !== undefined &&
    !DOCTOR_ENGINES.includes(args.engine) &&
    !DOCTOR_T2_ENGINES.includes(args.engine)
  ) {
    throw new Error(`--engine 只能是 ${DOCTOR_ENGINES.join('|')}（T2：${DOCTOR_T2_ENGINES.join('|')}）`);
  }
  const knownScenarios = new Set([
    ...DOCTOR_SCENARIOS,
    ...Object.values(SCENARIO_EXTRAS).flat(),
    ...SCENARIO_NAMES,
  ]);
  const badScenario = args.scenarios.find((scenario) => !knownScenarios.has(scenario));
  if (badScenario !== undefined) {
    throw new Error(`未知场景：${badScenario}（可选 ${[...knownScenarios].join('|')}）`);
  }
  // 未显式指定场景时按引擎补齐：T1 走常备清单 + extras（例：claude 默认多要求 plan）；
  // T2 只体检**它现场已经录过的场景**（不承担 T1 的 10 场景默认要求）。
  args.scenarioSource = args.scenariosExplicit
    ? 'explicit'
    : args.engine === undefined
      ? 'explicit'
      : DOCTOR_T2_ENGINES.includes(args.engine)
        ? 'recorded-fixtures'
        : 't1-defaults';
  if (!args.scenariosExplicit && args.engine !== undefined) {
    args.scenarios = DOCTOR_T2_ENGINES.includes(args.engine)
      ? recordedScenariosFor(args.engine)
      : scenariosFor(args.engine);
    // 慢场景默认不跑：两段式录制（resume/compact）在部分引擎上单次要 5–10 分钟，
    // 会让一次体检变成半小时。要跑显式 `--include-slow`（或显式 --scenarios 点名）。
    if (DOCTOR_T2_ENGINES.includes(args.engine) && args.includeSlow !== true) {
      const slow = args.scenarios.filter((scenario) => SLOW_SCENARIOS.has(scenario));
      args.scenarios = args.scenarios.filter((scenario) => !SLOW_SCENARIOS.has(scenario));
      args.skippedSlow = slow;
    }
    assertInferredScenarios(args.engine, args.scenarios);
  }
  // 显式 `--exclude-slow`：任何引擎（含 T1 的 resume/compact extras）都可以跳过慢场景。
  if (args.excludeSlow === true && args.includeSlow !== true) {
    const slow = args.scenarios.filter((scenario) => SLOW_SCENARIOS.has(scenario));
    if (slow.length > 0) {
      args.scenarios = args.scenarios.filter((scenario) => !SLOW_SCENARIOS.has(scenario));
      args.skippedSlow = [...(args.skippedSlow ?? []), ...slow];
    }
  }
  if (args.includeSlow && args.excludeSlow) {
    throw new Error('--include-slow 与 --exclude-slow 互斥');
  }
  if (
    args.switchModelId !== undefined &&
    args.modelId !== undefined &&
    args.switchModelId.trim() === args.modelId.trim()
  ) {
    throw new Error(`--switch-model-id 不能与 --model-id 相同（收到 ${args.switchModelId}）`);
  }
  if (
    !args.capabilityAudit &&
    !args.status &&
    !args.selftest &&
    !args.help &&
    args.from === undefined &&
    Array.isArray(args.scenarios) &&
    args.scenarios.includes('model-hot-switch') &&
    !args.switchModelId
  ) {
    throw new Error('model-hot-switch 场景必须显式传入 --switch-model-id <目标模型>（且不同于初始模型）');
  }
  if (args.from !== undefined && args.candidate !== undefined) {
    throw new Error('--from 与 --candidate 互斥（--from 只复验已录制目录，不重新启动候选 CLI）');
  }
  if (args.stageExpectedDiff === true && args.promote !== true) {
    args.evaluate = true;
  }
  if (args.write && !args.promote) throw new Error('--write 只能与 --promote 一起使用');
  if (args.formalScenarios !== undefined && !args.promote) {
    throw new Error('--formal-scenarios 只能与 --promote 一起使用（它决定台账声明的正式场景集）');
  }
  if (args.acceptStructuralChange !== undefined && !args.promote) {
    throw new Error('--accept-structural-change 只能与 --promote 一起使用（它记录晋级时对结构变化的审阅理由）');
  }
  if (args.acceptNewBaseline !== undefined && !args.promote) {
    throw new Error('--accept-new-baseline 只能与 --promote 一起使用（它记录晋级时对新增无基线场景的审阅依据）');
  }
  if (args.acceptReview !== undefined && !args.promote) {
    throw new Error('--accept-review 只能与 --promote 一起使用（它记录晋级时对 REVIEW 评估的审阅理由）');
  }
  if (args.acceptCapabilityAudit !== undefined && !args.promote) {
    throw new Error('--accept-capability-audit 只能与 --promote 一起使用（它记录 S1b 能力复查结论）');
  }
  if (args.strictAuto === true && args.acceptCapabilityAudit !== undefined) {
    throw new Error('--strict-auto 严控低阶自动模式禁止 --accept-capability-audit（S1b 必须交高阶模型人工复查）');
  }
  if (args.strictAuto === true && args.acceptNewBaseline !== undefined) {
    throw new Error('--strict-auto 严控低阶自动模式禁止 --accept-new-baseline（新增无基线场景必须停手并转交高阶模型审阅）');
  }
  if (args.acceptStructuralChange !== undefined) {
    args.acceptStructuralChange = validateAcceptReason('structural-change', args.acceptStructuralChange);
  }
  if (args.acceptNewBaseline !== undefined) {
    args.acceptNewBaseline = validateAcceptReason('new-baseline', args.acceptNewBaseline);
  }
  if (args.acceptReview !== undefined) {
    args.acceptReview = validateAcceptReason('review', args.acceptReview);
  }
  if (args.acceptCapabilityAudit !== undefined) {
    args.acceptCapabilityAudit = validateAcceptReason('capability-audit', args.acceptCapabilityAudit);
  }
  if (args.strictAuto === true) {
    if (args.acceptStructuralChange !== undefined) {
      throw new Error('--strict-auto 严控低阶自动模式禁止 --accept-structural-change（结构变化必须停手并转交高阶模型审阅）');
    }
    if (args.acceptReview !== undefined) {
      throw new Error('--strict-auto 严控低阶自动模式禁止 --accept-review（REVIEW 评估必须停手并转交高阶模型审阅）');
    }
    if (args.graduate === true) {
      throw new Error('--strict-auto 严控低阶自动模式禁止 --graduate（只允许观察期 probation 晋级）');
    }
    if (args.engineVersion !== undefined) {
      throw new Error('--strict-auto 禁止 --engine-version（只能用 probe 现场探测版本）');
    }
    if (args.repeatExplicit === true && args.repeat === 1) {
      throw new Error('--strict-auto 禁止显式 --repeat 1（有差异时必须允许自动方差复录）');
    }
    if (args.promote === true && args.write !== true) {
      args.stageExpectedDiff = true;
    } else if (args.evaluate === true) {
      args.stageExpectedDiff = true;
    }
  }
  // 显式 --engine-version 会把 recorder 的 engineVersionSource 记成 flag；
  // flag 不是现场探测证据，绝不能晋级。录制前就拒绝，避免白烧 token。
  if (args.promote && args.engineVersion !== undefined) {
    throw new Error(
      '--promote 不接受 --engine-version：显式版本号的来源是 flag，不是 probe 现场探测；' +
        '请去掉 --engine-version 让录制器探测版本。',
    );
  }
  return args;
}

/**
 * 基线夹具自报的 `modelId`（没有就 undefined）。
 *
 * 为什么要拿它当默认探针模型：多数引擎的「默认档」走引擎自身 auth，本机凭据写在
 * provider 配置里 → 不指定模型必 401（opencode 实测）。而**基线当时就是这么录成的**，
 * 用它既能跑通，也让结构差异可比（否则还会被判定 `modelMismatch` 降级成 REVIEW）。
 * 显式 `--model-id` 永远优先。
 */
function baselineModelId(baselineDir) {
  const meta = readJson(join(baselineDir, 'snapshot.json'));
  return typeof meta?.modelId === 'string' && meta.modelId !== '' ? meta.modelId : undefined;
}

/**
 * 基线夹具自报的特殊配置档（如 opencode/approval 的 `permission-ask`）。
 * 只有显式声明了非 `probe-default` 的配置档才透传给录制器，避免普通场景多余参数。
 */
function baselineConfigProfile(baselineDir) {
  const meta = readJson(join(baselineDir, 'snapshot.json'));
  return typeof meta?.configProfile === 'string' &&
    meta.configProfile !== '' &&
    meta.configProfile !== 'probe-default'
    ? meta.configProfile
    : undefined;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function tail(text, max = 1200) {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

/** 汇总单次录制/读取结果的元数据、基线 wire diff、同版本/模型漂移标记。 */
function inspectRecordedRun({
  status,
  meta,
  baseline,
  output,
  engine,
  probeModelId,
  probeModelSource,
  timedOut = false,
  stderrText = '',
  stdoutText = '',
}) {
  const baselineMeta =
    status === 'recorded' && existsSync(join(baseline, 'snapshot.json'))
      ? readJson(join(baseline, 'snapshot.json'))
      : undefined;
  const baselineModel = typeof baselineMeta?.modelId === 'string' ? baselineMeta.modelId : undefined;
  const candidateModel = typeof meta?.modelId === 'string' ? meta.modelId : undefined;
  const modelMismatch =
    baselineModel !== undefined && candidateModel !== undefined && baselineModel !== candidateModel
      ? { baseline: baselineModel, candidate: candidateModel }
      : undefined;
  // 同版本重录（版本没变）：结构差异只可能来自模型/时序噪声，不构成升级阻断 ——
  // 版本升级时的结构差异仍按原口径判 BLOCKING。
  const baselineVersion =
    typeof baselineMeta?.engineVersion === 'string' ? baselineMeta.engineVersion : undefined;
  const sameVersion =
    baselineVersion !== undefined &&
    typeof meta?.engineVersion === 'string' &&
    baselineVersion === meta.engineVersion;
  let diff;
  if (status === 'recorded' && existsSync(join(baseline, 'wire.jsonl'))) {
    try {
      // 传输层（http）与引擎可选噪声统一由 diffOptionsFor 控制（与 candidate-eval / promote / variance 同源）。
      const parsedDiff = buildReport(baseline, output, diffOptionsFor(engine));
      if (Number(parsedDiff?.skipped ?? 0) > 0) {
        diff = {
          error: `wire.jsonl 解析失败（含 ${parsedDiff.skipped} 行非法 JSON，fail-closed）`,
          skipped: parsedDiff.skipped,
        };
      } else {
        diff = parsedDiff;
      }
    } catch (err) {
      diff = { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return {
    status,
    meta,
    diff,
    ...(probeModelId === undefined ? {} : { probeModelId }),
    ...(probeModelSource === undefined ? {} : { probeModelSource }),
    ...(timedOut ? { timedOut: true } : {}),
    ...(modelMismatch === undefined ? {} : { modelMismatch }),
    ...(sameVersion ? { sameVersion: true } : {}),
    ...(status === 'failed'
      ? { stderr: tail(stderrText), stdout: tail(stdoutText) }
      : {}),
  };
}

/** 从已录制目录定位单场景目录（兼容 <from>/<engine>/<scenario> 与平铺 <from>/<scenario>）。 */
function resolveFromScenarioDir(fromDir, engine, scenario, repeatRun = 1) {
  const candidates =
    repeatRun === 1
      ? [join(fromDir, engine, scenario), join(fromDir, scenario)]
      : [join(fromDir, engine, `repeat-${repeatRun}`, scenario), join(fromDir, `repeat-${repeatRun}`, scenario)];
  return candidates.find(
    (dir) => existsSync(join(dir, 'wire.jsonl')) && existsSync(join(dir, 'snapshot.json')),
  );
}

/** 复用 `--from` 目录的已录制证据（不 spawn CLI，零额外录制 token）。 */
function loadRecordedRun({ fromDir, engine, scenario, output, baseline, args, repeatRun = 1 }) {
  const sourceDir = resolveFromScenarioDir(fromDir, engine, scenario, repeatRun);
  if (sourceDir === undefined) {
    return inspectRecordedRun({
      status: 'failed',
      meta: undefined,
      baseline,
      output,
      engine,
      args,
      stderrText: `--from 缺少场景 ${scenario}（第 ${repeatRun} 次）的 wire.jsonl / snapshot.json`,
      stdoutText: '',
    });
  }
  if (resolve(sourceDir) !== resolve(output)) {
    mkdirSync(output, { recursive: true });
    for (const file of ['wire.jsonl', 'snapshot.json']) {
      cpSync(join(sourceDir, file), join(output, file));
    }
  }
  const meta = readJson(join(output, 'snapshot.json'));
  if (meta === undefined) {
    return inspectRecordedRun({
      status: 'failed',
      meta: undefined,
      baseline,
      output,
      engine,
      args,
      stderrText: `--from 场景 ${scenario} 的 snapshot.json 无法解析`,
      stdoutText: '',
    });
  }
  const probeModelId = typeof meta.modelId === 'string' && meta.modelId !== '' ? meta.modelId : undefined;
  return inspectRecordedRun({
    status: 'recorded',
    meta,
    baseline,
    output,
    engine,
    args,
    probeModelId,
    probeModelSource: probeModelId === undefined ? undefined : 'recorded-from',
  });
}

/** 录一次（`--repeat` 的单个运行）：返回状态、元数据与对基线的结构差异。 */
function recordOnce({ spawn, engine, scenario, output, baseline, args, env }) {
  // recorder 的 stdout/stderr 落文件而不是 pipe：引擎 daemon 会继承管道写端，
  // pipe 模式下 spawnSync 会一直等「所有写端关闭」。
  mkdirSync(output, { recursive: true });
  const outLog = join(output, '_recorder.stdout.log');
  const errLog = join(output, '_recorder.stderr.log');
  const outFd = openSync(outLog, 'w');
  const errFd = openSync(errLog, 'w');
  const configProfile = baselineConfigProfile(baseline);
  let result;
  try {
    result = spawn(
    process.execPath,
    [
      RECORDER,
      '--engine',
      engine,
      '--scenario',
      scenario,
      '--output',
      output,
      ...(args.engineVersion === undefined ? [] : ['--engine-version', args.engineVersion]),
      // 未显式指定模型时，沿用基线夹具自报的模型（见 baselineModelId 的理由）。
      ...((args.modelId ?? baselineModelId(baseline)) === undefined
        ? []
        : ['--model-id', args.modelId ?? baselineModelId(baseline)]),
      ...(args.switchModelId === undefined ? [] : ['--switch-model-id', args.switchModelId]),
      ...(configProfile === undefined ? [] : ['--config-profile', configProfile]),
      ...(args.keepWire === true ? ['--keep-wire'] : []),
      // 瞬态失败重试：上游 503/流断开按 E_RECORD_FAILED 抛，recorder 侧可重跑整场景（成功只写一份）。
      ...((args.retry ?? 0) > 0 ? ['--retry', String(args.retry)] : []),
    ],
    {
      cwd: ROOT,
      env,
      // 时间预算由**文件重定向 + 外层轮询**控制（见下）：两段式场景要起两次会话，
      // 单段预算不够，翻倍给。
      timeout: args.timeoutSec * (TWO_PHASE_SCENARIOS.has(scenario) ? 2 : 1) * 1000,
      // **不能用 'pipe'**：opencode serve 会 double-fork 成常驻 daemon 并继承父进程的
      // stdout/stderr —— spawnSync 会等到所有写端关闭，daemon 不退就永远等下去
      // （实测 doctor 卡 20+ 分钟、recorder 明明已经写盘退出）。改成写文件，同步等待
      // 只依赖 recorder 自身的退出。
      stdio: ['ignore', outFd, errFd],
    },
  );
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
  // 注入的 fake spawn（selftest）没有真实 fd，仍回落到它返回的 stdout/stderr。
  const stdoutText = (() => {
    try {
      return readFileSync(outLog, 'utf8');
    } catch {
      return result.stdout ?? '';
    }
  })();
  const stderrText = (() => {
    try {
      return readFileSync(errLog, 'utf8');
    } catch {
      return result.stderr ?? '';
    }
  })();
  const status = result.status === 0 ? 'recorded' : 'failed';
  const meta = status === 'recorded' ? readJson(join(output, 'snapshot.json')) : undefined;
  const probeModelId = args.modelId ?? baselineModelId(baseline);
  const probeModelSource = args.modelId !== undefined ? 'flag' : probeModelId !== undefined ? 'baseline' : undefined;
  // spawnSync 超时会带 error.code='ETIMEDOUT'（或被 SIGTERM 杀掉）：必须在报告里
  // 区分「引擎/协议失败」与「录制太慢被自身预算掐断」。
  const timedOut =
    status !== 'recorded' &&
    (result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM' || result.signal === 'SIGKILL');
  return inspectRecordedRun({
    status,
    meta,
    baseline,
    output,
    engine,
    args,
    probeModelId,
    probeModelSource,
    timedOut,
    stderrText,
    stdoutText,
  });
}

/**
 * 方差地板：同版本重复录制 run1 vs runN 的结构差异。
 *
 * 只有「方差 < 本次与基线的差异」时，基线差异才能归因到版本；否则结论必须
 * INCONCLUSIVE（时序/文案抖动足以制造同样大的差异）。
 */
export function computeVariance(runs, engine) {
  const recorded = runs.filter((run) => run.status === 'recorded');
  if (recorded.length < 2) return undefined;
  const first = recorded[0];
  const last = recorded[recorded.length - 1];
  try {
    const report = buildReport(first.output, last.output, diffOptionsFor(engine));
    return {
      runs: recorded.length,
      fromRun: first.run,
      toRun: last.run,
      summary: report.summary,
      verdict: report.verdict,
    };
  } catch (err) {
    return {
      runs: recorded.length,
      fromRun: first.run,
      toRun: last.run,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 方差是否吃掉信号。
 *
 * 字面规则是「方差 >= 差异 → INCONCLUSIVE」。零信号（基线差异 0）单独处理：
 * `0 >= 0` 会把「两次录制完全一致且与基线一致」误判成不可归因，故只在
 * 「有方差（>0）」时才因零信号判 INCONCLUSIVE；有方差而基线无差异，本身就说明
 * 抖动足以制造 diff，必须阻断「无影响」的结论。
 */
export function isInconclusive(varianceStructural, baselineStructural) {
  if (varianceStructural <= 0) return false;
  if (baselineStructural <= 0) return true;
  return varianceStructural >= baselineStructural;
}

/** 把 doctor 的 `<out>/<scenario>` 布局装配成 promote/eval 需要的 `<root>/<engine>/<scenario>`。
 *  只复制 {wire.jsonl, snapshot.json}，绝不携带候选根里可能残留的旧/伪 expected.json。 */
function stageRecordings(outDir, engine, scenarios, targetRoot) {
  for (const scenario of scenarios) {
    const source = join(outDir, scenario);
    const target = join(targetRoot, engine, scenario);
    mkdirSync(target, { recursive: true });
    for (const file of ['wire.jsonl', 'snapshot.json']) {
      if (existsSync(join(source, file))) cpSync(join(source, file), join(target, file));
    }
  }
  return targetRoot;
}

/** 录制后语义评估：装配临时候选根 → 调 engine-candidate-eval（不覆盖基线）。 */
function buildEvaluation({ args, outDir, engine, scenarios, io, log }) {
  const recorded = scenarios.filter((item) => item.status === 'recorded');
  if (recorded.length === 0) {
    return { ok: false, verdict: 'SKIPPED', note: '没有录制成功的场景，跳过语义评估。' };
  }
  const viewRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-eval-'));
  try {
    stageRecordings(
      outDir,
      engine,
      recorded.map((item) => item.scenario),
      viewRoot,
    );
    const evaluate = io.evaluate ?? evaluateCandidate;
    const isDryRun = io.evaluateDryRun === true;
    const wantStageExpectedDiff =
      args.write !== true && (args.stageExpectedDiff === true || args.strictAuto === true);
    const result = evaluate(
      {
        engine,
        from: viewRoot,
        out: join(outDir, 'candidate-eval'),
        timeoutSec: args.timeoutSec,
        json: false,
        dryRun: isDryRun,
        ...(wantStageExpectedDiff ? { stageExpectedDiff: true } : {}),
        // 只有晋级通道才携带「已审阅接受」的理由：`--evaluate` 单独跑时结构差异/缺基线仍是阻断事实。
        ...(args.acceptStructuralChange === undefined
          ? {}
          : { acceptStructuralChange: args.acceptStructuralChange }),
        ...(args.acceptNewBaseline === undefined
          ? {}
          : { acceptNewBaseline: args.acceptNewBaseline }),
      },
      {
        baselineRoot: io.snapshotsRoot,
        spawnSync: io.evalSpawnSync,
        testFiles: io.testFiles,
        ...(io.vitestEntry !== undefined ? { vitestEntry: io.vitestEntry } : {}),
        ...(io.capBaselinePath === undefined ? {} : { capBaselinePath: io.capBaselinePath }),
        log,
      },
    );
    const verdict = result?.overall?.verdict ?? 'ERROR';
    return {
      ok: verdict === 'PASS' || verdict === 'REVIEW',
      verdict,
      dryRun: isDryRun || result?.scenarios?.some((row) => row.dryRun === true) === true,
      candidateMeta: result?.candidateMeta,
      outDir: result?.outDir,
      expectedRecomputed: result?.expectedRecomputed === true,
      ...(result?.expectedDiff === undefined ? {} : { expectedDiff: result.expectedDiff }),
      ...(result?.capabilityEvidence === undefined ? {} : { capabilityEvidence: result.capabilityEvidence }),
      note: result?.note,
      scenarios: (result?.scenarios ?? []).map((row) => ({
        scenario: row.scenario,
        drive: row.drive,
        ...(row.dryRun === true ? { dryRun: true } : {}),
        ...(row.error === undefined ? {} : { error: row.error }),
        structural: row.structural,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      verdict: 'ERROR',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    rmSync(viewRoot, { recursive: true, force: true });
  }
}

function sameSortedSet(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((item, index) => item === expected[index])
  );
}

function extractSideChannelSchemaEntries(meta) {
  if (!meta || typeof meta !== 'object') return [];
  const raw = Array.isArray(meta.sideChannelSchema)
    ? meta.sideChannelSchema
    : meta.sideChannelSchema && typeof meta.sideChannelSchema === 'object'
      ? [meta.sideChannelSchema]
      : [];
  return raw.filter((item) => item && typeof item === 'object');
}

function sideChannelKeySet(entries) {
  const keys = new Set();
  for (const entry of entries) {
    const binding = typeof entry.binding === 'string' ? entry.binding : '';
    const keyPaths = Array.isArray(entry.keyPaths)
      ? entry.keyPaths
      : Array.isArray(entry.keys)
        ? entry.keys
        : [];
    for (const kp of keyPaths) {
      if (typeof kp === 'string' && kp !== '') keys.add(binding ? `${binding}:${kp}` : kp);
    }
  }
  return keys;
}

export function buildSideChannelDiff({ scenarios }) {
  const byScenario = {};
  const addedAll = new Set();
  const removedAll = new Set();
  const baseKeysAll = new Set();
  const candKeysAll = new Set();

  for (const item of scenarios ?? []) {
    if (item.status !== 'recorded') continue;
    const baseMeta = item.baseline ? readJson(join(item.baseline, 'snapshot.json')) : undefined;
    const candMeta = item.output ? readJson(join(item.output, 'snapshot.json')) : undefined;
    const bSet = sideChannelKeySet(extractSideChannelSchemaEntries(baseMeta));
    const cSet = sideChannelKeySet(extractSideChannelSchemaEntries(candMeta));
    for (const k of bSet) baseKeysAll.add(k);
    for (const k of cSet) candKeysAll.add(k);
    const addedKeys = [...cSet].filter((k) => !bSet.has(k)).sort();
    const removedKeys = [...bSet].filter((k) => !cSet.has(k)).sort();
    if (addedKeys.length > 0 || removedKeys.length > 0) {
      byScenario[item.scenario] = { addedKeys, removedKeys };
      for (const k of addedKeys) addedAll.add(k);
      for (const k of removedKeys) removedAll.add(k);
    }
  }
  const addedKeys = [...addedAll].sort();
  const removedKeys = [...removedAll].sort();
  return {
    addedKeys,
    removedKeys,
    baselineKeyCount: baseKeysAll.size,
    candidateKeyCount: candKeysAll.size,
    changed: addedKeys.length > 0 || removedKeys.length > 0,
    byScenario,
  };
}

/** 只读特性开关现场探针白名单：严禁把外部字符串拼进 shell，仅放行已知无副作用命令。 */
const FEATURE_PROBE_COMMAND_ALLOWLIST = Object.freeze({
  'codex features list': Object.freeze({
    command: 'codex',
    args: Object.freeze(['features', 'list']),
    parse: parseCodexFeaturesListOutput,
  }),
});

/**
 * 执行 S1b 登记的只读 CLI 特性开关探针，返回漂移/缺失/执行摘要（供 `--capability-audit --probe-features` 与单测使用）。
 * @param {any} audit
 * @param {{ spawnSyncImpl?: (command: string, args: string[], options?: any) => { status?: number | null; stdout?: string; stderr?: string; error?: unknown }; env?: NodeJS.ProcessEnv }} [options]
 */
export function probeWatchedFeatureFlags(audit, { spawnSyncImpl = spawnSync, env = process.env } = {}) {
  const watches = Array.isArray(audit?.featureFlagWatches) ? audit.featureFlagWatches : [];
  if (watches.length === 0) {
    return { probed: false, checked: 0, drifts: [], missing: [], errors: [], commands: [] };
  }
  const byCommand = new Map();
  for (const w of watches) {
    const cmd = typeof w?.cliCommand === 'string' ? w.cliCommand.trim() : '';
    if (!cmd) continue;
    const list = byCommand.get(cmd) ?? [];
    list.push(w);
    byCommand.set(cmd, list);
  }
  let checked = 0;
  const drifts = [];
  const missing = [];
  const errors = [];
  const commands = [];
  for (const [cmd, group] of byCommand.entries()) {
    const spec = FEATURE_PROBE_COMMAND_ALLOWLIST[cmd];
    if (!spec) {
      errors.push(`未在只读白名单中的特性探针命令：${cmd}`);
      continue;
    }
    commands.push(cmd);
    const res = spawnSyncImpl(spec.command, [...spec.args], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      ...(process.platform === 'win32' ? { shell: true } : {}),
      env,
    });
    if (res?.error || res?.status !== 0) {
      const reason = res?.error instanceof Error ? res.error.message : `exit=${String(res?.status)}`;
      errors.push(`${cmd} 执行失败（${reason}）`);
      continue;
    }
    const observed = spec.parse(res.stdout ?? '');
    const evaluated = evaluateFeatureFlagWatches(group, observed);
    checked += evaluated.checked;
    drifts.push(...evaluated.drifts);
    missing.push(...evaluated.missing);
  }
  return { probed: commands.length > 0, checked, drifts, missing, errors, commands };
}

function buildCandidateEnv(candidateDir) {
  const env = { ...process.env };
  if (candidateDir !== undefined) {
    const candidate = resolve(candidateDir);
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new Error(`--candidate 必须是存在的 bin 目录：${candidateDir}`);
    }
    env.PATH = `${candidate}${delimiter}${env.PATH ?? ''}`;
  }
  return env;
}

function buildCapabilityAuditReasonContext(report) {
  const recheck = report?.unsupportedCapabilityRecheck;
  const audit = recheck?.audit;
  const engine = report?.engine;
  const deferredKeys = (audit?.unsupportedSubagentStats ?? [])
    .filter((item) => item?.unsupportedCause === 'client-not-connected')
    .map((item) => `${engine}.${item.field}`);
  const actionableSettingKeys = (audit?.nonHotSettingSwitches ?? [])
    .filter((item) => item?.actionable === true)
    .map((item) => `${engine}.${item.axis}SwitchEffect`);
  const unclassifiedSettingTokens = (audit?.nonHotSettingSwitches ?? [])
    .filter((item) => item?.cause === 'unclassified')
    .map((item) => `${engine}.${item.axis}SwitchEffect`);
  const settingFeatureTokens = (audit?.featureFlagWatches ?? [])
    .flatMap((w) => [w?.key, w?.experimentalRpc].filter((s) => typeof s === 'string' && s.trim() !== ''));
  const fieldDiffHits = [];
  for (const [frameKey, diff] of Object.entries(report?.censusDiff?.fieldDiffs ?? {})) {
    for (const field of diff?.addedFields ?? []) {
      if (typeof field === 'string' && CAPABILITY_SURFACE_FIELD_RE.test(field)) {
        fieldDiffHits.push(`${frameKey}.${field}`);
      }
    }
  }
  const experimentalSignalTokens = (report?.experimentalDiff ?? recheck?.experimentalDiff ?? [])
    .map((item) => (typeof item === 'string' ? item : item?.symbol))
    .filter(Boolean);
  const rawFeatureDrifts = Array.isArray(report?.featureFlagDiff?.drifts)
    ? report.featureFlagDiff.drifts
    : Array.isArray(report?.featureFlagDiff)
      ? report.featureFlagDiff.filter(
          (item) => typeof item === 'string' || item?.promoted === true || item?.observedEnabled !== undefined,
        )
      : [];
  const rawFeatureMissing = Array.isArray(report?.featureFlagDiff?.missing)
    ? report.featureFlagDiff.missing
    : [];
  const rawFeatureErrors = Array.isArray(report?.featureFlagDiff?.errors)
    ? report.featureFlagDiff.errors.filter((e) => typeof e === 'string' && e.trim() !== '')
    : [];
  const featureErrorTokens = rawFeatureErrors.length > 0 ? ['featureFlagProbe'] : [];
  const featureSignalTokens = [
    ...[...rawFeatureDrifts, ...rawFeatureMissing]
      .map((item) => (typeof item === 'string' ? item : item?.key))
      .filter(Boolean),
    ...featureErrorTokens,
  ];
  const signalTokens = [
    ...(report?.censusDiff?.frameTypesAdded ?? []),
    ...(report?.censusDiff?.unclassifiedFrames ?? []),
    ...fieldDiffHits,
    ...(report?.sideChannelDiff?.addedKeys ?? []),
    ...(report?.sideChannelDiff?.removedKeys ?? []),
    ...(report?.capabilityEvidenceDiff?.addedObservedUnsupported ?? []),
    ...(report?.capabilityEvidenceDiff?.contradictions ?? [])
      .map((item) => (typeof item === 'string' ? item : item?.key))
      .filter(Boolean),
    ...(report?.capabilityEvidenceDiff?.sourceDropped ?? [])
      .map((item) => (typeof item === 'string' ? item : item?.key))
      .filter(Boolean),
    ...(report?.capabilityEvidenceDiff?.sideChannelErrors ?? [])
      .map((item) => {
        if (typeof item === 'string') return item;
        const binding = item?.error?.binding;
        if (binding) return binding;
        return item?.engine && item?.scenario ? `${item.engine}/${item.scenario}` : '';
      })
      .filter(Boolean),
    ...(report?.protocolDiffAdded ?? recheck?.protocolDiffAdded ?? []),
    ...experimentalSignalTokens,
    ...featureSignalTokens,
    ...unclassifiedSettingTokens,
  ];
  const requiredIds = [
    ...(audit?.unsupportedFaces ?? []).map((x) => x.face),
    ...(audit?.emulatedFaces ?? []).map((x) => x.face),
    ...(audit?.unsupportedSubagentFields ?? []).map((x) => x.field),
    ...(audit?.unsupportedSubagentStats ?? []).map((x) => x.field),
    ...deferredKeys,
    ...actionableSettingKeys,
    ...settingFeatureTokens,
    ...signalTokens,
  ];
  // 独立分组校验：requiredItems 仅放能力项（deferredKeys / unsupportedFaces / actionableSettingKeys），绝不与 signalTokens 混并。
  const requiredItems = [
    ...new Set([
      ...deferredKeys,
      ...(audit?.unsupportedFaces ?? []).map((x) => x.face),
      ...actionableSettingKeys,
    ]),
  ];
  return { requiredIds, requiredItems, requiredSignals: [...new Set(signalTokens)] };
}

/**
 * 强校验：晋级必须绑定通过的语义评估，且覆盖全部分场景、型号/版本/probe/配置/wire sha 一致、无未解释失败。
 */
function assertPromoteEvaluationGate({ report, outDir, engine, scenarios, args, writeMode }) {
  const capEv = report.capabilityEvidence;
  if (
    capEv &&
    (capEv.hardBlocking === true ||
      (capEv.contradictions?.length ?? 0) > 0 ||
      (capEv.regressions?.length ?? 0) > 0 ||
      (capEv.sideChannelErrors?.length ?? 0) > 0 ||
      (capEv.baselineErrors?.length ?? 0) > 0)
  ) {
    const details = [
      ...(capEv.contradictions ?? []).map((c) => `${c.code}:${c.key}`),
      ...(capEv.regressions ?? []).map((r) => `${r.code}:${r.key}`),
      ...(capEv.sideChannelErrors ?? []).map(
        (s) => `SIDE_CHANNEL_ERROR:${s.engine ?? engine}/${s.scenario ?? ''}`,
      ),
      ...(capEv.baselineErrors ?? []).map((e) => `${e.code}:${e.key ?? e.detail}`),
    ];
    throw new Error(`能力证据硬错误阻断晋级（不可绕过）：${details.join(', ')}`);
  }
  const evaluation = report.evaluation;
  if (evaluation === undefined) {
    throw new Error('--promote 缺少语义评估结果（evaluation）：禁止绕过语义评估直接晋级');
  }
  if (evaluation.verdict !== 'PASS' && evaluation.verdict !== 'REVIEW') {
    const detail = evaluation.error ?? evaluation.note ?? String(evaluation.verdict);
    throw new Error(`语义评估未通过（verdict=${String(evaluation.verdict)}）：${detail}`);
  }
  if (evaluation.verdict === 'REVIEW') {
    // REVIEW 是语义层的独立拦截：结构变化理由不能替它背书（两种理由审的是不同东西）。
    const reason = (args.acceptReview ?? '').trim();
    if (!reason) {
      throw new Error(
        '语义评估为 REVIEW：禁止无审阅理由直接晋级；请人工核对差异后加 --accept-review "<审阅依据>"' +
          (args.acceptStructuralChange === undefined
            ? ''
            : '（--accept-structural-change 只接受结构变化，不能代替 --accept-review）'),
      );
    }
    if (args.acceptReview !== undefined) {
      const reviewRows = (Array.isArray(evaluation.scenarios) ? evaluation.scenarios : []).filter(
        (row) =>
          row?.structural?.verdict === 'REVIEW' ||
          (row?.structural?.skipped === true && row?.structural?.accepted?.kind === 'new-baseline'),
      );
      const reviewDiffRows = (evaluation.expectedDiff?.scenarios ?? []).filter(
        (row) => row.verdict !== 'CLEAN',
      );
      const reviewByScenario = [];
      const seenReview = new Set();
      for (const row of reviewRows) {
        seenReview.add(row.scenario);
        reviewByScenario.push({
          scenario: row.scenario,
          frames: row.structural?.affectedFrames ?? [],
          paths: row.structural?.affectedPaths ?? [],
        });
      }
      for (const item of reviewDiffRows) {
        if (seenReview.has(item.scenario)) continue;
        seenReview.add(item.scenario);
        reviewByScenario.push({ scenario: item.scenario });
      }
      validateAcceptReason(
        'review',
        args.acceptReview,
        reviewByScenario.length > 0
          ? { byScenario: reviewByScenario }
          : { scenarios: scenarios.map((s) => s.scenario) },
      );
    }
  }
  if (writeMode && evaluation.dryRun === true) {
    throw new Error('--promote --write 拒绝 dry-run 语义评估：必须跑真实 vitest eval');
  }
  const evalRows = Array.isArray(evaluation.scenarios) ? evaluation.scenarios : [];
  const rowByScenario = new Map(evalRows.map((row) => [row?.scenario, row]));
  for (const item of scenarios) {
    const row = rowByScenario.get(item.scenario);
    if (row === undefined) {
      throw new Error(`语义评估缺少场景 ${item.scenario} 的覆盖结果，拒绝晋级`);
    }
    if (writeMode && row.dryRun === true) {
      throw new Error(`语义评估场景 ${item.scenario} 为 dry-run，拒绝 --promote --write`);
    }
    if (row.drive !== 'ok') {
      throw new Error(`语义评估场景 ${item.scenario} 失败（drive=${String(row.drive)}）：${row.error ?? '未知错误'}`);
    }
    if (row.error !== undefined) {
      throw new Error(`语义评估场景 ${item.scenario} 存在未解决错误：${String(row.error)}`);
    }
    const sv = row.structural?.verdict;
    // 结构 BLOCKING 只有在「已人工审阅接受」（structural.accepted）且晋级命令确实带了理由时才降级为
    // REVIEW；基线缺失（skipped: true）只有在「已人工审阅新基线」（kind === 'new-baseline'）且带
    // --accept-new-baseline 理由时才放行；INCONCLUSIVE（方差吃掉信号）/ 解析失败无论带什么理由都仍阻断。
    const acceptedStructural =
      sv === 'BLOCKING' &&
      row.structural?.accepted !== undefined &&
      row.structural?.accepted?.kind !== 'new-baseline' &&
      (args.acceptStructuralChange ?? '').trim() !== '';
    const acceptedNewBaseline =
      row.structural?.skipped === true &&
      row.structural?.error === undefined &&
      row.structural?.accepted?.kind === 'new-baseline' &&
      (args.acceptNewBaseline ?? '').trim() !== '';
    if (
      (row.structural?.skipped === true && !acceptedNewBaseline) ||
      row.structural?.error !== undefined ||
      sv === 'INCONCLUSIVE' ||
      (sv === 'BLOCKING' && !acceptedStructural)
    ) {
      throw new Error(
        `语义评估场景 ${item.scenario} 结构判定阻断（${String(sv ?? row.structural?.reason ?? row.structural?.error)}）`,
      );
    }
  }
  const meta = evaluation.candidateMeta;
  if (meta === undefined || meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('语义评估缺少 candidateMeta，无法证明评估结果绑定到本次候选证据');
  }
  const recordedMetas = scenarios.map((item) => ({
    scenario: item.scenario,
    snapshot: readJson(join(item.output, 'snapshot.json')),
  }));
  const versions = [...new Set(recordedMetas.map((m) => m.snapshot?.engineVersion).filter(Boolean))].sort();
  if (versions.length !== 1 || !sameSortedSet(meta.engineVersions, versions)) {
    throw new Error(
      `语义评估版本 (${Array.isArray(meta.engineVersions) ? meta.engineVersions.join(',') : String(meta.engineVersions)}) 与待晋级录制版本 (${versions.join(',')}) 不一致`,
    );
  }
  const sources = [...new Set(recordedMetas.map((m) => m.snapshot?.engineVersionSource).filter(Boolean))].sort();
  if (!sameSortedSet(meta.engineVersionSources, ['probe']) || !sameSortedSet(sources, ['probe'])) {
    throw new Error(
      `语义评估版本来源 (${Array.isArray(meta.engineVersionSources) ? meta.engineVersionSources.join(',') : String(meta.engineVersionSources)}) 必须全为 probe`,
    );
  }
  const candidateModels = [...new Set(recordedMetas.map((m) => m.snapshot?.modelId).filter(Boolean))].sort();
  if (!sameSortedSet(meta.modelIds, candidateModels)) {
    throw new Error(
      `语义评估模型 (${Array.isArray(meta.modelIds) ? meta.modelIds.join(',') : String(meta.modelIds)}) 与候选录制模型 (${candidateModels.join(',')}) 不一致`,
    );
  }
  if (args.modelId !== undefined && !meta.modelIds.includes(args.modelId)) {
    throw new Error(`语义评估模型 (${meta.modelIds.join(',')}) 与指定的 --model-id (${args.modelId}) 不一致`);
  }
  const candidateConfigs = [
    ...new Set(recordedMetas.map((m) => (typeof m.snapshot?.configProfile === 'string' ? m.snapshot.configProfile : ''))),
  ].sort();
  if (!sameSortedSet(meta.configProfiles, candidateConfigs)) {
    throw new Error(
      `语义评估配置指纹 (${Array.isArray(meta.configProfiles) ? meta.configProfiles.join(',') : String(meta.configProfiles)}) 与候选录制配置 (${candidateConfigs.join(',')}) 不一致`,
    );
  }
  const sortedNames = scenarios.map((s) => s.scenario).sort();
  if (!sameSortedSet(meta.scenarios, sortedNames)) {
    throw new Error(
      `语义评估场景集 (${Array.isArray(meta.scenarios) ? meta.scenarios.join(',') : String(meta.scenarios)}) 与待晋级场景 (${sortedNames.join(',')}) 不一致`,
    );
  }
  const verifyRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-eval-bind-'));
  try {
    stageRecordings(outDir, engine, sortedNames, verifyRoot);
    const expectedWireSha = candidateInputSha256(engine, sortedNames, verifyRoot);
    if (typeof meta.wireSha256 !== 'string' || meta.wireSha256 !== expectedWireSha) {
      throw new Error(
        `语义评估 wireSha256 (${String(meta.wireSha256)}) 与本次候选录制输入哈希 (${expectedWireSha}) 不一致`,
      );
    }
  } finally {
    rmSync(verifyRoot, { recursive: true, force: true });
  }
}

/**
 * 晋级：dry-run 打印计划；`--write` 先在隔离 staging 根重算 expected.json，
 * 再调单写口事务化 `promote()`（含失败全回滚与同步更新 engineCertification.ts）。
 */
function buildPromotion({ args, outDir, snapshotsRoot, engine, scenarios, report, io }) {
  const recorded = scenarios.filter((item) => item.status === 'recorded');
  if (recorded.length !== scenarios.length) {
    throw new Error('--promote 需要全部场景录制成功（存在失败场景时拒绝晋级）');
  }
  const metas = recorded.map((item) => ({
    scenario: item.scenario,
    meta: readJson(join(item.output, 'snapshot.json')),
  }));
  for (const { scenario, meta } of metas) {
    if (meta === undefined) throw new Error(`${engine}/${scenario} 缺少 snapshot.json 元数据`);
    if (meta.source !== 'recorded') {
      throw new Error(`${engine}/${scenario} 的 source=${String(meta.source)}，只有 recorded 才能晋级`);
    }
    if (meta.engineVersionSource !== 'probe') {
      throw new Error(
        `${engine}/${scenario} 的 engineVersionSource=${String(meta.engineVersionSource)}，` +
          '只有 probe（现场探测）才能晋级；flag（--engine-version 指定）不得冒充证据。',
      );
    }
  }
  const versions = new Set(metas.map((item) => item.meta.engineVersion));
  if (versions.size !== 1) {
    throw new Error(`候选场景的 engineVersion 不一致：${[...versions].join(', ')}`);
  }
  const version = [...versions][0];
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error('候选场景缺少 engineVersion，无法晋级');
  }
  // 模型指纹一致性：若录制出多种模型且未一致约束，直接暴露给审阅并阻止静默混拼。
  const modelSet = new Set(metas.map((item) => item.meta.modelId).filter((v) => typeof v === 'string' && v.trim() !== ''));
  const names = recorded.map((item) => item.scenario).sort();
  const structural = [];
  const parseErrors = [];
  const missingBaselineScenarios = [];
  for (const item of recorded) {
    const liveWire = join(snapshotsRoot, engine, item.scenario, 'wire.jsonl');
    const candidateWire = join(item.output, 'wire.jsonl');
    if (!existsSync(liveWire)) {
      missingBaselineScenarios.push(item.scenario);
      continue;
    }
    if (!existsSync(candidateWire)) continue;
    let diffReport;
    try {
      diffReport = buildReport(liveWire, candidateWire, diffOptionsFor(engine));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      parseErrors.push(`${item.scenario}：wire diff 解析失败（${msg}）`);
      structural.push({
        scenario: item.scenario,
        structural: null,
        error: msg,
        frames: ['parse-error'],
      });
      continue;
    }
    if (Number(diffReport?.skipped ?? 0) > 0) {
      const msg = `含 ${diffReport.skipped} 行非法 JSON`;
      parseErrors.push(`${item.scenario}：wire diff 解析失败（${msg}）`);
      structural.push({
        scenario: item.scenario,
        structural: null,
        error: msg,
        frames: ['parse-error'],
      });
      continue;
    }
    const count = Number(diffReport?.summary?.structural ?? 0);
    if (count > 0) {
      structural.push({
        scenario: item.scenario,
        structural: count,
        frames: (diffReport.frames ?? []).slice(0, 5).map((frame) => frame.label),
        paths: [
          ...new Set(
            (diffReport.frames ?? [])
              .flatMap((frame) => (frame.changes ?? []).map((change) => change.path))
              .filter(Boolean),
          ),
        ].slice(0, 15),
      });
    }
  }
  missingBaselineScenarios.sort();
  const acceptReason = args.acceptStructuralChange;
  const nonErrorStructural = structural.filter((item) => item.error === undefined);
  if (acceptReason !== undefined && nonErrorStructural.length > 0) {
    validateAcceptReason('structural-change', acceptReason, {
      byScenario: nonErrorStructural,
    });
  }
  const acceptNewBaselineReason = args.acceptNewBaseline;
  if (acceptNewBaselineReason !== undefined && missingBaselineScenarios.length > 0) {
    validateAcceptReason('new-baseline', acceptNewBaselineReason, {
      byScenario: missingBaselineScenarios.map((scenario) => ({ scenario })),
    });
  }
  const diffBlocking =
    acceptReason === undefined
      ? nonErrorStructural.map(
            (item) =>
              `${item.scenario}：${item.structural} 处 wire 结构变化（${item.frames.join(' / ')}）`,
          )
      : [];
  const newBaselineBlocking =
    acceptNewBaselineReason === undefined
      ? missingBaselineScenarios.map(
          (scenario) =>
            `${scenario}：基线 wire.jsonl 缺失（新增场景无基线，需人工核验后附 --accept-new-baseline "<理由>"）`,
        )
      : [];
  // 解析失败（wire 损坏/非法 JSON）永不接受跳过，强制 fail-closed。
  const censusUnclassified = report.censusDiff?.unclassifiedFrames ?? [];
  const censusBlocking =
    censusUnclassified.length > 0
      ? [`存在未分类入站帧，必须先在 dialect 目录分类审阅才能晋级：${censusUnclassified.join(', ')}`]
      : [];
  // 解析失败（wire 损坏/非法 JSON）永不接受跳过，强制 fail-closed。
  const blocking = [...parseErrors, ...diffBlocking, ...newBaselineBlocking, ...censusBlocking];

  const viewRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-promote-'));
  try {
    stageRecordings(outDir, engine, names, viewRoot);
    const archived = recorded.map((item) => {
      const liveMeta = readJson(join(snapshotsRoot, engine, item.scenario, 'snapshot.json'));
      const oldVersion = liveMeta?.engineVersion ?? 'unknown';
      return {
        scenario: item.scenario,
        version: oldVersion,
        archivePath: join(snapshotsRoot, '_archive', engine, oldVersion, item.scenario),
      };
    });
    const manifestLine = `  ${engine}: ['${version}'],`;
    // 辅助探针与已接收合成夹具保留名单：live 里存在、但**不在本次候选**、既不是本次
    // live 台账声明的正式场景、且覆盖表状态为 `extra`（capability-probe 等能力面证据）
    // 或 `legacy`（gaps.legacyAccepted 登记的 kimi/question-background 等确定性合成回归
    // 夹具）。它们必须在晋级时留在 live：归档掉等于工具自己弄丢能力面证据或打断合成夹
    // 具测试/覆盖守恒（agy 1.5.13→1.5.14 实测：capability-probe 被归档后引擎少了 1 格证据）。
    //
    // `evidenceStatus` 必须过滤：superseded 条目是**历史证据记录**，它声明过的辅助探针
    // 早已不是「正式场景」，却会在下一次晋级时把同名场景从保留名单里排除，于是工具
    // 主动把能力面证据归档出 live、下轮体检棘轮报红。同一引擎做过一次同版本子集晋级
    // （如 pi 1.6.0 的两遍）就会踩到。
    // 合成夹具根（selftest）不参与判定，避免读真实仓库的 coverage。
    const preserveScenarios = (() => {
      if (snapshotsRoot !== SNAPSHOTS) return [];
      try {
        return preservedAuxiliaryScenarios({
          candidateNames: new Set(names),
          declaredInLiveLedger: liveLedgerScenarios(engine),
          liveScenarios: listEvidenceScenarios(snapshotsRoot, engine),
          auxiliary: new Set(
            (buildCoverage().rows ?? [])
              .filter(
                (row) =>
                  row.engine === engine && (row.status === 'extra' || row.status === 'legacy'),
              )
              .map((row) => row.scenario),
          ),
        });
      } catch {
        // 覆盖表/台账读不动时降级为「不保留」：保留是防证据自伤的护栏，不该反过来
        // 阻断晋级主流程（此时行为与旧版一致：旧版本非候选场景按原规则归档）。
        return [];
      }
    })();

    // 台账正式集：显式 > 现有 live 台账声明 ∩ 候选 > 全部候选（详见 deriveFormalScenarios）。
    const formalScenarios = deriveFormalScenarios({
      candidateNames: new Set(names),
      liveLedgerScenarios: args.formalScenarios === undefined ? liveLedgerScenarios(engine) : undefined,
      explicit: args.formalScenarios,
      extraScenarios: [...EXTRA_COVERAGE_SCENARIOS],
    });
    if (formalScenarios.length === 0) {
      throw new Error(
        '正式场景集为空：候选全是 coverage:extra 真机探针；如确要认证，必须用 --formal-scenarios 显式点名正式集',
      );
    }

    if (args.write !== true) {
      const missing = ['expected.json'].filter((file) =>
        names.some((scenario) => !existsSync(join(viewRoot, engine, scenario, file))),
      );
      const sha = missing.length === 0 ? (io.evidenceSha256 ?? evidenceSha256)(engine, names, viewRoot) : undefined;
      return {
        dryRun: true,
        written: false,
        engine,
        version,
        models: [...modelSet],
        scenarios: names,
        evidenceSha256: sha ?? null,
        missingFiles: missing,
        archived,
        preservedScenarios: preserveScenarios,
        formalScenarios,
        manifestLine,
        structural,
        missingBaselineScenarios,
        acceptedStructuralChange: acceptReason ?? null,
        acceptedNewBaseline: acceptNewBaselineReason ?? null,
        parseErrors,
        censusDiff: report.censusDiff ?? null,
        nativeCapabilityGaps: report.nativeCapabilityGaps ?? null,
        ...(report.evaluation?.expectedDiff === undefined
          ? {}
          : { expectedDiff: report.evaluation.expectedDiff }),
        blocking,
        evaluationVerdict: report.evaluation?.verdict ?? null,
        nextSteps: [
          ...(parseErrors.length > 0
            ? [`存在 ${parseErrors.length} 个 wire 解析错误（fail-closed，不可用 --accept-structural-change 跳过）`]
            : []),
          ...(report.evaluation?.expectedDiff?.overallVerdict === 'SEMANTIC_CHANGED'
            ? ['staging expected.json 存在语义变更（SEMANTIC_CHANGED）：--strict-auto 禁止自动晋级，请转交高阶（Class-B/C）逐条审阅后再决定。']
            : []),
          ...(report.unsupportedCapabilityRecheck?.level === 'required' && !(args.acceptCapabilityAudit ?? '').trim()
            ? [
                'S1b 未支持/降级能力复查为 required：先运行能力对账确认 S1b-Delta 与 S1b-Reality 后，附 --accept-capability-audit "<点名具体能力项与结论>" 并加 --write 执行。',
              ]
            : []),
          ...(newBaselineBlocking.length > 0
            ? [
                `存在 ${newBaselineBlocking.length} 个新增无基线场景（${missingBaselineScenarios.join(', ')}）：核验候选 wire 与 replay 输出后，` +
                  '带 --accept-new-baseline "<点名场景及验证依据>" 与 --accept-review "<审阅依据>" 并加 --write 重新执行。',
              ]
            : []),
          ...(diffBlocking.length > 0
            ? [
                `候选相对基线有 ${diffBlocking.length} 个场景的结构变化：逐条看 wire diff，确认是上游有意变更后，` +
                  '带 --accept-structural-change "<看了什么、为什么可接受>" 并加 --write 重新执行（将自动在隔离 staging 根重算 expected.json 并事务晋级）。',
              ]
            : newBaselineBlocking.length > 0
              ? []
              : ['加 --write 即可在隔离 staging 根重算 expected.json 并原子晋级（无需手改 test/snapshots）。']),
        ],
      };
    }

    if (parseErrors.length > 0) {
      throw new Error(`--promote --write 拒绝（fail-closed）：wire 解析失败 ——\n  ${parseErrors.join('\n  ')}`);
    }
    if (censusBlocking.length > 0) {
      throw new Error(
        `--promote --write 拒绝（未分类帧未审完不得晋级）：${censusUnclassified.join(', ')}`,
      );
    }
    if (report.nativeCapabilityGaps && report.nativeCapabilityGapsRatchetErrors?.length > 0) {
      throw new Error(
        `--promote --write 拒绝（native 能力面场景缺口回升）：${report.nativeCapabilityGapsRatchetErrors.join('; ')}`,
      );
    }
    if (blocking.length > 0) {
      throw new Error(
        `--promote --write 拒绝：存在未审阅的晋级阻断（${diffBlocking.length > 0 ? '结构变化' : '新增无基线场景'}）——\n  ${blocking.join('\n  ')}\n` +
          '先跑 node scripts/engine-wire-diff.mjs --old <基线> --new <候选> 逐条确认（或核验新增场景 wire/expected）；' +
          '确实可接受时加 --accept-structural-change / --accept-new-baseline "<理由>"（理由会写进台账 anomalies）。',
      );
    }
    if (report.unsupportedCapabilityRecheck?.level === 'required') {
      const capReason = (args.acceptCapabilityAudit ?? '').trim();
      if (!capReason) {
        throw new Error(
          '--promote --write 拒绝（S1b 未支持/降级能力复查为 required）：' +
            '请先运行 capability-audit / engine-capability-evidence 对账，并附 --accept-capability-audit "<点名能力面/子键与结论>"',
        );
      }
      validateAcceptReason('capability-audit', capReason, buildCapabilityAuditReasonContext(report));
    }

    // expected.json 的重算、三元 sha 校验与落盘全部交给唯一写口 promote()：它会在自己的
    // 隔离 staging 根强制重算一遍。外层再预重算并预传 sha 会引入两次 expected 的非确定性
    // （codex 0.171.0 实测两跑字节不同，必然报「verdict.evidenceSha256 与候选证据不一致」）
    // 并重复消耗候选；因此这里不预重算、不预传 verdict.evidenceSha256，让 promote 现场
    // 算出的 sha 成为唯一口径。promote 成功返回即证明 staging 重算与校验已完成。
    const stagedExpected = true;
    const anomalies = [];
    if (acceptReason !== undefined) {
      anomalies.push(
        structural.length > 0
          ? `accepted-structural-change: ${acceptReason} (${structural.map((item) => `${item.scenario}:${item.structural}`).join(', ')})`
          : `accepted-structural-change: ${acceptReason}`,
      );
    }
    if (acceptNewBaselineReason !== undefined) {
      anomalies.push(
        missingBaselineScenarios.length > 0
          ? `accepted-new-baseline: ${acceptNewBaselineReason} (${missingBaselineScenarios.join(', ')})`
          : `accepted-new-baseline: ${acceptNewBaselineReason}`,
      );
    }
    const reviewReason = args.acceptReview;
    const capabilityAuditEntry =
      args.acceptCapabilityAudit !== undefined
        ? {
            auditedAt: new Date().toISOString(),
            reason: args.acceptCapabilityAudit,
            triggerLevel: report.unsupportedCapabilityRecheck?.level ?? 'manual',
            counts: report.unsupportedCapabilityRecheck?.audit?.counts ?? report.capabilityEvidence?.counts ?? {},
          }
        : undefined;
    const promote = io.promote ?? promoteEvidence;
    const result = promote({
      candidateRoot: viewRoot,
      liveRoot: snapshotsRoot,
      engine,
      verdict: {
        blocking,
        engineVersionSource: 'probe',
        evaluation: report.evaluation,
        ...(args.strictAuto === true
          ? { rejectSemanticExpectedChange: true, requireExpectedBaseline: true }
          : {}),
        ...(reviewReason === undefined ? {} : { reviewReason }),
        ...(capabilityAuditEntry === undefined ? {} : { capabilityAudit: capabilityAuditEntry }),
        ...(anomalies.length === 0 ? {} : { anomalies }),
      },
      probation: args.graduate !== true,
      preserveScenarios,
      ledgerScenarios: formalScenarios,
      timeoutSec: args.timeoutSec,
      ...(io.stageExpected === undefined ? {} : { stageExpected: io.stageExpected }),
      ...(io.evalSpawnSync === undefined ? {} : { evalSpawnSync: io.evalSpawnSync }),
      ...(io.testFiles === undefined ? {} : { testFiles: io.testFiles }),
      ...(io.vitestEntry === undefined ? {} : { vitestEntry: io.vitestEntry }),
      ...(io.verifyArchive === undefined ? {} : { verifyArchive: io.verifyArchive }),
      ...(io.verifyRollback === undefined ? {} : { verifyRollback: io.verifyRollback }),
      ...(io.ledgerPath === undefined ? {} : { ledgerPath: io.ledgerPath }),
      ...(io.certificationPath === undefined ? {} : { certificationPath: io.certificationPath }),
      ...(io.capBaselinePath === undefined ? {} : { capBaselinePath: io.capBaselinePath }),
    });
    return {
      dryRun: false,
      written: true,
      stagedExpected,
      certificationUpdated: result?.certificationUpdated === true,
      engine,
      version,
      models: [...modelSet],
      scenarios: names,
      evidenceSha256: result?.entry?.evidenceSha256 ?? null,
      archived: result?.archived ?? archived,
      preservedScenarios: result?.preserved ?? [],
      formalScenarios: result?.ledgerScenarios ?? formalScenarios,
      writtenScenarios: result?.writtenScenarios ?? names,
      rollbackCompatible: result?.rollbackCompatible ?? result?.entry?.rollbackCompatible ?? 'unknown',
      rollbackCheck: result?.rollbackCheck ?? null,
      ...(result?.expectedDiff === undefined ? {} : { expectedDiff: result.expectedDiff }),
      manifestLine: result?.manifestLine ?? manifestLine,
      ledgerEntries: result?.ledger?.entries?.length,
      structural,
      missingBaselineScenarios,
      acceptedStructuralChange: acceptReason ?? null,
      acceptedNewBaseline: acceptNewBaselineReason ?? null,
      acceptedCapabilityAudit: args.acceptCapabilityAudit ?? null,
      evaluationVerdict: report.evaluation?.verdict ?? null,
      nextSteps: result?.nextSteps ?? [],
    };
  } finally {
    rmSync(viewRoot, { recursive: true, force: true });
  }
}

function loadVarianceCache(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveVarianceCache(cachePath, cache) {
  if (!cachePath) return;
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
}

function varianceCacheKey({ engine, scenario, version, modelId, configSha }) {
  return [engine, scenario, version ?? '', modelId ?? '', configSha ?? ''].join('|');
}

/** `--strict-auto`（低阶/高性价比模型 Class-A 严控模式）事前检查：有任何越界/不确定信号即返回阻断清单。 */
export function evaluateStrictAuto({ report, scenarios = report?.scenarios ?? [] }) {
  const issues = [];
  if (!report.ok) {
    issues.push('存在录制失败场景');
  }
  if (scenarios.some((item) => item.engineVersionSource !== 'probe')) {
    issues.push('存在非 probe 来源的版本号（--engine-version 不允许自动晋级）');
  }
  if (report.diffBlocking) {
    issues.push('存在 wire 结构变更或解析阻断（diffBlocking）');
  }
  const structDiffScenarios = scenarios
    .filter((item) => (item.diff?.summary?.structural ?? 0) > 0)
    .map((item) => item.scenario);
  if (structDiffScenarios.length > 0) {
    issues.push(`存在未归零的 wire 结构变化（${structDiffScenarios.join(', ')}），--strict-auto 必须停手转交高阶（Class-B/C）审阅`);
  }
  const movedScenarios = scenarios
    .filter((item) => (item.diff?.summary?.moved ?? 0) > 0)
    .map((item) => item.scenario);
  if (movedScenarios.length > 0) {
    issues.push(`存在疑似字段搬家（moved > 0：${movedScenarios.join(', ')}），--strict-auto 必须停手转交高阶（Class-B/C）审阅`);
  }
  if (report.inconclusive === true) {
    issues.push('存在不可归因方差（INCONCLUSIVE），禁止自动晋级');
  }
  const unverified = scenarios.filter((item) => item.varianceUnverified === true).map((item) => item.scenario);
  if (unverified.length > 0) {
    issues.push(`存在未通过方差验证的场景（${unverified.join(', ')}），禁止跳过复录直接晋级`);
  }
  const mismatched = scenarios.filter((item) => item.modelMismatch !== undefined).map((item) => item.scenario);
  if (mismatched.length > 0) {
    issues.push(`存在模型指纹不一致（modelMismatch：${mismatched.join(', ')}），禁止在 --strict-auto 降级放行`);
  }
  const unclass = report.censusDiff?.unclassifiedFrames ?? [];
  if (unclass.length > 0) {
    issues.push(`存在未分类入站帧（${unclass.join(', ')}），需转交高阶（Class-B）补齐 dialect 分类`);
  }
  if ((report.nativeCapabilityGapsRatchetErrors?.length ?? 0) > 0) {
    issues.push(`存在 native 能力面场景缺口回升（${report.nativeCapabilityGapsRatchetErrors.join('; ')}）`);
  }
  const capEv = report.capabilityEvidence;
  if (
    capEv &&
    (capEv.hardBlocking === true ||
      (capEv.contradictions?.length ?? 0) > 0 ||
      (capEv.regressions?.length ?? 0) > 0 ||
      (capEv.sideChannelErrors?.length ?? 0) > 0 ||
      (capEv.baselineErrors?.length ?? 0) > 0)
  ) {
    issues.push(
      `存在能力证据硬错误（contradiction=${capEv.contradictions?.length ?? 0}, regression=${capEv.regressions?.length ?? 0}, sideChannelErrors=${capEv.sideChannelErrors?.length ?? 0}, baselineErrors=${capEv.baselineErrors?.length ?? 0}），禁止自动晋级`,
    );
  }
  if (report.evaluation && report.evaluation.verdict !== 'PASS') {
    issues.push(
      `语义评估结论为 ${String(report.evaluation.verdict)}（非 PASS），--strict-auto 必须停手并转交高阶（Class-C）人工审阅`,
    );
  }
  const skippedEvalScenarios = (report.evaluation?.scenarios ?? [])
    .filter((row) => row?.structural?.skipped === true)
    .map((row) => row.scenario);
  if (skippedEvalScenarios.length > 0) {
    issues.push(`存在缺少 live 基线的新增场景（${skippedEvalScenarios.join(', ')}），--strict-auto 禁止无基线自动晋级`);
  }
  if (report.unsupportedCapabilityRecheck?.level === 'required') {
    issues.push(
      `未支持/降级能力复查级别为 required（${(report.unsupportedCapabilityRecheck.reasons ?? []).join('；')}），--strict-auto 必须停手转交高阶（Class-B/C）做 S1b-Delta + S1b-Reality 复查`,
    );
  }
  const expectedDiff = report.promotion?.expectedDiff ?? report.evaluation?.expectedDiff;
  if (expectedDiff !== undefined && expectedDiff?.skipped !== true) {
    if (expectedDiff.overallVerdict === 'SEMANTIC_CHANGED') {
      const detail = (expectedDiff.scenarios ?? [])
        .filter((item) => item.verdict === 'SEMANTIC_CHANGED')
        .map((item) => `${item.scenario}(${item.semanticChanges?.[0] ?? 'semantic'})`)
        .join('；');
      issues.push(`staging expected.json 存在语义变更（SEMANTIC_CHANGED：${detail}），必须转交高阶（Class-C）终审`);
    } else if (expectedDiff.overallVerdict === 'NO_BASELINE') {
      const missing = (expectedDiff.scenarios ?? [])
        .filter((item) => item.verdict === 'NO_BASELINE')
        .map((item) => item.scenario)
        .join(', ');
      issues.push(`staging expected.json 缺少 live 基线（NO_BASELINE：${missing}），--strict-auto 禁止无基线自动晋级`);
    }
  }
  return { ok: issues.length === 0, issues };
}

export function runDoctor(args, io = {}) {
  // `--json` 时进度必须走 stderr：stdout 只能有 JSON，否则消费方 `JSON.parse(stdout)`
  // 会被进度行污染（`--json > out.json` 的常见用法会直接炸）。
  const log = io.log ?? ((line) => (args.json ? console.error(line) : console.log(line)));
  const spawn = io.spawnSync ?? spawnSync;
  const engine = args.engine;
  const snapshotsRoot = io.snapshotsRoot ?? SNAPSHOTS;
  const repeat = args.repeat ?? 1;
  const repeatExplicit = args.repeatExplicit === true;
  const fromDir = args.from === undefined ? undefined : resolve(args.from);
  if (fromDir !== undefined && (!existsSync(fromDir) || !statSync(fromDir).isDirectory())) {
    throw new Error(`--from 必须是存在的已录制目录：${args.from}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(args.out ?? join(ROOT, '.dev', 'engine-doctor', `${engine}-${stamp}`));
  mkdirSync(outDir, { recursive: true });

  // 按需方差缓存：真实引擎用 .dev/engine-doctor/variance-cache.json；合成根/单测隔离在 outDir 内避免污染工作区。
  const varianceCachePath =
    io.varianceCachePath ??
    (io.snapshotsRoot !== undefined ? join(outDir, '_variance-cache.json') : join(ROOT, '.dev', 'engine-doctor', 'variance-cache.json'));
  const varianceCache = loadVarianceCache(varianceCachePath);
  const codeRevision = io.codeRevision ?? computeCodeRevision(engine);
  const configSha = codeRevision?.filesSha256 ?? '';

  const env = buildCandidateEnv(args.candidate);

  const pushRecordedRun = (runs, run, output, recorded) => {
    runs.push({
      run,
      output,
      status: recorded.status,
      engineVersion: recorded.meta?.engineVersion,
      engineVersionSource: recorded.meta?.engineVersionSource,
      protocolGen: recorded.meta?.protocolGen,
      modelId: recorded.meta?.modelId,
      ...(recorded.meta?.modelSwitchProbe ? { modelSwitchProbe: recorded.meta.modelSwitchProbe } : {}),
      ...(recorded.diff === undefined ? {} : { diff: recorded.diff }),
      ...(recorded.sameVersion === true ? { sameVersion: true } : {}),
      ...(recorded.timedOut === true ? { timedOut: true } : {}),
      ...(recorded.modelMismatch === undefined ? {} : { modelMismatch: recorded.modelMismatch }),
      // 探针模型（及其来源）要一路带到报告：`recordOnce` 里算出来的字段不会自动进 runs。
      ...(recorded.probeModelId === undefined ? {} : { probeModelId: recorded.probeModelId }),
      ...(recorded.probeModelSource === undefined ? {} : { probeModelSource: recorded.probeModelSource }),
      ...(recorded.stderr === undefined ? {} : { stderr: recorded.stderr, stdout: recorded.stdout }),
    });
    log(
      `[doctor] ${engine}/${recorded.scenario ?? ''}${run === 1 ? '' : `（第 ${run} 次）`}: ${recorded.status}${
        recorded.timedOut === true ? '（超时）' : ''
      }${
        recorded.diff?.frames !== undefined
          ? `（结构差异 ${recorded.diff.frames.length} 个 label）`
          : ''
      }`,
    );
  };

  let varianceCacheDirty = false;
  const scenarios = [];
  for (const scenario of args.scenarios) {
    const baseline = join(snapshotsRoot, engine, scenario);
    const runs = [];
    const out1 = join(outDir, scenario);
    let first;
    if (fromDir !== undefined) {
      log(`[doctor] ${engine}/${scenario}: 复用 --from 已录制证据（零额外 CLI 录制）`);
      first = loadRecordedRun({ fromDir, engine, scenario, output: out1, baseline, args, repeatRun: 1 });
    } else {
      log(`[doctor] ${engine}/${scenario}: 录制中…（真实引擎调用，会产生 token 用量）`);
      first = recordOnce({ spawn, engine, scenario, output: out1, baseline, args, env });
    }
    pushRecordedRun(runs, 1, out1, { ...first, scenario });

    // 按需方差：
    //   1) explicit --repeat >= 2: 录满指定次数；
    //   2) repeat == 1 且首次 CLEAN 且同模型指纹: 直接放行（不额外烧 token）；
    //   3) repeat == 1 且存在 diff/解析错误/modelMismatch:
    //      若 varianceCache 命中相同 (engine, scenario, version, modelId, configSha) → 放行；
    //      否则若未显式强制 --repeat 1（且非 --from 离线复验）→ 自动触发第 2 次复录并写缓存（variance=0 时）。
    const hasDiffOrAnomaly =
      first.status === 'recorded' &&
      (first.diff?.error !== undefined ||
        (first.diff?.frames?.length ?? 0) > 0 ||
        (first.diff?.summary?.structural ?? 0) > 0 ||
        first.modelMismatch !== undefined);
    const cacheKey = varianceCacheKey({
      engine,
      scenario,
      version: first.meta?.engineVersion,
      modelId: first.probeModelId ?? first.meta?.modelId,
      configSha,
    });
    const cacheHit = varianceCache[cacheKey] !== undefined && varianceCache[cacheKey]?.structural === 0;
    let autoRepeated = false;
    let varianceUnverified = false;

    if (first.status === 'recorded') {
      if (fromDir !== undefined) {
        const limit = repeat >= 2 ? repeat : MAX_REPEAT;
        for (let run = 2; run <= limit; run += 1) {
          if (resolveFromScenarioDir(fromDir, engine, scenario, run) === undefined) break;
          const output = join(outDir, `repeat-${run}`, scenario);
          const rec = loadRecordedRun({ fromDir, engine, scenario, output, baseline, args, repeatRun: run });
          pushRecordedRun(runs, run, output, { ...rec, scenario });
          if (rec.status !== 'recorded') break;
        }
        if ((repeat >= 2 && runs.length < repeat) || (hasDiffOrAnomaly && !cacheHit && runs.length < 2)) {
          varianceUnverified = true;
        }
      } else if (repeat >= 2) {
        for (let run = 2; run <= repeat; run += 1) {
          const output = join(outDir, `repeat-${run}`, scenario);
          log(`[doctor] ${engine}/${scenario}（第 ${run}/${repeat} 次）: 录制中…`);
          const rec = recordOnce({ spawn, engine, scenario, output, baseline, args, env });
          pushRecordedRun(runs, run, output, { ...rec, scenario });
          if (rec.status !== 'recorded') break;
        }
      } else if (hasDiffOrAnomaly && !cacheHit) {
        if (repeatExplicit) {
          varianceUnverified = true;
        } else {
          autoRepeated = true;
          const output2 = join(outDir, 'repeat-2', scenario);
          log(`[doctor] ${engine}/${scenario}: 发现结构差异/异常且无方差缓存，按需自动复录第 2 次…`);
          const rec2 = recordOnce({ spawn, engine, scenario, output: output2, baseline, args, env });
          pushRecordedRun(runs, 2, output2, { ...rec2, scenario });
        }
      }
    }

    const primary = runs[0];
    const variance = computeVariance(runs, args.engine);
    if (
      variance !== undefined &&
      variance.error === undefined &&
      (variance.summary?.structural ?? 0) === 0
    ) {
      varianceCache[cacheKey] = {
        structural: 0,
        verifiedAt: new Date().toISOString(),
        version: first.meta?.engineVersion ?? null,
        modelId: first.probeModelId ?? first.meta?.modelId ?? null,
      };
      varianceCacheDirty = true;
    }
    const baselineStructural = primary?.diff?.summary?.structural ?? 0;
    const inconclusive =
      variance === undefined
        ? false
        : variance.error !== undefined
          ? true
          : isInconclusive(variance.summary?.structural ?? 0, baselineStructural);
    scenarios.push({
      scenario,
      status: primary.status,
      output: primary.output,
      baseline: existsSync(join(baseline, 'snapshot.json')) ? baseline : undefined,
      engineVersion: primary.engineVersion,
      engineVersionSource: primary.engineVersionSource,
      protocolGen: primary.protocolGen,
      diff: primary.diff,
      repeats: runs,
      ...(autoRepeated ? { autoRepeated: true } : {}),
      ...(cacheHit ? { varianceCacheHit: true } : {}),
      ...(varianceUnverified ? { varianceUnverified: true } : {}),
      ...(primary.sameVersion === true ? { sameVersion: true } : {}),
      ...(primary.timedOut === true ? { timedOut: true } : {}),
      ...(primary.modelMismatch === undefined ? {} : { modelMismatch: primary.modelMismatch }),
      ...(primary.probeModelId === undefined ? {} : { probeModelId: primary.probeModelId }),
      ...(primary.probeModelSource === undefined ? {} : { probeModelSource: primary.probeModelSource }),
      ...(primary.modelSwitchProbe === undefined ? {} : { modelSwitchProbe: primary.modelSwitchProbe }),
      ...(variance === undefined ? {} : { variance }),
      inconclusive,
      ...(primary.stderr === undefined
        ? {}
        : { stderr: primary.stderr, stdout: primary.stdout }),
    });
  }
  if (varianceCacheDirty) {
    saveVarianceCache(varianceCachePath, varianceCache);
  }

  // 引擎侧已知异常（登记在认证台账 anomalies 里）：不改本端代码，只在此点名，供下次升级复查。
  const probedVersions = [...new Set(scenarios.map((item) => item.engineVersion).filter(Boolean))];
  const ledger = (() => {
    try {
      return JSON.parse(readFileSync(join(ROOT, 'scripts', 'engine-certification-ledger.json'), 'utf8'));
    } catch {
      return undefined;
    }
  })();
  const knownAnomalies = probedVersions.flatMap((version) =>
    knownAnomaliesFor(ledger, engine, version).map((note) => ({ version, note })),
  );

  const report = {
    engine,
    candidate: args.candidate === undefined ? undefined : resolve(args.candidate),
    ...(fromDir === undefined ? {} : { from: fromDir }),
    ...(args.strictAuto === true ? { strictAutoMode: true } : {}),
    // 场景清单从哪来：显式传入 / T1 常备清单 / T2 已录夹具推断（读报告即可复核体检范围）。
    scenarioSource: args.scenarioSource ?? 'explicit',
    ...(Array.isArray(args.skippedSlow) && args.skippedSlow.length > 0
      ? { skippedSlow: args.skippedSlow }
      : {}),
    ...(args.modelId === undefined ? {} : { modelId: args.modelId }),
    generatedAt: new Date().toISOString(),
    outDir,
    repeat,
    ok: scenarios.every((item) => item.status === 'recorded'),
    diffChanged: scenarios.some((item) => (item.diff?.frames?.length ?? 0) > 0),
    // 只有 BLOCKING / INCONCLUSIVE 才阻断；REVIEW（仅值/疑似搬家）留人工审阅。
    // 模型不同的场景只做告知（REVIEW），不因结构差异阻断 —— 那是模型行为差异。
    // 目录类「纯新增」不计阻断（见 catalogAdditionsOnly：删字段/改类型仍阻断）。
    // 降级**不静默**：`catalogDrift` 记下来，报告里如实点名「目录新增 N 处，未阻断」。
    diffBlocking: scenarios.some(
      (item) =>
        item.diff?.error !== undefined ||
        (item.modelMismatch === undefined &&
          item.sameVersion !== true &&
          (item.diff?.verdict === 'BLOCKING' || item.diff?.verdict === 'INCONCLUSIVE') &&
          !catalogAdditionsOnly(item.diff)),
    ),
    // 方差 >= 本次与基线的差异 → 该场景不可归因（n>1 才有方差）。
    inconclusive: scenarios.some((item) => item.inconclusive === true),
    ...(knownAnomalies.length === 0 ? {} : { knownAnomalies }),
    // 非 wire 证据面：体检跳过它们，但必须**点名**理由与证据路径，绝不静默。
    ...(() => {
      const skipped = wireImpossibleFor(engine).filter((item) => (args.scenarios ?? []).includes(item.scenario) || (SCENARIO_EXTRAS[engine] ?? []).includes(item.scenario));
      return skipped.length === 0 ? {} : { wireImpossible: skipped };
    })(),
    // 被降级的「目录纯新增」场景：报告里要点名，绝不静默当成 CLEAN。
    catalogDrift: scenarios
      .filter((item) => catalogAdditionsOnly(item.diff))
      .map((item) => ({
        scenario: item.scenario,
        added: (item.diff?.frames ?? []).reduce((n, f) => n + (f.changes?.length ?? 0), 0),
      })),
    scenarios,
  };
  // 机读结论：FAILED / BLOCKING / INCONCLUSIVE / REVIEW / CLEAN。
  // INCONCLUSIVE 单独成级（不并进 BLOCKING）：它表示「证据不足以归因」，不是「确认破坏」。
  // 失败场景的「下一步」：机读也带上（消费方不必再猜 stderr 的含义）。
  for (const item of scenarios) {
    if (item.status === 'recorded') continue;
    const hint = failureHint(item.stderr ?? '');
    if (hint !== undefined) item.failureHint = hint;
  }
  report.verdict = !report.ok
    ? 'FAILED'
    : report.diffBlocking
      ? 'BLOCKING'
      : report.inconclusive
        ? 'INCONCLUSIVE'
        : scenarios.some(
              (item) =>
                item.diff?.verdict === 'REVIEW' ||
                // 同版本重录 / 模型不同：结构差异不阻断，但结论必须是 REVIEW（避免读成 CLEAN）。
                ((item.sameVersion === true || item.modelMismatch !== undefined) &&
                  (item.diff?.summary?.structural ?? 0) > 0),
            )
          ? 'REVIEW'
          : 'CLEAN';
  // `--promote` 先做廉价前提检查（成功/方差/probe来源），避免把不合资格的录制送进昂贵的 vitest eval。
  if (args.promote === true) {
    if (!report.ok) {
      throw new Error('存在录制失败场景，拒绝晋级');
    }
    const nonProbe = scenarios.find((item) => item.engineVersionSource !== 'probe');
    if (nonProbe !== undefined) {
      throw new Error(
        `${engine}/${nonProbe.scenario} 的 engineVersionSource=${String(nonProbe.engineVersionSource)}，` +
          '只有 probe（现场探测）才能晋级；flag（--engine-version 指定）不得冒充证据。',
      );
    }
    const diffParseErr = scenarios.find((item) => item.diff?.error !== undefined);
    if (diffParseErr !== undefined) {
      throw new Error(
        `wire diff 解析失败（fail-closed，不可绕过）：${diffParseErr.scenario} — ${diffParseErr.diff.error}`,
      );
    }
    if (report.inconclusive) {
      throw new Error('存在不可归因方差（INCONCLUSIVE），拒绝晋级：请先加大 --repeat 看清抖动或消除差异');
    }
    const unverified = scenarios.filter((item) => item.varianceUnverified === true).map((item) => item.scenario);
    if (unverified.length > 0) {
      throw new Error(
        `场景 ${unverified.join(', ')} 存在差异/异常但强制 --repeat 1 跳过了方差校验，拒绝晋级（去掉 --repeat 1 或加大 --repeat）`,
      );
    }
  }
  const baseFrames = [];
  const candFrames = [];
  const incidentFrames = [];
  const engineSnapDir = join(snapshotsRoot, engine);
  if (existsSync(engineSnapDir)) {
    for (const sc of readdirSync(engineSnapDir, { withFileTypes: true })) {
      if (!sc.isDirectory() || sc.name.startsWith('_')) continue;
      const wf = join(engineSnapDir, sc.name, 'wire.jsonl');
      if (existsSync(wf)) {
        try {
          baseFrames.push(...readWireFrames(wf).frames);
        } catch {
          /* parse error already caught per-scenario */
        }
      }
    }
    const incDir = join(engineSnapDir, '_incidents');
    if (existsSync(incDir)) {
      for (const inc of readdirSync(incDir, { withFileTypes: true })) {
        if (!inc.isDirectory()) continue;
        const wf = join(incDir, inc.name, 'wire.jsonl');
        if (existsSync(wf)) {
          try {
            incidentFrames.push(...readWireFrames(wf).frames);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
  for (const item of scenarios) {
    if (item.status !== 'recorded') continue;
    const cw = join(item.output, 'wire.jsonl');
    if (existsSync(cw)) {
      try {
        candFrames.push(...readWireFrames(cw).frames);
      } catch {
        /* parse error handled in scenario diff */
      }
    }
  }
  report.censusDiff = buildWireCensusDiff({
    engine,
    baselineFrames: baseFrames,
    candidateFrames: candFrames,
    incidentFrames,
    ...(io.censusKnownTypes ? { knownTypes: io.censusKnownTypes } : {}),
  });
  report.sideChannelDiff = io.sideChannelDiff ?? buildSideChannelDiff({ scenarios });
  let capabilityEvidenceDiff;
  if (io.capabilityEvidence !== undefined) {
    report.capabilityEvidence = io.capabilityEvidence;
    capabilityEvidenceDiff = io.capabilityEvidenceDiff ?? {
      addedObservedUnsupported: io.capabilityEvidence.addedObservedUnsupported ?? [],
      sourceDropped: io.capabilityEvidence.sourceDropped ?? [],
      sideChannelErrors: io.capabilityEvidence.sideChannelErrors ?? [],
      contradictions: io.capabilityEvidence.contradictions ?? [],
    };
  } else {
    const subagentScens = scenarios.filter(
      (item) => (item.scenario === 'subagent' || item.scenario === 'subagent-stats') && item.status === 'recorded' && item.output,
    );
    if (subagentScens.length > 0 && hasSubagentStatsDeclaration(engine)) {
      const capTmp = mkdtempSync(join(tmpdir(), 'cs-doctor-capev-'));
      try {
        for (const scenItem of subagentScens) {
          const dst = join(capTmp, engine, scenItem.scenario);
          mkdirSync(dst, { recursive: true });
          for (const f of ['wire.jsonl', 'snapshot.json', 'expected.json']) {
            const srcFile = join(scenItem.output, f);
            if (existsSync(srcFile)) cpSync(srcFile, join(dst, f));
          }
        }
        const capAudit = auditCandidateWithEffectiveBaseline({
          candidateRoot: capTmp,
          baselineRoot: snapshotsRoot,
          engine,
          candidateScenarios: subagentScens.map((s) => s.scenario),
          candidateMode: true,
          ...(io.capBaselinePath !== undefined ? { baselinePath: io.capBaselinePath } : {}),
        });
        if (!capAudit.skipped) {
          report.capabilityEvidence = capAudit;
          capabilityEvidenceDiff = {
            addedObservedUnsupported: capAudit.addedObservedUnsupported,
            sourceDropped: capAudit.sourceDropped,
            sideChannelErrors: capAudit.sideChannelErrors,
            contradictions: capAudit.contradictions,
          };
        }
      } finally {
        rmSync(capTmp, { recursive: true, force: true });
      }
    } else if (io.capabilityEvidenceDiff !== undefined) {
      capabilityEvidenceDiff = io.capabilityEvidenceDiff;
    }
  }
  if (capabilityEvidenceDiff !== undefined) {
    report.capabilityEvidenceDiff = capabilityEvidenceDiff;
  }
  if (report.capabilityEvidence?.hardBlocking === true && report.verdict !== 'FAILED') {
    report.verdict = 'BLOCKING';
  }
  const negotiationNote = summarizeAskNegotiationFallback(engine, candFrames);
  if (negotiationNote !== null) {
    report.negotiationNotes = [negotiationNote];
  }
  const baselineVersionFromSnapshots = (() => {
    for (const item of scenarios) {
      if (!item.baseline) continue;
      const meta = readJson(join(item.baseline, 'snapshot.json'));
      if (typeof meta?.engineVersion === 'string' && meta.engineVersion.trim() !== '') {
        return meta.engineVersion.trim();
      }
    }
    if (snapshotsRoot === SNAPSHOTS || io.ledgerPath !== undefined) {
      const activeLedger = io.ledgerPath ? readJson(io.ledgerPath) : ledger;
      const liveEntry = (activeLedger?.entries ?? []).find(
        (entry) => entry?.engine === engine && (entry.evidenceStatus ?? 'live') === 'live',
      );
      if (typeof liveEntry?.version === 'string' && liveEntry.version.trim() !== '') {
        return liveEntry.version.trim();
      }
    }
    return undefined;
  })();
  const candidateVersionForAudit =
    probedVersions.find((v) => v !== baselineVersionFromSnapshots) ?? probedVersions[0];
  // 仅跳过未在 SUBAGENT_STATS_CAPABILITIES 声明的合成测试引擎；真实已声明引擎抛错直接向上传播不吞异常。
  if (hasSubagentStatsDeclaration(engine) || io.unsupportedCapabilityAudit !== undefined) {
    if (Array.isArray(io.protocolDiffAdded) && io.protocolDiffAdded.length > 0) {
      report.protocolDiffAdded = io.protocolDiffAdded;
    }
    if (Array.isArray(io.experimentalDiff) && io.experimentalDiff.length > 0) {
      report.experimentalDiff = io.experimentalDiff;
    }
    let resolvedFeatureFlagDiff = io.featureFlagDiff;
    if (resolvedFeatureFlagDiff === undefined && args.probeFeatures === true) {
      const preAudit =
        io.unsupportedCapabilityAudit ??
        buildUnsupportedCapabilityAudit(engine, io.unsupportedCapabilityAuditOptions ?? {});
      const liveProbe = probeWatchedFeatureFlags(preAudit, {
        spawnSyncImpl: io.featureProbeSpawnSync ?? spawnSync,
        env,
      });
      if (liveProbe.probed || liveProbe.errors.length > 0) {
        report.featureFlagProbe = liveProbe;
        if (liveProbe.drifts.length > 0 || liveProbe.missing.length > 0 || liveProbe.errors.length > 0) {
          resolvedFeatureFlagDiff = liveProbe;
        }
      }
    }
    if (resolvedFeatureFlagDiff !== undefined) {
      report.featureFlagDiff = resolvedFeatureFlagDiff;
    }
    report.unsupportedCapabilityRecheck = assessUnsupportedCapabilityRecheck({
      engine,
      fromVersion: baselineVersionFromSnapshots,
      toVersion: candidateVersionForAudit,
      censusDiff: report.censusDiff,
      sideChannelDiff: report.sideChannelDiff,
      ...(capabilityEvidenceDiff ? { capabilityEvidenceDiff } : {}),
      ...(io.protocolDiffAdded ? { protocolDiffAdded: io.protocolDiffAdded } : {}),
      ...(io.experimentalDiff ? { experimentalDiff: io.experimentalDiff } : {}),
      ...(resolvedFeatureFlagDiff ? { featureFlagDiff: resolvedFeatureFlagDiff } : {}),
      ...(io.unsupportedCapabilityAudit ? { audit: io.unsupportedCapabilityAudit } : {}),
      ...(io.unsupportedCapabilityAuditOptions ?? {}),
    });
  }
  if (snapshotsRoot === SNAPSHOTS || io.capabilityBaseline !== undefined) {
    const capGaps = buildNativeCapabilityGaps({ snapshotsRoot });
    report.nativeCapabilityGaps = capGaps;
    const baseline =
      io.capabilityBaseline ??
      (existsSync(join(HERE, 'engine-capability-scenario-baseline.json'))
        ? JSON.parse(readFileSync(join(HERE, 'engine-capability-scenario-baseline.json'), 'utf8'))
        : undefined);
    if (baseline !== undefined) {
      report.nativeCapabilityGapsRatchetErrors = checkCapabilityGapRatchet(capGaps, baseline);
    }
  }
  // `--promote` 自动绑定语义评估，禁止绕过 eval 直接晋级。
  if (args.evaluate === true || args.promote === true) {
    report.evaluation = buildEvaluation({ args, outDir, engine, scenarios, io, log });
    const recordedSubagentScens = scenarios
      .filter((item) => item.status === 'recorded' && SUBAGENT_STATS_SCENARIOS.includes(item.scenario))
      .map((item) => item.scenario);
    const evalDriveByScenario = new Map(
      (report.evaluation?.scenarios ?? []).map((row) => [row.scenario, row.drive]),
    );
    const allRecordedSubagentEvalOk = recordedSubagentScens.every(
      (s) => evalDriveByScenario.get(s) === 'ok',
    );
    if (
      io.capabilityEvidence === undefined &&
      report.evaluation?.capabilityEvidence?.evaluatedOnStagedExpected === true &&
      allRecordedSubagentEvalOk
    ) {
      report.capabilityEvidence = report.evaluation.capabilityEvidence;
      if (report.capabilityEvidence.hardBlocking === true && report.verdict !== 'FAILED') {
        report.verdict = 'BLOCKING';
      }
    }
  }
  const writeReports = () => {
    report.coverage = coverageSummary();
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(outDir, 'report.md'), `${formatDoctorMarkdown(report)}\n`);
  };
  if (args.strictAuto === true && args.promote === true && args.write === true) {
    const preStrictAuto = evaluateStrictAuto({ report, scenarios });
    if (!preStrictAuto.ok) {
      report.strictAuto = preStrictAuto;
      writeReports();
      throw new Error(`--strict-auto 拒绝 --promote --write：\n  ${preStrictAuto.issues.join('\n  ')}`);
    }
  }
  if (args.promote === true) {
    try {
      assertPromoteEvaluationGate({ report, outDir, engine, scenarios, args, writeMode: args.write === true });
      report.promotion = buildPromotion({ args, outDir, snapshotsRoot, engine, scenarios, report, io });
    } catch (err) {
      if (args.strictAuto === true) {
        const msg = err instanceof Error ? err.message : String(err);
        report.strictAuto = evaluateStrictAuto({ report, scenarios });
        if (!report.strictAuto.issues.includes(msg)) report.strictAuto.issues.push(msg);
        report.strictAuto.ok = false;
        writeReports();
      }
      throw err;
    }
  }
  if (args.strictAuto === true) {
    report.strictAuto = evaluateStrictAuto({ report, scenarios });
  }
  // 覆盖盘面必须进**落盘报告**（不只是 stdout）：读 report.json 的消费方同样需要它。
  writeReports();
  return report;
}

/**
 * 汇总 omp `set_ask_dialog` 协商成功但真实提问走回退 `select` 的路径观察摘要（纯函数，仅升级报告提示，不阻断）。
 */
export function summarizeAskNegotiationFallback(engine, frames) {
  if (engine !== 'omp' || !Array.isArray(frames) || frames.length === 0) return null;
  const askDialogReqIds = new Set();
  let setAskDialogSucceeded = false;
  let askCount = 0;
  let fallbackSelectCount = 0;
  for (const line of frames) {
    const dir = line?.direction;
    const p = line?.payload ?? line;
    if (!p || typeof p !== 'object') continue;
    if (dir === 'out' && p.type === 'set_ask_dialog' && p.enabled === true) {
      if (typeof p.id === 'string') askDialogReqIds.add(p.id);
    } else if (dir === 'in' && p.type === 'response' && p.success === true) {
      if (p.command === 'set_ask_dialog' || (typeof p.id === 'string' && askDialogReqIds.has(p.id))) {
        setAskDialogSucceeded = true;
      }
    } else if (dir === 'in' && p.type === 'extension_ui_request') {
      if (p.method === 'ask') {
        askCount += 1;
      } else if (p.method === 'select') {
        const opts = Array.isArray(p.options) ? p.options : [];
        const isApproval = opts.includes('Approve') && opts.includes('Deny');
        if (!isApproval) fallbackSelectCount += 1;
      }
    }
  }
  if (!setAskDialogSucceeded || askCount > 0 || fallbackSelectCount === 0) return null;
  return {
    negotiated: 'set_ask_dialog',
    expectedMethod: 'ask',
    observedMethod: 'select',
    fallbackSelectCount,
    askCount,
    summary:
      `set_ask_dialog 握手返回 success:true，但候选录制中观察到 ${fallbackSelectCount} 次提问走回退 method:"select"（method:"ask" 为 0 次）` +
      '—— 请确认回退 select 两步接力（Other (type your own) -> input/editor）与出站选项字面量不变式正常。',
  };
}

/**
 * 取「该引擎 + 该版本」在认证台账里登记的引擎侧已知异常（纯函数，selftest 直接钉）。
 *
 * 用途（用户 2026-11-13 定策）：**引擎自身的问题不改本端代码，只登记**，等引擎修复；
 * 下一次升级对接时按登记逐条复查。体检把它打印出来，避免「同一个引擎缺陷每轮重新发现一遍」。
 *
 * 匹配口径：同引擎 + 同版本（版本号全等）；`evidenceStatus: 'evicted'` 的条目不参与。
 */
export function knownAnomaliesFor(ledger, engine, version) {
  if (!ledger || !Array.isArray(ledger.entries) || typeof engine !== 'string') return [];
  if (typeof version !== 'string' || version === '') return [];
  return ledger.entries
    // 只认**当前支撑认证**的条目（live 或缺省）：superseded / evicted 是历史账，
    // 混进「本次体检要复查」的清单会把旧账读成新账。
    .filter(
      (entry) =>
        entry?.engine === engine &&
        entry?.version === version &&
        (entry?.evidenceStatus === undefined || entry?.evidenceStatus === 'live'),
    )
    .flatMap((entry) => (Array.isArray(entry.anomalies) ? entry.anomalies : []))
    .filter((note) => typeof note === 'string' && note !== '');
}

/**
 * 结构差异是否**只是上游模型目录新增了字段**（纯函数，selftest 直接钉）。
 *
 * 为什么单列这一类：`get_available_models` 之类的目录响应带的是**provider 侧演进数据**
 * （模型清单、价格时段 `cost.timeBased.effectiveRates`、`compat.*` 开关…）。它们只增不减，
 * 且与本地适配器的协议/解析行为无关 —— 却被结构 diff 一律判成 BLOCKING，于是**每次上游
 * 加一个字段，升级体检就报「破坏性变更」**（实测 omp 同版本重录即 18 处 added）。
 *
 * 判据刻意收得很窄，宁可漏降级也不误放：
 *   · 每一条变更都是 `added`（**删字段/改类型一律仍算真差异**）；
 *   · 路径落在目录数组里（`$.data.models…` / `$.models…`）；
 *   · 帧标签是 RPC/HTTP 的 response（事件流里的 `models.update` 属协议面，仍按原口径）。
 */
export function catalogAdditionsOnly(diff) {
  const frames = Array.isArray(diff?.frames) ? diff.frames : [];
  let total = 0;
  for (const frame of frames) {
    const changes = Array.isArray(frame?.changes) ? frame.changes : [];
    const label = String(frame?.label ?? '');
    const isResponse = /(?:^|:)(?:response|http:in)$|:response$/.test(label) || label.includes('response');
    for (const change of changes) {
      total += 1;
      if (change?.change !== 'added') return false;
      if (!isResponse) return false;
      if (!/^\$\.(?:data\.)?models(?:\[\]|\.)/.test(String(change?.path ?? ''))) return false;
    }
  }
  return total > 0;
}

/**
 * 从 recorder 的失败输出里认出**可行动**的失败类别（纯函数，selftest 直接钉）。
 *
 * 动机：升级体检最常见的失败不是「引擎坏了」，而是凭据/模型/网络/端口没就绪 —— 但报告
 * 以前只给一句 `存在录制失败场景`，操作者要么去翻 stderr，要么直接怀疑引擎。这里把
 * 已知失败类翻成「下一步做什么」，让体检本身给出解法。
 *
 * 顺序有意义：401/403/429 必须先于泛化的 network 匹配（provider 的错误体里常同时出现
 * 网关字样），否则提示会被归到「网络不通」这种没用的类别。
 */
export function failureHint(stderr) {
  const s = String(stderr ?? '');
  if (/status=401\b|provider\.auth\b|Unauthorized/i.test(s)) {
    return '凭据/模型未配置（401）：用 --model-id <provider/model> 指定本机已配置的模型后重试 —— opencode 等引擎的默认档走引擎自身 auth，会直接 401。';
  }
  if (/status=403\b|permission[ _]denied|insufficient[ _]scope/i.test(s)) {
    return '权限被拒（403）：检查账号/密钥的权限范围或代理策略。';
  }
  if (/status=429\b|rate[ _]?limit|quota[ _]exhausted|额度/i.test(s)) {
    return '限流/额度（429）：稍后重试或换模型；这不是引擎缺陷，不要据此改适配器。';
  }
  if (/EADDRINUSE|address already in use/i.test(s)) {
    return '端口被占用（EADDRINUSE）：先清理残留 serve 进程再重试（见端口自愈逻辑）。';
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network error/i.test(s)) {
    return '网络不通：检查代理/DNS 后重试。';
  }
  if (/超时|timed out|timeout/i.test(s)) {
    return '场景超时：加 --timeout（秒）或确认引擎没有卡在启动握手。';
  }
  return undefined;
}

export function formatDoctorMarkdown(report) {
  const conclusion = [
    report.ok ? '全部场景录制成功' : '存在录制失败场景',
    report.diffChanged ? '存在结构差异，需人工审阅' : '无结构差异',
    report.inconclusive === true ? '存在不可归因方差（INCONCLUSIVE）' : '',
  ]
    .filter(Boolean)
    .join('；');
  const lines = [
    `# 引擎候选版本体检 — ${report.engine}`,
    '',
    `- 候选目录：${report.candidate ?? '(当前 PATH)'}`,
    `- 产物：\`${report.outDir}\``,
    `- 生成时间：${report.generatedAt}`,
    ...(Array.isArray(report.skippedSlow) && report.skippedSlow.length > 0
      ? [`- 跳过的慢场景：${report.skippedSlow.join(', ')}（--include-slow 可包含）`]
      : []),
    ...(report.scenarioSource === undefined
      ? []
      : [
          `- 场景来源：${
            report.scenarioSource === 'recorded-fixtures'
              ? '已录制夹具（自动推断）'
              : report.scenarioSource === 't1-defaults'
                ? 'T1 常备清单'
                : '显式指定'
          }`,
        ]),
    `- 结论：${conclusion}`,
    // 探针模型：未显式 --model-id 时沿用基线自报模型（多数引擎默认档走自身 auth，必 401）。
    ...(() => {
      const used = [...new Set((report.scenarios ?? []).map((item) => item.probeModelId).filter(Boolean))];
      // 来源单独标注：显式 --model-id 与「沿用基线夹具」在排障时含义完全不同。
      const fromBaseline = (report.scenarios ?? []).some((item) => item.probeModelSource === 'baseline');
      return used.length === 0 ? [] : [`- 探针模型：${used.join(', ')}${fromBaseline ? '（沿用基线夹具）' : ''}`];
    })(),
    ...(report.coverage === undefined
      ? []
      : [
          `- 覆盖：covered=${report.coverage.covered} / extra=${report.coverage.extra} / legacy=${report.coverage.legacy} / n/a=${report.coverage.nA ?? 0} / notRecordable=${report.coverage.notRecordableScenarios ?? 0} / blocked=${report.coverage.blocked ?? 0} / drift=${report.coverage.driftEngines ?? 0} / missing=${report.coverage.missing}`,
          // 未覆盖格详情：blocked 直接给「怎么解」（第一行命令），n/a 只给原因。
          ...(report.coverage.blockedCells ?? []).map(
            (cell) =>
              `- 未覆盖·blocked：${cell.engine}/${cell.scenario} — ${cell.reason}${cell.unblock === undefined ? '' : `\n  解锁：${cell.unblock.split('\n')[0]}`}`,
          ),
          ...(report.coverage.naCells ?? []).map(
            (cell) => `- 未覆盖·n/a：${cell.engine}/${cell.scenario} — ${cell.reason}`,
          ),
        ]),
    '',
    '| 场景 | 状态 | 引擎版本 | 协议代际 | 新增 | 删除 | 类型变化 | 疑似搬家 | 方差 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const item of report.scenarios) {
    const summary = item.diff?.summary;
    const variance = item.variance;
    const varianceCell =
      variance === undefined
        ? '-'
        : variance.error !== undefined
          ? 'error'
          : `${variance.summary?.structural ?? '-'}（run${variance.fromRun} vs run${variance.toRun}）`;
    lines.push(
      `| ${item.scenario} | ${item.status}${item.timedOut === true ? '（超时）' : ''}${item.inconclusive === true ? '（INCONCLUSIVE）' : ''} | ${
        item.engineVersion ?? '-'
      } | ${item.protocolGen ?? '-'} | ${summary?.added ?? '-'} | ${summary?.removed ?? '-'} | ${
        summary?.['type-changed'] ?? '-'
      } | ${summary?.moved ?? '-'} | ${varianceCell} |`,
    );
  }
  // 非 wire 证据面：能力是真的，但证据不经 wire（没有可比的线）。如实列出，附证据路径。
  const wireImpossible = Array.isArray(report.wireImpossible) ? report.wireImpossible : [];
  if (wireImpossible.length > 0) {
    lines.push('', '## 非 wire 证据面（体检跳过，改看 EngineEvent 级用例）');
    for (const item of wireImpossible) {
      lines.push(`- ${item.scenario}：${item.reason}`, `  - 证据：${item.evidence.join(' / ')}`);
    }
  }

  // 引擎侧已知异常：**不改本端代码，只登记**，下次升级对接时逐条复查（用户 2026-11-13 定策）。
  const knownAnomalies = Array.isArray(report.knownAnomalies) ? report.knownAnomalies : [];
  if (knownAnomalies.length > 0) {
    lines.push('', '## 引擎侧已知异常（等引擎修复，下次升级复查）');
    for (const item of knownAnomalies) {
      lines.push(`- ${item.version}：${item.note}`);
    }
  }

  const negotiationNotes = Array.isArray(report.negotiationNotes) ? report.negotiationNotes : [];
  if (negotiationNotes.length > 0) {
    lines.push('', '## 协商能力路径观察（仅提示，不阻断）');
    for (const note of negotiationNotes) {
      lines.push(`- ${note.summary ?? JSON.stringify(note)}`);
    }
  }

  // 目录类纯新增：不阻断，但当众点名（否则「没红」会被读成「完全没变化」）。
  const catalogDrift = Array.isArray(report.catalogDrift) ? report.catalogDrift : [];
  if (catalogDrift.length > 0) {
    lines.push('', '## 模型目录新增（上游演进，不阻断）');
    for (const item of catalogDrift) {
      lines.push(
        `- ${item.scenario}：目录响应新增 ${item.added} 处字段（只增不减、与本地解析无关 → 不算破坏性变更；` +
          '若删字段或改类型仍会阻断）',
      );
    }
  }

  // 失败场景的「下一步」：把「存在录制失败场景」拆成可执行的一行一因。
  const failed = (report.scenarios ?? []).filter((item) => item.status !== 'recorded');
  if (failed.length > 0) {
    lines.push('', '## 失败场景与下一步');
    for (const item of failed) {
      lines.push(
        `- ${item.scenario}：${
          item.failureHint ??
          '未识别的失败类别 —— 看该场景目录下的 `_recorder.stderr.log`；加 `--keep-wire` 可保留失败现场的 wire.failed.jsonl。'
        }`,
      );
    }
  }

  // 模型不同：结构差异来自模型行为（推理/工具帧有无），如实点名，避免读成协议漂移。
  const mismatched = (report.scenarios ?? []).filter(
    (item) => item.modelMismatch !== undefined,
  );
  if (mismatched.length > 0) {
    lines.push('', '## 模型不同（结构差异不计阻断）');
    for (const item of mismatched) {
      lines.push(
        `- ${item.scenario}：基线 \`${item.modelMismatch.baseline}\` / 候选 \`${item.modelMismatch.candidate}\``,
      );
    }
  }
  // 同版本重录：结构差异只记录、不阻断（版本没变时差异来自模型/时序噪声）。
  const sameVersionCells = (report.scenarios ?? []).filter((item) => item.sameVersion === true);
  if (sameVersionCells.length > 0) {
    lines.push('', '## 同版本重录（结构差异不阻断）');
    for (const item of sameVersionCells) {
      lines.push(
        `- ${item.scenario}：${item.engineVersion ?? '-'}，结构差异 ${item.diff?.summary?.structural ?? 0} 处（仅记录）`,
      );
    }
  }
  const inconclusive = report.scenarios.filter((item) => item.inconclusive === true);
  if (inconclusive.length > 0) {
    lines.push(
      '',
      '## 不可归因（INCONCLUSIVE）',
      '',
      '以下场景的重复录制方差 ≥ 本次与基线的差异，不能把差异归因到版本升级：',
      '',
    );
    for (const item of inconclusive) {
      const variance = item.variance;
      const detail =
        variance?.error !== undefined
          ? `方差无法计算：${variance.error}`
          : `方差结构 ${variance?.summary?.structural ?? '?'} vs 基线结构 ${
              item.diff?.summary?.structural ?? 0
            }`;
      lines.push(`- **${item.scenario}**：${detail}`);
    }
  }
  for (const item of report.scenarios) {
    if (item.diff?.frames?.length > 0) {
      lines.push('', `## ${item.scenario} 结构差异`, '', formatMarkdown(item.diff));
    }
    if (item.status === 'failed') {
      lines.push('', `## ${item.scenario} 失败`, '', '```', item.stderr ?? '(no stderr)', '```');
    }
  }
  if (report.evaluation !== undefined) {
    lines.push('', '## 语义评估', '');
    const evaluation = report.evaluation;
    lines.push(
      `- 判定：**${evaluation.verdict}**`,
      ...(evaluation.outDir === undefined ? [] : [`- 评估产物：\`${evaluation.outDir}\``]),
      `- expected 重算：${evaluation.expectedRecomputed === true ? '是' : '否（候选根只读纪律）'}`,
    );
    if (evaluation.error !== undefined) lines.push(`- 错误：${evaluation.error}`);
    if (evaluation.note !== undefined) lines.push(`- 说明：${evaluation.note}`);
    if (Array.isArray(evaluation.scenarios) && evaluation.scenarios.length > 0) {
      lines.push(
        '',
        '| 场景 | drive | 结构 | 结构判定 |',
        '| --- | --- | --- | --- |',
      );
      for (const row of evaluation.scenarios) {
        lines.push(
          `| ${row.scenario} | ${row.drive}${row.error === undefined ? '' : `（${row.error}）`} | ${
            row.structural?.summary?.structural ?? (row.structural?.skipped === true ? '-' : 'error')
          } | ${row.structural?.verdict ?? (row.structural?.skipped === true ? 'skipped' : 'error')} |`,
        );
      }
    }
  }
  if (report.promotion !== undefined) {
    const promotion = report.promotion;
    lines.push(
      '',
      '## 晋级（promote）',
      '',
      `- 模式：${promotion.written === true ? '已执行（--write）' : 'dry-run（未落盘）'}`,
      `- 目标版本：${promotion.version}`,
      `- 写入 live 的场景：${(promotion.writtenScenarios ?? promotion.scenarios).join(', ')}`,
      // 台账正式集与写入集分开：辅助探针进 live 但不进认证集（T2 一次默认全量晋级即可守住）。
      `- 台账正式场景：${(promotion.formalScenarios ?? promotion.scenarios).join(', ')}`,
      `- evidenceSha256：${promotion.evidenceSha256 ?? '(缺少 expected.json，未计算)'}`,
    );
    if (promotion.missingFiles?.length > 0) {
      lines.push(`- 缺失文件：${promotion.missingFiles.join(', ')}`);
    }
    if ((promotion.blocking ?? []).length > 0) {
      lines.push('- **晋级被结构变化阻断**（未审阅）：', ...promotion.blocking.map((item) => `  - ${item}`));
    } else {
      if ((promotion.structural ?? []).length > 0) {
        lines.push(
          `- 结构变化已显式接受（${promotion.acceptedStructuralChange ?? '理由缺失'}）：` +
            promotion.structural.map((item) => `${item.scenario} ${item.structural} 处`).join('，'),
        );
      }
      if ((promotion.missingBaselineScenarios ?? []).length > 0) {
        lines.push(
          `- 新增无基线场景已显式接受（${promotion.acceptedNewBaseline ?? '理由缺失'}）：${promotion.missingBaselineScenarios.join(', ')}`,
        );
      }
    }
    lines.push('', '| 场景 | 归档版本 | 归档路径 |', '| --- | --- | --- |');
    for (const row of promotion.archived ?? []) {
      lines.push(`| ${row.scenario} | ${row.version} | \`${row.archivePath}\` |`);
    }
    lines.push('', `清单建议行：\`${promotion.manifestLine}\``);
    if (promotion.rollbackCompatible !== undefined) {
      lines.push(`- 归档回滚兼容：${String(promotion.rollbackCompatible)}`);
      for (const ver of promotion.rollbackCheck?.versions ?? []) {
        const detail =
          ver.compatible === false && ver.failedScenarios?.length > 0
            ? `（失败：${ver.failedScenarios.map((f) => f.scenario).join(', ')}）`
            : ver.reason
              ? `（${ver.reason}）`
              : '';
        lines.push(`  - ${ver.version} [${ver.scenarios.join(', ')}] → ${String(ver.compatible)}${detail}`);
      }
    }
    if (promotion.ledgerEntries !== undefined) {
      lines.push(`- 台账条目数：${promotion.ledgerEntries}`);
    }
  }
  const expectedDiff = report.promotion?.expectedDiff ?? report.evaluation?.expectedDiff;
  if (expectedDiff !== undefined) {
    lines.push(...formatExpectedDiffMarkdown(expectedDiff));
  }
  if (report.strictAuto !== undefined) {
    lines.push(
      '',
      '## 严格自动模式（--strict-auto）',
      '',
      `- 门禁结果：**${report.strictAuto.ok ? 'PASS（符合 Class-A 观察期自动条件）' : 'BLOCKED（超出低阶模型授权边界，需转交高阶模型）'}**`,
      ...(report.strictAuto.issues ?? []).map((issue) => `  - ${issue}`),
    );
  }
  if (report.censusDiff !== undefined) {
    const cd = report.censusDiff;
    lines.push(
      '',
      '## 帧普查差异（Census Diff）',
      `- 新增帧类型：${cd.frameTypesAdded.length > 0 ? cd.frameTypesAdded.join(', ') : '无'}`,
      `- 消失帧类型：${cd.frameTypesRemoved.length > 0 ? cd.frameTypesRemoved.join(', ') : '无'}`,
      `- 未分类帧（阻断晋级）：${cd.unclassifiedFrames.length > 0 ? cd.unclassifiedFrames.join(', ') : '无'}`,
      `- 现场独有未覆盖帧：${cd.fieldOnlyUncoveredFrames.length > 0 ? cd.fieldOnlyUncoveredFrames.join(', ') : '无'}`,
    );
    const diffKeys = Object.keys(cd.fieldDiffs ?? {});
    if (diffKeys.length > 0) {
      lines.push('- 同帧字段变化：');
      for (const k of diffKeys.slice(0, 20)) {
        const fd = cd.fieldDiffs[k];
        lines.push(`  - \`${k}\`：+${fd.addedFields.join(',') || '-'} / -${fd.removedFields.join(',') || '-'}`);
      }
    }
  }
  if (report.nativeCapabilityGaps !== undefined) {
    const ng = report.nativeCapabilityGaps;
    const engCounts = ng.byEngine?.[report.engine];
    lines.push(
      '',
      '## Native 能力面场景缺口',
      `- 能力面总计：${ng.faceCount} 面；全引擎 native 声明 ${ng.totalNative} 格，已覆盖 ${ng.coveredNative} 格，缺口 ${ng.totalGaps} 格`,
      ...(engCounts ? [`- 本引擎（${report.engine}）：native=${engCounts.nativeCount} / 已覆盖=${engCounts.coveredCount} / 缺口=${engCounts.gapCount}`] : []),
      ...((ng.gaps ?? []).filter((g) => g.engine === report.engine).map((g) => `  - 缺口：\`${g.face}\`（mapped=${String(g.mappedScenario ?? 'none')}, reason=${g.reason}）`)),
    );
  }
  if (report.sideChannelDiff?.changed) {
    const sd = report.sideChannelDiff;
    lines.push(
      '',
      '## 旁路结构差异（Side-Channel Diff）',
      `- 新增键：${sd.addedKeys.length > 0 ? sd.addedKeys.join(', ') : '无'}`,
      `- 移除键：${sd.removedKeys.length > 0 ? sd.removedKeys.join(', ') : '无'}`,
    );
  }
  if (report.capabilityEvidence !== undefined) {
    const ce = report.capabilityEvidence;
    const c = ce.counts ?? {};
    lines.push(
      '',
      '## 能力证据对账（subagent.stats）',
      `- proven=${c.proven ?? 0} / unproven=${c.unproven ?? 0} / deferred=${c.deferred ?? 0} / contradiction=${ce.contradictions?.length ?? c.contradiction ?? 0} / regressions=${ce.regressions?.length ?? 0} / sideChannelErrors=${ce.sideChannelErrors?.length ?? 0} / baselineErrors=${ce.baselineErrors?.length ?? 0}`,
      ...(ce.contradictions ?? []).map((item) => `  - [HARD] ${item.code} ${item.key}: ${item.detail}`),
      ...(ce.regressions ?? []).map((item) => `  - [HARD] ${item.code} ${item.key}: ${item.detail}`),
      ...(ce.sideChannelErrors ?? []).map((item) => `  - [HARD] SIDE_CHANNEL_ERROR ${item.engine ?? ''}/${item.scenario ?? ''}: ${JSON.stringify(item.error ?? item)}`),
      ...(ce.baselineErrors ?? []).map((item) => `  - [HARD] ${item.code} ${item.key ?? ''}: ${item.detail}`),
    );
  }
  const switchProbes = (report.scenarios ?? []).filter((item) => item.modelSwitchProbe !== undefined);
  if (switchProbes.length > 0) {
    lines.push('', '## 回合内热切模型探针（`model-hot-switch`）');
    for (const item of switchProbes) {
      const p = item.modelSwitchProbe;
      const wa = p?.wireAnalysis;
      lines.push(
        `- \`${item.scenario}\`：verdict=**${wa?.verdict ?? 'unknown'}**` +
          `（initial=\`${p?.initialModelId ?? '-'}\` → target=\`${p?.targetModelId ?? '-'}\`` +
          `${p?.setModelReturnedEffect ? ` · returned=${p.setModelReturnedEffect}` : ''}` +
          ` · outbound=[${(wa?.outboundSwitchLabels ?? []).join(', ') || '无'}]` +
          `${wa?.nextTurnOutboundLabels?.length ? ` · nextTurnOutbound=[${wa.nextTurnOutboundLabels.join(', ')}]` : ''}` +
          ` · postModels=[${(wa?.postSwitchStepModels ?? []).join(', ') || '无'}]` +
          `${wa?.ambiguousProviderSwitch ? ' · ambiguousProviderSwitch=true' : ''}` +
          `${wa?.initialAlreadyTarget ? ' · initialAlreadyTarget=true' : ''}）`,
      );
    }
  }
  if (report.unsupportedCapabilityRecheck !== undefined) {
    lines.push(
      ...formatUnsupportedCapabilityRecheckMarkdown(report.unsupportedCapabilityRecheck, {
        ...(report.featureFlagProbe ? { featureFlagProbe: report.featureFlagProbe } : {}),
      }),
    );
  } else if (
    report.featureFlagProbe &&
    (report.featureFlagProbe.probed || (report.featureFlagProbe.errors?.length ?? 0) > 0)
  ) {
    const fp = report.featureFlagProbe;
    lines.push(
      '',
      '## 特性开关现场探针结果（`--probe-features`）',
      `- 已检查 ${fp.checked} 项，漂移 ${fp.drifts.length} 项，缺失 ${fp.missing.length} 项` +
        `${fp.errors.length > 0 ? `，命令错误 ${fp.errors.length} 项` : ''}`,
      ...fp.drifts.map((d) => `- ⚠️ **漂移** \`${d.key}\`：期望 \`${d.before}\` → 实测 \`${d.after}\``),
      ...fp.missing.map((m) => `- ⚠️ 缺失 \`${m.key}\`（期望 \`${m.expectedStage}(${m.expectedEnabled})\`）`),
      ...fp.errors.map((e) => `- ❌ ${e}`),
    );
  }
  lines.push(
    '',
    '## 下一步',
    '',
    '1. 审阅上面的结构差异：新增字段是否要接、删除/搬家的字段是否会让适配器失明。',
    '2. 差异可接受 → 把版本写进 `src/shared/engineCertification.ts` 的认证清单。',
    '3. 再点一键升级（未认证版本会被 `uncertified` 闸拒绝）。',
  );
  return lines.join('\n');
}

/** 渲染四张单一真源「未支持/降级/豁免/不可录」只读复查清单（供 `--capability-audit` 与 `report.md` 共用）。 */
export function formatCapabilityAuditMarkdown(audit, options = {}) {
  const lines = [];
  if (options.standalone === true) {
    lines.push(`# 未支持/降级能力复查清单（S1b）— ${audit.engine}`, '');
    if (options.baselineVersion) {
      lines.push(`- 当前认证/live 基线版本：\`${options.baselineVersion}\``);
    }
  }
  const c = audit.counts;
  lines.push(
    `- 汇总：\`ENGINE_CAPABILITIES\` unsupported=${c.unsupportedFaces} / emulated=${c.emulatedFaces} · ` +
      `\`SUBAGENT_CARD_FIELDS\` unsupported=${c.unsupportedSubagentFields} · ` +
      `\`SUBAGENT_STATS_CAPABILITIES\` unsupported=${c.unsupportedSubagentStats ?? 0} (deferred=${c.deferredSubagentStats ?? 0}) · ` +
      `\`settingSwitchEffects\` non-hot=${c.nonHotSettingSwitches ?? 0} (actionable=${c.actionableSettingSwitches ?? 0}) · ` +
      `\`ENGINE_PARITY\` waived=${c.waivedParityFaces} · ` +
      `\`unrecordable\` 场景=${c.unrecordableScenarios}（共 ${c.total} 项）`,
  );
  if (audit.upstreamSource) {
    const src = audit.upstreamSource;
    lines.push('', '### 0. 上游变更核查来源');
    if (src.kind === 'open-source') {
      const rel = src.detectedRelPath ?? src.defaultRelPaths[0];
      const statusText = src.detectedRelPath
        ? `本机已检出：\`${src.detectedRelPath}\``
        : `默认相对路径 \`${src.defaultRelPaths.join('` / `')}\` 未发现（可用 \`find .. -maxdepth 2 -name .git\` 定位本机 clone 仓库，或改看上游 Releases）`;
      lines.push(
        `- 类型：开源仓库 \`${src.repo}\`（${statusText}）`,
        `- Tag 规范：\`${src.tagPattern}\`；重点核查目录：${src.focusPaths.map((p) => `\`${p}\``).join('、')}`,
        `- 建议拉取与比对（先 \`git status\` 确认干净，禁改动上游仓）：\`git -C ${rel} fetch --tags --prune\`（干净时可 \`git -C ${rel} pull --ff-only\`）→ \`git -C ${rel} log --oneline <oldTag>..<newTag>\` 与 \`git -C ${rel} diff --stat <oldTag>..<newTag> -- ${src.focusPaths.join(' ')}\``,
        ...(src.supportsProtocolDiff
          ? [`- 结构化协议产物对比：\`npm run engine:protocol:diff -- --engine ${audit.engine} --from <oldTag> --to <newTag>\``]
          : []),
        ...(Array.isArray(src.cliProbes) && src.cliProbes.length > 0
          ? [`- 本机 CLI / 特性开关交叉核对：${src.cliProbes.map((p) => `\`${p}\``).join('；')}（可附 \`--probe-features\` 自动校验）`]
          : []),
      );
    } else {
      lines.push(
        `- 类型：非开源引擎 — 官方 Changelog：${src.changelogUrl}`,
        `- 核查说明：${src.changelogNote}`,
        `- 本机 CLI / 握手交叉核对：${src.cliProbes.join('；')}`,
      );
    }
  }
  if (Array.isArray(audit.sideChannels) && audit.sideChannels.length > 0) {
    lines.push('', '### 0b. 旁路采集信道（`sideChannels`）');
    for (const sc of audit.sideChannels) {
      lines.push(`- \`${sc.binding}\`（模板 \`${sc.pathTemplate}\`）：${sc.note}`);
    }
  }
  if (audit.unsupportedFaces.length > 0) {
    lines.push('', '### 1. `ENGINE_CAPABILITIES` — `unsupported`');
    for (const item of audit.unsupportedFaces) {
      lines.push(`- \`${item.face}\`：${item.reason}`);
    }
  }
  if (audit.emulatedFaces.length > 0) {
    lines.push('', '### 2. `ENGINE_CAPABILITIES` — `emulated`（降级实现，复查是否已原生化）');
    for (const item of audit.emulatedFaces) {
      lines.push(`- \`${item.face}\`：via ${item.via}`);
    }
  }
  if (audit.unsupportedSubagentFields.length > 0) {
    lines.push('', '### 3. `SUBAGENT_CARD_FIELDS` — `unsupported`');
    for (const item of audit.unsupportedSubagentFields) {
      lines.push(`- \`${item.field}\`：${item.reason}`);
    }
  }
  if (Array.isArray(audit.unsupportedSubagentStats) && audit.unsupportedSubagentStats.length > 0) {
    lines.push('', '### 3b. `SUBAGENT_STATS_CAPABILITIES` — `unsupported` / `deferred`');
    for (const item of audit.unsupportedSubagentStats) {
      const causeTag = item.unsupportedCause ? ` [${item.unsupportedCause}]` : '';
      lines.push(`- \`${item.field}\`${causeTag}：${item.reason}`);
    }
  }
  if (audit.waivedParityFaces.length > 0) {
    lines.push('', '### 4. `ENGINE_PARITY` — `waived`（注册/兜底面豁免）');
    for (const item of audit.waivedParityFaces) {
      lines.push(`- \`${item.face}\`：${item.reason}`);
    }
  }
  if (audit.unrecordableScenarios.length > 0) {
    lines.push('', '### 5. `engine-scenario-gaps.json` — `unrecordable`（此前机制不可录场景）');
    for (const item of audit.unrecordableScenarios) {
      lines.push(`- \`${item.scenario}\`：${item.reason}`);
    }
  }
  if (Array.isArray(audit.nonHotSettingSwitches) && audit.nonHotSettingSwitches.length > 0) {
    lines.push('', '### 6. `settingSwitchEffects` — 运行期设置切换（非热切 / 待跟踪项）');
    for (const item of audit.nonHotSettingSwitches) {
      const scopeTag = item.inheritedPlatformDefault ? ' · platform' : '';
      const actionTag = item.actionable ? '★ ' : '';
      const watchText = item.featureFlag
        ? `（观测开关：\`${item.featureFlag.key}\` 期望 \`${item.featureFlag.expectedStage}(${item.featureFlag.expectedEnabled})\`` +
          `${item.featureFlag.experimentalRpc ? ` · 实验 RPC \`${item.featureFlag.experimentalRpc}\`` : ''} · 命令 \`${item.featureFlag.cliCommand}\`）`
        : '';
      lines.push(
        `- ${actionTag}\`${item.axis}\`=\`${item.declared}\` [${item.cause}${scopeTag}]：${item.reason}${watchText}`,
      );
    }
  }
  if (
    options.featureFlagProbe &&
    (options.featureFlagProbe.probed || (options.featureFlagProbe.errors?.length ?? 0) > 0)
  ) {
    const fp = options.featureFlagProbe;
    lines.push('', '### 6b. 特性开关现场探针结果（`--probe-features`）');
    lines.push(
      `- 已检查 ${fp.checked} 项，漂移 ${fp.drifts.length} 项，缺失 ${fp.missing.length} 项` +
        `${fp.errors.length > 0 ? `，命令错误 ${fp.errors.length} 项` : ''}`,
    );
    for (const d of fp.drifts) {
      lines.push(
        `- ⚠️ **漂移** \`${d.key}\`（${d.engine}.${d.axis}）：期望 \`${d.before}\` → 实测 \`${d.after}\`` +
          `${d.experimentalRpc ? `（关联实验 RPC \`${d.experimentalRpc}\`）` : ''}`,
      );
    }
    for (const m of fp.missing) {
      lines.push(`- ⚠️ 缺失 \`${m.key}\`（期望 \`${m.expectedStage}(${m.expectedEnabled})\`）`);
    }
    for (const e of fp.errors) {
      lines.push(`- ❌ ${e}`);
    }
  }
  lines.push(
    '',
    '- 复查处置：仍不支持 → 留证保现状；疑似解锁或本端适配器已改写但 manifest 仍保守 → 升级 `Class-B`/`Class-C` 做最小原始帧探针（如 `model-hot-switch --switch-model-id <alt>`）；确认已原生支持 → 移交 `Class-C` 转 `engine-onboard`（若本期暂缓接入，须更新理由，禁止保留已失实的「上游无此能力」）。',
  );
  return lines;
}

/** 渲染 `report.md` 中的 S1b 未支持/降级能力复查提示块（`level === 'none'` 且无现场特性探针时静默省略）。 */
export function formatUnsupportedCapabilityRecheckMarkdown(recheck, options = {}) {
  const fp = options.featureFlagProbe;
  const hasFeatureProbe = Boolean(fp && (fp.probed || (fp.errors?.length ?? 0) > 0));
  if (!recheck || recheck.level === 'none') {
    if (!hasFeatureProbe) return [];
    return [
      '',
      '## 特性开关现场探针结果（`--probe-features`）',
      `- 已检查 ${fp.checked} 项，漂移 ${fp.drifts.length} 项，缺失 ${fp.missing.length} 项` +
        `${fp.errors.length > 0 ? `，命令错误 ${fp.errors.length} 项` : ''}`,
      ...fp.drifts.map((d) => `- ⚠️ **漂移** \`${d.key}\`：期望 \`${d.before}\` → 实测 \`${d.after}\``),
      ...fp.missing.map((m) => `- ⚠️ 缺失 \`${m.key}\`（期望 \`${m.expectedStage}(${m.expectedEnabled})\`）`),
      ...fp.errors.map((e) => `- ❌ ${e}`),
    ];
  }
  const label =
    recheck.level === 'required'
      ? '**required（必须复查）**'
      : '**recommended（提示按需复查）**';
  const versionSpan =
    recheck.versionJump?.from && recheck.versionJump?.to
      ? `\`${recheck.versionJump.from}\` → \`${recheck.versionJump.to}\`（${recheck.versionJump.kind}）`
      : '未知版本跨度';
  const lines = [
    '',
    '## 未支持/降级能力复查清单（S1b）',
    `- 触发级别：${label}`,
    `- 版本变化：${versionSpan}`,
    ...(recheck.reasons ?? []).map((r) => `- 触发依据：${r}`),
  ];
  if (recheck.level === 'required' && recheck.audit) {
    lines.push(
      ...formatCapabilityAuditMarkdown(recheck.audit, {
        standalone: false,
        ...(hasFeatureProbe ? { featureFlagProbe: fp } : {}),
      }),
    );
  } else if (recheck.audit) {
    const c = recheck.audit.counts;
    lines.push(
      `- 待按需核对项：unsupported=${c.unsupportedFaces} / emulated=${c.emulatedFaces} / subagent=${c.unsupportedSubagentFields} / settingSwitch=${c.nonHotSettingSwitches ?? 0}(actionable=${c.actionableSettingSwitches ?? 0}) / waived=${c.waivedParityFaces} / unrecordable=${c.unrecordableScenarios}`,
      `- 查看完整清单：\`npm run engine:doctor -- --capability-audit --engine ${recheck.engine}\``,
    );
    if (hasFeatureProbe) {
      lines.push(
        '',
        '### 6b. 特性开关现场探针结果（`--probe-features`）',
        `- 已检查 ${fp.checked} 项，漂移 ${fp.drifts.length} 项，缺失 ${fp.missing.length} 项` +
          `${fp.errors.length > 0 ? `，命令错误 ${fp.errors.length} 项` : ''}`,
        ...fp.drifts.map((d) => `- ⚠️ **漂移** \`${d.key}\`：期望 \`${d.before}\` → 实测 \`${d.after}\``),
        ...fp.missing.map((m) => `- ⚠️ 缺失 \`${m.key}\`（期望 \`${m.expectedStage}(${m.expectedEnabled})\`）`),
        ...fp.errors.map((e) => `- ❌ ${e}`),
      );
    }
  }
  return lines;
}

/**
 * 分别解析 `src/shared/engineCertification.ts` 中的认证清单与观察期清单（纯文本读，不触盘/无 tsx 依赖）。
 */
function readCertificationManifests(certPath = DEFAULT_CERTIFICATION_PATH) {
  const certified = new Map();
  const probation = new Map();
  if (!existsSync(certPath)) return { certified, probation };
  const source = readFileSync(certPath, 'utf8');
  for (const [manifest, target] of [
    ['ENGINE_CERTIFIED_VERSIONS', certified],
    ['ENGINE_PROBATION_VERSIONS', probation],
  ]) {
    const block = new RegExp(`export const ${manifest}[^=]*=\\s*\\{([\\s\\S]*?)\\};`).exec(source);
    if (!block) continue;
    for (const m of block[1].matchAll(/(?:^|\n)\s*([a-z0-9-]+):\s*\[([^\]]*)\]/g)) {
      const engine = m[1];
      const versions = [...m[2].matchAll(/'([^']+)'/g)].map((item) => item[1]);
      target.set(engine, [...new Set([...(target.get(engine) ?? []), ...versions])]);
    }
  }
  return { certified, probation };
}

/** 从 `.dev/engine-doctor/<engine>-*` 按 `generatedAt` 找最近一次落盘 `report.json`（只读）。 */
/**
 * 选定「代表当前进度」的那份体检报告。
 *
 * 优先返回**已写入的晋级事务**（`promotion.written === true`）里最新的一份，且版本要与
 * live 台账一致；只有在没有这种报告时才退回最新一份。
 *
 * 为什么不能只看时间戳：晋级成功之后再跑一次 `--evaluate`（复验、审阅、CI 都常见）会
 * 产生一份不带 promotion 的新报告，状态机就会从 PROMOTED 倒退回「尚未晋级」，把下一
 * 个会话引向一次根本不需要的重复晋级事务。live 台账才是权威事实，报告只是它的观测。
 */

/**
 * 报告**显式声明**的候选版本集合（`promotion.version` / `evaluation.candidateMeta.engineVersions`）。
 *
 * 刻意不读逐场景 `scenarios[].engineVersion`：那份集合会混入「同一引擎 live 里留着的
 * 旧版辅助夹具」（omp 19.0.1 + 18.22.0 探针、agy 1.5.14 + 1.5.12 探针），把"重新评估
 * 当前 live 版本"误判成"新候选"。只认显式声明，判据单一。
 */
function reportExplicitVersions(report) {
  const versions = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value !== '') versions.add(value);
  };
  add(report?.promotion?.version);
  for (const version of report?.evaluation?.candidateMeta?.engineVersions ?? []) add(version);
  return versions;
}

/** 这份报告是否"健康到可以代表当前 live 版本"（失败/阻断/不可归因都不算）。 */
function isHealthyReport(report) {
  if (report?.ok !== true) return false;
  if (report.inconclusive === true) return false;
  if (report.diffBlocking === true) return false;
  if (report.capabilityEvidence?.hardBlocking === true) return false;
  const verdict = report.evaluation?.verdict;
  return verdict !== 'BLOCKED' && verdict !== 'ERROR';
}

/** 报告是否来自「已写入且通过（含已审阅接受结构变化）」的当前 live 晋级事务。 */
function isAcceptedLivePromotion(report, liveVersion) {
  return (
    report?.promotion?.written === true &&
    report?.ok === true &&
    report?.inconclusive !== true &&
    report?.capabilityEvidence?.hardBlocking !== true &&
    report?.evaluation?.verdict !== 'BLOCKED' &&
    report?.evaluation?.verdict !== 'ERROR' &&
    (liveVersion === undefined || report?.promotion?.version === liveVersion)
  );
}

/** 从一份体检报告推导候选或复验异常阶段（不返回 PROMOTED）。 */
function reportCandidateStage(report) {
  if (!report.ok) return 'RECORD_FAILED';
  if (report.inconclusive === true) return 'INCONCLUSIVE';
  if (report.diffBlocking) return 'BLOCKED_STRUCTURAL_DIFF';
  if (report.capabilityEvidence?.hardBlocking === true) return 'BLOCKED_CAPABILITY_EVIDENCE';
  if (report.evaluation?.verdict === 'BLOCKED' || report.evaluation?.verdict === 'ERROR') {
    return 'EVAL_BLOCKED';
  }
  if (report.evaluation?.verdict === 'PASS' || report.evaluation?.verdict === 'REVIEW') {
    return 'EVALUATED_READY_FOR_PROMOTE';
  }
  return 'RECORDED_NEEDS_EVALUATE';
}

/** 报告是否显式声明了不同于 live 版本的候选版本（严禁读 scenarios[].engineVersion）。 */
function reportHasDistinctCandidate(report, liveVersion) {
  if (report === undefined || report === null) return false;
  const explicit = reportExplicitVersions(report);
  return (
    explicit.size > 0 &&
    (liveVersion === undefined || [...explicit].some((version) => version !== liveVersion))
  );
}

/**
 * 以认证台账 + 认证清单为唯一真源推导引擎当前阶段（纯函数）。
 *
 * 规则：
 *   1. 无 live 条目 → `NOT_RECORDED`
 *   2. live 但 `engineVersionSource !== 'probe'` 或 `evidenceStatus !== 'live'` → `PROMOTED_UNVERIFIED`
 *   3. live 且 `certificationState === 'probation'` 或命中 `probationVersions` → `PROMOTED_PROBATION`
 *   4. live 且命中 `certifiedVersions` → `CERTIFIED`
 *   5. 其余（live probe 未在清单登记）→ `PROMOTED_UNVERIFIED`
 *
 * `pendingReport` 仅在两种情况允许覆盖上述真源阶段：
 *   ① 显式候选版本存在且不等于 live 版本 → 覆盖为候选阶段；
 *   ② live 版本的复验报告（非已写入晋级报告）健康门失败 → 体现复验异常。
 *
 * @param {{
 *   liveEntry?: Record<string, any>;
 *   certifiedVersions?: readonly string[];
 *   probationVersions?: readonly string[];
 *   pendingReport?: Record<string, any>;
 * }} [input]
 */
export function deriveStage({
  liveEntry,
  certifiedVersions = [],
  probationVersions = [],
  pendingReport = undefined,
} = {}) {
  const certifiedList = Array.isArray(certifiedVersions) ? certifiedVersions : [];
  const probationList = Array.isArray(probationVersions) ? probationVersions : [];

  let baseStage;
  if (!liveEntry) {
    baseStage = 'NOT_RECORDED';
  } else if (
    liveEntry.engineVersionSource !== 'probe' ||
    (liveEntry.evidenceStatus ?? 'live') !== 'live'
  ) {
    baseStage = 'PROMOTED_UNVERIFIED';
  } else if (
    liveEntry.certificationState === 'probation' ||
    probationList.includes(liveEntry.version)
  ) {
    baseStage = 'PROMOTED_PROBATION';
  } else if (certifiedList.includes(liveEntry.version)) {
    baseStage = 'CERTIFIED';
  } else {
    baseStage = 'PROMOTED_UNVERIFIED';
  }

  if (pendingReport === undefined || pendingReport === null) {
    return baseStage;
  }

  const liveVersion = liveEntry?.version;
  if (reportHasDistinctCandidate(pendingReport, liveVersion)) {
    return reportCandidateStage(pendingReport);
  }

  if (
    liveEntry &&
    !isAcceptedLivePromotion(pendingReport, liveVersion) &&
    !isHealthyReport(pendingReport)
  ) {
    return reportCandidateStage(pendingReport);
  }

  return baseStage;
}

function deriveNextCommand(engine, stage, liveEntry) {
  switch (stage) {
    case 'NOT_RECORDED':
      return `node scripts/engine-doctor.mjs --engine ${engine}`;
    case 'PROMOTED_UNVERIFIED':
      if (
        liveEntry !== undefined &&
        liveEntry.engineVersionSource === 'probe' &&
        (liveEntry.evidenceStatus ?? 'live') === 'live'
      ) {
        return `node scripts/engine-doctor.mjs --engine ${engine} --promote --write`;
      }
      return `node scripts/engine-doctor.mjs --engine ${engine} --evaluate`;
    case 'PROMOTED_PROBATION':
      return `node scripts/engine-doctor.mjs --engine ${engine} --promote --graduate --write`;
    case 'CERTIFIED':
      return `node scripts/run-gates.mjs engine-upgrade --engine ${engine}`;
    case 'RECORD_FAILED':
      return `node scripts/engine-doctor.mjs --engine ${engine} --keep-wire`;
    case 'INCONCLUSIVE':
      return `node scripts/engine-doctor.mjs --engine ${engine} --repeat 3`;
    case 'BLOCKED_STRUCTURAL_DIFF':
      return `node scripts/engine-doctor.mjs --engine ${engine} --promote --accept-structural-change "<审阅理由>" --write`;
    case 'BLOCKED_CAPABILITY_EVIDENCE':
      return `node scripts/engine-capability-evidence.mjs --check --engine ${engine}`;
    case 'EVAL_BLOCKED': {
      const replayFile =
        engine === 'pi'
          ? 'test/piSnapshot.replay.test.ts'
          : `test/snapshot/${engine === 'codex' ? 'codex.appServer' : engine}.replay.test.ts`;
      return `npx vitest run ${replayFile}`;
    }
    case 'EVALUATED_READY_FOR_PROMOTE':
      return `node scripts/engine-doctor.mjs --engine ${engine} --promote --write`;
    case 'RECORDED_NEEDS_EVALUATE':
      return `node scripts/engine-doctor.mjs --engine ${engine} --evaluate`;
    default:
      return `node scripts/engine-doctor.mjs --engine ${engine}`;
  }
}

function findLatestDoctorReport(
  engine,
  doctorDirRoot = join(ROOT, '.dev', 'engine-doctor'),
  liveVersion = undefined,
) {
  if (!existsSync(doctorDirRoot)) return undefined;
  const dirs = readdirSync(doctorDirRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${engine}-`))
    .map((entry) => {
      const dir = join(doctorDirRoot, entry.name);
      const reportPath = join(dir, 'report.json');
      return { name: entry.name, dir, reportPath, report: readJson(reportPath) };
    })
    .filter((entry) => entry.report !== undefined)
    .sort((a, b) => {
      const aTime = Date.parse(a.report.generatedAt ?? '') || 0;
      const bTime = Date.parse(b.report.generatedAt ?? '') || 0;
      return aTime - bTime || a.name.localeCompare(b.name);
    });
  const newest = dirs[dirs.length - 1];
  if (newest === undefined) return undefined;
  const promoted = dirs.filter(
    (entry) =>
      entry.report.promotion?.written === true &&
      (liveVersion === undefined || entry.report.promotion?.version === liveVersion),
  );
  const latestPromoted = promoted[promoted.length - 1];
  if (latestPromoted === undefined || latestPromoted === newest) {
    return { dir: newest.dir, report: newest.report };
  }
  // 最新报告比「已写入的晋级」更新，分三种情形：
  //   ① 讲的是**另一个版本**（显式声明的候选 ≠ live）→ 一个待晋级的新候选，必须用它，
  //      否则状态机会把新候选藏起来并报 CERTIFIED / PROMOTED_PROBATION；
  //   ② 讲的是 live 版本且**健康** → 只是晋级后补跑的复验，回退到晋级报告，避免最近体检列丢失晋级记录；
  //   ③ 讲的是 live 版本但**失败/阻断/不可归因** → 必须用它，否则"复验发现坏了"会被
  //      旧的晋级报告盖住（假绿）。
  const explicit = reportExplicitVersions(newest.report);
  const isOtherVersion =
    liveVersion !== undefined && [...explicit].some((version) => version !== liveVersion);
  const preferPromoted = !isOtherVersion && isHealthyReport(newest.report);
  const chosen = preferPromoted ? latestPromoted : newest;
  return { dir: chosen.dir, report: chosen.report };
}

/**
 * 单引擎 / 全引擎升级进度汇总（`--status`）：
 *   只读聚合：以认证台账 + 清单为真源推导阶段、缺项证据与唯一推荐下一步命令。
 *
 * @param {{
 *   engine?: string;
 *   out?: string;
 *   doctorDirRoot?: string;
 *   ledgerPath?: string;
 *   certificationPath?: string;
 * }} [options]
 */
export function getUpgradeStatus({
  engine,
  out,
  doctorDirRoot = join(ROOT, '.dev', 'engine-doctor'),
  ledgerPath = LEDGER_PATH,
  certificationPath = DEFAULT_CERTIFICATION_PATH,
} = {}) {
  const { certified: certifiedManifest, probation: probationManifest } =
    readCertificationManifests(certificationPath);
  const coverage = buildCoverage();
  const ledger = existsSync(ledgerPath) ? readLedger(ledgerPath) : { version: 1, entries: [] };
  const allEngines = engine !== undefined ? [engine] : [...new Set([...DOCTOR_ENGINES, ...DOCTOR_T2_ENGINES])];

  const engines = allEngines.map((eng) => {
    const tier = DOCTOR_ENGINES.includes(eng) ? 1 : 2;
    const certifiedOnlyVersions = certifiedManifest.get(eng) ?? [];
    const probationVersions = probationManifest.get(eng) ?? [];
    const certifiedVersions = [...new Set([...certifiedOnlyVersions, ...probationVersions])];
    const liveLedger = ledger.entries.find(
      (item) => item.engine === eng && (item.evidenceStatus ?? 'live') === 'live',
    );
    const engineRows = coverage.rows.filter((r) => r.engine === eng);
    const missingCoverage = engineRows.filter((r) => r.status === 'missing').map((r) => r.scenario);
    const blockedCoverage = engineRows.filter((r) => r.status === 'blocked').map((r) => r.scenario);

    const explicitReport = out && engine === eng ? readJson(join(resolve(out), 'report.json')) : undefined;
    const latest =
      explicitReport !== undefined
        ? { dir: resolve(out), report: explicitReport }
        : findLatestDoctorReport(eng, doctorDirRoot, liveLedger?.version);
    const rep = latest?.report;

    const explicitVersions = rep === undefined ? [] : [...reportExplicitVersions(rep)];
    const pendingCandidateVersions = explicitVersions.filter((v) => v !== liveLedger?.version);
    const isPendingCandidate = reportHasDistinctCandidate(rep, liveLedger?.version);
    const isRecheckAbnormal =
      rep !== undefined &&
      liveLedger !== undefined &&
      !isPendingCandidate &&
      !isAcceptedLivePromotion(rep, liveLedger.version) &&
      !isHealthyReport(rep);

    const baseStage = deriveStage({
      liveEntry: liveLedger,
      certifiedVersions: certifiedOnlyVersions,
      probationVersions,
    });
    const stage = deriveStage({
      liveEntry: liveLedger,
      certifiedVersions: certifiedOnlyVersions,
      probationVersions,
      pendingReport: rep,
    });
    const nextCommand = deriveNextCommand(eng, stage, liveLedger);

    const missingEvidence = [];
    if (certifiedVersions.length === 0) missingEvidence.push('未进入 engineCertification.ts 认证清单');
    if (liveLedger === undefined) {
      missingEvidence.push('缺少 live 认证台账条目');
    } else if (liveLedger.engineVersionSource !== 'probe') {
      missingEvidence.push(`live 台账版本来源=${liveLedger.engineVersionSource}（非 probe）`);
    } else if ((liveLedger.evidenceStatus ?? 'live') !== 'live') {
      missingEvidence.push(`live 台账 evidenceStatus=${liveLedger.evidenceStatus}（非 live）`);
    } else if (
      !certifiedOnlyVersions.includes(liveLedger.version) &&
      !probationVersions.includes(liveLedger.version) &&
      liveLedger.certificationState !== 'probation'
    ) {
      missingEvidence.push(`live 版本 ${liveLedger.version} 未在 engineCertification.ts 清单中登记`);
    }
    if (missingCoverage.length > 0) missingEvidence.push(`覆盖缺口: ${missingCoverage.join(', ')}`);
    if (blockedCoverage.length > 0) missingEvidence.push(`blocked 场景: ${blockedCoverage.join(', ')}`);
    if (rep !== undefined && isPendingCandidate) {
      if (rep.evaluation === undefined && rep.ok) {
        missingEvidence.push('最新体检尚未执行语义评估（--evaluate）');
      }
      if (rep.promotion?.written !== true && rep.ok && !rep.diffBlocking && !rep.capabilityEvidence?.hardBlocking) {
        missingEvidence.push('最新候选尚未通过 --promote --write 晋级');
      }
    }
    if (isRecheckAbnormal) {
      missingEvidence.push(
        `live 版本复验异常（verdict=${String(rep.verdict ?? (rep.ok ? 'UNKNOWN' : 'FAILED'))}, eval=${String(rep.evaluation?.verdict ?? '-')}）`,
      );
    }

    return {
      engine: eng,
      tier: `T${tier}`,
      certifiedVersions,
      certifiedOnlyVersions,
      probationVersions,
      ledgerVersion: liveLedger?.version ?? null,
      ledgerSource: liveLedger?.engineVersionSource ?? null,
      ledgerEvidenceStatus: liveLedger?.evidenceStatus ?? null,
      ledgerCertificationState: liveLedger?.certificationState ?? null,
      recordedAt: liveLedger?.recordedAt ?? null,
      revision: liveLedger?.revision ?? null,
      latestDoctor: rep === undefined
        ? null
        : {
            dir: latest.dir,
            generatedAt: rep.generatedAt,
            verdict: rep.verdict,
            evaluationVerdict: rep.evaluation?.verdict ?? null,
            promoted: rep.promotion?.written === true,
            candidateVersions: [...new Set((rep.scenarios ?? []).map((s) => s.engineVersion).filter(Boolean))],
            explicitCandidateVersions: explicitVersions,
          },
      baseStage,
      stage,
      pendingCandidateVersions,
      recheckAbnormal: isRecheckAbnormal,
      missingEvidence,
      nextCommand,
    };
  });

  return { generatedAt: new Date().toISOString(), engines };
}

export function formatStatusMarkdown(status) {
  const lines = [
    '# 引擎认证与升级状态（--status）',
    '',
    '| 引擎 | 档位 | 清单版本 | 台账来源 | 阶段 | 最近体检 | 下一步建议命令 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of status.engines) {
    const latest = row.latestDoctor
      ? `${row.latestDoctor.verdict ?? '-'} (eval=${row.latestDoctor.evaluationVerdict ?? '-'})`
      : '-';
    lines.push(
      `| ${row.engine} | ${row.tier} | ${row.certifiedVersions.join(',') || '-'} | ${row.ledgerSource ?? '-'} | ${row.stage} | ${latest} | \`${row.nextCommand}\` |`,
    );
  }
  for (const row of status.engines) {
    if (row.missingEvidence.length === 0) continue;
    lines.push('', `## ${row.engine} 缺项证据`, ...row.missingEvidence.map((item) => `- ${item}`));
  }
  return lines.join('\n');
}
export function runIncidentReplay(
  { incidentDir, timeoutSec = 120 },
  io = {},
) {
  const dir = resolve(incidentDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`--incident 目录不存在：${incidentDir}`);
  }
  if (!existsSync(join(dir, 'wire.jsonl'))) {
    throw new Error(`--incident 目录缺少 wire.jsonl：${dir}`);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'cs-doctor-incident-'));
  const outPath = join(tmpDir, 'incident-result.json');
  try {
    const runSpawn = io.spawnSync ?? spawnSync;
    const vitestBin = join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
    const command = existsSync(vitestBin) ? vitestBin : 'npx';
    const baseArgs = existsSync(vitestBin) ? [] : ['vitest'];
    const res = runSpawn(
      command,
      [...baseArgs, 'run', 'test/snapshot/incidentRegression.test.ts', '-t', '定向 --incident 回放'],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          CS_INCIDENT_DIR: dir,
          CS_INCIDENT_OUT: outPath,
        },
        encoding: 'utf8',
        timeout: timeoutSec * 1000,
      },
    );
    if (res.error) throw res.error;
    const payload = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : undefined;
    if (payload === undefined) {
      throw new Error(`--incident 回放未产出结果（exit=${String(res.status)}）：${(res.stderr || res.stdout || '').slice(-400)}`);
    }
    return payload;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function promoteIncidentFixture({
  incidentDir,
  confirm,
  id,
  engineOverride,
  snapshotsRoot = SNAPSHOTS,
}) {
  if (typeof confirm !== 'string' || confirm.trim() === '') {
    throw new Error('--promote-incident 必须经过人工确认：请传 --confirm "<确认理由>"');
  }
  const src = resolve(incidentDir);
  if (!existsSync(src) || !statSync(src).isDirectory()) {
    throw new Error(`--promote-incident 目录不存在：${incidentDir}`);
  }
  const wirePath = join(src, 'wire.jsonl');
  if (!existsSync(wirePath)) {
    throw new Error(`--promote-incident 目录缺少 wire.jsonl：${src}`);
  }
  const incidentMeta = existsSync(join(src, 'incident.json'))
    ? JSON.parse(readFileSync(join(src, 'incident.json'), 'utf8'))
    : {};
  const snapshotMeta = existsSync(join(src, 'snapshot.json'))
    ? JSON.parse(readFileSync(join(src, 'snapshot.json'), 'utf8'))
    : {};
  const engine = String(engineOverride ?? incidentMeta?.engine ?? snapshotMeta?.engine ?? '').trim();
  if (!/^[a-z0-9-]+$/.test(engine)) {
    throw new Error(`--promote-incident 缺少有效引擎名（收到 ${JSON.stringify(engine)}）`);
  }
  for (const file of ['wire.jsonl', 'snapshot.json', 'incident.json', 'expected.json']) {
    const p = join(src, file);
    if (!existsSync(p)) continue;
    const hits = scanText(readFileSync(p, 'utf8'));
    if (hits.length > 0) {
      const summary = hits.slice(0, 5).map((h) => `${file}:${h.rule}`).join(', ');
      throw new Error(`--promote-incident 隐私检查未通过（禁止入库未脱敏夹具）：${summary}`);
    }
  }
  const slug = String(id ?? src.split(/[/\\]/).filter(Boolean).pop() ?? 'incident')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 64) || 'incident';
  const dest = join(snapshotsRoot, engine, '_incidents', slug);
  mkdirSync(dest, { recursive: true });
  const wireText = readFileSync(wirePath, 'utf8');
  writeFileSync(join(dest, 'wire.jsonl'), wireText, 'utf8');
  const expectedCodes = [...new Set([
    ...(Array.isArray(incidentMeta?.codes) ? incidentMeta.codes : []),
    ...(Array.isArray(snapshotMeta?.expectedCodes) ? snapshotMeta.expectedCodes : []),
  ].filter((c) => typeof c === 'string' && c.trim() !== ''))];
  const nextSnapshot = {
    description: snapshotMeta?.description || `Incident regression fixture (${slug})`,
    ...(snapshotMeta?.engineVersion ? { engineVersion: snapshotMeta.engineVersion } : {}),
    protocolGen: snapshotMeta?.protocolGen || `${engine}.incident.v1`,
    source: 'incident',
    certified: false,
    nonCertifiedEvidence: true,
    normalizer: snapshotMeta?.normalizer || `${engine}.incident`,
    driverType: 'adapter',
    confirmedReason: confirm.trim(),
    expectedCodes,
    promotedAt: new Date().toISOString(),
  };
  writeFileSync(join(dest, 'snapshot.json'), `${JSON.stringify(nextSnapshot, null, 2)}\n`, 'utf8');
  if (existsSync(join(src, 'incident.json'))) {
    writeFileSync(join(dest, 'incident.json'), readFileSync(join(src, 'incident.json'), 'utf8'), 'utf8');
  }
  return { engine, id: slug, dest, source: 'incident', certified: false, expectedCodes };
}

function selftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const parsed = parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,approval', '--json']);
  assert(parsed.engine === 'kimi', 'engine 解析失败');
  assert(parsed.scenarios.join(',') === 'basic-turn,approval', 'scenarios 解析失败');
  assert(parsed.json === true, 'json 解析失败');
  // `--keep-wire`：失败现场保留开关必须能解析并默认关闭（体检最常缺的就是「为什么录不到」）。
  assert(parseArgs(['--engine', 'kimi']).keepWire === false, 'keepWire 默认应为 false');
  // 非 wire 证据面：只认「unrecordable 且显式给了 evidence[]」的条目（光写 unrecordable 不算），
  // 并把 evidence 路径存在性也钉住 —— 否则「跳过」会变成没有证据的免检。
  const gapsFixture = {
    unrecordable: [
      { engine: 'agy', scenario: 'background', reason: 'engine evidence only', evidence: ['a.test.ts'] },
      { engine: 'agy', scenario: 'compact', reason: 'no evidence field' },
      { engine: 'agy', scenario: 'plan', reason: 'empty evidence', evidence: [] },
      { engine: 'kimi', scenario: 'background', reason: 'other engine', evidence: ['b.test.ts'] },
    ],
  };
  const wi = wireImpossibleForFrom(gapsFixture, 'agy');
  assert(wi.length === 1 && wi[0].scenario === 'background', '只认带 evidence 的 unrecordable');
  assert(wireImpossibleForFrom(undefined, 'agy').length === 0, 'gaps 缺失不得崩');
  assert(wireImpossibleForFrom(gapsFixture, 'nope').length === 0, '不得跨引擎串号');

  // 引擎侧已知异常：只登记者不修（等引擎修），下次升级对接时按它复查。
  const ledger = {
    entries: [
      { engine: 'agy', version: '1.5.8', anomalies: ['engine-side: daemon command reported completed'] },
      { engine: 'agy', version: '1.5.7', anomalies: ['older'] },
      { engine: 'agy', version: '1.6.0', anomalies: ['evicted one'], evidenceStatus: 'evicted' },
      { engine: 'kimi', version: '1.5.8', anomalies: ['other engine'] },
    ],
  };
  assert(
    knownAnomaliesFor(ledger, 'agy', '1.5.8').length === 1,
    '同引擎同版本的 anomalies 必须取到',
  );
  assert(knownAnomaliesFor(ledger, 'agy', '1.5.7').includes('older'), '版本必须全等匹配');
  assert(knownAnomaliesFor(ledger, 'agy', '1.6.0').length === 0, 'evicted 条目不得参与');
  assert(knownAnomaliesFor(ledger, 'kimi', '1.5.7').length === 0, '不得跨引擎串号');
  assert(knownAnomaliesFor(ledger, 'agy', undefined).length === 0, '版本未知时不得乱报');
  assert(knownAnomaliesFor(undefined, 'agy', '1.5.8').length === 0, '台账缺失不得崩');

  // 失败分类：401 必须先于泛化 network 命中（provider 错误体常同时带网关字样）。
  assert(/凭据\/模型未配置/.test(failureHint('失败：basic-turn: 1 条 error 事件（source=provider status=401 code=provider.auth）')), '401 未识别');
  assert(/权限被拒/.test(failureHint('status=403 permission_denied')), '403 未识别');
  assert(/限流\/额度/.test(failureHint('status=429 too many requests')), '429 未识别');
  assert(/端口被占用/.test(failureHint('listen EADDRINUSE: address already in use')), '端口占用未识别');
  assert(/网络不通/.test(failureHint('getaddrinfo ENOTFOUND api.example.com')), '网络失败未识别');
  assert(/场景超时/.test(failureHint('spawnSync 超时')), '超时未识别');
  // 认不出就**不编**：给 undefined，由报告引导去看 stderr / 加 --keep-wire。
  assert(failureHint('回合中出现 1 条 error 事件') === undefined, '未识别类别必须返回 undefined');
  assert(failureHint(undefined) === undefined, '空输出必须返回 undefined');
  // 401 与 network 同时出现时，必须归到 401（否则提示变成没用的「网络不通」）。
  assert(
    /凭据\/模型未配置/.test(failureHint('status=401 Unauthorized via gateway (network error)')),
    '401+network 混合必须优先归 401',
  );
  let bad = false;
  try {
    parseArgs(['--engine', 'nope']);
  } catch {
    bad = true;
  }
  assert(bad, '非法 engine 必须拒绝');
  bad = false;
  try {
    parseArgs(['--engine', 'kimi', '--scenarios', 'nope']);
  } catch {
    bad = true;
  }
  assert(bad, '非法 scenario 必须拒绝');

  // T2 引擎：不给显式场景时**按现场已 recorded 的夹具推断**（不承担 T1 的 10 场景要求）；
  // 一个夹具都没有的 T2 必须拒绝，提示先录一轮。
  const piAll = recordedScenariosFor('pi');
  const piSlow = piAll.filter((scenario) => scenario === 'resume' || scenario === 'compact');
  const piAuto = parseArgs(['--engine', 'pi']);
  assert(
    piAuto.scenarios.join(',') ===
      piAll.filter((scenario) => !piSlow.includes(scenario)).join(','),
    'T2 自动推断应排除慢场景（resume/compact）',
  );
  assert(piAuto.scenarios.length > 0, 'pi 应有真机场景可推断');
  assert(
    (piAuto.skippedSlow ?? []).join(',') === piSlow.join(','),
    '被跳过的慢场景必须记录在 skippedSlow',
  );
  assert(
    parseArgs(['--engine', 'pi', '--include-slow']).scenarios.join(',') === piAll.join(','),
    '--include-slow 应把慢场景加回',
  );
  // T1 的 extras 里也有慢场景（claude 的 resume/compact）：显式 --exclude-slow 可跳过。
  const t1All = parseArgs(['--engine', 'claude']).scenarios;
  const t1Fast = parseArgs(['--engine', 'claude', '--exclude-slow']);
  assert(t1All.includes('resume') && t1All.includes('compact'), 'claude 默认应含 resume/compact');
  assert(
    !t1Fast.scenarios.includes('resume') && !t1Fast.scenarios.includes('compact'),
    '--exclude-slow 应跳过 resume/compact',
  );
  assert(
    (t1Fast.skippedSlow ?? []).sort().join(',') === 'compact,resume',
    '--exclude-slow 跳过的场景要记录在 skippedSlow',
  );
  // 辅助探针保留名单：只有 **live** 台账声明能剥夺保留资格。
  // 反例（pi 1.6.0 两遍晋级的真实事故形态）：若干辅助场景在 superseded 条目里被声明过，
  // 若把它们也算作「已声明」，下一次晋级会把能力面证据归档出 live，下轮体检棘轮报红。
  // 台账正式集推导：显式 > live 台账声明 ∩ 候选 > 全部候选。
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'capability-probe', 'resume']),
      liveLedgerScenarios: new Set(['basic-turn', 'resume']),
      explicit: undefined,
    }).join(',') === 'basic-turn,resume',
    '正式集应沿用 live 台账声明（辅助探针不冒充正式场景）',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'capability-probe']),
      liveLedgerScenarios: undefined,
      explicit: ['capability-probe'],
    }).join(',') === 'capability-probe',
    '显式 --formal-scenarios 必须优先',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'capability-probe']),
      liveLedgerScenarios: new Set(['old-version-scenario']),
      explicit: undefined,
    }).join(',') === 'basic-turn,capability-probe',
    '（反例）live 声明与候选无交集时必须退回全部候选，不得产出空正式集',
  );
  // coverage:'extra' 真机探针（question-background）不得自动晋 formal：
  // 它可以被录、被存档，但只有显式 --formal-scenarios 才能进认证台账。
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'question-background']),
      liveLedgerScenarios: undefined,
      extraScenarios: ['question-background'],
    }).join(',') === 'basic-turn',
    'coverage:extra 探针不得自动进正式认证集',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'question-background']),
      liveLedgerScenarios: new Set(['basic-turn', 'question-background']),
      extraScenarios: [...EXTRA_COVERAGE_SCENARIOS],
    }).join(',') === 'basic-turn',
    'live 台账里混入探针时也不得自动重登为正式场景',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['question-background']),
      extraScenarios: [...EXTRA_COVERAGE_SCENARIOS],
    }).length === 0,
    '只有 extra 探针时候选集应为空（调用方必须显式 --formal-scenarios）',
  );
  assert(
    EXTRA_COVERAGE_SCENARIOS.has('question-background'),
    'question-background 必须由录制器定义标记 coverage:extra',
  );
  assert(
    EXTRA_COVERAGE_SCENARIOS.has('capability-probe'),
    'capability-probe 必须由 capabilityProbe:true 归入辅助证据（不得自动晋 formal）',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'capability-probe']),
      liveLedgerScenarios: undefined,
      extraScenarios: [...EXTRA_COVERAGE_SCENARIOS],
    }).join(',') === 'basic-turn',
    '首次晋级（无 live 台账）也必须排除 capability-probe，不得把它烤成正式认证场景',
  );
  assert(
    deriveFormalScenarios({
      candidateNames: new Set(['basic-turn', 'capability-probe']),
      liveLedgerScenarios: undefined,
      explicit: ['capability-probe'],
      extraScenarios: [...EXTRA_COVERAGE_SCENARIOS],
    }).join(',') === 'capability-probe',
    '显式 --formal-scenarios 仍可正式化辅助探针（唯一合法晋级通道）',
  );
  assert(
    !scenariosFor('kimi').includes('question-background'),
    'extra 探针不得进入 doctor 必需清单（否则矩阵/覆盖会要求真机夹具）',
  );
  assert(
    (SCENARIO_PROBES.kimi ?? []).includes('question-background'),
    'engine-scenario-extras.json#probes 未登记 kimi/question-background',
  );
  assert(
    parseArgs(['--engine', 'kimi', '--scenarios', 'question-background']).scenarios.includes(
      'question-background',
    ),
    '--scenarios 应能显式点名运行 extra 探针',
  );

  const preserved = preservedAuxiliaryScenarios({
    candidateNames: new Set(['basic-turn']),
    declaredInLiveLedger: new Set(['basic-turn', 'shell']),
    liveScenarios: ['basic-turn', 'capability-probe', 'question', 'shell'],
    auxiliary: new Set(['capability-probe', 'question', 'shell']),
  });
  assert(
    preserved.join(',') === 'capability-probe,question',
    `辅助探针保留名单只应剔除候选与 live 声明，实际 ${preserved.join(',')}`,
  );
  const shadowedBySuperseded = preservedAuxiliaryScenarios({
    candidateNames: new Set(['basic-turn']),
    declaredInLiveLedger: new Set(['basic-turn', 'shell', 'capability-probe']),
    liveScenarios: ['basic-turn', 'capability-probe', 'question', 'shell'],
    auxiliary: new Set(['capability-probe', 'question', 'shell']),
  });
  assert(
    shadowedBySuperseded.join(',') === 'question',
    '（反例）被声明的辅助场景必须从保留名单剔除 —— 若把 superseded 条目也传进来，这就是 pi 丢证据的形态',
  );
  bad = false;
  try {
    parseArgs(['--engine', 'claude', '--include-slow', '--exclude-slow']);
  } catch (err) {
    bad = /互斥/.test(err instanceof Error ? err.message : String(err));
  }
  assert(bad, '--include-slow 与 --exclude-slow 必须互斥');
  assert(
    parseArgs(['--engine', 'pi', '--scenarios', 'basic-turn']).scenarios.join(',') === 'basic-turn',
    'T2 显式场景应原样保留',
  );
  bad = false;
  try {
    assertInferredScenarios('ghost', []);
  } catch (err) {
    bad = /还没有任何真机录制夹具/.test(err instanceof Error ? err.message : String(err));
  }
  assert(bad, 'T2 引擎没有任何 recorded 夹具时必须拒绝并提示先录');
  assert(
    DOCTOR_T2_ENGINES.every((engine) => !DOCTOR_ENGINES.includes(engine)),
    'T2 名单不得混进 T1 常备名单',
  );

  // --repeat 边界：0 / 6 / 非整数都必须拒绝；2 合法。
  assert(parseArgs(['--engine', 'kimi', '--repeat', '2']).repeat === 2, '--repeat 2 解析失败');
  for (const invalid of ['0', '6', '1.5', 'x']) {
    bad = false;
    try {
      parseArgs(['--engine', 'kimi', '--repeat', invalid]);
    } catch {
      bad = true;
    }
    assert(bad, `--repeat ${invalid} 必须拒绝`);
  }

  // --promote 来源纪律：显式 --engine-version = flag，必须拒绝；--write 不能单独用。
  bad = false;
  try {
    parseArgs(['--engine', 'kimi', '--promote', '--engine-version', '9.9.9']);
  } catch {
    bad = true;
  }
  assert(bad, '--promote 与 --engine-version 同用必须拒绝');
  bad = false;
  try {
    parseArgs(['--engine', 'kimi', '--write']);
  } catch {
    bad = true;
  }
  assert(bad, '--write 单独使用必须拒绝');

  const markdown = formatDoctorMarkdown({
    engine: 'kimi',
    candidate: '/opt/kimi/bin',
    generatedAt: '2026-01-01T00:00:00.000Z',
    outDir: '/tmp/doctor',
    ok: false,
    diffChanged: true,
    scenarios: [
      {
        scenario: 'basic-turn',
        status: 'recorded',
        engineVersion: '2.6.0',
        protocolGen: 'kimi.kap.wire.v2',
        diff: { summary: { added: 1, removed: 0, 'type-changed': 0, moved: 0 }, frames: [{ label: 'x', changes: [] }] },
      },
      { scenario: 'edit', status: 'failed', stderr: 'boom' },
    ],
  });
  // 覆盖盘面：blocked 行必须带原因 + 第一行解锁命令；n/a 只给原因（不许出现「解锁」）。
  const coverageMarkdown = formatDoctorMarkdown({
    engine: 'kimi',
    candidate: '/opt/kimi/bin',
    generatedAt: '2026-01-01T00:00:00.000Z',
    outDir: '/tmp/doctor',
    ok: true,
    diffChanged: false,
    scenarios: [],
    coverage: {
      covered: 1,
      extra: 0,
      legacy: 0,
      plannedScenarios: 0,
      nA: 1,
      blocked: 1,
      notRecordableScenarios: 0,
      driftEngines: 0,
      missing: 0,
      rows: 2,
      blockedCells: [
        { engine: 'opencode', scenario: 'basic-turn', reason: '缺凭据', unblock: 'opencode auth login\nnode x' },
      ],
      naCells: [{ engine: 'omp', scenario: 'compact', reason: '引擎 noop' }],
    },
  });
  const explicitSource = formatDoctorMarkdown({
    engine: 'pi',
    candidate: undefined,
    generatedAt: 't',
    outDir: '/tmp/doctor',
    ok: true,
    diffChanged: false,
    scenarioSource: 'explicit',
    scenarios: [],
  });
  assert(explicitSource.includes('场景来源：显式指定'), '显式场景来源未体现');
  const autoSource = formatDoctorMarkdown({
    engine: 'pi',
    candidate: undefined,
    generatedAt: 't',
    outDir: '/tmp/doctor',
    ok: true,
    diffChanged: false,
    scenarioSource: 'recorded-fixtures',
    scenarios: [],
  });
  assert(autoSource.includes('场景来源：已录制夹具（自动推断）'), 'T2 推断来源未体现');
  assert(
    parseArgs(['--engine', 'pi']).scenarioSource === 'recorded-fixtures',
    'T2 默认来源应为 recorded-fixtures',
  );
  assert(parseArgs(['--engine', 'kimi']).scenarioSource === 't1-defaults', 'T1 默认来源应为 t1-defaults');
  assert(
    parseArgs(['--engine', 'pi', '--scenarios', 'basic-turn']).scenarioSource === 'explicit',
    '显式场景来源应为 explicit',
  );

  assert(coverageMarkdown.includes('未覆盖·blocked：opencode/basic-turn'), 'blocked 未覆盖行缺失');
  assert(coverageMarkdown.includes('解锁：opencode auth login'), 'blocked 解锁命令未体现');
  assert(coverageMarkdown.includes('未覆盖·n/a：omp/compact'), 'n/a 未覆盖行缺失');
  assert(!coverageMarkdown.includes('解锁：引擎 noop'), 'n/a 行不该带解锁命令');

  assert(markdown.includes('存在录制失败场景'), '失败结论未体现');
  assert(markdown.includes('2.6.0'), '版本未体现');
  assert(markdown.includes('编辑') === false, '不应出现未定义场景');

  // 引擎清单 / 场景清单存在性守卫：doctor 能体检的引擎必须与认证清单一致，
  // 声明的每个场景都必须在对应引擎的录制目录里真实存在 —— 否则「体检通过」
  // 可能只是 doctor 自己没有覆盖到某个已认证引擎/场景（静默漏检）。
  const certSource = readFileSync(join(ROOT, 'src/shared/engineCertification.ts'), 'utf8');
  const certified = [...certSource.matchAll(/^\s{2}([a-z]+):\s*\[/gmu)].map((match) => match[1]);
  assert(certified.length > 0, '认证清单解析为空（doctor 引擎清单无从核对）');
  // 单向包含：doctor 能体检的引擎必须都已进入认证清单（否则「doctor 通过」只是
  // 一个不在认证体系里的孤立结论）。**反向不成立**：doctor 是 T1 操作工具名单，
  // 认证是证据结论 —— T2 引擎（opencode / pi）可以有 probe 认证与回放证据，
  // 却没有 doctor 常备名单所需的全部场景夹具（2026-11-12 实测：pi 1.5.2 已认证，
  // 现场证据只有 6 个场景，doctor 默认 10 场景必然缺 question/approval/subagent）。
  // 认证证据的完整性由 engineCertification.snapshots 按**台账声明的场景**单独校验。
  for (const engine of DOCTOR_ENGINES) {
    assert(certified.includes(engine), `doctor 引擎 ${engine} 不在认证清单里`);
  }
  for (const engine of DOCTOR_ENGINES) {
    for (const scenario of scenariosFor(engine)) {
      assert(
        existsSync(join(SNAPSHOTS, engine, scenario, 'snapshot.json')),
        `doctor 场景缺少基线夹具：${engine}/${scenario}`,
      );
    }
  }

  // 浅跑 runDoctor（注入 fake spawn，不触发真实 CLI）：只验证「录制→报告」管线
  // 能跑通并落盘，参数/渲染以外的接线错误（路径、写盘、报告结构）当场能红。
  const tempDir = mkdtempSync(join(tmpdir(), 'cs-engine-doctor-selftest-'));
  try {
    const statusReports = join(tempDir, 'status-reports');
    for (const [name, generatedAt] of [
      ['antigravity-z-old', '2026-01-01T00:00:00.000Z'],
      ['antigravity-a-new', '2026-01-02T00:00:00.000Z'],
    ]) {
      const dir = join(statusReports, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'report.json'), JSON.stringify({ generatedAt, ok: true, scenarios: [] }));
    }
    // 后续补充跑的那份评估报告必须**声明它讲的是哪个版本**（真实报告由
    // `evaluation.candidateMeta.engineVersions` 带上）；否则无法区分「重新评估当前 live
    // 版本」与「一个新候选」，状态机只能保守地选最新。
    writeFileSync(
      join(statusReports, 'antigravity-a-new', 'report.json'),
      JSON.stringify({
        generatedAt: '2026-01-02T00:00:00.000Z',
        ok: true,
        scenarios: [],
        evaluation: { verdict: 'PASS', candidateMeta: { engineVersions: ['9.9.9'] } },
      }),
    );
    const statusCertification = join(tempDir, 'status-certification.ts');
    writeFileSync(
      statusCertification,
      "export const ENGINE_CERTIFIED_VERSIONS = {\n  antigravity: [],\n};\n" +
        "export const ENGINE_PROBATION_VERSIONS = {\n  antigravity: ['9.9.9'],\n};\n",
    );
    const latestStatus = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: statusReports,
      certificationPath: statusCertification,
      ledgerPath: join(tempDir, 'missing-ledger.json'),
    });
    assert(
      latestStatus.engines[0]?.latestDoctor?.dir === join(statusReports, 'antigravity-a-new'),
      '状态报告必须按 generatedAt 选最新，不得按目录名误选陈旧方差报告',
    );
    assert(
      latestStatus.engines[0]?.certifiedVersions.includes('9.9.9'),
      '状态清单必须展示 probation 版本，不得把观察期误报为未进入清单',
    );

    // 晋级成功后再跑一次 --evaluate 会产出一份不带 promotion 的更新报告；状态机不得
    // 因此从 PROMOTED 倒退（live 台账才是权威）。反例：有 promotion 的旧报告 + 更新的
    // 评估报告 → 仍应选那份**已写入且版本与 live 一致**的报告。
    const liveLedgerPath = join(tempDir, 'status-ledger.json');
    writeFileSync(
      liveLedgerPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            engine: 'antigravity',
            version: '9.9.9',
            scenarios: ['basic-turn'],
            evidenceSha256: '0'.repeat(64),
            engineVersionSource: 'probe',
            evidenceStatus: 'live',
          },
        ],
      }),
    );
    const promoteDir = join(statusReports, 'antigravity-c-promote');
    mkdirSync(promoteDir, { recursive: true });
    writeFileSync(
      join(promoteDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-01-01T12:00:00.000Z',
        ok: true,
        scenarios: [],
        promotion: { written: true, version: '9.9.9' },
      }),
    );
    const afterPromote = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: statusReports,
      certificationPath: statusCertification,
      ledgerPath: liveLedgerPath,
    });
    assert(
      afterPromote.engines[0]?.latestDoctor?.dir === promoteDir,
      '晋级后补跑的 --evaluate 不得把状态机从 PROMOTED 倒退（应选已写入且版本=live 的报告）',
    );
    const mismatchedLedgerPath = join(tempDir, 'status-ledger-mismatch.json');
    writeFileSync(
      mismatchedLedgerPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            engine: 'antigravity',
            version: '9.9.8',
            scenarios: ['basic-turn'],
            evidenceSha256: '0'.repeat(64),
            engineVersionSource: 'probe',
            evidenceStatus: 'live',
          },
        ],
      }),
    );
    const versionMismatch = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: statusReports,
      certificationPath: statusCertification,
      ledgerPath: mismatchedLedgerPath,
    });
    assert(
      versionMismatch.engines[0]?.latestDoctor?.dir === join(statusReports, 'antigravity-a-new'),
      '（反例）版本不符的旧晋级报告不得冒充当前进度：应退回最新报告',
    );

    // 反向反例：晋级之后又出现了**另一个版本**的候选（如 9.9.10 已录但未晋级）。
    // 此时 live 台账仍是 9.9.9，绝不能因为「有已写入的 9.9.9 报告」就把新候选藏起来；
    // 必须用最新报告，让状态机如实指向待晋级的新版本。
    const nextCandidateDir = join(statusReports, 'antigravity-d-next');
    mkdirSync(nextCandidateDir, { recursive: true });
    writeFileSync(
      join(nextCandidateDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-01-03T00:00:00.000Z',
        ok: true,
        verdict: 'CLEAN',
        scenarios: [{ scenario: 'basic-turn', status: 'recorded', engineVersion: '9.9.10' }],
        evaluation: { verdict: 'PASS', candidateMeta: { engineVersions: ['9.9.10'] } },
      }),
    );
    const pendingNextVersion = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: statusReports,
      certificationPath: statusCertification,
      ledgerPath: liveLedgerPath,
    });
    assert(
      pendingNextVersion.engines[0]?.latestDoctor?.dir === nextCandidateDir,
      '（反例）出现了新版本候选时不得被「已晋级版本」的报告遮蔽（否则状态机报 PROMOTED 而新候选失踪）',
    );

    // 反例：晋级后补跑的 live 版本复验**失败**（ok:false）。这种报告必须自己上台 ——
    // 否则「复验发现坏了」会被更早的 PROMOTED 报告盖住，报出假绿。
    const failedRecheckDir = join(statusReports, 'antigravity-e-failed');
    mkdirSync(failedRecheckDir, { recursive: true });
    writeFileSync(
      join(failedRecheckDir, 'report.json'),
      JSON.stringify({
        generatedAt: '2026-01-04T00:00:00.000Z',
        ok: false,
        verdict: 'BLOCKING',
        scenarios: [],
        evaluation: { verdict: 'REVIEW', candidateMeta: { engineVersions: ['9.9.9'] } },
      }),
    );
    const failedRecheck = getUpgradeStatus({
      engine: 'antigravity',
      doctorDirRoot: statusReports,
      certificationPath: statusCertification,
      ledgerPath: liveLedgerPath,
    });
    assert(
      failedRecheck.engines[0]?.latestDoctor?.dir === failedRecheckDir,
      '（反例）live 版本的复验失败报告不得被旧晋级报告遮蔽（会报出假 PROMOTED）',
    );
    // 反例 d) 强化：live 版本的复验报告 ok:false 不得报 PROMOTED/CERTIFIED/PROMOTED_PROBATION
    assert(
      failedRecheck.engines[0]?.stage === 'RECORD_FAILED' &&
        !['PROMOTED', 'CERTIFIED', 'PROMOTED_PROBATION'].includes(failedRecheck.engines[0]?.stage),
      `（反例 d）live 复验 ok:false 不得报 PROMOTED/CERTIFIED（实际=${String(failedRecheck.engines[0]?.stage)}）`,
    );
    // 反例 c) 强化：出现显式候选（≠ live）且 eval=PASS → 阶段必须是 pending（EVALUATED_READY_FOR_PROMOTE），不得 PROMOTED
    assert(
      pendingNextVersion.engines[0]?.stage === 'EVALUATED_READY_FOR_PROMOTE',
      `（反例 c）显式新候选 eval=PASS 必须为 EVALUATED_READY_FOR_PROMOTE（实际=${String(pendingNextVersion.engines[0]?.stage)}）`,
    );
    // 反例 a) doctorDirRoot 为空目录 + live 台账 1.6.0 + probation 清单 → 阶段必须是 PROMOTED_PROBATION（不得 IDLE）
    const emptyDoctorDir = join(tempDir, 'empty-doctor-dir');
    mkdirSync(emptyDoctorDir, { recursive: true });
    const piLedgerPath = join(tempDir, 'pi-ledger.json');
    const piProbCertPath = join(tempDir, 'pi-prob-cert.ts');
    writeFileSync(
      piLedgerPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            engine: 'pi',
            version: '1.6.0',
            scenarios: ['basic-turn'],
            evidenceSha256: '0'.repeat(64),
            engineVersionSource: 'probe',
            evidenceStatus: 'live',
            certificationState: 'probation',
          },
        ],
      }),
    );
    writeFileSync(
      piProbCertPath,
      "export const ENGINE_CERTIFIED_VERSIONS = {\n  pi: [],\n};\nexport const ENGINE_PROBATION_VERSIONS = {\n  pi: ['1.6.0'],\n};\n",
    );
    const piProbStatus = getUpgradeStatus({
      engine: 'pi',
      doctorDirRoot: emptyDoctorDir,
      ledgerPath: piLedgerPath,
      certificationPath: piProbCertPath,
    });
    assert(
      piProbStatus.engines[0]?.stage === 'PROMOTED_PROBATION',
      `（反例 a）空目录 + live 1.6.0 + probation 必须为 PROMOTED_PROBATION（实际=${String(piProbStatus.engines[0]?.stage)}）`,
    );
    // 反例 b) 同上但清单里是 certified → CERTIFIED
    const piCertPath = join(tempDir, 'pi-cert.ts');
    const piCertLedgerPath = join(tempDir, 'pi-cert-ledger.json');
    writeFileSync(
      piCertLedgerPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            engine: 'pi',
            version: '1.6.0',
            scenarios: ['basic-turn'],
            evidenceSha256: '0'.repeat(64),
            engineVersionSource: 'probe',
            evidenceStatus: 'live',
            certificationState: 'certified',
          },
        ],
      }),
    );
    writeFileSync(
      piCertPath,
      "export const ENGINE_CERTIFIED_VERSIONS = {\n  pi: ['1.6.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n",
    );
    const piCertStatus = getUpgradeStatus({
      engine: 'pi',
      doctorDirRoot: emptyDoctorDir,
      ledgerPath: piCertLedgerPath,
      certificationPath: piCertPath,
    });
    assert(
      piCertStatus.engines[0]?.stage === 'CERTIFIED',
      `（反例 b）空目录 + live 1.6.0 + certified 必须为 CERTIFIED（实际=${String(piCertStatus.engines[0]?.stage)}）`,
    );
    // 反例 e) live 条目 engineVersionSource='legacy-unknown' → PROMOTED_UNVERIFIED；无 live 条目 → NOT_RECORDED
    const legacyLedgerPath = join(tempDir, 'legacy-ledger.json');
    writeFileSync(
      legacyLedgerPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            engine: 'dsh',
            version: '0.1.7-rc.2',
            scenarios: ['basic-turn'],
            evidenceSha256: '0'.repeat(64),
            engineVersionSource: 'legacy-unknown',
            evidenceStatus: 'live',
          },
        ],
      }),
    );
    const legacyStatus = getUpgradeStatus({
      engine: 'dsh',
      doctorDirRoot: emptyDoctorDir,
      ledgerPath: legacyLedgerPath,
      certificationPath: piCertPath,
    });
    assert(
      legacyStatus.engines[0]?.stage === 'PROMOTED_UNVERIFIED',
      `（反例 e）legacy-unknown live 条目必须为 PROMOTED_UNVERIFIED（实际=${String(legacyStatus.engines[0]?.stage)}）`,
    );
    assert(
      deriveStage({
        liveEntry: {
          engine: 'dsh',
          version: '0.2.2-rc.5',
          engineVersionSource: 'probe',
          evidenceStatus: 'superseded',
        },
        certifiedVersions: ['0.2.2-rc.5'],
        probationVersions: [],
      }) === 'PROMOTED_UNVERIFIED',
      '（反例 e）evidenceStatus !== live 必须为 PROMOTED_UNVERIFIED',
    );
    assert(
      deriveStage({ liveEntry: undefined, certifiedVersions: [], probationVersions: [] }) === 'NOT_RECORDED',
      '无 live 条目必须为 NOT_RECORDED',
    );
    // 禁止读 scenarios[].engineVersion 判候选版本（omp 19.0.1+18.22.0 / agy 1.5.14+1.5.12 辅助探针防误判）
    assert(
      deriveStage({
        liveEntry: {
          engine: 'omp',
          version: '19.0.1',
          engineVersionSource: 'probe',
          evidenceStatus: 'live',
          certificationState: 'certified',
        },
        certifiedVersions: ['19.0.1'],
        probationVersions: [],
        pendingReport: {
          ok: true,
          verdict: 'CLEAN',
          scenarios: [
            { scenario: 'basic-turn', engineVersion: '19.0.1' },
            { scenario: 'capability-probe', engineVersion: '18.22.0' },
          ],
          evaluation: { verdict: 'PASS', candidateMeta: { engineVersions: ['19.0.1'] } },
        },
      }) === 'CERTIFIED',
      'scenarios[] 混入旧版辅助探针不得误判为 pending 候选',
    );
    // 已写入晋级事务且接受过结构差异（promotion.written=true + diffBlocking=true）不得误报复验异常
    assert(
      deriveStage({
        liveEntry: {
          engine: 'dsh',
          version: '0.2.2-rc.5',
          engineVersionSource: 'probe',
          evidenceStatus: 'live',
          certificationState: 'certified',
        },
        certifiedVersions: ['0.2.2-rc.5'],
        probationVersions: [],
        pendingReport: {
          ok: true,
          verdict: 'BLOCKING',
          diffBlocking: true,
          inconclusive: false,
          evaluation: { verdict: 'REVIEW', candidateMeta: { engineVersions: ['0.2.2-rc.5'] } },
          promotion: { written: true, version: '0.2.2-rc.5' },
        },
      }) === 'CERTIFIED',
      '已写入的 live 晋级报告（含已审阅 diffBlocking）不得误报为复验异常',
    );
    // 反例 f) 删除 .dev 目录（doctorDirRoot 不存在）后 --status 仍给出正确阶段与可执行下一步命令
    const deletedDotDevStatus = getUpgradeStatus({
      doctorDirRoot: join(tempDir, 'nonexistent-dot-dev', 'engine-doctor'),
    });
    assert(deletedDotDevStatus.engines.length === 8, '（反例 f）无 .dev 时必须覆盖全部 8 引擎');
    for (const item of deletedDotDevStatus.engines) {
      assert(item.latestDoctor === null, `（反例 f）无 .dev 时 ${item.engine} 的 latestDoctor 必须为 null`);
      assert(
        item.stage !== 'IDLE' &&
          ['CERTIFIED', 'PROMOTED_PROBATION', 'PROMOTED_UNVERIFIED', 'NOT_RECORDED'].includes(item.stage),
        `（反例 f）无 .dev 时 ${item.engine} 阶段非法：${String(item.stage)}`,
      );
      assert(
        typeof item.nextCommand === 'string' &&
          item.nextCommand.startsWith('node ') &&
          !item.nextCommand.includes('.dev'),
        `（反例 f）${item.engine} 下一步命令必须可执行且不依赖 .dev：${String(item.nextCommand)}`,
      );
      const tokens = item.nextCommand.split(/\s+/);
      assert(existsSync(resolve(ROOT, tokens[1])), `（反例 f）命令目标脚本不存在：${tokens[1]}`);
      if (tokens[1] === 'scripts/engine-doctor.mjs') {
        parseArgs(tokens.slice(2));
      }
    }

    const fakeSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'snapshot.json'),
        `${JSON.stringify({ engineVersion: '0.0.0-selftest', protocolGen: 'selftest.v1' })}\n`,
      );
      writeFileSync(join(output, 'wire.jsonl'), '');
      return { status: 0, stdout: '', stderr: '' };
    };
    const report = runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: tempDir, timeoutSec: 1 },
      { spawnSync: fakeSpawn, varianceCachePath: join(tempDir, '_variance-cache.json'), log: () => {} },
    );
    assert(report.ok === true, '浅跑 runDoctor：fake spawn 成功时报告应为 ok');
    assert(report.scenarios.length === 1, '浅跑 runDoctor：场景数不符');
    assert(report.scenarios[0].engineVersion === '0.0.0-selftest', '浅跑 runDoctor：未读取录制元数据');
    // 结构差异必须真的进报告：空 wire.jsonl 对已有基线必然有差异；若 diffChanged
    // 恒 false，doctor 的「审阅差异」步骤就是摆设。
    assert(report.scenarios[0].diff !== undefined, '浅跑 runDoctor：未生成结构差异');
    assert(
      Array.isArray(report.scenarios[0].diff?.frames) && report.scenarios[0].diff.frames.length > 0,
      '浅跑 runDoctor：结构差异为空（基线对比未生效）',
    );
    assert(report.diffChanged === true, '浅跑 runDoctor：diffChanged 未置 true');
    const shallowMarkdown = formatDoctorMarkdown(report);
    assert(
      shallowMarkdown.includes('basic-turn 结构差异'),
      '浅跑 runDoctor：markdown 未包含结构差异章节',
    );
    assert(
      readFileSync(join(tempDir, 'report.md'), 'utf8').includes('basic-turn 结构差异'),
      '浅跑 runDoctor：落盘 report.md 未包含结构差异章节',
    );
    assert(existsSync(join(tempDir, 'report.json')), '浅跑 runDoctor：report.json 未落盘');
    assert(existsSync(join(tempDir, 'report.md')), '浅跑 runDoctor：report.md 未落盘');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // 以下为 --repeat / --evaluate / --promote 的反例与接线自检：全部合成夹具，
  // 不 spawn 真实引擎、不写 test/snapshots/**。
  const featureDir = mkdtempSync(join(tmpdir(), 'cs-engine-doctor-features-'));
  try {
    const fixtureWire = (extra = false) =>
      `${JSON.stringify({
        channel: 'ws',
        direction: 'in',
        payload: { type: 'turn.started', n: 1, ...(extra ? { extra: true } : {}) },
      })}\n`;
    const writeMeta = (output, overrides = {}) => {
      writeFileSync(
        join(output, 'snapshot.json'),
        `${JSON.stringify({
          description: 'doctor feature selftest',
          engineVersion: '2.0.0',
          engineVersionSource: 'probe',
          protocolGen: 'selftest.v1',
          source: 'recorded',
          normalizer: 'demo',
          driverType: 'adapter',
          recordedAt: '2026-11-12T00:00:00.000Z',
          configProfile: 'probe-default',
          ...overrides,
        })}\n`,
      );
    };
    const baselineRoot = join(featureDir, 'baseline');
    mkdirSync(join(baselineRoot, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(baselineRoot, 'kimi', 'basic-turn', 'wire.jsonl'), fixtureWire(false));
    writeFileSync(
      join(baselineRoot, 'kimi', 'basic-turn', 'snapshot.json'),
      `${JSON.stringify({ engineVersion: '1.0.0', protocolGen: 'selftest.v1', source: 'recorded', normalizer: 'demo', driverType: 'adapter' })}\n`,
    );

    // --repeat 2：第二次多加一个字段 → 方差 1；基线与 run1 一致（差异 0）→ INCONCLUSIVE。
    const repeatOut = join(featureDir, 'repeat-out');
    const repeatSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      const second = String(output).includes('repeat-2');
      writeFileSync(join(output, 'wire.jsonl'), fixtureWire(second));
      writeMeta(output);
      return { status: 0, stdout: '', stderr: '' };
    };
    const repeatReport = runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: repeatOut, timeoutSec: 1, repeat: 2 },
      { spawnSync: repeatSpawn, snapshotsRoot: baselineRoot, log: () => {} },
    );
    assert(repeatReport.scenarios[0].repeats.length === 2, '--repeat 2：必须录两次');
    assert(
      repeatReport.scenarios[0].repeats[1].output.includes('repeat-2'),
      '--repeat 2：第二次必须写进 repeat-2/',
    );
    assert(
      (repeatReport.scenarios[0].variance?.summary?.structural ?? 0) > 0,
      '--repeat 2：方差必须反映 run1 vs run2 的结构变化',
    );
    assert(repeatReport.inconclusive === true, '方差 ≥ 基线差异时必须标 INCONCLUSIVE');
    assert(repeatReport.verdict === 'INCONCLUSIVE', '机读 verdict 必须为 INCONCLUSIVE');
    const repeatMarkdown = formatDoctorMarkdown(repeatReport);
    assert(repeatMarkdown.includes('方差'), '报告表格缺少方差列');
    assert(repeatMarkdown.includes('INCONCLUSIVE'), '报告未体现 INCONCLUSIVE');

    // --promote：flag 来源必须拒绝（--engine-version 未显式传，但元数据被写成 flag）。
    const flagOut = join(featureDir, 'flag-out');
    const flagSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'wire.jsonl'), fixtureWire(false));
      writeMeta(output, { engineVersionSource: 'flag' });
      return { status: 0, stdout: '', stderr: '' };
    };
    bad = false;
    try {
      runDoctor(
        { engine: 'kimi', scenarios: ['basic-turn'], out: flagOut, timeoutSec: 1, promote: true },
        { spawnSync: flagSpawn, snapshotsRoot: baselineRoot, log: () => {} },
      );
    } catch (err) {
      bad = /probe|flag/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--promote 必须拒绝 flag 来源的录制');

    // --promote（dry-run）：probe 来源时打印迁移计划，且绝不写 live / 台账。
    const promoteOut = join(featureDir, 'promote-out');
    const probeSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'wire.jsonl'), fixtureWire(false));
      writeMeta(output);
      return { status: 0, stdout: '', stderr: '' };
    };
    // 探针模型的默认来源：显式 --model-id 优先；否则沿用**基线夹具自报的 modelId**
    // （多数引擎默认档走自身 auth，本机凭据在 provider 配置里 → 不指定必 401）。
    const seenModelArgs = [];
    const modelProbeSpawn = (command, argv) => {
      seenModelArgs.push(argv.includes('--model-id') ? argv[argv.indexOf('--model-id') + 1] : undefined);
      return probeSpawn(command, argv);
    };
    // 基线目录形态是 <root>/<engine>/<scenario>（与真实 test/snapshots 一致）。
    const modelBaseline = join(featureDir, 'model-baseline');
    mkdirSync(join(modelBaseline, 'demo', 'turn'), { recursive: true });
    writeMeta(join(modelBaseline, 'demo', 'turn'), { modelId: 'baseline/recorded-model' });
    runDoctor(
      { engine: 'demo', scenarios: ['turn'], out: join(featureDir, 'model-probe-1'), timeoutSec: 1 },
      { spawnSync: modelProbeSpawn, snapshotsRoot: modelBaseline, log: () => {} },
    );
    assert(
      seenModelArgs[0] === 'baseline/recorded-model',
      `未显式指定模型时必须沿用基线夹具的 modelId（实际 ${String(seenModelArgs[0])}）`,
    );
    // --retry：上游瞬态失败（503 / 流断开）按 E_RECORD_FAILED 抛，必须能透传给 recorder 自动重跑；
    // 不传时不得凭空加参数（否则会把本来没失败的场景也重录一遍，白烧 token 且掩盖真实失败率）。
    {
      const seenRetry = [];
      const retryProbeSpawn = (command, argv) => {
        seenRetry.push(argv.includes('--retry') ? argv[argv.indexOf('--retry') + 1] : undefined);
        return probeSpawn(command, argv);
      };
      runDoctor(
        {
          engine: 'demo',
          scenarios: ['turn'],
          out: join(featureDir, 'retry-on'),
          timeoutSec: 1,
          retry: 2,
        },
        { spawnSync: retryProbeSpawn, snapshotsRoot: modelBaseline, log: () => {} },
      );
      assert(seenRetry[0] === '2', `--retry 未透传给 recorder（实际 ${String(seenRetry[0])}）`);
      runDoctor(
        { engine: 'demo', scenarios: ['turn'], out: join(featureDir, 'retry-off'), timeoutSec: 1 },
        { spawnSync: retryProbeSpawn, snapshotsRoot: modelBaseline, log: () => {} },
      );
      assert(
        seenRetry[1] === undefined,
        `未指定 --retry 时不得凭空加参数（实际 ${String(seenRetry[1])}）`,
      );
      let badRetry = false;
      try {
        parseArgs(['--engine', 'demo', '--retry', '9']);
      } catch (err) {
        badRetry = /--retry/.test(err instanceof Error ? err.message : String(err));
      }
      assert(badRetry, '--retry 越界必须拒绝');
    }
    seenModelArgs.length = 0;
    runDoctor(
      {
        engine: 'demo',
        scenarios: ['turn'],
        modelId: 'flag/explicit-model',
        out: join(featureDir, 'model-probe-2'),
        timeoutSec: 1,
      },
      { spawnSync: modelProbeSpawn, snapshotsRoot: modelBaseline, log: () => {} },
    );
    assert(seenModelArgs[0] === 'flag/explicit-model', '显式 --model-id 必须优先于基线模型');
    // 基线没有 modelId（dsh 等不给）→ 不传该参数，绝不编造模型名。
    seenModelArgs.length = 0;
    const noModelBaseline = join(featureDir, 'no-model-baseline');
    mkdirSync(join(noModelBaseline, 'demo', 'turn'), { recursive: true });
    writeMeta(join(noModelBaseline, 'demo', 'turn'));
    runDoctor(
      { engine: 'demo', scenarios: ['turn'], out: join(featureDir, 'model-probe-3'), timeoutSec: 1 },
      { spawnSync: modelProbeSpawn, snapshotsRoot: noModelBaseline, log: () => {} },
    );
    assert(seenModelArgs[0] === undefined, '基线无 modelId 时不得编造 --model-id');
    const liveSnapshotBefore = readFileSync(
      join(baselineRoot, 'kimi', 'basic-turn', 'snapshot.json'),
      'utf8',
    );
    const passEval = (evalArgs, _evalIo, verdictOverride = 'PASS') => {
      const eng = evalArgs.engine;
      const scens = readdirSync(join(evalArgs.from, eng), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      const metas = scens.map((s) => JSON.parse(readFileSync(join(evalArgs.from, eng, s, 'snapshot.json'), 'utf8')));
      return {
        overall: { verdict: verdictOverride },
        candidateMeta: {
          engineVersions: [...new Set(metas.map((m) => m.engineVersion).filter(Boolean))].sort(),
          engineVersionSources: [...new Set(metas.map((m) => m.engineVersionSource).filter(Boolean))].sort(),
          modelIds: [...new Set(metas.map((m) => m.modelId).filter(Boolean))].sort(),
          configProfiles: [...new Set(metas.map((m) => (typeof m.configProfile === 'string' ? m.configProfile : '')))].sort(),
          scenarios: scens,
          wireSha256: candidateInputSha256(eng, scens, evalArgs.from),
        },
        scenarios: scens.map((s) => ({
          scenario: s,
          drive: 'ok',
          structural: { skipped: false, verdict: verdictOverride === 'REVIEW' ? 'REVIEW' : 'CLEAN' },
        })),
      };
    };
    const fakeEvalSpawn = (_cmd, argv) => {
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
      return { status: 0, stdout: '', stderr: '' };
    };
    const fakeStage = ({ engine: stEngine, scenarios: stScenarios, stagedRoot }) => {
      for (const s of stScenarios) {
        writeFileSync(join(stagedRoot, stEngine, s, 'expected.json'), '{"staged":true}\n');
      }
      return { stagedRoot, scenarios: stScenarios.map((s) => ({ scenario: s, passed: 1 })) };
    };
    // 模拟真实 promote 的强制 staging：只复制 {wire,snapshot} → 调 stageExpected 重算
    // expected.json → 现场算三元 sha。自检口径是「doctor 不预算，promote 仍必须算」。
    const stagePromoteCandidate = (input) => {
      const promoteScenarios = readdirSync(join(input.candidateRoot, input.engine), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      const stagedRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-selftest-promote-stage-'));
      try {
        for (const scenario of promoteScenarios) {
          const target = join(stagedRoot, input.engine, scenario);
          mkdirSync(target, { recursive: true });
          for (const file of ['wire.jsonl', 'snapshot.json']) {
            cpSync(join(input.candidateRoot, input.engine, scenario, file), join(target, file));
          }
        }
        input.stageExpected({ engine: input.engine, scenarios: promoteScenarios, stagedRoot });
        for (const scenario of promoteScenarios) {
          assert(
            existsSync(join(stagedRoot, input.engine, scenario, 'expected.json')),
            'promote staging 重算后仍缺少 expected.json',
          );
        }
        return evidenceSha256(input.engine, promoteScenarios, stagedRoot);
      } finally {
        rmSync(stagedRoot, { recursive: true, force: true });
      }
    };

    const promoteReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: promoteOut,
        timeoutSec: 1,
        promote: true,
        write: false,
      },
      { spawnSync: probeSpawn, snapshotsRoot: baselineRoot, evaluate: passEval, log: () => {} },
    );
    assert(promoteReport.promotion?.dryRun === true, '--promote 默认必须 dry-run');
    assert(promoteReport.promotion?.written === false, '--promote 默认不得落盘');
    assert(promoteReport.promotion?.version === '2.0.0', '--promote 版本解析失败');
    assert(
      promoteReport.promotion?.archived?.[0]?.version === '1.0.0',
      '--promote 必须报告归档的旧版本',
    );
    assert(
      promoteReport.promotion?.manifestLine?.includes("kimi: ['2.0.0']"),
      '--promote 必须给出清单建议行',
    );
    assert(
      readFileSync(join(baselineRoot, 'kimi', 'basic-turn', 'snapshot.json'), 'utf8') ===
        liveSnapshotBefore,
      '--promote dry-run 不得改写 live 夹具',
    );
    const promoteMarkdown = formatDoctorMarkdown(promoteReport);
    assert(promoteMarkdown.includes('## 晋级（promote）'), '报告缺少晋级段');
    assert(promoteMarkdown.includes('dry-run'), '报告未标注 dry-run');

    // 负例：dry-run evaluate 或 BLOCKED / ERROR / 缺失场景 evaluate，在 --promote --write 时必须拒绝。
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-dryeval-refuse'),
          timeoutSec: 1,
          promote: true,
          write: true,
        },
        { spawnSync: probeSpawn, snapshotsRoot: baselineRoot, evaluateDryRun: true, log: () => {} },
      );
    } catch (err) {
      bad = /dry-run|语义评估/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--promote --write 拒绝 dry-run 语义评估');

    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-missing-eval-scenario'),
          timeoutSec: 1,
          promote: true,
          write: true,
        },
        {
          spawnSync: probeSpawn,
          snapshotsRoot: baselineRoot,
          evaluate: () => ({ overall: { verdict: 'PASS' }, scenarios: [] }),
          log: () => {},
        },
      );
    } catch (err) {
      bad = /缺少场景/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '语义评估缺少目标场景时必须拒绝晋级');

    // 负例：wire diff 解析失败（非法 JSON）必须 fail-closed，即使带 --accept-structural-change 也拒绝 --write。
    const corruptSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'wire.jsonl'), '{not-valid-json\n');
      writeMeta(output);
      writeFileSync(join(output, 'expected.json'), '{}\n');
      return { status: 0, stdout: '', stderr: '' };
    };
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'corrupt-wire-refuse'),
          timeoutSec: 1,
          promote: true,
          write: true,
          acceptStructuralChange: 'attempting bypass',
        },
        { spawnSync: corruptSpawn, snapshotsRoot: baselineRoot, evaluate: passEval, log: () => {} },
      );
    } catch (err) {
      bad = /fail-closed|解析失败/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, 'wire 解析失败必须 fail-closed（即使用 --accept-structural-change 也不放行）');

    // 负例：强制 --repeat 1 跳过差异场景方差校验时，--promote 必须拒绝。
    const diffDeterministicSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'wire.jsonl'),
        fixtureWire(true) + `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.step.completed', n: 1 } })}\n`,
      );
      writeMeta(output);
      writeFileSync(join(output, 'expected.json'), '{}\n');
      return { status: 0, stdout: '', stderr: '' };
    };
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'repeat1-unverified-refuse'),
          timeoutSec: 1,
          repeat: 1,
          repeatExplicit: true,
          promote: true,
        },
        { spawnSync: diffDeterministicSpawn, snapshotsRoot: baselineRoot, evaluate: passEval, log: () => {} },
      );
    } catch (err) {
      bad = /方差校验/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '强制 --repeat 1 且存在差异时 --promote 必须拒绝（消除单跑 fail-open）');

    // 正例：按需方差（默认 auto）在首次 CLEAN 时只录 1 次；在有差异且无缓存时自动录第 2 次并写入缓存，下次命中缓存只录 1 次。
    let cleanCalls = 0;
    runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: join(featureDir, 'ondemand-clean'), timeoutSec: 1 },
      {
        spawnSync: (cmd, argv) => { cleanCalls += 1; return probeSpawn(cmd, argv); },
        snapshotsRoot: baselineRoot,
        varianceCachePath: join(featureDir, 'vcache.json'),
        log: () => {},
      },
    );
    assert(cleanCalls === 1, `CLEAN 场景不应多录（实际 ${cleanCalls} 次）`);

    let diffCalls = 0;
    const onDemandCache = join(featureDir, 'vcache-diff.json');
    const diffAuto1 = runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: join(featureDir, 'ondemand-diff-1'), timeoutSec: 1 },
      {
        spawnSync: (cmd, argv) => { diffCalls += 1; return diffDeterministicSpawn(cmd, argv); },
        snapshotsRoot: baselineRoot,
        varianceCachePath: onDemandCache,
        codeRevision: { filesSha256: 'rev-a' },
        log: () => {},
      },
    );
    assert(diffCalls === 2 && diffAuto1.scenarios[0].autoRepeated === true, '有差异且无缓存必须自动触发第 2 次复录');
    diffCalls = 0;
    const diffAuto2 = runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: join(featureDir, 'ondemand-diff-2'), timeoutSec: 1 },
      {
        spawnSync: (cmd, argv) => { diffCalls += 1; return diffDeterministicSpawn(cmd, argv); },
        snapshotsRoot: baselineRoot,
        varianceCachePath: onDemandCache,
        codeRevision: { filesSha256: 'rev-a' },
        log: () => {},
      },
    );
    assert(diffCalls === 1 && diffAuto2.scenarios[0].varianceCacheHit === true, '命中方差缓存应跳过重复录制');

    // --promote --write：expected.json 的重算与三元 sha 必须由唯一写口 promote() 在它自己的
    // staging 里完成。doctor 外层不得预算、不得预传 sha —— 否则两次重算的非确定性会让
    // 「verdict.evidenceSha256 与候选证据不一致」成为必现故障（codex 0.171.0 事故）。
    let stageCalls = 0;
    let stageCallsBeforePromote;
    let shaComputedInPromote;
    let promoteCall;
    const writeReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-write-ok'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：kimi.totalDurationMs 仍暂未接入，thinkingTier 无新事件',
      },
      {
        spawnSync: probeSpawn,
        snapshotsRoot: baselineRoot,
        evaluate: passEval,
        stageExpected: (input) => {
          stageCalls += 1;
          return fakeStage(input);
        },
        evalSpawnSync: fakeEvalSpawn,
        log: () => {},
        promote: (input) => {
          promoteCall = input;
          stageCallsBeforePromote = stageCalls;
          shaComputedInPromote = stagePromoteCandidate(input);
          return {
            entry: { evidenceSha256: shaComputedInPromote },
            ledger: { entries: [{}] },
            archived: [],
            certificationUpdated: true,
            manifestLine: `  kimi: ['2.0.0'],`,
            nextSteps: [],
          };
        },
      },
    );
    assert(stageCallsBeforePromote === 0, 'doctor 外层不得预重算 expected.json（唯一重算点在 promote）');
    assert(stageCalls === 1, 'promote 必须调用 stageExpected 且只重算一次');
    assert(writeReport.promotion?.stagedExpected === true, '报告必须记录 stagedExpected=true（promote 成功即证明已重算）');
    assert(promoteCall !== undefined, '--promote --write 必须调用 promote()');
    assert(promoteCall.verdict.blocking.length === 0, 'verdict.blocking 必须为空');
    assert(promoteCall.verdict.engineVersionSource === 'probe', 'verdict 来源必须是 probe');
    assert(
      promoteCall.verdict.evidenceSha256 === undefined,
      'doctor 不得预传 verdict.evidenceSha256（必须由 promote 现场重算）',
    );
    assert(
      writeReport.promotion?.evidenceSha256 === shaComputedInPromote,
      'promotion.evidenceSha256 必须取 promote 返回的 entry.evidenceSha256',
    );
    assert(promoteCall.liveRoot === baselineRoot, 'promote 的 liveRoot 传错');
    assert(writeReport.promotion?.written === true, '--promote --write 后 written 必须为 true');

    // 即使候选目录事先带有 expected.json，promote 仍必须在 staging 重新计算 expected.json
    // （不信任预置 expected）；doctor 同样不得替它预算。
    let prebakedStageCalls = 0;
    let prebakedStageBeforePromote;
    const prebakedSpawn = (cmd, argv) => {
      const out = probeSpawn(cmd, argv);
      const output = argv[argv.indexOf('--output') + 1];
      writeFileSync(join(output, 'expected.json'), '{"stale":true}\n');
      return out;
    };
    const prebakedReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-write-prebaked'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：kimi.totalDurationMs 仍暂未接入，thinkingTier 无新事件',
      },
      {
        spawnSync: prebakedSpawn,
        snapshotsRoot: baselineRoot,
        evaluate: passEval,
        stageExpected: (input) => {
          prebakedStageCalls += 1;
          return fakeStage(input);
        },
        log: () => {},
        promote: (input) => {
          prebakedStageBeforePromote = prebakedStageCalls;
          return {
            entry: { evidenceSha256: stagePromoteCandidate(input) },
            ledger: { entries: [{}] },
            archived: [],
            certificationUpdated: true,
            manifestLine: `  kimi: ['2.0.0'],`,
            nextSteps: [],
          };
        },
      },
    );
    assert(prebakedStageBeforePromote === 0, '候选已有 expected.json 时 doctor 也不得预重算');
    assert(
      prebakedStageCalls === 1 && prebakedReport.promotion?.stagedExpected === true,
      '候选已有 expected.json 时 promote 仍必须在 staging 重算',
    );

    // REVIEW 评估没有 --accept-review 时必须拒绝；提供 --accept-review 才放行。
    const reviewEval = (evalArgs, evalIo) => passEval(evalArgs, evalIo, 'REVIEW');
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-review-refuse'),
          timeoutSec: 1,
          promote: true,
          write: true,
        },
        { spawnSync: probeSpawn, snapshotsRoot: baselineRoot, evaluate: reviewEval, stageExpected: fakeStage, log: () => {} },
      );
    } catch (err) {
      bad = /REVIEW/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, 'REVIEW 评估缺少 --accept-review 时必须拒绝晋级');
    // 反例：--accept-structural-change 不能代替 --accept-review（语义 REVIEW 独立拦截）。
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-review-fallback-refuse'),
          timeoutSec: 1,
          promote: true,
          write: true,
          acceptStructuralChange: '已逐条确认 basic-turn 的 in:ws:turn.step.completed 结构差异',
        },
        {
          spawnSync: probeSpawn,
          snapshotsRoot: baselineRoot,
          evaluate: reviewEval,
          stageExpected: fakeStage,
          log: () => {},
        },
      );
    } catch (err) {
      bad = /accept-review/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, 'REVIEW 不得接受 --accept-structural-change 代替 --accept-review');
    let reviewPromoteCall;
    const reviewOk = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-review-ok'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptReview: '已逐条确认 basic-turn 仅 <text:length> 与时间戳 value-only 差异',
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：kimi.totalDurationMs 与 thinkingTier 无新增协议能力',
      },
      {
        spawnSync: probeSpawn,
        snapshotsRoot: baselineRoot,
        evaluate: reviewEval,
        stageExpected: fakeStage,
        log: () => {},
        promote: (input) => {
          reviewPromoteCall = input;
          return { entry: { evidenceSha256: input.verdict.evidenceSha256 }, ledger: { entries: [{}] }, archived: [], nextSteps: [] };
        },
      },
    );
    assert(reviewOk.promotion?.written === true && reviewPromoteCall?.verdict.reviewReason === '已逐条确认 basic-turn 仅 <text:length> 与时间戳 value-only 差异', '提供 --accept-review 时必须放行并传递审阅理由');
    assert(
      reviewOk.promotion?.evidenceSha256 === null,
      'promote 未返回 entry.evidenceSha256 时 promotion.evidenceSha256 必须为 null（不得回退引用已删除的预算 sha）',
    );

    // 结构变化未审阅时：dry-run 必须列出 blocking，--write 必须拒绝，
    // 带 --accept-structural-change 才放行且理由进 anomalies（防「重录一次就把漂移烤成真值」）。
    const structuralSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'wire.jsonl'),
        fixtureWire(true) +
          `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.step.completed', n: 1 } })}\n`,
      );
      writeMeta(output);
      writeFileSync(join(output, 'expected.json'), '{}\n');
      return { status: 0, stdout: '', stderr: '' };
    };
    const structuralDry = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-structural-dry'),
        timeoutSec: 1,
        promote: true,
      },
      { spawnSync: structuralSpawn, snapshotsRoot: baselineRoot, evaluate: passEval, log: () => {} },
    );
    assert(
      (structuralDry.promotion?.blocking ?? []).length > 0,
      '候选与基线有结构变化时 dry-run 必须列出 blocking',
    );
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-structural-write'),
          timeoutSec: 1,
          promote: true,
          write: true,
        },
        { spawnSync: structuralSpawn, snapshotsRoot: baselineRoot, evaluate: passEval, log: () => {} },
      );
    } catch (err) {
      bad = /结构变化/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '未审阅的结构变化必须拒绝 --promote --write');
    let acceptedCall;
    const acceptedReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-structural-accepted'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptStructuralChange: '上游 2.0.0 basic-turn 新增 in:ws:turn.step.completed 帧，已按 wire diff 逐条确认',
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：turn.step.completed 不涉未支持能力解锁，kimi.totalDurationMs 仍 deferred，thinkingTier 仍 unsupported',
      },
      {
        spawnSync: structuralSpawn,
        snapshotsRoot: baselineRoot,
        evaluate: passEval,
        stageExpected: fakeStage,
        log: () => {},
        promote: (input) => {
          acceptedCall = input;
          return { entry: { evidenceSha256: input.verdict.evidenceSha256 }, ledger: { entries: [{}] }, archived: [], nextSteps: [] };
        },
      },
    );
    assert(acceptedReport.promotion?.written === true, '显式接受结构变化后 --write 必须放行');
    assert(acceptedCall?.verdict.blocking.length === 0, '接受后 verdict.blocking 必须清空');
    assert(
      typeof acceptedCall?.verdict.anomalies?.[0] === 'string' &&
        acceptedCall.verdict.anomalies[0].startsWith('accepted-structural-change:'),
      '接受结构变化的理由必须以 string[] 写进 verdict.anomalies（符合 engine-evidence schema）',
    );

    // 反例锚点（真实评估口径）：真实 engine-candidate-eval 对结构差异给的是**行级 BLOCKING**，
    // 上面 passEval 给的是 CLEAN —— 用 CLEAN 行测「接受后放行」等于把这条闸测成假绿
    // （2026-11-16 实测：真实评估 BLOCKED，--accept-structural-change 在两道闸上都不生效）。
    const structuralRowsEval = (verdict, accepted) => (evalArgs, evalIo) => {
      const report = passEval(evalArgs, evalIo, 'REVIEW');
      report.scenarios = report.scenarios.map((row) => ({
        ...row,
        structural: {
          skipped: false,
          verdict,
          summary: { structural: 3, added: 3, removed: 0 },
          ...(accepted
            ? {
                accepted: {
                  kind: 'structural-change',
                  reason: String(evalArgs.acceptStructuralChange ?? ''),
                },
              }
            : {}),
        },
      }));
      return report;
    };
    const promoteStub = (input) => ({
      entry: { evidenceSha256: input.verdict.evidenceSha256 },
      ledger: { entries: [{}] },
      archived: [],
      nextSteps: [],
    });
    const acceptedReal = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-structural-accepted-real'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptReview: '已逐条确认 basic-turn 的结构 BLOCKING 可接受（wire diff 已人工核对）',
        acceptStructuralChange: '已逐条审阅 kimi 2.0.0 basic-turn 的 in:ws:turn.step.completed wire diff',
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：turn.step.completed 无未支持能力解锁，kimi.totalDurationMs 仍 client-not-connected',
      },
      {
        spawnSync: structuralSpawn,
        snapshotsRoot: baselineRoot,
        evaluate: structuralRowsEval('BLOCKING', true),
        stageExpected: fakeStage,
        promote: promoteStub,
        log: () => {},
      },
    );
    assert(
      acceptedReal.promotion?.written === true,
      '行级结构 BLOCKING 已人工审阅接受时必须放行 --promote --write',
    );

    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-structural-not-accepted-real'),
          timeoutSec: 1,
          promote: true,
          write: true,
          acceptReview: '已确认 basic-turn 的语义差异可接受（但结构行未标 accepted）',
          acceptStructuralChange: '只有命令带了 basic-turn 的 in:ws:turn.step.completed 理由、评估行却没标 accepted',
        },
        {
          spawnSync: structuralSpawn,
          snapshotsRoot: baselineRoot,
          evaluate: structuralRowsEval('BLOCKING', false),
          stageExpected: fakeStage,
          promote: promoteStub,
          log: () => {},
        },
      );
    } catch (err) {
      bad = /结构判定阻断/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '评估行未标 accepted（审阅理由没进评估）时必须拒绝晋级');

    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-structural-inconclusive-real'),
          timeoutSec: 1,
          promote: true,
          write: true,
          acceptReview: '已确认 basic-turn 的价值差异可接受（方差问题另计）',
          acceptStructuralChange: 'basic-turn 方差没消掉，但想直接接受 turn.step.completed',
        },
        {
          spawnSync: structuralSpawn,
          snapshotsRoot: baselineRoot,
          evaluate: structuralRowsEval('INCONCLUSIVE', true),
          stageExpected: fakeStage,
          promote: promoteStub,
          log: () => {},
        },
      );
    } catch (err) {
      bad = /结构判定阻断/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, 'INCONCLUSIVE（方差吃掉信号）即使带接受理由也必须拒绝晋级');
    // 用真实 promoteEvidence 在临时根目录走通闭环（并同步更新临时 engineCertification.ts 副本）。
    const realLiveRoot = join(featureDir, 'real-live');
    cpSync(baselineRoot, realLiveRoot, { recursive: true });
    const realLedgerPath = join(featureDir, 'real-ledger.json');
    writeFileSync(realLedgerPath, JSON.stringify({ version: 1, entries: [] }, null, 2));
    const realCertPath = join(featureDir, 'real-cert.ts');
    writeFileSync(realCertPath, "export const ENGINE_CERTIFIED_VERSIONS = {\n  kimi: ['1.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");
    const realPromoted = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-structural-real'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptStructuralChange: '真实 promoteEvidence 字符串数组 anomalies 联调验证：basic-turn 新增 in:ws:turn.step.completed',
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：turn.step.completed 非新能力帧，kimi.totalDurationMs 仍暂未接入',
      },
      {
        spawnSync: structuralSpawn,
        snapshotsRoot: realLiveRoot,
        ledgerPath: realLedgerPath,
        certificationPath: realCertPath,
        evaluate: passEval,
        stageExpected: fakeStage,
        log: () => {},
      },
    );
    assert(realPromoted.promotion?.written === true, '真实 promoteEvidence 必须接受 accepted-structural-change 字符串数组');
    assert(readFileSync(realCertPath, 'utf8').includes("kimi: ['2.0.0']"), '真实 promote 必须同步更新 certificationPath');
    assert(realPromoted.promotion?.certificationUpdated === true, 'certificationUpdated 必须为 true');
    assert(realPromoted.promotion?.rollbackCompatible === 'unknown', '未注入 verifyArchive/evalSpawnSync 的合成根应如实标 unknown');

    // doctor --promote --write 接线归档回滚验证：fail-closed 记录 incompatible 并写进 report.promotion + markdown。
    const rollbackFailReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-rollback-fail'),
        timeoutSec: 1,
        promote: true,
        write: true,
        acceptStructuralChange: '归档旧版本不兼容测试：basic-turn in:ws:turn.step.completed 已审阅',
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：turn.step.completed 不影响 kimi.totalDurationMs 与 thinkingTier 未支持结论',
      },
      {
        spawnSync: (cmd, argv) => {
          const out = structuralSpawn(cmd, argv);
          const output = argv[argv.indexOf('--output') + 1];
          const snapPath = join(output, 'snapshot.json');
          const meta = JSON.parse(readFileSync(snapPath, 'utf8'));
          writeFileSync(snapPath, JSON.stringify({ ...meta, engineVersion: '3.0.0' }, null, 2));
          return out;
        },
        snapshotsRoot: realLiveRoot,
        ledgerPath: realLedgerPath,
        certificationPath: realCertPath,
        evaluate: passEval,
        stageExpected: fakeStage,
        verifyArchive: ({ version }) =>
          version === '2.0.0'
            ? { ok: false, failedScenarios: [{ scenario: 'basic-turn', error: 'wire breaking change' }] }
            : { ok: true },
        log: () => {},
      },
    );
    assert(rollbackFailReport.promotion?.rollbackCompatible === false, 'doctor promote 必须暴露归档不兼容结论 false');
    assert(
      formatDoctorMarkdown(rollbackFailReport).includes('归档回滚兼容：false'),
      'doctor markdown 报告必须展示归档回滚兼容结论',
    );

    // --status：输出当前阶段、缺项证据、唯一推荐下一步命令。
    const statusReport = getUpgradeStatus({
      engine: 'kimi',
      doctorDirRoot: featureDir,
      ledgerPath: realLedgerPath,
      certificationPath: realCertPath,
    });
    assert(statusReport.engines.length === 1 && statusReport.engines[0].engine === 'kimi', '--status 必须按 --engine 过滤');
    assert(typeof statusReport.engines[0].stage === 'string' && statusReport.engines[0].nextCommand.includes('node '), '--status 必须给出阶段与下一步命令');
    assert(formatStatusMarkdown(statusReport).includes('# 引擎认证与升级状态'), '--status markdown 渲染失败');
    bad = false;
    try {
      parseArgs(['--engine', 'kimi', '--accept-structural-change', 'x']);
    } catch (err) {
      bad = /只能与 --promote 一起使用/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--accept-structural-change 离开 --promote 必须拒绝');
    bad = false;
    try {
      parseArgs(['--engine', 'kimi', '--accept-review', 'x']);
    } catch (err) {
      bad = /只能与 --promote 一起使用/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--accept-review 离开 --promote 必须拒绝');

    // --evaluate：录制后必须把语义评估写进报告（注入 fake，不启 vitest）。
    const evaluateOut = join(featureDir, 'evaluate-out');
    const evaluateReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: evaluateOut,
        timeoutSec: 1,
        evaluate: true,
      },
      {
        spawnSync: probeSpawn,
        snapshotsRoot: baselineRoot,
        log: () => {},
        evaluate: () => ({
          overall: { verdict: 'PASS' },
          outDir: join(featureDir, 'candidate-eval'),
          expectedRecomputed: false,
          note: 'eval drive only',
          scenarios: [
            { scenario: 'basic-turn', drive: 'ok', structural: { skipped: true, reason: 'no baseline' } },
          ],
        }),
      },
    );
    assert(evaluateReport.evaluation?.verdict === 'PASS', '--evaluate 判定未进报告');
    assert(
      formatDoctorMarkdown(evaluateReport).includes('## 语义评估'),
      '报告缺少语义评估段',
    );
  } finally {
    rmSync(featureDir, { recursive: true, force: true });
  }
  // 覆盖总表必须自洽：要求了却没有夹具的格子（missing）不许存在；总表非空。
  const coverage = buildCoverage();
  assert(coverage.rows.length > 0, '覆盖总表为空（生成逻辑失效？）');
  assert(
    (coverage.summary.missing ?? 0) === 0,
    `覆盖总表存在 missing 格：${coverage.summary.missing}（要求了但没有 recorded 夹具）`,
  );

  // --incident 与 --promote-incident 门禁自检（合成夹具，验证真会红）
  const incDir = mkdtempSync(join(tmpdir(), 'cs-doctor-inc-st-'));
  try {
    const bundle = join(incDir, 'bundle');
    const snapDest = join(incDir, 'snapshots');
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, 'wire.jsonl'), '{"channel":"rpc","direction":"in","payload":{"type":"turn_end"}}\n');
    writeFileSync(
      join(bundle, 'incident.json'),
      JSON.stringify({ engine: 'pi', trigger: 'invariant-violation', codes: ['turn.ended.duplicate'] }),
    );
    let noConfirmBlocked = false;
    try {
      promoteIncidentFixture({ incidentDir: bundle, confirm: '', snapshotsRoot: snapDest });
    } catch (e) {
      noConfirmBlocked = /人工确认|--confirm/.test(String(e));
    }
    assert(noConfirmBlocked, '--promote-incident 缺少 --confirm 必须拒绝');

    const leakBundle = join(incDir, 'leak-bundle');
    mkdirSync(leakBundle, { recursive: true });
    writeFileSync(join(leakBundle, 'wire.jsonl'), '{"token":"Bearer secret_abc_1234567890"}\n');
    writeFileSync(join(leakBundle, 'incident.json'), JSON.stringify({ engine: 'pi', codes: ['unknown'] }));
    let leakBlocked = false;
    try {
      promoteIncidentFixture({ incidentDir: leakBundle, confirm: 'checked', snapshotsRoot: snapDest });
    } catch (e) {
      leakBlocked = /隐私检查未通过/.test(String(e));
    }
    assert(leakBlocked, '--promote-incident 存在未脱敏凭据必须拒绝');

    const promoted = promoteIncidentFixture({
      incidentDir: bundle,
      confirm: 'verified duplicate turn end fix',
      id: 'dup-turn-end',
      snapshotsRoot: snapDest,
    });
    assert(promoted.source === 'incident', '固化事故夹具 source 必须为 incident');
    assert(promoted.certified === false, '固化事故夹具绝不可标记为 certified');
    assert(
      existsSync(join(snapDest, 'pi', '_incidents', 'dup-turn-end', 'snapshot.json')),
      '--promote-incident 未写入 _incidents 目录',
    );

    const replayed = runIncidentReplay(
      { incidentDir: bundle },
      {
        spawnSync: (_cmd, _args, opts) => {
          writeFileSync(
            opts.env.CS_INCIDENT_OUT,
            JSON.stringify({
              engine: 'pi',
              incidentDir: opts.env.CS_INCIDENT_DIR,
              expectedCodes: ['turn.ended.duplicate'],
              reproducedCodes: ['turn.ended.duplicate'],
              matchedCodes: ['turn.ended.duplicate'],
              missingCodes: [],
              passed: true,
              runner: 'real-adapter',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert(replayed.passed === true && replayed.matchedCodes.includes('turn.ended.duplicate'), '--incident 回放结果异常');
  } finally {
    rmSync(incDir, { recursive: true, force: true });
  }

  // 未分类帧（unclassifiedFrames）即使带 --accept-structural-change 也必须阻断晋级
  const unclassRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-unclass-'));
  try {
    const baseSnap = join(unclassRoot, 'base');
    mkdirSync(join(baseSnap, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(
      join(baseSnap, 'kimi', 'basic-turn', 'wire.jsonl'),
      `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started' } })}\n`,
    );
    writeFileSync(
      join(baseSnap, 'kimi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', protocolGen: 'selftest.v1', source: 'recorded', normalizer: 'demo', driverType: 'adapter' }),
    );
    const unclassSpawn = (_cmd, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'wire.jsonl'),
        `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'brand_new_unclassified_frame' } })}\n`,
      );
      writeFileSync(
        join(output, 'snapshot.json'),
        JSON.stringify({
          description: 'unclass',
          engineVersion: '2.0.0',
          engineVersionSource: 'probe',
          protocolGen: 'selftest.v1',
          source: 'recorded',
          normalizer: 'demo',
          driverType: 'adapter',
          recordedAt: '2026-11-12T00:00:00.000Z',
          configProfile: 'probe-default',
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    };
    let unclassBlocked = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(unclassRoot, 'out'),
          timeoutSec: 1,
          promote: true,
          write: true,
          acceptStructuralChange: 'attempting bypass over unclassified frame on basic-turn',
        },
        {
          spawnSync: unclassSpawn,
          snapshotsRoot: baseSnap,
          evaluate: (evalArgs) => ({
            overall: { verdict: 'PASS' },
            verdict: 'PASS',
            candidateMeta: {
              engineVersions: ['2.0.0'],
              engineVersionSources: ['probe'],
              modelIds: [],
              configProfiles: ['probe-default'],
              scenarios: ['basic-turn'],
              wireSha256: candidateInputSha256(evalArgs.engine, ['basic-turn'], evalArgs.from),
            },
            scenarios: [{ scenario: 'basic-turn', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN' } }],
          }),
          log: () => {},
        },
      );
    } catch (err) {
      unclassBlocked = /未分类帧/.test(err instanceof Error ? err.message : String(err));
    }
    assert(unclassBlocked, '存在未分类帧时即使带 --accept-structural-change 也必须拒绝 --promote --write');
  } finally {
    rmSync(unclassRoot, { recursive: true, force: true });
  }

  // summarizeAskNegotiationFallback 正反例自检
  const fallbackNote = summarizeAskNegotiationFallback('omp', [
    { direction: 'out', payload: { type: 'set_ask_dialog', id: 'req-ask-1', enabled: true } },
    { direction: 'in', payload: { type: 'response', id: 'req-ask-1', command: 'set_ask_dialog', success: true } },
    {
      direction: 'in',
      payload: {
        type: 'extension_ui_request',
        id: 'ui-1',
        method: 'select',
        options: ['<text:length=8>', 'Other (type your own)'],
      },
    },
  ]);
  assert(
    fallbackNote !== null &&
      fallbackNote.negotiated === 'set_ask_dialog' &&
      fallbackNote.observedMethod === 'select' &&
      fallbackNote.fallbackSelectCount === 1,
    'set_ask_dialog 成功但实际走回退 select 时必须产出协商降级摘要',
  );
  const richAskNote = summarizeAskNegotiationFallback('omp', [
    { direction: 'out', payload: { type: 'set_ask_dialog', id: 'req-ask-1', enabled: true } },
    { direction: 'in', payload: { type: 'response', id: 'req-ask-1', command: 'set_ask_dialog', success: true } },
    { direction: 'in', payload: { type: 'extension_ui_request', id: 'ui-1', method: 'ask', questions: [] } },
  ]);
  assert(richAskNote === null, '实际走富帧 method:ask 时不应产出降级提示');
  const approvalOnlyNote = summarizeAskNegotiationFallback('omp', [
    { direction: 'out', payload: { type: 'set_ask_dialog', id: 'req-ask-1', enabled: true } },
    { direction: 'in', payload: { type: 'response', id: 'req-ask-1', command: 'set_ask_dialog', success: true } },
    {
      direction: 'in',
      payload: {
        type: 'extension_ui_request',
        id: 'ui-app',
        method: 'select',
        options: ['Approve', 'Deny'],
      },
    },
  ]);
  assert(approvalOnlyNote === null, '仅审批 select 不应误判为提问回退');

  // --strict-auto / --from / 严格审阅理由自检
  for (const [label, argv, pattern] of [
    ['空洞 --accept-structural-change', ['--engine', 'kimi', '--promote', '--accept-structural-change', '已审阅'], /过短或为空洞套话/],
    ['空洞 --accept-review', ['--engine', 'kimi', '--promote', '--accept-review', 'ok'], /过短或为空洞套话/],
    [
      '--strict-auto 禁 --accept-structural-change',
      ['--engine', 'kimi', '--strict-auto', '--promote', '--accept-structural-change', 'basic-turn 新增 in:ws:usage 帧，已逐条审阅'],
      /禁止 --accept-structural-change/,
    ],
    ['--strict-auto 禁 --graduate', ['--engine', 'kimi', '--strict-auto', '--promote', '--graduate'], /禁止 --graduate/],
    ['--strict-auto 禁 --engine-version', ['--engine', 'kimi', '--strict-auto', '--engine-version', '2.0.0'], /禁止 --engine-version/],
    ['--strict-auto 禁 --repeat 1', ['--engine', 'kimi', '--strict-auto', '--repeat', '1'], /禁止显式 --repeat 1/],
  ]) {
    let denied = false;
    try {
      parseArgs(argv);
    } catch (err) {
      denied = pattern.test(err instanceof Error ? err.message : String(err));
    }
    assert(denied, `${label} 必须在 parseArgs 拒绝`);
  }

  const strictRoot = mkdtempSync(join(tmpdir(), 'doctor-strict-selftest-'));
  try {
    const sLive = join(strictRoot, 'live');
    const sArch = join(strictRoot, 'arch');
    const sLedger = join(strictRoot, 'ledger.json');
    const sCert = join(strictRoot, 'cert.ts');
    const sFakeVitest = join(strictRoot, 'vitest.mjs');
    const sFakeTest = join(strictRoot, 'kimi.replay.test.ts');
    writeFileSync(sFakeVitest, '// fake\n');
    writeFileSync(sFakeTest, '// fake\n');
    writeFileSync(sLedger, JSON.stringify({ version: 1, entries: [] }, null, 2));
    writeFileSync(sCert, "export const ENGINE_CERTIFIED_VERSIONS = {\n  kimi: ['1.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");
    const liveTurn = join(sLive, 'kimi', 'basic-turn');
    mkdirSync(liveTurn, { recursive: true });
    const baseWire = `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started', text: 'a' } })}\n`;
    writeFileSync(join(liveTurn, 'wire.jsonl'), baseWire);
    writeFileSync(
      join(liveTurn, 'snapshot.json'),
      JSON.stringify({
        description: 'live',
        engineVersion: '1.0.0',
        engineVersionSource: 'probe',
        protocolGen: 'demo.v1',
        source: 'recorded',
        normalizer: 'demo',
        driverType: 'adapter',
        modelId: 'kimi-k2',
        configProfile: 'probe-default',
      }),
    );
    writeFileSync(
      join(liveTurn, 'expected.json'),
      JSON.stringify({
        eventTypes: ['turn.started', 'text.delta'],
        usage: { inputTokens: 10, outputTokens: 5 },
        messages: [{ kind: 'assistant', status: 'completed', stopReason: 'end_turn', text: '<text:length=4>' }],
      }),
    );

    const preRecordedOut = join(strictRoot, 'pre-recorded');
    const preTurn = join(preRecordedOut, 'basic-turn');
    mkdirSync(preTurn, { recursive: true });
    writeFileSync(join(preTurn, 'wire.jsonl'), baseWire);
    writeFileSync(
      join(preTurn, 'snapshot.json'),
      JSON.stringify({
        description: 'cand',
        engineVersion: '1.0.1',
        engineVersionSource: 'probe',
        protocolGen: 'demo.v1',
        source: 'recorded',
        normalizer: 'demo',
        driverType: 'adapter',
        modelId: 'kimi-k2',
        configProfile: 'probe-default',
        recordedAt: '2026-11-20T10:00:00.000Z',
      }),
    );

    const evalSpawnWithExpected = (payload) => (_cmd, argv, opts) => {
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
      if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
        writeFileSync(
          join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'basic-turn', 'expected.json'),
          `${JSON.stringify(payload)}\n`,
        );
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const assertNoSpawn = () => {
      throw new Error('--from 模式绝不能再次 spawn CLI 录制');
    };

    const valueOnlyPayload = {
      eventTypes: ['turn.started', 'text.delta'],
      usage: { inputTokens: 32, outputTokens: 14 },
      messages: [{ kind: 'assistant', status: 'completed', stopReason: 'end_turn', text: '<text:length=11>' }],
    };
    const recheckOut = join(strictRoot, 'recheck-from');
    const recheck = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        from: preRecordedOut,
        out: recheckOut,
        evaluate: true,
        strictAuto: true,
        timeoutSec: 5,
      },
      {
        snapshotsRoot: sLive,
        spawnSync: assertNoSpawn,
        evalSpawnSync: evalSpawnWithExpected(valueOnlyPayload),
        testFiles: { kimi: sFakeTest },
        vitestEntry: sFakeVitest,
        log: () => {},
      },
    );
    assert(recheck.evaluation?.expectedDiff?.overallVerdict === 'VALUE_ONLY', '--from + --strict-auto 应预览 VALUE_ONLY');
    assert(recheck.strictAuto?.ok === true, '纯 VALUE_ONLY 且无结构/模型漂移时 strictAuto 应为 PASS');
    assert(readFileSync(join(recheckOut, 'report.md'), 'utf8').includes('## 严格自动模式（--strict-auto）'), 'report.md 应渲染严格自动模式段落');

    // SEMANTIC_CHANGED 在 --strict-auto --promote --write 必须阻断（零副作用）并落盘报告供高阶模型交接
    const semanticPayload = {
      eventTypes: ['turn.started', 'tool.call'],
      usage: { inputTokens: 10, outputTokens: 5 },
      messages: [{ kind: 'assistant', status: 'completed', stopReason: 'max_tokens', text: '<text:length=4>' }],
    };
    const semOut = join(strictRoot, 'semantic-out');
    let semRejected = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          from: preRecordedOut,
          out: semOut,
          promote: true,
          write: true,
          strictAuto: true,
          timeoutSec: 5,
        },
        {
          snapshotsRoot: sLive,
          spawnSync: assertNoSpawn,
          evalSpawnSync: evalSpawnWithExpected(semanticPayload),
          testFiles: { kimi: sFakeTest },
          vitestEntry: sFakeVitest,
          ledgerPath: sLedger,
          certificationPath: sCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      semRejected = /SEMANTIC_CHANGED/.test(err instanceof Error ? err.message : String(err));
    }
    assert(semRejected, '--strict-auto --promote --write 遇到 SEMANTIC_CHANGED 必须阻断');
    assert(!existsSync(join(sArch, 'kimi')), '被阻断时绝不能归档 live');
    assert(existsSync(join(semOut, 'report.json')), '被阻断后也必须保留 report.json 供转交高阶模型');

    // 仅 VALUE_ONLY 时，--strict-auto --promote --write 允许落盘到 probation
    const probOut = join(strictRoot, 'probation-ok-out');
    const probDone = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        from: preRecordedOut,
        out: probOut,
        promote: true,
        write: true,
        strictAuto: true,
        timeoutSec: 5,
      },
      {
        snapshotsRoot: sLive,
        spawnSync: assertNoSpawn,
        evalSpawnSync: evalSpawnWithExpected(valueOnlyPayload),
        testFiles: { kimi: sFakeTest },
        vitestEntry: sFakeVitest,
        ledgerPath: sLedger,
        certificationPath: sCert,
        verifyRollback: 'skip',
        log: () => {},
      },
    );
    assert(probDone.promotion?.written === true, '纯 VALUE_ONLY 在 --strict-auto 下必须成功晋级 probation');
    assert(probDone.promotion?.expectedDiff?.overallVerdict === 'VALUE_ONLY', 'promotion 报告必须带出 expectedDiff');
    assert(readFileSync(sCert, 'utf8').includes("kimi: ['1.0.1']"), 'strict-auto 写入的必须是 probation 清单');

    // modelMismatch 必须在 --strict-auto 阻断（不允许降级放行）
    const mismatchOut = join(strictRoot, 'mismatch-src');
    for (const sub of ['basic-turn', join('repeat-2', 'basic-turn')]) {
      mkdirSync(join(mismatchOut, sub), { recursive: true });
      writeFileSync(join(mismatchOut, sub, 'wire.jsonl'), baseWire);
      writeFileSync(
        join(mismatchOut, sub, 'snapshot.json'),
        JSON.stringify({
          description: 'cand',
          engineVersion: '1.0.2',
          engineVersionSource: 'probe',
          protocolGen: 'demo.v1',
          source: 'recorded',
          normalizer: 'demo',
          driverType: 'adapter',
          modelId: 'other-model',
          configProfile: 'probe-default',
          recordedAt: '2026-11-20T10:00:00.000Z',
        }),
      );
    }
    let mmRejected = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          from: mismatchOut,
          out: join(strictRoot, 'mismatch-check'),
          promote: true,
          write: true,
          strictAuto: true,
          timeoutSec: 5,
        },
        {
          snapshotsRoot: sLive,
          spawnSync: assertNoSpawn,
          evalSpawnSync: evalSpawnWithExpected(valueOnlyPayload),
          testFiles: { kimi: sFakeTest },
          vitestEntry: sFakeVitest,
          ledgerPath: sLedger,
          certificationPath: sCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      mmRejected = /modelMismatch/.test(err instanceof Error ? err.message : String(err));
    }
    assert(mmRejected, '--strict-auto 存在 modelMismatch 时必须拒绝晋级');

    // unclassifiedFrames 与 diffBlocking 也必须在 --strict-auto 阻断
    const unclassStrictOut = join(strictRoot, 'unclass-strict-src');
    for (const sub of ['basic-turn', join('repeat-2', 'basic-turn')]) {
      mkdirSync(join(unclassStrictOut, sub), { recursive: true });
      writeFileSync(
        join(unclassStrictOut, sub, 'wire.jsonl'),
        baseWire + `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'brand_new_unmapped_frame', x: 1 } })}\n`,
      );
      writeFileSync(
        join(unclassStrictOut, sub, 'snapshot.json'),
        JSON.stringify({
          description: 'cand',
          engineVersion: '1.0.3',
          engineVersionSource: 'probe',
          protocolGen: 'demo.v1',
          source: 'recorded',
          normalizer: 'demo',
          driverType: 'adapter',
          modelId: 'kimi-k2',
          configProfile: 'probe-default',
          recordedAt: '2026-11-20T10:00:00.000Z',
        }),
      );
    }
    let strictDiffRejected = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          from: unclassStrictOut,
          out: join(strictRoot, 'unclass-strict-check'),
          promote: true,
          write: true,
          strictAuto: true,
          timeoutSec: 5,
        },
        {
          snapshotsRoot: sLive,
          spawnSync: assertNoSpawn,
          evalSpawnSync: evalSpawnWithExpected(valueOnlyPayload),
          testFiles: { kimi: sFakeTest },
          vitestEntry: sFakeVitest,
          ledgerPath: sLedger,
          certificationPath: sCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      strictDiffRejected = /diffBlocking|未分类入站帧/.test(err instanceof Error ? err.message : String(err));
    }
    assert(strictDiffRejected, '--strict-auto 存在 diffBlocking / unclassifiedFrames 时必须拒绝晋级');
  } finally {
    rmSync(strictRoot, { recursive: true, force: true });
  }

  // ---- S1b 未支持/降级能力复查清单与触发分级自检 ----
  assert(
    parseArgs(['--capability-audit', '--engine', 'kimi']).capabilityAudit === true,
    'parseArgs 必须支持 --capability-audit',
  );
  const capAuditRoot = mkdtempSync(join(tmpdir(), 'doctor-cap-audit-selftest-'));
  try {
    const capSnaps = join(capAuditRoot, 'snapshots');
    mkdirSync(join(capSnaps, 'omp', 'basic-turn'), { recursive: true });
    writeFileSync(
      join(capSnaps, 'omp', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '18.22.0', protocolGen: 'omp.rpc.v2', source: 'recorded', normalizer: 'omp.rpc.frame', driverType: 'adapter' }),
    );
    writeFileSync(
      join(capSnaps, 'omp', 'basic-turn', 'wire.jsonl'),
      `${JSON.stringify({ channel: 'rpc', direction: 'in', payload: { type: 'turn_end' } })}\n`,
    );
    const makeFakeSpawn = (candidateVer, extraFrame) => (_cmd, argv) => {
      const outIdx = argv.indexOf('--output');
      const dir = argv[outIdx + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'snapshot.json'),
        JSON.stringify({ engineVersion: candidateVer, engineVersionSource: 'probe', protocolGen: 'omp.rpc.v2', source: 'recorded' }),
      );
      const frames = [{ channel: 'rpc', direction: 'in', payload: { type: 'turn_end' } }];
      if (extraFrame) frames.push(extraFrame);
      writeFileSync(join(dir, 'wire.jsonl'), `${frames.map((f) => JSON.stringify(f)).join('\n')}\n`);
      return { status: 0, stdout: 'ok', stderr: '' };
    };

    const majorOut = join(capAuditRoot, 'out-major');
    const majorReport = runDoctor(
      parseArgs(['--engine', 'omp', '--scenarios', 'basic-turn', '--out', majorOut]),
      { snapshotsRoot: capSnaps, spawnSync: makeFakeSpawn('19.0.0'), log: () => {} },
    );
    assert(
      majorReport.unsupportedCapabilityRecheck?.level === 'required',
      `主版本跃迁 18.22.0 → 19.0.0 必须触发 required（实际 ${majorReport.unsupportedCapabilityRecheck?.level}）`,
    );
    const majorMd = readFileSync(join(majorOut, 'report.md'), 'utf8');
    assert(
      majorMd.includes('## 未支持/降级能力复查清单（S1b）') &&
        majorMd.includes('### 0. 上游变更核查来源') &&
        majorMd.includes('can1357/oh-my-pi') &&
        majorMd.includes('### 1. `ENGINE_CAPABILITIES` — `unsupported`'),
      '主版本跃迁 report.md 必须展开 S1b 上游来源与未支持能力清单',
    );
    const agyAuditMd = formatCapabilityAuditMarkdown(buildUnsupportedCapabilityAudit('antigravity'), {
      standalone: true,
    }).join('\n');
    assert(
      agyAuditMd.includes('https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md'),
      'antigravity --capability-audit 必须包含官方 GitHub CHANGELOG 链接',
    );
    const claudeAuditMd = formatCapabilityAuditMarkdown(buildUnsupportedCapabilityAudit('claude'), {
      standalone: true,
    }).join('\n');
    assert(
      claudeAuditMd.includes('https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md'),
      'claude --capability-audit 必须包含官方 CHANGELOG 链接',
    );

    const minorOut = join(capAuditRoot, 'out-minor');
    const minorReport = runDoctor(
      parseArgs(['--engine', 'omp', '--scenarios', 'basic-turn', '--out', minorOut]),
      { snapshotsRoot: capSnaps, spawnSync: makeFakeSpawn('18.23.0'), log: () => {} },
    );
    assert(
      minorReport.unsupportedCapabilityRecheck?.level === 'recommended',
      `普通次版本跃迁 18.22.0 → 18.23.0 应触发 recommended（实际 ${minorReport.unsupportedCapabilityRecheck?.level}）`,
    );
    const minorMd = readFileSync(join(minorOut, 'report.md'), 'utf8');
    assert(
      minorMd.includes('## 未支持/降级能力复查清单（S1b）') && minorMd.includes('--capability-audit --engine omp'),
      '普通 minor report.md 应渲染按需复查提示与 --capability-audit 命令',
    );

    const patchOut = join(capAuditRoot, 'out-patch');
    const patchReport = runDoctor(
      parseArgs(['--engine', 'omp', '--scenarios', 'basic-turn', '--out', patchOut]),
      { snapshotsRoot: capSnaps, spawnSync: makeFakeSpawn('18.22.1'), log: () => {} },
    );
    assert(
      patchReport.unsupportedCapabilityRecheck?.level === 'none',
      `普通 patch 且无新增面应为 none（实际 ${patchReport.unsupportedCapabilityRecheck?.level}）`,
    );
    const patchMd = readFileSync(join(patchOut, 'report.md'), 'utf8');
    assert(
      !patchMd.includes('## 未支持/降级能力复查清单（S1b）'),
      '普通 patch 且无新增面时 report.md 不得渲染 S1b 复查块',
    );

    const surfacePatchOut = join(capAuditRoot, 'out-patch-surface');
    const surfacePatchReport = runDoctor(
      parseArgs(['--engine', 'omp', '--scenarios', 'basic-turn', '--out', surfacePatchOut]),
      {
        snapshotsRoot: capSnaps,
        spawnSync: makeFakeSpawn('18.22.1', { channel: 'rpc', direction: 'in', payload: { type: 'plan_mode_ready' } }),
        log: () => {},
      },
    );
    assert(
      surfacePatchReport.unsupportedCapabilityRecheck?.level === 'required',
      `patch 出现新增帧类型必须触发 required（实际 ${surfacePatchReport.unsupportedCapabilityRecheck?.level}）`,
    );

    // ---- 新增 S1b-Delta / S1b-Reality 门禁联调正/反例 ----
    // 1) --strict-auto 传 --accept-capability-audit 必拒
    let strictWithAuditRejected = false;
    try {
      parseArgs([
        '--engine', 'kimi',
        '--promote',
        '--strict-auto',
        '--accept-capability-audit', 'S1b-Delta 已核查 kimi.totalDurationMs 暂未接入',
      ]);
    } catch (err) {
      strictWithAuditRejected = /strict-auto.*accept-capability-audit/i.test(
        err instanceof Error ? err.message : String(err),
      );
    }
    assert(strictWithAuditRejected, '--strict-auto 禁止与 --accept-capability-audit 同用');

    // 2) required 下 --strict-auto --promote --write 必阻断
    const s1bGateRoot = join(capAuditRoot, 's1b-gate');
    const s1bLive = join(s1bGateRoot, 'live');
    const s1bLedger = join(s1bGateRoot, 'ledger.json');
    const s1bCert = join(s1bGateRoot, 'cert.ts');
    mkdirSync(join(s1bLive, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(s1bLive, 'kimi', 'basic-turn', 'wire.jsonl'), `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started' } })}\n`);
    writeFileSync(
      join(s1bLive, 'kimi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '2.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'p' }),
    );
    writeFileSync(join(s1bLive, 'kimi', 'basic-turn', 'expected.json'), '{"eventTypes":["turn.started"]}\n');
    writeFileSync(s1bLedger, JSON.stringify({ version: 1, entries: [] }, null, 2));
    writeFileSync(s1bCert, "export const ENGINE_CERTIFIED_VERSIONS = {\n  kimi: ['2.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");

    const makeS1bCandSpawn = (ver, sideSchema) => (_cmd, argv) => {
      const dir = argv[argv.indexOf('--output') + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'wire.jsonl'), `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started' } })}\n`);
      writeFileSync(
        join(dir, 'snapshot.json'),
        JSON.stringify({
          description: 'cand',
          engineVersion: ver,
          engineVersionSource: 'probe',
          protocolGen: 'kimi.kap.v1',
          source: 'recorded',
          normalizer: 'kimi.kap.wire',
          driverType: 'adapter',
          modelId: 'kimi-k2',
          configProfile: 'p',
          recordedAt: '2026-11-28T00:00:00.000Z',
          ...(sideSchema ? { sideChannelSchema: sideSchema } : {}),
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    };
    const makePassEval = () => (evalArgs) => {
      const scens = ['basic-turn'];
      return {
        overall: { verdict: 'PASS' },
        verdict: 'PASS',
        candidateMeta: {
          engineVersions: [JSON.parse(readFileSync(join(evalArgs.from, 'kimi', 'basic-turn', 'snapshot.json'), 'utf8')).engineVersion],
          engineVersionSources: ['probe'],
          modelIds: ['kimi-k2'],
          configProfiles: ['p'],
          scenarios: scens,
          wireSha256: candidateInputSha256('kimi', scens, evalArgs.from),
        },
        scenarios: [{ scenario: 'basic-turn', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN' } }],
      };
    };

    let strictS1bBlocked = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(s1bGateRoot, 'out-strict-req'),
          promote: true,
          write: true,
          strictAuto: true,
          timeoutSec: 1,
        },
        {
          snapshotsRoot: s1bLive,
          spawnSync: makeS1bCandSpawn('3.0.0'),
          evaluate: makePassEval(),
          ledgerPath: s1bLedger,
          certificationPath: s1bCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      strictS1bBlocked = /S1b-Delta|required/.test(err instanceof Error ? err.message : String(err));
    }
    assert(strictS1bBlocked, 'S1b required 下 --strict-auto --promote --write 必须阻断');

    // 3) --promote --write 缺 --accept-capability-audit 必红
    let missingAuditBlocked = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(s1bGateRoot, 'out-missing-audit'),
          promote: true,
          write: true,
          timeoutSec: 1,
        },
        {
          snapshotsRoot: s1bLive,
          spawnSync: makeS1bCandSpawn('3.0.0'),
          evaluate: makePassEval(),
          ledgerPath: s1bLedger,
          certificationPath: s1bCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      missingAuditBlocked = /--accept-capability-audit/.test(err instanceof Error ? err.message : String(err));
    }
    assert(missingAuditBlocked, 'S1b required 下 --promote --write 缺 --accept-capability-audit 必须拒绝');

    // 4) 空洞套话或未点名具体项 必红
    let hollowAuditRejected = false;
    try {
      validateAcceptReason('capability-audit', '已核对 S1b-Delta 无任何问题', {
        requiredItems: ['kimi.totalDurationMs'],
      });
    } catch {
      hollowAuditRejected = true;
    }
    assert(hollowAuditRejected, '--accept-capability-audit 未点名实际 deferred/信号项时必须拒绝');

    // 5) 点名具体能力项 必绿，且 capabilityAudit 写入台账独立字段、绝不污染 anomalies
    const fakeStageOk = ({ engine: stE, scenarios: stS, stagedRoot }) => {
      for (const s of stS) writeFileSync(join(stagedRoot, stE, s, 'expected.json'), '{"ok":true}\n');
      return { stagedRoot, scenarios: stS.map((s) => ({ scenario: s, passed: 1 })) };
    };
    const goodAuditPromo = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(s1bGateRoot, 'out-good-audit'),
        promote: true,
        write: true,
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：kimi.totalDurationMs 与 thinkingTier 在 3.0.0 暂保持现状',
        timeoutSec: 1,
      },
      {
        snapshotsRoot: s1bLive,
        spawnSync: makeS1bCandSpawn('3.0.0'),
        evaluate: makePassEval(),
        stageExpected: fakeStageOk,
        ledgerPath: s1bLedger,
        certificationPath: s1bCert,
        verifyRollback: 'skip',
        log: () => {},
      },
    );
    assert(goodAuditPromo.promotion?.written === true, '合法 --accept-capability-audit 必须放行晋级');
    const savedLedger = JSON.parse(readFileSync(s1bLedger, 'utf8'));
    const liveRow = savedLedger.entries.find((e) => e.version === '3.0.0');
    assert(
      liveRow?.capabilityAudit?.reason?.includes('kimi.totalDurationMs'),
      '台账条目必须把审阅结论记录到独立 capabilityAudit 字段',
    );
    assert(
      Array.isArray(liveRow?.anomalies) && liveRow.anomalies.length === 0,
      `capabilityAudit 绝不写入 anomalies（实际 ${JSON.stringify(liveRow?.anomalies)}）`,
    );

    // 6) sideChannelDiff 不进 unclassifiedFrames 且触发 S1b required
    const sideReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(s1bGateRoot, 'out-side-diff'),
        timeoutSec: 1,
      },
      {
        snapshotsRoot: s1bLive,
        spawnSync: makeS1bCandSpawn('3.0.1', {
          binding: 'antigravity.subagent.brain',
          keyPaths: ['input_tokens', 'tool_calls[].name'],
          metrics: { stepMetricCount: 1, timestampCount: 1, toolCallCount: 1 },
        }),
        log: () => {},
      },
    );
    assert(sideReport.sideChannelDiff?.addedKeys?.includes('antigravity.subagent.brain:tool_calls[].name'), 'sideChannelDiff 必须检出新增旁路键');
    assert((sideReport.censusDiff?.unclassifiedFrames?.length ?? 0) === 0, 'sideChannelDiff 绝不得混入 unclassifiedFrames');
    assert(sideReport.unsupportedCapabilityRecheck?.level === 'required', 'sideChannelDiff 新增键即使在 patch 版本也必须触发 S1b required');

    // 7) P1-4: --strict-auto 禁止 --accept-review 且 evaluate.verdict === REVIEW 必须阻断
    let strictAcceptReviewBlocked = false;
    try {
      parseArgs([
        '--engine',
        'kimi',
        '--promote',
        '--write',
        '--strict-auto',
        '--accept-review',
        'basic-turn only value changed and accepted',
      ]);
    } catch (err) {
      strictAcceptReviewBlocked = /--accept-review/.test(err instanceof Error ? err.message : String(err));
    }
    assert(strictAcceptReviewBlocked, '--strict-auto 必须拒绝 --accept-review');
    const strictReviewVerdict = evaluateStrictAuto({
      report: {
        ok: true,
        diffBlocking: false,
        evaluation: { verdict: 'REVIEW' },
      },
      scenarios: [{ scenario: 'basic-turn', engineVersionSource: 'probe', diff: { summary: { structural: 0, moved: 0 } } }],
    });
    assert(
      !strictReviewVerdict.ok && strictReviewVerdict.issues.some((i) => i.includes('REVIEW')),
      'evaluateStrictAuto 遇到 evaluation.verdict=REVIEW 必须阻断',
    );

    // 8) P3-3: 自愿传 --accept-capability-audit 且无 S1b trigger 时，triggerLevel 不伪造为 required
    const manualLive = join(s1bGateRoot, 'manual-live');
    const manualLedgerPath = join(s1bGateRoot, 'manual-ledger.json');
    const manualCertPath = join(s1bGateRoot, 'manual-cert.ts');
    mkdirSync(join(manualLive, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(manualLive, 'kimi', 'basic-turn', 'wire.jsonl'), `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started' } })}\n`);
    writeFileSync(
      join(manualLive, 'kimi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '2.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'p' }),
    );
    writeFileSync(join(manualLive, 'kimi', 'basic-turn', 'expected.json'), '{"eventTypes":["turn.started"]}\n');
    writeFileSync(manualLedgerPath, JSON.stringify({ version: 1, entries: [] }, null, 2));
    writeFileSync(manualCertPath, "export const ENGINE_CERTIFIED_VERSIONS = {\n  kimi: ['2.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");
    const manualS1bPromo = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(s1bGateRoot, 'out-manual-audit'),
        promote: true,
        write: true,
        acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 人工抽查：kimi.totalDurationMs 保持 deferred',
        timeoutSec: 1,
      },
      {
        snapshotsRoot: manualLive,
        spawnSync: makeS1bCandSpawn('2.0.1'),
        evaluate: makePassEval(),
        stageExpected: fakeStageOk,
        ledgerPath: manualLedgerPath,
        certificationPath: manualCertPath,
        verifyRollback: 'skip',
        log: () => {},
      },
    );
    const manualLedger = JSON.parse(readFileSync(manualLedgerPath, 'utf8'));
    const manualRow = manualLedger.entries.find((e) => e.version === '2.0.1');
    assert(manualS1bPromo.promotion?.written === true, '自愿带 --accept-capability-audit 的 patch 晋级应成功');
    assert(
      manualRow?.capabilityAudit?.triggerLevel === 'none' || manualRow?.capabilityAudit?.triggerLevel === 'manual',
      `patch 无触发时 triggerLevel 不得伪造为 required（实际 ${String(manualRow?.capabilityAudit?.triggerLevel)}）`,
    );

    // 9) sideChannelError 全链路 fail-closed 硬阻断（report.capabilityEvidence.hardBlocking + evaluateStrictAuto + promote + S1b required）
    const scErrLive = join(s1bGateRoot, 'sc-err-live');
    const scErrLedger = join(s1bGateRoot, 'sc-err-ledger.json');
    const scErrCert = join(s1bGateRoot, 'sc-err-cert.ts');
    mkdirSync(join(scErrLive, 'antigravity', 'subagent'), { recursive: true });
    writeFileSync(join(scErrLive, 'antigravity', 'subagent', 'wire.jsonl'), `${JSON.stringify({ channel: 'proc', direction: 'in', payload: { jsonrpc: '2.0', method: 'session/update' } })}\n`);
    writeFileSync(
      join(scErrLive, 'antigravity', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', protocolGen: 'agy.acp.v1', source: 'recorded', normalizer: 'agy.acp.wire', driverType: 'adapter', modelId: 'gemini-3', configProfile: 'p' }),
    );
    writeFileSync(join(scErrLive, 'antigravity', 'subagent', 'expected.json'), '{"events":[]}\n');
    writeFileSync(scErrLedger, JSON.stringify({ version: 1, entries: [] }, null, 2));
    writeFileSync(scErrCert, "export const ENGINE_CERTIFIED_VERSIONS = {\n  antigravity: ['1.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");
    const scErrSpawn = (_cmd, argv) => {
      const dir = argv[argv.indexOf('--output') + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'wire.jsonl'), `${JSON.stringify({ channel: 'proc', direction: 'in', payload: { jsonrpc: '2.0', method: 'session/update' } })}\n`);
      writeFileSync(
        join(dir, 'snapshot.json'),
        JSON.stringify({
          description: 'cand',
          engineVersion: '1.0.1',
          engineVersionSource: 'probe',
          protocolGen: 'agy.acp.v1',
          source: 'recorded',
          normalizer: 'agy.acp.wire',
          driverType: 'adapter',
          modelId: 'gemini-3',
          configProfile: 'p',
          recordedAt: '2026-11-28T00:00:00.000Z',
          sideChannelError: { binding: 'antigravity.subagent.brain', code: 'SIDE_CHANNEL_READ_FAILED', malformedLines: 1, readErrors: 1, parsedRecords: 0 },
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    };
    const scErrReport = runDoctor(
      { engine: 'antigravity', scenarios: ['subagent'], out: join(s1bGateRoot, 'out-sc-err'), timeoutSec: 1 },
      { snapshotsRoot: scErrLive, spawnSync: scErrSpawn, log: () => {} },
    );
    assert(
      scErrReport.capabilityEvidence?.hardBlocking === true &&
        scErrReport.capabilityEvidence?.sideChannelErrors?.length === 1 &&
        scErrReport.capabilityEvidence?.baselineErrors?.some((e) => e.code === 'SIDE_CHANNEL_ERROR') &&
        scErrReport.verdict === 'BLOCKING' &&
        isHealthyReport(scErrReport) === false &&
        reportCandidateStage(scErrReport) === 'BLOCKED_CAPABILITY_EVIDENCE',
      `sideChannelError 在无 eval/promote/strict-auto 且 wire CLEAN 时必须将 report.verdict 置 BLOCKING、isHealthyReport=false、阶段=BLOCKED_CAPABILITY_EVIDENCE（实际 verdict=${scErrReport.verdict}）`,
    );
    const contraOnlyReport = runDoctor(
      { engine: 'opencode', scenarios: ['basic-turn'], out: join(s1bGateRoot, 'out-contra-only'), timeoutSec: 1 },
      {
        snapshotsRoot: scErrLive,
        spawnSync: makeS1bCandSpawn('1.0.1'),
        capabilityEvidence: {
          hardBlocking: true,
          contradictions: [{ code: 'SOURCE_ABSENT_BUT_OBSERVED', key: 'opencode.totalDurationMs', detail: 'synthetic contradiction' }],
          counts: { contradiction: 1 },
        },
        log: () => {},
      },
    );
    assert(
      contraOnlyReport.verdict === 'BLOCKING' &&
        isHealthyReport(contraOnlyReport) === false &&
        reportCandidateStage(contraOnlyReport) === 'BLOCKED_CAPABILITY_EVIDENCE',
      `SOURCE_ABSENT_BUT_OBSERVED 在 CLEAN wire 下必须置 verdict=BLOCKING 且判不健康（实际 ${contraOnlyReport.verdict}）`,
    );
    assert(
      isHealthyReport({ ok: true, inconclusive: false, diffBlocking: false, capabilityEvidence: { hardBlocking: false } }) === true,
      'hardBlocking=false 且无其它阻断时 isHealthyReport 必须返回 true',
    );
    assert(
      scErrReport.unsupportedCapabilityRecheck?.level === 'required',
      'sideChannelError 必须触发 S1b required',
    );
    const scErrStrict = evaluateStrictAuto({ report: scErrReport, scenarios: scErrReport.scenarios });
    assert(!scErrStrict.ok && scErrStrict.issues.some((i) => i.includes('sideChannelErrors=1')), 'evaluateStrictAuto 必须因 sideChannelErrors 阻断');
    let scErrPromoteBlocked = false;
    try {
      runDoctor(
        {
          engine: 'antigravity',
          scenarios: ['subagent'],
          out: join(s1bGateRoot, 'out-sc-err-promo'),
          promote: true,
          write: true,
          acceptCapabilityAudit: 'S1b-Delta 与 S1b-Reality 已核查：antigravity.subagent.brain 旁路损坏不可放行 totalDurationMs',
          timeoutSec: 1,
        },
        {
          snapshotsRoot: scErrLive,
          spawnSync: scErrSpawn,
          evaluate: () => ({
            overall: { verdict: 'PASS' },
            verdict: 'PASS',
            candidateMeta: { engineVersions: ['1.0.1'], engineVersionSources: ['probe'], modelIds: ['gemini-3'], configProfiles: ['p'], scenarios: ['subagent'], wireSha256: '0'.repeat(64) },
            scenarios: [{ scenario: 'subagent', drive: 'ok', structural: { skipped: false, verdict: 'CLEAN' } }],
          }),
          stageExpected: ({ stagedRoot }) => {
            mkdirSync(join(stagedRoot, 'antigravity', 'subagent'), { recursive: true });
            writeFileSync(join(stagedRoot, 'antigravity', 'subagent', 'expected.json'), '{"events":[]}\n');
            return { stagedRoot, scenarios: [{ scenario: 'subagent', passed: 1 }] };
          },
          ledgerPath: scErrLedger,
          certificationPath: scErrCert,
          verifyRollback: 'skip',
          log: () => {},
        },
      );
    } catch (err) {
      scErrPromoteBlocked = /SIDE_CHANNEL_ERROR|能力证据硬错误/.test(err instanceof Error ? err.message : String(err));
    }
    assert(scErrPromoteBlocked, '存在 sideChannelError 时 --promote --write 必须阻断且不可被 --accept-capability-audit 绕过');

    // 10) P1-6: 空 baseline 快照目录在 runDoctor 对比期不抛 EVIDENCE_SCHEMA: 快照目录为空，且已声明引擎传损坏/非法能力源必抛错（不被吞掉）
    const emptyBaseLive = join(s1bGateRoot, 'empty-base-live');
    mkdirSync(emptyBaseLive, { recursive: true });
    let noEmptyThrow = true;
    try {
      runDoctor(
        { engine: 'antigravity', scenarios: ['subagent'], out: join(s1bGateRoot, 'out-empty-base-live'), timeoutSec: 1 },
        { snapshotsRoot: emptyBaseLive, spawnSync: scErrSpawn, ledgerPath: scErrLedger, log: () => {} },
      );
    } catch (err) {
      if (String(err).includes('快照目录为空')) noEmptyThrow = false;
    }
    assert(noEmptyThrow, 'runDoctor 遇到空 snapshotsRoot 不得抛出 EVIDENCE_SCHEMA: 快照目录为空');

    let declaredEngineCapErrPropagated = false;
    try {
      runDoctor(
        { engine: 'antigravity', scenarios: ['subagent'], out: join(s1bGateRoot, 'out-corrupt-cap'), timeoutSec: 1 },
        {
          snapshotsRoot: scErrLive,
          spawnSync: makeS1bCandSpawn('1.0.1'),
          protocolDiffAdded: ['subagentTiming'],
          unsupportedCapabilityAuditOptions: { capabilitiesSource: 'export const ENGINE_CAPABILITIES = {};' },
          log: () => {},
        },
      );
    } catch (err) {
      declaredEngineCapErrPropagated = /ENGINE_CAPABILITIES.*antigravity/.test(
        err instanceof Error ? err.message : String(err),
      );
    }
    assert(declaredEngineCapErrPropagated, '已声明引擎的 assessUnsupportedCapabilityRecheck 异常必须向上抛出、不得被吞掉');

    // 11) buildCapabilityAuditReasonContext 分组校验：signalTokens 补齐 fieldDiffs/contradictions/protocolDiffAdded，不与 requiredItems 混并
    const ctx = buildCapabilityAuditReasonContext({
      engine: 'codex',
      censusDiff: { fieldDiffs: { 'in:proc:turn/completed': { addedFields: ['subagentTiming'] } } },
      protocolDiffAdded: ['subagentTiming'],
      unsupportedCapabilityRecheck: {
        audit: { unsupportedSubagentStats: [{ field: 'totalDurationMs', unsupportedCause: 'client-not-connected' }], unsupportedFaces: [] },
      },
    });
    assert(
      ctx.requiredItems.includes('codex.totalDurationMs') &&
        !ctx.requiredItems.includes('in:proc:turn/completed.subagentTiming') &&
        ctx.requiredSignals.includes('subagentTiming'),
      `buildCapabilityAuditReasonContext 分组应严格隔离，实际 ${JSON.stringify(ctx)}`,
    );

    // 11b) 运行期设置切换 S1b 渲染、featureFlag 现场探针漂移检测与参数解析
    assert(
      parseArgs(['--capability-audit', '--engine', 'codex', '--probe-features']).probeFeatures === true,
      '--probe-features 应正确解析',
    );
    assert(
      parseArgs(['--engine', 'opencode', '--scenarios', 'model-hot-switch', '--switch-model-id', 'p/alt']).switchModelId === 'p/alt',
      '--switch-model-id 应正确解析',
    );
    const codexAuditForSwitch = buildUnsupportedCapabilityAudit('codex');
    const codexAuditMd = formatCapabilityAuditMarkdown(codexAuditForSwitch, { standalone: true }).join('\n');
    assert(
      codexAuditMd.includes('settingSwitchEffects') &&
        codexAuditMd.includes('step_model_switching') &&
        codexAuditMd.includes('turn/settings/update'),
      'codex S1b 清单 Markdown 必须列出 settingSwitchEffects、step_model_switching 与 turn/settings/update',
    );
    const driftedProbe = probeWatchedFeatureFlags(codexAuditForSwitch, {
      spawnSyncImpl: () => ({
        status: 0,
        stdout: 'step_model_switching   stable   true\n',
        stderr: '',
      }),
    });
    assert(
      driftedProbe.probed === true &&
        driftedProbe.drifts.length > 0 &&
        driftedProbe.drifts.some((d) => d.key === 'step_model_switching' && d.observedEnabled === true),
      `step_model_switching 翻转成 stable(true) 时 probeWatchedFeatureFlags 必须检出漂移：${JSON.stringify(driftedProbe)}`,
    );
    const ctxWithSwitch = buildCapabilityAuditReasonContext({
      engine: 'codex',
      experimentalDiff: [{ symbol: 'turn/settings/update', status: 'removed' }],
      featureFlagDiff: driftedProbe,
      unsupportedCapabilityRecheck: { audit: codexAuditForSwitch },
    });
    assert(
      ctxWithSwitch.requiredItems.includes('codex.modelSwitchEffect') &&
        ctxWithSwitch.requiredSignals.includes('turn/settings/update') &&
        ctxWithSwitch.requiredSignals.includes('step_model_switching'),
      `buildCapabilityAuditReasonContext 必须纳入 actionable modelSwitchEffect 与 experimental/featureFlag 信号：${JSON.stringify(ctxWithSwitch)}`,
    );
    // 反例：unclassified 设置轴必须进 requiredSignals，且不得被裸 "model" 词绕过
    const unclassifiedCtx = buildCapabilityAuditReasonContext({
      engine: 'codex',
      unsupportedCapabilityRecheck: {
        audit: {
          unsupportedFaces: [{ face: 'thinkingTier', reason: 'test' }],
          nonHotSettingSwitches: [{ engine: 'codex', axis: 'model', declared: 'next-turn', cause: 'unclassified', actionable: true }],
        },
      },
    });
    assert(
      unclassifiedCtx.requiredSignals.includes('codex.modelSwitchEffect'),
      `unclassified 非热切轴必须进入 requiredSignals：${JSON.stringify(unclassifiedCtx)}`,
    );
    let bareModelBlocked = false;
    try {
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：thinkingTier 无变化，本轮 model 输出波动属正常',
        unclassifiedCtx,
      );
    } catch {
      bareModelBlocked = true;
    }
    assert(bareModelBlocked, '裸 "model" 不得绕过 unclassified codex.modelSwitchEffect 信号校验');

    // 反例：featureFlagDiff.errors 必须进入 requiredSignals，且未转正的数组项不得用于绕过校验
    const probeErrCtx = buildCapabilityAuditReasonContext({
      engine: 'codex',
      featureFlagDiff: { probed: false, checked: 0, drifts: [], missing: [], errors: ['codex features list 执行失败（ENOENT）'] },
      unsupportedCapabilityRecheck: { audit: codexAuditForSwitch },
    });
    assert(
      probeErrCtx.requiredSignals.includes('featureFlagProbe'),
      `featureFlagDiff.errors 必须进入 requiredSignals：${JSON.stringify(probeErrCtx)}`,
    );
    let probeErrBypassed = true;
    try {
      validateAcceptReason(
        'capability-audit',
        'S1b-Delta 与 S1b-Reality 已核查：codex.modelSwitchEffect 无变化',
        probeErrCtx,
      );
    } catch {
      probeErrBypassed = false;
    }
    assert(!probeErrBypassed, 'featureFlagDiff.errors 触发时不得用旧例行理由绕过 validateAcceptReason');

    const unpromotedArrayCtx = buildCapabilityAuditReasonContext({
      engine: 'codex',
      featureFlagDiff: [
        { key: 'noise_unpromoted_flag', promoted: false },
        { key: 'step_model_switching', promoted: true },
      ],
      unsupportedCapabilityRecheck: { audit: codexAuditForSwitch },
    });
    assert(
      !unpromotedArrayCtx.requiredSignals.includes('noise_unpromoted_flag') &&
        unpromotedArrayCtx.requiredSignals.includes('step_model_switching'),
      `数组态 featureFlagDiff 必须过滤掉未转正项：${JSON.stringify(unpromotedArrayCtx)}`,
    );

    // computeDoctorExitCode：--probe-features --fail-on-verdict 在漂移/缺失/错误时必须退出 1
    assert(
      computeDoctorExitCode(
        { ok: true, diffBlocking: false, featureFlagProbe: driftedProbe },
        { probeFeatures: true, failOnVerdict: true },
      ) === 1,
      '--probe-features --fail-on-verdict 遇到特性开关漂移必须返回 1',
    );
    assert(
      computeDoctorExitCode(
        { ok: true, diffBlocking: false, featureFlagProbe: { probed: true, checked: 1, drifts: [], missing: [], errors: [] } },
        { probeFeatures: true, failOnVerdict: true },
      ) === 0,
      '--probe-features --fail-on-verdict 零漂移零错误时必须返回 0',
    );

    // parseArgs 边界：--switch-model-id 缺值/吞 flag、model-hot-switch 缺 --switch-model-id 必须前置失败
    let badDoctorSwitchArgs = false;
    try {
      parseArgs(['--engine', 'codex', '--switch-model-id', '--json']);
    } catch {
      badDoctorSwitchArgs = true;
    }
    assert(badDoctorSwitchArgs, '--switch-model-id 后紧跟 --json 必须报错');
    let missingHotSwitchArg = false;
    try {
      parseArgs(['--engine', 'opencode', '--scenarios', 'model-hot-switch']);
    } catch {
      missingHotSwitchArg = true;
    }
    assert(missingHotSwitchArg, '--scenarios model-hot-switch 缺少 --switch-model-id 必须报错');

    // 12) T1 常规升级：live 含 subagent + subagent-stats，收紧 capBaselinePath 后，cand 仅录 subagent 不误报死锁
    const t1Live = join(s1bGateRoot, 't1-live');
    const t1TightBaseline = join(s1bGateRoot, 't1-tight-baseline.json');
    writeFileSync(t1TightBaseline, JSON.stringify({ version: 1, unproven: [] }));
    const kimiSubagentWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-t1' } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-t1', turn: { turn_id: 'ct-t1', usage: { input_other: 90, output: 10 } } } },
    ];
    const kimiStatsWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-t1-s' } },
      { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'agent-t1-s', item: { type: 'tool_call', name: 'ReadFile' } } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'agent-t1-s', turn: { turn_id: 'ct-t1-s', usage: { input_other: 80, output: 20 } } } },
    ];
    mkdirSync(join(t1Live, 'kimi', 'subagent'), { recursive: true });
    writeFileSync(join(t1Live, 'kimi', 'subagent', 'wire.jsonl'), `${kimiSubagentWire.map((f) => JSON.stringify(f)).join('\n')}\n`);
    writeFileSync(
      join(t1Live, 'kimi', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'p' }),
    );
    writeFileSync(
      join(t1Live, 'kimi', 'subagent', 'expected.json'),
      JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
    );
    mkdirSync(join(t1Live, 'kimi', 'subagent-stats'), { recursive: true });
    writeFileSync(join(t1Live, 'kimi', 'subagent-stats', 'wire.jsonl'), `${kimiStatsWire.map((f) => JSON.stringify(f)).join('\n')}\n`);
    writeFileSync(
      join(t1Live, 'kimi', 'subagent-stats', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'p' }),
    );
    writeFileSync(
      join(t1Live, 'kimi', 'subagent-stats', 'expected.json'),
      JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100, totalToolUseCount: 1 } } }] }),
    );
    const makeT1CandSpawn = (wire) => (_cmd, argv) => {
      const dir = argv[argv.indexOf('--output') + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'wire.jsonl'), `${wire.map((f) => JSON.stringify(f)).join('\n')}\n`);
      writeFileSync(
        join(dir, 'snapshot.json'),
        JSON.stringify({
          description: 'cand',
          engineVersion: '1.0.1',
          engineVersionSource: 'probe',
          protocolGen: 'kimi.kap.v1',
          source: 'recorded',
          normalizer: 'kimi.kap.wire',
          driverType: 'adapter',
          modelId: 'kimi-k2',
          configProfile: 'p',
          recordedAt: '2026-11-28T00:00:00.000Z',
        }),
      );
      return { status: 0, stdout: '', stderr: '' };
    };
    const t1OkReport = runDoctor(
      parseArgs(['--engine', 'kimi', '--scenarios', 'subagent', '--out', join(s1bGateRoot, 'out-t1-ok')]),
      { snapshotsRoot: t1Live, spawnSync: makeT1CandSpawn(kimiSubagentWire), capBaselinePath: t1TightBaseline, log: () => {} },
    );
    assert(
      t1OkReport.capabilityEvidence?.hardBlocking === false &&
        t1OkReport.verdict !== 'BLOCKING' &&
        (t1OkReport.capabilityEvidence?.sourceDropped?.length ?? -1) === 0 &&
        t1OkReport.capabilityEvidence?.preservedLiveScenarios?.includes('subagent-stats'),
      `T1 常规升级（仅录 subagent + live 留 subagent-stats）不得死锁，实际 ${JSON.stringify({ verdict: t1OkReport.verdict, cap: t1OkReport.capabilityEvidence })}`,
    );

    const t1LostTokReport = runDoctor(
      parseArgs(['--engine', 'kimi', '--scenarios', 'subagent', '--out', join(s1bGateRoot, 'out-t1-lost')]),
      {
        snapshotsRoot: t1Live,
        spawnSync: makeT1CandSpawn([{ channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'agent-t1' } }]),
        capBaselinePath: t1TightBaseline,
        log: () => {},
      },
    );
    assert(
      t1LostTokReport.capabilityEvidence?.hardBlocking === true &&
        t1LostTokReport.verdict === 'BLOCKING' &&
        t1LostTokReport.capabilityEvidence?.regressions?.some(
          (r) => r.code === 'SOURCE_DROPPED_REGRESSION' && r.key === 'kimi.totalTokens',
        ) &&
        t1LostTokReport.capabilityEvidence?.sourceDropped?.some((d) => d.key === 'kimi.totalTokens'),
      `T1 常规升级若 candidate/subagent 丢 totalTokens 即使保留 subagent-stats 仍必须硬阻断 SOURCE_DROPPED_REGRESSION，实际 ${JSON.stringify({ verdict: t1LostTokReport.verdict, cap: t1LostTokReport.capabilityEvidence })}`,
    );

    // 13) computeDoctorExitCode 在 evaluation.verdict === 'ERROR' 且 --fail-on-verdict 时必须返回 1（无 --fail-on-verdict 时返回 0）
    const piErrLive = join(s1bGateRoot, 'pi-err-live');
    mkdirSync(join(piErrLive, 'pi', 'basic-turn'), { recursive: true });
    writeFileSync(join(piErrLive, 'pi', 'basic-turn', 'wire.jsonl'), `${JSON.stringify({ channel: 'rpc', direction: 'in', payload: { type: 'agent_end' } })}\n`);
    writeFileSync(
      join(piErrLive, 'pi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.6.0', engineVersionSource: 'probe', protocolGen: 'pi.rpc.v1', source: 'recorded', normalizer: 'pi.rpc.wire', driverType: 'adapter', modelId: 'm1', configProfile: 'p' }),
    );
    writeFileSync(join(piErrLive, 'pi', 'basic-turn', 'expected.json'), '[]\n');
    const corruptCapBaseline = join(s1bGateRoot, 'corrupt-cap-baseline.json');
    writeFileSync(corruptCapBaseline, '{not-valid-json');
    const fakePiVitest = join(s1bGateRoot, 'fake-pi-vitest.mjs');
    const fakePiTest = join(s1bGateRoot, 'fake-pi.replay.test.ts');
    writeFileSync(fakePiVitest, '// fake\n');
    writeFileSync(fakePiTest, '// fake\n');
    const errEvalOut = join(s1bGateRoot, 'out-eval-error-exit');
    const errEvalReport = runDoctor(
      parseArgs(['--engine', 'pi', '--scenarios', 'basic-turn', '--evaluate', '--stage-expected-diff', '--fail-on-verdict', '--out', errEvalOut]),
      {
        snapshotsRoot: piErrLive,
        capBaselinePath: corruptCapBaseline,
        vitestEntry: fakePiVitest,
        testFiles: { pi: fakePiTest },
        spawnSync: (_cmd, argv) => {
          const dir = argv[argv.indexOf('--output') + 1];
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'wire.jsonl'), `${JSON.stringify({ channel: 'rpc', direction: 'in', payload: { type: 'agent_end' } })}\n`);
          writeFileSync(
            join(dir, 'snapshot.json'),
            JSON.stringify({
              description: 'cand',
              engineVersion: '1.6.1',
              engineVersionSource: 'probe',
              protocolGen: 'pi.rpc.v1',
              source: 'recorded',
              normalizer: 'pi.rpc.wire',
              driverType: 'adapter',
              modelId: 'm1',
              configProfile: 'p',
              recordedAt: '2026-11-28T00:00:00.000Z',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        },
        evalSpawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'pi', 'basic-turn', 'expected.json'), '[]\n');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    assert(
      errEvalReport.ok === true &&
        errEvalReport.evaluation?.verdict === 'ERROR' &&
        /EVIDENCE_SCHEMA/.test(errEvalReport.evaluation?.error ?? ''),
      `损坏 capBaselinePath 下 --evaluate --stage-expected-diff 应使 evaluation.verdict=ERROR，实际 ${JSON.stringify(errEvalReport.evaluation)}`,
    );
    assert(
      computeDoctorExitCode(errEvalReport, { failOnVerdict: true }) === 1 &&
        computeDoctorExitCode(errEvalReport, { failOnVerdict: false }) === 0,
      'computeDoctorExitCode 在 evaluation.verdict=ERROR 时：--fail-on-verdict 必返回 1，否则返回 0',
    );

    // 14) post-staging evaluation.capabilityEvidence 同步至 report.capabilityEvidence 并渲染 baselineErrors，且 getUpgradeStatus 不误报未晋级
    const syncLive = join(s1bGateRoot, 'sync-live');
    mkdirSync(join(syncLive, 'kimi', 'subagent'), { recursive: true });
    writeFileSync(join(syncLive, 'kimi', 'subagent', 'wire.jsonl'), `${kimiSubagentWire.map((f) => JSON.stringify(f)).join('\n')}\n`);
    writeFileSync(
      join(syncLive, 'kimi', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'p' }),
    );
    writeFileSync(
      join(syncLive, 'kimi', 'subagent', 'expected.json'),
      JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
    );
    const syncOut = join(s1bGateRoot, 'out-post-stage-sync');
    const syncReport = runDoctor(
      parseArgs(['--engine', 'kimi', '--scenarios', 'subagent', '--evaluate', '--stage-expected-diff', '--out', syncOut]),
      {
        snapshotsRoot: syncLive,
        spawnSync: makeT1CandSpawn(kimiSubagentWire),
        capBaselinePath: t1TightBaseline,
        vitestEntry: fakePiVitest,
        testFiles: { kimi: fakePiTest },
        evalSpawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            // 故意不写入 stats，制造 post-staging NATIVE_MAPPING_REGRESSION + UNPROVEN_REGRESSION
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'subagent', 'expected.json'),
              JSON.stringify({ messages: [{ kind: 'tool_call', subagent: {} }] }),
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    assert(
      syncReport.evaluation?.verdict === 'BLOCKED' &&
        syncReport.capabilityEvidence?.evaluatedOnStagedExpected === true &&
        syncReport.capabilityEvidence?.hardBlocking === true &&
        syncReport.verdict === 'BLOCKING',
      `post-staging 阻断必须同步到 report.capabilityEvidence 与 report.verdict=BLOCKING，实际 ${JSON.stringify({ evalV: syncReport.evaluation?.verdict, verdict: syncReport.verdict, capEv: syncReport.capabilityEvidence })}`,
    );
    const syncMd = readFileSync(join(syncOut, 'report.md'), 'utf8');
    assert(
      /\[HARD\] NATIVE_MAPPING_REGRESSION/.test(syncMd) &&
        /\[HARD\] UNPROVEN_REGRESSION/.test(syncMd) &&
        /baselineErrors=2/.test(syncMd),
      `report.md 必须渲染 regressions 与 baselineErrors [HARD] 明细，实际：\n${syncMd}`,
    );
    const stDoctors = join(s1bGateRoot, 'status-doctors');
    const stCandDir = join(stDoctors, 'kimi-sync');
    mkdirSync(stCandDir, { recursive: true });
    writeFileSync(join(stCandDir, 'report.json'), JSON.stringify(syncReport, null, 2));
    const stRes = getUpgradeStatus({
      engine: 'kimi',
      doctorDirRoot: stDoctors,
      ledgerPath: join(s1bGateRoot, 'status-ledger.json'),
      certificationPath: s1bCert,
    });
    assert(
      stRes.engines[0]?.stage === 'BLOCKED_CAPABILITY_EVIDENCE' &&
        !stRes.engines[0]?.missingEvidence?.includes('最新候选尚未通过 --promote --write 晋级'),
      `capabilityEvidence.hardBlocking=true 时 getUpgradeStatus 不得提示「尚未通过 --promote --write 晋级」，实际 ${JSON.stringify(stRes.engines[0])}`,
    );
  } finally {
    rmSync(capAuditRoot, { recursive: true, force: true });
  }

  // 15) --accept-new-baseline 完整闭环：parseArgs / --strict-auto / dry-run / 审阅缺项阻断 / 真实 promote 写活并记 anomalies
  for (const [label, argv, pattern] of [
    ['离开 --promote 传 --accept-new-baseline', ['--engine', 'kimi', '--accept-new-baseline', 'shell-error 新增场景 wire 已核验'], /只能与 --promote 一起使用/],
    ['空 --accept-new-baseline', ['--engine', 'kimi', '--promote', '--accept-new-baseline', '--json'], /缺少理由/],
    ['空洞 --accept-new-baseline', ['--engine', 'kimi', '--promote', '--accept-new-baseline', '已审阅'], /过短或为空洞套话/],
    [
      '--strict-auto 禁 --accept-new-baseline',
      ['--engine', 'kimi', '--strict-auto', '--promote', '--accept-new-baseline', '已核对 shell-error 新增场景 wire 帧'],
      /禁止 --accept-new-baseline/,
    ],
  ]) {
    let denied = false;
    try {
      parseArgs(argv);
    } catch (err) {
      denied = pattern.test(err instanceof Error ? err.message : String(err));
    }
    assert(denied, `${label} 必须在 parseArgs 拒绝`);
  }
  const nbRoot = mkdtempSync(join(tmpdir(), 'doctor-new-baseline-st-'));
  try {
    const nbLive = join(nbRoot, 'live');
    const nbCand = join(nbRoot, 'from');
    const nbLedger = join(nbRoot, 'ledger.json');
    const nbCert = join(nbRoot, 'cert.ts');
    const nbVitest = join(nbRoot, 'fake-vitest.mjs');
    const nbTest = join(nbRoot, 'fake-kimi.replay.test.ts');
    writeFileSync(nbVitest, '// fake\n');
    writeFileSync(nbTest, '// fake\n');
    writeFileSync(nbLedger, JSON.stringify({ version: 1, entries: [] }, null, 2));
    writeFileSync(nbCert, "export const ENGINE_CERTIFIED_VERSIONS = {\n  kimi: ['1.0.0'],\n};\nexport const ENGINE_PROBATION_VERSIONS = {};\n");
    const wireLine = `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'turn.started' } })}\n`;
    mkdirSync(join(nbLive, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(nbLive, 'kimi', 'basic-turn', 'wire.jsonl'), wireLine);
    writeFileSync(
      join(nbLive, 'kimi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'probe-default' }),
    );
    writeFileSync(join(nbLive, 'kimi', 'basic-turn', 'expected.json'), '{"eventTypes":["turn.started"]}\n');
    for (const sc of ['basic-turn', 'shell-error']) {
      mkdirSync(join(nbCand, sc), { recursive: true });
      writeFileSync(join(nbCand, sc, 'wire.jsonl'), wireLine);
      writeFileSync(
        join(nbCand, sc, 'snapshot.json'),
        JSON.stringify({ engineVersion: '1.0.1', engineVersionSource: 'probe', protocolGen: 'kimi.kap.v1', source: 'recorded', normalizer: 'kimi.kap.wire', driverType: 'adapter', modelId: 'kimi-k2', configProfile: 'probe-default', recordedAt: '2026-11-28T00:00:00.000Z' }),
      );
    }
    const nbEvalSpawn = (_cmd, argv, opts) => {
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
      if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
        for (const sc of ['basic-turn', 'shell-error']) {
          const dst = join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', sc);
          mkdirSync(dst, { recursive: true });
          writeFileSync(join(dst, 'expected.json'), '{"eventTypes":["turn.started"]}\n');
        }
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const nbNoSpawn = () => {
      throw new Error('--from 模式不得调用 CLI 录制');
    };
    let unacceptedNbBlocked = false;
    try {
      runDoctor(
        parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,shell-error', '--from', nbCand, '--out', join(nbRoot, 'out-blocked'), '--promote']),
        { snapshotsRoot: nbLive, spawnSync: nbNoSpawn, evalSpawnSync: nbEvalSpawn, testFiles: { kimi: nbTest }, vitestEntry: nbVitest, log: () => {} },
      );
    } catch (err) {
      unacceptedNbBlocked = /BLOCKED/.test(err instanceof Error ? err.message : String(err));
    }
    assert(unacceptedNbBlocked, '新增无基线场景未带 --accept-new-baseline 时 --promote 必须被评估阻断');

    const stubCleanPassEval = (evalArgs) => {
      const scens = ['basic-turn', 'shell-error'];
      return {
        overall: { verdict: 'PASS' },
        candidateMeta: {
          engineVersions: ['1.0.1'],
          engineVersionSources: ['probe'],
          modelIds: ['kimi-k2'],
          configProfiles: ['probe-default'],
          scenarios: scens,
          wireSha256: candidateInputSha256(evalArgs.engine, scens, evalArgs.from),
        },
        scenarios: scens.map((s) => ({ scenario: s, drive: 'ok', structural: { skipped: false, verdict: 'CLEAN' } })),
      };
    };
    const dryMissingPromo = runDoctor(
      parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,shell-error', '--from', nbCand, '--out', join(nbRoot, 'out-dry-promo'), '--promote']),
      { snapshotsRoot: nbLive, spawnSync: nbNoSpawn, evaluate: stubCleanPassEval, log: () => {} },
    );
    assert(
      dryMissingPromo.promotion?.missingBaselineScenarios?.includes('shell-error') &&
        dryMissingPromo.promotion?.blocking?.some((b) => b.includes('shell-error') && b.includes('--accept-new-baseline')),
      `buildPromotion dry-run 必须独立检查并阻断缺失基线场景 shell-error，实际 ${JSON.stringify(dryMissingPromo.promotion)}`,
    );

    let strictNbBlocked = false;
    try {
      runDoctor(
        parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,shell-error', '--from', nbCand, '--out', join(nbRoot, 'out-strict'), '--promote', '--write', '--strict-auto']),
        { snapshotsRoot: nbLive, spawnSync: nbNoSpawn, evalSpawnSync: nbEvalSpawn, testFiles: { kimi: nbTest }, vitestEntry: nbVitest, ledgerPath: nbLedger, certificationPath: nbCert, verifyRollback: 'skip', log: () => {} },
      );
    } catch (err) {
      strictNbBlocked = /--strict-auto/.test(err instanceof Error ? err.message : String(err));
    }
    assert(strictNbBlocked, '--strict-auto 必须拒绝无基线自动晋级');

    let reviewMissingNbBlocked = false;
    try {
      runDoctor(
        parseArgs([
          '--engine',
          'kimi',
          '--scenarios',
          'basic-turn,shell-error',
          '--from',
          nbCand,
          '--out',
          join(nbRoot, 'out-review-miss'),
          '--promote',
          '--write',
          '--accept-new-baseline',
          '已核对 shell-error 新增场景 wire 与 replay 输出符合预期',
          '--accept-review',
          '已核对 basic-turn 的 expected 无语义漂移',
        ]),
        { snapshotsRoot: nbLive, spawnSync: nbNoSpawn, evalSpawnSync: nbEvalSpawn, testFiles: { kimi: nbTest }, vitestEntry: nbVitest, ledgerPath: nbLedger, certificationPath: nbCert, verifyRollback: 'skip', log: () => {} },
      );
    } catch (err) {
      reviewMissingNbBlocked = /缺失：shell-error/.test(err instanceof Error ? err.message : String(err));
    }
    assert(reviewMissingNbBlocked, '--accept-review 漏点名已接受的 new-baseline 场景 shell-error 时必须拒绝');

    const nbSuccessOut = join(nbRoot, 'out-ok');
    const nbSuccess = runDoctor(
      parseArgs([
        '--engine',
        'kimi',
        '--scenarios',
        'basic-turn,shell-error',
        '--from',
        nbCand,
        '--out',
        nbSuccessOut,
        '--promote',
        '--write',
        '--accept-new-baseline',
        '已核对 shell-error 新增场景的 wire 与 replay expected 输出符合非零退出失败映射',
        '--accept-review',
        '已核对 basic-turn 仅无变更，且新增 shell-error 的 replay events 与 status=failed 预期一致',
      ]),
      {
        snapshotsRoot: nbLive,
        spawnSync: nbNoSpawn,
        evalSpawnSync: nbEvalSpawn,
        testFiles: { kimi: nbTest },
        vitestEntry: nbVitest,
        ledgerPath: nbLedger,
        certificationPath: nbCert,
        verifyRollback: 'skip',
        log: () => {},
      },
    );
    const nbLedgerData = JSON.parse(readFileSync(nbLedger, 'utf8'));
    const nbLiveEntry = nbLedgerData.entries.find((e) => e.version === '1.0.1' && e.evidenceStatus === 'live');
    assert(
      nbSuccess.promotion?.written === true &&
        nbSuccess.promotion?.missingBaselineScenarios?.includes('shell-error') &&
        existsSync(join(nbLive, 'kimi', 'shell-error', 'expected.json')) &&
        nbLiveEntry?.anomalies?.some((a) => a.startsWith('accepted-new-baseline:')) &&
        readFileSync(nbCert, 'utf8').includes("kimi: ['1.0.1']") &&
        readFileSync(join(nbSuccessOut, 'report.md'), 'utf8').includes('新增无基线场景已显式接受'),
      '合法 --accept-new-baseline 必须放行晋级、写活 shell-error 并记录台账 anomalies',
    );
  } finally {
    rmSync(nbRoot, { recursive: true, force: true });
  }

  console.log('engine-doctor selftest：全部通过');
}

/** 计算 `engine-doctor` CLI 进程退出码（纯函数，供 `main` 与单测共用）。 */
export function computeDoctorExitCode(report, args = {}) {
  const failed = !report?.ok;
  const featureProbeAnomaly =
    Boolean(args?.probeFeatures) &&
    Boolean(report?.featureFlagProbe) &&
    ((report.featureFlagProbe.drifts?.length ?? 0) > 0 ||
      (report.featureFlagProbe.missing?.length ?? 0) > 0 ||
      (report.featureFlagProbe.errors?.length ?? 0) > 0);
  const blocked =
    (Boolean(args?.failOnVerdict) &&
      (Boolean(report?.diffBlocking) ||
        report?.inconclusive === true ||
        report?.capabilityEvidence?.hardBlocking === true ||
        featureProbeAnomaly ||
        report?.evaluation?.verdict === 'BLOCKED' ||
        report?.evaluation?.verdict === 'ERROR')) ||
    report?.strictAuto?.ok === false;
  return failed || blocked ? 1 : 0;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      selftest();
      return;
    } catch (err) {
      console.error(`engine-doctor selftest 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (args.incident !== undefined) {
    try {
      const result = runIncidentReplay({ incidentDir: args.incident, timeoutSec: args.timeoutSec });
      console.log(args.json ? JSON.stringify(result, null, 2) : `incident [${result.engine}]: passed=${String(result.passed)} reproduced=${result.reproducedCodes.join(', ') || '-'}`);
      process.exit(result.passed ? 0 : 1);
    } catch (err) {
      console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }
  if (args.promoteIncident !== undefined) {
    try {
      const res = promoteIncidentFixture({
        incidentDir: args.promoteIncident,
        confirm: args.confirm,
        id: args.id,
        engineOverride: args.engine,
      });
      console.log(args.json ? JSON.stringify(res, null, 2) : `promoted non-certified incident fixture: ${res.dest}`);
      process.exit(0);
    } catch (err) {
      console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }
  if (args.status) {
    const status = getUpgradeStatus({ engine: args.engine, out: args.out });
    console.log(args.json ? JSON.stringify(status, null, 2) : formatStatusMarkdown(status));
    return;
  }
  if (args.capabilityAudit) {
    if (args.engine === undefined) {
      console.error('engine-doctor: --capability-audit 需要指定 --engine <id>');
      process.exit(2);
    }
    try {
      const audit = buildUnsupportedCapabilityAudit(args.engine);
      const env = buildCandidateEnv(args.candidate);
      const featureFlagProbe =
        args.probeFeatures === true ? probeWatchedFeatureFlags(audit, { env }) : undefined;
      const ledger = existsSync(LEDGER_PATH) ? readLedger(LEDGER_PATH) : { entries: [] };
      const liveEntry = ledger.entries.find(
        (entry) => entry.engine === args.engine && (entry.evidenceStatus ?? 'live') === 'live',
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              ...audit,
              baselineVersion: liveEntry?.version ?? null,
              ...(featureFlagProbe ? { featureFlagProbe } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          formatCapabilityAuditMarkdown(audit, {
            standalone: true,
            baselineVersion: liveEntry?.version,
            ...(featureFlagProbe ? { featureFlagProbe } : {}),
          }).join('\n'),
        );
      }
      if (
        args.failOnVerdict === true &&
        featureFlagProbe &&
        (featureFlagProbe.drifts.length > 0 ||
          featureFlagProbe.missing.length > 0 ||
          featureFlagProbe.errors.length > 0)
      ) {
        process.exitCode = 1;
      }
      return;
    } catch (err) {
      console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }
  if (args.help || args.engine === undefined) {
    console.log(
      `用法：node scripts/engine-doctor.mjs --engine ${DOCTOR_ENGINES.join('|')}（T2：${DOCTOR_T2_ENGINES.join('|')}） [--candidate <bin目录> | --from <已录制目录>] ` +
        `[--scenarios ${DOCTOR_SCENARIOS.join(',')}] [--out <dir>] [--engine-version <v>] [--model-id <id>] [--switch-model-id <id>] [--probe-features] ` +
        `[--timeout 600] [--repeat 1-${MAX_REPEAT}] [--retry 0-${MAX_RETRY}] [--evaluate] [--stage-expected-diff] [--strict-auto] [--promote [--write]] ` +
        `[--formal-scenarios <a,b>] [--accept-structural-change <理由>] [--accept-new-baseline <理由>] [--accept-review <理由>] [--accept-capability-audit <理由>] [--json] [--fail-on-verdict]\n` +
        `      node scripts/engine-doctor.mjs --status [--engine <engine>] [--out <dir>] [--json]\n` +
        `      node scripts/engine-doctor.mjs --capability-audit --engine <engine> [--candidate <bin目录>] [--probe-features] [--fail-on-verdict] [--json]\n` +
        `      node scripts/engine-doctor.mjs --selftest\n` +
        `  --from <目录> 复用既有录制目录（支持 <dir>/<scenario> 或 <dir>/<engine>/<scenario>）重跑评估/晋级，不重新 spawn CLI\n` +
        `  --repeat <n>  每个场景重复录制 n 次（1-${MAX_REPEAT}），用 run1 vs runN 算方差地板\n` +
        `  --retry <n>   单场景瞬态失败（上游 5xx / 流断开按 E_RECORD_FAILED）自动重跑 n 次（0-${MAX_RETRY}，默认 0）\n` +
        `  --evaluate    录制后跑候选语义评估（eval 驱动，不覆盖基线、不重算 expected）\n` +
        `  --stage-expected-diff\n` +
        `                在隔离 staging 试算 expected.json 并对比基线（CLEAN/VALUE_ONLY/SEMANTIC_CHANGED）\n` +
        `  --strict-auto Class-A 严控模式：禁止 --accept-structural-change / --graduate / --engine-version / --repeat 1，\n` +
        `                且遇到 diffBlocking / modelMismatch / unclassifiedFrames / SEMANTIC_CHANGED / NO_BASELINE 立即阻断并提示转交高阶（Class-B/C）\n` +
        `  --promote     打印晋级迁移计划（归档哪个版本/写哪些场景/清单建议行），不落盘\n` +
        `  --formal-scenarios <a,b>\n` +
        `                台账声明的**正式**场景集（默认沿用现 live 台账声明 ∩ 候选，否则取全部候选）；\n` +
        `                候选里多出的辅助探针仍写入 live，但不进认证集、不参与 evidenceSha256\n` +
        `  --write       仅与 --promote 同用；真正调用 engine-evidence 的 promote()\n` +
        `                （要求录制的 engineVersionSource 全为 probe，显式 --engine-version 会被拒绝）\n` +
        `  --accept-structural-change <理由>\n` +
        `                候选 wire 相对基线有结构变化时，显式确认「已逐条审阅且可接受」（必须点名受影响场景/帧或字段）；\n` +
        `                理由写进认证台账 anomalies。不带它则 --promote --write 直接拒绝。\n` +
        `  --accept-new-baseline <理由>\n` +
        `                首次录得且尚无 live 基线的场景，显式确认「已人工核验候选 wire/expected」（必须点名场景及依据）；\n` +
        `                理由写进认证台账 anomalies。--strict-auto 严控模式严格禁止该选项。\n` +
        `  --accept-review <理由>\n` +
        `                语义评估为 REVIEW 时，显式写明具体审阅依据（点名场景/帧或字段）后才允许 --promote --write。\n` +
        `  --accept-capability-audit <理由>\n` +
        `                S1b 能力复查为 required 时，显式写明 S1b-Delta/S1b-Reality 核查结论并点名受影响能力项或子键。`,
    );
    process.exit(args.help ? 0 : 2);
  }
  let report;
  try {
    report = runDoctor(args);
    // 覆盖快照（引擎 × 场景总表）：体检报告直接给出「这次候选所在的覆盖盘面」，
    // 不用再单独跑一次 engine:coverage。只带汇总，不带 94 行明细。
    report.coverage = coverageSummary();
  } catch (err) {
    console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatDoctorMarkdown(report));
  process.exit(computeDoctorExitCode(report, args));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
