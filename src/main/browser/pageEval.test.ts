import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { Page } from "playwright-core";
import * as ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import { fillBrowserSelector, fillBrowserUid, resolveSelectorPoint } from "./browserDomTools";
import { probePageEnvironment } from "./pageEnvironment";
import {
  buildEvalTimeoutResult,
  buildUserEvalExpression,
  classifyStructuredEvalError,
  invokePageFn,
  looksLikeUninvokedFunctionLiteral,
  stringifyEvalResult,
  unwrapUnserializableEvalResult,
  waitForPagePredicate,
  wrapUnserializableReturnJs,
} from "./pageEval";
import { runBrowserToolBody, type BrowserToolRunHost } from "./browserToolRunner";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { toolDef } from "./policy";

/** 静态 AST 扫描：查找 `*.evaluate(arg0, ...rest)` 或 `*.waitForFunction(arg0, ...)` 中以字符串当函数的 Playwright 陷阱。 */
export function findStringEvaluateAntiPatterns(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const stringConsts = new Map<string, string>();
  const objectPropConsts = new Map<string, string>();

  const unwrapExpr = (node: ts.Expression): ts.Expression => {
    let cur = node;
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };

  const resolveStaticString = (node: ts.Expression, depth = 0): string | undefined => {
    if (depth > 8) return undefined;
    const expr = unwrapExpr(node);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    if (ts.isTemplateExpression(expr)) {
      return expr.head.text + expr.templateSpans.map((sp) => ` __EXPR_HOLE__ ${sp.literal.text}`).join("");
    }
    if (ts.isIdentifier(expr)) return stringConsts.get(expr.text);
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      return objectPropConsts.get(`${expr.expression.text}.${expr.name.text}`);
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveStaticString(expr.left, depth + 1);
      const right = resolveStaticString(expr.right, depth + 1);
      if (left !== undefined && right !== undefined) return `${left}${right}`;
      if (left !== undefined) return `${left} __EXPR_HOLE__ `;
      if (right !== undefined) return ` __EXPR_HOLE__ ${right}`;
    }
    return undefined;
  };

  const isConstVar = (decl: ts.VariableDeclaration): boolean => {
    const list = decl.parent;
    return Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0);
  };

  const collectConsts = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isConstVar(node)) {
      const init = unwrapExpr(node.initializer);
      if (ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
            const val = resolveStaticString(prop.initializer);
            if (val !== undefined) {
              objectPropConsts.set(`${node.name.text}.${prop.name.text}`, val);
            }
          }
        }
      } else {
        const lit = resolveStaticString(init);
        if (lit !== undefined) stringConsts.set(node.name.text, lit);
      }
    }
    ts.forEachChild(node, collectConsts);
  };
  collectConsts(sf);

  const expandStringBranches = (node: ts.Expression): string[] => {
    const expr = unwrapExpr(node);
    if (ts.isConditionalExpression(expr)) {
      return [...expandStringBranches(expr.whenTrue), ...expandStringBranches(expr.whenFalse)];
    }
    const resolved = resolveStaticString(expr);
    return resolved !== undefined ? [resolved] : [];
  };

  const isUndefinedExpr = (node: ts.Expression | undefined): boolean => {
    if (!node) return true;
    const expr = unwrapExpr(node);
    return (ts.isIdentifier(expr) && expr.text === "undefined") || ts.isVoidExpression(expr);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if ((method === "evaluate" || method === "waitForFunction") && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]!;
        const branches = expandStringBranches(arg0);
        if (branches.length > 0) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          // 1) 任何多参 evaluate(strExpr, arg) 在 Playwright 里都会静默丢弃 arg
          if (method === "evaluate" && node.arguments.length >= 2) {
            hits.push(`${filePath}:${line}: evaluate(string, arg) silently drops arg in Playwright`);
          }
          // 2) waitForFunction(strExpr, arg) 若传非 undefined 实参会被当成 arg，传参错位
          if (method === "waitForFunction" && node.arguments.length >= 2 && !isUndefinedExpr(node.arguments[1])) {
            hits.push(`${filePath}:${line}: waitForFunction(string, arg) misbinds argument in Playwright`);
          }
          // 3) waitForFunction(strExpr, arg?) 若传了裸函数字面量而未自调用会直接判真
          if (method === "waitForFunction" && branches.some((b) => looksLikeUninvokedFunctionLiteral(b))) {
            hits.push(`${filePath}:${line}: waitForFunction(stringFn) immediately resolves truthy in Playwright`);
          }
          // 4) 单参 evaluate(strExpr) 直接传入未自调用函数字面量
          if (method === "evaluate" && node.arguments.length === 1 && branches.some((b) => looksLikeUninvokedFunctionLiteral(b))) {
            hits.push(`${filePath}:${line}: evaluate(uninvokedStringFn) never executes function in Playwright`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function collectProductTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__fixtures__" || entry.name === "node_modules") continue;
      out.push(...collectProductTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("pageEval — Playwright 字符串函数陷阱防护与静态 AST 守卫", () => {
  it("looksLikeUninvokedFunctionLiteral 精确区分裸函数字面量与已调用 IIFE / 普通表达式", () => {
    expect(looksLikeUninvokedFunctionLiteral("() => 42")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("async () => { return 1; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("x => x + 1")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("(() => 42)")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("function() { return 42; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("async function run() { return 42; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("/* lead */\n() => { document.title = 'X'; };")).toBe(true);

    // 已经自调用的 IIFE 与普通表达式绝不二次包装
    expect(looksLikeUninvokedFunctionLiteral("(() => 42)()")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("(async () => 42)()")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("(function() { return 42; })()")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("(function() { return 42; }())")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("42")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("document.title")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("foo()")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("(x => x)(5)")).toBe(false);
  });

  it("buildUserEvalExpression 在真实 JS 引擎下正确执行 0 参箭头函数、副作用与 IIFE，不静默返回 null", async () => {
    let title = "before";
    const g = globalThis as Record<string, unknown>;
    g.__testEvalState = { title };
    try {
      const exprArrow = buildUserEvalExpression("() => 42");
      expect(await (0, eval)(exprArrow)).toBe(42);

      const exprSideEffect = buildUserEvalExpression("() => { globalThis.__testEvalState.title = 'SIDE_EFFECT'; return 'ok'; }");
      expect(await (0, eval)(exprSideEffect)).toBe("ok");
      expect((g.__testEvalState as { title: string }).title).toBe("SIDE_EFFECT");

      const exprDecl = buildUserEvalExpression("function named() { return 99; }");
      expect(await (0, eval)(exprDecl)).toBe(99);

      // 已有 IIFE 只执行一次（不二次套壳）
      let count = 0;
      g.__bump = () => ++count;
      const exprIife = buildUserEvalExpression("(() => globalThis.__bump())()");
      expect(exprIife).toBe("(() => globalThis.__bump())()");
      expect((0, eval)(exprIife)).toBe(1);
      expect(count).toBe(1);
    } finally {
      delete g.__testEvalState;
      delete g.__bump;
    }
  });

  it("invokePageFn 与 waitForPagePredicate 将函数源码与参数编译为单参 IIFE 执行（且不走 waitForFunction 避免 CSP eval）", async () => {
    const evalSpy = vi.fn(async (expr: string) => (0, eval)(expr));
    const waitSpy = vi.fn(async () => {
      throw new Error("EvalError: unsafe-eval blocked");
    });
    const fakePage = { evaluate: evalSpy, waitForFunction: waitSpy } as unknown as Page;

    const sum = await invokePageFn<number>(fakePage, "(a, b) => a + b", 19, 23);
    expect(sum).toBe(42);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(evalSpy.mock.calls[0]?.length).toBe(1);

    const ready = await waitForPagePredicate(fakePage, "(x, y) => x === y", ["ok", "ok"], { timeout: 500 });
    expect(ready).toBe(true);
    expect(evalSpy).toHaveBeenCalledTimes(2);
    expect(waitSpy).not.toHaveBeenCalled();

    // 轮询 + 导航上下文瞬断重试直至条件满足
    let attempt = 0;
    const pollingPage = {
      isClosed: () => false,
      evaluate: vi.fn(async () => {
        attempt++;
        if (attempt === 1) return false;
        if (attempt === 2) throw new Error("Execution context was destroyed, most likely because of a navigation");
        return true;
      }),
    } as unknown as Page;
    expect(await waitForPagePredicate(pollingPage, "() => true", [], { timeout: 1_000 })).toBe(true);
    expect(attempt).toBe(3);

    // 超时与非瞬断错误、页面关闭/帧分离均及时拒绝；timeout: 0 表示不限时（仍受 isClosed 约束）
    const alwaysFalse = { isClosed: () => false, evaluate: vi.fn(async () => false) } as unknown as Page;
    await expect(waitForPagePredicate(alwaysFalse, "() => false", [], { timeout: 80 })).rejects.toThrow(/Timeout 80ms/);
    const closedPage = { isClosed: () => true, evaluate: vi.fn(async () => false) } as unknown as Page;
    await expect(waitForPagePredicate(closedPage, "() => false", [], { timeout: 1_000 })).rejects.toThrow(/closed/i);
    const detachedFrame = { isDetached: () => true, evaluate: vi.fn(async () => false) } as unknown as Page;
    await expect(waitForPagePredicate(detachedFrame, "() => false", [], { timeout: 1_000 })).rejects.toThrow(/closed/i);
    const fatalPage = { isClosed: () => false, evaluate: vi.fn(async () => { throw new Error("boom"); }) } as unknown as Page;
    await expect(waitForPagePredicate(fatalPage, "() => true", [], { timeout: 1_000 })).rejects.toThrow("boom");

    // P2-5：timeout === 0 保留 Playwright 不限时语义（可控时钟推进超过 30s 仍保持 pending，释放后返回 true）
    vi.useFakeTimers();
    try {
      let releaseZero!: (v: boolean) => void;
      const zeroPage = {
        isClosed: () => false,
        evaluate: vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              releaseZero = resolve;
            }),
        ),
      } as unknown as Page;
      let zeroSettled = false;
      const zeroPromise = waitForPagePredicate(zeroPage, "() => true", [], { timeout: 0 }).then((v) => {
        zeroSettled = true;
        return v;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(zeroSettled).toBe(false);
      releaseZero(true);
      expect(await zeroPromise).toBe(true);

      // 负数与 NaN 默认回落 30_000ms
      for (const badTimeout of [-5, Number.NaN]) {
        const defaultPage = { isClosed: () => false, evaluate: vi.fn(async () => false) } as unknown as Page;
        const p = waitForPagePredicate(defaultPage, "() => false", [], { timeout: badTimeout });
        const assertion = expect(p).rejects.toThrow(/Timeout 30000ms/);
        await vi.advanceTimersByTimeAsync(30_000);
        await assertion;
      }
    } finally {
      vi.useRealTimers();
    }

    // P2-6 & Round 2 P2-3：先发生导航瞬断、随后 evaluate 永久挂起 → 透出 lastTransientErr 且不嵌套重复
    let hangCall = 0;
    const hangAfterTransient = {
      isClosed: () => false,
      evaluate: vi.fn(async () => {
        hangCall++;
        if (hangCall === 1) throw new Error("Execution context was destroyed, most likely because of a navigation");
        return new Promise<boolean>(() => undefined);
      }),
    } as unknown as Page;
    let hangMsg = "";
    try {
      await waitForPagePredicate(hangAfterTransient, "() => true", [], { timeout: 120 });
    } catch (err) {
      hangMsg = err instanceof Error ? err.message : String(err);
    }
    expect(hangMsg).toMatch(/Timeout 120ms.*last error: Execution context was destroyed/);
    expect(hangMsg.match(/Timeout 120ms/g)).toHaveLength(1);
    expect(hangMsg.match(/last error:/g)).toHaveLength(1);

    // async predicate 布尔化验证
    expect(await waitForPagePredicate(fakePage, "async (v) => v", ["truthy"], { timeout: 200 })).toBe(true);
  });

  it("回归：wait_for({ text }) 绕开严格 CSP unsafe-eval；fill 正确区分可编辑 textarea/contenteditable combobox 与 readonly/div 下拉框", async () => {
    // 1) wait_for({ text }) 真实执行编译后的 IIFE（覆盖 false → true、文本缺失超时、且零 waitForFunction 调用）
    const waitFnSpy = vi.fn(async () => {
      throw new Error("EvalError: Evaluating a string as JavaScript violates Content Security Policy 'unsafe-eval'");
    });
    const fakeDoc = { body: { innerText: "加载中" } };
    let evalCount = 0;
    const evalReal = async (expr: unknown) => {
      evalCount++;
      if (evalCount === 2) fakeDoc.body.innerText = "百度一下，你就知道";
      const fn = new Function("document", `return (${String(expr)});`);
      return fn(fakeDoc);
    };
    const cspPage = new FakePage("csp-wait", {
      url: "https://www.bing.com/",
      evaluate: evalReal,
    });
    vi.spyOn(cspPage, "waitForFunction").mockImplementation(waitFnSpy);
    const { bucket: cspRef } = createTestPageSession(cspPage as unknown as Page, { pageId: "p-csp" });
    const cspHost = {
      host: { mode: "managed" },
      pages: new Map([["s1", cspRef]]),
      screencasts: new Map(),
      ledger: { idOf: () => "p-csp" },
      sessionGate: { epochOf: () => 1, assertWriteAllowed: () => undefined },
      pageGuard: () => ({ stale: () => false }),
      refFor: () => cspRef,
      sessionPage: async () => cspPage,
      applyBuiltinBackgroundViewport: () => undefined,
    } as unknown as BrowserToolRunHost;
    const waitRes = await runBrowserToolBody(
      cspHost,
      "s1",
      toolDef("wait_for")!,
      { text: "百度", state: "visible", timeoutMs: 1_000 },
      undefined,
      false,
      1,
      undefined,
      { write: false },
      cspPage as unknown as Page,
    );
    expect(waitRes.isError).toBeFalsy();
    expect(evalCount).toBe(2);
    expect(waitFnSpy).not.toHaveBeenCalled();

    // 文本缺失时必须真实超时失败（不假成功）
    fakeDoc.body.innerText = "其他页面内容";
    const missPage = new FakePage("csp-miss", {
      url: "https://www.bing.com/",
      evaluate: async (expr: unknown) => new Function("document", `return (${String(expr)});`)(fakeDoc),
    });
    await expect(
      waitForPagePredicate(
        missPage as unknown as Page,
        "(t) => Boolean(document.body && document.body.innerText.includes(t))",
        ["不存在文本"],
        { timeout: 100 },
      ),
    ).rejects.toThrow(/Timeout 100ms/);

    // 2) fillBrowserSelector 与 fillBrowserUid 全矩阵：可编辑 input/textarea/contenteditable combobox 走文本填值；
    //    readonly / aria-readonly / div / .el-select/.ant-select/.el-cascader 嵌套仍走 custom-select
    const makeMockEl = (
      tag: string,
      opts?: { role?: string; readOnly?: boolean; ariaReadOnly?: string; contentEditable?: string; isContentEditable?: boolean; closestSelect?: string },
    ) => {
      const dispatched: string[] = [];
      return {
        tagName: tag.toUpperCase(),
        isConnected: true,
        disabled: false,
        readOnly: Boolean(opts?.readOnly),
        isContentEditable: Boolean(opts?.isContentEditable),
        value: "",
        textContent: "",
        dispatched,
        focus: vi.fn(),
        closest: (sel: string) =>
          opts?.closestSelect && sel.includes(opts.closestSelect)
            ? { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }) }
            : null,
        getAttribute: (name: string) => {
          if (name === "role") return opts?.role ?? null;
          if (name === "aria-readonly") return opts?.ariaReadOnly ?? null;
          if (name === "contenteditable") return opts?.contentEditable ?? null;
          return null;
        },
        hasAttribute: (name: string) => name === "readonly" && Boolean(opts?.readOnly),
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 200, height: 40 }),
        dispatchEvent: (ev: Event) => {
          dispatched.push(ev.type);
          return true;
        },
        ownerDocument: { defaultView: { parent: null, frameElement: null } },
      };
    };

    const runSelectorFill = (el: ReturnType<typeof makeMockEl>, value: string) => {
      const fakeTarget = {
        $eval: async (_sel: string, fn: (raw: unknown, arg: unknown) => unknown, arg: unknown) => fn(el, arg),
        mouse: { move: vi.fn(), click: vi.fn() },
        evaluate: async () => null,
      } as unknown as Page;
      return fillBrowserSelector(fakeTarget, "#sb_form_q", value);
    };

    // 正例：可编辑 textarea / input / contenteditable="true" / contenteditable="" 的 combobox 均直接填值成功
    const bingTa = makeMockEl("textarea", { role: "combobox" });
    expect(await runSelectorFill(bingTa, "百度")).toBeUndefined();
    expect(bingTa.value).toBe("百度");
    expect(bingTa.dispatched).toEqual(["input", "change"]);

    const inputCombo = makeMockEl("input", { role: "combobox" });
    expect(await runSelectorFill(inputCombo, "百度")).toBeUndefined();
    expect(inputCombo.value).toBe("百度");

    const ceCombo = makeMockEl("div", { role: "combobox", contentEditable: "true", isContentEditable: true });
    expect(await runSelectorFill(ceCombo, "百度")).toBeUndefined();
    expect(ceCombo.textContent).toBe("百度");

    const ceEmptyCombo = makeMockEl("div", { role: "combobox", contentEditable: "", isContentEditable: true });
    expect(await runSelectorFill(ceEmptyCombo, "百度")).toBeUndefined();
    expect(ceEmptyCombo.textContent).toBe("百度");

    // 反例：readonly / aria-readonly / div / contenteditable="false" / .el-select/.ant-select/.el-cascader 仍走 custom-select
    for (const bad of [
      makeMockEl("input", { role: "combobox", readOnly: true }),
      makeMockEl("textarea", { role: "combobox", readOnly: true }),
      makeMockEl("textarea", { role: "combobox", ariaReadOnly: "true" }),
      makeMockEl("div", { role: "combobox" }),
      makeMockEl("div", { role: "combobox", contentEditable: "false" }),
      makeMockEl("textarea", { role: "combobox", closestSelect: ".el-select" }),
      makeMockEl("input", { role: "combobox", closestSelect: ".ant-select" }),
      makeMockEl("input", { role: "combobox", closestSelect: ".el-cascader" }),
    ]) {
      expect(await runSelectorFill(bad, "百度")).toMatch(/下拉|Dropdown/);
    }

    // fillBrowserUid 路径同步验证（经 CDP Runtime.callFunctionOn 执行）
    const makeUidDomHost = (el: ReturnType<typeof makeMockEl>) => {
      const cdp = {
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "f1", loaderId: "loader-1" } } };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
          if (method === "DOM.describeNode") {
            return { node: { nodeName: el.tagName, attributes: [] } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "Runtime.callFunctionOn") {
            const decl = String(params?.functionDeclaration ?? "");
            const args = (params?.arguments as Array<{ value?: unknown }> | undefined)?.map((a) => a.value) ?? [];
            const fn = new Function(
              "HTMLTextAreaElement",
              "HTMLInputElement",
              `return (${decl});`,
            )({ prototype: {} }, { prototype: {} }) as (...a: unknown[]) => unknown;
            return { result: { value: fn.apply(el, args) } };
          }
          return {};
        }),
      };
      const uidRef = {
        uidRegistry: {
          resolve: (uid: number) => (uid === 33 ? "f1@loader-1_101" : undefined),
          fingerprintOf: () => undefined,
        },
      } as unknown as Parameters<typeof fillBrowserUid>[1];
      const fakePage = {
        mouse: { move: vi.fn(), click: vi.fn() },
        evaluate: async () => null,
      } as unknown as Page;
      return { domHost: { getPageCdp: async () => cdp as never }, uidRef, fakePage };
    };

    const bingUidTa = makeMockEl("textarea", { role: "combobox" });
    const h1 = makeUidDomHost(bingUidTa);
    expect(await fillBrowserUid(h1.domHost, h1.uidRef, h1.fakePage, 33, "百度")).toBeUndefined();
    expect(bingUidTa.value).toBe("百度");
    expect(bingUidTa.dispatched).toEqual(["input", "change"]);

    const ceUidCombo = makeMockEl("div", { role: "combobox", contentEditable: "true", isContentEditable: true });
    const hCe = makeUidDomHost(ceUidCombo);
    expect(await fillBrowserUid(hCe.domHost, hCe.uidRef, hCe.fakePage, 33, "百度")).toBeUndefined();
    expect(ceUidCombo.textContent).toBe("百度");

    for (const bad of [
      makeMockEl("textarea", { role: "combobox", readOnly: true }),
      makeMockEl("textarea", { role: "combobox", ariaReadOnly: "true" }),
      makeMockEl("textarea", { role: "combobox", closestSelect: ".el-select" }),
    ]) {
      const hBad = makeUidDomHost(bad);
      expect(await fillBrowserUid(hBad.domHost, hBad.uidRef, hBad.fakePage, 33, "百度")).toMatch(/下拉|Dropdown/);
    }
  });

  it("classifyStructuredEvalError、unwrapUnserializableEvalResult 与 buildEvalTimeoutResult 输出可执行结构化诊断", async () => {
    const unserial = unwrapUnserializableEvalResult({ __csEvalErr: "unserializable", type: "HTMLDivElement" }, "p1");
    expect(unserial?.error).toBe(true);
    expect(JSON.parse(unserial!.json)).toMatchObject({
      errorCode: "UNSERIALIZABLE_RESULT",
      reason: "unserializable",
      type: "HTMLDivElement",
      pageId: "p1",
    });

    const retErr = classifyStructuredEvalError(new Error("SyntaxError: Illegal return statement"), { pageId: "p1" });
    expect(JSON.parse(retErr!)).toMatchObject({ errorCode: "EVAL_SYNTAX_ERROR", pageId: "p1" });
    expect(retErr).toContain("() =>");

    const awaitErr = classifyStructuredEvalError(new Error("SyntaxError: await is only valid in async functions"));
    expect(awaitErr).toContain("async () =>");

    const degradedErr = classifyStructuredEvalError(new Error("SecurityError: localStorage denied"), {
      pageId: "p2",
      pageUrl: "chrome-error://chromewebdata/",
    });
    expect(JSON.parse(degradedErr!)).toMatchObject({ errorCode: "DEGRADED_PAGE", reason: "error-page", pageId: "p2" });

    // 后台剪贴板挂起诊断（模拟 Chromium 后台 WCV 即使无 focus probe 也已知 tabVisible=false）
    const fakeBgPage = {
      url: () => "https://app.example/list?token=secret",
      isClosed: () => false,
      evaluate: vi.fn(async (_expr: string) => (0, eval)(`({ hasFocus: false, readyState: "complete" })`)),
    } as unknown as Page;
    const clipTimeout = await buildEvalTimeoutResult({
      timeoutText: "脚本执行超时（30s 未返回）",
      timeoutMs: 30_000,
      script: "async () => { await navigator.clipboard.writeText('x'); }",
      page: fakeBgPage,
      pageId: "p3",
      tabVisible: false,
    });
    expect(JSON.parse(clipTimeout)).toMatchObject({
      errorCode: "EVAL_TIMEOUT",
      category: "timeout",
      recoverable: true,
      retryable: true,
      reason: "document-not-focused",
      timedOut: true,
      pageContextAlive: true,
      pageId: "p3",
      tabVisible: false,
    });
    expect(clipTimeout).not.toContain("secret");
  });

  it("SCR-02：表达式 DOM、嵌套 DOM/circular、CDP by-value 错误与特殊 Primitive 均结构化且不二次崩", async () => {
    // 变异点：buildUserEvalExpression 只包装裸函数而漏掉 document.body → 首个 sentinel 断言红。
    class FakeBody {
      nodeType = 1;
      nodeName = "BODY";
      cloneNode(): this { return this; }
    }
    const body = new FakeBody();
    const fakeDocument = { body };
    const evalWithDocument = async (script: string) => {
      const expression = buildUserEvalExpression(script);
      return new Function("document", "window", `return (${expression});`)(fakeDocument, undefined) as Promise<unknown>;
    };
    const directDom = await evalWithDocument("document.body");
    expect(directDom).toMatchObject({ __csEvalErr: "unserializable", type: "FakeBody" });
    expect(JSON.parse(unwrapUnserializableEvalResult(directDom, "p-dom")!.json)).toMatchObject({
      errorCode: "UNSERIALIZABLE_RESULT",
      type: "FakeBody",
      pageId: "p-dom",
    });

    // 变异点：wrapUnserializableReturnJs 只查顶层 Node、不递归/不查环 → nested/circular 断言红。
    const nestedDom = await evalWithDocument("() => ({ outer: { node: document.body } })");
    expect(nestedDom).toMatchObject({ __csEvalErr: "unserializable", type: "FakeBody", path: "$.outer.node" });
    const circular = await evalWithDocument("() => { const a = {}; a.self = a; return a; }");
    expect(circular).toMatchObject({ __csEvalErr: "unserializable", type: "Circular", path: "$.self" });
    const directCircular: { self?: unknown } = {};
    directCircular.self = directCircular;
    expect(JSON.parse(stringifyEvalResult(directCircular, "p-cycle"))).toMatchObject({
      errorCode: "UNSERIALIZABLE_RESULT",
      type: "Circular",
      path: "$.self",
    });

    // 变异点：classifyStructuredEvalError 漏掉 CDP couldn't be returned by value → structured 为 undefined，本断言红。
    const cdpError = classifyStructuredEvalError(new Error("Object couldn't be returned by value"), { pageId: "p-cdp" });
    expect(JSON.parse(cdpError!)).toMatchObject({ errorCode: "UNSERIALIZABLE_RESULT", pageId: "p-cdp" });

    // 变异点：runner 辅助继续裸 JSON.stringify → BigInt 抛错，function/Symbol 产生 undefined，本组断言红。
    for (const value of [1n, Symbol("token"), () => 1, { nested: 2n }]) {
      const text = stringifyEvalResult(value, "p-primitive");
      expect(() => JSON.parse(text)).not.toThrow();
      expect(JSON.parse(text)).toMatchObject({ errorCode: "UNSERIALIZABLE_RESULT", pageId: "p-primitive" });
    }
    expect(stringifyEvalResult({ ok: true, rows: [1, 2] })).toBe('{"ok":true,"rows":[1,2]}');
  });

  it("resolveSelectorPoint 使用 invokePageFn 且区分 matched=0 与隐藏候选（S-7 #5）", async () => {
    const docNodes: Record<string, Array<{ tagName: string; className: string; display: string; rect: { left: number; top: number; width: number; height: number } }>> = {
      "#box": [{ tagName: "DIV", className: "box primary", display: "block", rect: { left: 300, top: 200, width: 200, height: 60 } }],
      ".hidden-only": [{ tagName: "BUTTON", className: "el-btn", display: "none", rect: { left: 0, top: 0, width: 0, height: 0 } }],
      "#none": [],
    };
    const fakeDomEval = {
      evaluate: vi.fn(async (expr: string) => {
        const prevDoc = (globalThis as Record<string, unknown>).document;
        const prevWin = (globalThis as Record<string, unknown>).window;
        const prevCs = (globalThis as Record<string, unknown>).getComputedStyle;
        (globalThis as Record<string, unknown>).window = { innerWidth: 1920, innerHeight: 1080 };
        (globalThis as Record<string, unknown>).getComputedStyle = (el: { display: string }) => ({ display: el.display, visibility: "visible" });
        (globalThis as Record<string, unknown>).document = {
          querySelectorAll: (sel: string) =>
            (docNodes[sel] ?? []).map((n) => ({
              tagName: n.tagName,
              className: n.className,
              display: n.display,
              scrollIntoView: () => {},
              getBoundingClientRect: () => n.rect,
            })),
        };
        try {
          return (0, eval)(expr);
        } finally {
          (globalThis as Record<string, unknown>).document = prevDoc;
          (globalThis as Record<string, unknown>).window = prevWin;
          (globalThis as Record<string, unknown>).getComputedStyle = prevCs;
        }
      }),
    } as unknown as Page;

    expect(await resolveSelectorPoint(fakeDomEval, "#box", 10, 10)).toEqual({ x: 310, y: 210, width: 200, height: 60 });
    expect(await resolveSelectorPoint(fakeDomEval, "#none")).toEqual({
      error: expect.stringContaining("matched=0"),
    });
    expect(await resolveSelectorPoint(fakeDomEval, ".hidden-only")).toEqual({
      error: expect.stringMatching(/matched=1.*button\.el-btn/),
    });
  });

  it("evaluate_script：args 省略/空数组仍真实执行箭头函数（S-8F），且 SPA pushState 不截断返回值（S-3）", async () => {
    // 模拟真实 Playwright：仅单参且非 function 时直接 eval(expr)，传第2参会抛或被忽略
    const page = new FakePage("eval-s8f", {
      url: "https://app.example/#/list",
      evaluate: async (fnOrExpr) => {
        const val = (0, eval)(String(fnOrExpr));
        return typeof val === "function" ? undefined : val; // 精确复刻 Playwright 对裸字符串箭头函数不调用的语义！
      },
    });
    const { bucket: ref } = createTestPageSession(page as unknown as Page, { pageId: "p-1" });
    const host = {
      host: { mode: "managed" },
      pages: new Map([["s1", ref]]),
      screencasts: new Map(),
      ledger: { idOf: () => "p-1" },
      sessionGate: { epochOf: () => 1, assertWriteAllowed: () => undefined },
      pageGuard: () => ({ stale: () => false }),
      refFor: () => ref,
      sessionPage: async () => page,
      applyBuiltinBackgroundViewport: () => undefined,
      beginActionScope: (_sid: string, _ref: unknown, activePage: Page) => ({
        activePage,
        interrupted: false,
        outcome: { navigated: false, url: activePage.url(), popups: [], dialogTypes: [], dialogOpen: false, pageClosed: false },
      }),
      scoped: async (_sid: string, _ref: unknown, _scope: unknown, _exec: unknown, fn: () => Promise<unknown>) => fn(),
      maybeAppendSnapshot: async (_ref: unknown, _p: unknown, base: string) => base,
      refreshPageInfo: async () => undefined,
      admitSavePath: undefined,
    } as unknown as BrowserToolRunHost;
    const def = toolDef("evaluate_script")!;

    // 1) 省略 args 传入 () => 42 必须真实执行并返回 42（修复前返回 null）
    const r1 = await runBrowserToolBody(host, "s1", def, { script: "() => 42" }, undefined, false, 1, undefined, { write: true }, page as unknown as Page);
    expect(r1.isError).toBeUndefined();
    expect(r1.content[0]?.type === "text" ? r1.content[0].text : "").toBe("42");

    // 2) 空 args: [] 传入 () => 88 也必须真实执行
    const r2 = await runBrowserToolBody(host, "s1", def, { script: "() => 88", args: [] }, undefined, false, 1, undefined, { write: true }, page as unknown as Page);
    expect(r2.content[0]?.type === "text" ? r2.content[0].text : "").toBe("88");

    // 3) S-3：脚本触发 SPA 软导航（scope.outcome.navigated=true 但执行上下文未被销毁）时绝不伪造 { navigated: true }
    const spaHost = {
      ...host,
      beginActionScope: (_sid: string, _ref: unknown, activePage: Page) => ({
        activePage,
        interrupted: false,
        outcome: { navigated: true, navUrl: "https://app.example/#/detail", url: "https://app.example/#/detail", popups: [], dialogTypes: [], dialogOpen: false, pageClosed: false },
      }),
    } as unknown as BrowserToolRunHost;
    const r3 = await runBrowserToolBody(spaHost, "s1", def, { script: "() => undefined" }, undefined, false, 1, undefined, { write: true }, page as unknown as Page);
    const t3 = r3.content[0]?.type === "text" ? r3.content[0].text : "";
    expect(t3).not.toContain('"navigated":true');
    expect(t3).toContain("null");
  });

  it("静态 AST 守卫：产品代码中零 Playwright evaluate/waitForFunction 字符串箭头函数陷阱（+ 负例自检）", () => {
    // 负例自检：证实扫描器真的能抓出全部常见及变形违规写法（模板插值、as const、括号、拼接、属性常量、条件分支）
    const badSample = `
      const FN_CONST = "() => 7";
      const SCRIPTS = { arrow: "() => 9" };
      await page.evaluate("(s) => !!document.querySelector(s)", sel);
      await page.evaluate(FN_CONST, sel);
      await page.waitForFunction("(t) => document.body.innerText.includes(t)", text);
      await page.evaluate("() => 42");
      await page.evaluate(\`() => { const x = \${val}; return x; }\`);
      await page.evaluate("() => 1" as const);
      await page.evaluate(("() => 2"));
      await page.evaluate("(x) => " + body, arg);
      await page.evaluate(SCRIPTS.arrow);
    `;
    const sampleViolations = findStringEvaluateAntiPatterns("virtual-bad.ts", badSample);
    expect(sampleViolations).toHaveLength(10);

    const roots = [
      join(process.cwd(), "src/main/browser"),
      join(process.cwd(), "src/main/webbrowser"),
    ];
    const allViolations: string[] = [];
    for (const dir of roots) {
      for (const file of collectProductTsFiles(dir)) {
        const rel = relative(process.cwd(), file).replace(/\\/g, "/");
        allViolations.push(...findStringEvaluateAntiPatterns(rel, readFileSync(file, "utf8")));
      }
    }
    expect(allViolations).toEqual([]);
  });

  it("CSP 无 eval 包装、正则字面量/尾注释识别、domSignature URL 脱敏与 allowNavigation 同步导航", async () => {
    // 1) buildUserEvalExpression 不依赖 (0, eval)，适配 CSP 禁用 unsafe-eval
    const wrappedArrow = buildUserEvalExpression("() => 42");
    expect(wrappedArrow).not.toContain("eval(");
    expect(await (0, eval)(wrappedArrow)).toBe(42);

    // 2) 正则字面量（含 if/while 条件括号后的正则）、async 参数/注释边界与尾注释识别
    expect(looksLikeUninvokedFunctionLiteral("() => /'/.test('a')")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => /^https?:\\/\\//.test('https://a')")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => /[}]/.test('}')")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => { if (x) /'/.test('a'); return 1; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => { if (a && (b || c)) /[}]/.test('}'); return 1; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => 42 // trailing comment")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("async => async + 1")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("async/*note*/function() { return 1; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("const a = 1; a + 1")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("() => 1, 2")).toBe(false);

    // 2.1) 跨源 Window（读 .nodeType/.document 抛 SecurityError）与业务 JSON 错误不误判
    const wrappedXOrigin = buildUserEvalExpression("() => globalThis.__fakeCrossOriginWin");
    const fakeCrossWin: Record<string, unknown> = {};
    fakeCrossWin.window = fakeCrossWin;
    Object.defineProperty(fakeCrossWin, "nodeType", {
      get() {
        const e = new Error("Blocked a frame with origin");
        e.name = "SecurityError";
        throw e;
      },
    });
    Object.defineProperty(fakeCrossWin, "document", {
      get() {
        const e = new Error("Blocked a frame with origin");
        e.name = "SecurityError";
        throw e;
      },
    });
    (globalThis as Record<string, unknown>).__fakeCrossOriginWin = fakeCrossWin;
    try {
      expect(await (0, eval)(wrappedXOrigin)).toEqual({ __csEvalErr: "unserializable", type: "Window" });
    } finally {
      delete (globalThis as Record<string, unknown>).__fakeCrossOriginWin;
    }
    expect(classifyStructuredEvalError(new Error('{"code":500,"msg":"ok"}'))).toBeUndefined();

    // 3) domSignature 仅哈希脱敏后 URL 且剔除 hash 片段
    const page1 = new FakePage("env-secret", {
      url: "https://env.example/app?token=SECRET_ONE#frag1",
      evaluate: () => ({
        pageVisible: true,
        documentVisible: true,
        innerWidth: 1280,
        innerHeight: 720,
        devicePixelRatio: 1,
        readyState: "complete",
        url: "https://env.example/app?token=SECRET_ONE#frag1",
        domNodeCount: 5,
        bodyTextLength: 10,
        domSignature: "5:10:Demo ?token=SECRET_TITLE",
      }),
    });
    const page2 = new FakePage("env-secret-2", {
      url: "https://env.example/app?token=SECRET_TWO#frag2",
      evaluate: () => ({
        pageVisible: true,
        documentVisible: true,
        innerWidth: 1280,
        innerHeight: 720,
        devicePixelRatio: 1,
        readyState: "complete",
        url: "https://env.example/app?token=SECRET_TWO#frag2",
        domNodeCount: 5,
        bodyTextLength: 10,
        domSignature: "5:10:Demo ?token=SECRET_TITLE",
      }),
    });
    const env1 = await probePageEnvironment(page1 as unknown as Page);
    const env2 = await probePageEnvironment(page2 as unknown as Page);
    expect(env1?.domSignature).toBe(env2?.domSignature);
    expect(env1?.domSignature).not.toContain("SECRET");
    expect(env1?.domSignature).not.toContain("frag1");

    // 4) evaluate_script allowNavigation=true 且同步返回 undefined 但触发了导航 → 返回 { navigated: true } 且 URL 已脱敏
    const navPage = new FakePage("eval-sync-nav", {
      url: "https://app.example/next?token=TOP_SECRET#hash",
      evaluate: () => undefined,
    });
    const { bucket: navRef } = createTestPageSession(navPage as unknown as Page, { pageId: "p-nav" });
    const navHost = {
      host: { mode: "managed" },
      pages: new Map([["s1", navRef]]),
      screencasts: new Map(),
      ledger: { idOf: () => "p-nav" },
      sessionGate: { epochOf: () => 1, assertWriteAllowed: () => undefined },
      pageGuard: () => ({ stale: () => false }),
      refFor: () => navRef,
      sessionPage: async () => navPage,
      applyBuiltinBackgroundViewport: () => undefined,
      beginActionScope: (_sid: string, _ref: unknown, activePage: Page) => ({
        activePage,
        interrupted: false,
        outcome: { navigated: true, url: "https://app.example/next?token=TOP_SECRET#hash", popups: [], dialogTypes: [], dialogOpen: false, pageClosed: false },
      }),
      scoped: async (_sid: string, _ref: unknown, _scope: unknown, _exec: unknown, fn: () => Promise<unknown>) => fn(),
      maybeAppendSnapshot: async (_ref: unknown, _p: unknown, base: string) => base,
      refreshPageInfo: async () => undefined,
    } as unknown as BrowserToolRunHost;
    const syncNavRes = await runBrowserToolBody(
      navHost,
      "s1",
      toolDef("evaluate_script")!,
      { script: "() => undefined", allowNavigation: true, timeoutMs: 2_500 },
      undefined,
      false,
      1,
      undefined,
      { write: true },
      navPage as unknown as Page,
    );
    const syncText = syncNavRes.content[0]?.type === "text" ? syncNavRes.content[0].text : "";
    expect(syncText).toContain('"navigated":true');
    expect(syncText).not.toContain("TOP_SECRET");
    expect(syncText).not.toContain("#hash");
  });

  it("Review 回归：scanner 正确区分对象/点号属性后的除法与块后正则、ASI 换行与 cloneNode 哨兵", () => {
    // 1) 对象字面量后与 `.keyword` 属性访问后的 `/` 必须按除号扫描，不得误吞至结尾
    expect(looksLikeUninvokedFunctionLiteral("() => ({ a: 1 } / 2)")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => { const x = {} / 2; return x; }")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => obj.return / 2")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => obj?.in / 2")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => obj.if(x) / 2")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => { if (x) {} /abc/.test(y); }")).toBe(true);

    // 2) async 换行、ASI 多语句箭头函数不再错当表达式体包裹；合法跨行续写保留识别
    expect(looksLikeUninvokedFunctionLiteral("async\nx => 1")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("async /*\n*/ () => 1")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("() => foo()\nbar()")).toBe(false);
    expect(looksLikeUninvokedFunctionLiteral("() => a +\n  b")).toBe(true);
    expect(looksLikeUninvokedFunctionLiteral("() => a\n  .b()")).toBe(true);

    // 3) wrapUnserializableReturnJs 对纯 JSON { nodeType, nodeName } 不误杀，真实 Node(含 cloneNode) 拦截
    const checkSentinel = new Function(
      "__csVal",
      `${wrapUnserializableReturnJs("__csVal")}\nreturn __csVal;`,
    );
    expect(checkSentinel({ nodeType: 1, nodeName: "DIV" })).toEqual({ nodeType: 1, nodeName: "DIV" });
    class FakeElement {
      nodeType = 1;
      nodeName = "DIV";
      cloneNode(): this {
        return this;
      }
    }
    expect(checkSentinel(new FakeElement())).toEqual({
      __csEvalErr: "unserializable",
      type: "FakeElement",
    });
    expect(checkSentinel({ nodeType: 1, nodeName: "DIV", cloneNode: () => ({}) })).toEqual({
      __csEvalErr: "unserializable",
      type: "Object",
    });
  });
});
