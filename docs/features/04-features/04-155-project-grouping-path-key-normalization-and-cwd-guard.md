# 4.155 跨端项目路径键规范化与会话分组收敛 · normalizeWorkspacePath 主机源头落盘守卫 · projectGroups 跨端同源比较键 · 根除正反斜杠大小写同目录拆分两个同名分组

> 对应源码：`mobile/src/pages/projectGroups.ts`、`mobile/src/pages/projectGroups.test.ts`、`mobile/src/pages/HomePage.tsx`、`mobile/src/pages/ArchivePage.tsx`、`mobile/src/pages/HomePage.worktree.test.tsx`、`src/main/workspace/workspacePaths.ts`、`src/main/workspace/workspacePaths.test.ts`、`src/main/engine/SessionManager.ts`、`AGENTS.md`

---

### 一、背景与问题根因

#### 1. 业务现象：手机端同一项目分裂为两个同名分组
用户在手机端（PWA / 移动浏览器）使用会话列表（`HomePage`）或已归档列表（`ArchivePage`）时反馈：「为什么手机端项目列表里出现了两个名字一模一样的 cyberslots 分组？一个里面有 2 个会话，另一个里面有 8 个会话，根本没有合在一起」。

#### 2. 根因剖析：跨平台路径来源异构与未归一化字符串键缺陷
排查发现，该问题由两端设计遗漏共同引发：

1. **会话工作区路径（`cwd` / `worktreeSource`）的多源形态差异**：
   - **普通会话**：由桌面文件选择器或 Node.js `fs.realpath` 处理后生成，在 Windows 平台上通常为带有盘符与原生反斜杠的形式（如 `D:\ai-agent\cyberslots`）；
   - **Worktree 隔离会话 / Git 来源**：Git 命令输出及 worktree repoRoot 规范化返回 POSIX 正斜杠形式（如 `D:/ai-agent/cyberslots`）；
   - **历史与选择器来源**：部分会话可能附带末尾斜杠（`D:/ai-agent/cyberslots/`）或盘符大小写差异（`d:\ai-agent\cyberslots`）。

2. **移动端分组键直接使用未归一化的原始路径字符串**：
   - 移动端 `HomePage.tsx` 与 `ArchivePage.tsx` 此前各自独立维护了一套简易的 `groupSessions` 实现；
   - 提取分组键时直接执行 `const key = s.chatMode === 'work' && (s.worktreeSource ?? s.cwd) ? (s.worktreeSource ?? s.cwd)! : '';`，把原始未经处理的路径字符串直接塞入 `Map<string, SessionGroup>`；
   - 在 JavaScript 的 `Map` 中，`"D:\\ai-agent\\cyberslots"` 与 `"D:/ai-agent/cyberslots"` 被判定为两个不同的键，随后在渲染分组标题时又各自通过 `baseName()` 提取末段，最终在界面上渲染出两个外观完全一致（均为 `cyberslots`）但内部会话分裂的重复分组。

3. **主机侧新建会话落盘前缺少路径归一化守卫**：
   - 主进程 `SessionManager.createSession` 在接收前端传入的 `workspace?.folders[0] ?? req.cwd` 时，未对路径表示形态做清洗直接写入 `sessions.json`，导致正斜杠与反斜杠等异构路径在落盘阶段就被持久化下来，成为脏数据源头。

经研判，此问题属于**跨平台路径身份（Path Identity）与会话分组收敛的功能设计遗漏**，需要从移动端分组比较键与主机侧落盘守卫双向闭环治理。

---

### 二、架构重构与核心设计原则

#### 1. 路径身份与展示名称严格解耦（Identity vs Label）
- **分组比较键（Grouping Key）**：必须是确定性规范化的跨平台路径身份，抹平反斜杠、正斜杠、末尾多余斜杠与 Windows 盘符大小写差异；
- **展示标签（Display Label）**：不得简单展示全小写路径，必须保留组内首个（最新活跃）会话原始路径的真实大小写与字符形态，保持用户界面的真实还原感。

#### 2. 跨端同源同口径原则
移动端项目路径键（`projectPathKey`）必须与主机端 `@shared/remote.ts` 中的 `pathKey`、桌面侧栏 `Sidebar.tsx` 及 `project.list` 保持 100% 同源同口径（统一转正斜杠 + 剥除尾部斜杠 + 转小写），杜绝跨端口径再次漂移。

#### 3. 主机源头落盘守卫原则
主机进程在创建会话落盘前，必须通过纯函数 `normalizeWorkspacePath` 将路径收敛为宿主操作系统原生标准形态，从源头上消灭正斜杠与多余分隔符的混入。

---

### 三、核心实现细节

#### 1. 移动端纯函数共享模块（`mobile/src/pages/projectGroups.ts`）
新建轻量无状态纯函数模块，抽离分组与路径解析的核心逻辑：

```ts
/** 原始项目路径：worktree 会话归源项目（worktreeSource），纯聊天为 ''。 */
export function projectRawKey(s: Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>): string {
  if (s.chatMode !== 'work') return '';
  return s.worktreeSource ?? s.cwd ?? '';
}

/** 跨平台路径比较键：反斜杠 → 正斜杠、去尾斜杠、小写（Windows 不区分大小写）。 */
export function projectPathKey(p: string): string {
  let s = p.split('\\').join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s.toLowerCase();
}

/** 路径基名（与 SessionCard 同口径；Windows 反斜杠 / POSIX 斜杠通吃）。 */
export function pathBaseName(p: string): string {
  let s = p;
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) s = s.slice(0, -1);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

export interface ProjectGroup<T> {
  key: string;
  label: string;
  sessions: T[];
}

/** 按位置分组：同目录的不同写法（正反斜杠 / 大小写 / 尾斜杠）合并为一组；
 *  组序由传入的已排序列表自然决定（首见即组序）。
 *
 *  ⚠️ 上方为 2026-09-12 落地时的初始签名（仅项目/聊天两档）。后续按 §4.274
 *  （2026-09-28）升格为「按位置分组」：函数签名扩为
 *  `Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource' | 'workspaceId'>` 并新增
 *  `workspaces: ReadonlyArray<WorkspaceRef>` 入参，分组结果带 `kind`（workspace/project/chat）
 *  与 `workspaceId` / `folderCount` —— 命名工作区实体作为一级位置组优先于 cwd 项目，
 *  `workspaceId` 指向已删实体时回落本节的 cwd 项目分组。当前实现以 §4.274 为准。
 */
export function groupSessionsByProject<T extends Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>>(
  sorted: T[],
  chatLabel = '聊天',
): ProjectGroup<T>[] {
  const groups = new Map<string, { raw: string; sessions: T[] }>();
  for (const s of sorted) {
    const raw = projectRawKey(s);
    const key = raw ? projectPathKey(raw) : '';
    const hit = groups.get(key);
    if (hit) hit.sessions.push(s);
    else groups.set(key, { raw, sessions: [s] });
  }
  return [...groups.entries()].map(([key, g]) => ({
    key,
    label: key ? pathBaseName(g.raw) : chatLabel,
    sessions: g.sessions,
  }));
}
```

> **演进（2026-09-28，§4.274）**：分组键与展示名仍走本节的 `pathKey` / `baseName` 同源口径不变；
> 变化只在**分组优先级**（命名工作区实体优先）与**结果形状**（新增 `kind` / `workspaceId` /
> `folderCount`）。`projectPathKey` / `pathBaseName` 两个端内实现已随契约 185/78 收口为
> `@shared/remote` 的 `pathKey` 与 `@shared/format` 的 `baseName` 直接引用。

#### 2. 移动端页面统一接入（`HomePage.tsx` 与 `ArchivePage.tsx`）
- 彻底移除 `HomePage.tsx` 与 `ArchivePage.tsx` 中冗余的本地 `groupSessions` 逻辑，全量替换为 `groupSessionsByProject`；
- 无论历史落盘会话携带的是 `D:\ai-agent\cyberslots` 还是 `D:/ai-agent/cyberslots`，均在前端聚合成单一 `cyberslots` 分组；
- 折叠状态持久化（`collapsedProjects`）与 DOM `key` 统一改用规范化键 `g.key`，彻底避免同目录折叠状态割裂。
- **2026-10-23 追加：空组显示/隐藏（`appendEmptyPositionGroups`）** —— 新增纯函数从 `settings.workspaces` 与全量会话宇宙（含仅剩归档会话的历史项目）补齐 `sessions: []` 的位置组；仅在首页「隐藏无对话的工作区/项目」开关关闭时调用，默认开启时不调用、只渲染有可见会话的组。桌面同口径见 [04-01 会话与侧栏](04-01-session-sidebar.md) 的视图开关条目。

#### 3. 主机侧落盘守卫（`workspacePaths.ts` 与 `SessionManager.ts`）
在 `src/main/workspace/workspacePaths.ts` 中新增纯函数 `normalizeWorkspacePath`：
```ts
/**
 * 规范化工作区路径表示（纯函数，无 I/O）：
 * - 统一正反斜杠为宿主原生分隔符（Windows 为 \，POSIX 为 /）；
 * - 压缩连续重复的分隔符（例如 foo//bar -> foo/bar）；
 * - 去除末尾分隔符（盘根如 C:\ 或 POSIX 根 / 严格保留）；
 * - 首尾空格裁剪；
 * - 不做 realpath 与大小写修正，保持软链接/大小写原有语义。
 */
export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const sep = path.sep;
  let normalized = trimmed.replace(/[/\\]+/g, sep);
  const isWinRoot = process.platform === 'win32' && /^[a-zA-Z]:\\$/.test(normalized);
  const isPosixRoot = normalized === '/';
  if (!isWinRoot && !isPosixRoot) {
    while (normalized.length > 1 && normalized.endsWith(sep)) {
      normalized = normalized.slice(0, -sep.length);
    }
  }
  return normalized;
}
```

并在 `SessionManager.ts` 的 `createSession` 组装入参时引入拦截：
```ts
const cwd = normalizeWorkspacePath(workspace?.folders[0] ?? req.cwd ?? '');
```
从会话创建的根源上保证落盘的 `cwd` 为合法、标准的原生路径表示。

---

### 四、自动化测试与全量验证

1. **项目分组纯函数单测（`mobile/src/pages/projectGroups.test.ts`）**：
   - 覆盖正反斜杠、末尾斜杠、盘符大小写归一为相同 `projectPathKey`；
   - 覆盖 `projectRawKey` 针对 worktree 会话回溯源项目、普通会话返回 cwd、纯聊天返回空串；
   - 覆盖 `groupSessionsByProject` 将正反斜杠不同写法的会话聚合成一组、正确提取展示标签并维持原有排序首见顺序。
   - 结果：**5/5 PASS**。

2. **首页端到端组件级回归测试（`mobile/src/pages/HomePage.worktree.test.tsx`）**：
   - 注入一条 `cwd: 'D:\\ai-agent\\cyberslots'` 会话和一条 `cwd: 'D:/ai-agent/cyberslots'` 会话；
   - 渲染 `HomePage` 并通过选择器查询分组按钮，断言包含 `cyberslots` 的标题按钮有且仅有 1 个。
   - 结果：**PASS**。

3. **主机侧路径规范化单测（`src/main/workspace/workspacePaths.test.ts`）**：
   - 断言 `normalizeWorkspacePath` 能够正确处理连续斜杠、反斜杠转平台分隔符、去尾部斜杠、空串与盘根保护。
   - 结果：**PASS**。

4. **类型检查与工程级验证**：
   - `npm run typecheck`（Node + Web 双配置）零错误；
   - `mobile` 目录 TypeScript 编译检查零错误；
   - 全改动文件均符合 `.gitattributes` 要求的 LF 行尾约束。

---

### 五、关联模块与规范沉淀

- 关联模块：[04-01 会话与侧栏](04-01-session-sidebar.md)、[04-02 新会话页](04-02-new-session.md)、[04-53 手机 PWA 远程控制主模块](04-53-mobile-pwa-remote-control.md)
- 研发规范沉淀：详见根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 78 条「跨平台项目路径身份与会话分组归一规范（强制）」。
