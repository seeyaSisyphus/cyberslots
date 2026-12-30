/**
 * pageEval —— 浏览器页面安全求值、等待谓词与可行动诊断单一真源（契约 448 叶子）。
 *
 * 根因防护：Playwright 的 `page.evaluate(fn, arg)` / `page.waitForFunction(fn, arg)` 仅在
 * `typeof fn === "function"` 时才调用函数并传参；一旦传入字符串形式的函数字面量（如 `"() => 42"`
 * 或 `"(([sel]) => ...)"`），Playwright 会直接 `globalThis.eval(str)` —— 函数从不执行、参数被忽略、
 * 静默返回 `undefined`（或令 waitForFunction 立即判真）。
 *
 * 本模块提供：
 * - `invokePageFn` / `waitForPagePredicate`：统一编译为自调用 IIFE，彻底消除「字符串函数+args」静默失效；
 * - `looksLikeUninvokedFunctionLiteral` / `buildUserEvalExpression`：`evaluate_script` 省略或传空 `args`
 *   时对裸函数字面量自动 0 参自调用，并拦截不可序列化的 DOM `Node` / `Window` 返回值；
 * - `formatEvalError` / `buildEvalTimeoutResult`：为顶层 `return`/`await`、降级错误页、未序列化结果、
 *   以及后台页剪贴板失焦挂起提供可行动结构化诊断。
 */

import type { CDPSession, Frame, Page } from "playwright-core";

import { L } from "../i18n";
import { sleep, withDeadline, withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";
import { wrapTopLevelReturnScript } from "./evalWrap";

export interface UnserializableEvalSentinel {
  __csEvalErr: "unserializable";
  type: string;
  path?: string;
}

export function serializePageFnArgs(args: readonly unknown[]): string {
  return args
    .map((a) => {
      if (a === undefined) return "undefined";
      const json = JSON.stringify(a);
      return (json === undefined ? "undefined" : json)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
    })
    .join(",");
}

/** 将内部页面辅助函数源码编译为自调用 IIFE，并调用 `target.evaluate` 执行。 */
export function invokePageFn<T = unknown>(
  target: Pick<Page | Frame, "evaluate">,
  fnSource: string,
  ...args: unknown[]
): Promise<T> {
  const serialized = serializePageFnArgs(args);
  return target.evaluate<T>(`(${fnSource}\n)(${serialized})`);
}

/**
 * 契约 766 统一 CDP 对象句柄求值原语：将受控函数源码编译为 IIFE 并经 `Runtime.evaluate`
 * 以 `returnByValue: false` 返回远端 `objectId`（调用方必须在 `finally` 释放）。
 */
export async function evaluateCdpObjectHandle(
  cdp: Pick<CDPSession, "send">,
  fnSource: string,
  ...args: unknown[]
): Promise<string | undefined> {
  const serialized = serializePageFnArgs(args);
  const res = (await cdp
    .send("Runtime.evaluate", {
      expression: `(${fnSource}\n)(${serialized})`,
      returnByValue: false,
    })
    .catch(() => undefined)) as { result?: { objectId?: string } } | undefined;
  return res?.result?.objectId;
}

/**
 * 契约 766 统一 CDP 对象方法调用原语（零源码拼接，参数一律走 CDP `arguments` 数组）：
 * 用于安全传递敏感/动态参数并可选返回远端对象句柄（`returnByValue: false`）或值。
 */
export async function callObjectFn<T = unknown>(
  cdp: Pick<CDPSession, "send">,
  objectId: string,
  functionDeclaration: string,
  args: readonly unknown[] = [],
  opts?: { returnByValue?: boolean; awaitPromise?: boolean },
): Promise<{ objectId?: string; value?: T; exceptionText?: string }> {
  const res = (await cdp.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: opts?.returnByValue ?? false,
    ...(opts?.awaitPromise ? { awaitPromise: true } : {}),
  })) as {
    result?: { objectId?: string; value?: T };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (res?.exceptionDetails) {
    return {
      exceptionText:
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "exception",
    };
  }
  return {
    ...(res?.result?.objectId ? { objectId: res.result.objectId } : {}),
    ...(res?.result && "value" in res.result ? { value: res.result.value } : {}),
  };
}

export const WAIT_POLL_FAST_MS = 50;
export const WAIT_POLL_SLOW_MS = 100;
export const WAIT_POLL_FAST_WINDOW_MS = 500;
const TRANSIENT_WAIT_ERR_RE =
  /execution context was destroyed|cannot find context with specified id|frame was detached|most likely because of a navigation/i;

export function isTransientWaitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return TRANSIENT_WAIT_ERR_RE.test(msg);
}

import { ASCII_WS_CLASS_SRC, normalizeAsciiWhitespace } from "./argValidation";
export { ASCII_WS_CLASS_SRC, normalizeAsciiWhitespace };

class PredicateWaitTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PredicateWaitTimeoutError";
  }
}

export interface PollUntilOptions {
  timeout?: number;
  isStopped?: () => boolean;
}

/**
 * 通用轮询等待原语（`waitForPagePredicate` 与 `waitForTextInFrames` 共享）：
 * - `timeout === 0` 表示不限时（仍受 `isStopped` 约束）；
 * - `undefined`、负数或非有限数值默认回落 30_000ms；
 * - 瞬态导航错误（`isTransientWaitError`）记录最近一次错误并在超时文案中透出一次。
 */
export async function pollUntil(
  probe: (remainingMs: number) => Promise<boolean>,
  opts?: PollUntilOptions,
): Promise<boolean> {
  const noTimeout = opts?.timeout === 0;
  const timeoutMs = noTimeout
    ? 0
    : typeof opts?.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0
      ? opts.timeout
      : 30_000;
  const startedAt = Date.now();
  const deadline = noTimeout ? Infinity : startedAt + timeoutMs;
  let lastTransientErr: unknown;
  const timeoutError = (): Error => {
    const suffix = lastTransientErr
      ? ` (last error: ${String(lastTransientErr instanceof Error ? lastTransientErr.message : lastTransientErr)})`
      : "";
    return new Error(`Timeout ${timeoutMs}ms exceeded waiting for condition${suffix}`);
  };
  while (true) {
    if (opts?.isStopped?.()) {
      throw new Error("Target page or frame was closed while waiting for condition");
    }
    const remaining = noTimeout ? Infinity : deadline - Date.now();
    if (!noTimeout && remaining <= 0) {
      throw timeoutError();
    }
    try {
      const ok = noTimeout
        ? await probe(Infinity)
        : await withDeadline(
            probe(remaining),
            remaining,
            () => new PredicateWaitTimeoutError(timeoutError().message),
          );
      if (ok) return true;
    } catch (err) {
      if (err instanceof PredicateWaitTimeoutError) throw err;
      if (opts?.isStopped?.()) throw err;
      if (isTransientWaitError(err)) {
        lastTransientErr = err;
      } else {
        throw err;
      }
    }
    const leftAfterPoll = noTimeout ? WAIT_POLL_SLOW_MS : deadline - Date.now();
    if (!noTimeout && leftAfterPoll <= 0) {
      throw timeoutError();
    }
    const pollMs = Date.now() - startedAt < WAIT_POLL_FAST_WINDOW_MS ? WAIT_POLL_FAST_MS : WAIT_POLL_SLOW_MS;
    await sleep(noTimeout ? pollMs : Math.min(pollMs, leftAfterPoll));
  }
}

/**
 * 将内部布尔谓词函数源码编译为布尔自调用 IIFE（兼容同步与 async 谓词），
 * 通过 CDP `evaluate` 轮询等待。
 *
 * 刻意不调用 Playwright `page.waitForFunction`：Playwright 在主世界注入脚本里仍会对
 * 字符串或序列化函数执行 `globalThis.eval(...)`，在禁止 `'unsafe-eval'` 的严格 CSP 站点
 * （如 Bing）会直接触发 `EvalError`。走 `page.evaluate` 直接经 CDP `Runtime.evaluate` 执行，
 * 不受页面 CSP `'unsafe-eval'` 限制，且超时后不残留页面内轮询定时器。
 *
 * 超时语义与 Playwright 一致：`timeout === 0` 表示不限时（仍受 `isClosed`/`isDetached` 约束）；
 * `undefined`、负数或非有限数值默认回落 30_000ms。
 */
export async function waitForPagePredicate(
  page: Pick<Page, "evaluate"> & { isClosed?: () => boolean; isDetached?: () => boolean },
  fnSource: string,
  args: readonly unknown[],
  opts?: { timeout?: number },
): Promise<boolean> {
  const serialized = serializePageFnArgs(args);
  const expr = `(() => { const __r = (${fnSource}\n)(${serialized}); return __r && typeof __r.then === "function" ? __r.then(Boolean) : Boolean(__r); })()`;
  return pollUntil(() => page.evaluate<boolean>(expr), {
    timeout: opts?.timeout,
    isStopped: () => Boolean(page.isClosed?.() || page.isDetached?.()),
  });
}

/** 跳过从 `idx` 开始的空白与注释（含单行 `//` 与块注释 `/*...*\/`）。 */
function skipLeadingTrivia(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

const REGEX_PREFIX_WORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "await",
  "yield",
  "else",
  "do",
  "new",
  "of",
]);

function skipRegexLiteral(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") return start + 1;
    if (inClass) {
      if (ch === "]") inClass = false;
      i++;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i++;
      continue;
    }
    if (ch === "/") {
      i++;
      while (i < src.length && /[A-Za-z]/.test(src[i]!)) i++;
      return i;
    }
    i++;
  }
  return src.length;
}

const OBJ_LITERAL_PREFIX_WORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "await",
  "yield",
  "of",
  "export",
  "default",
]);

const CONTINUATION_WORDS = new Set(["in", "instanceof"]);
const CONTINUATION_PREFIX_WORDS = new Set([
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "await",
  "new",
]);
const BINARY_CONT_CHARS = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "<",
  ">",
  "=",
  "?",
  ":",
  ".",
]);

const COND_HEADER_WORDS = new Set(["if", "while", "for", "with"]);

interface JsScanState {
  canRegex: boolean;
  canStartObjLiteral: boolean;
  afterDot: boolean;
  prevWord?: string;
  parenIsCond: boolean[];
  braceIsExpr: boolean[];
}

function createJsScanState(): JsScanState {
  return {
    canRegex: true,
    canStartObjLiteral: false,
    afterDot: false,
    parenIsCond: [],
    braceIsExpr: [],
  };
}

/** 单步扫描 JS 词素（区分注释、正则字面量、点号属性名、对象字面量与块语句括号），就地更新扫描态。 */
function stepJsToken(
  src: string,
  i: number,
  state: JsScanState,
): { next: number; trivia: boolean; ch?: string; op?: string; word?: string; kind?: "literal" | "regex" | "punct" } {
  const ch = src[i]!;
  if (/\s/.test(ch)) {
    let j = i + 1;
    while (j < src.length && /\s/.test(src[j]!)) j++;
    return { next: j, trivia: true };
  }
  if (ch === "/" && src[i + 1] === "/") {
    const nl = src.indexOf("\n", i + 2);
    return { next: nl < 0 ? src.length : nl + 1, trivia: true };
  }
  if (ch === "/" && src[i + 1] === "*") {
    const end = src.indexOf("*/", i + 2);
    return { next: end < 0 ? src.length : end + 2, trivia: true };
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    state.canRegex = false;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: skipQuotedOrTemplate(src, i), trivia: false, ch, kind: "literal" };
  }
  if (ch === "/") {
    if (state.canRegex) {
      state.canRegex = false;
      state.canStartObjLiteral = false;
      state.afterDot = false;
      state.prevWord = undefined;
      return { next: skipRegexLiteral(src, i), trivia: false, kind: "regex" };
    }
    state.canRegex = true;
    state.canStartObjLiteral = true;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  if (/[A-Za-z_$]/.test(ch)) {
    let j = i + 1;
    while (j < src.length && /[\w$]/.test(src[j]!)) j++;
    const word = src.slice(i, j);
    const isProp = state.afterDot;
    state.afterDot = false;
    if (isProp) {
      // `.return` / `?.if` 等成员名不是关键字，不得触发下一 `/` 误判正则或 `parenIsCond`
      state.canRegex = false;
      state.canStartObjLiteral = false;
      state.prevWord = undefined;
    } else {
      state.canRegex = REGEX_PREFIX_WORDS.has(word);
      state.canStartObjLiteral = OBJ_LITERAL_PREFIX_WORDS.has(word);
      state.prevWord = word === "await" && state.prevWord === "for" ? "for" : word;
    }
    return { next: j, trivia: false, word };
  }
  if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
    let j = i + 1;
    let seenDot = ch === ".";
    while (j < src.length) {
      const c = src[j]!;
      if (c === "." && !seenDot && src[j + 1] !== ".") {
        seenDot = true;
        j++;
      } else if (/[\w]/.test(c)) {
        j++;
      } else {
        break;
      }
    }
    state.canRegex = false;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: j, trivia: false, kind: "literal" };
  }
  if (ch === ".") {
    state.canRegex = false;
    state.canStartObjLiteral = false;
    state.afterDot = true;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  if ((ch === "+" || ch === "-") && src[i + 1] === ch) {
    state.canRegex = false;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 2, trivia: false, op: ch + ch };
  }
  if (ch === "=" && src[i + 1] === ">") {
    state.canRegex = true;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 2, trivia: false, op: "=>" };
  }
  if (ch === "(") {
    state.parenIsCond.push(Boolean(state.prevWord && COND_HEADER_WORDS.has(state.prevWord)));
    state.prevWord = undefined;
    state.afterDot = false;
    state.canRegex = true;
    state.canStartObjLiteral = true;
    return { next: i + 1, trivia: false, ch };
  }
  if (ch === ")") {
    state.canRegex = state.parenIsCond.pop() ?? false;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  if (ch === "{") {
    state.braceIsExpr.push(state.canStartObjLiteral);
    state.canRegex = true;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  if (ch === "}") {
    const isExpr = state.braceIsExpr.pop() ?? false;
    state.canRegex = !isExpr;
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  if (ch === "]" || ch === ";") {
    state.canRegex = ch === ";";
    state.canStartObjLiteral = false;
    state.afterDot = false;
    state.prevWord = undefined;
    return { next: i + 1, trivia: false, ch };
  }
  state.canRegex = true;
  state.canStartObjLiteral = true;
  state.afterDot = false;
  state.prevWord = undefined;
  return {
    next: i + 1,
    trivia: false,
    ch,
    kind: "punct",
  };
}

/** 剥离末尾空白、单/块注释与顶层尾部多余分号（前向词法扫描，不破坏正则 `/...*\/`）。 */
export function stripTrailingTriviaAndSemis(src: string): string {
  let i = 0;
  const state = createJsScanState();
  let depth = 0;
  let lastContentEnd = 0;
  while (i < src.length) {
    const tok = stepJsToken(src, i, state);
    if (!tok.trivia) {
      if (tok.ch === "(" || tok.ch === "[" || tok.ch === "{") depth++;
      else if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") depth = Math.max(0, depth - 1);
      if (!(depth === 0 && tok.ch === ";")) lastContentEnd = tok.next;
    }
    i = tok.next;
  }
  return src.slice(0, lastContentEnd);
}

/** 扫描从字符串/正则/注释/平衡括号开始的成对闭合索引（`openIdx` 处须为 `openCh`），未闭合返回 -1。 */
function findMatchingDelimiter(src: string, openIdx: number, openCh: "(" | "{", closeCh: ")" | "}"): number {
  let depth = 0;
  let i = openIdx;
  const state = createJsScanState();
  while (i < src.length) {
    const tok = stepJsToken(src, i, state);
    if (!tok.trivia) {
      if (tok.ch === openCh) depth++;
      else if (tok.ch === closeCh) {
        depth--;
        if (depth === 0) return i;
      }
    }
    i = tok.next;
  }
  return -1;
}

function hasTopLevelSeparator(src: string, start: number): boolean {
  let i = start;
  let depth = 0;
  let lastTokEnd = -1;
  let prevRequiresCont = false;
  const state = createJsScanState();
  while (i < src.length) {
    const tok = stepJsToken(src, i, state);
    if (!tok.trivia) {
      if (depth === 0 && lastTokEnd >= 0 && /[\r\n]/.test(src.slice(lastTokEnd, i))) {
        const curContinuesExpr =
          Boolean(tok.ch && (BINARY_CONT_CHARS.has(tok.ch) || tok.ch === "(" || tok.ch === "[" || tok.ch === "`" || tok.ch === "," || tok.ch === ";")) ||
          (tok.ch === "!" && src[i + 1] === "=") ||
          Boolean(tok.word && CONTINUATION_WORDS.has(tok.word));
        if (!prevRequiresCont && !curContinuesExpr) return true;
      }
      if (tok.ch === "(" || tok.ch === "[" || tok.ch === "{") depth++;
      else if (tok.ch === ")" || tok.ch === "]" || tok.ch === "}") depth = Math.max(0, depth - 1);
      else if (depth === 0 && (tok.ch === ";" || tok.ch === ",")) return true;
      if (depth === 0) {
        prevRequiresCont =
          tok.op === "=>" ||
          Boolean(tok.ch && (BINARY_CONT_CHARS.has(tok.ch) || tok.ch === "!" || tok.ch === "~")) ||
          Boolean(tok.word && CONTINUATION_PREFIX_WORDS.has(tok.word));
      }
      lastTokEnd = tok.next;
    }
    i = tok.next;
  }
  return false;
}

function skipQuotedOrTemplate(src: string, start: number): number {
  const quote = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      const close = findMatchingDelimiter(src, i + 1, "{", "}");
      if (close < 0) return src.length;
      i = close + 1;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return src.length;
}

function skipOptionalWord(src: string, idx: number, word: string): number {
  if (!src.startsWith(word, idx)) return idx;
  const after = idx + word.length;
  const next = src[after];
  if (next && /[\w$]/.test(next)) return idx;
  return skipLeadingTrivia(src, after);
}

/**
 * 判断用户传入 `evaluate_script.script` 是否为**未调用的裸函数字面量**（如 `() => 42`、
 * `async () => { ... }`、`function() { return 1; }`、`(() => 42)`）。
 * 已自带调用后缀的 IIFE（如 `(() => 42)()`、`(function(){return 1;}())`）返回 `false`。
 */
export function looksLikeUninvokedFunctionLiteral(script: string): boolean {
  let s = stripTrailingTriviaAndSemis(script);
  let start = skipLeadingTrivia(s, 0);
  s = s.slice(start);
  // 剥离最外层纯包裹括号，例如 `(() => 42)` 或 `(function(){})`
  while (s.startsWith("(")) {
    const close = findMatchingDelimiter(s, 0, "(", ")");
    if (close !== s.length - 1) break;
    s = stripTrailingTriviaAndSemis(s.slice(1, -1));
    start = skipLeadingTrivia(s, 0);
    s = s.slice(start);
  }
  if (!s) return false;

  // 1) 传统 function / async function 表达式或声明
  let pos = skipOptionalWord(s, 0, "async");
  if (pos === 0 || (pos > "async".length && !/[\r\n]/.test(s.slice("async".length, pos)))) {
    if (s.startsWith("function", pos) && (pos + 8 === s.length || !/[\w$]/.test(s[pos + 8]!))) {
      let fnCursor = skipLeadingTrivia(s, pos + 8);
      if (s[fnCursor] === "*") fnCursor = skipLeadingTrivia(s, fnCursor + 1);
      const idMatch = /^[A-Za-z_$][\w$]*/.exec(s.slice(fnCursor));
      if (idMatch) fnCursor = skipLeadingTrivia(s, fnCursor + idMatch[0].length);
      if (s[fnCursor] !== "(") return false;
      const paramsClose = findMatchingDelimiter(s, fnCursor, "(", ")");
      if (paramsClose < 0) return false;
      const bodyStart = skipLeadingTrivia(s, paramsClose + 1);
      if (s[bodyStart] !== "{") return false;
      const bodyClose = findMatchingDelimiter(s, bodyStart, "{", "}");
      // 仅当函数体 `{...}` 直抵字符串末尾（无后续 `(...)` 调用或 `.bind`）时才视为未调用
      return bodyClose === s.length - 1;
    }
  }

  // 2) 箭头函数 `() => ...` / `async (a) => ...` / `x => ...` / `async => ...`
  let arrowCursor = skipOptionalWord(s, 0, "async");
  if (
    arrowCursor > 0 &&
    (s.startsWith("=>", arrowCursor) || /[\r\n]/.test(s.slice("async".length, arrowCursor)))
  ) {
    arrowCursor = 0;
  }
  if (s[arrowCursor] === "(") {
    const paramsClose = findMatchingDelimiter(s, arrowCursor, "(", ")");
    if (paramsClose < 0) return false;
    arrowCursor = skipLeadingTrivia(s, paramsClose + 1);
  } else {
    const singleParam = /^[A-Za-z_$][\w$]*/.exec(s.slice(arrowCursor));
    if (!singleParam) return false;
    arrowCursor = skipLeadingTrivia(s, arrowCursor + singleParam[0].length);
  }
  if (!s.startsWith("=>", arrowCursor)) return false;

  const bodyStart = skipLeadingTrivia(s, arrowCursor + 2);
  if (s[bodyStart] === "{") {
    const bodyClose = findMatchingDelimiter(s, bodyStart, "{", "}");
    // 无外部包裹括号且以 `{...}` 结尾：在 JS 顶层绝无可能是 IIFE 调用，确认为未调用箭头函数
    return bodyClose === s.length - 1;
  }
  // 无外括号的表达式体箭头函数（例如 `() => 42` 或 `() => foo()`），仅在无顶层 `;`/`,` 时确认为单个函数
  return !hasTopLevelSeparator(s, bodyStart);
}

/** 页面内统一不可序列化返回值（嵌套 Node/Window、循环引用与特殊 Primitive）哨兵包装片段。 */
export function wrapUnserializableReturnJs(varName: string): string {
  return `const __csInspect = (value, ancestors, path, depth) => {
    const primitiveType = typeof value;
    if (primitiveType === "bigint" || primitiveType === "function" || primitiveType === "symbol") {
      return { __csEvalErr: "unserializable", type: primitiveType === "bigint" ? "BigInt" : primitiveType === "function" ? "Function" : "Symbol", path };
    }
    if (!value || primitiveType !== "object") return null;
    try {
      if ((typeof Node === "function" && value instanceof Node) || (typeof value.nodeType === "number" && typeof value.nodeName === "string" && typeof value.cloneNode === "function")) {
        return { __csEvalErr: "unserializable", type: value.constructor?.name || value.nodeName || "Node", path };
      }
    } catch (e) {
      if (e && e.name === "SecurityError") return { __csEvalErr: "unserializable", type: "Window", path };
      return { __csEvalErr: "unserializable", type: "Object", path };
    }
    try {
      if ((typeof Window === "function" && value instanceof Window) || value.window === value) {
        try {
          if (typeof value.document === "object" || (typeof Window === "function" && value instanceof Window)) {
            return { __csEvalErr: "unserializable", type: "Window", path };
          }
        } catch {
          return { __csEvalErr: "unserializable", type: "Window", path };
        }
      }
    } catch {
      return { __csEvalErr: "unserializable", type: "Window", path };
    }
    if (ancestors.has(value)) return { __csEvalErr: "unserializable", type: "Circular", path };
    if (depth > 100) return { __csEvalErr: "unserializable", type: "DeepObject", path };
    ancestors.add(value);
    let keys;
    try { keys = Object.keys(value); } catch {
      ancestors.delete(value);
      return { __csEvalErr: "unserializable", type: value.constructor?.name || "Object", path };
    }
    for (const key of keys) {
      let child;
      try { child = value[key]; } catch {
        ancestors.delete(value);
        return { __csEvalErr: "unserializable", type: value.constructor?.name || "Object", path: path + "." + key };
      }
      const childPath = /^[A-Za-z_$][\\w$]*$/.test(key) ? path + "." + key : path + "[" + JSON.stringify(key) + "]";
      const bad = __csInspect(child, ancestors, childPath, depth + 1);
      if (bad) {
        ancestors.delete(value);
        return bad;
      }
    }
    ancestors.delete(value);
    return null;
  };
  const __csBad = __csInspect(${varName}, new WeakSet(), "$", 0);
  if (__csBad) {
    if (__csBad.path === "$") delete __csBad.path;
    return __csBad;
  }
  return ${varName};`;
}

/** `evaluate_script` 注入脚本的 sourceURL 标识（用于堆栈溯源与 console 来源归因，B-10/B-17）。 */
export const EVAL_SOURCE_URL = "cyberslots-eval.js";

/** 为页面求值表达式/函数附加 `//# sourceURL=cyberslots-eval.js`（不改动 buildUserEvalExpression 纯返回值）。 */
export function appendEvalSourceUrl(expr: string): string {
  if (/\/\/[#@]\s*sourceURL=/.test(expr)) return expr;
  return `${expr}\n//# sourceURL=${EVAL_SOURCE_URL}`;
}

/**
 * 为 `evaluate_script` 缺省/空 `args` 生成可安全执行的页面表达式：
 * - 普通表达式与既有 IIFE 原样透传（保障现有测试桩零变化）；
 * - 裸函数字面量直接内联编译为 0 参自调用 `async` IIFE（不使用 eval，兼容严格 CSP），并拦截 DOM `Node`/`Window`。
 */
export function buildUserEvalExpression(script: string): string {
  const trimmed = stripTrailingTriviaAndSemis(script);
  if (!looksLikeUninvokedFunctionLiteral(script)) {
    const wrappedReturn = wrapTopLevelReturnScript(trimmed, wrapUnserializableReturnJs);
    if (wrappedReturn) return wrappedReturn;
    // 直接返回 document.body / window 等属性链的普通表达式也必须经过哨兵；
    // 其他表达式与既有 IIFE 原样透传，避免扩大求值语义重写。
    if (!/^(?:window|document)(?:\.[A-Za-z_$][\w$]*)*$/.test(trimmed)) return script;
    return `(async () => {
  const __csVal = await (${trimmed}\n);
  ${wrapUnserializableReturnJs("__csVal")}
})()`;
  }
  return `(async () => {
  const __csTarget = (${trimmed}\n);
  const __csVal = typeof __csTarget === "function" ? await __csTarget() : await __csTarget;
  ${wrapUnserializableReturnJs("__csVal")}
})()`;
}

function evalObjectTypeName(value: object): string {
  try {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === "string" && name ? name : "Object";
  } catch {
    return "Object";
  }
}

function findUnserializableEvalValue(
  value: unknown,
  ancestors: WeakSet<object>,
  path: string,
  depth = 0,
): UnserializableEvalSentinel | undefined {
  const primitiveType = typeof value;
  if (primitiveType === "bigint" || primitiveType === "function" || primitiveType === "symbol") {
    return {
      __csEvalErr: "unserializable",
      type: primitiveType === "bigint" ? "BigInt" : primitiveType === "function" ? "Function" : "Symbol",
      ...(path === "$" ? {} : { path }),
    };
  }
  if (!value || primitiveType !== "object") return undefined;
  const objectValue = value as Record<string, unknown>;
  try {
    if (
      typeof objectValue.nodeType === "number" &&
      typeof objectValue.nodeName === "string" &&
      typeof objectValue.cloneNode === "function"
    ) {
      return {
        __csEvalErr: "unserializable",
        type: evalObjectTypeName(value),
        ...(path === "$" ? {} : { path }),
      };
    }
    if (objectValue.window === value) {
      return { __csEvalErr: "unserializable", type: "Window", ...(path === "$" ? {} : { path }) };
    }
  } catch {
    return { __csEvalErr: "unserializable", type: "Window", ...(path === "$" ? {} : { path }) };
  }
  if (ancestors.has(value)) {
    return { __csEvalErr: "unserializable", type: "Circular", ...(path === "$" ? {} : { path }) };
  }
  if (depth > 100) {
    return { __csEvalErr: "unserializable", type: "DeepObject", ...(path === "$" ? {} : { path }) };
  }
  ancestors.add(value);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    ancestors.delete(value);
    return { __csEvalErr: "unserializable", type: evalObjectTypeName(value), ...(path === "$" ? {} : { path }) };
  }
  for (const key of keys) {
    let child: unknown;
    try {
      child = objectValue[key];
    } catch {
      ancestors.delete(value);
      return { __csEvalErr: "unserializable", type: evalObjectTypeName(value), path: `${path}.${key}` };
    }
    const childPath = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
    const bad = findUnserializableEvalValue(child, ancestors, childPath, depth + 1);
    if (bad) {
      ancestors.delete(value);
      return bad;
    }
  }
  ancestors.delete(value);
  return undefined;
}

function buildUnserializableEvalResult(
  sentinel: UnserializableEvalSentinel,
  pageId?: string,
  error?: string,
): { error: true; json: string } {
  const typeName = sentinel.type || "Object";
  return {
    error: true,
    json: JSON.stringify({
      ok: false,
      errorCode: "UNSERIALIZABLE_RESULT",
      reason: "unserializable",
      type: typeName,
      ...(sentinel.path ? { path: sentinel.path } : {}),
      ...(pageId ? { pageId } : {}),
      ...(error ? { error } : {}),
      hint: L(
        `脚本返回值（${typeName}）不可直接 JSON 序列化；请改用 extract_content、dom-probe 或在脚本内提取所需字符串/数值字段后再返回`,
        `Script return value (${typeName}) is not JSON-serializable; extract primitive fields/strings in the script or use dom-probe / extract_content`,
      ),
    }),
  };
}

/** 识别页面求值返回的不可序列化哨兵、嵌套 DOM/循环引用与特殊 Primitive；正常值返回 `undefined`。 */
export function unwrapUnserializableEvalResult(
  value: unknown,
  pageId?: string,
): { error: true; json: string } | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (rec.__csEvalErr === "unserializable") {
      return buildUnserializableEvalResult({
        __csEvalErr: "unserializable",
        type: typeof rec.type === "string" && rec.type ? rec.type : "Object",
        ...(typeof rec.path === "string" && rec.path ? { path: rec.path } : {}),
      }, pageId);
    }
  }
  const bad = findUnserializableEvalValue(value, new WeakSet(), "$");
  return bad ? buildUnserializableEvalResult(bad, pageId) : undefined;
}

/**
 * `evaluate_script` 的 Node 侧安全 stringify 出口（供 browserToolRunner 接线）。
 * 不抛 BigInt/circular/toJSON 二次异常；不可序列化时返回同样的结构化错误 JSON。
 */
export function stringifyEvalResult(value: unknown, pageId?: string): string {
  const unserializable = unwrapUnserializableEvalResult(value, pageId);
  if (unserializable) return unserializable.json;
  try {
    const json = JSON.stringify(value ?? null, (_key, nested: unknown) => {
      if (typeof nested === "bigint") return `${String(nested)}n`;
      if (typeof nested === "function" || typeof nested === "symbol") return String(nested);
      return nested;
    });
    return json === undefined ? "null" : json;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err ?? "");
    const msg = maskSensitiveInlineText(redactTextUrls(raw, "full"));
    return buildUnserializableEvalResult(
      { __csEvalErr: "unserializable", type: value && typeof value === "object" ? evalObjectTypeName(value) : typeof value },
      pageId,
      msg,
    ).json;
  }
}

function buildStructuredEvalError(
  msg: string,
  opts?: { pageId?: string; pageUrl?: string },
): string | undefined {
  const cleanUrl = opts?.pageUrl ? redactUrlForTool(opts.pageUrl) : undefined;
  if (opts?.pageUrl?.startsWith("chrome-error://")) {
    return JSON.stringify({
      ok: false,
      errorCode: "DEGRADED_PAGE",
      category: "navigation",
      recoverable: true,
      retryable: true,
      reason: "error-page",
      ...(opts.pageId ? { pageId: opts.pageId } : {}),
      ...(cleanUrl ? { url: cleanUrl } : {}),
      error: msg,
      hint: L(
        "当前标签页处于浏览器错误页（chrome-error://），脚本错误属于降级状态产物而非业务页面缺陷；请检查服务可达性或调用 navigate_page / new_page 重建。",
        "Current tab is on a browser error page (chrome-error://); this script error reflects the degraded page rather than app logic. Re-navigate or call new_page.",
      ),
    });
  }
  if (/Illegal return statement/i.test(msg)) {
    return JSON.stringify({
      ok: false,
      errorCode: "EVAL_SYNTAX_ERROR",
      category: "arg",
      recoverable: true,
      retryable: false,
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      error: msg,
      hint: L(
        "顶层脚本不能直接使用 return；请包裹为函数，例如：() => { const v = ...; return v; }",
        "Top-level script cannot use bare `return`; wrap it in a function literal such as `() => { const v = ...; return v; }`",
      ),
    });
  }
  if (/await is only valid in async/i.test(msg)) {
    return JSON.stringify({
      ok: false,
      errorCode: "EVAL_SYNTAX_ERROR",
      category: "arg",
      recoverable: true,
      retryable: false,
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      error: msg,
      hint: L(
        "脚本含顶层 await；请包裹为 async () => { const v = await ...; return v; }",
        "Script contains top-level `await`; wrap it in `async () => { const v = await ...; return v; }`",
      ),
    });
  }
  if (/Converting circular structure|reference chain is too long|not serializable|JSHandle is not serializable|(?:couldn['’]?t|could not) be returned by value/i.test(msg)) {
    return JSON.stringify({
      ok: false,
      errorCode: "UNSERIALIZABLE_RESULT",
      category: "runtime",
      recoverable: true,
      retryable: false,
      reason: "unserializable",
      ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      error: msg,
      hint: L(
        "返回值含循环引用或 DOM 句柄无法序列化；请在脚本内投影为纯对象/数组后再返回",
        "Return value contains circular references or non-serializable handles; project plain fields before returning",
      ),
    });
  }
  return undefined;
}

/** 若错误属于可行动结构化类型（语法指导 / 不可序列化 / 降级错误页），返回诊断 JSON；否则返回 `undefined`。 */
export function classifyStructuredEvalError(
  err: unknown,
  opts?: { pageId?: string; pageUrl?: string },
): string | undefined {
  const rawMsg = err instanceof Error ? err.message : String(err ?? "");
  const msg = maskSensitiveInlineText(redactTextUrls(rawMsg, "full"));
  return buildStructuredEvalError(msg, opts);
}

/** 将 `evaluate_script` 异常转化为可读、带改写建议的结构化诊断文本或 JSON。 */
export function formatEvalError(
  err: unknown,
  _script: string,
  opts?: { pageId?: string; pageUrl?: string },
): string {
  const rawMsg = err instanceof Error ? err.message : String(err ?? "");
  const msg = maskSensitiveInlineText(redactTextUrls(rawMsg, "full"));
  return buildStructuredEvalError(msg, opts) ?? msg;
}

const CLIPBOARD_CALL_RE = /\bnavigator\s*\.\s*clipboard\b|\bexecCommand\s*\(\s*['"](?:copy|cut)['"]\s*\)/i;

/** 构造 `evaluate_script` 超时结构化结果（保留 `"脚本执行超时"` 兼容文本并诊断后台剪贴板阻塞）。 */
export async function buildEvalTimeoutResult(opts: {
  timeoutText: string;
  timeoutMs: number;
  script: string;
  page: Pick<Page, "evaluate" | "url" | "isClosed">;
  pageId?: string;
  tabVisible?: boolean;
  elapsedMs?: number;
  lastAwaitedStep?: string;
  recentConsole?: ReadonlyArray<{ level: string; text: string; ts: number }>;
}): Promise<string> {
  let clipboardBlocked = false;
  let hasFocus: boolean | undefined;
  let documentReadyState: string | undefined;
  const touchesClipboard = CLIPBOARD_CALL_RE.test(opts.script);
  if (touchesClipboard && !opts.page.isClosed()) {
    try {
      const probe = (await withTimeout(
        invokePageFn<{ hasFocus?: boolean; readyState?: string }>(
          opts.page,
          "() => ({ hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : true, readyState: document.readyState })",
        ),
        250,
        "timeout focus probe",
      )) as { hasFocus?: boolean; readyState?: string } | undefined;
      if (probe && typeof probe === "object") {
        if (typeof probe.hasFocus === "boolean") hasFocus = probe.hasFocus;
        if (typeof probe.readyState === "string") documentReadyState = probe.readyState;
      }
    } catch {
      /* 页面可能正忙于同步死循环，保留未定状态 */
    }
  }
  if (touchesClipboard && (hasFocus === false || opts.tabVisible === false)) {
    clipboardBlocked = true;
  }
  const pageUrl = (() => {
    try {
      return redactUrlForTool(opts.page.url());
    } catch {
      return "";
    }
  })();
  return JSON.stringify({
    ok: false,
    errorCode: "EVAL_TIMEOUT",
    category: "timeout",
    recoverable: true,
    retryable: true,
    error: opts.timeoutText,
    timedOut: true,
    timeoutMs: opts.timeoutMs,
    ...(typeof opts.elapsedMs === "number" ? { elapsedMs: opts.elapsedMs } : {}),
    ...(opts.lastAwaitedStep ? { lastAwaitedStep: opts.lastAwaitedStep } : {}),
    ...(opts.recentConsole?.length ? { recentConsole: opts.recentConsole } : {}),
    vmReset: false,
    pageContextAlive: !opts.page.isClosed(),
    ...(opts.pageId ? { pageId: opts.pageId } : {}),
    ...(pageUrl ? { url: pageUrl } : {}),
    ...(documentReadyState ? { documentReadyState } : {}),
    ...(hasFocus !== undefined ? { documentHasFocus: hasFocus } : {}),
    ...(opts.tabVisible !== undefined ? { tabVisible: opts.tabVisible } : {}),
    ...(clipboardBlocked
      ? {
          reason: "document-not-focused",
          hint: L(
            "后台标签页当前无文档焦点，浏览器 navigator.clipboard 读写会永久 pending 或被权限闸拦截；请打桩 navigator.clipboard 或先调用 show_page 聚焦后再试。",
            "Background tab lacks document focus, causing navigator.clipboard promises to stall or be denied; stub navigator.clipboard or call show_page first.",
          ),
        }
      : {
          hint: L(
            "本次超时仅中止了 Node 等待通道，页面内已触发的异步/副作用可能仍在继续运行；若脚本含写操作，重跑前请先读取页面状态变量，避免重复提交。",
            "Timed out waiting for the script; page execution may still be running in the tab. Check page state before retrying mutating scripts.",
          ),
        }),
  });
}
