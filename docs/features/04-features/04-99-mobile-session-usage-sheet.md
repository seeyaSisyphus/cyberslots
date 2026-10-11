# 4.99 手机端会话累计用量与费用详情抽屉（标题菜单入口 · Hero 概览看板 · 2×2 指标宫格 · 多模型细分 · 桌面 SSOT 计费 RPC 通道）

> 2026-08-29 落地 · 手机端（Mobile PWA）对话级用量与费用详情抽屉体系：在会话标题操作弹窗中新增「📊 本对话累计用量」入口，点击后平滑展开底部抽屉（`SessionUsageSheet`），提供会话预估费用大字看板（支持 USD/CNY 汇率折算与错峰折算）、总 Token 消耗与上下行/缓存色带、2×2 核心指标（请求次数、缓存命中率、LLM 纯模型耗时、工具耗时）、按模型细分明细列表、以及中断/回退台账兜底合并。功能设计补齐与跨端能力同构（与桌面端 §4.16 `SessionUsageChip` 同源）。

## 背景与根因

用户在手机端使用 CyberSlots 进行远程会话时提请：
「手机端可以把对话费用统计的小卡移入标题点击后弹出栏里做个入口？点击后弹出？说说你的设计」。

### 根因与选型分析

1. **窄屏顶栏空间约束**：手机端顶栏横向宽度（360~430px）已被返回键、状态徽章、标题文本与右侧执行态 Spinner 胶囊占满；若像桌面端那样在顶栏强塞常驻数字 chip，会严重挤压标题导致文字截断；
2. **符合认知心智模型**：用户点击会话标题的操作菜单（`titleMenu`）的心智就是管理与查看当前对话的主体属性（重命名、工作区、变更清单），将「本对话消耗与账单」作为会话属性收纳进标题菜单，交互自然舒展；
3. **多层级用量分层**：
   - 单回合即时消耗：消息流末尾的 `TurnStats`（单次 Token 与耗时）；
   - 上下文占用：输入框右侧的 `ContextRing`（当前窗口防爆仓）；
   - 全会话累计复盘：标题菜单内唤出 `SessionUsageSheet`，按需查看。

属「手机端会话级累计 Token 与费用统计此前仅桌面端顶栏有入口、移动端缺失全会话消耗聚合与明细抽屉」的功能设计补齐与跨端能力同构。

---

## 落地细节

### ① 主进程远程 RPC 计费接口 `session.usageCost`

- **文件**：`src/main/remote/rpcHandler.ts` / `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`
- **逻辑**：在远程 RPC 路由中新增 `session.usageCost` 方法，直接复用桌面端 `SessionManager.sessionUsageCost(sessionId)` 权威实现（SSOT）：
  - 自动根据当前生效费率表（含高峰/错峰分段计费、CNY 汇率折算）计算总费用 `costUsd` 与是否有未命中费率模型 `costPartial`；
  - 按模型聚合输出各模型的 Token 消耗与分摊费用 `byModel: SessionModelCost[]`；
  - 自动合并中断/回退回合的检查点台账 `ledger: { calls, input, output, cached }`，确保与桌面用量统计完全对齐。

### ② 标题菜单入口与系统返回键拦截

- **文件**：`mobile/src/pages/SessionPage.tsx`
- **交互**：
  - 会话标题点击后弹出的操作菜单（`titleMenu`）中，新增「📊 本对话累计用量」选项（与工作区调整并列，保持纯左对齐单行排版）；
  - 点击后关闭标题菜单，平滑升起底部抽屉 `SessionUsageSheet`；
  - 接入 `useBackIntercept(showUsageSheet, () => setShowUsageSheet(false), { modal: 'session-usage' })`，用户点击 Android 物理返回键或手势返回时仅关闭抽屉，不退出对话。

### ③ 移动端用量抽屉组件 `SessionUsageSheet`

- **文件**：`mobile/src/components/SessionUsageSheet.tsx`
- **结构与视觉**：
  1. **顶部拖拽手柄与标题行**：带关闭 `✕` 按钮与 `📊 本对话累计用量` 标题；
  2. **Hero 概览双卡**：
     - **预估费用**：大字香槟金色金额展示（跟随设置切换 USD / CNY 汇率换算与错峰折算；如存在未命中费率模型自动标注 `≥`），下方提供「按官方 pay-as-you-go 费率折算」说明；
     - **总 Token 消耗**：大字展示总 Token（带大数短格式如 `128.5k`），下方展示 `↑上行 · ↓下行` 紧凑标签；
  3. **Token 构成色带**：三段式渐变进度条直观展示「实际上行（Fresh Input）」、「缓存命中（Cached Tokens）」和「模型下行（Output Tokens）」；
  4. **2×2 核心指标宫格**：
     - 🔄 **请求次数**：展示 API 请求总数与对话轮次（Turns）；
     - ⚡ **缓存命中**：展示缓存命中率百分比与节省 Token 量；
     - ⏱️ **LLM 耗时**：展示纯模型推理耗时与总墙钟时间对比；
     - 🛠️ **工具调用**：展示工具调用总次数与工具耗时；
  5. **按模型细分明细列表**：多模型切换或子代理并发场景下，分行展示各模型的调用量、实际上行/缓存/下行细分与分摊账单；
  6. **台账兜底与空状态**：
     - 若包含中断/回退台账，自动并入合计并标注「已包含中断/台账兜底消耗」；
     - 空会话或无消耗数据时展示轻量占位与引导说明。

### ④ 多语言支持与单元测试

- **文件**：`mobile/src/i18n/zh.ts` / `mobile/src/i18n/en.ts` / `mobile/src/i18n/types.ts` / `mobile/src/components/SessionUsageSheet.test.tsx`
- **内容**：补充 `sessUsageTitle`、`sessUsageCost`、`sessUsageTokens`、`sessUsageRequests`、`sessUsageCacheRate` 等多语言键值；编写完整单元测试覆盖数据汇总、指标计算、多模型明细渲染与空状态。

### ⑤ 移动端用量抽屉排版重构与血缘归一（2026-10-09，功能设计与排版体验收口）

- **背景与痛点**：用户实拍截图反馈「总 Token 消耗卡片折行破裂、文字断裂」，随后指出「缓存率本是和上行挂钩的，现在却放到下行的位置。上行里又放不下，怎么设计」。
- **根因剖析**：
  1. **空间超载**：左侧半宽卡片内部净宽仅约 130px，原排版在下半区混排了“缓存率、节省量、上行、实际冷上行、下行”，导致超长文本发生折行破裂（如 `↑ 2330.8 (实 122.3 . ↓ 5.3` / `万 万) 万`）；
  2. **数据血缘误导**：因单行放不下上行全量指标，缓存命中率被挪到第二行，紧挨在 `↓ 下行` 后面，引发“下行也命中缓存”的认知误解。
- **落地改法（方案 1A：两行数据亲和性重组与极简分式）**：
  1. **行 1：总上行 与 缓存率血缘归一** —— 左侧展示 `↑ 总上行`（蓝色 `text-info` 箭头），右侧贴边对齐 `✨ 缓存率`（紫色 `Sparkles` 徽标 + 百分比），缓存率直接锚定 `↑` 上行总量，血缘严密贴合；
  2. **行 2：实际冷上行 与 下行生成对仗** —— 左侧展示 `实际 冷上行`（中文“实际”/英文“Fresh”），右侧贴边对齐 `↓ 下行`（绿色 `text-ok` 箭头），两者同为真实计费净增量，逻辑清晰对仗；
  3. **零折行与优雅回落**：去除冗长繁琐的 `省 xxx 万` 与 `(实 xxx)` 复合括号，单行字符数压至约 14 字符，容器添加 `whitespace-nowrap truncate`；无缓存时自动回落为行 1 `↑ 总上行` 与行 2 `↓ 下行`，不残留多余标签。
- **底层代码收口**：移动端彻底清除自抄的 90 行局部 `summarizeMessages`，全量复用 `@shared/usageSummary` 共享实现（扩展 `toolCallsCount` 统计）；双端 i18n 正名为「API 调用」与「{n} 次提问」，占位符 100% 对齐。

### ⑥ 面板口径披露同构（2026-10-10，契约 391，功能设计遗漏补齐）

- **背景**：用户三问排查判定「单对话面板 > 当天全局总量」为生命周期累计 vs 当天窗口的口径差（非漏计）；面板此前不做任何口径披露，必然被误读。桌面与移动端同步补齐四类披露，移动端与桌面严格同构（详见 §4.16 同日条目）。
- **落地（`mobile/src/components/SessionUsageSheet.tsx`）**：
  1. **口径行**（`:183`）—— 常驻「口径：本会话自创建以来的累计（可跨天），不是『当天』窗口」；
  2. **「其中今日」行**（`:299`）—— 本地日切过滤后走共享 `summarizeMessages`；费用经主进程 `turnUsageCosts` 现算（费率表恒在主进程）；仅覆盖可定日的引擎回合，hint 明说；台账/赛马存在时补今日行边界说明（`:488`）；
  3. **墙钟 + 生成速率全宽格**（`:405` / `:416`）—— 消费 `summary.wallMs`；速率与「↓ 下行」同集合（含台账/赛马归并），消费共享件 `@shared/usageSummary.mergeSessionUsageTotals`（与桌面同一实现，契约 202）；手机端速率行首次补「生成速率」标签（此前只有裸 `N t/s`，i18n 与桌面同文案）；
  4. **台账来源行 + 说明**（`:478-482`）—— 「其中台账补账 ↑x · ↓y · N 次调用」+「中断/已回退回合的用量（没有回合行、非引擎上报），已并入上方合计」；`ledgerActive` 判据收进共享件（旧判据只看 calls/input、漏 output/cached，已收敛）。
- **验证** —— 移动抽屉用例 4 例绿；`test/i18nParity.test.ts` 6/6（新键四处齐备）；契约 203 红检：速率分子改回 `summary.output` → 移动断言 `697.0→636.4 t/s` 转红，还原即绿；`typecheck:mobile` 仅基座既有红。视觉排版**待用户实测**。

**（2026-10-11 用户裁决：本小节第 1、2、4 项披露已整块移除，仅第 3 项「墙钟 + 生成速率」保留，见下节 ⑦）**

### ⑦ 面板去披露噪声：口径行 / 「其中今日」行 / 台账来源块移除（2026-10-11，用户裁决，契约 391 披露子句反转）

- **背景**：用户对桌面会话用量面板截图逐行画线（横线划掉的注释 + 红圈框住的内容）——「对话统计里这些红圈画的内容都不要」；§⑥ 补的四类披露里有三类属「注释/解释」，本次整体撤掉，双端同构。
- **落地（`mobile/src/components/SessionUsageSheet.tsx`）**：
  1. **口径行移除** —— 标题区由「图标 + 标题 + 口径行」收为「图标 + 标题」（`sessUsageScopeLife` 键删除）；
  2. **「其中今日」行移除** —— 连同其本地日切过滤、`session.turnUsageCosts` 今日现算与费用折算链路一并删除（抽屉不再为该行发起 RPC），今日行的边界说明（`sessUsageTodayHint`）同步删除；
  3. **台账来源块移除** —— 「其中台账补账 ↑x · ↓y · N 次调用」行与其来源说明（`sessUsageLedgerHint`）、`sessUsageCallsN` 键一并删除；**台账/赛马用量仍并入合计**（`mergeSessionUsageTotals` 不动，费率与 token 数字不变，只是不再单列、不再解释）；
  4. **保留面** —— Token / 预估费用双卡、API 调用 / 首 Token 响应 / LLM 耗时 / 工具调用宫格、墙钟合计 + 生成速率（`sessUsageTokPerSec` 文案去括号小字）、按模型明细、「其中赛马」拆分行（费用含赛马时）全部不动。
- **i18n** —— `mobile/src/i18n/{zh,en,types}.ts` 与桌面 `src/renderer/src/i18n/domains/usage.ts` 五处同步删除 6 个失去消费方的键（契约 206 口径不破）。
- **验证** —— `mobile/src/components/SessionUsageSheet.test.tsx` 改写为「不再渲染口径行 / 其中今日 / 台账补账 / 两条说明 + 抽屉不再调 `session.turnUsageCosts`」并保留速率同集合断言（`697.0 t/s`），4 例绿；`npm run typecheck` 三配置通过。视觉排版**待用户实测**（渲染层改动需热更或重新构建后生效）。

---

## 验证

1. **构建与类型检查**：
   - 移动端编译 `npm --prefix mobile run build`（包含 `tsc --noEmit -p tsconfig.json` 与 Vite production build）零错误通过；
   - 根项目 `npm run typecheck`（node + web 双配置）零错误通过。
2. **测试套件运行**：
   - 专属单测 `npx vitest run mobile/src/components/SessionUsageSheet.test.tsx` 2 个用例全部 PASS；
   - 全局 `npm test` 126 个测试文件（1234 个测试）全绿通过。
3. **交互实测**：
   - 手机端会话页点击标题打开菜单，点击「📊 本对话累计用量」，底部抽屉优雅滑入；
   - 费用、Token 构成、2×2 指标与多模型分摊正确展示；
   - 点击遮罩或 Android 返回键抽屉平滑滑出关闭。

---

## 改动文件

- `src/main/remote/rpcHandler.ts`（新增 `session.usageCost` 远程 RPC 路由与处理方法）
- `mobile/src/rpc/protocol.ts`（补充 `SessionUsageCost` 与 `SessionModelCost` 接口定义）
- `mobile/src/i18n/types.ts` / `zh.ts` / `en.ts`（补充会话用量与费用多语言文案）
- `mobile/src/components/SessionUsageSheet.tsx`（新建手机端会话用量与费用详情抽屉组件）
- `mobile/src/components/SessionUsageSheet.test.tsx`（新建抽屉组件专属单元测试）
- `mobile/src/pages/SessionPage.tsx`（标题菜单中接入用量入口、挂载抽屉与返回拦截）
- `docs/features/04-features/README.md`（更新模块总表）
- `docs/features/04-features/04-99-mobile-session-usage-sheet.md`（本模块功能详解文档）
- `docs/features/index.md`（总指引顶部追加条目并更新最后更新行）
- `docs/features/00-changelog.md`（变更记录顶部追加平行条目并更新最后更新行）

> [← 返回总览](../index.md)
