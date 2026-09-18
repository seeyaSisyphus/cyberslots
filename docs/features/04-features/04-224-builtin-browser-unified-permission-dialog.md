# 4.224 内置浏览器全量权限自绘确认闸与本对话记忆体系

- **问题背景与设计遗漏**：CyberSlots 内置浏览器在 `settings.browser.permissions` 各项权限（打开外部应用 `openExternal`、地理位置 `geolocation`、通知 `notifications`、摄像头与麦克风 `media`、指针锁定 `pointerLock`、全屏 `fullscreen`）配置为询问（`ask`）档位时，底层曾直接调用 Electron 系统的 `dialog.showMessageBox`。当网页请求使用麦克风、获取位置或通过自定义协议拉起外部应用（如 Trae / VS Code / Zoom / Mail 等）时，频繁弹出刺眼脱节的 Windows 原生对话框，严重割裂应用整体设计语言；此前虽曾临时尝试过仅针对 `openExternal` 的定制自绘对话框（`WebExternalOpenDialog`），但存在明显的功能设计遗漏与体验断层：
  1. **权限覆盖残缺**：除外部应用外，地理位置、系统通知、音视频媒体设备、鼠标指针锁定等常规权限依然硬编码弹系统原生框；
  2. **类型误报与歧义**：此前遇到未来新增或未识别的权限类型时，直接将类型名称拼入固定字符串，误报为「想要打开外部应用」，造成严重的认知倒错；
  3. **SSO 客窗权限落单**：在 OAuth / SSO 等场景放行的原生客窗（`popupGuests`）中触发权限请求时缺乏路由机制，直接退化回原生 MessageBox；
  4. **组件与通信通道不通用**：专有类型 `WebExternalOpen*` 与 store 无法复用到其他权限，导致代码冗余与扩展困难。
- **核心架构：统一权限自绘确认闸（`WebPermissionDialog`）**：
  全面废除内置浏览器所有权限请求中的原生 MessageBox 调用，建立主进程策略层、IPC 通信层与渲染层展示层端到端闭环的统一自绘权限闸：
  1. **类型与协议统一抽象（`src/shared/webBrowser.ts` & `src/shared/ipc.ts`）**：
     - 定义通用请求模型 `WebPermissionAsk`：涵盖 `requestId`、`sessionId`、`permission`（`WebPermission` 或任意外部权限字符串）、`origin`、`details`（针对媒体设备包含 `mediaTypes: ('audio' | 'video')[]`）、`external`（外部协议专有上下文，含 `scheme`、`appName`、`url`）；
     - 定义决策类型 `WebPermissionDecision`：`'allow' | 'deny' | 'always-allow' | 'always-deny'`；
     - 统一 IPC 通道为 `IPC.webPermissionAsk`（主进程 → 渲染层推送）与 `IPC.webPermissionAnswer`（渲染层 → 主进程答复）。
  2. **主进程统一拦截中枢与客窗路由（`src/main/webbrowser/WebBrowserService.ts`）**：
     - 在 `sessionFor(partition)` 的 `session.setPermissionRequestHandler` 与协议拉起拦截点统一收敛至 `gatePermission()`；
     - **客窗自动路由**：对于 `popupGuests` 客窗或主视口中触发的任何权限，通过 `findGroupByWebContents` 精准定位其所属的会话 `WebGroup`，自动路由至该会话对应的主窗口或弹出窗（`popup.html`）呈现自绘弹窗，根除原生框兜底；
     - **类型化细分与安全提取**：针对 `media` 权限安全提取 `details.mediaTypes`（音频/视频/音视频兼有）；针对 `openExternal` 尽力从系统注册表提取应用友好名，外链 URL 仅供界面安全截断展示，严禁落盘日志防 Token 泄露。
  3. **四态决策与「本对话 × 权限类型」纯内存记忆**：
     - 弹窗提供「允许（外部协议为打开）/ 本对话一律允许 / 拒绝 / 本对话一律拒绝」四键交互；
     - 记忆键使用命名空间严格隔离：外部协议记为 `ext:<scheme>`，常规权限记为 `perm:<permission>`；
     - 存储于会话对应的 `WebGroup.permDecisions` 纯内存 Map 中，生命周期与 WebGroup 严格绑定：当前对话存续期间同类型请求直接放行或阻断不再弹窗扰民；会话关闭或重置时随组销毁自然清空，杜绝全局持久化引发的安全越权。
  4. **主窗口与独立弹出窗同构双窗覆盖**：
     - **主窗口（React）**：通过 `src/renderer/src/store/webPermissionStore.ts` 管理单例挂起状态，在 `src/renderer/src/components/WebPermissionDialog.tsx` 中自绘呈现：按权限类型自适应匹配 Lucide 图标（`MapPin` 位置 / `Bell` 通知 / `Video` 摄像头 / `Mic` 麦克风 / `MousePointer2` 指针锁定 / `Maximize` 全屏 / `ExternalLink` 外部应用 / `ShieldQuestion` 未知权限），清晰展示来源 Origin 与协议说明，支持 Esc 键与遮罩安全拒绝；
     - **独立弹出窗（Pure TS + HTML）**：在 `src/renderer/popup.html` 与 `src/renderer/src/popup/main.ts` 中实现同构的自绘模态对话框，支持多语言动态词条渲染与四键交互，保证弹出与嵌入两种模式体验完全一致。
  5. **未知权限兜底防误报与双语国际化（`src/renderer/src/i18n/domains/panels.ts`）**：
     - 遇到未知权限时，自适应呈现「想要请求权限」标题并附带该权限的原始技术标识，彻底消除旧版误报为「外部应用」的缺陷；
     - 中英双语（zh / en）完整补齐所有权限类型标题、操作按钮与「本对话一律」的说明词条。
- **自动化测试与验证保障**：
  - 执行 `npm run typecheck`：Node 与 Web 双配置零错误通过，`hooks-guard`（495 个文件）与 `check-reuse` 静态守卫全部通过；
  - 执行 `npx vitest run src/main/webbrowser/ src/shared/ src/renderer/`：115 个测试文件 1113 项用例 100% 绿灯通过；
  - 静态核查确认已彻底移除旧专有文件 `webExternalStore.ts` 与 `WebExternalOpenDialog.tsx`，相关调用与引用全量平滑迁移。

> [← 返回总览](../index.md)
