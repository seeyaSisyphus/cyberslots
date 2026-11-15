# 4.55 手机端「加载更早消息」（按完整回合取 + 点击/上滑双通道）

> 手机端默认只拉尾部 ≤ 100 条历史——长会话里用户往上滑只能看到底部一小截，再往上「看似无内容实则没渲染」。桌面 Composer 没有这个限制（一次性全量历史），但手机全量拉会拖慢首屏。属「分页只按固定 N 条规划、未按『不卡首屏 + 不卡分页回合边界』双约束规划」的功能设计补齐。

## 通道：点击 + 上滑双入口

顶部条件渲染 `{messages.length < total && <button>↑ 加载更早消息</button>}`：

- **首屏不满一屏时无滚动** → 点击是唯一入口
- **上滑到顶** → `onListScroll` 触发 `if (el.scrollTop < 80) void loadOlder()`

按钮在加载中切 `<BrandSpinner> 正在加载…`、禁用；非加载态只显「↑ 加载更早消息」——不显示剩余条数（原始记录数含思考/工具/统计行无用户语义；剩余问答轮数在不预载时算不出来）。

## 拉取算法：按完整回合取

桌面是「全量历史」、手机是「只拉尾部 —— 不做分页就会『滚到某处停住』」的矛盾。最坏情况是「拉了 200 条但批次首条落在某回合中间、Worked for 组缺头、用户看到残缺回合」。落地：

```ts
let offset = Math.max(0, total - messages.length - 200);
const probe = offset > 0; // 前端多取 1 条做回合边界探测
let fetched = probe
  ? await call('session.getMessages', { offset: offset - 1, limit: 201 })
  : await call('session.getMessages', { offset, limit: Math.min(200, total - messages.length) });
let boundary = probe ? fetched[0] : undefined;
let older = probe ? fetched.slice(1) : fetched;
let guard = 0;
while (probe && boundary && older[0] && boundary.turnId === older[0].turnId && guard < 4 && offset > 0) {
  // 回合被截断：向前再取 200 条，直到边界消息换 turnId
  const more = Math.min(200, offset);
  offset -= more;
  const r2 = await call('session.getMessages', { offset, limit: more });
  boundary = r2.items[0];
  older = [...r2.items, ...older];
  guard += 1;
}
```

三件事一起：

1. **基础量 50 → 200 条**：从「一次一拉 ≈ 1 个问答」升到「一次一拉 ≈ 3-5 个问答」
2. **回合边界探测**：多取 1 条做探针（`probe === offset > 0`），若探针与批次首条同 `turnId`（说明该回合被拦腰截断）→ 自动向前再取 200 条，循环直到探针换 turnId
3. **上限 4 次扩页**（最坏一次拉 ~1000 条），防极端长回合失控

## 视口锚定（2026-11-12 升级）

分页回包先过手势闸：手指在屏或离手惯性未停时，`waitForPrependIdle` 延后提交，避免主线程写 `scrollTop` 掐断原生滚动。停稳后由 `mobile/src/pages/prependAnchor.ts` 采集最多 6 个候选锚点（普通前插用内容坐标、gap 回填用视口坐标），`applyPrependCompensation` 取首个存活项同帧归位；边界回合折叠组改座导致首选锚点消失时自动顺延，不再退回单锚点或 `scrollHeight` 差猜测。程序化补偿同步滚动/触摸基线，防止紧随的 scroll 回声被误判为用户上滑。详见 §4.69「长对话按需加载边界与前插手势避让」。

## 点击必达与失败退避止闪（2026-11-15，功能设计遗漏补齐 + 交互收口）

**用户诉求**：「顶部那个点击或上滑加载，经常点击后出现加载中，然后又回到该按钮，并没有加载成功呢，有时候还几种状态反复快速的来回切换」。

**判据与根因**：属**功能设计遗漏补齐 + 交互收口**。按需加载此前只规划了「尾窗首屏 / 暖窗封顶 / 手势期不前插 / 锚点校验」四件事，缺三段设计：

1. **在途分页遇上并发尾刷如何落地** —— 提交闸用「窗口形状必须完全不变」（`total` / `start` / `gap` 三者全等）。活跃会话一次尾刷就把 `total` 顶高，在途页被判不兼容而**静默丢弃**（既不报错、也不计失败），用户看到的正是「转圈 → 回到按钮 → 内容没长」。窗口合并侧另有两处配套缺口：前插页合并不保留既有 `gap`；尾窗与旧前缀尾部相接时丢掉已拉到的连续后缀并让 `gap.end` 持续右移 —— 使补洞页长期失效、每 900ms 白重试一轮。
2. **连续失败时的退避与止闪** —— 无失败冷却、无连败上限，顶部边缘的程序化位移修正 / 微颤会反复把按钮拉回加载态，形成高频闪切。
3. **整页被折叠组吞没怎么办** —— 整页前插若被顶层 `Worked for` / `ActivityGroup` 吞没、顶层可见项 0 增长，用户「点了没反应」。

**落地细节**：

1. **并发尾刷保页（`mobile/src/pages/messageWindow.ts`）** —— 新增 `applyOlderSlice` / `canApplyOlderSlice`：提交闸从「形状全等」改为「**锚点与切片前缀对齐即可合入**」，兼容 `total` 增长、尾端新开缺口、缺口右收缩、尾窗向左扩展；内容已被 refetch 覆盖时识别为 `'satisfied'`（幂等，不重复插入）。`mergeTailWindow` / `mergeOlderWindow` 同步修好 gap 保留与尾窗对齐。抢跑重抓预算 `OLDER_RACE_MAX_RETRIES = 2`。
2. **失败退避与止闪** —— `resetOlderFailure` / `recordOlderFailure` / `nextOlderCooldownBackoffMs` / `nextOlderWarmRetryDelayMs` / `finishOlderLoadCycle` 收口失败计数与退避（`OLDER_ERROR_DELAY_MS = 900` 起指数退避，上限 `OLDER_RETRY_MAX_BACKOFF_MS = 8_000`）；连败期滚动通道只接受**明确主动上滑**（程序化位移修正 / 微颤一律不触发），自动暖加载重试上限 `OLDER_FAIL_AUTO_MAX = 3`，超过即停手；**手动点击（`manual: true`）立即清零计数并绕过冷却**。
3. **可见推进保证** —— `OLDER_VISIBLE_STEP_MAX = 12`：整页前插若被顶层折叠组整体吞没、顶层可见项 0 增长，则继续向前翻页直到露出新可见项或抵达起点（手动点击恒开；顶壁 `scrollTop ≤ 4` 亦开）。
4. **按钮不再重挂重播动画（`mobile/src/pages/SessionPage.tsx`）** —— 顶部加载条去掉 `key={loadingOlder ? 'history-loading' : 'history-more'}` 动态 key（状态切换时容器卸载重挂、入场动画重播 → 高度抖动与高频闪切），改固定 `min-h-[26px]` + `leading-[16px]`，加载态只换按钮内部内容、按钮 DOM 不重挂。
5. **侧分支同源（`mobile/src/components/SideChatOverlay.tsx`）** —— 分支对话覆盖层同样接入手动绕过 + 连败冷却 + 有限抢跑重抓 + 固定高度按钮。

**验证**：新增 `mobile/src/pages/messageWindow.test.ts` 3 例（前插保留 gap / 尾窗对齐不右移 / 并发尾增长时 `applyOlderSlice` 仍合入）与 `mobile/src/pages/SessionPage.onDemandScroll.test.tsx` 2 例（活跃会话尾刷改 `total` 时点击一次成功且按钮 DOM 不反复闪烁重挂 / 顶部连败退避停手且手动点击绕过冷却）；最终定向 8 套件 / 86 例全绿（`messageWindow` 11 · `messageWindow.anchor` 6 · `SessionPage.onDemandScroll` 7 · `SessionPage.adaptivePage` 4 · `SessionPage.questionJump` 16 · `store/adaptivePage` 22 · `services/remoteRpc` 11 · `SideChatOverlay.attachments` 5；`services/remoteRpc` 1 例为并行会话 `9f15700e` 引入 `beforeId` 后未同步断言的存量红，与本次改动无关）。`typecheck:mobile` / `typecheck:tests` / `typecheck:node` / `tsc -p tsconfig.web.json` 通过；`hooks-guard` / `check-reuse` / `ui-guard` 通过，改动文件 `oxlint` 0 error；`arch-budget-guard` 显示 `SessionPage.tsx` 体量收敛至基线以下。按契约 417 **未跑全量**。**待用户实测**：超过 200 条消息且仍在产生新消息的会话，上滑或点击顶部「加载更早消息」应真实插入更早消息、按钮不直接跳回原状；弱网下连点不应高频闪切，网络恢复后再次点击应立即重新加载。

**行为口诀**：**「尾刷并发不丢页，折叠吞页继续翻；连败退避不再闪，手点立即绕过算」**。

## 配套性能改动

配合服务端 `getMessages` clamp 100 → 500（见 §4.59），手机端初始拉取也可一次到 400 条——大多数会话初次即拉全，无需翻页。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx`（`loadOlder` + `prependAnchorRef` + 顶部按钮 + `onListScroll` 上滑触发）
- 不动：服务端 `getMessages` 接口形态（limit clamp 改动见 §4.59）

## 赛马泳道抽屉同源接入按需加载（2026-11-15，功能设计遗漏补齐）

**用户诉求**：手机端赛马执行过程抽屉里报「**赛马选手怎么无法上滑查看之前的内容，这块组件不是复用的吗**」。

**判据与根因**：属**功能设计遗漏** —— 泳道抽屉复用了主对话的**渲染**出口（`StreamItems` / `buildRenderItems`，契约 95），却没复用**数据**管线。主对话早在 §4.55 就有「尾窗首屏 + 点击/上滑按需加载 + 前插零跳变」，而泳道的取数入口把 `race.messages` 写死成 `{ tail: true, limit: 120 }` 并丢弃返回的 `total`，2s 轮询还整组覆盖 `raceMessages`。长回合里每段思考、每次工具调用、每段正文各算一条消息，很容易越过 120 条 —— 顶部历史被永久切掉，且抽屉里没有任何入口补回来（桌面 `RaceLane` 走 `hydrateSession` 拉全量持久化消息，所以只有手机端有这个缺陷）。这是「同一交互族只规划了主对话一条入口」的遗漏，非实现 bug。

**落地细节**：

1. **赛马窗口状态机（`mobile/src/store/raceMessageWindow.ts`，新增）** —— 新增 `raceMessageWindows`（key = `raceId:role`，与既有 `raceMessages` 同步写，老调用方零改动）。`loadRaceMessagesAction` 在**同一次角色会话**下用 `mergeTailWindow` 融合尾窗刷新，已向上翻开的前缀在 2s 轮询期间原地保留；角色重跑/调参换了会话（`raceWindowSessionId` 比对 `raceId:role:sessionId`）则 `windowFromTail` 重建，不与旧会话历史混拼；`bumpRaceWindowEpoch()` 在断连/unpair 推进代次，拦截在途 `race.messages` 回写已清空的 store。
2. **向上翻页（同一模块）** —— `loadOlderRaceMessagesAction`：先回填窗口内部缺口（`gap`）、再按 `offset` 拉紧邻上方一页；页大小走 `adaptivePageLimit('race:key', 80)` 且封顶 `OLDER_PAGE_MAX_WITH_ANCHOR`；回包用 `olderPageAnchorId` 做锚点校验（与主对话共用同一实现 `fetchOlderPageWith`），合入走 `applyOlderSlice` 原子提交（`applied` / `satisfied` / `failed` 三态，`satisfied` 幂等不重复插入）。
3. **抽屉接线（`mobile/src/components/RaceLaneSheet.tsx`）** —— 消费 `raceMessageWindows` 并校验窗口与 `raceMessages` 同源（`winValid`）：非运行态的旧缓存不露出分页入口（契约 339 口径不变，就绪后恢复）；`handleLoadOlder` 经 `StreamPanePrependHandle.capture/waitForIdle` 过手势闸（拖拽/惯性期不前插、不写 `scrollTop`）；轮询突发产生缺口时自动回填一次并去重（`autoGapTriedRef`），失败不死循环。
4. **共享阅读区与 RPC** —— `StreamPane` 的顶部「↑ 加载更早消息 / 正在加载更早历史…」入口、近顶自动预取、**内容不满一屏时继续上划也能触发**、失败指数退避且手动点击绕过冷却、前插多候选锚点同帧归位，均为 §4.55 同源实现（泳道与子代理转录共用该阅读区）；`remoteRpc` 新增 `fetchOlderRacePage`（与 `fetchOlderPage` 共用锚点校验）与 `loadRaceTailWindow`（tail 120）。

**验证**：定向 `npx vitest run` **9 文件 / 135 例全绿**（`remoteStore.raceFire` 21 · `StreamPane.pagination` 5 · `StreamPane` 9 · `RaceLaneSheet` 26 · `RacePage` 41 · `SubagentTranscript` 20 · `RaceDecisionCard` 4 · `rpcHandler.raceMessages` 3 · `i18nParity` 6；新增「长回合 >120 条点击加载更早并保留前缀」「窗口缺口自动回填不死循环」「非运行态旧缓存不露分页入口」「offset + 锚点分页」「尾窗轮询不丢已展开前缀」等用例）；`typecheck:node` / `typecheck:mobile` / `typecheck:tests` 与 `tsc -p tsconfig.web.json` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy-guard` / `rpc-wire-parity-guard` / `ipc-surface-parity-guard` 通过，`oxlint` 改动文件 0 违规；按契约 417 **未跑全量**。**待用户实测**：手机端点开任一超过 120 条过程的赛马角色抽屉，上滑到顶（或内容不满一屏时继续上划）应出现「↑ 加载更早消息」，点击/上划后回到最早的过程且阅读位置不跳；选手仍在跑时停在历史处等过 2s 轮询，已加载的历史不被顶掉。

**行为口诀**：**「泳道不只共用渲染，也要共用分页；轮询只追尾巴，不掀已翻开的顶」**。
> [← 返回总览](../index.md)