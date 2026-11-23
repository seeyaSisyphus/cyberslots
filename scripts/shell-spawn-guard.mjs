#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { isDirectExecution } from './module-main.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_DIR = 'src/main/engine';
const SHARED_MODULE_PATH = 'src/main/platform/cliExecutable';
const PROCESS_CALLS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const FALLBACK_LIMITS = new Map(
  Object.entries({
    'src/main/engine/claude/resolveClaude.ts': 2,
    'src/main/engine/codex/resolveCodex.ts': 1,
    'src/main/engine/kimi/resolveKimi.ts': 1,
    'src/main/engine/opencode/resolveOpencode.ts': 2,
    'src/main/engine/ompShared/resolveOmp.ts': 2,
    'src/main/engine/dsh/resolveDsh.ts': 3,
  }),
);

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/');
}

function parseSource(relPath, content) {
  return ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function unwrapExpr(expr) {
  let current = expr;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function isScopeNode(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isFunctionLike(node)
  );
}

function bindingPatternHasName(nameNode, targetName) {
  if (ts.isIdentifier(nameNode)) return nameNode.text === targetName;
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    return nameNode.elements.some((el) => ts.isBindingElement(el) && bindingPatternHasName(el.name, targetName));
  }
  return false;
}

function findVariableDeclarationInList(declList, name, beforePos) {
  for (const decl of declList.declarations) {
    if (decl.getStart() >= beforePos) continue;
    if (ts.isIdentifier(decl.name) && decl.name.text === name) {
      const isConst = (declList.flags & ts.NodeFlags.Const) !== 0;
      return { decl, isConst, shadowed: false };
    }
    if (!ts.isIdentifier(decl.name) && bindingPatternHasName(decl.name, name)) {
      return { decl, isConst: false, shadowed: true };
    }
  }
  return null;
}

function findVariableDeclarationInStatements(statements, name, beforePos) {
  let found = null;
  for (const stmt of statements) {
    if (stmt.getStart() >= beforePos) break;
    if (ts.isVariableStatement(stmt)) {
      const hit = findVariableDeclarationInList(stmt.declarationList, name, beforePos);
      if (hit) found = hit;
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === name) {
      found = { decl: stmt, isConst: false, shadowed: true };
    }
  }
  return found;
}

function findLastAssignmentInScope(scopeNode, name, afterPos, beforePos) {
  let lastRhs = null;
  const visit = (node) => {
    if (node.getStart() >= beforePos) return;
    if (node !== scopeNode && isScopeNode(node)) return;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.getStart() > afterPos
    ) {
      const left = unwrapExpr(node.left);
      if (ts.isIdentifier(left) && left.text === name) {
        lastRhs = node.right;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(scopeNode, visit);
  return lastRhs;
}

function findLocalBinding(name, fromNode) {
  const beforePos = fromNode.getStart();
  let cur = fromNode.parent;
  while (cur) {
    if (isScopeNode(cur)) {
      let hit = null;
      if (ts.isSourceFile(cur) || ts.isBlock(cur) || ts.isModuleBlock(cur)) {
        hit = findVariableDeclarationInStatements(cur.statements, name, beforePos);
      } else if (ts.isCaseBlock(cur)) {
        for (const clause of cur.clauses) {
          if (clause.getStart() >= beforePos) break;
          const clauseHit = findVariableDeclarationInStatements(clause.statements, name, beforePos);
          if (clauseHit) hit = clauseHit;
        }
      } else if (
        (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur)) &&
        cur.initializer &&
        ts.isVariableDeclarationList(cur.initializer)
      ) {
        hit = findVariableDeclarationInList(cur.initializer, name, beforePos);
      } else if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingPatternHasName(cur.variableDeclaration.name, name)) {
        hit = { decl: cur.variableDeclaration, isConst: false, shadowed: true };
      } else if (ts.isFunctionLike(cur)) {
        for (const param of cur.parameters) {
          if (bindingPatternHasName(param.name, name)) {
            hit = { decl: param, isConst: false, shadowed: true };
            break;
          }
        }
      }
      if (hit) {
        if (hit.shadowed) return null;
        if (hit.isConst) {
          return hit.decl.initializer ? { decl: hit.decl, isConst: true, expr: hit.decl.initializer } : null;
        }
        const reassigned = findLastAssignmentInScope(cur, name, hit.decl.getStart(), beforePos);
        const expr = reassigned ?? hit.decl.initializer;
        return expr ? { decl: hit.decl, isConst: false, expr } : null;
      }
    }
    cur = cur.parent;
  }
  return null;
}

function evalConstantString(expr, visited = new Set()) {
  const value = evalConstantValue(expr, visited);
  if (value.known && typeof value.value === 'string') return value.value;
  return undefined;
}

function evalConstantValue(expr, visited = new Set()) {
  const current = unwrapExpr(expr);
  if (!current) return { known: false };

  if (current.kind === ts.SyntaxKind.TrueKeyword) return { known: true, value: true };
  if (current.kind === ts.SyntaxKind.FalseKeyword) return { known: true, value: false };
  if (current.kind === ts.SyntaxKind.NullKeyword) return { known: true, value: null };
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
    return { known: true, value: current.text };
  }
  if (ts.isNumericLiteral(current)) {
    return { known: true, value: Number(current.text) };
  }
  if (ts.isObjectLiteralExpression(current)) {
    return { known: true, value: {}, isAggregate: true };
  }
  if (ts.isArrayLiteralExpression(current)) {
    return { known: true, value: [], isAggregate: true };
  }
  if (ts.isVoidExpression(current)) {
    return { known: true, value: undefined };
  }
  if (ts.isIdentifier(current)) {
    if (current.text === 'undefined') return { known: true, value: undefined };
    const binding = findLocalBinding(current.text, current);
    if (!binding || !binding.isConst || visited.has(binding.decl)) return { known: false };
    visited.add(binding.decl);
    const resolved = evalConstantValue(binding.expr, visited);
    visited.delete(binding.decl);
    return resolved;
  }
  if (ts.isPrefixUnaryExpression(current)) {
    const inner = evalConstantValue(current.operand, visited);
    if (!inner.known) return { known: false };
    if (current.operator === ts.SyntaxKind.ExclamationToken) return { known: true, value: !inner.value };
    if (current.operator === ts.SyntaxKind.PlusToken && !inner.isAggregate) {
      return { known: true, value: Number(inner.value) };
    }
    if (current.operator === ts.SyntaxKind.MinusToken && !inner.isAggregate) {
      return { known: true, value: -Number(inner.value) };
    }
    return { known: false };
  }
  if (ts.isBinaryExpression(current)) {
    const op = current.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = evalConstantValue(current.left, visited);
      if (!left.known) return { known: false };
      return !left.value ? left : evalConstantValue(current.right, visited);
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = evalConstantValue(current.left, visited);
      if (!left.known) return { known: false };
      return left.value ? left : evalConstantValue(current.right, visited);
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      const left = evalConstantValue(current.left, visited);
      if (!left.known) return { known: false };
      return left.value !== null && left.value !== undefined ? left : evalConstantValue(current.right, visited);
    }
    const left = evalConstantValue(current.left, visited);
    const right = evalConstantValue(current.right, visited);
    if (!left.known || !right.known || left.isAggregate || right.isAggregate) return { known: false };
    if (op === ts.SyntaxKind.PlusToken) {
      if (typeof left.value === 'string' || typeof right.value === 'string') {
        return { known: true, value: String(left.value) + String(right.value) };
      }
      if (typeof left.value === 'number' && typeof right.value === 'number') {
        return { known: true, value: left.value + right.value };
      }
    }
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return { known: true, value: left.value === right.value };
    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return { known: true, value: left.value !== right.value };
    if (op === ts.SyntaxKind.EqualsEqualsToken) return { known: true, value: left.value == right.value };
    if (op === ts.SyntaxKind.ExclamationEqualsToken) return { known: true, value: left.value != right.value };
    return { known: false };
  }
  if (
    ts.isCallExpression(current) &&
    ts.isIdentifier(unwrapExpr(current.expression)) &&
    unwrapExpr(current.expression).text === 'Boolean' &&
    current.arguments.length === 1
  ) {
    const inner = evalConstantValue(current.arguments[0], visited);
    return inner.known ? { known: true, value: Boolean(inner.value) } : { known: false };
  }
  if (ts.isConditionalExpression(current)) {
    const cond = evalConstantValue(current.condition, visited);
    if (!cond.known) return { known: false };
    return evalConstantValue(cond.value ? current.whenTrue : current.whenFalse, visited);
  }
  return { known: false };
}

function isConstantCondition(expr) {
  return evalConstantValue(expr).known;
}

function isShellTruthyValue(expr, visited = new Set()) {
  const constant = evalConstantValue(expr, visited);
  if (constant.known) return Boolean(constant.value);

  const current = unwrapExpr(expr);
  if (!current) return false;
  if (
    ts.isBinaryExpression(current) &&
    (current.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return isShellTruthyValue(current.right, visited);
  }
  if (ts.isConditionalExpression(current)) {
    return isShellTruthyValue(current.whenTrue, visited) && isShellTruthyValue(current.whenFalse, visited);
  }
  return false;
}

function getPropertyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return evalConstantString(nameNode.expression);
  }
  return undefined;
}

function isAnyShellProperty(prop) {
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text === 'shell';
  if (ts.isPropertyAssignment(prop)) return getPropertyName(prop.name) === 'shell';
  return false;
}

function isTruthyShellProperty(prop) {
  if (ts.isPropertyAssignment(prop)) {
    return getPropertyName(prop.name) === 'shell' && isShellTruthyValue(prop.initializer);
  }
  if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'shell') {
    const binding = findLocalBinding('shell', prop);
    if (binding?.isConst) {
      const constant = evalConstantValue(binding.expr);
      if (constant.known && !constant.value) return false;
    }
    return true;
  }
  return false;
}

function findTruthyShellProperty(objectLiteral) {
  return objectLiteral.properties.find(isTruthyShellProperty);
}

const SPAWN_OPTION_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'env',
  'stdio',
  'windowsHide',
  'detached',
  'encoding',
  'timeout',
  'killSignal',
]);

function looksLikeShellExecutable(value) {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/[\\/]|\.(?:exe|cmd|bat|sh)$/i.test(trimmed)) return true;
  return /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|ash|cmd|pwsh|powershell)$/i.test(trimmed);
}

function isS2TruthyShellObject(objectLiteral) {
  const prop = findTruthyShellProperty(objectLiteral);
  if (!prop) return false;
  if (ts.isShorthandPropertyAssignment(prop)) return true;
  const constant = evalConstantValue(prop.initializer);
  if (!constant.known || typeof constant.value !== 'string') return true;
  if (looksLikeShellExecutable(constant.value)) return true;
  if (objectLiteral.properties.length === 1) return true;
  return objectLiteral.properties.some(
    (entry) =>
      (ts.isPropertyAssignment(entry) || ts.isShorthandPropertyAssignment(entry)) &&
      SPAWN_OPTION_KEYS.has(getPropertyName(entry.name) ?? ''),
  );
}

function collectChildProcessAliases(sourceFile) {
  const aliases = new Set();
  const namespaceAliases = new Set();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    if (mod !== 'node:child_process' && mod !== 'child_process') continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) namespaceAliases.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceAliases.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = (el.propertyName ?? el.name).text;
          if (PROCESS_CALLS.has(importedName)) aliases.add(el.name.text);
        }
      }
    }
  }
  return { aliases, namespaceAliases };
}

function getProcessMethodName(callExpr, childProcessAliases) {
  const callee = unwrapExpr(callExpr.expression);
  if (!callee) return undefined;
  if (ts.isIdentifier(callee)) {
    if (PROCESS_CALLS.has(callee.text) || childProcessAliases.aliases.has(callee.text)) {
      return callee.text;
    }
    return undefined;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return PROCESS_CALLS.has(callee.name.text) ? callee.name.text : undefined;
  }
  if (ts.isElementAccessExpression(callee)) {
    const member = evalConstantString(callee.argumentExpression);
    return member && PROCESS_CALLS.has(member) ? member : undefined;
  }
  return undefined;
}

function resolveOptionsObject(argExpr, visited = new Set()) {
  const current = unwrapExpr(argExpr);
  if (!current) return null;
  if (ts.isObjectLiteralExpression(current)) return current;
  if (ts.isIdentifier(current)) {
    const binding = findLocalBinding(current.text, current);
    if (!binding || visited.has(binding.decl)) return null;
    visited.add(binding.decl);
    const resolved = resolveOptionsObject(binding.expr, visited);
    visited.delete(binding.decl);
    return resolved;
  }
  return null;
}

function unwrapUpwards(node) {
  let current = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

function isConditionalSpread(objectLiteral, childProcessAliases) {
  const branchNode = unwrapUpwards(objectLiteral);
  const condNode = branchNode.parent;
  if (!condNode) return false;

  if (ts.isConditionalExpression(condNode)) {
    if (condNode.whenTrue !== branchNode) return false;
    if (isConstantCondition(condNode.condition)) return false;
    const whenFalse = unwrapExpr(condNode.whenFalse);
    if (!whenFalse || !ts.isObjectLiteralExpression(whenFalse)) return false;
    if (whenFalse.properties.some((prop) => isAnyShellProperty(prop) || ts.isSpreadAssignment(prop))) {
      return false;
    }
  } else if (
    ts.isBinaryExpression(condNode) &&
    condNode.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    if (condNode.right !== branchNode) return false;
    if (isConstantCondition(condNode.left)) return false;
  } else {
    return false;
  }

  const spreadTarget = unwrapUpwards(condNode);
  const spreadNode = spreadTarget.parent;
  if (!spreadNode || !ts.isSpreadAssignment(spreadNode)) return false;

  const optionsObj = spreadNode.parent;
  if (!optionsObj || !ts.isObjectLiteralExpression(optionsObj)) return false;

  const argNode = unwrapUpwards(optionsObj);
  const callNode = argNode.parent;
  if (!callNode || !ts.isCallExpression(callNode)) return false;
  if (!callNode.arguments.includes(argNode)) return false;

  return getProcessMethodName(callNode, childProcessAliases) !== undefined;
}

function hasStaticSharedImport(filePath, sourceFile) {
  const fileDir = posix.dirname(filePath);
  return sourceFile.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
    const spec = statement.moduleSpecifier.text;
    if (!spec.startsWith('.')) return false;
    const resolved = posix.normalize(posix.join(fileDir, spec));
    if (resolved !== SHARED_MODULE_PATH) return false;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly === true) return false;
    if (clause.name) return true;
    if (!clause.namedBindings) return false;
    if (ts.isNamespaceImport(clause.namedBindings)) return true;
    if (ts.isNamedImports(clause.namedBindings)) {
      return clause.namedBindings.elements.some((el) => el.isTypeOnly !== true);
    }
    return false;
  });
}

function isShellMemberAssignment(binaryExpr) {
  const op = binaryExpr.operatorToken.kind;
  if (
    op !== ts.SyntaxKind.EqualsToken &&
    op !== ts.SyntaxKind.BarBarEqualsToken &&
    op !== ts.SyntaxKind.QuestionQuestionEqualsToken
  ) {
    return false;
  }
  const left = unwrapExpr(binaryExpr.left);
  if (!left) return false;
  if (ts.isPropertyAccessExpression(left)) {
    return left.name.text === 'shell';
  }
  if (ts.isElementAccessExpression(left)) {
    return evalConstantString(left.argumentExpression) === 'shell';
  }
  return false;
}

export function inspectShellSpawnSource(relPath, content) {
  const filePath = normalizePath(relPath);
  const sourceFile = parseSource(filePath, content);
  const childProcessAliases = collectChildProcessAliases(sourceFile);
  const violations = [];
  let fallbackCount = 0;

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const method = getProcessMethodName(node, childProcessAliases);
      if (method) {
        for (const argument of node.arguments) {
          const obj = resolveOptionsObject(argument);
          if (!obj) continue;
          const hardcoded = findTruthyShellProperty(obj);
          if (hardcoded) {
            const at = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            violations.push(`${filePath}:${at.line + 1}: S1 禁止在 ${method} options 中硬编码 truthy shell`);
          }
        }
      }
    }
    if (ts.isBinaryExpression(node) && isShellMemberAssignment(node) && isShellTruthyValue(node.right)) {
      const at = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      violations.push(`${filePath}:${at.line + 1}: S1 禁止直接赋值 *.shell = truthy`);
    }
    if (ts.isObjectLiteralExpression(node) && isS2TruthyShellObject(node) && !isConditionalSpread(node, childProcessAliases)) {
      fallbackCount += 1;
      if (!FALLBACK_LIMITS.has(filePath)) {
        const at = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        violations.push(`${filePath}:${at.line + 1}: S2 非条件 truthy shell 只能位于六个登记的解析器兜底点`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const limit = FALLBACK_LIMITS.get(filePath);
  if (limit !== undefined) {
    if (fallbackCount > limit) {
      violations.push(`${filePath}: S2 shell: true 兜底 ${fallbackCount} 处，超过上限 ${limit}（棘轮只减不增）`);
    }
    if (!hasStaticSharedImport(filePath, sourceFile)) {
      violations.push(`${filePath}: S2 名单内解析器必须静态运行时 import ${SHARED_MODULE_PATH}`);
    }
  }
  return { violations, fallbackCount };
}

export function checkShellSpawnSource(relPath, content) {
  return inspectShellSpawnSource(relPath, content).violations;
}

function walkEngineFiles(rootDir, relDir, out = { scanned: [], skipped: 0 }) {
  const absolute = join(rootDir, relDir);
  if (!existsSync(absolute)) return out;
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const rel = normalizePath(join(relDir, entry.name));
    if (entry.isDirectory()) {
      walkEngineFiles(rootDir, rel, out);
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    if (/\.(?:test|spec)\.ts$/.test(entry.name) || entry.name.endsWith('.d.ts')) {
      out.skipped += 1;
    } else {
      out.scanned.push(rel);
    }
  }
  return out;
}

export function runShellSpawnGuard(rootDir = ROOT) {
  const files = walkEngineFiles(rootDir, ENGINE_DIR);
  const violations = [];
  const fallbackCounts = {};
  if (files.scanned.length === 0) violations.push(`${ENGINE_DIR}: S1/S2 扫描面为空`);
  const scannedSet = new Set(files.scanned);
  for (const registered of FALLBACK_LIMITS.keys()) {
    if (!scannedSet.has(registered)) {
      violations.push(`${registered}: S2 已登记兜底文件未出现在 ${ENGINE_DIR} 扫描面中（可能已改名/移走）`);
    }
  }
  for (const rel of files.scanned) {
    const result = inspectShellSpawnSource(rel, readFileSync(join(rootDir, rel), 'utf8'));
    violations.push(...result.violations);
    if (FALLBACK_LIMITS.has(rel)) fallbackCounts[rel] = result.fallbackCount;
  }
  return { violations, scanned: files.scanned.length, skipped: files.skipped, fallbackCounts };
}

function stripJsComments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < text.length) {
        out += '  ';
        i += 1;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function findTopLevelConstObject(sf, varName) {
  const hits = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
        const init = unwrapExpr(decl.initializer);
        if (init && ts.isObjectLiteralExpression(init)) hits.push(init);
      }
    }
  }
  return hits.length === 1 ? hits[0] : null;
}

function findObjectProperties(objLiteral, propName) {
  const hits = [];
  let hasSpread = false;
  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      hasSpread = true;
      continue;
    }
    if ((ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) && getPropertyName(prop.name) === propName) {
      hits.push(prop);
    }
  }
  return { hits, hasSpread };
}

function stringArrayLiteralValues(expr) {
  const node = unwrapExpr(expr);
  if (!node || !ts.isArrayLiteralExpression(node)) return null;
  const values = [];
  for (const el of node.elements) {
    const val = evalConstantString(el);
    if (val === undefined) return null;
    values.push(val);
  }
  return values;
}

function checkGateDeclaration(gatesObj, sf, gateName, expectedArgs, failures) {
  const { hits } = findObjectProperties(gatesObj, gateName);
  if (hits.length !== 1) {
    failures.push(`接线不变量：run-gates GATES 缺少或重复声明 ${gateName}（实际 ${hits.length} 次）`);
    return;
  }
  const prop = hits[0];
  if (!ts.isPropertyAssignment(prop)) {
    failures.push(`接线不变量：run-gates GATES[${gateName}] 必须是对象字面量`);
    return;
  }
  const gateObj = unwrapExpr(prop.initializer);
  if (!gateObj || !ts.isObjectLiteralExpression(gateObj)) {
    failures.push(`接线不变量：run-gates GATES[${gateName}] 不是对象字面量`);
    return;
  }
  const argsProps = findObjectProperties(gateObj, 'args');
  if (argsProps.hasSpread || argsProps.hits.length !== 1 || !ts.isPropertyAssignment(argsProps.hits[0])) {
    failures.push(`接线不变量：run-gates GATES[${gateName}] 缺少明确 args 数组`);
  } else {
    const actualArgs = stringArrayLiteralValues(argsProps.hits[0].initializer);
    if (JSON.stringify(actualArgs) !== JSON.stringify(expectedArgs)) {
      failures.push(
        `接线不变量：run-gates GATES[${gateName}] args 必须精确为 ${JSON.stringify(expectedArgs)}，实际 ${JSON.stringify(actualArgs)}`,
      );
    }
  }
  const cmdProps = findObjectProperties(gateObj, 'cmd');
  if (cmdProps.hits.length !== 1 || !ts.isPropertyAssignment(cmdProps.hits[0])) {
    failures.push(`接线不变量：run-gates GATES[${gateName}] 缺少 cmd`);
  } else {
    const cmdText = unwrapExpr(cmdProps.hits[0].initializer)?.getText(sf);
    if (cmdText !== 'process.execPath') {
      failures.push(`接线不变量：run-gates GATES[${gateName}] cmd 必须是 process.execPath，实际 ${cmdText}`);
    }
  }
  const allowFailureProps = findObjectProperties(gateObj, 'allowFailure');
  for (const allowProp of allowFailureProps.hits) {
    if (ts.isShorthandPropertyAssignment(allowProp)) {
      failures.push(`接线不变量：run-gates GATES[${gateName}] 禁止声明 allowFailure`);
      continue;
    }
    const val = evalConstantValue(allowProp.initializer);
    if (!val.known || val.value !== false) {
      failures.push(`接线不变量：run-gates GATES[${gateName}] 禁止声明 allowFailure: true`);
    }
  }
}

export function wiringFailures(rootDir) {
  const failures = [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  } catch (err) {
    failures.push(`接线不变量：package.json 读取或解析失败（${err instanceof Error ? err.message : String(err)}）`);
  }
  if (pkg) {
    const typecheck = pkg.scripts?.['typecheck:web'];
    if (typeof typecheck !== 'string') {
      failures.push('接线不变量：package.json 缺少 scripts["typecheck:web"]');
    } else {
      const segments = typecheck
        .split('&&')
        .map((s) => s.trim())
        .filter(Boolean);
      const guardCount = segments.filter((s) => s === 'node scripts/shell-spawn-guard.mjs').length;
      const selftestCount = segments.filter((s) => s === 'node scripts/shell-spawn-guard.mjs --selftest').length;
      if (guardCount !== 1 || selftestCount !== 1) {
        failures.push('接线不变量：package.json typecheck:web 未精确接入 shell-spawn-guard 与 --selftest');
      }
      const unexpected = segments.filter(
        (s) =>
          s.includes('scripts/shell-spawn-guard.mjs') &&
          s !== 'node scripts/shell-spawn-guard.mjs' &&
          s !== 'node scripts/shell-spawn-guard.mjs --selftest',
      );
      if (unexpected.length > 0) {
        failures.push(`接线不变量：package.json typecheck:web 包含异常 shell-spawn-guard 调用：${unexpected.join('；')}`);
      }
    }
  }

  let gatesRaw;
  try {
    gatesRaw = readFileSync(join(rootDir, 'scripts/run-gates.mjs'), 'utf8');
  } catch (err) {
    failures.push(`接线不变量：scripts/run-gates.mjs 读取失败（${err instanceof Error ? err.message : String(err)}）`);
    return failures;
  }
  const strippedGates = stripJsComments(gatesRaw);
  const gatesSf = ts.createSourceFile('scripts/run-gates.mjs', strippedGates, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const gatesObj = findTopLevelConstObject(gatesSf, 'GATES');
  const aggregatesObj = findTopLevelConstObject(gatesSf, 'AGGREGATES');
  if (!gatesObj) failures.push('接线不变量：run-gates.mjs 未找到顶层 GATES 对象声明');
  if (!aggregatesObj) failures.push('接线不变量：run-gates.mjs 未找到顶层 AGGREGATES 对象声明');

  if (gatesObj) {
    checkGateDeclaration(gatesObj, gatesSf, 'shell-spawn', ['scripts/shell-spawn-guard.mjs'], failures);
    checkGateDeclaration(
      gatesObj,
      gatesSf,
      'shell-spawn:selftest',
      ['scripts/shell-spawn-guard.mjs', '--selftest'],
      failures,
    );
  }

  if (aggregatesObj) {
    const ciStaticProps = findObjectProperties(aggregatesObj, 'ci-static');
    if (ciStaticProps.hits.length !== 1 || !ts.isPropertyAssignment(ciStaticProps.hits[0])) {
      failures.push("接线不变量：run-gates AGGREGATES 缺少 'ci-static'");
    } else {
      const list = stringArrayLiteralValues(ciStaticProps.hits[0].initializer);
      if (!list) {
        failures.push("接线不变量：run-gates AGGREGATES['ci-static'] 不是纯字符串数组");
      } else {
        for (const name of ['shell-spawn', 'shell-spawn:selftest']) {
          if (!list.includes(name)) failures.push(`接线不变量：ci-static 未接入 ${name}`);
        }
      }
    }
  }
  return failures;
}

function runTempDirNegativeTests(failures) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'shell-spawn-guard-selftest-'));
  try {
    // 1. 临时目录缺 FALLBACK_LIMITS 文件时 runShellSpawnGuard 必须失败
    const missingDir = join(tempRoot, 'missing-fallback');
    mkdirSync(join(missingDir, 'src/main/engine/codex'), { recursive: true });
    writeFileSync(
      join(missingDir, 'src/main/engine/codex/resolveCodex.ts'),
      "import { resolveCliEntry } from '../../platform/cliExecutable';\nexport const fallback = { shell: true };\nvoid resolveCliEntry;\n",
    );
    const guardMissing = runShellSpawnGuard(missingDir);
    if (!guardMissing.violations.some((v) => v.includes('未出现在'))) {
      failures.push('runShellSpawnGuard 漏文件反例未拦截：缺失 FALLBACK_LIMITS 文件时未报错');
    }

    // 2. 接线校验临时目录正例与 5 类负例
    const writeWiringFixture = (name, pkgScripts, gatesSource) => {
      const dir = join(tempRoot, name);
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: pkgScripts }));
      writeFileSync(join(dir, 'scripts/run-gates.mjs'), gatesSource);
      return dir;
    };

    const validGates = [
      'const GATES = {',
      "  'shell-spawn': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs'] },",
      "  'shell-spawn:selftest': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--selftest'] },",
      '};',
      "const AGGREGATES = { 'ci-static': ['shell-spawn', 'shell-spawn:selftest'] };",
    ].join('\n');
    const validPkg = {
      'typecheck:web': 'tsc --noEmit && node scripts/shell-spawn-guard.mjs && node scripts/shell-spawn-guard.mjs --selftest',
    };

    const cleanWiring = wiringFailures(writeWiringFixture('wiring-ok', validPkg, validGates));
    if (cleanWiring.length > 0) {
      failures.push(`接线临时目录正例被误报：${cleanWiring.join('；')}`);
    }

    const commentedAggregate = [
      'const GATES = {',
      "  'shell-spawn': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs'] },",
      "  'shell-spawn:selftest': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--selftest'] },",
      '};',
      "const AGGREGATES = { 'ci-static': [\n// 'shell-spawn',\n'shell-spawn:selftest'] };",
    ].join('\n');
    if (wiringFailures(writeWiringFixture('wiring-commented-agg', validPkg, commentedAggregate)).length === 0) {
      failures.push('接线负例未拦截：ci-static 注释掉 shell-spawn 仍放行');
    }

    const commentedGate = [
      'const GATES = {',
      "  /* 'shell-spawn': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs'] }, */",
      "  'shell-spawn:selftest': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--selftest'] },",
      '};',
      "const AGGREGATES = { 'ci-static': ['shell-spawn', 'shell-spawn:selftest'] };",
    ].join('\n');
    if (wiringFailures(writeWiringFixture('wiring-commented-gate', validPkg, commentedGate)).length === 0) {
      failures.push('接线负例未拦截：GATES 注释掉 shell-spawn 仍放行');
    }

    const wrongArgsGate = [
      'const GATES = {',
      "  'shell-spawn': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--warn'] },",
      "  'shell-spawn:selftest': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--selftest'] },",
      '};',
      "const AGGREGATES = { 'ci-static': ['shell-spawn', 'shell-spawn:selftest'] };",
    ].join('\n');
    if (wiringFailures(writeWiringFixture('wiring-wrong-args', validPkg, wrongArgsGate)).length === 0) {
      failures.push('接线负例未拦截：shell-spawn args 混入 --warn 仍放行');
    }

    const allowFailureGate = [
      'const GATES = {',
      "  'shell-spawn': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs'], allowFailure: true },",
      "  'shell-spawn:selftest': { cmd: process.execPath, args: ['scripts/shell-spawn-guard.mjs', '--selftest'] },",
      '};',
      "const AGGREGATES = { 'ci-static': ['shell-spawn', 'shell-spawn:selftest'] };",
    ].join('\n');
    if (wiringFailures(writeWiringFixture('wiring-allow-failure', validPkg, allowFailureGate)).length === 0) {
      failures.push('接线负例未拦截：shell-spawn 声明 allowFailure: true 仍放行');
    }

    const bypassedPkg = {
      'typecheck:web': 'tsc --noEmit && node scripts/shell-spawn-guard.mjs || true && node scripts/shell-spawn-guard.mjs --selftest',
    };
    if (wiringFailures(writeWiringFixture('wiring-bypassed-pkg', bypassedPkg, validGates)).length === 0) {
      failures.push('接线负例未拦截：package.json typecheck:web 带 || true 仍放行');
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function runShellSpawnSelftest(rootDir = ROOT) {
  const failures = [];
  const expectViolation = (name, relPath, content, marker) => {
    const violations = checkShellSpawnSource(relPath, content);
    if (!violations.some((item) => item.includes(marker))) {
      failures.push(`${name} 未按预期拦截（${marker}）：${violations.join('；') || '零违例'}`);
    }
  };
  const expectClean = (name, relPath, content) => {
    const violations = checkShellSpawnSource(relPath, content);
    if (violations.length > 0) failures.push(`${name} 被误报：${violations.join('；')}`);
  };

  // S1 反例矩阵（直接 / 计算属性 / 简写 / 非空字符串 / 常量取反 / 括号与类型断言 / 局部绑定 / 成员赋值 / exec）
  expectViolation(
    'S1 反例',
    'src/main/engine/fakeSpawn.ts',
    "import { spawn } from 'node:child_process';\nspawn('x', [], { shell: true });",
    'S1',
  );
  expectViolation(
    'S1 字符串计算属性绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { ['shell']: true });",
    'S1',
  );
  expectViolation(
    'S1 模板字面量计算属性绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { [`shell`]: true });",
    'S1',
  );
  expectViolation(
    'S1 Shorthand 属性绕过反例（true 绑定）',
    'src/main/engine/fakeSpawn.ts',
    "const shell = true;\nspawn('x', [], { shell });",
    'S1',
  );
  expectViolation(
    'S1 Shorthand 属性绕过反例（未定值）',
    'src/main/engine/fakeSpawn.ts',
    "declare const shell: boolean;\nspawn('x', [], { shell });",
    'S1',
  );
  expectViolation(
    'S1 非空字符串 shell 值绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: 'cmd.exe' });",
    'S1',
  );
  expectViolation(
    'S1 模板字符串 shell 值绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: `/bin/sh` });",
    'S1',
  );
  expectViolation(
    'S1 常量取反 !false 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: !false });",
    'S1',
  );
  expectViolation(
    'S1 双重取反 !!true 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: !!true });",
    'S1',
  );
  expectViolation(
    'S1 括号包裹参数绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], ({ shell: true }));",
    'S1',
  );
  expectViolation(
    'S1 as any 类型断言参数绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: true } as any);",
    'S1',
  );
  expectViolation(
    'S1 satisfies 参数绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { shell: true } satisfies { shell: boolean });",
    'S1',
  );
  expectViolation(
    'S1 非空断言参数绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], ({ shell: true })!);",
    'S1',
  );
  expectViolation(
    'S1 同作用域局部变量绑定绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "const opts = { shell: true };\nspawn('x', [], opts);",
    'S1',
  );
  expectViolation(
    'S1 成员直接赋值 *.shell = true 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "const opts: { shell?: boolean } = {};\nopts.shell = true;\nspawn('x', [], opts);",
    'S1',
  );
  expectViolation(
    'S1 成员方括号赋值 *["shell"] = truthy 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "const opts: Record<string, unknown> = {};\nopts['shell'] = '/bin/sh';",
    'S1',
  );
  expectViolation(
    'S1 exec 调用绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "import { exec } from 'node:child_process';\nexec('x', { shell: true });",
    'S1',
  );
  expectViolation(
    'S1 execSync 调用绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "import { execSync } from 'node:child_process';\nexecSync('x', { shell: true });",
    'S1',
  );

  // S2 反例矩阵（无条件 spread / 假条件绕过 / 常量数字 / || / ?? / 双分支 shell / 非 spawn 顶层条件 spread）
  expectViolation(
    'S2 无条件 spread 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "import { spawn } from 'node:child_process';\nspawn('x', [], { ...{ shell: true } });",
    'S2',
  );
  expectViolation(
    'S2 常量真条件 spread 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "import { spawn } from 'node:child_process';\nspawn('x', [], { ...(true ? { shell: true } : {}) });",
    'S2',
  );
  expectViolation(
    'S2 假分支放置 shell: true 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { ...(false ? {} : { shell: true }) });",
    'S2',
  );
  expectViolation(
    'S2 数字常量条件 1 ? ... 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { ...(1 ? { shell: true } : {}) });",
    'S2',
  );
  expectViolation(
    'S2 false || { shell: true } 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { ...(false || { shell: true }) });",
    'S2',
  );
  expectViolation(
    'S2 null ?? { shell: true } 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "spawn('x', [], { ...(null ?? { shell: true }) });",
    'S2',
  );
  expectViolation(
    'S2 双分支均含 shell 属性三元绕过反例',
    'src/main/engine/fakeSpawn.ts',
    "declare const cond: boolean;\nspawn('x', [], { ...(cond ? { shell: true } : { shell: true }) });",
    'S2',
  );
  expectViolation(
    'S2 非 PROCESS_CALLS 顶层条件 spread 绕过反例',
    'src/main/engine/fakeSpawn.ts',
    'declare const cond: boolean;\nexport const spec = { ...(cond ? { shell: true } : {}) };',
    'S2',
  );
  expectViolation('S2 新文件反例', 'src/main/engine/fakeResolver.ts', 'export const spec = { shell: true };', 'S2');
  expectViolation('S2 新文件计算属性反例', 'src/main/engine/fakeResolver.ts', "export const spec = { ['shell']: 'cmd.exe' };", 'S2');
  expectViolation('S2 新文件 spawn 选项字符串反例', 'src/main/engine/fakeResolver.ts', "export const spec = { command: 'x', shell: 'custom' };", 'S2');
  expectViolation(
    'S2 超上限反例',
    'src/main/engine/codex/resolveCodex.ts',
    "import { resolveCliEntry } from '../../platform/cliExecutable';\nexport const a = { shell: true };\nexport const b = { shell: true };\nvoid resolveCliEntry;",
    '超过上限 1',
  );
  expectViolation(
    'S2 缺共享 import 反例',
    'src/main/engine/codex/resolveCodex.ts',
    'export const fallback = { shell: true };',
    '必须静态运行时 import',
  );
  expectViolation(
    'S2 仅 import type 绕过反例',
    'src/main/engine/codex/resolveCodex.ts',
    "import type { CliResolveOptions } from '../../platform/cliExecutable';\nexport const fallback = { shell: true };\nexport type T = CliResolveOptions;",
    '必须静态运行时 import',
  );
  expectViolation(
    'S2 命名空间内 import { type ... } 绕过反例',
    'src/main/engine/codex/resolveCodex.ts',
    "import { type CliResolveOptions } from '../../platform/cliExecutable';\nexport const fallback = { shell: true };\nexport type T = CliResolveOptions;",
    '必须静态运行时 import',
  );
  expectViolation(
    'S2 副作用裸 import 绕过反例',
    'src/main/engine/codex/resolveCodex.ts',
    "import '../../platform/cliExecutable';\nexport const fallback = { shell: true };",
    '必须静态运行时 import',
  );

  // 正例
  expectClean(
    '条件透传正例（spawn 内三元 / && / 布尔透传 / RegExp.exec）',
    'src/main/engine/fakeTransport.ts',
    [
      'declare const spec: { shell?: boolean };',
      'declare const args: string[];',
      "spawn('x', args, { ...(spec.shell ? { shell: true } : {}) });",
      "spawn('x', args, { ...(spec.shell && { shell: true }) });",
      "spawn('x', args, { shell: spec.shell ?? false });",
      "spawn('x', args, { shell: spec.shell === true });",
      "spawn('x', args, { shell: false });",
      "spawn('x', args, { shell: '' });",
      'const shell = false;',
      "spawn('x', args, { shell });",
      "const match = /shell: true/.exec('shell: true');",
      'void match;',
      "const TOOL_ACTION = { read: 'read', bash: 'shell', shell: 'shell' };",
      'void TOOL_ACTION;',
    ].join('\n'),
  );
  expectClean(
    '登记兜底正例',
    'src/main/engine/codex/resolveCodex.ts',
    "import { resolveCliEntry } from '../../platform/cliExecutable';\nexport const fallback = { shell: true };\nvoid resolveCliEntry;",
  );
  expectClean(
    '登记兜底正例（import * as 运行时绑定）',
    'src/main/engine/codex/resolveCodex.ts',
    "import * as cli from '../../platform/cliExecutable';\nexport const fallback = { shell: true };\nvoid cli;",
  );

  runTempDirNegativeTests(failures);
  failures.push(...wiringFailures(rootDir));
  return failures;
}

function main() {
  if (process.argv.includes('--selftest')) {
    const failures = runShellSpawnSelftest(ROOT);
    if (failures.length > 0) {
      console.error(`[shell-spawn:selftest] FAIL (${failures.length} 项)：`);
      for (const failure of failures) console.error(`  - ${failure}`);
      process.exit(1);
    }
    console.log('[shell-spawn:selftest] OK (S1/S2 反例均拦截，条件透传与登记兜底放行，双处接线及负例自检完整)');
    return;
  }
  const result = runShellSpawnGuard(ROOT);
  if (result.violations.length > 0) {
    console.error(`[shell-spawn] FAIL (${result.violations.length} 项)：`);
    for (const violation of result.violations) console.error(`  - ${violation}`);
    process.exit(1);
  }
  const counts = [...FALLBACK_LIMITS.keys()]
    .map((file) => `${file.split('/').pop()}:${result.fallbackCounts[file] ?? 0}/${FALLBACK_LIMITS.get(file)}`)
    .join(', ');
  console.log(`[shell-spawn] OK (扫描 ${result.scanned} 个生产 TS，跳过 ${result.skipped} 个测试/声明；${counts})`);
}

if (isDirectExecution(import.meta.url)) main();
