# 4.288 文本截断与行高下伸部（Descender）安全守卫 + 总控台赛马行状态槽位定宽对齐

## 背景与问题

本轮迭代针对用户反馈的两项核心界面排版与排版缺陷进行深度归因与系统性根治：

1. **总控台赛马行（RaceStrip）右侧短横线刻度条横向未对齐**：
   - 用户反馈总控台顶部赛马条带中，不同赛马行的阶段分段进度条（5 段金色刻度）和阶段名（如「修复回环」、「独立审计」）出现明显的横向锯齿错位，其中被打断的赛马行整体向右漂移了 12px。
   - **根因（功能设计遗漏）**：条目按钮内部左侧提示词为 `flex-1 min-w-0 truncate` 占据剩余空间，右侧状态操作项（「被打断」、「未交付」、「等你决策」、「进入赛场 →」）未设置固定宽度外壳；各状态文本宽度不一（45px ~ 58px），导致左侧 `flex-1` 分得的宽度随状态动态浮动，夹在中间的分段进度条与阶段名产生横向阶梯错位。

2. **移动端文本截断导致西文字母降部（Descender）被削平（如 `g`、`p`、`y` 下半部分截断）**：
   - 用户在移动端审计报告抽屉（`RaceArtifactSheet`）观察到模型标签 `trae/glm-5.3` 中的字母 `g` 下半截圆环被贴底切断，并追问该类问题的共性原因与根治方案。
   - **根因（模式认知误区 + 缺乏静态门禁）**：开发者出于紧凑对齐的直觉，在文本节点上混用了 `leading-none`（`line-height: 1`）与 `truncate`（`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`）；`leading-none` 将行盒高度强行压至与 font-size 相等（10.5px），而西文字符下伸部（descender：`g, j, p, q, y`）天然下垂于基线以下约 2.5~3px；`truncate` 自带的 `overflow: hidden` 建立了贴底硬件裁剪矩形（clip rect），凡越出底边的像素被强制削平。中文字符均为方块字无 descender，中文自测完全无法察觉，真实英文模型名一出现即暴雷。此前桌面端 `SelectionChip.tsx` 曾单点修复并留下注释，但未升维为工程门禁，导致移动端开发再度复发。

---

## 落地设计

### 一、总控台赛马行（RaceStrip）定宽解耦对齐

在 `src/renderer/src/components/mission/MissionControl.tsx`：
1. **外壳满宽**：赛马行按钮补齐 `w-full`，显式消除跨端/跨渲染器下的宽度伸缩不确定性；
2. **状态操作槽位定宽成列**：将最右侧状态徽章与操作指引统一包裹在 `w-[88px] shrink-0 flex items-center justify-end` 固定宽度容器内；
   - 涵盖全部 4 种状态分支（`waiting` / `raceTerminalNeedsAttention` / `interrupted` / 默认 `进入赛场 →`）；
   - 无论是否处于打断/决策态或鼠标 hover 淡入，右侧外框占位恒定为 88px；
   - 彻底解耦左侧 `flex-1` 提示词与右侧状态宽度的关联，阶段进度条（108px）与阶段名（64px）在垂直方向上绝对同轴贯通；
3. **阶段名称防折行溢出**：阶段名称（`w-16`）挂载 `truncate`，防止长阶段名在极端情况下挤破容器。

### 二、文本截断与行高下伸部（Descender）安全守卫

#### 1. 全仓存量隐患清理
清扫全仓存在的 `truncate` + `leading-none` 混用代码：
- `mobile/src/components/RaceArtifactSheet.tsx`：模型芯片外层与内层彻底移除 `leading-none`，内层指定安全行高 `leading-[1.2]`，垂直居中交由外层 `items-center` 承担，为 `g, j, p, q, y` 降部留足 13px+ 的完整渲染高度；
- `mobile/src/components/RaceTuneSheet.tsx`：清理模型与思考深度选择按钮中的 2 处 `truncate font-mono text-[11px] leading-none`，统一修复为安全行高 `leading-[1.25]`。

#### 2. 全工程静态守卫 U4 规则（`scripts/ui-guard.mjs`）
在界面规范静态守卫中新增 **U4 规则（西文降部截断硬零容忍门禁）**，纳入 `npm run typecheck`（`typecheck:web`）执行链：
- 扫描 `src/renderer/src` 与 `mobile/src` 下的所有 `.tsx` 源码；
- 通过 TypeScript AST 遍历所有 JSX 元素属性，凡在同一个元素的 `class` / `className` 中同时包含 `truncate` 与 `leading-none`，立即打印违规文件、行号及修复指引，以退出码 1 阻断编译；
- 携带 `--selftest` 反例自检（合成 2 处违例精准捕获、4 条安全正例 0 误报），严格遵循契约 205 门禁纪律。

#### 3. 研发规范沉淀（`AGENTS.md` 契约 270）
在根目录 `AGENTS.md` 固化沉淀 **第 270 条契约：文本截断与行高下伸部（Descender）安全契约（强制）**，明确凡使用 `truncate` 必须保持行距 $\ge 1.2$，居中一律由外层 flex `items-center` 负责，严禁用 `leading-none` 调整对齐。

---

## 验证与自检

1. **静态门禁验证**：
   - `node scripts/ui-guard.mjs --selftest`：OK（U1/U2/U3/U4 反例全部命中，正例全部通过）；
   - `node scripts/ui-guard.mjs`：OK（全仓扫描 `U4 truncate+leading-none 降部截断 0 处`）；
   - 植入反例实测：故意在文件中写回 `truncate leading-none`，门禁立即阻断并精准指出位置。
2. **单元测试回归**：
   - `src/renderer/src/components/mission/MissionControl.layout.test.tsx`：补充赛马行 `w-full` 与 `w-[88px]` 定宽对齐测试用例，全绿；
   - `mobile/src/components/RaceArtifactSheet.test.tsx`：补充模型芯片安全行高 `leading-[1.2]` 断言，全绿；
   - 契约 203 可失败性验证：故意破坏两处测试断言确认精准变红，改回后全绿通过。
3. **改动面约束**：
   - `npm run scope:check` 通过，所有修改均在声明白名单内。
