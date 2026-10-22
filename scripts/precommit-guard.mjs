#!/usr/bin/env node
/**
 * precommit-guard.mjs — pre-commit 钩子正文守卫。
 *
 * 为什么需要它：`.git/hooks/` **不进版本库**，钩子正文的唯一真源是
 * `scripts/install-hooks.mjs` 里的 `HOOK_BODY` 模板字符串。往这段字符串里塞
 * `typecheck` / 全量单测，在评审里看不出任何异常（它就是一段字符串），却会让
 * 每次提交多等几十秒 —— 开发者随后就会用 `git commit --no-verify` 永久绕过钩子，
 * 那时连秒级的 staged lint 也一起失效（契约 205：护栏不能自己先烂掉）。
 * 本守卫把「钩子只做一件事」变成机器判据。
 *
 * 判据（全部对 install-hooks.mjs 源码求值，不执行安装、不碰 .git）：
 *   1. 正文只有**一条**可执行命令，且精确为 `exec node scripts/lint-guard.mjs --staged`；
 *   2. 必须保留归属标记 MARKER（install-hooks 卸载/覆盖时据此判断是不是我们装的）；
 *   3. 必须用 `exec` 启动（不套中间 shell，git 才能拿到真实的退出码）；
 *   4. 禁止 `--init` / `--force` / `typecheck` / `test:full` / `npm test` / `vitest` /
 *      `check:ci`（重门禁一律留 CI，钩子只做秒级检查）。
 *
 * 为什么用 readFileSync + 正则提取而不是 import：install-hooks.mjs 没有导出
 * HOOK_BODY（它不在本次允许改动面内，也不该为了守卫改它）。提取不到即 fail-closed
 * —— 源码结构变了必须有人来看一眼，而不是静默「通过」。
 *
 * 命令：
 *   node scripts/precommit-guard.mjs             # 校验 install-hooks.mjs 的钩子正文
 *   node scripts/precommit-guard.mjs --selftest  # 5 个变异体自检（证明判据真会红）
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_HOOKS = join(ROOT, 'scripts', 'install-hooks.mjs');

/** 钩子唯一允许的命令：秒级、只对暂存文件跑 lint，退出码直接传播。 */
const EXPECTED_COMMAND = 'exec node scripts/lint-guard.mjs --staged';

/** 禁用项：命中即红（含注释里出现也算 —— 不用「注释藏命令」给自己开口子）。 */
const BANNED_TOKENS = ['--init', '--force', 'typecheck', 'test:full', 'npm test', 'vitest', 'check:ci'];

/** 源码里的 MARKER 常量（单双引号皆可；提取不到即 fail-closed）。 */
const MARKER_RE = /const MARKER = (['"])(.*?)\1;/u;
/** 源码里的 HOOK_BODY 模板字符串（保留 ${…} 原样，交给调用方求值/校验）。 */
const HOOK_BODY_RE = /const HOOK_BODY = `([\s\S]*?)`;/u;

/**
 * 从 install-hooks.mjs 源码提取钩子正文与 MARKER。
 *
 * 模板里只允许 `${MARKER}` 这一种插值（正文内容就是静态字符串）；其余插值无法
 * 静态求值，直接报错而不是猜 —— 守卫宁可红，也不要对着「大概是这样」的正文放行。
 */
function resolveHookBody(source) {
  const bodyMatch = source.match(HOOK_BODY_RE);
  if (!bodyMatch) throw new Error('install-hooks.mjs 中找不到 HOOK_BODY 模板字符串（结构变化，fail-closed）');
  const markerMatch = source.match(MARKER_RE);
  if (!markerMatch) throw new Error('install-hooks.mjs 中找不到 MARKER 常量（结构变化，fail-closed）');
  const marker = markerMatch[2];
  return { body: bodyMatch[1].replaceAll('${MARKER}', marker), marker };
}

/** 纯函数：返回问题列表；空数组 = 通过。CLI 与 --selftest 共用同一实现。 */
function validateHookBody(body, marker) {
  const problems = [];
  if (!body.trim()) return ['钩子正文为空'];

  const lines = body.split('\n');
  if (!lines[0].trim().startsWith('#!')) problems.push('钩子正文首行必须是 shebang（#!…）');

  // 可执行命令 = 去掉空行与注释（# 开头）之后剩下的行。只允许一条。
  const commands = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (commands.length !== 1) {
    problems.push(`钩子必须只有一条可执行命令，实际 ${commands.length} 条：${commands.join(' | ') || '（无）'}`);
  }
  if (!commands.includes(EXPECTED_COMMAND)) {
    problems.push(`钩子必须精确执行「${EXPECTED_COMMAND}」（当前：${commands.join(' | ') || '（无）'}）`);
  }
  if (!body.includes(marker)) problems.push(`钩子正文缺少归属标记 MARKER（${marker}）`);
  for (const token of BANNED_TOKENS) {
    if (body.includes(token)) {
      problems.push(`钩子正文禁止包含「${token}」（重门禁一律留 CI，钩子只做秒级 staged lint）`);
    }
  }
  const leftover = body.match(/\$\{[^}]+\}/u);
  if (leftover) problems.push(`钩子正文含无法静态求值的插值：${leftover[0]}`);
  return problems;
}

/**
 * --selftest：5 个变异体证明判据真会红（契约 203）。
 *
 * 变异体都从**真实正文**派生（而不是另写一份假样本），所以 install-hooks.mjs 一改，
 * 自检也跟着改 —— 不会出现「自检对着一份过期样本自说自话」。同时先断言真实正文
 * 零问题：守卫若恒红，同样不能算门禁。
 */
function cmdSelftest() {
  const problems = [];
  let body;
  let marker;
  try {
    ({ body, marker } = resolveHookBody(readFileSync(INSTALL_HOOKS, 'utf8')));
  } catch (err) {
    console.error(`[precommit] selftest 失败：${err.message}`);
    process.exit(1);
  }

  const baseline = validateHookBody(body, marker);
  if (baseline.length) problems.push(`真实钩子正文未通过（守卫恒红）：${baseline.join('；')}`);

  const mutants = [
    {
      label: '塞 typecheck',
      body: body.replace(EXPECTED_COMMAND, `${EXPECTED_COMMAND}\nnpm run typecheck`),
      needle: 'typecheck',
    },
    {
      label: '塞 scope-guard --init',
      body: body.replace(EXPECTED_COMMAND, `${EXPECTED_COMMAND}\nnode scripts/scope-guard.mjs --init`),
      needle: '--init',
    },
    { label: '去掉 --staged', body: body.replace(' --staged', ''), needle: EXPECTED_COMMAND },
    { label: '去掉 exec', body: body.replace('exec ', ''), needle: EXPECTED_COMMAND },
    {
      label: '去掉 MARKER',
      body: body.split('\n').filter((l) => !l.includes(marker)).join('\n'),
      needle: 'MARKER',
    },
  ];

  for (const mutant of mutants) {
    if (mutant.body === body) {
      problems.push(`变异体「${mutant.label}」未改变正文（反例构造失败）`);
      continue;
    }
    const got = validateHookBody(mutant.body, marker);
    if (!got.length) {
      problems.push(`变异体「${mutant.label}」未被检出`);
    } else if (!got.some((p) => p.includes(mutant.needle))) {
      problems.push(`变异体「${mutant.label}」虽报红，但未命中判据「${mutant.needle}」：${got.join('；')}`);
    }
  }

  if (problems.length) {
    console.error(`[precommit] selftest 失败（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(
    `[precommit] selftest 通过：真实正文零问题 + ${mutants.length} 个变异体（塞 typecheck / 塞 --init / 去 --staged / 去 exec / 去 MARKER）全部报红。`,
  );
}

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) {
    cmdSelftest();
  } else {
    const { body, marker } = resolveHookBody(readFileSync(INSTALL_HOOKS, 'utf8'));
    const problems = validateHookBody(body, marker);
    if (problems.length) {
      console.error('[precommit] 钩子正文守卫失败：');
      for (const p of problems) console.error('  ✗ ' + p);
      process.exit(1);
    }
    console.log(`[precommit] 钩子正文通过：唯一命令 = ${EXPECTED_COMMAND}，MARKER 保留，无重门禁。`);
  }
} catch (err) {
  console.error(`[precommit] ${err.message}`);
  process.exit(1);
}
