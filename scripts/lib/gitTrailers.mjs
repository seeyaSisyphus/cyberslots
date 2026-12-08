import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export const DEFECT_CLASSES = [
  'wire-shape',
  'semantic-misread',
  'stateful-turn',
  'stateful-usage',
  'stateful-bg',
  'stateful-compaction',
  'stateful-question',
  'stateful-steer',
  'capability-catalog',
  'platform-install',
  'refactor-collateral',
  'perf',
  'ui',
  'other',
];

export const FOUND_BY_VALUES = [
  'user',
  'ci',
  'replay',
  'model-test',
  'flight-recorder',
  'perf-log',
  'review',
  'manual',
];

const EXPECTED_JSON_RE = /^test\/snapshots\/.+\/expected\.json$/u;
const FIX_SUBJECT_RE = /^fix(?:\([^)]+\))?!?:/iu;
const P2_FLIP_SUBJECT_RE = /(?:\bp2\b.*(?:flip|翻转|authoritative)|(?:flip|翻转).*\b(?:authoritative|kernel)\b)/iu;
const TRIVIAL_REASON_RE = /^(?:false|no|none|null|undefined|n\/a|na|无|-|\.+)$/iu;

/** 解析提交信息尾注（支持标准 git trailers 格式 `Key: Value`）。 */
export function parseTrailers(message) {
  const trailers = new Map();
  const lines = String(message ?? '').split(/\r?\n/u);
  for (const raw of lines) {
    const line = raw.trim();
    const m = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/u.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (!trailers.has(key)) trailers.set(key, []);
    trailers.get(key).push(val);
  }
  return trailers;
}

export function isExpectedSnapshotPath(relPath) {
  return EXPECTED_JSON_RE.test(String(relPath ?? '').replace(/\\/gu, '/'));
}

export function isValidBehaviorChangeReason(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed.length > 0 && !TRIVIAL_REASON_RE.test(trimmed);
}

export function isP2FlipCommit(message, trailers = parseTrailers(message)) {
  const refactorKind = (trailers.get('refactor-kind') ?? []).join(' ').toLowerCase();
  if (refactorKind.includes('p2-flip') || refactorKind.includes('flip-delete')) return true;
  if (trailers.has('p2-flip')) return true;
  const subject = String(message ?? '').split(/\r?\n/u)[0] ?? '';
  return P2_FLIP_SUBJECT_RE.test(subject);
}

/**
 * 校验单次提交是否符合 P0 提交纪律：
 *   1. `fix` 提交必须携带合法 `Defect-Class:` 与 `Found-By:`；
 *   2. 修改 `test/snapshots/.../expected.json` 必须携带真实 `Behavior-Change:`；
 *   3. P2 翻转/删除提交禁止出现 `expected.json` diff。
 */
export function validateCommitPolicy({ message, changedFiles = [], baselineRegressions = [] }) {
  const errors = [];
  const msg = String(message ?? '').trim();
  const subject = msg.split(/\r?\n/u)[0] ?? '';
  const trailers = parseTrailers(msg);
  const expectedFiles = changedFiles.filter(isExpectedSnapshotPath);

  if (baselineRegressions.length > 0) {
    const reasons = (trailers.get('baseline-regression') ?? []).filter(isValidBehaviorChangeReason);
    if (reasons.length === 0) {
      errors.push(
        `基线/白名单债务膨胀或删除必须在提交信息尾注写明有效 Baseline-Regression: <理由>；检出：${baselineRegressions.slice(0, 3).join('；')}`,
      );
    }
  }

  if (expectedFiles.length > 0) {
    if (isP2FlipCommit(msg, trailers)) {
      errors.push(
        `P2 翻转/删除提交严禁修改 expected.json（${expectedFiles.slice(0, 3).join(', ')}）；行为变更必须独立提交`,
      );
    } else {
      const bc = (trailers.get('behavior-change') ?? []).filter(isValidBehaviorChangeReason);
      if (bc.length === 0) {
        errors.push(
          `改动 ${expectedFiles.slice(0, 3).join(', ')} 必须在提交信息尾注带有效 Behavior-Change: <理由>`,
        );
      }
    }
  }

  if (FIX_SUBJECT_RE.test(subject)) {
    const dc = (trailers.get('defect-class') ?? []).filter(Boolean);
    const fb = (trailers.get('found-by') ?? []).filter(Boolean);
    if (dc.length === 0) {
      errors.push(`fix 提交缺少 Defect-Class trailer（可选：${DEFECT_CLASSES.join(' | ')}）`);
    } else if (!dc.every((v) => DEFECT_CLASSES.includes(v))) {
      errors.push(`Defect-Class 取值无效「${dc.join(', ')}」，可选：${DEFECT_CLASSES.join(' | ')}`);
    }
    if (fb.length === 0) {
      errors.push(`fix 提交缺少 Found-By trailer（可选：${FOUND_BY_VALUES.join(' | ')}）`);
    } else if (!fb.every((v) => FOUND_BY_VALUES.includes(v))) {
      errors.push(`Found-By 取值无效「${fb.join(', ')}」，可选：${FOUND_BY_VALUES.join(' | ')}`);
    }
  }

  return errors;
}

export function resolveGitDir(cwd) {
  return execFileSync('git', ['rev-parse', '--git-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function resolveGitCommonDir(cwd) {
  const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return path.resolve(cwd, raw);
}

/** 判定给定目录是否 git 主工作树（linked worktree 的 git-dir 与 git-common-dir 不同）。 */
export function isMainWorktree(cwd) {
  try {
    const gitDir = path.resolve(cwd, resolveGitDir(cwd));
    const commonDir = resolveGitCommonDir(cwd);
    const realGit = existsSync(gitDir) ? realpathSync(gitDir) : gitDir;
    const realCommon = existsSync(commonDir) ? realpathSync(commonDir) : commonDir;
    if (realGit !== realCommon) return false;
    const dotGit = path.join(cwd, '.git');
    return existsSync(dotGit) && statSync(dotGit).isDirectory();
  } catch {
    return false;
  }
}
