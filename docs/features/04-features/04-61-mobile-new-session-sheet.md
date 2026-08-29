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

## Workspaces 列表与创建入口收口（去冗余「+ 新建」）

手机端新建对话抽屉中：
1. **上方三卡分流**：`Chat` / `Project` / `Workspace` 三张模式卡常驻在抽屉顶部。其中 `Workspace` 卡点击即可直接唤起 `WorkspaceCreateSheet` 进行多目录工作区创建，并在创建后直接开启会话；
2. **下方列表消费区**：`Projects` 与 `Workspaces` 仅作为已有项目/工作区的快速开会话入口；
3. **去除重复入口**：移除 `Workspaces` 分组标题右侧原有的 `＋ 新建` 按钮，分组标题恢复为与 `Projects` 完全一致的纯文本小标题，消除单屏内功能入口重复与视觉混乱；
4. **空状态引导同步**：暂无工作区时的引导文案统一收口为引导点击上方 `Workspace` 模式卡（中：`暂无工作区 — 点上方 Workspace 卡创建` / 英：`No workspaces yet — tap the Workspace card above to create one`）。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/HomePage.tsx`（弹层 UI + 三组 RPC 预拉 + 信任确认条 + Project/Workspace/Chat 三段）
- 新增 RPC：`project.list` / `workspace.list` / `fs.browse` / `trust.confirm` —— `src/shared/remote.ts` 加对应类型投影（`RemoteProjectEntry` / `RemoteWorkspaceEntry` / `RemoteFsEntry` / `RemoteSessionWorkspaceUpdateResult`）
- 桌面主进程 `session.create` 早于此轮就支持 `{cwd, workspaceId}`，本次仅补手机端 UI

> [← 返回总览](../index.md)