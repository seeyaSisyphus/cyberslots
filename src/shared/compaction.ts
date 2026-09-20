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
