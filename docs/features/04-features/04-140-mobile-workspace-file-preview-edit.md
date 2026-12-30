# 4.140 手机端工作区文件预览与在线编辑 · CodeEditor 叠层高亮 · 防丢防冲突三层防护 · git gutter 行级色条

## 1. 概述与背景

手机端（`mobile/` PWA）在会话详情页经「工作区」抽屉可浏览远程工作区文件：白名单小图直接渲染，Markdown 默认渲染预览、可切源码，其他文本走 `CodeViewer`（语法高亮 + 行号 + git gutter）。

此前系统在手机端仅支持只读预览，无法直接修改代码，移动端改码闭环缺失。为让手机端具备与桌面端一致的轻量改码能力，系统建立了「预览态 / 编辑态严格分离」的在线编辑体系：
1. **轻量在线编辑体验**：引入自研轻量代码编辑器（`CodeEditor`），通过透明原生 `textarea` 叠加底层 `highlight.js` 高亮与独立行号列，保障移动端原生输入法、长按选区与平滑滚动的极致流畅体验，杜绝引入重型编辑器（如 CodeMirror）导致的首屏加载与弱网卡顿；
2. **安全读写底座**：桌面端新增 `fs.write` RPC 并扩展 `fs.read` 全量读取，严格校验会话根边界与敏感目录保护规则（`settings.fsGuard`），预览读盘由主进程统一定口径（≤2MB 整篇读、>2MB 只回前 2MB 并置 `truncated`，见 §6），进入编辑前再经 `full: true` 全量拉取、超过 2MB（`FS_EDIT_MAX_BYTES`）强制拦截禁止编辑，绝不使用截断内容充当草稿写回覆盖原文件；
3. **防丢与并发冲突三层防护**：引入内存草稿快照（切文件/关抽屉原位恢复）、未保存离开拦截（返回/关闭/系统物理返回触发三选确认）、外部磁盘修改冲突提示条（外部修改绝不盲目覆盖草稿）；
4. **视觉与交互极致收口**：根据移动端窄屏实际体验，顶栏「编辑」与「添加到对话」收敛为 28px 纯图标按钮（`h-7 w-7` Pencil / MessageSquarePlus 图标），释放宝贵横向排版空间；编辑态接入与桌面端同口径的 **git gutter 行级变更色条**（A/M/D 三色指示）。

---

## 2. 详细设计与实现

### ① 桌面端安全读写底座（`remoteFs.ts` / `rpcHandler.ts`）

- **编辑上限常量定义（`src/main/remote/remoteFs.ts`）**：定义 `FS_EDIT_MAX_BYTES = 2 * 1024 * 1024`（2MB）。超过 2MB 的超大文件在手机端强行在线编辑会面临性能劣化与打字掉帧，明确阻断并引导至电脑端编辑。
- **全量读取参数 `full: true`（`src/main/remote/rpcHandler.ts`）**：文件超过预览读上限 2MB（见 §6）或需完整正文进入编辑时，手机端点击「编辑」发起携带 `full: true` 的 `fs.read` RPC。服务端直接读取完整文本；若文件超出 2MB 则抛出 `file_too_large`，手机端弹 Toast 提示「文件超过 2MB，请在电脑端编辑」，严禁拿截断文本充当编辑草稿写回磁盘导致文件截断损坏。
- **安全写盘 `fs.write` RPC（`src/main/remote/rpcHandler.ts`）**：
  - 复用 `resolveSessionFs` 校验目标会话与多工作区根路径，通过 `assertInside` 严格限制写盘目标必须位于当前会话的工作区根目录树内，杜绝路径穿越；
  - 接入 `writeFileChecked(settings.fsGuard)`：写入前执行 realpath 解析与 `matchFsGuard` 敏感目录规则匹配，命中 `deny` 规则直接硬阻断并回传详细原因，写操作与桌面端 IPC `fs:write` 具备 100% 同等安全防护口径。

### ② 轻量代码编辑器 `CodeEditor` 叠层与度量对齐（`CodeEditor.tsx`）

- **透明 `textarea` 叠高亮底层架构**：
  - 顶层使用原生单层 `<textarea>`：文字颜色设为透明（`text-transparent caret-[var(--accent)]`），仅露出发光光标与系统原生选区；原生承载输入法组合键、手势选择与滚动。
  - 底层使用绝对定位 `<pre><code>`：由 `highlight.js`（`buildHighlightedSource`）输出带语法着色（`.hljs-*`）的代码节点，完全复用只读预览的配色主题。
  - 滚动同步：在 `textarea` 的 `onScroll` 事件中直接通过 ref 变更底层的 `transform = translate(...)`，绕过 React 状态机调度，达到 60fps 零延迟跟手同步。
- **独立行号列与背景遮蔽（消除横滑穿透）**：
  - 行号列独立为左侧定宽容器；行号列宽度通过 `offsetWidth` 真实物理测量（数字位数从两位跨到三位时自适应重测）并动态回灌为 `textarea` 的 `paddingLeft`，杜绝使用 `ch` 估算在不同字号下漂移。
  - 行号列使用实体背景底色（`bg-[var(--bg)]`），横向滑动代码行时，右侧滚入的代码被行号列完全遮蔽，根除桌面端曾踩过的 sticky gutter 透明透字缺陷。
- **尾行补齐与空行对齐**：底层 `<pre>` 内容末尾主动补 `\n`，确保当 `textarea` 尾部存在回车空行时，底层预排版高度与光标严格同高，杜绝末尾空行光标下沉错位。
- **大文件安全降级阈值**：手机端逐键打字实时重排要求极高性能。编辑态将高亮阈值设为更保守的 60KB / 3000 行（只读预览为 240KB / 8000 行）；超出阈值时平滑降级为纯文本排版，确保打字永不掉帧。

### ③ 三层防丢与并发冲突保护机制（`FilePreviewView.tsx` / `WorkspaceFilesSheet.tsx`）

- **第一层：内存草稿快照（`draftSnapshots` Map）**：
  - 以 `${sessionId}|${path}` 为键在模块级 Map 中维护草稿快照。
  - 当用户不慎关闭工作区抽屉、或在文件树中临时切换到其他文件时，当前未保存草稿与基准文本不会被垃圾回收；再次打开同一文件时立即原位恢复编辑态并还原打字内容。
  - 保存成功、显式放弃修改时，先同步重置内部 ref 再退出，消除了「同帧卸载将已放弃草稿重新写入快照」的竞态。
- **第二层：未保存离开系统级拦截守卫（`leaveGuardRef` / `registerLeaveGuard`）**：
  - `WorkspaceFilesSheet` 的「← 返回文件树」、「✕ 关闭抽屉」以及系统物理返回键（Android 手势/物理 Back 与浏览器后退键，`useBackIntercept` 挂载）三条出口统一步调受控于 `leaveGuardRef`。
  - 当检测到存在脏草稿时，拦截离开行为并弹出标准确认弹层（`ConfirmDialog`），提供清晰三选决策：「保存并退出」、「放弃修改」、「取消」。
  - 弹层支持 Esc 或系统返回取消，点击遮罩不关闭（防误触），保存失败时关闭弹窗留在编辑界面并显式暴露错误条，绝不丢弃任何草稿。
- **第三层：外部磁盘修改并发冲突提示（`conflictText`）**：
  - 会话执行过程中 AI 或外部工具可能在后台改写磁盘文件，触发会话 `refreshKey` 刷新；
  - 若检测到磁盘文本发生变化：干净编辑态（草稿未修改）自动跟随磁盘平滑重载；若存在用户手动编辑的脏草稿，则绝对禁止用磁盘新内容强行覆盖，而是弹出醒目的「文件在外部已被修改」冲突横幅，提供「保留我的修改」与「放弃并重载」双向选择，将决策权完全交给用户。

### ④ 顶栏操作栏纯图标化收口（`FilePreviewView.tsx`）

- 手机端屏幕视口极窄，原先顶部右侧并排堆叠带文字的「编辑」与「添加到对话」按钮，在文件名较长或展示分支/git 状态时会产生严重的横向挤压与标题折行。
- 将顶部操作按钮全面收敛为标准 28px（`h-7 w-7`）纯图标按钮：
  - 「编辑」收敛为 `<Pencil size={13} />`，配备 `aria-label="编辑文件"`；
  - 「添加到对话」收敛为 `<MessageSquarePlus size={13} />`，配备 `aria-label="添加到对话"`；
  - 仅纯文本可编辑文件才展示编辑图标；图片、二进制文件、草稿恢复中不显示；
  - 进入编辑态后，顶部右侧切换为实色「保存」与幽灵「退出」文本按钮，因编辑态隐藏了其他只读动作，头部空间自然宽裕。

### ⑤ 编辑态 git gutter 行级变更可视化（跨端同构，`CodeEditor.tsx`）

- **口径全量复用**：编辑态行号列复用只读预览 `sourcePreview.ts` 的同一套 `diffRows.computeLineDiff` 计算，行号每行通过 `gutterKind` 取 add/mod/del，挂载 `.pv-diff-gutter-add/mod/del`（绿 add / 琥珀 mod / 红 del，`inset 2px 0 0` 不占布局宽度）；
- **几何与位置完全对齐**：行号列内边距下沉至单行，色条绘制在行号列最左缘，与只读 `CodeViewer` 的 `.pv-gutter` 几何完全重合，预览与编辑切换时代码起始 X 坐标 0 像素抖动；
- **草稿实时重算的 memo 性能保护**：`Gutter` 为 React `memo` 组件，自定义比较器 `sameLineDiff` 按变更行号集合做深度内容比较；打字过程中虽然每次输入都会重算 diff 产生新对象，但只要产生 diff 的行号集合不变就不重排行号列 DOM，保障大文件打字性能。

---

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `src/main/remote/remoteFs.ts` | 修改 | 新增 `FS_EDIT_MAX_BYTES = 2MB` 在线编辑安全体积上限常量 |
| `src/main/remote/rpcHandler.ts` | 修改 | `fs.read` 支持 `full: true` 全量读与超限拦截；新增 `fs.write` RPC（`assertInside` 会话边界 + `writeFileChecked(settings.fsGuard)` 敏感目录闸口） |
| `src/shared/remote.ts` | 修改 | 扩展公共协议定义，`fs.read` 参数增加 `full?: boolean` |
| `mobile/src/rpc/protocol.ts` | 修改 | 移动端 RPC 协议同步声明 `fs.read` 的 `full?: boolean` 参数 |
| `mobile/src/components/workspace/CodeEditor.tsx` | 新增/优化 | 移动端轻量代码编辑器：透明 textarea + highlight.js 叠层；独立行号列与背景遮蔽；尾行对齐补齐；长文件降级；`lineDiff` 支持与 memo 比较 |
| `mobile/src/components/workspace/FilePreviewView.tsx` | 修改 | 预览/编辑模式切换；全量读取前置流；三层防丢防冲突（草稿快照、离开守卫、外部冲突条）；顶栏按钮纯图标化（Pencil / MessageSquarePlus） |
| `mobile/src/components/workspace/WorkspaceFilesSheet.tsx` | 修改 | 挂载 `leaveGuardRef`：返回文件树、关闭抽屉与系统物理返回全量接入未保存拦截 |
| `mobile/src/pages/SessionPage.tsx` | 修改 | 会话工作区抽屉入口与属性透传对齐 |
| `AGENTS.md` | 追加 | 沉淀第 114 条「移动端工作区代码在线编辑与防丢防冲突保护契约（强制）」；2026-09-28 追加第 235 条「工作区文件预览读盘口径与截断语义契约（强制）」 |
| `mobile/src/components/workspace/HtmlFilePreview.tsx` | 新增（2026-09-28） | 手机端 HTML 文件预览壳：同 `@shared/htmlPreview` 管线；iframe 恒 `sandbox="allow-scripts"`、作者脚本仅在沙箱探测通过时放行、超 2MB 不挂帧、帧底色跟随主题 |
| `src/main/fs/fsService.ts` | 修改（2026-09-28） | 预览读盘口径单点 `PREVIEW_FULL_CAP = 2MB`：≤2MB 整篇 / >2MB 前 2MB + `truncated`；`full` 读不受限；截断按 UTF-8 字符边界裁剪 |

---

## 4. 验证记录

- **全量类型检查（双配置）**：`npm run typecheck`（Node + Web 双配置 + 189 个 hooks-guard AST 守卫），100% 零错误通过。
- **移动端编译与打包**：`cd mobile && npx tsc --noEmit` 零错误；`cd mobile && npx vite build` 5.95s 顺利打包出产物。
- **移动端单测回归**：`cd mobile && npx vitest run`：30 个测试套件、118 项单元测试全量 PASS（含 `MessageBubble.codeScroll.test.tsx` 等复杂交互测试）。
- **服务端远程测试**：`npx vitest run src/main/remote`：10 个测试文件、44 项单元测试全部通过（包含 `remoteFs.test.ts`、`fsBrowse.test.ts`、`deviceRegistry.test.ts` 等）。
- **人工场景验证**：
  - 纯文本文件点击铅笔图标流畅进入编辑态，语法高亮与行号对齐无偏移；
  - 截断预览（>2MB）文件进入编辑前平滑展示全量加载指示（超限则提示回电脑端编辑）；
  - 编辑打字期间关闭抽屉再次进入，草稿原位无损恢复；
  - 有未保存改动时点击返回、关闭或按物理返回键，精准弹出三选确认框，放弃后干净退出、取消后留在原地、保存后成功落盘；
  - 外部修改文件时弹出冲突条，点击「保留我的修改」维持用户输入。

## 5. 手机端本地文件链接直入预览面板（2026-09-17，功能设计遗漏补齐 + PWA 整页刷新修复）

- **背景（实拍反馈）**：手机端点击 AI 正文里的文件链接后，浏览器弹出「是否允许打开」询问，随后打开的还是 CyberSlots 自身、PWA 整页刷新。
- **根因**：手机端此前**没有任何**本地文件链接分流 —— 各 Markdown 渲染面都未传 `urlTransform`，`file:` / 盘符 href 被 react-markdown 默认变换清成空串（点击空 href = 重载当前页），而相对路径（如 `SessionManager.ts:5394`）被放行后按站点相对 URL 解析 → 目标就是 PWA 自己。
- **落地（新增 `mobile/src/components/MobileMdLink.tsx` 统一 `a` 渲染器）**：
  - 本地文件引用（`parseLocalFileHref` 命中：`file:` / 盘符 / 相对路径 + 行号）→ `preventDefault()` + `onOpenFile(path, target)` 打开既有文件预览面板；手机端**没有也不加**浏览器入口（无内置浏览器、无系统浏览器 RPC）。
  - **非网页 href 一律不导航**：白名单外扩展名（`Makefile` / `.rb` / `.ipynb`）、自定义协议（`vscode://…`）、被清空的 `href=""` 全部拦下（宁可不动作，也不让 PWA 被导航走）；仅 `http(s)` / `blob:` / `mailto:` / `tel:` 与页内锚点 `#…` 保持默认锚点行为。
  - 接入面：聊天正文（2026-09-18 起正文渲染抽至 `MdBody.tsx` 的 `Md` 单实现，`MessageBubble.tsx` / `TurnParts.tsx` / `SubagentTranscript.tsx` 均转调，`Md` 内 `a` 渲染器即 `MobileMdLink`）、文件预览（`FilePreviewView.tsx`，同抽屉内切换预览目标并沿用未保存草稿的离开拦截）、计划评审卡（`ApprovalCard.tsx`，由 `SessionPage` 传 `canOpenFileRef`）、赛马产物卡（`RaceArtifactSheet.tsx` 经 `MobileRaceStatusPill` 传宿主会话预览出口）；`RaceDecisionCard.tsx` 所在页面无预览能力，只接渲染器不外跳。
  - 所有相关 `ReactMarkdown` 一律补 `urlTransform={markdownUrlTransform}`（经 `mobile/src/components/mdPlugins.ts` 转出 `@shared/localLinks` 单实现）。
  - `@shared/localLinks` 同步收紧：其它自定义协议（`vscode://file/…`）按 scheme 直接判为非本地文件引用。
- **测试与验证**：`mobile/src/components/MobileMdLink.test.tsx` 8 例（file:/盘符/相对路径命中与回调、白名单外相对路径与空 href / 自定义协议一律不导航、页内锚点与 http(s) 放行）+ `MessageBubble.mdLink.test.tsx` 2 例接线回归（守住「漏补 urlTransform」）；`npx vitest run mobile/src` 127 文件 / 602 用例全绿；`npm run build:mobile` 通过；手机端产物已同步至局域网中继与打包实例目录（`index.html` / `sw.js` / `version.json` 走 no-cache、service worker 不做缓存，刷新即生效）。

## 6. HTML 文件预览入口与预览读盘上限统一 2MB（2026-09-28，功能设计遗漏收口）

- **背景（两条实拍反馈）**：①「手机端打开进入文件预览，没有预览 html 的按钮入口」—— 工作区文件预览此前只给 Markdown 配了「预览 / 源码」切换，`.html/.htm` 只能看源码；②「不要截取吧？不然看不全啊」—— 预览读盘按 512KB 截断，729KB 的 report.html 只渲染出前 512KB 的半截页面。
- **① 读盘口径单点（主进程 `readFilePreview` / `src/main/fs/fsService.ts`）**：预览读上限 512KB → `PREVIEW_FULL_CAP = 2MB`，≤2MB 整篇读、>2MB 只回前 2MB 并置 `truncated: true`；`full = true`（编辑态）读全量且不受该上限约束。桌面 `fs:read` 与手机 `fs.read` 共用该入口，渲染层与移动端**不再**按扩展名自行决定读全文（一度加过、已按「口径单点」回退，杜绝两处口径漂移）。截断点按 UTF-8 字符边界裁剪 —— 末尾替换字符会让字节数反而超上限，撞上 HTML 预览管线 `HTML_PREVIEW_LIMITS.maxBytes` 的 2MB 硬闸口会导致整帧不渲染。
- **② 手机端 HTML 文件预览入口（新增 `mobile/src/components/workspace/HtmlFilePreview.tsx`）**：`.html/.htm` 默认进渲染预览，头部「源码 / 预览」切换与 Markdown 同款；与聊天 HTML 代码块预览同一条管线（`@shared/htmlPreview` 的 `classifyHtmlFence` / `buildPreviewDocument`）与同一套安全边界 —— iframe 恒 `sandbox="allow-scripts"`（不带 `allow-same-origin`）、作者脚本仅在 `probeSandboxEnforced` 通过时放行（否则降级静态快照并在底部提示）、外部资源沿用 `settings.htmlPreviewExternalResources`（默认关）；壳形态为「文件查看器」：撑满容器、文档内部滚动、不量高不夹紧，帧底色跟随预览主题（防白色滚动条槽）。
- **③ 提示语义对齐**：`truncated` 的唯一含义变为「>2MB 只回了前 2MB」—— 桌面 `fpTooLarge` 改「文件过大，仅预览前 2MB」、手机提示条改「文件超过 2MB，预览仅显示前 2MB。」（去掉「点『编辑』会读取完整文件」的旧承诺：>2MB 时手机端编辑同样被拒）。
- **④ 验证**：`src/main/fs/fsService.read.test.ts` 5 例（512KB~2MB 整篇、>2MB 前缀截断、多字节边界不超上限、编辑态不受限）与 `mobile/src/components/workspace/HtmlFilePreview.test.tsx` 7 例（沙箱放行 / nonce 降级 / 超 2MB 不挂帧 / 默认预览与源码切换 / 统一截断文案 / 非 HTML 只发一次默认读）；`npx vitest run src/main/fs src/main/remote src/shared src/main/preview` 79 文件 / 921 例、`npx vitest run src/renderer` 104 文件 / 670 例、`npx vitest run mobile/src/components/workspace/ mobile/src/pages/` 42 文件 / 180 例全绿；`npm run typecheck` 与 `npx tsc --noEmit -p mobile/tsconfig.json` 零错误。
- **行为口诀**：预览读盘只有一处上限 2MB；≤2MB 整篇、>2MB 前 2MB 并明确提示；编辑态 `full` 不受限；截断按字符边界裁。

## 7. 手机端相对文件引用解析通道与预览错误码词典化（2026-10-06，功能设计遗漏补齐）

- **背景（实拍反馈）**：手机端点开 AI 正文里的文件引用（如 `tmp/workflow-icons-compare.html`）报错 `path_not_absolute`，而**桌面端点同一引用正常**。
- **根因（功能设计遗漏，非纯 bug）**：手机端**整段缺失**桌面那条「相对引用 → 工作区绝对路径」解析通道。两端共享的 `parseLocalFileHref` / `looksLikeFilePath` 刻意不要求绝对路径（AI 按工作区相对口径书写引用），相对串被原样透传 —— `MdBody` 行内 chip / `MobileMdLink` → `SessionPage.openFileRefPreview` → `WorkspaceFilesSheet.setDetail` → `FilePreviewView` → `fs.read` / `fs.gitBase` / `fs.exists` → 主进程 `resolveSessionFs` 的绝对路径闸口（`src/main/remote/remoteFs.ts`）一律拒收。桌面端之所以正常，是它在预览前先走 `chatStore.resolveSessionFile` → `fs:resolve` → `resolveWorkspaceFile` 拿到绝对路径；`src/main/remote/` 下对该解析器**零引用**，RPC 分发表里也没有对应方法。
- **① 新增 `fs.resolve` RPC（`src/main/remote/rpcHandler.ts`）**：新增 `resolveSessionPath(meta, raw)` —— 绝对路径直通既有 `resolveSessionFs`；相对路径逐个会话根调用桌面**同一真源** `resolveWorkspaceFile`（先按 root 直拼、不中再全树模糊定位），命中结果**再过一次** `resolveSessionFs` 做边界判定（纵深防御，模糊命中也不越界）；解析语义**不在移动端或 remote 侧另写第二套**。会话无工作区 → `no_workspace`，全根不中 → `file_not_found`。
- **② 只读入口共用解析**：`fsTree` / `fsRead` / `fsExists` / `fsGitBase` 改走 `resolveSessionPath`；**`fs.write` 刻意保持只认绝对路径** —— 启发式匹配出的目标不可作为写入对象（可能覆盖同名文件），写必须由调用方给出确定路径。
- **③ 移动端唯一收口点（`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`）**：新增 `openDetailFile()` —— 绝对路径**零 RPC 直通**（文件树 / 变更清单走这条，行为不变），相对路径先经 `fs.resolve` 换成绝对路径再进预览。之所以收在这一处：手机端有多条入口能带相对路径进来（行内代码 chip、Markdown 链接、审批卡 / 赛马产物正文链接、预览内 `.md` 的本地链接），散在各入口修会漏。
- **④ 预览错误码词典化（`mobile/src/rpc/errors.ts`）**：主进程 `fs.*` 用英文原因码表达失败（`file_not_found` / `path_not_absolute` / `path_outside_workspace` / `no_workspace` / `file_unavailable`），此前**原样显示**成预览错误条。现按已知码翻成词典文案（`file_not_found` → `fileOpenNotFound`；`path_not_absolute` / `no_workspace` / `file_unavailable` → `fileOpenUnavailable`；`path_outside_workspace` → `fileOpenOutsideWorkspace`，见 §9；`file_too_large` → `htmlPreviewTooLarge`），未知码仍回落原文以保住诊断线索。
- **⑤ 失败提示必须点名是哪条引用（契约 362）**：主进程 `file_not_found` 与 `file_attachment` 失败时在 `RemoteError.data.path` 回带出错的那条引用，手机端提示与发送失败提示据此点名（`error.data.path` 优先，旧桌面回落调用点已知的 `raw`）。此前只给一句「找不到该文件」，用户无从区分「引用写错 / 文件被删」与「解析功能又坏了」。
- **⑥ 顺带收口**：发送侧 `file_attachment` 失败此前会被图片附件分支的 `includes('attachment')` 先接住，误报「图片过大或格式不支持」（真实原因通常是引用已不在工作区内 / 文件被删）—— 现 `file_attachment` 判定前置并点名出错胶囊。
- **⑦ 验证**：`src/main/remote/rpcHandler.fsResolve.test.ts` 12 例（真实临时工作区：绝对直通 / 相对直拼 / 模糊命中 / `..` 逃逸被拒 / 不存在 → `file_not_found` / 无工作区 / NUL 注入 / `fs.write` 仍拒相对 / 三个只读入口接线 / `data.path` 回带）、`mobile/src/components/workspace/WorkspaceFilesSheet.resolve.test.tsx` 5 例（相对先解析且读盘用解析结果、绝对零解析、失败点名、`data.path` 优先、旧桌面 `method_not_found` 不崩）、`mobile/src/rpc/errors.test.ts` 5 例（已知码翻译、未知码回落、zh/en 齐备）。**契约 203 能红自检**：解析器改恒走绝对分支 → 主进程 7/10 红；收口点短路 → 移动端 3/4 红；去掉 `data.path` → 1 红；拆掉移动端点名 → 2 红；还原即绿。另做**全量审计**：把全部会话消息里出现的相对路径引用中磁盘真实存在的 2303 个逐个喂给真解析器，**2302 个解析成功**（唯一未命中为目录，而该 RPC 只认文件），确认解析器无缺陷。
- **行为口诀**：相对引用在**主进程**解析、语义与桌面同源；只读入口吃相对路径，**写入口只认绝对**；失败提示必须点名是哪条引用。

## 8. 被 Markdown 转义吞掉分隔符的绝对路径窄恢复（2026-10-08，功能设计遗漏补齐）

- **背景（实拍反馈）**：用户附手机端截图提问「这个 md 不在工作区？手机端无法查看。不在工作区的无法查看合理吗？」—— 该报告文件实际就在会话工作区根内（根内点文件 `<工作区根>\.报告.md`），手机端点开却打不开；真正在**工作区外**的文件依旧不可查看（那是远程 RPC 面的设计内安全边界），本次纠正的是「根内文件被误判为区外」的假阴性。
- **根因（功能设计遗漏，非纯 bug）**：§7 的解析通道只规划了「相对串解析」与「绝对路径直通」两种输入形态，漏了第三种 —— **被 Markdown 转义改写的绝对路径**。CommonMark 会吞掉链接目的地中 `.` 前的反斜杠：AI 正文按根内点文件写 `<工作区根>\.报告.md`，经 remark 渲染链后变成 `<工作区根>.报告.md`（根前缀与文件名粘合、分隔符消失），手机端消费的是渲染后的 href，于是这个「合法根内文件」在边界闸口前就变成了「工作区外路径」。实测 remark-parse：`[x](D:\\…\\.dsh-desktop-gap.md)` → `D:\\…\\cyberslots.dsh-desktop-gap.md`（`.` 前反斜杠被吞）。真机日志实证（`main-2026-10-07.jsonl`）：全天 12 条 `fs.*` `-32602` 恰为 4 组 `fs.read` / `fs.gitBase` / `fs.exists` 三连（08:29:09 与 13:54:24 / 13:54:40 / 13:54:47），其中 13:54 的三组落在报告消息（13:50:14）之后约 4 分钟内、与用户连续点按吻合；且全天 20001 条 `rpc ok` 中 `fs.resolve` **零调用** —— 绝对路径不经解析分支、直接撞边界闸口的签名。
- **① 主进程单点窄恢复（`src/main/remote/rpcHandler.ts` 的 `resolveSessionPath`）**：绝对分支在 `path_outside_workspace` 后，仅当目标以 `remoteFsKey(root) + '.'` 开头时构造候选 `join(root, 尾部)`，且**必须同时满足**「精确存在」（`resolveWorkspaceFile` 命中且 `remoteFsKey` 与直拼结果全等 —— 模糊兜底不算）与「复过 `resolveSessionFs` 边界闸口」才返回；任一不满足原样重抛。恢复只可能落在根内，**不放松工作区边界**。
- **② 消费端零改动**：手机端仍只走绝对路径直通（`openDetailFile` 零 RPC），恢复完全收在主进程单点 —— 与 §7「解析必须落在主进程」同一纪律。（桌面端遇同名形态同样不出预览：普通点击对「绝对但不在工作区内」的路径走 `openExplorer` 兜底 —— `linkActions.activateLocalFileLink` 的 `absolute && !inside` 分支；本轮**只修手机端链路**，桌面侧如需同款恢复另行评估。）
- **③ 验证**：`src/main/remote/rpcHandler.fsResolve.test.ts` 新增 2 例（粘合形态恢复成根内点文件且可直接 `fs.read` 闭环；不存在的粘合目标仍报 `path_outside_workspace`），该文件 **14 例全绿**；**契约 203 能红自检**：移除恢复分支 → 粘合用例精准转红（`path_outside_workspace`），恢复即绿。
- **行为口诀**：绝对路径被 Markdown 转义粘合后，只按「根前缀 + 精确存在」窄恢复；模糊兜底与边界闸口一个都不能少。

## 9. 工作区外文件预览拒绝提示收口（2026-10-26，功能设计遗漏收口）

- **背景（实拍反馈）**：用户附手机端截图问「为何无法打开这个对话的文件」，随后确认「那就不支持访问，为了安全。但你把提示做好」。截图中的 `/tmp/analysis.md` 在主机上实际存在，手机端按既有远程文件边界拒绝读取；但预览错误条只显示「无法打开该文件：{path}」，既没有解释区外限制，也把占位符原样暴露给用户。
- **根因（功能设计遗漏，非纯 bug）**：§7 的预览错误码词典只规划了 `fileOpenNotFound` / `fileOpenUnavailable` 这类泛化失败态，把 `path_outside_workspace` 也并入通用「无法打开」；而桌面端对同一场景已有独立的 `fileLinkOutsideWorkspace` 文案。手机端缺少「工作区外」这一可解释状态，且 `FilePreviewView` 生成错误文案时未传 `path`，违反契约 362「失败必须点名引用、原因码必须词典化」。
- **① 安全边界不变（`src/main/remote/remoteFs.ts`）**：`resolveSessionFs` 继续只允许绝对路径落在当前会话工作区根内；`/tmp` 等区外文件仍被 `path_outside_workspace` 拒绝，读写、附件、目录浏览权限均未放宽。用户已明确选择「不支持访问」。
- **② 专用原因与路径点名（`mobile/src/rpc/errors.ts` / `FilePreviewView.tsx`）**：`path_outside_workspace` 改映射到专用 `fileOpenOutsideWorkspace`；预览读盘失败时把真实 `path` 传入 `rpcErrorMessage`，并优先消费主进程 `RpcError.data.path`。缺少路径参数时回落调用方兜底文案，禁止把 `{path}` 或英文原因码直接显示给用户。
- **③ 双语文案（`mobile/src/i18n/{zh,en,types}.ts`）**：中文提示「此文件不在当前对话的工作区内。为保护电脑文件，手机端仅支持打开工作区内的文件：{path}」，英文同构；手机端专有键在 zh / en / types 三处齐备。
- **④ 验证**：定向 `mobile/src/rpc/errors.test.ts`、`mobile/src/components/workspace/FilePreviewView.deleted.test.tsx`、`test/i18nParity.test.ts` 共 **3 文件 / 17 例全绿**；新增用例在旧实现上 **5 条精准转红**（区外原因缺失、`data.path` 未消费、缺参数仍露占位符、英文原因缺失、完整预览仍显示 `{path}`）。`npm run typecheck`（node / web / mobile / tests）四段通过，`git diff --check` 通过；按契约 417 **未跑全量**。`scope:check` 受并发会话 13 个无关在途文件影响未通过，本对话 7 个文件均在允许面内。**待用户实测**：手机端更新后点击区外文件，应看到明确安全原因与真实绝对路径，且不再出现 `{path}` 或 `path_outside_workspace`。
- **行为口诀**：区外文件继续拒绝；提示必须说明「工作区外」并点名真实路径；`{path}` 与机器码绝不外露。

## 10. 工作区外只读文件预览提示（2026-12-23，功能设计遗漏补齐）

- **背景与判据**：工作区外受管产物文档（如 `.claude/plans/*.md`）按契约 545 写隔离只能只读预览，但移动端此前只静默隐藏编辑铅笔，没有任何「只读」标识或原因说明。判据为**功能设计遗漏补齐**：边界不放宽，补齐提示。
- **实现（`FilePreviewView.tsx` / `mobile/src/i18n/{types,zh,en}.ts`）**：加载完成且非二进制/非图片时，文件信息栏显示 12px 纯装饰 `Lock`（`aria-hidden`），下方单行中性横幅「工作区外文件，仅支持只读预览」承担读屏文案；`showReadOnlyHint` 需同时满足 `readOnly && !loading && !error && !!data && dataKey === fileKey0 && !data.binary && !data.imageUrl`，新增 `dataKey` 并在每次 `setData` 同步更新，防止切文件首帧用旧文本误闪只读提示。
## 11. 对话直达文件一步返回对话与返回栈竞态收口（2026-12-30，交互收口 + 纯实现缺陷修复）

- **背景与判据**：手机端从对话直达打开文件（气泡文件胶囊、行内 chip、Markdown 本地链接）后按系统返回或 UI「← 返回」，此前一律先退回文件树再按一次才关抽屉 —— 与用户「从哪来、回哪去」的预期相反。判据为**返回落点收口（功能优化）**：文件树 / 变更列表入口的既有两段式返回、抽屉开合、脏草稿守卫与工作区边界全部保留；同批跨引擎审核发现的返回栈与首挂竞态属**纯实现缺陷修复**（活跃避坑表已满 30 行且为单次实现自纠，按黄金判据未登记）。
- **① 返回落点按入口分流（`WorkspaceFilesSheet.tsx` 的 `openedDirectRef`，纯瞬态 ref、零新状态）**：从对话直达打开且详情**实际提交**后置位，此时 UI「← 返回」、系统返回与「磁盘文件确认被删关闭」全部**一步关抽屉回对话**；从文件树 / 变更列表点入（`openedDirectRef = false`）仍先回列表再关抽屉；正文内链跳转保留该标记（同样一步回对话）；`fs.resolve` 失败 / 取消与列表入口一律复位，避免失败标记污染后续列表打开的返回行为。
- **② 返回栈拦截帧重装（`detailBackPoppedRef` / `detailBackRearm`）**：系统返回弹出未保存确认后，用户取消或保存失败仍停留在详情时递增重装键，让 `workspace-file-detail` 拦截帧重新压栈（`useBackIntercept` 新增重装依赖，`FilePreviewView` 经新增的 `onLeaveAborted` 上报中止），杜绝「第二次系统返回直接绕过脏草稿守卫」。
- **③ 首挂与退场竞态**：`StrictMode` 首挂 `open=true` + `openFile` 时按 `activeResolveRef` 的 nonce 幂等重放被 cleanup 作废的 `fs.resolve`（否则首挂直达请求被吞、抽屉停在列表）；`false→true` 重开改按 `prevSheetOpen` 在渲染期同步清旧 detail，保证父页 `workspace-files` 先压栈，修「子详情拦截先于父页压栈」造成的返回栈倒置；`close()` 不再提前 `setDetail(null)`，消除 240ms 收场动画期间闪回文件树；被删关闭路径直调 `onClose()` 而非 `close()`，避免干净态误弹未保存确认框。
- **验证与待实测（按契约 417 未跑全量）**：`WorkspaceFilesSheet.resolve.test.tsx` 由 5 例扩到 **13 例**（直达一步回对话、列表入口两段式、失败标记不复用、脏草稿取消后仍拦截、`StrictMode` 双 setup 重放、重开不残留旧 detail），`chatStore.changePreview.test.ts` 补单轮信号用例（16 例）；定向 3 文件（含桌面 `WorkspacePanel.multiTab` 21 例）**50 例全绿**（文档回合复跑）。**待用户实测**：① 对话里点气泡文件胶囊打开文件 → 系统返回 / 「← 返回」一步回到对话；② 从文件树 / 变更列表点入 → 先回列表，再按一次才关抽屉；③ 预览内点 Markdown 内链跳另一个文件后返回 → 仍一步回对话；④ 编辑出脏草稿后按返回出现确认框，点「取消」后再按返回仍会再拦一次；⑤ 打开文件后立刻关闭抽屉，收起动画期间不闪回文件树。
- **行为口诀**：「返回按入口分流 —— 从对话来的回对话、从列表来的回列表；拦截帧被弹出过就必须重装；重开抽屉要保证父页先压栈」。

> [← 返回总览](../index.md)
