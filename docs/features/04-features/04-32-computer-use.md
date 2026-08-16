# 4.32 computer use 桌面控制（受管桌面自动化，Windows-only）

> 本模块此前在该文档体系中从未建档（browser use 有 §4.29，桌面端一直无专属模块）；2026-08-12 补齐建档，并把本对话收口的「write 占用回合结束即释放」「SKILL 如实报告规则」「移除 FocusGuard 鼠标穿透」一并落档。实现集中在 `src/main/computer/` + `resources/computer-sidecar/`，`settings.computerUse` 全局开关默认关（关闭即零侵入，引擎侧不注册 MCP）。

- **定位**：computer use 是 browser use 的桌面对称物——让引擎控制本机桌面（启动程序、点按钮、输文本、切窗口、截图验证）。Windows-only：非 win32 直接抛友好错误。与 browser use 共用：MCP 注入、分级审批闸口、写动作自验证、审计只记摘要不落正文。桌面侧特有的则是 UIA/SendInput 侧车 + desktopCapturer 现抓截图 + `write 会话独占`互斥。

## 宿主与侧车
- `ComputerHost` 托管 C# UIA 侧车 `resources/computer-sidecar/DesktopSidecar.cs`（首次运行 csc.exe 编译进 `userData/computer-sidecar/`，源文件指纹未变则跳过；同 notify-sidecar 模式），UIA 树 / Invoke / focus + SendInput 输入注入。
- 截图**不经侧车**：Electron `desktopCapturer` 主屏现抓 → toJPEG(75)、最长边 ≤1568px（预算见 `policy.ts` BUDGET）。
- 上下文预算硬约束：截图 JPEG q75 ≤1568px、树文本 40000 字符上限、回执 200 字符截断；输入文本只记长度、日志/审批卡/历史均不落正文（防泄漏）。

## 工具原语（十一个）
- 由 `policy.COMPUTER_TOOLS` 声明，描述同时承担「使用守则」（playbook）：launch 优先于开始菜单导航、写动作前先 activate 目标窗口、标准桌面应用优先 tree+元素 id、Electron 应用直接 screenshot+坐标、写后 screenshot 验证。
- **read**：`screenshot` / `tree` / `list_windows`（任意会话可用，不抢占）。
- **write**：`click` / `double_click` / `right_click` / `type` / `scroll` / `hotkey` / `activate` / `launch`。
- `launch` 支持 `cdp:true`（Electron 应用 DOM 级接管）：node:net 取空闲端口 → 追加 `--remote-debugging-port` 启动 → 委托 `attachCdpApp`（index.ts 接线 BrowserService 侧，未接线则降级提示不影响启动）。
- 写动作成功后自动 **screen diff 验证**（`[verify]` 屏幕像素变化百分比，见 `screenDiff.ts`）。

## 分级审批闸口
- 所有工具调用（含 MCP 转发）必经本类分级闸口：read 放行 / write 强制审批 / **锁屏下 write 直接拒**（`setLockResolver` 注入的 `isLocked()` 判定；Winlogon 安全桌面下 SendInput/UIA Invoke 静默丢失），不依赖引擎主动发起审批。
- 审批频次精简：「本会话允许」记忆（按工具粒度）+ auto/yolo 免审批档可跳过；**plan 期间即使 auto/yolo 也照旧审批**（只读意图不直通，`isAutoApproveMode` 的 plan 轴，2026-08-12 两轴正交收口）；锁屏硬拒不吃记忆与直通（安全底线）。
- 审批建模为 permission.request（origin `computer:` 前缀），应答由 SessionManager 按 requestId 前缀路由回本类；审批卡动作回放截图用 desktopCapturer 现抓。

## write 会话独占（桌面唯一，多会话互斥）
- **首个过闸 write 的会话获取占用**（`ownerSessionId` 内存态），非 owner 的 write 连闸口都过不了（直接报错含占用会话标识与预计释放时间）；read 不抢占；窗口顶部黄色横幅提示占用中。
- **四路释放**：① 空闲 10 分钟惰性 TTL（`OWNER_IDLE_TTL_MS`）② `releaseSession` 会话关闭回收 ③ **`releaseOwnerForSession` 回合结束回收**（见下）④ `stop` 强制释放。
- **回合结束即释放（2026-08-12 设计遗漏收口）**：占用释放原只有 TTL / 会话关闭 / stop 三路，**回合结束不释放**——codex 等引擎任务结束后会话还开着，占用就一直挂着最长 10 分钟，其它会话的 write 也一直被拒（当时还连带着使主窗一直处于穿透态，见 FocusGuard 一节）。现新增第四路：SessionManager `turn.ended` 事件里调用 `computerTools.releaseOwnerForSession(sessionId)`（`SessionManager.ts:1849`），占用随回合结束**立即释放**；「本会话允许」记忆**保留**（不影响审批体验），TTL / 审批暂停语义不变；非占用会话调用幂等无影响。实现 `ComputerService.ts:227`，单测见 `ComputerService.test.ts`（释放占用 / 保留记忆 / 非占用会话无影响）。

## computer-use SKILL 执行守则
- 托管 skill 在 `prototypes/computer-use-skill/SKILL.md`，投影到 `userData/skills/computer-use/` 与各引擎目录（codex/claude/kimi 是 copy 非 symlink，改源须手动同步 4 份副本或重投影）。
- **如实报告（硬性）规则（2026-08-12 加入）**：每个动作以该次工具调用的**真实返回**为准，返回错误照实转述原文，禁止编造错误原因（如「侧车未连接」「工具离线」这类未验证的解释）；**未发起过调用的步骤禁止声称已执行或已成功**（含「已激活」「已在前台」「已输入」这类中间态）；收到 `unsupported call` / 无此工具时，先自查是否用了工具清单里的完整名（一般带 `mcp__cyberslots-computer__` 前缀），名字不对用全名重试一次，仍失败照实报告并停止，不换着花样猜测性重试。背景：codex 会话曾出现「截图同一分钟成功，却报告 list_windows/activate/click/type 全部 unsupported call、侧车未运行」的矛盾——失败调用从未到达 ComputerService，最可能是引擎中途省略前缀被 core 拒绝后编造了解释，属模型执行纪律问题，故在 skill 里加纪律约束。

## FocusGuard 鼠标穿透（已移除，勿恢复）
- 历史上曾有「占用期间主窗整窗鼠标穿透」的防干扰守卫（FocusGuard + Ctrl+Alt+C 逃生键），防止 agent 的 click/type 误触本窗；配套 `settings.computerUseFocusGuard` 设置与「穿透中横幅」。
- **2026-08-12 按用户决策整体移除**：穿透期间你和 agent 都碰不了本窗，逃避一键（Ctrl+Alt+C）又在部分环境被系统层截获导致「点什么就最小化、只能重启」。用户明确「不要做 CyberSlots 鼠标穿透」。已删除 `FocusGuard.ts/.test.ts`，主进程 `index.ts` / `ipc.ts`（守卫构建、窗口绑定、设置联动）、`settings.ts` 的 `computerUseFocusGuard` 键、`types.ts` 的 `ComputerPanelState.focusGuard`、渲染层穿透横幅 / 设置开关 / i18n 文案全部清理，全仓无残留。**结果**：本窗永不再鼠标穿透；**computer use 现在可以操控 CyberSlots 本窗**（不再被穿透拦截）。保留的既有防护：多会话写占用互斥、回合结束即释放占用、审批体系、渲染层在占用期禁用图片灯箱点击放大（防截图弹窗自扰）。

## 安全与审计
- 统一出口：引擎经 stdio MCP server（零依赖脚本物化到 userData/computer-mcp/server.mjs）→ loopback HTTP（Bearer token）回 ComputerService 执行。
- 审计 scope `computer`：只记动作摘要（动作类型/坐标或元素 id/耗时/成功否），截图、控件树正文、输入文本内容绝不落盘。
- 回滚：全部集中在 `src/main/computer/` + sidecar，`settings.computerUse=false` 时 ensure 直接抛错、引擎侧不注册 MCP，零侵入。

## 2026-08-17 提速 / 可靠性 / 成功率补齐（本对话落地）

### 执行提速
- **UIA tree 短缓存**：`ComputerService.run('tree')` 同 includeShell 参数 150ms 内直接复用上次结果（`TREE_CACHE_TTL_MS=150`）；任何 write 动作执行前 `invalidateTreeCache()`，保证点击/输入后的树是新鲜的。
- **launch 超时放宽**：`ComputerHost.call` 对 `launch` 使用独立 15s 超时（旧动作通用 3s），慢盘/冷启动的应用不再误报超时。
- **审批卡截图复用**：`buildPreview` 复用 1.5s 内的最近桌面截图（`screenshotAt`），连续写动作审批不再每次全屏抓帧。
- **等待工具**：新增 read 级 `wait`（0–15s）与 `wait_for_window`（按标题子串/pid 内部轮询 `list_windows`，500ms–20s），替代模型反复 screenshot/tree 轮询，减少回合与 token。

### 可靠性
- **侧车崩溃自愈**：`ComputerHost.setExitHook` 在侧车意外退出/启动失败时回调 `ComputerService.onHostGone()`——释放 write 占用、清空 screen diff 采样、状态归 error 并推面板；`execute()` 入口双保险检查 `host.running`，发现 status 仍为 running 但进程已死时也触发 `onHostGone`，随后走 `ensure()` 自动重拉。测试覆盖「host 已死 → execute 自愈」与「exit 钩子释放占用/状态归 error」。
- **MCP 转发超时**：computer stdio MCP 脚本 `fetch` 加 180s 超时（审批 120s + 工具/侧车余量），避免主进程挂起时引擎侧无限等待。
- **会话临时文件清理**：`ComputerService.releaseSession` 删除 `computer-mcp/claude-mcp-<sessionId>.json`。
- **screen diff 采样复位**：`releaseOwner` 释放占用时清空 `lastVerifySample`——跨会话或长时间间隔后的首帧只存不比对，避免拿旧屏幕样本误报「屏幕像素变化 N%」。

### 成功率 / grounding（工具面 13 个）
- 新增 read 级：`wait` / `wait_for_window`（见上）。
- **截图坐标自动映射**：`captureScreenJpeg` 记录 `主屏尺寸 ↔ 压缩图尺寸`（`lastShotScale`）；`click/double_click/right_click/type/scroll` 的 x/y 默认按「最近截图坐标」自动换算回真实桌面像素，`space:"screen"` 表示模型给的就是桌面物理坐标（如 `vision.measure origin:"screen"` 的输出）。
- `screenshot` 工具返回图片 + 尺寸说明文本：「主屏 WxH → 已缩放为 w×h；后续坐标默认按本图坐标自动换算，桌面物理坐标请传 space:"screen"」。
- `vision.measure` 的 `origin:"screen"` 屏幕坐标输出同步提示「computer click 请传 space:"screen"」，与 computer 侧 space 契约对齐。

> [← 返回总览](../index.md)
