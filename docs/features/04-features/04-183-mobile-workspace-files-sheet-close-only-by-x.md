# 4.183 移动端文件与变更弹窗仅点击 X 按钮关闭 · 禁用向下滑动与遮罩误触 · 统一关闭入口与单测保障

> 模块：`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`WorkspaceFilesSheet.test.tsx`  
> 状态：已上线（2026-09-13）  
> 判定：功能设计遗漏与移动端交互体验收口  

---

## 一、背景与设计意图

在手机端（`mobile/` PWA / 移动端浏览器）使用会话工作区查看「文件与变更」弹窗（`WorkspaceFilesSheet`）时，用户反馈：
> 「手机端文件与变更小弹框，不需要手指向下滑动关闭弹窗了，只有点击x按钮可关闭」

### 1. 问题根因分析
1. **滑动操作误触关闭**：用户在「文件」标签页向下滚动浏览多层级文件树目录、或在「变更」标签页上下翻看代码差异/Hunk 展开内容时，手指在屏幕上的向下划动手势极易被底层 `<Sheet>` 组件识别为下拉关闭拖拽，导致浏览到一半的目录层级与预览状态意外中断并退出弹窗；
2. **边缘误触遮罩退出**：在窄屏设备上单手操作触碰边缘遮罩区域时，默认的 `dismissable` 允许点击遮罩关闭，容易在双手或单手握持时误触退出；
3. **关闭入口形态不统一**：列表态与详情态顶栏配备了 `<X size={16} />` 圆形按钮，而空状态（纯聊天无工作区）头部此前使用了简单的字符 `✕`，交互热区与视觉语言未完全对齐。

---

## 二、详细设计与实现

### 1. 显式禁用下拉手势与遮罩点击（`WorkspaceFilesSheet.tsx`）
- 在 `WorkspaceFilesSheet` 渲染的两处 `<Sheet>` 实例（正常多根文件/变更浏览态与无工作目录空状态）中，均显式声明 `dismissable={false}`；
- 彻底拦截并禁用底层的 `onTouchStart` / `onTouchMove` / `onTouchEnd` 拖拽阻尼位移与下拉触发关闭，以及遮罩层（overlay）的 `onClick` 关闭回调；
- 弹窗不再支持向下滑动与点击遮罩关闭，必须由用户主动点击右上角关闭按钮（或通过 `useBackIntercept` 系统返回键）明确退出。

### 2. 统一全状态 X 关闭按钮与无障碍标签（`WorkspaceFilesSheet.tsx`）
- **文件与变更列表态**：顶栏右侧保留 `flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover` 圆钮与 `<X size={16} />`，配备 `aria-label="关闭"`；
- **文件/Diff 详情态**：顶栏右侧保持完全同构的 `<X size={16} />` 关闭按钮，支持直接退出整个抽屉（点击「← 返回」返回文件列表）；
- **无工作目录空状态**：头部关闭按钮重构为与主列表一致的 `<X size={16} />` 标准圆钮，消除字符 `✕` 带来的视觉与热区参差。

---

## 三、架构与规范对齐

- 严格遵循 `AGENTS.md` 第 42 条「移动端半屏抽屉与弹窗手势关闭防误触规范（强制）」关于贴底抽屉与小弹窗禁用手势下拉关闭、禁止遮罩误触退出、统一配备显式关闭按钮的强制设计约束；
- 维持 `useBackIntercept` 多层级系统返回拦截栈，返回时先收起内部文件详情，二次返回收起文件树弹窗，保持与移动端系统交互心智一致。

---

## 四、验证结果

1. **专属单元测试**：
   - 新增 `mobile/src/components/workspace/WorkspaceFilesSheet.test.tsx` 单元测试，断言：
     - 向下滑动手势（`touchstart`/`touchmove`/`touchend`）不会触发 `onClose`；
     - 点击背景遮罩（overlay）不会触发 `onClose`；
     - 点击右上角 X 关闭按钮精准触发 `onClose`；
     - 空状态下同样支持点击 X 按钮关闭。
   - 执行 `npx vitest run mobile/src/components/workspace/WorkspaceFilesSheet.test.tsx`：2 项测试全部通过（2/2 passed）。
2. **全量编译与回归测试**：
   - 桌面与渲染层类型检查：`npm run typecheck`（Node + Web 双配置 + hooks-guard 静态 AST 检查）100% 零错误通过；
   - 移动端生产打包构建：`npm --prefix mobile run build` 成功完成；
   - 全量 Vitest 测试套件：145 个测试文件（1334 项用例）全绿通过。
