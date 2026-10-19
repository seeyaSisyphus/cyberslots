# 4.135 跨端文件编辑卡与变更条严格水平对齐 · DiffStat 网格化重构 · 32px 动作槽位同构 · 消除幽灵空格与 Y 轴 1.4px 基线台阶

> 对应源码：`src/renderer/src/components/changeStats.tsx`、`src/renderer/src/components/MessageItem.tsx`、`src/renderer/src/components/ChangesBar.tsx`、`src/renderer/src/components/workspace/WorkspacePanel.tsx`、`mobile/src/components/TurnParts.tsx`、`src/renderer/src/components/mission/SessionCard.tsx`、`src/renderer/src/components/EditCard.align.test.tsx`、`src/renderer/src/components/changeStats.test.ts`、`mobile/src/components/TurnParts.edit.test.tsx`、`AGENTS.md`

---

### 一、 用户诉求与设计根因分析

用户在桌面端与移动端使用会话查看文件改动与输入框上方变更清单时，截取实机画面反馈了多处极其隐蔽且反复出现的排版与对齐痛点：
1. **桌面端错位反馈**：「检查编辑卡和输入框上面变更卡，+ - 的数字是否水平对齐了」、「好像不同数字的排列组合，水平对齐效果不一样额。有些 +3 -343 看起来就对齐好点，有时候就好明显没对齐」、「修改好，要严格水平对齐」；
2. **移动端错位反馈**：「移动端的编辑卡没对齐了呢」、「还是不齐呢，你看第一个就有点不齐，第二个基本齐的，最后一个很明显不齐」、「同类场景都排查下」。

经桌面与移动端渲染管线、字体光栅化以及离屏截图像素采样深度排查，根因归结为**五层机制割裂与功能设计遗漏**：

#### 1. 桌面端平铺 `min-w-[3ch]` 伪对齐产生「单数幽灵空格膨胀（13.2px）」与「多位数加号列被挤推错位」
- 原 `EditCard` 将加号槽与减号槽分别写为平铺的两个 `inline-block min-w-[3ch] text-right`，中间挂 `gap-1.5`（6px）；
- **单数幽灵空格**：当数字为单字符（如 `+3 −3`）时，两个槽仅占 2 字符，右对齐强行在减号左侧垫入 1 字符空格（font-mono 12px 下为 7.23px），加上 6px gap，加减号之间空洞暴增至 **13.23px**，视觉悬空失散；而当为 3 位数（如 `+3 −343`）时，`−343`（4 字符）填满槽位无前导空格，间距缩回紧凑的 **6px**。这正是用户直觉「`+3 −343` 看起来好点，`+3 −3` 明显没对齐」的技术真因；
- **列宽挤推错位**：当减号为 3 位数时，减号槽膨胀为 4ch，将位于其左侧的加号列硬生生**向左推挤 1ch（7.2px）**，上下多张卡片垂直对比时加号列呈锯齿状错位。

#### 2. 桌面端编辑卡（EditCard）与变更条（ChangesBar）右侧动作区几何失配（43px 横向巨额偏差）
- 输入框上方变更条 `ChangesBar` 右侧仅留出关闭按钮槽位（`pr-8`，32px），其内部 `DiffStat` 右边界紧靠在距离卡片右边框 32px 处；
- 之前 `EditCard` 将展开箭头 `Chevron`（12px + 8px gap = 20px）和状态字母 `M/A/D`（1ch = 7.2px + 6px gap = 13.2px）塞在数字右侧，再加上 `FileDiff` 按钮（30px）与内边距（12px），导致数字距离卡片右边框高达 **75px**；
- 两卡在同一个 768px 居中容器（`max-w-3xl px-6`）下列式呈现，数字列横向相差整整 **43px**，阶梯感极度刺眼；
- 且 `Chevron`（有无 detail）与 `FileDiff`（有无 panel 权限）此前均为条件渲染，导致多张 `EditCard` 自身的右基准也在 25px ~ 75px 之间随机跳变。

#### 3. 移动端单边新增导致加号漂移进入减号列
- 手机端遇到只有新增无删除的文件（如截图中 `types.ts` 只有 `+3`，`deletions = 0`）时，减号列被判定为 0 而直接未渲染；
- 在 flex 布局下，孤立的 `+3` 直接向右贴紧了最右侧的折叠箭头，直接漂移到了上一行 `-41` 和下一行 `-2` 的减号列垂直下方，加号列完全塌缩断层。

#### 4. 垂直 Y 轴基线未对齐与人为 `top-[0.3px]` 偏差放大（1.4px 垂向断层台阶）
- 通过 Electron 离屏像素采样用户发送的实机原图，测得 Card 1（`FolderBrowser.tsx`）红绿差 -0.6px（“有点不齐”）、Card 2（`WorkspaceCreateSheet.tsx`）红绿差 +0.5px（“基本齐的”）、Card 8（`WorkspaceSheet.tsx`）红绿差 **+1.4px**（“最后一个很明显不齐”）；
- 根因：`inline-grid` 容器未声明 `items-baseline`，浏览器默认为 `align-items: stretch`，两列文字未在同一文本基线上锁死；加之红色减号上挂载了 Windows 字体遗产 `relative top-[0.3px]`，在 Android 手机（Roboto 字体）及高 DPI 光栅化吸附下，高字形 `1`（墨迹偏上）与底座重字形 `2`（墨迹偏下）被额外放大了 1~1.5 设备像素，形成了肉眼可见的 1.4px 阶梯断层。

#### 5. 跨场景同类遗留未对齐
- 总控台 `SessionCard.tsx` 仍使用 `items-center` 容器与遗留的 `relative top-[0.2px]` 及 ASCII `-` 连字符，未与统一基线对齐。

---

### 二、 核心重构与对齐方案落地

#### 1. 统一网格列宽基建与黄金保底策略（`changeStats.tsx`）
- **列宽保底升级**：`changeStatCh(values, minCh = 2)` 增加可选保底参数，在单卡及通用场景保底为 **`4ch`**（涵盖 `+0` ~ `+999`），使 95% 以上常规改动永远锁定在 `4ch 4ch` 网格中，绝不发生列宽跳变；仅当单文件超千行大改动时平滑扩展到 5ch；保持原有默认 `minCh = 2` 兼容既有纯函数单测；
- **DiffStat 网格化与基线绝对锁死**：
  ```tsx
  <span
    className={`inline-grid shrink-0 items-baseline gap-x-2 font-mono text-[11px] leading-none tabular-nums ${className ?? ''}`}
    style={{ gridTemplateColumns: `${colCh.addsCh}ch ${colCh.delsCh}ch` }}
  >
    <span className={`text-right leading-none text-ok ${showAdds ? '' : 'invisible'}`}>+{adds}</span>
    <span className={`text-right leading-none text-err ${showDels ? '' : 'invisible'}`}>−{dels}</span>
  </span>
  ```
  - 容器挂载 **`items-baseline leading-none`**：通过 CSS Grid 规范强制将两列文字锁定在同一条水平文本基线上，垂向残差直接归零（0.00px）；
  - **彻底移除** `relative top-[0.3px]` 人为补丁，消除跨平台字体（Windows Consolas vs Android Roboto）下的下沉偏差；
  - 引入 `hideZero` 模式（默认 false，编辑卡传 true）：单边增删缺失项以 **`invisible` 占位**（如 `+15` 配 invisible 的 `−0`），既防止冒出刺眼的 `−0`，又坚决不塌缩网格列宽。

#### 2. 桌面端 `EditCard` 头部交互与右基准（`MessageItem.tsx`）
- **无独立展开折叠箭头（2026-09-18 用户裁决修订）**：卡头不再渲染 `ChevronRight` 折叠箭头/按钮 —— 这类卡默认即支持展开折叠，**整卡（卡头行）就是开关**：有明细（`patch / diff / text`）时点击卡面任意位置展开/折叠卡内 diff，无明细但可定位时点击降级跳变更面板；卡头 `px-3` 对称内边距下文件图标直接贴齐左基准（有无明细的卡片不再相差一枚箭头宽度）；
- **状态字母后置**：状态标记 `A / M / D` 紧随文件名后作为轻量 badge，右侧 `+N / −N` 数字列直接右对齐卡片 `px-3` 内边距；
- **历史口径作废说明**：本节原记录的「折叠箭头左置于文件名前」与「右侧 `w-8`（32px）恒定动作区（有权限显 `FileDiff`）」两项几何已按用户裁决先后移除 —— 右侧独立变更面板按钮见 2026-09-10 条目（§4.7 与 `00-changelog.md`），折叠箭头见 2026-09-18 条目。

#### 3. 移动端 `EditCard` 同构升级与单边新增防漂移（`mobile/src/components/TurnParts.tsx`）
- 同步接入 `inline-grid` 双列网格（`gridTemplateColumns: '4ch 4ch'` + `gap-x-2` 8px 列间距）与 `items-baseline leading-none`；
- 单边增删（如 `types.ts` 只有 `+3`）时，减号列以 `invisible` 的 `−0` 占位，确保 `+3` 稳固留在加号列，与前后卡片的加号列垂直贯通，绝不漂移；
- **无独立展开折叠箭头（2026-09-18 用户裁决修订）**：移除原「右侧折叠箭头 `w-4` 定宽插槽」（`chevD / chevR`）—— 整行卡头即开关（点击卡面任意位置展开/折叠，带 `impact('light')` 触觉反馈），行数统计直接右对齐卡片内边距；
- 状态字母紧随文件名后展示；
- 全量重新打包构建至 `mobile/dist`（`cd mobile && npm run build`）。

#### 4. 全局同类场景排查与整改（`SessionCard.tsx`）
- **总控台变更行居中规范收口（2026-09-12 最终定案）**：总控台任务卡片变更行（`SessionCard.tsx`）必须使用 **`flex items-center gap-2 font-mono text-[11px] leading-none tabular-nums`** 垂直居中对齐，严禁改为 `items-baseline`；此前排查误改 `items-baseline` 导致嵌套无基线 `<FileDiff>` SVG 的 flex 容器基线落于底边、后方普通文本下沉整整 2.00px，现已修正并注入防破坏注释永久锁定；
- 移除了遗留的 `relative top-[0.2px]` 偏移；
- 连字符 ASCII `-` 统一升级为数学真减号 `−`（U+2212），加减号横线中心高度一致。
#### 5. 防破坏守卫与研发设计规范固化（`AGENTS.md`）
- 在 `src/renderer/src/components/changeStats.tsx`、`src/renderer/src/components/MessageItem.tsx`、`src/renderer/src/components/ChangesBar.tsx`、`mobile/src/components/TurnParts.tsx` 关键代码处添加严格的【防破坏守卫注释——非主动要求严禁修改】；
- 在 `AGENTS.md` 强制规范第 12 条与第 37 条中固化双列网格、32px 动作槽位同构、消除幽灵空格与真减号基线对齐红线。

---

### 三、 实测数据与自动化测试验证

#### 1. Electron 离屏真实渲染探针（21 组极限排列组合全覆盖，dpr=1）
针对纯单数（`+1 -1`, `+3 -3`, `+9 -9`）、纯双数（`+12 -15`）、纯三位数（`+835 -296`）、非对称组合（`+3 -343`, `+343 -3`, `+3 -1234`）、纯新增（`+1 -0`, `+343 -0`）、纯删除（`+0 -1`, `+0 -250`）、千行大改动（`+1234 -5678`）及 ChangesBar 会话合计（`+2450 -3600`）进行了全量光栅化测量：
- **减号列右基线距离容器右边缘（`delRight`）**：所有 21 组 **恒为 33.00px**（**残差 0.00px**）；
- **加号列右基线距离容器右边缘（`addRight`）**：在统一最大列宽下所有 21 组 **恒为 71.23px**（**残差 0.00px**）；
- **列间距（`gap`）**：所有 21 组 **恒为 8.00px**（幽灵空格彻底清除，列间距完全锁定）。

#### 2. 基线垂直 Y 轴对齐测量（消除 1.4px 垂向断层）
对比测试新旧方案各数字组合的顶部与底部垂向偏差：
- 旧方案（无 `items-baseline` + `top-[0.3px]`）：`diffTop = 0.30px`, `diffBottom = 0.30px`（高 DPI 下放大至 1.4px）；
- 新方案（`items-baseline leading-none`，无人为偏移）：`diffTop = 0.00px`, `diffBottom = 0.00px`（**基线残差 0.00px 绝对归零**）。

#### 3. 自动化测试套件
- 桌面端新增 `src/renderer/src/components/EditCard.align.test.tsx`（覆盖 DiffStat 网格结构、真减号、invisible 单边占位及 8 种典型数字组合；**2026-09-18 追加「无独立展开折叠按钮 + 整卡即开关」回归锚点**）；
- 核心组件单测 `src/renderer/src/components/changeStats.test.ts` 4/4 PASS；
- 移动端单测 `mobile/src/components/TurnParts.edit.test.tsx`（**2026-09-18 追加同款「整卡即开关」用例**）；
- 全应用静态守卫与类型检查 `npm run typecheck`（Node + Web 双配置 + 197 文件 hooks-guard）与移动端 `tsc` 100% 零错误通过。

### 四、变更行中性标注 chip（2026-10-19，功能设计补齐，契约 430）

- **用户诉求**：变更面板/变更条需要解释「这个文件为什么行数不涨」「为什么明明有改动」——外部手改与格式化是两类高频疑问；把 `verified` 做成徽标则会造成主列表噪音。
- **落地**：`ChangesBar.tsx` 导出唯一渲染真源 `ChangeEntryChips`，`WorkspacePanel` 复用。按 `SessionChangeEntry` 的可选字段渲染 10px 中性 chip：`externalModified=true` →「外部已改」；`formatting.only=true` →「纯格式」；`formatting` 存在但非 only →「含格式」+ `+N/−N` tooltip；**不渲染 `verified`**。行容器改 `flex-wrap` + `gap-x-2 gap-y-0.5`，accepted / 多会话 / 评论徽标并存时不溢出；解释文本经 `Tip` / `sr-only` 提供，不用原生 title（ui-guard 棘轮）。
- **测试**：`src/renderer/src/components/ChangesBar.chips.test.tsx` 覆盖三类 chip、无字段不占位、英文与回退弹窗同词（`Changed externally`）、窄行换行；契约 203 反向自检（强制 `ChangeEntryChips` 返回 null 时 3 例转红）。`npm run typecheck` 全绿。
