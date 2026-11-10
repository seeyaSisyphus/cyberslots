# 4.348 双端外部受管产物文档应用内只读预览与写隔离（受管目录白名单 / 敏感凭据拦截 / 相对链接兄弟重写 / 跨端 fs.resolve 与写盘隔离）

> 对应源码：
- 共享层：`src/shared/localLinks.ts`、`src/shared/localLinks.test.ts`
- 桌面端：`src/main/fs/fsService.ts`、`src/main/fs/fsService.resolve.test.ts`、`src/renderer/src/linkActions.ts`、`src/renderer/src/store/chatStore.ts`、`src/renderer/src/components/workspace/WorkspacePanel.tsx`、`src/renderer/src/components/workspace/FilePreview.tsx`、`src/renderer/src/components/workspace/cmFindPanel.ts`、`src/renderer/src/components/MdLink.test.tsx`
- 移动端：`src/main/remote/remoteFs.ts`、`src/main/remote/remoteFs.test.ts`、`src/main/remote/rpcHandler.ts`、`src/main/remote/rpcHandler.fsResolve.test.ts`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`mobile/src/components/workspace/WorkspaceFilesSheet.resolve.test.tsx`、`mobile/src/components/workspace/FilePreviewView.tsx`

---

### 一、用户诉求与设计根因分析

用户在双端（桌面端与移动端）提出两项核心诉求：
1. **“双端都是，有时候引擎生成的文档在引擎目录下，不在项目目录，结果不能 cyberslots 内预览文档，这不合理，怎么设计”** —— 各 AI 引擎在执行规划、复杂研究或多回合拆解任务时，常将计划书、分析报告与中间产物写入引擎自有受管目录（例如 `.claude/plans/*.md`、`antigravity/.../brain/<id>/*.md`、`.codex/sessions/*.md`、`scratch/*`、`browser-payloads/*` 等）。此前，双端的 `fs.resolve` 与 `resolveSessionWorkspaceFile` 严格限定在当前会话的 `workspaceRoots` 内，导致点击 AI 正文或工具卡里的这些外部链接时，双端无法在应用内打开文件预览，退化为系统外部程序唤起甚至直接报错。
2. **“外部文档不开放在线编辑，文件树里的文件编辑器才能编辑吧？”** —— 用户明确确认安全与职责边界：工作区外的外部文档仅作为参考产物，**严禁开放在线编辑**；只有会话工作区文件树内部的文件才允许被编辑与保存回写。

**判据：功能设计遗漏与双端安全访问边界收口**（非纯代码 bug）。

根因是此前把「工作区边界」与「应用内只读预览边界」混为一谈：为防止工作区写盘（`fs.write`）与目录树遍历（`fs.tree`）越界，系统在底层统一卡死了 `isPathInsideAnyRoot`，连只读预览（`fs.read`、`fs.resolve`、`fs.gitBase`）也一并拦截，缺少针对受信任引擎产物目录的精细化白名单放行与写隔离机制。

---

### 二、落地细节

#### 1. 受管产物目录白名单 + 敏感凭据/密钥黑名单（`localLinks.ts`，契约 545）
- **路径折叠与伪装防护**：在 `extractEngineArtifactRoot(rawPath)` 中，无论 POSIX 还是 Windows 路径，必须先折叠 `.` 与 `..`，严格杜绝 `/home/u/.claude/../../etc/passwd` 等路径穿越伪装；POSIX 路径混入反斜杠一律不予放行。
- **放行白名单**：
  - 引擎 dot 目录：`.gemini`、`.claude`、`.codex`、`.kimi-code`、`.kimi`、`.omp`、`.opencode`、`.pi`、`.qoder`、`.dsh`；
  - 非 dot 引擎目录：`.config/opencode`、`.local/share/opencode`；
  - 系统受管产物：`antigravity/accounts/slot-*`、`scratch/*`、`browser-payloads/*`、`remote-uploads`、`remote-attachments`、`pasted`。
- **高危凭据/配置/私钥黑名单拦截**：
  - 文件名黑名单：`antigravity-oauth-token`、`oauth_creds.json`、`auth.json`、`.credentials.json`、`config.toml`、`settings.json`、`mcp.json`、`models.json`、`id_rsa`、`id_ed25519`、`known_hosts`、`cookies*` 等；
  - 前缀黑名单：`.env.*`、`.credentials*` 等；
  - 扩展名黑名单：`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.kdbx`、`*.sqlite*`、`*.db`、`*.bak` 等；
  - 敏感目录段拦截：非安全扩展名且路径段包含 `oauth`、`token`、`credential`、`secret`、`password`、`key` 等一律阻断。

#### 2. 跨端读写闸门彻底解耦（读放行、写与列树锁死工作区）
- **桌面端主进程 IPC**（`src/main/fs/fsService.ts`）：
  - `resolveSessionWorkspaceFile`：若绝对路径不在 `workspaceRoots` 内，调用 `extractEngineArtifactRoot` 判定是否为受管产物。仅当确认为真实存在的受管产物文件时放行返回该路径，其余一律返回 `null`。
- **移动端远程中继 RPC**（`src/main/remote/remoteFs.ts`、`rpcHandler.ts`）：
  - 新增 `resolveSessionReadFs` 与 `resolveRemoteSessionPath`，返回 `{ root, target, inWorkspace }`；
  - **只读预览入口**（`fs.resolve`、`fs.read`、`fs.exists`、`fs.gitBase`、`fileAttachments[]`）接入只读解析；当 `inWorkspace === false` 时，`fs.gitBase` 短路返回空基准 `{ base: null, status: '' }`；
  - **写入口与枚举入口**（`fs.write` 写盘、`fs.read({ full: true })` 编辑全量读、`fs.tree` 目录树）**坚决继续走原 `resolveSessionFs`**，遇区外文件一律抛 `path_outside_workspace`。

#### 3. 双端只读预览 UI 与相对链接重写
- **桌面端**（`FilePreview.tsx` / `WorkspacePanel.tsx`）：
  - `WorkspacePanel` 根据 `!isPathInsideAnyRoot(openFile.path, roots)` 向 `FilePreview` 传入 `readOnly` 属性；
  - `FilePreview` 在 `readOnly` 模式下：隐藏 Pencil 编辑按钮；禁用保存与快捷键；跳过 GitBase 加载；
  - **Markdown 兄弟相对链接重写**：调用 `resolveRelativeSiblingPath(path, props.href)`，将文档内部的 `./walkthrough.md` 或 `notes.txt#L3` 自动拼成该外部受管目录下的绝对路径，使文档间跳转丝滑闭环。
- **移动端**（`FilePreviewView.tsx` / `WorkspaceFilesSheet.tsx`）：
  - `WorkspaceFilesSheet` 对区外文档透传 `readOnly`；
  - `FilePreviewView` 在 `readOnly` 模式下隐藏「编辑」按钮，阻断草稿进入与保存，Markdown 相对链接同样通过 `resolveRelativeSiblingPath` 重写。

---

### 三、验证结果
- **定向单测**：
  `npx vitest run src/main/remote/remoteFs.test.ts src/main/remote/rpcHandler.fsResolve.test.ts src/main/fs/fsService.resolve.test.ts src/renderer/src/components/MdLink.test.tsx mobile/src/components/workspace/WorkspaceFilesSheet.resolve.test.tsx src/shared/localLinks.test.ts`
  → **6 个测试文件 / 103 条用例 100% 全部通过**（只跑了定向单测，未跑全量）。
- **门禁与类型检查**：
  - `typecheck`（node / web / mobile / tests）零错误；
  - `contract-verify` / `agents-md check` 全部通过。

---

### 四、待用户实测
1. 在桌面端对话中点击指向引擎目录的 Markdown 链接（例如 `.claude/plans/xxx.md` 或 `scratch/xxx.md`），验证是否在工作区右侧面板成功打开应用内预览，且上方**不显示编辑按钮**；
2. 在预览文档内部点击相对兄弟链接（如 `./other.md`），验证能否顺畅在应用内切换打开；
3. 在移动端打开引擎目录下的文档，验证是否正常只读预览、不拉取 git diff、无编辑按钮，工作区内正常代码文件仍可正常编辑。
