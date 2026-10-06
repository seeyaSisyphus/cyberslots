/**
 * towerBranches — 塔基准分支候选的**只读**列举器。
 *
 * ## 为什么需要它
 *
 * 开塔弹层原先要用户**手打**基准分支名（占位符 `main 或 feat/xxx`）。base 是 git
 * 引用，手打的两种失败模式都不好收场：
 *
 *   · **拼错**：引擎 `prepareUserBase` 对「分支不存在」不是报错，而是
 *     `createBaseBranch` → `git checkout -b` **切走用户主检出**并把未提交改动
 *     提交进去（`towerService.ts:393-410`）。主进程 `assertTowerBaseSafe` 虽已在
 *     下发前拦下，但用户拿到的是一句「分支不存在」，仍然不知道该填什么 —— 提示
 *     了错误却没给出出路。
 *   · **串味**：输入框是自由文本，草稿会经 IME/焦点切换被带进来（实测：整段
 *     中文正文进了那个框）。当年只能靠一条「全角标点启发式」去猜，猜不中就是
 *     一段正文被当成分支名下发。
 *
 * 下拉把**合法的取值集合**直接摆出来：从构造上消灭拼错（只能选已有的），也消灭
 * 串味（没有可打字的输入面）。
 *
 * ## 只读是安全边界（与 `towerSnapshot` 同规矩）
 *
 * 只跑**纯查询** git 子命令，绝不 checkout / branch / commit / worktree。分支名是
 * 用户数据，**原样透出**：不做大小写归一、不重排、不裁剪（重排会让「我明明建了
 * 这个分支」变成「列表里找不到」）。
 *
 * ## 三态必须区分（谎报比报错更糟）
 *
 *   · `not-a-repo`  —— 不是 git 工作树。塔要 git（每个任务一个检出），主进程
 *     `assertTowerBaseSafe` 会拒绝开塔；这里**提前如实告知**，不让用户白点一次
 *     再吃一个报错。
 *   · `unavailable` —— git 本身跑不起来（未安装 / 超时）。**绝不与「没有分支」
 *     混为一谈**：谎报空列表会让用户以为仓库是干净的，从而去别处找原因。
 *   · `ok`          —— 拿到列表。`current === null` 表示**游离 HEAD**（不在任何
 *     分支上）：引擎 `store.init` 此时会抛「cannot determine the base branch from
 *     a detached HEAD — pass the base branch explicitly」，故 UI 必须要求**显式
 *     选择**，不能留空默认。
 *
 * ## 取哪一级的 HEAD
 *
 * 用 `resolveTowerRepoRoot(cwd)` 而非原始 cwd —— 引擎的 `store.checkedOutBranch()`
 * 与 base 兜底都作用于 `repoRoot`，隔离检出（cwd 在 `.tower/worktrees/wt-N/`）内的
 * 会话必须与引擎看到同一条分支，否则 UI 默认值与引擎实际落盘值会分叉。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { TowerBranchList } from '@shared/types';

import { log } from '../log/logger';
import { resolveTowerRepoRoot } from './towerSnapshot';

const SCOPE = 'tower';

/** git 子命令超时（与 `assertTowerBaseSafe` 的 8s 同档：本地查询，超时即视为不可用）。 */
const GIT_TIMEOUT_MS = 8000;

/** 分支列表的 stdout 上限。默认 1MiB 在「分支极多」的仓库上会直接抛 maxBuffer —— 
 *  这不是错误场景，是合法输入，故放宽到 8MiB（够约 20 万条分支名）。 */
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

interface GitResult {
  ok: boolean;
  out: string;
}

/** 跑一条**只读** git 命令。绝不抛错 —— 调用方按 `ok` 分流（失败要如实归因）。 */
async function gitRead(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout } = await promisify(execFile)('git', ['-C', cwd, ...args], {
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER,
      // 只读查询不取索引锁：避免与用户/引擎正在跑的 git 操作互等。
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return { ok: true, out: String(stdout) };
  } catch (err) {
    return { ok: false, out: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 列举该会话工作目录所在仓库的本地分支。
 *
 * 返回结构见 `TowerBranchList`。**不抛错**：任何异常都降级为 `ok: false` + reason，
 * 由 UI 如实呈现（开塔弹层不该因为一次列举失败就崩掉）。
 */
export async function readTowerBranches(cwd: string): Promise<TowerBranchList> {
  // 引擎的 base 是**仓库根**级概念，故分支/HEAD 一律在 repoRoot 上取（见模块头注释）。
  const repoRoot = resolveTowerRepoRoot(cwd);

  const inside = await gitRead(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out.trim() !== 'true') {
    // 区分「不是仓库」与「git 跑不起来」：两者的下一步动作完全不同（前者要
    // git init，后者要装/修 git），不能合并成一个原因。
    //
    // 判据刻意**不看 git 的报错文本** —— git 的输出是本地化的（中文 Windows 上
    // 是「不是 git 仓库」），按文本分流会随 locale 静默失效。改用一个独立探针：
    // git 自己能跑起来吗？跑不起来 = unavailable，跑得起来 = 就是没仓库。
    const probe = await gitRead(repoRoot, ['--version']);
    if (!probe.ok) {
      log.warn(SCOPE, 'tower branch list: git unavailable', { repoRoot });
      return { ok: false, reason: 'unavailable', current: null, branches: [] };
    }
    return { ok: false, reason: 'not-a-repo', current: null, branches: [] };
  }

  // 本地分支（`refs/heads/` 只含本地分支：远程跟踪引用与标签都不是合法的 base，
  // 引擎 `assertLocalBaseBranch` 明确拒收）。
  const refs = await gitRead(repoRoot, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads/',
  ]);
  if (!refs.ok) {
    log.warn(SCOPE, 'tower branch list: for-each-ref failed', { repoRoot });
    return { ok: false, reason: 'unavailable', current: null, branches: [] };
  }
  const branches = refs.out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // 当前分支：游离 HEAD 时 `symbolic-ref` 以非零码退出（这正是我们要的判据 ——
  // `rev-parse --abbrev-ref HEAD` 会回字面量 "HEAD"，把它当分支名是造假）。
  const head = await gitRead(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const current = head.ok ? head.out.trim() || null : null;

  return { ok: true, current, branches };
}
