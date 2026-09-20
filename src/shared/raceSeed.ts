/**
 * 赛马上下文摘录（contextSeed）的共享纯逻辑 —— 桌面端与移动端的唯一真源。
 *
 * 赛马从对话中途发起时，宿主对话里的用户提问会以条目形式进入「摘录」：
 * 用户逐条勾选/编辑后发令，序列化成 `RaceGroup.contextSeed` 文本，注入
 * 选手规划回合与裁判（执行/审计**不**接收，契约见 SEED_RECEIVER_ROLES /
 * SEED_EXCLUDED_ROLES）。
 *
 * 设计要点：
 *  - 只收用户原话，不收助手正文 —— 助手正文本身是一份进行中的方案，
 *    整段喂给选手会把两份方案锚定到同一方向，吃掉赛马"独立竞速"的价值。
 *  - 分类（确认类/操作指令/无信息量/与任务重复）只决定**默认勾选态**，
 *    不删条目：误判成本不对称，宁可漏判留噪音，不可误杀用户真要求。
 *  - 平台无关（无 Electron / DOM / i18n 依赖），双端经 `@shared/raceSeed`
 *    复用同一实现（契约 24：跨端共享纯逻辑单实现）。
 */

import type { RaceRole } from './race';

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
export const SEED_EXCLUDED_ROLES = ['builder', 'auditor'] as const;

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
}

/** buildSeedItems 的最小结构要求（UnifiedMessage 结构兼容：非文本成员无 text）。 */
export interface SeedSourceMessage {
  kind: string;
  id: string;
  text?: string;
}

/** 摘录正文上限（字符）。超出按**条目边界**截断并注明，绝不从中途切句。 */
export const SEED_TEXT_MAX = 8000;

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

/**
 * 宿主对话 → 候选条目（仅用户消息，时间正序，带分类与默认勾选态）。
 * 助手正文、工具卡片、思考均不进 —— 见文件头设计要点。
 */
export function buildSeedItems(messages: readonly SeedSourceMessage[], prompt: string): RaceSeedItem[] {
  const out: RaceSeedItem[] = [];
  for (const m of messages) {
    if (m.kind !== 'user') continue;
    const text = (m.text ?? '').trim();
    if (!text) continue;
    const kind = classifySeedText(text, prompt);
    out.push({ id: m.id, text, kind, checked: defaultSeedChecked(kind) });
  }
  return out;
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

/**
 * 勾选条目 → 摘录正文（注入 prompt 的最终文本）。
 * 空数组 / 无勾选 → 空串（调用方据此传 undefined，避免拼出空标题）。
 */
export function serializeContextSeed(items: readonly RaceSeedItem[], lang: SeedLang = 'zh'): string {
  const kept = items.filter((it) => it.checked && it.text.trim());
  if (!kept.length) return '';
  const title = SEED_TITLE[lang];
  const lines: string[] = [title];
  let used = title.length;
  let truncated = false;
  for (let i = 0; i < kept.length; i++) {
    const body = kept[i]!.text.trim();
    const line = `${i + 1}. ${body}`;
    if (used + line.length + 1 <= SEED_TEXT_MAX) {
      lines.push(line);
      used += line.length + 1;
      continue;
    }
    // 首条就装不下：保头截断，至少让选手看到这条要求；其余条目整体省略。
    if (i === 0) {
      const room = SEED_TEXT_MAX - used - SEED_FIRST_RESERVE;
      if (room > 0) lines.push(`${i + 1}. ${body.slice(0, room)}…`);
    }
    truncated = true;
    break;
  }
  if (truncated) lines.push(SEED_TRUNCATED[lang]);
  return lines.join('\n');
}
