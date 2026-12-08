# 4.32 computer use 桌面控制（受管桌面自动化，Windows / Linux-X11 双平台）

> 本模块此前在该文档体系中从未建档（browser use 有 §4.29，桌面端一直无专属模块）；2026-08-12 补齐建档，并把本对话收口的「write 占用回合结束即释放」「SKILL 如实报告规则」「移除 FocusGuard 鼠标穿透」一并落档。实现集中在 `src/main/computer/` + `resources/computer-sidecar/`，`settings.computerUse` 全局开关默认关（关闭即零侵入，引擎侧不注册 MCP）。

- **定位**：computer use 是 browser use 的桌面对称物——让引擎控制本机桌面（启动程序、点按钮、输文本、切窗口、截图验证）。Windows / Linux-X11 双平台（2026-10-15 起，见文末小节）：其余平台直接抛友好错误。与 browser use 共用：MCP 注入、分级审批闸口、写动作自验证、审计只记摘要不落正文。桌面侧特有的则是 UIA/SendInput（Windows）或 xdotool/AT-SPI（Linux）侧车 + desktopCapturer 现抓截图 + `write 会话独占`互斥。

## 宿主与侧车
- `ComputerHost` 托管 C# UIA 侧车 `resources/computer-sidecar/DesktopSidecar.cs`（dist 打包期预编译随包分发 + PE 元数据/asInvoker 清单/图标嵌入，运行时校验 `sidecar.dist.json` 源码 sha1 匹配直接拷贝进 `userData/computer-sidecar/sidecar.exe` 免去本地编译以锁定全网稳定哈希，不匹配或缺失回退 csc.exe 动态编译；同 notify-sidecar 模式），UIA 树 / Invoke / focus + SendInput 输入注入。
- **Linux（2026-10-15 起）**：同目录 Python 侧车 `resources/computer-sidecar/DesktopSidecar.py`（`python3` 直跑、零编译，随包分发即用），xdotool 键鼠注入 + AT-SPI 控件树 + ImageMagick 窗口截图 + xclip/xsel 剪贴板粘贴；平台分流与预检见文末「2026-10-15 Linux/X11 支持」小节。
- 截图**不经侧车**：Electron `desktopCapturer` 主屏现抓 → toJPEG(75)、最长边 ≤1568px（预算见 `policy.ts` BUDGET）。
- 上下文预算硬约束：截图 JPEG q75 ≤1568px、树文本 40000 字符上限、回执 200 字符截断；输入文本只记长度、日志/审批卡/历史均不落正文（防泄漏）。

## 工具原语（十三个）
- 由 `policy.COMPUTER_TOOLS` 声明，描述同时承担「使用守则」（playbook）：launch 优先于开始菜单导航、写动作前先 activate 目标窗口、标准桌面应用优先 tree+元素 id、Electron 应用直接 screenshot+坐标、写后 screenshot 验证。
- **read（5 个，任意会话可用，不抢占）**：`screenshot` / `tree` / `list_windows` / `wait` / `wait_for_window`。
- **write（8 个）**：`click` / `double_click` / `right_click` / `type` / `scroll` / `hotkey` / `activate` / `launch`。
- `launch` 支持 `cdp:true`（Electron 应用 DOM 级接管）：node:net 取空闲端口 → 追加 `--remote-debugging-port` 启动 → 委托 `attachCdpApp`（index.ts 接线 BrowserService 侧，未接线则降级提示不影响启动）。
- 写动作成功后自动 **screen diff 验证**（`[verify]` 屏幕像素变化百分比，见 `screenDiff.ts`）。

## 分级审批闸口
- 所有工具调用（含 MCP 转发）必经本类分级闸口：read 放行 / write 强制审批 / **锁屏下 write 直接拒**（`setLockResolver` 注入的 `isLocked()` 判定；Winlogon 安全桌面下 SendInput/UIA Invoke 静默丢失），不依赖引擎主动发起审批。
- 审批频次精简：「本会话允许」记忆分两档 —— **按工具粒度**（默认最小权限，`${sessionId}|tool:<name>`）与**域级「本会话允许全部」**（用户显式升级，`${sessionId}|computer:write` 覆盖全部 write）；另有 auto/yolo 免审批档可跳过；**plan 期间即使 auto/yolo 也照旧审批**（只读意图不直通，`isAutoApproveMode` 的 plan 轴，2026-08-12 两轴正交收口）；锁屏硬拒不吃记忆与直通（安全底线）。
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
- **截图坐标自动映射**：`captureScreenJpeg` 记录 `主屏尺寸 ↔ 压缩图尺寸`（`lastShotScale`）；`click/double_click/right_click/type/scroll` 的 x/y 默认按「最近截图坐标」自动换算回真实桌面像素，`space:"screen"` 表示模型给的就是桌面物理坐标（原 `vision.measure` 的屏幕坐标联动已随视觉子系统移除）。
- `screenshot` 工具返回图片 + 尺寸说明文本：「主屏 WxH → 已缩放为 w×h；后续坐标默认按本图坐标自动换算，桌面物理坐标请传 space:"screen"」。
- `vision.measure` 的 `origin:"screen"` 屏幕坐标输出同步提示「computer click 请传 space:"screen"」，与 computer 侧 space 契约对齐。
- **写动作工具描述补「首帧只记基线」说明（2026-12-04 追加，文档表述纠正，非行为变更）**：macOS 实测里模型调 `click({id:4})` 后返回 `confirm id=4`，随后追问「工具说明提到 `[verify]` 像素差异，这次怎么没有」。代码行为一直是“首次写动作只存基准帧、第二次起才追加 `[verify] 屏幕像素变化 N%`”（`ComputerService` 的 `lastVerifySample` 语义），歧义出在 `tool schema` 描述只写了「Appends [verify] pixel-diff」却没交代首帧例外。改法（`src/main/computer/policy.ts`，仅描述文本）：`click` / `double_click` / `right_click` / `type` 四条统一改为 “Appends [verify] pixel-diff from 2nd write (1st records baseline).”，`screenshot` 里的相关引用同源；不改任何采样/比对逻辑。验证：`npx vitest run src/main/computer/policy.test.ts src/main/computer/ComputerService.test.ts` 全绿（含 schema 文本断言）；`npm run typecheck` 四段 exit 0。**待用户实测**：让模型连续做两次写动作，第一次回执只有 `confirm …`（无 `[verify]`）、第二次起才带像素百分比 —— 不应再追问说明不一致。

> [← 返回总览](../index.md)


## 2026-08-23 后台模式（不抢焦点 / 不抢鼠标）

> 配合设置页新增「Computer use 操作模式」选择（`settings.computerUseMode: 'foreground' | 'background'`，默认 `foreground`）。MCP manifest 在会话创建时按模式烘焙（`ComputerService.manifestJson → toolsForMode(mode)` 派生 13 工具变体，工具名不变、只改 description 与 `handle/wx,wy` 必要参数）；切模式新会话生效。后台模式硬保证「不动鼠标/不抢焦点」，做不到就报错让用户切前台 —— 绝不在 bg 模式下静默回退前台注入。

### 协议分层降级
- **元素 id 路径**（首选 / 最稳）：click(id) 扩 UIA 模式级联 `Invoke → Toggle → SelectionItem → ExpandCollapse`（侧车 `ClickBg` 内 try/catch 单模式），type(id) 原 `ValuePattern.SetValue` 失败时 **WM_SETTEXT 整段写入**（侧车 `SendMessageTimeout` 2s + `SMTO_ABORTIFHUNG` 防目标进程卡死拖垮侧车）→ 失败再退逐字符 `WM_CHAR`（只追加，依赖目标维护键盘状态机），scroll(id) 新增 id 走 `ScrollPattern.Scroll`，hotkey 仅友好语法 + `{WIN}` 子集走 `PostMessage WM_KEYDOWN/UP`（绝不全局 `SendInput`）。
- **坐标路径必带 handle**：后台裸坐标会被 `WindowFromPoint` 解析到遮挡在最上层的用户窗口、静默点错对象；故坐标动作强制 `handle`（先 `screenshot(handle)` 取窗口图）。
  - 侧车 `capture_window {handle}` —— `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT=2)` 抓 DWM 合成内容（DWM / Chrome / Edge 都能截，被遮挡不影响），最小化 `IsIconic` 报错；`Bitmap` 等比缩到 ≤1568px、JPEG q75 走 GDI+ `EncoderParameters(quality=75)`、`Convert.ToBase64String` 回 `{image, handle, w, h, imgW, imgH}`。
  - 主进程 `screenshot {handle}` case 走 `host.call('capture_window', {handle}, WINDOW_CAPTURE_TIMEOUT_MS=10_000)`，把 `handle + imgW/imgH + winW/winH + windowTitle` 存进 `lastWinShot`，回执 note 告诉模型「传 handle + 本图像素坐标」。
  - `routeBgTarget` 校验：id 直接透传（`{id, bg:true}`）；handle 必须命中 `lastWinShot.handle`（否则报错「使用 handle 坐标前需先对该窗口 `screenshot(handle)` 取图」），按 `winW/imgW × winH/imgH` 把 `args.x/y` 换算成窗口矩形坐标 `wx/wy`。
  - 侧车收到 `{handle, wx, wy}` 后现算 `GetWindowRect` + `ClientToScreen(hwnd, 0,0)`（**动作时计算让窗口移动/缩放后仍按客户区相对坐标命中**），`DeepestChildAt(top, client)` 沿窗口句柄树 `ChildWindowFromPointEx(CWP_SKIPINVISIBLE)` 下钻到最深子窗口（深度优先收敛：循环中 `ScreenToClient` 换算到子窗口客户区继续下钻直到无更深层），再 `PostMessage`：
    - 单击：`WM_LBUTTONDOWN`（`MK_LBUTTON` + `MAKELPARAM` 客户区坐标）→ `WM_LBUTTONUP`（`wParam=0`）
    - 双击：`down/up/dblclk/up`（`WM_LBUTTONDBLCLK`，CS_DBLCLKS 窗口才会处理）
    - 右键：`WM_CONTEXTMENU`（`wParam = 窗口 hwnd`，`lParam = MAKELPARAM(屏幕坐标)`）—— `WM_CONTEXTMENU` 比 `WM_RBUTTONDOWN` 更可靠触发应用自定义菜单处理
    - 滚轮：`WM_MOUSEWHEEL`（`wParam = delta<<16`，`lParam = MAKELPARAM(屏幕坐标)`）—— `lParam` 用屏幕坐标而非客户区坐标（WM_MOUSEWHEEL 特殊）
    - 键击：`WM_KEYDOWN(wParam=VK, lParam=扩展键标志)` → `WM_KEYUP(wParam=VK, lParam=扩展键标志|0x40000000|1)`，通过 `PostKey/PostKeyDown/PostKeyUp` 三个 helper + `IsExtendedKey` 标志位处理
    - 文本：`WM_CHAR(wParam=char, lParam=0)` 逐字符投递
    - 写文本：`WM_SETTEXT(wParam=0, lParam=Marshal.StringToHGlobalUni(text))` 整段 —— 跨进程安全、不依赖键盘状态机

### activate 后台化
- 侧车 `Activate(p)` 在 `bg:true` 分支中只 `ShowWindow(SW_SHOWNOACTIVATE)` 恢复最小化（不改 z 序、不抢焦点），未最小化时什么都不做并回执 `mode:"no-activate"`；**绝不再调用** `SetForegroundWindow` / `BringWindowToTop` / `AttachThreadInput`。主进程 activate case 按 `result.mode` 分两态文案：`"已恢复窗口（后台模式：不抢占焦点）：{title}"` / `"窗口未最小化，后台模式不改变焦点与层级：{title}"`。

### 写后验证跟随窗口
- 主屏 diff 在被遮挡目标上必然误报「几乎无变化」；`verifyScreenChange()` 在 `isBg() && lastWinShot` 时改走 `captureWindowSample(handle)`：再次 `host.call('capture_window', {handle})` 取回 base64，`nativeImage.createFromBuffer(Buffer.from(b64,'base64')).toBitmap()` 解码，复用既有 `sampleBitmap/diffPercent` 采样管线做窗口级 diff，回执 `[verify] 窗口像素变化 N%`；截不到（窗口已关）清空 `lastWinShot` 回退主屏路径。

### 关键约束（探测实测）
- **侧车保持 DPI-unaware**：未声明 awareness 的侧车进程虚拟化坐标空间 == Electron DIP 空间（`pointerCoords` 在 `Electron screen.getPrimaryDisplay().size` DIP × `desktopCapturer.getSources thumbnailSize` 物理 比例映射下自洽）；**严禁**加 `SetProcessDpiAwareness`，否则 125%/150% 缩放下点击偏移 1.25/1.5 倍。这是本任务最重要的环境依赖发现。
- **GetClientRect 出参是 RECT 不是 POINT**：早期误传 POINT 类型导致读到 `left/top=0`、客户区尺寸永远为 0。修复：单独 P/Invoke 别名 `GetClientRectRECT(IntPtr, out RECT)` 强制 RECT 出参；侧车 `TryGetClientSize` helper 走正确类型并返回 `(int w, int h)`。
- **Win10 22H2 记事本正文 Edit UIA 模式 `patterns=0`**：ValuePattern 不可用，WM_SETTEXT 是可靠兜底（PowerShell `WM_SETTEXT` 实测 `textlen 0→22`）；记事本标题=首行文本让回执「`bg settext → 「hello bg」`」成为写入成功的客观证据（无需做视觉验证）。
- **跨进程焦点控制不可靠**：bg hotkey 修饰键组合在多数应用上 `GetKeyState` 读不到键盘状态（PostMessage 不修改 async key state）；单非修饰键 enter/esc/tab/F5 较可靠，文档显式记下此约束。

### 文件
- `src/shared/types.ts` — `ComputerUseMode` 类型 + `AppSettings.computerUseMode` 字段
- `src/main/config/settings.ts` — 默认值 `'foreground'` + sanitize
- `src/main/computer/policy.ts` — `toolsForMode(mode)` 导出 + `bgVariant` 内部实现 + `schemaProps` 类型守卫
- `resources/computer-sidecar/DesktopSidecar.cs` — `capture_window` + `ClickBg/HotkeyBg` + 14 个新方法 + POINT + WM_SETTEXT/SMTO_ABORTIFHUNG + 6 个 P/Invoke
- `src/main/computer/ComputerService.ts` — `isBg()` + `routeBgTarget` + `lastWinShot` + `captureWindowSample` + `WINDOW_CAPTURE_TIMEOUT_MS=10_000` + 各分支 bg 路由 + activate bg 文案分支
- `src/renderer/src/i18n.ts` — zh+en 各 5 个键（`computerUseModeLabel/Hint/Foreground/Background/BgHint`）
- `src/renderer/src/components/SettingsView.tsx` — computerUse Toggle 行后插入模式选择卡（照 browserUseMode select 写法）
- `scripts/probe-computer-bg.mjs` — 真实侧车 E2E 探针（esbuild + csc + 端到端 launch/capture/tree/bg type/bg click/bg activate/bg hotkey）

### 已知限制（写入 description 与设置页 hint）
- Electron/Chromium 目标对 PostMessage 鼠标/键盘可能不响应（引导 `launch cdp:true` 切 browser 工具集）
- DirectX/UWP/某些硬件加速窗口 `PrintWindow` 可能黑图或失败（侧车回执报错让模型重试）
- bg hotkey 修饰键组合在多数应用上 `GetKeyState` 读不到键盘状态（单非修饰键 enter/esc/tab/F5 较可靠）
- bg type 的 `WM_CHAR` 只追加不清空（ValuePattern / WM_SETTEXT 是整段替换）
- 最小化窗口 `PrintWindow` 多半失败（IsIconic 走错误路径，引导 activate 后台模式只恢复不抢焦点）
- 带 RDP 断开 / 无输入站连接环境下 `SendInput` / `SetCursorPos` 被系统拒绝（probe 验证的是协议层与语义层，前台模式行为不受影响）

### 验证
- `npm run typecheck` 双配置通过（`historySeed.ts` / `WebBrowserService.ts` 两处报错为仓库预存问题，git diff HEAD 确认本对话未碰）
- `npx vitest run src/main/computer` 75/75 通过（policy 25 + ComputerService 44 + mcpServerScript 6，其中 bg 变体 4 例 + bg 路由 7 例为新增）
- `node scripts/probe-computer-bg.mjs` ALL PASS —— 真实 csc 编译侧车 + 真实 notepad 端到端：capture_window b64 image 36756 字节非平凡、bg type 文本落盘（窗口标题变化作为客观证据）、bg click 回执含 `bg`、bg activate `mode:"no-activate"`、bg hotkey 回执含 `bg posted hotkey`

## 2026-09-12 稳定性与容错加固（锁屏截屏硬拒 · 空帧重试 · 侧车看门狗 · 降档重编 · 日志节流，详见 §4.163）

> 针对 `/browser-computer-errors` 线上错误扫描中暴露的截屏踩空帧、侧车单线程挂死不自愈、超限丢弃与刷屏问题进行系统性收口。

### 1. Screenshot 锁屏守卫与空帧立即重试
- **主屏取帧锁屏硬拒**：`ComputerService.ts` 主屏截图前先测 `isLocked()`；若会话处于锁屏状态直接返回友好错误「当前 Windows 会话处于锁屏状态，无法截取屏幕（锁屏画面不出主机，解锁后重试）」，不再走到 `desktopCapturer` 抓取 Winlogon 安全桌面导致空缩略图异常；带 `handle` 的窗口截图走侧车 `PrintWindow` 仍可工作，刻意放行。
- **空帧立即重试**：`capturePrimaryThumbnail()` 遇到空缩略图时延时 250ms（`EMPTY_FRAME_RETRY_DELAY_MS`）重新枚举 `desktopCapturer.getSources` 一次，吸收显示器切换与驱动瞬态抖动，推流与写后验证同步受益。

### 2. 侧车连续超时看门狗自愈
- **死锁树杀重拉**：`ComputerHost.ts` 引入 `consecutiveTimeouts` 计数器与 `WATCHDOG_TIMEOUT_LIMIT = 3` 阈值；当侧车因剪贴板 OLE / SendKeys / UIA COM 跨进程调用陷入未响应导致请求连续 3 次超时时，立即调用 `killEngineTree` 树杀侧车进程，借由 `exitHook` 既有重拉机制完成重启自愈；任一响应到达即重置计数。

### 3. 截屏超限双档降级重编与推流日志节流
- **超限降档重编**：`captureScreenJpeg()` 超出 600k 字符预算后不再整张丢弃，先降为 q60 质量重编，仍超再降为 1024px 缩略图重编，全档仍超才丢弃，大幅改善高分屏复杂桌面截图成功率。
- **推流日志节流**：连续取帧失败期仅记录首条 `log.warn`，恢复时记 `log.info`，消除 700ms 逐帧刷屏。

详见独立模块文档 [04-163-browser-and-computer-stability-and-watchdog.md](04-163-browser-and-computer-stability-and-watchdog.md)。

## 2026-09-13 侧车防杀软误报加固（PE 元数据与 asInvoker 清单嵌入 · 打包期预编译随包分发 · 源码 SHA1 指纹核验直接拷贝 · 全网同哈希免编译，功能设计遗漏与防护机制完善）

> 针对用户反馈「computer use 写入 userData/computer-sidecar/sidecar.exe 被奇安信等杀毒软件报毒」的问题，从 **PE 元数据补齐、清单/图标嵌入、打包期预编译随包分发、稳定哈希信誉沉淀与运行时指纹对账直接拷贝** 五个维度彻底加固桌面侧车安全信誉架构。

### 1. 问题背景与根因分析（判据：功能设计遗漏与防护机制收口）
- **现象**：用户在开启或使用 computer use 时，本地杀毒软件（如奇安信、微软 Defender 启发式等）将 `%APPDATA%\CyberSlots\computer-sidecar\sidecar.exe` 识别报毒并告警阻断。
- **根因**：
  1. **裸 PE 启发式扣分重**：`DesktopSidecar.cs` 原先仅作为源码文件随包放置在 `resources/` 下，首次启动时主进程调用本地 `csc.exe` 进行纯裸编译——无 `AssemblyTitle`/`Company`/`Product`/`FileVersion` 版本资源，无 win32manifest 清单，无 win32icon 图标，直接触发杀软针对“无签名、无版本资源、动态在 AppData 落地生成并由父进程管道调起”的典型木马 PE 特征扣分；
  2. **每次编译哈希动态随机（MVID 漂移）**：旧版 .NET Framework 自带的 `csc.exe` 每次编译均会在 PE 头部生成随机 GUID（MVID），导致每台机器、每个用户即便源码一模一样，编译出来的 `sidecar.exe` 二进制 SHA1 / SHA256 也全网各异。这使得全网无法沉淀该程序的安全信誉，且向杀毒软件厂商（如奇安信软申 softclaim 平台、微软 Defender portal）提交误报排除加白时无法全员受益；
  3. **底层行为特征与 RAT 高度重合**：侧车核心职责即包含 `SendInput`/`SetCursorPos` 模拟键鼠输入、`PrintWindow` 窗口后台截屏、UI Automation 全局控件树遍历，天然落在安全软件行为监控的敏感情报面。

### 2. 架构设计与落地细节

#### ① PE 程序集元数据注入（`resources/computer-sidecar/DesktopSidecar.cs`）
在 C# 源码头部补全标准程序集特性，消灭版本资源为空的扣分项：
- `AssemblyTitle("CyberSlots Desktop Sidecar")`
- `AssemblyProduct("CyberSlots")`
- `AssemblyCompany("CyberSlots")`
- `AssemblyVersion("0.1.0.0")`
- `AssemblyFileVersion("0.1.0.0")`
- `AssemblyCopyright("Copyright (c) CyberSlots contributors")`
- **纯 ASCII 守卫**：版权与元数据全部采用纯 ASCII 英文，防止部分宿主环境使用旧版 csc 按本地 ANSI 代码页编译时产生中文字符乱码或编码异常。

#### ② asInvoker 清单与品牌图标嵌入（`resources/computer-sidecar/sidecar.manifest` / `icon.ico`）
- **应用程序清单**：新增 `sidecar.manifest`，显式声明 `requestedExecutionLevel level="asInvoker" uiAccess="false"`，告知操作系统和杀软该子进程仅以调用者普通权限运行、不申请管理员提权；
- **严格维持 DPI-unaware 契约**：清单内**严禁**声明 `<dpiAware>` 或 `<dpiAwareness>`——侧车进程必须维持操作系统默认 DPI 虚拟化空间，确保其坐标与 Electron DIP 空间自洽（若被误设为 DPI-aware，在 125%/150% 缩放下将导致键鼠点击坐标发生倍数偏移）；
- **编译参数集成**：`ComputerHost.ts` 动态编译参数追加 `/win32manifest` 与 `/win32icon:resources/icon.ico`（仅在文件真实存在时追加，文件缺失时优雅略过，绝不炸编译）。

#### ③ 打包期预编译随包分发（`scripts/build-sidecar.mjs` / `scripts/dist.mjs`）
- **构建阶段前置预编译**：新增独立编译脚本 `scripts/build-sidecar.mjs`，接入 `scripts/dist.mjs` 分发构建流水线；
- **全网统一稳定哈希**：在构建打包机上统一调用 csc.exe 产出 `resources/computer-sidecar/sidecar.exe`，打包随安装包直接分发至目标用户的 `process.resourcesPath/computer-sidecar/`；
- **指纹文件生成**：自动提取 `DesktopSidecar.cs` 源码的 SHA1 指纹写入 `sidecar.dist.json`，与预编译二进制协同发布；若环境缺少 csc.exe，脚本仅发出 warning 告警而不阻断打包流程，保证 CI 兼容性。

#### ④ 运行时指纹对账与直接拷贝（`src/main/computer/ComputerHost.ts`）
- **启动优先校验指纹直接复制**：`ComputerHost.ensureExe` 在启动前置阶段，优先读取 `sourceDir` 下的 `sidecar.dist.json` 与 `sidecar.exe`；
- 计算当前 `DesktopSidecar.cs` 源码文件的实时 SHA1 指纹；若与 `sidecar.dist.json` 记录严格一致且预编译 exe 存在：直接通过 `copyFileSync` 拷贝至 `userData/computer-sidecar/sidecar.exe`，**彻底跳过本地编译步骤**；
- **全量用户一致稳定哈希**：所有用户运行的均是打包机统一定版的同一份二进制产物，拥有恒定不变的 SHA1 哈希值。开发者或团队只需向杀毒厂商误报通道提交一次样本加白，即可直接覆盖全量用户，彻底终结单机误报死循环。

#### ⑤ 源码漂移自动回退动态编译兜底
- 若用户处于开发调试环境、本地对 `DesktopSidecar.cs` 源码做了二次修改、或安装包中预编译文件损坏/丢失：指纹校验失配后，系统自动且平滑地回退至原有 `csc.exe` 本地动态编译管线；
- 回退编译依然享有元数据、清单与图标参数注入保护，确保开发自测环境与低配环境始终具备完备的可用性保障。

### 3. 验证结果
- **预编译执行验证**：执行 `node scripts/build-sidecar.mjs`，成功调用 64 位 `csc.exe` 编译生成 `resources/computer-sidecar/sidecar.exe` 与 `sidecar.dist.json`，源码 SHA1 指纹记录正确；
- **PE 元数据校验**：PowerShell 读取生成的 `sidecar.exe` 的 `VersionInfo`，验证 `ProductName=CyberSlots`、`FileDescription=CyberSlots Desktop Sidecar`、`CompanyName=CyberSlots`、`FileVersion=0.1.0.0`、`LegalCopyright=Copyright (c) CyberSlots contributors` 均已完整且标准地嵌入 PE 资源区；
- **侧车功能冒烟测试**：通过 Node.js 脚本直接拉起生成的 `sidecar.exe` 并通过 stdio JSON Lines 通道发送 `list_windows` 指令，顺利收到 `id: 1` 且包含 15 个活跃桌面窗口的正确回执，耗时在毫秒级内，无任何异常抛出；
- **全项目类型检查**：运行 `npm run typecheck`，主进程 Node 与渲染层 Web 双配置无缝编译，类型 100% 零错误通过。

## 2026-10-15 Linux/X11 支持（Python 侧车 · 平台分流 · 超时按平台分档）

> 用户提请「linux 里怎么支持 computer use？同目录下有 computer use demo 的几个开源项目见」→「按最佳方案处理好」→「用 apt 装」。判据为**功能设计遗漏（平台扩展）**：computer use 自建立起只按 Windows 单平台规划——`ComputerService.ensure()` / `remoteInput()` 对非 win32 直接抛「目前仅支持 Windows」（`/browser-computer-errors` 错误扫描在 10-11 日志实测 14 次命中），侧车只有 C# UIA 一份实现。Linux/X11 的能力面其实对称可做，本次与 Windows 版讲同一套协议补齐。

### 1. Linux 侧车（`resources/computer-sidecar/DesktopSidecar.py`）

- **同协议同方法面（契约 411）**：与 C# 侧车同一 stdio JSON Lines 协议（`{"id",method,params}` → `{"id",result|error}`），方法全量对齐：`get_screen_size` / `list_windows` / `activate` / `click` / `double_click` / `right_click` / `type` / `scroll` / `hotkey` / `get_tree`（别名 `tree`）/ `capture_window` / `launch`；平台分流只改「启动计划与超时档位」，wire 协议零分叉。
- **依赖分层（缺了只降级对应方法，不整体拒启）**：xdotool（必备：键鼠注入与窗口管理）；ImageMagick `import`/`identify`（窗口截图）；xclip/xsel（剪贴板粘贴，缺则回退 `xdotool type` 逐键输入）；python3-pyatspi（AT-SPI 控件树，缺则仅 `tree` 报错并引导改用坐标路线）。
- **bg 模式诚实降级**：id 级动作走 AT-SPI Action / setTextContents（真后台，不抢焦点）；handle 坐标 / bg scroll / bg hotkey 明确报错，绝不静默回退前台注入。
- **关键坑（真机实测修复）**：xprop `_NET_CLIENT_LIST` 输出为 `# 0x…` 无 `=` 格式（按 `=` 解析会让 list_windows 恒空）；pyatspi 2.46 坐标常量名是 `DESKTOP_COORDS`（误用 `DESKTOP_COORD_SYS` 导致控件树恒空）；AT-SPI 对未展开菜单项返回 INT_MIN 哨兵坐标必须过滤；树性能经「零窗口应用跳过 + `_NET_ACTIVE_WINDOW` pid 活动应用优先 + STATE_SHOWING 子树剪枝」从 3.5s 截断降到 0.2s 全量；Python `str.isalpha()` 对 CJK 返回 True（键名合法性改显式 ASCII 判定，`win+下` 类非法键名正确报错）。
- **环境前提**：GTK 应用需装 `python3-pyatspi` 且开 `toolkit-accessibility`（XFCE 实测）才暴露 AT-SPI 树；新起 GTK 应用注册进 AT-SPI 注册表有 1–2s 延迟（模型侧靠 wait_for_window + tree 重试自然覆盖）。

### 2. 平台分流与预检（`ComputerHost.ts` / `ComputerService.ts`）

- `ComputerHost` 平台分流：win32 走原 csc 编译链；linux `spawn python3 DesktopSidecar.py`（零编译，随包分发即用）。
- 纯函数 `planLinuxSidecar(env, deps, sourceDir)`：Wayland 硬拒（提示登录界面切 X11 会话）→ DISPLAY 为空拒绝 → python3 / xdotool 缺一即拒（错误文案带 `sudo apt install` 提示）→ 脚本缺失点名路径；`probeLinuxDeps()` 做 `--version` 探测。
- `ComputerService` 门禁放开为 win32||linux（其余平台错误文案「目前支持 Windows 与 Linux（X11 会话）」）；`BROWSER_LAUNCH_BASENAMES` 补 Linux 发行版包名变体（google-chrome / google-chrome-stable / chromium-browser / brave-browser / microsoft-edge / microsoft-edge-stable），launch 走内置浏览器 CDP 接管的识别跨发行版可用。

### 3. 请求超时按平台分档（契约 411）

- 新增 `LINUX_ACTION_TIMEOUT_MS = 10s` / `LINUX_TREE_TIMEOUT_MS = 15s`；Windows 维持动作 3s / 树 5s；`launch` 两平台同为 15s。
- 默认超时收口纯函数 `defaultRequestTimeoutMs(method, platform)` 单一真源；看门狗（连续 3 次超时树杀自愈）语义不变。
- 依据：侧车日志实测 Linux 两次 3s 假红（Android Studio 冷启动索引期 click/double_click，侧车并未楔死、下一拍即恢复）——高负载下 X 往返会被拖过 Windows 档。

### 4. 验证与待实测

- `npx vitest run src/main/computer/` 92/92 通过（`ComputerHost.test.ts` 10 例：planLinuxSidecar 六分支 + defaultRequestTimeoutMs 四例；契约 203 能红口径写入头注释）；`npm run typecheck` 全链通过。
- 本机 X11 真机探针逐方法实测侧车全通过（list_windows / tree / click / type / hotkey / capture_window / launch）；日志回看 10-14 应用内真实会话已跑通全链路（大量 `ok:true`）。
- **待用户实测**：应用内端到端闭环（设置开 computer use → 让 AI 跑 tree → 点元素 id → 截图验证）。

## 2026-10-28 审批两档授权：按工具最小权限 + 域级「本会话允许全部」（功能设计遗漏补齐）

> 用户在 pi 会话里跑电脑任务时发现 `activate → click → type → hotkey → scroll` 每换一种写工具就要重新授权一次（工具粒度记忆按 `${sessionId}|tool:<name>` 归键，允许 click ≠ 允许 type）。确认方向：**保留按工具的最小权限档**，另加一档只为本会话升级到整个电脑控制域的授权。

### 实现

- **两档记忆键并存（`src/main/computer/policy.ts`）**：按工具 `grantKey()` = `${sessionId}|tool:<name>`（默认，最小权限）；域级 `writeAllGrantKey()` = `${sessionId}|computer:write`（不带工具名，覆盖全部 write 及将来新增写工具；按会话前缀隔离，`releaseSession`/`stop` 的 `deleteSession` 一并清；只在内存、不持久化）。`ComputerService.execute()` 的直通判定改为「按工具键 **OR** 域级键」，锁屏硬拒仍先于记忆生效。
- **审批卡第 4 档（`src/main/computer/ComputerService.ts`）**：选项 `allow_session_all`（`kind: 'allow_always'`，`description` 自述覆盖范围「本会话内放行全部电脑写操作（点击 / 键入 / 快捷键 / 启动程序）」）。**刻意追加在数组末尾**：桌面 PermissionSheet 按数组下标给数字快捷键（1/2/3 = 允许 / 本会话允许 / 拒绝），插在拒绝前面会让按 3 从「拒绝」变成「放行全部」。
- **应答归键（`src/main/infra/approvalBroker.ts`）**：`ApprovalRequest` 增 `allKey`，`ALLOW_SESSION_ALL_OPTION_ID = 'allow_session_all'`；`answer()` 判通过并写 `allKey`（`allow_session_all` 不写按工具键）；未提供该档的服务（browser）行为不变。
- **手机端四档布局（`mobile/src/components/ApprovalCard.tsx`）**：非提问卡动作超过 3 枚时改两列网格（`grid grid-cols-2`），避免单行 4 枚把中文标签挤成竖排两行；动作排序仍按契约 482（`allow_once > allow_always > 其余` 稳定排序）。
- **不改的边界**：锁屏硬拒、write 会话独占、120s 审批超时、回合结束释放占用、会话关闭/stop 清记忆、auto/yolo 直通（引擎支持时）、plan 期间照旧审批；浏览器工具不覆盖（另有按站点/uid 的授权体系）。

### 引擎覆盖面

审批闸口在主进程 `ComputerService`，与引擎无关：接了电脑控制 MCP 的 `pi` / `codex` / `omp` / `claude` 共用同一张卡与同一套键；`kimi`（KAP 无 per-session MCP 注入面）/ `opencode`（共享 serve）/ `dsh`（共享 web）/ `antigravity`（冻结）电脑控制降级关闭，不会弹这张卡。pi 只有 `default` 权限档（引擎无逐工具审批面），因此这档对 pi 会话收益最大。

### 验证

- `npx vitest run src/main/computer/policy.test.ts src/main/infra/approvalBroker.test.ts src/main/computer/ComputerService.test.ts` → 93 例全绿；手机端 `ApprovalCard.test.tsx` 与桌面 `PermissionSheet.*` 同轮通过。
- 新增用例：四档顺序（含「拒绝仍是第 3 位」）、一次授权覆盖 click/type/hotkey/scroll/launch、按会话隔离、回合结束不清记忆、`releaseSession` 清空域级记忆、锁屏硬拒不吃域级记忆、域级键与工具键不同域且可被 `deleteSession` 清。
- **待用户实测**：真实会话点「本会话允许全部」后，后续写工具不再弹卡；换会话重新审批。

## 2026-10-30 同类项目收口（R1 截图字节去重 · R2 图像坐标越界校验）

> 「computer use demo」同类项目 4 项对抗审核见（R1–R4）中的 R1/R2 落地：R1 见同类 截图管线的逐帧哈希去重，R2 见同类 `_point` 的坐标域校验（`0 <= x < clientWidth`）。R3 截断代理对安全截断见 [§4.341](04-341-utf16-surrogate-safe-truncation.md)，R4 find 工具对抗审核结论暂缓（重启条件见审核记录）。

### R1 截图字节去重（同帧省图降图像 token，见同类）
- **`dedupShot`（`ComputerService.ts`）**：按会话+目标归键（主屏 `screen` / 窗口 `win:handle:imgW×imgH`，分辨率变化即不同帧），对 base64 串做 sha256（等价于对字节做哈希）与上一帧比对 —— 逐字节相同 → 只回文本省图。**连省 2 次（`SHOT_DEDUP_MAX_STREAK=2`）后强制回图**：JPEG 有损压缩下画面细微变化可能不被体现，封顶陈旧度（模型最多隔着 2 帧没看到新图）；省图回执明示「连续第 N 次省图 + 连省上限 + JPEG 有损」。
- **边界**：blank 灰图（被遮挡/GPU 直出的近纯色废图）不判不存（纯色图压缩后本就极小，且不该作为比对基准）；空 sessionId（外部 MCP 调用方无会话）不参与；`onHostGone` / `stop` 全清，`releaseSession` 按会话前缀清（跨会话/长时间间隔首帧只存不比对）。
- **与同类实现差异**：同类实现 无连省封顶（静默省图会让模型永远看不到变化），本端加了封顶；按会话归键避免多会话互踩。

### R2 图像坐标越界校验（越界报错取代静默走偏假成功，见同类 `_point`）
- **根因**：坐标越界此前直透侧车，Windows `SetCursorPos` / Linux `xdotool mousemove` 被 OS 静默钳到屏幕边缘，回执仍原样回显请求坐标 —— **静默走偏 + 假成功回执**；后台 handle 路径越界仅由侧车客户区校验兜底且发生在审批之后、无图尺寸无恢复提示。同类实现 对越界坐标直接 `ToolError` 并给恢复提示，明显更优。
- **`checkImagePoint`（`policy.ts` 纯函数，vitest 直测）**：x/y 均为数值且 `0<=x<w`、`0<=y<h`（**严格小于** —— `x=shotW` 换算出的 `screenW` 已出最后一列像素域）才合法；小数合法（侧车取整落点）；非数值 → 不校验（交各工具必填参数校验收口）。文案 ≤200 字（`BUDGET.confirmMaxChars`），含 kind（截图/窗口截图）、有效范围（`0–W-1，0–H-1`）与「核对后重试或重新截图」恢复提示。
- **两个校验点**：① `shotSpaceError` —— 前台 `space:'shot'` 且有截图基准时，raw x/y **先对照 `shotW×shotH` 再换算**（click/double_click/right_click/type/scroll 五工具统一接入；type 的无坐标 focused 分支与 id 分支不受影响）；② `routeBgTarget` —— 后台 handle 坐标换算 wx/wy 前先对照 `imgW×imgH`（先验域后换算，避免换算取整的边界假错）。
- **禁改边界（对抗审核钉死）**：默认 `space:'screen'` **绝不校验** —— 多屏左置负坐标、副屏坐标 > 主屏宽都是合法桌面坐标（screenW 仅主屏）；无 `lastShotScale` 时**跳过而非报错**（「原样透传兜底」既有语义，测试钉死）；侧车客户区校验（含标题栏/边框）仍是 backstop，本项不宣称修复其假错。
- **同步提示**：主屏/窗口截图回执 note 与 `policy.ts` x/y schema 描述补「有效 0–W-1，越界报错」；`lastShotScale` 不随占用释放清除已注明（仅作换算/校验基准沿用，无安全面）。

### 验证
- `npx vitest run src/main/computer/policy.test.ts src/main/computer/ComputerService.test.ts` → **94/94 全绿**。新增 8 例：`checkImagePoint` 单测 3 例（域内/边界/小数通过；严格小于与负数/NaN 报错且文案含范围与恢复提示；非数值跳过）；集成 5 例（shot 越界 click/type 报错且不调侧车、screen 空间负坐标透传、type focused 分支不受影响、bg handle 越界报错、bg 边界 `(imgW-1,imgH-1)` 不误伤）。R1 去重既有用例同轮全绿。
- `npm run typecheck:node` 本次改动路径零报错（16 条报错全在并行会话 WIP 文件 `src/main/app` / `src/main/composition` / `src/main/remote/adaptedRpcHandler.ts`）；`oxlint` 定向 0 错误（1 条存量 warning：`COMPUTER_TOOLS` 导入未用，HEAD 即如此）。
- **待用户实测**：① 同一画面连续 screenshot 不再重复下发整图（第 3 次起强制回图）；② 模型给出截图外坐标（如 `x=1600` 对 1568px 图）时收到「超出截图范围」错误，而非点击屏幕边缘后假成功。

## 2026-11-18 工具层错误扫描 5 项根因收口（标点键与 `++` 组合键 · xdotool 同坐标死等 · 侧车生命周期误报 · 导航期 CDP 错误分级 · 诊断脚本槽位隔离）

> 用户先跑 `/browser-computer-errors` 扫描 browser / computer 工具层报错，再要求「全部处理好」。15 个主进程日志分片（2026-11-04 ~ 2026-11-18）共命中 77 条，交叉补查 `web.*` 与 `renderer-*` 盲区后定位 5 项真实问题。判据：**友好键名表只按字母 / 数字 / `f1`–`f24` / 编辑键规划，漏了 OEM 标点、X11 下划线 keysym 与末尾 `++`** 属功能设计遗漏补齐；其余 4 项为纯实现缺陷（`xdotool --sync` 语义误用、主动停机与意外崩溃共用同一条 exit 分支、并发启动未合并等待、导航期上下文销毁被当致命错误、诊断脚本单 HOME 假设）。

### 1. 友好键名补标点键与末尾 `++`（`DesktopSidecar.py` / `DesktopSidecar.cs`）

- **根因（功能设计遗漏）**：双端 `hotkey` 友好语法只认 `a-z` / `0-9` / `f1`–`f24` / 方向与编辑键。`ctrl+-`（缩小）、`ctrl+=`（放大）、`ctrl+/` 这类常用组合一律报「非法键名」（日志实测 `minus` ×2、`-` ×1），`Page_Down` 这种 X11 keysym 写法也因带下划线被拒（×2）。
- **落地**：双端同批补 12 组 OEM 标点键（`-`/`minus`/`hyphen`、`=`/`equal`/`equals`/`plus`、`,`、`.`、`/`、`;`、`'`、`[`、`]`、`\`、`` ` ``）与小键盘键名（`add`/`subtract`/`multiply`/`divide`/`decimal`），查表前统一小写并剥离下划线；抽出 `_split_friendly_tokens` / `SplitFriendlyTokens` 把末尾连续 `++` 归一为 `plus`，同时保留 `ctrl+` 仍报空键、`ctrl++a` 仍表示 `Ctrl+Shift+A`。
- **锚点**：新增 `src/main/computer/DesktopSidecar.test.ts` —— 真 `python3` 进程打桩验证键序，并静态比对 Python `XKEYS` 与 C# `LookupFriendlyKey` 键表对等（守契约 411 双平台同源）。

### 2. 坐标注入去掉 `--sync`（同坐标死等）

- **根因（纯 bug）**：`xdotool mousemove --sync` 的语义是「等指针**离开**原坐标」，指针已在 `(x, y)` 时不产生位移即死等到侧车超时 —— 日志 13 次 4s 超时**全部**落在前一次成功动作的同一坐标上（连点同一按钮、连续滚轮翻页），且超时后真正的 `click` / 滚轮动作根本没发出。
- **落地**：新增 `_mousemove_argv(x, y)`：去掉 `--sync`（XTest 在同一连接上天然按序 FIFO），负坐标（多屏左置）自动插 `--` 防被当成选项解析。
- **锚点**：`DesktopSidecar.test.ts` 断言连续两次同坐标调用不带 `--sync`、负坐标命令带 `--`。

### 3. 主动停机不再误报崩溃 + 并发启动合并等待

- **根因（纯 bug ×2）**：① `ComputerHost` 的 `child.once('exit')` 无条件打 `warn 'sidecar exited'` 并触发 `exitHook`，正常退出被当崩溃（日志 9 次，全部紧跟 `stopping sidecar` 10–30ms），把刚置 `off` 的服务刷回 `error`；② `ComputerService.ensure()` 的 `starting` 分支只 `await host.ensure()`，并发调用方在 `host` 就绪、`mcp` 未就绪的间隙读到 `starting` 即假报「受管桌面未就绪：starting」。
- **落地**：exit 回调先判 `this.child === child` —— 主动 `stop()` 摘除只记 debug 且不 `rejectAll` / 不调 `exitHook`，意外退出与看门狗杀掉仍走崩溃路径（标 `crashed` + warn + 回调）；`ensure()` 引入 `ensureInFlight`（并发调用共用同一启动 Promise，等 `host` + `mcp` 双双落位）与 `lifecycleGen`（`stop()` 推进代次，跨代启动结果不回写状态）；`onHostGone()` 在 `off` 态早退。
- **锚点**：`ComputerHost.test.ts` 用真 `node` stdio JSONL 桩进程断言「正常停机零 warn 零 `exitHook` / 意外退出必 warn 必回调」；`ComputerService.test.ts` 断言「`mcp.ensure()` 挂起期间并发 `execute()` 仍等到 `running`」与「`ensure` 中途 `stop()` 终态恒 `off` 且无残留 error」。

### 4. 导航期 CDP 上下文销毁分级（`src/main/browser/builtinCdpBridge.ts`）

- **根因（纯 bug）**：跨文档跳转会销毁旧执行上下文，Playwright 内部探测抛 `Execution context was destroyed` / `Cannot find context with specified id`，此前被统一打成 `warn 'browser.host' cdp command failed`（日志 13 条，工具本身均 `ok:true`）并回通用文案，既制造噪音也误导排查方向。
- **落地**：新增 `benignNavigationCdpError()` 白名单识别这两类，命中降 `debug`（`cdp context gone during navigation`）并按**固定协议常量**回包，绝不透传 `err.message` / URL / token；其余错误保持 `warn` + `Command failed`。
- **锚点**：`builtinCdpBridge.test.ts` 断言导航类错误不写 `warn`、回包文案不含 URL / token，非导航错误仍 `warn`。

### 5. 诊断脚本穿透槽位隔离定位真实日志（三个 `scan.mjs`）

- **根因（纯 bug）**：`browser-computer-errors` / `xagent-diagnostics` / `perf-diagnostics` 三个扫描器都按「当前 `$HOME` / `$XDG_CONFIG_HOME`」拼 `CyberSlots` 数据目录，而槽位隔离引擎把 `HOME` 指向 `…/CyberSlots/<engine>/accounts/slot-N/home`，探测落空即静默回落仓库下陈旧 `./logs`，给出「0 命中」的假结论（真实命中全在宿主目录）。
- **落地**：三处统一按「槽位祖先提取（优先读 `data-path.json` 迁移指针）→ 当前平台 userData → OS `userInfo().homedir` → 仓库兜底」排序候选目录并取首个存在者；`browser-computer-errors/scan.mjs` 另补 `cdp command failed` 的 `method=` 明细（不再把 `Runtime.callFunctionOn` 与 `Page.captureScreenshot` 合并成一类）与 `--selftest`（9 项）。
- **锚点 / 实测**：三个 `--selftest` 分别 9 / 23 / 23 项全绿；无参 `scan.mjs --all` 在槽位隔离会话下直接命中宿主日志目录并拆出 `method=` 两类。

### 验证与待实测

- 定向 `npx vitest run src/main/computer/DesktopSidecar.test.ts src/main/computer/ComputerHost.test.ts src/main/computer/ComputerService.test.ts src/main/computer/policy.test.ts src/main/browser/builtinCdpBridge.test.ts src/main/browser/BrowserServiceBuiltin.test.ts test/xagentLogEvents.skillSync.test.ts` → **7 文件 / 173 例全绿**；按契约 417 **未跑全量**。
- `node scripts/arch-budget-guard.mjs` OK；`oxlint` 定向 0 error；`npm run typecheck`（node / web / mobile / tests 四段 + 全链静态门禁）exit 0。
- **待用户实测**：① 同一坐标连点 / 连续滚轮不再卡 4s，`hotkey Page_Down` / `ctrl+-` / `ctrl+=` 生效（Windows 端需 `csc` 重新编译侧车）；② 正常退出后当天日志不再出现停机瞬间的 `sidecar exited` 两条 warn；③ 内置浏览器跨文档重定向不再刷 `browser.host cdp command failed`。

## 2026-12-01 「computer use 不可用」根治：外发审批卡进消息流 · MCP 客户端超时预算对齐（功能设计遗漏补齐，契约 749 / 750）

**背景与判据**：用户报「这个对话说 computer use 不可用」并附截图。对应 `pi` 会话（`permissionMode: default`）日志显示侧车完全健康 —— `list_windows`（read）206ms、`screenshot`（read）48ms 均成功；但三次写动作（`activate` / `click` / `click`）都在打出 `approval requested` 后走完 60s（Pi 侧 `MCP request timed out after 60000ms`）与 120s（`ApprovalBroker` `approval timed out`）双超时，且该会话消息快照里没有任何一张对应审批卡。两处证据指向同一结论：**桌面端从未收到这张卡**，问题不在侧车、不在权限档。属两处功能设计遗漏：

- **① 外发审批旁路只规划了「盖序戳 + 走 tap」**：`ComputerService` / `BrowserService` 的审批经 `ApprovalBroker` → `SessionEventRouter.emitExternalEnvelope` 下发；该旁路自落地起只补 monotonic 序与 `runtimePatch`，**没有**像引擎事件那样 `maybeNotify` 与 `messageStore.fold` 产出 `ops`。而桌面 `PermissionSheet` 只从 `ui[sessionId].messages` 取待批卡、通知中心只认 `notify` —— 于是 browser / computer 审批在桌面**永不显示**，也无系统通知，用户只能盲等超时。
- **② MCP 注入只规划「server 清单」，没规划引擎侧客户端调用超时预算**：宿主预算为「审批 120s + 工具 30s + 余量」（`MCP_SCRIPT_TIMEOUT_MS = 180_000`），而 Pi 的 `@earendil-works/pi-mcp` 单次调用默认 60s 即 abort。用户只要 60s 内没点允许，引擎侧先失败、宿主审批卡还挂着自己的 120s，表现成「工具永远报超时」。

**改法**：

- **外发信封与引擎事件同口径（`src/main/engine/session/sessionEventRouter.ts`）** —— `emitExternalEnvelope` 入口先 `flushBatchNow()` 排空 `'session'` 车道（`'tool-approval'` 车道的 `ops` 依赖前序锚点 `afterId`，不排空会命中桌面 missing-anchor 兜底重水合）；随后**先** `maybeNotify`（必须在折叠之前，`requestId` 去重只比对历史卡，重放不重复弹通知）**再**经与 `forward` 共用的 `foldMessageSafely` 写进权威消息库并产出 `ops` 下发。`foldMessageSafely` / `foldRuntimeSafely` 抽成一处错误隔离：任一失败按契约 583 置 `resync: true` + 清 `runtimeFolds` + 省略 `ops` / `runtimePatch` / `digest`；非 live 会话一律不折叠、不补写运行时状态；非活跃回合产出 `ops` 后同步 `messageStore.flush`（与 `injectSessionHostEvent` 同口径，硬崩不丢这 250ms 窗口）。
- **Pi 内置 MCP 超时按 server 分档（`src/main/engine/pi/piMcp.ts`）** —— `piMcpConfigFromAcp` 的 stdio / http 配置显式写 `timeout`（Pi 该字段单位为**秒**）：`PI_ACP_MCP_TIMEOUT_SECONDS = ceil(MCP_SCRIPT_TIMEOUT_MS / 1000) + 15 = 195`（先让宿主自己收口，而不是引擎先掐断）；`cyberslots-agents` 单独用 `PI_AGENTS_MCP_TIMEOUT_SECONDS = 3660 + 15 = 3675`，对齐 `AgentsMcpProvider` 的 `3_660_000ms` 脚本预算（默认 `waitTimeoutSec = 600`、上限 3600），长阻塞 `agent_wait` 因此不会被短工具超时提前截断。用户自建注册表条目**保持 Pi 默认**（不替用户改语义）。
- **流尾判据与呈现同口径（`src/shared/turnFold.ts`）** —— 外发审批固定 `turnId: 0`，`buildStream` 会把**已作答**审批整行过滤，但 `hasInFlightTurn` 原未同口径跳过它：审批落库后回合已 `turn_end` 仍长期判定「仍有在途回合」，双端流尾挂虚假 `Working…`。现补「已作答 `permission` 视为透明项」分支（纯代码 bug，已登记 BP-ENG-035）。

**不改的边界**：120s 审批硬超时、auto/yolo 直通、plan 期间照旧审批、锁屏硬拒、`ApprovalBroker` 的 pending 生命周期与手机端 `approval.list` 对账全部原样；本轮只补「审批卡在桌面端可见」与「引擎侧超时不抢在宿主之前」。

**验证与待实测**：`npm run typecheck` 四段（node / web tsc 本体 / mobile / tests）exit 0（`typecheck:web` 链上 `baseline-ratchet` 因他会话新增 `scripts/repo-pii-baseline.json` 未登记而失败，其余守卫全通过）；涉改 6 文件 `oxlint` 0/0；定向 `npx vitest run` **30 文件 / 822 例全绿**（`sessionEventRouter.errorIsolation.test.ts` 覆盖因果排空顺序、通知前置去重、`ops` 落库与 `permission.resolved` 原位结清、契约 583 的 `resync` 剥离；`piMcp.test.ts` 校验分档 `timeout`；`turnFold.test.ts` 覆盖已作答审批不造虚假在途）；按契约 417 **未跑全量**。**待用户实测**：`pi` 会话保持 `default` 档触发 `activate` / `click` → 桌面底部即时出卡（窗口失焦且开启 question 通知时同弹通知）→ 等 70–90s 再点「允许」不应再出现 60s 超时，工具正常完成并收卡；回合收尾后流尾无残留 `Working…`。

## 2026-12-08 后台模式三平台能力补齐（macOS `CGEventPostToPid` 定向投递 · Windows 后台投递契约修正 · Linux X11 审批前诚实拒绝）

> 用户先问「CyberSlots 的 computer use 在不抢焦点层面现在做到什么程度了？默认模式就改成后台模式？」，再拍板「把该做的优化做好，默认模式不改」。默认仍为 `settings.computerUseMode = 'foreground'`（`src/main/config/settings.ts` 未改动）；后台模式仍需用户在设置页显式切换、新会话生效。

### 判据（功能设计遗漏 3 处 + 纯代码 bug 4 处）

- **遗漏 ⓐ：后台模式只按 Windows 规划**。2026-08-23 落地时能力面 = 「UIA 模式 + `PostMessage` 投递」，macOS 因此被整段前置拒绝（滚动 / 组合键 / 双击 / 右键 / handle 坐标一律报错）。而 macOS 的 `CGEventPostToPid` 本可把同一批动作定向投递到目标进程（不改系统鼠标位置、不需要前台），属「只规划了一个平台的后台实现」的功能设计遗漏。
- **遗漏 ⓑ：`launch` 未规划后台语义**。原实现三平台都是「照常启动」，后台模式下仍会把目标应用拉到前台。
- **遗漏 ⓒ：审批卡预览与写后验证未规划后台窗口场景**。预览只复用「主屏截图」，后台 handle 动作会展示被遮挡后的用户前台画面；写后 diff 只比对「上一帧」，切窗口 / 屏↔窗切换时会拿旧目标样本互比，产出误导性百分比。
- **纯代码 bug 4 处**（登记 `BP-COMPUTER-004`）：`ClickBg` 命中 `InvokePattern` 却没调用 `Invoke()` 直接回假成功；`ResolveWindowPoint` 把屏幕坐标喂给只吃父窗口客户区坐标的 `ChildWindowFromPointEx`；`PostClick` 双击多发一拍单击；`HotkeyBg` 修饰键用 `PostKey`（down+up 一起发）在主键之前就抬起。

### 三平台能力矩阵（`computerUseMode = 'background'`）

| 能力 | Windows（`DesktopSidecar.cs`） | macOS（`DesktopSidecar.js`） | Linux X11（`DesktopSidecar.py`） |
|---|---|---|---|
| `screenshot(handle)` | `PrintWindow(PW_RENDERFULLCONTENT)`，被遮挡可截、最小化不可 | `screencapture -l`（需屏幕录制权限） | ImageMagick `import -window`（需合成器） |
| `activate(bg)` | 仅 `SW_SHOWNOACTIVATE` 恢复最小化，不改 z 序 | 仅写 `AXMinimized=false` | `xdotool windowmap`（部分 WM 仍可能提焦） |
| `click(id)` 单击 | 共用 `TryUiaClickPattern`（Invoke→Toggle→SelectionItem→ExpandCollapse），落空 `PostMessage` | AX `AXPress`/`AXConfirm`/`AXOpen`，落空 `CGEventPostToPid` | AT-SPI `Action`（press/click/activate/toggle） |
| `double_click` / `right_click` | `PostMessage`（`WM_LBUTTONDBLCLK` / `WM_CONTEXTMENU`） | `CGEventPostToPid` | **审批前拒绝** |
| `handle + x,y` 点击 / 输入 | `PostMessage` 到最深子窗口 | `CGEventPostToPid`（带目标窗口字段） | **审批前拒绝** |
| `type` | `ValuePattern.SetValue` → `WM_SETTEXT` → `WM_CHAR` | `AXSelectedText` → 点击 + `CGEventPostToPid` Unicode 键入 | AT-SPI `EditableText.setTextContents` |
| `scroll` | `ScrollPattern.ScrollVertical` → `WM_MOUSEWHEEL` | `CGEvent` 滚轮 + `CGEventSetLocation` + 定向投递 | **审批前拒绝** |
| `hotkey` | `WM_KEYDOWN`/`WM_KEYUP` 投递到目标窗口 | `CGEventPostToPid` 键盘事件 | **审批前拒绝** |
| `launch(bg)` | `ShellExecuteEx` + `SW_SHOWNOACTIVATE` | `/usr/bin/open -g` | 无专用路径（按 WM 行为） |

### macOS：进程定向投递（`resources/computer-sidecar/DesktopSidecar.js`）

- **绑定层**：`ObjC.bindFunction` 补 `CGEventPostToPid` / `CGEventSetLocation`；`CGEventSourceCreate` 签名由 `uint32` 改 `int32`（隔离事件源 `kCGEventSourceStatePrivate = -1` 是负数，按无符号声明会取不到），常量按固定枚举值内联（JXA 不保证有命名常量）。
- **元素归属**：`getTree` 的 `_idMap` 由「裸 AX 节点」升级为 `{ node, pid, windowHandle, title }` —— 按 pid 取 `CGWindowListCopyWindowInfo`，用几何 ±4px + 标题匹配出窗口号；`resolveEntry` 兼容旧形状（缺归属时 `pid=0`，后台动作直接报「无所属进程」而不是误投到前台）。
- **动作面**：后台 `click` / `double_click` / `right_click` / `type` / `scroll` / `hotkey` 全量支持 `id` 与 `handle + wx,wy`；语义级优先（AX 动作、`AXSelectedText` 插入），落空走 `CGEventPostToPid` 并打 `kCGMouseEventWindowUnderMousePointer(91)` / `...ThatCanHandleThisEvent(92)` 与 `kCGEventTargetUnixProcessID(41)`。**全程不调用 `CGEventPost(kCGHIDEventTap)`、不移动系统鼠标、不覆写剪贴板**。
- **后台启动**：`launch` 在 `bg:true` 时给 `.app` 追加 `open -g`（不激活启动）。

### Windows：后台投递契约修正与增强（`resources/computer-sidecar/DesktopSidecar.cs`）

- **共用语义级点击**：抽 `TryUiaClickPattern`（`Invoke → Toggle → SelectionItem → ExpandCollapse`，逐模式 try/catch），前台 `Click` 与后台 `ClickBg` 共用同一真源 —— 顺手让默认前台模式点复选框 / 列表项 / 折叠项也走无焦点语义触发（前台坐标点击仍是兜底）。
- **客户区坐标下钻**：`ResolveWindowPoint` 循环内改传父窗口客户区坐标（`ChildWindowFromPointEx` 的契约是父客户区坐标，不是屏幕坐标），加 `CWP_SKIPTRANSPARENT` 与 32 层上限。
- **双击序列**：`PostClick` 严格 `DOWN → UP → DBLCLK → UP` 后返回，不再多发前置单击。
- **后台快捷键**：`HotkeyBg` 修饰键改 `PostKeyDown`，主键按重复次数 `PostKey`，再逆序 `PostKeyUp`。
- **后台滚轮**：`id` 路径优先 `ScrollPattern.ScrollVertical`（`delta` 按 120/格换算 1–10 步 `SmallIncrement`/`SmallDecrement`，`delta=0` 直接 no-op），落空回退 `WM_MOUSEWHEEL`，`lParam` 取元素中心（或 handle 客户端点经 `ClientToScreen` 换算）的屏幕坐标，不再写死窗口左上角。
- **后台启动**：`launch` 的 `bg:true` 走 `ShellExecuteEx`（`SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI` + `SW_SHOWNOACTIVATE`），经 `GetProcessId` 回传 `pid` 后 `CloseHandle` 收尾。

### 主进程：平台矩阵前置预检与窗口感知（`src/main/computer/ComputerService.ts`）

- **`bgUnsupportedReason`（原 `darwinBgUnsupportedReason`）只对 Linux X11 生效**：`scroll` / `hotkey` / `double_click` / `right_click` / 无 `id` 的 `click`·`type` 在**审批之前**直接回可读错误 —— 不再让用户点完「允许」才在侧车必然失败；macOS 不再前置拒绝，全部动作直达侧车。
- **`runLaunch` 后台透传 `bg:true`**（前台路径不带），由各侧车按平台决定无激活启动方式。
- **`verifyScreenChange` 增 `lastVerifyTarget`**（`win:<handle>` / `screen`）：只有同一目标才比对上一帧，切窗口或屏↔窗切换时首帧只记基线。
- **`buildPreview` 窗口感知**：带 `handle` 的后台动作优先复用**匹配该 handle** 的最近窗口截图（15s 窗口，主屏仍为 1.5s），否则才现抓主屏 —— 审批卡不再展示被遮挡后的用户前台画面。

### schema 与文案（`src/main/computer/policy.ts` / `src/renderer/src/i18n/domains/settings.ts`）

- 前台 `activate` / `click` / `type` 描述改为「tree 元素 id 可无焦点触发时不必先 activate」（不再一律引导「写动作前先 activate」）。
- 后台变体：`scroll` schema 补 `id` 且 `required: ['delta']`（`handle` 坐标不再必填），`hotkey` 补 `cmd+a` 示例，`launch` 声明「后台尽量不激活启动（`SW_SHOWNOACTIVATE` / `open -g`）」；描述压缩以满足契约 621 的内置 MCP 体积预算。
- 设置页 `computerUseModeBgHint` 中英改为三平台矩阵口径：Windows / macOS 支持 `screenshot(handle)` 后的窗口坐标点击 / 输入 / 滚轮 / 快捷键，Linux X11 后台仅元素 id 与单窗截图。

### Linux 侧车顺带收口

- `_try_atspi_action` 候选动作补 `toggle`：前后台点击切换类控件（复选框 / 开关）优先走 AT-SPI 语义动作，不再落到 `xdotool` 坐标点击。

### 已知限制

- Windows：Electron/Chromium 目标仍可能忽略 `PostMessage`（引导 `launch cdp:true` 切 browser 工具集）；`PrintWindow` 对 DirectX/UWP/GPU 直出窗口可能灰图（回执带 `blank` 告警）；`bg hotkey` 修饰键组合在部分应用上仍读不到 `GetKeyState` 状态。
- macOS：后台定向投递依赖辅助功能权限（`AXIsProcessTrusted`），窗口截图依赖屏幕录制权限；`AXSelectedText` 不可写且元素无归属进程时回「请用前台模式」。
- Linux X11：后台无可靠的坐标 / 滚轮 / 热键投递机制，`XSendEvent` 合成事件被 GTK/Qt 普遍忽略 —— 诚实前置拒绝，不静默回退前台注入。

### 文件

- `resources/computer-sidecar/DesktopSidecar.js` — `CGEventPostToPid` / `CGEventSetLocation` 绑定、隔离事件源、`_idMap` 归属、后台全动作定向投递、`open -g`
- `resources/computer-sidecar/DesktopSidecar.cs` — `TryUiaClickPattern`、客户区坐标下钻、双击序列、`HotkeyBg` 修饰键、`ScrollPattern`、`ShellExecuteEx` 后台启动
- `resources/computer-sidecar/DesktopSidecar.py` — AT-SPI `toggle` 候选动作
- `src/main/computer/ComputerService.ts` — `bgUnsupportedReason`、`runLaunch` 后台透传、`lastVerifyTarget`、`buildPreview` 窗口复用
- `src/main/computer/policy.ts` — 前台无焦点引导 + 后台 schema / 描述
- `src/renderer/src/i18n/domains/settings.ts` — `computerUseModeBgHint` 中英

### 验证与待实测

- 定向 `npx vitest run src/main/computer/ src/main/engine/builtinMcpBudget.test.ts test/i18nParity.test.ts test/i18nEnglishPurity.test.ts` → **9 文件 / 183 例通过 + 1 跳过**（跳过项为 darwin-only `osascript` 冒烟）；新增锚点：`DesktopSidecar.test.ts` 的 Windows 后台关键路径结构守卫、Linux AT-SPI `toggle` 行为、macOS `vm` 沙箱行为（12 组后台动作全走 `CGEventPostToPid` / AX / `open -g`，零全局 `CGEventPost`、零剪贴板、零 `AXValue` 覆写），`ComputerService.test.ts` 的三平台后台路由 / Linux 审批前硬拒 / `launch bg` / 跨窗口 verify / 审批预览窗口复用。
- `npm run typecheck:node` / `typecheck:tests` / `typecheck:web`（含全链静态门禁）exit 0；`arch-budget-guard` OK；涉改 6 个 TS 文件 `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。
- **待用户实测**：Windows 被遮挡且不在屏幕左上角的窗口 `tree` + `click(id)` 不再假成功、后台滚轮落在元素上、`launch` 不抢焦点；macOS 授予辅助功能 + 屏幕录制后后台点击 / 输入 / 滚轮 / 快捷键全程不移动系统鼠标；Linux X11 后台不支持的动作在审批前即报错。
