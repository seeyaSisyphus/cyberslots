/**
 * BuiltinCdpBridge 协议单测：不碰 electron/playwright，用真实 ws 客户端 +
 * node fetch 对桥发 CDP 帧，backend 用 fake。覆盖 playwright connectOverCDP
 * 依赖的握手面（Browser.getVersion / setAutoAttach 重放 / attachedToTarget /
 * getTargetInfo 回读 targetId）、页面会话命令转发与事件扇出、两个桥层拦截
 * （captureScreenshot → 目标页帧采集原语；closeTarget 恒拒）、目标消失事件。
 *
 * S3-WC 追加（§5.5 / I10 / I11）：
 *  - 在途 RPC 表：单命令超时（表驱动档位）、同 id 只发一个终态帧（respond 幂等）；
 *  - 关停顺序：先 flush 终态帧（Bridge disposed）再 close(1001)，1s 内完成；
 *  - 目标消失 / 会话 detach 必须结算该会话在途命令（Target closed / Session detached）；
 *  - 错误文案白名单：后端 err.message（可能带 URL/路径）绝不透传；
 *  - stop 期间在途 start 不得复活（lifecycle 代次）。
 *
 * 变异点与预期红（契约 203，已逐个实测变红再还原）：
 *  - 删掉 beginRpc 的 timer → 「单命令超时」用例在 9999ms 处得到 resolved（该用例用假时钟
 *    + Promise.race 判 pending，不靠「测试超时」当信号）；
 *  - respond 不先删 pending → 「迟到应答」用例同 id 收到 2 帧（期望 1）；
 *  - stop 跳过 flush（直接 dispose）→ stop-pending 用例收不到「Bridge disposed」；
 *  - stop 只 wss.close()+http.close()（旧实现）→ stop-pending 用例 1s 内不返回（P1 实测挂）；
 *  - dropSession/onTargets 不结算 pending → target-closed / session-detached 用例 1s 内
 *    得到 'no-terminal-frame'（bounded 兜底，不挂 60s）；
 *  - 状态类命令超时不额外 detach → state-timeout 用例收不到 detachedFromTarget；
 *  - 透传 err.message → whitelist 用例拿到带 secret 路径的原文即红；
 *  - 去掉 lifecycle 代次复读 → resurrect 用例 start 成功（不 reject）且 listeningPort 非 0；
 *  - rpcTimeout 表退回单档 10s → timeout-table 用例红。
 *  - stop 不做「入口同步关闸」（upgrade/connection 不查代次与 stopping）→ stop-window
 *    用例里晚到的 WS 收到 101、stop 返回时仍未关闭（未纳管活动连接）；
 *  - start 不等 stopping → start-during-stop 用例 start 早于 stop 落定，拿到将死旧端口。
 *  - 去掉 benignNavigationCdpError 分级或漏接 Runtime.enable catch → 导航上下文销毁分级用例即红。
 */

import net, { type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { BuiltinCdpBridge, rpcTimeoutMs, type BuiltinBridgeTarget, type BuiltinOopifBridgeEvent } from './builtinCdpBridge';
import { BuiltinBrowserHost } from './BuiltinBrowserHost';
import { log } from '../log/logger';

/** 测试用 targetId（真实环境 = tab 主 frame 的 CDP frame id；桥对 id 不透明，任意串即可）。 */
const tid = (wc: number) => `frame-${wc}`;

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** fake backend：目标集可变，命令回显，事件手动注入；可挂起/抛错指定方法（超时与白名单用例）。 */
function fakeBackend(initial: BuiltinBridgeTarget[] = []) {
  const state = {
    targets: [...initial],
    sent: [] as Array<{ wc: number; method: string; params: Record<string, unknown> }>,
    eventSubs: new Map<number, Set<(m: string, p: unknown) => void>>(),
    captures: [] as Array<{ wc: number; quality: number }>,
    /** 这些方法的命令永不自行 settle（模拟 CDP 挂起）。 */
    hang: new Set<string>(),
    /** 这些方法直接抛错（模拟后端失败，错误文案可能带敏感信息）。 */
    fail: new Map<string, unknown>(),
    /** 被挂起的命令（release 时按方法兑现）。 */
    held: [] as Array<{ method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
    /** 命令到达桥侧的通知（假时钟用例不能用 setTimeout 轮询）。 */
    onSend: undefined as ((method: string) => void) | undefined,
  };
  const backend = {
    listTargets: () => state.targets,
    sendCdp: vi.fn((wc: number, method: string, params: Record<string, unknown>) => {
      state.sent.push({ wc, method, params });
      state.onSend?.(method);
      if (state.fail.has(method)) return Promise.reject(state.fail.get(method));
      if (state.hang.has(method)) {
        return new Promise<unknown>((resolve, reject) => {
          state.held.push({ method, resolve, reject });
        });
      }
      if (method === 'Runtime.evaluate') return Promise.resolve({ result: { value: `echo:${String(params.expression)}` } });
      return Promise.resolve({});
    }),
    onCdpEvent: (wc: number, cb: (m: string, p: unknown) => void) => {
      let set = state.eventSubs.get(wc);
      if (!set) {
        set = new Set();
        state.eventSubs.set(wc, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
    captureJpeg: vi.fn(async (wc: number, quality: number) => {
      state.captures.push({ wc, quality });
      return 'anBlZ2J5dGVz'; // base64 假图
    }),
    // Browser.getVersion 应答里的 UA 必须原样来自 backend（页面实收身份），桥不得自己拼。
    userAgent: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.137 Safari/537.36',
    emit(wc: number, method: string, params: unknown): void {
      for (const cb of state.eventSubs.get(wc) ?? []) cb(method, params);
    },
    /** 兑现被挂起的命令（验证「超时后迟到应答不得再发第二帧」）。 */
    release(method: string, value: unknown = {}): void {
      const i = state.held.findIndex((h) => h.method === method);
      if (i >= 0) state.held.splice(i, 1)[0]!.resolve(value);
    },
  };
  return { state, backend };
}

function target(wc: number, sessionId = 's1', url = 'https://a.example/'): BuiltinBridgeTarget {
  return { targetId: tid(wc), sessionId, webContentsId: wc, url, title: `tab-${wc}`, tabId: `tab-${wc}`, owner: 'agent', active: true };
}

/** 最小 CDP 客户端：id 自增 + 应答等待 + 事件收集。 */
class CdpClient {
  private readonly ws: WebSocket;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly events: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  /** 全部命令应答的原始 id/sessionId（按 id/sessionId 路由断言用）。 */
  readonly responses: Array<{ id: number; sessionId?: string; error?: { message: string } }> = [];
  /** 本端发出的命令（断言「哪个 id 收到几帧」用）。 */
  readonly sent: Array<{ id: number; method: string; sessionId?: string }> = [];
  /** 服务端关帧的 close code（stop 用例断言 1001）。 */
  readonly closeCode: Promise<number>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closeCode = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.on('message', (data: Buffer | string) => {
      const msg = JSON.parse(String(data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (msg.id !== undefined) {
        this.responses.push({ id: msg.id, sessionId: msg.sessionId, error: msg.error });
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId });
      }
    });
  }

  static async connect(url: string): Promise<CdpClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = ++this.seq;
    this.sent.push({ id, method, sessionId });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
    });
  }

  /** 等待满足条件的协议事件（轮询，1s 封顶）。 */
  async waitEvent(pred: (e: { method: string; params: Record<string, unknown>; sessionId?: string }) => boolean): Promise<void> {
    const deadline = Date.now() + 1000;
    for (;;) {
      if (this.events.some(pred)) return;
      if (Date.now() > deadline) throw new Error('event not seen in time');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function connectBridge(initial: BuiltinBridgeTarget[]) {
  const fb = fakeBackend(initial);
  const bridge = new BuiltinCdpBridge(fb.backend);
  const port = await bridge.start();
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  const meta = (await res.json()) as { webSocketDebuggerUrl?: string };
  const client = await CdpClient.connect(meta.webSocketDebuggerUrl!);
  return { fb, bridge, client };
}

async function teardown(ctx: { bridge: BuiltinCdpBridge; client: CdpClient }): Promise<void> {
  await ctx.client.close().catch(() => undefined);
  await ctx.bridge.stop();
}

/**
 * 收尾顺序：**先 stop 再 close 客户端**（旧 helper 是反的）。
 * 反着来会先触发 ws close → conn.dispose 清空 pending，于是 flush 路径永远测不到
 * （bridge.stop-pending / bridge.dispose-sendable 都会假绿）。
 */
async function withBridge(
  initial: BuiltinBridgeTarget[],
  fn: (ctx: { bridge: BuiltinCdpBridge; client: CdpClient; fb: ReturnType<typeof fakeBackend> }) => Promise<void>,
): Promise<void> {
  const ctx = await connectBridge(initial);
  try {
    await fn(ctx);
  } finally {
    await ctx.bridge.stop();
    await ctx.client.close().catch(() => undefined);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BuiltinCdpBridge 协议面', () => {
  it('握手：Browser.getVersion 报内嵌 Chromium 版本；setAutoAttach 重放既有目标（targetInfo 带 browserContextId）', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      const version = (await client.send('Browser.getVersion')) as { product: string; protocolVersion: string; userAgent: string };
      expect(version.product).toMatch(/^Chrome\/\d+\./);
      expect(version.protocolVersion).toBe('1.3');
      // UA 恒等于页面实收身份（backend 注入）：桥自己拼会与页面侧漂移。
      expect(version.userAgent).toBe(fb.backend.userAgent());

      await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ev = client.events.find((e) => e.method === 'Target.attachedToTarget')!;
      const info = ev.params.targetInfo as { targetId: string; type: string; browserContextId?: string };
      expect(info.targetId).toBe(tid(42));
      expect(info.type).toBe('page');
      expect(info.browserContextId).toBeTruthy(); // playwright 有断言，缺了直接炸
      expect(typeof ev.params.sessionId).toBe('string');
    });
  });

  it('页面会话：命令转发到对应 webContents，事件按 sessionId 扇出，getTargetInfo 回读桥 targetId', async () => {
    await withBridge([target(42), target(77, 's2', 'https://b.example/')], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget' && (e.params.targetInfo as { targetId: string }).targetId === tid(77));
      const ses42 = client.events.find(
        (e) => e.method === 'Target.attachedToTarget' && (e.params.targetInfo as { targetId: string }).targetId === tid(42),
      )!.params.sessionId as string;

      // 命令转发 + id 应答
      const r = (await client.send('Runtime.evaluate', { expression: '1+1' }, ses42)) as { result: { value: string } };
      expect(r.result.value).toBe('echo:1+1');
      expect(fb.state.sent).toEqual([{ wc: 42, method: 'Runtime.evaluate', params: { expression: '1+1' } }]);

      // 事件扇出（带 sessionId）；同 tab 另一手动会话也各收一份
      fb.backend.emit(42, 'Page.lifecycleEvent', { name: 'load' });
      await client.waitEvent((e) => e.method === 'Page.lifecycleEvent' && e.sessionId === ses42);

      // 页面级 Target.getTargetInfo = BrowserService 的 Page↔tab 映射通道
      const info = (await client.send('Target.getTargetInfo', {}, ses42)) as { targetInfo: { targetId: string } };
      expect(info.targetInfo.targetId).toBe(tid(42));

      // 页面会话上的 Target.* 容错 ack（playwright 页面初始化发 setAutoAttach）
      await expect(client.send('Target.setAutoAttach', { autoAttach: true, flatten: true }, ses42)).resolves.toEqual({});
    });
  });

  it('setAutoAttach 重放过的目标不得被后续 notify 当新增重播（防 playwright Duplicate target）', async () => {
    await withBridge([target(42)], async ({ bridge, client }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');

      bridge.notifyTargetsChanged(); // 目标集没有变化，不应把重放过的既有目标再播一次（WS send 同步）
      const attached42 = client.events.filter(
        (e) => e.method === 'Target.attachedToTarget' && (e.params.targetInfo as { targetId: string }).targetId === tid(42),
      );
      expect(attached42).toHaveLength(1);
    });
  });

  it('会话级应答必须回带 sessionId：playwright 按顶层 sessionId 路由回调，漏带会断开 CDP 连接', async () => {
    await withBridge([target(42)], async ({ client }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const autoSes = client.events[0]!.params.sessionId as string;

      // auto-attach 页面会话的命令应答带该会话 id
      await client.send('Runtime.evaluate', { expression: '1' }, autoSes);
      expect(client.responses.at(-1)?.sessionId).toBe(autoSes);

      // browser 子会话上 attachToTarget 的应答带 browser 会话 id
      const { sessionId: browserSes } = (await client.send('Target.attachToBrowserTarget')) as { sessionId: string };
      expect(client.responses.at(-1)?.sessionId).toBeUndefined(); // 根会话命令无 sessionId
      const { sessionId: pageSes } = (await client.send('Target.attachToTarget', { targetId: tid(42), flatten: true }, browserSes)) as {
        sessionId: string;
      };
      expect(client.responses.at(-1)?.sessionId).toBe(browserSes);

      // 手动 page 会话的 getTargetInfo 应答带 page 会话 id
      const attachReply = (await client.send('Target.getTargetInfo', {}, pageSes)) as { targetInfo: { targetId: string } };
      expect(attachReply.targetInfo.targetId).toBe(tid(42));
      expect(client.responses.at(-1)?.sessionId).toBe(pageSes);
    });
  });

  it('手动 attach（newCDPSession 路径）：只回 sessionId 不补 attachedToTarget；detach 后转发报错', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const before = client.events.length;

      // attachToBrowserTarget → browser 子会话；再经它 attachToTarget
      const { sessionId: browserSes } = (await client.send('Target.attachToBrowserTarget')) as { sessionId: string };
      const { sessionId: pageSes } = (await client.send('Target.attachToTarget', { targetId: tid(42), flatten: true }, browserSes)) as {
        sessionId: string;
      };
      expect(pageSes).toBeTruthy();
      // 真实 Chrome 语义：手动 attach 不重发 attachedToTarget（补发会触发 playwright 重复目标断言）
      expect(client.events.slice(before).some((e) => e.method === 'Target.attachedToTarget')).toBe(false);

      // 手动会话同样转发 + 收事件
      await client.send('Runtime.evaluate', { expression: '2+2' }, pageSes);
      fb.backend.emit(42, 'Runtime.executionContextCreated', { context: { id: 1 } });
      await client.waitEvent((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === pageSes);

      await client.send('Target.detachFromTarget', { sessionId: pageSes }, browserSes);
      await expect(client.send('Runtime.evaluate', { expression: '3' }, pageSes)).rejects.toThrow(/not found/i);
    });
  });

  it('截图拦截：Page.captureScreenshot 改走目标页帧采集原语，不下发到底层 debugger', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;

      const r = (await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 50, fromSurface: true }, ses)) as { data: string };
      expect(r.data).toBe('anBlZ2J5dGVz');
      expect(fb.state.captures).toEqual([{ wc: 42, quality: { quality: 50, fromSurface: true } }]);
      expect(fb.state.sent.find((c) => c.method === 'Page.captureScreenshot')).toBeUndefined();

      await client.send('Page.captureScreenshot', { format: 'png' }, ses);
      await client.send('Page.captureScreenshot', { format: 'webp', quality: 72 }, ses);
      expect(fb.state.captures.slice(1)).toEqual([
        { wc: 42, quality: { format: 'png' } },
        { wc: 42, quality: { format: 'webp', quality: 72 } },
      ]);
    });
  });

  it('Runtime.enable 拦截：先 disable 再 enable 强制 Chromium 重报执行上下文（共享通道幂等坑）', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;

      const before = fb.state.sent.length;
      await client.send('Runtime.enable', {}, ses);
      const calls = fb.state.sent.slice(before).map((c) => c.method);
      // 必须严格成序：disable → enable（重报的 executionContextCreated 经订阅扇出，
      // 新会话才能学到既有上下文；否则 playwright 的 page.evaluate 挂起 —— p22 实测）。
      expect(calls).toEqual(['Runtime.disable', 'Runtime.enable']);
    });
  });

  it('红线：Target.closeTarget 恒拒（agent 永不关内置 tab）；createTarget 明确报错', async () => {
    await withBridge([target(42)], async ({ client }) => {
      const r = (await client.send('Target.closeTarget', { targetId: tid(42) })) as { success: boolean };
      expect(r.success).toBe(false);
      await expect(client.send('Target.createTarget', { url: 'about:blank' })).rejects.toThrow(/unsupported/i);
    });
  });

  it('目标集变化：新目标 auto-attach 广播；消失目标 detachedFromTarget（auto 与手动会话都收）', async () => {
    await withBridge([target(42)], async ({ bridge, client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const autoSes = client.events[0]!.params.sessionId as string;
      const { sessionId: manualSes } = (await client.send('Target.attachToTarget', { targetId: tid(42), flatten: true })) as {
        sessionId: string;
      };

      // 新目标出现 → attachedToTarget
      fb.state.targets.push(target(88, 's2', 'https://c.example/'));
      bridge.notifyTargetsChanged();
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget' && (e.params.targetInfo as { targetId: string }).targetId === tid(88));

      // url 变化 → targetInfoChanged
      fb.state.targets = fb.state.targets.map((t) => (t.webContentsId === 42 ? { ...t, url: 'https://a.example/new' } : t));
      bridge.notifyTargetsChanged();
      await client.waitEvent((e) => e.method === 'Target.targetInfoChanged');

      // 目标消失 → auto 会话（root）与手动会话（其父会话）都收 detachedFromTarget
      fb.state.targets = fb.state.targets.filter((t) => t.webContentsId !== 42);
      bridge.notifyTargetsChanged();
      await client.waitEvent(
        (e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === autoSes && e.sessionId === undefined,
      );
      await client.waitEvent((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === manualSes);
      // 消失后该目标命令直接报错（快速失败，不挂起）
      await expect(client.send('Runtime.evaluate', { expression: '1' }, autoSes)).rejects.toThrow();
    });
  });
});

/** 等到命令在桥侧登记（backend 收到）后再做下一步：避免竞态导致的假绿/假红。
 *  **不用 setTimeout 轮询**：假时钟用例里 setTimeout 被冻结，轮询会永远等不到。 */
async function sentTo(fb: ReturnType<typeof fakeBackend>, method: string): Promise<void> {
  if (fb.state.sent.some((s) => s.method === method)) return;
  await new Promise<void>((resolve) => {
    fb.state.onSend = (m) => {
      if (m === method) resolve();
    };
  });
}

/** 让出事件循环（不依赖 setTimeout：假时钟用例里照样能用）。 */
function yieldIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 轮询等待某个条件成立（1s 封顶）：真实 WS/socket 事件是异步的，不能靠「立刻读」。 */
async function waitFor(pred: () => boolean, ms = 1_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * 裸 TCP 客户端 + 手工 WS 升级请求（只用 HTTP 101 判「被接纳」，不进 ws 帧层）。
 *
 * 用途有二：
 *  1) 造「已纳管但**不回 close 帧**」的连接 —— 服务端 stop 的 close 握手因此落到
 *     250ms terminate 兜底，这段窗口里真实 HTTP server 仍在监听，正是要考的关停窗口；
 *  2) 造「关停窗口内新来的升级请求」—— 断言它永远看不到 101，且 stop 返回时已关闭。
 * `state` 是可变快照（事件异步到达），断言前用 waitFor 收敛。
 */
function rawConnect(port: number): {
  socket: Socket;
  state: { connected: boolean; saw101: boolean; closed: boolean };
  connectedP: Promise<void>;
} {
  const socket = net.connect(port, '127.0.0.1');
  const state = { connected: false, saw101: false, closed: false };
  const connectedP = new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      state.connected = true;
      resolve();
    });
    socket.once('error', reject);
  });
  // 连上即发升级请求（服务端接受 → 101；关停窗口内 → 直接被 destroy）。
  void connectedP
    .then(() => {
      socket.write(
        'GET /cdp HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    })
    .catch(() => undefined);
  socket.on('data', (d: Buffer) => {
    if (d.toString('utf8').includes('101 Switching Protocols')) state.saw101 = true;
  });
  socket.on('close', () => {
    state.closed = true;
  });
  // 关停窗口内被拒 = ECONNRESET / socket hang up，属预期：必须有人消费，否则 unhandled。
  socket.on('error', () => undefined);
  return { socket, state, connectedP };
}

/** 给「应立刻结算」的断言加上限：实现漏结算时 1s 内红，而不是挂到 60s 测试超时。 */
function bounded<T>(promise: Promise<T>, fallback: string, ms = 1_000): Promise<T | string> {
  return Promise.race([promise, new Promise<string>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

describe('BuiltinCdpBridge · RPC 结算与关停（S3-WC）', () => {
  it('单命令超时表：Runtime.* 125s / 截图 20s / 导航与大页 15s / 其余 10s', () => {
    expect(rpcTimeoutMs('Runtime.callFunctionOn')).toBe(125_000);
    expect(rpcTimeoutMs('Runtime.evaluate')).toBe(125_000);
    expect(rpcTimeoutMs('Page.captureScreenshot')).toBe(20_000);
    expect(rpcTimeoutMs('Page.navigate')).toBe(15_000);
    expect(rpcTimeoutMs('Page.reload')).toBe(15_000);
    expect(rpcTimeoutMs('DOM.getDocument')).toBe(15_000);
    expect(rpcTimeoutMs('Accessibility.getFullAXTree')).toBe(15_000);
    expect(rpcTimeoutMs('Network.enable')).toBe(10_000);
  });

  it('后端永不 resolve：假时钟到档位上限即回 -32000「timed out after Nms」，迟到应答不再发第二帧', async () => {
    const ctx = await connectBridge([target(42)]);
    try {
      await ctx.client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await ctx.client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = ctx.client.events[0]!.params.sessionId as string;
      // 用默认档（10s）的方法：同时证明「其余方法走默认上限」而不是某条特例档。
      ctx.fb.state.hang.add('Network.enable');

      // 切换到假时钟只覆盖 bridge 的 pending timer（ws 已建连，握手不受影响）。
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const id = ctx.client.sent.length + 1;
      const outcome = ctx.client
        .send('Network.enable', {}, ses)
        .then(() => 'resolved', (e: Error) => e.message);
      await sentTo(ctx.fb, 'Network.enable');

      // 未到档位：不得提前回包（否则用例会看到 pending → 说明「没有 timer」）。
      await vi.advanceTimersByTimeAsync(9_999);
      expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBe('Network.enable timed out after 10000ms');
      expect(vi.getTimerCount()).toBe(0);

      // 迟到应答（超时后才 resolve）不得再发终态帧：同 id 恰好一帧。
      ctx.fb.backend.release('Network.enable', {});
      await yieldIo();
      await yieldIo();
      expect(ctx.client.responses.filter((r) => r.id === id)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await teardown(ctx);
    }
  });

  it('Runtime.evaluate 超越旧 35s 窗口继续挂起直至 125s 才超时，120s 级执行可正常回包', async () => {
    const ctx = await connectBridge([target(42)]);
    try {
      await ctx.client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await ctx.client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = ctx.client.events[0]!.params.sessionId as string;
      ctx.fb.state.hang.add('Runtime.evaluate');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const evalOk = ctx.client.send('Runtime.evaluate', { expression: '1+1' }, ses);
      await sentTo(ctx.fb, 'Runtime.evaluate');

      // 推进超过旧 35s 且达 120s 时仍未超时，放行后应正常返回
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await Promise.race([evalOk, Promise.resolve('pending')])).toBe('pending');
      ctx.fb.backend.release('Runtime.evaluate', { result: { value: 2 } });
      await expect(evalOk).resolves.toEqual({ result: { value: 2 } });

      // 再发一条一直不释放：必须等到 125_000ms 才触发超时
      const targetCount = ctx.fb.state.sent.filter((s) => s.method === 'Runtime.evaluate').length + 1;
      const reachedSecond = new Promise<void>((resolve) => {
        ctx.fb.state.onSend = (m) => {
          if (m === 'Runtime.evaluate' && ctx.fb.state.sent.filter((s) => s.method === 'Runtime.evaluate').length >= targetCount) {
            resolve();
          }
        };
      });
      const evalTimeout = ctx.client
        .send('Runtime.evaluate', { expression: '1+1' }, ses)
        .then(() => 'resolved', (e: Error) => e.message);
      await reachedSecond;
      await vi.advanceTimersByTimeAsync(124_999);
      expect(await Promise.race([evalTimeout, Promise.resolve('pending')])).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(await evalTimeout).toBe('Runtime.evaluate timed out after 125000ms');
    } finally {
      vi.useRealTimers();
      await teardown(ctx);
    }
  });

  it('状态类命令超时：除超时错误外额外 detach 会话（半初始化会话不得继续接命令）', async () => {
    const ctx = await connectBridge([target(42)]);
    try {
      await ctx.client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await ctx.client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = ctx.client.events[0]!.params.sessionId as string;
      // Runtime.enable 是桥层拦截命令（先 disable 再 enable）：第二条 forward 挂住。
      ctx.fb.state.hang.add('Runtime.enable');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const outcome = ctx.client
        .send('Runtime.enable', {}, ses)
        .then(() => 'resolved', (e: Error) => e.message);
      await sentTo(ctx.fb, 'Runtime.enable');
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await outcome).toBe('Runtime.enable timed out after 10000ms');
      // 会话被摘：父会话（root）收到 detachedFromTarget；再用该 session 发命令 → not found。
      await yieldIo();
      expect(ctx.client.events.some((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === ses)).toBe(true);
      await expect(ctx.client.send('Runtime.evaluate', { expression: '1' }, ses)).rejects.toThrow(/not found/i);
    } finally {
      vi.useRealTimers();
      await teardown(ctx);
    }
  });

  it('stop 有在途命令：先收到该 id 的「Bridge disposed」终态帧，再收 close(1001)，1s 内完成', async () => {
    const ctx = await connectBridge([target(42)]);
    await ctx.client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
    await ctx.client.waitEvent((e) => e.method === 'Target.attachedToTarget');
    const ses = ctx.client.events[0]!.params.sessionId as string;
    ctx.fb.state.hang.add('Runtime.evaluate');

    const outcome = ctx.client
      .send('Runtime.evaluate', { expression: '1' }, ses)
      .then(() => 'resolved', (e: Error) => e.message);
    await sentTo(ctx.fb, 'Runtime.evaluate');

    const t0 = Date.now();
    await ctx.bridge.stop();
    const elapsed = Date.now() - t0;
    expect(await bounded(outcome, 'no-terminal-frame')).toBe('Bridge disposed');
    expect(elapsed).toBeLessThan(1_000);
    // flush 的帧必须早于 close 送达（先 alive=false 再 flush 会丢帧）。
    await expect(ctx.client.closeCode).resolves.toBe(1001);
    expect(ctx.bridge.listeningPort).toBe(0);
  });

  it('目标消失：该会话在途命令回「Target closed」，并补发 detachedFromTarget', async () => {
    await withBridge([target(42)], async ({ bridge, client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;
      fb.state.hang.add('Runtime.evaluate');

      const outcome = client.send('Runtime.evaluate', { expression: '1' }, ses).then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      await sentTo(fb, 'Runtime.evaluate');

      fb.state.targets = fb.state.targets.filter((t) => t.webContentsId !== 42);
      bridge.notifyTargetsChanged();

      expect(await bounded(outcome, 'no-terminal-frame')).toBe('Target closed');
      await client.waitEvent((e) => e.method === 'Target.detachedFromTarget' && e.params.sessionId === ses);
    });
  });

  it('会话 detach：该会话在途命令回「Session detached」（不是 Target closed）', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      const { sessionId: manualSes } = (await client.send('Target.attachToTarget', { targetId: tid(42), flatten: true })) as {
        sessionId: string;
      };
      fb.state.hang.add('Runtime.evaluate');

      const outcome = client.send('Runtime.evaluate', { expression: '1' }, manualSes).then(
        () => 'resolved',
        (e: Error) => e.message,
      );
      await sentTo(fb, 'Runtime.evaluate');

      await client.send('Target.detachFromTarget', { sessionId: manualSes });
      expect(await bounded(outcome, 'no-terminal-frame')).toBe('Session detached');
    });
  });

  it('错误文案白名单：后端 err.message 带路径/query 时回包只给「Command failed」', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;
      fb.state.fail.set(
        'Runtime.evaluate',
        new Error("ENOENT: no such file or directory, stat '/home/u/secret/project/.env?token=abc'"),
      );

      const message = await client
        .send('Runtime.evaluate', { expression: '1' }, ses)
        .then(() => '', (e: Error) => e.message);
      expect(message).toBe('Command failed');
      expect(message).not.toContain('secret');
      expect(message).not.toContain('token');
    });
  });

  it('导航上下文销毁分级：Cannot find context / Execution context destroyed 回固定协议文案且只记 debug 不记 warn', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const debugSpy = vi.spyOn(log, 'debug');
    warnSpy.mockClear();
    debugSpy.mockClear();
    try {
      await withBridge([target(42)], async ({ client, fb }) => {
        await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
        await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
        const ses = client.events[0]!.params.sessionId as string;

        fb.state.fail.set(
          'Runtime.callFunctionOn',
          new Error('Cannot find context with specified id (https://x.test/?token=secret)'),
        );
        const msg1 = await client
          .send('Runtime.callFunctionOn', { functionDeclaration: '() => 1' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(msg1).toBe('Cannot find context with specified id');
        expect(msg1).not.toContain('x.test');
        expect(msg1).not.toContain('secret');
        expect(msg1).not.toContain('token');
        expect(debugSpy).toHaveBeenCalledWith('browser.host', 'cdp context gone during navigation', {
          method: 'Runtime.callFunctionOn',
        });
        expect(warnSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set('Runtime.callFunctionOn', new Error('Execution context was destroyed.'));
        const msg2 = await client
          .send('Runtime.callFunctionOn', { functionDeclaration: '() => 2' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(msg2).toBe('Execution context was destroyed.');
        expect(debugSpy).toHaveBeenCalledWith('browser.host', 'cdp context gone during navigation', {
          method: 'Runtime.callFunctionOn',
        });
        expect(warnSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set(
          'Runtime.callFunctionOn',
          'Cannot find default execution context (https://y.test/?token=secret)',
        );
        const msg3 = await client
          .send('Runtime.callFunctionOn', { functionDeclaration: '() => 3' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(msg3).toBe('Cannot find context with specified id');
        expect(msg3).not.toContain('y.test');
        expect(msg3).not.toContain('secret');
        expect(debugSpy).toHaveBeenCalledWith('browser.host', 'cdp context gone during navigation', {
          method: 'Runtime.callFunctionOn',
        });
        expect(warnSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set(
          'Runtime.evaluate',
          new Error('Inspected target navigated or closed (https://z.test/?secret=1)'),
        );
        const msg4 = await client
          .send('Runtime.evaluate', { expression: '1' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(msg4).toBe('Execution context was destroyed.');
        expect(msg4).not.toContain('z.test');
        expect(msg4).not.toContain('secret');
        expect(debugSpy).toHaveBeenCalledWith('browser.host', 'cdp context gone during navigation', {
          method: 'Runtime.evaluate',
        });
        expect(warnSpy).not.toHaveBeenCalled();
      });
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });

  it('Runtime.enable 与通用转发错误分级：导航上下文销毁走 debug，非导航错误仍记 warn 并回 Command failed', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const debugSpy = vi.spyOn(log, 'debug');
    warnSpy.mockClear();
    debugSpy.mockClear();
    try {
      await withBridge([target(42)], async ({ client, fb }) => {
        await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
        await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
        const ses = client.events[0]!.params.sessionId as string;

        fb.state.fail.set('Runtime.enable', new Error('Execution context was destroyed.'));
        const enableBenign = await client
          .send('Runtime.enable', {}, ses)
          .then(() => '', (e: Error) => e.message);
        expect(enableBenign).toBe('Execution context was destroyed.');
        expect(debugSpy).toHaveBeenCalledWith('browser.host', 'cdp context gone during navigation', {
          method: 'Runtime.enable',
        });
        expect(warnSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set('Runtime.enable', new Error('shared channel dead /home/u/.env'));
        const enableFail = await client
          .send('Runtime.enable', {}, ses)
          .then(() => '', (e: Error) => e.message);
        expect(enableFail).toBe('Command failed');
        expect(warnSpy).toHaveBeenCalledWith('browser.host', 'cdp command failed', { method: 'Runtime.enable' });
        expect(debugSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set('Runtime.evaluate', new Error('unexpected protocol failure /secret/path'));
        const evalFail = await client
          .send('Runtime.evaluate', { expression: '1' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(evalFail).toBe('Command failed');
        expect(warnSpy).toHaveBeenCalledWith('browser.host', 'cdp command failed', { method: 'Runtime.evaluate' });
        expect(debugSpy).not.toHaveBeenCalled();

        warnSpy.mockClear();
        debugSpy.mockClear();
        fb.state.fail.set('Runtime.evaluate', null);
        const nullFail = await client
          .send('Runtime.evaluate', { expression: '2' }, ses)
          .then(() => '', (e: Error) => e.message);
        expect(nullFail).toBe('Command failed');
        expect(warnSpy).toHaveBeenCalledWith('browser.host', 'cdp command failed', { method: 'Runtime.evaluate' });
        expect(debugSpy).not.toHaveBeenCalled();
      });
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });

  it('stop 期间在途 start：start 拒绝、listeningPort 归 0（桥不复活）', async () => {
    const fb = fakeBackend([target(42)]);
    const bridge = new BuiltinCdpBridge(fb.backend);

    const started = bridge.start();
    const stopped = bridge.stop();

    await expect(started).rejects.toThrow(/aborted/i);
    await stopped;
    expect(bridge.listeningPort).toBe(0);
  });

  it('重复 stop 幂等：无连接时立即返回，不抛错', async () => {
    const fb = fakeBackend();
    const bridge = new BuiltinCdpBridge(fb.backend);
    await bridge.start();
    await bridge.stop();
    await expect(bridge.stop()).resolves.toBeUndefined();
    expect(bridge.listeningPort).toBe(0);
  });
});

describe('BuiltinCdpBridge · 关停窗口与重启（lifecycle 负例）', () => {
  it('stop 窗口内的新 WS 不得被接纳：入口同步关闸，stop 返回时无未纳管活动连接', async () => {
    const fb = fakeBackend([target(42)]);
    const bridge = new BuiltinCdpBridge(fb.backend);
    const port = await bridge.start();

    // 已纳管连接：裸客户端完成升级后**不回 close 帧** → stop 的 close 握手落到 250ms
    // terminate 兜底。这段窗口里 http 仍在监听，下面的「新 WS」才真的落在 stop 窗口内
    // （否则测到的只是「端口已关」，对未纳管残留毫无判别力）。
    const managed = rawConnect(port);
    await managed.connectedP;
    await waitFor(() => managed.state.saw101);
    expect(managed.state.saw101).toBe(true);

    const stopping = bridge.stop();
    // stop 入口已同步进入 stopping：此刻发起的升级请求必须被拒。
    const late = rawConnect(port);
    await late.connectedP;
    expect(late.state.connected).toBe(true); // TCP 确实连到了仍在监听的 server

    await stopping;

    // 关键断言一（与事件到达时序无关）：晚到的升级从未被接纳 —— 没有 101。
    expect(late.state.saw101).toBe(false);
    // 关键断言二：stop 返回这一刻它已是关闭态（无未纳管活动连接）。
    expect(late.state.closed).toBe(true);
    expect(bridge.listeningPort).toBe(0);
    // 已纳管的旧连接同样被收尾（flush → close → terminate 兜底）。
    await waitFor(() => managed.state.closed);
    managed.socket.destroy();

    // stop 之后：旧端口不再接纳任何新连接（连接直接被拒，绝无 101）。
    const after = rawConnect(port);
    const outcome = await after.connectedP.then(
      () => 'connected' as const,
      () => 'refused' as const,
    );
    expect(outcome).toBe('refused');
    expect(after.state.saw101).toBe(false);
    after.socket.destroy();
  });

  it('stop 进行中调用 start：等 stopping 落定后才起新端点，不返回将死旧端口', async () => {
    const fb = fakeBackend([target(42)]);
    const bridge = new BuiltinCdpBridge(fb.backend);
    const oldPort = await bridge.start();
    // 撑开关停窗口（同上：不回 close 帧 → 250ms 兜底）。
    const managed = rawConnect(oldPort);
    await managed.connectedP;
    await waitFor(() => managed.state.saw101);

    const stopping = bridge.stop();
    let stopDone = false;
    void stopping.then(() => {
      stopDone = true;
    });
    const starting = bridge.start();
    const newPort = await starting;

    // 顺序证据：start 必须等 stop 收尾之后才落定（旧实现会立刻返回旧端口 = 将死端口）。
    expect(stopDone).toBe(true);
    expect(newPort).toBeGreaterThan(0);
    expect(bridge.listeningPort).toBe(newPort);

    // 新端点真的可用：握手 + 命令往返都通（拿将死端口的话这里必然连不上）。
    const client = await CdpClient.connect(`ws://127.0.0.1:${newPort}/cdp`);
    const version = (await client.send('Browser.getVersion')) as { protocolVersion: string };
    expect(version.protocolVersion).toBe('1.3');

    await client.close();
    await bridge.stop();
    expect(bridge.listeningPort).toBe(0);
    managed.socket.destroy();
  });

  it('stop 后 restart 再连接：新连接可用，旧连接不复活', async () => {
    const fb = fakeBackend([target(42)]);
    const bridge = new BuiltinCdpBridge(fb.backend);
    const p1 = await bridge.start();
    const c1 = await CdpClient.connect(`ws://127.0.0.1:${p1}/cdp`);

    await bridge.stop();
    await expect(c1.closeCode).resolves.toBe(1001);
    expect(bridge.listeningPort).toBe(0);

    const p2 = await bridge.start();
    expect(p2).toBeGreaterThan(0);
    expect(bridge.listeningPort).toBe(p2);
    const c2 = await CdpClient.connect(`ws://127.0.0.1:${p2}/cdp`);
    const version = (await c2.send('Browser.getVersion')) as { protocolVersion: string };
    expect(version.protocolVersion).toBe('1.3');
    // 新连接按新代走完整握手面（目标重放），桥状态没有跨代残留。
    await c2.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
    await c2.waitEvent((e) => e.method === 'Target.attachedToTarget');

    await bridge.stop();
    await c2.close().catch(() => undefined);
    expect(bridge.listeningPort).toBe(0);
  });
});

describe('BuiltinBrowserHost · stop 期间在途 ensure 不复活桥（host.builtin-stop-resurrect）', () => {
  it('stop 后迟到的 ensure 必须拒绝：桥不挂回宿主、目标监听不注册', async () => {
    const listeners: Array<(() => void) | null> = [];
    const webBrowser = {
      setAgentTargetsListener: vi.fn((fn: (() => void) | null) => listeners.push(fn)),
      agentListTargets: () => [],
      agentCdpSend: async () => ({}),
      agentCdpOn: () => () => undefined,
      agentCaptureJpeg: async () => '',
      browserUserAgent: () => 'UA',
    };
    const host = new BuiltinBrowserHost(webBrowser as never);

    const ensuring = host.ensure();
    host.stop(); // 在 ensure 的 bridge.start() await 期间叫停

    await expect(ensuring).rejects.toThrow(/已停止/);
    expect(host.running).toBe(false);
    // 宿主从未采纳桥：没有注册过任何目标监听（注册了就等于桥复活、agent 侧仍有 running）。
    // stop() 自己会以 null 摘监听，故这里只看「非空监听」。
    expect(listeners.filter((fn) => fn !== null)).toEqual([]);
  });
});

describe('BuiltinCdpBridge Phase 1 — 状态回滚 / ExecutionContext 缓存 / 慢 RPC / OOPIF iframe', () => {
  it('slow RPC 超时档位覆盖 HeapProfiler / Profiler / CSS / Audits', () => {
    expect(rpcTimeoutMs('HeapProfiler.takeHeapSnapshot')).toBe(60_000);
    expect(rpcTimeoutMs('HeapProfiler.collectGarbage')).toBe(30_000);
    expect(rpcTimeoutMs('Profiler.takePreciseCoverage')).toBe(30_000);
    expect(rpcTimeoutMs('CSS.stopRuleUsageTracking')).toBe(20_000);
    expect(rpcTimeoutMs('Audits.enable')).toBe(15_000);
  });

  it('ExecutionContext 缓存命中时跳过破坏性 Runtime.disable 并合成重放 executionContextCreated', async () => {
    const sent: Array<{ method: string }> = [];
    const bridge = new BuiltinCdpBridge({
      listTargets: () => [target(42)],
      sendCdp: vi.fn(async (_wc, method) => {
        sent.push({ method });
        return {};
      }),
      onCdpEvent: () => () => undefined,
      getExecutionContexts: () => [
        { id: 9, origin: 'https://a.example', name: '', uniqueId: 'u-9', auxData: { isDefault: true } },
      ],
      captureJpeg: async () => '',
      userAgent: () => 'UA',
    });
    const port = await bridge.start();
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}/cdp`);
    try {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;

      await client.send('Runtime.enable', {}, ses);
      expect(sent.some((m) => m.method === 'Runtime.disable')).toBe(false);
      expect(sent.some((m) => m.method === 'Runtime.enable')).toBe(true);
      await client.waitEvent((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === ses);
    } finally {
      await client.close().catch(() => undefined);
      await bridge.stop();
    }
  });

  it('WS 断连后自动对存活目标回滚 Fetch.enable 等有状态域并路由 OOPIF iframe（严禁泄漏 worker）', async () => {
    const sent: Array<{ wc: number; method: string; targetSessionId?: string }> = [];
    let oopifCb: ((ev: BuiltinOopifBridgeEvent) => void) | undefined;
    const bridge = new BuiltinCdpBridge({
      listTargets: () => [target(42)],
      sendCdp: vi.fn(async (wc, method, _params, targetSessionId) => {
        sent.push({ wc, method, targetSessionId });
        return { ok: true };
      }),
      onCdpEvent: () => () => undefined,
      listOopifTargets: () => [
        { sessionId: 'el-sub-1', targetId: 'iframe-1', type: 'iframe', url: 'https://sub.example/', title: 'Sub' },
      ],
      onOopifEvent: (_wc, cb) => {
        oopifCb = cb;
        return () => {
          oopifCb = undefined;
        };
      },
      captureJpeg: async () => '',
      userAgent: () => 'UA',
    });
    const port = await bridge.start();
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}/cdp`);
    try {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const pageSes = client.events[0]!.params.sessionId as string;

      await client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, pageSes);
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true }, pageSes);
      await client.waitEvent(
        (e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes,
      );
      const oopifEv = client.events.find(
        (e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes,
      )!;
      const oopifSes = oopifEv.params.sessionId as string;
      expect((oopifEv.params.targetInfo as { type: string }).type).toBe('iframe');

      await client.send('Runtime.evaluate', { expression: '1+1' }, oopifSes);
      expect(sent).toContainEqual({
        wc: 42,
        method: 'Runtime.evaluate',
        targetSessionId: 'el-sub-1',
      });

      oopifCb?.({ kind: 'event', targetSessionId: 'el-sub-1', method: 'Runtime.consoleAPICalled', params: { type: 'log' } });
      await client.waitEvent((e) => e.method === 'Runtime.consoleAPICalled' && e.sessionId === oopifSes);

      // 断连前关 WS 触发 dispose 回滚 Fetch.disable
      await client.close();
      await new Promise((r) => setTimeout(r, 30));
      expect(sent.some((s) => s.method === 'Fetch.disable' && s.wc === 42)).toBe(true);
    } finally {
      await bridge.stop();
    }
  });

  it('重复调用 setAutoAttach / notifyTargetsChanged 时对已挂接 targetId 绝不重复广播 Target.attachedToTarget', async () => {
    const { backend } = fakeBackend([target(77)]);
    const bridge = new BuiltinCdpBridge(backend);
    const port = await bridge.start();
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}/cdp`);
    try {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      bridge.notifyTargetsChanged();
      bridge.notifyTargetsChanged();
      await new Promise((r) => setTimeout(r, 30));
      const attached = client.events.filter(
        (e) =>
          e.method === 'Target.attachedToTarget' &&
          (e.params.targetInfo as { targetId?: string } | undefined)?.targetId === tid(77),
      );
      expect(attached).toHaveLength(1);
    } finally {
      await client.close().catch(() => undefined);
      await bridge.stop();
    }
  });

  it('HOST_LOCKED 透传 CDP 错误码且 OOPIF Runtime.enable 命中缓存时不发 Runtime.disable', async () => {
    const sent: Array<{ method: string; targetSessionId?: string }> = [];
    let oopifCb: ((ev: BuiltinOopifBridgeEvent) => void) | undefined;
    const bridge = new BuiltinCdpBridge({
      listTargets: () => [target(42)],
      sendCdp: vi.fn(async (_wc, method, _params, targetSessionId) => {
        sent.push({ method, ...(targetSessionId ? { targetSessionId } : {}) });
        return {};
      }),
      onCdpEvent: () => () => undefined,
      getExecutionContexts: (_wc, targetSessionId) =>
        targetSessionId === 'el-sub-2'
          ? [{ id: 19, origin: 'https://iframe.example', name: '', uniqueId: 'sub-u1', auxData: { isDefault: true } }]
          : [],
      listOopifTargets: () => [
        { sessionId: 'el-sub-2', targetId: 'oopif-t2', type: 'iframe', url: 'https://iframe.example/', title: '' },
      ],
      onOopifEvent: (_wc, cb) => {
        oopifCb = cb;
        return () => {
          oopifCb = undefined;
        };
      },
      captureJpeg: vi.fn(async () => {
        throw new Error('HOST_LOCKED: host OS screen locked');
      }),
      userAgent: () => 'UA',
    });
    const port = await bridge.start();
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}/cdp`);
    try {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const pageSes = client.events.find((e) => e.method === 'Target.attachedToTarget')!.params.sessionId as string;

      await expect(client.send('Page.captureScreenshot', {}, pageSes)).rejects.toMatchObject({
        message: 'HOST_LOCKED',
      });

      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true }, pageSes);
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes);
      const oopifSes = client.events.find(
        (e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes,
      )!.params.sessionId as string;

      await client.send('Runtime.enable', {}, oopifSes);
      expect(sent.some((m) => m.method === 'Runtime.disable' && m.targetSessionId === 'el-sub-2')).toBe(false);
      expect(sent.some((m) => m.method === 'Runtime.enable' && m.targetSessionId === 'el-sub-2')).toBe(true);
      await client.waitEvent(
        (e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === oopifSes,
      );
      expect(oopifCb).toBeDefined();
    } finally {
      await client.close().catch(() => undefined);
      await bridge.stop();
    }
  });

  it('Page.bringToFront 在页面会话与 OOPIF 子会话均直接 ack 不转发宿主，而其他 Page.* 命令仍正常转发（契约 203）', async () => {
    const sent: Array<{ method: string; targetSessionId?: string }> = [];
    const bridge = new BuiltinCdpBridge({
      listTargets: () => [target(42)],
      sendCdp: vi.fn(async (_wc, method, _params, targetSessionId) => {
        sent.push({ method, ...(targetSessionId ? { targetSessionId } : {}) });
        return {};
      }),
      onCdpEvent: () => () => undefined,
      getExecutionContexts: () => [
        { id: 19, origin: 'https://iframe.example', name: '', uniqueId: 'sub-u1', auxData: { isDefault: true } },
      ],
      listOopifTargets: () => [
        { sessionId: 'el-sub-2', targetId: 'oopif-t2', type: 'iframe', url: 'https://iframe.example/', title: '' },
      ],
      onOopifEvent: () => () => undefined,
      captureJpeg: vi.fn(async () => 'fake-b64'),
      userAgent: () => 'UA',
    });
    const port = await bridge.start();
    const client = await CdpClient.connect(`ws://127.0.0.1:${port}/cdp`);
    try {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const pageSes = client.events.find((e) => e.method === 'Target.attachedToTarget')!.params.sessionId as string;

      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true }, pageSes);
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes);
      const oopifSes = client.events.find(
        (e) => e.method === 'Target.attachedToTarget' && e.sessionId === pageSes,
      )!.params.sessionId as string;

      sent.length = 0;
      await expect(client.send('Page.bringToFront', {}, pageSes)).resolves.toEqual({});
      await expect(client.send('Page.bringToFront', {}, oopifSes)).resolves.toEqual({});
      expect(sent.some((m) => m.method === 'Page.bringToFront')).toBe(false);

      // 反向对照组：只拦 Page.bringToFront，同域其他命令如 Page.reload 必须继续透传给宿主
      await client.send('Page.reload', {}, pageSes);
      expect(sent.some((m) => m.method === 'Page.reload' && !m.targetSessionId)).toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await bridge.stop();
    }
  });
});
