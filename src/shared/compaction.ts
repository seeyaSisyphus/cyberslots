/**
 * compaction — 上下文压缩格式化、解析与识别纯函数（双端与主进程单一真源）。
 */

export interface CompactionParsed {
  isCompaction: boolean;
  isAuto: boolean;
  status: 'in_progress' | 'completed';
  /** 格式化后的压缩前占用，如 "932k" */
  beforeTokens?: string;
  /** 压缩前占比，如 "93.2%" */
  beforePct?: string;
  /** 格式化后的压缩后占用，如 "10.4k" */
  afterTokens?: string;
  /** 压缩后占比，如 "1.0%" */
  afterPct?: string;
  /** 释放量，如 "922k" */
  savedTokens?: string;
  /** 释放百分比，如 "92.2%" */
  savedPct?: string;
  /** 兜底展示标题 */
  fallbackTitle: string;
}

export function fmtTokensCompact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k.toFixed(n >= 100_000 ? 0 : 1)}k`;
}

export function formatCompactionTitle(
  before: number,
  after: number,
  contextMax?: number,
  isAuto = false,
): { zh: string; en: string } {
  const safeBefore = Math.max(0, Math.round(before));
  const safeAfter = Math.max(0, Math.round(after));
  const saved = Math.max(0, safeBefore - safeAfter);
  const savedStr = fmtTokensCompact(saved);

  const prefixZh = isAuto ? '已自动压缩上下文' : '已压缩上下文';
  const prefixEn = isAuto ? 'Context auto-compacted' : 'Context compacted';

  if (contextMax != null && contextMax > 0) {
    const rawBeforePct = (safeBefore / contextMax) * 100;
    const rawAfterPct = (safeAfter / contextMax) * 100;
    const rawSavedPct = (saved / contextMax) * 100;
    const beforePct = rawBeforePct < 0.1 && rawBeforePct > 0 ? '<0.1%' : `${rawBeforePct.toFixed(1)}%`;
    const afterPct = rawAfterPct < 0.1 && rawAfterPct > 0 ? '<0.1%' : `${rawAfterPct.toFixed(1)}%`;
    const savedPct = rawSavedPct < 0.1 && rawSavedPct > 0 ? '<0.1%' : `${rawSavedPct.toFixed(1)}%`;
    return {
      zh: `${prefixZh}：${fmtTokensCompact(safeBefore)} (${beforePct}) → ${fmtTokensCompact(safeAfter)} (${afterPct}) · 释放 ${savedStr} (${savedPct})`,
      en: `${prefixEn}: ${fmtTokensCompact(safeBefore)} (${beforePct}) → ${fmtTokensCompact(safeAfter)} (${afterPct}) · Saved ${savedStr} (${savedPct})`,
    };
  }

  return {
    zh: `${prefixZh}：${fmtTokensCompact(safeBefore)} → ${fmtTokensCompact(safeAfter)} tokens · 释放 ${savedStr}`,
    en: `${prefixEn}: ${fmtTokensCompact(safeBefore)} → ${fmtTokensCompact(safeAfter)} tokens · Saved ${savedStr}`,
  };
}

/**
 * 压缩提示标记：必须以定型标记**开头**，且标记后紧跟分隔符或串尾。
 *
 * 旧实现是裸子串包含（/压缩上下文|…/），只要正文里出现这四个字（说明文档、
 * ASCII 示意图、搜索命令回显）整篇回复就被判成压缩卡片 —— 实测事故：4k 字符的
 * 总结正文被 `CompactionCard` 吞成一行无排版纯文本（`###`/`**`/围栏全裸露、
 * 换行被 HTML 空白折叠吃掉）。锚定后 458 个真实会话文件全量复查：误判 0 条，
 * 真提示无一漏判。
 *
 * **红线：严禁把引擎的失败前缀（`Compaction failed:` / `上下文压缩失败`）并进本标记。**
 * 标记一旦命中失败文案，`parseCompaction` 会落到下方第 4 条兜底分支并返回
 * `{ status: 'completed' }` —— 于是「标题不可解析」这个判据（`parseCompaction(...) === null`；
 * 双端 `CompactionCard` 据此拒绝冒认成功、主进程 `reconcilePersistedMessages` 据此收敛
 * 历史坏卡）**立刻不可达**，压缩失败被原样伪装成「已压缩上下文」（2026-10-03 omp 事故
 * 的同一张卡）。失败识别归**各引擎适配器**（失败帧形态各不相同），不归本共享标记。
 * 反向锚点见 `compaction.test.ts` 的「红线」用例。
 */
const COMPACTION_MARKER_RE =
  /^\s*(?:正在(?:自动)?压缩上下文|已(?:自动)?压缩上下文|Context (?:auto-)?compacted|Compacting context)(?=$|[\s：:·….,，、()（）]|->|→)/i;

/** 指标形态一：对称百分比（含可选释放百分比）。 */
const COMPACTION_SYM_RE =
  /(?:已(?:自动)?压缩上下文|Context (?:auto-)?compacted)[：:]\s*([0-9.]+[kM]?|<0\.1%|\d+)\s*\(([^)]+)\)\s*(?:→|->)\s*([0-9.]+[kM]?|<0\.1%|\d+)\s*\(([^)]+)\)\s*[·•\s]*(?:释放|Saved)\s*([0-9.]+[kM]?|\d+)(?:\s*\(([^)]+)\))?/i;

/** 指标形态二：纯 token（无窗口上限时降级）。 */
const COMPACTION_TOKEN_RE =
  /(?:已(?:自动)?压缩上下文|Context (?:auto-)?compacted)[：:]\s*([0-9.]+[kM]?|\d+)\s*(?:→|->)\s*([0-9.]+[kM]?|\d+)\s*tokens\s*[·•\s]*(?:释放|Saved)\s*([0-9.]+[kM]?|\d+)/i;

/** 无指标形态的压缩提示整串上限：真实提示行最长几十字符（历史合并形态 54 字符），
 *  回复正文动辄数千字符 —— 越过此线一律按正文渲染，宁可多显示不可吞排版。 */
const NOTICE_TEXT_MAX = 200;

export function isCompactionTitle(title: string | undefined): boolean {
  if (!title) return false;
  return COMPACTION_MARKER_RE.test(title);
}

/**
 * text 通道专用判定：整条消息**本身就是**压缩提示，而不是正文里提到它。
 *
 * 比 `isCompactionTitle` 多一条硬约束 —— 指标匹配必须一路吃到串尾（无指标形态
 * 则整串 ≤ NOTICE_TEXT_MAX）。防的是「正文以提示字样开头、后面接着大段说明」：
 * 这类文本若只按开头锚定收成卡片，尾部正文会被静默丢掉。
 */
export function isCompactionNotice(text: string | undefined): boolean {
  if (!text) return false;
  const str = text.trim();
  if (!isCompactionTitle(str)) return false;
  const m = COMPACTION_SYM_RE.exec(str) ?? COMPACTION_TOKEN_RE.exec(str);
  if (m) return str.slice(m.index + m[0].length).trim() === '';
  return str.length <= NOTICE_TEXT_MAX;
}

/** 纯标记（无任何附加信息）——如引擎只回了「已压缩上下文」。
 *  卡片兜底正文用：此时标记文本与标题标签完全重复，再铺一行等于双写。 */
export function isBareCompactionMarker(text: string | undefined): boolean {
  if (!text) return false;
  return /^\s*(?:正在(?:自动)?压缩上下文|已(?:自动)?压缩上下文|Context (?:auto-)?compacted|Compacting context)[\s.…·]*$/i.test(text);
}

export function parseCompaction(text: string | undefined): CompactionParsed | null {
  if (!text || typeof text !== 'string') return null;
  const str = text.trim();
  if (!isCompactionTitle(str)) return null;

  const isAuto = /自动压缩|auto-compacted/i.test(str);

  // 1. 完整对称百分比模式（含可选的释放百分比）
  // 例: 已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k (92.2%)
  // 或: 已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k
  const symMatch = COMPACTION_SYM_RE.exec(str);
  if (symMatch) {
    const beforeTokens = symMatch[1];
    const beforePct = symMatch[2];
    const afterTokens = symMatch[3];
    const afterPct = symMatch[4];
    const savedTokens = symMatch[5];
    let savedPct = symMatch[6];
    // 若未显式带释放百分比，但有前后百分比，则自动计算推导
    if (!savedPct && beforePct && afterPct) {
      const bNum = parseFloat(beforePct);
      const aNum = parseFloat(afterPct);
      if (Number.isFinite(bNum) && Number.isFinite(aNum)) {
        const diff = Math.max(0, bNum - aNum);
        savedPct = diff < 0.1 && diff > 0 ? '<0.1%' : `${diff.toFixed(1)}%`;
      }
    }
    return {
      isCompaction: true,
      isAuto,
      status: 'completed',
      beforeTokens,
      beforePct,
      afterTokens,
      afterPct,
      savedTokens,
      savedPct,
      fallbackTitle: symMatch[0],
    };
  }

  // 2. 纯 token 模式
  // 例: 已压缩上下文：194k → 93.5k tokens · 释放 101k
  //     Context compacted: 194k → 93.5k tokens · Saved 101k
  const tokenMatch = COMPACTION_TOKEN_RE.exec(str);
  if (tokenMatch) {
    return {
      isCompaction: true,
      isAuto,
      status: 'completed',
      beforeTokens: tokenMatch[1],
      afterTokens: tokenMatch[2],
      savedTokens: tokenMatch[3],
      fallbackTitle: tokenMatch[0],
    };
  }

  // 3. 正在压缩中
  if (/正在压缩上下文|Compacting context/i.test(str) && !/→|->|释放|Saved/i.test(str)) {
    return {
      isCompaction: true,
      isAuto,
      status: 'in_progress',
      fallbackTitle: isAuto ? '正在自动压缩上下文…' : '正在压缩上下文…',
    };
  }

  // 4. 其它带关键字的兜底完成态（剥离多行遗留的"正在压缩上下文..."）
  const cleaned = str.replace(/^(?:正在压缩上下文[….]*|Compacting context[….]*)\s*/i, '').trim();
  return {
    isCompaction: true,
    isAuto,
    status: 'completed',
    fallbackTitle: cleaned || str,
  };
}

export function isCompactionMsg(msg: {
  kind: string;
  toolKind?: string;
  toolName?: string;
  title?: string;
  text?: string;
}): boolean {
  if (msg.toolKind === 'compact' || msg.toolName === 'compact') return true;
  if (msg.kind === 'tool_call' && isCompactionTitle(msg.title)) return true;
  if (msg.kind === 'text' && isCompactionNotice(msg.text)) return true;
  return false;
}

/**
 * 引擎**压缩失败**回执签名（`Compaction failed: …` 形态，见 omp `handleCompactCommand`
 * 的 catch 分支）。行锚定：`turnTextBuffer` 是整回合缓冲，裸子串会把「正文里提到」
 * 误判成失败帧。
 *
 * 消费点：主进程加载期收敛（`reconcilePersistedMessages`）据此把**历史**上被误标成
 * `completed` 的失败卡翻成 `failed`。**收敛判据必须用它而不是「标题不可解析」** ——
 * 后者会连「修复前 catch-all 在合法成功回执上写下的卡片」一起翻红，用假失败替换假成功。
 */
const COMPACTION_FAILURE_RE = /(?:^|\n)\s*Compaction failed:/i;

export function isCompactionFailureText(text: string | undefined): boolean {
  return !!text && COMPACTION_FAILURE_RE.test(text);
}

/** Pi 1.4.0 小会话无可压缩内容的**官方精确错误**（rpc `compact` 的 error 原文）。
 *  **只认整串**：不做包含/正则泛化，避免把其它失败误判成 noop。 */
export const PI_COMPACT_TOO_SMALL_OFFICIAL = 'Nothing to compact (session too small)';

/** 小会话 noop 的中性提示文案（adapter 抛出 / renderer 降级为 info toast）。
 *  与官方错误分开：官方错误只用于识别，展示给用户的是这两条中性文案。 */
export const COMPACT_TOO_SMALL_ZH = '会话内容太少，无需压缩';
export const COMPACT_TOO_SMALL_EN = 'Nothing to compact — the session is too small';

/** 官方错误是否小会话 noop（精确匹配，忽略首尾空白）。 */
export function isPiCompactTooSmallError(text: string | undefined): boolean {
  return text?.trim() === PI_COMPACT_TOO_SMALL_OFFICIAL;
}

/** 中性提示文案是否小会话 noop（renderer 据此把 warn 降级为 info，不冒认成功）。 */
export function isCompactTooSmallMessage(text: string | undefined): boolean {
  const value = text?.trim();
  return value === COMPACT_TOO_SMALL_ZH || value === COMPACT_TOO_SMALL_EN;
}

/** OMP（oh-my-pi，Pi 同源分叉）手动压缩 noop 的引擎回执错误（`ManualCompactionNoOpError`）。
 *  已知两个变体：`Nothing to compact (session too small)`（常规路径）与
 *  `Nothing to compact (session too small or already rolled over)`（实验压缩路径）。
 *  与 Pi 的整串精确匹配不同，这里**前缀锚定**：变体随引擎版本演化、开头语义稳定；
 *  前缀位置本身挡住了 `Compaction failed: Nothing to compact …` 类失败文案（见上方
 *  红线注释 —— 那种串属于失败，不得判成 noop）。 */
export function isOmpCompactNoOpError(text: string | undefined): boolean {
  return !!text && text.trim().startsWith('Nothing to compact');
}

/** OMP 手动压缩被中止的回执错误（`CompactionCancelledError` 的默认文案）。整串精确
 *  匹配：引擎所有构造点都不带自定义 message，包装重抛（session-maintenance 的
 *  cancelled 传递链）也只保留默认值；带附加说明的串一律按失败走，宁红不误灰。 */
export function isOmpCompactCancelledError(text: string | undefined): boolean {
  return text?.trim() === 'Compaction cancelled';
}

/** OMP 手动压缩失败回执三分类的**收尾计划**（`classifyOmpCompactRejection` 的产物）。
 *  noop / cancelled 是引擎第一类结局（不是协议违约）：收 canceled 灰卡、不记
 *  protocol-mismatch；区别在 noop 还要上抛中性文案（renderer 据此降级 info toast，
 *  不冒认成功也不谎报失败），cancelled 静默返回（主动取消不是故障，卡面即全部真相）。 */
export type OmpCompactRejection =
  | { kind: 'noop'; card: readonly [string, string]; neutral: readonly [string, string] }
  | { kind: 'cancelled'; card: readonly [string, string] }
  | { kind: 'failed'; detail: string };

/** OMP 手动压缩失败回执三分类（契约 349：绝不冒认成功）。文案随计划下发，
 *  适配器侧不再各写一份。 */
export function classifyOmpCompactRejection(detail: string): OmpCompactRejection {
  if (isOmpCompactNoOpError(detail)) {
    return {
      kind: 'noop',
      card: ['未发生压缩', 'No compaction happened'],
      neutral: [COMPACT_TOO_SMALL_ZH, COMPACT_TOO_SMALL_EN],
    };
  }
  if (isOmpCompactCancelledError(detail)) {
    return { kind: 'cancelled', card: ['已中止压缩上下文', 'Context compaction aborted'] };
  }
  return { kind: 'failed', detail };
}

/**
 * 压缩卡的**通用结果标签**（不含任何诊断增量：无引擎原因、无路径、无错误码）。
 * 单一真源，供双端 `CompactionCard` 的「原因行」去重判据共用（契约 27 跨端共享纯逻辑）。
 *
 * 为什么需要 zh+en 两份与各引擎短标题：卡片标题由**主进程**在写入时刻按当时语言
 * `L(zh,en)` 定型并落库，而标签由**视图端** locale 渲染（桌面 settings.language /
 * 手机 localStorage 各自独立）。只比当前语言会跨语言双写（如手机 en 视图下
 * 「No compaction happened」+「未发生压缩」两行）。
 */
const GENERIC_COMPACTION_LABELS: readonly string[] = [
  '上下文压缩失败',
  'Context compaction failed',
  '压缩失败',
  'Compaction failed',
  '未发生压缩',
  'No compaction happened',
];

export function isGenericCompactionLabel(text: string | undefined): boolean {
  const s = (text ?? '').trim();
  return s !== '' && GENERIC_COMPACTION_LABELS.includes(s);
}
