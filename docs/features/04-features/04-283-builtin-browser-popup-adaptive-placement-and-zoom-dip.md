# 4.283 内置浏览器弹出窗落位自适应与界面缩放让位同源

> 对应源码：`src/main/webbrowser/popupPlacement.ts`、`src/main/webbrowser/popupPlacement.test.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/main/webbrowser/webPopupBringToFront.test.ts`、`src/main/windowPlacement.ts`、`src/main/windowPlacement.test.ts`、`src/main/windowState.ts`、`src/main/index.ts`、`src/main/ipc.ts`、`AGENTS.md`（契约 267 / 711）

---

### 一、 用户诉求与设计根因分析

用户在使用内置浏览器弹出窗时连提三问，附任务栏实拍截图（两个弹出窗在任务栏同名并列，窗口内容被压住）：

1. **「内置浏览器弹出时自动就是全屏？」**
2. **「这里的标题能显示对话标题吗？」**
3. **「自动全屏能适应各种分辨率的屏幕？没有写死的内容了吧？」**

**判据：功能设计遗漏（落位只规划了「位置可见」一个维度，漏了「尺寸合法」与「同屏多开」两个维度；缩放维度的 CSS px / DIP 口径也从未规划）**。

#### 1. 为什么「弹出即全屏」？

全仓检索确认（2026-09-29 当时）**没有任何 `setFullScreen` / `maximize` 调用** —— 不是真的全屏，是**记忆矩形比屏幕还大**：

- 弹出窗落位唯一入口是 `resolvePopupBounds(settings.browser.popupBounds, 当前显示器工作区)`。旧实现（2026-09-17 修「顶部弹到视窗外」时立的）**只量顶部 36px 拖拽条带是否可抓，从不夹取尺寸** —— 它的契约是「保证手柄可抓」，从未包含「尺寸落进工作区」。
- 用户曾在更大的工作区里弹过窗，`popupBounds` 记住了 `1120×800`；之后工作区缩到 `1024×728`（换屏 / 系统缩放 / 分辨率下调），于是窗口比屏幕还大：右边缘与下边缘都落在屏幕外。
- 叠加 `titleBarStyle: 'hidden'`（无原生标题栏，自绘 chrome 条），视觉上就是一个**没有窗口控件的全屏应用**。更实在的后果：系统三键、以及工具条右侧的「置顶 / 回嵌」两钮全部落在屏幕外**点不到**。
- **同一根因的第二个症状**：`settings.browser.popupBounds` 是**全局单值**，所有会话共用 —— 第二个弹出窗直接复用同一矩形，**1:1 盖住第一个**（截图中两个窗口完全重叠）。

> **2026-11-27 追加裁决（现状，契约 711）**：用户看过落位自适应效果后明确要求「弹出独立窗口时自动最大化（铺满工作区，保留顶栏控制钮与任务栏）」且「固定每次弹出都自动最大化，无需设置开关，可在弹出后手动还原」。于是「不准塞满工作区」这条判据从**弹出初始态**降级为**正常（还原）尺寸**口径 —— `POPUP_FIT_RATIO = 0.85` 等比落位、级联错开、`popupBounds` 记忆全部照旧生效，但建窗后（`popup.show()` 之后）立即 `maximize()`，用户看到的第一眼就是最大化态。下节 §二.1 描述的是还原目标的算法，**不是**弹出初始态。

#### 2. 为什么任务栏标题恒为「CyberSlots Browser」？

`popOut` 其实已把 `[会话标题, cwd]` 传给了窗口 `title`，但弹出窗加载的 `popup.html` 自带静态 `<title>CyberSlots Browser</title>`：chrome 页一提交就经 `page-title-updated` **把窗口标题覆盖掉**（主进程未拦截该事件）。于是两个弹出窗在任务栏 / Alt+Tab / 窗口列表里完全同名，**分不清哪个是哪个对话**。

> 补充事实：窗内其实一直有对话标题 —— 页签条最左端的会话微胶囊（`session-pill`）。缺的只是 **OS 层**这一处。

#### 3. 为什么「缩放」是这个功能面里必须一起收的维度？

排查过程中（第三问「没有写死的内容了吧」）沿同一根因挖出**第二条更隐蔽的路径**：

- 弹出窗自绘 chrome 条高度写在 `popup.html` 的 CSS 里（页签 36 + 工具条 38 = **74 CSS px**），而主进程给 `WebContentsView` 让位用的是 **DIP**（`POPUP_CHROME_TOTAL_H = 74`）。两者**只在 zoom=1 时相等**。
- **dock 内嵌路径形状完全相同、且更常用**：渲染层 `visibleRectOf(el)` 取 `getBoundingClientRect()`（**CSS px**）→ `webSetBounds(rect)` → 主进程 `view.setBounds(r)`（**DIP**）。
- 实测（zoom=1.5，400×300 元素）：rect 仍报 400×300，视觉上却占 **600×450 DIP** —— dock 路径偏 50 DIP、**窄 200 DIP**（网页右侧大片留白、与宿主占位元素错位）；弹出窗路径 chrome 实占 111 DIP，view 仍从 74 DIP 起铺 → 网页顶部**被压 37 DIP**。
- 关键约束：**zoom 变化不发任何事件**（实测 `zoom-changed` / `resize` / `did-*` 全不触发），所以没有「被动重算」的时机，只能由缩放写入方主动通知。
- 且缩放的写入路径有**三条**：设置页 `appZoomSet` IPC、`settings.set` 的 `zoomFactor` 补丁、**Ctrl +/-/0 快捷键**（`attachZoomShortcuts`，用户最常用）。

---

### 二、 核心落地细节

#### 1. 落位分两档：放得下尊重记忆，放不下比例缩回（`popupPlacement.ts`）

- **分界只看一个事实 —— 记忆矩形是否放得进当前工作区**：
  - **放得下 → 原样复用**。用户刻意摆的尺寸一律尊重，这是「记忆」的全部意义（`resolvePopupBounds` 对 `saved` 的合法值零改动）。
  - **放不下 → 按比例缩到工作区的 `POPUP_FIT_RATIO = 0.85`**，而不是塞满整屏。比例缩放**保住宽高比**（网页布局不被挤成另一副样子），留出的一圈余量则让用户一眼看出「这是个窗口」，任务栏与窗口三键也都还在手边。此矩形自 2026-11-27 起只作**正常（还原）尺寸**（弹出初始态恒为最大化，见 §二.6 / 契约 711）。
- **从未弹出过（`popupBounds = null`）同样收一圈**：首启就直接铺满工作区与「记忆矩形过大」是**同一个症状**（无原生标题栏 ⇒ 看着像全屏），必须同一档处置 —— 否则用户清掉记忆后又「全屏」一次。大屏上默认尺寸本就放得下，此分支不生效。
- 尺寸收口统一走 `fitIntoWorkArea`（含 min 约束与工作区封顶），与记忆矩形分支同口径。

#### 2. 同屏多开级联错开（`popupPlacement.ts` + `WebBrowserService.existingPopupRects()`）

- 落位新增第三个可选入参 `avoid`（同屏既存弹出窗矩形数组），撞上时按 `POPUP_CASCADE_STEP = 32` **正负双向交替**逐级错开（`POPUP_CASCADE_TRIES = 12` 上限），每个候选先夹进工作区再判重。
- 判据是**完全同点同尺寸才搬**（`sameRect`）—— 部分交叠是用户自己的摆放，不无谓搬动。
- 主进程 `existingPopupRects()` 遍历各组跳过已销毁与最小化窗口，避免「以最小化前的旧矩形」误判。
- 正负双向是为了在窄余量（小工作区里夹取会压缩步长）下也能摊出多个不同落点；只朝一个方向会很快撞满。

#### 3. OS 层标题：对话标题恒在首位（`WebBrowserService`）

- 新增**单一拼装实现** `popupTitle(g, tab)`：`会话标题 · 页面标题`；页面无标题时退化为**对话标题 + 主机名**（用户能看出这个窗口在浏览哪个站点），两者皆无才回落到品牌串 —— **无论如何都不会再出现「两个窗口同名」的裸品牌串**。
- `g.sessionTitle` 由渲染层传入，形如「会话标题 · 工作目录」；OS 层标题**只取第一段**（与 popup chrome 页会话胶囊的 `split(' · ')[0]` 同约定）—— 任务栏 / Alt+Tab 本就截断，把 cwd 堆进去只会把真正要认的对话标题挤没。
- **拦下 `page-title-updated`**（`e.preventDefault()`）并恒定回写，让 OS 层与页签条最左的会话胶囊同源；此后活动页面换标题由 `pushState` → `syncPopupTitle` 继续跟随（挂在状态推送的**唯一出口**上，切 tab / 换标题 / 导航都会经此到达，不需在各调用点重复接线；标题未变时不触碰原生窗口防抖动）。

#### 4. CSS px → DIP 换算单点化（`windowPlacement.ts` 新增纯函数）

- 新增 `cssPxToDipLength(px, zoom)` / `cssPxToDip(rect, zoom)`（**纯函数，不 import electron，可单测**），作为换算口径的唯一真源；非法 / 退化 zoom 一律按 1 处理（不产生 NaN 或负尺寸），零尺寸保持零（隐藏态归零不被缩放放大成可见）。
- **应用点**：
  - **dock**：`WebBrowserService.setBounds` 收渲染层 CSS px → `cssPxToDip` 换算后交给 `view.setBounds`；
  - **弹出窗**：新增 `popupChromeDip(popup)` 按该窗实际 `zoomFactor` 换算 chrome 让位高度（`Math.round(74 × zoom)`），`fitPopup` 用之。
- **`dockCssRect` 新字段（关键）**：`setBounds` 同时留一份**原始 CSS 矩形**。缩放变化时渲染层**不会重报**（zoom 不触发 `ResizeObserver` / `window resize`），只能靠这份原值按新 zoom 重算 —— 存 DIP 再反解是**错的**（旧 zoom 已丢失，会得到错误尺寸）。

#### 5. 缩放落地回调覆盖全部三条写入路径（`windowState.ts` + `index.ts`）

- `setZoomFactor` 落地后统一调用模块级 `zoomAppliedHook`；`setZoomAppliedHook(hook)` 注册（幂等覆盖，传 `null` 注销）。
- **为什么用模块级 holder 而非给调用点传参**：`attachZoomShortcuts` 的快捷键处理器在**建窗时闭包捕获**，拿不到之后才创建的 `WebBrowserService` —— 而快捷键恰是用户最常用的缩放路径，漏掉它就等于「用快捷键改缩放时网页仍被压住」（第一版实现确实漏了这条，改用 holder 后一处覆盖三条）。
- hook 调用包在 `try/catch` 里：**缩放是主功能，重算是附属** —— 附属逻辑抛错不得拖垮缩放本身（已实测）。
- `WebBrowserService.refitPopups()` 覆盖两条路径：弹出窗走 `fitPopup`；dock 内嵌用**缓存的原始 CSS 矩形**按新 zoom 重算并回写 `dockRect`。

#### 6. 弹出固定自动最大化与「正常尺寸记忆」分离（2026-11-27 追加，契约 711）

三处协同，缺一处就会退化成「最大化后点还原缩不回来」或「网页被 chrome 压半截」：

- **建窗即最大化**（`WebBrowserService.popOut` 的 `attachAndShow`）：`popup.show()` 之后 `if (!popup.isMaximized()) popup.maximize()`。位置钉在 `attachAndShow` —— P19/P20 已实证 view 必须等 chrome 页提交后再挂入 + `show()`，最大化搭同一拍落地、不再引入第二条时序；实测事件序为 `show(max=false)` → `maximize(vis=true)` → `resize(1920×1054)`。**不记忆上次还原态**：回嵌（`popIn`）后再弹出依旧最大化。
- **正常尺寸记忆不被最大化污染**（`savePopupBounds`）：落盘前新增 `popup.isMaximized() || popup.isFullScreen()` 提前返回（原有 `isDestroyed()` / `isMinimized()` 保留）。`popupBounds` 仍只收 `getNormalBounds()` —— 最大化态的 `resize` 一旦落盘，还原按钮就只能把窗口缩到满屏矩形（对用户而言等同于「还原失灵」）。用户**手动还原后**再调整尺寸才写回新值，符合「记忆的是我摆过的窗口」。
- **异步落定的尺寸收口**（`scheduleFit`）：`fit()` 改由 `resize` / `maximize` / `unmaximize` / `restore` 四个事件统一走「立即 `fitPopup` + 50ms 尾随再 `fitPopup`」，`minimize` / `close` / `closed` 清定时器，定时器 `unref` 不吊住退出。理由是实测出来的：X11 下 `maximize` 事件触发瞬间 `getContentBounds()` 仍是旧尺寸（实测 `1120×800`），约 10ms 后 WM 才把 `bounds` 抬到工作区（`1920×1054`）且**不再补发 `resize`** —— 只靠即时 `fit` 会把网页视图冻在半屏，纯防抖又会让第一帧空一拍，两者都得有。
- **浏览器侧栏保持不变**：自动最大化只作用于 `out` 态独立窗；dock 内嵌路径仍由渲染层元素矩形驱动，不受影响。

---

### 三、 验证

#### 1. 单测（158 例）

- `popupPlacement.test.ts` **133 例**：默认尺寸 / 参数装配 / 缩放保比 / 原样复用 / 级联错开 / 极小工作区，以及**分辨率矩阵** ——
  - 矩阵覆盖 320×240、640×480、800×600、1024×728、1280×720、1366×768、1440×900、1920×1040、2560×1400、3440×1400 超宽、3840×2120 4K、1080×1880 竖屏、负原点副屏共 14 种屏幕 × 6 种记忆输入，只钉**与分辨率无关的不变量**：落在工作区内 / 顶部条带可抓 / 不破最小尺寸 / 不铺满工作区 / 缩放保宽高比。
  - **负对照（矩阵不空转的证明）**：把**修复前**的旧算法喂进同一矩阵，要求它**必须失败** —— 实测旧实现在 39 个用例中失败 **27** 个（越出屏幕 / 铺满工作区两类）。
- `windowPlacement.test.ts` **25 例**：含 `cssPxToDip` 的 zoom=1 原样、1.5 逐分量、边界 0.75/1.5、非法 zoom 退化、单分量与整矩形同口径、零尺寸保持零。
- **变异测试（断言有牙齿的证明）**：临时把实现改回旧样子 → `popupPlacement` 矩阵**60 个测试翻红**，恢复 → 133 全绿。

#### 2. 真机 Electron 探针（`probes/_browser-popup/`，共 28 项全通）

- `probe-popup-placement.mjs` **12/12**：真实 `BrowserWindow` 验证记忆矩形超界 → 完整落进工作区；缩放保比（ratio=1.399）且不塞满；窗口标题 = 对话标题（非 `CyberSlots Browser`）且 cwd 不进 OS 层标题；两个弹出窗落点不同且各自标题正确；页面换标题 → 窗口标题跟随且对话标题恒在首位；放得下的记忆矩形原样复用；首启不铺满；**9 种屏幕分辨率矩阵**不变量全成立。
- `probe-popup-zoom-refit.mjs` **11/11**：`Z1` zoom=1 偏移=74 → `Z2` 缩放广播确实改写已开弹出窗 zoom → `Z3` refit 后偏移 = 74×新 zoom（旧实现恒 74 会压 37 DIP）→ `Z5` 高度不越界 → `Z6` 调回 1 双向一致；`Z7`–`Z9` dock 路径 zoom=1 原样 / zoom=1.5 换算 ×1.5 / 重复上报不二次换算（不变成 900）；`Z10`/`Z11` 缩放后 `refitPopups` 用缓存 CSS 矩形重算、调回 1 无累积漂移。**变异验证**：把换算改回旧行为 → `Z3`、`Z8`、`Z9` 精准转红，还原即绿。
- `probe-zoom-hook.mjs` **5/5**：`setZoomFactor` 落地后调 hook（快捷键路径可达）/ 缩放回 1 双向触发 / 越界 clamp 后只触发一次 / **hook 抛错被吞掉而缩放本身仍生效** / 注销后不再触发。
- `zoom-chrome-check.mjs`、`zoom-dock-diagnosis.mjs`：**诊断留证**（非断言产品行为）—— 前者证明「zoom 变化无事件 + 广播会改写已开弹出窗 + 出生是否继承取决于 profile 里是否已存该 origin 的 zoom」；后者两层证明 dock 路径 CSS px / DIP 错配真实存在（A 口径错位 50 DIP / 窄 200 DIP，B 口径零误差）。
- **旧探针回归**：`scripts/probe-window-placement.mjs` 8/8、`scripts/probe-popup-focus.mjs` 6/6 全通。

#### 3. 全量检查

`npm run typecheck`（Node + Web + Mobile）全绿，含 `hooks-guard` / `check-reuse` / `ui-guard`；`npm run scope:check` 通过（15 项改动全在声明面内）。

#### 4. 2026-11-27 追加验证（弹出自动最大化）

- **定向单测**：`npx vitest run src/main/webbrowser/webPopupBringToFront.test.ts src/main/webbrowser/popupOverlay.test.ts src/main/webbrowser/popupPlacement.test.ts` → **3 文件 / 152 例全绿**（本次新增 3 例：自动最大化 + 手动还原 + 回嵌后再弹出仍最大化 / X11 `getContentBounds()` 滞后时 50ms 尾随收口 / 最大化与全屏态不覆盖 `popupBounds`）。
- **目录级回归**：改动后对 `src/main/webbrowser/` + `windowTheme.test.ts` + `windowPlacement.test.ts` 跑 → **40 文件 / 632 例全绿**（落位矩阵、缩放让位、标题拼装等既有不变量零回归）。
- **真机 Electron 探针**（会话临时脚本，未入库）**6/6**：用真实 `BrowserWindow` + 真实 `WebBrowserService.popOut` 验证 ① 弹出后 `isMaximized() === true` 且 bounds = 工作区 `0,26 1920×1054`；② `WebContentsView` 撑满 chrome（74px）以下 `0,74 1920×980`；③ 最大化期间 `settings.set` 调用数 0（`popupBounds` 未被覆盖）；④ 手动 `unmaximize()` 回到记忆尺寸 `80,60 920×640`，view 同拍缩回 `0,74 920×566`；⑤ 回嵌（`popIn`）后再弹出仍自动最大化。
- **静态检查**：`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）通过；`npm run lint` 通过（违规 124 ≤ 基线 131，零基线外新增）；`npm run scope:check` 通过（本任务 2 文件全在声明面内）。按契约 417 **未跑全量**。

#### 5. 待用户实测

重启应用（运行中实例为 `dev:frozen`，无 HMR，需重启才加载本次改动）后弹出内置浏览器，逐项确认：

1. **任务栏 / Alt+Tab 显示对话标题**（不再是与另一个弹出窗同名的 `CyberSlots Browser`）；
2. **窗口不再超出屏幕** —— 系统三键与工具条右侧「置顶 / 回嵌」都在手边可点；
3. **同时开两个弹出窗**，二者错开不重叠，且各自标题对应自己的对话；
4. **设置页把界面缩放调到 150%**，网页不被 chrome 条压住、内嵌面板网页也不右侧留白；再用 **Ctrl +/-/0** 改缩放，效果一致。

**2026-11-27 追加部分**：主进程链路已由真实 Electron 探针与单测覆盖，完整界面观感仍待人工确认：

1. 右侧内置浏览器面板点「弹出到独立窗口」→ 窗口**立即最大化**铺满工作区，顶部页签条 / 工具条 / 系统三键与任务栏都在手边可点；
2. 点顶栏「还原」→ 窗口缩回正常浮动尺寸（此前记住的尺寸或 `0.85` 等比落位结果），网页内容同步自适应、无黑边或半屏卡住；
3. 还原后再弹出（先「回嵌到面板」再弹出）→ 仍然自动最大化（不继承上次还原态）。
