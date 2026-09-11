# 4.35 全局会话搜索（跨会话检索标题 + 消息内容，Ctrl+F 跳转高亮，2026-08-12）

- **定位**：侧栏提供**跨全部会话**的全局搜索 —— 一次输入即检索所有会话的标题与消息正文内容，结果列表展示命中摘要（关键词高亮），点击/回车跳转到对应消息并闪烁高亮。此前用户只能按会话逐个翻看（或靠侧栏 Ctrl+F 浏览器查找只在当前 DOM 上命中），跨会话按内容定位历史回复需手工排查，属「历史会话内容检索能力」功能设计补充。
- **入口**：
  - 侧栏 SESSIONS 标题行右侧新增**搜索按钮**（🔍，`Search` 图标，accent 高亮表示活动态；与筛选 FilterMenu 并列，图标按钮 `p-1` + 父容器 `flex items-center` 对齐修正基线错位）
  - 全局快捷键 **`Ctrl+F`** 切换搜索面板（侧栏折叠时先展开；文件编辑器 CodeMirror 内 `Ctrl+F` 让位给编辑器自带搜索，`App.tsx` 键盘守卫 `el.closest('.cm-editor')` 过滤）
- **数据链路**：
  - IPC 通道 `sessionSearch`（`shared/ipc.ts` `SessionSearchRequest` / `SearchHit`）→ 主进程 `SessionManager.search()` → 渲染层 `SearchPanel` 消费
  - 主进程 `search()`：按 `updatedAt` 降序遍历（最近的优先），**两阶段匹配**——① 标题匹配：`meta.title.toLowerCase().includes(q)`，命中 `kind:'title'`；② 消息内容匹配：读各会话消息 JSONL 文件，`extractSearchText()` 提取各消息类型可搜索文本（user/text/thinking/error/system/tool_call/ask_user），命中 `kind:'content'` 并构造**前后各 ~30 字摘要** `snippet`；上限 `limit`（默认 50 条）双阶段共用消费
  - `preload/index.ts` 桥接 `sessionSearch`
- **UI 行为**（`SearchPanel.tsx`）：输入 250ms 防抖；搜索中 `BrandSpinner`；无结果空态「没有找到匹配结果」；结果列表每项 = 引擎图标 + 会话标题（`HighlightText` 关键词 `<mark>` accent 高亮）+ 匹配类型徽章（标题匹配 / 内容匹配），内容命中附带摘要行（`line-clamp-2`）；点击项 → `selectSession` 切到目标会话 + 设置 `searchHighlight`
- **键盘全程无鼠操作**：输入框自动聚焦；`↓/↑` 在结果间移动游标（`cursor` 归零 + 跟随滚动 `scrollIntoView({block:'nearest'})`）；`Enter` 打开当前游标项；IME 组合中（`isComposing`）方向键/回车让位输入法；`Esc` / ✕ 关闭面板
- **跳转高亮（导航层）**：`chatStore.searchHighlight`（sessionId + messageId + query + nonce 驱动重复点击）→ `ChatView` effect 定位目标 `[data-msg-id]` 元素 `scrollIntoView({block:'center'})` 并加 `search-flash` 类 → 2s `search-flash` CSS 脉冲动画（accent-soft 闪烁）后移除。**一次性信号收口（2026-08-20，ChatView.tsx 跳转高亮 effect）**——`searchHighlight` 按**一次性信号**处理：滚动闪烁成功即清（`消费即清`）、跨会话信号直接丢弃（`sessionId` 不匹配即清），否则信号残留会在「切到别的会话再切回」时重放旧锚点跳闪；水合可能分帧完成，目标节点未渲染时按梯度退避重试（`[200,300,500,800,1200]`，总窗口约 3s），超窗放弃并清信号；滚动成功时**刻意离开底部**（`stickToBottom.current=false` + `setAtBottom(false)`），阻止切会话的贴底 guard（500ms 强制贴底）把视图拽回底部。
- **侧栏面板切换**：搜索面板与会话列表为 `absolute` 叠层**交叉切换**（`usePaneSwap`）：进入面板立即上屏（`pane-in`），离开面板保留 `SWAP_MS` 播放收场动画（`pane-out` + `pointer-events-none`）后卸载，双向切换都有过渡；`sidebarSearchOpen` 存 chatStore（Ctrl+F 驱动），Esc 关闭
- **健全性**：`sidebarSearchOpen` 计入 `shortcuts.ts anyOverlayOpen` 覆盖层判定（搜索面板打开时其他裸键快捷键静默，不双重触发）
- **实现**：新增 `src/renderer/src/components/SearchPanel.tsx`（含 `HighlightText` 高亮组件）；改动 `src/shared/ipc.ts`（IPC 常量 + 类型）、`src/main/engine/SessionManager.ts`（`search()` / `extractSearchText()`）、`src/main/ipc.ts`（handler）、`src/preload/index.ts`（桥接）、`src/renderer/src/store/chatStore.ts`（`searchHighlight` / `sidebarSearchOpen`）、`src/renderer/src/components/Sidebar.tsx`（搜索按钮 + 面板切换）、`src/renderer/src/components/ChatView.tsx`（跳转高亮 effect）、`src/renderer/src/App.tsx` / `shortcuts.ts`（Ctrl+F 快捷键）、`src/renderer/src/styles/index.css`（`search-flash` 动画）、`src/renderer/src/components/SettingsView.tsx`（Ctrl+F 快捷键列表条目）、`src/renderer/src/i18n.ts`（zh/en 搜索文案 + `shortcutSearch`）
- **i18n**：`search` / `searchPlaceholder` / `searchNoResults` / `searchTitleMatch` / `searchContentMatch` / `shortcutSearch`（zh/en）
- **验证**：`npm run typecheck`（node + web 双配置）通过
- **跨端与归档范围限定（2026-09-04 补充）**：主进程 `SessionManager.search` 与远程 RPC `session.search` 扩展 `sessionIds?: string[]` 可选参数，手机端（`mobile/src/components/SearchSheet.tsx`）通过 `archivedOnly` 模式传入归档 sessionIds 集合，在服务端定向放行归档普通会话检索，详见 [04-53-mobile-pwa-remote-control.md](04-53-mobile-pwa-remote-control.md) 第 21 节。

## 4.35.1 检索弹窗双端视觉与列表对齐重构（空状态规整、列式对齐与圆角层级升阶，2026-09-11）

- **背景与用户诉求**：用户在桌面端全局搜索弹窗（`GlobalSearchDialog.tsx`）截取实机界面反馈排版视觉痛点：
  1. 「“最近活跃对话”文字和左侧图标，最好和下面文字和图标位置对齐」；
  2. 「不要“输入关键词xxx”那段小字」；
  3. 「对话的右侧 cyberslots 和时间，各行间没有对齐」；
  4. 「移动端同样处理。好像这块，移动端圆角还比桌面端好一些？」。
- **根因分析**：
  1. **标题行与卡片内边距及插槽尺寸失配**：空状态标题行使用了 `px-2`（桌面）/ `px-1`（移动端），图标直接裸放且与文字使用 `gap-1.5`；而下方会话卡片内边距为 `px-3.5`（桌面）/ `p-3`（移动端），图标为 14px/15px 且间距为 `gap-2.5`。导致标题行时钟图标（x=8px/4px）与下方会话图标（x=14px/12px）严重错位，文字首字起始线相差十余像素；
  2. **项目名胶囊被左侧弹性容器反向推挤**：此前项目目录徽标（`meta.cwd` / `sess.cwd`）置于左侧 `min-w-0 flex-1` 容器末尾，标题文字带 `flex-1 truncate` 吃满剩余空间后将胶囊顶至左侧容器最右侧；而右侧元信息容器由于相对时间文案字符长度不一（如“刚刚”2字符约24px vs “11分钟前”6字符约52px）且未定宽，宽度浮动范围达 30px；导致每一行左侧容器的右边界各不相同，项目名胶囊呈现锯齿状左右漂移；且时间本身未定宽对齐，各行右侧信息错落；
  3. **圆角层级断层**：移动端卡片使用 `rounded-2xl`（16px）配合微透明底衬，视觉温润饱满；而桌面端外壳已达 `rounded-[24px]`（24px），但内部会话项此前仅使用 `rounded-xl`（12px），命中条目更退化为生硬的 `rounded-lg`（8px），缺乏递进呼吸感与同心圆角韵律。
  属「全局检索弹窗空状态缺少规范的网格化对齐与多槽位定宽约束、桌面端圆角体系层级割裂」的功能设计遗漏与双端视觉收口。
- **落地细节**：
  1. **标题行与卡片像素级同轴同距贯通**：
     - 桌面端（`GlobalSearchDialog.tsx`）：标题行边距设为 `px-3.5`（14px），时钟图标挂载 `w-3.5 h-3.5` 居中插槽，间距设为 `gap-2.5`（10px），时钟图标中心线（$x=21\text{px}$）与文字首字线（$x=38\text{px}$）与下方会话卡片绝对垂直贯通；
     - 移动端（`SearchSheet.tsx`）：标题行边距设为 `px-3`（12px），时钟图标挂载 `w-[15px] h-[15px]` 居中插槽，间距设为 `gap-2.5`（10px），时钟图标中心线（$x=19.5\text{px}$）与文字首字线（$x=37\text{px}$）与下方卡片绝对垂直贯通；
  2. **彻底移除说明小字**：双端彻底移除标题行右侧的 `{t('searchHint')}`（“输入关键词搜索对话标题、提问或回复”），保持顶头纯净呼吸；
  3. **右侧多槽位解耦与列式对齐**：
     - **解耦独立**：项目目录胶囊移出左侧 `flex-1` 容器，并入右侧 `shrink-0` 容器；
     - **时间槽定宽**：桌面端设为 `w-[62px] shrink-0 text-right tabular-nums`，移动端设为 `w-[58px] shrink-0 text-right tabular-nums`，各行相对时间严格右对齐到同一垂线；
     - **操作指示槽定宽**：回车图标（`CornerDownLeft`）采用 `w-3.5`（14px）居中插槽，未选中 `opacity-0`、选中 `opacity-100`，物理占位恒定锁定，消除选中跳动；
     - **移动端同构**：移动端补充同构微型项目目录胶囊（`FolderGit2` + 目录名，`max-w-[84px] truncate` 防小屏挤压），双端右侧均呈现 `[项目名] [定宽时间] [回车/指示]` 严格列式规整网格；
  4. **双端圆角层级升阶**：
     - 桌面端列表项升级为与移动端同构的现代饱满大圆角 **`rounded-2xl`（16px）**；
     - 搜索命中内部条目由生硬的 `rounded-lg`（8px）升阶为 **`rounded-xl`（12px）**；
     - 形成 `外框 24px → 卡片 16px (rounded-2xl) → 命中项 12px (rounded-xl)` 递进舒适的同心圆角体系。
- **改动文件**：
  - `src/renderer/src/components/GlobalSearchDialog.tsx`
  - `mobile/src/components/SearchSheet.tsx`
- **验证**：
  - 单测：`npx vitest run src/renderer/src/components/GlobalSearchDialog.test.tsx mobile/src/components/SearchSheet.test.tsx`（双端 10 个测试用例全部 PASS）；
  - 类型检查：`npm run typecheck`（Node + Web 双配置 + hooks-guard 195 个文件全部 PASS）。

## 4.35.2 检索弹窗同轴对齐输入框与清空/退出双 X 交互分流（2026-09-11）

- **背景与用户诉求**：用户在桌面端全局搜索弹窗截取实机交互画面提出明确排版与交互设计诉求：「搜索框做成和输入框一样宽？ 另外如果有搜索项， input里有一键清除的X， 和 关闭弹窗的X， 两个X在哪里， 怎么设计呢」。
- **根因分析**：
  1. **弹窗定宽与核心输入轴线失配**：主会话输入框（Composer）、消息流正文与各类操作卡片均严格基于全应用核心主轴 `max-w-3xl`（48rem = 768px）居中排布，而全局搜索弹窗写死为 `w-[700px]`，在居中显示时比下方输入框左右各缩进 34px，导致上下视线轴线错位断裂，且限制了搜索长标题与上下文高亮预览的展示空间；
  2. **双 X 隐喻冲突与误触代价不对等**：原设计在用户键入搜索词后，右侧紧挨着渲染两个裸 X 图标（14px 清除 X + 16px 关闭 X），用户无法凭直觉区分清空文字与关闭视窗，误触右侧 X 会意外关闭整个弹窗破坏交互心流，输入框局部清除与视窗级退出的层级未做区分。
  属「全局搜索弹窗核心轴线失配与双重退出/清空控件视觉隐喻冲突」的功能设计遗漏与交互体验收口。
- **落地细节**：
  1. **768px 绝对同宽同轴贯通（`GlobalSearchDialog.tsx`）**：
     - 将弹窗宽度由 `w-[700px]` 升级为 **`w-[768px] max-w-[calc(100vw-32px)]`**；
     - 居中时与下方 Composer 输入框及正文流绝对垂直同宽同轴对齐，彻底消除缩进割裂感；
     - 横向释放 68px 视觉空间，显著减少命中条目长标题、项目相对路径与高亮上下文摘要的截断；
  2. **一键清除与视窗关闭形态/语义彻底分流**：
     - **输入内容一键清除（局部内容域）**：采用微型实底圆圈叉 **`CircleX`（15px）**，仅在 `query && !searching` 时平滑浮现；接入主题 `<Tip content={t('searchClear')}>`（中文“清空”，英文“Clear”）；点击清空搜索词与命中结果并自动重聚焦点至输入框；
     - **视窗级退出（生命周期域）**：彻底摒弃容易混淆的第二个裸 X 图标，改为精致的微型键帽退出按钮 **`<kbd className="font-mono text-[10.5px]">Esc</kbd>`**（`h-6 px-1.5 rounded-md border border-line/60 bg-bg-panel/70 text-ink-faint shadow-xs hover:border-line hover:bg-bg-hover hover:text-ink`）；接入 `<Tip content={`${t('searchClose')} (Esc)`}>`（悬浮提示“退出 (Esc)” / “Close (Esc)”）；支持鼠标直接点击关闭与键盘 Esc 退出；
     - **键盘协同**：保持输入框键盘 Esc 渐进式退出链路（输入框有字时按 Esc 优先清空内容，输入框为空时按 Esc 直接关闭弹窗），键鼠体验完全统一；
  3. **国际化支持（`src/renderer/src/i18n/domains/shell.ts`）**：
     - 补齐 `searchClear` 双语词条（zh: "清空", en: "Clear"）；
  4. **研发与设计规范沉淀（`AGENTS.md`）**：
     - 扩充 `AGENTS.md` 第 15 条规范，固化检索弹窗 768px 同轴对齐与清空/退出双 X 交互分流红线。
- **改动文件**：
  - `src/renderer/src/components/GlobalSearchDialog.tsx`
  - `src/renderer/src/i18n/domains/shell.ts`
  - `src/renderer/src/components/GlobalSearchDialog.test.tsx`
- **验证**：
  - 单元测试：`npx vitest run src/renderer/src/components/GlobalSearchDialog.test.tsx`（新增 768px 宽度与清空/Esc关闭按钮分流测试，5 项测试 100% PASS）；
  - 类型检查：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 204 个文件零错误通过）。

> [← 返回总览](../index.md)
