# 4.51 手机端新建对话弹窗（桌面 NewSessionView 同构：引擎 + Chat/Project/Workspace + fs.browse）

> 手机端此前只能选引擎或拉桌面侧栏会话进。新建入口原本缺位：用户在桌面侧栏做的项目/工作区/信任目录，手机端只能「看不能用」——属「手机端只把桌面侧栏读过来、未把桌面『新建对话』三态分流同等搬过来」的功能设计补齐。本模块落地的就是桌面 `NewSessionView` 的手机端同构版（`mobile/src/pages/HomePage.tsx`「＋ 新对话」弹层）。

## 桌面同构三段

桌面 `NewSessionView` 的新建三段分流：

1. **引擎** —— 顶部引擎九宫格（按 `engineOrder` 顺序、未安装置灰、默认选中首位可用）
2. **目标** —— 三选一：`Chat`（不绑 cwd）/ `Project`（单目录项目，桌面 work 会话 cwd 去重集）/ `Workspace`（多目录工作区，folders 路径不外发只显示目录数）
3. **任意目录入口** —— 浏览桌面任意文件夹（`fs.browse`）作为项目

手机端对这三段 1:1 复刻，包括桌面仅桌面端展示的「未信任目录确认」弹窗（4030 → `trust.confirm` → 重试）。

## 数据预拉与状态

弹窗打开（`openCreate`）时一次拉三组数据：

```ts
client.call<EngineInfo[]>('engine.listAvailable', {})   // → engines
client.call<RemoteProjectEntry[]>('project.list', {})  // → projects
client.call<RemoteWorkspaceEntry[]>('workspace.list', {}) // → workspaces
```

引擎默认选中 `engineOrder` 首位可用（同桌面 `NewSessionView`）——已存在选中且仍可用则保留；用户可在弹窗内随时切引擎（再点所选项目/工作区即按新引擎创建）。

## RPC 与信任门

`session.create` 接受 `{engineId, cwd?, workspaceId?}`，命中未信任目录返回 `4030`，error.data 带 `{engine, cwd}` → 手机端就地弹确认条「目录尚未受信任 / 信任并创建」：

- 点「信任并创建」→ `trust.confirm(engine, cwd)` → 拿原 opts 重试 `createSession`
- 点「取消」→ 清 `trustAsk`，停留在弹层等待用户改选

未携带 `cwd`/`engine` 字段的 4030 → fallback toast「目录未受信任：请先在桌面端打开一次该项目」（与桌面报错文案对齐）。

## 引擎九宫格 = 桌面 EngineIcon 同源

引擎按钮复用 `EngineIcon`（与 §4.56 同份从桌面 `EngineIcon.tsx` 同源拷贝的品牌字形：codex/kim/opencode/omp/claude/dsh/antigravity），选中态金色填充（同桌面选中态），未安装项置灰（`opacity: 0.35`）且 `disabled`——避免点了又 4030。

## fs.browse 入口

弹窗内「Projects」段底部固定「📂 浏览电脑上的文件夹…」入口（同桌面「Open Folder」），点开 `FolderBrowser` 弹层（`mobile/src/components/FolderBrowser.tsx`，本对话前已存在）→ 选定目录 → 走既有 `createSession({cwd})`。路径不外发：手机端只列子目录名（`name`），完整路径仅在选定时由桌面返回。

## 手机端新建多目录工作区与全流程流转（WorkspaceCreateSheet + workspace.create）

### 1. 桌面端远程 RPC `workspace.create`

- **路由与入参校验**（`src/main/remote/rpcHandler.ts`）：
  - 路由：`workspace.create`，参数 `{ name?: string, folders: string[] }`；
  - 校验：`name` 可选（截断/限制 ≤80 字符），`folders` 必须为包含 2–32 个合法非空字符串路径的数组，过滤非法字符与 NUL 字节；
  - 业务委托：直接委托主进程 `SessionManager.workspaceCreate` 单点处理 —— 天然复用桌面端的跨平台路径规范化（`normalize`）、单目录去重、互相嵌套目录拒绝（`isSubpath`）、同目录集合指纹比对复用等全量规则；
  - 返回结构：`RemoteWorkspaceCreateResult`（`{ workspace: { id, name, folderCount }, reused: boolean }`），当目录组合完全匹配已有工作区时 `reused = true`，前端可针对性提示「该目录组合已有工作区，已直接打开」。

### 2. 手机端新建工作区抽屉 `WorkspaceCreateSheet`

组件位于 `mobile/src/components/WorkspaceCreateSheet.tsx`：
- **模式卡直达**：在新建对话抽屉（`HomePage.tsx`）顶部三卡分流中，点击 `Workspace` 模式卡直接唤起 `WorkspaceCreateSheet`；
- **自动命名与实时预览**：名称输入框支持留空；留空时根据当前已选目录自动拼接生成（如 `cyberslots + mobile`），并在输入框下方实时以高亮文本呈现预览效果（`例如: cyberslots + mobile`）；
- **远程目录浏览选择**：点击「＋ 浏览电脑文件夹添加」唤起 `FolderBrowser` 远程浏览宿主机文件目录，至少添加 2 个目录；
- **主目录高亮标识**：首个目录高亮标注「主目录（新会话默认工作目录）」，并允许自由移除或重新组织；
- **双重冲突防御**：客户端就地拦截重复添加相同目录以及互相嵌套的父子目录，服务端再次进行绝对路径规范化校验；
- **防误触与提交锁**：进入提交状态（`busy = true` + `busyRef` 瞬时硬锁）时，锁定关闭、返回与重复点击，防止弱网连点产生重复请求；
- **版本兼容处理**：当连接旧版本桌面端返回 `method_not_found` 时，优雅提示「桌面端版本较旧，请升级后再创建工作区」。

### 3. 创建成功后即刻开会话与代际保护

- **本地状态乐观同步**：创建成功后，乐观将新工作区写入 `workspaces` 状态与模块级缓存 `createCache.workspaces`；
- **立即发起会话**：直接使用新建/复用的 `workspace.id` 调用 `createSession({ engineId, workspaceId: workspace.id })`，无缝拉起会话并跳转至 `SessionPage`；
- **目录信任门联动**：若新工作区包含未受信任目录，服务端返回 `4030` 错误，手机端就地弹出信任确认条，点击「信任并创建」调用 `trust.confirm` 后自动无缝重试创建；
- **请求代际保护**：在 `HomePage.tsx` 中引入 `workspaceReqSeq` 代际序号，防止抽屉打开时在途的旧 `workspace.list` 响应覆盖新建产生的最新工作区。

## Workspaces 列表与创建入口收口（去冗余「+ 新建」）

手机端新建对话抽屉中：
1. **上方三卡分流**：`Chat` / `Project` / `Workspace` 三张模式卡常驻在抽屉顶部。其中 `Workspace` 卡点击即可直接唤起 `WorkspaceCreateSheet` 进行多目录工作区创建，并在创建后直接开启会话；
2. **下方列表消费区**：`Projects` 与 `Workspaces` 仅作为已有项目/工作区的快速开会话入口；
3. **去除重复入口**：移除 `Workspaces` 分组标题右侧原有的 `＋ 新建` 按钮，分组标题恢复为与 `Projects` 完全一致的纯文本小标题，消除单屏内功能入口重复与视觉混乱；
4. **空状态引导同步**：暂无工作区时的引导文案统一收口为引导点击上方 `Workspace` 模式卡（中：`暂无工作区 — 点上方 Workspace 卡创建` / 英：`No workspaces yet — tap the Workspace card above to create one`）。


## 常驻隔离 Worktree 开关与一步直达（2026-09-11，详见 §4.150）

对齐桌面端 `NewSessionView` 进行移动端抽屉同构：
1. **常驻隔离开关**：引擎选择器下方居中常驻 `WorktreeToggle` 幽灵行条，点击支持轻触振动反馈，用户偏好存入移动端 `localStorage`（`cyberslots:mobile-worktree`）；
2. **一步直达**：点击 Projects、Workspaces、或在文件浏览器中选定目录后直接发起创建并进入会话，移除中间确认条与开始按钮；
3. **非 Git 仓库确认弹层**：遇非 Git 目录统一弹出毛玻璃确认弹层 `ConfirmDialog`，可一键以普通模式直接创建或点击取消。

## 目标级创建状态分流与就地反馈（消除点项目误转 Chat 卡困惑，2026-09-11，详见 §4.150）

针对用户点击具体项目时上方 Chat 卡误冒出 BrandSpinner 与「正在创建…」的交互混淆收口：
1. **目标级追踪（`creatingTarget`）**：将全局粗粒度 `creating` 布尔值升维为 `{ kind: 'chat' | 'project' | 'workspace', id?, name? }` 结构体，全局 `creating` 派生自 `creatingTarget !== null`；
2. **Chat 卡互斥门禁**：仅当 `creatingTarget?.kind === 'chat'` 时才展示 20px `BrandSpinner` 与「正在创建…」；创建项目/工作区时，Chat 卡恒定保持气泡图标与「不绑定目录的普通聊天」文案，彻底消除误导；
3. **项目与工作区就地反馈**：被点击条目激活 `var(--accent)` 金色边框与微光底衬，按钮内就地渲染 `BrandSpinner`（项目 12px / 工作区 14px），其余未选项半透明置灰；
4. **底部提示动态命名**：底部全局提示动态带入目标名称（如「正在为「cyberslots」准备隔离工作区…」或「正在创建「cyberslots」…」），形成多层明确正反馈。
## 验证

- `mobile/` 独立 TypeScript 类型检查（`npx tsc --noEmit -p tsconfig.json`）与 Vite 生产打包（`npx vite build`）零错误通过；
- 桌面端与渲染端 TypeScript 类型检查（`npm run typecheck:node` 与 `npm run typecheck:web`）全零错误通过；
- 改动文件：
  - `src/main/remote/rpcHandler.ts`：新增 `workspace.create` 路由与参数校验
  - `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`：新增 `RemoteWorkspaceCreateResult` 接口
  - `mobile/src/components/WorkspaceCreateSheet.tsx`：新增工作区新建贴底抽屉组件
  - `mobile/src/pages/HomePage.tsx`：整合 Workspace 模式卡、开会话流转与请求代际保护
  - `mobile/src/i18n/`（`types.ts` / `zh.ts` / `en.ts`）：新增工作区创建全量中英文文案
> [← 返回总览](../index.md)