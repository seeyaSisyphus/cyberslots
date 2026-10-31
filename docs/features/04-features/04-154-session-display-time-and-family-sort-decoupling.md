# 4.154 会话展示时间与家族排序键解耦 · computeFamilyTimestamps 排序期家族推导 · 彻底消除旧版物理 bumpChain 覆写父级真实更新时间

> 对应源码：`src/shared/sessionFamily.ts`、`src/shared/sessionFamily.test.ts`、`src/shared/types.ts`、`src/shared/remote.ts`、`src/main/engine/SessionManager.ts`、`src/main/index.ts`、`src/main/remote/remoteService.ts`、`src/main/remote/rpcHandler.ts`、`src/main/remote/settingsProjection.ts`、`src/main/remote/remoteService.worktreeMerge.test.ts`、`src/renderer/src/store/chatStore.ts`、`src/renderer/src/components/Sidebar.tsx`、`src/renderer/src/components/mission/MissionControl.tsx`、`src/renderer/src/components/GlobalSearchDialog.tsx`、`src/renderer/src/components/NewSessionView.tsx`、`mobile/src/rpc/protocol.ts`、`mobile/src/pages/HomePage.tsx`、`mobile/src/components/SessionCard.tsx`、`mobile/src/components/SearchSheet.tsx`、`mobile/vite.config.ts`、`mobile/tsconfig.json`、`AGENTS.md`

---

### 一、背景与问题根因

#### 1. 旧版物理递归覆写 `bumpChain` 的设计缺陷
在桌面与移动端设计中，fork 分支、切引擎（chained）分支及 sidechat 临时对话在层级上嵌套缩进在其父会话下方（侧栏以根锚点行定序、子行缩进在父下方；总控台平铺看板折叠祖先；移动端列表以项目或主对话为单位聚集）。
旧版设计（2026-08-12）为了让「子分支内发了新任务或跑完回合时，父会话能在侧栏和看板中上浮到最前面」，采用了**物理沿 `parentId` 祖先链整链覆写**的方案：
- 主进程 `SessionManager.bumpChain(meta)` 与渲染层 `chatStore.bumpSessionChain(sessions, sessionId)` 在会话进入 `running` 或 `turn.ended` 时，顺着 `parentId` 递归把整条链上每个祖先的 `updatedAt` 都强行覆写为 `Date.now()`。

#### 2. 产生的恶劣副作用
1. **父会话自身真实更新时间被篡改破坏**：父会话真实的最后修改时间被永久丢失。例如一个早已完成的历史会话，仅仅因为名下一个子分支或 sidechat 跑了一轮回合，父会话的 `updatedAt` 就被刷成了最新时刻；
2. **总控台「已完成」看板时间彻底失真**：早已完成的父卡片被刷成当前时间，在看板「已完成」列顶部显示为“刚刚”，看起来像是同一对话反复重复完成，严重破坏用户对任务完成时序的认知；
3. **架构污染与脆弱的补丁**：为了规避上述副作用，此前总控台不得不引入特化的 `collapseChains` 逻辑去强行折叠链条，而无法真正治本。

核心根因在于：**系统设计混淆了「会话展示时间」与「列表排序键」，遗漏了二者的解耦设计**。

---

### 二、架构重构：展示时间与家族排序键彻底解耦

#### 1. 核心设计原则
- **数据层只表达事实**：会话元数据中的 `updatedAt` 仅表达该会话本体最后一次真实发消息或活动的时间戳。严禁任何旁路逻辑因排序需要而物理修改其他会话的 `updatedAt`；
- **排序键动态衍生**：分支活动引发的整树上浮，只在**排序期**作为衍生键（Derived Sort Key）计算，通过纯函数推导「家族时间戳（Family Timestamp）」，绝不物理写回 `meta` 或持久化存储；
- **家族宇宙取全量会话**：家族时间戳的推导必须基于包含不可见子孙（sidechat、赛马角色会话、归档会话等）的「全量会话宇宙」，确保不可见子孙的活动依然能够精准把所属父会话上浮；侧栏与总控台看板会在排序前滤掉这些成员，若拿展示子集当宇宙，不可见子孙的活动就顶不起父行；归档页保持用户显式排序选择器口径，不套家族冒泡。

#### 2. 纯函数基建 `computeFamilyTimestamps`（`src/shared/sessionFamily.ts`）
在共享层抽象出无副作用纯函数：
```ts
export function computeFamilyTimestamps(sessions: readonly SessionMeta[]): Map<string, number>
```
- **自底向上最大时间冒泡**：沿 `parentId` 链，把子孙会话的最大 `updatedAt` 递归冒泡给祖先节点；
- **防环保护（Cycle Protection）**：内部维护 `visited` 集合，遇到循环引用的异常数据时自动跳出，杜绝死循环；
- **断链安全降级**：当父级或祖先缺失时，直接降级为会话自身的 `updatedAt`，具备极强的容错韧性。

#### 3. 彻底删除物理覆写 `bumpChain`
- **主进程 `SessionManager`**：
  - 彻底删除 `bumpChain` 私有方法；
  - 会话状态变为 `running` 或 `turn.ended` 时，仅将自身 `meta.updatedAt = Date.now()`，只刷本体；
  - `list()`、跨会话全文检索 `search()`、快捷关闭排序 `stopRunningSessions()` 统一引入 `computeFamilyTimestamps` 动态排序。
- **渲染层 `chatStore`**：
  - 彻底删除 `bumpSessionChain`；
  - 新增 `bumpSessionUpdatedAt`，仅就地刷新活动会话自身的 `updatedAt`；
  - 侧栏列表、总控台看板在排序阶段按需引入家族时间戳。

---

### 三、全端落地与调用口径收敛

| 场景 / 组件 | 文件位置 | 家族排序与时间展示行为 |
|---|---|---|
| **主进程列表** | `src/main/engine/SessionManager.ts` | `list()` 基于全量会话执行 `computeFamilyTimestamps` 降序排序，父级自身 `updatedAt` 保持真实 |
| **全文检索** | `src/main/engine/SessionManager.ts` | `search()` 先按全量会话推导家族时间戳，再按 scope 提取待扫描集合降序检索 |
| **快捷退出** | `src/main/index.ts` | `stopRunningSessions()` 按家族时间戳优先关闭最新活跃家族的会话 |
| **远程 RPC** | `src/main/remote/rpcHandler.ts` | 项目排序时间用 `familyTimes.get(s.id) ?? s.updatedAt`，分支活动即代表项目最近使用 |
| **桌面侧栏** | `src/renderer/src/components/Sidebar.tsx` | `applyFilter` 接收 `allSessions` 家族宇宙，排序采用家族时间戳，行内相对时间展示采用自身真实 `updatedAt`；`groupSessions` 项目组最近活跃时间同步接入 |
| **总控台** | `src/renderer/src/components/mission/MissionControl.tsx` | `stableRunningOrder` 稳定排序接入外部传入的 `familyTimes`；看板折叠链纯粹作为视觉去重，不再受时间污染困扰 |
| **全局检索** | `src/renderer/src/components/GlobalSearchDialog.tsx` | 空输入状态下「最近活跃对话」直达列表，基于全量会话计算家族时间戳排序，取前 5 条普通会话 |
| **新建会话页** | `src/renderer/src/components/NewSessionView.tsx` | 项目卡片列表的最近时间采用家族时间戳，分支有活动时所属项目卡片在顶部排前 |
| **移动端首页** | `mobile/src/pages/HomePage.tsx` | 会话列表「最近活跃」默认排序分支按家族时间戳定序（标题 / 状态 / 未读等显式排序模式仍以自身 `updatedAt` 兜底），血统树按同一顺序排列 |
| **移动端搜索** | `mobile/src/components/SearchSheet.tsx` | 空搜索态的「最近活跃对话」复用 `@shared/sessionFamily` 推导家族时间戳排序 |
| **跨端共享通道** | `mobile/vite.config.ts` / `mobile/tsconfig.json` | 移动端经 `@shared` 别名（dev 侧 `server.fs.allow` 放行仓库根）+ tsconfig `paths` 直接复用桌面 `src/shared/sessionFamily.ts`，构建期打包进产物、运行时无跨端依赖；`mobile/src/components/sessionTree.tsx` 内的旧副本已删除 |

---

### 四、研发规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 核心架构契约中沉淀如下强制规范（并在 2026-09-17 进一步收口家族边界）：

> **会话展示时间与家族排序键解耦契约**：会话 `updatedAt` 恒定表达其自身真实的最后修改时间，严禁为了列表或侧栏排序沿 `parentId` 祖先链物理改写父级或祖先的 `updatedAt`（杜绝旧版 `bumpChain` 导致已完成的父会话在看板/列表中被冲刷为“刚刚”）；分支活动引发的整树上浮必须通过纯函数 `computeFamilyTimestamps`（`@shared/sessionFamily`）在排序期推导家族时间戳作为排序键，展示时间与排序键严格解耦；**家族宇宙必须取全量会话**（含 sidechat / 赛马角色 / 已归档 / 被筛选隐藏者），侧栏与看板会在排序前滤掉这些成员——用展示子集当宇宙会让不可见子孙的活动顶不起父行；归档页保持用户显式排序选择器口径，不套家族冒泡。**家族聚合仅限排序期时间推导（强制）**：对话集唯一的数据协同是排序时的家族时间戳——各端在排序期用 `computeFamilyTimestamps`（`@shared/sessionFamily`）内存实时推导（移动端在自有会话子集上计算），计算的排序键为内存衍生数据、严禁落盘写回 meta；「进行中/未读」排序键与未读黄点一律使用会话自身 `status` / `unread`（`SESSION_STATUS_RANK` 为状态权重 SSOT），严禁跨对话集聚合状态或未读（杜绝子孙未读在父行亮黄点），严禁服务端把任何家族键盖章进 `SessionSummary` 下发（不设 `familyAt` / `familyStatus` / `familyUnread` 投影字段）。

> **跨端共享纯逻辑单实现契约（强制）**：平台无关纯逻辑（如会话家族时间戳推导）单一实现放在桌面 `src/shared/`，移动端 PWA 经 `mobile/vite.config.ts` 的 `@shared` 别名（dev 需 `server.fs.allow` 放行仓库根）+ `mobile/tsconfig.json` 的 `paths` 复用同一份源码（构建期打包进产物、运行时无跨端依赖），严禁在 `mobile/src` 再抄副本；`include` 保持 `["src"]`，共享文件经 import 传递类型检查，不得把整个 `src/shared` 拉进移动端编译。

该条规范即本特性跨端收敛的依据：移动端此前在 `mobile/src/components/sessionTree.tsx` 内维护了一份家族推导副本，现改为直接 import `@shared/sessionFamily`，副本删除后双端仅存一份实现。
---

### 五、自动化测试全量验证

1. **核心算法纯函数单测（`src/shared/sessionFamily.test.ts`）**：
   - 覆盖多层嵌套继承、独立分支并存、孤儿会话安全降级、循环引用防死循环等 4 大场景（全量 PASS）；
2. **侧栏排序与分组回归单测（`src/renderer/src/components/Sidebar.grouping.test.tsx`）**：
   - 断言不可见 sidechat 子孙的活动能够通过家族时间戳将父行排到最前，而父级自身 `updatedAt` 保持原样不变（PASS）；
3. **总控台稳定排序单测（`src/renderer/src/components/mission/MissionControl.runningOrder.test.ts`）**：
   - 断言外部注入的 `familyTimes` 能稳定驱动泳道排序（PASS）；
4. **会话更新时间戳状态机单测（`src/renderer/src/store/chatStore.sessionUpdatedAt.test.ts`）**：
   - 断言 `bumpSessionUpdatedAt` 仅修改会话本体，祖先链节点时间毫秒不差完全保留（PASS）；
5. **移动端跨端共享实现单测（`mobile/src/components/sessionTree.test.ts`）**：
   - 断言直接复用 `@shared/sessionFamily` 的实现同样能向上冒泡后代最大 `updatedAt`（父 1000 / 子 5000 / 孙 8000 → 父取 8000）并具备环形引用防护（PASS）。

---
---

### 六、家族关系协同边界收口：家族聚合严格限定排序期时间推导（2026-09-17 纠偏）

#### 1. 泛化聚合导致的副作用与架构失范
在家族时间戳解耦落地后，系统曾一度出现过度设计偏差：试图将「家族聚合」概念从排序时间泛化扩展至**状态聚合（`familyStatus`）**与**未读聚合（`familyUnread`）**：
- 服务端基于全量宇宙推导家族内的最优状态（running > awaiting > error）与未读标记（任意子孙未读即为 true），盖章进 `SessionSummary` 投影字段（`familyAt`、`familyStatus`、`familyUnread`）下发给移动端；
- 移动端 `SessionCard.tsx` 将未读圆点绑定为 `selfUnread || session.familyUnread === true`；
- **导致的严重问题**：只要子会话/子分支产生了未读消息，父会话卡片上就会直接被连带点亮未读黄点，破坏了会话本体未读状态的真实性；同时父卡片在状态排序时被强行代表为子分支的运行态，引发界面认知错乱。

#### 2. 核心架构裁决：家族聚合严格限定排序期时间推导
经明确裁决，对话集之间**不存在业务数据层面的状态共享与未读联动**：
1. **唯一协同为排序时间**：对话集唯一的数据协同仅限于排序阶段通过 `computeFamilyTimestamps` 向上冒泡最新更新时间，以此保证整树能随分支活跃平滑上浮；
2. **内存衍生不落盘**：计算出的排序键仅是内存中的瞬态临时数据，绝不落盘写回 `meta`，更严禁在协议层序列化下发；
3. **状态与未读恒定归属本体**：状态徽章（如 BrandSpinner、琥珀点、黄问号）与未读小黄点恒定且绝对由会话本体自身的 `status` 与 `unread` 决定（`SESSION_STATUS_RANK` 为状态权重 SSOT），严禁跨会话扩散；
4. **移动端本地推导**：移动端在列表排序时，直接基于本地持有的可见会话集合通过 `computeFamilyTimestamps` 实时计算时间排序键，服务端不再多此一举全量盖章下发。

#### 3. 全链路彻底拆除与回退细节
- **共享层（`src/shared/sessionFamily.ts`）**：
  - 彻底删除 `computeFamilyStatus`、`computeFamilyFlags` 与 `SessionFamilyStatusNode` 接口；
  - 仅保留核心的 `computeFamilyTimestamps` 纯函数与供单会话自身状态排序权重计算的 `SESSION_STATUS_RANK`。
- **协议与投影定义（`src/shared/remote.ts` & `mobile/src/rpc/protocol.ts`）**：
  - `SessionSummary` 接口彻底剔除 `familyAt`、`familyStatus`、`familyUnread` 三个多余字段；
  - `src/main/remote/settingsProjection.ts` 的 `toSessionSummary` 移除多余的家族入参及字段赋值。
- **主进程与远程服务（`SessionManager.ts` / `remoteService.ts` / `rpcHandler.ts`）**：
  - `SessionManager` 移除 `familyTimestamps()`、`familyStatuses()`、`familyUnreadSet()` 冗余方法；
  - `remoteService.ts` 活动冲刷不再盖章家族字段，移除沿 `parentId` 递归向祖先补推投影的逻辑；
  - `rpcHandler.ts` 的 `sessionList` 与全量会话创建/更新等 6 处调用点全部回归轻量纯粹的 `toSessionSummary(meta)`。
- **移动端渲染与排序（`SessionCard.tsx` / `HomePage.tsx` / `SearchSheet.tsx`）**：
  - `SessionCard.tsx`：未读小黄点恢复为 `const showUnread = !!session.unread && locallyReadAt !== session.updatedAt;`，彻底根除子孙未读在父行亮黄点的缺陷；
  - `HomePage.tsx`：三种排序模式（最近活跃 / 进行中优先 / 未读优先）统一在客户端排序期推导，时间键由当前会话子集实时计算，状态与未读梯队恒取会话自身字段（2026-10-30 演进：「进行中优先」排序键改为家族子树最优有效状态冒泡 `bubbleFamilyRanks`，未读仍恒取自身，详见 [04-293-mobile-family-sort-archive-universe-parity.md](04-293-mobile-family-sort-archive-universe-parity.md)）；
  - `SearchSheet.tsx`：最近活跃对话列表由客户端通过 `computeFamilyTimestamps(arr)` 实时排序。
- **单测与契约更新**：
  - `sessionFamily.test.ts` 移除状态与标志聚合测试，固化时间戳推导与防环断言；
  - `remoteService.worktreeMerge.test.ts` 清理过时的家族 mock 字段；
  - 根目录 `AGENTS.md` 契约 22 补充固化「家族聚合仅限排序期时间推导（强制）」禁令。
---
---

### 七、展示态与配置操作解耦：彻底杜绝置顶/锁定/归档等操作刷新 updatedAt 污染真实活动时间（2026-09-17 收口）

#### 1. 问题背景与根因定位
在家族时间戳排序与展示时间解耦后，用户提出关键问题与诉求：
> 「置顶等操作不要改变左侧对话列表里显示的对话最近更新时间，只有对话提问等操作应该更新该时间，对吧」

经深度核查主进程代码，该问题完全属于**底层持久化接口职责未分离引发的功能设计遗漏与时间戳污染**：
1. **`touch()` 方法职责重叠**：此前主进程 `SessionManager` 内部的 `this.touch(meta)` 私有方法同时承担了「刷新 `meta.updatedAt = Date.now()`」与「元数据持久化落盘 `this.persistMetas()`」两项职责；
2. **展示态与配置操作误调**：大量纯展示态操作（置顶、锁定、归档、标已读、重命名）及运行期配置修改（切模型、思考深度、权限模式、计划模式、定时任务去向 rail、工作区调整、合流回源等）在持久化 meta 时，均沿用了 `this.touch(s.meta)`；
3. **产生的恶劣后果**：虽然操作当帧通过 `session.meta` 事件推送的增量 patch 中未携带 `updatedAt`，因此操作当刻渲染层可能未察觉时间跳变；但在主进程底层，`sessions.json` 已被盖上全新时间戳。应用重启或全量拉取列表后，一个几天前甚至几个月前已结束的历史会话仅仅因为用户点了一下「置顶」或「标为已读」，其最近活动时间就被篡改为“刚刚”，并在按更新时间排序的列表中被强行提至最前，严重扰乱用户的时间线与使用心智。

#### 2. 架构收口与全链路实现
确立核心原则：**会话元数据中的 `updatedAt` 仅表达该会话最后一次真实发生对话活动的时间，展示态与配置修改只持久化元数据，绝不刷新时间戳。**

1. **主进程接口严格分流（`src/main/engine/SessionManager.ts`）**：
   - 全面解耦 `updatedAt` 刷新与元数据落盘，所有展示态与配置操作直接调用 `this.persistMetas()` 执行纯落盘；
   - **共 17 处调用点彻底改造收口**：
     - **状态与生命周期展示态（5 处）**：置顶 `setPinned`、锁定 `setLocked`、归档/还原 `setArchived`、标记已读 `markRead`、重命名 `rename`；
     - **会话模型与参数配置（5 处）**：模型切换 `setModel`、子代理角色模型 `setSubagentModel`、思考深度档位 `setEffort`、权限模式 `setPermissionMode`、计划模式开关 `setPlanMode`；
     - **定时任务自动化去向（2 处）**：定时任务去向 rail 快照写入 `setCronRail`、去向决策表态 `resolveCronRail`；
     - **工作区与引擎生命周期（5 处）**：空会话原地切引擎（`forkToEngine` 内 2 处）、工作区多根目录调整 `setSessionWorkspace`、会话关闭清理 `close`、隔离检出合流回源 `rebindFromWorktree`、隔离区数据迁移 `worktreeMigrate`。
2. **收敛 `touch()` 的唯一合法调用面**：
   - `this.touch()` 的作用严格收紧为**真实对话活动专用**：仅在用户 prompt 派发（普通 prompt、带图转写 prompt、命令与 skill 执行等 4 处）时调用；
   - 会话回合开跑（`event.status === 'running'` 时 `s.meta.updatedAt = Date.now()`）与回合结算完成（`turn_end` 时 `s.meta.updatedAt = Date.now()`）继续保持时间戳盖章；
   - 方法注释同步更新，明确「置顶/锁定/归档/已读/重命名/模型/思考/权限/工作区/切引擎等展示态与配置操作一律直接 persistMetas()，绝不刷最近活动时间」红线。
3. **双端与配套逻辑对齐**：
   - 渲染层 `chatStore.ts` 的 `bumpSessionUpdatedAt` 此前已严格限定在回合开跑与回合结束时调用，主进程收口后实现全端同构；
   - 移动端通过 RPC 调用的操作（如置顶、归档、改名、标已读等）均由主进程 `SessionManager` 承载，双端同步彻底免除时间污染；
   - 总控台（`MissionControl`）关于 `completedAt` 独立盖章的注释同步纠偏：由旧的「会被已读/改名等展示态操作刷新」修正为「因 updatedAt 在回合开跑时也会刷新，表达不了完成顺序，故完成时刻需独立 completedAt 盖章」。

#### 3. 契约固化与回归验证
- **契约固化**：根目录 `AGENTS.md` 契约 22「会话展示时间与家族排序键解耦契约（强制）」补充固化该操作分类与红线禁令；
- **验证结果**：`npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 静态守卫 + check-reuse 架构检查）零错误通过。

---
---

### 八、赛马角色会话宿主家族挂接与历史数据幂等补齐：彻底解决有赛马对话按更新时间排序不前置缺陷（2026-09-28 功能设计遗漏收口）

#### 1. 问题背景与根因定位
用户在使用侧栏与会话列表「按更新时间排序」时提出关键问题：
> 「按更新时间排序，有赛马的对话为何不排到前面」

排查确认，该问题属于**赛马角色会话创建链路遗漏宿主家族挂接（parentId 缺失）引发的功能设计遗漏收口**：
1. **家族冒泡机制完好，但数据边断裂**：契约 22 确立了「展示时间与排序键解耦」机制，会话卡片显示自身真实的 `updatedAt`，整树上浮依靠 `computeFamilyTimestamps`（`@shared/sessionFamily`）沿 `parentId` 链自底向上为祖先节点冒泡最大时间戳作为排序衍生键；
2. **派发创建全链路遗漏 `parentSessionId` 挂接**：`RaceOrchestrator` 创建赛马角色会话（`spawnRole` 与 `ensurePreJudgeSession`）→ `RaceManager.spawn` → `SessionManager.create` 的全链路中，角色会话元数据仅盖了 `raceId` 隐藏标记，**从未向元数据写入 `parentId: req.parentSessionId`**（`parentId` 恒为 `undefined`）；
3. **断链后果**：`computeFamilyTimestamps` 在构建家族树时，无法建立赛马角色会话（racerA/B/C/judge/builder/auditor/preJudge）与宿主会话之间的父子血统关系。赛马在后台活跃推进时，角色会话的最新活动时间戳被隔绝在孤岛中，宿主对话的排序时间戳停留在发起前的旧时刻，按更新时间排序严重沉底（真实数据实测用户本机 39 个历史角色会话 `parentId` 全为 `undefined`，宿主「气泡定位滚动异常」自身显示 13:41，角色会话已跑到 21:47，排序仅列第 37 位）；
4. **历史数据存量断链**：历史创建的角色会话均无 `parentId`，若仅修新发令链路，已存在的历史或在途赛马依然无法带动宿主会话上浮。

#### 2. 架构收口与全链路实现
1. **接口与派发链路全面透传 `parentSessionId`**：
   - `SessionCreateRequest`（`src/shared/ipc.ts`）与 `RaceSpawnSpec`（`src/main/race/RaceOrchestrator.ts`）新增 `parentSessionId?: string` 字段；
   - `RaceOrchestrator` 的 `spawnRole` 与 `ensurePreJudgeSession` 在调用 `this.host.spawn` 时显式传入 `parentSessionId: g.parentSessionId`；
   - `RaceManager.spawn` 将 `spec.parentSessionId` 完整透传给 `sessions.create`；
   - `SessionManager.create` 在 `req.raceId` 存在时将 `parentId` 赋值为 `req.parentSessionId`（总控台直发无宿主保持 `undefined` 独立根会话语义），使不可见的角色会话正式成为宿主对话的家族子孙。
2. **存量历史数据幂等自愈补齐（`linkRaceRoleFamilies`）**：
   - `SessionManager` 新增 `linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void`；
   - `RaceManager` 构造函数在 `loadPersisted()` 与 `backfillBuilderLinks()` 后即时调用，传入 `(raceId) => this.orchestrator.get(raceId)?.parentSessionId`；
   - 遍历 `sessions`，对 `raceId` 存在且 `parentId` 为空的会话，若宿主会话存活则安全回填 `parentId` 并持久化；幂等设计，已有挂接或宿主已删跳过，重复启动零副作用（真实环境成功自愈用户本机 18 个历史角色会话）。
3. **连带语义严密收口与防误杀**：
   - **分支判据排除赛马角色**：`SessionManager.startRuntimeInner` 中静默降级补种判定原为 `!s.meta.parentId && !s.meta.chained`；赛马角色拥有 `parentId` 但并非继承历史的 fork 分支（其 `contextSeed` 为引擎初始化提示词而非祖先上下文），调整为 `const isForkBranch = (!!s.meta.parentId && !s.meta.raceId) || !!s.meta.chained;`，防止角色会话误吃「分支不补种」豁免导致失忆；
   - **渲染层思考深度回填放行**：`chatStore.hydrateSession` 中旧会话 effort 回填条件放行角色会话 `(!liveMeta.parentId || !!liveMeta.raceId)`，确保角色会话自身回合盖章的思考档位正常回填。

#### 3. 契约固化与回归验证
- **契约固化**：根目录 `AGENTS.md` 契约 22 补充固化「赛马角色会话家族挂接（强制）」规范；
- **自动化单测（`src/main/race/RaceOrchestrator.hostFamilyLink.test.ts`）**：新增 5 项单元测试：
  1. 有宿主时角色会话全量携带 `parentSessionId`；
  2. 无宿主直发赛马保持 `undefined` 原行为；
  3. 家族冒泡能够将角色会话最新活动精确映射到宿主排序键，且宿主与角色自身 `updatedAt` 毫厘不差完全不改写（契约 22 红线）；
  4. `linkRaceRoleFamilies` 能够幂等补齐存量角色会话挂接，且重复调用不破坏已有状态；
  5. 宿主缺失或已删除时安全降级不挂家族边。
- **可失败性反例自检（契约 203）**：故意在 `RaceOrchestrator` 派发中撤销 `parentSessionId`，对应单测精确转红抛出 `AssertionError: expected undefined to be 'host-1'`，还原即绿。
- **真实数据验证**：用户真实数据模拟计算，宿主「气泡定位滚动异常」排序位置直接从 **37 位跃升至 16 位**（可见总会话 157），完全达到预期。
- **编译检查**：`npm run typecheck:node` 与 `npm run typecheck:web`（含 hooks-guard、check-reuse、ui-guard 三重门禁）全部 100% 绿灯通过。

> [← 返回总览](../index.md)
