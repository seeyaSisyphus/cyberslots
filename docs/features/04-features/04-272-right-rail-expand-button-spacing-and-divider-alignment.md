# 4.272 右侧快捷 rail 展开按钮四向 8px 恒定对称间距与居中短分割线底边像素级对齐

> 对应源码：`src/renderer/src/components/ChatView.tsx`、`src/renderer/src/components/ChatView.railAlign.test.tsx`、`AGENTS.md`（契约 240）

---

### 一、 用户诉求与设计根因分析

用户在使用桌面端打开右侧面板（RightDock，如电脑控制/终端/文件等 tab）时，附实拍截图并提出两项视觉几何与对齐诉求：
1. **用户实拍反馈**：“画红圈这条线和右侧面板的线没有对齐呢，怎么调整一下？”（红圈标出右侧快捷图标 rail 顶部展开按钮下方的短分割线，与左侧展开面板 Tab 栏底部分割线未能处于同一水平线上）；
2. **用户进一步约束**：“还要保持展开按钮的上下左右四个间距相同，舒适。”

**判据：功能设计遗漏与界面几何对齐规范收口（头部功能带水平线贯通与图标槽等距留白收口）**。

#### 1. 为什么红圈分割线和右侧面板（RightDock）的线没有对齐？
通过对渲染层 DOM 结构与盒模型样式的几何反解，锁定了关键病因：
- **左侧面板 Tab 栏（`RightDock.tsx` 第 309 行）**：
  ```tsx
  <div className="flex h-12 w-0 min-w-full shrink-0 items-center border-b border-line">
  ```
  - 容器高度为标准头部高度 `h-12`（$48\text{px}$）；
  - 在 `box-sizing: border-box` 下，其下边框 `border-b` 物理占据垂直坐标区间 $Y \in [47\text{px}, 48\text{px}]$（底边缘恰好落在 $Y = 48.0\text{px}$）。
- **右侧 Rail 原代码（`ChatView.tsx` 原第 983 行）**：
  ```tsx
  <div className="flex w-11 shrink-0 flex-col items-center gap-1 py-2.5">
    {railButtons}
  </div>
  ```
  - 容器顶部设置了 `py-2.5`，即 `padding-top: 10px`；
  - 第一个子元素是展开按钮 `RailButton`（高度 $32\text{px}$）；
  - 容器 `gap-1` 产生 $4\text{px}$ 间隙；
  - 分割线组件 `RailSeparator` 声明了 `my-1`（产生 $4\text{px}$ 上外边距）；
  - **分割线垂直 Y 坐标**：
    $Y = 10\text{px} (\text{padding-top}) + 32\text{px} (\text{button}) + 4\text{px} (\text{gap}) + 4\text{px} (\text{margin-top}) = \mathbf{50\text{px}}$！
  - **不对齐结果**：右侧 Rail 的分割线落在 $Y = 50\text{px}$，比左侧面板的底边线（$Y = 48\text{px}$）**下沉了整整 $2\text{px}\sim 3\text{px}$**，肉眼在水平视线上呈现明显的断层台阶。

#### 2. 为什么展开按钮上下左右四个间距失衡？
- 展开按钮尺寸为 $32\text{px} \times 32\text{px}$；
- 原 Rail 容器定宽为 `w-11`（$44\text{px}$），水平方向左右留白各为 $\frac{44 - 32}{2} = \mathbf{6\text{px}}$；
- 垂直方向上留白为容器 `py-2.5` 产生的 $\mathbf{10\text{px}}$；
- 垂直方向下留白到分割线为 $4\text{px} (\text{gap}) + 4\text{px} (\text{margin-top}) = \mathbf{8\text{px}}$；
- **四向间距失衡**：表现为「**上 10px / 下 8px / 左 6px / 右 6px**」，激活高亮态时矩形卡片上长下短、左右扁平，缺乏正方形圆角的对称平衡与舒适呼吸感。

#### 3. 几何推导：如何做到分割线对齐 48px 且四向间距严格相等？
- 设展开按钮宽高均为 $32\text{px}$，四向间距均为 $S$；
- **垂直对齐模型**：
  从 Rail 顶边到分割线总高度必须对齐左侧 Tab 栏底边 $48\text{px}$：
  $$S_{\text{top}} + 32\text{px} + S_{\text{bottom}} = 48\text{px}$$
  由于 $S_{\text{top}} = S_{\text{bottom}} = S$：
  $$2S + 32 = 48 \implies 2S = 16 \implies \mathbf{S = 8\text{px}}$$
- **水平对称模型**：
  为保持 $S_{\text{left}} = S_{\text{right}} = S = 8\text{px}$：
  容器总宽度必须为：
  $$W = S_{\text{left}} + 32\text{px} + S_{\text{right}} = 8 + 32 + 8 = \mathbf{48\text{px}}$$
  $48\text{px}$ 正好对应 Tailwind 标准阶梯的 **`w-12`**！

---

### 二、 核心落地细节

#### 1. 顶部面板控制区独立为 `h-12` 槽位与绝对居中（`ChatView.tsx`）
在 `ChatView.tsx` 中解耦顶层展开按钮与下方功能快捷列表，建立标准 $48\text{px} \times 48\text{px}$ 正方形 Header 槽位：
```tsx
{/* 右侧快捷图标 rail — 常驻不折叠；宽度统一为 w-12 (48px) 与顶部 h-12 形成 48×48 正方形槽位 */}
<div className="flex w-12 shrink-0 flex-col items-center">
  {/* ① 顶部面板控制区：h-12 (48px) 居中 32×32 展开按钮，上下左右 4 方向均为 8px 恒定间距；
      底部分割线位于 bottom-0 (y=48px)，与左侧 RightDock tab 栏 border-b 像素级绝对齐平 */}
  <div className="relative flex h-12 w-full shrink-0 items-center justify-center">
    <RailButton
      title={panelOpen ? t('collapseRail') : t('expandRail')}
      active={panelOpen}
      onClick={() => void toggleRightPanel()}
    >
      {panelOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
    </RailButton>
    <div aria-hidden="true" className="absolute bottom-0 inset-x-0 mx-auto h-px w-5 bg-line" />
  </div>

  {/* ② 下方快捷按钮列表：pt-2 确保首个按钮距分割线同样保持 8px 间距 */}
  <div className="flex flex-col items-center gap-1 py-2">
    {railButtons}
  </div>
</div>
```

#### 2. 分割线无常驻 transform 纯 CSS 水平居中与底边贴合
- 分割线使用 `absolute bottom-0 inset-x-0 mx-auto h-px w-5 bg-line`：
  - `bottom-0`：底边精确锁定在容器底边缘 $Y = 48\text{px}$，线体物理占据垂直坐标区间 $[47\text{px}, 48\text{px}]$，与左侧 RightDock Tab 栏 `h-12 border-b` **在同一物理像素行上 100% 绝对水平贯通对齐，残差 $0.0\text{px}$**；
  - `inset-x-0 mx-auto`：采用标准块级绝对定位水平居中，无常驻 `transform` 合成层，杜绝 Windows ClearType 字体抗锯齿受损及浮点栅格化吸附偏差。

#### 3. 下方快捷按钮列表间隙韵律一致性
- 下方快捷按钮列表容器声明 `flex flex-col items-center gap-1 py-2`；
- `py-2`（$8\text{px}$ 顶留白）确保分割线下方首个功能按钮（文件/网页）距上方分割线同样保持 **$8\text{px}$**；
- 列表内各 `RailSeparator`（`my-1`）与上下按钮在 `gap-1` 下同样保持 $4\text{px} + 4\text{px} = 8\text{px}$，实现全 Rail 垂直间隙韵律统一。

---

### 三、 规范沉淀与自动化测试

#### 1. 契约沉淀（`AGENTS.md` 契约 240）
在根目录 `AGENTS.md` 沉淀第 240 条「右侧快捷 Rail 展开按钮四向等距与分割线底边像素级齐平契约（强制）」：
- 明确 Rail 容器定宽升阶为 `w-12`（48px）；
- 展开按钮必须置于独立 `h-12` 槽位，上下左右四向留白严格恒定为 $8\text{px}$；
- 分割线绝对锚定在 `bottom-0 inset-x-0 mx-auto h-px w-5 bg-line`，与 Tab 栏 `border-b` 保持 0px 残差绝对对齐。

#### 2. 自动化对齐契约测试（`ChatView.railAlign.test.tsx`）
- 编写 `src/renderer/src/components/ChatView.railAlign.test.tsx`，断言：
  1. Rail 容器定宽必须包含 `w-12` 且排除 `w-11`；
  2. 顶部面板控制区定高 `h-12` 且展开按钮尺寸为 `h-8 w-8`；
  3. 分割线必须为 `absolute bottom-0 inset-x-0 mx-auto h-px w-5 bg-line`；
  4. 下方按钮列表必须包含 `py-2` 与 `gap-1`。
- 执行可失败性自检（契约 203）：故意将 `w-12` 临时改为 `w-11` 时测试立即精准飘红报错，恢复后稳定通过。

---

### 四、 验证结果

- **单元测试验证**：`npx vitest run src/renderer/src/components/ChatView.railAlign.test.tsx src/renderer/src/components/RailButton.test.tsx`（2 个测试文件，8 项断言 100% PASS）。
- **全量类型检查**：`npm run typecheck`（Node + Web + Mobile 三配置 + hooks-guard + check-reuse + ui-guard）零错误通过。
- **改动面约束检查**：`npm run scope:check` 检查通过。
