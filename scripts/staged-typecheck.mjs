#!/usr/bin/env node
/**
 * staged-typecheck — 「暂存区即将被提交的内容」干净检出类型检查。
 *
 * 为什么要有它：多个 AI 会话共用一个工作树时，A 会话提交自己的文件，却漏带了 B 会话刚改好、
 * 本地能编译的依赖（工作树里有、暂存区里没有）。工作树上跑 typecheck 永远是绿的，提交后别人
 * 一拉就红 —— 仓库里 `fix(build): 补齐…并发提交的跨会话编译依赖`（e108dafa / 523b696b /
 * ce95bcdf）与 `435bc2a2 并发提交覆盖` 就是这类事故。本脚本只检查 **index 里的内容**：
 *   git checkout-index 导出暂存区 → 临时目录（node_modules 以符号链接复用）→ 按暂存路径只跑
 *   相关的 tsc 配置（node / web / mobile）。工作树里的未暂存改动对结果零影响。
 *
 * 用法：
 *   node scripts/staged-typecheck.mjs            检查暂存区（无暂存文件则直接通过）
 *   node scripts/staged-typecheck.mjs --all      无视暂存路径，三套配置全跑
 *   node scripts/staged-typecheck.mjs --selftest 在临时 git 仓库里造「工作树有、暂存区缺」的反例，证明真会红
 *
 * 定位：重门禁，**不挂 pre-commit**（precommit-guard 契约：钩子只许 staged lint），
 * 供提交前手动跑 / pre-push / CI 调用（`npm run check:staged`）。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 项目 → { 触发前缀, tsc 参数 }。顺序即执行顺序。 */
export const PROJECTS = [
  { name: 'node', triggers: ['src/main/', 'src/preload/', 'src/shared/', 'electron.vite.config.ts'], args: ['-p', 'tsconfig.node.json', '--composite', 'false'] },
  { name: 'web', triggers: ['src/renderer/', 'src/shared/', 'src/shared-ui/'], args: ['-p', 'tsconfig.web.json', '--composite', 'false'] },
  { name: 'mobile', triggers: ['mobile/', 'src/shared/', 'src/shared-ui/', 'test/'], args: ['-p', 'mobile/tsconfig.json'] },
];

export function selectProjects(stagedPaths, projects = PROJECTS, all = false) {
  if (all) return projects;
  return projects.filter((p) => stagedPaths.some((f) => p.triggers.some((t) => f === t || f.startsWith(t))));
}

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export function stagedPaths(repo) {
  return git(repo, ['diff', '--cached', '--name-only', '--diff-filter=ACMRD']).split('\n').map((s) => s.trim()).filter(Boolean);
}

/** 导出暂存区到临时目录并逐项目跑 tsc。返回 { ok, results[] }。 */
export function checkIndex({ repo = ROOT, projects = PROJECTS, all = false, tscBin = path.join(ROOT, 'node_modules/typescript/bin/tsc'), nodeModulesFrom = [] } = {}) {
  const paths = stagedPaths(repo);
  const picked = selectProjects(paths, projects, all);
  if (!picked.length) return { ok: true, results: [], skipped: true, staged: paths.length };
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'staged-tc-'));
  try {
    git(repo, ['checkout-index', '-a', '-f', `--prefix=${tmp}${path.sep}`]);
    for (const [rel, abs] of nodeModulesFrom) {
      if (existsSync(abs)) {
        mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
        symlinkSync(abs, path.join(tmp, rel), 'junction');
      }
    }
    const results = [];
    for (const p of picked) {
      const r = spawnSync(process.execPath, [tscBin, '--noEmit', ...p.args], { cwd: tmp, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      results.push({ name: p.name, code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` });
    }
    return { ok: results.every((r) => r.code === 0), results, skipped: false, staged: paths.length };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const res = checkIndex({
    all: argv.includes('--all'),
    nodeModulesFrom: [
      ['node_modules', path.join(ROOT, 'node_modules')],
      ['mobile/node_modules', path.join(ROOT, 'mobile/node_modules')],
    ],
  });
  if (res.skipped) {
    console.log(`[staged-typecheck] 暂存区 ${res.staged} 个文件，未触及任何 tsc 项目，跳过`);
    return 0;
  }
  for (const r of res.results) {
    if (r.code === 0) console.log(`[staged-typecheck] ${r.name}: OK`);
    else {
      console.error(`[staged-typecheck] ${r.name}: FAIL\n${r.out.split('\n').slice(0, 40).join('\n')}`);
    }
  }
  if (!res.ok) {
    console.error('[staged-typecheck] 暂存区内容单独编译不过：多半漏暂存了某个依赖文件（工作树里有、index 里没有）。先 git add 补齐，或回退对它的引用。');
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------------ 自检

function selftest() {
  const fails = [];
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'staged-tc-self-'));
  const sh = (args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
  const projects = [{ name: 'fx', triggers: ['src/'], args: ['-p', 'tsconfig.json'] }];
  const opts = { repo: tmp, projects, tscBin: path.join(ROOT, 'node_modules/typescript/bin/tsc'), nodeModulesFrom: [['node_modules', path.join(ROOT, 'node_modules')]] };
  try {
    sh(['init', '-q']);
    sh(['config', 'user.email', 't@t']);
    sh(['config', 'user.name', 't']);
    writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022', types: [] }, include: ['src'] }));
    mkdirSync(path.join(tmp, 'src'));
    writeFileSync(path.join(tmp, 'src/dep.ts'), 'export const dep = 1;\n');
    writeFileSync(path.join(tmp, 'src/use.ts'), "export const u = 1;\n");
    sh(['add', '-A']);
    sh(['commit', '-qm', 'base']);

    // 反例：暂存 use.ts（引用 dep2），dep2.ts 只在工作树、不在暂存区
    writeFileSync(path.join(tmp, 'src/dep2.ts'), 'export const dep2 = 2;\n');
    writeFileSync(path.join(tmp, 'src/use.ts'), "import { dep2 } from './dep2';\nexport const u = dep2;\n");
    sh(['add', 'src/use.ts']);
    let r = checkIndex(opts);
    if (r.ok || r.skipped) fails.push('漏暂存依赖文件时必须红（工作树能编译、index 不能）');
    // 对照：工作树本身是绿的（证明门禁看的是 index 而不是工作树）
    const wt = spawnSync(process.execPath, [opts.tscBin, '--noEmit', '-p', 'tsconfig.json'], { cwd: tmp, encoding: 'utf8' });
    if (wt.status !== 0) fails.push(`对照失败：工作树本应可编译，实际 ${wt.stdout}`);

    // 正例：补暂存后转绿
    sh(['add', 'src/dep2.ts']);
    r = checkIndex(opts);
    if (!r.ok) fails.push(`依赖补齐后应转绿：${JSON.stringify(r.results)}`);

    // 未触及任何项目的暂存区 → 跳过
    sh(['commit', '-qm', 'c2']);
    writeFileSync(path.join(tmp, 'README.md'), 'x\n');
    sh(['add', 'README.md']);
    r = checkIndex(opts);
    if (!r.ok || !r.skipped) fails.push('未触及 tsc 项目的暂存区应跳过');

    // 项目选择纯函数
    const sel = selectProjects(['mobile/src/a.ts']).map((p) => p.name).join();
    if (sel !== 'mobile') fails.push(`mobile 路径只应触发 mobile 项目，实际 ${sel}`);
    const sel2 = selectProjects(['src/shared/x.ts']).map((p) => p.name).join();
    if (sel2 !== 'node,web,mobile') fails.push(`shared 路径应触发三套，实际 ${sel2}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[staged-typecheck selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[staged-typecheck selftest] OK（漏暂存依赖→红 / 补齐→绿 / 无关暂存→跳过 / 项目选择）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
