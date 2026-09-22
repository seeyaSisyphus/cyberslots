/**
 * BuiltinCdpBridge 协议单测：不碰 electron/playwright，用真实 ws 客户端 +
 * node fetch 对桥发 CDP 帧，backend 用 fake。覆盖 playwright connectOverCDP
 * 依赖的握手面（Browser.getVersion / setAutoAttach 重放 / attachedToTarget /
 * getTargetInfo 回读 targetId）、页面会话命令转发与事件扇出、两个桥层拦截
 * （captureScreenshot → capturePage 原语；closeTarget 恒拒）、目标消失事件。
 */

import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { BuiltinCdpBridge, type BuiltinBridgeTarget } from './builtinCdpBridge';

/** 测试用 targetId（真实环境 = tab 主 frame 的 CDP frame id；桥对 id 不透明，任意串即可）。 */
const tid = (wc: number) => `frame-${wc}`;

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** fake backend：目标集可变，命令回显，事件手动注入。 */
function fakeBackend(initial: BuiltinBridgeTarget[] = []) {
  const state = {
    targets: [...initial],
    sent: [] as Array<{ wc: number; method: string; params: Record<string, unknown> }>,
    eventSubs: new Map<number, Set<(m: string, p: unknown) => void>>(),
    captures: [] as Array<{ wc: number; quality: number }>,
  };
  const backend = {
    listTargets: () => state.targets,
    sendCdp: vi.fn(async (wc: number, method: string, params: Record<string, unknown>) => {
      state.sent.push({ wc, method, params });
      if (method === 'Runtime.evaluate') return { result: { value: `echo:${String(params.expression)}` } };
      return {};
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
  readonly responses: Array<{ id: number; sessionId?: string }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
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
        this.responses.push({ id: msg.id, sessionId: msg.sessionId });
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
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

async function withBridge(
  initial: BuiltinBridgeTarget[],
  fn: (ctx: { bridge: BuiltinCdpBridge; client: CdpClient; fb: ReturnType<typeof fakeBackend> }) => Promise<void>,
): Promise<void> {
  const fb = fakeBackend(initial);
  const bridge = new BuiltinCdpBridge(fb.backend);
  const port = await bridge.start();
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  const meta = (await res.json()) as { webSocketDebuggerUrl?: string };
  const client = await CdpClient.connect(meta.webSocketDebuggerUrl!);
  try {
    await fn({ bridge, client, fb });
  } finally {
    await client.close().catch(() => undefined);
    await bridge.stop();
  }
}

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

  it('截图拦截：Page.captureScreenshot 改走 capturePage 原语，不下发到底层 debugger', async () => {
    await withBridge([target(42)], async ({ client, fb }) => {
      await client.send('Target.setAutoAttach', { autoAttach: true, flatten: true });
      await client.waitEvent((e) => e.method === 'Target.attachedToTarget');
      const ses = client.events[0]!.params.sessionId as string;

      const r = (await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 50, fromSurface: true }, ses)) as { data: string };
      expect(r.data).toBe('anBlZ2J5dGVz');
      expect(fb.state.captures).toEqual([{ wc: 42, quality: 50 }]);
      expect(fb.state.sent.find((c) => c.method === 'Page.captureScreenshot')).toBeUndefined();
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
