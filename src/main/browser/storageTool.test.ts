import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { WebBrowserService } from "../webbrowser/WebBrowserService";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { BOUNDED_KEY_FN, BOUNDED_SERIALIZE_FN, runStorageTool, type StorageToolHost } from "./storageTool";

function hostWith(wb: WebBrowserService | undefined): StorageToolHost {
  return {
    builtinWebBrowser: () => wb,
    builtinTabIdForPage: async () => "tab-1",
  };
}

function pageAndRef(): { page: Page; ref: PageRef } {
  const page = new FakePage("storage") as unknown as Page;
  return { page, ref: { page } as PageRef };
}

describe("runStorageTool 生产出口", () => {
  it("非 builtin 宿主明确拒绝，不读取快照", async () => {
    const { page, ref } = pageAndRef();
    const result = await runStorageTool(hostWith(undefined), "s1", ref, page, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "数据采集工具仅在 builtin 浏览器模式可用" });
  });

  it("快照不可用保留既有兜底文案", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => null);
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, { values: true, keys: ["token"] });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）" });
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", true, ["token"]);
  });

  it("成功快照按 values 口径整形并传递过滤后的 keys", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://example.com",
      entries: [["token", "secret", 6], ["theme", "dark", 4]] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, {
      values: false,
      keys: [" token ", "", "theme"],
    });
    expect(result.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", false, ["token", "theme"]);
    const first = result.content[0];
    const payload = JSON.parse(first?.type === "text" ? first.text : "{}") as {
      values: boolean;
      entries: Array<Record<string, unknown>>;
    };
    expect(payload.values).toBe(false);
    expect(payload.entries).toEqual([
      { key: "token", chars: 6 },
      { key: "theme", chars: 4 },
    ]);
  });

  it("keys 非数组：忽略过滤条件，不把标量当键数组传给宿主", async () => {
    // 变异点：把 `Array.isArray(args.keys)` 守卫改成直接透传 → 宿主收到字符串 "token"，
    // 本用例对第 4 个实参 undefined 的断言红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(
      async (
        _sessionId: string,
        _tabId: string,
        _values: boolean,
        _keys?: string[],
      ) => ({
        origin: "https://example.com",
        entries: [] as Array<[string, string, number]>,
      }),
    );
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, {
      values: false,
      keys: "token",
    });
    expect(result.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledTimes(1);
    expect(agentStorageSnapshot.mock.calls[0]![3]).toBeUndefined();
  });

  it("agentStorageSnapshot 抛错：收敛为 localStorage 不可用兜底，不向外抛", async () => {
    // 变异点：去掉 `.catch(() => null)` → runStorageTool reject，本用例红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => {
      throw new Error("cdp down");
    });
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, { values: true });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: "localStorage 不可用（非 http(s) 页或 CDP DOMStorage 域失败）",
    });
    expect(agentStorageSnapshot).toHaveBeenCalledTimes(1);
  });

  it("wb 存在但 tabId undefined：拒绝且不读快照", async () => {
    // 变异点：去掉 `!tabId` 守卫 → 会带着 undefined tabId 读快照并返回成功，本用例红。
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://example.com",
      entries: [] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const tabId = vi.fn(async () => undefined as string | undefined);
    const host: StorageToolHost = {
      builtinWebBrowser: () => wb,
      builtinTabIdForPage: tabId,
    };
    const result = await runStorageTool(host, "s1", ref, page, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: "数据采集工具仅在 builtin 浏览器模式可用",
    });
    expect(tabId).toHaveBeenCalledTimes(1);
    expect(agentStorageSnapshot).not.toHaveBeenCalled();
  });

  it("支持按 prefix 批量读取，传递第 5 个 prefix 参数（P2-8）", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://example.com",
      entries: [["pmd.a", "1", 1], ["pmd.b", "2", 1]] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;
    const result = await runStorageTool(hostWith(wb), "s1", ref, page, {
      values: true,
      prefix: "pmd.",
    });
    expect(result.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", true, undefined, "pmd.");
    const payload = JSON.parse((result.content[0] as { text: string }).text) as { count: number };
    expect(payload.count).toBe(2);
  });

  it("storageType='session' / 'cookies' 在 builtin 与 Playwright CDP 模式均可读取且受 values 开关约束", async () => {
    const { page, ref } = pageAndRef();
    const agentStorageSnapshot = vi.fn(async () => ({
      origin: "https://a.example",
      entries: [["sid", "", 16]] as Array<[string, string, number]>,
    }));
    const wb = { agentStorageSnapshot } as unknown as WebBrowserService;

    const bSess = await runStorageTool(hostWith(wb), "s1", ref, page, { storageType: "session" });
    expect(bSess.isError).toBeUndefined();
    expect(agentStorageSnapshot).toHaveBeenCalledWith("s1", "tab-1", false, undefined, undefined, "session");

    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Network.getCookies") {
          return {
            cookies: [
              { name: "http_only_sid", value: "top-secret", httpOnly: true },
              { name: "theme", value: "dark", httpOnly: false },
            ],
          };
        }
        return {};
      }),
    };
    const hostPw: StorageToolHost = {
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      getPageCdp: async () => cdp as never,
    };
    const pwPage = { url: () => "https://a.example/app" } as unknown as Page;

    const cookiesNames = await runStorageTool(hostPw, "s1", ref, pwPage, { storageType: "cookies" });
    expect(cookiesNames.isError).toBeUndefined();
    expect(JSON.parse((cookiesNames.content[0] as { text: string }).text)).toMatchObject({
      origin: "https://a.example",
      values: false,
      entries: [
        { key: "http_only_sid", chars: 10 },
        { key: "theme", chars: 4 },
      ],
    });

    const cookiesValues = await runStorageTool(hostPw, "s1", ref, pwPage, {
      storageType: "cookies",
      values: true,
      keys: ["http_only_sid"],
    });
    expect(JSON.parse((cookiesValues.content[0] as { text: string }).text)).toMatchObject({
      values: true,
      entries: [{ key: "http_only_sid", chars: 10, value: "top-secret" }],
    });
  });

  it("storageType='indexeddb' 支持库/表结构探测、键清单及受控键值读取并释放 RemoteObject", async () => {
    const { page: _p, ref } = pageAndRef();
    const sent: Array<{ method: string; params?: unknown }> = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
        if (method === "IndexedDB.requestDatabaseNames") {
          return { databaseNames: ["app-db"] };
        }
        if (method === "IndexedDB.requestDatabase") {
          return {
            databaseWithObjectStores: {
              name: "app-db",
              version: 2,
              objectStores: [
                { name: "users", keyPath: { type: "string", string: "id" }, autoIncrement: false, indexes: [{ name: "by_email" }] },
              ],
            },
          };
        }
        if (method === "IndexedDB.requestData") {
          return {
            objectStoreDataEntries: [
              { primaryKey: { value: "u-1" }, value: { objectId: "obj-1", description: "Object" } },
              { primaryKey: { value: "u-2" }, value: { value: "raw-val" } },
            ],
            hasMore: false,
          };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: '{"name":"Alice"}' } };
        }
        return {};
      }),
    };
    const hostPw: StorageToolHost = {
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      getPageCdp: async () => cdp as never,
    };
    const pwPage = { url: () => "https://a.example/app" } as unknown as Page;

    // 1) 列出库与表结构（零值泄漏）
    const dbsRes = await runStorageTool(hostPw, "s1", ref, pwPage, { storageType: "indexeddb" });
    const dbsOut = JSON.parse((dbsRes.content[0] as { text: string }).text);
    expect(dbsOut.storageType).toBe("indexeddb");
    expect(dbsOut.databases[0].stores[0]).toMatchObject({ name: "users", keyPath: "id", indexes: ["by_email"] });
    expect(dbsOut.entries[0]).toEqual({ key: "app-db/users", chars: expect.any(Number) });

    // 2) 读取指定 store 键值（含 RemoteObject 序列化与 releaseObject 清理）
    const valsRes = await runStorageTool(hostPw, "s1", ref, pwPage, {
      storageType: "indexeddb",
      dbName: "app-db",
      storeName: "users",
      values: true,
      keys: ["u-1"],
    });
    const valsOut = JSON.parse((valsRes.content[0] as { text: string }).text);
    expect(valsOut.entries).toEqual([{ key: "u-1", chars: 16, value: '{"name":"Alice"}' }]);
    expect(sent).toContainEqual({ method: "Runtime.releaseObject", params: { objectId: "obj-1" } });
  });

  it("C-B1/C-M6/C-M7/C-M8: IDB 数值与字符串键不冲突、局部库错误上浮、跨源中止及代理对安全截断", async () => {
    const pwPage = new FakePage("idb-sec", { url: "https://a.example/app" });
    const ref = { page: pwPage as unknown as Page } as PageRef;
    let idbFullPageMode = false;
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "IndexedDB.requestDatabaseNames") return { databaseNames: ["ok-db", "bad-db"] };
        if (method === "IndexedDB.requestDatabase") {
          if (params?.databaseName === "bad-db") throw new Error("quota error");
          return {
            databaseWithObjectStores: {
              name: "ok-db",
              version: 1,
              objectStores: [{ name: "mix", autoIncrement: false, indexes: [] }],
            },
          };
        }
        if (method === "IndexedDB.requestData") {
          if (idbFullPageMode) {
            const skip = Number(params?.skipCount ?? 0);
            return {
              objectStoreDataEntries: Array.from({ length: 50 }, (_, i) => ({
                primaryKey: { value: skip + i },
                value: { value: `v-${skip + i}` },
              })),
              hasMore: true,
            };
          }
          return {
            objectStoreDataEntries: [
              { primaryKey: { value: 1 }, value: { value: "num-val" } },
              { primaryKey: { value: "1" }, value: { value: "str-val" } },
              {
                primaryKey: { value: "emoji" },
                value: { objectId: "obj-big", description: "String" },
              },
            ],
            hasMore: false,
          };
        }
        if (method === "Runtime.callFunctionOn") {
          // 8190 + '𐐷' 让 UTF-16 8192 截断正落在高代理中间
          return { result: { text: `${"a".repeat(8191)}𐐷tail`, totalChars: 8197 } };
        }
        return {};
      }),
    };
    const hostPw: StorageToolHost = {
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      getPageCdp: async () => cdp as never,
    };

    // 1) 库列表暴露部分失败的 errors，同时保留成功库
    const dbsRes = await runStorageTool(hostPw, "s1", ref, pwPage as unknown as Page, { storageType: "indexeddb" });
    const dbsOut = JSON.parse((dbsRes.content[0] as { text: string }).text);
    expect(dbsOut.errors).toEqual(["bad-db: quota error"]);
    expect(dbsOut.databases.map((d: { name: string }) => d.name)).toEqual(["ok-db"]);

    // 2) IDB number:1 与 string "1" 类型化键不碰撞，且代理对安全截断
    const storeRes = await runStorageTool(hostPw, "s1", ref, pwPage as unknown as Page, {
      storageType: "indexeddb",
      dbName: "ok-db",
      storeName: "mix",
      values: true,
    });
    const storeOut = JSON.parse((storeRes.content[0] as { text: string }).text);
    expect(storeOut.scanned).toBe(3);
    expect(storeOut.entries.find((e: { key: string }) => e.key === "number:1")?.value).toBe("num-val");
    expect(storeOut.entries.find((e: { key: string }) => e.key === "1")?.value).toBe("str-val");
    const emojiVal = storeOut.entries.find((e: { key: string }) => e.key === "emoji")?.value as string;
    expect(emojiVal.length).toBeLessThanOrEqual(8192);
    expect(/[\uD800-\uDBFF]$/.test(emojiVal)).toBe(false);

    // 2b) 超 200 条分页上限暴露 scanned=200、hasMore=true、truncated=true
    idbFullPageMode = true;
    const truncRes = await runStorageTool(hostPw, "s1", ref, pwPage as unknown as Page, {
      storageType: "indexeddb",
      dbName: "ok-db",
      storeName: "mix",
      values: false,
    });
    const truncOut = JSON.parse((truncRes.content[0] as { text: string }).text);
    expect(truncOut.scanned).toBe(200);
    expect(truncOut.hasMore).toBe(true);
    expect(truncOut.truncated).toBe(true);

    // 3) expectedOrigin 与当前页面源站不匹配 → 拒绝读取
    pwPage.currentUrl = "https://evil.example/";
    const crossRes = await runStorageTool(
      hostPw,
      "s1",
      ref,
      pwPage as unknown as Page,
      { storageType: "indexeddb", dbName: "ok-db", storeName: "mix", values: true },
      { expectedOrigin: "https://a.example" },
    );
    expect(crossRes.isError).toBe(true);
    expect((crossRes.content[0] as { text: string }).text).toContain("源站已变化");
  });

  it("A-M4/A-M5 增量序列化抵御超大键与超大 BigInt，Runtime.releaseObject 超时且异常批次全释放", async () => {
    // 1) A-M4: 真执行 BOUNDED_SERIALIZE_FN 与 BOUNDED_KEY_FN
    const serFn = new Function(`return ${BOUNDED_SERIALIZE_FN}`)() as (
      maxChars: number,
      maxDepth: number,
      maxNodes: number,
      includeValue: boolean,
    ) => { text: string; totalChars: number; truncated: boolean };
    const keyFn = new Function(`return ${BOUNDED_KEY_FN}`)() as () => { kind: string; text: string };

    const hugeKeyObj = { ["k".repeat(2_000_000)]: "v", ok: 1 };
    const serKeys = serFn.call(hugeKeyObj, 128, 4, 50, true);
    expect(serKeys.truncated).toBe(true);
    expect(serKeys.text.length).toBeLessThanOrEqual(128);

    const metaOnly = serFn.call(hugeKeyObj, 128, 4, 50, false);
    expect(metaOnly.text).toBe("");
    expect(metaOnly.truncated).toBe(true);

    const hugeBigIntObj = { big: 10n ** 50_000n };
    const serBig = serFn.call(hugeBigIntObj, 128, 4, 50, true);
    expect(serBig.truncated).toBe(true);
    expect(serBig.text).toContain("BigInt [Truncated]");

    const arrKeyRes = keyFn.call(["z".repeat(200_000), 42]);
    expect(arrKeyRes.kind).toBe("array");
    expect(arrKeyRes.text.length).toBeLessThanOrEqual(520);

    // 2) A-M5: IDB 批次中途抛错仍释放剩余全部 objectId，且挂起的 releaseObject 1s 超时不阻塞
    const released: string[] = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: { objectId?: string }) => {
        if (method === "IndexedDB.enable") return {};
        if (method === "IndexedDB.requestData") {
          return {
            objectStoreDataEntries: [
              { primaryKey: { value: "k1" }, value: { objectId: "val-1" } },
              { primaryKey: { objectId: "key-2" }, value: { objectId: "val-2" } },
              { primaryKey: { value: "k3" }, value: { objectId: "val-3" } },
            ],
            hasMore: false,
          };
        }
        if (method === "Runtime.callFunctionOn" && params?.objectId === "key-2") {
          throw new Error("boom on key-2");
        }
        if (method === "Runtime.callFunctionOn") return { result: { value: { text: "v1", totalChars: 2 } } };
        if (method === "Runtime.releaseObject") {
          if (params?.objectId === "val-3") {
            return new Promise(() => undefined); // 模拟挂起：靠 1s 超时兜底不卡死
          }
          if (params?.objectId) released.push(params.objectId);
          return {};
        }
        return {};
      }),
    };
    const { page, ref } = pageAndRef();
    (page as unknown as { url: () => string }).url = () => "https://idb.example/";
    const host: StorageToolHost = {
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      getPageCdp: async () => cdp as never,
    };
    const res = await runStorageTool(host, "s1", ref, page, {
      storageType: "indexeddb",
      dbName: "db",
      storeName: "store",
      values: true,
    });
    expect(res.isError).toBe(true);
    expect(released).toContain("val-1");
    expect(released).toContain("key-2");
    expect(released).toContain("val-2");
  });
});
