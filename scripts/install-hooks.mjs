#!/usr/bin/env node
/**
 * install-hooks.mjs — 安装本地 git 钩子（pre-commit）。
 *
 * 为什么需要安装器：`.git/hooks/` **不进版本库**，克隆下来是空的。若只把钩子脚本
 * 提交进 `scripts/`，新克隆的机器上它永远不会执行 —— 门禁就成了摆设。故这里把
 * 钩子内容写成可提交的脚本（本文件），由它负责落到 `.git/hooks/pre-commit`。
 *
 * 钩子职责（只做**秒级**检查）：对**暂存文件**跑 oxlint 最小规则集。
 * 为什么不在这里跑全量门禁：pre-commit 是「写代码当下」的反馈通道，一旦超过几秒，
 * 开发者就会用 `--no-verify` 永久绕过它 —— 那时连秒级检查也一起失效。全量检查
 * （typecheck / test / coverage / 卫生门禁）留给 CI，钩子只管「你正在改的这几行」。
 *
 * 命令：
 *   node scripts/install-hooks.mjs           # 安装（已存在则覆盖，先备份）
 *   node scripts/install-hooks.mjs --remove  # 卸载（仅当是本工具安装的钩子）
 *   node scripts/install-hooks.mjs --status  # 查看当前状态
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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

/** 解析 git 钩子目录（兼容 worktree / 自定义 core.hooksPath）。 */
function resolveHooksDir() {
  let dir;
  try {
    dir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(`无法定位 git 钩子目录（不是 git 仓库？）：${err.message}`);
  }
  return path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
}

function hookPath() {
  return path.join(resolveHooksDir(), HOOK_NAME);
}

/** 是否已装（且是我们的钩子）。 */
function isInstalled() {
  const p = hookPath();
  if (!fs.existsSync(p)) return false;
  return fs.readFileSync(p, 'utf8').includes(MARKER);
}

function cmdStatus() {
  const p = hookPath();
  const exists = fs.existsSync(p);
  console.log(`[hooks] 钩子目录：${path.relative(ROOT, resolveHooksDir())}`);
  console.log(`[hooks] ${HOOK_NAME}：${exists ? '已存在' : '不存在'}`);
  if (exists) {
    console.log(`[hooks] 归属：${isInstalled() ? '本工具安装' : '其它来源（install 会先备份）'}`);
  }
}

function cmdInstall() {
  const dir = resolveHooksDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = hookPath();

  // 覆盖前备份：可能是开发者手写的钩子，不能默默丢掉。
  if (fs.existsSync(p)) {
    const cur = fs.readFileSync(p, 'utf8');
    if (cur === HOOK_BODY) {
      console.log('[hooks] pre-commit 已是最新，无需改动。');
      return;
    }
    const backup = `${p}.backup-${Date.now()}`;
    fs.copyFileSync(p, backup);
    console.log(`[hooks] 已备份原有钩子 → ${path.relative(ROOT, backup)}`);
  }

  fs.writeFileSync(p, HOOK_BODY, { encoding: 'utf8', mode: 0o755 });
  // Windows 上 mode 不生效，显式再设一次（git 在 Windows 会忽略执行位，但保持一致性）。
  try {
    fs.chmodSync(p, 0o755);
  } catch {
    /* Windows 无需执行位，忽略 */
  }
  console.log(`[hooks] 已安装 ${HOOK_NAME} → ${path.relative(ROOT, p)}`);
  console.log('[hooks] 生效范围：暂存文件的 oxlint 检查（秒级）。全量门禁在 CI。');
}

function cmdRemove() {
  const p = hookPath();
  if (!fs.existsSync(p)) {
    console.log('[hooks] 未安装，无需卸载。');
    return;
  }
  if (!isInstalled()) {
    console.error('[hooks] 拒绝卸载：该钩子不是本工具安装的（缺少归属标记）。');
    console.error('  如需移除请手工处理，以免误删你自己的钩子。');
    process.exit(1);
  }
  fs.rmSync(p);
  console.log(`[hooks] 已卸载 ${HOOK_NAME}。`);
}

const argv = process.argv.slice(2);
try {
  if (argv.includes('--remove')) cmdRemove();
  else if (argv.includes('--status')) cmdStatus();
  else cmdInstall();
} catch (err) {
  console.error(`[hooks] ${err.message}`);
  process.exit(1);
}
