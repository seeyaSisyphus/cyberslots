# 4.134 手机端对话导出与多层嵌套弹层系统返回拦截收口

> 对应更新：2026-09-11 追加 · 归属模块：移动端 / 对话管理 / 远程控制 · 涉及端：移动端 PWA / 桌面主进程 RPC · 模块编号：§4.134

## 一、背景与用户诉求

在 CyberSlots 桌面端，会话标题栏的 ⋯ 菜单早已支持「导出对话」（保存为 Markdown 文件）与「导出诊断日志」能力；但在手机端（PWA / 远程 Web 客户端），一直缺少会话导出能力，用户无法在手机上带走完整的对话内容。

用户提出明确诉求：
> **「手机端也需要导出对话的功能，支持选择文件导出位置和文件名，页面要美观优雅」**

进一步地，在实机测试多层嵌套抽屉时，用户截取画面反馈系统返回键（Android 物理返回/侧滑手势）在嵌套子弹层场景下的严重交互穿透缺陷：
> **「按系统返回键，导出弹框关了，选择目录的没关。应该是关选择目录的吧」**

---

## 二、根因分析

### 1. 手机端会话导出能力缺失与存储环境异构性
- 手机端消息流采用**渐进式窗口加载**（`msgWindow`），界面上通常仅持有一小段尾部消息，客户端内存中缺少完整对话历史，必须由主进程 SSOT 权威源统一提供全量数据；
- 手机端运行在移动端浏览器与独立 PWA 环境中，文件保存途径与传统桌面端（`dialog.showSaveDialog`）截然不同，需要同时兼顾：
  - **保存到当前手机**：移动端现代 File System Access API（`showSaveFilePicker`）选择本地文件夹、iOS Safari 的 Web Share API（`navigator.share` 保存至「文件」应用）以及标准 Blob 下载回退；
  - **保存到电脑主机**：通过远程 RPC 直接写入桌面端磁盘指定目录，需要可视化目录浏览（`FolderBrowser`）与服务端路径穿越防护及敏感目录闸口（`fsGuard`）校验；
- 缺乏美观自适应的导出设置面板与多格式过滤能力（Markdown / JSON / 纯文本，以及思考过程与工具调用明细的按需过滤）。

### 2. 多层嵌套弹层系统返回键拦截穿透缺陷（功能设计遗漏）
- **子组件缺少自包含返回拦截**：通用的全屏/贴底目录选择器 `FolderBrowser.tsx` 自身此前未内置 `useBackIntercept`；当被外层抽屉（如 `ExportSheet.tsx`）嵌套唤起时，若外层未能精确压栈拦截，用户按系统返回键时事件直接穿透至外层父弹层（`SessionPage.tsx` 的 `showExport`），导致外层抽屉被关闭，而子级目录选择器依然孤立悬浮；
- **外层复合判断导致栈条目提前耗尽**：`WorkspaceCreateSheet.tsx` 采用了单条目复合判断 `useBackIntercept(open, () => { if (browserOpen) setBrowserOpen(false); else onClose(); })`。当按系统返回键关闭子级目录浏览器时，整张抽屉的唯一 history 栈条目已被提前出栈消费；用户留在创建工作区抽屉内**再次**按返回键时，拦截已失效，导致直接意外退出了整个应用/页面；
- **部分二级小浮层完全缺失拦截**：`TerminalOverlay.tsx` 内两个 portal 浮层（`showInfo` 设计说明卡与 `showDesk` 桌面终端切换菜单）以及 `UsageStatsTab.tsx` 内的 `ModelSortMenu` 排序菜单均未挂载 `useBackIntercept`，按返回键会直接将外层覆盖层或整页关闭。

---

## 三、架构与核心设计

### 1. 移动端对话导出抽屉（`ExportSheet.tsx`）
遵循 CyberSlots 移动端无硬线、通透优雅的高质感视觉风格，提供贴底抽屉（`Sheet dock`）：
- **顶部统计与操作**：展示会话回合数、消息数与实时计算的导出文件体积统计（KB）；
- **文件导出位置切换**（Segmented Track）：
  - **【📱 当前手机】**：优先调用 `window.showSaveFilePicker` 唤起原生文件保存弹窗，允许在手机文件系统中自由选定保存文件夹；兼容 iOS `navigator.share({ files })`「存储到“文件”」及标准 Blob 下载回退；提供「复制全文」快捷按钮；
  - **【💻 电脑主机】**：展示当前选中的电脑主机目标保存目录，点击「更改目录」唤起 `FolderBrowser` 自由选定电脑上的任意磁盘文件夹，经主进程 `session.exportToHost` 直接写入；
- **自定义文件名与格式联动**：
  - 单行浅底卡片（`bg-bg-panel rounded-2xl`），左侧带当前格式彩色徽标（`MD` / `JSON` / `TXT`），支持自由输入与一键清空；
- **多格式支持**：
  - **Markdown (.md)**：标准大模型对话排版；
  - **JSON (.json)**：包含会话元数据与完整消息列表的结构化数据包；
  - **纯文本 (.txt)**：结构清晰易读的纯文本聊天记录；
- **导出内容定制**：提供「包含思考过程」与「包含工具调用」复选开关；
- **可折叠内容预览**：实时展示前 30 行生成内容与字符统计。

### 2. 后端序列化与 RPC 通道（`sessionExport.ts` & `rpcHandler.ts`）
- **序列化函数扩展**：`src/main/engine/sessionExport.ts` 扩展 `buildSessionExportContent`、`buildSessionJson` 与 `buildSessionPlainText`，支持 `includeThinking` 与 `includeTools` 过滤；
- **`session.exportData` RPC**：主进程直接从 `sessions.getMessages(meta.id)` 获取全量落盘消息，计算格式化文本、建议文件名与默认主机目录（`meta.cwd` 或用户文档目录），不受手机端窗口分页限制；
- **`session.exportToHost` RPC**：安全写入电脑端指定目录，执行路径穿越防御（`relative` 边界检查）与 `assertFsEditAllowed` 敏感目录控制表（`fsGuard`）阻断，落盘后记入审计日志。

### 3. 多层嵌套弹层系统返回键自包含栈式拦截（`FolderBrowser.tsx` 等）
- **子组件自包含入栈契约**：所有具备独立模态遮罩或全屏界面的二级浮层，必须在**组件内部自包含声明 `useBackIntercept(open, onClose)`**，不得依赖外层父组件手动拼凑拦截条件：
  - `FolderBrowser.tsx` 内置 `useBackIntercept(open, onClose, { modal: 'folder-browser' })`；
  - `TerminalOverlay.tsx` 内置 `useBackIntercept(showInfo, ...)` 与 `useBackIntercept(showDesk, ...)`；
  - `UsageStatsTab.tsx` 的 `ModelSortMenu` 内置 `useBackIntercept(open, onClose, ...)`；
- **独立栈帧管理**：`WorkspaceCreateSheet.tsx` 移除 `if (browserOpen)` 复合判断，交由 `FolderBrowser` 独立压栈出栈，根除两次按返回键误退全页面的缺陷；
- **外部调用清理**：清理 `HomePage.tsx`、`CronSheet.tsx`、`WorkspaceSheet.tsx` 与 `ExportSheet.tsx` 中针对 `FolderBrowser` 的冗余外层注册，保持全局栈帧干净精确。

---

## 四、涉及改动清单

| 模块 / 文件 | 改动性质 | 核心改动说明 |
|---|---|---|
| `src/main/engine/sessionExport.ts` | 后端扩展 | 增加 `SessionExportOptions` 接口，支持多格式（Markdown/JSON/纯文本）及思考/工具明细过滤序列化 |
| `src/main/engine/sessionExport.test.ts` | 单元测试 | 新增多格式派发、JSON 结构完整性、纯文本生成与过滤选项测试（6/6 PASS） |
| `src/main/remote/rpcHandler.ts` | RPC 路由 | 实现 `session.exportData` 与 `session.exportToHost`，包含目录校验与 `fsGuard` 拦截 |
| `mobile/src/rpc/protocol.ts` | 类型声明 | 增加 `SessionExportFormat`、`SessionExportDataRequest/Result` 与 `SessionExportToHostRequest/Result` |
| `mobile/src/i18n/types.ts` & `zh.ts` & `en.ts` | 国际化 | 增加导出功能相关的中英文多语言词条（位置/格式/选项/操作/提示等） |
| `mobile/src/components/ExportSheet.tsx` | 新增组件 | 移动端对话导出贴底抽屉，支持双目标存储、自定义命名、格式选择、预览与复制 |
| `mobile/src/components/ExportSheet.test.tsx` | 单元测试 | 针对导出抽屉格式切换、位置切换、电脑保存、文件名修改、复制及返回键拦截进行单元测试（6/6 PASS） |
| `mobile/src/pages/SessionPage.tsx` | 页面接入 | 在标题操作菜单中增加「导出对话」入口，在归档会话顶部工具栏直出导出按钮并挂载 `ExportSheet` |
| `mobile/src/components/FolderBrowser.tsx` | 缺陷收口 | 内部挂载自包含 `useBackIntercept(open, onClose, { modal: 'folder-browser' })` |
| `mobile/src/components/WorkspaceCreateSheet.tsx` | 缺陷收口 | 规范系统返回键拦截为独立栈帧，根除二次按返回键直接退出整个应用的缺陷 |
| `mobile/src/components/TerminalOverlay.tsx` | 缺陷收口 | 为 `showInfo` 与 `showDesk` 二级浮层补充专属 `useBackIntercept` |
| `mobile/src/components/UsageStatsTab.tsx` | 缺陷收口 | 为 `ModelSortMenu` 排序下拉菜单补充 `useBackIntercept` |
| `mobile/src/pages/HomePage.tsx` & `CronSheet.tsx` & `WorkspaceSheet.tsx` | 规范清理 | 清理外层对 `FolderBrowser` 的冗余拦截，避免多重重复入栈 |
| `AGENTS.md` | 规范沉淀 | 沉淀多层嵌套弹层与二级浮层系统返回键自包含入栈契约（第 59 条） |

---

## 五、验证与测试

1. **后端导出单测**：`npx vitest run src/main/engine/sessionExport.test.ts`（6 个用例全部通过）；
2. **移动端导出组件测试**：`npx vitest run mobile/src/components/ExportSheet.test.tsx`（6 个用例全部通过，覆盖多格式、位置切换、文件修改、复制与多层返回键拦截）；
3. **移动端全量测试集**：`npx vitest run mobile/src/components/`（30 个文件 129 个用例 100% PASS）与 `mobile/src/pages/`（15 个文件 42 个用例 100% PASS）；
4. **编译与类型检查**：
   - 移动端 TypeScript 检查：`npx tsc --noEmit -p mobile/tsconfig.json`（零错误零警告）；
   - 双端全量类型检查：`npm run typecheck`（Node + Web 双配置 + 197 个 hooks-guard 文件 100% 通过）。

---

## 六、复制按钮反馈统一（2026-09-21 追加，详见 [§4.259 独立文档](04-259-reuse-parity-gates-and-test-discipline.md)）

- **`ExportSheet.tsx` 接入共享 hook**：删掉本地 `setCopied` + 裸 `setTimeout` + 手写 `haptics.impact`，改接共享 hook `mobile/src/hooks/useCopyFeedback.ts`：`const { isCopied, copy: copyText } = useCopyFeedback(2000)`；按钮文案 `copied ? t('copiedShort') : t('exportCopy')`，失败走 `showToast(t('failed'))`；
- **hook 语义**：`copiedKey / isCopied(key?) / copy(text, key?) / markCopied(key?)`；成功才进反馈态并触发 `haptics.notification('success')`，失败只 `notification('error')`、**不进入反馈态、不谎报成功**；**单槽语义**（换键即接棒，不是多路独立计时）；卸载 `useEffect` 清理定时器（此前裸 `setTimeout` 不清理，且失败也显示「已复制」）；
- **新增用例**：`mobile/src/hooks/useCopyFeedback.test.tsx` 5 例（成功 / 失败 / 无剪贴板 / 单槽接棒 / 挂起定时器数判卸载清理）；
- **同批治理**：`mobile/src/pages/SettingsPage.tsx` 的传输码复制也改走同一 hook（失败抛 `new Error('clipboard unavailable')` 走 toast），并删掉本地 `pad` 改 `import { two } from '@shared/dates'`。
