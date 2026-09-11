# 4.150 新建会话常驻隔离 Worktree 开关与一步直达 · 移动端目标级创建状态分流与就地 Loading 反馈 · 消除点项目误转 Chat 卡困惑

> 本模块涵盖桌面端（`NewSessionView.tsx`）与移动端（`HomePage.tsx`）新建会话体验的深度同构优化：① 将「隔离 worktree」选项从深层/后置选择提升为常驻在引擎选择器下方的核心选项，偏好本地持久化，点击项目/工作区/文件夹「一步直达」开启会话；② 彻底重构移动端新建在途状态机，将全局粗粒度布尔值升维为目标级追踪（`creatingTarget`），消除点击项目导致上方 Chat 卡错误冒出 BrandSpinner 动效的交互混淆，实现被点击条目就地呈现微光与 Spinner 正反馈；③ 远程归档接口补齐定时任务调度暂停与恢复收口。

---

## 1. 需求背景与痛点

在既往新建会话流程中，用户在多端使用时反馈了以下操作与视觉痛点：
1. **隔离 Worktree 选项后置与冗余点击**：用户希望新建会话时优先决定是否启用 Git Worktree 物理隔离开发；此前需要先点选项目/工作区，在界面下方或抽屉内浮出独立的「在 xxx 中创建」悬浮条与「开始」按钮后才能勾选隔离，步骤繁琐且增加了不必要的点击层级。
2. **移动端点击项目误转 Chat 卡困惑（核心交互缺陷）**：移动端新建抽屉中，用户点击 PROJECTS 列表里的具体项目（如 `cyberslots`）时，界面上方第一张卡（Chat 卡）却瞬间变成了 BrandSpinner 动效并展示「正在创建…」，而真正被点击的 `cyberslots` 按钮只有全局置灰、没有任何在途反馈。这给用户造成了强烈的操作困惑与误判：「我点击的是 cyberslots 这个项目，怎么 Chat 卡里显示 loading？是不是系统没有识别到我的项目，而是误建成了普通 Chat？」。
3. **移动端归档会话后定时任务假死**：通过手机端远程接口 `session.setArchived` 归档会话后，虽然会话进入归档状态，但其关联的定时任务未同步通知调度器暂停（漏调 `cron.setSessionArchived`），导致任务仍处于 enabled 状态且 tick 静默跳过，永久悬挂在「即将触发」状态。

---

## 2. 根因分析与黄金判据

- **判定结论**：**功能设计遗漏与交互状态机收口**。
- **根因剖析**：
  1. 移动端新建抽屉此前仅声明了一个全局粗粒度布尔值 `const [creating, setCreating] = useState(false)`；
  2. Chat 卡组件内部直接使用了全局 `creating` 判断渲染状态：`{creating ? <BrandSpinner size={20} /> : <svg ... />}` 与 `{creating ? '正在创建…' : '不绑定目录的普通聊天'}`；
  3. 当用户点击项目（`createSession({ cwd: p.cwd })`）或工作区时，调用的底层方法同样将全局 `creating` 置为 `true`；由于 Chat 卡未校验当前创建的目标是否为自身，盲目切入 loading 态；
  4. 同时，被点击的项目按钮和工作区卡片仅依赖 `disabled={creating}`，缺少指示自身正在响应的视觉反馈（无 Spinner、无高亮激活色），导致注意力被上方发生剧烈视觉跳变的 Chat 卡吸引，产生严重认知偏差。

---

## 3. 架构设计与双端落地细节

```
新建对话抽屉 (HomePage.tsx)
┌─────────────────────────────────────────────────────────────┐
│ 引擎选择器: [Oh My Pi] [Kimi Code] [Codex] ...               │
├─────────────────────────────────────────────────────────────┤
│ ⑂ 隔离 worktree 常驻开关 ───────► localStorage 偏好记忆      │
├─────────────────────────────────────────────────────────────┤
│  [ Chat ]                 [ Project ]         [ Workspace ] │
│  (仅创建Chat时转圈)        (点击打开目录选择)  (打开多目录创建)│
├─────────────────────────────────────────────────────────────┤
│ PROJECTS                                                    │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐       │
│  │  cyberslots  │  │   demo-proxy   │  │  demo-services  │  ...  │
│  │ ✦ 转圈+金色高亮│  │ (半透明置灰) │  │ (半透明置灰) │       │
│  └──────────────┘  └──────────────┘  └──────────────┘       │
├─────────────────────────────────────────────────────────────┤
│ 底部提示: ✦ 正在为「cyberslots」准备隔离工作区…              │
└─────────────────────────────────────────────────────────────┘
```

### ① 桌面端常驻 Worktree 开关与一步直达（`NewSessionView.tsx`）
- **常驻置顶**：将 Worktree 隔离开关（`WorktreeToggle`）从深层容器移至引擎选择器正下方居中常驻，展示清晰说明与 GitBranch 图标；
- **偏好持久化**：用户切换状态实时保存至 `localStorage`（键名 `cyberslots:new-session-worktree`），下次打开自动记忆；
- **一步直达**：点击 PROJECTS 九宫格历史项目、WORKSPACES 历史工作区、或通过原生对话框选定目录后，直接调用 `start()` 发起创建并秒进会话，彻底移除此前底部悬浮的「在 xxx 中创建」确认条与「开始」按钮；
- **非 Git 仓库友好流转**：开启隔离模式但点击了非 Git 目录时，中心弹出轻量模态确认框（`DialogFrame`），自动聚焦「以普通模式创建」按钮，支持 Enter 键一键回车进入普通模式，或 Esc 键平滑退出。

### ② 移动端新建抽屉同构改造（`mobile/src/pages/HomePage.tsx`）
- **常驻隔离开关**：位于抽屉内引擎选择器正下方，采用移动端无硬线规范底衬，轻触附带触感马达震动（`haptics.impact('light')`），偏好存入 `localStorage`（`cyberslots:mobile-worktree`）；
- **一步直达**：点击 Projects、Workspaces、或在 `FolderBrowser` 远程文件树中选定目录后，立即发起会话创建；
- **非 Git 确认弹窗**：后端返回 `WORKTREE_NOT_GIT` 时，弹出应用内毛玻璃确认弹层 `ConfirmDialog`，用户可选择「以普通模式创建」（无需重新选目录）或「取消」。

### ③ 移动端目标级创建状态分流（`creatingTarget`，核心修复）
- **状态机升维**：
  ```ts
  interface CreatingTarget {
    kind: 'chat' | 'project' | 'workspace';
    id?: string;
    name?: string;
  }
  const [creatingTarget, setCreatingTarget] = useState<CreatingTarget | null>(null);
  const creating = creatingTarget !== null;
  ```
- **Chat 卡严格互斥门禁**：
  ```tsx
  const isChatCreating = creatingTarget?.kind === 'chat';
  // 仅当 isChatCreating 为 true 时渲染 BrandSpinner 与「正在创建…」
  // 点击项目/工作区时，Chat 卡恒定保持气泡图标与「不绑定目录的普通聊天」，边框不亮起
  ```
- **被选项目就地反馈**：
  ```tsx
  const isThisCreating = creatingTarget?.kind === 'project' && creatingTarget.id === p.cwd;
  <button
    style={{
      borderColor: isThisCreating ? 'var(--accent)' : 'var(--line)',
      background: isThisCreating ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-input))' : 'var(--bg-input)',
      color: isThisCreating ? 'var(--accent)' : 'var(--ink)',
      opacity: !engineId ? 0.5 : (creating && !isThisCreating ? 0.5 : 1),
    }}
  >
    {isThisCreating && <BrandSpinner size={12} color="var(--accent)" />}
    <span className="truncate">{p.name}</span>
  </button>
  ```
- **工作区列表同构反馈**：匹配的 Workspace 卡片将文件夹图标切为 14px `BrandSpinner`，右侧文本切为「正在创建…」，边框高亮；
- **底部全局提示动态带入目标名称**：
  ```tsx
  {creating && (
    <div className="flex items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
      <BrandSpinner size={13} />{' '}
      {worktreeOn
        ? (creatingTarget?.name ? `正在为「${creatingTarget.name}」准备隔离工作区…` : t('worktreePreparing'))
        : (creatingTarget?.name ? `正在创建「${creatingTarget.name}」…` : '正在创建…')}
    </div>
  )}
  ```

### ④ 远程会话归档联动定时任务调度（`src/main/remote/rpcHandler.ts`）
- 在 `session.setArchived` RPC 处理函数中补齐对齐桌面端 IPC 的调用：
  ```ts
  this.deps.cron.setSessionArchived(meta.id, archived);
  ```
- 确保移动端归档会话后，绑定的定时任务立即同步暂停调度；会话还原时自动恢复调度。

---

## 4. 研发契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【移动端无硬线/无生硬嵌套框一体化规范（强制）】第 45 条沉淀设计契约：
> 新建抽屉（`HomePage`）创建在途期间严禁使用全局粗粒度 `creating` 盲目触发 Chat 卡 loading，必须按目标级别（`creatingTarget`：chat/project/workspace）精确分流：仅当创建普通 Chat 时 Chat 卡展示 20px `BrandSpinner` 与「正在创建…」；点击项目或工作区时由被点击条目就地呈现 `BrandSpinner` 与金色高亮，Chat 卡恒定保持静态气泡与普通聊天文案，杜绝点项目引发 Chat 卡假 loading 错觉。

---

## 5. 自动化测试与验证

1. **桌面端单元测试**：
   - `src/renderer/src/components/NewSessionView.test.tsx`：4/4 PASS（覆盖常驻开关初始加载与持久化、点击项目直达、非 Git 目录弹窗与回车普通创建等）；
2. **移动端单元测试**：
   - `mobile/src/pages/HomePage.worktree.test.tsx`：9/9 PASS；
   - 重点验证用例：
     - `点击 Chat 卡片直接创建在途（creating）期间：Chat 卡渲染 BrandSpinner 动效且文字变为「正在创建…」`
     - `点击 Project 项目卡片创建在途期间：Chat 卡绝不展示 BrandSpinner，被点击的项目按钮展示 BrandSpinner`
     - `常驻隔离开关加载自 localStorage 并支持切换与持久化`
     - `开启隔离后点击项目直接创建（一步直达）：session.create 携带 worktree:true 并插入会话投影`
     - `目录非 git 抛出 NOT_GIT 时弹出 ConfirmDialog，支持以普通模式创建`
3. **类型检查与全量构建**：
   - `npm run typecheck`（Node + Web 双配置 + 211 个文件 hooks-guard 校验）：**0 错误**；
   - `npm run build:mobile`（PWA 资源生成、TypeScript 类型检查、Vite 生产打包）：**打包成功**。

---

> [← 返回功能索引](../index.md)
