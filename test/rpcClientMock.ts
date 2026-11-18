/**
 * rpcClientMock — 手机端单测里「把 `store/remoteStore` 的 RpcClient 换成替身」
 * 的唯一实现。
 *
 * 为什么收口：此前 37 处工厂各自手抄同一段类定义，其中 27 处**逐字节相同**。
 * 代价在改接口时兑现 —— `RpcClient` 每加一个被 store 调用的方法，就要么改 37 个
 * 文件，要么漏掉若干个，然后那些文件在跑到相关分支时才炸
 * `client.xxx is not a function`。此前 `onRefresh` / `probeAlive` 这一族就是这么
 * 漂移的：只有 3 个文件手抄了连接生命周期方法，另 34 个没有。
 *
 * 所以本替身按**真实 `mobile/src/rpc/client.ts` 的完整公开面**来给：查询类返回
 * 「已连接」的合理默认（`isConnected() → true`、`state = 'ready'`，与仓库里最完整的
 * 那份手写替身 `store/remoteStore.drafts.test.ts` 同口径），订阅类一律返回退订函数，
 * 生命周期动作为空实现。要改默认就用 `methods` 覆盖。
 *
 * 用法（工厂里必须用动态 import —— `vi.mock` 被提升到文件顶部，顶层 import 拿不到）：
 *
 * ```ts
 * vi.mock('../rpc/client', async (importOriginal) =>
 *   (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
 * );
 * ```
 *
 * 需要按方法返回不同数据时（测试断言走 `store/remoteStore` 导出的 `client` 单例）：
 *
 * ```ts
 * vi.mock('../rpc/client', async (importOriginal) =>
 *   (await import('@test/rpcClientMock')).mockRpcClientModule(
 *     await importOriginal<typeof import('../rpc/client')>(),
 *     {
 *       call: (method) => (method === 'project.list' ? [] : {}),
 *       methods: { probeAlive: vi.fn(() => Promise.resolve(false)) },
 *     },
 *   ),
 * );
 * ```
 */

import { vi } from 'vitest';

export interface RpcClientMockOptions {
  /** `call` 的实现；不传则任何方法都 resolve `{}`（多数用例只关心「不抛」）。 */
  call?: (method: string, params?: unknown, timeoutMs?: number) => unknown | Promise<unknown>;
  /** 覆盖任意成员的默认值（$ 详见类定义里的注释）。 */
  methods?: Record<string, unknown>;
}

/** 默认实现：任何 RPC 方法都 resolve 空对象。 */
function defaultCall(): Promise<Record<string, never>> {
  return Promise.resolve({});
}

/**
 * 造一个可 `new` 的 RpcClient 替身类。
 * 返回类型交给推断：类定义在函数内，显式写成 `Record<string, unknown>` 会要求
 * 「字符串索引签名」，而类实例没有（手机端 tsconfig 下报 TS2419）。
 */
export function RpcClientMockClass(opts: RpcClientMockOptions = {}) {
  return class RpcClientMock {
    // ── 可断言的核心：所有 RPC 调用都从这里过 ──
    call = vi.fn((method: string, params?: unknown, timeoutMs?: number): unknown =>
      (opts.call ?? defaultCall)(method, params, timeoutMs),
    );

    // ── 连接状态查询：默认「已连接 / ready」──
    // 真实 client 的这两项驱动 store 与组件的分支（如 remoteStore 的
    // `client.isConnected() && deviceToken` 才推流），默认值取「连上」才符合
    // 多数用例的前提；要测未连接路径用 methods 覆盖。
    isConnected = vi.fn((): boolean => true);
    state = 'ready';
    /** 最近一次 device.ping 的往返延迟；真实默认 `null`（断线即 null）。
     *  漏了它读到的就是 `undefined` —— 与真实的 `null` 在 `===` 下不等价。 */
    latencyMs: number | null = null;
    relayUrl = '';
    hostId = '';
    token = '';
    deviceId = '';

    // ── 连接生命周期：拿到真实 client 里都是「安静的成功」──
    configure = vi.fn();
    connect = vi.fn();
    disconnect = vi.fn();
    clearToken = vi.fn();
    forceReconnect = vi.fn();
    ensureForegroundConnection = vi.fn();
    waitReady = vi.fn((): Promise<boolean> => Promise.resolve(true));
    probeAlive = vi.fn((): Promise<boolean> => Promise.resolve(true));
    pingOnce = vi.fn((): Promise<void> => Promise.resolve());
    setCanResume = vi.fn();
    resetResumeCursor = vi.fn();
    setPageVisible = vi.fn();
    foregroundProbeTimeoutMs = vi.fn((): number => 6_000);

    // ── 配对：真实实现成功后落库 token/deviceId，未连接则抛 ──
    // 默认给空 AuthResult（与 `call` 的默认口径一致）；断言配对结果的用例用
    // `methods` 覆盖。此前缺这两个成员，写 PairPage 用例会拿到
    // `client.pairWithInvite is not a function`。
    pairWithInvite = vi.fn((): Promise<unknown> => Promise.resolve({}));
    pairWithTransfer = vi.fn((): Promise<unknown> => Promise.resolve({}));


    // ── 订阅接口：一律返回退订函数 ──
    // store/组件会把返回值当退订回调存起来并在卸载时调用，漏定义就是「不是函数」。
    onState(): () => void {
      return () => undefined;
    }
    onRefresh(): () => void {
      return () => undefined;
    }
    onReplaced(): () => void {
      return () => undefined;
    }
    onRevoked(): () => void {
      return () => undefined;
    }
    onEvent(): () => void {
      return () => undefined;
    }
    onLatency(): () => void {
      return () => undefined;
    }
    onRelays(): () => void {
      return () => undefined;
    }
    onProbeDead(): () => void {
      return () => undefined;
    }

    constructor() {
      Object.assign(this, opts.methods ?? {});
    }
  };
}

/** 返回被 mock 的模块形状：原模块全部导出 + 替换后的 `RpcClient`。 */
export function mockRpcClientModule<T extends object>(
  orig: T,
  opts: RpcClientMockOptions = {},
): T & { RpcClient: new () => unknown } {
  return { ...orig, RpcClient: RpcClientMockClass(opts) as unknown as new () => unknown };
}
