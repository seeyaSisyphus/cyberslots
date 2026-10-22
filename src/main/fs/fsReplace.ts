/**
 * fsReplace — 工作区「搜索替换」的写盘服务（fs:replace）。
 *
 * 与 fsSearch 的分工：搜索负责找文件，替换只接收**调用方点名的文件清单**
 * （渲染层传当前搜索结果），逐个读盘 → 编译后的替换模式逐行替换 → 守卫写回。
 * 刻意不做「传一个 root 就全库替换」：扫描顺序/截断漂移会让用户看到的结果与
 * 实际被改的文件对不上，替换这种不可撤销动作必须按可见清单收口。
 *
 * 逐文件失败隔离：某个文件权限不足 / 越界 / 二进制 / 超大 / 匹配数超限时只记入
 * `failed` 并跳过该文件，其余文件照常写盘（与 VS Code 批量替换的逐文件语义一致）。
 * 替换匹配数超限时**整文件跳过、绝不写半截**。
 *
 * 日志边界：只记路径与错误摘要，绝不记文件内容或替换正文。
 */

import { readFile, stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';

import type { FsReplaceFileResult, FsReplaceRequest, FsReplaceResult } from '@shared/ipc';
import type { FsGuardRule } from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import { assertInside, SEARCH_BINARY_EXT, SEARCH_SNIFF_BYTES, writeFileChecked } from './fsService';
import { compileReplacePattern, ReplaceMatchLimitError } from './replacePattern';

/** 单文件大小上限（与 fsSearch 默认值同口径）。 */
const DEFAULT_MAX_FILE_SIZE = 1024 * 1024;
/** 写盘并发度：替换是低频重动作，并发过高只会让磁盘抖动与失败面扩大。 */
const REPLACE_CONCURRENCY = 6;

/** 有界并发映射：保持结果下标与输入一致。 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 单个文件的处理结果：null = 文件已无匹配（不是失败，无需上报）。 */
type FileOutcome =
  | { ok: true; file: FsReplaceFileResult }
  | { ok: false; failure: { path: string; relPath: string; message: string } }
  | null;

/**
 * 替换调用方点名的文件。
 *
 * @param root 会话工作区根（边界与 fsGuard 规则的判定基准）。
 * @param req 查询/替换串/模式选项 + 文件清单。
 * @param guardRules settings.fsGuard（与 fsWrite 同一份写入门禁）。
 */
export async function replaceWorkspaceText(
  root: string,
  req: FsReplaceRequest,
  guardRules: FsGuardRule[] = [],
): Promise<FsReplaceResult> {
  const files = Array.isArray(req?.files) ? req.files.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
  const query = typeof req?.query === 'string' ? req.query : '';
  const replaceText = typeof req?.replaceText === 'string' ? req.replaceText : '';
  if (!query || files.length === 0) return { files: [], replacementCount: 0, failed: [] };

  // 正则非法会在编译期抛错：整批不开始，避免半截写盘。
  const pattern = compileReplacePattern({
    query,
    replaceText,
    caseSensitive: req.caseSensitive,
    regex: req.regex,
    preserveCase: req.preserveCase,
  });
  const rootAbs = resolve(root);
  const maxFileSize = req.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  // 去重（同一文件可能被多个结果组重复点名），并保持调用方传入顺序的稳定性。
  const targets = [...new Set(files.map((p) => resolve(p)))];

  const outcomes = await mapLimit(targets, REPLACE_CONCURRENCY, async (full): Promise<FileOutcome> => {
    const relPath = relative(rootAbs, full).replace(/[\\/]+/g, '/');
    const fail = (message: string): FileOutcome => {
      log.warn('fs', 'replace skipped file', { path: full, reason: message });
      return { ok: false, failure: { path: full, relPath, message } };
    };
    try {
      // 先做边界判定再读盘：即使调用方传了越界路径，也不能把工作区外内容读进内存。
      assertInside(rootAbs, full);
      const info = await stat(full);
      if (!info.isFile()) return fail(L('目标不是文件', 'Target is not a file'));
      if (info.size > maxFileSize) {
        return fail(L('文件超过大小上限，已跳过', 'File exceeds the size limit, skipped'));
      }
      if (SEARCH_BINARY_EXT[extname(full).toLowerCase()]) {
        return fail(L('二进制文件，已跳过', 'Binary file, skipped'));
      }
      const buf = await readFile(full);
      if (buf.subarray(0, SEARCH_SNIFF_BYTES).includes(0)) {
        return fail(L('二进制文件，已跳过', 'Binary file, skipped'));
      }
      const result = pattern.replace(buf.toString('utf8'));
      if (result.count === 0) return null; // 结果已过期（文件被改过）：不算失败
      await writeFileChecked(full, result.text, rootAbs, guardRules);
      return { ok: true, file: { path: full, relPath, replacements: result.count } };
    } catch (err) {
      if (err instanceof ReplaceMatchLimitError) {
        return fail(L('匹配数量超过单文件上限，已跳过（未写入）', 'Too many matches in this file, skipped (not written)'));
      }
      // 错误正文压成单行：结果面板与 toast 都是单行截断布局，换行会撑破行高。
      const message = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
      return fail(message);
    }
  });

  const replaced: FsReplaceFileResult[] = [];
  const failed: Array<{ path: string; relPath: string; message: string }> = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.ok) replaced.push(outcome.file);
    else failed.push(outcome.failure);
  }
  replaced.sort((a, b) => a.relPath.localeCompare(b.relPath));
  failed.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    files: replaced,
    replacementCount: replaced.reduce((sum, f) => sum + f.replacements, 0),
    failed,
  };
}
