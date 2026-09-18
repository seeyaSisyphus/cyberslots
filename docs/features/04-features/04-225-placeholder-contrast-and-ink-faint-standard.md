# 4.225 输入框占位符（placeholder）对比度与全端 ink-faint 规范收口

- **问题背景与设计遗漏**：用户在暗色模式下查看「设置 - Web 浏览器」高级设置中的「NTLM/Kerberos 白名单」等输入框时反馈（附实拍照片）：占位符颜色过深、过亮，与已输入的正文文本几乎毫无区别（`*.corp.example.com, intranet.example.com` 极度显眼，直接被误认为系统已默认预填了白名单内容）。经排查，该问题属于**占位符分层设计规范未闭环与 Tailwind 构建层叠优先级覆盖引发的功能设计遗漏**：
  1. **墨色层级倒错**：组件库早期定义的基础输入框样式（`INPUT_CLS`、`MONO_INPUT_CLS`）直接套用了 `placeholder:text-ink-soft`。暗色模式下 `--ink-soft`（`#bcb8af`）与真实正文墨色 `--ink`（`#cecdc3`）仅差 7.4% 亮度，对比度高达 $8.30:1$；不仅与用户已输入的实色正文毫无辨识度，甚至比输入框上方的副标题提示词（`text-ink-faint`，`#969188`，对比度 $5.24:1$）更白更显眼，严重破坏界面视觉层级；
  2. **Tailwind 构建样式靠后覆写生效缺陷**：此前在 `c0bb2b5` 中曾试图通过 `src/renderer/src/styles/index.css` 声明 `.placeholder\:text-ink-soft::placeholder { color: var(--ink-faint); }` 进行统一纠偏；但 Vite/PostCSS 构建时，Tailwind 扫描源码中遗留的 `placeholder:text-ink-soft` 所生成的原子类 `.placeholder\:text-ink-soft::placeholder { color: var(--ink-soft); }` 位于构建产物末尾。在同等特异度（`0,1,1`）下，Tailwind 样式靠后彻底覆盖了 `index.css` 的纠偏规则，导致线上实际依然渲染过亮的 `var(--ink-soft)`；
  3. **移动端缺失基础规则**：`mobile/src/styles/index.css` 此前未声明默认的 `::placeholder` 规则，导致部分未显式声明原子类的输入框退回浏览器默认样式。
- **核心架构：全端输入框占位符统一锁定 ink-faint（WCAG AA 5.24:1）**：
  彻底废除全应用所有 `placeholder:text-ink-soft` 类名，确立 `var(--ink-faint)` 为占位符单一权威色彩标准，并在样式层级与组件层级双重收口：
  1. **底层样式防御收口（`src/renderer/src/styles/index.css`）**：
     - 在全局输入框与文本域占位符规则中加挂 `!important` 兜底：
       ```css
       input::placeholder,
       textarea::placeholder,
       .placeholder\:text-ink-soft::placeholder {
         color: var(--ink-faint) !important;
       }
       ```
     - 确保无论组件层如何书写或构建后置生成何种原子类，占位符色彩恒定锁定为 `var(--ink-faint)`，彻底终结优先级覆盖漏洞。
  2. **移动端基础规则补齐（`mobile/src/styles/index.css`）**：
     - 补齐移动端全局规则：
       ```css
       input::placeholder,
       textarea::placeholder {
         color: var(--ink-faint);
       }
       ```
     - 使移动端原生输入框、文本域与桌面端保持一致的占位符色彩与对比度标准。
  3. **桌面与移动端组件全量清理（彻底消除 `placeholder:text-ink-soft`）**：
     - 全量清理桌面端 20+ 个组件中遗留的 `placeholder:text-ink-soft`，统一迁移至标准 `placeholder:text-ink-faint`：
       - `SettingsWebBrowser.tsx`（`INPUT_CLS` 与 `MONO_INPUT_CLS`，彻底根除 NTLM 白名单输入框伪正文缺陷）；
       - `SettingsVision.tsx`（`INPUT_CLS`、`MONO_INPUT_CLS` 与视觉模型搜索框）；
       - `SettingsDocuments.tsx`（`INPUT_CLS`）；
       - `SettingsExtensions.tsx`（`INPUT_CLS`、`KV_INPUT_CLS` 与 MCP JSON 文本域）；
       - `SettingsRemote.tsx`（`INPUT_CLS`）；
       - `SettingsView.tsx`（上下文回退规则、标题生成模型/URL/Key、Worktree 提示词模板、用量价格表搜索/阈值、文件防护正则、系统 Prompt、CLI 与源码路径等 16 处输入框）；
       - `ArchivedView.tsx`（归档清理搜索框）；
       - `GlobalSearchDialog.tsx`（全局 Spotlight 搜索框）；
       - `PermissionSheet.tsx`（审批备注输入框）；
       - `PlanDocPanel.tsx`（计划批注输入框）；
       - `ScheduledView.tsx`（定时任务 Prompt 文本域）；
       - `SideChatPanel.tsx`（侧聊分支输入框）；
       - `WorkspaceDialog.tsx`（工作区新建与重命名输入框）；
       - `MissionControl.tsx`（总控台搜索框）；
       - `SessionCard.tsx`（总控台追加指令快捷输入框）；
       - `JudgePanel.tsx`（赛马采纳与重审批注文本域）；
       - `RaceSetup.tsx`（赛马任务 Prompt 与指定评委批注文本域）；
       - `FileTree.tsx`（工作区文件树搜索过滤框）；
       - `SessionWorkspaceDialog.tsx`（项目与工作区槽位搜索框）；
       - `SearchSheet.tsx`（移动端会话搜索框，清理 `placeholder:text-ink-soft/70` 迁移至 `placeholder:text-ink-faint`）。
  4. **研发与设计契约强制固化（`AGENTS.md` 契约 162）**：
     - 在根目录 `AGENTS.md` 沉淀契约 162：全应用原生 input、textarea 及受管组件占位符颜色必须严格收敛为 `var(--ink-faint)`，严禁使用 `placeholder:text-ink-soft`；`index.css` 规则加挂 `!important` 强制兜底；移动端同步默认规则，确保暗色下对比度稳定在 $5.24:1$（满足 WCAG AA $\ge 4.5:1$），达成正文、副标题说明与占位符的三级视觉分层。
- **自动化测试与视觉验证保障**：
  - **对比度数学验证**：暗色模式输入框背景为 `#211f1e`，正文 `--ink`（`#cecdc3`）对比度为 $10.27:1$；旧版 `placeholder:text-ink-soft`（`#bcb8af`）对比度高达 $8.30:1$；修复后 `placeholder:text-ink-faint`（`#969188`）对比度为 $5.24:1$；浅色模式 `--bg-input`（`#fffef8`）下对比度为 $5.25:1$；纯白模式 `--bg-input`（`#ffffff`）下对比度为 $4.42:1$；三肤全场景满足清晰辨识度且层次分明。
  - **静态类型与代码复用核查**：执行 `npm run typecheck`，Node 与 Web 双配置零报错通过，`hooks-guard`（495 个文件）与 `check-reuse`（862 个文件）静态守卫全部通过。
  - **构建产物样式校验**：执行 `npm run build`，检查 `out/renderer/assets/*.css` 产物，确认已彻底无 `.placeholder\:text-ink-soft` 原子类生成，且 `.placeholder\:text-ink-faint` 与 `!important` 规则准确就位。
  - **全量测试套件保障**：执行 `npm test`，全量 355 个测试套件、2965 个用例 100% 绿灯通过。

> [← 返回总览](../index.md)
