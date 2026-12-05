# 4.372 内置浏览器（`cyberslots-browser`）反馈 B-01 ~ B-19 全量收口与三轮审核加固

> 2026-12-05 落地 · 6 份分场反馈合并出的 19 项问题（P0 2 项 / P1 12 项 / P2 4 项 / P3 1 项）逐条核实后一次性收口：Mock 未命中改为写请求 fail-closed、标签页生命周期可见化、动作目标 `pageId` 自证与防串页、真实指针填值 / HTML5 拖拽 / 命中校验、陈旧 `uid` 与快照状态、截图缩放与坐标同步、`evaluate_script` 超时与返回值契约、网络结构摘要与来源归因、覆盖率跨导航存活、内联上传与 TTL 回收。

## 1. 概述与判据

用户诉求：按反馈文档「用内置浏览器测试反馈的问题，核实后处理好」，把 19 项逐条核实（先四路只读子代理审计现状，再分阶段实现），随后「派 kimi xagent 审核」并要求「修复，做 loop 修完审核有问题再修」。实际跑完 **3 轮 Kimi XAgent 只读审核 → 修复 → 复审**，累计 12 项 Major + 5 项 Minor + 2 项复审追加 Major 全部闭环，终审 **CLEAN（0 Blocker / 0 Major / 0 Minor）**。

判据（按每条反馈逐项裁定，详见各节「判据」）：

- **功能设计遗漏 / 收口（18 项）** —— 内置浏览器此前只按「单步工具可用」规划：Mock 只规划了「命中即拦截」没规划「未命中怎么办」；标签页只规划了「活着的 Page」没规划 `frozen` / `discarded`；动作回执只规划了「做了」没规划「做在哪个页」；填值只规划了合成事件没规划真实指针；`evaluate_script` 只规划了「短脚本」没规划长脚本与导航续跑；截图只规划了「存/看」没规划「坐标空间与像素采样」等。
- **纯代码 bug（少量）** —— 超时常量与 schema 上限不一致、验证探测异常时按成功放行、覆盖率区间跨段重复累加、`dom-probe` 预算在派生字段之前计算、截图 MD5 在缩放前计算等，按 [bug-patterns](../../bug-patterns/index.md) 登记（`BP-BROWSER-013`），不硬写功能列表。

不可动的红线（全部保持）：MCP 原语恒为 **50 个**（不新增工具，新能力全部挂在既有工具的可选参数上）；wire 总预算 ≤ 45 000 B / Antigravity 展开 ≤ 65 000 B / 单工具 ≤ 3 200 B（`mock_route` ≤ 3 200 B、`emulate` ≤ 1 950 B）；`arch-budget-guard` 分支与语句上限；页内脚本一律走 `invokePageFn` / `waitForPagePredicate`；CDP 状态覆盖一律登记 `CdpSessionLedger` 并可在 detach 回滚；绝不抢窗口 / 输入焦点。

## 2. 标签页生命周期可见化与初始化脚本（B-01）

**现象**：空闲或回合结束后 `list_pages` 返回 `ready:false, frozen:true` 或空数组，后续动作报通用 `PAGE_RESET`；页面内注入的 mock / 埋点 / 组件实例全部失效且无任何可判别的状态说明。

**判据**：功能设计遗漏 —— 只规划了「活着的 `Page`」一种状态，`frozen`（DOM 保留、可唤醒）与 `discarded` / `closed` 从未被建模，也没有「重建后重放脚本」的通道。

**改法**：

- `src/main/browser/pageIdentity.ts` 新增 `ensureDormantBuiltin(owner, key, ownsPage)`：冻结（未绑定 `Page`）标签页也能拿到**稳定 `pageId`**，`select_page` 可直接指向它；同一 `(epoch, tabId)` 复用既有活/休眠记录。
- `src/main/browser/pageTools.ts`：`list_pages` 逐项补 `lifecycleState`（`active` / `background` / `frozen` / `unbound` / `closed-or-recycled` / `unavailable`）、`statePreserved`、`viewDiscarded`，`keepAlive` 标签页另带 `keepAlive: true`；`select_page` 对 `frozen` 目标先**无焦点激活**该 tab 再复用 `syncBuiltinPage` 的 5 s attach 等待（250 ms 轮询）完成解冻与重绑，成功回执追加 `[thawed=true, statePreserved=false, initScriptReplayed=true]`。
- `src/main/browser/pageRef.ts`：新增 `tabInitScripts`（`persistInitScript: true` 的脚本身按 `${epoch}:${tabId}` 持久化）与 `keepAliveTabs`；`src/main/browser/frameTools.ts` / `navArgs.ts` 支持 `initScript` / `initScriptPath` / `persistInitScript`，一次性脚本仍在 `finally` 移除，持久化脚本在跨进程重建与解冻时重放。
- `new_page({ keepAlive: true })`：`BrowserService.turnEnded()` 只回收**不在** `keepAliveTabs` 内的 agent 标签页（默认集合为空 → 行为与旧版逐字一致，8 个既有 `turnEnded` 用例零改动）；`releaseSession` / `close_page` 仍无条件回收（`closeAgentTabs(sessionId, { preserveTabIds })`）。
- 失效原因结构化：`PAGE_RESET` / `PAGE_STALE` / `PAGE_UNAVAILABLE` 从纯文本改为 JSON（`errorCode` / `pageId` / `lifecycleState` / `statePreserved` / `reason` / `hint`），人读原文仍作 `error` 字段保留，既有 `.toContain(...)` 断言全绿。

## 3. Mock 写保护与网络自证（B-02 / B-14）

**现象（B-02，P0 数据风险）**：`mock_route({scope:"page"})` 注册后 `hitCount` 恒 0，`list_mocks` 仍报 `active:true / currentPage:true`，请求实际打到真实后端；跨路由跳转后页级规则静默失效，提示只藏在长文本括号里；已发生过写入真实测试环境。

**判据**：功能设计遗漏 —— 「命中即拦截」规划完整，「未命中怎么办」从未规划，默认等于「全部透传真实后端」。

**改法**：

- `src/main/browser/mockSafety.ts`：`MOCK_UNMATCHED_POLICIES = ["passthrough", "block-writes", "block-api"]`；`shouldBlockUnmatchedRequest()` 对写方法（`POST` / `PUT` / `PATCH` / `DELETE`）与 `block-api` 的 `xhr` / `fetch` 生效，**`OPTIONS` 预检一律放行**（阻断会连带掐断已 Mock 的跨域写接口）。
- `src/main/browser/mockTools.ts`：注册任意规则时若调用方未声明策略，默认落 **`block-writes`**；显式 `passthrough` 记 `mockUnmatchedPolicyExplicit` 并**在切页重绑后继续保留**（不会因 `resetMockState()` 退回默认）；`mock_route` 回执永远回显当前生效的 `unmatchedPolicy`；`list_mocks` 的 `active` 改为 `entry.active && enabled && runtimeAttached && currentPage` 四真值合取（`runtimeAttached` 看 `mockRuntimes` 是否真的挂在该 `Page` 上），页级规则失效转 `expiredMocks`（含 `ruleId` / `urlPattern` / `expiredAt` / `reason`）并从 `active` 列表移除。
- 导航结构化告警：`src/main/browser/navProbe.ts` 与 `pageTools.ts` 在页级规则被丢弃时输出结构化 `mocksLost: string[]`（不再只有一行括号提示）。
- `get_network` 自证：`src/main/browser/networkTool.ts` / `dataTools.ts` 在会话存在 Mock 时对未命中条目标 `unmatched:true`（`mocked` 只在命中时出现），顶层带 `unmatchedPassthroughCount`，499 / 命中阻断记录另标 `blockedByMockPolicy`；「有规则但没 `mocked` 却有 `unmatched`」就是「这条确实打到真后端」的机器可读证据。
- B-14 部分：`get_network({ includeShape:true })` 免正文审批返回**零原始值**结构摘要（`reqShape` / `resShape` / `responseBytes`，只含键名 / 类型 / 数组长度），`requestId` 精确单选 + `responseFilePath`（走网络正文域级审批，原子落盘，回执只给 `savedTo` / `bytes` / `contentType` 元数据）；审批文案从「本会话允许所有 network」纠正为**域级**「本会话允许该域 network 正文」。

## 4. 动作目标身份与导航语义（B-03 / B-04）

**现象**：两个同标题标签页下，`evaluate_script` / 截图 / 点击默认继续作用于上次选中页，回执不总回显 `pageId`，实测截 A 端落盘却是 B 端；`navigate_page({url})` 静默覆盖当前选中页，把另一页销毁。

**判据**：功能设计遗漏 —— 动作只规划了「做」没规划「做在哪个页」；`navigate_page` 只规划了「导航」没规划「它会销毁当前页」这层语义。

**改法**：

- 新增 `src/main/browser/actionTargetEcho.ts`：`checkPageIdGuard()`（调用方传 `pageId` 且与真实活动页不符时 **fail-closed** 返回 `PAGE_TARGET_MISMATCH`，附 `expectedPageId` / `actualPageId` / `actualUrl` / `actualTitle`，且不执行任何页面动作）、`formatPageTargetTag()`（`[target pageId=… url=… title="…"]`）、`sanitizeTargetUrl()`（`data:` URL 压成 `data:<mime>;<N chars>` 占位，绝不回显 HTML 正文）。
- `src/main/browser/browserToolRunner.ts`：主分发在解析真实活动页后统一过 `checkPageIdGuard`（`handle_dialog`、`code_coverage` 的 `stop` 早路径按各自目标页单独校验）；`pageId` 参数进 20+ 个高风险工具的 schema（description 留空以守住字节预算）。
- 文本回执统一追加目标标签；JSON 回执（`scroll_page` / `audit_page` / `verify_page` / `code_coverage` / `select_page` / `new_page` / `emulate` / `dom-probe`）、快照首行 `# pageId: …`、错误 `[env]` 探针、产物文件名全部带 `pageId`。
- B-04：`navigate_page` 描述改为「overwrites the current tab; use new_page to keep existing」，导航离开非 `about:blank` 页时回执补 `previousUrl`（脱敏）。

## 5. 交互原语：真实指针 / HTML5 拖拽 / 命中校验（B-05 / B-06 / B-08）

**现象**：对 Element Plus / Element UI 的 `.el-select` / `.el-cascader` 派发合成 `MouseEvent` 完全无效（或在 `hover` 已展开后再 `click` 反而关闭）；隐藏标签页下 `el-tooltip` 的 popper 根本不进 DOM；`drag()` 返回成功但 DOM 无任何变化；`click_at` 偏位点到 `.el-overlay` 却仍报成功。

**判据**：功能设计遗漏 —— 填值只规划了「合成事件」，未规划「真实指针序列 / 组件语义选择」；拖拽只规划了指针移动，未规划 HTML5 DnD 的 CDP 通道；坐标点击只规划了「点」，未规划「点到什么」。

**改法**：

- **焦点仿真不再被截图掐断**（B-05 的隐藏页根因）：`src/main/webbrowser/webAgentCapture.ts` 的 `finally` 只在标签页**变可见**或是非 agent 页时才关 `Emulation.setFocusEmulationEnabled`；`webAgentBridgeHost.ts` / `src/main/browser/browserBuiltinPages.ts` 在后台视口下**等待**焦点仿真生效（500 ms 上界），绝不 `Page.bringToFront` / `focus:true`。
- **hover 安全点击**：`src/main/browser/browserDomTools.ts` 只在元素确实不在视口内时才 `scrollIntoView`（避免滚动把已展开的 popper 收起），`click` 前补 `mouse.move` 让 `:hover` / `mouseenter` 先到位；`hover` 支持 `waitMs`（≤5 000）与 `includeSnapshot`。
- **填值不再假成功**：`fill` / `fill_form` 对 `readonly` / `disabled` / 非可填节点显式报错（`not-fillable` / `readonly` / `disabled`），新增 `trusted: true`（真实点击聚焦 + 全选 + 退格 + `keyboard.insertText`）与自定义下拉语义选择（`.el-select` / `.el-cascader` / `.ant-select` / `[role="combobox"]`），原生 `<select>` 支持按 `value` 或可见文本匹配。
- 新增 `src/main/browser/fillTrusted.ts`：下拉选项**只在本 trigger 的 `aria-controls` / `aria-owns` → 最近可见 popper → owner 容器**内检索，绝不全局兜底；探测期必须取得 owner 元素并绑定一次性 `ownerToken`（WeakMap），点击后同时核验**对象令牌 + tag + id**、`<body>` 一律拒绝，同构替换对象（即便都无 `id`）一律拒绝；`trusted` 文本填值要求 `activeElement` 非空且就是命中目标、最终值**精确相等**；toggle 无论是否需要点击都必须通过最终态校验。**只有 `kind` 哨兵 + `applied === true` 才算成功，探测/验证异常一律回「结果未知」。**
- **HTML5 拖拽**（B-06）：新增 `src/main/browser/dragHtml5.ts` —— 起止点用穿透 Shadow DOM 的 `elementFromPoint` 探 `draggable`，命中即走 `Input.setInterceptDrags` + `Input.dragIntercepted` + `Input.dispatchDragEvent`（`dragEnter` / 多段 `dragOver` / `drop`），`finally` 关闭拦截；`Input.setInterceptDrags` 登记进 `src/main/browser/cdpSessionLedger.ts` 以便 detach 回滚。解析 `dst` 后**重新测量 `src`**（防 `dst` 滚动把 `src` 坐标作废）。**只要起止 DOM 无变化就报 `DRAG_NO_EFFECT`**（不再因为 `dragIntercepted === true` 就放行假成功），回执附 `dstChildren` 前后值与 `srcMovedPx`。
- **命中校验**（B-08）：新增 `src/main/browser/hitTestProbe.ts` —— 点击前用 `elementFromPoint`（穿 Shadow DOM）判定落点，`expectSelector` 存在时**必须** `matches() || closest()` 命中才许点击，探测不可用报 `HIT_TEST_UNAVAILABLE`、不匹配报 `CLICK_TARGET_MISMATCH`（附 `hit` / `isOverlay` / `cssPoint`）；iframe 锚点在同源帧内复测，不再拿主文档命中误杀合法目标；点击后回执带 `[hit=TAG#id.cls css=(x,y) space=…]` 与遮罩警告。

## 6. 快照定位与实时状态（B-07）

**现象**：任一交互后 `uid` 立即失效，此时 `click({uid})` 要么抛无关错误要么点到别的元素；快照超 40k 直接截断不告知后续；`aria-hidden` 容器文本一律 `Text hidden`；表单控件不输出当前值。

**判据**：功能设计遗漏 —— `uid` 只规划了「快照内有效」，未规划「跨文档 / 重渲染后如何证明还是同一个节点」；快照只规划了「结构」，未规划「值」。

**改法**：

- 新增 `src/main/browser/snapshotStateEnrich.ts`：`uid` 指纹 = `loaderId` + `tagName` + `role` + 规范化可访问名 + `inputType`；`src/main/browser/browserDomTools.ts` 的 `resolveUidObjectId()` 先核 `Page.getFrameTree` 的 live `loaderId`（缺失 / 帧不存在 / 查询异常一律 fail-closed），再 `DOM.resolveNode` 后核指纹（CDP 异常、空结果、错误 `kind`、缺字段一律 fail-closed），不匹配统一抛 `SNAPSHOT_STALE`（附预期 / 实际节点信息）；严格角色用规范化后的**完整相等**比对（不做前缀双向包含）。
- 快照缓存清理按文档代次：`navProbe.ts` 在导航前后都拿到 `loaderId` 且相等（same-document hash 导航）时才保留 `uid`，任一未知即清。
- `snapshot({ includeValues:true })` 才做实时表单探测（默认快照不额外发 CDP 请求），批量探测有总 deadline 与批次预算、超时后中止后续批次并阻止迟到回写，**密码 / 敏感字段永远剥离**；`src/main/browser/snapshot.ts` 渲染层对 `sensitive` 再做一次兜底阻断。
- `aria-hidden` 的原生表单控件（Element UI / Plus 的隐藏 checkbox / radio / file input）不再被丢弃，按合成控件节点保留并标 `[aria-hidden]`；空值在 `includeValues` 下显示 `value=""`；截断时头部与尾部都给 `nextOffset`。

## 7. 截图坐标、动画与像素证据（B-09 / B-13 / B-19）

**现象**：截图被降采样到 1568 宽但 `click_at({space:"shot"})` 仍按原图换算，系统性偏 22%；弹窗淡入中途截图把遮罩拍成透明（实测真实值 `rgba(0,0,0,0.5)`）；后台标签页 `fromSurface:false` 被拒但不说原因与替代参数。

**判据**：功能设计遗漏 —— 截图只规划了「产出一张图」，未规划「模型看到的那张图与坐标空间的绑定」；也未规划「动画是否已落定」「像素能否取样」。

**改法**：

- 新增 `src/main/browser/pixelSample.ts`：`INLINE_PREVIEW_MAX_DIM = 1568`、`computeInlinePreviewSize()`；`sampleBgraBitmap()` 按 Electron `nativeImage.toBitmap()` 的 **BGRA** 字节序（`b,g,r,a`）取样，支持半径均值与 `#rrggbb[aa]`；`waitForFiniteAnimations()` 只等 `running` 且 `iterations !== Infinity` 的有限动画（跳过无限 spinner），纯只读、零样式注入。
- `src/main/browser/screenshotTool.ts`：内联返回超过 1568 时等比缩放并**同步改写 `ref.shotScale` / `ref.shotClipMap` 的 `shotW/shotH`**，让 `click_at(space:"shot")` 与模型看到的图 1:1；`scale: 1` 与 `filePath` 恒保留原生像素；每次截图都输出 `[dimensions]`（`imageSize` / `nativeSize` / `cssSize` / `scale`）与 `[pixelSamples]`；`waitForAnimations` 默认开、`stabilize`（注入冻结样式）默认 **关**；**交付产物的 MD5 与原始采集帧 MD5 分离**（缩放 / 转码后重算交付 MD5，stale 检测仍用原始帧指纹）。
- B-19：`src/main/browser/screenshotProvenance.ts` 对「隐藏页 + `fromSurface:false`」给 `reason: "HIDDEN_TAB_FROM_SURFACE_FALSE"` + `recommendedArgs: { fromSurface: true }` + 中英可执行提示（省略 `fromSurface` 或改真、必要时先 `show_page`）。

## 8. `evaluate_script` 超时、续跑与返回值契约（B-10 / B-11 / B-12 / B-15）

**现象**：schema 标 `timeoutMs` ≤120 000 但 130 s 才失败且无法放宽；失败不告诉执行到哪；脚本里点菜单跳路由后余下代码不再执行；超 4 000 字符结果被替换成**JSON 字符串**、落盘文件还要再 `parse` 一次、多行结果被按行硬切到 768 B；跨域 + 生产构建下取不到框架内部实例。

**判据**：功能设计遗漏 —— 只规划了「短脚本同步返回」，未规划「长脚本预算 / 失败进度 / 导航续跑 / 大结果分片」。

**改法**：

- 超时对齐：`src/main/browser/builtinCdpBridge.ts` 的 `Runtime.evaluate` / `Runtime.callFunctionOn` 提到 **125 000 ms**（120 s 上限 + 5 s 余量），`src/main/infra/mcpServerScript.ts` 的 `MCP_SCRIPT_TIMEOUT_MS` 提到 **270 000 ms**（审批 120 s + evaluate 120 s + 30 s 余量）。
- 超时诊断：`src/main/browser/pageEval.ts` 的 `EVAL_TIMEOUT` 补 `elapsedMs` / `documentReadyState` / `documentHasFocus` / `lastAwaitedStep`（读 `window.__csEvalProgress`）与 `pageContextAlive`；用户脚本统一挂 `//# sourceURL=cyberslots-eval.js`（初始化脚本 `cyberslots-init.js`），报错/来源归因可直接定位。
- 导航续跑（B-11）：`waitForLateEvalNavigation` 宽限提到 500 ms 并同时监听 `framenavigated` / `domcontentloaded` / `load`（同 URL reload 也能识别）；新增 `afterNavigate: "return" | "wait"`，`wait` 时等新文档 `domcontentloaded` 后回 `{ navigated:true, afterNavigateOk:true, result }`。
- 返回值契约（B-12）：`formatEvalResultText()` 超限时按 JSON / 文本分别落盘为 `.json`（美化缩进）或 `.txt`，回执固定对象并带 `encoding:"utf-8"` / `format` / `valueType` / `totalLines` / `preview`；`resultOffset` + `resultLimit` 支持区间直读并回 `nextOffset`；≤4 000 的合法 JSON 不再被追加散文破坏。
- 同源注入与跨域取数（B-15）：新增 `scriptPath`（审批后经 `readAuthorizedScriptFile` 有界读取，`O_NOFOLLOW` + `fstat` + `readSync` 上限 `maxBytes + 1`，防并发追加突破上限）与 `frameSelector`（在目标 iframe / OOPIF 内求值）；`src/main/browser/domProbe.ts` 补框架无关的实时 UI 状态（`value` 密码打码、`checked` / `disabled` / `readonly` / `aria*`、白名单 `data-*`）与可见 `overlays` 摘要，并保证最终输出**严格 ≤3 000 字符**（裁剪后再做一次兜底，必要时回落最小合法对象）。

## 9. 覆盖率存活、来源归因与内联上传（B-16 / B-17 / B-18）

- **B-16 覆盖率跨导航存活**（判据：设计遗漏 —— 只规划了「一次会话一段文档」）：新增 `src/main/browser/coverageMigration.ts` —— 导航 / 内置页重建前收割当前段，同源落地后自动续接并把前后段资源合成报告（`resumedAfterNavigation: true` + 分文档明细）；**区间按源内容并集**（同 URL 脚本重复执行不重复计字节），版本签名只在拿到真实源码 `sha256:` 时允许跨段合并，取不到源码按独立版本记录；跨源 / 关页 / 收割失败一律 fail-closed 停止追踪并返回结构化 `COVERAGE_LOST`（含 `reason` 与前后 origin），不再静默「没有进行中的采集」。
- **B-17 来源归因**（判据：设计遗漏 —— 日志只按「页面」一种来源规划）：新增 `src/main/browser/consoleSourceKind.ts`（纯函数，正确剥 `:line[:col]` 而不误伤 `localhost:5173` 端口），console / network 条目补 `sourceKind`（`page` / `eval` / `extension` / `browser` / `unknown`）与 `initiatorType` / `initiatorSourceKind`，输出顶层 `sourceSummary`，`get_console` / `get_console_errors` / `get_network` / `get_network_errors` 支持 `source` 过滤；`src/main/webbrowser/netCapture.ts` 采集并脱敏 initiator（进 `src/shared/webBrowser.ts` 的 `WebNetworkEntry`）。
- **B-18 内联上传与清空**（判据：设计遗漏 —— 只规划了「本地路径」一种上传源，且未规划暂存生命周期）：新增 `src/main/browser/inlineUpload.ts` —— `contentBase64` + `fileName`（解码后 ≤5 MiB、严格单段安全名、`O_CREAT|O_EXCL|O_NOFOLLOW`、文件 `0o600` / 目录 `0o700`、拒绝 data URI 与符号链接）与 `clear: true`（`setInputFiles([])` 走真实 change 链）；**暂存一律在审批通过后的执行阶段落盘**，拒批 / 执行失败 / `clear` / 回合结束即删，成功暂存另有 **30 分钟 `unref()` TTL 定时器**自动回收（会话释放 / `stop()` 同样取消并清理），不再依赖「下一次上传」兜底。

## 10. 审核闭环（3 轮 Kimi XAgent，只读）

- 第 1 轮：0 Blocker / **12 Major** / 5 Minor —— 命中测试 fail-open 与 iframe 误拦、`uid` 指纹异常放行且不比名称、`includeValues` 未门控实时探测、trusted fill 与下拉无落地核验、`DRAG_NO_EFFECT` 被拦截标志绕过、`includeShape` 仍带原始 `postData`、内联上传审批前落盘、截图缩放后 MD5 失真、覆盖率收割失败仍假续接与重复累加、`dom-probe` 预算溢出、`data:` URL 回显正文。
- 第 2 轮：**7 Major** / 3 Minor —— 指纹空值 / 错 `kind` / 缺字段与 FrameTree 缺 loader 仍放行、trusted fill「无法验证」仍报成功、下拉可退回全局检索且文本允许部分值、TTL 只是「下次上传才清」、覆盖率无源码时仅按长度判版本、`dom-probe` 非数组字段（标题 / URL / selector）仍可超预算、`uid` 在 loader 未知时仍保留。
- 第 3 轮：**1 Major** —— owner 身份在「探测期缺失」与「双方均无 `id`」两种情形可被同构替换控件绕过 → 补一次性 `ownerToken` + tag/id 三重核验，并在探测期即 `missingOwner` fail-closed。
- 终审：**CLEAN（0 Blocker / 0 Major / 0 Minor）**，审核方自行复跑 `check-deps` / `arch-budget-guard` / `git diff --check` 亦全绿。

纯代码 bug 已按 [bug-patterns](../../bug-patterns/index.md) 登记 `BP-BROWSER-013`（验证探测异常时 fail-open → 假成功），未硬写功能列表。

## 11. 测试、证据与待实测

- 新增叶子模块单测：`actionTargetEcho.test.ts` / `dragHtml5.test.ts` / `hitTestProbe.test.ts` / `inlineUpload.test.ts` / `pixelSample.test.ts` / `consoleSourceKind.test.ts`；端到端回归 `bvtRound3Regressions.test.ts`（13 例覆盖 B-01 ~ B-19，含本轮全部审核修复点）；补齐 `browserDomTools.test.ts` / `coverageTool.test.ts` / `domProbe.test.ts` / `uploadPath.test.ts` / `screenshotTool.test.ts` / `screenshotProvenance.test.ts` / `dataTools.test.ts` / `mockSafety.test.ts` / `builtinCdpBridge.test.ts` 等反例。
- 验证（最后一笔改动后执行）：`npm run typecheck` 四段（node / web 含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `check-deps` / `contract-verify` 等全链静态守卫 / mobile / tests）**exit 0**；定向 `npx vitest run` **116 文件 / 1 668 例全绿**；`oxlint` 255 文件 **0 warning / 0 error**；`builtinMcpBudget.test.ts` 恒 50 原语与 45 000 B / 65 000 B / 单工具上限全绿。按契约 417 **未跑全量**。
- **待用户真机实测**：① 两个同标题标签页下故意传错 `pageId` 应被 `PAGE_TARGET_MISMATCH` 拦下且不点击，传对时回执带 `[target pageId=…]`；② 注册 `mock_route` 后触发未命中写请求应被本地 499 阻断，`list_mocks` 的 `active` 与真实拦截能力一致，跨路由后页级规则进 `expiredMocks`；③ `.el-select` 用 `fill` 能展开并选中、`readonly` 输入框 `fill` 明确报错、`draggable="true"` 卡片 `drag` 真换位（无 drop 处理时 `DRAG_NO_EFFECT`）；④ 高分屏 `take_screenshot` 后按返回图坐标 `click_at(space:"shot")` 落点准确、`samplePoints` 颜色与实测一致；⑤ `drag` / `pixelSample` / 覆盖率同源跳转与跨源 `COVERAGE_LOST`、`get_network({ includeShape:true })` 免审批、内联上传 + `clear` 与 30 分钟 TTL 回收各跑一遍。

## 12. 行为口诀

- **「工具说成功之前必须有证据 —— 探测失败、验证异常、owner 认不出，一律回『结果未知』，绝不当成功」**。
- **「mock 的默认值决定数据安全 —— 没声明策略就是不许写请求透传真后端」**。
- **「坐标、页、uid 都要自证 —— 模型看到的那张图就是坐标空间，回执里的那个 `pageId` 才算落地」**。
- **「状态转换前后都要留凭证 —— 收割失败要记 `COVERAGE_LOST`，缩放之后要重算交付指纹」**。
