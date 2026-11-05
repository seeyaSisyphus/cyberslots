# 4.176 双端代码编辑卡片真实数据呈现 · 去伪 M 状态字母与三槽列位保位 · 主进程 LCS 行数同源补算 · 展开 Diff 行级折叠与未改动行收拢

## 1. 概述与背景

在 CyberSlots 会话消息流中，当 AI 引擎调用文件编辑类工具（`edit` / `write` / `patch`）时，桌面端与移动端均会以专属矩形卡片（`EditCard`，见 [§4.119](04-119-mobile-edit-card-parity-and-path-truncation.md) 与 [§4.135](04-135-edit-card-and-changes-bar-strict-alignment.md)）呈现。卡片由语言官方图标、纯文件名、进行态流光、完成后行尾统计簇（状态字母 `A / M / D` + 行数增删 `+N / −N`）以及可点击展开的卡内 Diff 预览区构成（2026-11-05 起字母并入统计簇首列，见 §3.5）。

在多引擎实际使用（特别是接入 OMP 引擎与 ACP 协议模型，如 Gemini 3.8 Flash）中，用户连续提出疑问与反馈：
1. **展开 Diff 显示为全文红绿大块**：用户展开编辑卡片排查代码时发现，明明只改动了几行样式或逻辑，卡内展开却是一整段巨大的红色旧文本与一整段巨大的绿色新文本，看起来如同“全文件重写替换”，阅读成本极高；
2. **行数与状态字母参差混乱**：用户明确截屏提问：「为何有的卡片有代码行数变化，有的只显示一个M？」；
3. **状态字母与文件修改真实性困惑**：用户进一步深入提问：「什么是纯文本回执？带M的一定是编辑了该文件吗？还是改动了该文件？如果查看文件但触发了格式化的情况呢？」；
4. **工具呈现形式认知边界**：用户针对卡片分发提出认知疑问：「只有编辑时才会显示文件卡片是吗？explore文件时不是卡片样式是吗？」。

经排查，上述问题根植于**数据可信度边界模糊、多引擎回执结构差异以及卡内 Diff 渲染未做 Hunk 折叠**的三重设计缺陷：
- **DiffView 未做行级 Hunk 折叠**：OMP 等引擎在 ACP 协议中上报的 `diff.oldText` 与 `diff.newText` 往往是修改前后的整文件全文内容。旧版编辑卡片内的 `DiffView` 仅作原始文本拼接或简单分段，导致全文被无脑铺满，引发“文件被全量篡改”的虚假视觉错觉；
- **状态字母兜底展示伪造事实（伪 M）**：渲染层此前采用三目兜底逻辑 `c?.changeKind === 'add' ? 'A' : c?.changeKind === 'delete' ? 'D' : 'M'`。而实际上全系统仅有 Opencode 适配器会显式设置 `changeKind`；OMP、Kimi、Claude 等引擎根本不上报该字段。这导致大量纯文本回执甚至 no-op（未产生实际变动）的编辑调用全部被强行冠以 `M`（Modified）标签，向用户传递了虚假修改事实；
- **行数统计未在主进程同源补算**：OMP 等引擎在部分编辑调用中仅附带 `diff.oldText/newText`，未直给 `additions/deletions`，渲染层因 2000 行安全阈值限制易主动放弃计算，导致行数统计经常为空；
- **查看与编辑展示分流心智需明确澄清**：文件查看（`read`）与检索（`search`/`grep`）属于低频单向只读操作，若全部弹出独立大卡片会导致消息流被严重刷屏；系统设计上早已将其收拢至 `Explored N files · M searches` 紧凑工具行，只有具备实质性改动与产出的工具（`edit`/`execute`/`task`）才具备卡片形态。

本功能属**数据可信度治理、主进程同源行数补算与双端 Diff 折叠体验收口**：
1. **展开 Diff 行级 Hunk 折叠**：双端编辑卡展开统一复用变更面板成熟的 LCS 行级 diff 与 Hunk 折叠算法（`diffRows.ts`），折叠未改动行（`diffUnmodifiedLines`），仅展示真实变更行；
2. **主进程统一补算行数**：提取 `src/main/engine/editCounts.ts` 共享模块，在持有 `diff.oldText/newText` 但缺失行数时自动计算 `additions/deletions`（单侧 5000 行安全上限），接入 OMP、Kimi ACP、Kimi KAP 与 Claude 适配器；
3. **剔除兜底伪 M 字母**：双端编辑卡仅在引擎显式上报 `changeKind` 时才展示字母，未上报时以 `invisible` 占位保持三槽等宽网格对齐，绝不兜底假 M；桌面端在无行数无字母时 Tip 明确告知「引擎未提供本次编辑的明细」。

---

## 2. 根因分析

| 表现缺陷 | 根本原因 | 影响范围 |
|---|---|---|
| **展开 Diff 呈现整文件全文红绿块** | OMP 引擎上报的 `diff.oldText/newText` 为整文件前后快照（如 460 行文件只改 22 行，报了 15KB 全文）。旧版卡内组件直接全量输出，未像变更面板那样做 LCS 差异对比与未改动行收起。 | 桌面端与移动端所有使用 OMP / ACP 引擎的编辑卡片 |
| **大量卡片只显示单独的字母 M** | 渲染层存在无条件兜底：`c?.changeKind === 'add' ? 'A' : c?.changeKind === 'delete' ? 'D' : 'M'`。除 Opencode 之外的所有引擎均未设置 `changeKind`，导致全量卡片在无行数时都强制显示 `M`。 | 全引擎全端编辑卡片 |
| **部分卡片缺少 `+N / −N` 行数变化** | OMP 等引擎未在 ACP 回执中直给 `additions` 与 `deletions`；主进程适配层此前仅原样透传，未主动进行文本比对计算；渲染层原先临时计算时只要单侧超 2000 行便主动放弃返回 null。 | OMP、Kimi、Claude 等引擎 |
| **纯文本回执缺乏结构化 Diff** | 引擎在某些写入调用（如文档增补、特殊工具）中仅返回一段结果描述文本（如 "Successfully updated file"），未附带结构化 diff 数据，导致客户端无源数据可算。 | 文档类、Markdown 类编辑调用 |

---

## 3. 核心设计与实现细节

### 3.1 主进程共享 LCS 行数补算模块（`src/main/engine/editCounts.ts`）

为了在数据落盘与下发阶段即确立权威准确的行数统计，在主进程抽取通用 `fillEditCounts` 工具函数：

- **触发条件**：目标载荷 `c.additions == null && c.deletions == null`，且存在合法的 `diff.oldText` 与 `diff.newText`；
- **换行符归一化**：预先将 `\r\n` 统一转换为 `\n`，消除 Windows / POSIX 换行符差异对行数统计的干扰；
- **极端大文件熔断保护**：设置单侧行数不超过 5000 行（`MAX_DIFF_LINES = 5000`）；超限时保持 `additions/deletions` 为 `undefined`，宁可留空也绝不阻塞主进程事件循环；
- **滚动数组 LCS 算法**：采用 $O(\min(N, M))$ 空间复杂度的双行滚动数组求解最长公共子序列长度，得出新增行数 $N - L$ 与删除行数 $M - L$ 并回填至 `c.additions` 与 `c.deletions`；
- **引擎显式数据优先**：引擎若已显式上报了统计数值，一律尊重原始值，不执行覆盖重算。

```ts
// src/main/engine/editCounts.ts
import type { ToolCallContent } from '@shared/types';

const MAX_DIFF_LINES = 5000;

export function fillEditCounts(c: ToolCallContent | undefined): void {
  if (!c || c.additions != null || c.deletions != null) return;
  const d = c.diff;
  if (!d || typeof d.oldText !== 'string' || typeof d.newText !== 'string') return;

  const oldLines = d.oldText.replace(/\r\n/g, '\n').split('\n');
  const newLines = d.newText.replace(/\r\n/g, '\n').split('\n');
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) return;

  const lcs = computeLcsLines(oldLines, newLines);
  c.additions = newLines.length - lcs;
  c.deletions = oldLines.length - lcs;
}
```

### 3.2 跨引擎适配器全量接入

在各引擎适配层生成工具调用消息内容时，统一挂载 `fillEditCounts` 治理：

1. **OMP 适配器（`src/main/engine/omp/OmpAdapter.ts`）**：在 `mapToolContent` 解析回执末尾调用 `fillEditCounts(out)`，为带有 diff 文本的工具调用注入行数；
2. **Kimi ACP 适配器（`src/main/engine/kimi/KimiAdapter.ts`）**：在 `mapToolContent` 组装 diff 后调用 `fillEditCounts(out)`；
3. **Kimi KAP 适配器（`src/main/engine/kimi/KimiKapAdapter.ts`）**：在 `displayView`（处理 `file_io` 操作）与 `mapToolContent`（处理 diff）两处统一调用 `fillEditCounts`；
4. **Claude 适配器（`src/main/engine/claude/ClaudeAdapter.ts`）**：在 `toolInputContent` 提取参数 diff 后调用 `fillEditCounts(content)`。

### 3.3 剔除兜底伪 M 字母与三槽等宽对齐保位

为根除没有明确事实支撑的虚假 `M` 字母，双端渲染层同步进行语义净化：

- **状态判定严格化**：仅当 `msg.changeKind` 或 `c?.changeKind` 真实存在且有效（`add` / `delete` / `modify`）时，才计算并展示对应的状态字母；
- **占位保位（Invisible Spacer）**：当引擎未上报 `changeKind` 时，统计簇首列以 `invisible` + `aria-hidden="true"` 占位（列宽由网格 `1ch` 轨道锁定，见 §3.5）；
- **列网格防抖**：与 AGENTS.md 第 12 条 `DiffStat` 双列网格规范深度协同，保证多张卡片上下排布时，无论是否有状态字母，前面的增加数字列与删除数字列均绝对垂直贯通，消除水平跳变锯齿；
- **桌面端悬浮说明**：对于既无行数变化亦无状态字母的纯文本回执卡片，桌面端悬浮 Tip 展示 `editNoChangeDetail`（中文：「引擎未提供本次编辑的明细」/ 英文：「No detailed changes provided by engine」），避免界面留白被误读为渲染故障。

> 2026-11-05 演进：字母已迁入行尾统计簇、由 `DiffStat` 的 `letterSlot` 统一承载（见 §3.5），不再作为文件名的兄弟节点渲染；A/M/D 映射也从双端各自的三目收敛为共享组件内的单一常量。

### 3.4 双端展开 Diff 的 LCS 行级对比与 Hunk 折叠

彻底废弃原卡内粗暴将 `oldText` 与 `newText` 全文整段输出的旧逻辑，全量复用工作区变更面板的成熟算法：

- **行差异对齐**：使用 `diffRows.ts` 中的 `buildRows(oldText, newText)` 将前后文本比对为结构化的 `DiffRow[]`；
- **Hunk 折叠归约**：调用 `foldRows(rows)` 自动将超过阈值的连续未改动上下文行折叠为 `gap` 占位；
- **折叠条交互**：未改动区域渲染为轻量中性条「N 行未改动」（支持点击动态展开/收起），双端多语言同步补齐 `diffUnmodifiedLines`；
- **视觉瘦身**：以真实会话数据为例，460 行文件中微调 22 行的编辑调用，展开后从原先展示近 920 行的全量红绿块骤降为 11 个 Hunk 共 88 行关键代码 + 12 条折叠占位，核心变动一目了然。

### 3.5 变更性质字母并入行尾统计簇（2026-11-05 用户裁决）

早期实现把字母作为文件名的兄弟节点渲染（`[图标] 文件名 M ………… +N −N`）。用户实测 Qoder 编辑卡后指出「交互设计上，这个 M 的位置不合理」，具体三点：① **语义割裂** —— 字母（变更性质）与 `+N/−N`（变更规模）本是同一组事实，却被甩到行的两端；② **纵向不对齐** —— 字母左缘随文件名长度漂移，多张卡叠起来不在同一条竖线上；③ **主次颠倒** —— 文件名是主信息，字母紧贴它像后缀，真正有信息量的行数反被推到最右。裁决：字母并入右侧统计簇。

实现（单一真源在共享表现层）：

- **`DiffStat` 字母槽（`src/shared-ui/components/DiffStat.tsx`）** —— 新增可选 `letterSlot` / `changeKind`；`letterSlot` 开启时 `gridTemplateColumns` 变为 `1ch {addsCh}ch {delsCh}ch`，字母 `text-center` 占据首列；未上报 `changeKind` 时该列 `invisible` + `aria-hidden="true"` 占位，三槽（letter / adds / dels）跨卡列位恒定。A/M/D 映射与配色收敛为组件内 `CHANGE_LETTER` 常量（add→A 绿 / modify→M 琥珀 / delete→D 红），双端不再各写一份三目。
- **双端 EditCard（`src/renderer/src/components/MessageItem.tsx` / `mobile/src/components/TurnParts.tsx`）** —— 删除文件名后的字母兄弟节点与本地 `[letter, letterTone]` 映射，改为 `changeKind={...} letterSlot`；文件名恢复完整可用宽度。
- **消费方边界** —— `ChangesBar` / `WorkspacePanel` 不传 `letterSlot`，仍是原双列网格，列宽口径零变化。
- **行为边界** —— 字母只随统计簇出现（完成态且 `adds/dels` 有非零值）：`failed` / `canceled` / 进行中不再单独展示字母，0 行变更的卡也不再有孤立字母。

回归锚点：`src/shared-ui/components/DiffStat.test.tsx`（字母三态配色 + 未上报占位）、`src/renderer/src/components/EditCard.align.test.tsx` 与 `mobile/src/components/TurnParts.edit.test.tsx`（统计簇为卡头最后一个元素、字母是网格首列、未上报时槽位不塌陷）。

---

## 4. 研发与架构契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】章节沉淀第 110 条强制契约：

> **110. 双端代码编辑卡片真实数据呈现、去伪 M 与 Hunk 折叠契约（强制）**：文件编辑卡片（`EditCard`）展现的行数与状态必须忠实反映事实；主进程适配层（omp / kimi / claude）在持有 `diff.oldText/newText` 但缺失行数时统一通过 `editCounts` 计算 `additions/deletions` 补齐；状态字母仅在引擎显式上报 `changeKind` 时展示（`add → A` / `modify → M` / `delete → D`），未上报时必须以 `invisible` 占位保三槽列位对齐，严禁使用兜底 'M' 伪造修改事实；卡内展开 diff 统一采用与变更面板同构的 LCS 行级 diff + hunk 折叠（`diffRows.ts`），未改动行折叠为「N 行未改动」，严禁无折叠全文平铺。

---

## 5. 验证与回归

1. **单元测试覆盖**：
   - 新增 `src/main/engine/editCounts.test.ts`（8/8 PASS），覆盖纯新增、纯删除、修改对比、无 diff 容错、已有数值保护、空内容及超长 5000 行熔断防护；
   - 移动端 `mobile/src/components/TurnParts.edit.test.tsx`（4/4 PASS），验证编辑卡片渲染、路径截断与长文本防撑爆；
   - 适配器相关测试集（`OmpAdapter.test.ts`、`KimiAdapter.test.ts`、`ClaudeAdapter.test.ts` 等 6 套 190 项测试）全部通过；
2. **真实历史会话数据回放测试**：
   - 提取用户真实 OMP 会话（`84326789-6283-43cd-bbc9-09070ba4c844`）中 18 次文件编辑记录进行回放探针验证；
   - `ServerSelectSheet.tsx` 原缺失行数的调用全部准确计算并填补 `+0 −4`、`+2 −1`；
   - `04-117`、`AGENTS.md` 等纯文本回执调用不再显示伪造的 `M` 字母，转为纯净留空与占位对齐；
   - `MessageBubble.tsx`（460 行改 22 行）展开 Hunk 折叠验证：920 行红绿全文成功收敛为 88 行改动 + 12 条折叠灰条；
3. **静态类型与构建检查**：
   - 桌面端 `npm run typecheck`（Node + Web 双配置 + hooks-guard 守卫）零错误通过；
   - 移动端 `cd mobile && npx tsc --noEmit -p tsconfig.json` 零错误通过。

---

> [← 返回总览](../index.md)
