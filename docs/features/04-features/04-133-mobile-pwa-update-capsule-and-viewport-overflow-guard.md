# 4.133 移动端 PWA 非侵入式版本更新与视口防沉底防溢出体系（非侵入式悬浮更新胶囊 · 禁用暴力静默强刷 · 失焦平滑安全重载 · 根视口 overflow:hidden 锁定 · 底部安全区自适应）

> 对应源码：`mobile/src/hooks/useAutoUpdate.ts`、`mobile/src/hooks/useAutoUpdate.test.tsx`、`mobile/src/App.tsx`、`mobile/src/styles/index.css`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/pages/SettingsPage.tsx`、`mobile/index.html`、`mobile/src/i18n/**`

---

## 1. 背景与问题诊断

用户在手机端（Android 手机 PWA / WebAPK 独立应用模式）使用 CyberSlots 移动端时，截取实机画面反馈严重交互与布局缺陷：「如果部署了移动端，正在使用的移动端pwa会自动刷新？自动刷新后输入框就跑到下面去了，要关闭pwa重新建才正常」（截图显示：输入框只露出上半部输入区域，底部的控制栏包括引擎图标、＋号、模型/思考深度选择器与发送按钮整体沉到了屏幕物理底边外约 40~50px，必须彻底杀掉 PWA 进程冷启动才能恢复正常）。

### 根因分析：
1. **自动更新检测粗暴直接调用 `window.location.reload()` 暴力强刷（交互设计缺陷）**：
   - 在 `mobile/src/hooks/useAutoUpdate.ts` 中，挂载 1 秒后、用户切回前台（>30s）以及每 10 分钟定时轮询会请求 `./version.json`；
   - 原设计在检测到 `buildAt` 不一致时，直接无条件执行 `window.location.reload()`；
   - 这不仅在用户正常阅读、打字或正在运行会话时造成严重打断与白屏突袭，而且极易在系统软键盘处于弹起或刚收起过渡态时发生强刷。
2. **Chromium WebAPK Standalone 模式下的 `dvh` / 软重载视口计算脱节**：
   - 冷启动时，Android 系统的 Activity 和 WindowManager 准确测定并传递给 Chromium 扣除了状态栏和底部全面屏手势导航栏（约 44px）后的真实可用工作区；
   - 但在 PWA 内部通过 JS 执行 `location.reload()` 软刷新时，Chromium WebAPK 视口重新计算产生了已知 WebKit/Chromium 缺陷：`100dvh` 错误地把底部全面屏手势横条的高度累加进了可用视口，导致页面实际高度超出手机真实屏幕可视区域约 44px。
3. **全局根容器缺失纵向溢出拦截（`overflow-y: hidden`）**：
   - `mobile/src/styles/index.css` 中 `html, body, #root` 仅配置了 `overflow-x: hidden`，纵向 `overflow-y` 是默认的 `visible`；
   - 且设置了 `min-height: 100dvh`，在软重载视口算大 44px 时，根容器被强行撑高并向屏幕下方无界溢出；
   - 底部输入框作为最底部的 `shrink-0` 容器直接被顶入物理屏幕外；加之全局声明了 `overscroll-behavior: none` 阻止 window 滚动，被顶出的输入框无法用手势向上拉回，表现为永久截断沉底。
4. **会话页输入框底部写死固定内边距缺少安全区缓冲**：
   - `SessionPage.tsx` 输入框容器底部仅设置了 `pb-1`（4px），未适配全面屏手势横条（`env(safe-area-inset-bottom)`），缺乏视觉与物理安全距离。
5. **内联脚本动态修改状态栏 meta 标签留有副作用隐患**：
   - `index.html` 首屏预载脚本在浅色模式下曾动态将 `apple-mobile-web-app-status-bar-style` 改为 `default`，在特定内核下会导致状态栏下推 59px 的 Chin Gap 缺陷。

属**功能设计遗漏与移动端视口架构防御收口**（自动更新必须由用户掌控、不得静默打断；PWA 根视口必须严格锁死溢出）。

---

## 2. 核心改动与落地架构

### ① 消除暴力静默强刷，改为非侵入式悬浮更新胶囊（`useAutoUpdate.ts` & `App.tsx`）
- **禁止自动 reload**：重构 `mobile/src/hooks/useAutoUpdate.ts`，检测到新版本时仅更新模块级共享状态 `hasUpdate: true`，严禁直接调用 `window.location.reload()`；
- **顶部非侵入式提示胶囊**：在 `App.tsx` 页面顶部以 `fixed inset-x-0 top-3 z-50` 悬浮轻量提示条：金色脉冲小圆点 + `发现新版本` 文本 + `立即更新` 按钮与 `稍后 (✕)` 按钮；
- **用户掌控更新时机**：打字中、会话进行中用户不受任何干扰，阅读完或发完消息后可随手点击胶囊更新，或点击关闭暂缓。

### ② 软键盘失焦与平滑重载安全屏障（`applyUpdate`）
- 封装专用的 `applyUpdate()` 安全更新函数；
- 重载前先执行 `document.activeElement?.blur()` 主动收回系统软键盘与光标焦点；
- 预留 80ms 布局平复过渡期（让 Chromium / WebKit 视口恢复完整全高）后再调用 `window.location.reload()`，彻底杜绝带键盘状态重载引起的视口冻结与尺寸失真。

### ③ 全局视口容器锁定与溢出阻断（`index.css`）
- 将 `mobile/src/styles/index.css` 的 `html, body, #root` 改写为：
  ```css
  html,
  body,
  #root {
    height: 100%;
    max-height: 100%;
    margin: 0;
    padding: 0;
    border: none;
    outline: none;
    overflow: hidden; /* 彻底阻断根容器纵向溢出与外层滚动，内容区由各子视图内部独立滚动 */
    background: var(--bg);
    background-color: var(--bg);
    -webkit-tap-highlight-color: transparent;
  }
  ```
- 移除 `min-height: 100dvh` 对根节点的强制撑高，根除 Chromium WebAPK 软重载时把导航栏多算进高度导致的向下溢出。

### ④ 路由容器百分比高度链路闭环与安全区自适应（`App.tsx` & `SessionPage.tsx`）
- **路由容器加高**：在 `App.tsx` 路由容器挂载 `min-h-0 flex-1 h-full`，保证子路由 `SessionPage` 的 `h-full` 继承链条在软重载首帧拥有确定的基准高度；
- **底部自适应安全区**：将 `SessionPage.tsx` 输入框容器底部改为 `paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))'`，底栏在全面屏手势横条上方预留自适应呼吸感，模型选择器与发送按钮始终处于舒适可视区域。

### ⑤ 清除动态 meta 改写副作用（`index.html`）
- 移除 `index.html` 首屏预载脚本动态改写 `apple-mobile-web-app-status-bar-style` 的遗留代码，保持标准静态全屏配置。

---

## 3. 研发规范沉淀

在 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 56 条：
> **移动端 PWA 非侵入式更新与视口溢出防沉底规范（强制）**：移动端 PWA 严禁在检测到新版本构建戳时强行调用 `window.location.reload()` 粗暴重载正在运行的界面（会导致用户打字、阅读消息或对话在途时被打断，并在软键盘弹起态重载引发 WebKit/Chromium 视口错位冻结）；必须采用非侵入式悬浮更新胶囊（「发现新版本 · 立即更新」）交由用户自主掌控更新时机；主动触发更新重载前必须前置 `document.activeElement?.blur()` 失焦收起软键盘并预留布局平复期；顶层根容器（`html, body, #root`）必须声明严格的 `height: 100%; max-height: 100%; overflow: hidden`，严禁 `overflow-y` 默认 visible 或使用 `min-height: 100dvh` 导致 Standalone 模式下软重载因系统导航条/手势横条计算偏差产生纵向不可逆溢出与底部输入框沉底截断；会话页输入框容器底部必须挂载 `paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))'` 确保在全面屏手势横条上方保持舒适安全呼吸感。

---

## 4. 验证情况

1. **类型检查**：
   - 运行 `npm run typecheck`（Node + Web 双配置 + `hooks-guard` 守卫 197 个文件），零错误通过。
2. **移动端生产构建**：
   - 运行 `npm run build:mobile`（`node scripts/gen-icons.mjs` + `tsc --noEmit -p tsconfig.json` + `vite build`），高清图标与打包全部顺利生成。
3. **单元测试与全量回归**：
   - 新增 `mobile/src/hooks/useAutoUpdate.test.tsx` 专项测试（验证检测到新版本时仅更新状态为 `hasUpdate: true`、绝不调用 `location.reload`；调用 `applyUpdate` 触发失焦与平滑重载；调用 `dismissUpdate` 正确隐藏提示，2/2 PASS）；
   - 运行 `npx vitest run mobile`，全量 56 个移动端测试套件共 225 个测试用例全部 100% 通过。
