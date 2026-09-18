# 4.227 移动端提问气泡实体灰阶重塑与吸顶胶囊右对齐同构（2026-09-17）

## 1. 背景与用户反馈

用户在移动端 PWA 进行长对话交互时，针对消息视觉层级与顶部吸顶胶囊提出两项关键体验反馈：
1. **提问气泡与回答正文样式区分不明显**：在浅色模式下，用户提问气泡几乎看不出卡片轮廓，与纯白底色融为一体；而助手回答中的代码块（`bg-bg-panel` `#f1f3f7`）具有很强的卡片实体感，导致视觉重心发生倒错（代码块比提问气泡更显眼，提问气泡变成了弱存在感元素）。
2. **吸顶提问胶囊（QuestionPin）视觉噪点与对齐偏差**：此前移动端上线的 QuestionPin 胶囊采用居中悬浮并带有 `↑` 向上箭头。用户反馈指出「不需要向上箭头，应该像桌面端一样放到右边而非中间」，指示箭头不仅浪费了手机窄屏宝贵的横向排版空间（导致提问正文被过度截断），且容易给人带来多余的操作噪音与心理负担；居中悬浮也与右浮动的提问气泡断绝了空间连续性。

经排查，这两项问题属于**移动端对话视觉对比度阶梯设计不足与跨端吸顶组件行为未同构引发的功能设计遗漏与视觉体验收口**。

---

## 2. 核心改进

### 2.1 提问气泡中性实体灰阶重塑（彻底根除白底融化）
* **底色对比度升级**：将提问气泡底色从极浅发黄的 `var(--accent-soft)`（浅色 `#fdf8ee`，与背景 `#ffffff` 对比度仅 1.04:1）升级为中性灰阶 **`var(--bg-hover)`**（浅色 `#e8ebf0`、深色 `#2c2a27`），与纯白底色建立温润稳定的灰阶落差（对比度提升至 ~1.2:1），彻底杜绝在强光或护眼模式下气泡消失的缺陷；
* **微边框与环境阴影**：为气泡外壳挂载极细微边框 `1px solid color-mix(in srgb, var(--line) 75%, transparent)` 与微弱环境光阴影 `box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03)`，以现代克制的手法勾勒出实体卡片包裹感；
* **四角对称饱满大超椭圆**：严格尊重用户决策「不要非对称微倒角」，四角均一保持全应用宏观大容器规范的 `rounded-[22px]`，保持视觉纯净对称；
* **截断折叠遮罩对齐**：超长提问（超过 10 行）底部收起渐隐遮罩同步改为 `linear-gradient(to top, var(--bg-hover), transparent)`，并加挂 `rounded-b-[22px]`，杜绝底色断层或下边缘溢出直角。

### 2.2 一问一答呼吸分组节奏（Chunking）
* **差异化垂直留白**：在提问气泡根容器挂载 `pt-3 pb-1`（顶部 12px、底部 4px）；
* **视觉节奏落差**：上一轮回答结束（工具卡/统计行/代码块）到本轮提问之间自然拉开约 **20px** 的明显段落间距；而本轮提问到助手的思考过程或回答正文之间保持紧凑的 **12px** 间距；
* **阅读体验**：扫视长对话时，每个提问与它激发的回复在空间上自然聚拢成结构清晰的单元，不同回合层次分明。

### 2.3 吸顶提问胶囊（QuestionPin）桌面端同构收口
* **真机滚动监听补全**：排查并修复此前 `QuestionPin.tsx` 漏挂 `addEventListener('scroll', run, { passive: true })` 导致手机端滚动时不重新计算钉住状态的关键缺陷，加入定时器稳定态驱动真实 scroll 事件的回归单测守卫；
* **右对齐同轴贯通**：外层容器从 `justify-center` 改为 **`justify-end px-4`**，使吸顶胶囊右边缘与消息流中所有右浮动的提问气泡在垂直基准线上绝对同轴贯通，严格对齐桌面端 `QuestionPin`「胶囊右对齐呼应用户气泡位置」的交互哲学，同时自然避开手机顶部正中的挖孔/刘海与同步状态横幅；
* **移除向上箭头，释放文本宽度**：彻底移除多余的 `↑` 箭头，按钮内部纯粹呈现 `{pinned.text}`（配 `truncate` 单行截断），不仅消除操作视觉噪音，更为窄屏长文本腾出 3~5 个汉字的可读空间；
* **材质与用户气泡同色系呼应**：胶囊底色升级为 `color-mix(in srgb, var(--bg-hover) 90%, transparent)` + `backdrop-filter: blur(16px)` + 细微边框，与新的中性实体用户气泡保持同源材质呼应。

---

## 3. 涉及文件清单

* `mobile/src/components/MessageBubble.tsx`：用户提问气泡底色、微边框、大圆角、折叠遮罩与 `pt-3 pb-1` 呼吸留白改造。
* `mobile/src/components/QuestionPin.tsx`：补齐 `scroll` 事件监听，改造为右对齐布局、移除 `↑` 箭头、升级为 `bg-hover` 同色系毛玻璃。
* `mobile/src/components/QuestionPin.test.tsx`：更新单测用例，断言胶囊外层右对齐、纯提问文本无箭头，并挂载真实 scroll 监听回归防线。
* `mobile/src/components/MessageBubble.sentAsGoal.test.tsx`：更新 sentAsGoal 气泡单测背景色断言为 `var(--bg-hover)`。
* `AGENTS.md`：沉淀契约 165 规范。

---

## 4. 验证与质量保证

1. **自动化单测回归**：
   * `mobile/src/components/QuestionPin.test.tsx`（5/5 PASS）；
   * `mobile/src/components/MessageBubble*`（3 套件 5 项用例 PASS）；
   * 移动端组件全套件（70 个测试套件，361 项用例 PASS）；
   * 会话页面套件 `SessionPage*`（21 个测试套件，59 项用例 PASS）。
2. **静态类型与代码架构守卫**：
   * `npm run typecheck`（Node + Web 双配置、`hooks-guard` 492 个文件、`check-reuse` 854 个文件）零错误；
   * `npx tsc --noEmit -p mobile/tsconfig.json` 零错误。
3. **真机部署与验证**：
   * 执行 `npm run build:mobile` 生成最新产物并执行 `npm run deploy:lan` 同步至局域网中继与 unpacked 目录，HTTPS 200 对账成功。

> [← 返回总览](../index.md)
