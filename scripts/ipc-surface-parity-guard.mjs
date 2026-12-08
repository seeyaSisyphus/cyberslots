#!/usr/bin/env node
/**
 * ipc-surface-parity-guard — Electron IPC 面单一真源守卫。
 *
 * 为什么需要它：`src/shared/ipc.ts` 的 `IPC` 常量是 channel 名的唯一真源，
 * `src/preload/index.ts` 是渲染层暴露面，`src/main/**` 是 handler / sender 注册面。
 * TypeScript 只保证 `IPC.foo` 这个键存在、`CyberSlotsApi` 方法齐全，**不保证**
 * 「preload invoke 的 channel 在 main 有 handler」「preload on 的 channel 有人 send」
 * —— 漏一个就是运行时 `No handler registered` 或永远收不到事件，且 tsc/现有
 * `rpc-wire-parity-guard`（只覆盖手机 RPC）都看不见。本门禁把这三条包含关系
 * 变成可失败、可自检、可接线检查的静态判据（契约 205 / 344）。
 *
 * 采集面（TypeScript AST，禁止正则解析源码）：
 *   - src/shared/ipc.ts：`export const IPC = { ... }` 的全部 `key: 'channel'`
 *     （缩进不固定：实测 338 个 2 空格、1 个 4 空格、10 个 6 空格，正则必漏）。
 *   - src/preload/index.ts：`ipcRenderer.invoke|send|on|once|addListener(IPC.<key>)`。
 *   - src/preload/webview.ts：沙箱 preload 不能 import @shared/ipc，只能内联
 *     `IPC_WEB_PASSWORD_CAPTURE/FILL` 两个字面量；本守卫用 AST 对账这两个常量
 *     与 IPC 值，并把它们对应的调用并入 invoke/send 包含关系。
 *   - src/main/**\/*.ts（排除 *.test.* / *.spec.* / fixtures）：`handle(IPC.x)` /
 *     `handleIpc(IPC.x)`（仅限 import 自 util/ipcHandle 的绑定，含别名）/
 *     `ipcMain.handle|handleOnce|on(IPC.x)`；以及**任意接收者**的 `.send(IPC.x)`
 *     （服务层常见 this.send / this.target.send / this.opts.send / e.sender.send /
 *     w.webContents.send；白名单会漏采 28/57 个调用点）。
 *   - 只扫描 git 已跟踪文件（git ls-files）：共享工作树里他人的未跟踪草稿
 *     不应把门禁打红（契约 359）。git 不可用视为硬 problem，绝不静默回退。
 *
 * 显式盲区（OK 行必须打印，契约 205③）：
 *   - `resources/{slotbot,notify-popup}/*.cjs` 使用裸字符串（20 个唯一 channel，
 *     其中 10 个与 IPC 值逐字相同、10 个是 IPC 对象外的私有通道），不在面内；
 *   - main 侧 pet/notify-popup 的 11 处裸 channel 不在 `IPC` 对象内，不在面内；
 *   - 条件注册（`if (webBrowser)` 的 web:*、`registerRemoteIpc` 的 try/catch）
 *     静态存在 ≠ 运行时存在；本门禁不声称防运行时缺失；
 *   - `IPC['x']` / 动态元素访问、`const { invoke } = ipcRenderer`、
 *     `const { handle } = ipcMain` 不在采集面内；namespace import 会显式报 problem。
 *
 * 命令：
 *   node scripts/ipc-surface-parity-guard.mjs               门禁（exit 1 on violation，typecheck:web / ci-static 用）
 *   node scripts/ipc-surface-parity-guard.mjs --warn        只告警（exit 0）
 *   node scripts/ipc-surface-parity-guard.mjs --report      只读清单（含分类计数）
 *   node scripts/ipc-surface-parity-guard.mjs --json        机器可读（有违规仍 exit 1）
 *   node scripts/ipc-surface-parity-guard.mjs --selftest    合成反例自检（含接线不变量）
 *   node scripts/ipc-surface-parity-guard.mjs --help
 *
 * 纪律：本脚本是独立判据，run-gates 只编排；`--selftest` 必须证明每条判据真会红
 * （契约 203/205①），且硬门禁 `ipc-parity` 与 `ipc-parity:selftest` 必须同时在
 * ci-static 里、硬门禁不得带 --warn / --json / --report / --selftest 或 allowFailure
 * （BP-PROC-001）。`--selftest` 会读真实 package.json/run-gates.mjs 做接线正例，
 * 所以把门禁从 CI 摘掉时它自己会红。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { channelPerfOverrideProblems } from './lib/channelPerfPolicy.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SELF_REL = 'scripts/ipc-surface-parity-guard.mjs';

/** 解析塌陷地板：低于任一值即视为「没扫到该扫的文件」，绝不静默绿。
 *  地板取当前实测值向下留余量（349/297/298/38 → 340/290/290/30），只防塌陷，
 *  不是存量棘轮；存量涨跌由 `--report` 的计数变化可见。 */
// 地板按「当前受管面」记（棘轮只随合法退役下调）：2026-11 视觉转写 + antigravity
// 引擎退役 + 清理唯一调用方已删的 race:retry-racer-if-missing，IPC 常量 / preload
// invoke / main handler 收敛到 338 / 287 / 287。
const DEFAULT_FLOORS = {
  ipcKeys: 338,
  preloadInvoke: 287,
  mainHandler: 287,
  mainSender: 30,
};

const MAIN_SKIP_RE = /(\.test\.|\.spec\.|\.d\.ts$|__tests__|__fixtures__|(^|\/)fixtures\/)/;

function isProductionFile(rel) {
  return !MAIN_SKIP_RE.test(rel.replaceAll('\\', '/'));
}

function listTrackedFiles(root, dir) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--', dir], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const deletedOut = execFileSync('git', ['ls-files', '-z', '--deleted', '--', dir], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const deleted = new Set(deletedOut.split('\0').map((s) => s.trim()).filter(Boolean));
    return {
      ok: true,
      files: out
        .split('\0')
        .map((s) => s.trim())
        .filter((rel) => rel && !deleted.has(rel))
        .map((rel) => path.join(root, rel)),
    };
  } catch {
    return { ok: false, files: [] };
  }
}

function countUntracked(root, dir) {
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', dir], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

function walkFiles(root, dir, accept, out = []) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const p = path.join(abs, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git'].includes(entry.name)) continue;
      walkFiles(root, path.relative(root, p), accept, out);
    } else if (accept(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

function unwrapExpression(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isAsExpression(cur) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur))) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

/** 收集 IPC 对象里的 `key: 'channel'`（任意缩进；只认顶层字符串属性）。 */
function collectIpcConstants(sourceFile) {
  const map = new Map();
  let foundObject = false;
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'IPC' &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (!ts.isObjectLiteralExpression(init)) {
        ts.forEachChild(node, visit);
        return;
      }
      foundObject = true;
      for (const prop of init.properties) {
        if (ts.isSpreadAssignment(prop)) {
          throw new Error('IPC 对象使用了 spread（...BASE）；请显式列出全部 channel，门禁才能建立单一真源');
        }
        if (
          ts.isPropertyAssignment(prop) &&
          prop.name &&
          ts.isIdentifier(prop.name) &&
          ts.isStringLiteral(prop.initializer)
        ) {
          map.set(prop.name.text, prop.initializer.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { map, foundObject };
}

/** `IPC.<name>`（或 `I.<name>`，I 为 `import { IPC as I }` 的本地名）的静态属性访问名；非该形态返回 null。 */
function ipcRefName(expr, ipcNames = new Set(['IPC'])) {
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    ipcNames.has(expr.expression.text) &&
    ts.isIdentifier(expr.name)
  ) {
    return expr.name.text;
  }
  return null;
}

function calleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) return expr.name.text;
  return null;
}

function isPropertyCall(expr, objectName, method) {
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === objectName &&
    expr.name.text === method
  );
}

/** 收集本文件从 `moduleSuffix` 导入的本地绑定：localName → importedName。 */
function importBindings(sourceFile, moduleSuffix) {
  const map = new Map();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.endsWith(moduleSuffix)) continue;
    const clause = stmt.importClause;
    if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      const imported = el.propertyName?.text ?? el.name.text;
      map.set(el.name.text, imported);
    }
  }
  return map;
}

/** 本文件从 @shared/ipc 导入的 IPC 本地名集合（含 `import { IPC as I }`）。 */
function ipcLocalNames(sourceFile) {
  const names = new Set();
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.endsWith('/shared/ipc') && spec !== '@shared/ipc') continue;
    const clause = stmt.importClause;
    if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      const imported = el.propertyName?.text ?? el.name.text;
      if (imported === 'IPC') names.add(el.name.text);
    }
  }
  return names;
}

/** 是否使用 namespace import（`import * as X from '@shared/ipc'`）——不支持解析，必须响亮报错。 */
function hasNamespaceIpcImport(sourceFile) {
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.endsWith('/shared/ipc') && spec !== '@shared/ipc') continue;
    const clause = stmt.importClause;
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) return true;
  }
  return false;
}

function collectPreloadSurface(sourceFile, ipcNames = new Set(['IPC'])) {
  const invoke = new Set();
  const send = new Set();
  const on = new Set();
  const unknown = new Set();
  const literalCalls = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const name = arg ? ipcRefName(arg, ipcNames) : null;
      if (name) {
        if (isPropertyCall(node.expression, 'ipcRenderer', 'invoke')) invoke.add(name);
        else if (isPropertyCall(node.expression, 'ipcRenderer', 'send')) send.add(name);
        else if (
          isPropertyCall(node.expression, 'ipcRenderer', 'on') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'once') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'addListener')
        ) {
          on.add(name);
        }
      } else if (
        arg &&
        ts.isStringLiteralLike(arg) &&
        (isPropertyCall(node.expression, 'ipcRenderer', 'invoke') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'send') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'on') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'once') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'addListener'))
      ) {
        literalCalls.push({ line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1, value: arg.text });
      }
    }
    const unknownName = ipcRefName(node, ipcNames);
    if (unknownName) unknown.add(unknownName);
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return { invoke, send, on, unknown, literalCalls };
}

/**
 * 沙箱 preload 裸字面量对账（webview.ts 不能 import @shared/ipc，只能内联两个
 * 密码管理通道名；这里把这份**刻意重复**变成可执行对账，防 IPC 侧改名后静默断裂）。
 * 返回 webview 实际 send/invoke 的 IPC key（用于并入 send⊆on / invoke⊆handler）。
 */
function analyzeWebviewPreload(root, ipcKeys) {
  const problems = [];
  const file = path.join(root, 'src/preload/webview.ts');
  if (!existsSync(file)) {
    return { problems: ['缺少 src/preload/webview.ts（沙箱密码管理 preload）'], invoke: new Set(), send: new Set() };
  }
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const consts = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && ts.isStringLiteral(decl.initializer)) {
        consts.set(decl.name.text, decl.initializer.text);
      }
    }
  }
  const pairs = [
    ['IPC_WEB_PASSWORD_CAPTURE', 'webPasswordCapture', 'send'],
    ['IPC_WEB_PASSWORD_FILL', 'webPasswordFill', 'invoke'],
  ];
  const invoke = new Set();
  const send = new Set();
  for (const [constName, key, kind] of pairs) {
    const actual = consts.get(constName);
    const expected = ipcKeys.get(key);
    if (actual === undefined) {
      problems.push(`webview preload 缺少 ${constName} 字面量`);
      continue;
    }
    if (!expected) {
      problems.push(`IPC 对象缺少 ${key}`);
      continue;
    }
    if (actual !== expected) {
      problems.push(`webview preload ${constName}=${JSON.stringify(actual)} 与 IPC.${key}=${JSON.stringify(expected)} 不一致`);
    }
    if (kind === 'send') send.add(key);
    else invoke.add(key);
  }
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isIdentifier(arg) && consts.has(arg.text)) {
        calls.push({
          name: arg.text,
          line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          invoke: isPropertyCall(node.expression, 'ipcRenderer', 'invoke'),
          send: isPropertyCall(node.expression, 'ipcRenderer', 'send'),
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  for (const [constName, , kind] of pairs) {
    const ok = calls.some((c) => c.name === constName && (kind === 'send' ? c.send : c.invoke));
    if (!ok) problems.push(`webview preload 声明了 ${constName} 但未以 ipcRenderer.${kind} 实际调用`);
  }
  // 其余 webview 裸字面量调用不在对账面内：必须显式报错，不能静默漏采。
  function scanLiterals(node) {
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && !(ts.isIdentifier(arg))) {
        const isIpcCall =
          isPropertyCall(node.expression, 'ipcRenderer', 'invoke') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'send') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'on') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'once') ||
          isPropertyCall(node.expression, 'ipcRenderer', 'addListener');
        if (isIpcCall) problems.push(`webview preload 使用未登记裸 channel 字面量：${JSON.stringify(arg.text)}`);
      }
    }
    ts.forEachChild(node, scanLiterals);
  }
  scanLiterals(sf);
  return { problems, invoke, send };
}

function analyze(root, options = {}) {
  const floors = options.floors ?? DEFAULT_FLOORS;
  const allowWalk = options.allowWalk ?? false;
  const problems = [];
  const coverage = {
    scanned: 0,
    skippedNoIpc: 0,
    parseErrors: 0,
    untrackedSkipped: 0,
    preloadFiles: 0,
    mainFiles: 0,
    scanSource: 'git',
  };

  const sharedPath = path.join(root, 'src/shared/ipc.ts');
  if (!existsSync(sharedPath)) {
    return {
      ipcKeys: new Map(),
      preloadInvoke: new Set(),
      preloadSend: new Set(),
      preloadOn: new Set(),
      handlers: new Set(),
      handlerCounts: new Map(),
      mainOn: new Set(),
      senders: new Set(),
      senderCalls: 0,
      unknown: [],
      problems: ['缺少 src/shared/ipc.ts'],
      coverage,
      empty: true,
    };
  }
  const sharedSf = ts.createSourceFile(sharedPath, readFileSync(sharedPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let ipcKeys;
  try {
    const collected = collectIpcConstants(sharedSf);
    ipcKeys = collected.map;
    if (!collected.foundObject) problems.push('src/shared/ipc.ts 未找到 `export const IPC = { ... }` 对象字面量');
  } catch (err) {
    ipcKeys = new Map();
    problems.push(`IPC 对象解析失败：${err.message}`);
  }

  const preloadPath = path.join(root, 'src/preload/index.ts');
  const preloadInvoke = new Set();
  const preloadSend = new Set();
  const preloadOn = new Set();
  const preloadUnknown = new Set();
  if (!existsSync(preloadPath)) {
    problems.push('缺少 src/preload/index.ts');
  } else {
    coverage.preloadFiles++;
    const sf = ts.createSourceFile(preloadPath, readFileSync(preloadPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const preloadIpcNames = ipcLocalNames(sf);
    if (hasNamespaceIpcImport(sf)) problems.push('preload/index.ts 使用 namespace import（不受支持）');
    const surface = collectPreloadSurface(sf, preloadIpcNames.size ? preloadIpcNames : new Set(['IPC']));
    for (const n of surface.invoke) preloadInvoke.add(n);
    for (const n of surface.send) preloadSend.add(n);
    for (const n of surface.on) preloadOn.add(n);
    for (const n of surface.unknown) preloadUnknown.add(n);
    for (const c of surface.literalCalls) problems.push(`preload 裸 channel 字面量（未走 IPC 常量）：line ${c.line} ${JSON.stringify(c.value)}`);
  }

  const webview = analyzeWebviewPreload(root, ipcKeys);
  problems.push(...webview.problems);
  for (const n of webview.invoke) preloadInvoke.add(n);
  for (const n of webview.send) preloadSend.add(n);

  const handlerCounts = new Map();
  const mainOn = new Set();
  const senders = new Set();
  const mainUnknown = new Set();
  let senderCalls = 0;

  const tracked = listTrackedFiles(root, 'src/main');
  let mainFiles;
  if (tracked.ok) {
    mainFiles = tracked.files.filter((f) => /\.(ts|tsx)$/.test(f));
    coverage.untrackedSkipped = countUntracked(root, 'src/main');
  } else if (allowWalk) {
    coverage.scanSource = 'walk';
    mainFiles = walkFiles(root, 'src/main', (n) => /\.(ts|tsx)$/.test(n));
  } else {
    problems.push('无法执行 git ls-files（非 git 工作树或 git 不可用）；拒绝回退扫描未跟踪草稿（契约 359）');
    mainFiles = [];
  }

  for (const file of mainFiles) {
    const rel = path.relative(root, file).replaceAll('\\', '/');
    if (!isProductionFile(rel)) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      coverage.parseErrors++;
      problems.push(`无法读取 main 文件：${rel}`);
      continue;
    }
    if (!text.includes('shared/ipc')) {
      coverage.skippedNoIpc++;
      continue;
    }
    coverage.scanned++;
    coverage.mainFiles++;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const diagnostics = sf.parseDiagnostics ?? [];
    if (diagnostics.length > 0) {
      coverage.parseErrors++;
      problems.push(`main 文件语法错误：${rel}（${diagnostics.length} 个 parse diagnostic）`);
      continue;
    }
    const ipcNames = ipcLocalNames(sf);
    if (hasNamespaceIpcImport(sf)) problems.push(`main 文件使用 namespace import（不受支持）：${rel}`);
    if (ipcNames.size === 0) continue;
    const handleIpcLocals = new Set();
    const sendToRendererLocals = new Set();
    for (const [local, imported] of importBindings(sf, 'util/ipcHandle')) {
      if (imported === 'handleIpc') handleIpcLocals.add(local);
    }
    for (const [local, imported] of importBindings(sf, 'util/ipcSend')) {
      if (imported === 'sendToRenderer') sendToRendererLocals.add(local);
    }
    // 严格包装器识别：只接受「首参原样透传」的顶层函数/变量声明；拒绝
    // handleIpc('x:'+ch) / handleIpc(IPC.delta) 这类变换/忽略首参形态。
    const wrapperNames = new Set();
    const firstParamName = (fn) => {
      const p = fn.parameters?.[0];
      return p && ts.isIdentifier(p.name) ? p.name.text : null;
    };
    const callsThrough = (node, fn) => {
      const p = firstParamName(fn);
      if (!p) return false;
      let found = false;
      function scan(n) {
        if (found) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (handleIpcLocals.has(n.expression.text) || wrapperNames.has(n.expression.text))) {
          const a0 = n.arguments[0];
          if (a0 && ts.isIdentifier(a0) && a0.text === p) {
            found = true;
            return;
          }
        }
        ts.forEachChild(n, scan);
      }
      scan(node);
      return found;
    };
    let grew = true;
    while (grew) {
      grew = false;
      for (const stmt of sf.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && !wrapperNames.has(stmt.name.text)) {
          if (callsThrough(stmt.body, stmt)) {
            wrapperNames.add(stmt.name.text);
            grew = true;
          }
        }
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer || wrapperNames.has(decl.name.text)) continue;
            const init = decl.initializer;
            if (ts.isIdentifier(init) && handleIpcLocals.has(init.text)) {
              wrapperNames.add(decl.name.text);
              grew = true;
              continue;
            }
            const fn = ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? init : null;
            if (fn && callsThrough(fn.body, fn)) {
              wrapperNames.add(decl.name.text);
              grew = true;
            }
          }
        }
      }
    }
    function visit(node) {
      const unknownName = ipcRefName(node, ipcNames);
      if (unknownName) mainUnknown.add(unknownName);
      if (ts.isCallExpression(node)) {
        const managedSend = ts.isIdentifier(node.expression) && sendToRendererLocals.has(node.expression.text);
        const arg = node.arguments[managedSend ? 1 : 0];
        const name = arg ? ipcRefName(arg, ipcNames) : null;
        const cname = calleeName(node.expression);
        if (name) {
          if (isPropertyCall(node.expression, 'ipcMain', 'handle') || isPropertyCall(node.expression, 'ipcMain', 'handleOnce')) {
            handlerCounts.set(name, (handlerCounts.get(name) ?? 0) + 1);
          } else if (isPropertyCall(node.expression, 'ipcMain', 'on')) {
            mainOn.add(name);
          } else if (ts.isIdentifier(node.expression) && (handleIpcLocals.has(cname) || wrapperNames.has(cname))) {
            handlerCounts.set(name, (handlerCounts.get(name) ?? 0) + 1);
          } else if (cname === 'send' || managedSend) {
            senders.add(name);
            senderCalls++;
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  const handlers = new Set(handlerCounts.keys());
  const unknown = [...new Set([...preloadUnknown, ...mainUnknown])].filter((n) => !ipcKeys.has(n));
  for (const n of unknown) problems.push(`unknown channel key: IPC.${n}`);
  for (const [n, count] of handlerCounts) {
    if (count > 1) problems.push(`重复注册 handler：IPC.${n}（${count} 次；Electron 启动会抛错）`);
  }

  const invokeWithoutHandler = [...preloadInvoke].filter((n) => !handlers.has(n));
  const sendWithoutOn = [...preloadSend].filter((n) => !mainOn.has(n));
  const onWithoutSender = [...preloadOn].filter((n) => !senders.has(n));
  for (const n of invokeWithoutHandler) problems.push(`preload invoke 无 main handler: IPC.${n}`);
  for (const n of sendWithoutOn) problems.push(`preload send 无 ipcMain.on: IPC.${n}`);
  for (const n of onWithoutSender) problems.push(`preload on 无 main sender: IPC.${n}`);

  const byValue = new Map();
  for (const [key, value] of ipcKeys) {
    const list = byValue.get(value) ?? [];
    list.push(key);
    byValue.set(value, list);
  }
  for (const [value, keys] of byValue) {
    if (keys.length > 1) problems.push(`重复 channel 值 ${JSON.stringify(value)}: ${keys.join(', ')}`);
  }

  if (ipcKeys.size < floors.ipcKeys) problems.push(`地板塌陷：IPC 常量 ${ipcKeys.size} < ${floors.ipcKeys}`);
  if (preloadInvoke.size < floors.preloadInvoke) problems.push(`地板塌陷：preload invoke ${preloadInvoke.size} < ${floors.preloadInvoke}`);
  if (handlers.size < floors.mainHandler) problems.push(`地板塌陷：main handler ${handlers.size} < ${floors.mainHandler}`);
  if (senders.size < floors.mainSender) problems.push(`地板塌陷：main sender ${senders.size} < ${floors.mainSender}`);
  problems.push(...channelPerfOverrideProblems(root, { ipc: new Set(ipcKeys.values()) }));

  return {
    ipcKeys,
    preloadInvoke,
    preloadSend,
    preloadOn,
    handlers,
    handlerCounts,
    mainOn,
    senders,
    senderCalls,
    unknown,
    problems,
    coverage,
    empty: false,
  };
}

function objectProperty(objLiteral, name) {
  for (const prop of objLiteral.properties) {
    if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
    const propName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (propName === name) return prop.initializer;
  }
  return null;
}

function countProperty(objLiteral, name) {
  let count = 0;
  for (const prop of objLiteral.properties) {
    if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
    const propName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (propName === name) count++;
  }
  return count;
}

/** 拒绝 spread / computed / shorthand：它们会让静态检查看到被覆盖前的假配置。 */
function hasUnsupportedProps(objLiteral) {
  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) return true;
    if (ts.isPropertyAssignment(prop) && prop.name && ts.isComputedPropertyName(prop.name)) return true;
  }
  return false;
}

function stringArray(expr) {
  const init = unwrapExpression(expr);
  if (!init || !ts.isArrayLiteralExpression(init)) return null;
  const out = [];
  for (const el of init.elements) {
    if (ts.isStringLiteral(el)) out.push(el.text);
    else return null;
  }
  return out;
}

function findConstObject(sourceFile, name) {
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
        const init = unwrapExpression(decl.initializer);
        if (ts.isObjectLiteralExpression(init)) return init;
      }
    }
  }
  return null;
}

/** 接线不变量：硬门禁 + selftest 都在 ci-static、硬门禁 args 精确、不得 allowFailure、typecheck:web 硬门禁调用（不带 --warn）。 */
export function checkWiring({ pkgText, gatesText }) {
  const problems = [];
  let pkg = null;
  try {
    pkg = JSON.parse(pkgText);
  } catch (err) {
    problems.push(`package.json 无法解析：${err.message}`);
  }
  if (pkg) {
    const command = pkg?.scripts?.['typecheck:web'];
    if (typeof command !== 'string') {
      problems.push('package.json 缺少 scripts["typecheck:web"]');
    } else {
      const segments = command.split('&&').map((s) => s.trim()).filter(Boolean);
      const any = segments.filter((s) => s.startsWith(`node ${SELF_REL}`));
      const exact = any.filter((s) => s === `node ${SELF_REL}`);
      if (any.length !== 1) problems.push(`typecheck:web 的 ipc-surface-parity-guard 段应恰好 1 次，实际 ${any.length} 次`);
      if (exact.length !== 1) problems.push('typecheck:web 的 ipc-surface-parity-guard 段必须是硬门禁调用（不得带 --warn/--report）');
    }
  }

  const sf = ts.createSourceFile('run-gates.mjs', gatesText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const gatesObj = findConstObject(sf, 'GATES');
  const aggregatesObj = findConstObject(sf, 'AGGREGATES');
  if (!gatesObj) problems.push('run-gates.mjs 未找到 GATES 对象字面量');
  if (!aggregatesObj) problems.push('run-gates.mjs 未找到 AGGREGATES 对象字面量');
  if (gatesObj && hasUnsupportedProps(gatesObj)) problems.push('GATES 使用了 spread/computed/shorthand，无法静态校验');
  if (aggregatesObj && hasUnsupportedProps(aggregatesObj)) problems.push('AGGREGATES 使用了 spread/computed/shorthand，无法静态校验');
  if (gatesObj) {
    if (countProperty(gatesObj, 'ipc-parity') !== 1) problems.push("GATES 中 'ipc-parity' 必须恰好声明 1 次");
    if (countProperty(gatesObj, 'ipc-parity:selftest') !== 1) problems.push("GATES 中 'ipc-parity:selftest' 必须恰好声明 1 次");
  }
  if (aggregatesObj && countProperty(aggregatesObj, 'ci-static') !== 1) problems.push("AGGREGATES 中 'ci-static' 必须恰好声明 1 次");

  const hard = gatesObj ? objectProperty(gatesObj, 'ipc-parity') : null;
  if (!hard) {
    problems.push("run-gates 缺少 'ipc-parity' 门禁");
  } else {
    const obj = unwrapExpression(hard);
    if (!obj || !ts.isObjectLiteralExpression(obj)) problems.push('ipc-parity 门禁不是对象字面量');
    else if (hasUnsupportedProps(obj)) problems.push('ipc-parity 门禁使用了 spread/computed/shorthand');
    else {
      const args = stringArray(objectProperty(obj, 'args'));
      if (JSON.stringify(args) !== JSON.stringify([SELF_REL])) problems.push(`ipc-parity 门禁 args 必须精确为 ['${SELF_REL}']，实际 ${JSON.stringify(args)}`);
      const cmd = objectProperty(obj, 'cmd');
      if (!cmd || cmd.getText(sf) !== 'process.execPath') problems.push(`ipc-parity 门禁 cmd 必须是 process.execPath，实际 ${cmd ? cmd.getText(sf) : '缺失'}`);
      if (countProperty(obj, 'allowFailure') > 0) problems.push('ipc-parity 硬门禁不得声明 allowFailure（任何形态）');
    }
  }

  const self = gatesObj ? objectProperty(gatesObj, 'ipc-parity:selftest') : null;
  if (!self) {
    problems.push("run-gates 缺少 'ipc-parity:selftest' 门禁");
  } else {
    const obj = unwrapExpression(self);
    if (!obj || !ts.isObjectLiteralExpression(obj)) problems.push('ipc-parity:selftest 门禁不是对象字面量');
    else if (hasUnsupportedProps(obj)) problems.push('ipc-parity:selftest 门禁使用了 spread/computed/shorthand');
    else {
      const args = stringArray(objectProperty(obj, 'args'));
      if (JSON.stringify(args) !== JSON.stringify([SELF_REL, '--selftest'])) problems.push(`ipc-parity:selftest 门禁 args 必须精确为 ['${SELF_REL}', '--selftest']，实际 ${JSON.stringify(args)}`);
      const cmd = objectProperty(obj, 'cmd');
      if (!cmd || cmd.getText(sf) !== 'process.execPath') problems.push(`ipc-parity:selftest 门禁 cmd 必须是 process.execPath，实际 ${cmd ? cmd.getText(sf) : '缺失'}`);
      if (countProperty(obj, 'allowFailure') > 0) problems.push('ipc-parity:selftest 门禁不得声明 allowFailure（任何形态）');
    }
  }

  const ciStatic = aggregatesObj ? objectProperty(aggregatesObj, 'ci-static') : null;
  if (!ciStatic) {
    problems.push("run-gates 缺少 AGGREGATES['ci-static']");
  } else {
    const list = stringArray(ciStatic);
    if (!list) problems.push("AGGREGATES['ci-static'] 不是字符串数组");
    else {
      if (!list.includes('ipc-parity')) problems.push("AGGREGATES['ci-static'] 未包含 'ipc-parity'");
      if (!list.includes('ipc-parity:selftest')) problems.push("AGGREGATES['ci-static'] 未包含 'ipc-parity:selftest'");
    }
  }
  return problems;
}

function toSerializable(result) {
  return {
    ...result,
    ipcKeys: Object.fromEntries(result.ipcKeys ?? []),
    preloadInvoke: [...(result.preloadInvoke ?? [])].sort(),
    preloadSend: [...(result.preloadSend ?? [])].sort(),
    preloadOn: [...(result.preloadOn ?? [])].sort(),
    handlers: [...(result.handlers ?? [])].sort(),
    handlerCounts: Object.fromEntries(result.handlerCounts ?? []),
    mainOn: [...(result.mainOn ?? [])].sort(),
    senders: [...(result.senders ?? [])].sort(),
    unknown: [...(result.unknown ?? [])].sort(),
  };
}

function formatReport(result) {
  const c = result.coverage ?? {};
  const counts = result.empty
    ? 'IPC 0 / preload invoke 0 / send 0 / on 0 / main handler 0 / main on 0 / main sender 0(0 calls)'
    : `IPC ${result.ipcKeys.size} / preload invoke ${result.preloadInvoke.size} / send ${result.preloadSend.size} / on ${result.preloadOn.size} / main handler ${result.handlers.size} / main on ${result.mainOn.size} / main sender ${result.senders.size}(${result.senderCalls} calls)`;
  return [
    counts,
    `coverage: scanned ${c.scanned ?? 0} main files, skipped ${c.skippedNoIpc ?? 0} (no IPC), parse errors ${c.parseErrors ?? 0}, untracked skipped ${c.untrackedSkipped ?? 0} (source: ${c.scanSource ?? 'git'}); preload files ${c.preloadFiles ?? 0}`,
    'blind spots: resources/{slotbot,notify-popup}/*.cjs (20 bare literals, 10 not in IPC); 11 bare pet/notify-popup channels; IPC[expr]/destructured invoke/handle not modeled; conditional registration not modeled',
  ].join('\n');
}

function runGate({ root, warn = false, report = false, json = false, log = console.log }) {
  const result = analyze(root);
  let wiringProblems = [];
  try {
    wiringProblems = checkWiring({
      pkgText: readFileSync(path.join(root, 'package.json'), 'utf8'),
      gatesText: readFileSync(path.join(root, 'scripts/run-gates.mjs'), 'utf8'),
    });
  } catch (err) {
    wiringProblems = [`无法读取接线文件：${err.message}`];
  }
  const problems = [...result.problems, ...wiringProblems];
  if (json) {
    log(JSON.stringify({ ...toSerializable(result), problems, wiringProblems, ok: problems.length === 0 }, null, 2));
  } else if (report) {
    log(`[ipc-parity] REPORT\n${formatReport(result)}`);
    if (problems.length) log(`problems:\n- ${problems.join('\n- ')}`);
  } else if (problems.length === 0) {
    log(`[ipc-parity] OK — ${formatReport(result)}`);
  } else {
    log(`[ipc-parity] FAIL — ${problems.length} problem(s)`);
    for (const p of problems) log(`  - ${p}`);
    log(`[ipc-parity] ${formatReport(result)}`);
  }
  if (problems.length > 0 && !warn && !(report && !json)) process.exitCode = 1;
  return problems.length === 0;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function writeFixture(root, rel, content) {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content, 'utf8');
}

function runSelftest(log = console.log) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ipc-parity-selftest-'));
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push(`ok ${name}`);
    } catch (err) {
      results.push(`FAIL ${name}: ${err.message}`);
      process.exitCode = 1;
    }
  };

  const base = `
export const IPC = {
  alpha: 'alpha:one',
  beta: 'beta:one',
      gamma: 'gamma:one',
  delta: 'delta:one',
  epsilon: 'epsilon:one',
  webPasswordCapture: 'web:password-capture',
  webPasswordFill: 'web:password-fill',
} as const;
`;
  const preload = `
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc';
ipcRenderer.invoke(IPC.alpha);
ipcRenderer.invoke(IPC.delta);
ipcRenderer.send(IPC.beta);
ipcRenderer.on(IPC.gamma, () => {});
`;
  const webview = `
const IPC_WEB_PASSWORD_CAPTURE = 'web:password-capture';
const IPC_WEB_PASSWORD_FILL = 'web:password-fill';
ipcRenderer.send(IPC_WEB_PASSWORD_CAPTURE, {});
ipcRenderer.invoke(IPC_WEB_PASSWORD_FILL, {});
`;
  const main = `
import { ipcMain } from 'electron';
import { handleIpc as handle } from './util/ipcHandle';
import { IPC } from '../shared/ipc';
handle(IPC.alpha, () => {});
handle(IPC.webPasswordFill, () => {});
ipcMain.handleOnce(IPC.delta, () => {});
ipcMain.on(IPC.beta, () => {});
ipcMain.on(IPC.webPasswordCapture, () => {});
this.target.send(IPC.gamma);
`;

  const setup = () => {
    rmSync(path.join(tmp, 'src/main'), { recursive: true, force: true });
    rmSync(path.join(tmp, 'src/shared/channelPerfPolicy.ts'), { force: true });
    writeFixture(tmp, 'src/shared/ipc.ts', base);
    writeFixture(tmp, 'src/shared/channelPerfPolicy.ts', `export const CHANNEL_PERF_OVERRIDES = Object.freeze([\n  { channel: 'alpha:one', transport: 'ipc', profile: 'long-async', reason: 'fixture' },\n]);\n`);
    writeFixture(tmp, 'src/preload/index.ts', preload);
    writeFixture(tmp, 'src/preload/webview.ts', webview);
    writeFixture(tmp, 'src/main/index.ts', main);
  };
  setup();

  const floors = { ipcKeys: 1, preloadInvoke: 1, mainHandler: 1, mainSender: 1 };
  const analyzeFixture = () => analyze(tmp, { floors, allowWalk: true });
  const clean = analyzeFixture();
  check('全正例无问题', () => assert(clean.problems.length === 0, clean.problems.join('; ')));

  check('通道预算覆写幽灵键必红', () => {
    setup();
    writeFixture(tmp, 'src/shared/channelPerfPolicy.ts', `export const CHANNEL_PERF_OVERRIDES = Object.freeze([\n  { channel: 'alpha:one', transport: 'ipc', profile: 'long-async', reason: 'ok' },\n  { channel: 'ghost:', transport: 'ipc', match: 'prefix', profile: 'long-async', reason: 'bad' },\n]);\n`);
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('幽灵 ipc 通道覆写') && p.includes('ghost:')), r.problems.join('; '));
    assert(!r.problems.some((p) => p.includes('alpha:one')), r.problems.join('; '));
  });

  check('缺 handler 必红', () => {
    writeFixture(tmp, 'src/main/index.ts', main.replace('handle(IPC.alpha, () => {});', ''));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('invoke 无 main handler')), r.problems.join('; '));
  });

  check('handleOnce 注册可满足 invoke', () => {
    setup();
    const r = analyzeFixture();
    assert(!r.problems.some((p) => p.includes('IPC.delta')), r.problems.join('; '));
  });

  check('缺 sender 必红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main.replace('this.target.send(IPC.gamma);', ''));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('on 无 main sender')), r.problems.join('; '));
  });

  check('sendToRenderer 语义化推送入口计入 main sender', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', `${main.replace('this.target.send(IPC.gamma);', 'sendToRenderer(this.target, IPC.gamma, {}, { mode: "coalesce-latest" });')}\nimport { sendToRenderer } from './util/ipcSend';\n`);
    const r = analyzeFixture();
    assert(!r.problems.some((p) => p.includes('on 无 main sender: IPC.gamma')), r.problems.join('; '));
  });

  check('缺 ipcMain.on 必红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main.replace('ipcMain.on(IPC.beta, () => {});', ''));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('send 无 ipcMain.on')), r.problems.join('; '));
  });

  check('未知 key（preload）必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/index.ts', preload + '\nipcRenderer.invoke(IPC.zeta);\n');
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('unknown channel key')), r.problems.join('; '));
  });

  check('未知 key（main）必红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main + '\nvoid IPC.zeta;\n');
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('unknown channel key')), r.problems.join('; '));
  });

  check('重复 channel 值必红', () => {
    setup();
    writeFixture(tmp, 'src/shared/ipc.ts', base.replace("epsilon: 'epsilon:one'", "epsilon: 'alpha:one'"));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('重复 channel 值')), r.problems.join('; '));
  });

  check('重复注册 handler 必红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main + '\nipcMain.handle(IPC.alpha, () => {});\n');
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('重复注册 handler')), r.problems.join('; '));
  });

  check('地板塌陷必红', () => {
    setup();
    const r = analyze(tmp, { floors: { ipcKeys: 999, preloadInvoke: 1, mainHandler: 1, mainSender: 1 }, allowWalk: true });
    assert(r.problems.some((p) => p.includes('地板塌陷')), r.problems.join('; '));
  });

  check('语法错误文件必红', () => {
    setup();
    writeFixture(tmp, 'src/main/broken.ts', 'const x = ;\nimport { IPC } from "../shared/ipc";\nvoid IPC.alpha;\n');
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('语法错误')), r.problems.join('; '));
  });

  const pkgGood = JSON.stringify({ scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/ipc-surface-parity-guard.mjs' } });
  const gatesGood = `
const GATES = {
  'ipc-parity': { label: 'x', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs'] },
  'ipc-parity:selftest': { label: 'y', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs', '--selftest'] },
};
const AGGREGATES = {
  'ci-static': ['typecheck', 'ipc-parity', 'ipc-parity:selftest'],
};
`;
  check('接线全正例', () => assert(checkWiring({ pkgText: pkgGood, gatesText: gatesGood }).length === 0, '应无问题'));
  check('真实仓库接线正例', () => {
    const p = checkWiring({
      pkgText: readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
      gatesText: readFileSync(path.join(ROOT, 'scripts/run-gates.mjs'), 'utf8'),
    });
    assert(p.length === 0, p.join('; '));
  });
  check('硬门禁缺失必红', () => {
    const p = checkWiring({ pkgText: pkgGood, gatesText: gatesGood.replace("'ipc-parity':", "'ipc-parity-x':") });
    assert(p.some((x) => x.includes("缺少 'ipc-parity'")), p.join('; '));
  });
  check('硬门禁带 --report 必红', () => {
    const bad = gatesGood.replace("args: ['scripts/ipc-surface-parity-guard.mjs']", "args: ['scripts/ipc-surface-parity-guard.mjs', '--report']");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('args 必须精确')), p.join('; '));
  });
  check('硬门禁 allowFailure 必红', () => {
    const bad = gatesGood.replace("{ label: 'x', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs'] }", "{ label: 'x', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs'], allowFailure: true }");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('allowFailure')), p.join('; '));
  });
  check('selftest 未接 ci-static 必红', () => {
    const bad = gatesGood.replace(", 'ipc-parity:selftest']", ", 'other']");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes("未包含 'ipc-parity:selftest'")), p.join('; '));
  });
  check('typecheck:web 缺硬门禁段必红', () => {
    const badPkg = JSON.stringify({ scripts: { 'typecheck:web': 'tsc --noEmit' } });
    const p = checkWiring({ pkgText: badPkg, gatesText: gatesGood });
    assert(p.some((x) => x.includes('typecheck:web')), p.join('; '));
  });
  check('typecheck:web 退回 --warn 必红', () => {
    const badPkg = JSON.stringify({ scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/ipc-surface-parity-guard.mjs --warn' } });
    const p = checkWiring({ pkgText: badPkg, gatesText: gatesGood });
    assert(p.some((x) => x.includes('typecheck:web')), p.join('; '));
  });
  check('webview 裸字面量与 IPC 不一致必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/webview.ts', "const IPC_WEB_PASSWORD_CAPTURE = 'web:password-capture-DRIFT';\nconst IPC_WEB_PASSWORD_FILL = 'web:password-fill';\nipcRenderer.send(IPC_WEB_PASSWORD_CAPTURE, {});\nipcRenderer.invoke(IPC_WEB_PASSWORD_FILL, {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('不一致')), r.problems.join('; '));
  });
  check('webview 通道缺 main handler/on 必红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main.replace('handle(IPC.webPasswordFill, () => {});', '').replace('ipcMain.on(IPC.webPasswordCapture, () => {});', ''));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('webPasswordFill') || p.includes('webPasswordCapture')), r.problems.join('; '));
  });

  check('main 单侧 IPC 别名不得假红', () => {
    setup();
    writeFixture(tmp, 'src/main/alias.ts', "import { ipcMain } from 'electron';\nimport { IPC as I } from '../shared/ipc';\nipcMain.handle(I.epsilon, () => {});\n");
    writeFixture(tmp, 'src/preload/index.ts', "import { ipcRenderer } from 'electron';\nimport { IPC } from '../shared/ipc';\nipcRenderer.invoke(IPC.epsilon);\n");
    const r = analyzeFixture();
    assert(r.problems.length === 0, r.problems.join('; '));
  });

  check('preload 别名 + main 缺 handler 必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/index.ts', "import { ipcRenderer } from 'electron';\nimport { IPC as I } from '../shared/ipc';\nipcRenderer.invoke(I.alpha);\n");
    writeFixture(tmp, 'src/main/index.ts', main.replace('handle(IPC.alpha, () => {});', ''));
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('invoke 无 main handler: IPC.alpha')), r.problems.join('; '));
  });

  check('别名重复注册 handler 必红', () => {
    setup();
    writeFixture(tmp, 'src/main/alias.ts', "import { ipcMain } from 'electron';\nimport { IPC as I } from '../shared/ipc';\nipcMain.handle(I.alpha, () => {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('重复注册 handler')), r.problems.join('; '));
  });

  check('function 声明包装器注册计入 handler', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', "import { ipcMain } from 'electron';\nimport { handleIpc } from './util/ipcHandle';\nimport { IPC } from '../shared/ipc';\nfunction wrap(channel, fn) { return handleIpc(channel, fn); }\nwrap(IPC.alpha, () => {});\nhandleIpc(IPC.webPasswordFill, () => {});\nipcMain.handleOnce(IPC.delta, () => {});\nipcMain.on(IPC.beta, () => {});\nipcMain.on(IPC.webPasswordCapture, () => {});\nthis.target.send(IPC.gamma);\n");
    const r = analyzeFixture();
    assert(r.problems.length === 0, r.problems.join('; '));
  });

  check('变换 channel 的包装器必须保持红', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', "import { ipcMain } from 'electron';\nimport { handleIpc } from './util/ipcHandle';\nimport { IPC } from '../shared/ipc';\nfunction wrap(channel, fn) { return handleIpc('x:' + channel, fn); }\nwrap(IPC.alpha, () => {});\nhandleIpc(IPC.webPasswordFill, () => {});\nipcMain.handleOnce(IPC.delta, () => {});\nipcMain.on(IPC.beta, () => {});\nipcMain.on(IPC.webPasswordCapture, () => {});\nthis.target.send(IPC.gamma);\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('invoke 无 main handler: IPC.alpha')), r.problems.join('; '));
  });

  check('裸别名包装器可识别', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', "import { ipcMain } from 'electron';\nimport { handleIpc } from './util/ipcHandle';\nimport { IPC } from '../shared/ipc';\nconst wrap = handleIpc;\nwrap(IPC.alpha, () => {});\nhandleIpc(IPC.webPasswordFill, () => {});\nipcMain.handleOnce(IPC.delta, () => {});\nipcMain.on(IPC.beta, () => {});\nipcMain.on(IPC.webPasswordCapture, () => {});\nthis.target.send(IPC.gamma);\n");
    const r = analyzeFixture();
    assert(r.problems.length === 0, r.problems.join('; '));
  });

  check('preload 裸 channel 字面量必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/index.ts', "import { ipcRenderer } from 'electron';\nipcRenderer.invoke('alpha:one');\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('裸 channel 字面量')), r.problems.join('; '));
  });

  check('preload 无插值模板字面量必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/index.ts', "import { ipcRenderer } from 'electron';\nipcRenderer.invoke(`epsilon:one`);\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('裸 channel 字面量')), r.problems.join('; '));
  });

  check('preload addListener 裸字面量必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/index.ts', "import { ipcRenderer } from 'electron';\nipcRenderer.addListener('beta:one', () => {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('裸 channel 字面量')), r.problems.join('; '));
  });

  check('webview 未登记裸字面量必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/webview.ts', "const IPC_WEB_PASSWORD_CAPTURE = 'web:password-capture';\nconst IPC_WEB_PASSWORD_FILL = 'web:password-fill';\nipcRenderer.send(IPC_WEB_PASSWORD_CAPTURE, {});\nipcRenderer.invoke(IPC_WEB_PASSWORD_FILL, {});\nipcRenderer.send('web:third', {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('未登记裸 channel 字面量')), r.problems.join('; '));
  });

  check('IPC 对象 spread 必红', () => {
    setup();
    writeFixture(tmp, 'src/shared/ipc.ts', "const BASE = {};\nexport const IPC = { ...BASE, alpha: 'alpha:one' } as const;\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('spread')), r.problems.join('; '));
  });

  check('webview 缺常量必红', () => {
    setup();
    writeFixture(tmp, 'src/preload/webview.ts', "const IPC_WEB_PASSWORD_CAPTURE = 'web:password-capture';\nipcRenderer.send(IPC_WEB_PASSWORD_CAPTURE, {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('缺少 IPC_WEB_PASSWORD_FILL')), r.problems.join('; '));
  });

  check('前向传递包装器可识别', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', "import { ipcMain } from 'electron';\nimport { handleIpc } from './util/ipcHandle';\nimport { IPC } from '../shared/ipc';\nconst outer = (c, f) => inner(c, f);\nconst inner = (c, f) => handleIpc(c, f);\nouter(IPC.alpha, () => {});\nhandleIpc(IPC.webPasswordFill, () => {});\nipcMain.handleOnce(IPC.delta, () => {});\nipcMain.on(IPC.beta, () => {});\nipcMain.on(IPC.webPasswordCapture, () => {});\nthis.target.send(IPC.gamma);\n");
    const r = analyzeFixture();
    assert(r.problems.length === 0, r.problems.join('; '));
  });

  check('namespace import 必须响亮报错', () => {
    setup();
    writeFixture(tmp, 'src/main/ns.ts', "import { ipcMain } from 'electron';\nimport * as shared from '../shared/ipc';\nipcMain.handle(shared.IPC.alpha, () => {});\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('namespace import')), r.problems.join('; '));
  });

  check('named + namespace 混合 import 也必须报错', () => {
    setup();
    writeFixture(tmp, 'src/main/ns.ts', "import { ipcMain } from 'electron';\nimport { IPC } from '../shared/ipc';\nimport * as shared from '../shared/ipc';\nipcMain.handle(shared.IPC.alpha, () => {});\nvoid IPC.beta;\n");
    const r = analyzeFixture();
    assert(r.problems.some((p) => p.includes('namespace import')), r.problems.join('; '));
  });

  check('硬门禁未接 ci-static 必红', () => {
    const bad = gatesGood.replace(", 'ipc-parity',", '');
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes("未包含 'ipc-parity'")), p.join('; '));
  });
  check('硬门禁 cmd 错误必红', () => {
    const bad = gatesGood.replace("{ label: 'x', cmd: process.execPath,", "{ label: 'x', cmd: 'true',");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('cmd 必须是 process.execPath')), p.join('; '));
  });
  check('selftest 门禁 cmd 错误必红', () => {
    const bad = gatesGood.replace("{ label: 'y', cmd: process.execPath,", "{ label: 'y', cmd: 'true',");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('selftest 门禁 cmd')), p.join('; '));
  });
  check('selftest 门禁 allowFailure 必红', () => {
    const bad = gatesGood.replace("{ label: 'y', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs', '--selftest'] }", "{ label: 'y', cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs', '--selftest'], allowFailure: true }");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('selftest 门禁不得声明 allowFailure')), p.join('; '));
  });
  check('重复 GATES 键必红', () => {
    const bad = gatesGood.replace("const GATES = {", "const GATES = {\n  'ipc-parity': { label: 'dup', cmd: 'true', args: ['scripts/other.mjs'] },");
    const p = checkWiring({ pkgText: pkgGood, gatesText: bad });
    assert(p.some((x) => x.includes('必须恰好声明 1 次')), p.join('; '));
  });

  check('CLI 退出码：违规 exit 1 / --warn exit 0', () => {
    setup();
    writeFixture(tmp, 'src/main/index.ts', main.replace('handle(IPC.alpha, () => {});', ''));
    writeFixture(tmp, 'package.json', JSON.stringify({ scripts: { 'typecheck:web': 'node scripts/ipc-surface-parity-guard.mjs' } }));
    writeFixture(tmp, 'scripts/run-gates.mjs', "const GATES = { 'ipc-parity': { cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs'] }, 'ipc-parity:selftest': { cmd: process.execPath, args: ['scripts/ipc-surface-parity-guard.mjs', '--selftest'] } };\nconst AGGREGATES = { 'ci-static': ['ipc-parity', 'ipc-parity:selftest'] };\n");
    try {
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    } catch {
      // 无 git 环境时 CLI 夹具仍可跑：runGate 会报 git 不可用，--warn 仍 exit 0。
    }
    const hard = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', tmp], { encoding: 'utf8' });
    assert(hard.status === 1, `硬门禁应 exit 1，实际 ${hard.status}`);
    const warn = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', tmp, '--warn'], { encoding: 'utf8' });
    assert(warn.status === 0, `--warn 应 exit 0，实际 ${warn.status}`);
  });

  check('工作区已删的已跟踪文件不触发无法读取假红', () => {
    setup();
    writeFixture(tmp, 'src/main/retired.ts', 'export const retired = 1;\n');
    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    rmSync(path.join(tmp, 'src/main/retired.ts'));
    const r = analyze(tmp, { floors });
    assert(r.problems.length === 0, r.problems.join('; '));
  });

  check('非删除的不可读已跟踪路径仍必红', () => {
    setup();
    writeFixture(tmp, 'src/main/broken.ts', 'export const broken = 1;\n');
    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    rmSync(path.join(tmp, 'src/main/broken.ts'));
    mkdirSync(path.join(tmp, 'src/main/broken.ts'), { recursive: true });
    const r = analyze(tmp, { floors });
    assert(r.problems.some((p) => p.includes('无法读取 main 文件：src/main/broken.ts')), r.problems.join('; '));
  });

  rmSync(tmp, { recursive: true, force: true });

  if (results.length < 43) problems.push(`[selftest] 夹具数量不足（期望至少 43 组，实际 ${results.length}）`);
  const failed = results.filter((r) => r.startsWith('FAIL'));
  if (failed.length === 0) {
    log(`[ipc-parity] selftest OK — ${results.length} 组夹具（含接线不变量）全部命中`);
  } else {
    log(`[ipc-parity] selftest FAIL — ${failed.length}/${results.length}`);
    for (const r of results) log(`  ${r}`);
    process.exitCode = 1;
  }
  return failed.length === 0;
}

function main() {
  const args = process.argv.slice(2);
  const known = new Set(['--warn', '--report', '--json', '--selftest', '--help', '-h', '--root']);
  const unknown = args.filter((arg, i) => arg.startsWith('-') && !known.has(arg) && args[i - 1] !== '--root');
  if (unknown.length > 0) {
    console.error(`未知参数：${unknown.join(', ')}（--help 查看用法）`);
    process.exitCode = 2;
    return;
  }
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : ROOT;
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: node scripts/ipc-surface-parity-guard.mjs [--warn|--report|--json|--selftest|--help] [--root <dir>]');
  } else if (args.includes('--selftest')) {
    runSelftest();
  } else {
    runGate({
      root,
      warn: args.includes('--warn'),
      report: args.includes('--report'),
      json: args.includes('--json'),
    });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) main();
