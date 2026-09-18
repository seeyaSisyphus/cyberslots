# 4.237 跨端工作区与项目路径展示基名单一真源与盘根防空收口 · 根治 Windows 磁盘根 C:\ 与尾部分隔符路径致侧栏等处标题空白 · 统一 @shared/remote pathBaseName · 桌面侧栏/新建/归档/总控台/全局搜索/文件树/工作区弹窗与移动端搜索/终端/项目分组全链路收拢 · opencode 目录入参卡片标题防空 · 契约 185

> 对应源码：`src/shared/remote.ts`、`src/renderer/src/workspaceContext.ts`、`src/renderer/src/workspaceContext.test.ts`、`src/renderer/src/components/Sidebar.tsx`、`src/renderer/src/components/Sidebar.grouping.test.tsx`、`src/renderer/src/components/NewSessionView.tsx`、`src/renderer/src/components/ArchivedView.tsx`、`src/renderer/src/components/mission/SessionCard.tsx`、`src/renderer/src/components/GlobalSearchDialog.tsx`、`src/renderer/src/components/workspace/FileTree.tsx`、`src/renderer/src/components/WorkspaceDialog.tsx`、`mobile/src/pages/projectGroups.ts`、`mobile/src/pages/projectGroups.test.ts`、`mobile/src/components/SearchSheet.tsx`、`mobile/src/components/TerminalOverlay.tsx`、`src/main/remote/rpcHandler.ts`、`src/main/engine/opencode/OpencodeAdapter.ts`、`AGENTS.md`

---

### 一、背景与问题根因

#### 1. 用户报障现象：侧栏项目名显示为空白
用户在使用客户端时反馈报障（附侧栏截图）：「为什么项目名显示不出来呢，是字体的问题吗？」。
从截图中可见，侧栏 Project 组内有会话正常显示（如 `C盘垃圾清理`），但在上方折叠栏目组头中，仅显示了一个文件夹图标，右侧原本应该展示项目名（文件夹名称）的位置完全是一片空白。

#### 2. 根因剖析：脆弱的路径切割与空值合并运算符（`??`）漏洞
经系统性排查，该问题并非字体缺失、渲染异常或字符编码问题，而是**全应用各端在从工作区或文件路径派生展示名称时缺少针对磁盘根路径与尾部分隔符路径的规范化设计，属于功能设计遗漏与多端一致性收口**：

1. **`split.pop()` 在尾部斜杠下的致命缺陷**：
   在旧版 `src/renderer/src/components/Sidebar.tsx` 中，根据工作区目录（`cwd`）计算项目组名称的代码如下：
   ```ts
   // 旧版写法
   const cwd = rawByKey.get(k) ?? k;
   return { cwd, name: cwd.split(/[\\/]/).pop() ?? cwd, sessions: list };
   ```
   - 当用户直接打开系统磁盘根目录进行操作时（如 Windows 下的 `C:\`）：
     `'C:\\'.split(/[\\/]/)` 会被解析为长度为 2 的数组 `['C:', '']`；
   - 随后的 `.pop()` 提取出的值为末尾的**空字符串** `''`；
   - JavaScript 的空值合并运算符（`??`）在且仅在左侧操作数为 `null` 或 `undefined` 时才会触发右侧兜底。对于空字符串 `''`，它属于合法 string 类型，因此不会触发 `?? cwd` 兜底；
   - 最终返回 `{ name: '' }`，在 React 界面中 `<span>{name}</span>` 渲染为空白，导致用户只能看到左侧文件夹图标而看不到任何项目文字。
2. **同类受害场景与跨端实现分叉**：
   - 任何带尾部反斜杠或正斜杠的合法路径（如 `C:\Users\me\proj\`）均会触发同样的问题，被截取为空字符串；
   - 检查全应用代码发现，移动端搜索（`SearchSheet.tsx`）、终端覆盖层（`TerminalOverlay.tsx`）、工作区弹窗（`WorkspaceDialog.tsx`）、新建会话页（`NewSessionView.tsx`）等十余处位置均散落着各自手写的 `p.split(/[\\/]/).pop() ?? p` 或 `split.filter(Boolean).pop()`，不仅存在盘根空名隐患，且在 POSIX 根路径 `/`（`split.filter(Boolean)` 过滤后全空返回空串）场景下同样会出现标题丢失；
   - `OpencodeAdapter.ts` 中针对目录形态入参的工具卡标题，同样因未过滤末尾空串而易退化为无意义字符。

---

### 二、架构设计与核心原则

#### 1. 单一真源原则（Single Source of Truth）
将「从绝对路径/相对路径安全派生用户可见基名」的逻辑收拢至跨端纯函数共享层 `@shared/remote.ts` 中的 `pathBaseName(p: string): string`，双端各业务层一律禁止自行手写脆弱的正则分割与数组提取。

#### 2. 剥尾与自愈回退模型
`pathBaseName` 遵循两段式安全解析：
1. **循环剥离尾部分隔符**：只要字符串长度大于 1 且以 `/` 或 `\` 结尾，连续剥除尾部分隔符，确保提取末段时不受结尾斜杠干扰（如 `C:\Users\me\proj\` → `C:\Users\me\proj`，末段精准提取为 `proj`）；
2. **根目录安全兜底**：若提取出的末段为空（或仅包含分隔符被剥空），自动回退为剥离后的路径本身（`C:\` 剥除尾部分隔符后为 `C:`，末段为空即回退为 `C:`；POSIX 根 `/` 长度为 1 不剥离，末段为空即回退为 `/`），杜绝任何合法路径派生出空字符串。

#### 3. 展示名与身份键严格解耦（Label vs Identity）
- **分组与索引键（`pathKey` / `projectPathKey`）**：保持小写、统一正斜杠与去尾斜杠，用于底层 `Map` 精准归并；
- **底层执行落点（`cwd`）**：严格保持宿主原生路径完整性（Windows 盘根必须保持 `C:\`，包含尾部分隔符），确保主进程 spawn 引擎与 Node.js 读写文件时的路径有效性；
- **展示标签（Display Name）**：仅在 UI 渲染层通过 `pathBaseName` 获取展示文本（如 `C:`），展示名改变绝不影响底层路径存储与索引查找。

---

### 三、核心实现落地

#### 1. 跨端共享纯函数基建（`src/shared/remote.ts` & `workspaceContext.ts`）
在共享模块导出权威纯函数，并由渲染层工作区上下文透出：
```ts
/** 路径显示基名：先剥尾分隔符再取末段（Windows 反斜杠 / POSIX 斜杠通吃）。
 *  侧栏项目组名 / 会话归属名 / 文件树根名等展示位统一走这里，禁止再手写
 *  split(/[\\/]/).pop() ?? p 这类写法 —— 磁盘根（C:\）与任何带尾分隔符的
 *  路径末段都是空串，而「??」兜不住空串（空串不是 nullish），会渲染成
 *  没有标题的空行。末段为空时回退到剥离后的路径本身：C:\ → C:、/ → /。 */
export function pathBaseName(p: string): string {
  let s = p;
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) s = s.slice(0, -1);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (i >= 0 ? s.slice(i + 1) : s) || s;
}
```

#### 2. 桌面端全量路径展示入口收拢
全面替换所有脆弱的 `split.pop()` 散落点：
- **侧栏项目分组名（`Sidebar.tsx`）**：
  ```ts
  const cwd = rawByKey.get(k) ?? k;
  return { cwd, name: pathBaseName(cwd), sessions: list };
  ```
- **新建会话页项目卡块（`NewSessionView.tsx`）**：
  从项目 `cwd` 派生大卡片标题与小胶囊标签时统一调用 `pathBaseName(cwd)`，盘根会话卡清晰呈现 `C:`，hover 完整展示 `C:\`；
- **归档管理页分组（`ArchivedView.tsx`）**：
  归档列表分组项目名统一由 `pathBaseName` 生成；
- **总控台会话卡所属项目（`src/renderer/src/components/mission/SessionCard.tsx`）**：
  卡片左下角项目标识胶囊 `pathBaseName(s.cwd)`；
- **全局搜索项目胶囊（`GlobalSearchDialog.tsx`）**：
  命中会话列表项右侧的项目名元信息胶囊统一调用 `pathBaseName(s.worktreeSource ?? s.cwd)`；
- **工作区文件树（`FileTree.tsx`）**：
  文件树根节点标题、多根折叠栏目及跨工作区拖放文件提示弹窗全面采用 `pathBaseName(wsPath)`；
- **工作区弹窗（`WorkspaceDialog.tsx`）**：
  添加目录列表行渲染与未命名前的默认工作区名称推导采用 `pathBaseName`，内置目录选择器将 `C:\` 作为一行选中时不再呈现空白。

#### 3. 移动端与主进程一致性收口
- **移动端搜索抽屉（`mobile/src/components/SearchSheet.tsx`）**：
  会话结果行右侧的项目胶囊采用 `pathBaseName`；
- **移动端全屏终端（`mobile/src/components/TerminalOverlay.tsx`）**：
  顶部标签栏的项目名推导函数 `cwdBase` 直接替换为 `pathBaseName`；
- **移动端项目分组（`mobile/src/pages/projectGroups.ts`）**：
  `pathBaseName` 逻辑对齐共享规范，末段为空回退为剥离后的路径本身，确保 POSIX 根 `/` 正常显示 `/`；
- **主进程 RPC 处理器（`src/main/remote/rpcHandler.ts`）**：
  `project.list` 返回的项目名称采用 `pathBaseName`，并在剥离尾部斜杠后为空时自动回退原路径；
- **Opencode 适配器卡片标题（`src/main/engine/opencode/OpencodeAdapter.ts`）**：
  工具参数中的目录路径提取标题增加非空过滤（`.filter(Boolean).pop()`），避免目录结尾斜杠导致工具卡标题为空。

---

### 四、研发规范沉淀（`AGENTS.md` 契约 185）

在根目录 `AGENTS.md` 沉淀第 185 条强制约束：
> 185. **跨端工作区与项目路径展示基名（pathBaseName）单一真源与盘根防空契约（强制）**：全应用双端所有从工作区目录（`cwd`）、源码路径（`worktreeSource`）或任意文件路径派生用户可见展示名（侧栏项目组名、新建页项目块、归档分组、总控台会话卡归属、全局搜索胶囊、文件树根名、工作区弹窗目录行、终端标签等）必须统一收拢至 `@shared/remote` 的 `pathBaseName`（先剥离尾部分隔符再取末段，末段为空回退剥离后的路径本身），严禁手写 `p.split(/[\\/]/).pop() ?? p`（在 Windows 磁盘根 `C:\` 或带尾分隔符路径下末段为空串 `''`，`??` 无法兜住空串导致标题空白）；分组索引键（`pathKey`）与执行落点 `cwd` 恒定原样保留，展示名与索引存储绝对解耦。

---

### 五、验证结果

1. **自动化单元测试**：
   - `src/renderer/src/workspaceContext.test.ts`：新增针对 `pathBaseName` 各种边缘情况（`C:\` → `C:`、`C:/` → `C:`、`D:\` → `D:`、`C:\Users\me\proj\` → `proj`、`/` → `/`、`C:\proj` → `proj`）的 7 项单测，全部通过；
   - `src/renderer/src/components/Sidebar.grouping.test.tsx`：新增盘根回归测试，断言 `C:\` 项目组标题为 `C:` 且 `g.projects[0].cwd` 保持原始 `C:\` 不变（27/27 PASS）；
   - `mobile/src/pages/projectGroups.test.ts`：移动端同名函数断言对齐（5/5 PASS）；
   - 全量回归测试：`npx vitest run` 322 个测试文件、2355 项用例 100% 绿灯 PASS。
2. **类型检查**：
   - `npm run typecheck:node` 零错误通过；
   - 移动端 `tsc --noEmit -p mobile/tsconfig.json` 零错误通过。
