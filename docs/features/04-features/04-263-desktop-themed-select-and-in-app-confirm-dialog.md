# 4.263 桌面端全面消除系统原生下拉与确认弹层（主题化 `Select` / `ConfirmActionDialog` + `confirmStore` · 覆盖设置页/总控台/赛马/用量全场景 · `ui-guard` U2/U3 硬门禁）

## 1. 业务背景与用户诉求

桌面端（Electron 渲染层）的交互体系采用黑金主题 + 自绘弹层（`Tip` / `Dropdown` / `DialogFrame`）与全主题变量驱动。但表单类控件长期沿用 HTML 原生元素，在真实使用中暴露为**同一类视觉割裂**：

1. **原生 `<select>` 下拉**：用户首先在设置页「语音输入 → 识别服务」反馈「这个下拉菜单没有圆角呢」（附截图：选项条是系统方角窗口 + 系统蓝高亮条，暗色主题下照样白底）；随后在自动任务编辑表单再次报障「自动任务里的弹出 select 也是，全面排查」。
2. **原生 `<input type="time">`**：用量页日期范围弹窗里的时分输入会唤起 OS 时间轮。
3. **原生 `window.confirm` / `window.alert`**：远程控制（轮换密钥 / 撤销设备 / 关闭推送 / 吊销接管）、内置浏览器数据清理（清全部站点数据 / 清全部密码）以及正文链接的「在哪里打开」询问，全部弹的是 Chromium 自绘的系统对话框。

用户最终裁决：**全面排查并彻底消除，收口为应用内主题化组件**。

---

## 2. 根因剖析与功能设计遗漏

判据为**桌面端控件与弹层的设计遗漏（跨端收口）**：

- **原生控件的弹层不在渲染树里，CSS 够不到**。`appearance: none` 只管收起态的控件本体；`::part()` 伸不进弹层；能定制的 `appearance: base-select` 需要 Chromium 135+，而本仓库 Electron 33 = **Chromium 130**，用不了。实测（Windows 10）：弹层是系统方角窗口 + 系统蓝高亮条，暗色下照样白底。
- **移动端早已收口，桌面端漏了**。手机端在 §4.197 就已用 `SelectSheet` / `MobileSelect` / `ConfirmDialog` 全面替代（AGENTS.md 契约 127），并沉淀为强制规范；**桌面端从未对齐**——同一产品内「手机端不能出现原生弹层、桌面端却到处都是」，属典型的单端设计遗漏。
- **`window.confirm` 还有一项独立缺陷：同步阻塞渲染进程**。挂起 JS 线程期间连 loading 动效都停，与「应用内动效体系」直接冲突。

---

## 3. 核心落地细节

### 3.1 主题化下拉 `Select`（`src/renderer/src/components/Select.tsx` 新增）

用法刻意与原生 `<select>` 对齐（`value` / `onChange` / `disabled` / `<option>` 子节点），迁移只改标签名与 `onChange` 形参：

```tsx
<Select value={v} onChange={(nv) => patch({ v: nv })} className="…">
  <option value="a">A</option>
</Select>
```

- **弹层为自绘 DOM**（`createPortal` 到 `body` + `pop-in` / `pop-out`，走 `useMenuAnimation`），圆角 / 底色 / 高亮 / 选中态全部主题变量驱动；
- **行为对齐原生**：点击开合、键盘 ↑/↓/Home/End/Enter/Space 选择、Esc 关闭、Tab 关闭、点外部关闭、禁用项跳过、弹层宽度不小于触发钮、下方空间不足向上翻转；
- **Esc 走触发钮的 `onKeyDown` + `stopPropagation`**（不注册 window 监听），避免与 `useEscClose` / `DialogFrame` 的捕获阶段处理重复响应；
- **迁移规模**：`src/renderer/src` 内 **57 处** `<Select>` 用法 / **16 个文件**（设置页语音输入、文档附件、视觉、子代理、内置浏览器、总控台、定时任务、归档页、赛马配置与角色调优、网页调试抽屉等），原生 `<select>` 元素归零。

### 3.2 时间面板 `TimePanel` 复用与 `panelClassName`（`src/renderer/src/components/cron/TimePicker.tsx`）

用量页残留的原生 `<input type="time">` 改用定时任务既有的主题化 `TimePanel`（不另写第二份时分选择器，遵守契约 202「禁止半迁移」）。`TimePanel` 新增 `panelClassName` 覆盖面板定位类：

- 默认向上展开（`bottom-10`）—— `CronBuilder` 的行内触发钮在表单中部，向上弹不越界；
- 用量页的触发钮位于日期范围弹窗左列**顶部**，向上弹会越出外层弹窗，故显式传向下展开的定位类（`USAGE_TIMEPANEL_PLACEMENT`，导出供探针消费）。

### 3.3 应用内确认框（`src/renderer/src/store/confirmStore.ts` + `components/ConfirmActionDialog.tsx` 新增）

桌面端此前没有通用确认件（`window.confirm` 是顺手可得的默认选择），本次补齐。沿用仓库既有的「store 挂请求 + App 根部渲染」范式（同 `webSendGateStore` / `WebSendConfirmDialog`），不另立第二套约定：

- **命令式入口（非 React 代码也能调）**：`confirmAction(req) → Promise<boolean>`、`chooseAction(req) → Promise<'confirm' | 'secondary' | 'cancel'>`、`notifyAction(req) → void`（替代 `window.alert`）。
- **语义对齐 `window.confirm`**：确定 → `true`；取消 / Esc / 点遮罩 / **被新请求顶替** → `false`。**安全默认**：所有关闭途径一律兑现取消，破坏性操作绝不因误关而放行。
- **单槽顶替策略**（与 `webSendGateStore` 一致）：已有待确认时旧请求按取消兑现（用户注意力已被新动作抢走），新请求顶替 —— 避免排队积压出「确认完一个又冒一个」。**旧请求必须被兑现**，否则调用方 `await` 永不 settle。
- **`chooseAction` 三态专治布尔语义失真**：链接「在哪里打开」的两条路（内置浏览器 / 系统浏览器）**都不是「取消」**，用 `boolean` 表达会把其中一条误标成取消；三态下两条路是同权按钮 + 一个安静的「取消」。
- **键盘与焦点**：Enter → 确定（走 `DialogFrame` 的 `onEnter`）；焦点默认落**取消**键（与系统确认框的「默认安全项」一致，误按回车不会删数据）。两出路场景的 DOM 顺序为主键在前 —— `DialogFrame` 的焦点查询按**文档顺序**取首个可聚焦项，视觉顺序用 `flex-row-reverse` 解耦（主键仍靠右）。
- **外观**：复用 `DialogFrame`（Esc 捕获 / 焦点陷阱与归还 / 离场动画 / `ColumnOverlay` airspace 避让）+ 主题变量；`danger: true` 时确定键用 `--err` 红并显示警示图标。
- **迁移规模**：8 处调用点 —— `SettingsRemote.tsx` 4 处（轮换密钥 / 撤销设备 / 关闭推送 / 吊销接管，均 `danger`）、`SettingsWebBrowser.tsx` 2 处（清全部站点数据 / 清全部密码，均 `danger`）、`linkActions.ts` 2 处（无会话时的失败提示 → `notifyAction`；链接打开方式 → `chooseAction`）。桌面渲染层 `window.confirm` / `window.alert` 归零。

### 3.4 静态门禁（`scripts/ui-guard.mjs` 扩展 U2 / U3）

在既有 U1（原生 `title=` 棘轮）之上新增两条**硬零容忍**规则，挂进 `npm run typecheck:web` 链路：

- **U2：禁止原生 `<select>` 与原生日期/时间控件**（`date` / `time` / `datetime-local` / `month` / `week` / `color`）。扫描面 `src/renderer/src` + `mobile/src`。例外：`<input type="file">`（无主题化替代，OS 对话框属预期交互）。
- **U3：禁止 `window.confirm` / `window.alert` / `window.prompt`**（含 `globalThis.` / `self.` 前缀）。扫描面同上。例外：主进程 `dialog.showMessageBox`（无 React 渲染树可用，且非同步阻塞，属独立议题）。
- 两条规则均带 `--selftest` 合成反例（U2 3 处 / U3 3 处违例必须命中，含 3 条正例不得误报），遵守契约 205「护栏自身四条纪律」；U3 刻意**不**把「自定义同名函数」误判为原生调用（只认 `window/globalThis/self` 属性访问）。

---

## 4. 验证

### 4.1 像素探针（真实 Chromium 离屏，dpr=1）

- **`scripts/_select-probe.cjs`**（深/浅双主题）：点开弹层后从截屏像素判定 ①弹层四角是**背景色**（圆角真生效，非方角）②弹层底色 = 主题 `--bg-input`（暗色下不是系统白底）③无系统蓝（`#0078d4` 系）像素；并量测长文本触发钮的 `scrollWidth > clientWidth` 时确有 `text-overflow: ellipsis`（原生 select 的文本裁切由 UA 自绘、CSS 管不到，是本次报障的对照口径）。
- **`scripts/_timepanel-probe.cjs`**：用量页用法（向下弹）必须完整落在 540px 外层弹窗内；默认向上弹会越界 —— 这正是需要 `panelClassName` 的证据。
- **`scripts/_confirm-probe.cjs`**（深/浅双主题各 **17 项**全通）：卡片圆角 = 16px 且四角是背景色、卡片底色 = 主题 `--bg`、危险态确定键 = `--err`、**全图 0 个系统蓝像素**、焦点默认在「取消」、Enter → 确定、Esc → 取消、点遮罩 → 取消、两出路主/次键并存且焦点在主出路且主键视觉靠右、alert 变体无取消键、被新请求顶替时旧请求兑现取消、渲染层无未捕获异常。
- **`scripts/_confirm-integration-probe.cjs`**（**9 项**全通）：复刻 App 真实 DOM 结构（侧栏 + `main` 的 `overflow-clip` + 会话列宿主 + 设置页 `z-30` 覆盖层），验证「在设置页里弹确认框」这一真实路径 —— 弹层落在会话列内（`x=240`，证明 portal 生效而非退化为 fixed 全屏）、仍压在设置页之上（遮罩命中测试 + 卡片中心像素未被覆盖）、两键 `elementFromPoint` 命中自身。

**可失败性自检（契约 203）**：三个探针各做过反例注入 —— 去掉 `rounded-2xl` 且换 `bg-bg-input` → 3 项转红；去掉 `onEnter` → Enter 项转红；把次键排到 DOM 前面（原始缺陷形态）→ 焦点项与视觉顺序项同时转红。

### 4.2 单测

- `src/renderer/src/components/Select.test.tsx` **7 例**（弹层为自绘 DOM / 键盘导航 / Esc 与 Tab 关闭 / 点外部关闭 / 禁用项跳过 / 向上翻转 / 宽度不小于触发钮）。
- `src/renderer/src/store/confirmStore.test.ts` **5 例**：确定→`true`、取消→`false`、`chooseAction` 三态透传（次要出路不被压成取消）、**被新请求顶替时旧请求按取消兑现（绝不悬空 await）**、无挂起请求时 `answer` 是 no-op、`notifyAction` 挂 alert 变体且不返回 Promise。
  - 单测只覆盖 store 契约而**不**覆盖外观：外观（圆角 / 主题底色 / 无系统蓝 / 焦点默认）由像素探针判定 —— jsdom 无排版引擎，在那里断言外观只会得到恒真断言。
  - 反证：注释掉顶替时的 `resolve('cancel')` → 「被新请求顶替」用例超时转红（正是「悬空 await」的形态）。

### 4.3 门禁与回归

- `node scripts/ui-guard.mjs` → `U1 原生 title 62 处 ≤ 基线 62 / U2 0 处 / U3 0 处`；`--selftest` → `U1 2 处 / U2 3 处 / U3 3 处违例命中，8 条正例无误报`。注入真违例（在组件里写 `window.confirm`）→ exit 1；撤除 → exit 0。
- `npm run typecheck`（node / web 含 hooks-guard·check-reuse·ui-guard / mobile）零错误。
- `npx vitest run src/renderer/src` → **138 文件 / 921 用例全绿**（本改动落地时实测；此后其他改动持续新增用例，套件规模已增长）；`test/i18nParity.test.ts` 6 例全绿（新增 i18n 键 `confirmOk` / `confirmTitle` / `confirmTitleDanger` / `confirmGotIt` / `webLinkOpenAskTitle` 桌面 zh+en 双写；这些是桌面专属键，按既有惯例不进手机端字典）。

---

## 5. 明确不做

- **主进程的原生对话框**不在本次范围：`fsService.ts` 的「未检测到外部程序」提示（主进程无渲染树可用）与 `WebBrowserService.confirmPermission` 的**组外窗口罕见竞态兜底**（权限自绘闸需要主进程→渲染层闸口 IPC 才能覆盖，属独立改动）。
- **`<input type="file">`** 保留原生（无主题化替代，OS 文件对话框本就是用户预期的系统交互）。

## 6. 后续演进：固定锚点下拉的滚动关闭判据（2026-10-20 · 契约 444）

**背景与判据（功能设计遗漏收口）**：`Select` 初版为避免 fixed 弹层与锚点脱节，在 window 捕获阶段监听 `scroll` 后一律关闭。该判据没有区分「滚动发生在触发钮祖先链上」与「页面其它独立滚动容器在滚动」——正文流式输出持续滚动聊天容器时，调试抽屉的「全部」筛选等无关下拉被误关；`SettingsVision` 的视觉模型多选弹层也存在同一实现。

**落地实现**：

- 新增共享 hook `src/renderer/src/hooks/useDismissOnAncestorScroll.ts`：仅在滚动目标包含触发钮（祖先容器 / 文档）或触发钮已卸载时关闭；弹层内部与无关容器滚动忽略。
- `Select.tsx` 接入该 hook（`SettingsVision.tsx` 已随视觉子系统移除），禁止各弹层再写「见 scroll 即关」的第二份判据。
- 回归测试锁两条边界：无关容器滚动保持打开；触发钮所在祖先容器滚动仍关闭。

**验证**：`Select.test.tsx` 9 例 + `WebDebugDrawer.test.tsx` 33 例全绿；与 `WebBrowserPanel.popupFocus.test.tsx` 合并定向 48 例全绿。
