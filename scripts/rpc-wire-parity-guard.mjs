#!/usr/bin/env node
/**
 * rpc-wire-parity-guard — 跨端 RPC/事件 wire parity 门禁（契约 203/205/344）。
 *
 * 为什么需要它：桌面 `rpcHandler.handle` 的方法面、`remoteService` 的推送面、手机端
 * `client.call` / 事件 `case` / `TIMEOUT_OVERRIDES` 是四份**各自手写**的字符串清单。
 * 任意一份改名或删行，另一侧只会得到 `-32601 method_not_found` 或静默超时（手机端
 * 事件没人处理就永远不刷新），运行时没有任何门禁回答「这些名字还对得上吗」。
 * 本门禁做纯静态 AST 对账，把「名字存在」这件事变成可失败、可自检、可棘轮的检查。
 *
 * 六条硬不变量（spec §3.1 W1/W5/W6）：
 *   1. 手机调用面 ⊆ 桌面方法面（rpcHandler switch + remoteService pre-handle 特判）
 *   2. 手机事件面 − relay 允许清单 ⊆ 桌面事件面
 *   3. TIMEOUT_OVERRIDES 的键 ⊆ 桌面方法面（防改名后静默回落到默认超时）
 *   4. 桌面 push 面 = REMOTE_EVENT_CONTRACTS 注册面，且契约字段/consumer 对齐
 *   5. RemoteSessionResume 只经 shared 契约 helper 做事件分类，不维护第二份事件清单
 *   6. 门禁自身可失败、可接线、可棘轮（--selftest 封闭夹具 + 接线不变量）
 *
 * 明确非目标：不校验参数形状/返回值语义、不校验引擎能力面、不校验桌面独有 RPC 方法
 * （只打印 INFO）。纯静态读取，不启动 Electron、不连 relay、不调手机。
 *
 * 命令：
 *   node scripts/rpc-wire-parity-guard.mjs                 # 硬门禁（typecheck:web / ci-static）；失败 exit 1
 *   node scripts/rpc-wire-parity-guard.mjs --warn          # 只告警；失败 exit 0
 *   node scripts/rpc-wire-parity-guard.mjs --report        # 只读清单；exit 0
 *   node scripts/rpc-wire-parity-guard.mjs --json          # 机器可读；exit 0
 *   node scripts/rpc-wire-parity-guard.mjs --selftest      # 封闭夹具 + 接线不变量；失败 exit 1
 *   node scripts/rpc-wire-parity-guard.mjs --update-baseline --reason <理由> [--accept-regression]
 *   node scripts/rpc-wire-parity-guard.mjs --help
 *
 * 纪律：禁止用正则解析泛型/字符串/注释 —— 所有采集都走 TypeScript AST；预筛只用于
 * 减少 parse 数量，**不得参与判据**：预筛必须是采集面的超集（`.\s*name` / `case` 无空格 /
 * `method ===` 都算命中），否则文件会被静默跳过、门禁假绿；跳过的文件数在 OK 行自陈
 * （契约 205③）。源码字面量不进失败输出（unresolved 只打印 file:line）。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { channelPerfOverrideProblems } from './lib/channelPerfPolicy.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_PATH = path.join(ROOT, 'scripts', 'rpc-wire-baseline.json');
const SELF_REL = 'scripts/rpc-wire-parity-guard.mjs';

const SCAN_DIRS = ['src/main', 'mobile/src', 'src/shared'];
const EXT_RE = /\.(ts|tsx|mts|cts)$/;
const DOTTED_RE = /^[a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
const EMITTER_RECEIVER_RE = /^(this(\.\w+)*|remote|deps(\.\w+)*)$/;

/** 真实根的方法面地板：解析面塌陷（选错文件 / switch 形状变了）必须红，不能静默绿。 */
const DEFAULT_DESKTOP_METHOD_FLOOR = 100;

/** 手机端事件面里允许「桌面不 push」的中继直发事件（数据，不是第二真源）。 */
const RELAY_ALLOWLIST = [
  { event: 'relay.peerConnected', reason: '中继服务直发手机，不经主进程 remote 层' },
  { event: 'relay.peerGone', reason: '同上' },
];

/** 非 RPC 的 `.call` 数据（反垃圾：条目必须仍命中采集面）。当前为空。 */
const NON_RPC_CALLS = [];

/** 非事件 switch 的 dotted case 数据（反垃圾：条目必须仍命中采集面）。当前为空。 */
const NON_EVENT_CASES = [];

/** W5：桌面已 push 但暂未登记契约的显式例外。默认无例外，且例外必须可追责、会过期。 */
const REMOTE_EVENT_CONTRACT_ALLOWLIST = [];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const RESUME_CONTRACT_HELPERS = [
  'isResumeIgnoredMethod',
  'isResumeStreamFoldedMethod',
  'dedupeKeyForRemoteEvent',
];
const FORBIDDEN_RESUME_SET_NAMES = new Set([
  'IGNORED_BROADCAST_METHODS',
  'STREAM_SUPPRESSED_METHODS',
  'GLOBAL_IDEMPOTENT_METHODS',
]);

// ------------------------------------------------------------------ AST 基础

function scriptKind(rel) {
  return rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function ensureParsed(entry) {
  if (entry.sf) return entry.sf;
  entry.sf = ts.createSourceFile(entry.rel, entry.text, ts.ScriptTarget.Latest, true, scriptKind(entry.rel));
  return entry.sf;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function unwrapExpression(node) {
  let n = node;
  for (;;) {
    if (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
    else return n;
  }
}

function literalString(node) {
  const n = unwrapExpression(node);
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  return null;
}

function siteOf(entry, sf, node) {
  return { file: entry.rel, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
}

function unresolvedSiteOf(entry, sf, node) {
  return {
    ...siteOf(entry, sf, node),
    key: `${entry.rel}:${node.getText(sf).replace(/\s+/g, ' ')}`,
  };
}

function addSite(map, key, site) {
  const list = map.get(key);
  if (list) list.push(site);
  else map.set(key, [site]);
}

function siteLabel(sites) {
  if (!sites?.length) return '';
  const first = sites[0];
  return `${first.file}:${first.line}`;
}

/**
 * 必要子串预筛：只减少 parse 数量，**不参与判据**（AST 才是唯一事实源）。
 *
 * 因此预筛必须是采集面的**超集**：凡可能产出 `.call` / `push*` / `handle` 调用、
 * `case` 子句或 `method ===/!==` 比较（含 `'x' === method` 反写）的写法都必须命中。
 * 旧实现只认 `push(` / `case ` 等紧凑形态，且完全没有 `method ===` —— 只以 method
 * 比较声明事件的手机文件会被整份跳过，`missingEvents` 因此假绿（红队 2026-10-25 复现）。
 * 这里放宽到 `.\s*name`（允许空白/换行）、`\bcase\b`（覆盖 `case'x'` 无空格形态）与
 * 双向 method 比较，跳过的文件数由 summaryLine 自陈，避免再次出现「静默丢文件」。
 */
const PREFILTER_RE =
  /\.\s*(?:call|pushAll|pushTo|push|handle)\b|\bcase\b|\bmethod\s*[!=]=|[!=]==?\s*method\b|TIMEOUT_OVERRIDES|defineRpcRoutes|export const/;

function needsParse(text) {
  return PREFILTER_RE.test(text);
}

function collectSharedImports(sf) {
  const map = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      const local = el.name.text;
      const orig = (el.propertyName ?? el.name).text;
      map.set(local, { module: stmt.moduleSpecifier.text, orig });
    }
  }
  return map;
}

function makeResolver(entry) {
  const sf = ensureParsed(entry);
  if (!entry.imports) entry.imports = collectSharedImports(sf);
  return {
    entry,
    sf,
    imports: entry.imports,
    /** 字符串字面量 / `@shared` 常量 → 值；其余 → null（由调用方决定是否记为 unresolved）。 */
    resolve(node) {
      if (!node) return null;
      const n = unwrapExpression(node);
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
      if (ts.isIdentifier(n)) {
        const imp = entry.imports.get(n.text);
        if (imp && imp.module.startsWith('@shared/')) {
          return entry.constants?.get(imp.orig) ?? null;
        }
      }
      return null;
    },
  };
}

/**
 * 事件名位置上的标识符是否是「所在函数的形参」。
 * 形参 = 动态事件转发（如 ScreencastHub 注入的 `pushTo(connId, method, params)`），
 * 静态不可判定，计数后跳过；其余无法解析的标识符一律 fail-closed，不许静默丢弃
 * （局部字符串常量 `const LOCAL_EVENT = 'e.local'` 正是 W1 要防的漏出口形态）。
 */
function isDynamicEventParameter(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (!ts.isFunctionLike(cur)) continue;
    for (const param of cur.parameters ?? []) {
      if (ts.isIdentifier(param.name) && param.name.text === node.text) return true;
    }
  }
  return false;
}

/**
 * 明确不可能拼出 `x.y` wire 名的值：数字 / 布尔 / null / 正则 / 对象 / 数组 / 函数 / 类。
 * 这些出现在事件位置时静默跳过 —— 否则 `case 1:` / `case true:` 这类非事件 switch
 * 会被当成「无法解析的事件名」假红。
 */
function isNonEventValue(n) {
  return (
    ts.isNumericLiteral(n) ||
    ts.isBigIntLiteral(n) ||
    ts.isRegularExpressionLiteral(n) ||
    ts.isObjectLiteralExpression(n) ||
    ts.isArrayLiteralExpression(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isClassExpression(n) ||
    n.kind === ts.SyntaxKind.TrueKeyword ||
    n.kind === ts.SyntaxKind.FalseKeyword ||
    n.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(n) && ts.isNumericLiteral(n.operand))
  );
}

/**
 * 运行时才能算出的事件名（函数调用 / await / new / 标签模板）：静态不可判定，
 * 由调用方计入 dynamicEventSites 并打印，不静默丢弃（spec §3.1 W1.3「其余 → 不静默丢弃」）。
 */
function isDynamicEventValue(n) {
  return (
    ts.isCallExpression(n) ||
    ts.isNewExpression(n) ||
    ts.isAwaitExpression(n) ||
    ts.isTaggedTemplateExpression(n)
  );
}

/**
 * 事件候选值：字符串字面量 / `@shared` 常量 / 形参动态转发 / 运行时计算。
 * 无法解析的标识符与**其余能拼出 wire 名的表达式**（属性访问 `EVENTS.X`、元素访问
 * `EVENTS['X']`、插值模板 `` `session.${x}` ``、二元/条件表达式等）→ error（由调用方计入
 * structuralErrors，红并点名 file:line）。
 *
 * 为什么不能像旧实现那样「枚举成员等属性访问不是 wire 名字，仍按非事件跳过」：那是
 * 静默丢弃，会把「手机 `case EVENTS.SESSION_UPDATED:` 处理、桌面从不 push」变成假绿
 * （红队 2026-10-25 合成宇宙实测 mobileEvents/desktopEvents/missingEvents/structuralErrors
 * 全空）。只有明确不可能拼出 wire 名的值（数字/布尔/null/正则/对象/数组/函数）与运行时
 * 计算值（调用/await/new/标签模板）保留非 error 出口，且后者必须计数打印。
 */
function resolveEventCandidate(node, resolver) {
  const n = unwrapExpression(node);
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return { value: n.text, error: null, dynamic: false };
  if (ts.isIdentifier(n)) {
    const imp = resolver.entry.imports.get(n.text);
    if (imp && imp.module.startsWith('@shared/')) {
      const value = resolver.entry.constants?.get(imp.orig) ?? null;
      if (value == null) return { value: null, error: `@shared 常量 ${n.text} 无法解析（fail-closed）`, dynamic: false };
      return { value, error: null, dynamic: false };
    }
    if (isDynamicEventParameter(n)) return { value: null, error: null, dynamic: true };
    return {
      value: null,
      error: `事件标识符 ${n.text} 无法解析（非 @shared 常量；局部常量/导入必须显式登记，禁止静默丢弃）`,
      dynamic: false,
    };
  }
  if (isNonEventValue(n)) return { value: null, error: null, dynamic: false };
  if (isDynamicEventValue(n)) return { value: null, error: null, dynamic: true };
  const text = n.getText(resolver.sf);
  const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text;
  return {
    value: null,
    error:
      `事件名表达式 ${shown} 无法静态解析（fail-closed：属性访问/元素访问/插值模板/条件表达式等；` +
      '改用字符串字面量或 @shared 常量；确属动态转发请走形参，由 dynamicEventSites 打印）',
    dynamic: false,
  };
}

function findMethod(sf, name) {
  let found = null;
  walk(sf, (node) => {
    if (found) return;
    if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name) && node.name.text === name) found = node;
  });
  return found;
}

// ------------------------------------------------------------ 常量（@shared）

function collectSharedConstants(entries) {
  const table = new Map();
  for (const entry of entries) {
    if (!entry.rel.startsWith('src/shared/')) continue;
    if (!entry.text.includes('export const')) continue;
    const sf = ensureParsed(entry);
    walk(sf, (node) => {
      if (!ts.isVariableStatement(node)) return;
      if (!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return;
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const value = literalString(decl.initializer);
        if (value != null && !table.has(decl.name.text)) table.set(decl.name.text, value);
      }
    });
  }
  return table;
}

// ------------------------------------------------------- 桌面方法面（RPC）

/**
 * 桌面方法面 = rpcHandler.handle switch 的 case ∪ remoteService.handleClientRpc 中
 * `this.rpc.handle(...)` 之前的 `method === '<literal>'` 特判。
 *
 * 结构变化（找不到 handle / switch / 派发点）一律 fail-closed 红：那说明采集面瞎了，
 * 而不是「没有方法」。
 */
export function collectDesktopMethods(files) {
  const methods = new Map();
  const preHandle = new Map();
  const errors = [];

  const rpcEntry = files.find((f) => f.rel === 'src/main/remote/rpcHandler.ts');
  if (!rpcEntry) {
    errors.push('缺少 src/main/remote/rpcHandler.ts（桌面方法面无法采集）');
  } else {
    const sf = ensureParsed(rpcEntry);
    const resolver = makeResolver(rpcEntry);
    const handle = findMethod(sf, 'handle');
    if (!handle) {
      errors.push(`${rpcEntry.rel} 找不到 handle 方法（采集面 fail-closed）`);
    } else {
      let collectedInHandler = 0;
      const body = handle.body;
      const sw = body && ts.isBlock(body) ? body.statements.find((s) => ts.isSwitchStatement(s)) : null;
      if (sw) {
        for (const clause of sw.caseBlock.clauses) {
          if (!ts.isCaseClause(clause)) continue;
          const value = resolver.resolve(clause.expression);
          if (value == null) {
            errors.push(`${siteLabel([siteOf(rpcEntry, sf, clause)])} 的 case 表达式无法解析（fail-closed）`);
            continue;
          }
          addSite(methods, value, siteOf(rpcEntry, sf, clause));
          collectedInHandler += 1;
        }
      }

      // 路由字典模式采集（defineRpcRoutes({ 'method': handler })）：支持 rpcHandler.ts 本身及
      // 其从 src/main/remote/** 相对导入的分域路由模块。
      const filesByRel = new Map(files.map((f) => [f.rel, f]));
      const visitedRouteFiles = new Set();
      const collectFromRouteObject = (objLit, curEntry, curSf, curResolver) => {
        for (const prop of objLit.properties) {
          if (ts.isSpreadAssignment(prop)) continue;
          if (!ts.isPropertyAssignment(prop) && !ts.isMethodDeclaration(prop)) continue;
          let keyVal = null;
          if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
            keyVal = prop.name.text;
          } else if (ts.isComputedPropertyName(prop.name)) {
            keyVal = curResolver.resolve(prop.name.expression);
            if (keyVal == null) {
              errors.push(`${siteLabel([siteOf(curEntry, curSf, prop.name)])} 的路由键表达式无法解析（fail-closed）`);
              continue;
            }
          }
          if (keyVal != null) {
            addSite(methods, keyVal, siteOf(curEntry, curSf, prop));
            collectedInHandler += 1;
          }
        }
      };
      const scanRouteModule = (curEntry) => {
        if (!curEntry || visitedRouteFiles.has(curEntry.rel)) return;
        visitedRouteFiles.add(curEntry.rel);
        const curSf = ensureParsed(curEntry);
        const curResolver = makeResolver(curEntry);
        walk(curSf, (node) => {
          if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'defineRpcRoutes'
          ) {
            for (const arg of node.arguments) {
              const unwrapped = unwrapExpression(arg);
              if (ts.isObjectLiteralExpression(unwrapped)) {
                collectFromRouteObject(unwrapped, curEntry, curSf, curResolver);
              }
            }
          }
        });
        for (const stmt of curSf.statements) {
          if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
          const spec = stmt.moduleSpecifier.text;
          if (!spec.startsWith('.')) continue;
          const dir = path.posix.dirname(curEntry.rel);
          const normBase = path.posix.normalize(path.posix.join(dir, spec));
          for (const cand of [normBase, `${normBase}.ts`, `${normBase}/index.ts`]) {
            if (cand.startsWith('src/main/remote/') && filesByRel.has(cand)) {
              scanRouteModule(filesByRel.get(cand));
              break;
            }
          }
        }
      };
      scanRouteModule(rpcEntry);

      if (!sw && collectedInHandler === 0) {
        errors.push(`${rpcEntry.rel} 的 handle 方法体内找不到 switch(method) 或路由表注册（采集面 fail-closed）`);
      }
    }
  }

  const svcEntry = files.find((f) => f.rel === 'src/main/remote/remoteService.ts');
  if (!svcEntry) {
    errors.push('缺少 src/main/remote/remoteService.ts（pre-handle 特判无法采集）');
  } else {
    const sf = ensureParsed(svcEntry);
    const resolver = makeResolver(svcEntry);
    const fn = findMethod(sf, 'handleClientRpc');
    if (!fn) {
      errors.push(`${svcEntry.rel} 找不到 handleClientRpc 方法（采集面 fail-closed）`);
    } else {
      let dispatch = null;
      walk(fn, (node) => {
        if (dispatch) return;
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const callee = node.expression;
        if (callee.name.text !== 'handle') return;
        const receiver = callee.expression;
        const isThisRpc =
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === 'rpc' &&
          (ts.isThis(receiver.expression) || (ts.isIdentifier(receiver.expression) && receiver.expression.text === 'this'));
        if (isThisRpc) dispatch = node;
      });
      if (!dispatch) {
        errors.push(`${svcEntry.rel} 的 handleClientRpc 内找不到 this.rpc.handle(...) 派发点（采集面 fail-closed）`);
      } else {
        const dispatchPos = dispatch.getStart(sf);
        walk(fn, (node) => {
          if (!ts.isBinaryExpression(node)) return;
          if (node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return;
          if (node.getStart(sf) >= dispatchPos) return;
          let other = null;
          if (ts.isIdentifier(node.left) && node.left.text === 'method') other = node.right;
          else if (ts.isIdentifier(node.right) && node.right.text === 'method') other = node.left;
          if (!other) return;
          const value = resolver.resolve(other);
          if (value == null) return;
          addSite(preHandle, value, siteOf(svcEntry, sf, node));
        });
      }
    }
  }

  return { methods, preHandle, errors };
}

// ------------------------------------------------------- 手机调用面（RPC）

export function collectMobileCalls(files) {
  const calls = new Map();
  const unresolved = [];
  const errors = [];
  const rawCalls = [];
  let siteCount = 0;
  let prefilterSkipped = 0;

  for (const entry of files) {
    if (!entry.rel.startsWith('mobile/src/')) continue;
    if (!needsParse(entry.text)) {
      prefilterSkipped += 1;
      continue;
    }
    const sf = ensureParsed(entry);
    const resolver = makeResolver(entry);
    walk(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'call') return;
      siteCount += 1;
      const site = siteOf(entry, sf, node);
      const first = node.arguments[0];
      const value = first ? resolver.resolve(first) : null;
      if (value == null) {
        unresolved.push(unresolvedSiteOf(entry, sf, node));
        rawCalls.push({ ...site, token: null });
      } else {
        addSite(calls, value, site);
        rawCalls.push({ ...site, token: value });
      }
    });
  }

  return { calls, unresolved, errors, rawCalls, siteCount, prefilterSkipped };
}

// --------------------------------------------------------- 桌面事件面（push）

/**
 * 只扫 `src/main/remote/**` 与 `src/main/index.ts`。未来事件若从别的模块推送，
 * 门禁会把它当「桌面缺失」→ 红（fail-closed 方向正确），提示更新事件面。
 */
export function collectDesktopEvents(files) {
  const events = new Map();
  const dynamicEvents = [];
  const errors = [];
  let scanned = 0;
  let skipped = 0;
  let prefilterSkipped = 0;

  for (const entry of files) {
    const inSurface = entry.rel.startsWith('src/main/remote/') || entry.rel === 'src/main/index.ts';
    if (!inSurface) {
      skipped += 1;
      continue;
    }
    if (!needsParse(entry.text)) {
      prefilterSkipped += 1;
      scanned += 1;
      continue;
    }
    scanned += 1;
    const sf = ensureParsed(entry);
    const resolver = makeResolver(entry);
    walk(sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const callee = node.expression;
      const name = callee.name.text;
      if (name !== 'push' && name !== 'pushAll' && name !== 'pushTo') return;
      const receiver = callee.expression.getText(sf);
      if (!EMITTER_RECEIVER_RE.test(receiver)) return;
      // 事件名位置：push/pushAll 首参；pushTo 首参是 connId，事件在第二参。
      const arg = node.arguments[name === 'pushTo' ? 1 : 0];
      if (!arg) return;
      const site = siteOf(entry, sf, node);
      const candidate = resolveEventCandidate(arg, resolver);
      if (candidate.error) {
        errors.push(`${siteLabel([site])} ${candidate.error}`);
        return;
      }
      if (candidate.dynamic) {
        dynamicEvents.push(site);
        return;
      }
      if (candidate.value != null && DOTTED_RE.test(candidate.value)) addSite(events, candidate.value, site);
    });
  }

  return { events, dynamicEvents, errors, scanned, skipped, prefilterSkipped };
}

// --------------------------------------------------------- 手机事件面

export function collectMobileEvents(files) {
  const events = new Map();
  const dynamicEvents = [];
  const methodComparisons = [];
  const errors = [];
  const rawCaseValues = new Set();
  let prefilterSkipped = 0;

  for (const entry of files) {
    if (!entry.rel.startsWith('mobile/src/')) continue;
    if (!needsParse(entry.text)) {
      prefilterSkipped += 1;
      continue;
    }
    const sf = ensureParsed(entry);
    const resolver = makeResolver(entry);
    walk(sf, (node) => {
      if (ts.isCaseClause(node)) {
        const candidate = resolveEventCandidate(node.expression, resolver);
        if (candidate.error) {
          errors.push(`${siteLabel([siteOf(entry, sf, node)])} ${candidate.error}`);
          return;
        }
        if (candidate.dynamic) {
          dynamicEvents.push(siteOf(entry, sf, node));
          return;
        }
        if (candidate.value == null) return;
        rawCaseValues.add(candidate.value);
        if (DOTTED_RE.test(candidate.value)) addSite(events, candidate.value, siteOf(entry, sf, node));
        return;
      }
      if (!ts.isBinaryExpression(node)) return;
      const op = node.operatorToken.kind;
      if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return;
      let other = null;
      if (ts.isIdentifier(node.left) && node.left.text === 'method') other = node.right;
      else if (ts.isIdentifier(node.right) && node.right.text === 'method') other = node.left;
      if (!other) return;
      const candidate = resolveEventCandidate(other, resolver);
      if (candidate.error) {
        errors.push(`${siteLabel([siteOf(entry, sf, node)])} ${candidate.error}`);
        return;
      }
      if (candidate.dynamic) {
        dynamicEvents.push(siteOf(entry, sf, node));
        return;
      }
      if (candidate.value == null || !DOTTED_RE.test(candidate.value)) return;
      const site = siteOf(entry, sf, node);
      addSite(events, candidate.value, site);
      methodComparisons.push({ ...site, event: candidate.value });
    });
  }

  return { events, dynamicEvents, methodComparisons, errors, rawCaseValues, prefilterSkipped };
}

// ------------------------------------------------ W5：REMOTE_EVENT_CONTRACTS

function staticPropertyName(name, resolver) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return resolver.resolve(name.expression);
  return null;
}

/** 只抽 REMOTE_EVENT_CONTRACTS 的直接属性；replay/sync 的嵌套键绝不混入事件面。 */
export function collectRemoteEventContracts(files) {
  const contracts = new Map();
  const errors = [];
  const entry = files.find((f) => f.rel === 'src/shared/remoteEventContracts.ts');
  if (!entry) {
    return { contracts, errors: ['缺少 src/shared/remoteEventContracts.ts（W5 契约注册表无法采集）'] };
  }

  const sf = ensureParsed(entry);
  const resolver = makeResolver(entry);
  const declarations = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if (!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === 'REMOTE_EVENT_CONTRACTS') declarations.push(decl);
    }
  }
  if (declarations.length !== 1) {
    errors.push(
      `${entry.rel} 的 export const REMOTE_EVENT_CONTRACTS 声明应恰好 1 个，实际 ${declarations.length} 个（W5 fail-closed）`,
    );
    return { contracts, errors };
  }

  const declaration = declarations[0];
  const initializer = declaration.initializer && unwrapExpression(declaration.initializer);
  if (!initializer || !ts.isObjectLiteralExpression(initializer)) {
    errors.push(`${entry.rel} 的 REMOTE_EVENT_CONTRACTS 必须是对象字面量（W5 fail-closed）`);
    return { contracts, errors };
  }

  for (const prop of initializer.properties) {
    const site = siteOf(entry, sf, prop);
    if (!ts.isPropertyAssignment(prop)) {
      errors.push(`${siteLabel([site])} REMOTE_EVENT_CONTRACTS 含非属性赋值条目（W5 无法确定事件契约）`);
      continue;
    }
    const key = staticPropertyName(prop.name, resolver);
    if (key == null || !DOTTED_RE.test(key)) {
      errors.push(`${siteLabel([site])} REMOTE_EVENT_CONTRACTS 事件键无法静态解析或不是 dotted 名称`);
      continue;
    }
    if (contracts.has(key)) {
      errors.push(`${siteLabel([site])} REMOTE_EVENT_CONTRACTS 重复登记 ${key}`);
      continue;
    }

    const value = unwrapExpression(prop.initializer);
    let consumer = null;
    if (!ts.isObjectLiteralExpression(value)) {
      errors.push(`${siteLabel([site])} 契约 ${key} 的值必须是对象字面量`);
    } else {
      const fields = new Map();
      for (const field of value.properties) {
        const name = staticPropertyName(field.name, resolver);
        if (name == null) continue;
        if (fields.has(name)) errors.push(`${siteLabel([siteOf(entry, sf, field)])} 契约 ${key} 重复声明 ${name}`);
        else fields.set(name, field);
      }
      for (const required of ['delivery', 'payloadKind', 'consumer', 'replay', 'backpressure', 'maxPayloadTier']) {
        if (!fields.has(required)) {
          errors.push(`${siteLabel([site])} 契约 ${key} 缺少必填字段 ${required}`);
        }
      }
      const consumerProp = fields.get('consumer');
      if (consumerProp) {
        if (!ts.isPropertyAssignment(consumerProp)) {
          errors.push(`${siteLabel([siteOf(entry, sf, consumerProp)])} 契约 ${key} 的 consumer 必须是字符串字面量`);
        } else {
          consumer = literalString(consumerProp.initializer);
          if (!['store', 'overlay', 'client-lifecycle'].includes(consumer)) {
            errors.push(`${siteLabel([siteOf(entry, sf, consumerProp)])} 契约 ${key} 的 consumer 无法静态解析或取值无效`);
            consumer = null;
          }
        }
      }
    }
    contracts.set(key, { site, consumer });
  }
  return { contracts, errors };
}

function validateEventContractAllowlist(allowlist, now) {
  const problems = [];
  const allowedEvents = new Set();
  if (!Array.isArray(allowlist)) {
    return { problems: ['REMOTE_EVENT_CONTRACT_ALLOWLIST 必须是数组（契约 205 fail-closed）'], allowedEvents };
  }
  for (const [index, item] of allowlist.entries()) {
    const event = item && typeof item.event === 'string' ? item.event : '';
    const label = event || `#${index + 1}`;
    let valid = Boolean(event && DOTTED_RE.test(event));
    if (!valid) problems.push(`W5 允许清单 ${label} 缺少有效 dotted event`);
    for (const field of ['reason', 'owner']) {
      if (typeof item?.[field] !== 'string' || !item[field].trim()) {
        problems.push(`W5 允许清单 ${label} 缺少有效 ${field}（契约 205 反垃圾）`);
        valid = false;
      }
    }
    const expiresAt = item?.expiresAt;
    const expiry = typeof expiresAt === 'string' && ISO_DATE_RE.test(expiresAt) ? Date.parse(expiresAt) : NaN;
    if (!Number.isFinite(expiry)) {
      problems.push(`W5 允许清单 ${label} 的 expiresAt 不是有效 ISO 日期`);
      valid = false;
    } else if (expiry <= now) {
      problems.push(`W5 允许清单 ${label} 已过期（expiresAt ${expiresAt}）`);
      valid = false;
    }
    if (allowedEvents.has(event)) {
      problems.push(`W5 允许清单 ${label} 重复登记`);
      valid = false;
    }
    if (valid) allowedEvents.add(event);
  }
  return { problems, allowedEvents };
}

function validateRemoteEventContracts({ contracts, desktopEvents, mobileEvents, allowlist, now }) {
  const allowlistResult = validateEventContractAllowlist(allowlist, now);
  const unregisteredDesktopEvents = [...desktopEvents.keys()]
    .filter((event) => !contracts.has(event) && !allowlistResult.allowedEvents.has(event))
    .sort();
  const staleContractEvents = [...contracts.keys()].filter((event) => !desktopEvents.has(event)).sort();
  const consumerMismatches = [...contracts.entries()]
    .filter(
      ([event, contract]) =>
        contract.consumer === 'store' && desktopEvents.has(event) && !mobileEvents.has(event),
    )
    .map(([event]) => event)
    .sort();
  const problems = [
    ...allowlistResult.problems,
    ...unregisteredDesktopEvents.map(
      (event) => `桌面 push ${event} 未登记 REMOTE_EVENT_CONTRACTS，且无有效 W5 允许清单条目`,
    ),
    ...staleContractEvents.map((event) => `REMOTE_EVENT_CONTRACTS 含幽灵/陈旧事件 ${event}（桌面未 push）`),
    ...consumerMismatches.map(
      (event) => `契约 ${event} consumer=store 但手机无事件处理；desktop-only 事件应对齐 overlay/client-lifecycle`,
    ),
  ];
  return {
    problems,
    allowlistProblems: allowlistResult.problems,
    unregisteredDesktopEvents,
    staleContractEvents,
    consumerMismatches,
  };
}

// ------------------------------------------------ W6：RemoteSessionResume 单一真源

function isMethodDiscriminant(node) {
  const n = unwrapExpression(node);
  return (
    (ts.isIdentifier(n) && n.text === 'method') ||
    (ts.isPropertyAccessExpression(n) && n.name.text === 'method')
  );
}

function comparedEventLiteral(node) {
  if (!ts.isBinaryExpression(node)) return null;
  const op = node.operatorToken.kind;
  if (
    op !== ts.SyntaxKind.EqualsEqualsToken &&
    op !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    op !== ts.SyntaxKind.ExclamationEqualsToken &&
    op !== ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return null;
  }
  if (isMethodDiscriminant(node.left)) return literalString(node.right);
  if (isMethodDiscriminant(node.right)) return literalString(node.left);
  return null;
}

function ifChainEventLiterals(ifStatement) {
  const events = new Set();
  let current = ifStatement;
  while (current) {
    walk(current.expression, (node) => {
      const event = comparedEventLiteral(node);
      if (event && DOTTED_RE.test(event)) events.add(event);
    });
    current = current.elseStatement && ts.isIfStatement(current.elseStatement) ? current.elseStatement : null;
  }
  return events;
}

export function checkRemoteSessionResume(files) {
  const problems = [];
  const helpersUsed = new Set();
  const entry = files.find((f) => f.rel === 'src/main/remote/remoteSessionResume.ts');
  if (!entry) {
    return { problems: ['缺少 src/main/remote/remoteSessionResume.ts（W6 无法核验单一真源消费）'], helpersUsed };
  }
  const sf = ensureParsed(entry);
  const helperImports = new Map();
  const namespaceImports = new Set();
  let contractImport = false;

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text !== '@shared/remoteEventContracts') continue;
    contractImport = true;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) {
      namespaceImports.add(clause.namedBindings.name.text);
      continue;
    }
    for (const element of clause.namedBindings.elements) {
      if (element.isTypeOnly) continue;
      const orig = (element.propertyName ?? element.name).text;
      if (RESUME_CONTRACT_HELPERS.includes(orig)) helperImports.set(orig, element.name.text);
    }
  }
  if (!contractImport) problems.push('RemoteSessionResume 必须 import @shared/remoteEventContracts（W6）');

  walk(sf, (node) => {
    if (ts.isCallExpression(node)) {
      for (const orig of RESUME_CONTRACT_HELPERS) {
        const local = helperImports.get(orig);
        const callee = node.expression;
        if (local && ts.isIdentifier(callee) && callee.text === local) helpersUsed.add(orig);
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          namespaceImports.has(callee.expression.text) &&
          callee.name.text === orig
        ) {
          helpersUsed.add(orig);
        }
      }
      return;
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Set') {
      if (node.arguments?.length === 1) {
        const arg = unwrapExpression(node.arguments[0]);
        if (ts.isArrayLiteralExpression(arg)) {
          const events = new Set(arg.elements.map(literalString).filter((event) => event && DOTTED_RE.test(event)));
          if (events.size >= 2) {
            problems.push(`${siteLabel([siteOf(entry, sf, node)])} W6 禁止本地硬编码多事件 Set（${events.size} 个事件）`);
          }
        }
      }
      return;
    }

    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
      ts.isIdentifier(node.name)
    ) {
      const initializer = node.initializer && unwrapExpression(node.initializer);
      const isNewSet =
        initializer && ts.isNewExpression(initializer) && ts.isIdentifier(initializer.expression) && initializer.expression.text === 'Set';
      const isSetType =
        !ts.isPropertyAssignment(node) &&
        node.type &&
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === 'Set';
      if (FORBIDDEN_RESUME_SET_NAMES.has(node.name.text) && (isNewSet || isSetType)) {
        problems.push(`${siteLabel([siteOf(entry, sf, node)])} W6 禁止本地事件分类 Set ${node.name.text}`);
      }
      return;
    }

    if (ts.isSwitchStatement(node) && isMethodDiscriminant(node.expression)) {
      const events = new Set();
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const event = literalString(clause.expression);
        if (event && DOTTED_RE.test(event)) events.add(event);
      }
      if (events.size >= 3) {
        problems.push(`${siteLabel([siteOf(entry, sf, node)])} W6 禁止本地多事件 switch（${events.size} 个事件）`);
      }
      return;
    }

    if (ts.isIfStatement(node)) {
      const parent = node.parent;
      if (ts.isIfStatement(parent) && parent.elseStatement === node) return;
      const events = ifChainEventLiterals(node);
      if (events.size >= 3) {
        problems.push(`${siteLabel([siteOf(entry, sf, node)])} W6 禁止本地多事件 if-chain（${events.size} 个事件）`);
      }
    }
  });

  for (const helper of RESUME_CONTRACT_HELPERS) {
    if (!helperImports.has(helper) && namespaceImports.size === 0) {
      problems.push(`RemoteSessionResume 必须从 @shared/remoteEventContracts import ${helper}（W6）`);
    }
    if (!helpersUsed.has(helper)) problems.push(`RemoteSessionResume 必须实际调用契约 helper ${helper}（W6）`);
  }
  return { problems, helpersUsed };
}

// ----------------------------------------------------- TIMEOUT_OVERRIDES

export function collectTimeoutOverrideKeys(files) {
  const errors = [];
  const keys = [];
  const entry = files.find((f) => f.rel === 'mobile/src/rpc/client.ts');
  if (!entry) {
    errors.push('缺少 mobile/src/rpc/client.ts（TIMEOUT_OVERRIDES 无法采集）');
    return { keys, errors };
  }
  const sf = ensureParsed(entry);
  let objectLiteral = null;
  walk(sf, (node) => {
    if (objectLiteral) return;
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== 'TIMEOUT_OVERRIDES') return;
    const init = node.initializer && unwrapExpression(node.initializer);
    if (init && ts.isObjectLiteralExpression(init)) objectLiteral = init;
  });
  if (!objectLiteral) {
    errors.push(`${entry.rel} 找不到 TIMEOUT_OVERRIDES 对象字面量（采集面 fail-closed）`);
    return { keys, errors };
  }
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) keys.push(name.text);
      else errors.push(`${siteLabel([siteOf(entry, sf, prop)])} TIMEOUT_OVERRIDES 键无法解析（fail-closed）`);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      errors.push(`${siteLabel([siteOf(entry, sf, prop)])} TIMEOUT_OVERRIDES 含简写属性（无法确定键）`);
    }
  }
  return { keys, errors };
}

// --------------------------------------------------------------- 文件宇宙

function isExcludedFile(rel) {
  if (!EXT_RE.test(rel)) return true;
  if (/\.d\.(ts|mts|cts)$/.test(rel)) return true;
  if (/\.(test|spec)\./.test(rel)) return true;
  if (/(^|\/)(__fixtures__|fixtures|node_modules|dist|out|\.git)\//.test(rel)) return true;
  return false;
}

function walkDir(root, relDir, out, onTestSkipped) {
  const abs = path.join(root, relDir);
  let dirents;
  try {
    dirents = readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const rel = `${relDir}/${dirent.name}`;
    if (dirent.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git', '__fixtures__'].includes(dirent.name)) continue;
      walkDir(root, rel, out, onTestSkipped);
      continue;
    }
    if (!EXT_RE.test(dirent.name)) continue;
    if (/\.(test|spec)\./.test(rel)) {
      onTestSkipped();
      continue;
    }
    if (isExcludedFile(rel)) continue;
    out.push({ rel, text: readFileSync(path.join(root, rel), 'utf8') });
  }
}

function collectUniverse(root) {
  const entries = [];
  let testsSkipped = 0;
  for (const dir of SCAN_DIRS) walkDir(root, dir, entries, () => (testsSkipped += 1));
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  return { entries, testsSkipped };
}

// --------------------------------------------------------------- 分析

/**
 * 纯静态分析。`options.floor` 只给自检夹具降地板（合成宇宙 < 100 条方法），
 * 真实根永远用 DEFAULT_DESKTOP_METHOD_FLOOR。
 */
export function analyzeRpcWire(root, options = {}) {
  const floor = options.floor ?? DEFAULT_DESKTOP_METHOD_FLOOR;
  const { entries, testsSkipped } = collectUniverse(root);
  const constants = collectSharedConstants(entries);
  for (const entry of entries) entry.constants = constants;

  const desktop = collectDesktopMethods(entries);
  const mobile = collectMobileCalls(entries);
  const mainEntries = entries.filter((e) => e.rel.startsWith('src/main/'));
  const desktopEventResult = collectDesktopEvents(mainEntries);
  const mobileEventResult = collectMobileEvents(entries);
  const contractResult = collectRemoteEventContracts(entries);
  const resumeResult = checkRemoteSessionResume(entries);
  const timeout = collectTimeoutOverrideKeys(entries);

  const structuralErrors = [
    ...desktop.errors,
    ...mobile.errors,
    ...desktopEventResult.errors,
    ...mobileEventResult.errors,
    ...timeout.errors,
  ];

  const desktopMethods = new Set([...desktop.methods.keys(), ...desktop.preHandle.keys()]);
  const desktopEvents = desktopEventResult.events;
  const mobileEvents = mobileEventResult.events;
  const contractValidation = validateRemoteEventContracts({
    contracts: contractResult.contracts,
    desktopEvents,
    mobileEvents,
    allowlist: options.eventContractAllowlist ?? REMOTE_EVENT_CONTRACT_ALLOWLIST,
    now: options.now ?? Date.now(),
  });
  const eventContractProblems = [
    ...contractResult.errors,
    ...contractValidation.problems,
    ...channelPerfOverrideProblems(root, { rpc: desktopMethods }),
  ];
  const resumeProblems = resumeResult.problems;
  const relayEvents = new Set(RELAY_ALLOWLIST.map((e) => e.event));

  const mobileEventNames = [...mobileEvents.keys()];
  const mobileEventsAsserted = mobileEventNames.filter((name) => !relayEvents.has(name));
  const missingMethods = [...mobile.calls.keys()].filter((m) => !desktopMethods.has(m)).sort();
  const missingEvents = mobileEventNames.filter((e) => !desktopEvents.has(e) && !relayEvents.has(e)).sort();
  const staleTimeoutKeys = timeout.keys.filter((k) => !desktopMethods.has(k)).sort();
  const desktopOnlyMethods = [...desktopMethods].filter((m) => !mobile.calls.has(m)).sort();
  const desktopOnlyEvents = [...desktopEvents.keys()].filter((e) => !mobileEvents.has(e)).sort();

  const floorProblems =
    desktopMethods.size < floor ? [`desktop methods ${desktopMethods.size} < floor ${floor}（解析面塌陷）`] : [];

  let relaySource = options.relaySource;
  if (relaySource === undefined) {
    const relayPath = path.join(root, 'resources', 'relay-server', 'relay.js');
    relaySource = existsSync(relayPath) ? readFileSync(relayPath, 'utf8') : null;
  }
  const relayProblems = validateAllowlists(
    { mobileEvents, desktopEvents },
    relaySource,
  );

  const nonRpcProblems = NON_RPC_CALLS.filter(
    (item) => !mobile.rawCalls.some((call) => call.file === item.file && call.token === item.token),
  ).map((item) => `NON_RPC_CALLS 条目已失效（${item.file} ${item.token}）：${item.reason}`);
  const nonEventProblems = NON_EVENT_CASES.filter(
    (item) => !mobileEventResult.rawCaseValues.has(item.token),
  ).map((item) => `NON_EVENT_CASES 条目已失效（${item.file} ${item.token}）：${item.reason}`);

  const counts = {
    desktopMethods: desktopMethods.size,
    desktopEvents: desktopEvents.size,
    mobileMethods: mobile.calls.size,
    mobileEventsAsserted: mobileEventsAsserted.length,
    unresolvedCalls: mobile.unresolved.length,
    staleTimeoutKeys: staleTimeoutKeys.length,
    mobileCallSites: mobile.siteCount,
    eventContracts: contractResult.contracts.size,
    eventContractProblems: eventContractProblems.length,
    resumeProblems: resumeProblems.length,
  };

  return {
    root,
    counts,
    rpcHandlerCaseCount: desktop.methods.size,
    preHandleCount: desktop.preHandle.size,
    desktopMethods,
    mobileCalls: mobile.calls,
    desktopEvents,
    mobileEvents,
    eventContracts: contractResult.contracts,
    eventContractProblems,
    eventContractAllowlistProblems: contractValidation.allowlistProblems,
    unregisteredDesktopEvents: contractValidation.unregisteredDesktopEvents,
    staleContractEvents: contractValidation.staleContractEvents,
    consumerMismatches: contractValidation.consumerMismatches,
    resumeProblems,
    resumeHelpersUsed: resumeResult.helpersUsed,
    mobileEventsAsserted,
    methodComparisons: mobileEventResult.methodComparisons,
    dynamicEventSites: [...desktopEventResult.dynamicEvents, ...mobileEventResult.dynamicEvents],
    relayCount: mobileEventNames.filter((name) => relayEvents.has(name)).length,
    timeoutKeys: timeout.keys,
    unresolved: mobile.unresolved,
    missingMethods,
    missingEvents,
    staleTimeoutKeys,
    desktopOnlyMethods,
    desktopOnlyEvents,
    structuralErrors,
    floorProblems,
    relayProblems,
    nonRpcProblems,
    nonEventProblems,
    scannedFiles: entries.length,
    parsedFiles: entries.filter((e) => e.sf).length,
    testsSkipped,
    nonEmitterSkipped: desktopEventResult.skipped,
    // 预筛只用于减少 parse；跳过的文件数必须自陈（契约 205③），否则「静默丢文件」不可见。
    // mobile calls / events 共用同一预筛，计数取其一；desktop 只统计事件面内的文件。
    prefilterSkipped: mobile.prefilterSkipped + desktopEventResult.prefilterSkipped,
    prefilterSkippedMobile: mobile.prefilterSkipped,
    prefilterSkippedDesktopEvents: desktopEventResult.prefilterSkipped,
    floor,
  };
}

// --------------------------------------------------------------- 允许清单

/**
 * 三条反垃圾断言（契约 205②）：
 *   1. 条目必须仍出现在手机事件面（手机还在处理）
 *   2. 条目必须仍出现在中继源码（中继还在发）
 *   3. 条目不得出现在桌面事件面（若桌面也开始 push，允许清单过期，应删）
 */
export function validateAllowlists(analysis, relaySource) {
  const problems = [];
  for (const entry of RELAY_ALLOWLIST) {
    if (!analysis.mobileEvents.has(entry.event)) {
      problems.push(`允许清单 ${entry.event} 已不在手机事件面（手机不再处理）：${entry.reason}`);
    }
    if (relaySource == null) {
      problems.push(`中继源码缺失，无法验证允许清单 ${entry.event}（fail-closed）`);
    } else if (!relaySource.includes(`'${entry.event}'`) && !relaySource.includes(`"${entry.event}"`)) {
      problems.push(`允许清单 ${entry.event} 已不在中继源码（中继不再发）：${entry.reason}`);
    }
    if (analysis.desktopEvents.has(entry.event)) {
      problems.push(`允许清单 ${entry.event} 已出现在桌面事件面（桌面也开始 push），应删除该条目：${entry.reason}`);
    }
  }
  return problems;
}

// --------------------------------------------------------------- 基线与判据

function baselineIdentities(baseline, listKey, countKey) {
  const values = baseline?.[listKey];
  if (Array.isArray(values)) return { set: new Set(values), known: true };
  return { set: new Set(), known: (baseline?.[countKey] ?? 0) === 0 };
}

function unresolvedIdentity(site) {
  return site.key ?? `${site.file}:${site.line}`;
}

export function diffBaseline(current, baseline) {
  const currentCounts = current.counts ?? current;
  const metrics = ['desktopMethods', 'desktopEvents', 'mobileMethods', 'mobileEventsAsserted'];
  const shrunk = [];
  const grown = [];
  for (const key of metrics) {
    const c = currentCounts[key] ?? 0;
    const b = baseline?.[key] ?? 0;
    if (c < b) shrunk.push(`${key} ${c} < ${b}`);
    else if (c > b) grown.push(`${key} ${c} > ${b}`);
  }
  const baselineMissingMethods = new Set(baseline?.missingMethods ?? []);
  const baselineMissingEvents = new Set(baseline?.missingEvents ?? []);
  const missingMethods = (current.missingMethods ?? []).filter((m) => !baselineMissingMethods.has(m));
  const missingEvents = (current.missingEvents ?? []).filter((e) => !baselineMissingEvents.has(e));
  const unresolvedDelta = (currentCounts.unresolvedCalls ?? 0) - (baseline?.unresolvedCalls ?? 0);
  const staleTimeoutDelta = (currentCounts.staleTimeoutKeys ?? 0) - (baseline?.staleTimeoutKeys ?? 0);
  const baselineUnresolved = baselineIdentities(baseline, 'unresolvedCallKeys', 'unresolvedCalls');
  const baselineStale = baselineIdentities(baseline, 'staleTimeoutKeyNames', 'staleTimeoutKeys');
  const addedUnresolved = (current.unresolved ?? []).filter((site) => !baselineUnresolved.set.has(unresolvedIdentity(site)));
  const addedStaleTimeoutKeys = (current.staleTimeoutKeys ?? []).filter((key) => !baselineStale.set.has(key));
  return {
    shrunk,
    grown,
    missingMethods,
    missingEvents,
    unresolvedDelta,
    staleTimeoutDelta,
    addedUnresolved,
    addedStaleTimeoutKeys,
    unresolvedIdentityMissing: !baselineUnresolved.known && (current.unresolved ?? []).length > 0,
    staleTimeoutIdentityMissing: !baselineStale.known && (current.staleTimeoutKeys ?? []).length > 0,
  };
}

function missingSite(analysis, kind, name) {
  const map = kind === 'method' ? analysis.mobileCalls : analysis.mobileEvents;
  return siteLabel(map.get(name));
}

function evaluateAnalysis(analysis, baseline, meta = {}) {
  const failures = [];
  const delta =
    baseline && !meta.baselineMissing && !meta.baselineError ? diffBaseline(analysis, baseline) : null;
  if (meta.baselineMissing) {
    failures.push({
      title: 'baseline missing',
      details: ['scripts/rpc-wire-baseline.json 不存在；先跑 --update-baseline --reason "初始基线"'],
    });
  }
  if (meta.baselineError) {
    failures.push({ title: 'baseline unreadable', details: [meta.baselineError] });
  }
  if (analysis.structuralErrors.length) {
    failures.push({ title: `structure errors (${analysis.structuralErrors.length})`, details: analysis.structuralErrors });
  }
  if (analysis.floorProblems.length) {
    failures.push({ title: `floor (${analysis.floorProblems.length})`, details: analysis.floorProblems });
  }
  if (analysis.relayProblems.length) {
    failures.push({ title: `relay allowlist (${analysis.relayProblems.length})`, details: analysis.relayProblems });
  }
  const eventContractProblems = analysis.eventContractProblems ?? [];
  if (eventContractProblems.length) {
    failures.push({ title: `event contracts W5 (${eventContractProblems.length})`, details: eventContractProblems });
  }
  const resumeProblems = analysis.resumeProblems ?? [];
  if (resumeProblems.length) {
    failures.push({ title: `remote session resume W6 (${resumeProblems.length})`, details: resumeProblems });
  }
  if (analysis.missingMethods.length) {
    failures.push({
      title: `missing methods (${analysis.missingMethods.length})`,
      details: analysis.missingMethods.map((m) => `${m}  ${missingSite(analysis, 'method', m)}`),
    });
  }
  if (analysis.missingEvents.length) {
    failures.push({
      title: `missing events (${analysis.missingEvents.length})`,
      details: analysis.missingEvents.map((e) => `${e}  ${missingSite(analysis, 'event', e)}`),
    });
  }
  // 棘轮按稳定身份判定新增债务：修一条、新增另一条即使数量不变也必须红；
  // 旧基线有非零计数但无身份清单时 fail-closed，要求先用当前真实条目补齐身份。
  const staleTimeoutFailures = !delta ? analysis.staleTimeoutKeys : delta.addedStaleTimeoutKeys;
  if (staleTimeoutFailures.length || delta?.staleTimeoutIdentityMissing || (delta && delta.staleTimeoutDelta > 0)) {
    failures.push({
      title: `stale timeout keys (${staleTimeoutFailures.length})`,
      details: [
        ...staleTimeoutFailures.map((k) => `${k}  （TIMEOUT_OVERRIDES 陈旧键，桌面无此方法）`),
        ...(delta?.staleTimeoutIdentityMissing ? ['旧基线缺少 staleTimeoutKeyNames，需更新为带身份清单的基线'] : []),
      ],
    });
  }
  const unresolvedFailures = !delta ? analysis.unresolved : delta.addedUnresolved;
  if (unresolvedFailures.length || delta?.unresolvedIdentityMissing || (delta && delta.unresolvedDelta > 0)) {
    failures.push({
      title: `unresolved calls (${unresolvedFailures.length})`,
      details: [
        ...unresolvedFailures.map((s) => `${s.file}:${s.line}  unresolved identifier`),
        ...(delta?.unresolvedIdentityMissing ? ['旧基线缺少 unresolvedCallKeys，需更新为带身份清单的基线'] : []),
      ],
    });
  }
  if (analysis.nonRpcProblems.length) {
    failures.push({ title: `NON_RPC_CALLS (${analysis.nonRpcProblems.length})`, details: analysis.nonRpcProblems });
  }
  if (analysis.nonEventProblems.length) {
    failures.push({ title: `NON_EVENT_CASES (${analysis.nonEventProblems.length})`, details: analysis.nonEventProblems });
  }
  if (baseline && !meta.baselineMissing && !meta.baselineError) {
    if (delta.shrunk.length) {
      failures.push({ title: 'baseline floor shrunk', details: delta.shrunk });
    }
    if ((baseline.missingMethods?.length ?? 0) > 0 || (baseline.missingEvents?.length ?? 0) > 0) {
      failures.push({
        title: 'baseline records missing names',
        details: [...(baseline.missingMethods ?? []), ...(baseline.missingEvents ?? [])],
      });
    }
  }
  return failures;
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) return { missing: true, data: null, error: null };
  try {
    return { missing: false, data: JSON.parse(readFileSync(baselinePath, 'utf8')), error: null };
  } catch (err) {
    return { missing: false, data: null, error: `基线文件无法解析：${err.message}` };
  }
}

function buildBaseline(analysis, history) {
  return {
    desktopMethods: analysis.counts.desktopMethods,
    desktopEvents: analysis.counts.desktopEvents,
    mobileMethods: analysis.counts.mobileMethods,
    mobileEventsAsserted: analysis.counts.mobileEventsAsserted,
    unresolvedCalls: analysis.counts.unresolvedCalls,
    staleTimeoutKeys: analysis.counts.staleTimeoutKeys,
    unresolvedCallKeys: analysis.unresolved.map(unresolvedIdentity).sort(),
    staleTimeoutKeyNames: [...analysis.staleTimeoutKeys].sort(),
    missingMethods: [],
    missingEvents: [],
    history,
  };
}

function localDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// --------------------------------------------------------------- 输出

const fmtNum = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function summaryLine(analysis) {
  const c = analysis.counts;
  const dottedCalls = [...analysis.mobileCalls.keys()].filter((m) => DOTTED_RE.test(m)).length;
  const otherCalls = c.mobileMethods - dottedCalls;
  const desktopOnlyEventSuffix = analysis.desktopOnlyEvents.length
    ? ` (${analysis.desktopOnlyEvents.slice(0, 3).join(', ')}${analysis.desktopOnlyEvents.length > 3 ? ', …' : ''})`
    : '';
  return (
    `desktop methods ${c.desktopMethods} (rpcHandler ${analysis.rpcHandlerCaseCount} + pre-handle ${analysis.preHandleCount})` +
    ` | mobile calls ${c.mobileMethods} (${dottedCalls} dotted + ${otherCalls} other) / ${c.mobileCallSites} sites` +
    ` | events desktop ${c.desktopEvents} / mobile ${c.mobileEventsAsserted} asserted (+${analysis.relayCount} relay)` +
    ` | contracts ${c.eventContracts} (W5 problems ${c.eventContractProblems})` +
    ` | resume W6 problems ${c.resumeProblems}` +
    ` | missing ${analysis.missingMethods.length + analysis.missingEvents.length}` +
    ` | unresolved ${c.unresolvedCalls}` +
    ` | stale-timeout ${c.staleTimeoutKeys}` +
    ` | desktop-only methods ${analysis.desktopOnlyMethods.length}` +
    ` | desktop-only events ${analysis.desktopOnlyEvents.length}${desktopOnlyEventSuffix}` +
    ` | scanned ${fmtNum(analysis.scannedFiles)} files` +
    ` (tests skipped ${fmtNum(analysis.testsSkipped)} / non-emitter skipped ${fmtNum(analysis.nonEmitterSkipped)}` +
    ` / prefilter skipped ${fmtNum(analysis.prefilterSkipped)}: mobile ${fmtNum(analysis.prefilterSkippedMobile)}` +
    ` + desktop-events ${fmtNum(analysis.prefilterSkippedDesktopEvents)})`
  );
}

function printFailures(failures, warn, log) {
  const tag = warn ? 'WARN' : 'FAIL';
  for (const failure of failures) {
    log(`[rpc-wire] ${tag} ${failure.title}:`);
    for (const detail of failure.details) log(`  ${detail}`);
  }
  log('[rpc-wire] 先归因：是否另一会话的在途改动（契约 207/359）；不要为了让门禁绿而改测试或删门禁。');
}

function printReport(analysis, log) {
  log(`[rpc-wire] INFO desktop-only methods (${analysis.desktopOnlyMethods.length}): ${analysis.desktopOnlyMethods.join(', ') || '—'}`);
  log(
    `[rpc-wire] INFO desktop-only events (${analysis.desktopOnlyEvents.length}): ${analysis.desktopOnlyEvents.join(', ') || '—'}`,
  );
  log(
    `[rpc-wire] INFO method comparisons (${analysis.methodComparisons.length} sites): ` +
      (analysis.methodComparisons.map((s) => `${s.event}@${s.file}:${s.line}`).join(', ') || '—'),
  );
  log(`[rpc-wire] INFO mobile event names (${analysis.mobileEvents.size}): ${[...analysis.mobileEvents.keys()].sort().join(', ') || '—'}`);
  if (analysis.dynamicEventSites.length) {
    log(
      `[rpc-wire] INFO dynamic event sites (${analysis.dynamicEventSites.length} sites，形参转发/运行时计算，静态不可判定): ` +
        analysis.dynamicEventSites.map((s) => `${s.file}:${s.line}`).join(', '),
    );
  }
  log(`[rpc-wire] INFO timeout keys (${analysis.timeoutKeys.length}, stale ${analysis.staleTimeoutKeys.length})`);
  log(
    `[rpc-wire] INFO event contracts (${analysis.eventContracts.size}, W5 problems ${analysis.eventContractProblems.length})` +
      ` | RemoteSessionResume helpers (${[...analysis.resumeHelpersUsed].sort().join(', ') || '—'})`,
  );
  log(`[rpc-wire] INFO parsed ${fmtNum(analysis.parsedFiles)} / ${fmtNum(analysis.scannedFiles)} scanned files`);
  log(
    `[rpc-wire] INFO prefilter skipped ${fmtNum(analysis.prefilterSkipped)} files` +
      ` (mobile ${fmtNum(analysis.prefilterSkippedMobile)} / desktop-events ${fmtNum(analysis.prefilterSkippedDesktopEvents)})`,
  );
  if (analysis.missingMethods.length) {
    log(`[rpc-wire] INFO missing methods (${analysis.missingMethods.length}):`);
    for (const m of analysis.missingMethods) log(`  ${m}  ${missingSite(analysis, 'method', m)}`);
  }
  if (analysis.missingEvents.length) {
    log(`[rpc-wire] INFO missing events (${analysis.missingEvents.length}):`);
    for (const e of analysis.missingEvents) log(`  ${e}  ${missingSite(analysis, 'event', e)}`);
  }
  if (analysis.staleTimeoutKeys.length) {
    log(`[rpc-wire] INFO stale timeout keys (${analysis.staleTimeoutKeys.length}): ${analysis.staleTimeoutKeys.join(', ')}`);
  }
  if (analysis.unresolved.length) {
    log(`[rpc-wire] INFO unresolved calls (${analysis.unresolved.length}):`);
    for (const s of analysis.unresolved) log(`  ${s.file}:${s.line}  unresolved identifier`);
  }
  for (const problem of [
    ...analysis.structuralErrors,
    ...analysis.floorProblems,
    ...analysis.relayProblems,
    ...analysis.eventContractProblems,
    ...analysis.resumeProblems,
  ]) {
    log(`[rpc-wire] INFO ${problem}`);
  }
}

// --------------------------------------------------------------- 接线不变量

function findMatching(text, openIndex, openChar, closeChar) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 剥除 JS/TS 的 `//` 行注释与 `/*` 开头的块注释，**保留字符串字面量**。
 *
 * 为什么必须剥：接线不变量从 `run-gates.mjs` 的**源码文本**里抽门禁块与聚合列表。
 * 若直接对原文做 `indexOf` / 正则，把 `'rpc-parity',` 或整段 `'rpc-parity': {…}`
 * 注释掉后，字符串仍在原文里 → `--selftest` 照样绿，而硬门禁已从 ci-static 静默
 * 消失（BP-PROC-001 反向形态）。剥注释后「注释掉 = 真的没有」。
 *
 * 扫描器只认 ' " ` 三种字符串（含反斜杠转义）；模板表达式不求值。注释字符替换为
 * 空格、换行保留，避免把相邻 token 粘连。
 */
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

function extractGateBlock(text, name) {
  const marker = `'${name}': {`;
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const open = text.indexOf('{', idx);
  if (open < 0) return null;
  const close = findMatching(text, open, '{', '}');
  if (close < 0) return null;
  return text.slice(open, close + 1);
}

function extractQuotedStrings(text) {
  return [...text.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2]);
}

function extractArgs(block) {
  const match = /\bargs\s*:\s*\[/.exec(block);
  if (!match) return null;
  const open = block.indexOf('[', match.index);
  const close = findMatching(block, open, '[', ']');
  if (close < 0) return null;
  return extractQuotedStrings(block.slice(open + 1, close));
}

function extractAggregateList(text, name) {
  const marker = `'${name}': [`;
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const open = text.indexOf('[', idx);
  const close = findMatching(text, open, '[', ']');
  if (close < 0) return null;
  return extractQuotedStrings(text.slice(open + 1, close));
}

/**
 * 接线不变量（BP-PROC-001 的正面防线）：门禁被静默摘除时，`rpc-parity:selftest`
 * 仍在 ci-static 跑并红。纯函数便于反例自检（传被改坏的文本）。
 */
export function checkWiring({ pkgText, gatesText }) {
  const problems = [];
  const targetSegment = `node ${SELF_REL}`;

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
      const exact = segments.filter((s) => s === targetSegment);
      const any = segments.filter((s) => s.startsWith(`node ${SELF_REL}`));
      if (exact.length !== 1) {
        problems.push(`typecheck:web 的 rpc-wire 硬门禁段应恰好 1 次，实际 ${exact.length} 次`);
      }
      if (any.length !== 1) {
        problems.push(`typecheck:web 的 rpc-wire 段应恰好 1 次（任何模式），实际 ${any.length} 次`);
      }
      for (const segment of any) {
        if (segment !== targetSegment) problems.push(`typecheck:web 的 rpc-wire 段必须是硬门禁调用（不得带 --warn/--report），实际：${segment}`);
      }
    }
  }

  // 先剥注释再抽：注释掉的条目/门禁块必须等价于「不存在」，否则从 ci-static
  // 静默摘除后 `rpc-parity:selftest` 仍绿（BP-PROC-001 反向形态）。
  const gatesSource = stripJsComments(gatesText);
  const hardBlock = extractGateBlock(gatesSource, 'rpc-parity');
  if (!hardBlock) {
    problems.push("run-gates 缺少 'rpc-parity' 门禁");
  } else {
    const args = extractArgs(hardBlock);
    if (JSON.stringify(args) !== JSON.stringify([SELF_REL])) {
      problems.push(`rpc-parity 门禁 args 必须精确为 ['${SELF_REL}']，实际 ${JSON.stringify(args)}`);
    }
    if (hardBlock.includes('--warn')) problems.push('rpc-parity 硬门禁不得带 --warn');
  }

  const selftestBlock = extractGateBlock(gatesSource, 'rpc-parity:selftest');
  if (!selftestBlock) {
    problems.push("run-gates 缺少 'rpc-parity:selftest' 门禁");
  } else {
    const args = extractArgs(selftestBlock);
    if (!args || !args.includes(SELF_REL) || !args.includes('--selftest')) {
      problems.push(`rpc-parity:selftest 门禁 args 必须包含 ['${SELF_REL}', '--selftest']，实际 ${JSON.stringify(args)}`);
    }
  }

  const ciStatic = extractAggregateList(gatesSource, 'ci-static');
  if (!ciStatic) {
    problems.push("run-gates 缺少 AGGREGATES['ci-static']");
  } else {
    if (!ciStatic.includes('rpc-parity')) problems.push("AGGREGATES['ci-static'] 未包含 'rpc-parity'");
    if (!ciStatic.includes('rpc-parity:selftest')) problems.push("AGGREGATES['ci-static'] 未包含 'rpc-parity:selftest'");
  }

  return problems;
}

// --------------------------------------------------------------- 门禁执行

function runGate({ root, baselinePath, warn = false, mode = 'check', floor, log = console.log }) {
  const analysis = analyzeRpcWire(root, floor === undefined ? {} : { floor });
  const baseline = mode === 'report' ? { missing: false, data: null, error: null } : readBaseline(baselinePath);
  const failures =
    mode === 'report'
      ? []
      : evaluateAnalysis(analysis, baseline.data, { baselineMissing: baseline.missing, baselineError: baseline.error });
  const tag = mode === 'report' ? 'REPORT' : failures.length ? (warn ? 'WARN' : 'FAIL') : 'OK';
  log(`[rpc-wire] ${tag}  ${summaryLine(analysis)}`);
  if (mode === 'report') {
    printReport(analysis, log);
    return 0;
  }
  if (!failures.length) return 0;
  printFailures(failures, warn, log);
  return warn ? 0 : 1;
}

function runJson({ root, baselinePath, log = console.log }) {
  const analysis = analyzeRpcWire(root, {});
  const baseline = readBaseline(baselinePath);
  const failures = evaluateAnalysis(analysis, baseline.data, {
    baselineMissing: baseline.missing,
    baselineError: baseline.error,
  });
  const payload = {
    ok: failures.length === 0,
    counts: analysis.counts,
    // 覆盖面自陈（契约 205③）：预筛跳过的文件数必须可被机器读取，不能只留在人读的 OK 行。
    prefilterSkipped: analysis.prefilterSkipped,
    prefilterSkippedMobile: analysis.prefilterSkippedMobile,
    prefilterSkippedDesktopEvents: analysis.prefilterSkippedDesktopEvents,
    missingMethods: analysis.missingMethods,
    missingEvents: analysis.missingEvents,
    staleTimeoutKeys: analysis.staleTimeoutKeys,
    unresolved: analysis.unresolved,
    structuralErrors: analysis.structuralErrors,
    dynamicEventSites: analysis.dynamicEventSites,
    floorProblems: analysis.floorProblems,
    relayProblems: analysis.relayProblems,
    eventContractProblems: analysis.eventContractProblems,
    unregisteredDesktopEvents: analysis.unregisteredDesktopEvents,
    staleContractEvents: analysis.staleContractEvents,
    consumerMismatches: analysis.consumerMismatches,
    resumeProblems: analysis.resumeProblems,
    desktopOnlyMethods: analysis.desktopOnlyMethods,
    desktopOnlyEvents: analysis.desktopOnlyEvents,
    failures: failures.map((f) => f.title),
  };
  log(JSON.stringify(payload, null, 2));
  return 0;
}

function updateBaseline({ root, baselinePath, reason, acceptRegression = false, floor, log = console.log }) {
  const analysis = analyzeRpcWire(root, floor === undefined ? {} : { floor });
  const existing = readBaseline(baselinePath);
  const blockers = [
    ...analysis.structuralErrors,
    ...analysis.floorProblems,
    ...analysis.relayProblems,
    ...analysis.eventContractProblems.map((problem) => `W5：${problem}`),
    ...analysis.resumeProblems.map((problem) => `W6：${problem}`),
    ...analysis.missingMethods.map((m) => `missing method：${m}`),
    ...analysis.missingEvents.map((e) => `missing event：${e}`),
  ];
  if (existing.error) blockers.push(existing.error);
  // 初始基线必须干净：unresolved / stale-timeout 只能通过棘轮「相对基线上涨」登记，
  // 没有基线可对照时不允许把脏状态写成第一版。
  if (!existing.data && !existing.error) {
    if (analysis.unresolved.length) {
      blockers.push(`初始基线不得带 unresolved call：${analysis.unresolved.map((s) => `${s.file}:${s.line}`).join(', ')}`);
    }
    if (analysis.staleTimeoutKeys.length) {
      blockers.push(`初始基线不得带 stale timeout key：${analysis.staleTimeoutKeys.join(', ')}`);
    }
  }
  if (!blockers.length && existing.data && !acceptRegression) {
    const delta = diffBaseline(analysis, existing.data);
    if (delta.shrunk.length) {
      blockers.push(`基线计数下降（降地板必须 --accept-regression）：${delta.shrunk.join(', ')}`);
    }
    if (delta.unresolvedDelta > 0) {
      blockers.push(`unresolved 相对基线上涨 ${delta.unresolvedDelta}（必须 --accept-regression）`);
    }
    if (delta.staleTimeoutDelta > 0) {
      blockers.push(`stale-timeout 相对基线上涨 ${delta.staleTimeoutDelta}（必须 --accept-regression）`);
    }
  }
  if (blockers.length) {
    log('[rpc-wire] 拒绝更新基线（exit 2）：');
    for (const blocker of blockers) log(`  ${blocker}`);
    return 2;
  }
  const history = [...(existing.data?.history ?? [])];
  history.push({
    date: localDate(),
    reason,
    desktopMethods: analysis.counts.desktopMethods,
    desktopEvents: analysis.counts.desktopEvents,
    mobileMethods: analysis.counts.mobileMethods,
    mobileEventsAsserted: analysis.counts.mobileEventsAsserted,
  });
  const baseline = buildBaseline(analysis, history);
  mkdirSync(path.dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  log(
    `[rpc-wire] baseline 已更新：desktop methods ${baseline.desktopMethods} / events ${baseline.desktopEvents}` +
      ` / mobile methods ${baseline.mobileMethods} / asserted events ${baseline.mobileEventsAsserted}` +
      ` / unresolved ${baseline.unresolvedCalls} / stale-timeout ${baseline.staleTimeoutKeys}`,
  );
  return 0;
}

// --------------------------------------------------------------- 自检夹具

const RELAY_SOURCE = [
  "broadcast(relayFrame('relay.peerConnected', { role: 'host' }));",
  "broadcast(relayFrame('relay.peerGone', { role: 'host' }));",
  '',
].join('\n');

function rpcHandlerSource(caseExprs, { importLine = '' } = {}) {
  const cases = caseExprs.map((expr) => `      case ${expr}:\n        return null;`).join('\n');
  return `${importLine ? `${importLine}\n` : ''}class Handler {
  async handle(method: string, params: unknown, ctx: unknown): Promise<unknown> {
    switch (method) {
${cases}
      default:
        throw new Error('unknown method');
    }
  }
}
`;
}

function remoteServiceSource({ auth = false, authAfterDispatch = false, pushes = [] } = {}) {
  const authBlock = auth
    ? `    if (method === 'auth') {\n      this.handleAuth();\n      return;\n    }\n`
    : '';
  const dispatchLine = '    await this.rpc.handle(method, params, {});\n';
  const body = authAfterDispatch ? `${dispatchLine}${authBlock}` : `${authBlock}${dispatchLine}`;
  const pushLines = pushes.map((event) => `    this.push('${event}', {});`).join('\n');
  return `class Service {
  private tick(): void {
${pushLines}
  }
  private async handleClientRpc(method: string, params: unknown): Promise<void> {
${body}  }
}
`;
}

function mobileStoreSource({ calls = [], cases = [], importLine = '', prelude = '' } = {}) {
  const callLines = calls.map((expr) => `  await ${expr};`).join('\n');
  const caseLines = cases.map((expr) => `    case ${expr}:\n      return;`).join('\n');
  return `${importLine ? `${importLine}\n` : ''}${prelude ? `${prelude}\n` : ''}export async function run(client: any, method: string): Promise<void> {
${callLines}
  switch (method) {
${caseLines}
    default:
      return;
  }
}
`;
}

function mobileEventsSource(events = ['relay.peerConnected', 'relay.peerGone']) {
  const caseLines = events.map((event) => `    case '${event}':\n      return;`).join('\n');
  return `export function onEvent(method: string): void {
  switch (method) {
${caseLines}
    default:
      return;
  }
}
`;
}

function clientSource(entries = [["'a.ok'", '1000']]) {
  return `const TIMEOUT_OVERRIDES: Record<string, number> = { ${entries.map(([k, v]) => `${k}: ${v}`).join(', ')} };\n`;
}

function remoteEventContractsSource(events = []) {
  const entries = events.map((item) => {
    const event = typeof item === 'string' ? item : item.event;
    const consumer = typeof item === 'string' ? 'store' : (item.consumer ?? 'store');
    return `  '${event}': {\n    method: '${event}',\n    delivery: 'broadcast',\n    payloadKind: 'entity',\n    consumer: '${consumer}',\n    backpressure: 'reliable-ordered',\n    maxPayloadTier: 'standard',\n    replay: { kind: 'append' },\n  },`;
  });
  return `export const REMOTE_EVENT_CONTRACTS = {\n${entries.join('\n')}\n};\n`;
}

const REMOTE_SESSION_RESUME_SOURCE = `import {
  dedupeKeyForRemoteEvent,
  isResumeIgnoredMethod,
  isResumeStreamFoldedMethod,
} from '@shared/remoteEventContracts';
export function classify(method: string, params: unknown): string | null {
  if (isResumeIgnoredMethod(method)) return null;
  if (isResumeStreamFoldedMethod(method)) return null;
  return dedupeKeyForRemoteEvent(method, params);
}
`;

function baseFiles(overrides = {}) {
  const rpcHandler = overrides['src/main/remote/rpcHandler.ts'] ?? rpcHandlerSource(["'a.ok'"]);
  const remoteService = overrides['src/main/remote/remoteService.ts'] ?? remoteServiceSource();
  const constants = overrides['src/shared/constants.ts'] ?? 'export const PLACEHOLDER = "placeholder.value";\n';
  const channels = new Set(overrides['src/main/remote/rpcHandler.ts'] ? [] : ['a.ok']);
  const routeSources = Object.entries(overrides).filter(([rel, source]) => /^src\/main\/remote\/rpc[^/]*\.ts$/u.test(rel) && typeof source === 'string').map(([, source]) => source);
  for (const source of [rpcHandler, ...routeSources, constants]) {
    for (const match of source.matchAll(/['"`]([a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*)['"`]/gu)) {
      if (match[1] !== 'placeholder.value') channels.add(match[1]);
    }
  }
  const policy = `export const CHANNEL_PERF_OVERRIDES = Object.freeze([\n${[...channels].map((channel) => `  { channel: '${channel}', transport: 'rpc', profile: 'long-async', reason: 'fixture' },`).join('\n')}\n]);\n`;
  return {
    'src/main/remote/rpcHandler.ts': rpcHandler,
    'src/main/remote/remoteService.ts': remoteService,
    'src/main/remote/remoteSessionResume.ts': REMOTE_SESSION_RESUME_SOURCE,
    'src/shared/remoteEventContracts.ts': remoteEventContractsSource(),
    'src/shared/channelPerfPolicy.ts': policy,
    'mobile/src/store/remoteStore.ts': mobileStoreSource({ calls: ["client.call('a.ok', {})"] }),
    'mobile/src/rpc/client.ts': clientSource(),
    'mobile/src/events.ts': mobileEventsSource(),
    'src/shared/constants.ts': constants,
    'resources/relay-server/relay.js': RELAY_SOURCE,
    ...overrides,
  };
}

function writeUniverse(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rpc-wire-selftest-'));
  for (const [rel, text] of Object.entries(files)) {
    if (text == null) continue;
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

function withUniverse(files, fn) {
  const root = writeUniverse(files);
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function cleanBaseline(analysis) {
  return {
    desktopMethods: analysis.counts.desktopMethods,
    desktopEvents: analysis.counts.desktopEvents,
    mobileMethods: analysis.counts.mobileMethods,
    mobileEventsAsserted: analysis.counts.mobileEventsAsserted,
    unresolvedCalls: 0,
    staleTimeoutKeys: 0,
    missingMethods: [],
    missingEvents: [],
  };
}

function failuresOf(analysis) {
  return evaluateAnalysis(analysis, cleanBaseline(analysis), {});
}

function fixture(name, fn) {
  return { name, fn };
}

const FIXTURES = [
  fixture('1. 方法/事件正例', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ pushes: ['e.ok'] }),
        'src/shared/remoteEventContracts.ts': remoteEventContractsSource(['e.ok']),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})"],
          cases: ["'e.ok'"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.structuralErrors.length === 0, `结构错误：${analysis.structuralErrors.join('; ')}`);
        expect(analysis.missingMethods.length === 0, `missing methods：${analysis.missingMethods.join(', ')}`);
        expect(analysis.missingEvents.length === 0, `missing events：${analysis.missingEvents.join(', ')}`);
        expect(analysis.desktopEvents.has('e.ok'), '桌面事件 e.ok 未被采集');
        expect(failuresOf(analysis).length === 0, '正例不应有失败');
      },
    ),
  ),
  fixture('2. @shared 常量解析（case + call）', () =>
    withUniverse(
      baseFiles({
        'src/shared/constants.ts': "export const X_RPC = 'x.method';\n",
        'src/main/remote/rpcHandler.ts': rpcHandlerSource(['X_RPC'], {
          importLine: "import { X_RPC } from '@shared/constants';",
        }),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          importLine: "import { X_RPC } from '@shared/constants';",
          calls: ['client.call<{ s: 1 }>(X_RPC, {})'],
        }),
        'mobile/src/rpc/client.ts': clientSource([["'x.method'", '1000']]),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.desktopMethods.has('x.method'), '桌面 case 常量未解析');
        expect(analysis.mobileCalls.has('x.method'), '手机 call 常量未解析');
        expect(analysis.unresolved.length === 0, '常量解析不应产生 unresolved');
        expect(failuresOf(analysis).length === 0, '常量正例不应有失败');
      },
    ),
  ),
  fixture('3. 嵌套泛型 + 跨行调用', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/rpcHandler.ts': rpcHandlerSource(["'session.setEffort'"]),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ['client.call<SessionRuntimeView | Record<string, unknown>>(\n    \'session.setEffort\',\n    {},\n  )'],
        }),
        'mobile/src/rpc/client.ts': clientSource([["'session.setEffort'", '1000']]),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.mobileCalls.has('session.setEffort'), '嵌套泛型调用未被采集');
        expect(analysis.unresolved.length === 0, '嵌套泛型不应产生 unresolved');
        expect(failuresOf(analysis).length === 0, '嵌套泛型正例不应有失败');
      },
    ),
  ),
  fixture('4. case 行尾块', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/rpcHandler.ts': `class Handler {
  async handle(method: string): Promise<unknown> {
    switch (method) {
      case 'device.ping': {
        return { ok: true };
      }
      default:
        throw new Error('unknown method');
    }
  }
}
`,
        'mobile/src/store/remoteStore.ts': mobileStoreSource({ calls: ["client.call('device.ping', {})"] }),
        'mobile/src/rpc/client.ts': clientSource([["'device.ping'", '1000']]),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.desktopMethods.has('device.ping'), '块级 case 未被采集');
        expect(failuresOf(analysis).length === 0, '块级 case 正例不应有失败');
      },
    ),
  ),
  fixture('5. pre-handle 特判（this.rpc.handle 之前）', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ auth: true }),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({ calls: ["this.call('auth', {})"] }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.preHandleCount === 1, `pre-handle 计数应为 1，实际 ${analysis.preHandleCount}`);
        expect(analysis.desktopMethods.has('auth'), 'pre-handle auth 未并入桌面方法面');
        expect(failuresOf(analysis).length === 0, 'pre-handle 正例不应有失败');
      },
    ),
  ),
  fixture('6. 缺失方法必须红并点名', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})", "client.call('a.missing', {})"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.missingMethods.includes('a.missing'), 'a.missing 未被判为缺失');
        const failures = failuresOf(analysis);
        expect(failures.length > 0, '缺失方法应失败');
        expect(
          failures.some((f) => f.details.some((d) => d.includes('a.missing'))),
          '失败输出未点名 a.missing',
        );
      },
    ),
  ),
  fixture('7. 缺失事件必须红并点名', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})"],
          cases: ["'e.missing'"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.missingEvents.includes('e.missing'), 'e.missing 未被判为缺失');
        const failures = failuresOf(analysis);
        expect(failures.some((f) => f.details.some((d) => d.includes('e.missing'))), '失败输出未点名 e.missing');
      },
    ),
  ),
  fixture('8. 非 emitter 文件 / 非 emitter receiver 不算事件', () =>
    withUniverse(
      baseFiles({
        'src/main/other.ts': "export function f(): void {\n  const chunks: string[] = [];\n  chunks.push('separator');\n}\n",
        'src/main/remote/notes.ts': "export function g(): void {\n  const leaks: string[] = [];\n  leaks.push('tab.devtoolsOpen');\n}\n",
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(!analysis.desktopEvents.has('separator'), 'chunks.push 被误判为事件');
        expect(!analysis.desktopEvents.has('tab.devtoolsOpen'), 'leaks.push 被误判为事件');
        expect(analysis.nonEmitterSkipped >= 1, '非 emitter 文件未被跳过统计');
        expect(failuresOf(analysis).length === 0, '非 emitter 夹具不应有失败');
      },
    ),
  ),
  fixture('9. 注释/字符串里的 .call 不采集', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: [
            "// client.call('x.y', {})",
            "const sample = \"client.call('x.y', {})\";",
            "const sample2 = \".call('x.y')\";",
          ].join('\n'),
          calls: ["client.call('a.ok', {})"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(!analysis.mobileCalls.has('x.y'), '注释/字符串中的 .call 被采集');
        expect(analysis.unresolved.length === 0, '注释/字符串不应产生 unresolved');
        expect(failuresOf(analysis).length === 0, '注释/字符串夹具不应有失败');
      },
    ),
  ),
  fixture('10. relay 允许清单反垃圾（手机不再处理 / 桌面开始 push）', () => {
    withUniverse(
      baseFiles({
        'mobile/src/events.ts': mobileEventsSource(['relay.peerConnected']),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.relayProblems.some((p) => p.includes('relay.peerGone')),
          '手机不再处理 relay.peerGone 时允许清单未报红',
        );
        expect(failuresOf(analysis).length > 0, '允许清单过期应失败');
      },
    );
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ pushes: ['relay.peerGone'] }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.relayProblems.some((p) => p.includes('relay.peerGone') && p.includes('桌面')),
          '桌面开始 push relay.peerGone 时允许清单未报红',
        );
        expect(failuresOf(analysis).length > 0, '允许清单过期应失败');
      },
    );
  }),
  fixture('11. 空目录 / 单方法 fail-closed 地板', () => {
    withUniverse({ 'resources/relay-server/relay.js': RELAY_SOURCE }, (root) => {
      const analysis = analyzeRpcWire(root, {});
      const failures = failuresOf(analysis);
      expect(failures.length > 0, '空目录必须红（fail-closed）');
      expect(
        failures.some((f) => f.details.some((d) => d.includes('rpcHandler'))),
        '空目录失败未点名 rpcHandler',
      );
    });
    withUniverse(baseFiles(), (root) => {
      const analysis = analyzeRpcWire(root, {});
      expect(analysis.floorProblems.length > 0, '单方法未触发地板');
      const failures = failuresOf(analysis);
      expect(
        failures.some((f) => f.title.startsWith('floor')),
        '单方法失败未点名地板',
      );
      expect(failures.some((f) => f.details.some((d) => d.includes('floor 100'))), '地板失败未打印阈值');
    });
  }),
  fixture('12. 局部变量方法名 → unresolved（不静默绿）', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/rpcHandler.ts': rpcHandlerSource(["'a.ok'", "'x.y'"]),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: "const M = 'x.y';",
          calls: ['client.call(M, {})'],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.missingMethods.length === 0, 'x.y 桌面存在，不应 missing');
        expect(analysis.unresolved.length === 1, `unresolved 应为 1，实际 ${analysis.unresolved.length}`);
        const failures = failuresOf(analysis);
        expect(
          failures.some((f) => f.title.startsWith('unresolved calls')),
          'unresolved 未导致失败',
        );
        expect(
          failures.some((f) => f.details.some((d) => d.includes('unresolved identifier'))),
          'unresolved 失败未标注 unresolved identifier',
        );
      },
    ),
  ),
  fixture('13. TIMEOUT_OVERRIDES 陈旧键', () =>
    withUniverse(
      baseFiles({
        'mobile/src/rpc/client.ts': clientSource([
          ["'a.ok'", '1000'],
          ["'x.gone'", '2000'],
        ]),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.staleTimeoutKeys.includes('x.gone'), '陈旧超时键 x.gone 未被采集');
        const failures = failuresOf(analysis);
        expect(
          failures.some((f) => f.details.some((d) => d.includes('x.gone'))),
          '陈旧超时键失败未点名 x.gone',
        );
      },
    ),
  ),
  fixture('14. 接线不变量（真实仓库 + 反例）', () => {
    const pkgText = readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    const gatesText = readFileSync(path.join(ROOT, 'scripts', 'run-gates.mjs'), 'utf8');
    expect(checkWiring({ pkgText, gatesText }).length === 0, `真实接线不变量失败：${checkWiring({ pkgText, gatesText }).join('; ')}`);

    const removedHard = pkgText.replace(' && node scripts/rpc-wire-parity-guard.mjs', '');
    expect(removedHard !== pkgText, '反例构造失败：package.json 未摘掉 rpc-wire 硬门禁段');
    expect(checkWiring({ pkgText: removedHard, gatesText }).length > 0, '摘掉 typecheck:web 的 rpc-wire 硬门禁段未被检出');

    const wrongModeWarn = pkgText.replace('node scripts/rpc-wire-parity-guard.mjs', 'node scripts/rpc-wire-parity-guard.mjs --warn');
    expect(wrongModeWarn !== pkgText, '反例构造失败：package.json 未替换成 --warn');
    expect(checkWiring({ pkgText: wrongModeWarn, gatesText }).length > 0, '退回 --warn 未被检出');

    const wrongMode = pkgText.replace('node scripts/rpc-wire-parity-guard.mjs', 'node scripts/rpc-wire-parity-guard.mjs --report');
    expect(wrongMode !== pkgText, '反例构造失败：package.json 未替换成 --report');
    expect(checkWiring({ pkgText: wrongMode, gatesText }).length > 0, '把硬门禁换成 --report 未被检出');

    const prunedAggregate = gatesText.replace(/\n\s*'rpc-parity',/, '');
    expect(prunedAggregate !== gatesText, '反例构造失败：run-gates 未摘掉 ci-static 的 rpc-parity');
    expect(
      checkWiring({ pkgText, gatesText: prunedAggregate }).some((p) => p.includes("ci-static") && p.includes("rpc-parity")),
      '摘掉 ci-static 的 rpc-parity 未被检出',
    );

    const hardBlock = extractGateBlock(gatesText, 'rpc-parity');
    expect(hardBlock, '反例构造失败：找不到 rpc-parity 门禁块');
    const withoutGate = gatesText.replace(hardBlock, '');
    expect(withoutGate !== gatesText, '反例构造失败：未摘掉 rpc-parity 门禁块');
    expect(checkWiring({ pkgText, gatesText: withoutGate }).length > 0, '摘掉 rpc-parity 门禁未被检出');

    // 反例：把 ci-static 里的条目**注释掉**（而不是删掉）。旧实现直接对原文做
    // 字符串匹配，注释里的名字仍会命中 → --selftest 假绿；剥注释后必须判缺。
    const commentedAggregate = gatesText.replace(/\n(\s*)'rpc-parity',/, "\n$1// 'rpc-parity',");
    expect(commentedAggregate !== gatesText, '反例构造失败：未注释掉 ci-static 的 rpc-parity');
    expect(
      checkWiring({ pkgText, gatesText: commentedAggregate }).some((p) => p.includes('ci-static') && p.includes('rpc-parity')),
      '行注释掉 ci-static 的 rpc-parity 未被检出',
    );

    // 块注释形态同样必须判缺（W5 的 ciStaticBlock 也补了同类反例）。
    const blockCommentedAggregate = gatesText.replace(/\n(\s*)'rpc-parity',/, "\n$1/* 'rpc-parity', */");
    expect(blockCommentedAggregate !== gatesText, '反例构造失败：未块注释掉 ci-static 的 rpc-parity');
    expect(
      checkWiring({ pkgText, gatesText: blockCommentedAggregate }).some((p) => p.includes('ci-static') && p.includes('rpc-parity')),
      '块注释掉 ci-static 的 rpc-parity 未被检出',
    );

    // 反例：把整段门禁块**注释掉**。旧实现 indexOf 仍能找到 `'rpc-parity': {`，
    // 于是硬门禁被静默摘除而 --selftest 照绿。
    const commentedGate = gatesText.replace(
      hardBlock,
      hardBlock
        .split('\n')
        .map((line) => `// ${line}`)
        .join('\n'),
    );
    expect(commentedGate !== gatesText, '反例构造失败：未注释掉 rpc-parity 门禁块');
    expect(
      checkWiring({ pkgText, gatesText: commentedGate }).some((p) => p.includes('rpc-parity')),
      '行注释掉 rpc-parity 门禁块未被检出',
    );

    const blockCommentedGate = gatesText.replace("'rpc-parity': {", "/* 'rpc-parity': { */");
    expect(blockCommentedGate !== gatesText, '反例构造失败：未块注释掉 rpc-parity 门禁块');
    expect(
      checkWiring({ pkgText, gatesText: blockCommentedGate }).some((p) => p.includes('rpc-parity')),
      '块注释掉 rpc-parity 门禁块未被检出',
    );
  }),
  fixture('15. --warn exit 0 / 硬门禁 exit 1', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})", "client.call('a.missing', {})"],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const analysis = analyzeRpcWire(root, { floor: 0 });
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(cleanBaseline(analysis), null, 2)}\n`);

        const warnLines = [];
        const warnCode = runGate({
          root,
          baselinePath,
          warn: true,
          floor: 0,
          log: (line) => warnLines.push(line),
        });
        expect(warnCode === 0, `--warn 应 exit 0，实际 ${warnCode}`);
        expect(warnLines.some((l) => l.includes('WARN')), '--warn 未打印 WARN');
        expect(warnLines.some((l) => l.includes('a.missing')), '--warn 未点名 a.missing');

        const hardLines = [];
        const hardCode = runGate({
          root,
          baselinePath,
          warn: false,
          floor: 0,
          log: (line) => hardLines.push(line),
        });
        expect(hardCode === 1, `硬门禁应 exit 1，实际 ${hardCode}`);
        expect(hardLines.some((l) => l.includes('FAIL')), '硬门禁未打印 FAIL');
      },
    ),
  ),
  fixture('16. --update-baseline 拒绝降地板 / missing', () => {
    withUniverse(baseFiles(), (root) => {
      const analysis = analyzeRpcWire(root, { floor: 0 });
      const inflated = { ...cleanBaseline(analysis), desktopMethods: analysis.counts.desktopMethods + 1 };
      expect(
        evaluateAnalysis(analysis, inflated, {}).some((f) => f.title === 'baseline floor shrunk'),
        '计数低于基线时硬门禁未报降地板红',
      );
      const lowered = {
        ...cleanBaseline(analysis),
        desktopMethods: Math.max(0, analysis.counts.desktopMethods - 1),
        desktopEvents: Math.max(0, analysis.counts.desktopEvents - 1),
      };
      expect(
        evaluateAnalysis(analysis, lowered, {}).length === 0,
        '计数高于基线（新功能）不应被硬门禁误判红',
      );
    });
    withUniverse(baseFiles(), (root) => {
      const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
      mkdirSync(path.dirname(baselinePath), { recursive: true });
      writeFileSync(
        baselinePath,
        `${JSON.stringify({ desktopMethods: 5, desktopEvents: 1, mobileMethods: 1, mobileEventsAsserted: 2, unresolvedCalls: 0, staleTimeoutKeys: 0, missingMethods: [], missingEvents: [], history: [] }, null, 2)}\n`,
      );
      const lines = [];
      const code = updateBaseline({
        root,
        baselinePath,
        reason: '反例：降地板',
        floor: 0,
        log: (line) => lines.push(line),
      });
      expect(code === 2, `降地板未拒绝（exit ${code}）`);
      expect(lines.some((l) => l.includes('--accept-regression')), '降地板拒绝未提示 --accept-regression');
    });
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})", "client.call('a.missing', {})"],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const lines = [];
        const code = updateBaseline({
          root,
          baselinePath,
          reason: '反例：missing 非空',
          floor: 0,
          log: (line) => lines.push(line),
        });
        expect(code === 2, `missing 非空时 update-baseline 未拒绝（exit ${code}）`);
        expect(!existsSync(baselinePath), '拒绝时不应写基线文件');
        expect(lines.some((l) => l.includes('a.missing')), '拒绝输出未点名 a.missing');
      },
    );
  }),
  fixture('17. pre-handle 只收派发点之前（派发后同名特判不得并入）', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ auth: true, authAfterDispatch: true }),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({ calls: ["this.call('auth', {})"] }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.preHandleCount === 0, `派发点之后的 method 比较不得进 pre-handle，实际 ${analysis.preHandleCount}`);
        expect(analysis.missingMethods.includes('auth'), 'auth 未判为 missing');
        const failures = failuresOf(analysis);
        expect(failures.some((f) => f.details.some((d) => d.includes('auth'))), '失败未点名 auth');
      },
    ),
  ),
  fixture('18. 基线缺失 → 硬门禁红并点名 baseline missing', () =>
    withUniverse(baseFiles(), (root) => {
      const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
      const lines = [];
      const code = runGate({ root, baselinePath, warn: false, floor: 0, log: (line) => lines.push(line) });
      expect(code === 1, `基线缺失硬门禁应 exit 1，实际 ${code}`);
      expect(lines.some((l) => l.includes('baseline missing')), '基线缺失未点名 baseline missing');
      expect(lines.some((l) => l.includes('FAIL')), '基线缺失未打印 FAIL');
    }),
  ),
  fixture('19. unresolved 相对基线上涨 → update-baseline 拒绝并提示 --accept-regression', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: "const M = 'x.y';",
          calls: ['client.call(M, {})'],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.unresolved.length === 1, `夹具应产生 1 个 unresolved，实际 ${analysis.unresolved.length}`);
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(cleanBaseline(analysis), null, 2)}\n`);
        const lines = [];
        const code = updateBaseline({
          root,
          baselinePath,
          reason: '反例：unresolved 上涨',
          floor: 0,
          log: (line) => lines.push(line),
        });
        expect(code === 2, `unresolved 上涨未拒绝（exit ${code}）`);
        expect(lines.some((l) => l.includes('--accept-regression')), '拒绝未提示 --accept-regression');
        expect(lines.some((l) => l.includes('unresolved')), '拒绝未点名 unresolved');
      },
    ),
  ),
  fixture('20. --accept-regression 允许降地板并吸收 unresolved', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: "const M = 'x.y';",
          calls: ['client.call(M, {})'],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const analysis = analyzeRpcWire(root, { floor: 0 });
        const inflated = { ...cleanBaseline(analysis), desktopMethods: analysis.counts.desktopMethods + 1 };
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(inflated, null, 2)}\n`);
        const lines = [];
        const code = updateBaseline({
          root,
          baselinePath,
          reason: '接受降地板与 unresolved',
          acceptRegression: true,
          floor: 0,
          log: (line) => lines.push(line),
        });
        expect(code === 0, `--accept-regression 应允许写基线（exit ${code}）：${lines.join(' | ')}`);
        const written = JSON.parse(readFileSync(baselinePath, 'utf8'));
        expect(written.desktopMethods === analysis.counts.desktopMethods, '降地板未写入当前计数');
        expect(written.unresolvedCalls === 1, `unresolved 未入账，实际 ${written.unresolvedCalls}`);
        const hardLines = [];
        const hardCode = runGate({ root, baselinePath, warn: false, floor: 0, log: (line) => hardLines.push(line) });
        expect(hardCode === 0, `吸收后的基线硬门禁应绿，实际 ${hardCode}：${hardLines.join(' | ')}`);
      },
    ),
  ),
  fixture('21. 局部常量事件 / 桌面 push → fail-closed 红', () => {
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: "const LOCAL_EVENT = 'e.local';",
          calls: ["client.call('a.ok', {})"],
          cases: ['LOCAL_EVENT'],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.structuralErrors.some((e) => e.includes('LOCAL_EVENT')),
          `手机局部常量未 fail-closed：${analysis.structuralErrors.join('; ')}`,
        );
        expect(!analysis.mobileEvents.has('e.local'), '手机局部常量被静默收进事件面');
        expect(
          failuresOf(analysis).some((f) => f.title.startsWith('structure errors')),
          '手机局部常量未导致结构错误红',
        );
      },
    );
    const desktopLocal = `class Service {
  private emit(): void {
    const LOCAL_EVENT = 'e.local';
    this.push(LOCAL_EVENT, {});
  }
  private async handleClientRpc(method: string, params: unknown): Promise<void> {
    await this.rpc.handle(method, params, {});
  }
}
`;
    withUniverse(baseFiles({ 'src/main/remote/remoteService.ts': desktopLocal }), (root) => {
      const analysis = analyzeRpcWire(root, { floor: 0 });
      expect(
        analysis.structuralErrors.some((e) => e.includes('LOCAL_EVENT')),
        `桌面局部常量未 fail-closed：${analysis.structuralErrors.join('; ')}`,
      );
      expect(!analysis.desktopEvents.has('e.local'), '桌面局部常量被静默收进事件面');
      expect(
        failuresOf(analysis).some((f) => f.title.startsWith('structure errors')),
        '桌面局部常量未导致结构错误红',
      );
    });
    const desktopDynamic = `class Service {
  private forward(connId: string, method: string, params: unknown): void {
    this.pushTo(connId, method, params);
  }
  private async handleClientRpc(method: string, params: unknown): Promise<void> {
    await this.rpc.handle(method, params, {});
  }
}
`;
    withUniverse(baseFiles({ 'src/main/remote/remoteService.ts': desktopDynamic }), (root) => {
      const analysis = analyzeRpcWire(root, { floor: 0 });
      expect(
        analysis.structuralErrors.length === 0,
        `形参动态转发不应 fail-closed：${analysis.structuralErrors.join('; ')}`,
      );
      expect(analysis.dynamicEventSites.length === 1, `形参动态转发应计数 1 处，实际 ${analysis.dynamicEventSites.length}`);
      expect(failuresOf(analysis).length === 0, '形参动态转发不应产生失败');
    });
  }),
  fixture('22. 初始基线不得脏 / stale-timeout 棘轮', () => {
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          prelude: "const M = 'x.y';",
          calls: ['client.call(M, {})'],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const lines = [];
        const code = updateBaseline({ root, baselinePath, reason: '初始基线', floor: 0, log: (line) => lines.push(line) });
        expect(code === 2, `初始基线带 unresolved 未拒绝（exit ${code}）`);
        expect(lines.some((l) => l.includes('初始基线不得带 unresolved')), '拒绝未点名初始基线 unresolved');
        expect(!existsSync(baselinePath), '拒绝时不应写基线文件');
      },
    );
    withUniverse(
      baseFiles({
        'mobile/src/rpc/client.ts': clientSource([
          ["'a.ok'", '1000'],
          ["'x.gone'", '2000'],
        ]),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.staleTimeoutKeys.length === 1,
          `夹具应产生 1 个陈旧超时键，实际 ${analysis.staleTimeoutKeys.length}`,
        );
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(cleanBaseline(analysis), null, 2)}\n`);
        const lines = [];
        const code = updateBaseline({
          root,
          baselinePath,
          reason: '反例：stale 上涨',
          floor: 0,
          log: (line) => lines.push(line),
        });
        expect(code === 2, `stale-timeout 上涨未拒绝（exit ${code}）`);
        expect(lines.some((l) => l.includes('stale-timeout')), '拒绝未点名 stale-timeout');
        const acceptLines = [];
        const acceptCode = updateBaseline({
          root,
          baselinePath,
          reason: '接受 stale-timeout',
          acceptRegression: true,
          floor: 0,
          log: (line) => acceptLines.push(line),
        });
        expect(acceptCode === 0, `--accept-regression 应允许写 stale-timeout（exit ${acceptCode}）`);
        const written = JSON.parse(readFileSync(baselinePath, 'utf8'));
        expect(written.staleTimeoutKeys === 1, `stale-timeout 未入账，实际 ${written.staleTimeoutKeys}`);
        const hardLines = [];
        const hardCode = runGate({ root, baselinePath, warn: false, floor: 0, log: (line) => hardLines.push(line) });
        expect(hardCode === 0, `吸收 stale-timeout 后硬门禁应绿，实际 ${hardCode}：${hardLines.join(' | ')}`);
      },
    );
  }),
  // 红队 2026-10-25：旧预筛没有 `method ===`，只以 method 比较声明事件的手机文件被整份
  // 跳过 → mobileEvents 为空、missingEvents 为空，门禁假绿。下面三条夹具钉住该漏出口。
  fixture('23. 只含 method 比较（=== / !== / 反写）的手机文件必须进事件面', () =>
    withUniverse(
      baseFiles({
        'mobile/src/onlyMethod.ts': `export function onEvent(method: string): void {
  if (method === 'e.only') return;
  if (method !== 'e.other') return;
}
`,
        // 采集面同时支持左右两种操作数顺序；预筛若只认 `method ===` 会漏掉反写形态。
        'mobile/src/reversedMethod.ts': `export function onEvent(method: string): void {
  if ('e.reversed' === method) return;
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.mobileEvents.has('e.only'), 'method === 事件 e.only 未被采集（预筛漏文件）');
        expect(analysis.mobileEvents.has('e.other'), 'method !== 事件 e.other 未被采集（预筛漏文件）');
        expect(analysis.mobileEvents.has('e.reversed'), "反写形态 'e.reversed' === method 未被采集（预筛漏文件）");
        expect(
          analysis.methodComparisons.length === 3,
          `method 比较应采集 3 处，实际 ${analysis.methodComparisons.length}`,
        );
        expect(
          analysis.missingEvents.includes('e.only') && analysis.missingEvents.includes('e.other'),
          `桌面无 push 时 missingEvents 未点名：${JSON.stringify(analysis.missingEvents)}`,
        );
        const failures = failuresOf(analysis);
        expect(
          failures.some((f) => f.details.some((d) => d.includes('e.only'))),
          '失败输出未点名 e.only',
        );
      },
    ),
  ),
  fixture('24. case 无空格 / 桌面 push 带空白也必须解析', () => {
    withUniverse(
      baseFiles({
        'mobile/src/noSpaceCase.ts': `export function onEvent(method: string): void {
  switch (method) {
    case'e.nospace':
      return;
    default:
      return;
  }
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.mobileEvents.has('e.nospace'), "case'e.nospace' 未被采集（预筛漏 case 无空格形态）");
        expect(analysis.missingEvents.includes('e.nospace'), 'missingEvents 未点名 e.nospace');
      },
    );
    withUniverse(
      baseFiles({
        'src/main/remote/spaced.ts': `export class Spaced {
  private emit(): void {
    this.push ('e.spaced', {});
    this.pushAll ('e.spacedAll', {});
  }
}
`,
        'src/shared/remoteEventContracts.ts': remoteEventContractsSource([
          { event: 'e.spaced', consumer: 'overlay' },
          { event: 'e.spacedAll', consumer: 'overlay' },
        ]),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.desktopEvents.has('e.spaced'), 'this.push ( 带空白的桌面事件未被采集');
        expect(analysis.desktopEvents.has('e.spacedAll'), 'this.pushAll ( 带空白的桌面事件未被采集');
      },
    );
  }),
  fixture('25. 预筛跳过数必须自陈（非参与文件可跳过，但计数可见）', () =>
    withUniverse(
      baseFiles({
        'mobile/src/nonParticipant.ts': `export function helper(value: number): number {
  return value + 1;
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.prefilterSkipped >= 1,
          `预筛跳过数未统计，实际 ${analysis.prefilterSkipped}`,
        );
        expect(
          analysis.prefilterSkippedMobile >= 1,
          `手机端预筛跳过数未统计，实际 ${analysis.prefilterSkippedMobile}`,
        );
        expect(
          analysis.structuralErrors.length === 0,
          `非参与文件不应产生结构错误：${analysis.structuralErrors.join('; ')}`,
        );
        expect(failuresOf(analysis).length === 0, '非参与文件不应导致失败');
      },
    ),
  ),
  fixture('26. 失败输出必须带归因提示（契约 207/359）', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})", "client.call('a.missing', {})"],
        }),
      }),
      (root) => {
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        const analysis = analyzeRpcWire(root, { floor: 0 });
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(cleanBaseline(analysis), null, 2)}\n`);
        const lines = [];
        const code = runGate({ root, baselinePath, warn: false, floor: 0, log: (line) => lines.push(line) });
        expect(code === 1, `硬门禁应 exit 1，实际 ${code}`);
        expect(
          lines.some((l) => l.includes('先归因') && l.includes('契约 207') && l.includes('359')),
          `失败输出缺少归因提示（契约 207/359）：${lines.join(' | ')}`,
        );
      },
    ),
  ),
  fixture('27. 事件名非字面量表达式 fail-closed（属性访问 / 插值模板，两侧 case/method===/push/pushTo）', () => {
    // 红队 2026-10-25：这些形态旧实现落到 resolveEventCandidate 末尾 `{value:null,error:null}`，
    // 既不进事件面也不进 structuralErrors/dynamicEvents —— 手机处理、桌面不推也全绿。
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': `import { EVENTS } from '@shared/events';
export function onEvent(method: string, x: string): void {
  switch (method) {
    case EVENTS.SESSION_UPDATED:
      return;
    case \`session.\${x}\`:
      return;
    case EVENTS['SESSION_UPDATED']:
      return;
    default:
      return;
  }
}
export function isUpdated(method: string): boolean {
  return method === EVENTS.SESSION_UPDATED;
}
`,
        'src/main/remote/remoteService.ts': `import { EVENTS } from '@shared/events';
class Service {
  private emit(connId: string, x: string): void {
    this.push(EVENTS.SESSION_UPDATED, {});
    this.push(\`session.\${x}\`, {});
    this.deps.pushTo(connId, EVENTS.SESSION_UPDATED, {});
    this.deps.pushTo(connId, \`session.\${x}\`, {});
  }
  private async handleClientRpc(method: string, params: unknown): Promise<void> {
    await this.rpc.handle(method, params, {});
  }
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        const propertyAccess = analysis.structuralErrors.filter((e) => e.includes('EVENTS.SESSION_UPDATED'));
        const template = analysis.structuralErrors.filter((e) => e.includes('`session.${x}`'));
        const elementAccess = analysis.structuralErrors.filter((e) => e.includes("EVENTS['SESSION_UPDATED']"));
        expect(
          propertyAccess.length === 4,
          `属性访问事件名应 4 处 fail-closed（手机 case + method===、桌面 push + pushTo），实际 ${propertyAccess.length}：` +
            analysis.structuralErrors.join('; '),
        );
        expect(
          template.length === 3,
          `插值模板事件名应 3 处 fail-closed（手机 case、桌面 push + pushTo），实际 ${template.length}：` +
            analysis.structuralErrors.join('; '),
        );
        expect(
          elementAccess.length === 1,
          `元素访问事件名应 1 处 fail-closed（手机 case），实际 ${elementAccess.length}：` + analysis.structuralErrors.join('; '),
        );
        expect(analysis.structuralErrors.length === 8, `结构错误应为 8，实际 ${analysis.structuralErrors.length}`);
        // 不得静默收进事件面，也不得被降级成 dynamic 蒙混过关
        const phantomMobile = [...analysis.mobileEvents.keys()].filter((e) => !e.startsWith('relay.'));
        expect(phantomMobile.length === 0, `非字面量事件名被静默收进手机事件面：${phantomMobile.join(', ')}`);
        expect(analysis.desktopEvents.size === 0, `非字面量事件名被静默收进桌面事件面：${[...analysis.desktopEvents.keys()].join(', ')}`);
        expect(analysis.dynamicEventSites.length === 0, '属性访问/插值模板不得降级为 dynamic（必须 fail-closed）');
        // 硬门禁必须红（不是只记 INFO）
        const baselinePath = path.join(root, 'scripts', 'rpc-wire-baseline.json');
        mkdirSync(path.dirname(baselinePath), { recursive: true });
        writeFileSync(baselinePath, `${JSON.stringify(cleanBaseline(analysis), null, 2)}\n`);
        const lines = [];
        const code = runGate({ root, baselinePath, warn: false, floor: 0, log: (line) => lines.push(line) });
        expect(code === 1, `非字面量事件名硬门禁应 exit 1，实际 ${code}：${lines.join(' | ')}`);
        expect(lines.some((l) => l.includes('structure errors')), `硬门禁未报 structure errors：${lines.join(' | ')}`);
        expect(lines.some((l) => l.includes('EVENTS.SESSION_UPDATED')), '失败输出未点名属性访问事件名');
      },
    );
  }),
  fixture('28. 非事件值静默跳过 / 运行时计算的事件名记 dynamic（不假红、不静默）', () =>
    withUniverse(
      baseFiles({
        'mobile/src/store/remoteStore.ts': `export function onFlag(n: number): void {
  switch (n) {
    case 1:
    case -2:
    case true:
    case null:
      return;
    default:
      return;
  }
}
`,
        'src/main/remote/remoteService.ts': `class Service {
  private readonly subs: Array<() => void> = [];
  private setup(): void {
    this.subs.push(makeUnsubscribe());
  }
  private async handleClientRpc(method: string, params: unknown): Promise<void> {
    await this.rpc.handle(method, params, {});
  }
}
function makeUnsubscribe(): () => void {
  return () => {};
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        // 数字/布尔/null 明确不是 wire 名：必须静默跳过（否则非事件 switch 假红）
        expect(analysis.structuralErrors.length === 0, `非事件值不应 fail-closed：${analysis.structuralErrors.join('; ')}`);
        // 运行时计算的实参（`this.subs.push(makeUnsubscribe())` 这类真实形态）记 dynamic 并打印，
        // 不静默丢弃、也不 fail-closed（否则真实仓库的 unsubscribe 数组 push 会假红）。
        expect(analysis.dynamicEventSites.length === 1, `运行时计算事件名应计数 1 处，实际 ${analysis.dynamicEventSites.length}`);
        expect(failuresOf(analysis).length === 0, '非事件值/运行时计算不应产生失败');
      },
    ),
  ),
  fixture('29. 等量替换必须按稳定身份判红，旧身份原样保留才允许通过', () => {
    const baseline = {
      desktopMethods: 0,
      desktopEvents: 0,
      mobileMethods: 0,
      mobileEventsAsserted: 0,
      unresolvedCalls: 1,
      staleTimeoutKeys: 1,
      unresolvedCallKeys: ['mobile/src/a.ts:client.call(A, {})'],
      staleTimeoutKeyNames: ['x.old'],
      missingMethods: [],
      missingEvents: [],
    };
    const current = {
      counts: { desktopMethods: 0, desktopEvents: 0, mobileMethods: 0, mobileEventsAsserted: 0, unresolvedCalls: 1, staleTimeoutKeys: 1 },
      unresolved: [{ file: 'mobile/src/b.ts', line: 9, key: 'mobile/src/b.ts:client.call(B, {})' }],
      staleTimeoutKeys: ['x.new'],
      missingMethods: [],
      missingEvents: [],
      structuralErrors: [],
      floorProblems: [],
      relayProblems: [],
      nonRpcProblems: [],
      nonEventProblems: [],
    };
    const delta = diffBaseline(current, baseline);
    expect(delta.unresolvedDelta === 0 && delta.staleTimeoutDelta === 0, '夹具计数必须相等');
    expect(delta.addedUnresolved.length === 1 && delta.addedStaleTimeoutKeys.length === 1, '等量替换未识别新身份');
    const failures = evaluateAnalysis(current, baseline, {});
    expect(failures.some((f) => f.title.startsWith('unresolved calls')), '新 unresolved 身份未判红');
    expect(failures.some((f) => f.title.startsWith('stale timeout keys')), '新 stale-timeout 身份未判红');

    const sameBaseline = {
      ...baseline,
      unresolvedCallKeys: [current.unresolved[0].key],
      staleTimeoutKeyNames: ['x.new'],
    };
    expect(evaluateAnalysis(current, sameBaseline, {}).length === 0, '相同身份不应误报');
    const legacy = evaluateAnalysis(
      current,
      { ...baseline, unresolvedCallKeys: undefined, staleTimeoutKeyNames: undefined },
      {},
    );
    expect(legacy.some((f) => f.details.some((d) => d.includes('缺少'))), '旧非零基线缺身份清单时必须 fail-closed');
  }),
  fixture('30. 路由字典分域分发（defineRpcRoutes）可采集并保持 fail-closed', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/rpcHandler.ts': `import { sessionRoutes } from './rpcSessionRoutes';
class Handler {
  private readonly routes = { ...sessionRoutes };
  async handle(method: string, params: unknown): Promise<unknown> {
    const route = this.routes[method];
    if (!route) throw new Error('unknown');
    return route(params);
  }
}
`,
        'src/main/remote/rpcSessionRoutes.ts': `export function defineRpcRoutes<T extends Record<string, (p: unknown) => unknown>>(r: T): T { return r; }
export const sessionRoutes = defineRpcRoutes({
  'a.ok': () => ({ ok: true }),
});
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.structuralErrors.length === 0, `路由字典正例不应报错：${analysis.structuralErrors.join('; ')}`);
        expect(analysis.desktopMethods.has('a.ok'), '路由字典方法 a.ok 未被采集');
        expect(failuresOf(analysis).length === 0, '路由字典正例不应有失败');
      },
    ),
  ),
  fixture('31. W5 桌面 push 未登记契约必须红', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ pushes: ['e.unregistered'] }),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})"],
          cases: ["'e.unregistered'"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.eventContracts.size === 0, '夹具契约注册表应为空');
        expect(analysis.unregisteredDesktopEvents.includes('e.unregistered'), 'W5 未采集未登记桌面事件');
        const failures = failuresOf(analysis);
        expect(
          failures.some(
            (f) => f.title.startsWith('event contracts W5') && f.details.some((d) => d.includes('e.unregistered')),
          ),
          '未登记桌面事件未导致 W5 硬失败',
        );
      },
    ),
  ),
  fixture('32. W5 幽灵/陈旧契约必须红', () =>
    withUniverse(
      baseFiles({
        'src/shared/remoteEventContracts.ts': remoteEventContractsSource(['e.stale']),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.eventContracts.has('e.stale'), '夹具契约 e.stale 未被 AST 采集');
        expect(analysis.staleContractEvents.includes('e.stale'), 'W5 未识别桌面未 push 的幽灵契约');
        const failures = failuresOf(analysis);
        expect(
          failures.some(
            (f) => f.title.startsWith('event contracts W5') && f.details.some((d) => d.includes('e.stale')),
          ),
          '幽灵契约未导致 W5 硬失败',
        );
      },
    ),
  ),
  fixture('33. W5 允许清单反垃圾（过期 / 无 reason，未来有效条目可豁免）', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({
          pushes: ['e.expired', 'e.reasonless', 'e.allowed'],
        }),
        'mobile/src/store/remoteStore.ts': mobileStoreSource({
          calls: ["client.call('a.ok', {})"],
          cases: ["'e.expired'", "'e.reasonless'", "'e.allowed'"],
        }),
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, {
          floor: 0,
          now: Date.parse('2026-01-01T00:00:00.000Z'),
          eventContractAllowlist: [
            {
              event: 'e.expired',
              reason: '已过期反例',
              owner: 'remote',
              expiresAt: '2025-01-01T00:00:00.000Z',
            },
            { event: 'e.reasonless', reason: '', owner: 'remote', expiresAt: '2027-01-01' },
            { event: 'e.allowed', reason: '有效例外', owner: 'remote', expiresAt: '2027-01-01' },
          ],
        });
        expect(
          analysis.eventContractAllowlistProblems.some((p) => p.includes('e.expired') && p.includes('过期')),
          '过期 W5 允许清单条目未报红',
        );
        expect(
          analysis.eventContractAllowlistProblems.some((p) => p.includes('e.reasonless') && p.includes('reason')),
          '无 reason 的 W5 允许清单条目未报红',
        );
        expect(
          analysis.unregisteredDesktopEvents.includes('e.expired') &&
            analysis.unregisteredDesktopEvents.includes('e.reasonless'),
          '无效允许清单条目不得豁免未登记事件',
        );
        expect(!analysis.unregisteredDesktopEvents.includes('e.allowed'), '未来有效允许清单条目应可豁免');
        expect(failuresOf(analysis).some((f) => f.title.startsWith('event contracts W5')), '反垃圾问题未导致 W5 硬失败');
      },
    ),
  ),
  fixture('34. W6 本地硬编码事件 Set 必须红', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteSessionResume.ts': `${REMOTE_SESSION_RESUME_SOURCE}
const IGNORED_BROADCAST_METHODS = new Set<string>(['session.stream']);
class NestedClassification {
  private static readonly LOCAL_EVENTS = new Set(['session.stream', 'session.taskProgress']);
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.resumeProblems.some((p) => p.includes('IGNORED_BROADCAST_METHODS')),
          '具名事件分类 Set 未被 W6 检出',
        );
        expect(
          analysis.resumeProblems.some((p) => p.includes('多事件 Set')),
          '任意 new Set([...]) 多事件硬编码未被 W6 检出',
        );
        expect(failuresOf(analysis).some((f) => f.title.startsWith('remote session resume W6')), '硬编码 Set 未导致 W6 硬失败');
      },
    ),
  ),
  fixture('35. W6 丢弃 shared 契约 import/helper 必须红', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteSessionResume.ts': `export function classify(method: string, params: unknown): string | null {
  return null;
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.resumeProblems.some((p) => p.includes('@shared/remoteEventContracts')),
          '丢弃 shared 契约 import 未被 W6 检出',
        );
        for (const helper of RESUME_CONTRACT_HELPERS) {
          expect(
            analysis.resumeProblems.some((p) => p.includes(helper)),
            `丢弃 helper ${helper} 未被 W6 检出`,
          );
        }
        expect(failuresOf(analysis).some((f) => f.title.startsWith('remote session resume W6')), '丢弃契约消费未导致 W6 硬失败');
      },
    ),
  ),
  fixture('36. W6 本地多事件 if-chain / switch 必须红', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteSessionResume.ts': `${REMOTE_SESSION_RESUME_SOURCE}
function localIf(method: string): boolean {
  if (method === 'local.one') return true;
  else if (method === 'local.two') return true;
  else if (method === 'local.three') return true;
  return false;
}
function localSwitch(method: string): boolean {
  switch (method) {
    case 'switch.one':
    case 'switch.two':
    case 'switch.three':
      return true;
    default:
      return false;
  }
}
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.resumeProblems.some((p) => p.includes('if-chain')), '多事件 if-chain 未被 W6 检出');
        expect(analysis.resumeProblems.some((p) => p.includes('switch')), '多事件 switch 未被 W6 检出');
        expect(failuresOf(analysis).some((f) => f.title.startsWith('remote session resume W6')), '多事件分类未导致 W6 硬失败');
      },
    ),
  ),
  fixture('37. W5 必填字段与 store consumer 对齐必须红', () =>
    withUniverse(
      baseFiles({
        'src/main/remote/remoteService.ts': remoteServiceSource({ pushes: ['e.ok'] }),
        'src/shared/remoteEventContracts.ts': `export const REMOTE_EVENT_CONTRACTS = {
  'e.ok': {
    method: 'e.ok',
    payloadKind: 'entity',
    consumer: 'store',
    replay: { kind: 'append' },
  },
};
`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(
          analysis.eventContractProblems.some((p) => p.includes('e.ok') && p.includes('delivery')),
          '缺少 delivery 未被 W5 检出',
        );
        expect(analysis.consumerMismatches.includes('e.ok'), 'store 事件无手机处理未被 W5 检出');
        expect(failuresOf(analysis).some((f) => f.title.startsWith('event contracts W5')), '字段/consumer 问题未导致 W5 硬失败');
      },
    ),
  ),
  fixture('38. RPC 通道预算覆写幽灵键必须红', () =>
    withUniverse(
      baseFiles({
        'src/shared/channelPerfPolicy.ts': `export const CHANNEL_PERF_OVERRIDES = Object.freeze([\n  { channel: 'a.ok', transport: 'rpc', profile: 'long-async', reason: 'ok' },\n  { channel: 'ghost.', transport: 'rpc', match: 'prefix', profile: 'long-async', reason: 'bad' },\n]);\n`,
      }),
      (root) => {
        const analysis = analyzeRpcWire(root, { floor: 0 });
        expect(analysis.eventContractProblems.some((p) => p.includes('幽灵 rpc 通道覆写') && p.includes('ghost.')), 'RPC 幽灵覆写未被检出');
        expect(!analysis.eventContractProblems.some((p) => p.includes('a.ok') && p.includes('幽灵')), '真实 RPC 覆写被误报');
      },
    ),
  ),
];

function cmdSelftest(log = console.log, errorLog = console.error) {
  const failures = [];
  for (const { name, fn } of FIXTURES) {
    try {
      fn();
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
    }
  }
  if (failures.length) {
    errorLog(`[rpc-wire] selftest FAIL (${failures.length}/${FIXTURES.length})`);
    for (const failure of failures) errorLog(`  ✗ ${failure}`);
    return 1;
  }
  log(`[rpc-wire] selftest OK (${FIXTURES.length} fixtures + 接线不变量)`);
  return 0;
}

// --------------------------------------------------------------- CLI

function printHelp() {
  console.log(`用法：node ${SELF_REL} [模式]

模式：
  （无参数）                              硬门禁；失败 exit 1
  --warn                                  只告警；失败 exit 0
  --report                                只读清单；exit 0
  --json                                  机器可读；exit 0
  --selftest                              ${FIXTURES.length} 组封闭夹具 + 接线不变量；失败 exit 1
  --update-baseline --reason <理由>       生成/更新基线（missing 非空或降地板时 exit 2）
  --accept-regression                     允许降地板（必须与 --update-baseline 同用）
  --help                                  本帮助

判据：
  1. 手机调用面 ⊆ 桌面方法面（rpcHandler switch + remoteService pre-handle）
  2. 手机事件面 − relay 允许清单 ⊆ 桌面事件面
  3. TIMEOUT_OVERRIDES 的键 ⊆ 桌面方法面
  4. 桌面 push 面 = REMOTE_EVENT_CONTRACTS 注册面，必填字段与 consumer 对齐（W5）
  5. RemoteSessionResume 只经 shared 契约 helper 分类事件（W6）
  6. 计数低于基线 / unresolved 上涨 → 红（棘轮）`);
}

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx < 0) return null;
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

function main(argv) {
  if (argv.includes('--help')) {
    printHelp();
    return 0;
  }
  if (argv.includes('--selftest')) return cmdSelftest();
  if (argv.includes('--update-baseline')) {
    const reason = argValue(argv, '--reason');
    if (!reason) {
      console.error('[rpc-wire] --update-baseline 必须提供 --reason <理由>');
      return 2;
    }
    return updateBaseline({
      root: ROOT,
      baselinePath: BASELINE_PATH,
      reason,
      acceptRegression: argv.includes('--accept-regression'),
      log: console.log,
    });
  }
  if (argv.includes('--report')) return runGate({ root: ROOT, baselinePath: BASELINE_PATH, mode: 'report', log: console.log });
  if (argv.includes('--json')) return runJson({ root: ROOT, baselinePath: BASELINE_PATH, log: console.log });
  return runGate({
    root: ROOT,
    baselinePath: BASELINE_PATH,
    warn: argv.includes('--warn'),
    log: console.log,
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
