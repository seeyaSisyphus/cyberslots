# 4.86 手机端斜线命令补全 · 跨引擎推送命令主进程缓存与生命周期同步 · 桌面 SlashMenu 同构

## 1. 概述与背景

在 CyberSlots 的多端协同体验中，桌面端输入区（Composer，§4.04）具备完整的斜线命令补全能力（SlashMenu）：当用户在输入框键入 `/` 时，会实时呼出候选菜单，聚合全局与项目级技能（skills）、命令模板（commands）以及引擎运行时推送的内置命令（builtin commands），并支持名称与描述的多级模糊匹配。

此前手机端（Mobile PWA）输入区尚未接入斜线命令联想机制：
- 用户在手机端输入 `/doc-and-commit` 等技能触发词时只能纯手动输入，无任何自动补全与来源提示；
- 手机端缺乏桌面端同款的命令分类（命令组 / 技能组 / 引擎命令组）与作用域徽标（全局 / 项目 / 引擎）。

### 根因分析（功能设计遗漏）

本问题非纯代码 bug，属于**斜线命令检索机制此前只按「桌面渲染层自行持存 `commands.update` 推送命令」规划，遗漏了「主进程 SessionManager 运行时快照持久缓存 + 远端 RPC slash.list 独立查询通道」**的功能设计遗漏收口：
1. **主进程未缓存引擎推送命令**：桌面端 `listSlashItems` 依赖渲染层 `chatStore` 维护的 `ui[sessionId].commands` 作为 `pushedCommands` 传入；主进程 `SessionManager` 对各引擎适配器（OmpAdapter / KimiAdapter / ClaudeAdapter / OpencodeAdapter）发出的 `commands.update` 事件此前仅单向 `forward` 给渲染层，主进程内存中从未留存该快照；
2. **OMP 等聚合引擎的特殊机制**：对于 OMP（Oh My Pi，§4.17）等聚合引擎，`slashService.ts` 明确按设计对静态磁盘扫描项置 `visible = false`（避免幽灵入口，技能必须以 `/skill:name` 形式经 OMP 引擎侧原生解析），其候选完全依赖引擎运行时的 `available_commands_update` 动态推送项（如 `skill:doc-and-commit`）并在此基础上回贴描述与来源。当手机端 RPC 传空 `pushedCommands = []` 时，OMP 会话在手机端返回绝对空列表（误报「没有匹配的命令或技能」）；
3. **引擎启动中生命周期未联动**：手机端在引擎尚未启动完成（`starting`）时拉取的空清单，在引擎 ready 之后未做自动重拉与视图刷新。

---

## 2. 架构设计：跨引擎推送命令缓存与多端同构

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           桌面端主进程 (SessionManager)                     │
│                                                                             │
│   EngineAdapter (Omp / Kimi / Claude / Opencode)                            │
│   └── emit({ type: 'commands.update', commands })                           │
│        │                                                                    │
│        ▼                                                                    │
│   SessionManager.onEngineEvent()                                            │
│   ├── noteRuntimeSnap(sessionId, { commands }) ───> runtimeSnaps 内存持久   │
│   └── forward() ───> 桌面渲染层 (chatStore)                                │
│        │                                                                    │
│        ▼ (手机端 RPC 查询)                                                  │
│   RpcHandler.slashList(sessionId)                                           │
│   ├── 未预热时 auto warmUp(sessionId)                                       │
│   ├── 提取 snap.commands 作为 pushedCommands                                │
│   └── 调 listSlashItems(cwd, engine, pushed, managedRoot)                   │
│        │                                                                    │
└────────┼────────────────────────────────────────────────────────────────────┘
         │
         │ (slash.list RPC 响应 RemoteSlashItem[])
         ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                           手机端 (Mobile PWA)                                │
│                                                                             │
│   SessionPage (输入框 `/token`)                                             │
│   ├── 派发 slashQuery = input.slice(1)                                      │
│   └── 渲染 SlashSheet 弹层 (输入卡片正上方)                                 │
│        │                                                                    │
│        ▼                                                                    │
│   SlashSheet                                                                │
│   ├── 进场/切会话/starting->ready 自动拉取 slash.list                        │
│   ├── 本地毫秒级过滤 (精确 > 前缀 > 包含 > 描述命中)                        │
│   ├── 分区渲染: 命令组 / 技能组 / 引擎命令组 (带全局/项目/引擎徽标)        │
│   ├── 启动态反馈: BrandSpinner + "引擎启动中，命令清单加载中…"              │
│   └── 点击候选 ──> 替换为 `/name ` 并自动聚焦输入框                        │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 详细设计与实现

### ① 共享协议与投影模型（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）

定义双端同构的斜线命令候选投影模型：

```ts
/** slash.list 返回 — 斜线命令候选投影（手机端只需名称/描述/类别/来源）。 */
export interface RemoteSlashItem {
  name: string;
  description: string;
  kind: 'skill' | 'command' | 'builtin';
  scope: 'global' | 'project';
}
```

### ② 主进程运行时快照缓存与 RPC 处理器（`SessionManager.ts` / `rpcHandler.ts`）

1. **`SessionManager` 扩充 `runtimeSnaps` 字段与事件监听**：
   - 在 `runtimeSnaps` 结构体中新增 `commands?: SlashCommandInfo[]`；
   - 在 `onEngineEvent(sessionId, event)` 中增加对 `commands.update` 的捕获：
     ```ts
     } else if (event.type === 'commands.update') {
       this.noteRuntimeSnap(sessionId, { commands: event.commands });
     }
     ```
   - 暴露给 `remoteRuntimeSnapshot(sessionId)` 方法供远端服务与 RPC 统一读取。
2. **`RpcHandler` 注册 `slash.list` 方法**：
   - 从 `sessionId` 自动定位当前会话的 `cwd` 与 `engine`，客户端无需显式感知并上传本地文件路径；
   - 若引擎未常驻且尚未收到 `commands.update`，自动调用 `sessions.warmUp(meta.id)` 进行预热；
   - 从 `runtimeSnaps` 读取 `commands` 并作为 `pushedCommands` 传入 `listSlashItems`；
   - 投影输出过滤后的 `RemoteSlashItem[]`。

### ③ 手机端 `SlashSheet` 弹层组件与交互闭环（`mobile/src/`）

1. **`SlashSheet` 弹层实现（`mobile/src/components/SlashSheet.tsx`）**：
   - 贴在输入卡片上方悬浮呈现（`view-enter` 淡入淡出），最大高度限制（`max-h-56`），防止遮挡消息流；
   - **过滤与排序算法**：与桌面端 `Composer.slashMatches` 严格同构（精确命中 rank 0 > 前缀 rank 1 > 包含 rank 2 > 描述命中 rank 3）；展示顺序保持：命令组 → 技能组 → 引擎命令组；
   - **徽章与视觉**：根据 `kind` 与 `scope` 赋予「全局」「项目」「引擎」对应颜色标签与分组标题；
   - **生命周期与自愈**：`useEffect` 依赖项包含 `[sessionId, query !== null, starting]`，当引擎从启动中进入就绪态时自动重拉命令清单，消除空态残留。
2. **`SessionPage` 输入联动（`mobile/src/pages/SessionPage.tsx`）**：
   - 输入框正则监听 `/^\/[^\s]*$/`，仅在以 `/` 开头且无空格/换行时唤起；
   - 选中候选时执行 `acceptSlash(name)`，将输入框文本替换为 `/${name} `（带尾空格使正则失配从而自然关闭菜单），并调用 `inputRef.current?.focus()` 重新聚焦输入框。

---

## 4. 关键改动文件清单

| 模块 | 文件 | 职责说明 |
|---|---|---|
| 共享协议 | `src/shared/remote.ts` | 新增 `RemoteSlashItem` 远程命令投影接口 |
| 手机端协议 | `mobile/src/rpc/protocol.ts` | 镜像定义 `RemoteSlashItem` 接口 |
| 主进程引擎层 | `src/main/engine/SessionManager.ts` | `runtimeSnaps` 新增 `commands` 缓存、`onEngineEvent` 捕获 `commands.update` |
| 主进程 RPC | `src/main/remote/rpcHandler.ts` | 注册 `slash.list` RPC 方法，读取快照命令并调 `listSlashItems` |
| 手机端组件 | `mobile/src/components/SlashSheet.tsx` | 新增手机端斜线命令弹出列表组件（分区/过滤/徽标/空态/自愈） |
| 手机端页面 | `mobile/src/pages/SessionPage.tsx` | 输入框斜线触发逻辑、弹层定位挂载、候选插入与焦点恢复 |
| 测试验证 | `scripts/probe-slash.mjs` | 打桩补齐 `electron` app 依赖，无引擎回归断言全绿 |

---

## 5. 验证与测试

1. **类型检查与编译构建**：
   - 执行 `npm run typecheck`（`typecheck:node` + `typecheck:web`）：通过，桌面端 TypeScript 零错误；
   - 执行 `mobile/` 独立构建：`npx tsc --noEmit` 通过，`npm run build`（Vite 生产打包）顺利产出 bundle。
2. **命令扫描与引擎可见性回归**：
   - 执行 `node scripts/probe-slash.mjs`：26 项断言全部 PASS，涵盖 Claude/Codex/Kimi/Opencode 扫描可见性矩阵与 OMP 推送项回贴测试。
3. **手机端真机/PWA 交互实测**：
   - 在 OMP 会话输入 `/` 或 `/doc-and`，正确联想出 `/skill:doc-and-commit` 及 `/skill:doc` 技能；
   - 点击候选行，输入框文本正确置换为 `/skill:doc-and-commit ` 并保持软键盘聚焦；
   - 引擎启动中输入 `/`，显示 BrandSpinner 与「引擎启动中，命令清单加载中…」，就绪后自动刷新出完整候选列表。

---

> [← 返回总览](../index.md)
