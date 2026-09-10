#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * 守卫：渲染层禁止「条件 hook」——两种形态都会让前后两次渲染的 hook
 * 数量不一致，触发 React #310（Rendered more/fewer hooks than during
 * the previous render）→ 根树卸载 → 整窗黑屏。
 *
 *   规则1（return 之后调 hook）：
 *     if (!open) return null;
 *     const x = useFoo();          // ← 违规
 *   规则2（hook 嵌在条件块里）：
 *     if (cond) { useFoo(); }      // ← 违规
 *
 *   事故背景：2026-08-27 SettingEffectToast 黑屏（useDockWebInset 位于
 *   两个 early return 之后，切模型/思考深度弹出气泡即 #310）。
 *
 * 实现：TypeScript AST 精确扫描（免疫注释/字符串误报），扫桌面渲染层
 * src/renderer/src 与手机端 mobile/src（主进程无 React；mobile 此前漏扫，
 * 2026-09-10 修完 RacePage / RaceStatusPill 两处历史违规后一并纳入守卫）。
 * 零新增依赖（复用 devDep 的 typescript）。
 * 已知不覆盖：三元/短路表达式里的 hook（`cond ? useA() : useB()`）——
 * 本仓库无此写法，出现时再补。
 */

const PKG_ROOT = join(import.meta.dirname, '..');
const ROOTS = [join(PKG_ROOT, 'src', 'renderer', 'src'), join(PKG_ROOT, 'mobile', 'src')];
const FILE_RE = /\.(tsx|ts|jsx|js)$/;

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'out') continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, acc);
    else if (FILE_RE.test(name)) acc.push(full);
  }
  return acc;
}

function isHookIdent(expr) {
  return ts.isIdentifier(expr) && /^use[A-Z]/.test(expr.text);
}

/** CallExpression 直接调用的 hook 名（useXxx(...)），属性访问（store.getState）不算。 */
function hookCallName(expr) {
  if (ts.isCallExpression(expr) && isHookIdent(expr.expression)) return expr.expression.text;
  return null;
}

/** 语句（变量声明 / 表达式语句）顶层的 hook 调用名。 */
function stmtHookName(stmt) {
  if (ts.isVariableStatement(stmt)) {
    for (const d of stmt.declarationList.declarations) {
      if (d.initializer) {
        const n = hookCallName(d.initializer);
        if (n) return n;
      }
    }
  } else if (ts.isExpressionStatement(stmt)) {
    return hookCallName(stmt.expression);
  }
  return null;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

/** 语句内是否含「属于当前函数」的 return（不深入嵌套函数——回调的 return 不算）。 */
function stmtContainsReturn(stmt) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isReturnStatement(node)) { found = true; return; }
    if (node !== stmt && isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(stmt);
  return found;
}

/** 语句子树（不含嵌套函数）里是否有 hook 语句藏在条件/循环/try 块中。 */
function findNestedHooks(stmt, sf, relPath, fnName, violations) {
  const visit = (node) => {
    if (isFunctionLike(node)) return;
    const hook = stmtHookName(node);
    if (hook) {
      violations.push(
        `${relPath}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ` +
          `「${fnName}」的 hook ${hook}() 位于条件块内 — 条件 hook，会触发 React #310 黑屏`,
      );
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(stmt, visit);
}

function fnDisplayName(fn) {
  return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : '(anonymous)';
}

function checkFunction(fn, sf, relPath, violations) {
  const body = fn.body;
  if (!body || !ts.isBlock(body)) return;
  const name = fnDisplayName(fn);

  let seenReturn = false;
  for (const stmt of body.statements) {
    const hook = stmtHookName(stmt);
    if (hook && seenReturn) {
      violations.push(
        `${relPath}:${sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1}: ` +
          `「${name}」的 hook ${hook}() 位于 return 之后 — 条件 hook，会触发 React #310 黑屏`,
      );
    } else if (!hook) {
      findNestedHooks(stmt, sf, relPath, name, violations);
    }
    if (!seenReturn && stmtContainsReturn(stmt)) seenReturn = true;
  }
}

function scanFile(file, violations) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    /\.tsx?$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.JS,
  );
  const relPath = relative(PKG_ROOT, file).replace(/\\/g, '/');

  const visit = (node) => {
    if (isFunctionLike(node)) checkFunction(node, sf, relPath, violations);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const files = ROOTS.flatMap((root) => walk(root, []));
const violations = [];
for (const f of files) {
  try {
    scanFile(f, violations);
  } catch (err) {
    console.error(`hooks-guard: 解析失败 ${f}: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}

if (violations.length) {
  console.error(`hooks-guard: 发现 ${violations.length} 处条件 hook（React #310 黑屏风险）：`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
if (!process.exitCode) {
  console.log(`hooks-guard: OK（${files.length} 个文件）`);
}
