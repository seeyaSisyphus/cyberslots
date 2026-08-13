# CyberSlots（赛博老虎机）— 多引擎桌面 AI Agent 客户端 · 总指引

> 本文件是后续新对话的**唯一总指引**（as-built 版）：记录已定决策、已实现功能、关键实测结论、代码地图、遗留项与后续路线。
> 历史决策依据见 `d:\ai-agent\handoff.md`；阶段 0 实测报告见 `cyberslots/docs/phase0-findings.md`。
> 最后更新：2026-08-12 · 代码仓库 `d:\demo\cyberslots`
>
> 🆕 **2026-08-12 追加（用户气泡图片附件排列对齐输入框 —— 发送前后布局一致性收口，详见 §4.3）**：带图提问的历史用户气泡（`UserBubble`）里图片附件缩略图（`UserAttachments` + 灯箱）排在正文**上方**、文本在下，与 Composer 输入框的「图片缩略图钉顶部、文本在下」一致——发送前的输入框与发送后的气泡此前上下颠倒（旧 MessageItem.tsx UserBubble 先 `renderUserTextWithChips` 后 `UserAttachments`）；现把 `UserAttachments` 移到文本渲染之前（MessageItem.tsx 用户气泡一行），发送前后视觉顺序统一。
>
> 🆕 **2026-08-12 追加（总控台卡片「发送在途 / 启动中」状态语义补齐 —— 修「进行中泳道里显示已完成」的泳道/徽章状态源错位，详见 §4.18）**：总控台「进行中」泳道入列条件 = `running/starting` 或渲染层乐观 `sending[id]`（发送即置 true），而卡片徽章此前只看 `meta.status`，`idle/closed` 兜底翻译成「已完成」——发送后引擎尚未拉起 / 服务端未开始响应期间（IPC 往返、冷启动并发软限排队 `MAX_CONCURRENT_SPAWNS`、agy 账号预检、斜杠路由解析、变更快照等），卡片已在「进行中」泳道却标「已完成」，语义错位。现 `SessionCard` 新增 `dispatching = sending && (status === 'idle' || status === 'closed')`：徽章显示「正在启动」（复用 i18n `startingEngine`，accent 黄点脉冲样式），`live` 判定纳入 dispatching（发送窗口可显活动行 / 停止钮）；后续优化把 `busyUi` 一并纳入 dispatching——状态图标升级为品牌三星动效 BrandSpinner（与左侧会话列表一致），awaiting 保持 CircleHelp 黄问号；引擎回 `starting/running` 自然切「执行中」，发送失败 `sending` 复位回真实状态。主进程状态机本身正确（spawn 置 `starting`、`adapter.prompt` 同步发 `running`），收口的是渲染层「发送在途 = 启动中」的状态映射，属状态源不同步的视觉错位修复。
>
> 🆕 **2026-08-12 追加（总控台折叠 chained 分支链，修「进行中 / 已完成」同标题重复卡，详见 §4.18 / §4.1）**：切引擎分支（`chained`）在数据上仍是独立新会话、但视觉上“接管”父会话（同一条对话只显示链上最新叶子）；总控台此前把父子平铺成两张同标题卡，又因 fork / 切引擎子分支活动冒泡刷新整条祖先链 `updatedAt`（§4.1），早已完成的父卡会被顶到「已完成」列顶部并显示「刚刚」——看起来就像同一对话在「进行中 / 已完成」重复出现。现新增 `collapseChainedAncestors`（`src/renderer/src/components/mission/collapseChains.ts`）：MissionControl 的 `visible` 沿 `parentId` 链折叠所有 chained 分支的祖先，只显示链上最新叶子；普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。新增单测 `collapseChains.test.ts` 5 例（单层 / 多层链折叠、普通 fork 父卡保留、父缺失即归档 / 删除、无隐藏时返回原引用）。
>
> 🆕 **2026-08-12 追加（omp 模型选择器按 provider 分组 + 目录兜底加载态，详见 §4.4 / §4.17）**：omp 会话 Composer 模型下拉由平铺升级为**按 provider 分组展示**（每组带小标题，标题优先内置友好名映射 `OMP_PROVIDER_LABELS`，新增 provider 回落 `catalog.providerName ?? provider` 无需改码；保持 available 顺序、行内照显上下文窗口）；**目录兜底加载态**——omp 引擎启动前 `models.update` 未到，列表用 `ompCatalog` 懒加载兜底：目录未就绪或已就绪但引擎尚未上报 available 时弹层底部显 BrandSpinner 加载行（当前模型仍可选、全量稍后补齐），会话 closed/error 态不显示（避免永远 loading）。
>
> 🆕 **2026-08-12 追加（上下文压缩后应用层占用即时回灌 —— claude /compact 与 auto-compact「压缩办完 UI 仍判满窗」设计遗漏收口，详见 §4.12）**：`compact_boundary` / `compact_result` 事件自带的 `compactMetadata.postTokens` 此前只拼「已压缩上下文：X → Y tokens」展示文案，没回灌应用层 ContextRing —— 而 claude 的 `/compact` 回合 `result.usage` 全 0（被 result handler `usageAllZero` 兜底跳过）、auto-compact 又在普通回合中段触发（等不到下一个 result）—— `lastApiInputTokens` 停在压缩前高位，`chatStore.ui.usage.used` 陈旧，下一回合发送即被 `Composer.ctxFull = used/size ≥ 1` 误判「上下文已满」，`tryContextFallback` 还按陈旧 used/size 连环误触发降切/压缩。现 manual 与 auto 两条压缩路径统一 `applyCompactTokens(post)`：post 存在且 ≥0 → `lastApiInputTokens = post` + 立即 `emit usage.update(used=post, size=lastContextSize)`（ContextRing 秒落真实压缩后读数、ctxFull 阈值不再命中、autoCompactGuard 见占用下降即解除 3 回合冷却）；postTokens 缺失（旧版 CLI / 反向代理剥 metadata）→ 仅清零 `lastApiInputTokens` 不发 used=0 的 `usage.update`（防 ContextRing 瞬显空窗），让下一条 assistant 消息的 `message.usage` 自然覆盖 —— 绝不残留压缩前高位；`lastContextSize=0`（尚未收到 contextWindow）不 emit 但同样回灌。回归测试 `ClaudeAdapter.test.ts`〈compact_boundary 回灌 usage〉套组 5 例（manual / auto-compact / compact_result 子类型 / postTokens 缺失 / lastContextSize=0）。
>
> 🆕 **2026-08-12 追加（文件预览/编辑「代码折叠」功能记录补齐 —— 编辑态缩进兜底 + gutter 点击切折/展 + 预览态块折叠，详见 §4.7）**：工作区 diff 批次随文件预览引入的代码折叠此前只记录了行号 gutter 三合一渲染，**折叠机制本身未入文档（记录遗漏收口）**——**① 编辑态**（CM6）：`INDENT_FOLD` **缩进折叠兜底**（`foldService.of`，语法树无可折叠节点——纯文本/未知扩展名/语法折叠失效——时按「子行缩进更深」折叠，任意文本文件都有折叠能力）+ `FOLD_CLICK` **gutter chevron 点击折/展**（`EditorView.domEventHandlers` 监听 `.cm-foldMarker` mousedown，经 gutterElement index 反查 lineNo **不移动光标**：`foldedRanges` 命中已折叠 hidden 段→派 `unfoldEffect`；`foldable` 命中可折叠段→派 `foldEffect`，判定同内置 foldGutter 点击、自动开关——`foldCode` 是 Command 只认光标不能对任意行折叠，故走 effect 路线）+ `foldedLinesField` **折叠 header 行号集合**（StateField：`foldEffect` 增 / `unfoldEffect` 删 / `docChanged` 保守复位防行号错位，`buildLineMarkers` 读它驱动 chevron-down 「Unfold line」/ chevron-right 「Fold line」 翻转）+ **`diffField.update` 监听 `foldEffect|unfoldEffect` 重建 gutter 标记**（RangeSet 本身不响应 fold 状态变化，须显式 rebuild，否则折/展后图标不更新）+ `foldKeymap` 键盘保留（basicSetup 关 `foldGutter`、折叠图标合并进行号列避免与自定义 marker 双渲染）；**注册顺序约束**：`foldedLinesField` 必须排在 `diffCompartment.of(diffField)` 之前——`diffField.create` 经 `state.field(foldedLinesField)` 读它，CM6 按 extension 顺序 create，被依赖 field 须先注册否则运行期抛 "Field is not present in this state"（typecheck 抓不到的运行期错误）。**② 预览态**（只读 NumberedSource）：`buildPreviewFoldRanges` 行块折叠点（行尾 `{`/`(`/`[` 括号深度归零定位闭合行、`:` 冒号分块、缩进启发式三级判定），行号列 ChevronDown 点击折叠 → 代码列收敛为「⋯ N hidden」单行按钮，展开恢复逐行渲染（splitHighlightLines 行段自平衡每行独立可折叠），切换文件自动复位；**编辑/预览两态折叠状态互相独立**。
>
> 🆕 **2026-08-12 追加（Plan 文档面板批注体系落库 + 设计遗漏收口：会话级持久化 / 徽章布局让位 / 视觉淡雅化，详见 §4.3）**：右侧 Plan 预览面板（PlanDocPanel）的**批注功能**自 `7eb3eb4` 引入后一直未落档，本轮连同 QA 收口一并补上 —— **① 本体功能**：面板正文选中文字 → 自动弹出批注输入框；确认后被批注文字加**淡雅高亮背景** + 右侧**序号徽章**；点击徽章可**编辑**（光标自动定位到批注文字末尾，不再落最左）/ **删除**；积累批注后点「**根据批注重审方案**」把批注清单发给 AI 重新规划（i18n `planAnnotate/planAnnotatePlaceholder/planAnnotationCount/planReviewAnnotations/planReviewPrompt`）。 **② 会话级持久化（功能设计遗漏收口）**：批注原只存组件本地 state，切走会话/卸载面板即丢，切回后批注消失；现按 `sessionId\0text` 为 key 存**模块级 Map 缓存**（`annotationCache`），切换会话再切回自动恢复、Plan 文本换代自动清空。 **③ 徽章布局让位（功能设计遗漏收口）**：序号徽章原定位在内容区右缘 `right:6` 直接压在正文文字上；现有批注时 markdown 内容区右侧 padding 从 `pr-4` 扩到 `pr-8`（32px），20px 圆徽章落在让出的空间内**不遮正文**，无批注时恢复 `pr-4` 不浪费。 **④ 视觉淡雅化**：高亮背景 accent 混合从 22% → 12%、底线阴影 40% → 25%（不再重土黄）；弹窗引用文字 `text-ink-faint` → `text-ink-soft`、placeholder 降对比适配主题。
>
> 🆕 **2026-08-12 追加（编辑卡右侧 diff 统计徽章纵向对齐收口，详见 §4.3）**：编辑卡完成态右侧 `+N -N 行数 + A/M/D 字母徽章` 三者同基线对齐、并与左侧文件类型图标 / mono 文件名纵向对齐——中英文文件名均成立（此前 `+7 -6` 与 `M` 错位、且与图标/文件名不在同一条纵线）。按项目「行内混排对齐规范」收口，落地为——**整行定高 `text-[12px] leading-[16px]`**（定高行基线稳定）+ 文件名 span 去掉自身字号/行高改继承 + **徽章容器 `items-baseline` + `self-center`**（非文本项纵中）、右侧三段各统一 `font-mono text-[12px] tabular-nums`（等宽数字）。根治路径：旧实现 `items-center` + 容器级 `leading-none` 修混字号（违反规范第 4 条）、truncate 文件名 span 的 overflow 非 visible 使 flex 基线退化 + 中文文件名 mono 回退系统中文字体度量不同 → 三层叠加错位；现规范式 items-baseline 对图标 / 截断文件名 / 中英文字符 / 数字徽章全免疫字体度量差异。顺带把编辑卡右侧各状态标签（Generating…/Preview/Failed/Canceled）字号统一到 12px。
>
> 🆕 **2026-08-12 追加（会话排序：fork/切引擎子分支活动冒泡刷新整条祖先链，详见 §4.1）**：修复「侧栏按更新时间排序，fork 出的子分支 / 切换引擎的 chained 分支里发了新任务，整条对话却排不到前面」——= 排序锚点定义不完整的功能设计遗漏收口。侧栏以**根锚点行**定序、子行永远缩进在父下方（同一条对话只显链上最新叶子），而旧逻辑里子分支活动只刷**子会话自己**的 `updatedAt`，父会话不跟着动，故子分支再活跃整条对话的位置都不变。现活动时间戳沿 `parentId` 链**冒泡**：主进程 `SessionManager.bumpChain(meta)` 把 `meta` 起沿祖先链整条 `updatedAt` 刷新为同一时间戳，`touch()`（统一入口，覆盖 prompt 提交/改名/归档/markRead/setModel 等全部 touch 触发点）与两处直写点（开跑 `session.status running`、回合结束 `turn.ended`）全部改走 `bumpChain`，由主进程持久化落盘（重启后顺序一致）；渲染层 `chatStore.bumpSessionChain(sessions, sessionId)` 同规则镜像（`session.status running` + `turn.ended` 两处置 hook，侧栏即时上浮，导出供单测）。沿用既有语义约束：预热/唤醒的 `starting→idle` 过渡仍**不**刷 `updatedAt`（原「快速连点会话列表顺序乱跳」防护保留）；赛马角色会话不设 `parentId` 不受影响；sidechat 临时分支活动会让其宿主上浮（合理——同属一条对话）。新增单测 `chatStore.bumpChain.test.ts` 4 例（单层/多层链冒泡、无父会话、父缺失即归档/删除、未知会话引用不变）。
>

> 🆕 **2026-08-12 追加（文件树/变更与终端共用一份 dock 宽度 — 切换/拖拽不再跳宽，原「按面板类型分别记忆」设计遗漏收口，详见 §4.7）**：右侧 dock 此前文件树（默认 300）与终端（默认 440）各记一份宽度，切换 tab 时 dock 整体跳宽；现**文件树/变更与全部终端 tab 合并为一份共享宽度**（`PanelKind 'dock'`，localStorage `cs.dockWidth`，默认 240 / 200–800，后续对话已微调）：**① 切换不跳宽**——files/changes/term 任一 tab 激活时 dock 宽度恒为同一份值，WorkspacePanel `treeWidth` 与 TerminalPanel `width` 同源 `widths.dock`；**② 拖动同步**——dock 左缘把手在文件树/终端上拖动任一处，两侧实时同宽并持久化（WorkspacePanel 内部树宽把手 `onTreeWidthChange` 同样写回 `WIDTH_SPEC.dock`）；**③ 旧配置迁移**——无 `cs.dockWidth` 时依次回退旧键 `cs.termWidth`（优先，更宽更常用）→ `cs.wsTreeWidth` → 默认值，并 clamp 到新上下限；sidechat/plan/browser/computer 仍各自独立记忆；文件预览/diff 对照宽度（`cs.previewWidth`）保持独立分栏不受影响。
>
> 🆕 **2026-08-12 追加（编辑态 CodeMirror 选区行级高亮主题化 — 主题一致化设计遗漏收口，详见 §4.7）**：文件编辑器（CodeMirror）文本选区由 CM 默认**字符级矩形层**改为**行级逐行高亮**（`SELECTION_LINE_HIGHLIGHT` ViewPlugin 给选区覆盖的每一行挂 `.cm-selected-line` 行装饰，`--brand-hi` 18% 半透明——暗色淡雅奶金 / 浅色柔暖金，宽度＝行内容宽、深浅主题自适应；CM 默认 `.cm-selectionBackground` 字符级矩形层以同深度选择器双态〔聚焦/失焦〕置 `transparent` 覆盖基础主题）——此前选区走 `--accent-soft` 字符级底色、CM 基础主题 light 层还带固定浅蓝字符矩形残影（CSS 变量约束不到），与暖色系主题违和（用户 QA「选中行样式和主题不匹配」）。光标所在行（非选区）继续用 `.cm-activeLine` `--ink` 5% 极淡中性提亮——选区高亮与当前行高亮两语义分离不混淆。
> 🆕 **2026-08-12 追加（编辑态行号栏关闭活动行高亮 — 主题一致化设计遗漏收口，详见 §4.7）**：编辑态 CodeMirror 行号列不再对「光标所在行」做高亮——`CM_BASIC_SETUP.highlightActiveLineGutter` 置 **false**（原依赖 basicSetup 默认 true：CM6 内置 light 主题会给光标行行号槽套 `#e2f2ff` 浅蓝背景，CSS 变量约束不到 → 暗色二维主题下打开文件第 1 行行号即见违和浅色块；选区多行时 cursor head 所在行号同样被额外点亮成无意义的「标识」，用户问「这做啥的能去掉吗」）。修复后：活动行提示仅保留正文区 `.cm-activeLine`（`--ink` 5% 极淡中性提亮，其已有主题适配、语义充分），**行号栏保持干净不再重复点亮**（对齐 VS Code——gutter 不与正文行高亮重复）。
> 🆕 **2026-08-12 追加（文件树文件类型图标 + 主题语义色，功能设计补齐，详见 §4.7）**：文件树叶文件图标由「单一 FileText」升级为**按文件类型派生图标 + 配色**（IDE 文件树同款识别体系，用户拍板按按方式做；目录仍单色不染色）——新增 `src/renderer/src/components/workspace/fileIcons.tsx` 的 `FileIcon` 组件（FileTree 文件节点 `<FileText>` → `<FileIcon name={n.name} />`）：**① 形状 = lucide-react `File*` 系列**（项目已依赖、零体积增长）：ts/tsx→FileCode2、js/java/rs/html/css→FileCode、json→FileJson、md/README/AGENTS→FileText、png/svg→FileImage、mp4→FileVideo、mp3→FileAudio、zip/7z→FileArchive、csv/xlsx→FileSpreadsheet、sh/bat→FileTerminal、yml→Braces、toml→Hash、.env/pem→FileLock/FileKey、锁/二进制→FileLock、sqlite→Database、Dockerfile→Box 等 30+ 种；未命中扩展名兜底 FileText · **② 三级查表**（精确语义文件名 package.json/tsconfig*.json/vite.config.ts/tailwind.config.js/electron-builder.yml/.gitignore/.gitattributes/LICENSE/CHANGELOG/README/AGENTS/Dockerfile/.dockerignore/.env 等 ~50 个 → 扩展名 ~100 个 → 兜底）· **③ 配色限定主题语义色板五档**（accent 金 / ok 绿 / err 红 / ink-soft / ink-faint）——**只用浅深两模式都由 CSS 变量定义的档位**（浅色 `:root` 未定义 `--warn`/`--info` 故不用这两档），颜色自动随 `data-mode` 切换与皮肤完全一致，不引入独立硬编码十六进制 · 文件树 active 时叠加 `text-accent` 高亮覆盖。改动局限 workspace 模块（1 新文件 + FileTree 改 3 行），未引第三方图标集不涨打包体积。
>
>
> 🆕 **2026-08-12 追加（输入框文件/文件夹胶囊数据通道一致性 + 切会话/回退/队列回填恢复保真，详见 §4.4）**：修复「贴了文件/文件夹魔法贴后切对话再切回、或切引擎，输入框出现幽灵路径文本 `name(path)` + 胶囊双重显示」（= 功能设计收口，非纯代码 bug）——根因是 `ChipInput.emit()` 用 `serialize(el, true)` 把胶囊序列化文本混进了 `text` state：草稿保存 `drafts[sid]` 存的就是含 `pnpm-workspace.yaml(D:\...\pnpm-workspace.yaml)` 的字符串，切会话回来 `value` 含该文本 → `useEffect([value])` 把它当纯文本写进 DOM，同时 `restoredFileChips` 又插回胶囊 DOM → 双重显示。现打通数据通道分离：**① 通道分离（设计约束落地）**——`emit()` 改 `serialize(el, false)`：`onChange` 的 value 恒为**排除胶囊文本**的纯正文，文件/文件夹胶囊经 `onFileChipsChange` 独立通道进 attachments，value 永不混入 `name(path)`（草稿保存/回填天然干净）；`useEffect([value])` 比较口径同步改 `serialize(el, false)` 同口径不误触发重写。**② 发送取完整序列化**——新增 `ChipInputHandle.getSerializedText()`（`serialize(el, true)` 含 `name(path)`），Composer `send()` 以它作 msg.text，UserBubble 仍按 `name(path)` 解析回行内 chip，发送语义不变。**③ 回退/队列回填剥离冗余标记**——`restorePaths` 会重插胶囊 DOM，故新增 `stripChipRefs()`：从 undoDraft.text（提问级回退回填）与队列项 item.text（队列编辑回填）里**精确移除**已知附件路径对应的 `name(path)` 标记（含尾部 nbsp→空格），避免与重插胶囊双重显示；`IMAGE_RE` 图片路径跳过（缩略图不走 DOM chip）。**④ 文件夹/文件图标保真**——`DraftAttachment` 增 `dir?` 字段，`syncFileChips` / `restoredFileChips`（草稿恢复重插）/ `insertFileChips`（文件树拖入 `onDrop`）全链保留 dir → 切会话/切引擎后**文件夹胶囊图标不退化显 `</>`**（此前 DraftAttachment 无 dir，文件夹与文件统一显示 `</>`，属数据模型设计遗漏）。
>
> 🆕 **2026-08-12 追加（编辑态 CodeMirror 查找/替换面板主题一致化 + VS Code 风格浮动重构，详见 §4.7）**：文件编辑器（CodeMirror）Ctrl+F / Ctrl+H 查找替换面板由 CM 默认样式改为**全主题化 VS Code 风格浮动小部件**（自绘 `cmFindPanel.ts` 的 `vsFindSearch()` = `search({ top:true, createPanel })` 替换默认面板）——两类「设计遗漏收口」：**① 主题一致化**（CM 内置搜索面板控件走自带 light 主题固定浅蓝色、CSS 变量约束不到、与暗色主题违和，用户 QA「按钮没匹配主题色」）；**② 对齐**（checkBox/toggle 与旁边按钮纵向不在同一中线，行容器 flex 居中修复）。现面板浮于编辑器右上角：accent 描边输入框内嵌 Aa/ab/.* 三态切换 + 匹配计数（N of M / No results）+ ↑↓/× + chevron 展开/折叠替换行 + 替换/全部替换——全控件吃 `--bg-input/--line/--accent/--accent-soft/--ink-*` 主题 token 深浅自适应、行内 flex 中线对齐；无匹配时输入框转 err 红边 + 计数「No results」。
>
> 🆕 **2026-08-12 追加（侧栏行对齐约定：对话文字对齐组头标题 + 分支箭头对齐文件夹图标，详见 §4.1）**：workspace/project 组内会话行与组头的对齐从「组头右侧缩进一层」收拢为**列锚线同列**——① 对话标题文字与所属 project/workspace 组头标题文字**左侧同列（39px 锚线）**：此前 `depthOffset={1}` 使组内根会话多缩进 8px（chevron 落 24px、文字落 48px，比文件夹图标 16px / 组头标题 39px 各偏右 8~9px，视觉像缺一级错位）；现 WorkspaceGroup/ProjectGroup 渲染嵌套会话 `depthOffset` 改 `0`（组内根会话 `depth=0` → 行内 paddingLeft `8+0×8=8px`，加 nav `px-2` 8px 共 **16px** = 文件夹图标左缘）。② 分支展开/折叠小箭头（chevron）与组头**文件夹图标左缘同列（16px 锚线）**；折叠箭头/占位槽宽度由 `w-4`（16px）收窄为 **`w-[15px]`＝文件夹图标宽**，使「图标位 → 文字位 16+15+8=39px」位移与组头完全一致（图标 15px + gap-2），像素级同列。③ 组内「展开更多/收起」按钮 `paddingLeft` 40→32 同步对齐新文字列。④ 非根分支仍逐级 +8px 缩进、独立 Chats 组根会话（depth=0）不受影响。
>
> 🆕 **2026-08-12 追加（内嵌终端多行 URL 链接续接 —— 原「终端 URL 可点击」设计遗漏收口，详见 §4.7）**：终端输出 URL 链接由 xterm 自带 `WebLinksAddon` 换为自定义 `TerminalLinkProvider`（`src/renderer/src/components/terminalLinks.ts`，经 `term.registerLinkProvider` 接入；移除 `@xterm/addon-web-links` 依赖）——**① 保留视觉折行（isWrapped）拼接**；**② 补齐硬换行断行 URL 续接**（根因 = 原 addon 只在「同一逻辑行」内匹配 URL，引擎/CLI 或用户粘贴把长 URL 硬断成两行时只高亮/打开换行前第一段、第二段被吞；本地真实 xterm 复现确认）；现命中逻辑行行尾才尝试跨**硬换行**续接后续逻辑行首个无空白 token，可跨最多 4 个后续逻辑行、拼接长度上限 2048；续接走保守规则 `shouldJoinUrlContinuation`（续行以 `?`/`&`/`=`/`%` 等 URL 特征字符开头直接拼；上一段以 `/`/`-`/`_`/`=` 等结尾且续行够长够 URL 味才拼；新起的 http(s)、行首空白、孤立短横线、普通英文单词都不拼——宁可不拼也不能把两句话拼成错 URL）· **③ 点击续行本身也命中完整链接**（hover 向回看 2 个逻辑行 `MAX_PREV_LINES`）· 交互沿用 hover 下划线高亮 + 点击 `window.open` → 主进程 `shell.openExternal` 交系统浏览器，仅放行 http/https 与主进程外链规则一致。新增 `terminalLinks.test.ts` 15 例覆盖视觉折行拼接 / 硬换行续接 / 拒绝误拼。
>
> 🆕 **2026-08-12 追加（回合结束未终态工具卡收敛口径 —— 正常收尾不误标取消，设计遗漏补齐，详见 §4.3）**：`turn.ended` 兜底原先**无条件**把回合结束时仍 `in_progress/pending` 的工具卡翻成 `canceled`，把「正常收尾但异步子代理父卡仍挂着」误标成取消（评审日志滚动展示会话实测：omp 分离子代理在 ACP 面只发 in_progress 进度、从不发终态，真实结果由模型后续 wait/read 工具取回——该会话 `Wait for scout longer` 拿到 `status="completed"` 的 `<task-result>`，父卡实际已完成却被标 Canceled）。现收敛口径改为 **回合确为中断终止才标取消** —— `turnAborted` = 用户点过停止（`stopRequested.has`）或 `stopReason` 非 `end_turn`/`background`（黑名单口径，覆盖 antigravity `failed/usageLimited/blocked`、opencode `cancelled/error`、codex `cancelled/interrupted` 等全部值域，比白名单稳）；正常收尾时：**task 类卡收敛为 completed（Done）**（`isTaskLikeToolCall`：`toolName==='task'` / `toolKind==='task'` / 卡内带 `content.progress`，判定口径与 `MessageItem.isTaskTool` 一致，覆盖 omp task、kimi KAP / codex 的 subagent 子代理卡），**其余普通卡保留原状态**不猜终态。中断/异常终止语义全引擎不变（用户停止/报错/引擎取消仍照旧标 Canceled）；claude/opencode/antigravity 无异步子代理卡零影响；codex/kimi 后台子代理父卡同获修正。改动全在渲染层 `src/renderer/src/store/chatStore.ts`（`foldMessage` stamp 增 `aborted` 字段 + `turn.ended` 兜底分支 + `isTaskLikeToolCall` 判定），无主进程/引擎侧改动。存量已持久化的错误 Canceled 卡不回改，新回合按新口径收敛。
>
> 🆕 **2026-08-12 追加（会话固定 Pin chat —— 侧栏置顶分组 + 标题栏菜单入口，详见 §4.1）**：仿 codex 桌面版为会话加「固定」能力（此前设计只预留了 `SessionMeta.pinned` 字段从未接线，本次补全落地）——**① 入口**：标题栏 ⋯ 菜单新增「固定对话 / Pin chat」（Pin 图标），会话已固定时该项变「取消固定 / Unpin chat」（PinOff），点击即切换；**② 侧栏置顶分组**：新增「固定对话 / Pinned」组、排在 Workspaces 之前（组头可折叠），固定会话从原分组（workspace/project/chat）**移出**、只在此显示（归类而非复制，不在两处重复出现），无固定会话时整组不渲染不占位；组内顺序跟随 visible 入参排序（applyFilter 后的 updatedAt 降序）；**③ 行悬浮操作**：固定组会话行悬浮时右侧浮现**取消固定（PinOff）+ 归档**两钮（与普通行悬浮的归档钮并存）；**④ 数据层**：主进程 `SessionManager.setPinned()`（改态 + touch + persist + `session.meta` patch 广播，与 setArchived 同构，不碰引擎进程/消息数据）、IPC 通道 `session:set-pinned`（`IPC.sessionSetPinned` 枚举 / handler / preload 三处接线）、`chatStore.pinSession(id, pinned)`（调 IPC + 本地 optimistically set meta）、i18n `pinChat`/`unpinChat`/`pinnedChats`（zh 固定对话/取消固定 / en Pin chat/Unpin chat/Pinned）；**⑤ 单测** `Sidebar.grouping.test.tsx` 4 例（pinned 收纳进组并从原分组剔除 / 无 pinned 时组空且原分组不受影响 / pinned 的 work 会话不给 Project 组撑常驻 / pinned 会话仍在原项目下时项目常驻时间戳推导不受影响），`groupSessions` 为此导出供测。
>
> 🆕 **2026-08-12 追加（编辑态 CodeMirror 行号 gutter 三合一渲染修复 + git 行级变更标记去行背景，详见 §4.7）**：**① 编辑态行号 gutter 由 `LineGutterMarker` 每行统一渲染「行号 + 14px 图标槽」**——此前只有 diff/可折叠行注入含 toDOM 的 marker，而 CM6 机制下命中自定义 toDOM marker 的行不再画默认 NumberMarker 行号 → 这些行缺行号、fold 图标被 flex-end 挤到行号位（用户看到「折叠按钮跑到行号里」）；且原 marker 从未设 `elementClass`，`cm-diff-gutter-*` 色条从未生效。现每行注入：可折叠行图标槽内 chevron、不可折叠空槽占位保证列宽恒定；diff 色条经 `elementClass`（inset box-shadow 画色条不占布局）挂 gutterElement 生效；行号列 padding `0 8px` + tabular-nums + 14px 图标槽与预览态 NumberedSource `px-2 + w-3.5` 完全一致 → 切换编辑/预览行号列宽度恒定不跳动。**② git 行级变更标记去掉行背景（用户两次拍板）**：编辑态 A/M/D 行不再加整行淡背景（`cm-diff-line-add/mod` 行背景装饰移除，`deco` RangeSet 恒空保留接口），未选中时行无背景色、变更识别全靠左侧 gutter 色条（A 绿 / M 琥珀 / D 红，编辑态与预览态一致）。
>
> 🆕 **2026-08-12 追加（会话内绑定定时任务 + 多时间点 + 对话页徽标/入口 + fork·切引擎迁移确认，详见 §4.9）**：本对话把定时任务从「独立无头任务」升级为可绑定对话的完整体系 —— **① 绑定对话任务**（`CronTask.sessionId`）：触发时在该对话里继续 prompt（沿用其引擎/模型/思考/工作目录、上下文延续，任务自身 engine/modelId/effort/workspaceId 字段被忽略）；无 sessionId = 独立任务每次新建 ⏰ 前缀无头会话；**会话忙碌**（starting/running/awaiting）跳过该次触发（只记 lastRunAt、不算失败、不通知）；**删除会话主进程级联清理其绑定任务**（`cron.deleteBySession` 于 IPC sessionDelete handler，防孤儿），绑定会话已删时运行兜底降级为独立任务。 **② 多时间点**（`CronTask.crons: string[]`，任一命中即触发一次；`cron` 字段保留为首条镜像兼容旧数据）：可视化 CronBuilder（预设模板 + 多条时间点 chips 同模板去重合并 / 点击 chip 文字改时间 / × 删除；原生编辑多行逐行校验）+ **主题化 TimePicker**（替代无法主题化的 OS `<input type=time>` 弹层：时/分双列滚动 + 实时预览 + 保存）；save 归一化 crons 逐条校验（空列表报「至少需要配置一个时间点」）；`nextRunAtAny` 取最早下次运行。 **③ 对话页入口**：标题右侧定时任务徽标（CalendarClock + 等宽数量，hover 看数量与最近触发时刻，仅绑定任务>0 时显示，点击开本会话列表）；⋯ 菜单「添加定时任务」（`openCronForSession`：新建表单预填绑定该对话并**锁定引擎/模型/思考/运行位置四段**「只配计划」，顶部绑定信息卡）+「查看本会话定时任务」（`openCronListForSession`：列表按会话过滤、无任务也弹窗空态告知、可「显示全部任务」）；新建态 Esc/X 直接关面板（不残留列表弹窗），编辑既有 Esc 保留草稿回列表。 **④ fork/切引擎迁移确认**（`CronMigrateDialog`）：普通 fork（`forkSession`）与有历史的会话切引擎（`forkToEngine` 产生新分支 `!inPlace`）时源对话有绑定任务 → 弹「移动到新对话（改绑，始终一份）/ 复制到新对话（另存一份，提示双份触发）/ 不迁移（默认）」三选确认框，**20 秒倒计时自动采用默认（不迁移）**，Esc/背景同默认；原地换引擎（空会话同 id）任务自动跟随不弹；复制迁移置空 id 由主进程生成新 id 并**另建附件副本**。 **⑤ 附件持久化归属**（`materializeAttachments`/`isOwnManagedAttachment`）：仅任务**自有**托管目录幂等复用，其它任务托管目录下的路径当普通数据源重拷；保证复制迁移后的任务附件独立，原任务删除（连带清其附件目录）不拖走副本。
>
> 🆕 **2026-08-12 追加（AI 初审评审过程实时预览，设计遗漏补齐，详见 §4.20）**：「AI 初审评审中…」等待态增加 3 行最大行高的滚动预览区，实时播放 preJudge 会话最新 streaming 输出（原 UI 只渲染静态 BrandHero + 文案，完全没读取已可用的 streaming 数据——设计遗漏）；数据源复用已有管道（`chatStore.ui[preJudgeSessionId].messages`），无新 IPC/事件通道。
>
> 🆕 **2026-08-12 追加（文件树 git 目录级变更指示 + 嵌套 untracked 全量采集，详见 §4.7）**：文件树由「仅叶文件挂字母徽标」升级为**整个变更树可视化**——**① 目录含变更圆点**（`dirsWithChanges`：按 git 叶文件绝对路径做**前缀汇总**出所有含变更后代的祖先目录，目录行右侧 `bg-warn` 小圆点 + `treeDirHasChanges` aria-label；子节点未展开/未加载也照常显——VS Code/IDE「不展开就知道名下有无变更」的体验）· **② 名称按状态染色**（`nameColor` 派生：active 用 text-ink；文件按 GIT_COLORS 状态色 M→warn / A,U→ok / D→err / R→info；目录按子变更暖色 `text-warn/85` 略降饱和不硬撞 warn；文字色从按钮 className 摘除改由内部 span 接管，否则按钮态类（text-ink/text-ink-soft）会压扁状态色）· **③ 多根分组头同享**（多根项目根目录 header 同样 text-warn/85 + 圆点，与递归节点同一 key 空间不重复汇总）· **④ 修复嵌套 untracked 折叠采集缺陷（= 功能设计遗漏收口）**：`git status --porcelain` 默认 `--untracked-files=normal` 会把整棵未跟踪子目录折叠成**一条** `?? dir/`（丢光下面所有叶子路径）——新建目录里的新文件（如 packages/sentry-upload/cli.ts / upload.ts）进不了 git map，前缀汇总拿不到叶子 key，目录不亮圆点、文件挂不上 U 徽标；现 `fsService.gitStatus` 改 `git status --porcelain -z -uall` 一次把每个 untracked 叶文件都报出，`.gitignore` 已把 node_modules/build 等大目录挡掉无需担心性能，渲染层前缀汇总自动点亮新目录并与 IDE 行为对齐。
>
> 🆕 **2026-08-12 追加（活动窗折叠态「底部可见行=最新条目」+ 思考行 Thinking/Thought 区分，详见 §4.3）**：定高活动窗 ActivityWindow 两处设计遗漏补齐 — **① 折叠态只 render 末尾视窗能放下的最后 N 条**（`visibleTail = tail.slice(-windowRows)`，windowRows = min(tail.length, 3)）：此前对全 tail（slice(-8)）render 再靠 `overflow:hidden` 裁顶，`justify-end` 把整列钉底后留在 60px 视窗里的「底部第 3 行」是 `tail[len-3]` 而非真正最新——用户点这个看似「最底」的 Thinking 展开后，更新的 vitest/build 行会从下方冒出来，体感「折叠态最新状态不对，不是最后一行 tool_call」；现折叠态底部行严格 = `tail[tail.length-1]` = 真正最新，展开态（openInTail）回落 render 全 tail + 解除定高/遮罩让内联正文落地，顶渐隐遮罩触发条件同步改为「折叠态 + tail.length > windowRows」；**② 活动窗思考行状态区分**（`CompactRow` thinking 分支此前硬编码 "Thinking"、只切样式不切文字，堆叠多条 thinking 时已结束那条仍长「Thinking」与底部进行中那行撞号）：流式中 = "Thinking"（shimmer + accent 呼吸刻度），落幕 = **"Thought for Xs"**（对齐 codex 桌面版，静态灰 + 灰刻度；无 durationMs 的历史数据退回单 "Thought"），与工具行 Running/Ran 同构；时长复用 `fmtElapsed`，并后续优化 **<10s 显一位小数**（0.5s，取整会把 <500ms 显示成 0s、快速思考误导成「Thought for 0s」）。
>
> 🆕 **2026-08-12 追加（DotMenu 二段确认执行后菜单保持打开，详见 §4.1）**：workspace/project 组头 ⋯ 菜单里「归档全部对话」「移除当前项目」等带确认态（confirmLabel）的项，**确认（再点）执行后下拉菜单不再自己收起**——旧逻辑确认执行会先 `close()` 收起整个菜单，想接着点菜单里其他项（如「用外部程序打开」）得重新展开；现确认执行仅**复位确认态**（黄色对勾「再点一次确认归档」复位回正常态，配合归档后该项自动置灰），菜单保持打开可继续点其他项；改动落在 DotMenu 通用层（ChatView 标题共用菜单一并受益），非确认项仍是执行即关菜单，「移开鼠标/关菜单/Esc 复位」等确认态语义不变。
>
> 🆕 **2026-08-12 追加（codex-server SSE 转发事件级摘要日志，排查上游流重复用，详见 §4.12）**：内嵌 ai-server 的 Chat↔Responses 转换器 `ChatSseToResponsesSse` 新增**可选事件级摘要日志回调**（`logEvent` opt，只记摘要不记正文：每 chunk 记 `seq/len/contentLen/reasoningLen/toolCalls` + 内容 **sha1 短哈希**，流末 `[DONE]` 另记一条）——仅 DeepSeekV4 转发路径启用（`writeLog` scope info `[DeepSeekV4] SSE 事件摘要`）。用于定位「正文内容重复、reasoning 不重复」类仅出现在流中的问题：重演时对照 hash 序列即可一锤定音重复源（上游网关已重复 / 本转换器重复 / codex CLI 接收累加重复）。顺带修复该转换器**首 chunk 丢正文实现缺陷**（旧逻辑首 chunk 仅发 response.created/in_progress 就 return、携带的 content/reasoning/tool_calls 全丢；现初始化事件照发、delta 照常消费，首 chunk 无 choices 的 usage 块也能正常初始化）。⚠ 改动落在**独立运行版 `D:\demo\ai-server\codex-server.js`**，与项目 `resources/ai-server/codex-server.js` 资源版仍有 diff（`AiServerHost` 实际从 resources 版复制到 userData 运行，运行中如用资源版则该功能未生效），两版待同步。
>
> 🆕 **2026-08-12 追加（满窗超窗防护补齐 — 长切短立即提示 + busy 满窗确认 + 排队先清窗后补发，详见 §4.4 / §4.5）**：三个此前「设计遗漏」导致的超窗上下文静默路径一并补齐——**① 切换动作即提示（`syncUsageContextWindow` 增强）**：长→短模型切换后若 `used` 超出新模型窗口，立即在对话区插系统提示「⚠ 当前上下文占用 X 已超过新模型窗口 Y，建议先压缩」（目录已知新窗口且 usage 已存在才生效，短→长/未超不提示，幂等不重复插）；自动降切路径 `tryContextFallback` 传 `notify:false` 避免与其降切公告重复。**② 满窗发送确认覆盖 busy**（Composer `CtxFullDialog` 去 `!busy` 条件）：占用 100%（used/size≥1）时运行中发送同样弹「上下文已满」确认框，不再静默绕过直接入队——压缩按钮隐藏、改显「任务进行中，暂时无法压缩」（复用 `compactBusy`），保留「仍然发送」（= 入队）与「取消」。**③ 排队消息回合结束先清窗再补发**（`turn.ended` 队列分支）：有排队 + 占用 ≥ `autoCompactRatio` 时不再直接派发（会把超窗上下文打给引擎、codex 等直接报 context 超长），改为先同步热切降切，新窗口仍装不下再发起压缩、队列保留——压缩回合（各引擎 compact 均带 `backgroundKind:'compact'`）结束后由 background 分支自动补发排队消息；与无队列自动压缩路径共用 `autoCompactGuard` 3 回合冷却与赛马角色不压缩豁免；压缩失败不再静默——对话区提示「上下文已满且自动压缩失败，排队消息未发送」，队列保留可手动压缩后重试；两处重复的队列派发抽为 `dispatchNextQueued` 复用。`syncUsageContextWindow` 导出供单测覆盖（`chatStore.contextWindow.test` 由 6 例增至 11 例：长→短收缩+超窗提示 / 短→长增长不提示 / 重复调用不重复提示 / `notify:false` 静默 / 目录未知保持原值）。
>
> 🆕 **2026-08-12 追加（提问卡可收起 + 底部待批复条常驻，详见 §4.3）**：ask_user 提问卡补齐「先收起 → 看完正文 → 再展开作答」路径（**原设计遗漏收口**——此前提问卡要么整卡展开挡住 AI 正文、要么只能 X 取消整单提问，缺「先最小化再看完再答」；授权卡早有「稍后决定」，提问卡本次对齐）· **提问到达仍默认展开**（用户拍板保持原样，按需自己折叠）· 卡片头部新增「收起」按钮（▼ ChevronDown，tooltip `decideLaterHint`）——收起不答复引擎、回合保持等待、可反复收起/展开；真正取消仍走卡片右上 X（`dismissQuestion`）· **底部待批复条升级为常驻选项卡**：会话存在被收起的待处理卡（授权与提问共用 `snoozedDecisions` 内存态）即常驻显示，且与上方同存的展开卡**同列渲染不被顶掉**（修复旧实现「有收起卡即提前 return」把同时存在的展开卡踢出的丢卡问题——条与卡可并存）；条 = 类型图标（提问 ❓ / 授权 🔑）+ 摘要文本（多条追加 `· +N` 计数）+ 右侧按钮——单个提问卡显示「回答」（i18n `resumeQuestion`）、其余显示「继续批复」（`resumeApproval`），点击条或按钮经 `resumeDecisions` 一次恢复全部收起卡展开作答 · **Esc 语义统一**：Esc 对提问卡由「取消提问」改为「收起」（与授权卡一致、误按不丢提问；真正取消仍走卡 X），数字键仍只对当前展开卡直接作答 · `snoozedDecisions` 纯内存（ephemeral），刷新/重启后已收起提问重新展开显示（避免重启漏答，刻意）。
>
> 🆕 **2026-08-12 追加（侧栏交互动效批补：搜索面板切换 + 下拉浮层开合动画，详见 §4.1）**：搜索面板 ↔ 会话列表由`? :`**硬切**改为 **absolute 叠层交叉切换动画**——进入面板立即上屏（pane-in 淡入 + 轻上浮 6px，200ms ease-out），离开面板保留 200ms 播放收场动画（pane-out 淡出 + 轻下沉，`pointer-events-none`）后才卸载（卸载时机由 `SWAP_MS` 定时器发送），双向切换都有过渡；不改变布局高度/不挤压底部功能区（两面板 `absolute inset-0` 同高叠层），首帧挂载不发入场动画避免侧栏 peek 每次重放；实现 = Sidebar 内 `usePaneSwap` 状态机（`panel`/`leaving` 双门控，快速往返以最新方向收场）· **下拉/浮层统一弹出收起动画**——齿轮菜单（左下角语言/主题）、SESSIONS 行排序筛选菜单（FilterMenu）、Workspace/Project ⋯ 管理菜单（DotMenu，含 ChatView 标题共用）由硬显隐改为 **pop 弹出/收起**：弹出 scale .96→1 + 轻上浮淡入（pop-in 160ms ease-out），收起反向播放（pop-out 160ms ease-in forwards）+ 收场期间 `pointer-events-none`（遮罩跟随 overlay-in/out 淡入淡出，收场期间点不到底下退出的层）· 共享 hook `src/renderer/src/hooks/useMenuAnimation.ts`（`menuOpen`/`leaving` 门控，open 立即上屏、false 保留渲染播完离场再卸载，缺省与 CSS duration 同步）；keyframes 在 `styles/index.css`（pane-* / pop-* / overlay-fade），时长常量两处同步（SWAP_MS=200 / MENU_SWAP_MS=160）。
>
> 🆕 **2026-08-12 追加（桌面萌宠 Desktop Pet，详见 §4.28）**：主窗**最小化或失焦**（点窗口外空白、被外侧程序顶到后面）时桌面浮现透明无边框萌宠（100×96，播放 f1~f4 帧动画）· **① 显示模式三态** `settings.pet`（overlay 置顶 / desktop 仅桌面被遮挡 / off 关闭）——设置→工具→**桌面萌宠子页**（PawPrint）分段控件，改动即时生效（`settingsSet` → `pet.applyMode()`；off 时 `show()` 直接返回不创建不显示）· **② 点击恢复主窗**（跳帧 f4 后 pet:click → restore+show+focus 并隐藏自身，`clicked=false` 复位待机循环不残留状态）· **③ 按住拖动换位**（pet.html 指针捕获，位移 >4px 判拖动、否则算点击；主进程 `screen.getCursorScreenPoint` 16ms 轮询跟随、拖出窗外不断；松手 moved=true 才吸附回所在显示器工作区（贴边 8px 防拖丢）并落盘 `settings.petPos`，下次同位出现；纯点击不吸附不落盘）· **④ 自包含子系统** `resources/slotbot/`（pet.html + pet-preload.cjs + f1~f4 帧图，不经渲染层构建，dev 直读仓库、打包 extraResources 落 resourcesPath）· IPC 三通道（pet:click / pet:drag-start / pet:drag-end）只接受萌宠窗自身 webContents 防主渲染误触发 · hover 萌宠「动一下」独立 CSS wiggle keyframes（transform 独立于 JS 切帧不冲突）。
>
> 🆕 **2026-08-12 追加（Plan 计划卡「按此计划实施」按钮收入卡内 + 主按钮视觉强化 + 折叠态入条，详见 §4.3）**：计划文档卡底部的实施按钮从「悬浮在卡片外」改为**收进卡片内部底部**——分隔线（border-t）+ 右对齐，视觉上成为卡片的一部分，「计划 → 实施」一体更直观（点击 `stopPropagation` 不触发卡片展开预览，防误触）；按钮由深灰文字感样式升级为**强调色主按钮**（bg-accent 白字 + Play 图标 + 阴影 + hover 透明度变化，与右侧预览面板主按钮同款）；预览收起态（单行小条）按钮也**收进小条内**（Plan 文字与收缩按钮之间，不再悬在条下方），且收起小条时若右侧 dock 正停在「计划预览」tab 则 dock 一并合拢（预览面板系自动弹出，避免收起卡片后残留空转预览）；流式生成未完成 / 赛马角色会话（实施走定稿→Builder 链路）仍隐藏；点击依旧退出 Plan 模式并向会话发送实施指令（i18n `planImplement` / `planImplementPrompt`）；右侧预览面板大按钮本就在面板内未动。
>
> 🆕 **2026-08-12 追加（应用内通知中心 —— 通知永不丢 + toast 点击路由回会话，详见 §4.27）**：**① 主进程 NotificationCenter 单例**（`src/main/notify/`）——taskComplete / question / error / goal / cron 事件经统一出口 `notifyWithSession(opts)`（`src/main/notify.ts`，带 `kind`）**先落库 `userData/notifications.json`（上限 200 条、超出丢最旧）再全量推送渲染层**（`IPC.notificationCenterPush`），无论聚焦与否通知都不丢；**OS toast 只在窗口失焦时弹**（`focusedAtCreate` 判定——聚焦期由渲染层 `NotificationBanner` 浮出气泡，双轨不重复打扰）；toast 补 **icon**（打包 `resourcesPath/icon.png` / dev `resources/icon.png`）· **② toast 点击路由回会话**（根因修复：dev 模式从不创建开始菜单快捷方式、点 toast 无反应 = 系统设计遗漏）：`ToastRegistrar.ts` + C# 侧车 `resources/notify-sidecar/ToastRegistrar.cs`（csc.exe 首发编译、指纹未变跳过、exe 落 `userData/notify-sidecar/`）每次启动幂等写带 **AUMID `com.cyberslots.desktop`** 的开始菜单 `CyberSlots.lnk`（已一致则跳过不碰盘，图标必须 .ico 防任务栏空白）；点击 toast → `focusMainWindow()` + `IPC.sessionActivate` 推渲染层 → `activateSessionFromNotification` 定位该会话（会话非当前激活态也能切过去）· **③ 渲染层呈现**：标题栏**铃铛** `NotificationCenterButton`（未读红点角标 + 下拉面板列全部条目、全部已读/清空已读、点击条目置已读并定位会话）/ **聚焦期气泡** `NotificationBanner`（右下角 4.5s 自动消失、点击定位会话，品牌色 kind 左侧竖条 + 分类标签，纯 opacity 淡入不用 scale 防 GPU 合成层小字发糊——历史字号过小/缩放入场发糊两次修复）；`notificationStore` 按 `focusedAtCreate && 新 id` 识别聚焦期新增弹气泡。统一出口下 goal 与 cron 各有独立 kind。
>
> 🆕 **2026-08-12 追加（侧栏 + 总控台 + 标题栏像素级对齐 QA 批，详见 §4.1 / §4.18）**：侧栏三列锚线统一（图标列墨迹左缘 16px、文字列 16px、右侧按钮列 8/34px 两组）——新会话「+」左移按钮 `pl-[7px]` 对齐下方 Folder 图标列且加号左右等距（左 1 边框+7 内距 = 右 gap-2），标题栏「赛博老虎机」↔「新对话」文字纵向对齐（App.tsx BrandMark `26→20px` + `-ml-[2px]` + `gap-2→gap-1`：BrandMark 墨迹仍落 ~17px 图标列，文字左缘 = `16−2+20+4` = 38px = 新会话按钮文字 `8+1+7+14+8` = 38px，20px 仍为完整线稿形态），SESSIONS 行 `pl-4 pr-2` + 搜索/筛选组 `gap-1` 使筛选↔总控台（均 8px）、搜索↔新会话（均 34px）分别纵向对齐，归档钮容器右缘同 8px；总控台泳道头与卡内引擎位逐像素对齐——`BoardColumn` 头部 `pl-[14px]` 使泳道类别图标对齐卡内 EngineIcon（二者均 14px from 列 content 边缘）、`gap-1.5→gap-2` 使泳道类别文字与卡内标题同列（均 35px）。纯视觉对齐（QA 截图实测 + 像素计算核对），无引擎侧/数据侧改动。
>
> 🆕 **2026-08-12 追加（设置页信息架构重组：权限排序 / 工具类别拆分 / 存储挪位 / 标题生成入工具，详见 §4.10）**：
> **① 权限页重排**——「默认模式」（Agent / Plan，`settings.defaultPlanMode`）置于「默认权限模式」（`defaultPermissionMode`）之上，其后依次为工作区信任、敏感目录权限表（fsGuard）。
> **② 工具类别拆分（对照引擎分组）**——原设置「工具」单页过长，拆为分组结构：组标题「工具」本身可点 = **工具总览索引页**（各子页卡片式入口：图标 + 名称 + 一行提示 + 右箭头，`ToolsOverviewPane`），下挂 **6 个子页**：浏览器 / 桌面控制（browser use + computer use 总开关、浏览器实例、navigate 白名单、引擎挂载矩阵）、桌面萌宠（`settings.pet`）、视觉 MCP（Vision Bridge）、MCP 服务器（注册表 + 投影）、技能（托管 + 投影）、**标题生成**（`settings.titleGen`，自通用页迁入）；导航子项各带独占图标（Monitor / PawPrint / Eye / Plug / Wand2 / Sparkles，`TOOL_CATEGORIES` 单表驱动子页 id+标签+hint），页面 h1 与菜单滑动高亮胶囊对子项同样生效。
> **③ 存储挪位**——「存储」类别（数据目录 `dataDirGet/Set` + 程序日志成对收纳）从引擎分组之前移到**关于之上**（导航末位），与数据目录/日志紧密的收纳语义不变。
> **④ 通用页净身**——自动生成会话标题（titleGen：program / AI 两态 + AI 态下 baseUrl / apiKey / model 三输入）整体移入工具分组独立子页（`TitleGenSection`），通用页不再承载该项。
>
> 🆕 **2026-08-12 追加（普通会话「被打断」管理 + 排队队列持久化，详见 §4.18 / §4.5）**：**① 普通会话被打断标记与总控台分区块**——会话在重启前仍 running/awaiting/starting（本次运行被打断）时，`loadPersistedMetas` 置 `status:'closed'` + 未读 + **`interrupted:{ at }`** 标记；总控台「等你处理」列内部拆出**「被打断」分区块**（琥珀小标题 + 计数徽标，inbox 只留等待权限/出错），卡片显示琥珀点「被打断」状态 + 一行「进行到哪一步」（最新活动，重启后从水合历史兜底取最近一次工具调用/回答/提问）；卡片底部**「继续处理」按钮**（i18n `mcInterruptedResume[Prompt]`，点击直接 `sendPromptTo` 发送「继续处理中断的任务，从上次中断处接着完成。」续跑消息、留在总控台不切会话，主进程 `prompt()` 顶部清标记并回推 `session.meta` patch → 卡片自动移入「进行中」列；发送失败静默留原区可重试）；侧栏 `RowIndicator` 对 interrupted 加**琥珀点**（优先于「已完成未看」蓝点）；键盘流把 interrupted 卡排在决策赛马之后、inbox 之前。
> **② 排队队列持久化（不丢排队内容）**——队列（`chatStore.queues`）原来是渲染层纯内存态，应用关闭/闪退即丢；现补**独立落盘通道**：主进程 `outbox.ts` 原子写 `userData/outbox.json`（tmp+rename，单会话上限 200 条防撑爆，损坏文件丢弃恢复不阻塞启动）+ `outboxLoad/outboxSave` 两个 IPC；`QueuedMessage` 上移为共享类型（`src/shared/types.ts`，preload/main/渲染层三端共用，chatStore 保留 re-export，Composer 旧 import 不用改）；`chatStore.init` 并行读回塞回 `queues`，**恢复时清 `steering` 标记**（重启后引擎进程已死不会有 user.echo 回显，留着会永久卡「引导中」），主进程加载时校验附件绝对路径不存在则丢弃只留文本；所有队列变更点（`enqueueTo`/`removeQueued`/`moveQueued`/`steerQueued`、自动派发移除、user.echo 确认回显移除、删除会话清队列）300ms 防抖落盘 + `beforeunload` 兜底 flush；派发语义不变——重启后会话是 closed，恢复的队列不自发外发，进会话发消息后由回合结束自动派发链路按序补发，与「被打断」分区正好衔接。
> 🆕 **2026-08-12 追加（opencode POST 通道失败兼容降级，详见 §4.14）**：opencode 双通道架构里 POST message 只是错误通道、**SSE `session.idle` 才是回合成败唯一真源**；第三方中转网关（gateway 等 reverse proxy）约 5 分钟掐断 POST 长连接（`fetch failed`/ECONNRESET）而 SSE 仍存活——旧实现把它误判为回合失败（提前 `finishTurn('error')` → chatStore 按 `stopReason==='error'` 吞排队消息 + 中止图标变灰；实测两次误报回合精确撞 5 分钟线）。现 `reportTurnChannelFailure` 改为**循环活性监听**：POST 失败后宽限 + 观察 SSE 是否持续有事件（`lastSseEventAt`），有则静默放行等 SSE idle 正常收尾、排队消息照常补发；仅 SSE 连续 5×2s 观察窗无事件（真断连）才判 error 收尾；`errMsg` 递归展开 `err.cause` 显式标注底层原因（`fetch failed ← connect ECONNRESET`）。真僵死兜底仍在（turn watchdog 30min + host 退出兜底）。回归测试 12 例覆盖四时序分支。
>
> 🆕 **2026-08-07 追加（满窗降切事件驱动化 + 阈值档位下探，详见 §4.10）**：满窗降切主判定从 chatStore `turn.ended` 前移到 **`usage.update` 事件驱动**（切换/公告逻辑提取为 `tryContextFallback` 两处共用，回合边界保留兜底）——kimi KAP 引擎内部压缩在**回合中途**触发（实测 k3-256k 在 178.5k/262144≈68% 即被引擎自压；根因 = 引擎按 `max_input_tokens × compaction_trigger_ratio`（默认 0.85）+ reserved 50k 触发，而 KAP 上报窗口是 max_context_tokens 262144，两边分母不同，90%×262144=235.9k 的应用层判定点物理不可达），等回合结束判定必被抢先、规则形同虚设；现一达阈值立即热切，不打断进行中回合（KAP setModel 对后续 prompt 生效，热切不污染 transcript、赛马角色照常放行）· 候选「须不命中 match」约束使切完规则对目标模型不再命中，天然防重复触发 · **阈值档位新增 50%/60%**（kimi KAP 通道需设 ≤60% 才能抢在引擎内部压缩前；omp 内部 ≈85% 用 80% 即可）· 留档：kimi 侧 `config.toml [loop_control] compaction_trigger_ratio`（0.5–0.99）+ `reserved_context_size` 可调内部压缩点（0.99 约推迟到 208k），但救不了降切（仍低于应用层原判定点），故未改动用户 kimi 配置。
>
> 🆕 **2026-08-05 追加（赛马 AI 初审 + 全自动模式 + 结果回流宿主对话，详见 §4.20）**：
> **① AI 初审三态模式**（`RacePreJudgeMode: 'off' | 'suggest' | 'auto'`，发令面板三态分段控件，主从关系由分段自然表达）：
> - **off（默认）**：纯人工 4 选 1，现状不变；
> - **suggest（半自动）**：裁判选策略前由 AI 评审各方方案，产出推荐策略 + 理由（markdown 结构化：推荐策略 / 一句话结论 / 推荐理由 / 各选手点评）；JudgePanel AdoptStep 显示紧凑 banner（结论一行 + 展开/采纳/忽略），展开复用 `ArtifactZoom` 弹窗查看完整详情；推荐到达时策略网格自动高亮推荐项，用户可一键采纳或自己改；
> - **auto（全自动）**：AI 推荐 → 自动采纳 → 裁判 fuse 出方案后跳过批注定稿直接进 builder（审计兜底，端到端无人值守）；AdoptStep 显示只读过场 banner，Working 显示「AI 已自动采纳」文案。
> preJudge 是编排器内部临时角色（`RaceRole` 加 `'preJudge'` 但不计入 `RACE_ROLES` 配置遍历），复用 judge 的引擎/模型配置但 spawn 独立会话避免上下文污染；`ensurePreJudgeSession` 独立于 `ensureRole`（类型收窄 `Exclude<RaceRole,'preJudge'>`）；失败/超时/解析失败 emit `race.preJudgeUnavailable` 降级为纯人工（不弹错误横幅不阻塞）；重启恢复含 preJudge 链路（未产出推荐重跑、auto 模式已有推荐自动采纳）。
>
> **② 赛马结果回流宿主对话**：赛马完成（`race.done`）时把最终方案 + 执行结果发给宿主对话的引擎（`chatStore.sendRaceResult`），使 AI 上下文包含赛马产物——用户可直接在宿主对话就方案提问，AI 据赛马结果回答；UI 上渲染为**赛马结果卡片**（`MessageItem.RaceResultCard`，`UnifiedMessage` user 类型加 `raceResult?` 标记字段）：标题行（🏇 赛马完成 · 最终方案 vN + 审计通过/未通过 + 已交付/未交付 + 修复轮次徽章）→ 默认折叠、点击展开 finalPlan markdown → 底部「查看完整赛马」按钮（打开赛马视图回看全程）+ 提示行「可直接就方案提问」。无 finalPlan（中止/修复耗尽）降级为纯文字系统公告。`sendRaceResult` 失败也降级为公告。
>
> 🆕 **2026-07-31 追加（kimi KAP 双通道——kimi web REST+WS 首选 + ACP 降级兜底，本轮主体功能，详见 §4.26）**：kimi 会话优先走 **KimiKapAdapter（KAP：`kimi web` kap-server，REST `/api/v1` + WebSocket，背后 agent-core-v2）**，全面补齐 ACP 通道缺失/模拟的能力：**原生 goal**（profile.agent_config.goal_objective/goal_control + goal.updated，含自发续跑）· **原生 steer**（prompts:steer）· **原生 fork**（:fork 真分支）· **原生 compact**（:compact + 四态事件）· **plan_mode** · **原生 swarm_mode**（会话级开关，取代提示词软引导；Composer ⚡ 按能力分流）· **子代理/Swarm 可视化**（subagent.* → 每人一张任务卡卡内进度行，TUI 并行网格桌面等价物）· **真实 usage**（turn.step.completed 逐调用累计，不再字符估算）· **独立 thinking.delta** · **斜杠命令**（/compact + skill :activate，含内置 skills）· **计划面板**（TodoList display → plan.update）· **附件真上传**（POST /files 拿 file_id）· **多问题逐问全量回答** · **plan_review/goal_start 富确认卡**（permission body 卡内滚动看计划全文）。**选路铁律**：会话粒度一选定终身（kimiChannel），KAP 起不来才降级 ACP（只启动时降、不回合热切），旧 ACP 历史会话粘性不迁（跨代际 v1/v2 resume 必丢上下文）。**KapServerHost** 单例发现优先于 spawn（复用用户已跑 `kimi web` + server.token bearer）；**启动能力检测** detectKap 入 engineConfigs 快照；**会话能力快照** SessionMeta.capabilities 经 session.meta patch 驱动 UI 门控（同一引擎不同通道能力不同）。⚠ kap-server 是 private 0.1.0、WS 刚经 v2 breaking，**无对外稳定承诺**，靠 ACP 兜底 + 兼容审计；全部按源码核实，**尚未真机联调**。新增依赖 `ws`。
>
> 🆕 **2026-07-31 追加（输入框未发送草稿按会话保留，详见 §4.4）**：输入框里打了字没发送就切走会话，切回时草稿原样恢复——按会话隔离不串台（切到别的对话不跟随）；实现为草稿提升到 store（ChatView 按 key=activeSessionId 整树重建，Composer 本地 state 必丢）：卸载时写回 `drafts[sessionId]`、挂载时作 text 初值恢复；发送后为空串不残留旧草稿；sidechat 分支面板同机制；纯内存无持久化，**重启 app 不保留（刻意）**。
>
> 🆕 **2026-07-31 追加（多根 workspace 硬放行补齐 omp/opencode，详见 §4.1 / §4.12 / §4.14 / §4.17）**：逐引擎源码实证后把工作区额外目录的硬放行通道从 codex/claude 扩展到 omp 与 opencode——**omp 升真多根**：spawn `omp acp` 时逐目录追加可重复 `--add-dir`（ACP session/new 无多根字段但 acp 子命令收进程级 flag；每会话一进程故进程级即会话级），目录进 omp 路径白名单 + 系统提示词 `<workspace-roots>` 区块并随会话 header 持久化 · **opencode 会话级权限预放行**：引擎侧无多根概念（根外访问触发 external_directory 审批默认 ask），建会 body 携 `{permission:'external_directory', pattern:'<dir>/*', action:'allow'}` 规则预批（resume 路径改 PATCH 合并；旧版 server 不认字段退回空 body 重试），免逐次弹权限卡 · 顺手防御 opencode 1.18.x 权限事件契约漂移（permission.updated→asked、permissionID/response→requestID/reply 双版本兼容） · **kimi 维持提示注入**（已验证 `kimi acp` 不收 --add-dir、ACP 无多根字段，内核只认项目根 `.kimi-code/local.toml`，写它会侵入用户项目文件故不采用） · SessionManager 的 extraRoots 计算提升到 buildAdapter 顶部四引擎统一消费（现读 settings，目录增删后懒唤醒/重启自动生效），contextSeed 认知通道全引擎保留互补 · **「伪多根」徽标提示**：多目录工作区选引擎处（侧栏 EnginePick / 新会话页 workspace 行 / Composer 换引擎菜单）给无原生多根的引擎（opencode/kimi/antigravity）挂琥珀色小徽标 + 悬浮详情，选前即知伪 workspace。
>
> 🆕 **2026-07-30 追加（顶部钉住当前提问 QuestionPin，详见 §4.24）**：滚动时把「当前提问」钉在消息区顶部——提问气泡完全滚出视口上缘后，顶部浮出右对齐提问胶囊（用户气泡同色系单行摘要，点击平滑回跳该提问）· 下一条提问逼近顶缘时按 **sticky 分组头手感把胶囊顶出视口**（translateY 上推 + overflow-hidden 裁切）、越过顶缘后接棒换字，两者永不重叠 · 纯只读浮层不改消息流布局与数据，测量方式同 TurnRail（data-msg-id + offsetTop，滚动 rAF 节流 + ResizeObserver 兑底流式/折叠高度变化）。
>
> 🆕 **2026-07-30 追加（品牌 loading 动效体系 — 拉霸叙事动画 + 全应用等待态统一，详见 §4.22）**：全应用「进行中/等待/加载」指示统一为品牌组件（brand.tsx：BrandSpinner 三星芒错峰轮闪 / BrandHero 拉杆全叙事 / BrandMark 静态），禁用通用 spinner（lucide 图标旋转、animate-spin/pulse 表达 loading、孤立无动效「加载中…」）· BrandHero 重构为**拉霸因果时序叙事**（3.2s：待机全暗→拉杆下压→回弹机身抖→三星依次爆亮→齐亮→同步熄灭；「点亮错峰、熄灭同步」需三组独立 keyframes，delay 相位偏移无法实现）· 多轮排查（关键词 grep → 状态源头穷举 43 文件）共清扫约 20 处，附带补齐一批等待态 UX（ScheduledView/FileTree 加载态与空态三态区分、WorkspaceDialog/定时任务表单提交 busy+防连点、UsageView 趋势图同高占位防塌陷）· 规范双轨落盘：`.qoder/rules/brand-loading.md`（Qoder 常驻注入）+ 新建根目录 `AGENTS.md`（codex/kimi/opencode 等引擎可读，含项目背景/命令/规范全文），两份内容一致、改一处必同步另一处 · 明确不属 loading 的豁免面：状态呼吸灯、ContextRing 数据量表、textarea placeholder 提示文字、终端就绪光标、静态产物渲染。
>
> 🆕 **2026-07-30 追加（引擎兼容性审计 — 优雅降级 + 全量记账，详见 §4.21）**：四引擎 adapter 的降级点（未知事件/方法被拒/报文解析失败）由「静默吞掉」升级为「用户侧静默降级 + 维护者侧全量留痕」——新增主进程 compatAudit 单例（指纹聚合计数 + 原始报文样本落 `userData/logs/compat-audit.jsonl`，每指纹限 3 条防刷盘）· codex rpc 层新增 RpcError 保留错误码并集中记账 -32601 Method not found（此前错误码直接丢失）· 已知刻意不渲染的类型进白名单不算漂移 · 侧栏齿轮小黄点（不打断）+ 设置→模型页「引擎兼容性诊断」卡（按引擎列 分类+明细+次数+最近时间，一键定位日志文件）——引擎升级后协议漂移（砍方法/加事件/改格式）第一时间显形可排查。
>
> 🆕 **2026-07-30 追加（RightDock tab 无上限治理 + dock 统一拖宽，详见 §4.7 / §4.8）**：tab 栏不再撑宽 dock（`w-0 min-w-full`，dock 宽度始终由内容面板决定——开 9 个 sidechat 也不会把中间聊天区挤成条），装不下时栏内横向滚动 + 激活 tab 自动滚入视野（scrollIntoView） · 溢出时右侧露出**「全部标签页 ⌄」下拉兑底**（列全部 tab：图标+名称+关闭，当前项高亮），「+」与下拉钉在栏右缘不随滚动走 · **dock 左缘统一拖拽把手**（悬停高亮细线）：对当前激活面板调宽、按面板类型分别记忆（文件树 300/终端 440/sidechat 380/plan 420 默认，各自上下限，localStorage 持久），取代原 sidechat 面板内部专属把手 · 中间列 340px 保底、窗口过窄时改由 dock 一侧收缩，Composer 发送/中止钮补 shrink-0 任何情况不再被压扁。
>
> 🆕 **2026-07-30 追加（「添加到对话」行内胶囊化 + 按钮精修 + 主题选区色，详见 §4.4 / §4.7）**：划选投递从「输入框上方卡片行」改为**在输入框当前光标处插入行内胶囊** `</> 文件名 #L起-止`（ChipInput 经 selectionchange 持续记忆框内最后光标，焦点在文件预览区也能回插原位，光标不再被重置到开头；退格/剪切删胶囊同步移除背后快照，不会发送时夹带看不见的选区块） · 浮动按钮精修：accent 胶囊 + 行号徽标（L18-21）+ 140ms 弹出动画，替换原灰黑方块 · 全局 `::selection` 半透明主题色（25% accent，五套配色自动跟随），替换浏览器默认蓝色选区。
>
> 🆕 **2026-07-30 追加（codex 真 workspace — 多根目录沙盒放行，详见 §4.1 / §4.12）**：workspace 多根目录对 codex 从「提示注入告知」升级为「沙盒真放行」——此前 cwd 只取首目录、其余目录仅拼进 contextSeed 文字（模型知道但 OS 沙盒写入被硬拦）；现 thread/start（含 resume/fork）随参传 **`runtimeWorkspaceRoots = [cwd, ...其余根]`**（codex ≥0.144 原生实验字段，替换语义，experimentalApi 已开启）作主通道，spawn 级 `-c sandbox_workspace_write.writable_roots=[...]` 作旧版兜底（源码确认 legacy 播种路径新版仍生效），权限模式热切 `thread/settings/update` 的 sandboxPolicy 亦带 writableRoots 防切换丢根；SessionManager 建 adapter 时**现读**当前 settings 的 workspace folders（非建会快照），目录增删后懒唤醒/重启自动生效；其余三引擎（opencode/kimi/omp）无 OS 沙盒、审批制天然可写多根，无需改动；真机冒烟探针 `.dev/workdir/probe-writable-roots.mjs` 在 codex 0.144.4 / 0.146.0 均验证通过。
>
> 🆕 **2026-07-30 追加（右侧文件树多根展示，详见 §4.7）**：workspace 会话的「文件」tab 由仅显 primary 升级为**展示全部项目根目录**——多根时每个项目一个可折叠分组（VS Code 多根风格，默认全展开，primary 项目带徽标，cwd 强制置首防 workspace 编辑调序脱钩），单根外观不变；git 状态徽标各根分别采集后合并；顶栏单根显目录名、多根显「N 个项目」；fsTree/预览编辑保存的主进程边界校验改按**归属根**判定（ownerRoot 前缀匹配，Windows 大小写不敏感——用 primary 校验会把第二项目误判越界）；外部文件拖入导入仍落 primary 根。
>
> 🆕 **2026-07-30 追加（文件树 git 徽标语义化 + 分色，详见 §4.7）**：未跟踪文件徽标由 porcelain 原始 `?` 归一化为 **U**（Untracked，VS Code 惯例，主进程 gitStatus 层做映射）；徽标按状态分色——新增 U/A 绿（text-ok）/ 修改 M 琥珀（text-warn）/ 删除 D 红（text-err）/ 重命名 R 蓝（text-info）；废除原 `?` 的 accent 配色（金色主题下 accent 与 warn 近似，新增/修改混色不可分辨）。
>
> 🆕 **2026-07-29 追加（大模型赛马 —— 竞争式规划工作流，本轮主体功能，详见 §4.20）**：双/三选手盲跑并行规划 → 三段式交叉反驳（⚔反驳/🤝吸纳/🛡辩护，方案冻结）→ 裁判两道人工关口（采纳策略前置 4/6 选 1 + 评语 → 三段式出方案含**设计溯源表** → 批注修订循环）→ 唯一写盘执行者 → 独立审计 VERDICT → 有界修复回环（≤3）· 赛马**寄生于宿主对话**（⚔ 入口按会话过滤/直入、可携带对话摘录作选手背景、角色会话侧栏隐藏、发起/剔除/收尾公告回流宿主）· 设置→赛马页（各角色默认引擎/模型/思考档 + 第三选手开关）· 全套容错：瞬时错自动重试、单选手 ■中止/↻精准重试（逐选手产物落盘、只补跑缺失方）、⚙调参即自动重跑、✂剔除选手（三人场二段确认、标记式不删数据）、↩重选策略/重跑规划、重启恢复（interrupted+手动继续）· 交卷判定 = 静默收敛（兼容 codex 内部多回合）· 泳道复用主区 MessageList（隐藏 token 统计行/回退钮/实施钮，Plan 卡弹窗预览）· 全阶段整页锁滚。
>
> 🆕 **2026-07-29 追加（消息流进行态渲染重构，Claude Code/Qoder 风，详见 §4.3 / §4.11）**：思考块去矩形（🧠 + "Thinking" 流光，正文限高 8 行自动滚底，结束自动折叠 "Thought for Ns"；opencode 用 reasoning part.time 真实思考时长回填，修 SSE 突发送达时墙钟严重偏小）· 连续同类工具聚合可折叠组：Explore 组（Exploring 明细流 → Explored N files · M searches）与 Shell 组（Running 命令卡流 → Ran N commands · M failed），思考段并入组内不切断分组 · 编辑卡右侧 +N -N 行数与 A/M/D 徽章（opencode filediff metadata）+ 文件类型品牌色图标（FileTypeIcon）+ 进行中卡面扫光 "Generating…" + 逐行着色 diff · shell 命令条右侧 Running…/Ran/Exit N/Failed + 实时输出追底 · 内联 To-dos 卡片（N/M done，完成灰圈勾不划线）· 删除黄色打字 caret，底部活动指示器 = 旋转 ✳ + "Working…" 流光、仅静默空窗期显示（各块自带进行态标签不重复）· 按钮 hover 全局统一背景色、废除悬浮 accent 边框（用户拍板：黄边框难看；推翻同日早前「悬浮描边品牌化」决策，详见 §4.11）。
>
> 🆕 **2026-07-29 追加（sidechat 秒开 + dock 开合动画，详见 §4.7 / §4.8）**：新建 sidechat 分支改为**乐观打开**——点击立刻弹「分支创建中…」占位 tab（fork/引擎唤醒转后台，完成后原地替换为真实面板，占位宽度对齐真实面板不跳动；用户中途切走不强制跳回），不再干等 loading · 悬停 rail sidechat 钮即**预热父引擎**（sessionWarmUp，fork 免等唤醒）· 右侧 dock 开合新增 **DockReveal 宽度过渡**（grid 列 0fr↔1fr 插值 220ms，dock 从右缘滑入/滑出的同时中间消息区同步平滑让位而非瞬移，收起等过渡结束再卸载子树），sidechat/plan 旧有面板级滑入动画统一收敛到 dock 层。
>
> 🆕 **2026-07-29 追加（Goal 体验完善 + codex 自发回合收尾约定，详见 §4.4 / §4.12）**：Goal 提交即**乐观显示状态条**（thread/goal/set 往返与懒启动期间不空窗，失败回滚并在消息流显性化报错）· Goal **计时连续显示**（引擎只在结算点推 timeUsedSeconds，两次推送间本地秒级外推 + 单调保护不回跳，暂停定格）· Goal **完成公告推迟到回合收尾后插入**（codex 模型先调 update_goal 标完成再流出收尾总结，公告不再插队在最终输出之前）· 权限模式切换经 `thread/settings/update` **热同步线程存量策略**（goal 续跑等引擎自发回合即时生效，如切 YOLO 后续跑不再按旧策略弹授权）· codex **引擎自发回合（goal continuation / compact / review）补全生命周期**：turn.started + running 推进、`stopReason='background'` 收尾恢复 idle（消费方按此过滤：无统计行 / 不派发队列 / 不触自动压缩 / 不弹完成通知 / 赛马不误交卷），授权应答后状态必回 running/idle · 待办行条收起态**只显进度 n/m**、不再展示当前任务文本。
>
> 🆕 **2026-07-29 追加（提问级回退 Undo to prompt，详见 §4.19）**：用户气泡 hover 左侧浮现「回退到此处」→ Confirm Undo 弹窗列出将被一并撤销的文件变更（A/M/D + 绿 +N 红 -M + 多会话共编黄色徽标）→ 确认后：磁盘文件还原到该提问发送前的影子快照、该提问及其后所有消息移除（先全量备份 `.undo-bak.json`）、引擎上下文重置（清 engineSessionId + 截断后历史作 contextSeed 下次发送新建引擎会话续接，三引擎行为一致）、原提问自动回填输入框可改后重发；该提问后无代码变更/无快照时弹窗给降级说明、确认仅移除消息+回填；快照 = 每次 prompt 前 ShadowGit 拍 tree hash 按用户消息 id 入台账（100 条滚动、跨重启可用）；steer / Sent as goal / 赛马角色会话 / 会话忙碌时不提供回退。
>
> 🆕 **2026-07-29 追加（opencode 模型展示管理 + 设置页全量实时保存，详见 §4.10 / §4.14）**：设置 → 模型 → opencode 卡片新增**模型展示管理**（openchamber 同款黑名单：`opencodeHiddenModels` 存 slug 数组、默认全显示，不写 opencode 配置文件）—— provider 可折叠分组 + 每行眼睛开关（隐藏行 45% 透明保留可随时恢复）+ 组头批量隐藏/显示 + 搜索过滤（搜索时自动展开全组），保存时顺手清理 catalog 已不存在的残留 slug；消费方统一过滤：模型选择器（当前已选模型即使被隐仍能解析显示名，弹层底部「已隐藏 N 个」入口跳设置）+ 赛马角色目录（默认模型兑底也只取可见集）· **一律不展示「免费」标签**（用户拍板）：自定义 provider（source=custom）的 cost 0/0 是 opencode 未定价兑底非真免费，归一化层抹成 undefined，详情卡价格行只陈述事实（In $x · Out $y / 未定价）· **设置页全量实时保存**：移除草稿快照与底部保存钮，单一数据源 = store settings，所有控件改动经 `commit(patch)` 按字段即时写盘（根治「旧草稿整体回写冲掉即时改动」类问题）。
>
> 🆕 **2026-07-29 追加（总控制台 Mission Control，详见 §4.18）**：侧栏新增总控台入口（LayoutDashboard 图标 + 待处理角标），无活动会话/赛马时作为首页 · **三列看板**（进行中 / 等你处理 / 最近完成）+ workspace 过滤 chips + 搜索 · **卡面直批**：permission 一键批准、ask_user 一键作答、steer 追加指令、错误一键重试、停止/全部停止、Goal 暂停续跑+预算条，全部不必切入会话 · **信息密度**：Plan 进度环、成果摘要卡（最终回复+文件变更统计+标记已读）、上下文水位条、费用角标 · **赛马泳道**（分段进度条 + 被打断徽章，judging 未采纳进待办列）+ **cron 任务条**（下次运行倒计时/立即运行/启停/跳上次会话） · **键盘流** j/k/Enter/a + / 聚焦搜索 · **任务栏角标**（setOverlayIcon 红圈白字，待处理数实时同步）· 纯增量渲染不碰消息持久化路径。
>
> 🆕 **2026-07-29 追加（标题栏品牌位调整 + 悬浮高亮品牌化，详见 §4.1 / §4.11）**（⚠ 其中「悬浮描边品牌化」已于同日被用户推翻 — hover 统一改背景色，见更上方追加与 §4.11）：标题栏最左改为**品牌区**（BrandMark+程序名，Windows 应用图标惯例位、品牌优先），侧栏折叠钮**紧随品牌其后**（取代原「固定标题栏最左」——品牌宽度恒定，按钮两态位置依然不变，图标交叉旋转动效保留）· **悬浮描边高亮全局统一品牌 accent 色**（原 `hover:border-ink-faint` 中性灰在深色主题下发白、与品牌色不符，共清理 9 处）：普通动作按钮用全强度 `hover:border-accent`；带 accent 选中态的卡片/筛选 chips 用弱档 `accent/40~60` 避免 hover 与选中态混淆；危险操作的语义色 hover（warn/err）与输入框聚焦态 `focus:border-accent` 保持不变。
>
> 🆕 **2026-07-29 追加（omp 第四引擎接入 + 引擎选项置灰，详见 §4.17）**：**Oh My Pi（omp）引擎完整接入**（`omp acp` 每会话子进程，ACP 基建同 kimi；原生 fork/resume/plan 只读沙箱；approval 与精细思考档走 spawn flag，运行时 thinking 档随模型动态扩展；后台自发回合 background 收尾对齐 codex 约定）· 新 UI 形态：**TaskCard 子代理进度卡**（卡内进度流 + 「子代理免审批」常驻警示）、编辑卡 **proposed 两阶段预览态**、工具输出图片缩略图+灯箱、toolKind 动词表扩展（lsp/debug/browser/eval/hub 等）、⌥ 引擎图标 · 赛马支持 omp（只读角色走真 plan 沙箱，不进 kimi 式 prompt guard 名单）· **引擎选项全局显示 + 按安装状态置灰**（chatStore.engineAvailability，六处入口；欢迎页默认选中不可用时自动切首个可用）· 引擎选择顺序统一 **codex → opencode → kimi → omp** · 用量统计纳入 omp（真实 token）· 设置页 OmpConfigCard（版本 pin 17.1.8 漂移警告 + 目录加载）。
>
> 🆕 **2026-07-29 追加（提问流内记录卡 QuestionRecord，仿 ChatGPT「Questions Answers」，详见 §4.3）**：ask_user 在对话流里的历史记录由单行小字升级为独立记录卡（To-dos 卡同风：圆角描边 + 头部栏）——头部 = 问号图标 +「模型提问」（与底部作答卡外标签同名同图标）+ 右侧状态角标（待答 BrandSpinner 琥珀 / 已答 ✓ 绿 / 跳过 × 灰）；卡身 = 加粗问题原文永久保留 + 下方一行回答（选项作答显 ✓+选项名；自定义回答以 `Other: 原话` 留档——新增 `answeredNote` 可选字段 + store `noteAskUserAnswer`，提问卡输入框提交时先把原文原地补进对应 ask_user 消息再走取消+排队重发，只增字段不增删消息、随会话持久化；跳过/取消显灰色小字「已跳过」；待答显 shimmer「等待作答…」）；作答入口仍在底部 PermissionSheet；授权（permission）记录保持单行小字不卡片化，避免高频授权刷屏。
>
> 🆕 **2026-07-29 追加（满窗降切规则，配置驱动，详见 §4.10）**：上下文占用达自动压缩阈值时，若当前模型命中规则表（settings `contextFallbackRules`，每条 `{match, to}`，默认内置 **k3 256k → k3**——同能力不同上下文窗口的模型对），则**不压缩而是在回合边界热切**到可用列表中命中目标的模型继续任务（长任务不被压缩中断），并在对话区插入系统提示行「🔀 上下文已用 N%，已自动切换模型：A → B」（类 Claude Code，随会话持久化）· 模型名**词元通配**：小写化剔除分隔符后包含判断，兼容 "Kimi k3 256k"/"kimi-k3-256K" 等任意写法；候选须命中 to 且不命中 match 防自切自，多候选优先归一化精确对应者（不会误切 K3 Turbo）· 规则全部未命中回退原有自动压缩；切完后乐观更新当前模型防重复触发 · 设置-通用页新增「满窗降切规则」分区可视化增删（匹配模型 → 降切为 两列输入 + 添加/删除）· 判定在 chatStore `turn.ended`，规则清洗回填在主进程 settings migrate（老用户自动回填内置规则；故意清空 = 彻底关闭）。
>
> 🆕 **2026-07-29 追加（侧栏交互优化，详见 §4.1）**：侧栏展开/折叠升级为**宽度+滑出动画**（外层容器 256px↔0 过渡、内容同步左移滑出、主内容区平滑跟随，cubic-bezier(0.32,0.72,0,1) 缓动）· 切换按钮**固定到标题栏最左**（展开/折叠两种状态位置不变，PanelLeftClose/Open 图标交叉旋转缩放淡入淡出；drag 区内 button 天然 no-drag 可点击）· 移除侧栏内折叠按钮与折叠态左缘把手，折叠后左缘 2px 隐形热区悬停仍可 peek 浮出侧栏（浮层动画升级为位移+透明度渐变）· Workspace/Project 会话行右侧按钮顺序调整为 ⋯菜单居左、**+（新建会话）固定最右缘**（最高频操作贴边，引擎弹层 right-0 右对齐不溢出窗口）。
>
> 🆕 **2026-07-29 追加（右侧 rail 交互修正，按同类实现）**：**rail 图标列常驻、不再可折叠**（删除 rail 折叠态 + 右缘悬浮把手/悬停 peek 浮出）· rail **顶部首个按钮**折叠/展开的是**整个右侧面板区**（开着显 PanelRightClose、收起显 PanelRightOpen，按钮激活态高亮、固定占位不随开/收位移）· 展开回最近激活 tab；chat 会话无 tab 时直接新开一个 sidechat 分支 · 折叠时若停在 plan tab 同步清 planPreview 标记防自动重弹 · 移除 store `railCollapsed`/`toggleRail`（localStorage 键 `cs.railCollapsed` 废止）。
>
> 🆕 **2026-07-29 追加（模型提问卡改版，仿 ChatGPT「Asking questions」，详见 §4.3）**：ask_user 底部弹层重做为深色圆角卡——卡外灰色小字标签「模型提问」；卡内 = 问题标题（加粗）+ `< 1 / N >` 分页器（多条待处理授权/提问间循环切换，授权卡标题行同获分页器，取代原「N 项等待」徽章）+ × 关闭（取消提问）；选项由按钮排改**纵向列表**（序号圆圈 + 名称加粗截断 + hover 浮出箭头，整行点击作答）；底部新增补充说明输入行（回形针图标；回车/「发送」提交 = 取消当前提问 + 文本经新 `enqueueTo(sessionId,…)` 排入该会话队列、回合结束自动派发；有文本时 Skip 自动切换为发送钮）+ 圆角 Skip 钮（reject 类选项不进列表、映射至此，如 kimi 桥接自带 `q0_skip`）。
>
> 🆕 **2026-07-31 追加（kimi 思考深度接入）**：kimi CLI 0.30 ACP 新增 `thinking` config option（探针 `scripts/probe-kimi-thinking.mjs` 实测：wire 字段名为 **configId**，非 SDK 旧版 optionId）—— kimi 会话的思考深度选择器落地：档位值域来自 `~/.kimi-code/config.toml` 模型条目声明（capabilities 含 thinking 才出控件；值域 = off + support_efforts，always_thinking 模型无 off 行；overrides 子块优先）· 下发路径 = 每次 prompt 前 `setSessionConfigOption(configId='thinking')`，被拒降级 optionId 再被拒留兼容账静默放弃 · 主 Composer / sidechat / 赛马六角色配置与调参弹窗同步启用（无档位声明的 kimi 模型控件仍隐藏/禁用）。
>
> 🆕 **2026-07-29 追加（主题系统重构：明暗模式 × 配色主题）**：扁平三态主题拆为**二维主题**——`themeMode`（浅色 / 深色 / 跟随系统）× `themePalette`（Notion 米白 / Solarized 暖阳 / Everforest 森林，均为阅读向色板，每套含明暗两个变体）· 跟随系统 = 渲染进程 matchMedia 实时监听 + 主进程 nativeTheme 建窗解析 · 主题属性挂 `<html>`（data-palette/data-mode），body 级 portal 弹层（WorkspaceDialog 等）同样继承主题变量 · 原生标题栏按 6 组 palette-mode 配色联动 · 设置页拆「明暗模式」「配色主题」两个选项，侧栏齿轮子菜单分组单选 · 旧 `theme` 字段自动迁移（notion/light→浅色+notion，dark→深色+notion）。
>
> 🆕 **2026-07-29 追加（回合导航刻度条 TurnRail，codex 桌面版同款）**：对话区左缘纵向居中一簇横线刻度、每轮问答一根（超过 3 轮才显示）· 默认低调小灰线 + 当前轮随滚动联动微弱提亮 · 悬浮刻度变长变亮、邻近横线按与焦点距离高斯衰减跟随（鱼眼波形平滑动画）· 悬浮浮出该轮缩略卡（提问+回答标题/摘要）、点击平滑滚动定位 · 颜色用主题变量 var(--ink) 明暗色板自适应、不再硬编码纯白 · 轮数超 24 均匀抽稀 · 详见 §4.15。
>
> 🆕 **2026-07-28 追加 3（右侧面板 tab 化重构，按同类实现）**：新增 `RightDock` 统一标签栏——**终端与 sidechat 升格为与 文件/变更/Agents 并列的同级 tab**（plan 预览同列）· **终端与 sidechat 均支持多实例**（终端：store 台账 `terminals` + 主进程 PTY 按 tab id 管理，隐藏 tab xterm 保活滚动缓冲不丢；sidechat：`sidechats` 改为分支 id 数组，rail 钮每次点击新建独立 fork，关 tab 即删除该分支会话）· **workspace 多根目录终端**：rail 终端钮默认开 primary 根，tab 栏“+”菜单列出全部根目录（首项标 Primary）可一键在任意文件夹开终端，tab 标签显示文件夹名、悬浮显全路径 · sidechat “只读分支”说明不再常驻面板头部，改为悬浮其 tab 时 tooltip 展示 · 删会话时同步清理其终端 PTY 与 sidechat 映射。
>
> 🆕 **2026-07-28 追加 2（opencode 第三引擎 + 内嵌终端 + 输入区改版）**：**opencode 引擎接入**（单例 serve + SSE 事件枢纽 + HTTP adapter，模型/凭据完全委托 opencode 自身，zen 免费模型免登录可用）· opencode 完整版模型选择器（搜索/收藏/最近/provider 分组/右侧详情浮出卡）· opencode 思考深度=模型级 reasoning variants · **右侧面板内嵌终端**（@lydell/node-pty 真 ConPTY + xterm，cwd=会话目录）· Composer 5 级响应式退避 · 输入框 2–5 行动态行高（无滚动条，sidechat 同步）· Ctrl+V 粘贴截图为图片附件（输入框内缩略图 + 点击放大灯箱）· 拖文件→光标处文件引用 chip（ChipInput contenteditable，复制/发送序列化为 `文件名(路径)`）· 文件树拖放导入 · 重启中断任务标 canceled+未读。
>
> 🆕 **2026-07-27 深夜追加（用户逐项体验后的功能完善，详见 §四已同步）**：多模型由 codex `model_catalog_json` 驱动（显示名/上下文窗口/输入模态/每模型思考深度档位）· 选中会话即预热引擎（取代惰性复活）· Plan 卡三态交互（卡片/预览收起/实施胶囊）· sidechat 可拖拽调宽 + 滑入动画 + 模型/思考深度选择· 会话行状态图标改版（右侧，蓝问号=待回答/红叹号=错/金点=未读）· 思考深度满档流光动画· 全局 Shift+Tab 切模式。
>
> 🆕 **2026-07-28 追加**：Goal 改为「模式开关」（点击只切模式、发送才提交；与 Plan 互斥）· 自动压缩阈值设置（默认 90%，回合边界触发）· 压缩过程/结果可见（工具行 + X→Y tokens）· **变更接受/回退功能**（变更面板列 AI 编辑文件+行数、单文件/全部 接受/回退、before/after diff、基线持久化跨重启、保留用户未提交手改）· 文件预览随 AI 编辑实时刷新 + 并发编辑冲突提示 · 多会话共编标识（N会话徽标+回退二次确认）· 回退底层升级为**影子 git 快照**（对标 opencode：write-tree 基线 hash / checkout 回退 / 不碰用户 .git）。
>
> ⚠ **2026-07-27 凌晨重大变更（本文尚未逐节同步，以下优先）**：详见 `cyberslots/docs/overnight-report.md`
> 1. **模型配置架构推倒重做**（用户指示）：App 不再存储任何 provider/密钥；设置-模型页 = `~/.codex` 与 `~/.kimi-code` 配置的**只读快照** + 每引擎一个**协议路由开关**（开=进程级注入内置转换 server；codex 用 `-c` 覆盖零写入，kimi 用镜像 home；关=CLI 完全直连自己配置）。ConfigWriter/safeStorage/presets/dev-seed 均已删除；AiServerHost 双前端（codex-server + openai-server）。新模块 `src/main/config/engineConfigs.ts`。
> 2. 用户 13 条测试意见全部落地（发送键/折叠浮出/sidechat 右侧只读分支面板/Project→Workspace/回合统计行/goal 完成小字/plan 缩略卡+md 预览/文件预览独立面板+高亮/思考深度滑条/上下文弹窗+100%确认/并发/通知修复），e2e 5 轮全过。
> 3. 关键新实测：kimi ACP 不推 usage_update（统计行用 ~ 估算）；codex 上下文占用必须用 tokenUsage.last 非 total；`codex -c` root 覆盖对 app-server 生效；用户 `~/.codex/auth.json` 是占位 key（codex 直连暂不可用，路由开着）。

---

## 一、项目速览

- 目标：Windows 桌面 AI Agent 客户端（Electron + React + TS + Tailwind，纯 JS/TS 不碰 Rust）
- 主引擎：kimi-code CLI（官方，经 ACP stdio 驱动，`@agentclientprotocol/sdk`）
- 副引擎：codex CLI（官方，经 app-server v2 ndjson JSON-RPC 驱动）
- 第三引擎：opencode CLI（官方，经 `opencode serve` HTTP + SSE 驱动；单常驻 server 按 `x-opencode-directory` 头路由多目录，模型/凭据完全委托 opencode 自身配置，本程序不做 provider 管理）
- 第四引擎：Oh My Pi（omp）CLI（oh-my-pi，pi 的 batteries-included fork；经 `omp acp` ACP stdio 驱动，每会话一个子进程；模型/凭据完全委托 ~/.omp，支持 kimi/minimax/deepseek 等自定义 provider 与订阅 OAuth）
- 模型：用户自有 kimi token plan（kimi-for-coding）+ minimax token plan（MiniMax-M3），provider 已通用化可任意添加
- codex 的模型出口：内置 ai-server 代理（用户自有 responses↔chat 转换服务裁剪版，utilityProcess 托管）
- 视觉主身份：codex 桌面版风格；二维主题 = 明暗模式（浅/深/跟随系统）× 配色主题（Notion 米白默认 / Solarized 暖阳 / Everforest 森林，阅读向色板各含明暗变体）
- 分发形态：免安装 zip 绿色版（数据落 exe 同级 `./data`）
- Git：`https://github.com/seeyaSisyphus/cyberslots.git`，本地 main 已有全部 commit，**push 需用户确认**

## 二、总体决策（已定，勿再讨论）

- 自建 Electron 壳（否决 fork ws-b：其引擎聚合在闭源 aioncore）
- codex 永远黑盒：只用官方二进制 + CODEX_HOME 配置 + app-server 协议，内核级需求转移 kimi 侧
- kimi CLI fork（your-kimi）**推迟**：目前全部用官方 CLI，fork 三项（toolModelRouter / 原生 session-fork / swarm 硬触发）留待阶段 5 按需
- 配置单一真源：用户只在设置页配端点+key（safeStorage 加密），ConfigWriter 自动分发到 kimi-home / codex-home / ai-server env（codex 拿不到真实 key）
- `usage_hint_text` 等 config.toml 提示词覆盖由用户自管，程序不碰

## 三、架构（as-built）

```
Renderer (React+Tailwind+zustand, i18n zh/en, 二维主题)
   ←IPC(typed, shared/ipc.ts)→ Main (Node)
        ├ SessionManager ── 会话生命周期/持久化/未读/通知/fork/steer/compact
        │    ├ KimiAdapter   → spawn `kimi acp`（ACP stdio，降级兜底通道）
        │    ├ KimiKapAdapter → 共享单例 `kimi web`（KAP：REST /api/v1 + WebSocket，首选通道，§4.26）
        │    ├ CodexAdapter  → spawn `codex app-server`（ndjson JSON-RPC v2）
        │    ├ OpencodeAdapter → 共享单例 `opencode serve`（HTTP REST + SSE 事件流）
        │    └ OmpAdapter    → spawn `omp acp`（ACP stdio，同 kimi 基建；approval/思考档走 spawn flag）
        ├ KapServerHost ── 懒启动单例 `kimi web`（发现优先于 spawn：复用已跑实例 + server.token bearer；§4.26）
        ├ OpencodeServerHost ── 懒启动单例 serve（自选空闲端口 + 随机 Basic 密码）
        ├ OpencodeEventHub ── 每 directory 一条 SSE，按 sessionID 分发到 adapter
        ├ TerminalService ── 每会话一个真 PTY（@lydell/node-pty ConPTY），面板内嵌终端后端
        ├ AiServerHost ── utilityProcess.fork(codex-server.js)，127.0.0.1 动态端口
        ├ ConfigWriter ── userData/kimi-home/config.toml + userData/codex-home/config.toml
        ├ CronService ── 定时任务（零依赖 cron 匹配器 + 无头/绑定会话）
        └ windowTheme ── 无边框标题栏随主题换色（titleBarOverlay）

  kimi acp  → 各 provider 官方端点直连（config.toml type=openai / openai_responses）
  codex     → 内置代理 →（模型名含协议路由：chat 槽走 responses↔chat 转换，responses 槽直通）
```

- 数据目录：dev 为 `%APPDATA%/cyberslots`，打包版为 exe 同级 `./data`
- 统一消息模型：`shared/types.ts` 的 `UnifiedMessage` / `EngineEvent`，引擎细节不越过 adapter 层

## 四、已实现功能清单（逐点，全部实测通过）

### 4.1 会话与侧栏
- 三段分类：Workspaces（多目录工作区）/ Projects（单目录，按 cwd 分组）/ Chats（纯聊天）
- Project 组常驻：组内会话全部归档（或被侧栏筛选器滤空）后项目头不消失，空置显示，仍保留 ⋯ 菜单与 + 新建入口；cwd 集合与排序时间戳从全量会话列表推导（谓词与分组规则一致），只有把归档会话在「已归档」页彻底删除后项目才真正消失
- 目录组头用文件夹开合图标（闭 Folder / 开 FolderOpen），不用旋转箭头
- Workspace 组头：git 徽标文件夹图标 + ×N 目录数
- 每个分组标题 hover 浮现 + 号：新建 Chat / 新建 Project 会话（弹目录选择）/ 新建工作区
- 每个 Workspace/Project 会话行 hover 右侧浮现 + 号：一键在该工作区/项目目录下开新会话；+ 固定行内最右缘（最高频操作），⋯ 管理菜单居其左
- + 号新建均先弹引擎选择（EnginePick）：codex/opencode/kimi/omp 品牌图标 + 名字列表（复用 EngineIcon，未安装项置灰），建会话时定引擎、避免进会话后换引擎走 forkToEngine 产生分支；菜单开启前测量按钮位置，距视口底部不足一个菜单高（<170px）时自动改向上弹出，chats 分组靠屏幕底时不被窗口下缘遮挡
- Workspace 实体：命名 + 多文件夹（首目录为 cwd，其余目录经 contextSeed 前缀注入告知引擎）；**硬放行通道逐引擎落地**：codex 真多根（2026-07-30，其余目录随 `runtimeWorkspaceRoots` 并入 workspace-write 沙盒可写根，详见 §4.12）；omp 真多根（2026-07-31，spawn 级可重复 `--add-dir`，进引擎路径白名单 + 系统提示词 `<workspace-roots>` 区块并随会话 header 持久化）；opencode 会话级权限预放行（2026-07-31，引擎侧无多根概念，额外目录经 external_directory allow 规则预批，免逐次弹权限卡，详见 §4.14）；kimi 仅提示注入（已验证 `kimi acp` 不收 --add-dir、ACP 无多根字段，内核只认项目根 `.kimi-code/local.toml`，写它会侵入用户项目文件故不采用；好在 kimi 文件工具允许绝对路径访问工作区外）
- 「伪多根」徽标提示（2026-07-31）：多目录工作区（folders>1）选引擎时，无原生多根的引擎（opencode/kimi/antigravity）行尾挂琥珀色「伪多根」小徽标，悬浮显完整说明（如 opencode：引擎仍以首目录为唯一工作区，搜索/LSP/文件监听不覆盖其余目录）；三处入口：侧栏 workspace 组 EnginePick 菜单（带徽标时菜单加宽 w-48）/ 新会话页 workspace 行（按当前选中引擎 tab 显示，行 title 同步提示）/ Composer 换引擎菜单（多根工作区会话切到伪引擎选项时）；数据源 = EngineIcon.tsx 的 `ENGINE_PSEUDO_WORKSPACE_HINTS`（有键即伪，真多根引擎 codex/claude/omp 无键不占位）+ 共享 `PseudoWorkspaceBadge` 组件
- Workspace 管理菜单（···）：管理工作区（名称/文件夹对话框）/ 打开终端 / 在编辑器打开 / 在文件管理器中打开 / 归档全部对话 / 从侧栏移除
- 「从侧栏移除」带守卫：本身只解散分组、不删会话（组内会话按首目录 cwd 回落 Projects 分组）；组内还有未归档对话时菜单项禁用，tooltip 提示「组内还有对话，清空后才能移除」——判断基于全量会话列表、不受侧栏筛选器影响，已归档对话不阻止移除（DotMenu 组件新增 disabled/title 通用禁用态）
- Project 组头菜单（···）：打开终端 / 在编辑器打开 / 在文件管理器中打开 / 归档全部对话
- 「在文件管理器中打开」：workspace 取首目录、project 取 cwd；主进程 `openIn('explorer')` 对目录直接 openPath 打开文件夹内容，对文件才 showItemInFolder 在父目录定位选中（文件预览的定位行为不变）
- 「归档全部对话」带二段确认（DotMenu 新增 confirmLabel 通用确认态：首次点击图标换勾、文案换「再点一次确认归档」、黄色警示底色，再点才执行；移开鼠标/关菜单/Esc 均重置；**2026-08-12**：确认执行后菜单不收起、仅复位确认态——可继续点菜单其他项（如「用外部程序打开」），非确认项仍执行即关菜单，改动在 DotMenu 通用层、Project 组的「移除当前项目」确认项同受益）；归档范围取全量会话列表不受侧栏筛选器影响，project 组谓词与分组规则一致不误伤 workspace 内会话；workspace 组无未归档会话时该项置灰
- 会话行状态位（codex 风，统一在行尾）：运行中灰色转圈 / 等待回答蓝色问号（LLM 提问或待审批）/ 出错红色叹号 / 未读金色实心点（任务完成未查看）/ 空闲已读显相对时间；蓝色走主题化 `--info` token；**被打断琥珀点（2026-08-12）**：`meta.interrupted` 会话行尾显示 `bg-warn` 琥珀点（`RowIndicator` 的 interrupted 分支，优先于「已完成未看」蓝点的 default 分支展示）
- 侧栏会话行不提供删除 — 只能归档（二段确认：归档图标 → 黄色对勾 → 再点才归档，3 秒未确认/移开鼠标自动恢复）；彻底删除只在「已归档」页操作（删除仍是垃圾桶 → 红色对勾二段确认），防误删对话历史
- 归档拦截进行中会话：会话 running/starting、或名下有进行中赛马（被打断的不算，isRaceActive 判定）时不可归档 — 行内归档按钮反应式置灰（cursor-not-allowed + tooltip 提示忙碌原因），workspace/project 的「归档全部对话」批量操作自动跳过这类会话；chatStore.archiveSession 动作层同谓词兜底（防未来新 UI 入口绕过，还原方向不拦）
- **会话固定置顶（Pin chat，2026-08-12）**：「固定对话 / Pinned」置顶组排在 Workspaces 之前（组头可折叠，无固定会话时整组不渲染不占位）；固定会话从原分组（workspace/project/chat）移出、只在此显示（归类而非复制，`groupSessions` 第一优先分支 `if (s.pinned)`）；组内顺序跟随 visible 入参（applyFilter 后的 updatedAt 降序）；入口 = 标题栏 ⋯ 菜单「固定对话 / Pin chat」（Pin 图标，已固定变「取消固定 / Unpin chat」PinOff）+ 固定组会话行悬浮右侧浮现**取消固定（PinOff）+ 归档**两钮；数据层 = 复用既有 `SessionMeta.pinned` 字段（初始化 false），主进程 `SessionManager.setPinned()`（改态 + touch + persist + `session.meta {pinned}` patch 广播，与 setArchived 同构，不碰引擎进程/消息数据）+ IPC `session:set-pinned`（`IPC.sessionSetPinned`）+ `chatStore.pinSession`（调 IPC + 乐观置态）+ i18n `pinChat`/`unpinChat`/`pinnedChats`；单测 `Sidebar.grouping.test.tsx`（pinned 收纳并剔除原组分、空组、不撑 project 常驻、项目常驻时间戳推导不受影响）
- 筛选菜单（漏斗）：排序（更新时间/创建时间）+ 状态（全部/运行中/等待操作/出错/已完成）+ 仅未读 + 重置
- fork 分支树缩进展示（⑂ 前缀）；**引擎切换分支「视觉连续」（2026-07-31）**：底层仍是干净的新会话分支（`chained` 标记，父会话原生上下文完整保留可无损回切），但侧栏沿 `parentId` 链折叠——有 chained 子分支的父会话不再单独占行，同一条对话永远只显示链上最新叶子（换引擎不加标题前缀、沿用原标题）；叶子行尾常驻 `⎇ N` 小徽标，点开展示被折叠的历史引擎分支（引擎图标 + 相对时间），点任一祖先即回到该引擎切换前的完整原生上下文续聊（当前活动会话是隐藏祖先时自动展开）
- **会话排序：fork/切引擎子分支活动冒泡刷新整条祖先链（2026-08-12）**：侧栏按 `updatedAt` 降序定序，且因上述 parentId 链折叠，同一条对话的**排序锚点是根行（链首父会话）**、子行永远缩进在父下方——旧逻辑子分支里发新任务只刷子会话自己的 `updatedAt`，父会话不跟着动，于是「子对话里发了新任务却排不到前面」（切引擎/chained 分支与 fork 子分支都是同一现象，功能设计遗漏收口）。现活动时间戳沿 `parentId` 祖先链**冒泡**：主进程 `SessionManager.bumpChain(meta)` 自 `meta` 起沿链把每条祖先 `updatedAt` 统一刷新为 `Date.now()`；统一 `touch()` 入口改走 bumpChain（覆盖 prompt 提交 / sessionRename / archive / markRead / setModel 等全部 touch 触发点），两处直写点改走 bumpChain——开跑 `session.status running` 与回合结束 `turn.ended`（主进程落盘 persistMetas，重启后顺序一致）；渲染层 `chatStore.bumpSessionChain(sessions, sessionId)` 同规则镜像（`session.status running` + `turn.ended` 两处置 hook，导出供单测）——侧栏不刷新也能即时上浮。语义约束沿用：预热/唤醒的 `starting→idle` 过渡仍不刷 `updatedAt`（原「快速连点会话列表顺序乱跳」防护不变）；赛马角色会话不设 `parentId` 不受影响；sidechat 临时分支活动会让其宿主一并上浮（合理——同属一条对话）。单测 `chatStore.bumpChain.test.ts`（4 例：单层/多层链冒泡、无父会话、父缺失即归档/删除、未知会话引用返回原数组）。
- 未读机制：非活动会话回合完成标未读，选中即已读（main 持久化 + renderer 同步）
- 侧栏展开/折叠：标题栏最左为品牌区（BrandMark+程序名，品牌优先占 Windows 应用图标惯例位），切换钮紧随品牌其后（品牌宽度恒定，展开/折叠两态按钮位置不变，图标交叉旋转淡入淡出）；动画 = 外层宽度容器 256px↔0 过渡 + 内容同步左移滑出（overflow-hidden 裁剪，主内容区平滑伸缩）；折叠后侧栏仍挂载（w-0 隐藏），左缘 2px 隐形热区悬停 peek 浮出 overlay 侧栏（不挤压内容区，位移+透明度渐变），点标题栏钮常驻展开；侧栏内部不再单设折叠按钮
- 左下角：定时任务矩形入口 + 齿轮菜单（语言/明暗模式与配色主题快速切换 + 进入全页设置）
- **侧栏像素级对齐体系（2026-08-12 QA 逐项实测补齐）**：三列锚线统一 — ① 图标列墨迹左缘 16px（新会话 Plus 按钮 `pl-[7px]`，8 外距 + 1 边框 + 7 内距 = 16px 对齐下方 Folder/CalendarClock/Archive 图标列 = nav `px-2` + 行 `px-2`）；「新会话」加号左右等距（左 1 边框 + 7 内距 = 8px = 右侧文字 gap-2 8px）；App.tsx 标题栏 **BrandMark 由 26px 收到 20px**（`-ml-[2px]` + `gap-1`，20px 仍 ≥20 阈值保留完整三星芒/出币槽细节），使「赛博老虎机」文字左缘 = `16 − 2 + 20 + 4` = **38px**，与「新对话」按钮文字左缘（`8 + 1 + 7 + 14 + 8` = **38px**）纵向对齐——侧栏图标列 16px 与标题栏图标 17px 亦靠 -ml 归为同线（BrandMark 墨迹 16.98 ≈ lucide 17.17，亚像素差不可见）；③ 右侧按钮列（总控台 ↔ 筛选钮右缘均 8px、新会话 ↔ 搜索钮右缘均 34px）：SESSIONS 行 `pl-4 pr-2`（右距 8 与上方新会话行 `px-2` 一致）+ 搜索/筛选组 `gap-1`（搜索钮右缘 = 8 + 22(筛选钮) + 4 = 34px = 新会话钮右缘 8 + 23(总控台钮) + 6(gap-1.5) − 3(-ml-[3px]) = 34px）、归档钮容器 `px-2` 右缘同 8px
- **侧栏行内对齐约定（2026-08-12）**：对话行与所属组头同列——① **对话标题文字与 project/workspace 组头标题文字左侧同列（39px 锚线）**：WorkspaceGroup/ProjectGroup 渲染嵌套会话 `depthOffset` 由 1 改 0（组内根会话 `depth=0` → 行内 paddingLeft `8 + 0×8 = 8px`，加 nav `px-2` 8px 共 **16px**，取代旧值把 chevron 推到 24px / 文字 48px 的相对错位）；② **分支展开/折叠小箭头与组头文件夹图标左缘同列（16px 锚线）**：折叠箭头/无子行占位槽宽度由 `w-4`(16px) 收窄为 **`w-[15px]`＝文件夹图标宽**，使「图标位 → 文字位」位移两端一致（均为 16+15+8 = 39px）；③ 组内「展开更多/收起」按钮 `paddingLeft` 40→32 同步对齐新文字列；④ 非根分支（row.depth≥1）仍逐级 +8px 缩进、独立 Chats 组根会话（depth=0）不受影响
- **搜索面板 ↔ 会话列表交叉切换动画（2026-08-12）**：SESSIONS 行搜索钮 / Ctrl+F 打开搜索（SearchPanel）时，会话列表与搜索面板不再是 `? :` 硬切——两面板在 `relative flex-1` 容器内 `absolute inset-0` 叠层交叉切换：进入面板立即上屏并播放 pane-in（淡入 + 轻上浮 6px，200ms ease-out），离开面板保留 200ms 播放 pane-out 收场动画（淡出 + 轻下沉，`pointer-events-none` 不挡交互）后卸载；双向都有过渡、布局高度不变不挤底部功能区；首帧挂载不发入场动画（侧栏 peek 浮出不重放）；实现 = Sidebar 内 `usePaneSwap` 状态机（`panel`/`leaving` 双门控 + `SWAP_MS` 定时卸载，往返快速切换以最新方向收场）
- **下拉浮层统一弹出/收起动画（2026-08-12）**：三类下拉由硬显隐改为 pop 开合动画——弹出 scale .96→1 + 轻上浮淡入（pop-in 160ms ease-out），收起反向播放（pop-out 160ms ease-in forwards）并置 `pointer-events-none`，播完才卸载；背后点击遮罩同步 overlay-in/out 淡入淡出（收场期间不再透过遮罩误触发底层）；覆盖三处：左下角**齿轮菜单**（语言/主题/设置）、SESSIONS 行**排序筛选菜单**（FilterMenu）、**Workspace/Project ⋯ 管理菜单**（DotMenu，ChatView 标题共用同一组件一并受益）；共享 hook `useMenuAnimation`（`open` 立即上屏、变 false 保留渲染播离场动画再卸载，`menuOpen`/`leaving` 门控），CSS keyframes 与时长常量（`MENU_SWAP_MS=160`）集中在 `styles/index.css` 与 `hooks/useMenuAnimation.ts` 两处同步

### 4.2 新会话页
- 引擎切换：Codex / opencode / Kimi Code / Oh My Pi（顺序跟随设置「引擎列表顺序」，见 §4.10；未安装项置灰不可选，默认选中排序首位引擎、不可用时自动切排序首个可用）
- **引擎切换滑动胶囊（2026-07-30）**：选中高亮背景不再逐按钮瞬移切换，改为容器内单个绝对定位胶囊层（useLayoutEffect 测量选中按钮 offsetLeft/offsetWidth，transition-all 300ms ease-out 平移 + 宽度渐变，pointer-events-none 不挡点击，availability 变化时重测对齐）；标签用隐形加粗占位（invisible font-medium 文本与正常文本同格叠放）预留粗体宽度，选中变粗时相邻按钮不再被挤动
- 引擎品牌图标（EngineIcon，全局复用）：codex=OpenAI 结、kimi=K 字标，单色跟随 currentColor 适配明暗主题；opencode=官方块状光标（粗边框空心竖长方形，边框约占宽 1/4，铺满视窗高对齐 codex/kimi 视觉体量），固定金属银纵向渐变（上亮→中暗→下回光，#cfd2d6→#9aa0a8→#8f959d→#b7bbc1）不随主题变色，渐变 ID 用 useId 按实例隔离避免多处渲染冲突
- 三张卡：Chat（无目录）/ Project（选单目录）/ Workspace（弹多目录工作区创建，建完直接开会话）
- 已有 workspace 列表快捷开会话

### 4.3 对话流
- 流式 Markdown 正文（黄色打字 caret 已废除 — 进行态反馈由下述各块自带标签 + 底部活动指示器承担；进行态标签全部固定英文不进 i18n，用户拍板）
- **思考块 ThinkingBlock（无边框，2026-07-29 重构）**：流式中 🧠 图标 + "Thinking" 流光文字（.shimmer-text），正文默认展开、限高 8 行、新内容自动滚底、顶部渐隐遮罩；结束自动折叠为 "Thought for Ns"（点击展开全文，用户点击覆盖默认态、流结束复位）；**真实思考时长**：opencode reasoning part 自带 time.start/end，adapter 随 thinking.delta 下发 durationMs（SSE 快照常整段突发送达，渲染端墙钟会把几秒思考算成几十毫秒），time.end 晚到时空 delta 单独回填到本回合最近思考段；kimi/codex 无此数据走墙钟兑底
- **工具调用聚合组（MessageList 分组渲染层，2026-07-30 重构为「定高活动窗」）**：设计前提 — 工具调用只为提供知情权与情绪价值（感知 AI 在工作），无人逐条细读，且旧版「进行中强制展开 N 行→结束自动折叠」的高度突变会引起页面上下跳动（用户拍板）。连续同类工具仍自动聚合（Explore 组 read/search/fetch；Shell 组 execute；思考段并入组内不切断分组、紧邻前段思考回拉入组），但渲染分三态：**① 进行中 = 定高活动窗 ActivityWindow**（高度恒定不随步数增长）：22px 状态行（BrandSpinner + Exploring/Running 流光动词 + 右侧 mono「N steps · 用时」秒级走表）+ 1px accent 扫描线（.tool-scan 往复扫光，取代整卡 card-sweep）+ 60px（3 行）遮罩视窗 — 内容底部对齐，新行从底部推入、旧行上移溢出顶部被渐隐遮罩吞掉（终端滚屏感，只渲染尾部 8 条）；**② 结束 = 单行摘要 ToolSummary**（「Explored N files · M searches」/「Ran N commands」+ 失败计数），高度突变只在回合边界发生一次；**③ 摘要点击展开完整历史**（用户主动操作允许跳动）：沿用原明细 ToolLine/ShellCard/ThinkingBlock，**命令输出与工具详情的查看入口保留在这里**；**未终态工具卡收敛口径（2026-08-12 设计遗漏补齐）**：回合结束仍未收到终态的工具调用不再**无条件**标取消——仅当回合确为**中断终止**才翻 `canceled`（防组永停进行态；判定 = 用户点过停止 `stopRequested.has` 或 `stopReason` 非 `end_turn`/`background` 黑名单，覆盖 antigravity `failed/usageLimited/blocked`、opencode/codex `cancelled/error/interrupted` 全值域）；**正常收尾**时 task 类卡（`isTaskLikeToolCall`：`toolName==='task'` / `toolKind==='task'` / 带 `content.progress`，覆盖 omp task、kimi KAP / codex subagent 异步子代理父卡）收敛 **completed**（派发即视为 done、真实结果由后续 wait/read 结果卡呈现，不再误标 Canceled）、其余普通卡保留原状态等引擎终态 · **折叠态底部行 = 真正最新（2026-08-12）**：折叠态**刻意不全 render tail（slice(-8)）再靠 overflow 裁顶**——`justify-end` 会把整列钉底，留在 60px 视窗里的「底部第 3 行」是 `tail[len-3]` 而非最新，用户点这个看似「最底」的 Thinking 展开后更行（vitest/build）从下方冒出来，体感「折叠态最新状态不对」；改折叠态**只 render 视窗能放下的最后 N 条**（`slice(-windowRows)`，windowRows = min(tail.length, 3)），bottom-aligned 后底部行严格 = `tail[tail.length-1]` = 真正最新；用户展开（openInTail）时回落 render 全 tail + 解除定高/遮罩让内联正文落地；顶渐隐遮罩触发条件同步改为「折叠态 + tail.length > windowRows」
- **工具行紧凑态样式（CompactRow / ToolLine 统一 20px 行高，2026-07-30 重设计）**：左侧 3px 状态竖刻度（进行中 accent 呼吸 .tool-tick-run（属状态呼吸灯豁免项）/ 完成灰 / 失败红）+ 12px 常规动词（进行中流光，动词过去式映射 toolLabel 已导出供两处复用）+ 11.5px mono 灰淡对象截断 + 右对齐 10.5px 纯数字命中数（不再带 results 后缀）/ 红色 failed；活动窗内工具行纯知情不可展开，独立 ToolLine（mcp/兑底）仍可点开输出；科技感来源从整卡扫光收敛为扫描线 + 刻度呼吸 + 底部推入滚动
- **活动窗内思考行可点击展开（2026-07-30）**：思考 ≠ 工具调用 — 推理是真内容可读，故 Thinking 紧凑行带展开箭头（hover 显现）；因定高遮罩视窗内行内展开会被裁切，推理正文渲染到**视窗下方抽屉 ThinkingReveal**（左竖线缩进、限高 max-h-56 滚动、流式中自动贴底，与 ThinkingBlock 正文同样式）；同时仅展开一条（再点收起/点另一条切换），回合结束活动窗卸载自动复位；空内容思考行不响应点击 · **状态区分 Thinking/Thought for Xs（2026-08-12）**：compact 思考行的动词此前硬编码 "Thinking" 只切样式不切文字，堆叠多条 thinking 时已结束那条与底部进行中那条撞号；现流式中 = "Thinking"（shimmer + accent 呼吸刻度），落幕 = **"Thought for Xs"**（对齐 codex 桌面版，静态灰 + 灰刻度；`durationMs` 缺失的历史数据退回单 "Thought"），与工具行 Running/Ran 同为动词态区分；时长走 `fmtElapsed`（活动窗计时同钟）——**<10s 显一位小数**（0.5s，取整会把 <500ms 显示成 0s、快速思考误导成「Thought for 0s」），≥10s 取整 Ns，≥60s 显 Nm Ns
- **编辑卡片 EditCard（矩形框）**：文件类型品牌色图标（FileTypeIcon 扩展名映射：tsx/jsx=React 原子青、ts 蓝、js 黄、json/css/vue/py/rs/go 等各随品牌色，未知回退灰；已导出可全局复用）+ mono 文件名（悬停全路径）；进行中卡面 accent 扫光（.card-sweep）+ 右侧 "Generating…" 流光；完成右侧 **+N -N 行数变更 + A/M/D 字母徽章**（opencode edit 的 filediff.additions/deletions metadata；write 按 exists 判 A/M、新文件行数用入参内容兑底）；失败 "Failed" / 取消 "Canceled"；点开逐行着色 unified diff（PatchView：+绿 −红 @@ 灰）· **右侧 diff 统计徽章纵向对齐收口（2026-08-12）**：`+N` `-N` 与 `A/M/D` 三者同基线对齐、且与左侧图标/文件名纵向对齐（中英文文件名均成立）——整行定高 `text-[12px] leading-[16px]` + 文件名 span 去自身字号/行高改继承 + 徽章容器 `items-baseline` 兼 `self-center`（行内混排规范：行容器 items-baseline、非文本项纵中）+ 右侧三段统一 `font-mono text-[12px] tabular-nums`；根治旧实现 `items-center` + 容器级 `leading-none` 修混字号（违规）+ truncate 文件名 overflow 非 visible 基线退化为盒底边 + 中文文件名 mono 回退系统中文字体度量不同三层叠加的错位；顺带统一右侧各状态标签（Generating…/Preview/Failed/Canceled）字号到 12px
- **shell 命令条 ShellCard（单行框）**：终端图标 + mono 命令文本 + 右侧状态（Running… 流光 / Ran / 非零退出码 Exit N 红 / Failed / Canceled）；点开实时输出（运行中 metadata.output 流式更新 + 自动追底）
- **内联 To-dos 卡片**（plan 消息，todo.updated 折叠）：头部 ☰ To-dos + 右侧 "N/M done" 进度；条目状态就地刷新 — 待办空心圈 / 进行中旋转 loader / 完成灰色圆圈勾（文字不划线不置灰，用户拍板）；todowrite/todoread 工具行过滤不渲染（卡片已呈现）；与 Composer 上方 PlanWidget 常驻进度条并存
- **底部活动指示器**：旋转 ✳ + "Working…" 流光，**仅静默空窗期显示**（流末尾存在任何可见进行态 — 流式思考/正文、进行中工具、未应答审批 — 即隐藏，避免与各块自带标签同词重复）；prompt 在途（sending）也算进行态，发送到回合开始的窗口期不像死机
- **授权记录不留痕（2026-07-30，用户拍板：授权结果不需展示）**：待处理时流内一行知情提示（BrandSpinner 琥珀 + "Waiting for approval" 流光 + mono 命令标题），底部 PermissionSheet 仍是作答入口；**应答后该行直接从流里移除**（buildStream 过滤已作答 permission + DecisionRecord 兑底返 null），不再保留绿/红结果徽章历史行；数据链路：OpencodeAdapter tool 分支提取 state.metadata（filediff/diff/matches/count/exit/exists）+ toolName 原始工具名透传（明细行动词依据）+ grep/glob 归类 search；错误卡与思考正文长串 overflow-wrap:anywhere 防撑破边框
- **折叠块平滑收展 + 无跳变滚动跟随**（2026-07-29）：所有自动/手动折叠区（Running/Exploring 工具组明细、Thinking 正文、ShellCard 输出、EditCard diff、ToolLine 输出）统一走 `Collapsible` 容器 —— `grid-template-rows 1fr↔0fr` 200ms 高度过渡（无需测量内容高度），完成态自动收起不再整块一帧消失；关闭动画跑完后延时卸载 children，长会话不积压隐藏 DOM · 贴底跟随在原 messages effect 基础上增加 **ResizeObserver 观察内容容器**（ChatView 与 SideChatPanel 各一），动画期间高度逐帧变化持续重贴底部，收起表现为平滑下滑而非跳变、流式增高跟随也更顺；用户上翻阅读时收起发生在视口下方不影响阅读位置，手动折叠上方旧块由 Chromium 原生 scroll anchoring 兜底
- **回到底部悬浮按钮（2026-07-31）**：滚动离底（距底 ≥80px，与贴底跟随同阈值）时消息滚动区底缘中央浮现圆形 ↓ 按钮（Composer 正上方，QuestionPin 同款胶囊样式，与顶部提问胶囊上下呼应），点击平滑滚动回底并立即恢复自动贴底跟随（平滑滚动途中新消息到达由 ResizeObserver 接管直接贴底，不会滚到一半停住）；显隐由 onScroll 的 atBottom state 驱动（stickToBottom ref 的 state 镜像 — ref 不触发重渲染）；切会话时复位贴底状态防上个会话离底态泄漏致按钮误显示；i18n `scrollToBottom` tooltip（zh 回到底部 / en Scroll to bottom）；仅主 ChatView（SideChatPanel/RaceLane 同款贴底逻辑但空间窄，暂未加）
- 审批底部卡（Approve once / Approve for session / Reject）+ **AskUserQuestion 提问卡**（2026-07-29 改版，仿 ChatGPT「Asking questions」：卡外灰色小字「模型提问」标签；深色圆角卡 = 问题标题 + `< 1 / N >` 分页器（多条待处理授权/提问循环切换，授权卡同获）+ × 关闭（取消）；选项纵向列表——序号圆圈 + 加粗名称截断 + hover 箭头，整行点击作答；底部回形针 + 补充说明输入行（提交 = 原文先以 `Other: …` 留档进消息记录（`noteAskUserAnswer`）+ 取消提问 + `enqueueTo` 排入本会话队列、回合后自动派发，有文本时 Skip 变发送钮）+ 圆角 Skip（reject 类选项映射，如 kimi `q0_skip`）；kimi 桥接现为单问题单请求、选项仅 label，无 description/Recommended 数据） · **提问卡可收起（2026-08-12）**：头部新增「收起」按钮（▼，不答复引擎、回合保持等待、可反复收起/展开，真正取消仍走卡片 X）；「稍后决定」（授权卡）与该收起共用 `snoozedDecisions`，被收起的卡经**底部常驻待批复条**恢复——条 = 类型图标（提问 ❓ / 授权 🔑）+ 摘要 + 「回答（单个提问）/ 继续批复」按钮，与上方展开卡同列共存（不再提前 return 顶掉展开卡）、多条追加 `+N` 计数；Esc 对提问卡由「取消」改为「收起」（数字键仍只对展开卡直接作答）；提问到达默认展开、收起为纯内存态不持久化
- **提问流内记录卡 QuestionRecord**（2026-07-29，仿 ChatGPT「Questions Answers」）：ask_user 在对话流的历史记录为独立卡片（To-dos 卡同风头部栏：问号图标 +「模型提问」+ 右侧状态角标：待答 BrandSpinner 琥珀 / 已答 ✓ 绿 / 跳过 × 灰）；卡身保留加粗问题原文 + 一行回答：选项作答 ✓+选项名 / 自定义回答 `Other: 原话`（新增 `answeredNote` 可选字段，只增不删随会话持久化，旧历史无此字段照常渲染）/ 跳过取消灰字「已跳过」/ 待答 shimmer「等待作答…」；授权（permission）记录则不同于提问 — 应答后不留痕（见上「授权记录不留痕」条）
- 任务清单 PlanWidget（sticky）
- **Plan 计划文档卡**（Plan 模式产出的 md 长文本）：卡片内直接渲染 md 预览（限高 + 底部渐隐），点卡在右侧面板开完整预览（预览中卡片收起成单行小条）；卡上支持 复制 / 下载 / **「按此计划实施」按钮收进卡片内部底部**（2026-08-12：原悬浮卡外的按钮移入卡片内，分隔线 + 右对齐、点击 stopPropagation 不误触卡片展开预览；按钮为强调色主按钮（bg-accent 白字 + Play 图标 + 阴影，与右侧预览面板主按钮同款，替代原深灰文字感样式）；预览收起单行小条态按钮也收进小条内（Plan 文字与收缩按钮之间，不再悬条外），收起小条时若右侧 dock 正停在「计划预览」tab 则 dock 一并合拢防空转残留；流式生成中/赛马角色会话隐藏；赛马角色预览改弹窗）；**下载文件名 = 计划标题 + 时间戳**（`标题_YYYYMMDD-HHmm.md`，重复下载不撞名），标题取正文 md 一级标题，无标题时取首个有意义文本行（剥列表/加粗/引用记号截 30 字）兜底，不再千篇一律叫「计划文档」（planDoc.ts `extractPlanTitle`/`downloadMarkdown`，卡片/右侧面板/赛马弹窗三处下载入口共用）；**批注功能（面板内 anchored 批注，2026-08-12 连同一批 QA 收口落库）**：① 正文**选中文字**自动弹批注输入框（absolute 弹窗定位在选区下方、点击外部/Esc 关闭）→ 确认后给被批注文字加**淡雅高亮背景**（accent 混合 12% + 底部 2px 25% 细线，较初期 22%/40% 更淡雅不土黄）+ 右侧**序号圆徽章**（z-10 可点，title 展示批注内容）；② 点徽章**编辑已有批注**（弹窗预填原文、**光标自动定位到文字末尾**而非行首）/ 删除（Trash2）；③ 「**根据批注重审方案**」按钮把累计批注按 `1. 「选中文字」— 批注` 清单发回 AI 重新规划（i18n `planReviewPrompt`），发完清空批注；④ **批注会话级持久化（设计遗漏收口）**：批注原只存组件本地 state、切走会话即丢，现按 `sessionId\0text` 为 key 存**模块级 Map 缓存**，切会话再切回自动恢复、Plan 文本换代自动清空；⑤ **徽章布局让位（设计遗漏收口）**：有批注时 markdown 内容区右侧 padding 扩到 `pr-8`（32px）把 20px 圆徽章让到内容栏外的右侧条里、不再压正文，无批注时恢复 `pr-4`；⑥ 主题适配：弹窗引用文字/placeholder 用主题 token（`text-ink-soft` / `placeholder:text-ink-faint/60`）
- 回合统计行：有真实 usage 显示 ↑上行（含缓存比）/ ↓下行 / t/s / 用时；无真实 usage（kimi ACP 不推 usage_update）时只显用时，不再展示 `~` 估算 token
- **用户气泡图片附件排列对齐输入框（2026-08-12，发送前后布局一致性收口）**：带图提问的历史用户气泡（UserBubble）里的图片附件缩略图（`UserAttachments` + 灯箱）排在正文**上方**、文本在下，与 Composer 输入框一致（输入框图片缩略图本就钉在输入区顶部）——此前气泡先渲染文本后渲染图片，与输入框所见上下颠倒；改动为 MessageItem.tsx UserBubble 一行：`UserAttachments` 移到 `renderUserTextWithChips` 之前
- **复制提问按钮**（2026-07-30，2026-07-31 加文字）：用户提问气泡 hover 时左侧浮现复制按钮（与「回退到此处」纵向堆叠、复制在上回退在下，两钮同款图标+文字样式左对齐），图标后带「复制」文字（复用 i18n `planCopy`），点击复制提问原文到剪贴板，成功后变绿 ✓「已复制」1.5s 后恢复；**常驻可用**（不受会话忙碌/steer/Goal/赛马角色等回退隐藏条件限制）；纯只读 UI 操作不触碰消息数据；i18n `copyQuestion` 词条（zh 复制提问 / en Copy prompt）
- 消息持久化（debounce 写盘）+ 会话恢复：**选中会话即预热引擎**（sessionWarmUp IPC → ensureRuntime + ACP session/resume，取代“首条消息才惰性复活”），模型/思考深度/命令选择器立即就绪
- cron/steer 等 main 侧发起的消息经 `user.echo` 事件回显气泡
- **重启中断任务状态收敛**：运行态实时持久化（session.status 事件即写 meta）；重启后上次仍在执行/待回答的会话自动标**未读**（侧栏醒目提示半截任务）；被打断的进行中工具调用收敛为 **canceled**（灰色 ×，与真正的 failed 红色区分），未应答的权限/提问卡锁定；磁盘文件收敛后回写避免长期留存脏状态

### 4.4 Composer（输入区）
- 功能条布局（左→右）：引擎图标 → 模式（Agent/Plan）→ 权限 → ⚡Swarm → 🎯Goal ｜ 模型 → 思考深度（codex/opencode/omp/kimi）→ 上下文圆环 → 展开 → 发送
- **5 级响应式退避**（控件条宽度收窄时按优先级依次退避，ResizeObserver 断点 730/650/560/470/400px）：①模式开关变紧凑 → ②隐思考深度 → ③隐模型名 → ④隐权限图标 → ⑤隐 Agent/Plan；引擎图标/放大输入框/发送按钮永不退避（Agent/Plan 隐藏后 Shift+Tab 仍可切模式）；权限选择器自 2026-07-31 起恒为图标态（见下），不再参与宽→窄降级
- **输入框动态行高**：默认 2 行，Shift+Enter/粘贴多行时逐行增高，5 行封顶；永不显滚动条（`.no-scrollbar`）；无聚焦高亮边框（始终 border-line 暗边框）
- **未发送草稿按会话保留（2026-07-31）**：输入未发送内容在切走会话时保存、切回时恢复，按会话隔离不跟随到别的对话；因 ChatView 按 `key={activeSessionId}` 整树重建（Composer 本地 text state 必丢），草稿提升到 chatStore 新增 `drafts: Record<sessionId, string>`：Composer 卸载时经 textRef 写回、挂载时作 text 初值恢复；发送后 text 为空串，卸载写回空不残留旧草稿；与回退回填通道 `composerDrafts`（nonce 驱动一次性消费，§4.19）独立不混用；sidechat 分支面板输入框同机制（按分支会话 id 键控）；只覆盖文本正文，图片附件/展开态等其余本地 state 不保留；store 纯内存无持久化中间件，**重启 app 不保留（刻意，天然满足）**
- **ChipInput（contenteditable 输入框）**：拖入非图片文件 → 在光标处插入彩色文件引用胶囊 chip（`</> 文件名`样式）；Ctrl+C 复制/发送时 chip 序列化为纯文本 `文件名(绝对路径)`（拦截 copy/cut 按选区片段序列化）；纯文本粘贴去格式；保留 Enter 发送/Shift+Enter 换行/IME/空态占位符；chip 只由拖拽/划选投递命令式插入不从字符串反解析（回填/清空为纯文本）；**插入点光标记忆**：经 selectionchange 持续快照框内最后光标位置，焦点移去文件预览等外部区域后命令式插入（拖文件/添加到对话）仍回插到原光标处而非追加末尾，且先解析插入点再 focus 避免光标被重置到开头
- **胶囊数据通道分离（2026-08-12，修复切会话/切引擎幽灵文本 + 双显）**：ChipInput 的 `text` value **恒为排除胶囊文本的纯正文**——`emit()` 用 `serialize(el, false)`（此前误用 `true` 把 `name(path)` 混进 value → 草稿保存含序列化文本 → 切会话回填时幽灵路径 + 与重插胶囊双重显示）；文件/文件夹胶囊数据始终走 `onFileChipsChange` 独立通道进 attachments / selections 快照，value 不再承载胶囊内容；`useEffect([value])` 的回写比较口径同步用 `serialize(el, false)` 同口径比对避免打字/插 chip 时误触发重写。**发送取完整序列化**：新增 `ChipInputHandle.getSerializedText()`（`serialize(el, true)` 含 `name(path)`），Composer `send()` 以之生成 msg.text——UserBubble 仍能按 `name(path)` 解析回行内 chip 渲染（发送语义不变，只是取数通道从「text state」改「DOM 实时序列化」）。**回退/队列回填剥离标记**：提问级回退（`composerDrafts`，§4.19）与队列项编辑回填（`TopRails onEditItem`）先经 `stripChipRefs(text, attachments)` 精确移除文本中已知附件路径的 `name(path)` 标记（含尾随 nbsp→空格；图片路径跳过——缩略图不走 DOM chip）再 `setText`，随后 `restorePaths`/`insertFileChip` 重插胶囊，避免旧消息文本里的嵌入式 chip 标记与重插胶囊双显。**文件夹图标保真**：`DraftAttachment` 增 `dir?` 字段，`syncFileChips`（DOM → attachments）/ `restoredFileChips`（草稿恢复重插）/ `insertFileChips`（文件树拖入 `onDrop`）全链保留 dir——此前 DraftAttachment 无 dir，folder chip 切会话/切引擎恢复后统一退化显 `</>`
- **斜线命令菜单（slash commands）**：输入仅为 `/token`（/ 开头、无空格无换行 — 与各引擎「/name 须在消息起始处生效」语义一致；goal 模式不触发）时，输入卡片正上方弹出补全菜单（Codex 桌面版同款），随输入实时过滤（名称精确 > 前缀 > 子串 > 描述命中），分 命令组 / 技能组 / **引擎命令组** 三区，行 = 图标 + /名称 + 描述 + 全局/项目/内置 徽章（tooltip 显示来源文件路径）；↑↓ 循环选择（滚动跟随）、Enter/Tab 插入 `/name ` 并把光标移到末尾（ChipInput.setPlainText 命令式整体替换）、Esc 关闭（记住关闭时文本，继续输入即恢复）、IME 组合中不抢键；候选来自主进程 slashService 只读目录扫描（每次唤起重扫，无缓存）—— skills（目录内含 SKILL.md，frontmatter 取 name/description，容忍 UTF-8 BOM）：全局 ~/.codex/skills、~/.kimi-code/skills、~/.config/opencode/skills、~/.agents/skills，项目级 .codex/skills、.kimi-code/skills、.opencode/skills、.agents/skills；commands（*.md，取 frontmatter description 或首个有效正文行）：全局 ~/.codex/prompts、~/.config/opencode/commands（兼容 command 拼写），项目级 .codex/prompts、.opencode/commands（兼容 command）；按会话引擎过滤可见性（本引擎 + generic，kimi 兼容可见 codex skills — kimi-code dist 实测其内置读取 ~/.codex/skills），同名条目项目级覆盖全局；kimi 自定义 command 走插件清单机制（无目录约定）故 kimi 会话仅列 skills；IPC `slash:list` 通道（cwd + engine → SlashItem[]）
- **斜杠命令跨引擎统一（2026-07-31）**：在上述目录扫描两组外，新增第三组「引擎命令」（⚡ 图标 + 「内置」徽章）：引擎运行时推送的内置命令（claude init.slash_commands 含自定义命令/skills、kimi·omp ACP available_commands、kimi KAP 会话技能全集、opencode 服务端 GET /command）合并进面板（`ui.commands` 从此前“存而不用”转为消费者），与目录扫描项按名字去重（扫描项优先—描述更全且有源文件）；引擎命令按会话隔离（per-session `ui.commands`），切换引擎后不残留旧引擎命令，预热新引擎后 commands.update 自动补上
- **发送侧斜杠路由（2026-07-31，SessionManager.prompt → slashService.routeSlashPrompt）**：针对引擎侧不自行解析 prompt 文本里斜杠的引擎，客户端补齐执行语义：claude / kimi（ACP 内置命令、KAP skill.activated trigger=user-slash）/ omp 均引擎侧原生解析—原样透传；opencode command → 原生 `POST /session/{id}/command`（服务端展开命令模板，adapter.command）；codex/antigravity command → 读 md 模板客户端展开（剥 frontmatter + `$ARGUMENTS`/`$1..$9` 代入，无占位符且带参则追加末尾）；skill（codex/antigravity/opencode）→ 展开为「读技能文件并执行」指令；未知名字原样透传（用户笔误或引擎私有命令不误伤）；contextSeed 首条消息优先于斜杠路由（换引擎后首条不拦截）
- Agent/Plan 分段切换 + **全局 Shift+Tab** 循环切换（window 级监听，焦点在任意处均生效，阻止默认焦点导航）
- Plan 模式：权限选择器隐藏（不再显示底部“只读规划”提示文字，避免切换时输入框上下跳动）
- 权限（Agent 下）：手动审批 / 全自动 / YOLO；**档位图标化（2026-07-31）**：三档各配语义图标 — 手动审批=✋ Hand（举手拦截）/ 全自动=🛡️ ShieldCheck（沙箱内放行）/ YOLO=🔥 Flame（解除沙箱狂奔，与盾牌拉开轮廓差异）；触发按钮**只显选中档图标 + 下拉箭头**（不显标题文字，完整文案进 tooltip）且保持中性灰不着色（避免控件条抢眼）；下拉列表项 = 着色图标 + 标题 + 副标题两行，图标按档位语义着色（询问=info 蓝 / 安全=ok 绿 / 危险=warn 橙，主题 token 跟随深浅色），antigravity 下置灰的「手动审批」项不着色维持压淡禁用态；图标与标题首行垂直居中（text-ui 20px 行高，13px 图标下移 3.5px）
- 引擎徽章（功能条最左，纯品牌图标按钮，tooltip 显引擎名）点击 →「切换引擎继续本对话」：排除当前引擎的其余引擎列表（图标+名字），历史重放式分支到目标引擎（serializeHistory 种子注入，见 §4.8）；**视觉连续（2026-07-31）**：切换后聊天区**原地**追加一条居中分割线 system 消息「⇄ 已切换引擎 A → B，上下文已接续」，历史消息 id 不变（React key 稳定）故内容与滚动位置零跳变，仅引擎徽标随之更新；配合侧栏链折叠（§4.1），用户感知为「同一对话换了引擎」而非新开对话；**空白会话原地换引擎**：一条消息都没有的会话切引擎不 fork（无历史可保、空祖先分支纯属侧栏噪音），主进程直接改当前会话 meta.engine（close 旧引擎 + 重置 engineSessionId/modelId，contextSeed 多根工作区提示保留待注入），不产生分支链、不写分割线，等价于新会话页重选引擎；renderer 同步重置该会话 per-session ui（旧引擎模型/模式/命令残留不误显示）
- ⚡Swarm 开关：发送时注入 AgentSwarm 并行委派提示词
- 🎯Goal（仅 codex，模式开关式）：点图标只切换「目标编辑模式」（不立即提交，输入框占位变「输入目标…」），按发送/回车才把输入作为 objective 提交 codex `thread/goal/set`（等价其 `/goal`）；提交即**乐观置入状态条**（引擎往返/懒启动期间不空窗，真实快照到达后覆盖，失败回滚并向消息流插错误行）；与 Plan **互斥**（进一方自动退另一方；codex 同款：plan 激活时隐藏 goal 状态条）
- Goal 状态条（输入框上方一行小字）：目标文本 + 执行计时 + 中止 / 继续 / 编辑（回填输入框并进目标模式）/ 清除目标（垃圾桶图标）；**计时连续显示**：引擎只在结算点（回合边界/goal 工具调用）推 timeUsedSeconds，两次推送间按本地墙钟秒级外推 + 单调保护（快照到达不回跳），暂停定格、换目标归零；**完成公告时序**：codex 模型先调 update_goal 标完成再流收尾总结，故 🎯 完成公告（目标+真实用时）暂存至该回合 turn.ended 后再插入消息流，排在最终输出之后（空闲时到达则立即插）
- **TopRails 叠层行条卡**（codex 风格）：等待发送 → 待办 → Goal 三行条组成输入框上方的独立窄卡（`mx-4` 较输入框内缩 32px, rounded-t-xl, `-mb-px` 底边与输入框顶边重叠衔接）；三者均无内容时整卡不渲染（plan 可见性与 PlanWidget 同规则：运行中或未全部完成）；待办行条收起态**只显「待办 + 进度 n/m」**、不展示当前任务文本（详情点开展开列表看）
- 上下文圆环：发送按钮旁 SVG 圆环显示占用比例（>65% 黄 >85% 红），点击弹详情卡，确认后触发 compact（kimi 发 `/compact`，codex 调 `thread/compact/start`）；任务进行中点压缩给「本轮结束后再试」提示（不排队）
- **满窗发送确认（2026-08-12 覆盖 busy 场景）**：占用 100%（used/size ≥ 1）时发送强制弹「上下文已满」确认框（CtxFullDialog：先压缩 / 仍然发送 / 取消）；**运行中（busy）发送同样弹**——压缩按钮隐藏、改显「任务进行中，暂时无法压缩」（复用 `compactBusy` 文案），「仍然发送」= 入队（带超窗上下文排队，回合结束后若仍满先清窗再补发，见 §4.5），用户明确知情不再静默绕过
- 压缩可见化（codex；**claude 2026-08-12 加入并即时回灌占用**，详见 §4.12）：压缩过程渲染为工具行「正在压缩上下文…→已压缩上下文」，完成后由下一次 tokenUsage 回填「已压缩上下文：X → Y tokens」（真实释放量；claude 走 compact_boundary/compact_result 自带 pre/postTokens 立即发 usage.update、不依赖下一次 result）；压缩失败以 error 显性化、不再静默
- **图片附件**：拖拽或 **Ctrl+V 粘贴截图**（剪贴板原始图像→写 `userData/pasted/` 临时文件拿路径）→ 输入框**内部顶部 14×14 圆角缩略图**（object URL 预览，免读盘）；点击弹全屏**灯箱放大预览**（遮罩点击/Esc/右上角 × 关闭）；悬停缩略图右上角 × 移除；CSP img-src 含 blob:
- 非图片文件 chip（中性色 border-line + bg-panel，不抢眼）
- **代码选区引用——行内胶囊（§4.7 预览划选投递；2026-07-30 由顶部卡片行改版）**：投递后在输入框**当前光标处**插入行内胶囊 `</> 文件名 #L起-止`（行号 accent 微高亮与普通文件引用区分，title 悬浮显路径+行号），光标落在胶囊后可直接提问；胶囊可退格/剪切删除，删除即同步移除背后快照（onSelChipsChange 存活名单回报，不会发送时夹带看不见的选区块）；序列化为纯文本标记 `文件名#L起-止(绝对路径)`；切会话只刷新名单不误插，队列编辑回填因文本已含标记只回填快照不重复插胶囊；背后仍是**添加那一刻的代码快照 + 绝对路径 + 行号范围**（快照而非发送时重读——AI 改文件后行号不错位；同文件同范围去重）；发送时快照序列化为 `<selection path lines>` + fenced 代码块注入 prompt 最前（上下文在前、提问在后），引导语注明可用 read 工具按路径+行号扩展上下文；**截断保护**（Claude Code 同款 maxSelectionLength=2000）：快照本体不截断、注入时截到最后完整行并标注剩余读法；历史气泡仍回显只读 SelectionChip 卡片（`{EXT} 文件名 #L起-止`，点击弹快照预览浮层、超限带 warn「截」徽标，随 user 消息持久化）；仅胶囊无正文也可发送
- 展开按钮：长文输入大弹窗
- 思考深度选择器（codex/opencode/omp/kimi 会话）：codex 档位取自当前模型 catalog 的 `supported_reasoning_levels`（缺省 low/medium/high/xhigh）；**opencode 档位 = 模型 reasoning variants 键名**（如 none/thinking、low/medium/high/max，无 variants 的模型自动隐藏控件；未显式选择时不下发 variant 跟随 server 默认）；**kimi 档位 = config.toml 模型条目的 support_efforts 声明**（off + 档位，always_thinking 模型无 off；overrides 子块优先；无声明的模型隐控件；下发 = prompt 前 ACP `setSessionConfigOption(configId='thinking')`，旧版 CLI 被拒静默忽略留兼容账）；滑条交互；拉满档（xhigh/max）时轨道金色流光 + 滑块脉冲光环 + 档位文字渐变流光动画（index.css `effort-max-*`）
- 模型选择器（右侧，与思考深度并排）：codex 候选来自 `model_catalog_json`（每项显示 displayName + 上下文窗口如 1M/256K + 图片模态图标），kimi 取 ACP 会话模型；**始终显示实际模型名**（无“默认”占位）；恢复态引擎未起时用持久化 modelId + catalog 兜底；切模型自动校正不支持的思考深度档；热切换（kimi unstable_setSessionModel；codex/opencode 下一 turn 生效）；opencode 用专属完整版选择器（见 §4.14）
- **omp 模型选择器按 provider 分组 + 目录兜底加载态（2026-08-12）**：omp 会话的模型下拉由平铺升级为**按 provider 分组展示**（保持 `available` 顺序），每组带小标题——标题优先内置友好名映射表 `OMP_PROVIDER_LABELS`（google-antigravity→Antigravity / trae→Trae / minimax→MiniMax / ai-server→AI Server / deepseek→DeepSeek / kimi→Kimi / codebuddy→CodeBuddy），未命中回落 `catalog.providerName ?? provider`（新增 provider 无需改码；实因 omp 的 `providerName` 恒为空、provider 是技术 id 故需映射表）；行内上下文窗口照显（omp catalog contextWindow）。**分组 useMemo 必须位于早期 return（模型列表为空时）之前**——切引擎时 `forkToEngine` 把新会话 ui 重置为 emptyUi（models 为空）、引擎尚未推送 models.update 前选择器走早期 return，hook 数跨渲染不恒定会触发 React "Rendered fewer hooks than expected"（回归测试 `Composer.modelPicker.test.tsx` 完整复现切引擎瞬时：全量模型渲染→置空→恢复，修复前精确抛同款错误）。**目录兜底加载态**：omp 引擎启动前 `models.update` 未到，模型列表用 `ompCatalog` 懒加载兜底——目录未就绪、或目录已就绪但引擎尚未上报 available（available 仍空）时，弹层底部显示 BrandSpinner 加载行（当前模型仍可选、全量选项稍后补齐），避免「加载中」过早消失；会话 closed/error 态不显示该行（恢复态未唤醒/引擎出错不应永远 loading）
- **引擎配置刷新（2026-07-28，改配置无需重启应用）**：渲染层唯一重读入口 `chatStore.refreshEngineConfigs()`（复用现有 engineConfigsGet IPC — 主进程本就每次现读磁盘；in-flight 去重，并发调用汇合到同一次 IPC）：模型选择器 / 思考深度选择器**展开弹层时后台自动重读**（不 await 不阻塞交互，store 更新后列表自动重渲染）—— 改 `~/.codex/config.toml` / model_catalog JSON 后点开选择器即见新模型与新默认档；各引擎生效路径：codex/kimi 新会话 spawn 时现读配置天然生效（已开 kimi 会话候选由 CLI 进程内固化，维持新会话生效语义），opencode 走其选择器 ↻ force 重启 serve 链路（§4.14）

### 4.5 发送队列与 steer
- 忙碌时发送 = 入队：发送按钮原位变为入队按钮（Clock 时钟图标，与发送按钮同位同款 accent 实心圆白图标，仅图标 ↑→Clock；无输入时禁用淡化不隐藏，位置不跳动） + 旁置停止按钮
- 新消息入队时队列头部条闪烁 accent 背景反馈（queue-bump 动画，面板常折叠时的可见确认）
- 队列面板（输入框上方，「等待发送 N」可折叠）：
  - 每行常显「✦ 等待中」呼吸动画标识（Sparkles + animate-pulse，文本右侧）
  - 新行入队时从上方滑入淡入（queue-row-in 180ms，仅挂载时播放；拖拽排序/重渲染不重播）
  - 拖拽把手排序
  - 编辑（回填输入框并移出队列）
  - 删除
  - steer：codex 走原生 turn/steer 注入运行中回合；kimi 降级为插队到队首
  - 携带的代码选区（§4.4）：条目显示 `+N 选区` 徽标（悬停列文件名）；编辑回填时恢复为输入框卡片；steer 注入/自动派发时随文本序列化携带
- 跨会话入队 `enqueueTo(sessionId,…)`（`enqueue` 委托之）：提问卡补充说明等场景直接向指定会话排队，不依赖 activeSessionId（sidechat 面板亦可正确入队）
- 回合结束后自动依次派发队首（出错时不派发）
- **回合结束满窗先清窗再补发（2026-08-12）**：队列有消息 + 占用 ≥ autoCompactRatio（默认 90%）时不再直接派发（会把超窗上下文打给引擎、codex 直接报 context 超长）——先同步热切降切（§4.10 满窗降切规则）；新窗口仍装不下 → 发起 `sessionCompact` 并保留队列，压缩回合（各引擎 compact 均带 `backgroundKind:'compact'`）结束后由 background 分支自动补发排队消息；与无队列自动压缩共用 `autoCompactGuard` 3 回合冷却与赛马角色豁免；压缩失败不再静默——对话区插「⚠ 上下文已满且自动压缩失败，排队消息未发送」，队列保留可手动压缩后重试；队列派发逻辑抽为 `dispatchNextQueued` 复用（自动派发 / background 分支 / 排队持久化三处同一出口）
- **排队队列持久化（2026-08-12，不丢排队内容）**：队列为渲染层内存态，应用关闭/闪退即丢——现经独立 outbox 通道落盘 `userData/outbox.json`（主进程 `src/main/outbox.ts`，tmp+rename 原子写；单会话上限 200 条防撑爆；损坏文件丢弃本次恢复不阻塞启动；`outboxLoad/outboxSave` 两 IPC，preload 透传）；`QueuedMessage` 上移为共享类型（`src/shared/types.ts`，preload/main/渲染三端共用，chatStore 保留 re-export，Composer 旧 import 不用改）；`chatStore.init` 与 sessionList/settings 并行读回恢复，**恢复时统一清 `steering` 标记**（重启后引擎进程已死、不再有 `user.echo` 回显，留着会永久卡「引导中」），主进程 load 时校验绝对路径附件不存在则丢弃只留文本（相对路径原样保留）；落盘触发覆盖全部队列变更点——`enqueueTo`/`removeQueued`/`moveQueued`/`steerQueued`、自动派发移除（`dispatchNextQueued`）、user.echo 确认回显移除、删除会话清队列，均 300ms 防抖 + `beforeunload` 兜底 flush；派发语义不变：重启后会话是 closed，恢复队列不自发外发，进会话发消息后回合结束自动派发链路按序补发

### 4.6 执行心跳（网络中断可观察）
- 顶栏运行中显示：绿点脉冲「执行中」
- ≥12 秒无引擎事件：黄色「等待响应 Ns」
- ≥45 秒无事件：红色「疑似停滞 Ns」
- 数据源：任意引擎事件刷新 `ui.lastActivityAt`

### 4.7 右侧图标 rail + RightDock 统一 tab 面板
- **RightDock 统一标签栏（codex 同款 tab 化）**：rail 图标只做入口，面板本体是带统一 tab 栏的 dock——`文件 | 变更 N | Agents N | [终端×n] | [Sidechat×n] | [计划预览] | +` 并列同级 tab（变更/Agents 带计数徽标，数据提升到 dock 层与内容面板共用一份）；动态 tab（终端/sidechat/plan）悬停出 × 关闭，关后激活态落到邻居 tab、全关完自动收起；切会话时 activeTab 失效自动回退首个可用 tab；**“+”菜单** = 新终端（workspace 按根目录逐项列出，首项标 Primary）+ 新 Sidechat 分支；dock 开合走 DockReveal 宽度过渡（grid 列 0fr↔1fr 插值 220ms，中间消息区平滑让位而非瞬移，收起等过渡结束再卸载子树）
- **tab 数量不设上限（2026-07-30）**：tab 栏 `w-0 min-w-full` 不参与撑宽 dock（dock 宽度始终由内容面板决定，多开 tab 不再挤压中间聊天区），装不下时栏内横向滚动且激活 tab 自动滚入视野（scrollIntoView，切换/新建不会“失踪”）；溢出时（ResizeObserver 检测 scrollWidth > clientWidth）栏右侧露出**「全部标签页 ⌄」下拉兑底**：列全部 tab（图标+名称+可关项悬停 ×）、当前项 accent 高亮、点选即跳转；「+」与下拉钉在栏右缘不随滚动走；tab 描述（图标/标签/可关性）集中生成，滚动栏与下拉共用一份
- **dock 左缘统一拖拽把手（2026-07-30；宽度分组记忆 2026-08-11 收口）**：中间区与 dock 的分割线悬停高亮成细线（cursor-col-resize），拖拽调整**当前激活面板**的宽度，按面板类型分组记忆（localStorage）；**文件树/变更与终端共用一份宽度**（`cs.dockWidth`，默认 240 / 200–800，2026-08-11 合并）：files/changes/term 任一 tab 激活时 dock 宽度恒为同一份值——切换不跳宽；任一面板拖动两侧实时同宽并持久化（WorkspacePanel `treeWidth` 与 TerminalPanel `width` 同源 `widths.dock`，内部树宽把手 `onTreeWidthChange` 也写回同一 key）；旧键 `cs.termWidth`（优先）→ `cs.wsTreeWidth` 自动迁移并 clamp 到新上下限；sidechat 380(300–720) / plan 420(320–720) / browser 380(300–720) / computer 380(300–720) 各自独立记忆；文件预览/diff 对照宽度（`cs.previewWidth`，280–720）与树宽独立分栏；各内容面板宽度改为受控 props（取代写死宽度与 sidechat 面板内部专属把手）；中间列 340px 保底，窗口过窄时改由 dock 一侧收缩
- 文件（工程树 + 预览/编辑，写入有 workspace 边界检查）；**多根展示（2026-07-30）**：workspace 会话列出全部项目根目录——每个项目一个可折叠分组（VS Code 多根风格，默认全展开，primary 带徽标、cwd 强制置首），单根外观不变；顶栏单根显目录名、多根显「N 个项目」；fsTree/预览编辑保存的边界校验按**归属根**判定（ownerRoot 前缀匹配，Windows 大小写不敏感）；预览随 AI 编辑/回退**实时重读盘刷新**；编辑态有未保存草稿且 AI 改了同一文件 → 顶部冲突提示条（加载 AI 版本 / 保留我的），保存或切文件后清除；**文件树支持拖放导入**（从资源管理器拖文件/文件夹进树 → 拷贝导入到 primary 根目录并刷新；拖入时描边高亮 +「松开导入到 XXX」提示；fsImport IPC 递归拷贝，逐个尽力单个失败不阻断）；**文件行尾 git 状态徽标**（主进程 `git status --porcelain -z -uall` 逐根采集合并，非 git 目录静默无徽标）：未跟踪 `??` 归一化为 **U**（不直接露 `?`，VS Code 惯例），按状态分色 —— 新增 U/A 绿 / 修改 M 琥珀 / 删除 D 红 / 重命名 R 蓝，未知码回退灰（不用 accent —— 金色主题下与 warn 近似会混色）；**`-uall` 必须**（2026-08-12）：默认 `normal` 模式把整棵未跟踪子目录折叠成一条 `?? dir/`，丢叶子路径 → 新建目录里的新文件不挂 U、目录级汇总随之失效；`-uall` 一次列全每个叶文件，.gitignore 已挡掉 node_modules/build 等大目录不担心性能；**目录级变更指示**（2026-08-12）：`dirsWithChanges` 按叶文件路径**前缀汇总**出所有含变更后代的目录（子节点未展开也照常显圆点，IDE 风）——目录含变更 → 行尾 `bg-warn` 圆点；文件名/目录名按状态染色（active 用 text-ink / 文件走状态色 / 目录走 `text-warn/85` 暖色 / 多根项目 header 同享），文字色由内部 span 接管防按钮态类压扁状态色；**文件类型图标（2026-08-12）**：树叶文件图标由单一 FileText 升级为按类型派生——`FileIcon`（`src/renderer/src/components/workspace/fileIcons.tsx`，lucide `File*` 系列 30+ 形状 + 主题语义色五档 accent/ok/err/ink-soft/ink-faint，浅深模式 CSS 变量自动切换、不引第三方图标集）：三级查表 = 精确语义文件名（package.json / tsconfig* / vite.config.ts / tailwind.config.js / .gitignore / LICENSE / README / AGENTS / Dockerfile / .env 等 ~50 个）→ 扩展名（ts/tsx/js/json/md/html/css/py/go/rs/vue/png/mp4/zip/yml/toml/lock/pem 等 ~100 个）→ 兜底 FileText；目录仍 Folder/FolderOpen 单色不染色；active 文件叠加 text-accent 高亮覆盖
  - **编辑态行号 gutter 三合一渲染（2026-08-12，CM line-markers）**：编辑态（CodeMirror）行号列由 `LineGutterMarker` **每行注入**统一渲染「行号 + 14px 图标槽」——结构 = 行号 span（tabular-nums）+ 图标槽 span 14px（可折叠行内含 chevron，不可折叠空槽纯占位 → 列宽恒定）。根因修复（原实现仅在 `diffClass || canFold` 时注入 marker 且 `toDOM()` 只输出 fold 图标）：CM6 `lineMarker` 机制 = 行已有自定义 `toDOM` marker 就不再画默认 NumberMarker 行号 → 这些行缺行号、fold 图标被 `flex-end` 挤到行号位（用户视角「折叠按钮跑到行号里」）；且 marker 从未设 `elementClass`，`cm-diff-gutter-*` 色条从未生效。现 diff 色条经构造函数 `this.elementClass = diffClass`（inset box-shadow 画色条不占布局宽）挂到 gutterElement className；gutterElement `padding: 0 8px` + 无 gap + 图标槽固定 14px，与预览态 NumberedSource `px-2 + w-3.5` 像素一致 → 切换编辑/预览行号列宽度恒定不跳动
  - **编辑态代码折叠机制（2026-08-12，CM6 foldService + gutter 点击 + 键盘）**：编辑态支持「语法树折叠 + 缩进兜底」两级折叠——① **缩进折叠兜底 `INDENT_FOLD`**（`foldService.of` 注册进 `editExtensions`）：语法树无可折叠节点（纯文本 / 未知扩展名 / 语法折叠失效）时按**缩进启发式**折叠——header 行 `indent>0` 且非空时向下累计空白行与「缩进更深」行，直到首个缩进 ≤ header 的非空行，返回 `{from: lineStart, to: end}`（end 未推进返回 null）→ **任意文本文件都有折叠能力**；② **折叠入口三合一**：**gutter chevron 点击**（`FOLD_CLICK` = `EditorView.domEventHandlers({mousedown})`：命中 `.cm-foldMarker` → 经 gutterElement index 反查 lineNo（**不移动光标**）→ `foldedRanges` 查 `line.to` 是否落在已折叠 hidden 段（是 → 派 `unfoldEffect` 展开；否 → `foldable` 查可折叠范围派 `foldEffect` 折叠）——判定逻辑与内置 foldGutter 点击同款、自动开关）+ **键盘**（`foldKeymap` 保留；`foldGutter` 扩展移除——折叠图标已合并进行号列，避免与自定义 marker 双渲染）+ 原生 `codeFolding` 语法折叠（有语言支持时按语法树）；③ **`foldedLinesField`**（StateField）：跟踪已折叠 header 行号集合——`foldEffect` 增 / `unfoldEffect` 删 / `docChanged` 全复位（保守防行号错位），`buildLineMarkers` 读它决定 chevron 方向（已折叠 → chevron-down "Unfold line" / 未折叠 → chevron-right "Fold line"）；④ 折叠状态变更（foldEffect|unfoldEffect）与 diffRebuild / docChanged 同触发 gutter 标记重建，图标实时翻转
  - **git 行级变更标记仅色条无行背景（2026-08-12，用户拍板）**：编辑态 A/M/D 行不再加整行淡背景（`cm-diff-line-add` / `cm-diff-line-mod` 行背景装饰全部移除，`deco` RangeSet 恒空但保留接口消费），只留左侧 gutter 色条（A 绿条 `cm-diff-gutter-add` / M 琥珀条 `cm-diff-gutter-mod` / D 红条 `cm-diff-gutter-del`，经 elementClass 生效）——未选中时行无背景色干扰（全新的 A 行同样不加绿底，用户两次明确：M、A 都不要），变更识别全靠色条，与预览态 pv- 一致
  - **编辑态选区 = 行级逐行高亮替代 CM 字符级矩形层（2026-08-12，主题一致化设计遗漏收口）**：编辑态（CodeMirror）文本选区的视觉由 CM 默认「字符级矩形层」替换为**行级逐行高亮**——新增 `SELECTION_LINE_HIGHLIGHT` ViewPlugin（`src/renderer/src/components/workspace/FilePreview.tsx`）：给选区覆盖的每一行挂 `.cm-selected-line` 行装饰（`Decoration.line`），背景色在 CM_THEME 的 `.cm-selected-line` 定义（`color-mix(in srgb, var(--brand-hi) 18%, transparent)`）——宽度自然等于 `.cm-line` 内容宽度，深浅主题自适应（暗色 `#f6e2a4` → 淡雅奶金 / 浅色 `#c99d3f` → 柔暖金）；CM 默认字符级矩形层 `.cm-selectionBackground` 用**同深度选择器**（须匹配基础主题 `.cm-scroller .cm-selectionLayer .cm-selectionBackground`，否则基础主题特异性更高覆盖不掉）双态置 `transparent`。根因 = CM 基础主题自带固定浅蓝字符矩形 + 原 `.cm-selectionBackground: var(--accent-soft)` 字符级底色在暖金主题下生硬（用户反馈「选中行样式和主题不匹配」）；光标所在行（非选区）仍走 `.cm-activeLine`（`--ink` 5% 极淡中性提亮）——选区高亮（brand-hi 18%）与当前行高亮（ink 5%）两语义分离不混淆。主 fork 分支 `FilePreview.tsx` 与预览态 `NumberedSource` 的划选「添加到对话」 `::selection`（§4.4）互不影响（编辑态走 CM decoration、预览态走 DOM 原生选区）。
  - **行号栏不做活动行高亮（2026-08-12，主题一致化设计遗漏收口）**：`CM_BASIC_SETUP.highlightActiveLineGutter: false`——CM6 basicSetup 默认开启该项，会给光标所在行的行号槽套上 CM 内置 light 主题的浅蓝背景（`#e2f2ff`，CSS 变量约束不到、与暗色主题违和）：文件打开光标落第 1 行 → 第一行行号即见一个突兀浅色块；选区多行时 cursor head 所在行底部行号被额外「点亮」，体感像多出一个无意义标识。现关闭后：活动行提示只保留正文区 `.cm-activeLine`（`update` 事件里 `color-mix(in srgb, var(--ink) 5%, transparent)` 极淡提亮，已有主题适配、语义充分），行号列不再与正文重复点亮，对齐 VS Code 行为（gutter 不单独高亮活动行）。
  - **编辑态查找/替换面板 = 主题化 VS Code 风格浮动小部件（2026-08-12，主题一致化设计遗漏收口）**：编辑态（CodeMirror）Ctrl+F / Ctrl+H 查找/替换面板由 CM 默认面板替换为**自绘 VS Code 风格浮动面板**（`cmFindPanel.ts` `vsFindSearch()` = `search({ top:true, createPanel })`；样式 = `FilePreview.tsx` CM_THEME 的 `.cm-vsf-*` 类）——此前 CM 内置搜索面板控件走自带 light 主题固定浅蓝色（CSS 变量约束不到、与暗色主题违和，用户反馈「按钮没匹配主题色」）、checkBox/toggle 与按钮纵向不在同一中线（QA 反馈）；现面板 absolute 浮于编辑器右上角（`.cm-panels-top` 容器 `pointer-events:none` + 面板自身 `pointer-events:auto`、z-30、bg-panel 底 + border + 阴影 + 6px 圆角），结构 = 左上 chevron 展开/折叠替换行（展开态跨会话记忆）+ 行1「Find 输入框（内嵌 Aa/ab/.* 三态切换按钮 + 匹配计数）+ ↑ ↓ + ×」+ 行2「Replace 输入框 + 替换 + 全部替换」；全控件吃主题 token——输入框 `--bg-input` 底 + `--line` 描边 + `:focus-within` accent 描边，内嵌 toggle 激活态 accent 底/描边（color-mix）、非激活 ink-faint，计数 `--ink-faint` / 无匹配 `--err` 红，图标按钮 hover `--bg-hover`，关闭按钮 hover err 红，匹配高亮 accent——深浅主题自适应；行/面板容器 flex `align-items:center` 统一中线，toggles 与图标按钮、输入框（line-height 20）同一中线对齐不偏移。`.cm-textfield` / `.cm-button` 类仍保留（accent-soft 主题化兜底，供其余 CM 面板）。
- 审查变更（**接受/回退**，保命级）：列出本会话 AI 编辑过的文件（M/A/D 徽标 + 真实 +/- 行数，主进程 ChangeTracker 台账驱动）；每行悬停 ✓接受（保留改动、停止跟踪）/ ↺回退（还原到编辑前）；头部「全部接受」/「全部回退」（回退全部两次点击确认）；点文件行开左侧 **before/after diff 对照**（LCS 红绿着色、双列行号，见同类 StructuredDiff）
  - 基线机制（**影子 git 快照**，对标 opencode Snapshot）：每 root 一个独立 GIT_DIR（`userData/shadow-git/<hash>`）叠在工作树上，不碰用户 .git、非 git 目录也可用（自带 info/exclude 排除 node_modules 等 + 尊重工作树 .gitignore）；会话首个回合开始（AI 未动手）`add -A + write-tree` 拍**基线 tree hash**（含用户未提交手改，race-free）；回退 = `git checkout <hash> -- <file>`（不在快照=删新建）；行数/类型 = `git diff --cached --numstat/--name-status`；shell/命令改动无 fileChange 事件 → 回合结束快照 diff 扫尾补登记；台账仅持久化 `{baselineHash, touched[]}`（`userData/changes/<id>.json`，轻量非全文），**app 重启后仍可回退**
  - 多会话共编同一文件：各会话持自己的不可变基线 hash，回退互不打架；文件名旁黄色「N 会话」徽标提示；共编文件的单文件回退需**两次点击确认**（会影响所有会话）
- **预览态（只读 NumberedSource）代码折叠（2026-08-12）**：源码/纯文本只读预览按行折叠（md 渲染预览态不支持）——**折叠点 `buildPreviewFoldRanges`**（1-based `{start,end}`，end=隐藏区最后一行）三级判定：行尾 `{`/`(`/`[` 块起始符 → `findClosingBrace` 括号深度归零定位闭合行（不闭合退化缩进法）；`:` 结尾冒号分块（Python/YAML/TOML 等）→ 缩进法；无块起始符的缩进行 → 缩进法（header 之后累计空白行 + 缩进更深行，至首个缩进 ≤ header 的非空行）；`indent=0` 无块符不折叠 → 任意文本均可折叠。**交互**：行号列可折叠 header 行挂 ChevronDown 按钮（`fpFoldRegion` tooltip、hover 提亮）→ 折叠后该区收敛为**单行**（行号 + ChevronRight，`fpExpandRegion` tooltip），gutter 列宽不跳；代码列折叠区同步收敛为单行按钮 **「⋯ N hidden」**（`fpExpandRegion`，hover 高亮，占 1 行），展开恢复逐行渲染（`splitHighlightLines` 行段标签自平衡——跨行 token 每行独立可折叠、颜色连续）。折叠状态 = 组件局部 `folds` Set（`toggleFold` 切换），文件切换/内容刷新自动复位；**与编辑态折叠状态互相独立**（编辑态走 CM foldState、预览态走本地 Set，互不干扰）
- **预览划选「添加到对话」**（VS Code Copilot 同款交互）：源码视图鼠标/Shift+方向键划选几行 → 选区末端浮出 **accent 胶囊按钮**「添加到对话 + 行号徽标 L起-止」（与发送钮同一品牌主操作色、同色柔光投影，140ms sel-pop 弹出、hover 提亮、按下微缩；absolute 定位随内容滚动；mousedown preventDefault 保住选区；选区折叠/转移/文件刷新自动收起；拖出代码区钳回 <pre> 内）→ 投递为该会话输入框光标处的**行内胶囊**（§4.4）；行号由 DOM Range 的 textContent 偏移换算（跨 highlight.js token 准确；终点在某行第 0 列不计该行——Claude Code 同款规则；截掉末尾多选的换行使快照与行号自洽）；md 渲染预览/编辑态不支持（行号无意义）；配套全局 `::selection` 半透明主题色（25% accent，代码高亮 token 透过选区仍可读，五套配色自动跟随）替换浏览器默认蓝色选区
- Agents（子代理活动卡片，按 title 前导动词匹配）
- **内嵌终端（多实例 tab）**：真 TTY 终端作为 dock 的同级 tab（不再开外部 PowerShell/cmd 窗口）；**支持同时开多个**：渲染进程 store 台账 `terminals`，主进程 PTY 按终端 tab id 管理；rail 终端钮默认在 **primary 根目录**（workspace 首目录 = 会话 cwd）新开/激活最近终端，tab 栏“+”菜单可选 **workspace 任一根目录**再开一个；tab 标签显示文件夹名、悬浮显全路径；非活动终端 tab 用 hidden 保活（xterm 实例不卸载，切回时滚动缓冲不丢），关 tab 才 dispose PTY，删会话同步清理其全部 PTY；后端 @lydell/node-pty 真 ConPTY（预编译 N-API 二进制，Electron 33 免 rebuild，无需本机编译器），前端 xterm.js + fit；支持颜色/光标定位/TUI(vim)/resize 同步；终端主题读 CSS 变量跟随应用配色；app 退出全部 kill + orphanSweep 覆盖；打包 asarUnpack 原生 .node；**终端输出 URL 可点击（2026-08-12）**：hover 下划线高亮 + 点击经 window.open → 主进程 shell.openExternal 交系统浏览器（仅放行 http/https）；由 xterm 自带 `WebLinksAddon` 换为自定义 `TerminalLinkProvider`（terminalLinks.ts，`term.registerLinkProvider`），保留视觉折行拼接并补齐**硬换行断行 URL 续接**——引擎/CLI 或粘贴把长 URL 断行时整条跨行拼接可点（最多跨 4 个后续逻辑行、长度上限 2048、点击续行也命中），续接保守规则（URL 特征字符开头/URL 味 token 才拼）防止误拼两句不相干的话；移除 `@xterm/addon-web-links` 依赖，详见 terminalLinks.test.ts
- 开分支 sidechat（所有会话可用）：rail 钮**每次点击都新建一个独立分支 tab**（不复用已有分支），悬停按钮即预热父引擎（fork 免等唤醒）；关 tab 即删除该分支会话（阅后即焚，详 §4.8）
- **rail 顶部首个按钮折叠/展开整个右侧面板区**（rail 图标列常驻不折叠；开着显 PanelRightClose、收起显 PanelRightOpen，按钮固定占位、激活态高亮）；展开回最近激活 tab，chat 会话无 tab 时直接新开 sidechat；折叠停在 plan tab 时清 planPreview 防自动重弹

### 4.8 sidechat / 分支
- kimi：ACP `unstable_forkSession` 实测 **-32601 未实现** → 降级「新 session + 历史重放」（serializeHistory 种子一次性前缀）
- codex：原生 `thread/fork`
- **历史种子最大化保真 serializeHistory（2026-07-31 重写，fork 降级 / 换引擎分支 / 回退到提问 三处共享同一通道）**：旧版「只留 user/text + 尾部 12K 硬截断」升级为四级保真——① 覆盖全部消息类型（工具轨迹：工具名 + 目标文件 + `+N/-N` + exit code + 命中数 + 失败/中断态；最终计划快照；权限决策；AI 提问与用户回答；错误；系统公告；仅 thinking/turn_end 不入 — 跨模型重放易被模仿且无信息量，与 oh-my-pi 跨 provider 丢弃 thinking 取舍一致）；② 分层压缩（最近 6 轮全保真含工具输出/patch 预览，更早轮次瘦身）；③ 预算 12K→40K，超预算从最早轮整轮省略但**留提问摘要行**（「最早 N 轮已省略，其间用户问过：…」）不默默蒸发；④ 会话概览头置顶列出全程改动过的文件清单（早期轮次即使省略这条关键线索也不丢）；注入文案声明「历史工具调用与文件改动已真实执行完毕，勿重复执行，磁盘以当前实际内容为准」防新引擎重复劳动
- 客户端复制消息文件，分支立即可见完整历史；打开即预热分支引擎（sessionWarmUp）
- **多实例 + tab 化宿主**：分支挂在 RightDock 统一标签栏（store `sidechats` 为分支 id 数组，一个主会话可同时开多个分支 tab）；新建时**乐观先弹「分支创建中…」占位 tab**（fork/引擎唤醒后台跑，完成后原地替换为真实面板，占位宽度对齐真实面板不跳动；用户中途切走则不强制跳回）；**关 tab = 彻底清理该分支**（删除 fork 会话，引擎/消息/侧栏一并移除）
- **「只读分支」说明不再常驻面板头部**：鼠标悬浮其 tab 标签（及“+”菜单的新建项）时以 tooltip 展示；面板头部整体移除，标题/关闭由 tab 栏接管，省出的空间给消息流
- 面板宽度由 dock 左缘统一拖拽把手调节（300–720px，localStorage 记忆，见 §4.7；2026-07-30 取代原面板内部专属把手）；开合动画统一由 dock 的 DockReveal 宽度过渡承担
- mini composer 底缘与主输入框纵向对齐；含模型选择器（同主 Composer 兑底逻辑）+ 思考深度滑条（复用主 EffortPicker，align=left，codex/opencode/kimi 会话显示）；输入框行高与主输入框一致（2 行起 5 行封顶、无滚动条）

### 4.9 定时任务（Cron）
- 左下角入口 → 管理模态：列表（启停开关 / cron 表达式徽章 / 立即运行 / 编辑 / 删除）+ 新建表单；（2026-08-12）标题动态「新建定时任务 / 编辑定时任务」，Prompt + 附件用 Composer 同款输入卡片
- 5 段 cron 表达式（支持 `* , - /`），零依赖自写匹配器（`cronMatch.ts`，17 用例单测过）；保存时校验，非法表达式给中文错误；渲染层 `nextRunAtAny` 取最早下次运行（MissionControl 与标题徽标共用）
- 触发：独立任务（无 `sessionId`）每次新建无头会话（⏰ 前缀标题）执行 prompt，完成/失败系统通知，记录上次运行时间与结果
- **会话内绑定任务（2026-08-12，`CronTask.sessionId`，详见顶部追加）**：任务绑定某对话后触发时在该对话里继续 prompt（沿用其引擎/模型/思考/工作目录、上下文延续，任务自身 engine/modelId/effort/workspaceId 被忽略）；会话忙碌（starting/running/awaiting）跳过该次触发（只记 lastRunAt、不算失败不通知）；删除会话主进程级联清理其绑定任务（`cron.deleteBySession` 于 IPC sessionDelete handler 防孤儿），绑定会话已删时运行兜底降级为独立任务
- **多时间点（2026-08-12，`CronTask.crons: string[]`）**：一个任务可配多个时间点、任一命中即触发一次（`cron` 字段保留为首条镜像兼容旧数据）；save 归一化 `crons` + 逐条校验（空列表报「至少需要配置一个时间点」）
- **可视化建时配置（2026-08-12，`cron/CronBuilder.tsx`）**：预设模板 + 多条时间点 chips（同模板自动去重合并、点击 chip 文字原地改时间、× 删除）+ 添加按钮；高级区 weekdays/日/时/分/interval；原生编辑多行「一行一条」逐行校验（合法绿/非法红摘要）；下次运行预览
- **主题化时间选择（2026-08-12，`cron/TimePicker.tsx`）**：替代无法主题化的 OS `<input type=time>` 弹层——时/分双列滚动 + 实时预览 + 保存，样式同 Composer Dropdown 族；管理面板与构建器共用
- **面板增强（2026-08-12，ScheduledView）**：Prompt + 附件为 Composer 同款输入卡片（图片缩略图钉 textarea 顶部、**Ctrl+V 粘贴图片**、回形针加文件、整卡可拖拽、非图片内联 chip）；思考深度 **EffortSlider**（镜像 Composer：最左=跟随默认，档位数据源 race/modelCatalogs 按引擎+模型解析，不支持档显示提示）；运行位置（无/工作区/自定义目录）；保存 busy + 防连点
- **对话页入口（2026-08-12，ChatView）**：① 标题右侧定时任务徽标——只读指示本对话挂了 N 个定时任务（CalendarClock + 等宽数字，仅绑定任务>0 时显示），hover 显示数量与最近触发时刻（`nextRunAtAny`）、点击打开本会话任务列表；② ⋯ 菜单「添加定时任务」（`openCronForSession`：新建表单预填绑定该对话并**锁定引擎/模型/思考/运行位置四段**「只配计划」，顶部绑定信息卡）+「查看本会话定时任务」（`openCronListForSession`：列表按会话过滤、无任务也弹窗空态告知、可「显示全部任务」）；③ 新建态 Esc/X 直接关面板（不残留列表弹窗），编辑既有任务 Esc 保留草稿退回列表
- **fork / 切引擎迁移确认（2026-08-12，CronMigrateDialog）**：普通 fork（`forkSession`）与有历史的会话切引擎（`forkToEngine` 产生新分支、`!inPlace`）时，源对话有绑定任务 → 弹「定时任务迁移」三选确认框：移动到新对话（改绑，始终一份）/ 复制到新对话（另存一份，提示双份触发）/ 不迁移（默认）；**20 秒倒计时自动采用默认（不迁移）**，Esc/背景同默认；原地换引擎（空会话同 id）任务自动跟随不弹；复制迁移置空 id 由主进程生成新 id 并另建附件副本
- **附件持久化归属（2026-08-12）**：任务附件复制持久副本到 `userData/cron-attachments/<taskId>/`（已消失源丢弃）；幂等重存仅对任务**自有**托管目录复用（`isOwnManagedAttachment`），来自其它任务托管目录的路径当普通数据源重拷——保证「复制迁移」的任务附件独立，原任务删除（连带清其附件目录）不拖走副本
- （2026-08-12）任务与表单 i18n 文案键 cronNewTitle/cronEditTitle/cronField*/cronStrip*/cronMigrate* 等（zh+en）

### 4.10 设置（全页，按类别分栏）
- **全量实时保存（2026-07-29）**：无草稿快照、无底部保存钮；单一数据源 = store settings，顶层 `commit(patch)` 传入各面板（PaneProps = { settings, commit }），每个控件改动直接按字段 patch 经 saveSettings 浅合并写盘；历史教训：旧版草稿机制（打开时 structuredClone + 保存钮整体回写）会把其他面板的即时改动冲掉（实测：隐藏模型后点保存被重置），故彻底移除草稿而非打补丁
- **设置页导航分栏（2026-08-12）**：类别导航 = 通用 → 权限 → **引擎分组**（组标题可点 = 总览页，下挂每引擎子页按 engineOrder 列）→ **工具分组**（组标题可点 = 总览页，下挂每工具子页）→ 上下文 → 赛马 → 通知 → 快捷键 → **存储 → 关于**；存储（数据目录 + 程序日志成对收纳）从引擎分组之前**移到关于之上**；权限页内部顺位 = 默认模式（Agent/Plan，`defaultPlanMode`）→ 默认权限模式（`defaultPermissionMode`）→ 工作区信任 → 敏感目录权限表（fsGuard）
- **工具分组（2026-08-12，对照引擎分组拆分，单页过长治理）**：原「工具」单页拆为分组——组标题可点 = **工具总览索引页**（`ToolsOverviewPane`，各子页卡片式入口：图标 + 名称 + 一行提示 + 右箭头），下挂 6 个子页，子页导航各带独占图标与 hint（`TOOL_CATEGORIES` 单表驱动 id+标签+hint+icon，菜单滑动高亮胶囊与页面 h1 对其同效）：① 浏览器 / 桌面控制（browser use + computer use 总开关、浏览器实例 managed·everyday、navigate 域名白名单、可挂载引擎矩阵）② 桌面萌宠（`settings.pet` 覆盖/仅桌面/关）③ 视觉 MCP（Vision Bridge）④ MCP 服务器（注册表 + JSON 批量导入 + 引擎配置导入）⑤ 技能（托管 + 投影 + 发现接管 + 清理）⑥ **标题生成**（`settings.titleGen`，自通用页迁入，见下条）
- **标题生成（2026-08-12，`settings.titleGen`，自通用页迁入工具分组独立子页）**：program（程序内标题）/ AI（自动生成）两态；AI 态下配置 baseUrl / apiKey / model 三字段，新建会话标题按生成（i18n titleGen* 键承载 UI 文案）
- 通用：界面语言（简体中文/English 即时切换）/ 明暗模式与配色主题 / 发送键 / **引擎列表顺序（2026-07-30）**：五引擎行列表（序号 + 品牌图标 + 名称 + 上移/下移钮）自定义引擎在全局所有选择列表中的展示顺序，统一生效于：新会话页引擎切换、侧栏快捷创建引擎菜单、Composer「换引擎继续聊」列表、赛马角色引擎下拉（发起面板/调参弹窗/设置赛马页）；新建会话默认选中排序首位的可用引擎；持久化为 settings.engineOrder（读取端消毒：剔非法 id + 去重 + 缺失引擎补末尾，新版本加引擎老配置自动补全；渲染层统一入口 EngineIcon.tsx `useEngineOrder()`）/ 自动压缩阈值（关闭 / 50/60/70/80/90/95%，默认 90%；占用达阈值时于回合边界自动压缩，绝不打断进行中回合）/ **满窗降切规则**（`{匹配模型 → 降切为}` 规则表可视化增删，默认内置 k3 256k → k3；达压缩阈值且当前模型命中规则时改为热切目标模型而非压缩，2026-08-07 起主判定前移 usage.update 事件驱动、即时热切不打断回合，对话区插系统提示行；模型名词元通配忽略大小写与分隔符，详见顶部 2026-07-29 / 2026-08-07 追加）
- 模型：CLI 配置只读快照 + 每引擎协议路由开关（详见顶部 2026-07-27 重大变更）；**opencode 卡片内含模型展示管理**（2026-07-29，详见 §4.14）；本页 ↻ 一次点击同时刷新本页快照与全局 codex 目录/默认思考档（与 Composer 选择器同源于 refreshEngineConfigs 同一次读取，天然一致，见 §4.4）
- 通知：任务完成 / 提问（审批与 AskUser）/ 报错 三开关（2026-08-12 起语义微调：被开关放行的事件先落应用内通知中心永不丢，OS toast 仅在窗口未聚焦时弹、聚焦期改由渲染层气泡表达——详见 §4.27）；顶栏铃铛随时可看全部通知并点击定位会话
- 关于：版本信息
- 密钥 safeStorage（DPAPI）加密存储；renderer 只见掩码；掩码回写自动沿用旧密钥

### 4.11 主题与窗口
- 二维主题：**明暗模式**（浅色 / 深色 / 跟随系统）× **配色主题**（Notion 米白默认 / Solarized 暖阳 / Everforest 森林）；均为阅读向色板，每套含明、暗两个变体（各 16 个 CSS 变量）
- 跟随系统：渲染进程 `matchMedia('(prefers-color-scheme: dark)')` 实时监听切换；主进程建窗时用 `nativeTheme.shouldUseDarkColors` 一次性解析
- 主题属性挂 `<html>` 的 `data-palette`/`data-mode`（非根 div）：portal 到 body 的弹层（WorkspaceDialog 等）也继承主题变量；`:root` 回退 = notion 浅色防首屏闪烁
- 无边框 titleBarOverlay：标题条与窗口控制按钮颜色随主题即时联动（`windowTheme.ts` 按 6 组 palette-mode 配色 + themeSync IPC 推送已解析外观）
- 旧扁平 `theme` 字段自动迁移：notion/light → 浅色+notion，dark → 深色+notion；选择入口：设置页「明暗模式」「配色主题」两个选项 + 侧栏齿轮子菜单分组单选
- **按钮 hover 统一背景色（2026-07-29 用户拍板，推翻同日早前「悬浮描边品牌化」决策）**：所有可点击按钮 hover 一律背景色变化（hover:bg-bg-hover，可配 hover:text-ink），**禁用 hover:border-accent 悬浮亮品牌色边框**（用户：黄色边框难看；共清理侧栏新会话/总控台钮、新会话页三卡、赛马各钮、MissionControl chips 与卡片、选区胶囊、提问序号圈、ErrorBoundary 等 19 处）；两类 accent 边框场景不受此限：输入框聚焦态 `focus:border-accent`、常驻选中态（border-accent / ring-accent 表示当前选中项）；卡片型按钮可叠加 hover:shadow-md 增强可点感；危险操作保留语义色 hover（warn/err）
- 顶部 40px 全局拖拽条
- 单实例锁；退出防孤儿（所有引擎子进程 + 代理 + cron 随 app 关闭）

### 4.12 引擎层
- **kimi 双通道（2026-07-31，详见 §4.26）**：kimi 会话优先走 **KimiKapAdapter（KAP：`kimi web` REST /api/v1 + WebSocket）** —— 原生 goal/steer/fork/compact/plan_mode/swarm_mode/真实 usage/独立 thinking/skill 斜杠命令/子代理可视化/附件真上传，全面补齐 ACP 通道缺失或模拟的能力；KAP 起不来（未安装/无 web 子命令/端口探测失败）时**会话级降级到 KimiAdapter（ACP）兜底**，降级只在会话启动时发生、不做回合中热切；已有引擎历史的 ACP 会话粘性不迁 KAP（跨引擎代际 v1/v2 resume 必丢上下文）。设置 `kimiPreferKap`（默认开）可强制走 ACP。
- KimiAdapter（ACP，降级兜底通道）：initialize / session new-resume / prompt（附件 resource_link）/ 取消 / 模型热切 / 权限模式 / 审批与 AskUserQuestion 桥 / think 标签拆分 / usage / slash 命令透传 / compact(`/compact`)
- CodexAdapter（app-server v2）：thread start/resume/fork / turn start-interrupt-steer / item 事件映射（agentMessage、reasoning、commandExecution、fileChange、mcpToolCall、webSearch、collab）/ 审批 server-request 应答 / plan / tokenUsage / effort / compact / 权限模式映射（default=on-request+workspace-write，plan=read-only，auto=never，yolo=danger-full-access）；模式切换附带 `thread/settings/update` **热同步线程存量策略**（initialize 开 `experimentalApi`；goal continuation 等引擎自发回合不走 turn/start 传参、只认线程存量设置，不同步则切 YOLO 后续跑仍按旧策略弹授权；旧版 codex 无此方法静默降级）；**多根 workspace 沙盒放行（2026-07-30）**：adapter 新增 `extraWritableRoots`（SessionManager 建 adapter 时现读当前 settings 的 workspace folders、过滤掉 cwd 传入）—— ① 主通道 thread/start 随参 `runtimeWorkspaceRoots=[cwd,...其余根]`（codex ≥0.144 原生实验字段，替换语义须含 cwd、绝对路径）；② spawn 级 `-c sandbox_workspace_write.writable_roots=[...]` 兜底旧版（源码确认新版 legacy 播种路径仍生效）；③ setMode 热切的 sandboxPolicy 带 writableRoots 防切换丢根，并修正 tag 命名：`thread/settings/update` 的 SandboxPolicy.type 是 camelCase（workspaceWrite/readOnly/dangerFullAccess）而非 thread/start 的 kebab-case，此前发 kebab 反序列化静默失败、模式热切从未真同步过沙盒策略（SANDBOX_POLICY_TAG 映射表）；冒烟探针 `.dev/workdir/probe-writable-roots.mjs`（0.144.4/0.146.0 实测通过）；**引擎自发回合（goal continuation / compact / review）完整生命周期**：turn/started 推 turn.started+running（主进程据此拍变更基线），结束发 `stopReason='background'` 的 turn.ended（无 usage 统计）+ 恢复 idle + 清 activeCodexTurnId；授权应答后无论哪类回合都把状态从 awaiting 拉回 running/idle；background 消费方约定：渲染端不产统计行/不派发队列/不触自动压缩（防压缩死循环），主进程不弹「任务完成」通知，赛马不误交卷
- OpencodeAdapter（HTTP + SSE，详见 §4.14）：共享单例 serve；session create/resume（服务端持久化直接续接）/ prompt（逐条带 model+agent+variant，**只以 SSE `session.idle` resolve 回合**，HTTP 响应仅作错误通道）/ abort / 原生 fork(`/session/{id}/fork`) / compact(summarize) / 权限模式映射（default→build agent，plan→plan agent，auto/yolo→build + adapter 自动应答权限 once/always 不弹窗）；SSE part 全量快照→自算增量 delta；steer/goal 不实现（UI 自动隐藏，opencode 无原生 steer，官方 CLI 也是串行队列）
- OmpAdapter（ACP，详见 §4.17）：initialize / session new-load(resume)-fork（均原生）/ prompt（附件 resource_link + effort→thinking 直发降级）/ 取消 / 模型热切（unstable_setSessionModel→set_config_option 双路径）/ set_mode plan↔default / 审批与 ask 桥 / background 自发回合收尾 / 命令黑名单 / 虚拟 URL 过滤 / compact(`/compact`)；approval/精细思考档走 spawn flag（见 §4.17 映射表）；**多根 workspace 原生接入（2026-07-31）**：adapter 新增 `extraDirs`，spawn `omp acp` 时逐目录追加可重复 `--add-dir`（源码验证：omp 的 ACP session/new 无多根字段，但 acp 子命令收进程级 --add-dir → baseOptions → 该进程创建/加载的每个会话；本程序每会话一个 omp 进程，进程级即会话级），目录进 omp 路径白名单 + 系统提示词 `<workspace-roots>` 区块，并随会话 header 持久化、resume 后合并恢复
- **ClaudeAdapter（Claude Code CLI，stream-json 常驻进程 `-p --input-format/--output-format stream-json`；认证真源 = CLI 自身 keychain，程序只读快照不写 ~/.claude）** · **compact 后上下文占用即时回灌（2026-08-12，设计遗漏收口）**：`compact_boundary`（manual `/compact` 的 compactPromptActive 分支）与 `compact_boundary`/`compact_result`（auto-compact 分支）携带的 `compactMetadata.postTokens` 此前只做「已压缩上下文：X → Y tokens」文案——而 claude `/compact` 回合 `result.usage` 全 0（handleResult 的 `usageAllZero` 兜底跳过 `usage.update`）、auto-compact 普通回合中段触发同样等不到下个 result → `lastApiInputTokens` 停压缩前高位、`ui.usage.used` 陈旧 → 下回合发送误弹「上下文已满」（Composer.ctxFull）且 tryContextFallback 按陈旧 used/size 连环误触发。现两条路径统一调 `applyCompactTokens(post)`：`post` 存在且 ≥0 → `lastApiInputTokens = post` + 当 `lastContextSize > 0` 时 `emit usage.update(used=post, size=lastContextSize)` 立即刷新（ContextRing 落真实压缩后读数、ctxFull 阈值不再命中、autoCompactGuard 见下降即解除 3 回合冷却）；`post` 缺失 → 只清零 `lastApiInputTokens`（不发 used=0 的 usage.update 防瞬显空窗）由下一条 assistant `message.usage` 覆盖，绝不残留压缩前高位。回归测试 5 例见 `ClaudeAdapter.test.ts`（manual / auto-compact / compact_result 子类型 / postTokens 缺失 / lastContextSize=0）。
- **codex-server Chat↔Responses 转换器 SSE 事件级摘要日志（2026-08-12）**：`ChatSseToResponsesSse` 增可选 `logEvent` 回调（只记块级摘要：seq / len / contentLen / reasoningLen / toolCalls / 内容 sha1 短哈希，`[DONE]` 单记），仅 DeepSeekV4 流式转发路径启用发 `writeLog('info','[DeepSeekV4] SSE 事件摘要')`，不记正文——专为区分「上游网关已重复 / 本转换器重复 / codex CLI 接收累加重复」三态设计（正文重复类问题重演时数 hash 序列即可定位）；同改修复首 chunk 丢正文缺陷（原 `!started` 分支 return 丢弃首块 content/reasoning/tool_calls）。⚠ 改在运行版 `D:\demo\ai-server\codex-server.js`，项目资源版 `resources/ai-server/codex-server.js` 未同步（`AiServerHost.materialize()` 从 resources 复制到 userData 运行，两版待合并）。
- 内置 ai-server：resources/ai-server（上游 codex-server.js 原样 + config.js env shim），启动时复制到 userData 运行，key 只经 env 不落盘，仅 loopback 白名单，quota-guard 等团队功能关闭
- 协议自动路由：第一个 `openai_chat` provider 喂转换槽（KIMI_*），第一个 `openai_responses` provider 喂直通槽（MINIMAX_*）
- 多模型目录：codex `config.toml` 的 `model_catalog_json` 声明的 JSON（相对路径相对 CODEX_HOME），`engineConfigs.ts` 解析出每个模型的 slug（=codex `model` 参数）/ displayName / context_window / input_modalities / supported_reasoning_levels；`visibility:hidden` 跳过；直连模式候选 = 目录全部 slug（无目录回退 config 默认 model）；启动时读一次，改目录需重启应用
- kimi config.toml `type` 映射：openai_chat→`openai`，openai_responses→`openai_responses`（双协议均实测可用）

### 4.13 打包
- `npm run dist` → `dist/CyberSlots-0.1.0-win-x64.zip`（约 110MB，免安装）
- electron-builder：zip target + ai-server extraResources + `signAndEditExecutable: false`（规避 winCodeSign symlink 权限问题）+ `asarUnpack: **/@lydell/node-pty*/**`（内嵌终端原生 .node 必须解包才能 dlopen）
- 打包版数据目录重定向 exe 同级 `./data`（app ready 前 setPath）

### 4.14 opencode 引擎（第三引擎，HTTP + SSE）
- **接入形态**：全部 opencode 会话共享一个懒启动单例 `opencode serve`（opencode 官方设计即单实例按请求 `x-opencode-directory` 头路由多目录）；不连接外部已运行实例
- **OpencodeServerHost**：主进程自选空闲端口显式传入（不用 `--port 0` 的 4096 优先语义，避免与用户自跑的 opencode 抢端口）；每次启动随机生成 `OPENCODE_SERVER_PASSWORD` 注入 env，全部请求带 Basic 鉴权头（serve 不设密码时 127.0.0.1 无鉴权，本机任意进程可驱动）；stdout 就绪行解析 + `/global/health` 双确认；进程退出走「error 态 + 下次操作懒重启」（不做周期健康守护）；PID 入 orphanSweep
- **OpencodeEventHub**：每 directory 一条上游 SSE `/event`，按事件 properties.sessionID 分发到各 adapter；断线 250ms 退避重连 + 20s stall 看门狗；引用计数归零关连接
- **崩溃恢复**：opencode 会话服务端持久化，engineSessionId 重启后续接；手杀 server → 会话报错 → 再发消息 ensureLive 自动重启续接；空闲时停机（如强制刷新重启 serve）只转 closed 懒唤醒态不报红错；回合中停机才报错并结束等待防队列卡死
- **多根 workspace 会话级权限预放行（2026-07-31）**：opencode 引擎侧无多根概念（单 directory/worktree 边界，根外访问触发 external_directory 权限审批默认 ask）— adapter 新增 `extraDirs`，建会 body 携带每目录一条 `{permission:'external_directory', pattern:'<dir>/*', action:'allow'}` 规则（会话级 ruleset 经服务端 merge 后 findLast 优先于 agent 默认的 ask）；pattern 用正斜杠 `dir/*` 即可覆盖整棵子树（源码确认 Wildcard.match 把 `*` 展开为跨斜杠 `.*` 且双侧反斜杠归一化，Windows 路径直接命中）；resume 路径不经建会 body → 改 `PATCH /session/{id}` 合并注入（目录集可能在两次启动间变过，merge 重复无害，失败静默——兜底是权限卡照弹）；旧版 server 不认 permission 字段时退回空 body 重试不阻断建会
- **权限事件双版本契约兼容（2026-07-31）**：1.17.x 发 `permission.updated`（Permission 对象，permissionID/response 字段），1.18.x 改名 `permission.asked`（Request 对象，无 title、callID 下挂 tool，应答回声改 requestID/reply）— adapter 两套事件名/字段兼容取值，升级 server 后权限卡不消失
- **POST 通道失败≠回合失败（网关掐长连接兼容，2026-08-12）**：opencode 双通道架构里 POST message 只是**错误通道**、SSE 的 `session.idle` 才是回合成败唯一真源；第三方中转网关（如 one-api.example.net 等 reverse proxy）会在大约 5 分钟掐断 POST 长连接（undici `fetch failed`/ECONNRESET），但 SSE 输出流独立存活、LLM 仍正常输出——旧实现把地面 POST 失败当回合失败、1500ms 宽限后 SSE idle 未到就 `finishTurn('error')`，导致**误报「发送失败」+ 回合提前以 error 收尾 + `chatStore` 按 `stopReason==='error'` 吞掉排队消息不自动补发 + 中止图标变灰成发送钮**（实测两次误报回合 = 308435ms/307696ms 精确撞 5 分钟线、误报后 ~22ms SSE `prompt turn completed` 正常完成）· 现改 `reportTurnChannelFailure` 为**循环活性监听**：POST 失败后 1500ms 宽限 → 先看 SSE 自回合起是否有新事件（`lastSseEventAt` 时间戳），有即静默放行交回 SSE idle 收尾（绝不提前 finishTurn、排队消息不被 error 吞）；仅当 SSE 连续 5 个 2s 观察窗（约 10s）无任何事件（真断连/僵死）才 emit error + `finishTurn('error')`，观察窗中 SSE 一恢复立刻放行· `errMsg` 递归展开 `err.cause` 显式标注底层原因（如 `fetch failed ← connect ECONNRESET`），替代原只看 `err.message` 的单层信息 · 真僵死兜底保留：turn watchdog（30min 无活动 abort）+ server host 退出兜底 · 判定不影响 opencode 官方 server 直连形态（无网关无掐断、该路径天然不触发）· 回归测试 12 例覆盖宽限内 idle / SSE 活跃 / SSE 停摆判错 / 中途恢复放行四分支（`OpencodeAdapter.test.ts`）
- **用户中止 stopReason 区分（2026-08-12，原设计遗漏）**：opencode abort 后 SSE 流事件顺序为 `error → session.idle`，`finishTurn` 仅看 `turnHadError` 一律报 `stopReason='error'`——赛马编排器 `runTurnWithRetry` 把 `error` 当瞬时错误自动重试，用户手动点停止反而触发自动重来；现新增 `cancelRequested` 标记（`cancel()` 置 true，`runTurn` 重置 false），三个 `finishTurn` 调用点（`session.idle` / `onExit` / `reportTurnChannelFailure`）据此优先报 `'cancelled'`；看门狗超时走独立 `sendAbort()` 不设标记仍报 `error`（引擎异常非用户操作，允许重试）；与 KimiKapAdapter 的 `mapStopReason('aborted'→'cancelled')` 和 AntigravityAdapter 的进程杀死路径对齐，四引擎 cancel 语义统一
- **模型/凭据哲学（用户已拍板）**：本程序**不做任何 provider 连接/管理**；模型目录只消费 `GET /config/providers`（= 已连接+启用的可用集：zen 免费模型**免登录开箱即用**、opencode.json 自定义模型、已 `opencode auth login` 的 provider；绝不用 `/provider` 的 models.dev 全目录）；新增 provider 引导用户去 opencode CLI 操作
- **完整版模型选择器**（OpencodeModelPicker，opencode 会话专属）：搜索框 + 收藏星标（localStorage）+ 最近使用（localStorage，最多 5）+ 按 provider 分组 + 上下文窗口/图片模态图标；**列表过滤隐藏黑名单模型**（bySlug 用全量目录 — 当前已选模型即使被隐仍能解析显示名；底部「已隐藏 N 个」入口跳设置）；**不展示「免费」标签**（自定义 provider 的 cost 0/0 是未定价兑底非真免费，归一化层对 source=custom 且 0/0 抹成 undefined）；**详情卡从弹层右侧浮出**（hover/当前模型：能力 Tool calling/Reasoning/附件、输入→输出模态、$/1M 价格行只陈述事实（In $x · Out $y / 未定价）、上下文、思考档位）；底部静态引导「连接更多 provider：终端运行 opencode auth login」；**刷新按钮 ↻ = 重启 serve 再拉目录**（opencode 无配置文件 watcher，运行中实例握旧快照，改 opencode.json 后仅重拉无效）
- **模型 id 规范**：复合 slug `providerID/modelID`；跨引擎 fork 继承的无 `/` 旧别名判无效强制重置（首选 zen 免费模型），防止 prompt 不带 model 时 server 静默用自己默认模型
- **catalog IPC**：新增 `opencodeCatalogGet` 通道，主进程代理 /config/providers（renderer 不直连 serve 端口，server 密码不出主进程）；按 server 代次缓存
- **设置页 opencode 区块**：CLI 安装状态/版本、opencode.json 存在性 + 引导文案；无路由开关（opencode 不经 ai-server 协议代理）；**模型展示管理（2026-07-29）**：手动加载 catalog（不被动启动 server）后展示 openchamber 同款黑名单管理区 — settings `opencodeHiddenModels` 存 slug（providerID/modelID）数组、默认空=全显示、只影响本程序内展示不写 opencode 配置；provider 可折叠分组（组头显「可见/总数」计数，全隐时警示色）+ 每行眼睛开关（整行可点，隐藏行 45% 透明保留可恢复，眼睛常驻可见 hover 提亮）+ 组头 hover 浮现「全部隐藏/全部显示」+ 搜索过滤（搜索时自动展开全组）；改动即时写盘，保存时顺手清理 catalog 已不存在的残留 slug；赛马 useRoleCatalogs 的 opencode 选项与默认模型兑底同样只取可见集
- **sidechat**：opencode 复用 kimi 同款 SIDECHAT_GUARD 只读指令前缀软约束（plan agent 会写计划文件，无 read-only 硬隔离）
- **探针**：`scripts/probe-opencode.mjs` 全链路契约实测（端点/SSE 事件枚举/permission 应答/fork/resume，1.17.18 验证通过）；依赖 `@opencode-ai/sdk@^1.18.5`（与 openchamber 同版，仅作类型见，实现走裸 fetch 按探针实测的 legacy 端点）

### 4.15 回合导航刻度条（TurnRail，codex 桌面版同款）
- 对话区左缘纵向居中一簇横线刻度，每轮问答对应一根；**超过 3 轮问答（≥4）才出现**，3 轮及以下完全不渲染
- 无悬浮默认态：全部 12px、28% 透明度的低调小灰线；仅当前轮（随滚动联动：视口 35% 高度线之下的最后一轮）以 14px、50% 透明度微弱提亮，无突兀白色长条
- 悬浮交互（鱼眼波形）：悬浮刻度变长变亮（28px / 90% 透明度），邻近横线按与焦点的距离以高斯衰减 `e^(-d²/3)` 不同比例跟随变化（近高远低）；宽高与透明度均走 260ms `cubic-bezier(0.22,1,0.36,1)` 过渡，鼠标在刻度间滑动时波形焦点平滑游动
- 悬浮浮出该轮缩略卡（提问 + 回答首个 markdown 标题 + 纯文本摘要，摘要经 strip 代码块/图片/链接/列表/引用等标记，220ms 延时收起便于移到卡片上）；点击刻度或卡片平滑滚动定位到该轮问答
- 颜色用主题变量 `var(--ink)` + 透明度插值，暗色主题呈浅灰白线、亮色主题呈深灰线，全色板自适应，告别硬编码纯白扎眼
- 轮数超过 24 时均匀抽稀为 24 根刻度（首末轮必保留），滚动联动与点击跳转映射到最近刻度
- 刻度数据：每轮 = 一条 user 消息 + 同 turnId 首条 text 回答；乐观写入的 user 消息（turnId=-1）与引擎 user.echo 按文本去重；锚点 = 消息包装 div 的 `data-msg-id`；ResizeObserver 跟踪流式输出/折叠展开导致的高度变化重测偏移
- 实现：`src/renderer/src/components/TurnRail.tsx`（挂载于 ChatView 消息滚动区左缘）；i18n 词条 `turnRailJump` / `turnRailPending`（zh+en）

### 4.16 用量统计与供应商套餐余量
- **入口**：侧栏左下角、设置齿轮**左侧**，`CircleGauge` 圆形仪表盘图标（用户否决折线图 — 仪表盘才有「用量/额度」语义）；**悬浮**（180ms 延时）弹精简小窗，**点击**才打开全屏大窗
- **悬浮小窗**（256px，fixed 锚在侧栏左下角上方 — absolute 右对齐按钮会向左伸出窗口左缘被裁，实测踩坑）：今日用量（请求次数 / 消耗 Tokens 总・↑上行・↓下行）+ 分隔线下已配 key 供应商余量行；打开时拉当天聚合 + 余量
- **大窗 UsageView**（全屏覆盖层，SettingsView 同款返回交互）：
  - 顶栏：引擎筛选分段按钮（全部 + codex/opencode/omp）+ 时间范围选择器
  - 时间范围：当天/1d/7d/14d/30d 预设 + 自定义面板（起止日期时间字段、42 格日历跨月导航、起止端点高亮与范围染色、「结束时间跟随当前时刻」每秒 tick、起止倒置自动交换/校验）
  - 汇总卡：总消耗 Tokens（大数 + ≈万级换算）/ 总请求数 / 新增输入（上行减缓存）/ 输出 / 缓存命中 / 缓存命中率进度条；**不展示任何金额字段**
  - 使用趋势：**自绘 SVG 面积折线图（零图表库依赖）** — 左轴 tokens 三序列（输入/输出/缓存命中，渐变填充 + 中点贝塞尔平滑），右轴请求次数橙色虚线；悬停基准线 + 逐桶明细浮层；空数据居中提示；ResizeObserver 自适应宽度；打开期间 30s 自动刷新
- **数据链路（零新增存储）**：主进程 `SessionManager.usageStats`（IPC `usage:stats`）扫描 `userData/messages/*.json` 里的 turn_end 统计行（inputTokens/outputTokens/cachedInputTokens），按 sessions.json 的 engine 归属过滤；跨度 ≤24h 按小时桶、>24h 按本地日历天分桶（本地午夜反查索引，避开 DST），空桶补零；按文件 mtime 缓存抽取行防每次重析
- **kimi 排除规则**：kimi 无可靠真实 token 上报（仅字符数估算）→ 对话统计行不显示任何 token 数（只留用时），聚合一律跳过 kimi 会话，筛选器不列 kimi
- **供应商套餐余量**（`providerQuota.ts`，IPC `usage:provider-quota`，接口口径对齐 cc-switch，全部 Bearer apiKey）：
  - Kimi For Coding：`GET api.kimi.com/coding/v1/usages` — limits[].detail=5小时窗、顶层 usage=周窗，limit/remaining 换算已用%
  - MiniMax：`GET api.minimaxi.com`（国际站 `api.minimax.io`）`/v1/api/openplatform/coding_plan/remains` — model_remains 取 model_name=general，剩余%反转为已用；周窗仅 current_weekly_status=1 时展示
  - DeepSeek：无 token plan，`GET api.deepseek.com/user/balance` 展示余额（balance_infos 的 currency/total_balance）
  - **key 探测**：kimi config.toml `providers.*.api_key` / codex config.toml `env_key` 环境变量 / opencode opencode.json options（支持 `{env:NAME}` 模板）+ auth.json，按 baseUrl 域名归类；**key 只在主进程使用，IPC 结果不含密钥**；5 分钟 TTL 缓存 + in-flight 去重；只返回探测到 key 的供应商（没配 = 不展示整个区块）
  - 展示：`5小时 X% ⏱4h7m · 7天 Y% ⏱1d2h`（已用% 按 <70 绿 / ≥70 橙 / ≥90 红），DeepSeek `余额 ¥…`；重置倒计时 >24h 显示 Nd Nh 否则 Nh Nm
  - **纵向对齐**：大窗 roomy 宽松模式（每时间窗定宽 w-52、标签/百分比各 w-12 定宽成列，多供应商行同类元素对齐）；小窗紧凑模式每时间窗独占一行同样定宽对齐（w-11）
  - 大窗独立「套餐余量」卡片带强制刷新按钮（跳过缓存）：刷新期间 BrandSpinner 持续转、完成即停（最短 600ms 保证命中缓存瞬回也可见），期间禁点防重复请求
- **Antigravity 当前账号 + 分组余量（本对话新增）**：小窗与大窗的余量区在 kimi/minimax/deepseek 行之外，额外显示**当前登录的 agy 账号邮箱 + Claude 组 5小时/7天额度剩余量**（带重置倒计时；账号行不带引擎图标，纯文字标签）；Gemini 组额度在主进程数据源头过滤，**所有展示位（悬浮小窗/用量大窗/切号弹窗/设置页账号卡片）一律不显示**；分组名同样不展示（用户只用 claude，「Claude and GPT」字样在窄卡片只会被截断）— group 字段在主进程直接归一为时间窗标签（5小时/7天，与 kimi/minimax 行措辞对齐），所有展示位直显该标签；数据走新 IPC `agyActiveQuota`（只查 keyring 侧活动账号、1 次网络往返，区别于切号弹窗扫全导入池的 `agyQuota`，同 60s TTL 缓存）；无活动账号则整行隐藏；百分比为「剩余」语义（区别 kimi/minimax 的「已用」，显式加「剩」前缀，配色 >30 绿 / 10–30 橙 / <10 红，同切号弹窗）（实现：`agyAccounts.ts` parseQuotaGroups 源头过滤+归一 + `UsageQuota.tsx`）
- 实现：`src/main/usage/providerQuota.ts`、`SessionManager.usageStats`、`src/renderer/src/components/UsageView.tsx`（大窗+趋势图+日历选择器）/ `UsageQuota.tsx`（入口按钮+小窗+QuotaRow+useProviderQuotas + `AgyQuotaRow`/`useActiveAgyQuota` agy 账号余量行）、`agyAccounts.queryActiveAgyQuota` + IPC `agy:active-quota`；i18n `usage*` / `quota*` / `quotaLeft` 词条（zh+en）

### 4.17 omp 引擎（第四引擎，Oh My Pi，ACP）
- **接入形态**：每会话 spawn 一个 `omp acp` 子进程（ACP ndjson stdio，复用 kimi 的 `@agentclientprotocol/sdk` 基建）；Windows 原生单 exe（`%LOCALAPPDATA%\omp\omp.exe`，不依赖 bun/node），解析顺序：设置显式路径 → 安装器默认位置 → PATH
- **能力面**（probe-omp-findings 实测）：原生 `session/fork`（sidechat 真分叉，不降级历史重放）/ `session/load` resume / plan 只读模式（set_mode plan↔default 运行时可切）；approval 精细控制不在 ACP 运行时面 → **spawn flag 承载**（default→`--approval-mode always-ask`，auto→`--approval-mode write`，yolo→`--auto-approve`；中途切 auto/yolo 需重开会话）
- **多根 workspace 原生接入（2026-07-31）**：其余根目录走 spawn 级可重复 `--add-dir`（ACP session/new 无多根字段，但 acp 子命令收进程级 flag；本程序每会话一进程，进程级即会话级），omp 侧进路径白名单 + 系统提示词 `<workspace-roots>` 区块，随会话 header 持久化、resume/fork 后合并恢复；目录增删后懒唤醒/重启自动生效（SessionManager 现读 settings），未重启前由 contextSeed 公告过渡
- **思考档动态**：无模型时 configOptions 仅 off/auto；带 `--model` spawn 后值域扩展出目录 thinking[] 精细档（如 deepseek → off/auto/high/max）；适配器 effort 策略 = 原值直发 set_config_option，被拒降级 auto；Composer/赛马的档位选项 = off/auto + 目录精细档，非 reasoning 模型隐控件
- **usage 优先级**：prompt 响应真实 usage（inputTokens/outputTokens/totalTokens/cachedReadTokens）> usage_update 快照 > 字符估算；用量统计纳入 omp（不适用 kimi 排除规则，筛选器列 codex/opencode/omp）
- **后台自发回合**（异步 task/jobs 结果注入、auto-compact）：无活跃 prompt 时的内容事件合成独立回合，1.5s 静默后 `turn.ended(stopReason='background')` 收尾——对齐 codex 约定，赛马阶段机/通知抑制自动生效
- **安全防护**：虚拟 URL（agent:// pr:// conflict:// local:// xd://）双重过滤（适配器 mapLocations + SessionManager noteEdit）不进 ChangeTracker 台账；斜杠命令黑名单（share/export/stats/computer/browser/join/collab/say 等 GUI 不适用项不进菜单）；魔法关键词（ultrathink/orchestrate/workflowz）输入框检测到独立词时显琢珀色提示条（不拦截）
- **新 UI 形态**（omp 首发、引擎无关可复用）：
  - TaskCard 子代理进度卡（toolName='task' 或带 progress 分派）：运行中卡内最新进度行就地刷新 + 展开看尾部输出，完成后显 yield 摘要；卡头常驻「子代理免审批」警示（omp 对 headless 子代理强制 yolo，plan 模式除外）
  - 编辑卡 `proposed` 两阶段预览态（ast_edit 预览→resolve 落盘）：琢珀色「预览待确认」标签，落盘前可先看 diff；重启 reconcile 收敛 proposed→canceled
  - 工具输出图片（generate_image/inspect_image）：卡内缩略图 + 全屏灯箱
  - toolKind 动词表扩展：lsp→Inspected、debug→Debugged、browser→Browsed、eval/python→Evaluated、hub→Coordinated、web_search→Searched web 等
  - ⌥ 引擎图标（Option 符号自绘 path，currentColor 随主题）
- **模型目录**：`omp models --json` 主进程代理（IPC `ompCatalogGet`，进程级缓存 force 重拉）；实报字段 selector（即 slug）/thinking[]/reasoning/cost；自定义 provider（~/.omp/agent/models.yml）与内置目录自动合并；无凭据时空目录→引擎默认兑底；**Composer 模型选择器按 provider 分组展示 + 目录兜底加载态（2026-08-12）**（详见 §4.4）
- **赛马集成**：RACE_ENGINES 含 omp；只读角色走真 plan 沙箱（readOnlyMode 非 kimi 分支），**不进 needsGuard prompt guard 名单**；思考档下拉 = off/auto + 目录精细档
- **设置页 OmpConfigCard**：安装状态/版本（pin 基线 17.1.8，不一致时琢珀色契约漂移警告）、CLI 路径、~/.omp/agent 存在性、模型目录加载/重拉；常驻行为提示（子代理免审批/魔法关键词）；只读不写 ~/.omp
- **引擎选项全局显示 + 按安装状态置灰**：chatStore.engineAvailability（refreshEngineConfigs 派生：opencode/omp 真实 CLI 探测，kimi/codex 配置存在性近似；null=未探测不置灰）；六处入口：欢迎页 tab（默认选中不可用时自动切首个可用）/ 侧栏 EnginePick / Composer 换引擎菜单 / 赛马三处下拉（option disabled + 「（未安装）」后缀）；置灰样式 opacity-40 + cursor-not-allowed + tooltip
- **引擎选择顺序统一**：codex → opencode → kimi → omp（欢迎页/侧栏/换引擎菜单/RACE_ENGINES 四处）
- **探针**：`scripts/probe-omp.mjs`（ACP 全面契约）；地面真值 `docs/probe-omp-findings.md`（含二次实测补正 §9）

### 4.18 总控制台（Mission Control）
- **卡片状态徽章（发送在途 / 启动中语义，2026-08-12）**：徽章文案此前只看 `meta.status`（`idle/closed` 兜底显「已完成」），而「进行中」泳道还受渲染层乐观 `sending[id]` 驱动——发送后到引擎回 `starting/running` 前（IPC 往返、冷启动并发软限排队、agy 预检、斜杠路由、变更快照等），卡片在「进行中」泳道却显「已完成」。现 `SessionCard` 增 `dispatching = sending && (status==='idle'||status==='closed')`：徽章显「正在启动」（i18n `startingEngine`，starting 样式 accent 脉冲点）；`live` 纳入 dispatching（活动行 / 停止钮可用）；`busyUi` 纳入 dispatching → 状态图标用品牌三星动效 BrandSpinner（awaiting 保持 CircleHelp 黄问号）；引擎回 `starting/running` 切「执行中」，发送失败 `sending` 复位回真实状态。
- **入口与路由**：侧栏顶部新建会话钮右侧 LayoutDashboard 图标钮（带待处理数红色角标）；`chatStore.dashboardOpen` 驱动，无活动会话/赛马时占据主内容区（路由优先级 RaceView > ChatView > MissionControl > NewSessionView）
- **三列看板**：进行中（running/starting/sending）/ 等你处理（awaiting/error）/ 最近完成（按最后活动时间倒序 cap 30，前 12 张懒水合消息详情）；列头带计数徽章（等你处理列计数并入被打断数）；各列独立空态文案；全空时 EmptyHero 落地页（新建会话 / 发起赛马两个 CTA）
- **chained 分支链折叠（2026-08-12，设计遗漏收口）**：切引擎分支（`chained`）在数据上是独立新会话、但视觉上“接管”父会话（同一条对话只显示链上最新叶子）——`visible` 先经 `collapseChainedAncestors` 沿 `parentId` 链折叠所有 chained 分支的祖先，看板每条对话只显示链上最新叶子；否则父子同标题平铺两张卡，且子分支活动经 `bumpSessionChain`（§4.1）冒泡父 `updatedAt`，早已完成的父卡会被顶到「已完成」列顶部并显示「刚刚」。普通 fork（`␂` 前缀、`chained` 未设）不算接管，父卡保留。
- **被打断分区块（2026-08-12）**：带 `interrupted` 标记的会话从 inbox 拆出独立区块，插在决策赛马卡之后、inbox 主体之前（琥珀小标题 + 计数徽标 `bg-warn/15 text-warn`，与 inbox 主体 `border-t` 分隔）——inbox 只留等待权限/出错，被打断的单独收纳；键盘流（j/k/Enter）也把 interrupted 卡排在决策赛马之后、inbox 之前；列头 count/highlight 一起并入
- **过滤与搜索**：workspace/Projects/Chats 过滤 chips（带计数）+ 标题关键字搜索框（`/` 快捷键聚焦）
- **卡面直批**（SessionCard，全部操作不必切入会话）：
  - permission 待审批：卡面直接列选项钮（复用 permission.request 的 requestId+options），一键批准/拒绝；`a` 快捷键 = 选中卡按默认 allow 项批准（defaultAllowOption）
  - ask_user 提问：选项按钮直接上卡面作答
  - steer 追加指令：卡内展开输入行，运行中会话注入当前回合（codex 原生 steer）或排队到回合后；队列非空时卡面显示队列徽章
  - 错误会话：一键重试（重发最后一条 user 消息，BrandSpinner 进行态）
  - 运行中：单卡停止钮 + 「进行中」列头全部停止钮
  - Goal 会话：卡面显目标文本 + 预算进度条 + 暂停/续跑钮
- **被打断卡片**（2026-08-12，普通会话重启打断）：状态行琥珀点 + `text-warn`「被打断」；不套完成列摘要，而显示一行「进行到哪一步」（优先实时活动 `activity`，重启后为空时从水合历史 `lastStep` 兜底取尾部最近一次有内容的工具调用/回答/提问）；卡片点击仍走 `selectSession` 进会话（不发新 IPC）；**底部「继续处理」整宽按钮**（i18n `mcInterruptedResume` / 提示文 `mcInterruptedResumePrompt`）：点击直接 `sendPromptTo` 向该会话发送「继续处理中断的任务，从上次中断处接着完成。」——人留在总控台不进会话，主进程 `prompt()` 顶部清 `interrupted` 标记并回推 `session.meta` patch，卡片自动从分区块移入「进行中」列；发送期间按钮显示品牌 spinner 禁连点，失败静默留原区可重试
- **信息密度**：Plan 进度环（SVG 圆环 N/M）· 完成卡成果摘要（最终回复首段 + 文件变更数统计 + 未读金点、悬停浮现「标记已读」）· 上下文水位条（>65% 黄 >85% 红，同 Composer 圆环阈值）· 费用/token 角标（有真实 usage 的引擎）· 引擎图标 + 相对时间
- **赛马泳道条**（有进行中赛马才浮现）：每场一卡，RACE_STAGE_ORDER 七段分段进度条（repairing 视觉归 auditing 段）+ 被打断徽章；**judging 且未采纳 = 「等你决策」**进待办列高亮卡（一键进入赛场）；宿主对话已归档的赛马一并收纳——不进泳道/待办列（`raceHostArchived` 共享谓词，src/shared/race.ts），还原宿主后自动回来，数据不删、进宿主对话仍可从 🏇 入口查看；无宿主的赛马不受影响
- **cron 任务条**：启用任务行内展示下次运行倒计时（零依赖 `cronNext.ts` 前推匹配器）+ 立即运行 / 暂停恢复 / 跳转上次会话，不必进定时任务管理模态
- **键盘流**：j/k 在全部卡片间移动选中（accent 描边 + 自动滚入视口）、Enter 打开会话/赛场、a 批准选中卡首个待审批、`/` 聚焦搜索；输入汇聚焦时不抢键
- **任务栏角标**（App 级 useTaskbarBadge，不依赖总控台打开）：待处理数 = 非归档非赛马的 awaiting/error 会话 + judging 未采纳赛马（宿主已归档的赛马不计，与泳道/待办口径一致）；renderer canvas 画 32×32 红圈（#e5484d）白字（>99 显 99）经 `badgeSet` IPC → `win.setOverlayIcon`，归零即清；侧栏入口角标同源同步
- **数据安全**：纯增量渲染（只读 sessions/races/goals/queue/lastActivity + 懒水合消息），不触碰消息持久化路径；全部 zustand 选择器遵守稳定引用约开（EMPTY_XXX 常量兑底，见 §五坑表）
- **泳道头部与卡片引擎位逐像素对齐（2026-08-12 QA 实测补齐）**：泳道标题行图标左缘对齐卡内引擎图标列 —— `BoardColumn` 头部 `pl-[14px]`（= 子区 `px-0.5` 2px + 卡片 `p-3` 12px，泳道图标从 content 边缘 8px 移到 14px 与 EngineIcon 同位）；泳道标题文字左缘对齐卡内标题 —— 头部 `gap-2`（14 + icon13 + 8 = 35px = 卡片 `px-0.5`2 + `p-3`12 + EngineIcon13 + `gap-2`8 = 35px），泳道类别文字（进行中/等你处理/最近完成）与卡内标题同列
- 实现：`src/renderer/src/components/mission/`（MissionControl.tsx 看板主体 / SessionCard.tsx 卡面直批 / cronNext.ts cron 前推）+ chatStore `dashboardOpen/openDashboard` + App.tsx `useTaskbarBadge`；i18n `mc*` 词条（zh+en）

### 4.19 提问级回退（Undo to prompt，Claude Code「Undo changes up to this point」同款）
- **入口**：用户提问气泡 hover 时左侧浮现「↺ 回退到此处」小按钮（气泡左侧悬浮，与复制提问按钮纵向堆叠、居下）；以下情形不显示：会话忙碌（running/awaiting/sending）、steer 插入消息、Sent as goal 提交、赛马角色会话（赛马流程状态机不允许历史被截断）
- **确认弹窗 UndoConfirmDialog**（点击按钮 → 先 `sessionUndoPreview` 拉预览再弹窗）：
  - 有文件变更：说明文案 + 文件行列表（A/M/D 色标 + 文件名 + 绿 `+N` 红 `-M`；被多会话跟踪的文件带黄色「N 会话」徽标警示回退会影响彼此）
  - 无文件变更：提示「确认后移除该提问及后续回复，并把提问放回输入框」
  - 无快照（旧会话历史 / cron 注入的提问）：降级提示「仅移除消息 + 回填」
  - 加载/执行中 BrandSpinner；确认失败错误就地显示；Esc/遮罩/× 关闭
- **快照机制（逐提问还原点，ChangeTracker `marks`）**：每次 prompt 发送前（AI 未动手，race-free）用 ShadowGit `add -A + write-tree` 拍一张 tree hash，按**用户消息 id** 记入台账（`userData/changes/<id>.json` 的 `marks[]`，100 条滚动淘汰，轻量非全文、**跨重启可用**）；快照与引擎启动并行，不拖慢首条消息投递；与 §4.7 的会话级基线（审查变更）相互独立；pure-chat（无 cwd）不拍快照恒走降级路径。IPC：`SessionPromptRequest.userMessageId` + `sessionUndoPreview` / `sessionUndo` 两通道
- **确认后执行链（SessionManager.undoToMessage，运行中拒绝）**：
  1. 文件还原：对「快照 vs 当前磁盘」的全部差异文件 `git checkout <hash>`（不在快照 = 删除）——含 shell 改动与提问之后的用户手改（弹窗如实列出即知情确认，Claude Code 同语义）；该时点及之后的 marks 一并作废
  2. 消息截断：先把完整消息列表**全量备份**到 `userData/messages/<id>.undo-bak.json`（数据安全底线，保留最近一次），再截断到该提问之前落盘；renderer 侧同步截断 + `persistNow` 立即落盘（掐掉 400ms 防抖窗口内旧列表回写风险）
  3. 引擎上下文重置：引擎侧历史无法截断（codex/kimi/omp 无 rollback API，opencode 原生 revert 需 app↔引擎消息 id 映射、现不存在）→ 统一关闭引擎进程、清 `engineSessionId`、截断后历史经 `serializeHistory` 写 `contextSeed`，下次发送自动新建引擎会话续接，**三引擎行为一致**
  4. 被移除的提问文本经 store `composerDrafts`（nonce 驱动、消费即清）回填输入框并聚焦，用户自行修改后重新发送
- 实现：主进程 `changeTracker.ts`（markPrompt/undoPreview/undoRevert）+ `SessionManager.ts`（undoToMessage）；渲染层 `UndoConfirmDialog.tsx` + MessageItem `UserBubble` + chatStore `undoToMessage/composerDrafts` + Composer 回填 effect；i18n `undo*` 词条（zh+en）

### 4.20 大模型赛马（竞争式规划工作流，DAG 编排）
- **定位与铁律**：重要任务的多模型竞争式规划（烧 token 换方案质量）；每个角色 = 真实独立引擎会话（RaceGroup 编排层，非特殊会话）；**只有执行者写盘**（codex/opencode/omp 只读角色走 plan 沙箱；kimi 无只读模式 → 强制 auto 自动批准（防泳道无审批区的死锁）+ READONLY_GUARD 提示词护栏兑底）；收敛后角色会话“毕业”为普通会话可继续使用
- **完整流程**：双/三选手盲跑并行规划（互不可见）→ 交叉反驳（单轮对称，方案冻结不改稿）→ 裁判（两道人工关口）→ 执行者实施 → 独立审计 → 修复回环（≤maxRepairRounds=3，超限终止未交付）
- **反驳三段式**（对象归属切割防写串）：⚔ 反驳（只谈对手方案缺陷，按选手分节）/ 🤝 吸纳（承认对手更优的点 + 若按己方实施如何吸纳；只列真正重要防过度设计，没有写“无”不硬凑 —— 声明而非改稿，冻结不破）/ 🛡 辩护（预判质疑的预防性澄清，只谈己方设计点）；互相吸纳的共识点 = 裁判高置信输入
- **裁判两道人工关口**：④a 采纳决策前置 —— 用户先选策略（采纳X / 以X为准结合其余；策略集按在场选手动态生成 4/6 项）+ 可选评语；④b 裁判严格按决策三段式出方案：一、最终方案（正文干净无溯源标注）/ 二、**设计溯源表**（主要设计点粒度，来源限定 选手X／共识／裁判补充；身份约束「你不是又一位选手」，裁判私货强制自曝供审计）/ 三、取舍说明；④c 批注 → 修订 v+1 循环（溯源表同步维护，批注改动标「用户批注」来源）→ 定稿交执行；出方案前可 **↩ 重新选择策略**（叫停裁判回合回选策略关口，出方案后改意见走批注道），选策略前可 **↩ 重跑规划**（清产物回炉）
- **★ AI 初审三态模式（2026-08-05，`RacePreJudgeMode`）**：发令面板三态分段控件（off / suggest / auto），主从关系由分段自然表达——只有开了 AI 初审才有全自动。preJudge 是编排器内部临时角色（`RaceRole` 加 `'preJudge'` 但不计入 `RACE_ROLES` 配置遍历），复用 judge 的引擎/模型配置但 spawn **独立会话**避免上下文污染（`ensurePreJudgeSession` 独立于 `ensureRole`，类型收窄 `Exclude<RaceRole,'preJudge'>`）。
  - **off（默认）**：纯人工 4 选 1，现状不变。
  - **suggest（半自动）**：④a 选策略前由 AI 评审各方方案，产出推荐策略 + 理由（markdown 结构化：推荐策略 / 一句话结论 / 推荐理由 / 各选手点评）；JudgePanel AdoptStep 显示紧凑 **banner**（结论一行 + 展开/采纳/忽略），展开复用 `ArtifactZoom` 弹窗查看完整详情；推荐到达时策略网格自动高亮推荐项，用户可一键采纳或自己改。
  - **auto（全自动）**：AI 推荐 → 自动采纳 → 裁判 fuse 出方案后**跳过批注定稿直接进 builder**（审计兜底，端到端无人值守）；AdoptStep 显示只读过场 banner，Working 显示「AI 已自动采纳」文案。
  - **降级**：preJudge 失败/超时/解析失败 → emit `race.preJudgeUnavailable` 降级为纯人工（不弹错误横幅不阻塞）；重启恢复含 preJudge 链路（未产出推荐重跑、auto 模式已有推荐自动采纳）。
  - **评审过程实时预览（2026-08-12，设计遗漏补齐）**：「AI 初审评审中…」等待态增加 **3 行最大行高的滚动预览区**，实时播放 preJudge 会话的最新 streaming 输出——preJudge 会话的 `text.delta` 事件本就经标准 `engine:event` 管道流入 `chatStore.ui[preJudgeSessionId].messages`，但原 UI 只渲染静态 BrandHero + 文案、完全没读取该数据（设计遗漏）；现 AdoptStep 订阅 `race.sessions.preJudge` 的 chatStore messages，`useMemo` 倒序取最新一条 `kind=text|thinking` 文本，渲染为 `max-height:48px`（3×16px 行高）+ `overflow-y:auto` 的等宽小字滚动区（`font-mono text-[11px] text-ink-faint`，低调不抢注意力），`useEffect` 监听内容变化自动贴底滚动；preJudge 会话异步创建空窗期（`race.sessions.preJudge` 尚为 undefined）优雅降级为无预览区的纯等待态（BrandHero + 文案，无闪烁）。
- **第三选手 C（可选）**：A/B 必选、C 发起面板行内开关；三泳道并排、三方互驳（每人收到全部对手方案按选手分节反驳）、产物预览三栏、策略集扩为 6 选 1
- **✂ 剔除选手**（仅三人以上在场且裁判选策略前；剩余 ≥2 铁规）：泳道头/产物预览栏 ✂ 二段确认（变红再点，3s 自动复位）；**标记式不删数据**（eliminated 数组，会话/产物保留可查，产物不进裁判输入，裁判 prompt 注明忽略其余选手对被剔者的反驳）；被剔运行中回合就地叫停 + 僵死等待主动唤醒；剔除后剩余产物齐自动推进下一阶段；被剔泳道不占位（不展示残留卡）；不可逆
- **容错与重试体系**：瞬时错误自动重试一次（1.5s，用户主动中止/剔除不重试）；**逐选手产物落盘**（冲线即冻结，重试只补跑缺失方不重烧已完成侧）；泳道头三态 = 进行中[■中止] / 已冲线🏴 / 已停止[↻重试]（真实会话状态 + 产物落盘事实驱动，单选手重试不等其它选手）；错误横幅三出口 = ↩重选策略（judging）/ ⚙调整选手 / ↻重试当前阶段；**⚙ 调参即自动重跑**（保存后若阶段停摆自动重跑该选手，换引擎/模型重建会话，调了谁谁的当前阶段产物作废）；裁判/执行者等待面板均有 ■ 中止；同回合重试回显只发一行重试标记不重复贴指令原文；**用户手动中止与引擎错误的区分（2026-08-12，原设计遗漏收口）**：`runTurnWithRetry` 靠 reject 消息含 `cancelled`/`interrupted`/`superseded` 判定不重试——但 opencode 适配器 abort 后 SSE 流事件顺序为 `error → session.idle`，`finishTurn` 仅看 `turnHadError` 一律报 `stopReason='error'`，编排器误判为瞬时错误触发自动重试（用户点停止反而自动重来，连点三次后 Thinking 残留）；现 OpencodeAdapter 新增 `cancelRequested` 标记（`cancel()` 置 true、每轮 `runTurn` 重置 false），`session.idle` / `onExit` / `reportTurnChannelFailure` 三个 `finishTurn` 调用点据此优先报 `'cancelled'`；看门狗超时（`onTurnWatchdogFire`）是引擎异常非用户操作，走独立 `sendAbort()` 不设标记仍报 error 允许重试；普通会话同样受益（`chatStore` 的 `stopRequested` + `stopReason==='cancelled'` 判定排队消息不补发、泳道不进宽限期立即显示已停止）
- **交卷判定 = 静默收敛**：回合正常/background 收束后等 2s 静默期，期间引擎续跑（codex 对大 prompt 拆多内部回合/自发回合）就继续等，真安静才交卷（此时 transcript = 最终产物）；异常收束立即上报；产物文本 = 会话「最后一段连续正文」（工具活动重置 + 懒重置：新回合真产出内容才清上回合正文，探索独白与空转自发回合都不污染产物）；空产出报错阻断不带病推进
- **寄生于宿主对话**：parentSessionId 绑定发起会话；⚔ 入口严格按当前会话过滤（本对话有未完成赛马 → 高亮（进行中 accent / 待继续警示色）+ 点击直入；只有已完成 → 下拉回看+发起；都没有 → 开发起面板；其它对话的赛马不可见）；发起可勾选**携带本对话上下文摘录**（用户/助手正文尾部 8K 字，注入双方规划回合作背景资料 —— 中途转赛马）；角色会话带 raceId 标记**侧栏隐藏**（只能从赛马视图/执行会话按钮进入）；发起/✂剔除/收尾（交付或未交付）均向宿主对话回流系统公告（永久留痕，可基于结果继续聊）；无宿主/宿主已删的赛马重启时收敛为已结束
- **★ 赛马结果回流宿主对话（2026-08-05）**：赛马完成（`race.done`）时把**最终方案 + 执行结果**发给宿主对话的引擎（`chatStore.sendRaceResult`），使 AI 上下文包含赛马产物——用户可直接在宿主对话就方案提问，AI 据赛马结果回答；UI 上渲染为**赛马结果卡片**（`MessageItem.RaceResultCard`，`UnifiedMessage` user 类型加 `raceResult?` 标记字段）：标题行（🏇 赛马完成 · 最终方案 vN + 审计通过/未通过 + 已交付/未交付 + 修复轮次徽章）→ 默认折叠、点击展开 finalPlan markdown → 底部「查看完整赛马」按钮（打开赛马视图回看全程）+ 提示行「可直接就方案提问」；无 finalPlan（中止/修复耗尽）或 sendRaceResult 失败时降级为纯文字系统公告
- **设置 → 赛马**（⚔ 图标分类页）：默认启用第三选手开关 + **AI 初审模式默认值**（`defaultPreJudgeMode`，off/suggest/auto，默认 off）+ 六角色（选手 A/B/C、裁判、执行者、审计）各一行默认引擎/模型/思考深度（模型可选「跟随引擎默认」、档位可选「默认最大档」）；发起面板打开时按此预填，每场仍可临时调；持久化 settings.race（老配置自动迁移）
- **重启恢复**：未完成赛马保留原阶段 + interrupted 标记（judging 纯等待态原样恢复）；进赛马视图「▶ 继续赛马」手动重跑当前阶段（不自动防重启风暴；已落盘产物跳过不重烧）；泳道自行触发会话消息水合（已冲线角色恢复后历史完整可见）
- **竞态防护（编排器内建）**：阶段链存活标记（链活着时重试/剔除不代推进、resume 拒绝重入防双发 prompt）、代际计数（重跑规划后旧链尸变静默退出）、重试接管让位（链收尾时缺产物方正被重试 → 不抛旧错交棒推进）、定稿同步切阶段防双击 Builder 双发、superseded 中性打断语义（撤回/重跑/剔除的叫停不弹假错误横幅）
- **赛马视图 UI**：赛程电路 HUD（双规划→交叉反驳→裁判→执行→审计五节点）；泳道渲染**完全复用主区 MessageList**（thinking 动效/shell 动效/自动折叠同源同步），但隐藏主对话专属交互：token 统计行（竞速只看产出，消耗看用量页）、「回退到此处」（编排提问不可回退）、「按此计划实施」（实施走定稿→执行链路）；Plan 卡点击/⚢ 改**弹窗预览**（无右侧面板可用）；裁判阶段 = 冻结产物干净预览（每选手方案文档 md + 反驳/吸纳/辩护折叠，不展全过程原文噪音）；**全阶段整页锁滚**（竞速=泳道内滚；裁判=预览弹性内滚+裁判台固定下部；执行=执行泳道内滚+审计卡固定）；回显气泡超 2000 字预览截断（完整指令照发引擎）；执行阶段「↗ 打开执行会话」可在变更面板逐文件 diff/拒绝
- **赛后统计（📊 统计卡）**：赛马结束（done）后完成横幅下展示 —— 标题行总用时 + 总 token（↑上行/↓下行），明细表逐环节（双规划/交叉反驳/裁判融合/执行/独立审计/修复回环）列出 用时、Σ token、↑上行、↓下行（列顺序固定：Σ 在 ↑/↓ 之前）；数据源 = RaceGroup.stats 按阶段累计桶（durationMs/inputTokens/outputTokens，随 races.json 持久化 + race.stats 事件实时推）；**计时口径** = 墙钟累计（setStage 切换时结转增量，重试/回炉/audit↔repair 回环都累加；judging 含用户决策/批注等待；重启后由「▶ 继续赛马」重新起表，停机时段不计）；**token 口径** = 角色回合交卷时逐内部回合累计 usage 记入当前阶段（失败回合也记 —— token 真实烧掉了）；**kimi code 不参与 token 统计**（无真实 token 上报仅字符估算 approx，与用量页同口径，用时照常计入，卡底部常驻备注）；历史已完赛无 stats 数据时统计卡自动隐藏
- 实现：`src/shared/race.ts`（域模型/策略/产物/事件/RaceStats 统计桶/**RacePreJudgeMode 枚举 / RacePreJudgeRecommendation / preJudge 角色**）+ `src/main/race/`（RaceOrchestrator 纯控制流状态机（依赖注入 RaceSessionHost，**runPreJudge 子流程 / ensurePreJudgeSession / acceptPreJudge / dismissPreJudge / auto 模式自动定稿 / resume preJudge 恢复**）/ RaceManager 组合根桥 SessionManager+IPC+races.json / racePrompts 各阶段提示词 + **preJudgePrompt + parsePreJudgeRecommendation 纯函数**）+ `src/renderer/src/store/raceStore.ts`（**preJudging 内存态 + 5 个 preJudge 事件处理 + acceptPreJudge/dismissPreJudge action + sendRaceResult 回流**）+ `components/race/`（RaceView/RaceCircuit/RaceLane/ArtifactsPreview/JudgePanel（**AdoptStep AI 评审中等待态 + banner + 复用 ArtifactZoom 展开详情 + Working auto 模式文案**）/RaceSetup（**三态分段控件**）/RoleTuneDialog/EliminateButton/RaceStatsCard/modelCatalogs）+ `chatStore.sendRaceResult`（**赛马结果汇报：注入带 raceResult 标记的 user 消息 + 发 prompt 给引擎注入 AI 上下文**）+ `MessageItem.RaceResultCard`（**可折叠赛马结果卡片**）+ `shared/types.ts`（**UnifiedMessage user 加 raceResult? 字段 / RaceSettings 加 defaultPreJudgeMode**）+ `config/settings.ts`（**defaultPreJudgeMode 默认值与迁移**）+ IPC `race:accept-pre-judge` / `race:dismiss-pre-judge`；Composer ⚔ 入口；设计文档 `docs/大模型赛马方案.md`

### 4.21 引擎兼容性审计（优雅降级 + 全量记账）
- **定位**：应对引擎 CLI 升级带来的协议漂移（砍方法/加事件/改格式）——原则是「对用户静默、对维护者全记账」：降级保证程序不崩（最坏丢个别功能），审计保证维护者不瞎（引擎新增能力也能从未识别消息里第一时间发现）
- **compatAudit 单例**（`src/main/engine/compatAudit.ts`）：降级点统一入口 `record(engine, kind, detail, raw?)`，三分类 `unknown-event`（引擎发来不认识的事件/通知）/ `rejected-method`（我方调用被拒）/ `parse-error`（报文解析失败）；按指纹（engine+kind+detail）内存聚合计数，原始报文样本落 `userData/logs/compat-audit.jsonl`（每指纹只落前 3 条、单条截断 2000 字符，防高频未知事件刷爆磁盘）；`record()` 全程 try/catch，审计自身故障不反噬会话链路；重启后计数清零但 JSONL 留存全部历史
- **四引擎插桩点**：kimi = 未知 sessionUpdate + `unstable_forkSession`/`unstable_setSessionModel` 被拒；omp = 未知 sessionUpdate + fork 被拒；codex = 未知通知/item/server request + rpc 层集中记 -32601（新增 `RpcError` 保留错误码，此前错误码被抛弃只剩文本）+ 畸形 JSON 帧（以 `{` 开头却解不动才记，banner/日志行不误报）；opencode = 未知 SSE 事件/part + fork 非 2xx + SSE 解析失败（EventHub 层）
- **白名单防噪**：已知且刻意不渲染的类型不算漂移不入账 — kimi/omp 的 user_message_chunk/session_info_update/plan_removed；codex 的 thread/started 与各类 `*Delta` 流（后缀豁免）、item 的 userMessage/agentMessage/reasoning；opencode 的 session.status/diff/updated、part 的 step-start/snapshot/patch/file —— 保证黄点只对真正的未知行为亮
- **UI 入口**：侧栏齿轮按钮右上角**小黄点**（有条目才亮，不弹窗不打断，悬停提示）；设置 → 模型页底部**「引擎兼容性诊断」卡**：无条目显绿色「未发现协议异常」；有条目按引擎分组列「分类徽标 + 明细（等宽字体）+ ×次数 + 最近时间」，附「打开审计日志位置」钮（openIn explorer 定位 JSONL，日志仅首条记账后存在故无条目时不给钮）
- **数据链路**：IPC `compat:audit-get`（启动拉存量）+ 推送通道 `compat:audit`（1.5s 节流，新指纹/计数增长时整快照推）；chatStore `compatAudit` 字段为小黄点与诊断卡共同数据源；类型定义 `shared/types.ts`（CompatAuditKind/Entry/Snapshot）
- **维护工作流**：引擎升级 → 跑一轮会话 → 黄点亮 → 诊断卡看条目（如 `codex · 方法被拒 · thread/fork ×3`）→ JSONL 取原始报文 → 只改对应 adapter；新引擎版本常规发来的新事件确认无需适配后加进白名单消音

### 4.22 品牌 loading 动效体系（全应用等待态统一，2026-07-30）
- **定位与铁律**：所有「进行中 / 等待 / 加载」指示一律用品牌组件 `src/renderer/src/components/brand.tsx`，禁止通用 spinner（lucide Loader2/图标旋转、animate-spin/animate-pulse 表达 loading、孤立无动效纯文字「加载中…」）；规范已固化为强制规则**双轨落盘**：`.qoder/rules/brand-loading.md`（Qoder 会话常驻注入）+ 根目录 `AGENTS.md`（本轮新建，codex/kimi/opencode 等其它引擎可读，含项目一句话/目录结构/常用命令/规范全文），两份内容一致、修改任意一份必须同步另一份
- **组件选型**：行内/按钮/列表行 = `BrandSpinner size 11–18`（三星芒✦错峰轮闪）；大场面（空态/面板级等待/仪式感）= `BrandHero size≥48`（拉杆全叙事）；静态 logo = `BrandMark`；图标按钮进行态写法 `{busy ? <BrandSpinner/> : <原图标/>}`；宽≥300px 横幅禁塞 <15px 三星（退化成三个灰点无品牌辨识度）；暂停态 `spinning={false}` 定格；品牌动画**不加 prefers-reduced-motion 降级**（loading 是运行状态语义非装饰，历史决策勿「规范化」回来）
- **BrandHero 拉霸因果时序叙事（用户拍板：拉杆拉动星芒才闪）**：3.2s 周期 = 待机全暗（0–8%）→ 拉杆下压 100°（8–16%）→ 回弹+机身抖（滚轮转，19–26%）→ 三星 31/37/43% 依次爆亮（scale 1.35）→ 齐亮至 80% → 同步熄灭（80–90%）等下一把；**关键实现约束**：「点亮错峰、熄灭同步」无法用 animation-delay 相位偏移实现（整条时间轴都会偏，熄灭窗口错开→三星永不同暗、丢失拉杆→中奖因果感），必须拆三组独立 keyframes（brand-jackpot-1/2/3，index.css）各自挂 .brand-jack-1/2/3 类；同类实现 定格采样（getAnimations + currentTime）逐帧验证全时序
- **SVG 动效技术红线**（改 brand.tsx 时）：渐变必须 `gradientUnits="userSpaceOnUse"`（纯横/竖线段 objectBoundingBox 零面积渐变失效不渲染）；定位平移放外层 `<g transform>`、动画类只挂内层元素（CSS transform 整体覆盖元素自身 SVG transform，同层会飞回原点）
- **全应用清扫（多轮，约 20 处）**：方法论从「关键词 grep 搜表象」升级为「从等待状态源头穷举」（useState 忙标志 / null·undefined 异步三态 / store 运行态，逐一追渲染分支，43 个 tsx 全覆盖）。代表性改点：主聊天流底部活动指示器（lucide Asterisk 旋转→BrandSpinner，shimmer 保留）· 赛马审计横幅/RightDock sidechat 等待/DiffView/RaceLane 等待输出/SettingsView 配置读取等面板级等待→BrandHero 48 · RoleTuneDialog 保存/RaceSetup 发令/MissionControl 与定时任务「立即运行」等按钮进行态→BrandSpinner · UsageQuota 悬浮窗 totals 孤立「…」占位→行内 BrandSpinner
- **附带补齐的等待态 UX**（清扫中发现的真空白）：ScheduledView 任务列表与 FileTree 根目录增加三态区分（加载中 undefined vs 空 [] 不再闪误导性空态）；WorkspaceDialog 创建/保存与定时任务表单保存增加 busy 指示 + disabled 防连点重复提交；UsageView 趋势图数据未到达时同高（280px）BrandHero 占位防卡片塌陷
- **豁免面（不属 loading，审过确认不改）**：状态呼吸灯（会话状态点/心跳「执行中」绿点/待回答提醒等 animate-pulse 状态指示）· ContextRing 上下文占用量表（按百分比画弧的数据仪表非转圈）· Composer「执行中…」textarea placeholder（纯字符串属性塞不进组件，运行态已由流内品牌指示器+停止钮双重表达）· TerminalPanel（xterm 光标即就绪反馈）· ArtifactsPreview（纯静态渲染冻结产物无异步）· shimmer-text 文字流光（行内极小空间可单独用）
- 实现：`brand.tsx`（三组件）+ `styles/index.css`（brand-jackpot-1/2/3 等 keyframes）+ `.dev/brand-motion-preview.html`（动效调参预览页）；规范 `AGENTS.md` / `.qoder/rules/brand-loading.md`

### 4.23 Antigravity 账号导入池与设置区块（第五引擎账号管理，2026-07-30）
- **导入池铁律（用户拍板）**：本程序**只能使用用户显式导入的 Antigravity 账号**——列表/切号/额度扫描全部只认导入池，未导入的 cockpit 账号不列出、不切、不查（cockpit 库仅导入弹层只读扫描一次）；导入 = 拷贝凭据副本到 `userData/agy-accounts.json`（明文 JSON，用户选定；每条 `{id, email, refreshToken, idToken?, importedAt}`），**全程无 OAuth 登录流程**（refresh_token 实测不轮换可反复现刷，集成文档 §3.9）；移除只删本程序副本不碰 cockpit/keyring；凭据失效处置 = cockpit 重新登录后再导一次覆盖
- **两条导入路径**：① cockpit 账号库勾选（候选弹层**只列未导入的账号**，已导入判定按 id 或邮箱双重匹配（文件导入的条目池内 id = 邮箱，只比 cockpit id 会漏判）；无 refresh_token 置灰不可选；全部导过时明示「已全部导入」；写入也按 id 或邮箱去重、命中保留原池内 id 只刷凭据，防同邮箱重复条目）；② 导出文件导入（支持顶层数组 `[{email, refresh_token}]`（cockpit 生态 accounts_export 格式，tags 等多余字段忽略）或 `{accounts:[…]}` 包装；字段名兼容 refresh_token/refreshToken、id_token/idToken；id_token 可缺（切号/查额都用 refresh_token 现刷）；按 email 去重覆盖且保留原池内 id；缺字段条目跳过并提示条数；格式不识别报错不动现有池；**兼任刷新凭据通道**（已导入账号不再进 cockpit 候选，重导覆盖走此路径））；文件选择框 + 解析全在主进程，renderer 不接触凭据内容；导入即拷贝，源导出文件可删
- **设置 → 模型 →「Antigravity 账号」卡片**：头部 = 已导入计数 + 刷新额度钮（busy 态 BrandSpinner）；账号展示为**两列卡片网格**（cockpit 同款风格，用户拍板裁剪：不显示积分/标签/PRO 档位——只展示真实持有的信息）：邮箱 +「当前」徽标（或「切换」钮）+ 移除 ✕；内嵌额度面板两列只列 Claude 组的 5小时/7天两窗（Gemini 组不显示、分组名不显示，均主进程源头裁剪）：时间窗标签、剩余 %（>30% 绿 / 10–30% 橙 / <10% 红）、进度条、重置倒计时（「X天X小时后重置」）；不显示导入时间；**当前活动账号置顶 + 高亮描边**（仅展示层排序，其余保持导入顺序——与切号弹窗同一排序规则）；额度失败态兜底（单账号错误行内显示 / 整批失败提示点刷新重试，不永久停留「加载中」）
- **手动切号（设置页）**：非当前账号卡片「切换」钮，复用切号弹窗同一 IPC（enterprise 现刷 → 构造 blob → CredWrite 覆写 keyring → 更新 google_accounts.json active），agy 下次调用即新账号；与会话内切号弹窗的区别 = 不携带「继续」会话续接（设置页无会话上下文）；切号弹窗同步改为只列导入池，空池空态指引去设置页导入
- **agy 默认模型 + 隐藏模型管理**（同卡片内）：默认模型下拉（settings.antigravityDefaultModel，全局设置与账号解耦，composer 未显式选模型时生效，空值 = 跟随 claude-sonnet-4-6）；隐藏模型列表（settings.antigravityHiddenModels，眼睛开关，openchamber 同款黑名单机制——只影响本程序内模型选择器/赛马配置，不限制 agy 实际可用模型；已隐藏的不进默认模型候选，当前默认除外）
- **额度链路（与推理解耦，只扫导入池）**：enterprise client 现刷 → loadCodeAssist 取 project_id → retrieveUserQuotaSummary；全部 Google 请求走 `net.fetch`（Chromium 网络栈跟随系统代理）+ 15s 超时，并行扫描 + 单账号 best-effort；响应解析已按实测结构校准（`groups[].buckets[]`：window weekly/5h 两桶各出一行、remainingFraction 换算利用率、resetTime 换算倒计时、description 尾部提取组内模型清单），未知形态降级宽松字段猜测，解析出 0 组时 compatAudit 留档原始报文供校准（不静默丢数据）；60s TTL 缓存 + in-flight 去重，导入/移除后自动失效
- **安全边界**：凭据与切号逻辑全在主进程，renderer 只拿脱敏快照（email/id/importedAt，无 token）；OAuth client secret 不落源码（环境变量或 gitignored `.dev/agy-clients.json`）
- **空 error_message 红条兜底（本对话新增）**：agy `error_message` step 无 text/message 时，红条不再只显孤立「模型报告错误」，而是拼 `step_index`/`state` + 精简原始 step JSON（剔除 conversation_id/text_delta/text/message 噪音、截断 500 字），暴露空错误步真实字段以便定位（`AntigravityAdapter.describeEmptyError`）
- 实现：`src/main/engine/antigravity/agyAccounts.ts`（导入池存储/候选扫描/文件导入/切号/额度 + `queryActiveAgyQuota` 当前账号余量）+ `AntigravityAdapter.ts`（默认模型兜底 / `describeEmptyError` 空错误诊断）+ IPC `agy:accounts-list / import-candidates / accounts-import / accounts-import-file / account-remove / account-switch / quota / active-quota`（`shared/ipc.ts`、`main/ipc.ts`、preload）+ `SettingsView.tsx`（AntigravityAccountsCard：账号 / 默认模型 / 隐藏模型）+ `Composer.tsx`（ModelPicker 隐藏过滤）/ `race/modelCatalogs.ts`（赛马隐藏过滤）+ `AntigravityAccountDialog.tsx`（导入池化 + 空态指引）；方案依据 `原内部文档`

### 4.24 顶部钉住当前提问（QuestionPin，2026-07-30）
- 交互：某条提问气泡**完全滚出视口上缘**后，消息区顶部浮出一颗右对齐的提问胶囊（与用户气泡同色系 `bg-bg-active`、圆角胶囊 + 描边 + 阴影、单行 truncate 摘要，与消息列同轴 max-w-3xl 右对齐呼应提问本来的位置）；点击胶囊平滑滚动回跳到该提问（与 TurnRail 跳转手感一致）
- 接棒与防重叠（sticky 分组头手感）：下一条提问顶缘侵入胶囊占据的顶部区域（8px 边距 + 胶囊实高 + 6px 间隙）时，按侵入量 `translateY` 把胶囊往上推出视口（外层 overflow-hidden 裁切），越过顶缘后接棒换字，全程无重叠；接棒换字带 180ms 从上滑入动画（key=消息 id 触发重播），被上推期间关掉入场动画防与推出位移叠加闪跳，transition 收紧为 colors 防 transform 被过渡拖慢跟不上滚动
- 数据安全：纯只读浮层——只读 store messages 派生，不改消息流布局、不碰任何消息数据与持久化路径
- 测量：同 TurnRail 方案（`data-msg-id` 锚点 + `offsetTop`，scroller 为 relative 定位父）；滚动 rAF 节流 + ResizeObserver 监听内容高度变化（流式输出/折叠展开）重算，消息增删（新提问/回退截断）立即重算
- 范围：仅主对话区 ChatView（sidechat 侧栏与赛马泳道空间小暂不启用）
- 实现：`src/renderer/src/components/QuestionPin.tsx`（挂载于 ChatView 消息滚动区顶部浮层）+ index.css `question-pin-in` 入场动画；i18n 词条 `pinnedQuestionJump`（zh+en）

### 4.25 Antigravity 额度不足自动切号（阈值驱动 + 耗尽兜底，2026-07-30）
- **两层触发（用户拍板：阈值检测为主、耗尽报错为兜底）**：① **主动·阈值**——每个 antigravity 回合**正常收尾**后，查当前活动账号余量（`agyActiveQuota`，60s 缓存），任一时间窗（5小时/7天）剩余低于阈值即预切，赶在耗尽前换号；② **反应式·兜底**——回合真因额度**耗尽报错**时（`reportQuotaExhaustion` 确认某窗 utilization≥99.95% 后 emit 的 `error` 带结构化标记 `quotaExhausted:true`，渲染层据此识别、不靠文案字符串匹配）补切
- **挑号策略（`pickAgySwitchTarget` 纯函数）**：三道硬门槛 = 查得到(ok) + 非当前账号 + **两个时间窗剩余都 ≥ 阈值**（任一窗低就快堵，Claude 组双窗同时约束）；合格池按「**短板窗** min(各窗剩余) 最厚」优先（可用寿命由更紧的窗决定，短板最厚 = 切过去最耐用、最不易立刻再触发——阈值+buffer 门槛天然防抖，替代「切号次数上限」）；无合格目标则**不硬切**
- **切完接回（按会话类型分流）**：普通会话——主动切静默换 keyring（下一回合自然用新号）+ 系统公告一条，耗尽切换号后发「继续」接回；**赛马会话——换号后走 `raceResume(raceId)` 重跑当前阶段**（而非把「继续」发给编排器不监听的隐藏角色会话）；无合格目标时耗尽兜底回退**手动切号弹窗**让用户定夺，主动切则静默放弃不打扰
- **切号弹窗触发口径变更（用户拍板）**：原「任何 antigravity 回合报错都自动弹切号窗」**删除**——切号弹窗/自动切**只在确认额度耗尽时出现**，非额度类错误（网络/工具错，切号救不了）一律不弹；手动切号弹窗的 `switchAgyAccount` 同步改为**赛马感知**（角色会话切后 `raceResume`、普通会话发「继续」），修复此前赛马场景弹窗切号接不回的缺陷
- **并发与全局性护栏**：agy 认证真源是**全局唯一一条 keyring**（切号影响所有 antigravity 会话，见 §4.23/集成文档 §3.7），故 `agyAutoSwitchInflight` 全局互斥只允一个切换在途；赛马主动切时若**同场还有角色在跑则跳过**（避开某 agy 刚 spawn、尚未读完 keyring 的启动竞态临界区；一旦进程跑起即免疫后续切号，在途回合不受影响）
- **会话续接无损（实测坐实，集成文档 §3.8）**：切号不丢上下文——agy 对话历史存**本地 SQLite**（按 CLI 安装存储、不按账号），续接时从本地重放整段历史发给新账号；代价 = 整段历史 token 重计入新账号（实测 input ~19k→40k），长对话轮换的额度成本已隐含在「挑短板最厚账号留 buffer」的策略里
- **设置项**：设置 → 模型 →「Antigravity 账号」卡片内「额度不足时自动切号」开关（`settings.antigravityAutoSwitch`，**默认关**，保留手动兜底）+ 切号阈值输入（`settings.antigravityQuotaThreshold`，剩余百分比，**默认 15**，0–100 钳制）
- 实现：`src/renderer/src/store/chatStore.ts`（`pickAgySwitchTarget` / `autoSwitchAgy` / `maybeProactiveSwitchAgy` 编排 + turn.ended 主动检测 + `case 'error'` quotaExhausted 兜底 + `switchAgyAccount` 赛马感知）+ `AntigravityAdapter.ts`（`reportQuotaExhaustion` 补 `quotaExhausted` 标记）+ `shared/types.ts`（AppSettings 两字段 + EngineEvent error 加 `quotaExhausted?`）+ `config/settings.ts`（DEFAULTS/migrate 回填钳制）+ `SettingsView.tsx`（开关 + 阈值 UI）；复用 IPC `agy:quota / active-quota / account-switch / accounts-list`、`race:resume`

### 4.26 kimi KAP 双通道（kimi web REST+WS 首选 + ACP 降级兜底，2026-07-31）
- **定位与选路铁律**：kimi 对外有两条集成面——**KAP**（`kimi web` 拉起的 kap-server，Fastify HTTP REST `/api/v1` + WebSocket 事件流，背后新代 agent-core-v2 引擎）与 **ACP**（`kimi acp` stdio，旧代 agent-core v1 引擎）。两侧是独立进程/独立会话运行时，**不能拼接互补**；会话粒度**一选定终身**（存 `SessionMeta.kimiChannel`: kap|acp）。选路在 `SessionManager.buildAdapter` 的 kimi 分支：`kimiPreferKap`（设置，默认开）且非粘性 ACP 会话时先试 `kapHost.ensure()`，成功→ KimiKapAdapter；抛错→ 写入兼容审计并降级 KimiAdapter（ACP）。**降级只在会话启动时发生，不做回合中热切**（跨代际 v1/v2 resume 未验证、in-flight 状态不可携带）；**粘性规则**：`kimiChannel==='acp'` 且有 resumeSessionId 且本地有历史的会话不迁 KAP（旧 ACP 会话继续走 ACP，避免丢引擎侧上下文）
- **KapServerHost（单例宝室，`src/main/engine/kimi/KapServerHost.ts`）**：全部 kimi KAP 会话共享一个 server（kap-server 本身即一 server 多 session）。**发现优先于 spawn**：先扫实例注册表 `<KIMI_CODE_HOME>/server/instances/*.json`（pid 存活）+ 读 `<home>/server.token` + `GET /api/v1/healthz` 双确认，用户自己跑的 `kimi web` 直接复用（external，绝不杀）；无活实例才 spawn `kimi web --no-open --log-level error`，解析 stdout 就绪行 `Kimi server: <url>#token=…`（剥 ANSI 色码后正则提 origin+token，fragment 缺失时兑底读 server.token）；路由镜像 home 切换时换代重启；app 退出树杀自有子进程（external 不杀）；`detectKap()` 同步静态探测（installed/version/running，不 spawn）供启动检测 + engineConfigs 快照复用
- **启动能力检测**：app whenReady 后 `kapHost.detectAtStartup()`（只发现不拉起；有活实例时做一次 healthz 确认，入缓存 + 日志）；server spawn 延到首个 kimi KAP 会话按需；kimi 快照 `KimiConfigSnapshot.kap`（KapDetection）接入现有 `engineConfigsGet` 能力检测面
- **会话能力快照（UI 门控单一真源）**：`SessionManager.startRuntime` 按 adapter 可选方法存在性算 `SessionMeta.capabilities = {goal, steer, fork, compact, swarm}`，经 `session.meta` patch 推给渲染层——**同一引擎不同通道能力不同**（kimi KAP 有 goal/steer/swarm，ACP 降级会话没有），所以挂会话而非引擎 id；UI 控件（goal/swarm 按钮、token 展示）按能力快照显隐，未启动过时按引擎 id 兑底（goal 则 codex 兑底）
- **KimiKapAdapter 全能力面**（`src/main/engine/kimi/KimiKapAdapter.ts`，约 48 种 KAP 事件→ EngineEvent）：
  - **Goal**（原生）：写路径 = `POST profile.agent_config.goal_objective/goal_control`（已核实：prompts 路由不消费 goal 字段，profile 才是写路径；agent-core-v2 的 IAgentGoalService.createGoal/pause/resume/cancel），clear→cancel；状态由 `goal.updated` 事件 + `GET /sessions/{id}/goal` 推拉，GoalBar 无空窗；goal continuation 自发续跑回合补全生命周期（bgTurn，stopReason=background）
  - **Steer**（原生）：排队 prompt + `prompts:steer` 并入活跃回合
  - **Fork**（原生）：`POST /sessions/{id}:fork` → 新会话 id（引擎侧真分支，不再历史回放）
  - **Compact**（原生）：`POST /sessions/{id}:compact` + compaction.started/completed/blocked/cancelled 四态合成回合（展示压缩前后 tokens）；自动压缩（autoCompactRatio）走同一链路
  - **Plan 模式**：`setMode('plan')` → profile `plan_mode`（与 permission_mode 正交）；`agent.status.updated.planMode` 反向热同步
  - **真实 usage**：`turn.step.completed` 逐 API 调用累计（input/output/cached/apiCalls），**不再字符估算**；MessageItem 对 kimi KAP 会话照常显 token（仅 ACP 降级会话 approx 隐藏）
  - **独立 thinking**：`thinking.delta` 事件（不再从正文二次切分）；effort 逐回合 body.thinking 下发
  - **模型/权限**：`GET /models` 目录 + profile 热切；permission_mode manual/auto/yolo 与 cyberslots default/plan/auto/yolo 双向映射
  - **审批/模型提问**：`work_changed`/`agent.status.updated` 的 awaiting_approval phase → 拉取 pending approvals/questions → permission.request；审批卡含「本会话总是允许」（scope=session）
  - **斜杠命令**：KAP 的 prompts 路由不解析斜杠（与 ACP 不同）——prompt() 拦截：`/compact`→原生 compact；`/<skill>` 命中会话 skill 目录→`POST /skills/{name}:activate`（skill_activation 自发回合，无 prompt id，用 engineTurnId 对齐等待）；未命中→原文交模型；启动时 `GET /sessions/{id}/skills` → commands.update（含内置 BUILTIN_SKILLS）恢复斜杠菜单
  - **计划面板**：TodoList 工具的 `display.kind==='todo_list'` → plan.update（done→completed 状态映射，与 ACP planFromDisplayBlock 同源），其 tool.result 不出孤儿卡
  - **工具卡投影**：结构化 ToolInputDisplay（command/file_io/diff/search/url_fetch/agent_call/skill_call/plan_review/goal_start）→ 标题/diff/locations；审批标题按 kind 摘要而非 [object Object]
  - **WS 可靠性**：bearer 子协议 `kimi-code.bearer.<token>` 鉴权；seq/epoch 游标；volatile/durable 区分；断线指数退避重连 + 重连后在途 prompt 对账（防回合永久悬挂）；resync_required 对齐游标刷状态（消息流靠本地持久化，不靠重放）
  - REST 信封解包 `{code,msg,data}`（code 0 = 成功）；事件黑名单未知类型入 compatAudit
- **原生 swarm_mode（取代提示词软引导）**：Composer 的 ⚡SwarmToggle 按会话能力分流——kimi KAP 会话走**会话级原生开关**（`setSwarm` → profile.agent_config.swarm_mode → IAgentSwarmService.enter('manual')/exit），状态由 `swarm.update` 事件驱动（`agent.status.updated.swarmMode` 回声，含引擎自发退出 auto-exit 与模型自行进入）；其余引擎维持全局 swarmBoost 提示词前缀（软引导）；**原生 swarm 会话发送时不再叠加提示词前缀**（swarm_mode 已强制）；链路 EngineAdapter.setSwarm? → SessionManager.setSwarm → IPC `session:set-swarm`
- **子代理/Swarm 可视化**（TUI 并行网格的桌面等价物）：`subagent.spawned` → 每个子代理一张任务卡（swarmIndex 编号 + 名称 + 描述，复用 omp 子代理 progress 卡机制）；子代理自身事件流（assistant/thinking delta、工具调用）按 agentId 路由到各自卡内进度行（300ms 节流、终态强刷不丢尾行）；completed/failed 收卡带 resultSummary/error；suspended 显「已挂起」；**子代理 token 并入回合统计**（逐步 usage + 完成 usage，swarm 开销不隐身）
- **附件真上传**：非图片附件经 `POST /api/v1/files`（multipart 字段名 file）拿 FileMeta{id,name,media_type,size} → file 内容块进模型附件通道；图片维持内联 base64；上传/读取失败自动退化为路径附注（兑底不丢信息）
- **多问题逐问全量回答**：一个 question 下发的 1-4 个子问题按序逐张出卡（多问时标题带 (n/N) 进度），每答一问即出下一张，全部答完**一次性合并 POST**（KAP 协议要求整体提交）；multi_select 以 multi 形态提交（UI 单选取一项），跳过/关闭→skipped
- **plan_review / goal_start 富确认卡**：`permission.request` 事件与 permission/ask_user 消息新增 `body` 字段，PermissionSheet 两类卡都加卡内滚动正文区；`displayBody()` 按 display kind 生成正文：plan_review→计划全文（退出计划评审前看完整计划再批）、goal_start→objective+完成判据、长/多行命令全文；短内容不出正文区
- **opencode goal 不支持显式提示**：opencode 核心无 goal API（仅第三方插件）——goal 图标对 opencode 会话照常展示，点击弹瞬态「引擎不支持原生 Goal」提示（2.6s 自消）而非隐藏（产品要求：显式告知）
- **本轮未支持/做不到**：旧 ACP 会话无损迁 KAP（v1/v2 会话存储不互通，只能历史重放式迁移）· ACP 降级会话的 goal/steer/swarm（ACP 协议面无此方法）· kimi 原生多根工作区（引擎无多根概念，维持 contextSeed 注入）· 原生 undo（`:undo` 与现有影子快照回退体系语义需缝合，后排）· KAP 独有的终端流/文件 watch/后台任务/transcript 导出
- **稳定性提醒**：kap-server 是 private 包、版本 0.1.0、WS 协议刚经 v2 breaking change，**无对外稳定承诺**——kimi CLI 升级可能破协议，靠 ACP 兜底 + 兼容审计监控；全部字段按 kimi-code 源码逐项核实，**尚未在真实 `kimi web` 上联调**
- 实现：`src/main/engine/kimi/KapServerHost.ts`（server 生命周期 + detectKap）/ `KimiKapAdapter.ts`（REST+WS+事件映射）；`SessionManager.ts`（工厂选路 + capabilities 快照 + setSwarm）；`shared/types.ts`（SessionCapabilities/kimiChannel/KapDetection/swarm.update 事件/permission body/AppSettings.kimiPreferKap）；`engineConfigs.ts`（kimi 快照 kap 字段）；`index.ts`（启动检测 + 停机）；IPC `session:set-swarm`；渲染层 `chatStore`（setSwarm/swarm.update/能力门控）/ `Composer`（SwarmToggle 分流 + goal 能力门控）/ `PermissionSheet`（富正文区）/ `MessageItem`（token 展示门控）；新增依赖 `ws`（Electron 主进程无全局 WebSocket）；i18n `goalUnsupported`/`swarmNativeTag`

### 4.27 应用内通知中心（通知永不丢 + 点击路由回会话，2026-08-12）
- **定位**：通知不再只依赖「窗口失焦才弹的 OS toast」——新增主进程 `NotificationCenter` 单例（`src/main/notify/NotificationCenter.ts`）作永不丢的兜底通道；统一出口 `src/main/notify.ts` 的 `notifyWithSession({title, body, sessionId?, kind})`（kind = taskComplete | question | error | goal | cron）。所有被设置开关放行的事件先落库通知中心（无论聚焦是否），OS toast 只在失焦时补弹——**通知不丢、又不打扰**
- **数据**：落 `userData/notifications.json`（NOTIFY_CAP=200 条、超出丢最旧）；加载容错（坏 JSON 丢弃从空开始不阻塞启动）；只记摘要（kind/count/ms），通知正文不进本程序日志
- **双轨呈现**：每条记录打 `focusedAtCreate`（创建时是否有聚焦窗口）——**失焦 → OS toast**；**聚焦 → 不弹 OS toast**，改由渲染层 `NotificationBanner` 浮出右下角气泡（4.5s 自动消失），`notificationStore` 用 `focusedAtCreate && 未见过的新 id` 识别聚焦期新增条目触发气泡
- **点击路由回会话（根因修复 = 原设计遗漏）**：Windows toast 点击激活只路由回「拥有该 toast AUMID 的应用」，而这条路由靠开始菜单里 AUMID 匹配的快捷方式解析——dev 模式从未创建过开始菜单快捷方式，点 toast 什么都不发生。修复 = `ToastRegistrar` 每次启动幂等注册 `CyberSlots.lnk`：
  - `src/main/notify/ToastRegistrar.ts` + C# 侧车 `resources/notify-sidecar/ToastRegistrar.cs`（无 NuGet 依赖，系统 .NET Framework 4.x 的 csc.exe 首发编译进 `userData/notify-sidecar/toast-registrar.exe`；源文件 mtime+大小指纹未变则跳过编译；注册成功/跳过/失败只记摘要日志）
  - AUMID = `com.cyberslots.desktop`（与 `index.ts` setAppUserModelId / electron-builder appId 一致）；已存在的快捷方式 target/args/AUMID/图标全一致则跳过写盘（幂等不碰盘）
  - **图标必须 .ico**（Windows lnk/任务栏图标解析只认 .ico/exe/dll 图标资源，指 PNG 解析成空白占位——历史回归）；dev/打包分别取 `resources/icon.ico` / `process.resourcesPath/icon.ico`
  - OS toast 本体带 `icon`（打包 `resources/icon.png` / dev `resources/icon.png`，显示应用图标）；打包形态经 electron-builder `extraResources` 带进 `resources/notify-sidecar`
  - 点击 OS toast：`focusMainWindow()`（restore/show/focus 兜底）→ `IPC.sessionActivate` 推渲染层 → `activateSessionFromNotification` 定位该会话
- **标题栏铃铛 `NotificationCenterButton`**（`src/renderer/src/components/NotificationCenterButton.tsx`）：未读红点角标（store `unread`）；下拉面板列全部条目（kind 语义色徽章 + 相对时间「刚刚/N秒/分钟/小时前」+ 标题 + 单行截断正文）；未读加粗 + 圆点、已读 60% 透明；hover 行已读淡出；顶栏「全部已读」（CheckCheck）/「清空已读」（Trash2，只清已读，未读保留）；Esc/点遮罩关闭；点击条目 → markRead + 定位会话
- **聚焦期气泡 `NotificationBanner`**（品牌化重设计，历史两次修字号/发糊）：右下角 360px 卡片，左侧 4px kind 语义色竖条（taskComplete=ok 绿 / question+goal=accent 金 / error=err 红 / cron=ink-faint 灰）+ 11px 大写 kind 分类标签（i18n notifKind*）+ 14px 标题 + text-ui 正文 + 右上 × 关闭；入场仅 opacity 淡入（不用 transform/scale——命中 GPU 合成层会让小字号文字按固定分辨率光栅化发糊，DPI 缩放尤其明显）
- **统一出口接线点**：`SessionManager.maybeNotify`（turn.ended 任务完成——过滤 stopReason error/cancelled/interrupted/background 与 ⏰ 定时前缀；permission.request 提问；error 出错）+ `notifyGoalComplete`（goal 完成专属 kind）+ `CronService`（完成 cron kind / 失败 error kind）；各自先过设置 `notifications.taskComplete/question/error` 开关
- IPC（`IPC.notificationList/MarkRead/MarkAllRead/ClearRead/onNotificationCenter` + `IPC.sessionActivate` on main→renderer）；preload 透传；渲染层 `notificationStore` 单一订阅全量推送（主进程每次变更推全量、清单权威）、init 时 `notificationList` 拉存量建立 seenIds
- 实现：`src/main/notify/NotificationCenter.ts` / `ToastRegistrar.ts` / `notify.ts`、`resources/notify-sidecar/ToastRegistrar.cs`（+ electron-builder extraResources）、`shared/types.ts`（NotificationCenterItem/NotificationKind）、`shared/ipc.ts`、`src/main/index.ts`（setAppUserModelId + ensureToastShortcut）、`src/main/ipc.ts`（四个 handler）、`src/preload/index.ts`、`src/renderer/src/store/notificationStore.ts` / `NotificationBanner.tsx` / `NotificationCenterButton.tsx` / `App.tsx` / `i18n.ts`（notif* / time* 词条）/ `styles/index.css`（banner-in 纯 opacity）

### 4.28 桌面萌宠（Desktop Pet，2026-08-12）
- **定位与自包含架构**：主窗最小化或失焦（点窗口外空白、被外侧程序顶到后面）时桌面浮现透明无边框萌宠（100×96，播放 `resources/slotbot/` 的 f1~f4 帧动画）；页面/帧/preload 全在 `resources/slotbot/` 自包含（不经过渲染层构建，dev 直读仓库 resources，打包经 extraResources `slotbot → slotbot` 落 process.resourcesPath）；主进程 `src/main/pet/PetWindow.ts` 只做窗口生命周期 + minimize/blur ↔ restore/focus/show/closed 的 show/hide 联动 + pet:click 路由 + 拖动管理（`blur` 覆盖「点窗口外空白」与「被外侧程序顶到后面」两类失焦；主窗关闭时销毁萌宠窗）。
- **显示模式三态（`settings.pet: 'overlay' | 'desktop' | 'off'`，默认 overlay）**：overlay = `alwaysOnTop` 置顶可盖在其他程序上；desktop = 普通层级只出现在桌面、被打开的程序遮挡；off = 完全关闭（窗未建时 `show()` 直接返回不创建；已建的 `applyMode()` 即隐藏）。设置入口 = 设置→工具→**桌面萌宠子页**（PawPrint 图标，工具分组拆分见 §4.10）Segmented 三档，`commit` 落盘后主进程 `settingsSet` 钩子 `pet.applyMode()` 即时生效不重启。
- **点击恢复主窗**：pet.html 待机循环 idle→blink→idle→squash 呼吸回环；点击手势（移动未超阈值）→ 跳帧 f4 停旧 timer → 380ms 后 `petAPI.clicked()` → 主进程 `main.restore()`（minimized 时）+ show + focus 并隐藏自身；之后 `clicked=false` 复位待机循环，状态不残留（下次显示回归正常动画）。
- **拖动换位 + 位置持久化**（`pet:drag-start` / `pet:drag-end(moved)` 两通道）：
  - 按下：pet.html `dragStart()` + 指针捕获（拖出窗外不断）；主进程 `beginDrag` 量定抓取偏移（窗口左上角 + 当时光标首帧），`screen.getCursorScreenPoint()` 16ms 轮询 `setPosition` 跟随；
  - 移动：渲染层位移 >4px 才判为拖动（拖动/点击二选一互斥，拖动不触发点击）；
  - 松手 `moved=true`：停轮询 → **吸附回所在显示器可见工作区**（`getDisplayNearestPoint` + 贴边余量 `DRAG_EDGE_MARGIN=8` 防整窗拖丢找不回）→ `settings.set({ petPos })` 落盘 → 日志 `pet dragged {x,y}`；
  - 松手 `moved=false`（纯点击）：只停轮询，**不吸附不落盘**（避免每次点击写一次文件）；
  - 窗口创建时：有 `petPos` 用之（再 clamp 一次防配置手改到屏外），否则默认右下角（主屏工作区 − 尺寸 − 24 留边）。
- **窗口/交互细节**：`frame:false / transparent / resizable:false / minimizable:false / skipTaskbar:true / hasShadow:false`，`showInactive()` 显示不抢焦点；hover 萌宠触发独立 CSS `pet-wiggle` keyframes（translateY+scale+rotate 三拍），transform 独立于 JS 切帧互不干扰；帧图 `width/height:100%` + 内缩 padding（8px 7px 5px 7px）留透明边距——hover 跳起/放大时头脚不被窗口裁切（修复历史「跳起头被截」「整体透明」两 bug）；IPC 通道在 PetWindow 内 `e.sender !== this.win?.webContents` 直接丢弃（防主渲染进程误触发）。
- 实现：`src/main/pet/PetWindow.ts`（窗口生命周期+模式+拖动）/ `resources/slotbot/pet.html`（帧动画+wiggle+手势阈值）/ `resources/slotbot/pet-preload.cjs`（contextBridge `petAPI.clicked/dragStart/dragEnd(moved)`）/ `src/main/index.ts`（app ready `new PetWindow(() => mainWindow, settings)`，createWindow 内 `pet.watch(mainWindow)`）/ `src/main/ipc.ts`（registerIpc 注入 pet + settingsSet → `pet.applyMode()`）/ `src/shared/types.ts`（`PetMode` + `AppSettings.pet`/`petPos?`）/ `src/main/config/settings.ts`（`DEFAULTS.pet='overlay'` + migrate 校验 + `sanitizePetPos` 有限数字对，非法回退 undefined 走默认右下角）/ `src/shared/ipc.ts`（petClick/petDragStart/petDragEnd 三通道）/ `src/renderer/src/components/SettingsView.tsx`（PetSection，工具分组 `tool-pet` 子页，PawPrint）/ i18n（zh+en：子页 `petSection/petModeHint/petOverlay/petDesktop/petOff` + 工具项 `settingsToolPet/settingsToolPetHint`）。

## 五、关键实测结论（新对话必读的坑）

- kimi CLI 0.29.1 ACP：sessionCapabilities 仅 `{list, resume}`；`session/fork` 返回 -32601（SDK 有方法 ≠ agent 实现）；探针脚本 `scripts/probe-fork.mjs`
- kimi spawn 方式：PowerShell 执行策略拦 .ps1 shim，必须 `node <APPDATA>/npm/node_modules/@moonshot-ai/kimi-code/dist/main.mjs acp`（resolveKimi.ts 已封装；codex 同理 `@openai/codex/bin/codex.js`）
- 子进程用 `process.execPath + ELECTRON_RUN_AS_NODE=1`，dev/打包通用
- codex app-server 帧：ndjson、**无 `jsonrpc:"2.0"` 字段**；先 `initialize` 后必须发 `initialized` 通知
- codex wire_api 只剩 `responses`（chat 已删）→ 内置代理是必经之路；自定义 provider 无需登录（requiresOpenaiAuth=false）
- codex turnId 是字符串，客户端自增 int 做映射；turn/start 响应即返回，完成以 `turn/completed` 通知为准
- MiniMax `<think>` 内联在 content：Kimi/Omp/Opencode 三个 adapter 均接 ThinkSplitter 二次分流（opencode server 对 text part 不拆 think 标签，2026-07-29 补齐）
- kimi coding plan 端点（api.kimi.com/coding）有 UA 白名单：ConfigWriter 自动注入 claude-cli UA
- zustand v5 selector 禁止内联 `?? []` / map / filter（返回新引用 → useSyncExternalStore 无限循环白屏）；用模块级 EMPTY_XXX 常量兜底
- kimi setSessionMode 不总回推 current_mode_update：store.setMode 已做乐观更新
- 主项目 package.json `type: "module"`：内嵌 CJS 资产（ai-server）需自带 `{"type":"commonjs"}` 的 package.json
- electron-builder 打包需 `signAndEditExecutable: false`，否则 winCodeSign 缓存解压 symlink 失败
- dev 时若 7777 被占用说明有旧 dev server 残留，杀掉 electron.exe 重启（旧实例会导致改动不生效的假象）
- **opencode 实测坑（2026-07-28，本机 CLI 1.17.18）**：
  - 回合结束唯一可靠信号 = SSE `session.idle`（POST message 的 HTTP 响应也会阻塞到完成但只作错误通道，错误顺序实测 session.error → idle）；`message.part.updated` 是**全量快照非增量**（按 partID 记已发长度自算 delta）；用户消息也推 part 事件（按 message role 过滤 echo）
  - `GET /config/providers` = 已连接可用集（handler 调 Provider.list，OpenAPI summary 字面误导）；zen 免费模型无凭据时以 public key 自动加载**免登录可用**；openchamber 选择器同源，`/provider` 全目录仅其 Add-provider 管理页用
  - `--port 0` ≠ 随机端口（优先抢 4096）；未设 OPENCODE_SERVER_PASSWORD 时 serve 无鉴权；permission 应答 legacy 端点 `POST /session/{id}/permissions/{permissionID}` body `{response: once|always|reject}`；事件 `permission.updated`（Permission 对象）/`permission.replied`
  - opencode server **无配置文件 watcher**：改 opencode.json 后运行中实例握旧快照，必须重启 serve 才生效（仅 PATCH /config API 会触发实例重建）
  - 思考档位 = 模型级 reasoning variants：自定义 provider 模型需在 opencode.json 模型条目加 `"reasoning": true` 才生成档位；且 id 含 kimi/minimax/qwen/glm 等关键词的模型被 transform 源码显式排除（MiniMax-M3 特判例外 [none,thinking]）
- **node-pty 实测坑**：本机无 VS 编译工具链，官方 node-pty 源码编译必败；`@lydell/node-pty` 预编译分支是 **N-API 二进制**（napi_register_module_v1），ABI 稳定，Electron 33 免 rebuild 直接加载（已验证 spawn ConPTY 正常）
- **omp 实测坑（2026-07-29，本机 omp/17.1.8，详见 docs/probe-omp-findings.md）**：
  - ACP 运行时面无 approval 精细控制：`set_mode` 只认 plan/default（yolo/auto/write → Internal error）；auto/yolo 靠 spawn flag（`--approval-mode write` / `--auto-approve`），创建时定、中途切需重开
  - thinking 档位动态：无模型仅 off/auto；带 `--model` 后扩展出目录 thinking[] 精细档；spawn **必须带 --model**（否则无默认模型，prompt 秒报 Internal error）
  - 探针陷阱：设 `PI_CODING_AGENT_DIR` 指向空目录会把 models.yml/凭据一起隔离 → prompt 必败；适配器不设此变量
  - prompt 响应带真实 usage（inputTokens/outputTokens/totalTokens/cachedReadTokens），优于 usage_update 快照
  - tool_call 事件形态与 kimi ACP 完全同源（kind/locations/rawInput/content 嵌套），KimiAdapter 映射直接兼容；omp 对 headless 子代理（task）强制 yolo，主会话审批不约束它们（plan 模式例外：task 子代理被强制只读工具集）
  - omp 迭代快（fork 项目单一维护者主导）：版本 pin 17.1.8，设置页越线显契约漂移警告，异常优先回退基线版本
- **Electron 文件拖放**：必须在 window 级 preventDefault dragover/drop（否则拖文件导航到 file:// 且子元素 drop 不稳定触发）；Windows 下 dragover 还需显式设 `dataTransfer.dropEffect='copy'`
- **Tailwind CSS 变量色**：`err: 'var(--err)'` 字符串定义不支持 `/30` 透明度修饰符（类静默不生成退白边框）；withAlpha 函数式定义只在纯数字透明度时生成静态 color-mix，普通类保持原样 var()（卷入 --tw-*-opacity 变量 calc 会让全部边框退白）

## 六、代码地图

```
cyberslots/
├ src/shared/          types.ts(统一模型/设置/事件/QueuedMessage排队消息) ipc.ts(通道契约) presets.ts(provider预设)
├ src/main/
│  ├ index.ts          入口：portable data 重定向、窗口(titleBarOverlay)、单实例、防孤儿
│  ├ windowTheme.ts    配色×明暗→原生窗口颜色
│  ├ ipc.ts            IPC 注册（薄胶水，key 掩码在此）
│  ├ outbox.ts         排队队列持久化（userData/outbox.json 原子写，§4.5）
│  ├ config/settings.ts    SettingsStore（safeStorage、迁移、dev seed .dev/secrets.json）
│  ├ config/ConfigWriter.ts kimi-home + codex-home 的 config.toml 生成
│  ├ engine/EngineAdapter.ts 引擎接口（prompt/cancel/setModel/setMode/fork?/compact?/steer?）
│  ├ engine/SessionManager.ts 会话中枢（fork/forkToEngine/steer/compact/markRead/通知/contextSeed）
│  ├ engine/changeTracker.ts + shadowGit.ts 变更台账与影子 git 快照（接受·回退 + 逐提问 marks 还原点，§4.19）
│  ├ engine/compatAudit.ts 引擎兼容性审计单例（降级点记账：指纹聚合计数+JSONL样本+节流推送，§4.21）
│  ├ engine/kimi/       KimiAdapter.ts resolveKimi.ts thinkSplitter.ts
│  ├ engine/codex/      CodexAdapter.ts rpc.ts(ndjson-rpc) resolveCodex.ts
│  ├ engine/opencode/   OpencodeAdapter.ts OpencodeServerHost.ts OpencodeEventHub.ts resolveOpencode.ts
│  ├ engine/omp/        OmpAdapter.ts(ACP同kimi基建+background回合+命令黑名单) resolveOmp.ts(CLI解析+快照+models目录)
│  ├ race/              RaceOrchestrator.ts(赛马状态机,依赖注入RaceSessionHost) RaceManager.ts(组合根,桥SessionManager+IPC+races.json) racePrompts.ts(各阶段提示词, §4.20)
│  ├ usage/providerQuota.ts 供应商套餐余量/余额（key探测+代查+TTL缓存，§4.16）
│  ├ terminal/TerminalService.ts 内嵌终端后端（@lydell/node-pty 真 PTY，按会话复用）
│  ├ proxy/AiServerHost.ts 内置代理托管（utilityProcess、动态端口、协议槽位）
│  ├ cron/              CronService.ts cronMatch.ts
│  ├ slash/slashService.ts 斜线命令候选扫描（引擎全局+项目级 skills/commands，只读）
│  ├ pet/               PetWindow.ts 桌面萌宠窗（模式切换/拖动跟随/位置持久化，§4.28）
│  └ fs/fsService.ts    工程树/预览/写入(边界检查)/git状态/openIn/拖放导入(importPaths)/粘贴图临时文件(saveTempAttachment)
├ src/renderer/src/
│  ├ i18n.ts            zh/en 字典 + useT()
│  ├ selections.ts      选区引用序列化/截断（selection 块注入 prompt）
│  ├ store/chatStore.ts 唯一状态源（事件折叠/队列/goal/effort/筛选/心跳/opencodeCatalog 懒加载）
│  └ components/        App Sidebar NewSessionView ChatView(含rail+心跳) Composer(功能区全家桶)
│                       ChipInput(contenteditable+文件chip) EngineIcon(引擎品牌SVG,currentColor随主题) SlashMenu(斜线命令补全弹层) OpencodeModelPicker(完整版选择器) SelectionChip(选区卡片+快照预览)
│                       TurnRail(回合导航刻度条, codex同款, §4.15) QuestionPin(顶部钉住当前提问, §4.24)
│                       mission/(MissionControl看板 SessionCard卡面直批 cronNext, §4.18)
│                       UsageView(用量统计大窗, §4.16) UsageQuota(用量入口+悬浮小窗+余量行)
│                       TerminalPanel(xterm内嵌终端) MessageList(工具聚合组+活动指示器, §4.3) MessageItem(思考块/编辑卡/命令条/To-dos卡/FileTypeIcon) PermissionSheet PlanWidget
│                       UndoConfirmDialog(提问级回退确认弹窗, §4.19)
│                       race/(RaceView赛马全屏视图 RaceCircuit赛程HUD RaceLane泳道 ArtifactsPreview产物预览 JudgePanel裁判台 RaceSetup发起面板 RoleTuneDialog调参 EliminateButton二段确认✂ RaceStatsCard赛后统计卡 modelCatalogs目录hook, §4.20) + store/raceStore.ts
│                       SettingsView(全页) ScheduledView(定时任务管理+绑定态锁定+会话过滤空态, §4.9) WorkspaceDialog ErrorBoundary
│                       cron/(CronBuilder可视化多时间点 TimePicker主题化时间选择 cronFmt多时间点描述, §4.9) CronMigrateDialog(fork/切引擎迁移确认, §4.9)
│                       workspace/(Panel FileTree(拖放导入) FilePreview(划选添加到对话) DiffView)
├ resources/ai-server/  内嵌代理（上游原样 + config.js shim + package.json CJS 标记）
├ resources/slotbot/    桌面萌宠自包含页（pet.html + pet-preload.cjs + f1~f4 帧图，§4.28）
├ scripts/              phase0-verify.mjs probe-fork.mjs probe-endpoints.mjs probe-opencode.mjs 等探针
├ docs/phase0-findings.md
└ electron-builder.yml
```

- 常用命令：`npm run dev`（watch）/ `npm run typecheck` / `npm run pack:dir` / `npm run dist`
- dev 密钥：`.dev/secrets.json`（gitignored，改动后自动重播种 providers）

## 七、执行纪律（用户规矩，必须遵守）

- 阶段门禁：写码 → typecheck → 运行验证（ComputerUse 真机实测）→ commit → 下一步
- 三思而后行；代码优雅、模块化、易维护、可拓展、零隐藏 bug；「只给一次机会，要一次跑通」
- 本地 commit 自动做，push 需用户确认
- 圆角体系：模态 rounded-2xl / 卡片面板 rounded-xl / 按钮输入 rounded-lg / 小件 rounded-md；阴影：模态 2xl / 下拉 lg / 卡片 sm；交互都带 transition
- 新增用户可见文案必须进 i18n 字典（zh + en 两份）
- UI 疑问随时问用户，无疑问自动执行不停顿

## 八、已知遗留小项（下轮顺手修）

- English 下 Composer 权限选择器（手动审批/全自动/YOLO）未入 i18n 字典
- kimi「Approve for this session」对同回合并发的第二个同名授权不生效（引擎侧行为）——可选做客户端侧会话内自动批准记忆
- Goal 状态为内存态，应用重启丢失（可选持久化；排队队列已于 2026-08-12 经 outbox.json 持久化，见 §4.5）
- outbox 排队队列 300ms 防抖：正常关闭有 beforeunload 兜底 flush；异常闪退在最后 300ms 内的队列变更仍可能丢（可接受窗口，见 §4.5）
- ScheduledView 删除任务无二次确认（可复用侧栏二段确认模式）
- 打包版无应用图标、未签名（杀软误报风险，后期项）
- 旧会话（消息持久化功能之前创建的）历史为空，属历史数据非 bug

## 九、后续路线（未做，按优先级）

### P1 待做
- （✅ 已完成）diff 查看器 + 文件变更逐个/全部 接受·回退 — 见 §4.7
- @ 文件补全（commands.update 事件已透传，UI 未做）
- （✅ 已完成）slash 命令菜单（目录扫描 skills/commands + 引擎推送内置命令三组合并 + 发送侧跨引擎路由）— 见 §4.4
- 会话搜索（sqlite FTS 或简单全文）、导出 Markdown、会话重命名/置顶 UI（置顶字段已有）
- MCP 统一管理页（双引擎 config 同步）
- CLI 路径设置项（cliEntry 参数 adapter 已支持，设置页未暴露）
- 托盘、开机自启、全局快捷键、窗口记位、electron-updater

### P2 待做
- swarm 进度面板增强（模型/token/耗时列；依赖引擎事件面，可能需 fork）
- 成本仪表盘（usage 事件已有 costUsd 字段）
- 执行过程时间线
- （✅ 已完成）回退提问 — 见 §4.19（逐提问影子快照 + 消息截断 + contextSeed 重播，未用 codex fork/rollback 与 kimi 重放的旧设想）

### 阶段 5：your-kimi fork（按需启动，用户确认后才做）
- toolModelRouter：按工具类型路由 subagent 模型（读类→小模型，写类→主模型）+ 规则表 UI + 决策日志
- acp-adapter 补 session/fork 原生实现（替换现在的历史重放降级）
- swarm.run 硬触发接口
- fork 改动集中三个独立模块，rebase 冲突面小

## 十、验证方式

- 运行验证统一用 ComputerUse 子代理真机操作 dev 窗口（electron.exe），要求逐项截图 + 异常逐字记录
- 协议级疑问先写探针脚本定案（scripts/ 下已有范例），不要靠猜
- E2E 涉及真实模型调用：MiniMax-M3 与 kimi-for-coding 均已验证可用（key 在 .dev/secrets.json）
- 引擎测试注意：kimi 回复可能 20 秒内完成，测队列/steer 需用长任务（如写多文件）
