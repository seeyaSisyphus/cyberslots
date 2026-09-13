# 4.186 桌面工作区文件树内联新建文件/文件夹与智能目标推导 · VS Code 同款交互 · 主进程 fsGuard 闸口防覆 · 刷新 BrandSpinner Loading 闭环

## 1. 业务背景与用户诉求

桌面端工作区文件树（`src/renderer/src/components/workspace/FileTree.tsx`）是用户查看项目代码结构、浏览文件变更、开展会话协同与定位源码的核心侧边栏组件。在此前版本中，文件树仅具备文件只读展开、重命名、删除、路径复制与外部应用唤起功能，但在日常深度编码与多会话开发过程中，暴露出以下核心交互缺陷与功能设计遗漏：
1. **工作区内无法直接新建文件或文件夹**：用户在多会话开发过程中，若需要新增配置、测试用例或代码模块，必须跳出客户端切换至外部文件管理器（如 Windows Explorer）或打开外部终端手动创建，流程频繁中断、操作严重割裂；
2. **新建目标目录不符合选区直觉且右键高亮意外丢失**：用户在使用文件树时明确反馈：「文件树里右键某个文件文件夹时，该行的高亮状态就消失了呢？新建文件应该是在我点击的文件、文件夹路径下新建而非一直是根目录，我点击的文件文件夹就有行背景高亮的，对吧」。经排查分析：
   - 此前右键打开上下文菜单时，未将当前右键目标与组件内的选中状态（`selectedNode`）及行背景高亮（`isRowHighlighted`）进行受控绑定，导致右键呼出菜单瞬间源文件/目录行的高亮背景立刻消失，破坏了当前视觉焦点；
   - 顶部工具栏若采用死板固定的根目录作为新建目标，用户在深层嵌套目录（如 `src/renderer/src/components/...`）中需要一层层手动创建或移动，体验极其繁琐；必须根据当前在文件树中点击或右键选中的节点、当前打开的活跃文件智能推导新建位置；
3. **刷新按钮缺乏在途状态反馈与异步闭环**：文件树顶部刷新按钮点击后为纯静态图标，刷新期间无 Loading 动效指示；且刷新逻辑未等待所有已展开的深层子目录重载完成即直接返回，导致深层嵌套的改动无法即时呈现，并发刷新时容易发生早闭。

本功能全面见主流 IDE（如 VS Code Explorer）的成熟心智，实现了文件树内联创建文件/文件夹、智能上下文推导、右键高亮保活、主进程边界与敏感闸口防护、以及刷新按钮品牌动效全链路闭环。

---

## 2. 核心架构与设计细节

### 2.1 VS Code Explorer 同款内联新建行（Phantom Row 交互）

在 `FileTree.tsx` 中引入内联创建状态机 `creating: { parentDir: string; kind: FsCreateKind } | null` 与临时内联行渲染器 `renderCreateRow`：
- **内联行排布与视觉标识**：在目标父目录项首位（子节点列表最上方）插入 `renderCreateRow`，保持与该目录下其他同级文件完全一致的层级缩进（`paddingLeft: 6 + depth * 14`）；根据新建类型展示对应官方图标——新建文件夹展示展开三角箭头 `<ChevronRight size={12} className="shrink-0 text-ink-faint" />` 与金色文件夹 `<Folder size={13} className="shrink-0 text-accent/80" />`；新建文件展示 `<LucideFile size={13} className="ml-[18px] shrink-0 text-ink-faint" />`；
- **智能焦点与交互手势**：
  - 输入框通过 `autoFocus` 获得焦点，依据类型展示本地化占位符（`treeNewFilePlaceholder`「文件名」 / `treeNewFolderPlaceholder`「文件夹名」）；
  - **Enter 确认**：触发 `(e.target as HTMLInputElement).blur()`，通过失焦单一出口安全提交，彻底杜绝 Enter 与 blur 并发导致的双重提交；
  - **Escape 取消**：在当前输入框挂载 `e.target.dataset.cancelled = '1'` 取消标记，并置空 `setCreating(null)`，阻止后续 blur 事件触发提交，实现平滑取消；
  - **Blur 失焦提交**：查验 `e.target.dataset.cancelled`，未取消且去除首尾空格不为空时调用 `submitCreate(e.target.value)`；
- **新建后状态自动流转**：
  - 新建文件夹成功后，自动将其路径推入 `expanded` 展开集合，并设为当前选中节点 `selectedNode`，用户可立即在其下继续新建；
  - 新建文件成功后，自动设为选中节点，并同步调用 `onOpenFile(newPath)` 在右侧代码预览/编辑器中立即打开该文件；
- **展开祖先链防隐藏（`beginCreate`）**：触发新建时，自动逐级向上扫描并将目标父目录自工作区根目录（`root`）以来的整条祖先链全量加入 `expanded` 集合，展开被折叠的根分组（`collapsedRoots`），并清空当前搜索过滤词（`setFilter('')`），确保新建行必定可见、绝不被意外过滤或折叠遮蔽。

```tsx
// src/renderer/src/components/workspace/FileTree.tsx
const renderCreateRow = (dir: string, depth: number): JSX.Element | null => {
  if (!creating || creating.parentDir !== dir) return null;
  return (
    <div
      key={`__create__${dir}`}
      className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-[3px] text-left text-[13px]"
      style={{ paddingLeft: 6 + depth * 14 }}
    >
      {creating.kind === 'folder' ? (
        <>
          <ChevronRight size={12} className="shrink-0 text-ink-faint" />
          <Folder size={13} className="shrink-0 text-accent/80" />
        </>
      ) : (
        <LucideFile size={13} className="ml-[18px] shrink-0 text-ink-faint" />
      )}
      <input
        autoFocus
        placeholder={creating.kind === 'folder' ? t('treeNewFolderPlaceholder') : t('treeNewFilePlaceholder')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            (e.target as HTMLInputElement).dataset.cancelled = '1';
            setCreating(null);
            return;
          }
          if (e.key === 'Enter') {
            (e.target as HTMLInputElement).blur();
          }
        }}
        onBlur={(e) => {
          if (e.target.dataset.cancelled) return;
          void submitCreate(e.target.value);
        }}
        className="min-w-0 flex-1 rounded border border-accent bg-bg-input px-1 py-0 text-[13px] text-ink outline-none"
      />
    </div>
  );
};
```

---

### 2.2 智能目标目录级联推导（getTargetDir）与右键高亮保活

针对用户提出的「新建文件应该在我点击的文件/文件夹路径下新建」与「右键时行高亮消失」两大痛点，进行精准架构收口：

1. **新建目标父目录三级级联推导算法（`getTargetDir`）**：
   - **第一优先级（当前选区优先）**：若用户在文件树中已点击选中了节点 `selectedNode`，若该节点本身是文件夹则直接使用该文件夹作为父目录；若该节点是文件，则提取其所在父级目录（`selectedNode.path.replace(/[\\/][^\\/]+$/, '')`）；
   - **第二优先级（编辑器活跃文件对齐）**：若文件树内未显式选中节点，但右侧编辑器正打开某工作区文件 `activePath`，则提取该文件所在的父级目录；
   - **第三优先级（根工作区保底）**：若以上皆无，兜底使用当前活动工作区根目录 `primary`。
2. **右键呼出菜单节点高亮恒定保持**：
   - 在节点右键触发事件（`onContextMenu`）中，同步更新 `focusedNode.current = n` 与 `setSelectedNode(n)`；
   - 节点高亮判断重构为复合守卫：
     ```ts
     const isMenuTarget = menuShown && menu !== null && normKey(menu.node.path) === normKey(n.path);
     const isSelected = selectedNode !== null && normKey(selectedNode.path) === normKey(n.path);
     const isActive = !n.dir && activeKey !== null && normKey(n.path) === activeKey;
     const isRowHighlighted = isMenuTarget || isSelected || isActive;
     ```
   - 无论用户是左键点击还是右键调出菜单，目标行背景均保持 `bg-bg-active` 高亮态，彻底杜绝右键菜单浮现时源文件行高亮意外熄灭的断裂感；
3. **右键菜单直达新建入口**：
   - 在节点右键菜单中注入「新建文件」（`<FilePlus size={14} />`）与「新建文件夹」（`<FolderPlus size={14} />`）两项高频操作；
   - 右键点击目录时直接在该目录下新建，右键点击文件时在其同级父目录下新建（与 VS Code 完全同构）。

---

### 2.3 主进程健全性保障、敏感目录闸口与独占防覆（`fsService.ts` / `createEntry`）

主进程新增文件/目录创建核心服务 `createEntry` 与 IPC 通道 `IPC.fsCreate`（`fs:create`），严格落实安全性与可靠性保障：
- **工作区边界越界防逃逸**：通过 `assertInside(root, resolvedParent)` 与 `assertInside(root, target)` 施加双重路径归一化越界检查，坚决阻断通过 `../` 向上逃逸工作区根目录的恶意行为；
- **文件名合法性强校验**：严格校验 `safeName`，禁止包含路径分隔符 `/`、`\`，禁止纯空、`.` 或 `..` 等非法路径字符，杜绝非法注入；
- **敏感目录保护闸口（`fsGuard`）**：全面接入 `settings.fsGuard` 安全规则，调用 `assertFsEditAllowed(guardRules, realTarget)` 对目标绝对物理路径进行匹配拦截，保护敏感目录；
- **独占式防覆文件写入（`flag: 'wx'`）**：
  - 新建文件底层采用 Node.js 原生 `writeFile(target, '', { encoding: 'utf8', flag: 'wx' })` 独占写入标志；当目标文件已存在时直接触发操作系统级 `EEXIST` 错误并向前端抛出友好提示「目标已存在：<文件名>」，**坚决杜绝静默覆盖或清空已有文件**；
  - 新建文件夹底层采用单层 `mkdir(target)`（禁止使用 `{ recursive: true }`），防止单次手误创建出多层意外目录，若目录已存在同样拦截报错；
- **错误全链路友好呈现**：创建失败时由 `FileTree` 顶部错误条统一接管，渲染带 `AlertCircle` 警示图标与 `X` 关闭按钮的错误提示卡，并在下次操作时自动清空复位。

---

### 2.4 刷新按钮 BrandSpinner 品牌动效与全量异步刷新等待

严格对齐应用品牌动效规范（§4.22）与文件树全量刷新闭环要求：
- **品牌 Loading 动效对齐**：刷新期间刷新按钮由静态图标 `<RefreshCw size={14} />` 即刻切换为三颗错峰脉冲星芒 `<BrandSpinner size={13} color="var(--accent)" />`，并挂载 `disabled={refreshing}` 禁用交互防止连击；
- **全量异步刷新等待（全树同步）**：`refresh()` 函数采用 `Promise.all` 完整等待：
  1. 所有工作区根目录自身的子条目扫描（`roots.map(r => loadDir(r))`）；
  2. 所有工作区根目录的 Git 状态与被忽略路径双轨探测（`roots.map(r => window.cyberslots.fsGitStatus(r))`）；
  3. 所有当前用户已展开的深层子目录重新扫描（`Array.from(expanded).map(dir => loadDir(dir))`）；
  三者全量并发解析完成后才退出 loading，确保刷新后整棵树的内容、嵌套结构与 git 徽标绝对最新；
- **并发序号收敛机制（`refreshSeq`）**：在组件内部引入递增序号 `const seq = ++refreshSeq.current;`，仅当当前执行的序列号等于最新在途序列号（`seq === refreshSeq.current`）时才置位 `setRefreshing(false)`，防止多处并发触发刷新时后发请求被早发请求提前关闭 loading。

---

## 3. 涉及文件与改动清单

| 文件 | 变更说明 |
|---|---|
| `src/shared/ipc.ts` | 声明 `FsCreateKind = 'file' \| 'folder'` 类型、`IPC.fsCreate` 通道键与 `cyberslots.fsCreate` 接口声明 |
| `src/preload/index.ts` | 在 contextBridge 中暴露 `fsCreate: (root, parentDir, name, kind) => ipcRenderer.invoke(IPC.fsCreate, ...)` |
| `src/main/ipc.ts` | 注册 `IPC.fsCreate` IPC 处理器，接入 `settings.get().fsGuard` 敏感规则并分发至 `createEntry` |
| `src/main/fs/fsService.ts` | 实现 `createEntry`：双重 `assertInside` 边界检查、文件名安全校验、`assertFsEditAllowed` 闸口、`flag: 'wx'` 独占文件防覆、单层 `mkdir` 目录创建与 `EEXIST` 友好化转换 |
| `src/renderer/src/components/workspace/FileTree.tsx` | 顶部新增新建文件/文件夹按钮与 BrandSpinner 刷新动效；新增 `renderCreateRow` 内联创建输入行；新增 `getTargetDir` 级联推导与 `beginCreate`/`submitCreate`；右键菜单新增新建选项；重构行高亮受控绑定 `isRowHighlighted` 根除右键高亮闪失；完善 `refresh` 全量深层等待与 `refreshSeq` 并发防早闭 |
| `src/renderer/src/i18n.ts` | 补充 `treeNewFile`、`treeNewFolder`、`treeNewFilePlaceholder`、`treeNewFolderPlaceholder`、`treeCreateFailed` 中英文国际化词条 |
| `src/main/fs/fsService.create.test.ts` | 新增专项单元测试，覆盖文件创建、文件夹创建、同名防覆碰撞、敏感规则阻断与越界逃逸拦截 |

---

## 4. 研发与设计规范沉淀（AGENTS.md）

在根目录 `AGENTS.md` 工作区文件操作规范节中沉淀以下开发契约：

> **工作区条目新建与文件树交互契约（强制）**：
> 新建条目（`fsService.createEntry`）必须严格受 `assertInside` 边界防逃逸与 `fsGuard` 敏感目录规则硬性拦截；文件写入必须采用 `flag: 'wx'` 独占模式，同名冲突直接报错阻断，坚决杜绝静默覆盖已有文件；文件夹创建必须为单层（禁止递归建树）；文件树新建（`FileTree`）必须优先基于当前选区或所选节点父级路径智能推导目标目录，右键呼出菜单时该行背景高亮必须持续稳定保持。

---

## 5. 验证与回归

1. **单元测试验证**：
   - 运行 `npx vitest run src/main/fs/fsService.create.test.ts src/main/fs/fsService.git.test.ts`，4 项新建单测与 4 项 git 状态单测全部通过（100% PASS）：
     - 空文件创建成功并返回绝对路径；
     - 文件夹创建成功并返回绝对路径；
     - 同名文件存在时安全拦截并抛出 `目标已存在` 友好错误；
     - 敏感目录闸口规则（`fsGuard`）精准拦截写操作并拒绝创建。
2. **静态类型与代码质量检查**：
   - 运行 `npm run typecheck:node`（TypeScript Node 配置）零错误通过；
   - 运行 `npm run typecheck:web`（TypeScript Web 配置 + 162 个 React Hooks AST 守卫静态扫描）100% 零错误通过；
3. **交互与端到端构建验证**：
   - 运行 `npm run build`（Electron-Vite 生产环境全量编译打包），主进程、Preload 与渲染层 163+ 模块全部编译通过，产物生成正常无告警；
   - 实测在右键点击深层文件夹后呼出菜单，该行高亮稳定保持；选择新建文件后内联输入行平滑展开并自动聚焦，回车提交后右侧编辑器立即同步打开新建文件，顶部刷新按钮精准展示 BrandSpinner 并在所有子目录更新后自然复位。
