#!/usr/bin/env node
/**
 * commit-msg git hook — P0 提交信息与行为变更校验：
 *   1. fix 提交必须带 `Defect-Class:` 与 `Found-By:` trailers；
 *   2. 改动 `test/snapshots/.../expected.json` 必须带有效 `Behavior-Change:` trailer；
 *   3. P2 翻转/删除提交不得带 `expected.json` diff。
 *
 * 旁路：`CS_COMMIT_BYPASS_REASON="<理由>"`（追加记账到 `<git-common-dir>/cs-land-bypass.jsonl`）。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveGitCommonDir, validateCommitPolicy } from '../lib/gitTrailers.mjs';
import { appendBypassRecord, bypassLogPath } from '../lib/gitBypass.mjs';
import { collectStagedBaselineRegressions } from '../lib/baselineDiff.mjs';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

function runGit(cwd, args) {
  return spawnSync('git', ['-c', 'diff.relative=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function splitNulPaths(stdout) {
  return String(stdout ?? '').split('\0').filter(Boolean);
}

function stagedFilesAgainst(cwd, ref = null, extraArgs = []) {
  const args = ['diff', '--cached', '--name-only', '--no-renames', '-z', ...extraArgs];
  if (ref) args.push(ref);
  args.push('--');
  const res = runGit(cwd, args);
  if (res.error || res.status !== 0) {
    const detail = res.error?.message || (res.stderr || '').trim() || `exit ${res.status}`;
    return { ok: false, error: detail, files: [] };
  }
  return { ok: true, files: splitNulPaths(res.stdout) };
}

function diffTrees(cwd, fromRef, toRef) {
  const res = runGit(cwd, ['diff', '--name-only', '--no-renames', '-z', fromRef, toRef, '--']);
  if (res.error || res.status !== 0) return null;
  return new Set(splitNulPaths(res.stdout));
}

function readMergeParents(cwd) {
  const res = runGit(cwd, ['rev-parse', '--git-path', 'MERGE_HEAD']);
  if (res.error || res.status !== 0) return [];
  const raw = String(res.stdout ?? '').trim();
  if (!raw) return [];
  const mergeHeadPath = path.resolve(cwd, raw);
  if (!existsSync(mergeHeadPath)) return [];
  let text;
  try {
    text = readFileSync(mergeHeadPath, 'utf8');
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  // 任意非空行不是合法 SHA-1/SHA-256（半残/损坏 MERGE_HEAD）→ 整文件 fail-closed 不豁免
  if (lines.length === 0 || !lines.every((s) => COMMIT_SHA_RE.test(s))) return [];
  return lines;
}

/**
 * 枚举 HEAD 与某个 merge parent 的全部共同祖先：
 * - `{ kind: 'bases', bases }`：全部 merge-base（含 criss-cross 多基场景）；
 * - `{ kind: 'unrelated' }`：仅当 `git merge-base --all` 精确返回退出码 1（无共同祖先）；
 * - `{ kind: 'error' }`：任意其他错误 / 异常 / 非法输出，一律 fail-closed。
 */
function resolveMergeBases(cwd, parent) {
  const res = runGit(cwd, ['merge-base', '--all', 'HEAD', parent]);
  if (res.error) return { kind: 'error' };
  if (res.status === 1) return { kind: 'unrelated' };
  if (res.status !== 0) return { kind: 'error' };
  const bases = String(res.stdout ?? '').split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  if (bases.length === 0 || !bases.every((s) => COMMIT_SHA_RE.test(s))) return { kind: 'error' };
  return { kind: 'bases', bases };
}

/**
 * 收集本次提交实际引入/修改的暂存文件：
 * - 普通提交（无 MERGE_HEAD）：`HEAD` 与暂存区全部差异；读取失败时 fail-closed 报错，不静默放行。
 * - 合并提交（存在 MERGE_HEAD）：仅排除「上游单边干净继承」的文件：
 *   1. 有共同祖先（`bases = merge-base --all HEAD parent`）：暂存态 `:0 === parent`，且对**所有**
 *      `mb ∈ bases` 同时满足 `parent` 改过该路径且 `HEAD` 未改过该路径（防止双边冲突 `--theirs` 抹平 `HEAD` 收紧，
 *      也防止 criss-cross 多基非确定性绕过）；多父合并时还要求其它 merge parent 无独立分歧改动。
 *   2. 无共同祖先（`--allow-unrelated-histories`，精确 `status === 1`）：仅豁免 `:0 === parent` 且
 *      在 `HEAD` 中原本不存在的新增路径（`--diff-filter=A`），覆盖 `HEAD` 既有文件绝不豁免。
 *   任意父比对异常均 fail-closed 退回全量 `headDiff`。
 */
function stagedFiles(cwd) {
  const headRes = stagedFilesAgainst(cwd);
  if (!headRes.ok) {
    return { ok: false, error: `无法读取暂存文件列表（fail-closed）：${headRes.error}`, files: [] };
  }
  const headDiff = headRes.files;
  if (headDiff.length === 0) return { ok: true, files: [] };

  const mergeParents = readMergeParents(cwd);
  if (mergeParents.length === 0) return { ok: true, files: headDiff };

  const parentInfos = [];
  let addedRelativeToHead = null;
  for (const parent of mergeParents) {
    const pDiffRes = stagedFilesAgainst(cwd, parent);
    if (!pDiffRes.ok) return { ok: true, files: headDiff };
    const mbInfo = resolveMergeBases(cwd, parent);
    if (mbInfo.kind === 'error') return { ok: true, files: headDiff };

    if (mbInfo.kind === 'unrelated') {
      if (addedRelativeToHead === null) {
        const addedRes = stagedFilesAgainst(cwd, null, ['--diff-filter=A']);
        if (!addedRes.ok) return { ok: true, files: headDiff };
        addedRelativeToHead = new Set(addedRes.files);
      }
      parentInfos.push({
        kind: 'unrelated',
        diffVsStaged: new Set(pDiffRes.files),
        addedRelativeToHead,
      });
    } else {
      const parentDiffs = [];
      const headDiffs = [];
      for (const mb of mbInfo.bases) {
        const pMb = diffTrees(cwd, mb, parent);
        const hMb = diffTrees(cwd, mb, 'HEAD');
        if (!pMb || !hMb) return { ok: true, files: headDiff };
        parentDiffs.push(pMb);
        headDiffs.push(hMb);
      }
      parentInfos.push({
        kind: 'bases',
        diffVsStaged: new Set(pDiffRes.files),
        parentDiffs,
        headDiffs,
      });
    }
  }

  const isCleanlyInheritedFrom = (f, info) => {
    if (info.diffVsStaged.has(f)) return false;
    if (info.kind === 'unrelated') return info.addedRelativeToHead.has(f);
    return info.parentDiffs.every((s) => s.has(f)) && info.headDiffs.every((s) => !s.has(f));
  };

  const otherParentHasDivergentChange = (f, other) => {
    if (!other.diffVsStaged.has(f)) return false;
    if (other.kind === 'unrelated') return true;
    return other.parentDiffs.some((s) => s.has(f));
  };

  const inherited = new Set();
  for (const f of headDiff) {
    for (let i = 0; i < parentInfos.length; i++) {
      if (!isCleanlyInheritedFrom(f, parentInfos[i])) continue;
      let conflictWithOther = false;
      for (let j = 0; j < parentInfos.length; j++) {
        if (i === j) continue;
        if (otherParentHasDivergentChange(f, parentInfos[j])) {
          conflictWithOther = true;
          break;
        }
      }
      if (!conflictWithOther) {
        inherited.add(f);
        break;
      }
    }
  }
  return { ok: true, files: headDiff.filter((f) => !inherited.has(f)) };
}

export function checkCommitMessageFile(msgFile, cwd = process.cwd(), env = process.env) {
  const message = readFileSync(msgFile, 'utf8');
  const staged = stagedFiles(cwd);
  const errors = [];
  if (!staged.ok) {
    errors.push(staged.error);
  } else {
    const baselineRegressions = collectStagedBaselineRegressions(cwd, staged.files);
    errors.push(...validateCommitPolicy({ message, changedFiles: staged.files, baselineRegressions }));
  }
  if (errors.length === 0) return { ok: true, errors: [] };

  const bypassReason = String(env.CS_COMMIT_BYPASS_REASON ?? '').trim();
  if (bypassReason) {
    const commonDir = resolveGitCommonDir(cwd);
    appendBypassRecord(commonDir, {
      ts: new Date().toISOString(),
      hook: 'commit-msg',
      reason: bypassReason,
      errors,
      user: env.USER || env.USERNAME || 'unknown',
    });
    console.error(`[commit-msg] 警告：已通过 CS_COMMIT_BYPASS_REASON 旁路并记账：${bypassReason}`);
    return { ok: true, errors: [], bypassed: true };
  }
  return { ok: false, errors };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-commit-msg-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    const emptyHooks = path.join(tmp, '.git', 'empty-hooks');
    mkdirSync(emptyHooks, { recursive: true });
    execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Selftest'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.hooksPath', emptyHooks], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tmp, stdio: 'ignore' });
    mkdirSync(path.join(tmp, 'test', 'snapshots', 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(path.join(tmp, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json'), '{"ok":true}\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });

    const msgPath = path.join(tmp, 'COMMIT_EDITMSG');

    // 1. fix 缺少 trailers → 拒
    writeFileSync(msgPath, 'fix(engine): repair turn end');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'fix 缺少 Defect-Class / Found-By 必须被拒');

    // 2. fix 非法 Defect-Class → 拒
    writeFileSync(msgPath, 'fix(engine): repair turn end\n\nDefect-Class: bogus\nFound-By: user');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'fix 非法 Defect-Class 必须被拒');

    // 3. expected.json 暂存改动缺少 Behavior-Change → 拒
    writeFileSync(msgPath, 'test(engine): update snapshot');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, '改动 expected.json 缺 Behavior-Change 必须被拒');

    // 4. expected.json 暂存改动带敷衍值 Behavior-Change: none → 拒
    writeFileSync(msgPath, 'test(engine): update snapshot\n\nBehavior-Change: none');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, '改动 expected.json 带无效 Behavior-Change 必须被拒');

    // 5. P2 flip 改动 expected.json → 拒（即便带了 Behavior-Change）
    writeFileSync(msgPath, 'refactor(engine): P2 flip authoritative\n\nRefactor-Kind: p2-flip\nBehavior-Change: mixed');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'P2 翻转提交含 expected.json 必须被拒');

    // 6. 合法 fix + Behavior-Change → 放行
    writeFileSync(
      msgPath,
      'fix(engine): align expected output\n\nDefect-Class: stateful-turn\nFound-By: replay\nBehavior-Change: align replay fixture with fixed stopReason',
    );
    assert(checkCommitMessageFile(msgPath, tmp, {}).ok, '合法 trailers 应放行');
    writeFileSync(msgPath, 'fix(perf): bound renderer history\n\nDefect-Class: perf\nFound-By: perf-log\nBehavior-Change: align expected output with bounded history');
    assert(checkCommitMessageFile(msgPath, tmp, {}).ok, 'Defect-Class: perf / Found-By: perf-log 应放行');

    // 7. 旁路带理由 → 放行并记账
    writeFileSync(msgPath, 'fix(engine): emergency patch');
    const bypassRes = checkCommitMessageFile(msgPath, tmp, { CS_COMMIT_BYPASS_REASON: 'emergency hotfix', USER: 'tester' });
    const commonDir = resolveGitCommonDir(tmp);
    assert(bypassRes.ok && bypassRes.bypassed === true && existsSync(bypassLogPath(commonDir)), '旁路应放行并写入旁路账本');

    // 8–10. 基线只减不增：收紧零摩擦；膨胀必须显式、非敷衍地说明理由。
    execFileSync('git', ['commit', '-m', 'chore: seed baseline'], { cwd: tmp, stdio: 'ignore' });
    mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    const oxlintPath = path.join(tmp, 'scripts', 'oxlint-baseline.json');
    writeFileSync(oxlintPath, '{"violations":[{"path":"a.ts","rule":"r","count":1}]}\n');
    execFileSync('git', ['add', 'scripts/oxlint-baseline.json'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: seed oxlint baseline\n\nBaseline-Regression: seed legacy debt for hook selftest'], { cwd: tmp, stdio: 'ignore' });
    writeFileSync(oxlintPath, '{"violations":[]}\n');
    execFileSync('git', ['add', 'scripts/oxlint-baseline.json'], { cwd: tmp, stdio: 'ignore' });
    writeFileSync(msgPath, 'chore: tighten oxlint baseline');
    assert(checkCommitMessageFile(msgPath, tmp, {}).ok, '收紧基线不带 Baseline-Regression 应放行');

    const expanded = '{"violations":[{"path":"a.ts","rule":"r","count":1},{"path":"b.ts","rule":"r","count":1}]}\n';
    writeFileSync(oxlintPath, expanded);
    execFileSync('git', ['add', 'scripts/oxlint-baseline.json'], { cwd: tmp, stdio: 'ignore' });
    writeFileSync(msgPath, 'chore: expand baseline without reason');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, '膨胀基线不带 Baseline-Regression 必须被拒');
    writeFileSync(msgPath, 'chore: expand baseline with empty excuse\n\nBaseline-Regression: none');
    assert(!checkCommitMessageFile(msgPath, tmp, {}).ok, 'Baseline-Regression: none 必须被拒');
    writeFileSync(msgPath, 'chore: expand baseline with reason\n\nBaseline-Regression: temporary debt tracked in #123');
    assert(checkCommitMessageFile(msgPath, tmp, {}).ok, '膨胀基线带有效 Baseline-Regression 应放行');

    // 11–15. 合并态（含 linked worktree）精确判据：
    //   - 干净继承上游 parent 改过的 expected.json / 膨胀基线 → 放行（不再误杀 `git merge --no-edit main`）
    //   - 合并中偷改 expected.json / 基线（evil merge）→ 必须拦截
    //   - 把 HEAD 收紧过的基线偷改回未动过的 parent → 必须拦截
    //   - `--squash` 无 MERGE_HEAD → 仍按普通提交拦截
    execFileSync('git', ['commit', '-m', 'chore: expand baseline\n\nBaseline-Regression: seed baseline'], { cwd: tmp, stdio: 'ignore' });
    const wtRoot = mkdtempSync(path.join(os.tmpdir(), 'cs-commit-msg-wt-'));
    try {
      const wtDir = path.join(wtRoot, 'feat-task');
      const wtMsgPath = path.join(wtDir, 'MERGE_MSG_TEST');
      execFileSync('git', ['worktree', 'add', '-b', 'feat/task', wtDir], { cwd: tmp, stdio: 'ignore' });
      writeFileSync(path.join(wtDir, 'task.txt'), 'task work\n');
      execFileSync('git', ['add', 'task.txt'], { cwd: wtDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'feat: unrelated task change'], { cwd: wtDir, stdio: 'ignore' });

      // main 前进：同时改 expected.json 并膨胀 oxlint-baseline.json（上游已合规提交）
      const expPath = path.join(tmp, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json');
      writeFileSync(expPath, '{"ok":true,"v":2}\n');
      writeFileSync(
        oxlintPath,
        '{"violations":[{"path":"a.ts","rule":"r","count":1},{"path":"b.ts","rule":"r","count":1},{"path":"c.ts","rule":"r","count":1}]}\n',
      );
      execFileSync('git', ['add', 'test/snapshots/kimi/basic-turn/expected.json', 'scripts/oxlint-baseline.json'], { cwd: tmp, stdio: 'ignore' });
      execFileSync(
        'git',
        ['commit', '-m', 'fix(engine): upstream snapshot and baseline\n\nDefect-Class: stateful-turn\nFound-By: replay\nBehavior-Change: upstream change\nBaseline-Regression: upstream tracked'],
        { cwd: tmp, stdio: 'ignore' },
      );

      // 11. linked worktree 中合并 main（存在 MERGE_HEAD，默认合并提交信息无尾注）→ 必须放行
      execFileSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: wtDir, stdio: 'ignore' });
      writeFileSync(wtMsgPath, "Merge branch 'main' into feat/task\n");
      const cleanMerge = checkCommitMessageFile(wtMsgPath, wtDir, {});
      assert(cleanMerge.ok, `干净合并 main（继承上游 expected.json 与基线）应放行，实际拒绝：${cleanMerge.errors.join('；')}`);

      // 12. evil merge：合并态中把 expected.json 改成双父都不一致的新内容 → 必须拦截
      const wtExpPath = path.join(wtDir, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json');
      writeFileSync(wtExpPath, '{"ok":true,"v":999}\n');
      execFileSync('git', ['add', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: wtDir, stdio: 'ignore' });
      const evilExp = checkCommitMessageFile(wtMsgPath, wtDir, {});
      assert(!evilExp.ok && evilExp.errors.some((e) => e.includes('Behavior-Change')), 'evil merge 改写 expected.json 必须被拒');

      // 13. evil merge：恢复 expected.json，但把基线额外膨胀出新条目 → 必须拦截
      execFileSync('git', ['checkout', 'MERGE_HEAD', '--', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: wtDir, stdio: 'ignore' });
      const wtOxlintPath = path.join(wtDir, 'scripts', 'oxlint-baseline.json');
      writeFileSync(
        wtOxlintPath,
        '{"violations":[{"path":"a.ts","rule":"r","count":1},{"path":"b.ts","rule":"r","count":1},{"path":"c.ts","rule":"r","count":1},{"path":"evil.ts","rule":"r","count":1}]}\n',
      );
      execFileSync('git', ['add', 'scripts/oxlint-baseline.json'], { cwd: wtDir, stdio: 'ignore' });
      const evilBase = checkCommitMessageFile(wtMsgPath, wtDir, {});
      assert(!evilBase.ok && evilBase.errors.some((e) => e.includes('Baseline-Regression')), 'evil merge 膨胀基线必须被拒');

      // 14. 终止后走 `--squash`（无 MERGE_HEAD）→ 仍必须要求 Behavior-Change 与 Baseline-Regression
      execFileSync('git', ['merge', '--abort'], { cwd: wtDir, stdio: 'ignore' });
      execFileSync('git', ['merge', '--squash', 'main'], { cwd: wtDir, stdio: 'ignore' });
      writeFileSync(wtMsgPath, 'chore: squash merge main\n');
      const squashRes = checkCommitMessageFile(wtMsgPath, wtDir, {});
      assert(
        !squashRes.ok &&
          squashRes.errors.some((e) => e.includes('Behavior-Change')) &&
          squashRes.errors.some((e) => e.includes('Baseline-Regression')),
        'merge --squash（无 MERGE_HEAD）引入 expected.json / 基线膨胀必须被拒',
      );
      execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: wtDir, stdio: 'ignore' });

      // 15. 反向偷退：分支收紧了基线，main 未动基线，合并中把基线 checkout 成未动过的 main 旧基线 → 必须拦截
      const wtDir2 = path.join(wtRoot, 'feat-tighten');
      const wtMsgPath2 = path.join(wtDir2, 'MERGE_MSG_TEST');
      execFileSync('git', ['worktree', 'add', '-b', 'feat/tighten', wtDir2], { cwd: tmp, stdio: 'ignore' });
      writeFileSync(path.join(wtDir2, 'scripts', 'oxlint-baseline.json'), '{"violations":[]}\n');
      execFileSync('git', ['add', 'scripts/oxlint-baseline.json'], { cwd: wtDir2, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: tighten baseline on branch'], { cwd: wtDir2, stdio: 'ignore' });
      writeFileSync(path.join(tmp, 'unrelated.txt'), 'main unrelated\n');
      execFileSync('git', ['add', 'unrelated.txt'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: unrelated main commit'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: wtDir2, stdio: 'ignore' });
      execFileSync('git', ['checkout', 'MERGE_HEAD', '--', 'scripts/oxlint-baseline.json'], { cwd: wtDir2, stdio: 'ignore' });
      writeFileSync(wtMsgPath2, "Merge branch 'main' into feat/tighten\n");
      const revertRes = checkCommitMessageFile(wtMsgPath2, wtDir2, {});
      assert(!revertRes.ok && revertRes.errors.some((e) => e.includes('Baseline-Regression')), '合并中把分支收紧的基线回退成未动过的 parent 必须被拒');

      // 16–17. 双边均改过同一基线 / expected.json，冲突选 --theirs 会抹平 HEAD 收紧/改动 → 必须拦截
      const wtDir3 = path.join(wtRoot, 'feat-both-sides');
      const wtMsgPath3 = path.join(wtDir3, 'MERGE_MSG_TEST');
      execFileSync('git', ['worktree', 'add', '-b', 'feat/both-sides', wtDir3], { cwd: tmp, stdio: 'ignore' });
      // HEAD 侧：收紧删掉 a.ts，并改 expected.json
      writeFileSync(
        path.join(wtDir3, 'scripts', 'oxlint-baseline.json'),
        '{"violations":[{"path":"b.ts","rule":"r","count":1},{"path":"c.ts","rule":"r","count":1}]}\n',
      );
      writeFileSync(path.join(wtDir3, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json'), '{"side":"head"}\n');
      execFileSync('git', ['add', 'scripts/oxlint-baseline.json', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: wtDir3, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: head tighten a.ts and update snapshot\n\nBehavior-Change: head side'], { cwd: wtDir3, stdio: 'ignore' });
      // main 侧：收紧删掉 b.ts，并改 expected.json
      writeFileSync(
        oxlintPath,
        '{"violations":[{"path":"a.ts","rule":"r","count":1},{"path":"c.ts","rule":"r","count":1}]}\n',
      );
      writeFileSync(expPath, '{"side":"main"}\n');
      execFileSync('git', ['add', 'scripts/oxlint-baseline.json', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: main tighten b.ts and update snapshot\n\nBehavior-Change: main side'], { cwd: tmp, stdio: 'ignore' });
      // 合并冲突后选 --theirs（复活了 HEAD 已清掉的 a.ts，并覆盖 HEAD 的 expected.json）
      spawnSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: wtDir3, stdio: 'ignore' });
      execFileSync('git', ['checkout', '--theirs', '--', 'scripts/oxlint-baseline.json', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: wtDir3, stdio: 'ignore' });
      execFileSync('git', ['add', 'scripts/oxlint-baseline.json', 'test/snapshots/kimi/basic-turn/expected.json'], { cwd: wtDir3, stdio: 'ignore' });
      writeFileSync(wtMsgPath3, "Merge branch 'main' into feat/both-sides\n");
      const bothSidesRes = checkCommitMessageFile(wtMsgPath3, wtDir3, {});
      assert(
        !bothSidesRes.ok &&
          bothSidesRes.errors.some((e) => e.includes('Baseline-Regression')) &&
          bothSidesRes.errors.some((e) => e.includes('Behavior-Change')),
        `双边均改基线与 expected.json 时选 --theirs 必须双拦截，实际：${bothSidesRes.errors.join('；')}`,
      );
      execFileSync('git', ['merge', '--abort'], { cwd: wtDir3, stdio: 'ignore' });

      // 18. Criss-cross 多 merge-base（{A, B}）：H 已收紧至 []，P 停在旧版 [x.ts]，合并时偷退到 P → 必须确定性拦截
      const ccDir = path.join(wtRoot, 'cc-repo');
      mkdirSync(path.join(ccDir, 'scripts'), { recursive: true });
      execFileSync('git', ['init', '-b', 'base'], { cwd: ccDir, stdio: 'ignore' });
      const ccHooks = path.join(ccDir, '.git', 'empty-hooks');
      mkdirSync(ccHooks, { recursive: true });
      execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Selftest'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', ccHooks], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: ccDir, stdio: 'ignore' });
      const ccBase = path.join(ccDir, 'scripts', 'oxlint-baseline.json');
      writeFileSync(ccBase, '{"violations":[{"path":"x.ts","rule":"r","count":1},{"path":"y.ts","rule":"r","count":1}]}\n');
      execFileSync('git', ['add', '-A'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: O'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'br-a'], { cwd: ccDir, stdio: 'ignore' });
      writeFileSync(ccBase, '{"violations":[{"path":"x.ts","rule":"r","count":1}]}\n');
      execFileSync('git', ['add', '-A'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: A'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'br-b', 'base'], { cwd: ccDir, stdio: 'ignore' });
      writeFileSync(path.join(ccDir, 'b.txt'), 'b\n');
      execFileSync('git', ['add', '-A'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: B'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'br-p', 'br-b'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['merge', '--no-edit', 'br-a'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'br-h', 'br-a'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['merge', '--no-edit', 'br-b'], { cwd: ccDir, stdio: 'ignore' });
      writeFileSync(ccBase, '{"violations":[]}\n');
      execFileSync('git', ['add', '-A'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: H tighten'], { cwd: ccDir, stdio: 'ignore' });
      const ccBases = execFileSync('git', ['merge-base', '--all', 'br-h', 'br-p'], { cwd: ccDir, encoding: 'utf8' })
        .split(/\r?\n/u)
        .filter(Boolean);
      assert(ccBases.length === 2, `criss-cross 自检前置应产生 2 个 merge-base，实际 ${ccBases.length}`);
      execFileSync('git', ['merge', '--no-commit', '--no-ff', 'br-p'], { cwd: ccDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', 'MERGE_HEAD', '--', 'scripts/oxlint-baseline.json'], { cwd: ccDir, stdio: 'ignore' });
      const ccMsg = path.join(ccDir, 'MERGE_MSG_TEST');
      writeFileSync(ccMsg, "Merge branch 'br-p' into br-h\n");
      const ccRes = checkCommitMessageFile(ccMsg, ccDir, {});
      assert(!ccRes.ok && ccRes.errors.some((e) => e.includes('Baseline-Regression')), 'criss-cross 多 merge-base 偷退基线必须确定性被拒');

      // 19. 混合合并（干净继承上游 expected_a + 偷改另一份 expected_b）& 上游删除放行 vs 偷删 HEAD 新增拦截 & 损坏 MERGE_HEAD fail-closed
      const mixDir = path.join(wtRoot, 'mix-repo');
      mkdirSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-a'), { recursive: true });
      mkdirSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-b'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mixDir, stdio: 'ignore' });
      const mixHooks = path.join(mixDir, '.git', 'empty-hooks');
      mkdirSync(mixHooks, { recursive: true });
      execFileSync('git', ['config', 'user.email', 'selftest@example.com'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Selftest'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', mixHooks], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: mixDir, stdio: 'ignore' });
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-a', 'expected.json'), '{"v":1}\n');
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-b', 'expected.json'), '{"v":1}\n');
      execFileSync('git', ['add', '-A'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'task'], { cwd: mixDir, stdio: 'ignore' });
      mkdirSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-head'), { recursive: true });
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-head', 'expected.json'), '{"v":1}\n');
      execFileSync('git', ['add', '-A'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'test: add snap-head\n\nBehavior-Change: add snap-head'], { cwd: mixDir, stdio: 'ignore' });
      // main 改 snap-a、删 snap-b
      execFileSync('git', ['checkout', 'main'], { cwd: mixDir, stdio: 'ignore' });
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-a', 'expected.json'), '{"v":2}\n');
      execFileSync('git', ['rm', 'test/snapshots/kimi/snap-b/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['add', '-A'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'test: update snap-a and drop snap-b\n\nBehavior-Change: upstream'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', 'task'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: mixDir, stdio: 'ignore' });
      const mixMsg = path.join(mixDir, 'MERGE_MSG_TEST');
      writeFileSync(mixMsg, "Merge branch 'main' into task\n");
      // 19a. 单边上游修改 snap-a + 删除 snap-b → 放行
      const cleanDel = checkCommitMessageFile(mixMsg, mixDir, {});
      assert(cleanDel.ok, `上游单边修改/删除 expected.json 应放行，实际：${cleanDel.errors.join('；')}`);
      // 19b. 合并中同时偷删 HEAD 新增的 snap-head → 拦截且只点名 snap-head
      execFileSync('git', ['rm', 'test/snapshots/kimi/snap-head/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      const mixEvil = checkCommitMessageFile(mixMsg, mixDir, {});
      assert(
        !mixEvil.ok &&
          mixEvil.errors.some((e) => e.includes('snap-head/expected.json')) &&
          !mixEvil.errors.some((e) => e.includes('snap-a/expected.json')),
        `混合合并偷删 snap-head 必须只拦 snap-head，实际：${mixEvil.errors.join('；')}`,
      );
      // 20. 损坏 MERGE_HEAD → fail-closed 拦截全部 headDiff
      execFileSync('git', ['checkout', 'HEAD', '--', 'test/snapshots/kimi/snap-head/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      const mixMergeHead = path.join(mixDir, '.git', 'MERGE_HEAD');
      const savedMergeHead = readFileSync(mixMergeHead, 'utf8');
      writeFileSync(mixMergeHead, `${savedMergeHead.trim()}\ncorrupt-line\n`);
      const corruptRes = checkCommitMessageFile(mixMsg, mixDir, {});
      assert(!corruptRes.ok && corruptRes.errors.some((e) => e.includes('Behavior-Change')), '损坏 MERGE_HEAD 必须 fail-closed 拦截');
      writeFileSync(mixMergeHead, savedMergeHead);
      execFileSync('git', ['merge', '--abort'], { cwd: mixDir, stdio: 'ignore' });

      // 21. --allow-unrelated-histories：仅放行 HEAD 原本不存在的新增文件，覆盖 HEAD 既有文件必须拦截
      execFileSync('git', ['checkout', '--orphan', 'orphan-other'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['rm', '-rf', '.'], { cwd: mixDir, stdio: 'ignore' });
      mkdirSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-orphan'), { recursive: true });
      mkdirSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-head'), { recursive: true });
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-orphan', 'expected.json'), '{"orphan":true}\n');
      writeFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-head', 'expected.json'), '{"orphan_override":true}\n');
      execFileSync('git', ['add', '-A'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'chore: orphan'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', 'task'], { cwd: mixDir, stdio: 'ignore' });
      spawnSync('git', ['merge', '--allow-unrelated-histories', '--no-commit', 'orphan-other'], { cwd: mixDir, stdio: 'ignore' });
      // 保留 HEAD 既有 snap-head，仅干净吸收新增 snap-orphan → 放行
      execFileSync('git', ['checkout', '--ours', '--', 'test/snapshots/kimi/snap-head/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['add', 'test/snapshots/kimi/snap-head/expected.json', 'test/snapshots/kimi/snap-orphan/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      const unrelatedClean = checkCommitMessageFile(mixMsg, mixDir, {});
      assert(unrelatedClean.ok, `unrelated-histories 仅新增 HEAD 不存在的 expected.json 应放行，实际：${unrelatedClean.errors.join('；')}`);
      // 改用 MERGE_HEAD 覆盖 HEAD 既有的 snap-head → 必须拦截（已 add 清除 stage-3 后须按 MERGE_HEAD 检出）
      execFileSync('git', ['checkout', 'MERGE_HEAD', '--', 'test/snapshots/kimi/snap-head/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      execFileSync('git', ['add', 'test/snapshots/kimi/snap-head/expected.json'], { cwd: mixDir, stdio: 'ignore' });
      assert(
        readFileSync(path.join(mixDir, 'test', 'snapshots', 'kimi', 'snap-head', 'expected.json'), 'utf8').includes('orphan_override'),
        '自检前置：snap-head 应已被覆盖为 orphan-other 版本',
      );
      const unrelatedOverwrite = checkCommitMessageFile(mixMsg, mixDir, {});
      assert(
        !unrelatedOverwrite.ok && unrelatedOverwrite.errors.some((e) => e.includes('snap-head/expected.json')),
        `unrelated-histories 选 --theirs 覆盖 HEAD 既有 expected.json 必须被拒，实际：${unrelatedOverwrite.errors.join('；')}`,
      );
      execFileSync('git', ['merge', '--abort'], { cwd: mixDir, stdio: 'ignore' });
    } finally {
      rmSync(wtRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[commit-msg selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[commit-msg selftest] OK（fix trailers / expected Behavior-Change / P2 flip 禁 expected / 旁路记账 / 基线收紧与膨胀 / 单边合并放行与双边冲突·criss-cross·evil merge·unrelated 覆盖拦截）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const msgFile = args[0];
  if (!msgFile) {
    console.error('[commit-msg] 缺少提交信息文件路径参数');
    process.exit(2);
  }
  const res = checkCommitMessageFile(msgFile);
  if (!res.ok) {
    for (const err of res.errors) console.error(`[commit-msg] ${err}`);
    process.exit(1);
  }
}
