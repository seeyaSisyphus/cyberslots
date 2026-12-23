# 4.404 内置浏览器 MCP 反馈闭环与取证能力补齐（39 条反馈核实、目标绑定、截图/网络/Mock 证据与下载/证书/覆盖率）

> 2026-12-22 落地：用户提交一份基于 7 个测试轮次、200+ 张截图、30+ mock 场景的内置浏览器（`cyberslots-browser` MCP）工具问题清单（9 类 39 条），要求逐条核实并处理。先对照当前代码把 39 条分为 **13 条确认 / 23 条部分确认 / 3 条主诉不成立**，再按「修复真实缺陷、补齐高价值能力、保留正确安全边界」三类落地；未为了凑数破坏既有返回协议或安全闸口。
>
> 关联：[契约 866 / 867](../../agents/browser-computer.md)、[避坑模式 BP-BROWSER-018](../../bug-patterns/BP-BROWSER-018.md)、代码提交 `e948474b`。

## 一、处理矩阵与判据

- **确认并修复（13 条）**：`LIF-01`（pageId 仅在解析后校验）、`LIF-04`（错误页 reload 不恢复）、`LOC-07`（过滤型下拉不输入过滤词）、`SCR-04`（`resultLimit` 被硬夹 4000）、`SCR-02`（嵌套/表达式不可序列化穿透）、`SHOT-01`（超预算截图直接丢弃）、`NET-02/03/04/05`（网络截断/headers/跨文档/console 结构）、`MOCK-02/03`（shadow 漏报、隐式 block-writes 静默）、`NAV-02`（历史导航无 initScript）、`CAP-01/02`（无下载捕获、无证书信任）、`CAP-03`（`callCount` 入参不出报告、无过滤）。
- **部分确认并补齐（23 条）**：标签生命周期与 `keepAlive`、错误页恢复提示、配额分类、hover/click_at 命中证据、iframe 填充坐标、UID 消费统一 stale 校验、脚本返回值类型稳定、`scriptPath` 偶发拒读、截图白帧/冻结帧/fullPage 1px、网络权限拒绝结构、console 跨文档、`env.title`、Mock page 规则失效、`networkidle`、参数类型严格校验、能力预检与 never-ask 策略拒绝等。
- **主诉不成立、未按反馈原样重修（3 条）**：`LOC-01`（`snapshot` 已有 `offset/nextOffset` 游标）、`SCR-01`（SPA 软导航同步返回值已保留；跨文档销毁后物理返回值不可恢复，仍如实返回 `navigated`）、`SCR-05`（120s 是 schema、CDP 125s 与 MCP 270s 的既有契约上限）。
- **保留正确设计、只补回执/文档语义**：响应体读取仍需审批/白名单（NET-01）、跨文档 console 默认隐藏但提供计数与 `includePreviousDocument`（NET-04）、fullPage 不强制等于视口高度（SHOT-04）、覆盖率不冒充行/分支覆盖率（CAP-03）。

## 二、生命周期、导航与策略回执

- **显式 `pageId` 直接成为目标（LIF-01）**：动作带 `pageId` 时在审批探测与目标规划前完成**非破坏性绑定**（`BrowserService.prepareExplicitPageTarget` → `runSelectPage(..., { preserveOwnedPage: true })`），不再要求先调 `select_page`；内部保留选项只走独立 options 参数，公开 `select_page` 携带同名字段也不改变旧清理语义。隐式绑定与审批拒绝均不关闭本会话旧自建页。
- **回收可观测与 `keepAlive`（LIF-02/03）**：`turnEnded` / `releaseSession` 回收前写入 stale 原因，`keepAlive` 下沉到真实 `WebTab`、LRU 与 turn-end 豁免；`list_pages` 与状态统一消费同一来源，不再只存在工具层旁路集合。
- **错误页可恢复（LIF-04）**：`reload` 在 `chrome-error://` 上按 `builtinPageMeta.pendingUrl / lastValidUrl` 回退原目标重新导航；`DEGRADED_PAGE` 回执附恢复提示；显式 `pageId` 不再被规划阶段切走。
- **配额与能力预检（LIF-05 / POL-01）**：`formatBuiltinNewPageError` 先按 `last-failure.reason` 精确分类再回退配额，避免把 `view-unavailable` / `init-failed` 误报成 `TAB_LIMIT_REACHED`；`new_page` / `close_page` 的单页模式、App 接管、配额、`url+html` 冲突等在发审批卡前预检。`get_capabilities` 返回当前宿主模式、权限档、审批通道、配额、可执行/不可执行动作清单。
- **结构化策略拒绝**：审批拒绝返回 `POLICY_DENIED`，区分 `denied / timeout / cancelled / unavailable`，带动作名、拒绝原因与摘要；普通用户拒绝保留原可读文案。
- **导航语义（NAV-01/02/03）**：`networkidle` 不再用 `readyState` 探针提前伪装成功，按真实网络空闲语义等待并在超时提示改用 `domcontentloaded`；`go_back` / `go_forward` 补齐 `waitUntil / initScript / initScriptPath / persistInitScript` 与 `initScriptPath` 审批前预读；布尔参数由 schema 统一严格校验（不再静默把字符串 `"false"` 当 false），`find` 无快照时自动抓取一次。
- **能力入口**：`get_capabilities` 与 `downloads` 加入 `BROWSER_TOOLS`，清单为 **52 个原语**；MCP 原始/展开预算仍满足 ≤45,000B / ≤65,000B / 单工具 ≤3,200B。

## 三、元素定位、交互与脚本求值

- **UID 陈旧校验统一（LOC-02）**：`upload_file`、`get_css_styles`、`verify_page`、`take_screenshot` 与主点击/填值路径统一经 `resolveUidObjectId` 校验 live `loaderId` + 节点指纹，失败返回 `SNAPSHOT_STALE`。
- **iframe 坐标分离（LOC-04）**：trusted fill / 自定义下拉区分「顶层鼠标 CSS 坐标」与「frame-local 探针坐标」；同源 iframe 使用偏移换算，跨源无法证明安全时返回 `CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE` 且零点击。帧链补偿只有明确到达主帧才允许零偏移；缺帧、缺 owner、缺 box、链路中断一律 `resolved=false`。
- **hover / click_at（LOC-05/06）**：hover 默认等待 hover-intent 120ms，对 uid/坐标路径做非零视口、越界与命中探测，回执带实际命中元素；无法探测时明确警告。`click_at` 回显恒为实际 CSS 坐标并保留 `sourceSpace`，`expectSelector` 与越界/零视口校验保留。
- **过滤型下拉（LOC-07）**：`trySelectCustomDropdown` 点击触发器后定位过滤输入框，聚焦、清空并逐字键入过滤词，等待候选刷新后再匹配；当前候选仍有合法精确项时允许选择；空候选/未加载返回 `CANDIDATES_NOT_LOADED`，非空不匹配返回 `NO_MATCH`，保留 ownerToken 与选中后校验。
- **脚本返回值（SCR-02/03/04/06）**：`stringifyEvalResult` 安全处理 BigInt / function / Symbol / circular / 嵌套 DOM，不可序列化统一返回 `UNSERIALIZABLE_RESULT`，且不再反向解析用户业务对象里的同名字段；`resultLimit` 在 1–16000 生效，分片 `offset/totalChars/nextOffset` 单位为 `utf16-code-units`，不劈代理对；大结果落盘回执补 `valueType / format / encoding / totalLines`；`scriptPath/initScriptPath` 统一 trim、按 label 报错并保留授权根/普通文件/大小限制。

## 四、截图与证据可信度

- **超预算落盘（SHOT-01）**：截图超出内联预算时把原生二进制原子发布到会话 payload 目录（`0600` 文件 / `0700` 目录 / 会话隔离），回执含 `filePath / artifactId / size / format / dimensions / cssSize / imageSize / scale / md5`；写盘失败明确 `SCREENSHOT_TOO_LARGE`，不伪造成功。
- **白帧/冻结帧 fail-closed（SHOT-02/03）**：首次判定 blank/stale 后调用目标 `WebContentsView.webContents.invalidate()` 并等待 150ms 重拍（生产链 `BrowserService → WebBrowserService.agentInvalidate → webContents.invalidate()`）；重拍仍 blank/stale 返回 `BLANK_FRAME` / `STALE_FRAME`（`isError: true`），不交付可疑图片。canvas/图片/媒体等按 DOM 内容节点判断，真正无内容空白页不误杀；clip/uid 无可靠判据时标 `checkSkipped`。
- **视觉签名只看视口可见文本节点**：`PAGE_ENV_PROBE_SCRIPT` 遍历直接文本节点并用 Range 与视口求交，标题、离屏/隐藏节点、可见祖先的离屏后代均不进入签名；节点数或散列字符预算截断时返回 `domSignatureComplete=false`，`assessStaleScreenshot` 回 `skipped: dom-signature-truncated` 而非 `passed`。
- **fullPage 几何（SHOT-04）**：CDP clip 与 `shotClipMap` 共用 `Page.getLayoutMetrics.cssContentSize` 与统一 ceil/round 几何函数（下沉 `captureSurfacePolicy.ts`）；宿主裁剪移除 1px 容差，尺寸不符必须裁剪或明确失败；`NO_SURFACE` 不被裁剪兜底覆盖。
- **诊断字段自描述**：正常、落盘与 spill 输出带 `cyberslots.screenshot-evidence/v1`，包含 surface / provenance / md5 / 尺寸 / CSS 与像素比例 / blank 与 stale 检查状态。

## 五、网络、控制台与 Mock

- **网络输出（NET-02/03）**：`get_network` / `get_network_errors` / `get_console` 统一输出 `total / returned / omitted / truncated`，默认 `limit=100` 的截断可见；headers 默认省略，`includeHeaders=true` 才脱敏输出；正文回收区分 agent 2 MiB / user 8 MiB / `old-document` / `stream-dropped` / `global-pressure`，保留条目与 `navigationId`。
- **跨文档隔离（NET-04）**：console 摘要只读当前 `navigationId`；legacy 错误仅在无结构化数据且 `navigationId<=1` 时回落；旧文档条目以计数、警告与 `includePreviousDocument` 提供，不默认混淆。
- **错误摘要兼容（NET-05）**：`get_console_errors` / `get_network_errors` 保持 `entries: string[]`；旧 `items` 按原「存在时间戳才输出」与条件字段形状（无 `ts` 不补 0、无来源不补 `sourceKind`、导航字段条件投影）恢复；新增 `entryDetails` 恒提供统一完整对象。`env.title` 与实时 `document.title` 同源并统一脱敏/60 字符截断（NET-06）。
- **Mock 安全（MOCK-01/02/03）**：`isMockRuleActiveOnCurrentPage` 统一校验 `active + enabled + runtimeAttached + currentPage`，`list_mocks`、`get_network`、method mismatch、切页 `mocksLost` 共用同一判定；页级规则遮蔽会话级规则也会进入 shadow 警告；未显式声明 `unmatchedPolicy` 时审批摘要/门禁理由/注册回执明示隐式 `block-writes`；混合 batch 按执行顺序展示最终策略（显式 `passthrough` 后省略项不会再被误报为隐式 block-writes）；`clear_mocks({ruleId})` 删除最后一条规则时仅复位隐式策略，显式策略保留到全量清除。

## 六、新增能力：下载、证书信任、覆盖率

- **下载只读校验（CAP-01）**：新增 `downloads` 工具（`list / wait / verify`），复用既有 `WebDownloadStore` 状态机，只暴露当前调用方会话自己 agent 页签产生的下载；返回 `id / name / state / receivedBytes / totalBytes / startedAt / endedAt / landed / sizeBytes / sizeMatch / redactedUrl / host`，**绝不返回 `savePath` 或任何绝对路径**，不开放 open/reveal；`verify` 以同源安全 fd 流式计算 SHA-256，区分 `not-found` / `not-completed` / 路径逃逸 / symlink / 非普通文件 / 大小不符。父会话、兄弟派生会话与用户页签下载互不可见。
- **自签 HTTPS 会话级临时信任（CAP-02）**：首次导航到自签站点返回 `DEGRADED_PAGE` + `certificate { origin, host, fingerprint, error, retryUrl }` 与可执行提示；调用方以相同 `navigate_page` 传 `certificateFingerprint` 重试，**所有权限档（含 auto/yolo）逐次审批**，审批理由展示实际 origin 与指纹；信任仅登记到当前 `epoch + tabId + origin + fingerprint`，不写全局 `trustedCerts`，不跨 tab/端口/证书继承；指纹不匹配返回 `CERTIFICATE_FINGERPRINT_MISMATCH` 且不再导航。
- **覆盖率（CAP-03）**：工具名保持 `code_coverage` 并明确这是 CDP 字节覆盖率（非行/分支覆盖率）；`callCount=true` 输出函数级 `functionCoverage`（总函数 / 已调用 / 未调用 / 调用次数），跨同源导航段按 `functionName + range` 求调用并集、调用次数累加，内部 `functionStates` 不泄漏；新增 `exclude`（最多 20 个 URL 子串）并在跨段续接中保留过滤条件。

## 七、关键文件

- 生命周期 / 目标 / 策略：`src/main/browser/BrowserService.ts`、`pageTools.ts`、`browserExecuteGate.ts`、`builtinTargetPlan.ts`、`navProbe.ts`、`navArgs.ts`、`policy.ts`、`policyValidation.ts`、`policyCoreSchemas.ts`、`capabilitiesTool.ts`、`src/main/infra/approvalGate.ts`。
- 交互 / 脚本：`src/main/browser/browserDomTools.ts`、`fillTrusted.ts`、`frameTools.ts`、`hitTestProbe.ts`、`hoverAction.ts`、`inputTools.ts`、`cssStylesTool.ts`、`verifyTool.ts`、`pageEval.ts`、`scrollPageTool.ts`、`uploadPath.ts`、`browserToolRunner.ts`。
- 截图 / 证据：`src/main/browser/screenshot.ts`、`screenshotTool.ts`、`screenshotProvenance.ts`、`payloadSpill.ts`、`pageEnvironment.ts`、`src/main/util/captureSurfacePolicy.ts`、`src/main/webbrowser/webAgentCapture.ts`、`agentCompositor.ts`。
- 网络 / Mock / 覆盖率：`src/main/browser/dataTools.ts`、`networkTool.ts`、`consoleTool.ts`、`mockTools.ts`、`mockSafety.ts`、`mockRouteSpec.ts`、`mockEarly.ts`、`coverageTool.ts`、`coverageMigration.ts`、`src/main/webbrowser/netBodyFetch.ts`、`netBuffer.ts`、`netCapture.ts`、`webBrowserTypes.ts`。
- 下载 / 证书：`src/main/browser/downloadTool.ts`、`src/main/webbrowser/downloadAgent.ts`、`downloadStore.ts`、`webDownloadHost.ts`、`agentCertificateTrust.ts`、`src/main/util/certificateTrust.ts`、`webSessionPartition.ts`、`WebBrowserService.ts`。

## 八、验证、审核与待实测

- 定向回归（终态）：**135 个测试文件 / 1863 条测试全部通过**（`src/main/browser`、`src/main/webbrowser`、`captureSurfacePolicy.test.ts`、`certificateTrust.test.ts`、`builtinMcpBudget.test.ts`）；本轮涉及 9 文件 207 条、7 文件 179 条等分组复跑均绿。按契约 417 **未跑全量单测**。
- 接缝包：命中 `dev-harness-e2e`，**13 项 Vitest / 131 条通过**；7 个活体 E2E 目标按默认策略未启动 Electron。
- 静态门禁：`check-deps`、`check-reuse`、MCP 清单预算、`oxlint`、`git diff --check` 通过。完整 `typecheck` 仍被其他并发会话的 logger `LogWriteCounts`、Composer / modelPicker 测试类型错误阻断；架构门禁另有其他会话 `mobile/src/store/remoteStore.ts` 新增分支越界。本会话 111 个改动文件均在声明范围内，未回退他人改动。
- 对抗审核：多轮只读子代理复核，逐项修复目标绑定破坏性、证书双 tab 串证据、截图弱变化误杀、生产 `invalidate` 未接线、跨段函数并集、`items` 兼容形状、Mock batch 策略文案、签名截断、跨源帧丢失等反例；最终复核结论 **可交付（阻断 0 / 主要 0）**。
- **待用户真机实测**：① 两个 agent 标签交替传 `pageId` 不再报 `PAGE_TARGET_MISMATCH` 且旧自建页不被关闭；失败/自签导航后同标签可恢复；② 视口内改 DOM 但保持旧帧应报 `STALE_FRAME`，只改标题或离屏 DOM 不报错，超预算截图返回真实落盘产物；③ `downloads(list/wait/verify)` 返回大小与 SHA-256 且其他会话不可见、回执无绝对路径；④ 自签 HTTPS 首次得指纹、回传后必须审批、错误指纹不多发导航；⑤ 过滤型下拉真实选中、`resultLimit:8000` 连续分片、嵌套 DOM/循环对象/BigInt 返回结构化错误。

## 九、行为口诀

- **「pageId 即目标：动作前非破坏性绑定，内部选项不进公开参数；旧页不因隐式切页或审批拒绝被关」**。
- **「截图证据宁缺毋滥：二次白帧/冻结帧 fail-closed，视觉签名只看视口可见文本，截断只能 skipped 不能 passed」**。
- **「能力扩展守安全边界：下载只投影当前 agent 页签且不出绝对路径；证书逐次审批只信任当前 tab/origin/指纹；响应体审批不因 never-ask 绕过」**。
- **「兼容旧消费面：错误摘要 entries 保持字符串、items 保留条件字段、新元数据进 entryDetails」**。
