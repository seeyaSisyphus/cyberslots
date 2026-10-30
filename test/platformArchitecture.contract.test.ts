/**
 * 跨平台架构结构契约（防接线回退）。
 *
 * 本文件**不重复行为断言**：平台叶子与消费者的语义由 scripts/test-platform.mjs
 * 清单里的真实测试承担（在 Windows 与 Linux 两个 runner 上各跑一遍）。这里只钉住
 * 那些「测试全绿但接线已经退回去」的结构事实：
 *
 *   ① 平台清单纯一：无重复、全存在、覆盖本批全部平台叶子与消费者；
 *   ② package.json / run-gates.mjs / ci.yml 三处接线同源（清单只有一份）；
 *   ③ 平台中立纯逻辑叶子不 import electron（否则 Linux 跑不起来）；
 *   ④ windowState / ipc / index 只调用 autostart 门面，不重新长出平台分支；
 *   ⑤ 关键共享 API（路径身份 / 自启动内核）全仓只有一处定义。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const sourceCache = new Map<string, string>();

function readSource(rel: string): string {
  const cached = sourceCache.get(rel);
  if (cached !== undefined) return cached;
  const text = readFileSync(join(ROOT, rel), 'utf8');
  sourceCache.set(rel, text);
  return text;
}

function parseSource(rel: string): ts.SourceFile {
  return ts.createSourceFile(
    rel,
    readSource(rel),
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function importSpecifiers(rel: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    }
    // `export { x } from './y'` 也是宿主接线（windowState 的兼容 re-export 即此形态）。
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(rel));
  return out;
}

/** 文件内出现过的标识符 / 属性名（AST 级，不会把注释里的 API 名当成调用）。 */
function identifiersOf(rel: string): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) out.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(parseSource(rel));
  return out;
}

function callNames(rel: string): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) out.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) out.add(callee.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(rel));
  return out;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

const SRC_FILES = walkFiles(join(ROOT, 'src'))
  .filter((abs) => /\.(ts|tsx)$/.test(abs) && !/\.(test|spec)\./.test(abs) && !abs.endsWith('.d.ts'))
  .map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'));

/** 函数 / class / 箭头常量定义名（单实现判据只认「真定义」，不认 import / 调用）。 */
function definedNames(rel: string): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) out.add(node.name.text);
    else if (ts.isClassDeclaration(node) && node.name) out.add(node.name.text);
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      out.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(rel));
  return out;
}

function definersOf(name: string): string[] {
  return SRC_FILES.filter((rel) => readSource(rel).includes(name))
    .filter((rel) => definedNames(rel).has(name))
    .sort();
}

// ------------------------------------------------------------------ 清单

/** 本批必须覆盖的平台叶子与消费者（清单可以增，不能悄悄减）。 */
const REQUIRED_PLATFORM_FILES = [
  'test/devLauncher.test.ts',
  'test/packTarget.test.ts',
  'src/main/util/pathFlavor.test.ts',
  'src/main/util/pathIdentity.test.ts',
  'src/main/workspace/workspacePaths.test.ts',
  'src/main/remote/remoteFs.test.ts',
  'src/main/engine/changeTracker.test.ts',
  'src/main/engine/changeTracker.emptyScope.test.ts',
  'src/main/engine/changeTracker.pathIdentity.test.ts',
  'src/main/worktree/WorktreeService.test.ts',
  'src/main/worktree/WorktreeOwnership.test.ts',
  'src/main/extension/skillProjector.test.ts',
  'src/main/extension/skillService.proposal.test.ts',
  'src/main/slash/slashService.workspaceFacts.test.ts',
  'src/main/slash/slashService.route.test.ts',
  'src/main/slash/slashService.multiRoot.test.ts',
  'src/main/engine/codec/dshCodec.test.ts',
  'src/main/engine/claude/ClaudeAdapter.pathIdentity.test.ts',
  'src/main/engine/npmGlobal.test.ts',
  'src/main/platform/npmExecutable.test.ts',
  'src/main/engine/engineCliUpdate.test.ts',
  'src/main/engine/omp/subagentTranscript.test.ts',
  'src/main/fs/fileWatcher.test.ts',
  'src/main/cron/CronService.pathIdentity.test.ts',
  'src/main/config/dataDir.pathIdentity.test.ts',
  'src/main/config/pathRebase.test.ts',
  'src/main/trust/trustService.pathIdentity.test.ts',
  'src/main/platform/processTree.test.ts',
  'src/main/platform/shellProfile.test.ts',
  'src/main/engine/systemNode.test.ts',
  'src/main/engine/killTree.test.ts',
  'src/main/terminal/TerminalService.test.ts',
  'src/main/platform/autostart.test.ts',
  'src/main/platform/linuxAutostart.test.ts',
  'src/main/platform/xdgDesktopEntry.test.ts',
  'src/main/platform/autostart.ipc.test.ts',
  'test/platformArchitecture.contract.test.ts',
];

/** 从 runner 的真实导出取清单（避免合同测试自己再抄一份执行逻辑）。 */
function loadPlatformFiles(): string[] {
  const runnerUrl = new URL('../scripts/test-platform.mjs', import.meta.url).href;
  const probe =
    `const m = await import(${JSON.stringify(runnerUrl)}); ` +
    `process.stdout.write(JSON.stringify(m.PLATFORM_TEST_FILES));`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' }));
}

// ------------------------------------------------------------------ CI 解析

function stripYamlComments(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

/** 取 `jobs:` 下某个 job 的原文块（2 空格缩进的 key 到下一个 job key）。 */
function jobBlock(yml: string, job: string): string {
  const lines = yml.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^  ${job}:\\s*$`).test(line));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i]) || /^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

// ------------------------------------------------------------------ 断言

describe('平台定向清单：唯一且可执行', () => {
  it('PLATFORM_TEST_FILES 无重复、全部真实存在、覆盖本批平台叶子与消费者', () => {
    const files = loadPlatformFiles();
    expect(Array.isArray(files)).toBe(true);
    expect(files.length).toBeGreaterThanOrEqual(REQUIRED_PLATFORM_FILES.length);
    expect(new Set(files).size, '清单存在重复项').toBe(files.length);
    for (const file of files) {
      expect(file, `清单只应列测试文件：${file}`).toMatch(/\.test\.tsx?$/);
      expect(existsSync(join(ROOT, file)), `清单文件不存在：${file}`).toBe(true);
    }
    for (const required of REQUIRED_PLATFORM_FILES) {
      expect(files, `清单漏掉本批平台回归：${required}`).toContain(required);
    }
  });

  it('runner 直接跑 vitest 真实入口、shell:false、透传退出码与额外参数', () => {
    const runner = readSource('scripts/test-platform.mjs');
    expect(runner).toContain('export const PLATFORM_TEST_FILES');
    expect(runner).toContain('spawnSync(process.execPath');
    expect(runner).toContain('resolveVitestEntry()');
    expect(runner).toContain('shell: false');
    expect(runner).toContain('process.exit(result.status ?? 1)');
    expect(runner).not.toContain('shell: true');
    expect(runner).not.toContain('.bin/vitest');
  });
});

describe('三处接线同源：package / 调度器 / CI', () => {
  it('package.json 的 test:platform 走唯一 runner', () => {
    const pkg = JSON.parse(readSource('package.json')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['test:platform']).toBe('node scripts/test-platform.mjs');
  });

  it('run-gates 声明 platform 门禁与同名聚合，且 ci-all 收编它', () => {
    const gates = readSource('scripts/run-gates.mjs');
    const gate = /\n  platform: \{\n([\s\S]*?)\n  \},\n/.exec(gates);
    expect(gate, 'run-gates.mjs 缺少 platform 门禁').not.toBeNull();
    expect(gate![1]).toContain('cmd: process.execPath');
    expect(gate![1]).toContain("args: ['scripts/test-platform.mjs']");
    // 调度器只编排：门禁本身不携带第二套判据 / 依赖。
    expect(gate![1]).not.toContain('needs:');
    expect(gates).toMatch(/\n  platform: \['platform'\],/);
    expect(gates).toMatch(/AGGREGATES\['ci-all'\]\s*=\s*\[[\s\S]*?\.\.\.AGGREGATES\['platform'\]/);

    // 真跑一次 `--list`（只列声明，不起测试），证明聚合可被调度器展开。
    const listed = execFileSync(process.execPath, ['scripts/run-gates.mjs', '--list'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(listed).toContain('platform（1）');
    expect(listed).toContain('platform: L1[platform]');
  });

  it('CI 保留三条 Windows lane，并新增双 OS platform 矩阵（无 continue-on-error）', () => {
    const yml = readSource('.github/workflows/ci.yml');
    // 全量仍 Windows：三条原 lane 的 runner 与聚合调用都不得漂移。
    for (const [job, lane] of [
      ['static', 'static'],
      ['test', 'behavior'],
      ['coverage', 'coverage'],
    ] as const) {
      const block = stripYamlComments(jobBlock(yml, job));
      expect(block, `CI 缺少 ${job} job`).not.toBe('');
      expect(block, `${job} 仍必须跑在 windows-latest`).toContain('runs-on: windows-latest');
      expect(block, `${job} 的聚合调用漂移`).toContain(`npm run check:ci:${lane}`);
    }

    const platform = stripYamlComments(jobBlock(yml, 'platform'));
    expect(platform, 'CI 缺少 platform job').not.toBe('');
    expect(platform).toContain('strategy:');
    expect(platform).toContain('matrix:');
    expect(platform).toContain('os: [windows-latest, ubuntu-latest]');
    expect(platform).toContain('runs-on: ${{ matrix.os }}');
    // 安装口与三条 Windows lane 同一份 Node/npm 参数。
    expect(platform).toContain('node-version: ${{ env.NODE_VERSION }}');
    expect(platform).toContain('npm ci ${{ env.NPM_CI_FLAGS }}');
    expect(platform).toContain('node scripts/run-gates.mjs platform');
    expect(platform).not.toContain('continue-on-error');
    // 灰度期纪律：job 级 continue-on-error 会让聚合 job 看不见失败。
    expect(stripYamlComments(yml)).not.toContain('continue-on-error');

    const aggregate = stripYamlComments(jobBlock(yml, 'all-checks-passed'));
    expect(aggregate).toContain('needs: [static, test, coverage, platform]');
  });

  it('test/tsconfig.json 纳入本契约（否则结构断言从不被类型检查）', () => {
    const tsconfig = readSource('test/tsconfig.json');
    expect(tsconfig).toContain('"platformArchitecture.contract.test.ts"');
  });
});

describe('平台中立叶子不 import electron', () => {
  const LEAVES = [
    'src/main/util/pathFlavor.ts',
    'src/main/util/pathIdentity.ts',
    'src/main/workspace/workspacePaths.ts',
    'src/main/engine/codec/dshCodec.ts',
    'src/main/engine/npmGlobal.ts',
    'src/main/engine/engineCliUpdate.ts',
    'src/main/engine/systemNode.ts',
    'src/main/engine/omp/subagentTranscript.ts',
    'src/main/fs/fileWatcher.ts',
    'src/main/remote/remoteFs.ts',
    'src/main/config/pathRebase.ts',
    'src/main/platform/processTree.ts',
    'src/main/platform/shellProfile.ts',
    'src/main/platform/npmExecutable.ts',
    'src/main/platform/xdgDesktopEntry.ts',
  ];

  it('叶子只依赖 node / shared，不碰 electron（Linux runner 才能直接跑）', () => {
    for (const rel of LEAVES) {
      const electronImports = importSpecifiers(rel).filter(
        (spec) => spec === 'electron' || spec.startsWith('electron/'),
      );
      expect(electronImports, `${rel} 不得 import electron`).toEqual([]);
    }
  });
});

describe('开机自启动只有一个门面，不在宿主里重写平台分支', () => {
  const HOST_FILES = ['src/main/windowState.ts', 'src/main/ipc.ts', 'src/main/index.ts'];
  /** 只允许出现在 `src/main/platform/` 内的实现级名字。 */
  const IMPLEMENTATION_NAMES = [
    'getLoginItemSettings',
    'setLoginItemSettings',
    'healLinuxAutostart',
    'linuxAutostartEnabled',
    'setLinuxAutostartEnabled',
    'createWindowsAutostartBackend',
    'createLinuxAutostartBackend',
    'createDarwinAutostartBackend',
  ];

  it('windowState / ipc / index 只 import 并调用门面', () => {
    for (const rel of HOST_FILES) {
      expect(
        importSpecifiers(rel).some((spec) => spec.includes('platform/autostart')),
        `${rel} 必须走 platform/autostart 门面`,
      ).toBe(true);
      const names = identifiersOf(rel);
      for (const forbidden of IMPLEMENTATION_NAMES) {
        expect(names.has(forbidden), `${rel} 自写了 ${forbidden}（应委托门面）`).toBe(false);
      }
    }
    expect(callNames('src/main/ipc.ts')).toContain('loginItemStatus');
    expect(callNames('src/main/ipc.ts')).toContain('setLoginItemEnabled');
    expect(callNames('src/main/index.ts')).toContain('healAutostart');
    expect(callNames('src/main/windowState.ts')).not.toContain('setLoginItemSettings');
  });

  it('实现级名字只出现在 src/main/platform/ 内', () => {
    const violations: string[] = [];
    for (const rel of SRC_FILES) {
      if (rel.startsWith('src/main/platform/')) continue;
      const text = readSource(rel);
      for (const name of IMPLEMENTATION_NAMES) {
        if (text.includes(name)) violations.push(`${rel} 出现 ${name}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('关键共享 API 全仓单实现', () => {
  const SINGLE_IMPLEMENTATIONS = [
    { name: 'isPathWithin', file: 'src/main/util/pathFlavor.ts' },
    { name: 'pathKeyOf', file: 'src/main/util/pathFlavor.ts' },
    { name: 'isSamePath', file: 'src/main/util/pathFlavor.ts' },
    { name: 'pathNameKey', file: 'src/main/util/pathFlavor.ts' },
    { name: 'pathOps', file: 'src/main/util/pathFlavor.ts' },
    { name: 'isAbsolutePath', file: 'src/main/util/pathFlavor.ts' },
    { name: 'relativePath', file: 'src/main/util/pathFlavor.ts' },
    { name: 'pathIdentityKey', file: 'src/main/util/pathIdentity.ts' },
    { name: 'canonicalPathKey', file: 'src/main/util/pathIdentity.ts' },
    { name: 'isPathWithinIdentity', file: 'src/main/util/pathIdentity.ts' },
    { name: 'stripExtendedPathPrefix', file: 'src/main/util/pathIdentity.ts' },
    { name: 'createAutostartFacade', file: 'src/main/platform/autostart/core.ts' },
  ];

  it('路径身份与自启动内核只在声明的真源文件里定义', () => {
    for (const { name, file } of SINGLE_IMPLEMENTATIONS) {
      expect(existsSync(join(ROOT, file)), `真源文件不存在：${file}`).toBe(true);
      expect(definersOf(name), `${name} 出现第二份实现`).toEqual([file]);
    }
  });

  it('check-reuse R1 把 isPathWithin 纳入重复定义名单（门禁不只是列表装饰）', () => {
    const source = readSource('scripts/check-reuse.mjs');
    const block = /const REPEAT_DENYLIST = \[([\s\S]*?)\n\];/.exec(source);
    expect(block, 'check-reuse.mjs 缺少 REPEAT_DENYLIST').not.toBeNull();
    expect(block![1]).toContain("'isPathWithin'");
  });
});
