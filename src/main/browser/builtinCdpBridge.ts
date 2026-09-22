/**
 * 内置浏览器 CDP 桥（V2「agent 操作内置浏览器」首选方案 —— ElectronHost CDP 平移的支点）。
 *
 * 把 WebBrowserService 各会话「活动 tab」的 webContents.debugger 桥成一个本地
 * CDP over WebSocket 端点（HTTP /json/version 发现 + ws 会话多路复用），让
 * playwright-core 的 chromium.connectOverCDP 无差别接入 —— BrowserService 的
 * 工具执行层（snapshot/uid 回指/click/fill/截图/policy 三档闸口）整层复用，
 * 桥以下零改动。
 *
 * 协议面（对照 playwright 1.62 connectOverCDP 实测源码 + 探针 probes/p12.cjs 实测）：
 * - HTTP：GET /json/version（webSocketDebuggerUrl 发现；playwright 只依赖这一条）。
 * - 浏览器级会话（root 及 Target.attachToBrowserTarget 子会话）：Browser.* /
 *   Target.* 由桥本地实现 —— Electron debugger 没有 Target/Browser 域；
 *   Target.setAutoAttach 应答后按当前目标集重放 Target.attachedToTarget
 *   （flatten 会话模型；targetInfo 必带 browserContextId —— playwright 有断言）。
 * - 页面级会话：除下方拦截项外全部转发 WebBrowserService 的共享 debugger 通道
 *   （tab.dbg 单连接多路复用：批注/调试捕获与 agent 会话共存，事件按会话扇出）。
 * - 三个桥层拦截（都是实测驱动的兼容处置，见各分支注释）：
 *   1) Runtime.enable → 先 disable 再 enable（共享通道上 Runtime 已被批注层
 *      enable 过，Chromium 对重复 enable 不重报 executionContextCreated，新会话
 *      的 page.evaluate 会挂起 —— p22 实测；弹跳强制全量重报上下文）；
 *   2) Page.captureScreenshot → 改走 webContents.capturePage（P12 实测：CDP
 *      captureScreenshot 在 WCV 上挂起不回包；capturePage 是批注层已验证链路）；
 *   3) Target.closeTarget → 恒 {success:false}（红线：agent 永不关闭内置 tab，
 *      tab 是用户资产，生命周期归 WebBrowserService/用户）。
 *
 * 安全红线（prompt-injection 威胁评估落点之一）：桥只转发协议帧，不读页面内容；
 * 工具返回值的脱敏纪律在 BrowserService/snapshot.ts（password value 剥离、属性
 * 白名单、预算截断）。本文件任何代码路径都不得把 cookie/localStorage/密码字段
 * 放进返回值 —— 桥也没有这样的 CDP 面（Storage/Cookie 域根本不存在于此桥）。
 *
 * 本文件不 import electron（backend 接口注入），vitest 可直接起真实 ws 对测。
 */

import { createServer, type Server } from 'node:http';

import { WebSocketServer, type WebSocket } from 'ws';

/** 桥暴露的单个 CDP 目标 = 某会话内置浏览器的活动 tab（targetId 稳定绑定当前主 frame）。 */
export interface BuiltinBridgeTarget {
  /** 桥 targetId = 该 tab 当前主 frame 的真实 CDP frame id（playwright 侧经
   *  Target.getTargetInfo 回读比对）。必须用真实 frame id 而非合成 id——
   *  playwright 要求「页面 target 的 targetId == Page.getFrameTree 主 frame id」，
   *  合成 id 会让 CRPage 初始化抛 "Frame has been detached."（页面带 dummy frame
   *  出现但 evaluate 永不回包，p21 探针实测）。跨进程导航换 renderer 时 id 变化
   *  经 notifyTargetsChanged 以「旧 target detached + 新 target attached」广播，
   *  等价真实 Chrome 的跨进程 target swap。 */
  targetId: string;
  /** 归属的聊天会话（审计/映射用；不进入 CDP 协议面）。 */
  sessionId: string;
  /** Electron webContents.id（backend 路由键）。 */
  webContentsId: number;
  url: string;
  title: string;
  /** builtin 多页签元数据：tabId/owner/active 不进入 CDP 协议面，仅供 BrowserService 映射。 */
  tabId: string;
  owner: 'user' | 'agent';
  active: boolean;
}

/** 桥的后端能力（生产实现 = WebBrowserService 的 agent* 方法组；测试 = fake）。 */
export interface BuiltinBridgeBackend {
  /** 当前应暴露的全部目标（每会话活动 tab 各一）。 */
  listTargets(): BuiltinBridgeTarget[];
  /** 向目标 tab 的共享 debugger 通道转发一条 CDP 命令；目标不存在/已切换时抛错。 */
  sendCdp(webContentsId: number, method: string, params: Record<string, unknown>): Promise<unknown>;
  /** 订阅目标 tab 的 CDP 事件流；返回摘订阅函数。 */
  onCdpEvent(webContentsId: number, cb: (method: string, params: unknown) => void): () => void;
  /** 整视口 JPEG 截图（base64；视图隐藏/已销毁时抛错）。 */
  captureJpeg(webContentsId: number, quality: number): Promise<string>;
  /** 浏览器对外 UA（= 页面实际收到的身份）。唯一策略源在内置浏览器侧
   *  （webbrowser/userAgent.ts）；桥只转发，不自己拼 —— Browser.getVersion 应答
   *  必须与页面实收 UA 逐字一致，否则 playwright 按一个身份做特性分档、
   *  页面按另一个身份运行。 */
  userAgent(): string;
}

/** CDP 错误回包（code 沿用 Chromium 惯例：-32601 方法不存在 / -32000 通用服务错误）。 */
interface CdpError {
  code: number;
  message: string;
}

/** 一个挂接会话（flatten 模型）：browser = 浏览器级（可再 attach 目标）；page = 页面级（转发到 tab）。 */
interface BridgeSession {
  id: string;
  kind: 'browser' | 'page';
  /** page 会话绑定的目标。 */
  targetId?: string;
  /** 父会话 id（root = undefined；手动 attach 的页面会话父为 browser 子会话）。 */
  parentId?: string;
  /** 页面事件订阅摘除。 */
  unsub?: () => void;
}

/** 单条 playwright WS 连接的完整协议状态。 */
class BridgeConn {
  private readonly sessions = new Map<string, BridgeSession>();
  /** auto-attach 已开启（setAutoAttach 后新目标自动 attachedToTarget）。 */
  private autoAttach = false;
  /** 本连接已 auto-attach 的目标（targetId → 其 page 会话 id）。 */
  private readonly autoAttached = new Map<string, string>();
  private seq = 0;
  private alive = true;

  constructor(
    private readonly bridge: BuiltinCdpBridge,
    private readonly ws: WebSocket,
  ) {}

  /** playwright 根会话 id 约定：root 消息不带 sessionId 字段。 */
  handle(raw: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return; // 非 JSON 帧直接丢弃（CDP 客户端不会发）
    }
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    const { id, method, params = {}, sessionId } = msg;
    if (sessionId !== undefined) {
      const ses = this.sessions.get(sessionId);
      if (!ses) {
        this.respond(id, undefined, { code: -32000, message: 'Session with given id not found' }, sessionId);
        return;
      }
      void this.handleSession(ses, id, method, params).catch(() => undefined);
      return;
    }
    void this.handleBrowser(undefined, id, method, params).catch(() => undefined);
  }

  /** 目标集变化（bridge.notifyTargetsChanged 扇出）：新目标 auto-attach、消失目标 detach。 */
  onTargets(added: BuiltinBridgeTarget[], removed: BuiltinBridgeTarget[], infoChanged: BuiltinBridgeTarget[]): void {
    if (!this.alive) return;
    for (const t of removed) {
      // auto-attach 的页面会话：先发 detachedFromTarget（playwright 据此关闭 Page 对象）
      const autoSesId = this.autoAttached.get(t.targetId);
      if (autoSesId !== undefined) {
        this.autoAttached.delete(t.targetId);
        this.dropSession(autoSesId);
        this.send({ method: 'Target.detachedFromTarget', params: { sessionId: autoSesId, targetId: t.targetId } });
      }
      // 手动 attach（newCDPSession）的页面会话：逐个在父会话上发 detachedFromTarget
      for (const ses of [...this.sessions.values()]) {
        if (ses.kind !== 'page' || ses.targetId !== t.targetId) continue;
        this.dropSession(ses.id);
        this.send({
          method: 'Target.detachedFromTarget',
          params: { sessionId: ses.id, targetId: t.targetId },
          ...(ses.parentId ? { sessionId: ses.parentId } : {}),
        });
      }
    }
    if (this.autoAttach) for (const t of added) this.attachTarget(t, undefined);
    for (const t of infoChanged) {
      if (this.autoAttached.has(t.targetId)) {
        this.send({ method: 'Target.targetInfoChanged', params: { targetInfo: targetInfoOf(t) } });
      }
    }
  }

  dispose(): void {
    this.alive = false;
    for (const ses of this.sessions.values()) ses.unsub?.();
    this.sessions.clear();
    this.autoAttached.clear();
  }

  // ------------------------------------------------------------ 浏览器级命令

  /** root / browser 子会话共用的浏览器级命令处理（parentId = 该会话自身，root 为 undefined）。 */
  private async handleBrowser(selfId: string | undefined, id: number, method: string, params: Record<string, unknown>): Promise<void> {
    switch (method) {
      case 'Browser.getVersion':
        this.respond(id, versionPayload(this.bridge.userAgent()), undefined, selfId);
        return;
      case 'Browser.setDownloadBehavior':
      case 'Browser.close':
        this.respond(id, {}, undefined, selfId);
        return;
      case 'Target.setAutoAttach': {
        this.autoAttach = true;
        this.respond(id, {}, undefined, selfId);
        // 重放当前目标集（真实 Chrome 行为：autoAttach 开启即对既有目标补发 attachedToTarget）。
        // 重放过的目标并入 known：否则下一次 notifyTargetsChanged 会把它们当「新增」
        // 再次 broadcast，playwright 对同一 targetId 重复 attachedToTarget 会断言断连。
        const current = this.bridge.currentTargets();
        for (const t of current) this.attachTarget(t, selfId);
        this.bridge.markTargetsKnown(current);
        return;
      }
      case 'Target.setDiscoverTargets':
        this.respond(id, {}, undefined, selfId);
        return;
      case 'Target.getTargetInfo':
        this.respond(id, { targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true } }, undefined, selfId);
        return;
      case 'Target.attachToBrowserTarget': {
        const ses = this.newSession('browser', undefined, selfId);
        this.respond(id, { sessionId: ses.id }, undefined, selfId);
        return;
      }
      case 'Target.attachToTarget': {
        const targetId = typeof params.targetId === 'string' ? params.targetId : '';
        const target = this.bridge.currentTargets().find((t) => t.targetId === targetId);
        if (!target) {
          this.respond(id, undefined, { code: -32000, message: 'No target with given id' }, selfId);
          return;
        }
        // 手动 attach（newCDPSession 路径）：只回 sessionId，不补 attachedToTarget
        // （真实 Chrome 对手动 attach 不向 root 重发；补发会触发 playwright 重复目标断言）。
        const ses = this.attachTarget(target, selfId, false);
        this.respond(id, { sessionId: ses.id }, undefined, selfId);
        return;
      }
      case 'Target.detachFromTarget': {
        const sesId = typeof params.sessionId === 'string' ? params.sessionId : '';
        this.dropSession(sesId);
        this.respond(id, {}, undefined, selfId);
        return;
      }
      case 'Target.closeTarget':
        // 红线：桥永远不关闭内置 tab —— tab 是用户资产（受管桶 ownsPage 语义在
        // BrowserService 侧恒 false，正常路径本就不会走到这里；双保险）。
        this.respond(id, { success: false }, undefined, selfId);
        return;
      case 'Target.createTarget':
        // 内置模式不支持 CDP 建新页：agent 的「新页」语义 = WebBrowserService 侧的
        // 活动 tab 就位（agentEnsureActiveTab），生命周期归用户/视图服务。
        this.respond(id, undefined, { code: -32000, message: 'Target.createTarget unsupported on builtin browser bridge' }, selfId);
        return;
      default:
        // 其余 Browser.*/Target.* 容错 ack（playwright 版本演进的新增握手命令不至于砸连接）；
        // 非这两族的方法出现在浏览器级会话属异常，按 CDP 惯例报 method-not-found。
        if (method.startsWith('Browser.') || method.startsWith('Target.')) {
          this.respond(id, {}, undefined, selfId);
          return;
        }
        this.respond(id, undefined, { code: -32601, message: `'${method}' wasn't found` }, selfId);
    }
  }

  // ------------------------------------------------------------ 页面级命令

  private async handleSession(ses: BridgeSession, id: number, method: string, params: Record<string, unknown>): Promise<void> {
    if (ses.kind === 'browser') return this.handleBrowser(ses.id, id, method, params);
    const target = this.bridge.currentTargets().find((t) => t.targetId === ses.targetId);
    if (!target) {
      this.respond(id, undefined, { code: -32000, message: 'Target closed' }, ses.id);
      return;
    }
    if (method === 'Target.getTargetInfo') {
      // playwright 不公包 Page 的 targetId —— BrowserService 靠页面级会话的
      // Target.getTargetInfo 回读桥 targetId 做「会话 → 活动 tab」映射比对。
      this.respond(id, { targetInfo: targetInfoOf(target) }, undefined, ses.id);
      return;
    }
    if (method.startsWith('Target.')) {
      // 页面会话上的 Target 域（playwright 页面初始化会发 setAutoAttach 用于 OOPIF；
      // 单目标桥没有子目标可挂）容错 ack —— P12 实测 Electron 侧也接受该命令。
      this.respond(id, {}, undefined, ses.id);
      return;
    }
    if (method === 'Runtime.enable') {
      // 桥层拦截③：共享 debugger 通道上 Runtime 通常已被 WebBrowserService 的批注层
      // enable 过 —— Chromium 对同一会话内重复 enable 幂等、不重报既有执行上下文
      // （executionContextCreated 只在首次 enable 时回放）。新挂接的 playwright 页面
      // 会话因此永远不知道当前页的 execution context，page.evaluate 挂起直到下一次
      // 导航（p22 探针实测：goto 后的 evaluate 正常、goto 前恒超时）。绕行：先
      // disable 再 enable，让 Chromium 全量重报上下文 —— 事件经 attachTarget 时已
      // 挂好的订阅扇出进本会话。副作用可控：executionContextsCleared→重新 Created
      // 对批注层是可恢复的状态重建（layerContexts/isoContextId 随之重播回填），
      // 且本命令只在 playwright CRPage 初始化时来一次。
      try {
        await this.bridge.forward(target.webContentsId, 'Runtime.disable', {});
        const result = await this.bridge.forward(target.webContentsId, 'Runtime.enable', params);
        this.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
      } catch (err) {
        this.respond(id, undefined, { code: -32000, message: errMessage(err) }, ses.id);
      }
      return;
    }
    if (method === 'Page.captureScreenshot') {
      // 桥层拦截①：CDP captureScreenshot 在 WCV 上挂起不回包（P12 实测复现），
      // 改走 webContents.capturePage（批注层已验证链路）。clip/fromSurface 忽略
      // （BrowserService 只整视口截图）；视图隐藏时 backend 抛错 → 快速失败，
      // 不会出现受管模式「最小化挂起 8s」的等待。
      try {
        const quality = typeof params.quality === 'number' ? params.quality : 50;
        const data = await this.bridge.capture(target.webContentsId, quality);
        this.respond(id, { data }, undefined, ses.id);
      } catch (err) {
        this.respond(id, undefined, { code: -32000, message: errMessage(err) }, ses.id);
      }
      return;
    }
    try {
      const result = await this.bridge.forward(target.webContentsId, method, params);
      this.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
    } catch (err) {
      this.respond(id, undefined, { code: -32000, message: errMessage(err) }, ses.id);
    }
  }

  // ------------------------------------------------------------ 会话/目标管理

  private newSession(kind: BridgeSession['kind'], targetId: string | undefined, parentId: string | undefined): BridgeSession {
    const ses: BridgeSession = { id: `cs-${++this.seq}`, kind, targetId, parentId };
    this.sessions.set(ses.id, ses);
    return ses;
  }

  /** 挂接目标：建 page 会话 + 订阅事件扇出；announce=true 时向 root 发 attachedToTarget。 */
  private attachTarget(target: BuiltinBridgeTarget, parentId: string | undefined, announce = true): BridgeSession {
    const ses = this.newSession('page', target.targetId, parentId);
    ses.unsub = this.bridge.subscribe(target.webContentsId, (method, params) => {
      if (this.alive) this.send({ method, params, sessionId: ses.id });
    });
    if (announce) {
      this.autoAttached.set(target.targetId, ses.id);
      this.send({
        method: 'Target.attachedToTarget',
        params: { targetInfo: targetInfoOf(target), sessionId: ses.id, waitingForDebugger: false },
      });
    }
    return ses;
  }

  private dropSession(sessionId: string): void {
    const ses = this.sessions.get(sessionId);
    if (!ses) return;
    ses.unsub?.();
    this.sessions.delete(sessionId);
    if (ses.targetId && this.autoAttached.get(ses.targetId) === sessionId) this.autoAttached.delete(ses.targetId);
  }

  private respond(id: number, result?: Record<string, unknown>, error?: CdpError, sessionId?: string): void {
    if (!this.alive) return;
    this.send(error
      ? { id, error, ...(sessionId !== undefined ? { sessionId } : {}) }
      : { id, result: result ?? {}, ...(sessionId !== undefined ? { sessionId } : {}) });
  }

  private send(payload: Record<string, unknown>): void {
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      /* 连接已断：dispose 随 close 事件收尾 */
    }
  }
}

export class BuiltinCdpBridge {
  private http: Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly conns = new Set<BridgeConn>();
  /** 上次 notifyTargetsChanged 时的目标集（diff 基线）。 */
  private known = new Map<string, BuiltinBridgeTarget>();
  private port = 0;

  constructor(private readonly backend: BuiltinBridgeBackend) {}

  /** 浏览器对外 UA（转发 backend）—— 供 Browser.getVersion 应答与页面侧同一身份。 */
  userAgent(): string {
    return this.backend.userAgent();
  }

  get listeningPort(): number {
    return this.port;
  }

  /** 当前目标集（backend 直查；BridgeConn 的命令路由也走这里，不做缓存）。 */
  currentTargets(): BuiltinBridgeTarget[] {
    return this.backend.listTargets();
  }

  forward(webContentsId: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.backend.sendCdp(webContentsId, method, params);
  }

  subscribe(webContentsId: number, cb: (method: string, params: unknown) => void): () => void {
    return this.backend.onCdpEvent(webContentsId, cb);
  }

  capture(webContentsId: number, quality: number): Promise<string> {
    return this.backend.captureJpeg(webContentsId, quality);
  }

  /** 启动 HTTP(/json/version) + WS(/cdp) 端点（127.0.0.1 随机端口；幂等）。 */
  async start(): Promise<number> {
    if (this.http && this.port) return this.port;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws) => {
      const conn = new BridgeConn(this, ws);
      this.conns.add(conn);
      ws.on('message', (data: Buffer | string) => conn.handle(typeof data === 'string' ? data : data.toString('utf8')));
      ws.on('close', () => {
        conn.dispose();
        this.conns.delete(conn);
      });
      ws.on('error', () => {
        conn.dispose();
        this.conns.delete(conn);
      });
    });
    this.http = createServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url.startsWith('/json/version')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            Browser: `Chrome/${process.versions.chrome}`,
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && (url.startsWith('/json/list') || url === '/json' || url === '/json/')) {
        // 调试辅助（playwright 不依赖）：列出当前暴露目标。
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify(this.currentTargets().map((t) => ({ ...targetInfoOf(t), webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp` }))),
        );
        return;
      }
      res.writeHead(404).end();
    });
    this.http.on('upgrade', (req, socket, head) => {
      if ((req.url ?? '').startsWith('/cdp')) this.wss!.handleUpgrade(req, socket, head, (ws) => this.wss!.emit('connection', ws, req));
      else socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once('error', reject);
      this.http!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.http.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  /** setAutoAttach 重放时并入 known（只增不改删）：重放目标不是新增，后续 notify
   *  不得再以 added 重播；真正的消失目标仍留给下一次 notify diff 发 detach。 */
  markTargetsKnown(targets: BuiltinBridgeTarget[]): void {
    for (const t of targets) this.known.set(t.targetId, t);
  }

  /** 目标集变化入口（WebBrowserService 的 listener 回调）：diff 后向各连接扇出
   *  attachedToTarget / detachedFromTarget / targetInfoChanged。幂等。 */
  notifyTargetsChanged(): void {
    const next = new Map(this.backend.listTargets().map((t) => [t.targetId, t]));
    const added: BuiltinBridgeTarget[] = [];
    const removed: BuiltinBridgeTarget[] = [];
    const infoChanged: BuiltinBridgeTarget[] = [];
    for (const [targetId, t] of next) {
      const prev = this.known.get(targetId);
      if (!prev) added.push(t);
      else if (prev.url !== t.url || prev.title !== t.title) infoChanged.push(t);
    }
    for (const [targetId, t] of this.known) if (!next.has(targetId)) removed.push(t);
    this.known = next;
    if (!added.length && !removed.length && !infoChanged.length) return;
    for (const conn of this.conns) conn.onTargets(added, removed, infoChanged);
  }

  /** 关停（幂等）：断全部连接（playwright 侧触发 disconnected → BrowserService 清场）。 */
  async stop(): Promise<void> {
    for (const conn of this.conns) conn.dispose();
    this.conns.clear();
    this.known.clear();
    const wss = this.wss;
    this.wss = undefined;
    wss?.close();
    const http = this.http;
    this.http = undefined;
    this.port = 0;
    if (http) await new Promise<void>((r) => http.close(() => r()));
  }
}

/** targetInfo 线型：browserContextId 必须存在（playwright _onAttachedToTarget 有断言）。 */
function targetInfoOf(t: BuiltinBridgeTarget): Record<string, unknown> {
  return {
    targetId: t.targetId,
    type: 'page',
    title: t.title,
    url: t.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: 'builtin',
  };
}

/** Browser.getVersion 应答：product 主版本取自 Electron 内嵌 Chromium ——
 *  playwright 按主版本号做特性分档，虚报新版本会踩不存在的协议面。
 *  `userAgent` 原样用页面实收的那一串（backend 注入，真源 webbrowser/userAgent.ts）：
 *  若在此手写拼接就会与页面侧各自为政 —— 一旦漂移，playwright 按一个身份做特性分档、
 *  页面按另一个身份运行。 */
function versionPayload(userAgent: string): Record<string, unknown> {
  const chrome = process.versions.chrome ?? '130.0.0.0';
  return {
    protocolVersion: '1.3',
    product: `Chrome/${chrome}`,
    revision: '',
    userAgent,
    jsVersion: process.versions.v8 ?? '',
  };
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
