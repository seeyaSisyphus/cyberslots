# 4.121 手机端向用户提问卡片单行贯穿排布与桌面端同构收口 · 序号徽标与长文本自适应换行 · 兜底跳过抽离与多选确认链路 · 自定义输入平滑切换

## 1. 需求与背景

用户在手机端（`mobile/` PWA / 手机浏览器）使用会话远程交互，模型发起用户提问（Ask User / Question）时，截取实机界面反馈：
> 「移动端向用户提问的时候，每一个选项占用一行和桌面端的 布局结构类似」

实机截图中，卡片标题为“编辑卡的点击行为按哪个方案改？”，正文说明为“交互方案”，下方 4 个方案选项：
1. `卡内展开当次编辑 (Recommended)`
2. `维持跳右侧面板`
3. `两种都要`
4. `跳过`

由于原实现直接复用了普通权限审批的 `flex flex-wrap gap-1.5` 与 `flex-1 rounded-full` 挤压排布，导致 4 个选项被硬生生挤在狭窄的手机视口同一行内，全部被压成怪异的圆形/椭圆形球体，长文本多重折叠变形，视觉观感与可用性严重受损。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与双端交互同构收口**。
- **根因分析**：
  1. 移动端最初在设计审批卡片 `ApprovalCard.tsx` 时，仅按底层系统权限请求（`kind === 'permission'`，如执行命令、写文件、网络请求的“本次允许 / 始终允许 / 拒绝”）的短词二元/三元按钮进行简单横向排布；
  2. 系统设计时漏掉了模型向用户提问（`card.isQuestion === true`）场景下长文本方案、多选项、单选整行即答与多选勾选的专属交互设计，使提问卡直接跌入普通权限按钮的横排 flex 逻辑；
  3. 忽视了提问卡选项属于业务方案陈述（字数通常较长且带有 Recommended 等标注），强制 `flex-1 rounded-full` 导致按钮高度被内容撑大畸形，彻底破坏了圆角胶囊的美感；
  4. 引擎适配器（Codex / Claude / Dsh 等）在构造提问协议时，通常会自动追加一条 `reject_once` 的兜底「跳过」选项；桌面端 `QuestionCard` 会将此跳过选项单独提取并置于底部操作区，而移动端原先未对跳过选项进行识别与分流，将其与正常方案混杂在一起；
  5. 多选题（`card.multiSelect`）原先仅以单薄的原生 checkbox 列表呈现，未提供与桌面端同构的序号徽标、选中高亮与按原序提交机制。

---

## 3. 核心设计与改造细节

完全对齐桌面端 `QuestionCard`（`src/renderer/src/components/PermissionSheet.tsx`）的成熟结构与视觉语言，为移动端提问卡片重构专属骨架：

```
┌──────────────────────────────────────────────┐
│  [K'] 编辑帖文件变更展示问题                  │
│  编辑卡的点击行为按哪个方案改？  [← 上一题] ENGINE │
│                                              │
│  ┌────────────────────────────────────────┐  │
│  │ 交互方案                                │  │
│  └────────────────────────────────────────┘  │
│                                              │
│  ┌────────────────────────────────────────┐  │
│  │ ①  卡内展开当次编辑 (Recommended)    > │  │ 42px
│  └────────────────────────────────────────┘  │
│  ↕ 6px (space-y-1.5)                         │
│  ┌────────────────────────────────────────┐  │
│  │ ②  维持跳右侧面板                     > │  │ 42px
│  └────────────────────────────────────────┘  │
│  ↕ 6px                                       │
│  ┌────────────────────────────────────────┐  │
│  │ ③  两种都要                           > │  │ 42px
│  └────────────────────────────────────────┘  │
│                                              │
│  [ 或输入自定义回答…               ] [ 跳过 ] │
└──────────────────────────────────────────────┘
```

### ① 选项单行独立排布（`w-full` 垂直列表）

- 每一个常规选项（`choices`）占满一整行（`w-full flex items-center gap-2.5 rounded-xl border border-line/70 bg-bg-panel/60 px-3 py-2.5`）；
- **左侧 22px 序号徽标**：`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-line text-[11.5px] font-medium text-ink-soft bg-bg`，单选展示序号 `1, 2, 3...`；
- **中间方案文本自适应**：`min-w-0 flex-1 text-[13px] font-medium leading-snug text-ink break-words`，支持长文本自然折行，彻底消除字数差异造成的排版畸形；
- **右侧向右指示箭头**：常驻浅色 `<ChevronRight size={14} className="shrink-0 text-ink-faint opacity-60" />`，明确提供触控行引导；
- **触控交互**：单选题点击整行直接提交答复（`void respond(o.optionId)`），自带 `active:scale-[0.99] active:bg-bg-hover` 按压反馈；列表容器自带 `max-h-[48vh] overflow-y-auto` 防超长视口溢出。

### ② 多选模式（`card.multiSelect`）完整闭环

- 选项行同样保持整行排布，未选时展示序号数字，勾选后徽标转为实色品牌高亮勾选徽标（`<Check size={12} />`）且整行背景高亮（`border-accent/60 bg-accent/10`）；
- 底部确认按钮（`t('confirm')`）在未选时禁用，选定后点亮，点击按原始选项声明顺序提取已勾选的 `optionId` 数组并提交。

### ③ 兜底跳过智能抽离与底部栏动态联动

- 引入 `isRejectOption` 识别逻辑，将 `reject_once` / `skip` / `__cancel__` / `跳过` / `Skip` 等兜底选项从 `choices` 列表中剥离；
- 底部输入框（`placeholder="或输入自定义回答…"`）支持回车提交；
- **操作按钮动态切换**：
  - 输入框无文字时：单选展示边框浅底「跳过」按钮（点击直接提交跳过）；多选展示「确定」按钮；
  - 输入框输入文字后：右侧操作区平滑切换为金色实色「发送」大圆角按钮（`<SendHorizonal size={12} />`），优先投递自定义文本回复。

### ④ 正文展示与上一题返回

- 问题的补充说明（`card.body`）展示为可滚动的轻柔边框面板（`max-h-36 overflow-y-auto rounded-xl border border-line/60 bg-bg-panel/40 px-3 py-2 text-[12px] leading-relaxed text-ink-soft`）；
- 多轮提问流程中的「上一题」（`card.canBack`）提炼至标题栏右侧（带 `<ChevronLeft size={13} />`），节省手机纵向视口空间。

### ⑤ 标题独占全宽与长 URL 强制折行及顶栏解耦（2026-09-28 追加）

用户附实拍截图反馈「超出范围了」：当模型提出的问题标题中包含未断字的长 URL（如 `http://localhost:<port>/aiApiPrefix/api/v1/sessions/<uuid>`）时，文字横向穿透了右侧的 `ENGINE` 来源徽标和 `X` 关闭按钮，冲出卡片外边缘。

- **根因分析**：
  1. `card.title` 缺少强制折行类名，浏览器遵循 `overflow-wrap: normal` 不在长单词/URL 内部断行，导致横向溢出；
  2. 多行长标题与右侧控制按钮（上一题 `canBack`、`ENGINE` 来源徽标、`X` 关闭按钮）强行塞在同一个 `flex items-center gap-2` 容器中，不仅右侧抢占了约 100px+ 宽度加剧挤压，且 `items-center` 会将按钮垂直居中在 4 行标题的正中间（第 2~3 行高度），文字溢出时正好穿过按钮下方产生恶性重叠。
- **收口方案**：
  1. **顶栏操作与标题解耦**：第一行构建统一的 Header 顶栏，左侧展示会话信息（`EngineIcon` + `host?.title`，带截断保护）或类型指示（「模型提问」/「请求授权」），右侧集中放置上一题（`canBack`）、来源徽标（`origin`）与关闭按钮（`X`），保证关闭按钮与操作区恒定固定在卡片绝对右上角；
  2. **第二行标题独占全宽**：`card.title` 独占整行（100% 可用宽度），不再被右侧按钮挤压；声明 `break-words [overflow-wrap:anywhere]`，超长 URL / 路径在容器边缘自然平滑折行；
  3. **正文与全链路同构防护**：`card.body`、选项名、普通权限卡正文、移动端流内提问卡 `TurnParts.tsx`、桌面端 `PermissionSheet.tsx`（`QuestionCard`）与 `MessageItem.tsx` 全链路补齐 `break-words [overflow-wrap:anywhere]`。


### ⑥ 权限审批与提问弹窗最大高度封顶与内部滚动收口（2026-10-28 追加）

用户实拍截图报障「权限审批弹窗要限制最大高度，这种内容太长了高度超出了手机高度」：当引擎抛出长命令（如长 bash 管道/脚本）或将整段文件写入内容放入审批请求标题/正文时，手机端审批/提问弹窗及会话流内「模型提问」记录卡纵向自由撑高，总高度远远超出手机视口，导致顶栏关闭/收起与底部操作按钮（批准/拒绝/发送）被顶出视口下边缘而无法点击。

- **根因分析**：
  1. `mobile/src/components/ApprovalCard.tsx` 的非计划评审分支根节点缺少 `max-h` 与 `flex-col` 约束，且标题区 `card.title` 缺少高度上限，面对大段多行代码标题时纵向无限撑开；
  2. 底部悬浮卡片弹层外壳 `mobile/src/components/Sheet.tsx` 在 `float` 模式（`!isDock`）下未声明最大高度封顶，且软键盘弹起时未计算扣减 `maxHeight`；
  3. 会话流内提问记录卡 `mobile/src/components/TurnParts.tsx` 的 `QuestionRecordCard` 对 `msg.question` 与 `msg.answeredNote` 未设限高，导致历史消息流中该记录卡同样被超长文本撑破整屏。
- **收口方案（契约 481）**：
  1. **ApprovalCard 限高与弹性流（`ApprovalCard.tsx`）**：根容器声明 `flex max-h-[75vh] flex-col`；顶栏 Header 与底部操作/输入区声明 `shrink-0` 确保视口可见可达；标题区声明 `scroll-quiet flex max-h-40 shrink-0 items-start gap-1.5 overflow-y-auto` 并保留 `whitespace-pre-wrap`；正文（`max-h-36` / `max-h-40`）与选项区（`max-h-[48vh]`）在 `min-h-0 flex-1 flex-col` 容器内自适应滚动，统一挂载 `.scroll-quiet`（契约 357）；
  2. **Sheet float 模式硬顶与键盘避让（`Sheet.tsx`）**：`float` 变体挂载 `scroll-quiet max-h-[82vh] overflow-y-auto`，软键盘弹起时统一按 `calc(82vh - ${kbInset}px)` 扣减 `maxHeight`；
  3. **流内提问记录卡限高滚动（`TurnParts.tsx`）**：`msg.question` 声明 `scroll-quiet max-h-40 overflow-y-auto`，`msg.answeredNote` 声明 `scroll-quiet max-h-32 overflow-y-auto`，长文本在卡内滚动且不破坏流式排版。
---

## 4. 关键改动文件

| 文件 | 变更说明 |
|---|---|
| `mobile/src/components/ApprovalCard.tsx` | 重构 `card.isQuestion` 专属单行列表与底部自适应操作栏；收口顶栏 Header 与标题行解耦，补齐 `break-words [overflow-wrap:anywhere]` 彻底根治长 URL 穿透与错位 |
| `mobile/src/components/ApprovalCard.test.tsx` | 补齐单选单行排布、多选勾选提交、自定义输入动态切换、长 URL 标题折行保护与顶栏解耦等全套单测 |
| `mobile/src/components/TurnParts.tsx` | 会话流内提问卡 `QuestionRecordCard` 补齐 `break-words [overflow-wrap:anywhere]` 折行保护 |
| `src/renderer/src/components/PermissionSheet.tsx` | 桌面端提问卡 `QuestionCard` 与正文补充区同步补齐 `break-words [overflow-wrap:anywhere]` |
| `src/renderer/src/components/MessageItem.tsx` | 桌面端会话流内提问卡 `QuestionRecord` 补齐 `break-words [overflow-wrap:anywhere]` |
| `AGENTS.md` | 契约 39 补充移动端提问卡标题独占全宽、长文本折行保护与顶栏解耦强制规范 |
| `mobile/src/components/ApprovalCard.tsx` | 根容器限高 `max-h-[75vh]` + `flex-col`，标题区限高 `max-h-40` 滚动，操作区 `shrink-0` 锁定 |
| `mobile/src/components/Sheet.tsx` | float 变体补齐 `max-h-[82vh]` 封顶与键盘弹起动态扣减 |
| `mobile/src/components/TurnParts.tsx` | `QuestionRecordCard` 的问题与回答正文补齐 `max-h-40` / `max-h-32` 内嵌滚动 |
| `mobile/src/components/ApprovalCard.test.tsx` | 补充超长内容限高、各区滚动与 `scroll-quiet` 守卫断言 |
| `mobile/src/components/Sheet.keyboard.test.tsx` | 补充 float 模式默认限高 82vh 与键盘弹起高度扣减回归测试 |
| `docs/agents/mobile.md` | 新增契约 481：移动端权限审批与提问弹窗最大高度封顶与内部滚动规范 |

---

## 5. 验证结果

1. **单元测试覆盖**：
   - 执行 `npx vitest run mobile/src/components/ApprovalCard.test.tsx`，6 项测试全部通过（含新增的长 URL 标题折行保护与顶栏解耦断言）；
   - 移动端会话流组件测试 `TurnParts.taskCard.test.tsx`（25/25 PASS）、`QuestionPin.test.tsx` 全部绿标通过。
2. **移动端生产构建与资源同步**：
   - 执行 `npm run build:mobile`，Vite 打包与 TypeScript 校验 100% 成功。
3. **全局类型检查与规范守卫**：
   - 执行根目录 `npm run typecheck`（Node + Web 双配置 + 544 个文件 hooks-guard 静态守卫 + 960 个 check-reuse 守卫）零错误通过；移动端 `tsc --noEmit -p mobile/tsconfig.json` 零错误。
4. **超长内容限高定向回归**：
   - 执行 `npx vitest run mobile/src/components/ApprovalCard.test.tsx mobile/src/components/Sheet.keyboard.test.tsx mobile/src/components/Sheet.drag.test.tsx mobile/src/components/Sheet.layer.test.tsx`，4 个文件 38 项测试全部通过（含摘除 `max-h-[75vh]` 的反例可失败性自检验证）；
   - 全局静态门禁（`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard` / `test-policy-guard`）全绿。
---

> [← 返回功能索引](../index.md)
