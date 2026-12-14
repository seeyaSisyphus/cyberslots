# 4.123 手机端远程电脑与浏览器实时画面观测体系（Live Screencast）· 二进制推流直通 · 免权限 CSS 横屏与钟差自适应

## 1. 需求与背景

在移动端（`mobile/` PWA）远程使用 CyberSlots 协同 AI 编程与自动化任务时，过去手机端仅能接收纯文本对话流、工具参数与执行摘要：
1. **画面不可感知（盲人摸象）**：当 AI 驱动 `browser use`（受管 Chrome）或 `computer use`（受管桌面控制）执行复杂自动化（如网页登录、表单填写、画板操作、系统设置调节）时，用户在手机端无法观察到实际屏幕像素变化与交互进展，遇到页面报错或卡顿只能干等；
2. **缺乏即时人工接管通道**：当自动化任务遇到验证码、二步验证、隐私弹窗或位置偏差时，手机端缺乏安全的画面交互与触控介入通道，无法临时接管鼠标或点击确认；
3. **传统推流带宽与性能税高**：常规 Web 远程推流方案若将每一帧 JPEG 画面通过 base64 编码嵌入 JSON-RPC 文本帧发送，会带来 **+33% 的带宽体积膨胀**（实际多消耗约 25% 线上流量），且引发频繁的字符串序列化与主进程/手机端 CPU 编解码压力，在跨境 VPS 中继与移动弱网环境下极易导致卡顿与严重掉帧；
4. **系统全屏横屏体验脆弱且打扰**：手机竖屏视口狭窄，桌面 16:9 画面显示过小；若调用浏览器的 `requestFullscreen` 与 `screen.orientation.lock` API，在 iOS Safari、非 PWA 独立窗口或系统方向锁开启时均会直接报错失效，且 Chrome 等浏览器在全屏时会强制弹出不可屏蔽的系统提示气泡（「如需退出全屏模式…」），直接遮挡操作按钮与画面内容；
5. **双端系统钟差导致延迟显示失真**：跨设备传输中帧时间戳取自桌面时钟，手机端计算延迟（`Date.now() - frame.timestamp`）时，若手机时钟慢于电脑数秒，延迟显示为负数（甚至误报 0ms）；若手机时钟快于电脑，则会误判帧已滞后超限（>1.5s）并大批丢帧导致黑屏。

用户诉求：**在手机端能够低延迟、高清晰度实时观测电脑桌面及受管浏览器的画面，支持安全接管操作；横屏展开顺畅沉浸且无系统弹窗打扰；网络传输轻量高速且延迟指标准确可靠。**

---

## 2. 核心架构与设计决策

画面观测体系由桌面端推流中枢、GCP 中继服务器、移动端渲染层三部分构成，确立了以下核心工程与设计决策：

```
家里电脑 (CyberSlots Electron)              GCP VPS (Relay)                    手机浏览器 (mobile/ PWA)
┌───────────────────────────────┐     ┌────────────────────────────┐     ┌───────────────────────────────────┐
│ src/main/remote/              │     │ resources/relay-server/    │     │ mobile/src/                       │
│ ┌───────────────────────────┐ │     │                            │     │ ┌───────────────────────────────┐ │
│ │ ScreencastHub             │ │     │ relay.js                   │     │ │ LiveScreenPill (浮动药丸)     │ │
│ │  - auto 源调度 (acting)   │ │     │  - 0xCB 二进制魔数识别     │     │ │   useLinger 防闪烁迟滞        │ │
│ │  - 订阅/会话/帧率/分辨率  │ │     │  - JSON 头 connId 提取     │     │ └──────────────┬────────────────┘ │
│ │  - 安全接管 (inputUnlock) │ │     │  - 零拷贝目标客户端单播   │     │                │ 点击展开         │
│ └─────────────┬─────────────┘ │     │  - 非 host 发二进制 4002   │     │ ┌──────────────▼────────────────┐ │
│               │ 扇出          │     │  - 未知 conn 丢弃防广播    │     │ │ LiveScreenOverlay (全屏观测)  │ │
│       ┌───────┴───────┐       │     └──────────────▲─────────────┘     │ │  - canvas 单面原子上屏        │ │
│       ▼               ▼       │                    │                   │ │  - 零权限 CSS 90° 旋转横屏    │ │
│   [Browser]      [Computer]   │WSS (Binary 直发)   │ WSS (Binary 直发) │ │  - 触控坐标/滚轮逆旋转映射    │ │
│   CDP Screencast  桌面截屏    ├────────────────────┴───────────────────┤ │  - 最快帧基线归零 (钟差自适应)│ │
│   (Page.start)   (GDI/Capture)│                                        │ │  - LiveTicker 实时动态        │ │
│                               │                                        │ └───────────────────────────────┘ │
└───────────────────────────────┘                                        └───────────────────────────────────┘
```

### ① ScreencastHub 统一生命周期与双源调度
- **双驱动源接入**：集成 CDP `Page.startScreencast`（针对受管 Chrome，直接获取合成器光栅化帧，清晰度高、开销极低）与 `ComputerService`（受管 Windows 桌面全屏截屏，覆盖桌面应用与系统界面）；
- **`auto` 源智能跟随**：实时感知 `actingLedger` 活跃源；Agent 正在执行浏览器动作时自动切换至 `browser` 源，执行桌面操作时切换至 `computer` 源；二者均空闲时优先保持 `browser` 保证文字阅读体验；多会话并发时按会话独立调度；
- **补帧与休眠机制**：无任何客户端订阅时彻底停止底层推流（零性能空耗）；新客户端订阅（`screencast.subscribe`）或重新切回前台时，立即补发当前源的最新一帧快照（首帧零等待上屏）；
- **自适应降档与限流**：桌面端监控网络回执与客户端上报的有效滞后，当积压过大时动态调低分辨率（1920x1080 ↔ 1280x720）与 JPEG 压缩质量（q60~q80）。

### ② 二进制线格式直通与 Relay 零拷贝路由（消除 Base64 税）
- **自定义紧凑二进制协议头**：
  ```
  [0xCB (1B)][Version: 1 (1B)][HeadLen: uint16 LE (2B)][JSON Header (UTF-8)][Raw JPEG Bytes]
  ```
  - 前 4 字节为固定魔数与头长度，随后跟精简的 JSON 元信息字符串（包含 `conn`、`sessionId`、`frameId`、`timestamp`、`kind`、`width`、`height`、`metadata`），尾部直接附加 JPEG 原始二进制字节流；
  - 彻底抹平 base64 造成的 33% 体积膨胀，线上数据量直接削减 ~25%，主进程无需进行 Buffer ↔ base64 字符串转换；
- **Relay 服务端零拷贝定向单播**：
  - `relay.js` 侦测到二进制帧（`isBinary`）时，仅按固定偏移解析前 4 字节并读取 JSON 头部的 `conn` ID，直接调用 `clientSocket.send(buf, { binary: true })` 将原 Buffer 靶向透传给目标手机；
  - Relay 内部零反序列化、零 JPEG 解码、零内存深拷贝；若目标 `conn` 已离线，直接丢弃并记日志，**严禁降级为全员广播**；若非 host 角色向服务端发送二进制帧，直接以 4002 错误掐断连接防越权探测；
- **双端能力协商与向下兼容**：
  - 手机客户端在 `screencast.subscribe` RPC 中声明 `binary: true`；主进程按连接粒度分流：支持二进制的客户端走直通二进制帧发送，未声明能力的旧版本客户端自动落回传统 JSON base64 文本推送；
- **手机 Web 端 Blob URL 零拷贝上屏**：
  - 移动端 `RpcClient` 启用 `ws.binaryType = 'arraybuffer'`；接收到二进制帧后直接构造 `new Blob([jpegBytes], { type: 'image/jpeg' })` 并生成 `URL.createObjectURL(blob)`；
  - 双缓冲 `<img>` 层交替翻转淡入；新帧上屏后同帧调用 `URL.revokeObjectURL(oldUrl)` 回收上一帧句柄，杜绝浏览器内存泄漏与 GC 顿挫；
- **VPS 传输拥塞优化**：
  - GCP Relay 服务器内核持久化开启 Linux BBR 拥塞控制算法（`net.core.default_qdisc = fq` 与 `net.ipv4.tcp_congestion_control = bbr`），大幅增强跨境丢包链路下的 TCP 吞吐与抗抖动能力。

### ③ 零权限纯 CSS 手动旋转横屏
- **全平台免权限横屏**：
  - 放弃对浏览器 `requestFullscreen` 与 `screen.orientation.lock` 的依赖；
  - 在全屏浮层 `LiveScreenOverlay` 中引入受控 CSS 旋转状态：点击右上角横屏按钮时，外层容器宽高强制互换（`width: 100vh; height: 100vw`），并挂载 `transform: rotate(90deg)` 与平滑过渡；
  - 竖屏状态下直接将横版画面铺满手机物理长边，用户仅需物理侧持手机即可获得全屏横屏视野；零权限弹窗、零系统提示气泡（彻底消除 Chrome 强制弹出的退出全屏提示），在 iOS Safari、未添加到桌面的 PWA 以及系统锁定了竖屏的设备上均 100% 顺畅可用；
- **全手势逆旋转映射**：
  - 在旋转态下，用户在屏幕上的手势坐标系统相对原始画面发生了 90° 偏转；系统在触控开始、移动与滚轮事件中统一注入逆旋转变换矩阵（$R(-90^\circ)$）：
    $$X_{\text{screen}} = Y_{\text{touch}}, \quad Y_{\text{screen}} = W_{\text{viewport}} - X_{\text{touch}}$$
  - 单指拖拽平移增量、双指捏合缩放中心（Pinch-to-zoom）与双指触控滚轮增量全量参与逆变换，操作方向与画面绝对跟手；
- **物理横屏自适应消抖**：
  - 监听视口尺寸与 `window.screen.orientation`；当用户解锁系统旋转并物理横置手机（进入真横屏 `isLandscape`）时，组件自动退出 CSS 旋转模式，无缝切换为原生横屏布局，彻底防止「双重旋转」导致的显示翻转错位。

### ④ 最快帧基线归零算法（钟差自适应）
- **客观物理钟差与负数根因**：
  - 跨设备通信中，帧生成时间戳由电脑桌面打上（`frame.timestamp`），手机端接收后以本地 `Date.now()` 计算网络延迟；由于双端缺乏 NTP 绝对对齐，手机时钟哪怕慢于电脑 2 秒，算出来的延迟也会变成令人困惑的负数（如 `-1980ms`），或在早期版本中被简单卡零显示为虚假的 `0ms`；若手机时钟快于电脑，则可能误判为严重超时而丢弃所有帧；
- **纯客户端基线校准（`skewRef`）**：
  - 移动端引入动态传输最短基准线引用 `skewRef`，对连续收到的每一帧计算裸滞后 `rawLag = Date.now() - frame.timestamp`；
  - 动态跟踪历史最小裸滞后：`skewRef = Math.min(skewRef, rawLag)`（即物理光速 + 最小路由延迟 + 固有钟差的极限点）；
  - 界面显示的有效延迟与统计判定恒严格计算为：
    $$\text{effectiveLag} = \max(0, \text{rawLag} - \text{skewRef})$$
  - 彻底吸收双端固有钟差与平缓时钟漂移，指标恒为非负（$\ge 0\text{ms}$），精准表达「相比最佳网络状态当前多卡顿了多少毫秒」；降级上报同步使用该指标，根治误降档隐患。

---

## 3. 落地细节与实现

### 3.1 主进程推流中枢（`src/main/remote/screencastHub.ts`）
- **订阅分流与连接保活**：
  - `subscribe(connId, deviceId, sessionId, kind, binary)`：记录订阅者连接信息与二进制支持标记；维护 `activeKind`；
  - 扇出逻辑通过 `sendFrame` 辅助函数统一调度：若订阅者声明了 `binary`，复用经 `encodeScreencastBinary` 一次性序列化的 Buffer 通过 `remoteService.pushBinaryTo` 发送；否则保留 JSON base64 文本推送；
- **源调度与 `acting` 联动**：
  - 挂载 `BrowserService` 与 `ComputerService` 的状态监听器；当会话存在活跃动作（`acting === true`）时，自动将 `auto` 订阅者的流切到正在执行动作的源，无动作时优先回退至 `browser`；
- **触控接管安全门禁与坐标逆变换**：
  - 校验接管模式（`view` 阻断、`once` 单次后自锁、`full` 持续）；校验 `inputUnlock.ts` 的 PIN 认证状态（会话过期或非法尝试阻断并返回对应错误码）；
  - 坐标反算：接收移动端归一化比例或视口坐标，结合桌面实际显示器分辨率、受管浏览器窗口矩形、letterbox 黑边偏移及高 DPI 缩放比，精确计算出真实的 Windows 桌面绝对物理坐标 $(X, Y)$，交由 `ComputerService.mouseClick` / `keyTap` 注入或 CDP `Input.dispatchMouseEvent` 执行。

### 3.2 中继服务二进制单播（`resources/relay-server/relay.js`）
- **数据包嗅探与定向分发**：
  ```js
  if (isBinary) {
    if (role !== 'host') {
      ws.close(4002, 'binary from client forbidden');
      return;
    }
    if (data.length < 4 || data[0] !== 0xCB) return; // 非法魔数丢弃
    const headLen = data.readUInt16LE(2);
    const meta = JSON.parse(data.subarray(4, 4 + headLen).toString('utf8'));
    const targetWs = conns.get(meta.conn);
    if (targetWs && targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(data, { binary: true });
    }
    return;
  }
  ```
  不碰 JPEG payload，仅读元信息，零拷贝极速单播转发。

### 3.3 移动端全屏观测层（`mobile/src/components/LiveScreenOverlay.tsx`）
- **单面原子上屏（2026-11-27 由「双缓冲 `<img>` + Blob URL 交叉淡入」改造，见 §7.1）**：解码与绘制下沉到叶子 `liveFramePipeline.ts` —— `createImageBitmap` 离主线程解码 → `rAF` 单同步 turn 内改尺寸并 `ctx.drawImage` 覆写同一张 `<canvas>` → `bmp.close()` 归还显存；单槽 latest-wins，慢帧不积压；卸载清空 `canvas.width/height` 归还 WebKit 显存配额。旧方案的两层 `opacity` 交叉淡变（每帧透出约 25% 底色）与「<120ms 连帧覆写仍在淡出的层」已在改造中删除；
- **手势交互全链路**（纯几何抽到叶子 `liveScreenGeometry.ts`）：
  - 单指平移（Pan）：计算偏移量并限定边界（`Math.min/max` 防画面滑出视口）；
  - 双指捏合缩放（Pinch）：计算双指欧氏距离与中心点，支持 1.0x ~ 4.0x 平滑连续缩放；双指中心点对齐缩放锚点；
  - 双指上下滑动：映射为桌面垂直滚轮（`wheel`），反向发送滚轮增量 RPC；
- **实时执行动态嵌入（`LiveTicker.tsx`）**：
  - 在画面下方或折叠面板中内嵌 `LiveTicker`，与消息流 `mergeStreamEcho` 同步展示 AI 当前思考状态与正在执行的工具名称，画面与 Agent 思考同屏可读。

### 3.4 平台能力门禁单一真源（computer 源 Linux 解禁 · 跨端死入口根除）

- **缺陷与根因（功能设计遗漏）**：`ScreencastHub.kindAvailable` 的 computer 源门禁自功能首提交起硬编码 `process.platform === 'win32'`（当时 computer use 仅 Windows）；后续 computer use 支持 Linux(X11) 时该门禁未同步，且跨端能力投影 `computerEnabled` 直接透传 `settings.computerUse` 不做平台过滤 —— Linux 上手机端显示「桌面」页签，订阅成功却永远选不出源（`paused/unavailable` 无出口，前端按等待卡渲染），卡死在「等待画面源…」。CI 全量跑在 Windows，仓库自带 `screencastHub` 单测在 Linux 上 3 条红（假定 computer 源可用、未 mock 平台），是同一缺陷的第二个信号。
- **改法（单一真源 + 三处消费点）**：新增 `src/main/computer/platform.ts` —— `computerUseSessionSupported()`（win32 全量 / Linux 仅 X11 会话：Wayland 硬拒 + `DISPLAY` 必需 / 其余平台不支持）＋ `isWaylandSession` / `hasX11Display` 谓词；`screencastHub.kindAvailable('computer')` 改走该真源；`settingsProjection` 的 `computerEnabled` 叠加同一门禁（平台不支持不下发死入口）；`ComputerHost.planLinuxSidecar` 的 Wayland/DISPLAY 预检同口径共用谓词。
- **测试**：新增 `platform.test.ts`（平台 × 会话全组合）；`screencastHub.test.ts` / `settingsProjection.test.ts` 平台门禁 mock 化（不再依赖宿主平台；修复前本机 Linux 3 条红 → 绿）并各补「平台不支持」反向用例。
- **真机验证**：本机 X11 会话按 `ComputerService` 同路径跑 `desktopCapturer`，抓到 1920x1080 主屏非空帧（JPEG ~30KB）；`npm run typecheck` 全链通过；定向 4 文件 61 例全绿。

---

## 4. 关键接口、数据结构与协议 SSOT

### 4.1 二进制帧直通线格式定义（`src/shared/screencastBinary.ts`）

```typescript
export const SCREENCAST_MAGIC = 0xcb;
export const SCREENCAST_VERSION = 1;

export interface ScreencastBinaryHeader {
  conn?: string;
  sessionId: string;
  frameId: number;
  timestamp: number;
  kind: 'browser' | 'computer';
  width: number;
  height: number;
  metadata?: {
    title?: string;
    url?: string;
    deviceWidth?: number;
    deviceHeight?: number;
    screenWidth?: number;
    screenHeight?: number;
  };
}

export function encodeScreencastBinary(header: ScreencastBinaryHeader, jpegData: Buffer | Uint8Array): Buffer;
export function decodeScreencastBinary(buf: Uint8Array): { header: ScreencastBinaryHeader; jpegData: Uint8Array };
```

### 4.2 远程控制 RPC 扩展（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）

```typescript
// 订阅画面
export interface RemoteScreencastSubscribeParams {
  sessionId: string;
  kind?: 'auto' | 'browser' | 'computer';
  binary?: boolean; // 客户端声明支持二进制直发
}

// 触控接管动作注入
export interface RemoteScreencastInputParams {
  sessionId: string;
  action: 'click' | 'double_click' | 'right_click' | 'move' | 'down' | 'up' | 'wheel' | 'type' | 'hotkey';
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  key?: string;
  token?: string; // inputUnlock 口令校验 token
}
```

---

## 5. 研发规范沉淀

在 `AGENTS.md` 移动端无硬线/无生硬嵌套框一体化规范中沉淀第 44 条：
- **移动端画面观测层零权限 CSS 横屏与双端钟差消除（强制）**：全屏画面观测（`LiveScreenOverlay`）横屏严禁依赖 `requestFullscreen` 与 `screen.orientation.lock`（在 iOS/非 PWA/系统方向锁下必挂且伴随系统提示弹窗），必须采用容器宽高互换与 `rotate(90deg)` 的纯 CSS 旋转方案铺满长边；手势落点、捏合平移与滚轮注入坐标必须同步执行逆旋转变换（$R(-90^\circ)$）防触控错位；手机物理旋转进入真横屏时自动退出 CSS 旋转防双重旋转；跨设备帧延迟计算严禁裸减时钟（双端非 NTP 对齐会产生负数延迟或误判超时丢帧），必须以观测到的最小滞后为动态物理基线（`skewRef`）做归零对齐，有效延迟与降级统计恒严格计算为 $\max(0, \text{rawLag} - \text{skewRef})$。

在 `docs/agents/remote.md` 沉淀第 406 条契约（2026-10-14）：
- **跨端画面观测的 computer 源平台门禁必须与 computer use 平台能力单一真源同源（强制）**：`ScreencastHub.kindAvailable` 的源判定、跨端能力投影 `PublicScreencastSettings.computerEnabled` 与桌面侧车预检必须共用 `src/main/computer/platform.ts`（win32 全量 / Linux 仅 X11 会话 / 其余平台不支持），严禁单点硬编码平台；能力投影与源选择同源 —— 平台不支持时不下发死入口，支持时保证订阅即出源。

---

## 6. 测试与验证

### 6.1 单元测试与类型守卫
- **双端编解码单测**：
  - `src/shared/screencastBinary.test.ts`（编解码往返无损一致性、非法魔数拒绝、截断保护等 3/3 PASS）；
  - `mobile/src/rpc/screencastBinary.test.ts`（Web 端 ArrayBuffer / Uint8Array 解析与二进制头提取 3/3 PASS）；
- **ScreencastHub 业务测试**：
  - `src/main/remote/screencastHub.test.ts`（覆盖二进制分流测试：声明 binary conn 收原始 JPEG Buffer、未声明 conn 保持 JSON base64、首帧补发分流、断线连接清理等 12/12 PASS）；
- **移动端组件交互测试**：
  - `mobile/src/components/LiveScreenPill.test.tsx`（展开折叠、迟滞防抖等 2/2 PASS）；
  - 全量测试套件通过：桌面端核心测试全绿，移动端 Vitest **91 个测试文件 393 项测试全部 PASS**；
  - 类型检查与静态守卫：`npm run typecheck`（Node + Web 双配置 + hooks-guard 217 文件零错误通过），`mobile/` `tsc --noEmit` 零错误通过。

### 6.2 真实进程与线上生产冒烟
- **Relay 真实进程冒烟测试（`scripts/_relay-binary-smoke.cjs`）**：
  - 启动真实本地 WebSocket Relay 进程，测试 4 项核心场景：
    1. host 发送二进制帧直达目标 client（单播字节 100% 一致）；
    2. 发往不存在的 `no-such-conn`，中继安全丢弃、绝不广播降级；
    3. client 向中继发送二进制帧被 4002 错误码拒绝并掐断；
    4. 原有 JSON-RPC 文本路径完全不受干扰，4/4 全部 PASS；
- **线上生产 VPS 实网验证**：
  - 生产服务器（HK VPS）执行系统探针：使用真实公网 Token 与 Bearer 握手，跨公网发送 2195 字节二进制帧，校验接收方收到的 Buffer 与发送方逐字节完全等同（`PROD BINARY OK — byte-identical through production relay, 2195 bytes`）；
  - BBR 拥塞控制配置确认：VPS 执行 `sysctl net.ipv4.tcp_congestion_control` 确认输出 `bbr`，`lsmod | grep bbr` 确认内核模块加载成功；
  - 移动端 PWA 静态资源重新打包构建并部署上线，哈希与版本校验一致。

---

## 7. 2026-11-27 补强：画面闪烁根治与观测链路端到端收口

用户反馈「手机端执行浏览器控制和电脑控制时有实时观看和操作，效果还行，就是偶尔画面会闪烁一下」，并要求从架构、性能、体验三面找可优化之处。经三路独立评审（原生审核子代理、原生独立架构子代理、Kimi XAgent 各出一份独立方案）汇成权威方案后一次性落地。

- **判据：跨端画面观测只按「能出帧」规划，未按「稳定观感 + 弱网自愈 + 跨端语义一致」规划（功能设计遗漏）**，同批另收口若干纯代码缺陷。设计遗漏侧：① 渲染层规划的是「双 `<img>` + 120ms `opacity` 交叉淡变」，交叉期中点合成不透明度仅约 0.75（每帧透出约 25% 岸色底），且间隔 <120ms 的连帧会覆写仍在淡出的上一层；② 传输侧只规划「事后丢帧」，没有发送侧高水位与端到端信用窗口，画面帧与点击/审批/心跳共用一条 WS 时会队头阻塞，甚至撞中继 2MiB 慢消费强杀；③ 后台/锁屏省流只规划到会话推送（`device.setVisibility`），没覆盖画面推流与采集；④ 浏览器源只规划「启动时绑一次页」，AI 切页/新建 tab 后画面停在旧页、触控落点却在新页（画面与操控分脑）；⑤ 滚轮方向只按单源实现，browser 与 computer 方向相反且缺横向滚动；⑥ 手动快照被当实时帧走同一通道，污染帧序号与钟差基线；⑦ 浏览器源「静态页 4s 无帧 = 被遮挡」的单一判据会永久降级到低频轮询且无回切路径。纯代码缺陷侧（按黄金判据不入功能点，登记避坑模式）：多设备状态去重串与档位取值写回流级共享字段、推流暂停态清理晚于帧差早退、`captureNow` 漏锁屏校验、`blob:` URL 在丢弃分支未回收、桌面缓存帧重放时伪造当前时间戳。

### 7.1 手机端渲染：单面原子上屏（零闪烁 · 零泄漏）

- 新增叶子 `mobile/src/components/liveFramePipeline.ts`：L1 = `createImageBitmap(blob)` 离主线程解码 → `requestAnimationFrame` 内**单同步 turn** 改 `<canvas>` 尺寸并 `ctx.drawImage` 原子覆写 → 立即 `bmp.close()`；L2 = 无 `createImageBitmap` 时离屏 `new Image()` + `img.decode()`（瞬态 `blob:` URL 在 `finally` 立即回收）；L3 = 无 2D 上下文（jsdom / 极端 WebView）回落**无 `opacity` 过渡**的单 `<img>` 直切。单槽 latest-wins（解码在途只保留最新待解码帧），`reset()` / `dispose()` 递增代次、取消在途 rAF、清空 `canvas.width/height` 归还 WebKit 显存配额。
- 新增叶子 `mobile/src/components/liveScreenGeometry.ts`：契约 44 的 $R(-90^\circ)$ 手势逆变换、`contain` 几何点击映射、缩放平移钳位与滚轮载荷（`wheelDom` 自然方向 + 横向 `deltaX`）抽成纯函数可单测。
- `mobile/src/rpc/client.ts`：二进制帧入口不再预建 `blob:` URL，直接透传 `jpeg: Uint8Array`（`data` 留空），未挂载 / 后台 / 乱序 / 滞后丢弃的帧随 GC 回收。
- `LiveScreenOverlay.tsx`：舞台改单 `<canvas className="block h-full w-full select-none object-contain">`（与 `mapPoint` 的 `contain` 几何像素级同源，修掉旧 `<img>` 只写 `max-*` 时降档帧不放大导致的点偏）；`refreshSnapshot` 走独立快照旁路（不写 `skewRef`、不占 `lastFrameIdRef`，优先用桌面返回的 `timestamp`）。

### 7.2 端到端流控（零 VPS 升级即可生效）

- `src/main/remote/relayLeg.ts`：新增 `bufferedAmount` 读口与 `SCREENCAST_WS_HIGH_WATER_BYTES = 256 KiB` 高水位 —— 超限直接丢画面帧并返回 `false`，保护控制面 RPC。
- `src/main/remote/screencastHub.ts`：协商式 `ack` 滑动窗口（`MAX_IN_FLIGHT_FRAMES = 2`，满窗 latest-wins 暂存，`ACK_STALL_TIMEOUT_MS = 2500` 超时自动放行防死锁）；`pushBinaryTo` 返回布尔并据此丢帧；`jpeg: Buffer` 直传消除 Buffer→base64→Buffer 往返（仅老 JSON 订阅者惰性编码）。
- `remoteService.ts` / `rpcSystemRoutes.ts` / `rpcDeviceHandlers.ts`：`screencast.stat` 带 `ctx` 传入 `connId` 与 `ackFrameId`，且**免扣主业务令牌桶**（2–5 fps 的上行确认不会撞 `RATE_REFILL_PER_SEC = 3` 被踢）；`screencast.subscribe` 透传 `ack` 协商并回 `ack` / `caps.wheelDom`。
- `resources/relay-server/relay.js`：下行 `bufferedAmount > 512 KiB` 直接丢弃 `0xCB` 画面帧（纵深防御；内置局域网中继立即生效，外网 VPS 无需同步升级）。协议仍为 binary v1，扩展字段全部可选。

### 7.3 后台/锁屏省流与状态账本

- `device.setVisibility` 联动 `ScreencastHub.setConnHidden`：该 conn 立即停推帧；某流**全部**订阅者隐藏满 `HIDDEN_SUSPEND_MS = 3000` 后暂停底层采集，任一订阅者回前台立即恢复并补发最新帧（老版本手机 PWA 也直接受益）。
- 每订阅独立 `lastStateJson`（不再由第一台设备吃掉去重串）；拆分 `lastSourceFrameAt` 与 `lastClientHealthyAt`（后者只由客户端健康回执刷新），触底档仍刷新降级时间戳，升档在「升后 30s 内又降」时按 `45s → 90s → 180s` 指数退避；多流 computer 档位取最保守 `Math.max`；停流清零历史档位与缓存帧。`ComputerService.captureNow()` 补 `isLocked()` 拦截（锁屏画面不出主机）。

### 7.4 采集侧：切页跟随、静态页不误降级、跟手补帧

- `browserScreencast.ts`：冷启动保留 2.5s watchdog 兜底 0×0 隐藏 WCV；出过帧后不再因 4s 静止永久杀 cast，改由 `notifyActivity()` 后 1.5s 无帧发**单帧探针**，画面字节未变即继续留在 cast，确变了才切 poll；`retarget(nextPage, nextOrigin)` 热切页跟随（迁 CDP 会话与 `ActionOverlay`、优先恢复 cast、不发 `reason:'error'`）；poll 同帧字节去重 + 缓存页面真实 CSS 视口防 HiDPI 点偏；单次 base64 解码同时供 SOF 尺寸与 `jpeg: Buffer` 透传；`nudge()` 触控后补帧。
- `screencastRegistry.ts` 增 `retarget` / `nudge` / `notifyActivity`（走既有 `transition` 串行锁）；`BrowserService` 在 `beginActing` / `setBuiltinActionPage` / `repointAppPage` / `bindRefPage` 四处接线；`remoteInput.ts` 支持 `deltaX` 并在注入后 `nudgeScreencast`。
- `ComputerService.ts`：`streamGen` 代次防异步旧抓帧写串；连续 2 拍失败才报 `error` 暂停（`locked` 立即），清暂停**先于**帧差早退；`64×64` 缩图采样（~16KB 替代 1080p 8.3MB 位图拷贝）+ 局部变化判定 `hasVisualChange`（全局 ≥0.8% **或** ≥2 个网格变动 ≥14）+ 瞬态全黑帧 `isBlankSample` 单拍过滤；基线只在真正发帧时刷新（缓慢打字的误差得以累积）；静态保活从 4s 放宽到 15s；`jpeg: Buffer` 直出；HiDPI 抓图按物理像素封顶 `maxDim`，坐标空间按平台精确分流（Windows 侧车未声明 `dpiAware` → DIP；Linux X11 → 物理像素）；`remoteInput` 成功后 90ms 防抖 `nudgeScreenStream()` 强制补帧。

### 7.5 体验层

- 舞台内浮动按钮与暂停/错误遮罩统一挂 `data-stage-control`（触控态不穿透成远程点击，杜绝误点桌面右上角关闭 `×`），`onTouchCancel` 拆为独立回调、绝不触发点击；点击/长按右键在落点绘制 0ms 本地涟漪（`mobile/src/styles/index.css` 的 `.live-tap-ripple`）。
- 有画面时瞬态 `error` / `occluded` 先给 1s 轻量胶囊宽限再升全屏遮罩（`locked` 仍 0ms 立即）；手动 CSS 横屏的退出钮升级为紧凑浮控胶囊（退出横屏 / 触控开关 / 缩放复位），快捷键条随旋转容器贴底。
- `LiveTicker.tsx` 去掉盖在动态画面上的 `backdrop-filter: blur(16px)`（每帧回读模糊会引起闪烁与高 GPU 耗电），并改为内部订阅 `streamBySession`（`stream` prop 保留兼容单测），不再让每 150ms 吐字触发整棵观测层重渲染。

### 7.6 验证

- `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）**exit 0**；改动文件 `oxlint` **0 error**（3 条警告均为存量无关 import）。
- 定向 `npx vitest run` **18 文件 / 198 例全绿**：`liveFramePipeline` / `liveScreenGeometry` / `LiveScreenOverlay.reconnect` / `LiveTicker` / `client.imageFrame` / `screencastBinary` / `test/screencastBinary.wire-format` / `screencastHub` / `relayLoopback` / `browserScreencast` / `screencastRegistry` / `screencastTool` / `BrowserServiceActionOverlay` / `screenDiff` / `ComputerService` / `webAgentBridgeHost` / `captureSurfacePolicy` / `packGate.smoke`。按契约 417 **未跑全量**。
- **待用户实测**（真机 iOS Safari / Android Chrome PWA，需重新打包桌面端与手机 PWA）：① 浅色网页与桌面应用静置 60s 不再有换帧暗闪 / 4s 周期暗闪 / 45s 重启闪断；② 连续点「刷新」后实时流不冻屏；③ browser 与 computer 两源单指上滑均为自然向下滚动、点击处有涟漪、小控件改动 100–200ms 内可见；④ AI `new_page` / `select_page` 后画面无缝跟随；⑤ 锁屏期点刷新不透出锁屏画面，手机切后台 10s 再回前台 1s 内秒出最新帧。

> **行为口诀**：**「一块画布原子覆写 —— 旧帧留到新帧解码完；流控在发端掐 —— 高水位丢画面、ack 满窗留最新；看不见就别抓 —— 全部隐藏才停源，回来先补一帧」**。

---

## 8. 2026-12-02 补强：观测行条（`LiveScreenPill`）整链路收口 —— 多会话不漏推 · 摘要取在途 · 30s 驻留不被对账抹掉

- **判据：功能设计遗漏（跨端工具活动投影只规划了「正在跑」，没规划「刚跑完还要站 30 秒」与「第二路会话」）** —— 用户问「这个对话在操作电脑，为何没有操作电脑时观测的 rail」，排查整条 `ComputerService → ScreencastHub → LiveScreenPill` 链路时发现四处口径缺口（该会话当时本身是走 `bash` + `xdotool` 绕过内置 MCP，属引擎侧工具选择，不在本条改动面）：① `ComputerService` 的 `ActingLedger` 只接 `onEdge`（全局 0→1 / →0 才推），而 `BrowserService` 在契约 747 已补 `onChange` 的 `!globalEdge` 补推 —— 会话 A 长挂审批/执行时，会话 B 的 `screenshot` / `list_windows` 不产生全局边沿，B 的 `session.toolActivity` 永不推；② `summary` 只能从已完成 `actions`（最新在前）里取，computer 侧没有在途摘要来源 ⇒ 正在点击时行条显示上一条「截取主屏」；③ 手机端 `reconcileToolActivitiesSnapshot` 把「快照里没有的 kind」一律当删除，而 30s 驻留是行条的设计前提 ⇒ 50ms 的截图结束后回前台/重连触发一次 `screencast.activity` 对账就把驻留记录抹掉；④ `useLinger` 只在 effect 里 `setVisible(true)` 承接 active，同一次渲染前完成的 `true → false` 脉冲永远看不到，切会话时旧会话的可见态与倒计时还会残留。
- **① 宿主侧在途摘要与按会话补推** —— `src/main/actingLedger.ts` 新增 `InFlightSummaryTracker`（`begin` / `end` / `clearKey` / `clear` / `summaries`：同会话并发按 token 记账，先结束的条目退出后回退到仍在途的摘要）；`src/main/computer/ComputerService.ts` 的 `acting` 账本接 `onChange`（非活跃清该会话摘要、`!globalEdge` 补推 `pushState()`），`execute()` 在 `beginActing` 之前登记在途摘要、`finally` 收尾，`turnEnded` / `onHostGone` / `stop` 一并清摘要（`turnEnded` 只在无在途时显式补推，避免与账本 `onEdge` 双推）；`onStateChange` 第三参透传 `inFlightSummaries`。
- **② 摘要取值优先级** —— `src/main/remote/screencastHub.ts` 的 `onServiceState` 改为 `inFlightSummaries` → `state.sessions[].inFlight.summary`（browser 侧既有投影）→ `state.actions`（已完成历史），在途动作不再被上一条历史摘要顶替。
- **③ 手机端对账保留驻留记录** —— `mobile/src/store/taskProgressOverlay.ts` 新增 `toolActivityLocalAt` 本地到达台账（`getToolActivityLocalAt` / `clearToolActivityLocalAt`）；`applyToolActivityEvent`（新增 `now` 参数）在 `acting`（含 `prev.acting`）时记时刻；`reconcileToolActivitiesSnapshot`（新增 `now` 参数）只清**悬挂的 `acting: true`**，已收口 `acting: false` 记录保留到驻留窗结束，值未变时返回原引用（零多余重渲染）。
- **④ 驻留 hook 与行条门控** —— `mobile/src/hooks/useLinger.ts` 增 `{ resetKey, recentAt }`：`resetKey`（会话 id）变化即按新会话重算并清旧态，`recentAt` 让「进页前刚结束」与「同帧极短脉冲」按剩余驻留时长展示（渲染期同步 `setVisible`），在途见证过 `true → false` 迁移时给足完整 30s；`mobile/src/pages/SessionPage.tsx` 以 `liveHasRecord`（有 browser/computer 记录）才占槽位、`recentAt = getToolActivityLocalAt(sessionId)` 驱动 `useLinger(..., { resetKey: sessionId, recentAt })`，杜绝「没有记录却留下空行条槽位与多余分隔线」。
- **验证与待实测** —— 定向 `npx vitest run` **12 文件 / 186 例全绿**（新增 `InFlightSummaryTracker` 并发回退与 `clearKey` / `clear`；`ComputerService` 非全局边沿补推 + 在途摘要直出；`ScreencastHub`「在途摘要优先于已完成 actions」；`remoteStore.taskProgress` 收口驻留对账；`useLinger` 的 `resetKey` 复位与 `recentAt` 剩余窗；`SessionPage.livePill` 三例：驻留 30s 内重连对账不提前消失、同帧脉冲仍出条、悬挂 `acting: true` 被清空后不留假分隔线）。契约 203 必红自检：分别撤掉「`!globalEdge` 补推 / 在途摘要读取 / 保留收口记录」三处，对应用例各红 1 例，恢复后复绿。`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）**exit 0**；涉改 13 文件 `oxlint` **0/0**；按契约 417 **未跑全量**。**待用户实测**：电脑控制动作进行中（含「另一会话正在审批/执行」时的第二路会话）行条显示当次动作摘要；动作结束后切后台再回前台或重进会话，行条继续走完 30s 驻留再消失，且不留空槽位与多余分隔线。
- **行为口诀** —— **「正在跑要立刻说，跑完了还得再站 30 秒 —— 对账只清悬挂的『在跑』，别把刚停下的记录一起抹掉；同一块屏幕的第二路会话也得各自有行条」**。

---

## 9. 2026-12-12 收口：观测行条标题前 loading 星芒移除 —— 左槽只留类别图标，状态交给文案

- **判据：视觉规范收口（行条规范与实现不一致，按判据归功能设计遗漏收口）** —— 契约 49 要求移动端输入框上方行条左槽只放 20px 类别图标、进行态不叠动态装饰，以文字作为唯一定态心跳；`LiveScreenPill` 却沿用「进行态一律 BrandSpinner（Lv1）」的会话状态映射，在标题前额外挂了一颗 11px 星芒，驻留定格态还以 `--ink-faint` 停转留在「操作了电脑」前 —— 静止三星没有任何状态信息，只会被读成卡住的 loading。用户附手机端实拍截图问「桌面控制 rail 不需要左边那个 loading 图标吧？」，核对后确认属规范与实现不一致。
- **实现（`mobile/src/components/LiveScreenPill.tsx`）** —— 删除标题前 `<BrandSpinner size={11} spinning={acting}>` 与 `BrandSpinner` import；`title` 收敛为 `<span>{label}</span>`，去掉只为星芒服务的 `titleClassName="flex shrink-0 items-center gap-1.5"`（回落行壳默认 `shrink-0`，首字仍与图标槽同轴）；左缘 20px 槽保持 `Globe` / `Monitor` 类别图标，`Watch ›` 尾标、整行点按打开 `LiveScreenOverlay`、acting 驻留与文案切换（「正在操作 × / 操作了 ×」）全部不变；头部注释同步去掉「BrandSpinner 定格 / acting = BrandSpinner」描述。
- **验证** —— 定向 `npx vitest run mobile/src/components/LiveScreenPill.test.tsx mobile/src/pages/SessionPage.livePill.test.tsx` **2 文件 / 9 例全绿**（现有用例未断言星芒，行为锁定不变）；`npm run typecheck:mobile` exit 0、`npx oxlint mobile/src/components/LiveScreenPill.tsx` 0 告警、`scope:check` 通过。按契约 417 **未跑全量**，真机**待用户实测**：进行中与结束后驻留的行条标题前均无星芒，`Watch ›` 仍可点开实时画面。

---

## 10. 2026-12-14 收口：XAgent 派生会话的浏览器 / 电脑操作上卷到宿主对话（观测行条 + 实时画面 + 触控路由）

- **诉求与判据：功能设计遗漏** —— 用户附手机端实拍截图问「subagent/xagent 里面操作浏览器，主对话不能显示操作浏览器的观测 rail 吗」，并追问多个 XAgent 同时操作浏览器是否互相抢占。原生 subagent 复用主会话 `CYBERSLOTS_SESSION_ID`，`acting` 直接记在宿主上，行条本来就有；**XAgent** 走独立派生子会话（`derivedKind: 'xagent'`，`parentId` 指向宿主），MCP 记的是子会话 ID。桌面侧已按契约 806 把内置浏览器分组 / 电脑占用 / 审批中继归属宿主，唯独远程观测链（`ScreencastHub` → `session.toolActivity` → `LiveScreenPill` / `LiveScreenOverlay`）自建立起只按「宿主自身 `sessionId`」规划：① 行条被 `isRemoteEventVisible`（显式排除 xagent）在 `onServiceState` 直接丢弃；② `screencast.activity` 对账只查父会话自身；③ `auto` 选源与 browser 起流 / 单帧 / 触控都拿父会话 ID 找页。
- **① 宿主归属单一真源** —— `src/main/remote/remoteProjectionHelpers.ts` 新增 `resolveScreencastHostSession(metaOf, sessionId)`：xagent → 父会话 + `formatXAgentHostLabel(engine, title)` 标签；普通可见会话 / sidechat 恒等自映射；归档、赛马、缺失、父已归档 → `undefined`（不投影）。`RemoteService` 以 `resolveHostSession` 注入枢纽；`src/shared/xagent.ts` 抽出 `formatXAgentHostLabel`，与标题栏 `sessionInfoResolver`（`src/main/index.ts`）共用同一份标签格式。
- **② 归集路由叶子模块（新增 `src/main/remote/screencastHostRouting.ts`）** —— `ScreencastHostRouter` 负责：按宿主持久折叠 acting 计数（宿主自身优先，否则取当前 / 最近一次操作的子会话，摘要前带 `[引擎 · 角色]`）；摘要只取**在途**来源（computer `inFlightSummaries` / browser `sessions[].inFlight.summary`），无在途通道时才回退已完成 `actions`；计数、目标子会话或摘要任一变化即补推 `session.toolActivity`；browser 目标解析顺序为「宿主自身（须有活页）→ 最近活跃有活页子会话 → 上次目标 → 最新活页会话」，无活页子会话不参与抢占；`activityFor` / `toolActivitiesFor` 按宿主聚合。**不缓存可见性**，每次实时校验（删除 / 归档即失效），`dropSession` / `reconcileSessions` 同步清缓存。
- **③ 枢纽源选择与目标路由（`src/main/remote/screencastHub.ts`）** —— `chooseKind` 改用聚合后的 `activityFor` 与 `hasKnownBrowserTarget` 门槛；`desired === 'browser'` 且非 `builtin` 权威快照无活页 / 目标子会话已退场时置 `browserAwaitTarget` 平稳等待，`auto` 无页时归零 `activeKind: null`（`paused` + `reason: 'unavailable'`）而非 5s 报错重试；流上新增 `browserTargetSessionId`，起流、补帧（`nudge`）、单帧（`snapshot`）、`screencast.input` 一律路由到当前活跃子会话并在其切换时跟随；`computer` 触控按 `resolveComputerInputSessionId` 注入真实占用者；`stopActiveSource` 同时清 `lastFrame` / `lastJpeg`，避免退场残留旧帧坐标；`reevaluate` / `dropSession` / `reconcileSessions` / 重试 / 恢复可见改变 `activeKind` 时同步刷新观察者。
- **④ 退场对账** —— `src/main/remote/RemoteProjectionSubscriber.ts` 把 `session.archived` / `session.deleted` 也接到 `dropSession`（删除带 `{ deleted: true }` 直接销毁）；`remoteProjectionHelpers` 的列表对账新增 `reconcileScreencast?()`，由 `RemoteService` 接到 `hub.reconcileSessions()`。`domainEventBus.test.ts` 补归档 / 删除下行断言。
- **⑤ 无页不建空白页（`src/main/browser/BrowserService.ts`）** —— 新增导出 `ReuseNoPageError`：非 `builtin` 模式的 `reuse`（投屏 / 手动拉帧 / 远程触控）只认领 `ledger.liveRecords()` 中归属本 `sessionId` 的自有活页，找不到立即抛错 —— 绝不 `claimFirstUnclaimed` 或 `newPage()`；`captureNow` 捕获该错误返回 `undefined`，枢纽按等待态处理（`managed` 下不再静默弹空白页）。
- **⑥ 触控不占用已退出子会话（`src/main/computer/policy.ts` / `ComputerService.ts`）** —— 新增 `decideRemoteInputOwner`：会话已销毁直接拒绝；独占权已释放 / 超期的子会话回落宿主 `hostSessionId` 记账（防止在已退出子会话名下重新抓锁 10 分钟）；`ComputerService.remoteInput` 入队前与执行前双重校验，按裁决出来的 `targetSessionId` 记账与注入。
- **⑦ 手机端口径对齐** —— `mobile/src/store/taskProgressOverlay.ts`：新一轮 `acting: true` 未带 `summary` 时**不继承**上一轮 / 上一子代理的摘要，仅收口进入驻留态（`!acting && summary === undefined`）时沿用上帧；`mobile/src/components/LiveScreenOverlay.tsx`：`activeKind` 判定改为区分「显式 `null`」与「未下发」，收到 `{ activeKind: null, paused: true, reason: 'unavailable' }` 即复位管线、清空标题 / 延迟指示 / 定格末帧并回到「等待画面源…」，不再误显「画面已暂停（窗口最小化或面板已收起）」。
- **⑧ 测试与验证** —— 定向 `npx vitest run` **15 文件 / 293 例全绿**：`src/main/remote/screencastHub.test.ts`（归集 acting / 摘要前缀 / 目标跟随 / 无页等待 / 退场回收 / 观察者刷新矩阵）、`src/main/browser/BrowserServiceSessions.test.ts`（非 `builtin` 无页复用抛错与 `captureNow` 返回空）、`src/main/computer/ComputerService.test.ts`（失效会话拒绝、宿主回落、双检）、`mobile/src/store/remoteStore.taskProgress.test.ts`（手机端摘要不串联）、`mobile/src/components/LiveScreenOverlay.reconnect.test.tsx`（显式 `null` 清帧回等待）、`src/main/app/domainEventBus.test.ts`（归档 / 删除下行）。`npm run lint` 通过（违规 90 ≤ 基线 105）；`typecheck:node` / `typecheck:mobile` / `tsc -p test/tsconfig.json` 三段 **exit 0**；`hooks-guard` / `arch-budget-guard` / `ui-guard` / `check-reuse` 全绿。按契约 417 **未跑全量**。
- **⑨ 待用户实测**（真机手机 PWA + 运行中桌面端）—— ① 桌面 `browserUse`（`managed` 与 `builtin` 各一遍）下宿主对话**自身不开页**，派发一个打开网页并点击的 XAgent：运行期手机端出 `[引擎 · 角色]` 行条与实时网页画面；子代理结束关页后清子代理末帧 / 标题并回到「等待画面源…」，`managed` 不弹空白页。② 子代理 A 结束进入 30s 驻留期后从手机触控，不把 A 的旧摘要当本轮操作；并发子代理 B 卡审批未建页时不抢断 A 的直播，获批真实建页后再平滑切过去。
- **行为口诀** —— **「子代理的浏览器 / 电脑，记在子会话、看要落在宿主 —— 计数按宿主折叠、摘要带引擎与角色；画面跟当前活跃的那个，退场就回到等待，绝不认领陌生页、也不在已退出的子会话名下占锁」**。

---

> [← 返回功能索引](../index.md)
