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
     - ~~**输入内容一键清除（局部内容域）**：采用微型实底圆圈叉 **`CircleX`（15px）**，仅在 `query && !searching` 时平滑浮现；接入主题 `<Tip content={t('searchClear')}>`（中文“清空”，英文“Clear”）；点击清空搜索词与命中结果并自动重聚焦点至输入框~~ —— **已于 2026-09-28 按用户决策整体移除（见 4.35.6）**，输入框右侧不再提供任何一键清空控件；
     - **视窗级退出（生命周期域）**：彻底摒弃容易混淆的第二个裸 X 图标，改为精致的微型键帽退出按钮 **`<kbd className="font-mono text-[10.5px]">Esc</kbd>`**（`h-6 px-1.5 rounded-md border border-line/60 bg-bg-panel/70 text-ink-faint shadow-xs hover:border-line hover:bg-bg-hover hover:text-ink`）；接入 `<Tip content={`${t('searchClose')} (Esc)`}>`（悬浮提示“退出 (Esc)” / “Close (Esc)”）；支持鼠标直接点击关闭与键盘 Esc 退出；
     - **键盘协同**：保持输入框键盘 Esc 渐进式退出链路（输入框有字时按 Esc 优先清空内容，输入框为空时按 Esc 直接关闭弹窗），键鼠体验完全统一；
  3. **国际化支持（`src/renderer/src/i18n/domains/shell.ts`）**：
     - ~~补齐 `searchClear` 双语词条（zh: "清空", en: "Clear"）~~ —— 该词条随控件一并删除（见 4.35.6）；
  4. **研发与设计规范沉淀（`AGENTS.md`）**：
     - 扩充 `AGENTS.md` 第 15 条规范，固化检索弹窗 768px 同轴对齐与清空/退出双 X 交互分流红线。
- **改动文件**：
  - `src/renderer/src/components/GlobalSearchDialog.tsx`
  - `src/renderer/src/i18n/domains/shell.ts`
  - `src/renderer/src/components/GlobalSearchDialog.test.tsx`
- **验证**：
  - 单元测试：`npx vitest run src/renderer/src/components/GlobalSearchDialog.test.tsx`（新增 768px 宽度与清空/Esc关闭按钮分流测试，5 项测试 100% PASS）；
  - 类型检查：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 204 个文件零错误通过）。

## 4.35.3 全局搜索双端重构（桌面居中 Spotlight 视窗、会话聚合卡片、纯内存极速索引、移动端无硬线全文抽屉与平滑直达定位高亮，2026-09-13）

- **背景与用户诉求**：用户在多端使用与检索体验中提出深度重构诉求与细致体验反馈：
  1. 桌面端搜索结果初版挤在 240px 窄侧栏内，展示杂乱、拥挤、标题被严重截断、同一会话重复刷屏，「样式看起来很乱，很拥挤，不够优雅，怎么重新设计一下界面呢」；
  2. 桌面端实机打字搜索时反馈「桌面端搜索怎么有点卡」；
  3. 细化视觉与交互裁决：「搜索高亮项不需要边缘色，也不需要左侧黄条，有背景色就够了。右上角是 X 关闭按钮，并且可以 clickoutside 关闭」；
  4. 要求「移动端也需要重新设计一版」；
  5. 移动端实机检索后反馈定位缺陷：「手机端点击搜索结果没跳转到对应位置」。
- **根因分析**：
  1. **主进程主线程密集同步 I/O 与 `JSON.parse` 阻塞（卡顿根因）**：旧版 `SessionManager.search` 在检索内容时，每次防抖触发都在 Electron 主线程对每一个会话执行 `readFileSync` + `JSON.parse`。数十个会话累积数十兆 JSON，单次检索导致主线程硬阻塞 200ms ~ 800ms，导致 IPC 调度阻塞、渲染层打字掉帧；
  2. **容器尺寸受限与缺乏会话级聚合**：桌面端原本作为侧栏子视图切换，240px 宽度内强塞引擎图标、标题、徽标与两行正文导致标题严重截断；若同一会话命中多条消息，重复平铺多个完全相同的会话头，视觉零层次；
  3. **移动端此前缺失跨会话全文检索能力**：移动端此前仅为前端本地标题过滤（`visible.filter(s => s.title.includes(q))`），完全无法搜索历史提问与 AI 回复；服务端 `rpcHandler.ts` 亦未提供 `session.search` RPC 路由；
  4. **移动端定位链路断裂与钉底守卫强行拽回**：移动端点击正文命中项时仅回调了 `sessionId` 丢失了 `messageId`；且进入会话后，`SessionPage` 的 500ms 切会话强制钉底守卫会将视口粗暴拽回底部，破坏定位。
  属「全局搜索多端交互范式重塑、底层极速内存索引构建与跨端直达定位状态机闭环」的功能设计遗漏与性能收口。
- **落地细节**：
  1. **主进程 `searchIndexCache` 纯内存极速检索（`src/main/engine/SessionManager.ts`）**：
     - 建立带文件修改时间（`mtimeMs`）校验的全文纯文本搜索索引缓存：
       `private readonly searchIndexCache = new Map<string, { mtimeMs: number; entries: Array<{ messageId: string; kind: string; text: string; lowerText: string }> }>();`
     - 每次搜索仅以微秒级 `statSync(f).mtimeMs` 对账：命中缓存时 **0 磁盘 I/O、0 JSON 解析**，直接在内存预提取的小写文本（`lowerText`）中执行快速 `indexOf` 匹配；
     - 仅当会话产生新消息写盘（mtime 变更）时才增量重读解析一次；会话保存（`saveMessages`）与删除（`delete`）时自动失效对应缓存；
     - 全文检索耗时由数百毫秒骤降至 **1ms ~ 3ms 纯内存微秒级扫描**，性能提升超 100 倍，彻底释放 Electron 主线程事件循环；
  2. **桌面端居中 Spotlight 全局搜索模态视窗（`GlobalSearchDialog.tsx`）**：
     - 视窗居中浮动，采用 `DialogFrame` 规范底座与毛玻璃质感，侧栏会话列表保持常驻不被冲刷；
     - **去边缘色与去黄条**：高亮项移除 `ring-1 ring-accent/30` 边框描边与左侧 `w-[3px] bg-accent` 竖条，完全以温润干净的 `bg-bg-hover` 纯背景色指示，悬浮为 `hover:bg-bg-hover/60`；
     - **右上角常驻 X 与点击遮罩退出**：右上角配备优雅清晰的 `X` 图标按钮；开启 `closeOnBackdrop={true}`，支持点击外部遮罩退出；
     - **会话聚合卡片**：命中的多条内容按 Session 归并为会话卡片，头部展示引擎、标题、项目目录与相对时间，右侧展示匹配总数；
     - **身份角色分层与宽幅摘要**：子条目清晰标注 `提问`（User，微金底）与 `回复`（AI，中性墨底），前后各截取 45 字上下文并以柔和微光（`bg-accent/20 text-accent`）高亮关键词；
     - **极速键盘响应**：防抖时长调优至 **120ms** 搭配 `reqSeqRef` 竞态序列号保护；支持 `↑↓` 穿梭、`↵ Enter` 直达、`Tab` 轮转筛选（全部/仅标题/仅消息）、`Esc` 退出；
  3. **移动端无硬线全文检索大抽屉（`SearchSheet.tsx`）**：
     - 服务端 `rpcHandler.ts` 实现 `session.search` RPC，并受 `isRemoteVisible` 权限守卫保护；
     - 移动端采用 `Sheet dock` 贴底通栏大抽屉（`h-[88vh]`、`rounded-t-[20px]`），顶栏采用无 `border-b` 纯净胶囊输入框；
     - 支持分段胶囊（全部/仅标题/仅消息）触感切换与最近活跃会话快捷触达；
  4. **移动端平滑居中定位与闪烁引导闭环（`HomePage.tsx` / `SessionPage.tsx` / `index.css`）**：
     - `SearchSheet` 点击具体消息条目时精准透传 `(sessionId, messageId)`；
     - `remoteStore.ts` 新增 `searchHighlight: { sessionId, messageId, nonce }` 全局信号；
     - `SessionPage.tsx` 检测到定位信号时，**立即解除 500ms 切会话钉底守卫**（`stickToBottomRef.current = false; userInterruptRef.current = true;`）；
     - 为列表项注入 `data-msg-id` 与 `data-message-ids`，自动查找节点并执行 `scrollIntoView({ block: 'center', behavior: 'smooth' })`；
     - 在 `mobile/src/styles/index.css` 注入 `@keyframes search-flash-pulse` 与 `.search-flash` 类，定位后为目标消息附加 2 秒微光脉冲闪烁，历史缺口自动触发 `loadOlder()` 补齐。
- **改动文件**：
  - `src/shared/ipc.ts`（SearchHit 扩展 msgKind）
  - `src/main/engine/SessionManager.ts`（searchIndexCache 纯内存索引与缓存失效）
  - `src/renderer/src/components/GlobalSearchDialog.tsx`（桌面 Spotlight 搜索视窗）
  - `src/renderer/src/components/GlobalSearchDialog.test.tsx`（桌面搜索单元测试）
  - `src/renderer/src/components/Sidebar.tsx`（解耦侧栏搜索面板切换）
  - `src/renderer/src/App.tsx`（顶层挂载 GlobalSearchDialog 与快捷键绑定）
  - `src/renderer/src/i18n/domains/shell.ts`（补充搜索文案）
  - `src/main/remote/rpcHandler.ts`（session.search RPC 路由与安全守卫）
  - `mobile/src/rpc/protocol.ts`（SearchHit 类型定义）
  - `mobile/src/i18n/types.ts` / `zh.ts` / `en.ts`（移动端搜索词条）
  - `mobile/src/components/SearchSheet.tsx`（移动端全文搜索大抽屉）
  - `mobile/src/components/SearchSheet.test.tsx`（移动端搜索单元测试）
  - `mobile/src/pages/HomePage.tsx`（首页搜索入口与 searchHighlight 设置）
  - `mobile/src/store/remoteStore.ts`（searchHighlight 状态机）
  - `mobile/src/pages/SessionPage.tsx`（搜索定位居中滚动、钉底解除与消息标记）
  - `mobile/src/pages/SessionPage.searchHighlight.test.tsx`（移动端定位高亮单元测试）
  - `mobile/src/styles/index.css`（search-flash 脉冲高亮类）
- **验证**：
  - 单测：`npx vitest run src/renderer/src/components/GlobalSearchDialog.test.tsx mobile/src/components/SearchSheet.test.tsx mobile/src/pages/SessionPage.searchHighlight.test.tsx`（9 项单元测试 100% PASS）；
  - 全量测试：`npm test`（179 个测试套件、1553 个测试全部 PASS）；
  - 类型检查：`npm run typecheck`（Node + Web 双配置 + hooks-guard 191 个文件零错误通过）。


## 4.35.5 搜索结果按会话分组折叠（三端一致 · 仅标题命中退化为「打开对话」· 契约 227，2026-09-27）

- **背景与用户诉求**：用户先在手机端归档搜索里反馈「有时候一个对话太多结果了，可以点击标题折叠吗」（截图为一个会话 8 处匹配刷满整屏），随后追问「如果搜索结果是标题匹配，那么点击标题还是可以跳转到对话的吧？」。
- **根因与判据**：4.35.3 的「按会话聚合」只解决了「同一会话重复刷屏」，没有给「一个会话命中几十条」留收起出口 —— 属**功能设计遗漏**；而把折叠无条件压在标题上，会与「标题匹配靠标题进对话」的原语义冲突 —— 属**交互设计收口**：折叠只在真能收起正文命中行时存在，否则分组头部回归入口语义。
- **判定口径（三端同一）**：`foldable = 当前过滤模式 !== 'titles' && 该会话确有正文命中行`（移动端 `filterMode`、归档页 `searchMode`、桌面弹窗 `filterMode` 同构）。
- **落地细节**：
  1. **可折叠分组**：分组头部即折叠开关（`ChevronDown` / `ChevronRight` + `transition-transform`），`<button type="button" aria-expanded={!collapsed}>` + `aria-label`「会话标题：折叠/展开此会话的匹配」；折叠时标题命中行与正文命中行整段不渲染；`N 处匹配` 角标在折叠态依旧可见（桌面改用新增词条 `searchMatchesCount`）。
  2. **仅标题命中分组**：不渲染 chevron、`aria-expanded` 不下发（语义上它已不是可展开控件）、`aria-label` 用新增词条 `searchGroupOpen`（zh「打开对话」/ en "Open conversation"），点击/回车即打开该会话；「仅标题」过滤模式下所有分组自动进入该形态。
  3. **状态生命周期**：折叠态按 sessionId 组件内 `Set` 持有（移动端 `collapsedGroups`、桌面 `collapsedGroups`），**搜索词（trim 后）变化**与**面板/弹窗关闭**时清空；过滤模式切换不清空，但非 foldable 组的残留 id 天然不生效（渲染与导航序列均以 `foldable` 复核）；不落盘、不跨会话共享。
  4. **桌面键盘序列**：`buildGroupedSelectableItems(groups, filterMode, collapsed)` 为纯函数 —— 每个可见分组的头部恒为该组首个可导航项（`kind:'group'`），折叠组只贡献头部，标题/正文命中项一律不进序列（游标永不落在不可见行上）；`Enter` 在可折叠头部只切换折叠、不导航，在仅标题头部走 `handleOpenHit`；`data-hit-index` 与 `scrollIntoView` 共用同一份序列。
  5. **「输入 → 回车直达首条命中」不回退**：结果稳定（`searching` 收敛）后游标自动落到首个非分组项（`autoCursorRef` + `findIndex(it => it.kind !== 'group')`）；用户 ↑/↓、hover、点击头部即视为接管、不再纠正；检索在飞时按 ↑/↓ 不消费该落点标记（此时结果区已被 spinner 遮蔽，不构成有效选择）；列表收缩只做越界 clamp，不把游标弹回顶部。
  6. **命中行语义不变**：标题匹配行点击 = 打开会话，正文命中行点击 = 直达消息（桌面写 `chatStore.searchHighlight` 高亮定位，移动端经 `onSelectSession(id, messageId)` 直达）。
- **行为取舍（需知悉）**：移动端可折叠分组的分组头部由「点标题直达首个命中消息」改为「点标题折叠」（折叠态下头部已无其它可点区域，保留跳转会产生「点标题到底跳还是折叠」的歧义）；直达会话改由展开后的命中行承担，仅标题命中分组仍维持点标题进对话。
- **i18n**：移动端 `mobile/src/i18n/{zh,en,types}.ts` 新增 `searchGroupCollapse` / `searchGroupExpand` / `searchGroupOpen`；桌面 `src/renderer/src/i18n/domains/shell.ts`（zh + en 两段）新增 `searchMatchesCount` / `searchGroupCollapse` / `searchGroupExpand` / `searchGroupOpen`。
- **涉及文件**：`src/renderer/src/components/GlobalSearchDialog.tsx`（`SearchPanel.tsx` 为其向后兼容再导出，自动同享）、`mobile/src/components/SearchSheet.tsx`（首页搜索与归档页搜索 `archivedOnly` 模式共用）、测试 `src/renderer/src/components/GlobalSearchDialog.test.tsx` / `mobile/src/components/SearchSheet.test.tsx`；归档页同一口径的会话行折叠开关见 [04-137](04-137-mobile-and-desktop-archived-sessions-management-and-performance-parity.md) §3.7。
- **验证**：`npx vitest run mobile/src/components/SearchSheet.test.tsx src/renderer/src/components/GlobalSearchDialog.test.tsx src/renderer/src/components/ArchivedView.test.tsx` → 3 文件 36 例全绿（11 / 17 / 8）；`npm run typecheck`（node + web + mobile 三配置）零错误；变异自检：把 `foldable` 判定改回「一律折叠」、或去掉自动落点与「用户接管」标记时，新用例如期报红。
## 4.35.6 检索弹窗关闭控件回归右上角 X 与一键清空控件整体移除（2026-09-28）

- **背景与用户诉求**：用户实机使用桌面端全局搜索弹窗后提出明确交互裁决：「搜索框里的 input 不要一键清空了，所以关闭搜索框的 Esc 可以改回 X 了」。
- **根因分析**：
  1. **一键清空控件与用户真实编辑习惯冲突**：4.35.2 为消解「双裸 X」隐喻冲突，把输入框内的一键清空改造为圆圈叉 `CircleX`；但实测中该控件仍贴着关闭按钮同排、在打字过程中反复浮现，用户既不需要也易误触（清空是不可撤销的整段抹除），属多余控件；
  2. **Esc 键帽关闭按钮的形态成本**：为与圆圈叉拉开语义，4.35.2 把关闭控件做成 `<kbd>Esc</kbd>` 键帽文字按钮。当输入框内不再有第二个 X 时，这层「形态分流」已无必要，键帽反而弱化了「点击关闭」的直觉与视觉重量；
  3. **渐进退出链路实为死代码**：`handleKeyDown` 里保留了「有内容按 Esc 先清空、空内容再关闭」的分支，但 `DialogFrame` 在 **document 捕获阶段** 就已 `preventDefault + stopPropagation` 接管 Escape 并直接调用 `onClose`，该分支在任何输入状态下都不可达（已用 jsdom 探针实证：输入框有内容时按 Esc，`onClose` 触发 1 次、`input.value` 原样保留）。
- **落地细节**：
  1. **一键清空控件整体移除（`GlobalSearchDialog.tsx`）**：删除输入框右侧 `{query && !searching && …}` 包裹的 `CircleX` 按钮及其 `Tip`/`aria-label`，同时移除不再使用的 `CircleX` 图标导入；
  2. **关闭控件回归标准 X 图标按钮**：右上角改为全应用统一的 `flex h-7 w-7 … rounded-full` 圆形 X 按钮（`<X size={16} />`，与 `RunDetailModal` / `WorkspaceDialog` 同款），保留 `<Tip content={`${t('searchClose')} (Esc)`}>` 悬浮提示；
  3. **Escape 死分支清理**：删除 `handleKeyDown` 中不可达的 `Escape` 清空分支，Escape 语义唯一化为「直接关闭弹窗」（由 `DialogFrame` 统一承载），底部快捷键提示行 `Esc · 退出` 保持不变；
  4. **国际化词条清理（`src/renderer/src/i18n/domains/shell.ts`）**：删除仅服务于该控件的 `searchClear` 双语词条（zh/en），杜绝无消费方的僵尸词条；
  5. **研发与设计规范同步（`AGENTS.md`）**：第 15 条改写为「检索弹窗同轴对齐、同心圆角与右上角 X 关闭规范」，固化「输入框右侧严禁再提供一键清空控件」「关闭控件必须且只能是右上角 X 图标按钮」「严禁改回 Esc 键帽形态」「严禁保留先清空再关闭的渐进退出死链路」四条红线。
- **改动文件**：
  - `src/renderer/src/components/GlobalSearchDialog.tsx`
  - `src/renderer/src/components/GlobalSearchDialog.test.tsx`
  - `src/renderer/src/i18n/domains/shell.ts`
  - `AGENTS.md`
- **验证**：
  - 单测：`npx vitest run src/renderer/src/components/GlobalSearchDialog.test.tsx`（17 项测试全部 PASS，含新增「输入框内不得再浮现清空控件」「有内容按 Esc 也直接关闭且不清空」两条断言）；
  - 国际化对账：`npx vitest run test/i18nParity.test.ts`（6 项 PASS，双端词条占位符一致）；
  - 类型检查：`npm run typecheck`（Node + Web + mobile 三配置全绿）。

## 4.35.7 搜索面板「关掉又自己弹出来」三处缺陷收口与开关状态归因埋点（2026-09-25）

- **背景与用户诉求**：用户报障「刚才关闭了搜索框，新建了对话，结果搜索框又自己弹出来了」，并追问能否查日志。
- **根因与判据**：**功能设计遗漏**（三条独立缺陷，任一处都能单独造成该现象）——
  1. **全局 `Ctrl+F` 缺 `e.repeat` 守卫**：该快捷键是取反语义，长按期间 OS 以 ~30 次/秒重复派发 keydown 并逐次翻转，松手落点取决于重复次数奇偶；
  2. **焦点归还落到「开关本弹窗」的按钮**：`DialogFrame` 关闭时把焦点归还给打开前的元素，若该元素是侧栏 SESSIONS 行搜索按钮（语义同为取反），随后任意 Enter/Space 会原生激活它 → 弹窗重开；
  3. **离场动画期间 portal 宿主被摘除**：浮层 portal 进会话列宿主，导航切视图使 `ChatView` 卸载 → 宿主置 `null` → 改挂 `fixed`，jsdom 探针实测该切换**销毁重建整棵子树**、CSS 离场动画从 0% 重播（观感即「又弹了一下」）。
- **落地细节**：
  1. **`e.repeat` 守卫（`src/renderer/src/App.tsx`）**：全局 Ctrl 系处理器入口丢弃键盘 auto-repeat 事件；
  2. **`isConnected` 守卫（`src/renderer/src/components/DialogFrame.tsx`）**：归还焦点前校验目标仍在文档内，已随导航卸载时跳过归还（对脱离文档的节点 `focus()` 是静默 no-op，会把焦点丢给 body）；**侧栏搜索按钮的键盘可达性刻意保留**（它是开关本弹窗的正当语义，不加 blur 之类破坏无障碍的硬拦）；
  3. **开启周期宿主摘除收摊（`DialogFrame.tsx`）**：新增 `hostSeenRef` 记录「本次开启周期内宿主是否出现过」—— 在 `open` false→true 边沿重新起算，周期内宿主出现即置位，关闭后刻意不重置（离场那一帧正是靠它区分「宿主被摘除」与「本就无宿主」）；离场期间宿主消失且曾出现过 → 直接收摊不重挂；
  4. **开关状态单一写入者与归因埋点（`src/renderer/src/store/chatStore.ts`）**：`sidebarSearchOpen` 收敛为唯一写入者 `setSearchPanelOpen(open, cause)`（`cause: 'hotkey' | 'sidebar-button' | 'navigate' | 'reveal' | 'dialog'`，**只用于日志归因、不参与业务判断**）；同值写入幂等 return（auto-repeat 高频打进来不触发渲染、不重复记日志）；每次真实翻转记一条 `scope=ui.search` / `search panel toggled`（`{ open, cause }`）。原 `App.tsx` 快捷键与弹窗 `onClose`、`Sidebar.tsx` 搜索按钮与侧栏定位、`closeNavigationOverlays` 内联置位全部改走该出口。
- **改动文件**：
  - `src/renderer/src/App.tsx`
  - `src/renderer/src/components/DialogFrame.tsx`
  - `src/renderer/src/components/Sidebar.tsx`
  - `src/renderer/src/store/chatStore.ts`
  - `src/renderer/src/components/SearchPanelReopen.test.tsx`（新增）
- **验证**：
  - 新增 `SearchPanelReopen.test.tsx` 7 例全绿（单一写入者幂等 · 导航出口恒关闭 · 目标仍挂载时恢复焦点 · 目标已卸载时不调用 focus · 宿主摘除式离场不重挂 · 无宿主仍正常播离场动画 · 宿主摘除关闭后再次开启 `hostSeen` 正确重新起算）；
  - 契约 203 可失败性自检（逐条还原实现即红，均已实测）：去掉宿主摘除收摊 / 去掉 `isConnected` 守卫 / 去掉开启周期重置 → 对应用例各自报红；
  - 相关套件 `DialogFrame` / `GlobalSearchDialog` / `ColumnOverlay` / `NewSessionView` / `shortcuts` / `chatStore.newSessionNavigation` 45 例全绿；`src/renderer/src/store` 全量 112 例全绿；
  - `npx tsc --noEmit` 双配置零错误；`hooks-guard` / `check-reuse` / `ui-guard` 三道守卫 OK。

## 4.35.8 全局搜索与归档搜索回车提交制与主进程检索让位优化（三端同一意图单一真源 · 彻底根除打字全库检索卡死 · 双闸 O(1) 索引缓存，2026-10-03）

- **背景与用户诉求**：用户反馈性能卡顿痛点 ——「需要优化对话搜索和归档对话搜索的性能，现在一搜索就卡住。改成按回车后才执行搜索？并优化搜索逻辑的性能。」
- **根因分析**：
  1. **渲染层打字即搜请求风暴**：桌面端 `GlobalSearchDialog`（120ms 防抖）与 `ArchivedView`（依赖 `[open, query, archiveScopeKey]`，打字即发且每次 `limit: 200`）在用户每键入一个字符时均向主进程派发全库检索，连续打字瞬间堆积数十次并发 IPC 检索；
  2. **主进程检索同步阻塞事件循环**：此前 `SessionManager.search()` 为同步阻塞方法，遍历各会话磁盘 JSONL 并执行 `JSON.parse`，在几十上百个历史冷会话场景下连续霸占主线程，导致主窗口拖拽脱节、界面动画与 BrandSpinner 定格、引擎协议心跳与系统通知响应挂起；
  3. **索引缓存硬截断致使持续冷解析抖动**：此前 `SEARCH_INDEX_MAX_SESSIONS` 硬编码为 `12` 个会话，且每次插入新条目使用全量数组 `.sort()` 产生 O(n² log n) 排序开销。会话数一旦超过 12，缓存频繁被全量淘汰重构，用户每次检索冷会话都在重复执行耗时的磁盘同步读取。
  属「搜索交互缺乏回车提交意图解耦、主进程长耗时检索未做分批让位与缓存预算设计失配」的功能设计遗漏与性能收口。
- **落地细节**：
  1. **回车提交制与意图解耦单一真源（`src/shared/searchIntent.ts` · 契约 24/328）**：
     - 新建共享纯函数 `searchEnterIntent(input, committed): 'run' | 'open'` 与 `isStaleSearch(input, committed): boolean`；
     - 状态严格二分：输入框现值 `query`（纯视觉值）与唯一驱动检索的 `committedQuery`；
     - **桌面全局搜索（`GlobalSearchDialog.tsx`）**：彻底删除 120ms 防抖定时器，打字仅更新 `query`（零请求）；用户按 Enter 且输入内容为新词（`searchEnterIntent === 'run'`）时才提交 `committedQuery` 并发起一次检索；若为未提交新词，结果区进入 `stale` 脏态变暗（`opacity-55`）并提示 `CornerDownLeft` 图标与「按 Enter 检索」（`searchPressEnter`）；输入框清空立即复位（`setCommittedQuery('')` 并清空结果），无需回车；已提交词未变时按 Enter 维持「打开首个游标项/折叠分组」原语义；所有过滤统计、高亮截取（`searchHighlight.query`）、空状态门全量切换为 `committedQuery`，彻底根除高亮错词与状态撕裂；
     - **桌面归档对话（`ArchivedView.tsx`）**：彻底删除搜索防抖定时器，同构接入 `committedQuery` 与 `searchIntent`；打字零请求，Enter 提交检索，未提交新词时列表变暗且显示 `searchPressEnter` 提示行；输入框清空立刻恢复全量归档列表；Esc 与 X 按钮原子清空；
     - **移动端全局与归档搜索（`mobile/src/components/SearchSheet.tsx`）**：同构接入 `searchEnterIntent` 与 `isStaleSearch`，打字零请求，Enter 提交检索，脏态微暗（`opacity-55`），输入清空立即复位；
     - **国际化支持**：补齐 `searchPressEnter`（zh: "按 Enter 检索", en: "Press Enter to search"）双语词条（桌面 `shell.ts` 与移动端 `zh.ts`/`en.ts`/`types.ts` 四处齐备），顺手收口硬编码中文。
  2. **主进程异步检索让位与 O(1) 双闸 LRU 索引缓存（`src/main/engine/SessionManager.ts`）**：
     - `search(req)` 改造为 `async search(req): Promise<SearchHit[]>`；消息全扫描循环中每解析 `SEARCH_YIELD_EVERY = 8` 个会话主动 `await new Promise((r) => setImmediate(r))` 让出微任务，保障主进程有充裕窗口响应窗口拖拽与系统事件，根除冷启搜索冻结卡死；
     - 索引预算双闸升级：`SEARCH_INDEX_MAX_SESSIONS` 由 12 提升为 **512**（会话数软上界），并以 **64MB**（`SEARCH_INDEX_MAX_BYTES`）为字节硬闸（契约 320）；
     - 淘汰算法 O(1) 化：废除每次插入全表 `.sort()`，利用 JavaScript `Map` 插入序天然构建 O(1) LRU（命中 `delete`+`set` 移尾，淘汰 `keys().next().value` 删头）；维护实时运行计数 `_searchIndexBytesTotal` 增量对账；
     - 异步 IPC/RPC 链路兼容：`src/main/ipc.ts` 原样返回 Promise，`src/main/remote/rpcHandler.ts` 的 `sessionSearch` 改为 `async`（调用方 `handleClientRpc` 本就 `await`，链路天然兼容）。
  3. **研发规范沉淀（`AGENTS.md`）**：
     - 根目录 `AGENTS.md` 沉淀第 328 条契约「三端检索回车提交制与主进程异步检索让位双闸缓存契约（强制）」。
- **改动文件**：
  - `src/shared/searchIntent.ts`（新增）
  - `src/shared/searchIntent.test.ts`（新增）
  - `src/renderer/src/components/GlobalSearchDialog.tsx`
  - `src/renderer/src/components/GlobalSearchDialog.test.tsx`
  - `src/renderer/src/components/ArchivedView.tsx`
  - `src/renderer/src/components/ArchivedView.test.tsx`
  - `src/renderer/src/i18n/domains/shell.ts`
  - `src/main/engine/SessionManager.ts`
  - `src/main/engine/SessionManager.search.test.ts`
  - `src/main/remote/rpcHandler.ts`
  - `mobile/src/components/SearchSheet.tsx`
  - `mobile/src/i18n/zh.ts` / `en.ts` / `types.ts`
  - `AGENTS.md`
- **验证**：
  - 单元测试：`ArchivedView.test.tsx`（9/9 PASS）、`searchIntent.test.ts`（9/9 PASS）；
  - 全工程类型检查：`npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫全部 0 错误）；
  - 改动面检查：`npm run scope:check` 通过。

## 4.35.9 搜索结果返场：检索 → 查看对话 → 返回原检索现场（双端普通/归档搜索，2026-11-03）

- **背景与用户诉求**：用户提出「搜索结果里点进去一个对话，如果发现要找的不是该对话返回，结果搜索结果就没有了，直接回到原始搜索页了。这块怎么设计」。期望把搜索纳入返回链路的一级：原始列表 → 搜索结果 → 对话 → **返回原搜索结果** → 再返回原始列表。
- **根因与判据**：**功能设计遗漏（补齐）**。此前搜索只规划了「输入 → 回车 → 直达命中」单向链路：
  1. 点击结果时 `SearchSheet.handlePick` / `GlobalSearchDialog.handleOpenHit` 关闭搜索，组件在关闭 effect 中清空关键词、已提交词、结果、筛选与折叠；
  2. 来源页（首页 / 归档页）随路由卸载，局部状态一并丢失；
  3. 对话页左上返回固定写 `location.hash = '#home' | '#archive'`，只能回到原始列表。
  因此「返回」不是导航关系，而是重新开始一次空搜索。补齐后搜索现场成为**纯内存返场快照**，不写 URL、不持久化、不悬挂搜索弹层。
- **落地细节**：
  1. **共享纯件与快照（新增 `src/shared/searchReturn.ts`）** —— `SearchReturnSnapshot` 固定 `surface`（`mobile-home` / `mobile-archive` / `desktop-global`）、`originSessionId`、移动端历史帧 `entryKey`、`query` / `committedQuery`、`rawHits`、`filterMode`、`collapsedGroups`、`scrollTop`；`canRestoreSearch` 只认「surface 一致 + 已提交词非空 + origin 一致」，`canRestoreMobileSearch` 为移动端白名单判据，`canAdoptMobileSearch` 追加「`history.state` 的 `modal === 'mobile-search'` 且 `entryKey` 完全一致」，`rebaseSearchReturn` 负责 fork/切引擎后改指新会话，`pruneSearchHitsByScope` 按当前会话集合剔除失效命中。全部为无 DOM 依赖纯函数，双端共用（契约 202/455）。
  2. **移动端快照与恢复（`mobile/src/components/SearchSheet.tsx` / 新增 `mobile/src/services/searchReturn.ts`）** —— 点击命中且 `committedQuery` 非空时原子写入快照（结果、折叠 `Set`、滚动位置均拷贝，不共享引用）；空白关键词的「最近活跃」不建快照；独立 zustand 内存槽，**不进 `remotePersist` 的 10 键白名单**，换主机 / 解除配对时由 `useRemoteStore.subscribe` 自动清空。恢复时 `HomePage` / `ArchivePage` 的 `searchOpen` 用 `useState` 惰性初始化直接为 `true`（不闪一帧原始列表、不额外压历史），`SearchSheet` 的关键词/结果/筛选/折叠同样走初始化器，**不重新发起 `session.search`**；`useLayoutEffect` 等首批结果完成布局后只回贴一次 `scrollTop`；恢复态不自动聚焦输入框（不弹软键盘），归档面同时清 `activeSwipeId` 防半滑开卡片。手动关闭、未提交新词、清空输入即失效；恢复只生效一次，之后再次打开回到全新的空搜索并正常聚焦。
  3. **移动端结果对账（`SearchSheet.tsx`）** —— 每次渲染按当前范围派生过滤：普通搜索只保留 `sessions` 内的命中，归档搜索只保留 `archivedSessions` 内的命中；分组数量与分类计数都从过滤后的集合重算。普通搜索里已归档/已删除会话的幽灵命中也会消失（与桌面 `GlobalSearchDialog` 既有口径对齐），属有意的行为修正。
  4. **移动端返回栈（`mobile/src/pages/sessionSearchReturn.ts` / `mobile/src/hooks/useBackIntercept.ts` / `HomePage` / `ArchivePage` / `SessionPage`）** —— `useBackIntercept` 在无可见弹层时派发 `cyberslots:page-back`，新增 `usePageBack` 只让页面级消费者接管（有弹层时仍先关弹层）；`useSessionSearchReturn` 统一页头返回与系统返回：快照命中且 `history.state` **已经是搜索帧**时不再二次 `back()`（系统已发生过一次 traversal），只有页头按钮场景才主动 `history.back()`；`useBackIntercept` 新增 `adoptCurrent`，仅在 `history.state` 与搜索帧标识完全匹配时接管该残帧，**不再 push 新帧**，并在 `pushState` 时显式带 `location.href` 保留 fragment；归档删除走 `goBack({ replace: true })`（`replaceState` + 合成 hashchange），不在历史里留下已删除会话；fork / 切引擎经 `replaceSessionRoute` 先 `rebaseSearchReturn` 改指新会话、再原位覆盖路由。
  5. **桌面全局搜索（`src/renderer/src/components/GlobalSearchDialog.tsx` / 新增 `src/renderer/src/components/searchReturn.ts`）** —— 命中且 `committedQuery` 非空时保留「返场身份」（模块级内存变量，不落盘）；`GlobalSearchDialog` 常驻 App 树，重开时若 `activeSessionId` 仍是来源会话则原样保留关键词、结果、筛选、折叠与键盘游标，`useLayoutEffect` 一次性回贴 `scrollTop`；普通关闭（X / Esc / 遮罩）清空全部现场；切到其他会话后重开时判据不成立，完整清空并回到「最近活跃」空态，绝不复活旧搜索结果；命中仍调用 `closeNavigationOverlays()` 清设置/定时任务等遮挡层（契约 159），返场身份不复用 `setSearchPanelOpen` 的 `cause` 做业务判断（契约 316）。
  6. **桌面归档搜索（`src/renderer/src/components/ArchivedView.tsx`）** —— 保留既有 soft keep-alive（关键词、清理面板、预览态、滚动位置跨关闭保留）；重开弹窗不再无条件重查，仅 `committedQuery` 变化时检索；关闭期间归档范围变化记 `archiveScopeDirtyRef`，重开只对账一次；对账请求失败时 `keepOnError` 保留当前可见结果，不再 `setRawHits([])` 清空。
- **关键文件**：`src/shared/searchReturn.ts`、`src/shared/searchReturn.test.ts`、`mobile/src/services/searchReturn.ts`、`mobile/src/pages/sessionSearchReturn.ts`、`mobile/src/components/SearchSheet.tsx`、`mobile/src/components/SearchSheet.test.tsx`、`mobile/src/pages/HomePage.tsx`、`mobile/src/pages/HomePage.searchBack.test.tsx`、`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/hooks/useBackIntercept.ts`、`mobile/src/hooks/useBackIntercept.test.tsx`、`src/renderer/src/components/searchReturn.ts`、`src/renderer/src/components/GlobalSearchDialog.tsx`、`src/renderer/src/components/GlobalSearchDialog.test.tsx`、`src/renderer/src/components/ArchivedView.tsx`、`src/renderer/src/components/ArchivedView.test.tsx`。
- **验证**：定向 7 套件 / **75 例全绿**（`searchReturn` 纯件 · `SearchSheet` · `useBackIntercept` · `HomePage.searchBack` · `SessionPage.forkBack` · `GlobalSearchDialog` · `ArchivedView`）；覆盖「快照捕获与一次性恢复」「系统返回不二次后退」「接管残帧不新增 push」「归档删除 replace 回落」「范围收缩后幽灵命中与计数同步下降」「桌面重开恢复滚动/游标、普通关闭清空、切会话不复活」「归档重开不重复请求、失败保留结果」；`npm run typecheck` 四配置通过、`npm run lint` 通过、`arch-budget-guard` OK；两轮实现审核（首轮 1 阻断 4 主要 → 修复后复核阻断 0 / 主要 0）。按契约 417 **未跑全量**。
- **待用户实测**：手机端搜索命中 → 系统返回应带回原关键词/结果/筛选/折叠/滚动且不弹键盘，再按返回只关搜索、第三次返回才离开来源页；页头返回与归档删除/还原后返回同样生效；桌面 Ctrl+F 重开恢复原滚动位置，切到别的会话后重开必须是空态。jsdom 无法证明真实 PWA / Android 历史栈行为，以上需真机验证。
- **行为口诀**：**「命中先存现场，返回接管原帧；一次关搜索再离开，换会话不复活」**。

## 4.35.10 跨端搜索共享架构抽取与三端结果区收口（仅标题单层直达 · 组头去占宽文字 · 归档搜索五缺陷修复，2026-11-25）

- **背景与用户诉求**：用户连续多轮实拍截图提问 ——
  1. 「搜索，仅搜索标题时，不应该每个对话标题占一行，搜索结果的标题又占一行，重复了。怎么设计」；
  2. 「搜索结果对话行右侧那个 hover 后的展开/收起文字不需要吧？通过左侧箭头就可以体现了，文字还占据那么大位置」；
  3. 「这么多对话搜索，手机端也有，组件是复用的吗」「架构上也要好好设计下」；
  4. 归档对话搜索五条实机缺陷：上下两个重复的搜索提示词、结果里引擎名占一大块且下方纵向全是空白、点击对话行应展开折叠而非跳转、改词重搜 loading 时仍显示上次结果、顶部「仅标题 / 仅消息」胶囊点击没反应。
  用户裁决边界：`All`（全部）模式与 `Messages only`（仅消息）模式**保持现状不动**，只收拢 `Titles only`；归档搜索态引擎标识只留图标、支持 `Tab` 切换模式。
- **根因与判据**：**功能设计遗漏（三处，不是纯逻辑错）** ——
  1. **同一检索面三套手写 UI**：`GlobalSearchDialog` / `ArchivedView` 搜索态 / `SearchSheet` 各写一份筛选条、会话分组头与命中子行，逻辑层虽已共享 `useSessionSearchController` 与 `@shared/searchIntent`，但「视图阶段判定（idle / loading / empty / results）」「折叠态生命周期」「按模式过滤计数」散落三处 —— 于是归档页独自写出双 loading、重搜残留旧结果、`SearchModeButton` 漏接 `onClick` 等只有一处存在的缺陷；
  2. **只规划了 `Titles only` 的过滤，没规划它的呈现**：该模式本质是「一个会话 = 一次标题命中」，却仍套用「分组头 + `[标题匹配] 完整标题` 子行 + `N 处匹配`」的聚合卡结构，标题在同一张卡里被高亮渲染两遍；桌面键盘序列还为同一会话产出 `group-` 与 `title-` 两项，`↓` 在同一个对话上要停两次；
  3. **组头右侧 `↵ 展开此会话的匹配 / ↵ 打开对话` 用 `opacity-0` 占位而非隐藏**：即使未 hover / 未选中，每行右侧也要永久空出约 90–120px 空白列，把标题与项目胶囊挤短。
  归档侧另有两个纯实现缺陷（`SearchModeButton` 漏传 `onClick`、加载条与居中占位重复渲染），随本轮共享件收口一并消灭。
- **架构落地（四层，依赖严格单向 `renderer / mobile → shared-ui → shared`）**：
  1. **纯规则真源 `src/shared/searchModel.ts`（新增，R2 纯净）** —— `resolveSearchPanelPhase`（主动提交搜索时强制 `loading` 遮蔽旧结果，后台对账 `quietRefresh` 保留现场）、`isSearchGroupFoldable`（`mode !== 'titles' && contentHits.length > 0`）、`shouldRenderSearchHitChildren`（`titles` 恒 `false`，`all` 保留既定结构）、`buildSearchNavItems`（`titles` 下每会话只产出 1 条 `kind:'title'`）、`resolveVisibleMatchesCount`（Tab 徽标读全量 `counts`，卡片与底栏读当前模式可见数）。
  2. **共享无头控制器升级（`src/shared-ui/hooks/useSessionSearchController.ts`）** —— 新增 `phase` / `quietRefreshing` / `visibleMatchesCount` 与内置折叠态（`collapsedGroups` / `toggleGroupCollapsed` / `clearCollapsedGroups` / `initialCollapsedGroups`，只在**已提交词 trim 后变化**时清空，切换过滤模式不清）；`runSearch(text, { quiet })` 区分「用户回车重搜」与「归档范围对账」；`aggregateSessionHits` 同步返回 `visibleMatchesCount`。
  3. **三枚共享表现积木（`src/shared-ui/components/`，登记 `scripts/shared-ui-registry.json`）** —— `SearchFilterTabsView`（`desktop-bar` / `desktop-inline` / `mobile` 三档外观，加载期隐藏计数徽标防假 `0` 闪烁）、`SearchHitListView`（受 `shouldRenderSearchHitChildren` 控制，`compact` 档用 `pl-6 pr-1` 对齐标题起首）、`SearchSessionCardView`（`titles` 档单层平铺圆角行 / 其余档大圆角分组卡；头部无嵌套 `<button>`，右侧**不再渲染任何 `↵ 展开 / 收起 / 打开对话` 文字**，动作语义只走左侧 `Chevron` + `aria-expanded` + `aria-label` + 调用端 `<Tip>`；提供 `leadingSlot` / `trailingSlot` / `trailingActionsSlot` / `wrapHeader` / `onHeaderClick` 注入端内特性）。双端各配薄包装器 `SearchFilterTabs` / `SearchHitList` / `SearchSessionCard`（桌面 `src/renderer/src/components/`、移动 `mobile/src/components/`），注册表由 21 条增至 **24 条**，R7 纯净性 + 方向 + 包装器 parity + 接线全过。
- **端内落地**：
  1. **桌面全局搜索（`GlobalSearchDialog.tsx`）** —— `Titles only` 退化为单层直达行（无折叠箭头、无 `N matches` 角标、无 `[标题匹配]` 重复子行，右侧只剩 14px `↵` 图标），底栏改 `searchTitlesResultCount`（「找到 N 个对话 / N matching sessions」）；`All` / `Messages only` 保留既有分组结构，仅移除组头右侧占宽文字；键盘序列改由 `buildSearchNavItems` 统一产出（`titles` 下每会话一项、游标默认落首条命中）；`filterHitsByMode: true` 让底栏 `matches` 与当前模式同口径。
  2. **桌面归档搜索（`ArchivedView.tsx`）** —— ① 删除列表顶部重复加载条、加载期隐藏输入框内小 spinner 与 Tab 计数，只留唯一居中 `BrandSpinner` + `archivedSearchLoading`，并遮蔽上一次结果；② 搜索态引擎标识由 `w-[74px]` 文字方块改为 14px `<EngineIcon>`（`Tip` 显示全名），命中子行由 `ml-[94px]` 改 `pl-6`，左侧纵向空白带消失；**浏览态 `w-[74px]` 定宽列原样保留**；③ 可折叠会话整行点击即展开/折叠（左侧箭头指示），右侧 `N` 退化为静态角标，悬停动作区新增「打开对话」`ArrowUpRight` 图标钮承担直达；`batchMode` 下整行点击仍优先勾选/取消（`onHeaderClick` 接 `onToggleSelect`）；④ 主动回车重搜走 `quiet: false` 立即进入 `loading`，归档范围变化 / 重开弹窗对账走 `quiet: true` 保留现场不闪白；⑤ 移除漏接 `onClick` 的本地 `SearchModeButton`，接入 `SearchFilterTabs` 并支持输入框内 `Tab`（含 IME `isComposing` 守卫）循环切换 `全部 → 仅标题 → 仅消息`。
  3. **移动端搜索（`SearchSheet.tsx`，首页与归档页共用）** —— 接入共享控制器与三枚积木；`Titles only` 收敛为单层 `rounded-2xl` 卡片（点击即打开）；`All` / `Messages only` 保留折叠与命中子行；`archivedOnly` 全模式仍由 `renderSession` 包裹，右滑还原 / 左滑删除手势不受影响；`useSearchReturnStore` 返场快照与轻触觉反馈原样保留。
- **i18n**：桌面 `src/renderer/src/i18n/domains/shell.ts` 新增 `searchTitlesResultCount`（zh「找到 {sessions} 个对话」/ en "{sessions} matching sessions"）；共享层不持有文案，`labels` 由双端包装器注入（契约 206 / 455）。
- **改动文件**：新增 `src/shared/searchModel.ts` + `searchModel.test.ts`；`src/shared-ui/components/Search{FilterTabs,HitList,SessionCard}View.tsx` 与 colocated 单测、`src/shared-ui/hooks/useSessionSearchController.ts`（+单测）；桌面 `src/renderer/src/components/Search{FilterTabs,HitList,SessionCard}.tsx`、`GlobalSearchDialog.tsx`、`ArchivedView.tsx`（各含单测）、`src/renderer/src/i18n/domains/shell.ts`；移动 `mobile/src/components/Search{FilterTabs,HitList,SessionCard}.tsx`、`SearchSheet.tsx`（+单测）；登记 `scripts/shared-ui-registry.json`。
- **验证**：`npm run typecheck` 四配置（node / web / mobile / tests）0 错误，链上 `hooks-guard` / `airspace-guard` / `check-reuse`（3335 文件、R7 **24 个在册**+接线）/ `ui-guard` / `arch-budget-guard` / `contract-verify` 等全套门禁通过；`npx oxlint` 覆盖本次 23 个代码文件 0 warning / 0 error；定向 **42 个测试文件 / 97 套件 / 239 例全绿**（`searchModel` 10、`SearchFilterTabsView` 3、`SearchHitListView` 3、`SearchSessionCardView` 4、`GlobalSearchDialog` 21、`ArchivedView` 15、`SearchSheet` 19、`useSessionSearchController` 3，另含 `src/shared-ui` 全量、`HomePage.searchBack`、`ArchivePage.searchSwipe`、`i18nParity`、`i18nEnglishPurity`）；按契约 417 **未跑全量**。两轮独立审核（跨端架构 / 门禁 + 定向测试）结论：阻断 0、主要 0；非阻断观察项 3 条（`SearchHitList` 包装器为泛型函数未 `memo` 且已在注册表登记说明、移动端 `preserveOnCloseRef` 既有行为、`ENGINE_LABELS` 查表前未 `coerceEngineId` 的既有写法）。
- **待用户实测**：桌面 `Ctrl+F` 输入后切「仅标题」应为每会话单行、无重复标题行与角标、`↑↓` 逐行、回车直达；`All` 分组头右侧不再有占宽文字；归档搜索「回车 → 唯一居中 loading 遮蔽旧结果 → 结果出来点筛选胶囊或按 Tab 即时切换 → 整行点击折叠 / 悬停 ↗ 直达 / 批量勾选」；手机端首页与归档页「仅标题」单层卡片可点开，归档页左右滑动还原 / 删除仍正常。jsdom 无法证明真实渲染观感与手势，以上需真机验证。
- **行为口诀**：**「一个会话只出现一次标题 —— 仅标题就是单层直达行；组头的展开语义交给左侧箭头，不占右侧宽度；搜索规则一份纯函数、一套积木，端内只留外壳」**。

## 4.35.11 归档管理弹窗与全局搜索宽度统一（2026-12-23）

- **背景与判据**：用户反馈「归档对话管理弹窗宽度可以做成和搜索弹窗一样，现在不够舒展」。判据为**功能优化与检索视窗宽度设计收口**：归档浏览与归档内搜索共用同一弹窗外壳，原 `w-[600px]` 小于全局搜索的 780px，长标题与工具栏空间偏紧；同构检索宽视窗应共享宽度来源。
- **实现**：`src/renderer/src/components/ArchivedView.tsx` 以 `DialogFrame.tsx` 的 `COLUMN_DIALOG_WIDTH`（当前 `w-[780px] max-w-full`）替代内联 `w-[600px]`，与 `GlobalSearchDialog.tsx` 使用同一宽度令牌；保留 `h-[80vh]` 高度与列表内滚，窄视口按令牌收敛。§4.35.10 当轮的「宽度不变」仅描述该轮边界，现行宽度以本节为准。
- **回归锚点**：`src/renderer/src/components/ColumnDialogWidth.test.ts` 将 `ArchivedView.tsx` 纳入 `CONTENT_DIALOGS`，并在 `FORBIDDEN_WIDTHS` 登记禁止回退 `w-[600px]`。代码提交 `2f663078`。
- **验证**：新增断言先在旧实现确认失败；`ColumnDialogWidth.test.ts`、`ArchivedView.test.tsx`、`ArchivedView.layer.test.tsx` 定向 **3 文件 39 例**通过；接缝包 **16 个测试文件 / 114 例**及 `z-layer-guard` 通过。Dev Harness 实测 1536px 视口下两个弹窗均为 780px 且左右边界一致，640px 仿真视口下均收敛为 640px、文档无横向溢出；重启后归档数据与宽度正常恢复，布局检查 0 违规，实例已退净。按契约 417 **未跑全量**。

> [← 返回总览](../index.md)
