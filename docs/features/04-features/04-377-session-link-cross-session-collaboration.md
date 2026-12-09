# 4.377 跨对话互读与直接委派（SessionLink · 去程带上下文 · 回程回执卡 · @@ 候选树）（2026-12-09）

## 1. 背景与用户诉求

用户在多引擎工作台里同时开着多个会话（前端 / 后端 / 评审），希望**在一个会话里直接引用另一个会话的上下文，或把任务直接派给另一个会话执行**，并给出了一串逐步收紧的诉求：

* 「调研同级目录的 orca 等 agent 客户端是怎么做对话之间互调、互相发送内容的，cyberslots 怎么设计一套对话沟通的交互？需要可以指派其他对话任务，也可以读其他对话的内容」；
* 「对话列表是复用现有组件吗？可以指派其他工作区下的对话吗」；
* 「对话里是否可以左侧菜单拖动过来到对话输入框里就作为一次指派了？这样的交互更方便一点」；
* 「@@ 太隐蔽了，能否做成类似 swarm 这样的功能图标？…可以，但默认加到加号菜单里，不是常用功能」；
* 「我从对话 A 拉入 B 指派任务，是把我输入内容原封不动发给 B？合理吗」；
* 「现在对方回执还用一段话显示在本对话里了？不合适，一起设计」（附截图：A 侧同时出现裸 `<session_link_return>` 用户气泡与重复的 `Result returned from …` 系统卡）；
* 「@@ 菜单里选择对话，你看看能否复用自动任务里选择对话的组件，能有层级，能显示运行中状态，默认排在前面的是本workspace」；
* 「输入框里魔法贴没有 cursor pointer，read 小图标根本看不清是一本书看起来就是一个白色方块，指派图标和 swarm 还重复了」；
* 「在总控台 live 模式展开的对话弹窗里，点击 sessionlink 魔法贴，弹出的编辑小窗定位不对，没定位到魔法贴位置」。

本模块即这套能力的 as-built 说明，覆盖首期落地（2026-12-09 `feat(sessionLink)` 提交）与本轮追加（去程带源对话上下文、回程回执卡重构、`@@` 候选树、图标与光标、浮层定位、以及 `opencode` / `dsh` 两路只读审核后的多轮加固）。

---

## 2. 判据：哪些属功能设计遗漏，哪些属纯代码 bug

* **功能设计遗漏 / 收口（写进本模块）**
  * 只规划了「派发时把正文透传给目标」，**漏了「把源对话上下文一并带过去」这条去程设计**：目标会话只看到一句口语（「按刚才讨论的方案重构」），既不知道来源，也无法回看源对话；`promptMeta` 当时只用于画 UI 徽标，没进模型输入。
  * 只规划了「回传时把结果投给源会话」，**漏了「回执的用户可见形态」**：把整段 `<session_link_return>` XML 当成普通用户消息投递，源会话里出现裸 XML 右侧气泡，还额外叠一张重复的 `returned` 系统卡，并污染吸顶提问胶囊与回合目录。
  * `@@` 候选只规划了「平铺列表 + 简单搜索」，**漏了「与自动任务同一套树形层级 / 运行中状态 / 本工作区置顶」**；同一交互在自动任务里已有组件，两处口径分叉。
  * 只规划了「胶囊可点跳转」，**漏了「目标已删除 / 属隐藏会话（sidechat、赛马角色、衍生会话）时的可点性门禁与文案区分」**。
  * 只规划了「派发留空由主进程补兜底指令」，**漏了「空派发的前端防呆」**（桌面端只放 `⚡B` 直接回车时模型只收到上下文、没有任何指令）。
  * 只规划了「桌面的 `📖/⚡` 文本图标」，**漏了「跨端统一矢量图标 + 可点光标」**（`📖` 在 11px 下糊成白方块、`⚡` 与 Swarm 闪电撞车、`.oc-file-chip` 的 `cursor: default` 覆盖了可点胶囊的手型光标）。
* **纯代码 bug（不进功能列表，按 bug-patterns 记录）**
  * `PopoverSurface` / `SessionLinkPopover` 锚点首帧为 `null`、节点被重建后仍指向已拆离节点 ⇒ 编辑小窗落到右上角或整张输入卡角落。
  * 移动端发送失败回填草稿时，异步 `clearDrafts()` 与同步 `liveDraftRef` 失步 ⇒ 旧正文拼成两份。

---

## 3. 共享契约真源（`src/shared/sessionLink*.ts`）

* **`@shared/sessionLink`**：协议版本（`SESSION_LINK_PROTOCOL_VERSION = 2`，兼容基线 `SESSION_LINK_MIN_PROTOCOL_VERSION = 1`）、草稿胶囊模型 `SessionLinkDraftItem`（`mode` / `readScope` / `turnIds` / `awaitReturn` / `includeSourceContext` / `crossWorkspace` / `archived`）、提示元信息 `SessionLinkPromptMeta`、系统审计卡 `SessionLinkSystemNotice`、执行计划派生 `deriveSessionLinkExecutionPlan`、目标资格校验 `isEligibleSessionLinkTarget`（`self` 恒禁）、草稿 sanitizer、提交幂等指纹 `buildSessionLinkSubmitFingerprint`、非尊重放判据 `shouldRotateSessionLinkNonce`、设置 sanitizer 与 `DEFAULT_SESSION_LINK_SETTINGS`、跨工作区作用域键。
* **`@shared/sessionLinkSlice`**：按回合切片（`recent_1 / recent_3 / recent_6 / full_summary / turns`）+ 单一字符预算 `SESSION_LINK_TOTAL_READ_CHARS = 40_000`；跨工作区时工具目标与变更文件路径降级为 basename，正文只做错误信息脱敏（**不是全文路径脱敏**，见 §10 已知边界）。
* **`@shared/sessionLinkLoopGuard`**：链路血缘与派发环路守卫（最大深度 / 扇出），读取不受环路预算拦截。
* **`@shared/sessionLinkChips`**：行内标记 `⟦SL:id⟧` 的生成 / 展开 / 纯文本化、胶囊范围短签 `formatSessionLinkChipScopeTag`、空派发判据 `validateSessionLinkDispatchInput`、隐式任务文案 `buildImplicitSessionLinkPrompt`、模型侧前缀注入 `attachSessionLinkPrefix`（保证原生斜杠 `/` 仍在字节 0）。
* **`@shared/sessionLinkTree`**：`prepareSessionLinkTreeMetas`（候选 + 本地全量会话宇宙合并，按「本工作区优先 → 家族最近活动 → 自身 `updatedAt`」稳定排序）与 `promoteCurrentWorkspaceGroups`（当前工作区 / 项目组稳定置顶并打 `isCurrentWorkspace`，哈希工作区键规范化为可读文案）。
* **`@shared/sessionLinkReturn`**：回传信封严格解析 `parseSessionLinkReturnEnvelope`、严格判据 `isStrictSessionLinkReturnText`、截断兜底 `extractFallbackSessionLinkReturn`、纯文本化 `formatSessionLinkReturnPlainText`、摘要 `summarizeSessionLinkReturnBody`；与主进程 `escapeReturnBody` 的转义规则严格对称。

---

## 4. 宿主侧编排（`src/main/sessionLink/**`）

* **`SessionLinkService`** 统一收口 UI 与 MCP 两条通道：
  * 含 `dispatch` 链接时**宿主不跑模型**，只写一条 `notice.type='sessionLink'` 的 system 审计卡（`dispatched`），正文直接进目标会话（空闲即跑，忙碌则进目标 Outbox 队列）。
  * `awaitReturn` 由因果追踪器驱动回传：聚合防抖、用户输入让路、停止 / 错误 fail-closed；`returnAcceptedAt` / `returnedAt` 落盘，重启后 `reconcileOnStartup` 对账。
  * `SessionLinkStore` 落盘 `session-links.json`：记录、告警、nonce 账本（**nonce 绑定源会话 id**，跨会话重放被拒）、写盘串行链（AsyncLocalStorage 写锁）、`trimToCap` 只淘汰终态记录（`pending` / `running` / 已完成待回传一律保护）。
* **`SessionLinkReader`** 读目标转录：回合目录、按回合切片、压缩摘要；新增 `getSourceOutline` / `materializeSourceContext` **专用窄入口**读取「宿主自身」上下文（普通 read / dispatch 路径的 `self` 禁令不放宽）。
* **`sessionLinkMcpHandler` + `sessionsMcpProvider`**：向引擎注入 `session_list` / `session_outline` / `session_read` / `session_dispatch` 四个 MCP 工具，带每回合读取与扇出配额账本。
* **跨端通道**：`app/sessionLinkApp` 门面（D6/D9 端口化）→ IPC（`sessionLink.listCandidates` / `outline` / `sourceOutline` / `submit` / `state` / `cancel` / `retryReturn`）、RPC（手机端同名路由）、preload 三处同源；跨端 settings 投影同步 `sessionLink` 配置与协议版本。

---

## 5. 去程：派发时附带源对话上下文（本轮核心）

1. **草稿与设置**：`SessionLinkDraftItem.includeSourceContext`（仅 `dispatch` 生效）+ `readScope / turnIds` 复用为「源对话快照范围」（`dispatch` 模式下不再有第二套平行字段）；设置项 `defaultDispatchIncludeSourceContext`（默认 `false`）与 `defaultDispatchSourceScope`（默认 `last_turn`）；`read ↔ dispatch` 模式切换时清空 `turnIds / turnIndices`，杜绝 B / A 回合编号串用；sanitizer 与提交指纹同步收口。
2. **快照时机**：`executeDispatch` 在**持久化记录与写入 `dispatched` 审计卡之前**捕获 `<dispatch_source_context>`（按目标会话视角判定跨工作区并脱敏），避免把审计卡自己截进快照；快照与 `[📖 参考对话]` 共用同一个 `40K` 总预算。
3. **瞬态投递**：`dispatchContext` 随 Outbox 项 / 队列项 / Antigravity 切号重放载荷一起走，**不进 `UnifiedMessage` / `MessageStore` / `RemoteQueuedItem` / 自动标题**；出队与崩溃恢复两条路径都完整透传（首轮审核发现「忙碌排队后自动出队丢失源上下文」的 P0 即在此收口）。
4. **模型侧信封**：`<session_link_dispatch from_session=… await_return=…>` 与源上下文**只在 `SessionPromptCoordinator` 的斜杠 / 技能路由判定之后**经 `attachSessionLinkPrefix` 注入 `engineText`；`displayText` 保持用户正文，`/compact` 等原生命令的 `/` 仍在字节 0。
5. **空派发防呆**：发送按钮保持可点；只有 `⚡B` 且无正文 / 附件 / 选区 / 其他读取链接、也未开启「附带当前对话上下文」时，桌面与手机端统一拦截并弹提示（`sessionLinkEmptyDispatchToast`）保留草稿，主进程再兜一层 fail-closed。
6. **输入区反馈**：胶囊追加范围短签（`含末轮` / `含近3轮` / `含自选(n)`），输入框 placeholder 随是否附带上下文切换；桌面浮层与移动编辑抽屉都能展开「自选回合」并复用 `sessionLink.sourceOutline` 拉取宿主自己的回合目录。
7. **目标侧来源**：B 的气泡角标「由 A 派发」可点击回跳 A（`restoreRace: false`、归档目标只读打开），**不再额外挂一个会物化的 `[📖 A]` 胶囊**（避免 undo 回填把它当普通引用再发一次）。

---

## 6. 回程：回执只留一张可展开里程碑卡（本轮核心）

1. **主进程投递不变**：`flushAutoReturnInner` 仍以 `<session_link_return …>` 信封投给源会话模型（防提示词注入、跨引擎一致），`text` / `displayText` 均为信封。
2. **严格解析 + 兜底**：`parseSessionLinkReturnEnvelope` 要求整条文本从首字节起匹配完整信封、属性合法、尾部只能是固定中英后缀；截断 / 大小写变体 / 前缀污染则走 `extractFallbackSessionLinkReturn`（同样要求整条以信封开头、尾部必须是已知后缀前缀），**绝不吞掉普通提问**。
3. **流内去噪**：`turnFold.buildStream` 仅当该批信封的全部 `linkId` 都存在配对 `returned` 审计卡时，才隐去原始 XML 用户消息；孤立历史消息（无配对卡）由桌面 `MessageItem` / 手机 `MessageBubble` 就地渲染成同款回执卡。
4. **不污染导航**：`questionPin` / `turnOutline` 与主进程回合目录、`historySeed`、`sessionExport` 共用同一严格判据，回执既不进吸顶提问胶囊、也不占回合刻度；种子 / 导出改为可读纯文本（JSON 导出保留原始结构）。
5. **回执卡**：`returned` 审计卡默认 1~2 行纯文本预览，支持「查看回传 / 收起」展开 Markdown 详情；桌面展开区接 `MdLink` / `MdCode` / 图片灯箱（**修复外链劫持主窗口**），右上「查看目标对话」按 `jumpable / unavailable / deleted` 三态渲染；移动端同构（无 `border-b`、无嵌套实线框）。
6. **摘要口径**：`extractTurnSummary` 排除 `planDoc`（计划文档不算执行结论），超 4K 时按 `capMiddlePreservingTail` **保留头 + 尾**并插入「中间部分已折叠」标记，`summaryTruncated` 随通知下发，双端展示提示并可跳目标看全文；批装上限 4 条 / 16K。

---

## 7. `@@` 候选树与「+ → 关联对话」

* 桌面 `AtSessionMenu` / `SessionLinkPickerPopover` 与移动 `AtSessionSheet` / `SessionLinkPickerSheet` 都复用自动任务的树形原语：`buildCronTreeGroups`、`CronSessionGroupHeader`、`CronSessionEngineBadge`、`CronSessionRowFrame`（24px 缩进步进 + 导轨线 + 折叠箭头）。
* 层级：按 `parentId` 链路缩进并画导轨；跨引擎分支显示 `⇄`；组头可点击折叠 / 展开（`onMouseDown` 先 `preventDefault()`，不抢编辑器或搜索框焦点）。
* 运行中：优先读实时活跃态（桌面 `useSessionActivityMap()` / 移动同源），回退候选自带 `running`，在引擎图标外圈渲染 `PlanetOrbit` 星轨并打 `data-running="true"`。
* 排序：本工作区 / 当前项目组稳定置顶并带「当前工作区」标识；组内按家族最近活动排序（`sessionLinkTree`）。
* 键盘：`ArrowDown / ArrowUp / Enter / Tab` 与树形**可见**行 1:1 对应（折叠后跳过隐藏子行并 `scrollIntoView` 跟滚）；候选拉取上限放宽到 60，避免分支 / 跨组项被截断。

---

## 8. 跳转与可点性门禁

* 桌面 `sessionLinkJump.ts`：`getLinkedSessionJumpState` 统一返回 `jumpable / unavailable / deleted`（不存在=已删除；`sidechat` / `derivedKind` = 不可跳转）；`openLinkedSessionTarget` 先收浮层与看板、`selectSession(..., { restoreRace: false })`（不被驻留赛马页拉回全屏）、赛马快照缺失时 `rlog.warn` 并跳过侧栏 reveal、归档目标只读打开不 reveal。
* 桌面 `SessionLinkChipPill` 由 `UserSessionLinkRow`（独立胶囊行）与 `UserBubble`（行内 `⟦SL:⟧` 胶囊）共用：可跳转渲染 `<button>` + 手型光标；不可跳转降级为无 `onClick` 的 `<span>`，提示区分「目标对话已删除」与「目标不可跳转」，并由 `index.css` 的 `.oc-file-chip.oc-sl-chip.cursor-default` 规则把光标压回 `default`。
* 移动 `mobileSessionLinkJump.ts`：`live → #session/:id`、归档 `→ #session/:id?archive=1`、都查不到返回 `false` 且不改 hash；`MobileSessionLinkChip` 同一实现供独立胶囊、行内胶囊与系统审计卡复用，已删除目标降级为带 `aria-label` 的静态 `<span>`。

---

## 9. 图标与视觉

* `@shared-ui/components/SessionLinkModeIcon`（桌面 / 移动薄包装 + `shared-ui-registry` 登记）统一两枚矢量图标：**读 = `Eye`（`--info`）**、**派 = `Send` 纸飞机（`--accent`）**；纯文本序列化与历史消息仍用 `[📖 …] / [⚡ …]` 字样（不回写正文）。
* 行内胶囊恢复手型光标：`.oc-file-chip` 在 `@tailwind utilities` 之后声明且特异性更高，故显式补 `.oc-file-chip.cursor-pointer / .oc-sl-chip / .oc-sel-chip / .oc-ann-chip` 及其子节点的 `cursor: pointer`，禁用输入框统一 `not-allowed`。
* 胶囊内的范围短签（`含末轮` 等）由 `formatSessionLinkChipScopeTag` 派生展示，不进纯文本序列化。

---

## 10. 浮层定位与已知边界

* `PopoverSurface.measure()` 读取锚点前先判 `isConnected`，避免拆离节点返回 `{0,0,0,0}` 被当成合法坐标；`SessionLinkPopover` 改为稳定只读 getter + 即时重查（`dataset.linkId` 匹配且仍在 `anchorScopeRef` 内才复用），并用 `MutationObserver` 监听胶囊重建 / 延迟插入后重绑。
* **已知边界（有意为之）**：跨工作区切片只对工具目标 / 变更文件路径做 basename 降级，正文中的自然语言路径不脱敏；`dispatchReadBudget` 属服务端预算元数据，会随用户消息落库（正文快照不入库）；`sessionLink.dispatchContext` 会随 Outbox 快照下发到桌面渲染层（仅用于队列展示与重启恢复，不进远程 `RemoteQueuedItem`）。

---

## 11. 多轮只读审核与加固（`opencode` / `dsh`）

| 轮次 | 发现 | 处置 |
| --- | --- | --- |
| `opencode` 第 1 轮 | 忙碌排队出队丢 `dispatchContext`（P0）；Antigravity 切号重放丢全部 SessionLink 上下文；`flushOrThrow` 窗口内取消仍入队；`error_hold` 后回传永久搁置；4K 头部截断丢结论；`planDoc` 混入摘要 | 出队 / 恢复双路径补齐透传；`AntigravityRecoveryReplayExtras` 带 `extras` 重放；写盘后二次复检 `cancelled`；`error_hold` 登记延后唤醒并去重告警；改「头 + 尾」中段折叠 + `summaryTruncated`；`planDoc` 仅在无正文时回落 |
| `dsh` 第 1 轮 | 回执展开区 `MdRender` 缺 `a` / `code` 覆写 ⇒ 外链劫持主窗口（P0）；非严格信封仍露裸 XML；4K 截断无提示；「查看目标」不区分归档 / sidechat / 赛马；桌面只读空文本不发默认指令（与手机端不一致） | 补 `MdLink` / `MdCode` / 灯箱 + 主窗 `will-navigate` 兜底；新增 `extractFallbackSessionLinkReturn` 兜底卡；截断提示；`sessionLinkJump` 三态与 `restoreRace: false`；桌面空只读补隐式指令 |
| `dsh` 第 2~4 轮 | 降级胶囊仍是手型光标；`UserSessionLinkRow` / 行内胶囊 / 手机三处仍是直跳旁路；移动 `?archive=1` 缺失；`escapeReturnBody` 与反转义不对称 | 补 `cursor-default` 覆盖规则 + 正则断言；三处旁路统一走 `openLinkedSessionTarget` / `openMobileLinkedSession`；补 `archive=1`；反转义补齐悬挂标签形态 |
| 交叉复核 | `SessionLinkStore` nonce 未绑定源会话（跨会话重放风险）；`trimToCap` 可能淘汰待回传记录；RPC 跨工作区附件/选区只认单一 meta | nonce 记 `sourceSessionId` 并在载入时校验；`trimToCap` 保护 `pending/running/已完成待回传`；`ingestFileAttachments` / `ingestSelections` 支持多 meta 候选路径 |

---

## 12. 验证与待实测

* 静态门禁：`npm run typecheck`（node / web 含 25 项构建守卫 / mobile / tests）exit 0；`npm run lint` 91 ≤ 基线 105；`npm run verify:artifacts` 0 违规；`node scripts/check-deps.mjs` 0 违规。
* 定向单测（按契约 417 **未跑全量**）：最近一轮 23 份 Vitest 套件 **494 例全绿**，覆盖 `sessionLinkReturn` / `sessionLinkSlice` / `sessionLinkTree` / `sessionLinkLoopGuard` / `turnFold` / `questionPin` / `turnOutline` / `SessionLinkService` / `sessionLinkRpc` / `antigravityRecovery` / `sessionCoordinators.unit` / `settingsProjection` / `sessionLinkUi` / `sessionLinkMobile` / `Composer.*` / `MessageItem.copyQuestion` / `streamKernel.imports` / `transcriptCrossEnd.parity`。
* **待用户实测**：
  1. 在 A 里 `@@` 或 `+ → 关联对话` 选 B 并切「派发」：只放胶囊直接发送 → 应弹提示并保留草稿；开启「附带当前对话上下文（含末轮 / 自选回合）」后发送 → B 侧气泡出现可点「由 A 派发」角标，且模型确实引用了 A 的内容。
  2. B 跑完自动回传后回到 A：不再出现裸 `<session_link_return>` 气泡，只保留一张默认 1~2 行、可「查看回传 / 收起」的回执卡；吸顶提问胶囊与回合目录不被污染；长回传出现「中间部分已折叠」提示且可跳 B 看全文。
  3. `@@` 菜单：本工作区置顶并带标识、父子分支有导轨缩进与 `⇄`、运行中会话图标外圈有星轨、方向键与 `Enter/Tab` 选中行与高亮一致。
  4. 输入框魔法贴：悬停为手型光标；「读」为蓝色眼睛、「派」为金色纸飞机且与 Swarm 闪电区分；总控台 QuickZoom 里点魔法贴，编辑小窗紧贴该胶囊弹出。
  5. 指向已删除 / 隐藏会话的胶囊与审计卡：不可点击、光标非手型、文案区分「目标对话已删除」与「目标不可跳转」；归档目标可点开且手机端带 `?archive=1`。

---

## 13. 行为口诀

**「读要能被看见，派要能被追溯：去程带上下文、回程只留一张卡；跨对话的胶囊只在自己有目标时才可点，源对话永远不在自己的候选里。」**
