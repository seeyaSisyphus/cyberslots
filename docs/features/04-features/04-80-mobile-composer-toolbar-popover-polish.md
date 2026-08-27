# 4.80 手机端 Composer 控件行动线优化 · 模型弹层向上锚定不遮挡 · 满宽弹卡口径 · ContextRing 紧邻发送钮

> 2026-08-26 落地 · 手机端（PWA `mobile/`）输入区 Composer 控件行与弹层交互全面收口：**① 模型选择弹层向上锚定弹出**（`ModelSheet` 改为测量式锚定在模型按钮上方 4px 弹出，水平居中满宽 ±8px 边距，高度自适应压缩，彻底消除底部抽屉对当前模型名字的遮挡）；**② ＋ 弹出卡统一满宽口径**（宽度由 320px 扩展至 `innerWidth - 16`，消除视觉窄块不协调）；**③ ContextRing 上下文圆环固定紧邻发送钮**（从左侧换行容器剥离，与发送按钮右侧成组，防止换行冲散）；**④ 控件行操作动线重排**（`引擎 → ＋ → 模型 → 思考深度`，会话级入口在前、本轮提问参数在后）。功能设计遗漏与移动端交互体验收口（与 §4.63、§4.70、§4.76、§4.79 同源）。

## 背景与用户反馈

手机端 `SessionPage` 与 `SessionToolbar` 在前期迭代中已具备了模型切换、思考深度调节、＋ 更多菜单与 ContextRing 上下文占用展示等功能，但在实际连续对话操作中暴露了四处明显的动线与视觉体验断裂：

1. **模型选择卡遮挡当前模型名**：此前 `ModelSheet` 沿用了全屏贴底抽屉（bottom sheet），弹出时从屏幕最下方滑出并覆盖整个底部控件行。用户点击「模型名 ▾」后，抽屉直接将触发按钮与当前生效的模型名字严实盖住，用户无法直观对照当前模型进行切换选择；
2. **＋ 更多弹出卡偏小视觉失调**：＋ 菜单弹层此前采用 `Math.min(320, innerWidth - 16)`，在手机屏幕上只占右侧一小块，与下方一体化卡片和全屏视口宽度脱节，观感逼仄且不协调；
3. **ContextRing 混在左侧易被换行割裂**：上下文圆环 `ContextRing` 此前置于左侧 `flex-wrap` 控件流末尾（`{runtime && <><ModelPicker /><EffortPicker /><ContextRing /></>}`）。当模型名较长或屏幕较窄发生折行时，圆环易被单独折到下一行或夹在参数中间，且远离提交动作点（发送钮）；
4. **控件行入口动线逻辑分散**：原顺序为 `引擎 → 模型 → 思考深度 → ＋`，将同样属于会话级/全局动作的「引擎」与「＋（包含权限模式、Plan 开关、图片相册等会话选项）」一头一尾分隔，本轮提问参数（模型、思考）夹在中间，操作动线跳跃。

属「移动端 Composer 控件交互与弹层只按初步功能堆叠规划、未按『向上锚定免遮挡 + 满宽统一视觉 + 全局用量紧邻发送 + 动线逻辑分区』规划」的功能设计遗漏与体验收口。

---

## 落地细节

### ① 模型选择卡向上测量式锚定弹出（`mobile/src/components/SessionToolbar.tsx`）

将 `ModelSheet` 从底部抽屉重构成 `EffortPicker` 同款测量式锚定弹层：

```tsx
// 定位：锚定模型名钮上方 4px、水平居中（宽撑满 ±8px 边距）；iOS 布局视口
// 不随键盘收缩，kbInset 把卡片整体抬到键盘上方，高度上限随之压缩防溢出。
const popupStyle = (): CSSProperties => {
  const r = anchorRef.current?.getBoundingClientRect();
  if (!r) return {};
  const width = Math.min(448, window.innerWidth - 16);
  return {
    position: 'fixed',
    bottom: window.innerHeight - r.top + 4 + kbInset,
    left: Math.max(8, (window.innerWidth - width) / 2),
    width,
    maxHeight: Math.max(200, Math.min(420, r.top - kbInset - 16)),
    zIndex: 40,
  };
};
```

- **免遮挡锚定**：以触发按钮的 `anchorRef` 测量其视口坐标，`bottom = innerHeight - r.top + 4 + kbInset`，确保弹层底边精准落在模型按钮顶边上方 4px 处，完整保留下方控件行与当前模型名可见性；
- **自适应满宽居中**：宽度计算为 `Math.min(448, window.innerWidth - 16)`，左边距 `Math.max(8, (window.innerWidth - width) / 2)`，在手机窄屏上撑满屏幕并保持两侧 8px 安全边距，在平板或宽屏上居中上限 448px；
- **空间自适应与滚动**：高度上限设为 `Math.max(200, Math.min(420, r.top - kbInset - 16))`，随按钮上方可用空间动态收缩，列表区域 `min-h-0 flex-1 overflow-y-auto` 内部平滑滚动；
- **键盘避让**：接入 `useKeyboardInset()`，在 iOS Safari 等虚拟键盘覆盖布局视口的环境下自动将弹层抬升并压缩高度；
- **动效体系**：复用 `useEnterLeave(open, 160)` 状态机，卡片进出场挂载 `pop-in` / `pop-out`，全屏透明遮罩挂载 `overlay-in` / `overlay-out`，离场期间设置 `pointerEvents: 'none'` 防止连击误触。

### ② ＋ 弹出卡统一满宽口径（`mobile/src/pages/SessionPage.tsx`）

修改 `morePopupStyle` 定位计算规则：

```tsx
const morePopupStyle = (): CSSProperties => {
  const r = moreBtnRef.current?.getBoundingClientRect();
  if (!r) return {};
  const width = window.innerWidth - 16;
  const right = Math.max(8, window.innerWidth - r.right);
  const left = window.innerWidth - right - width;
  return {
    position: 'fixed',
    bottom: window.innerHeight - r.top + 4,
    width,
    left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
    zIndex: 40,
  };
};
```

- 宽度从原固定 `Math.min(320, innerWidth - 16)` 变更为 `innerWidth - 16`；
- 两侧统一保留 8px 安全间隙，与模型弹层、工作区弹层等保持一致的视觉呼吸感，彻底消除单侧小浮层的局促感。

### ③ ContextRing 上下文圆环固定紧邻发送钮（`mobile/src/pages/SessionPage.tsx`）

重构控件行布局层级：

```tsx
{/* 控件行：引擎 · ＋ · 模型 · 思考深度（可换行，不横向裁切）
    ··· 上下文圆环挨着发送钮（固定右侧、不参与换行） */}
<div className="flex items-center gap-1.5 px-2 pb-2">
  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
    {/* 引擎图标 */}
    {/* ＋ 更多菜单 */}
    {/* ModelPicker & EffortPicker */}
  </div>
  {runtime && <ContextRing runtime={runtime} />}
  {/* 发送 / 停止 / 排队 状态变形按钮 */}
</div>
```

- 将 `ContextRing` 移出左侧 `flex-wrap` 容器，直接放置在右侧与发送按钮并排；
- 右侧区域固定不换行，使全局上下文窗口消耗与最终发送提交动作在视觉上紧密贴合，左侧参数调整无论怎样换行都不会破坏右侧的几何结构。

### ④ 控件行入口顺序重排

调整左侧操作入口的先后次序为：
`[引擎图标]` → `[＋]` → `[模型选择 ▾]` → `[思考深度 ▾]`

- **层次一（会话级与工具入口）**：最左侧聚合引擎图标（切换/fork 引擎）与 ＋ 按钮（相册附件、权限模式、Plan 模式等全局工具）；
- **层次二（单轮参数配置）**：随后跟随本次提问的模型与思考深度调节，符合「先确认环境与工具，再微调模型参数，最后输入内容发送」的自然操作动线。

---

## 验证

1. **构建与类型检查**：
   - 运行 `mobile/` 构建 `npm run build`，Vite 编译打包与 TS 类型检查全绿通过（`built in 3.75s`）；
   - `npx tsc --noEmit` 检查 `SessionToolbar.tsx` 与 `SessionPage.tsx` 零错误。
2. **交互实测**：
   - 点按模型选择按钮：弹层平滑在按钮上方升起，触发按钮与当前模型名称完全露出，支持即时搜索与 provider 分组点选，选中国际模型/长名模型时列表自适应滚动；
   - 点按 ＋ 按钮：菜单满宽展开，左右各 8px 边距，排版大方协调；
   - 切换不同长短模型名与不同分辨率视口：左侧控件自适应换行，右侧 ContextRing 始终稳固吸附在发送按钮左侧，无任何跳动与割裂。

---

## 改动文件清单

- `mobile/src/components/SessionToolbar.tsx`（`ModelPicker` 传入 `anchorRef`；`ModelSheet` 重构为向上测量式锚定满宽弹层 + `useEnterLeave` 进离场动效与 `useKeyboardInset` 键盘避让）
- `mobile/src/pages/SessionPage.tsx`（`morePopupStyle` 宽度撑满屏宽 `innerWidth - 16`；控件行结构调整：`ContextRing` 移出左侧换行区固定居右紧邻发送键；左侧元素顺序排布为 `引擎 → ＋ → 模型 → 思考深度`）

> [← 返回总览](../index.md)
