# 4.266 移动端回合统计行自适应换行与 Token 统计下沉体系（2026-09-27）

## 1. 背景与用户反馈

用户在手机端查阅对话长回合输出时附实拍截图反馈：
> 「如果手机端回答结尾的那行，真的放不下要换行，就把token统计放到第二行」

**现象还原**：
在长耗时（如 `106m 57s`）叠加海量 Token 及高缓存命中率（如 `↑ 8.27M (99.3%) · ↓ 452.4k · 87.5 t/s`）的长对话回合收尾行中，旧实现直接将按钮组、`已停止`、各项 Token 指标与回合耗时作为平铺元素放入单个 `flex flex-wrap items-center` 容器内。由于手机窄屏（~360px 可用宽度）空间吃紧，首行恰好排满至 `87.5 t/s ·`，导致末位的用时文本 `106m 57s` 被孤立折行挤压至第二行，形成第一行末尾悬挂分割点 `·`、第二行仅有孤零零一段耗时文本的残缺排版。

**判据**：
属于**功能设计遗漏（移动端窄屏排版与响应式断行自适应收口）** —— 统计行早期只按「单行容纳下或者各项随意折行」粗放规划，未按「基础操作/生命周期元信息（行 1）与资源消耗/Token 指标（行 2）的语义分层与整块换行」规划。

---

## 2. 核心改进

### 2.1 语义分层与结构拆分
将统计行内容结构性拆分为两大逻辑群组：
1. **基础操作元信息（MetaGroup，第一行）**：
   - 操作按钮：复制最终结论（`clipCheck`，存在结论时）、复制完整回答（`copy`）、回答信息详情（`info`）；
   - 生命周期状态：如中止状态 `已停止`；
   - 回合总耗时：`fmtDurationShort(msg.durationMs)`（如 `106m 57s` 或 `12s`）。
2. **Token 消耗统计（TokenGroup，第二行或同行后置）**：
   - 上行输入 Token 与缓存命中百分比（`↑ 8.27M (99.3%)` 或 `↑ ContextUsed`）；
   - 下行输出 Token（`↓ 452.4k`）；
   - LLM 纯生成速率（`87.5 t/s`）。

### 2.2 响应式两态布局与平滑测量
* **两态精准切换**：
  - **单行放得下（`!wrapTokens`）**：容器维持 `flex flex-wrap items-center gap-x-[2px] gap-y-0.5`，基础组与 Token 组同行并列，两者之间挂载中点 `<span className="mx-px shrink-0 opacity-60">·</span>`；
  - **放不下换行（`wrapTokens`）**：容器切为 `flex flex-col items-start gap-y-1`；
    - 第一行收敛为基础操作与耗时（行尾绝对不留悬挂中点 `·`）；
    - 第二行独立承载 Token 统计（行首绝对不带前置中点 `·`），且通过 `pl-1`（4px 内边距）与第一行按钮内的图标墨迹在垂线上 $x=4\text{px}$ 绝对对齐贯通。
* **内在尺寸不变性计算**：
  - 测量逻辑在 `useLayoutEffect` 内同步执行（paint 之前完成状态收敛，零视觉闪烁）；
  - `tokensWidth` 通过累加 TokenGroup 各子项 `whitespace-nowrap` 胶囊的 `offsetWidth` 计算，不受外层换行影响，彻底消除「换行后宽度变化导致反复震荡」的死循环；
  - 结合 `ResizeObserver` 动态监听容器尺寸，旋转横屏或可用宽度变大时自动优雅回弹为单行。

### 2.3 边界安全与极简退化
* 无 Token 统计（如 kimi 字符估算 approx 隐藏 Token）时，仅展示第一行用时与状态，不生成空第二行；
* 无任何数据且非 cancelled 时返回 `null`，保持干净 DOM；
* 第二行内部保留 `flex-wrap`，在极端窄屏（如 <280px）下仍具备兜底防溢出能力。

---

## 3. 涉及文件清单

* `mobile/src/components/TurnParts.tsx`：重构 `TurnStats` 结构为基础元信息与 Token 统计双组，接入 `useLayoutEffect` + `ResizeObserver` 自适应换行状态机。
* `mobile/src/components/TurnParts.turnStats.test.tsx`：新增单测套件，覆盖充足宽度单行呈现、窄屏自适应换行两行分流、用户截图场景（已停止+106m 57s与长Token）、纯用时单行等 4 项用例。
* `mobile/src/rpc/protocol.ts`：补齐 `RemoteCronTask.pausedByArchive` 字段类型定义（对齐 shared 类型）。
* `AGENTS.md`：沉淀契约 228 规范。
* `docs/features/index.md` & `docs/features/00-changelog.md`：同步功能变更与索引。

---

## 4. 验证与质量保证

* `AGENTS.md`：沉淀契约 229 规范。
   - `npm test -- mobile/src/components/TurnParts.turnStats.test.tsx`：4/4 全绿通过；
   - `npm test -- mobile`：全部 136 个测试文件、695 项用例全数通过。
2. **静态守卫与构建验证**：
   - `npm run typecheck`（node + web 双配置 + hooks-guard 533 文件 + check-reuse 939 文件）零错误通过；
   - `npx tsc --noEmit -p mobile/tsconfig.json` 移动端类型检查 0 错误；
   - `npm run build:mobile` PWA 生产打包构建顺利完成。

---

> [← 返回总览](../index.md)
