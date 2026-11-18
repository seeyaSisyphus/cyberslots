/**
 * semver — 引擎域唯一语义化版本解析、比较与区间匹配源（收编 4 份既有实现）。
 *
 * 兼容口径：
 *  - 支持可选前导 `v` 与缺省 patch（`2.6` -> `2.6.0`）；
 *  - prerelease 稳定版 > 预发布版；同主次修订时按 `.` 分段逐段比对（纯数字按数值比）；
 *  - 支持从 CLI 横幅文本提取首枚 semver（如 `2.1.322 (Claude Code)`）；
 *  - 区间语法：`>=1.2.0 <2.0.0` / `^2.1.0` / `~0.1.3` / `*` / 逗号或 `||` 分隔子句。
 */

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[] | null;
  readonly prereleaseRaw: string | null;
  readonly raw: string;
}

const STRICT_SEMVER_RE = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/;
const EMBEDDED_SEMVER_RE = /v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export function parseSemver(raw: string | undefined): ParsedSemver | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = STRICT_SEMVER_RE.exec(trimmed);
  if (!m) return undefined;
  const prereleaseRaw = m[4] ?? null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
    prerelease: prereleaseRaw ? prereleaseRaw.split('.') : null,
    prereleaseRaw,
    raw: trimmed,
  };
}

export function extractSemver(raw: string | undefined): ParsedSemver | undefined {
  const strict = parseSemver(raw);
  if (strict) return strict;
  if (!raw) return undefined;
  const m = EMBEDDED_SEMVER_RE.exec(raw);
  if (!m) return undefined;
  const prereleaseRaw = m[4] ?? null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: prereleaseRaw ? prereleaseRaw.split('.') : null,
    prereleaseRaw,
    raw: raw.trim(),
  };
}

export function parseSemverTriplet(raw: string | undefined): [number, number, number] {
  const parsed = extractSemver(raw);
  return parsed ? [parsed.major, parsed.minor, parsed.patch] : [0, 0, 0];
}

/** 仅比较主/次/修订三段数值（CLI 功能开关版本门用：2.1.220-rc.1 仍视同 >= 2.1.220）。 */
export function compareSemverTriplet(a: string, b: string): number {
  const [aMaj, aMin, aPat] = parseSemverTriplet(a);
  const [bMaj, bMin, bPat] = parseSemverTriplet(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

function comparePrereleaseSegments(a: readonly string[], b: readonly string[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const sa = a[i];
    const sb = b[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const isNumA = /^\d+$/.test(sa);
    const isNumB = /^\d+$/.test(sb);
    if (isNumA && isNumB) {
      const diff = Number(sa) - Number(sb);
      if (diff !== 0) return diff;
    } else if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/** 比较两个版本字符串；稳定版大于同号预发布版；不可解析时退回 localeCompare。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (!pa.prerelease && !pb.prerelease) return 0;
    if (!pa.prerelease) return 1;
    if (!pb.prerelease) return -1;
    return comparePrereleaseSegments(pa.prerelease, pb.prerelease);
  }
  return a.localeCompare(b);
}

function matchSingleComparator(version: ParsedSemver, clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed || trimmed === '*') return true;
  if (trimmed.startsWith('^')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (compareSemver(version.raw, base.raw) < 0) return false;
    if (base.major > 0) return version.major === base.major;
    if (base.minor > 0) return version.major === 0 && version.minor === base.minor;
    return version.major === 0 && version.minor === 0 && version.patch === base.patch;
  }
  if (trimmed.startsWith('~')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    return (
      compareSemver(version.raw, base.raw) >= 0 &&
      version.major === base.major &&
      version.minor === base.minor
    );
  }
  const opMatch = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!opMatch) return false;
  const op = opMatch[1] ?? '=';
  const target = parseSemver(opMatch[2]);
  if (!target) return false;
  const cmp = compareSemver(version.raw, target.raw);
  switch (op) {
    case '>=':
      return cmp >= 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '<':
      return cmp < 0;
    case '=':
      return cmp === 0;
    default:
      return false;
  }
}

/** 判定版本是否满足给定 semver 区间表达式；版本未知时除通配符 `*` 外一律返回 false。 */
export function satisfiesVersionRange(version: string | undefined, range: string): boolean {
  const trimmedRange = range.trim();
  if (!trimmedRange || trimmedRange === '*') return true;
  const parsed = extractSemver(version);
  if (!parsed) return false;
  const orBranches = trimmedRange.split('||');
  return orBranches.some((branch) => {
    const clauses = branch.trim().split(/[\s,]+/).filter(Boolean);
    return clauses.length > 0 && clauses.every((clause) => matchSingleComparator(parsed, clause));
  });
}
