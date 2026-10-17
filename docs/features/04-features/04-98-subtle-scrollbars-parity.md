# 4.98 跨端极简轻量滚动条体系（Subtle Scrollbars Parity）

- **双端通透轻量化滚动条**：将移动端与桌面端的滚动条全面升级为超细尺寸、半透明低对比度滑块与全圆角胶囊形态，大幅降低视觉存在感，消除系统原生粗实线对界面的视觉分割与压迫感，使用户视线完全聚焦于对话与代码内容。
- **根除 Windows 原生控件退化隐患（功能设计遗漏收口，Commit `bb468a7`）**：
  - **退化根因**：此前样式为了所谓“现代 CSS 双轨标准”，声明了 W3C 标准属性 `scrollbar-width: thin;` 与 `scrollbar-color: ...;`。然而在 Windows 平台上的 Chromium（Chrome / Electron）底层 Blink 渲染引擎中，一旦元素匹配到 `scrollbar-color` 或非 none 的 `scrollbar-width`，Chromium 会强制停用 `::-webkit-scrollbar` 自定义绘制引擎，退化为 Windows 操作系统原生滚动条控件。原生控件宽度粗（约 12~17px）、上下两端带小三角形箭头按钮、四角为生硬的 90° 矩形直角，且原生控件完全不支持 `border-radius: 9999px`，导致自绘胶囊圆角声明彻底失效。
  - **彻底废除原生退化属性**：彻底剥离桌面端（`src/renderer/src/styles/index.css`）与移动端（`mobile/src/styles/index.css`）全局样式、`.scroll-quiet` 静默滚动条以及 Markdown 表格、KaTeX 数学公式容器中的 `scrollbar-width: thin` 与 `scrollbar-color: ...` 属性，仅在 `.no-scrollbar` 保留 `scrollbar-width: none` 用于静默隐藏；全面交由 WebKit 自绘引擎接管全量滚动容器渲染。
- **桌面端与移动端统一 4px 极细纯视觉尺寸**：
  - 双端全局将滚动条宽高统一定死为 **`4px`**（`width: 4px; height: 4px;`），用户将滚动条定位为当前浏览进度的纯视觉位置指示器而非拖拽手柄，极低存在感，杜绝粗边遮挡正文与代码边缘；
  - 轨道（`::-webkit-scrollbar-track`）与角落（`::-webkit-scrollbar-corner`）保持完全透明（`background: transparent`）；
  - 滑块采用低不透明度半透明墨色：桌面端默认 `color-mix(in srgb, var(--ink) 14%, transparent)`，悬停 28%、拖拽 42%；移动端默认 `12%`，悬停 24%、拖拽 36%，在深浅主题底色下自然通透融入。
- **胶囊全圆角（`border-radius: 9999px`）与显式隐藏上下箭头按钮**：
  - 在纯 WebKit 自绘管线下，滑块挂载的 `border-radius: 9999px` 100% 真实生效，滑块两端呈现平滑抗锯齿半圆弧度（胶囊形态），彻底杜绝生硬直角；
  - 显式声明 `::-webkit-scrollbar-button, *::-webkit-scrollbar-button { display: none; width: 0; height: 0; }`，从渲染层彻底剔除原生上下/左右小箭头按钮。
- **静默滚动条与无滚动条跨端同步**：
  - `.scroll-quiet`：侧栏与面板等画布区域移除 `scrollbar-color` 后，改由 WebKit 伪类自绘实现平淡隐形（默认透明，仅在容器悬停时淡显滑块）；
  - `.no-scrollbar`：输入框、横向标签栏等区域保持 `scrollbar-width: none` 与 `::-webkit-scrollbar { display: none; }` 双重保障，保留手势与滚轮平滑滚动能力且视觉零滚动条。
- **研发与设计规范沉淀（`AGENTS.md`）**：
  - 在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 9 条中沉淀「极简轻量通透滚动条（强制）」契约，明确约束严禁在需自绘样式的容器上挂载 `scrollbar-width: thin` 或 `scrollbar-color`。
- **离屏探针渲染与全量工程验证**：
  - 编写 Electron 离屏渲染脚本加载打包后的生产 CSS（`out/renderer/assets/*.css`），对浅色/深色/代码块等多场景滚动条进行离屏渲染与像素矩阵切片量化分析，实测确认滑块宽度严格为 4px、端点半圆抗锯齿平滑过渡、零直角、零小箭头；
  - `npm run typecheck`（Node + Web 双配置 + 213 个文件 hooks-guard 静态守卫）零错误通过；
  - 移动端 `npx tsc --noEmit -p mobile/tsconfig.json` 类型检查零错误；
  - 前端 53 个测试套件（337 个单元测试）全部 PASS。

- **跨文档边界滚动条同源（2026-09-17，功能设计遗漏补齐）**：
  - **根因**：主窗的 `::-webkit-scrollbar` 规则只作用于渲染层文档，**不跨文档边界继承** —— HTML 预览沙箱（桌面 `cs-preview://` 响应头 CSP 文档 / 手机 `srcdoc`）与内置浏览器打开的本地 `.html` 各自渲染 Chromium 默认粗边滚动条，与主程序视觉割裂（用户实拍反馈）。
  - **唯一真源 `src/shared/appScrollbar.ts`**：输出与主程序同形的规则（`width/height: 4px`、track / track-piece / corner 走 `var(--cs-scrollbar-track, transparent)`（缺省透明）、button `display:none`、thumb `color-mix(in srgb, ink 14%|28%|42%, transparent)` + `border-radius: 9999px`），**红线：严禁输出 `scrollbar-width` / `scrollbar-color`**（Windows 上会让 Chromium 退回系统原生粗边滚动条）；滑块墨色由 `SCROLLBAR_INK_PROBE` 按页面画布明度自适应（html 背景 → body 背景 → `color-scheme` 推定三级判定，暗底亮墨 `#cecdc3` / 亮底暗墨 `#37352f`，探不到回落 `currentColor`），避免深色主题里打开白底页面滑块整条隐形。**轨道（2026-09-20 演进）**：新增 `SCROLLBAR_TRACK_PROBE` 实测页面画布色（html 背景 → body 背景，透明 / 解析不了按「没有」算），预览侧 runtime 把颜色写进 `--cs-scrollbar-track` 让轨道铺满滚动条槽区 —— 槽区是宿主底色（预览 iframe 白底）唯一露出来的地方，深色文档右侧不再挂一条 4px 白竖条；探不到画布色时保持透明（此时页面观感本就等于宿主底色）。
  - **预览侧注入（`src/shared/htmlPreview.ts`）**：预览文档注入真源 `<style>`，并由 runtime 探针把墨色与画布色分别写进 `--cs-scrollbar-ink` / `--cs-scrollbar-track`；注入点位于**作者样式之前**，作者自写的滚动条规则仍然优先（保真预览不被覆盖）；fragment 脚手架与 document 注入共用同一份。
  - **内置浏览器侧注入（`WebBrowserService.applyLocalFileScrollbar`）**：仅对 `file:` 文档在 `dom-ready` 逐文档 `insertCSS(appScrollbarCss(ink), { cssOrigin: 'user' })`（user normal 级低于 author → 作者样式优先），http(s) 站点一律不注入；注入失败只记 `web.scrollbar` warn，不阻断导航。
  - **测试**：`src/shared/appScrollbar.test.ts` 17 例（形状 / 三态透明度阶梯 / 禁用标准属性 / 墨色白名单防注入 / 明度探测判定顺序 / 画布色轨道探针 / file: 闸门），`src/shared/htmlPreview.test.ts` 增加 3 例断言注入存在（含画布色轨道探针）且作者样式在后。

- **移动端首页主列表容器隐藏滚动条与对称留白补偿（2026-10-17，功能设计遗漏补齐 · 契约 96 修订）**：
  - **用户诉求**：「移动端首页就能滚动，但隐藏滚动条」。
  - **根因**：首页内容列表容器（`mobile/src/pages/HomePage.tsx`）此前只按契约 96 挂 `.scrollbar-stable` + `[scrollbar-gutter:stable]`，未按契约 357 为触屏口径显式选边 —— 触屏无 hover，全局桌面口径的 4px 滑块在该容器上**常驻显形**（离屏 Chromium 实测：右边缘 4px 列 732 个非白像素、滑块色 `rgb(226,227,229)`、滚动条占位 4px）。
  - **改法**：容器 class 改为 `.no-scrollbar` + `pl-4 pr-4`（手势与惯性滚动完整保留）。关键点：`scrollbar-width: none` 会让 `scrollbar-gutter: stable` 槽位**归零**（实测占位 0px），因此原先由「`pr-3` 12px + 4px 槽位」凑出的右侧 16px 呼吸必须改由 `pr-4` 独立承担 —— 左右各 16px、卡片内容盒 358px 与改前逐像素一致，且宽度恒定无抖动（契约 96 的防抖目标由「没有滚动条」本身兑现）。
  - **验证**：Electron 离屏探针四栏 A/B/C/D 对照（改前 732 滑块像素 → 改后 0；占位 4px → 0；卡片宽 358.0px 不变；`scrollTop` 可写、`scrollHeight > clientHeight` 保留滚动能力）；`mobile/src/pages/HomePage.tab.test.tsx` 锚点用例改判据（`no-scrollbar` + `pl-4/pr-4` 在场、`scrollbar-stable` 缺席），契约 203 能红自检通过；`npx vitest run mobile/src/pages/HomePage` 14 套件 88 例全绿，`npm run typecheck` 三配置 + 全部静态守卫通过。**待用户实测**：手机端首页滚动正常且右侧无 4px 灰条。

> [← 返回总览](../index.md)
