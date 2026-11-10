/**
 * privateBypassGuard — test/ 侧薄门面。
 *
 * 判据、基线读取、AST 扫描、CLI 全部在 scripts/engine-compatibility-guard.mjs 单一真源；
 * 本文件只提供 TypeScript 类型与 re-export，不复制任何检测逻辑。
 */
import {
  collectAdapterPrivateNames as collectAdapterPrivateNamesImpl,
  diffBypasses as diffBypassesImpl,
  evaluateBypassGuard as evaluateBypassGuardImpl,
  findBypasses as findBypassesImpl,
  loadBaseline as loadBaselineImpl,
  planBaselineFromFindings as planBaselineFromFindingsImpl,
  runSelftest as runSelftestImpl,
  scanRepository as scanRepositoryImpl,
  scanTargets as scanTargetsImpl,
  writeBaseline as writeBaselineImpl,
} from '../../../scripts/engine-compatibility-guard.mjs';

export type BypassRule =
  | 'nested-unknown-as'
  | 'as-any'
  | 'as-never'
  | 'ts-ignore'
  | 'ts-expect-error'
  | 'private-member-access';

export interface BypassFinding {
  file: string;
  line: number;
  expression: string;
  hash: string;
  rules: BypassRule[];
}

export interface BypassIdentity {
  file: string;
  hash: string;
}

export interface BypassBaseline {
  version: 1;
  identities: BypassIdentity[];
}

export interface BypassDiff {
  baselineTotal: number;
  stock: number;
  covered: number;
  removed: number;
  added: BypassFinding[];
}

export interface BypassTargets {
  stockFiles: string[];
  zeroBypassFiles: string[];
  scannedFiles: number;
}

export interface BypassScan extends BypassTargets {
  stock: BypassFinding[];
  zeroBypass: BypassFinding[];
  ruleCounts: Readonly<Record<string, number>>;
}

export interface BypassReport extends BypassDiff {
  ok: boolean;
  baselineMissing: boolean;
  scannedFiles: number;
  zeroBypassFiles: number;
  zeroBypass: BypassFinding[];
  ruleCounts: Readonly<Record<string, number>>;
}

export interface BaselineUpdatePlan {
  ok: boolean;
  reason: string | null;
  diff: BypassDiff;
  next: BypassBaseline | null;
}

export interface BypassSelftestResult {
  ok: boolean;
  problems: string[];
  findings: number;
  ruleCounts: Readonly<Record<string, number>>;
}

export function findBypasses(
  file: string,
  source: string,
  privateNames?: ReadonlySet<string>,
): BypassFinding[] {
  return findBypassesImpl(file, source, privateNames ? new Set(privateNames) : new Set());
}

export function collectAdapterPrivateNames(adapterPath: string): Set<string> {
  return collectAdapterPrivateNamesImpl(adapterPath);
}

export function diffBypasses(
  findings: readonly BypassFinding[],
  baseline: BypassBaseline = { version: 1, identities: [] },
): BypassDiff {
  return diffBypassesImpl(findings, baseline);
}

export function scanTargets(root = process.cwd()): BypassTargets {
  return scanTargetsImpl(root);
}

export function scanRepository(root = process.cwd()): BypassScan {
  return scanRepositoryImpl(root);
}

export function loadBaseline(baselinePath?: string): BypassBaseline | null {
  return loadBaselineImpl(baselinePath);
}

export function planBaselineFromFindings(
  baseline: BypassBaseline | null,
  findings: readonly BypassFinding[],
  zeroBypassCount = 0,
): BaselineUpdatePlan {
  return planBaselineFromFindingsImpl(baseline, findings, zeroBypassCount);
}

export function evaluateBypassGuard(root = process.cwd()): BypassReport {
  return evaluateBypassGuardImpl(root);
}

export function writeBaseline(baselinePath: string, baseline: BypassBaseline): void {
  writeBaselineImpl(baselinePath, baseline);
}

export function runSelftest(): BypassSelftestResult {
  return runSelftestImpl();
}
