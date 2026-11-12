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
 *   node scripts/engine-doctor.mjs --selftest
 *
 * 退出码：0 = 全部场景录制成功且（--fail-on-verdict 下）无 BLOCKING / INCONCLUSIVE；
 * 1 = 有场景失败或（--fail-on-verdict）存在 BLOCKING / INCONCLUSIVE / 语义评估 BLOCKED；
 * 2 = 参数/环境错误（含 --promote 的来源/证据不合格）。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluateCandidate } from './engine-candidate-eval.mjs';
import { evidenceSha256, promote as promoteEvidence } from './engine-evidence.mjs';
import { buildReport, formatMarkdown } from './engine-wire-diff.mjs';
import { buildCoverage, coverageSummary } from './engine-scenario-coverage.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RECORDER = join(ROOT, 'scripts', 'engine-wire-recorder.mjs');
const SNAPSHOTS = join(ROOT, 'test', 'snapshots');

export const DOCTOR_ENGINES = Object.freeze(['dsh', 'kimi', 'omp', 'claude', 'codex', 'antigravity']);
/**
 * 可做**候选体检**的 T2 引擎（不进入 T1 常备名单、不承担 10 场景默认要求）：
 * 它们有录制通道与回放通道，升级验证只需对显式指定的场景负责。
 */
export const DOCTOR_T2_ENGINES = Object.freeze(['pi', 'opencode', 'qoder']);

export const DOCTOR_SCENARIOS = Object.freeze([
  'basic-turn',
  'edit',
  'question',
  'question-multi',
  'cancel',
  'approval',
  'shell',
  'shell-error',
  'steer',
  'subagent',
]);

/**
 * 按引擎追加的必需场景（`scripts/engine-scenario-extras.json`，与矩阵共用同一份）。
 *
 * 为什么不在 DOCTOR_SCENARIOS 里直接加 `plan`：那会对 omp（无 plan 轴）与 dsh（上游受限）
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

export function scenariosFor(engine) {
  return [...DOCTOR_SCENARIOS, ...(SCENARIO_EXTRAS[engine] ?? [])];
}

/** 重复录制上限：再多也只是烧 token，方差地板 n<=5 足够暴露时序/文案抖动。 */
export const MAX_REPEAT = 5;

export function parseArgs(argv) {
  const args = {
    engine: undefined,
    candidate: undefined,
    scenarios: [...DOCTOR_SCENARIOS],
    /** 用户是否显式传了 --scenarios（决定要不要按引擎补 extras）。 */
    scenariosExplicit: false,
    out: undefined,
    engineVersion: undefined,
    timeoutSec: 600,
    repeat: 1,
    evaluate: false,
    promote: false,
    write: false,
    acceptStructuralChange: undefined,
    json: false,
    failOnVerdict: false,
    selftest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--engine') args.engine = argv[++i];
    else if (flag === '--candidate') args.candidate = argv[++i];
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
    } else if (flag === '--evaluate') args.evaluate = true;
    else if (flag === '--promote') args.promote = true;
    else if (flag === '--accept-structural-change') {
      const value = argv[++i];
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--accept-structural-change 缺少理由：可以接受结构变化，但必须写明看了什么、为什么可接受');
      }
      args.acceptStructuralChange = value.trim();
    }
    else if (flag === '--write') args.write = true;
    else if (flag === '--json') args.json = true;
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
    if (args.scenarios.length === 0) {
      throw new Error(
        `${args.engine} 还没有任何真机录制夹具，无法推断体检场景；请显式 --scenarios（先按录制器录一轮）`,
      );
    }
  }
  if (args.write && !args.promote) throw new Error('--write 只能与 --promote 一起使用');
  if (args.acceptStructuralChange !== undefined && !args.promote) {
    throw new Error('--accept-structural-change 只能与 --promote 一起使用（它记录晋级时对结构变化的审阅理由）');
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

/** 录一次（`--repeat` 的单个运行）：返回状态、元数据与对基线的结构差异。 */
function recordOnce({ spawn, engine, scenario, output, baseline, args, env }) {
  const result = spawn(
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
    ],
    { cwd: ROOT, env, encoding: 'utf8', timeout: args.timeoutSec * 1000, stdio: 'pipe' },
  );
  const status = result.status === 0 ? 'recorded' : 'failed';
  const meta = status === 'recorded' ? readJson(join(output, 'snapshot.json')) : undefined;
  let diff;
  if (status === 'recorded' && existsSync(join(baseline, 'wire.jsonl'))) {
    try {
      diff = buildReport(baseline, output);
    } catch (err) {
      diff = { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return {
    status,
    meta,
    diff,
    ...(status === 'failed'
      ? { stderr: tail(result.stderr), stdout: tail(result.stdout) }
      : {}),
  };
}

/**
 * 方差地板：同版本重复录制 run1 vs runN 的结构差异。
 *
 * 只有「方差 < 本次与基线的差异」时，基线差异才能归因到版本；否则结论必须
 * INCONCLUSIVE（时序/文案抖动足以制造同样大的差异）。
 */
export function computeVariance(runs) {
  const recorded = runs.filter((run) => run.status === 'recorded');
  if (recorded.length < 2) return undefined;
  const first = recorded[0];
  const last = recorded[recorded.length - 1];
  try {
    const report = buildReport(first.output, last.output);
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

/** 把 doctor 的 `<out>/<scenario>` 布局装配成 promote/eval 需要的 `<root>/<engine>/<scenario>`。 */
function stageRecordings(outDir, engine, scenarios, targetRoot) {
  for (const scenario of scenarios) {
    const source = join(outDir, scenario);
    const target = join(targetRoot, engine, scenario);
    mkdirSync(target, { recursive: true });
    for (const file of ['wire.jsonl', 'snapshot.json', 'expected.json']) {
      if (existsSync(join(source, file))) cpSync(join(source, file), join(target, file));
    }
  }
  return targetRoot;
}

/** 录制后语义评估：装配临时候选根 → 调 engine-candidate-eval（不覆盖基线）。 */
function buildEvaluation({ args, outDir, engine, scenarios, io, log }) {
  const recorded = scenarios.filter((item) => item.status === 'recorded');
  if (recorded.length === 0) {
    return { verdict: 'SKIPPED', note: '没有录制成功的场景，跳过语义评估。' };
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
    const result = evaluate(
      {
        engine,
        from: viewRoot,
        out: join(outDir, 'candidate-eval'),
        timeoutSec: args.timeoutSec,
        json: false,
        dryRun: io.evaluateDryRun === true,
      },
      {
        baselineRoot: io.snapshotsRoot,
        spawnSync: io.evalSpawnSync,
        testFiles: io.testFiles,
        log,
      },
    );
    const verdict = result?.overall?.verdict ?? 'ERROR';
    return {
      ok: verdict !== 'BLOCKED',
      verdict,
      outDir: result?.outDir,
      expectedRecomputed: result?.expectedRecomputed === true,
      note: result?.note,
      scenarios: (result?.scenarios ?? []).map((row) => ({
        scenario: row.scenario,
        drive: row.drive,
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

/**
 * 晋级：dry-run 只打印计划；`--write` 才调用 engine-evidence 的 promote()。
 *
 * 来源纪律：recorder 只有在**未显式传 --engine-version** 时才会 probe 版本；
 * 传了即 `engineVersionSource: 'flag'`。flag 不是现场证据，本函数拒绝。
 */
function buildPromotion({ args, outDir, snapshotsRoot, engine, scenarios, io }) {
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
  const names = recorded.map((item) => item.scenario).sort();
  // 结构变化审计：晋级 = 把候选 wire 烤成新真值。若候选相对 live 基线有结构差异
  // （新增/删除帧、字段类型变化、工具形态变化），必须先显式审阅并给出理由，
  // 否则「换个版本重录一次」就能把上游的静默协议漂移固化成期望值。
  // 注意：这不是「新帧检测」——`engine-wire-diff` 早就把新增帧判 BLOCKING；
  // 这里堵的是「检测到之后的动作」：把 blocking 硬写成空数组直接晋级。
  const structural = [];
  for (const item of recorded) {
    const liveWire = join(snapshotsRoot, engine, item.scenario, 'wire.jsonl');
    const candidateWire = join(item.output, 'wire.jsonl');
    if (!existsSync(liveWire) || !existsSync(candidateWire)) continue; // 新引擎/新场景没有基线可比
    let report;
    try {
      report = buildReport(liveWire, candidateWire);
    } catch {
      continue; // 解析失败交给回放阶段判红，这里不重复造错
    }
    const count = Number(report?.summary?.structural ?? 0);
    if (count > 0) {
      structural.push({
        scenario: item.scenario,
        structural: count,
        frames: (report.frames ?? []).slice(0, 5).map((frame) => frame.label),
      });
    }
  }
  const acceptReason = args.acceptStructuralChange;
  const blocking =
    acceptReason === undefined
      ? structural.map(
          (item) =>
            `${item.scenario}：${item.structural} 处 wire 结构变化（${item.frames.join(' / ')}）`,
        )
      : [];
  const viewRoot = mkdtempSync(join(tmpdir(), 'cs-doctor-promote-'));
  try {
    stageRecordings(outDir, engine, names, viewRoot);
    const missing = ['expected.json'].filter((file) =>
      recorded.some((item) => !existsSync(join(item.output, file))),
    );
    const hasExpected = missing.length === 0;
    const sha = hasExpected
      ? (io.evidenceSha256 ?? evidenceSha256)(engine, names, viewRoot)
      : undefined;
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
    if (args.write !== true) {
      return {
        dryRun: true,
        written: false,
        engine,
        version,
        scenarios: names,
        evidenceSha256: sha ?? null,
        missingFiles: missing,
        archived,
        manifestLine,
        structural,
        blocking,
        nextSteps: [
          ...(blocking.length > 0
            ? [
                `候选相对基线有 ${blocking.length} 个场景的结构变化：逐条看 wire diff，确认是上游有意变更后，` +
                  '带 --accept-structural-change "<看了什么、为什么可接受>" 重新执行才会真正晋级。',
              ]
            : []),
          '补齐 expected.json 后加 --write 才会真正调用 promote()。',
          `把清单行写进 src/shared/engineCertification.ts：${manifestLine}`,
          'npx vitest run test/engineCertification.snapshots.test.ts',
        ],
      };
    }
    if (blocking.length > 0) {
      throw new Error(
        `--promote --write 拒绝：候选相对基线存在结构变化但未审阅 ——\n  ${blocking.join('\n  ')}\n` +
          '先跑 node scripts/engine-wire-diff.mjs --old <基线> --new <候选> 逐条确认；' +
          '确实可接受时加 --accept-structural-change "<理由>"（理由会写进台账 anomalies）。',
      );
    }
    if (!hasExpected) {
      throw new Error(
        '--promote --write 需要候选三件套（wire.jsonl + snapshot.json + expected.json）：' +
          '录制器按纪律不写 expected.json。请先按 S4 把候选 wire 装进基线根并显式授权 ' +
          'CS_SNAPSHOT=refresh CS_SNAPSHOT_ALLOW_WRITE=1 重算、逐条审阅后，再对含三件套的候选目录晋级。',
      );
    }
    const promote = io.promote ?? promoteEvidence;
    const result = promote({
      candidateRoot: viewRoot,
      liveRoot: snapshotsRoot,
      engine,
      verdict: {
        blocking,
        evidenceSha256: sha,
        engineVersionSource: 'probe',
        ...(acceptReason === undefined
          ? {}
          : { anomalies: [{ kind: 'accepted-structural-change', reason: acceptReason, structural }] }),
      },
      ...(io.ledgerPath === undefined ? {} : { ledgerPath: io.ledgerPath }),
    });
    return {
      dryRun: false,
      written: true,
      engine,
      version,
      scenarios: names,
      evidenceSha256: result?.entry?.evidenceSha256 ?? sha,
      archived: result?.archived ?? archived,
      manifestLine: result?.manifestLine ?? manifestLine,
      ledgerEntries: result?.ledger?.entries?.length,
      structural,
      acceptedStructuralChange: acceptReason ?? null,
      nextSteps: result?.nextSteps ?? [],
    };
  } finally {
    rmSync(viewRoot, { recursive: true, force: true });
  }
}

export function runDoctor(args, io = {}) {
  // `--json` 时进度必须走 stderr：stdout 只能有 JSON，否则消费方 `JSON.parse(stdout)`
  // 会被进度行污染（`--json > out.json` 的常见用法会直接炸）。
  const log = io.log ?? ((line) => (args.json ? console.error(line) : console.log(line)));
  const spawn = io.spawnSync ?? spawnSync;
  const engine = args.engine;
  const snapshotsRoot = io.snapshotsRoot ?? SNAPSHOTS;
  const repeat = args.repeat ?? 1;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(args.out ?? join(ROOT, '.dev', 'engine-doctor', `${engine}-${stamp}`));
  mkdirSync(outDir, { recursive: true });

  const env = { ...process.env };
  if (args.candidate !== undefined) {
    const candidate = resolve(args.candidate);
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new Error(`--candidate 必须是存在的 bin 目录：${args.candidate}`);
    }
    env.PATH = `${candidate}${delimiter}${env.PATH ?? ''}`;
  }

  const scenarios = [];
  for (const scenario of args.scenarios) {
    const baseline = join(snapshotsRoot, engine, scenario);
    const runs = [];
    for (let run = 1; run <= repeat; run += 1) {
      const output = run === 1 ? join(outDir, scenario) : join(outDir, `repeat-${run}`, scenario);
      const runLabel = run === 1 ? '' : `（第 ${run}/${repeat} 次）`;
      log(
        `[doctor] ${engine}/${scenario}${runLabel}: 录制中…（真实引擎调用，会产生 token 用量）`,
      );
      const recorded = recordOnce({ spawn, engine, scenario, output, baseline, args, env });
      runs.push({
        run,
        output,
        status: recorded.status,
        engineVersion: recorded.meta?.engineVersion,
        engineVersionSource: recorded.meta?.engineVersionSource,
        protocolGen: recorded.meta?.protocolGen,
        ...(recorded.diff === undefined ? {} : { diff: recorded.diff }),
        ...(recorded.stderr === undefined ? {} : { stderr: recorded.stderr, stdout: recorded.stdout }),
      });
      log(
        `[doctor] ${engine}/${scenario}${runLabel}: ${recorded.status}${
          recorded.diff?.frames !== undefined
            ? `（结构差异 ${recorded.diff.frames.length} 个 label）`
            : ''
        }`,
      );
      // 首次录制失败时后续重复只烧 token；直接停。
      if (recorded.status !== 'recorded') break;
    }
    const primary = runs[0];
    const variance = computeVariance(runs);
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
      ...(variance === undefined ? {} : { variance }),
      inconclusive,
      ...(primary.stderr === undefined
        ? {}
        : { stderr: primary.stderr, stdout: primary.stdout }),
    });
  }

  const report = {
    engine,
    candidate: args.candidate === undefined ? undefined : resolve(args.candidate),
    // 场景清单从哪来：显式传入 / T1 常备清单 / T2 已录夹具推断（读报告即可复核体检范围）。
    scenarioSource: args.scenarioSource ?? 'explicit',
    generatedAt: new Date().toISOString(),
    outDir,
    repeat,
    ok: scenarios.every((item) => item.status === 'recorded'),
    diffChanged: scenarios.some((item) => (item.diff?.frames?.length ?? 0) > 0),
    // 只有 BLOCKING / INCONCLUSIVE 才阻断；REVIEW（仅值/疑似搬家）留人工审阅。
    diffBlocking: scenarios.some(
      (item) => item.diff?.verdict === 'BLOCKING' || item.diff?.verdict === 'INCONCLUSIVE',
    ),
    // 方差 >= 本次与基线的差异 → 该场景不可归因（n>1 才有方差）。
    inconclusive: scenarios.some((item) => item.inconclusive === true),
    scenarios,
  };
  // 机读结论：FAILED / BLOCKING / INCONCLUSIVE / REVIEW / CLEAN。
  // INCONCLUSIVE 单独成级（不并进 BLOCKING）：它表示「证据不足以归因」，不是「确认破坏」。
  report.verdict = !report.ok
    ? 'FAILED'
    : report.diffBlocking
      ? 'BLOCKING'
      : report.inconclusive
        ? 'INCONCLUSIVE'
        : scenarios.some((item) => item.diff?.verdict === 'REVIEW')
          ? 'REVIEW'
          : 'CLEAN';
  if (args.evaluate === true) {
    report.evaluation = buildEvaluation({ args, outDir, engine, scenarios, io, log });
  }
  if (args.promote === true) {
    if (report.inconclusive) {
      throw new Error('存在不可归因方差（INCONCLUSIVE），拒绝晋级：请先加大 --repeat 看清抖动或消除差异');
    }
    if (report.evaluation?.verdict === 'BLOCKED') {
      throw new Error('语义评估 BLOCKED，拒绝晋级');
    }
    report.promotion = buildPromotion({ args, outDir, snapshotsRoot, engine, scenarios, io });
  }
  // 覆盖盘面必须进**落盘报告**（不只是 stdout）：读 report.json 的消费方同样需要它。
  report.coverage = coverageSummary();
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.md'), `${formatDoctorMarkdown(report)}\n`);
  return report;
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
      `| ${item.scenario} | ${item.status}${item.inconclusive === true ? '（INCONCLUSIVE）' : ''} | ${
        item.engineVersion ?? '-'
      } | ${item.protocolGen ?? '-'} | ${summary?.added ?? '-'} | ${summary?.removed ?? '-'} | ${
        summary?.['type-changed'] ?? '-'
      } | ${summary?.moved ?? '-'} | ${varianceCell} |`,
    );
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
      `- 场景：${promotion.scenarios.join(', ')}`,
      `- evidenceSha256：${promotion.evidenceSha256 ?? '(缺少 expected.json，未计算)'}`,
    );
    if (promotion.missingFiles?.length > 0) {
      lines.push(`- 缺失文件：${promotion.missingFiles.join(', ')}`);
    }
    if ((promotion.blocking ?? []).length > 0) {
      lines.push('- **晋级被结构变化阻断**（未审阅）：', ...promotion.blocking.map((item) => `  - ${item}`));
    } else if ((promotion.structural ?? []).length > 0) {
      lines.push(
        `- 结构变化已显式接受（${promotion.acceptedStructuralChange ?? '理由缺失'}）：` +
          promotion.structural.map((item) => `${item.scenario} ${item.structural} 处`).join('，'),
      );
    }
    lines.push('', '| 场景 | 归档版本 | 归档路径 |', '| --- | --- | --- |');
    for (const row of promotion.archived ?? []) {
      lines.push(`| ${row.scenario} | ${row.version} | \`${row.archivePath}\` |`);
    }
    lines.push('', `清单建议行：\`${promotion.manifestLine}\``);
    if (promotion.ledgerEntries !== undefined) {
      lines.push(`- 台账条目数：${promotion.ledgerEntries}`);
    }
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

function selftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const parsed = parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,approval', '--json']);
  assert(parsed.engine === 'kimi', 'engine 解析失败');
  assert(parsed.scenarios.join(',') === 'basic-turn,approval', 'scenarios 解析失败');
  assert(parsed.json === true, 'json 解析失败');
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
  // 一个夹具都没有的 T2（如 qoder）必须拒绝，提示先录一轮。
  const piAuto = parseArgs(['--engine', 'pi']);
  assert(
    piAuto.scenarios.join(',') === recordedScenariosFor('pi').join(','),
    'T2 未显式场景时应推断为已 recorded 的场景',
  );
  assert(piAuto.scenarios.length > 0, 'pi 应有真机场景可推断');
  assert(
    parseArgs(['--engine', 'pi', '--scenarios', 'basic-turn']).scenarios.join(',') === 'basic-turn',
    'T2 显式场景应原样保留',
  );
  const qoderAuto = recordedScenariosFor('qoder');
  assert(qoderAuto.length === 0, 'qoder 目前没有 recorded 夹具（用于验证拒绝路径）');
  bad = false;
  try {
    parseArgs(['--engine', 'qoder']);
  } catch {
    bad = true;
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
  // 认证是证据结论 —— T2 引擎（opencode / pi / qoder）可以有 probe 认证与回放证据，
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
      { spawnSync: fakeSpawn, log: () => {} },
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
        payload: { type: 'demo', n: 1, ...(extra ? { extra: true } : {}) },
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
          ...overrides,
        })}\n`,
      );
    };
    const baselineRoot = join(featureDir, 'baseline');
    mkdirSync(join(baselineRoot, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(baselineRoot, 'kimi', 'basic-turn', 'wire.jsonl'), fixtureWire(false));
    writeFileSync(
      join(baselineRoot, 'kimi', 'basic-turn', 'snapshot.json'),
      `${JSON.stringify({ engineVersion: '1.0.0', protocolGen: 'selftest.v1', source: 'recorded', normalizer: 'demo' })}\n`,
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
    const liveSnapshotBefore = readFileSync(
      join(baselineRoot, 'kimi', 'basic-turn', 'snapshot.json'),
      'utf8',
    );
    const promoteReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: promoteOut,
        timeoutSec: 1,
        promote: true,
        write: false,
      },
      { spawnSync: probeSpawn, snapshotsRoot: baselineRoot, log: () => {} },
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

    // 录制器按纪律不写 expected.json → --write 必须拒绝，而不是伪造证据晋级。
    bad = false;
    try {
      runDoctor(
        {
          engine: 'kimi',
          scenarios: ['basic-turn'],
          out: join(featureDir, 'promote-write-refuse'),
          timeoutSec: 1,
          promote: true,
          write: true,
        },
        { spawnSync: probeSpawn, snapshotsRoot: baselineRoot, log: () => {} },
      );
    } catch (err) {
      bad = /expected\.json/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--promote --write 缺少 expected.json 时必须拒绝');

    // 三件套齐全时 --write 必须真的调用 promote()（注入 fake，不写 test/snapshots）。
    const completeSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'wire.jsonl'), fixtureWire(false));
      writeMeta(output);
      writeFileSync(join(output, 'expected.json'), '{}\n');
      return { status: 0, stdout: '', stderr: '' };
    };
    let promoteCall;
    const writeReport = runDoctor(
      {
        engine: 'kimi',
        scenarios: ['basic-turn'],
        out: join(featureDir, 'promote-write-ok'),
        timeoutSec: 1,
        promote: true,
        write: true,
      },
      {
        spawnSync: completeSpawn,
        snapshotsRoot: baselineRoot,
        log: () => {},
        promote: (input) => {
          promoteCall = input;
          return {
            entry: { evidenceSha256: input.verdict.evidenceSha256 },
            ledger: { entries: [{}] },
            archived: [],
            manifestLine: `  kimi: ['2.0.0'],`,
            nextSteps: [],
          };
        },
      },
    );
    assert(promoteCall !== undefined, '--promote --write 必须调用 promote()');
    assert(promoteCall.verdict.blocking.length === 0, 'verdict.blocking 必须为空');
    assert(promoteCall.verdict.engineVersionSource === 'probe', 'verdict 来源必须是 probe');
    assert(/^[0-9a-f]{64}$/.test(promoteCall.verdict.evidenceSha256), 'verdict 必须带三件套 sha');
    assert(promoteCall.liveRoot === baselineRoot, 'promote 的 liveRoot 传错');
    assert(writeReport.promotion?.written === true, '--promote --write 后 written 必须为 true');

    // 结构变化未审阅时：dry-run 必须列出 blocking，--write 必须拒绝，
    // 带 --accept-structural-change 才放行且理由进 anomalies（防「重录一次就把漂移烤成真值」）。
    const structuralSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'wire.jsonl'),
        fixtureWire(true) +
          `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'usage', n: 1 } })}\n`,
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
      { spawnSync: structuralSpawn, snapshotsRoot: baselineRoot, log: () => {} },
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
        { spawnSync: structuralSpawn, snapshotsRoot: baselineRoot, log: () => {} },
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
        acceptStructuralChange: '上游 2.0.0 新增 usage 帧，已按 wire diff 逐条确认',
      },
      {
        spawnSync: structuralSpawn,
        snapshotsRoot: baselineRoot,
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
      acceptedCall?.verdict.anomalies?.[0]?.kind === 'accepted-structural-change',
      '接受结构变化的理由必须写进 verdict.anomalies（进台账）',
    );
    bad = false;
    try {
      parseArgs(['--engine', 'kimi', '--accept-structural-change', 'x']);
    } catch (err) {
      bad = /只能与 --promote 一起使用/.test(err instanceof Error ? err.message : String(err));
    }
    assert(bad, '--accept-structural-change 离开 --promote 必须拒绝');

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

  console.log('engine-doctor selftest：全部通过');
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
  if (args.help || args.engine === undefined) {
    console.log(
      `用法：node scripts/engine-doctor.mjs --engine ${DOCTOR_ENGINES.join('|')}（T2：${DOCTOR_T2_ENGINES.join('|')}） [--candidate <bin目录>] ` +
        `[--scenarios ${DOCTOR_SCENARIOS.join(',')}] [--out <dir>] [--engine-version <v>] ` +
        `[--timeout 600] [--repeat 1-${MAX_REPEAT}] [--evaluate] [--promote [--write]] ` +
        `[--accept-structural-change <理由>] [--json] [--fail-on-verdict]\n` +
        `      node scripts/engine-doctor.mjs --selftest\n` +
        `  --repeat <n>  每个场景重复录制 n 次（1-${MAX_REPEAT}），用 run1 vs runN 算方差地板\n` +
        `  --evaluate    录制后跑候选语义评估（eval 驱动，不覆盖基线、不重算 expected）\n` +
        `  --promote     打印晋级迁移计划（归档哪个版本/写哪些场景/清单建议行），不落盘\n` +
        `  --write       仅与 --promote 同用；真正调用 engine-evidence 的 promote()\n` +
        `                （要求录制的 engineVersionSource 全为 probe，显式 --engine-version 会被拒绝）\n` +
        `  --accept-structural-change <理由>\n` +
        `                候选 wire 相对基线有结构变化时，显式确认「已逐条审阅且可接受」；\n` +
        `                理由写进认证台账 anomalies。不带它则 --promote --write 直接拒绝。`,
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
  const failed = !report.ok;
  const blocked =
    args.failOnVerdict &&
    (report.diffBlocking || report.inconclusive === true || report.evaluation?.verdict === 'BLOCKED');
  process.exit(failed || blocked ? 1 : 0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
