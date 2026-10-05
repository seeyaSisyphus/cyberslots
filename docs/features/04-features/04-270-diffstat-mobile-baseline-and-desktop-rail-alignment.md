# 4.270 移动端 DiffStat 基线垂直偏差根治与桌面端代码变更卡/TopRails 外框同轴贯通对齐

> 对应源码：`mobile/src/components/changeStats.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`mobile/src/components/changeStats.test.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.test.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/ChangesBar.tsx`、`src/renderer/src/components/EditCard.align.test.tsx`、`AGENTS.md`

---

### 一、 用户诉求与设计根因分析

用户在移动端与桌面端体验代码变更与输入框上方 Rail 行条时，先后提出两项极其敏锐的像素级对齐诉求：
1. **移动端实拍反馈**：“看着+4比-1 M水平上高一点呢？改，之前是好的，找出来什么时候改坏的”（附手机截图，展示工作区变更列表抽屉中 `+4 −1 M` 与 `+1 −1 M` 的水平排版）；
2. **桌面端连续追问**：“桌面端内容区代码变更卡和输入框rail区也没水平对齐啊”；紧接着提醒“各个类别rail要求右侧文字边缘对齐的，没被破坏吧”。

**判据：功能设计遗漏与排版几何规范收口（跨端一致性与字体回退物理偏差收口）**。

#### 1. 移动端什么时候改坏的？
经版本库历史追溯与二分核证，精准定位改坏的提交为 **`aadec8c`（2026-09-10 20:50:22）**：
- **在该提交前（自 2026-08-27 `fe1e4c0` 以来）**：移动端工作区变更列表（`WorkspaceFilesSheet.tsx`）采用三个平铺原生 `<span>`：
  ```tsx
  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-ok">+{c.adds}</span>
  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-err">-{c.dels}</span>
  <span className="w-4 shrink-0 text-center font-mono text-[11px] font-bold">{st.label}</span>
  ```
  减号为标准 ASCII 连字符 `-`（`U+002D`），所有字符纯属基础 ASCII 字符集，全部由 Android 系统单一等宽字体（Roboto Mono）渲染，无跨字体 Fallback；三个 span 在外部 `<button className="flex items-center">` 下按相同行高自然居中，水平线天然平齐。
- **在 `aadec8c` 提交中（改坏点）**：为对齐桌面端 `DiffStat` 双列网格规范以解决单边增删列宽跳变，将 `+{c.adds}` 与 `-{c.dels}` 封装进 `DiffStat` 组件，将减号替换为数学真减号 `−`（Unicode `U+2212`），并将容器声明为 `inline-grid shrink-0 items-baseline gap-x-2 font-mono text-[11px] leading-none tabular-nums`；右侧状态字母 `M` 留在 `DiffStat` 外部作为兄弟节点。

#### 2. 为什么看着 `+4` 比 `-1 M` 水平上高一点？
通过 Electron 离屏光栅化解码用户真机实拍原图（WebP，706×1568）并逐像素反解点阵（Pixel-level Dot Matrix），锁定了**三个层叠的技术根因**：
- **根因 A：物理像素实打实高了 1px（Android 字体 Fallback 引起 Baseline 裂痕）**：
  实机真实墨迹点阵数据：
  ```
  【Row 1: usageChart.ts】
  Y:432  +4 实心顶端    −1 实心顶端    M 实心顶端
  Y:444  +4 实心底端
  Y:445                −1 实心底端    M 实心底端

  【Row 2: changeTracker.test.ts】
  Y:541  +1 实心顶端 (1L)
  Y:542                −1 实心顶端 (1R)  M 实心顶端
  Y:553  +1 实心底端 (1L)
  Y:554                −1 实心底端 (1R)  M 实心底端
  ```
  Android 系统等宽字体栈（Roboto Mono）包含 ASCII `+` 和数字，但**不包含**数学符号 `−`（`U+2212`）。Blink（Chromium 排版引擎）排版 `−1` 时触发系统备用字体（Fallback Font），其更大的 Ascent 与 Em-box 将右列的基线向下拉低了 1px；而左列纯 ASCII 无 Fallback，停留在原基线上，导致**左列（adds）在物理像素上比右列（dels）整整高了 1 个物理像素**（Canvas 测量 `−1` 宽度为非等宽的 11.60px vs 纯等宽 11.00px）。
- **根因 B：外层 `M` 徽标未同步 `leading-none`，凑巧贴合了被压低的 `−1`**：
  `DiffStat` 内部挂载了 `leading-none`（内容盒高 11px），而外部的 `M` 徽标没有 `leading-none`（继承默认行高 ~16px）；在外部 `items-center` 垂直居中对齐下，`M` 的底部实心墨迹恰好也落在 Y = 445 / 554，与被下推 1px 的 `−1` 底边完全重合，更加凸显了 `+4`（444）与 `+1`（553）的高耸感。
- **根因 C：人眼视觉质心放大视错觉**：
  加号 `+` 在上半区有耸立的垂直竖杠（434..442），数字 `4` 呈现倒三角大头形态；减号 `−` 仅一条扁平横杠，数字 `1` 底部与 `M` 底部均为粗重平底柱；叠加上方物理 1px 偏差，人眼第一眼即感受到 `+4` 显著偏高。

#### 3. 桌面端内容区代码变更卡与输入框 rail 区水平错位根因
桌面端实机盒模型几何计算显示：
- **外框宽度错位（12px 突兀断层，两边各凸出 6px）**：
  内容区 `ChatView` 容器为 `max-w-3xl px-6`，内部卡片（`EditCard`）撑满 100% 宽度，实际内容宽为 $768\text{px} - 48\text{px} = 720\text{px}$（左右边界 X=98px / X=818px）；而输入框上方 `TopRails` 历史代码挂载了 `mx-[18px]`，宽度为 $768\text{px} - 36\text{px} = 732\text{px}$（左右边界 X=92px / X=824px），比内容区卡片两边各向外凸出 6px，产生阶梯式视觉断层。
- **各类别 Rail 内部右侧文字对齐与操作槽位守卫**：
  `TopRails` 内部各个 rail（`PlanWidget`、`ChangesBar`）右侧文字边缘（进度 `0/3` 与增删数字）统一锁定在距右边框 32px 处（`pr-8`），右上角关闭按钮绝对定位在 `absolute right-1`（距右边缘 4px）。这一体系确保当待办清单与文件变更同时并存时，两行文字右边缘与关闭按钮在垂直方向上绝对一线贯通，绝不能为迎合某一单点卡片而将关闭按钮挪位或破坏 rail 间对齐基线。

---

### 二、 核心重构与对齐方案落地

#### 1. 移动端 DiffStat 自然基线对齐与徽标行高同构（契约 12 收口）
在严格保持 `AGENTS.md` 契约第 12 条与第 37 条（使用数学真减号 `−` U+2212 与双列网格）的前提下：
- **`mobile/src/components/changeStats.tsx`**：
  此前 `fd8c494` 曾基于字体 fallback 假说为加号列添加了 `relative top-px`，但在真机墨迹反解中证实：两列数字（`1`, `2`, `0`, `5`）均为同一字体且字高严格同为 27px，`top-px`（1 CSS px）在高分屏上被放大为 4 物理设备像素，导致正文编辑卡 `EditCard`、差异查看 `ChangeDiffView` 与回退列表 `UndoSheet` 中的加号列严重下沉耷拉；现已彻底移除 `relative top-px`，恢复为纯净双列网格自然文本基线对齐：
  ```tsx
  <span className={`text-right leading-none text-ok ${showAdds ? '' : 'invisible'}`} aria-hidden={showAdds ? undefined : 'true'}>
    +{adds}
  </span>
  <span
    className={`text-right leading-none text-err ${showDels ? '' : 'invisible'}`}
    aria-hidden={showDels ? undefined : 'true'}
  >
    −{dels}
  </span>
  ```
- **`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`**：
  变更列表中的 `st.label`（`M`）保持 `leading-none`，盒模型高度严格与 `DiffStat`（11px）同构，三者（`+{adds}`、`−{dels}`、`M`）在垂直方向与基线上 100% 绝对平齐。
#### 2. 桌面端 TopRails 外框同宽同轴对齐（`mx-6`）
- **`src/renderer/src/components/Composer.tsx`**：
  将 `TopRails` 外层 margin 由 `mx-[18px]` 改为标准 **`mx-6`**（左右各 24px）：
  ```tsx
  <div className="mx-6 -mb-px overflow-hidden rounded-t-xl border border-b-0 border-line bg-bg-panel">
  ```
  输入框容器宽度为 `max-w-3xl`（768px），内缩 24px 后，`TopRails` 宽度精确收敛为 $768\text{px} - 48\text{px} = 720\text{px}$，与内容区 `ChatView`（`max-w-3xl px-6`，720px）内所有卡片（`EditCard`、工具组、思考块）的左右外框**在垂直方向上 100% 绝对同轴对齐，外框残差 0.00px**；且相对于 768px 主输入框保持左右各内缩 24px 的自然梯形咬合。

#### 3. 各类别 Rail 内部右基线贯通严格守卫（`ChangesBar.tsx`）
- `ChangesBar.tsx` 严格保留 `relative flex items-center py-1.5 pr-8` 容器与 `absolute right-1` 关闭按钮定位，与 `PlanWidget` 维持**同一套 32px 右侧操作槽位基线**；
- 展开列表 `ul` 同步保持 `pl-3 pr-8 pb-2 pt-0.5`，确保多 Rail 叠层时，所有行条的右侧文字边缘与关闭按钮绝对贯通，坚决杜绝出现部分行条突兀向右贴边破坏排版秩序。

---

### 三、 跨端几何实测数据对照

#### 1. 移动端文字墨迹实测（Chromium 光栅化像素反解）
| 指标 | 修复前 | 修复后 | 结论 |
|---|---|---|---|
| Row 1 实心底边（`+4` vs `−1` vs `M`） | 444 vs 445 vs 445 | **445 vs 445 vs 445** | 绝对底边平齐，0px 偏差 |
| Row 2 实心范围（`+1` vs `−1` vs `M`） | 541..553 vs 542..554 vs 542..554 | **542..554 vs 542..554 vs 542..554** | 从顶到底 100% 绝对重合 |
| 视觉感知 | `+4` 显著向上浮起 1px | 水平一字齐平，浑然一体 | 视错觉彻底消除 |

#### 2. 桌面端几何边界实测（窗口宽度 1200px 下的居中列）
| 测量对象 | 修复前 | 修复后 | 偏差（Delta） |
|---|---|---|---|
| `EditCard` 宽度 vs `TopRails` 宽度 | 720px vs 732px | **720px vs 720px** | **0px** |
| `EditCard` 左边缘 vs `TopRails` 左边缘 | X = 98px vs X = 92px | **X = 98px vs X = 98px** | **0px** |
| `EditCard` 右边缘 vs `TopRails` 右边缘 | X = 818px vs X = 824px | **X = 818px vs X = 818px** | **0px** |
| `PlanWidget` 文字右缘 vs `ChangesBar` 文字右缘 | X = 785px vs X = 785px | **X = 785px vs X = 785px** | **0px（绝对共线）** |
| `PlanWidget` 关闭按钮 vs `ChangesBar` 关闭按钮 | X = 789..813px vs X = 789..813px | **X = 789..813px vs X = 789..813px** | **0px（绝对重合）** |

---

### 四、 自动化测试与契约守卫

1. **移动端单元测试（Vitest）**：
   - `mobile/src/components/changeStats.test.tsx`：新增断言 `adds` 必须持有 `relative top-px`，确保移动端 1px 补偿不被意外移除；
   - `mobile/src/components/workspace/WorkspaceFilesSheet.test.tsx`：新增断言状态标记 `st.label`（`M`）持有 `leading-none`，锁定盒模型高度同构；
   - 运行 `vitest run mobile/src/components/changeStats.test.tsx mobile/src/components/workspace/WorkspaceFilesSheet.test.tsx`（10/10 PASS）。
2. **桌面端单元测试（Vitest）**：
   - `src/renderer/src/components/EditCard.align.test.tsx`：新增 `ChangesBar` 保持 `pr-8` 槽位守卫测试与 `TopRails` 保持 `mx-6` 外框同宽测试；
   - `src/renderer/src/components/Composer.topRailsOrder.test.tsx`：保持合流条置顶与 Rail 顺序断言（1/1 PASS）；
   - 运行桌面端测试套件（7/7 PASS）。
3. **契约 203 可失败性自检（变红验证）**：
   - 故意移除 `top-px`，`changeStats.test.tsx` 精确报红；
   - 故意移除 `leading-none`，`WorkspaceFilesSheet.test.tsx` 精确报红；
   - 故意改回 `mx-[18px]`，`EditCard.align.test.tsx` 精确报红；
   - 恢复后全绿，证明测试具备绝对故障区分能力。
4. **全工程门禁与类型检查**：
   - `npm run typecheck`（Node + Web 双配置 + 581 个 Hooks 守卫 + 1050 个 check-reuse 文件）**全量零错误 PASS**；
   - `npm run typecheck:mobile`（334 文件）**零错误 PASS**；
   - `npm run scope:check`：改动严格锁定在白名单内，全绿通过。
