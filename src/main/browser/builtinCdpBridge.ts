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
 *   2) Page.captureScreenshot → 改走宿主的目标页 screencast 单帧 / CDP 离屏截图；
 *      不再把可能含宿主桌面或其他窗口的 webContents.capturePage 当作页面证据；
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
import { L } from '../i18n';
import type { Socket } from 'node:net';

import { WebSocket, WebSocketServer } from 'ws';

import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import { SAFE_CAPTURE_ERROR_CODES, STRUCTURED_CAPTURE_ERROR_RE } from '../util/captureSurfacePolicy';
import { CdpSessionLedger, rollbackCommandsForSingle } from './cdpSessionLedger';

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

export interface BuiltinExecutionContext {
  id: number;
  origin: string;
  name: string;
  uniqueId?: string;
  auxData?: Record<string, unknown>;
}

export interface BuiltinOopifTargetInfo {
  sessionId: string;
  targetId: string;
  type: 'iframe';
  url: string;
  title: string;
  browserContextId?: string;
}

export type BuiltinOopifBridgeEvent =
  | { kind: 'attached'; target: BuiltinOopifTargetInfo }
  | { kind: 'detached'; target: BuiltinOopifTargetInfo }
  | { kind: 'event'; targetSessionId: string; method: string; params: Record<string, unknown> };

/** 桥的后端能力（生产实现 = WebBrowserService 的 agent* 方法组；测试 = fake）。 */
export interface BuiltinBridgeBackend {
  /** 当前应暴露的全部目标（每会话活动 tab 各一）。 */
  listTargets(): BuiltinBridgeTarget[];
  /** 向目标 tab 的共享 debugger 通道转发一条 CDP 命令；传 targetSessionId 时转发至 OOPIF iframe 子目标。 */
  sendCdp(webContentsId: number, method: string, params: Record<string, unknown>, targetSessionId?: string): Promise<unknown>;
  /** 订阅目标 tab 的 CDP 事件流；返回摘订阅函数。 */
  onCdpEvent(webContentsId: number, cb: (method: string, params: unknown) => void): () => void;
  /** 查询宿主已缓存的页面级/OOPIF Runtime 执行上下文；非空时跳过破坏性的 Runtime.disable。 */
  getExecutionContexts?(webContentsId: number, targetSessionId?: string): BuiltinExecutionContext[];
  /** 列出当前已附着的 OOPIF iframe 子目标（严格不含 worker / service_worker，契约 209③）。 */
  listOopifTargets?(webContentsId: number): BuiltinOopifTargetInfo[];
  /** 订阅 OOPIF iframe 子目标生命周期与子目标 CDP 事件。 */
  onOopifEvent?(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void;
  /** 整视口 / 裁剪 JPEG 截图（base64；视图隐藏/已销毁时抛错）。 */
  captureJpeg(
    webContentsId: number,
    qualityOrOpts: number | { format?: 'png' | 'jpeg' | 'webp'; quality?: number; clip?: { x: number; y: number; width: number; height: number; scale?: number }; captureBeyondViewport?: boolean; fromSurface?: boolean },
  ): Promise<string>;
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

/** 在途 RPC：入站即登记，终态帧（成功/失败/超时/关停）只发一次。 */
interface PendingRpc {
  /** 该命令所属 CDP 会话（root / browser 级为 undefined）。 */
  sessionId: string | undefined;
  method: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 回包错误文案白名单。**绝不透传 `err.message`**：后端错误里可能带 URL（含 SSO token）、
 * 页面正文或本地路径 —— 桥是 agent 可见通道，落进 tool result 就是泄漏面（契约 415）。
 * 细节（method / 原始 message）只进桥自身日志，且日志也只记 method（不记正文）。
 */
const ERR_TARGET_CLOSED = 'Target closed';
const ERR_SESSION_DETACHED = 'Session detached';
const ERR_DISPOSED = 'Bridge disposed';
const ERR_COMMAND_FAILED = 'Command failed';
const ERR_CONTEXT_DESTROYED = 'Execution context was destroyed.';
const ERR_CANNOT_FIND_CONTEXT = 'Cannot find context with specified id';

/** 导航期上下文销毁错误分级（只返回固定协议常量，绝不透传 err.message / URL / token）。 */
function benignNavigationCdpError(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/Cannot find context with specified id|Cannot find default execution context/i.test(msg)) {
    return ERR_CANNOT_FIND_CONTEXT;
  }
  if (/Execution context was destroyed|Inspected target navigated or closed/i.test(msg)) {
    return ERR_CONTEXT_DESTROYED;
  }
  return undefined;
}

/** 工具级预算（BrowserService 的 TOOL_TIMEOUT_MS = 30s）：单条 CDP 命令不得比工具本身活得久。 */
const TOOL_BUDGET_MS = 30_000;
const RPC_TIMEOUT_DEFAULT_MS = 10_000;

/**
 * 单命令超时表（表驱动，禁止在调用点硬编码 10s）：值 = 该命令允许的在途上限。
 * - Runtime.*：工具预算 + 5s（BrowserService 的 evaluate/uid 动作整段 ≤30s）；
 * - 截图：走桥内目标页帧采集，20s（受管模式最小化挂起的历史实测）；
 * - 导航 / 大页文档：15s；
 * - 其余：默认 10s。
 */
const RPC_TIMEOUT_MS: Record<string, number> = {
  'Runtime.callFunctionOn': TOOL_BUDGET_MS + 5_000,
  'Runtime.evaluate': TOOL_BUDGET_MS + 5_000,
  'Page.captureScreenshot': 20_000,
  'Page.navigate': 15_000,
  'Page.reload': 15_000,
  'DOM.getDocument': 15_000,
  'Accessibility.getFullAXTree': 15_000,
  'HeapProfiler.takeHeapSnapshot': 60_000,
  'HeapProfiler.collectGarbage': 30_000,
  'Profiler.takePreciseCoverage': 30_000,
  'CSS.stopRuleUsageTracking': 20_000,
  'Audits.enable': 15_000,
};

/** 单命令超时上限（导出供测试钉表；调用点不得另写档位）。 */
export function rpcTimeoutMs(method: string): number {
  return RPC_TIMEOUT_MS[method] ?? RPC_TIMEOUT_DEFAULT_MS;
}

/**
 * 状态类命令：超时后会话状态不确定（可能半挂接 / 半 enable）。除回超时错误外必须
 * 额外 detach 该会话，让 playwright 收到 detachedFromTarget 并重建，而不是在一个
 * 状态不明的会话上继续发命令（发出去只会挂到下一个超时）。
 */
const STATE_CLASS_METHODS = new Set([
  'Target.attachToTarget',
  'Target.attachToBrowserTarget',
  'Target.setAutoAttach',
  'Runtime.enable',
]);

/** 一个挂接会话（flatten 模型）：browser = 浏览器级（可再 attach 目标）；page = 页面级（转发到 tab）。 */
interface BridgeSession {
  id: string;
  kind: 'browser' | 'page' | 'oopif';
  /** page/oopif 会话绑定的顶层目标 id。 */
  targetId?: string;
  /** 父会话 id（root = undefined；手动 attach 的页面会话父为 browser 子会话；oopif 父为 page 会话）。 */
  parentId?: string;
  /** 页面事件订阅摘除。 */
  unsub?: () => void;
  /** OOPIF 子目标事件订阅摘除（仅 page 会话在开启 Target.setAutoAttach 后挂载）。 */
  unsubOopif?: () => void;
  /** 本 page 会话是否开启子目标 auto-attach（OOPIF iframe）。 */
  autoAttachChildren?: boolean;
  /** oopif 会话映射：Electron 底层 child sessionId 与目标元数据。 */
  oopifTargetSessionId?: string;
  oopifTargetId?: string;
  oopifUrl?: string;
  oopifTitle?: string;
  /** 本虚拟会话已下发过的 executionContextId 集合（用于 Runtime.enable 缓存重放去重）。 */
  emittedCtxIds?: Set<number>;
}

/** 单条 playwright WS 连接的完整协议状态。 */
class BridgeConn {
  private static nextConnId = 0;
  private readonly connId = ++BridgeConn.nextConnId;
  private readonly sessions = new Map<string, BridgeSession>();
  /** 在途 RPC（id → 记录）：保证每个 id 恰好一个终态帧，且超时/关停有出口。 */
  private readonly pending = new Map<number, PendingRpc>();
  /** auto-attach 已开启（setAutoAttach 后新目标自动 attachedToTarget）。 */
  private autoAttach = false;
  /** 本连接已 auto-attach 的目标（targetId → 其 page 会话 id）。 */
  private readonly autoAttached = new Map<string, string>();
  /** 有状态域/仿真覆写账本（disconnect / dropSession 时有界回滚，防止污染用户 tab）。 */
  private readonly stateLedger = new CdpSessionLedger();
  private seq = 0;
  /** 是否还接新命令（flush 开始即关闸：关停后迟到的帧一律丢弃）。 */
  private accepting = true;
  /** 是否还能发帧：**flush 期间必须仍为真**，先 alive=false 再 flush 会把自己刚写的
   *  终态帧打掉（P1 实测：close(1001) 能把已 send 的帧全部送达）。 */
  private sendable = true;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly bridge: BuiltinCdpBridge,
    private readonly ws: WebSocket,
  ) {}

  /** playwright 根会话 id 约定：root 消息不带 sessionId 字段。 */
  handle(raw: string): void {
    if (!this.accepting) return;
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return; // 非 JSON 帧直接丢弃（CDP 客户端不会发）
    }
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    const { id, method, params = {}, sessionId } = msg;
    // 同 id 在途重复帧（协议违规）：丢弃，否则 beginRpc 会覆盖记录并泄漏旧 timer。
    if (this.pending.has(id)) return;
    // 入站即登记（含同步应答的浏览器级命令）：respond 幂等的前提是「无 pending = 已结算」。
    this.beginRpc(id, sessionId, method);
    if (sessionId !== undefined) {
      const ses = this.sessions.get(sessionId);
      if (!ses) {
        this.respond(id, undefined, { code: -32000, message: 'Session with given id not found' }, sessionId);
        return;
      }
      void this.handleSession(ses, id, method, params)
        .catch(() => this.respond(id, undefined, { code: -32000, message: ERR_COMMAND_FAILED }, sessionId));
      return;
    }
    void this.handleBrowser(undefined, id, method, params)
      .catch(() => this.respond(id, undefined, { code: -32000, message: ERR_COMMAND_FAILED }));
  }

  /** 目标集变化（bridge.notifyTargetsChanged 扇出）：新目标 auto-attach、消失目标 detach。 */
  onTargets(added: BuiltinBridgeTarget[], removed: BuiltinBridgeTarget[], infoChanged: BuiltinBridgeTarget[]): void {
    if (!this.accepting) return;
    const liveWcs = new Set(this.bridge.currentTargets().map((t) => t.webContentsId));
    for (const t of removed) {
      if (!liveWcs.has(t.webContentsId)) {
        this.bridge.clearScreencastsForWc(t.webContentsId);
      }
      // auto-attach 的页面会话：先结算在途命令（Target closed），再发 detachedFromTarget
      // （playwright 据此关闭 Page 对象；不结算会让该页的在途 evaluate 挂到超时）。
      const autoSesId = this.autoAttached.get(t.targetId);
      if (autoSesId !== undefined) {
        this.autoAttached.delete(t.targetId);
        this.dropSession(autoSesId, ERR_TARGET_CLOSED);
        this.send({ method: 'Target.detachedFromTarget', params: { sessionId: autoSesId, targetId: t.targetId } });
      }
      // 手动 attach（newCDPSession）的页面会话：逐个在父会话上发 detachedFromTarget
      for (const ses of [...this.sessions.values()]) {
        if (ses.kind !== 'page' || ses.targetId !== t.targetId) continue;
        this.dropSession(ses.id, ERR_TARGET_CLOSED);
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

  /**
   * 终态结算（幂等）：关闸停止接新命令，把全部在途 RPC 以固定文案回包。
   * **同步写出**（ws.send 排队），调用方必须 flush 完再 close —— 顺序不可换。
   */
  flushPending(reason: string): void {
    this.accepting = false;
    for (const [id, p] of [...this.pending]) {
      this.respond(id, undefined, { code: -32000, message: reason }, p.sessionId);
    }
  }

  /**
   * flush 后关 WS：close(1001) → 等对端 close（≤250ms）→ terminate 兜底。
   * 顺序依据（P1 实测）：有活跃客户端时只 `wss.close()+http.close()` 永不回调，
   * 立刻 terminate 又会打掉刚 flush 的帧；close(1001) 能先把已 send 的帧全部送达。
   */
  closeAfterFlush(): Promise<void> {
    if (this.closing) return this.closing;
    this.flushPending(ERR_DISPOSED);
    this.sendable = false;
    const ws = this.ws;
    this.closing = (async () => {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { ws.terminate(); } catch { /* 已断 */ }
          finish();
        }, 250);
        timer.unref?.();
        ws.once('close', finish);
        try { ws.close(1001, 'bridge stopped'); } catch { finish(); }
      });
      this.dispose();
    })();
    return this.closing;
  }

  /** socket 已断后的就地清理（不发任何帧）：幂等，同时对仍存活的目标回滚有状态域/仿真。 */
  dispose(): void {
    this.accepting = false;
    this.sendable = false;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    const targets = this.bridge.currentTargets();
    for (const ses of this.sessions.values()) {
      const target = ses.targetId ? targets.find((t) => t.targetId === ses.targetId) : undefined;
      this.rollbackBridgeSession(ses, target, true);
      ses.unsub?.();
      ses.unsubOopif?.();
    }
    this.stateLedger.clearAll();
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

  /** 内置浏览器视图寄宿于用户窗口内，Page.bringToFront 会强行抢占 OS/输入框焦点，页签与 OOPIF 共用同一拦截。 */
  private ackIfFocusOnlyCommand(ses: BridgeSession, id: number, method: string): boolean {
    if (method !== 'Page.bringToFront') return false;
    this.respond(id, {}, undefined, ses.id);
    return true;
  }

  private async handleOopifSession(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === 'Target.getTargetInfo') {
      this.respond(
        id,
        {
          targetInfo: oopifTargetInfoOf({
            sessionId: ses.oopifTargetSessionId ?? ses.id,
            targetId: ses.oopifTargetId ?? ses.id,
            type: 'iframe',
            url: ses.oopifUrl ?? '',
            title: ses.oopifTitle ?? '',
          }),
        },
        undefined,
        ses.id,
      );
      return;
    }
    if (method === 'Runtime.enable') {
      return this.forwardRuntimeEnable(ses, target, id, params, ses.oopifTargetSessionId);
    }
    if (method === 'Target.closeTarget') {
      this.respond(id, { success: false }, undefined, ses.id);
      return;
    }
    if (method.startsWith('Target.')) {
      this.respond(id, {}, undefined, ses.id);
      return;
    }
    if (this.ackIfFocusOnlyCommand(ses, id, method)) return;
    try {
      await this.forwardTrackedCommand(ses, target, id, method, params, ses.oopifTargetSessionId);
    } catch {
      log.warn('browser.host', 'cdp oopif command failed', { method });
      this.respond(id, undefined, { code: -32000, message: ERR_COMMAND_FAILED }, ses.id);
    }
  }

  private async handleSession(ses: BridgeSession, id: number, method: string, params: Record<string, unknown>): Promise<void> {
    if (ses.kind === 'browser') return this.handleBrowser(ses.id, id, method, params);
    const target = this.bridge.currentTargets().find((t) => t.targetId === ses.targetId);
    if (!target) {
      this.respond(id, undefined, { code: -32000, message: ERR_TARGET_CLOSED }, ses.id);
      return;
    }
    if (ses.kind === 'oopif') {
      return this.handleOopifSession(ses, target, id, method, params);
    }
    if (method === 'Target.getTargetInfo') {
      // playwright 不公包 Page 的 targetId —— BrowserService 靠页面级会话的
      // Target.getTargetInfo 回读桥 targetId 做「会话 → 活动 tab」映射比对。
      this.respond(id, { targetInfo: targetInfoOf(target) }, undefined, ses.id);
      return;
    }
    if (method === 'Target.setAutoAttach') {
      const enable = params.autoAttach !== false;
      ses.autoAttachChildren = enable;
      this.respond(id, {}, undefined, ses.id);
      if (enable) {
        if (!ses.unsubOopif) {
          ses.unsubOopif = this.bridge.subscribeOopif(target.webContentsId, (ev) => {
            this.handleOopifEvent(ses, ev);
          });
        }
        for (const oopif of this.bridge.listOopifTargets(target.webContentsId)) {
          this.attachOopifChild(ses, oopif);
        }
      }
      return;
    }
    if (method.startsWith('Target.')) {
      this.respond(id, {}, undefined, ses.id);
      return;
    }
    if (this.ackIfFocusOnlyCommand(ses, id, method)) return;
    if (method === 'Runtime.enable') {
      return this.forwardRuntimeEnable(ses, target, id, params);
    }
    if (method === 'Page.captureScreenshot') {
      // 截图统一由宿主按 target 采集；禁止回退到无法证明内容归属的宿主桌面截屏。
      try {
        const format = params.format === 'png' || params.format === 'webp' ? params.format : undefined;
        const quality = typeof params.quality === 'number' ? params.quality : (format === 'webp' ? 80 : 50);
        const clip = params.clip !== undefined ? parseCaptureClip(params.clip) : undefined;
        const captureBeyondViewport = params.captureBeyondViewport === true;
        const fullPage = params.__csFullPage === true;
        const fromSurface = typeof params.fromSurface === 'boolean' ? params.fromSurface : undefined;
        const data = format || clip || captureBeyondViewport || fullPage || fromSurface !== undefined
          ? await this.bridge.capture(target.webContentsId, {
              ...(format !== 'png' ? { quality } : {}),
              ...(format ? { format } : {}),
              ...(clip ? { clip } : {}),
              ...(captureBeyondViewport ? { captureBeyondViewport: true } : {}),
              ...(fullPage ? { fullPage: true } : {}),
              ...(fromSurface !== undefined ? { fromSurface } : {}),
            })
          : await this.bridge.capture(target.webContentsId, quality);
        this.respond(id, { data }, undefined, ses.id);
      } catch (err) {
        log.warn('browser.host', 'cdp command failed', { method: 'Page.captureScreenshot' });
        const code = captureErrorCode(err);
        this.respond(id, undefined, { code: -32000, message: code ?? ERR_COMMAND_FAILED }, ses.id);
      }
      return;
    }
    try {
      await this.forwardTrackedCommand(ses, target, id, method, params);
    } catch (err) {
      this.respondForwardError(id, ses.id, method, err);
    }
  }

  private screencastKey(sessionId: string): string {
    return `${this.connId}:${sessionId}`;
  }

  private async forwardTrackedCommand(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<void> {
    const key = this.screencastKey(ses.id);
    if (!targetSessionId && method === 'Page.stopScreencast') {
      const stillHeld = this.bridge.releaseScreencastAndCheckHeld(target.webContentsId, key);
      if (stillHeld) {
        this.stateLedger.recordCommand(ses.id, method, params);
        this.respond(id, {}, undefined, ses.id);
        return;
      }
    }
    const result = await this.bridge.forward(target.webContentsId, method, params, targetSessionId);
    if (!this.accepting || !this.sessions.has(ses.id)) {
      const lateCmds = rollbackCommandsForSingle(method, params);
      for (const cmd of lateCmds) {
        if (
          cmd.method === 'Page.stopScreencast' &&
          !targetSessionId &&
          this.bridge.hasActiveScreencast(target.webContentsId)
        ) {
          continue;
        }
        void withTimeout(
          this.bridge.forward(target.webContentsId, cmd.method, cmd.params, targetSessionId),
          1_500,
          `${cmd.method} late rollback timeout`,
        ).catch(() => undefined);
      }
      return;
    }
    if (!targetSessionId && method === 'Page.startScreencast') {
      this.bridge.markScreencastActive(target.webContentsId, key);
    }
    if (method === 'Runtime.disable') {
      ses.emittedCtxIds?.clear();
    }
    this.stateLedger.recordCommand(ses.id, method, params);
    this.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
  }

  private rollbackBridgeSession(
    ses: BridgeSession,
    target: BuiltinBridgeTarget | undefined,
    forwardRollback: boolean,
  ): void {
    const key = this.screencastKey(ses.id);
    if (!forwardRollback || !target) {
      this.stateLedger.takeRollbackCommands(ses.id);
      if (!ses.oopifTargetSessionId) {
        if (target) this.bridge.releaseScreencastAndCheckHeld(target.webContentsId, key);
        else this.bridge.clearScreencastKey(key);
      }
      return;
    }
    void this.stateLedger.rollbackSession(ses.id, (m, p) => {
      if (m === 'Page.stopScreencast' && !ses.oopifTargetSessionId) {
        if (this.bridge.releaseScreencastAndCheckHeld(target.webContentsId, key)) {
          return Promise.resolve({});
        }
      }
      return this.bridge.forward(target.webContentsId, m, p, ses.oopifTargetSessionId);
    });
  }

  private emitSessionEvent(ses: BridgeSession, method: string, params: unknown): void {
    if (!this.sendable || !this.sessions.has(ses.id)) return;
    if (method === 'Runtime.executionContextCreated') {
      const ctxId = (params as { context?: { id?: unknown } } | undefined)?.context?.id;
      if (typeof ctxId === 'number') {
        if (ses.emittedCtxIds?.has(ctxId)) return;
        (ses.emittedCtxIds ??= new Set()).add(ctxId);
      }
    } else if (method === 'Runtime.executionContextDestroyed') {
      const ctxId = (params as { executionContextId?: unknown } | undefined)?.executionContextId;
      if (typeof ctxId === 'number') ses.emittedCtxIds?.delete(ctxId);
    } else if (method === 'Runtime.executionContextsCleared') {
      ses.emittedCtxIds?.clear();
    }
    this.send({ method, params, sessionId: ses.id });
  }

  private async forwardRuntimeEnable(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<void> {
    // 若宿主 ExecutionContextCache 已缓存现存执行上下文，只发 Runtime.enable 并合成重放 executionContextCreated，
    // 避免 Runtime.disable 破坏页面或 OOPIF 在途异步上下文；OOPIF 空缓存时也不下发破坏性 disable。
    try {
      const cached = this.bridge.executionContexts(target.webContentsId, targetSessionId);
      if (cached.length > 0) {
        const result = await this.bridge.forward(
          target.webContentsId,
          'Runtime.enable',
          params,
          targetSessionId,
        );
        if (!this.accepting || !this.sessions.has(ses.id)) return;
        const latest = this.bridge.executionContexts(target.webContentsId, targetSessionId);
        for (const ctx of latest) {
          this.emitSessionEvent(ses, 'Runtime.executionContextCreated', { context: ctx });
        }
        this.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
      } else {
        if (!targetSessionId) {
          await this.bridge.forward(target.webContentsId, 'Runtime.disable', {});
          if (!this.accepting || !this.sessions.has(ses.id)) return;
        }
        const result = await this.bridge.forward(
          target.webContentsId,
          'Runtime.enable',
          params,
          targetSessionId,
        );
        if (!this.accepting || !this.sessions.has(ses.id)) return;
        this.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
      }
    } catch (err) {
      this.respondForwardError(id, ses.id, 'Runtime.enable', err);
    }
  }

  /** 转发失败分级回包：导航期上下文销毁只记 debug 并回固定协议常量，其余记 warn 并回通用白名单。 */
  private respondForwardError(id: number, sessionId: string, method: string, err: unknown): void {
    const benign = benignNavigationCdpError(err);
    if (benign) {
      log.debug('browser.host', 'cdp context gone during navigation', { method });
      this.respond(id, undefined, { code: -32000, message: benign }, sessionId);
      return;
    }
    // 细节（method）只进桥自身日志；回包一律白名单文案（不透传 err.message）。
    log.warn('browser.host', 'cdp command failed', { method });
    this.respond(id, undefined, { code: -32000, message: ERR_COMMAND_FAILED }, sessionId);
  }

  // ------------------------------------------------------------ 会话/目标管理

  private newSession(kind: BridgeSession['kind'], targetId: string | undefined, parentId: string | undefined): BridgeSession {
    const ses: BridgeSession = { id: `cs-${++this.seq}`, kind, targetId, parentId };
    this.sessions.set(ses.id, ses);
    return ses;
  }

  /** 挂接目标：建 page 会话 + 订阅事件扇出；announce=true 时向 root 发 attachedToTarget（幂等去重，防重复广播拖垮 Playwright）。 */
  private attachTarget(target: BuiltinBridgeTarget, parentId: string | undefined, announce = true): BridgeSession {
    if (announce) {
      const existingId = this.autoAttached.get(target.targetId);
      const existing = existingId ? this.sessions.get(existingId) : undefined;
      if (existing) return existing;
    }
    const ses = this.newSession('page', target.targetId, parentId);
    ses.unsub = this.bridge.subscribe(target.webContentsId, (method, params) => {
      this.emitSessionEvent(ses, method, params);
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

  private attachOopifChild(parent: BridgeSession, oopif: BuiltinOopifTargetInfo): void {
    if (!parent.autoAttachChildren || !this.sendable) return;
    for (const existing of this.sessions.values()) {
      if (
        existing.kind === 'oopif' &&
        existing.parentId === parent.id &&
        existing.oopifTargetSessionId === oopif.sessionId
      ) {
        return;
      }
    }
    const child = this.newSession('oopif', parent.targetId, parent.id);
    child.oopifTargetSessionId = oopif.sessionId;
    child.oopifTargetId = oopif.targetId;
    child.oopifUrl = oopif.url;
    child.oopifTitle = oopif.title;
    this.send({
      method: 'Target.attachedToTarget',
      params: {
        targetInfo: oopifTargetInfoOf(oopif),
        sessionId: child.id,
        waitingForDebugger: false,
      },
      sessionId: parent.id,
    });
  }

  private handleOopifEvent(parent: BridgeSession, ev: BuiltinOopifBridgeEvent): void {
    if (!this.sendable || !this.sessions.has(parent.id)) return;
    if (ev.kind === 'attached') {
      this.attachOopifChild(parent, ev.target);
      return;
    }
    if (ev.kind === 'detached') {
      for (const child of [...this.sessions.values()]) {
        if (
          child.kind === 'oopif' &&
          child.parentId === parent.id &&
          child.oopifTargetSessionId === ev.target.sessionId
        ) {
          this.dropSession(child.id, ERR_TARGET_CLOSED);
          this.send({
            method: 'Target.detachedFromTarget',
            params: { sessionId: child.id, targetId: child.oopifTargetId ?? ev.target.targetId },
            sessionId: parent.id,
          });
        }
      }
      return;
    }
    for (const child of this.sessions.values()) {
      if (
        child.kind === 'oopif' &&
        child.parentId === parent.id &&
        child.oopifTargetSessionId === ev.targetSessionId
      ) {
        this.emitSessionEvent(child, ev.method, ev.params);
        break;
      }
    }
  }

  /** 摘会话：先结算该会话全部在途命令（reason 区分「target 消失」与「主动 detach」），并按需回滚有状态域。 */
  private dropSession(sessionId: string, reason = ERR_SESSION_DETACHED): void {
    const ses = this.sessions.get(sessionId);
    if (!ses) return;
    for (const child of [...this.sessions.values()]) {
      if (child.parentId === sessionId) this.dropSession(child.id, reason);
    }
    this.settleSession(sessionId, reason);
    ses.unsub?.();
    ses.unsubOopif?.();
    if (reason !== ERR_TARGET_CLOSED && ses.targetId) {
      const target = this.bridge.currentTargets().find((t) => t.targetId === ses.targetId);
      this.rollbackBridgeSession(ses, target, true);
    } else {
      const target = ses.targetId ? this.bridge.currentTargets().find((t) => t.targetId === ses.targetId) : undefined;
      this.rollbackBridgeSession(ses, target, false);
    }
    this.sessions.delete(sessionId);
    if (ses.targetId && this.autoAttached.get(ses.targetId) === sessionId) this.autoAttached.delete(ses.targetId);
  }

  /** 入站登记 + 单命令超时 timer（表驱动档位，见 rpcTimeoutMs）。 */
  private beginRpc(id: number, sessionId: string | undefined, method: string): void {
    const timeout = rpcTimeoutMs(method);
    const timer = setTimeout(() => {
      this.respond(id, undefined, { code: -32000, message: `${method} timed out after ${timeout}ms` }, sessionId);
      // 状态类命令超时 = 会话状态不确定：额外 detach（否则 playwright 会继续在一个
      // 半初始化会话上发命令，每次都撞同一个超时）。
      if (STATE_CLASS_METHODS.has(method) && sessionId !== undefined) this.detachAfterTimeout(sessionId);
    }, timeout);
    timer.unref?.();
    this.pending.set(id, { sessionId, method, timer });
  }

  /** 状态类命令超时后的会话收口：摘会话并在父会话上补发 detachedFromTarget。 */
  private detachAfterTimeout(sessionId: string): void {
    const ses = this.sessions.get(sessionId);
    if (!ses) return;
    this.dropSession(sessionId);
    this.send({
      method: 'Target.detachedFromTarget',
      params: { sessionId },
      ...(ses.parentId ? { sessionId: ses.parentId } : {}),
    });
  }

  /** 该会话全部在途命令 → 固定文案终态帧（无 pending 则空转）。 */
  private settleSession(sessionId: string, message: string): void {
    for (const [id, p] of [...this.pending]) {
      if (p.sessionId === sessionId) this.respond(id, undefined, { code: -32000, message }, sessionId);
    }
  }

  /** 终态回包：**幂等**（无 pending = 已结算/已超时/已关停），先删再发保证每 id 一帧。 */
  private respond(id: number, result?: Record<string, unknown>, error?: CdpError, sessionId?: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    this.send(error
      ? { id, error, ...(sessionId !== undefined ? { sessionId } : {}) }
      : { id, result: result ?? {}, ...(sessionId !== undefined ? { sessionId } : {}) });
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.sendable) return;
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
  /** 生命周期代次：`stop()` 自增。在途 `start()` 在 listen 成功后复读它 ——
   *  不符即关闭刚建好的端点并抛错，绝不写入 `this.http/wss/port`（I10：迟到桥不得复活）。 */
  private lifecycle = 0;
  /** 并发 start 单飞：两次冷启动不得各建一套 server（后写覆盖前写 = 端口泄漏）。 */
  private starting: Promise<number> | undefined;
  /** stop 进行中（**入口同步置位**，先于任何 await）：升级/连接一律拒收。
   *  否则关停窗口（flush + close 握手 ≤250ms + http.close ≤1s）里被接进来的 WS
   *  不在 stop 的连接快照里，stop 返回时它就是一条无人收尾的活动连接。 */
  private stopping: Promise<void> | undefined;
  /** 监听套接字的全部 TCP 连接（含尚未完成升级的裸 socket）：stop 收尾兜底销毁，
   *  保证「stop 返回即无活动残留」不依赖 wss 是否认得这条连接。 */
  private readonly sockets = new Set<Socket>();
  /** 共享 tab（webContentsId）当前正在推流的虚拟会话 key 集合（多会话共用时不误停）。 */
  private readonly activeScreencasts = new Map<number, Set<string>>();

  constructor(private readonly backend: BuiltinBridgeBackend) {}

  markScreencastActive(webContentsId: number, sessionKey: string): void {
    let set = this.activeScreencasts.get(webContentsId);
    if (!set) {
      set = new Set();
      this.activeScreencasts.set(webContentsId, set);
    }
    set.add(sessionKey);
  }

  releaseScreencastAndCheckHeld(webContentsId: number, sessionKey: string): boolean {
    const set = this.activeScreencasts.get(webContentsId);
    if (!set) return false;
    set.delete(sessionKey);
    if (set.size === 0) {
      this.activeScreencasts.delete(webContentsId);
      return false;
    }
    return true;
  }

  hasActiveScreencast(webContentsId: number): boolean {
    return (this.activeScreencasts.get(webContentsId)?.size ?? 0) > 0;
  }

  clearScreencastsForWc(webContentsId: number): void {
    this.activeScreencasts.delete(webContentsId);
  }

  clearScreencastKey(sessionKey: string): void {
    for (const [wcId, set] of this.activeScreencasts) {
      if (set.delete(sessionKey) && set.size === 0) {
        this.activeScreencasts.delete(wcId);
      }
    }
  }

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

  forward(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    return targetSessionId
      ? this.backend.sendCdp(webContentsId, method, params, targetSessionId)
      : this.backend.sendCdp(webContentsId, method, params);
  }

  subscribe(webContentsId: number, cb: (method: string, params: unknown) => void): () => void {
    return this.backend.onCdpEvent(webContentsId, cb);
  }

  executionContexts(webContentsId: number, targetSessionId?: string): BuiltinExecutionContext[] {
    return this.backend.getExecutionContexts?.(webContentsId, targetSessionId) ?? [];
  }

  listOopifTargets(webContentsId: number): BuiltinOopifTargetInfo[] {
    return this.backend.listOopifTargets?.(webContentsId) ?? [];
  }

  subscribeOopif(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void {
    return this.backend.onOopifEvent?.(webContentsId, cb) ?? (() => undefined);
  }

  capture(
    webContentsId: number,
    qualityOrOpts: number | { format?: 'png' | 'jpeg' | 'webp'; quality?: number; clip?: { x: number; y: number; width: number; height: number; scale?: number }; captureBeyondViewport?: boolean; fromSurface?: boolean },
  ): Promise<string> {
    return this.backend.captureJpeg(webContentsId, qualityOrOpts);
  }

  /** 启动 HTTP(/json/version) + WS(/cdp) 端点（127.0.0.1 随机端口；幂等）。 */
  async start(): Promise<number> {
    // stop 进行中：必须先等它收尾。否则 `this.http/this.port` 还是将死的那一套，
    // 这里会把「马上要被 close 的旧端口」当成启动结果返回（调用方拿着它连不上）。
    while (this.stopping) await this.stopping.catch(() => undefined);
    if (this.http && this.port) return this.port;
    if (this.starting) return this.starting;
    const gen = this.lifecycle;
    const p = this.doStart(gen).finally(() => {
      if (this.starting === p) this.starting = undefined;
    });
    this.starting = p;
    return p;
  }

  private async doStart(gen: number): Promise<number> {
    /** 本代 server 是否已作废（stop 自增 lifecycle）或正在作废（stopping 已置位）。 */
    const stale = (): boolean => gen !== this.lifecycle || this.stopping !== undefined;
    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws) => {
      if (stale()) {
        // 升级与 connection 事件之间 stop 已经开始：**不得纳管**。纳管就等于把这条
        // 连接加进 stop 快照之外的 conns —— 没人 flush、没人 close，stop 返回后
        // 仍是一条活动连接（负例：stop 窗口新 WS）。
        try { ws.terminate(); } catch { /* 已断 */ }
        return;
      }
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
    const http = createServer((req, res) => {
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
    // 裸 TCP 连接全量纳管：stop 收尾时统一销毁，杜绝「未完成升级 / 未纳管」的残留。
    http.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    http.on('upgrade', (req, socket, head) => {
      // stop 窗口内（或本代 server 已作废）一律拒收：先关闸再 flush，顺序不可换。
      if (stale()) {
        socket.destroy();
        return;
      }
      if (!(req.url ?? '').startsWith('/cdp')) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        // handleUpgrade 与 connection 回调之间仍可能被 stop 追上：再过一道闸。
        if (stale()) {
          try { ws.terminate(); } catch { /* 已断 */ }
          return;
        }
        wss.emit('connection', ws, req);
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(0, '127.0.0.1', () => resolve());
      });
    } catch (err) {
      wss.close();
      http.close();
      throw err;
    }
    if (gen !== this.lifecycle) {
      // stop() 已在 listen 期间发生：关闭刚建好的端点，**不写 this.***（防复活）。
      wss.close();
      await withTimeout(new Promise<void>((r) => http.close(() => r())), 1_000, 'bridge start aborted')
        .catch(() => undefined);
      throw new Error('BuiltinCdpBridge start aborted: bridge stopped during startup');
    }
    const address = http.address();
    this.http = http;
    this.wss = wss;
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

  /**
   * 关停（幂等）。顺序不可换（P1 实测）：
   * **入口同步进入 stopping（先拒新连接）** → `lifecycle++`（防在途 start 复活）→
   * 逐连接 flush 终态帧 → close(1001) + 等对端 close（≤250ms，超时 terminate 兜底）→
   * 销毁残留裸 socket → wss.close() → http.close（≤1s 回调）。
   * 反过来先 terminate 会把自己刚 flush 的帧打掉；只 `wss.close()+http.close()` 在
   * 有活跃客户端时永不回调（1500ms 实测）；而「先 flush 后关闸」会让关停窗口里新接进来
   * 的 WS 落在连接快照之外 —— stop 返回后它仍活着（负例：stop 窗口新 WS）。
   */
  async stop(): Promise<void> {
    // 并发 stop 共用同一次收尾（第二个调用者等第一个落定，不重复拆两遍）。
    if (this.stopping) return this.stopping;
    this.lifecycle++;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // **同步置位**：从这一行起升级/连接一律拒收，之后才开始 flush（顺序不可换）。
    this.stopping = gate;
    try {
      await this.doStop();
    } finally {
      this.stopping = undefined;
      release();
    }
  }

  private async doStop(): Promise<void> {
    // 1) flush 当前连接：终态帧必须早于 close 写出（sendable 仍为真）。
    const conns = [...this.conns];
    this.conns.clear();
    this.known.clear();
    for (const conn of conns) conn.flushPending(ERR_DISPOSED);
    // 2) close(1001) + 等对端 close（≤250ms，超时 terminate 兜底）。
    await Promise.all(conns.map((c) => c.closeAfterFlush()));
    // 3) 兜底：关停窗口内被纳入 / close 事件迟到的连接就地收口，conns 必须清空。
    for (const conn of [...this.conns]) conn.dispose();
    this.conns.clear();
    // 4) 兜底：销毁残留 TCP（含只完成 TCP 连接、升级被拒的裸 socket）——
    //    「stop 返回即无活动残留」不依赖 wss 是否认得这条连接。
    for (const socket of [...this.sockets]) {
      try { socket.destroy(); } catch { /* 已断 */ }
    }
    this.sockets.clear();
    const wss = this.wss;
    this.wss = undefined;
    const http = this.http;
    this.http = undefined;
    this.port = 0;
    wss?.close();
    if (http) {
      await withTimeout(new Promise<void>((r) => http.close(() => r())), 1_000, 'bridge http close timeout')
        .catch(() => undefined);
    }
    // 在途 start 自己收口（gen 不符 → 关闭刚建端点并抛错）；这里等它落定，避免 stop
    // 返回后仍有监听套接字存活（「结束后桥不复活」的判据是 listeningPort 恒 0）。
    const starting = this.starting;
    if (starting) await starting.catch(() => undefined);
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

function oopifTargetInfoOf(t: BuiltinOopifTargetInfo): Record<string, unknown> {
  return {
    targetId: t.targetId,
    type: 'iframe',
    title: t.title,
    url: t.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: t.browserContextId || 'builtin',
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

function captureErrorCode(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = STRUCTURED_CAPTURE_ERROR_RE.exec(msg);
  return m && SAFE_CAPTURE_ERROR_CODES.has(m[0]) ? m[0] : undefined;
}

function parseCaptureClip(raw: unknown): { x: number; y: number; width: number; height: number; scale?: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(L('INVALID_CLIP: clip 必须为对象', 'INVALID_CLIP: clip must be an object'));
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== 'number' || typeof r.y !== 'number' || typeof r.width !== 'number' || typeof r.height !== 'number') {
    throw new Error(L('INVALID_CLIP: clip 缺少数值坐标或宽高', 'INVALID_CLIP: clip is missing numeric coordinates or width/height'));
  }
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
    throw new Error(L('INVALID_CLIP: clip 坐标须有限且宽高大于 0', 'INVALID_CLIP: clip coordinates must be finite with positive width/height'));
  }
  if (r.scale !== undefined && (typeof r.scale !== 'number' || !Number.isFinite(r.scale) || r.scale <= 0)) {
    throw new Error(L('INVALID_CLIP: clip.scale 必须为正数', 'INVALID_CLIP: clip.scale must be positive'));
  }
  return {
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    ...(typeof r.scale === 'number' ? { scale: r.scale } : {}),
  };
}
