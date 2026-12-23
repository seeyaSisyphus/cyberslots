#!/usr/bin/env node
/**
 * land.mjs — P0 会话 worktree 合入闸（取代「代理自己挑几个单测就声称完成」）。
 *
 * 在会话 worktree 内依次执行：
 *   1. 拒绝在主工作树直接运行；确认工作树干净；
 *   2. 并入 `main`（`git merge --no-edit main`；`--skip-merge` 仍强校验 `main` 已是祖先）；
 *   3. 逐提交校验 `main..HEAD` 提交规范与 `expected.json` 纪律（`Behavior-Change` trailer；P2 翻转提交禁止 expected diff）；
 *   4. 必跑 `ci-static`（`node scripts/run-gates.mjs ci-static`）；
 *   5. 必跑 `vitest related <diff>`（剔除负载敏感清单）；
 *   6. 命中 `scripts/seam-packs.json` 时追加对应回放 / conformance / parity 包；
 *   7. 负载敏感清单（`scripts/load-sensitive-tests.json`）按触发规则单独跑并出报告（不阻断合入）；
 *   8. 全部通过后按当前 HEAD SHA 写入合入回执到 `<git-common-dir>/cs-land-receipts/<sha>.json`；
 *   9. 传入 `--apply` 时 fast-forward `refs/heads/main`（回执只作证据留痕：main 提交不再被钩子按回执拦截）。
 *
 * 用法：
 *   node scripts/land.mjs [--apply] [--base main] [--skip-merge] [--json]
 *   node scripts/land.mjs --selftest
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isExpectedSnapshotPath,
  isMainWorktree,
  resolveGitCommonDir,
  validateCommitPolicy,
} from './lib/gitTrailers.mjs';
import { collectCommitBaselineRegressions } from './lib/baselineDiff.mjs';

/** 合入回执落点：证据留痕目录（不再有任何钩子按它放行/拦截）。 */
function receiptsDir(gitCommonDir) {
  return path.join(gitCommonDir, 'cs-land-receipts');
}

function receiptPath(gitCommonDir, sha) {
  return path.join(receiptsDir(gitCommonDir), `${sha}.json`);
}

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const VITEST_BIN = 'node_modules/vitest/vitest.mjs';
const CODE_FILE_RE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/u;

function git(cwd, args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res;
}

function normalizePosix(p) {
  return String(p ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

function globToRegExp(pattern) {
  const escaped = normalizePosix(pattern)
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '\u0000')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/\u0000/gu, '.*');
  return new RegExp(`^${escaped}$`, 'u');
}

export function matchPattern(filePath, pattern) {
  const p = normalizePosix(filePath);
  const pat = normalizePosix(pattern);
  if (!pat) return false;
  if (pat.endsWith('/')) return p === pat.slice(0, -1) || p.startsWith(pat);
  if (/[*?]/u.test(pat)) return globToRegExp(pat).test(p);
  return p === pat || p.startsWith(`${pat}/`);
}

export function loadJson(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`缺少必需配置文件：${filePath}`);
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`${filePath} 不是合法 JSON（不可跳过）：${error instanceof Error ? error.message : String(error)}`);
  }
}

export function matchSeamPacks(changedFiles, packsConfig) {
  const packs = Array.isArray(packsConfig?.packs) ? packsConfig.packs : [];
  const matched = [];
  for (const pack of packs) {
    const patterns = Array.isArray(pack.patterns) ? pack.patterns : [];
    const hits = changedFiles.filter((f) => patterns.some((pat) => matchPattern(f, pat)));
    if (hits.length > 0) {
      matched.push({ ...pack, hits });
    }
  }
  return matched;
}

export function findAffectedLoadTests(changedFiles, loadConfig) {
  const allTests = Array.isArray(loadConfig?.tests) ? loadConfig.tests.map(normalizePosix) : [];
  const affected = new Set();
  for (const t of allTests) {
    if (changedFiles.some((f) => normalizePosix(f) === t)) {
      affected.add(t);
    }
  }
  const rules = Array.isArray(loadConfig?.rules) ? loadConfig.rules : [];
  for (const rule of rules) {
    const patterns = Array.isArray(rule.patterns) ? rule.patterns : [];
    const ruleTests = Array.isArray(rule.tests) ? rule.tests.map(normalizePosix) : [];
    if (changedFiles.some((f) => patterns.some((pat) => matchPattern(f, pat)))) {
      for (const rt of ruleTests) affected.add(rt);
    }
  }
  return [...affected].sort();
}

function validateConfigsExist(cwd, seamConfig, loadConfig) {
  const packs = Array.isArray(seamConfig?.packs) ? seamConfig.packs : [];
  for (const pack of packs) {
    for (const vt of pack.vitest ?? []) {
      if (!existsSync(path.join(cwd, vt))) {
        throw new Error(`seam-packs.json (${pack.id}) 指向不存在路径：${vt}`);
      }
    }
    for (const sc of pack.scripts ?? []) {
      if (!existsSync(path.join(cwd, sc))) {
        throw new Error(`seam-packs.json (${pack.id}) 指向不存在脚本：${sc}`);
      }
    }
    for (const e2e of pack.e2e ?? []) {
      if (!existsSync(path.join(cwd, e2e))) {
        throw new Error(`seam-packs.json (${pack.id}) 指向不存在 E2E：${e2e}`);
      }
    }
  }
  const tests = Array.isArray(loadConfig?.tests) ? loadConfig.tests : [];
  for (const t of tests) {
    if (!existsSync(path.join(cwd, t))) {
      throw new Error(`load-sensitive-tests.json 指向不存在测试：${t}`);
    }
  }
  const rules = Array.isArray(loadConfig?.rules) ? loadConfig.rules : [];
  for (const rule of rules) {
    for (const t of rule.tests ?? []) {
      if (!existsSync(path.join(cwd, t))) {
        throw new Error(`load-sensitive-tests.json rule 指向不存在测试：${t}`);
      }
    }
  }
}

function runCommand(cwd, cmd, args, { label, allowFail = false } = {}) {
  const started = Date.now();
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true });
  const durationMs = Date.now() - started;
  const ok = res.status === 0;
  if (!ok && !allowFail) {
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split(/\r?\n/u).slice(-25).join('\n');
    throw new Error(`${label ?? cmd} 失败（exit=${res.status}，${durationMs}ms）：\n${tail}`);
  }
  return { ok, status: res.status ?? 1, durationMs, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function listCommitsInRange(cwd, baseRef) {
  const out = git(cwd, ['log', '--no-merges', '--format=%H%x1f%B%x1e', `${baseRef}..HEAD`]).stdout;
  const commits = [];
  for (const raw of out.split('\x1e')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('\x1f');
    if (sep < 0) continue;
    const sha = trimmed.slice(0, sep).trim();
    const message = trimmed.slice(sep + 1).trim();
    const filesOut = git(cwd, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha]).stdout;
    const files = filesOut.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
    commits.push({ sha, message, files });
  }
  return commits;
}

function findBranchCheckout(cwd, branch) {
  const out = git(cwd, ['worktree', 'list', '--porcelain']).stdout;
  let currentPath = null;
  for (const line of out.split(/\r?\n/u)) {
    if (line.startsWith('worktree ')) currentPath = line.slice('worktree '.length).trim();
    else if (line === `branch refs/heads/${branch}` && currentPath) return currentPath;
    else if (!line.trim()) currentPath = null;
  }
  return null;
}

function dirtyEntriesExcludingSymlinkModules(cwd) {
  const out = git(cwd, ['status', '--porcelain']).stdout;
  return out
    .split(/\r?\n/u)
    .map((l) => l.trimEnd())
    .filter((l) => {
      if (!l) return false;
      const p = l.slice(3).trim();
      return p !== 'node_modules' && p !== 'mobile/node_modules' && !p.startsWith('.dev/');
    });
}

export function executeLand(options = {}) {
  const cwd = path.resolve(options.cwd ?? ROOT);
  const baseBranch = options.base ?? 'main';
  const apply = options.apply === true;
  const skipMerge = options.skipMerge === true;

  if (isMainWorktree(cwd)) {
    throw new Error('拒绝在主工作树执行合入闸：请在会话隔离 worktree 内运行 node scripts/land.mjs');
  }

  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  if (!branch || branch === baseBranch) {
    throw new Error(`当前分支为「${branch || '(detached)'}」，必须在独立任务分支 worktree 上执行`);
  }

  const dirty = dirtyEntriesExcludingSymlinkModules(cwd);
  if (dirty.length > 0) {
    throw new Error(`worktree 存在未提交改动，请先提交后再合入：\n${dirty.slice(0, 10).join('\n')}`);
  }

  // 1. 并入 main（--skip-merge 仍要求 baseBranch 已是 HEAD 祖先）
  if (!skipMerge) {
    git(cwd, ['merge', '--no-edit', baseBranch]);
  } else {
    const anc = git(cwd, ['merge-base', '--is-ancestor', baseBranch, 'HEAD'], { allowFail: true });
    if (anc.status !== 0) {
      throw new Error(`--skip-merge 被拒绝：当前分支尚未合入 ${baseBranch} 最新提交`);
    }
  }

  const headSha = git(cwd, ['rev-parse', 'HEAD']).stdout.trim();
  const baseSha = git(cwd, ['rev-parse', baseBranch]).stdout.trim();
  if (headSha === baseSha) {
    throw new Error(`当前 HEAD 与 ${baseBranch} 一致，没有可合入提交`);
  }

  const diffOut = git(cwd, ['diff', '--name-only', `${baseBranch}...HEAD`]).stdout;
  const changedFiles = diffOut.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  const commits = listCommitsInRange(cwd, baseBranch);

  // 2. 逐提交校验规范 & Behavior-Change / P2 翻转校验（不做跨提交字符串拼接）
  const policyErrors = [];
  for (const c of commits) {
    const baselineRegressions = collectCommitBaselineRegressions(cwd, c.sha, c.files);
    for (const err of validateCommitPolicy({ message: c.message, changedFiles: c.files, baselineRegressions })) {
      policyErrors.push(`${c.sha.slice(0, 8)}: ${err}`);
    }
  }
  if (
    changedFiles.some(isExpectedSnapshotPath) &&
    !commits.some((c) => c.files.some(isExpectedSnapshotPath))
  ) {
    policyErrors.push('净差异含 expected.json 改动，但找不到对应的合规非合并提交');
  }
  if (policyErrors.length > 0) {
    throw new Error(`提交策略校验失败：\n  - ${[...new Set(policyErrors)].join('\n  - ')}`);
  }

  // 3. 配置文件与二进制存在性（fail-closed）
  const vitestAbs = path.join(cwd, VITEST_BIN);
  if (!existsSync(vitestAbs)) {
    throw new Error(`缺少 vitest 执行入口（${VITEST_BIN}），拒绝静默放行`);
  }
  const seamConfig = loadJson(path.join(cwd, 'scripts/seam-packs.json'));
  const loadConfig = loadJson(path.join(cwd, 'scripts/load-sensitive-tests.json'));
  validateConfigsExist(cwd, seamConfig, loadConfig);

  // 4. 必跑 ci-static
  const checks = [];
  const staticRes = runCommand(cwd, process.execPath, ['scripts/run-gates.mjs', 'ci-static'], {
    label: 'ci-static',
  });
  checks.push({ name: 'ci-static', ok: true, durationMs: staticRes.durationMs });

  // 5. vitest related <diff>（剔除负载敏感用例）
  const loadSensitiveList = Array.isArray(loadConfig.tests) ? loadConfig.tests.map(normalizePosix) : [];
  const loadSensitiveSet = new Set(loadSensitiveList);
  const vitestTargets = changedFiles.filter(
    (f) => CODE_FILE_RE.test(f) && existsSync(path.join(cwd, f)),
  );
  const requiresVitestRelated = vitestTargets.length > 0;
  if (requiresVitestRelated) {
    const excludeArgs = loadSensitiveList.flatMap((t) => ['--exclude', t]);
    const relRes = runCommand(
      cwd,
      process.execPath,
      [VITEST_BIN, 'related', '--run', '--passWithNoTests', ...excludeArgs, ...vitestTargets],
      { label: 'vitest related' },
    );
    checks.push({ name: 'vitest-related', ok: true, files: vitestTargets.length, durationMs: relRes.durationMs });
  }

  // 6. 接缝路径表追加包
  const matchedPacks = matchSeamPacks(changedFiles, seamConfig);
  const seamVitestTargets = [];
  const seamScripts = [];
  const seamPackReceipts = [];
  for (const pack of matchedPacks) {
    const packVitest = [];
    for (const vt of pack.vitest ?? []) {
      if (!loadSensitiveSet.has(normalizePosix(vt))) {
        packVitest.push(vt);
        seamVitestTargets.push(vt);
      }
    }
    const packScripts = [];
    for (const sc of pack.scripts ?? []) {
      packScripts.push(sc);
      seamScripts.push(sc);
    }
    const e2eTargets = [...(pack.e2e ?? [])];
    seamPackReceipts.push({
      id: pack.id,
      hits: pack.hits,
      vitestCount: packVitest.length,
      scripts: packScripts,
      e2e: {
        targets: e2eTargets,
        skipped: e2eTargets.length > 0,
        ...(e2eTargets.length > 0 ? { reason: 'land 只执行内存级回归；活体 E2E 走 npm run test:e2e 或 check:seam --e2e' } : {}),
      },
    });
  }
  const uniqueSeamVitest = [...new Set(seamVitestTargets)];
  const uniqueSeamScripts = [...new Set(seamScripts)];
  if (uniqueSeamVitest.length > 0) {
    const excludeArgs = loadSensitiveList.flatMap((t) => ['--exclude', t]);
    const seamRes = runCommand(
      cwd,
      process.execPath,
      [VITEST_BIN, 'run', '--passWithNoTests', ...excludeArgs, ...uniqueSeamVitest],
      { label: `seam-packs (${matchedPacks.map((p) => p.id).join(', ')})` },
    );
    checks.push({ name: 'seam-packs-vitest', packs: matchedPacks.map((p) => p.id), ok: true, durationMs: seamRes.durationMs });
  }
  for (const sc of uniqueSeamScripts) {
    const scRes = runCommand(cwd, process.execPath, [sc], { label: `seam-script:${sc}` });
    checks.push({ name: `seam-script:${sc}`, ok: true, durationMs: scRes.durationMs });
  }

  // 7. 负载敏感隔离报告（不阻断，但强制跑并落盘记录）
  const affectedLoadTests = findAffectedLoadTests(changedFiles, loadConfig);
  const loadSensitiveReport = [];
  if (affectedLoadTests.length > 0) {
    const res = runCommand(
      cwd,
      process.execPath,
      [VITEST_BIN, 'run', ...affectedLoadTests],
      { label: 'load-sensitive-isolated', allowFail: true },
    );
    loadSensitiveReport.push({
      tests: affectedLoadTests,
      ok: res.ok,
      durationMs: res.durationMs,
      blocking: false,
    });
  }

  // 8. 写入合入回执
  const commonDir = resolveGitCommonDir(cwd);
  mkdirSync(receiptsDir(commonDir), { recursive: true });
  const receipt = {
    version: 1,
    sha: headSha,
    baseBranch,
    baseSha,
    branch,
    passed: true,
    createdAt: new Date().toISOString(),
    changedFiles,
    requiresVitestRelated,
    requiresLoadSensitive: affectedLoadTests.length > 0,
    seamPacks: seamPackReceipts,
    checks,
    loadSensitiveReport,
  };
  const rPath = receiptPath(commonDir, headSha);
  writeFileSync(rPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  // 9. 可选 --apply：安全 fast-forward main
  let applied = false;
  let applyNote = '未请求 --apply（仅生成合入回执）';
  if (apply) {
    const mainCheckout = findBranchCheckout(cwd, baseBranch);
    if (mainCheckout) {
      const ff = git(mainCheckout, ['merge', '--ff-only', headSha], { allowFail: true });
      if (ff.status === 0) {
        applied = true;
        applyNote = `已 fast-forward ${baseBranch} (${mainCheckout}) → ${headSha.slice(0, 12)}`;
      } else {
        throw new Error(`回执已写入，但主工作树 (${mainCheckout}) 无法 fast-forward：${(ff.stderr || ff.stdout).trim()}`);
      }
    } else {
      git(cwd, ['update-ref', `refs/heads/${baseBranch}`, headSha, baseSha]);
      applied = true;
      applyNote = `已通过 update-ref CAS 前进 ${baseBranch} → ${headSha.slice(0, 12)}`;
    }
  }

  return { receipt, receiptPath: rPath, applied, applyNote };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-land-selftest-'));
  // 隔离宿主 git 配置：CI（windows-latest）全局 `core.autocrlf=true` 会让夹具里刚 add/commit
  // 的文件在 status 里仍显示为「已修改」，land 于是报「worktree 存在未提交改动」——夹具把自己
  // 弄脏了，主树拒绝用例因此拿到错误的拒绝原因。一并隔离 commit.gpgsign / core.hooksPath /
  // init.defaultBranch 等宿主设置，让自检只验证 land 自身逻辑。
  const savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  const savedGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const emptyGitConfig = path.join(tmp, 'empty.gitconfig');
  writeFileSync(emptyGitConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const fails = [];
  const mainDir = path.join(tmp, 'repo');
  const wtDir = path.join(tmp, 'wt');
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    mkdirSync(mainDir, { recursive: true });
    git(mainDir, ['init', '-b', 'main']);
    git(mainDir, ['config', 'user.email', 'selftest@example.com']);
    git(mainDir, ['config', 'user.name', 'Selftest']);

    // 准备完整最小夹具：run-gates / vitest stub / seam-packs / load-sensitive / messageFold / browser
    mkdirSync(path.join(mainDir, 'scripts', 'git-hooks'), { recursive: true });
    mkdirSync(path.join(mainDir, 'scripts', 'lib'), { recursive: true });
    mkdirSync(path.join(mainDir, 'node_modules', 'vitest'), { recursive: true });
    mkdirSync(path.join(mainDir, 'src', 'shared'), { recursive: true });
    mkdirSync(path.join(mainDir, 'src', 'main', 'browser'), { recursive: true });
    mkdirSync(path.join(mainDir, 'test', 'snapshot'), { recursive: true });
    mkdirSync(path.join(mainDir, 'test', 'snapshots', 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(path.join(mainDir, 'scripts', 'run-gates.mjs'), "if (process.argv[2] !== 'ci-static') process.exit(1);\n");
    writeFileSync(path.join(mainDir, 'node_modules', 'vitest', 'vitest.mjs'), 'process.exit(0);\n');
    writeFileSync(path.join(mainDir, 'src', 'shared', 'messageFold.ts'), 'export const foldOk = true;\n');
    writeFileSync(path.join(mainDir, 'src', 'main', 'browser', 'performanceTool.ts'), 'export const perf = 1;\n');
    writeFileSync(path.join(mainDir, 'src', 'main', 'browser', 'performanceTool.test.ts'), '// test\n');
    writeFileSync(path.join(mainDir, 'test', 'snapshot', 'kimi.replay.test.ts'), '// replay\n');
    writeFileSync(path.join(mainDir, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json'), '{"ok":true}\n');
    mkdirSync(path.join(mainDir, 'test', 'e2e'), { recursive: true });
    writeFileSync(path.join(mainDir, 'test', 'e2e', 'sample.scenario.ts'), 'export {};\n');
    writeFileSync(
      path.join(mainDir, 'scripts', 'seam-packs.json'),
      JSON.stringify({
        version: 1,
        packs: [
          {
            id: 'engine-ir-lifecycle-session-shared',
            patterns: ['src/shared/messageFold*'],
            vitest: ['test/snapshot'],
            scripts: ['scripts/check-message-fold.mjs'],
            e2e: ['test/e2e/sample.scenario.ts'],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(mainDir, 'scripts', 'load-sensitive-tests.json'),
      JSON.stringify({
        version: 1,
        tests: ['src/main/browser/performanceTool.test.ts'],
        rules: [
          {
            patterns: ['src/main/browser/**'],
            tests: ['src/main/browser/performanceTool.test.ts'],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(mainDir, 'scripts', 'check-message-fold.mjs'),
      "import { readFileSync } from 'node:fs';\nif (!readFileSync('src/shared/messageFold.ts', 'utf8').includes('foldOk = true')) process.exit(1);\n",
    );
    git(mainDir, ['add', '-A']);
    git(mainDir, ['commit', '-m', 'chore: seed selftest repo']);

    // 1. 主工作树必须被拒绝
    let rejectedMain = false;
    try {
      executeLand({ cwd: mainDir });
    } catch (err) {
      if (String(err.message).includes('主工作树')) rejectedMain = true;
    }
    assert(rejectedMain, 'land 必须在主工作树拒绝运行');

    // 创建 worktree
    git(mainDir, ['worktree', 'add', wtDir, '-b', 'feat/test-land']);

    // 2. 改坏 messageFold → 接缝包变红
    writeFileSync(path.join(wtDir, 'src', 'shared', 'messageFold.ts'), 'export const foldOk = false;\n');
    git(wtDir, ['add', 'src/shared/messageFold.ts']);
    git(wtDir, ['commit', '-m', 'refactor(shared): break fold']);
    let failedOnBrokenSeam = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      if (String(err.message).includes('seam-script:scripts/check-message-fold.mjs')) failedOnBrokenSeam = true;
    }
    assert(failedOnBrokenSeam, '改坏 messageFold 后接缝包必须变红');

    // 3. 修复 messageFold（保留与 main 的净差异），但改动 expected.json 且不带 Behavior-Change trailer → 被拒
    writeFileSync(path.join(wtDir, 'src', 'shared', 'messageFold.ts'), '// valid fold change\nexport const foldOk = true;\n');
    writeFileSync(path.join(wtDir, 'test', 'snapshots', 'kimi', 'basic-turn', 'expected.json'), '{"ok":false}\n');
    git(wtDir, ['add', '-A']);
    git(wtDir, ['commit', '-m', 'test(engine): update snapshot without trailer']);
    let rejectedMissingTrailer = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      if (String(err.message).includes('Behavior-Change')) rejectedMissingTrailer = true;
    }
    assert(rejectedMissingTrailer, '不带 Behavior-Change trailer 修改 expected.json 必须被拒');

    // 4. 带 Behavior-Change 却标 P2 翻转提交 → 被拒
    git(wtDir, ['commit', '--amend', '-m', 'refactor(engine): P2 flip authoritative\n\nRefactor-Kind: p2-flip\nBehavior-Change: mixed']);
    let rejectedP2Flip = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      if (String(err.message).includes('P2 翻转/删除提交严禁修改 expected.json')) rejectedP2Flip = true;
    }
    assert(rejectedP2Flip, 'P2 翻转提交含 expected.json diff 必须被拒');

    // 5. 拆分独立提交：提交 A 合规改 expected.json + Behavior-Change；提交 B 独立 P2 翻转（不改 expected.json）
    //    同时改动 browser 文件，验证负载敏感报告命中 src/main/browser/**
    git(wtDir, ['commit', '--amend', '-m', 'feat(engine): intentional snapshot update\n\nBehavior-Change: intentional update']);
    writeFileSync(path.join(wtDir, 'src', 'main', 'browser', 'performanceTool.ts'), 'export const perf = 2;\n');
    git(wtDir, ['add', 'src/main/browser/performanceTool.ts']);
    git(wtDir, ['commit', '-m', 'refactor(engine): P2 flip authoritative\n\nRefactor-Kind: p2-flip']);

    const okRes = executeLand({ cwd: wtDir, skipMerge: true });
    assert(okRes.receipt.passed === true && existsSync(okRes.receiptPath), '独立 Behavior-Change + 独立 P2 flip 提交必须通过并写入回执');
    assert(okRes.receipt.seamPacks.some((p) => p.id === 'engine-ir-lifecycle-session-shared'), '回执应记录命中的接缝包');
    const e2eReceipt = okRes.receipt.seamPacks.find((p) => p.id === 'engine-ir-lifecycle-session-shared')?.e2e;
    assert(
      e2eReceipt?.targets?.includes('test/e2e/sample.scenario.ts') && e2eReceipt?.skipped === true,
      '回执必须记录接缝 E2E 目标与内存级跳过说明',
    );
    const seamConfigPath = path.join(wtDir, 'scripts', 'seam-packs.json');
    const originalSeamConfig = readFileSync(seamConfigPath, 'utf8');
    const brokenSeamConfig = JSON.parse(originalSeamConfig);
    brokenSeamConfig.packs[0].e2e.push('test/e2e/missing.scenario.ts');
    writeFileSync(seamConfigPath, JSON.stringify(brokenSeamConfig, null, 2));
    git(wtDir, ['add', 'scripts/seam-packs.json']);
    git(wtDir, ['commit', '-m', 'chore: point seam e2e target to missing file']);
    let missingE2eRejected = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      missingE2eRejected = String(err.message).includes('不存在 E2E');
    }
    assert(missingE2eRejected, 'seam e2e 目标不存在时必须 fail-closed 报错');
    writeFileSync(seamConfigPath, originalSeamConfig);
    git(wtDir, ['add', 'scripts/seam-packs.json']);
    git(wtDir, ['commit', '-m', 'chore: restore seam e2e target']);
    writeFileSync(seamConfigPath, '{not-json');
    let invalidJsonRejected = false;
    try {
      loadJson(seamConfigPath);
    } catch (err) {
      invalidJsonRejected = String(err.message).includes('不是合法 JSON') && String(err.message).includes('seam-packs.json');
    }
    assert(invalidJsonRejected, '非 JSON 配置不得静默跳过，错误必须点名文件');
    writeFileSync(seamConfigPath, originalSeamConfig);
    assert(okRes.receipt.checks.some((c) => c.name === 'ci-static' && c.ok), '回执必须记录 ci-static');
    assert(okRes.receipt.checks.some((c) => c.name === 'vitest-related' && c.ok), '回执必须记录 vitest-related');
    assert(okRes.receipt.checks.some((c) => c.name === 'seam-packs-vitest' && c.ok), '回执必须记录 seam-packs-vitest');
    assert(
      okRes.receipt.loadSensitiveReport[0]?.tests.includes('src/main/browser/performanceTool.test.ts'),
      '改动 src/main/browser/** 必须命中负载敏感报告',
    );

    // 6. 缺失 vitest 二进制时 fail-closed
    rmSync(path.join(wtDir, 'node_modules', 'vitest', 'vitest.mjs'));
    let failedMissingVitest = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      if (String(err.message).includes('vitest')) failedMissingVitest = true;
    }
    assert(failedMissingVitest, '缺失 vitest 二进制时必须 fail-closed 拒绝');
    writeFileSync(path.join(wtDir, 'node_modules', 'vitest', 'vitest.mjs'), 'process.exit(0);\n');

    // 7. 基线膨胀在 land 的逐提交策略校验中同样拒绝；合法显式理由才可放行。
    mkdirSync(path.join(wtDir, 'scripts'), { recursive: true });
    const oxlintPath = path.join(wtDir, 'scripts', 'oxlint-baseline.json');
    writeFileSync(oxlintPath, '{"violations":[]}\n');
    git(wtDir, ['add', 'scripts/oxlint-baseline.json']);
    git(wtDir, ['commit', '-m', 'chore: seed empty baseline']);
    writeFileSync(oxlintPath, '{"violations":[{"path":"a.ts","rule":"r","count":1}]}\n');
    git(wtDir, ['add', 'scripts/oxlint-baseline.json']);
    git(wtDir, ['commit', '-m', 'chore: expand baseline without reason']);
    let rejectedBaseline = false;
    try {
      executeLand({ cwd: wtDir, skipMerge: true });
    } catch (err) {
      if (String(err.message).includes('Baseline-Regression')) rejectedBaseline = true;
    }
    assert(rejectedBaseline, 'land 必须拒绝无 Baseline-Regression 的基线膨胀提交');
    git(wtDir, ['commit', '--amend', '-m', 'chore: expand baseline with reason\n\nBaseline-Regression: temporary debt tracked in #123']);
    const baselineOk = executeLand({ cwd: wtDir, skipMerge: true });
    assert(baselineOk.receipt.passed === true, '带有效 Baseline-Regression 的基线膨胀提交应通过 land');
  } finally {
    if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal;
    if (savedGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = savedGitConfigNoSystem;
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[land selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[land selftest] OK（主树拒 / 接缝包红 / 无 trailer 拒 / 拆分提交通过 / browser 负载报告 / 缺 vitest 拒）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  if (args.includes('--skip-static') || args.includes('--no-load-sensitive')) {
    console.error('[land] 拒绝使用旁路参数（--skip-static / --no-load-sensitive）；合入闸不允许跳过必跑校验。');
    process.exit(2);
  }
  const idx = args.indexOf('--base');
  const base = idx >= 0 && args[idx + 1] ? args[idx + 1] : 'main';
  try {
    const out = executeLand({
      cwd: ROOT,
      base,
      apply: args.includes('--apply'),
      skipMerge: args.includes('--skip-merge'),
    });
    if (args.includes('--json')) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`[land] 合入闸通过：SHA ${out.receipt.sha.slice(0, 12)}`);
      console.log(`[land] 回执已写入：${out.receiptPath}`);
      if (out.receipt.seamPacks.length) {
        console.log(`[land] 命中接缝包：${out.receipt.seamPacks.map((p) => p.id).join(', ')}`);
      }
      if (out.receipt.loadSensitiveReport.length) {
        for (const r of out.receipt.loadSensitiveReport) {
          console.log(`[land] 负载敏感隔离报告（不阻断）：${r.ok ? 'PASS' : 'WARN/FAIL'} (${r.durationMs}ms) ${r.tests.join(', ')}`);
        }
      }
      console.log(`[land] ${out.applyNote}`);
    }
  } catch (err) {
    console.error(`[land] 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
