# 4.163 浏览器与桌面控制稳定性加固（可见性等待事件驱动与 12s 熔断 · 截屏锁屏守卫与空帧重试 · 侧车连续超时看门狗 · 截图超限两档降编与推流日志节流）

> 2026-09-12 落地：针对 `/browser-computer-errors` 扫描发现的线上高频异常（「内置浏览器视图不可见等待超时 ×21」、「未获取到屏幕截图源 ×7」、「侧车请求超时 ×2」），从**功能设计遗漏、超时熔断机制、死锁自愈看门狗、算力损耗与日志雪崩**五个维度全面加固 `browser use` 与 `computer use` 工具服务层底层链路。

- **关联文档**：[04-32-computer-use.md](04-32-computer-use.md)（受管桌面控制）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器面板）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：
  - `src/main/computer/ComputerService.ts`（截屏锁屏前置守卫、空帧立即重试、超限双档降级重编、推流日志节流）
  - `src/main/computer/ComputerHost.ts`（连续超时看门狗机制、进程树杀自愈）
  - `src/main/computer/policy.ts`（超限降档尺寸与质量预算常量）
  - `src/main/browser/BrowserService.ts`（可见性等待事件驱动改造、12s 快速失败熔断器）
  - `src/main/browser/hostTypes.ts`（`BuiltinBrowserHostLike` 事件接口扩展）
  - `src/main/browser/BuiltinBrowserHost.ts`（宿主适配层转发）
  - `src/main/webbrowser/WebBrowserService.ts`（`onAgentViewReady` 一次性订阅与三挂点就绪派发）

---

## 一、问题背景与根因分析（判据：功能设计遗漏与健壮性自愈补齐）

在针对 CyberSlots 运行日志进行错误排查扫描时，发现最近 7 天内 `browser` 与 `computer` 模块共命中 40 条错误，暴露了多处底层机制的设计缺陷：

### 1. 桌面控制：截屏 read 工具缺少锁屏保护与抖动重试
- **现象**：线上单日出现 7 次 `未获取到屏幕截图源` 异常，且持续发生。
- **根因**：系统此前锁屏守卫只规划在推流循环（`streamTick`）和 write 动作闸口（`decideGate`）上，`screenshot` 作为 read 工具被完全放行；而在 Windows 系统下，锁屏或 UAC 安全桌面期间 Electron 的 `desktopCapturer` 无法捕获桌面，必定返回空缩略图（`source.thumbnail.isEmpty()`），导致在 `ComputerService.ts` 抛出通用错误。此外，Windows 驱动在桌面切换/分辨率调整瞬间存在已知间歇性空帧抖动，原逻辑**单次失败即抛错、零重试兜底**。

### 2. 桌面控制：侧车进程“超时不等于恢复”，单线程卡死致全链路瘫痪
- **现象**：侧车 `type` 等动作连续出现 3s 请求超时。
- **根因**：`ComputerHost` 原崩溃自愈链路仅在子进程退出（`exitHook`）时触发；而 C# 侧车（`DesktopSidecar.cs`）运行在单 STA 线程，在执行剪贴板 OLE 操作、`SendKeys.SendWait` 或跨进程 UI Automation COM 调用时若目标窗口无响应，侧车线程将被彻底挂死，但**进程本身存活未退出**。客户端超时仅从 pending 表中移除回调，导致后续发往侧车的全部请求 100% 发生 3s 超时且永不自愈。

### 3. 桌面控制：超预算截图编码后整张丢弃与推流刷屏
- **现象**：4K 高分屏复杂桌面截图失败率高；锁屏期间推流每秒产生多条告警刷屏。
- **根因**：原截图逻辑将主屏缩略图 JPEG 编码后若超出 600k 字符预算（`screenshotDataUrlMaxChars`），直接整张丢弃返回 `undefined`，既浪费了高分屏编码算力，又导致 AI 工具调用直接失败；推流循环每 700ms 取帧一次，持续失败时每帧触发一条 `log.warn`，引发日志雪崩。

### 4. 浏览器：可见性轮询开销与无熔断重试雪崩
- **现象**：线上 7 天内高达 21 次 `内置浏览器视图不可见（「网页」面板未展开或被覆盖层遮挡），等待超时`。
- **根因**：
  1. `builtinSessionPage` 的可见性等待采用 250ms 固定间隔轮询，即便渲染层在 10ms 内完成展开，主进程也必须等待一个轮询周期，存在不必要的延迟；
  2. 面板被设置/审批/赛马等全屏覆盖层遮挡时，AI 引擎若发起重试，主进程在超时后**缺乏熔断机制**，每次调用均强制重新烧满 5 秒等待预算，导致单回合执行耗时呈阶梯式恶化（例如连续调用 4 个浏览器工具需白白耗时 20 秒）。

---

## 二、架构设计与落地细节

### 1. Computer：Screenshot 锁屏前置拦截与空帧即刻重试
- **锁屏硬拒**：在 `ComputerService.ts` 的 `run('screenshot')` 主屏取帧分支前接入 `isLocked()` 判定。若检测到当前系统处于锁屏状态，直接返回友好错误信息：
  ```text
  当前 Windows 会话处于锁屏状态，无法截取屏幕（锁屏画面不出主机，解锁后重试）
  ```
  精准阻断无效的 `desktopCapturer` 取帧。针对带 `handle` 的窗口级截图，因走侧车 `PrintWindow`（不经 `desktopCapturer`，后台合成内容在遮挡下仍可获取），予以放行。
- **空帧立即重试**：`capturePrimaryThumbnail()` 取帧循环引入重试机制（`EMPTY_FRAME_RETRY_DELAY_MS = 250ms`）。首次获取到空缩略图时等待 250ms 重新执行一次 `desktopCapturer.getSources`，两次均空才抛出错误，有效吸收桌面切换瞬态抖动。截图工具、写后验证（screen diff）与推流链路均因此受益。

### 2. Computer：连续超时看门狗与进程树杀自愈
- **看门狗计数器**：`ComputerHost.ts` 引入 `consecutiveTimeouts` 计数器与 `WATCHDOG_TIMEOUT_LIMIT = 3` 阈值。
- **自愈触发**：单次请求超时触发 `reject` 后计数递增；当连续超时达到 3 次时，判定侧车 STA 线程已彻底楔死，立即调用 `killEngineTree(this.child)` 强杀子进程。
- **收尾闭环**：树杀触发进程 `exit` 事件，自然复用既有的崩溃清理逻辑（清空挂起请求、触发 `exitHook`），后续下一次 `ensure()` 调用即可无感拉起全新侧车实例完成自愈，无需自造复杂状态机。
- **计数归零**：`onStdout` 收到任何一条合法响应（即使是应用层 error 回包）即证明侧车主线程仍在正常工作，立即将 `consecutiveTimeouts` 清零。

### 3. Computer：超预算双档降级重编与推流日志节流
- **双档降级流水线**：在 `captureScreenJpeg()` 中，若默认 q75 质量编码后体积超出 600k 字符上限，执行两级渐进式降级：
  1. **降质量**：复用既有缩略图，降为 `SCREENSHOT_FALLBACK_QUALITY = 60` 重新编码；
  2. **降分辨率**：若依然超限，按 `SCREENSHOT_FALLBACK_MAX_DIM = 1024` 重新抓取缩小版缩略图并以 q60 编码；
  3. **兜底丢弃**：两档降级后仍超限时才放弃落盘并记警告日志。大幅降低 4K 复杂桌面的截图失败率。
- **推流日志节流**：`streamTick` 引入 `streamFailing` 状态位。连续取帧失败期间仅在首次记录一条 `log.warn`，后续静默跳过；取帧恢复成功后记录一条 `log.info`，彻底消除 700ms 一条的刷屏污染。

### 4. Browser：事件驱动即刻唤醒与 12s 超时熔断器
- **一次性事件订阅 `onAgentViewReady`**：
  - `WebBrowserService` 维护 `agentViewReadySubs: Map<string, Set<() => void>>`，提供 `onAgentViewReady(sessionId, cb)` 一次性事件监听；
  - 在 `setBounds`（dock 挂载）、`mountTab`（主窗挂载）、`fitPopup`（弹出窗）三处 bounds 零→非零的关键挂载点，统一触发 `maybeEmitAgentViewReady`；派发前先经 `agentViewReady()` 复核视图是否真实可见，杜绝假唤醒。
- **事件驱动替代轮询**：
  - `BrowserService.ts` 的 `waitAgentViewReady` 挂载 `onAgentViewReady` 监听并绑定 `appAttachWaitMs` 超时定时器；
  - 视图一旦变为可见即刻 `resolve` 唤醒，不再需要等待 250ms 的轮询周期；
  - 订阅后增加一步 `if (host.agentViewReady(sessionId)) done();` 兜底检查，严防「初查尚未就绪与订阅挂载之间」极微小时间窗口的竞态漏接。
- **按会话 12s 超时快速熔断**：
  - 当 `waitAgentViewReady` 等满超时后，调用 `tripViewWaitCircuit(host, sessionId)` 在 `viewWaitCircuit` 登记当前时间戳，熔断时长为 `BUILTIN_VIEW_CIRCUIT_MS = 12_000ms`；
  - 熔断生效期间，该会话内后续发起的浏览器工具调用不再重复等待 5 秒，而是以相同文案**即刻抛出错误（快速失败）**；
  - 熔断期内仍每次调用 `host.requestAgentPanel(sessionId)`，保证渲染层覆盖层关闭后的展开重试通道通畅；
  - 熔断器同时监听 `onAgentViewReady`：一旦用户收起覆盖层或展开网页面板，事件触发立即清除熔断记录，自愈解除，会话工具恢复正常执行。

> **架构进一步演进（Commit `978eb9d`）**：在后续实际使用与用户决策中，系统进一步重构升级为「**静默后台优先**」机制（详见 [04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)）：面板不可见时不再强弹面板打扰用户、不再等待视图就绪、不再熔断报错，而是直接改用会话专属的 agent 后台标签页静默运行，并配合 CDP 1280×800 虚拟桌面视口与无 rAF force 直投技术保障后台完整交互能力，旧版强弹面板 IPC 与 `viewWaitCircuit` 熔断器随之彻底废弃。
---

## 三、验证与测试

1. **类型检查**：
   - `npm run typecheck`（主进程 Node + 渲染层 Web 双配置）全量通过，零类型报错。
2. **自动化单测套件**：
   - `npx vitest run src/main/computer`：79/79 测试项全部通过，包含新增的 `screenshot 锁屏状态下直接拒绝` 测试用例。
   - `npx vitest run src/main/browser src/main/webbrowser`：14 个测试文件共 200 项测试全部通过，覆盖：
     - 事件驱动即刻唤醒验证（`waitAgentViewReady · 视图就绪事件即刻唤醒`）；
     - 熔断窗口内快速失败验证（`viewWaitCircuit · 超时后熔断窗口内快速失败`）；
     - 可见性恢复自动解除熔断验证（`viewWaitCircuit · 可见事件到达立即解除熔断`）。
