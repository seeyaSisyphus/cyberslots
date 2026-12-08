#!/usr/bin/env node
/**
 * arch-hub-guard — 架构枢纽薄入口与显式端口纯度守卫（契约 344 / 契约 619）。
 *
 * 守护 4 个传输/端口枢纽与核心 Store、性能策略真源，防止入口与核心状态重新膨胀：
 *   H1 (`src/shared/types.ts`)         纯 Barrel：只允许带 from 的 re-export 语句，禁止本地声明与普通 import。
 *   H2 (`src/main/ipc.ts`)             薄聚合器：禁止导入/调用 ipcMain，体量严控在 <=20 分支 / <=120 语句 / <=12KB。
 *   H3 (`src/main/remote/rpcHandler.ts`) 纯字典派发：`RpcHandler.handle()` 禁止 switch 与 >10 条语句，文件 <=60 分支 / <=240 语句 / <=24KB。
 *   H4 (`src/main/app/sessionPort.ts`) 显式端口纯度（契约 619）：全文件仅允许纯类型语句，零 `SessionManager` 导入或类型引用，必须导出 `SessionQueryPort` 与 `SessionCommandPort`。
 *
 * 命令：
 *   node scripts/arch-hub-guard.mjs               默认门禁（exit 0 通过 / 1 失败）
 *   node scripts/arch-hub-guard.mjs --root <dir>  指定仓库根目录
 *   node scripts/arch-hub-guard.mjs --json        输出 JSON
 *   node scripts/arch-hub-guard.mjs --selftest    真仓库正例 + 临时夹具正/反例自检
 *   node scripts/arch-hub-guard.mjs --help        帮助
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { analyzeSource } from './arch-budget-guard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HUB_PATHS = Object.freeze({
  H1: 'src/shared/types.ts',
  H2: 'src/main/ipc.ts',
  H3: 'src/main/remote/rpcHandler.ts',
  H4: 'src/main/app/sessionPort.ts',
});

const H2_LIMITS = Object.freeze({ branches: 20, statements: 120, bytes: 12000 });
const H3_LIMITS = Object.freeze({ branches: 60, statements: 240, bytes: 24000, handleStatements: 10 });
const H5_DEFAULT_LIMITS = Object.freeze({ sessionUiStateMaxFields: 23, chatStoreMaxBytes: 78370 });
const H5_BASELINE = 'scripts/arch-hub-baseline.json';
const H6_SOURCES = Object.freeze({
  desktop: 'src/renderer/src/store/desktopEventProjector.ts',
  outbox: 'src/renderer/src/store/outboxBridge.ts',
  relay: 'src/main/remote/relayLeg.ts',
});
const FORBIDDEN_IPC_METHODS = new Set(['handle', 'on', 'handleOnce', 'once']);

const USAGE = `用法：node scripts/arch-hub-guard.mjs [选项]

默认：校验 H1–H6（传输/端口枢纽、核心 Store 上限与性能策略真源）。
  --root <dir>   指定工作区根目录（默认仓库根）
  --json         stdout 输出机器可读 JSON
  --selftest     运行真仓验证与正/反例夹具自检
  --help         打印本帮助并 exit 0`;

class UsageError extends Error {}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function readHub(root, ruleId, relPath) {
  const abs = join(root, relPath);
  if (!existsSync(abs)) {
    return { error: `[${ruleId}] ${relPath}: 文件不存在（fail-closed）` };
  }
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (err) {
    return { error: `[${ruleId}] ${relPath}: 读取失败（${err.message}）` };
  }
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagCount = (sf.parseDiagnostics ?? []).length;
  if (diagCount > 0) {
    return { error: `[${ruleId}] ${relPath}: 存在 ${diagCount} 处 TS 语法诊断（fail-closed）` };
  }
  const metrics = analyzeSource(text, relPath);
  return { text, sf, metrics };
}

function isTypeOnlyImport(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExport(node) {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function hasExportModifier(node) {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isIpcMainExpr(expr) {
  if (ts.isIdentifier(expr)) return expr.text === 'ipcMain';
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'ipcMain';
  return false;
}

function moduleLastSegment(specifier) {
  const normalized = String(specifier ?? '').replace(/\\/gu, '/').replace(/\.(?:[cm]?ts|[cm]?js)$/u, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] ?? '';
}

function entityNameContains(node, target) {
  if (!node) return false;
  if (ts.isIdentifier(node)) return node.text === target;
  if (ts.isQualifiedName(node)) {
    return node.right.text === target || entityNameContains(node.left, target);
  }
  return false;
}

function checkBudget(problems, ruleId, relPath, metrics, limits) {
  for (const key of ['branches', 'statements', 'bytes']) {
    if (metrics[key] > limits[key]) {
      problems.push(`[${ruleId}] ${relPath}: ${key}=${metrics[key]} 超出紧上限 ${limits[key]}`);
    }
  }
}

export function checkH1TypesBarrel(root) {
  const relPath = HUB_PATHS.H1;
  const loaded = readHub(root, 'H1', relPath);
  if (loaded.error) return { ok: false, problems: [loaded.error], metrics: null };
  const problems = [];
  const { sf, metrics } = loaded;
  for (const stmt of sf.statements) {
    if (!(ts.isExportDeclaration(stmt) && Boolean(stmt.moduleSpecifier))) {
      problems.push(
        `[H1] ${relPath}:${lineOf(sf, stmt)}: 仅允许带 from 的 export 语句，禁止 ${ts.SyntaxKind[stmt.kind]}`,
      );
    }
  }
  return { ok: problems.length === 0, problems, metrics };
}

export function checkH2IpcAggregator(root) {
  const relPath = HUB_PATHS.H2;
  const loaded = readHub(root, 'H2', relPath);
  if (loaded.error) return { ok: false, problems: [loaded.error], metrics: null };
  const problems = [];
  const { sf, metrics } = loaded;

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause;
      if (clause.name?.text === 'ipcMain') {
        problems.push(`[H2] ${relPath}:${lineOf(sf, node)}: 禁止导入 ipcMain`);
      }
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.name.text === 'ipcMain' || el.propertyName?.text === 'ipcMain') {
            problems.push(`[H2] ${relPath}:${lineOf(sf, el)}: 禁止导入 ipcMain`);
          }
        }
      }
    } else if (ts.isBindingElement(node)) {
      const boundName = ts.isIdentifier(node.name) ? node.name.text : '';
      const propName = node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : '';
      if (boundName === 'ipcMain' || propName === 'ipcMain') {
        problems.push(`[H2] ${relPath}:${lineOf(sf, node)}: 禁止解构绑定 ipcMain`);
      }
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr) && FORBIDDEN_IPC_METHODS.has(expr.name.text) && isIpcMainExpr(expr.expression)) {
        problems.push(`[H2] ${relPath}:${lineOf(sf, node)}: 禁止直接调用 ipcMain.${expr.name.text}(...)`);
      } else if (
        ts.isElementAccessExpression(expr) &&
        ts.isStringLiteral(expr.argumentExpression) &&
        FORBIDDEN_IPC_METHODS.has(expr.argumentExpression.text) &&
        isIpcMainExpr(expr.expression)
      ) {
        problems.push(`[H2] ${relPath}:${lineOf(sf, node)}: 禁止直接调用 ipcMain['${expr.argumentExpression.text}'](...)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  checkBudget(problems, 'H2', relPath, metrics, H2_LIMITS);
  return { ok: problems.length === 0, problems, metrics };
}

export function checkH3RpcHandler(root) {
  const relPath = HUB_PATHS.H3;
  const loaded = readHub(root, 'H3', relPath);
  if (loaded.error) return { ok: false, problems: [loaded.error], metrics: null };
  const problems = [];
  const { sf, metrics } = loaded;

  let handleMethod = null;
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === 'RpcHandler') {
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.name.text === 'handle' && member.body) {
          handleMethod = member;
          break;
        }
      }
    }
  }

  if (!handleMethod) {
    problems.push(`[H3] ${relPath}: 找不到 RpcHandler.handle() 方法（fail-closed）`);
  } else {
    const stmtCount = handleMethod.body.statements.length;
    if (stmtCount > H3_LIMITS.handleStatements) {
      problems.push(
        `[H3] ${relPath}:${lineOf(sf, handleMethod)}: RpcHandler.handle() 顶层语句数 ${stmtCount} > ${H3_LIMITS.handleStatements}`,
      );
    }
    const visitHandle = (node) => {
      if (ts.isSwitchStatement(node)) {
        problems.push(`[H3] ${relPath}:${lineOf(sf, node)}: RpcHandler.handle() 禁止退回 switch 派发`);
      }
      ts.forEachChild(node, visitHandle);
    };
    visitHandle(handleMethod.body);
  }

  checkBudget(problems, 'H3', relPath, metrics, H3_LIMITS);
  return { ok: problems.length === 0, problems, metrics };
}

export function checkH4SessionPort(root) {
  const relPath = HUB_PATHS.H4;
  const loaded = readHub(root, 'H4', relPath);
  if (loaded.error) return { ok: false, problems: [loaded.error], metrics: null };
  const problems = [];
  const { sf, metrics } = loaded;

  const exportedInterfaces = new Set();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!isTypeOnlyImport(stmt)) {
        problems.push(`[H4] ${relPath}:${lineOf(sf, stmt)}: 端口文件禁止非纯类型 import`);
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (!isTypeOnlyExport(stmt)) {
        problems.push(`[H4] ${relPath}:${lineOf(sf, stmt)}: 端口文件禁止非纯类型 export`);
      }
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exportedInterfaces.add(el.name.text);
        }
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      if (hasExportModifier(stmt)) exportedInterfaces.add(stmt.name.text);
    } else if (!ts.isTypeAliasDeclaration(stmt)) {
      problems.push(
        `[H4] ${relPath}:${lineOf(sf, stmt)}: 端口文件仅允许纯类型声明，禁止 ${ts.SyntaxKind[stmt.kind]}`,
      );
    }
  }

  if (!exportedInterfaces.has('SessionQueryPort')) {
    problems.push(`[H4] ${relPath}: 必须导出 interface SessionQueryPort`);
  }
  if (!exportedInterfaces.has('SessionCommandPort')) {
    problems.push(`[H4] ${relPath}: 必须导出 interface SessionCommandPort`);
  }

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier) && moduleLastSegment(node.moduleSpecifier.text) === 'SessionManager') {
        problems.push(`[H4] ${relPath}:${lineOf(sf, node)}: 禁止从 SessionManager 导入 (${node.moduleSpecifier.text})`);
      }
      const clause = node.importClause;
      if (clause?.name?.text === 'SessionManager') {
        problems.push(`[H4] ${relPath}:${lineOf(sf, clause)}: 禁止导入 SessionManager`);
      }
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.name.text === 'SessionManager' || el.propertyName?.text === 'SessionManager') {
            problems.push(`[H4] ${relPath}:${lineOf(sf, el)}: 禁止导入 SessionManager`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && moduleLastSegment(node.moduleSpecifier.text) === 'SessionManager') {
        problems.push(`[H4] ${relPath}:${lineOf(sf, node)}: 禁止重导出 SessionManager (${node.moduleSpecifier.text})`);
      }
    } else if (ts.isTypeReferenceNode(node)) {
      if (entityNameContains(node.typeName, 'SessionManager')) {
        problems.push(`[H4] ${relPath}:${lineOf(sf, node)}: 禁止类型引用 SessionManager`);
      }
    } else if (ts.isImportTypeNode(node)) {
      const modText =
        ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)
          ? node.argument.literal.text
          : '';
      if (moduleLastSegment(modText) === 'SessionManager' || entityNameContains(node.qualifier, 'SessionManager')) {
        problems.push(`[H4] ${relPath}:${lineOf(sf, node)}: 禁止 import() 类型引用 SessionManager`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { ok: problems.length === 0, problems, metrics };
}

export function checkH5CoreStoreBudget(root) {
  const typesPath = 'src/renderer/src/store/chatStoreTypes.ts';
  const storePath = 'src/renderer/src/store/chatStore.ts';
  const types = readHub(root, 'H5', typesPath);
  const store = readHub(root, 'H5', storePath);
  const problems = [];
  if (types.error) problems.push(types.error);
  if (store.error) problems.push(store.error);
  if (problems.length) return { ok: false, problems, metrics: null };
  const baselinePath = join(root, H5_BASELINE);
  const limits = existsSync(baselinePath)
    ? { ...H5_DEFAULT_LIMITS, ...JSON.parse(readFileSync(baselinePath, 'utf8')) }
    : H5_DEFAULT_LIMITS;
  let fields = 0;
  let declarations = 0;
  for (const statement of types.sf.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'SessionUiState') continue;
    declarations += 1;
    fields += statement.members.filter(ts.isPropertySignature).length;
    if (statement.heritageClauses?.length) problems.push('[H5] SessionUiState 禁止 extends/声明继承，防止绕过顶层字段预算');
  }
  if (declarations === 0) problems.push('[H5] 找不到 interface SessionUiState（fail-closed）');
  if (fields > limits.sessionUiStateMaxFields) problems.push(`[H5] SessionUiState 顶层字段 ${fields} > ${limits.sessionUiStateMaxFields}，新功能应独立建细粒度 Store`);
  if (store.metrics.bytes > limits.chatStoreMaxBytes) problems.push(`[H5] chatStore.ts bytes=${store.metrics.bytes} > ${limits.chatStoreMaxBytes}`);
  return { ok: problems.length === 0, problems, metrics: { sessionUiStateFields: fields, chatStoreBytes: store.metrics.bytes, limits } };
}

export function checkH6PerfPolicySources(root) {
  const problems = [];
  for (const [kind, rel] of Object.entries(H6_SOURCES)) {
    const loaded = readHub(root, 'H6', rel);
    if (loaded.error) {
      problems.push(loaded.error);
      continue;
    }
    const required = kind === 'relay' ? '@shared/remoteEventContracts' : '@shared/engineEventPerfPolicy';
    let importsSource = false;
    const unwrap = (node) => {
      let current = node;
      while (current && (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current))) current = current.expression;
      return current;
    };
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === required && !node.importClause?.isTypeOnly) importsSource = true;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /(?:event|method|batchable|queue)/iu.test(node.name.text)) {
        const init = unwrap(node.initializer);
        if (init && ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'Set') {
          problems.push(`[H6] ${rel}:${lineOf(loaded.sf, node)}: 禁止恢复本地事件/方法 Set ${node.name.text}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(loaded.sf);
    if (!importsSource) problems.push(`[H6] ${rel}: 必须消费 ${required} 穷举策略表`);
  }
  return { ok: problems.length === 0, problems, metrics: null };
}

function acceptH5Expansion(root, reason) {
  const current = checkH5CoreStoreBudget(root);
  if (!current.metrics) throw new Error(`无法读取 H5 当前指标：${current.problems.join('；')}`);
  const rel = join(root, H5_BASELINE);
  const before = existsSync(rel) ? JSON.parse(readFileSync(rel, 'utf8')) : {};
  const next = {
    version: 1,
    sessionUiStateMaxFields: Math.max(before.sessionUiStateMaxFields ?? 0, current.metrics.sessionUiStateFields),
    chatStoreMaxBytes: Math.max(before.chatStoreMaxBytes ?? 0, current.metrics.chatStoreBytes),
    history: [...(before.history ?? []), { at: new Date().toISOString(), reason, sessionUiStateFields: current.metrics.sessionUiStateFields, chatStoreBytes: current.metrics.chatStoreBytes }],
  };
  writeFileSync(rel, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

export function checkArchHubs(root = ROOT) {
  const hubs = {
    H1: checkH1TypesBarrel(root),
    H2: checkH2IpcAggregator(root),
    H3: checkH3RpcHandler(root),
    H4: checkH4SessionPort(root),
    H5: checkH5CoreStoreBudget(root),
    H6: checkH6PerfPolicySources(root),
  };
  const problems = Object.values(hubs).flatMap((r) => r.problems);
  return { ok: problems.length === 0, hubs, problems };
}

function seedValidHubRepo(dir) {
  for (const rel of Object.values(HUB_PATHS)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
  }
  writeFileSync(join(dir, HUB_PATHS.H1), "export type { Foo } from './domain/foo';\nexport * from './domain/bar';\n");
  writeFileSync(
    join(dir, HUB_PATHS.H2),
    "import { registerSessionIpc } from './ipc/session.ipc';\nexport function registerIpc(ctx: unknown) { registerSessionIpc(ctx); }\n",
  );
  writeFileSync(
    join(dir, HUB_PATHS.H3),
    "export class RpcHandler {\n  private routes: Record<string, (p: unknown) => unknown> = {};\n  async handle(method: string, params: unknown) {\n    const r = this.routes[method];\n    if (!r) throw new Error('not_found');\n    return r(params);\n  }\n}\n",
  );
  writeFileSync(
    join(dir, HUB_PATHS.H4),
    "import type { EngineId } from '@shared/types';\nexport interface SessionQueryPort { list(): EngineId[]; }\nexport interface SessionCommandPort { rename(id: string): void; }\nexport type SessionPort = SessionCommandPort & SessionQueryPort;\n",
  );
  mkdirSync(dirname(join(dir, 'src/renderer/src/store/chatStoreTypes.ts')), { recursive: true });
  mkdirSync(dirname(join(dir, H6_SOURCES.relay)), { recursive: true });
  writeFileSync(join(dir, 'src/renderer/src/store/chatStoreTypes.ts'), `export interface SessionUiState {\n${Array.from({ length: 23 }, (_, i) => `  f${i}: number;`).join('\n')}\n}\n`);
  writeFileSync(join(dir, 'src/renderer/src/store/chatStore.ts'), 'export const store = 1;\n');
  writeFileSync(join(dir, H6_SOURCES.desktop), "import { isBatchableUiEventType } from '@shared/engineEventPerfPolicy';\nexport const f = isBatchableUiEventType;\n");
  writeFileSync(join(dir, H6_SOURCES.outbox), "import { isMainOwnedQueueEventType } from '@shared/engineEventPerfPolicy';\nexport const f = isMainOwnedQueueEventType;\n");
  writeFileSync(join(dir, H6_SOURCES.relay), "import { getRemoteEventContract } from '@shared/remoteEventContracts';\nexport const f = getRemoteEventContract;\n");
}

function runSelftest() {
  const failures = [];
  const realRes = checkArchHubs(ROOT);
  if (!realRes.ok) {
    failures.push(`真实仓库当前 H1–H6 未全部通过：${realRes.problems.join('；')}`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'cs-arch-hub-selftest-'));
  try {
    const validDir = join(tmp, 'valid');
    seedValidHubRepo(validDir);
    const validRes = checkArchHubs(validDir);
    if (!validRes.ok) {
      failures.push(`合法最小夹具未通过：${validRes.problems.join('；')}`);
    }

    const cases = [
      {
        label: 'H1-local-interface',
        rel: HUB_PATHS.H1,
        content: "export * from './domain/foo';\nexport interface Foo { a: number; }\n",
        needle: '[H1]',
      },
      {
        label: 'H1-plain-import',
        rel: HUB_PATHS.H1,
        content: "import { x } from './x';\nexport * from './domain/foo';\n",
        needle: '[H1]',
      },
      {
        label: 'H2-ipcMain-call',
        rel: HUB_PATHS.H2,
        content: "import { ipcMain } from 'electron';\nexport function registerIpc() { ipcMain.handle('a', () => 1); }\n",
        needle: 'ipcMain',
      },
      {
        label: 'H2-branch-overflow',
        rel: HUB_PATHS.H2,
        content: `export function registerIpc(x: number) {\n${Array.from({ length: 21 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n')}\n  return 0;\n}\n`,
        needle: 'branches=',
      },
      {
        label: 'H3-handle-switch',
        rel: HUB_PATHS.H3,
        content:
          "export class RpcHandler {\n  async handle(method: string) {\n    switch (method) { default: return null; }\n  }\n}\n",
        needle: 'switch',
      },
      {
        label: 'H3-handle-statements-overflow',
        rel: HUB_PATHS.H3,
        content: `export class RpcHandler {\n  async handle(method: string) {\n${Array.from({ length: 11 }, (_, i) => `    const v${i} = ${i};`).join('\n')}\n    return method;\n  }\n}\n`,
        needle: '顶层语句数',
      },
      {
        label: 'H3-missing-handle',
        rel: HUB_PATHS.H3,
        content: 'export class RpcHandler { ping() { return 1; } }\n',
        needle: '找不到 RpcHandler.handle',
      },
      {
        label: 'H4-sessionManager-pick',
        rel: HUB_PATHS.H4,
        content:
          "import type { SessionManager } from '../engine/SessionManager';\nexport type Bad = Pick<SessionManager, 'list'>;\nexport interface SessionQueryPort {}\nexport interface SessionCommandPort {}\n",
        needle: 'SessionManager',
      },
      {
        label: 'H4-runtime-const-leak',
        rel: HUB_PATHS.H4,
        content:
          "export const leak = 1;\nexport interface SessionQueryPort {}\nexport interface SessionCommandPort {}\n",
        needle: '纯类型声明',
      },
      {
        label: 'H4-missing-port-interface',
        rel: HUB_PATHS.H4,
        content: 'export interface SessionQueryPort {}\n',
        needle: 'SessionCommandPort',
      },
      {
        label: 'H5-session-ui-fields-overflow',
        rel: 'src/renderer/src/store/chatStoreTypes.ts',
        content: `export interface SessionUiState {\n${Array.from({ length: 24 }, (_, i) => `  f${i}: number;`).join('\n')}\n}\n`,
        needle: '[H5]',
      },
      {
        label: 'H5-chat-store-bytes-overflow',
        rel: 'src/renderer/src/store/chatStore.ts',
        content: `export const store = '${'x'.repeat(79_000)}';\n`,
        needle: '[H5]',
      },
      {
        label: 'H5-interface-merge-and-extends',
        rel: 'src/renderer/src/store/chatStoreTypes.ts',
        content: `export interface SessionUiState extends ExtraState {\n${Array.from({ length: 23 }, (_, i) => `  f${i}: number;`).join('\n')}\n}\nexport interface SessionUiState { extra: string; }\n`,
        needle: '[H5]',
      },
      {
        label: 'H6-local-event-set',
        rel: H6_SOURCES.desktop,
        content: "import { isBatchableUiEventType } from '@shared/engineEventPerfPolicy';\nconst BATCHABLE_UI_EVENTS = new Set(['text.delta']);\nexport const f = isBatchableUiEventType;\n",
        needle: '[H6]',
      },
      {
        label: 'H6-outbox-asserted-local-set',
        rel: H6_SOURCES.outbox,
        content: "import { isMainOwnedQueueEventType } from '@shared/engineEventPerfPolicy';\nconst queueEvents = new Set(['remote.enqueue']) as ReadonlySet<string>;\nexport const f = [isMainOwnedQueueEventType, queueEvents];\n",
        needle: '[H6]',
      },
      {
        label: 'H6-comment-is-not-policy-import',
        rel: H6_SOURCES.outbox,
        content: "// @shared/engineEventPerfPolicy\nexport const queueEvents = new Set(['remote.enqueue']);\n",
        needle: '[H6]',
      },
      {
        label: 'H6-relay-local-method-set',
        rel: H6_SOURCES.relay,
        content: "const EPHEMERAL_SHEDDABLE_METHODS = new Set(['device.metrics']);\nexport const f = EPHEMERAL_SHEDDABLE_METHODS;\n",
        needle: '[H6]',
      },
    ];

    for (const c of cases) {
      const dir = join(tmp, c.label);
      seedValidHubRepo(dir);
      writeFileSync(join(dir, c.rel), c.content, 'utf8');
      const res = checkArchHubs(dir);
      if (res.ok) {
        failures.push(`反例「${c.label}」未被检出（期望报红）`);
      } else if (!res.problems.some((p) => p.includes(c.needle))) {
        failures.push(`反例「${c.label}」未命中关键字 ${c.needle}：${res.problems.join('；')}`);
      }
    }

    if (failures.length) {
      console.error(`[arch-hub] selftest 失败（${failures.length} 项）：`);
      for (const f of failures) console.error(`  ✗ ${f}`);
      return 1;
    }
    console.log(
      `[arch-hub] selftest 通过：真仓 6 项检查通过 + 合法夹具通过 + ${cases.length} 个反例（H1–H6）全部按预期拦截。`,
    );
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  let root = ROOT;
  let json = false;
  let selftest = false;
  let help = false;
  let acceptH5 = false;
  let reason;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--json') json = true;
    else if (a === '--selftest') selftest = true;
    else if (a === '--accept-h5-expansion') acceptH5 = true;
    else if (a === '--reason') reason = argv[++i];
    else if (a === '--root') {
      const val = argv[++i];
      if (!val) throw new UsageError('--root 缺少目录参数');
      root = resolve(val);
    } else if (a.startsWith('--root=')) {
      const val = a.slice('--root='.length);
      if (!val) throw new UsageError('--root 缺少目录参数');
      root = resolve(val);
    } else if (a === '--') {
      continue;
    } else {
      throw new UsageError(`未知参数：${a}`);
    }
  }
  return { root, json, selftest, help, acceptH5, reason };
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(resolve(entry))).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[arch-hub] ${err.message}\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (opts.selftest) {
    process.exit(runSelftest());
  }
  if (opts.acceptH5) {
    if (!opts.reason?.trim()) {
      console.error('[arch-hub] --accept-h5-expansion 必须同时提供非空 --reason');
      process.exit(2);
    }
    const next = acceptH5Expansion(opts.root, opts.reason);
    console.log(`[arch-hub] H5 上限已显式调整并留痕：fields=${next.sessionUiStateMaxFields}, bytes=${next.chatStoreMaxBytes}`);
    process.exit(0);
  }
  const result = checkArchHubs(opts.root);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log('[arch-hub] OK（H1 types.ts / H2 ipc.ts / H3 rpcHandler.ts / H4 sessionPort.ts / H5 核心 Store / H6 策略真源，全部通过）');
  } else {
    console.error(`[arch-hub] 失败（${result.problems.length} 项）：`);
    for (const p of result.problems) console.error(`  ✗ ${p}`);
  }
  process.exit(result.ok ? 0 : 1);
}
