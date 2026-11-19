# 4.359 browser use 二阶段对标 DevTools / Playwright MCP：`verify_page` 断言原语 · 视觉回归抗噪 · 快照瘦身 · 内置 CDP 桥可靠性

> 2026-11-18 落地 · 内置浏览器在「给 Agent 供信息」与「Agent 自动跑可视化测试」两条链路上再做一轮对标：新增第 50 个原语 `verify_page`、把 `visual_compare` 升级到工业级抗噪、砍掉快照的冗余与全量 DOM 拉取，并根治内置 CDP 桥（跨域 iframe / 执行上下文抖动 / 断连僵尸状态 / Builtin 性能 Trace）四类可靠性缺口。

## 1. 概述与判据

用户诉求：内置浏览器在**给 Agent 提供信息**、**Agent 自动做可视化测试**这两条链路的「功能完整性与性能、可靠性」上，还有哪些可以直接借鉴 Chrome DevTools MCP 与 Playwright MCP 的地方，目标是做到对标甚至超越。

判据（三分）：

- **功能设计遗漏补齐** —— 原设计只规划到「单步工具可用」（`snapshot` / `click` / `visual_compare` 单次调用），漏了「断言是可重试的声明式集合」「视觉比对必须先抗噪再判差异」「快照的冗余文本与全量 DOM 拉取是上下文与延迟的硬开销」三件事。
- **新功能建设** —— `verify_page` 是新增原语；工具清单分档（Profile）是新增产品面。
- **设计红线补齐** —— 会改写页面环境的验证特性（改视口 / 冻结动画）此前没有「用户正在看的页面」这条边界，本轮把它立成硬闸。

## 2. MCP 工具分层 Profile（50 原语 → 三档清单）

### 2.1 分层与向后兼容（`src/main/browser/schemaProfiles.ts`）

- `BrowserToolProfile = "full" | "core" | "testing"`；`filterBrowserToolsByProfile(tools, profile)` 在 **缺省或 `full` 时原样返回全量**（默认行为零变化，既有会话与单测全部兼容）。
- `core` = 20 个高频原语（导航 / 快照 / 查找 / 抽取 / 点击 / 填表 / 批量填表 / 按键 / 悬停 / 滚动 / 等待 / 截图 / 求值 / 错误速览 / 页面列表与选择 / 对话框 / 刷新 / 后退）。
- `testing` = `core` + 12 个（`visual_compare`、`verify_page`、`audit_page`、`get_css_styles`、`emulate`、`get_storage`、`get_network`、`get_console`、`mock_route`、`clear_mocks`、`upload_file`、`drag`），共 32 个。
- 分层**只过滤 `tools/list` 清单**：执行面、权限闸、审批摘要与脱敏口径一律不变，模型凭先验直调未列出的工具照常按原 tier 过闸。
- 接线：`BrowserService.visibleTools()` 统一过滤；`BrowserUseSettings.toolProfile`（`src/shared/types.ts`）+ `settingsSanitizers` 只接受三个合法值；设置页「工具 → 浏览器 / 桌面控制」新增「MCP 工具集档位」选择行（`SettingsView.tsx`，词条 `browserUseToolProfile*` 中英齐备）。

### 2.2 Schema 拆分（`src/main/browser/policy.ts` → `policyCoreSchemas.ts`）

把原先内联在 `policy.ts` 里的全部工具定义、参数校验与审批摘要搬到叶子模块 `policyCoreSchemas.ts`，`policy.ts` 只保留组装、tier 判据、审批门与校验派发表。纯搬迁，对外导出符号、校验文案与审批行为一字不改；目的是给 `arch-budget-guard` 的分支上限腾出余量，后续新增原语不再顶着硬上限改。

## 3. 新原语 `verify_page`（第 50 个，`tier: "read"`）

文件：`src/main/browser/verifyTool.ts`（工具定义 + 校验 + 执行）、`src/main/browser/sourceAttribution.ts`（失败取证）。

### 3.1 13 类断言

`checks: VerifyCheckSpec[]`，单条 `kind` ∈ `element_visible` / `element_hidden` / `text_present` / `text_absent` / `url_matches` / `value_equals` / `attribute_equals` / `count_equals` / `css_equals` / `box_in_viewport` / `no_horizontal_overflow` / `console_clean` / `network_clean`；目标用 `selector` 或快照 `uid`（两者互斥），可选 `tolerancePx`（`box_in_viewport`）与 `message`（失败时自己的说明）。

### 3.2 有界重试与多视口矩阵（用户页硬闸）

- 断言集合**默认轮询到全部通过或超时**：`timeoutMs` 默认 2000 / 上限 15000，`pollMs` 默认 150 / 范围 50–1000，`checks` 上限 30 条。
- `matrix` 支持最多 6 组视口（`width` / `height` 200–4096、`deviceScaleFactor` 0.5–4、`mobile`、`name`），逐视口跑同一批断言，`finally` 恢复原视口与仿真。
- **红线**：`matrix` 会改页面视口尺寸，在 `owner === "user"` 的内置浏览器标签页上**直接拒绝**并回 `FORBIDDEN_USER_TAB_MATRIX`，提示改用 `new_page(isolatedContext=…)` 或 agent 标签页；`console_clean` / `network_clean` 复用当前文档代次的投影计数，不跨文档累积。

### 3.3 失败取证

失败项自动附 `sourceAttribution`：按命中元素反查 React Fiber（`__reactFiber$` / `_debugSource`）与 Vue（`data-v-inspector` / `__vueParentComponent` / `__file`），归一化成**工作区相对路径**（复用 `@shared/domSourceAttribution`，与批注层同一实现）；同时附 `recentActions` —— 按 `sessionId` 隔离、裁剪到最近 6 条工具动作摘要，让 Agent 不靠盲猜定位「是哪一步触发了这次断言失败」。

## 4. `visual_compare` v2（工业级抗噪）

### 4.1 YIQ 感知色差 + 抗锯齿 + 遮罩 + 元素直比

- 参数新增 `uid` / `selector`（单元素直比，两者互斥；`selector` 另与 `clip` / `fullPage` 互斥）、`ignoreAntialiasing`（默认 `true`）、`mask`（≤20 项，每项 `uid` / `selector` / `clip` 三选一）。
- 差异判定改用 **YIQ 感知色差**（亮度 + 色度加权），并对 3×3 邻域做抗锯齿判别把「同一图形的边缘亚像素差」剔除，`aaPixels` / `maskedPixels` 单独回报，避免字体边缘与跨渲染面切换造成大面积假红。
- 原有安全门一条不动：解码前 4,194,304 像素上限、`baselinePath` 禁止被 `filePath` 覆盖、default/plan 读本地基线需审批、尺寸不同只报 `dimension-mismatch` 不拉伸。

### 4.2 差异连通域与 `uid` 归因

差异像素按 8px 网格聚类，输出 Top-5 `diffRegions`（`x/y/width/height/diffPixels` + 按重叠率排序的元素归因），归因数据来自最近一次 `snapshot({ boxes: true })` 落下的 `ref.lastSnapshotBoxes` —— Agent 直接拿到「差异集中在 `uid=42 (.checkout-bar)`」而不必对着整页红点图猜。

### 4.3 可选 `stabilize` 与安全边界

`stabilize: true` 时截图前注入临时样式 `style[data-cs-visual-stabilize="1"]`（动画 / 过渡时长归零、`scroll-behavior: auto`、`caret-color: transparent`），截完在 `finally` 铁律移除；**默认关闭**，且绝不触碰 CDP Virtual Time（不对页面 `setTimeout` / `Date.now` 下手，避免打断开发服 HMR 与计时器）。

### 4.4 共享核心（双端一份算法）

像素算法抽到 `src/shared/visualDiffCore.ts`，主进程 `visualDiffEngine.ts` 只保留 `Buffer` 适配薄壳；批注复验的差异率与热力图复用同一份实现（见 §8.1），避免「工具判出的差异」与「人眼看到的差异」两套口径。

## 5. 快照与上下文瘦身

### 5.1 冗余 `StaticText` 剪枝（`src/main/browser/snapshot.ts`）

互动 / 命名父节点（`button` / `link` / `heading` / `tab` / `menuitem*` / `checkbox` / `radio` / `switch` / `option` / `treeitem`）的 `name` 已完整表达文案、且子级只剩「纯文本、无属性、无标记、无孙级」的 `StaticText` 时，不再为这些重复子行分配 `uid` 也不打印 —— `<button>保存</button>` 从两行压成一行。`RootWebArea` 下的独立文本节点不受影响。

### 5.2 `snapshot({ boxes: true })` 内容盒与 `[offscreen]`

按需在每行尾附 `[box=x,y,w,h]`（`DOM.getBoxModel` 的**内容盒 CSS px**，跨帧再按父帧 `DOM.getFrameOwner` + `getBoxModel` 偏移累加；绝不使用乘了 DPR 的物理像素布局快照接口）并与视口 `innerWidth/innerHeight` 求交标 `[offscreen]`；盒数据同时写入 `ref.lastSnapshotBoxes` 供 `visual_compare` 归因（§4.2）。

### 5.3 跨帧 `uid` 键与父帧偏移（管道就绪）

跨帧管道已按 `${frameId}@${loaderId}_${backendNodeId}` 键控设计（主帧仍用 `${loaderId}_${backendNodeId}`），并沿 `frameId → parentFrameId` 祖先链用 `DOM.getFrameOwner` + `DOM.getBoxModel` 累加父帧偏移，补上「跨域 iframe 里 `window.frameElement` 恒为 `null`」的坐标断点。**注意**：快照采集目前仍只取顶层会话的 AX 树，跨域子帧节点尚未纳入快照（见 §9）。

### 5.4 单帧免全量 `DOM.getDocument`

单帧页面直接采信 FrameTree 的 `loaderId`，密码框判定改为「只对缓存缺失的 `textbox` 逐个 `DOM.describeNode`」，不再因为页面新挂了一个 Toast 就重拉 `DOM.getDocument(depth: -1, pierce: true)`（万级节点页面的百毫秒级开销与数 MB 序列化）。

### 5.5 `includeSnapshot: "diff"`

写动作的 `includeSnapshot` 从布尔扩为 `boolean | "diff"`：传 `"diff"` 时只回「相对上一拍快照的行级增删摘要」（`src/main/browser/actionDeltaHeader.ts` 的 `computeSnapshotDiff`，受 `snapshotMaxChars` 预算约束），比回整棵树省一个数量级的 token。

## 6. 内置 CDP 桥可靠性

### 6.1 OOPIF（跨域 iframe）虚拟子会话

- `src/main/webbrowser/oopifTargetTracker.ts` 只纳管 `targetInfo.type === "iframe"` 的子目标（attach / detach / 事件），**worker / service_worker / shared_worker 一律不进桥**（Playwright 侧对非 iframe 子 target 无保护，漏进去会直接崩协议连接）。
- 页面会话收到 `Target.setAutoAttach` 时，`BuiltinCdpBridge` 重放存量 iframe 的 `Target.attachedToTarget`（`waitingForDebugger: false`，放行仍由宿主侧唯一负责），并建立虚拟 `sessionId` ↔ 底层 `sessionId` 的双向路由（`kind: "oopif"` 会话），使 Playwright 侧的 `page.frames()` / `frameTools` 能看到并操作跨域子帧，而不是在 `<iframe>` 处截断；uid 级消费端（`DOM.resolveNode` 等）尚未按子会话路由（见 §9）。

### 6.2 ExecutionContext 缓存重放（不再破坏性 `Runtime.disable`）

`src/main/webbrowser/executionContextCache.ts` 按 `webContents` 维护存活执行上下文（created / destroyed / cleared / detach 全生命周期）。桥侧处理 `Runtime.enable` 时，缓存非空即**合成重放** `Runtime.executionContextCreated` 并直接 ack，不再先发 `Runtime.disable` —— 后者会把批注 / 录制的隔离世界句柄与并发工具持有的 `RemoteObjectId` 一起清掉。

### 6.3 状态账本断连回滚（`src/main/browser/cdpSessionLedger.ts`）

按虚拟会话记账有状态 CDP 域（`Fetch.enable`、`Profiler` / 精确覆盖率、`CSS` 规则追踪、`HeapProfiler` 采样、CPU 节流、焦点仿真）；会话 detach 或 WS 断连时**引用归零即补发回滚命令**（`Fetch.disable`、`stopPreciseCoverage`、`stopRuleUsageTracking`、`stopSampling`、`rate: 1`、`enabled: false`），回滚单命令 1.5s 上限。根除「开过 `mock_route` 后桥断了，页面所有请求永久停在 `Fetch.requestPaused` 转圈」与「CPU 节流永久残留在用户页」两类僵尸状态。

### 6.4 Builtin 性能 Trace 兜底 + 慢命令档位

- `src/main/browser/builtinTracing.ts`：内置模式下先走原 CDP `Tracing.start` 主链路，页面级会话不支持时（`Tracing` wasn't found 一类）回落主进程 Electron `contentTracing`（强制互斥锁 → `stopRecording` 落临时文件 → 解析事件 → `rmSync(force)` 清理），再交给既有 `perfInsights` 出 CWV / 长任务结论；受管 Chrome 路径不受影响。
- 慢命令超时分组（`builtinCdpBridge.ts` 的 `rpcTimeoutMs`）：`HeapProfiler.takeHeapSnapshot` 60s、`collectGarbage` / `takePreciseCoverage` 30s、`CSS.stopRuleUsageTracking` 20s、`Page.captureScreenshot` 20s、导航 / 大页文档 15s、其余 10s —— 修掉「10s 桥层默认超时把 20s 的堆快照拦腰掐断」。

### 6.5 O(1) 查页 + Worker / SW 异常采集

- `pageIdentity.PageTargetCache`（`WeakMap<Page, targetId>` + `Map<targetId, Page>`）让 `findBuiltinPage` 先命中缓存，只对未索引页面做一次 `Target.getTargetInfo`，消除多标签页同步时的串行临时 `CDPSession` 风暴。
- 宿主侧对 `worker` / `service_worker` / `shared_worker` 子 target best-effort 补发 `Runtime.enable` + `Log.enable`，异常与错误日志以 `[Worker]` / `[SW]` 前缀并入当前文档 console 投影（`get_console_errors` 可见），**严格不放进桥**。

## 7. 动作时序、环境与折叠态用户页

### 7.1 ActionScope v2（`src/main/browser/actionScope.ts` / `domQuiet.ts`）

- 动作窗口内追踪该动作引发的在途 `requestfinished` / `requestfailed`，有界等短请求落定后再跑 DOM 静默收敛（长流 / 轮询超预算即放行，不拖死回合）。
- `emulationTimeoutMultiplier`：按 CPU 节流（≥4 时取 `rate / 2`，否则 1.5）与慢网档位换算超时倍率（上限 4），节流下不再必然提前超时。
- `settleDomQuiet` 收尾加**双帧 `requestAnimationFrame`**（后台节流标签页 `rAF` 可能暂停，配 34ms 兜底定时器），确保截图与快照拿到的是合成后的帧。

### 7.2 `emulateFocus` 与 `fill` 修复

- `emulate` 新增 `emulateFocus`（`Emulation.setFocusEmulationEnabled`）：后台 agent 页默认开启，`document.hasFocus()` / `:focus-visible` 不再恒 false；`emulate({ viewport: null })` 现在真正清掉内置后台虚拟视口（`clearViewportOverride` 接线补齐）。
- `fill` 对受控输入改走原生 `value` setter + `input`（`InputEvent`，无构造器时回退 `Event`）+ `change`，React 16+ valueTracker 不再吞值；对 `role="checkbox" | "switch" | "radio"` 的非原生控件按 `aria-checked` 与目标布尔值比对后真实 `click()` 切换。

### 7.3 折叠态保留用户页 + frozen 标签枚举

- `WebBrowserService` 记录 `lastKnownDockCssRect`（面板展开时更新、折叠清空 `dockCssRect` 时保留），新增 `agentLastKnownViewport`。
- Agent 显式 `select_page` 选中 `owner === "user"` 的标签页会置 `ref.userTabExplicit`；回合中途面板收起时**不再静默把 URL 克隆到新的 agent 后台页**，而是给该 user 页挂最近已知尺寸的后台虚拟视口（保留登录态与 DOM），面板重新展开后回归真实 dock 尺寸。
- `list_pages` 支持列出同会话的 `frozen`（未挂载 WebContents）标签页：只给 `ready: false` / `frozen: true` 元信息、不唤醒它；显式 `select_page` 命中时才 `agentActivateTab` 解冻。

### 7.4 URL 脱敏补齐（设计遗漏收口）

`list_pages`（受管页 / app 页 / 内置页三处）与动作回执的导航后缀此前直出 `page.url()`，会把 `?token=…&code=…` 原样喂进模型上下文；本轮统一过 `redactUrlForTool` 后再截断。

## 8. 产品闭环

### 8.1 批注复验的像素差异徽章与热力图

`webAnnotationRecorder` 的复验重裁（`recapture`）在拿到基线图时用共享 YIQ 核心计算差异，回 `diffStatus` / `diffRatio` / `diffPixels` / `totalPixels` / `diffDataUrl`；渲染层 `webAcceptStore` 承接并在 `WebAcceptCompareDialog` 展示「差异 N%（M px）／尺寸变化／像素一致」徽章 + 可切换的「像素差异热力图」列。尺寸不等只报 `mismatch`，不拉伸。

### 8.2 录制复核一键复制 Playwright 脚本

`@shared/webRecordingDigest.generatePlaywrightScript` 把（已按契约 151 脱敏的）录制步骤编译成可直接粘贴的 `@playwright/test` 用例：复用动作归并与语义定位打分，`fill` 的敏感值写成 `/* REDACTED */` 占位，非稳定定位器与 iframe 链以注释标注；`WebRecordingReview` 顶栏新增 `<Tip>` 包裹的「复制 Playwright 测试脚本」按钮（含已复制态）。

### 8.3 设置页档位入口

见 §2.1：`browserUseToolProfileLabel` / `Hint` / `Full` / `Testing` / `Core` 五键中英齐备，选择即写设置并即时影响下一次 `tools/list`。

## 9. 未接线 / 未落地边界（如实记录）

- `formatActionDeltaHeader`（动作后 `[delta]` 增量状态头：URL / console / network / dialog 增量）已实现并有单测，但**尚未接进工具回执**；当前只有 `includeSnapshot: "diff"` 是生产路径。
- 快照的 `[picked]` / `[annotated]` 标记位在渲染侧就绪，宿主侧 `resolvePageMarkers` 尚未接线，实际不会出现这两个标记。
- **跨域子帧的 uid 级消费尚未接线**：快照采集仍只取顶层会话的 AX 树（`Accessibility.getFullAXTree` 单次调用），`DOM.resolveNode` / `getBoxModel` 仍在页面会话上执行；桥层已能路由 iframe 子会话，但「子帧节点进快照并经 uid 点击/填表/查样式」这条链还差采集与路由两端（键格式与父帧偏移已就绪）。
- 本轮**未实现**：`manage_storage`（存储写与 `storageState` 导入导出）、`emulate` 的时区 / 语言 / 色觉仿真、`click` 修饰键与 `drop`、会话级读锁、赛马多泳道视觉裁判。

## 10. 验证与待用户实测

- **静态门禁**：`npm run typecheck`（node / web / mobile / tests + `arch-budget-guard` / `contract-verify` / `check-reuse` / `ui-guard` / `hooks-guard` 等）exit 0。
- **定向单测**：`npx vitest run --dir src/main/browser` **59 文件 / 864 例全绿**；`npx vitest run --dir src/main/webbrowser` **35 文件 / 575 例全绿**；按契约 417 **未跑全量**。
- **待用户实测**：① 设置里把「MCP 工具集档位」切到 `core` 后新建会话，确认 `tools/list` 只剩 20 个高频原语，切回 `full` 恢复 50 个；② 对含跨域 iframe 的页面确认 Playwright 侧子帧可见、`frameTools` 可进入（uid 级跨帧操作仍在边界清单内，本轮不承诺）；③ 对动态页面连续跑 `visual_compare`（`ignoreAntialiasing` + `mask` 时钟区域）应零假红，改动布局后应返回 `diffRegions` 与对应 `uid`；④ 在用户标签页上让 Agent 调 `verify_page({ matrix: … })` 应被拒（`FORBIDDEN_USER_TAB_MATRIX`），在 `new_page(isolatedContext=…)` 上应正常逐视口跑完并恢复原视口；⑤ 内置模式下 `performance_start_trace(reload: true, autoStop: true)` 应能出 CWV 而不报 `Tracing wasn't found`。
