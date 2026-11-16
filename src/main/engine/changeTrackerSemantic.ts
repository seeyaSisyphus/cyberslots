import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

import { relativePathOr } from '../util/pathFlavor';
import { JS_TEMPLATE_EXTENSIONS, type TurnFileStat } from './changeTrackerTypes';

/** blob hash 相等判定（null = 该侧不存在）。兼容旧版缩写 hash（≥7 字符前缀匹配）。 */
export function sameBlobHash(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 7 && long.startsWith(short);
}

/** 回合 stats 的载入校验：逐项丢弃坏条目（旧台账 / 手工损坏不阻断整回合）。 */
export function normalizeTurnStats(value: unknown): Record<string, TurnFileStat> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, TurnFileStat> = {};
  for (const [rel, raw] of Object.entries(value as Record<string, unknown>)) {
    const e = raw as Partial<TurnFileStat> | null;
    if (!e || typeof e !== 'object') continue;
    if (typeof e.adds !== 'number' || typeof e.dels !== 'number') continue;
    if (e.status !== 'modified' && e.status !== 'added' && e.status !== 'deleted') continue;
    if (e.afterHash !== null && typeof e.afterHash !== 'string') continue;
    if (e.tier !== 'E1' && e.tier !== 'E2' && e.tier !== 'E3' && e.tier !== 'E4') continue;
    const stat: TurnFileStat = {
      adds: e.adds,
      dels: e.dels,
      status: e.status,
      afterHash: e.afterHash,
      tier: e.tier,
    };
    if (typeof e.afterHashKnown === 'boolean') stat.afterHashKnown = e.afterHashKnown;
    if (typeof e.verified === 'boolean') stat.verified = e.verified;
    if (typeof e.fmtAdds === 'number') stat.fmtAdds = e.fmtAdds;
    if (typeof e.fmtDels === 'number') stat.fmtDels = e.fmtDels;
    if (typeof e.fmtOnly === 'boolean') stat.fmtOnly = e.fmtOnly;
    out[rel] = stat;
  }
  return out;
}

export function normRel(root: string, abs: string): string {
  return relativePathOr(root, abs).split(/[\\/]/).join('/');
}

export function safeRead(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 含 NUL 即视为二进制 —— 文本三方合并不适用（merge-file 会产出乱码）。 */
export function isBinaryish(content: string): boolean {
  return content.includes('\0');
}

/** needle 在 text 中出现的次数（非重叠；空 needle 视作 0 —— 回执必须非空）。 */
export function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/** 回执重放结果的确定性字节候选：原始 / CRLF↔LF / 去加 BOM。 */
export function blobHashCandidates(content: string): string[] {
  const out = new Set<string>();
  out.add(content);
  const lf = content.replace(/\r\n/g, '\n');
  out.add(lf);
  out.add(lf.replace(/\n/g, '\r\n'));
  for (const variant of [...out]) {
    if (variant.startsWith('\uFEFF')) out.add(variant.slice(1));
    else out.add('\uFEFF' + variant);
  }
  return [...out];
}

/** patch（-U0）里某一侧的变更行号（1-based）。 */
export function hunkChangedLines(patch: string, side: 'from' | 'to'): number[] {
  const out: number[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of patch.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    const start = Number(side === 'from' ? m[1] : m[3]);
    const rawCount = side === 'from' ? m[2] : m[4];
    const count = rawCount === undefined ? 1 : Number(rawCount);
    for (let i = 0; i < count; i += 1) out.push(start + i);
  }
  return out;
}

/** JS/TS（及反引号字符串语言）里「行首位于模板字面量内部」的行号。 */
function templateLiteralStartLines(text: string, expressions: boolean): Set<number> {
  type Frame = { kind: 'code'; brace: number } | { kind: 'template' };
  const out = new Set<number>();
  const stack: Frame[] = [{ kind: 'code', brace: 0 }];
  const inTemplate = (): boolean => stack.some((f) => f.kind === 'template');
  let line = 1;
  let i = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      line += 1;
      if (inTemplate()) out.add(line);
      lineComment = false;
      i += 1;
      continue;
    }
    if (lineComment) {
      i += 1;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && text[i + 1] === '/') {
        blockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    const top = stack[stack.length - 1]!;
    if (top.kind === 'template') {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      if (expressions && ch === '$' && text[i + 1] === '{') {
        stack.push({ kind: 'code', brace: 1 });
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      lineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      blockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '{') {
      top.brace += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (top.brace > 0) top.brace -= 1;
      if (top.brace === 0 && stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
  return out;
}

/** Rust raw string（`r"…"` / `r#"…"#`，可跨行）的行首内部判定。 */
function rustRawStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let open: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (open !== null) out.add(i + 1);
    const line = lines[i]!;
    let j = 0;
    while (j < line.length) {
      if (open === null) {
        const m = /^r(#*)"/.exec(line.slice(j));
        if (m) {
          open = m[1]!.length;
          j += m[0].length;
          continue;
        }
        j += 1;
        continue;
      }
      const close = `"${'#'.repeat(open)}`;
      const idx = line.indexOf(close, j);
      if (idx < 0) break;
      j = idx + close.length;
      open = null;
    }
  }
  return out;
}

/** C# verbatim string（`@"…"`，内部 `""` 为转义引号）的行首内部判定。 */
function verbatimStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let inside = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (inside) out.add(i + 1);
    const line = lines[i]!;
    for (let j = 0; j < line.length; j += 1) {
      if (!inside) {
        if (line[j] === '@' && line[j + 1] === '"') {
          inside = true;
          j += 1;
        }
      } else if (line[j] === '"') {
        if (line[j + 1] === '"') j += 1;
        else inside = false;
      }
    }
  }
  return out;
}

/** 原文中「行首位于跨行字面量内部」的行号（1-based）。 */
export function multilineLiteralStartLines(text: string, ext: string): Set<number> {
  if (ext === '.rs') return rustRawStringStartLines(text);
  if (ext === '.cs') return verbatimStringStartLines(text);
  return templateLiteralStartLines(text, JS_TEMPLATE_EXTENSIONS.has(ext));
}

/** 「纯格式」行级守卫（B）。 */
export function isEdgeWhitespaceOnlyPatch(
  patch: string,
  rel: string,
  fromText: string | null,
  toText: string | null,
): boolean {
  if (patch.includes('Binary files ') || patch.includes('GIT binary patch')) return false;
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  if (removed.length === 0 && added.length === 0) return false;
  const changedLines = [...removed, ...added];
  if (changedLines.some((l) => /["'`]/.test(l))) return false;
  const normalized = (lines: string[]): string[] =>
    lines
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .sort();
  const r = normalized(removed);
  const a = normalized(added);
  if (r.length !== a.length) return false;
  for (let i = 0; i < r.length; i++) {
    if (r[i] !== a[i]) return false;
  }
  if (fromText === null && toText === null) return false;
  const ext = extname(rel).toLowerCase();
  if (fromText !== null) {
    const risk = multilineLiteralStartLines(fromText, ext);
    if (hunkChangedLines(patch, 'from').some((n) => risk.has(n))) return false;
  }
  if (toText !== null) {
    const risk = multilineLiteralStartLines(toText, ext);
    if (hunkChangedLines(patch, 'to').some((n) => risk.has(n))) return false;
  }
  return true;
}

/** 文件的语义行数（B）：list() 与 accept() 共用同一口径。 */
export function semanticCounts(
  turnStats: readonly TurnFileStat[],
  fallback: { adds: number; dels: number },
): { adds: number; dels: number } {
  if (turnStats.length === 0) return { adds: fallback.adds, dels: fallback.dels };
  let adds = 0;
  let dels = 0;
  for (const x of turnStats) {
    if (x.fmtOnly === true) continue;
    adds += x.adds;
    dels += x.dels;
  }
  return { adds, dels };
}
