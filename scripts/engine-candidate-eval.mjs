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
/** 候选目录约定：`<from>/<engine>/<scenario>/{wire.jsonl,snapshot.json}` 或平铺 `<from>/<scenario>/{wire.jsonl,snapshot.json}`。
 * 只把这两个文件复制进 mkdtemp，`CS_SNAPSHOT_ROOT` 指向该临时根；候选原目录只读。
 *
 * 用法：
 *   node scripts/engine-candidate-eval.mjs --engine kimi --from .dev/engine-doctor/kimi-xxx
 *   node scripts/engine-candidate-eval.mjs --engine omp --from <root> --json --timeout 600 --stage-expected-diff
 *   node scripts/engine-candidate-eval.mjs --engine codex --from <root> \
 *     --accept-structural-change "basic-turn 新增 in:ws:usage 与 $.params.usage 字段，属于上游用量上报扩展"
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
import {
  auditCandidateWithEffectiveBaseline,
  hasSubagentStatsDeclaration,
} from './engine-capability-evidence.mjs';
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

/**
 * pi 的 `content[].thinking` / `thinkingSignature` 是**模型可选推理块**元数据。
 *
 * 证据：同一 1.6.0 版本连录两遍，resume 的 run1 带推理块、run2 不带，结构方差 6 ——
 * 「本回合模型有没有先输出思考块」与协议/适配器无关。
 *
 * 走 `optionalLeafPaths` 而**不是** `noisePaths`：这两个字段是 `PiAdapter` 实际消费的
 * 正文元数据（`repairStream` 读 `content[].thinking`），用 noisePaths 会在 diff 前把
 * 路径摘掉，连 `string → object/null` 的类型退化也一起放过。收窄后只豁免「一侧缺席、
 * 另一侧是单个 string」的存在性翻转，类型变化与同帧其它字段照常阻断。
 */
const PI_OPTIONAL_LEAF_PATHS = Object.freeze([
  /^\$\.(?:message|messages\[\])\.content\[\]\.thinking(?:Signature)?$/,
]);

/**
 * omp 的推理块元数据族（与 pi 同源的上游实现，字段更全）：`thinking` / `thinkingSignature`
 * / `summary` / `usage.reasoningTokens`，且出现在**四种**快照形态里 —— 普通消息
 *（`$.message` / `$.messages[]`）、流式增量（`$.assistantMessageEvent.block`）、子代理事件
 * 与 wait 进度的镜像（`$.payload.event.*`）。
 *
 * 证据：同一 19.1.0 版本连录两遍，`compact` run1 带推理块、run2 不带，结构方差 18；
 * `subagent` 同样因推理块有无产生 12 处方差。两者都与协议/适配器无关。
 *
 * 刻意**不**放过 `$.partialResult.details.{op,jobs[]}` 与 `$.payload.progress.streaming`：
 * 那是 task/wait 的进度载荷，适配器会消费它出子代理卡，上游真改名必须继续被拦住。
 */
const OMP_NOISE_PATHS = Object.freeze([
  /^\$(?:\.payload\.event)?\.(?:message|messages\[\])\.(?:content\[\]\.(?:thinking|thinkingSignature|summary)|usage\.reasoningTokens)$/,
  /^\$(?:\.payload\.event)?\.assistantMessageEvent\.(?:block|partial\.content\[\]|partial\.usage)\.(?:thinking|thinkingSignature|summary|reasoningTokens)$/,
]);

/**
 * agy（antigravity）的工具入参**可选键族**：`IsDaemon`（shell / 后台判定）、`Overwrite`（edit）、
 * `Model`（task 子代理）、`is_multi_select`（提问表单）。它们由**模型**决定「这次工具调用给不给
 * 这个键」，同版本连录两遍也会翻转。
 *
 * 证据（1.5.14 真机，agy 1.5.13→1.5.14 跃迁实测）：同一版本连录两遍 —— question-multi 的 run1
 * 不带 `is_multi_select`、run2 带 `false`；shell-error 的 run1 带 `IsDaemon`、run2 不带；
 * subagent 的 run1 带 `Model`、run2 不带。三条键（共 8 处路径）在同版本内随机翻转，第 2 遍复录
 * 与 live 基线逐字节同形 —— 属模型行为方差，不是版本漂移。1.5.12→1.5.13 的同一批键此前也已
 * 按「模型可选入参方差」记入认证台账 anomalies。适配器与方言目录全仓 0 引用这四个键。
 *
 * 只锚定这四个键在 `session/update` / `session/request_permission` 的 `args`/`rawInput` 同形
 * 路径；同一层的其它入参（Command / FilePath / Content 等）与问卷的其它字段仍照常阻断。
 */
const ANTIGRAVITY_NOISE_PATHS = Object.freeze([
  /^\$\.params\.(?:update|toolCall)\.(?:args|rawInput)(?:\.questions\[\])?\.(?:IsDaemon|Overwrite|Model|NotificationTimeoutSeconds|is_multi_select)$/,
]);

/**
 * kimi（KAP）Bash 工具入参里的 `description` 是**模型**写的人写标题，给不给由模型自己决定：
 * 2026-11-30 用 2.8.1 对 `shell-error` 连录两轮、每轮 3 遍 —— 第一轮 run1 省略、run2/run3 都带；
 * 第二轮反过来 run1 带、run2/run3 省略，同一版本内结构方差恒为 4（`item.input` / `item.display` /
 * `set.input` / `set.display`）。2.8.0 `approval` 的同一批路径（含 `request.tool_input_display`）
 * 此前也已按「模型可选省略」记入认证台账 anomalies。
 *
 * 适配器对缺失有明确回落：`kapCommon.ts` 取不到 description 时用 commandLabel 当卡片标题，
 * 因此用 `optionalLeafPaths` 而不是 `noisePaths` —— 只豁免「一侧缺席、另一侧是单个 string」的
 * 存在性翻转，`string → object` 的类型退化仍照常阻断。
 */
const KIMI_OPTIONAL_LEAF_PATHS = Object.freeze([
  /^\$\.(?:item|set)\.(?:input|display)\.description$/,
  /^\$\.request\.tool_input_display\.description$/,
]);

/** 构造引擎统一的 wire 结构对比选项（忽略瞬时 http 传输与模型行为可选噪声）。 */
export function diffOptionsFor(engine) {
  return {
    ignoreChannels: ['http'],
    noiseLabels: DIFF_NOISE_LABELS[engine] ?? [],
    noisePaths:
      engine === 'codex'
        ? CODEX_NOISE_PATHS
        : engine === 'omp'
          ? OMP_NOISE_PATHS
          : engine === 'antigravity'
            ? ANTIGRAVITY_NOISE_PATHS
            : [],
    optionalLeafPaths:
      engine === 'pi'
        ? PI_OPTIONAL_LEAF_PATHS
        : engine === 'kimi'
          ? KIMI_OPTIONAL_LEAF_PATHS
          : [],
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

/**
 * 高确定性运行期不变量：证据一旦出现在回放输出里，候选判定直接 BLOCKED。
 *
 * 只收「事件时、跨引擎普适」且语义无歧义、且已对 `test/snapshots/**`（含
 * `_archive`）全量预检零误报的 G1 runtime 码（与
 * `turnInvariantLedger.INVARIANT_CODE_DISPOSITION` 的 runtime 分区对齐）：
 *   · tombstone 重放冲突 = 服务端仍等、本端已按缺席/终态收掉；
 *   · blocking 错配 = awaiting 只有非阻塞卡 / idle 仍有阻塞卡；
 *   · 正常回合收尾后裸取消跨回合存活的会话卡 = 引擎静默丢问题；
 *   · steer 回显重复 = 宿主/适配器把同一条 steer 交付两次；
 *   · 未知/跨代 steer 确认 = 没有受理登记的凭空确认（同代引擎取消后的合法
 *     迟到确认已由台账豁免）；
 *   · steer 回显落进已收尾的自有回合 = 气泡挂进旧回合统计行之下（契约 504
 *     的 turnId:0 兜底与迟到真实确认已豁免）；
 *   · 回合收尾顺序倒置 = 非并发后台的迟到旧回合收尾（真并发双开已豁免）。
 *
 * **绝不阻断**的近似码：`permission.foreground-unsettled-at-turn-end` 与
 * `steer.unsettled-at-turn-end` 是 ci-only 取证（收尾瞬间的观测缺口，不代表候选坏），
 * `interaction-resolve-unknown` 是 KAP 叶子审计 kind（卡片已不在本地，收卡请求幂等
 * 落空），都不得因子串误伤。
 */
export const HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES = Object.freeze([
  'permission.tombstone-replay-conflict',
  'permission.blocking-mismatch',
  'permission.premature-cancel-on-turn-end',
  'steer.echo-duplicate',
  'steer.confirmed-unknown-or-stale-epoch',
  'steer.echo-after-own-turn-end',
  'turn.ended-order-inversion',
]);

/** 绝不阻断的近似码 / ci-only 码（显式登记用于自检与报告区分）。 */
export const NON_BLOCKING_INVARIANT_CODES = Object.freeze([
  'permission.foreground-unsettled-at-turn-end',
  'steer.unsettled-at-turn-end',
  'interaction-resolve-unknown',
]);

const BLOCKING_INVARIANT_SET = new Set(HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES);

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;
const ENGINE_INVARIANT_PREFIX = '[engine-invariant]';
const RUNTIME_FIELD_RE = /"runtimeInvariantViolations"\s*:\s*(\[[^\]]*\])/g;

/** 码 token 边界：前后不得是标识符/点/连字符（防 `xxxpermission...` / `...-extra` 误伤）。 */
function hasBoundedToken(text, code) {
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`).test(text);
}

/** 结构化 JSON 字段：只认 `runtimeInvariantViolations` 数组本体，不扫正文/用例标题。 */
function jsonFieldCodes(source) {
  const found = [];
  for (const match of source.matchAll(RUNTIME_FIELD_RE)) {
    try {
      const parsed = JSON.parse(match[1]);
      if (!Array.isArray(parsed)) continue;
      for (const value of parsed) {
        if (typeof value === 'string' && BLOCKING_INVARIANT_SET.has(value)) found.push(value);
      }
    } catch {
      /* 非 JSON 数组的近似文本一律不认（宁可漏报也不凭空阻断）。 */
    }
  }
  return found;
}

/**
 * 从回放输出里提取高确定性运行期码 —— 只认**带边界的结构化命中**：
 *   1. 行内 `[engine-invariant]` 标记之后、作为完整 token 出现的码（生产 Monitor 的
 *      显式高亮通道）；
 *   2. JSON 字段 `"runtimeInvariantViolations": ["…"]`（报告/诊断行显式携带）。
 *
 * 刻意不做的：不 `Text.includes(code)`、不扫 vitest 用例 fullName/title —— 通过用例的
 * 标题里出现码名（例如回归用例名点名某条不变量）不是违例证据。
 */
export function extractRuntimeInvariantCodes(text) {
  const source = (typeof text === 'string' ? text : '').replace(ANSI_ESCAPE_RE, '');
  const hit = new Set();
  for (const line of source.split(/\r?\n/)) {
    const marker = line.indexOf(ENGINE_INVARIANT_PREFIX);
    if (marker < 0) continue;
    const rest = line.slice(marker + ENGINE_INVARIANT_PREFIX.length);
    for (const code of HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES) {
      if (hasBoundedToken(rest, code)) hit.add(code);
    }
  }
  for (const code of jsonFieldCodes(source)) hit.add(code);
  return HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES.filter((code) => hit.has(code));
}

/** 构造回放子进程的「输出全文」：stdout/stderr + vitest JSON 失败正文 + 用例标题。 */
function replayOutputText(parsed, output) {
  const parts = [typeof output === 'string' ? output : ''];
  for (const file of parsed?.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      if (typeof assertion.fullName === 'string') parts.push(assertion.fullName);
      if (typeof assertion.title === 'string') parts.push(assertion.title);
      for (const message of assertion.failureMessages ?? []) {
        parts.push(typeof message === 'string' ? message : String(message));
      }
    }
  }
  return parts.join('\n');
}

function runtimeInvariantFields(text) {
  const runtimeInvariantViolations = extractRuntimeInvariantCodes(text);
  return {
    runtimeInvariantViolations,
    runtimeBlocking: runtimeInvariantViolations.length > 0,
  };
}

const DEFAULT_TIMEOUT_SEC = 600;

export function parseArgs(argv) {
  const args = {
    engine: undefined,
    from: undefined,
    out: undefined,
    json: false,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    acceptStructuralChange: undefined,
    acceptNewBaseline: undefined,
    stageExpectedDiff: false,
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
      args.acceptStructuralChange = validateAcceptReason('structural-change', argv[++i]);
    } else if (flag === '--accept-new-baseline') {
      args.acceptNewBaseline = validateAcceptReason('new-baseline', argv[++i]);
    } else if (flag === '--stage-expected-diff') args.stageExpectedDiff = true;
    else if (flag === '--selftest') args.selftest = true;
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

const MIN_ACCEPT_REASON_LENGTH = 12;

const HOLLOW_REASON_RE =
  /^(?:ok|okay|yes|yep|y|lgtm|pass|passed|approved?|reviewed?|confirm(?:ed)?|ignore[d]?|skip(?:ped)?|harmless|safe|fine|good|minor|trivial|normal|expected|looks\s*good|no\s*(?:issue|problem|impact|change)s?|tbd|todo|n\/a|na|done|test|x+|1+|已审阅|审阅通过|已确认|确认通过|确认|通过|没问题|没有问题|无问题|无影响|无害|可接受|接受|可以|同意|忽略|跳过|正常|合理|已知|小改动|轻微变化|预期内|常规变化|已核对|已核对全部场景|全[部面]?(?:确认|通过|审阅))[\s.,!?;:()（）【】[\]「」`'"。，！？；：、-]*$/iu;

const TECHNICAL_ANCHOR_RE =
  /(?:\$\.[A-Za-z0-9_.[\]-]+|(?:in|out):[a-z]+:[^\s，。；（）()]+|[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*|[a-zA-Z_][a-zA-Z0-9_]*\/[a-zA-Z0-9_.-]+|\b(?:approval|background|basic-turn|cancel|capability-probe|compact|edit|plan|question-free-text|question-multi|question|resume|shell-error|shell|steer-ack|steer-cancel|steer|subagent|todowrite|abort|error|usage|wire|events|messages|remoteMessages|remote|stopReason|toolKind|modelId|engineVersion|residualChars|expected|snapshot|reasoning|summary|status|kind|count|available)\b)/i;

const GENERIC_PATH_LEAVES = new Set([
  'type',
  'data',
  'text',
  'item',
  'name',
  'value',
  'params',
  'result',
  'id',
  'args',
  'model',
  'effort',
  'permission',
]);

function extractContextMatchTokens({ scenarios = [], frames = [], paths = [] }) {
  const patterns = [];
  for (const scenario of scenarios) {
    if (typeof scenario === 'string' && scenario.trim() !== '') {
      patterns.push(new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(scenario.trim())}(?![A-Za-z0-9-])`, 'i'));
    }
  }
  const substrings = [];
  for (const frame of frames) {
    if (typeof frame !== 'string' || frame.trim() === '') continue;
    const raw = frame.trim();
    substrings.push(raw);
    const stripped = raw.replace(/^(?:in|out):[^:]+:/, '');
    if (stripped.length >= 3) substrings.push(stripped);
  }
  for (const path of paths) {
    if (typeof path !== 'string' || path.trim() === '') continue;
    const raw = path.trim();
    substrings.push(raw);
    const stripped = raw.replace(/^\$\./, '').replace(/\[\]/g, '');
    if (stripped.length >= 4) substrings.push(stripped);
    const leaf = stripped.split('.').pop();
    if (leaf && leaf.length >= 4 && !GENERIC_PATH_LEAVES.has(leaf.toLowerCase())) {
      substrings.push(leaf);
    }
  }
  return { patterns, substrings };
}

function textMatchesTokens(text, tokens) {
  const lower = text.toLowerCase();
  if (tokens.patterns.some((re) => re.test(text))) return true;
  if (tokens.substrings.some((sub) => lower.includes(sub.toLowerCase()))) return true;
  return false;
}

const CAPABILITY_AUDIT_ANCHOR_RE =
  /(?:\b(?:S1b-Delta|S1b-Reality|subagent\.stats|totalTokens|totalDurationMs|totalToolUseCount|steerCancel|goalLiveEdit|contextWindowPush|askUserForm|thinkingTier|nativeInject|inFlightUsage|commandCatalog|subagentCardFields|protocol-absent|client-not-connected|experimental-disabled|policy-conservative|sideChannelSchema|sideChannelDiff|sessionStats|tokenUsage|subagentTiming|tool_use_result|subagent_progress|tool_calls|modelSwitchEffect|effortSwitchEffect|permissionSwitchEffect|settingSwitch|step_model_switching|model-hot-switch|featureFlag|experimentalApi)\b|turn\/settings\/update|(?:[a-z0-9_-]+\.(?:totalTokens|totalDurationMs|totalToolUseCount|subagentCard|steer|goal|plan|fork|compact|askUser|thinking|usage|modelSwitchEffect|effortSwitchEffect|permissionSwitchEffect))|(?:(?:frameTypesAdded|unclassifiedFrames|addedObservedUnsupported|sideChannelDiff|featureFlag|experimental):[^\s]+))/i;

/**
 * 严格校验 `--accept-structural-change`、`--accept-new-baseline`、`--accept-review` 与 `--accept-capability-audit` 的审阅理由：
 * 拒绝空串、空洞套话、过短字符以及未点名实际受影响场景/帧/字段路径/能力项的盖章。
 */
export function validateAcceptReason(kind, rawReason, context = undefined) {
  const label =
    kind === 'review'
      ? '--accept-review'
      : kind === 'capability-audit'
        ? '--accept-capability-audit'
        : kind === 'new-baseline'
          ? '--accept-new-baseline'
          : '--accept-structural-change';
  if (typeof rawReason !== 'string' || rawReason.trim() === '' || rawReason.trim().startsWith('--')) {
    if (kind === 'review') {
      throw new Error('--accept-review 缺少理由：接受 REVIEW 评估时必须写明审阅依据');
    }
    if (kind === 'capability-audit') {
      throw new Error('--accept-capability-audit 缺少理由：S1b 必须写明 S1b-Delta/S1b-Reality 核查的具体能力面或子键结论');
    }
    if (kind === 'new-baseline') {
      throw new Error('--accept-new-baseline 缺少理由：接受新增无基线场景时必须点名场景及验证依据');
    }
    throw new Error(
      '--accept-structural-change 缺少理由：可以接受结构变化，但必须写明看了什么、为什么可接受',
    );
  }
  const text = rawReason.trim();
  if (HOLLOW_REASON_RE.test(text) || text.length < MIN_ACCEPT_REASON_LENGTH) {
    throw new Error(
      `${label} 理由过短或为空洞套话（至少 ${MIN_ACCEPT_REASON_LENGTH} 字，且必须点名具体项）：${JSON.stringify(text)}`,
    );
  }
  const requiredIds = Array.isArray(context?.requiredIds) ? context.requiredIds.filter((s) => typeof s === 'string' && s.trim() !== '') : [];
  const requiredItems = Array.isArray(context?.requiredItems) ? context.requiredItems.filter((s) => typeof s === 'string' && s.trim() !== '') : [];
  const requiredSignals = Array.isArray(context?.requiredSignals)
    ? context.requiredSignals.filter((s) => typeof s === 'string' && s.trim() !== '')
    : [];
  if (kind === 'capability-audit') {
    const matchesToken = (item) => {
      const raw = item.trim();
      if (!raw) return false;
      const escaped = escapeRegExp(raw);
      const tailRe = /[A-Za-z0-9_-]$/.test(raw) ? '(?![A-Za-z0-9_-])' : '';
      const exactRe = new RegExp(`(?<![A-Za-z0-9_.:-])${escaped}${tailRe}`, 'i');
      if (exactRe.test(text)) return true;
      const sepIdx = Math.max(raw.lastIndexOf(':'), raw.lastIndexOf('.'));
      if (sepIdx >= 0) {
        const leaf = raw.slice(sepIdx + 1).trim();
        if (leaf.length >= 4 && !GENERIC_PATH_LEAVES.has(leaf.toLowerCase())) {
          const leafTailRe = /[A-Za-z0-9_-]$/.test(leaf) ? '(?![A-Za-z0-9_-])' : '';
          const leafRe = new RegExp(`(?<![A-Za-z0-9_.:-])${escapeRegExp(leaf)}${leafTailRe}`, 'i');
          return leafRe.test(text);
        }
      }
      return false;
    };
    const hasAnchor =
      CAPABILITY_AUDIT_ANCHOR_RE.test(text) ||
      requiredIds.some((id) => matchesToken(id));
    if (!hasAnchor) {
      throw new Error(
        `${label} 理由缺少具体审阅依据：必须点名能力面/子键或 S1b-Delta / S1b-Reality 核查结论`,
      );
    }
    if (requiredSignals.length > 0 && !requiredSignals.some(matchesToken)) {
      throw new Error(
        `${label} 理由未点名本次 S1b 新增触发信号（不可沿用旧例行理由；实际信号：${requiredSignals.slice(0, 5).join(', ')}）`,
      );
    }
    const itemsToCheck = requiredItems.length > 0 ? requiredItems : requiredIds;
    if (itemsToCheck.length > 0 && !itemsToCheck.some(matchesToken)) {
      throw new Error(
        `${label} 理由未点名本次待复查的能力项或触发信号（实际：${itemsToCheck.slice(0, 5).join(', ')}）`,
      );
    }
    return text;
  }
  if (!TECHNICAL_ANCHOR_RE.test(text)) {
    throw new Error(
      `${label} 理由缺少具体审阅依据：必须点名至少一个受影响场景（如 basic-turn）、wire 帧（如 in:ws:...）或字段路径（如 $.params.usage）`,
    );
  }
  if (context !== undefined && context !== null) {
    const byScenario = Array.isArray(context.byScenario) ? context.byScenario : [];
    if (byScenario.length > 0) {
      const missing = [];
      for (const entry of byScenario) {
        const tokens = extractContextMatchTokens({
          scenarios: entry?.scenario ? [entry.scenario] : [],
          frames: entry?.frames ?? [],
          paths: entry?.paths ?? [],
        });
        if (!textMatchesTokens(text, tokens)) {
          missing.push(entry?.scenario ?? '(unknown)');
        }
      }
      if (missing.length > 0) {
        throw new Error(
          `${label} 理由未覆盖实际受影响的场景（缺失：${missing.join(', ')}）：请点名受影响场景或其具体变更帧/字段路径`,
        );
      }
    } else {
      const scenarios = context.scenarios ?? [];
      const frames = context.frames ?? [];
      const paths = context.paths ?? [];
      if (scenarios.length > 0 || frames.length > 0 || paths.length > 0) {
        const tokens = extractContextMatchTokens({ scenarios, frames, paths });
        if (!textMatchesTokens(text, tokens)) {
          const sample = [...scenarios.slice(0, 3), ...frames.slice(0, 2), ...paths.slice(0, 2)].join(', ');
          throw new Error(
            `${label} 理由未引用实际受影响的场景或变更帧/字段（实际：${sample}）`,
          );
        }
      }
    }
  }
  return text;
}

const FLAT_IGNORED_DIRS = new Set(['eval', 'view', 'staged', 'recordings']);

/**
 * 校验候选根形状，返回场景列表（同时兼容 `<from>/<engine>/<scenario>` 与平铺 `<from>/<scenario>`）。
 *
 * 缺 `wire.jsonl` / `snapshot.json` 必须当场报错：静默跳过会让「评估通过」变成
 * 「什么都没评估」——这是本脚本最危险的失败模式。
 */
export function validateCandidateRoot({ from, engine }) {
  if (typeof from !== 'string' || from.trim() === '') throw new Error('--from 必须是非空路径');
  const root = resolve(from);
  if (!existsSync(root)) throw new Error(`--from 不存在：${root}`);
  if (!statSync(root).isDirectory()) throw new Error(`--from 不是目录：${root}`);
  const nestedDir = join(root, engine);
  let engineDir;
  let layout;
  let entries;
  if (existsSync(nestedDir) && statSync(nestedDir).isDirectory()) {
    engineDir = nestedDir;
    layout = 'nested';
    try {
      entries = readdirSync(engineDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(
        `候选根不可读：${engineDir}（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
  } else {
    let rootEntries;
    try {
      rootEntries = readdirSync(root, { withFileTypes: true });
    } catch (err) {
      throw new Error(
        `候选根不可读：${root}（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    const flatCandidates = rootEntries.filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !entry.name.startsWith('repeat-') &&
        !FLAT_IGNORED_DIRS.has(entry.name) &&
        (existsSync(join(root, entry.name, 'wire.jsonl')) ||
          existsSync(join(root, entry.name, 'snapshot.json'))),
    );
    if (flatCandidates.length === 0) {
      throw new Error(
        `--from 必须形如 <root>/<engine>/<scenario>/{wire.jsonl,snapshot.json} 或平铺 <root>/<scenario>/{wire.jsonl,snapshot.json}：` +
          `缺少引擎目录 ${nestedDir}`,
      );
    }
    engineDir = root;
    layout = 'flat';
    entries = flatCandidates;
  }
  const scenarios = [];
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
  return { root, engineDir, layout, scenarios: scenarios.sort() };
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
export function candidateInputSha256(engine, scenarios, root, engineDir = join(root, engine)) {
  const hash = createHash('sha256');
  hash.update(String(engine));
  hash.update('\u0000');
  for (const scenario of [...scenarios].sort()) {
    hash.update(scenario);
    hash.update('\u0000');
    const dir = join(engineDir, scenario);
    hash.update(readFileSync(join(dir, 'wire.jsonl')));
    hash.update('\u0000');
    hash.update(readFileSync(join(dir, 'snapshot.json')));
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** 把候选场景的 wire/snapshot 复制进临时根（expected 一律不复制）。 */
export function stageCandidate({ root, engine, engineDir = join(root, engine), scenarios, targetRoot }) {
  for (const scenario of scenarios) {
    const source = join(engineDir, scenario);
    const target = join(targetRoot, engine, scenario);
    mkdirSync(target, { recursive: true });
    for (const file of CANDIDATE_FILES) {
      cpSync(join(source, file), join(target, file));
    }
  }
  return targetRoot;
}

/** 结构对比：基线 wire vs 候选 wire（只读；不走适配器）。 */
export function compareStructure({
  baselineRoot,
  candidateRoot,
  candidateEngineDir,
  engine,
  scenario,
}) {
  const baselineDir = join(baselineRoot, engine, scenario);
  if (!existsSync(join(baselineDir, 'wire.jsonl'))) {
    return {
      skipped: true,
      reason: `基线缺少 wire.jsonl：${baselineDir}`,
    };
  }
  try {
    const candDir = join(candidateEngineDir ?? join(candidateRoot, engine), scenario);
    const report = buildReport(baselineDir, candDir, diffOptionsFor(engine));
    const affectedFrames = [...new Set((report.frames ?? []).map((f) => f.label).filter(Boolean))].slice(0, 20);
    const affectedPaths = [
      ...new Set(
        (report.frames ?? [])
          .flatMap((f) => (f.changes ?? []).map((c) => c.path))
          .filter(Boolean),
      ),
    ].slice(0, 30);
    return {
      skipped: false,
      summary: report.summary,
      verdict: report.verdict,
      frames: report.frames.length,
      ...(affectedFrames.length > 0 ? { affectedFrames } : {}),
      ...(affectedPaths.length > 0 ? { affectedPaths } : {}),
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
      ...runtimeInvariantFields(''),
    };
  }
  const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  const parsed = readJsonFile(reportPath);
  const outputText = replayOutputText(parsed, output);
  if (result?.error !== undefined && result.error !== null) {
    return {
      status: 'failed',
      error: firstLine(result.error.message) || '子进程执行失败（可能是超时）',
      output: tail(output),
      ...runtimeInvariantFields(outputText),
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
      ...runtimeInvariantFields(outputText),
    };
  }
  if (parsed === undefined) {
    return {
      status: 'failed',
      error: `vitest 未产出 JSON 报告（${reportPath}），无法确认驱动结果`,
      exitCode,
      output: tail(output),
      ...runtimeInvariantFields(outputText),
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
      ...runtimeInvariantFields(outputText),
    };
  }
  if (passed === 0) {
    return {
      status: 'failed',
      error: `没有匹配到场景 ${scenario} 的 replay 用例（测试被全部跳过，不能算驱动成功）`,
      exitCode,
      output: tail(output),
      ...runtimeInvariantFields(outputText),
    };
  }
  return { status: 'ok', passed, failed, ...runtimeInvariantFields(outputText) };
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

const DELTA_EVENT_TYPES = new Set(['text.delta', 'thinking.delta', 'reasoning.delta']);
const CORE_USAGE_NUMBER_KEYS = new Set(['inputTokens', 'outputTokens', 'totalTokens']);
const VOLATILE_USAGE_KEY_RE = /^(?:cache|reasoning|duration|cost|latency|elapsed)/i;
const EXPECTED_DIFF_SAMPLE_CAP = 40;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonKindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function previewJsonValue(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return raw.length <= 64 ? JSON.stringify(value) : `${raw.slice(0, 61)}...`;
}

function normalizeTextLengthTokens(text) {
  return text.replace(/<text:length=(\d+)>/g, (_, digits) =>
    Number(digits) === 0 ? '<text:length=0>' : '<text:length=*>',
  );
}

function deltaPayloadInfo(item) {
  for (const field of ['delta', 'text', 'thinking']) {
    if (typeof item[field] !== 'string') continue;
    const raw = item[field];
    const match = /^<text:length=(\d+)>$/.exec(raw);
    const len = match ? Number(match[1]) : raw.length;
    return { field, length: len };
  }
  return null;
}

function collapseEventSequence(seq) {
  if (!Array.isArray(seq)) return seq;
  const collapsed = [];
  for (const item of seq) {
    if (isPlainObject(item) && typeof item.type === 'string' && DELTA_EVENT_TYPES.has(item.type)) {
      const info = deltaPayloadInfo(item);
      const turnKey = item.turnId ?? '';
      const keySig = Object.keys(item).sort().join(',');
      const prev = collapsed[collapsed.length - 1];
      if (
        prev !== undefined &&
        prev._collapsedDelta === true &&
        prev.type === item.type &&
        (prev.turnId ?? '') === turnKey &&
        prev._keySig === keySig
      ) {
        prev._chunkCount += 1;
        prev._mergedLength += info ? info.length : 0;
        continue;
      }
      const clone = { ...item };
      if (info !== null) clone[info.field] = '<merged-delta>';
      Object.defineProperty(clone, '_collapsedDelta', { value: true, enumerable: false });
      Object.defineProperty(clone, '_keySig', { value: keySig, enumerable: false });
      clone._chunkCount = 1;
      clone._mergedLength = info ? info.length : 0;
      collapsed.push(clone);
      continue;
    }
    collapsed.push(item);
  }
  return collapsed;
}

function pushExpectedChange(target, entry, cap = EXPECTED_DIFF_SAMPLE_CAP) {
  if (target.length < cap) target.push(entry);
}

function comparePositiveVolatileNumber(oldNum, newNum, path, out, allowZeroToPositive = false) {
  if (oldNum === newNum) return;
  if (!allowZeroToPositive && ((oldNum === 0) !== (newNum === 0))) {
    out.semanticTotal += 1;
    pushExpectedChange(out.semanticChanges, `${path}: ${oldNum} -> ${newNum}`);
    return;
  }
  out.valueTotal += 1;
  pushExpectedChange(out.valueChanges, `${path}: ${oldNum} -> ${newNum}`);
}

function walkExpectedDiff(oldVal, newVal, path, ctx, out) {
  if (oldVal === newVal) return;

  const oldKind = jsonKindOf(oldVal);
  const newKind = jsonKindOf(newVal);
  if (oldKind !== newKind) {
    out.semanticTotal += 1;
    pushExpectedChange(out.semanticChanges, `${path}: type ${oldKind} -> ${newKind}`);
    return;
  }

  if (oldKind === 'string') {
    if (normalizeTextLengthTokens(oldVal) === normalizeTextLengthTokens(newVal)) {
      out.valueTotal += 1;
      pushExpectedChange(out.valueChanges, `${path}: ${oldVal} -> ${newVal}`);
    } else {
      out.semanticTotal += 1;
      pushExpectedChange(out.semanticChanges, `${path}: ${previewJsonValue(oldVal)} -> ${previewJsonValue(newVal)}`);
    }
    return;
  }

  if (oldKind === 'boolean') {
    out.semanticTotal += 1;
    pushExpectedChange(out.semanticChanges, `${path}: ${String(oldVal)} -> ${String(newVal)}`);
    return;
  }

  if (oldKind === 'number') {
    const key = ctx.key ?? '';
    if (key === 'residualChars') {
      out.semanticTotal += 1;
      pushExpectedChange(out.semanticChanges, `${path}: ${oldVal} -> ${newVal}`);
      return;
    }
    if (ctx.inModels) {
      out.semanticTotal += 1;
      pushExpectedChange(out.semanticChanges, `${path}: ${oldVal} -> ${newVal}`);
      return;
    }
    if (ctx.inUsage) {
      if (VOLATILE_USAGE_KEY_RE.test(key)) {
        comparePositiveVolatileNumber(oldVal, newVal, path, out, true);
        return;
      }
      if (CORE_USAGE_NUMBER_KEYS.has(key) || (Number.isFinite(oldVal) && Number.isFinite(newVal))) {
        comparePositiveVolatileNumber(oldVal, newVal, path, out, false);
        return;
      }
    }
    if (
      ctx.deltaEventCount === true ||
      (ctx.inWire && !ctx.inModels) ||
      (ctx.inCommands && key === 'count') ||
      key === '_chunkCount' ||
      key === '_mergedLength' ||
      key === 'placeholders' ||
      path === 'remote.eventCount' ||
      /^(?:durationMs|elapsedMs|latencyMs)$/i.test(key)
    ) {
      comparePositiveVolatileNumber(oldVal, newVal, path, out, false);
      return;
    }
    out.semanticTotal += 1;
    pushExpectedChange(out.semanticChanges, `${path}: ${oldVal} -> ${newVal}`);
    return;
  }

  if (oldKind === 'array') {
    if (ctx.ompTextLengths === true) {
      const bothNumbers =
        oldVal.every((x) => typeof x === 'number') && newVal.every((x) => typeof x === 'number');
      if (bothNumbers && oldVal.length > 0 && newVal.length > 0) {
        if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
          out.valueTotal += 1;
          pushExpectedChange(
            out.valueChanges,
            `${path}: [${oldVal.join(',')}] -> [${newVal.join(',')}]`,
          );
        }
        return;
      }
    }
    const left = ctx.collapseEvents === true ? collapseEventSequence(oldVal) : oldVal;
    const right = ctx.collapseEvents === true ? collapseEventSequence(newVal) : newVal;
    if (left.length !== right.length) {
      out.semanticTotal += 1;
      pushExpectedChange(out.semanticChanges, `${path}: length ${left.length} -> ${right.length}`);
    }
    const minLen = Math.min(left.length, right.length);
    for (let i = 0; i < minLen; i += 1) {
      walkExpectedDiff(
        left[i],
        right[i],
        `${path}[${i}]`,
        {
          ...ctx,
          key: '',
          collapseEvents: false,
          ompTextLengths: false,
          deltaEventCount: false,
        },
        out,
      );
    }
    return;
  }

  if (isPlainObject(oldVal) && isPlainObject(newVal)) {
    const oldKeys = Object.keys(oldVal).sort();
    const newKeys = Object.keys(newVal).sort();
    const newKeySet = new Set(newKeys);
    const oldKeySet = new Set(oldKeys);
    for (const k of oldKeys) {
      if (!newKeySet.has(k)) {
        out.semanticTotal += 1;
        pushExpectedChange(out.semanticChanges, `${path}: removed key ${k}`);
      }
    }
    for (const k of newKeys) {
      if (!oldKeySet.has(k)) {
        out.semanticTotal += 1;
        pushExpectedChange(out.semanticChanges, `${path}: added key ${k}`);
      }
    }
    const objType = typeof oldVal.type === 'string' ? oldVal.type : undefined;
    const isOmpTextObj =
      Object.prototype.hasOwnProperty.call(oldVal, 'residualChars') &&
      (Object.prototype.hasOwnProperty.call(oldVal, 'lengths') ||
        Object.prototype.hasOwnProperty.call(oldVal, 'placeholders'));
    const nextBaseCtx = {
      ...ctx,
      inWire: ctx.inWire || path === 'wire',
      inUsage: ctx.inUsage || objType === 'usage',
      inModels: ctx.inModels || objType === 'models.update',
      inCommands: ctx.inCommands || objType === 'commands.update',
    };
    for (const k of oldKeys) {
      if (!newKeySet.has(k)) continue;
      const childPath = path === '$' ? k : `${path}.${k}`;
      const isEventsCountsContainer = childPath === 'events.counts' || path === 'events.counts';
      walkExpectedDiff(
        oldVal[k],
        newVal[k],
        childPath,
        {
          ...nextBaseCtx,
          key: k,
          inWire: nextBaseCtx.inWire || k === 'wire',
          inUsage: nextBaseCtx.inUsage || k === 'usage',
          inModels: nextBaseCtx.inModels || k === 'models',
          inCommands: nextBaseCtx.inCommands || k === 'commands',
          collapseEvents: path === '$' && k === 'events',
          ompTextLengths: isOmpTextObj && k === 'lengths',
          deltaEventCount: isEventsCountsContainer && path === 'events.counts' && k.endsWith('.delta'),
        },
        out,
      );
    }
  }
}

/**
 * 对比基线 `expected.json` 与 staging 重算出的 `expected.json`。
 *
 * 自动把 `<text:length=N>`、`events` 连续 `*.delta` 分片、`usage` 正数用量、
 * `commands.update.count`、OMP `text.lengths`/`placeholders` 与 `wire` 正数帧计数归入 `VALUE_ONLY`；
 * 把 `eventTypes`、消息 `kind/status/toolKind/stopReason`、`models.update.available`、
 * `residualChars`、`0<->N` 计数翻转与键增删归入 `SEMANTIC_CHANGED`。
 */
export function diffExpectedJson(oldExpected, newExpected) {
  if (oldExpected === undefined || oldExpected === null) {
    return {
      verdict: 'NO_BASELINE',
      semanticChanges: ['missing baseline expected.json'],
      valueChanges: [],
      semanticCount: 1,
      valueCount: 0,
    };
  }
  if (newExpected === undefined || newExpected === null) {
    return {
      verdict: 'SEMANTIC_CHANGED',
      semanticChanges: ['staged expected.json is missing or invalid'],
      valueChanges: [],
      semanticCount: 1,
      valueCount: 0,
    };
  }
  const out = {
    semanticChanges: [],
    valueChanges: [],
    semanticTotal: 0,
    valueTotal: 0,
  };
  walkExpectedDiff(
    oldExpected,
    newExpected,
    '$',
    {
      key: '',
      inWire: false,
      inUsage: false,
      inModels: false,
      inCommands: false,
      collapseEvents: Array.isArray(oldExpected) && Array.isArray(newExpected),
      ompTextLengths: false,
      deltaEventCount: false,
    },
    out,
  );
  let verdict = 'CLEAN';
  if (out.semanticTotal > 0) verdict = 'SEMANTIC_CHANGED';
  else if (out.valueTotal > 0) verdict = 'VALUE_ONLY';
  return {
    verdict,
    semanticChanges: out.semanticChanges,
    valueChanges: out.valueChanges,
    semanticCount: out.semanticTotal,
    valueCount: out.valueTotal,
  };
}

/** 汇总多场景 expected.json 语义 diff：SEMANTIC_CHANGED > NO_BASELINE > VALUE_ONLY > CLEAN。 */
export function summarizeExpectedDiffs(entries) {
  const counts = { CLEAN: 0, VALUE_ONLY: 0, SEMANTIC_CHANGED: 0, NO_BASELINE: 0 };
  const scenarios = [];
  for (const item of Array.isArray(entries) ? entries : []) {
    const diff = item?.diff ?? {};
    const v =
      diff.verdict === 'SEMANTIC_CHANGED' ||
      diff.verdict === 'NO_BASELINE' ||
      diff.verdict === 'VALUE_ONLY' ||
      diff.verdict === 'CLEAN'
        ? diff.verdict
        : 'SEMANTIC_CHANGED';
    counts[v] += 1;
    scenarios.push({
      scenario: item.scenario,
      verdict: v,
      semanticCount: diff.semanticCount ?? (diff.semanticChanges?.length ?? 0),
      valueCount: diff.valueCount ?? (diff.valueChanges?.length ?? 0),
      semanticChanges: diff.semanticChanges ?? [],
      valueChanges: diff.valueChanges ?? [],
    });
  }
  let overallVerdict = 'CLEAN';
  if (counts.SEMANTIC_CHANGED > 0) overallVerdict = 'SEMANTIC_CHANGED';
  else if (counts.NO_BASELINE > 0) overallVerdict = 'NO_BASELINE';
  else if (counts.VALUE_ONLY > 0) overallVerdict = 'VALUE_ONLY';
  return { overallVerdict, counts, scenarios };
}

/** 读取基线根与 staging 根的 expected.json 并生成场景级语义 diff 摘要。 */
export function diffExpectedRoot({
  baselineRoot = BASELINE_SNAPSHOTS_ROOT,
  stagedRoot,
  engine,
  scenarios,
}) {
  const entries = scenarios.map((scenario) => {
    const baseFile = join(baselineRoot, engine, scenario, 'expected.json');
    const stagedFile = join(stagedRoot, engine, scenario, 'expected.json');
    const oldExpected = existsSync(baseFile) ? readJsonFile(baseFile) : undefined;
    const newExpected = existsSync(stagedFile) ? readJsonFile(stagedFile) : undefined;
    return { scenario, diff: diffExpectedJson(oldExpected, newExpected) };
  });
  return summarizeExpectedDiffs(entries);
}

/** 格式化 expected.json 语义 diff 为紧凑 Markdown 段落（供 candidate-eval 与 doctor 复用）。 */
export function formatExpectedDiffMarkdown(expectedDiff) {
  if (expectedDiff === undefined || expectedDiff === null) return [];
  if (expectedDiff.skipped === true) {
    return [
      '',
      '## Staging Expected Diff',
      '',
      `- 状态：已跳过（${expectedDiff.reason ?? 'skipped'}）`,
    ];
  }
  const counts = expectedDiff.counts ?? {};
  const lines = [
    '',
    '## Staging Expected Diff',
    '',
    `- 总判定：**${expectedDiff.overallVerdict}**（CLEAN=${counts.CLEAN ?? 0} / VALUE_ONLY=${counts.VALUE_ONLY ?? 0} / SEMANTIC_CHANGED=${counts.SEMANTIC_CHANGED ?? 0} / NO_BASELINE=${counts.NO_BASELINE ?? 0}）`,
    '',
    '| 场景 | Expected Diff | 语义变更 | 仅值波动 | 样本 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of expectedDiff.scenarios ?? []) {
    const sample =
      row.semanticChanges?.[0] ??
      row.valueChanges?.[0] ??
      '-';
    lines.push(
      `| ${row.scenario} | ${row.verdict} | ${row.semanticCount ?? 0} | ${row.valueCount ?? 0} | \`${String(sample).replace(/`/g, "'")}\` |`,
    );
  }
  const semanticRows = (expectedDiff.scenarios ?? []).filter(
    (row) => (row.semanticChanges?.length ?? 0) > 0,
  );
  if (semanticRows.length > 0) {
    lines.push('', '### 语义变更明细（需高阶模型/人工审阅）');
    for (const row of semanticRows) {
      lines.push('', `- **${row.scenario}** (${row.verdict}):`);
      for (const item of row.semanticChanges.slice(0, 10)) {
        lines.push(`  - \`${item}\``);
      }
      if ((row.semanticCount ?? row.semanticChanges.length) > 10) {
        lines.push(`  - …共 ${row.semanticCount ?? row.semanticChanges.length} 处`);
      }
    }
  }
  return lines;
}

/**
 * 把「已人工审阅并接受的结构变化」记到对应场景的结构判定上（纯函数，selftest 直接钉）。
 *
 * 语义边界（与 SKILL S4 的 `--accept-structural-change` 同源）：
 *  · 只对**可审阅的结构增删**（`verdict === 'BLOCKING'`）生效，且理由必填且必须过严格校验；
 *  · `skipped`（基线缺失）/ `error`（解析失败）/ `INCONCLUSIVE`（方差吃掉信号）**一律不可接受**
 *    —— 那是「证据不足」，不是「审阅意见」，接受它等于把 fail-closed 换成 fail-open；
 *  · 接受只是把该场景的判定从「结构阻断」降级为「需审阅（REVIEW）」，不改结构差异事实
 *    （`summary` / `structural` 计数原样保留），台账侧仍必须写明理由。
 */
export function acceptStructuralChanges(rows, reason) {
  if (reason === undefined || reason === null || String(reason).trim() === '') return [];
  const blockingRows = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const structural = row?.structural;
    if (structural === undefined || structural === null) continue;
    if (structural.verdict !== 'BLOCKING') continue;
    if (structural.skipped === true || structural.error !== undefined) continue;
    if (row.drive !== 'ok') continue;
    blockingRows.push(row);
  }
  if (blockingRows.length === 0) {
    validateAcceptReason('structural-change', reason);
    return [];
  }
  const text = validateAcceptReason('structural-change', reason, {
    byScenario: blockingRows.map((row) => ({
      scenario: row.scenario,
      frames: row.structural.affectedFrames ?? [],
      paths: row.structural.affectedPaths ?? [],
    })),
  });
  const accepted = [];
  for (const row of blockingRows) {
    row.structural.accepted = { kind: 'structural-change', reason: text };
    accepted.push(row.scenario);
  }
  return accepted;
}

/**
 * 把「已人工审阅并接受的新增无基线场景」记到对应场景的结构判定上（纯函数，selftest 直接钉）。
 *
 * 语义边界：
 *  · 只对 `drive === 'ok' && structural.skipped === true && structural.error === undefined` 生效，
 *    且理由必填并必须点名全部新增无基线场景；
 *  · 解析失败（`error`）、驱动失败（`drive !== 'ok'`）或已有基线时的 `BLOCKING` / `INCONCLUSIVE`
 *    **一律不可**借此接受；
 *  · 接受只把该场景从 `BLOCKED` 降级为 `REVIEW`（后续晋级仍必须带 `--accept-review` 审阅 expected）。
 */
export function acceptMissingBaselines(rows, reason) {
  if (reason === undefined || reason === null || String(reason).trim() === '') return [];
  const missingRows = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const structural = row?.structural;
    if (structural === undefined || structural === null) continue;
    if (structural.skipped !== true || structural.error !== undefined) continue;
    if (row.drive !== 'ok') continue;
    missingRows.push(row);
  }
  if (missingRows.length === 0) {
    validateAcceptReason('new-baseline', reason);
    return [];
  }
  const text = validateAcceptReason('new-baseline', reason, {
    byScenario: missingRows.map((row) => ({ scenario: row.scenario })),
  });
  const accepted = [];
  for (const row of missingRows) {
    row.structural.accepted = { kind: 'new-baseline', reason: text };
    accepted.push(row.scenario);
  }
  return accepted;
}

/**
 * 总判定：驱动失败/结构破坏/基线缺失（证据不完整）→ BLOCKED；仅值差异 → REVIEW；否则 PASS。
 *
 * 结构 `BLOCKING` 只有在**已带显式审阅接受**（`structural.accepted?.kind === 'structural-change'`）时才降级为 REVIEW；
 * 基线缺失（`skipped: true`）只有在**已带显式新基线接受**（`structural.accepted?.kind === 'new-baseline'`）时才降级为 REVIEW；
 * `INCONCLUSIVE`（方差 ≥ 差异）即便带接受理由也仍然 BLOCKED —— 方差没有被消除，归因不成立。
 */
export function aggregateVerdict(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 'BLOCKED';
  // 高确定性运行期不变量与驱动/结构判定解耦：即使 vitest 用例通过（例如某条路径
  // 只打印未断言），只要输出里带这三条码之一就阻断；ci-only 近似码不在此列。
  if (
    rows.some(
      (row) =>
        row?.runtimeBlocking === true ||
        (Array.isArray(row?.runtimeInvariantViolations) &&
          row.runtimeInvariantViolations.some((code) => BLOCKING_INVARIANT_SET.has(code))),
    )
  ) {
    return 'BLOCKED';
  }
  if (rows.some((row) => row.drive !== 'ok')) return 'BLOCKED';
  const structures = rows.map((row) => row.structural).filter(Boolean);
  if (structures.length !== rows.length) return 'BLOCKED';
  if (
    structures.some(
      (item) =>
        item.error !== undefined ||
        (item.skipped === true && item.accepted?.kind !== 'new-baseline'),
    )
  ) {
    return 'BLOCKED';
  }
  if (structures.some((item) => item.verdict === 'INCONCLUSIVE')) return 'BLOCKED';
  if (
    structures.some(
      (item) =>
        item.verdict === 'BLOCKING' &&
        (item.accepted === undefined || item.accepted?.kind === 'new-baseline'),
    )
  ) {
    return 'BLOCKED';
  }
  if (
    structures.some(
      (item) => item.skipped === true || item.verdict === 'BLOCKING' || item.verdict === 'REVIEW',
    )
  ) {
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
  const { root, engineDir, layout, scenarios } = validateCandidateRoot({ from: args.from, engine });
  // 测试文件在装配阶段就校验：不存在的文件绝不能等到「没跑」才暴露。
  const testFile = resolveReplayTest(engine, io.testFiles ?? ENGINE_REPLAY_TESTS);
  const vitestEntry =
    args.dryRun === true && args.stageExpectedDiff !== true
      ? undefined
      : args.dryRun === true && io.spawnSync === undefined && io.recomputeStagedExpected === undefined
        ? undefined
        : resolveVitest(io.vitestEntry);
  const baselineRoot = io.baselineRoot ?? BASELINE_SNAPSHOTS_ROOT;
  const timeoutSec = args.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const outDir = resolve(
    args.out ?? join(ROOT, '.dev', 'engine-candidate-eval', `${engine}-${timestampForPath()}`),
  );
  const workRoot = mkdtempSync(join(tmpdir(), 'cs-engine-candidate-eval-'));
  const stagedRoot = join(workRoot, 'snapshots');
  const log = io.log ?? (() => {});

  const rows = [];
  let expectedDiff;
  let stagedCapEvidence;
  let capabilityEvidence;
  try {
    stageCandidate({ root, engine, engineDir, scenarios, targetRoot: stagedRoot });
    log(`[candidate-eval] ${engine}: 已装配 ${scenarios.length} 个场景（${layout}；eval 模式，不写盘）`);
    for (const scenario of scenarios) {
      const structural = compareStructure({
        baselineRoot,
        candidateRoot: root,
        candidateEngineDir: engineDir,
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
        runtimeInvariantViolations: Array.isArray(drive.runtimeInvariantViolations)
          ? [...drive.runtimeInvariantViolations]
          : [],
        runtimeBlocking: drive.runtimeBlocking === true,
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

    if (args.stageExpectedDiff === true) {
      const okScenarios = rows.filter((row) => row.drive === 'ok').map((row) => row.scenario);
      if (args.dryRun === true && io.recomputeStagedExpected === undefined && io.spawnSync === undefined) {
        expectedDiff = { skipped: true, reason: 'dry-run 模式未提供 spawnSync，跳过 staging 期望预览' };
      } else if (okScenarios.length === 0) {
        expectedDiff = { skipped: true, reason: '无 drive=ok 场景，跳过 staging 期望预览' };
      } else {
        const diffStageRoot = join(workRoot, 'staged-expected-diff');
        stageCandidate({ root, engine, engineDir, scenarios: okScenarios, targetRoot: diffStageRoot });
        const recompute = io.recomputeStagedExpected ?? recomputeStagedExpected;
        recompute({
          engine,
          scenarios: okScenarios,
          stagedRoot: diffStageRoot,
          vitestEntry: io.vitestEntry,
          testFiles: io.testFiles ?? ENGINE_REPLAY_TESTS,
          timeoutSec,
          spawn: io.spawnSync ?? spawnSync,
        });
        expectedDiff = diffExpectedRoot({
          baselineRoot,
          stagedRoot: diffStageRoot,
          engine,
          scenarios: okScenarios,
        });
        if (hasSubagentStatsDeclaration(engine)) {
          const capAudit = auditCandidateWithEffectiveBaseline({
            candidateRoot: diffStageRoot,
            baselineRoot,
            engine,
            candidateScenarios: okScenarios,
            candidateMode: false,
            ...(io.capBaselinePath !== undefined ? { baselinePath: io.capBaselinePath } : {}),
          });
          if (!capAudit.skipped) {
            stagedCapEvidence = {
              ...capAudit,
              evaluatedOnStagedExpected: true,
            };
          }
        }
      }
    }
    capabilityEvidence = stagedCapEvidence;
    if (capabilityEvidence === undefined && hasSubagentStatsDeclaration(engine)) {
      const capAudit = auditCandidateWithEffectiveBaseline({
        candidateRoot: stagedRoot,
        baselineRoot,
        engine,
        candidateScenarios: scenarios,
        candidateMode: true,
        ...(io.capBaselinePath !== undefined ? { baselinePath: io.capBaselinePath } : {}),
      });
      if (!capAudit.skipped) {
        capabilityEvidence = {
          ...capAudit,
          evaluatedOnStagedExpected: false,
        };
      }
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
      const meta = readJsonFile(join(engineDir, scenario, 'snapshot.json'));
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
      wireSha256: candidateInputSha256(engine, scenarios, root, engineDir),
    };
  })();

  const acceptedScenarios = acceptStructuralChanges(rows, args.acceptStructuralChange);
  const acceptedNewBaselineScenarios = acceptMissingBaselines(rows, args.acceptNewBaseline);
  const verdict = capabilityEvidence?.hardBlocking ? 'BLOCKED' : aggregateVerdict(rows);
  const report = {
    engine,
    candidateRoot: root,
    candidateLayout: layout,
    candidateMeta,
    outDir,
    generatedAt: new Date().toISOString(),
    driveMode: 'eval',
    // 顶层 verdict 与 overall.verdict 同源，便于 --json 消费方直接读。
    verdict,
    // 纪律事实：基线根 expected 未被触碰；--stage-expected-diff 仅在临时目录预览并随 finally 删除。
    expectedRecomputed: false,
    note:
      '语义层用 CS_SNAPSHOT=eval 驱动（不写盘、不做 expected 逐字节比对）；' +
      '候选根 refresh 被 test/snapshot/replay.ts 的 assertRecordAllowed 拒绝，基线 expected 未重算。',
    overall: {
      verdict,
      driveFailed: rows.some((row) => row.drive !== 'ok'),
      runtimeInvariantViolations: [
        ...new Set(rows.flatMap((row) => row.runtimeInvariantViolations ?? [])),
      ],
      runtimeBlocking: rows.some((row) => row.runtimeBlocking === true),
      structuralBlocking: rows.some(
        (row) =>
          row.structural?.error !== undefined ||
          row.structural?.skipped === true ||
          row.structural?.verdict === 'BLOCKING' ||
          row.structural?.verdict === 'INCONCLUSIVE',
      ),
      missingBaseline: rows.some((row) => row.structural?.skipped === true),
      capabilityEvidenceBlocking: capabilityEvidence?.hardBlocking === true,
      // 事实口径不变（结构差异确实存在）；另记「谁被人工审阅接受」，供晋级闸判定与台账留痕。
      structuralAccepted: acceptedScenarios.length > 0,
      acceptedScenarios,
      newBaselineAccepted: acceptedNewBaselineScenarios.length > 0,
      acceptedNewBaselineScenarios,
    },
    ...(capabilityEvidence === undefined ? {} : { capabilityEvidence }),
    ...(acceptedScenarios.length === 0
      ? {}
      : {
          acceptStructuralChange: {
            reason: String(args.acceptStructuralChange).trim(),
            scenarios: acceptedScenarios,
          },
        }),
    ...(acceptedNewBaselineScenarios.length === 0
      ? {}
      : {
          acceptNewBaseline: {
            reason: String(args.acceptNewBaseline).trim(),
            scenarios: acceptedNewBaselineScenarios,
          },
        }),
    ...(expectedDiff === undefined ? {} : { expectedDiff }),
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
    `- runtimeInvariantViolations：${
      report.overall.runtimeInvariantViolations?.length
        ? report.overall.runtimeInvariantViolations.join(', ')
        : '（无）'
    }`,
    `- runtimeBlocking：${report.overall.runtimeBlocking === true ? 'true' : 'false'}`,
    ...(report.acceptStructuralChange === undefined
      ? []
      : [
          `- 结构变化已按人工审阅接受（\`--accept-structural-change\`）：${report.acceptStructuralChange.reason}`,
          `  · 接受场景：${report.acceptStructuralChange.scenarios.join(', ')}（结构差异计数不变，仅降级为 REVIEW）`,
        ]),
    ...(report.acceptNewBaseline === undefined
      ? []
      : [
          `- 新增无基线场景已按人工审阅接受（\`--accept-new-baseline\`）：${report.acceptNewBaseline.reason}`,
          `  · 接受场景：${report.acceptNewBaseline.scenarios.join(', ')}（基线缺失，仅降级为 REVIEW）`,
        ]),
    '',
    '| 场景 | drive | 结构 | 新增 | 删除 | 类型变化 | 疑似搬家 | label 变化 | 结构判定 | runtimeInvariantViolations | runtimeBlocking |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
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
          : `${String(row.structural?.verdict ?? (row.structural?.skipped === true ? 'skipped' : 'error'))}（已人工审阅接受）`
      } | ${row.runtimeInvariantViolations?.length ? row.runtimeInvariantViolations.join(', ') : '（无）'} | ${
        row.runtimeBlocking === true ? 'true' : 'false'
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
      const suffix =
        row.structural?.accepted?.kind === 'new-baseline'
          ? '（基线缺失，已按 --accept-new-baseline 人工审阅接受并降级为 REVIEW）'
          : '（基线缺失，证据不完整，总判定阻断为 BLOCKED）';
      lines.push('', `> ${row.scenario}：${row.structural.reason}${suffix}`);
    }
  }
  const invariantRows = report.scenarios.filter(
    (row) => (row.runtimeInvariantViolations?.length ?? 0) > 0,
  );
  if (invariantRows.length > 0) {
    lines.push('', '## 运行期不变量命中', '');
    for (const row of invariantRows) {
      lines.push(
        `- ${row.scenario}：${row.runtimeInvariantViolations.join(', ')}` +
          `${row.runtimeBlocking === true ? '（runtimeBlocking=true）' : ''}`,
      );
    }
  }
  lines.push(...formatExpectedDiffMarkdown(report.expectedDiff));
  if (report.capabilityEvidence !== undefined) {
    const ce = report.capabilityEvidence;
    const c = ce.counts ?? {};
    lines.push(
      '',
      '## Capability Evidence Audit (`subagent.stats`)',
      '',
      `- proven=${c.proven ?? 0} / unproven=${c.unproven ?? 0} / deferred=${c.deferred ?? 0} / unobserved=${c.unobserved ?? 0} / not-applicable=${c.notApplicable ?? 0} / contradiction=${ce.contradictions?.length ?? c.contradiction ?? 0} / regressions=${ce.regressions?.length ?? 0} / sideChannelErrors=${ce.sideChannelErrors?.length ?? 0} / baselineErrors=${ce.baselineErrors?.length ?? 0}`,
      ...(ce.contradictions ?? []).map((item) => `- [HARD] ${item.code} ${item.key}: ${item.detail}`),
      ...(ce.regressions ?? []).map((item) => `- [HARD] ${item.code} ${item.key}: ${item.detail}`),
      ...(ce.sideChannelErrors ?? []).map((item) => `- [HARD] SIDE_CHANNEL_ERROR ${item.engine ?? ''}/${item.scenario ?? ''}: ${JSON.stringify(item.error ?? item)}`),
      ...(ce.baselineErrors ?? []).map((item) => `- [HARD] ${item.code} ${item.key ?? ''}: ${item.detail}`),
    );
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
    assert(
      report.scenarios.every(
        (row) => Array.isArray(row.runtimeInvariantViolations) && row.runtimeBlocking === false,
      ),
      'dry-run rows 必须携带空 runtimeInvariantViolations / runtimeBlocking=false',
    );
    assert(
      report.overall.runtimeBlocking === false &&
        Array.isArray(report.overall.runtimeInvariantViolations) &&
        report.overall.runtimeInvariantViolations.length === 0,
      'overall 必须明示 runtimeInvariantViolations / runtimeBlocking',
    );
    assert(report.expectedRecomputed === false, 'must 明确 expected 未重算');
    assert(existsSync(join(temp, 'out', 'report.md')), '报告 md 未落盘');
    const dryRunMarkdown = readFileSync(join(temp, 'out', 'report.md'), 'utf8');
    assert(dryRunMarkdown.includes('expected：**未重算**'), '报告必须写明 expected 未重算');
    assert(dryRunMarkdown.includes('runtimeInvariantViolations'), '报告 Markdown 必须明示 runtimeInvariantViolations');
    assert(dryRunMarkdown.includes('runtimeBlocking'), '报告 Markdown 必须明示 runtimeBlocking');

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

    // 5c) pi 只豁免模型可选推理块元数据的**存在性翻转**（optionalLeafPaths），
    // 且必须用真实 buildReport 证明：类型退化与同帧其它新增仍判 BLOCKING。
    const piOptions = diffOptionsFor('pi');
    assert(piOptions.noisePaths.length === 0, 'pi 不得用 noisePaths（那会连类型退化一起放过）');
    assert(piOptions.optionalLeafPaths.length === 1, 'pi 必须只提供一条推理块可选叶子路径');
    const piLeafPath = piOptions.optionalLeafPaths[0];
    for (const path of [
      '$.message.content[].thinking',
      '$.message.content[].thinkingSignature',
      '$.messages[].content[].thinking',
      '$.messages[].content[].thinkingSignature',
    ]) {
      assert(piLeafPath.test(path), `pi optionalLeafPaths 必须命中 ${path}`);
    }
    for (const path of [
      '$.message.responseModel',
      '$.message.content[].text',
      '$.messages.content[].thinking',
      '$.message[].content[].thinking',
    ]) {
      assert(!piLeafPath.test(path), `pi optionalLeafPaths 不得命中 ${path}`);
    }
    const piMsg = (content) => ({
      channel: 'rpc',
      direction: 'in',
      payload: { type: 'message_end', message: { role: 'assistant', content } },
    });
    // 反例必须走**真实** buildReport（正则自证不算）：临时 wire 文件逐条落盘。
    let piWireSeq = 0;
    const piWire = (payloads) => {
      const dir = join(temp, `pi-leaf-${(piWireSeq += 1)}`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'wire.jsonl');
      writeFileSync(file, payloads.map((p) => `${JSON.stringify(p)}\n`).join(''));
      return file;
    };
    const piBaseline = piMsg([{ type: 'text', text: 'a' }]);
    const optionalLeafOnly = buildReport(
      piWire([piBaseline]),
      piWire([piMsg([{ type: 'text', text: 'a', thinking: 'x' }])]),
      piOptions,
    );
    assert(optionalLeafOnly.summary.structural === 0, 'pi 推理块的存在性翻转必须归零');
    const piTypeDegraded = buildReport(
      piWire([piMsg([{ type: 'text', text: 'a', thinking: 'x' }])]),
      piWire([piMsg([{ type: 'text', text: 'a', thinking: { blocks: [] } }])]),
      piOptions,
    );
    assert(piTypeDegraded.summary.structural > 0, 'pi thinking 的 string → object 必须仍判结构变化');
    assert(piTypeDegraded.verdict === 'BLOCKING', `pi thinking 类型退化应 BLOCKING，实际 ${piTypeDegraded.verdict}`);
    const piNeighborField = buildReport(
      piWire([{ channel: 'rpc', direction: 'in', payload: { type: 'message_end', message: { role: 'assistant', content: [], responseModel: 'm' } } }]),
      piWire([{ channel: 'rpc', direction: 'in', payload: { type: 'message_end', message: { role: 'assistant', content: [], responseModel: 'm', thinking: 'x' } } }]),
      piOptions,
    );
    assert(piNeighborField.summary.structural > 0, '跨层同名字段（$.message.thinking）不得被豁免');

    // 5d) omp 同理：只放过推理块元数据族（四种快照形态），wait/task 进度载荷与正文必须继续阻断。
    const ompOptions = diffOptionsFor('omp');
    assert(ompOptions.noisePaths.length === 2, 'omp 必须只提供推理块噪声路径（消息快照 + 流式/镜像两族）');
    const ompMatches = (path) => ompOptions.noisePaths.some((pattern) => pattern.test(path));
    for (const path of [
      '$.message.content[].thinking',
      '$.message.content[].thinkingSignature',
      '$.message.content[].summary',
      '$.message.usage.reasoningTokens',
      '$.messages[].content[].thinking',
      '$.messages[].usage.reasoningTokens',
      '$.assistantMessageEvent.block.thinking',
      '$.assistantMessageEvent.block.summary',
      '$.payload.event.message.content[].thinking',
      '$.payload.event.messages[].content[].thinking',
      '$.payload.event.message.usage.reasoningTokens',
      '$.payload.event.assistantMessageEvent.partial.content[].thinking',
      '$.payload.event.assistantMessageEvent.partial.usage.reasoningTokens',
    ]) {
      assert(ompMatches(path), `omp noisePaths 必须命中推理块元数据 ${path}`);
    }
    for (const path of [
      '$.partialResult.details.op',
      '$.partialResult.details.jobs[]',
      '$.partialResult.details.jobs[].status',
      '$.payload.progress.streaming',
      '$.message.content[].text',
      '$.message.content[].toolCallId',
      '$.message.usage.totalTokens',
      '$.assistantMessageEvent.toolCall.arguments.pty',
      '$.payload.event.message.content[].text',
    ]) {
      assert(!ompMatches(path), `omp noisePaths 不得放过 ${path}（进度载荷/正文/真结构）`);
    }

    // 5e) agy 的工具入参可选键族（模型决定给不给）：只放过 IsDaemon / Overwrite / Model /
    // is_multi_select 在 args/rawInput 同形路径上的增删，同层的其它入参仍必须阻断结构判定。
    const agyOptions = diffOptionsFor('antigravity');
    assert(agyOptions.noisePaths.length === 1, 'antigravity 必须只提供一条工具入参可选键噪声路径');
    const agyMatches = (path) => agyOptions.noisePaths.some((pattern) => pattern.test(path));
    for (const path of [
      '$.params.update.args.IsDaemon',
      '$.params.update.rawInput.IsDaemon',
      '$.params.toolCall.args.IsDaemon',
      '$.params.toolCall.rawInput.IsDaemon',
      '$.params.update.args.Overwrite',
      '$.params.update.rawInput.Overwrite',
      '$.params.update.args.Model',
      '$.params.update.rawInput.Model',
      '$.params.update.args.questions[].is_multi_select',
      '$.params.update.rawInput.questions[].is_multi_select',
    ]) {
      assert(agyMatches(path), `antigravity noisePaths 必须命中模型可选工具入参 ${path}`);
    }
    for (const path of [
      '$.params.update.args.Command',
      '$.params.update.args.Content',
      '$.params.toolCall.args.FilePath',
      '$.params.update.args.questions[]',
      '$.params.update.args.questions[].options[]',
      '$.params.update.args.questions[].is_multi_select_extra',
      '$.params.update.status',
      '$.params.usage.InputTokens',
    ]) {
      assert(!agyMatches(path), `antigravity noisePaths 不得放过 ${path}（真结构 / 邻接字段）`);
    }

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

    // 7) validateAcceptReason：拒绝空洞套话、短字符与未点名实际变更场景/帧的理由。
    for (const badReason of ['ok', '已审阅', 'harmless', 'looks good!', '已核对全部场景']) {
      let failed = false;
      try {
        validateAcceptReason('structural-change', badReason);
      } catch {
        failed = true;
      }
      assert(failed, `空洞理由必须被拒绝：${badReason}`);
    }
    let wrongScenarioRejected = false;
    try {
      validateAcceptReason('structural-change', '已核对 basic-turn 的 in:ws:usage 新增字段', {
        byScenario: [{ scenario: 'edit', frames: ['in:ws:file.patch'], paths: ['$.params.patch'] }],
      });
    } catch {
      wrongScenarioRejected = true;
    }
    assert(wrongScenarioRejected, '未覆盖实际受影响场景 edit 的理由必须被拒绝');
    validateAcceptReason('structural-change', 'edit 场景 in:ws:file.patch 新增 $.params.patch，属上游补丁元数据扩展', {
      byScenario: [{ scenario: 'edit', frames: ['in:ws:file.patch'], paths: ['$.params.patch'] }],
    });

    // 8) diffExpectedJson：VALUE_ONLY vs SEMANTIC_CHANGED vs NO_BASELINE（三种 expected 形态）。
    assert(diffExpectedJson(undefined, {}).verdict === 'NO_BASELINE', '缺失基线 expected 应为 NO_BASELINE');
    const cleanDiff = diffExpectedJson({ eventTypes: ['turn.started'], usage: { inputTokens: 10 } }, { eventTypes: ['turn.started'], usage: { inputTokens: 10 } });
    assert(cleanDiff.verdict === 'CLEAN', '同 expected 应为 CLEAN');
    const valueOnlyDiff = diffExpectedJson(
      {
        eventTypes: ['turn.started', 'text.delta', 'usage'],
        events: [
          { type: 'text.delta', turnId: 't1', delta: '<text:length=4>' },
          { type: 'text.done', turnId: 't1', text: '<text:length=4>' },
          { type: 'usage', inputTokens: 100, outputTokens: 20 },
        ],
        messages: [{ kind: 'assistant', status: 'completed', text: '<text:length=4>', stopReason: 'end_turn' }],
        wire: { in_ws_delta: 3 },
      },
      {
        eventTypes: ['turn.started', 'text.delta', 'usage'],
        events: [
          { type: 'text.delta', turnId: 't1', delta: '<text:length=2>' },
          { type: 'text.delta', turnId: 't1', delta: '<text:length=6>' },
          { type: 'text.done', turnId: 't1', text: '<text:length=8>' },
          { type: 'usage', inputTokens: 120, outputTokens: 35 },
        ],
        messages: [{ kind: 'assistant', status: 'completed', text: '<text:length=8>', stopReason: 'end_turn' }],
        wire: { in_ws_delta: 5 },
      },
    );
    assert(valueOnlyDiff.verdict === 'VALUE_ONLY', `仅值/分片/用量差异应为 VALUE_ONLY，实际 ${valueOnlyDiff.verdict}`);
    const semanticDiff = diffExpectedJson(
      { eventTypes: ['turn.started'], messages: [{ kind: 'assistant', stopReason: 'end_turn' }] },
      { eventTypes: ['turn.started'], messages: [{ kind: 'assistant', stopReason: 'max_tokens' }] },
    );
    assert(semanticDiff.verdict === 'SEMANTIC_CHANGED', 'stopReason 变更应为 SEMANTIC_CHANGED');

    // 9) 平铺目录 <from>/<scenario> 兼容 + --stage-expected-diff 预览（不碰基线）。
    const flatRoot = join(temp, 'flat-doctor-out');
    writeCandidateFixture(flatRoot, '.', 'basic-turn');
    writeFileSync(join(baseline, 'kimi', 'basic-turn', 'expected.json'), `${JSON.stringify({ eventTypes: ['turn.started'], usage: { inputTokens: 10 } })}\n`);
    const flatEval = evaluateCandidate(
      { engine: 'kimi', from: flatRoot, out: join(temp, 'out-flat'), stageExpectedDiff: true, timeoutSec: 5 },
      {
        baselineRoot: baseline,
        testFiles: { kimi: fakeTest },
        vitestEntry: fakeVitest,
        spawnSync: (_cmd, argv, opts) => {
          const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
          writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
          if (opts?.env?.CS_SNAPSHOT_STAGE === '1') {
            writeFileSync(
              join(opts.env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'basic-turn', 'expected.json'),
              `${JSON.stringify({ eventTypes: ['turn.started'], usage: { inputTokens: 42 } })}\n`,
            );
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        log: () => {},
      },
    );
    assert(flatEval.candidateLayout === 'flat', '平铺目录应识别为 flat');
    assert(flatEval.expectedDiff?.overallVerdict === 'VALUE_ONLY', 'stage-expected-diff 应返回 VALUE_ONLY');
    assert(
      readFileSync(join(temp, 'out-flat', 'report.md'), 'utf8').includes('## Staging Expected Diff'),
      'report.md 应渲染 Staging Expected Diff',
    );

    // 10) 高确定性运行期不变量（G1 七码：交互四码 + steer 三码 + 回合顺序）：
    //   · 每条码单独出现都必须 BLOCKED（数组/布尔/runtimeBlocking 三种携带方式）；
    //   · foreground / steer-unsettled（ci-only）与 interaction-resolve-unknown 绝不阻断；
    //   · 普通输出 / 通过用例标题不得误报；
    //   · 走**真实** runReplayScenario（假子进程产出 vitest JSON）证明「从输出提取」，
    //     不是只测纯函数；
    //   · 真实 TurnInvariantMonitor → `[engine-invariant]` 输出 → 提取 → BLOCKED 的
    //     端到端自检在 `test/conformance/invariantMonitor.test.ts`（本 mjs 无法 import
    //     TS 生产模块，故不在本进程内手写 stdout 冒充真实 monitor）。
    const passStructure = {
      verdict: 'PASS',
      skipped: false,
      summary: { structural: 0 },
      affectedFrames: [],
      affectedPaths: [],
    };
    const cleanRow = (extra = {}) => ({
      drive: 'ok',
      structural: passStructure,
      runtimeInvariantViolations: [],
      runtimeBlocking: false,
      ...extra,
    });
    assert(cleanRow() && aggregateVerdict([cleanRow()]) === 'PASS', '无运行期码应 PASS');
    assert(
      HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES.length === 7 &&
        HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES.every((code) => BLOCKING_INVARIANT_SET.has(code)),
      '高确定性阻断集合必须恰好是 G1 七条 runtime 码',
    );
    assert(
      NON_BLOCKING_INVARIANT_CODES.includes('permission.foreground-unsettled-at-turn-end') &&
        NON_BLOCKING_INVARIANT_CODES.includes('steer.unsettled-at-turn-end') &&
        NON_BLOCKING_INVARIANT_CODES.includes('interaction-resolve-unknown'),
      '非阻断集合必须显式登记 foreground / steer-unsettled（ci-only）与 interaction-resolve-unknown',
    );
    for (const code of HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES) {
      assert(
        extractRuntimeInvariantCodes(`[engine-invariant] ${code} {"sessionId":"s1"}`).includes(code),
        `[engine-invariant] 前缀必须命中 ${code}`,
      );
      assert(
        extractRuntimeInvariantCodes(JSON.stringify({ runtimeInvariantViolations: [code] })).includes(
          code,
        ),
        `runtimeInvariantViolations JSON 字段必须命中 ${code}`,
      );
      // 前后缀反例：只有完整 token 才算，不能被近似字符串误伤。
      for (const decoy of [`xx${code}`, `${code}xx`, `${code}-extra`, `v2.${code}`]) {
        assert(
          extractRuntimeInvariantCodes(`[engine-invariant] ${decoy}`).length === 0,
          `近似 token ${decoy} 不得命中 ${code}`,
        );
      }
      assert(
        extractRuntimeInvariantCodes(`noise ${code} noise`).length === 0,
        `无结构化边界的裸正文不得命中 ${code}`,
      );
      assert(
        aggregateVerdict([cleanRow({ runtimeInvariantViolations: [code], runtimeBlocking: true })]) ===
          'BLOCKED',
        `${code}（runtimeBlocking=true）必须阻断`,
      );
      assert(
        aggregateVerdict([cleanRow({ runtimeInvariantViolations: [code] })]) === 'BLOCKED',
        `${code} 即使布尔未置也必须阻断`,
      );
    }
    for (const code of NON_BLOCKING_INVARIANT_CODES) {
      assert(
        extractRuntimeInvariantCodes(`[engine-invariant] ${code}`).length === 0,
        `非阻断码 ${code} 不得进入阻断提取（前缀通道）`,
      );
      assert(
        extractRuntimeInvariantCodes(JSON.stringify({ runtimeInvariantViolations: [code] })).length ===
          0,
        `非阻断码 ${code} 不得进入阻断提取（JSON 通道）`,
      );
      assert(
        aggregateVerdict([cleanRow({ runtimeInvariantViolations: [code] })]) === 'PASS',
        `非阻断码 ${code} 不得把总判定拉成 BLOCKED`,
      );
    }
    assert(
      extractRuntimeInvariantCodes(
        'PASS basic-turn interaction resolution ok; permission request resolved normally',
      ).length === 0,
      '普通输出不得误报',
    );
    assert(
      extractRuntimeInvariantCodes('PASS kimi > permission.blocking-mismatch 回归用例').length === 0,
      '通过用例标题/fullName 里的码名不是违例证据',
    );

    const invariantWorkRoot = join(temp, 'invariant-work');
    mkdirSync(invariantWorkRoot, { recursive: true });
    const invariantVitest = join(temp, 'fake-vitest-invariant.mjs');
    writeFileSync(invariantVitest, '// fake vitest\n');
    const stagedInvariant = join(temp, 'staged-invariant');
    const fakeReplaySpawn =
      ({ stdout = '', status = 0, report } = {}) =>
      (_cmd, argv) => {
        const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
        writeFileSync(
          outArg,
          JSON.stringify(report ?? { numPassedTests: 1, numFailedTests: 0 }),
        );
        return { status, stdout, stderr: '' };
      };
    const runInvariantReplay = (spawn) =>
      runReplayScenario({
        scenario: 'basic-turn',
        testFile: invariantVitest,
        vitestEntry: invariantVitest,
        stagedRoot: stagedInvariant,
        workRoot: invariantWorkRoot,
        timeoutSec: 1,
        spawn,
        mode: 'eval',
      });
    for (const code of HIGH_CERTAINTY_RUNTIME_INVARIANT_CODES) {
      const run = runInvariantReplay(fakeReplaySpawn({ stdout: `[engine-invariant] ${code}` }));
      assert(run.status === 'ok', `${code} 的输出提取不应改变驱动状态`);
      assert(run.runtimeBlocking === true, `${code} 必须随 row 标记 runtimeBlocking`);
      assert(run.runtimeInvariantViolations.includes(code), `${code} 必须随 row 返回`);
      assert(
        aggregateVerdict([cleanRow({ ...run, drive: run.status })]) === 'BLOCKED',
        `${code} 通过真实 runReplayScenario 提取后必须阻断`,
      );
    }
    const foregroundRun = runInvariantReplay(
      fakeReplaySpawn({
        stdout:
          '[engine-invariant] permission.foreground-unsettled-at-turn-end / steer.unsettled-at-turn-end / interaction-resolve-unknown',
      }),
    );
    assert(foregroundRun.status === 'ok', 'foreground / steer-unsettled / resolve-unknown 不应改变驱动状态');
    assert(foregroundRun.runtimeBlocking === false, 'foreground / steer-unsettled / resolve-unknown 不得阻断');
    assert(
      foregroundRun.runtimeInvariantViolations.length === 0,
      'foreground / steer-unsettled / resolve-unknown 不得进入 runtimeInvariantViolations',
    );
    assert(
      aggregateVerdict([cleanRow({ ...foregroundRun, drive: foregroundRun.status })]) === 'PASS',
      'foreground / steer-unsettled / resolve-unknown 的 row 必须 PASS',
    );
    const ordinaryRun = runInvariantReplay(
      fakeReplaySpawn({ stdout: 'PASS: adapter replay completed; no invariant output' }),
    );
    assert(ordinaryRun.runtimeBlocking === false, '普通输出不得误报 runtimeBlocking');
    // 通过用例的 fullName/title 里出现码名（回归用例命名）不是违例证据。
    const titleOnlyRun = runInvariantReplay(
      fakeReplaySpawn({
        report: {
          numPassedTests: 1,
          numFailedTests: 0,
          testResults: [
            {
              assertionResults: [
                {
                  status: 'passed',
                  fullName: 'kimi 回放 > permission.blocking-mismatch 回归用例',
                  title: 'permission.blocking-mismatch 回归用例',
                },
              ],
            },
          ],
        },
      }),
    );
    assert(
      titleOnlyRun.runtimeBlocking === false &&
        titleOnlyRun.runtimeInvariantViolations.length === 0,
      '通过用例标题里的码名不得被当成运行期违例',
    );
    const failedReport = {
      numPassedTests: 0,
      numFailedTests: 1,
      testResults: [
        {
          assertionResults: [
            {
              status: 'failed',
              fullName: 'kimi 录制回放：approval > 真实 adapter 回放',
              title: '真实 adapter 回放',
              failureMessages: [
                'AssertionError: {"runtimeInvariantViolations":["permission.blocking-mismatch"]}',
              ],
            },
          ],
        },
      ],
    };
    const failedRun = runInvariantReplay(
      fakeReplaySpawn({ status: 1, report: failedReport }),
    );
    assert(failedRun.status === 'failed', '失败回放必须保持 failed');
    assert(
      failedRun.runtimeInvariantViolations.includes('permission.blocking-mismatch'),
      '必须从 vitest 失败正文里提取运行期码',
    );
    assert(failedRun.runtimeBlocking === true, '失败正文里的运行期码必须标 runtimeBlocking');

    // 11) --accept-new-baseline：放行已审阅的新增无基线场景为 REVIEW，未接受/空洞/错场景/BLOCKING 混淆均保持 fail-closed。
    assert(
      aggregateVerdict([{ drive: 'ok', structural: { skipped: true, reason: 'missing baseline' } }]) === 'BLOCKED',
      '未接受的基线缺失场景必须维持 BLOCKED',
    );
    assert(
      aggregateVerdict([
        {
          drive: 'ok',
          structural: {
            skipped: true,
            reason: 'missing baseline',
            accepted: { kind: 'new-baseline', reason: 'shell-error 新增场景 wire 核验通过' },
          },
        },
      ]) === 'REVIEW',
      '已带 new-baseline 接受的 skipped 场景应降级为 REVIEW（不得直接 PASS）',
    );
    assert(
      aggregateVerdict([
        {
          drive: 'ok',
          structural: {
            skipped: false,
            verdict: 'BLOCKING',
            accepted: { kind: 'new-baseline', reason: 'wrong kind for blocking' },
          },
        },
      ]) === 'BLOCKED',
      'new-baseline 不得放行结构 BLOCKING',
    );
    for (const badNewBase of [[], ['--json'], ['已审阅'], ['已核对全部场景确认没问题']]) {
      let failed = false;
      try {
        parseArgs(['--engine', 'kimi', '--from', good, '--accept-new-baseline', ...badNewBase]);
      } catch {
        failed = true;
      }
      assert(failed, `非法 --accept-new-baseline 参数必须被拒绝：${JSON.stringify(badNewBase)}`);
    }
    const wrongMissingRows = [
      { scenario: 'shell-error', drive: 'ok', structural: { skipped: true, reason: 'no baseline' } },
      { scenario: 'abort', drive: 'failed', structural: { skipped: true, reason: 'no baseline' } },
    ];
    let wrongNewBaseRejected = false;
    try {
      acceptMissingBaselines(wrongMissingRows, '已核对 basic-turn 新增场景 wire 正常');
    } catch {
      wrongNewBaseRejected = true;
    }
    assert(wrongNewBaseRejected, '未点名新增无基线场景 shell-error 的理由必须被拒绝');
    const acceptedMissingList = acceptMissingBaselines(
      wrongMissingRows,
      '已核对 shell-error 新增场景的 wire 与 expected 输出符合失败退出映射',
    );
    assert(
      acceptedMissingList.length === 1 &&
        acceptedMissingList[0] === 'shell-error' &&
        wrongMissingRows[0].structural.accepted?.kind === 'new-baseline' &&
        wrongMissingRows[1].structural.accepted === undefined,
      'acceptMissingBaselines 只应接受 drive=ok 的 skipped 场景',
    );
    const acceptedMissingReport = evaluateCandidate(
      {
        engine: 'kimi',
        from: good,
        out: join(temp, 'out-nobase-accepted'),
        dryRun: true,
        timeoutSec: 1,
        acceptNewBaseline: '已核对 basic-turn 与 edit 两个新增无基线场景的 wire 帧与预期事件输出',
      },
      { baselineRoot: join(temp, 'empty-baseline'), log: () => {} },
    );
    assert(
      acceptedMissingReport.verdict === 'REVIEW' &&
        acceptedMissingReport.overall.newBaselineAccepted === true &&
        acceptedMissingReport.overall.acceptedNewBaselineScenarios.length === 2 &&
        acceptedMissingReport.overall.missingBaseline === true &&
        acceptedMissingReport.acceptNewBaseline?.scenarios.length === 2,
      '接受新增无基线场景后 evaluateCandidate 必须降级为 REVIEW 且记录 acceptNewBaseline',
    );
    const acceptedMissingMd = readFileSync(join(temp, 'out-nobase-accepted', 'report.md'), 'utf8');
    assert(
      acceptedMissingMd.includes('--accept-new-baseline') &&
        acceptedMissingMd.includes('skipped（已人工审阅接受）') &&
        !acceptedMissingMd.includes('总判定阻断为 BLOCKED'),
      'accepted-new-baseline 的 report.md 应渲染降级 REVIEW 提示而非误标 BLOCKED',
    );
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
    '  --from                 候选根，支持 <root>/<engine>/<scenario>/... 或平铺 <root>/<scenario>/...\n' +
    '  --out                  报告目录（缺省 .dev/engine-candidate-eval/<engine>-<时间戳>/）\n' +
    '  --json                 打印与 report.md 同结构的 JSON\n' +
    '  --timeout              单个场景 replay 子进程超时（秒，默认 600）\n' +
    '  --stage-expected-diff  在临时 staging 目录试算 expected.json 并对比基线（CLEAN/VALUE_ONLY/SEMANTIC_CHANGED）\n' +
    '  --dry-run              仅验证装配、跳过 vitest（自检用；报告会标 dry-run）\n' +
    '  --accept-structural-change <理由>\n' +
    '                         结构增删经人工逐条审阅后接受（必须点名受影响场景/帧或字段，禁止套话；\n' +
    '                         只降级为 REVIEW，INCONCLUSIVE / 基线缺失 / 解析失败严格不可接受）\n' +
    '  --accept-new-baseline <理由>\n' +
    '                         首次录得且尚无 live 基线的场景，经人工核验其 wire/expected 后接受\n' +
    '                         （必须点名场景及验证依据；只降级为 REVIEW，不可放行已有基线 BLOCKING 或解析失败）\n' +
    '  --selftest             反例自检（合成夹具，不依赖真实引擎）'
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
