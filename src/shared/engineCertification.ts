/**
 * 引擎版本认证清单 —— 「一键升级只升到验证过的版本」的唯一真源。
 *
 * 认证 = 该版本有真实 wire 录制 + 回放通过 + `engineVersionSource:'probe'` 的
 * 可核对台账条目（`scripts/engine-certification-ledger.json`）。**没有 probe 证据的
 * 版本不写进来**；清单里保留引擎键但为空数组，表示「已建立认证体系、当前没有任何
 * 版本通过认证」—— 认证闸仍然生效，一键升级默认拒绝，直到 promote 产出 probe 证据。
 *
 * 升级流程：新版本出现 → `npm run engine:doctor -- --engine <id>` 录制 + 差异报告
 * → 人工审阅差异 → `node scripts/engine-evidence.mjs` promote → 把版本加入本清单。
 */
import type { EngineId } from './types';

/**
 * 已认证版本（精确版本号；不含范围号，避免「范围看起来覆盖」的假认证）。
 *
 * 认证 ≠ 只写一个版本号：每个进入本清单的 `(engine, version)` 必须在
 * `scripts/engine-certification-ledger.json` 有可核对的 live 条目 ——
 *   · `scenarios[]` 的每个场景仍有 `snapshot.json.source === 'recorded'` 的现场证据，
 *     且 `engineVersion` 与条目一致；
 *   · `evidenceSha256` 与现场 `wire.jsonl` / `expected.json` / `snapshot.json`
 *     三件套重算一致（只改版本声明或回放真值锚都必须被发现）；
 *   · `engineVersionSource === 'probe'`（`flag` / `legacy-unknown` / `unknown` 不可支撑认证）；
 *   · `evidenceStatus === 'live'`（`superseded` / `evicted` 不再支撑认证）。
 *
 * 当前内容来自 recorder 写入 `engineVersionSource` 之后的**真实重录**：dsh 0.2.2-rc.1 /
 * kimi 2.5.2 / omp 18.18.6 / claude 2.1.322 各有六场景 `probe` 证据与台账条目。dsh 的
 * 0.1.7-rc.2 三份早期夹具仍留在 `test/snapshots/dsh`（legacy-unknown），可回放但**不**
 * 支撑认证 —— 这正是「证据来源」与「认证清单」分开的原因。
 *
 * codex 0.167.0 同样有六场景真机录制与 probe 台账（含 subagent：codex 用
 * `subAgentActivity` 开卡、任务书来自 `thread/list`，录制器按 `toolName:'subagent'`
 * 认卡）。
 *
 * 本清单只回答「哪些版本允许一键升级」，它自身不是证据；证据校验见
 * `test/engineCertification.snapshots.test.ts`。
 */
export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<EngineId, readonly string[]>> = {
  dsh: [],
  kimi: [],
  omp: [],
  claude: ['2.1.331'],
  codex: [],
  antigravity: [],
  // pi：T2 引擎 —— 1.6.0 在「1.5.2 → 1.6.0」跃迁里录得 11 个真机场景（probe 证据）并晋级
  // 观察期；正式台账只声明 6 个基础场景（basic-turn / cancel / edit / resume / shell / steer），
  // capability-probe / compact / question / question-free-text / skill-prompt 是辅助探针与
  // 能力面证据，留在 live 但不进正式集。1.5.2 已归档 superseded；
  // 回放走 `test/piSnapshot.replay.test.ts`。
  pi: ['1.10.0'],
  // opencode：2.3.2 经 onSseTap 接缝真机录制 18 个场景（probe 证据，含 todowrite / compact / resume）
  // 后先入观察期（2.3.1「shell 超时转后台 + 后台压缩默认开」+ 2.3.2 补丁，event/session 契约零变化）。
  // 2.3.0 与 2.2.7 已归档（`test/snapshots/_archive/opencode/**`）。
  opencode: [],
};

/** 观察期版本清单（晋级先入观察期，自动开启 FlightRecorder 取证，零事故后再转正）。 */
export const ENGINE_PROBATION_VERSIONS: Partial<Record<EngineId, readonly string[]>> = {
  antigravity: ['1.5.30'],
  opencode: ['2.4.4'],
  omp: ['19.6.0'],
  kimi: ['2.10.0'],
  dsh: ['0.3.0-rc.1'],
  codex: ['0.177.4'],
};

let probationEnabledOverride: boolean | undefined;

export function setProbationEnabledForTest(enabled: boolean | undefined): void {
  probationEnabledOverride = enabled;
}

export function isProbationEnabled(): boolean {
  if (probationEnabledOverride !== undefined) return probationEnabledOverride;
  if (typeof process !== 'undefined' && process.env?.CS_PROBATION === '0') return false;
  return true;
}

export function probationVersions(engine: EngineId): readonly string[] {
  if (!isProbationEnabled()) return [];
  return ENGINE_PROBATION_VERSIONS[engine] ?? [];
}

export function hasEngineProbation(engine: EngineId): boolean {
  return probationVersions(engine).length > 0;
}

export function isVersionInProbation(engine: EngineId, version: string | undefined): boolean {
  const list = ENGINE_PROBATION_VERSIONS[engine];
  if (!isProbationEnabled() || !list || list.length === 0) return false;
  if (!version) return true;
  return list.includes(version.trim());
}

/** 认证三态（含 probation；关闭 probation 时观察期版本视同 certified）。 */
export type CertificationTierState = 'certified' | 'probation' | 'uncertified' | 'no-system';

export function certificationStatusFor(
  engine: EngineId,
  version: string | undefined,
  opts?: { probationEnabled?: boolean },
): CertificationTierState {
  const certified = ENGINE_CERTIFIED_VERSIONS[engine];
  const probation = ENGINE_PROBATION_VERSIONS[engine] ?? [];
  if (certified === undefined && probation.length === 0) return 'no-system';
  if (!version) return 'uncertified';
  const trimmed = version.trim();
  if (certified?.includes(trimmed)) return 'certified';
  if (probation.includes(trimmed)) {
    const enabled = opts?.probationEnabled ?? isProbationEnabled();
    return enabled ? 'probation' : 'certified';
  }
  return 'uncertified';
}
/**
 * 该引擎的认证清单；**未建立认证体系**返回 undefined，已建立但暂无认证版本返回 []。
 * 认证闸必须用本函数而不是 `certifiedVersions().length > 0`：后者把「有体系、零证据」
 * 与「没有体系」混为一谈，会让空清单引擎被无条件放行。
 */
export function certifiedVersionList(engine: EngineId): readonly string[] | undefined {
  return ENGINE_CERTIFIED_VERSIONS[engine];
}

/** 该引擎的已认证版本列表；未建立认证体系的引擎返回空数组。 */
export function certifiedVersions(engine: EngineId): readonly string[] {
  return ENGINE_CERTIFIED_VERSIONS[engine] ?? [];
}

/**
 * 目标版本是否已认证。
 *
 * 本函数只读静态清单，不读台账/证据；「清单里有」不等于「证据仍可核对」——
 * 后者由 `test/engineCertification.snapshots.test.ts` 对
 * `scripts/engine-certification-ledger.json` 做门禁。这里保留三态语义不变：
 *   true  = 在清单内；
 *   false = 该引擎有认证清单，但目标版本不在其中、或目标版本未知（升级应默认拒绝）；
 *   undefined = 该引擎尚未建立认证清单（不做额外闸门）。
 *
 * 有清单但 `version === undefined` 必须返回 false，而不是 undefined：原生/PATH 形态
 * 的更新器可能报不出目标版本（kimi delegated、omp check 失败），此时若返回 undefined，
 * 认证闸会把「不知道要升到哪」当成「还没建立认证体系」放行 —— 恰好绕过唯一的证据闸。
 * 这是有意硬阻断：查不到目标版本就不升级，等更新器能给出目标或用户显式点「仍要升级」。
 */
export function isVersionCertified(engine: EngineId, version: string | undefined): boolean | undefined {
  const list = ENGINE_CERTIFIED_VERSIONS[engine];
  const prob = ENGINE_PROBATION_VERSIONS[engine];
  if (list === undefined && prob === undefined) return undefined;
  if (version === undefined) return false;
  const trimmed = version.trim();
  if (list?.includes(trimmed)) return true;
  if (!isProbationEnabled() && prob?.includes(trimmed)) return true;
  return false;
}

/** 「当前安装版本」的认证四态（只服务展示，不作升级闸）。 */
export type EngineCertifiedState = 'certified' | 'uncertified' | 'no-system' | 'unknown';

interface ParsedVersion {
  /** 规范化后的 x.y.z 主版本。 */
  core: string;
  /** 预发布尾巴（`-rc.1` 的 `rc.1`）；稳定版为 undefined。 */
  prerelease: string | undefined;
}

/** 解析 semver 主版本与预发布尾巴；无法解析（如 `18.2`）返回 undefined。
 *  必须整串锚定：否则 `2.5.2.1` 会被截成 `2.5.2`，与清单条目假匹配。 */
function parseVersion(raw: string): ParsedVersion | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    raw.trim().replace(/^v/i, ''),
  );
  if (!m) return undefined;
  return { core: `${m[1]}.${m[2]}.${m[3]}`, prerelease: m[4] };
}

/**
 * 「当前安装版本」是否在认证清单内 —— 设置页常驻徽标的唯一判据（四态纯函数）。
 *
 * 与 `isVersionCertified` 的分工（两者**刻意不同**，不要合并）：
 *   · `isVersionCertified` 是升级闸：回答「允许升到哪个目标版本」，目标版本未知
 *     按「无法证明」拒绝（见其头注释，有意硬阻断）；
 *   · `certifiedState` 是展示：回答「本机现在装着的版本是否在认证清单内」，
 *     读不到版本时是 `unknown`（**不**等于未认证）—— 把探测失败污名化成版本问题
 *     会让用户去「修复」一个并不存在的版本缺陷。
 *
 * 四态：
 *   certified   = 命中清单（按下面的同源规范化比较）
 *   uncertified = 有认证体系、但当前版本不在清单内
 *   no-system   = 该引擎尚未建立认证体系（清单 undefined）→ 不展示；否则 6 家
 *                 无清单引擎会永久挂一个不可能消失的徽标
 *   unknown     = 当前版本未探到 / 空串 → 不展示
 *
 * **版本串同源规范化**（为什么不能只做 `list.includes`）：
 *   `info.current` 有三个来源，其中 `engineConfigs` 的 `--version` 兜底正则只取
 *   `(\d+\.\d+\.\d+)`，会把预发布尾巴截掉（`0.2.2-rc.1` → `0.2.2`）；而认证清单
 *   由 recorder 的 per-engine 解析写入，保留完整 semver（dsh 的 `0.2.2-rc.1`，
 *   见清单头注释）。只做精确比较会让一份**已认证**的 dsh rc 版永久判成
 *   uncertified。因此比较规则是：
 *     ① trim 后精确相等 → certified（最可信）；
 *     ② x.y.z 主版本相同、且**已安装串没有预发布尾巴** → certified（截断歧义：
 *        无法证明它不同于清单里的同核条目，就不诬告；这条正是 dsh rc 的兜底，
 *        也兼容 `checkCurrent` 剥掉 `v` 前缀的形态）；
 *     ③ 已安装串带预发布尾巴且不精确相等（如 `0.2.2-rc.2` vs `0.2.2-rc.1`）
 *        → uncertified（不同预发布是不同构建，不能被主版本号吞掉）；
 *     ④ 主版本不同、或版本串无法解析成 x.y.z → uncertified。
 *   规则②只对「清单里存在同核条目」生效；清单为空数组（有体系、零证据）时任何
 *   版本都是 uncertified —— 与升级闸「空清单仍生效」的语义一致。
 */
export function certifiedState(
  engine: EngineId,
  current: string | null | undefined,
): EngineCertifiedState {
  const list = ENGINE_CERTIFIED_VERSIONS[engine];
  if (list === undefined) return 'no-system';
  const installed = current?.trim();
  if (!installed) return 'unknown';
  if (list.includes(installed)) return 'certified';
  const parsed = parseVersion(installed);
  if (parsed === undefined) return 'uncertified';
  const exactNormalized = list
    .map(parseVersion)
    .some((p): p is ParsedVersion => p !== undefined && p.core === parsed.core && p.prerelease === parsed.prerelease);
  return exactNormalized ? 'certified' : 'uncertified';
}

/**
 * 已测版本区间（G5 `testedRange`）—— 由**证据集合派生**，不是手写范围。
 *
 * 为什么不用 `>=x <=y` 的区间写法：架构文档 G5 要求「区间内每个版本都必须有语料」，
 * 而一个区间只要中间有没录过的版本，那句承诺就是假的（用户装到中间版本时，我们既
 * 不能声称测过、也不该把它当作「区间内已测」）。当前每个引擎只有少数版本有真机
 * 语料，因此本函数返回**有证据的版本集合** + 端点，并保证：
 *   · `versions` 是 certified + probation 的并集（去重、按核心版本排序）——
 *     观察期版本同样有完整 probe 证据，属于「已测」；
 *   · `min` / `max` 就是集合的两个端点；
 *   · 只有 certified 与 probation **都** undefined 才是无认证体系，返回 `undefined`；
 *     两者都存在但合并后为空，仍返回 `undefined`（有体系、零证据）。
 *
 * 本函数只服务「已测区间」展示/计划，不改变 `isVersionCertified` 的升级闸语义：
 * 默认 probationEnabled 下 probation 版本仍不是 certified，一键升级不得借此放行。
 *
 * 消费方（设置页 / 升级计划）据此回答「本机版本是否已测」，而不是靠字符串区间猜。
 */
export interface EngineTestedRange {
  readonly min: string;
  readonly max: string;
  readonly versions: readonly string[];
}

export function testedRange(engine: EngineId): EngineTestedRange | undefined {
  const certified = ENGINE_CERTIFIED_VERSIONS[engine];
  const probation = ENGINE_PROBATION_VERSIONS[engine];
  if (certified === undefined && probation === undefined) return undefined;
  const versions = [...new Set([...(certified ?? []), ...(probation ?? [])])].sort(compareSemverStrings);
  if (versions.length === 0) return undefined;
  return { min: versions[0]!, max: versions[versions.length - 1]!, versions };
}

interface ParsedSemverParts {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

function parseSemverParts(raw: string): ParsedSemverParts | undefined {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    raw.trim().replace(/^v/i, ''),
  );
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
    prerelease: m[4],
  };
}

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  // 稳定版 > 预发布版（SemVer 2.0.0 §11.3）
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const pa = a.split('.');
  const pb = b.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i];
    const sb = pb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : undefined;
    const nb = /^\d+$/.test(sb) ? Number(sb) : undefined;
    if (na !== undefined && nb !== undefined) {
      if (na !== nb) return na - nb;
    } else if (na !== undefined) {
      return -1;
    } else if (nb !== undefined) {
      return 1;
    } else if (sa !== sb) {
      // SemVer 2.0.0 §11.4.2：ASCII 字典序，不受本机 locale 影响
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/** 比较两个 semver 字符串（含预发布尾巴）；任一方无法解析时回退 ASCII 序。 */
function compareSemverStrings(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** 该引擎的最近实测基线版本（certified ∪ probation 中的最高版本；仅用于展示参考与护航判据）。 */
export function latestTestedVersion(engine: EngineId): string | undefined {
  return testedRange(engine)?.max;
}

/** 目标版本是否命中实测基线集合（certified ∪ probation；容忍前导 v 与首尾空白）。 */
export function isVersionTested(engine: EngineId, version: string | undefined): boolean {
  if (!version) return false;
  const range = testedRange(engine);
  if (!range) return false;
  const trimmed = version.trim();
  if (range.versions.includes(trimmed)) return true;
  const parsed = parseSemverParts(trimmed);
  if (!parsed) return false;
  return range.versions
    .map(parseSemverParts)
    .some(
      (p): p is ParsedSemverParts =>
        p !== undefined &&
        p.major === parsed.major &&
        p.minor === parsed.minor &&
        p.patch === parsed.patch &&
        p.prerelease === parsed.prerelease,
    );
}

/** 已安装版本是否严格高于最近实测基线（用于运行期自动开启 FlightRecorder 零写盘护航）。 */
export function isVersionAboveTestedBaseline(engine: EngineId, version: string | undefined): boolean {
  if (!version) return false;
  const latest = latestTestedVersion(engine);
  if (!latest) return false;
  if (isVersionTested(engine, version)) return false;
  if (!parseSemverParts(version) || !parseSemverParts(latest)) return false;
  return compareSemverStrings(version, latest) > 0;
}

/** 方案 A 升级弹窗的非阻塞兼容评估档位：只作信息提示，不阻止用户升级。 */
export type EngineUpgradeCompatTier =
  | 'tested'
  | 'below-tested'
  | 'untested-compatible'
  | 'major-jump'
  | 'unknown-target'
  | 'no-baseline';

export interface EngineUpgradeCompatAssessment {
  tier: EngineUpgradeCompatTier;
  latestTested?: string;
}

/** 评估升级目标相对实测基线的风险档位（纯函数，仅服务 UI 弹窗内轻提示）。 */
export function assessUpgradeCompatibility(
  engine: EngineId,
  current: string | undefined,
  target: string | undefined,
): EngineUpgradeCompatAssessment {
  const latestTested = latestTestedVersion(engine);
  if (!latestTested) return { tier: 'no-baseline' };
  const cleanTarget = target?.trim();
  if (!cleanTarget) return { tier: 'unknown-target', latestTested };
  if (isVersionTested(engine, cleanTarget)) return { tier: 'tested', latestTested };

  const targetParts = parseSemverParts(cleanTarget);
  const baselineParts = parseSemverParts(latestTested);
  const currentParts = current ? parseSemverParts(current) : undefined;
  if (!targetParts || !baselineParts) {
    return { tier: 'unknown-target', latestTested };
  }

  // 目标不高于最近实测基线（例如滞后镜像）：不得谎称「高于最近实测版本」。
  if (compareSemverStrings(cleanTarget, latestTested) <= 0) {
    return { tier: 'below-tested', latestTested };
  }

  const isMajorBump = (base: ParsedSemverParts, next: ParsedSemverParts): boolean => {
    if (next.major > base.major) return true;
    // semver 0.y.z 下次版本跃迁常含协议变更
    if (base.major === 0 && next.major === 0 && next.minor > base.minor) return true;
    return false;
  };

  if (
    isMajorBump(baselineParts, targetParts) ||
    (currentParts !== undefined && isMajorBump(currentParts, targetParts))
  ) {
    return { tier: 'major-jump', latestTested };
  }

  return { tier: 'untested-compatible', latestTested };
}
