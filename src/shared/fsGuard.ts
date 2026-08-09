/**
 * fsGuard —— 敏感目录权限控制表（纯函数层，main/renderer/vitest 共用）。
 *
 * 语义：对命中规则的文件路径，编辑/删除动作按规则 effect 处理：
 *   deny    = 直接拒绝（任何模式下都不放行）；
 *   approve = 强制人工审批（即便 PermissionMode 为 auto/yolo 也不得自动放行）。
 *
 * pattern 语法（正斜杠、Windows 盘符大小写不敏感）：
 *   - 绝对路径前缀：`D:/work/secret`（命中该文件与其下所有路径）；
 *   - glob：`*` 匹配单段内任意字符，`**` 跨目录段，如 `D:/work/**`、`* /.ssh/**`；
 *   - 末尾 `/**` 与裸前缀等价；`~` 由调用侧先展开（本模块不读环境）。
 *
 * 本模块只做匹配判定，不做 realpath/符号链接解析 —— 调用侧传入前应先
 * realpath 一次（防 symlink/.. 逃逸），再把规范化后的绝对路径传进来。
 */

import type { FsGuardRule } from './types';

/** 规范化：反斜杠→正斜杠、去末尾斜杠（保留根如 `C:/`）、盘符大写。 */
export function normalizeFsPath(p: string): string {
  let out = p.trim().replace(/\\/g, '/');
  // 折叠重复斜杠（保留协议型双斜杠场景不在此列 —— 本地路径无协议）。
  out = out.replace(/\/{2,}/g, '/');
  if (/^[a-z]:\//i.test(out)) out = (out[0] ?? '').toUpperCase() + out.slice(1);
  while (out.length > 3 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/** glob → RegExp：`*` = 段内任意（不含 /），`**` = 跨段任意。 */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if ('\\^$.|?+()[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

/** 单条规则是否命中目标路径（目标已规范化）。 */
export function ruleMatches(rule: FsGuardRule, targetPath: string): boolean {
  const pat = normalizeFsPath(rule.pattern);
  if (!pat) return false;
  const target = normalizeFsPath(targetPath);
  // 末尾 `/**` 与裸前缀等价：先剥掉再做前缀语义比较（否则 `D:/w/**`
  // 漏掉 `D:/w` 本身 —— 裸前缀会命中它）。
  const bare = pat.endsWith('/**') ? pat.slice(0, -3) : pat;
  // 前缀语义：pattern 本身 或 pattern 之下。
  if (bare) {
    if (target.toLowerCase() === bare.toLowerCase()) return true;
    if (target.toLowerCase().startsWith(bare.toLowerCase() + '/')) return true;
  }
  if (!pat.includes('*')) return false;
  return globToRegExp(pat).test(target);
}

/** 按 op 过滤后找第一条命中规则；无命中返回 undefined（放行由调用侧默认策略决定）。 */
export function matchFsGuard(
  rules: FsGuardRule[],
  op: 'edit' | 'delete',
  targetPath: string,
): FsGuardRule | undefined {
  for (const r of rules) {
    if (!r || !r.ops.includes(op)) continue;
    if (ruleMatches(r, targetPath)) return r;
  }
  return undefined;
}

/** settings 迁移/消毒用：剔除缺字段的脏行，保留用户显式配置（含空表 = 用户清空）。 */
export function sanitizeFsGuardRules(input: unknown): FsGuardRule[] {
  if (!Array.isArray(input)) return [];
  const out: FsGuardRule[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Partial<FsGuardRule>;
    if (typeof r.pattern !== 'string' || !r.pattern.trim()) continue;
    const ops = Array.isArray(r.ops)
      ? r.ops.filter((o): o is 'edit' | 'delete' => o === 'edit' || o === 'delete')
      : [];
    if (!ops.length) continue;
    out.push({
      id: typeof r.id === 'string' && r.id ? r.id : `rule-${out.length + 1}`,
      pattern: r.pattern.trim(),
      ops,
      effect: r.effect === 'deny' ? 'deny' : 'approve',
    });
  }
  return out;
}
