# 4.98 跨端极简轻量滚动条体系（Subtle Scrollbars Parity）

- **双端通透轻量化滚动条**：将移动端与桌面端的滚动条全面升级为超细尺寸、半透明低对比度滑块与全圆角胶囊形态，大幅降低视觉存在感，杜绝粗实线抢夺内容焦点。
- **移动端极细 4px 定制**（`mobile/src/styles/index.css`）：
  - 根因：移动端此前完全缺失全局滚动条样式声明，移动端浏览器（Android Chrome / WebView / Safari）默认采用系统粗实线滚动条，深色背景下对比度生硬且占据显著宽度。
  - 优化：全局定制 `4px` 极细宽度，滑块默认采用 `color-mix(in srgb, var(--ink) 12%, transparent)` 极淡半透明色，两端全圆角 `border-radius: 9999px`，轨道完全透明；滑动与悬停时平滑提升可见度（hover 24% / active 36%）。
- **桌面端收窄 5px 与半透明融入**（`src/renderer/src/styles/index.css`）：
  - 将原先偏厚重的 `8px` 宽度收窄至 `5px` 纤细尺寸；
  - 滑块由原先不透明的实线色 `var(--line)` 改为半透明墨色 `color-mix(in srgb, var(--ink) 14%, transparent)`，在深浅模式下自然融入底色；悬停提升至 28%、拖拽提升至 42%；
  - 角标与轨道保持全透明 `background: transparent`。
- **CSS 现代双轨标准规范**：
  - 桌面与移动端同步支持现代标准 CSS 属性 `scrollbar-width: thin` 与 `scrollbar-color: color-mix(...) transparent`，配合 `::-webkit-scrollbar` 系列伪类，跨浏览器渲染表现高度一致。
- **静默滚动条与无滚动条跨端同步**：
  - `.scroll-quiet`：侧栏与面板等画布区域默认完全隐形（`scrollbar-color: transparent transparent`），仅在容器悬停时浮现淡雅滑块；
  - `.no-scrollbar`：输入框、横向标签栏等区域声明 `scrollbar-width: none` 与 `display: none`，保持手势滑动能力且永不露滚动条。
- **验证**：
  - `npm run typecheck`（node + web 双配置）零错误；
  - 移动端 `npm --prefix mobile run build` 生产构建零错误；
  - 全局 133 个测试套件（1270 个用例）全部 PASS。

> [← 返回总览](../index.md)
