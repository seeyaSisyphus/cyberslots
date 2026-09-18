# 4.244 移动端边到边沉浸式软键盘接管与动效同频体系（VirtualKeyboard API 主动接管 · 边到边安全区自适应介入 · 单例引用计数退订 · 热路径防重排与 env 兜底 · data-kb-takeover 动效同频消除追赶 · 契约 191）

## 1. 业务背景与用户诉求

在 CyberSlots 移动端（PWA / Web 远程控制客户端）中，会话输入区（Composer）及底部各类二级贴底抽屉（模型与深度选择、文件树、工作区管理等）均处于视口最下端。用户点按输入框或长文编辑区呼出系统软键盘（IME）时，界面必须实时平滑垫高，将输入框与近期消息卡片稳固托举在输入法之上。

随着 Android 现代内核与 WebAPK 对沉浸式边到边（Edge-to-Edge）特性的推进（例如启用 `chrome://flags/#web-app-short-edges-cutout-mode` 或系统开启短边切口延伸），输入法动态避让面临两项新挑战：
1. **沉浸式内核避让致盲（输入框被遮挡）**：在边到边模式下，页面视口延伸至系统状态栏与底部手势条之下。部分 Chromium 版本在键盘弹起时**既不压缩布局视口（ICB/body 盒高度不变），也不压缩可视视口（`visualViewport.height` 恒等于窗口高度且无 offsetTop 平移）**。既有基于真实盒底与 visualViewport 的差值公式计算结果恒为 0，导致输入卡片完全被软键盘遮挡，用户无法看见输入内容；
2. **动效延迟与逐帧拉扯（弹出不够丝滑）**：在接入底层键盘几何监听后，用户实测反馈"没有之前弹出丝滑呢"。排查发现存在两处性能与动效冲突：
   - **高频热路径强制样式重排（Layout Thrashing）**：输入法滑入动画期间内核按帧（60/120Hz）高频派发 `geometrychange` 事件，若在事件回调中调用 `getComputedStyle` 探测 CSS 环境变量，会触发主线程强制 style/layout flush，引发肉眼可见的卡顿；
   - **自研 CSS 缓动与输入法原生动画互相追赶**：垫高容器挂载有 160ms `cubic-bezier` 的平滑过渡，而系统输入法内核本身已具备物理弹簧或贝塞尔动画并逐帧上报高度，前端再次叠加缓动导致垫高响应滞后，产生明显的滞后拉扯与橡皮筋感。

---

## 2. 根因剖析与功能设计遗漏

经审计 `mobile/src/hooks/useKeyboardInset.ts` 与 `mobile/src/components/KeyboardInsetSpacer.tsx`，确认上述缺陷属于**移动端软键盘动态避让体系在沉浸式边到边视口与逐帧动画协同上的功能设计遗漏与交互体验收口**：

### 2.1 缺乏针对边到边无收缩内核的主动接管机制
现代 Chromium 规范针对 Edge-to-Edge 场景提供了 `VirtualKeyboard API`。当页面处于沉浸模式且默认视口不收缩时，浏览器默认假定 Web 应用通过悬浮模式自行处理键盘覆盖；若未声明 `navigator.virtualKeyboard.overlaysContent = true`，系统便不会按帧广播精确的键盘包围盒，导致传统 Viewport 监听完全致盲。

### 2.2 全局接管可能破坏普通模式的原生避让
若不设前置门禁全局启用 `overlaysContent = true`，在普通视口模式（非 Edge-to-Edge）下，Chromium 原本正常运行的 `interactive-widget=resizes-content` 原生布局收缩机制会被强行关闭并退化为全覆盖模式，产生反向破坏。

### 2.3 缺乏接管模式下的动效同频熔断机制
在传统差值测算模式下，视口尺寸跳变通常为单次离散事件，垫高容器需要 160ms 缓动来模拟平滑感；而在 VirtualKeyboard API 模式下，几何高度是**逐帧连续推送**的真值，必须即时 1:1 跟随，原有的 CSS transition 反而成了动画协同的阻碍。

---

## 3. 核心落地细节

针对上述问题，在移动端输入法避让体系中实施了深度重塑，形成「三路立体信号 + 自适应接管 + 热路径防重排 + 动效逐帧同频」的完整闭环：

### 3.1 三路立体避让信号模型（`useKeyboardInset.ts`）
`useKeyboardInset` 统一归集三路独立物理信号，取最大有效值输出：
1. **Android 原生收缩路**：基于 `interactive-widget=resizes-content`，键盘弹出时布局视口（ICB/body 盒）真实收缩，差值恒为 0，零补偿；
2. **iOS / 可视视口缩放路**：基于 `visualViewport` 与 `body.getBoundingClientRect().bottom` 差值测算，精确扣除 `offsetTop` 滚动量；
3. **Edge-to-Edge 接管路**：基于 `navigator.virtualKeyboard` API，主动接管并监听 `geometrychange` 捕获真实键盘高度。

### 3.2 边到边安全区自适应门禁与单例订阅（`subscribeVirtualKeyboard`）
- **精确门禁**：通过 `statusBarOverlayInset() > 0`（即 `env(safe-area-inset-top) > 0`）精准识别当前是否处于真正的边到边沉浸式窗口；无安全区时绝不介入接管，将控制权 100% 保留给 Chrome 原生 `resizes-content`，实现零回归；
- **单例引用计数**：主会话输入区（SessionPage）、各级二级贴底抽屉（Sheet/FolderBrowser/WorkspaceSheet）及全屏覆盖层共用单一订阅单例（`vkListeners` Set）；首个订阅者挂载时执行 `vk.overlaysContent = true` 并监听 `geometrychange`，末位订阅者卸载时安全复原 `vk.overlaysContent = false` 并清空状态。

### 3.3 热路径零重排与环境变量双向兜底
消除 `geometrychange` 高频回调中的性能开销：
```ts
function readVirtualKeyboardHeight(vk: VirtualKeyboardLike): number {
  const height = vk.boundingRect ? vk.boundingRect.height : 0;
  if (!Number.isFinite(height)) return readKeyboardInsetEnv();
  const rounded = Math.max(0, Math.round(height));
  // 键盘几何按帧推送，热路径严禁频繁执行 getComputedStyle 探测：
  // 仅在内核将键盘报成 0 时，才以 env(keyboard-inset-height) 兜底校正
  return rounded > 0 ? rounded : readKeyboardInsetEnv();
}
```
通过将 `readKeyboardInsetEnv` 收缩至边界帧兜底，彻底消除了每帧强制样式重排，动画帧率恢复至设备满帧。

### 3.4 动效同频机制与 CSS 缓动动态熔断（`data-kb-takeover`）
为实现垫高与系统 IME 动画绝对同频：
1. **HTML 属性状态标记**：`subscribeVirtualKeyboard` 接管成功时，向根节点打上属性标记：
   ```ts
   document.documentElement.dataset.kbTakeover = '1';
   ```
   退订归还时自动 `delete document.documentElement.dataset.kbTakeover;`；
2. **CSS 缓动动态熔断（`mobile/src/styles/index.css`）**：
   ```css
   /* edge-to-edge 接管模式下：内核按帧推送键盘几何，垫高必须直接跟随
      严禁叠加自身的缓动过渡，避免与 IME 原生动画互相追赶产生迟滞感 */
   html[data-kb-takeover='1'] .keyboard-inset-in,
   html[data-kb-takeover='1'] .keyboard-inset-out {
     transition: none;
   }
   ```
在接管模式下，`KeyboardInsetSpacer` 的高度随输入法抬升逐帧绝对贴合，彻底消除了追赶与弹性回弹错觉。

---

## 4. 关键改动文件清单

- `mobile/src/hooks/useKeyboardInset.ts`：实现 VirtualKeyboard API 接管状态机、安全区自适应门禁、单例引用计数管理、热路径防重排优化以及 `document.documentElement.dataset.kbTakeover` 标记注入与清理；
- `mobile/src/components/KeyboardInsetSpacer.tsx`：配合 CSS 接管标记，无缝保持纯 class 写法，在非接管模式维持 160ms 柔和过渡、接管模式由 CSS 自动切入逐帧无缓动跟随；
- `mobile/src/styles/index.css`：新增 `html[data-kb-takeover='1']` 下 `.keyboard-inset-in` 与 `.keyboard-inset-out` 的 `transition: none` 覆盖规则；
- `mobile/src/components/KeyboardInsetSpacer.vk.test.tsx`：新增 VirtualKeyboard 避让机制专用测试套件，全面覆盖边到边接管开启、`data-kb-takeover` 标记注入、几何垫高同步、卸载归还控制权与非沉浸模式零接管；
- `AGENTS.md`：沉淀第 191 条强制契约「移动端边到边沉浸式软键盘接管与动效同频契约（强制）」。

---

## 5. 验证结果

1. **单元测试与回归验证**：
   - 运行 `npx vitest run src/components/KeyboardInsetSpacer.vk.test.tsx src/components/KeyboardInsetSpacer.test.tsx`：
     - `KeyboardInsetSpacer.vk.test.tsx` 3 项测试全部通过（edge-to-edge 接管与垫高、卸载归还控制权、普通模式不接管）；
     - `KeyboardInsetSpacer.test.tsx` 7 项测试全部通过（标准收缩 0 补偿、悬浮差值补偿、盲区内核 700ms 兜底、失焦即刻归零等）；
     - 键盘避让测试套件 10/10 PASS。
2. **移动端全量测试套件保障**：
   - 运行 `npx vitest run`：移动端全量 116 个测试文件、507 项单元测试 100% 绿灯通过；
   - 运行 `npx tsc --noEmit -p tsconfig.json`：TypeScript 类型检查 0 错误。
3. **全端全量构建与部署对账**：
   - 运行 `npm run deploy:all`，完成本地局域网免重启热生效与香港云端 VPS 原子部署；
   - 生产线上 bundle 核验通过，确认线上 CSS 包含 `data-kb-takeover` 规则，线上 JS 包含 `overlaysContent`、`geometrychange` 与 `env(keyboard-inset-height)` 探针。
4. **真机体验测试**：
   - 在开启 `chrome://flags/#web-app-short-edges-cutout-mode` 的 Android 沉浸式独立 PWA 窗口中实测，点按输入框时键盘与输入条紧密咬合、逐帧贴合上滑，输入框始终清晰暴露在键盘顶端；收起键盘时同步贴底，彻底消除迟滞与卡顿。
