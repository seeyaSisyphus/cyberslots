# 4.306 命名工作区显示名与空名兜底单一真源（`@shared/workspaceName` 下沉 · 双端新建弹窗不再预填首目录名 · 留空一律落 `alpha + beta` · 契约 318）

> 对应源码：`src/shared/workspaceName.ts`（新建）、`src/shared/workspaceName.test.ts`（新建）、`src/main/workspace/workspacePaths.ts`、`src/main/engine/SessionManager.ts`、`src/renderer/src/components/WorkspaceDialog.tsx`、`src/renderer/src/components/WorkspaceDialog.test.tsx`、`src/renderer/src/i18n/domains/workspace.ts`、`mobile/src/components/WorkspaceCreateSheet.tsx`、`mobile/src/components/WorkspaceCreateSheet.test.tsx`、`scripts/check-reuse.mjs`。

---

## 一、用户诉求与设计根因

用户在手机端新建工作区后提问：

> 「手机端创建新 workspace 对话，workspace 名字怎么就以一个项目命名？桌面端逻辑对的，手机不对？不是复用的逻辑吗」

排查确认：**复用的只有「工作区实体怎么落库」，「名字从哪来」从来没有共享过** —— 同一条命名规则在三个位置各写了一遍，且已经漂移。

### ① 根因（功能设计遗漏：命名规则三处独立实现 + UI 承诺与落库分叉）

| 位置 | 实现 | 空名兜底 |
| :--- | :--- | :--- |
| 主进程 `workspacePaths.workspaceDisplayName` | `node:path.basename(r) \|\| r` 以 ` + ` 连接 | —— |
| 主进程 `SessionManager` 目录公告 label | **内联再抄一遍** `members.map((m) => basename(m) \|\| m).join(' + ')` | —— |
| 手机端 `WorkspaceCreateSheet.autoName` | `@shared/format.baseName` 版（磁盘根等边界处理与上面不一致） | 交给主进程 |
| 桌面端 `WorkspaceDialog` | 渲染层自算 `pathBaseName(folders[0])` | **首目录名** |

而两端弹窗还各自决定「要不要把首个目录名预填进名称框」，于是手机端形成如下因果链：

1. 选中首个目录 → `setName(baseName(newDirs[0]))` 把目录名预填进名称框；
2. 名称框不再为空 → 「留空将自动命名为 `alpha + beta`」这条提示与 placeholder 预览**永远不可达**；
3. 提交时 `name` 非空 → 命中主进程 `req.name` 分支 → 工作区名被钉成**第一个目录的项目名**。

即 **UI 承诺（`alpha + beta`）与实现（单目录名）相反**。桌面端代码上同样预填（同病），只是它当时没有那句承诺、观感上不刺眼；两端在「新建工作区」这条路径上其实是一致的错。

---

## 二、设计选型：命名交回唯一真源，双端一律不预填

确立**「空名 = 自动按目录集合命名」**的唯一语义，并把这条规则下沉为跨端单一真源：

- 新增 `src/shared/workspaceName.ts`（纯函数，零平台依赖，经 `@shared` 别名双端复用）：
  - `workspaceDisplayName(roots)`：各目录基名以 ` + ` 连接（`alpha + beta`），基名取 `@shared/format.baseName`，磁盘根 `C:\` 归一为 `C:`；
  - `resolveWorkspaceName(name, roots)`：**空名兜底唯一入口** —— 显式名（去首尾空白）优先，留空则回落目录集合自动名。
- **双端弹窗一律不预填目录名**：名称框保持为空，空名时实时预览将落库的自动名；提交时把名称**原样下发**（可为空串），命名由主进程单点裁决，杜绝「弹窗自己算一套、主进程再算一套」两处判据分叉。

---

## 三、落地细节

### ① 共享真源下沉（`src/shared/workspaceName.ts`，新建）

```ts
/** 自动显示名：各目录基名以 ` + ` 连接（顺序保留，重名时由 UI 悬浮展示完整路径区分）。 */
export function workspaceDisplayName(roots: string[]): string {
  return roots.map((r) => baseName(r) || r).join(' + ');
}

/** 空名兜底唯一入口：显式名（去空白）优先，留空则回落目录集合自动名。 */
export function resolveWorkspaceName(name: string | undefined, roots: string[]): string {
  return name?.trim() || workspaceDisplayName(roots);
}
```

### ② 主进程侧两处副本收敛（`src/main/workspace/workspacePaths.ts` / `src/main/engine/SessionManager.ts`）

- `workspacePaths.workspaceDisplayName` 删除本地 `node:path.basename` 实现，改为**具名转出**共享实现（`export { workspaceDisplayName }`），既有调用点与单测不受影响；`basename` 从 `node:path` 导入中移除；
- `SessionManager.workspaceCreate` 的空名兜底由 `req.name?.trim() || workspaceDisplayName(roots)` 改为 `resolveWorkspaceName(req.name, roots)`；
- `SessionManager.sessionWorkspaceUpdate` 的目录公告 label 由内联 `members.map((m) => basename(m) || m).join(' + ')` 改为 `workspaceDisplayName(members)`（第三处副本消除），`basename` 从该文件导入中移除。

### ③ 桌面端 `WorkspaceDialog.tsx`

- `addSelectedFolders` **彻底移除预填**（原 `if (!name.trim() && newDirs[0]) setName(pathBaseName(newDirs[0]))`）；
- 新增空名预览 `autoName = workspaceDisplayName(orderedFolders)`，名称框 `placeholder` 直接使用真实自动名（而非静态文案），其下方实时显示三态提示：已输入 → `workspaceNameUse`（将使用此名称）/ 留空且有目录 → `workspaceAutoName`（留空将自动命名为 …）/ 否则 → `workspaceNamePlaceholder`；
- 重命名模式（`editing`）**不展示**自动名预览与自动名 placeholder —— 服务端 `workspaceRename` 的空名语义是「保留原名」（`name.trim() || current.name`），展示目录名会构成第二处假承诺；
- 提交改为 `addWorkspace(name.trim(), orderedFolders)`，空名不再由渲染层臆造兜底。

### ④ 移动端 `WorkspaceCreateSheet.tsx`

- `addFolders` **彻底移除预填**（原 `if (folders.length === 0 && !name.trim() && newDirs[0]) setName(baseName(newDirs[0]))`）；
- `autoName` 改引共享 `workspaceDisplayName`（原为端内 `folders.map(baseName).join(' + ')` 副本）；
- 提交保持 `{ name: name.trim(), folders: orderedFolders }`，空名交由主进程 `resolveWorkspaceName` 裁决。
- **后续演进（同工作区另一对话，按最新代码描述）**：主目录切换（契约 288，[04-298](04-298-workspace-create-primary-cwd-switching.md)）引入 `primaryFolder` 状态，双端均派生 `orderedFolders`（选中主目录置顶、其余保持原序）；自动名预览与提交一律消费 `orderedFolders` 而非原始 `folders` —— 预览名与实际落库顺序同源，杜绝「预览 `beta + alpha`、落库 `alpha + beta`」的第二处承诺分叉。

### ⑤ 新增 i18n 词条（`src/renderer/src/i18n/domains/workspace.ts`）

`workspaceNamePlaceholder`（留空自动按目录名生成）、`workspaceAutoName`（留空将自动命名为 {name}）、`workspaceNameUse`（将使用此名称创建工作区）中英双档，与移动端既有文案同口径。

### ⑥ 机制兜底（`scripts/check-reuse.mjs`）

将 `workspaceDisplayName` 与 `resolveWorkspaceName` 补入 R1 重复定义 denylist：唯一实现只允许位于 `src/shared`，任一端再次手抄同名函数即 `exit 1` 阻断编译，把「禁止再抄一份」从注释约定升级为机制。

---

## 四、研发契约沉淀

在根目录 `AGENTS.md` 沉淀第 318 条契约：

> **318. 命名工作区显示名与空名兜底单一真源契约（强制）**：工作区自动显示名（`workspaceDisplayName`）与空名兜底（`resolveWorkspaceName`）唯一实现在 `@shared/workspaceName`，主进程落库、目录公告 label 与双端新建弹窗预览一律消费它，严禁任一端再内联 `basename(...).join(' + ')` 或自造 `name || 首目录名` 兜底；新建工作区弹窗（桌面 `WorkspaceDialog` / 移动端 `WorkspaceCreateSheet`）**严禁把首个目录名预填进名称框** —— 名称留空即按目录集合自动命名（`alpha + beta`），预填会让「留空自动命名」这条路径永远不可达并造成 UI 承诺与落库结果分叉；提交时名称原样下发（可为空串），命名由主进程单点裁决。

---

## 五、验证结果

1. **新增/扩展单测全绿（36 项）**：
   - `src/shared/workspaceName.test.ts`（17/17 PASS）：自动名（顺序保留 / 正反斜杠 / 尾分隔符 / 磁盘根 `C:\`→`C:` / POSIX 根 / UNC / 中文 / 深路径）与空名兜底判据（`undefined` / 空串 / 纯空白一律回落自动名，显式名仅去首尾空白）；
   - `src/renderer/src/components/WorkspaceDialog.test.tsx`（6/6 PASS）：选目录后名称框保持为空（**核心回归断言**：不得等于首个目录名）、空名实时预览 `alpha + beta`、空名提交原样下发空串、显式名原样带出、先选目录→清空名称→再选目录仍为空；
   - `mobile/src/components/WorkspaceCreateSheet.test.tsx`（7/7 PASS）：同款命名断言 + 主目录切换联动自动名（`beta + alpha`）；
   - `src/main/workspace/workspacePaths.test.ts`（6/6 PASS）：转出后主进程既有行为不回归。
2. **可失败性自检（契约 203）**：把历史预填逻辑注入回两端弹窗，两端各 3 条命名断言精确转红（`expected 'alpha' to be ''`），还原后全绿 —— 证明断言真能捕获该缺陷，而非空转。
3. **静态检查与守门门禁**：
   - `node scripts/check-reuse.mjs` / `hooks-guard.mjs` / `ui-guard.mjs` 全部 0 违规；
   - `npm run typecheck:mobile` 0 错误；
   - 关联回归面 14 个套件 143 项全绿（`projectGroups` / `HomePage.worktree` / `HomePage.workspaceGroup` / `settingsProjection` / `projectList` / `rpcHandler.workspaceBroadcast` / `NewSessionView` / `workspaceContext` 等）。
4. **验收方式（待用户实测）**：手机端新建对话 → Workspace 卡 → 选两个目录，期望名称框**为空**且下方显示「留空将自动命名为 `A + B`」，直接创建后工作区名为 `A + B` 而非 `A`；桌面端同一路径给出同一名字。
