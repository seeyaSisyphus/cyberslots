#!/usr/bin/env node
/**
 * install-hooks.mjs — 安装本地 git 钩子（pre-commit / commit-msg）。
 *
 * 为什么需要安装器：`.git/hooks/` **不进版本库**，克隆下来是空的。若只把钩子脚本
 * 提交进 `scripts/`，新克隆的机器上它永远不会执行 —— 门禁就成了摆设。故这里把
 * 钩子内容写成可提交的脚本（本文件），由它负责落到 `.git/hooks/`，并把辅助脚
 * 本镜像一份到 `<git-common-dir>/cs-hooks/`（让尚未合入 `scripts/git-hooks/` 的
 * 旧分支 worktree 也能跑通且不因缺文件阻断）。
 *
 * 钩子职责：
 *   - `pre-commit`（只做秒级检查）：对暂存文件跑 oxlint 最小规则集（由 precommit-guard.mjs 硬守卫）；
 *   - `commit-msg`：校验 fix 提交的 `Defect-Class` / `Found-By`、快照期望修改的 `Behavior-Change`。
 *
 * 已下线：`reference-transaction`（main 合入回执闸）。它曾要求 `refs/heads/main` 只能前进到
 * 带 `scripts/land.mjs` 回执的 SHA，但钩子只在本机生效（CI 不装、`.git/hooks` 不入库）、
 * 且本仓从未真正走过该流程 —— 只剩「每次 main 提交必须填 CS_LAND_BYPASS_REASON」的摩擦。
 * 按用户决策下架：安装器会在 install/remove 时顺手清理旧版残留安装（只动带归属标记的）。
 * `scripts/land.mjs` 仍可手动跑（跑 ci-static + 相关测试后合入），回执降级为证据留痕。
 *
 * 命令：
 *   node scripts/install-hooks.mjs           # 安装（已存在则覆盖，先备份）
 *   node scripts/install-hooks.mjs --remove  # 卸载（仅当是本工具安装的钩子）
 *   node scripts/install-hooks.mjs --status  # 查看当前状态
 *   node scripts/install-hooks.mjs --selftest # 临时仓自检（含旧分支 worktree 兜底验证）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_NAME = 'pre-commit';

/** 钩子内容里的标记：卸载/覆盖时据此判断「这个钩子是不是我们装的」。 */
const MARKER = '# installed-by: scripts/install-hooks.mjs';

const HOOK_BODY = `#!/bin/sh
${MARKER}
# 暂存文件 lint（oxlint 最小规则集）。秒级；全量门禁在 CI。
# 跳过：git commit --no-verify（不推荐，会连同其它检查一起跳过）
exec node scripts/lint-guard.mjs --staged
`;

function buildHookWrapper({ comment, relScript, passArgs }) {
  return `#!/bin/sh
${MARKER}
${comment}
if [ -f "${relScript}" ]; then
  exec node "${relScript}" ${passArgs}
fi
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)"
case "$COMMON_DIR" in
  /*|[A-Za-z]:/*|[A-Za-z]:\\\\*) ;;
  "") ;;
  *) COMMON_DIR="$PWD/$COMMON_DIR" ;;
esac
FALLBACK="$COMMON_DIR/cs-hooks/${relScript}"
if [ -n "$COMMON_DIR" ] && [ -f "$FALLBACK" ]; then
  exec node "$FALLBACK" ${passArgs}
fi
echo "[git-hook] 找不到 ${relScript} 且无 cs-hooks 兜底，fail-closed 拒绝" >&2
exit 1
`;
}

const COMMIT_MSG_BODY = buildHookWrapper({
  comment: '# P0 提交规范：校验 Defect-Class / Found-By 与 Behavior-Change trailer。',
  relScript: 'scripts/git-hooks/commit-msg.mjs',
  passArgs: '"$1"',
});

const EXTRA_HOOKS = [{ name: 'commit-msg', body: COMMIT_MSG_BODY }];

/** 旧版会安装、现已下线的钩子：只清理带归属标记的残留（其它来源一律不动）。 */
const LEGACY_HOOKS = [
  { name: 'reference-transaction', reason: 'main 合入回执闸已下线，本地 main 提交不再被回执拦截' },
];

const SYNC_FILES = ['scripts/git-hooks/commit-msg.mjs', 'scripts/lib/gitTrailers.mjs', 'scripts/lib/gitBypass.mjs', 'scripts/lib/baselineDiff.mjs'];

/** 旧版同步过的镜像脚本（对应钩子已下线）：同步时顺手清掉，别留一个没人执行的死副本。 */
const LEGACY_SYNC_FILES = ['scripts/git-hooks/reference-transaction.mjs'];

/** 解析 git 钩子目录（兼容 worktree / 自定义 core.hooksPath）。 */
function resolveHooksDir(root = ROOT) {
  let dir;
  try {
    dir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(`无法定位 git 钩子目录（不是 git 仓库？）：${err.message}`);
  }
  return path.isAbsolute(dir) ? dir : path.join(root, dir);
}

function resolveCommonDir(root = ROOT) {
  const dir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  return path.isAbsolute(dir) ? dir : path.resolve(root, dir);
}

function hookPath(name = HOOK_NAME, root = ROOT) {
  return path.join(resolveHooksDir(root), name);
}

/** 是否已装（且是我们的钩子）。 */
function isInstalled(name = HOOK_NAME, root = ROOT) {
  const p = hookPath(name, root);
  if (!fs.existsSync(p)) return false;
  return fs.readFileSync(p, 'utf8').includes(MARKER);
}

function syncFallbackScripts(sourceRoot, commonDir) {
  const targetBase = path.join(commonDir, 'cs-hooks');
  for (const rel of SYNC_FILES) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`缺少钩子运行脚本：${rel}`);
    }
    const dst = path.join(targetBase, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  for (const rel of LEGACY_SYNC_FILES) {
    const stale = path.join(targetBase, rel);
    if (fs.existsSync(stale)) fs.rmSync(stale);
  }
  return targetBase;
}

export function cmdStatus({ root = ROOT, quiet = false } = {}) {
  const hooksDir = resolveHooksDir(root);
  const items = [];
  if (!quiet) console.log(`[hooks] 钩子目录：${path.relative(root, hooksDir)}`);
  for (const name of [HOOK_NAME, ...EXTRA_HOOKS.map((h) => h.name)]) {
    const p = hookPath(name, root);
    const exists = fs.existsSync(p);
    const ours = exists && isInstalled(name, root);
    items.push({ name, path: p, exists, ours });
    if (!quiet) {
      console.log(`[hooks] ${name}：${exists ? '已存在' : '不存在'}${exists ? `（${ours ? '本工具安装' : '其它来源'}）` : ''}`);
    }
  }
  for (const legacy of LEGACY_HOOKS) {
    const p = hookPath(legacy.name, root);
    if (!fs.existsSync(p)) continue;
    const ours = isInstalled(legacy.name, root);
    if (!quiet) {
      console.log(`[hooks] ${legacy.name}：已存在（${ours ? '本工具旧版安装，下次 install/remove 会清理' : '其它来源，保持原样'}；${legacy.reason}）；`);
    }
  }
  return { hooksDir, items };
}

/** 清理旧版已下线钩子的残留安装（只动带归属标记的，其它来源一律不动）。 */
function removeLegacyHooks(root, quiet) {
  for (const legacy of LEGACY_HOOKS) {
    const p = hookPath(legacy.name, root);
    if (!fs.existsSync(p)) continue;
    if (!isInstalled(legacy.name, root)) {
      if (!quiet) console.log(`[hooks] ${legacy.name} 不是本工具安装的，保持原样（${legacy.reason}）。`);
      continue;
    }
    fs.rmSync(p);
    if (!quiet) console.log(`[hooks] 已清理旧版 ${legacy.name} 钩子（${legacy.reason}）。`);
  }
}

function installOne(root, dir, name, body, quiet) {
  const p = path.join(dir, name);
  if (fs.existsSync(p)) {
    const cur = fs.readFileSync(p, 'utf8');
    if (cur === body) {
      if (!quiet) console.log(`[hooks] ${name} 已是最新，无需改动。`);
      return;
    }
    const backup = `${p}.backup-${Date.now()}`;
    fs.copyFileSync(p, backup);
    if (!quiet) console.log(`[hooks] 已备份原有 ${name} → ${path.relative(root, backup)}`);
  }
  fs.writeFileSync(p, body, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(p, 0o755);
  } catch {
    /* Windows 无需执行位，忽略 */
  }
  if (!quiet) console.log(`[hooks] 已安装 ${name} → ${path.relative(root, p)}`);
}

export function cmdInstall({ root = ROOT, scriptSourceRoot = root, quiet = false } = {}) {
  const dir = resolveHooksDir(root);
  const commonDir = resolveCommonDir(root);
  fs.mkdirSync(dir, { recursive: true });
  syncFallbackScripts(scriptSourceRoot, commonDir);
  installOne(root, dir, HOOK_NAME, HOOK_BODY, quiet);
  for (const h of EXTRA_HOOKS) {
    installOne(root, dir, h.name, h.body, quiet);
  }
  removeLegacyHooks(root, quiet);
  if (!quiet) {
    console.log('[hooks] 已启用 pre-commit（staged lint）、commit-msg（trailers）；main 合入回执闸已下线。');
  }
}

export function cmdRemove({ root = ROOT, quiet = false } = {}) {
  for (const name of [HOOK_NAME, ...EXTRA_HOOKS.map((h) => h.name), ...LEGACY_HOOKS.map((h) => h.name)]) {
    const p = hookPath(name, root);
    if (!fs.existsSync(p)) {
      if (!quiet) console.log(`[hooks] ${name} 未安装，无需卸载。`);
      continue;
    }
    const legacy = LEGACY_HOOKS.some((h) => h.name === name);
    if (!isInstalled(name, root)) {
      if (legacy) {
        if (!quiet) console.log(`[hooks] ${name} 不是本工具安装的，保持原样。`);
        continue;
      }
      throw new Error(`拒绝卸载 ${name}：该钩子不是本工具安装的（缺少归属标记）。`);
    }
    fs.rmSync(p);
    if (!quiet) console.log(`[hooks] 已卸载 ${name}。`);
  }
  const fallbackDir = path.join(resolveCommonDir(root), 'cs-hooks');
  if (fs.existsSync(fallbackDir)) {
    fs.rmSync(fallbackDir, { recursive: true, force: true });
  }
}

function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-install-hooks-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  const git = (cwd, args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const gitTry = (cwd, args) => {
    try {
      const out = git(cwd, args);
      return { ok: true, out };
    } catch (err) {
      return { ok: false, out: `${err.stdout ?? ''}\n${err.stderr ?? ''}` };
    }
  };

  try {
    const mainDir = path.join(tmp, 'main-repo');
    const oldWtDir = path.join(tmp, 'old-wt');
    fs.mkdirSync(path.join(mainDir, 'scripts'), { recursive: true });
    git(mainDir, ['init', '-b', 'main']);
    git(mainDir, ['config', 'user.email', 'selftest@example.com']);
    git(mainDir, ['config', 'user.name', 'Selftest']);
    // 旧基线提交：没有 scripts/git-hooks/，只有秒级 pre-commit 目标
    fs.writeFileSync(path.join(mainDir, 'scripts', 'lint-guard.mjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(mainDir, 'README.md'), 'init\n');
    git(mainDir, ['add', '-A']);
    git(mainDir, ['commit', '-m', 'chore: init']);

    // 从未含 git-hooks 的基线分出旧工作树
    git(mainDir, ['worktree', 'add', oldWtDir, '-b', 'feat/old-branch']);

    // 旧版本会装 reference-transaction（main 合入回执闸），现已下线 ——
    // 安装器必须顺手清掉带归属标记的旧安装，否则改代码也拦不住旧机器上的闸。
    const legacyHookPath = path.join(mainDir, '.git', 'hooks', 'reference-transaction');
    fs.mkdirSync(path.dirname(legacyHookPath), { recursive: true });
    fs.writeFileSync(legacyHookPath, `#!/bin/sh\n${MARKER}\nexit 1\n`);

    // 在 mainDir 安装钩子，但脚本源码取自真实 ROOT
    cmdInstall({ root: mainDir, scriptSourceRoot: ROOT, quiet: true });
    const status = cmdStatus({ root: mainDir, quiet: true });
    assert(status.items.length === 2 && status.items.every((i) => i.exists && i.ours), '两个受管钩子必须全部安装且归属正确');
    assert(!fs.existsSync(legacyHookPath), '旧版 reference-transaction 安装必须被 install 清理');

    // 在不含 scripts/git-hooks/ 的旧分支 worktree 提交裸 fix → 必须被 commit-msg 兜底拦截
    fs.writeFileSync(path.join(oldWtDir, 'README.md'), 'v2\n');
    git(oldWtDir, ['add', 'README.md']);
    const badCommit = gitTry(oldWtDir, ['commit', '-m', 'fix(engine): missing trailers']);
    assert(!badCommit.ok, '旧分支 worktree 中缺少 trailer 的 fix 提交必须被 commit-msg 拒绝');

    // 补齐 trailers → 必须通过
    const goodCommit = gitTry(oldWtDir, [
      'commit',
      '-m',
      'fix(engine): with trailers\n\nDefect-Class: stateful-turn\nFound-By: replay',
    ]);
    assert(goodCommit.ok, `旧分支 worktree 合法提交应通过，实际：${goodCommit.out}`);

    // 回执闸已下线：无回执直接前进 refs/heads/main 必须放行（这正是用户要的「不被拦」）
    const mainHead = git(mainDir, ['rev-parse', 'main']).trim();
    const wtHead = git(oldWtDir, ['rev-parse', 'HEAD']).trim();
    const advance = gitTry(mainDir, ['update-ref', 'refs/heads/main', wtHead, mainHead]);
    assert(advance.ok, `无回执推进 refs/heads/main 应放行（回执闸已下线），实际：${advance.out}`);

    // 卸载干净
    cmdRemove({ root: mainDir, quiet: true });
    const statusAfter = cmdStatus({ root: mainDir, quiet: true });
    assert(statusAfter.items.every((i) => !i.exists), 'cmdRemove 必须卸载所有已安装钩子');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[install-hooks selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[install-hooks selftest] OK（两钩子安装 / 旧版 ref-tx 清理 / 旧分支 worktree 兜底执行 / commit-msg 拦截 / main 推进放行 / 卸载）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    if (argv.includes('--selftest')) process.exit(selftest());
    else if (argv.includes('--remove')) cmdRemove();
    else if (argv.includes('--status')) cmdStatus();
    else cmdInstall();
  } catch (err) {
    console.error(`[hooks] ${err.message}`);
    process.exit(1);
  }
}
