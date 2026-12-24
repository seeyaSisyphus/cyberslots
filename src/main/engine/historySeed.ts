/**
 * historySeed — 跨引擎切换 / fork 降级 / 回退重播的上下文种子序列化。
 *
 * 从 SessionManager 抽出为纯函数模块（可单测）：把会话历史序列化为
 * 「最大保真纯文本」—— 覆盖全部消息类型（工具轨迹/计划/权限决策/错误），
 * 分层压缩（最近回合全保真含工具输出预览、更早回合瘦身、再超预算才整轮省略
 * 并留提问摘要），取代旧版“只留 user/text + 尾部 12k 硬截断”的重度有损序列化。
 * thinking/turn_end 不入种子：内部推理跨模型重放易被模仿且性价比极低，
 * 统计行无信息量 —— 与 oh-my-pi 跨 provider 丢弃 thinking 的取舍一致。
 *
 * 图片附件：纯文本种子通道无法原样携带图片内容，user 行一律渲染为
 * `附件: path` 路径文本（信息不丢、零网络请求）；图片内容本身由多模态
 * 引擎通道承载（原生交接 / 当条消息附件），种子不承担图片转写。
 *
 * 档位（SeedOptions，交接用）：budget:'full' = 全量（不丢轮次、不做单条截断，缺省档）；
 *  budget:数字 = 按预算分层（最近若干轮全保真、更早轮次压缩，超预算才整轮省略）。
 *  不传 opts = 40k 预算 + SEED_RECENT_TURNS 轮全保真的分层档。
 */

import { estimateSeedTokens } from '@shared/seedTokens';
import { engineManifest } from '@shared/engines';
import { expandSessionLinkDisplayText, filterStandaloneSessionLinks, formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { formatSessionLinkReturnPlainText, parseSessionLinkReturnEnvelope } from '@shared/sessionLinkReturn';
import { type EngineId, type PermissionOptionView, type UnifiedMessage } from '@shared/types';
import { L } from '../i18n';
// 子代理/任务卡的判据（五引擎单一真源）—— 「结果永远保留」档要按它挑出不参与回填的卡。
// 单向依赖：本模块只认 IR，subagentCard 也只 import @shared/types（无环，见其文件头）。
import { isSubagentCard } from './codec/subagentCard';
import { answeredLabel, toolResultParts } from './codec/nativeShared';
import {
  computeUnfinishedSubagentBudgets,
  formatUnfinishedSubagentProgress,
} from './subagentHandoverProgress';

export { estimateSeedTokens };

export const SEED_MAX_CHARS = 40_000; // 总预算（≈ 1–2 万 token，六引擎窗口均 ≥128k）
/** 分层档的「最近 N 轮全保真」轮数（更早轮次压缩保留、超预算才整轮省略）。
 *  **这是分层档的内部参数，不是「只带 N 轮」的用户档** —— 后者（`recentTurns` 显式值
 *  与 `{mode:'recent'}`）已于 2026-09-27 按用户口径删除（它会整轮丢弃正文）。 */
export const SEED_RECENT_TURNS = 6;
export const SEED_FULL_TEXT_CAP = 6_000; // 全保真轮次单条正文上限
export const SEED_TOOL_OUT_CAP = 700; // 工具输出/补丁预览上限（仅全保真轮次）
export const SEED_OLD_TEXT_CAP = 500; // 压缩轮次正文截断
/** 切引擎 tier 阈值真源（见 EngineSwitchPlan）：**可用窗口**占比 ≤ 此值 = ok；
 *  (阈值, 1] = tight（切得成，全量装得下 = 无损）；> 1 = over（装不下，拒绝）。
 *  **tight 不再驱动任何用户可见提示**（2026-10-01 用户裁定：无损交接不需要「接近上限」
 *  告警 —— 详见 SessionManager.forkToEngineInner 里分割线之后的注释），保留该分级只为
 *  测量口径与将来的消费方。 */
export const SEED_TIGHT_RATIO = 0.6;
/** 目标窗口必须为「引擎自己的开销」预留的比例：种子上行只是首条请求的一部分，
 *  同一窗口还要装系统提示、工具定义、本轮用户消息与模型输出。不留这笔余量，
 *  tier 会在「按窗口算装得下、真实请求 400」的边界上撒谎（真机实测：omp 会话
 *  首回合 ctxUsed 144,457 里，种子只占约 4 万 —— 系统+工具占了大头）。 */
export const SEED_RESERVE_RATIO = 0.25;
/** 引擎内部「丢上下文 → 重播」类路径（resume 静默降级 / contextLost / undo）的
 *  种子字符**硬上限**：这类路径的种子是作为**一条消息**塞给引擎的，超出窗口就
 *  根本发不出去（实测大会话全量种子可达 7,000 万字符）。故此处不以「全量」为
 *  目标，只求「可投递 + 尽量完整」。 */
export const SEED_REPLAY_MAX_CHARS = 600_000;
/** 全量种子的**绝对可投递上限**（与目标窗口无关的硬闸门）：窗口解析不到时
 *  （claude 习得表未命中时）tier 只能是 'unknown'，此时
 *  若没有这条上限，实测 7,754 万字符的种子会原样落 sessions.json、随 meta 广播
 *  给渲染层、并作为一条消息塞给引擎 —— 必然发不出去且仅在成功后才清种子。
 *  取值 = 2 × SEED_REPLAY_MAX_CHARS（现实最大窗口 1M 的两倍余量，超出即无窗口可容）。 */
export const SEED_ABSOLUTE_MAX_CHARS = 1_200_000;
/** Antigravity ACP 单次文本投递上限已在 EngineManifest.handoverSinglePromptLimit 声明（57_600）。 */
/** 字节限帧引擎（如 omp 1MiB）在种子生成阶段预留给 JSON 信封、工作区事实、只读约束、附件注记与用户提问的 UTF-8 字节余量。 */
export const SEED_FRAME_RESERVE_BYTES = 64 * 1024;
/** 「丢上下文 → 重播」的种子预算（字符）：取本会话已知窗口的一半（另一半留给
 *  系统提示/工具定义/本轮消息/输出），夹在 [SEED_MAX_CHARS, SEED_REPLAY_MAX_CHARS]。
 *  窗口未知（引擎从未上报）→ 回落缺省预算 —— 宁可少带，不可发不出去。 */
export function replaySeedBudget(windowTokens: number | undefined): number {
  const byWindow = Math.floor((windowTokens ?? 0) * 0.5);
  return Math.min(SEED_REPLAY_MAX_CHARS, Math.max(SEED_MAX_CHARS, byWindow));
}
/** 单条上限的「无上限」哨兵：budget:'full' 时正文/工具输出/补丁/图片描述一律
 *  不截断（clip 的比较对 Infinity 恒为假，天然走原样返回分支）。 */
const UNCAPPED = Number.POSITIVE_INFINITY;

/** 种子序列化选项。缺省（不传 opts）= SEED_MAX_CHARS 预算 + SEED_RECENT_TURNS 轮
 *  全保真的分层档（存量调用方与存量测试不受影响）。 */
export interface SeedOptions {
  /** 数字 = 字符预算（超预算从最早轮次起整轮省略）；'full' = 全量档：不设上限、
   *  不丢轮次、不做单条截断（信息无损）。 */
  budget?: number | 'full';
  /** 分层档的「最近 N 轮全保真」轮数（更早轮次压缩保留、超预算才整轮省略）。
   *  缺省 SEED_RECENT_TURNS；budget:'full' 时此值不起作用（全部轮次全保真）。
   *  **不是「只带 N 轮」**：本参数不再有任何「整轮丢弃更早轮次」的语义 —— 显式值
   *  也只影响「哪几轮按全保真渲染」，省略仍由预算驱动。 */
  recentTurns?: number;
  /** 正文（提问 / 回答 / 系统行）不做单条上限（SEED_FULL_TEXT_CAP / SEED_OLD_TEXT_CAP
   *  一律不生效）——「正文全留」档专用。注意它**只放开正文**：工具输出仍由
   *  `toolOutputFromIndex` 决定，thinking/turn_end 照旧不入种子。 */
  proseUncapped?: boolean;
  /** 逐条工具输出的**保留起点**（messages 下标，含）：仅该下标及之后的工具卡
   *  渲染输出正文，之前的只留标题行与标记（改动文件/±行数/失败/被中断）。
   *  由 `serializeHistoryFitted` 按预算贪心算出后透传 —— 手写此字段等于手写切点，
   *  除该函数外不应有第二个调用方。 */
  toolOutputFromIndex?: number;
  /** **子代理/任务卡的结果永远保留**：判据取自 codec/subagentCard 的 isSubagentCard
   *  （五引擎单一真源），命中的卡**不受 `toolOutputFromIndex` 切点影响**，输出正文一律
   *  完整渲染。理由：那一行的产出是「另一条会话的结论」，跨引擎续接时最不可再生；
   *  而普通工具输出（命令回显、补丁预览）多数可由磁盘现状与改动标记推回。缺省 false =
   *  存量口径（所有工具输出一视同仁），只有 `serializeHistoryFitted` 会打开它。
   *  注意它**不是**免死金牌：整轮省略与尾部硬截断（正文自身超预算）照旧适用，那种
   *  情形由 SeedStats 的 droppedTurns / truncated 如实披露。 */
  keepSubagentOutputs?: boolean;
}

/** 序列化结果 + 本次口径统计（调用方据此写切换回执/系统公告/运行台账）。 */
export interface SeedStats {
  text: string;
  /** 历史总轮数（含被省略的轮数）。 */
  turns: number;
  /** 因超预算 / 超出最近 N 轮口径而整轮省略的轮数（budget:'full' 恒为 0）。 */
  droppedTurns: number;
  /** 轮内硬截断（保底轮次仍超预算 → 尾部被砍，droppedTurns 不反映它）。
   *  回执/公告据此补充披露，否则「仅带最近 N 轮」会漏报这层损失。 */
  truncated: boolean;
  /** 保留完整输出的工具调用条数 / 只剩标题行（与改动标记）的条数 —— 只数**实际
   *  渲染出来**的轮次（整轮省略的那些不计）。既有档位下 droppedToolOutputs 恒为 0
   *  （输出不算计时它是 0 条）；「正文全留、工具输出按预算回填」档靠这两个数如实
   *  披露丢了什么。 */
  keptToolOutputs: number;
  droppedToolOutputs: number;
  /** 子代理/任务卡的结果条数：`keepSubagentOutputs` 打开时这些结果**全部完整保留**
   *  （不随回填切点丢弃），故本数只随「整轮省略 / 尾部硬截断」变化 —— 数的是**实际
   *  渲染出来**的张数。未打开该档时恒等于「有结果的子代理卡数」，供调用方判断该档
   *  在多大程度上依赖这条规则。 */
  keptSubagentOutputs: number;
  /** `keptToolOutputs` 中由 `content.diff` 合成紧凑 unified diff 的编辑卡条数
   *  （用于双端如实区分「原始完整输出」与「紧凑 diff」，避免「一条不裁」文案失实）。 */
  compactedDiffOutputs: number;
}

interface SeedToolOutput {
  text?: string;
  synthesizedDiff: boolean;
}

/** 文本种子工具输出解析单一真源（`seedLine` / `renderTurn` / `cutoffByGreedy` 共用）：
 *  原始 `content.patch` 优先；缺失时若存在 `content.diff` 则派生紧凑 unified diff
 *  并与 `content.text` 并列保留（不漏 Claude / Kimi / OMP / Pi / DSH 的 `diff + text`）；
 *  再其次回落 `content.text` / `content.command`。 */
function resolveSeedToolOutput(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
  cache?: Map<UnifiedMessage, SeedToolOutput>,
): SeedToolOutput {
  const hit = cache?.get(m);
  if (hit) return hit;
  const parts = toolResultParts(m);
  let res: SeedToolOutput;
  if (parts.patch) {
    const combined =
      parts.text && parts.text !== parts.patch && parts.synthesizedDiff
        ? `${parts.text}\n\n${parts.patch}`
        : parts.patch;
    res = { text: combined, synthesizedDiff: parts.synthesizedDiff };
  } else {
    const fallback = parts.text || m.content?.command?.trim();
    res = { ...(fallback ? { text: fallback } : {}), synthesizedDiff: false };
  }
  cache?.set(m, res);
  return res;
}

function clip(s: string, max: number): string {
  return s.length > max
    ? `${s.slice(0, max)}${L(`…（截断 ${s.length - max} 字）`, `… (truncated ${s.length - max} chars)`)}`
    : s;
}

// estimateSeedTokens 已提取至 `@shared/seedTokens` 并由本模块原样重导出。

/** 原文安全重放时只去掉最后一条失败提问及其错误尾帧，保留此前完整历史。 */
export function dropTailUser(messages: readonly UnifiedMessage[]): UnifiedMessage[] {
  const index = messages.findLastIndex((message) => message.kind === 'user');
  return index < 0 ? [...messages] : messages.slice(0, index);
}

function optionName(options: PermissionOptionView[], id?: string): string {
  // 单一真源：与原生 codec 共用 `./codec/nativeShared.answeredLabel`（契约 202）。
  return answeredLabel(options, id);
}

/** 单条消息 → transcript 片段；null = 不入种子。lastPlanId：只保留最终计划快照。
 *  图片附件一律渲染为路径文本（引擎侧图片内容由多模态通道承载，种子只有文本通道）。 */
function seedLine(
  m: UnifiedMessage,
  full: boolean,
  lastPlanId: string | undefined,
  uncapped = false,
  /** 本条的**工具输出正文**是否保留（缺省 = full）。「正文全留、工具输出按预算
   *  回填」档靠它把两个语义拆开：正文上限看 full/uncapped，工具输出看它。 */
  keepOutput = full,
  unfinishedProgressMaxChars?: number,
  resolvedOutput?: SeedToolOutput,
): string | null {
  switch (m.kind) {
    case 'user': {
      const parsedReturn = parseSessionLinkReturnEnvelope(m.text);
      if (parsedReturn) {
        const cleanReturn = formatSessionLinkReturnPlainText(parsedReturn, {
          prefix: L('跨对话回传: ', 'Returned from '),
        });
        return clip(cleanReturn, uncapped ? UNCAPPED : full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP);
      }
      const extras: string[] = [];
      if (m.attachments?.length) extras.push(`${L('附件: ', 'Attachment: ')}${m.attachments.join(', ')}`);
      if (m.selections?.length)
        extras.push(
          `${L('引用: ', 'Refs: ')}${m.selections
            .map((s) =>
              'termId' in s
                ? `${s.cwd}${L(`（终端 ${s.text.split('\n').length} 行）`, ` (terminal ${s.text.split('\n').length} lines)`)}`
                : 'path' in s
                  ? `${s.path}#L${s.startLine}-${s.endLine}`
                  : s.kind === 'race_artifact'
                    ? `${L('赛马产物: ', 'Race artifact: ')}${s.title}`
                    : `${s.url}${L(`（网页批注${s.selector ? ` ${s.selector}` : ''}${s.instruction ? `：${s.instruction}` : ''}）`, ` (web annotation${s.selector ? ` ${s.selector}` : ''}${s.instruction ? `: ${s.instruction}` : ''})`)}`,
            )
            .join(', ')}`,
        );
      const expandedText = expandSessionLinkDisplayText(m.text, m.sessionLinks);
      const standaloneLinks = filterStandaloneSessionLinks(m.sessionLinks, m.text, expandedText);
      if (standaloneLinks.length > 0) {
        extras.push(
          `${L('引用对话: ', 'Referenced sessions: ')}${standaloneLinks.map((l) => `${l.mode === 'dispatch' ? '⚡' : '📖'} ${l.targetTitle || l.targetSessionId}`).join(', ')}`,
        );
      }
      const userPrefix = L('【用户】', '[User] ');
      const extrasBlock = extras.length
        ? L(`\n（${extras.join('；')}）`, `\n(${extras.join('; ')})`)
        : '';
      return `${userPrefix}${clip(expandedText, uncapped ? UNCAPPED : full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}${extrasBlock}`;
    }
    case 'text':
      return `${L('【助手】', '[Assistant] ')}${clip(m.text, uncapped ? UNCAPPED : full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}`;
    case 'tool_call': {
      if (m.toolKind === 'think' || m.toolKind === 'compact') return null; // 思考/压缩状态卡对续接无工具调用语义
      const marks: string[] = [];
      if (m.locations?.length) marks.push(`@ ${m.locations.join(', ')}`);
      if (m.content?.changeKind) {
        marks.push(
          {
            add: L('新增文件', 'add file'),
            modify: L('修改文件', 'modify file'),
            delete: L('删除文件', 'delete file'),
          }[m.content.changeKind],
        );
      }
      if (m.content?.additions !== undefined || m.content?.deletions !== undefined)
        marks.push(`+${m.content?.additions ?? 0}/-${m.content?.deletions ?? 0}`);
      if (m.content?.matches !== undefined) marks.push(L(`${m.content.matches} 处命中`, `${m.content.matches} match(es)`));
      if (m.content?.exitCode !== undefined && m.content.exitCode !== 0) marks.push(`exit ${m.content.exitCode}`);
      if (m.status === 'failed') marks.push(L('失败', 'failed'));
      else if (m.status === 'canceled') marks.push(L('被中断', 'interrupted'));
      const marksBlock = marks.length ? L(`（${marks.join('，')}）`, ` (${marks.join(', ')})`) : '';
      const rawTitle = m.title ?? '';
      const trimmedTitle = rawTitle.trim();
      const rawToolName = m.toolName?.trim();
      // Antigravity ACP 等引擎常把 toolName 回落成 title（整条命令/路径），避免 `[title] title` 复读。
      const toolLabel = rawToolName && rawToolName !== trimmedTitle ? rawToolName : m.toolKind;
      let line =
        toolLabel && toolLabel.trim() === trimmedTitle
          ? `· [${toolLabel}]${marksBlock}`
          : `· [${toolLabel ?? m.toolKind}] ${rawTitle}${marksBlock}`;
      if (keepOutput) {
        // 统一经 resolveSeedToolOutput：原始 patch 优先，缺 patch 但有 diff 时派生紧凑 unified diff
        //（与 text 并列保留），再其次回落 text / command。
        const out = (resolvedOutput ?? resolveSeedToolOutput(m)).text;
        if (m.content?.receipt === true) {
          // **派发回执 ≠ 结果**：回执卡的 text 是回执文案（`Background task X complete.`
          // 之类），把原文当输出贴进种子会让接续的模型以为「活儿干完且有产出」。与
          // codec 五引擎的守卫同口径（见 codec/subagentCard 的 subagentResultText）：
          // 先如实标注，回执原文附在后面仅供取证。
          const ack = out?.trim();
          line += `\n  ↳ ${L('（派发回执：结果未回传）', '(dispatch receipt: result not returned)')}${ack ? ` ${clip(ack.replace(/\s+/g, ' '), SEED_OLD_TEXT_CAP)}` : ''}`;
        } else if (out?.trim()) {
          line += `\n  ↳ ${clip(out.trim(), uncapped ? UNCAPPED : SEED_TOOL_OUT_CAP).replace(/\n/g, '\n    ')}`;
        }
        const unfinishedProgress = formatUnfinishedSubagentProgress(
          m,
          unfinishedProgressMaxChars !== undefined ? { maxChars: unfinishedProgressMaxChars } : undefined,
        );
        if (unfinishedProgress) {
          line += `\n${unfinishedProgress}`;
        }
      }
      return line;
    }
    case 'plan': {
      if (m.id !== lastPlanId) return null; // 中间态计划被后续快照取代
      const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
      return `${L('【计划】\n', '[Plan]\n')}${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
    }
    case 'permission':
      return `${L('【权限】', '[Permission] ')}${m.title} → ${optionName(m.options, m.answeredOptionId)}`;
    case 'ask_user':
      return `${L('【AI 提问】', '[AI Question] ')}${clip(m.question, uncapped ? UNCAPPED : SEED_OLD_TEXT_CAP)}${L(' → 用户回答: ', ' -> User answer: ')}${m.answeredNote ?? optionName(m.options, m.answeredOptionId)}`;
    case 'error':
      return `${L('【错误】', '[Error] ')}${clip(m.message, uncapped ? UNCAPPED : 300)}`;
    case 'system':
      return `${L('【系统】', '[System] ')}${clip(m.text, uncapped ? UNCAPPED : 300)}`;
    default:
      return null; // thinking / turn_end
  }
}

/** Maximal-fidelity transcript used as engine-switch / fallback-fork / undo context.
 *  图片附件按路径文本渲染（种子只有文本通道）。
 *  opts 见 SeedOptions：缺省 = SEED_MAX_CHARS + SEED_RECENT_TURNS（今天的行为）；
 *  budget:'full' = 全量档（不丢轮次、不做单条截断）。thinking / turn_end 两种
 *  消息任何档位都不入种子（既有取舍：跨模型重放内部推理易被模仿，统计行无信
 *  息量），这是全量档下唯一的「信息不完整」之处，由本注释显式声明。 */
/** 历史重播信封结尾锚点（`historySeed` / `compactionHistory` / `sessionRehome` 共用单一真源）。 */
export const HISTORY_SEED_CLOSER_ZH = '请基于以上上下文回答用户接下来的消息。';
export const HISTORY_SEED_CLOSER_EN = "Please answer the user's next message based on the above context.";

export function serializeHistoryWithStats(
  messages: UnifiedMessage[],
  opts?: SeedOptions,
): SeedStats {
  return serializeHistoryWithStatsInternal(messages, opts);
}

function serializeHistoryWithStatsInternal(
  messages: UnifiedMessage[],
  opts?: SeedOptions,
  sharedToolOutputCache?: Map<UnifiedMessage, SeedToolOutput>,
): SeedStats {
  // fullMode = 全量档（无预算、不丢轮次、单条也放开）。proseUncapped 只放开**单条上限**
  // （正文与保留下来的工具输出都按原文长度），不豁免预算与转轮省略 —— 「正文全留、
  // 工具输出按预算回填」档要的正是这个组合：预算与省略阶梯照旧在，只是不再砍单条。
  const fullMode = opts?.budget === 'full';
  const uncapped = fullMode || opts?.proseUncapped === true;
  // 全量档无上限：下面所有比较对 Infinity 恒为假 = 不省略、不硬截断。
  const budget = fullMode ? UNCAPPED : typeof opts?.budget === 'number' ? opts.budget : SEED_MAX_CHARS;
  // recentTurns 只决定「最近 N 轮按全保真渲染」；**不再有任何整轮丢弃语义**
  //（2026-09-27 用户口径：`{mode:'recent'}` 那套「更早轮次一律省略」已删除 ——
  // 省略只能由预算驱动，且要走 keep-prose 的「正文全留」路径）。
  const requested = opts?.recentTurns;
  const recentTurns = typeof requested === 'number' && Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : SEED_RECENT_TURNS;
  // 按用户提问切轮：一轮 = 一条 user 消息到下一条 user 之前（首轮前的引导消息自成一组）。
  const turns: UnifiedMessage[][] = [];
  let cur: UnifiedMessage[] = [];
  for (const m of messages) {
    if (m.kind === 'user' && cur.length) {
      turns.push(cur);
      cur = [];
    }
    cur.push(m);
  }
  if (cur.length) turns.push(cur);

  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  // 会话概览：全程改动过的文件清单 —— 即使早期轮次被省略，这条关键线索也不丢。
  const edited = new Set<string>();
  for (const m of messages) {
    if (m.kind !== 'tool_call') continue;
    const editish = m.content?.changeKind !== undefined || m.content?.additions !== undefined || m.toolKind === 'edit';
    if (editish) for (const loc of m.locations ?? []) edited.add(loc);
  }

  // 「正文全留、工具输出按预算回填」档：输出保留起点由 serializeHistoryFitted 贪心
  // 算出后透传（缺省 undefined = 逐条是否保留跟 full 走，存量口径不变）。这里只负责
  // 按起点逐条决定；正文仍按 full/uncapped 渲染，两者互不影响。
  const outputFrom = typeof opts?.toolOutputFromIndex === 'number' ? opts.toolOutputFromIndex : undefined;
  const indexOf = outputFrom === undefined ? undefined : new Map(messages.map((m, i) => [m, i] as const));
  // 子代理/任务卡的结果永远保留（见 SeedOptions.keepSubagentOutputs）：命中的卡不进
  // 回填切点的裁剪面。判据用 codec/subagentCard 的 isSubagentCard —— 与五个 codec
  // 「这张卡是不是子代理卡」同源，免得种子认一批、产物认另一批。
  const exemptSubagent = opts?.keepSubagentOutputs === true;
  const unfinishedBudgets = computeUnfinishedSubagentBudgets(messages);

  // 披露计数：只数**实际渲染出来**的轮次（assemble 每次重跑都从 0 起算，被整轮省略的
  // 轮次不会进来）—— 见 SeedStats.keptToolOutputs / droppedToolOutputs / keptSubagentOutputs / compactedDiffOutputs。
  let keptOutputs = 0;
  let strippedOutputs = 0;
  let keptSubagent = 0;
  let compactedDiff = 0;
  const toolOutputCache = sharedToolOutputCache ?? new Map<UnifiedMessage, SeedToolOutput>();

  const renderTurn = (turn: UnifiedMessage[], full: boolean): string =>
    turn
      .map((m) => {
        // byCutoff = 只看回填切点的口径（豁免不计入）；keep = 实际是否渲染输出正文。
        const byCutoff = indexOf ? (indexOf.get(m) ?? 0) >= outputFrom! : full;
        const subagent =
          exemptSubagent && m.kind === 'tool_call' && m.toolKind !== 'think' && m.toolKind !== 'compact' && isSubagentCard(m);
        const keep = byCutoff || subagent;
        const resolvedOut =
          m.kind === 'tool_call' && m.toolKind !== 'think' && m.toolKind !== 'compact'
            ? resolveSeedToolOutput(m, toolOutputCache)
            : undefined;
        if (resolvedOut?.text) {
          if (keep) {
            keptOutputs += 1;
            if (resolvedOut.synthesizedDiff) compactedDiff += 1;
          } else {
            strippedOutputs += 1;
          }
          if (subagent && keep) keptSubagent += 1;
        }
        return seedLine(m, full, lastPlanId, uncapped, keep, unfinishedBudgets.get(m), resolvedOut);
      })
      .filter((l): l is string => l !== null)
      .join('\n');

  // 全量档：recentStart = 0 ⇒ 所有轮次都按 full 渲染（含工具输出/补丁）。
  const recentStart = fullMode ? 0 : Math.max(0, turns.length - recentTurns);
  // 省略**只由预算驱动**（下面的阶梯循环）：2026-09-27 起不再有「按用户选定轮数预先
  // 整轮丢弃」那套语义 —— 那正是被删除的 `{mode:'recent'}` 档，与「最大可能保留信息」
  // 的用户口径冲突。
  let dropped = 0;

  /** 在某省数下真渲一次、只看是否装得下；**把 `dropped` 与三个计数都还原** ——
   *  它是一次探针渲染，不能污染「最终那次渲染才是统计真源」这条约定。 */
  const renderAtFits = (n: number, limit: number): boolean => {
    const prevDropped = dropped;
    const snap: [number, number, number, number] = [keptOutputs, strippedOutputs, keptSubagent, compactedDiff];
    dropped = n;
    const len = assemble().length;
    dropped = prevDropped;
    [keptOutputs, strippedOutputs, keptSubagent, compactedDiff] = snap;
    return len <= limit;
  };

  // 被省略轮次的提问摘要 —— **模板只有这一处**：assemble 拼真串、阶梯模型量长度
  // 都用它，免得「模型算的长度」与「真拼出来的串」各写一份而悄悄漂移。
  const Q_SEP = ' / ';
  const Q_NONE = L('（无提问记录）', '(no questions recorded)');
  /** 每轮被省略时进摘要的那一问（clipped）；无 user 消息的轮次不进摘要。 */
  const questions: (string | null)[] = turns.map((t) => {
    const u = t.find((m) => m.kind === 'user');
    if (!u) return null;
    const clean = formatSessionLinkPlainText(u.text, u.sessionLinks).replace(/\s+/g, ' ').trim();
    return clean ? clip(clean, 60) : null;
  });
  const omissionLine = (n: number, joined: string): string =>
    L(
      `…（最早 ${n} 轮已省略，其间用户问过：${joined}）`,
      `... (${n} earliest turn(s) omitted; user requests during them: ${joined})`,
    );
  const omissionJoined = (n: number): string =>
    questions.slice(0, n).filter((q): q is string => !!q).join(Q_SEP) || Q_NONE;

  const assemble = (): string => {
    seedLadderDiagnostics.assembleCalls += 1;
    // 三个计数**必须一起**归零：超预算时下面的省略阶梯每丢一轮就重跑一次 assemble，
    // 漏重置任何一个都会把同一批卡重复累加（keptSubagent 曾漏在这里 —— 阶梯触发时
    // 「子代理结论 3 条」而文本里只有 1 条，回执/分割线/预检框全跟着虚报）。
    keptOutputs = 0;
    strippedOutputs = 0;
    keptSubagent = 0;
    compactedDiff = 0;
    const parts: string[] = [];
    if (dropped > 0) parts.push(omissionLine(dropped, omissionJoined(dropped))); // 被省略轮次不默默蒸发
    for (let i = dropped; i < turns.length; i++) {
      const body = renderTurn(turns[i]!, i >= recentStart);
      if (body) parts.push(body);
    }
    return parts.join('\n\n');
  };

  /** 阶梯目标（**算术**，不逐轮重渲）：首个使文本 ≤ fitBudget 的省略轮数。
   *
   *  为什么要它：逐轮循环每丢一轮就重渲整段 ⇒ O(轮数²)。实测最坏形状（每轮正文都
   *  超预算）2000 轮 / 12.5M 字符要 9.7s，且它落在**共用路径**上（缺省 40k 档、
   *  replay、undo、export 都走）。
   *
   *  依据（对 assemble 结构的精确刻画，不是估算）：某个 n 下的文本 = 省略行(n) + 各轮
   *  body 以 '\n\n' 拼接（空 body 不入 parts、不计分隔） —— 各轮 body 只与轮号有关
   *  （`full` 判定看 i ≥ recentStart，与 n 无关），故把每轮渲一次拿到长度即可推任意 n。
   *  **先与 dropped0 处真渲出的长度对账**：不符即模型不可信 → 返回 null，调用方退回
   *  逐轮循环（保证正确，只是慢）。取「首个可行 n」而非数学最小 —— 与逐轮循环同语义
   *  （文本对 n 不单调：省略一轮也会往摘要里加字）。 */
  const firstFittingDrop = (baseLen: number): number | null => {
    const bodies: string[] = turns.map((t, i) => renderTurn(t, i >= recentStart)); // 每轮仅此一次
    const suffix: number[] = new Array<number>(bodies.length + 1).fill(0); // 非空 body 长度和
    const nonEmpty: number[] = new Array<number>(bodies.length + 1).fill(0); // 非空 body 条数
    for (let i = bodies.length - 1; i >= 0; i--) {
      const b = bodies[i]!;
      suffix[i] = suffix[i + 1]! + b.length;
      nonEmpty[i] = nonEmpty[i + 1]! + (b ? 1 : 0);
    }
    const partsAt = (n: number): number => (n > 0 ? 1 : 0) + nonEmpty[n]!;
    const totalAt = (n: number, joinedLen: number): number => {
      const parts = partsAt(n);
      if (!parts) return 0;
      return (n > 0 ? omissionLine(n, 'x'.repeat(joinedLen)).length : 0) + suffix[n]! + 2 * (parts - 1);
    };
    let k = 0;
    let sumQ = 0;
    for (let i = 0; i < dropped; i++) {
      const q = questions[i];
      if (q) {
        k += 1;
        sumQ += q.length;
      }
    }
    const joinedLen = (): number => (k > 0 ? sumQ + Q_SEP.length * (k - 1) : Q_NONE.length);
    if (totalAt(dropped, joinedLen()) !== baseLen) return null; // 对账不符：模型不可信
    for (let n = dropped + 1; n <= recentStart; n++) {
      const q = questions[n - 1];
      if (q) {
        k += 1;
        sumQ += q.length;
      }
      if (totalAt(n, joinedLen()) <= fitBudget) return n;
    }
    return recentStart; // 走到头仍装不下：与逐轮循环同终点（随后由截断分支兜底）
  };

  // 信封的固定开销（不含 transcript）：预算判的是**返回的整段文本**，不是光杆正文 ——
  // SEED_MAX_CHARS 的注释写的就是「总预算」，信封与截断前缀必须算在内，否则每次
  // 都在预算之外多带 ~141 字（超窗种子恰好卡在可用窗口边界时，吃掉的正是给系统提示
  // 留的预留）。overview 参与拼接但不随省略变化，故一次性算好。
  const overview = edited.size
    ? `${L('本会话此前已改动的文件（磁盘上即当前状态）：', 'Files modified earlier in this session (current state on disk):')}\n${[...edited].slice(0, 40).join('\n')}\n\n`
    : '';
  const historyOpenText = L(
    '以下是本会话此前的对话与执行历史（可能由另一个 AI 引擎执行），请接续上下文继续工作：',
    'The following is the prior conversation and execution history of this session (possibly executed by another AI engine). Continue working with this context:',
  );
  const historyNoteText = L(
    '历史中的工具调用与文件改动都已真实执行完毕，请勿重复执行；磁盘文件以当前实际内容为准。',
    'All tool calls and file changes in this history have already been executed; do NOT re-run them. The current files on disk are the source of truth.',
  );
  const historyCloseText = L(HISTORY_SEED_CLOSER_ZH, HISTORY_SEED_CLOSER_EN);
  const overhead =
    [
      historyOpenText,
      '<history>',
      '',
      '</history>',
      historyNoteText,
      historyCloseText,
    ].join('\n').length + overview.length;
  const fitBudget = budget - overhead; // 正文自己的可用额度（budget 为 Infinity 时仍是 Infinity）

  let transcript = assemble();
  // 超预算：从最早轮次起整轮省略（最近 N 轮保底不丢）。全量档 budget = Infinity
  // 恒不成立 —— 不省略任何轮次。
  // 先**算术**求目标省数（不逐轮重渲，见 firstFittingDrop），再渲一次并把结果与预算
  // 对账；模型不可信/不符预期就退回下面的逐轮循环 —— 那条路慢但绝对正确，是兜底。
  if (transcript.length > fitBudget && dropped < recentStart) {
    const startDropped = dropped;
    const target = firstFittingDrop(transcript.length);
    if (target !== null && target > startDropped) {
      seedLadderDiagnostics.modelHits += 1;
      dropped = target;
      transcript = assemble();
      // 反向验证（模型偏保守 ⇒ 白省了几轮）：target−1 处真渲应**仍装不下**；装得下就
      // **有界回退**继续往少省的方向退。模型精确时一次都不触发（target 就是首个可行
      // 省数 ⇒ target−1 必然装不下），只在渲染口径漂移时才有代价，且每次多渲的都是
      // 「丢弃后剩下的那段」（≈ 预算大小，与历史总量无关）。单次检查只能挡一轮漂移，
      // 跨越 ≥2 轮的漂移会白省正文 —— 故写成循环而不是 if。
      while (dropped - 1 > startDropped && renderAtFits(dropped - 1, fitBudget)) {
        seedLadderDiagnostics.modelPessimistic += 1;
        dropped -= 1;
      }
      if (dropped !== target) transcript = assemble(); // 退过步才有必要重渲（计数真源=最终那次）
    }
    while (transcript.length > fitBudget && dropped < recentStart) {
      seedLadderDiagnostics.loopFallbacks += 1;
      dropped++;
      transcript = assemble();
    }
  }
  let truncated = false;
  if (transcript.length > fitBudget) {
    // 保底轮次仍超预算（单轮超长工具输出等极端情形）— 尾部硬截断兑底。
    // 全量档不会走到这里（无预算）。截断必须**如实披露**：droppedTurns 只数
    // 「整轮省略」，这条是轮内截断，回执若只报轮数会漏掉这段损失。
    // keep = 正文还能留多少：夹到 0 起，**不写 `slice(-keep)`**（keep=0 时 slice(-0)
    // 等于 slice(0)，会把整段正文原样留下 —— 预算极小时反而最长的那个陷阱）。
    const marker = L('…（更早内容已截断）\n', '... (earlier content truncated)\n');
    const keep = Math.max(0, fitBudget - marker.length);
    transcript = keep > 0 ? `${marker}${transcript.slice(-keep)}` : marker.trimEnd();
    truncated = true;
  }

  const text = [
    historyOpenText,
    '<history>',
    overview + transcript,
    '</history>',
    historyNoteText,
    historyCloseText,
  ].join('\n');

  // turns/droppedTurns 是**历史口径**（含被省略的轮次），供回执与台账披露；
  // 信封文本不计入 seedChars 之外的任何语义。truncated = 轮内硬截断（droppedTurns
  // 不含它），调用方的回执/公告必须一并披露。
  return {
    text,
    turns: turns.length,
    droppedTurns: dropped,
    truncated,
    keptToolOutputs: keptOutputs,
    droppedToolOutputs: strippedOutputs,
    keptSubagentOutputs: keptSubagent,
    compactedDiffOutputs: compactedDiff,
  };
}

/** 缺省档薄封装（存量调用方与测试的唯一入口）：等价于
 *  `serializeHistoryWithStats(messages).text` —— 行为与今天一致。 */
export function serializeHistory(messages: UnifiedMessage[]): string {
  return serializeHistoryWithStats(messages).text;
}

/** 「正文全留、工具输出按预算回填」档的**预算真源**（字符）= 目标窗口扣除引擎自身
 *  开销预留后的可用部分（窗内还要装系统提示、工具定义与模型输出）。窗口未知 →
 *  回落 SEED_MAX_CHARS：不取「窗口一半」那种保守，因为该档只在**窗口已知**（预检
 *  能算出 ratio）时才会被提供给用户 —— 窗口未知时双端**不给这一档**（说明原因后
 *  只剩「取消」），故地板只在「无窗口的自动路径」（cron 降级 / fork）上被用到。
 *
 *  **已知边界**：地板（SEED_MAX_CHARS）优先于「不超过可用窗口」—— `window=50k` 时
 *  预算是 40k 而可用只有 37.5k，理论上这条出路在小窗口上仍可能超窗。现实六个引擎
 *  窗口都 ≥128k（该档又只在 over 档、窗口已知时提供），故保留地板而不夹这一刀：
 *  夹了会让「预算」这个数在双端文案里变得难以解释。 */
/** 「正文全留」档的目标 token 预算真源 = 目标窗口扣除引擎自身开销预留后的可用部分。
 *  窗口未知或极小（可用窗口 ≤ 40k 地板）时回落 SEED_MAX_CHARS。 */
export function handoverSeedTokenBudget(windowTokens: number | undefined): number {
  return !windowTokens || windowTokens <= 0
    ? SEED_MAX_CHARS
    : Math.max(SEED_MAX_CHARS, Math.floor(windowTokens * (1 - SEED_RESERVE_RATIO)));
}

/** 文本种子的物理/协议字符上限（单位恒为字符，绝不按 token 换算）。 */
export function handoverSinglePromptCharLimit(engine?: EngineId): number {
  return (engine ? engineManifest(engine)?.handoverSinglePromptLimit : undefined) ?? SEED_ABSOLUTE_MAX_CHARS;
}

/** 引擎出站单帧的 UTF-8 JSON 字节硬上限（含信封/转义/尾随换行）；未按字节限帧的引擎返回 undefined。 */
export function handoverSinglePromptByteLimit(engine?: EngineId): number | undefined {
  const limit = engine ? engineManifest(engine)?.handoverSinglePromptByteLimit : undefined;
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

/** 一段文本在 JSON 字符串字面量内占用的精确 UTF-8 字节数（不含外层双引号）。 */
export function jsonStringPayloadBytes(text: string): number {
  if (!text) return 0;
  return Math.max(0, Buffer.byteLength(JSON.stringify(text), 'utf8') - 2);
}

/** 文本种子生成阶段的 UTF-8 JSON 字节预算（扣除信封、facts、约束、附件注记与提问余量）。 */
export function handoverSeedByteBudget(engine?: EngineId): number | undefined {
  const limit = handoverSinglePromptByteLimit(engine);
  return limit === undefined ? undefined : Math.max(0, limit - SEED_FRAME_RESERVE_BYTES);
}

/** 「正文全留」档的字符硬上限：窗口未知或落 40k 地板时取 min(SEED_MAX_CHARS, 协议硬限)，
 *  窗口已知且大于地板时取协议/物理硬限（具体字符预算再由内容密度推导）。 */
export function handoverSeedCharLimit(windowTokens: number | undefined, engine?: EngineId): number {
  const protocolLimit = handoverSinglePromptCharLimit(engine);
  const usable = windowTokens && windowTokens > 0 ? Math.floor(windowTokens * (1 - SEED_RESERVE_RATIO)) : 0;
  return usable <= SEED_MAX_CHARS ? Math.min(SEED_MAX_CHARS, protocolLimit) : protocolLimit;
}

/** 「正文全留、工具输出按预算回填」档的**标量预算**（兼容存量调用与单测）：
 *  取目标可用窗口 token 预算与目标引擎单条字符硬限的较小值；按内容密度推导实际字符预算
 *  见 `compactionHistory.fitHandoverHistoryForWindow`。 */
export function handoverSeedBudget(windowTokens: number | undefined, engine?: EngineId): number {
  const base = handoverSeedTokenBudget(windowTokens);
  const limit = engine ? engineManifest(engine)?.handoverSinglePromptLimit : undefined;
  return limit !== undefined ? Math.min(base, limit) : base;
}

/** 全量**文本种子**能否作为一条消息投递（双闸分离，切引擎预检与原生失败回落共用）：
 *   1. 物理/协议闸（单位恒为字符）：`chars <= handoverSinglePromptLimit ?? SEED_ABSOLUTE_MAX_CHARS`；
 *   2. 窗口闸（单位恒为 token，窗口已知时生效）：`estTokens <= windowTokens * (1 - SEED_RESERVE_RATIO)`。
 *  传入文本串时自动按内容密度估算 token；仅传数字时按 1:1 保守上界（或采信显式 `estTokensOverride`）。 */
export function textSeedFits(
  windowTokens: number | undefined,
  seedOrChars: string | number,
  engine?: EngineId,
  estTokensOverride?: number,
): boolean {
  const chars = typeof seedOrChars === 'string' ? seedOrChars.length : seedOrChars;
  const protocolLimit = handoverSinglePromptCharLimit(engine);
  if (chars > protocolLimit) return false;
  if (typeof seedOrChars === 'string') {
    const byteLimit = handoverSeedByteBudget(engine);
    if (byteLimit !== undefined && jsonStringPayloadBytes(seedOrChars) > byteLimit) return false;
  }
  if (windowTokens && windowTokens > 0) {
    const estTokens =
      estTokensOverride ?? (typeof seedOrChars === 'string' ? estimateSeedTokens(seedOrChars) : chars);
    return estTokens <= windowTokens * (1 - SEED_RESERVE_RATIO);
  }
  return true;
}

/** 「正文全留、工具输出按预算回填」档 —— 大历史切引擎的出路（预检 over 档的推荐项）。
 *
 *  口径（与既有档位的关系）：
 *   · **全部轮次都带**：每轮的提问与回答正文、每一条工具调用行（工具名 + 标题 +
 *     改动标记 / 失败 / 被中断 / ±行数）都在 —— 「聊过什么、做过什么」不丢；
 *   · **只把工具输出正文**（命令输出 / 补丁预览 / 子代理产出）按 `budgetChars` 从最新
 *     往回保留，更早的那些只剩上面那一行 —— 丢的是「那一步的原文」；
 *   · **子代理/任务卡的结果永远保留**（用户口径，见 SeedOptions.keepSubagentOutputs）：
 *     那一行产出是「另一条会话的结论」，跨引擎续接时最不可再生，故不受切点裁剪；
 *   · 切点**自动**：见下。
 *
 *  切点算法（**贪心 + 自校**，见 `cutoffByGreedy`）：切点只会落在「某条工具调用的
 *  输出被计入 / 不计入」之间，而每条输出的贡献**恰好等于它自己那一段文本**（正文与
 *  标题行不随切点变），所以能一次性算出全部候选起点对应的长度，从最早往回丢到刚好装下
 *  —— 与二分找**同一个**最小可行起点，但只需 1 次地板量尺 + 1 次真渲染，而不是
 *  log2(N) 次全量序列化（70M 字符级历史实测 4s → 约 1s，且不再阻塞主进程）。
 *  仍以**真渲染**为准：算出的起点会再真渲染一次并与预测长度逐字符对账，不符就退回
 *  二分（`fittedByBinarySearch`）—— 预测只是省算力的手段，**口径真源永远是渲染本身**。
 *  若固定成本（正文本身）已超预算，起点退化为「一条输出都不带」，此时才回落到既有
 *  阶梯：先从最早整轮省略（droppedTurns）、仍超则尾部硬截断（truncated），两者都由
 *  SeedStats 如实回报。
 *
 *  为什么单开函数而不是给调用方开选项：**预检框显示的取舍必须与实际生成的种子同源**，
 *  两处各算一次等于允许两个数字漂移。 */
export function serializeHistoryFitted(
  messages: UnifiedMessage[],
  budgetChars: number,
): SeedStats {
  const toolOutputCache = new Map<UnifiedMessage, SeedToolOutput>();
  // 量尺与产出**同一个开关**（keepSubagentOutputs:true 两处都开）：子代理输出豁免切点，
  // 若只在产出侧打开，量出的长度就不含这批豁免 → 切点偏晚、真种子超预算。
  const sizeAt = (k: number): number =>
    serializeHistoryWithStatsInternal(
      messages,
      { budget: 'full', toolOutputFromIndex: k, keepSubagentOutputs: true },
      toolOutputCache,
    ).text.length;
  // **地板必须是实测渲染量**（不是估算）：`lo === messages.length` 那一支不自校，
  // 它成立全靠「floor 是真渲染量的 + delta ≥ 0 ⇒ floor > 预算时丢光是唯一可行解」。
  // 若哪天把这里换成估算/近似量尺，那条分支立刻失效。
  const floor = sizeAt(messages.length); // 地板：只带正文 + 标题行 + 子代理输出（豁免恒在）
  seedFittedDiagnostics.floorMeasurements += 1;
  const cut = cutoffByGreedy(messages, budgetChars, floor, toolOutputCache);
  const fitted = renderFitted(messages, budgetChars, cut.lo, toolOutputCache);
  // 自校：预测与实际不符 → 退回二分。判据不能只比长度：预测偏低时真渲染会溢出并被
  // 尾部硬截断，而截断后的**长度恰好等于预算**（见预算口径），于是「预测 = 预算」与
  // 「真值 = 预算」长度相等而内容不同 —— 只比长度就漏过去了（结果是多留一张卡并白截
  // 一段）。`lo < n` 时预测若正确则该档不可能截断，故 truncated 为真即证明预测有偏。
  // 两条判据都只在**渲染口径漂移**时触发，正常路径永不发生；留着是因为预检框的数字要当承诺用。
  if (cut.lo < messages.length && (fitted.truncated || fitted.text.length !== cut.predicted)) {
    seedFittedDiagnostics.binaryFallbacks += 1;
    return fittedByBinarySearch(messages, budgetChars, toolOutputCache);
  }
  seedFittedDiagnostics.greedyHits += 1;
  return fitted;
}

/** **诊断计数（只读，不参与任何行为）**：单测用它核实「贪心 + 自校」这条快路径真的被
 *  走到，而不是每次都退化去兜底二分 —— 兜底**正确但慢**，只看返回的文本分辨不出来
 *  （正是「优化悄悄失效而测试全绿」的那类）。 */
export const seedFittedDiagnostics = { floorMeasurements: 0, greedyHits: 0, binaryFallbacks: 0 };

/** 整轮省略阶梯的诊断计数（同上，只读）：`assembleCalls` 是**渲染整段的次数** ——
 *  逐轮循环每丢一轮就重渲一次，修好后一位数就够（模型命中 + 两侧验证 + 收尾）。
 *  用例据它钉住「阶梯不再逐轮重渲」，否则「优化悄悄失效」在文本上完全看不出来。 */
export const seedLadderDiagnostics = { assembleCalls: 0, modelHits: 0, modelPessimistic: 0, loopFallbacks: 0 };

/** 按起点真渲染（预检与 fork 共用的唯一产出面）。 */
function renderFitted(
  messages: UnifiedMessage[],
  budgetChars: number,
  lo: number,
  toolOutputCache?: Map<UnifiedMessage, SeedToolOutput>,
): SeedStats {
  return serializeHistoryWithStatsInternal(
    messages,
    {
      budget: budgetChars,
      proseUncapped: true,
      toolOutputFromIndex: lo,
      keepSubagentOutputs: true,
    },
    toolOutputCache,
  );
}

/** 二分切点（原实现，逐字保留）：长度对起点单调不增，收敛到**最小可行起点**。
 *  只在贪心自校不符时作兜底 —— 它用真文本量，逻辑最直白，代价是 log2(N) 次全量序列化。
 *  hi 侧不是「零输出」而是**只带子代理输出**（豁免项恒在）：连它都超预算时收敛到
 *  hi = messages.length，由既有阶梯（整轮省略 → 尾部硬截断）兜底并如实披露。 */
function fittedByBinarySearch(
  messages: UnifiedMessage[],
  budgetChars: number,
  toolOutputCache?: Map<UnifiedMessage, SeedToolOutput>,
): SeedStats {
  const sizeAt = (k: number): number =>
    serializeHistoryWithStatsInternal(
      messages,
      { budget: 'full', toolOutputFromIndex: k, keepSubagentOutputs: true },
      toolOutputCache,
    ).text.length;
  let lo = 0;
  let hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sizeAt(mid) <= budgetChars) hi = mid;
    else lo = mid + 1;
  }
  return renderFitted(messages, budgetChars, lo, toolOutputCache);
}

/** 贪心求切点：返回最小可行起点 `lo` 与该起点下的**预测**总长度。
 *
 *  依据（对当前渲染结构的精确刻画，不是估算）：
 *   · 一条工具调用的行文本 = 「标题行」+（保留输出时再追加输出块），而**输出块只由它
 *     自己那段内容决定**（`seedLine` 的同一次调用、只差 keepOutput 一个开关）；
 *   · 行与行、轮与轮之间的分隔符与切点无关。
 *  于是 total(lo) = 地板 + Σ{下标 ≥ lo 且不豁免的卡} 该卡输出块长度，逐条**从最早往
 *  回丢**到刚好 ≤ 预算，即得最小可行起点（与二分同解）。
 *
 *  代价：每条候选卡两次 `seedLine`（只渲染它自己那一段），不再反复整份序列化。
 *  注意它**只提供切点与预测值**，最终文本一律由 `renderFitted` 真渲染产出。 */
function cutoffByGreedy(
  messages: UnifiedMessage[],
  budgetChars: number,
  floor: number,
  sharedToolOutputCache?: Map<UnifiedMessage, SeedToolOutput>,
): { lo: number; predicted: number } {
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;
  const unfinishedBudgets = computeUnfinishedSubagentBudgets(messages);
  const toolOutputCache = sharedToolOutputCache ?? new Map<UnifiedMessage, SeedToolOutput>();
  const droppable: { index: number; delta: number }[] = [];
  messages.forEach((m, index) => {
    if (m.kind !== 'tool_call' || m.toolKind === 'think' || m.toolKind === 'compact') return;
    const resolvedOut = resolveSeedToolOutput(m, toolOutputCache);
    const hasOut = typeof resolvedOut.text === 'string' && resolvedOut.text.length > 0;
    const progressCap = unfinishedBudgets.get(m);
    // 候选面必须与**渲染**逐条对齐：派发回执卡即使一个字都没有 `content.text`，只要
    // `receipt === true` 就会渲染一行「（派发回执：结果未回传）」（真实形状：
    // detached 回执卡 = { progress, receipt: true, bgTracking }）。
    // 只按「有 text」筛会漏掉它的差额 → 预测偏低（自校能兜住，但白付一次兜底）。
    if (
      !hasOut &&
      m.content?.receipt !== true &&
      !formatUnfinishedSubagentProgress(m, progressCap !== undefined ? { maxChars: progressCap } : undefined)
    ) {
      return;
    }
    if (isSubagentCard(m)) return; // 豁免项恒在，不进裁剪面（见 keepSubagentOutputs）
    // `full` 只影响 keepOutput 的缺省值与正文上限；后者被 uncapped=true 覆盖，前者此处
    // 显式给出 —— 故这条差值对 full 的取值不敏感（若将来不再成立，自校会兜住）。
    const withOut = seedLine(m, true, lastPlanId, true, true, progressCap, resolvedOut);
    const withoutOut = seedLine(m, true, lastPlanId, true, false, progressCap, resolvedOut);
    if (withOut === null || withoutOut === null) return;
    droppable.push({ index, delta: withOut.length - withoutOut.length });
  });
  let kept = droppable.reduce((sum, c) => sum + c.delta, 0);
  let lo = 0;
  if (floor + kept > budgetChars) {
    // 从最早的那条开始丢，第一次装下处即最小可行起点（再往后的起点只会更宽松）。
    lo = messages.length;
    for (const c of droppable) {
      kept -= c.delta;
      if (floor + kept <= budgetChars) {
        lo = c.index + 1;
        break;
      }
    }
  }
  // 预测值取**从 lo 起实际保留的那些卡**，含豁免项（它们始终在场），与真渲染对账用。
  const predicted =
    floor +
    droppable.filter((c) => c.index >= lo).reduce((sum, c) => sum + c.delta, 0);
  return { lo, predicted };
}
