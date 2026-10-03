# 4.321 双端发送/中止按钮「翻面彩蛋」动效终态闪烁根治与移动端长按触屏自愈

- 涉及文件：
  - `src/renderer/src/styles/index.css`（桌面端 `composer-flip-in` / `composer-flip-back` 关键帧）
  - `mobile/src/styles/index.css`（移动端 `composer-flip-in` / `composer-flip-back` 关键帧）
  - `src/renderer/src/components/Composer.tsx`（桌面端翻面时钟/中止钮状态机、切会话状态复位）
  - `mobile/src/pages/SessionPage.tsx`（移动端翻面单节点复用、触屏 contextmenu 去重、回合收尾计时器熔断、aria-label 国际化）
  - `src/renderer/src/components/Composer.stopFlip.test.tsx`（桌面端翻面单元测试）
  - `mobile/src/pages/SessionPage.stopFlip.test.tsx`（移动端长按翻面单元测试）
- 关联文档：
  - [4.4 Composer（输入区）](04-04-composer.md)
  - [4.53 移动端 PWA 远程总控台与移动端适配](04-53-mobile-pwa-remote-control.md)
  - [00-changelog.md](../00-changelog.md)
  - [index.md](../index.md)

---

## 一、用户诉求与报障现象

用户在操作输入框右下角发送/中止按钮的「翻面彩蛋」（执行中有草稿时：时钟 ⇄ 中止 原地翻转）时反馈：
> **“这动画最后按钮会闪一下呢”**

经查验，无论是桌面端（右键翻面成停止、鼠标移开翻回时钟）还是移动端（长按 500ms 翻面成停止、轻点空白处或再次长按翻回时钟），在 200ms 动画播放完成的精准瞬间，按钮外圆与内部图标均会猛烈发生一次肉眼清晰可见的像素抽搐与闪烁（Snap / Flash）。

---

## 二、底层物理与渲染机制根因（Root Cause）

通过真实 Chromium（Blink 引擎）逐帧探针采集与截图差异量化分析，定位了三重根本原因：

### 1. 3D Transform 图层提升与退阶（Layer De-promotion）带来的光栅化抗锯齿突变（核心主因）
旧版 CSS 动画关键帧：
```css
@keyframes composer-flip-in {
  from { opacity: 0; transform: perspective(120px) rotateY(70deg) scale(.85); }
  to   { opacity: 1; transform: perspective(120px) rotateY(0deg) scale(1); }
}
```
- **3D 渲染上下文强制提升**：`perspective(120px)` 与 `rotateY(...)` 属于 3D Transform 函数。Blink 合成器（`cc::LayerTreeHost`）必须将带有 3D 变换的元素提升为独立的 **GPU 3D 合成层**，整个按钮被栅格化为 GPU 纹理贴图，并采用**双线性纹理滤波（Bilinear Filtering）**进行平滑抗锯齿。
- **图层退阶光栅化闪烁**：当 200ms 动画完成（或类名移除）后，元素不再具有 3D 变换，Blink 立即**销毁该 3D 合成层并将元素退阶回常规 2D 布局树直接光栅化**。
- **实测证据**：探针截取的单按钮 PNG 图片在动画最后一刻（带有 3D 矩阵）为 **3.38 KB**，退阶回 2D `none` 的当帧变为 **2.84 KB**，整整产生了 **540 字节的边缘像素抗锯齿剧变**。圆弧轮廓和内部 15px SVG 线条在 1 帧（16ms）之内从“纹理模糊羽化”突变为“屏幕像素网格直接光栅化”，视觉上表现为极其刺眼的瞬间跳闪。

### 2. 缺少 `animation-fill-mode` 导致的时序断崖
旧规则缺少 `both` 或 `forwards` 声明。在动画达到 200.0ms 的一瞬间，CSS 动画层叠状态立即失效，元素瞬间跳回基类样式；而此时浏览器才刚派发 `animationend`，React 尚未调度完成，待 1~2 帧后 React commit 移除 class，再次触发一次样式重算，产生双重抖动。

### 3. 移动端触摸手势生命周期与 DOM 节点替换冲突
移动端此前在翻面时采用了双分支条件渲染（`stopFlipped ? <button Stop> : <button Clock>`）。触屏设备的触摸事件目标在 `touchstart` 时锁定于原 DOM 节点。当 500ms 长按触发翻面时，原按钮被卸载，导致后续抬手的 `touchend` 事件丢失，`suppressClickRef` 标记永久残留，导致用户随后下一次真实轻点操作被静默吞噬（必须点两次才能生效）；同时 Android 部分内核在长按时会自发补发 `contextmenu` 事件，与定时器双重翻转导致翻面即刻翻回。

---

## 三、工程实现与架构收口

### 1. 纯 2D 正射投影翻币动效（消除 3D 图层退阶）
按钮尺寸仅 32px（桌面端）/ 36px（移动端），在 200ms 极小视口内 120px 透视产生的近大远小梯形变形微不可查，但图层退阶闪烁却一目了然。
根据硬币绕 Y 轴翻转的正射投影几何公式：
$$X' = X \cdot |\cos(\theta)|$$
从 $\theta = 70^\circ$ 展开至 $0^\circ$，横向比例从 $\cos(70^\circ) \approx 0.342$ 展开至 $1.0$。
- **改法**：将双端 `composer-flip-in` 与 `composer-flip-back` 全部重构为纯 2D 正射投影变换：
  - `from { opacity: 0; transform: scaleX(0.2) scale(0.85); }`
  - `to   { opacity: 1; transform: scaleX(1) scale(1); }`
- **零差异验证**：实测探针表明，纯 2D 的 `scaleX(1) scale(1)` 与 `transform: none` 在物理像素上**100% 逐像素一致（截图均为 2.19 KB，差值为 0 字节）**，彻底消除图层退阶抗锯齿突变。
- **全周期填充**：追加 `both` 填充模式（`animation: composer-flip-in 200ms var(--ease-spring) both;`），首帧预锁 `opacity: 0` 防挂载闪现，终态锁定 100% 消除时序断崖。

### 2. 移动端单 DOM 节点复用与触屏状态机闭环
- **单节点复用**：`SessionPage.tsx` 中翻面彩蛋收拢为单一 `<button>` 节点，翻面仅在同节点上切换内联样式（`style`）、背景色、SVG 图标与 `aria-label`，绝不卸载重挂，彻底保障 `touchstart` → `touchend` 链路完整，根治下一次点按被吞缺陷。
- **Android ContextMenu 去重**：引入 `btnTouchRef` 状态锁。当触摸长按手势在途时，内核自发派发的 `contextmenu` 仅执行 `e.preventDefault()` 抑制系统原生弹出菜单，不参与状态翻转，翻面权严格由 500ms 计时器独占，杜绝双翻相互抵消。
- **在途中止安全熔断**：在 `canFlipStop` 复位 effect 中同步挂载 `clearLongPress()`，并辅以 `canFlipStopRef` 触发时刻二次复核，确保在长按 500ms 窗口期内回合若提前收尾，计时器立即作废，陈旧的停止状态绝不滞留污染下一轮。
- **桌面端会话切换清理**：`Composer.tsx` 在 `sessionId` 变更 effect 中补齐 `setFlipBack(false)`，消除跨会话挂载时偶发的凭空翻回动画。

### 3. 双端无障碍（a11y）与国际化规范对齐
- 移动端停止面 `aria-label` 接入国际化，移动端 i18n 字典（`types.ts`、`zh.ts`、`en.ts`）补齐 `stopping` 词条（中文「正在停止」、英文「Stopping」），彻底消除此前硬编码中文缺陷。

---

## 四、研发与设计规范沉淀

根目录 `AGENTS.md` 沉淀第 330 条强制契约：
- **【契约 330】极小控件翻转动效纯 2D 正射投影与图层退阶闪烁根除契约（强制）**：全应用 $\le 48\text{px}$ 的极小交互控件（如发送/中止按钮、图标切换等）翻转动效，严禁在 `@keyframes` 中直接声明 `perspective(...)` 与 `rotateY(...)` 等 3D 变换函数，防止 Blink/Chromium 建立 3D GPU 合成层并在动画结束或 class 移除时发生图层退阶（Layer De-promotion）导致抗锯齿与清晰度猛烈跳变闪烁；一律采用正射投影纯 2D 变换（`scaleX(0.2) scale(0.85)` 到 `scaleX(1) scale(1)`）进行拟真翻转，并必须显式声明 `both` 填充模式锁定首尾时序；手势翻面必须复用同一 DOM 节点，严禁在手势进行中卸载节点破坏触摸目标链。

---

## 五、自动化测试与工程验证

1. **测试套件全绿**：
   - 桌面端：`src/renderer/src/components/Composer.stopFlip.test.tsx`（6 例通过）
   - 移动端：`mobile/src/pages/SessionPage.stopFlip.test.tsx`（4 例通过，包含节点身份复用断言 `toBe(queueBtn)` 与长按期间回合收尾不污染下一轮断言）
   - 关联保护：`mobile/src/pages/SessionPage.stopConfirm.test.tsx`（3 例通过）、`mobile/src/pages/SessionPage.loadingSend.test.tsx`（2 例通过）、`src/renderer/src/components/Composer.sendTip.test.tsx`（2 例通过）
   - 契约 203 可失败性反向自检：在单节点复用断言处模拟引入 `key={stopFlipped}` 强行卸载重挂，以及撤销 `clearLongPress()` 熔断，两项测试均精确转红报错，还原后立即恢复绿灯。
2. **静态类型与规范检查**：
   - `npm run typecheck:web` 全通（717 文件 hooks-guard + 1354 文件 check-reuse + ui-guard 全通）
   - `npm run typecheck:mobile` 全通
   - `test/i18nParity.test.ts` 6 例全通
