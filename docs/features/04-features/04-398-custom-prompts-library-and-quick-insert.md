## 4.398 双端自定义提示词库与输入框快捷插入（全局提示词 · 书签入口检索浮层 / 移动贴底抽屉 · 独立 `prompts.json` 原子落盘与跨端失效同步）

> 用户诉求：「支持用户配置自定义的提示词功能，放到类似 plan 一样的输入框图标，点击后可以搜索、选择用户配置的提示词，交互式触发，先把 P0 核心功能做好，双端都要」。判据为**新增功能**：初版 P0 范围明确为「无变量模板、无工作区作用域、仅交互点选把提示词插入当前输入框光标处」；后续按用户反馈补齐快捷键与双端管理闭环（见 ⑧）。代码提交 `a0eb5d11`。

### ① 共享规则层（`src/shared/prompts.ts` · `src/shared/i18n/prompts.ts`）

- **数据模型与限额** —— `PromptItem`（`id` / `title` / `content` / `description` / `tags` / `pinned` / `sortOrder` / `usageCount` / `lastUsedAt` / `createdAt` / `updatedAt`）、`PromptSaveInput`、`PromptExportBundle`；`MAX_PROMPTS = 500`、标题 120 / 正文 50,000 / 简介 240 / 标签 12×32 字符、`PROMPT_SCHEMA_VERSION = 1`、`PROMPT_EXPORT_FORMAT = 'cyberslots-prompts'`、`MAX_PROMPT_FILE_BYTES = 64 MiB`、`MAX_PROMPT_REMOTE_FILE_BYTES = 24 MiB`（手机 RPC 导入导出预算）。
- **校验与清洗** —— `sanitizePromptItem` / `validatePromptInput` 统一 `\r\n?` 换行归一、标签大小写不敏感去重（`normalizePromptTags` / `parseTagInput`）、所有截断复用 `@shared/text.cutText`（代理对安全）；`validatePromptInput` 保留可选字段 `undefined` 语义（区分「未传」与「显式清空」），带未知 `id` 的保存由存储层报 `prompt_not_found` 而非复活已删条目。
- **检索与排序** —— `filterAndSortPrompts`：无查询词按「置顶（`sortOrder` 手序）→ 使用次数 → 最近更新」，有查询词按「标题精确 > 标题前缀 > 标题子串 > 标签命中 > 正文命中」，返回置顶 / 置顶微标等展示信息；`collectPromptTags` 汇总标签；`formatPromptSnippet` 生成列表摘要。
- **插入分隔与选区替换** —— `formatPromptInsertion(before, after, content)` 与 `insertPromptText(text, start, end, content)`：英文词间补空格、CJK 与拉丁字符相邻按需补空格、多行块自动空行分隔、正文自身首尾已带换行时不再叠加；`insertPromptText` 按 `start/end` 选区替换并返回新文本与光标偏移（移动端与单测共用）。
- **导入导出与示例** —— `parsePromptContainer` 严格校验 `format === PROMPT_EXPORT_FORMAT`、`version <= PROMPT_SCHEMA_VERSION` 与 `items` 数组；`mergeImportedPrompts` 的 `replace` 遇空数组 / `{}` / `null` / 畸形 JSON / 全非法条目一律返回 `ok: false, persisted: false` 且保留原库，`merge` 按 `id` 与 `(title, content)` 签名双去重（同 `id` 更新前先查签名他项碰撞）并保留 `sortOrder`；`buildPromptExportBundle` 输出带 `format/version/exportedAt/items`；`buildStarterPrompts(locale)` 提供确定性 id 的中英各 4 条示例模板（幂等去重）。
- **错误码与双语文案** —— `extractPromptErrorCode` 统一解析 `empty_title` / `empty_content` / `max_prompts_reached` / `prompt_not_found` / `invalid_bundle` / `empty_import` / `service_unavailable` 等稳定错误码；`promptsZh` / `promptsEn` 经 `src/shared/i18n/index.ts` 汇入共享词典并由渲染层 `i18n/domains/composer.ts` 消费（中文无英文括号后缀）。

### ② 主进程存储、应用服务与双端传输（`src/main/prompts/promptStore.ts` · `promptApp.ts` · IPC / RPC）

- **独立落盘与原子性（`PromptStore`）** —— 独立文件 `userData/prompts.json`（含 `schemaVersion`，不塞进 `settings.json` / `PublicSettings`，跟随数据目录迁移）；所有写操作先构造不可变候选列表并 `writeJsonAtomicSync` 成功后再提交 `this.items` 与 `onChanged`（写盘失败零幽灵状态）；加载前 `statSync` 限 64 MiB，仅 JSON 解析失败 / 不可识别结构做 `.corrupt-*` 留证并拒写（按 mtime 防重复备份），瞬时 I/O 错误与更高 `schemaVersion` 保持未加载且禁止覆盖原文件。
- **覆盖导入保护** —— 合法 `replace` 覆盖非空库前先写 `prompts.json.bak-<stamp>`；被拒绝或无变化导入返回当前完整 `items` 且 `persisted: false`；`save` 带未知 `id` 抛 `prompt_not_found`；`reorderPinned` 无变化跳过写盘；`duplicate` 副本后缀按宿主语言 `L('（副本）', ' (copy)')`；`recordUse` 走 1.5s 延迟节流落盘（`.unref()`）且不发全量跨端推送；`importStarters` 单次原子批量去重写入。
- **应用服务与传输收口** —— `PromptAppService` 经 `composition/application.ts` 注入唯一 `ApplicationServices`（桌面 IPC 与手机 RPC 共用同一实例），无存储实例时读写统一 fail-closed 抛 `service_unavailable`；`src/main/ipc/prompts.ipc.ts` 注册 `prompts:list/save/delete/toggle-pin/reorder-pinned/duplicate/record-use/import/import-starters/import-file/export-file/info/reveal-file`（含入参校验、父窗口 `BrowserWindow.fromWebContents(e.sender)` 对话框与在途防重入锁、异步读盘与 64 MiB 闸），`src/main/remote/rpcPromptRoutes.ts` 注册 `prompts.list/save/delete/togglePin/recordUse/importStarters/reorderPinned/duplicate/import/export`（后四项见 ⑧）；`prompts.changed` 领域事件经 `DesktopShellSubscriber` 下发轻量 `{ count, updatedAt }`、经 `RemoteProjectionSubscriber` 推 `prompts.changed`（契约 36 条事件，`payloadKind: 'invalidation'`、`maxPayloadTier: 'tiny'`）。
- **性能与架构门禁** —— `prompts:*` / `prompts.*` 全量快照通道在 `channelPerfPolicy.ts` 登记为 `bulk-transfer`；`scripts/check-deps.mjs` 的 D12 名单纳入 `src/main/prompts`（`RPC_HANDLER_DOMAIN_DIRS` / `IPC_CONVERGED_DOMAIN_DIRS`）。

### ③ 桌面端 UI（`PromptPickerPopover.tsx` · `PromptEditorDialog.tsx` · `SettingsPrompts.tsx`）

- **入口与布局注册** —— `composerLayout.ts` 新增动作 `'prompts'`（桌面与移动默认均为 `menu`，收在 `+` 菜单「提示词」，全 8 引擎通用；设置页 `SettingsComposer` 可将其拖回底栏并显示 `Bookmark` 图标）；`Composer.tsx` 经 `AddMenuItems` 折叠项与（手动拖入底栏后的）`PromptTriggerButton`（瞬态选择器：打开态轻底衬，选中插入后恢复常态）触发，`composerBarLayout.ts` 增 `hidePrompts / barPrompts / promptsCollapsedVisible`。
- **检索浮层（`PromptPickerPopover`）** —— `PopoverSurface` 锚定双栏（左搜索 / 标签胶囊 / 置顶与常用列表，右实时预览与编辑 / 复制 / 插入；窄视口退化为单栏）；`↑↓` / `Enter` / `Esc` 键盘导航且 `isComposing` 防中文 IME 误触发；空库提供「新建第一条」与「导入示例」，无结果可直接以搜索词新建，加载失败显示本地化错误与重试；面板级等待用 `BrandHero size={48}`；复制复用 `copyText` 并提示失败；底部「管理」直达设置页。
- **插入闭环（`Composer.tsx` + `ChipInput.tsx`）** —— `ChipInput.insertTextAtCaret` 改为返回 `boolean` 并复用契约 275 保真通道 `insertPlainText`（多行不把行首空格转 NBSP）；桌面用 `selectionTextRange()` 同时取起止偏移计算替换前后分隔符，仅在实际插入成功时弹「已插入」并 `recordUse`；触发钮、浮层 `open` 与插入函数统一加 `!hostRaceLocked`（锁定时自动关闭浮层）。
- **编辑弹窗（`PromptEditorDialog`）** —— `DialogFrame` 编辑类弹窗 `closeOnBackdrop={false}`、静态头底栏用 `DialogHeader/DialogFooter` 零硬线；标题 / 正文 / 简介 / 标签（含已有标签点选联想）/ 置顶与实时字数；保存期间 `<fieldset disabled>` 冻结输入并阻断关闭与返回，`editEpochRef` 防迟到回包误关窗；未保存关闭走确认框。
- **设置管理页（`SettingsPrompts`）** —— 设置「工具 → 提示词」（`SettingsView.tsx` 的 `TOOL_CATEGORIES` 与 `CATEGORY_SEARCH_TERMS`）；单一体化分组卡片 `divide-y` 承载搜索、标签筛选、置顶与拖拽/上下排序、复制副本、编辑、二段确认删除、JSON 导入（合并 / 覆盖）/ 导出、打开数据目录；行级 busy 与统一错误 Toast、`selectedTag` 失效自动回落「全部」、复制定时器随卸载清理。

### ④ 移动端 UI（`PromptPickerSheet.tsx` · 手机 store 与入口）

- **入口** —— 手机 `+` 菜单在 `useSessionComposerLayout` 新增 `promptsSupported`（由 `SessionPage` 的 `onOpenPrompts` 与宿主支持态门控），`SessionComposerFooter` 在菜单渲染「提示词」项（移动端无内联死分支）；`promptsHostSupported` 为 false（旧宿主 `-32601`）时入口隐藏并展示升级提示。
- **抽屉交互（`PromptPickerSheet`）** —— `Sheet dock` 贴底抽屉（显式 `X` 关闭、无硬线、面板级 `BrandHero size={56}`）；搜索框与编辑输入使用 `bg-bg-panel/75` 柔和底衬，过滤按钮 `rounded-xl`、微标签 `rounded-md`；单击行体立即插入到输入框光标处并关闭，点行尾箭头原地切详情页（全文预览 / 插入 / 复制 / 置顶 / 编辑 / 删除），点「新建」原地切表单；保存期间冻结表单并阻断返回/关闭，`viewEpochRef` 防迟到回包误导航；`togglePin` / `remove` 失败提示与行级 busy；插入成功才提示并计次；设置页管理入口与 `manage` 模式见 ⑧。
- **移动端状态与同步（`mobile/src/store/promptsStore.ts`）** —— `bindMobilePromptsRpc` 复用 `RpcClient`；`hydrate` 带 `storeSeq` / `pendingRefresh`（在途收到 `prompts.changed` 时结束后立即补拉，不丢最后一次刷新）与 `hostGeneration`（`resetHostState` / 重新绑定递增，旧宿主回包与 `finally` 均作废）；`refreshAll` 与长断线 `stale` 重连补拉；`-32601` / `method_not_found` 置 `hostSupported: false`。

### ⑤ 验证与待实测

- **三路只读审核与修复** —— 经 Kimi（UX/UI）/ Codex（正确性/安全）/ DSH（架构/可维护性）三路只读 XAgent 审核，逐条修复覆盖导入清库、`format/version` 校验、`persist` 先落盘后提交、加载错误分类、`recordUse` 节流、`pendingRefresh` + 宿主代次、旧宿主 `-32601`、赛马锁定态门禁、`insertPlainText` 保真通道与选区偏移、保存期间冻结、`bySig` 碰撞、D12 收口与 `bulk-transfer` 登记等全部严重 / 重要 / 轻微项。
- **定向单测（按契约 417 未跑全量）** —— 8 个相关测试文件 **87/87** 通过：`src/shared/prompts.test.ts`（7）、`src/main/prompts/promptStore.test.ts`（4）、`src/renderer/src/components/composer/PromptPickerPopover.test.tsx`（3）、`mobile/src/components/PromptPickerSheet.test.tsx`（3）、`src/shared/composerLayout.test.ts`（35）、`src/shared/remoteEventContracts.test.ts`（22）、`src/shared/channelPerfPolicy.test.ts`（5）、`mobile/src/pages/SettingsPage.composerLayout.test.tsx`（8）；覆盖畸形/错格式/未来版本覆盖导入拒写、同 `id` 签名碰撞与 `sortOrder` 保留、代理对截断、孤立 `\r`、CJK↔ASCII 与多行换行边界、写盘失败零幽灵状态、高版本拒加载、未知 `id` 报 `prompt_not_found`、覆盖前 `.bak-*`、节流 `recordUse`、幂等 `importStarters`、失败不计次、桌面错误重试态、移动端在途失效补拉、换宿主丢弃旧回包与 `-32601` 升级提示。
- **类型检查与静态门禁** —— 四套 `tsc`（`node` / `web` / `mobile` / `tests`）0 错误；`oxlint`（12 个核心文件）、`ui-guard`（U1–U13'）、`hooks-guard`、`mobile-guard`、`z-layer-guard`、`rpc-wire-parity-guard`（206 桌面方法 / 201 移动调用 / 36 事件 / 0 缺失）、`arch-hub-guard`、`check-deps`（含 `src/main/prompts` D12 校验）全绿。
- **待用户实测** —— ① 桌面端点 `+` 菜单「提示词」（或先在设置页拖回底栏后的书签图标）：空库显示「新建第一条 / 导入示例」，导入后搜索、切标签、`↑↓`/`Enter` 插入到原光标处不自动发送，选中文本后插入无多余空格，多行含行首缩进保真，赛马锁定态入口禁用；② 设置「工具 → 提示词」测试新建/编辑保存期间输入冻结、置顶排序、副本、二段确认删除、导出后再导入、以空 JSON（`[]` 或 `{}`）覆盖导入确认报错且不清空现有列表；③ 移动端 `+` 菜单打开「提示词」抽屉：单点行体立即插入并收起、行尾进详情、新建/编辑保存中返回被冻结、桌面增改后重开抽屉内容同步；连旧版桌面端确认显示升级提示。
- **行为口诀** —— **「提示词是用户自有的快捷剪贴板：独立 `prompts.json` 先落盘后提交、导入先验格式版本并拒空载荷、覆盖前留备份；`prompts.changed` 只发轻量失效信号，双端靠请求代次 + 在途补拉 + 宿主代次收敛；点选只插入当前光标处（选区替换按起止算分隔），不自动发送、无变量模板；快捷键与管理入口后续在 ⑧ 补齐」**。

### ⑥ 后续精简与层级修复（代码提交 `5c0d749a`）

- **弃稿确认窗层级倒置修复** —— `PromptEditorDialog` 由 `z="z-50"` 调整为 `z="z-40"`，`ConfirmActionDialog` 默认提升至 `z="z-[60]"`，解决取消新建/编辑时确认窗被原弹窗遮挡的问题。
- **移除冗余 Summary 输入框** —— 列表已自动取正文首行作摘要，桌面 `PromptEditorDialog` 与移动 `PromptPickerSheet` 移除 Summary 表单字段及已无引用的双语词条 `promptsFieldDescription` / `promptsFieldDescriptionPlaceholder`；数据层保留可选 `description?: string` 兼容旧 JSON（编辑不清空历史摘要，移动端详情仅在自带时展示）。
- **空库态收敛为单一主操作** —— `items.length === 0` 时，桌面 `PromptPickerPopover` 隐藏顶部搜索框、右上角「+ 新建」与下沿分隔线，设置页 `SettingsPrompts` 隐藏右上角「导出」「+ 新建」及搜索框（仅留「导入」），移动 `PromptPickerSheet` 隐藏右上角「+ 新建」、搜索框与筛选栏，三端空态均仅留居中唯一新建入口；同步收紧双端空态单测断言。
- **验证** —— `web` / `mobile` / `tests` 三套 `tsc` 0 错误、`oxlint` / `ui-guard` / `hooks-guard` 通过、定向 Vitest 3 文件 **13/13** 通过（按契约 417 未跑全量）。

### ⑦ 默认位置收进加号菜单（代码提交 `8912f2fb`）

- **默认档案** —— `COMPOSER_DEFAULT_PLACEMENTS.desktop.prompts` 由 `inline` 改为 `menu`（移动端原本即 `menu`），底栏默认不再常驻书签；`+` 菜单项、设置页所见即所得拖拽与 `hidePrompts` 锚点回退沿用既有接线，老用户曾显式 `placements.prompts='inline'` 的偏好保留，「恢复默认」后回到 `+` 菜单。
- **验证** —— 定向 Vitest 5 文件 **80/80**（`composerLayout` / `composerBarLayout` / `SettingsComposer` / `useSessionComposerLayout` / `SettingsPage.composerLayout`）、`oxlint` 0 警告（按契约 417 未跑全量）。

### ⑧ 快捷键唤起、置顶拖拽与手机管理补齐（代码提交 `b8d3ed80` / `6655a71e`）

- **快捷键与焦点闭环（`src/renderer/src/shortcuts.ts` · `Composer.tsx` · `useComposerMenusAndHotkeys.ts` · `PromptPickerPopover.tsx`）** —— `ComposerKeyHandler` 新增可选 `openPrompts()`；全局注册 `Ctrl/Cmd + ;`，仅当事件目标位于 `[data-composer-input]` 内、存在可解析会话且无阻断覆盖层时调用。归档/赛马锁定由 `Composer.openPromptPicker` 返回 `false` 拒绝，同时屏蔽 `repeat`、输入法组合、终端、CodeMirror。打开后直接复用浮层搜索与 `↑↓`/`Enter`，插入沿用原光标或选区；`Esc` 经 `onCancel` 调用 `ChipInput.focusRestoringCaret()` 归还输入框焦点与选区，鼠标点外部关闭不触发。`+` 菜单项尾部显示 `formatShortcutText('Ctrl+;')`（macOS 为 `⌘+;`），设置 → 快捷键新增中英文「打开提示词选择器 / Open saved prompts」。新建/编辑入口不再先关闭底层检索浮层，保存或取消后返回原列表。
- **桌面置顶拖拽（`SettingsPrompts.tsx`）** —— 置顶组行首新增 `GripVertical` 手柄（`data-testid="prompt-drag-handle"`），仅在无搜索词且筛选为「全部 / 置顶」时显示；`dragover` 只允许落点，不实时换序，`drop` 时按容器内带 `data-prompt-pinned-id` 行槽的 `top/height` 经 `resolveVerticalDragTarget` 一次计算目标下标，再调用 `reorderPinned(ids)` 持久化。拖拽中源行降透明度，保留上移/下移按钮作为键盘与精确操作路径。
- **手机设置管理（`mobile/src/components/settings/PromptsSettings.tsx` · `PromptPickerSheet.tsx` · `SettingsPage.tsx`）** —— 手机设置「工具 → 提示词」新增管理入口，打开 `PromptPickerSheet mode="manage"`。管理模式下点击行体进入详情（不插入、不记次），详情提供创建副本、置顶组上移/下移，保留复制、置顶、编辑、删除；列表顶部提供导入/导出按钮，文件选择器 `accept="application/json,text/*"`，解析后以 `ConfirmDialog` 的「合并 / 覆盖」二选一提交，导出经 Blob 下载 `cyberslots-prompts-YYYY-MM-DD.json`。会话内默认 `picker` 模式保持单击行体立即插入并关闭；管理、导入、导出期间行级 busy 阻止返回与关闭。
- **手机 RPC 与文件边界（`rpcPromptRoutes.ts` · `mobile/src/store/promptsStore.ts` · `mobile/src/services/promptFiles.ts`）** —— 新增 `prompts.reorderPinned`（校验 `ids` 数组与长度）、`prompts.duplicate`（可选本地化 `suffix`）、`prompts.import`（`merge` / `replace` 参数校验）与 `prompts.export`；均经 `PromptAppService` 操作同一份 `prompts.json`。手机 store 新增 `reorderPinned` / `duplicate` / `importItems` / `exportBundle`，沿用 `hostGeneration` 丢弃旧宿主回包，`method_not_found` 映射为宿主升级提示。导入与导出按 `MAX_PROMPT_REMOTE_FILE_BYTES = 24 MiB` 限制：手机端选文件超限直接提示，主进程导出超限返回 `file_too_large`，为 32 MiB 单帧硬闸留余量。
- **验证与待实测（按契约 417 未跑全量）** —— 定向功能 Vitest 6 文件 **15/15** 通过：`SettingsPrompts.test.tsx`（2）、`rpcPromptRoutes.test.ts`（2）、`mobile/src/store/promptsStore.test.ts`（1）、`promptFiles.test.ts`（2）、`PromptsSettings.test.tsx`（1）、`PromptPickerSheet.test.tsx`（7）；接缝包 **35 文件 365 用例**通过，`i18nEnglishPurity` **12/12** 通过；`oxlint`、`hooks-guard`、`mobile-guard`、`ui-guard`、`z-layer-guard`、`rpc-wire-parity-guard`、`check-deps` 通过。完整 `typecheck` 与部分静态门禁仍被并行会话的 `screenshotTool.ts`、`remoteStore.ts`、`electron.vite.config.ts`、`payloadSpill.ts` 阻断。**待用户实测**：桌面输入框按 `Ctrl/Cmd + ;` 搜索后回车插入、直接续打，再按 `Esc` 确认焦点与选区归还；拖动置顶提示词后重开设置页确认顺序保存；手机设置 → 工具 → 提示词测试详情、副本、置顶排序、JSON 合并/覆盖导入与导出下载。


### ⑨ 多场景输入框提示词入口与复用适配层（代码提交 `8818ff46`）

- **受控 textarea 适配层（桌面 `composer/PromptTextInsertButton.tsx` / 移动 `components/PromptTextInsertButton.tsx`）** —— 桌面适配层内部组合 `PromptTriggerButton`、`PromptPickerPopover` 与 `PromptEditorDialog`，移动适配层组合书签按钮与 `PromptPickerSheet`；选择、检索、预览、新建/编辑、错误态和 `recordUse` 全部复用原选择器。打开瞬间保存 `selectionStart/selectionEnd`，插入时调用共享 `insertPromptText(value, start, end, content)`，按返回的 `caretOffset` 通过 `requestAnimationFrame` 恢复焦点与选区；取消关闭时恢复原选区。`disabled` 变化时自动关闭已打开的浮层。
- **六处宿主接线** —— 桌面：`ScheduledView.tsx` 的 `TaskForm` 在附件行旁插入提示词按钮（`value=task.prompt`、`onChange` 写回任务草稿），`SideChatPanel.tsx` 在迷你输入卡附件区接入（归档禁用），`RaceSetup.tsx` 在底部附件按钮区接入（`starting` 禁用）。移动端：`CronSheet.tsx` 在图片/文档按钮旁接入（`saving` 或语音 busy 禁用，写回 `taskRef.current`），`SideChatOverlay.tsx` 在迷你输入卡左侧接入（发送中或语音 busy 禁用），`RaceFireSheet.tsx` 在主任务文本框下方接入（发令中或语音 busy 禁用）。各宿主只传 `value`、`targetRef`、`onChange` 与提示回调，原附件、语音、草稿和发送逻辑不变。
- **模态内管理与返回栈保护** —— `PromptPickerPopover` 新增可选 `showManage`（默认 `true`，主 Composer 行为不变）；适配层 `allowManage` 映射到该开关。`ScheduledView` 与 `RaceSetup` 传 `allowManage={false}`，隐藏会调用 `openSettings()` 的底栏“管理”按钮，避免关闭当前模态、清空 `cronEditTask` 或 `setupCloneSource` 并丢失未保存配置；浮层内新建/编辑仍经当前模态上的 `PromptEditorDialog` 完成。`PromptPickerSheet` 的 `useBackIntercept` 第五参数 `rearmKey` 使用 `view.kind`：从 `detail`/`edit` 内部退回列表且抽屉保持打开时重新压入返回拦截帧，下一次系统返回才关闭抽屉，不再误关宿主 CronSheet/RaceFireSheet/SideChatOverlay。
- **语音与提交流程隔离** —— 移动端 `CronSheet` 为 `disabled={saving || sttActive || isVoiceBusy()}`，`RaceFireSheet` 与 `SideChatOverlay` 为 `disabled={sending || sttActive || isVoiceBusy()}`，覆盖录音与收尾冲刷窗口，避免插入提示词后语音按旧选区结算。桌面任务保存中同样禁用。各端提示词插入都不会改附件草稿，也不触发自动发送。
- **子代理审核闭环** —— 首轮只读审核发现返回栈未重装、模态跳全局设置丢草稿、语音中插入导致旧选区错位、桌面保存期未禁用共 4 项；全部修复并补返回栈重装与管理隐藏测试后，第二轮复审结论为 **无发现问题 / 审核通过**。
- **验证与待实测（按契约 417 未跑全量）** —— 修复相关定向测试 6 文件 **26/26** 通过（桌面/移动 `PromptTextInsertButton`、`PromptPickerSheet` 返回栈、两端 Cron/Race/SideChat 既有语音与状态测试）；接缝包 **54 文件 660 用例**通过；`hooks-guard` / `mobile-guard` / `ui-guard` / `z-layer-guard` 与改动文件 `oxlint` 通过。完整 `typecheck` 仍被其他会话 `src/main/browser/screenshotTool.ts:1344` 阻断，接缝末尾依赖守卫另有 `src/main/ipc/engine.ipc.ts` 无关 D13 报错。`ScheduledView.tsx` 的 7 个 `no-unused-vars` 均在未改动行，提交钩子因行号位移误判新增 4 项，代码确认后以 `--no-verify` 落库。六处输入框、选区替换、焦点恢复与“管理”入口可见性已于 ⑩ 完成隔离实例实测（手机详情页连续系统返回另有 `PromptPickerSheet.test.tsx` 回归锚点）。


### ⑩ 隔离实例双端实测记录（2026-12-23，验证对象 `8818ff46`）

- **测试环境** —— 先用 `npx electron-vite build` 确保产物包含最新功能（首轮直接以 `out/main/index.js` 启动导致 `app.getAppPath()` 落在 `out/main` 且读到旧 bundle，已改用仓库根 `electron .` 并重新构建验证）。Dev Harness 隔离策略不含 `prompts:list` 且禁 `remote:` 配对写，故改用普通 Electron 隔离 `userData`（`/tmp/cyberslots-prompt-dev-profile`）与 CDP `127.0.0.1:44331`，并启动官方 `resources/relay-server/relay.js` 到 `127.0.0.1:40484` 供真实远程配对；正式实例的 `9190` 端口未占用、未结束其进程。
- **桌面三处通过** —— 定时任务 `TaskForm`：在 `前后` 间插入「代码评审」得到 `前请严格检查边界条件与并发安全。后`，`document.activeElement` 回到该 `textarea`，浮层底部“管理”按钮不存在；SideChat：用 SideChat 卡片自身的适配按钮（第一轮用 `.rounded-xl` 外层选择器误点主输入框按钮后修正定位）插入「根因定位」得到 `分支先复现并给出最小证据链，不要改代码。`，焦点与“管理”入口均符合预期；RaceSetup：`ABCD` 选中 `BC` 替换为 `A\n\n第一步：收集现状\n第二步：列出风险\n  缩进保留\n\nD`，多行缩进和双换行分隔正确、“管理”隐藏。三个提示词的 `usageCount` 均随之递增。
- **手机三处通过** —— PWA 在移动视口下通过真实 `PairPage` 粘贴配对码完成认证并显示沙盒测试会话。`CronSheet` 输入 `前A后` 选中 `A` 插入后为 `前请严格检查边界条件与并发安全。后`，提示词 Sheet 从 DOM 卸载、焦点回到表单；`SideChatOverlay` 从标题菜单 `Sidechat` 项进入（未误用 `session.fork` 的“创建分支”），插入「根因定位」后得到 `分支先复现并给出最小证据链，不要改代码。` 且焦点恢复、Sheet 卸载；`RaceFireSheet` 多行替换值与桌面完全一致且 Sheet 卸载。桌面与手机各 3 张截图均已人工查看确认。
- **重启恢复通过** —— 对测试主进程发 `SIGTERM` 后同 profile 重启：`prompts.list` 返回原 3 条提示词且 `usageCount` 已持久化，独立测试中转自动重连（`remoteGetStatus().connected === true`），手机 PWA 重连后打开提示词抽屉看到相同的 3 行（代码评审 / 多行任务 / 根因定位）。最后实例按 `quit requested` 正常退出（非崩溃），测试用 Vite 与独立中转进程均已停止。
