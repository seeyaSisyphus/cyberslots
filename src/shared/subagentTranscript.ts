/**
 * subagentTranscript — 子代理过程流 → 对话消息流的纯函数转换（双端唯一真源）。
 *
 * 背景：子代理（task 工具）在卡里原本只有一行进度 + 一串摘要事件，看不到它
 * 自己干了什么。各引擎其实都把子代理的完整过程流（思考/正文/工具入参/工具
 * 结果）发给了我们，只是被压成了一行 —— 这里把 SubagentTranscriptEntry[]
 * 还原成 UnifiedMessage / RemoteMessage 共有的最小形状，交给既有的
 * `@shared/turnFold`（buildStream / foldFinishedTurns）走主对话同一条渲染管线。
 *
 * 两条关键约定：
 *  ① **整段子代理运行 = 一个 turn**。折叠粒度对齐主对话（一回合一行
 *     `Worked for`）：子代理进行中不封 turn_end（保持展开、实时可见），
 *     终态时封口，整段过程折成一行可展开摘要。逐 step 切段会折出 N 行
 *     `Worked for` 噪声，故不采用。
 *  ② tool_call 与 tool_result 通过 toolCallId **配对成同一张工具卡**（就地
 *     回填输出并落终态），与主对话工具卡的刷新同形；配不上时单独成卡，
 *     绝不静默丢内容。
 *
 * `seq` 不参与分组，只作**条目身份**：chatStore.mergeSubagentTranscript 以它为
 * 键合并增量（同 seq 复用 = 同一条目在累加/更新），避免适配层每次重发整段转录。
 *
 * 本文件只依赖 shared 内部纯逻辑（守门脚本 R2 强制），不触 react / DOM / node。
 */

import type { SubagentTranscriptEntry } from './types';
import { isEngineBookkeepingText, isFenceOnlyText } from './mdFence';
import { ompToolKind, ompToolTarget } from './ompTool';
import { extractSubagentEditMeta, isEditLikeTool, isStrReplaceViewCommand, type SubagentEditMetadata } from './subagentEditExtract';
import { cutText, cutTail } from './text';

/** 派发任务书在转录消息流里的固定 id（契约 189：双端子代理转录把 taskPrompt
 *  作为首条 user 角色消息注入时使用；渲染层按此把它摘出尾部窗口、恒定置顶）。
 *  **双端唯一真源**：桌面 `SubagentTranscript` 与移动端 `buildMobileTranscriptItems`
 *  都从这里取，禁止两端各写一份字面量。 */
export const SUBAGENT_PROMPT_ID = 'st-prompt';

/** 转录还原出的最小消息形状 —— UnifiedMessage / RemoteMessage 的共有子集。
 *  刻意不引入二者任一类型：shared 不允许反向依赖端内消息类型，而两端消息
 *  形状也并非逐字段同构（远端多了 imageCount 等投影字段）。
 *
 *  `kind: 'user'` 用于端内渲染层在流首注入任务书气泡（id: `SUBAGENT_PROMPT_ID`），
 *  也用于 `buildTranscriptMessages` 遇到转录条目中的 `kind: 'user'` 跨波次续跑边界时
 *  切分回合（`extractStructuredOutputResult` 据此阻断旧波次结果泄漏）。 */
export interface TranscriptMessage {
  id: string;
  turnId: number;
  kind: 'text' | 'thinking' | 'tool_call' | 'turn_end' | 'user' | 'notice';
  text?: string;
  streaming?: boolean;
  createdAt: number;
  /** kind='tool_call'。 */
  toolCallId?: string;
  title?: string;
  toolName?: string;
  toolKind?: string;
  status?: string;
  locations?: string[];
  content?: {
    text?: string;
    input?: string;
    diff?: { path: string; oldText?: string; newText?: string };
    patch?: string;
    changeKind?: 'add' | 'modify' | 'delete';
    additions?: number;
    deletions?: number;
  };
  /** kind='notice'：子代理自身压缩/告警的系统行级别（渲染层着色；缺省 info）。 */
  noticeLevel?: 'info' | 'warning' | 'error';
}

function mergeToolContent(
  prevContent: TranscriptMessage['content'] | undefined,
  text: string | undefined,
  meta: SubagentEditMetadata,
  keepTextBox = false,
  input?: string,
): TranscriptMessage['content'] | undefined {
  const diff = meta.diff ?? prevContent?.diff;
  const patch = meta.patch ?? prevContent?.patch;
  const changeKind = meta.changeKind ?? prevContent?.changeKind;
  const additions = meta.additions ?? prevContent?.additions;
  const deletions = meta.deletions ?? prevContent?.deletions;
  const nextText = text !== undefined ? text : prevContent?.text;
  const nextInput = input !== undefined ? input : prevContent?.input;
  if (
    !keepTextBox &&
    nextText === undefined &&
    nextInput === undefined &&
    diff === undefined &&
    patch === undefined &&
    changeKind === undefined &&
    additions === undefined &&
    deletions === undefined
  ) {
    return undefined;
  }
  return {
    ...(keepTextBox ? { text: nextText } : nextText !== undefined ? { text: nextText } : {}),
    ...(nextInput !== undefined ? { input: nextInput } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(patch !== undefined ? { patch } : {}),
    ...(changeKind !== undefined ? { changeKind } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
  };
}

function mergeEditLocations(
  e: Pick<SubagentTranscriptEntry, 'locations'>,
  meta: SubagentEditMetadata,
  prevLocations: string[] | undefined,
): string[] | undefined {
  // tool_result 只补了单个 diff / 单路径时（含 pickStructuredEditPayload 从 diff.path 合成的 locations），
  // 不得覆盖前序多文件 locations（如 multi-file apply_patch）。
  if (meta.locations && prevLocations && prevLocations.length > meta.locations.length && meta.patch === undefined) {
    return prevLocations;
  }
  if (e.locations?.length && meta.locations?.length) return meta.locations;
  const hasAuthoritative = meta.diff !== undefined || meta.patch !== undefined;
  return (hasAuthoritative ? meta.locations : undefined) ?? prevLocations ?? meta.locations;
}

function normalizeEditTranscriptKind(
  kind: string,
  toolName: string | undefined,
  input: string | undefined,
  diff: SubagentEditMetadata['diff'],
  patch: string | undefined,
): string {
  if (isStrReplaceViewCommand(toolName, input)) return 'read';
  if (kind === 'write') return 'edit';
  if (kind === 'other' && isEditLikeTool({ toolKind: kind, toolName, input, diff, patch })) {
    return 'edit';
  }
  return kind;
}

/** `buildTranscriptMessages` 的产物：转录条目还原出的消息形状（含跨波次续跑 `kind: 'user'` 边界，
 *  `extractStructuredOutputResult` 据此隔离上一波次的结构化输出）。 */
export type TranscriptEntryMessage = TranscriptMessage & {
  kind: 'user' | 'text' | 'thinking' | 'tool_call' | 'turn_end' | 'notice';
};

/** 工具卡标题显示上限（对象位，超长入参不进标题）。**显示层**刀口，不在数据层。 */
const TITLE_MAX = 80;

/**
 * 超长文本按「头 + … + 尾」截断。
 *
 * ⚠ **已无生产消费方**（2026-09-23 数据层全量去截断后，仓内调用点清零）。
 * 刻意保留函数本体而非删除：它是**显示层**将来做折叠/预览时唯一该复用的实现
 * （禁重复实现共享件）；**新代码若要用它，只能用在显示层**，绝不可再把它接回
 * 数据层（落库 IR / 手机下行投影 / 交接种子）。
 */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${cutText(text, head)}…${cutTail(text, tail)}`;
}

/**
 * ## 显示层窗口刀口（**双端同一真源**）
 *
 * 2026-09-23 数据层整体去截断后（条目环 400→2000、单条正文**无尺寸上限**，见下方
 * 留痕），把整段过程流一次性挂进 DOM 的代价从「有界」变成「无界」—— 收缩动作落在
 * **显示层尾部窗口**：`SUBAGENT_TRANSCRIPT_WINDOW` 下沉到本文件作唯一真源，两端
 * import（守门测试与 `engineParity` 的 `deny.local-transcript-window` 规则共同钉住
 * 「不许再各自写一遍」）。
 *
 * ⚠ 这是**渲染层**刀口，不是数据刀口：窗口只决定「此刻挂进 DOM 哪些条目」。
 * 单条长正文不再默认折叠（与主对话一致，直接平铺正文，过程由 `Worked for` 折叠）。
 * **绝不可**由此反推去裁剪落库 IR / 手机下行投影 / 交接种子 —— 那正是 2026-09-23
 * 删掉的那批截断。
 */

/**
 * 尾部窗口步长（条目数）。取 120 的依据：单条流项在卡内约 20~80px，120 条约 2~4 屏，
 * 足够覆盖「往回翻一眼刚才干了什么」的常用操作；再往前由用户按同一粒度逐次放出。
 * 条目环上限 2000 意味着不窗口化时一张卡展开就是 2000 项（每项背后是工具卡或
 * markdown 子树）一次性挂载。
 */
export const SUBAGENT_TRANSCRIPT_WINDOW = 120;

/**
 * 尾部窗口起点（**双端唯一实现**）。
 *
 * 语义：窗口起点，不是「已多放的条数」。`anchor == null` → 跟住尾部
 * （`total - step`，且不为负）；用户点过「显示更早」后 `anchor` 是**窗口起点**，
 * 取 `min(anchor, total - step)` 并钳到非负。
 *
 * 为什么必须存起点而不是条数：子代理还在跑时新条目不断追加，存条数会让窗口整体
 * 右移 —— 刚放出来的历史又被推回不可见，看起来就像「展开进度被重置了」；存起点
 * 则原地不动，放出来的就一直在（`SubagentTranscript.window.test.tsx` /
 * 移动端 `SubagentTranscript.test.tsx` 的「追加不右移」用例锁死该语义）。
 *
 * 两端渲染层（桌面 `TailWindowed`、手机 `useTailWindow`）**只许调用本函数**，
 * 不得各自再写一遍 `Math.max/Math.min` 组合 —— 一端改钳位而另一端不知道正是
 * 这条算法此前分叉的形态。
 */
export function tailWindowStart(
  total: number,
  anchor: number | null,
  step: number = SUBAGENT_TRANSCRIPT_WINDOW,
): number {
  const tailStart = Math.max(0, total - step);
  if (anchor == null) return tailStart;
  return Math.max(0, Math.min(anchor, tailStart));
}

/**
 * 执行过程轮询的零推进退避阶梯（ms）：**双端唯一真源**（桌面 ExecTranscriptModalHost
 * 与移动端 TurnParts 的转录轮询共用）。常态 3s；拉取结果尾 seq 不再前进时逐级放慢。
 */
export const TRANSCRIPT_STALL_BACKOFF_MS = [3_000, 10_000, 30_000] as const;

/**
 * 连续零推进的停表阈值。防的兜底路径：引擎侧子会话已死（后台 run 期间 server 崩溃，
 * 无 turn.ended / run-end 收口）→ 卡恒 in_progress、成员恒 running、拉取恒
 * unavailable —— 终态判据永不满足，轮询若无退避则无上界。连续 10 次零推进
 * （约 4 分钟：10s + 30s×8）后停表，重开执行过程即重试（与拉取异常不续排同款出口）。
 */
export const TRANSCRIPT_STALL_LIMIT = 10;

/** 零推进计数 → 下次拉取延迟（计数 0 = 常态 3s；超出阶梯后稳定在末档）。 */
export function transcriptPollDelayMs(stall: number): number {
  // 钳到 [0, 末档] → 下标必命中；`!` 据此消除 noUncheckedIndexedAccess 的 undefined 分支。
  const i = Math.min(Math.max(0, stall), TRANSCRIPT_STALL_BACKOFF_MS.length - 1);
  return TRANSCRIPT_STALL_BACKOFF_MS[i]!;
}

/**
 * 短摘要阈值（字符数）：**低于**此长度的摘要走「精确相等」判据，不再用包含。
 *
 * 取值本身**不敏感**（真实冗余源是引擎侧截断副本，恒 ~2000/4000 字，远超此值）；
 * 它只负责把「标题式短摘要」切到更严的口径 —— 短串的包含关系过弱（`"完成"` ⊂
 * `"任务完成。其余见上文。"`），会把一条与结论无关的过程性陈述当成结论抑制掉。
 * 真机 26 张短摘要里包含口径命中 0，收紧不损失任何覆盖。
 */
export const SUMMARY_SHORT_CHARS = 40;

/**
 * 判据只需要「一条转录条目」的最小形状 —— 刻意不写死 `SubagentTranscriptEntry`：
 * 手机端的 `RemoteTranscriptEntry` 是它的同构投影，但 `kind` 是宽化的 `string`
 * （见 `mobile/src/rpc/protocol.ts`），两端各自的本体类型都不必为此改宽或强转。
 */
export interface TranscriptEntryLike {
  kind: string;
  text?: string;
}

/**
 * 剥壳后核心内容落在「末条可见气泡」中的最小字符占比（见 `isSummaryRedundantByTranscript`）。
 * 末条气泡在 `foldFinishedTurns` 下恒不被折进 `Worked for`；若大部分摘要在更早
 * 被折叠的气泡里，仍保留摘要段以免屏幕上只剩折叠行。真实跨气泡命中实测最低 0.86，
 * 九成在 0.99 以上，取 0.8。
 */
const SUMMARY_VISIBLE_MIN = 0.8;

const KIMI_HEAD_RE = /^agent_id:[^\n]*\n(?:[a-z_]+:[^\n]*\n)*\n?\[summary\]\n/;
const KIMI_STATUS_RE = /\nstatus:\s*([^\n]*)/;
const KIMI_TAIL_RE = /\n+resume_hint:[^\n]*$/;
const HANDBACK_HEAD_RE = /^\s*\[Subagent hand-back\][^\n]*\n/;
const HARNESS_HEAD_RE = /^\s*\[harness: subagent output matched[^\n]*\]\n/;
const CLAUDE_AGENTID_TAIL_RE = /\n*agentId: \S+ \(use SendMessage[^\n]*\)\s*$/;
const USAGE_TAIL_RE = /\n*<usage>[\s\S]*?<\/usage>\s*$/;
const ELLIPSIS_TAIL_RE = /(?:…|\.\.\.)\s*$/;

/** 归一化对比文本：NFC + 还原 harness 对 `<` 的中和转义 + 去空白。 */
function normalizeSummaryCompare(text: string): string {
  return text.normalize('NFC').replace(/<\\/g, '<').replace(/\s+/g, '');
}

/**
 * 剥离白名单外壳（引擎中立，仅按固定文本形态识别）。
 * 返回 `null` 表示外壳携带不可丢弃的语义（非 completed 状态，或卡上无 stats 时的
 * `<usage>` 尾注），调用方必须保留摘要段。
 */
function stripSubagentEnvelopes(raw: string, statsPresent: boolean): string | null {
  let t = raw.replace(/\r\n/g, '\n');

  for (let changed = true; changed;) {
    changed = false;
    const handback = HANDBACK_HEAD_RE.exec(t);
    if (handback) {
      t = t.slice(handback[0].length);
      changed = true;
      continue;
    }
    const harness = HARNESS_HEAD_RE.exec(t);
    if (harness) {
      t = t.slice(harness[0].length);
      changed = true;
      continue;
    }
    const kimi = KIMI_HEAD_RE.exec(t);
    if (kimi) {
      const status = KIMI_STATUS_RE.exec(`\n${kimi[0]}`)?.[1]?.trim();
      if (status !== 'completed') return null;
      t = t.slice(kimi[0].length);
      changed = true;
    }
  }

  for (let changed = true; changed;) {
    changed = false;
    if (KIMI_TAIL_RE.test(t)) {
      t = t.replace(KIMI_TAIL_RE, '');
      changed = true;
    }
    if (USAGE_TAIL_RE.test(t)) {
      if (!statsPresent) return null;
      t = t.replace(USAGE_TAIL_RE, '');
      changed = true;
    }
    if (CLAUDE_AGENTID_TAIL_RE.test(t)) {
      t = t.replace(CLAUDE_AGENTID_TAIL_RE, '');
      changed = true;
    }
  }

  return t.trim();
}

/** 按 `buildTranscriptMessages` + `buildStream` 同口径提取全部可见正文气泡。 */
function collectVisibleTextBubbles(entries: readonly TranscriptEntryLike[]): string[] {
  const bubbles: string[] = [];
  let parts: string[] | undefined;
  const flush = (): void => {
    if (!parts) return;
    const joined = parts.join('').trim();
    parts = undefined;
    if (joined && !isFenceOnlyText(joined) && !isEngineBookkeepingText(joined)) {
      bubbles.push(joined);
    }
  };
  for (const e of entries) {
    if (e.kind === 'text') {
      const clean = stripToolCallArgEcho(e.text ?? '');
      if (!clean.trim()) continue;
      (parts ??= []).push(clean);
    } else {
      flush();
    }
  }
  flush();
  return bubbles;
}

function matchesTranscriptBubbles(
  candidate: string,
  last: string,
  normLast: string,
  normAll: string,
  lastStart: number,
): boolean {
  const normCand = normalizeSummaryCompare(candidate);
  if (!normCand) return false;

  if (normCand.length < SUMMARY_SHORT_CHARS) {
    // 短摘要：精确相等，或逐段（空行分隔）相等 —— 一卡多回合的末回合产出同文时去重。
    return (
      normLast === normCand ||
      last.split(/\r?\n\s*\r?\n/).some((seg) => normalizeSummaryCompare(seg) === normCand)
    );
  }

  const idx = normAll.lastIndexOf(normCand);
  if (idx < 0) return false;
  const overlap = Math.max(0, Math.min(idx + normCand.length, normAll.length) - Math.max(idx, lastStart));
  return overlap / normCand.length >= SUMMARY_VISIBLE_MIN;
}

/**
 * 「结果摘要」是否已被上方转录正文覆盖（**双端唯一真源**）—— 覆盖则卡尾不再渲染
 * 摘要段，消除同一份文本被渲染两遍。
 *
 * 判据（引擎中立，仅按文本形态与可见占比裁定）：
 *  ① 摘要 trim 后为空或无转录 → false。
 *  ② 按 `buildTranscriptMessages` + `buildStream` 同口径合并相邻 text（剥除旧 omp
 *     tool-arg echo，跳过围栏碎片 / 引擎记账信封），取全部可见正文气泡与末条气泡
 *     （末条气泡在 `foldFinishedTurns` 下恒不被折进 `Worked for`）。
 *  ③ 原串直判 + 白名单信封剥离（kimi `agent_id…[summary]`/`resume_hint:` 仅
 *     `status: completed` 时剥、`[Subagent hand-back]`、`[harness: …]`、`agentId:`、
 *     `<usage>` 仅 `statsPresent=true` 时剥、尾截断 `…`/`...`）+ 去空白/NFC/去 `<\` 归一。
 *  ④ 短摘要（归一后 `< SUMMARY_SHORT_CHARS`）只认末气泡整段或空行分段精确相等；
 *     长摘要要求全文落入可见气泡拼接串内，且至少 `SUMMARY_VISIBLE_MIN`（80%）落在
 *     末气泡里（否则内容主要在 `Worked for` 折叠区，必须保留摘要段）。
 *
 * 典型不命中（必须保留摘要段）：无转录卡、非 completed 状态信封、缺 `stats` 时的
 * `<usage>`、错误包装（如 `Agent terminated early…`）、摘要尾段超出末气泡、内容主要在折叠区。
 */
export function isSummaryRedundantByTranscript(
  summary: string | undefined,
  entries: readonly TranscriptEntryLike[] | undefined,
  opts?: { statsPresent?: boolean },
): boolean {
  const raw = (summary ?? '').trim();
  if (!raw || !entries?.length) return false;

  const bubbles = collectVisibleTextBubbles(entries);
  if (!bubbles.length) return false;

  const last = bubbles[bubbles.length - 1]!;
  const normLast = normalizeSummaryCompare(last);
  const normAll = bubbles.map(normalizeSummaryCompare).join('');
  const lastStart = normAll.length - normLast.length;

  // 先判原串：若未剥壳的原串已完整落在末气泡，即使带 `<usage>` 也已在屏幕上完整可见。
  if (matchesTranscriptBubbles(raw, last, normLast, normAll, lastStart)) return true;

  const stripped = stripSubagentEnvelopes(raw, opts?.statsPresent === true);
  if (stripped === null) return false;
  if (stripped !== raw && matchesTranscriptBubbles(stripped, last, normLast, normAll, lastStart)) {
    return true;
  }

  if (ELLIPSIS_TAIL_RE.test(stripped)) {
    const noEllipsis = stripped.replace(ELLIPSIS_TAIL_RE, '').trim();
    if (normalizeSummaryCompare(noEllipsis).length >= SUMMARY_SHORT_CHARS) {
      return matchesTranscriptBubbles(noEllipsis, last, normLast, normAll, lastStart);
    }
  }

  return false;
}

/**
 * 「这张回执卡的文案还要不要呈现」—— **双端唯一真源**（桌面 / 手机卡面 + 两处放大视图共用）。
 *
 * 判据一句话：**卡上已有派发任务书时，回执文案是纯冗余，不呈现**。
 *
 * 依据（2026-10-07 用户裁定「如果能获取到任务书，那么就不需要显示派发回执了」+ 五引擎逐格核查）：
 *   · 任务书回答「派它去干什么」，回执回答「引擎收下了」；而「已受理」这件事在卡面上
 *     **本来就有更准的承载** —— `background` 标 + 在途进度行 + 卡头星环动效。多出来的
 *     那行只重复一次「已派发」，代价是 dsh 那类**未改写**的引擎会把裸 childId
 *     （`started subagent 3f2a…`）直接摆上卡面（本仓口径：严禁向用户暴露裸任务 ID）。
 *     真机取证（2026-10-07 全库 1085 张 receipt 卡）：**54 张命中**本判据 —— 41 omp `task`
 *     / 6 dsh `subagent_fork` / 4 dsh `subagent` / 3 kimi `Agent`；其中 dsh 样本的 `text`
 *     逐字就是 `started subagent <uuid>`（如 `12fb5f09` 三张，任务书 2059/2756/2720 字）。
 *   · 分档**按数据而非按引擎**（同一引擎两种形态都存在，故判据只看卡上的字段）：
 *     带任务书 → 隐藏（dsh / opencode / kimi KAP / omp task）；
 *     拿不到任务书 → 保留（claude 后台 **Bash** 命令卡：`toolInputContent` 对 Bash 不捕获；
 *     部分引擎：任务文本经 `content.text` 承载而非 `taskPrompt`）—— 回执文案是它们
 *     **唯一**交代去向的地方，信息不丢。
 *     注：kimi 并非恒带任务书（真机早期 33 张 `keys=[text,receipt]` 无任务书 → 落「保留」档）；
 *     omp 单发 task 的回执帧本身不带任务书，靠**同一 toolCallId 浅合并**与开卡帧凑齐。
 *
 * 刻意**只作用于呈现层**：`content.receipt` 标记本身、以及 codec / historySeed 那套
 * 「回执 ≠ 结果」守卫（`codec/subagentCard` 的 `subagentResultText`）一律不动 ——
 * 标记是**数据层语义**（这段文字不是产物），喂给下游模型时仍须如实标注，删了就退回
 * 「回执冒充结果」的旧缺陷（契约 363 / 282）。
 * ⚠ 已知存量缺口（本次**未**引入、也**未**修复，如实留痕）：真机存在 `receipt` 已翻 `false`
 * 但 `content.text` 仍是 `started subagent <uuid>` 的终态卡 —— 那种卡在 codec 下 text 会被
 * 当结果喂给下游模型。隐藏卡面那一行**不解决**契约 282 的这个违规面。
 *
 * `taskPromptMissing` **刻意不参与本判据**（2026-10-07 对抗审核逮到的双端分歧）：
 * 该旗标的语义是「引擎没下发任务书」，与「卡上是否已有任务书正文」是**同一件事的两种说法**；
 * 两者同时在场时是**自相矛盾的陈旧旗标**（codex 收卡时按 `taskPromptSent` 挂 missing，
 * 而 taskPrompt 由浅合并保活 —— 见 `CodexAdapter` 收卡帧）。若让 missing 压过正文：
 *   · 桌面读 IR 原字段（两键都在）→ 保留回执行；
 *   · 手机读远端投影（`settingsProjection` 在有 taskPrompt 时**抹掉** missing）→ 隐藏。
 * 同一张卡两端不一致。故本判据**只认「任务书正文在不在」**（用户裁定原话就是「能获取到
 * 任务书就不需要显示派发回执」）：有正文即冗余（隐藏），无正文即保留（含只有 missing 的形态
 * —— 那种卡回执行是唯一交代去向处，照旧保留）。两端对 `taskPrompt` 的透传同口径，判据因此天然同构。
 */
export function isReceiptRowRedundant(
  receipt: boolean | undefined,
  taskPrompt: string | undefined,
): boolean {
  if (receipt !== true) return false;
  return !!taskPrompt?.trim();
}

/**
 * 「结果摘要段」是否渲染 —— **卡内 / 大窗 / 宿主三处同源**的唯一判据。
 *
 * 此前这条组合判断在三个文件里各写一遍（桌面卡内 `SubagentTranscript` 少两步回执
 * 判断、桌面大窗与手机端完整、宿主又是另一份），任何一处改动都靠人肉同步。收口后
 * 调用点只传数据，不再自己拼 `&&` 链。
 *
 * 判据顺序（逐字对应大窗与手机端既有实现）：
 *   ① 摘要 trim 后为空 → 不渲染（无摘要可言）；
 *   ② 摘要与任务书同文 → 不渲染（KAP 的卡 `text` 就是派发任务书，气泡已承载）；
 *   ③ 回执已被任务书取代（`isReceiptRowRedundant`）→ 不渲染（回执行是纯冗余）；
 *   ④ **非回执卡**且摘要已被转录正文覆盖（`isSummaryRedundantByTranscript`）→ 不渲染；
 *   ⑤ 其余 → 渲染。
 *
 * 第 ④ 步的「回执例外」是刻意的：回执文案是引擎/应用侧生成的派发 ack，不是结论，
 * 被等价去重抑制会让用户看不到「已派发」。卡内调用点当前**没有**回执信息（回执判断
 * 在 `TaskCard` 外层），传 `receipt: undefined` 即逐字保持其既有行为。
 */
export function shouldRenderSubagentResult(input: {
  summary: string | undefined;
  taskPrompt: string | undefined;
  entries: readonly TranscriptEntryLike[];
  receipt: boolean | undefined;
  /** 卡上是否已有结构化 `stats` 块；为 true 时去重判据可安全剥离 `<usage>` 尾注。 */
  statsPresent?: boolean;
}): boolean {
  const { summary, taskPrompt, entries, receipt, statsPresent } = input;
  if (!summary?.trim()) return false;
  if (summary === taskPrompt) return false;
  if (isReceiptRowRedundant(receipt, taskPrompt)) return false;
  if (receipt !== true && isSummaryRedundantByTranscript(summary, entries, { statsPresent })) return false;
  return true;
}

const STRUCTURED_OUTPUT_TOOL_NAME = 'structured_output';

function formatStructuredOutputMarkdown(rawInput: string): string {
  const trimmed = rawInput.trim();
  let lang = '';
  let body = trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    body = JSON.stringify(parsed, null, 2);
    lang = 'json';
  } catch {
    /* 非 JSON 时保留原文 */
  }
  let maxTicks = 2;
  for (const m of body.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}${lang}\n${body}\n${fence}`;
}

/**
 * 从子代理转录条目中提取**当前（最后）波次**内最后一次**成功收口**的 `structured_output`
 * 工具入参 JSON，供双端结果段（`SubagentSection` / `SubagentResultSummary`）在无显式
 * `summary` 时兜底展示。失败（如 schema 校验报错）或未完成调用会被跳过，遇 `kind: 'user'`
 * 续跑边界立即停止，避免把上一波的陈旧结果或错误草稿当成当前波次的最终结论。
 */
export function extractStructuredOutputResult(
  entries: readonly SubagentTranscriptEntry[] | undefined,
): string | undefined {
  if (!entries?.length) return undefined;
  const hasCandidate = entries.some(
    (e) =>
      e.toolName?.trim().toLowerCase() === STRUCTURED_OUTPUT_TOOL_NAME ||
      (e.kind === 'tool_call' &&
        e.toolName === undefined &&
        e.text?.trim().toLowerCase() === STRUCTURED_OUTPUT_TOOL_NAME),
  );
  if (!hasCandidate) return undefined;
  const msgs = buildTranscriptMessages(entries, { closed: false });
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'user') break;
    if (m.kind !== 'tool_call') continue;
    if ((m.toolName ?? '').trim().toLowerCase() !== STRUCTURED_OUTPUT_TOOL_NAME) continue;
    if (m.status !== 'completed') continue;
    const rawInput = m.content?.input;
    if (!rawInput?.trim()) continue;
    return formatStructuredOutputMarkdown(rawInput);
  }
  return undefined;
}

/** 双端结果段正文真源：显式 `summary` 优先；缺省时回落最后一次成功的 `structured_output`。 */
export function resolveSubagentResultSummary(
  summary: string | undefined,
  entries: readonly SubagentTranscriptEntry[] | undefined,
): string | undefined {
  if (summary?.trim()) return summary;
  return extractStructuredOutputResult(entries);
}

/**
 * ## 2026-09-23 去截断留痕（本文件删掉的六个导出，**勿复活**）
 *
 * 用户原话：「你可以把截断机制给去掉。根本就不需要这个截断。」—— 数据层（落库 IR、
 * 引擎侧缓冲、交接种子之外的一切正文）一律**不计大小全文**；显示层折叠不在此列。
 *
 * 已删除的导出与它们曾经的职责：
 *   · `SUBAGENT_TRANSCRIPT_TEXT_MAX = 8 * 1024` —— 正文条目上限。它还掩盖了
 *     `subagentStream` 「每个 delta 把累积全文重存一遍」的平方级写入；该模块已改为
 *     「条目存本次 delta + 单份累积 + 收敛点/段落收笔各物化一次全文」（见其类注释与
 *     该模块单测：同段流水的条目写入量由 ~353× 正文降到 2× 正文）。
 *   · `SUBAGENT_TRANSCRIPT_ARG_MAX = 2000` / `SUBAGENT_TRANSCRIPT_OUTPUT_MAX = 4000`
 *     —— 工具入参 / 输出上限（2026-09-21 从 claude / codex / KAP / opencode 四家
 *     收敛进本文件，四家值本就完全相同）。消费点全部改为全文。
 *   · `SUBAGENT_RESULT_MAX = 32 * 1024` —— 子代理**结果正文**上限（更早是 claude /
 *     omp 头部 4000、codex 尾窗 2000「保尾弃头」，后统一抬到 32KB）。用户裁定：
 *     **结果是下游 AI 的行动依据，截断即无据可依**。
 *   · `resultTruncationMark(n)` —— 结果截断标记，原文案
 *     「…（结果已截断，原文 N 字）」（中文单语，与 IR 里既有的「（未完成/被中断）」/
 *     「（任务书已截断）」同款口径）。
 *   · `truncateResultText(text, { tail, originalLength })` —— 超上限即截断并追加上述标记。
 *   · `TASK_PROMPT_MAX = 65536` —— 任务书上限；最后一个消费方是手机下行投影
 *     （`settingsProjection.ts` 的 64KB 刀口），该刀口同日一并去掉（手机全文下行）。
 *     任务书由 `captureTaskPrompt` 全文产出、恒置 `taskPromptTruncated: false`
 *     （true 现在只可能来自引擎侧 preview 兜底）；**该布尔字段与其消费端
 *     （codec / toolCard / 桌面与移动卡片）原样保留**。
 *
 * 三条约束：
 *   ① 反向锚点守卫力不下降 —— 测试里改用**字面量**（`32 * 1024` / 65536 /
 *      「（结果已截断，原文 N 字）」原文案）继续做「旧刀口复活即红」；
 *   ② `engineParity` 的 `deny.local-transcript-caps` 规则**保留并扩到正文上限名**，
 *      职责由「去重」改为「禁止复活」；
 *   ③ 无消费方的常量**删除而非保留** —— 留在共享件里只会被下一个实现者当默认值捡回去。
 */

/** `captureTaskPrompt` 的产出 —— ToolCallContent 的 taskPrompt 子集。 */
export interface CapturedTaskPrompt {
  /** 任务书正文（已 trim；**不截断**，不计大小全文保留）。 */
  taskPrompt: string;
  /** 是否发生截断。**显式布尔恒与任务书一起产出** —— 消费端据此提示「已截断」，
   *  不必靠正文里的省略号反推。
   *  ⚠ 捕获层（本函数）**永远产出 false**（不再有尺寸上限）；true 现在只可能来自
   *  **引擎侧 preview 兜底**（如 codex `thread/started` 的必然不完整摘要）。字段保留，勿删。 */
  taskPromptTruncated: boolean;
}

/**
 * 子代理派发入参 → 任务书字段（全引擎 + 双端唯一真源）。
 *
 * 只认**字面字符串**且 trim 后非空：
 *  - 非字符串（引擎把 prompt 发成结构化对象 / 数组）一律不产出字段 —— 绝不
 *    `String(value)` 把 `[object Object]` 当任务书；
 *  - 空串 / 纯空白同样不产出 —— 卡片展开区宁可缺字段，也不要空一块。
 *
 * **不计大小全文产出**（2026-09-23 用户要求：任务书是下游 AI 的行动依据，截断即
 * 无据可依），恒置 `taskPromptTruncated: false`。历史口径（truncateMiddle 截到
 * 64KB）与手机下行的二次刀口已全部移除。
 *
 * 调用点只落在**该引擎真的看得到这段派发文本**的地方；绝不从父卡向 swarm
 * 成员卡复制（见 KimiKapAdapter `onSubagentLifecycle` 的 adopt 注释）。
 */
export function captureTaskPrompt(value: unknown): CapturedTaskPrompt | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return { taskPrompt: text, taskPromptTruncated: false };
}

/**
 * 尾沿节流器：窗口内多次 schedule 合并成一次 onFlush，且**尾条必发**（定时器
 * 补齐）—— 子代理过程流按 delta 到达，逐条直发等于把「每次变化重发全文」
 * 的 O(n²) 放大原样搬到 IPC。结构事件（工具开条目 / 结果回填 / 终态）走
 * flush() 立即出，保证卡片结构实时；纯正文续写走 schedule() 合并。
 *
 * 每个子代理卡一个实例；卡片终态或 dispose 时必须 cancel()，否则闭包会把
 * 已收卡的陈旧状态再发一次。
 */
export interface TailCoalescer {
  schedule(): void;
  flush(): void;
  cancel(): void;
}

export function createTailCoalescer(windowMs: number | (() => number), onFlush: () => void): TailCoalescer {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 窗口可以传常量，也可以传 **getter**（自适应节流：正文越大越疏，
   *  见 `subagentStream` 的 effectiveTailGapMs）。每次调度都现场求值 —— 传常量时
   *  行为与旧实现逐字一致。 */
  const gapMs = (): number => (typeof windowMs === 'function' ? windowMs() : windowMs);
  const run = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    last = Date.now();
    onFlush();
  };
  return {
    schedule(): void {
      const w = gapMs();
      const elapsed = Date.now() - last;
      if (elapsed >= w) {
        run();
        return;
      }
      if (!timer) timer = setTimeout(run, w - elapsed);
    },
    flush(): void {
      run();
    },
    cancel(): void {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/** 工具卡标题：取首行截断；无文本时回落工具名。 */
function titleOf(entry: SubagentTranscriptEntry): string {
  const raw = (entry.text ?? entry.toolName ?? '').trim();
  if (!raw) return 'tool';
  const oneLine = raw.split(/\r?\n/, 1)[0]!.trim();
  return oneLine.length > TITLE_MAX ? `${cutText(oneLine, TITLE_MAX)}…` : oneLine;
}

/**
 * 历史 omp 子代理转录的**显示层自愈**：剥掉混进正文里的工具入参 JSON。
 *
 * 2026-10-18 报障：`OmpAdapter` 曾把 `assistantMessageEvent.toolcall_delta`
 * （工具入参 JSON 的流式分片）当正文喂进转录，于是每个工具行前都夹一段
 * `{"command":…,"cwd":…,"i":…}`。适配器已修（只认 `text_delta`/`thinking_delta`），
 * 但**已落库的旧条目**仍带着这些分片，且 journal 会原样重放 —— 这里在还原
 * 消息流时按「结构特征」剥除，双端与历史数据一律受益。
 *
 * 判据刻意收得很窄（宁可漏剥，不可误伤模型正文）：
 *   · 必须是能整体 `JSON.parse` 的对象；
 *   · 必须含工具目标键（command/path/pattern/query/url/task…）；
 *   · 其余键必须全部落在已知工具入参名单内。
 * 刻意**不要求**带 `i`（intent）：引擎在执行期会把 `i`/`ready` 等展示字段剥掉，
 * 落库实测 bash/grep 的入参里根本没有它们 —— 拿 `i` 当判据会漏剥一半污染。
 * 只有同时满足的 `{…}` 才删。模型正文里随口引用的 `{"foo":1}`、代码片段里的
 * 对象、以及不完整的 JSON 分片都原样保留。
 */
const TOOL_ARG_ECHO_KEYS = new Set([
  'i',
  'command',
  'cwd',
  'timeout',
  'pty',
  'async',
  'name',
  'ready',
  'path',
  'file_path',
  'pattern',
  'case',
  'gitignore',
  'skip',
  'query',
  'url',
  'task',
  'tasks',
  'agent',
  'note',
  'description',
  'oldText',
  'newText',
  'content',
  'mode',
  'code',
]);
const TOOL_ARG_ECHO_TARGETS = new Set([
  'command',
  'path',
  'file_path',
  'pattern',
  'query',
  'url',
  'task',
  'tasks',
  'oldText',
  'newText',
  'code',
]);

/** `{` 起、按字符串转义规则配平到对应的 `}`；找不到返回 -1。 */
function matchJsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isToolArgEchoObject(json: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return false;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length === 0 || !keys.some((k) => TOOL_ARG_ECHO_TARGETS.has(k))) return false;
  return keys.every((k) => TOOL_ARG_ECHO_KEYS.has(k));
}

/** 剥除正文中混入的工具入参 JSON 分片（见上方注释）；无命中时原样返回。 */
export function stripToolCallArgEcho(text: string): string {
  if (!text.includes('{')) return text;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start < 0) {
      out += text.slice(cursor);
      break;
    }
    const end = matchJsonObjectEnd(text, start);
    if (end < 0) {
      out += text.slice(cursor);
      break;
    }
    const candidate = text.slice(start, end + 1);
    if (isToolArgEchoObject(candidate)) {
      out += text.slice(cursor, start);
      cursor = end + 1;
      continue;
    }
    // 不是工具入参：整段原样保留并**跳过这个平衡对象**，绝不逐字符重扫 ——
    // 否则一段上万字符、层层嵌套的代码块会让每个 `{` 都把余文扫一遍（O(n²)）。
    // 工具入参 echo 只出现在正文顶层（delta 直接拼接），不存在于别的 JSON 内层。
    out += text.slice(cursor, end + 1);
    cursor = end + 1;
  }
  return out;
}

/**
 * 旧 omp 工具条目的**显示层还原**（2026-10-19 前落库的数据）。
 *
 * 旧适配器建转录条目时不写 `toolName`/`toolKind`：`text` 只有工具名（`bash`/`read`），
 * 展示目标埋在 `input` 的入参 JSON 里。这里按同一份 `ompTool*` 映射无损还原，避免
 * 历史卡停留在裸 `bash` 行；新条目自带 `toolName`，不会走到本分支。
 *
 * 判据刻意收窄：`text` 必须是纯工具名、`input` 必须能解析出该工具的展示目标 ——
 * 其它引擎（codex 的 text=命令、claude/kimi/opencode 自带 toolKind）一律不碰。
 */
function legacyOmpToolCall(
  entry: SubagentTranscriptEntry,
): { toolName: string; text: string; toolKind?: string } | undefined {
  if (entry.kind !== 'tool_call' || entry.toolName !== undefined || !entry.input) {
    return undefined;
  }
  const name = (entry.text ?? '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) return undefined;
  const kind = entry.toolKind ?? ompToolKind(name);
  if (kind === undefined || kind === 'task') return undefined;
  let args: unknown;
  try {
    args = JSON.parse(entry.input);
  } catch {
    return undefined;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  // 展示目标必须取得出来（命令/路径/pattern）：既保证还原有意义，也避免把
  // 恰好同名的其它引擎条目误认成 omp/dsh（`i` 在**执行期 args 里会被引擎剥掉**，
  // 落库实测 bash 只剩 command/cwd/pty/timeout，不能拿它当判据）。
  const target = ompToolTarget(name, args as Record<string, unknown>);
  if (target === undefined) return undefined;
  return { toolName: name, toolKind: kind, text: target };
}

/**
 * 把子代理转录还原成对话消息流。
 *
 * @param entries 适配层下发的转录条目（**已按 seq 合并**的完整列表，见
 *                chatStore.mergeSubagentTranscript —— 这里不做合并与去重）。
 * @param opts.closed 子代理是否已终态（卡 completed/failed/canceled）。
 *                true 才封 turn_end 让整段折成 `Worked for`；进行中不封 ——
 *                否则实时过程流一出现就被折叠看不见（同 foldFinishedTurns
 *                「进行中回合永不折叠」契约）。closed 同时裁定无后续帧的工具卡：
 *                有 output → completed，无 output 的 dangling 工具 → canceled。
 * @returns 可直接喂 `buildStream` / `foldFinishedTurns` 的消息数组（时序升序）。
 *          **不含 user** —— 任务书气泡由端内渲染层另行注入（见 SUBAGENT_PROMPT_ID）。
 */
export function buildTranscriptMessages(
  entries: readonly SubagentTranscriptEntry[],
  opts?: { closed?: boolean },
): TranscriptEntryMessage[] {
  const out: TranscriptEntryMessage[] = [];
  /** toolCallId → 已建工具卡在 out 中的下标（tool_result 就地回填，不另开卡）。 */
  const toolAt = new Map<string, number>();
  /** 相邻同类 text/think 的累积（引擎按 delta 下发，逐条建卡会碎成一地）。 */
  let openKind: 'text' | 'think' | undefined;
  let openAt = -1;
  let turnId = 0;
  let lastTs = entries[0]?.ts ?? 0;

  for (const e of entries) {
    const prevTs = lastTs;
    lastTs = e.ts;
    switch (e.kind) {
      case 'user': {
        if (out.length > 0 && out[out.length - 1]!.kind !== 'turn_end') {
          out.push({
            id: `st-end-${e.seq}`,
            turnId,
            kind: 'turn_end',
            createdAt: prevTs || e.ts,
          });
        }
        if (out.length > 0) turnId += 1;
        out.push({
          id: `st-user-${e.seq}`,
          turnId,
          kind: 'user',
          text: e.text ?? '',
          createdAt: e.ts,
        });
        openKind = undefined;
        openAt = -1;
        continue;
      }
      case 'text':
      case 'think': {
        const kind = e.kind === 'think' ? 'thinking' : 'text';
        const raw = e.text ?? '';
        // 旧 omp 把工具入参 JSON 分片当正文灌进转录（2026-10-19 收口）：
        // 显示层按结构剥除，已落库的条目同样恢复干净（数据层不动，journal 重放安全）。
        const text = e.kind === 'text' ? stripToolCallArgEcho(raw) : raw;
        if (!text.trim()) continue; // 纯 echo / 空条目：不产出空气泡
        // 同 kind 且紧邻 → 续写同一条气泡（跨 kind / 跨工具调用即开新段）。
        if (openKind === e.kind && openAt === out.length - 1) {
          out[openAt]!.text = (out[openAt]!.text ?? '') + text;
          continue;
        }
        out.push({
          id: `st-${e.seq}`,
          turnId,
          kind,
          text,
          createdAt: e.ts,
        });
        openKind = e.kind;
        openAt = out.length - 1;
        continue;
      }
      case 'tool_call': {
        const id = `st-${e.seq}`;
        // 旧 omp 条目没有 toolName/toolKind：从 `input` 的入参 JSON 无损还原，
        // 历史卡也能出命令/路径/pattern 与正确动词（见 legacyOmpToolCall）。
        const legacy = legacyOmpToolCall(e);
        // 执行中增量输出（streaming）不等于终态：引擎先推 partial output，终态由
        // 随后的 tool_result 或转录关闭（closed）裁定 —— 否则手机/桌面会在工具还在
        // 跑时提前显示「已完成」。显式 ok 优先（ok:false → failed、ok:true → completed，
        // 即使没有 output）；closed 时：有 output → completed；没有 output 的
        // dangling 工具 → canceled（终帧丢失也绝不永久转圈）。
        const streaming = e.streaming === true && opts?.closed !== true;
        const status =
          e.ok === false
            ? 'failed'
            : e.ok === true
              ? 'completed'
              : e.output != null && !streaming
                ? 'completed'
                : e.output == null && opts?.closed === true
                  ? 'canceled'
                  : 'in_progress';
        const existingAt = e.toolCallId ? toolAt.get(e.toolCallId) : undefined;
        if (existingAt != null) {
          // 同一 toolCallId 多次下发 tool_call（如 KAP 先发裸名再发 enriched 参数，
          // 或历史落盘重复条目）：就地合并进原卡而非另起重复卡，避免覆写 toolAt 后
          // 把前一条永久遗留成 in_progress 并使步数翻倍。
          const prev = out[existingAt]!;
          const prevTerminal = prev.status === 'completed' || prev.status === 'failed' || prev.status === 'canceled';
          const nextTerminal = status === 'completed' || status === 'failed' || status === 'canceled';
          const nextTitle = legacy?.text ?? (e.text?.trim() ? titleOf(e) : undefined);
          const prevIsBareName =
            prev.title !== undefined &&
            prev.toolName !== undefined &&
            prev.title.toLowerCase() === prev.toolName.toLowerCase();
          const incomingName = e.toolName ?? legacy?.toolName;
          const mergedToolName = incomingName ?? prev.toolName ?? e.text;
          const nextIsBareName =
            nextTitle !== undefined &&
            mergedToolName !== undefined &&
            nextTitle.toLowerCase() === mergedToolName.toLowerCase();
          const mergedTitle =
            nextTitle && (!prev.title || prev.title === 'tool' || prevIsBareName || !nextIsBareName)
              ? nextTitle
              : prev.title;
          const incomingKind = (e.toolKind || undefined) ?? legacy?.toolKind;
          const keepReadOnStrReplace =
            prev.toolKind === 'read' &&
            incomingKind === 'edit' &&
            (mergedToolName ?? '').trim().toLowerCase() === 'str_replace_editor' &&
            !e.input?.trim();
          const rawMergedKind = keepReadOnStrReplace
            ? 'read'
            : incomingKind && incomingKind !== 'other'
              ? incomingKind
              : prev.toolKind && prev.toolKind !== 'other'
                ? prev.toolKind
                : (incomingKind ?? 'other');
          const mergedStatus = nextTerminal ? status : prevTerminal ? prev.status : status;
          const mergedText =
            e.output ?? (prevTerminal ? (prev.content?.text || e.input) : e.input || prev.content?.text);
          const meta = extractSubagentEditMeta({
            ...e,
            toolName: mergedToolName,
            toolKind: rawMergedKind,
            text: e.text ?? prev.title,
          });
          const mergedKind = normalizeEditTranscriptKind(
            rawMergedKind,
            mergedToolName,
            e.input,
            meta.diff ?? prev.content?.diff,
            meta.patch ?? prev.content?.patch,
          );
          const mergedLocations = mergeEditLocations(e, meta, prev.locations);
          const nextInput = e.input?.trim() ? e.input : undefined;
          const mergedContent = mergeToolContent(prev.content, mergedText, meta, prev.content !== undefined, nextInput);
          out[existingAt] = {
            ...prev,
            title: mergedTitle ?? prev.title,
            toolName: mergedToolName,
            toolKind: mergedKind,
            status: mergedStatus,
            ...(mergedLocations?.length ? { locations: mergedLocations } : {}),
            ...(mergedContent !== undefined ? { content: mergedContent } : {}),
          };
          openKind = undefined;
          openAt = -1;
          continue;
        }
        if (e.toolCallId) toolAt.set(e.toolCallId, out.length);
        const toolName = e.toolName ?? legacy?.toolName ?? e.text;
        const rawKind = (e.toolKind || undefined) ?? legacy?.toolKind ?? 'other';
        const meta = extractSubagentEditMeta({ ...e, toolName, toolKind: rawKind });
        const toolKind = normalizeEditTranscriptKind(rawKind, toolName, e.input, meta.diff, meta.patch);
        out.push({
          id,
          turnId,
          kind: 'tool_call',
          toolCallId: e.toolCallId ?? id,
          title: legacy?.text ?? titleOf(e),
          // 原始工具名（动词/卡片形态的判据）与展示目标（`text`）分离；旧条目没有
          // toolName 时仍按 `text` 兜底，历史渲染不倒退。
          toolName,
          toolKind,
          // 自足工具条目（引擎把结果写回同一条目）：output 即终态。分离式
          // （kimi/claude 另发 tool_result）由下方配对分支回填。
          status,
          ...(meta.locations?.length ? { locations: meta.locations } : {}),
          content: mergeToolContent(undefined, e.output ?? e.input, meta, true, e.input?.trim() ? e.input : undefined),
          createdAt: e.ts,
        });
        // 工具卡打断正文气泡的续写（后续 text 要另起一条）。
        openKind = undefined;
        openAt = -1;
        continue;
      }
      case 'notice': {
        // 系统行：独立成条，绝不并入相邻正文气泡（openKind 清空）。
        out.push({
          id: `st-${e.seq}`,
          turnId,
          kind: 'notice',
          text: e.text ?? '',
          createdAt: e.ts,
          ...(e.noticeLevel !== undefined ? { noticeLevel: e.noticeLevel } : {}),
        });
        openKind = undefined;
        openAt = -1;
        continue;
      }
      case 'tool_result': {
        const at = e.toolCallId == null ? undefined : toolAt.get(e.toolCallId);
        const text = e.output ?? '';
        if (at != null) {
          const card = out[at]!;
          const cardKind = card.toolKind ?? 'other';
          const meta = extractSubagentEditMeta({
            ...e,
            toolKind: (e.toolKind || undefined) ?? cardKind,
            toolName: e.toolName ?? card.toolName,
          });
          const mergedKind = normalizeEditTranscriptKind(
            cardKind,
            e.toolName ?? card.toolName,
            e.input,
            meta.diff ?? card.content?.diff,
            meta.patch ?? card.content?.patch,
          );
          const mergedLocations = mergeEditLocations(e, meta, card.locations);
          out[at] = {
            ...card,
            toolKind: mergedKind,
            status: e.ok === false ? 'failed' : 'completed',
            ...(mergedLocations?.length ? { locations: mergedLocations } : {}),
            // 入参若缺失（引擎只回结果）则由结果兜底，同时保留开卡时的 input 与结构化编辑载荷。
            content: mergeToolContent(
              card.content,
              text || card.content?.text,
              meta,
              true,
              e.input?.trim() ? e.input : undefined,
            ),
          };
        } else {
          // 配对失败（引擎未回 id / 乱序）→ 单独成卡，不丢内容。
          const rawKind = (e.toolKind || undefined) ?? 'other';
          const effectiveName = e.toolName ?? e.text;
          const meta = extractSubagentEditMeta({ ...e, toolName: effectiveName, toolKind: rawKind });
          const toolKind = normalizeEditTranscriptKind(rawKind, effectiveName, e.input, meta.diff, meta.patch);
          const mergedContent = mergeToolContent(
            undefined,
            text || undefined,
            meta,
            false,
            e.input?.trim() ? e.input : undefined,
          );
          out.push({
            id: `st-${e.seq}`,
            turnId,
            kind: 'tool_call',
            toolCallId: e.toolCallId ?? `st-${e.seq}`,
            title: titleOf(e),
            toolName: e.toolName,
            toolKind,
            status: e.ok === false ? 'failed' : 'completed',
            ...(meta.locations?.length ? { locations: meta.locations } : {}),
            ...(mergedContent !== undefined ? { content: mergedContent } : {}),
            createdAt: e.ts,
          });
          openKind = undefined;
          openAt = -1;
        }
        openKind = undefined;
        openAt = -1;
        continue;
      }
    }
  }

  if (opts?.closed && out.length > 0 && out[out.length - 1]!.kind !== 'turn_end') {
    out.push({ id: 'st-end', turnId, kind: 'turn_end', createdAt: entries[entries.length - 1]!.ts });
  }
  return out;
}
