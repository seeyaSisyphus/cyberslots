# 4.432 内置浏览器工具层证据链与降级判据收口

> 代码提交：`943cb658d`（敏感聚焦/按键探测 + 审批回执）、`2b55d665c`（导航降级 + 页面/下载）、`28846b995`（响应体解码 + 缓冲代次 + 证书信任）、`3dd35ffe2`（截图归因 + iframe 提示）
> 范围：`src/main/browser/**`、`src/main/webbrowser/**`、`src/main/util/responseBodyText.ts`

## 一、背景与判据

2026-12-30 由三路跨引擎审核（`antigravity` / `kimi` / `codex`）对内置浏览器（browser use）与内置浏览器宿主（webbrowser）提出 9 项 P1 与若干 P2 问题。逐条核实后的共同主线只有两条：

1. **不可读即放行**：探测/降级/证据链路在「读不到、超时、异常、跨源不可读」时默认按成功或按安全处理，与本仓库既定的 fail-closed 设计相反。
2. **证据被早退吞掉**：降级回执、原始错误证据、iframe 提示在大页面截断、纯 iframe 页、空文本早退等分支上丢失。

判据：**实现与既定设计不符的纯代码缺陷**（不新增功能面、不改工具语义）。其中敏感聚焦探测漏审批一类属既归档模式 `BP-BROWSER-021` 复发，已回填活跃表并计次。

## 二、敏感聚焦与按键变更判定（fail-closed）

- **三态探测**（`src/main/browser/probePage.ts`）：新增 `probeActiveElementSensitiveState`，返回 `sensitive` / `not-sensitive` / `unknown`。跨源 iframe 不可读、探测抛错、穿透超过深度上限一律 `unknown`，`probeActiveElementSensitive` 对 `unknown` 返回 `true` 强制审批。
- **误报抑制**：只有可编辑态（`INPUT` / `TEXTAREA` / `isContentEditable` / `textbox` / `searchbox` / `spinbutton`）才计入敏感聚焦，聚焦 `<button aria-label="Show password">` 不再误弹审批；`IFRAME` / `FRAME` 大小写与探测前捕获的 `probedUrl` 在 `finally` 中复用，避免 await 后 URL 漂移。
- **按键变更判定**（`src/main/browser/keyAlias.ts`）：改为「保守非编辑导航键白名单 + `splitNormalizedChord`」，正确处理 `Shift++` 与 `Left`/`Right` 修饰键；覆盖 `Key*` / `Digit*` / `Numpad*` / 标点键名 / `Control+KeyV` / `ControlLeft+v` / `ShiftLeft+Insert` / `Shift+Delete` / `Control+Backspace` / `Control+Delete` / `Control+z` / `AltGr`。仅 `{Control|Meta|ControlOrMeta}+{a|c}` 走免审批。
- **多键序列**：`isMixedFocusAndMutateKeySequence` 命中「移焦 + 编辑」组合（如 `"Tab s e c r e t"`、`"Tab Control+KeyV"`）时直接走审批，不产生任何 `Tab` 半副作用。

## 三、导航降级判据收紧

`src/main/browser/navProbe.ts` 拆出 `probeNetworkIdlePartial` + `buildNetworkIdlePartialResult`，只允许 `source: "goto" | "reload"` 进入降级判定：

- 拒 HTML 注入超时（`setDocumentContent` 路径）当导航成功；
- 拒 `about:blank`（除非目标即 `about:blank`）；
- 拒 `goto` 未改变 URL；
- 已知 `preNavLoaderId` 时要求主帧 `loaderId` 已推进。

同时取消早退，保留视口重放、`refreshPageInfo`、`verifyPostNavigationState`（`initScriptExecuted`）、`mocksLost`、`certTrust` 作用域标记与 `fgNote` / `keepNote` / `mockNote`。HTML 注入代次提交从 `onBeforeSetContent` 改为 `onAfterSetContent`，仅在 `Page.setDocumentContent` 成功后推进，避免失败/超时污染当前文档日志归属。

## 四、响应体解码与截断证据（跨后端统一）

新增共享纯叶子 `src/main/util/responseBodyText.ts`，由 `netBodyFetch.ts`（内置宿主）、`netCapture.ts`（内置抓包）与 `pwDebugCollector.ts`（Playwright 调试采集）三处复用同一实现：

- 统一剥离 `content-type` 参数与直报 MIME，拒 PDF / PEM / PNG / JPEG / GIF / ZIP / GZIP / WASM / 含 NUL / 异常控制字符密度 / 非法 UTF-8；
- 上限统一（消除 64 KiB 与 16 KiB 分叉）；
- 非 base64 且无 MIME 的响应同样过校验，`base64PreTruncated` 在多字节 UTF-8 上不再丢标；
- `dataTools.ts` 在 `includeBody` 与 `includeShape && !includeBody` 两个分支均传播 `bodyTruncated`，并对截断响应输出 `resShape: "(unparsed)"`，不再把截断内容当完整 JSON。

## 五、缓冲代次与证书信任清理

- `netBuffer.ts` 导出 `CONSOLE_LOG_CAP = 300` 作为单一真源，`webSessionPartition.ts` 复用，消除魔法数。
- 全量清空（`clearNetBuffers` / `agentClearDebug` / `pwDebugCollector.clear()`）时复位 `netEvictedSeq` 与 `consoleLogEvictedSeq`，`networkTool` 传递**过滤前**的 `bufferEarliestId`，避免「跨域过滤」被误当成「容量淘汰」。
- `agentCertificateTrust.ts`：`errors` 绑定 `globalClearEpoch`，`clearAll()` 后旧错失效（阻断在途 `trust()` 竞态）；`groupClearSeq` 限容 128，淘汰时自增 `globalClearEpoch`。

## 六、截图归因、隐藏视口与可见内容

- 白帧不再直接改判为不可恢复：保留 `BLANK_FRAME`，`hostLocked` 作为上下文写入回执（`screenshotTool.ts`）。
- `screenshotProvenance.ts`：`HOST_LOCKED` 标 `recoverable: true`；`!tabVisible` 且存在 `virtualViewport` 时，即使物理 bounds 非零也输出逻辑 `surfaceSize` 并附 `physicalSurfaceSize`。
- `pageEnvironment.ts` 新增 `hasVisibleContent`（排除 `opacity: 0` 文本，识别可见 `canvas` / `svg` / `img` / `video` / `iframe`）参与 `isDegradedDocument` 判定，纯图形页不再误判降级、不可见文本不再冒充内容。

## 七、iframe 提示与深 DOM 验证

- `snapshotWire.ts` 的 `FrameTreeWire.frame` 补 `url?`；`snapshotSelector.ts` 与 `browserDomTools.ts` 复用 `frameOrigins` / `isConcreteFrameOrigin`，`sandbox` / `data:` / `blob:` 等 opaque origin 标为 `cross-origin`，frame URL 用 `cutText(..., 160)` 限长避免吃光 diff 预算。
- `frameTools.ts` 拆出 `getExtractContentFrameHint`；`browserToolRunner.ts` 把提示移到 `spill` / `truncate` **之后**，并同时附着在空文本早退路径 —— 大页面与纯 iframe 页面（主文档无可见文本）都能看到 `[frames]` 提示。
- `verifyTool.ts`：`collectDeepRoots` 每个 document / 开放 `shadowRoot` 只跑一次 `querySelectorAll`（消除 O(N×depth) 重复遍历）；非法选择器返回 `invalid_selector` 失败；运行时错误读取不可用时 `console_clean` / `network_clean` 明确失败（`evidence_unavailable`），不再吞错返 0。

## 八、页面工具、下载与审批回执

- `pageTools.ts`：新增 `evictOldestManagedPageIfFull`（`MANAGED_PAGE_LIMIT = 20`），达上限只回收最旧非活动、非隔离自建页并写回执；证书 `not-found` 清理关页后返回 `recoverable: false, tabClosed: true`，不再指示复用已关 `pageId`。
- `downloadTool.ts`：`downloads({ action: "wait" })` 无 `id` 时移除跨轮 `lastMatched` 缓存，锁定首次命中 `pinnedId` 但每轮只读最新快照（taint / 淘汰后不再经超时 `lastKnown` 泄漏元数据）；`sleep(ms, signal)` 支持即时 abort。
- `argValidation.ts` / `policyValidation.ts`：`validatePageIdFormat` 在 `JSON.parse` 前强制长度与 JSON 上限，并覆盖 `select_page` / `show_page` / `close_page`。
- `approvalText.ts` / `toolPipeline.ts`：`approvalDenial` 有 `hint` 时仍保留 `errText`，`denialReason` 区分 `denied` / `cancelled`，`retryTarget: { kind: "none" }` 与重试路径 `explicitlyApproved = true` 对齐。
- `capabilitiesTool.ts` 按 `approvalChannelAvailable` 输出通道说明，区分逐次审批与可会话授权项，不再在无审批通道时声称已挂载。
- `artifactBroker.ts` / `saveTarget.ts`：Windows `%VAR%` 按路径段匹配（含 `%ProgramFiles(x86)%`）并不再误伤 `100%done%2.png`，补 `$HOME` / `~/`；锁内漂移检查纳入 `rootKind`。

## 九、回归锚点与验证

- 静态门禁：`scripts/browser-arch-guard.mjs`、`scripts/check-deps.mjs`、`scripts/arch-budget-guard.mjs` 全绿；热点文件分支余量回落（`toolPipeline.ts` 398→391、`webAgentBridgeHost.ts` 398→396，其余 ≤396/400）。
- 类型检查：`tsc --noEmit -p tsconfig.node.json` 与 `test/tsconfig.json` 均 0 错误。
- 定向单测：30 个受影响文件 574/576 → 修复 2 处后复跑 4 文件 156/156 全绿。**未跑全量**（契约 417）。
- 新增/更新回归锚点：`keyAlias.test.ts`、`probePage.test.ts`、`navProbe.networkidle.test.ts`、`verifyTool.test.ts`、`screenshotProvenance.test.ts`、`screenshotTool.test.ts`、`dataTools.test.ts`、`netBodyFetch.test.ts`、`agentCertificateTrust.test.ts`、`pwDebugCollector.test.ts`、`downloadTool.test.ts`、`artifactBroker.test.ts`、`browserDomTools.test.ts`、`policy.test.ts`。

## 十、待实测与已知遗留

- **待用户实测**（未在 Windows 真机复测）：① 旧页/注入超时的 `networkidle` 不误报成功；② 密码框 `KeyA` / `Control+KeyV` / `Tab s e c` 触发审批而 `<button aria-label="Show password">` 不弹；③ `verify_page` 非法选择器与采集失败明确报错且深 DOM 不卡顿；④ 锁屏白帧与隐藏非零 bounds 回执；⑤ 无 MIME 的 PDF/PEM 拒解与截断响应 `resShape: "(unparsed)"`；⑥ 主文档无可见文本/超长文本的 iframe 页仍见 `[frames]` 提示。
- **已知遗留**：`pageTools.ts` 的 `new_page` 分支把 `networkIdlePartial` 赋值后未消费，降级提示在该路径丢失（同时构成 1 处 `no-unused-vars`），待代码会话修复。
