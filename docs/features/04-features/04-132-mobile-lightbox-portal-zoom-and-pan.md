# 4.132 移动端图片灯箱全屏 Portal 穿透与手势缩放平移体系（双指 Pinch 缩放 · 双击放大至 2.5x / 还原 · 单指平移 · createPortal 彻底消除输入框遮挡 · 自动收起软键盘）

> 对应源码：`mobile/src/components/Lightbox.tsx`、`mobile/src/components/Lightbox.test.tsx`、`mobile/src/components/MessageBubble.tsx`、`mobile/src/pages/SessionPage.tsx`

---

## 1. 背景与问题诊断

用户在手机端（`mobile/` PWA / 手机浏览器）使用会话输入框上传截屏并发送后，在消息气泡中点开图片预览，反馈严重交互痛点：「手机端截屏上传到移动端输入框，发出去后点开图片，无法看到图片最底部呢。之前是图片点开后底部被输入框挡住了」。

### 根因分析：
1. **缺失 `createPortal` 导致层叠上下文被困在局部消息区（根本原因）**：
   - 会话消息流中的图片在点开时，`<Lightbox>` 是就地渲染在 `MessageBubble` 内部；
   - `MessageBubble` 位于消息滚动容器 `listRef` 内部，该容器挂载了顶部渐隐渐现蒙版 `maskImage` / `WebkitMaskImage`；
   - 在 CSS 规范中，**`mask-image` 会强制创建独立的包含块（Containing Block）与层叠上下文（Stacking Context）**：无论内部写 `fixed inset-0` 还是多大的 `z-index`，其定位和层叠范围都被锁死在高度仅有 `flex-1` 的局部消息流内；
   - 而**输入框（Composer）是消息区域外部的后续兄弟节点**（位于 `SessionPage` 底部 `shrink-0` 容器中）。在图层堆叠上，输入框直接硬生生盖在消息区（也就是 Lightbox 图片的底部）之上，导致图片最底部被输入框实体完全遮蔽；
2. **移动端图片查看器缺乏触屏手势缩放与拖拽平移**：
   - 手机屏幕截屏通常为高纵横比（如 19.5:9、20:9 乃至长截图）。此前移动端 `Lightbox` 仅有静态居中 `object-contain`，细长截图被强行等比缩至视口高度内，文字缩到极小；
   - 此前**完全未支持双指捏合缩放（Pinch-to-zoom）、双击放大与单指平移（Pan）**，且滑动时被单指下拉关闭拦截，用户根本无法放大图片或上下推移画面查看最底部细节；
3. **软键盘未失焦与安全区未适配**：
   - 点开图片瞬间若输入框处于聚焦态，软键盘依然顶起挤占视口；且 1x 原始大小时未对底部 Home 条（safe-area-inset-bottom）与顶部灵动岛进行边距保护。

属**功能设计遗漏与移动端看图交互体验收口**（全屏弹层必须通过 Portal 脱离父级包含块；移动端全屏看图必须闭环支持缩放平移手势）。

---

## 2. 核心改动与落地架构

### ① `createPortal` 提升至顶层，彻底根除输入框遮挡（`Lightbox.tsx`）
- **Portal 根节点提升**：`Lightbox` 组件全面接入 `createPortal(node, document.body)`（并带 `portal?: boolean` 选项，默认 `true`）；
- **突破局部包含块**：将全屏暗色遮罩与图片 DOM 物理传送到 `document.body` 根节点下，彻底脱离 `listRef` 的 `mask-image` 与 `flex-1` 局部层叠上下文；
- **全屏层级压制**：以 `fixed inset-0 z-50` 绝对覆盖整个屏幕视口，输入框、等待队列卡片、语音输入浮层及系统底栏均位于其下方，完全消除任何遮挡。

### ② 打开即时收起软键盘（`Lightbox.tsx`）
- 在 `src` 挂载生效的 `useEffect` 中，主动调用 `(document.activeElement as HTMLElement)?.blur?.()`；
- 用户点开任何图片瞬间，自动收起已弹出的系统软键盘，释放完整的屏幕可视区域。

### ③ 触屏双指自由缩放与回弹吸附（Pinch-to-zoom，`Lightbox.tsx`）
- 双指触碰（`e.touches.length === 2`）时无缝切入 `pinch` 模式；
- 以两指实时几何中点为锚点，按距离比例动态调整 `scale`（支持 1x ~ 4x 平滑放大，手势过程中允许 0.75 ~ 5.0 弹性超额）；
- 双指松手时，若 scale < 1.05 则平滑回弹复位至 1x；若处于放大态则自动计算并在可见边界内（`clampBounds`）平滑吸附回弹（220ms）。

### ④ 双击快速缩放与还原（Double-tap to zoom，`Lightbox.tsx`）
- 记录单指连续点击的时间差（< 280ms）与位移（< 24px），精准识别双击手势；
- **1x 状态下双击**：以点击屏幕坐标为锚点，迅速平滑放大至 **2.5x**（`DOUBLE_TAP_SCALE`），长截图核心细节一键放大；
- **放大状态下双击**：迅速平滑回弹复位至 1x 原始大小；
- 双击结束后自动抑制点击事件，防误触发关闭。

### ⑤ 放大态单指拖拽平移（Pan，`Lightbox.tsx`）
- 当图片处于放大态（`scale > 1.05`）时，单指触摸自动转为**平移手势（Pan）**；
- 用户可以自由上下左右推移长截图的任意部位（最底部、最顶部、两侧边缘）；
- 结合视口宽高与渲染尺寸动态计算平移极限值 `maxX` 与 `maxY`，边缘拖拽施加 0.35 柔和阻尼；
- 松手时若超出边界自动触发弹性回弹动画，确保画面始终留在视口内；移动超过 3px 自动抑制 container click 关闭。

### ⑥ 1x 状态保留单指下拉关闭与返回键拦截
- 在 1x 原始大小且单指触摸时，完全保持原有的下拉关闭（Pull-down to dismiss）手势与手感（位移跟手、阻尼缩放与背景渐隐，>80px 或快速下拉关闭）；
- 保留 Android 物理返回键/手势返回拦截（`useBackIntercept`），按返回键仅退出灯箱预览而不回退会话；
- 放大状态与下拉状态根据 `scale` 严格互斥，杜绝手势冲突。

### ⑦ 视口安全区（Safe Area）保护
- 关闭按钮（X）自适应顶部安全区：`top: max(14px, env(safe-area-inset-top, 14px))`，避开刘海屏与灵动岛；
- 1x 状态下图片最大高度预留 `maxHeight: calc(100% - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)`，确保即使不放大，长截图底部也不会被手机底部全面屏手势条遮挡。

---

## 3. 研发与设计规范沉淀

在根目录 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 55 条强制规范：
- **移动端全屏弹层 Portal 顶层提升与图片手势缩放规范（强制）**：全屏模态弹窗与图片查看器（如 `Lightbox`）必须通过 `createPortal(..., document.body)` 挂载至顶层，严禁就地内嵌于消息列表等带 `mask-image` / `transform` 的包含块中导致底部被输入框遮挡；移动端看图必须完整支持双指捏合缩放（Pinch 1x~4x）、双击放大至 2.5x / 还原、放大态单指平移（Pan）与打开即时收起软键盘，并在 1x 预留安全区保护。

---

## 4. 验证结果

1. **专项单元测试（`mobile/src/components/Lightbox.test.tsx`）**：
   - 运行 `npx vitest run Lightbox`，全部 9 项测试 100% PASS（126ms）；
   - 覆盖系统返回键拦截、主动点击关闭、单指下拉退出、轻微下拉回弹、水平滑动免误退、快速向下滑动退出、**双击放大至 2.5x 与再次双击还原至 1x**、**放大态单指平移且不触发下拉关闭**、**双指 Pinch 缩放**全场景。
2. **全项目双配置类型检查**：
   - 运行 `npm run typecheck`（Node + Web 双配置 + hooks-guard 195 文件全部 PASS）零错误。
3. **移动端生产构建**：
   - 运行 `npm run build:mobile`（`tsc` + `vite build`）生产打包全部顺利通过。
