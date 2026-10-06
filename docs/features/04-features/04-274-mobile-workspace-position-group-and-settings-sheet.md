# 4.274 手机端首页命名工作区一级位置组与工作区设置框（workspaceId 跨端投影 · PublicSettings.workspaces 下发 · 组头 Layers 图标/N 目录胶囊/左滑设置 · 删除能力仅桌面保留）

## 1. 用户诉求与设计根因

用户在手机端（`mobile/` PWA）首页看到工作区会话散落，先问「手机端首页这里怎么设计 workspace 的展示形式呢？」，随后连续三轮收口反馈：①「点击 x 目录要显示有几个目录。不要设置三个点常驻，可以改成右滑出现再滑就弹出设置框？」；②「要左滑出现设置按钮，再继续滑则弹出设置窗。设置窗口里最好也说明这个 workspace 里包含哪些个项。」；③「手机端不要这个」「手机端不需要删除 workspace」。

### 根因：手机端根本没有「工作区」概念，只有「项目组 + 聊天组」两档

- 分组键 = `worktreeSource ?? cwd`（`mobile/src/pages/projectGroups.ts` 的 `projectRawKey`），纯聊天归 `''`；
- 组头只有两种图标：`Ic name="folder"` / `MessageSquare`，右侧仅会话数；
- 手机端拿不到 `workspaceId` —— `SessionSummary` 投影里没有该字段（`src/shared/remote.ts` / `mobile/src/rpc/protocol.ts` / `src/main/remote/settingsProjection.ts` 的 `toSessionSummary` 均无）。

由此产生两个**功能性缺陷**（不是审美问题）：

1. **同一工作区在首页分裂成多个组** —— 工作区会话的 `cwd` 会随 active 目录切换（`SessionManager.sessionWorkspaceUpdate` 可把 `cwd` 指到任一成员目录），只按 cwd 分组时，active 落在 `folders[1]` 的会话会被拆进另一个项目组；
2. **桌面自定义的工作区名在手机端永久不可见** —— 用户在工作区里开会话，回到手机端看到的是某个成员目录的目录名，与他在桌面建的名字对不上。

**判据：功能设计遗漏** —— 桌面侧栏早已是四档（置顶 / 工作区（命名实体）/ 项目 / 聊天），手机端只规划了两档。

---

## 2. 核心设计与收口方案

### ① 工作区升格为「一级位置组」，与项目组同序混排（`mobile/src/pages/projectGroups.ts`）

不做固定分区，而是把「按项目分组」抽象成**按位置分组**，工作区组与项目组同级竞争排序（组序仍由组内最新活跃决定，沿用手机端既有心智）：

- `PositionGroupKind = 'workspace' | 'project' | 'chat'`；
- 工作区分组键 `ws:<id>`（命名空间化，与项目组路径键天然不撞 —— 路径键不会以 `ws:` 开头），折叠状态沿用既有 `collapsedProjects` 持久化；
- `ProjectGroup` 新增 `workspaceId`（消费侧据此定位实体，不必反解 key 字符串格式）与 `folderCount`；
- **孤儿降级**：`workspaceId` 指向已删实体时回落 cwd 项目分组 —— 与桌面 `groupSessions` 的 `wsIds.has()` 判据同源，两端必须给出同一个答案。

### ② 组头（`mobile/src/pages/HomePage.tsx` 的 `PositionGroupHeader`）

- 图标：工作区用 **Layers** 图形（金色，与新建抽屉 Workspace 卡同款），与项目组的 `folder`、聊天气泡一眼可分；
- 文案：工作区名 + **「N 目录」胶囊**（独立热区，带 `›` 暗示可点）+ 会话数 + 折叠箭头；
- **不设常驻 ⋯ 菜单**：操作入口改为**左滑**（与会话卡左滑归档同款两段式手势心智，复用 `activeSwipeId` 全局单行互斥）——
  - 短滑（≥32px）停留：露出「⚙ 工作区设置」，点它打开设置框；
  - 继续深滑（≥140px，触觉中档震动）：松手直接打开设置框，标签动态切「松手打开设置」；
  - 反向右滑强阻尼阻断；松手后 320ms 吞掉浏览器合成 click 防误触折叠。

组行仅 35px 高，故露出区必须用**横向**「圆钮 + 右侧单行标签」（竖向「圆钮 + 下方标签」会被行高裁切，实测标签被削一半）。

### ③ 工作区设置框（信息与操作同框）

- **工作区目录**卡片：成员清单（首个标金色「主目录」）+ 目录数徽标 + 说明文案；
- **包含对话**卡片：该工作区下**全部**会话（含置顶 —— 置顶成员被抽出到置顶组，不能只数渲染出的非置顶组）的标题 / 当前 active 目录 / 相对时间，可点直达，超 4 条折叠为「以及其他 N 个对话」；
- **操作**：仅「重命名」。

**目录清单三源兜底**（用户实测报障「点开没显示具体包含哪个项目」后补）：

1. 新桌面下发的实体 `folders`（权威，含未开会话的空目录）；
2. 会话 `workspaceRoots` 反推（旧桌面唯一可用来源 —— 旧投影只发 `workspaceId` + `workspaceRoots`，实体不带 `folders`）；
3. 会话 `cwd` 反推（连 `workspaceRoots` 都没有的极旧形态）。

### ④ 数据通路（此前手机端拿不到 workspaceId）

- `SessionSummary.workspaceId` 加入 `src/shared/remote.ts` + `mobile/src/rpc/protocol.ts`（契约 206 的 R3 parity 门禁强制成对），`toSessionSummary` 投影；
- `PublicSettings.workspaces` 下发实体，首页零额外往返（`refreshAll` 已拉 `settings.getPublic`）；
- **`PublicSettingsPatch` 必须 `Omit<'workspaces'>`** —— 防手机端 `settings.update` 回写整表覆盖实体真源；
- 桌面 IPC 三条写入路径（`workspaceCreate` / `workspaceRename` / `workspaceRemove` + `sessionWorkspaceUpdate`）补 `broadcastSettings` —— 此前只写不推，桌面改名手机端永远看不到。

### ⑤ 远端重命名 RPC（`src/main/remote/rpcHandler.ts`）

新增 `workspace.rename`（实体不存在 → 4004，前端提示已被移除并全量对账），`RemoteWorkspaceEntry` 由 `toRemoteWorkspaceEntry`（`settingsProjection.ts` 单一真源，rpcHandler 与 `toPublicSettings` 共用）投影 —— 成员**只给显示名**（路径末段），完整绝对路径属桌面磁盘结构、永不下发（与既有「路径不外发」同一隐私边界）。

### ⑥ 手机端不提供工作区移除入口（用户决策）

「删除 workspace」实测语义只是**摘掉 `settings.workspaces` 里的命名分组实体**，不删对话、不删文件、不碰磁盘。用户裁决手机端不需要该能力，故整条路径下架：UI（菜单项 / 二次确认弹窗）、状态（`wsRemoving` / 确认处理器 / 返回键栈帧）、store 动作（`remoteStore.removeWorkspace`）、i18n 四键、**手机端专用 RPC `workspace.remove`** 全部删除。

**桌面端完全保留**：`IPC.workspaceRemove` → `SessionManager.workspaceRemove()` → 侧栏「从侧栏移除」入口与 `chatStore.removeWorkspace` 原样不动。`SessionManager.workspaceRemove` 的语义测试（只摘实体、会话快照原样保留）继续覆盖桌面入口。

---

## 3. 关键改动文件清单

| 文件 | 改动 |
| --- | --- |
| `mobile/src/pages/projectGroups.ts` | `PositionGroupKind` / `ProjectGroup.workspaceId`+`folderCount` / `WorkspaceRef`（含 `folders`）/ 工作区优先分组与孤儿降级 |
| `mobile/src/pages/HomePage.tsx` | `PositionGroupHeader`（Layers 图标 + N 目录胶囊 + 左滑两段式）/ 工作区设置框（目录 + 包含对话 + 重命名）/ `wsSessions` 与目录三源兜底 |
| `mobile/src/store/remoteStore.ts` | `renameWorkspace` 动作（`workspace.rename` + 本地设置快照改写 + 4004 自愈） |
| `mobile/src/rpc/protocol.ts` | `SessionSummary.workspaceId` / `PublicSettings.workspaces` / `PublicSettingsPatch` 排除 `workspaces` / `RemoteWorkspaceEntry.folders` |
| `mobile/src/components/TurnParts.tsx` | `Ic` 注册表补 `layers` 图标 |
| `mobile/src/i18n/{zh,en,types}.ts` | 工作区设置框文案键（工作区设置 / 目录清单 / 主目录 / 包含对话 / 松手打开设置 等） |
| `mobile/src/pages/ArchivePage.tsx` | 归档页分组同步接入工作区（组头图标 kind-aware） |
| `src/shared/remote.ts` | `SessionSummary.workspaceId` / `PublicSettings.workspaces` / `RemoteWorkspaceEntry.folders` |
| `src/main/remote/settingsProjection.ts` | `toSessionSummary` 投影 `workspaceId` / `toRemoteWorkspaceEntry` 单一真源 / `toPublicSettings.workspaces` |
| `src/main/remote/rpcHandler.ts` | `workspace.rename` RPC；`workspace.remove` 已随手机端下架删除 |
| `src/main/ipc.ts` | 工作区三条写入路径 + `sessionWorkspaceUpdate` 补 `broadcastSettings` |

---

## 4. 自动化测试与全量验证

- **新增回归**：`mobile/src/pages/HomePage.workspaceGroup.test.tsx`（11 例：聚组不分裂 / 孤儿回落 / 目录胶囊列成员 / 无常驻 ⋯ / 反向右滑阻断 / 左滑停留露出 / 深滑贯穿开设置框 / 设置框完整说明包含项 / 重命名走 RPC / **旧桌面形态目录清单仍完整** / **置顶会话计入包含对话** / **不提供移除入口**）；
- `mobile/src/pages/projectGroups.test.ts` 补工作区用例；`src/main/remote/settingsProjection.test.ts` 补实体投影（含「绝对路径绝不下发」断言）；`src/main/remote/rpcHandler.workspaceBroadcast.test.ts` 补 `workspace.rename` 回包与 4004；`src/main/engine/SessionManager.workspaceRemove.test.ts` 钉住移除语义（只摘实体、会话快照逐字段保留、未知 id 幂等）；
- **契约 203 可失败性自检**逐项执行：改坏分组实现 → 5 例转红；改坏投影 → 1 例转红；改坏广播/4004 → 2 例转红；改坏深滑分支与目录胶囊 → 4 例转红；去掉目录兜底 → 1 例转红；去掉置顶会话来源 → 1 例转红；把移除入口放回设置框 → 1 例转红；全部还原复绿；
- **真实浏览器端到端**（真实 `mobile/dist` 构建产物 + 同信封协议探针 host）：聚组渲染（两个 active 目录不同不分裂）、目录胶囊列出成员（主目录标注）、短滑停留露出、深滑贯穿开设置框、重命名往返、**移除入口不存在**（`button[aria-label="移除工作区"]` 为 false）逐项截图确认；
- 门禁：`typecheck:mobile` / `typecheck:node` 零错误，`check-reuse` / `ui-guard` / `hooks-guard` OK，`scope:check` 零越界。

---

## 5. 关联模块与规范沉淀

- 关联模块：[04-01 会话与侧栏](04-01-session-sidebar.md)、[04-78 手机端 UI 品牌化 · 工作区卡片](04-78-mobile-ui-parity-and-workspace.md)、[04-126 移动端会话元信息分流与项目分组](04-126-mobile-chat-mode-session-card-and-scratch-dir-isolation.md)、[04-155 跨端项目路径键规范化与会话分组收敛](04-155-project-grouping-path-key-normalization-and-cwd-guard.md)、[04-206 侧栏成员谓词与展示集同源](04-206-sidebar-member-predicate-and-parity.md)、[04-53 手机 PWA 远程控制主模块](04-53-mobile-pwa-remote-control.md)
- 研发规范沉淀：根目录 `AGENTS.md` 契约 248（跨端命名工作区位置组与手机端不提供移除入口）。

---

## 6. 折叠态天体星轨态势、去黄色大横条与设置页名片化重构（2026-09-29 收口 · 契约 262）

### ① 用户反馈与问题场景
用户在手机端使用工作区时连提四条视觉与交互反馈：
1. 「折叠后project或者workspace如果有正在执行的任务，该怎么体现出来呢？设计下？」；
2. 「星芒环绕左侧文件夹工作区图标呢？和对话引擎图标的星芒环绕对齐，会因为图标太小不好做吗」；
3. 「现在工作区下面的项目数量展示我觉得不优雅，太抢视线，怎么设计呢」；
4. 「手机端工作区设置就不展示包含的对话了吧，然后那个设置页的样式我也觉得不够优雅；方案2把重命名这个低频操作做成标题旁的铅笔，我觉得更好；workspace展开态，左侧图标就不需要黄色高亮了吧」。

### ② 根因剖析
- **折叠态势黑洞**：工作区或项目折叠后，组内会话卡片连同卡上的 `PlanetOrbit` 引擎公转星轨全部隐藏，用户无法感知后台长任务正在运行；状态若直接与会话总数结合，会导致潜意识误判为「所有会话都在跑」的严重数字歧义。
- **展开态黄色横条割裂**：早期设计在工作区展开后，于组头与首张会话卡片之间插入了浅黄色底色的独立卡片（Box-in-Box），复读目录信息并抢占单行，破坏了会话列表的一体化流式节奏。
- **设置弹层嵌套粗糙与冗余**：设置弹窗内不仅包含多层嵌套卡片盒，还机械平铺了外部列表已经可见的全部会话列表，底部孤零零悬挂单行重命名文字；展开态左侧图标常驻高亮金色反客为主。

### ③ 关键改动与实现细节
1. **左侧图标微缩天体引力星轨动效（`PlanetOrbit`）**：
   - 组头左侧图标采用 `h-5 w-5`（20×20px）定宽定高居中槽位；
   - 折叠态且组内存在在跑会话（`status === 'running'` / `dispatching[sessionId]` / 赛马进行中）时，挂载 `PlanetOrbit`（半径 10.5px 金色虚线引力圈 + 3 颗 `[2.2, 1.7, 1.4]`px 错峰脉冲四角星芒顺时针 3.2s 匀速公转），同时点亮图标金色 `var(--accent)`；
   - 展开态（`!collapsed`）静默收起星轨与黄色高亮，图标自动回归低调克制的中性软墨色（`var(--ink-soft)`）；任务完成自动退场。
2. **彻底移除展开态黄色横条，收敛为组头微标 `×N`**：
   - 彻底删除会话列表顶部的黄色侵入性大横条；
   - 工作区名称右侧紧随素雅的 10.5px 中性微标 `×N`（对齐桌面端 `Sidebar.tsx` `×{folders.length}` 规范）；**该微标为纯展示、不可点**（点击落点归整行折叠热区 —— 用户实测「太容易误触了」后于 2026-10-06 收敛，详见 [04-322](04-322-mobile-home-group-swipe-new-chat.md) §4）；展开后直接无缝呈现会话流。
3. **工作区设置弹层沉浸名片风格重构**：
   - 彻底移除弹层内的「包含对话」长列表，弹窗高度从半屏压缩到 ~220px 黄金紧凑高度；
   - 标题栏一体化集成极简弱化中性微胶囊 `[ ✏️ 重命名 ]`（字号 11px，点击触发改名），干掉底部孤立的重命名行；
   - 目录清单升级为 iOS Inset Grouped 一体化卡片（`rounded-2xl divide-y`），说明文字外移为呼吸感注脚。

### ④ 验证与回归
- 新增 `mobile/src/pages/HomePage.positionGroup.test.tsx` 6 项测试全绿（覆盖空闲折叠、running 折叠、dispatching 折叠、赛马在跑折叠、展开收敛与任务结束退场；通过契约 203 可失败性反例自检）；
- 更新 `mobile/src/pages/HomePage.workspaceGroup.test.tsx` 18 项测试全绿；
- `npm run typecheck` 全量通过；`npm run scope:check` 0 越界。

---

## 7. 组头左滑入口可达性根治（2026-09-29 收口 · 契约 269）

### ① 用户反馈与问题场景

用户真机使用手机端首页时反馈：**「这个工作区设置，不像归档按钮一样一滑动就有，反复滑动好几次才能出现，好难操作」**（附实拍截图：首页多工作区组 / 项目组交错长列表）。

即同为「左滑露出动作钮」的两段式手势，会话卡的归档钮**一滑即出**，工作区组头的设置钮却要反复试 —— 这是**同一手势心智在两条实现上分叉**，判为**功能设计遗漏**（组头手势只规划了「能滑出来」，漏规划了「拖拽过程可见」与「状态与 DOM 同源」两个维度）。

### ② 根因剖析（三条实现层缺陷，真机链路确定性复现）

以真实构建产物（`mobile/dist`）+ 真实 Chromium 合成触摸事件探针复现（见下「验证」）：

1. **拖拽全程零可见反馈** —— 会话卡 `SessionCard.paint()` 每帧按拖拽进度驱动 hint 层透明度（`hint.style.opacity = p * 0.96`），手指一动归档圆钮就跟着长出来；而组头的 hint 透明度**只由 ref 回调按 `swipeOpen` 置 0/1**，`paint()` 根本没碰它，`swipeOpen` 又只在**松手后**才为真 ⇒ 拖动全程恒为 `opacity: 0`。实测拖到 −104px 全程 hint 透明度 = **0.000**（会话卡同期 0.25 → 0.96）。用户拖到一半「什么都看不见」，没够到 32px 阈值就完全无感，只能反复试。
2. **错位卡死：行歪在 −104px 却不可见不可点** —— `gesture.current.locked` 在 `touchend` 后**不复位**（只在下次 `touchstart` 重置），而互斥 effect 写成 `if (!swipeOpen && gesture.current.locked !== 'h') settle(0, false)` ⇒ 本行 locked 残留 `'h'` 时整段跳过，永远停在 `translateX(-104)`；露出层由 `swipeOpen`（false）驱动 ⇒ `opacity: 0` + `pointer-events: none`。界面「歪着 104px 却什么都没有、还点不动」，下一次起手基准又从 0 起算 ⇒ 怎么滑都够不到阈值。两条现实触发路径（均无需刁钻手势，修复前各 3/3 确定性复现）：**连续滑两个工作区组头**（滑开 A → 滑 B 抢走 `activeSwipeId` → A 永久错位）；**列表一滚动**（`handleHomeScroll` 无条件清 `activeSwipeId`，露出态行随即掉进同一错位态）。
3. **长按在拖动途中抢走手势** —— 真人慢滑起手常先按住几十毫秒，500ms 长按计时器会在拖动途中点火，直接弹出设置框并清掉 `activeSwipeId`，手指还按着的那一行停在半途偏移上（实测 1/6 轮命中，表现为关掉设置框后看到一行「歪着」）。

### ③ 关键改动与实现细节（`mobile/src/pages/HomePage.tsx` 的 `PositionGroupHeader`）

1. **拖拽期渐显（与会话卡同款）** —— `paint()` 内新增 `hintRef.current.style.opacity = (p * 0.96).toFixed(3)`，并**移除**原来按 `swipeOpen` 覆写透明度的 ref 回调（那会让拖动全程恒为 0）；露出层可点性仍由 `swipeOpen` 驱动，两者职责分离。
2. **互斥 effect 改为「按真实位移自愈」** —— 判据从 `gesture.current.locked` 换成读取 track 的**真实** `translateX`（`readTrackX()`）：`if (swipeOpen || draggingRef.current) return; if (Math.abs(readTrackX()) > 1) settle(0, false);`。唯一不弹回的窗口是**手指正按在本行横向拖动**（新增 `draggingRef`），此时弹回等于把行从手指下抽走。
3. **手势基准恒取真实位移** —— `onTouchStart` 与**横向锁定那一刻**都调 `readTrackX()` 取基准（不再用「`swipeOpen` 为真就当 −104」的推断）；锁定瞬间同时重置速度采样（防把弹回位移算进甩动速度）并清掉在途 transition（拖拽期必须零 transition，否则位移被 280ms 缓动吃掉）。
4. **`touchend` 状态回写** —— 「原本已展开」分支补 `onSwipeOpenChange?.(true)`：露出层完全由 `swipeOpen` 驱动，而「原本已展开」不等于「状态仍为真」（拖动期间滚动会清位），只写位移不回写状态就会留下不可见不可点的错位态。
5. **长按让位横滑** —— 位移越过死区（>4px）即取消长按（长按语义是「按住不动」），横向锁定那一刻再补一次 `clearLongPress()` 双保险；`touchend` 在长按已触发时显式 `settle(0, false)` 归零，杜绝半途偏移残留。
6. **`readTrackX` 兜底** —— `DOMMatrixReadOnly` 缺失的环境（老 WebView / jsdom）退回 `matrix(...)` / `translateX(...)` 文本解析；缺这条兜底时位移恒读成 0，自愈与基准重读会双双静默失效（回归测试也就覆盖不到真路径）。
7. **`onTouchCancel` 具名化** —— 补 `draggingRef.current = false`，与 `touchend` 同一收尾口径。

### ④ 验证与回归

- **新增回归 4 例**（`mobile/src/pages/HomePage.workspaceGroup.test.tsx` 的「左滑入口可达性」describe）：拖拽中途露出层随位移渐显（一次连续拖拽逐点采样 `-40 → -70 → -100px`，全程不松手）、滑开一行再滑另一行前一行自愈回位、错位态下起手基准取真实位移、停留态可点性与回位后不可点；另补「慢滑不误触长按且不留半途偏移」1 例。**可失败性自检**：把 `HomePage.tsx` 回退到修复前，该 describe 立刻 2 例转红（`拖拽即应有可见反馈（实测 0 → 0 → 0 → 0）`、`A 应自愈回位，实测 translateX(-104px)`），还原即绿 —— 非空转测试。
- **真机链路探针**（`probes/_mobile-ws-header/`，真实 Chromium + CDP `Input.dispatchTouchEvent` 合成触摸 + 伺服真实构建产物 `mobile/dist`）：缺陷不变量（稳定后「位移未归零但露出层不可见/不可点」）违反数 **9 → 0**；干净复位后**一次滑开 10/10**；阈值口径与归档卡**逐距离一致**（−20/−30px 都不开、−40px 起都开，同为 32px）；拖拽中途 −100px 时 hint 透明度 **0.923**（修复前 0）。
- `npm run typecheck`（Node + Web + Mobile）全绿；mobile 全量 **173 文件 / 1067 用例**通过；`npm run scope:check` 0 越界。
- **待用户实测**：手机端刷新首页后，在工作区组头（金色 layers 图标那行）左滑 —— 应当**手指一动就看到「工作区设置」渐显**，滑过约 1/4 屏宽松手即停留可点；滑开一行再滑别的行，前一行应干净弹回而不是「歪着」。

---

## 8. 移动端工作区组头纯净通栏热区与测试断言加固（2026-10-01 对齐与加固 · 契约 262/269）

### ① 用户反馈与问题场景
用户附手机端实拍截图提问：「移动端workspace右边显示几个目录，又难看，有遮挡了点击展开折叠的热区，怎么设计下」。
经排查分析：用户截图呈现的是早期历史形态（右侧堆叠独立「N 目录 >」胶囊与会话数及旋转折叠箭头），存在三重体验硬伤：
1. **双箭头套娃冲突**：`3 目录 >` 自带小右箭头，紧挨着右侧的折叠展开箭头 `>`，并列两个语义完全不同的箭头，视觉极度混乱；
2. **挤占标题宽度**：右侧双胶囊霸占约 110px 宽度，导致长名称工作区（如 `cc-switch + codex + demo-proxy`）被严重截断；
3. **切碎并遮挡折叠展开热区**：右手单手握持手机时，拇指落点天然在屏幕右半区，本想点击展开/折叠，结果正好落在 `[ 3 目录 > ]` 上，误弹出了工作区设置抽屉。

### ② 交互设计对齐与现状确认（契约 262/269）
经全量核验最新代码库 HEAD，确认工作区组头已全面收口契约 262 与契约 269 规范：
1. **组头右侧纯净化（去胶囊、去双箭头）**：右侧规格与项目组 100% 对齐（仅保留 `[会话数]` + `折叠旋转箭头`），消除双箭头视觉混乱，横向空间全量释放给工作区名；
2. **整行通栏展开/折叠热区**：组头重构为整行单一交互容器（`PositionGroupHeader`），右半区任意落点均精准触发展开/折叠，零误触；
3. **目录数量收敛为微标**：以极淡微标 `×N`（10.5px `var(--ink-faint)`）紧随工作区名称呈现，不挤占右侧空间；
4. **多维便捷设置入口保留**：整行左滑露出设置圆钮、深滑贯穿（≥140px）松手直接打开设置（长按 500ms 入口已按用户决策下架）；
5. **展开后子列表保持纯净流式呈现**：彻底消除历史版本在子会话流顶部插入侵入性黄色大横条的缺陷。

### ③ 测试套件加固与断言解耦（`mobile/src/pages/HomePage.workspaceGroup.test.tsx`）
1. 修复 `buttonByText` 在多元素匹配时的脆弱性，支持同时比对 `textContent`、`aria-label` 与 `title`；
2. 更新工作区聚组断言：断言组头纯净不包含多余目录胶囊，解耦脆弱的行内硬断言；
3. 强化设置抽屉操作项断言为按钮级精确存在断言；
4. 长按相关用例已按「长按不绑任何动作」的用户决策改写为「长按不弹任何面板」与「长按后拖动松手位移干净归零」（见 [04-322](04-322-mobile-home-group-swipe-new-chat.md) §4）。

### ④ 验证与回归
- `mobile/src/pages/HomePage.workspaceGroup.test.tsx` 13 项测试全绿；
- HomePage 全套 9 个测试套件共 52 项单测全绿；
- 全工程 `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误全通过；
- `npm run scope:check` 0 越界。
