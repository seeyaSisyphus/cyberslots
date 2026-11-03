# 4.217 聊天 HTML 代码块沙箱实时预览与全屏放大查看（双端双载体同策 · 文档/片段/非 HTML 三态分类 · 流式期作者脚本禁执行 · 手势画布与交互双模 · 长文档顶边对齐与原生滚动收口）

> 对应源码：`src/shared/htmlPreview.ts`、`src/shared/zoomPan.ts`、`src/shared/appScrollbar.ts`、`src/main/preview/PreviewProtocol.ts`、`src/main/index.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`src/shared/ipc.ts`、`src/renderer/index.html`、`src/renderer/src/components/MdHtmlPreview.tsx`、`src/renderer/src/components/HtmlPreviewZoom.tsx`、`src/renderer/src/components/MdCodeBlock.tsx`、`src/renderer/src/mdFence.tsx`、`src/renderer/src/styles/index.css`、`mobile/src/components/MdHtmlPreview.tsx`、`mobile/src/components/HtmlPreviewZoom.tsx`、`mobile/src/components/htmlPreviewSandbox.ts`、`mobile/src/components/MdCodeBlock.tsx`、`src/main/config/settings.ts`、`src/main/remote/settingsProjection.ts`、`src/main/remote/rpcHandler.ts`、`src/renderer/src/components/SettingsView.tsx`、`mobile/src/pages/SettingsPage.tsx`
>
> 对应测试：`src/shared/htmlPreview.test.ts`（36，含应用滚动条注入回归）、`src/shared/zoomPan.test.ts`（38）、`src/main/preview/PreviewProtocol.test.ts`（21）、`src/renderer/src/components/MdHtmlPreview.test.tsx`（19）、`src/renderer/src/components/HtmlPreviewZoom.test.tsx`（19）、`mobile/src/components/MdHtmlPreview.test.tsx`（16）、`mobile/src/components/HtmlPreviewZoom.test.tsx`（19）、`src/main/remote/settingsProjection.test.ts`（12）、`src/main/remote/rpcHandler.settingsPatch.test.ts`（4）

---

## 1. 背景与诉求

模型在会话正文里输出 ```html 围栏是高频场景（讲解页、可视化、原型页、infographic），此前两端一律按普通代码块渲染：用户要看效果只能整段复制到浏览器，手机上尤其中断阅读流。诉求为「**两端都能把 HTML 代码块直接渲染成真实页面**」，且必须明确区分「完整可渲染的 HTML 文件」与「HTML 代码片段」，同时不引入任何脚本执行 / 数据越权的安全风险。后续追加诉求：「点击放大成更大弹窗查看、可拖动、可双指缩放（桌面/手机都要）」。

落地后按用户实测反馈又收口两条交互（属**功能设计遗漏与补齐**，非纯代码缺陷）：

1. **放大弹窗刚打开不能滚动** —— 默认「交互模式」下 iframe 仍被撑成整篇文档高度，帧内没有可滚动区、舞台又不接管手势，长文档完全滚不动；
2. **没有定位到长 HTML 的顶部** —— 初始画布位姿是垂直居中，长文档一打开就停在中段。

---

## 2. 分类判定设计（`src/shared/htmlPreview.ts` · 两端单一真源）

**判定三态**（`classifyHtmlFence(raw, lang, streaming)`）：

| 输入 | 判定 | 行为 |
|---|---|---|
| `lang ∈ {html, htm, html5, xhtml}` 且 doctype/`<html>` 得分 ≥3 | `document` | 默认直接进预览（代码折叠为一行语言标签 + 图标按钮） |
| 同 lang 但只有 `<div>` / `<style>` / `<script>` 等 | `fragment` | 默认仍是代码块，头部 **Eye 图标**一键切预览；预览时包统一脚手架 |
| 具名 lang 是 ts/tsx/jsx/vue/svelte/xml/svg/md 等 | `none` | 永远普通代码块（防 JSX / 模板误伤，宁可少判） |
| lang 未声明 + 命中 `<!doctype html` | `document`（低置信） | 视为铁证可预览，置信度上限 medium |

- **lang 决定「可否预览」，内容信号只决定「文档 / 片段」**——两个维度不混判；打分只扫「头 8KB + 尾 2KB」窗口，流式每帧调用也是 O(1) 级。
- **文档保真注入**：`document` 原样保留，仅把「CSP meta + 量高 runtime」注入 `<head>` 之后（无 head 则接在 `<html>` 后并补 head，都没有则前置）；`fragment` 包 `<!doctype html>` 脚手架（viewport + 主题色白名单校验后的基础样式 + 12px 内边距）。
- **资源上限**：`HTML_PREVIEW_LIMITS = { maxBytes: 2MiB, liveMaxBytes: 256KiB, maxHeightPx: 720, minHeightPx: 80 }`；流式超过 256KB 只提示「生成完成后再预览」，收尾超过 2MB 直接失败降级。
- **需求探测**：`needs.externalRefs`（去重后的 http/https 资源引用数，驱动「已阻止 N 个外部资源」徽标）、`needs.inlineScripts`、`needs.evalRisk`。

---

## 3. 双端载体与安全模型（同一条策略串，两端逐字一致）

### 桌面：`cs-preview://` 自定义协议（响应头 CSP）
- `src/main/preview/PreviewProtocol.ts`：ready 前 `registerSchemesAsPrivileged({ scheme: 'cs-preview', standard: true, secure: true })` + ready 后 `protocol.handle`；URL 形状 `cs-preview://doc/<id>?r=<revision>`。
- **信任边界**：渲染层只能请求 `scripts: run|block` / `external: allow|block`，**分类结论由主进程用同一 shared 判定器重算**，`eval` 恒 false 不可由渲染层打开；id 白名单 `^[A-Za-z0-9_-]{8,64}$`。
- 内存台账：单条 ≤2MB、条数 LRU 32、总量 ≤16MB、TTL 30min、`release` 显式回收；协议层仅 GET（405）、未命中 404、referrer 白名单不符 403，响应头含 `content-security-policy` / `cache-control: no-store` / `x-content-type-options: nosniff` / `referrer-policy: no-referrer`。
- `src/renderer/index.html` 渲染层 CSP 仅新增 `frame-src 'self' cs-preview:`（其余指令逐字未动）；`src/main/index.ts` 增加 `will-frame-navigate` 子帧闸：预览帧内任何跳转（https / file: / 自定义 scheme）一律 `preventDefault`，只放行 `cs-preview://` 与 `about:blank`（主帧不干预）。
- 出口：`htmlPreviewOpenExternal`（导出到 `userData/html-preview` 后交系统默认浏览器，目录保留最近 50 份）与 `htmlPreviewSave`（另存对话框）；导出用 `buildHtmlExport`——文档原样 + 署名注释，片段包脚手架但**不注入 CSP/runtime**（独立文件可双击直接打开）。

### 手机：`iframe srcdoc` + 文档内 meta CSP
- 纯 PWA 无服务端路由依赖（relay 静态服务不改）：文档在本地由同一 `buildPreviewDocument` 生成，CSP 以 `<meta http-equiv="Content-Security-Policy">` 注入。
- `htmlPreviewSandbox.ts`：首启做一次沙箱强制能力探测（`sandbox="allow-scripts"` 帧内试读 `parent.document`），**探测失败 → 强制 `scripts: block` 静态降级**并明示——同源 localStorage（deviceToken）绝不能被模型页面读到。

### 两端共同红线
- iframe 恒 `sandbox="allow-scripts"`，**永不加 `allow-same-origin` / popups / forms / modals / downloads / top-navigation**；`referrerPolicy="no-referrer"`、`allow=""`。
- 帧内**不注入任何主进程桥**（实测：预览帧内 `window.cyberslots` 为 undefined、`parent.document` 抛 SecurityError、`localStorage` 抛 SecurityError）。
- 量高 runtime 与父层约定：只上报 `{source:'cs-preview', type: ready|height|error}`，父层必须双闸校验（`event.source === iframe.contentWindow` + `data.source === 'cs-preview'`）后才采信，除量高外不接受任何回传语义。
- **跨文档滚动条同源注入（契约 153）**：沙箱内部通过 `buildPreviewDocument` 在作者样式之前注入 `@shared/appScrollbar` 样式表与取色探针（4px 极细胶囊 + 自动拾取 `--cs-scrollbar-ink` 墨色与 `--cs-scrollbar-track` 画布色 —— 轨道铺实测页面底色，深色文档右侧不再露宿主白竖条，探不到时透明），既保证沙箱内部滚动条与应用全局视觉同构，又保留作者自定义 `::-webkit-scrollbar` 的优先覆盖权，且跨文档不继承。

---

## 4. 流式策略（实时渲染但零副作用）

- **流式期恒 `script-src 'nonce-…'`**：只有注入的量高 runtime 能跑，**作者脚本一律不执行**（半截代码不会产生副作用、不会外呼），页面仍按 CSS 正常排版——即「看着页面长出来」。
- **收尾/围栏闭合才切 `script-src 'unsafe-inline'`**（交互生效），且该分支**绝不携带 nonce**（CSP3 规则：带 nonce 会让同指令的 `'unsafe-inline'` 失效）。
- 外部资源默认全禁；卡片可一键「允许外部资源」→ CSP 只追加 `https:`（`http:` / `ws:` / 内网地址**永久封死**，避免用预览做内网探测），`connect-src` 同理；`eval` 恒 false。
- 节流：桌面 600ms 尾随节流发布 + 收尾立即重发；手机 800ms 节流 + 页面隐藏时跳过、回前台补一次；历史消息懒挂载（IntersectionObserver）首次进入预取边即挂载并 `disconnect()`，之后保持同一 iframe，滚动往返不卸载、不重发（未看过的预览仍只占轻量占位）。

### 懒挂载生命周期（2026-11-02 收口，功能设计遗漏）

原实现把 `isIntersecting` 双向写进 `visible`：滚出预取边即卸载 iframe，滚回来重新挂载并重发文档 —— 页内滚动位置、交互与脚本状态全丢，且每次返回都有一次可见重建。收口为「首次进入预取边即挂载，之后保持」：桌面 `rootMargin: 300px`（`threshold: 0`）/ 手机 `400px`，首次相交后 `setVisible(true)` 并立即 `observer.disconnect()`；未看过的历史预览仍只占轻量占位，内存上限（流式 256KB / 收尾 2MB）与发布节流不变。代价是已看过的预览常驻 iframe，属「滚动会话连续性优先于离屏卸载」的明确取舍。回归锚点：`src/renderer/src/components/MdHtmlPreview.test.tsx` 19 例 / `mobile/src/components/MdHtmlPreview.test.tsx` 16 例，锁定「首次入视口后保持同一 iframe、发布次数不增」。

---

## 5. 放大查看：手势画布与交互模式双模（`HtmlPreviewZoom.tsx` 双端）

- **三个放大入口**：卡片头部 ⤢ 图标、帧区右下角常驻浮动按钮、以及「点击放大」覆盖层——**文档不含脚本或正在流式**时铺满帧区（`touch-action: pan-y` 保证手机外层聊天仍可纵向滚动，只有「点」才放大）；含脚本且已收尾的文档不铺该层，保住帧内交互。
- **手势模式**（默认用于无脚本文档）：舞台接管指针，iframe `pointer-events: none` —— 单指/鼠标拖动平移、**双指捏合缩放（支持边捏边拖）**、Ctrl/⌘+滚轮以指针为锚点缩放、普通滚轮滚动平移、双击 1× ⇄ 2.5×。
- **交互模式**（默认用于含脚本文档）：iframe 直接收指针（可点按页面按钮），内部**原生滚动**；缩放类按钮点击时**自动切回手势模式再执行**，不让用户面对「点了没反应」。
- 手势数学收敛到 `src/shared/zoomPan.ts`（`ZOOM_LIMITS = { min: 0.25, max: 6, step: 1.25, doubleTap: 2.5, wheelSensitivity: 0.0015 }`，锚点不变量有随机 20 组性质断言）；缩放/平移一律过 `clampTransform`「不拖出空隙」。
- 弹窗内 iframe 与卡片同策：`sandbox="allow-scripts"`、快照 URL（桌面打开瞬间捕获，不跟随流式 revision 反复重载）、量高消息双闸校验；桌面支持 ESC / 遮罩点击关闭，手机支持系统返回键关闭与安全区适配。

---

## 6. 长文档体验收口（属功能设计遗漏与补齐）

| 问题 | 根因 | 收口 |
|---|---|---|
| 弹开不能滚动 | 交互模式把 iframe 撑成整篇文档高度 → 帧内无可滚动区、舞台又不接管手势 | **交互模式 = 舞台尺寸 iframe + 原生内部滚动**；手势模式才用「整页画布」（iframe = 文档真实高度 + transform） |
| 没定位到长 HTML 顶部 | 初始画布位姿垂直居中（y=0） | 新增 `topAlignedTransform(view, content, scale)`：横向居中 + **纵向顶边贴齐舞台顶边**（`y = +溢出/2`）；打开、适应宽度、重置、双击回 1× 一律顶边对齐 |
| 真实高度晚到会跳位 | 首帧占位 800px → 真实高度 3000px | 新增 `userMovedRef`：**用户未交互期间**任何尺寸/真实高度变化都重算顶部对齐；用户拖动/缩放后只做边界夹紧，不再抢位姿 |

**符号红线（真实 Chromium 用同构 DOM/CSS 实测钉死）**：本画布把 `transform.y` 原样喂给 `translate(x px, y px)`（**向下为正**），「长文档显示开头」= 内容整体下移 = `y = +溢出/2`；`y = 0` 是垂直居中（旧 bug），`y = -溢出/2` 反而落在**文档末尾**。两端统一消费共享函数，禁止本地取反或复制一份实现。

---

## 7. 设置、i18n 与验证

- 设置（双端设置页可见、桌面 SSOT 投影到手机）：`settings.htmlPreviewEnabled`（默认 `true`，总开关）与 `settings.htmlPreviewExternalResources`（默认 `false`，预览默认是否允许外部资源）；链路落点为 `src/shared/types.ts`、`src/main/config/settings.ts`（DEFAULTS + migrate 收敛）、`src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts`（PublicSettings 双副本）、`src/main/remote/settingsProjection.ts`、`src/main/remote/rpcHandler.ts`（布尔白名单，非法值静默忽略）。
- 图标按钮全部无文字（`title` + `aria-label`）：预览 ⇄ 源码（Eye / Code2）、刷新、外部资源、在浏览器打开、保存/分享、放大；文案 27 个 key 双端同集（桌面 `transcript.ts` / `settings.ts`，手机 `zh.ts` / `en.ts` / `types.ts`）。
- 验证：本功能 **9 个测试文件 / 264 例全绿**（2026-11-02 实测：判定器 36（含 3 项滚动条注入回归） · 手势数学 38 · 协议与台账 21 · 桌面卡 19 + 放大 20 · 手机卡 16 + 放大 19 · 设置投影 66 + RPC 校验 29）；`npm run typecheck`（node + web，含 `hooks-guard` / `check-reuse`）0 错、`mobile tsc` 0 错、全量 `npx vitest run` 通过；Electron 真实主进程 E2E（协议 + 响应头 CSP + 子帧导航闸）与真实 Chromium 探针（srcdoc 沙箱语义、画布符号语义）通过；手机端对「y 取反 / 交互 iframe 撑回整页 / 忽略已拖动标记」做过**变异验证**，三种反向改动均立刻让对应用例变红。

---

## 8. HTML 生成中顶栏在途指示动效与跨端表现层下沉（2026-10-22 追加，属功能优化与视觉体验收口）

- **背景与痛点**：用户实操拍照反馈「html生成中，怎么设计更明显一点呢」。排查确认：顶栏左侧状态原以 11px 次级弱灰（`text-ink-faint`）的普通字符串拼接 `HTML 文档 · 生成中` 展示，首帧一旦渲染出架构图与大标题，用户视线完全被正文吞没；且中央加载 Spinner 仅在首帧前挂载（`!loaded`），一旦 iframe 出图后 Spinner 即刻卸载，导致长达数十秒的流式追加期间卡片整体没有任何动态在途指示，极易给用户造成“已经生成完毕”的错觉。属**功能优化与视觉体验收口**。
- **① 视觉与交互重塑（双端同构）**：
  - **完成/静态态**：保持中性克制呈现：`HTML 文档`（或 `HTML 片段`）；
  - **流式在途态（`streaming === true`）**：紧跟 11px 金色 AI 三星芒 Loading（`BrandSpinner`，三颗星芒 1.2s 错峰脉冲轮闪，2026-11-01 已移除早期纯文本残留的 `·` 间隔符），紧接着衔接与 Agent 正文 Thinking 同款的双层中性墨流光（`.activity-text font-medium` + `data-text="生成中"`，底层实色保 LCD 抗锯齿，高光层沿 X 轴缓动扫光）；
  - **终态平滑收尾**：流式围栏闭合瞬间（`streaming: false`），Loading 与流光自动卸载，不留任何残影与几何抖动。
- **② 跨端表现层下沉与契约 455 架构保障**：
  - 严格恪守契约 455，将标题在途状态抽象下沉为跨端纯表现组件 `src/shared-ui/components/HtmlPreviewTitle.tsx`，零平台依赖、零 i18n 侵入；
  - 在 `scripts/shared-ui-registry.json` 中完成登记，并通过 `check-reuse.mjs` 的 R7 门禁（纯净性、依赖方向、包装器预算与 parity）严格守卫；
  - 桌面端（`src/renderer/src/components/HtmlPreviewTitle.tsx`）与移动端（`mobile/src/components/HtmlPreviewTitle.tsx`）作为 memo 适配器，分别注入端内 `useT()` 文案与端内自有 `BrandSpinner`（移动端追加 `font-mono`）；
  - 桌面端 `src/renderer/src/components/MdHtmlPreview.tsx` 与移动端 `mobile/src/components/MdHtmlPreview.tsx` 统一接入该共享组件。
- **③ 验证**：
  - `node scripts/check-reuse.mjs` 门禁自检通过（R7 共享表现层 5 个在册+接线，0 违规）；
  - 定向单元测试 `src/shared-ui/components/HtmlPreviewTitle.test.tsx`、`src/renderer/src/components/MdHtmlPreview.test.tsx`、`src/renderer/src/components/MdCodeBlock.test.tsx`、`mobile/src/components/MdHtmlPreview.test.tsx` **4 文件 / 58 例全绿**；
  - 补齐流式态下 `.activity-text`、`data-text` 以及终态流光卸载的断言；
  - `npm run scope:check` 0 越界通过。

---

## 9. 流式在途指示去除多余中点分隔符（2026-11-01 追加，视觉体验与契约收口）

- **背景与痛点**：用户实操截图提问「html预览，生成中loading图标左侧还有一个圆点，是什么」。排查确认：最初顶栏为纯文本拼接（`HTML 文档 · 生成中`），中点 `·` 用作两截文本间的标点；此前引入香槟金 AI 三星芒 Loading（`BrandSpinner`）和流光动效时，直接插入了图标却残留了纯文本时期的中点标点，导致呈现为「`HTML 文档` `·` `✨` `生成中`」，两个视觉断点连在一起造成双重分割噪声，中点与图标并列产生类似多余墨点或字符残渣的视觉瑕疵。属**功能设计与视觉体验收口**。
- **① 移除多余中点标点（`src/shared-ui/components/HtmlPreviewTitle.tsx`）**：
  - 严格保持契约 455 跨端纯表现组件定位；
  - 流式在途态（`streaming === true`）内直接剔除 `<span className="text-ink-faint">·</span>`，仅保留 `BrandSpinner` 星芒 Loading 与 `activity-text` 流光文字；
  - 依托组件自身的 `gap-1.5`（6px）以及图标自身的形状边界天然划分左侧类型标签与右侧在途状态，排版干净克制。
- **② 单测断言升级（`src/shared-ui/components/HtmlPreviewTitle.test.tsx`）**：
  - 更新流式在途单测，显式断言 `expect(host.textContent).not.toContain('·')`，防止中点标点回退。
- **③ 验证**：
  - `npx vitest run src/shared-ui/components/HtmlPreviewTitle.test.tsx src/renderer/src/components/MdHtmlPreview.test.tsx mobile/src/components/MdHtmlPreview.test.tsx` **3 文件 / 39 例全绿**；
  - `node scripts/check-reuse.mjs` R7 共享表现层门禁 0 违规；
  - `npm run typecheck:node`、`tsc -p tsconfig.web.json`、`npm run typecheck:mobile` 0 错误；
  - `npm run scope:check` 检查通过。
