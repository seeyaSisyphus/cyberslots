/**
 * 赛马上下文摘录（contextSeed）的共享纯逻辑 —— 桌面端与移动端的唯一真源。
 *
 * 赛马从对话中途发起时，宿主对话里的用户提问会以条目形式进入「摘录」：
 * 用户逐条勾选/编辑后发令，序列化成 `RaceGroup.contextSeed` 文本，注入
 * 选手规划回合与裁判（执行/审计**不**接收，契约见 SEED_RECEIVER_ROLES /
 * SEED_EXCLUDED_ROLES）。
 *
 * 设计要点：
 *  - 双模式（RaceSeedMode）：`user-only`（默认）只收用户原话 —— 助手正文本身
 *    是一份进行中的方案，整段喂给选手会把两份方案锚定到同一方向，吃掉赛马
 *    "独立竞速"的价值；`conversation` 由用户显式选择，按轮次额外携带助手最终
 *    分析、工具文件定位与历史赛马交付方案（每条助手块还可单独关闭）。
 *  - 分类（确认类/操作指令/无信息量/与任务重复）只决定**默认勾选态**，
 *    不删条目：误判成本不对称，宁可漏判留噪音，不可误杀用户真要求。
 *  - 平台无关（无 Electron / DOM / i18n 依赖），双端经 `@shared/raceSeed`
 *    复用同一实现（契约 24：跨端共享纯逻辑单实现 / 契约 202：单真源收口）。
 */

import type { RaceRole } from './race';
import type {
  RaceResultAuditStatus,
  RaceResultDeliveryKind,
  RaceResultHandoffDisplayState,
  RaceResultHandoffState,
  RaceResultPayload,
} from './domain/session';
import { isRaceResultOverridden } from './raceResultReport';
import { isEngineBookkeepingText, isFenceOnlyText } from './mdFence';
import {
  baseCommand,
  commandMayWrite,
  isReadOnlySubagentRole,
  segmentMayWrite,
  shellSegments,
  stripNonShellHeredocBodies,
  tokenizeShell,
} from './shellMutationRisk';

export type SeedLang = 'zh' | 'en';

// ------------------------------------------------------ 分发契约（SSOT）

/**
 * 摘录分发契约：哪些环节收到用户摘录。
 *
 * 判据 —— 看它「缺了会不会静默出错」与「多了会不会越界且无人能拦」：
 *  - 选手：缺 → 方案建立在残缺前提上（下游有裁判兜）；多 → 锚定伤独立性。
 *  - 裁判 / AI 初审：缺 → 融合出违反约束的方案且**自己就是最后一环**；
 *    多 → 锚定无害（它们本就要收敛，读的还是需求真源）。
 *  - 执行(Builder)：缺 → 由裁判在最终方案里承载约束；多 → **越界直接写盘**，
 *    而审计按「是否符合方案」判，越界恰是它最看不见的。
 *  - 审计：判据是「实现 vs 方案」，方案外的东西不在其职责内。
 *
 * 编辑区说明图标的文案由本表渲染；改分发必须同步本表（否则 UI 会撒谎）。
 */
export const SEED_RECEIVER_ROLES = ['racerA', 'racerB', 'racerC', 'judge', 'preJudge'] as const;

/** 明确不接收摘录的角色（UI tip 用，后端接线见 RaceOrchestrator）。 */
export const SEED_EXCLUDED_ROLES = ['builder', 'auditor', 'auditor2', 'auditor3'] as const;

/** 本场实际收件人：选手 C 与 AI 初审按当场开关出现。 */
export function seedReceiverRoles(opts?: { racerC?: boolean; preJudge?: boolean }): RaceRole[] {
  const out: RaceRole[] = ['racerA', 'racerB'];
  if (opts?.racerC) out.push('racerC');
  out.push('judge');
  if (opts?.preJudge) out.push('preJudge');
  return out;
}

// ------------------------------------------------------------ 条目模型

/** 条目分类：决定默认勾选态与行内标签。 */
export type RaceSeedItemKind = 'normal' | 'ack' | 'op' | 'vague' | 'dup';

export interface RaceSeedItem {
  /** 源消息 id（宿主对话的用户消息 id）。 */
  id: string;
  /** 当前文本（用户可编辑；初始为原消息正文）。编辑只改本条，绝不回写宿主对话。 */
  text: string;
  kind: RaceSeedItemKind;
  /** 勾选态（默认由 defaultSeedChecked 决定）。 */
  checked: boolean;
  /** conversation 模式：本轮助手最终分析（工具文件锚点 + 正文）。无助手产出时省略。 */
  assistantText?: string;
  /** 本轮去重文件数（UI 胶囊显示）。 */
  fileCount?: number;
  /** 本轮是否包含真实写盘/修改工具（仅在为 true 时写入，绝不与全工具 fileCount 混用）。 */
  hasWriteTools?: boolean;
  /** 本轮写盘涉及的去重文件数（仅在 > 0 时写入）。 */
  writeFileCount?: number;
  /** 本轮是否产出计划文档（planDoc）。 */
  hasPlanDoc?: boolean;
  /** 本轮是否携带历史赛马最终方案（finalPlan）。 */
  hasRaceFinalPlan?: boolean;
  /** conversation 模式下本轮是否带助手分析；有 assistantText 时默认 true。 */
  includeAssistant?: boolean;
  /** 助手分析隔离来源：系统默认隔离置 'default'，用户手动切换置 'manual'。 */
  assistantIsolationSource?: 'default' | 'manual';
  /** 该条来自历史赛马交付卡（上一场赛马的最终方案）。 */
  isRaceResult?: boolean;
  /** 历史赛马卡的任务要求（conversation 模式的顶层行用它，user-only 仍用原 text）。 */
  raceResultPrompt?: string;
  /** 历史赛马卡是否已交付（未交付时如实标注，不冒充「已核实事实」）。 */
  raceResultDelivered?: boolean;
  /** 历史赛马卡审计是否通过（false 时标注审计未通过）。 */
  raceResultAuditPassed?: boolean;
  /** 历史赛马卡是否人工放行（与 auditPassed:false 组合标注）。 */
  raceResultOverridden?: boolean;
  /** 历史赛马卡审计轴状态（`not_run` 绝不误标人工放行）。 */
  raceResultAuditStatus?: RaceResultAuditStatus;
  /** 历史赛马卡模式轴交付物类别（`plan` 唯一判定 `plan_only`）。 */
  raceResultDeliveryKind?: RaceResultDeliveryKind;
  /** 用户是否编辑过本条目（conversation 模式对赛马卡改用编辑后的文本）。 */
  textEdited?: boolean;
}

/** 摘录模式：仅我的要求（默认，防锚定）/ 完整对话脉络（含助手分析与文件定位）。 */
export type RaceSeedMode = 'user-only' | 'conversation';

/** buildSeedItems 的最小结构要求（UnifiedMessage / RemoteMessage 顶层同构）。 */
export interface SeedSourceMessage {
  kind: string;
  id: string;
  text?: string;
  /** 回合号：手机消息窗口可能有缺口，归属校验用它，避免跨轮错配。 */
  turnId?: number;
  /** text 消息是否仍在流式（true 不纳入）。 */
  streaming?: boolean;
  /** 引擎声明的计划正文卡：即使内容像围栏/记账也保留（既有例外语义）。 */
  planDoc?: boolean;
  /** 主进程内部赛马接力同步态（仅桌面完整消息库存在；手机端经 `raceResult.handoffDisplayState` 投影）。 */
  handoff?: RaceResultHandoffState;
  /** user 或 race_result 消息携带的赛马交付卡（与 `RaceResultPayload` 与 `RemoteRaceResult` 同构）。 */
  raceResult?: Omit<RaceResultPayload, 'auditPassed' | 'repairRound'> & {
    auditPassed?: boolean;
    repairRound?: number;
    handoffDisplayState?: RaceResultHandoffDisplayState;
  };
  /** 纯图片/附件提问也需要生成可勾选轮次（正文可为空）。
   *  桌面给 attachments；手机 RemoteMessage 投影给 imageCount/documentCount。 */
  attachments?: readonly string[];
  imageCount?: number;
  documentCount?: number;
  /** tool_call 的路径/状态（桌面 UnifiedMessage 与手机 RemoteMessage 顶层同构）。 */
  toolName?: string;
  toolKind?: string;
  status?: string;
  locations?: readonly string[];
  /** 桌面嵌套工具载荷（写盘判定与子代理角色识别）。 */
  content?: {
    subagent?: { agentType?: string };
    changeKind?: string;
    patch?: string;
    diff?: { path?: string };
    command?: string;
  };
  /** 手机 RemoteMessage 顶层延迟/摘要工具字段。 */
  title?: string;
  command?: string;
  changeKind?: string;
  patch?: string;
  diff?: { path?: string } | string;
  patchDeferred?: boolean;
  diffDeferred?: boolean;
  commandDeferred?: boolean;
  task?: { agentType?: string } | object;
  /** `ask_user` 消息的真实字段（桌面 UnifiedMessage 与手机 RemoteMessage 同构，对齐 `PermissionOptionView`）。 */
  question?: string;
  options?: readonly { optionId: string; name: string; kind?: string; description?: string }[];
  answeredOptionId?: string;
  answeredOptionIds?: readonly string[];
  answeredNote?: string;
}

/**
 * 摘录条目数（按顶层 `N. ` 编号行计），供 RaceView 回看 chip 与测试共用。
 * 条目正文续行在序列化时统一缩进，故用户正文中的编号列表不会被误计。
 */
export function countSeedEntries(seed: string): number {
  const numbered = seed.split('\n').filter((line) => /^\d+\.\s/.test(line)).length;
  return numbered || Math.max(1, seed.split('\n').length - 1);
}

/** 摘录正文上限（字符）。超出按**条目边界**截断并注明，绝不从中途切句。 */
export const SEED_TEXT_MAX = 8000;

/** conversation 模式总预算：用户要求优先占满，助手分析只吃剩余额度。 */
export const SEED_CONVERSATION_TEXT_MAX = 24_000;

/** 单轮助手分析上限（作用于文件轨迹 + 历史赛马方案 + 本轮正文的最终合成文本）。 */
export const SEED_ASSISTANT_TURN_MAX = 6000;

/** 单轮工具文件轨迹上限（去重后）。 */
const SEED_TURN_FILES_MAX = 12;

/** 助手分析截断标记（保头保尾之间的可见信号）。 */
const SEED_ASSISTANT_TRUNC: Record<SeedLang, string> = {
  zh: '\n…（本轮助手分析过长，已截断）…\n',
  en: '\n… (assistant analysis truncated) …\n',
};

/** 工具文件轨迹前缀。 */
const SEED_FILES_PREFIX: Record<SeedLang, string> = {
  zh: '涉及文件：',
  en: 'Files: ',
};

/** 历史赛马卡在 conversation 模式下的顶层要求前缀。 */
const SEED_RACE_PREFIX: Record<SeedLang, string> = {
  zh: '上一场赛马：',
  en: 'Previous race: ',
};

/** 历史赛马卡未交付时的顶层要求前缀（不冒充「已核实事实」）。 */
const SEED_RACE_PREFIX_UNDELIVERED: Record<SeedLang, string> = {
  zh: '上一场赛马（未交付）：',
  en: 'Previous race (not delivered): ',
};

/** 历史赛马卡审计未通过但人工放行时的顶层要求前缀。 */
const SEED_RACE_PREFIX_MANUAL: Record<SeedLang, string> = {
  zh: '上一场赛马（审计未通过 · 人工放行）：',
  en: 'Previous race (audit failed · manually approved): ',
};

/**
 * 契约 36 统一选择谓词（`raceSeed.buildSeedItems`、`RaceManager.create`、`raceContext.buildRaceContextSnapshot` 三处唯一真源）：
 * - 普通 `user`（含历史 `kind: 'user' + raceResult`）一律可选；
 * - 一等公民 `kind: 'race_result'` 仅排除 Exit ① 已内联进实施提问的重复卡（`consumedInline === true` / `handoffDisplayState === 'inline-consumed'`），
 *   四模式完赛后均立即可在 `RaceSetup` 勾选。
 */
export function isRaceSeedSelectableMessage(
  m: Pick<SeedSourceMessage, 'kind' | 'handoff' | 'raceResult'> | null | undefined,
): boolean {
  if (!m) return false;
  if (m.kind === 'user') return true;
  if (m.kind !== 'race_result') return false;
  if (m.handoff) {
    return m.handoff.consumedInline !== true;
  }
  if (m.raceResult?.handoffDisplayState !== undefined) {
    return m.raceResult.handoffDisplayState !== 'inline-consumed';
  }
  return true;
}

/** 历史赛马最终方案/审修块标题（未交付 / 人工放行 / 仅出方案 / 无方案审修均如实标注）。 */
function racePlanHeader(
  lang: SeedLang,
  race: {
    version: number;
    delivered: boolean;
    auditPassed?: boolean;
    overridden?: boolean;
    auditStatus?: RaceResultAuditStatus;
    deliveryKind?: RaceResultDeliveryKind;
    hasFinalPlan?: boolean;
  },
): string {
  const isAuditOnly = race.deliveryKind === 'audit' && !race.hasFinalPlan;
  const overridden = isRaceResultOverridden({
    delivered: race.delivered,
    overridden: race.overridden,
    auditPassed: race.auditPassed,
    auditStatus: race.auditStatus,
    deliveryKind: race.deliveryKind,
  });
  if (isAuditOnly) {
    if (!race.delivered) {
      return lang === 'en'
        ? '[Previous race audit & repair summary (not delivered)]'
        : '【上一场赛马审修结果（未交付）】';
    }
    if (overridden) {
      return lang === 'en'
        ? '[Previous race audit & repair summary (audit failed · manually approved)]'
        : '【上一场赛马审修结果（审计未通过 · 人工放行）】';
    }
    return lang === 'en'
      ? '[Previous race audit & repair summary]'
      : '【上一场赛马审修结果】';
  }
  if (!race.delivered) {
    return lang === 'en'
      ? `[Previous race final plan v${race.version} (not delivered)]`
      : `【上一场赛马最终方案 v${race.version}（未交付）】`;
  }
  if (overridden) {
    return lang === 'en'
      ? `[Previous race final plan v${race.version} (audit failed · manually approved)]`
      : `【上一场赛马最终方案 v${race.version}（审计未通过 · 人工放行）】`;
  }
  return lang === 'en'
    ? `[Previous race final plan v${race.version}]`
    : `【上一场赛马最终方案 v${race.version}】`;
}

// -------------------------------------------------------------- 分类

/** 纯确认短噪音（整句锚定：'继续修一下 X' 不匹配，不会被误杀）。 */
const ACK_RE =
  /^(继续|好的?|嗯+|哦+|行|可以|对|是的|没错|收到|谢谢|辛苦了?|不错|完成|完了|搞定|ok|okay|okey|k|yes|yep|yeah|sure|thanks|thx|lgtm|nice|cool|good|great|done)$/;

/** 对宿主助手的操作指令 —— 不是给选手的需求（对选手无信息量）。 */
const OP_RE =
  /^(停|停下|暂停|撤销|回退|回滚|重来|重试|重新|再来|开始|继续跑|换(个|一)?(模型|引擎)?|换个|undo|stop|restart|retry|revert)$/;

/**
 * 指代/照旧类（含此条也无从得知所指）——**句首锚定句式**，配合长度上限判定。
 *
 * 刻意不用「含指代词 + 短」的宽规则：'把这个文件删掉' 这类带实义的短指令会被
 * 误杀成默认不勾。本模块的方向是「宁可漏判不可误杀」（漏判的代价只是多带一条，
 * 误杀的代价是用户没注意就漏带了真要求），故窄规则才自洽。
 */
const VAGUE_RE = /^(就按|就照|按你(说|讲|的)|按我(说|讲|的)|按刚|按上面|按前面|照旧|照办|照此|同上|如上|同前|如前|你看着办|你决定|都行|随便|都可以)/;
/** 整条就是一句指代（'刚才那个' / '上面说的'），不含其它内容。 */
const VAGUE_ONLY_REF_RE = /^(刚才|刚刚|上面|前面|之前)(说|讲|提|那个|这个|的)*$/;
const VAGUE_MAX = 14;

/** 归一化：去空白与常见中英标点 + 转小写（保留 + / # 等实义符号）。 */
const PUNCT_RE = /[\s，。！？、；：""''「」『』（）【】《》〈〉,.!?;:'"()[\]{}<>·…—–~～`|]/g;

export function normalizeSeedText(text: string): string {
  return text.replace(PUNCT_RE, '').toLowerCase();
}

/** 字符 bigram（中文无空格，bigram 对短句区分度足够）。 */
function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** Dice 系数（0~1）。 */
function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const A = bigrams(a);
  const B = bigrams(b);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/**
 * 与任务书重复：精确相同 / 历史里完整说过而此次精简 / 高阈值近似。
 * 只与**当前任务书**比对（条目之间互相相似往往是用户在反复强调，不做去重）。
 * 阈值取严（0.85）：误杀会让用户察觉不到自己漏带了东西。
 */
function isDuplicate(itemText: string, prompt: string): boolean {
  const a = normalizeSeedText(itemText);
  const b = normalizeSeedText(prompt);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // 前缀包含：任务书以用户的某条原话开头（≥8 字）即视为同一要求 —— 覆盖
  // 「历史里完整说过、发令时精简成一句」这个最常见形态。长度比的额外限制
  // 会把「11 字原话 vs 20 字任务书」这类正常情形挡掉，故不设。
  if (short.length >= 8 && long.startsWith(short)) return true;
  if (short.length / long.length < 0.5) return false; // 长度差一倍以上，相似度无意义
  return a.length >= 8 && dice(a, b) >= 0.85;
}

/** 单条文本分类（编辑后需重算，故单独导出）。 */
export function classifySeedText(text: string, prompt: string): RaceSeedItemKind {
  const n = normalizeSeedText(text);
  if (!n) return 'ack'; // 空文本等同噪音（默认不勾）
  if (ACK_RE.test(n)) return 'ack';
  if (OP_RE.test(n)) return 'op';
  if (n.length <= VAGUE_MAX && (VAGUE_RE.test(n) || VAGUE_ONLY_REF_RE.test(n))) return 'vague';
  if (isDuplicate(text, prompt)) return 'dup';
  return 'normal';
}

/** 默认勾选态：只有正式要求默认带上（其余标灰可一键勾回）。 */
export function defaultSeedChecked(kind: RaceSeedItemKind): boolean {
  return kind === 'normal';
}

/** 一轮草稿：一条 user 开启，其后到下一个 user 之前的助手正文/工具轨迹归入本轮。 */
interface SeedRound {
  item: RaceSeedItem;
  /** raceResult 的既有方案正文（与助手正文/文件轨迹合成后统一受 6000 字上限）。 */
  base?: string;
  /** 本轮助手正文（已 trim，按出现顺序）。 */
  bodies: string[];
  /** 本轮工具文件路径（去重、保序、上限 SEED_TURN_FILES_MAX）。 */
  files: string[];
  /** 本轮是否出现真实写盘工具调用。 */
  hasWriteTools: boolean;
  /** 本轮写盘涉及的去重文件集合。 */
  writeFiles: Set<string>;
  /** 本轮是否包含计划文档。 */
  hasPlanDoc: boolean;
  /** 本轮是否携带历史赛马最终方案。 */
  hasRaceFinalPlan: boolean;
  /** 本轮的 turnId（用于手机窗口缺口时拒绝跨轮错配）。 */
  turnId?: number;
}

const TODO_WRITE_NAME_RE = /\btodo\b|todowrite|todo_write/i;
/** 仅在赛马摘录轮次分类中忽略的流程声明文件（changeTracker 仍照常追踪真实磁盘写入）。 */
const SCOPE_BOOKKEEPING_PATH_RE = /(?:^|[\\/])\.dev[\\/]scope(?:-session-[A-Za-z0-9_-]+)?\.json$/i;
const RELATIVE_SCOPE_BOOKKEEPING_PATH_RE = /^(?:\.[\\/])?\.dev[\\/]scope(?:-session-[A-Za-z0-9_-]+)?\.json$/i;

function isScopeBookkeepingPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  return SCOPE_BOOKKEEPING_PATH_RE.test(trimmed);
}

function isRelativeScopeBookkeepingPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  return RELATIVE_SCOPE_BOOKKEEPING_PATH_RE.test(trimmed);
}

function extractPatchPaths(patch: string): string[] | null {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const m = /^(?:[+-]{3} (?:[ab]\/)?|\*\*\* (?:Update|Add|Delete) File: |\*\*\* Move to:\s*)([^\t\r\n]+)$/.exec(line);
    if (!m) continue;
    const p = m[1]!.trim();
    if (!p || p === '/dev/null') continue;
    paths.push(p);
  }
  return paths.length > 0 ? paths : null;
}

function isScopeBookkeepingOnlyWrite(m: SeedSourceMessage, paths: readonly string[]): boolean {
  if (m.patchDeferred === true || m.diffDeferred === true) return false;
  if (paths.length === 0 || !paths.every((p) => isScopeBookkeepingPath(p))) return false;
  const rawPatch =
    typeof m.content?.patch === 'string' && m.content.patch.trim()
      ? m.content.patch
      : typeof m.patch === 'string' && m.patch.trim()
        ? m.patch
        : undefined;
  if (rawPatch) {
    const patchPaths = extractPatchPaths(rawPatch);
    if (!patchPaths || !patchPaths.every((p) => isScopeBookkeepingPath(p))) return false;
  }
  return true;
}

function isScopeGuardSegment(segment: string[]): boolean {
  const parsed = baseCommand(segment);
  if (!parsed) return false;
  const rawBase = parsed.base;
  const base =
    !rawBase.includes('/') && !rawBase.includes('\\') && rawBase.endsWith('.exe')
      ? rawBase.slice(0, -4)
      : rawBase;
  const { rest } = parsed;
  if (base === 'npm') {
    return rest.length === 2 && rest[0] === 'run' && rest[1] === 'scope:check';
  }
  if (base === 'node') {
    if (rest.length < 2) return false;
    const script = rest[0]!.replace(/\\/g, '/').toLowerCase();
    if (script !== 'scripts/scope-guard.mjs' && script !== './scripts/scope-guard.mjs') return false;
    let hasAction = false;
    for (let i = 1; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--init' || tok === '--check' || tok === '--refresh-baseline') {
        if (hasAction) return false;
        hasAction = true;
        continue;
      }
      if (tok === '--scope' && i + 1 < rest.length) {
        const target = rest[i + 1]!;
        if (!isRelativeScopeBookkeepingPath(target)) return false;
        i += 1;
        continue;
      }
      return false;
    }
    return hasAction;
  }
  return false;
}

/** 赛马摘录轮次用：在 `commandMayWrite` 基础上忽略纯流程声明命令（scope-guard / scope:check）。 */
function commandMayWriteProduct(command: string): boolean {
  if (!commandMayWrite(command)) return false;
  const trimmed = stripNonShellHeredocBodies(command).trim();
  if (!trimmed) return false;
  const tokens = tokenizeShell(trimmed);
  if (tokens.some((token) => token === '>' || token === '>>')) return true;
  for (const segment of shellSegments(tokens)) {
    if (segmentMayWrite(segment) && !isScopeGuardSegment(segment)) return true;
  }
  return false;
}

/** 跨端同构写盘工具判定（兼容桌面嵌套 content 与手机顶层 deferred 字段）。 */
export function classifySeedToolCallWrite(m: SeedSourceMessage): { writes: boolean; paths: string[] } {
  if (m.kind !== 'tool_call') return { writes: false, paths: [] };
  const paths: string[] = [];
  const pushPath = (raw: string | undefined): void => {
    const p = raw?.trim();
    if (p && !paths.includes(p)) paths.push(p);
  };
  const diffPath = typeof m.diff === 'object' && m.diff ? m.diff.path : undefined;
  const nestedDiffPath = m.content?.diff?.path;
  if (
    m.changeKind ||
    m.content?.changeKind ||
    m.patch ||
    m.content?.patch ||
    Boolean((m.content as { patchRef?: unknown } | undefined)?.patchRef) ||
    m.diff ||
    m.content?.diff ||
    Boolean((m.content as { diffRef?: unknown } | undefined)?.diffRef) ||
    m.patchDeferred === true ||
    m.diffDeferred === true
  ) {
    pushPath(nestedDiffPath ?? diffPath);
    for (const loc of m.locations ?? []) pushPath(loc);
    if (isScopeBookkeepingOnlyWrite(m, paths)) return { writes: false, paths: [] };
    return { writes: true, paths };
  }
  const toolKind = m.toolKind?.toLowerCase() ?? '';
  if (toolKind === 'edit') {
    const label = `${m.toolName ?? ''} ${m.title ?? ''}`;
    if (TODO_WRITE_NAME_RE.test(label)) return { writes: false, paths: [] };
    for (const loc of m.locations ?? []) pushPath(loc);
    if (isScopeBookkeepingOnlyWrite(m, paths)) return { writes: false, paths: [] };
    return { writes: true, paths };
  }
  if (toolKind === 'execute') {
    const cmd = m.content?.command ?? m.command ?? m.title;
    if (m.commandDeferred === true && !cmd?.trim()) {
      return { writes: true, paths: [] };
    }
    const writes = cmd ? commandMayWriteProduct(cmd) : false;
    if (writes) for (const loc of m.locations ?? []) pushPath(loc);
    return { writes, paths };
  }
  if (toolKind === 'task') {
    const taskAgent = m.content?.subagent?.agentType ?? (m.task as { agentType?: string } | undefined)?.agentType;
    if (isReadOnlySubagentRole(taskAgent)) return { writes: false, paths: [] };
    // 非只读子代理无 diff/patch/changeKind 证据时不默认升格为写盘轮（保守只认显式写证据）
    return { writes: false, paths: [] };
  }
  return { writes: false, paths: [] };
}

/** 单轮助手分析上限：作用于「文件轨迹 + 历史赛马方案 + 本轮正文」的最终合成文本；
 *  超限时保头 70% + 截断标记 + 尾部 30%，含标记总长 ≤ 上限。 */
function capAssistantText(text: string, lang: SeedLang): string {
  if (text.length <= SEED_ASSISTANT_TURN_MAX) return text;
  const marker = SEED_ASSISTANT_TRUNC[lang];
  const budget = SEED_ASSISTANT_TURN_MAX - marker.length;
  const head = Math.floor(budget * 0.7);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** 收集工具文件路径：去重、保序、上限 12；失败工具仍保留（失败尝试也是线索）。 */
function pushTurnFiles(files: string[], locations: readonly string[] | undefined): void {
  if (!locations?.length) return;
  for (const raw of locations) {
    if (files.length >= SEED_TURN_FILES_MAX) return;
    const path = raw.trim();
    if (!path || files.includes(path)) continue;
    files.push(path);
  }
}

/** 合成 assistantText：先列文件、再接正文；两者都无 → undefined（字段整体省略）。 */
function assembleAssistantText(files: readonly string[], body: string, lang: SeedLang): string | undefined {
  const parts: string[] = [];
  if (files.length) parts.push(`${SEED_FILES_PREFIX[lang]}${files.join(lang === 'en' ? ', ' : '、')}`);
  if (body) parts.push(body);
  return parts.length ? parts.join('\n\n') : undefined;
}

/**
 * 宿主对话 → 候选条目（仅用户消息，时间正序，带分类与默认勾选态）。
 *
 * 轮次归属：每条 user 开启一轮；其后到下一个 user 之前的 `text` / `tool_call`
 * 归入该轮，合成 `assistantText`（工具文件锚点 + 助手正文）与 `fileCount`。
 * 手机消息窗口可能 prefix + tail 中间有缺口：用 `turnId` 校验归属，turnId 不一致
 * 即视为不可确认的尾部内容并丢弃，绝不把后一轮分析挂到前一轮要求上。
 * user-only 模式只消费 `text`，这些新字段不影响旧输出（§1.2.6：无助手产出的
 * 轮次整体省略字段，旧断言 `toEqual` 不受影响）。
 */
export function buildSeedItems(
  messages: readonly SeedSourceMessage[],
  prompt: string,
  lang: SeedLang = 'zh',
  /** 手机消息窗口中间缺口在 messages 数组中的起始下标（prefix 段之后）。
   *  缺口后的前导助手正文/工具轨迹不可归属，必须丢弃到下一个 user 为止。 */
  gapIndex?: number,
  /** 影子 git `turnChanges` 命中的写盘轮 id 集合（严格正向并集，绝不降级词法已判写盘的轮次）。 */
  knownWriteTurnIds?: ReadonlySet<string>,
): RaceSeedItem[] {
  const out: RaceSeedItem[] = [];
  let round: SeedRound | null = null;
  let afterGap = false;

  const closeRound = (): void => {
    if (!round) return;
    const cur = round;
    round = null;
    if (cur.hasWriteTools || knownWriteTurnIds?.has(cur.item.id)) cur.item.hasWriteTools = true;
    if (cur.writeFiles.size > 0) cur.item.writeFileCount = cur.writeFiles.size;
    if (cur.hasPlanDoc) cur.item.hasPlanDoc = true;
    if (cur.hasRaceFinalPlan) cur.item.hasRaceFinalPlan = true;
    const collected = cur.bodies.join('\n\n').trim();
    const body = [cur.base, collected].filter((s): s is string => !!s).join('\n\n');
    // 单轮上限必须作用于「文件轨迹 + 正文」的最终合成文本：历史赛马最终方案
    // 走 cur.base，若只截 bodies 会让 raceResult 的整份方案绕过 6000 字上限。
    const raw = assembleAssistantText(cur.files, body, lang);
    const assistantText = raw ? capAssistantText(raw, lang) : undefined;
    if (!assistantText) return;
    cur.item.assistantText = assistantText;
    cur.item.fileCount = cur.files.length;
    cur.item.includeAssistant = true;
  };

  /** 当前轮与消息 turnId 不匹配 → 该内容不可归属，整轮封口并丢弃后续尾部内容。
   *  仅对正数 turnId 严格校验：-1（乐观/未回填）与 0（远程 echo/会话级）是哨兵，
   *  按旧行为顺序归轮，避免把真实助手正文误判成窗口缺口。 */
  const belongsToRound = (m: SeedSourceMessage): boolean => {
    if (!round) return false;
    const a = round.turnId;
    const b = m.turnId;
    if (a === undefined || b === undefined || a <= 0 || b <= 0) return true;
    return a === b;
  };

  for (let idx = 0; idx < messages.length; idx++) {
    const m = messages[idx]!;
    if (gapIndex !== undefined && idx === gapIndex) {
      // 缺口边界：先封口 prefix 段；tail 段在遇到可确认的新 user 前一律丢弃。
      closeRound();
      afterGap = true;
    }
    if (m.kind === 'race_result' && !isRaceSeedSelectableMessage(m)) {
      // Exit ① 已内联进实施提问的重复结果卡直接跳过，绝不调用 closeRound() 切碎当前轮次。
      continue;
    }
    if (m.kind === 'user' || m.kind === 'race_result') {
      closeRound();
      afterGap = false;
      // 历史赛马交付卡：text 保持宿主原消息（user-only 逐字节兼容）；
      // conversation 模式另用 raceResultPrompt 生成友好顶层行。纯附件提问也保留 id 供勾选。
      const hasAttachments = !!m.attachments?.length || (m.imageCount ?? 0) > 0 || (m.documentCount ?? 0) > 0;
      const text = (m.text ?? '').trim() || (hasAttachments ? (lang === 'en' ? '[Image attachment]' : '[图片附件]') : '');
      if (!text) continue;
      const kind = classifySeedText(text, prompt);
      const item: RaceSeedItem = { id: m.id, text, kind, checked: defaultSeedChecked(kind) };
      out.push(item);
      const race = m.raceResult;
      if (race) {
        const plan = (race.finalPlan ?? '').trim();
        const body = plan || (race.auditSummary ?? '').trim();
        item.isRaceResult = true;
        item.raceResultPrompt = (race.prompt ?? '').trim();
        const delivered = race.delivered !== false;
        item.raceResultDelivered = delivered;
        item.raceResultAuditPassed = race.auditPassed;
        item.raceResultOverridden = race.overridden;
        item.raceResultAuditStatus = race.auditStatus;
        item.raceResultDeliveryKind = race.deliveryKind;
        const header = racePlanHeader(lang, {
          version: race.version,
          delivered,
          auditPassed: race.auditPassed,
          overridden: race.overridden,
          auditStatus: race.auditStatus,
          deliveryKind: race.deliveryKind,
          hasFinalPlan: Boolean(plan),
        });
        round = {
          item,
          base: body ? `${header}\n${body}` : header,
          bodies: [],
          files: [],
          hasWriteTools: false,
          writeFiles: new Set(),
          hasPlanDoc: false,
          hasRaceFinalPlan: Boolean(plan),
          turnId: m.turnId,
        };
      } else {
        round = {
          item,
          bodies: [],
          files: [],
          hasWriteTools: false,
          writeFiles: new Set(),
          hasPlanDoc: false,
          hasRaceFinalPlan: false,
          turnId: m.turnId,
        };
      }
      continue;
    }
    // 缺口后的前导助手内容不可归属：丢弃到下一个 user 为止（含 tool_call）。
    if (afterGap) continue;
    // 只有参与助手分析聚合的 text / tool_call 才做归属校验；system/plan/error 等
    // 公告与卡片插在回合中间时必须直接跳过，绝不能 closeRound 把后续正文丢掉。
    if (m.kind === 'text') {
      if (!round) continue; // 首条 user 之前的助手产出无归属轮次
      if (!belongsToRound(m)) {
        // 手机窗口缺口：后面的 tail 属于缺失的 user 轮次，不能挂到当前要求上。
        closeRound();
        continue;
      }
      if (m.streaming) continue;
      const text = (m.text ?? '').trim();
      if (!text) continue;
      // 引擎内部记账（omp 自动压缩的 <analysis>/<summary> 信封）与裸围栏碎片
      // 不是助手对用户的回复，不能进入赛马摘录；判据与对话流/transcript 同源。
      // planDoc 是引擎声明的权威计划正文，保留既有例外。
      if (!m.planDoc && (isEngineBookkeepingText(text) || isFenceOnlyText(text))) continue;
      if (m.planDoc) round.hasPlanDoc = true;
      round.bodies.push(text);
      continue;
    }
    if (m.kind === 'tool_call') {
      if (!round) continue;
      if (!belongsToRound(m)) {
        closeRound();
        continue;
      }
      pushTurnFiles(round.files, m.locations);
      const writeInfo = classifySeedToolCallWrite(m);
      if (writeInfo.writes) {
        round.hasWriteTools = true;
        for (const p of writeInfo.paths) round.writeFiles.add(p);
      }
    }
  }
  closeRound();
  return out;
}

/**
 * 消息流更新（流式完成 / 手机窗口补拉）时，把最新助手素材合并进现有条目：
 *  - 保留用户已编辑的 `text`、勾选态与单轮助手开关；
 *  - 用 fresh 的助手正文/文件数/赛马卡元信息覆盖旧值；
 *  - 新出现的用户消息直接追加。
 * 无变化时返回原数组引用（React 据此省一次渲染）。
 */
export function mergeSeedItems(prev: readonly RaceSeedItem[], fresh: readonly RaceSeedItem[]): RaceSeedItem[] {
  const prevById = new Map(prev.map((it) => [it.id, it]));
  let changed = prev.length !== fresh.length;
  const next = fresh.map((f) => {
    const p = prevById.get(f.id);
    if (!p) {
      changed = true;
      return f;
    }
    const merged: RaceSeedItem = {
      ...f,
      // 只有用户真的编辑过才保留旧文本；未编辑条目必须接受宿主最新文本
      // （例如 raceResult 交付态被主进程改写后，面板不能继续带过期报告）。
      text: p.textEdited ? p.text : f.text,
      checked: p.checked,
      ...(p.includeAssistant !== undefined ? { includeAssistant: p.includeAssistant } : {}),
      ...(p.assistantIsolationSource !== undefined ? { assistantIsolationSource: p.assistantIsolationSource } : {}),
      ...(p.textEdited ? { textEdited: true } : {}),
    };
    const same =
      p.text === merged.text &&
      p.checked === merged.checked &&
      p.kind === merged.kind &&
      p.assistantText === merged.assistantText &&
      p.fileCount === merged.fileCount &&
      p.hasWriteTools === merged.hasWriteTools &&
      p.writeFileCount === merged.writeFileCount &&
      p.hasPlanDoc === merged.hasPlanDoc &&
      p.hasRaceFinalPlan === merged.hasRaceFinalPlan &&
      p.includeAssistant === merged.includeAssistant &&
      p.assistantIsolationSource === merged.assistantIsolationSource &&
      p.isRaceResult === merged.isRaceResult &&
      p.raceResultPrompt === merged.raceResultPrompt &&
      p.raceResultDelivered === merged.raceResultDelivered &&
      p.raceResultAuditPassed === merged.raceResultAuditPassed &&
      p.raceResultOverridden === merged.raceResultOverridden &&
      p.raceResultAuditStatus === merged.raceResultAuditStatus &&
      p.raceResultDeliveryKind === merged.raceResultDeliveryKind &&
      p.textEdited === merged.textEdited;
    if (!same) changed = true;
    return merged;
  });
  return changed ? next : (prev as RaceSeedItem[]);
}

// ------------------------------------------------------ 条目状态转换（双端共用）

/**
 * 任务书变化 → 重算分类与默认勾选态（用户手动碰过的条目保留原勾选）。
 * 无任何变化时返回原数组引用（React 据此省一次渲染）。
 */
export function reclassifySeedItems(
  items: readonly RaceSeedItem[],
  prompt: string,
  touchedIds: ReadonlySet<string>,
): RaceSeedItem[] {
  let changed = false;
  const next = items.map((it) => {
    const kind = classifySeedText(it.text, prompt);
    const checked = touchedIds.has(it.id) ? it.checked : defaultSeedChecked(kind);
    if (kind === it.kind && checked === it.checked) return it;
    changed = true;
    return { ...it, kind, checked };
  });
  return changed ? next : (items as RaceSeedItem[]);
}

/** 勾选/取消单条（其余条目原样）。 */
export function toggleSeedItem(items: readonly RaceSeedItem[], id: string): RaceSeedItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.id !== id) return it;
    changed = true;
    return { ...it, checked: !it.checked };
  });
  return changed ? next : (items as RaceSeedItem[]);
}

/** 编辑单条文本（只改摘录条目，绝不回写宿主对话）。 */
export function editSeedItemText(items: readonly RaceSeedItem[], id: string, text: string): RaceSeedItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.id !== id || it.text === text) return it;
    changed = true;
    return { ...it, text, textEdited: true };
  });
  return changed ? next : (items as RaceSeedItem[]);
}

/**
 * 切换单轮助手分析：只对带 assistantText 的条目生效（默认 true → 关 → 开）。
 * 没有助手内容的条目原样返回（避免 UI 胶囊在空条目上撒谎）。
 */
export function toggleSeedItemAssistant(items: readonly RaceSeedItem[], id: string): RaceSeedItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.id !== id || !it.assistantText) return it;
    changed = true;
    const nextInclude = !(it.includeAssistant ?? true);
    return {
      ...it,
      includeAssistant: nextInclude,
      assistantIsolationSource: 'manual' as const,
    };
  });
  return changed ? next : (items as RaceSeedItem[]);
}

/** 全选/全不选（手动决定，调用方负责把它们记入 touchedIds）。 */
export function setAllSeedItemsChecked(items: readonly RaceSeedItem[], checked: boolean): RaceSeedItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.checked === checked) return it;
    changed = true;
    return { ...it, checked };
  });
  return changed ? next : (items as RaceSeedItem[]);
}

/** 是否存在可切换的助手分析（决定编辑区是否展示「仅我的要求 / 完整对话脉络」分段）。 */
export function hasSeedAssistantContext(items: readonly RaceSeedItem[]): boolean {
  return items.some((it) => !!it.assistantText?.trim());
}

// ---------------------------------------------------------- 序列化

/**
 * 摘录标题。注入点外层还会再包一句「仅供理解需求背景，非任务本身」
 * （RaceOrchestrator），此处不重复声明。
 */
const SEED_TITLE: Record<SeedLang, string> = {
  zh: '【我此前的历次要求（按时间顺序）】',
  en: '[My earlier requests (chronological)]',
};

const SEED_TRUNCATED: Record<SeedLang, string> = {
  zh: '…（其余条目超出长度上限，已省略）',
  en: '... (remaining items omitted — length cap reached)',
};

/** 首条就超上限时的保头留白（给序号与省略号留位）。 */
const SEED_FIRST_RESERVE = 24;

/** conversation 模式标题（isConversationSeed 的判据真源；导出供测试与提示词层复用）。 */
export const SEED_CONVERSATION_TITLE: Record<SeedLang, string> = {
  zh: '【前序对话脉络（按时间顺序 · 含我方要求与助手调研分析）】',
  en: '[Prior conversation context (chronological · my requests + assistant research)]',
};

/** conversation 顶层要求行标签（顶层编号供回看计数）。 */
const SEED_CONVERSATION_REQUEST: Record<SeedLang, string> = {
  zh: '【我的要求】',
  en: '[My request]',
};

/** 助手分析块标签（块内每行统一再缩进 3 空格）。 */
const SEED_CONVERSATION_ASSISTANT: Record<SeedLang, string> = {
  zh: '   【助手分析与定位】',
  en: '   [Assistant analysis & locations]',
};

/** 单行成本口径与 user-only 一致：正文 + 1 个换行位。 */
function lineCost(lines: readonly string[]): number {
  let n = 0;
  for (const line of lines) n += line.length + 1;
  return n;
}

/** 截断信号行：预算只够一行时用它如实告知「此处有助手内容被截断」。 */
const SEED_ASSISTANT_ELLIPSIS = '   …';

/**
 * 渲染一条助手块（标签行 + 每行缩进 3 空格）；超出预算时尾部截断并加 `…`。
 *
 * 预算放不下整块时**绝不静默吞掉**用户显式选择的助手分析：只要还剩一行
 * `   …` 的位置就输出该信号行（连标签都放不下时只输出信号行）；预算连信号行
 * 都放不下（< 5 字）才返回空块 —— 此时不追加任何行，但仍标记 `truncated`
 * 让后续助手块整体让位，且用户要求行一条都不会丢。
 *
 * 不变量：返回的 `lines` 的 `lineCost` 恒 ≤ `budget`（输出绝不越过
 * SEED_CONVERSATION_TEXT_MAX）。
 */
function renderAssistantBlock(
  label: string,
  text: string,
  budget: number,
): { lines: string[]; truncated: boolean } {
  const labelCost = label.length + 1;
  const full = [label, ...text.split('\n').map((line) => `   ${line}`)];
  if (lineCost(full) <= budget) return { lines: full, truncated: false };
  const signalCost = SEED_ASSISTANT_ELLIPSIS.length + 1;
  if (budget < labelCost + signalCost) {
    return { lines: budget >= signalCost ? [SEED_ASSISTANT_ELLIPSIS] : [], truncated: true };
  }
  const lines: string[] = [label];
  let remaining = budget - labelCost - signalCost;
  for (const raw of text.split('\n')) {
    const line = `   ${raw}`;
    if (line.length + 1 <= remaining) {
      lines.push(line);
      remaining -= line.length + 1;
      continue;
    }
    const room = remaining - 5; // 3 空格 + 省略号 + 换行 = 5 字开销
    if (room > 0) lines.push(`   ${raw.slice(0, room)}…`);
    lines.push(SEED_ASSISTANT_ELLIPSIS);
    return { lines, truncated: true };
  }
  // 理论不可达（full 已判超预算，循环必在某个换行处返回）；兜底给可见信号。
  lines.push(SEED_ASSISTANT_ELLIPSIS);
  return { lines, truncated: true };
}

/**
 * conversation 模式：用户要求行优先占满预算，助手块只吃剩余额度。
 * 某个助手块装不下时尾部截断并加 `…`，后续助手块不再追加 —— 但**任何**用户
 * 要求行都不会因助手块而丢失（阶段一已为全部要求行预留预算）。
 */
/** conversation 顶层要求行：历史赛马卡用任务要求（未交付如实标注），其余用用户原文。 */
function conversationRequestText(it: RaceSeedItem, lang: SeedLang): string {
  if (it.isRaceResult && it.raceResultPrompt && !it.textEdited) {
    const delivered = it.raceResultDelivered !== false;
    const overridden = isRaceResultOverridden({
      delivered,
      overridden: it.raceResultOverridden,
      auditPassed: it.raceResultAuditPassed,
      auditStatus: it.raceResultAuditStatus,
      deliveryKind: it.raceResultDeliveryKind,
    });
    const prefix = !delivered
      ? SEED_RACE_PREFIX_UNDELIVERED[lang]
      : overridden
        ? SEED_RACE_PREFIX_MANUAL[lang]
        : SEED_RACE_PREFIX[lang];
    return `${prefix}${it.raceResultPrompt}`;
  }
  // 用户编辑过（或旧卡无 prompt）→ 所见即所带，使用当前 text。
  return it.text.trim();
}

function serializeConversationSeed(items: readonly RaceSeedItem[], lang: SeedLang): string {
  const kept = items.filter((it) => it.checked && it.text.trim());
  if (!kept.length) return '';
  // 无实际助手块时只切换标题/导语（让 taskWithSeed 用 user-only 框注），
  // 但仍走 conversationRequestText、编号格式与 24k 预算 —— 绝不能复用
  // serializeUserOnlySeed：那会把历史赛马卡的宿主汇报全文重新带回，并把预算降回 8k。
  const hasAssistantBlock = kept.some((it) => it.includeAssistant !== false && !!it.assistantText?.trim());
  const title = hasAssistantBlock ? SEED_CONVERSATION_TITLE[lang] : SEED_TITLE[lang];

  // 阶段一：仅要求行 —— 先算出它们占用的预算（含条目边界截断判定）。
  //
  // **截断标记也要占预算**：若首轮按满额 24k 排完要求行才发现还有条目装不下，
  // 直接追加「已省略」标记会把输出顶出上限（实测 23960+2 条时越界 18 字）。
  // 故先按满额试排；一旦判定会截断，再按「上限 − 标记成本」重排一次。这样
  // 「不截断」路径仍可逐字用满 24k（既有精确预算用例锁定），截断路径也不越界。
  // 例外：首条超限且首条保留位（SEED_FIRST_RESERVE）本身已覆盖标记成本时
  // （zh 17 < 24），保留原有逐字长度（既有精确预算用例锁定）。
  const buildRequestLines = (
    limit: number,
  ): { lines: string[]; used: number; truncated: boolean; firstItem: boolean } => {
    const lines: string[] = [];
    let used = title.length;
    for (let i = 0; i < kept.length; i++) {
      const body = conversationRequestText(kept[i]!, lang);
      const prefix = `${i + 1}. ${SEED_CONVERSATION_REQUEST[lang]}`;
      const line = `${prefix}${body.replaceAll('\n', '\n   ')}`;
      if (used + line.length + 1 <= limit) {
        lines.push(line);
        used += line.length + 1;
        continue;
      }
      // 首条就装不下：保头截断（行为同 user-only 的 SEED_FIRST_RESERVE）。
      if (i === 0) {
        const room = limit - used - SEED_FIRST_RESERVE - prefix.length;
        if (room > 0) lines.push(`${prefix}${body.replaceAll('\n', '\n   ').slice(0, room)}…`);
      }
      return { lines, used, truncated: true, firstItem: i === 0 };
    }
    return { lines, used, truncated: false, firstItem: false };
  };
  let requestStage = buildRequestLines(SEED_CONVERSATION_TEXT_MAX);
  if (requestStage.truncated) {
    const markerCost = SEED_TRUNCATED[lang].length + 1;
    // 首条超限且不重排时：输出 = limit − 22 + markerCost（保留位 24 扣掉
    // 换行与首条省略号 2 字），故 markerCost ≤ 22 才安全；超过必须重排。
    if (!requestStage.firstItem || markerCost > SEED_FIRST_RESERVE - 2) {
      requestStage = buildRequestLines(SEED_CONVERSATION_TEXT_MAX - markerCost);
    }
  }
  if (requestStage.truncated) return [title, ...requestStage.lines, SEED_TRUNCATED[lang]].join('\n');
  const requestLines = requestStage.lines;

  // 阶段二：剩余预算按序分配给助手块（与要求行交错排布）。
  const out: string[] = [title];
  let budget = SEED_CONVERSATION_TEXT_MAX - requestStage.used;
  let assistantClosed = false;
  for (let i = 0; i < kept.length; i++) {
    out.push(requestLines[i]!);
    const it = kept[i]!;
    if (assistantClosed || it.includeAssistant === false) continue;
    const text = it.assistantText?.trim();
    if (!text) continue;
    const block = renderAssistantBlock(SEED_CONVERSATION_ASSISTANT[lang], text, budget);
    if (!block.lines.length) {
      // 剩余预算连一行 `…` 都放不下（< 5 字）：助手块整体让位（用户要求仍在）。
      assistantClosed = true;
      continue;
    }
    out.push(...block.lines);
    budget -= lineCost(block.lines);
    if (block.truncated) assistantClosed = true;
  }
  return out.join('\n');
}

/** user-only 模式（单行载荷逐字保持；多行仅缩进续行以区分条目与正文编号）。 */
function serializeUserOnlySeed(items: readonly RaceSeedItem[], lang: SeedLang): string {
  const kept = items.filter((it) => it.checked && it.text.trim());
  if (!kept.length) return '';
  const title = SEED_TITLE[lang];
  const lines: string[] = [title];
  let used = title.length;
  let truncated = false;
  for (let i = 0; i < kept.length; i++) {
    const body = kept[i]!.text.trim();
    const line = `${i + 1}. ${body.replaceAll('\n', '\n   ')}`;
    if (used + line.length + 1 <= SEED_TEXT_MAX) {
      lines.push(line);
      used += line.length + 1;
      continue;
    }
    // 首条就装不下：保头截断，至少让选手看到这条要求；其余条目整体省略。
    if (i === 0) {
      const room = SEED_TEXT_MAX - used - SEED_FIRST_RESERVE;
      if (room > 0) lines.push(`${i + 1}. ${body.replaceAll('\n', '\n   ').slice(0, room)}…`);
    }
    truncated = true;
    break;
  }
  if (truncated) lines.push(SEED_TRUNCATED[lang]);
  return lines.join('\n');
}

/**
 * 勾选条目 → 摘录正文（注入 prompt 的最终文本）。
 * 空数组 / 无勾选 → 空串（调用方据此传 undefined，避免拼出空标题）。
 *
 * 第三参缺省 `user-only`：与双模式落地前的输出逐字节一致（旧客户端/服务端
 * 兜底 `buildRaceContextSeed` 不传第三参，行为不变）。
 */
export function serializeContextSeed(
  items: readonly RaceSeedItem[],
  lang: SeedLang = 'zh',
  mode: RaceSeedMode = 'user-only',
): string {
  return mode === 'conversation' ? serializeConversationSeed(items, lang) : serializeUserOnlySeed(items, lang);
}

/** conversation 摘录判据（taskWithSeed 据此切换防锚定导语）。 */
export function isConversationSeed(seed: string): boolean {
  return seed.startsWith(SEED_CONVERSATION_TITLE.zh) || seed.startsWith(SEED_CONVERSATION_TITLE.en);
}
