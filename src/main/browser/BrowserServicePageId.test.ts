/**
 * BrowserService pageId 身份用例（S1-WA，spec §5.3 / §7.2）。
 *
 * 契约 203「能红」：每个用例注释写明**变异点**（把实现改坏哪里）与预期红的断言。
 * electron / playwright-core / hostFactory / logger 全部 mock，page 层用共享替身
 * （__fixtures__/fakePage.ts）；不拉真实浏览器、无墙钟等待。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () =>
      mkdtempSync(join(tmpdir(), "cyberslots-browser-pageid-test-")),
  },
}));

vi.mock("playwright-core", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const hostStop = vi.fn();
vi.mock("./hostFactory", () => ({
  createBrowserHost: vi.fn(() => ({
    mode: "managed",
    running: true,
    setExitHook: vi.fn(),
    ensure: async () => 0,
    stop: hostStop,
  })),
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from "./BrowserService";
import { FakePage, fakeCdpSession } from "./__fixtures__/fakePage";
import { summarizeArgs, toolDef, validateArgs } from "./policy";

type Send = ReturnType<typeof vi.fn>;

interface ToolResultWire {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

interface Listed {
  pageId: string;
  url: string;
  title: string;
  active: boolean;
  owned: boolean;
  origin: string;
  owner: string;
}

interface Harness {
  svc: BrowserService;
  send: Send;
  pages: FakePage[];
  newPage: Send;
}

function harness(initial: FakePage[] = []): Harness {
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: "managed",
        warmStart: true,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: "ask",
      },
      claudeMcpConfig: "",
    }),
  };
  const svc = new BrowserService(store as never);
  (svc as unknown as { status: string }).status = "running";
  const pages = [...initial];
  const newPage = vi.fn(async () => {
    const p = new FakePage(`P${pages.length + 1}`);
    pages.push(p);
    return p;
  });
  const ctx = { pages: () => pages.filter((p) => !p.closed), newPage, newCDPSession: async (page: FakePage) => fakeCdpSession(page) };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => {},
  };
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.bindSessionResolver(
    (() => ({ engine: "kimi", permissionMode: "yolo" })) as never,
  );
  return { svc, send, pages, newPage };
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === "text" ? c.text : "";
}

async function list(
  svc: BrowserService,
  sessionId: string,
): Promise<Listed[]> {
  return JSON.parse(
    textOf(await svc.execute(sessionId, "list_pages", {})),
  ) as Listed[];
}

function bucket(
  svc: BrowserService,
  sessionId: string,
): { page?: FakePage } | undefined {
  const b = (
    svc as unknown as { pages: Map<string, { activePage: () => FakePage | undefined }> }
  ).pages.get(sessionId);
  return b ? { page: b.activePage() } : undefined;
}

describe("policy pageId schema（S1-WA）", () => {
  it("close/select 只收 pageId 且必填，index 已移除；摘要用 pageId（变异点：schema 保留 index → 本用例红）", () => {
    for (const name of ["select_page", "close_page"]) {
      const def = toolDef(name)!;
      const schema = def.inputSchema as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      expect(schema.properties.pageId).toBeDefined();
      expect(schema.properties.index).toBeUndefined();
      expect(schema.required).toEqual(["pageId"]);
      expect(validateArgs(def, {})).toContain("pageId");
      expect(validateArgs(def, { index: 0 })).toContain("pageId");
      expect(validateArgs(def, { pageId: "pab12-3" })).toBeUndefined();
      expect(summarizeArgs(name, { pageId: "pab12-3" })).toContain(
        "pageId=pab12-3",
      );
      expect(summarizeArgs(name, { pageId: "pab12-3" })).not.toContain("index");
    }
    expect(toolDef("list_pages")!.description).toContain("pageId");
    expect(toolDef("list_pages")!.description).toContain("No global index");
  });

  it("运行时缺 pageId / 只传 index 都返回可行动错误（变异点：回退 index → 本用例红）", async () => {
    const { svc } = harness();
    for (const tool of ["select_page", "close_page"]) {
      const empty = await svc.execute("s1", tool, {});
      expect(empty.isError).toBe(true);
      expect(textOf(empty)).toContain("pageId");
      const legacy = await svc.execute("s1", tool, { index: 0 });
      expect(legacy.isError).toBe(true);
      expect(textOf(legacy)).toContain("pageId");
    }
  });
});

describe("list_pages：pageId 稳定且不建页（I5）", () => {
  it("pageid.list-no-create：空会话 list 不 newPage、不建桶（变异点：走默认 sessionPage → newPage 1 次 → 红）", async () => {
    const { svc, newPage } = harness();
    expect(await list(svc, "s1")).toEqual([]);
    expect(newPage).not.toHaveBeenCalled();
    expect(
      (svc as unknown as { pages: Map<string, unknown> }).pages.has("s1"),
    ).toBe(false);
  });

  it("pageid.stable-after-close：pageId 不随列表顺序/关页变化，输出无 index（变异点：用数组下标当 id → 红）", async () => {
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const first = (await list(svc, "s1"))[0]!;
    expect(first.pageId).toMatch(/^p[0-9a-f]{32}-\d+$/);
    expect(first).not.toHaveProperty("index");

    const again = (await list(svc, "s1"))[0]!;
    expect(again.pageId).toBe(first.pageId);

    await svc.execute("s1", "new_page", { url: "https://b.example/" });
    const after = await list(svc, "s1");
    expect(after.find((e) => e.pageId === first.pageId)).toBeTruthy();
    const owned = after.find((e) => e.owned)!;
    await svc.execute("s1", "close_page", { pageId: owned.pageId });
    const remaining = await list(svc, "s1");
    expect(remaining.map((e) => e.pageId)).toEqual([first.pageId]);
  });

  it("pageid.list-no-other-claimed：不返回其他会话已认领页、也不为其建页（变异点：列全 context → 红）", async () => {
    const { svc, newPage } = harness();
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    newPage.mockClear();
    expect(await list(svc, "s2")).toEqual([]);
    expect(newPage).not.toHaveBeenCalled();
  });
});

describe("select/close 归属与失效（I6/I7）", () => {
  it("pageid.cross-session：B 用 A 的 pageId → 与不存在同一「不可用」文案，A 页不变（变异点：去掉 owner 检查 → 红）", async () => {
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const aPage = (await list(svc, "s1"))[0]!;
    await svc.execute("s2", "navigate_page", { url: "https://b.example/" });

    const foreign = await svc.execute("s2", "select_page", {
      pageId: aPage.pageId,
    });
    const missing = await svc.execute("s2", "select_page", {
      pageId: "p0000-999",
    });
    expect(foreign.isError).toBe(true);
    expect(textOf(foreign)).toContain("不可用");
    expect(textOf(foreign)).not.toContain("已失效");
    expect(textOf(foreign)).not.toContain("s1");
    expect(textOf(missing)).toContain("不可用");

    const closeForeign = await svc.execute("s2", "close_page", {
      pageId: aPage.pageId,
    });
    expect(closeForeign.isError).toBe(true);
    expect(textOf(closeForeign)).toContain("不可用");
    expect(blank.closed).toBe(false);
  });

  it("pageid.stale：关闭后 select 旧 pageId → 已失效；不存在的 id → 不可用（变异点：close 路径不 markStale → 红）", async () => {
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    await svc.execute("s1", "new_page", { url: "https://b.example/" });
    const owned = (await list(svc, "s1")).find((e) => e.owned)!;
    const closed = await svc.execute("s1", "close_page", {
      pageId: owned.pageId,
    });
    expect(closed.isError).toBeUndefined();

    const stale = await svc.execute("s1", "select_page", {
      pageId: owned.pageId,
    });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain("已失效");

    const missing = await svc.execute("s1", "select_page", {
      pageId: "p0000-999",
    });
    expect(textOf(missing)).toContain("不可用");
    expect(textOf(missing)).not.toContain("已失效");
  });
});

describe("close 策略分档（managed / everyday）", () => {
  it("pageid.managed-close-initial：managed 初始 about:blank 认领后可关（变异点：只允许 ownsPage → 红）", async () => {
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const initial = (await list(svc, "s1"))[0]!;
    expect(initial.owned).toBe(false);
    await svc.execute("s1", "new_page", { url: "https://b.example/" });

    const closed = await svc.execute("s1", "close_page", {
      pageId: initial.pageId,
    });
    expect(closed.isError).toBeUndefined();
    expect(blank.closed).toBe(true);
  });

  it("pageid.last-page：本会话唯一页拒绝关闭；其他会话有页也不放行（变异点：用全局页数 → 红）", async () => {
    const { svc } = harness();
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const only = (await list(svc, "s1"))[0]!;
    const denied = await svc.execute("s1", "close_page", {
      pageId: only.pageId,
    });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("最后一页");

    await svc.execute("s2", "navigate_page", { url: "https://b.example/" });
    const denied2 = await svc.execute("s1", "close_page", {
      pageId: only.pageId,
    });
    expect(denied2.isError).toBe(true);
    expect(textOf(denied2)).toContain("最后一页");
  });

  it("pageid.select-current：select 当前页不关页、不重挂监听（变异点：先关旧 owned 页 → 红）", async () => {
    const { svc } = harness();
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const only = (await list(svc, "s1"))[0]!;
    const page = bucket(svc, "s1")!.page!;
    const res = await svc.execute("s1", "select_page", {
      pageId: only.pageId,
    });
    expect(res.isError).toBeUndefined();
    expect(page.closed).toBe(false);
    expect(page.closeCalls).toBe(0);
    expect(page.listenerCount("close")).toBe(1);
  });

  it("pageid.action-auto-target：显式 pageId 非粘性直达目标页，不要求额外 select_page 且不修改默认活动页（变异点：写 selectedPageId 覆盖活动页 → 红）", async () => {
    const first = new FakePage("first");
    const second = new FakePage("second");
    const { svc, newPage } = harness([first, second]);
    const listed = await list(svc, "s1");
    const firstId = listed.find((entry) => entry.url === "about:blank" && entry.title === "first-title")!.pageId;
    const secondId = listed.find((entry) => entry.title === "second-title")!.pageId;
    expect((await svc.execute("s1", "select_page", { pageId: secondId })).isError).toBeUndefined();

    const result = await svc.execute("s1", "navigate_page", {
      pageId: firstId,
      url: "https://a.example/target",
    });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).not.toContain("PAGE_TARGET_MISMATCH");
    expect(first.gotoCalls).toContain("https://a.example/target");
    expect(second.gotoCalls).not.toContain("https://a.example/target");
    // Step 2.2 非粘性语义：默认活动页仍保持 second，后续省略 pageId 的调用仍作用在 second 上
    expect(bucket(svc, "s1")!.page).toBe(second);
    expect(
      (svc as unknown as { pages: Map<string, { selectedPageId?: string }> }).pages.get("s1")?.selectedPageId,
    ).toBe(secondId);
    expect(newPage).not.toHaveBeenCalled();

    const followUp = await svc.execute("s1", "navigate_page", {
      url: "https://b.example/stay-on-second",
    });
    expect(followUp.isError).toBeUndefined();
    expect(second.gotoCalls).toContain("https://b.example/stay-on-second");
    expect(first.gotoCalls).not.toContain("https://b.example/stay-on-second");
  });

  it("pageid.implicit-preserve-owned：只读绑定与审批拒绝均不得关闭旧自建页（变异点：复用显式 select 的 oldOwns 清理 → closeCalls>0）", async () => {
    const other = new FakePage("other");
    const { svc, pages } = harness([other]);
    await svc.execute("s1", "new_page", { url: "https://a.example/owned" });
    const ownedFake = pages.find((page) => page !== other)!;
    const listed = await list(svc, "s1");
    const ownedId = listed.find((entry) => entry.owned)!.pageId;
    const otherId = listed.find((entry) => !entry.owned)!.pageId;
    expect(ownedId).toBeTruthy();

    const snapshot = await svc.execute("s1", "snapshot", { pageId: otherId });
    expect(snapshot.isError).toBeUndefined();
    expect(ownedFake.closeCalls).toBe(0);

    svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "default" })) as never);
    (svc as unknown as { requestApproval: unknown }).requestApproval = vi.fn(async () => ({ approved: false, denialReason: "denied" }));
    const denied = await svc.execute("s1", "navigate_page", {
      pageId: otherId,
      url: "https://blocked.example/",
    });
    expect(denied.isError).toBe(true);
    expect(ownedFake.closeCalls).toBe(0);

    // 公开 select_page 即使夹带同名参数，仍走显式选择原有的 owned 清理语义。
    expect((await svc.execute("s1", "select_page", { pageId: ownedId })).isError).toBeUndefined();
    const explicit = await svc.execute("s1", "select_page", {
      pageId: otherId,
      preserveOwnedPage: true,
    });
    expect(explicit.isError).toBeUndefined();
    expect(ownedFake.closeCalls).toBe(1);
  });
});

describe("回收（I8）", () => {
  it("pageid.release-reclaim：A 认领用户页 → release → B list 可见且 id 重新分配，select 成功（变异点：release 留 owner → 红）", async () => {
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const first = (await list(svc, "s1"))[0]!;
    await svc.releaseSession("s1");
    expect(blank.closed).toBe(false);

    const second = (await list(svc, "s2"))[0]!;
    expect(second.pageId).not.toBe(first.pageId);
    expect(second.owner).toBe("unclaimed");

    const sel = await svc.execute("s2", "select_page", {
      pageId: second.pageId,
    });
    expect(sel.isError).toBeUndefined();
    await svc.execute("s2", "navigate_page", { url: "https://b.example/" });
    expect(blank.gotoCalls).toContain("https://b.example/");
  });

  it("pageid.release-owned：releaseSession 关闭本会话自建页（变异点：只摘监听不关页 → 红）", async () => {
    const { svc } = harness();
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    const page = bucket(svc, "s1")!.page!;
    await svc.releaseSession("s1");
    expect(page.closed).toBe(true);
  });
});


describe("动作真实终态屏障", () => {
  it("连续两次真实 new_page：P0-1 默认保留已有受管页不静默销毁，第二次创建成功", async () => {
    const initial = new FakePage("initial");
    const { svc, pages, newPage } = harness([initial]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });

    const first = await svc.execute("s1", "new_page", {});
    const firstReplacement = pages[1]!;
    const second = await svc.execute("s1", "new_page", {});
    const secondReplacement = pages[2]!;

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(textOf(second)).not.toContain("动作已被中断");
    expect(newPage).toHaveBeenCalledTimes(2);
    expect(firstReplacement.closeCalls).toBe(0);
    expect(initial.closeCalls).toBe(0);
    expect(bucket(svc, "s1")?.page).toBe(secondReplacement);
  });

  it("abort 后旧写未终态：同会话新写明确失败且不执行，真实 settle 后恢复", async () => {
    // 变异点：把屏障接到 run 的 abort Promise → 第二次写会执行，click 计数变 2。
    const blank = new FakePage("blank");
    const { svc } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    let releaseAction!: () => void;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    const click = vi.fn(() => actionGate);
    blank.click = click;
    const scopes = (svc as unknown as {
      actionScopes: {
        get: (sid: string) => ReadonlySet<{ actionSettled: Promise<void> }> | undefined;
      };
    }).actionScopes;

    const first = svc.execute("s1", "click", { selector: "#go" });
    await vi.waitFor(() => expect(scopes.get("s1")?.size).toBe(1));
    const actionSettled = [...scopes.get("s1")!][0]!.actionSettled;
    svc.turnEnded("s1");
    expect((await first).isError).toBe(true);

    const blocked = await svc.execute("s1", "click", { selector: "#go" });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain("仍在收口");
    expect(click).toHaveBeenCalledTimes(1);

    releaseAction();
    await actionSettled;
    const after = await svc.execute("s1", "click", { selector: "#go" });
    expect(after.isError).toBeUndefined();
    expect(click).toHaveBeenCalledTimes(2);
  });

  it("release 不关闭用户页也不等锁尾：跨会话隔离到 settle 后才可重认领", async () => {
    // 变异点：release 后立刻清页面屏障 → settle 前 list 可见/select 成功，两处红。
    const blank = new FakePage("blank");
    const { svc, newPage } = harness([blank]);
    await svc.execute("s1", "navigate_page", { url: "https://a.example/" });
    let releaseAction!: () => void;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    blank.click = vi.fn(() => actionGate);
    const scopes = (svc as unknown as {
      actionScopes: {
        get: (sid: string) => ReadonlySet<{ actionSettled: Promise<void> }> | undefined;
      };
    }).actionScopes;
    const first = svc.execute("s1", "click", { selector: "#go" });
    await vi.waitFor(() => expect(scopes.get("s1")?.size).toBe(1));
    const actionSettled = [...scopes.get("s1")!][0]!.actionSettled;

    let released = false;
    const release = svc.releaseSession("s1").then(() => {
      released = true;
    });
    await vi.waitFor(() => expect(released).toBe(true));
    expect((await first).isError).toBe(true);
    expect(blank.closed).toBe(false);
    expect(await list(svc, "s2")).toEqual([]);

    const ledger = (svc as unknown as {
      ledger: {
        recordOf: (page: FakePage) => { id: string } | undefined;
        bind: (page: FakePage, meta: Record<string, unknown>) => { id: string };
      };
    }).ledger;
    const rec = ledger.recordOf(blank) ?? ledger.bind(blank, {
      origin: "browser",
      ownsPage: false,
    });
    const blockedSelect = await svc.execute("s2", "select_page", {
      pageId: rec.id,
    });
    expect(blockedSelect.isError).toBe(true);
    expect(textOf(blockedSelect)).toContain("未终态");
    const other = await svc.execute("s3", "navigate_page", {
      url: "https://other.example/",
    });
    expect(other.isError).toBeUndefined();
    expect(newPage).toHaveBeenCalledTimes(1);
    expect(bucket(svc, "s3")?.page).not.toBe(blank);

    releaseAction();
    await actionSettled;
    const visible = await list(svc, "s2");
    expect(visible.map((entry) => entry.pageId)).toEqual([rec.id]);
    const selected = await svc.execute("s2", "select_page", { pageId: rec.id });
    expect(selected.isError).toBeUndefined();
    expect(bucket(svc, "s2")?.page).toBe(blank);
    expect(blank.closed).toBe(false);
    await release;
  });
});

describe("页面归属 TOCTOU（I6）", () => {
  it("new_page 未终态时新回合不得接管；旧守卫不得关闭当前页", async () => {
    // 变异点：新页不入写屏障，或 discard 在 ref.page===page 时 reset+close →
    // turnEnded 后 snapshot 能拿到该页 / 页被旧回合关闭，两处均红。
    const { svc, pages, newPage } = harness();
    let releaseViewport!: () => void;
    newPage.mockImplementation(async () => {
      const created = new FakePage("created");
      (created as unknown as { setViewportSize: unknown }).setViewportSize = () =>
        new Promise<void>((resolve) => {
          releaseViewport = resolve;
        });
      pages.push(created);
      return created;
    });
    const first = svc.execute("s1", "new_page", {});
    await vi.waitFor(() => expect(releaseViewport).toBeTypeOf("function"));
    const created = pages[0]!;

    svc.turnEnded("s1");
    const blocked = await svc.execute("s1", "snapshot", {});
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain("仍在收口");
    expect(created.closed).toBe(false);

    const gate = (svc as unknown as {
      sessionGate: { waitForSessionIdle: (sid: string) => Promise<void> };
    }).sessionGate;
    const idlePromise = gate.waitForSessionIdle("s1");
    releaseViewport();
    expect((await first).isError).toBe(true);
    await idlePromise;
    const after = await svc.execute("s1", "snapshot", {});
    expect(after.isError).toBeUndefined();
    expect(created.closed).toBe(false);
    expect(bucket(svc, "s1")?.page).toBe(created);
  });


  it("sessionPage.foreign-owner：newPage 返回他人已认领页 → 不写桶/不返回/不关闭对方页", async () => {
    // 变异点：newPage 返回后直接 watchPage/ref.page（旧实现）→ 他人页被写进本会话
    // 桶并可能被导航；ref.page/closeCalls/owner 三处红。
    const { svc, newPage } = harness();
    const anySvc = svc as unknown as {
      ledger: {
        bind: (page: FakePage, meta: Record<string, unknown>) => unknown;
        ownerOf: (page: FakePage) => string | undefined;
      };
    };
    const foreign = new FakePage("foreign");
    anySvc.ledger.bind(foreign, {
      origin: "browser",
      ownsPage: false,
      owner: "s2",
    });
    newPage.mockImplementationOnce(async () => foreign);

    const result = await svc.execute("s1", "navigate_page", {
      url: "https://a.example/",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("已被其他会话认领");
    expect(foreign.closeCalls).toBe(0); // 他人页绝不关闭
    expect(foreign.gotoCalls).toEqual([]);
    expect(bucket(svc, "s1")?.page).toBeUndefined(); // 不写桶
    expect(anySvc.ledger.ownerOf(foreign)).toBe("s2"); // 归属不变
  });

  it("bindRefPage：Page 已被其他会话认领时拒绝绑定（先写 activePage 再判 owner 即红）", () => {
    const { svc } = harness();
    const anySvc = svc as unknown as {
      ledger: { bind: (page: FakePage, meta: Record<string, unknown>) => unknown };
      refFor: (sessionId: string) => { activePage: () => FakePage | undefined };
      bindRefPage: (
        sessionId: string,
        ref: unknown,
        page: FakePage,
        ownsPage: boolean,
      ) => unknown;
    };
    const foreign = new FakePage("foreign");
    anySvc.ledger.bind(foreign, {
      origin: "browser",
      ownsPage: false,
      owner: "s2",
    });
    const ref = anySvc.refFor("s1");
    expect(() =>
      anySvc.bindRefPage("s1", ref, foreign, true),
    ).toThrow("已被其他会话认领");
    expect(ref.activePage()).toBeUndefined();
  });
});

describe("new_page isolatedContext（Deliverable 7）", () => {
  it("managed：命名/匿名 isolatedContext 互不关旧页、命名复用上下文、close 一次性回收、releaseSession 全量 close", async () => {
    const initial = new FakePage("default", { goto: "navigate" });
    const { svc } = harness([initial]);
    const anySvc = svc as unknown as {
      pwBrowser: {
        newContext?: () => Promise<unknown>;
      };
    };

    interface IsoCtxStub {
      pages: () => FakePage[];
      newPage: () => Promise<FakePage>;
      close: ReturnType<typeof vi.fn>;
      _pages: FakePage[];
    }
    const createdCtxs: IsoCtxStub[] = [];
    const newContextMock = vi.fn(async () => {
      const ctxPages: FakePage[] = [];
      const isoCtx: IsoCtxStub = {
        _pages: ctxPages,
        pages: () => ctxPages.filter((p) => !p.closed),
        newPage: vi.fn(async () => {
          const p = new FakePage(`iso-${createdCtxs.length}-${ctxPages.length + 1}`, { goto: "navigate" });
          ctxPages.push(p);
          return p;
        }),
        close: vi.fn(async () => {
          for (const p of ctxPages) {
            if (!p.closed) p.emitClose();
          }
        }),
      };
      createdCtxs.push(isoCtx);
      return isoCtx;
    });
    anySvc.pwBrowser.newContext = newContextMock;

    await svc.execute("s1", "navigate_page", { url: "https://default.example/" });

    // 1. 命名隔离上下文 'alice'：不关闭 default 页
    const a1 = await svc.execute("s1", "new_page", {
      url: "https://alice.example/1",
      isolatedContext: "alice",
    });
    expect(a1.isError).toBeUndefined();
    expect(initial.closed).toBe(false);
    expect(newContextMock).toHaveBeenCalledTimes(1);

    // 2. 同名 'alice' 再建一页：复用第一个 isolated BrowserContext
    const a2 = await svc.execute("s1", "new_page", {
      url: "https://alice.example/2",
      isolatedContext: "alice",
    });
    expect(a2.isError).toBeUndefined();
    expect(newContextMock).toHaveBeenCalledTimes(1);
    expect(createdCtxs[0]!._pages).toHaveLength(2);
    expect(createdCtxs[0]!._pages[0]!.closed).toBe(false);

    // 3. 匿名 isolatedContext: true：新建第二个独立 context，前两个上下文页全活
    const anon = await svc.execute("s1", "new_page", {
      url: "https://anon.example/",
      isolatedContext: true,
    });
    expect(anon.isError).toBeUndefined();
    expect(newContextMock).toHaveBeenCalledTimes(2);

    const listed = await list(svc, "s1");
    expect(listed.length).toBe(4);
    const anonEntry = listed.find((e) => e.url.includes("anon.example"))!;
    const alice1Entry = listed.find((e) => e.url.includes("alice.example/1"))!;
    expect(anonEntry).toBeTruthy();

    // 4. select_page 在隔离页间切换不互相关闭
    const selRes = await svc.execute("s1", "select_page", { pageId: alice1Entry.pageId });
    expect(selRes.isError).toBeUndefined();
    expect(createdCtxs[1]!._pages[0]!.closed).toBe(false);

    // 5. close_page 关闭一次性匿名页后，空匿名 BrowserContext 立即 close
    const closeAnon = await svc.execute("s1", "close_page", { pageId: anonEntry.pageId });
    expect(closeAnon.isError).toBeUndefined();
    expect(createdCtxs[1]!.close).toHaveBeenCalledTimes(1);
    expect(createdCtxs[0]!.close).toHaveBeenCalledTimes(0);

    // 6. releaseSession 时关闭剩余命名隔离上下文
    await svc.releaseSession("s1");
    expect(createdCtxs[0]!.close).toHaveBeenCalledTimes(1);
  });
});
