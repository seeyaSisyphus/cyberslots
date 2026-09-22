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
 * 图片增强：历史 user 消息里的图片附件在纯文本种子通道无法原样带过去。
 * 调用方（SessionManager）在序列化前用 transcribeHistoryImages 把白名单
 * 图片批量转写为文字描述，经 imageDescs 参数注入 —— user 行渲染为
 * 【图片 N（文件名，已由视觉模型转写）】描述 块（成功）或
 * 【图片 N（文件名，转写失败）】原因（失败）；未命中/未转写的图片维持
 * 旧行为：只渲染 `附件: path` 路径文本（信息不丢，零网络请求）。
 *
 * 档位（SeedOptions，切引擎交接用）：budget:'full' = 全量（不丢轮次、不做单条
 * 截断，缺省交接档）；recentTurns:N = 只带最近 N 轮（用户显式选定的有损档，
 * 更早轮次整轮省略 + 提问摘要行）。不传 opts = 今天的行为（40k 预算 + 6 轮）。
 */

import { DEFAULT_ENGINE_SWITCH_RECENT_TURNS, type PermissionOptionView, type UnifiedMessage } from '@shared/types';
import type { HistoryImageOutcome } from './visionBridge';

export const SEED_MAX_CHARS = 40_000; // 总预算（≈ 1–2 万 token，六引擎窗口均 ≥128k）
export const SEED_RECENT_TURNS = 6; // 最近 N 轮全保真（含工具输出/补丁预览）
export const SEED_FULL_TEXT_CAP = 6_000; // 全保真轮次单条正文上限
export const SEED_TOOL_OUT_CAP = 700; // 工具输出/补丁预览上限（仅全保真轮次）
export const SEED_OLD_TEXT_CAP = 500; // 压缩轮次正文截断
/** 历史图片转写描述单条上限（超出截断；描述已由视觉模型产出，正文保真
 *  优先于完整转存 —— 压缩轮次与全保真轮次同限，防单张长描述撑爆预算）。 */
export const SEED_IMAGE_DESC_CAP = 1_200;

/** 切引擎 tier 阈值真源（见 EngineSwitchPlan）：**可用窗口**占比 ≤ 此值 = ok；
 *  (阈值, 1] = tight（切得成但要提示压缩）；> 1 = over（装不下，拒绝）。 */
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
 *  （antigravity 恒不报窗口、claude 习得表未命中）tier 只能是 'unknown'，此时
 *  若没有这条上限，实测 7,754 万字符的种子会原样落 sessions.json、随 meta 广播
 *  给渲染层、并作为一条消息塞给引擎 —— 必然发不出去且仅在成功后才清种子。
 *  取值 = 2 × SEED_REPLAY_MAX_CHARS（现实最大窗口 1M 的两倍余量，超出即无窗口可容）。 */
export const SEED_ABSOLUTE_MAX_CHARS = 1_200_000;
/** 「丢上下文 → 重播」的种子预算（字符）：取本会话已知窗口的一半（另一半留给
 *  系统提示/工具定义/本轮消息/输出），夹在 [SEED_MAX_CHARS, SEED_REPLAY_MAX_CHARS]。
 *  窗口未知（引擎从未上报）→ 回落缺省预算 —— 宁可少带，不可发不出去。 */
export function replaySeedBudget(windowTokens: number | undefined): number {
  const byWindow = Math.floor((windowTokens ?? 0) * 0.5);
  return Math.min(SEED_REPLAY_MAX_CHARS, Math.max(SEED_MAX_CHARS, byWindow));
}
/** cron auto 档降级 / 预检决策框「只带最近 N 轮」的缺省轮数 —— 单一真源在
 *  @shared/types（引擎与双端共用），这里 re-export 防两处各写一个 6。 */
export const SEED_AUTO_RECENT_TURNS = DEFAULT_ENGINE_SWITCH_RECENT_TURNS;

/** 单条上限的「无上限」哨兵：budget:'full' 时正文/工具输出/补丁/图片描述一律
 *  不截断（clip 的比较对 Infinity 恒为假，天然走原样返回分支）。 */
const UNCAPPED = Number.POSITIVE_INFINITY;

/** 种子序列化选项。缺省（不传 opts）= 今天的行为：SEED_MAX_CHARS 预算 +
 *  SEED_RECENT_TURNS 轮全保真 —— 存量调用方与存量测试不受影响。 */
export interface SeedOptions {
  /** 数字 = 字符预算（超预算从最早轮次起整轮省略）；'full' = 全量档：不设上限、
   *  不丢轮次、不做单条截断（信息无损，切引擎的缺省交接口径）。 */
  budget?: number | 'full';
  /** 最近 N 轮全保真（更早轮次整轮省略 + 提问摘要行）。缺省 SEED_RECENT_TURNS；
   *  budget:'full' 时此值不起作用（全部轮次全保真）。 */
  recentTurns?: number;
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
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…（截断 ${s.length - max} 字）` : s;
}

/** 字符数 → 上行 token 的**粗略估计**（按 1 token/字符）。
 *  **不是严格上界，只用于闸门**：中英混排实际约 0.5–0.7 token/字符（英文/代码
 *  偏 0.25），按 1:1 估对英文明显高估（可能把「其实装得下」的历史误判为 tight/over，
 *  由用户决策、不造成损失），对极端生僻中文/长 base64 也可能低估 —— 故 tier 判据
 *  另留 SEED_RESERVE_RATIO 的余量，不给「精确」承诺。 */
export function estimateSeedTokens(chars: number): number {
  return chars;
}

function optionName(options: PermissionOptionView[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

/** 单条消息 → transcript 片段；null = 不入种子。lastPlanId：只保留最终计划快照。
 *  imageDescs：path → 转写结果（来自 transcribeHistoryImages）；命中则把图片
 *  渲染为描述块而非路径文本。 */
function seedLine(
  m: UnifiedMessage,
  full: boolean,
  lastPlanId: string | undefined,
  imageDescs?: ReadonlyMap<string, HistoryImageOutcome>,
  uncapped = false,
): string | null {
  switch (m.kind) {
    case 'user': {
      const extras: string[] = [];
      if (m.attachments?.length) {
        const imageBlocks: string[] = [];
        const plain: string[] = [];
        for (const path of m.attachments) {
          const desc = imageDescs?.get(path);
          if (desc) {
            const name = path.split(/[\\/]/).pop() || path;
            imageBlocks.push(
              desc.ok
                ? `【图片 ${imageBlocks.length + 1}（${name}，已由视觉模型转写）】\n${clip(desc.text ?? '', uncapped ? UNCAPPED : SEED_IMAGE_DESC_CAP)}`
                : `【图片 ${imageBlocks.length + 1}（${name}，转写失败）】${desc.error ?? '未知错误'}`,
            );
          } else {
            plain.push(path);
          }
        }
        if (imageBlocks.length) extras.push(`图片转写:\n${imageBlocks.join('\n\n')}`);
        if (plain.length) extras.push(`附件: ${plain.join(', ')}`);
      }
      if (m.selections?.length)
        extras.push(
          `引用: ${m.selections
            .map((s) => ('termId' in s ? `${s.cwd}（终端 ${s.text.split('\n').length} 行）` : 'path' in s ? `${s.path}#L${s.startLine}-${s.endLine}` : `${s.url}（网页批注）`))
            .join(', ')}`,
        );
      return `【用户】${clip(m.text, uncapped ? UNCAPPED : full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}${extras.length ? `\n（${extras.join('；')}）` : ''}`;
    }
    case 'text':
      return `【助手】${clip(m.text, uncapped ? UNCAPPED : full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}`;
    case 'tool_call': {
      if (m.toolKind === 'think') return null; // 思考类工具对续接无信息量
      const marks: string[] = [];
      if (m.locations?.length) marks.push(`@ ${m.locations.join(', ')}`);
      if (m.content?.changeKind) marks.push({ add: '新增文件', modify: '修改文件', delete: '删除文件' }[m.content.changeKind]);
      if (m.content?.additions !== undefined || m.content?.deletions !== undefined)
        marks.push(`+${m.content?.additions ?? 0}/-${m.content?.deletions ?? 0}`);
      if (m.content?.matches !== undefined) marks.push(`${m.content.matches} 处命中`);
      if (m.content?.exitCode !== undefined && m.content.exitCode !== 0) marks.push(`exit ${m.content.exitCode}`);
      if (m.status === 'failed') marks.push('失败');
      else if (m.status === 'canceled') marks.push('被中断');
      let line = `· [${m.toolName ?? m.toolKind}] ${m.title}${marks.length ? `（${marks.join('，')}）` : ''}`;
      if (full) {
        // 补丁优于输出预览（编辑类工具的 patch 信息密度更高）；命令卡在结果到达前
        // 只有 command（如 dsh 的参数文本），补它作兜底，别让种子丢这一段。
        const out = m.content?.patch ?? m.content?.text ?? m.content?.command;
        if (out?.trim()) line += `\n  ↳ ${clip(out.trim(), uncapped ? UNCAPPED : SEED_TOOL_OUT_CAP).replace(/\n/g, '\n    ')}`;
      }
      return line;
    }
    case 'plan': {
      if (m.id !== lastPlanId) return null; // 中间态计划被后续快照取代
      const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
      return `【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
    }
    case 'permission':
      return `【权限】${m.title} → ${optionName(m.options, m.answeredOptionId)}`;
    case 'ask_user':
      return `【AI 提问】${clip(m.question, uncapped ? UNCAPPED : SEED_OLD_TEXT_CAP)} → 用户回答: ${m.answeredNote ?? optionName(m.options, m.answeredOptionId)}`;
    case 'error':
      return `【错误】${clip(m.message, uncapped ? UNCAPPED : 300)}`;
    case 'system':
      return `【系统】${clip(m.text, uncapped ? UNCAPPED : 300)}`;
    default:
      return null; // thinking / turn_end
  }
}

/** Maximal-fidelity transcript used as engine-switch / fallback-fork / undo context.
 *  imageDescs：历史图片的转写结果（见 transcribeHistoryImages），可选 ——
 *  缺省/未命中时图片按路径文本渲染（零网络请求的旧行为）。
 *  opts 见 SeedOptions：缺省 = SEED_MAX_CHARS + SEED_RECENT_TURNS（今天的行为）；
 *  budget:'full' = 全量档（不丢轮次、不做单条截断）。thinking / turn_end 两种
 *  消息任何档位都不入种子（既有取舍：跨模型重放内部推理易被模仿，统计行无信
 *  息量），这是全量档下唯一的「信息不完整」之处，由本注释显式声明。 */
export function serializeHistoryWithStats(
  messages: UnifiedMessage[],
  imageDescs?: ReadonlyMap<string, HistoryImageOutcome>,
  opts?: SeedOptions,
): SeedStats {
  const uncapped = opts?.budget === 'full';
  // 全量档无上限：下面所有比较对 Infinity 恒为假 = 不省略、不硬截断。
  const budget = uncapped ? UNCAPPED : typeof opts?.budget === 'number' ? opts.budget : SEED_MAX_CHARS;
  // recentTurns 显式给出 = 用户选定的「只带最近 N 轮」有损档：更早轮次一律
  // 整轮省略（留提问摘要行）。不指定 = 今天的缺省口径：最近 6 轮全保真、更早
  // 轮次压缩保留，仅超预算才从最早起整轮省略 —— 缺省路径行为与存量完全一致。
  const requested = opts?.recentTurns;
  const explicitRecent = typeof requested === 'number' && Number.isFinite(requested);
  // 显式值夹到 ≥1（0 轮交接等于什么都不带，只可能是调用方笔误）。
  const recentTurns = explicitRecent ? Math.max(1, Math.floor(requested as number)) : SEED_RECENT_TURNS;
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

  const renderTurn = (turn: UnifiedMessage[], full: boolean): string =>
    turn
      .map((m) => seedLine(m, full, lastPlanId, imageDescs, uncapped))
      .filter((l): l is string => l !== null)
      .join('\n');

  // 全量档：recentStart = 0 ⇒ 所有轮次都按 full 渲染（含工具输出/补丁）。
  const recentStart = uncapped ? 0 : Math.max(0, turns.length - recentTurns);
  // 显式 recentN 档从「最近 N 轮」起带：更早轮次直接整轮省略（这就是用户选定
  // 的有损口径）；缺省档不预先省略，交给下面的预算循环决定（今天的口径）。
  let dropped = explicitRecent && !uncapped ? recentStart : 0;
  const assemble = (): string => {
    const parts: string[] = [];
    if (dropped > 0) {
      // 被省略轮次不默默蒸发 —— 留提问摘要行，新引擎至少知道聊过什么。
      const qs = turns
        .slice(0, dropped)
        .map((t) => t.find((m) => m.kind === 'user'))
        .filter((m): m is Extract<UnifiedMessage, { kind: 'user' }> => !!m)
        .map((m) => clip(m.text.replace(/\s+/g, ' '), 60));
      parts.push(`…（最早 ${dropped} 轮已省略，其间用户问过：${qs.join(' / ') || '（无提问记录）'}）`);
    }
    for (let i = dropped; i < turns.length; i++) {
      const body = renderTurn(turns[i]!, i >= recentStart);
      if (body) parts.push(body);
    }
    return parts.join('\n\n');
  };

  let transcript = assemble();
  // 超预算：从最早轮次起整轮省略（最近 N 轮保底不丢）。全量档 budget = Infinity
  // 恒不成立 —— 不省略任何轮次。
  while (transcript.length > budget && dropped < recentStart) {
    dropped++;
    transcript = assemble();
  }
  let truncated = false;
  if (transcript.length > budget) {
    // 保底轮次仍超预算（单轮超长工具输出等极端情形）— 尾部硬截断兑底。
    // 全量档不会走到这里（无预算）。截断必须**如实披露**：droppedTurns 只数
    // 「整轮省略」，这条是轮内截断，回执若只报轮数会漏掉这段损失。
    transcript = `…（更早内容已截断）\n${transcript.slice(-budget)}`;
    truncated = true;
  }

  const overview = edited.size
    ? `本会话此前已改动的文件（磁盘上即当前状态）：\n${[...edited].slice(0, 40).join('\n')}\n\n`
    : '';

  const text = [
    '以下是本会话此前的对话与执行历史（可能由另一个 AI 引擎执行），请接续上下文继续工作：',
    '<history>',
    overview + transcript,
    '</history>',
    '历史中的工具调用与文件改动都已真实执行完毕，请勿重复执行；磁盘文件以当前实际内容为准。',
    '请基于以上上下文回答用户接下来的消息。',
  ].join('\n');

  // turns/droppedTurns 是**历史口径**（含被省略的轮次），供回执与台账披露；
  // 信封文本不计入 seedChars 之外的任何语义。truncated = 轮内硬截断（droppedTurns
  // 不含它），调用方的回执/公告必须一并披露。
  return { text, turns: turns.length, droppedTurns: dropped, truncated };
}

/** 缺省档薄封装（存量调用方与测试的唯一入口）：等价于
 *  `serializeHistoryWithStats(messages, imageDescs).text` —— 行为与今天一致。 */
export function serializeHistory(
  messages: UnifiedMessage[],
  imageDescs?: ReadonlyMap<string, HistoryImageOutcome>,
): string {
  return serializeHistoryWithStats(messages, imageDescs).text;
}
