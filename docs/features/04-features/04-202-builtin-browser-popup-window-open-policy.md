# 4.202 内置浏览器弹出页（popup / window.open / target=_blank）完整支持与纯决策分流

> 2026-09-13 补充成文：内置浏览器（`WebBrowserService`）全面补齐 `window.open` 与 `target="_blank"` 弹出页的完整生命周期支持，通过纯函数决策模块 `windowOpenPolicy.ts` 解耦决策与副作用，放行真实原生客窗承载 `about:blank`/`blob:`/`data:` 与带尺寸对话框，外链弹窗默认转应用内新标签页，并经 `did-create-window` 实现全生命周期纳管与防孤儿。

- **模块位置**：
  - 纯函数决策策略：`src/main/webbrowser/windowOpenPolicy.ts`
  - 策略单元测试：`src/main/webbrowser/windowOpenPolicy.test.ts`
  - 服务与执行层：`src/main/webbrowser/WebBrowserService.ts`
- **关联模块**：[4.40 内置浏览器面板](04-40-builtin-browser-panel.md) · [4.113 桌面端网页外链点击与内置浏览器修饰键分流契约](../04-features/04-113-desktop-web-external-link-click-modifiers.md) · [设计方案文档](../../内置浏览器与页面批注方案.md)

---

## 1. 业务背景与问题根因

在 Web 开发调试与日常浏览场景中，前端页面频繁使用 `window.open()` 与 `target="_blank"` 实现新窗口/新标签页交互。内置浏览器此前采用硬编码的简单三分类拦截机制（SSO 放行 520×720 原生小窗 / 同源转新标签页 / 其余 `shell.openExternal` 强行抛给操作系统默认浏览器），在真实业务中暴露出一系列功能设计遗漏与阻断性体验缺陷：

1. **`about:blank` / 空 URL / `blob:` / `data:` 弹窗静默失效**：
   - 前端经典的报表导出、票据打印、动态凭证预览等业务场景普遍采用「`const win = window.open('')` 开空窗 $\to$ 异步计算数据 $\to$ `win.document.write(...)` 写入内容」的设计模式；
   - 此前旧逻辑通过 `normalizeNavUrl` 解析 URL，由于 `about:blank`、`blob:` 与 `data:` 无法解析为标准 HTTP(S) 地址返回 `null`，全部被无脑落入 `shell.openExternal()`；而操作系统外部浏览器无法访问当前 Electron 渲染进程的内存对象或 blob 数据，导致弹窗静默卡死或报错白屏。
2. **`setWindowOpenHandler` 拦截导致前端脚本获取 `window.open` 句柄为 `null`**：
   - 当 Electron 的 `setWindowOpenHandler` 返回 `{ action: 'deny' }` 并试图在后台创建新标签页时，Chromium 原生安全机制会强制使页面端 `window.open()` 返回 `null`；
   - 依赖该句柄进行跨窗口通信（`postMessage`）、父子窗口双向数据同步、轮询探测窗口关闭（`win.closed`）的复杂前端业务逻辑瞬间瘫痪。
3. **对话框式弹窗（带窗口尺寸）被暴力压扁为普通标签页**：
   - 页面指定了 `width=800,height=600` 等尺寸特征的独立交互对话框（如取色器、权限配置器、独立数据选择器），此前被粗暴转为内置浏览器面板里的普通长条标签页，破坏了前端页面的窗口空间排版与交互心智。
4. **外链弹窗强行弹出系统外部浏览器打断工作流**：
   - 在内置浏览器中点击页面上的文档链接、第三方网址等外链时，此前一律被踢出 CyberSlots 桌面客户端交由系统默认 Chrome/Edge 打开，打断了用户在客户端内对照代码与页面的黄金动线。
5. **表单 `target="_blank"` POST 请求体丢失**：
   - 前端表单以 POST 方式提交并开新窗时（带 `details.postBody`），若通过 `action: 'deny'` 并在新标签页执行 `loadURL(url)`，会导致原始 POST 请求体彻底丢失，服务端接收到空 GET 请求报错。
6. **SSO 原生小窗缺乏生命周期管理与防孤儿机制**：
   - 原有 SSO 分支放行原生小窗后，主进程缺乏跟踪集合，当所属会话或标签页销毁（`destroyGroup`）时，残留的弹窗变成脱离主进程管理的孤儿窗口。

---

## 2. 核心设计与实现架构

为彻底解决上述问题，系统进行了「纯函数决策层 + 执行与生命周期管理层」两层重构，将 `window.open` 与 `target="_blank"` 交互收敛为严密的状态机闭环。

### 2.1 纯函数决策模块（`windowOpenPolicy.ts`）

将决策逻辑从 Electron API 中彻底剥离，输入窗口特征、URL、 opener 信息与容量状态，输出精确的动作决策：

```ts
export interface WindowOpenInput {
  url: string;            // HandlerDetails.url（Chromium 已 resolve；window.open('') 归一为 about:blank）
  features: string;       // window.open 的 features 字符串（如 width=600,height=400,popup）
  disposition: string;    // 'default' | 'foreground-tab' | 'background-tab' | 'new-window' | 'other'
  hasPostBody: boolean;   // details.postBody != null（表单 target=_blank 的 POST）
  openerUrl: string;      // wc.getURL()，用于同源比对
  root: string;           // 会话绑定的工作区根目录
  rules: WebOwnershipRule[]; // 用户配置的 URL 归属规则表
  tabFull: boolean;       // 标签页是否已达上限（默认 8）
  popupFull: boolean;     // 组内客窗是否已达上限（POPUP_LIMIT = 4）
}

export type WindowOpenDecision =
  | { kind: 'allow-popup'; width: number; height: number; x?: number; y?: number; sso: boolean }
  | { kind: 'new-tab'; target: string }
  | { kind: 'navigate-current'; target: string }
  | { kind: 'open-external'; url: string }
  | { kind: 'deny'; reason: string };
```

#### 决策优先级表（按序严格命中）

| 优先级 | 判定条件 | 动作决策 | 决策意图与设计考量 |
|:---|:---|:---|:---|
| 1 | `isBlankLike(url)`（空串 / `about:blank`） | `allow-popup`（1024×768 或继承 features） | 放行原生客窗，保障页面脚本取得有效 window 句柄，支持 `document.write` 模式 |
| 2 | `blob:` / `data:` 协议 | `allow-popup` | 内存资源只在当前进程上下文有效，无法迁移至独立标签页，必须客窗放行 |
| 3 | `hasPostBody === true` | `allow-popup` | 表单 POST 提交若转新标签页会丢失请求体，必须放行原生窗口以保留完整 POST 报文 |
| 4 | `javascript:` / `vbscript:` 伪协议 | `deny`（reason: script scheme） | 安全阻断，消除脚本注入隐患（历史上曾意外漏入 `openExternal`） |
| 5 | 无法规范化的外部协议（`mailto:` / `tel:` 等） | `open-external` | 网页环境无法处理的系统级协议，交操作系统默认关联应用接管 |
| 6 | SSO 特征词（`/auth\|sso\|login\|oauth\|saml\|cas/i` + 尺寸特征） | `allow-popup`（520×720 或指定尺寸） | OAuth / 第三方登录小窗放行，父窗口可通过 `win.closed` 监听登录完成 |
| 7 | `disposition === 'new-window'` 且（带尺寸特征或 `popup` 标记） | `allow-popup`（按指定尺寸） | 尊重前端页面显式声明的对话框意图，提供独立的浮动窗口体验 |
| 8 | 同源链接（`sameOrigin(openerUrl, target)`） | `tabFull ? navigate-current : new-tab` | 同应用内部跳转优先开应用内新标签页；标签页已满时回退在当前标签页导航 |
| 9 | 工程本地跨源（`classifyWebUrl === 'local'`） | `navigate-current` | 本地其他微服务/端口跳转，沿用当前标签页导航 |
| 10 | 工程外部 HTTP(S) 外链 | `tabFull ? open-external : new-tab` | **策略重大优化**：默认在应用内新开标签页打开，不跳出 CyberSlots；仅当标签页满时回退系统浏览器 |

- **安全护栏**：
  - `POPUP_LIMIT = 4`：每组同时存活的原生客窗上限设为 4 个，超出时返回 `{ kind: 'deny', reason: 'popup guest limit reached' }`，防止恶意网页脚本死循环刷屏造成内存耗尽。

---

### 2.2 真实客窗构建与配置安全（`WebBrowserService.ts`）

当决策为 `allow-popup` 时，`setWindowOpenHandler` 返回 `{ action: 'allow', overrideBrowserWindowOptions }`，由 `popupWindowOptions` 统一构建安全的窗口配置：

```ts
private popupWindowOptions(
  g: WebGroup,
  d: Extract<WindowOpenDecision, { kind: 'allow-popup' }>,
): BrowserWindowConstructorOptions {
  // 尺寸夹紧至当前屏幕工作区，防止窗口超出屏幕边界
  const currentScreen = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const maxW = currentScreen?.workArea?.width ?? 1920;
  const maxH = currentScreen?.workArea?.height ?? 1080;
  const width = Math.max(320, Math.min(d.width, maxW));
  const height = Math.max(240, Math.min(d.height, maxH));

  return {
    width, height,
    ...(d.x !== undefined ? { x: d.x } : {}),
    ...(d.y !== undefined ? { y: d.y } : {}),
    icon: appIconPath(),
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      session: this.sessionFor(g.partition), // 严格共享同一持久化分区与登录态
      sandbox: true,
      contextIsolation: true,
      preload: getPreloadPath('webview.cjs'), // 继承密码管理器等主进程扩展能力
    },
  };
}
```

---

### 2.3 客窗全生命周期管理（`did-create-window`）

通过监听 WebContents 的 `did-create-window` 事件，实现原生客窗的全生命周期深度纳管：

```ts
wc.on('did-create-window', (win) => this.trackGuestPopup(g, win));
```

1. **登记与防孤儿释放**：
   - `WebGroup` 结构体扩展 `popupGuests: Set<BrowserWindow>` 集合字段；
   - 客窗创建后即刻登记入组；客窗关闭（`win.on('closed')`）自动从集合摘除并释放引用；
   - 会话关闭或组销毁（`destroyGroup`）时，遍历关闭全部存活客窗，确保客户端退出或关闭会话时不残留任何孤儿窗口。
2. **弹窗递归控制**：
   - 对原生客窗自身的 `webContents` 递归挂载同一套 `setWindowOpenHandler`，弹窗内若再次触发 `window.open`，继续执行相同的策略矩阵。
3. **崩溃与异常监控**：
   - 监听客窗 `render-process-gone` 事件，异常崩溃时通过既有日志基础设施输出 `web.pop` 警告留痕，不影响主窗口与主标签页运行。

---

## 3. 研发与设计契约沉淀

本功能的设计原则与生命周期规则已提炼并写入根目录 `AGENTS.md`：

> **131. 内置浏览器弹出页与原生客窗策略决策及生命周期契约（强制）**：
> 内置浏览器 `window.open` 与 `target="_blank"` 必须由纯函数决策模块（`windowOpenPolicy.ts`）集中判定并严格分流：空白窗（`about:blank` / 空串）、进程内协议（`blob:` / `data:`）、带 `postBody` 表单、SSO 登录及带尺寸/popup 标记的对话框窗口必须放行真实原生客窗（BrowserWindow），由同 partition session、沙箱及独立窗口句柄承载以保真 `document.write`、`postMessage` 与尺寸心智，严禁粗暴压扁成标签页或静默拦截返回 null；同源与工程外部 HTTP(S) 外链弹窗默认在应用内开新标签页（标签超限时外链回退系统浏览器打开），严禁随意弹出桌面系统浏览器中断应用内工作流；原生客窗必须经 `did-create-window` 事件纳入 WebGroup 生命周期纳管（每组设上限 `POPUP_LIMIT = 4`、监听 `closed` 摘除、组销毁统一关闭防孤儿、嵌套弹窗递归同一策略），严禁裸放行失控。

---

## 4. 测试与全链路验证

1. **纯函数决策专项单元测试全覆盖（`windowOpenPolicy.test.ts`）**：
   - 编写 20 项细粒度用例，100% 覆盖以下决策分支：
     - `window.open('')` 与 `about:blank` 决策为 `allow-popup`；
     - `blob:` 与 `data:` URL 决策为 `allow-popup`；
     - 表单 POST 请求体（`hasPostBody: true`）决策为 `allow-popup`；
     - `javascript:` 伪协议安全阻断（`deny`）；
     - `mailto:` 协议转交系统打开（`open-external`）；
     - SSO 登录特征（带尺寸与无尺寸回退）决策为 `allow-popup`（`sso: true`）；
     - `disposition === 'new-window'` 带 features 尺寸与带 `popup` 标记决策为 `allow-popup`；
     - features 参数解析（`width/height/left/top/popup` 提取）；
     - 同源页面普通标签页未满时新标签（`new-tab`），已满时当前页导航（`navigate-current`）；
     - 本地规则匹配时当前页导航（`navigate-current`）；
     - 外链弹窗默认转应用内新标签页（`new-tab`），标签满时回退系统浏览器（`open-external`）；
     - 客窗超出限额（`popupFull: true`）安全拦截（`deny`）。
2. **自动化测试套件执行**：
   - 执行 `npx vitest run src/main/webbrowser/windowOpenPolicy.test.ts`：20 项测试全绿通过（20/20 PASS）；
   - 执行 `npm run typecheck`：Node 与 Web 双配置无类型错误，hooks 静态守卫校验全过。
