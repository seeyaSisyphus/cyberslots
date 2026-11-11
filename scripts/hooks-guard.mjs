#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * 守卫：渲染层禁止「条件 hook」——三种形态都会让前后两次渲染的 hook
 * 数量不一致，触发 React #310/#311 → 根树卸载（整窗黑屏）或被错误边界
 * 隔离成一张报错卡。
 *
 *   规则1（return 之后调 hook）：
 *     if (!open) return null;
 *     const x = useFoo();          // ← 违规
 *   规则2（hook 嵌在条件块里）：
 *     if (cond) { useFoo(); }      // ← 违规
 *   规则3（hook 位于**条件求值表达式**内）：
 *     const x = a || useFoo();     // ← 违规（a 为真时 useFoo 根本不被调用）
 *     const x = a && useFoo();     // ← 违规
 *     const x = a ?? useFoo();     // ← 违规（只有右操作数被短路跳过）
 *     const x = c ? useA() : useB();  // ← 违规（只执行一支）
 *     const x = useFoo?.();        // ← 违规（可选调用可整个跳过）
 *
 *   事故背景：
 *   · 2026-08-27 SettingEffectToast 黑屏（useDockWebInset 位于两个 early
 *     return 之后，切模型/思考深度弹出气泡即 #310）。
 *   · 2026-10-07 TowerRail「点汇报即报错」（`useChatStore(A) || useChatStore(B)`
 *     —— 点汇报使会话转 running，左操作数由假变真，右操作数的 hook 被短路跳过
 *     → #311「Rendered fewer hooks than expected」）。**该形态此前是已知盲区**
 *     （见旧版 docblock「本仓库无此写法，出现时再补」），本轮补上即规则3。
 *
 * 实现：TypeScript AST 精确扫描（免疫注释/字符串误报），扫桌面渲染层
 * src/renderer/src 与手机端 mobile/src（主进程无 React；mobile 此前漏扫，
 * 2026-09-10 修完 RacePage / RaceStatusPill 两处历史违规后一并纳入守卫）。
 * 零新增依赖（复用 devDep 的 typescript）。
 *
 * `--selftest`：合成正/反例自检（契约 205 ①）—— 逐条断言「该报的报、不该报的
 * 不报」，证明本守卫真会红，而不是永远返回「通过」。
 */

const PKG_ROOT = join(import.meta.dirname, '..');
const ROOTS = [
  join(PKG_ROOT, 'src', 'renderer', 'src'),
  join(PKG_ROOT, 'mobile', 'src'),
  // 跨端共享表现层（React 组件；条件 hook 同样会 #310 黑屏）
  join(PKG_ROOT, 'src', 'shared-ui'),
];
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
  // 语句**本身**就是函数声明时直接收手：里面那些 hook 属于那个函数（可能是测试里就地声明的
  // Harness 组件），由 scanSource 的遍历单独 checkFunction；继续下探会把它们错报成外层函数的
  // 「条件 hook」（2026-11-10 实测：`composerBarAdaptive` 用例在 it() 内声明 Harness 组件，
  // useRef / useComposerBarLayout 被判「位于条件块内」——那是误报，组件每次渲染都无条件执行）。
  // 条件块里的 hook 调用（`if (c) { useFoo(); }`）仍由下面的遍历照旧拦下。
  if (isFunctionLike(stmt)) return;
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

/**
 * 规则3：hook 调用位于**条件求值表达式**内。
 *
 * 与规则1/2 的区别：那两条管「语句级」的条件（early return / 条件块），本条管
 * **表达式级**的条件求值 —— `||` `&&` `??` 的**右**操作数、三元的两个分支、
 * 以及 `?.()` 可选调用。它们的共同点是「求不求值取决于运行期数据」，而 hook
 * 链表要求每次渲染**无条件同序**执行。
 *
 * 精确性（防误报）：
 * · `a || useFoo()` 报；`useFoo() || a` **不报**（左操作数恒求值）。
 * · `useFoo() ?? 0` **不报**（hook 在左侧，恒求值）。
 * · `useFoo()?.bar` **不报**（可选链在**结果**上，调用本身无条件发生）。
 * · 嵌套函数（回调/内部箭头）里的 hook 不由本函数负责 —— 它们各自作为函数被扫。
 */
function findConditionalExprHooks(body, sf, relPath, fnName, violations) {
  const report = (call, why) => {
    violations.push(
      `${relPath}:${sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1}: ` +
        `「${fnName}」的 hook ${call.expression.text}() ${why} — 条件 hook，会触发 React #310/#311 黑屏`,
    );
  };
  /** 把整棵子树按「可能不被求值」处理：其中任何 hook 调用都算条件 hook。 */
  const collect = (root, why) => {
    const visit = (n) => {
      if (isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && isHookIdent(n.expression)) report(n, why);
      ts.forEachChild(n, visit);
    };
    visit(root);
  };
  const visit = (n) => {
    if (isFunctionLike(n)) return;
    if (ts.isConditionalExpression(n)) {
      collect(n.whenTrue, '位于三元分支（选中另一分支时不被调用）');
      collect(n.whenFalse, '位于三元分支（选中另一分支时不被调用）');
      visit(n.condition);
      return;
    }
    if (ts.isBinaryExpression(n)) {
      const k = n.operatorToken.kind;
      if (
        k === ts.SyntaxKind.BarBarToken ||
        k === ts.SyntaxKind.AmpersandAmpersandToken ||
        k === ts.SyntaxKind.QuestionQuestionToken
      ) {
        collect(n.right, '位于短路表达式的右操作数（左侧决定求值时被跳过）');
        visit(n.left);
        return;
      }
    }
    if (ts.isCallExpression(n) && n.questionDotToken && isHookIdent(n.expression)) {
      report(n, '是可选的（`?.()` 可能整个被跳过）');
      ts.forEachChild(n, visit);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
}

function fnDisplayName(fn) {
  return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : '(anonymous)';
}

function checkFunction(fn, sf, relPath, violations) {
  const body = fn.body;
  if (!body) return;
  const name = fnDisplayName(fn);

  if (ts.isBlock(body)) {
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
  // 表达式体箭头函数没有 Block（`() => cond && useFoo()`），规则1/2 无从谈起，
  // 但规则3 必须照扫 —— 否则该形态整个漏网。
  findConditionalExprHooks(body, sf, relPath, name, violations);
}

/** 扫一段源码文本，返回违规描述（供真实扫描与 --selftest 共用）。 */
function scanSource(text, fileName, scriptKind = ts.ScriptKind.TSX) {
  const violations = [];
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKind);
  const visit = (node) => {
    if (isFunctionLike(node)) checkFunction(node, sf, fileName, violations);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function scanFile(file, violations) {
  const text = readFileSync(file, 'utf8');
  const relPath = relative(PKG_ROOT, file).replace(/\\/g, '/');
  violations.push(...scanSource(text, relPath, /\.tsx?$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.JS));
}

// ------------------------------------------------------------------ selftest

/**
 * 合成反例自检（契约 205 ①）：每条形态都有正例（**必须报**）与反例（**必须不报**）。
 * 判据是「报几条」而不是「有没有报」—— 数量断言能拦住「匹配过宽」（误报）与
 * 「匹配过窄」（漏报）两个方向，只断言非空则会被任一方向的退化蒙混过关。
 */
const SELFTEST_CASES = [
  // ---- 规则3：条件求值表达式 ----
  { n: '★ 短路 || 右操作数（2026-10-07 TowerRail 事故形态）', src: 'function C(){ const b = useStore(A) || useStore(B) > 0; return b; }', want: 1 },
  { n: '★ 短路 && 右操作数', src: 'function C(){ const b = flag && useFoo(); return b; }', want: 1 },
  { n: '★ 短路 ?? 右操作数', src: 'function C(){ const b = maybe ?? useFoo(); return b; }', want: 1 },
  { n: '★ 三元两个分支', src: 'function C(){ const b = c ? useA() : useB(); return b; }', want: 2 },
  { n: '★ 可选调用 ?.()', src: 'function C(){ const b = useFoo?.(); return b; }', want: 1 },
  { n: '★ 表达式体箭头函数里的短路 hook', src: 'const C = () => flag && useFoo();', want: 1 },
  { n: '短路左操作数里的 hook 不报（恒求值）', src: 'function C(){ const b = useFoo() || fallback; return b; }', want: 0 },
  { n: '?? 左操作数里的 hook 不报（恒求值）', src: 'function C(){ const b = useFoo() ?? 0; return b; }', want: 0 },
  { n: 'hook 结果上的可选链不报（调用本身无条件）', src: 'function C(){ const b = useFoo()?.bar; return b; }', want: 0 },
  { n: '比较运算里的 hook 不报', src: 'function C(){ const b = useFoo() > 0 || z; return b; }', want: 0 },
  { n: '嵌套回调里的 hook 不由外层函数负责', src: 'function C(){ const cb = () => flag && doThing(); return cb; }', want: 0 },
  // ---- 规则1/2：回归护栏（既有能力不得被本次改动削弱） ----
  { n: '★ return 之后的 hook（规则1）', src: 'function C(){ if (!x) return null; const a = useFoo(); return a; }', want: 1 },
  { n: '★ 条件块里的 hook（规则2）', src: 'function C(){ if (c) { useFoo(); } return null; }', want: 1 },
  { n: '无条件顶层 hook 不报', src: 'function C(){ const a = useFoo(); const b = useBar(); return a + b; }', want: 0 },
  // 嵌套函数声明里的 hook 属于那个函数（各自 checkFunction 扫），不是外层函数的条件 hook。
  { n: '★ 测试里就地声明的组件（嵌套函数声明）里的 hook 不报', src: 'function T(){ function Harness(){ const r = useRef(null); return r; } return Harness; }', want: 0 },
  { n: '条件块内联函数里的 hook 不报（该函数的 hook 序自己保证）', src: 'function T(){ if (c) { function I(){ const a = useFoo(); return a; } use(I); } return null; }', want: 0 },
];

function cmdSelftest() {
  const problems = [];
  for (const c of SELFTEST_CASES) {
    const got = scanSource(c.src, 'selftest.tsx');
    if (got.length !== c.want) {
      problems.push(`「${c.n}」预期 ${c.want} 条，实得 ${got.length} 条${got.length ? `：\n      ${got.join('\n      ')}` : ''}`);
    }
  }
  if (problems.length) {
    console.error(`hooks-guard --selftest 失败（${problems.length}/${SELFTEST_CASES.length}）：`);
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log(`hooks-guard --selftest 通过：${SELFTEST_CASES.length} 条正/反例判据符合预期（规则1/2/3）。`);
}

// -------------------------------------------------------------------- main

if (process.argv.slice(2).includes('--selftest')) {
  cmdSelftest();
} else {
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

  // 去重：同一 hook 可能同时命中规则2 与规则3（如 `if (c) { x = a || useFoo(); }`）。
  const unique = [...new Set(violations)];

  if (unique.length) {
    console.error(`hooks-guard: 发现 ${unique.length} 处条件 hook（React #310/#311 黑屏/报错卡风险）：`);
    for (const v of unique) console.error(`  ${v}`);
    process.exit(1);
  }
  if (!process.exitCode) {
    console.log(`hooks-guard: OK（${files.length} 个文件）`);
  }
}
