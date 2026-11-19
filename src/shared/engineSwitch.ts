/**
 * engineSwitch — 切换引擎分割线与交接详情纯逻辑（双端复用）。
 *
 * 规范：
 * 1. 聊天流中的引擎切换分割线只展示精炼的单行标题（如「⇄ 已切换引擎 Codex → Claude Code · 正文全留」），
 *    消除超长统计文本在窄屏手机端撑破视口横向溢出的缺陷；
 * 2. 详细的交接数据（保留轮数、裁切的工具输出数、tokens 等）收敛入 ⓘ 图标弹层（桌面 Tip / 手机轻弹层），
 *    消除正文流中重复刷屏的第二条系统小作文；
 * 3. 兼容老会话消息：历史未结构化携带 detail 的长分割线文本，由 parseEngineSwitchDivider 自动智能
 *    自愈拆分出简短 title 与 detail，老会话亦能开箱即用享受 ⓘ 图标与防溢出保护。
 */

import type { EngineSwitchHandoverMode, EngineSwitchPlan } from './types';

/**
 * 全量档是否**必须**被窗口闸门拒绝 —— 「预检放行 ⟺ 主进程放行」的唯一判据。
 *
 * 与 `EngineSwitchPlan.tier` 的分工：`tier` 是**测量**（cron 据此降级/失败），本函数是
 * **交互出口**。原生交接可用时，只有当「切过去之后用户确实有路可救」才允许无提示地
 * 切过去，由目标会话输入框上方的超窗行条（契约 272）引导自救：
 *   1. `plan.estTokens > plan.window`（行条必现，`(0.75W, W]` 预留带不现行条故仍拦）；
 *   2. 且至少具备一条行条自救出路：目标引擎支持超窗分片压缩（`overflowCompactable`，
 *      如 omp），或目标引擎目录/已学窗口中存在比 `estTokens` 更大的可用模型（`maxModelWindow > estTokens`）。
 * 两条出路都不具备时（例如 dsh 最大 1M、历史 1.8M 且 `/compact` 不分片），静默放行
 * 会把用户关进「继续发包 400、点压缩也 400、也没有更大模型可换」的死锁，故必须拦截
 * 并交由双端「正文全留」决策框承接。
 *
 * 非原生档语义完全不变：全量文本种子装不下 → 拒绝，由双端「正文全留」框承接。
 */
export function fullHandoverBlocked(
  plan:
    | Pick<EngineSwitchPlan, 'tier' | 'nativeCapable' | 'window' | 'estTokens' | 'overflowCompactable' | 'maxModelWindow'>
    | null
    | undefined,
  mode: EngineSwitchHandoverMode = 'full',
): boolean {
  if (!plan || mode !== 'full' || plan.tier !== 'over') return false;
  if (plan.nativeCapable !== true) return true;
  // 预留带 `(0.75W, W]`：切过去行条不现，仍交「正文全留」框。
  if (!(plan.window != null && plan.window > 0 && plan.estTokens > plan.window)) return true;
  // 真超模型窗口 `> W`：必须有超窗可压缩或更大窗口可用模型之一，才可放行给行条兜底。
  if (plan.overflowCompactable === true) return false;
  if (plan.maxModelWindow != null && plan.maxModelWindow > plan.estTokens) return false;
  return true;
}

/** 全量档是否走原生交接（文件级 encode 或协议级延迟注入）。
 *  判据 = 预检 `nativeCapable`（已含 codec + available() + 有历史 + 有目标模型）
 *  再叠加 fork 侧才成立的项。**刻意不看 tier**：HEAD 的 `tier !== 'over'` 会让原生
 *  超窗档回落文本种子，而那条路必撞文本种子可投递闸门。 */
export function useNativeHandover(
  plan: Pick<EngineSwitchPlan, 'nativeCapable'>,
  opts: { mode: EngineSwitchHandoverMode; hasHistory: boolean },
): boolean {
  return opts.mode === 'full' && plan.nativeCapable === true && opts.hasHistory;
}

export interface EngineSwitchDividerView {
  /** 是否为引擎切换分割线消息（text 以 ⇄ 开头）。 */
  isSwitch: boolean;
  /** 紧凑单行居中标题（如「⇄ 已切换引擎 Codex → Claude Code · 正文全留」）。 */
  title: string;
  /** 详细交接说明（点击或悬停 ⓘ 查看；若无更多说明则为 undefined）。 */
  detail?: string;
}
export type EngineSwitchDividerMode = 'keep-prose' | 'full' | 'native' | 'pending-inject';

/** 格式化分割线紧凑标题。 */
export function formatEngineSwitchTitle(
  srcLabel: string,
  targetLabel: string,
  mode: EngineSwitchDividerMode,
  lang: 'zh' | 'en' = 'zh',
): string {
  if (lang === 'en') {
    const modeLabel =
      mode === 'keep-prose'
        ? 'keep prose'
        : mode === 'native'
          ? 'native handover'
          : mode === 'pending-inject'
            ? 'native injection'
            : 'full handover';
    return `⇄ Engine switched ${srcLabel} → ${targetLabel} · ${modeLabel}`;
  }
  const modeLabel =
    mode === 'keep-prose'
      ? '正文全留'
      : mode === 'native'
        ? '原生交接'
        : mode === 'pending-inject'
          ? '原生注入'
          : '全量交接';
  return `⇄ 已切换引擎 ${srcLabel} → ${targetLabel} · ${modeLabel}`;
}

export interface EngineSwitchDetailParams {
  mode: EngineSwitchDividerMode;
  lang?: 'zh' | 'en';
  /** 实带轮数。 */
  turns?: number;
  /** 正文被整轮省略的轮数。 */
  droppedTurns?: number;
  /** 实际或估算**字符数**（1 字符≈1 token 的保守上界，不是真实 token）。 */
  chars?: number;
  /** keep-prose 保留的工具输出数。 */
  keptToolOutputs?: number;
  /** keep-prose 丢弃/精简的早期工具输出数。 */
  droppedToolOutputs?: number;
  /** keep-prose 保留的子代理任务卡数。 */
  keptSubagents?: number;
  /** 是否有尾部硬截断。 */
  truncated?: boolean;
  /** 原生交接的补充细节（如格式精简情况）。 */
  nativeDetail?: string;
  /** 仅 `pending-inject` 有意义：协议级注入**已结算**（真账回填）。false/缺省 =
   *  仍在等待目标引擎会话建立后注入 —— 同一件事的两种时态，文字必须不同
   *  （「待注入」与「已完成 N 轮」并存会让 ⓘ 弹层自相矛盾）。 */
  completed?: boolean;
}

/** 格式化交接详细说明正文（供 ⓘ 弹层展示）。 */
export function formatEngineSwitchDetail(params: EngineSwitchDetailParams): string {
  const {
    mode,
    lang = 'zh',
    turns = 0,
    droppedTurns = 0,
    chars,
    keptToolOutputs,
    droppedToolOutputs = 0,
    keptSubagents = 0,
    truncated = false,
    nativeDetail,
    completed = false,
  } = params;

  if (lang === 'en') {
    if (mode === 'keep-prose') {
      const prose =
        droppedTurns > 0
          ? `The prose alone exceeded the target window, so the earliest ${droppedTurns} turns were omitted whole (${turns} turns carried).`
          : `Every one of the ${turns} turns of questions and answers is present.`;
      const tools =
        droppedToolOutputs > 0
          ? `To stay within the target window, the earliest ${droppedToolOutputs} tool outputs kept only their headline and change marks (command line, touched files, ±lines still preserved)${
              keptToolOutputs !== undefined ? `; the latest ${keptToolOutputs} tool outputs were kept in full` : ''
            }.`
          : 'Every tool output was carried.';
      const sub = keptSubagents > 0 ? ` ${keptSubagents} subagent/task results were exempt from cutoff and kept in full.` : '';
      const trunc = truncated ? ' Note: the tail of the carried content was also truncated.' : '';
      return `Mode: Keep all prose.\n• ${prose}\n• ${tools}${sub}${trunc}\n• The original conversation is kept intact and you can switch back anytime.`;
    }

    if (mode === 'native') {
      const detail = nativeDetail ? ` (${nativeDetail})` : '';
      return `Mode: Native transcript handover.\n• Carried ${turns} turns${detail}, natively parsed and resumed by the target engine.\n• Highest fidelity; the original conversation is kept intact.`;
    }

    if (mode === 'pending-inject') {
      if (!completed) {
        return `Mode: Native injection.\n• Native injection will run once the target engine session exists.\n• History will resume upon verification, or safely fall back to a text seed.`;
      }
      const detail = nativeDetail ? ` (${nativeDetail})` : '';
      return `Mode: Native injection.\n• Injection completed: carried ${turns} turns${detail}, resumed natively by the target engine.\n• The original conversation is kept intact and you can switch back anytime.`;
    }

    // full handover
    const tok = chars ? ` (≈${chars.toLocaleString()} characters; conservative 1 char ≈ 1 token)` : '';
    const dropped = droppedTurns > 0 ? ` Earliest ${droppedTurns} turns omitted due to window limit.` : '';
    const trunc = truncated ? ' Carried content was tail-truncated.' : '';
    return `Mode: Full handover.\n• Carried ${turns} turns${tok}.${dropped}${trunc}\n• The original conversation is kept intact and you can switch back anytime.`;
  }

  // zh
  if (mode === 'keep-prose') {
    const prose =
      droppedTurns > 0
        ? `正文本身超出目标窗口，最早 ${droppedTurns} 轮整轮省略（实带 ${turns} 轮）。`
        : `全部 ${turns} 轮的提问与回答都在场。`;
    const tools =
      droppedToolOutputs > 0
        ? `为避免超出目标窗口，较早的 ${droppedToolOutputs} 条工具输出只保留了标题行与改动标记（命令行、改动文件、±行数均在）${
            keptToolOutputs !== undefined ? `，最近 ${keptToolOutputs} 条完整保留` : ''
          }。`
        : '全部工具输出完整带入。';
    const sub = keptSubagents > 0 ? ` 子代理/任务卡结论 ${keptSubagents} 条全留不受裁剪。` : '';
    const trunc = truncated ? ' 另外带过来的部分尾部还有硬截断。' : '';
    return `本次为「正文全留」交接：\n• ${prose}\n• ${tools}${sub}${trunc}\n• 原会话完整保留，可随时回切或改用其他档位重切。`;
  }

  if (mode === 'native') {
    const detail = nativeDetail ? `（${nativeDetail}）` : '';
    return `本次为「原生会话」交接：\n• 成功交接 ${turns} 轮${detail}，由目标引擎原生解析并接续历史。\n• 结构保真度最高；原会话完整保留，可随时回切。`;
  }

  if (mode === 'pending-inject') {
    if (!completed) {
      return `本次为「原生待注入」交接：\n• 待目标引擎会话建立后执行原生注入接续。\n• 注入成功将直接接续历史；若未通过将安全回落为文本种子。`;
    }
    const detail = nativeDetail ? `（${nativeDetail}）` : '';
    return `本次为「原生注入」交接：\n• 已完成原生注入：成功交接 ${turns} 轮${detail}，历史由目标引擎原生接续。\n• 原会话完整保留，可随时回切。`;
  }

  // full handover
  const tok = chars ? ` ≈${chars.toLocaleString()} 字符（按 1 字符≈1 token 保守估算）` : '';
  const dropped = droppedTurns > 0 ? ` 较早 ${droppedTurns} 轮因超出窗口未随行。` : '';
  const trunc = truncated ? ' 带过来的部分存在尾部截断。' : '';
  return `本次为「全量交接」：\n• 完整交接 ${turns} 轮${tok}。${dropped}${trunc}\n• 原会话完整保留，可随时回切。`;
}

/** 预定义模式关键词匹配列表（用于从老文本中提取模式名）。 */
const KNOWN_MODES: Array<{ pattern: RegExp; modeZh: string; modeEn: string }> = [
  { pattern: /正文全留|all prose kept|keep prose/i, modeZh: '正文全留', modeEn: 'keep prose' },
  { pattern: /全量交接|full handover/i, modeZh: '全量交接', modeEn: 'full handover' },
  { pattern: /原生交接|native transcript handover|native handover/i, modeZh: '原生交接', modeEn: 'native handover' },
  { pattern: /原生注入|native injection/i, modeZh: '原生注入', modeEn: 'native injection' },
];

/**
 * 解析系统消息为切换引擎分割线视图。
 *
 * 核心特性：
 * - 拥有显式 detail 时直接原样透传并使用传入的紧凑 title；
 * - 面对老版本未包含 detail 的长文本时，自动提取前缀与模式短标作为紧凑 title，
 *   并将详细统计文本分离为 detail，使老记录在双端亦能呈现 ⓘ 详情并免于撑破视口。
 */
export function parseEngineSwitchDivider(msg: { text: string; detail?: string }): EngineSwitchDividerView {
  const text = msg.text.trim();
  if (!text.startsWith('⇄')) {
    return { isSwitch: false, title: text };
  }

  // 1. 如果已有结构化 detail 字段，直接以原 text 作为 title
  if (msg.detail && msg.detail.trim().length > 0) {
    return {
      isSwitch: true,
      title: text,
      detail: msg.detail.trim(),
    };
  }

  // 2. 没有 detail，分析 text 是否属于老版本包含丰富统计的长分割线
  // 经典结构：`⇄ 已切换引擎 From → To · 模式说明 统计数据` 或 `⇄ Engine switched From → To · Mode Details`
  const dotIndex = text.indexOf(' · ');
  if (dotIndex > 0) {
    const prefix = text.slice(0, dotIndex).trim(); // 如 `⇄ 已切换引擎 Codex → Claude Code`
    const rest = text.slice(dotIndex + 3).trim(); // 如 `正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）`

    // 检查 rest 是否命中了已知模式名
    for (const m of KNOWN_MODES) {
      if (m.pattern.test(rest)) {
        const isZh = /已切换引擎/.test(prefix);
        const modeLabel = isZh ? m.modeZh : m.modeEn;
        const compactTitle = `${prefix} · ${modeLabel}`;

        // 如果 rest 长度明显大于模式短标，说明包含了明细数字说明
        if (rest.length > modeLabel.length) {
          return {
            isSwitch: true,
            title: compactTitle,
            detail: rest,
          };
        }

        // rest 正好就是精炼模式名
        return {
          isSwitch: true,
          title: compactTitle,
        };
      }
    }

    // 未命中已知模式但存在中间点分隔，且后半段较长（> 15 字符），提炼前半段
    if (rest.length > 15) {
      return {
        isSwitch: true,
        title: prefix,
        detail: rest,
      };
    }
  }

  // 兜底：原文本作为标题，无详情
  return {
    isSwitch: true,
    title: text,
  };
}

export interface SystemNoteView {
  text: string;
  detail?: string;
}

const LEGACY_DOWNGRADE_ZH_PREFIX = '未能恢复自己的会话记录，已按新会话继续';
const LEGACY_DOWNGRADE_ZH_MARKER = '，并把本地历史重播为上下文：';
const LEGACY_DOWNGRADE_EN_PREFIX = 'could not restore its own session; continuing in a fresh one';
const LEGACY_DOWNGRADE_EN_MARKER = ' with local history replayed as context:';

/**
 * 普通左对齐系统公告视图解析（契约 310 同族渐进式披露）：
 * - 新记录自带结构化 `detail` 时原样透传；
 * - 历史无 `detail` 的多行上下文重播长文自动提炼单行主标题，把统计账目拆入 `detail` 供双端 ⓘ 展示。
 */
export function parseSystemNoteView(msg: { text: string; detail?: string }): SystemNoteView {
  const detail = msg.detail?.trim();
  if (detail) {
    return { text: msg.text, detail };
  }
  const text = msg.text.trim();
  const zhMarkerAt = text.startsWith('⚠ ') && text.includes(LEGACY_DOWNGRADE_ZH_PREFIX)
    ? text.indexOf(LEGACY_DOWNGRADE_ZH_MARKER)
    : -1;
  if (zhMarkerAt > 0) {
    const rest = text.slice(zhMarkerAt + LEGACY_DOWNGRADE_ZH_MARKER.length).trim();
    const turnsMatch = /^(\d+\/\d+\s*轮)完整带上/.exec(rest);
    const trimmed = /只留标题行|只保留提问清单|尾部截断/.test(rest);
    const suffix = turnsMatch
      ? `（${turnsMatch[1]}历史已重播${trimmed ? ' · 早期上下文已精简' : ''}）`
      : '';
    return {
      text: `${text.slice(0, zhMarkerAt)}${suffix}`,
      detail: `本地历史已重播为新会话上下文：\n• ${rest}`,
    };
  }
  const enMarkerAt = text.startsWith('⚠ ') && text.includes(LEGACY_DOWNGRADE_EN_PREFIX)
    ? text.indexOf(LEGACY_DOWNGRADE_EN_MARKER)
    : -1;
  if (enMarkerAt > 0) {
    const rest = text.slice(enMarkerAt + LEGACY_DOWNGRADE_EN_MARKER.length).trim();
    const turnsMatch = /^(\d+\/\d+\s*turns) carried in full/.exec(rest);
    const trimmed = /kept only as headlines|reduced to their question list|tail truncation/.test(rest);
    const suffix = turnsMatch
      ? ` (${turnsMatch[1]} replayed${trimmed ? ' · early context trimmed' : ''})`
      : '';
    return {
      text: `${text.slice(0, enMarkerAt)}${suffix}`,
      detail: `Local history was replayed as context in a fresh session:\n• ${rest}`,
    };
  }
  return { text: msg.text };
}
