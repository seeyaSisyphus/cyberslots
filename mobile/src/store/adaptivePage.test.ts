/**
 * @vitest-environment jsdom
 *
 * 自适应页大小（手机端「性能与内容分开处理」）回归：
 *  - 口径：按已解析 items 做轻量字节估算（**不 stringify**，避免为 MB 级对象再复制一份字符串）；
 *  - 超大体量页 → 下一页 limit 按比例缩小，地板**按单条体量推导**（可低到 1）——
 *    旧实现的硬地板 50 在「单条 1M 字符」下会把页顶回 50，本文件对应断言会直接红；
 *  - **冷启动（账本为空）首拉**也不吃满页：按 COLD_START_PAGE_LIMIT 保守起步后
 *    立即由实测体量接管（旧实现首拉恒 desired = 500/140，本文件对应断言会红）；
 *  - 连续小页 → 逐步长回上限 500；
 *  - 重会话整段分页到底：消息总数 == total，一条不少、不重、不乱序；
 *  - 首屏 80 条（FIRST_PAINT_TAIL）刻意不参与自适应。
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { RemoteMessage } from '../rpc/protocol';
import {
  COLD_START_PAGE_LIMIT,
  OLDER_PAGE_MAX_WITH_ANCHOR,
  PAGE_BYTES_TARGET,
  PAGE_LIMIT_ABS_MIN,
  PAGE_LIMIT_MAX,
  adaptivePageLimit,
  client,
  estimateItemsBytes,
  fetchOlderPage,
  fetchOlderRange,
  learnPageBytes,
  loadTailWindow,
  nextPageLimit,
} from './remoteStore';

type PageParams = { sessionId: string; offset?: number; limit?: number };
const callMock = client.call as unknown as Mock<(method: string, params?: unknown) => Promise<unknown>>;

/** 虚拟服务端：getMessages 按 offset/limit 切真源、getMessagesTail 回尾部 limit 条，
 *  两者都回真实 total —— 与服务端口径一致（服务端另有 1..500 clamp，这里不施加，
 *  因为本文件的断言看的是**发出的请求参数**，不是回来的条数）。 */
function serve(messages: RemoteMessage[]): void {
  callMock.mockImplementation(async (method: string, params?: unknown) => {
    const p = (params ?? {}) as PageParams;
    if (method === 'session.getMessages') {
      const offset = Math.max(0, p.offset ?? 0);
      const limit = Math.max(0, p.limit ?? 0);
      return { total: messages.length, items: messages.slice(offset, offset + limit) };
    }
    if (method === 'session.getMessagesTail') {
      const limit = Math.max(0, p.limit ?? 0);
      return { total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) };
    }
    return {};
  });
}

const requestsOf = (method: string): PageParams[] =>
  callMock.mock.calls.filter((c) => c[0] === method).map((c) => c[1] as PageParams);

function textMsg(id: number, chars = 0): RemoteMessage {
  return {
    kind: 'text',
    id: `m-${id}`,
    turnId: 1,
    text: chars > 0 ? 'x'.repeat(chars) : `body-${id}`,
    streaming: false,
    createdAt: id,
  };
}

/** 超大页：500 条 × 8400 字符 ≈ 5.0 MiB 估算（> 4 MiB 目标）。 */
const heavyPage = (): RemoteMessage[] => Array.from({ length: 500 }, (_, i) => textMsg(i, 8400));
const lightPage = (n = 500): RemoteMessage[] => Array.from({ length: n }, (_, i) => textMsg(i));

/** 单条 1M 字符（估算 ≈2MB）的正文 —— 真实会话里 MB 级正文已实测存在。
 *  这里所有条目**共用同一个字符串实例**：估算只读 length，测试进程没必要真分配 50MB。 */
const HUGE_TEXT = 'x'.repeat(1_000_000);
const hugeItemPage = (n = 50): RemoteMessage[] =>
  Array.from({ length: n }, (_, i) => ({ ...textMsg(i), text: HUGE_TEXT }) as RemoteMessage);

beforeEach(() => {
  callMock.mockReset();
  serve([]);
});

describe('自适应页大小 —— 纯函数', () => {
  it('超目标：按 target/bytes 比例缩小（不设阻尼，尽快脱离危险区）', () => {
    expect(nextPageLimit(500, 4 * PAGE_BYTES_TARGET)).toBe(125);
    expect(nextPageLimit(500, 2 * PAGE_BYTES_TARGET)).toBe(250);
    // 地板按**单条体量**推导：400 条 ÷ 32 倍目标 → 单条 ≈0.08 目标 → 一页最多 12 条。
    // 旧实现把这里夹成 50（= 每条 0.08 目标的 50 条页 ≈4 倍目标）→ 本断言必红。
    expect(nextPageLimit(400, 32 * PAGE_BYTES_TARGET)).toBe(12);
  });

  it('单条本身就超目标：页大小收到 1（一条不少，靠往返次数兜）', () => {
    // 20 条 × 3 倍目标：单条 = 3 倍目标 → 一页最多 0 条 → 收到绝对下限 1
    expect(nextPageLimit(20, 20 * 3 * PAGE_BYTES_TARGET)).toBe(1);
    // 估算超预算（Infinity）同样按最小页处理：估不动绝不当作「这页很轻」
    expect(nextPageLimit(PAGE_LIMIT_MAX, Number.POSITIVE_INFINITY)).toBe(1);
    // 学到的 1 条页不会被名义地板顶回去（旧实现在输入处夹 50 → 必红）
    expect(nextPageLimit(1, 1024)).toBe(2); // 轻页才允许长回
    expect(nextPageLimit(1, 8 * PAGE_BYTES_TARGET)).toBe(1);
  });

  it('「50 条 × 1M 字符」：下一页 limit 必须 < 50（旧实现被硬地板 50 击穿 → 必红）', () => {
    const fifty = hugeItemPage(50); // 单条 ≈2MB 估算 → 一页 ≈100MB 估算
    const bytes = estimateItemsBytes(fifty);
    expect(bytes).toBeGreaterThan(20 * PAGE_BYTES_TARGET);
    const next = nextPageLimit(50, bytes);
    // 旧实现（硬地板 50）：max(50, floor(50 × 目标/体量)) = 50 —— 一页仍 50×2MB ≈ 100MB，
    // 自适应被击穿。这一行把旧值写在用例里，就是「旧行为必红」的对照。
    const legacy = Math.max(50, Math.min(PAGE_LIMIT_MAX, Math.floor(50 * (PAGE_BYTES_TARGET / bytes))));
    expect(legacy).toBe(50);
    expect(next).toBeLessThan(legacy);
    expect(next).toBeLessThan(COLD_START_PAGE_LIMIT);
    expect(next).toBe(2); // 目标 ÷ 单条 ≈ 4MiB ÷ 2MB
    expect(next).toBeGreaterThanOrEqual(PAGE_LIMIT_ABS_MIN);
    // 收敛后的页体量确实回到目标量级（估算 ≈ 2 × 单条）
    expect(next * (bytes / 50)).toBeLessThanOrEqual(PAGE_BYTES_TARGET);
  });

  it('未超目标：仅在「倍率放大后仍在安全余量内」才长回去，否则维持（防横跳）', () => {
    expect(nextPageLimit(200, 1024)).toBe(400);
    expect(nextPageLimit(400, 1024)).toBe(PAGE_LIMIT_MAX); // 800 → 夹到上限
    // 已贴近目标：放大后必超 → 维持现值，不在目标上下反复横跳
    expect(nextPageLimit(250, PAGE_BYTES_TARGET * 0.7)).toBe(250);
    // 正好压在目标上：继续缩一点
    expect(nextPageLimit(250, PAGE_BYTES_TARGET * 1.2)).toBe(208);
  });

  it('连续小页：逐步长回上限（50 → 100 → 200 → 400 → 500）', () => {
    let limit = COLD_START_PAGE_LIMIT;
    const steps = [limit];
    for (let i = 0; i < 6; i++) {
      limit = nextPageLimit(limit, 1024);
      steps.push(limit);
    }
    expect(steps).toEqual([50, 100, 200, 400, 500, 500, 500]);
    expect(Math.max(...steps)).toBe(PAGE_LIMIT_MAX);
  });

  it('估算口径：字符串按 2 字节/码元计（UTF-16），量级与真实 JSON 可比', () => {
    const page = heavyPage();
    const est = estimateItemsBytes(page);
    const jsonBytes = JSON.stringify(page).length;
    expect(est).toBeGreaterThan(0);
    // 口径是「解析后 JS 字符串内存」：ASCII 在 V8 为 latin1（1 字节/码元），
    // 这里按 2 字节/码元计 → 对全 ASCII 内容比落盘 JSON 还大约 2×（保守方向）
    expect(est).toBeGreaterThan(jsonBytes);
    expect(est).toBeLessThan(jsonBytes * 3);
  });

  it('估算超预算（病态深嵌套 / 节点爆量）一律返回 Infinity，不吐零（低估是危险方向）', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 5000; i++) deep = { child: deep };
    expect(() => estimateItemsBytes([deep])).not.toThrow();
    // 旧实现返回 0（=「这页很轻」）→ 账本会学出更大的页；现在按「无限重」保守处理
    expect(estimateItemsBytes([deep])).toBe(Number.POSITIVE_INFINITY);
    expect(nextPageLimit(PAGE_LIMIT_MAX, estimateItemsBytes([deep]))).toBe(1);
    // 节点爆量同理（20 万个元素即触顶）
    expect(estimateItemsBytes([{ big: Array.from({ length: 200_001 }, () => 0) }])).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe('自适应页大小 —— loadTailWindow（首屏 / 刷新窗）', () => {
  it('冷启动首拉保守 + 上页超目标后按单条体量缩小（旧实现恒满页 500 → 必红）', async () => {
    serve(hugeItemPage(PAGE_LIMIT_MAX)); // 500 条 × 1M 字符：单条 ≈2MB 估算
    await loadTailWindow('adaptive-tail-big', PAGE_LIMIT_MAX, { adaptive: true });
    await loadTailWindow('adaptive-tail-big', PAGE_LIMIT_MAX, { adaptive: true });
    const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
    // 账本空（冷启动）→ 首拉是保守页而不是满页 —— 旧实现首拉恒 500 → 必红
    expect(limits[0]).toBe(COLD_START_PAGE_LIMIT);
    expect(limits[0]).toBeLessThan(PAGE_LIMIT_MAX);
    // 首拉那 50 条已经 ≈100MB 估算 → 下一页按单条体量收到 2 条；
    // 旧实现：地板 50 → 恒 50（= 每条 2MB 的 50 条页 ≈100MB）→ 下面两条必红
    expect(limits[1]).toBeLessThan(COLD_START_PAGE_LIMIT);
    expect(limits[1]).toBeGreaterThanOrEqual(PAGE_LIMIT_ABS_MIN);
    expect(limits[1]).toBe(
      nextPageLimit(
        COLD_START_PAGE_LIMIT,
        estimateItemsBytes(hugeItemPage(PAGE_LIMIT_MAX).slice(-COLD_START_PAGE_LIMIT)),
      ),
    );
  });

  it('冷启动（账本为空）首拉不得是满页重页：desired=500/140 都从保守页起步，再由实测接管', async () => {
    const sid = 'adaptive-cold-start';
    serve(lightPage(1000));
    await loadTailWindow(sid, PAGE_LIMIT_MAX, { adaptive: true });
    // 轻页实测后的翻倍长回：不是永久降级，第二拉就翻倍
    await loadTailWindow(sid, PAGE_LIMIT_MAX, { adaptive: true });
    const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
    // 旧实现：账本为空即原样返回 desired → 首拉 500（满页重页）→ 本断言必红
    expect(limits[0]).toBe(COLD_START_PAGE_LIMIT);
    expect(limits[1]).toBe(COLD_START_PAGE_LIMIT * 2);
    // 冷启动时刷新窗（desired=140）同样从保守页起步 —— 旧实现 = 140（真机最坏 ≈4.7MB）
    expect(adaptivePageLimit('adaptive-cold-start-fresh', 140)).toBe(COLD_START_PAGE_LIMIT);
    // 学习值在 desired 更小时不顶大（刷新窗语义上限照旧优先）
    expect(adaptivePageLimit(sid, 140)).toBe(140);
    expect(adaptivePageLimit(sid, PAGE_LIMIT_MAX)).toBe(COLD_START_PAGE_LIMIT * 4);
  });

  it('冷启动首拉用保守页的代价有界：重尾会话首拉仍远小于满页（给出断言口径）', async () => {
    const sid = 'adaptive-cold-start-heavy';
    serve(hugeItemPage(500)); // 全是 1M 字符正文
    const r = await loadTailWindow(sid, PAGE_LIMIT_MAX, { adaptive: true });
    expect(requestsOf('session.getMessagesTail').map((p) => p.limit)).toEqual([COLD_START_PAGE_LIMIT]);
    // 口径：首拉实际吃下的估算体量，至少比「旧实现的满页」小 5 倍（这里是 1/10）
    const bytes = estimateItemsBytes(r.items);
    expect(bytes * 5).toBeLessThanOrEqual(estimateItemsBytes(hugeItemPage(PAGE_LIMIT_MAX)));
    expect(r.items.length).toBe(COLD_START_PAGE_LIMIT);
  });

  it('连续小页（账本已有收缩值）→ 页大小长回上限 500', async () => {
    const sid = 'adaptive-tail-grow';
    // 直接落一个「已收缩」的账本（真机上由重页实测学到），聚焦「长回」这条路径：
    // 9MB 估算 ÷ 500 条 → 单条约 18KB → 下一页 limit = 4MiB/18KB ≈ 233
    learnPageBytes(sid, PAGE_LIMIT_MAX, [{ text: 'x'.repeat(4_500_000) }]);
    const shrunk = adaptivePageLimit(sid, PAGE_LIMIT_MAX);
    expect(shrunk).toBe(233);
    serve(lightPage(500));
    for (let i = 0; i < 4; i++) await loadTailWindow(sid, PAGE_LIMIT_MAX, { adaptive: true });
    const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
    expect(limits[0]).toBe(shrunk); // 先按收缩值取（旧实现恒 500 → 必红）
    expect(limits[limits.length - 1]).toBe(PAGE_LIMIT_MAX); // 轻页两轮即长回上限
  });

  it('首屏 80 条不参与自适应：账本再小，不传 adaptive 仍照要 80（求快）', async () => {
    const sid = 'adaptive-first-paint';
    learnPageBytes(sid, PAGE_LIMIT_MAX, [{ text: 'x'.repeat(4_500_000) }]); // 账本 → 233
    serve(lightPage(500));
    await loadTailWindow(sid, 80);
    await loadTailWindow(sid, PAGE_LIMIT_MAX, { adaptive: true });
    const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
    expect(limits[0]).toBe(80); // 首屏恒 80
    expect(limits[1]).toBeLessThan(PAGE_LIMIT_MAX); // 同一账本在大页路径上生效
  });

  it('adaptivePageLimit 只在上限处收敛：desired 更小时取 desired（刷新窗不被顶大）', () => {
    const sid = 'adaptive-cap';
    learnPageBytes(sid, PAGE_LIMIT_MAX, [{ text: 'x'.repeat(4_500_000) }]); // 账本 → 233
    expect(adaptivePageLimit(sid, 140)).toBe(140);
    expect(adaptivePageLimit(sid, PAGE_LIMIT_MAX)).toBe(233);
  });
});

describe('自适应页大小 —— 整段加载（fetchOlderRange）', () => {
  /** 重会话：5000 条，最近 300 条每条 10 万字符（估算 ≈200KB/条 → 50 条页 ≈10MB）。
   *  同样共用字符串实例，避免测试进程真分配 30MB。 */
  const HEAVY_TEXT = 'x'.repeat(100_000);
  const heavySession = (): RemoteMessage[] =>
    Array.from({ length: 5000 }, (_, i) =>
      i >= 4700 ? ({ ...textMsg(i), text: HEAVY_TEXT } as RemoteMessage) : textMsg(i),
    );

  it('分页到底：消息总数为 total，一条不少、不重、不乱序', async () => {
    const all = heavySession();
    serve(all);
    const range = await fetchOlderRange('adaptive-full', all.length, all.length, PAGE_LIMIT_MAX);
    expect(range).not.toBeNull();
    expect(range!.items.length).toBe(all.length);
    expect(range!.items.map((m) => m.id)).toEqual(all.map((m) => m.id));
    // 确实分了多页（不是「一次拉完」的假绿）
    expect(range!.requests).toBeGreaterThan(5);
    const limits = requestsOf('session.getMessages').map((p) => p.limit!);
    const offsets = requestsOf('session.getMessages').map((p) => p.offset!);
    // 冷启动首拉保守（旧实现首拉恒 500 → 必红）
    expect(limits[0]).toBe(COLD_START_PAGE_LIMIT);
    // 自适应确实生效，且能压到保守页**以下**：旧实现（硬地板 50）恒 ≥50 → 本断言必红
    expect(limits.some((l) => l < COLD_START_PAGE_LIMIT)).toBe(true);
    expect(limits.every((l) => l >= PAGE_LIMIT_ABS_MIN && l <= PAGE_LIMIT_MAX)).toBe(true);
    // 每页都紧贴上一页的起点（连续覆盖、无洞、offset 连续）。注意**首拉之后**每页
    // 会多取一条做锚点校验（那条是紧随其后的已知消息，用来证明本批没被前插顶偏），
    // 所以「本页实际覆盖面」= limit - 1；数据连续性已由上面 items 逐条相等兜住。
    const spans = limits.map((l, i) => (i === 0 ? l : l - 1));
    expect(spans.every((s) => s >= PAGE_LIMIT_ABS_MIN)).toBe(true);
    for (let i = 1; i < offsets.length; i++) {
      expect(offsets[i]! + spans[i]!).toBe(offsets[i - 1]!);
    }
    // 收敛后（冷启动首拉之后）每页估算体量都 ≤ 目标：均匀重会话下页大小由
    // 「目标 ÷ 单条体量」决定（≈20 条 × 200KB ≈ 4MB），这是「单页体量可控」的硬证据
    for (let i = 1; i < limits.length; i++) {
      const page = all.slice(offsets[i]!, offsets[i]! + spans[i]!);
      expect(estimateItemsBytes(page)).toBeLessThanOrEqual(PAGE_BYTES_TARGET);
    }
  });

  it('单条本身就超目标：页大小收到 1，仍能逐页取完（一条不少、不死循环）', async () => {
    // 60 条，单条约 16MB 估算（估算超预算 → Infinity，等价于「单条就超目标」）
    const node = { big: Array.from({ length: 200_001 }, () => 0) };
    const all: RemoteMessage[] = Array.from(
      { length: 60 },
      (_, i) => ({ ...textMsg(i), nested: node }) as unknown as RemoteMessage,
    );
    serve(all);
    const range = await fetchOlderRange('adaptive-huge-item', all.length, all.length, PAGE_LIMIT_MAX);
    expect(range).not.toBeNull();
    expect(range!.items.length).toBe(60); // 一条不少
    expect(range!.items.map((m) => m.id)).toEqual(all.map((m) => m.id));
    const limits = requestsOf('session.getMessages').map((p) => p.limit!);
    expect(limits[0]).toBe(COLD_START_PAGE_LIMIT); // 冷启动首拉保守
    // 之后每页取 1 条 + 1 条锚点校验（首拉无锚点，故不计这多出的一条）
    expect(limits.slice(1).every((l) => l === PAGE_LIMIT_ABS_MIN + 1)).toBe(true);
    expect(range!.requests).toBe(11); // 50 + 10×1 —— 页小但仍在前进（绝不为 0）
  });

  it('无锚点（整段加载首拉）仍走严格口径：total 不符即返回 null', async () => {
    const all = heavySession();
    serve(all);
    // expectedTotal 大于服务端实际 total = 期间发生了截断 → [0, expectedTotal) 的偏移不再可信
    expect(await fetchOlderRange('adaptive-abort-shrink', all.length, all.length + 1, PAGE_LIMIT_MAX)).toBeNull();
  });

  it('锚点吻合 → 照常取满前缀，且 total 变大不作废', async () => {
    const all = heavySession();
    serve(all);
    const start = all.length - 5;
    // expectedTotal 故意小于服务端实际 total（模拟取数期间服务端追加了新消息）：旧实现
    // `!==` 即作废 → 活跃回合里 total 每条消息都变 → 每 900ms 白重跑一轮整段加载
    //（实测 getMessages 相邻间隔 47% 精确落在 AUTO_LOAD_ERROR_DELAY_MS=900，且 100%
    // 位于活跃回合窗口内）。锚点吻合时这一批是可信的，必须取满。
    const range = await fetchOlderRange('adaptive-grow-ok', start, all.length - 1, PAGE_LIMIT_MAX, undefined, all[start]!.id);
    expect(range).not.toBeNull();
    expect(range!.items.map((m) => m.id)).toEqual(
      all.slice(0, start).map((m) => m.id),
    );
  });

  it('锚点对不上（取数期间被前插顶偏）→ 放弃本批返回 null', async () => {
    const all = Array.from({ length: 300 }, (_, i) => textMsg(i));
    // 模拟 messageFold 在活跃回合里把迟到正文 splice 到未应答提问卡之前：数组变长、
    // 且更早的下标整体右移 —— 这种情形只看 total 单调是拦不住的（total 确实在变大）。
    serve([textMsg(9999), ...all]);
    const start = 200;
    // 客户端按旧下标认识锚点，而那个位置现在换成了别的消息 → 必须丢弃本批
    expect(await fetchOlderRange('adaptive-anchor-shift', start, all.length, PAGE_LIMIT_MAX, undefined, all[start]!.id)).toBeNull();
  });

  it('短页（服务端 total 变小 / undo 截断）→ 放弃本批返回 null', async () => {
    const all = Array.from({ length: 300 }, (_, i) => textMsg(i));
    serve(all.slice(0, 250)); // 服务端已截断到 250 条
    expect(await fetchOlderRange('adaptive-short-page', 250, all.length, PAGE_LIMIT_MAX, undefined, all[250]!.id)).toBeNull();
  });

  it('有锚点时单页上限 499：一次请求取回「页 + 锚点」，且从不发出超服务端上限的 limit', async () => {
    const all = Array.from({ length: 900 }, (_, i) => textMsg(i));
    serve(all);
    // 锚点固定在下标 start+count 上，所以页 499 + 锚点 1 = 一次 500 条的请求。
    const page = await fetchOlderPage('adaptive-anchor-cap', 100, OLDER_PAGE_MAX_WITH_ANCHOR, all[599]!.id, all.length);
    expect(page?.items.length).toBe(OLDER_PAGE_MAX_WITH_ANCHOR);
    expect(page!.items[0]!.id).toBe(all[100]!.id);
    // 服务端对 limit>500 是 invalid_params **报错**（不是 clamp）：断言我们从未发出 >500
    expect(requestsOf('session.getMessages').every((p) => (p.limit ?? 0) <= PAGE_LIMIT_MAX)).toBe(true);
    // 锚点不符 → 丢弃本批
    expect(await fetchOlderPage('adaptive-anchor-cap-b', 100, OLDER_PAGE_MAX_WITH_ANCHOR, all[600]!.id, all.length)).toBeNull();
    // 调用方漏压页长（count 超上限）→ **显式拒绝**，不得静默退回严格口径：
    // 那条口径在活跃回合里 total 每条消息都变，会退化成恒失败 + 900ms 空转。
    expect(await fetchOlderPage('adaptive-anchor-over', 100, 500, all[600]!.id, all.length)).toBeNull();
    // 对照：同一请求在无锚点（整段加载首拉）下是合法的严格口径，照常取满
    const loose = await fetchOlderPage('adaptive-anchor-over-2', 100, 500, undefined, all.length);
    expect(loose?.items.length).toBe(500);
  });

  it('shouldAbort 生效：会话切换 / 卸载后立刻停手并返回 null', async () => {
    const all = heavySession();
    serve(all);
    let calls = 0;
    const aborted = await fetchOlderRange('adaptive-abort-flag', all.length, all.length, PAGE_LIMIT_MAX, () => {
      calls += 1;
      return calls > 1; // 第 1 次（首页前）放行，取值后立刻停
    });
    expect(aborted).toBeNull();
    expect(requestsOf('session.getMessages').length).toBe(1);
  });

  it('空页即放弃（服务端异常时不死循环）', async () => {
    const all = Array.from({ length: 100 }, (_, i) => textMsg(i));
    serve([]); // total 恒 0 → 首页也空
    expect(await fetchOlderRange('adaptive-empty', 100, 100, PAGE_LIMIT_MAX)).toBeNull();
  });
});
