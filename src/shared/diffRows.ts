/**
 * 行级 diff 共享真源（桌面 renderer + 手机端 PWA 唯一实现，WS-B 梯队 3.1 下沉）。
 *
 * 下沉等价性依据（迁移前实测，非推测）：
 *   - 桌面 components/workspace/diffRows.ts 与移动端 mobile/src/components/workspace/
 *     diffRows.ts 逐行比对：移动端恰为桌面版删去本文件「AlignedRow / alignRows」整块
 *     （原第 99–137 行）后的逐字节子集（子集关系已用脚本验证 byte-identical），
 *     除 alignRows（仅桌面消费、纯增量）外无任何语义分歧 —— 因此直接取桌面版为基线，
 *     不裁决、不改写任何一行既有实现，双端输出逐字节等价。
 *   - 迁移前后由 src/shared/diffRows.test.ts 钉死：两端既有用例合并 + 32 组边界 golden
 *     （inline snapshot，文本走 JSON.stringify 逐字节可辨）+ 5000 行降级/阈值用例。
 *
 * 依赖纪律：纯函数 / 纯类型，零 react / electron / zustand / DOM / node 内建依赖
 *  （scripts/check-reuse.mjs R2 守门）；renderer / mobile 一律经 @shared/diffRows 消费。
 */
/** 行级 diff 工具 — DiffView（变更对照）与 FilePreview（编辑器行标记）共用。
 *  统一 LCS 回溯出 ctx/add/del 行序列，避免两处各自实现导致口径漂移。 */

export type Row = { t: 'ctx' | 'add' | 'del'; text: string; oldN?: number; newN?: number };

/** foldRows 的输出段：hunk = 改动块（含上下 context 行）；gap = 折叠的未改动区
 *  （rows 保留原文，UI 展开时直接渲染，无需重算）。 */
export type DiffSegment = { t: 'hunk' | 'gap'; rows: Row[] };

/** 超过该行数降级：LCS 是 O(n·m)，大文件逐行回溯会卡 UI。 */
export const DIFF_MAX_LINES = 3000;

export function splitLines(s: string | null): string[] {
  if (s == null) return [];
  if (!s.length) return [];
  // 同时兼容 CRLF / CR / LF 三种行尾，并剥除分隔后残留的 '\r'。
  // git show HEAD:... 在 Windows + git autocrlf 默认下会带 CRLF，
  // 而 CodeMirror 的草稿走 LF。不归一化时 a[i] === b[j] 全 false，
  // LCS 会把整文件判成 add+del → 表现为「打开 M 文件全是修改色」
  // 且行号偏移一格。
  return s.split(/\r\n|\n|\r/).map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/** LCS 回溯出统一 diff 行序列；超大文件降级为「全删+全增」避免卡顿。 */
export function buildRows(before: string | null, after: string | null): Row[] {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    const rows: Row[] = [];
    a.forEach((t, i) => rows.push({ t: 'del', text: t, oldN: i + 1 }));
    b.forEach((t, i) => rows.push({ t: 'add', text: t, newN: i + 1 }));
    return rows;
  }
  const n = a.length;
  const m = b.length;
  // LCS 长度表
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  // 回溯生成行
  const rows: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ t: 'ctx', text: a[i]!, oldN: i + 1, newN: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      rows.push({ t: 'del', text: a[i]!, oldN: i + 1 });
      i++;
    } else {
      rows.push({ t: 'add', text: b[j]!, newN: j + 1 });
      j++;
    }
  }
  while (i < n) rows.push({ t: 'del', text: a[i]!, oldN: ++i });
  while (j < m) rows.push({ t: 'add', text: b[j]!, newN: ++j });
  return rows;
}

/**
 * 未改动折叠（对照 codex「N unmodified lines」）：每个改动块带上下 context 行
 * 上下文，间隔 ≤ 2*context 的相邻块合并为一个 hunk；更长的未改动区折叠为 gap
 * 段（UI 渲染为可展开灰条）。无改动行时整文件作为单个 hunk 返回（不折叠）。
 * 纯函数 O(n)，折叠后 DOM 行数只随改动规模增长，大文件不再整文件平铺。
 */
export function foldRows(rows: Row[], context = 3): DiffSegment[] {
  const changes: number[] = [];
  for (let i = 0; i < rows.length; i++) if (rows[i]!.t !== 'ctx') changes.push(i);
  if (changes.length === 0) return rows.length > 0 ? [{ t: 'hunk', rows }] : [];
  const segments: DiffSegment[] = [];
  let i = Math.max(0, changes[0]! - context);
  if (i > 0) segments.push({ t: 'gap', rows: rows.slice(0, i) });
  let k = 0;
  while (k < changes.length) {
    let end = Math.min(rows.length, changes[k]! + context + 1);
    k++;
    // 与下一改动块之间的 ctx 行 ≤ 2*context：展开也不过全显示，直接并入同 hunk。
    while (k < changes.length && changes[k]! - changes[k - 1]! - 1 <= 2 * context) {
      end = Math.min(rows.length, changes[k]! + context + 1);
      k++;
    }
    segments.push({ t: 'hunk', rows: rows.slice(i, end) });
    i = end;
    if (k < changes.length) {
      const gapEnd = changes[k]! - context;
      segments.push({ t: 'gap', rows: rows.slice(i, gapEnd) });
      i = gapEnd;
    }
  }
  if (i < rows.length) segments.push({ t: 'gap', rows: rows.slice(i) });
  return segments;
}

/** 两栏 diff 的对齐行：before = 编辑前（左右模式的左侧 / 上下模式的上侧），
 *  after = 编辑后；null = 该侧在这一对齐行没有内容（UI 渲染为占位填充行）。 */
export interface AlignedRow {
  before: Row | null;
  after: Row | null;
}

/**
 * 把统一 diff 行序列折成两栏对齐行（DiffView 左右/上下对照用）：
 * ctx 行两侧共享同一行；每个最大非 ctx 连续块内，del 与 add 按各自出现顺序
 * 一一配对，长短不齐时短侧补 null（UI 画斜纹占位行）。
 * 纯函数 O(n)：两栏视图靠它保证两侧逐行等高，纵向滚动同步依赖严格对齐。
 */
export function alignRows(rows: Row[]): AlignedRow[] {
  const out: AlignedRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.t === 'ctx') {
      out.push({ before: r, after: r });
      i++;
      continue;
    }
    // LCS 回溯按 dp 择优推入，块内 del/add 可能交错（del,add,del…）：
    // 先按类型分桶，再按序配对，两类各自的顺序都保留。
    const dels: Row[] = [];
    const adds: Row[] = [];
    while (i < rows.length && rows[i]!.t !== 'ctx') {
      const cur = rows[i]!;
      if (cur.t === 'del') dels.push(cur);
      else adds.push(cur);
      i++;
    }
    const pairs = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairs; k++) out.push({ before: dels[k] ?? null, after: adds[k] ?? null });
  }
  return out;
}

/** 编辑器行标记：add = 纯新增行（绿），mod = 修改块内的新行（琥珀，
 *  VS Code 把相邻 del+add 合并为修改）；dels = 纯删除块关联的新行号
 *  （该行上方有被删除行，红条；文件尾删除则落在最后一行）。 */
export type LineDiffKind = 'add' | 'mod';

export interface LineDiff {
  /** 1-based 当前文件行号 → 变更类型。 */
  rows: Map<number, LineDiffKind>;
  /** 纯删除块关联行号集合。 */
  dels: Set<number>;
}

export const EMPTY_LINE_DIFF: LineDiff = { rows: new Map(), dels: new Set() };

/** base = HEAD 版本内容（null = 新增/未跟踪/非 git，按全新增处理）。 */
export function computeLineDiff(base: string | null, current: string): LineDiff {
  const a = splitLines(base);
  const b = splitLines(current);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return EMPTY_LINE_DIFF;
  const rows = buildRows(base, current);
  const out: Map<number, LineDiffKind> = new Map();
  const dels = new Set<number>();
  const total = Math.max(1, b.length);
  let newLine = 0;
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.t === 'ctx') {
      newLine++;
      i++;
      continue;
    }
    let hasDel = false;
    const addLines: number[] = [];
    let j = i;
    while (j < rows.length && rows[j]!.t !== 'ctx') {
      if (rows[j]!.t === 'del') hasDel = true;
      else addLines.push(newLine + addLines.length + 1);
      j++;
    }
    if (addLines.length > 0) {
      // del+add 相邻 = 修改块（琥珀），纯新增 = 绿色。
      const kind: LineDiffKind = hasDel ? 'mod' : 'add';
      for (const ln of addLines) out.set(ln, kind);
    } else if (hasDel) {
      // 纯删除块：红条挂到块后第一个新行；文件尾则最后一行。
      dels.add(Math.min(newLine + 1, total));
    }
    newLine += addLines.length;
    i = j;
  }
  return { rows: out, dels };
}
