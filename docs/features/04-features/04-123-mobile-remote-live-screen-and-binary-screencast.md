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
│       ┌───────┴───────┐       │     └──────────────▲─────────────┘     │ │  - 双缓冲 Blob URL 上屏       │ │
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
- **双缓冲图片上屏与句柄销毁**：
  - 维护 `activeBuffer`（0 或 1）；新帧到达后生成新的 Blob URL 挂载到备用缓冲层，图片加载完成（`onLoad`）后翻转当前可见层并触发轻微淡入，随后主动调用 `URL.revokeObjectURL(prevUrl)` 释放旧句柄；
- **手势交互全链路**：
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

> [← 返回功能索引](../index.md)
