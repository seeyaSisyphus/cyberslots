#!/usr/bin/env node
/**
 * XAgent 架构边界门禁（纯静态 AST）：
 * 1. `src/main/engine/SessionManager.ts` 零 XAgent 符号/导入（只允许 `derivedKind` 字符串值 `'xagent'`）；
 * 2. `src/main/xagent/**`（非测试）严格隔离宿主子系统：`sessionPortImpl.ts` 与 `agentsMcpProvider.ts`
 *    作为唯二适配接缝外，核心编排只许依赖 `node:*` / `@shared/*` / `./*` 及声明的窄基础件；
 * 3. `src/main/xagent/**`（非测试）禁止直接 `console.*`，且禁止在 `xlog.ts`/`agentsMcpProvider.ts` 外直调 `log.*`；
 * 4. 非测试源码里 `new XAgentService` 只能出现在 `src/main/index.ts`（组合根唯一）。
 *
 * 运行：`node scripts/xagent-boundary-guard.mjs [--selftest]`
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), '..');

const SESSION_MANAGER_FILE = 'src/main/engine/SessionManager.ts';
const XAGENT_DIR = 'src/main/xagent';
const COMPOSITION_ROOT_FILE = 'src/main/index.ts';

const BRIDGE_FILES = new Set([
  'src/main/xagent/sessionPortImpl.ts',
  'src/main/xagent/agentsMcpProvider.ts',
]);

const BRIDGE_ALLOWED_PREFIXES = [
  'node:',
  '@shared/',
  './',
  '../config/',
  '../engine/',
  '../usage/',
  '../infra/',
  '../log/logger',
  '@agentclientprotocol/sdk',
];

const CORE_ALLOWED_PREFIXES = ['node:', '@shared/', './'];

const CORE_NARROW_EXCEPTIONS = new Map([
  ['src/main/xagent/XAgentTaskStore.ts', new Set(['../config/schemaVersion', '../util/atomicFile'])],
  ['src/main/xagent/ChildRunner.ts', new Set(['../infra/turnSettle'])],
  ['src/main/xagent/xlog.ts', new Set(['../log/logger'])],
]);

const LOG_SINK_FILES = new Set([
  'src/main/xagent/xlog.ts',
  'src/main/xagent/agentsMcpProvider.ts',
]);

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function parseSource(filePath, content) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
}

function collectModuleSpecifiers(sf) {
  const out = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      out.push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        out.push(node.arguments[0].text);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        out.push(node.arguments[0].text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 1. SessionManager 隔离：零 XAgent 导入与 XAgent* 符号。 */
export function checkSessionManagerIsolation(relPath, content) {
  const sf = parseSource(relPath, content);
  const violations = [];
  for (const spec of collectModuleSpecifiers(sf)) {
    if (/xagent/i.test(spec)) {
      violations.push(`${relPath}: SessionManager 禁止导入 xagent 模块 (${spec})`);
    }
  }
  const visit = (node) => {
    if (ts.isIdentifier(node) && /^xagent/i.test(node.text)) {
      const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${relPath}:${lc.line + 1}: SessionManager 禁止引用 xagent 符号 (${node.text})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/** 2. src/main/xagent/** 模块导入边界检查。 */
export function checkXAgentModuleImports(relPath, content) {
  const norm = normalizePath(relPath);
  if (norm.endsWith('.test.ts') || norm.endsWith('.test.tsx')) return [];
  const sf = parseSource(norm, content);
  const specs = collectModuleSpecifiers(sf);
  const violations = [];
  const isBridge = BRIDGE_FILES.has(norm);
  const exactAllowed = CORE_NARROW_EXCEPTIONS.get(norm);

  for (const spec of specs) {
    if (isBridge) {
      const ok = BRIDGE_ALLOWED_PREFIXES.some((prefix) =>
        prefix.endsWith('/') || prefix.endsWith(':') ? spec.startsWith(prefix) : spec === prefix,
      );
      if (!ok) {
        violations.push(`${norm}: bridge 接缝越界导入 (${spec})`);
      }
    } else {
      const prefixOk = CORE_ALLOWED_PREFIXES.some((prefix) => spec.startsWith(prefix));
      const exceptionOk = exactAllowed?.has(spec) ?? false;
      if (!prefixOk && !exceptionOk) {
        violations.push(`${norm}: 核心层禁止跨模块导入 (${spec})`);
      }
    }
  }
  return violations;
}

/** 3. src/main/xagent/** 日志通道收敛：仅 xlog.ts 与 agentsMcpProvider.ts 允许直调 log.*，全禁 console.*。 */
export function checkXAgentLogging(relPath, content) {
  const norm = normalizePath(relPath);
  if (norm.endsWith('.test.ts') || norm.endsWith('.test.tsx')) return [];
  const sf = parseSource(norm, content);
  const violations = [];
  const allowLog = LOG_SINK_FILES.has(norm);

  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const target = node.expression.expression;
      const method = node.expression.name.text;
      if (ts.isIdentifier(target) && target.text === 'console') {
        const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${norm}:${lc.line + 1}: 禁止 console.${method}()（必须走 logger / xlog）`);
      } else if (!allowLog && ts.isIdentifier(target) && target.text === 'log') {
        const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${norm}:${lc.line + 1}: 禁止在 xlog.ts 之外直调 log.${method}()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/** 4. `new XAgentService` 组合根唯一性：非测试代码中仅 `src/main/index.ts` 可实例化。 */
export function checkCompositionRoot(filesMap) {
  const violations = [];
  for (const [rawPath, content] of Object.entries(filesMap)) {
    const norm = normalizePath(rawPath);
    if (norm === COMPOSITION_ROOT_FILE) continue;
    if (norm.endsWith('.test.ts') || norm.endsWith('.test.tsx')) continue;
    if (!content.includes('XAgentService')) continue;
    const sf = parseSource(norm, content);
    const visit = (node) => {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'XAgentService') {
        const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${norm}:${lc.line + 1}: new XAgentService 只能位于 ${COMPOSITION_ROOT_FILE}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

function walkTsFiles(rootDir, relDir, out = []) {
  const fullDir = join(rootDir, relDir);
  if (!existsSync(fullDir)) return out;
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    const rel = normalizePath(join(relDir, entry.name));
    if (entry.isDirectory()) {
      walkTsFiles(rootDir, rel, out);
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(rel);
    }
  }
  return out;
}

/** 扫描整个仓库并汇总全部违例。 */
export function runGuardChecks(rootDir = ROOT) {
  const violations = [];

  const smAbs = join(rootDir, SESSION_MANAGER_FILE);
  if (existsSync(smAbs)) {
    violations.push(...checkSessionManagerIsolation(SESSION_MANAGER_FILE, readFileSync(smAbs, 'utf8')));
  }

  const xagentFiles = walkTsFiles(rootDir, XAGENT_DIR);
  if (xagentFiles.length === 0) {
    violations.push(`${XAGENT_DIR}: 未发现任何模块（扫描面为空）`);
  }
  for (const rel of xagentFiles) {
    const content = readFileSync(join(rootDir, rel), 'utf8');
    violations.push(...checkXAgentModuleImports(rel, content));
    violations.push(...checkXAgentLogging(rel, content));
  }

  const srcFiles = walkTsFiles(rootDir, 'src');
  const filesMap = {};
  for (const rel of srcFiles) {
    filesMap[rel] = readFileSync(join(rootDir, rel), 'utf8');
  }
  violations.push(...checkCompositionRoot(filesMap));

  return {
    violations,
    scannedXAgentFiles: xagentFiles.filter((f) => !f.endsWith('.test.ts')).length,
    scannedSrcFiles: srcFiles.length,
  };
}

/** 反例自检：每条判据构造真实会红的合成样本，并核对正例通过。 */
export function runSelftest() {
  const failures = [];

  // 1. SessionManager 隔离
  const smClean = checkSessionManagerIsolation(
    SESSION_MANAGER_FILE,
    "export const ok = meta.derivedKind === 'xagent';",
  );
  if (smClean.length > 0) failures.push(`正例 derivedKind === 'xagent' 被误报：${smClean.join('; ')}`);

  const smImpBad = checkSessionManagerIsolation(
    SESSION_MANAGER_FILE,
    "import { XAgentService } from '../xagent/XAgentService';",
  );
  if (smImpBad.length === 0) failures.push('反例未拦截 SessionManager 导入 ../xagent/XAgentService');

  const smSymBad = checkSessionManagerIsolation(
    SESSION_MANAGER_FILE,
    'export function bad(xagentSvc: unknown) { return xagentSvc; }',
  );
  if (smSymBad.length === 0) failures.push('反例未拦截 SessionManager 引用 xagent 标识符');

  // 2. XAgent 导入边界
  const coreBad = checkXAgentModuleImports(
    'src/main/xagent/XAgentService.ts',
    "import { SessionManager } from '../engine/SessionManager';",
  );
  if (coreBad.length === 0) failures.push('反例未拦截核心模块导入 ../engine/SessionManager');

  const logImportBad = checkXAgentModuleImports(
    'src/main/xagent/ApprovalRelay.ts',
    "import { log } from '../log/logger';",
  );
  if (logImportBad.length === 0) failures.push('反例未拦截非 xlog 模块导入 ../log/logger');

  const bridgeBad = checkXAgentModuleImports(
    'src/main/xagent/sessionPortImpl.ts',
    "import { RaceManager } from '../race/RaceManager';",
  );
  if (bridgeBad.length === 0) failures.push('反例未拦截 bridge 接缝导入 ../race/RaceManager');

  const coreOk = checkXAgentModuleImports(
    'src/main/xagent/XAgentTaskStore.ts',
    "import { writeJsonAtomicSync } from '../util/atomicFile';\nimport type { XAgentTaskRecord } from '@shared/xagent';",
  );
  if (coreOk.length > 0) failures.push(`正例 XAgentTaskStore 窄白名单被误报：${coreOk.join('; ')}`);

  // 3. 日志通道收敛
  const logCallBad = checkXAgentLogging(
    'src/main/xagent/ChildRunner.ts',
    "export function run() { log.info('x', 'y'); }",
  );
  if (logCallBad.length === 0) failures.push('反例未拦截 ChildRunner 直调 log.info');

  const consoleBad = checkXAgentLogging(
    'src/main/xagent/xlog.ts',
    "export function emit() { console.log('x'); }",
  );
  if (consoleBad.length === 0) failures.push('反例未拦截 console.log');

  // 4. 组合根唯一
  const rootBad = checkCompositionRoot({
    'src/main/index.ts': 'export const a = new XAgentService({} as never);',
    'src/main/ipc.ts': 'export const b = new XAgentService({} as never);',
  });
  if (rootBad.length === 0) failures.push('反例未拦截 src/main/ipc.ts 里 new XAgentService');

  const rootTestOk = checkCompositionRoot({
    'src/main/xagent/XAgentService.test.ts': 'const s = new XAgentService({} as never);',
  });
  if (rootTestOk.length > 0) failures.push(`正例测试文件 new XAgentService 被误报：${rootTestOk.join('; ')}`);

  return failures;
}

function main() {
  const isSelfTest = process.argv.includes('--selftest');
  if (isSelfTest) {
    const failures = runSelftest();
    if (failures.length > 0) {
      console.error(`[xagent-boundary:selftest] FAIL (${failures.length} 项)：`);
      for (const f of failures) console.error(`  - ${f}`);
      process.exit(1);
    }
    console.log('[xagent-boundary:selftest] OK (全部反例均拦截，正例无误报)');
    return;
  }

  const res = runGuardChecks(ROOT);
  if (res.violations.length > 0) {
    console.error(`[xagent-boundary] FAIL (${res.violations.length} 项越界)：`);
    for (const v of res.violations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(
    `[xagent-boundary] OK (检查 ${res.scannedXAgentFiles} 个 xagent 模块 + SessionManager + ${res.scannedSrcFiles} 个组合根扫描文件)`,
  );
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) main();
