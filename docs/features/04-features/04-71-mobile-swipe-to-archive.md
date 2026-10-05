# 4.71 手机端会话卡左滑归档手势（方向锁 / 橡皮筋 / 半程回弹 / 过半归档 + 桌面 `session.setArchived` RPC）

> 2026-08-25 落地 · 把手机端 `SessionCard` 的左滑归档入口从「最粗糙的平移 + 半程判定」升格为完整手势协议（方向锁 / 橡皮筋 / 半程回弹 / 过半归档 / busy 弹性墙 / 回弹途中再接手 / flick 补判），并补桌面 `session.setArchived` RPC（含赛马 busy 拦截）。属「手机端 SessionCard 只按字面 swipe-to-archive 实现、未按『完整手势协议 + 跨组件状态机』规划」的功能设计补齐。

## 1. 触发 / 背景

桌面 ChatView 右键/侧栏 ⋯ 菜单「归档对话」早已存在并遵循完整 busy 拦截；手机端会话卡从 04-53 上线起只有「左滑 76px 露按钮 / 过半松手调 RPC」的最粗糙版本：

- 无方向锁：纵向滚动与横向滑动互相打架，列表滚动一卡一卡；
- 无橡皮筋：越界就硬贴边，手感脆；
- busy 会话能拖过半程：与桌面禁用按钮语义不一致；
- 离场无动画：RPC 一返回立刻 `set` 过滤、卡片瞬移消失、行高不回拢；
- 回弹途中再按住会跳变：基准丢失；
- 桌面无 `session.setArchived` RPC，手机端走的是 `client.call('session.setArchived', …)` 直接调主进程方法 —— 桌面协议 SSOT 漏端点。

属「手机端 SessionCard 只按字面 swipe-to-archive 实现、未按『完整手势协议 + 桌面 RPC + 跨组件状态机』规划」的功能设计补齐。

## 2. 桌面 RPC `session.setArchived`（src/main/remote/rpcHandler.ts）

新增端点（已补登 [04-53 §4 协议 SSOT](04-53-mobile-pwa-remote-control.md) RPC 列表）：

- 入参 `{sessionId: string}`；只支持 `archived=true`（归档），反向（还原）没有入口 —— 生命周期动作留桌面（同桌面 `chatStore.archiveSession` 单向语义）；
- busy 拦截同桌面 `chatStore.archiveSession` 口径（`starting` / `running` / `isDispatching` / `isUndoing`），命中抛 `4009 busy`；
- **赛马 busy 拦截** —— 宿主会话名下若存在进行中赛马（`isRaceActive(g) && g.parentSessionId === sessionId`）一并抛 `4009 busy`（与桌面 chatStore 口径一致）。这要求 RpcHandler 拿到 `RaceManager` 引用：经 `RemoteServiceDeps.race?: RaceManager` 可选依赖 → `RpcHandler.deps.race` → 透传 `deps.race?.list()` 查询，不传则退化为「只查会话级 busy」，向后兼容单测；
- 成功后 `sessions.setArchived(id, true)` → `touch(meta)` → `persistMetas()` → `onMetasChanged()` 触发既有 `session.listChanged` 推送，手机端 `handleEvent('session.listChanged')` 自动 `refreshAll()` 与所有设备对账；
- 日志：`log.info(SCOPE, 'session archived via remote', { sessionId })`，method 级别只记 ID、不记业务 payload（同 04-53 日志规范）。

依赖接线变更：`RemoteServiceDeps` 新增 `race?: RaceManager`（`src/main/remote/remoteService.ts:104-105`），构造时按可选透传给 RpcHandler（`...(deps.race ? { race: deps.race } : {})`），`src/main/index.ts:449` 在 `initRemoteService` 调用处补 `race` 入参。

## 3. 手机端手势协议（mobile/src/components/SessionCard.tsx + mobile/src/styles/index.css）

### 3.1 手势交互（`SessionCard` 主组件）

```
            ┌── swipe-track（卡片本体）
swipe-root ─┤
            └── swipe-hint（背景归档圆钮 + 「归档」标签）
```

**状态机**：
- 起始：根挂 `.swipe-track` `translateX(0)`、`.swipe-hint` 透明；
- `touchstart`：记 `gesture.x0/y0`，方向锁 null；
- `touchmove`：
  - 首 5px 内判主方向 —— `|dx|>|dy|` 锁 `'h'`（横），否则锁 `'v'`（纵）；
  - 横锁后：横向位移不抢列表滚动（容器 `touch-action: pan-y`，React passive 监听不需 preventDefault），纵向位移照常滚动；
  - 实时计算 `p = min(1, max(0, -x / REVEAL_W=76))`，直写各层样式：
    - 卡片 `transform/opacity` 零延迟跟随；
    - 圆钮 `opacity = 0.35 + 0.65·p`、`transform = scale(0.62 + 0.38·p)`（初始 62% 缩放淡入、满格 100%）；
    - 标签 `opacity = p²`（开头慢、末端快，与圆钮错峰亮相）；
  - 越过 `COMMIT_AT = REVEAL_W/2`（38px）瞬间触发一次 React 状态 `armed=true` —— `.swipe-disc.disc-armed` 切换为金色实心 + `box-shadow: 0 0 0 4px accent/20` 外圈光晕（「松手即归档」的视觉承诺）；
- `touchend`：
  - 在 110ms 采样窗口 `[g.samples[0], g.samples.last]` 内算瞬时速度 `v = Δx/Δt`；
  - 末尾样本超过 110ms（停顿后抬手）：按 `v=0` 算，防「快甩后停一下松手」误判 flick；
  - **过半松手 / flick(v ≤ -0.45 px/ms) 任一成立**：卡片滑出淡出（280ms）+ 圆钮完整亮相 + `setTimeout(110ms)` 后行高合拢（grid-rows 0fr → 200ms）→ 整行收拢 → `commitRef=true` + 调 `archiveSession(sessionId)`；
  - 否则：沿 house 曲线 `cubic-bezier(0.32, 0.72, 0, 1)` 280ms 弹回原位；
- **回弹途中再按住**：摘 `.swipe-settle` 类、读 `computedTransform` 冻结为新基准 `baseX`、继续走拖拽路径，无跳变；
- **busy 弹性墙**（`starting`/`running`/`dispatching`）：最多拖到 `BUSY_CAP=22px`（与 commit 阈 38px 留 16px 缓冲），越界橡皮筋衰减 `extra · 0.32`；用户明确推过半程松手仍走「回弹 + toast『会话进行中，无法归档』」路径（同桌面禁用按钮 + tooltip 语义）；
- **locked 锁定拦截（2026-08-29 锁定保护补齐）**：当 `session.locked` 为 true 时，背景圆钮由归档图标切换为 🔒 锁图标，标签显示「已锁定」；滑动过半或点击归档圆钮均不触发归档，而是弹回并 Toast 提示「对话已锁定，请先解锁后再归档」（详见 §4.115）。
**误触防护**：松手后 250ms 内的合成 `click` 吞掉（防拖拽结束误开会话）—— `lastSwipeAt` 短窗判定。

### 3.2 动效分层（mobile/src/styles/index.css）

- 拖拽期：所有层 `transition: none`（直写样式零延迟）；
- 松手：`rootRef.current.classList.add('swipe-settle')` + 写目标值 → CSS transition 接管；
- 曲线与桌面 house curve 一致：`cubic-bezier(0.32, 0.72, 0, 1)` 280ms（与品牌 loading 体系 04-22 同款语义）；
- `.swipe-settle .swipe-track` = transform + opacity 双轨过渡；`.swipe-disc` = 缩放 + 透明度 + 颜色 + 光晕；`.swipe-hint` / `.swipe-label` = 透明度跟随卡片淡出。

### 3.3 乐观移除 + 失败回滚（mobile/src/store/remoteStore.ts）

`archiveSession(sessionId)` action 三步：

1. **乐观移除**：`set({ sessions: sessions.filter(s => s.id !== sessionId) })` —— 离场动画由组件播完、数据层先走；
2. **RPC**：`client.call('session.setArchived', { sessionId })`；
3. **失败回滚**：
   - `code === 4009` → toast「会话进行中，无法归档」（用户明确推过半程松手触发，与桌面禁用按钮语义一致）；
   - `code === 4011` → toast「对话已锁定，请先解锁后再归档」（桌面锁定硬拦截回退）；
   - 其他错误 → toast「归档失败」；
   - 所有失败分支均走 `refreshSessions()` 整页 refetch 恢复列表与桌面对账。

### 3.4 手势深滑与按钮点击状态解耦及 i18n 补齐（2026-09-12 收口）

用户反馈：「点击移动端归档对话按钮，不是滑动归档，为何点击后出现『松手归档』，这应该是滑动归档时才出现的」。

**根因分析**：
- 展开态下露出的背景归档按钮绑定 `onClick={() => executeArchive()}`；
- 历史实现中 `executeArchive` 离场动画阶段无条件调用 `paint(-(w + 36), 0, true)`，将第 3 个参数 `deep` 硬编码置为 `true`；
- 而 `paint` 内部直接依据 `deep` 决定文案：`label.textContent = locked ? t('locked') : deep ? '松手归档' : '归档'`，导致用户显式点击按钮进入离场动画时，原生 DOM 被强行覆写为滑动交互专用的「松手归档」；
- 同时文案中写死中文硬编码，未遵守移动端国际化分流规范。

**收口与设计对齐**：
1. **解耦触发源**：`executeArchive(fromDeepSwipe = false)` 显式区分触发路径。
   - 贯穿长滑松手（`onTouchEnd` 判定 `dist >= COMMIT_DEEP`）传入 `true`，维持手势拖动时既有的「松手归档」与放大光晕；
   - 展开态点击背景按钮（`onClick`）传入 `false`，离场期间 `deep` 保持 `false`，文案与状态恒定保持为「归档」（`t('archive')`），彻底消除点击跳变为「松手归档」的认知倒错；
2. **多语言规范接入**：新增 `releaseToArchive`（中：`松手归档` / 英：`Release to archive`），将 `label.textContent` 与 JSX 渲染统一迁移至 `t('releaseToArchive')` 与 `t('archive')`，背景按钮 `aria-label` 同步接入 `t('archive')`，根除硬编码；
3. **单测守护**：`SessionCard.swipe.test.tsx` 新增点击按钮文案保持为「归档」断言及贯穿长滑触控模拟测试（5/5 PASS）。

## 4. 与既有契约对齐

| 维度 | 桌面 `chatStore.archiveSession` | 手机端 `SessionCard` + `archiveSession` |
|---|---|---|
| 入口 | 会话右键/侧栏 ⋯「归档」 | SessionCard 左滑过半松手 |
| busy 拦截 | starting/running/dispatching/undoing + 宿主名下进行中赛马 | 同（桌面 RpcHandler `session.setArchived` 沿用相同口径） |
| 还原入口 | 桌面 `⋯` → 「还原」 | 无（刻意：手机端单向入口、还原留桌面） |
| 持久化路径 | `setArchived(id, true)` → `touch` → `persistMetas` → `onMetasChanged` → `session.listChanged` | 走桌面 RPC 同一条链路 |
| 失败回滚 | 弹错误提示 + 回滚 meta 改动 | toast + `refreshSessions` 整页 refetch |
| UI 动画 | 列表行就地收拢（300ms house 曲线） | 滑出淡出 + 行高合拢两段错峰（280ms + 110ms + 200ms） |

## 5. 协议 SSOT 补登

[04-53 §4 协议 SSOT](04-53-mobile-pwa-remote-control.md) RPC 列表同步补登 `session.rename`（[04-50](04-50-mobile-session-rename.md) 上一轮漏登） + `session.setArchived`（本轮新增）；类型投影无需新增（沿用 `SessionSummary` 现有 `archived` 字段 + `setArchived` 仅改服务端 `meta.archived`，下次 `session.listChanged` 推送自动对账）。

## 6. 验证

- **手机端构建**：`npm run build`（mobile）成功；`tsc --noEmit -p tsconfig.json` 零错误；
- **桌面 typecheck**：`npm run typecheck` node + web 双配置本对话改动文件零新增错误；
- **桌面单元测试**：`npx vitest run src/main/remote/remoteService.multiConn.test.ts` 2/2 通过（含新增 `deps.race` 可选透传路径 —— `RemoteService` 构造不带 `race` 时 RpcHandler 也不带，赛马检查跳过、走原会话级 busy 拦截，回归兼容）；
- **改动文件**：
  - 桌面：`src/main/remote/rpcHandler.ts`（+`sessionSetArchived` handler 约 25 行 + `session.setArchived` case 路由 + `RpcHandlerDeps.race?`）+ `src/main/remote/remoteService.ts`（`RemoteServiceDeps.race?: RaceManager` + 构造透传）+ `src/main/index.ts`（`initRemoteService` 调用补 `race` 入参，单行改动）；
  - 手机端：`mobile/src/components/SessionCard.tsx`（完全重写：手势状态机 + 方向锁 + 速度采样 + busy 弹性墙 + 回弹中途接手 + 误触吞 click，约 280 行）+ `mobile/src/styles/index.css`（+`swipe-settle`/`.swipe-track`/`.swipe-disc`/`.swipe-hint`/`.swipe-label`/`.disc-armed` 动效类，约 40 行）+ `mobile/src/store/remoteStore.ts`（+`archiveSession` action 约 12 行 + 类型签名 + 失败 toast 分支）。

- **2026-09-12 状态解耦与 i18n 验证**：
  - 手机端类型检查：`npx tsc -p mobile/tsconfig.json --noEmit` 零错误；
  - 桌面类型检查：`npm run typecheck` node + web 双配置通过；
  - 单元测试：`npx vitest run mobile/src/components/SessionCard.swipe.test.tsx` 5/5 通过，覆盖展开态点击文案保持「归档」及长滑提示「松手归档」；
  - 移动端全量测试：`npx vitest run mobile` 45 文件 193 用例全量通过。
## 7. 已知边界

- **归档会话无法重命名**：手机端 ⋯ 菜单不显示「重命名对话」给已归档会话（无入口），服务端 `requireRemoteSession` 在已归档会话上仍放行 rename（一致性约束由 UI 层负责）；
- **乐观移除与 `listChanged` 推送可能短暂不一致（2026-10-01 已收口）**：动画期（≈360ms）内 `sessions` 列表已不含该条、但 `metaBySession`/消息缓存可能仍有 —— 此前因缺乏回声防护曾引发在途旧快照将已划走卡片重新写回首页的缺陷，现已由 §8 归档墓碑与请求代次机制彻底收口解决；
- **赛马 busy 拦截依赖 `RaceManager` 注入**：未注入时（单测场景）退化为「仅会话级 busy 拦截」，与桌面 chatStore 行为不完全对齐（桌面赛马检查由 store 独立完成）—— 已知局限、生产环境 main/index.ts 已接线。

## 8. 归档在途回声（旧快照复活）根治与墓碑 + 请求代次防护（2026-10-01 收口）

用户反馈：「手机端有时候滑动归档对话，已经弹已归档 message 了，然后对话消失后又立刻回来了……是乐观更新，实际失败？怎么设计这种情况下的交互呢」。

### 8.1 根因分析（功能设计遗漏收口）

**不是「乐观更新实际失败」** —— 桌面端 RPC `session.setArchived` 本身执行完全成功。卡片「消失后又立刻回来（复活）」的根因是**在途回声与乱序回包竞态**：
1. **归档操作自身的对账刷新存在延时**：桌面端处理归档后，`session.listChanged` 广播在主进程经过 ~1.1s 防抖合并才发出；
2. **在途旧快照与推送逆向写回**：在用户左滑归档前或归档 RPC 往返期间，由后台任务、消息流或拉取触发的 `session.updated` 单条推送或 `session.list` 旧快照回包仍在网络中传输；
3. **缺少回声抑制闸门**：移动端原 `archiveSession` 仅在本地做了一次 `sessions.filter` 乐观移除，但既有的 `upsertSession`（单条更新）、`refreshSessions` 及 `refreshAll`（整表拉取）均无归档过滤防护；在途的旧快照落地时直接整表替换或就地补回，且未同步更新 `archivedSessions`，造成卡片重新出现在首页列表、甚至两端列表同现；
4. **请求代次乱序覆盖**：快速连续操作或网络抖动下，更早发出的 `session.list` 回包晚于更新的请求落地，导致陈旧列表直接整表覆盖最新状态。

此问题本质上属于「只规划了乐观移除 + 失败回滚，未规划在途数据流回声防护与请求乱序让位机制」的**功能设计遗漏**。

### 8.2 双重防御架构（mobile/src/store/remoteStore.ts）

1. **归档墓碑（`archiveTombstones`，5s 窗口，模块级内存持久）**：
   - **立碑时机**：在 `archiveSession(sessionId)` 乐观移除时立即调用 `burySession(sessionId)` 立起 5 秒墓碑（不等 RPC 返回，防止 RPC 往返期间在途旧回包插队复活）；
   - **拦截入口**：
     - `session.updated` / `upsertSession(summary)`：若 `isSessionBuried(summary.id)` 为真直接 return 丢弃；
     - `refreshSessions()` / `refreshAll()`：在整表落地前执行 `sessions.filter(s => !isSessionBuried(s.id))` 剔除被埋会话；
   - **解除时机（精准放行合法操作）**：
     - 用户点击 Toast「撤销」（`onAction`）时先调用 `reviveSession(sessionId)`，保证随后的对账回包正常将卡片带回首页；
     - 归档页还原（`restoreArchivedSession`）成功时调用 `reviveSession(sessionId)` 解除墓碑，防止后续刷新误当回声滤除；
     - RPC 失败回滚（4009 会话忙碌、4011 锁定或网络故障）时先调用 `reviveSession(sessionId)`，再调用 `refreshSessions()` 确保回滚卡片顺利恢复并伴随错误 Toast 提示；
   - **生命周期维护**：每次立碑与查询时执行惰性清扫（`Date.now() >= until` 自动从 Map 移除），防长会话内存泄露。

2. **请求代次（`sessionListEpoch`）乱序让位机制**：
   - 维护模块级自增请求代次 `sessionListEpoch`，`refreshSessions` 与 `refreshAll` 共用同一序列；
   - 发起请求时递增并快照当前 `epoch`；
   - 回包到达时校验 `epoch === sessionListEpoch`：
     - 若代次落后（表明已有更新的列表请求在途发出），`refreshAll` 直接丢弃陈旧 `sessions` 的整表覆盖（其余无互踩的投影如 approvals/notifications 仍照常落地）；
     - `refreshSessions` 代次落后直接放弃 set；
   - 与 5s 墓碑形成互补闭环（代次管住「已有新请求」窗口，墓碑管住「新请求发出前在途旧回包」窗口）。

### 8.3 研发规范沉淀

根目录 `AGENTS.md` 沉淀第 287 条契约「移动端归档在途回声与乱序让位契约（强制）」。

### 8.4 验证

1. **针对性单元测试**：新增 `mobile/src/store/remoteStore.archiveEcho.test.ts`（9/9 PASS）：
   - `burySession / reviveSession / isSessionBuried` 基础生命周期与 5s 过期自动放行；
   - `refreshSessions` / `refreshAll` 落地时墓碑过滤刚归档会话；
   - `upsertSession` 忽略墓碑内会话；
   - `sessionListEpoch` 乱序回包放弃 sessions 整表覆盖；
   - 归档 RPC 失败（4009 忙碌 / 4011 锁定）解除墓碑并回滚恢复卡片；
   - Toast 撤销解除墓碑并将卡片恢复原位；
   - 归档页还原解除墓碑并不受过滤。
2. **端内回归测试**：`npx vitest run mobile/src/store/remoteStore.archiveEcho.test.ts mobile/src/store/remoteStore.subagentApplyStatus.test.ts`（23/23 PASS）；
3. **类型检查**：`npm run typecheck:mobile`（`tsc -p mobile/tsconfig.json`）0 错误；
4. **改动面检查**：`npm run scope:check` 通过，无越界。

> [← 返回总览](../index.md)