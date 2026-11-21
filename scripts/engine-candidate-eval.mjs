#!/usr/bin/env node
/**
 * engine-candidate-eval — 候选引擎 wire 的**不覆盖基线**语义评估。
 *
 * 场景：`engine-doctor` 用候选 CLI 录到 `wire.jsonl` + `snapshot.json` 后，需要在
 * **不碰 `test/snapshots/**`** 的前提下回答两个问题：
 *   1. 真实适配器拿到这段候选 wire 会不会报错（语义层驱动）；
 *   2. 与基线相比 wire 的**结构**变了什么（字段增删/类型变化/method 变化）。
 *
 * 为什么不是「候选根 refresh 重算 expected」：
 *   `test/snapshot/replay.ts` 的 `assertRecordAllowed` 明确规定候选根（非基线根）
 *   下 `record` / `refresh` 一律拒绝 —— 候选证据只读，`expected.json` 只允许在
 *   基线根显式授权后重算（S4 认证原子步）。候选根下 `CS_SNAPSHOT=refresh` 会直接抛错，
 *   所以本脚本改用 `CS_SNAPSHOT=eval`：
 *     · eval 模式不写盘、不读 expected 做逐字节比对（replay 测试已分支）；
 *     · 驱动是否抛错 = 语义层信号；
 *     · 结构层单独用 `buildReport` 对比基线 wire 与候选 wire。
 *   报告里如实写明「expected 未重算」。
 *
 * 候选目录约定：`<from>/<engine>/<scenario>/{wire.jsonl,snapshot.json}`。
 * 只把这两个文件复制进 mkdtemp，`CS_SNAPSHOT_ROOT` 指向该临时根；候选原目录只读。
 *
 * 用法：
 *   node scripts/engine-candidate-eval.mjs --engine kimi --from .dev/engine-doctor/kimi-xxx
 *   node scripts/engine-candidate-eval.mjs --engine omp --from <root> --json --timeout 600
 *   node scripts/engine-candidate-eval.mjs --engine codex --from <root> \
 *     --accept-structural-change "<看过哪些帧/字段，为什么可接受>"
 *   node scripts/engine-candidate-eval.mjs --selftest
 *
 * 退出码：0 = 全部驱动成功且无结构 BLOCKING；1 = 有场景驱动失败或结构 BLOCKING
 * （含 INCONCLUSIVE：证据不完整不得当绿）；2 = 参数/环境错误。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildReport } from './engine-wire-diff.mjs';
import { coverageSummary } from './engine-scenario-coverage.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 结构对比时忽略的「模型行为可选帧」（按引擎）：这些帧的有无不代表协议/适配器退化。 */
export const DIFF_NOISE_LABELS = Object.freeze({
  opencode: Object.freeze([/^in:ws:session\.reasoning\./, /^in:ws:session\.renamed$/]),
  // codex 只有这两种 reasoning 摘要帧是模型可选行为；其它 reasoning 帧仍照常判定。
  codex: Object.freeze([/^in:proc:item\/reasoning\/(?:summaryPartAdded|summaryTextDelta)$/]),
});

/** codex 的 `item.summary` 是模型可选 reasoning 摘要：只放过该路径及其 `[]` 叶子。 */
const CODEX_NOISE_PATHS = Object.freeze([/^\$\.params\.item\.summary(?:\[\].*)?$/]);

/** 构造引擎统一的 wire 结构对比选项（忽略瞬时 http 传输与模型行为可选噪声）。 */
export function diffOptionsFor(engine) {
  return {
    ignoreChannels: ['http'],
    noiseLabels: DIFF_NOISE_LABELS[engine] ?? [],
    noisePaths: engine === 'codex' ? CODEX_NOISE_PATHS : [],
  };
}

/** 构造仅匹配目标场景的 Vitest `--testNamePattern`（防 `question` 误匹配 `question-multi`、`shell` 误匹配 `shell-error`）。 */
export function scenarioTestPattern(scenario) {
  return `(?:^|[\\s：>])${escapeRegExp(scenario)}(?:$|[\\s：])`;
}

/** 基线夹具根（只读；绝不写入）。 */
export const BASELINE_SNAPSHOTS_ROOT = join(ROOT, 'test', 'snapshots');

/** 支持的引擎 → 对应 replay 测试文件。pi 的测试不在 test/snapshot/ 下。 */
export const ENGINE_REPLAY_TESTS = Object.freeze({
  kimi: join(ROOT, 'test', 'snapshot', 'kimi.replay.test.ts'),
  omp: join(ROOT, 'test', 'snapshot', 'omp.replay.test.ts'),
  dsh: join(ROOT, 'test', 'snapshot', 'dsh.replay.test.ts'),
  claude: join(ROOT, 'test', 'snapshot', 'claude.replay.test.ts'),
  codex: join(ROOT, 'test', 'snapshot', 'codex.appServer.replay.test.ts'),
  opencode: join(ROOT, 'test', 'snapshot', 'opencode.replay.test.ts'),
  antigravity: join(ROOT, 'test', 'snapshot', 'antigravity.replay.test.ts'),
  pi: join(ROOT, 'test', 'piSnapshot.replay.test.ts'),
});

/** 候选场景只允许有这两个文件被装配进临时根（expected 故意不参与）。 */
export const CANDIDATE_FILES = Object.freeze(['wire.jsonl', 'snapshot.json']);

export const CANDIDATE_ENGINES = Object.freeze(Object.keys(ENGINE_REPLAY_TESTS));

const DEFAULT_TIMEOUT_SEC = 600;

export function parseArgs(argv) {
  const args = {
    engine: undefined,
    from: undefined,
    out: undefined,
    json: false,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    acceptStructuralChange: undefined,
    selftest: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--engine') args.engine = argv[++i];
    else if (flag === '--from') args.from = argv[++i];
    else if (flag === '--out') args.out = argv[++i];
    else if (flag === '--json') args.json = true;
    else if (flag === '--timeout') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout 必须是正数（秒）');
      args.timeoutSec = value;
    } else if (flag === '--accept-structural-change') {
      const value = argv[++i];
      if (typeof value !== 'string' || value.trim() === '' || value.startsWith('--')) {
        throw new Error(
          '--accept-structural-change 缺少理由：可以接受结构变化，但必须写明看了什么、为什么可接受',
        );
      }
      args.acceptStructuralChange = value.trim();
    } else if (flag === '--selftest') args.selftest = true;
    // 仅供自检/装配验证：跳过 vitest，不伪装成真实驱动结果（报告里标 dryRun）。
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  if (args.engine !== undefined && !CANDIDATE_ENGINES.includes(args.engine)) {
    throw new Error(`--engine 只能是 ${CANDIDATE_ENGINES.join('|')}`);
  }
  if (args.selftest || args.help) return args;
  if (args.engine === undefined) throw new Error('缺少 --engine');
  if (args.from === undefined) throw new Error('缺少 --from（候选根）');
  return args;
}

function firstLine(text) {
  const cleaned = String(text ?? '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .trim();
  const line = cleaned
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  return line ?? '';
}

function tail(text, max = 1200) {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 校验候选根形状，返回场景列表。
 *
 * 缺 `wire.jsonl` / `snapshot.json` 必须当场报错：静默跳过会让「评估通过」变成
 * 「什么都没评估」——这是本脚本最危险的失败模式。
 */
export function validateCandidateRoot({ from, engine }) {
  if (typeof from !== 'string' || from.trim() === '') throw new Error('--from 必须是非空路径');
  const root = resolve(from);
  if (!existsSync(root)) throw new Error(`--from 不存在：${root}`);
  if (!statSync(root).isDirectory()) throw new Error(`--from 不是目录：${root}`);
  const engineDir = join(root, engine);
  if (!existsSync(engineDir) || !statSync(engineDir).isDirectory()) {
    throw new Error(
      `--from 必须形如 <root>/<engine>/<scenario>/{wire.jsonl,snapshot.json}：` +
        `缺少引擎目录 ${engineDir}`,
    );
  }
  const scenarios = [];
  let entries;
  try {
    entries = readdirSync(engineDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(
      `候选根不可读：${engineDir}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(engineDir, entry.name);
    if (!existsSync(join(dir, 'wire.jsonl'))) {
      throw new Error(`候选场景缺少 wire.jsonl：${dir}`);
    }
    if (!existsSync(join(dir, 'snapshot.json'))) {
      throw new Error(`候选场景缺少 snapshot.json：${dir}`);
    }
    scenarios.push(entry.name);
  }
  if (scenarios.length === 0) throw new Error(`候选根没有 ${engine} 场景：${engineDir}`);
  return { root, engineDir, scenarios: scenarios.sort() };
}

/** 解析并校验 replay 测试文件；不存在时给清晰错误（禁止静默跳过）。
 *
 * 映射值可为字符串或字符串数组（见 ENGINE_REPLAY_TESTS 注释）：单文件返回字符串
 * （保持既有调用面），数组返回等长的已校验路径数组。 */
export function resolveReplayTest(engine, testFiles) {
  const raw = (testFiles ?? ENGINE_REPLAY_TESTS)[engine];
  const files = Array.isArray(raw) ? raw : [raw];
  if (files.length === 0 || files.some((file) => typeof file !== 'string' || file.trim() === '')) {
    throw new Error(`没有为引擎 ${engine} 登记 replay 测试文件`);
  }
  const resolved = files.map((file) => {
    const path = resolve(file);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error(`缺少 replay 测试文件：${path}（引擎 ${engine}）`);
    }
    return path;
  });
  return Array.isArray(raw) ? resolved : resolved[0];
}

/** 解析 vitest 入口；不使用 npx，避免 PATH 依赖。 */
export function resolveVitest(entry = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs')) {
  const resolved = resolve(entry);
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`缺少 vitest 入口：${resolved}（请先安装依赖）`);
  }
  return resolved;
}

/** 候选输入哈希（只覆 wire.jsonl + snapshot.json，用于评估与晋级之间的防篡改绑定）。 */
export function candidateInputSha256(engine, scenarios, root) {
  const hash = createHash('sha256');
  hash.update(String(engine));
  hash.update('\u0000');
  for (const scenario of [...scenarios].sort()) {
    hash.update(scenario);
    hash.update('\u0000');
    const dir = join(root, engine, scenario);
    hash.update(readFileSync(join(dir, 'wire.jsonl')));
    hash.update('\u0000');
    hash.update(readFileSync(join(dir, 'snapshot.json')));
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** 把候选场景的 wire/snapshot 复制进临时根（expected 一律不复制）。 */
export function stageCandidate({ root, engine, scenarios, targetRoot }) {
  for (const scenario of scenarios) {
    const source = join(root, engine, scenario);
    const target = join(targetRoot, engine, scenario);
    mkdirSync(target, { recursive: true });
    for (const file of CANDIDATE_FILES) {
      cpSync(join(source, file), join(target, file));
    }
  }
  return targetRoot;
}

/** 结构对比：基线 wire vs 候选 wire（只读；不走适配器）。 */
export function compareStructure({ baselineRoot, candidateRoot, engine, scenario }) {
  const baselineDir = join(baselineRoot, engine, scenario);
  if (!existsSync(join(baselineDir, 'wire.jsonl'))) {
    return {
      skipped: true,
      reason: `基线缺少 wire.jsonl：${baselineDir}`,
    };
  }
  try {
    const report = buildReport(baselineDir, join(candidateRoot, engine, scenario), diffOptionsFor(engine));
    return {
      skipped: false,
      summary: report.summary,
      verdict: report.verdict,
      frames: report.frames.length,
    };
  } catch (err) {
    return { skipped: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function failureFirstLine(parsed) {
  for (const file of parsed?.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      if (assertion.status !== 'failed') continue;
      for (const message of assertion.failureMessages ?? []) {
        const line = firstLine(message);
        if (line) return line;
      }
    }
  }
  return '';
}

/**
 * 用一个场景跑对应 replay 测试（eval 模式）。
 *
 * 用 `--testNamePattern` 按场景过滤：部分引擎的 replay 测试把场景硬编码在文件里，
 * 候选根只提供子集时不能让「没提供的场景」假红。同时用 JSON reporter 读回
 * `numPassedTests` —— 没有用例被匹配时 vitest 会以 0 退出并全部 skip，只看退出码
 * 会把「没跑」当成「通过」。
 *
 * `testFile` 可为文件数组（同一引擎多条通道）：一并交给 vitest 即可 —— 每个文件
 * 只声明自己覆盖的场景，`--testNamePattern` 会让不相干的文件整体 skip。
 */
function buildScenarioVitestEnv({ mode, envRoot }) {
  const env = { ...process.env };
  delete env.CS_SNAPSHOT_ALLOW_WRITE;
  delete env.CS_SNAPSHOT_ROOT;
  delete env.CS_SNAPSHOTS_ROOT;
  delete env.CS_SNAPSHOT_STAGE;
  delete env.CS_SNAPSHOT_STAGE_ROOT;
  if (mode === 'eval') {
    return { ...env, CS_SNAPSHOT: 'eval', CS_SNAPSHOT_ROOT: envRoot };
  }
  if (mode === 'stage-refresh') {
    const abs = resolve(envRoot);
    if (abs === resolve(BASELINE_SNAPSHOTS_ROOT)) {
      throw new Error(`staging 期望重算禁止指向基线根：${abs}`);
    }
    return {
      ...env,
      CS_SNAPSHOT: 'refresh',
      CS_SNAPSHOT_ALLOW_WRITE: '1',
      CS_SNAPSHOT_STAGE: '1',
      CS_SNAPSHOT_STAGE_ROOT: abs,
    };
  }
  throw new Error(`未知 vitest 回放模式：${String(mode)}`);
}

export function runReplayScenario({
  scenario,
  testFile,
  vitestEntry,
  stagedRoot,
  workRoot,
  timeoutSec,
  spawn = spawnSync,
  mode = 'eval',
}) {
  const reportPath = join(workRoot, `vitest-${mode}-${scenario.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
  const env = buildScenarioVitestEnv({ mode, envRoot: stagedRoot });
  const testFiles = Array.isArray(testFile) ? testFile : [testFile];
  const args = [
    vitestEntry,
    'run',
    ...testFiles,
    // vitest 把位置参数作子串匹配：并发工作树（如 .dev/wt-*）含同名 replay 测试，不排除会双跑并误触发旧分支失败。
    '--exclude',
    '.dev/**',
    `--testNamePattern=${scenarioTestPattern(scenario)}`,
    '--reporter=json',
    `--outputFile=${reportPath}`,
  ];
  let result;
  try {
    result = spawn(process.execPath, args, {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: timeoutSec * 1000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return {
      status: 'failed',
      error: `子进程无法启动：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  const parsed = readJsonFile(reportPath);
  if (result?.error !== undefined && result.error !== null) {
    return {
      status: 'failed',
      error: firstLine(result.error.message) || '子进程执行失败（可能是超时）',
      output: tail(output),
    };
  }
  const exitCode = typeof result?.status === 'number' ? result.status : 1;
  if (exitCode !== 0) {
    return {
      status: 'failed',
      error:
        failureFirstLine(parsed) ||
        firstLine(output) ||
        `vitest 退出码 ${exitCode}`,
      exitCode,
      output: tail(output),
    };
  }
  if (parsed === undefined) {
    return {
      status: 'failed',
      error: `vitest 未产出 JSON 报告（${reportPath}），无法确认驱动结果`,
      exitCode,
      output: tail(output),
    };
  }
  const passed = Number(parsed.numPassedTests ?? 0);
  const failed = Number(parsed.numFailedTests ?? 0);
  if (failed > 0) {
    return {
      status: 'failed',
      error: failureFirstLine(parsed) || `${failed} 个 replay 用例失败`,
      exitCode,
      output: tail(output),
    };
  }
  if (passed === 0) {
    return {
      status: 'failed',
      error: `没有匹配到场景 ${scenario} 的 replay 用例（测试被全部跳过，不能算驱动成功）`,
      exitCode,
      output: tail(output),
    };
  }
  return { status: 'ok', passed, failed };
}

/**
 * 在隔离 staging 根重算所有待晋级场景的 expected.json（不触碰 test/snapshots/**）。
 *
 * 通过 `CS_SNAPSHOT=refresh + CS_SNAPSHOT_ALLOW_WRITE=1 + CS_SNAPSHOT_STAGE=1 +
 * CS_SNAPSHOT_STAGE_ROOT=<stagedRoot>` 走各引擎现有 `*.replay.test.ts` 的唯一写口
 * `writeExpected`，确保重算前全部驱动/不变量断言照常执行，且产物全部留在 staging 根。
 */
export function recomputeStagedExpected({
  engine,
  scenarios,
  stagedRoot,
  vitestEntry,
  testFiles = ENGINE_REPLAY_TESTS,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  spawn = spawnSync,
}) {
  const absStage = resolve(stagedRoot);
  if (absStage === resolve(BASELINE_SNAPSHOTS_ROOT)) {
    throw new Error(`staging 期望重算禁止指向基线根：${absStage}`);
  }
  const testFile = resolveReplayTest(engine, testFiles);
  const resolvedVitest = resolveVitest(vitestEntry);
  const workRoot = mkdtempSync(join(tmpdir(), 'cs-stage-refresh-'));
  try {
    const results = [];
    for (const scenario of scenarios) {
      const expectedFile = join(absStage, engine, scenario, 'expected.json');
      const run = runReplayScenario({
        scenario,
        testFile,
        vitestEntry: resolvedVitest,
        stagedRoot: absStage,
        workRoot,
        timeoutSec,
        spawn,
        mode: 'stage-refresh',
      });
      if (run.status !== 'ok') {
        throw new Error(`staging 重算 ${engine}/${scenario} 失败：${run.error ?? '未知错误'}`);
      }
      if (!existsSync(expectedFile) || statSync(expectedFile).size === 0) {
        throw new Error(`staging 重算 ${engine}/${scenario} 通过但未生成 expected.json（${expectedFile}）`);
      }
      results.push({ scenario, passed: run.passed ?? 0, expectedFile });
    }
    return { stagedRoot: absStage, scenarios: results };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

/**
 * 把「已人工审阅并接受的结构变化」记到对应场景的结构判定上（纯函数，selftest 直接钉）。
 *
 * 语义边界（与 SKILL S4 的 `--accept-structural-change` 同源）：
 *  · 只对**可审阅的结构增删**（`verdict === 'BLOCKING'`）生效，且理由必填；
 *  · `skipped`（基线缺失）/ `error`（解析失败）/ `INCONCLUSIVE`（方差吃掉信号）**一律不可接受**
 *    —— 那是「证据不足」，不是「审阅意见」，接受它等于把 fail-closed 换成 fail-open；
 *  · 接受只是把该场景的判定从「结构阻断」降级为「需审阅（REVIEW）」，不改结构差异事实
 *    （`summary` / `structural` 计数原样保留），台账侧仍必须写明理由。
 */
export function acceptStructuralChanges(rows, reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text === '') return [];
  const accepted = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const structural = row?.structural;
    if (structural === undefined || structural === null) continue;
    if (structural.verdict !== 'BLOCKING') continue;
    if (structural.skipped === true || structural.error !== undefined) continue;
    if (row.drive !== 'ok') continue;
    structural.accepted = { kind: 'structural-change', reason: text };
    accepted.push(row.scenario);
  }
  return accepted;
}

/**
 * 总判定：驱动失败/结构破坏/基线缺失（证据不完整）→ BLOCKED；仅值差异 → REVIEW；否则 PASS。
 *
 * 结构 `BLOCKING` 只有在**已带显式审阅接受**（`structural.accepted`）时才降级为 REVIEW；
 * `INCONCLUSIVE`（方差 ≥ 差异）即便带接受理由也仍然 BLOCKED —— 方差没有被消除，归因不成立。
 */
export function aggregateVerdict(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 'BLOCKED';
  if (rows.some((row) => row.drive !== 'ok')) return 'BLOCKED';
  const structures = rows.map((row) => row.structural).filter(Boolean);
  if (structures.length !== rows.length) return 'BLOCKED';
  if (structures.some((item) => item.error !== undefined || item.skipped === true)) return 'BLOCKED';
  if (structures.some((item) => item.verdict === 'INCONCLUSIVE')) return 'BLOCKED';
  if (
    structures.some((item) => item.verdict === 'BLOCKING' && item.accepted === undefined)
  ) {
    return 'BLOCKED';
  }
  if (structures.some((item) => item.verdict === 'BLOCKING' || item.verdict === 'REVIEW')) {
    return 'REVIEW';
  }
  return 'PASS';
}

function timestampForPath() {
  // ISO 里含 `:`，Windows 文件名非法；保留 ISO 作为报告时间，目录名做同样替换。
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 执行一次候选评估（导出供 doctor / 单测复用）。
 *
 * io：
 *   · spawnSync   可注入（自检不启真实子进程）
 *   · testFiles   引擎 → 测试文件映射覆盖（自检反例）
 *   · baselineRoot 基线根覆盖（自检用合成夹具）
 *   · log         日志函数
 */
export function evaluateCandidate(args, io = {}) {
  const engine = args.engine;
  const { root, scenarios } = validateCandidateRoot({ from: args.from, engine });
  // 测试文件在装配阶段就校验：不存在的文件绝不能等到「没跑」才暴露。
  const testFile = resolveReplayTest(engine, io.testFiles ?? ENGINE_REPLAY_TESTS);
  const vitestEntry = args.dryRun === true ? undefined : resolveVitest(io.vitestEntry);
  const baselineRoot = io.baselineRoot ?? BASELINE_SNAPSHOTS_ROOT;
  const timeoutSec = args.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const outDir = resolve(
    args.out ?? join(ROOT, '.dev', 'engine-candidate-eval', `${engine}-${timestampForPath()}`),
  );
  const workRoot = mkdtempSync(join(tmpdir(), 'cs-engine-candidate-eval-'));
  const stagedRoot = join(workRoot, 'snapshots');
  const log = io.log ?? (() => {});

  const rows = [];
  try {
    stageCandidate({ root, engine, scenarios, targetRoot: stagedRoot });
    log(`[candidate-eval] ${engine}: 已装配 ${scenarios.length} 个场景（eval 模式，不写盘）`);
    for (const scenario of scenarios) {
      const structural = compareStructure({
        baselineRoot,
        candidateRoot: root,
        engine,
        scenario,
      });
      let drive;
      if (args.dryRun === true) {
        drive = { status: 'ok', dryRun: true };
      } else {
        drive = runReplayScenario({
          scenario,
          testFile,
          vitestEntry: vitestEntry ?? resolveVitest(io.vitestEntry),
          stagedRoot,
          workRoot,
          timeoutSec,
          spawn: io.spawnSync ?? spawnSync,
        });
      }
      rows.push({
        scenario,
        drive: drive.status,
        ...(drive.error === undefined ? {} : { error: drive.error }),
        ...(drive.dryRun === true ? { dryRun: true } : {}),
        ...(drive.passed === undefined ? {} : { passed: drive.passed }),
        structural,
      });
      const structuralLabel =
        structural.skipped === true
          ? '基线缺失'
          : structural.error !== undefined
            ? '结构对比失败'
            : `结构 ${structural.summary.structural}`;
      log(
        `[candidate-eval] ${engine}/${scenario}: drive=${drive.status}` +
          (drive.error === undefined ? '' : `（${drive.error}）`) +
          `；${structuralLabel}`,
      );
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  const candidateMeta = (() => {
    const versions = new Set();
    const sources = new Set();
    const models = new Set();
    const configProfiles = new Set();
    for (const scenario of scenarios) {
      const meta = readJsonFile(join(root, engine, scenario, 'snapshot.json'));
      if (typeof meta?.engineVersion === 'string') versions.add(meta.engineVersion);
      if (typeof meta?.engineVersionSource === 'string') sources.add(meta.engineVersionSource);
      if (typeof meta?.modelId === 'string') models.add(meta.modelId);
      configProfiles.add(typeof meta?.configProfile === 'string' ? meta.configProfile : '');
    }
    return {
      engineVersions: [...versions].sort(),
      engineVersionSources: [...sources].sort(),
      modelIds: [...models].sort(),
      configProfiles: [...configProfiles].sort(),
      scenarios: [...scenarios].sort(),
      wireSha256: candidateInputSha256(engine, scenarios, root),
    };
  })();

  const acceptedScenarios = acceptStructuralChanges(rows, args.acceptStructuralChange);
  const verdict = aggregateVerdict(rows);
  const report = {
    engine,
    candidateRoot: root,
    candidateMeta,
    outDir,
    generatedAt: new Date().toISOString(),
    driveMode: 'eval',
    // 顶层 verdict 与 overall.verdict 同源，便于 --json 消费方直接读。
    verdict,
    // 纪律事实：候选根 refresh 被 replay.ts 守卫拒绝，expected 未重算。
    expectedRecomputed: false,
    note:
      '语义层用 CS_SNAPSHOT=eval 驱动（不写盘、不做 expected 逐字节比对）；' +
      '候选根 refresh 被 test/snapshot/replay.ts 的 assertRecordAllowed 拒绝，expected 未重算。',
    overall: {
      verdict,
      driveFailed: rows.some((row) => row.drive !== 'ok'),
      structuralBlocking: rows.some(
        (row) =>
          row.structural?.error !== undefined ||
          row.structural?.skipped === true ||
          row.structural?.verdict === 'BLOCKING' ||
          row.structural?.verdict === 'INCONCLUSIVE',
      ),
      missingBaseline: rows.some((row) => row.structural?.skipped === true),
      // 事实口径不变（结构差异确实存在）；另记「谁被人工审阅接受」，供晋级闸判定与台账留痕。
      structuralAccepted: acceptedScenarios.length > 0,
      acceptedScenarios,
    },
    ...(acceptedScenarios.length === 0
      ? {}
      : {
          acceptStructuralChange: {
            reason: String(args.acceptStructuralChange).trim(),
            scenarios: acceptedScenarios,
          },
        }),
    scenarios: rows,
    // 覆盖盘面（引擎 × 场景总表汇总）：候选评估只回答「这次候选跑得怎么样」，
    // 覆盖到哪些场景才是判断「这次评估能证明多少」的前提。
    coverage: coverageSummary(),
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'report.md'), `${formatMarkdown(report)}\n`);
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export function formatMarkdown(report) {
  const lines = [
    `# 引擎候选语义评估 — ${report.engine}`,
    '',
    `- 候选根：\`${report.candidateRoot}\``,
    `- 产物：\`${report.outDir}\``,
    `- 生成时间：${report.generatedAt}`,
    ...(report.coverage === undefined
      ? []
      : [
          `- 覆盖：covered=${report.coverage.covered} / extra=${report.coverage.extra} / legacy=${report.coverage.legacy} / n/a=${report.coverage.nA ?? 0} / notRecordable=${report.coverage.notRecordableScenarios ?? 0} / blocked=${report.coverage.blocked ?? 0} / drift=${report.coverage.driftEngines ?? 0} / missing=${report.coverage.missing}`,
          ...(report.coverage.blockedCells ?? []).map(
            (cell) =>
              `- 未覆盖·blocked：${cell.engine}/${cell.scenario} — ${cell.reason}${cell.unblock === undefined ? '' : `\n  解锁：${cell.unblock.split('\n')[0]}`}`,
          ),
        ]),
    '- 驱动模式：`CS_SNAPSHOT=eval` + `CS_SNAPSHOT_ROOT=<mkdtemp>`（不写盘）',
    '- 语义层：真实适配器回放候选 wire，是否抛错 / 是否有用例失败',
    '- 结构层：基线 wire vs 候选 wire（`buildReport`，只比结构）',
    '- expected：**未重算**（候选根 refresh 被 `assertRecordAllowed` 拒绝，只允许基线根显式授权）',
    `- 总判定：**${report.overall.verdict}**`,
    ...(report.acceptStructuralChange === undefined
      ? []
      : [
          `- 结构变化已按人工审阅接受（\`--accept-structural-change\`）：${report.acceptStructuralChange.reason}`,
          `  · 接受场景：${report.acceptStructuralChange.scenarios.join(', ')}（结构差异计数不变，仅降级为 REVIEW）`,
        ]),
    '',
    '| 场景 | drive | 结构 | 新增 | 删除 | 类型变化 | 疑似搬家 | label 变化 | 结构判定 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of report.scenarios) {
    const summary = row.structural?.summary;
    const structuralCell = row.structural?.skipped === true ? '-' : (summary?.structural ?? 'error');
    lines.push(
      `| ${row.scenario} | ${row.drive}${row.dryRun === true ? '（dry-run）' : ''} | ${structuralCell} | ${
        summary?.added ?? '-'
      } | ${summary?.removed ?? '-'} | ${summary?.['type-changed'] ?? '-'} | ${summary?.moved ?? '-'} | ${
        summary?.['label-changed'] ?? '-'
      } | ${
        row.structural?.accepted === undefined
          ? (row.structural?.verdict ?? (row.structural?.skipped === true ? 'skipped' : 'error'))
          : `${String(row.structural?.verdict)}（已人工审阅接受）`
      } |`,
    );
  }
  for (const row of report.scenarios) {
    if (row.drive === 'failed') {
      lines.push('', `## ${row.scenario} 驱动失败`, '', '```', row.error ?? '(no error)', '```');
    }
    if (row.structural?.error !== undefined) {
      lines.push('', `## ${row.scenario} 结构对比失败`, '', '```', row.structural.error, '```');
    }
    if (row.structural?.skipped === true) {
      lines.push('', `> ${row.scenario}：${row.structural.reason}（基线缺失，证据不完整，总判定阻断为 BLOCKED）`);
    }
  }
  lines.push(
    '',
    '## 边界',
    '',
    '- 本报告**不证明** expected 正确：候选行为没有重算真值锚，语义正确性仍需人工审阅。',
    '- PASS 只表示「候选 wire 没把适配器跑挂，且结构无破坏」；REVIEW 表示有仅值/疑似搬家差异。',
    '- 真正晋级必须走 `engine-evidence` 的 promote（或 S4 认证原子步），本脚本永不写 `test/snapshots/**`。',
  );
  return lines.join('\n');
}

// ------------------------------------------------------------------ selftest

function writeCandidateFixture(root, engine, scenario, { wire, snapshot } = {}) {
  const dir = join(root, engine, scenario);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'wire.jsonl'),
    wire ?? `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'demo', n: 1 } })}\n`,
  );
  writeFileSync(
    join(dir, 'snapshot.json'),
    `${JSON.stringify(
      snapshot ?? {
        description: 'candidate-eval selftest fixture',
        engineVersion: '9.9.9',
        engineVersionSource: 'probe',
        protocolGen: 'demo.v1',
        source: 'recorded',
        normalizer: 'demo',
        driverType: 'adapter',
      },
      null,
      2,
    )}\n`,
  );
  return dir;
}

export function runSelftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`selftest 失败：${message}`);
  };
  const temp = mkdtempSync(join(tmpdir(), 'engine-candidate-eval-selftest-'));
  try {
    // 1) 缺 wire.jsonl 必须报错（不能把「没录到」当成空评估）。
    const missing = join(temp, 'missing');
    const missingDir = join(missing, 'kimi', 'basic-turn');
    mkdirSync(missingDir, { recursive: true });
    writeFileSync(join(missingDir, 'snapshot.json'), '{"source":"recorded"}\n');
    let rejected = false;
    try {
      validateCandidateRoot({ from: missing, engine: 'kimi' });
    } catch (err) {
      rejected = /wire\.jsonl/.test(err instanceof Error ? err.message : String(err));
    }
    assert(rejected, '缺 wire.jsonl 必须报错');

    // 2) 正常夹具：--dry-run 只验证装配与判定路径（不启 vitest）。
    const good = join(temp, 'good');
    writeCandidateFixture(good, 'kimi', 'basic-turn');
    writeCandidateFixture(good, 'kimi', 'edit');
    const baseline = join(temp, 'baseline');
    writeCandidateFixture(baseline, 'kimi', 'basic-turn');
    writeCandidateFixture(baseline, 'kimi', 'edit');
    const report = evaluateCandidate(
      { engine: 'kimi', from: good, out: join(temp, 'out'), dryRun: true, timeoutSec: 1 },
      { baselineRoot: baseline, log: () => {} },
    );
    assert(report.scenarios.length === 2, 'dry-run 装配场景数不符');
    assert(
      report.scenarios.every((row) => row.drive === 'ok' && row.dryRun === true),
      'dry-run 应把装配成功标为 ok',
    );
    assert(report.overall.verdict === 'PASS', '同结构夹具 dry-run 应 PASS');
    assert(report.expectedRecomputed === false, 'must 明确 expected 未重算');
    assert(existsSync(join(temp, 'out', 'report.md')), '报告 md 未落盘');
    assert(
      readFileSync(join(temp, 'out', 'report.md'), 'utf8').includes('expected：**未重算**'),
      '报告必须写明 expected 未重算',
    );

    // 3) 不存在的 replay 测试文件必须报错，而不是静默成功。
    rejected = false;
    try {
      resolveReplayTest('kimi', { kimi: join(temp, 'no-such.replay.test.ts') });
    } catch (err) {
      rejected = /缺少 replay 测试文件/.test(err instanceof Error ? err.message : String(err));
    }
    assert(rejected, '不存在的 replay 测试文件必须报错');
    rejected = false;
    try {
      evaluateCandidate(
        { engine: 'kimi', from: good, out: join(temp, 'out2'), dryRun: true, timeoutSec: 1 },
        {
          baselineRoot: baseline,
          testFiles: { kimi: join(temp, 'no-such.replay.test.ts') },
          log: () => {},
        },
      );
    } catch (err) {
      rejected = /缺少 replay 测试文件/.test(err instanceof Error ? err.message : String(err));
    }
    assert(rejected, '评估入口也必须拒绝不存在的 replay 测试文件');

    // 4) 结构破坏必须阻断：候选多出一个字段 → BLOCKING → 总判定 BLOCKED。
    const changed = join(temp, 'changed');
    writeCandidateFixture(changed, 'kimi', 'basic-turn', {
      wire: `${JSON.stringify({ channel: 'ws', direction: 'in', payload: { type: 'demo', n: 1, extra: true } })}\n`,
    });
    const blocked = evaluateCandidate(
      { engine: 'kimi', from: changed, out: join(temp, 'out3'), dryRun: true, timeoutSec: 1 },
      { baselineRoot: baseline, log: () => {} },
    );
    assert(blocked.overall.structuralBlocking === true, '结构新增必须计入 blocking');

    // 4b) 基线缺失时不得出 PASS（必须 BLOCKED / INCONCLUSIVE）。
    const missingBaseReport = evaluateCandidate(
      { engine: 'kimi', from: good, out: join(temp, 'out-nobase'), dryRun: true, timeoutSec: 1 },
      { baselineRoot: join(temp, 'empty-baseline'), log: () => {} },
    );
    assert(missingBaseReport.verdict === 'BLOCKED', '基线缺失时总判定必须为 BLOCKED（不能假绿 PASS）');
    assert(missingBaseReport.overall.missingBaseline === true, '基线缺失时 missingBaseline 必须为 true');

    // 5) --testNamePattern 锚定边界：question 不得误匹配 question-multi，shell 不得误匹配 shell-error。
    const qPattern = new RegExp(scenarioTestPattern('question'));
    assert(qPattern.test('claude 录制回放：question > 夹具存在且元数据可审计'), 'question 模式必须命中自身');
    assert(!qPattern.test('claude 录制回放：question-multi > 夹具存在且元数据可审计'), 'question 不得误匹配 question-multi');
    const sPattern = new RegExp(scenarioTestPattern('shell'));
    assert(sPattern.test('omp 真实录制回放 > shell：两次真实 bash 审批'), 'shell 模式必须命中自身');
    assert(!sPattern.test('omp 真实录制回放 > shell-error：失败命令回放'), 'shell 不得误匹配 shell-error');
    const ePattern = new RegExp(scenarioTestPattern('edit'));
    assert(ePattern.test('omp 真实录制回放 > edit 终态 locations 与 ChangeTracker'), 'edit 模式必须命中空格边界用例');
    assert(diffOptionsFor('opencode').ignoreChannels.includes('http'), 'diffOptionsFor 必须统一忽略 http 通道');
    assert(diffOptionsFor('opencode').noiseLabels.length > 0, 'diffOptionsFor(opencode) 必须保留噪声正则表');

    // 5b) 引擎噪声表：普通引擎默认无 noisePaths；codex 只放过两类 reasoning 摘要帧与
    // item.summary 路径（含 [] 叶子），邻近字段/其它 reasoning 帧仍阻断。
    assert(diffOptionsFor('kimi').noisePaths.length === 0, '普通引擎默认 noisePaths 必须为空');
    const codexOptions = diffOptionsFor('codex');
    assert(codexOptions.noisePaths.length === 1, 'codex 必须只提供 item.summary 噪声路径');
    const summaryPath = codexOptions.noisePaths[0];
    assert(summaryPath.test('$.params.item.summary'), 'codex noisePaths 必须命中 item.summary 根路径');
    assert(summaryPath.test('$.params.item.summary[]'), 'codex noisePaths 必须命中 item.summary 数组叶子');
    assert(summaryPath.test('$.params.item.summary[].text'), 'codex noisePaths 必须命中 [] 叶子的子路径');
    assert(!summaryPath.test('$.params.item.summaryNote'), 'codex noisePaths 必须锚定，不得匹配邻近字段');
    assert(!summaryPath.test('$.params.item.summary.text'), 'codex noisePaths 只允许 [] 叶子，对象子路径必须阻断');
    assert(
      codexOptions.noiseLabels.some((pattern) => pattern.test('in:proc:item/reasoning/summaryPartAdded')),
      'codex 必须忽略 summaryPartAdded 可选帧',
    );
    assert(
      codexOptions.noiseLabels.some((pattern) => pattern.test('in:proc:item/reasoning/summaryTextDelta')),
      'codex 必须忽略 summaryTextDelta 可选帧',
    );
    assert(
      !codexOptions.noiseLabels.some((pattern) => pattern.test('in:proc:item/reasoning/contentDelta')),
      'codex 不得忽略其它 reasoning 帧',
    );

    const stableFrame = {
      channel: 'proc',
      direction: 'in',
      payload: { method: 'turn/started', params: { threadId: 't' } },
    };
    const summaryPart = {
      channel: 'proc',
      direction: 'in',
      payload: {
        method: 'item/reasoning/summaryPartAdded',
        params: { threadId: 't', itemId: 'rs', summaryIndex: 0 },
      },
    };
    const summaryDelta = {
      channel: 'proc',
      direction: 'in',
      payload: {
        method: 'item/reasoning/summaryTextDelta',
        params: { threadId: 't', itemId: 'rs', summaryIndex: 0, delta: 'x' },
      },
    };
    const completedFrame = (summary, extra = {}) => ({
      channel: 'proc',
      direction: 'in',
      payload: {
        method: 'item/completed',
        params: { item: { type: 'reasoning', summary, content: [], ...extra } },
      },
    });
    const wireText = (frames) => frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');
    const codexOld = join(temp, 'codex-old');
    const codexNew = join(temp, 'codex-new');
    writeCandidateFixture(codexOld, 'codex', 'shell', {
      wire: wireText([stableFrame, summaryPart, completedFrame([])]),
    });
    writeCandidateFixture(codexNew, 'codex', 'shell', {
      wire: wireText([stableFrame, summaryDelta, completedFrame(['x'])]),
    });
    const codexReport = buildReport(
      join(codexOld, 'codex', 'shell'),
      join(codexNew, 'codex', 'shell'),
      codexOptions,
    );
    assert(codexReport.summary.structural === 0, 'codex 两类可选摘要帧与 item.summary 不得造成结构阻断');
    assert(codexReport.verdict !== 'BLOCKING', `codex 可选摘要差异不得 BLOCKING，实际 ${codexReport.verdict}`);
    const codexNear = join(temp, 'codex-near');
    writeCandidateFixture(codexNear, 'codex', 'shell', {
      wire: wireText([stableFrame, summaryPart, completedFrame([], { adjacent: 1 })]),
    });
    const codexNearReport = buildReport(
      join(codexNear, 'codex', 'shell'),
      join(codexNew, 'codex', 'shell'),
      codexOptions,
    );
    assert(codexNearReport.summary.structural > 0, 'codex 邻近字段增删仍须结构阻断');
    assert(codexNearReport.verdict === 'BLOCKING', `codex 邻近字段删除应 BLOCKING，实际 ${codexNearReport.verdict}`);

    // 6) recomputeStagedExpected：拒绝指向基线根；staging 模式下带 STAGE_ROOT 写盘成功。
    rejected = false;
    try {
      recomputeStagedExpected({
        engine: 'kimi',
        scenarios: ['basic-turn'],
        stagedRoot: BASELINE_SNAPSHOTS_ROOT,
        vitestEntry: join(temp, 'fake-vitest.mjs'),
        testFiles: { kimi: join(temp, 'fake.replay.test.ts') },
        spawn: () => ({ status: 0, stdout: '', stderr: '' }),
      });
    } catch (err) {
      rejected = /禁止指向基线根/.test(err instanceof Error ? err.message : String(err));
    }
    assert(rejected, 'staging 期望重算必须拒绝基线根');
    const stageRoot = join(temp, 'stage-root');
    writeCandidateFixture(stageRoot, 'kimi', 'basic-turn');
    const fakeTest = join(temp, 'fake.replay.test.ts');
    writeFileSync(fakeTest, '// fake\n');
    const fakeVitest = join(temp, 'fake-vitest.mjs');
    writeFileSync(fakeVitest, '// fake\n');
    let seenStageEnv;
    const stagedResult = recomputeStagedExpected({
      engine: 'kimi',
      scenarios: ['basic-turn'],
      stagedRoot: stageRoot,
      vitestEntry: fakeVitest,
      testFiles: { kimi: fakeTest },
      spawn: (_cmd, argv, opts) => {
        seenStageEnv = opts?.env;
        const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
        writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
        writeFileSync(join(stageRoot, 'kimi', 'basic-turn', 'expected.json'), '{"staged":true}\n');
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert(seenStageEnv?.CS_SNAPSHOT === 'refresh', 'staging 必须传 CS_SNAPSHOT=refresh');
    assert(seenStageEnv?.CS_SNAPSHOT_STAGE === '1', 'staging 必须传 CS_SNAPSHOT_STAGE=1');
    assert(seenStageEnv?.CS_SNAPSHOT_STAGE_ROOT === resolve(stageRoot), 'staging 必须传 CS_SNAPSHOT_STAGE_ROOT');
    assert(stagedResult.scenarios.length === 1, 'staging 应返回 1 个重算场景');
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function usage() {
  return (
    '用法：node scripts/engine-candidate-eval.mjs --engine ' +
    `${CANDIDATE_ENGINES.join('|')} --from <候选根> [--out <报告目录>] [--json] [--timeout 600]\n` +
    '      node scripts/engine-candidate-eval.mjs --selftest\n' +
    '  --from     候选根，形如 <root>/<engine>/<scenario>/{wire.jsonl,snapshot.json}\n' +
    '  --out      报告目录（缺省 .dev/engine-candidate-eval/<engine>-<时间戳>/）\n' +
    '  --json     打印与 report.md 同结构的 JSON\n' +
    '  --timeout  单个场景 replay 子进程超时（秒，默认 600）\n' +
    '  --dry-run  仅验证装配、跳过 vitest（自检用；报告会标 dry-run）\n' +
    '  --accept-structural-change <理由>\n' +
    '             结构增删经人工逐条审阅后接受（只降级为 REVIEW 并记录理由；\n' +
    '             INCONCLUSIVE / 基线缺失 / 解析失败严格不可接受）\n' +
    '  --selftest 反例自检（合成夹具，不依赖真实引擎）'
  );
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-candidate-eval: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      runSelftest();
      console.log('engine-candidate-eval selftest：全部通过');
      return;
    } catch (err) {
      console.error(
        `engine-candidate-eval selftest 失败：${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (args.engine === undefined || args.from === undefined) {
    console.log(usage());
    process.exit(2);
  }
  let report;
  try {
    report = evaluateCandidate(args);
  } catch (err) {
    console.error(`engine-candidate-eval: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatMarkdown(report));
  process.exit(report.overall.verdict === 'BLOCKED' ? 1 : 0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
