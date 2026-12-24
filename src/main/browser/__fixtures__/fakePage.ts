/**
 * 共享 Page 替身（契约 204）—— BrowserService 各测试文件的手抄 fake 收敛于此。
 *
 * 为什么需要它（S0c）：`BrowserService{,.Everyday,.Builtin,.CdpApp,.Sessions}.test.ts`
 * 曾各自手抄一份 FakePage（4 个类 + 1 组内联写动作页）。手抄件彼此**已经漂移**：
 * 一份 `goto` 更新 `currentUrl`、另一份只记录；一份 `evaluate` 恒 `true`、另一份
 * 恒 `undefined`；一份有 `click(selector, opts)` 记录、另一份没有。收敛成一份后，
 * **默认返回值逐个对齐原手抄件**（下表），差异一律走 `options` 显式声明，不靠隐式默认。
 *
 * | 原手抄件 | goto | evaluate 默认 | context() | click 记录 |
 * |---|---|---|---|---|
 * | Everyday | 只记录（不改 currentUrl） | `undefined` | 无 | 有（不记录） |
 * | Builtin  | 只记录 | `true`（isPageOperational 探测） | 无 | 有（记录 selector/options） |
 * | Sessions | 记录 + 更新 currentUrl | `undefined` | 有 | 有（不记录） |
 * | CdpApp   | 记录 + 更新 currentUrl | `undefined` | 有 | 无 |
 * | BrowserService（写动作 settle / 快照降级） | 只记录 | 由用例注入 | 由用例注入 | 无 |
 *
 * parity（契约 204）：`AssertAssignable<FakePage, PageParitySurface>` 是**编译期**
 * 断言 —— 真实 `Page` 的公开面（spec §7.2 列表）少一个成员 typecheck 就红；
 * `context()` 与 CDP 会话另有各自的窄接口断言（见文件末尾），`browserFakePage.parity.test.ts`
 * 则用**真实消费面扫描**（`src/main/browser` + `src/main/webbrowser` 全部产品 ts，TS
 * 类型检查器判定接收者是不是 `Page`）补齐 Pick 列表之外的方法，并配反例自检。
 * 三道守卫互相兜底：任何一道被删/被削弱，另两道仍会红。
 *
 * 测试专用：`__fixtures__/**` 被 arch-budget / coverage 排除；无任何产品代码 import
 * 本文件（只 import type 也不行 —— 它只被 *.test.ts 引用），不进生产 bundle。
 */

import type { CDPSession, Frame, Locator, Page } from 'playwright-core';

// ------------------------------------------------------------ 归属上下文 / CDP

/** 真实 CDP 协议方法名 = `CDPSession.send` 的第一个参数类型（`keyof CommandParameters`）。
 *  罐装方法名必须全部落在这个联合内：拼错一个字母 → 编译期 TS2344（见
 *  `CannedCdpMethodParity`），否则 `default: {}` 分支会把「方法名打错」静默变成
 *  「罐装数据为空」，用例照样绿。 */
export type CdpCommandName = Parameters<CDPSession['send']>[0];

/**
 * 产品代码实际消费的**窄 CDP 会话面**（契约 204）：`send` / `detach` / `on` / `off` / `once`。
 *
 * 两侧各有一条编译期守卫：
 * - `RealCdpParity`：真实 `CDPSession` 必须可赋值给本面 —— 替身声明的方法/签名在真实
 *   会话上确实存在（`browserScreencast.ts` 的 `cdp.on('Page.screencastFrame')` 就是靠它）。
 * - `FakeCdpSessionParity`：共享罐装会话必须可赋值给本面 —— 替身不许缺成员。
 *
 * `send` 的返回值刻意放宽到 `unknown`：真实签名是 200+ 协议方法的泛型映射
 * （`CommandReturnValues[T]`），逐一对齐没有收益，替身只回罐装数据。
 */
export type CdpSessionParity = Pick<CDPSession, 'on' | 'off' | 'once' | 'detach'> & {
  send(method: CdpCommandName, params?: unknown): Promise<unknown>;
};

/**
 * 页面级 CDP 会话替身的**兼容窄面**（只有 send/detach）。
 *
 * 为什么停在两层：`BrowserServiceCdpApp.test.ts` / `BrowserServiceConn.test.ts` 里的手写
 * harness 只实现 `send`/`detach`，并把它们的 context 直接赋给 `FakePage.ctx`；本文件若把
 * `FakeContext.newCDPSession` 的返回类型抬到 `FakeCdpSession`（含 on/off/once），那些文件
 * 会因「缺成员」而 typecheck 红。事件面由工厂的真实返回类型 `FakeCdpSession` 单独守住，
 * 运行期由 `browserFakePage.parity.test.ts` 断言「工厂产物 on/off/once 真的可用」。
 */
export interface FakeCdp {
  send: (method: string, params?: unknown) => Promise<unknown>;
  detach: () => Promise<void>;
  /** detach 次数。共享工厂（`fakeCdpSession`）**必填**，见 `FakeCdpSession`；
   *  此处可选只是给「手写 harness 只实现 send/detach」留兼容位（可选成员不参与赋值约束）。 */
  readonly detachCalls?: number;
}

/**
 * `page.context()` 的最小面：产品代码只用它 `newCDPSession`（`getPageCdp` /
 * `browserScreencast`）。测试侧的 ctx 可以更宽（pages/newPage/on/off），结构上照样可赋值。
 *
 * `PageContextParity<P, S>` 是这条返回形状的**显式窄接口**：真实 `Page.context()` 与
 * 替身 `FakePage.context()` 各自对它做编译期 assignability 断言（见文件末尾
 * `RealPageContextParity` / `FakePageContextParity`），页面参数 `P` 由两侧各自代入。
 */
export interface FakeContext {
  newCDPSession: (page: FakePage) => FakeCdp | Promise<FakeCdp>;
}

/** 上下文窄面：newCDPSession(page) → 窄 CDP 会话（同步或 Promise 均可，与真实一致）。 */
export type PageContextParity<P, S> = {
  newCDPSession(page: P): S | Promise<S>;
};

/**
 * 罐装 CDP 会话：每个页面一个 tag —— loaderId=`L-<tag>`、可访问名=`<tag>-btn`、
 * objectId=`obj-<tag>`、targetId=`<tag>`。两页产生的 uid 键天然不同，便于断言
 * 分桶互不串扰（原 Sessions/CdpApp 两份 fakeCdp + Builtin 的 fakeCdpFor 合体）。
 *
 * 方法面取三份原手抄件的并集：AX 树/DOM/FrameTree 是快照链路，captureScreenshot
 * 是离屏兜底，DOM.resolveNode 是 uid 回指，Target.getTargetInfo 是内置宿主
 * 「targetId → Page」映射。未列出的方法回 `{}`（与原手抄件的 default 分支一致）。
 *
 * 事件面（契约 204 补齐）：`on/off/once` 与真实 `CDPSession` 同窄面（EventEmitter 链式，
 * 运行期返回本实例、类型面返回 `CDPSession`，与 `FakePage.on` 同一手法），`emit` 供用例
 * 推 CDP 事件（如 `Page.screencastFrame`）。`detachCalls` 让「断开必须发生」可断言 ——
 * 原手抄件里 `detach: async () => {}` 只能证明「没抛错」，证明不了「真的断了」。
 */
export class FakeCdpSession implements CdpSessionParity {
  /** detach 调用次数（`pageRuntime` / `browserScreencast` 的释放断言用）。 */
  detachCalls = 0;

  private readonly handlers = new Map<string, Set<(...args: any[]) => void>>();

  constructor(readonly tag: string) {}

  async send(method: string, params?: unknown): Promise<unknown> {
    switch (method) {
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            {
              nodeId: '1',
              role: { value: 'RootWebArea' },
              name: { value: '' },
              childIds: ['2'],
              backendDOMNodeId: 10,
            },
            {
              nodeId: '2',
              role: { value: 'button' },
              name: { value: `${this.tag}-btn` },
              backendDOMNodeId: 11,
            },
          ],
        };
      case 'DOM.getDocument':
        return {
          root: {
            nodeName: '#document',
            backendNodeId: 1,
            frameId: 'F1',
            children: [
              {
                nodeName: 'HTML',
                backendNodeId: 10,
                children: [{ nodeName: 'BUTTON', backendNodeId: 11 }],
              },
            ],
          },
        };
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'F1', loaderId: `L-${this.tag}` } } };
      case 'Page.captureScreenshot':
        // captureJpeg 离屏兜底通道（fromSurface:false）。
        return { data: Buffer.from('cdp-jpeg-bytes').toString('base64') };
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${this.tag}` } };
      case 'Runtime.callFunctionOn': {
        const decl = String((params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '');
        if (decl.includes('cs-uid-fp')) {
          return {
            result: {
              value: {
                kind: 'cs-uid-fp',
                connected: true,
                tagName: 'button',
                role: 'button',
                name: `${this.tag}-btn`,
              },
            },
          };
        }
        return {};
      }
      case 'Target.getTargetInfo':
        return { targetInfo: { targetId: this.tag } };
      default:
        return {};
    }
  }

  async detach(): Promise<void> {
    this.detachCalls++;
    // 真实 CDPSession 在 detach 时派发 close（types.d.ts「Emitted when the session is
    // closed, either because the target was closed or session.detach() was called」）。
    // 照抄这条以免用例对「断开」的观察面比真实更窄。
    this.emit('close', this);
  }

  on(event: string, listener: (...args: any[]) => void): CDPSession {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(listener);
    return this as unknown as CDPSession;
  }

  once(event: string, listener: (...args: any[]) => void): CDPSession {
    const wrap = (...args: any[]): void => {
      this.off(event, wrap);
      listener(...args);
    };
    return this.on(event, wrap);
  }

  off(event: string, listener?: (...args: any[]) => void): CDPSession {
    if (!listener) {
      this.handlers.delete(event);
      return this as unknown as CDPSession;
    }
    this.handlers.get(event)?.delete(listener);
    return this as unknown as CDPSession;
  }

  /** 监听数（真实 CDPSession 类型面未声明，运行期 EventEmitter 有）：摘除断言用。 */
  listenerCount(event: string): number {
    return this.handlers.get(event)?.size ?? 0;
  }

  /** 推一个 CDP 事件（用例侧入口，如 screencast 帧）。 */
  emit(event: string, ...args: unknown[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const listener of [...set]) listener(...args);
  }
}

/** 共享工厂：`fakeCdpSession(page)` → 按 tag 罐装的会话（返回类型即完整事件面）。 */
export function fakeCdpSession(page: { tag: string }): FakeCdpSession {
  return new FakeCdpSession(page.tag);
}

// ------------------------------------------------------------ 对话框

/** 罐装 dialog：记录调用次数，供「只记 type / 不读 message / dismiss 恰好一次」类断言。 */
export class FakeDialog {
  typeCalls = 0;
  messageCalls = 0;
  acceptCalls = 0;
  dismissCalls = 0;
  readonly acceptedTexts: Array<string | undefined> = [];

  constructor(
    private readonly dialogType: string,
    private readonly dialogMessage: string,
    private readonly ownerPage?: Page,
  ) {}

  type(): string {
    this.typeCalls++;
    return this.dialogType;
  }

  message(): string {
    this.messageCalls++;
    return this.dialogMessage;
  }

  page(): Page | null {
    return this.ownerPage ?? null;
  }

  async accept(promptText?: string): Promise<void> {
    this.acceptCalls++;
    this.acceptedTexts.push(promptText);
  }

  async dismiss(): Promise<void> {
    this.dismissCalls++;
  }
}

// ------------------------------------------------------------ 页面

/** goto 语义：原手抄件的两种默认 + 「永不 settle」（LostLifecyclePage）。 */
export type FakeGotoMode =
  /** 只记录 URL，不改 currentUrl（原 Everyday / Builtin 语义）。 */
  | 'record'
  /** 记录并更新 currentUrl（原 Sessions / CdpApp 语义）。 */
  | 'navigate'
  /** 记录后永不 settle（模拟内置宿主跨域重定向链丢 Page.lifecycleEvent）。 */
  | 'hang';

/** 鼠标面：产品代码按真实签名调用，替身不模拟坐标。 */
export interface FakeMouse {
  click: (...args: unknown[]) => Promise<void>;
  dblclick: (...args: unknown[]) => Promise<void>;
  down: (...args: unknown[]) => Promise<void>;
  up: (...args: unknown[]) => Promise<void>;
  move: (...args: unknown[]) => Promise<void>;
  wheel: (...args: unknown[]) => Promise<void>;
}

/** 键盘面：press 记录按键，insertText 吞掉（原手抄件同为 no-op）。 */
export interface FakeKeyboard {
  press: (key: string) => Promise<void>;
  insertText: (text: string) => Promise<void>;
}

export interface FakePageOptions {
  /** 初始 URL（默认 `about:blank`）。 */
  url?: string;
  /** goto 语义（默认 `record`）。 */
  goto?: FakeGotoMode;
  /** evaluate 实现（默认恒 `undefined`；Builtin 页传 `() => true`）。 */
  evaluate?: (pageFunction?: unknown, arg?: unknown) => unknown | Promise<unknown>;
  /** title 覆盖（默认 `` `${tag}-title` ``）。 */
  title?: string;
  /** getByText 的页面文本（默认空串，负例会在 scroll 时 reject）。 */
  text?: string;
  /** 归属上下文（默认 undefined：不挂 CDP 的页面）。 */
  context?: FakeContext;
}

export class FakePage {
  /** 页面标识：派生 title 与 CDP 罐装键。 */
  readonly tag: string;
  /** 内置宿主用例惯用名：桥 targetId 与 tag 是**同一标识**（CDP 罐装按它派生）。 */
  readonly targetId: string;
  currentUrl: string;
  closed = false;
  readonly gotoCalls: string[] = [];
  closeCalls = 0;
  /** evaluate 调用记录（等价原 vi.fn 的 `.mock.calls`，且不让夹具依赖 vitest）。 */
  readonly evaluateCalls: Array<{ pageFunction: unknown; arg?: unknown }> = [];
  /** keyboard.press 调用记录。 */
  readonly pressCalls: string[] = [];
  /** click(selector, options) 调用记录（Builtin 的 force 断言用）。 */
  readonly clickCalls: Array<{ selector?: string; options?: { button?: 'left' | 'right' | 'middle'; force?: boolean; timeout?: number; clickCount?: number } }> = [];
  /** dblclick(selector, options) 调用记录。 */
  readonly dblclickCalls: Array<{ selector?: string; options?: { force?: boolean; timeout?: number } }> = [];
  /** setInputFiles 调用记录（S5 上传准入用例用）。 */
  readonly uploadCalls: Array<{ selector?: string; files?: unknown }> = [];
  /** scroll_to_text 正反例共享记录；未命中也记录尝试后 reject。 */
  readonly scrollToTextCalls: Array<{ text: string; exact?: boolean }> = [];
  readonly routeCalls: Array<{ url: Parameters<Page['route']>[0]; handler: Parameters<Page['route']>[1] }> = [];
  readonly unrouteCalls: Array<{ url: Parameters<Page['unroute']>[0]; handler?: Parameters<Page['unroute']>[1] }> = [];
  /** 仍在页面上的路由（unroute 按目标+handler 引用精确移除，与真实 Playwright 同口径）。 */
  readonly liveRoutes: Array<{ url: Parameters<Page['route']>[0]; handler: Parameters<Page['route']>[1] }> = [];
  /** 归属上下文（Sessions / CdpApp 在 newPage 时回填）。 */
  ctx: FakeContext | undefined;

  // 形参在**类型**上声明、实现里省略：产品代码按真实签名调用（mouse.click(x,y)、
  // keyboard.press(key)），替身不关心坐标，省略形参既满足调用面也不产生未用变量。
  readonly mouse: FakeMouse = {
    click: async () => {},
    dblclick: async () => {},
    down: async () => {},
    up: async () => {},
    move: async () => {},
    wheel: async () => {},
  };
  readonly keyboard: FakeKeyboard = {
    press: async (key) => {
      this.pressCalls.push(key);
    },
    insertText: async () => {},
  };

  private readonly titleText: string;
  private readonly bodyText: string;
  private readonly gotoMode: FakeGotoMode;
  private readonly evaluateImpl: (pageFunction?: unknown, arg?: unknown) => unknown | Promise<unknown>;
  private readonly handlers = new Map<string, Set<(...args: any[]) => void>>();
  /** 主 frame：稳定引用（S2 的「仅主 frame 导航」判据靠 `frame === page.mainFrame()`）。 */
  private readonly mainFrameRef: Frame;

  constructor(tag = 'P', options: FakePageOptions = {}) {
    this.tag = tag;
    this.targetId = tag;
    this.currentUrl = options.url ?? 'about:blank';
    this.titleText = options.title ?? `${tag}-title`;
    this.bodyText = options.text ?? '';
    this.gotoMode = options.goto ?? 'record';
    this.evaluateImpl = options.evaluate ?? ((): undefined => undefined);
    this.ctx = options.context;
    this.mainFrameRef = {
      url: () => this.currentUrl,
      parentFrame: () => null,
    } as unknown as Frame;
  }

  // ---------------------------------------------------------- 状态

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    return this.titleText;
  }

  context(): FakeContext | undefined {
    return this.ctx;
  }

  private readonly extraFrames: Frame[] = [];

  mainFrame(): Frame {
    return this.mainFrameRef;
  }

  frames(): Frame[] {
    return [this.mainFrameRef, ...this.extraFrames];
  }

  /** 测试辅助：挂载模拟子 iframe Frame（默认只含 mainFrame）。 */
  addChildFrame(frame: Frame): void {
    this.extraFrames.push(frame);
  }

  // ---------------------------------------------------------- 事件

  // 返回类型写成真实 `Page`（不是 `this`）：playwright 的 `on/off/once` 返回 `this`
  // = Page，替身若返回 `this` = FakePage，parity 断言会因「返回类型过窄」而红。
  // 运行期返回的就是本实例，类型面只是对齐 EventEmitter 链式语义。
  on(event: string, listener: (...args: any[]) => void): Page {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(listener);
    return this as unknown as Page;
  }

  once(event: string, listener: (...args: any[]) => void): Page {
    const wrap = (...args: any[]): void => {
      this.off(event, wrap);
      listener(...args);
    };
    return this.on(event, wrap);
  }

  off(event: string, listener?: (...args: any[]) => void): Page {
    if (!listener) {
      this.handlers.delete(event);
      return this as unknown as Page;
    }
    this.handlers.get(event)?.delete(listener);
    return this as unknown as Page;
  }

  /** 监听数（真实 Page 未在类型面声明，运行期 EventEmitter 有）：S2/S3 的
   *  「监听必摘除」断言用它，绝不靠「console.error 未被调用」这类恒真判据。 */
  listenerCount(event: string): number {
    return this.handlers.get(event)?.size ?? 0;
  }

  /** 测试辅助：派发自定义 Page 事件（console/pageerror/request/response/requestfailed）。 */
  emitTestEvent(event: string, ...args: unknown[]): void {
    this.emit(event, ...args);
  }

  private emit(event: string, ...args: unknown[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    // 快照后再派发：监听里 off 自己不能打乱本轮遍历。
    for (const listener of [...set]) listener(...args);
  }

  /** 模拟用户手关标签页（不经 page.close）。 */
  emitClose(): void {
    this.closed = true;
    this.emit('close', this);
  }

  /** 模拟渲染进程 crash；真实 Page 此时不一定已经 closed。 */
  emitCrash(): void {
    this.emit('crash', this);
  }

  /** 主 frame 导航（默认帧即 mainFrame()；传 frame 可模拟子 frame）。 */
  emitNavigate(url?: string, frame: Frame = this.mainFrameRef): void {
    if (url !== undefined) this.currentUrl = url;
    this.emit('framenavigated', frame);
  }

  /** window.open / target=_blank 弹出页（返回新页，便于断言「只绑第一个」）。 */
  emitPopup(popup: FakePage = new FakePage(`${this.tag}-popup`)): FakePage {
    this.emit('popup', popup);
    return popup;
  }

  /** javascript dialog（alert/confirm/prompt/beforeunload）。 */
  emitDialog(type = 'alert', message = ''): FakeDialog {
    const dialog = new FakeDialog(type, message, this as unknown as Page);
    this.emit('dialog', dialog);
    return dialog;
  }

  /** filechooser 事件模拟（触发点击上传按钮后选择器回调）。 */
  emitFileChooser(setFilesImpl: (files: unknown) => Promise<void>): void {
    this.emit('filechooser', {
      element: () => ({}) as unknown,
      isMultiple: () => false,
      page: () => this as unknown as Page,
      setFiles: setFilesImpl,
    });
  }

  waitForEvent: Page['waitForEvent'] = ((
    event: string,
    optionsOrPredicate?: { predicate?: (arg: any) => boolean | Promise<boolean>; timeout?: number; signal?: AbortSignal } | ((arg: any) => boolean | Promise<boolean>),
  ): Promise<any> => {
    const opts = typeof optionsOrPredicate === 'function'
      ? { predicate: optionsOrPredicate }
      : (optionsOrPredicate ?? {});
    const timeoutMs = typeof opts.timeout === 'number' ? opts.timeout : 30_000;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.off(event, listener);
      };
      const listener = async (arg: any): Promise<void> => {
        try {
          if (opts.predicate && !(await opts.predicate(arg))) return;
          cleanup();
          resolve(arg);
        } catch (err) {
          cleanup();
          reject(err);
        }
      };
      this.on(event, listener);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Timeout waiting for event "${event}"`));
        }, timeoutMs);
      }
    });
  }) as Page['waitForEvent'];

  // ---------------------------------------------------------- 动作

  async goto(url: string): Promise<void> {
    this.gotoCalls.push(url);
    if (this.gotoMode === 'navigate') this.currentUrl = url;
    if (this.gotoMode === 'hang') await new Promise<void>(() => {});
  }

  route: Page['route'] = async (url, handler) => {
    this.routeCalls.push({ url, handler });
    this.liveRoutes.push({ url, handler });
    return {
      dispose: async () => {
        await this.unroute(url, handler);
      },
      [Symbol.asyncDispose]: async () => {
        await this.unroute(url, handler);
      },
    };
  };

  unroute: Page['unroute'] = async (url, handler) => {
    this.unrouteCalls.push({ url, handler });
    const index = this.liveRoutes.findIndex(
      (entry) => entry.url === url && (handler === undefined || entry.handler === handler),
    );
    if (index >= 0) this.liveRoutes.splice(index, 1);
  };

  /**
   * 派发一次页面请求到最近注册的存活 handler（等价真实 Playwright 的后注册先派发）。
   *
   * parity 边界（契约 204）：真实 `page.unroute` 移除当前 interceptor 时会把在途
   * request 直接 `continue` 放行到网络；本替身不模拟这条（要模拟得让 fakeRoute 与
   * Page 共享在途表）。因此「清理时在途请求不双发」不靠替身语义验证，而是靠
   * dispatcher 的 `runtime.inFlight` + drain 断言（见 mockTools.test.ts H 段）。
   */
  async dispatchRoute(route: Parameters<Parameters<Page['route']>[1]>[0]): Promise<void> {
    const entry = this.liveRoutes.at(-1);
    if (!entry) throw new Error("fakePage: 没有存活的路由 handler");
    await entry.handler(route, route.request());
  }

  /** 永不 settle：waitAfterAction 的监听窗口自然超时放行（原手抄件语义）。 */
  waitForNavigation(): Promise<never> {
    return new Promise<never>(() => {});
  }

  async waitForLoadState(): Promise<void> {}

  async waitForSelector(): Promise<null> {
    return null;
  }

  async waitForFunction(): Promise<undefined> {
    return undefined;
  }

  async goBack(): Promise<null> {
    return null;
  }

  async goForward(): Promise<null> {
    return null;
  }

  async reload(): Promise<void> {}

  async hover(): Promise<void> {}

  async setViewportSize(): Promise<void> {}

  bringToFrontCalls = 0;

  async bringToFront(): Promise<void> {
    this.bringToFrontCalls++;
  }

  viewportSize(): { width: number; height: number } {
    return { width: 1280, height: 800 };
  }

  async screenshot(): Promise<Buffer> {
    return Buffer.from('jpeg-bytes');
  }

  async evaluate(pageFunction?: any, arg?: any): Promise<any> {
    this.evaluateCalls.push({ pageFunction, arg });
    return await this.evaluateImpl(pageFunction, arg);
  }

  async click(selector?: string, options?: { button?: 'left' | 'right' | 'middle'; force?: boolean; timeout?: number; clickCount?: number }): Promise<void> {
    this.clickCalls.push({ selector, options });
  }

  async dblclick(selector?: string, options?: { force?: boolean; timeout?: number }): Promise<void> {
    this.dblclickCalls.push({ selector, options });
  }

  async fill(): Promise<void> {}

  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator {
    const matched = typeof text === 'string'
      ? options?.exact
        ? this.bodyText === text
        : this.bodyText.includes(text)
      : text.test(this.bodyText);
    return {
      first: () => ({
        scrollIntoViewIfNeeded: async () => {
          this.scrollToTextCalls.push({ text: String(text), exact: options?.exact });
          if (!matched)
            throw new Error(`getByText(${String(text)}) did not resolve to an element`);
        },
      }),
    } as unknown as Locator;
  }

  async $eval(): Promise<null> {
    return null;
  }

  async setInputFiles(selector?: string, files?: unknown): Promise<void> {
    this.uploadCalls.push({ selector, files });
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.emitClose();
  }
}

// ------------------------------------------------------------ parity 编译期断言

/**
 * 真实 `Page` 的公开面（spec §7.2 列表）：
 * `on` / `off` / `once` / `mainFrame` / `waitForLoadState` / `isClosed` /
 * `evaluate` / `url` / `title` / `close` / `setInputFiles` / `getByText` /
 * `route` / `unroute`。
 *
 * 这是**手维护**的 Pick 面（类型级强断言，签名也必须兼容真实声明）；`goto` /
 * `screenshot` / `viewportSize` / `waitForSelector` / `mouse` / `keyboard` / `context` 等
 * 不在内，它们由 parity 测试里的**真实消费面扫描**覆盖（从产品源码抽，见契约 204）。
 * 两者互补：Pick 守住「签名不许漂」，扫描守住「新增消费面不许漏」。
 *
 * **`listenerCount` 不在内**：playwright-core 1.62.1 的 `Page` 接口
 * （`node_modules/playwright-core/types/types.d.ts:84` 起，Page 接口体到 `Frame`
 * 之前）**未声明** listenerCount（该文件全量 grep 命中 0 次），它是运行期
 * EventEmitter 成员。故 `Pick<Page, 'listenerCount'>` 会直接编译失败 —— 本夹具
 * 仍实现 listenerCount（泄漏断言需要），但 parity 面按真实类型声明取。
 */
export type PageParitySurface = Pick<
  Page,
  | 'on'
  | 'off'
  | 'once'
  | 'mainFrame'
  | 'frames'
  | 'waitForLoadState'
  | 'isClosed'
  | 'evaluate'
  | 'url'
  | 'title'
  | 'close'
  | 'dblclick'
  | 'setInputFiles'
  | 'getByText'
  | 'route'
  | 'unroute'
  | 'waitForEvent'
>;

type AssertAssignable<T extends U, U> = T;

/** 编译期守卫：FakePage 缺 Page 公开面任一成员 → 本别名报错（typecheck 红）。 */
export type FakePageParity = AssertAssignable<FakePage, PageParitySurface>;

/**
 * `context()` 为什么不进上面那条 Pick：真实 `Page.context()` 返回**全宽** `BrowserContext`
 * （pages/newPage/route/cookies/… 几十个成员），替身只实现产品代码实际消费的
 * `newCDPSession` 一条路径。硬塞 `Pick<Page, 'context'>` 只会逼替身去假装整个 BrowserContext
 * （假实现越宽，越容易在没人用的成员上假装正确）。改成两侧各代入页面参数的窄接口断言：
 *
 * - `RealPageContextParity`：真实 `Page` 可赋值给 `{ context(): PageContextParity<Page, 窄CDP面> }`
 *   —— 证明「真实 context().newCDPSession(page) 返回的正是这条窄面」；
 * - `FakePageContextParity`：替身 `FakePage` 可赋值给同一形状（页面参数换成 `FakePage`、
 *   会话面用兼容窄面 `FakeCdp`）—— 证明替身没把 `context()` 写成别的返回形状。
 *
 * 事件面（on/off/once）为何不并进 `FakePageContextParity`：手写 harness 只实现 send/detach
 * （见 `FakeCdp` 注释），事件面由 `FakeCdpSessionParity` 单独守 + 运行期用例兜住。
 */
export type RealPageContextParity = AssertAssignable<
  Page,
  { context(): PageContextParity<Page, CdpSessionParity> }
>;

export type FakePageContextParity = AssertAssignable<
  FakePage,
  { context(): PageContextParity<FakePage, FakeCdp> | undefined }
>;

/** 罐装 CDP 方法名（`FakeCdpSession.send` 的 switch 分支）必须都是真实协议命令。 */
export type CannedCdpMethod =
  | 'Accessibility.getFullAXTree'
  | 'DOM.getDocument'
  | 'Page.getFrameTree'
  | 'Page.captureScreenshot'
  | 'DOM.resolveNode'
  | 'Runtime.callFunctionOn'
  | 'Target.getTargetInfo';

/** 编译期守卫：罐装方法名拼错 / 上游协议改名 → 本别名报错（typecheck 红）。 */
export type CannedCdpMethodParity = AssertAssignable<CannedCdpMethod, CdpCommandName>;

/** 编译期守卫：真实 `CDPSession` 满足窄会话面（替身声明的方法在真实会话上确实存在）。 */
export type RealCdpParity = AssertAssignable<CDPSession, CdpSessionParity>;

/** 编译期守卫：共享罐装会话满足同一窄会话面（on/off/once/detach 一个不缺）。 */
export type FakeCdpSessionParity = AssertAssignable<FakeCdpSession, CdpSessionParity>;
