/**
 * gitBypass — 「旁路必须留痕」的账本单一真源（`<git-common-dir>/cs-land-bypass.jsonl`）。
 *
 * 只做记账，不承载任何阻断逻辑。历史上这两个助手住在
 * `scripts/git-hooks/reference-transaction.mjs`（main 合入回执钩子）里，该钩子已下线
 * （用户决策：本地 main 提交不再被合入回执拦截，隔离 worktree 由产品自身功能按需使用），
 * 仍在用它们的是 `commit-msg` 的 `CS_COMMIT_BYPASS_REASON` 旁路与诊断周报的账本统计。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export function bypassLogPath(gitCommonDir) {
  return path.join(gitCommonDir, 'cs-land-bypass.jsonl');
}

export function appendBypassRecord(gitCommonDir, record) {
  const logFile = bypassLogPath(gitCommonDir);
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8');
}
