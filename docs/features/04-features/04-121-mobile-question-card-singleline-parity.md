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

---

## 4. 关键改动文件

| 文件 | 变更说明 |
|---|---|
| `mobile/src/components/ApprovalCard.tsx` | 重构 `card.isQuestion` 专属单行列表与底部自适应操作栏，抽离 `skipOption`，支持单/多选与自定义文本动态切换 |
| `mobile/src/components/ApprovalCard.test.tsx` | 新增单选单行排布、多选勾选及原始顺序提交、自定义输入动态切换发送按钮 3 组完整单测 |
| `AGENTS.md` | 在移动端规范中沉淀第 37 条「移动端提问卡单行贯穿与双端同构规范（强制）」 |

---

## 5. 验证结果

1. **单元测试覆盖**：
   - 执行 `npx vitest run mobile/src/components/ApprovalCard.test.tsx`，3 项测试全部通过（单选各选项独立单行渲染与作答、多选勾选与原序提交、输入文本动态切换发送按钮）。
2. **移动端生产构建与资源同步**：
   - 执行 `npm run build:mobile`，Vite 打包与 TypeScript 校验 100% 成功；
   - 静态资源同步至 `resources/relay-server/mobile`。
3. **全局类型检查与规范守卫**：
   - 执行根目录 `npm run typecheck`（Node + Web 双配置 + 191 个文件 hooks-guard 静态守卫）零错误通过。

---

> [← 返回功能索引](../index.md)
