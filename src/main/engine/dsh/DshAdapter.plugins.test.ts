/**
 * DshAdapter 插件状态回声回归（U3）—— 真实链路：`$events` 的
 * `plugin-manager/changed` 经 `DshServerHost` 广播到本适配器、`pluginManager/
 * listBundles` 的 wire 信封经 `dshRpc` 走通，断言两件事的**如实性与一次性**：
 *
 *   (a) 配置变更 → 恰好一条「新建会话才生效」的系统提示，重复事件不刷屏；
 *   (b) 已配置组合包加载失败 → 如实回声（名字取自只读清单的 `enabled && error`，
 *       **不**做 stderr 关键字匹配、不猜）。
 *
 * 两条的**互斥口径**（U3 收口裁定）：一次信号最多一条公告 —— 健康面这次报出了
 * 「配了没生效」的失败时，(a) 让位（插件根本没起来时「新建会话才生效」是误导）；
 * 健康面无新料可报时 (a) 按其自身的一次性去重独立成立（让位只影响当次信号）。
 * **边界**：若每条信号都携带**新的**失败集合，健康面每次都报失败，(a) 会一直被
 * 压制（不是「每信号一次必然轮到」）—— 这是刻意的取舍，不是覆盖缺口隐藏。
 *
 * 为什么必须有这个文件：这两条都曾是**完全静默**的（变更进静默表、加载失败无人读）。
 * 静默的代价是用户只能看到「新工具没出现」而得不到任何解释，插件坏了也没有出口。
 * 反向用例（未选中的条目带 error 不得报）钉住判据不是「只要有条目就报」。
 *
 * fetch 全程打桩（wire 面 = {type:'server-response'} 信封），不起进程。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';
import { compatAudit } from '../compatAudit';

/** pluginManager/listBundles 的下一份应答（队列式：start 与每次信号各取一份）。 */
interface BundleResponse {
  payload: unknown;
  fail?: 'http' | 'throw';
}

/** 一条 wire 形态的 BundleInfo（只列本判据用到的字段）。 */
function bundle(name: string, enabled: boolean, error?: { code: string; diagnostic?: string }): Record<string, unknown> {
  return { name, enabled, installed: true, optional: false, removable: true, availability: 'profile', rows: [], overrides: [], ...(error ? { error } : {}) };
}

function okResponse(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), { status: 200 });
}

/** 把某次 RPC 的应答「押后投递」（在途 = 响应尚未落地）—— 用来真走 epoch 作废。 */
interface BundleHold {
  holdNext: () => void;
  /** 投递当前押住的应答（wire = {type:'server-response'} 信封）。 */
  respond: (value: unknown) => void;
  pending: () => number;
}

interface FetchStub extends BundleHold {
  calls: string[];
  bundleCalls: () => number;
}

function stubFetch(bundles: BundleResponse[], hold = false): FetchStub {
  const calls: string[] = [];
  const held: Array<{ rpcId: string; resolve: (res: Response) => void }> = [];
  const holdNext = { armed: false };
  const build = (req: { rpcId: string }, next: BundleResponse): Response | Promise<Response> => {
    if (next.fail === 'http') return new Response('boom', { status: 500 });
    if (next.fail === 'throw') throw new Error('network down');
    return okResponse(req, next.payload);
  };
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { request?: { sessionId: string } } } };
    calls.push(req.method);
    switch (req.method) {
      // 新会话启动：存在性探针明确返回「不存在」，随后才允许 create。
      case 'session/projections':
        return okResponse(req, null);
      case 'session/create':
        return okResponse(req, { sessionId: req.payload.args.request!.sessionId, agentPreset: 'standard' });
      case 'session/modelCatalog':
        return okResponse(req, { groups: [] });
      case 'agentPresets/list':
        return okResponse(req, { presets: [{ id: 'standard' }] });
      case 'commands/list':
        return okResponse(req, []);
      case 'commands/execute':
        return okResponse(req, { commandId: 'c0', result: { kind: 'success', text: 'ok' } });
      case 'pluginManager/listBundles': {
        const next = bundles.shift() ?? { payload: [] };
        if (hold && holdNext.armed) {
          holdNext.armed = false;
          return new Promise<Response>((resolve) => held.push({ rpcId: req.rpcId, resolve }));
        }
        return build(req, next);
      }
      default:
        return okResponse(req, {});
    }
  });
  return {
    calls,
    bundleCalls: () => calls.filter((m) => m === 'pluginManager/listBundles').length,
    holdNext: () => {
      holdNext.armed = true;
    },
    respond: (value) => {
      const h = held.shift();
      if (!h) throw new Error('没有押住的 listBundles 应答');
      // rpcId 必须是那条请求的（dshRpc 只认回执里的 rpcId）。
      h.resolve(new Response(JSON.stringify({ type: 'server-response', rpcId: h.rpcId, result: { ok: true, value } }), { status: 200 }));
    },
    pending: () => held.length,
  };
}

interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  /** 触发一次宿主级 plugin-manager/changed 广播（= 宿主的真实投递路径）。 */
  emitPluginsChanged: () => void;
  pluginsSubscribed: () => boolean;
  /** 宿主 server 代次（`ensureLive` 的换代判据）——推进它即模拟 server 崩溃重启。 */
  serverGen: { value: number };
}

function makeAdapter(): Harness {
  const pluginsChanged = new Set<(reason: string) => void>();
  const events: EngineEvent[] = [];
  const serverGen = { value: 1 };
  const host = {
    ensure: async () => undefined,
    get gen() {
      return serverGen.value;
    },
    stop: () => undefined,
    conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
    onExit: () => () => undefined,
    onCatalogSignal: () => () => undefined,
    onCommandsChanged: () => () => undefined,
    onPluginsChanged: (fn: (reason: string) => void) => {
      pluginsChanged.add(fn);
      return () => pluginsChanged.delete(fn);
    },
    subscribeSession: () => () => undefined,
    subscribeSubagent: () => () => undefined,
  } as unknown as DshServerHost;
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    host,
    (e) => events.push(e),
  );
  return {
    adapter,
    events,
    emitPluginsChanged: () => {
      for (const fn of [...pluginsChanged]) fn('bundle');
    },
    pluginsSubscribed: () => pluginsChanged.size > 0,
    serverGen,
  };
}

const noticesOf = (events: EngineEvent[]): string[] =>
  events.filter((e) => e.type === 'system.notice').map((e) => (e as { text: string }).text);

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter · 插件配置变更回声（U3-a）', () => {
  it('★ 变更信号 → 恰好一条「新建会话才生效」的提示；重复事件不刷屏', async () => {
    stubFetch([]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(h.pluginsSubscribed(), '会话在线期必须订阅插件配置变更信号').toBe(true);
    expect(noticesOf(h.events)).toEqual([]); // 未变更：不得先弹一条

    h.emitPluginsChanged();
    h.emitPluginsChanged();
    h.emitPluginsChanged();
    await vi.waitFor(() => expect(noticesOf(h.events)).toHaveLength(1));

    const notice = noticesOf(h.events)[0]!;
    expect(notice).toContain('插件配置已变更');
    // 文案必须说清「做什么」（新建会话），而不是只说「变了」。
    expect(notice).toContain('新建会话');
    // 再等一拍：迟到的重复投递同样不得追加第二条（一次性）。
    await new Promise((r) => setTimeout(r, 20));
    expect(noticesOf(h.events)).toHaveLength(1);
  });

  it('★ dispose 退订：会话关闭后不再有插件信号回声', async () => {
    stubFetch([]);
    const h = makeAdapter();
    await h.adapter.start();
    await h.adapter.dispose();
    expect(h.pluginsSubscribed(), 'dispose 必须退订插件信号').toBe(false);
    expect(noticesOf(h.events)).toEqual([]);
  });

  it('★ 押住的 listBundles 应答在新一代健康复读（换代）之后才落地 → 旧代应答不弹公告（真走 epoch）', async () => {
    // 路径钉死：**不是**靠退订/ disposed 兜底 —— startInner 的那次复读被押住，
    // 由 `ensureLive` 换代触发的新一次 checkPluginHealth（`pluginEpoch` 自增）
    // 让旧代应答作废；旧代载荷带失败项，若 epoch 守卫失效就会多弹一条。
    const fetchStub = stubFetch(
      [
        { payload: [bundle('dsh-plugin-stale', true, { code: 'not-found' })] }, // 押住、后落地（旧代）
        { payload: [bundle('dsh-plugin-live', true, { code: 'not-found' })] }, // 新一代照常报
      ],
      true,
    );
    const h = makeAdapter();
    fetchStub.holdNext(); // 押住 startInner 的复读（在途 → startInner 也停在这一步）
    // 不能 await start()：它正卡在押住的复读上（这正是在途的定义）。
    const started = h.adapter.start().catch(() => undefined);
    await vi.waitFor(() => expect(fetchStub.pending()).toBe(1));
    expect(noticesOf(h.events)).toEqual([]); // 应答还没落地：一条都不许先弹

    h.serverGen.value = 2; // server 换代（崩溃重启）
    // 发送前置 ensureLive（换代重建）→ 新一代 checkPluginHealth：不等 prompt 收尾
    //（本用例只关心健康复读的代次，回合本身由 default 桩应答兜住）。
    void h.adapter.prompt('hi');
    await vi.waitFor(() => expect(fetchStub.bundleCalls()).toBe(2));
    await vi.waitFor(() => expect(noticesOf(h.events)).toHaveLength(1));
    expect(noticesOf(h.events)[0]).toContain('dsh-plugin-live');

    // 旧代应答现在才落地：epoch 已换代 → 必须丢弃（不得再弹 stale）。
    expect(fetchStub.pending()).toBe(1);
    fetchStub.respond([bundle('dsh-plugin-stale', true, { code: 'not-found' })]);
    await started; // 旧代复读被作废后 startInner 走完（未被 epoch 拦下就会先弹 stale）
    await new Promise((r) => setTimeout(r, 20));
    expect(noticesOf(h.events)).toHaveLength(1);
    expect(noticesOf(h.events).join()).not.toContain('dsh-plugin-stale');

    await h.adapter.dispose();
  });
});

describe('DshAdapter · 已配置插件加载失败如实回声（U3-b）', () => {
  it('★ 已选中且带 error 的组合包 → 如实回声（名字取自只读清单，不做关键字匹配）', async () => {
    const { bundleCalls } = stubFetch([
      { payload: [bundle('dsh-plugin-broken', true, { code: 'incompatible-version', diagnostic: 'peer mismatch' }), bundle('dsh-plugin-fine', true)] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();

    // 判据来自只读 RPC（不是 stderr 关键字匹配）。
    expect(bundleCalls()).toBe(1);
    const notice = noticesOf(h.events)[0]!;
    expect(notice).toContain('插件加载失败');
    expect(notice).toContain('dsh-plugin-broken');
    // 正常加载的那些组合包不得被一起点名（否则就是谎报）。
    expect(notice).not.toContain('dsh-plugin-fine');
  });

  it('★ 同一组失败重复复读不重复投递（去重按失败集合签名）', async () => {
    const broken = bundle('dsh-plugin-broken', true, { code: 'not-found' });
    stubFetch([
      { payload: [broken] },
      // 复读两次同样的故障集合（信号触发）：签名不变 → **加载失败**公告不再弹；
      // 该信号只兑现「配置已变更」那一条（一次信号最多一条公告的口径）。
      { payload: [broken] },
      { payload: [broken] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(noticesOf(h.events)).toHaveLength(1);
    expect(noticesOf(h.events)[0]).toContain('dsh-plugin-broken');

    h.emitPluginsChanged();
    h.emitPluginsChanged();
    // 恰好两条：1 条加载失败（起步复读）+ 1 条「配置已变更」（首个信号；其自身一次性）。
    await vi.waitFor(() => expect(noticesOf(h.events)).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(noticesOf(h.events).filter((t) => t.includes('插件加载失败'))).toHaveLength(1);
    expect(noticesOf(h.events).filter((t) => t.includes('插件配置已变更'))).toHaveLength(1);
    expect(noticesOf(h.events)).toHaveLength(2);
  });

  it('★ 反向：未选中的条目带 error 不得报成加载失败（管理面诊断 ≠ 配了没生效）', async () => {
    stubFetch([
      {
        payload: [
          // 随附可选/按需目录项，用户没选（enabled:false），其 error 是管理面诊断。
          bundle('dsh-optional-not-selected', false, { code: 'not-bundle' }),
          bundle('dsh-plugin-fine', true),
        ],
      },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(noticesOf(h.events)).toEqual([]);
  });

  it('★ 失败集合变成另一组 → 照常再报（不是「报过就永久闭嘴」），且该信号只出这一条', async () => {
    stubFetch([
      { payload: [bundle('dsh-plugin-a', true, { code: 'not-found' })] },
      // dsh-plugin-b 的码是 `not-bundle`：**被选中的名字没有组合包 patch** = 用户配了它、
      // 它加载不起来（dsh index.ts:277/310）→ 属应报面（裁定见 parseBundleList 注释：
      // 判据是 enabled 字段，不按错误码分类；未选中的同码条目才是管理面诊断）。
      { payload: [bundle('dsh-plugin-b', true, { code: 'not-bundle' })] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(noticesOf(h.events)).toHaveLength(1);
    expect(noticesOf(h.events)[0]).toContain('dsh-plugin-a');

    h.emitPluginsChanged();
    await vi.waitFor(() => expect(noticesOf(h.events).filter((t) => t.includes('插件加载失败'))).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 20));
    // 这次信号报出了「配了没生效」的失败 → 不再补「配置已变更」（一次信号最多一条公告）。
    expect(noticesOf(h.events).filter((t) => t.includes('插件配置已变更'))).toHaveLength(0);
    expect(noticesOf(h.events)).toHaveLength(2);
    expect(noticesOf(h.events)[1]).toContain('dsh-plugin-b');
  });

  it('★ 让位只影响当次信号：紧随其后的健康面无新料信号仍把「配置已变更」投出去（其自身一次性独立成立）', async () => {
    const same = [bundle('dsh-plugin-b', true, { code: 'not-bundle' })];
    stubFetch([
      { payload: [bundle('dsh-plugin-a', true, { code: 'not-found' })] },
      { payload: same },
      { payload: same },
    ]);
    const h = makeAdapter();
    await h.adapter.start(); // 起步复读：失败 a
    h.emitPluginsChanged(); // 信号 1：失败集合变成 b → 只报失败（变更提示让位）
    await vi.waitFor(() => expect(noticesOf(h.events)).toHaveLength(2));
    expect(noticesOf(h.events).filter((t) => t.includes('插件配置已变更'))).toHaveLength(0);

    h.emitPluginsChanged(); // 信号 2：同一组失败复读 = 健康面无新料 → 变更提示独立成立
    await vi.waitFor(() => expect(noticesOf(h.events)).toHaveLength(3));
    expect(noticesOf(h.events)[2]).toContain('插件配置已变更');
    expect(noticesOf(h.events).filter((t) => t.includes('插件加载失败'))).toHaveLength(2);
  });

  it('★ 端点不可用（宿主未挂 plugin-manager）→ 只记审计，不谎报插件坏了', async () => {
    const { bundleCalls } = stubFetch([{ payload: [], fail: 'http' }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();

    expect(bundleCalls()).toBe(1);
    expect(noticesOf(h.events)).toEqual([]);
    expect(
      auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'rejected-method' && detail === 'pluginManager/listBundles'),
    ).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 畸形载荷（非数组）不许当成「无失败」：记账且不弹公告', async () => {
    stubFetch([{ payload: { ok: true, value: [] } }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();

    expect(noticesOf(h.events)).toEqual([]);
    expect(
      auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'parse-error' && detail === 'pluginManager/listBundles:value'),
    ).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 会话销毁后的迟到响应不再弹公告（epoch 作废）', async () => {
    stubFetch([{ payload: [] }]);
    const h = makeAdapter();
    await h.adapter.start();
    await h.adapter.dispose();
    h.emitPluginsChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(noticesOf(h.events)).toEqual([]);
  });
});
