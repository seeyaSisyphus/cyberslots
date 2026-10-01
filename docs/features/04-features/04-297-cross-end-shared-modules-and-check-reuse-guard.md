# 4.297 跨端非交互层复用体系与 check-reuse 守门机制（纯逻辑/纯数据唯一真源 · 纯函数下沉 @shared · 契约性分叉白名单 · R1 重复定义与 R2 共享纯净性 AST 守卫 · 契约 24/202）

> 对应源码：`scripts/check-reuse.mjs`（新建）、`src/shared/format.ts`（新建）、`src/shared/format.test.ts`（新建）、`src/shared/text.ts`（新建）、`src/shared/usageChart.ts`（新建）、`src/shared/usageChart.test.ts`（新建）、`src/shared/diffRows.ts`（重构下沉）、`src/shared/diffRows.test.ts`（重构下沉）、`src/shared/mermaidRepair.ts`（判后合并）、`src/shared/mermaidRepair.test.ts`（合并）、`src/shared/mdPlugins.ts`（重构下沉）、`src/shared/mdFence.ts`（纯函数下沉）、`src/shared/turnFold.ts`（泛型化下沉）、`src/shared/turnFold.test.ts`（新建）、`src/shared/changesVisibility.ts`（下沉）、`src/shared/planVisibility.ts`（下沉）、`src/shared/approvalOptions.ts`（下沉）、`src/shared/engineGlyphs.ts`（新建纯数据）、`src/shared/fileBrandLogos.ts`（纯数据化）、`test/screencastBinary.wire-format.test.ts`（新建对拍测试）及双端 60+ 处消费文件改引。

---

## 一、背景与问题

CyberSlots 在早期多端迭代过程中，桌面端（`src/main` + `src/renderer`）与移动端（`mobile/src`）在大量基础功能上存在并行演进和重复实现，导致以下系统性问题：

1. **同款逻辑多处手抄，改一处漏一处**：
   - 相对时间格式化（`timeAgo`）：双端渲染层存在 13 处重复声明；
   - 路径基名提取（`baseName` / `pathBaseName`）：全仓存在 14 处实现，在 Windows 反斜杠、磁盘根（`C:\`）等边界行为上多次分叉；
   - 用量与费用展示（`fmtInt`、`fmtShort`、`fmtCost`、`fmtTokens`）：存在 4–6 处并存副本，数字格式与货币符号换算存在隐性漂移风险；
   - 核心管线算法（行级 diff `diffRows`、Mermaid 容错自愈 `mermaidRepair`、流构建与回合折叠 `turnFold`）：移动端早期整文件移植，相似度高达 86%–98%，导致桌面端漏洞修复无法自然惠及手机端。
2. **基建就绪但消费断层**：
   - 移动端 PWA 早已配置 `@shared` 别名（`mobile/vite.config.ts` 与 `tsconfig.json`），但全仓仅 3 个文件消费，大量通用逻辑继续在 `mobile/src` 内手写副本；
   - 部分模块（如 `mobile/src/services/goal.ts`）与 `src/shared/goal.ts` 存在 100% 同构副本却长期并存。
3. **缺乏机制约束**：
   - 「禁止再抄一份」此前仅停留在代码注释与团队口头约定，开发者后续新增功能时极易因习惯再次复制函数，约定反复被打破。

---

## 二、架构设计原则（准入两问与唯一规则）

为避免「为了复用而把架构和逻辑过度复杂化」，方案确立以下刚性规则：

### 2.1 只下沉非交互层，坚决不建共享 React 交互组件库

- 共享层限定在 `src/shared/`，仅承载**纯函数、常量、TypeScript 类型、SVG 纯数据（`.ts` 模块）**；
- 严禁抽取跨端共享的 React UI 组件库。双端 UI 差异（桌面端 Hover/弹窗/双栏 vs 移动端 Touch/贴底抽屉/单栏/折叠）绝大多数由 `AGENTS.md` 契约强制要求，强行共享 UI 组件只会将平台 `if/else` 与样式适配逻辑搬入组件内部，严重劣化可读性。

### 2.2 准入两问（双重合取判据）

任何代码收敛必须同时满足以下两项判据方可下沉 `src/shared/`：

1. **语义判据**：改一处是否必须同步改另一处？（业务逻辑或计算规则在两端必须严格等价；若属平台契约分叉，坚决不合并）。
2. **边界判据**：是否零 React / Electron / Store / DOM / Node 内置 API 依赖？（`src/shared/` 模块必须是绝对无副作用的纯净模块）。

### 2.3 契约性分叉白名单（Divergence Allowlist）

对于两端按契约刻意分叉的表款，两端保留端内实现并在代码中注明，同时登记进守门 allowlist，禁止后续开发盲目「统一」：

- `fmtEta`：桌面端使用紧凑款（`3m` / `2h`），移动端使用人话款（`3分钟` / `2小时`）；
- `SettingsPage` 的 `engineDefaults` 本地乐观投影：移动端保留空串表达清空，与服务端 sanitize 语义刻意相反；
- 各面板专属计时显示（如终端运行计时等特定格式）。

### 2.4 单向依赖与零构建接线

- 依赖方向严格单向：`src/main` / `src/renderer` / `mobile/src` $\to$ `src/shared`；
- 禁止 `src/renderer` 与 `mobile/src` 跨端互引；
- 移动端经既有 `@shared` 别名直接引用，不发布 npm 包、不改动构建链路。

---

## 三、四大梯队实施细节

### 3.1 梯队 0：机制防护网（`scripts/check-reuse.mjs`）

在 `npm run typecheck:web` 链路挂载轻量 AST 守卫脚本（仿 `hooks-guard.mjs` 模式），提供两大规则与反例自检：

- **R1（重复定义 denylist）**：名单内的符号（`timeAgo`、`baseName`、`fmtDuration`、`fmtTokens`、`fmtCost`、`escapeHtml` 等 40+ 纯函数）**只允许在 `src/shared/` 定义一次**，在 `src/main`、`src/renderer`、`mobile/src` 中再次声明直接 exit 1 阻断编译。
- **R2（shared 纯净性）**：`src/shared/**` 严禁 import React、React-DOM、Electron、Zustand、DOM 及 Node 内置模块。
- **自检机制**：提供 `--selftest` 运行模式，注入反例断言门禁必须报红，防止门禁失效变为假绿。

### 3.2 梯队 1：既有违约拷贝消除与状态对齐

1. **删除 `goal.ts` 副本**：删除 `mobile/src/services/goal.ts` 及其测试，移动端改引 `@shared/goal`；
2. **路径键统一**：移动端 `projectGroups.ts` 删除 `projectPathKey` 与 `pathBaseName` 副本，统一使用 `@shared/remote` 的 `pathKey` 与 `@shared/format` 的 `baseName`（契约 78）；
3. **赛马阶段状态收敛**：移动端 `RacePage` 与 `RaceStatusPill` 删除内联阶段枚举，改引 `@shared/race` 的 `RACE_STAGE_ORDER` 与 `isTerminalStage`；
4. **`screencastBinary` 验证闸**：经实测对比，桌面端为 Node Buffer 生产端编码器，移动端为 ArrayBuffer 消费端解码器，两者非同构；按准入判据保留双份并添加分工注释，新建 `test/screencastBinary.wire-format.test.ts` 进行双端线格式对拍测试钉死契约。

### 3.3 梯队 2：格式化与纯文本基础包下沉

1. **`src/shared/format.ts`**：
   - 整合 `timeAgo`、`timeAgoLong`、`timeAgoHuman`、`formatMtime`、`countdown` 等相对时间工具；
   - 路径基名 `baseName`：全分隔符通吃，根路径不落空；
   - 用量与费用：`fmtInt`、`fmtShort`、`fmtCost`、`fmtCostNative`、`fmtTokens`、`fmtCtxWindow`、`fmtBytes`；
   - 时长体系：`fmtSeconds`、`fmtElapsed`、`fmtElapsedClock`、`fmtDurationPadded`、`fmtDurationShort`、`fmtDurationCron`、`fmtDurationUsage`，覆盖双端所有面板场景；
   - 统一参数化 `lang`，不在 shared 内部读取环境或 store。
2. **`src/shared/text.ts`**：
   - 提取安全 HTML 转义工具 `escapeHtml`，桌面端与移动端 4 处手写实现归一。
3. **`src/shared/usageChart.ts`**：
   - 提取用量趋势图纯数值与几何算法：`smoothPath`、`fmtAxis`、`niceCeil`，以及 4 色常量 `COLOR_INPUT/OUTPUT/CACHE/REQ`，图表 SVG 壳与响应式容器留端内。
4. **同端内部互抄收敛**：
   - 桌面端 `MessageItem` 与 `MessageList` 的计时互抄、`UsageQuota` 与 `UsageView` 的用量互抄一并收编至真源。

### 3.4 梯队 3：管线纯逻辑与字形数据下沉

1. **`src/shared/diffRows.ts`**：
   - 合并桌面端与移动端 LCS 行级差异对比与折叠算法，包含 `alignRows`，确保契约 67「行级 diff 口径双端唯一」；
2. **`src/shared/mermaidRepair.ts`**：
   - 针对嵌套中括号节点匹配分叉（`!match || !match[2]` vs `!match`）进行实测裁决，保留唯一正确版本，合并双端测试；
3. **`src/shared/mdPlugins.ts`**：
   - `rehypeCodeContext` 可选参数化下沉，移动端 `styles/index.css` 补齐 `code-latin-ctx` 上下文钩子（契约 ⑨ ①）；
4. **`src/shared/turnFold.ts`**：
   - 抽取流构建与回合折叠纯逻辑，消息模型泛型化参数化（`GroupEntryOf`、`RenderItemOf`、`StreamItemOf`）；
   - `buildStream`、`foldFinishedTurns`、`hasVisibleActivity`、`toolLabel`、`TOOL_VERBS` 收敛为唯一真源；
   - 移动端仅保留端内独有的流式累积回显对齐 `mergeStreamEcho` 与思考收尾 `endStaleThinking`；
5. **可见性谓词与状态判定**：
   - `src/shared/changesVisibility.ts`（变更条显隐判定与签名）；
   - `src/shared/planVisibility.ts`（待办计划条显隐与关闭签名）；
   - `src/shared/approvalOptions.ts`（审批按钮主次分流 `KIND_MAIN` 与拒绝判据 `isRejectOption`）；
6. **SVG 字形纯数据模块**：
   - `src/shared/engineGlyphs.ts`：下沉全引擎图标单 Path 字符串与品牌渐变色标（`.ts` 纯数据，零 JSX 依赖）；
   - `src/shared/fileBrandLogos.ts`：下沉 28KB 官方品牌图标映射表；
   - 桌面端与移动端 `EngineIcon` 和 `fileBrandLogos` 保留为轻量级渲染壳，配套单测保证渲染字节级等价。

---

## 四、与 main 分支合并收口（fmtTokens 单一真源）

在将任务分支合入 `main` 的冲突解决中，完成了两端同向去重工作的终极裁决：

1. **`fmtTokens` 规范统一**：
   - `main` 分支在迭代中建立了 `@shared/formatTokens`（对齐契约：null/NaN/$\le 0$ 返回 `'0'`、去除冗余 `.0` 与多余 `0`、绝对禁用千分位逗号、M/k 紧凑分档）；
   - 裁决将 `formatTokens` 的严格行为与测试用例全量并入 `src/shared/format.ts` 的 `fmtTokens`，废弃并删除重复模块 `formatTokens.ts`，全仓 13 处调用统一重定向至 `@shared/format`；
2. **`fmtShort` 行为收口**：
   - 桌面端中文万/亿与大数短格式保留，低位统一走 `fmtTokens`；移动端用量卡直连 `fmtTokens`；
3. **赛马态势与合流面板新功能融合**：
   - `RaceStatsCard` 双端保留 main 引入的 live 实时阶段计时能力，时长格式化收敛为 `fmtDurationPadded`；
   - `RaceStatusPill` 保留 main 的 `'done'` 完成态色调（消除误导呼吸金点），终态判定统一消费 `isTerminalStage`；
   - `WorktreeMergeSheet` 与 `WorktreeMergePanel` 保留 main 引入的「容器内独立平滑滚动全量渲染」，路径基名统一消费共享 `baseName`。

---

## 五、验证与自检结果

1. **类型检查与守门门禁**：
   - `npm run typecheck`（Node + Web 双配置 + `hooks-guard` + `check-reuse`）全绿通过；
   - `node scripts/check-reuse.mjs`：扫描全量文件，R1 名单零违例，R2 纯净性零违例，allowlist 登记项精准匹配；
   - `node scripts/check-reuse.mjs --selftest`：反例命中自检 100% 正常；
   - 移动端 `cd mobile && npx tsc --noEmit` 零错误通过。
2. **自动化测试**：
   - 桌面端全量测试：`332` 个测试套件，`2655` 项测试 100% 通过；
   - 移动端全量测试：`115` 个测试套件，`516` 项测试 100% 通过；
   - 新增 `format.test.ts`、`usageChart.test.ts`、`turnFold.test.ts`、`engineGlyphs.test.ts`、`screencastBinary.wire-format.test.ts` 专项特征化测试全部通过。
3. **改动面约束**：
   - 全程严格遵守非交互层边界，移动端 bundle 体积无膨胀，无双实例 React 警告。
