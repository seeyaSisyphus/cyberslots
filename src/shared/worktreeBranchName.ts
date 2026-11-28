/**
 * Worktree 自定义任务分支名校验与目录 slug 生成（双端 + 主进程共享，零平台依赖）。
 */

export const MAX_WORKTREE_BRANCH_NAME_LEN = 120;

export type WorktreeBranchNameErrorCode =
  | 'whitespace'
  | 'control-char'
  | 'invalid-char'
  | 'leading-dot'
  | 'leading-dash'
  | 'leading-slash'
  | 'trailing-slash'
  | 'trailing-dot'
  | 'trailing-lock'
  | 'double-dot'
  | 'double-slash'
  | 'at-brace'
  | 'slash-dot'
  | 'bare-at'
  | 'too-long';

export type WorktreeBranchNameValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly code: WorktreeBranchNameErrorCode };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const INVALID_CHAR_RE = /[~^:?*[\]\\]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 按 Git `check-ref-format --branch` 规则与 CLI 安全约束校验分支名。
 * 空串或纯空白归一为 `normalized: ''`（表示自动命名）。
 */
export function validateWorktreeBranchName(raw: string): WorktreeBranchNameValidation {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, normalized: '' };

  if (trimmed.length > MAX_WORKTREE_BRANCH_NAME_LEN) {
    return { ok: false, code: 'too-long' };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: 'control-char' };
  }
  if (WHITESPACE_RE.test(trimmed)) {
    return { ok: false, code: 'whitespace' };
  }
  if (trimmed === '@') {
    return { ok: false, code: 'bare-at' };
  }
  if (INVALID_CHAR_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-char' };
  }
  if (trimmed.includes('@{')) {
    return { ok: false, code: 'at-brace' };
  }
  if (trimmed.includes('..')) {
    return { ok: false, code: 'double-dot' };
  }
  if (trimmed.includes('//')) {
    return { ok: false, code: 'double-slash' };
  }
  if (trimmed.startsWith('/')) {
    return { ok: false, code: 'leading-slash' };
  }
  if (trimmed.endsWith('/')) {
    return { ok: false, code: 'trailing-slash' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, code: 'leading-dash' };
  }
  if (trimmed.startsWith('.')) {
    return { ok: false, code: 'leading-dot' };
  }
  if (trimmed.endsWith('.')) {
    return { ok: false, code: 'trailing-dot' };
  }

  const segments = trimmed.split('/');
  if (segments.some((seg) => seg.startsWith('.'))) {
    return { ok: false, code: 'slash-dot' };
  }
  if (segments.some((seg) => seg.endsWith('.lock'))) {
    return { ok: false, code: 'trailing-lock' };
  }

  return { ok: true, normalized: trimmed };
}

/**
 * 将用户自定义分支名转为绝对安全的单路径段目录名（`<slug>-<hash6>`）。
 * 保证结果无 `/`、`\`、`..`、控制字符与 Windows 保留设备名。
 */
export function sanitizeWorktreeBranchSlug(branch: string, hashHex6: string): string {
  let slug = branch
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 40)
    .replace(/[.-]+$/g, '');

  if (!slug || WINDOWS_RESERVED_NAME_RE.test(slug)) {
    slug = 'branch';
  }

  const cleanHash = hashHex6.replace(/[^a-f0-9]/gi, '').toLowerCase().slice(0, 6) || '000000';
  return `${slug}-${cleanHash}`;
}
