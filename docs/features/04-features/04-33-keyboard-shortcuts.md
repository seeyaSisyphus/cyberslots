# 4.33 快捷键体系（应用内全局 / Composer / ChatView，2026-08-12）

- **定位**：为「脱离鼠标」高频场景建立一套可在设置页集中查看的应用内快捷键。此前应用几乎无键盘操作入口，用户提出 `Ctrl+D` 打开总控台、`Ctrl+S` 新建 sidechat 等需求，属**键盘操作能力缺设计**的功能补齐。快捷键分两类：
  - **既有存量（原位不归并）**：Composer 的 `Ctrl+Tab/Shift+Tab`、`Ctrl+M`、`Ctrl+E`，App 的 `Ctrl+D/N/「,/,`，ChatView 的 `Ctrl+S`——按历史决策保留在各自组件，不搬进 shortcuts.ts 统一注册点
  - **统一注册点（shortcuts.ts）**：后续新增的裸键 / Alt / Ctrl+L/K 系走 `src/renderer/src/shortcuts.ts` 的 `installGlobalShortcuts` 单点注册，守卫 predicate（`isEditableTarget` / `inTerminal` / `inCodeMirror`）复用该模块，不再散落写 `window keydown`
- **设置页「快捷键」说明分类（ShortcutsPane）**：用户问「快捷键说明在哪查看」后发现设置页无任何入口，新增左侧导航「快捷键」分类（`Keyboard` 图标，位于「通知」与「关于」之间）+ `ShortcutsPane` 按 4 组（Composer / 输入 / 全局 / 看板）列出 `kbd` 键位说明，i18n `settingsShortcuts` + `shortcut*` 系列中英双语
- **行为（Composer 三个循环键）**：
  - `Ctrl+Tab` / `Shift+Tab`：切换 Agent / Plan（精确修饰键判定，两者不互扰）
  - `Ctrl+M` / `Ctrl+Shift+M`：循环到下一个 / 上一个模型（复用 ModelPicker 的 available 兜底解析 + antigravity/omp 黑名单过滤；就近的 OpencodeModelPicker 同链路）。**2026-12-05 起改走 `sessionSettingController`**：与抽屉同口径弹生效说明，切换后按新模型的受支持档位收敛思考深度（详见 §4.371）。
  - `Ctrl+E` / `Ctrl+Shift+E`：思考深度升档 / 降档（复用 `resolveEffectiveEffort`）。**2026-12-05 起改走 `sessionSettingController`**：执行中同样弹「当前回合仍用旧档，下一条普通消息与自动重试起用新档」，不再静默写入。
  - 无可用列表（引擎未运行 / 单模型 / 无思考档位面）时按键静默无动作不打扰；ModelPicker / EffortPicker 按钮 title 追加快捷键提示（`modelCycleHint` / `effortCycleHint`）
- **行为（ChatView `Ctrl+S`）**：新建当前对话的 sidechat 分支 tab——用 `useRef(addSidechatTab)` 保最新闭包，即使 Composer 输入框聚焦也可用；终端聚焦时让位（`Ctrl+S` 是 XOFF 流控），文件编辑 CodeMirror 中 `Ctrl+S` 是保存也让位（sidechat 触发条件优先但隔离冲突）
- **行为（App `Ctrl` 系，会话/看板/新建会话页均生效）**：
  - `Ctrl+D`：打开总控台（`openDashboard`）
  - `Ctrl+N`：新建会话（跳落地页），若有赛马进行中先 `setRaceView(prevSessionId, activeRaceId)` 回位再 `closeRace()`，防赛马切片泄漏
  - `Ctrl+` ` ``：折叠 / 展开侧栏（`toggleSidebar`）
  - `Ctrl+,`：打开设置
  - `Ctrl+F`：打开侧栏搜索（折叠时先展开）
  - 统一守卫：跳过终端聚焦（shell 里 `Ctrl+D` 是 EOF、`Ctrl+N` 是下一条历史命令，必须透传 xterm）；文件编辑 CodeMirror 的 `Ctrl+F` 搜索面板不拦截
- **行为（shortcuts.ts 统一注册点，后续扩展）**：
  - `Alt+↑ / Alt+↓`：按侧栏可见顺序循环切换会话；`Alt+1-9` 跳转第 N 个会话（对齐侧栏 `applyFilter` 排序/筛选口径）；输入框里也可用不打断打字流，终端/编辑器让位
  - `Ctrl+L`：显式聚焦输入框（浏览器地址栏惯例）
  - `Ctrl+K`：中止当前回答（仅 running / awaiting / sending 中生效，跳过终端 kill-line）
  - `Ctrl/Cmd+O`：临时切换**当前会话**的「标准 / 详细过程（CLI 风格）」（2026-12-01 新增，契约 746，详见 [04-03-conversation.md](04-03-conversation.md)）——只存在内存（`chatStore.foldProfileOverride[sessionId]`），不落盘，重启回到跟随设置；档位与设置里一致时覆盖键被删除；输入框内**允许生效并 `preventDefault`**（不插入字符），终端 / CodeMirror 内让位（它们有自己的 `Ctrl+O` 语义），store 级覆盖层打开时不生效；切换后 toast 提示「已切换为详细过程 / 标准折叠（仅本会话，临时）」。设置页键表 `shortcutToggleVerboseTranscript`，mac 渲染为 `Cmd+O`
  - 裸数字键 `1-9`：有待审批时应答第 n 个选项（ask_user 先滤 reject 项）；无 pending 落去打字聚焦照常输入
  - 打字即聚焦：可打印字符（`a-z`/`0-9`）非 IME 组合 → 路由进输入框插入（内部先聚焦）
  - `Esc`：有覆盖层/赛马全屏让位（弹层自身 Esc 优先）→ 有待审批 `dismissPending`（snooze 稍后决定）→ 否则焦点乒乓（输入框 ⇄ 消息滚动区按实际焦点判定）
   - 注册点守卫统一：终端 `.xterm` / CodeMirror `.cm-editor` / 可编辑区 / store 级覆盖层打开时裸键全部静默
- **伴生收口（本对话落地，2026-08-12 最新代码核对仍在）**：
  - **共享 Esc 关闭 hook `src/renderer/src/hooks/useEscClose.ts`**：把多处复制粘贴的「Esc 关弹层」收口为通用 hook（`onClose` 走 ref 随最新渲染、`open=false` 不注册监听），现广泛用于设置 / 用量 / 定时任务（编辑表单优先退出表单）/ 已归档 / 赛马发起(RaceSetup) / 赛马视图(RaceView=返回宿主对话) / 搜索面板 / 通知中心 / 扩展管理 / Cron 迁移 / TrustDialog / 侧栏菜单等 —— 弹层自身 Esc 优先、不与全局快捷键双触发
  - **侧栏搜索面板 `↓`/`↑`/`Enter` 键盘导航**（SearchPanel 键盘游标，`Enter` 打开结果；IME 组合中让位）
  - **授权卡数字角标**：PermissionSheet 按钮显示序号提示，配合裸数字键 `1-9` 应答口径统一
  - **AGENTS.md 快捷键体系约定一节**：固化「新增全局快捷键一律走 shortcuts.ts 注册、守卫 predicate 复用该模块、弹层 Esc 用 useEscClose 共享 hook、不散落写 window keydown」的既有纪律 + Ctrl/Alt/裸键三分判例
- **覆盖引擎/作用面（2026-08-12 最新代码核对，全部保留）**：App.tsx（Ctrl 系 effect + `installGlobalShortcuts()` 挂载一次）、Composer.tsx（Ctrl+Tab/M/E + 按钮 title）、ChatView.tsx（Ctrl+S sidechat）、settings/ShortcutsPane.tsx 内联 `SHORTCUT_GROUPS` 键表 + i18n 全部 `shortcut*` 键
- **实现**：`src/renderer/src/shortcuts.ts`（统一注册点 + predicate + createSession cycleSession/jumpToSession/pendingDecision/answerByIndex/dismissPending + installGlobalShortcuts）、App.tsx、Composer.tsx、ChatView.tsx、SettingsView.tsx（`ShortcutsPane` + `shortcuts` 分类 + `SHORTCUT_GROUPS`）、i18n.ts（`settingsShortcuts` / `shortcut*` 各键）
- **验证**：`npm run typecheck` / `npm run typecheck:web` 通过；设置 → 快捷键页中英文切换即时生效

> [← 返回总览](../index.md)
