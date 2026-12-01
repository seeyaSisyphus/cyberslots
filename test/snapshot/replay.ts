/**
 * 会话回放夹具（snapshot replay harness）。
 *
 * 为什么需要它：引擎适配器（`src/main/engine/*`）的核心风险不是「代码写错了」，而是
 * **上游 wire 格式漂移** —— 引擎 CLI 升级后字段改名/嵌套变深/多出一层包装，适配器
 * 静默丢弃或错误映射，UI 上表现为「消息少了半截」「用量对不上」，而且**不会报错**。
 * 逐字段单测挡不住这种漂移：它只验证「我写的映射对已知输入正确」，不验证「真实录制
 * 的会话仍被正确映射」。
 *
 * 做法：把**真实会话的 wire 帧**录成 JSONL 存进 `test/snapshots/<engine>/<scenario>/`，
 * 回放时经**真实**归一化函数跑一遍，把输出与 `expected.json` 逐字段比对。
 * 全程无密钥、无网络、无子进程 —— CI 可跑。
 *
 * 为什么先只做归一化层而不是整条 SessionManager：归一化层是**格式漂移的唯一入口**
 * （wire 帧进来先经过它），也是唯一能在无密钥下完整回放的一层。整条链路需要真引擎
 * 子进程，那属于 e2e，不该进 PR 门禁。
 *
 * 四态控制（`CS_SNAPSHOT`）：
 *   replay（默认）—— 回放并断言；CI 与本地都用这个
 *   record         —— 需要显式密钥/环境才写盘（见 assertRecordAllowed）
 *   refresh        —— 用当前实现重算 expected.json（**只在确认新行为正确后**使用）
 *   eval           —— 候选 wire 评估：只跑驱动/不变量断言，**不写盘、不读期望做逐字节比对**
 *
 * 根解析（候选评估通道，Q1 / S4）：
 *   显式 root 参数 > 环境变量 `CS_SNAPSHOT_ROOT`（**只在 eval 被解释**）> 基线根
 *   `test/snapshots`。非 eval 模式下见到该变量（或旧的复数拼写
 *   `CS_SNAPSHOTS_ROOT`）一律抛错：env 残留不得让一次普通 replay 悄悄改读候选夹具。
 *   候选根是**只读**的：`record` / `refresh` 一律拒绝；写盘只经 `writeExpected`，
 *   且 refresh 只允许写基线根（真晋级走 `scripts/engine-evidence.mjs` 的 promote）。
 *   路径比较走 realpath，防止用指向基线根的 symlink 绕过只读判据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRenderItems } from '../../src/shared/streamItems';
import { buildStream, hasInFlightTurn, isTransparentPlanMsg, type StreamMsg } from '../../src/shared/turnFold';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** `test/` 根（本文件位于 test/snapshot/）。 */
export const TEST_ROOT = path.resolve(HERE, '..');
/** `test/snapshots/` —— **基线**录制夹具的宿主目录（冻结，不随环境变量变化）。 */
export const BASELINE_SNAPSHOTS_ROOT = path.join(TEST_ROOT, 'snapshots');
/** 兼容旧导入：基线根的同义常量（新代码请用 `BASELINE_SNAPSHOTS_ROOT` / `snapshotRoot()`）。 */
export const SNAPSHOTS_ROOT = BASELINE_SNAPSHOTS_ROOT;

/** 候选夹具根（只读）；只在 `CS_SNAPSHOT=eval` 被解释，其他模式见到即抛。 */
export const SNAPSHOT_ROOT_ENV = 'CS_SNAPSHOT_ROOT';
/** 规格里出现过的复数拼写：同样只在 eval 被解释，非 eval 见到也抛（避免两套语义并存）。 */
export const SNAPSHOT_ROOT_ENV_ALIAS = 'CS_SNAPSHOTS_ROOT';
/** staging 期望重算根：仅在 `CS_SNAPSHOT=refresh && CS_SNAPSHOT_ALLOW_WRITE=1 && CS_SNAPSHOT_STAGE=1` 被解释。 */
export const SNAPSHOT_STAGE_ROOT_ENV = 'CS_SNAPSHOT_STAGE_ROOT';
export const SNAPSHOT_STAGE_FLAG_ENV = 'CS_SNAPSHOT_STAGE';

/** 当前回放模式。 */
export type SnapshotMode = 'replay' | 'record' | 'refresh' | 'eval';

/** 读取 `CS_SNAPSHOT`；非法值直接报错而不是静默退回 replay（静默会让 CI 悄悄不校验）。 */
export function snapshotMode(): SnapshotMode {
  const raw = (process.env.CS_SNAPSHOT ?? 'replay').trim().toLowerCase();
  if (raw === 'replay' || raw === 'record' || raw === 'refresh' || raw === 'eval') return raw;
  throw new Error(
    `CS_SNAPSHOT 只能是 replay / record / refresh / eval，收到：${process.env.CS_SNAPSHOT}`,
  );
}

/**
 * 解析当前夹具根：显式参数 > `CS_SNAPSHOT_ROOT` > 基线根。
 *
 * 环境变量必须是**绝对路径**且 resolve 后**不等于基线根**：
 *   · 相对路径会被 CWD 悄悄改变指向（同一环境变量在不同启动目录读不同夹具）；
 *   · 指向基线根则「候选根」与「基线根」重合，写盘守卫会以为在写候选而实际覆盖基线 ——
 *     这种歧义必须响亮拒绝，而不是静默回落到基线。
 */
/**
 * 路径归一：存在的路径走 realpath（解析 symlink），不存在的路径退回 resolve。
 * 大小写不敏感文件系统（win32 / darwin 默认）额外做小写折叠，避免
 * `TEST/SNAPSHOTS` 之类的变体绕过基线只读判据。
 */
function normalizeRoot(value: string): string {
  const resolved = path.resolve(value);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    try {
      real = fs.realpathSync(resolved);
    } catch {
      real = resolved;
    }
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/** 两个根是否指向同一目录（realpath + 平台大小写归一）。 */
function sameRoot(left: string, right: string): boolean {
  return normalizeRoot(left) === normalizeRoot(right);
}

/** 环境变量里声明的候选根（两个拼写都认）；未声明返回 undefined。 */
function envSnapshotRoot(): string | undefined {
  const values = [SNAPSHOT_ROOT_ENV, SNAPSHOT_ROOT_ENV_ALIAS]
    .map((name) => ({ name, value: process.env[name]?.trim() }))
    .filter((entry): entry is { name: string; value: string } => !!entry.value);
  if (values.length === 0) return undefined;
  if (values.length > 1 && path.resolve(values[0]!.value) !== path.resolve(values[1]!.value)) {
    throw new Error(
      `${SNAPSHOT_ROOT_ENV} 与 ${SNAPSHOT_ROOT_ENV_ALIAS} 同时设置且不一致：` +
        `请只保留一个（推荐 ${SNAPSHOT_ROOT_ENV}）。`,
    );
  }
  const { name, value } = values[0]!;
  if (!path.isAbsolute(value)) {
    throw new Error(`${name} 必须是绝对路径，收到：${value}`);
  }
  const resolved = path.resolve(value);
  if (sameRoot(resolved, BASELINE_SNAPSHOTS_ROOT)) {
    throw new Error(
      `${name} 不得指向基线根（${BASELINE_SNAPSHOTS_ROOT}）：` +
        '候选根与基线根必须可区分，否则写盘守卫会形同虚设。',
    );
  }
  return resolved;
}

/** 环境变量里声明的 staging 期望重算根；只在 CS_SNAPSHOT=refresh + ALLOW_WRITE=1 + STAGE=1 时合法。 */
function envStageRoot(mode: SnapshotMode): string | undefined {
  const stageRoot = process.env[SNAPSHOT_STAGE_ROOT_ENV]?.trim();
  const stageFlag = process.env[SNAPSHOT_STAGE_FLAG_ENV]?.trim();
  if (!stageRoot && !stageFlag) return undefined;
  if (!stageRoot || stageFlag !== '1') {
    throw new Error(
      `${SNAPSHOT_STAGE_ROOT_ENV} 必须与 ${SNAPSHOT_STAGE_FLAG_ENV}=1 成对设置（禁止半开 staging 通道）。`,
    );
  }
  if (mode !== 'refresh' || process.env.CS_SNAPSHOT_ALLOW_WRITE !== '1') {
    throw new Error(
      `${SNAPSHOT_STAGE_ROOT_ENV} 只允许在 CS_SNAPSHOT=refresh 且 CS_SNAPSHOT_ALLOW_WRITE=1 且 ` +
        `${SNAPSHOT_STAGE_FLAG_ENV}=1 时使用；当前 CS_SNAPSHOT=${mode}。`,
    );
  }
  if (!path.isAbsolute(stageRoot)) {
    throw new Error(`${SNAPSHOT_STAGE_ROOT_ENV} 必须是绝对路径，收到：${stageRoot}`);
  }
  const resolved = path.resolve(stageRoot);
  if (sameRoot(resolved, BASELINE_SNAPSHOTS_ROOT)) {
    throw new Error(
      `${SNAPSHOT_STAGE_ROOT_ENV} 不得指向基线根（${BASELINE_SNAPSHOTS_ROOT}）：` +
        'staging 重算必须与入库基线隔离。',
    );
  }
  return resolved;
}

export function snapshotRoot(explicitRoot?: string): string {
  if (explicitRoot !== undefined) {
    if (typeof explicitRoot !== 'string' || explicitRoot.trim() === '') {
      throw new Error('显式夹具根必须是非空路径');
    }
    return path.resolve(explicitRoot);
  }
  const mode = snapshotMode();
  const env = envSnapshotRoot();
  const stageEnv = envStageRoot(mode);
  if (env !== undefined && stageEnv !== undefined) {
    throw new Error(
      `${SNAPSHOT_ROOT_ENV}/${SNAPSHOT_ROOT_ENV_ALIAS} 与 ${SNAPSHOT_STAGE_ROOT_ENV} 不得同时设置。`,
    );
  }
  if (stageEnv !== undefined) return stageEnv;
  if (env !== undefined) {
    if (mode !== 'eval') {
      throw new Error(
        `${SNAPSHOT_ROOT_ENV} / ${SNAPSHOT_ROOT_ENV_ALIAS} 只在 CS_SNAPSHOT=eval 时被解释；` +
          `当前 CS_SNAPSHOT=${mode}。普通 replay 必须读入库基线，env 残留会让它悄悄改读候选夹具。`,
      );
    }
    return env;
  }
  return BASELINE_SNAPSHOTS_ROOT;
}

/** 当前根是否是候选根（非基线根）。 */
export function isCandidateRoot(root: string = snapshotRoot()): boolean {
  return !sameRoot(root, BASELINE_SNAPSHOTS_ROOT);
}

/**
 * 录制/刷新必须显式授权。
 *
 * 理由：写盘会**覆盖**已提交的期望输出 —— 一旦被误触发，快照就从「回归防护」变成
 * 「把当前行为记成正确」。故要求显式开关，且报错信息直接给出正确做法。
 *
 * `replay` / `eval` 永不写盘，直接放行（否则 eval 通道是死路）。
 * 候选根（非基线根）默认只读：`record` 一律拒绝，`refresh` 除非显式启用
 * `CS_SNAPSHOT_STAGE=1` 且写入目标恰好等于 `CS_SNAPSHOT_STAGE_ROOT`，一律拒绝。
 */
export function assertRecordAllowed(mode: SnapshotMode, root?: string): void {
  if (mode === 'replay' || mode === 'eval') return;
  if (process.env.CS_SNAPSHOT_ALLOW_WRITE !== '1') {
    throw new Error(
      `CS_SNAPSHOT=${mode} 会写盘覆盖期望输出，需显式授权：` +
        '设置 CS_SNAPSHOT_ALLOW_WRITE=1。' +
        '（录制需要真实引擎与密钥；CI 只跑 replay。）',
    );
  }
  const resolved = path.resolve(root ?? snapshotRoot());
  if (sameRoot(resolved, BASELINE_SNAPSHOTS_ROOT)) return;
  const stageEnv = envStageRoot(mode);
  if (mode === 'refresh' && stageEnv !== undefined && sameRoot(resolved, stageEnv)) {
    return;
  }
  throw new Error(
    `候选夹具根只读（${resolved}）：CS_SNAPSHOT=${mode} 会写盘，已拒绝。` +
      '候选证据只能经 staging（CS_SNAPSHOT_STAGE=1 + CS_SNAPSHOT_STAGE_ROOT）重算 expected 并通过 promote 晋级。',
  );
}

/** 一个场景的目录。 */
export interface ScenarioRef {
  engine: string;
  scenario: string;
}

export function scenarioDir(ref: ScenarioRef, root?: string): string {
  return path.join(snapshotRoot(root), ref.engine, ref.scenario);
}

/** 夹具文件在报错里的可读标签：基线显示相对 `test/`，候选根显示相对该根。 */
function fixtureLabel(file: string, root: string): string {
  return path.relative(sameRoot(root, BASELINE_SNAPSHOTS_ROOT) ? TEST_ROOT : root, file);
}

/**
 * 归一化器声明：把「引擎原始帧」映射成「可比对的结构化输出」。
 *
 * 每个场景自己声明用哪个归一化器 + 哪些帧，夹具本身不含逻辑（只存数据），
 * 于是「格式漂移」表现为数据不变而输出变化 —— 正是我们要的告警。
 */
/**
 * 夹具来源：
 *   recorded         = 经 `engine-wire-recorder` 真机录制（有通道完整性校验），**唯一**可作认证证据；
 *   derived          = 由录制改写（脱敏/裁帧/换 id），可回放但不是原始录制；
 *   synthetic        = 按文档/协议形状手工合成；
 *   legacy-unverified = 早期手写或仓外来源、无法复核的旧夹具（可回放，但禁止认证）。
 */
export type ScenarioSource =
  | 'recorded'
  | 'derived'
  | 'synthetic'
  | 'legacy-unverified'
  | 'runtime-capture'
  | 'incident';
/**
 * 回放驱动形态分类：
 *   · `adapter`                —— 经真实 `*Adapter` 公开方法 + `EngineTestDriver` 驱动回放；
 *   · `normalize-only`         —— 纯归一化函数或私有入口直调（不可用作适配器等价断言）；
 *   · `production-composition` —— 经 `SessionManager.buildAdapter` 生产装配驱动。
 */
export type ReplayDriverType = 'adapter' | 'normalize-only' | 'production-composition';

export const REPLAY_DRIVER_TYPES: ReadonlySet<ReplayDriverType> = new Set([
  'adapter',
  'normalize-only',
  'production-composition',
]);

/** 仅由各夹具显式声明驱动形态（`adapter` / `normalize-only` / `production-composition`），不再按 normalizer 隐式猜默认 `'adapter'`。 */

export interface ScenarioMeta {
  /** 人类可读的说明：这个场景在防什么漂移。 */
  description: string;
  /** 引擎 CLI 版本（录制时的）；升级后据此判断是否需要重录。 */
  engineVersion?: string;
  /** wire 协议代际标识（如 `dsh.follow.v1` / `omp.rpc.v2`）。必填：缺了就无法判断漂移来自哪一代协议。 */
  protocolGen: string;
  /**
   * 夹具来源；录制器只写 recorded，手写/改写夹具按事实标注，运行期采集写
   * runtime-capture。必填：缺省会让「来源不明」冒充录制。
   */
  source: ScenarioSource;
  /** 归一化器标识（由各 engine 的 replay 测试解析）。 */
  normalizer: string;
  /** 显式驱动形态；必填：禁止缺省默认推断为 adapter。 */
  driverType: ReplayDriverType;
  /**
   * 两段式场景（resume）的帧边界：`[{phase:1, frames:N}, {phase:2, frames:M}]`。
   * 回放按帧数切片 —— 不靠猜边界，也不允许把两段合成一段跑（合起来会丢失
   * 「新进程 + resumeSessionId」这个真正的被测语义）。
   */
  phases?: Array<{ phase: number; frames: number }>;
}

export function inferDriverType(meta: Pick<ScenarioMeta, 'driverType'> & Partial<Pick<ScenarioMeta, 'normalizer'>>): ReplayDriverType {
  if (meta.driverType === undefined) {
    throw new Error('snapshot.json 缺少显式 driverType 字段（禁止隐式推断为 adapter）');
  }
  if (!REPLAY_DRIVER_TYPES.has(meta.driverType)) {
    throw new Error(
      `snapshot.json 的 driverType 非法：${String(meta.driverType)}（只允许 ${[...REPLAY_DRIVER_TYPES].join(' / ')}）`,
    );
  }
  return meta.driverType;
}

/** `normalize-only` 只测局部解码/旧私有钩子，不得冒充完整适配器等价回放。 */
export function isAdapterEquivalentDriver(driverType: ReplayDriverType): boolean {
  return driverType === 'adapter' || driverType === 'production-composition';
}

export function assertAdapterEquivalent(
  meta: Pick<ScenarioMeta, 'driverType'> & Partial<Pick<ScenarioMeta, 'normalizer'>>,
  label: string,
): void {
  const driverType = inferDriverType(meta);
  if (!isAdapterEquivalentDriver(driverType)) {
    throw new Error(`${label} 的 driverType=${driverType}（normalize-only 已排除出适配器等价断言）`);
  }
}

const SCENARIO_SOURCES: ReadonlySet<string> = new Set([
  'recorded',
  'derived',
  'synthetic',
  'legacy-unverified',
  // 运行期采集（`engineWireRuntime` 开关 + 「导出会话日志」）产出的候选夹具：
  // 形状与录制器一致，能被本文件读取/回放；但**永远不是认证证据**
  // （`CERTIFIABLE_SOURCES` 只含 recorded，`engine-evidence` 也只认 recorded+probe）。
  // 加它是因为 `writeRuntimeWireFixture` 明确承诺「产物可被读取器解析」，
  // 而旧枚举会让 `readMeta()` 直接抛错 —— 承诺与实现不符（2026-11-12 修）。
  'runtime-capture',
  // 事故回放夹具（`test/snapshots/<engine>/_incidents/`）：非认证证据，仅作回归验证。
  'incident',
]);

/** 可作为「引擎版本认证」证据的来源：只有原始真机录制。 */
export const CERTIFIABLE_SOURCES: ReadonlySet<ScenarioSource> = new Set(['recorded']);

/** 该来源是否可用于认证（recorded 之外一律不得计入）。 */
export function isCertifiableSource(source: ScenarioSource): boolean {
  return CERTIFIABLE_SOURCES.has(source);
}

/**
 * 读场景的 `snapshot.json` 元数据。
 *
 * `source` / `protocolGen` **必填**：缺省时旧夹具会静默通过 replay，却让
 * 「来源不明」与「真机录制」看起来一样 —— 认证清单就失去了证据基础。
 * 允许的来源见 `SCENARIO_SOURCES`（含 `runtime-capture`：现场采集可回放、
 * 但 `isCertifiableSource()` 只认 `recorded`）。
 *
 * 用 JSON 而不是 YAML：本仓 devDeps 里没有 yaml 解析器，为元数据引一个依赖不划算，
 * 而 JSON 足以表达这几个字段。
 */
export function readMeta(ref: ScenarioRef, root?: string): ScenarioMeta {
  const resolved = snapshotRoot(root);
  const p = path.join(scenarioDir(ref, resolved), 'snapshot.json');
  if (!fs.existsSync(p)) throw new Error(`缺少场景元数据：${fixtureLabel(p, resolved)}`);
  const label = fixtureLabel(p, resolved);
  return validateScenarioMeta(JSON.parse(fs.readFileSync(p, 'utf8')), label);
}

/**
 * 纯函数：校验 `snapshot.json` 的元数据形状（导出供表驱动单测直接钉）。
 *
 * 抽出来而不是只留在 `readMeta` 里：文件系统路径只能覆盖「现有夹具恰好是什么」，
 * 覆盖不到「缺 source / 空 protocolGen / 非法 source 必须报错」这些负例。
 */
export function validateScenarioMeta(raw: unknown, label: string): ScenarioMeta {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  const meta = raw as Partial<ScenarioMeta>;
  if (!meta.normalizer) throw new Error(`${label} 缺少 normalizer 字段`);
  if (meta.source === undefined) {
    throw new Error(`${label} 缺少 source 字段（recorded / derived / synthetic / legacy-unverified）`);
  }
  if (!SCENARIO_SOURCES.has(meta.source)) {
    // 允许集合从 `SCENARIO_SOURCES` 派生：硬写字符串会在加来源时忘了同步文案，
    // 报错信息就开始骗人（2026-11-12 就是这么发现 runtime-capture 缺登记的）。
    throw new Error(
      `${label} 的 source 非法：${String(meta.source)}（只允许 ${[...SCENARIO_SOURCES].join(' / ')}）`,
    );
  }
  if (typeof meta.protocolGen !== 'string' || meta.protocolGen.trim() === '') {
    throw new Error(`${label} 缺少 protocolGen 字段（wire 协议代际标识）`);
  }
  if (meta.driverType === undefined) {
    throw new Error(
      `${label} 缺少 driverType 字段（必须显式声明 ${[...REPLAY_DRIVER_TYPES].join(' / ')}）`,
    );
  }
  if (!REPLAY_DRIVER_TYPES.has(meta.driverType)) {
    throw new Error(
      `${label} 的 driverType 非法：${String(meta.driverType)}（只允许 ${[...REPLAY_DRIVER_TYPES].join(' / ')}）`,
    );
  }
  if (meta.phases !== undefined) {
    if (!Array.isArray(meta.phases) || meta.phases.length !== 2) {
      throw new Error(`${label} 的 phases 必须是两段数组（phase 1 / phase 2）`);
    }
    for (const [index, phase] of meta.phases.entries()) {
      if (
        phase === null ||
        typeof phase !== 'object' ||
        !Number.isInteger(phase.phase) ||
        !Number.isInteger(phase.frames) ||
        phase.frames <= 0
      ) {
        throw new Error(`${label} 的 phases[${index}] 必须是 {phase:整数, frames:正整数}`);
      }
    }
  }
  return meta as ScenarioMeta;
}

/**
 * 读录制的 wire 帧（JSONL，一行一帧）。
 *
 * 跳过空行与 `//` 注释行，便于在夹具里就地标注「这帧为什么重要」。
 */
export function readWireFrames(ref: ScenarioRef, root?: string): unknown[] {
  const resolved = snapshotRoot(root);
  const p = path.join(scenarioDir(ref, resolved), 'wire.jsonl');
  if (!fs.existsSync(p)) throw new Error(`缺少 wire 录制：${fixtureLabel(p, resolved)}`);
  const frames: unknown[] = [];
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('//')) continue;
    try {
      frames.push(JSON.parse(t));
    } catch {
      throw new Error(`${fixtureLabel(p, resolved)} 有非法 JSON 行：${t.slice(0, 120)}`);
    }
  }
  return frames;
}

/** 读期望输出。 */
export function readExpected(ref: ScenarioRef, root?: string): unknown {
  const resolved = snapshotRoot(root);
  const p = path.join(scenarioDir(ref, resolved), 'expected.json');
  if (!fs.existsSync(p)) throw new Error(`缺少期望输出：${fixtureLabel(p, resolved)}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * 唯一写口（refresh）。任何绕过它直接 `writeFileSync(expected.json)` 的调用点都必须改成这里，
 * 否则候选根守卫会被绕开（旧 kimi/omp 测试就是这么写的，已在本切片收口）。
 */
export function writeExpected(ref: ScenarioRef, value: unknown): void {
  const mode = snapshotMode();
  if (mode !== 'refresh') throw new Error('writeExpected 只允许 CS_SNAPSHOT=refresh');
  const resolved = snapshotRoot();
  assertRecordAllowed(mode, resolved);
  // 对象走稳定序列化；字符串视为**已序列化**的 JSON 文本（omp 的 summary 已是
  // stableStringify 产物）。两者都只在这里落盘，调用方不再自己拼路径。
  const text = typeof value === 'string' ? value : stableStringify(value);
  const target = path.join(scenarioDir(ref, resolved), 'expected.json');
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  fs.renameSync(tmp, target);
}

/**
 * 已知的时间语义字段名：这些键的**数值**值按时间戳令牌化。
 *
 * 只认字段名而不是「所有大整数」：会话 id、token 计数、seq 也可能是大整数，
 * 一刀切会把真正的数值漂移一并抹平 —— 那等于把防护关掉。字段名白名单让
 * 「时间戳被换成普通数字透传」这类漂移仍然可见。
 */
const TIME_FIELD_KEYS = new Set(['ts', 'at', 'time', 'timestamp', 'createdAt', 'updatedAt', 'startedAt', 'endedAt']);

/** 纪元毫秒的合理区间（2001-09-09 ~ 2286）：用于区分时间戳与普通计数。 */
const EPOCH_MS_MIN = 1_000_000_000_000;
const EPOCH_MS_MAX = 9_999_999_999_999;

/**
 * 归一化：对时间戳、会话 id、绝对路径做**类型化令牌替换**。
 *
 * 为什么必须归一化：录制里必然带真实时间戳、会话 id 与绝对路径。不归一化的话，
 * 快照在别人机器上、或在第二天，都会因为「时间戳变了」而假红 —— 假红的快照很快
 * 会被无脑 `--refresh`，防护随之失效。令牌是**类型化**的（`<ts>`、`<sessionId>`、
 * `<absPath>`）而不是简单抹平，这样「时间戳字段被误当成字符串透传」这类漂移仍然可见。
 */
export function normalizeTokens(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      // 绝对路径（Windows 盘符 / UNC / POSIX 常见根）
      .replace(/[A-Za-z]:\\[^\s"']*/g, '<absPath>')
      .replace(/\/(?:home|Users|root|tmp|var|mnt)\/[^\s"']*/g, '<absPath>')
      // ISO 时间戳
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
      // 会话 id（录制里的稳定前缀 + 随机后缀）
      .replace(/\b(?:ses|sess|app-ses|thread|conv)[-_][A-Za-z0-9-]{6,}\b/g, '<sessionId>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  }
  if (Array.isArray(value)) return value.map(normalizeTokens);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // 已知时间字段的数值 → 令牌（引擎事件普遍带 Date.now() 的 ts）。
      if (TIME_FIELD_KEYS.has(k) && typeof v === 'number' && v >= EPOCH_MS_MIN && v <= EPOCH_MS_MAX) {
        out[k] = '<ts>';
        continue;
      }
      out[k] = normalizeTokens(v);
    }
    return out;
  }
  return value;
}

/**
 * 稳定序列化：键排序，保证比对不受对象键顺序影响。
 *
 * 键顺序不是契约 —— 若把键顺序纳入比对，一次无害的重构就会假红。
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2);
}

/** 墙钟派生字段：每次回放都不同（两个 Date.now() 之差），无法作为可比真值。
 *  归零后**键与类型仍在**，所以「字段被删 / 变成字符串」这类漂移照样会红。 */
const VOLATILE_MS_KEYS = new Set(['durationMs']);

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[k];
      out[k] = VOLATILE_MS_KEYS.has(k) && typeof child === 'number' ? 0 : sortKeys(child);
    }
    return out;
  }
  return value;
}

/**
 * 回放一个场景：读帧 → 归一化 → 与期望比对。
 *
 * `normalize` 由调用方注入（各引擎的 replay 测试把自己的归一化函数传进来），
 * 于是夹具层不需要知道任何引擎细节 —— 引擎细节变了只改对应测试。
 *
 * 返回差异描述（空字符串 = 通过），由调用方决定断言方式，便于测试打印可读的 diff。
 */
export function replayScenario(
  ref: ScenarioRef,
  normalize: (frames: unknown[]) => unknown,
): { ok: boolean; actual: unknown; expected: unknown; diff: string } {
  const frames = readWireFrames(ref);
  const actual = normalizeTokens(normalize(frames));
  const mode = snapshotMode();
  if (mode === 'refresh') return { ok: true, actual, expected: actual, diff: '' };
  // eval：候选证据通常没有 expected.json —— 只跑驱动/不变量，不读期望做逐字节比对。
  if (mode === 'eval') return { ok: true, actual, expected: undefined, diff: '' };
  const expected = readExpected(ref);
  const a = stableStringify(actual);
  const e = stableStringify(expected);
  return { ok: a === e, actual, expected, diff: a === e ? '' : firstDifference(e, a) };
}

/** 给出第一处差异的上下文，避免整份 JSON 刷屏。 */
function firstDifference(expected: string, actual: string): string {
  const el = expected.split('\n');
  const al = actual.split('\n');
  const max = Math.max(el.length, al.length);
  for (let i = 0; i < max; i += 1) {
    if (el[i] !== al[i]) {
      const from = Math.max(0, i - 6);
      const ctx = (arr: string[]) => arr.slice(from, i + 7).map((l, k) => `    ${from + k + 1}| ${l}`).join('\n');
      return [
        `第一处差异在第 ${i + 1} 行：`,
        '  —— 期望 ——',
        ctx(el),
        '  —— 实际 ——',
        ctx(al),
      ].join('\n');
    }
  }
  return '内容相同但序列化结果不同（不应发生）。';
}

/**
 * 列出某引擎下的全部场景。
 *
 * 用目录扫描而不是清单常量：新增场景只要建目录就自动纳入，不会因为忘记登记而漏跑
 * （漏跑是无声的，正是最危险的失败模式）。
 */
export function listScenarios(engine: string, root?: string): string[] {
  // root 显式优先；缺省走 snapshotRoot()（eval 读候选根、其他模式强制基线）。
  const dir = path.join(snapshotRoot(root), engine);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && fs.existsSync(path.join(dir, e.name, 'wire.jsonl')))
    .map((e) => e.name)
    .sort();
}

/**
 * 倒扫定位最后一个非透明流尾消息（与 `hasInFlightTurn` 在尚未遇到 `turn_end` 时的
 * 透明项口径一致：跳过 `system` 与透明 `plan`，保留流尾未绑号 `user(turnId <= 0)`）。
 */
function lastNonTransparentMsg(messages: readonly StreamMsg[]): StreamMsg | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'system' || isTransparentPlanMsg(m)) continue;
    return m;
  }
  return undefined;
}

function assertClosedTailNotInFlight(
  messages: StreamMsg[],
  surface: 'messages' | 'remoteMessages',
  label: string,
): void {
  if (lastNonTransparentMsg(messages)?.kind === 'turn_end' && hasInFlightTurn(messages)) {
    throw new Error(`${label}: ${surface} has turn_end as last non-transparent item but hasInFlightTurn returned true`);
  }
}

/** 跨端流渲染项断言（P1.5）：验证 messages / remoteMessages 均能稳定走通 buildStream + buildRenderItems。 */
export function assertBuildStreamProjection(
  messages: readonly StreamMsg[],
  remoteMessages?: readonly StreamMsg[],
  label = 'replay',
): void {
  const mutable = [...messages];
  const stream = buildStream(mutable);
  const rendered = buildRenderItems(mutable);
  for (const item of stream) {
    if (item.type === 'tools') {
      if (!item.id || item.entries.length === 0) {
        throw new Error(`${label}: buildStream produced invalid empty tools group`);
      }
    } else if (!item.msg?.id || !item.msg?.kind) {
      throw new Error(`${label}: buildStream produced invalid msg item`);
    }
  }
  if (mutable.length > 0 && rendered.length === 0 && stream.length > 0) {
    throw new Error(`${label}: buildRenderItems collapsed non-empty stream to 0 items`);
  }
  for (const item of rendered) {
    if (item.type === 'worked' && item.items.length === 0) {
      throw new Error(`${label}: buildRenderItems produced empty worked group`);
    }
  }
  assertClosedTailNotInFlight(mutable, 'messages', label);
  if (remoteMessages !== undefined) {
    const mutableRemote = [...remoteMessages];
    if (mutable.length > 0 && mutableRemote.length === 0) {
      throw new Error(`${label}: remoteMessages must not be empty when messages exist`);
    }
    const remoteStream = buildStream(mutableRemote);
    const remoteRendered = buildRenderItems(mutableRemote);
    if (remoteStream.length !== stream.length) {
      throw new Error(
        `${label}: buildStream length mismatch between desktop (${stream.length}) and remote (${remoteStream.length})`,
      );
    }
    if (remoteRendered.length !== rendered.length) {
      throw new Error(
        `${label}: buildRenderItems length mismatch between desktop (${rendered.length}) and remote (${remoteRendered.length})`,
      );
    }
    assertClosedTailNotInFlight(mutableRemote, 'remoteMessages', label);
  }
}
