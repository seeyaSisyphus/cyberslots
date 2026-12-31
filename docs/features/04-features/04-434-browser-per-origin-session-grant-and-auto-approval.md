# 4.434 内置浏览器受限本会话授权与桌面全自动免批（A + B）

> 代码提交：`3eae7fbb9`（源站级本会话授权 + 桌面全自动免批 + 会话级允许全部）、`f98e32493`（第三轮验收反馈修复）、`a0e8fd88b` / `6119859f4` / `e6914f6b5` / `936a59a35` / `66759c408` / `62a233a79` / `f9dde6246` / `79540849f`（第四轮验收反馈收口）
> 范围：`src/main/browser/**`、`src/main/infra/approval*.ts`、`src/main/config/settings*.ts`、`src/main/ipc/system.ipc.ts`、`src/shared/{ipc.ts,domain/ui.ts}`、`src/preload/index.ts`、`src/renderer/src/{components/SettingsView.tsx,i18n/domains/settings.ts}`、`mobile/src/components/ApprovalCard.tsx`、`scripts/browser-arch-guard.mjs`

## 一、背景与判据

内置浏览器（browser use）的审批卡长期只有「本次允许 / 拒绝」与按工具名记忆的 `allow_session` 两档，在真实采集与调试场景（同一站点连点、反复读取同域下载、批量填表）里每步都要弹卡；而无人工值守的 `yolo` 会话在本地开发站上更要逐步点确认。

用户实测反馈与第三轮验收报告逐条核实后的判据：

- **功能设计遗漏（补齐为功能点）**：授权粒度只有「工具级」没有「源站级」，也缺少「整会话免批」与「按站点白名单免批」两个入口 —— 属漏入口，补齐后写成本文第二～六节。
- **纯代码缺陷（不写功能文档）**：验收报告中的 5 项纯实现问题（通配符匹配口径、提示文案缺合法形式、子帧列举、文档代次不递增）由 `f98e32493` 修复，见第七节，不登记为功能点。

## 二、源站级受限本会话授权（`allow_session`）

新增 L0 纯叶子 `src/main/browser/scopedGrant.ts`（零 electron / playwright / fs 依赖，由 `scripts/browser-arch-guard.mjs` B2 守卫），把三类此前「恒逐次审批」的高频操作收敛为**按精确 `http(s)` origin 的本会话允许**：

| 操作 | 记忆键 | 与工具级记忆的隔离 |
|---|---|---|
| `fill` / `fill_form` / `press_key` 命中敏感字段 | `${sessionId}\|sensitive:<origin>` | 不吃 `tool:fill`，`press_key` 混含移焦+编辑键时禁发 |
| `downloads({ action: "read" })` | `${sessionId}\|inspect:downloads_read:<downloadOrigin>` | 绑定真实下载来源域，非当前页 origin |
| `click({ repeat > 1 })` | `${sessionId}\|write:click_repeat:<origin>` | 隔离于 `tool:click` |

- `concreteHttpOriginOf` 只接受 `http:` / `https:` 且 `origin !== "null"`，小写归一含端口；`about:blank` / `data:` / `file:` / 不透明源一律返回 `undefined` → 退回逐次审批。
- 审批按钮文案由 `resolveScopedOptionLabel` 从**结构化 def/args + 已校验 origin 的 memKey** 生成，不嗅探自由文本目录名。
- 高风险场景不下发源站记忆键：`tainted` / `cs-secret://` 租约、跨源 iframe（`activeElement === "unknown"`）、`press_key` 多键混合序列。

## 三、会话级「本会话允许全部」（`allow_session_all`，B）

- 记忆键 `${sessionId}|browser:write`（`browserAllWriteGrantKey`），与 `computer:write` 隔离、随 `deleteSession` 清理；`GrantMemory` 新增 `addPinned`：**置顶记忆豁免 FIFO 500 条淘汰**，仍随 `clear` / `deleteSession` 移除。
- 审批卡末位追加「本会话允许全部」（`policyGate`），总选项数恒 ≤ 4，避免长文案被截断而错位。
- 应答强校验：`ApprovalBroker` 要求 `optionId` 必须属于本次下发选项集合，且 `allow_session_all` 缺 `allKey` 时一律拒绝并记 warn。
- 下发闸：`canAllowSessionAllForBrowserRequest` 对 `forcedApproval` / `tainted` / `planMode` 一律禁发该选项。

## 四、桌面专属全自动免批等级（A）

新增 L0 纯叶子 `src/main/browser/browserAutoPolicy.ts` 与共享类型 `BrowserAutomationLevel = 'off' | 'whitelist' | 'all'`（`src/shared/domain/ui.ts`）：

- **仅在 `permissionMode === 'yolo' && !planMode` 生效**（`isBrowserAutomationActive`），其余权限档位与 Plan 会话下等级形同关闭。
- `whitelist` 采用严格 `scheme + host/DNS 标签边界 + (effectivePort | :*)` 匹配（`originMatchesAutoWhitelist`）：显式端口缺省按 80/443 归一，`http://localhost:*` 支持任意端口，`https://*.internal` 强制 DNS 标签边界、裸 `*` 与畸形 IPv6 一律不匹配 —— **不复用 hostname-only 的 `navWhitelist`**。
- 本地开发预置 `BROWSER_LOCAL_DEV_WHITELIST_PRESET` = `http://localhost:*` / `http://127.0.0.1:*` / `http://[::1]:*`，设置页一键填入。
- **升权硬闸**：`automationLevel` 默认 `off`、白名单默认 `[]`（消毒去重、小写化、上限 50 条）；`SettingsStore.set()` 禁止从 `off` / `whitelist` 直接升为 `all`（降级允许），唯一升权通道是新 IPC `browser:automation-confirm-all` —— 主进程原生 `dialog.showMessageBox` 警告确认后才调用 `confirmBrowserAutomationAll()`。
- 桌面专属：该 IPC 不进远端 / 手机端设置投影与 RPC 白名单，手机端无法升权。

## 五、锁内复核与硬底线隔离

- **审批前固定目标快照**：`shouldPinTargetBeforeApproval` 统一判定哪些工具在弹卡前冻结目标页（`inspect` 档与 `new_page` / `list_pages` / `get_capabilities` / `set_mock_enabled` / `clear_mocks` 除外），免批直通与弹卡共用同一份 pinned 目标与漂移重试口径。
- **锁内重读实时权限态**：`scopedGrantResolver` 在会话串行锁内调用 `isAutoOrAllBypassStillValid` 复核实时 `permissionMode` / `planMode` / `browserUse` / `grants`，期间切 Plan、降级等级或清空记忆立即失效。
- **目标源站前置校验**：`navigate_page` / `new_page` 校验 `args.url`、`downloads(read)` 校验 `redactedUrl`、白名单下敏感 `fill` / `fill_form` 校验主框同源、`get_network` 免批时保留 `networkOriginFilter`；含 `>>` 的跨帧链、存在跨源/不透明子帧时的 `uid` 或非主框目标一律拒绝，探测异常统一 fail-closed。
- **A / B 均不可绕过的硬底线**：`planMode`、覆写已有文件、`get_storage(values=true)`、`memory_snapshot(mode='heap')`、高危 `mock_route`（`fetchReal` / `Set-Cookie` / `continueHeaders`）、`tainted` / `cs-secret://`、`fsGuard deny`、路径越界与符号链接逃逸、用户日常标签页保护；`certTrustCall` 不吃 `allRemembered` / `automationBypass`。

## 六、能力面、设置页与双端文案

- `get_capabilities` 与 `BrowserService` 披露 `automationLevel`、`automationWhitelist`、`sessionAllowAll`，并重写 `approvalPolicyNote`：显式说明「A/B 都只在 yolo 且非 plan 下生效，且都不绕过硬底线」。
- 设置页「工具 → 浏览器」增加等级选择、白名单输入与「填入本地开发预置」按钮；切到 `'all'` 走原生确认 IPC，取消则保持原值。i18n 键中英同步。
- 手机端 `ApprovalCard` 对 `allow_session_all` 用危险态配色（`border-err/45 bg-err/10 text-err`），不与普通 `allow_session` 混色。
- 审批文案统一口径：「必须逐次审批」改为「需要审批（可按该源站本会话授权）」，与真实能力一致。

## 七、第三轮验收反馈修复（纯代码缺陷）

- `mock_route` 通配符含 `?` 时改按 `origin + pathname + search` 匹配（`mockRouteSpec`），修正「注册成功但永不命中」。
- 证书指纹提示补出合法形式 `sha256/<base64>`（不接受 openssl 冒号分隔 hex）；落盘路径拒绝提示补合法绝对路径示例并提示勿用 `%VAR%` / `~` / `$VAR`。
- `snapshot` 的 `# frames:` 复用 `page.frames()` 按 URL 多重集补齐跨进程（OOPIF）子帧。
- 静态 `{html}` 注入前推进文档代次，`navigationId` 单调递增。

## 八、第四轮验收反馈收口（并发审批与披露口径）

第四轮四方（3 个使用方 + 总控）交叉验收：12 项检查 8 项已修复、4 项只剩边界，另报 7 条新发现。按黄金判据拆两类：**多入口披露 / 字段口径不一致属「功能设计遗漏（多入口不一致收口对齐）」**，本节记录；**并发审批分叉属状态收敛缺陷**（`a0e8fd88b`），与判定维度漏枚举（`e6914f6b5`）、参数缺格式预校验（`66759c408`）同属纯实现缺陷，已在 fix 提交留痕、不另立功能点。

- **并发审批归并（`scopedGrantResolver.requestApprovalCoalesced`）**：同波并发调用按 `(grants 实例, memKey)` 归并 —— 前导写入 `allow_session` / `allow_session_all` 后跟随者复用授权且**不置 `explicitlyApproved`**，前导被拒或超时则跟随者共享同一否定裁决；前导仅获单次 `allow` 或自身 `cancelled` 时跟随者独立重跑（绝不偷搭便车）。证书审批、`forcedApproval`、`tainted`、`cs-secret://` 预填不参与归并。
- **能力面披露按实时授权态派生（`capabilitiesTool`）**：`readResponseBody` / `fillSensitiveField` / `downloadRead` 的 `unattendedResult` 不再恒报 `POLICY_DENIED`，改由 `sessionAllowAll`、`yolo && !planMode && automationLevel`（`all` / `whitelist`）、`devtoolsWhitelist` 与 `devtoolsReadPolicy === 'session'` 派生 `allowed` / `allowed-if-whitelisted(-or-granted)` / `POLICY_DENIED` / `CAPABILITY_UNSUPPORTED`。
- **空页判定补「可见控件」维度（`pageEnvironment`）**：`hasVisibleContent` 的探测集合从 `canvas/svg/img/video/iframe` 扩到 `input/textarea/select/button` 与 `role=button|textbox|combobox`（跳过 `input[type=hidden]`），仍按 `display` / `visibility` / `opacity` / 尺寸过滤 —— 只有输入控件的页面不再被标 `blankDocument` / `degraded`。
- **截图面尺寸消歧（`screenshotProvenance`）**：报错载荷在 `surfaceSize` 旁输出 `surfaceKind: 'virtual' | 'physical'`，`physicalSurfaceSize` 仅在两者不一致时补充，消除「虚拟 1920x1080 与物理 0x0 谁可信」的歧义。
- **证书指纹审批前格式预校验（`certApproval`）**：`CERT_FINGERPRINT_FORMAT_RE`（`sha256/<base64>`）不匹配时在审批卡与 `GrantMemory` 读取**之前**直接返回 `CERTIFICATE_FINGERPRINT_INVALID` + `expectedFormat`，不再让 `AA:BB:CC` 白弹一次审批。
- **OOPIF 帧真实 URL 回填（`snapshotSelector.collectDomIframeSrcHints`）**：仅在存在空白子帧时轻探 DOM `<iframe src>`（500ms 与 32 条上限，正常页面零额外往返），按帧名优先 + URL 去重回填；去重同时统计帧名计数，避免同名跨源帧被误吞。
- **分页截断语义统一（`dataTools`）**：`get_console` / `get_network` 在 `nextCursor` 旁同步输出数值 `nextOffset`（= `windowSlice.omitted`），保留强绑定 `cursor` 防跨上下文复投，与 `snapshot` 的 `nextOffset` 口径对齐。
- **`lastValidUrl` 只给降级页（`builtinTargetPlan`）**：`builtinUrlHealthFields` 仅在 `chrome-error://` 降级时透出 `lastValidUrl`，健康 `about:blank` / `{html}` 注入页不再带上一站点地址；`fromPreviousDocument` 跨文档溯源标记保持不变。
- **验证（按契约 417 未跑全量）**：13 个定向 browser 单测文件 **145 例**、接缝包 `browser-evidence-tools` 22 文件 **245 例**通过；`typecheck:node` 0 错；`browser-arch-guard`（含 `--selftest`）/ `arch-budget-guard` / `hooks-guard` 通过。**待用户实测**：并发两次 `fill(#pw)` 只弹一张卡且两路结论一致；免批态 `get_capabilities` 报 `allowed`；仅控件页截图不再标 `degraded`；非法指纹直返 `CERTIFICATE_FINGERPRINT_INVALID`。

## 九、关键文件与回归锚点

- 纯策略叶子：`src/main/browser/scopedGrant.ts`、`src/main/browser/browserAutoPolicy.ts`
- 审批编排：`src/main/browser/toolPipeline.ts`、`src/main/browser/scopedGrantResolver.ts`、`src/main/browser/policyGate.ts`、`src/main/infra/approvalBroker.ts`、`src/main/infra/approvalGate.ts`
- 设置与 IPC：`src/main/config/settings.ts`、`src/main/config/settingsGroupSanitizers.ts`、`src/main/ipc/system.ipc.ts`、`src/shared/ipc.ts`
- 测试：`src/main/browser/browserAutoPolicy.test.ts`、`src/main/browser/scopedGrant.test.ts`、`src/main/browser/capabilitiesTool.test.ts`、`src/main/browser/BrowserServiceDownloadsRead.test.ts`、`src/main/infra/approvalBroker.test.ts`、`src/main/config/settings.test.ts`
- 第四轮收口回归锚点：`src/main/browser/snapshotSelector.test.ts`、`src/main/browser/consoleTool.test.ts`、`src/main/browser/networkTool.test.ts`、`src/main/browser/pageEnvironment.visualSignature.test.ts`、`src/main/browser/screenshotProvenance.test.ts`、`src/main/browser/certApproval.test.ts`、`src/main/browser/builtinTargetPlan.test.ts`
