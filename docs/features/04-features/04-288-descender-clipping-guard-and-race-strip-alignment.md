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

### 二、文本截断与行高下伸部（Descender）安全守卫（2026-09-30 首版；行高口径已被 §三 机制层根治取代）

> **口径演进（2026-10-26）**：本节按「把 `leading` 调大」修症状，并在门禁与契约里把 `leading-[1.2]` / `leading-tight` 写成推荐替代品 —— 实测这两个值在 12px 字号下行盒仅 14.4px / 15px，小于等宽与无衬线字体的真实墨迹跨度（15.6~17px），照此指引写出的代码必然复发。单行 `truncate` 的根治已下沉到 **§三 机制层**，单行不再要求抬高行高；本节保留为历史记录与「多行 `line-clamp` 仍需安全行高」的依据。

#### 1. 全仓存量隐患清理
清扫全仓存在的 `truncate` + `leading-none` 混用代码：
- `mobile/src/components/RaceArtifactSheet.tsx`：模型芯片外层与内层彻底移除 `leading-none`，内层指定安全行高 `leading-[1.2]`，垂直居中交由外层 `items-center` 承担，为 `g, j, p, q, y` 降部留足 13px+ 的完整渲染高度；
- `mobile/src/components/RaceTuneSheet.tsx`：清理模型与思考深度选择按钮中的 2 处 `truncate font-mono text-[11px] leading-none`，统一修复为安全行高 `leading-[1.25]`。

#### 2. 全工程静态守卫 U4 规则（`scripts/ui-guard.mjs`，2026-09-30 首版口径）
在界面规范静态守卫中新增 **U4 规则（西文降部截断硬零容忍门禁）**，纳入 `npm run typecheck`（`typecheck:web`）执行链：
- 扫描 `src/renderer/src` 与 `mobile/src` 下的所有 `.tsx` 源码；
- 首版判据：同一元素 `class` / `className` 中同时包含 `truncate` 与 `leading-none` 即阻断编译（合成 2 处违例捕获、4 条安全正例 0 误报）。
- **现状（2026-10-26）**：单行 `truncate` 的纵向裁剪已由 §三 的机制层解除，U4 收窄为「只拦多行 `line-clamp-*`」，并新增 U5 / U6 / U7 三条规则；判据与反例详见 §三.4。

#### 3. 研发规范沉淀（`AGENTS.md` 契约 270，2026-09-30 首版口径）
在根目录 `AGENTS.md` 固化沉淀 **第 270 条契约：文本截断与行高下伸部（Descender）安全契约（强制）**，首版明确「凡使用 `truncate` 必须保持行距 $\ge 1.2$，居中一律由外层 flex `items-center` 负责，严禁用 `leading-none` 调整对齐」。
- **现状（2026-10-26）**：契约 270 已重写为「单行截断的根治在机制层、不在行高」——单行 `truncate` 不再要求抬高行高，`leading-[1.2]` / `leading-tight` 本身不构成违规；多行 `line-clamp-*` 仍须安全行高或底部缓冲。正文见 `docs/agents/ui.md` 契约 270。

### 三、机制层根治：`.truncate` 轴向解耦 + 多行安全行高 + 门禁机理化（2026-10-26 收口）

用户再次附桌面端截图报障「工具卡里 `g` 下半部分被切掉了」，并追问「git 历史标题里带类似问题的经常出现，如何从架构设计、组件复用层面根治」。排查确认这是**功能设计遗漏**，且旧契约本身在反向教错误修法。

#### 1. 三条根因

1. **旧契约的替代品本身就是违规值**：契约 270 初版只把 `leading-none` 定为唯一违例，并在 `ui-guard.mjs` 报错文案与契约正文里推荐「改用 `leading-[1.2]` / `leading-tight`」。12px 字号下二者行盒分别 14.4px / 15px，小于等宽/无衬线字体 15.6~17px 的墨迹跨度 —— `c1387b7e`（`FolderBrowserModal`）与本次 `ShellCard` 都是严格照此指引写出来的，**按文档办事反而必然复发**。
2. **`.truncate` 的轴向耦合**：`.truncate` = `overflow: hidden; text-overflow: ellipsis; white-space: nowrap`。CSS 规范下 `overflow-x: hidden` 会把 `overflow-y` 一并计算为 hidden —— 开发者只想横向出省略号，却被动在纵向架了一把贴底裁剪刀。字体回退、字号偏小或外层高度受挤（如契约 377 的限高 grid 压缩行轨道）立刻切掉降部。
3. **手拼原子类散落 + 双端复制**：全仓 581 处 `truncate` + 30 处 `line-clamp` 全靠业务组件手拼 `truncate font-mono text-[12px] leading-…`；工具卡头部在桌面 `stream/leaves/ShellCard.tsx` 与手机 `mobile/src/components/TurnParts.tsx` 各写一份，一处踩坑双端同错。

#### 2. 机制层：单行 `.truncate` 轴向解耦（双端样式入口）

在 `src/renderer/src/styles/index.css` 与 `mobile/src/styles/index.css` 的 `@tailwind utilities` **之后**（且**不得**放进 `@layer`，否则被核心工具类按层级顺序反向覆盖）覆写：

```css
.truncate {
  min-width: 0;
  overflow-x: clip;
  overflow-y: visible;
}
```

- `overflow-x: clip` 只裁横向（照样出省略号，且不创建滚动容器），`overflow-y: visible` 纵向完全不裁剪，降部自然落进行内内边距 —— 字体度量怎么变都不再触发裁剪。Chromium（Electron）与 Safari 17+（WebKit 111182654 修好 `text-overflow: ellipsis` with `overflow: clip`）均原生支持。
- `min-width: 0` 必须显式写：`clip` 不像 `hidden` 那样给 flex 子项隐式 `min-width: 0`，漏写会让长文本拒绝收缩、撑破父容器。
- **只覆写这三项**，刻意**不**重声明 `white-space: nowrap` / `text-overflow: ellipsis` —— Tailwind 核心层已提供，重声明会因源序靠后反压 `truncate whitespace-pre`，把 `SearchPanel` 代码检索行的前导缩进折叠掉（本轮审核实测发现的真实回归）。
- 一次覆盖全仓 581 处单行 `truncate`，新增站点无需逐点调行高。

#### 3. 多行层：`line-clamp-*` 仍需安全行高

`-webkit-line-clamp` 走 `-webkit-box` + `overflow: hidden`，上面的 CSS 覆写管不到。判据：行高比 $\ge 1.5$（`leading-normal`）**或**自带 `py-*` / `pb-*` 底部内边距（把裁剪矩形一并下移）。本轮清理：

| 站点 | 原状态 | 改法 |
|---|---|---|
| `src/renderer/src/components/ArchivedView.tsx:1659` | `line-clamp-2 text-[11.5px] leading-4`（$16/11.5 = 1.39$） | `pb-0.5 text-[11.5px] leading-normal` |
| `src/renderer/src/components/mission/SessionCard.tsx:560 / 587 / 622` | 内联 `style={{ WebkitLineClamp: 2 }}` + `leading-snug`（1.375） | 统一改 `line-clamp-2 pb-0.5 leading-normal` |
| `src/renderer/src/components/race/RaceLane.tsx:318` | 同上 | 同上 |
| `src/renderer/src/components/race/ContextSeedEditor.tsx:201-203` | 内层 `line-clamp-2` 继承父级 `leading-snug` | 父级 `leading-normal` + 内层 `pb-0.5` |
| `mobile/src/components/MobileContextSeedEditor.tsx:230-233` | 同上 | 同上 |
| `NotificationBanner` / `WebNotifyStack` / `SettingEffectToast` / `UndoConfirmDialog` / `LiveScreenOverlay` | `line-clamp-2` + `leading-[16px]` / `leading-[17px]` / `leading-[18px]` | 统一 `leading-normal` + `pb-0.5`（两处 toast 的冗余 `pb-3.5` 随 `py-3` 收敛） |

#### 4. 门禁机理化（`scripts/ui-guard.mjs`）

- **U4 收窄为「只拦多行」**并补齐八种漏检形态：模板三元跨片段（`classStringsOf` 递归进 `TemplateSpan` 表达式）、内联 `WebkitLineClamp`、父级继承 `leading-*`、数字刻度 `leading-3..10`（$n \times 4\text{px}$）、无单位 `leading-[N]`、命名字号自带行高（`text-xs` = 12/16 等）、前置颜色类遮蔽（取最后一个可解析字号 token）、`pb-0` 清零 `py-3`（按 Tailwind padding 生成顺序判最终 `padding-bottom`）。单行 `truncate` 不再逐点限制行高（会顶开已校准的行节奏，见契约 381/467）。
- **新增 U5**（`.truncate` 轴向解耦双端在位）：先剥 CSS 块注释、只认真实 `@tailwind utilities;` 指令、拒 `@layer` 包裹、拒重声明 `nowrap`。
- **新增 U6**（同元素 `truncate` + `overflow-*` 冲突）：二者争同一组属性，会静默改写裁剪意图；需要裁剪子内容时给**外层**加 `overflow-hidden`。
- **新增 U7**（限高 grid 缺行轨道，契约 377）：覆盖 `max-h-*` 与 `style={{ maxHeight }}`，扫描面含 `mobile/src`，只认 `auto-rows-max` / 非 `none` 的 `grid-rows-*`，剔除仍会压缩轨道的 `auto-rows-fr`。
- 四条规则均带 `--selftest` **逐出口**反例（契约 203/205 ①）：单属性缺失、注释伪装、`@layer` 包裹、`pb-0` 清零等形态各一条。

#### 5. 契约与锚点

- 契约 270 重写为「**单行截断的根治在机制层、不在行高**」：单行 `truncate` 不再要求抬高行高，`leading-[1.2]` / `leading-tight` 本身不构成违规。
- 双端 `ShellCard` 标题回到紧凑 `leading-[1.2]`（`src/renderer/src/components/stream/leaves/ShellCard.tsx:72-74`、`mobile/src/components/TurnParts.tsx:2063-2065`），两处单测断言从「必须有 `leading-normal`」改为「走 `truncate` 且不得同元素混用 `overflow-*`」。
- 新增 `test/truncateAxisDecoupling.test.ts` 作为机制锚点：提取器对「缺块 / 写在 utilities 之前 / 注释伪造 / `@layer` 包裹 / 单属性缺失 / 重声明 `nowrap`」逐出口可失败自检。

#### 6. 验证

- `node scripts/ui-guard.mjs`：U1 62 处 ≤ 棘轮基线、U2 / U3 / U4 / U6 / U7 均 0 处、U5 双端在位。
- `node scripts/ui-guard.mjs --selftest`：OK（U4 8 形态 / U5 8 形态 / U7 2 形态违例全部命中，17 条正例 0 误报）。
- 定向 `truncateAxisDecoupling` + 双端 `shellCard` **3 文件 13 例**；`SessionCard.status` / `SessionCard.activity` / `SearchPanel.replace` / `NewSessionView` **4 文件 35 例**，全绿。
- `node scripts/agents-md.mjs check` 通过（契约 453 条）；`tsc -p mobile/tsconfig.json` 零错误；`scope:check` 20 个改动全部在允许面内。按契约 417 **未跑全量**。
- **待用户实测**：① 展开 `Ran N commands` 工具组，命令卡标题含 `g/j/p/q/y` 的词（如 `googleapis`）下半部完整且卡头保持紧凑；② 工作区全局搜索的代码结果行既横向省略又保留行首连续空格缩进；③ 总控台会话卡与归档搜索结果的两行截断末行降部不贴底切平。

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
